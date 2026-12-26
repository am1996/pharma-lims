import { Router, type Request, type Response } from 'express'
import { z } from 'zod'
import {
  type AuthUser,
  auditRbacDenial,
  enforceSoD03DualSign,
  enforceSoD04AnalystConflict,
  requireAuth,
  requireRole,
  requireRoleWithAudit,
  verifyUserPassword,
} from '../auth.js'
import { recordAudit, recordESignature, sha256 } from '../compliance.js'
import { db, runInTransaction } from '../db.js'
import { handleError, nextSequenceCode, todayIsoDate } from '../utils.js'

export const dispositionRouter = Router()

interface ReleaseGate {
  key: string
  gate_number: number
  label: string
  pass: boolean
  code?: string
  detail: string
  blocking_records?: string[]
}

interface SampleRow {
  id: number
  sample_code: string
  product_name: string
  batch_number: string
  status: string
  storage_location: string
  due_date: string
  coa_number: string | null
  coa_released_at: string | null
  coa_status: string | null
  coa_print_count: number
  is_sterile: number
  qc_review_status: string
  qc_reviewed_by_id: number | null
  qc_reviewed_by_name: string | null
  qc_reviewed_at: string | null
}

interface SapLotRow {
  id: number
  inspection_lot_number: string
  product_name: string
  batch_number: string
  dmr_stage: string
  sap_status: string
  sample_id: number | null
  is_sterile: number
  ud_code: string | null
  ud_stock_posting: string | null
  stock_consumed_quantity: number
}

function resolveSampleAndLot(params: { sampleId?: number; lotId?: number }): {
  sample?: SampleRow
  lot?: SapLotRow
} {
  let lot: SapLotRow | undefined
  let sample: SampleRow | undefined

  if (params.lotId) {
    lot = db.prepare('SELECT * FROM sap_inspection_lots WHERE id = ?').get(params.lotId) as SapLotRow | undefined
    if (lot?.sample_id) {
      sample = db.prepare('SELECT * FROM samples WHERE id = ?').get(lot.sample_id) as SampleRow | undefined
    }
  } else if (params.sampleId) {
    sample = db.prepare('SELECT * FROM samples WHERE id = ?').get(params.sampleId) as SampleRow | undefined
    if (sample) {
      lot = db
        .prepare('SELECT * FROM sap_inspection_lots WHERE sample_id = ? ORDER BY id DESC LIMIT 1')
        .get(sample.id) as SapLotRow | undefined
    }
  }
  return { sample, lot }
}

function evaluateBatchReleaseHolds(params: {
  sample: SampleRow
  lot?: SapLotRow
  actor?: AuthUser
  forceComplete?: boolean
  forceCompleteReason?: string
}): {
  eligible: boolean
  ready: boolean
  is_sterile: boolean
  gates: ReleaseGate[]
  blocking_codes: string[]
  blocking_holds: Array<{ code: string; detail: string; records: string[] }>
  optional_open_test_ids: number[]
  mandatory_open_tests: string[]
  failing_tests: string[]
} {
  const { sample, lot, actor, forceComplete = false, forceCompleteReason = '' } = params
  const today = todayIsoDate()

  // Linked RABS batch run (if sterile/aseptic)
  const rabsRun = db
    .prepare('SELECT * FROM rabs_batch_runs WHERE batch_number = ? ORDER BY id DESC LIMIT 1')
    .get(sample.batch_number) as
    | { id: number; run_code: string; rabs_unit_id: number; line_clearance_status: string }
    | undefined

  const isSterile =
    sample.is_sterile === 1 || lot?.is_sterile === 1 || rabsRun !== undefined

  const gates: ReleaseGate[] = []

  // Gate 1: Stage 1 QC Technical Review
  const g1Pass = sample.qc_review_status === 'Reviewed'
  gates.push({
    key: 'qc_review_complete',
    gate_number: 1,
    label: 'Stage 1: QC Technical Review E-Signed',
    pass: g1Pass,
    code: g1Pass ? undefined : 'UD_BLOCKED_MISSING_QC_REVIEW',
    detail: g1Pass
      ? `Signed by ${sample.qc_reviewed_by_name} at ${sample.qc_reviewed_at}`
      : 'Stage 1 QC Technical Review e-signature is required prior to final release',
  })

  // Gate 2: Dual-Sign & Analyst SoD (SoD-03 & SoD-04)
  let g2Pass = true
  let g2Code: string | undefined
  let g2Detail = 'Two-person independence satisfied'
  if (actor) {
    if (sample.qc_reviewed_by_id !== null && actor.id === sample.qc_reviewed_by_id) {
      g2Pass = false
      g2Code = 'UD_SOD_DUAL_SIGN_CONFLICT'
      g2Detail = 'SoD-03 violation: Stage 2 signer cannot be the same user who signed Stage 1 QC Review'
    } else {
      const authored = db
        .prepare('SELECT COUNT(*) as c FROM sample_tests WHERE sample_id = ? AND analyst_id = ?')
        .get(sample.id, actor.id) as { c: number }
      if (authored.c > 0) {
        g2Pass = false
        g2Code = 'UD_SOD_ANALYST_CONFLICT'
        g2Detail = 'SoD-04 violation: Test author cannot approve Stage 2 batch release'
      }
    }
  }
  gates.push({
    key: 'sod_compliance',
    gate_number: 2,
    label: 'Segregation of Duties (SoD-03 / SoD-04)',
    pass: g2Pass,
    code: g2Code,
    detail: g2Detail,
  })

  // Gate 3: Sterile/RABS Annex 16 QP Authority
  let g3Pass = true
  let g3Code: string | undefined
  let g3Detail = isSterile
    ? 'Sterile/RABS batch — EU GMP Annex 16 QP_APPROVER required'
    : 'Non-sterile batch — QA_MANAGER or QP_APPROVER authorized'
  if (actor) {
    if (actor.role === 'ADMIN') {
      g3Pass = false
      g3Code = 'UD_SOD_ADMIN_PROHIBITED'
      g3Detail = 'SoD-06 violation: System Administrator cannot perform final batch release'
    } else if (isSterile && actor.role !== 'QP_APPROVER') {
      g3Pass = false
      g3Code = 'UD_BLOCKED_QP_REQUIRED_FOR_STERILE'
      g3Detail = `EU GMP Annex 16: Sterile/RABS release requires QP_APPROVER (current role: ${actor.role})`
    } else if (!['QA_MANAGER', 'QP_APPROVER'].includes(actor.role)) {
      g3Pass = false
      g3Code = 'RBAC_ACCESS_DENIED'
      g3Detail = `Role ${actor.role} is not authorized for Stage 2 Usage Decision`
    }
  }
  gates.push({
    key: 'qp_authority',
    gate_number: 3,
    label: 'QA / EU Annex 16 QP Release Authority',
    pass: g3Pass,
    code: g3Code,
    detail: g3Detail,
  })

  // Gate 4: Open Mandatory MICs / Unverified Results / Unresolved Failing Tests
  const activeTests = db
    .prepare('SELECT * FROM sample_tests WHERE sample_id = ? AND is_invalidated = 0 ORDER BY id ASC')
    .all(sample.id) as Array<{
      id: number
      test_name: string
      status: string
      pass_fail: string
      is_mandatory: number
    }>
  const failingTests = activeTests.filter((t) => t.pass_fail === 'Fail').map((t) => t.test_name)
  const mandatoryOpen = activeTests
    .filter((t) => t.is_mandatory === 1 && t.status !== 'Verified')
    .map((t) => t.test_name)
  const optionalOpen = activeTests.filter(
    (t) => t.is_mandatory === 0 && t.status !== 'Verified' && t.status !== 'Force-Completed'
  )

  const canForceCompleteOptional =
    optionalOpen.length > 0 && forceComplete && forceCompleteReason.trim().length >= 15

  const hasTests = activeTests.length > 0 || lot?.dmr_stage === 'SKIP'
  let g4Pass = true
  let g4Code: string | undefined
  let g4Detail = `All ${activeTests.length} active MIC(s) verified and passing`
  let g4Records: string[] = []

  if (!hasTests) {
    g4Pass = false
    g4Code = 'UD_BLOCKED_NO_TESTS'
    g4Detail = 'No QC MIC tests are assigned to this batch'
  } else if (failingTests.length > 0) {
    g4Pass = false
    g4Code = 'UD_BLOCKED_UNRESOLVED_FAILING_TEST'
    g4Detail = `Unresolved failing (OOS) MIC(s): ${failingTests.join(', ')}`
    g4Records = failingTests
  } else if (mandatoryOpen.length > 0) {
    g4Pass = false
    g4Code = 'UD_FORCE_COMPLETE_MANDATORY_BLOCKED'
    g4Detail = `Unverified mandatory MIC(s) cannot be skipped or force-completed: ${mandatoryOpen.join(', ')}`
    g4Records = mandatoryOpen
  } else if (optionalOpen.length > 0 && !canForceCompleteOptional) {
    g4Pass = false
    g4Code = 'UD_BLOCKED_OPTIONAL_MIC_OPEN'
    g4Detail = `Open optional MIC(s) require verification or e-signed force-completion: ${optionalOpen.map((t) => t.test_name).join(', ')}`
    g4Records = optionalOpen.map((t) => t.test_name)
  }

  gates.push({
    key: 'mic_completeness',
    gate_number: 4,
    label: 'Mandatory MIC Verification & Zero OOS Failures',
    pass: g4Pass,
    code: g4Code,
    detail: g4Detail,
    blocking_records: g4Records.length ? g4Records : undefined,
  })

  // Gate 5: Active Investigation Holds (OOS / OOT / Deviation / CAPA)
  const openInvs = db
    .prepare(`
      SELECT record_code, record_type, severity, status
      FROM investigations
      WHERE status != 'Closed'
        AND (
          related_sample_id = ?
          OR related_batch_number = ?
          OR (? IS NOT NULL AND related_rabs_run_id = ?)
        )
    `)
    .all(sample.id, sample.batch_number, rabsRun?.id ?? null, rabsRun?.id ?? null) as Array<{
      record_code: string
      record_type: string
      severity: string
    }>

  const g5Pass = openInvs.length === 0
  gates.push({
    key: 'no_open_investigations',
    gate_number: 5,
    label: 'No Open OOS / OOT / Deviation / CAPA Holds',
    pass: g5Pass,
    code: g5Pass ? undefined : 'UD_BLOCKED_OPEN_INVESTIGATION',
    detail: g5Pass
      ? 'Zero open quality investigations linked to batch'
      : `Open investigation(s): ${openInvs.map((i) => `${i.record_code} (${i.severity} ${i.record_type})`).join(', ')}`,
    blocking_records: openInvs.map((i) => i.record_code),
  })

  // Gate 6: Active Change Control Holds
  const openCcs = db
    .prepare(`
      SELECT cc_code, title, status
      FROM change_controls
      WHERE blocks_release = 1 AND status != 'Closed'
        AND (
          batch_number = ?
          OR (batch_number IS NULL AND product_name = ?)
          OR (? IS NOT NULL AND rabs_unit_id = ?)
        )
    `)
    .all(sample.batch_number, sample.product_name, rabsRun?.rabs_unit_id ?? null, rabsRun?.rabs_unit_id ?? null) as Array<{
      cc_code: string
      title: string
    }>

  const g6Pass = openCcs.length === 0
  gates.push({
    key: 'no_open_change_controls',
    gate_number: 6,
    label: 'No Active Release-Blocking Change Controls',
    pass: g6Pass,
    code: g6Pass ? undefined : 'UD_BLOCKED_OPEN_CHANGE_CONTROL',
    detail: g6Pass
      ? 'No active blocking Change Controls'
      : `Blocking Change Control(s): ${openCcs.map((c) => `${c.cc_code} (${c.title})`).join(', ')}`,
    blocking_records: openCcs.map((c) => c.cc_code),
  })

  // Gate 7: RABS Line Clearance & Door Interlock Hold (US-002)
  let g7Pass = true
  let g7Detail = 'Not a RABS aseptic batch (N/A)'
  const g7Records: string[] = []
  let rabsUnit: { id: number; unit_code: string; status: string } | undefined
  if (rabsRun) {
    rabsUnit = db.prepare('SELECT id, unit_code, status FROM rabs_units WHERE id = ?').get(rabsRun.rabs_unit_id) as
      | { id: number; unit_code: string; status: string }
      | undefined
    if (rabsRun.line_clearance_status !== 'Completed') {
      g7Pass = false
      g7Records.push(rabsRun.run_code)
      g7Detail = `RABS run ${rabsRun.run_code} status is "${rabsRun.line_clearance_status}" (must be Completed with no breach)`
    } else if (rabsUnit && rabsUnit.status === 'Locked - Deviation') {
      g7Pass = false
      g7Records.push(rabsUnit.unit_code)
      g7Detail = `RABS unit ${rabsUnit.unit_code} is currently "Locked - Deviation"`
    } else {
      g7Detail = `RABS run ${rabsRun.run_code} (${rabsUnit?.unit_code}) completed cleanly`
    }
  }
  gates.push({
    key: 'rabs_clearance_intact',
    gate_number: 7,
    label: 'RABS Line Clearance & Door Interlock Integrity',
    pass: g7Pass,
    code: g7Pass ? undefined : 'UD_BLOCKED_RABS_NOT_CLEARED_OR_BREACHED',
    detail: g7Detail,
    blocking_records: g7Records.length ? g7Records : undefined,
  })

  // Gate 8: RABS Glove Integrity & Grade A/B EM Excursion Hold (US-003 & US-004)
  let g8Pass = true
  const g8Issues: string[] = []
  const g8Records: string[] = []

  if (rabsRun) {
    const failedGloves = db
      .prepare(`
        SELECT t.id, t.test_phase, g.port_code, i.record_code as dev_code, i.status as dev_status
        FROM rabs_glove_leak_tests t
        JOIN rabs_gloves g ON g.id = t.glove_id
        LEFT JOIN investigations i ON i.id = t.linked_deviation_id
        WHERE t.run_id = ? AND t.overall_result = 'Fail'
      `)
      .all(rabsRun.id) as Array<{ port_code: string; test_phase: string; dev_code: string | null; dev_status: string | null }>

    for (const fg of failedGloves) {
      g8Pass = false
      g8Issues.push(`Failed ${fg.test_phase} glove test on ${fg.port_code}`)
      g8Records.push(fg.dev_code || fg.port_code)
    }
  }

  const blockingEm = db
    .prepare(`
      SELECT r.reading_code, l.cleanroom_grade, l.monitoring_type, r.measured_value,
             r.species_identification, i.record_code as dev_code, i.status as dev_status
      FROM em_readings r
      JOIN em_locations l ON l.id = r.location_id
      LEFT JOIN investigations i ON i.id = r.linked_deviation_id
      WHERE r.excursion_status = 'Action'
        AND (r.batch_number = ? OR (? IS NOT NULL AND r.rabs_run_id = ?))
    `)
    .all(sample.batch_number, rabsRun?.id ?? null, rabsRun?.id ?? null) as Array<{
      reading_code: string
      cleanroom_grade: string
      monitoring_type: string
      measured_value: number
      species_identification: string | null
      dev_code: string | null
      dev_status: string | null
    }>

  for (const em of blockingEm) {
    const isViable = ['Active Air', 'Settle Plate', 'Contact Plate', 'Glove Print'].includes(em.monitoring_type)
    const missingId = isViable && em.measured_value > 0 && (!em.species_identification || !em.species_identification.trim())
    const devNotClosed = !em.dev_status || em.dev_status !== 'Closed'
    if (devNotClosed || missingId) {
      g8Pass = false
      g8Issues.push(`Unresolved ${em.cleanroom_grade} Action EM excursion ${em.reading_code}`)
      g8Records.push(em.dev_code || em.reading_code)
    }
  }

  gates.push({
    key: 'rabs_glove_em_clean',
    gate_number: 8,
    label: 'RABS Glove Integrity & Grade A/B EM Clearance',
    pass: g8Pass,
    code: g8Pass ? undefined : 'UD_BLOCKED_RABS_GLOVE_OR_EM_HOLD',
    detail: g8Pass
      ? rabsRun
        ? 'All RABS glove leak tests and Grade A/B EM readings cleared'
        : 'No EM excursions linked to batch'
      : g8Issues.join('; '),
    blocking_records: g8Records.length ? g8Records : undefined,
  })

  // Gate 9: RABS APS Qualification & SAP Reversal Hold (US-008 & US-001)
  let g9Pass = true
  const g9Issues: string[] = []
  const g9Records: string[] = []

  if (rabsRun && rabsUnit) {
    const latestAps = db
      .prepare('SELECT id, aps_code, result FROM rabs_aps_runs WHERE rabs_unit_id = ? ORDER BY id DESC LIMIT 1')
      .get(rabsUnit.id) as { id: number; aps_code: string; result: string } | undefined
    const validAps = db
      .prepare(
        "SELECT id, aps_code, valid_until FROM rabs_aps_runs WHERE rabs_unit_id = ? AND result = 'Pass' AND approved_at IS NOT NULL AND valid_until >= ? ORDER BY id DESC LIMIT 1"
      )
      .get(rabsUnit.id, today) as { id: number; aps_code: string; valid_until: string } | undefined

    if (!validAps || (latestAps && latestAps.result === 'Fail' && latestAps.id > validAps.id)) {
      g9Pass = false
      g9Issues.push(`RABS unit ${rabsUnit.unit_code} lacks valid unexpired QA-approved APS Media Fill qualification`)
      g9Records.push(latestAps?.aps_code || rabsUnit.unit_code)
    }
  }

  if (lot && (lot.sap_status === 'REVERSED' || lot.sap_status === 'CANCELLED')) {
    g9Pass = false
    g9Issues.push(`SAP inspection lot ${lot.inspection_lot_number} is ${lot.sap_status}`)
    g9Records.push(lot.inspection_lot_number)
  }

  gates.push({
    key: 'aps_and_sap_valid',
    gate_number: 9,
    label: 'RABS APS Media Fill Qualification & SAP Lot Status',
    pass: g9Pass,
    code: g9Pass ? undefined : 'UD_BLOCKED_APS_OR_SAP_REVERSED',
    detail: g9Pass
      ? 'APS qualification and SAP lot status valid'
      : g9Issues.join('; '),
    blocking_records: g9Records.length ? g9Records : undefined,
  })

  const failedGates = gates.filter((g) => !g.pass)
  const eligible = failedGates.length === 0

  return {
    eligible,
    ready: eligible,
    is_sterile: isSterile,
    gates,
    blocking_codes: failedGates.map((g) => g.code || g.key),
    blocking_holds: failedGates.map((g) => ({
      code: g.code || g.key,
      detail: g.detail,
      records: g.blocking_records || [],
    })),
    optional_open_test_ids: optionalOpen.map((t) => t.id),
    mandatory_open_tests: mandatoryOpen,
    failing_tests: failingTests,
  }
}

// ==================== CHANGE CONTROLS (US-010) ====================

dispositionRouter.get('/api/change-controls', requireAuth, (req, res) => {
  try {
    const { status } = req.query as { status?: string }
    const rows =
      status && status !== 'All'
        ? db.prepare('SELECT * FROM change_controls WHERE status = ? ORDER BY id DESC').all(status)
        : db.prepare('SELECT * FROM change_controls ORDER BY id DESC').all()
    res.json({ change_controls: rows })
  } catch (err) {
    handleError(res, err)
  }
})

dispositionRouter.post(
  '/api/change-controls',
  requireAuth,
  requireRole('QA_MANAGER', 'QP_APPROVER'),
  (req, res) => {
    try {
      const body = z
        .object({
          title: z.string().min(4),
          description: z.string().min(6),
          product_name: z.string().nullable().optional(),
          batch_number: z.string().nullable().optional(),
          rabs_unit_id: z.number().int().positive().nullable().optional(),
          blocks_release: z.union([z.boolean(), z.number().int().min(0).max(1)]).default(true),
        })
        .parse(req.body)

      const now = new Date().toISOString()
      const ccCode = nextSequenceCode('change_controls', 'cc_code', 'CC')
      const blocksInt = body.blocks_release === true || body.blocks_release === 1 ? 1 : 0

      const ins = db
        .prepare(`
          INSERT INTO change_controls (
            cc_code, title, description, product_name, batch_number, rabs_unit_id,
            blocks_release, status, owner_id, owner_name, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'Open', ?, ?, ?)
        `)
        .run(
          ccCode,
          body.title,
          body.description,
          body.product_name ?? null,
          body.batch_number ?? null,
          body.rabs_unit_id ?? null,
          blocksInt,
          req.user!.id,
          req.user!.full_name,
          now
        )

      const cc = db.prepare('SELECT * FROM change_controls WHERE id = ?').get(Number(ins.lastInsertRowid))
      recordAudit({
        actor: req.user!,
        action: 'CHANGE_CONTROL_OPENED',
        entityType: 'ChangeControl',
        entityId: ccCode,
        summary: `Opened Change Control ${ccCode}: ${body.title} (blocks_release=${Boolean(blocksInt)}).`,
        after: cc,
        timestamp: now,
      })

      res.status(201).json({ change_control: cc })
    } catch (err) {
      handleError(res, err)
    }
  }
)

dispositionRouter.patch(
  '/api/change-controls/:id',
  requireAuth,
  requireRole('QA_MANAGER', 'QP_APPROVER'),
  (req, res) => {
    try {
      const id = Number(req.params.id)
      const body = z
        .object({
          status: z.enum(['Open', 'In Review', 'Approved', 'Closed']).optional(),
          blocks_release: z.boolean().optional(),
          reason: z.string().min(4).optional(),
        })
        .parse(req.body)

      const before = db.prepare('SELECT * FROM change_controls WHERE id = ?').get(id) as
        | { id: number; cc_code: string; status: string; blocks_release: number }
        | undefined
      if (!before) {
        res.status(404).json({ error: 'Change Control not found' })
        return
      }

      const now = new Date().toISOString()
      const nextStatus = body.status ?? before.status
      const nextBlocks = body.blocks_release !== undefined ? (body.blocks_release ? 1 : 0) : before.blocks_release
      const closedAt = nextStatus === 'Closed' ? now : null

      db.prepare(
        'UPDATE change_controls SET status = ?, blocks_release = ?, closed_at = COALESCE(?, closed_at) WHERE id = ?'
      ).run(nextStatus, nextBlocks, closedAt, id)

      const after = db.prepare('SELECT * FROM change_controls WHERE id = ?').get(id)
      recordAudit({
        actor: req.user!,
        action: 'CHANGE_CONTROL_UPDATED',
        entityType: 'ChangeControl',
        entityId: before.cc_code,
        summary: `Updated Change Control ${before.cc_code}: status=${nextStatus}, blocks_release=${Boolean(nextBlocks)}.`,
        before,
        after,
        reason: body.reason || 'Change Control governance update',
        timestamp: now,
      })

      res.json({ change_control: after })
    } catch (err) {
      handleError(res, err)
    }
  }
)

// ==================== 9-GATE RELEASE READINESS CHECK ====================

dispositionRouter.get('/api/samples/:id/release-readiness', requireAuth, (req, res) => {
  try {
    const { sample, lot } = resolveSampleAndLot({ sampleId: Number(req.params.id) })
    if (!sample) {
      res.status(404).json({ error: 'Sample not found' })
      return
    }
    const readiness = evaluateBatchReleaseHolds({ sample, lot, actor: req.user })
    res.json(readiness)
  } catch (err) {
    handleError(res, err)
  }
})

dispositionRouter.get('/api/samples/:id/disposition-check', requireAuth, (req, res) => {
  try {
    const { sample, lot } = resolveSampleAndLot({ sampleId: Number(req.params.id) })
    if (!sample) {
      res.status(404).json({ error: 'Sample not found' })
      return
    }
    const readiness = evaluateBatchReleaseHolds({ sample, lot, actor: req.user })
    res.json(readiness)
  } catch (err) {
    handleError(res, err)
  }
})

dispositionRouter.get('/api/sap-lots/:id/release-readiness', requireAuth, (req, res) => {
  try {
    const { sample, lot } = resolveSampleAndLot({ lotId: Number(req.params.id) })
    if (!lot || !sample) {
      res.status(404).json({ error: 'SAP inspection lot or linked sample not found' })
      return
    }
    const readiness = evaluateBatchReleaseHolds({ sample, lot, actor: req.user })
    res.json({ lot, sample, ...readiness })
  } catch (err) {
    handleError(res, err)
  }
})

// ==================== STAGE 1: QC TECHNICAL REVIEW E-SIGNATURE ====================

function handleStage1QcReview(
  req: Request,
  res: Response,
  lookup: { sampleId?: number; lotId?: number }
): void {
  try {
    const { sample, lot } = resolveSampleAndLot(lookup)
    if (!sample) {
      res.status(404).json({ error: 'Sample not found' })
      return
    }
    const entityLabel = lot?.inspection_lot_number || sample.sample_code

    // SoD-06: ADMIN permanently excluded from Stage 1 QC Review & batch release
    if (req.user!.role === 'ADMIN') {
      auditRbacDenial({
        actor: req.user!,
        action: 'UD_SOD_ADMIN_PROHIBITED',
        entityType: 'BatchRelease',
        entityId: entityLabel,
        summary: `Blocked ADMIN (${req.user!.email}) from Stage 1 QC Technical Review on ${entityLabel} (SoD-06).`,
        sodRule: 'SoD-06',
      })
      res.status(403).json({
        error: 'Segregation of Duties violation (SoD-06): System Administrators are permanently excluded from Stage 1 QC Review and Batch Release.',
        code: 'UD_SOD_ADMIN_PROHIBITED',
      })
      return
    }

    // SoD-04: Analyst who authored any test on this sample cannot sign Stage 1
    const sod04 = enforceSoD04AnalystConflict(req.user!, sample.id, entityLabel)
    if (!sod04.allowed) {
      res.status(sod04.status).json({ error: sod04.error, code: sod04.code })
      return
    }

    const rabsRun = db
      .prepare('SELECT id FROM rabs_batch_runs WHERE batch_number = ? LIMIT 1')
      .get(sample.batch_number)
    const isSterile = sample.is_sterile === 1 || lot?.is_sterile === 1 || Boolean(rabsRun)

    // Allowed roles: QC_REVIEWER (all lots) or QA_MANAGER (non-sterile lots only)
    const allowedStage1 =
      req.user!.role === 'QC_REVIEWER' || (req.user!.role === 'QA_MANAGER' && !isSterile)
    if (!allowedStage1) {
      auditRbacDenial({
        actor: req.user!,
        action: 'RBAC_ACCESS_DENIED',
        entityType: 'BatchRelease',
        entityId: entityLabel,
        summary: `Blocked ${req.user!.role} from Stage 1 QC Technical Review on ${entityLabel}.`,
        sodRule: 'US-010-Stage1',
      })
      res.status(403).json({
        error: isSterile
          ? 'Stage 1 QC Technical Review on Sterile/RABS lots is restricted strictly to QC_REVIEWER.'
          : 'Stage 1 QC Technical Review is restricted to QC_REVIEWER (or QA_MANAGER on non-sterile lots).',
        code: 'RBAC_ACCESS_DENIED',
      })
      return
    }

    const body = z
      .object({
        password: z.string().min(1),
        reason: z.string().min(5),
      })
      .parse(req.body)

    if (!verifyUserPassword(req.user!.id, body.password)) {
      res.status(401).json({ error: 'Electronic signature authentication failed: incorrect password.' })
      return
    }

    // Check tests: zero non-invalidated Fail tests
    const activeTests = db
      .prepare('SELECT * FROM sample_tests WHERE sample_id = ? AND is_invalidated = 0')
      .all(sample.id) as Array<{ test_name: string; status: string; pass_fail: string; is_mandatory: number }>

    const failedTests = activeTests.filter((t) => t.pass_fail === 'Fail')
    if (failedTests.length > 0) {
      res.status(400).json({
        error: `Cannot sign Stage 1 QC Technical Review: failing (OOS) test(s) exist (${failedTests.map((t) => t.test_name).join(', ')}).`,
        code: 'QC_REVIEW_BLOCKED_FAILING_TEST',
      })
      return
    }

    const unverifiedMandatory = activeTests.filter((t) => t.is_mandatory === 1 && t.status !== 'Verified')
    if (unverifiedMandatory.length > 0) {
      res.status(400).json({
        error: `Cannot sign Stage 1 QC Technical Review: mandatory MIC(s) not yet Verified (${unverifiedMandatory.map((t) => t.test_name).join(', ')}).`,
        code: 'QC_REVIEW_BLOCKED_UNVERIFIED_MANDATORY',
      })
      return
    }

    const now = new Date().toISOString()
    const outcome = runInTransaction(() => {
      db.prepare(`
        UPDATE samples
        SET qc_review_status = 'Reviewed',
            qc_reviewed_by_id = ?,
            qc_reviewed_by_name = ?,
            qc_reviewed_at = ?,
            updated_at = ?
        WHERE id = ?
      `).run(req.user!.id, req.user!.full_name, now, now, sample.id)

      const sig = recordESignature({
        entityType: 'Sample',
        entityId: sample.sample_code,
        signerId: req.user!.id,
        signerName: req.user!.full_name,
        signerEmail: req.user!.email,
        signerRole: req.user!.role,
        meaning: 'Stage 1: QC Technical Review Approved',
        reason: body.reason,
        signedAt: now,
      })

      recordAudit({
        actor: req.user!,
        action: 'QC_TECHNICAL_REVIEW_SIGNED',
        entityType: 'Sample',
        entityId: sample.sample_code,
        summary: `Stage 1 QC Technical Review e-signed by ${req.user!.full_name} (${req.user!.role}) for ${sample.sample_code}.`,
        before: { qc_review_status: sample.qc_review_status },
        after: { qc_review_status: 'Reviewed', qc_reviewed_by_name: req.user!.full_name, signature_hash: sig.signature_hash },
        reason: body.reason,
        timestamp: now,
      })

      return {
        sample: db.prepare('SELECT * FROM samples WHERE id = ?').get(sample.id),
        signature: sig,
      }
    })

    res.status(200).json(outcome)
  } catch (err) {
    handleError(res, err)
  }
}

dispositionRouter.post('/api/samples/:id/qc-review', requireAuth, (req, res) =>
  handleStage1QcReview(req, res, { sampleId: Number(req.params.id) })
)
dispositionRouter.post('/api/sap-lots/:id/qc-review', requireAuth, (req, res) =>
  handleStage1QcReview(req, res, { lotId: Number(req.params.id) })
)

// ==================== STAGE 2: FINAL QA/QP USAGE DECISION & COA RELEASE ====================

const UD_TO_STOCK_POSTING: Record<'A1' | 'R1' | 'Q1', '321' | '344' | '349'> = {
  A1: '321',
  R1: '344',
  Q1: '349',
}

function handleStage2UsageDecision(
  req: Request,
  res: Response,
  lookup: { sampleId?: number; lotId?: number },
  defaultUdCode?: 'A1'
): void {
  try {
    const { sample, lot } = resolveSampleAndLot(lookup)
    if (!sample) {
      res.status(404).json({ error: 'Sample or SAP inspection lot not found' })
      return
    }
    const entityLabel = lot?.inspection_lot_number || sample.sample_code

    // 1. SoD-06: ADMIN permanently excluded from Stage 2 Usage Decision / Batch Release
    if (req.user!.role === 'ADMIN') {
      auditRbacDenial({
        actor: req.user!,
        action: 'UD_SOD_ADMIN_PROHIBITED',
        entityType: 'BatchRelease',
        entityId: entityLabel,
        summary: `Blocked ADMIN (${req.user!.email}) from Stage 2 Usage Decision on ${entityLabel} (SoD-06).`,
        sodRule: 'SoD-06',
      })
      res.status(403).json({
        error: 'Segregation of Duties violation (SoD-06): System Administrators cannot execute Usage Decision or Batch Release.',
        code: 'UD_SOD_ADMIN_PROHIBITED',
      })
      return
    }

    // 2. SoD-04: Analyst who authored any test on this sample cannot approve Stage 2
    const sod04 = enforceSoD04AnalystConflict(req.user!, sample.id, entityLabel)
    if (!sod04.allowed) {
      res.status(sod04.status).json({ error: sod04.error, code: sod04.code })
      return
    }

    // 3. Stage 2 Role check (QA_MANAGER or QP_APPROVER ONLY)
    if (!['QA_MANAGER', 'QP_APPROVER'].includes(req.user!.role)) {
      auditRbacDenial({
        actor: req.user!,
        action: 'RBAC_ACCESS_DENIED',
        entityType: 'BatchRelease',
        entityId: entityLabel,
        summary: `Blocked ${req.user!.role} from Stage 2 Usage Decision on ${entityLabel}.`,
        sodRule: 'US-010-Stage2',
      })
      res.status(403).json({
        error: 'Stage 2 Final Usage Decision & Batch Release is restricted strictly to QA_MANAGER or QP_APPROVER.',
        code: 'RBAC_ACCESS_DENIED',
      })
      return
    }

    // 4. SoD-03: Dual E-Sign Stage 2 Approver !== Stage 1 QC Technical Reviewer
    const sod03 = enforceSoD03DualSign(req.user!, sample.qc_reviewed_by_id, entityLabel)
    if (!sod03.allowed) {
      res.status(sod03.status).json({ error: sod03.error, code: sod03.code })
      return
    }

    const rabsRun = db
      .prepare('SELECT id FROM rabs_batch_runs WHERE batch_number = ? LIMIT 1')
      .get(sample.batch_number)
    const isSterile = sample.is_sterile === 1 || lot?.is_sterile === 1 || Boolean(rabsRun)

    // 5. EU GMP Annex 16: Sterile/RABS Final Release mandates QP_APPROVER
    if (isSterile && req.user!.role !== 'QP_APPROVER') {
      auditRbacDenial({
        actor: req.user!,
        action: 'UD_BLOCKED_QP_REQUIRED_FOR_STERILE',
        entityType: 'BatchRelease',
        entityId: entityLabel,
        summary: `Blocked ${req.user!.role} from Stage 2 Usage Decision on Sterile/RABS batch ${entityLabel}; EU GMP Annex 16 mandates QP_APPROVER.`,
        sodRule: 'EU-Annex-16',
      })
      res.status(403).json({
        error: 'EU GMP Annex 16 Hard-Stop: Final Usage Decision & Release of Sterile / RABS batches requires QP_APPROVER authority.',
        code: 'UD_BLOCKED_QP_REQUIRED_FOR_STERILE',
      })
      return
    }

    const body = z
      .object({
        ud_code: z.enum(['A1', 'R1', 'Q1']).default(defaultUdCode || 'A1'),
        password: z.string().min(1),
        reason: z.string().min(4),
        force_complete: z.boolean().default(false),
        force_complete_reason: z.string().optional(),
      })
      .parse(req.body)

    if (!verifyUserPassword(req.user!.id, body.password)) {
      res.status(401).json({ error: 'Electronic signature authentication failed: incorrect password.' })
      return
    }

    const stockPosting = UD_TO_STOCK_POSTING[body.ud_code]
    const now = new Date().toISOString()

    // ==================== A1 (321 Unrestricted Release) ====================
    if (body.ud_code === 'A1') {
      const check = evaluateBatchReleaseHolds({
        sample,
        lot,
        actor: req.user!,
        forceComplete: body.force_complete,
        forceCompleteReason: body.force_complete_reason || '',
      })

      // Check Gate 1 (Missing Stage 1 QC Review)
      const g1 = check.gates.find((g) => g.gate_number === 1)!
      if (!g1.pass) {
        recordAudit({
          actor: req.user!,
          action: 'UD_BLOCKED_MISSING_QC_REVIEW',
          entityType: 'BatchRelease',
          entityId: entityLabel,
          summary: `Blocked Stage 2 A1 release on ${entityLabel}: Stage 1 QC Technical Review e-signature missing.`,
          reason: body.reason,
        })
        res.status(400).json({
          error: g1.detail,
          code: 'UD_BLOCKED_MISSING_QC_REVIEW',
          gates: check.gates,
        })
        return
      }

      // Check Gate 4 (Mandatory MICs vs Optional MICs Force-Complete)
      if (check.mandatory_open_tests.length > 0) {
        recordAudit({
          actor: req.user!,
          action: 'UD_FORCE_COMPLETE_MANDATORY_BLOCKED',
          entityType: 'BatchRelease',
          entityId: entityLabel,
          summary: `Blocked A1 release (force_complete=${body.force_complete}) on ${entityLabel}: mandatory MIC(s) unverified (${check.mandatory_open_tests.join(', ')}).`,
          reason: body.force_complete_reason || body.reason,
        })
        res.status(400).json({
          error: `Mandatory MIC(s) [${check.mandatory_open_tests.join(', ')}] are not Verified and can NEVER be force-completed.`,
          code: 'UD_FORCE_COMPLETE_MANDATORY_BLOCKED',
          gates: check.gates,
        })
        return
      }

      if (
        check.optional_open_test_ids.length > 0 &&
        (!body.force_complete || !body.force_complete_reason || body.force_complete_reason.trim().length < 15)
      ) {
        res.status(400).json({
          error: `Open optional MIC(s) require force_complete = true and force_complete_reason (≥15 characters).`,
          code: 'UD_BLOCKED_OPTIONAL_MIC_OPEN',
          gates: check.gates,
        })
        return
      }

      // Check Failing Tests + Quality / Change Control / RABS / Glove / EM / APS / SAP Holds (Gates 4-fail, 5–9)
      const holdFailures = check.gates.filter(
        (g) => !g.pass && (g.gate_number >= 5 || g.code === 'UD_BLOCKED_UNRESOLVED_FAILING_TEST')
      )
      if (holdFailures.length > 0) {
        recordAudit({
          actor: req.user!,
          action: 'UD_RELEASE_BLOCKED_ACTIVE_HOLDS',
          entityType: 'BatchRelease',
          entityId: entityLabel,
          summary: `Blocked A1/321 release on ${entityLabel} due to ${holdFailures.length} active hold(s): ${holdFailures.map((h) => h.code).join(', ')}.`,
          after: { blocking_holds: check.blocking_holds },
          reason: body.reason,
        })
        res.status(409).json({
          error: `Batch release A1 (321) blocked by active Quality / RABS hold(s): ${holdFailures.map((h) => h.detail).join(' | ')}`,
          code: 'UD_RELEASE_BLOCKED_ACTIVE_HOLDS',
          blocking_codes: check.blocking_codes,
          blocking_holds: check.blocking_holds,
          gates: check.gates,
        })
        return
      }

      if (!check.eligible) {
        res.status(400).json({
          error: `Batch not eligible for A1 release: ${check.blocking_holds.map((h) => h.detail).join('; ')}`,
          blocking_codes: check.blocking_codes,
          gates: check.gates,
        })
        return
      }

      // All 9 Gates Passed! Commit Stage 2 A1/321 + Original CoA + SAP Outbound Queue
      const outcome = runInTransaction(() => {
        // Force-complete any open optional MICs
        if (check.optional_open_test_ids.length > 0 && body.force_complete) {
          for (const optTestId of check.optional_open_test_ids) {
            db.prepare(
              "UPDATE sample_tests SET status = 'Force-Completed', verified_by = ?, verified_at = ?, notes = COALESCE(notes, '') || ? WHERE id = ?"
            ).run(
              req.user!.full_name,
              now,
              ` [Force-Completed by ${req.user!.full_name}: ${body.force_complete_reason!.trim()}]`,
              optTestId
            )
          }
          recordAudit({
            actor: req.user!,
            action: 'OPTIONAL_MICS_FORCE_COMPLETED',
            entityType: 'BatchRelease',
            entityId: entityLabel,
            summary: `Force-completed ${check.optional_open_test_ids.length} optional MIC(s) during A1 release on ${entityLabel}.`,
            after: { force_completed_test_ids: check.optional_open_test_ids },
            reason: body.force_complete_reason!.trim(),
            timestamp: now,
          })
        }

        const coaNumber = sample.coa_number || nextSequenceCode('samples', 'coa_number', 'COA')
        const copyNum = 1
        const watermarkLabel = 'ORIGINAL — CONTROLLED'

        db.prepare(`
          UPDATE samples
          SET status = 'Released',
              coa_number = ?,
              coa_released_at = ?,
              coa_status = 'Active',
              coa_print_count = 1,
              updated_at = ?
          WHERE id = ?
        `).run(coaNumber, now, now, sample.id)

        const docHash = sha256(
          JSON.stringify({
            coaNumber,
            sampleCode: sample.sample_code,
            batchNumber: sample.batch_number,
            copyNumber: copyNum,
            issuedAt: now,
            signerId: req.user!.id,
          })
        )
        const printIns = db
          .prepare(`
            INSERT INTO coa_print_logs (
              sample_id, coa_number, copy_number, watermark_label,
              printed_by_id, printed_by_name, printed_by_role, reason, printed_at, document_hash
            ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            sample.id,
            coaNumber,
            watermarkLabel,
            req.user!.id,
            req.user!.full_name,
            req.user!.role,
            `Initial controlled CoA issuance on A1/321 batch release. ${body.reason}`,
            now,
            docHash
          )

        db.prepare(`
          INSERT INTO custody_events (
            sample_id, event_type, from_location, to_location, handled_by_id,
            handled_by_name, condition_notes, timestamp, seal_intact
          ) VALUES (?, 'Status Change', ?, ?, ?, ?, ?, ?, 1)
        `).run(
          sample.id,
          sample.storage_location,
          sample.storage_location,
          req.user!.id,
          req.user!.full_name,
          `Stage 2 Usage Decision A1 (321 Unrestricted) approved; CoA ${coaNumber} issued.`,
          now
        )

        let queueItem: Record<string, unknown> | null = null
        if (lot) {
          db.prepare(`
            UPDATE sap_inspection_lots
            SET sap_status = 'UD_POSTED',
                ud_code = 'A1',
                ud_stock_posting = '321',
                ud_decided_by_id = ?,
                ud_decided_by_name = ?,
                ud_decided_at = ?,
                force_completed = ?,
                force_complete_reason = ?,
                updated_at = ?
            WHERE id = ?
          `).run(
            req.user!.id,
            req.user!.full_name,
            now,
            body.force_complete && check.optional_open_test_ids.length > 0 ? 1 : 0,
            body.force_complete_reason ?? null,
            now,
            lot.id
          )

          const payload = {
            bapi: 'BAPI_INSPLOT_SETUSAGEDECISION',
            idoc_type: 'QALITY02',
            inspection_lot_number: lot.inspection_lot_number,
            batch_number: lot.batch_number,
            ud_code: 'A1',
            stock_posting: '321',
            coa_number: coaNumber,
            stage1_reviewer: sample.qc_reviewed_by_name,
            stage2_approver: req.user!.full_name,
            stage2_role: req.user!.role,
            force_completed: body.force_complete && check.optional_open_test_ids.length > 0,
            decided_at: now,
          }
          const qIns = db
            .prepare(`
              INSERT INTO sap_outbound_queue (lot_id, message_type, idoc_type, payload_json, status, created_at)
              VALUES (?, 'USAGE_DECISION', 'QALITY02', ?, 'PENDING', ?)
            `)
            .run(lot.id, JSON.stringify(payload), now)
          queueItem = db.prepare('SELECT * FROM sap_outbound_queue WHERE id = ?').get(Number(qIns.lastInsertRowid)) as Record<
            string,
            unknown
          >
        }

        const sig = recordESignature({
          entityType: 'Sample',
          entityId: sample.sample_code,
          signerId: req.user!.id,
          signerName: req.user!.full_name,
          signerEmail: req.user!.email,
          signerRole: req.user!.role,
          meaning: 'Stage 2: Final QA/QP Usage Decision A1 (321 Unrestricted) & CoA Released',
          reason: body.reason,
          signedAt: now,
        })

        recordAudit({
          actor: req.user!,
          action: 'UD_A1_RELEASED',
          entityType: 'BatchRelease',
          entityId: entityLabel,
          summary: `Stage 2 Dual E-Sign Usage Decision A1 (321 Unrestricted) approved for ${entityLabel}; issued ${coaNumber} (${watermarkLabel}).`,
          before: { sample_status: sample.status, sap_status: lot?.sap_status ?? null },
          after: {
            sample_status: 'Released',
            sap_status: lot ? 'UD_POSTED' : null,
            ud_code: 'A1',
            ud_stock_posting: '321',
            coa_number: coaNumber,
            coa_print_count: 1,
            signature_hash: sig.signature_hash,
          },
          reason: body.reason,
          timestamp: now,
        })

        return {
          lot: lot ? db.prepare('SELECT * FROM sap_inspection_lots WHERE id = ?').get(lot.id) : null,
          sample: db.prepare('SELECT * FROM samples WHERE id = ?').get(sample.id),
          coaNumber,
          coa_print_log: db.prepare('SELECT * FROM coa_print_logs WHERE id = ?').get(Number(printIns.lastInsertRowid)),
          queue_item: queueItem,
          signature: sig,
        }
      })

      res.status(200).json(outcome)
      return
    }

    // ==================== R1 (344 Blocked / Reject) or Q1 (349 Return to QI) ====================
    const outcome = runInTransaction(() => {
      const nextSampleStatus = body.ud_code === 'R1' ? 'Rejected' : 'Quarantined'
      const nextSapStatus = body.ud_code === 'R1' ? 'UD_POSTED' : 'INSP'

      db.prepare('UPDATE samples SET status = ?, updated_at = ? WHERE id = ?').run(
        nextSampleStatus,
        now,
        sample.id
      )

      db.prepare(`
        INSERT INTO custody_events (
          sample_id, event_type, from_location, to_location, handled_by_id,
          handled_by_name, condition_notes, timestamp, seal_intact
        ) VALUES (?, 'Status Change', ?, ?, ?, ?, ?, ?, 1)
      `).run(
        sample.id,
        sample.storage_location,
        sample.storage_location,
        req.user!.id,
        req.user!.full_name,
        `Usage Decision ${body.ud_code} (${stockPosting}) posted by ${req.user!.full_name} (${req.user!.role}). Sample moved to ${nextSampleStatus}. Reason: ${body.reason}`,
        now
      )

      let queueItem: Record<string, unknown> | null = null
      if (lot) {
        db.prepare(`
          UPDATE sap_inspection_lots
          SET sap_status = ?,
              ud_code = ?,
              ud_stock_posting = ?,
              ud_decided_by_id = ?,
              ud_decided_by_name = ?,
              ud_decided_at = ?,
              updated_at = ?
          WHERE id = ?
        `).run(
          nextSapStatus,
          body.ud_code,
          stockPosting,
          req.user!.id,
          req.user!.full_name,
          now,
          now,
          lot.id
        )

        const payload = {
          bapi: 'BAPI_INSPLOT_SETUSAGEDECISION',
          idoc_type: 'QALITY02',
          inspection_lot_number: lot.inspection_lot_number,
          batch_number: lot.batch_number,
          ud_code: body.ud_code,
          stock_posting: stockPosting,
          approver: req.user!.full_name,
          approver_role: req.user!.role,
          decided_at: now,
        }
        const qIns = db
          .prepare(`
            INSERT INTO sap_outbound_queue (lot_id, message_type, idoc_type, payload_json, status, created_at)
            VALUES (?, 'USAGE_DECISION', 'QALITY02', ?, 'PENDING', ?)
          `)
          .run(lot.id, JSON.stringify(payload), now)
        queueItem = db.prepare('SELECT * FROM sap_outbound_queue WHERE id = ?').get(Number(qIns.lastInsertRowid)) as Record<
          string,
          unknown
        >
      }

      const meaning =
        body.ud_code === 'R1'
          ? 'Stage 2: Final QA/QP Usage Decision R1 (344 Blocked — Batch Rejected)'
          : 'Stage 2: QA/QP Usage Decision Q1 (349 Return to QI)'

      const sig = recordESignature({
        entityType: 'Sample',
        entityId: sample.sample_code,
        signerId: req.user!.id,
        signerName: req.user!.full_name,
        signerEmail: req.user!.email,
        signerRole: req.user!.role,
        meaning,
        reason: body.reason,
        signedAt: now,
      })

      recordAudit({
        actor: req.user!,
        action: body.ud_code === 'R1' ? 'UD_R1_REJECTED' : 'UD_Q1_RETURNED_TO_QI',
        entityType: 'BatchRelease',
        entityId: entityLabel,
        summary: `Posted SAP Usage Decision ${body.ud_code} (${stockPosting}) on ${entityLabel}; sample moved to ${nextSampleStatus} (no CoA issued).`,
        before: { sample_status: sample.status, sap_status: lot?.sap_status ?? null },
        after: {
          sample_status: nextSampleStatus,
          sap_status: lot ? nextSapStatus : null,
          ud_code: body.ud_code,
          ud_stock_posting: stockPosting,
          signature_hash: sig.signature_hash,
        },
        reason: body.reason,
        timestamp: now,
      })

      return {
        lot: lot ? db.prepare('SELECT * FROM sap_inspection_lots WHERE id = ?').get(lot.id) : null,
        sample: db.prepare('SELECT * FROM samples WHERE id = ?').get(sample.id),
        coaNumber: null,
        queue_item: queueItem,
        signature: sig,
      }
    })

    res.status(200).json(outcome)
  } catch (err) {
    handleError(res, err)
  }
}

dispositionRouter.post('/api/sap-lots/:id/usage-decision', requireAuth, (req, res) =>
  handleStage2UsageDecision(req, res, { lotId: Number(req.params.id) })
)
dispositionRouter.post('/api/samples/:id/usage-decision', requireAuth, (req, res) =>
  handleStage2UsageDecision(req, res, { sampleId: Number(req.params.id) })
)
dispositionRouter.post('/api/samples/:id/release-coa', requireAuth, (req, res) =>
  handleStage2UsageDecision(req, res, { sampleId: Number(req.params.id) }, 'A1')
)

// Standalone Optional MIC Force-Completion Endpoint (US-010)
dispositionRouter.post(
  '/api/tests/:id/force-complete',
  requireAuth,
  requireRoleWithAudit(['QA_MANAGER', 'QP_APPROVER'], {
    auditAction: 'RBAC_ACCESS_DENIED',
    adminAuditAction: 'UD_SOD_ADMIN_PROHIBITED',
    entityType: 'SampleTest',
    sodRule: 'SoD-06',
    errorMessage: 'Only QA Manager or Qualified Person (QP) may force-complete optional MICs.',
  }),
  (req, res) => {
    try {
      const id = Number(req.params.id)
      const body = z
        .object({
          password: z.string().min(1),
          reason: z.string().min(15),
        })
        .parse(req.body)

      if (!verifyUserPassword(req.user!.id, body.password)) {
        res.status(401).json({ error: 'Electronic signature authentication failed: incorrect password.' })
        return
      }

      const test = db
        .prepare('SELECT t.*, s.sample_code, s.is_sterile FROM sample_tests t JOIN samples s ON s.id = t.sample_id WHERE t.id = ?')
        .get(id) as
        | { id: number; test_name: string; is_mandatory: number; status: string; sample_code: string; is_sterile: number }
        | undefined
      if (!test) {
        res.status(404).json({ error: 'Test record not found' })
        return
      }
      if (test.is_sterile === 1 && req.user!.role !== 'QP_APPROVER') {
        res.status(403).json({
          error: 'Force-completing optional MICs on a sterile batch requires QP_APPROVER authority.',
          code: 'UD_BLOCKED_QP_REQUIRED_FOR_STERILE',
        })
        return
      }
      if (test.is_mandatory === 1) {
        recordAudit({
          actor: req.user!,
          action: 'UD_FORCE_COMPLETE_MANDATORY_BLOCKED',
          entityType: 'SampleTest',
          entityId: String(id),
          summary: `Blocked force-completion attempt on mandatory MIC "${test.test_name}" (${test.sample_code}).`,
          reason: body.reason,
        })
        res.status(400).json({
          error: `Mandatory MIC "${test.test_name}" can NEVER be force-completed.`,
          code: 'UD_FORCE_COMPLETE_MANDATORY_BLOCKED',
        })
        return
      }

      const now = new Date().toISOString()
      const outcome = runInTransaction(() => {
        db.prepare(
          "UPDATE sample_tests SET status = 'Force-Completed', verified_by = ?, verified_at = ?, notes = COALESCE(notes, '') || ? WHERE id = ?"
        ).run(req.user!.full_name, now, ` [Force-Completed: ${body.reason}]`, id)

        const sig = recordESignature({
          entityType: 'SampleTest',
          entityId: String(id),
          signerId: req.user!.id,
          signerName: req.user!.full_name,
          signerEmail: req.user!.email,
          signerRole: req.user!.role,
          meaning: 'Optional MIC Force-Completed',
          reason: body.reason,
          signedAt: now,
        })

        recordAudit({
          actor: req.user!,
          action: 'OPTIONAL_MICS_FORCE_COMPLETED',
          entityType: 'SampleTest',
          entityId: String(id),
          summary: `Force-completed optional MIC "${test.test_name}" on ${test.sample_code}.`,
          before: { status: test.status },
          after: { status: 'Force-Completed', signature_hash: sig.signature_hash },
          reason: body.reason,
          timestamp: now,
        })

        return { test: db.prepare('SELECT * FROM sample_tests WHERE id = ?').get(id), signature: sig }
      })

      res.status(200).json(outcome)
    } catch (err) {
      handleError(res, err)
    }
  }
)

// ==================== SAP STOCK CONSUMPTION (261/601) & UD REVERSAL HARD-STOP ====================

function handleConsumeStock(req: Request, res: Response): void {
  try {
    const id = Number(req.params.id)
    const body = z
      .object({
        movement_type: z.enum(['261', '601']),
        quantity: z.number().positive(),
        material_document: z.string().min(3).optional(),
        unit: z.string().optional(),
      })
      .parse(req.body)

    const lot = db.prepare('SELECT * FROM sap_inspection_lots WHERE id = ?').get(id) as
      | { id: number; inspection_lot_number: string; unit: string; stock_consumed_quantity: number; sap_status: string }
      | undefined
    if (!lot) {
      res.status(404).json({ error: 'SAP inspection lot not found' })
      return
    }

    const now = new Date().toISOString()
    const matDoc = body.material_document || `MATDOC-${body.movement_type}-${Date.now().toString().slice(-6)}`
    const newConsumed = +(lot.stock_consumed_quantity + body.quantity).toFixed(4)

    const result = runInTransaction(() => {
      const ins = db
        .prepare(`
          INSERT INTO sap_stock_consumptions (
            lot_id, material_document, movement_type, quantity, unit, consumed_at, recorded_by_name
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `)
        .run(lot.id, matDoc, body.movement_type, body.quantity, body.unit || lot.unit, now, req.user!.full_name)

      db.prepare(
        'UPDATE sap_inspection_lots SET stock_consumed_quantity = ?, updated_at = ? WHERE id = ?'
      ).run(newConsumed, now, lot.id)

      recordAudit({
        actor: req.user!,
        action: 'SAP_STOCK_CONSUMED',
        entityType: 'SapInspectionLot',
        entityId: lot.inspection_lot_number,
        summary: `Recorded SAP MM ${body.movement_type} stock consumption of ${body.quantity} ${lot.unit} (Doc ${matDoc}) on lot ${lot.inspection_lot_number}; total consumed=${newConsumed}.`,
        before: { stock_consumed_quantity: lot.stock_consumed_quantity },
        after: { stock_consumed_quantity: newConsumed, movement_type: body.movement_type, material_document: matDoc },
        timestamp: now,
      })

      return {
        lot: db.prepare('SELECT * FROM sap_inspection_lots WHERE id = ?').get(lot.id),
        consumption: db.prepare('SELECT * FROM sap_stock_consumptions WHERE id = ?').get(Number(ins.lastInsertRowid)),
      }
    })

    res.status(201).json(result)
  } catch (err) {
    handleError(res, err)
  }
}

dispositionRouter.post(
  '/api/sap-lots/:id/consume-stock',
  requireAuth,
  requireRole('ADMIN', 'QA_MANAGER', 'QP_APPROVER', 'PRODUCTION_OPERATOR'),
  handleConsumeStock
)
dispositionRouter.post(
  '/api/sap-lots/:id/stock-consumption',
  requireAuth,
  requireRole('ADMIN', 'QA_MANAGER', 'QP_APPROVER', 'PRODUCTION_OPERATOR'),
  handleConsumeStock
)

function handleReverseUd(req: Request, res: Response, lookup: { lotId?: number; sampleId?: number }): void {
  try {
    const { sample, lot } = resolveSampleAndLot(lookup)
    if (!lot) {
      res.status(404).json({ error: 'SAP inspection lot not found' })
      return
    }

    if (req.user!.role === 'ADMIN') {
      auditRbacDenial({
        actor: req.user!,
        action: 'UD_SOD_ADMIN_PROHIBITED',
        entityType: 'SapInspectionLot',
        entityId: lot.inspection_lot_number,
        summary: `Blocked ADMIN from SAP Usage Decision reversal on ${lot.inspection_lot_number} (SoD-06).`,
        sodRule: 'SoD-06',
      })
      res.status(403).json({
        error: 'System Administrators cannot reverse SAP QM Usage Decisions (SoD-06).',
        code: 'UD_SOD_ADMIN_PROHIBITED',
      })
      return
    }

    if (!['QA_MANAGER', 'QP_APPROVER'].includes(req.user!.role)) {
      res.status(403).json({
        error: 'SAP Usage Decision reversal is restricted strictly to QA_MANAGER or QP_APPROVER.',
        code: 'RBAC_ACCESS_DENIED',
      })
      return
    }

    const rabsRun = sample
      ? db.prepare('SELECT id FROM rabs_batch_runs WHERE batch_number = ? LIMIT 1').get(sample.batch_number)
      : undefined
    const isSterile = lot.is_sterile === 1 || sample?.is_sterile === 1 || Boolean(rabsRun)
    if (isSterile && req.user!.role !== 'QP_APPROVER') {
      res.status(403).json({
        error: 'EU GMP Annex 16 Hard-Stop: Reversing a Sterile/RABS Usage Decision requires QP_APPROVER.',
        code: 'UD_BLOCKED_QP_REQUIRED_FOR_STERILE',
      })
      return
    }

    const body = z
      .object({
        password: z.string().min(1),
        reason: z.string().min(15),
      })
      .parse(req.body)

    if (!verifyUserPassword(req.user!.id, body.password)) {
      res.status(401).json({ error: 'Electronic signature authentication failed: incorrect password.' })
      return
    }

    if (lot.sap_status !== 'UD_POSTED') {
      res.status(400).json({
        error: `SAP lot ${lot.inspection_lot_number} is in status "${lot.sap_status}" (no posted Usage Decision to reverse).`,
      })
      return
    }

    // Ironclad Stock-Consumed Hard-Stop (HTTP 409 Conflict)
    const consumedRecords = db
      .prepare('SELECT COUNT(*) as c FROM sap_stock_consumptions WHERE lot_id = ?')
      .get(lot.id) as { c: number }
    if (lot.stock_consumed_quantity > 0 || consumedRecords.c > 0) {
      recordAudit({
        actor: req.user!,
        action: 'UD_REVERSAL_BLOCKED_STOCK_CONSUMED',
        entityType: 'SapInspectionLot',
        entityId: lot.inspection_lot_number,
        summary: `Blocked UD reversal on ${lot.inspection_lot_number}: ${lot.stock_consumed_quantity} units already consumed via SAP MM 261/601. Formal recall/CAPA required.`,
        reason: body.reason,
      })
      res.status(409).json({
        error: `SAP QM Hard-Stop: Usage Decision reversal forbidden because ${lot.stock_consumed_quantity} unit(s) of lot ${lot.inspection_lot_number} have already been issued/consumed (261/601). Initiate formal recall / CAPA instead.`,
        code: 'UD_REVERSAL_BLOCKED_STOCK_CONSUMED',
      })
      return
    }

    const now = new Date().toISOString()
    const outcome = runInTransaction(() => {
      db.prepare(`
        UPDATE sap_inspection_lots
        SET ud_code = NULL,
            ud_stock_posting = NULL,
            sap_status = 'INSP',
            updated_at = ?
        WHERE id = ?
      `).run(now, lot.id)

      if (sample) {
        db.prepare(
          "UPDATE samples SET status = 'Pending QA', coa_status = 'Revoked', updated_at = ? WHERE id = ?"
        ).run(now, sample.id)

        db.prepare(`
          INSERT INTO custody_events (
            sample_id, event_type, from_location, to_location, handled_by_id,
            handled_by_name, condition_notes, timestamp, seal_intact
          ) VALUES (?, 'Status Change', ?, ?, ?, ?, ?, ?, 1)
        `).run(
          sample.id,
          sample.storage_location,
          sample.storage_location,
          req.user!.id,
          req.user!.full_name,
          `SAP Usage Decision reversed; CoA ${sample.coa_number || ''} revoked. Reason: ${body.reason}`,
          now
        )
      }

      const sig = recordESignature({
        entityType: 'SapInspectionLot',
        entityId: lot.inspection_lot_number,
        signerId: req.user!.id,
        signerName: req.user!.full_name,
        signerEmail: req.user!.email,
        signerRole: req.user!.role,
        meaning: 'SAP Usage Decision Reversed',
        reason: body.reason,
        signedAt: now,
      })

      recordAudit({
        actor: req.user!,
        action: 'UD_REVERSED',
        entityType: 'SapInspectionLot',
        entityId: lot.inspection_lot_number,
        summary: `Reversed SAP Usage Decision (${lot.ud_code}/${lot.ud_stock_posting}) on lot ${lot.inspection_lot_number}; returned sample to Pending QA and revoked CoA.`,
        before: { sap_status: 'UD_POSTED', ud_code: lot.ud_code, coa_status: sample?.coa_status ?? null },
        after: { sap_status: 'INSP', ud_code: null, sample_status: 'Pending QA', coa_status: 'Revoked', signature_hash: sig.signature_hash },
        reason: body.reason,
        timestamp: now,
      })

      return {
        lot: db.prepare('SELECT * FROM sap_inspection_lots WHERE id = ?').get(lot.id),
        sample: sample ? db.prepare('SELECT * FROM samples WHERE id = ?').get(sample.id) : null,
        signature: sig,
      }
    })

    res.status(200).json(outcome)
  } catch (err) {
    handleError(res, err)
  }
}

dispositionRouter.post('/api/sap-lots/:id/usage-decision/reverse', requireAuth, (req, res) =>
  handleReverseUd(req, res, { lotId: Number(req.params.id) })
)
dispositionRouter.post('/api/samples/:id/ud-reversal', requireAuth, (req, res) =>
  handleReverseUd(req, res, { sampleId: Number(req.params.id) })
)

// ==================== CONTROLLED WATERMARKED COA REPRINTING (US-010) ====================

dispositionRouter.get('/api/samples/:id/coa/history', requireAuth, (req, res) => {
  try {
    const id = Number(req.params.id)
    const sample = db.prepare('SELECT id, sample_code, coa_number, coa_status, coa_print_count FROM samples WHERE id = ?').get(id)
    if (!sample) {
      res.status(404).json({ error: 'Sample not found' })
      return
    }
    const history = db
      .prepare('SELECT * FROM coa_print_logs WHERE sample_id = ? ORDER BY copy_number DESC')
      .all(id)
    res.json({ sample, history })
  } catch (err) {
    handleError(res, err)
  }
})

dispositionRouter.post(
  '/api/samples/:id/coa/reprint',
  requireAuth,
  requireRole('QP_APPROVER', 'QA_MANAGER', 'QC_REVIEWER'),
  (req, res) => {
    try {
      const id = Number(req.params.id)
      const body = z
        .object({
          reason: z.string().min(10),
        })
        .parse(req.body)

      const sample = db.prepare('SELECT * FROM samples WHERE id = ?').get(id) as SampleRow | undefined
      if (!sample) {
        res.status(404).json({ error: 'Sample not found' })
        return
      }

      // Hard-Stop: Must be Released with Active CoA and zero post-release Critical/Major Deviations or blocking Change Controls
      if (sample.status !== 'Released' || sample.coa_status !== 'Active' || !sample.coa_number) {
        recordAudit({
          actor: req.user!,
          action: 'COA_REPRINT_BLOCKED',
          entityType: 'Sample',
          entityId: sample.sample_code,
          summary: `Blocked CoA reprint on ${sample.sample_code}: status="${sample.status}", coa_status="${sample.coa_status}".`,
          reason: body.reason,
        })
        res.status(409).json({
          error: `Controlled CoA reprint blocked: sample ${sample.sample_code} is "${sample.status}" with CoA status "${sample.coa_status || 'None'}".`,
          code: 'COA_REPRINT_BLOCKED',
        })
        return
      }

      const openPostReleaseDev = db
        .prepare(`
          SELECT record_code FROM investigations
          WHERE status != 'Closed'
            AND record_type IN ('Deviation', 'OOS')
            AND severity IN ('Critical', 'Major')
            AND (related_sample_id = ? OR related_batch_number = ?)
        `)
        .all(sample.id, sample.batch_number) as Array<{ record_code: string }>

      const openBlockingCc = db
        .prepare(`
          SELECT cc_code FROM change_controls
          WHERE blocks_release = 1 AND status != 'Closed'
            AND (batch_number = ? OR (batch_number IS NULL AND product_name = ?))
        `)
        .all(sample.batch_number, sample.product_name) as Array<{ cc_code: string }>

      if (openPostReleaseDev.length > 0 || openBlockingCc.length > 0) {
        const holds = [
          ...openPostReleaseDev.map((d) => d.record_code),
          ...openBlockingCc.map((c) => c.cc_code),
        ]
        recordAudit({
          actor: req.user!,
          action: 'COA_REPRINT_BLOCKED',
          entityType: 'Sample',
          entityId: sample.sample_code,
          summary: `Blocked CoA reprint on ${sample.sample_code}: active post-release quality hold(s) [${holds.join(', ')}].`,
          reason: body.reason,
        })
        res.status(409).json({
          error: `Controlled CoA reprint locked due to active post-release quality hold(s): ${holds.join(', ')}.`,
          code: 'COA_REPRINT_BLOCKED',
        })
        return
      }

      const now = new Date().toISOString()
      const nextCopyNumber = (sample.coa_print_count || 1) + 1
      const watermarkLabel = `COPY #${nextCopyNumber} — CONTROLLED REPRINT`
      const docHash = sha256(
        JSON.stringify({
          coaNumber: sample.coa_number,
          sampleCode: sample.sample_code,
          copyNumber: nextCopyNumber,
          printedAt: now,
          printedBy: req.user!.id,
          reason: body.reason,
        })
      )

      const outcome = runInTransaction(() => {
        db.prepare('UPDATE samples SET coa_print_count = ?, updated_at = ? WHERE id = ?').run(
          nextCopyNumber,
          now,
          id
        )

        const ins = db
          .prepare(`
            INSERT INTO coa_print_logs (
              sample_id, coa_number, copy_number, watermark_label,
              printed_by_id, printed_by_name, printed_by_role, reason, printed_at, document_hash
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            id,
            sample.coa_number,
            nextCopyNumber,
            watermarkLabel,
            req.user!.id,
            req.user!.full_name,
            req.user!.role,
            body.reason,
            now,
            docHash
          )

        recordAudit({
          actor: req.user!,
          action: 'COA_REPRINTED',
          entityType: 'Sample',
          entityId: sample.sample_code,
          summary: `Printed controlled CoA reprint ${watermarkLabel} for ${sample.coa_number} (${sample.sample_code}).`,
          before: { coa_print_count: sample.coa_print_count },
          after: { coa_print_count: nextCopyNumber, watermark_label: watermarkLabel, document_hash: docHash },
          reason: body.reason,
          timestamp: now,
        })

        return {
          print_log: db.prepare('SELECT * FROM coa_print_logs WHERE id = ?').get(Number(ins.lastInsertRowid)),
          sample: db.prepare('SELECT * FROM samples WHERE id = ?').get(id),
          tests: db.prepare('SELECT * FROM sample_tests WHERE sample_id = ? ORDER BY id ASC').all(id),
          signatures: db
            .prepare("SELECT * FROM e_signatures WHERE entity_type = 'Sample' AND entity_id = ? ORDER BY id DESC")
            .all(sample.sample_code),
        }
      })

      res.status(201).json({
        ...outcome,
        copy_number: nextCopyNumber,
        watermark_label: watermarkLabel,
        watermark: watermarkLabel,
        is_original: false,
        document_hash: docHash,
        reprinted_by: req.user!.full_name,
        reprint_reason: body.reason,
      })
    } catch (err) {
      handleError(res, err)
    }
  }
)
