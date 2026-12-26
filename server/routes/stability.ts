import { Router, type Request, type Response } from 'express'
import { z } from 'zod'
import {
  type AuthUser,
  auditRbacDenial,
  requireAuth,
  requireRole,
  requireRoleWithAudit,
  verifyUserPassword,
} from '../auth.js'
import { recordAudit, recordESignature } from '../compliance.js'
import { db, runInTransaction } from '../db.js'
import { addDaysIso, handleError, nextSequenceCode, todayIsoDate } from '../utils.js'

export const stabilityRouter = Router()

function computePullWindowDays(studyType: string, timepointMonths: number): number {
  if (studyType === 'Accelerated' || timepointMonths <= 3) return 3
  return 7
}

function diffIsoDays(dateA: string, dateB: string): number {
  const a = new Date(`${dateA.slice(0, 10)}T00:00:00.000Z`).getTime()
  const b = new Date(`${dateB.slice(0, 10)}T00:00:00.000Z`).getTime()
  return Math.round((a - b) / (1000 * 60 * 60 * 24))
}

function validateStabilityChamber(
  chamberEquipmentId: number | null | undefined,
  chamberCode: string | null | undefined,
  actor: AuthUser,
  entityId: string
): { valid: true; chamber: { id: number; asset_code: string; name: string } } | { valid: false; error: string } {
  const today = todayIsoDate()
  const chamber = (
    chamberEquipmentId
      ? db.prepare('SELECT * FROM equipment WHERE id = ?').get(chamberEquipmentId)
      : chamberCode
        ? db.prepare('SELECT * FROM equipment WHERE asset_code = ?').get(chamberCode)
        : undefined
  ) as
    | {
        id: number
        asset_code: string
        name: string
        category: string
        status: string
        next_calibration_due: string
        next_pm_due: string
      }
    | undefined

  let failureReason: string | null = null
  if (!chamber) {
    failureReason = `Stability chamber "${chamberCode || chamberEquipmentId}" not found in equipment registry.`
  } else if (chamber.category !== 'Stability Chamber') {
    failureReason = `Equipment ${chamber.asset_code} is category "${chamber.category}", not a Stability Chamber.`
  } else if (chamber.status !== 'Operational') {
    failureReason = `Stability chamber ${chamber.asset_code} status is "${chamber.status}" (must be Operational).`
  } else if (chamber.next_calibration_due < today) {
    failureReason = `Stability chamber ${chamber.asset_code} calibration is overdue (due ${chamber.next_calibration_due}).`
  } else if (chamber.next_pm_due < today) {
    failureReason = `Stability chamber ${chamber.asset_code} preventive maintenance is overdue (due ${chamber.next_pm_due}).`
  } else {
    const qualLog = db
      .prepare(`
        SELECT id, performed_at, result, next_due_date
        FROM equipment_logs
        WHERE equipment_id = ?
          AND log_type = 'Qualification (IQ/OQ/PQ)'
          AND result IN ('Pass', 'Pass with Adjustment')
          AND (next_due_date IS NULL OR next_due_date >= ?)
        ORDER BY performed_at DESC, id DESC
        LIMIT 1
      `)
      .get(chamber.id, today)
    if (!qualLog) {
      failureReason = `Stability chamber ${chamber.asset_code} lacks an active passing Qualification (IQ/OQ/PQ) record.`
    }
  }

  if (failureReason) {
    recordAudit({
      actor,
      action: 'STABILITY_BLOCKED_CHAMBER_UNQUALIFIED',
      entityType: 'StabilityStudy',
      entityId,
      summary: `Blocked stability action on ${entityId}: ${failureReason}`,
      reason: 'ICH Q1A(R2) / 21 CFR §211.166 stability chamber qualification gate',
    })
    return { valid: false, error: failureReason }
  }

  return { valid: true, chamber: { id: chamber!.id, asset_code: chamber!.asset_code, name: chamber!.name } }
}

function computeOlsTrend(
  points: Array<{ x: number; y: number }>,
  durationMonths: number
): { slope: number | null; intercept: number | null; projectedEnd: number | null } {
  if (points.length < 2) {
    return { slope: null, intercept: null, projectedEnd: null }
  }
  const n = points.length
  const meanX = points.reduce((s, p) => s + p.x, 0) / n
  const meanY = points.reduce((s, p) => s + p.y, 0) / n
  let num = 0
  let den = 0
  for (const p of points) {
    num += (p.x - meanX) * (p.y - meanY)
    den += (p.x - meanX) ** 2
  }
  if (den === 0) {
    return { slope: null, intercept: null, projectedEnd: null }
  }
  const slope = +(num / den).toFixed(4)
  const intercept = +(meanY - slope * meanX).toFixed(4)
  const projectedEnd = +(intercept + slope * durationMonths).toFixed(2)
  return { slope, intercept, projectedEnd }
}

// List all stability studies with pulls, chamber qualification status, and shelf-life updates
function handleListStudies(_req: Request, res: Response): void {
  try {
    const today = todayIsoDate()
    const studies = db.prepare('SELECT * FROM stability_studies ORDER BY id DESC').all() as Array<{
      id: number
      chamber_equipment_id: number | null
      chamber_code: string
      duration_months: number
    }>
    const pulls = db
      .prepare('SELECT * FROM stability_pulls ORDER BY study_id ASC, timepoint_months ASC')
      .all() as Array<{ study_id: number; timepoint_months: number; assay_result: number | null }>
    const updates = db
      .prepare('SELECT * FROM stability_shelf_life_updates ORDER BY id DESC')
      .all() as Array<{ study_id: number }>

    const pullsByStudy = new Map<number, typeof pulls>()
    for (const p of pulls) {
      const arr = pullsByStudy.get(p.study_id) || []
      arr.push(p)
      pullsByStudy.set(p.study_id, arr)
    }
    const updatesByStudy = new Map<number, typeof updates>()
    for (const u of updates) {
      const arr = updatesByStudy.get(u.study_id) || []
      arr.push(u)
      updatesByStudy.set(u.study_id, arr)
    }

    const enriched = studies.map((s) => {
      const studyPulls = pullsByStudy.get(s.id) || []
      const pts = studyPulls
        .filter((p) => p.assay_result !== null)
        .map((p) => ({ x: p.timepoint_months, y: p.assay_result! }))
      const trend = computeOlsTrend(pts, s.duration_months)

      const chamber = (
        s.chamber_equipment_id
          ? db.prepare('SELECT id, asset_code, status, next_calibration_due, next_pm_due FROM equipment WHERE id = ?').get(s.chamber_equipment_id)
          : db.prepare('SELECT id, asset_code, status, next_calibration_due, next_pm_due FROM equipment WHERE asset_code = ?').get(s.chamber_code)
      ) as { id: number; asset_code: string; status: string; next_calibration_due: string; next_pm_due: string } | undefined

      let chamberQualified = false
      if (chamber && chamber.status === 'Operational' && chamber.next_calibration_due >= today && chamber.next_pm_due >= today) {
        const qual = db
          .prepare(
            "SELECT id FROM equipment_logs WHERE equipment_id = ? AND log_type = 'Qualification (IQ/OQ/PQ)' AND result IN ('Pass', 'Pass with Adjustment') AND (next_due_date IS NULL OR next_due_date >= ?) LIMIT 1"
          )
          .get(chamber.id, today)
        chamberQualified = Boolean(qual)
      }

      return {
        ...s,
        chamber_qualified: chamberQualified,
        trend,
        pulls: studyPulls,
        shelf_life_updates: updatesByStudy.get(s.id) || [],
      }
    })

    res.json({ studies: enriched })
  } catch (err) {
    handleError(res, err)
  }
}

stabilityRouter.get('/api/stability', requireAuth, handleListStudies)
stabilityRouter.get('/api/stability/studies', requireAuth, handleListStudies)

// Study Trend Endpoint (ICH Q1E OLS regression)
stabilityRouter.get('/api/stability/studies/:id/trend', requireAuth, (req, res) => {
  try {
    const id = Number(req.params.id)
    const study = db.prepare('SELECT * FROM stability_studies WHERE id = ?').get(id) as
      | {
          id: number
          duration_months: number
          oot_slope_threshold_pct_per_month: number
          oot_drop_from_t0_threshold_pct: number
        }
      | undefined
    if (!study) {
      res.status(404).json({ error: 'Stability study not found' })
      return
    }
    const pulls = db
      .prepare('SELECT * FROM stability_pulls WHERE study_id = ? ORDER BY timepoint_months ASC')
      .all(id) as Array<{ timepoint_label: string; timepoint_months: number; assay_result: number | null; oot_flagged: number }>
    const points = pulls
      .filter((p) => p.assay_result !== null)
      .map((p) => ({ label: p.timepoint_label, x: p.timepoint_months, y: p.assay_result! }))
    const trend = computeOlsTrend(points, study.duration_months)
    const t0Assay = points.find((p) => p.x === 0)?.y ?? points[0]?.y ?? null

    res.json({
      study,
      points,
      t0_assay: t0Assay,
      slope_pct_per_month: trend.slope,
      intercept: trend.intercept,
      projected_end_assay: trend.projectedEnd,
      oot_triggered: pulls.some((p) => p.oot_flagged === 1),
    })
  } catch (err) {
    handleError(res, err)
  }
})

// Register Stability Study Protocol (ADMIN, QC_REVIEWER, QA_MANAGER)
function handleCreateStudy(req: Request, res: Response): void {
  try {
    const body = z
      .object({
        product_name: z.string().min(2),
        batch_number: z.string().min(2),
        protocol_ref: z.string().min(2),
        condition: z.string().min(4),
        chamber_code: z.string().min(2).optional(),
        chamber_equipment_id: z.number().int().positive().optional(),
        packaging: z.string().min(2).default('PVC/PVDC-Alu Blister'),
        start_date: z.string().min(8),
        duration_months: z.number().int().min(3).max(60).default(24),
        study_type: z
          .enum(['Long-Term', 'Intermediate', 'Accelerated', 'Photostability', 'In-Use'])
          .default('Long-Term'),
        sap_lot_id: z.number().int().positive().nullable().optional(),
        oot_slope_threshold_pct_per_month: z.number().positive().default(0.45),
        oot_drop_from_t0_threshold_pct: z.number().positive().default(3.0),
        approved_shelf_life_months: z.number().int().positive().default(24),
        timepoints: z.array(z.number().int().min(0)).optional(),
        notes: z.string().optional(),
      })
      .parse(req.body)

    const chamberCheck = validateStabilityChamber(
      body.chamber_equipment_id,
      body.chamber_code,
      req.user!,
      body.protocol_ref
    )
    if (!chamberCheck.valid) {
      res.status(400).json({
        error: chamberCheck.error,
        code: 'STABILITY_BLOCKED_CHAMBER_UNQUALIFIED',
      })
      return
    }

    const study = runInTransaction(() => {
      const code = nextSequenceCode('stability_studies', 'study_code', 'STB')
      const r = db
        .prepare(`
          INSERT INTO stability_studies (
            study_code, product_name, batch_number, protocol_ref, condition,
            chamber_code, packaging, start_date, duration_months, status, lead_analyst, notes,
            study_type, chamber_equipment_id, sap_lot_id,
            oot_slope_threshold_pct_per_month, oot_drop_from_t0_threshold_pct, approved_shelf_life_months
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Active', ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          code,
          body.product_name,
          body.batch_number,
          body.protocol_ref,
          body.condition,
          chamberCheck.chamber.asset_code,
          body.packaging,
          body.start_date,
          body.duration_months,
          req.user!.full_name,
          body.notes || null,
          body.study_type,
          chamberCheck.chamber.id,
          body.sap_lot_id ?? null,
          body.oot_slope_threshold_pct_per_month,
          body.oot_drop_from_t0_threshold_pct,
          body.approved_shelf_life_months
        )
      const studyId = Number(r.lastInsertRowid)
      const baseTimepoints =
        body.timepoints && body.timepoints.length > 0
          ? body.timepoints
          : body.study_type === 'Accelerated' || body.duration_months <= 6
            ? [0, 1, 3, 6]
            : body.duration_months <= 12
              ? [0, 3, 6, 9, 12]
              : [0, 3, 6, 9, 12, 18, 24, 36].filter((m) => m <= body.duration_months)

      const insertPull = db.prepare(`
        INSERT INTO stability_pulls (
          study_id, timepoint_label, timepoint_months, scheduled_date, status,
          window_days, window_start_date, window_end_date
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      const now = new Date()
      for (const m of baseTimepoints) {
        const dt = new Date(`${body.start_date.slice(0, 10)}T00:00:00.000Z`)
        dt.setUTCMonth(dt.getUTCMonth() + m)
        const scheduled = dt.toISOString().slice(0, 10)
        const windowDays = computePullWindowDays(body.study_type, m)
        const winStart = addDaysIso(scheduled, -windowDays)
        const winEnd = addDaysIso(scheduled, windowDays)
        const diffDays = (dt.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)
        const status = diffDays < -windowDays ? 'Overdue' : diffDays <= 14 ? 'Due Soon' : 'Scheduled'
        insertPull.run(studyId, m === 0 ? 'T0' : `T${m}M`, m, scheduled, status, windowDays, winStart, winEnd)
      }

      recordAudit({
        actor: req.user!,
        action: 'STABILITY_STUDY_CREATED',
        entityType: 'StabilityStudy',
        entityId: code,
        summary: `Created ${body.study_type} stability study ${code} (${body.product_name}, Batch ${body.batch_number}, Chamber ${chamberCheck.chamber.asset_code}).`,
        after: { study_code: code, study_type: body.study_type, chamber: chamberCheck.chamber.asset_code },
      })

      const created = db.prepare('SELECT * FROM stability_studies WHERE id = ?').get(studyId) as Record<
        string,
        unknown
      >
      const pulls = db
        .prepare('SELECT * FROM stability_pulls WHERE study_id = ? ORDER BY timepoint_months ASC')
        .all(studyId)
      return { ...created, pulls }
    })

    res.status(201).json({ study })
  } catch (err) {
    handleError(res, err)
  }
}

stabilityRouter.post('/api/stability', requireAuth, requireRole('ADMIN', 'QC_REVIEWER', 'QA_MANAGER'), handleCreateStudy)
stabilityRouter.post('/api/stability/studies', requireAuth, requireRole('ADMIN', 'QC_REVIEWER', 'QA_MANAGER'), handleCreateStudy)

// US-009: Execute Stability Pull with Chamber Gate & ICH Q1A(R2) Pull Window / Out-of-Window Deviation E-Sign Gate
function handlePullExecution(req: Request, res: Response): void {
  try {
    const id = Number(req.params.id)
    const body = z
      .object({
        pull_date: z.string().min(8).optional(),
        password: z.string().optional(),
        reason: z.string().optional(),
        deviation_id: z.number().int().positive().optional(),
      })
      .parse(req.body || {})

    const pull = db
      .prepare(`
        SELECT p.*, s.study_code, s.product_name, s.batch_number, s.condition,
               s.chamber_code, s.chamber_equipment_id, s.study_type
        FROM stability_pulls p
        JOIN stability_studies s ON s.id = p.study_id
        WHERE p.id = ?
      `)
      .get(id) as
      | {
          id: number
          study_id: number
          timepoint_label: string
          timepoint_months: number
          scheduled_date: string
          window_days: number
          window_start_date: string | null
          window_end_date: string | null
          status: string
          sample_code: string | null
          study_code: string
          product_name: string
          batch_number: string
          condition: string
          chamber_code: string
          chamber_equipment_id: number | null
          study_type: string
        }
      | undefined

    if (!pull) {
      res.status(404).json({ error: 'Stability pull not found' })
      return
    }

    // Duplicate Pull Hard-Stop (409 Conflict, TC-US009-07)
    if (['Pulled', 'In Testing', 'Completed'].includes(pull.status) || pull.sample_code) {
      res.status(409).json({
        error: `Conflict: Stability pull ${pull.study_code}:${pull.timepoint_label} has already been executed (${pull.status}).`,
        code: 'STABILITY_DUPLICATE_PULL',
      })
      return
    }

    const pullDate = (body.pull_date || todayIsoDate()).slice(0, 10)
    const winDays = pull.window_days || computePullWindowDays(pull.study_type, pull.timepoint_months)
    const winStart = pull.window_start_date || addDaysIso(pull.scheduled_date, -winDays)
    const winEnd = pull.window_end_date || addDaysIso(pull.scheduled_date, winDays)
    const isOutOfWindow = pullDate < winStart || pullDate > winEnd
    const outOfWindowDays = isOutOfWindow ? diffIsoDays(pullDate, pull.scheduled_date) : 0

    // RBAC Check (In-Window vs Out-of-Window)
    const role = req.user!.role
    if (isOutOfWindow) {
      if (['PRODUCTION_OPERATOR', 'ADMIN', 'QC_REVIEWER', 'VIEWER'].includes(role)) {
        auditRbacDenial({
          actor: req.user!,
          action: 'RBAC_ACCESS_DENIED',
          entityType: 'StabilityPull',
          entityId: `${pull.study_code}:${pull.timepoint_label}`,
          summary: `Blocked ${role} from authorizing out-of-window stability pull ${pull.study_code}:${pull.timepoint_label}.`,
          sodRule: role === 'ADMIN' ? 'SoD-06' : 'US-009-OOW',
        })
        res.status(403).json({
          error: 'Out-of-window stability pull authorization is restricted strictly to QA_MANAGER or QP_APPROVER.',
          code: 'RBAC_ACCESS_DENIED',
        })
        return
      }
      if (!['QA_MANAGER', 'QP_APPROVER'].includes(role)) {
        // ANALYST or MICROBIOLOGIST attempting out-of-window pull → 400 hard-stop (TC-US009-03)
        recordAudit({
          actor: req.user!,
          action: 'STABILITY_PULL_OUT_OF_WINDOW_BLOCKED',
          entityType: 'StabilityPull',
          entityId: `${pull.study_code}:${pull.timepoint_label}`,
          summary: `Blocked out-of-window stability pull (${pullDate} outside [${winStart}..${winEnd}], Δ=${outOfWindowDays}d) by ${req.user!.full_name} (${role}).`,
          reason: 'ICH Q1A(R2) pull window requires QA/QP e-signed deviation authorization',
        })
        res.status(400).json({
          error: `ICH Q1A(R2) Hard-Stop: Pull date ${pullDate} is outside window [${winStart}..${winEnd}] (Δ ${outOfWindowDays} days). Requires QA_MANAGER or QP_APPROVER e-signed Deviation authorization.`,
          code: 'STABILITY_PULL_OUT_OF_WINDOW_BLOCKED',
        })
        return
      }
      // QA_MANAGER or QP_APPROVER must supply reason (>=15 chars) & valid password e-signature
      if (!body.reason || body.reason.trim().length < 15 || !body.password) {
        recordAudit({
          actor: req.user!,
          action: 'STABILITY_PULL_OUT_OF_WINDOW_BLOCKED',
          entityType: 'StabilityPull',
          entityId: `${pull.study_code}:${pull.timepoint_label}`,
          summary: `Blocked out-of-window pull on ${pull.study_code}:${pull.timepoint_label}: missing QA/QP e-signature password or justification (≥15 chars).`,
        })
        res.status(400).json({
          error: 'Out-of-window stability pull requires QA/QP password re-authentication and documented justification (≥15 chars).',
          code: 'STABILITY_PULL_OUT_OF_WINDOW_BLOCKED',
        })
        return
      }
      if (!verifyUserPassword(req.user!.id, body.password)) {
        res.status(401).json({ error: 'Electronic signature authentication failed: incorrect password.' })
        return
      }
    } else {
      if (!['ANALYST', 'MICROBIOLOGIST', 'QC_REVIEWER', 'QA_MANAGER'].includes(role)) {
        auditRbacDenial({
          actor: req.user!,
          action: 'RBAC_ACCESS_DENIED',
          entityType: 'StabilityPull',
          entityId: `${pull.study_code}:${pull.timepoint_label}`,
          summary: `Blocked ${role} from executing in-window stability pull ${pull.study_code}:${pull.timepoint_label}.`,
        })
        res.status(403).json({
          error: 'Executing in-window stability pulls is restricted to ANALYST, MICROBIOLOGIST, QC_REVIEWER, or QA_MANAGER.',
          code: 'RBAC_ACCESS_DENIED',
        })
        return
      }
    }

    // Chamber Qualification Hard-Stop
    const chamberCheck = validateStabilityChamber(
      pull.chamber_equipment_id,
      pull.chamber_code,
      req.user!,
      `${pull.study_code}:${pull.timepoint_label}`
    )
    if (!chamberCheck.valid) {
      res.status(400).json({
        error: chamberCheck.error,
        code: 'STABILITY_BLOCKED_CHAMBER_UNQUALIFIED',
      })
      return
    }

    const now = new Date().toISOString()
    const dueStr = addDaysIso(pullDate, 10)

    const outcome = runInTransaction(() => {
      const sampleCode = nextSequenceCode('samples', 'sample_code', 'SMP')
      const resSample = db
        .prepare(`
          INSERT INTO samples (
            sample_code, product_name, batch_number, sample_type, lot_size,
            quantity_received, unit, supplier_or_line, storage_condition, storage_location,
            priority, status, received_at, due_date, notes, created_by, updated_at,
            remaining_quantity, sample_role
          ) VALUES (?, ?, ?, 'Stability', 'Stability Pull', 60, 'units', ?, ?, 'Lab B — Bench 01', 'Routine', 'In Testing', ?, ?, ?, ?, ?, 60, 'Primary')
        `)
        .run(
          sampleCode,
          pull.product_name,
          pull.batch_number,
          `Chamber ${pull.chamber_code} (${pull.condition})`,
          pull.condition,
          now,
          dueStr,
          `${pull.timepoint_label} pull from stability study ${pull.study_code}${isOutOfWindow ? ` [Out-of-Window: Δ${outOfWindowDays}d]` : ''}.`,
          req.user!.full_name,
          now
        )
      const sampleId = Number(resSample.lastInsertRowid)

      db.prepare(`
        INSERT INTO custody_events (
          sample_id, event_type, from_location, to_location, handled_by_id,
          handled_by_name, condition_notes, timestamp, seal_intact
        ) VALUES (?, 'Received', ?, 'Lab B — Bench 01', ?, ?, ?, ?, 1)
      `).run(
        sampleId,
        `Chamber ${pull.chamber_code}`,
        req.user!.id,
        req.user!.full_name,
        `Stability pull ${pull.timepoint_label} for ${pull.study_code} on ${pullDate}.`,
        now
      )

      // Assign matching product specs
      const specs = db
        .prepare('SELECT * FROM test_specifications WHERE active = 1 AND product_name = ? ORDER BY id ASC')
        .all(pull.product_name) as Array<{
          id: number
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
          formula_expr: string | null
          depends_on_mics_json: string | null
          is_mandatory: number
        }>
      const insTest = db.prepare(`
        INSERT INTO sample_tests (
          sample_id, spec_id, test_name, method_code, category, parameter_type,
          min_limit, max_limit, unit, expected_text, pass_fail, status,
          sap_mic_code, catalog_codes_json, formula_expr, depends_on_mics_json, is_mandatory
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', 'Assigned', ?, ?, ?, ?, ?)
      `)
      for (const sp of specs) {
        insTest.run(
          sampleId,
          sp.id,
          sp.test_name,
          sp.method_code,
          sp.category,
          sp.parameter_type,
          sp.min_limit,
          sp.max_limit,
          sp.unit,
          sp.expected_text,
          sp.sap_mic_code,
          sp.catalog_codes_json,
          sp.formula_expr,
          sp.depends_on_mics_json,
          sp.is_mandatory ?? 1
        )
      }

      let deviation: Record<string, unknown> | null = null
      let devId: number | null = body.deviation_id ?? null
      let signature: Record<string, unknown> | null = null

      if (isOutOfWindow) {
        if (!devId) {
          const devCode = nextSequenceCode('investigations', 'record_code', 'DEV')
          const devIns = db
            .prepare(`
              INSERT INTO investigations (
                record_code, record_type, severity, title, description,
                related_sample_id, related_sample_code, related_batch_number,
                owner_id, owner_name, status, target_close_date, opened_at
              ) VALUES (?, 'Deviation', 'Major', ?, ?, ?, ?, ?, ?, ?, 'Open', ?, ?)
            `)
            .run(
              devCode,
              `Stability Pull Executed Outside ICH Window (Δ${outOfWindowDays}d) — ${pull.study_code}:${pull.timepoint_label}`,
              `Pull ${pull.timepoint_label} for study ${pull.study_code} (${pull.product_name}, Batch ${pull.batch_number}) executed on ${pullDate} outside ICH Q1A(R2) window [${winStart}..${winEnd}] (scheduled ${pull.scheduled_date}, Δ${outOfWindowDays} days). QA/QP Risk Justification: ${body.reason!.trim()}`,
              sampleId,
              sampleCode,
              pull.batch_number,
              req.user!.id,
              req.user!.full_name,
              addDaysIso(now.slice(0, 10), 10),
              now
            )
          devId = Number(devIns.lastInsertRowid)
        }
        deviation = db.prepare('SELECT * FROM investigations WHERE id = ?').get(devId) as Record<string, unknown>

        signature = recordESignature({
          entityType: 'StabilityPull',
          entityId: `${pull.study_code}:${pull.timepoint_label}`,
          signerId: req.user!.id,
          signerName: req.user!.full_name,
          signerEmail: req.user!.email,
          signerRole: req.user!.role,
          meaning: 'Stability Out-of-Window Pull Authorized',
          reason: body.reason!.trim(),
          signedAt: now,
        })

        db.prepare(`
          UPDATE stability_pulls
          SET pulled_date = ?, pulled_by = ?, sample_id = ?, sample_code = ?, status = 'Pulled',
              window_days = ?, window_start_date = ?, window_end_date = ?,
              is_out_of_window = 1, out_of_window_days = ?, deviation_id = ?, deviation_approved_by = ?
          WHERE id = ?
        `).run(
          pullDate,
          req.user!.full_name,
          sampleId,
          sampleCode,
          winDays,
          winStart,
          winEnd,
          outOfWindowDays,
          devId,
          req.user!.full_name,
          id
        )

        recordAudit({
          actor: req.user!,
          action: 'STABILITY_PULL_OOW_AUTHORIZED',
          entityType: 'StabilityPull',
          entityId: `${pull.study_code}:${pull.timepoint_label}`,
          summary: `QA/QP authorized out-of-window pull ${pull.study_code}:${pull.timepoint_label} (Δ${outOfWindowDays}d) with Major Deviation and registered ${sampleCode}.`,
          after: {
            sample_code: sampleCode,
            is_out_of_window: 1,
            out_of_window_days: outOfWindowDays,
            deviation_id: devId,
            signature_hash: signature.signature_hash,
          },
          reason: body.reason!.trim(),
          timestamp: now,
        })
      } else {
        db.prepare(`
          UPDATE stability_pulls
          SET pulled_date = ?, pulled_by = ?, sample_id = ?, sample_code = ?, status = 'Pulled',
              window_days = ?, window_start_date = ?, window_end_date = ?,
              is_out_of_window = 0, out_of_window_days = 0
          WHERE id = ?
        `).run(pullDate, req.user!.full_name, sampleId, sampleCode, winDays, winStart, winEnd, id)

        recordAudit({
          actor: req.user!,
          action: 'STABILITY_PULL_EXECUTED',
          entityType: 'StabilityPull',
          entityId: `${pull.study_code}:${pull.timepoint_label}`,
          summary: `Executed in-window stability pull ${pull.timepoint_label} (${pullDate} within [${winStart}..${winEnd}]) for ${pull.study_code}; registered ${sampleCode}.`,
          after: { sample_code: sampleCode, pulled_date: pullDate, is_out_of_window: 0, status: 'Pulled' },
          timestamp: now,
        })
      }

      return {
        pull: db.prepare('SELECT * FROM stability_pulls WHERE id = ?').get(id),
        sample: db.prepare('SELECT * FROM samples WHERE id = ?').get(sampleId),
        sampleCode,
        deviation,
        signature,
      }
    })

    res.status(200).json(outcome)
  } catch (err) {
    handleError(res, err)
  }
}

stabilityRouter.post('/api/stability/pulls/:id/pull', requireAuth, handlePullExecution)
stabilityRouter.post('/api/stability/pulls/:id/execute', requireAuth, handlePullExecution)

// US-009: Record Stability Pull Assay Result with ICH Q1E OLS Slope & OOT/OOS Auto-Escalation (ANALYST / MICROBIOLOGIST ONLY)
function handlePullResult(req: Request, res: Response): void {
  try {
    const id = Number(req.params.id)
    const body = z
      .object({
        assay_result: z.number().optional(),
        status: z
          .enum(['Scheduled', 'Due Soon', 'Overdue', 'Pulled', 'In Testing', 'Completed'])
          .optional(),
        notes: z.string().optional(),
      })
      .parse(req.body)

    const pull = db
      .prepare(`
        SELECT p.*, s.study_code, s.product_name, s.batch_number, s.duration_months,
               s.oot_slope_threshold_pct_per_month, s.oot_drop_from_t0_threshold_pct
        FROM stability_pulls p
        JOIN stability_studies s ON s.id = p.study_id
        WHERE p.id = ?
      `)
      .get(id) as
      | {
          id: number
          study_id: number
          timepoint_label: string
          timepoint_months: number
          sample_id: number | null
          sample_code: string | null
          assay_result: number | null
          oot_investigation_id: number | null
          study_code: string
          product_name: string
          batch_number: string
          duration_months: number
          oot_slope_threshold_pct_per_month: number
          oot_drop_from_t0_threshold_pct: number
        }
      | undefined
    if (!pull) {
      res.status(404).json({ error: 'Stability pull not found' })
      return
    }

    const now = new Date().toISOString()

    const outcome = runInTransaction(() => {
      const nextStatus = body.status ?? (body.assay_result !== undefined ? 'Completed' : null)
      db.prepare(`
        UPDATE stability_pulls
        SET assay_result = COALESCE(?, assay_result),
            status = COALESCE(?, status),
            notes = COALESCE(?, notes)
        WHERE id = ?
      `).run(body.assay_result ?? null, nextStatus, body.notes ?? null, id)

      let ootInvestigation: Record<string, unknown> | null = null
      let oosInvestigation: Record<string, unknown> | null = null
      let trend: { slope: number | null; intercept: number | null; projectedEnd: number | null } = {
        slope: null,
        intercept: null,
        projectedEnd: null,
      }

      if (body.assay_result !== undefined) {
        const assaySpec = db
          .prepare(
            "SELECT min_limit, max_limit FROM test_specifications WHERE active = 1 AND product_name = ? AND category = 'Assay' AND parameter_type = 'Numeric' ORDER BY id ASC LIMIT 1"
          )
          .get(pull.product_name) as { min_limit: number | null; max_limit: number | null } | undefined
        const minLimit = assaySpec?.min_limit ?? 95.0
        const maxLimit = assaySpec?.max_limit ?? 105.0

        const allPullsWithAssay = db
          .prepare(
            'SELECT timepoint_months, assay_result FROM stability_pulls WHERE study_id = ? AND assay_result IS NOT NULL ORDER BY timepoint_months ASC'
          )
          .all(pull.study_id) as Array<{ timepoint_months: number; assay_result: number }>

        const points = allPullsWithAssay.map((p) => ({ x: p.timepoint_months, y: p.assay_result }))
        trend = computeOlsTrend(points, pull.duration_months)
        const t0Row = allPullsWithAssay.find((p) => p.timepoint_months === 0) ?? allPullsWithAssay[0]
        const t0Assay = t0Row?.assay_result

        const isOos = body.assay_result < minLimit || body.assay_result > maxLimit

        if (isOos) {
          // OOS Hard-Escalation: Critical OOS + Study On Hold + Quarantine Sample
          const oosCode = nextSequenceCode('investigations', 'record_code', 'OOS')
          const invIns = db
            .prepare(`
              INSERT INTO investigations (
                record_code, record_type, severity, title, description,
                related_sample_id, related_sample_code, related_batch_number,
                owner_id, owner_name, status, target_close_date, opened_at
              ) VALUES (?, 'OOS', 'Critical', ?, ?, ?, ?, ?, ?, ?, 'Phase I Lab Review', ?, ?)
            `)
            .run(
              oosCode,
              `Stability OOS Assay (${body.assay_result}% LC) — ${pull.study_code}:${pull.timepoint_label}`,
              `Stability pull ${pull.timepoint_label} for ${pull.study_code} (${pull.product_name}, Batch ${pull.batch_number}) returned ${body.assay_result}% LC outside specification (${minLimit}–${maxLimit}% LC). Stability study placed On Hold.`,
              pull.sample_id,
              pull.sample_code,
              pull.batch_number,
              req.user!.id,
              req.user!.full_name,
              addDaysIso(now.slice(0, 10), 5),
              now
            )
          const oosId = Number(invIns.lastInsertRowid)
          db.prepare("UPDATE stability_studies SET status = 'On Hold' WHERE id = ?").run(pull.study_id)
          db.prepare(
            'UPDATE stability_pulls SET oot_flagged = 1, computed_slope_pct_per_month = ?, projected_end_assay = ?, oot_investigation_id = ? WHERE id = ?'
          ).run(trend.slope, trend.projectedEnd, oosId, id)

          if (pull.sample_id) {
            const s = db.prepare('SELECT storage_location, status FROM samples WHERE id = ?').get(pull.sample_id) as
              | { storage_location: string; status: string }
              | undefined
            if (s && s.status !== 'Released') {
              db.prepare("UPDATE samples SET status = 'Quarantined', updated_at = ? WHERE id = ?").run(
                now,
                pull.sample_id
              )
              db.prepare(`
                INSERT INTO custody_events (
                  sample_id, event_type, from_location, to_location, handled_by_id,
                  handled_by_name, condition_notes, timestamp, seal_intact
                ) VALUES (?, 'Status Change', ?, ?, ?, ?, ?, ?, 1)
              `).run(
                pull.sample_id,
                s.storage_location,
                s.storage_location,
                req.user!.id,
                req.user!.full_name,
                `Auto-quarantined due to Stability OOS ${oosCode} (${body.assay_result}% LC).`,
                now
              )
            }
          }

          oosInvestigation = db.prepare('SELECT * FROM investigations WHERE id = ?').get(oosId) as Record<string, unknown>

          recordAudit({
            actor: req.user!,
            action: 'STABILITY_OOS_STUDY_HOLD',
            entityType: 'StabilityPull',
            entityId: `${pull.study_code}:${pull.timepoint_label}`,
            summary: `Stability OOS (${body.assay_result}% LC vs ${minLimit}–${maxLimit}%): opened Critical ${oosCode}, placed ${pull.study_code} On Hold, quarantined sample.`,
            after: { assay_result: body.assay_result, study_status: 'On Hold', oos_code: oosCode },
            timestamp: now,
          })
        } else {
          // ICH Q1E OOT Slope / T0 Drop / End-of-Study Projection Check
          const dropFromT0 = t0Assay !== undefined ? +(t0Assay - body.assay_result).toFixed(3) : 0
          const slopeBreach =
            trend.slope !== null && trend.slope <= -pull.oot_slope_threshold_pct_per_month
          const dropBreach =
            t0Assay !== undefined && dropFromT0 >= pull.oot_drop_from_t0_threshold_pct
          const projBreach = trend.projectedEnd !== null && trend.projectedEnd < minLimit

          if (slopeBreach || dropBreach || projBreach) {
            let ootId = pull.oot_investigation_id
            if (!ootId) {
              const ootCode = nextSequenceCode('investigations', 'record_code', 'OOT')
              const reasons: string[] = []
              if (slopeBreach) reasons.push(`OLS slope ${trend.slope}%/mo exceeds -${pull.oot_slope_threshold_pct_per_month}%/mo`)
              if (dropBreach) reasons.push(`drop from T0 (${dropFromT0}%) ≥ ${pull.oot_drop_from_t0_threshold_pct}%`)
              if (projBreach) reasons.push(`projected T${pull.duration_months}M assay (${trend.projectedEnd}%) < ${minLimit}%`)

              const invIns = db
                .prepare(`
                  INSERT INTO investigations (
                    record_code, record_type, severity, title, description,
                    related_sample_id, related_sample_code, related_batch_number,
                    owner_id, owner_name, status, target_close_date, opened_at
                  ) VALUES (?, 'OOT', 'Major', ?, ?, ?, ?, ?, ?, ?, 'Open', ?, ?)
                `)
                .run(
                  ootCode,
                  `ICH Q1E Stability OOT Trend — ${pull.study_code}:${pull.timepoint_label} (${body.assay_result}% LC)`,
                  `Within-specification stability assay (${body.assay_result}% LC) triggered ICH Q1E Out-of-Trend escalation on ${pull.study_code} (${pull.product_name}, Batch ${pull.batch_number}): ${reasons.join('; ')}.`,
                  pull.sample_id,
                  pull.sample_code,
                  pull.batch_number,
                  req.user!.id,
                  req.user!.full_name,
                  addDaysIso(now.slice(0, 10), 10),
                  now
                )
              ootId = Number(invIns.lastInsertRowid)
            }

            db.prepare(
              'UPDATE stability_pulls SET oot_flagged = 1, computed_slope_pct_per_month = ?, projected_end_assay = ?, oot_investigation_id = ? WHERE id = ?'
            ).run(trend.slope, trend.projectedEnd, ootId, id)

            ootInvestigation = db.prepare('SELECT * FROM investigations WHERE id = ?').get(ootId) as Record<
              string,
              unknown
            >

            recordAudit({
              actor: req.user!,
              action: 'STABILITY_OOT_SLOPE_ESCALATED',
              entityType: 'StabilityPull',
              entityId: `${pull.study_code}:${pull.timepoint_label}`,
              summary: `ICH Q1E OOT auto-escalated on ${pull.study_code}:${pull.timepoint_label}: assay=${body.assay_result}%, slope=${trend.slope}%/mo, T0 drop=${dropFromT0}%, projected=${trend.projectedEnd}%.`,
              after: {
                assay_result: body.assay_result,
                oot_flagged: 1,
                computed_slope_pct_per_month: trend.slope,
                projected_end_assay: trend.projectedEnd,
                oot_investigation_id: ootId,
              },
              timestamp: now,
            })
          } else {
            db.prepare(
              'UPDATE stability_pulls SET oot_flagged = 0, computed_slope_pct_per_month = ?, projected_end_assay = ? WHERE id = ?'
            ).run(trend.slope, trend.projectedEnd, id)

            recordAudit({
              actor: req.user!,
              action: 'STABILITY_PULL_UPDATED',
              entityType: 'StabilityPull',
              entityId: `${pull.study_code}:${pull.timepoint_label}`,
              summary: `Recorded stability pull ${pull.timepoint_label} assay=${body.assay_result}% LC (within trend, slope=${trend.slope ?? 'N/A'}%/mo).`,
              after: { assay_result: body.assay_result, slope: trend.slope, projected_end_assay: trend.projectedEnd },
              timestamp: now,
            })
          }
        }
      } else {
        recordAudit({
          actor: req.user!,
          action: 'STABILITY_PULL_UPDATED',
          entityType: 'StabilityPull',
          entityId: `${pull.study_code}:${pull.timepoint_label}`,
          summary: `Updated stability pull ${pull.timepoint_label} status=${body.status ?? 'unchanged'}.`,
          timestamp: now,
        })
      }

      return {
        pull: db.prepare('SELECT * FROM stability_pulls WHERE id = ?').get(id),
        study: db.prepare('SELECT * FROM stability_studies WHERE id = ?').get(pull.study_id),
        slope_pct_per_month: trend.slope,
        projected_end_assay: trend.projectedEnd,
        oot_investigation: ootInvestigation,
        oos_investigation: oosInvestigation,
      }
    })

    res.status(200).json(outcome)
  } catch (err) {
    handleError(res, err)
  }
}

stabilityRouter.patch('/api/stability/pulls/:id/result', requireAuth, requireRole('ANALYST', 'MICROBIOLOGIST'), handlePullResult)
stabilityRouter.patch('/api/stability/pulls/:id', requireAuth, requireRole('ANALYST', 'MICROBIOLOGIST'), handlePullResult)

// US-009: Approve SAP Batch Shelf-Life / Re-Inspection Update (QA_MANAGER / QP_APPROVER ONLY)
function handleShelfLifeUpdate(req: Request, res: Response): void {
  try {
    const id = Number(req.params.id)
    const body = z
      .object({
        action_type: z.enum(['EXTENSION', 'TRUNCATION', 'RETEST_UPDATE']),
        proposed_expiry_date: z.string().min(8),
        proposed_reinspection_date: z.string().nullable().optional(),
        previous_expiry_date: z.string().optional(),
        statistical_justification: z.string().min(15),
        password: z.string().min(1),
      })
      .parse(req.body)

    if (!verifyUserPassword(req.user!.id, body.password)) {
      res.status(401).json({ error: 'Electronic signature authentication failed: incorrect password.' })
      return
    }

    const study = db.prepare('SELECT * FROM stability_studies WHERE id = ?').get(id) as
      | {
          id: number
          study_code: string
          product_name: string
          batch_number: string
          status: string
          start_date: string
          approved_shelf_life_months: number
          sap_lot_id: number | null
        }
      | undefined
    if (!study) {
      res.status(404).json({ error: 'Stability study not found' })
      return
    }

    // Hard-Stop: Shelf-Life EXTENSION blocked during any open OOT/OOS or On Hold study (TRUNCATION always allowed!)
    if (body.action_type === 'EXTENSION') {
      const openOotOos = db
        .prepare(`
          SELECT COUNT(*) as c FROM investigations
          WHERE record_type IN ('OOS', 'OOT') AND status != 'Closed'
            AND (
              related_batch_number = ?
              OR id IN (SELECT oot_investigation_id FROM stability_pulls WHERE study_id = ? AND oot_investigation_id IS NOT NULL)
            )
        `)
        .get(study.batch_number, study.id) as { c: number }

      const unresolvedOotPulls = db
        .prepare(`
          SELECT COUNT(*) as c FROM stability_pulls p
          LEFT JOIN investigations i ON i.id = p.oot_investigation_id
          WHERE p.study_id = ? AND p.oot_flagged = 1 AND (i.id IS NULL OR i.status != 'Closed')
        `)
        .get(study.id) as { c: number }

      if (study.status === 'On Hold' || openOotOos.c > 0 || unresolvedOotPulls.c > 0) {
        recordAudit({
          actor: req.user!,
          action: 'STABILITY_SHELF_LIFE_EXT_BLOCKED_OOT',
          entityType: 'StabilityStudy',
          entityId: study.study_code,
          summary: `Blocked shelf-life EXTENSION on ${study.study_code}: study status=${study.status}, open OOT/OOS=${openOotOos.c}, unresolved OOT pulls=${unresolvedOotPulls.c}.`,
          reason: body.statistical_justification,
        })
        res.status(400).json({
          error: `ICH Q1E Hard-Stop: Cannot extend batch shelf-life while study ${study.study_code} is On Hold or has open OOT/OOS investigations.`,
          code: 'STABILITY_SHELF_LIFE_EXT_BLOCKED_OOT',
        })
        return
      }
    }

    const sapLot = (
      study.sap_lot_id
        ? db.prepare('SELECT * FROM sap_inspection_lots WHERE id = ?').get(study.sap_lot_id)
        : db.prepare('SELECT * FROM sap_inspection_lots WHERE batch_number = ? ORDER BY id DESC LIMIT 1').get(study.batch_number)
    ) as
      | {
          id: number
          inspection_lot_number: string
          shelf_life_expiry_date: string
          reinspection_date: string | null
        }
      | undefined

    const prevExpiry =
      sapLot?.shelf_life_expiry_date ||
      body.previous_expiry_date ||
      addDaysIso(study.start_date, study.approved_shelf_life_months * 30)
    const prevReinsp = sapLot?.reinspection_date ?? null

    const now = new Date().toISOString()

    const outcome = runInTransaction(() => {
      let sapQueueId: number | null = null
      let queueItem: Record<string, unknown> | null = null

      if (sapLot) {
        db.prepare(`
          UPDATE sap_inspection_lots
          SET shelf_life_expiry_date = ?,
              reinspection_date = COALESCE(?, reinspection_date),
              updated_at = ?
          WHERE id = ?
        `).run(body.proposed_expiry_date, body.proposed_reinspection_date ?? null, now, sapLot.id)

        const payload = {
          bapi: 'BAPI_BATCH_CHANGE',
          tcode: 'MSC2N',
          inspection_lot_number: sapLot.inspection_lot_number,
          batch_number: study.batch_number,
          study_code: study.study_code,
          action_type: body.action_type,
          previous_expiry_date: prevExpiry,
          new_expiry_date: body.proposed_expiry_date,
          new_reinspection_date: body.proposed_reinspection_date ?? prevReinsp,
          approved_by: req.user!.full_name,
          approved_at: now,
        }
        const qIns = db
          .prepare(`
            INSERT INTO sap_outbound_queue (lot_id, message_type, idoc_type, payload_json, status, created_at)
            VALUES (?, 'BATCH_SHELF_LIFE_UPDATE', 'BAPI_BATCH_CHANGE', ?, 'PENDING', ?)
          `)
          .run(sapLot.id, JSON.stringify(payload), now)
        sapQueueId = Number(qIns.lastInsertRowid)
        queueItem = db.prepare('SELECT * FROM sap_outbound_queue WHERE id = ?').get(sapQueueId) as Record<
          string,
          unknown
        >
      }

      const updIns = db
        .prepare(`
          INSERT INTO stability_shelf_life_updates (
            study_id, batch_number, sap_lot_id, previous_expiry_date, proposed_expiry_date,
            previous_reinspection_date, proposed_reinspection_date, action_type,
            statistical_justification, approved_by_id, approved_by_name, approved_at, sap_queue_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          study.id,
          study.batch_number,
          sapLot?.id ?? null,
          prevExpiry,
          body.proposed_expiry_date,
          prevReinsp,
          body.proposed_reinspection_date ?? null,
          body.action_type,
          body.statistical_justification,
          req.user!.id,
          req.user!.full_name,
          now,
          sapQueueId
        )

      const sig = recordESignature({
        entityType: 'StabilityStudy',
        entityId: study.study_code,
        signerId: req.user!.id,
        signerName: req.user!.full_name,
        signerEmail: req.user!.email,
        signerRole: req.user!.role,
        meaning: 'Stability Shelf-Life Update Approved',
        reason: body.statistical_justification,
        signedAt: now,
      })

      const auditAction =
        body.action_type === 'TRUNCATION'
          ? 'STABILITY_SHELF_LIFE_TRUNCATED'
          : 'STABILITY_SHELF_LIFE_UPDATED'

      recordAudit({
        actor: req.user!,
        action: auditAction,
        entityType: 'StabilityStudy',
        entityId: study.study_code,
        summary: `Approved SAP Batch Shelf-Life ${body.action_type} for ${study.batch_number} (${prevExpiry} → ${body.proposed_expiry_date}) and queued BAPI_BATCH_CHANGE.`,
        before: { shelf_life_expiry_date: prevExpiry, reinspection_date: prevReinsp },
        after: {
          shelf_life_expiry_date: body.proposed_expiry_date,
          reinspection_date: body.proposed_reinspection_date ?? prevReinsp,
          sap_queue_id: sapQueueId,
          signature_hash: sig.signature_hash,
        },
        reason: body.statistical_justification,
        timestamp: now,
      })

      return {
        update: db.prepare('SELECT * FROM stability_shelf_life_updates WHERE id = ?').get(Number(updIns.lastInsertRowid)),
        sap_lot: sapLot ? db.prepare('SELECT * FROM sap_inspection_lots WHERE id = ?').get(sapLot.id) : null,
        queue_item: queueItem,
        signature: sig,
      }
    })

    res.status(201).json(outcome)
  } catch (err) {
    handleError(res, err)
  }
}

const shelfLifeGuard = requireRoleWithAudit(['QA_MANAGER', 'QP_APPROVER'], {
  auditAction: 'RBAC_ACCESS_DENIED',
  adminAuditAction: 'UD_SOD_ADMIN_PROHIBITED',
  entityType: 'StabilityStudy',
  sodRule: 'SoD-06',
  errorMessage: 'SAP Batch Shelf-Life / Re-Inspection approvals are restricted strictly to QA_MANAGER or QP_APPROVER.',
})

stabilityRouter.post('/api/stability/studies/:id/shelf-life-update', requireAuth, shelfLifeGuard, handleShelfLifeUpdate)
stabilityRouter.post('/api/stability/:id/shelf-life-update', requireAuth, shelfLifeGuard, handleShelfLifeUpdate)
