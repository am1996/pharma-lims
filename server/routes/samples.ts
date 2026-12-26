import { Router } from 'express'
import { z } from 'zod'
import {
  auditRbacDenial,
  requireAuth,
  requireRole,
  requireRoleWithAudit,
} from '../auth.js'
import { recordAudit } from '../compliance.js'
import { db, runInTransaction } from '../db.js'
import { addDaysIso, handleError, nextSequenceCode } from '../utils.js'

export const samplesRouter = Router()

// List samples
samplesRouter.get('/api/samples', requireAuth, (req, res) => {
  try {
    const { status, type, q } = req.query as { status?: string; type?: string; q?: string }
    const where: string[] = []
    const params: (string | number)[] = []

    if (status && status !== 'All') {
      where.push('s.status = ?')
      params.push(status)
    }
    if (type && type !== 'All') {
      where.push('s.sample_type = ?')
      params.push(type)
    }
    if (q && q.trim()) {
      where.push(
        '(s.sample_code LIKE ? OR s.product_name LIKE ? OR s.batch_number LIKE ? OR s.supplier_or_line LIKE ?)'
      )
      const like = `%${q.trim()}%`
      params.push(like, like, like, like)
    }

    const sql = `
      SELECT s.*,
        (SELECT COUNT(*) FROM sample_tests t WHERE t.sample_id = s.id AND t.is_invalidated = 0) as test_total,
        (SELECT COUNT(*) FROM sample_tests t WHERE t.sample_id = s.id AND t.status IN ('Verified', 'Force-Completed') AND t.is_invalidated = 0) as test_verified,
        (SELECT COUNT(*) FROM sample_tests t WHERE t.sample_id = s.id AND t.pass_fail = 'Fail' AND t.is_invalidated = 0) as test_failed,
        (SELECT COUNT(*) FROM samples c WHERE c.parent_sample_id = s.id) as aliquot_count
      FROM samples s
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY s.id DESC
    `
    const samples = db.prepare(sql).all(...params)
    res.json({ samples })
  } catch (err) {
    handleError(res, err)
  }
})

// US-005: Multi-container compositing/pooling (MUST be registered before /api/samples/:id)
samplesRouter.post(
  '/api/samples/composite',
  requireAuth,
  requireRoleWithAudit(['ANALYST', 'MICROBIOLOGIST', 'QC_REVIEWER', 'QA_MANAGER'], {
    auditAction: 'RBAC_ACCESS_DENIED',
    entityType: 'Sample',
    sodRule: 'SoD-05/SoD-07',
    errorMessage:
      'Active sample compositing is restricted to QC Analytical Chemists, Microbiologists, QC Reviewers, or QA Managers.',
  }),
  (req, res) => {
    try {
      const body = z
        .object({
          sources: z
            .array(
              z.object({
                source_sample_id: z.number().int().positive(),
                quantity_contributed: z.number().positive(),
                container_ref: z.string().min(1).default('Container'),
              })
            )
            .min(2, 'Compositing requires at least 2 distinct source samples.'),
          storage_location: z.string().min(2).optional(),
          storage_condition: z.string().min(2).optional(),
          seal_number: z.string().optional(),
          notes: z.string().optional(),
        })
        .parse(req.body)

      // Edge Case 5: Duplicate source sample check
      const seenIds = new Set<number>()
      for (const src of body.sources) {
        if (seenIds.has(src.source_sample_id)) {
          res.status(400).json({
            error: `Duplicate source_sample_id (${src.source_sample_id}) in composite request; each container may only appear once.`,
          })
          return
        }
        seenIds.add(src.source_sample_id)
      }

      const sourceRows: Array<{
        id: number
        sample_code: string
        product_name: string
        batch_number: string
        sample_type: string
        unit: string
        status: string
        storage_condition: string
        storage_location: string
        due_date: string
        priority: string
        is_sterile: number
        quantity_received: number
        remaining_quantity: number | null
        requested: number
        container_ref: string
      }> = []

      for (const src of body.sources) {
        const row = db.prepare('SELECT * FROM samples WHERE id = ?').get(src.source_sample_id) as
          | {
              id: number
              sample_code: string
              product_name: string
              batch_number: string
              sample_type: string
              unit: string
              status: string
              storage_condition: string
              storage_location: string
              due_date: string
              priority: string
              is_sterile: number
              quantity_received: number
              remaining_quantity: number | null
            }
          | undefined
        if (!row) {
          res.status(404).json({ error: `Source sample ID ${src.source_sample_id} not found.` })
          return
        }
        if (row.status === 'Rejected') {
          res.status(400).json({
            error: `Cannot composite Rejected source sample ${row.sample_code}.`,
          })
          return
        }
        sourceRows.push({ ...row, requested: src.quantity_contributed, container_ref: src.container_ref })
      }

      // Edge Case 2: Cross-batch / Cross-product / Unit mismatch Hard-Stop
      const ref = sourceRows[0]
      for (const s of sourceRows.slice(1)) {
        if (
          s.product_name !== ref.product_name ||
          s.batch_number !== ref.batch_number ||
          s.unit !== ref.unit
        ) {
          recordAudit({
            actor: req.user!,
            action: 'COMPOSITE_BLOCKED_BATCH_MISMATCH',
            entityType: 'Sample',
            entityId: `${ref.sample_code}+${s.sample_code}`,
            summary: `Blocked cross-batch/product compositing attempt between ${ref.sample_code} (${ref.product_name}/${ref.batch_number}/${ref.unit}) and ${s.sample_code} (${s.product_name}/${s.batch_number}/${s.unit}).`,
            reason: 'GMP prohibits pooling samples across different batches, products, or measurement units.',
          })
          res.status(400).json({
            error: `GMP Hard-Stop: Cannot composite samples from different batches, products, or units (${ref.batch_number}/${ref.product_name}/${ref.unit} vs ${s.batch_number}/${s.product_name}/${s.unit}).`,
            code: 'COMPOSITE_BLOCKED_BATCH_MISMATCH',
          })
          return
        }
      }

      // Mass balance check on every source
      for (const s of sourceRows) {
        const avail = s.remaining_quantity ?? s.quantity_received
        if (s.requested > avail + 1e-9) {
          res.status(400).json({
            error: `Insufficient remaining quantity on source sample ${s.sample_code}: requested ${s.requested} ${s.unit}, available ${avail} ${s.unit}.`,
          })
          return
        }
      }

      const now = new Date().toISOString()
      const totalQty = +sourceRows.reduce((acc, s) => acc + s.requested, 0).toFixed(4)

      const result = runInTransaction(() => {
        const compCode = nextSequenceCode('samples', 'sample_code', 'SMP')
        const storageLoc = body.storage_location || ref.storage_location
        const storageCond = body.storage_condition || ref.storage_condition

        const cInsert = db
          .prepare(`
            INSERT INTO samples (
              sample_code, product_name, batch_number, sample_type, lot_size,
              quantity_received, unit, supplier_or_line, storage_condition, storage_location,
              priority, status, received_at, due_date, notes, created_by, updated_at,
              remaining_quantity, sample_role, seal_number, is_sterile
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Received', ?, ?, ?, ?, ?, ?, 'Composite', ?, ?)
          `)
          .run(
            compCode,
            ref.product_name,
            ref.batch_number,
            ref.sample_type,
            `Composite (${sourceRows.length} containers)`,
            totalQty,
            ref.unit,
            `Composite Pool (${sourceRows.map((s) => s.sample_code).join(', ')})`,
            storageCond,
            storageLoc,
            ref.priority,
            now,
            ref.due_date,
            body.notes || `Pooled composite from ${sourceRows.length} containers of batch ${ref.batch_number}.`,
            req.user!.full_name,
            now,
            totalQty,
            body.seal_number ?? null,
            ref.is_sterile
          )
        const compositeId = Number(cInsert.lastInsertRowid)

        db.prepare(`
          INSERT INTO custody_events (
            sample_id, event_type, from_location, to_location, handled_by_id,
            handled_by_name, condition_notes, timestamp, seal_number, seal_intact
          ) VALUES (?, 'Registered', ?, ?, ?, ?, ?, ?, ?, 1)
        `).run(
          compositeId,
          ref.storage_location,
          storageLoc,
          req.user!.id,
          req.user!.full_name,
          `Composite pool created (${totalQty} ${ref.unit}) from: ${sourceRows.map((s) => `${s.sample_code} [${s.container_ref}: ${s.requested} ${s.unit}]`).join('; ')}.`,
          now,
          body.seal_number ?? null
        )

        const insSource = db.prepare(`
          INSERT INTO sample_composite_sources (
            composite_sample_id, source_sample_id, quantity_contributed, unit, container_ref, created_at
          ) VALUES (?, ?, ?, ?, ?, ?)
        `)

        const beforeBalances: Record<string, number> = {}
        const afterBalances: Record<string, number> = {}

        for (const s of sourceRows) {
          const avail = s.remaining_quantity ?? s.quantity_received
          const nextRem = +(avail - s.requested).toFixed(4)
          beforeBalances[s.sample_code] = avail
          afterBalances[s.sample_code] = nextRem

          db.prepare('UPDATE samples SET remaining_quantity = ?, updated_at = ? WHERE id = ?').run(
            nextRem,
            now,
            s.id
          )
          insSource.run(compositeId, s.id, s.requested, s.unit, s.container_ref, now)
          db.prepare(`
            INSERT INTO custody_events (
              sample_id, event_type, from_location, to_location, handled_by_id,
              handled_by_name, condition_notes, timestamp, seal_intact
            ) VALUES (?, 'Transferred', ?, ?, ?, ?, ?, ?, 1)
          `).run(
            s.id,
            s.storage_location,
            storageLoc,
            req.user!.id,
            req.user!.full_name,
            `Contributed ${s.requested} ${s.unit} (${s.container_ref}) to Composite ${compCode}. Remaining: ${nextRem} ${s.unit}.`,
            now
          )
        }

        recordAudit({
          actor: req.user!,
          action: 'SAMPLE_COMPOSITED',
          entityType: 'Sample',
          entityId: compCode,
          summary: `Created Composite sample ${compCode} (${totalQty} ${ref.unit}) from ${sourceRows.length} containers of batch ${ref.batch_number}.`,
          before: { source_balances: beforeBalances },
          after: { composite_code: compCode, total_quantity: totalQty, source_balances: afterBalances },
          reason: body.notes || 'Multi-container composite pooling',
          timestamp: now,
        })

        return {
          composite: db.prepare('SELECT * FROM samples WHERE id = ?').get(compositeId),
          sources: db
            .prepare(`
              SELECT cs.*, s.sample_code as source_sample_code
              FROM sample_composite_sources cs
              JOIN samples s ON s.id = cs.source_sample_id
              WHERE cs.composite_sample_id = ?
              ORDER BY cs.id ASC
            `)
            .all(compositeId),
          updated_sources: sourceRows.map((s) =>
            db.prepare('SELECT * FROM samples WHERE id = ?').get(s.id)
          ),
        }
      })

      res.status(201).json(result)
    } catch (err) {
      handleError(res, err)
    }
  }
)

// Detailed sample view (including parent, aliquots, composite sources, custody, tests, signatures, investigations, CoA print logs)
samplesRouter.get('/api/samples/:id', requireAuth, (req, res) => {
  try {
    const id = Number(req.params.id)
    const sample = db.prepare('SELECT * FROM samples WHERE id = ?').get(id) as
      | { id: number; sample_code: string; parent_sample_id: number | null }
      | undefined
    if (!sample) {
      res.status(404).json({ error: 'Sample not found' })
      return
    }
    const parent = sample.parent_sample_id
      ? db.prepare('SELECT id, sample_code, sample_role, status, remaining_quantity, quantity_received, unit FROM samples WHERE id = ?').get(sample.parent_sample_id)
      : null
    const aliquots = db
      .prepare('SELECT id, sample_code, sample_role, status, quantity_received, remaining_quantity, unit, storage_location, seal_number, received_at FROM samples WHERE parent_sample_id = ? ORDER BY id ASC')
      .all(id)
    const composite_sources = db
      .prepare(`
        SELECT cs.*, s.sample_code as source_sample_code, s.batch_number, s.remaining_quantity as source_remaining_quantity
        FROM sample_composite_sources cs
        JOIN samples s ON s.id = cs.source_sample_id
        WHERE cs.composite_sample_id = ?
        ORDER BY cs.id ASC
      `)
      .all(id)
    const custody = db.prepare('SELECT * FROM custody_events WHERE sample_id = ? ORDER BY id ASC').all(id)
    const tests = db.prepare('SELECT * FROM sample_tests WHERE sample_id = ? ORDER BY id ASC').all(id)
    const signatures = db
      .prepare("SELECT * FROM e_signatures WHERE entity_type = 'Sample' AND entity_id = ? ORDER BY id DESC")
      .all(sample.sample_code)
    const investigations = db
      .prepare('SELECT * FROM investigations WHERE related_sample_id = ? ORDER BY id DESC')
      .all(id)
    const coa_print_logs = db
      .prepare('SELECT * FROM coa_print_logs WHERE sample_id = ? ORDER BY copy_number DESC')
      .all(id)

    res.json({
      sample,
      parent,
      aliquots,
      composite_sources,
      custody,
      tests,
      signatures,
      investigations,
      coa_print_logs,
    })
  } catch (err) {
    handleError(res, err)
  }
})

// Register a new sample
samplesRouter.post(
  '/api/samples',
  requireAuth,
  requireRole('ADMIN', 'QA_MANAGER', 'ANALYST', 'MICROBIOLOGIST', 'QC_REVIEWER'),
  (req, res) => {
    try {
      const body = z
        .object({
          product_name: z.string().min(2),
          batch_number: z.string().min(2),
          sample_type: z.enum(['Raw Material', 'In-Process', 'Finished Product', 'Stability', 'Water System']),
          lot_size: z.string().optional(),
          quantity_received: z.number().positive(),
          unit: z.string().min(1),
          supplier_or_line: z.string().min(2),
          storage_condition: z.string().min(2),
          storage_location: z.string().min(2),
          priority: z.enum(['Routine', 'Urgent', 'Critical']).default('Routine'),
          due_date: z.string().min(8),
          notes: z.string().optional(),
          seal_number: z.string().optional(),
          is_sterile: z.boolean().default(false),
          assign_product_specs: z.boolean().default(true),
        })
        .parse(req.body)

      const sample = runInTransaction(() => {
        const code = nextSequenceCode('samples', 'sample_code', 'SMP')
        const now = new Date().toISOString()

        const resInsert = db
          .prepare(`
            INSERT INTO samples (
              sample_code, product_name, batch_number, sample_type, lot_size,
              quantity_received, unit, supplier_or_line, storage_condition, storage_location,
              priority, status, received_at, due_date, notes, created_by, updated_at,
              remaining_quantity, sample_role, seal_number, is_sterile
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Received', ?, ?, ?, ?, ?, ?, 'Primary', ?, ?)
          `)
          .run(
            code,
            body.product_name,
            body.batch_number,
            body.sample_type,
            body.lot_size ?? '',
            body.quantity_received,
            body.unit,
            body.supplier_or_line,
            body.storage_condition,
            body.storage_location,
            body.priority,
            now,
            body.due_date,
            body.notes ?? null,
            req.user!.full_name,
            now,
            body.quantity_received,
            body.seal_number ?? null,
            body.is_sterile ? 1 : 0
          )

        const sampleId = Number(resInsert.lastInsertRowid)
        db.prepare(`
          INSERT INTO custody_events (
            sample_id, event_type, from_location, to_location, handled_by_id,
            handled_by_name, condition_notes, timestamp, seal_number, seal_intact
          ) VALUES (?, 'Received', ?, ?, ?, ?, ?, ?, ?, 1)
        `).run(
          sampleId,
          body.supplier_or_line,
          body.storage_location,
          req.user!.id,
          req.user!.full_name,
          `Sample logged (${body.quantity_received} ${body.unit}). ${body.notes || 'Seal intact.'}`,
          now,
          body.seal_number ?? null
        )

        if (body.assign_product_specs) {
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
          const insertTest = db.prepare(`
            INSERT INTO sample_tests (
              sample_id, spec_id, test_name, method_code, category, parameter_type,
              min_limit, max_limit, unit, expected_text, pass_fail, status,
              sap_mic_code, catalog_codes_json, formula_expr, depends_on_mics_json, is_mandatory
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', 'Assigned', ?, ?, ?, ?, ?)
          `)
          for (const sp of specs) {
            insertTest.run(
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

        recordAudit({
          actor: req.user!,
          action: 'SAMPLE_REGISTERED',
          entityType: 'Sample',
          entityId: code,
          summary: `Registered ${body.sample_type} sample ${code} for ${body.product_name} (Batch ${body.batch_number}).`,
          after: {
            sample_code: code,
            product_name: body.product_name,
            batch_number: body.batch_number,
            quantity_received: body.quantity_received,
          },
        })

        return db.prepare('SELECT * FROM samples WHERE id = ?').get(sampleId)
      })

      res.status(201).json({ sample })
    } catch (err) {
      handleError(res, err)
    }
  }
)

// US-005: Parent-to-child physical sample aliquoting with mass-balance conservation & Quarantined QA/QP override
samplesRouter.post('/api/samples/:id/aliquots', requireAuth, (req, res) => {
  try {
    const id = Number(req.params.id)
    const parent = db.prepare('SELECT * FROM samples WHERE id = ?').get(id) as
      | {
          id: number
          sample_code: string
          product_name: string
          batch_number: string
          sample_type: string
          quantity_received: number
          remaining_quantity: number | null
          unit: string
          storage_condition: string
          storage_location: string
          priority: string
          status: string
          due_date: string
          is_sterile: number
        }
      | undefined

    if (!parent) {
      res.status(404).json({ error: 'Parent sample not found' })
      return
    }

    // RBAC depends on whether sample is Quarantined vs Active (US-005 + US-010 matrix)
    const role = req.user!.role
    if (parent.status === 'Quarantined') {
      if (!['QA_MANAGER', 'QP_APPROVER'].includes(role)) {
        auditRbacDenial({
          actor: req.user!,
          action: 'RBAC_ACCESS_DENIED',
          entityType: 'Sample',
          entityId: parent.sample_code,
          summary: `Blocked ${req.user!.full_name} (${role}) from aliquoting Quarantined sample ${parent.sample_code}; requires QA_MANAGER or QP_APPROVER.`,
          sodRule: role === 'ADMIN' ? 'SoD-06' : 'US-005-Quarantine',
        })
        res.status(403).json({
          error:
            'Quarantined sample aliquoting is restricted strictly to QA Manager or Qualified Person (QP) for OOS investigative testing.',
          code: 'ALIQUOT_QUARANTINED_FORBIDDEN',
        })
        return
      }
    } else {
      if (!['ANALYST', 'MICROBIOLOGIST', 'QC_REVIEWER', 'QA_MANAGER'].includes(role)) {
        auditRbacDenial({
          actor: req.user!,
          action: 'RBAC_ACCESS_DENIED',
          entityType: 'Sample',
          entityId: parent.sample_code,
          summary: `Blocked ${req.user!.full_name} (${role}) from active sample aliquoting on ${parent.sample_code}.`,
          sodRule: role === 'QP_APPROVER' ? 'SoD-07' : role === 'PRODUCTION_OPERATOR' ? 'SoD-05' : 'SoD-06',
        })
        res.status(403).json({
          error:
            'Active sample aliquoting is restricted to ANALYST, MICROBIOLOGIST, QC_REVIEWER, or QA_MANAGER.',
          code: 'RBAC_ACCESS_DENIED',
        })
        return
      }
    }

    if (parent.status === 'Rejected' || parent.status === 'Disposed') {
      res.status(400).json({
        error: `Cannot aliquot sample ${parent.sample_code} in ${parent.status} status.`,
      })
      return
    }

    const body = z
      .object({
        aliquots: z
          .array(
            z.object({
              purpose: z.string().min(2),
              quantity: z.number().positive(),
              unit: z.string().optional(),
              storage_location: z.string().min(2).optional(),
              storage_condition: z.string().min(2).optional(),
              seal_number: z.string().optional(),
              sample_role: z.enum(['Aliquot', 'Retain']).optional(),
            })
          )
          .min(1, 'At least one aliquot must be specified.'),
        reason: z.string().optional(),
      })
      .parse(req.body)

    for (const item of body.aliquots) {
      if (item.unit && item.unit !== parent.unit) {
        res.status(400).json({
          error: `Aliquot unit "${item.unit}" must match parent sample unit "${parent.unit}".`,
        })
        return
      }
    }

    const currentRemaining = parent.remaining_quantity ?? parent.quantity_received
    const totalRequested = +body.aliquots.reduce((acc, a) => acc + a.quantity, 0).toFixed(4)

    if (totalRequested > currentRemaining + 1e-9) {
      recordAudit({
        actor: req.user!,
        action: 'ALIQUOT_BLOCKED_INSUFFICIENT_QTY',
        entityType: 'Sample',
        entityId: parent.sample_code,
        summary: `Blocked over-aliquoting on ${parent.sample_code}: requested ${totalRequested} ${parent.unit}, available ${currentRemaining} ${parent.unit}.`,
        before: { remaining_quantity: currentRemaining },
        after: { requested_quantity: totalRequested },
        reason: 'Mass-balance conservation violation',
      })
      res.status(400).json({
        error: `Insufficient remaining sample quantity: requested ${totalRequested} ${parent.unit}, only ${currentRemaining} ${parent.unit} available.`,
        code: 'ALIQUOT_BLOCKED_INSUFFICIENT_QTY',
      })
      return
    }

    const now = new Date().toISOString()
    const newRemaining = +(currentRemaining - totalRequested).toFixed(4)
    const isQuarantinedOverride = parent.status === 'Quarantined'

    const result = runInTransaction(() => {
      const existingChildrenCount = (
        db.prepare('SELECT COUNT(*) as c FROM samples WHERE parent_sample_id = ?').get(parent.id) as {
          c: number
        }
      ).c

      db.prepare('UPDATE samples SET remaining_quantity = ?, updated_at = ? WHERE id = ?').run(
        newRemaining,
        now,
        parent.id
      )

      const createdChildren: Array<Record<string, unknown>> = []
      let seq = existingChildrenCount
      for (const item of body.aliquots) {
        seq++
        const childCode = `${parent.sample_code}-A${seq}`
        const childRole =
          item.sample_role ||
          (item.purpose.toLowerCase().includes('retain') ? 'Retain' : 'Aliquot')
        const childStatus = isQuarantinedOverride ? 'Quarantined' : 'Received'
        const childLoc = item.storage_location || parent.storage_location
        const childCond = item.storage_condition || parent.storage_condition

        const ins = db
          .prepare(`
            INSERT INTO samples (
              sample_code, product_name, batch_number, sample_type, lot_size,
              quantity_received, unit, supplier_or_line, storage_condition, storage_location,
              priority, status, received_at, due_date, notes, created_by, updated_at,
              parent_sample_id, sample_role, remaining_quantity, seal_number, is_sterile
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)
          .run(
            childCode,
            parent.product_name,
            parent.batch_number,
            parent.sample_type,
            `Aliquot (${item.purpose}) of ${parent.sample_code}`,
            item.quantity,
            parent.unit,
            `Parent ${parent.sample_code}`,
            childCond,
            childLoc,
            parent.priority,
            childStatus,
            now,
            parent.due_date,
            `${item.purpose} aliquot split from ${parent.sample_code}${body.reason ? `. Reason: ${body.reason}` : ''}`,
            req.user!.full_name,
            now,
            parent.id,
            childRole,
            item.quantity,
            item.seal_number ?? null,
            parent.is_sterile
          )
        const childId = Number(ins.lastInsertRowid)

        db.prepare(`
          INSERT INTO custody_events (
            sample_id, event_type, from_location, to_location, handled_by_id,
            handled_by_name, condition_notes, timestamp, seal_number, seal_intact
          ) VALUES (?, 'Registered', ?, ?, ?, ?, ?, ?, ?, 1)
        `).run(
          childId,
          parent.storage_location,
          childLoc,
          req.user!.id,
          req.user!.full_name,
          `Split from parent ${parent.sample_code} (${item.purpose}: ${item.quantity} ${parent.unit}).`,
          now,
          item.seal_number ?? null
        )

        createdChildren.push(
          db.prepare('SELECT * FROM samples WHERE id = ?').get(childId) as Record<string, unknown>
        )
      }

      db.prepare(`
        INSERT INTO custody_events (
          sample_id, event_type, from_location, to_location, handled_by_id,
          handled_by_name, condition_notes, timestamp, seal_intact
        ) VALUES (?, 'Transferred', ?, ?, ?, ?, ?, ?, 1)
      `).run(
        parent.id,
        parent.storage_location,
        parent.storage_location,
        req.user!.id,
        req.user!.full_name,
        `Aliquoted ${totalRequested} ${parent.unit} into ${createdChildren.length} child sample(s): ${createdChildren.map((c) => c.sample_code).join(', ')}. Remaining: ${newRemaining} ${parent.unit}.`,
        now
      )

      recordAudit({
        actor: req.user!,
        action: isQuarantinedOverride ? 'ALIQUOT_QUARANTINED_QA_OVERRIDE' : 'SAMPLE_ALIQUOTED',
        entityType: 'Sample',
        entityId: parent.sample_code,
        summary: `${isQuarantinedOverride ? 'QA/QP override aliquoted Quarantined' : 'Aliquoted'} sample ${parent.sample_code} into ${createdChildren.length} child sample(s): remaining ${currentRemaining} → ${newRemaining} ${parent.unit}.`,
        before: { remaining_quantity: currentRemaining, status: parent.status },
        after: {
          remaining_quantity: newRemaining,
          aliquots: createdChildren.map((c) => ({
            sample_code: c.sample_code,
            quantity: c.quantity_received,
            sample_role: c.sample_role,
          })),
        },
        reason: body.reason || (isQuarantinedOverride ? 'OOS investigative aliquoting override' : 'Standard sample aliquoting'),
        timestamp: now,
      })

      return {
        parent: db.prepare('SELECT * FROM samples WHERE id = ?').get(parent.id),
        aliquots: createdChildren,
      }
    })

    res.status(201).json(result)
  } catch (err) {
    handleError(res, err)
  }
})

// US-005: Upgraded Custody Transfer with Seal Integrity & Temperature Check
samplesRouter.post(
  '/api/samples/:id/custody',
  requireAuth,
  requireRole('PRODUCTION_OPERATOR', 'ANALYST', 'MICROBIOLOGIST', 'QC_REVIEWER', 'QA_MANAGER'),
  (req, res) => {
    try {
      const id = Number(req.params.id)
      const body = z
        .object({
          event_type: z
            .enum(['Transferred', 'Checked Out', 'Returned', 'Storage Change', 'Disposed'])
            .default('Transferred'),
          to_location: z.string().min(2).optional(),
          condition_notes: z.string().min(2),
          seal_number: z.string().nullable().optional(),
          seal_intact: z.boolean().default(true),
          observed_temp_c: z.number().nullable().optional(),
        })
        .parse(req.body)

      const sample = db.prepare('SELECT * FROM samples WHERE id = ?').get(id) as
        | {
            id: number
            sample_code: string
            product_name: string
            batch_number: string
            status: string
            storage_location: string
            seal_number: string | null
          }
        | undefined
      if (!sample) {
        res.status(404).json({ error: 'Sample not found' })
        return
      }
      const targetLocation = body.to_location || sample.storage_location
      const now = new Date().toISOString()
      const sealNum = body.seal_number ?? sample.seal_number ?? null
      const sealIntactInt = body.seal_intact ? 1 : 0

      const outcome = runInTransaction(() => {
        db.prepare(`
          INSERT INTO custody_events (
            sample_id, event_type, from_location, to_location, handled_by_id,
            handled_by_name, condition_notes, timestamp, seal_number, seal_intact, observed_temp_c
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id,
          body.event_type,
          sample.storage_location,
          targetLocation,
          req.user!.id,
          req.user!.full_name,
          body.condition_notes,
          now,
          sealNum,
          sealIntactInt,
          body.observed_temp_c ?? null
        )

        let deviation: Record<string, unknown> | null = null

        if (!body.seal_intact) {
          // Edge Case 3: Broken tamper-evident seal auto-quarantines sample + opens Major Deviation
          if (sample.status !== 'Released') {
            db.prepare(
              "UPDATE samples SET status = 'Quarantined', storage_location = ?, seal_number = ?, updated_at = ? WHERE id = ?"
            ).run(targetLocation, sealNum, now, id)
          } else {
            db.prepare('UPDATE samples SET storage_location = ?, updated_at = ? WHERE id = ?').run(
              targetLocation,
              now,
              id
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
              `Broken Tamper-Evident Seal Detected — ${sample.sample_code}`,
              `Tamper-evident seal${sealNum ? ` (${sealNum})` : ''} found NOT intact during custody ${body.event_type} to ${targetLocation} for ${sample.sample_code} (${sample.product_name}, Batch ${sample.batch_number}). Sample automatically quarantined. Notes: ${body.condition_notes}`,
              id,
              sample.sample_code,
              sample.batch_number,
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
            action: 'CUSTODY_SEAL_BREACH_QUARANTINE',
            entityType: 'Sample',
            entityId: sample.sample_code,
            summary: `Broken tamper-evident seal on ${sample.sample_code}: auto-quarantined sample and opened Major Deviation ${devCode}.`,
            before: { status: sample.status, storage_location: sample.storage_location },
            after: {
              status: sample.status === 'Released' ? 'Released' : 'Quarantined',
              storage_location: targetLocation,
              seal_intact: false,
              deviation_code: devCode,
            },
            reason: body.condition_notes,
            timestamp: now,
          })
        } else {
          db.prepare('UPDATE samples SET storage_location = ?, seal_number = ?, updated_at = ? WHERE id = ?').run(
            targetLocation,
            sealNum,
            now,
            id
          )
          recordAudit({
            actor: req.user!,
            action: 'CUSTODY_TRANSFERRED',
            entityType: 'Sample',
            entityId: sample.sample_code,
            summary: `Custody ${body.event_type}: moved ${sample.sample_code} from "${sample.storage_location}" to "${targetLocation}".`,
            before: { storage_location: sample.storage_location },
            after: {
              storage_location: targetLocation,
              seal_number: sealNum,
              seal_intact: true,
              observed_temp_c: body.observed_temp_c ?? null,
            },
            reason: body.condition_notes,
            timestamp: now,
          })
        }

        return {
          sample: db.prepare('SELECT * FROM samples WHERE id = ?').get(id),
          custody: db.prepare('SELECT * FROM custody_events WHERE sample_id = ? ORDER BY id ASC').all(id),
          deviation,
        }
      })

      res.json(outcome)
    } catch (err) {
      handleError(res, err)
    }
  }
)

samplesRouter.patch(
  '/api/samples/:id/status',
  requireAuth,
  requireRole('QA_MANAGER', 'QP_APPROVER', 'ANALYST', 'MICROBIOLOGIST', 'QC_REVIEWER'),
  (req, res) => {
    try {
      const id = Number(req.params.id)
      const body = z
        .object({
          status: z.enum(['Registered', 'Received', 'In Testing', 'Pending QA', 'Quarantined', 'Rejected']),
          reason: z.string().min(2),
        })
        .parse(req.body)

      const sample = db.prepare('SELECT * FROM samples WHERE id = ?').get(id) as
        | { id: number; sample_code: string; status: string; storage_location: string }
        | undefined
      if (!sample) {
        res.status(404).json({ error: 'Sample not found' })
        return
      }
      if (body.status === 'Rejected' && !['QA_MANAGER', 'QP_APPROVER'].includes(req.user!.role)) {
        res.status(403).json({ error: 'Only QA Manager or Qualified Person (QP) can reject a batch.' })
        return
      }

      const now = new Date().toISOString()
      runInTransaction(() => {
        db.prepare('UPDATE samples SET status = ?, updated_at = ? WHERE id = ?').run(body.status, now, id)
        db.prepare(`
          INSERT INTO custody_events (
            sample_id, event_type, from_location, to_location, handled_by_id,
            handled_by_name, condition_notes, timestamp, seal_intact
          ) VALUES (?, 'Status Change', ?, ?, ?, ?, ?, ?, 1)
        `).run(
          id,
          sample.storage_location,
          sample.storage_location,
          req.user!.id,
          req.user!.full_name,
          `Status changed ${sample.status} → ${body.status}. Reason: ${body.reason}`,
          now
        )
        recordAudit({
          actor: req.user!,
          action: `SAMPLE_${body.status.toUpperCase().replace(/\s+/g, '_')}`,
          entityType: 'Sample',
          entityId: sample.sample_code,
          summary: `Changed sample ${sample.sample_code} status from ${sample.status} to ${body.status}.`,
          before: { status: sample.status },
          after: { status: body.status },
          reason: body.reason,
        })
      })
      res.json({ sample: db.prepare('SELECT * FROM samples WHERE id = ?').get(id) })
    } catch (err) {
      handleError(res, err)
    }
  }
)

samplesRouter.get('/api/samples/:id/coa', requireAuth, (req, res) => {
  try {
    const id = Number(req.params.id)
    const sample = db.prepare('SELECT * FROM samples WHERE id = ?').get(id) as
      | { sample_code: string; coa_print_count: number; coa_status: string | null }
      | undefined
    if (!sample) {
      res.status(404).json({ error: 'Sample not found' })
      return
    }
    const tests = db.prepare('SELECT * FROM sample_tests WHERE sample_id = ? ORDER BY id ASC').all(id)
    const signatures = db
      .prepare("SELECT * FROM e_signatures WHERE entity_type = 'Sample' AND entity_id = ? ORDER BY id DESC")
      .all(sample.sample_code)
    const printLogs = db
      .prepare('SELECT * FROM coa_print_logs WHERE sample_id = ? ORDER BY copy_number DESC')
      .all(id)
    res.json({
      company: {
        name: 'Helios BioPharma Ltd.',
        facility: 'Quality Control & Analytical Sciences — Site 01',
        address: '1400 Innovation Parkway, Cairo Biotech Zone, EG',
        accreditation: 'ISO/IEC 17025:2017 · GMP / 21 CFR Part 11 Compliant',
      },
      sample,
      tests,
      signatures,
      printLogs,
      watermark_label:
        printLogs.length > 0
          ? (printLogs[0] as { watermark_label: string }).watermark_label
          : 'DRAFT — NOT RELEASED',
      generatedAt: new Date().toISOString(),
    })
  } catch (err) {
    handleError(res, err)
  }
})
