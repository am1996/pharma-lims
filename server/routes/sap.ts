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
import { addDaysIso, handleError, nextSequenceCode } from '../utils.js'

export const sapRouter = Router()

const ORIGIN_TO_SAMPLE_TYPE: Record<string, 'Raw Material' | 'In-Process' | 'Finished Product'> = {
  '01': 'Raw Material',
  '03': 'In-Process',
  '04': 'Finished Product',
  '08': 'Finished Product',
  '09': 'Finished Product',
  '89': 'Finished Product',
}

// List all SAP Inspection Lots
sapRouter.get('/api/sap-lots', requireAuth, (req, res) => {
  try {
    const { origin, sap_status, q } = req.query as {
      origin?: string
      sap_status?: string
      q?: string
    }
    const where: string[] = []
    const params: string[] = []
    if (origin && origin !== 'All') {
      where.push('l.origin = ?')
      params.push(origin)
    }
    if (sap_status && sap_status !== 'All') {
      where.push('l.sap_status = ?')
      params.push(sap_status)
    }
    if (q && q.trim()) {
      where.push('(l.inspection_lot_number LIKE ? OR l.product_name LIKE ? OR l.batch_number LIKE ? OR l.process_order LIKE ? OR l.purchase_order LIKE ?)')
      const like = `%${q.trim()}%`
      params.push(like, like, like, like, like)
    }

    const lots = db
      .prepare(`
        SELECT l.*,
          s.sample_code, s.status as sample_status, s.qc_review_status, s.coa_number, s.coa_status,
          (SELECT COUNT(*) FROM sap_lot_movements m WHERE m.lot_id = l.id) as movement_count,
          (SELECT COUNT(*) FROM sap_outbound_queue o WHERE o.lot_id = l.id) as outbound_count,
          (SELECT COUNT(*) FROM sample_tests t WHERE t.sample_id = l.sample_id AND t.is_invalidated = 0) as test_total,
          (SELECT COUNT(*) FROM sample_tests t WHERE t.sample_id = l.sample_id AND t.status IN ('Verified', 'Force-Completed') AND t.is_invalidated = 0) as test_verified
        FROM sap_inspection_lots l
        LEFT JOIN samples s ON s.id = l.sample_id
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY l.id DESC
      `)
      .all(...params)

    res.json({ lots })
  } catch (err) {
    handleError(res, err)
  }
})

// Outbound SAP QM queue ledger
sapRouter.get('/api/sap-outbound-queue', requireAuth, (_req, res) => {
  try {
    const queue = db
      .prepare(`
        SELECT q.*, l.inspection_lot_number, l.batch_number, l.product_name
        FROM sap_outbound_queue q
        JOIN sap_inspection_lots l ON l.id = q.lot_id
        ORDER BY q.id DESC
        LIMIT 100
      `)
      .all()
    res.json({ queue })
  } catch (err) {
    handleError(res, err)
  }
})

// Detailed view of a single SAP Inspection Lot
sapRouter.get('/api/sap-lots/:id', requireAuth, (req, res) => {
  try {
    const id = Number(req.params.id)
    const lot = db.prepare('SELECT * FROM sap_inspection_lots WHERE id = ?').get(id) as
      | { id: number; sample_id: number | null }
      | undefined
    if (!lot) {
      res.status(404).json({ error: 'SAP inspection lot not found' })
      return
    }
    const sample = lot.sample_id
      ? db.prepare('SELECT * FROM samples WHERE id = ?').get(lot.sample_id)
      : null
    const tests = lot.sample_id
      ? db.prepare('SELECT * FROM sample_tests WHERE sample_id = ? ORDER BY id ASC').all(lot.sample_id)
      : []
    const movements = db
      .prepare('SELECT * FROM sap_lot_movements WHERE lot_id = ? ORDER BY id ASC')
      .all(id)
    const outbound_queue = db
      .prepare('SELECT * FROM sap_outbound_queue WHERE lot_id = ? ORDER BY id DESC')
      .all(id)
    const consumptions = db
      .prepare('SELECT * FROM sap_stock_consumptions WHERE lot_id = ? ORDER BY id DESC')
      .all(id)

    res.json({ lot, sample, tests, movements, outbound_queue, consumptions })
  } catch (err) {
    handleError(res, err)
  }
})

// US-001: Auto-ingest SAP QALITY02 Inspection Lot (idempotent)
sapRouter.post(
  '/api/integrations/sap/inspection-lots',
  requireAuth,
  requireRole('ADMIN', 'ANALYST', 'QC_REVIEWER', 'QA_MANAGER'),
  (req, res) => {
    try {
      const body = z
        .object({
          inspection_lot_number: z.string().min(4),
          origin: z.enum(['01', '03', '04', '08', '09', '89']),
          sap_plant: z.string().min(2).default('1000'),
          material_code: z.string().min(2).default('MAT-STD-001'),
          product_name: z.string().min(2),
          batch_number: z.string().min(2),
          parent_batch_number: z.string().nullable().optional(),
          process_order: z.string().nullable().optional(),
          purchase_order: z.string().nullable().optional(),
          movement_type: z.enum(['101', '102', '122', '322', 'NONE']).default('101'),
          lot_quantity: z.number().positive(),
          unit: z.string().min(1),
          accumulation_mode: z.enum(['SINGLE_LOT', 'SPLIT_LOT']).default('SINGLE_LOT'),
          dmr_stage: z.enum(['NORMAL', 'TIGHTENED', 'REDUCED', 'SKIP']).default('NORMAL'),
          sampling_procedure: z.string().min(2).default('SP-STD-100'),
          mfg_date: z.string().min(8),
          shelf_life_expiry_date: z.string().min(8),
          reinspection_date: z.string().nullable().optional(),
          retest_interval_days: z.number().int().positive().default(365),
          idoc_number: z.string().min(3),
          material_document: z.string().optional(),
          is_sterile: z.boolean().default(false),
          sample_quantity: z.number().positive().optional(),
          storage_condition: z.string().optional(),
          storage_location: z.string().optional(),
        })
        .parse(req.body)

      // 1. Idempotency check on idoc_number
      const existingByIdoc = db
        .prepare('SELECT * FROM sap_inspection_lots WHERE idoc_number = ?')
        .get(body.idoc_number) as { id: number; inspection_lot_number: string; sample_id: number | null } | undefined
      if (existingByIdoc) {
        recordAudit({
          actor: req.user!,
          action: 'SAP_IDOC_DUPLICATE_IGNORED',
          entityType: 'SapInspectionLot',
          entityId: existingByIdoc.inspection_lot_number,
          summary: `Idempotent replay ignored for duplicate IDoc ${body.idoc_number} on lot ${existingByIdoc.inspection_lot_number}.`,
          after: { idoc_number: body.idoc_number, lot_id: existingByIdoc.id, sample_id: existingByIdoc.sample_id },
        })
        const existingSample = existingByIdoc.sample_id
          ? db.prepare('SELECT * FROM samples WHERE id = ?').get(existingByIdoc.sample_id)
          : null
        const existingTests = existingByIdoc.sample_id
          ? db.prepare('SELECT * FROM sample_tests WHERE sample_id = ? ORDER BY id ASC').all(existingByIdoc.sample_id)
          : []
        res.status(200).json({
          idempotent: true,
          lot: existingByIdoc,
          sample: existingSample,
          tests: existingTests,
        })
        return
      }

      // Check duplicate inspection_lot_number with a different IDoc
      const existingLotNum = db
        .prepare('SELECT id FROM sap_inspection_lots WHERE inspection_lot_number = ?')
        .get(body.inspection_lot_number)
      if (existingLotNum) {
        res.status(409).json({
          error: `SAP Inspection Lot ${body.inspection_lot_number} already exists. Use /movements for partial GR accumulation.`,
        })
        return
      }

      // 2. Origin reference enforcement
      if (body.origin === '01' && (!body.purchase_order || !body.purchase_order.trim())) {
        res.status(400).json({
          error: 'SAP Origin 01 (Goods Receipt for PO) requires a valid purchase_order reference.',
        })
        return
      }
      if (
        (body.origin === '03' || body.origin === '04') &&
        (!body.process_order || !body.process_order.trim())
      ) {
        res.status(400).json({
          error: `SAP Origin ${body.origin} requires a valid process_order reference.`,
        })
        return
      }

      // 3. Shelf-life strictly > mfg_date
      if (body.shelf_life_expiry_date <= body.mfg_date) {
        res.status(400).json({
          error: 'shelf_life_expiry_date must be strictly later than mfg_date.',
        })
        return
      }

      // 4. Sterile Skip-Lot Hard-Stop
      const isSterile =
        body.is_sterile ||
        /sterile|aseptic|rabs|injection/i.test(body.product_name)
      if (body.dmr_stage === 'SKIP' && isSterile) {
        recordAudit({
          actor: req.user!,
          action: 'SAP_DMR_SKIP_BLOCKED',
          entityType: 'SapInspectionLot',
          entityId: body.inspection_lot_number,
          summary: `Blocked DMR SKIP-lot attempt on sterile/RABS lot ${body.inspection_lot_number} (${body.product_name}).`,
          reason: 'Sterile / aseptic RABS materials are ineligible for SAP QM skip-lot.',
        })
        res.status(400).json({
          error: 'GMP Hard-Stop: Sterile / RABS batches are ineligible for DMR SKIP-lot stage.',
          code: 'SAP_DMR_SKIP_BLOCKED',
        })
        return
      }

      // 5. Split Batch Derivation check
      let effectiveMfgDate = body.mfg_date
      let parentLot:
        | { batch_number: string; mfg_date: string; shelf_life_expiry_date: string }
        | undefined
      if (body.parent_batch_number && body.parent_batch_number.trim()) {
        parentLot = db
          .prepare(
            'SELECT batch_number, mfg_date, shelf_life_expiry_date FROM sap_inspection_lots WHERE batch_number = ? ORDER BY shelf_life_expiry_date ASC LIMIT 1'
          )
          .get(body.parent_batch_number.trim()) as
          | { batch_number: string; mfg_date: string; shelf_life_expiry_date: string }
          | undefined

        if (parentLot) {
          if (body.shelf_life_expiry_date > parentLot.shelf_life_expiry_date) {
            res.status(400).json({
              error: `Split batch derivation violation: child shelf_life_expiry_date (${body.shelf_life_expiry_date}) cannot exceed parent batch ${parentLot.batch_number} expiry (${parentLot.shelf_life_expiry_date}).`,
              code: 'SAP_SPLIT_EXPIRY_VIOLATION',
            })
            return
          }
          effectiveMfgDate = parentLot.mfg_date
        }
      }

      // 6. Auto-compute reinspection_date on Origin 01 or 09 if omitted
      let reinspectionDate = body.reinspection_date ?? null
      if (!reinspectionDate && (body.origin === '01' || body.origin === '09')) {
        const computedRetest = addDaysIso(effectiveMfgDate, body.retest_interval_days)
        reinspectionDate =
          computedRetest < body.shelf_life_expiry_date
            ? computedRetest
            : body.shelf_life_expiry_date
      }

      const now = new Date().toISOString()
      const dueDate = addDaysIso(now.slice(0, 10), 10)
      const sampleType = ORIGIN_TO_SAMPLE_TYPE[body.origin] || 'Finished Product'
      const sampleQty = body.sample_quantity ?? Math.min(body.lot_quantity, 100)

      const result = runInTransaction(() => {
        const sampleCode = nextSequenceCode('samples', 'sample_code', 'SMP')
        const sampleStatus = body.dmr_stage === 'SKIP' ? 'Pending QA' : 'Received'
        const storageCond = body.storage_condition || (isSterile ? '2–8°C' : '15–25°C')
        const storageLoc = body.storage_location || 'Sample Reception Airlock'
        const supplierOrLine = body.purchase_order
          ? `SAP PO ${body.purchase_order} (Plant ${body.sap_plant})`
          : body.process_order
            ? `SAP Process Order ${body.process_order} (Plant ${body.sap_plant})`
            : `SAP Plant ${body.sap_plant} (Origin ${body.origin})`

        const sInsert = db
          .prepare(`
            INSERT INTO samples (
              sample_code, product_name, batch_number, sample_type, lot_size,
              quantity_received, unit, supplier_or_line, storage_condition, storage_location,
              priority, status, received_at, due_date, notes, created_by, updated_at,
              remaining_quantity, sample_role, is_sterile
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Primary', ?)
          `)
          .run(
            sampleCode,
            body.product_name,
            body.batch_number,
            sampleType,
            `${body.lot_quantity} ${body.unit}`,
            sampleQty,
            body.unit,
            supplierOrLine,
            storageCond,
            storageLoc,
            isSterile ? 'Critical' : 'Routine',
            sampleStatus,
            now,
            dueDate,
            `Auto-created from SAP Inspection Lot ${body.inspection_lot_number} (Origin ${body.origin}, DMR ${body.dmr_stage}).`,
            req.user!.full_name,
            now,
            sampleQty,
            isSterile ? 1 : 0
          )
        const sampleId = Number(sInsert.lastInsertRowid)

        db.prepare(`
          INSERT INTO custody_events (
            sample_id, event_type, from_location, to_location, handled_by_id,
            handled_by_name, condition_notes, timestamp, seal_intact
          ) VALUES (?, 'Received', ?, ?, ?, ?, ?, ?, 1)
        `).run(
          sampleId,
          supplierOrLine,
          storageLoc,
          req.user!.id,
          req.user!.full_name,
          `SAP QALITY02 ingestion (${body.idoc_number}); lot ${body.inspection_lot_number}.`,
          now
        )

        // Auto-assign MICs unless DMR SKIP
        if (body.dmr_stage !== 'SKIP') {
          const specs = db
            .prepare('SELECT * FROM test_specifications WHERE active = 1 AND product_name = ? ORDER BY id ASC')
            .all(body.product_name) as Array<{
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
        }

        const initialAccum = body.movement_type === '101' ? body.lot_quantity : 0
        const lInsert = db
          .prepare(`
            INSERT INTO sap_inspection_lots (
              inspection_lot_number, origin, sap_plant, material_code, product_name,
              batch_number, parent_batch_number, process_order, purchase_order,
              movement_type, lot_quantity, accumulated_gr_quantity, unit, accumulation_mode,
              dmr_stage, sampling_procedure, mfg_date, shelf_life_expiry_date, reinspection_date,
              sap_status, idoc_number, sample_id, is_sterile, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'REL', ?, ?, ?, ?, ?)
          `)
          .run(
            body.inspection_lot_number,
            body.origin,
            body.sap_plant,
            body.material_code,
            body.product_name,
            body.batch_number,
            body.parent_batch_number ?? null,
            body.process_order ?? null,
            body.purchase_order ?? null,
            body.movement_type,
            body.lot_quantity,
            initialAccum,
            body.unit,
            body.accumulation_mode,
            body.dmr_stage,
            body.sampling_procedure,
            effectiveMfgDate,
            body.shelf_life_expiry_date,
            reinspectionDate,
            body.idoc_number,
            sampleId,
            isSterile ? 1 : 0,
            now,
            now
          )
        const lotId = Number(lInsert.lastInsertRowid)

        if (body.movement_type === '101') {
          const matDoc = body.material_document || `MD-${body.inspection_lot_number}-01`
          db.prepare(`
            INSERT INTO sap_lot_movements (
              lot_id, material_document, movement_type, quantity, unit, posted_at, idoc_number, notes
            ) VALUES (?, ?, '101', ?, ?, ?, ?, ?)
          `).run(
            lotId,
            matDoc,
            body.lot_quantity,
            body.unit,
            now,
            body.idoc_number,
            `Initial Goods Receipt (101) for lot ${body.inspection_lot_number}`
          )
        }

        recordAudit({
          actor: req.user!,
          action: 'SAP_LOT_INGESTED',
          entityType: 'SapInspectionLot',
          entityId: body.inspection_lot_number,
          summary: `Ingested SAP Origin ${body.origin} Inspection Lot ${body.inspection_lot_number} (${body.product_name}, Batch ${body.batch_number}) and generated sample ${sampleCode}.`,
          after: {
            inspection_lot_number: body.inspection_lot_number,
            origin: body.origin,
            sample_code: sampleCode,
            dmr_stage: body.dmr_stage,
            sap_status: 'REL',
            accumulated_gr_quantity: initialAccum,
          },
          timestamp: now,
        })

        if (body.accumulation_mode === 'SPLIT_LOT' && body.parent_batch_number) {
          recordAudit({
            actor: req.user!,
            action: 'SAP_SPLIT_BATCH_DERIVED',
            entityType: 'SapInspectionLot',
            entityId: body.inspection_lot_number,
            summary: `Derived split batch ${body.batch_number} from parent batch ${body.parent_batch_number} (expiry ${body.shelf_life_expiry_date}).`,
            after: {
              parent_batch_number: body.parent_batch_number,
              batch_number: body.batch_number,
              mfg_date: effectiveMfgDate,
              shelf_life_expiry_date: body.shelf_life_expiry_date,
            },
            timestamp: now,
          })
        }

        return {
          lot: db.prepare('SELECT * FROM sap_inspection_lots WHERE id = ?').get(lotId),
          sample: db.prepare('SELECT * FROM samples WHERE id = ?').get(sampleId),
          tests: db.prepare('SELECT * FROM sample_tests WHERE sample_id = ? ORDER BY id ASC').all(sampleId),
        }
      })

      res.status(201).json({ idempotent: false, ...result })
    } catch (err) {
      handleError(res, err)
    }
  }
)

// US-001: Partial Goods Receipt (101) Accumulation
sapRouter.post(
  '/api/integrations/sap/inspection-lots/:lotNumber/movements',
  requireAuth,
  requireRole('ADMIN', 'ANALYST', 'QC_REVIEWER', 'QA_MANAGER'),
  (req, res) => {
    try {
      const lotNumber = req.params.lotNumber
      const body = z
        .object({
          movement_type: z.enum(['101']).default('101'),
          quantity: z.number().positive(),
          material_document: z.string().min(3),
          idoc_number: z.string().min(3).optional(),
          unit: z.string().optional(),
          notes: z.string().optional(),
        })
        .parse(req.body)

      const lot = db
        .prepare('SELECT * FROM sap_inspection_lots WHERE inspection_lot_number = ?')
        .get(lotNumber) as
        | {
            id: number
            inspection_lot_number: string
            sap_status: string
            accumulation_mode: string
            accumulated_gr_quantity: number
            lot_quantity: number
            unit: string
            sample_id: number | null
          }
        | undefined

      if (!lot) {
        res.status(404).json({ error: `SAP Inspection Lot ${lotNumber} not found.` })
        return
      }

      // Idempotent replay check on material_document or idoc_number
      const dupMove = db
        .prepare('SELECT * FROM sap_lot_movements WHERE material_document = ? OR (idoc_number = ? AND lot_id = ?)')
        .get(body.material_document, body.idoc_number || '__NONE__', lot.id)
      if (dupMove) {
        recordAudit({
          actor: req.user!,
          action: 'SAP_IDOC_DUPLICATE_IGNORED',
          entityType: 'SapInspectionLot',
          entityId: lot.inspection_lot_number,
          summary: `Duplicate partial GR movement ${body.material_document} ignored on lot ${lot.inspection_lot_number}.`,
        })
        res.status(200).json({ idempotent: true, lot, movement: dupMove })
        return
      }

      // Hard-stop if lot already completed / UD posted / reversed / cancelled
      if (lot.sap_status === 'UD_POSTED' || lot.sap_status === 'REVERSED' || lot.sap_status === 'CANCELLED') {
        recordAudit({
          actor: req.user!,
          action: 'SAP_GR_AFTER_UD_REJECTED',
          entityType: 'SapInspectionLot',
          entityId: lot.inspection_lot_number,
          summary: `Blocked partial GR 101 (${body.quantity} ${lot.unit}) on ${lot.sap_status} lot ${lot.inspection_lot_number}.`,
          reason: 'Cannot accumulate Goods Receipt onto a completed/UD-posted or reversed inspection lot.',
        })
        res.status(409).json({
          error: `Conflict: Cannot accumulate partial GR onto inspection lot ${lot.inspection_lot_number} in status ${lot.sap_status}. Generate a new split inspection lot in SAP.`,
          code: 'SAP_GR_AFTER_UD_REJECTED',
        })
        return
      }

      if (lot.accumulation_mode === 'SPLIT_LOT') {
        res.status(400).json({
          error: `Lot ${lot.inspection_lot_number} uses SPLIT_LOT mode; post a new split inspection lot instead of accumulating.`,
        })
        return
      }

      const now = new Date().toISOString()
      const oldQty = lot.accumulated_gr_quantity
      const newQty = +(oldQty + body.quantity).toFixed(4)
      const newLotQty = Math.max(lot.lot_quantity, newQty)
      const idoc = body.idoc_number || `IDOC-GR-${body.material_document}`

      const updated = runInTransaction(() => {
        const mvRes = db
          .prepare(`
            INSERT INTO sap_lot_movements (
              lot_id, material_document, movement_type, quantity, unit, posted_at, idoc_number, notes
            ) VALUES (?, ?, '101', ?, ?, ?, ?, ?)
          `)
          .run(
            lot.id,
            body.material_document,
            body.quantity,
            body.unit || lot.unit,
            now,
            idoc,
            body.notes || `Partial GR accumulation (+${body.quantity} ${lot.unit})`
          )

        db.prepare(
          'UPDATE sap_inspection_lots SET accumulated_gr_quantity = ?, lot_quantity = ?, updated_at = ? WHERE id = ?'
        ).run(newQty, newLotQty, now, lot.id)

        if (lot.sample_id) {
          const sample = db.prepare('SELECT storage_location FROM samples WHERE id = ?').get(lot.sample_id) as
            | { storage_location: string }
            | undefined
          db.prepare('UPDATE samples SET lot_size = ?, updated_at = ? WHERE id = ?').run(
            `${newQty} ${lot.unit}`,
            now,
            lot.sample_id
          )
          if (sample) {
            db.prepare(`
              INSERT INTO custody_events (
                sample_id, event_type, from_location, to_location, handled_by_id,
                handled_by_name, condition_notes, timestamp, seal_intact
              ) VALUES (?, 'Status Change', ?, ?, ?, ?, ?, ?, 1)
            `).run(
              lot.sample_id,
              sample.storage_location,
              sample.storage_location,
              req.user!.id,
              req.user!.full_name,
              `Partial GR 101 (${body.material_document}) accumulated: ${oldQty} → ${newQty} ${lot.unit}. Verified tests preserved.`,
              now
            )
          }
        }

        recordAudit({
          actor: req.user!,
          action: 'SAP_PARTIAL_GR_ACCUMULATED',
          entityType: 'SapInspectionLot',
          entityId: lot.inspection_lot_number,
          summary: `Accumulated partial GR 101 (+${body.quantity} ${lot.unit}) on lot ${lot.inspection_lot_number}: ${oldQty} → ${newQty}.`,
          before: { accumulated_gr_quantity: oldQty },
          after: { accumulated_gr_quantity: newQty, material_document: body.material_document },
          reason: body.notes || 'SAP PP/MM Partial Goods Receipt 101',
          timestamp: now,
        })

        return {
          lot: db.prepare('SELECT * FROM sap_inspection_lots WHERE id = ?').get(lot.id),
          movement: db.prepare('SELECT * FROM sap_lot_movements WHERE id = ?').get(Number(mvRes.lastInsertRowid)),
        }
      })

      res.status(200).json({ idempotent: false, ...updated })
    } catch (err) {
      handleError(res, err)
    }
  }
)

// US-001: GR Reversal (102/122) Governance (QA_MANAGER / QP_APPROVER only; ADMIN blocked per SoD-06)
sapRouter.post(
  '/api/integrations/sap/inspection-lots/:lotNumber/reversal',
  requireAuth,
  requireRoleWithAudit(['QA_MANAGER', 'QP_APPROVER'], {
    auditAction: 'RBAC_ACCESS_DENIED',
    adminAuditAction: 'UD_SOD_ADMIN_PROHIBITED',
    entityType: 'SapInspectionLot',
    sodRule: 'SoD-06',
    errorMessage: 'Only QA Manager or Qualified Person (QP) may process SAP Goods Receipt reversals (102/122).',
  }),
  (req, res) => {
    try {
      const lotNumber = req.params.lotNumber
      const body = z
        .object({
          movement_type: z.enum(['102', '122']).default('102'),
          quantity: z.number().positive(),
          material_document: z.string().min(3).optional(),
          idoc_number: z.string().min(3).optional(),
          reason: z.string().min(3).default('SAP MM/PP Goods Receipt reversal posted'),
        })
        .parse(req.body)

      const lot = db
        .prepare('SELECT * FROM sap_inspection_lots WHERE inspection_lot_number = ?')
        .get(lotNumber) as
        | {
            id: number
            inspection_lot_number: string
            product_name: string
            batch_number: string
            sap_status: string
            accumulated_gr_quantity: number
            unit: string
            sample_id: number | null
          }
        | undefined

      if (!lot) {
        res.status(404).json({ error: `SAP Inspection Lot ${lotNumber} not found.` })
        return
      }

      const now = new Date().toISOString()
      const matDoc = body.material_document || `REV-${lot.inspection_lot_number}-${Date.now().toString().slice(-4)}`
      const idoc = body.idoc_number || `IDOC-REV-${matDoc}`
      const oldQty = lot.accumulated_gr_quantity
      const newQty = Math.max(0, +(oldQty - body.quantity).toFixed(4))

      const outcome = runInTransaction(() => {
        db.prepare(`
          INSERT INTO sap_lot_movements (
            lot_id, material_document, movement_type, quantity, unit, posted_at, idoc_number, notes
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(lot.id, matDoc, body.movement_type, -body.quantity, lot.unit, now, idoc, body.reason)

        let executedTestCount = 0
        let sample:
          | { id: number; sample_code: string; status: string; storage_location: string }
          | undefined
        if (lot.sample_id) {
          sample = db
            .prepare('SELECT id, sample_code, status, storage_location FROM samples WHERE id = ?')
            .get(lot.sample_id) as
            | { id: number; sample_code: string; status: string; storage_location: string }
            | undefined
          const tRow = db
            .prepare(
              "SELECT COUNT(*) as c FROM sample_tests WHERE sample_id = ? AND status IN ('Submitted', 'Verified', 'Force-Completed')"
            )
            .get(lot.sample_id) as { c: number }
          executedTestCount = tRow.c
        }

        const hasExecutedOrReleased =
          executedTestCount > 0 || (sample !== undefined && sample.status === 'Released')

        db.prepare(
          "UPDATE sap_inspection_lots SET sap_status = 'REVERSED', accumulated_gr_quantity = ?, updated_at = ? WHERE id = ?"
        ).run(newQty, now, lot.id)

        let deviation: Record<string, unknown> | null = null

        if (hasExecutedOrReleased) {
          // Edge Case 5: Preserve ALL test records (ALCOA+), Quarantine sample, auto-open Major Deviation
          if (sample && sample.status !== 'Released') {
            db.prepare("UPDATE samples SET status = 'Quarantined', updated_at = ? WHERE id = ?").run(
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
              `Quarantined following SAP GR reversal (${body.movement_type}) after QC test execution. Existing test records preserved per ALCOA+.`,
              now
            )
          }

          const devCode = nextSequenceCode('investigations', 'record_code', 'DEV')
          const targetClose = addDaysIso(now.slice(0, 10), 10)
          const devRes = db
            .prepare(`
              INSERT INTO investigations (
                record_code, record_type, severity, title, description,
                related_sample_id, related_sample_code, related_batch_number,
                owner_id, owner_name, status, target_close_date, opened_at
              ) VALUES (?, 'Deviation', 'Major', ?, ?, ?, ?, ?, ?, ?, 'Open', ?, ?)
            `)
            .run(
              devCode,
              `SAP GR Reversal (${body.movement_type}) on Tested Lot ${lot.inspection_lot_number}`,
              `SAP movement ${body.movement_type} reversed ${body.quantity} ${lot.unit} on lot ${lot.inspection_lot_number} (${lot.product_name}, Batch ${lot.batch_number}) after ${executedTestCount} QC test(s) were already submitted/verified. All GMP records preserved for QA impact assessment. Reason: ${body.reason}`,
              sample?.id ?? null,
              sample?.sample_code ?? null,
              lot.batch_number,
              req.user!.id,
              req.user!.full_name,
              targetClose,
              now
            )
          deviation = db
            .prepare('SELECT * FROM investigations WHERE id = ?')
            .get(Number(devRes.lastInsertRowid)) as Record<string, unknown>

          recordAudit({
            actor: req.user!,
            action: 'SAP_GR_REVERSAL_DEVIATION_OPENED',
            entityType: 'SapInspectionLot',
            entityId: lot.inspection_lot_number,
            summary: `SAP GR reversal (${body.movement_type}) on tested lot ${lot.inspection_lot_number}: sample quarantined and Major Deviation ${devCode} opened (ALCOA+ tests preserved).`,
            before: { sap_status: lot.sap_status, accumulated_gr_quantity: oldQty },
            after: {
              sap_status: 'REVERSED',
              accumulated_gr_quantity: newQty,
              deviation_code: devCode,
              preserved_tests: executedTestCount,
            },
            reason: body.reason,
            timestamp: now,
          })
        } else {
          // Edge Case 4: Reversal before testing/verification
          if (sample) {
            db.prepare("UPDATE samples SET status = 'Rejected', updated_at = ? WHERE id = ?").run(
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
              `Sample cancelled/rejected due to SAP GR reversal (${body.movement_type}) prior to testing.`,
              now
            )
          }

          recordAudit({
            actor: req.user!,
            action: 'SAP_GR_REVERSAL_LOCKED',
            entityType: 'SapInspectionLot',
            entityId: lot.inspection_lot_number,
            summary: `SAP GR reversal (${body.movement_type}) locked lot ${lot.inspection_lot_number} (pre-testing cancellation).`,
            before: { sap_status: lot.sap_status, accumulated_gr_quantity: oldQty },
            after: { sap_status: 'REVERSED', accumulated_gr_quantity: newQty },
            reason: body.reason,
            timestamp: now,
          })
        }

        return {
          lot: db.prepare('SELECT * FROM sap_inspection_lots WHERE id = ?').get(lot.id),
          sample: lot.sample_id
            ? db.prepare('SELECT * FROM samples WHERE id = ?').get(lot.sample_id)
            : null,
          deviation,
        }
      })

      res.status(200).json(outcome)
    } catch (err) {
      handleError(res, err)
    }
  }
)

// US-001: Outbound Partial vs Full Result Sync to SAP QM
sapRouter.post(
  '/api/sap-lots/:id/sync-results',
  requireAuth,
  requireRole('ANALYST', 'QC_REVIEWER', 'QA_MANAGER'),
  (req, res) => {
    try {
      const id = Number(req.params.id)
      const body = z
        .object({
          mode: z.enum(['PARTIAL_RESULT', 'FULL_RESULT']).default('PARTIAL_RESULT'),
        })
        .parse(req.body || {})

      const lot = db.prepare('SELECT * FROM sap_inspection_lots WHERE id = ?').get(id) as
        | {
            id: number
            inspection_lot_number: string
            batch_number: string
            sap_status: string
            sample_id: number | null
          }
        | undefined
      if (!lot) {
        res.status(404).json({ error: 'SAP inspection lot not found' })
        return
      }
      if (lot.sap_status === 'REVERSED' || lot.sap_status === 'CANCELLED') {
        res.status(400).json({
          error: `Cannot sync results for SAP lot ${lot.inspection_lot_number} in status ${lot.sap_status}.`,
        })
        return
      }
      if (!lot.sample_id) {
        res.status(400).json({ error: 'No linked LIMS sample found for this SAP inspection lot.' })
        return
      }

      const activeTests = db
        .prepare('SELECT * FROM sample_tests WHERE sample_id = ? AND is_invalidated = 0 ORDER BY id ASC')
        .all(lot.sample_id) as Array<{
          id: number
          sap_mic_code: string | null
          test_name: string
          result_numeric: number | null
          result_text: string | null
          unit: string | null
          pass_fail: string
          status: string
          is_mandatory: number
          verified_by: string | null
          verified_at: string | null
        }>

      const verifiedTests = activeTests.filter(
        (t) => t.status === 'Verified' || t.status === 'Force-Completed'
      )

      if (body.mode === 'PARTIAL_RESULT') {
        if (verifiedTests.length === 0) {
          res.status(400).json({
            error: 'No Verified MIC results available for partial sync to SAP QM.',
          })
          return
        }
      } else {
        const unverifiedMandatory = activeTests.filter(
          (t) => t.is_mandatory === 1 && t.status !== 'Verified'
        )
        if (unverifiedMandatory.length > 0) {
          res.status(400).json({
            error: `Cannot execute FULL_RESULT sync: ${unverifiedMandatory.length} mandatory MIC(s) are not yet Verified (${unverifiedMandatory.map((t) => t.test_name).join(', ')}).`,
            code: 'SAP_FULL_SYNC_INCOMPLETE_MICS',
          })
          return
        }
      }

      const now = new Date().toISOString()
      const payload = {
        idoc_type: 'QALITY02',
        bapi: 'BAPI_INSPOPER_RECORDRESULTS',
        inspection_lot_number: lot.inspection_lot_number,
        batch_number: lot.batch_number,
        sync_mode: body.mode,
        generated_at: now,
        results: verifiedTests.map((t) => ({
          test_id: t.id,
          sap_mic_code: t.sap_mic_code || `MIC-${t.id}`,
          test_name: t.test_name,
          result_numeric: t.result_numeric,
          result_text: t.result_text,
          unit: t.unit,
          valuation: t.pass_fail === 'Pass' ? 'A' : 'R',
          status: t.status,
          verified_by: t.verified_by,
          verified_at: t.verified_at,
        })),
      }

      const queueItem = runInTransaction(() => {
        const ins = db
          .prepare(`
            INSERT INTO sap_outbound_queue (lot_id, message_type, idoc_type, payload_json, status, created_at)
            VALUES (?, ?, 'QALITY02', ?, 'PENDING', ?)
          `)
          .run(lot.id, body.mode, JSON.stringify(payload), now)

        if (lot.sap_status === 'REL') {
          db.prepare("UPDATE sap_inspection_lots SET sap_status = 'INSP', updated_at = ? WHERE id = ?").run(
            now,
            lot.id
          )
        }

        const action =
          body.mode === 'PARTIAL_RESULT' ? 'SAP_PARTIAL_RESULT_QUEUED' : 'SAP_FULL_RESULT_QUEUED'
        recordAudit({
          actor: req.user!,
          action,
          entityType: 'SapInspectionLot',
          entityId: lot.inspection_lot_number,
          summary: `Queued ${body.mode} (${verifiedTests.length} verified MICs) to SAP QM for lot ${lot.inspection_lot_number}.`,
          after: { queue_id: Number(ins.lastInsertRowid), mode: body.mode, mic_count: verifiedTests.length },
          timestamp: now,
        })

        return db.prepare('SELECT * FROM sap_outbound_queue WHERE id = ?').get(Number(ins.lastInsertRowid))
      })

      res.status(201).json({
        queueItem,
        payload,
        synced_mic_count: verifiedTests.length,
      })
    } catch (err) {
      handleError(res, err)
    }
  }
)

// US-001: E-Signed DMR Stage Override (QA_MANAGER / QP_APPROVER only; ADMIN blocked per SoD-06)
sapRouter.post(
  '/api/sap-lots/:id/dmr-override',
  requireAuth,
  requireRoleWithAudit(['QA_MANAGER', 'QP_APPROVER'], {
    auditAction: 'RBAC_ACCESS_DENIED',
    adminAuditAction: 'UD_SOD_ADMIN_PROHIBITED',
    entityType: 'SapInspectionLot',
    sodRule: 'SoD-06',
    errorMessage: 'Only QA Manager or Qualified Person (QP) may override SAP Dynamic Modification Rules (DMR).',
  }),
  (req, res) => {
    try {
      const id = Number(req.params.id)
      const body = z
        .object({
          dmr_stage: z.enum(['NORMAL', 'TIGHTENED', 'REDUCED', 'SKIP']),
          password: z.string().optional(),
          reason: z.string().min(5),
        })
        .parse(req.body)

      const lot = db.prepare('SELECT * FROM sap_inspection_lots WHERE id = ?').get(id) as
        | {
            id: number
            inspection_lot_number: string
            dmr_stage: string
            is_sterile: number
            product_name: string
          }
        | undefined
      if (!lot) {
        res.status(404).json({ error: 'SAP inspection lot not found' })
        return
      }

      if (body.dmr_stage === 'SKIP' && lot.is_sterile === 1) {
        recordAudit({
          actor: req.user!,
          action: 'SAP_DMR_SKIP_BLOCKED',
          entityType: 'SapInspectionLot',
          entityId: lot.inspection_lot_number,
          summary: `Blocked DMR SKIP override on sterile lot ${lot.inspection_lot_number}.`,
          reason: body.reason,
        })
        res.status(400).json({
          error: 'GMP Hard-Stop: Sterile / RABS batches can never be set to DMR SKIP-lot.',
          code: 'SAP_DMR_SKIP_BLOCKED',
        })
        return
      }

      // Require password re-authentication for DMR overrides (especially reductions NORMAL -> REDUCED/SKIP)
      if (!body.password || !verifyUserPassword(req.user!.id, body.password)) {
        res.status(401).json({
          error: '21 CFR Part 11 e-signature authentication failed: valid password required for DMR override.',
        })
        return
      }

      const now = new Date().toISOString()
      const result = runInTransaction(() => {
        db.prepare('UPDATE sap_inspection_lots SET dmr_stage = ?, updated_at = ? WHERE id = ?').run(
          body.dmr_stage,
          now,
          id
        )

        const sig = recordESignature({
          entityType: 'SapInspectionLot',
          entityId: lot.inspection_lot_number,
          signerId: req.user!.id,
          signerName: req.user!.full_name,
          signerEmail: req.user!.email,
          signerRole: req.user!.role,
          meaning: `SAP DMR Stage Override (${lot.dmr_stage} -> ${body.dmr_stage})`,
          reason: body.reason,
          signedAt: now,
        })

        recordAudit({
          actor: req.user!,
          action: 'SAP_DMR_OVERRIDDEN',
          entityType: 'SapInspectionLot',
          entityId: lot.inspection_lot_number,
          summary: `Overrode DMR stage on SAP lot ${lot.inspection_lot_number}: ${lot.dmr_stage} → ${body.dmr_stage}.`,
          before: { dmr_stage: lot.dmr_stage },
          after: { dmr_stage: body.dmr_stage, signature_hash: sig.signature_hash },
          reason: body.reason,
          timestamp: now,
        })

        return {
          lot: db.prepare('SELECT * FROM sap_inspection_lots WHERE id = ?').get(id),
          signature: sig,
        }
      })

      res.status(200).json(result)
    } catch (err) {
      handleError(res, err)
    }
  }
)
