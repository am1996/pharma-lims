import { Router } from 'express'
import { z } from 'zod'
import {
  enforceSoD02RabsClearance,
  requireAuth,
  requireRole,
  requireRoleWithAudit,
  verifyUserPassword,
} from '../auth.js'
import { recordAudit, recordESignature } from '../compliance.js'
import { db, runInTransaction } from '../db.js'
import { addDaysIso, handleError, nextSequenceCode, todayIsoDate } from '../utils.js'

export const rabsRouter = Router()

// ==================== US-002: RABS UNITS ====================

rabsRouter.get('/api/rabs/units', requireAuth, (_req, res) => {
  try {
    const today = todayIsoDate()
    const units = db
      .prepare(`
        SELECT u.*,
          (SELECT COUNT(*) FROM rabs_gloves g WHERE g.rabs_unit_id = u.id AND g.status != 'Retired') as active_gloves_count,
          (SELECT COUNT(*) FROM rabs_gloves g WHERE g.rabs_unit_id = u.id AND g.status IN ('Failed - Quarantined', 'Replacement Required')) as failed_gloves_count,
          (SELECT a.valid_until FROM rabs_aps_runs a WHERE a.rabs_unit_id = u.id AND a.result = 'Pass' AND a.approved_at IS NOT NULL ORDER BY a.id DESC LIMIT 1) as aps_valid_until,
          (SELECT a.result FROM rabs_aps_runs a WHERE a.rabs_unit_id = u.id ORDER BY a.id DESC LIMIT 1) as latest_aps_result,
          (SELECT COUNT(*) FROM rabs_batch_runs r WHERE r.rabs_unit_id = u.id AND r.line_clearance_status IN ('Pending QA', 'Cleared', 'In Filling')) as active_runs_count
        FROM rabs_units u
        ORDER BY u.unit_code ASC
      `)
      .all() as Array<Record<string, unknown>>

    res.json({
      units: units.map((u) => ({
        ...u,
        hepa_overdue: typeof u.next_hepa_integrity_due === 'string' && u.next_hepa_integrity_due < today,
        aps_valid:
          typeof u.aps_valid_until === 'string' &&
          u.aps_valid_until >= today &&
          u.latest_aps_result !== 'Fail',
      })),
    })
  } catch (err) {
    handleError(res, err)
  }
})

rabsRouter.post('/api/rabs/units', requireAuth, requireRole('ADMIN', 'QA_MANAGER'), (req, res) => {
  try {
    const body = z
      .object({
        unit_code: z.string().min(3),
        name: z.string().min(3),
        rabs_type: z.enum(['Open RABS', 'Closed RABS']),
        iso_grade: z.string().default('Grade A (ISO 5)'),
        background_grade: z.string().default('Grade B (ISO 7)'),
        glove_port_count: z.number().int().min(2),
        airflow_min_ms: z.number().positive().default(0.36),
        airflow_max_ms: z.number().positive().default(0.54),
        min_dp_pa: z.number().positive().default(15.0),
        last_hepa_integrity_date: z.string().min(8),
        next_hepa_integrity_due: z.string().min(8),
        equipment_id: z.number().int().positive().nullable().optional(),
      })
      .parse(req.body)

    const now = new Date().toISOString()
    const ins = db
      .prepare(`
        INSERT INTO rabs_units (
          unit_code, name, rabs_type, iso_grade, background_grade, glove_port_count,
          airflow_min_ms, airflow_max_ms, min_dp_pa, last_hepa_integrity_date,
          next_hepa_integrity_due, status, equipment_id, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Qualified', ?, ?)
      `)
      .run(
        body.unit_code.toUpperCase(),
        body.name,
        body.rabs_type,
        body.iso_grade,
        body.background_grade,
        body.glove_port_count,
        body.airflow_min_ms,
        body.airflow_max_ms,
        body.min_dp_pa,
        body.last_hepa_integrity_date,
        body.next_hepa_integrity_due,
        body.equipment_id ?? null,
        now
      )

    const unit = db.prepare('SELECT * FROM rabs_units WHERE id = ?').get(Number(ins.lastInsertRowid))
    recordAudit({
      actor: req.user!,
      action: 'RABS_UNIT_REGISTERED',
      entityType: 'RabsUnit',
      entityId: body.unit_code.toUpperCase(),
      summary: `Registered ${body.rabs_type} unit ${body.unit_code.toUpperCase()} (${body.name}).`,
      after: unit,
      timestamp: now,
    })
    res.status(201).json({ unit })
  } catch (err) {
    handleError(res, err)
  }
})

// Unlock / Update RABS Unit status (QA_MANAGER / QP_APPROVER ONLY — ADMIN blocked per SoD-06)
rabsRouter.patch(
  '/api/rabs/units/:id/status',
  requireAuth,
  requireRoleWithAudit(['QA_MANAGER', 'QP_APPROVER'], {
    auditAction: 'RBAC_ACCESS_DENIED',
    adminAuditAction: 'UD_SOD_ADMIN_PROHIBITED',
    entityType: 'RabsUnit',
    sodRule: 'SoD-06',
    errorMessage: 'Only QA Manager or Qualified Person (QP) may unlock or change RABS unit qualification status.',
  }),
  (req, res) => {
    try {
      const id = Number(req.params.id)
      const body = z
        .object({
          status: z.enum(['Qualified', 'Sanitization Required', 'Locked - Deviation', 'Out of Service']),
          password: z.string().min(1),
          reason: z.string().min(5),
          next_hepa_integrity_due: z.string().optional(),
        })
        .parse(req.body)

      if (!verifyUserPassword(req.user!.id, body.password)) {
        res.status(401).json({ error: 'Electronic signature authentication failed: incorrect password.' })
        return
      }

      const unit = db.prepare('SELECT * FROM rabs_units WHERE id = ?').get(id) as
        | { id: number; unit_code: string; status: string; next_hepa_integrity_due: string }
        | undefined
      if (!unit) {
        res.status(404).json({ error: 'RABS unit not found' })
        return
      }

      if (unit.status === 'Locked - Deviation' && body.status === 'Qualified') {
        const openCrit = db
          .prepare(
            "SELECT COUNT(*) as c FROM investigations WHERE related_rabs_unit_id = ? AND severity = 'Critical' AND status != 'Closed'"
          )
          .get(id) as { c: number }
        if (openCrit.c > 0) {
          res.status(400).json({
            error: `Cannot unlock RABS unit ${unit.unit_code}: ${openCrit.c} open Critical Deviation(s)/CAPA(s) must be closed first.`,
            code: 'RABS_UNLOCK_BLOCKED_OPEN_DEVIATION',
          })
          return
        }
      }

      const now = new Date().toISOString()
      const updated = runInTransaction(() => {
        db.prepare(
          'UPDATE rabs_units SET status = ?, next_hepa_integrity_due = COALESCE(?, next_hepa_integrity_due), updated_at = ? WHERE id = ?'
        ).run(body.status, body.next_hepa_integrity_due ?? null, now, id)

        const sig = recordESignature({
          entityType: 'RabsUnit',
          entityId: unit.unit_code,
          signerId: req.user!.id,
          signerName: req.user!.full_name,
          signerEmail: req.user!.email,
          signerRole: req.user!.role,
          meaning: `RABS Unit Status Changed (${unit.status} -> ${body.status})`,
          reason: body.reason,
          signedAt: now,
        })

        recordAudit({
          actor: req.user!,
          action: 'RABS_UNIT_STATUS_UPDATED',
          entityType: 'RabsUnit',
          entityId: unit.unit_code,
          summary: `Updated RABS unit ${unit.unit_code} status: ${unit.status} → ${body.status}.`,
          before: { status: unit.status },
          after: { status: body.status, signature_hash: sig.signature_hash },
          reason: body.reason,
          timestamp: now,
        })

        return { unit: db.prepare('SELECT * FROM rabs_units WHERE id = ?').get(id), signature: sig }
      })

      res.json(updated)
    } catch (err) {
      handleError(res, err)
    }
  }
)

// ==================== US-002: RABS BATCH RUNS, LINE CLEARANCE & INTERVENTIONS ====================

rabsRouter.get('/api/rabs/runs', requireAuth, (_req, res) => {
  try {
    const runs = db
      .prepare(`
        SELECT r.*, u.unit_code, u.name as unit_name, u.rabs_type, u.status as unit_status,
          (SELECT COUNT(*) FROM rabs_interventions i WHERE i.run_id = r.id) as intervention_count,
          (SELECT COUNT(*) FROM rabs_interventions i WHERE i.run_id = r.id AND i.intervention_type = 'Corrective') as corrective_count
        FROM rabs_batch_runs r
        JOIN rabs_units u ON u.id = r.rabs_unit_id
        ORDER BY r.id DESC
      `)
      .all()
    res.json({ runs })
  } catch (err) {
    handleError(res, err)
  }
})

rabsRouter.get('/api/rabs/runs/:id', requireAuth, (req, res) => {
  try {
    const id = Number(req.params.id)
    const run = db.prepare('SELECT * FROM rabs_batch_runs WHERE id = ?').get(id) as
      | { id: number; rabs_unit_id: number; run_code: string }
      | undefined
    if (!run) {
      res.status(404).json({ error: 'RABS batch run not found' })
      return
    }
    const unit = db.prepare('SELECT * FROM rabs_units WHERE id = ?').get(run.rabs_unit_id)
    const interventions = db
      .prepare('SELECT * FROM rabs_interventions WHERE run_id = ? ORDER BY id ASC')
      .all(id)
    const glove_tests = db
      .prepare(`
        SELECT t.*, g.port_code, g.glove_serial
        FROM rabs_glove_leak_tests t
        JOIN rabs_gloves g ON g.id = t.glove_id
        WHERE t.run_id = ?
        ORDER BY t.id ASC
      `)
      .all(id)
    const em_readings = db
      .prepare(`
        SELECT r.*, l.location_code, l.cleanroom_grade, l.monitoring_type
        FROM em_readings r
        JOIN em_locations l ON l.id = r.location_id
        WHERE r.rabs_run_id = ?
        ORDER BY r.id ASC
      `)
      .all(id)
    const signatures = db
      .prepare("SELECT * FROM e_signatures WHERE entity_type = 'RabsBatchRun' AND entity_id = ? ORDER BY id DESC")
      .all(run.run_code)

    res.json({ run, unit, interventions, glove_tests, em_readings, signatures })
  } catch (err) {
    handleError(res, err)
  }
})

// Create RABS Batch Run (PRODUCTION_OPERATOR ONLY per US-002 & US-010 RBAC)
rabsRouter.post(
  '/api/rabs/runs',
  requireAuth,
  requireRoleWithAudit(['PRODUCTION_OPERATOR'], {
    auditAction: 'RBAC_ACCESS_DENIED',
    entityType: 'RabsBatchRun',
    sodRule: 'SoD-05/SoD-07',
    errorMessage: 'Creating and operating RABS filling batch runs is restricted strictly to PRODUCTION_OPERATOR.',
  }),
  (req, res) => {
    try {
      const body = z
        .object({
          rabs_unit_id: z.number().int().positive(),
          product_name: z.string().min(2),
          batch_number: z.string().min(2),
          process_order: z.string().min(2),
          sap_lot_id: z.number().int().positive().nullable().optional(),
          sanitization_method: z.enum([
            'VHP Biodecontamination',
            'Sporicidal Wipe + Fogging',
            'SIP + VHP',
          ]),
          sanitization_cycle_ref: z.string().min(2),
          sanitization_completed_at: z.string().min(8),
          sanitization_expiry_at: z.string().min(8),
          airflow_velocity_ms: z.number().positive(),
          differential_pressure_pa: z.number(),
          door_interlock_verified: z.union([z.boolean(), z.number().int().min(0).max(1)]),
        })
        .parse(req.body)

      const unit = db.prepare('SELECT id, unit_code FROM rabs_units WHERE id = ?').get(body.rabs_unit_id) as
        | { id: number; unit_code: string }
        | undefined
      if (!unit) {
        res.status(404).json({ error: 'RABS unit not found' })
        return
      }

      const now = new Date().toISOString()
      const interlockInt = body.door_interlock_verified === true || body.door_interlock_verified === 1 ? 1 : 0

      const run = runInTransaction(() => {
        const runCode = nextSequenceCode('rabs_batch_runs', 'run_code', 'RRUN')
        const ins = db
          .prepare(`
            INSERT INTO rabs_batch_runs (
              run_code, rabs_unit_id, product_name, batch_number, process_order, sap_lot_id,
              sanitization_method, sanitization_cycle_ref, sanitization_completed_at, sanitization_expiry_at,
              airflow_velocity_ms, differential_pressure_pa, door_interlock_verified,
              line_clearance_status, created_by_id, created_by, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending QA', ?, ?, ?)
          `)
          .run(
            runCode,
            body.rabs_unit_id,
            body.product_name,
            body.batch_number,
            body.process_order,
            body.sap_lot_id ?? null,
            body.sanitization_method,
            body.sanitization_cycle_ref,
            body.sanitization_completed_at,
            body.sanitization_expiry_at,
            body.airflow_velocity_ms,
            body.differential_pressure_pa,
            interlockInt,
            req.user!.id,
            req.user!.full_name,
            now
          )

        const created = db
          .prepare('SELECT * FROM rabs_batch_runs WHERE id = ?')
          .get(Number(ins.lastInsertRowid))

        recordAudit({
          actor: req.user!,
          action: 'RABS_RUN_CREATED',
          entityType: 'RabsBatchRun',
          entityId: runCode,
          summary: `Created RABS batch run ${runCode} on ${unit.unit_code} for ${body.product_name} (Batch ${body.batch_number}, PO ${body.process_order}).`,
          after: {
            run_code: runCode,
            unit_code: unit.unit_code,
            batch_number: body.batch_number,
            airflow_velocity_ms: body.airflow_velocity_ms,
            differential_pressure_pa: body.differential_pressure_pa,
          },
          timestamp: now,
        })

        return created
      })

      res.status(201).json({ run })
    } catch (err) {
      handleError(res, err)
    }
  }
)

// US-002: Pre-Batch QA/QP E-Signed Line Clearance (with SoD-02 + Annex 1 + US-003 Glove + US-008 APS Gates)
rabsRouter.post(
  '/api/rabs/runs/:id/clear',
  requireAuth,
  requireRoleWithAudit(['QA_MANAGER', 'QP_APPROVER'], {
    auditAction: 'RBAC_ACCESS_DENIED',
    adminAuditAction: 'UD_SOD_ADMIN_PROHIBITED',
    entityType: 'RabsBatchRun',
    sodRule: 'SoD-02/SoD-06',
    errorMessage: 'RABS Line Clearance approval is restricted strictly to independent QA_MANAGER or QP_APPROVER.',
  }),
  (req, res) => {
    try {
      const id = Number(req.params.id)
      const body = z
        .object({
          password: z.string().min(1),
          reason: z.string().min(4),
          require_run_preuse_tests: z.boolean().optional(),
        })
        .parse(req.body)

      const run = db.prepare('SELECT * FROM rabs_batch_runs WHERE id = ?').get(id) as
        | {
            id: number
            run_code: string
            rabs_unit_id: number
            batch_number: string
            sanitization_expiry_at: string
            airflow_velocity_ms: number
            differential_pressure_pa: number
            door_interlock_verified: number
            line_clearance_status: string
            created_by_id: number
          }
        | undefined
      if (!run) {
        res.status(404).json({ error: 'RABS batch run not found' })
        return
      }

      // SoD-02: Approver !== Run Creator
      const sod = enforceSoD02RabsClearance(req.user!, run.created_by_id, run.run_code)
      if (!sod.allowed) {
        res.status(sod.status).json({ error: sod.error, code: sod.code })
        return
      }

      if (!verifyUserPassword(req.user!.id, body.password)) {
        res.status(401).json({ error: 'Electronic signature authentication failed: incorrect password.' })
        return
      }

      if (run.line_clearance_status !== 'Pending QA') {
        res.status(400).json({
          error: `Run ${run.run_code} is in status "${run.line_clearance_status}" and cannot be cleared again.`,
        })
        return
      }

      const unit = db.prepare('SELECT * FROM rabs_units WHERE id = ?').get(run.rabs_unit_id) as {
        id: number
        unit_code: string
        status: string
        airflow_min_ms: number
        airflow_max_ms: number
        min_dp_pa: number
        next_hepa_integrity_due: string
      }

      const today = todayIsoDate()
      const nowMs = Date.now()

      // Gate 1: RABS Unit Qualified
      if (unit.status !== 'Qualified') {
        recordAudit({
          actor: req.user!,
          action: 'RABS_CLEARANCE_BLOCKED_UNIT_STATUS',
          entityType: 'RabsBatchRun',
          entityId: run.run_code,
          summary: `Blocked clearance of ${run.run_code}: unit ${unit.unit_code} is "${unit.status}".`,
          reason: body.reason,
        })
        res.status(400).json({
          error: `RABS unit ${unit.unit_code} status is "${unit.status}" (must be "Qualified") — line clearance blocked.`,
          code: 'RABS_CLEARANCE_BLOCKED_UNIT_STATUS',
        })
        return
      }

      // Gate 2: HEPA Integrity Current
      if (unit.next_hepa_integrity_due < today) {
        recordAudit({
          actor: req.user!,
          action: 'RABS_CLEARANCE_BLOCKED_HEPA_OVERDUE',
          entityType: 'RabsBatchRun',
          entityId: run.run_code,
          summary: `Blocked clearance of ${run.run_code}: unit ${unit.unit_code} HEPA DOP/PAO integrity overdue since ${unit.next_hepa_integrity_due}.`,
          reason: body.reason,
        })
        res.status(400).json({
          error: `EU GMP Annex 1 Hard-Stop: HEPA filter integrity test on ${unit.unit_code} is overdue (due ${unit.next_hepa_integrity_due}).`,
          code: 'RABS_CLEARANCE_BLOCKED_HEPA_OVERDUE',
        })
        return
      }

      // Gate 3: VHP / Biodecontamination Clean Hold Expiry
      if (new Date(run.sanitization_expiry_at).getTime() <= nowMs) {
        recordAudit({
          actor: req.user!,
          action: 'RABS_CLEARANCE_BLOCKED_HOLD_EXPIRED',
          entityType: 'RabsBatchRun',
          entityId: run.run_code,
          summary: `Blocked clearance of ${run.run_code}: VHP / sanitization clean hold time expired at ${run.sanitization_expiry_at}.`,
          reason: body.reason,
        })
        res.status(400).json({
          error: `Biodecontamination / VHP clean hold time expired at ${run.sanitization_expiry_at}; re-sanitization required.`,
          code: 'RABS_CLEARANCE_BLOCKED_HOLD_EXPIRED',
        })
        return
      }

      // Gate 4: Airflow Velocity, Cascade ΔP & Door Interlock
      const envErrors: string[] = []
      if (run.airflow_velocity_ms < unit.airflow_min_ms || run.airflow_velocity_ms > unit.airflow_max_ms) {
        envErrors.push(
          `unidirectional airflow ${run.airflow_velocity_ms} m/s outside Annex 1 spec [${unit.airflow_min_ms}–${unit.airflow_max_ms} m/s]`
        )
      }
      if (run.differential_pressure_pa < unit.min_dp_pa) {
        envErrors.push(
          `Grade A→B differential pressure ${run.differential_pressure_pa} Pa below minimum ${unit.min_dp_pa} Pa`
        )
      }
      if (run.door_interlock_verified !== 1) {
        envErrors.push('RABS door interlock verification not confirmed')
      }
      if (envErrors.length > 0) {
        recordAudit({
          actor: req.user!,
          action: 'RABS_CLEARANCE_BLOCKED_ENV_SPEC',
          entityType: 'RabsBatchRun',
          entityId: run.run_code,
          summary: `Blocked clearance of ${run.run_code}: ${envErrors.join('; ')}.`,
          reason: body.reason,
        })
        res.status(400).json({
          error: `EU GMP Annex 1 parameter violation: ${envErrors.join('; ')}.`,
          code: 'RABS_CLEARANCE_BLOCKED_ENV_SPEC',
        })
        return
      }

      // Gate 5 (US-003 Cross-Check): Active Gloves must all have valid passing integrity status
      const unitGloves = db
        .prepare("SELECT * FROM rabs_gloves WHERE rabs_unit_id = ? AND status != 'Retired'")
        .all(unit.id) as Array<{
          id: number
          port_code: string
          status: string
          last_test_result: string | null
          cycles_used: number
          max_cycles: number
          expiry_date: string
        }>

      if (unitGloves.length > 0) {
        const failedPorts: string[] = []
        for (const g of unitGloves) {
          const invalidState =
            g.status !== 'Active' ||
            g.last_test_result !== 'Pass' ||
            g.cycles_used >= g.max_cycles ||
            g.expiry_date < today
          const failedOnRun = db
            .prepare(
              "SELECT COUNT(*) as c FROM rabs_glove_leak_tests WHERE glove_id = ? AND run_id = ? AND overall_result = 'Fail'"
            )
            .get(g.id, run.id) as { c: number }
          let missingRunPreUse = false
          if (body.require_run_preuse_tests) {
            const hasPre = db
              .prepare(
                "SELECT COUNT(*) as c FROM rabs_glove_leak_tests WHERE glove_id = ? AND run_id = ? AND test_phase IN ('Pre-Use', 'Post-Replacement') AND overall_result = 'Pass'"
              )
              .get(g.id, run.id) as { c: number }
            missingRunPreUse = hasPre.c === 0
          }
          if (invalidState || failedOnRun.c > 0 || missingRunPreUse) {
            failedPorts.push(g.port_code)
          }
        }
        if (failedPorts.length > 0) {
          recordAudit({
            actor: req.user!,
            action: 'RABS_CLEARANCE_BLOCKED_GLOVE_MISSING',
            entityType: 'RabsBatchRun',
            entityId: run.run_code,
            summary: `Blocked clearance of ${run.run_code}: non-compliant/untested glove ports [${failedPorts.join(', ')}].`,
            reason: body.reason,
          })
          res.status(400).json({
            error: `EU GMP Annex 1 §4.21 Hard-Stop: RABS glove port(s) [${failedPorts.join(', ')}] lack valid passing pre-use integrity or require replacement.`,
            code: 'RABS_CLEARANCE_BLOCKED_GLOVE_MISSING',
          })
          return
        }
      }

      // Gate 6 (US-008 Cross-Check): Valid Semi-Annual QA-Approved APS Media Fill
      const latestAps = db
        .prepare('SELECT * FROM rabs_aps_runs WHERE rabs_unit_id = ? ORDER BY id DESC LIMIT 1')
        .get(unit.id) as { id: number; aps_code: string; result: string } | undefined
      const validApprovedAps = db
        .prepare(
          "SELECT * FROM rabs_aps_runs WHERE rabs_unit_id = ? AND result = 'Pass' AND approved_at IS NOT NULL AND valid_until >= ? ORDER BY id DESC LIMIT 1"
        )
        .get(unit.id, today) as { id: number; aps_code: string; valid_until: string } | undefined

      if (!validApprovedAps || (latestAps && latestAps.result === 'Fail' && latestAps.id > validApprovedAps.id)) {
        recordAudit({
          actor: req.user!,
          action: 'RABS_CLEARANCE_BLOCKED_APS_EXPIRED',
          entityType: 'RabsBatchRun',
          entityId: run.run_code,
          summary: `Blocked clearance of ${run.run_code}: unit ${unit.unit_code} lacks a valid unexpired QA-approved APS Media Fill qualification.`,
          reason: body.reason,
        })
        res.status(400).json({
          error: `EU GMP Annex 1 §9.32 Hard-Stop: RABS unit ${unit.unit_code} has an expired or failed semi-annual APS Media Fill qualification.`,
          code: 'RABS_CLEARANCE_BLOCKED_APS_EXPIRED',
        })
        return
      }

      const now = new Date().toISOString()
      const outcome = runInTransaction(() => {
        db.prepare(`
          UPDATE rabs_batch_runs
          SET line_clearance_status = 'Cleared',
              cleared_by_id = ?,
              cleared_by_name = ?,
              cleared_at = ?,
              updated_at = ?
          WHERE id = ?
        `).run(req.user!.id, req.user!.full_name, now, now, id)

        const sig = recordESignature({
          entityType: 'RabsBatchRun',
          entityId: run.run_code,
          signerId: req.user!.id,
          signerName: req.user!.full_name,
          signerEmail: req.user!.email,
          signerRole: req.user!.role,
          meaning: 'RABS Line Clearance Approved',
          reason: body.reason,
          signedAt: now,
        })

        recordAudit({
          actor: req.user!,
          action: 'RABS_LINE_CLEARED',
          entityType: 'RabsBatchRun',
          entityId: run.run_code,
          summary: `Approved pre-batch RABS Line Clearance on ${run.run_code} (${unit.unit_code}, APS ${validApprovedAps.aps_code} valid until ${validApprovedAps.valid_until}).`,
          before: { line_clearance_status: 'Pending QA' },
          after: { line_clearance_status: 'Cleared', signature_hash: sig.signature_hash },
          reason: body.reason,
          timestamp: now,
        })

        return {
          run: db.prepare('SELECT * FROM rabs_batch_runs WHERE id = ?').get(id),
          signature: sig,
        }
      })

      res.status(200).json(outcome)
    } catch (err) {
      handleError(res, err)
    }
  }
)

// Start Aseptic Filling (PRODUCTION_OPERATOR ONLY; hard-stop if not QA Cleared)
rabsRouter.post(
  '/api/rabs/runs/:id/start',
  requireAuth,
  requireRole('PRODUCTION_OPERATOR'),
  (req, res) => {
    try {
      const id = Number(req.params.id)
      const run = db.prepare('SELECT * FROM rabs_batch_runs WHERE id = ?').get(id) as
        | { id: number; run_code: string; line_clearance_status: string; sanitization_expiry_at: string }
        | undefined
      if (!run) {
        res.status(404).json({ error: 'RABS batch run not found' })
        return
      }
      if (run.line_clearance_status !== 'Cleared') {
        recordAudit({
          actor: req.user!,
          action: 'RABS_UNAPPROVED_START_BLOCKED',
          entityType: 'RabsBatchRun',
          entityId: run.run_code,
          summary: `Blocked aseptic filling start on ${run.run_code}: status is "${run.line_clearance_status}" (must be "Cleared").`,
        })
        res.status(400).json({
          error: `Cannot start filling on ${run.run_code}: independent QA/QP e-signed Line Clearance is mandatory first (current status: ${run.line_clearance_status}).`,
          code: 'RABS_UNAPPROVED_START_BLOCKED',
        })
        return
      }
      if (new Date(run.sanitization_expiry_at).getTime() <= Date.now()) {
        recordAudit({
          actor: req.user!,
          action: 'RABS_CLEARANCE_BLOCKED_HOLD_EXPIRED',
          entityType: 'RabsBatchRun',
          entityId: run.run_code,
          summary: `Blocked filling start on ${run.run_code}: VHP clean hold expired at ${run.sanitization_expiry_at}.`,
        })
        res.status(400).json({
          error: `VHP clean hold expired at ${run.sanitization_expiry_at}; cannot begin aseptic filling.`,
          code: 'RABS_CLEARANCE_BLOCKED_HOLD_EXPIRED',
        })
        return
      }

      const now = new Date().toISOString()
      db.prepare(
        "UPDATE rabs_batch_runs SET line_clearance_status = 'In Filling', started_at = ?, updated_at = ? WHERE id = ?"
      ).run(now, now, id)

      recordAudit({
        actor: req.user!,
        action: 'RABS_FILLING_STARTED',
        entityType: 'RabsBatchRun',
        entityId: run.run_code,
        summary: `Started aseptic filling on ${run.run_code}.`,
        before: { line_clearance_status: 'Cleared' },
        after: { line_clearance_status: 'In Filling', started_at: now },
        timestamp: now,
      })

      res.json({ run: db.prepare('SELECT * FROM rabs_batch_runs WHERE id = ?').get(id) })
    } catch (err) {
      handleError(res, err)
    }
  }
)

// Complete Aseptic Filling (PRODUCTION_OPERATOR ONLY; increments active glove usage cycles)
rabsRouter.post(
  '/api/rabs/runs/:id/complete',
  requireAuth,
  requireRole('PRODUCTION_OPERATOR'),
  (req, res) => {
    try {
      const id = Number(req.params.id)
      const run = db.prepare('SELECT * FROM rabs_batch_runs WHERE id = ?').get(id) as
        | { id: number; run_code: string; rabs_unit_id: number; line_clearance_status: string }
        | undefined
      if (!run) {
        res.status(404).json({ error: 'RABS batch run not found' })
        return
      }
      if (run.line_clearance_status !== 'In Filling') {
        res.status(400).json({
          error: `Only runs in "In Filling" status can be completed (current status: ${run.line_clearance_status}).`,
        })
        return
      }

      const now = new Date().toISOString()
      runInTransaction(() => {
        db.prepare(
          "UPDATE rabs_batch_runs SET line_clearance_status = 'Completed', completed_at = ?, updated_at = ? WHERE id = ?"
        ).run(now, now, id)

        // Increment usage cycles on active gloves mounted on this RABS unit
        const gloves = db
          .prepare("SELECT id, cycles_used, max_cycles FROM rabs_gloves WHERE rabs_unit_id = ? AND status = 'Active'")
          .all(run.rabs_unit_id) as Array<{ id: number; cycles_used: number; max_cycles: number }>
        for (const g of gloves) {
          const nextCycles = g.cycles_used + 1
          const nextStatus = nextCycles >= g.max_cycles ? 'Replacement Required' : 'Active'
          db.prepare('UPDATE rabs_gloves SET cycles_used = ?, status = ?, updated_at = ? WHERE id = ?').run(
            nextCycles,
            nextStatus,
            now,
            g.id
          )
        }

        recordAudit({
          actor: req.user!,
          action: 'RABS_RUN_COMPLETED',
          entityType: 'RabsBatchRun',
          entityId: run.run_code,
          summary: `Completed aseptic filling run ${run.run_code}; incremented glove run cycles.`,
          before: { line_clearance_status: 'In Filling' },
          after: { line_clearance_status: 'Completed', completed_at: now },
          timestamp: now,
        })
      })

      res.json({ run: db.prepare('SELECT * FROM rabs_batch_runs WHERE id = ?').get(id) })
    } catch (err) {
      handleError(res, err)
    }
  }
)

// Append-only RABS Glove Interventions & Door Interlock Breach Handler
function handleRabsIntervention(req: import('express').Request, res: import('express').Response): void {
  try {
    const id = Number(req.params.id)
    const body = z
      .object({
        intervention_type: z.enum([
          'Inherent',
          'Corrective',
          'Door Opening - Authorized',
          'Door Breach - Unauthorized',
        ]),
        glove_port_code: z.string().nullable().optional(),
        description: z.string().min(4),
        duration_seconds: z.number().int().min(0).default(30),
        aseptic_line_stopped: z.union([z.boolean(), z.number().int().min(0).max(1)]).default(1),
        units_cleared_count: z.number().int().min(0).default(0),
        door_opened: z.union([z.boolean(), z.number().int().min(0).max(1)]).default(0),
      })
      .parse(req.body)

    const run = db.prepare('SELECT * FROM rabs_batch_runs WHERE id = ?').get(id) as
      | {
          id: number
          run_code: string
          rabs_unit_id: number
          product_name: string
          batch_number: string
          line_clearance_status: string
        }
      | undefined
    if (!run) {
      res.status(404).json({ error: 'RABS batch run not found' })
      return
    }

    if (
      (body.intervention_type === 'Inherent' || body.intervention_type === 'Corrective') &&
      (!body.glove_port_code || !body.glove_port_code.trim())
    ) {
      res.status(400).json({
        error: `glove_port_code is required for ${body.intervention_type} glove-port interventions.`,
      })
      return
    }

    const doorOpenedBool =
      body.door_opened === true ||
      body.door_opened === 1 ||
      body.intervention_type === 'Door Breach - Unauthorized' ||
      body.intervention_type === 'Door Opening - Authorized'
    const lineStoppedInt = body.aseptic_line_stopped === true || body.aseptic_line_stopped === 1 ? 1 : 0
    const isUnauthorizedBreach =
      body.intervention_type === 'Door Breach - Unauthorized' ||
      (doorOpenedBool && run.line_clearance_status === 'In Filling')

    const now = new Date().toISOString()

    const outcome = runInTransaction(() => {
      const unit = db.prepare('SELECT id, unit_code, status FROM rabs_units WHERE id = ?').get(run.rabs_unit_id) as {
        id: number
        unit_code: string
        status: string
      }

      const intRes = db
        .prepare(`
          INSERT INTO rabs_interventions (
            run_id, intervention_type, glove_port_code, description,
            operator_id, operator_name, duration_seconds, aseptic_line_stopped,
            units_cleared_count, door_opened, timestamp
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          id,
          body.intervention_type,
          body.glove_port_code ?? null,
          body.description,
          req.user!.id,
          req.user!.full_name,
          body.duration_seconds,
          lineStoppedInt,
          body.units_cleared_count,
          doorOpenedBool ? 1 : 0,
          now
        )
      const interventionId = Number(intRes.lastInsertRowid)

      let deviation: Record<string, unknown> | null = null

      if (isUnauthorizedBreach) {
        db.prepare(
          "UPDATE rabs_batch_runs SET line_clearance_status = 'Halted - Breach', updated_at = ? WHERE id = ?"
        ).run(now, id)
        db.prepare("UPDATE rabs_units SET status = 'Locked - Deviation', updated_at = ? WHERE id = ?").run(
          now,
          unit.id
        )

        const batchSamples = db
          .prepare("SELECT id, sample_code, status, storage_location FROM samples WHERE batch_number = ? AND status != 'Released'")
          .all(run.batch_number) as Array<{
            id: number
            sample_code: string
            status: string
            storage_location: string
          }>
        const primarySample = batchSamples[0]

        const devCode = nextSequenceCode('investigations', 'record_code', 'DEV')
        const targetClose = addDaysIso(now.slice(0, 10), 5)
        const devIns = db
          .prepare(`
            INSERT INTO investigations (
              record_code, record_type, severity, title, description,
              related_sample_id, related_sample_code, related_batch_number,
              related_rabs_run_id, related_rabs_unit_id,
              owner_id, owner_name, status, target_close_date, opened_at
            ) VALUES (?, 'Deviation', 'Critical', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Open', ?, ?)
          `)
          .run(
            devCode,
            `Critical RABS Door Interlock Breach — ${unit.unit_code} (${run.batch_number})`,
            `Unauthorized RABS door opening detected during active filling on ${run.run_code} (${unit.unit_code}, Batch ${run.batch_number}). Filling immediately halted, RABS unit locked, and linked batch samples quarantined. Details: ${body.description}`,
            primarySample?.id ?? null,
            primarySample?.sample_code ?? null,
            run.batch_number,
            run.id,
            unit.id,
            req.user!.id,
            req.user!.full_name,
            targetClose,
            now
          )
        const devId = Number(devIns.lastInsertRowid)
        db.prepare('UPDATE rabs_interventions SET linked_deviation_id = ? WHERE id = ?').run(devId, interventionId)

        for (const s of batchSamples) {
          db.prepare("UPDATE samples SET status = 'Quarantined', updated_at = ? WHERE id = ?").run(now, s.id)
          db.prepare(`
            INSERT INTO custody_events (
              sample_id, event_type, from_location, to_location, handled_by_id,
              handled_by_name, condition_notes, timestamp, seal_intact
            ) VALUES (?, 'Status Change', ?, ?, ?, ?, ?, ?, 1)
          `).run(
            s.id,
            s.storage_location,
            s.storage_location,
            req.user!.id,
            req.user!.full_name,
            `Auto-quarantined due to RABS Door Interlock Breach on ${run.run_code} (${devCode}).`,
            now
          )
        }

        deviation = db.prepare('SELECT * FROM investigations WHERE id = ?').get(devId) as Record<string, unknown>

        recordAudit({
          actor: req.user!,
          action: 'RABS_DOOR_BREACH_HALT',
          entityType: 'RabsBatchRun',
          entityId: run.run_code,
          summary: `CRITICAL RABS DOOR BREACH on ${run.run_code} (${unit.unit_code}): run halted, unit locked, Critical Deviation ${devCode} opened, ${batchSamples.length} batch sample(s) quarantined.`,
          before: { line_clearance_status: run.line_clearance_status, unit_status: unit.status },
          after: {
            line_clearance_status: 'Halted - Breach',
            unit_status: 'Locked - Deviation',
            deviation_code: devCode,
            quarantined_samples: batchSamples.map((s) => s.sample_code),
          },
          reason: body.description,
          timestamp: now,
        })
      } else if (body.intervention_type === 'Corrective') {
        const correctiveCount = (
          db
            .prepare("SELECT COUNT(*) as c FROM rabs_interventions WHERE run_id = ? AND intervention_type = 'Corrective'")
            .get(id) as { c: number }
        ).c

        if (correctiveCount > 3) {
          const primarySample = db
            .prepare('SELECT id, sample_code FROM samples WHERE batch_number = ? ORDER BY id ASC LIMIT 1')
            .get(run.batch_number) as { id: number; sample_code: string } | undefined

          const devCode = nextSequenceCode('investigations', 'record_code', 'DEV')
          const targetClose = addDaysIso(now.slice(0, 10), 10)
          const devIns = db
            .prepare(`
              INSERT INTO investigations (
                record_code, record_type, severity, title, description,
                related_sample_id, related_sample_code, related_batch_number,
                related_rabs_run_id, related_rabs_unit_id,
                owner_id, owner_name, status, target_close_date, opened_at
              ) VALUES (?, 'Deviation', 'Major', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Open', ?, ?)
            `)
            .run(
              devCode,
              `Corrective Intervention Count Exceeded Validated APS Ceiling (${correctiveCount}/3) — ${run.run_code}`,
              `Batch ${run.batch_number} on ${unit.unit_code} recorded ${correctiveCount} Corrective RABS glove-port interventions, exceeding the validated APS ceiling of 3 per batch. Latest intervention (${body.glove_port_code}): ${body.description}`,
              primarySample?.id ?? null,
              primarySample?.sample_code ?? null,
              run.batch_number,
              run.id,
              unit.id,
              req.user!.id,
              req.user!.full_name,
              targetClose,
              now
            )
          const devId = Number(devIns.lastInsertRowid)
          db.prepare('UPDATE rabs_interventions SET linked_deviation_id = ? WHERE id = ?').run(devId, interventionId)
          deviation = db.prepare('SELECT * FROM investigations WHERE id = ?').get(devId) as Record<string, unknown>

          recordAudit({
            actor: req.user!,
            action: 'RABS_INTERVENTION_LIMIT_EXCEEDED',
            entityType: 'RabsBatchRun',
            entityId: run.run_code,
            summary: `Corrective intervention #${correctiveCount} exceeded validated APS ceiling (3) on ${run.run_code}: Major Deviation ${devCode} auto-opened.`,
            after: { corrective_count: correctiveCount, deviation_code: devCode, glove_port_code: body.glove_port_code },
            reason: body.description,
            timestamp: now,
          })
        } else {
          recordAudit({
            actor: req.user!,
            action: 'RABS_INTERVENTION_LOGGED',
            entityType: 'RabsBatchRun',
            entityId: run.run_code,
            summary: `Logged Corrective glove intervention #${correctiveCount} on ${run.run_code} (port ${body.glove_port_code}, ${body.units_cleared_count} units cleared).`,
            after: { intervention_type: body.intervention_type, glove_port_code: body.glove_port_code, corrective_count: correctiveCount },
            timestamp: now,
          })
        }
      } else {
        recordAudit({
          actor: req.user!,
          action: 'RABS_INTERVENTION_LOGGED',
          entityType: 'RabsBatchRun',
          entityId: run.run_code,
          summary: `Logged ${body.intervention_type} event on ${run.run_code}${body.glove_port_code ? ` (${body.glove_port_code})` : ''}.`,
          after: { intervention_type: body.intervention_type, glove_port_code: body.glove_port_code ?? null },
          timestamp: now,
        })
      }

      return {
        intervention: db.prepare('SELECT * FROM rabs_interventions WHERE id = ?').get(interventionId),
        run: db.prepare('SELECT * FROM rabs_batch_runs WHERE id = ?').get(id),
        unit: db.prepare('SELECT * FROM rabs_units WHERE id = ?').get(unit.id),
        deviation,
      }
    })

    res.status(201).json(outcome)
  } catch (err) {
    handleError(res, err)
  }
}

rabsRouter.post(
  '/api/rabs/runs/:id/interventions',
  requireAuth,
  requireRole('PRODUCTION_OPERATOR'),
  handleRabsIntervention
)
rabsRouter.post(
  '/api/rabs/runs/:id/door-events',
  requireAuth,
  requireRole('PRODUCTION_OPERATOR'),
  handleRabsIntervention
)

// ==================== US-003: RABS GLOVE & SLEEVE INTEGRITY TESTING ====================

rabsRouter.get('/api/rabs/units/:unitId/gloves', requireAuth, (req, res) => {
  try {
    const unitId = Number(req.params.unitId)
    const gloves = db
      .prepare(`
        SELECT g.*,
          (SELECT COUNT(*) FROM rabs_glove_leak_tests t WHERE t.glove_id = g.id) as test_count,
          (SELECT t.test_phase FROM rabs_glove_leak_tests t WHERE t.glove_id = g.id ORDER BY t.id DESC LIMIT 1) as last_test_phase,
          (SELECT t.pressure_decay_pa FROM rabs_glove_leak_tests t WHERE t.glove_id = g.id ORDER BY t.id DESC LIMIT 1) as last_decay_pa
        FROM rabs_gloves g
        WHERE g.rabs_unit_id = ?
        ORDER BY CASE g.status WHEN 'Retired' THEN 2 ELSE 1 END, g.port_code ASC, g.id DESC
      `)
      .all(unitId)
    res.json({ gloves })
  } catch (err) {
    handleError(res, err)
  }
})

rabsRouter.post(
  '/api/rabs/units/:unitId/gloves',
  requireAuth,
  requireRole('PRODUCTION_OPERATOR', 'MICROBIOLOGIST'),
  (req, res) => {
    try {
      const unitId = Number(req.params.unitId)
      const unit = db.prepare('SELECT id, unit_code FROM rabs_units WHERE id = ?').get(unitId) as
        | { id: number; unit_code: string }
        | undefined
      if (!unit) {
        res.status(404).json({ error: 'RABS unit not found' })
        return
      }
      const body = z
        .object({
          port_code: z.string().min(2),
          glove_serial: z.string().min(3),
          material: z.string().min(2).default('CSM Hypalon 0.4mm'),
          lot_number: z.string().min(2),
          expiry_date: z.string().min(8),
          max_cycles: z.number().int().positive().default(10),
        })
        .parse(req.body)

      const now = new Date().toISOString()
      const ins = db
        .prepare(`
          INSERT INTO rabs_gloves (
            rabs_unit_id, port_code, glove_serial, material, lot_number, installed_at,
            expiry_date, max_cycles, cycles_used, status, last_test_result, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'Active', NULL, ?)
        `)
        .run(
          unitId,
          body.port_code,
          body.glove_serial,
          body.material,
          body.lot_number,
          now,
          body.expiry_date,
          body.max_cycles,
          now
        )
      const glove = db.prepare('SELECT * FROM rabs_gloves WHERE id = ?').get(Number(ins.lastInsertRowid))
      recordAudit({
        actor: req.user!,
        action: 'RABS_GLOVE_INSTALLED',
        entityType: 'RabsGlove',
        entityId: body.glove_serial,
        summary: `Installed glove ${body.glove_serial} on ${unit.unit_code} port ${body.port_code} (Lot ${body.lot_number}).`,
        after: glove,
        timestamp: now,
      })
      res.status(201).json({ glove })
    } catch (err) {
      handleError(res, err)
    }
  }
)

rabsRouter.get('/api/rabs/gloves/:id/leak-tests', requireAuth, (req, res) => {
  try {
    const id = Number(req.params.id)
    const leak_tests = db
      .prepare(`
        SELECT t.*, e.asset_code as tester_code, e.name as tester_name
        FROM rabs_glove_leak_tests t
        JOIN equipment e ON e.id = t.tester_equipment_id
        WHERE t.glove_id = ?
        ORDER BY t.id DESC
      `)
      .all(id)
    res.json({ leak_tests })
  } catch (err) {
    handleError(res, err)
  }
})

// US-003: Record Automated Pressure-Decay Leak Test (PRODUCTION_OPERATOR or MICROBIOLOGIST ONLY)
rabsRouter.post(
  '/api/rabs/gloves/:id/leak-tests',
  requireAuth,
  requireRole('PRODUCTION_OPERATOR', 'MICROBIOLOGIST'),
  (req, res) => {
    try {
      const id = Number(req.params.id)
      const body = z
        .object({
          run_id: z.number().int().positive().nullable().optional(),
          test_phase: z.enum(['Pre-Use', 'Post-Use', 'Periodic', 'Post-Replacement']),
          tester_equipment_id: z.number().int().positive(),
          test_pressure_pa: z.number().positive().default(1000),
          pressure_decay_pa: z.number().min(0),
          max_allowed_decay_pa: z.number().positive().default(50.0),
          hold_duration_sec: z.number().int().positive().default(180),
          visual_inspection: z.enum(['Pass', 'Tear / Pinhole', 'Discoloration / Wear']).default('Pass'),
          notes: z.string().optional(),
        })
        .parse(req.body)

      const glove = db.prepare('SELECT * FROM rabs_gloves WHERE id = ?').get(id) as
        | {
            id: number
            rabs_unit_id: number
            port_code: string
            glove_serial: string
            expiry_date: string
            max_cycles: number
            cycles_used: number
            status: string
          }
        | undefined
      if (!glove) {
        res.status(404).json({ error: 'RABS glove not found' })
        return
      }

      const today = todayIsoDate()

      // Hard-Stop 1: Calibrated Operational Leak Tester
      const tester = db
        .prepare('SELECT id, asset_code, name, status, next_calibration_due FROM equipment WHERE id = ?')
        .get(body.tester_equipment_id) as
        | { id: number; asset_code: string; name: string; status: string; next_calibration_due: string }
        | undefined
      if (!tester) {
        res.status(404).json({ error: `Leak tester equipment ID ${body.tester_equipment_id} not found.` })
        return
      }
      if (tester.status !== 'Operational' || tester.next_calibration_due < today) {
        recordAudit({
          actor: req.user!,
          action: 'RABS_GLOVE_TEST_BLOCKED_EQUIPMENT',
          entityType: 'RabsGlove',
          entityId: glove.glove_serial,
          summary: `Blocked glove leak test on ${glove.port_code}: tester ${tester.asset_code} is ${tester.status} (cal due ${tester.next_calibration_due}).`,
          reason: 'EU GMP Annex 1 §4.21 calibrated glove leak tester requirement',
        })
        res.status(400).json({
          error: `Glove leak tester ${tester.asset_code} (${tester.name}) is non-compliant (status: ${tester.status}, cal due: ${tester.next_calibration_due}).`,
          code: 'RABS_GLOVE_TEST_BLOCKED_EQUIPMENT',
        })
        return
      }

      // Hard-Stop 2: Glove Cycle Limit / Expiry on Pre-Use
      if (
        body.test_phase === 'Pre-Use' &&
        (glove.cycles_used >= glove.max_cycles || glove.expiry_date < today)
      ) {
        const now = new Date().toISOString()
        db.prepare("UPDATE rabs_gloves SET status = 'Replacement Required', updated_at = ? WHERE id = ?").run(
          now,
          glove.id
        )
        recordAudit({
          actor: req.user!,
          action: 'RABS_GLOVE_CYCLE_LIMIT_EXCEEDED',
          entityType: 'RabsGlove',
          entityId: glove.glove_serial,
          summary: `Blocked Pre-Use leak test on ${glove.port_code} (${glove.glove_serial}): cycles ${glove.cycles_used}/${glove.max_cycles}, expiry ${glove.expiry_date}. Marked Replacement Required.`,
          before: { status: glove.status, cycles_used: glove.cycles_used },
          after: { status: 'Replacement Required' },
          timestamp: now,
        })
        res.status(400).json({
          error: `Glove ${glove.port_code} (${glove.glove_serial}) has reached its lifecycle limit (cycles ${glove.cycles_used}/${glove.max_cycles}, expiry ${glove.expiry_date}) and requires replacement before Pre-Use clearance.`,
          code: 'RABS_GLOVE_CYCLE_LIMIT_EXCEEDED',
        })
        return
      }

      // Deterministic server-side Pass/Fail (cannot be overridden by client!)
      const decayFailed = body.pressure_decay_pa > body.max_allowed_decay_pa
      const visualFailed = body.visual_inspection !== 'Pass'
      const overallResult: 'Pass' | 'Fail' = decayFailed || visualFailed ? 'Fail' : 'Pass'
      const now = new Date().toISOString()

      const outcome = runInTransaction(() => {
        const unit = db.prepare('SELECT id, unit_code, status FROM rabs_units WHERE id = ?').get(glove.rabs_unit_id) as {
          id: number
          unit_code: string
          status: string
        }

        const ltIns = db
          .prepare(`
            INSERT INTO rabs_glove_leak_tests (
              glove_id, run_id, test_phase, tester_equipment_id, test_pressure_pa,
              pressure_decay_pa, max_allowed_decay_pa, hold_duration_sec, visual_inspection,
              overall_result, tested_by_id, tested_by_name, tested_at, notes
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            glove.id,
            body.run_id ?? null,
            body.test_phase,
            tester.id,
            body.test_pressure_pa,
            body.pressure_decay_pa,
            body.max_allowed_decay_pa,
            body.hold_duration_sec,
            body.visual_inspection,
            overallResult,
            req.user!.id,
            req.user!.full_name,
            now,
            body.notes ?? null
          )
        const leakTestId = Number(ltIns.lastInsertRowid)

        let deviation: Record<string, unknown> | null = null

        if (overallResult === 'Pass') {
          db.prepare(
            "UPDATE rabs_gloves SET status = 'Active', last_test_result = 'Pass', last_tested_at = ?, updated_at = ? WHERE id = ?"
          ).run(now, now, glove.id)

          recordAudit({
            actor: req.user!,
            action: 'RABS_GLOVE_LEAK_TEST_PASS',
            entityType: 'RabsGlove',
            entityId: glove.glove_serial,
            summary: `${body.test_phase} leak test PASSED on ${glove.port_code} (${body.pressure_decay_pa}/${body.max_allowed_decay_pa} Pa, visual: Pass, tester: ${tester.asset_code}).`,
            after: { overall_result: 'Pass', pressure_decay_pa: body.pressure_decay_pa, test_phase: body.test_phase },
            timestamp: now,
          })
        } else {
          db.prepare(
            "UPDATE rabs_gloves SET status = 'Failed - Quarantined', last_test_result = 'Fail', last_tested_at = ?, updated_at = ? WHERE id = ?"
          ).run(now, now, glove.id)

          if (visualFailed && !decayFailed) {
            recordAudit({
              actor: req.user!,
              action: 'RABS_GLOVE_FAIL_VISUAL',
              entityType: 'RabsGlove',
              entityId: glove.glove_serial,
              summary: `Forced Fail on ${glove.port_code}: visual inspection "${body.visual_inspection}" overrode passing pressure decay (${body.pressure_decay_pa} Pa).`,
              after: { overall_result: 'Fail', visual_inspection: body.visual_inspection, status: 'Failed - Quarantined' },
              timestamp: now,
            })
          }

          if (body.test_phase === 'Post-Use') {
            db.prepare("UPDATE rabs_units SET status = 'Locked - Deviation', updated_at = ? WHERE id = ?").run(
              now,
              unit.id
            )

            // Resolve batch run & batch samples
            const linkedRun = (
              body.run_id
                ? db.prepare('SELECT id, run_code, batch_number FROM rabs_batch_runs WHERE id = ?').get(body.run_id)
                : db
                    .prepare('SELECT id, run_code, batch_number FROM rabs_batch_runs WHERE rabs_unit_id = ? ORDER BY id DESC LIMIT 1')
                    .get(unit.id)
            ) as { id: number; run_code: string; batch_number: string } | undefined

            const batchSamples = linkedRun
              ? (db
                  .prepare("SELECT id, sample_code, status, storage_location FROM samples WHERE batch_number = ? AND status != 'Released'")
                  .all(linkedRun.batch_number) as Array<{
                    id: number
                    sample_code: string
                    status: string
                    storage_location: string
                  }>)
              : []
            const primarySample = batchSamples[0]

            const devCode = nextSequenceCode('investigations', 'record_code', 'DEV')
            const targetClose = addDaysIso(now.slice(0, 10), 5)
            const devIns = db
              .prepare(`
                INSERT INTO investigations (
                  record_code, record_type, severity, title, description,
                  related_sample_id, related_sample_code, related_batch_number,
                  related_rabs_run_id, related_rabs_unit_id,
                  owner_id, owner_name, status, target_close_date, opened_at
                ) VALUES (?, 'Deviation', 'Critical', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Open', ?, ?)
              `)
              .run(
                devCode,
                `Post-Use RABS Glove Integrity Failure — ${glove.port_code} (${linkedRun?.batch_number || unit.unit_code})`,
                `Post-Use pressure-decay leak test FAILED on ${glove.port_code} (${glove.glove_serial}) at ${body.pressure_decay_pa} Pa (limit ${body.max_allowed_decay_pa} Pa; visual: ${body.visual_inspection}). RABS unit ${unit.unit_code} locked and batch samples quarantined per EU GMP Annex 1 §4.21.`,
                primarySample?.id ?? null,
                primarySample?.sample_code ?? null,
                linkedRun?.batch_number ?? null,
                linkedRun?.id ?? null,
                unit.id,
                req.user!.id,
                req.user!.full_name,
                targetClose,
                now
              )
            const devId = Number(devIns.lastInsertRowid)
            db.prepare('UPDATE rabs_glove_leak_tests SET linked_deviation_id = ? WHERE id = ?').run(devId, leakTestId)

            for (const s of batchSamples) {
              db.prepare("UPDATE samples SET status = 'Quarantined', updated_at = ? WHERE id = ?").run(now, s.id)
              db.prepare(`
                INSERT INTO custody_events (
                  sample_id, event_type, from_location, to_location, handled_by_id,
                  handled_by_name, condition_notes, timestamp, seal_intact
                ) VALUES (?, 'Status Change', ?, ?, ?, ?, ?, ?, 1)
              `).run(
                s.id,
                s.storage_location,
                s.storage_location,
                req.user!.id,
                req.user!.full_name,
                `Auto-quarantined due to Post-Use RABS glove leak failure on ${glove.port_code} (${devCode}).`,
                now
              )
            }

            deviation = db.prepare('SELECT * FROM investigations WHERE id = ?').get(devId) as Record<string, unknown>

            recordAudit({
              actor: req.user!,
              action: 'RABS_POST_USE_GLOVE_BREACH',
              entityType: 'RabsGlove',
              entityId: glove.glove_serial,
              summary: `CRITICAL Post-Use glove leak failure on ${glove.port_code} (${body.pressure_decay_pa} Pa): unit ${unit.unit_code} locked, Critical Deviation ${devCode} opened, ${batchSamples.length} batch sample(s) quarantined.`,
              before: { glove_status: glove.status, unit_status: unit.status },
              after: {
                glove_status: 'Failed - Quarantined',
                unit_status: 'Locked - Deviation',
                deviation_code: devCode,
                quarantined_samples: batchSamples.map((s) => s.sample_code),
              },
              timestamp: now,
            })
          } else {
            if (unit.status !== 'Locked - Deviation') {
              db.prepare("UPDATE rabs_units SET status = 'Sanitization Required', updated_at = ? WHERE id = ?").run(
                now,
                unit.id
              )
            }
            recordAudit({
              actor: req.user!,
              action: 'RABS_GLOVE_LEAK_TEST_FAIL',
              entityType: 'RabsGlove',
              entityId: glove.glove_serial,
              summary: `${body.test_phase} leak test FAILED on ${glove.port_code} (${body.pressure_decay_pa} Pa, visual: ${body.visual_inspection}); glove quarantined and unit marked Sanitization Required.`,
              after: { overall_result: 'Fail', status: 'Failed - Quarantined' },
              timestamp: now,
            })
          }
        }

        return {
          leak_test: db.prepare('SELECT * FROM rabs_glove_leak_tests WHERE id = ?').get(leakTestId),
          glove: db.prepare('SELECT * FROM rabs_gloves WHERE id = ?').get(glove.id),
          unit: db.prepare('SELECT * FROM rabs_units WHERE id = ?').get(unit.id),
          deviation,
        }
      })

      res.status(201).json(outcome)
    } catch (err) {
      handleError(res, err)
    }
  }
)

// US-003: Replace RABS Glove (retire old, mount new with cycles_used = 0 & last_test_result = null)
rabsRouter.post(
  '/api/rabs/gloves/:id/replace',
  requireAuth,
  requireRole('PRODUCTION_OPERATOR', 'MICROBIOLOGIST'),
  (req, res) => {
    try {
      const id = Number(req.params.id)
      const body = z
        .object({
          glove_serial: z.string().min(3),
          lot_number: z.string().min(2),
          expiry_date: z.string().min(8),
          material: z.string().min(2).optional(),
          max_cycles: z.number().int().positive().default(10),
          reason: z.string().min(4),
        })
        .parse(req.body)

      const oldGlove = db.prepare('SELECT * FROM rabs_gloves WHERE id = ?').get(id) as
        | {
            id: number
            rabs_unit_id: number
            port_code: string
            glove_serial: string
            material: string
            lot_number: string
            status: string
          }
        | undefined
      if (!oldGlove) {
        res.status(404).json({ error: 'RABS glove not found' })
        return
      }

      const now = new Date().toISOString()
      const outcome = runInTransaction(() => {
        db.prepare("UPDATE rabs_gloves SET status = 'Retired', updated_at = ? WHERE id = ?").run(now, oldGlove.id)

        const ins = db
          .prepare(`
            INSERT INTO rabs_gloves (
              rabs_unit_id, port_code, glove_serial, material, lot_number, installed_at,
              expiry_date, max_cycles, cycles_used, status, last_test_result, last_tested_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'Active', NULL, NULL, ?)
          `)
          .run(
            oldGlove.rabs_unit_id,
            oldGlove.port_code,
            body.glove_serial,
            body.material || oldGlove.material,
            body.lot_number,
            now,
            body.expiry_date,
            body.max_cycles,
            now
          )
        const newId = Number(ins.lastInsertRowid)

        recordAudit({
          actor: req.user!,
          action: 'RABS_GLOVE_REPLACED',
          entityType: 'RabsGlove',
          entityId: oldGlove.port_code,
          summary: `Replaced glove on port ${oldGlove.port_code}: retired ${oldGlove.glove_serial} (Lot ${oldGlove.lot_number}) → mounted ${body.glove_serial} (Lot ${body.lot_number}).`,
          before: { glove_serial: oldGlove.glove_serial, lot_number: oldGlove.lot_number, status: oldGlove.status },
          after: { glove_serial: body.glove_serial, lot_number: body.lot_number, cycles_used: 0, last_test_result: null },
          reason: body.reason,
          timestamp: now,
        })

        return {
          retired_glove: db.prepare('SELECT * FROM rabs_gloves WHERE id = ?').get(oldGlove.id),
          new_glove: db.prepare('SELECT * FROM rabs_gloves WHERE id = ?').get(newId),
        }
      })

      res.status(201).json(outcome)
    } catch (err) {
      handleError(res, err)
    }
  }
)

// ==================== US-008: RABS ASEPTIC PROCESS SIMULATION (MEDIA FILL / APS) ====================

rabsRouter.get('/api/rabs/aps-runs', requireAuth, (_req, res) => {
  try {
    const aps_runs = db
      .prepare(`
        SELECT a.*, u.unit_code, u.name as unit_name, r.item_code as media_code, r.name as media_name, r.lot_number as media_lot
        FROM rabs_aps_runs a
        JOIN rabs_units u ON u.id = a.rabs_unit_id
        JOIN reagents r ON r.id = a.media_reagent_id
        ORDER BY a.id DESC
      `)
      .all()
    res.json({ aps_runs })
  } catch (err) {
    handleError(res, err)
  }
})

// Register APS Media Fill Run (MICROBIOLOGIST ONLY per US-008 & US-010 RBAC)
rabsRouter.post(
  '/api/rabs/aps-runs',
  requireAuth,
  requireRole('MICROBIOLOGIST'),
  (req, res) => {
    try {
      const body = z
        .object({
          rabs_unit_id: z.number().int().positive(),
          protocol_ref: z.string().min(3),
          smoke_study_ref: z.string().min(3),
          container_format: z.string().min(3).default('10 mL Type I Glass Vial + 20mm Stopper'),
          media_reagent_id: z.number().int().positive(),
          gpt_passed: z.union([z.boolean(), z.number().int().min(0).max(1)]),
          units_filled: z.number().int().min(5000),
          units_incubated: z.number().int().positive(),
          inherent_interventions_simulated: z.number().int().min(1),
          corrective_interventions_simulated: z.number().int().min(1),
          stage1_temp_c: z.number(),
          stage1_days: z.number().int(),
          stage2_temp_c: z.number(),
          stage2_days: z.number().int(),
          executed_at: z.string().min(8).optional(),
          notes: z.string().optional(),
        })
        .parse(req.body)

      const unit = db.prepare('SELECT id, unit_code FROM rabs_units WHERE id = ?').get(body.rabs_unit_id) as
        | { id: number; unit_code: string }
        | undefined
      if (!unit) {
        res.status(404).json({ error: 'RABS unit not found' })
        return
      }

      const today = todayIsoDate()
      const gptPassed = body.gpt_passed === true || body.gpt_passed === 1

      // Hard-Stop 1: TSB Micro Media & GPT Pass Check
      const media = db.prepare('SELECT * FROM reagents WHERE id = ?').get(body.media_reagent_id) as
        | { id: number; item_code: string; name: string; category: string; status: string; expiry_date: string }
        | undefined
      if (
        !media ||
        media.category !== 'Micro Media' ||
        media.status === 'Expired' ||
        media.status === 'Quarantined' ||
        media.expiry_date < today ||
        !gptPassed
      ) {
        recordAudit({
          actor: req.user!,
          action: 'RABS_APS_BLOCKED_MEDIA_GPT',
          entityType: 'RabsApsRun',
          entityId: unit.unit_code,
          summary: `Blocked APS Media Fill registration on ${unit.unit_code}: invalid/expired Micro Media or failed GPT (gpt_passed=${gptPassed}).`,
          reason: 'EU GMP Annex 1 §9.36 fertile GPT-verified media requirement',
        })
        res.status(400).json({
          error:
            'EU GMP Annex 1 Hard-Stop: APS Media Fill requires unexpired, non-quarantined Micro Media with passing Growth Promotion Test (gpt_passed = 1).',
          code: 'RABS_APS_BLOCKED_MEDIA_GPT',
        })
        return
      }

      // Hard-Stop 2: Annex 1 Dual-Stage 14-Day Incubation Parameters
      if (
        body.stage1_temp_c < 20.0 ||
        body.stage1_temp_c > 25.0 ||
        body.stage1_days < 7 ||
        body.stage2_temp_c < 30.0 ||
        body.stage2_temp_c > 35.0 ||
        body.stage2_days < 7
      ) {
        res.status(400).json({
          error:
            'EU GMP Annex 1 §9.43 Hard-Stop: Dual-stage incubation requires Stage 1 at 20–25°C for ≥7 days and Stage 2 at 30–35°C for ≥7 days (≥14 days total).',
          code: 'RABS_APS_INVALID_INCUBATION',
        })
        return
      }

      if (body.units_incubated > body.units_filled) {
        res.status(400).json({ error: 'units_incubated cannot exceed units_filled.' })
        return
      }

      const now = new Date().toISOString()
      const executedAt = body.executed_at || today

      const apsRun = runInTransaction(() => {
        const apsCode = nextSequenceCode('rabs_aps_runs', 'aps_code', 'APS')
        const ins = db
          .prepare(`
            INSERT INTO rabs_aps_runs (
              aps_code, rabs_unit_id, protocol_ref, smoke_study_ref, container_format,
              media_reagent_id, gpt_passed, units_filled, units_incubated,
              inherent_interventions_simulated, corrective_interventions_simulated,
              stage1_temp_c, stage1_days, stage2_temp_c, stage2_days,
              units_inspected, positive_units_found, result, executed_at, notes
            ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 'In Incubation', ?, ?)
          `)
          .run(
            apsCode,
            unit.id,
            body.protocol_ref,
            body.smoke_study_ref,
            body.container_format,
            media.id,
            body.units_filled,
            body.units_incubated,
            body.inherent_interventions_simulated,
            body.corrective_interventions_simulated,
            body.stage1_temp_c,
            body.stage1_days,
            body.stage2_temp_c,
            body.stage2_days,
            executedAt,
            body.notes ?? null
          )

        recordAudit({
          actor: req.user!,
          action: 'RABS_APS_REGISTERED',
          entityType: 'RabsApsRun',
          entityId: apsCode,
          summary: `Registered APS Media Fill ${apsCode} on ${unit.unit_code} (${body.units_filled} filled / ${body.units_incubated} incubated, Smoke Study ${body.smoke_study_ref}).`,
          after: { aps_code: apsCode, protocol_ref: body.protocol_ref, smoke_study_ref: body.smoke_study_ref, result: 'In Incubation' },
          timestamp: now,
        })

        return db.prepare('SELECT * FROM rabs_aps_runs WHERE id = ?').get(Number(ins.lastInsertRowid))
      })

      res.status(201).json({ aps_run: apsRun })
    } catch (err) {
      handleError(res, err)
    }
  }
)

// Record 100% APS Visual Inspection (MICROBIOLOGIST ONLY; zero-contaminated-unit target)
rabsRouter.post(
  '/api/rabs/aps-runs/:id/inspection',
  requireAuth,
  requireRole('MICROBIOLOGIST'),
  (req, res) => {
    try {
      const id = Number(req.params.id)
      const body = z
        .object({
          units_inspected: z.number().int().min(0),
          positive_units_found: z.number().int().min(0),
          reconciliation_notes: z.string().optional(),
        })
        .parse(req.body)

      const aps = db.prepare('SELECT * FROM rabs_aps_runs WHERE id = ?').get(id) as
        | {
            id: number
            aps_code: string
            rabs_unit_id: number
            units_incubated: number
            result: string
            notes: string | null
          }
        | undefined
      if (!aps) {
        res.status(404).json({ error: 'APS Media Fill run not found' })
        return
      }

      if (
        body.units_inspected !== aps.units_incubated &&
        (!body.reconciliation_notes || body.reconciliation_notes.trim().length < 10)
      ) {
        res.status(400).json({
          error: `100% inspection reconciliation required: units_inspected (${body.units_inspected}) differs from units_incubated (${aps.units_incubated}) without documented breakage/reconciliation notes (≥10 chars).`,
          code: 'RABS_APS_RECONCILIATION_REQUIRED',
        })
        return
      }

      const now = new Date().toISOString()
      const passed = body.positive_units_found === 0

      const outcome = runInTransaction(() => {
        const unit = db.prepare('SELECT id, unit_code, status FROM rabs_units WHERE id = ?').get(aps.rabs_unit_id) as {
          id: number
          unit_code: string
          status: string
        }

        let deviation: Record<string, unknown> | null = null
        let capa: Record<string, unknown> | null = null

        if (passed) {
          db.prepare(`
            UPDATE rabs_aps_runs
            SET units_inspected = ?, positive_units_found = 0, result = 'Pass',
                notes = COALESCE(?, notes)
            WHERE id = ?
          `).run(body.units_inspected, body.reconciliation_notes ?? null, id)

          recordAudit({
            actor: req.user!,
            action: 'RABS_APS_INSPECTION_PASSED',
            entityType: 'RabsApsRun',
            entityId: aps.aps_code,
            summary: `APS ${aps.aps_code} 100% visual inspection PASSED (0 positive units out of ${body.units_inspected} inspected). Ready for QA/QP qualification approval.`,
            after: { units_inspected: body.units_inspected, positive_units_found: 0, result: 'Pass' },
            timestamp: now,
          })
        } else {
          // Zero-contaminated-unit target breached: immediate Fail + RABS lockout + Critical Deviation + Critical CAPA
          db.prepare("UPDATE rabs_units SET status = 'Locked - Deviation', updated_at = ? WHERE id = ?").run(
            now,
            unit.id
          )

          const devCode = nextSequenceCode('investigations', 'record_code', 'DEV')
          const capaCode = nextSequenceCode('investigations', 'record_code', 'CAPA')
          const targetClose = addDaysIso(now.slice(0, 10), 15)

          const devIns = db
            .prepare(`
              INSERT INTO investigations (
                record_code, record_type, severity, title, description,
                related_rabs_unit_id, owner_id, owner_name, status, target_close_date, opened_at
              ) VALUES (?, 'Deviation', 'Critical', ?, ?, ?, ?, ?, 'Open', ?, ?)
            `)
            .run(
              devCode,
              `APS Media Fill Failure (${body.positive_units_found} Positive Unit) — ${unit.unit_code} (${aps.aps_code})`,
              `EU GMP Annex 1 §9.47 zero-contamination target failed on ${aps.aps_code} (${unit.unit_code}): ${body.positive_units_found} turbid/positive unit(s) detected out of ${body.units_inspected} inspected. RABS filling line immediately locked from commercial batch clearance.`,
              unit.id,
              req.user!.id,
              req.user!.full_name,
              targetClose,
              now
            )
          const devId = Number(devIns.lastInsertRowid)

          const capaIns = db
            .prepare(`
              INSERT INTO investigations (
                record_code, record_type, severity, title, description,
                related_rabs_unit_id, owner_id, owner_name, status, target_close_date, opened_at, parent_id
              ) VALUES (?, 'CAPA', 'Critical', ?, ?, ?, ?, ?, 'Open', ?, ?, ?)
            `)
            .run(
              capaCode,
              `APS Media Fill Failure — 3 Consecutive Passing Requalification Runs Required (${unit.unit_code})`,
              `Linked to ${devCode} / ${aps.aps_code}. Complete full aseptic root-cause investigation, microbial identification of positive unit(s), corrective actions, and 3 consecutive passing APS media fill requalification runs prior to returning ${unit.unit_code} to commercial service.`,
              unit.id,
              req.user!.id,
              req.user!.full_name,
              addDaysIso(now.slice(0, 10), 45),
              now,
              devId
            )
          const capaId = Number(capaIns.lastInsertRowid)

          db.prepare(`
            UPDATE rabs_aps_runs
            SET units_inspected = ?, positive_units_found = ?, result = 'Fail',
                linked_deviation_id = ?, linked_capa_id = ?, notes = COALESCE(?, notes)
            WHERE id = ?
          `).run(body.units_inspected, body.positive_units_found, devId, capaId, body.reconciliation_notes ?? null, id)

          deviation = db.prepare('SELECT * FROM investigations WHERE id = ?').get(devId) as Record<string, unknown>
          capa = db.prepare('SELECT * FROM investigations WHERE id = ?').get(capaId) as Record<string, unknown>

          recordAudit({
            actor: req.user!,
            action: 'RABS_APS_FAILED_LINE_LOCKED',
            entityType: 'RabsApsRun',
            entityId: aps.aps_code,
            summary: `CRITICAL APS FAILURE on ${aps.aps_code} (${unit.unit_code}): ${body.positive_units_found} positive unit(s) found. RABS unit locked, Critical Deviation ${devCode} & Critical CAPA ${capaCode} auto-opened.`,
            before: { result: aps.result, unit_status: unit.status },
            after: {
              result: 'Fail',
              positive_units_found: body.positive_units_found,
              unit_status: 'Locked - Deviation',
              deviation_code: devCode,
              capa_code: capaCode,
            },
            timestamp: now,
          })
        }

        return {
          aps_run: db.prepare('SELECT * FROM rabs_aps_runs WHERE id = ?').get(id),
          unit: db.prepare('SELECT * FROM rabs_units WHERE id = ?').get(unit.id),
          deviation,
          capa,
        }
      })

      res.status(200).json(outcome)
    } catch (err) {
      handleError(res, err)
    }
  }
)

// Approve Passing APS Qualification (QA_MANAGER / QP_APPROVER ONLY — MICROBIOLOGIST blocked SoD-08, ADMIN blocked SoD-06)
rabsRouter.post(
  '/api/rabs/aps-runs/:id/approve',
  requireAuth,
  requireRoleWithAudit(['QA_MANAGER', 'QP_APPROVER'], {
    auditAction: 'RBAC_ACCESS_DENIED',
    adminAuditAction: 'UD_SOD_ADMIN_PROHIBITED',
    entityType: 'RabsApsRun',
    sodRule: 'SoD-06/SoD-08',
    errorMessage: 'APS Media Fill qualification approval is restricted strictly to QA_MANAGER or QP_APPROVER.',
  }),
  (req, res) => {
    try {
      const id = Number(req.params.id)
      const body = z
        .object({
          password: z.string().min(1),
          reason: z.string().min(4).default('Verified 14-day dual-stage incubation and zero positive units.'),
        })
        .parse(req.body)

      if (!verifyUserPassword(req.user!.id, body.password)) {
        res.status(401).json({ error: 'Electronic signature authentication failed: incorrect password.' })
        return
      }

      const aps = db.prepare('SELECT * FROM rabs_aps_runs WHERE id = ?').get(id) as
        | { id: number; aps_code: string; result: string; executed_at: string; positive_units_found: number }
        | undefined
      if (!aps) {
        res.status(404).json({ error: 'APS Media Fill run not found' })
        return
      }

      if (aps.result === 'Fail' || aps.positive_units_found > 0) {
        recordAudit({
          actor: req.user!,
          action: 'RABS_APS_APPROVE_FAILED_BLOCKED',
          entityType: 'RabsApsRun',
          entityId: aps.aps_code,
          summary: `Blocked attempt to approve failed APS run ${aps.aps_code} (${aps.positive_units_found} positive units).`,
          reason: body.reason,
        })
        res.status(400).json({
          error: `Cannot approve failed APS Media Fill run ${aps.aps_code} (${aps.positive_units_found} positive unit(s)).`,
          code: 'RABS_APS_APPROVE_FAILED_BLOCKED',
        })
        return
      }

      if (aps.result !== 'Pass') {
        res.status(400).json({
          error: `APS run ${aps.aps_code} is still "${aps.result}". Complete 100% visual inspection before QA approval.`,
        })
        return
      }

      const now = new Date().toISOString()
      const validUntil = addDaysIso(aps.executed_at.slice(0, 10), 180)

      const outcome = runInTransaction(() => {
        db.prepare(
          'UPDATE rabs_aps_runs SET valid_until = ?, approved_by = ?, approved_at = ? WHERE id = ?'
        ).run(validUntil, req.user!.full_name, now, id)

        const sig = recordESignature({
          entityType: 'RabsApsRun',
          entityId: aps.aps_code,
          signerId: req.user!.id,
          signerName: req.user!.full_name,
          signerEmail: req.user!.email,
          signerRole: req.user!.role,
          meaning: 'RABS APS Qualification Approved',
          reason: body.reason,
          signedAt: now,
        })

        recordAudit({
          actor: req.user!,
          action: 'RABS_APS_APPROVED',
          entityType: 'RabsApsRun',
          entityId: aps.aps_code,
          summary: `Approved APS Media Fill qualification ${aps.aps_code} (valid until ${validUntil}, 180-day Annex 1 window).`,
          after: { valid_until: validUntil, approved_by: req.user!.full_name, signature_hash: sig.signature_hash },
          reason: body.reason,
          timestamp: now,
        })

        return {
          aps_run: db.prepare('SELECT * FROM rabs_aps_runs WHERE id = ?').get(id),
          signature: sig,
        }
      })

      res.status(200).json(outcome)
    } catch (err) {
      handleError(res, err)
    }
  }
)
