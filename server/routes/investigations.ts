import { Router } from 'express'
import { z } from 'zod'
import {
  requireAuth,
  requireRole,
  requireRoleWithAudit,
  verifyUserPassword,
} from '../auth.js'
import { recordAudit, recordESignature } from '../compliance.js'
import { db, runInTransaction } from '../db.js'
import { handleError, nextSequenceCode } from '../utils.js'

export const investigationsRouter = Router()

// List investigations
investigationsRouter.get('/api/investigations', requireAuth, (req, res) => {
  try {
    const { type, status } = req.query as { type?: string; status?: string }
    const where: string[] = []
    const params: string[] = []
    if (type && type !== 'All') {
      where.push('record_type = ?')
      params.push(type)
    }
    if (status && status !== 'All') {
      where.push('status = ?')
      params.push(status)
    }
    const investigations = db
      .prepare(`
        SELECT i.*,
          (SELECT COUNT(*) FROM oos_retest_authorizations a WHERE a.investigation_id = i.id AND a.authorization_type = 'RETEST') as retest_records_count,
          (SELECT COUNT(*) FROM oos_retest_authorizations a WHERE a.investigation_id = i.id AND a.authorization_type = 'RESAMPLE') as resample_records_count
        FROM investigations i
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY
          CASE status WHEN 'Closed' THEN 2 ELSE 1 END,
          CASE severity WHEN 'Critical' THEN 1 WHEN 'Major' THEN 2 ELSE 3 END,
          id DESC
      `)
      .all(...params)
    res.json({ investigations })
  } catch (err) {
    handleError(res, err)
  }
})

// Single investigation detail with retest/resample authorizations & e-signatures
investigationsRouter.get('/api/investigations/:id', requireAuth, (req, res) => {
  try {
    const id = Number(req.params.id)
    const investigation = db.prepare('SELECT * FROM investigations WHERE id = ?').get(id) as
      | { id: number; record_code: string; related_test_id: number | null }
      | undefined
    if (!investigation) {
      res.status(404).json({ error: 'Investigation not found' })
      return
    }
    const authorizations = db
      .prepare('SELECT * FROM oos_retest_authorizations WHERE investigation_id = ? ORDER BY id ASC')
      .all(id)
    const signatures = db
      .prepare("SELECT * FROM e_signatures WHERE entity_type = 'Investigation' AND entity_id = ? ORDER BY id DESC")
      .all(investigation.record_code)
    const original_test = investigation.related_test_id
      ? db.prepare('SELECT * FROM sample_tests WHERE id = ?').get(investigation.related_test_id)
      : null

    res.json({ investigation, authorizations, signatures, original_test })
  } catch (err) {
    handleError(res, err)
  }
})

// Create an investigation (OOS / OOT / Deviation / CAPA)
investigationsRouter.post(
  '/api/investigations',
  requireAuth,
  requireRole('ADMIN', 'QA_MANAGER', 'QP_APPROVER', 'QC_REVIEWER', 'ANALYST', 'MICROBIOLOGIST', 'PRODUCTION_OPERATOR'),
  (req, res) => {
    try {
      const body = z
        .object({
          record_type: z.enum(['OOS', 'OOT', 'Deviation', 'CAPA']),
          severity: z.enum(['Critical', 'Major', 'Minor']),
          title: z.string().min(4),
          description: z.string().min(6),
          related_sample_id: z.number().nullable().optional(),
          related_test_id: z.number().nullable().optional(),
          related_batch_number: z.string().nullable().optional(),
          target_close_date: z.string().min(8),
          quarantine_sample: z.boolean().optional(),
        })
        .parse(req.body)

      const now = new Date().toISOString()
      const created = runInTransaction(() => {
        const code = nextSequenceCode('investigations', 'record_code', body.record_type)
        let sampleCode: string | null = null
        let batchNumber: string | null = body.related_batch_number ?? null
        if (body.related_sample_id) {
          const s = db
            .prepare('SELECT id, sample_code, batch_number, status, storage_location FROM samples WHERE id = ?')
            .get(body.related_sample_id) as
            | { id: number; sample_code: string; batch_number: string; status: string; storage_location: string }
            | undefined
          if (s) {
            sampleCode = s.sample_code
            batchNumber = batchNumber || s.batch_number
            if (body.quarantine_sample && s.status !== 'Released') {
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
                `Auto-quarantined under ${code}.`,
                now
              )
            }
          }
        }

        const initialStatus = body.record_type === 'OOS' ? 'Phase I Lab Review' : 'Open'
        const r = db
          .prepare(`
            INSERT INTO investigations (
              record_code, record_type, severity, title, description,
              related_sample_id, related_sample_code, related_test_id, related_batch_number,
              owner_id, owner_name, status, target_close_date, opened_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            code,
            body.record_type,
            body.severity,
            body.title,
            body.description,
            body.related_sample_id ?? null,
            sampleCode,
            body.related_test_id ?? null,
            batchNumber,
            req.user!.id,
            req.user!.full_name,
            initialStatus,
            body.target_close_date,
            now
          )

        recordAudit({
          actor: req.user!,
          action: `${body.record_type}_OPENED`,
          entityType: 'Investigation',
          entityId: code,
          summary: `Opened ${body.severity} ${body.record_type} ${code}: ${body.title}${sampleCode ? ` (${sampleCode})` : ''}.`,
          after: { record_code: code, severity: body.severity, related_sample_code: sampleCode },
          timestamp: now,
        })
        return db.prepare('SELECT * FROM investigations WHERE id = ?').get(Number(r.lastInsertRowid))
      })

      res.status(201).json({ investigation: created })
    } catch (err) {
      handleError(res, err)
    }
  }
)

// Update investigation fields
investigationsRouter.patch(
  '/api/investigations/:id',
  requireAuth,
  requireRole('QA_MANAGER', 'QP_APPROVER', 'QC_REVIEWER', 'ANALYST', 'MICROBIOLOGIST'),
  (req, res) => {
    try {
      const id = Number(req.params.id)
      const body = z
        .object({
          status: z.enum(['Open', 'Phase I Lab Review', 'Phase II Investigation', 'Pending QA Closure']).optional(),
          root_cause_category: z.string().optional(),
          root_cause: z.string().optional(),
          corrective_action: z.string().optional(),
          preventive_action: z.string().optional(),
          severity: z.enum(['Critical', 'Major', 'Minor']).optional(),
        })
        .parse(req.body)

      const before = db.prepare('SELECT * FROM investigations WHERE id = ?').get(id) as
        | Record<string, unknown>
        | undefined
      if (!before) {
        res.status(404).json({ error: 'Investigation not found' })
        return
      }
      if (before.status === 'Closed') {
        res.status(400).json({ error: 'Closed investigations are immutable and cannot be edited.' })
        return
      }

      db.prepare(`
        UPDATE investigations
        SET status = COALESCE(?, status),
            root_cause_category = COALESCE(?, root_cause_category),
            root_cause = COALESCE(?, root_cause),
            corrective_action = COALESCE(?, corrective_action),
            preventive_action = COALESCE(?, preventive_action),
            severity = COALESCE(?, severity)
        WHERE id = ?
      `).run(
        body.status ?? null,
        body.root_cause_category ?? null,
        body.root_cause ?? null,
        body.corrective_action ?? null,
        body.preventive_action ?? null,
        body.severity ?? null,
        id
      )

      const after = db.prepare('SELECT * FROM investigations WHERE id = ?').get(id) as Record<string, unknown>
      recordAudit({
        actor: req.user!,
        action: 'INVESTIGATION_UPDATED',
        entityType: 'Investigation',
        entityId: String(before.record_code),
        summary: `Updated ${before.record_code} (status: ${after.status}).`,
        before: { status: before.status },
        after: { status: after.status, root_cause_category: after.root_cause_category },
      })
      res.json({ investigation: after })
    } catch (err) {
      handleError(res, err)
    }
  }
)

// US-007: Phase I Laboratory Investigation Decision (Invalidation vs Phase II Escalation)
investigationsRouter.post(
  '/api/investigations/:id/phase1-decision',
  requireAuth,
  requireRoleWithAudit(['QA_MANAGER', 'QP_APPROVER'], {
    auditAction: 'OOS_RBAC_DENIED',
    adminAuditAction: 'OOS_RBAC_DENIED',
    entityType: 'Investigation',
    sodRule: 'SoD-06',
    errorMessage: 'Only QA Manager or Qualified Person (QP) may sign OOS Phase I laboratory decisions.',
  }),
  (req, res) => {
    try {
      const id = Number(req.params.id)
      const body = z
        .object({
          lab_error_found: z.boolean(),
          assignable_cause: z.string().optional(),
          password: z.string().min(1),
          reason: z.string().min(5),
        })
        .parse(req.body)

      if (!verifyUserPassword(req.user!.id, body.password)) {
        res.status(401).json({ error: 'Electronic signature authentication failed: incorrect password.' })
        return
      }

      const inv = db.prepare('SELECT * FROM investigations WHERE id = ?').get(id) as
        | {
            id: number
            record_code: string
            record_type: string
            status: string
            related_test_id: number | null
          }
        | undefined
      if (!inv) {
        res.status(404).json({ error: 'Investigation not found' })
        return
      }
      if (inv.record_type !== 'OOS') {
        res.status(400).json({ error: 'Phase I decision applies only to OOS investigations.' })
        return
      }
      if (inv.status === 'Closed') {
        res.status(400).json({ error: 'Investigation is already closed.' })
        return
      }

      if (body.lab_error_found && (!body.assignable_cause || body.assignable_cause.trim().length < 15)) {
        res.status(400).json({
          error:
            'FDA OOS Guidance Hard-Stop: Invalidating an OOS result requires documented objective assignable laboratory error (at least 15 characters).',
          code: 'OOS_ASSIGNABLE_CAUSE_REQUIRED',
        })
        return
      }

      const now = new Date().toISOString()
      const result = runInTransaction(() => {
        if (body.lab_error_found) {
          const cause = body.assignable_cause!.trim()
          db.prepare(`
            UPDATE investigations
            SET phase1_lab_error_found = 1,
                phase1_assignable_cause = ?,
                phase1_completed_at = ?,
                phase1_approved_by = ?,
                oos_final_disposition = 'Invalidated - Lab Error',
                root_cause_category = 'Assignable Laboratory Error',
                root_cause = ?,
                status = 'Pending QA Closure'
            WHERE id = ?
          `).run(cause, now, req.user!.full_name, cause, id)

          if (inv.related_test_id) {
            db.prepare(
              'UPDATE sample_tests SET is_invalidated = 1, invalidation_reason = ? WHERE id = ?'
            ).run(cause, inv.related_test_id)
          }

          const sig = recordESignature({
            entityType: 'Investigation',
            entityId: inv.record_code,
            signerId: req.user!.id,
            signerName: req.user!.full_name,
            signerEmail: req.user!.email,
            signerRole: req.user!.role,
            meaning: 'Phase I OOS Invalidation',
            reason: body.reason,
            signedAt: now,
          })

          recordAudit({
            actor: req.user!,
            action: 'OOS_PHASE1_INVALIDATED',
            entityType: 'Investigation',
            entityId: inv.record_code,
            summary: `Phase I assignable lab error confirmed on ${inv.record_code}: original OOS test invalidated (raw failing data preserved).`,
            before: { status: inv.status, phase1_lab_error_found: null },
            after: {
              status: 'Pending QA Closure',
              phase1_lab_error_found: 1,
              assignable_cause: cause,
              original_test_invalidated: true,
              signature_hash: sig.signature_hash,
            },
            reason: body.reason,
            timestamp: now,
          })

          return {
            investigation: db.prepare('SELECT * FROM investigations WHERE id = ?').get(id),
            original_test: inv.related_test_id
              ? db.prepare('SELECT * FROM sample_tests WHERE id = ?').get(inv.related_test_id)
              : null,
            signature: sig,
          }
        } else {
          const note =
            body.assignable_cause?.trim() ||
            'No assignable laboratory error found in Phase I checklist; escalating to Phase II full manufacturing investigation.'
          db.prepare(`
            UPDATE investigations
            SET phase1_lab_error_found = 0,
                phase1_assignable_cause = ?,
                phase1_completed_at = ?,
                phase1_approved_by = ?,
                phase2_triggered_at = ?,
                status = 'Phase II Investigation'
            WHERE id = ?
          `).run(note, now, req.user!.full_name, now, id)

          const sig = recordESignature({
            entityType: 'Investigation',
            entityId: inv.record_code,
            signerId: req.user!.id,
            signerName: req.user!.full_name,
            signerEmail: req.user!.email,
            signerRole: req.user!.role,
            meaning: 'Phase I OOS Escalated to Phase II Investigation',
            reason: body.reason,
            signedAt: now,
          })

          recordAudit({
            actor: req.user!,
            action: 'OOS_ESCALATED_PHASE2',
            entityType: 'Investigation',
            entityId: inv.record_code,
            summary: `Phase I found no assignable lab error on ${inv.record_code}: escalated to Phase II Manufacturing Investigation (original OOS remains valid).`,
            before: { status: inv.status },
            after: {
              status: 'Phase II Investigation',
              phase1_lab_error_found: 0,
              phase2_triggered_at: now,
              original_test_invalidated: false,
              signature_hash: sig.signature_hash,
            },
            reason: body.reason,
            timestamp: now,
          })

          return {
            investigation: db.prepare('SELECT * FROM investigations WHERE id = ?').get(id),
            original_test: inv.related_test_id
              ? db.prepare('SELECT * FROM sample_tests WHERE id = ?').get(inv.related_test_id)
              : null,
            signature: sig,
          }
        }
      })

      res.status(200).json(result)
    } catch (err) {
      handleError(res, err)
    }
  }
)

// US-007: Authorize Retest (Anti-"Testing Into Compliance" Hard Cap <= 2)
investigationsRouter.post(
  '/api/investigations/:id/authorize-retest',
  requireAuth,
  requireRoleWithAudit(['QA_MANAGER', 'QP_APPROVER'], {
    auditAction: 'OOS_RBAC_DENIED',
    adminAuditAction: 'OOS_RBAC_DENIED',
    entityType: 'Investigation',
    sodRule: 'SoD-06',
    errorMessage: 'Only QA Manager or Qualified Person (QP) may authorize OOS retesting.',
  }),
  (req, res) => {
    try {
      const id = Number(req.params.id)
      const body = z
        .object({
          rationale: z.string().min(10),
          password: z.string().min(1),
          assigned_analyst_id: z.number().int().positive().nullable().optional(),
        })
        .parse(req.body)

      if (!verifyUserPassword(req.user!.id, body.password)) {
        res.status(401).json({ error: 'Electronic signature authentication failed: incorrect password.' })
        return
      }

      const inv = db.prepare('SELECT * FROM investigations WHERE id = ?').get(id) as
        | {
            id: number
            record_code: string
            record_type: string
            status: string
            related_sample_id: number | null
            related_test_id: number | null
            max_retests_allowed: number
            retests_authorized_count: number
          }
        | undefined
      if (!inv) {
        res.status(404).json({ error: 'Investigation not found' })
        return
      }
      if (inv.record_type !== 'OOS') {
        res.status(400).json({ error: 'Retest authorization applies only to OOS investigations.' })
        return
      }
      if (inv.status === 'Closed') {
        res.status(400).json({ error: 'Cannot authorize retest on a closed OOS investigation.' })
        return
      }
      if (!inv.related_test_id) {
        res.status(400).json({ error: 'OOS investigation is not linked to an original test record.' })
        return
      }

      // Hard-Stop: Anti-"Testing Into Compliance" Retest Cap
      if (inv.retests_authorized_count >= inv.max_retests_allowed) {
        recordAudit({
          actor: req.user!,
          action: 'OOS_RETEST_CAP_EXCEEDED',
          entityType: 'Investigation',
          entityId: inv.record_code,
          summary: `Blocked retest #${inv.retests_authorized_count + 1} on ${inv.record_code}: maximum retest cap (${inv.max_retests_allowed}) reached.`,
          reason: 'Anti-"testing into compliance" hard cap (FDA OOS Guidance)',
        })
        res.status(400).json({
          error: `Maximum retest cap reached (${inv.retests_authorized_count}/${inv.max_retests_allowed}). Additional retesting is prohibited to prevent testing into compliance.`,
          code: 'OOS_RETEST_CAP_EXCEEDED',
        })
        return
      }

      const origTest = db.prepare('SELECT * FROM sample_tests WHERE id = ?').get(inv.related_test_id) as
        | {
            id: number
            sample_id: number
            spec_id: number | null
            test_name: string
            method_code: string
            category: string
            parameter_type: string
            min_limit: number | null
            max_limit: number | null
            unit: string | null
            expected_text: string | null
            sap_mic_code: string | null
            catalog_codes_json: string | null
            is_mandatory: number
          }
        | undefined
      if (!origTest) {
        res.status(404).json({ error: 'Original test record not found.' })
        return
      }

      let assignedAnalyst: { id: number; full_name: string } | undefined
      if (body.assigned_analyst_id) {
        assignedAnalyst = db
          .prepare('SELECT id, full_name FROM users WHERE id = ?')
          .get(body.assigned_analyst_id) as { id: number; full_name: string } | undefined
      }

      const now = new Date().toISOString()
      const seq = inv.retests_authorized_count + 1

      const result = runInTransaction(() => {
        const tIns = db
          .prepare(`
            INSERT INTO sample_tests (
              sample_id, spec_id, test_name, method_code, category, parameter_type,
              min_limit, max_limit, unit, expected_text, pass_fail, status,
              analyst_id, analyst_name, sap_mic_code, catalog_codes_json,
              is_mandatory, retest_of_test_id, notes
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', 'Assigned', ?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            origTest.sample_id,
            origTest.spec_id,
            `${origTest.test_name} (Retest #${seq})`,
            origTest.method_code,
            origTest.category,
            origTest.parameter_type,
            origTest.min_limit,
            origTest.max_limit,
            origTest.unit,
            origTest.expected_text,
            assignedAnalyst?.id ?? null,
            assignedAnalyst?.full_name ?? null,
            origTest.sap_mic_code ? `${origTest.sap_mic_code}-RT${seq}` : null,
            origTest.catalog_codes_json,
            origTest.is_mandatory,
            origTest.id,
            `QA-authorized OOS Retest #${seq} under ${inv.record_code}. Rationale: ${body.rationale}`
          )
        const newTestId = Number(tIns.lastInsertRowid)

        const authIns = db
          .prepare(`
            INSERT INTO oos_retest_authorizations (
              investigation_id, authorization_type, sequence_number, original_test_id,
              new_test_id, rationale, authorized_by_id, authorized_by_name, authorized_at
            ) VALUES (?, 'RETEST', ?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            inv.id,
            seq,
            origTest.id,
            newTestId,
            body.rationale,
            req.user!.id,
            req.user!.full_name,
            now
          )

        db.prepare('UPDATE investigations SET retests_authorized_count = ? WHERE id = ?').run(seq, inv.id)

        const sig = recordESignature({
          entityType: 'Investigation',
          entityId: inv.record_code,
          signerId: req.user!.id,
          signerName: req.user!.full_name,
          signerEmail: req.user!.email,
          signerRole: req.user!.role,
          meaning: `OOS Retest #${seq} Authorized`,
          reason: body.rationale,
          signedAt: now,
        })

        recordAudit({
          actor: req.user!,
          action: 'OOS_RETEST_AUTHORIZED',
          entityType: 'Investigation',
          entityId: inv.record_code,
          summary: `Authorized OOS Retest #${seq}/${inv.max_retests_allowed} on ${inv.record_code} (linked test #${newTestId}).`,
          before: { retests_authorized_count: inv.retests_authorized_count },
          after: {
            retests_authorized_count: seq,
            new_test_id: newTestId,
            retest_of_test_id: origTest.id,
            signature_hash: sig.signature_hash,
          },
          reason: body.rationale,
          timestamp: now,
        })

        return {
          investigation: db.prepare('SELECT * FROM investigations WHERE id = ?').get(inv.id),
          authorization: db
            .prepare('SELECT * FROM oos_retest_authorizations WHERE id = ?')
            .get(Number(authIns.lastInsertRowid)),
          new_test: db.prepare('SELECT * FROM sample_tests WHERE id = ?').get(newTestId),
          signature: sig,
        }
      })

      res.status(201).json(result)
    } catch (err) {
      handleError(res, err)
    }
  }
)

// US-007: Authorize Resample (Phase II ONLY, Hard Cap <= 1)
investigationsRouter.post(
  '/api/investigations/:id/authorize-resample',
  requireAuth,
  requireRoleWithAudit(['QA_MANAGER', 'QP_APPROVER'], {
    auditAction: 'OOS_RBAC_DENIED',
    adminAuditAction: 'OOS_RBAC_DENIED',
    entityType: 'Investigation',
    sodRule: 'SoD-06',
    errorMessage: 'Only QA Manager or Qualified Person (QP) may authorize OOS resampling.',
  }),
  (req, res) => {
    try {
      const id = Number(req.params.id)
      const body = z
        .object({
          rationale: z.string().min(10),
          password: z.string().min(1),
          quantity: z.number().positive().optional(),
          storage_location: z.string().min(2).optional(),
        })
        .parse(req.body)

      if (!verifyUserPassword(req.user!.id, body.password)) {
        res.status(401).json({ error: 'Electronic signature authentication failed: incorrect password.' })
        return
      }

      const inv = db.prepare('SELECT * FROM investigations WHERE id = ?').get(id) as
        | {
            id: number
            record_code: string
            record_type: string
            status: string
            related_sample_id: number | null
            related_test_id: number | null
            max_resamples_allowed: number
            resamples_authorized_count: number
          }
        | undefined
      if (!inv) {
        res.status(404).json({ error: 'Investigation not found' })
        return
      }
      if (inv.record_type !== 'OOS') {
        res.status(400).json({ error: 'Resample authorization applies only to OOS investigations.' })
        return
      }
      if (inv.status === 'Closed') {
        res.status(400).json({ error: 'Cannot authorize resample on a closed OOS investigation.' })
        return
      }

      // Edge Case 4: Resampling strictly prohibited during Phase I
      if (inv.status !== 'Phase II Investigation') {
        recordAudit({
          actor: req.user!,
          action: 'OOS_RESAMPLE_BLOCKED_PHASE1',
          entityType: 'Investigation',
          entityId: inv.record_code,
          summary: `Blocked premature resampling on ${inv.record_code} while in "${inv.status}" (requires Phase II Investigation).`,
          reason: 'FDA OOS Guidance prohibits resampling prior to Phase II escalation',
        })
        res.status(400).json({
          error: `Resampling is prohibited during "${inv.status}". Complete Phase I and escalate to "Phase II Investigation" first.`,
          code: 'OOS_RESAMPLE_BLOCKED_PHASE1',
        })
        return
      }

      // Edge Case 5: Resample Cap Hard-Stop (default cap = 1)
      if (inv.resamples_authorized_count >= inv.max_resamples_allowed) {
        recordAudit({
          actor: req.user!,
          action: 'OOS_RESAMPLE_CAP_EXCEEDED',
          entityType: 'Investigation',
          entityId: inv.record_code,
          summary: `Blocked resample #${inv.resamples_authorized_count + 1} on ${inv.record_code}: maximum resample cap (${inv.max_resamples_allowed}) reached.`,
          reason: 'Maximum resample cap reached',
        })
        res.status(400).json({
          error: `Maximum resample cap reached (${inv.resamples_authorized_count}/${inv.max_resamples_allowed}).`,
          code: 'OOS_RESAMPLE_CAP_EXCEEDED',
        })
        return
      }

      if (!inv.related_sample_id || !inv.related_test_id) {
        res.status(400).json({ error: 'OOS investigation must be linked to a sample and test to authorize resampling.' })
        return
      }

      const origSample = db.prepare('SELECT * FROM samples WHERE id = ?').get(inv.related_sample_id) as
        | {
            id: number
            sample_code: string
            product_name: string
            batch_number: string
            sample_type: string
            quantity_received: number
            unit: string
            supplier_or_line: string
            storage_condition: string
            storage_location: string
            due_date: string
            is_sterile: number
          }
        | undefined
      const origTest = db.prepare('SELECT * FROM sample_tests WHERE id = ?').get(inv.related_test_id) as
        | {
            id: number
            spec_id: number | null
            test_name: string
            method_code: string
            category: string
            parameter_type: string
            min_limit: number | null
            max_limit: number | null
            unit: string | null
            expected_text: string | null
            sap_mic_code: string | null
            catalog_codes_json: string | null
            is_mandatory: number
          }
        | undefined
      if (!origSample || !origTest) {
        res.status(404).json({ error: 'Original sample or test record not found.' })
        return
      }

      const now = new Date().toISOString()
      const seq = inv.resamples_authorized_count + 1
      const qty = body.quantity ?? origSample.quantity_received
      const loc = body.storage_location || origSample.storage_location

      const result = runInTransaction(() => {
        const resampleCode = `${origSample.sample_code}-RS${seq}`
        const sIns = db
          .prepare(`
            INSERT INTO samples (
              sample_code, product_name, batch_number, sample_type, lot_size,
              quantity_received, unit, supplier_or_line, storage_condition, storage_location,
              priority, status, received_at, due_date, notes, created_by, updated_at,
              parent_sample_id, sample_role, remaining_quantity, is_sterile
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Critical', 'Received', ?, ?, ?, ?, ?, ?, 'Aliquot', ?, ?)
          `)
          .run(
            resampleCode,
            origSample.product_name,
            origSample.batch_number,
            origSample.sample_type,
            `OOS Phase II Resample #${seq}`,
            qty,
            origSample.unit,
            origSample.supplier_or_line,
            origSample.storage_condition,
            loc,
            now,
            origSample.due_date,
            `QA-authorized Phase II OOS Resample under ${inv.record_code}. Rationale: ${body.rationale}`,
            req.user!.full_name,
            now,
            origSample.id,
            qty,
            origSample.is_sterile
          )
        const newSampleId = Number(sIns.lastInsertRowid)

        db.prepare(`
          INSERT INTO custody_events (
            sample_id, event_type, from_location, to_location, handled_by_id,
            handled_by_name, condition_notes, timestamp, seal_intact
          ) VALUES (?, 'Registered', ?, ?, ?, ?, ?, ?, 1)
        `).run(
          newSampleId,
          origSample.supplier_or_line,
          loc,
          req.user!.id,
          req.user!.full_name,
          `Phase II OOS Resample #${seq} authorized under ${inv.record_code}.`,
          now
        )

        const tIns = db
          .prepare(`
            INSERT INTO sample_tests (
              sample_id, spec_id, test_name, method_code, category, parameter_type,
              min_limit, max_limit, unit, expected_text, pass_fail, status,
              sap_mic_code, catalog_codes_json, is_mandatory, retest_of_test_id, notes
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', 'Assigned', ?, ?, ?, ?, ?)
          `)
          .run(
            newSampleId,
            origTest.spec_id,
            `${origTest.test_name} (Resample #${seq})`,
            origTest.method_code,
            origTest.category,
            origTest.parameter_type,
            origTest.min_limit,
            origTest.max_limit,
            origTest.unit,
            origTest.expected_text,
            origTest.sap_mic_code ? `${origTest.sap_mic_code}-RS${seq}` : null,
            origTest.catalog_codes_json,
            origTest.is_mandatory,
            origTest.id,
            `Phase II OOS Resample test authorized under ${inv.record_code}.`
          )
        const newTestId = Number(tIns.lastInsertRowid)

        const authIns = db
          .prepare(`
            INSERT INTO oos_retest_authorizations (
              investigation_id, authorization_type, sequence_number, original_test_id,
              new_test_id, new_sample_id, rationale, authorized_by_id, authorized_by_name, authorized_at
            ) VALUES (?, 'RESAMPLE', ?, ?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            inv.id,
            seq,
            origTest.id,
            newTestId,
            newSampleId,
            body.rationale,
            req.user!.id,
            req.user!.full_name,
            now
          )

        db.prepare('UPDATE investigations SET resamples_authorized_count = ? WHERE id = ?').run(seq, inv.id)

        const sig = recordESignature({
          entityType: 'Investigation',
          entityId: inv.record_code,
          signerId: req.user!.id,
          signerName: req.user!.full_name,
          signerEmail: req.user!.email,
          signerRole: req.user!.role,
          meaning: `OOS Resample #${seq} Authorized`,
          reason: body.rationale,
          signedAt: now,
        })

        recordAudit({
          actor: req.user!,
          action: 'OOS_RESAMPLE_AUTHORIZED',
          entityType: 'Investigation',
          entityId: inv.record_code,
          summary: `Authorized Phase II OOS Resample #${seq}/${inv.max_resamples_allowed} (${resampleCode}) under ${inv.record_code}.`,
          before: { resamples_authorized_count: inv.resamples_authorized_count },
          after: {
            resamples_authorized_count: seq,
            resample_sample_code: resampleCode,
            new_sample_id: newSampleId,
            new_test_id: newTestId,
            signature_hash: sig.signature_hash,
          },
          reason: body.rationale,
          timestamp: now,
        })

        return {
          investigation: db.prepare('SELECT * FROM investigations WHERE id = ?').get(inv.id),
          authorization: db
            .prepare('SELECT * FROM oos_retest_authorizations WHERE id = ?')
            .get(Number(authIns.lastInsertRowid)),
          resample: db.prepare('SELECT * FROM samples WHERE id = ?').get(newSampleId),
          new_test: db.prepare('SELECT * FROM sample_tests WHERE id = ?').get(newTestId),
          signature: sig,
        }
      })

      res.status(201).json(result)
    } catch (err) {
      handleError(res, err)
    }
  }
)

// Close Investigation with 21 CFR Part 11 E-Signature (QA_MANAGER / QP_APPROVER ONLY; enforces US-004 Species ID gate!)
investigationsRouter.post(
  '/api/investigations/:id/close',
  requireAuth,
  requireRoleWithAudit(['QA_MANAGER', 'QP_APPROVER'], {
    auditAction: 'RBAC_ACCESS_DENIED',
    adminAuditAction: 'UD_SOD_ADMIN_PROHIBITED',
    entityType: 'Investigation',
    sodRule: 'SoD-06/SoD-08',
    errorMessage: 'Only QA Manager or Qualified Person (QP) may close GxP investigations.',
  }),
  (req, res) => {
    try {
      const id = Number(req.params.id)
      const body = z
        .object({
          password: z.string().min(1),
          reason: z.string().min(4),
          root_cause: z.string().min(3).optional(),
          corrective_action: z.string().min(3).optional(),
          preventive_action: z.string().min(3).optional(),
          oos_final_disposition: z
            .enum(['Invalidated - Lab Error', 'Confirmed OOS - Batch Rejected', 'Confirmed OOS - Rework/CAPA'])
            .optional(),
        })
        .parse(req.body)

      if (!verifyUserPassword(req.user!.id, body.password)) {
        res.status(401).json({ error: 'Electronic signature authentication failed: incorrect password.' })
        return
      }

      const inv = db.prepare('SELECT * FROM investigations WHERE id = ?').get(id) as
        | { id: number; record_code: string; status: string }
        | undefined
      if (!inv) {
        res.status(404).json({ error: 'Investigation not found' })
        return
      }
      if (inv.status === 'Closed') {
        res.status(400).json({ error: 'Investigation is already closed.' })
        return
      }

      // US-004 Cross-Gate: Grade A/B viable EM recovery (> 0 CFU) MUST have species_identification before closing linked Deviation
      const missingSpecies = db
        .prepare(`
          SELECT r.reading_code, l.cleanroom_grade, l.monitoring_type, r.measured_value
          FROM em_readings r
          JOIN em_locations l ON l.id = r.location_id
          WHERE r.linked_deviation_id = ?
            AND l.cleanroom_grade IN ('Grade A', 'Grade B')
            AND l.monitoring_type IN ('Active Air', 'Settle Plate', 'Contact Plate', 'Glove Print')
            AND r.measured_value > 0
            AND (r.species_identification IS NULL OR trim(r.species_identification) = '')
        `)
        .all(id) as Array<{ reading_code: string; cleanroom_grade: string; measured_value: number }>

      if (missingSpecies.length > 0) {
        recordAudit({
          actor: req.user!,
          action: 'EM_CLOSE_BLOCKED_NO_SPECIES_ID',
          entityType: 'Investigation',
          entityId: inv.record_code,
          summary: `Blocked closure of ${inv.record_code}: Grade A/B viable EM recovery (${missingSpecies.map((m) => m.reading_code).join(', ')}) lacks mandatory microbial species identification (EU GMP Annex 1 §9.31).`,
          reason: 'Microbial species identification required prior to EM deviation closure',
        })
        res.status(400).json({
          error: `EU GMP Annex 1 §9.31 Hard-Stop: Cannot close EM deviation ${inv.record_code} until microbial species_identification is documented on reading(s): ${missingSpecies.map((m) => m.reading_code).join(', ')}.`,
          code: 'EM_CLOSE_BLOCKED_NO_SPECIES_ID',
        })
        return
      }

      const now = new Date().toISOString()
      runInTransaction(() => {
        db.prepare(`
          UPDATE investigations
          SET status = 'Closed',
              closed_at = ?,
              root_cause = COALESCE(?, root_cause),
              corrective_action = COALESCE(?, corrective_action),
              preventive_action = COALESCE(?, preventive_action),
              oos_final_disposition = COALESCE(?, oos_final_disposition)
          WHERE id = ?
        `).run(
          now,
          body.root_cause ?? null,
          body.corrective_action ?? null,
          body.preventive_action ?? null,
          body.oos_final_disposition ?? null,
          id
        )

        const sig = recordESignature({
          entityType: 'Investigation',
          entityId: inv.record_code,
          signerId: req.user!.id,
          signerName: req.user!.full_name,
          signerEmail: req.user!.email,
          signerRole: req.user!.role,
          meaning: 'Investigation Closed',
          reason: body.reason,
          signedAt: now,
        })

        recordAudit({
          actor: req.user!,
          action: 'INVESTIGATION_CLOSED',
          entityType: 'Investigation',
          entityId: inv.record_code,
          summary: `Closed ${inv.record_code} with verified e-signature.`,
          before: { status: inv.status },
          after: { status: 'Closed', signature_hash: sig.signature_hash },
          reason: body.reason,
          timestamp: now,
        })
      })
      res.json({ investigation: db.prepare('SELECT * FROM investigations WHERE id = ?').get(id) })
    } catch (err) {
      handleError(res, err)
    }
  }
)
