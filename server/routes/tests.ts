import { Router } from 'express'
import { z } from 'zod'
import {
  type AuthUser,
  enforceSoD01SelfVerify,
  requireAuth,
  requireRole,
  requireRoleWithAudit,
} from '../auth.js'
import { recordAudit } from '../compliance.js'
import { computeReagentStatus, db, runInTransaction } from '../db.js'
import {
  addDaysIso,
  evaluateSafeFormula,
  handleError,
  nextSequenceCode,
  todayIsoDate,
} from '../utils.js'

export const testsRouter = Router()

interface AutoOosResult {
  investigation: Record<string, unknown>
}

function triggerAutoOosAndQuarantine(params: {
  sampleId: number
  sampleCode: string
  sampleStatus: string
  storageLocation: string
  batchNumber: string
  productName: string
  testId: number
  testName: string
  displayResult: string
  specText: string
  actor: AuthUser
  now: string
}): AutoOosResult | null {
  const existing = db
    .prepare(
      "SELECT * FROM investigations WHERE related_test_id = ? AND record_type = 'OOS' AND status != 'Closed'"
    )
    .get(params.testId) as Record<string, unknown> | undefined
  if (existing) {
    return { investigation: existing }
  }

  const oosCode = nextSequenceCode('investigations', 'record_code', 'OOS')
  const targetClose = addDaysIso(params.now.slice(0, 10), 5)

  const invRes = db
    .prepare(`
      INSERT INTO investigations (
        record_code, record_type, severity, title, description,
        related_sample_id, related_sample_code, related_test_id, related_batch_number,
        root_cause_category, owner_id, owner_name, status, target_close_date, opened_at,
        max_retests_allowed, retests_authorized_count, max_resamples_allowed, resamples_authorized_count
      ) VALUES (?, 'OOS', 'Critical', ?, ?, ?, ?, ?, ?, 'Pending Lab Review', ?, ?, 'Phase I Lab Review', ?, ?, 2, 0, 1, 0)
    `)
    .run(
      oosCode,
      `OOS Result: ${params.testName} on ${params.sampleCode} (${params.displayResult})`,
      `Automatic Phase I OOS Investigation initiated. ${params.productName} (Batch ${params.batchNumber}, ${params.sampleCode}) yielded failing result ${params.displayResult} against specification (${params.specText}). Original test data locked per FDA OOS Guidance & ALCOA+.`,
      params.sampleId,
      params.sampleCode,
      params.testId,
      params.batchNumber,
      params.actor.id,
      params.actor.full_name,
      targetClose,
      params.now
    )

  if (params.sampleStatus !== 'Quarantined' && params.sampleStatus !== 'Released') {
    db.prepare("UPDATE samples SET status = 'Quarantined', updated_at = ? WHERE id = ?").run(
      params.now,
      params.sampleId
    )
    db.prepare(`
      INSERT INTO custody_events (
        sample_id, event_type, from_location, to_location, handled_by_id,
        handled_by_name, condition_notes, timestamp, seal_intact
      ) VALUES (?, 'Status Change', ?, ?, ?, ?, ?, ?, 1)
    `).run(
      params.sampleId,
      params.storageLocation,
      params.storageLocation,
      params.actor.id,
      params.actor.full_name,
      `Auto-quarantined due to OOS result on ${params.testName} (${params.displayResult}). Opened ${oosCode}.`,
      params.now
    )
  }

  recordAudit({
    actor: params.actor,
    action: 'OOS_AUTO_OPENED',
    entityType: 'Investigation',
    entityId: oosCode,
    summary: `Auto-opened Critical OOS ${oosCode} (Phase I Lab Review) and quarantined ${params.sampleCode} due to failing ${params.testName} (${params.displayResult}).`,
    after: {
      record_code: oosCode,
      status: 'Phase I Lab Review',
      related_sample_code: params.sampleCode,
      related_test_id: params.testId,
      sample_status: 'Quarantined',
    },
    timestamp: params.now,
  })

  const investigation = db
    .prepare('SELECT * FROM investigations WHERE id = ?')
    .get(Number(invRes.lastInsertRowid)) as Record<string, unknown>

  return { investigation }
}

function recalculateDependentMics(
  sampleId: number,
  actor: AuthUser,
  now: string
): Array<Record<string, unknown>> {
  const sample = db
    .prepare('SELECT id, sample_code, status, storage_location, batch_number, product_name FROM samples WHERE id = ?')
    .get(sampleId) as
    | {
        id: number
        sample_code: string
        status: string
        storage_location: string
        batch_number: string
        product_name: string
      }
    | undefined
  if (!sample) return []

  const tests = db
    .prepare('SELECT * FROM sample_tests WHERE sample_id = ? AND is_invalidated = 0 ORDER BY id ASC')
    .all(sampleId) as Array<{
      id: number
      test_name: string
      sap_mic_code: string | null
      formula_expr: string | null
      depends_on_mics_json: string | null
      min_limit: number | null
      max_limit: number | null
      unit: string | null
      result_numeric: number | null
      pass_fail: string
      status: string
    }>

  const vars: Record<string, number> = {}
  for (const t of tests) {
    if (
      t.sap_mic_code &&
      !t.formula_expr &&
      t.result_numeric !== null &&
      (t.status === 'Submitted' || t.status === 'Verified')
    ) {
      vars[t.sap_mic_code] = t.result_numeric
    }
  }

  const computed: Array<Record<string, unknown>> = []
  for (const calc of tests) {
    if (!calc.formula_expr || !calc.formula_expr.trim()) continue
    if (calc.pass_fail === 'Fail') continue // Do not overwrite an immutable failing OOS result

    let requiredMics: string[] = []
    if (calc.depends_on_mics_json) {
      try {
        const parsed = JSON.parse(calc.depends_on_mics_json)
        if (Array.isArray(parsed)) requiredMics = parsed.map(String)
      } catch {
        requiredMics = []
      }
    }

    if (requiredMics.length > 0 && !requiredMics.every((code) => code in vars)) {
      continue
    }

    let computedVal: number
    try {
      computedVal = evaluateSafeFormula(calc.formula_expr, vars)
    } catch {
      continue
    }

    const belowMin = calc.min_limit !== null && computedVal < calc.min_limit
    const aboveMax = calc.max_limit !== null && computedVal > calc.max_limit
    const passFail: 'Pass' | 'Fail' = belowMin || aboveMax ? 'Fail' : 'Pass'

    db.prepare(`
      UPDATE sample_tests
      SET result_numeric = ?, pass_fail = ?, status = 'Submitted',
          analyst_id = ?, analyst_name = ?, tested_at = ?,
          notes = COALESCE(notes, '') || ?
      WHERE id = ?
    `).run(
      computedVal,
      passFail,
      actor.id,
      actor.full_name,
      now,
      ` [Auto-computed via formula: ${calc.formula_expr}]`,
      calc.id
    )

    if (calc.sap_mic_code) {
      vars[calc.sap_mic_code] = computedVal
    }

    recordAudit({
      actor,
      action: 'TEST_CALCULATED_MIC_COMPUTED',
      entityType: 'SampleTest',
      entityId: String(calc.id),
      summary: `Auto-computed calculated MIC ${calc.sap_mic_code || calc.test_name} = ${computedVal} ${calc.unit || ''} (${passFail}) on ${sample.sample_code}.`,
      before: { result_numeric: calc.result_numeric, pass_fail: calc.pass_fail },
      after: {
        result_numeric: computedVal,
        pass_fail: passFail,
        formula_expr: calc.formula_expr,
        inputs: vars,
      },
      timestamp: now,
    })

    if (passFail === 'Fail') {
      const specText = `${calc.min_limit ?? '-∞'} to ${calc.max_limit ?? '+∞'} ${calc.unit || ''}`.trim()
      triggerAutoOosAndQuarantine({
        sampleId: sample.id,
        sampleCode: sample.sample_code,
        sampleStatus: sample.status,
        storageLocation: sample.storage_location,
        batchNumber: sample.batch_number,
        productName: sample.product_name,
        testId: calc.id,
        testName: calc.test_name,
        displayResult: `${computedVal} ${calc.unit || ''}`.trim(),
        specText,
        actor,
        now,
      })
    }

    computed.push(db.prepare('SELECT * FROM sample_tests WHERE id = ?').get(calc.id) as Record<string, unknown>)
  }

  return computed
}

// List QC tests
testsRouter.get('/api/tests', requireAuth, (req, res) => {
  try {
    const { status, pass_fail } = req.query as { status?: string; pass_fail?: string }
    const where: string[] = []
    const params: string[] = []
    if (status && status !== 'All') {
      where.push('t.status = ?')
      params.push(status)
    }
    if (pass_fail && pass_fail !== 'All') {
      where.push('t.pass_fail = ?')
      params.push(pass_fail)
    }
    const tests = db
      .prepare(`
        SELECT t.*, s.sample_code, s.product_name, s.batch_number, s.status as sample_status, s.priority
        FROM sample_tests t
        JOIN samples s ON s.id = t.sample_id
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY
          CASE t.pass_fail WHEN 'Fail' THEN 1 WHEN 'Pending' THEN 2 ELSE 3 END,
          t.id DESC
      `)
      .all(...params) as Array<Record<string, unknown>>

    const reagentLinks = db.prepare('SELECT * FROM sample_test_reagents ORDER BY id ASC').all() as Array<{
      sample_test_id: number
    }>
    const reagentsByTest = new Map<number, typeof reagentLinks>()
    for (const r of reagentLinks) {
      const arr = reagentsByTest.get(r.sample_test_id) || []
      arr.push(r)
      reagentsByTest.set(r.sample_test_id, arr)
    }

    res.json({
      tests: tests.map((t) => ({
        ...t,
        reagents_used: reagentsByTest.get(Number(t.id)) || [],
      })),
    })
  } catch (err) {
    handleError(res, err)
  }
})

// Assign a test to a sample
testsRouter.post(
  '/api/samples/:id/tests',
  requireAuth,
  requireRole('ADMIN', 'QA_MANAGER', 'QC_REVIEWER', 'ANALYST', 'MICROBIOLOGIST'),
  (req, res) => {
    try {
      const sampleId = Number(req.params.id)
      const sample = db.prepare('SELECT id, sample_code FROM samples WHERE id = ?').get(sampleId) as
        | { id: number; sample_code: string }
        | undefined
      if (!sample) {
        res.status(404).json({ error: 'Sample not found' })
        return
      }
      const body = z
        .object({
          spec_id: z.number().optional(),
          test_name: z.string().min(2),
          method_code: z.string().min(2),
          category: z.string().min(2),
          parameter_type: z.enum(['Numeric', 'Text']),
          min_limit: z.number().nullable().optional(),
          max_limit: z.number().nullable().optional(),
          unit: z.string().optional(),
          expected_text: z.string().nullable().optional(),
          instrument_id: z.number().nullable().optional(),
          sap_mic_code: z.string().nullable().optional(),
          catalog_codes_json: z.string().nullable().optional(),
          formula_expr: z.string().nullable().optional(),
          depends_on_mics_json: z.string().nullable().optional(),
          is_mandatory: z.boolean().default(true),
        })
        .parse(req.body)

      let instCode: string | null = null
      if (body.instrument_id) {
        const eq = db.prepare('SELECT asset_code FROM equipment WHERE id = ?').get(body.instrument_id) as
          | { asset_code: string }
          | undefined
        instCode = eq?.asset_code ?? null
      }

      const r = db
        .prepare(`
          INSERT INTO sample_tests (
            sample_id, spec_id, test_name, method_code, category, parameter_type,
            min_limit, max_limit, unit, expected_text, pass_fail, status,
            instrument_id, instrument_code, sap_mic_code, catalog_codes_json,
            formula_expr, depends_on_mics_json, is_mandatory
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', 'Assigned', ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          sampleId,
          body.spec_id ?? null,
          body.test_name,
          body.method_code,
          body.category,
          body.parameter_type,
          body.min_limit ?? null,
          body.max_limit ?? null,
          body.unit ?? '',
          body.expected_text ?? null,
          body.instrument_id ?? null,
          instCode,
          body.sap_mic_code ?? null,
          body.catalog_codes_json ?? null,
          body.formula_expr ?? null,
          body.depends_on_mics_json ?? null,
          body.is_mandatory ? 1 : 0
        )
      const test = db.prepare('SELECT * FROM sample_tests WHERE id = ?').get(Number(r.lastInsertRowid))
      recordAudit({
        actor: req.user!,
        action: 'TEST_ASSIGNED',
        entityType: 'SampleTest',
        entityId: String(r.lastInsertRowid),
        summary: `Assigned test "${body.test_name}" (${body.method_code}) to ${sample.sample_code}.`,
      })
      res.status(201).json({ test })
    } catch (err) {
      handleError(res, err)
    }
  }
)

// US-006 + US-007: Enter QC MIC Result with Instrument/Reagent Hard-Stops, Catalog Validation, Calculated MICs, Auto-OOS & Immutability
testsRouter.patch(
  '/api/tests/:id/result',
  requireAuth,
  requireRoleWithAudit(['ANALYST', 'MICROBIOLOGIST'], {
    auditAction: 'RBAC_ACCESS_DENIED',
    entityType: 'SampleTest',
    sodRule: 'SoD-05/SoD-06/SoD-07',
    errorMessage:
      'QC MIC test result entry is strictly restricted to ANALYST or MICROBIOLOGIST roles.',
  }),
  (req, res) => {
    try {
      const id = Number(req.params.id)
      const test = db
        .prepare(`
          SELECT t.*, s.sample_code, s.status as sample_status, s.storage_location, s.batch_number, s.product_name
          FROM sample_tests t
          JOIN samples s ON s.id = t.sample_id
          WHERE t.id = ?
        `)
        .get(id) as
        | {
            id: number
            sample_id: number
            sample_code: string
            sample_status: string
            storage_location: string
            batch_number: string
            product_name: string
            test_name: string
            sap_mic_code: string | null
            parameter_type: string
            min_limit: number | null
            max_limit: number | null
            expected_text: string | null
            catalog_codes_json: string | null
            formula_expr: string | null
            unit: string | null
            result_numeric: number | null
            result_text: string | null
            pass_fail: string
            status: string
            instrument_id: number | null
          }
        | undefined

      if (!test) {
        res.status(404).json({ error: 'Test record not found' })
        return
      }
      if (test.sample_status === 'Released') {
        res.status(400).json({ error: 'Cannot modify results on a released batch.' })
        return
      }
      if (test.status === 'Verified' || test.status === 'Force-Completed') {
        res.status(400).json({ error: `Cannot modify a ${test.status} test result.` })
        return
      }

      // US-007 Hard-Stop: Original OOS result immutability (anti-overwriting)
      if (test.pass_fail === 'Fail') {
        recordAudit({
          actor: req.user!,
          action: 'OOS_RESULT_OVERWRITE_BLOCKED',
          entityType: 'SampleTest',
          entityId: String(id),
          summary: `Blocked attempt by ${req.user!.full_name} to overwrite immutable OOS result on ${test.test_name} (${test.sample_code}).`,
          before: { result_numeric: test.result_numeric, result_text: test.result_text, pass_fail: 'Fail' },
          reason: 'FDA OOS Guidance & ALCOA+: OOS test results are permanently locked.',
        })
        res.status(400).json({
          error: 'OOS test results are immutable; follow Phase I/II OOS investigation and QA-authorized retest workflow.',
          code: 'OOS_RESULT_OVERWRITE_BLOCKED',
        })
        return
      }

      // US-006 Hard-Stop: Calculated MIC cannot be manually overridden
      if (test.formula_expr && test.formula_expr.trim().length > 0) {
        recordAudit({
          actor: req.user!,
          action: 'TEST_BLOCKED_MANUAL_CALC_OVERRIDE',
          entityType: 'SampleTest',
          entityId: String(id),
          summary: `Blocked manual result entry on calculated MIC ${test.sap_mic_code || test.test_name} (${test.sample_code}).`,
          reason: `Formula-driven MIC (${test.formula_expr}) is system-derived only.`,
        })
        res.status(400).json({
          error: `Calculated MIC "${test.test_name}" (${test.formula_expr}) is system-derived only and cannot be manually typed.`,
          code: 'TEST_BLOCKED_MANUAL_CALC_OVERRIDE',
        })
        return
      }

      const body = z
        .object({
          result_numeric: z.number().nullable().optional(),
          result_text: z.string().nullable().optional(),
          instrument_id: z.number().nullable().optional(),
          reagents_used: z
            .array(
              z.object({
                reagent_id: z.number().int().positive(),
                quantity_used: z.number().positive(),
              })
            )
            .optional(),
          reagent_id: z.number().int().positive().nullable().optional(),
          reagent_qty_used: z.number().positive().optional(),
          notes: z.string().optional(),
          reason: z.string().optional(),
        })
        .parse(req.body)

      // US-006 Edge Case 6: Mandatory reason-for-change on re-entry/modification
      const isEdit = test.result_numeric !== null || test.result_text !== null
      if (isEdit && (!body.reason || body.reason.trim().length < 5)) {
        res.status(400).json({
          error:
            '21 CFR Part 11 Hard-Stop: Modifying a previously submitted result requires a reason-for-change (at least 5 characters).',
          code: 'REASON_FOR_CHANGE_REQUIRED',
        })
        return
      }

      // Evaluate result & qualitative catalog codes
      let passFail: 'Pass' | 'Fail' = 'Pass'
      if (test.parameter_type === 'Numeric') {
        if (
          body.result_numeric === undefined ||
          body.result_numeric === null ||
          Number.isNaN(body.result_numeric)
        ) {
          res.status(400).json({ error: 'Numeric result is required for this test.' })
          return
        }
        const belowMin = test.min_limit !== null && body.result_numeric < test.min_limit
        const aboveMax = test.max_limit !== null && body.result_numeric > test.max_limit
        passFail = belowMin || aboveMax ? 'Fail' : 'Pass'
      } else {
        if (!body.result_text || !body.result_text.trim()) {
          res.status(400).json({ error: 'Text observation is required for this test.' })
          return
        }
        const submittedText = body.result_text.trim()
        if (test.catalog_codes_json) {
          let allowedCodes: string[] = []
          try {
            const parsed = JSON.parse(test.catalog_codes_json)
            if (Array.isArray(parsed)) allowedCodes = parsed.map(String)
          } catch {
            allowedCodes = []
          }
          if (
            allowedCodes.length > 0 &&
            !allowedCodes.some((c) => c.toLowerCase() === submittedText.toLowerCase())
          ) {
            res.status(400).json({
              error: `Invalid SAP QM qualitative catalog code "${submittedText}". Allowed values: ${allowedCodes.join(', ')}.`,
              code: 'TEST_INVALID_CATALOG_CODE',
            })
            return
          }
        }
        if (test.expected_text) {
          const expected = test.expected_text.trim().toLowerCase()
          const actual = submittedText.toLowerCase()
          const explicitFail =
            actual === 'nconf' ||
            actual.includes('non-conforming') ||
            actual.includes('does not match') ||
            actual.includes('growth observed') ||
            actual === 'fail'
          passFail =
            !explicitFail &&
            (actual === expected ||
              actual === 'conf' ||
              actual.includes('conforms') ||
              actual.includes('matches'))
              ? 'Pass'
              : 'Fail'
        }
      }

      const today = todayIsoDate()
      const warnings: string[] = []

      // US-006 Hard-Stop 1 & 2: Instrument Compliance Check
      let instCode: string | null = null
      const effectiveInstrumentId =
        body.instrument_id !== undefined ? body.instrument_id : test.instrument_id
      if (effectiveInstrumentId) {
        const eq = db
          .prepare(
            'SELECT id, asset_code, name, status, next_calibration_due, next_pm_due FROM equipment WHERE id = ?'
          )
          .get(effectiveInstrumentId) as
          | {
              id: number
              asset_code: string
              name: string
              status: string
              next_calibration_due: string
              next_pm_due: string
            }
          | undefined

        if (!eq) {
          res.status(404).json({ error: `Instrument ID ${effectiveInstrumentId} not found.` })
          return
        }
        if (eq.status === 'Out of Service' || eq.status === 'In Maintenance') {
          recordAudit({
            actor: req.user!,
            action: 'TEST_BLOCKED_MAINTENANCE_DUE',
            entityType: 'SampleTest',
            entityId: String(id),
            summary: `Blocked result entry on ${test.sample_code}: instrument ${eq.asset_code} is ${eq.status}.`,
            reason: `21 CFR §211.160(b)(4) lockout (${eq.status})`,
          })
          res.status(400).json({
            error: `Instrument ${eq.asset_code} (${eq.name}) is ${eq.status} and locked from GMP testing.`,
            code: 'TEST_BLOCKED_MAINTENANCE_DUE',
          })
          return
        }
        if (eq.next_calibration_due < today) {
          recordAudit({
            actor: req.user!,
            action: 'TEST_BLOCKED_CALIBRATION_OVERDUE',
            entityType: 'SampleTest',
            entityId: String(id),
            summary: `Blocked result entry on ${test.sample_code}: instrument ${eq.asset_code} calibration overdue since ${eq.next_calibration_due}.`,
            reason: '21 CFR §211.160(b)(4) overdue calibration lockout',
          })
          res.status(400).json({
            error: `Instrument ${eq.asset_code} calibration is OVERDUE (due ${eq.next_calibration_due}) and blocked from GMP testing.`,
            code: 'TEST_BLOCKED_CALIBRATION_OVERDUE',
          })
          return
        }
        if (eq.next_pm_due < today) {
          recordAudit({
            actor: req.user!,
            action: 'TEST_BLOCKED_MAINTENANCE_DUE',
            entityType: 'SampleTest',
            entityId: String(id),
            summary: `Blocked result entry on ${test.sample_code}: instrument ${eq.asset_code} preventive maintenance overdue since ${eq.next_pm_due}.`,
            reason: 'Overdue PM lockout',
          })
          res.status(400).json({
            error: `Instrument ${eq.asset_code} preventive maintenance is OVERDUE (due ${eq.next_pm_due}) and blocked from GMP testing.`,
            code: 'TEST_BLOCKED_MAINTENANCE_DUE',
          })
          return
        }
        if (eq.status === 'Due Calibration') {
          warnings.push(
            `Instrument ${eq.asset_code} is within its 14-day calibration warning window (due ${eq.next_calibration_due}).`
          )
        }
        instCode = eq.asset_code
      }

      // Normalize reagents_used list
      const requestedReagents: Array<{ reagent_id: number; quantity_used: number }> = []
      if (body.reagents_used && body.reagents_used.length > 0) {
        requestedReagents.push(...body.reagents_used)
      } else if (body.reagent_id && body.reagent_qty_used) {
        requestedReagents.push({
          reagent_id: body.reagent_id,
          quantity_used: body.reagent_qty_used,
        })
      }

      // US-006 Hard-Stop 3: Validate ALL reagents BEFORE mutating anything
      const validatedReagents: Array<{
        id: number
        item_code: string
        name: string
        lot_number: string
        quantity: number
        min_threshold: number
        unit: string
        expiry_date: string
        status: string
        quantity_used: number
      }> = []

      for (const reqRgt of requestedReagents) {
        const rgt = db.prepare('SELECT * FROM reagents WHERE id = ?').get(reqRgt.reagent_id) as
          | {
              id: number
              item_code: string
              name: string
              lot_number: string
              quantity: number
              min_threshold: number
              unit: string
              expiry_date: string
              status: string
            }
          | undefined

        if (!rgt) {
          res.status(404).json({ error: `Reagent ID ${reqRgt.reagent_id} not found.` })
          return
        }
        if (rgt.status === 'Expired' || rgt.status === 'Quarantined' || rgt.expiry_date < today) {
          recordAudit({
            actor: req.user!,
            action: 'TEST_BLOCKED_REAGENT_INVALID',
            entityType: 'SampleTest',
            entityId: String(id),
            summary: `Blocked result entry on ${test.sample_code}: reagent ${rgt.item_code} (${rgt.name}) is ${rgt.status === 'Quarantined' ? 'Quarantined' : 'Expired'} (expiry ${rgt.expiry_date}).`,
            reason: '21 CFR §211.194 reagent/reference standard validity lockout',
          })
          res.status(400).json({
            error: `Reagent/Standard ${rgt.item_code} (${rgt.name}) is ${rgt.status === 'Quarantined' ? 'Quarantined' : 'Expired'} (expiry ${rgt.expiry_date}) and cannot be used for GMP testing.`,
            code: 'TEST_BLOCKED_REAGENT_INVALID',
          })
          return
        }
        if (reqRgt.quantity_used > rgt.quantity + 1e-9) {
          recordAudit({
            actor: req.user!,
            action: 'TEST_BLOCKED_REAGENT_INVALID',
            entityType: 'SampleTest',
            entityId: String(id),
            summary: `Blocked result entry on ${test.sample_code}: insufficient balance on ${rgt.item_code} (requested ${reqRgt.quantity_used}, available ${rgt.quantity} ${rgt.unit}).`,
            reason: 'Insufficient reagent balance',
          })
          res.status(400).json({
            error: `Insufficient inventory for reagent ${rgt.item_code}: requested ${reqRgt.quantity_used} ${rgt.unit}, available ${rgt.quantity} ${rgt.unit}.`,
            code: 'TEST_BLOCKED_REAGENT_INVALID',
          })
          return
        }
        validatedReagents.push({ ...rgt, quantity_used: reqRgt.quantity_used })
      }

      const now = new Date().toISOString()
      const txResult = runInTransaction(() => {
        // Atomic reagent consumption
        for (const rgt of validatedReagents) {
          const newQty = +(rgt.quantity - rgt.quantity_used).toFixed(4)
          const newStatus = computeReagentStatus(newQty, rgt.min_threshold, rgt.expiry_date)
          db.prepare('UPDATE reagents SET quantity = ?, status = ?, updated_at = ? WHERE id = ?').run(
            newQty,
            newStatus,
            now,
            rgt.id
          )
          db.prepare(`
            INSERT INTO reagent_logs (
              reagent_id, action, delta, balance_after, reference_code, notes, user_id, user_name, timestamp
            ) VALUES (?, 'Consumed', ?, ?, ?, ?, ?, ?, ?)
          `).run(
            rgt.id,
            -rgt.quantity_used,
            newQty,
            test.sample_code,
            `Consumed for ${test.test_name} (Test #${id}) on ${test.sample_code}.`,
            req.user!.id,
            req.user!.full_name,
            now
          )
          db.prepare(`
            INSERT INTO sample_test_reagents (
              sample_test_id, reagent_id, item_code, lot_number, quantity_used, unit, recorded_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
          `).run(id, rgt.id, rgt.item_code, rgt.lot_number, rgt.quantity_used, rgt.unit, now)
        }

        const primaryReagent = validatedReagents[0]

        db.prepare(`
          UPDATE sample_tests
          SET result_numeric = ?, result_text = ?, pass_fail = ?, status = 'Submitted',
              instrument_id = COALESCE(?, instrument_id),
              instrument_code = COALESCE(?, instrument_code),
              reagent_id = COALESCE(?, reagent_id),
              reagent_code = COALESCE(?, reagent_code),
              reagent_qty_used = COALESCE(?, reagent_qty_used),
              analyst_id = ?, analyst_name = ?, tested_at = ?, notes = COALESCE(?, notes)
          WHERE id = ?
        `).run(
          test.parameter_type === 'Numeric' ? body.result_numeric! : null,
          test.parameter_type === 'Text' ? body.result_text!.trim() : null,
          passFail,
          effectiveInstrumentId ?? null,
          instCode,
          primaryReagent?.id ?? null,
          primaryReagent?.item_code ?? null,
          primaryReagent?.quantity_used ?? null,
          req.user!.id,
          req.user!.full_name,
          now,
          body.notes ?? null,
          id
        )

        if (test.sample_status === 'Registered' || test.sample_status === 'Received') {
          db.prepare("UPDATE samples SET status = 'In Testing', updated_at = ? WHERE id = ?").run(
            now,
            test.sample_id
          )
        }

        const displayResult =
          test.parameter_type === 'Numeric'
            ? `${body.result_numeric} ${test.unit || ''}`.trim()
            : body.result_text!.trim()

        recordAudit({
          actor: req.user!,
          action: passFail === 'Fail' ? 'TEST_OOS_RECORDED' : 'TEST_RESULT_RECORDED',
          entityType: 'SampleTest',
          entityId: String(id),
          summary: `Recorded ${test.test_name} = ${displayResult} (${passFail}) on ${test.sample_code}.`,
          before: {
            result_numeric: test.result_numeric,
            result_text: test.result_text,
            pass_fail: test.pass_fail,
          },
          after: {
            result_numeric: test.parameter_type === 'Numeric' ? body.result_numeric : null,
            result_text: test.parameter_type === 'Text' ? body.result_text!.trim() : null,
            pass_fail: passFail,
            instrument_code: instCode,
            reagents_used: validatedReagents.map((r) => ({
              item_code: r.item_code,
              quantity_used: r.quantity_used,
            })),
          },
          reason: body.reason ?? null,
          timestamp: now,
        })

        // US-007: Auto-open Phase I OOS & auto-quarantine sample on Fail
        let autoOos: Record<string, unknown> | null = null
        if (passFail === 'Fail') {
          const specText =
            test.parameter_type === 'Numeric'
              ? `${test.min_limit ?? '-∞'}–${test.max_limit ?? '+∞'} ${test.unit || ''}`.trim()
              : test.expected_text || 'Conforms'
          const oosRes = triggerAutoOosAndQuarantine({
            sampleId: test.sample_id,
            sampleCode: test.sample_code,
            sampleStatus: test.sample_status,
            storageLocation: test.storage_location,
            batchNumber: test.batch_number,
            productName: test.product_name,
            testId: id,
            testName: test.test_name,
            displayResult,
            specText,
            actor: req.user!,
            now,
          })
          autoOos = oosRes?.investigation ?? null
        }

        // US-006: Auto-evaluate any dependent calculated MICs on this sample
        const calculatedMics = recalculateDependentMics(test.sample_id, req.user!, now)

        return {
          test: db.prepare('SELECT * FROM sample_tests WHERE id = ?').get(id),
          reagents_used: db
            .prepare('SELECT * FROM sample_test_reagents WHERE sample_test_id = ? ORDER BY id ASC')
            .all(id),
          calculated_mics: calculatedMics,
          auto_oos: autoOos,
        }
      })

      res.json({ ...txResult, warnings })
    } catch (err) {
      handleError(res, err)
    }
  }
)

// US-006: Explicit Calculated MIC Recalculation trigger
testsRouter.post(
  '/api/samples/:id/recalculate-mics',
  requireAuth,
  requireRole('ANALYST', 'MICROBIOLOGIST', 'QC_REVIEWER', 'QA_MANAGER'),
  (req, res) => {
    try {
      const sampleId = Number(req.params.id)
      const sample = db.prepare('SELECT id FROM samples WHERE id = ?').get(sampleId)
      if (!sample) {
        res.status(404).json({ error: 'Sample not found' })
        return
      }
      const now = new Date().toISOString()
      const recalculated = runInTransaction(() =>
        recalculateDependentMics(sampleId, req.user!, now)
      )
      res.json({ recalculated })
    } catch (err) {
      handleError(res, err)
    }
  }
)

// US-006: 4-Eyes Peer Verification (QC_REVIEWER or QA_MANAGER ONLY, strict SoD-01)
testsRouter.post(
  '/api/tests/:id/verify',
  requireAuth,
  requireRoleWithAudit(['QC_REVIEWER', 'QA_MANAGER'], {
    auditAction: 'RBAC_ACCESS_DENIED',
    entityType: 'SampleTest',
    sodRule: 'SoD-01/SoD-05/SoD-06/SoD-07',
    errorMessage: '4-Eyes QC test verification is restricted to QC_REVIEWER or QA_MANAGER.',
  }),
  (req, res) => {
    try {
      const id = Number(req.params.id)
      const test = db
        .prepare(`
          SELECT t.*, s.sample_code, s.status as sample_status
          FROM sample_tests t
          JOIN samples s ON s.id = t.sample_id
          WHERE t.id = ?
        `)
        .get(id) as
        | {
            id: number
            sample_id: number
            sample_code: string
            sample_status: string
            test_name: string
            status: string
            pass_fail: string
            analyst_id: number | null
          }
        | undefined

      if (!test) {
        res.status(404).json({ error: 'Test record not found' })
        return
      }

      // SoD-01: Verifier MUST NOT be the same user who authored the result
      const sod = enforceSoD01SelfVerify(req.user!, test.analyst_id, test.id, test.sample_code)
      if (!sod.allowed) {
        res.status(sod.status).json({ error: sod.error, code: sod.code })
        return
      }

      if (test.status !== 'Submitted') {
        res.status(400).json({ error: 'Only Submitted results can be verified.' })
        return
      }

      const now = new Date().toISOString()
      runInTransaction(() => {
        db.prepare(
          "UPDATE sample_tests SET status = 'Verified', verified_by = ?, verified_at = ? WHERE id = ?"
        ).run(req.user!.full_name, now, id)

        const remaining = db
          .prepare(
            "SELECT COUNT(*) as c FROM sample_tests WHERE sample_id = ? AND is_invalidated = 0 AND status NOT IN ('Verified', 'Force-Completed')"
          )
          .get(test.sample_id) as { c: number }
        const anyFail = db
          .prepare(
            "SELECT COUNT(*) as c FROM sample_tests WHERE sample_id = ? AND is_invalidated = 0 AND pass_fail = 'Fail'"
          )
          .get(test.sample_id) as { c: number }

        if (
          remaining.c === 0 &&
          anyFail.c === 0 &&
          !['Released', 'Quarantined', 'Rejected'].includes(test.sample_status)
        ) {
          db.prepare("UPDATE samples SET status = 'Pending QA', updated_at = ? WHERE id = ?").run(
            now,
            test.sample_id
          )
        }

        recordAudit({
          actor: req.user!,
          action: 'TEST_VERIFIED',
          entityType: 'SampleTest',
          entityId: String(id),
          summary: `Independently verified ${test.test_name} (${test.pass_fail}) for ${test.sample_code} (4-eyes SoD-01 passed).`,
          timestamp: now,
        })
      })

      const updated = db.prepare('SELECT * FROM sample_tests WHERE id = ?').get(id)
      res.json({ test: updated })
    } catch (err) {
      handleError(res, err)
    }
  }
)
