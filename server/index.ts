import bcrypt from 'bcryptjs'
import cors from 'cors'
import express from 'express'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { z } from 'zod'
import {
  ALL_ROLES,
  ROLE_REGISTRY,
  requireAuth,
  requireRole,
  signToken,
  type UserRole,
} from './auth.js'
import { recordAudit, verifyAuditChain } from './compliance.js'
import { computeEquipmentStatus, computeReagentStatus, db, initSchema, runInTransaction } from './db.js'
import { dispositionRouter } from './routes/disposition.js'
import { emRouter } from './routes/em.js'
import { investigationsRouter } from './routes/investigations.js'
import { rabsRouter } from './routes/rabs.js'
import { samplesRouter } from './routes/samples.js'
import { sapRouter } from './routes/sap.js'
import { stabilityRouter } from './routes/stability.js'
import { testsRouter } from './routes/tests.js'
import { seedDatabase } from './seed.js'
import { handleError, todayIsoDate } from './utils.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
initSchema()
seedDatabase(false)

export function createApp() {
  const app = express()
  app.use(cors())
  app.use(express.json({ limit: '2mb' }))

  // Health check
  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', service: 'PharmaLIMS API', timestamp: new Date().toISOString() })
  })

  // ==================== AUTH, RBAC & USERS ====================

  app.get('/api/rbac/roles', (_req, res) => {
    res.json({ roles: Object.values(ROLE_REGISTRY) })
  })

  app.post('/api/auth/login', (req, res) => {
    try {
      const body = z
        .object({
          email: z.string().email(),
          password: z.string().min(1),
        })
        .parse(req.body)

      const user = db
        .prepare(
          'SELECT id, email, full_name, role, department, title, password_hash, active FROM users WHERE lower(email) = lower(?)'
        )
        .get(body.email) as
        | {
            id: number
            email: string
            full_name: string
            role: UserRole
            department: string
            title: string
            password_hash: string
            active: number
          }
        | undefined

      if (!user || !user.active || !bcrypt.compareSync(body.password, user.password_hash)) {
        res.status(401).json({ error: 'Invalid email or password.' })
        return
      }

      const authUser = {
        id: user.id,
        email: user.email,
        full_name: user.full_name,
        role: user.role,
        department: user.department,
        title: user.title,
      }
      const token = signToken(authUser)
      recordAudit({
        actor: authUser,
        action: 'USER_LOGIN',
        entityType: 'Session',
        entityId: String(user.id),
        summary: `${user.full_name} (${user.role}) authenticated to PharmaLIMS.`,
      })
      res.json({ token, user: authUser })
    } catch (err) {
      handleError(res, err)
    }
  })

  app.get('/api/auth/me', requireAuth, (req, res) => {
    res.json({ user: req.user })
  })

  app.get('/api/users', requireAuth, (_req, res) => {
    const users = db
      .prepare(
        'SELECT id, email, full_name, role, department, title, active, created_at FROM users ORDER BY id ASC'
      )
      .all()
    res.json({ users })
  })

  app.post('/api/users', requireAuth, requireRole('ADMIN'), (req, res) => {
    try {
      const body = z
        .object({
          email: z.string().email(),
          full_name: z.string().min(2),
          role: z.enum(ALL_ROLES),
          department: z.string().min(2),
          title: z.string().min(2),
          password: z.string().min(8),
          reason: z.string().optional(),
        })
        .parse(req.body)

      const existing = db
        .prepare('SELECT id FROM users WHERE lower(email) = lower(?)')
        .get(body.email)
      if (existing) {
        res.status(409).json({ error: 'A user with this email already exists.' })
        return
      }

      const now = new Date().toISOString()
      const hash = bcrypt.hashSync(body.password, 10)
      const result = db
        .prepare(`
          INSERT INTO users (email, full_name, role, department, title, password_hash, active, created_at)
          VALUES (?, ?, ?, ?, ?, ?, 1, ?)
        `)
        .run(body.email, body.full_name, body.role, body.department, body.title, hash, now)

      const created = db
        .prepare(
          'SELECT id, email, full_name, role, department, title, active, created_at FROM users WHERE id = ?'
        )
        .get(Number(result.lastInsertRowid))

      recordAudit({
        actor: req.user!,
        action: 'USER_CREATED',
        entityType: 'User',
        entityId: String(result.lastInsertRowid),
        summary: `Created user ${body.full_name} (${body.email}) with role ${body.role}.`,
        after: { email: body.email, role: body.role, department: body.department },
        reason: body.reason || 'Admin user provisioning',
      })
      res.status(201).json({ user: created })
    } catch (err) {
      handleError(res, err)
    }
  })

  app.patch('/api/users/:id', requireAuth, requireRole('ADMIN'), (req, res) => {
    try {
      const id = Number(req.params.id)
      const body = z
        .object({
          role: z.enum(ALL_ROLES).optional(),
          active: z.boolean().optional(),
          department: z.string().min(2).optional(),
          title: z.string().min(2).optional(),
          reason: z.string().optional(),
        })
        .parse(req.body)

      const before = db
        .prepare('SELECT id, email, full_name, role, department, title, active FROM users WHERE id = ?')
        .get(id) as Record<string, unknown> | undefined
      if (!before) {
        res.status(404).json({ error: 'User not found' })
        return
      }

      // US-010 Edge Case 8 / SoD-06: Admin cannot self-deactivate
      if (id === req.user!.id && body.active === false) {
        recordAudit({
          actor: req.user!,
          action: 'ADMIN_SELF_DEACTIVATE_BLOCKED',
          entityType: 'User',
          entityId: String(id),
          summary: `Blocked self-deactivation attempt by ADMIN ${req.user!.email}.`,
          reason: 'SoD-06: Active system administrator cannot deactivate their own account.',
        })
        res.status(400).json({
          error: 'Cannot deactivate your own active administrator account (SoD-06).',
          code: 'ADMIN_SELF_DEACTIVATE_BLOCKED',
        })
        return
      }

      const newRole = body.role ?? (before.role as string)
      const newActive = body.active !== undefined ? (body.active ? 1 : 0) : (before.active as number)
      const newDept = body.department ?? (before.department as string)
      const newTitle = body.title ?? (before.title as string)

      db.prepare('UPDATE users SET role = ?, active = ?, department = ?, title = ? WHERE id = ?').run(
        newRole,
        newActive,
        newDept,
        newTitle,
        id
      )

      const after = db
        .prepare(
          'SELECT id, email, full_name, role, department, title, active, created_at FROM users WHERE id = ?'
        )
        .get(id)

      recordAudit({
        actor: req.user!,
        action: 'USER_UPDATED',
        entityType: 'User',
        entityId: String(id),
        summary: `Updated account ${before.email}: role=${newRole}, active=${Boolean(newActive)}.`,
        before,
        after,
        reason: body.reason || 'Admin user maintenance',
      })
      res.json({ user: after })
    } catch (err) {
      handleError(res, err)
    }
  })

  // ==================== DASHBOARD ====================

  app.get('/api/dashboard', requireAuth, (_req, res) => {
    const sampleCounts = db
      .prepare('SELECT status, COUNT(*) as count FROM samples GROUP BY status')
      .all() as Array<{ status: string; count: number }>

    const totalSamples = (db.prepare('SELECT COUNT(*) as c FROM samples').get() as { c: number }).c
    const pendingQa = (
      db.prepare("SELECT COUNT(*) as c FROM samples WHERE status = 'Pending QA'").get() as { c: number }
    ).c
    const quarantined = (
      db.prepare("SELECT COUNT(*) as c FROM samples WHERE status = 'Quarantined'").get() as { c: number }
    ).c
    const released = (
      db.prepare("SELECT COUNT(*) as c FROM samples WHERE status = 'Released'").get() as { c: number }
    ).c
    const openTests = (
      db
        .prepare("SELECT COUNT(*) as c FROM sample_tests WHERE status IN ('Assigned', 'In Progress', 'Submitted') AND is_invalidated = 0")
        .get() as { c: number }
    ).c
    const failedTests = (
      db.prepare("SELECT COUNT(*) as c FROM sample_tests WHERE pass_fail = 'Fail' AND is_invalidated = 0").get() as {
        c: number
      }
    ).c
    const openOos = (
      db.prepare("SELECT COUNT(*) as c FROM investigations WHERE status != 'Closed' AND record_type = 'OOS'").get() as {
        c: number
      }
    ).c
    const openInvestigations = (
      db.prepare("SELECT COUNT(*) as c FROM investigations WHERE status != 'Closed'").get() as { c: number }
    ).c
    const sapLotsActive = (
      db.prepare("SELECT COUNT(*) as c FROM sap_inspection_lots WHERE sap_status IN ('CRTD', 'REL', 'INSP')").get() as {
        c: number
      }
    ).c
    const rabsLocked = (
      db.prepare("SELECT COUNT(*) as c FROM rabs_units WHERE status = 'Locked - Deviation'").get() as { c: number }
    ).c
    const emExcursions = (
      db.prepare("SELECT COUNT(*) as c FROM em_readings WHERE excursion_status = 'Action'").get() as { c: number }
    ).c
    const openChangeControls = (
      db.prepare("SELECT COUNT(*) as c FROM change_controls WHERE status != 'Closed'").get() as { c: number }
    ).c
    const today = todayIsoDate()
    const apsAlerts = (
      db
        .prepare(`
          SELECT COUNT(*) as c FROM rabs_units u
          WHERE NOT EXISTS (
            SELECT 1 FROM rabs_aps_runs a
            WHERE a.rabs_unit_id = u.id AND a.result = 'Pass' AND a.approved_at IS NOT NULL AND a.valid_until >= ?
          )
        `)
        .get(today) as { c: number }
    ).c

    const reagentAlerts = db
      .prepare(
        "SELECT id, item_code, name, quantity, min_threshold, unit, expiry_date, status FROM reagents WHERE status IN ('Low Stock', 'Expiring Soon', 'Expired') ORDER BY CASE status WHEN 'Expired' THEN 1 WHEN 'Low Stock' THEN 2 ELSE 3 END LIMIT 6"
      )
      .all()

    const equipmentAlerts = db
      .prepare(
        "SELECT id, asset_code, name, status, next_calibration_due, location FROM equipment WHERE status != 'Operational' ORDER BY next_calibration_due ASC LIMIT 6"
      )
      .all()

    const upcomingPulls = db
      .prepare(`
        SELECT p.id, p.timepoint_label, p.scheduled_date, p.status,
               s.study_code, s.product_name, s.batch_number, s.condition, s.chamber_code
        FROM stability_pulls p
        JOIN stability_studies s ON s.id = p.study_id
        WHERE p.status IN ('Scheduled', 'Due Soon', 'Overdue', 'In Testing')
        ORDER BY p.scheduled_date ASC
        LIMIT 6
      `)
      .all()

    const recentAudit = db
      .prepare(
        'SELECT id, timestamp, user_name, user_role, action, entity_type, entity_id, summary FROM audit_logs ORDER BY id DESC LIMIT 8'
      )
      .all()

    const prioritySamples = db
      .prepare(`
        SELECT s.id, s.sample_code, s.product_name, s.batch_number, s.sample_type,
               s.priority, s.status, s.due_date, s.is_sterile,
               (SELECT COUNT(*) FROM sample_tests t WHERE t.sample_id = s.id AND t.is_invalidated = 0) as test_total,
               (SELECT COUNT(*) FROM sample_tests t WHERE t.sample_id = s.id AND t.status IN ('Verified', 'Force-Completed') AND t.is_invalidated = 0) as test_verified
        FROM samples s
        WHERE s.status NOT IN ('Released', 'Rejected')
        ORDER BY CASE s.priority WHEN 'Critical' THEN 1 WHEN 'Urgent' THEN 2 ELSE 3 END, s.due_date ASC
        LIMIT 6
      `)
      .all()

    const chainCheck = verifyAuditChain()

    res.json({
      kpis: {
        totalSamples,
        pendingQa,
        quarantined,
        released,
        openTests,
        failedTests,
        openOos,
        openInvestigations,
        sapLotsActive,
        sapLotsOpen: sapLotsActive,
        rabsLocked,
        emExcursions,
        openChangeControls,
        apsAlerts,
        equipmentDue: equipmentAlerts.length,
        reagentAlerts: reagentAlerts.length,
        auditIntegrity: chainCheck.valid,
        auditCount: chainCheck.totalEntries,
      },
      sampleCounts,
      reagentAlerts,
      equipmentAlerts,
      upcomingPulls,
      recentAudit,
      prioritySamples,
    })
  })

  // ==================== SPECIFICATIONS ====================

  app.get('/api/specs', requireAuth, (req, res) => {
    const product = req.query.product as string | undefined
    const rows = product
      ? db
          .prepare('SELECT * FROM test_specifications WHERE active = 1 AND product_name = ? ORDER BY id ASC')
          .all(product)
      : db
          .prepare('SELECT * FROM test_specifications WHERE active = 1 ORDER BY product_name ASC, id ASC')
          .all()
    res.json({ specs: rows })
  })

  app.post('/api/specs', requireAuth, requireRole('ADMIN', 'QA_MANAGER'), (req, res) => {
    try {
      const body = z
        .object({
          product_name: z.string().min(2),
          test_name: z.string().min(2),
          method_code: z.string().min(2),
          category: z.enum(['Assay', 'Impurities', 'Physical', 'Dissolution', 'Microbiology', 'Identity']),
          parameter_type: z.enum(['Numeric', 'Text']),
          min_limit: z.number().nullable().optional(),
          max_limit: z.number().nullable().optional(),
          unit: z.string().optional(),
          expected_text: z.string().nullable().optional(),
          sap_mic_code: z.string().nullable().optional(),
          catalog_codes_json: z.string().nullable().optional(),
          formula_expr: z.string().nullable().optional(),
          depends_on_mics_json: z.string().nullable().optional(),
          is_mandatory: z.boolean().default(true),
        })
        .parse(req.body)

      const result = db
        .prepare(`
          INSERT INTO test_specifications (
            product_name, test_name, method_code, category, parameter_type,
            min_limit, max_limit, unit, expected_text, active,
            sap_mic_code, catalog_codes_json, formula_expr, depends_on_mics_json, is_mandatory
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
        `)
        .run(
          body.product_name,
          body.test_name,
          body.method_code,
          body.category,
          body.parameter_type,
          body.min_limit ?? null,
          body.max_limit ?? null,
          body.unit ?? '',
          body.expected_text ?? null,
          body.sap_mic_code ?? null,
          body.catalog_codes_json ?? null,
          body.formula_expr ?? null,
          body.depends_on_mics_json ?? null,
          body.is_mandatory ? 1 : 0
        )
      const spec = db
        .prepare('SELECT * FROM test_specifications WHERE id = ?')
        .get(Number(result.lastInsertRowid))
      recordAudit({
        actor: req.user!,
        action: 'SPEC_CREATED',
        entityType: 'Specification',
        entityId: String(result.lastInsertRowid),
        summary: `Created specification "${body.test_name}" for ${body.product_name} (${body.method_code}).`,
        after: spec,
      })
      res.status(201).json({ spec })
    } catch (err) {
      handleError(res, err)
    }
  })

  // ==================== MODULAR ROUTERS (US-001 through US-010) ====================
  app.use(sapRouter)
  app.use(samplesRouter)
  app.use(testsRouter)
  app.use(investigationsRouter)
  app.use(rabsRouter)
  app.use(emRouter)
  app.use(stabilityRouter)
  app.use(dispositionRouter)

  // ==================== REAGENTS & REFERENCE STANDARDS ====================

  app.get('/api/reagents', requireAuth, (req, res) => {
    const { category, status, q } = req.query as { category?: string; status?: string; q?: string }
    const where: string[] = []
    const params: string[] = []
    if (category && category !== 'All') {
      where.push('category = ?')
      params.push(category)
    }
    if (status && status !== 'All') {
      where.push('status = ?')
      params.push(status)
    }
    if (q && q.trim()) {
      where.push('(item_code LIKE ? OR name LIKE ? OR cas_number LIKE ? OR lot_number LIKE ?)')
      const like = `%${q.trim()}%`
      params.push(like, like, like, like)
    }
    const reagents = db
      .prepare(`
        SELECT * FROM reagents ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY CASE status WHEN 'Expired' THEN 1 WHEN 'Low Stock' THEN 2 WHEN 'Expiring Soon' THEN 3 ELSE 4 END, item_code ASC
      `)
      .all(...params)
    res.json({ reagents })
  })

  app.post(
    '/api/reagents',
    requireAuth,
    requireRole('ADMIN', 'QA_MANAGER', 'ANALYST', 'MICROBIOLOGIST'),
    (req, res) => {
      try {
        const body = z
          .object({
            name: z.string().min(2),
            category: z.enum([
              'Reference Standard',
              'HPLC Solvent',
              'Chemical Reagent',
              'Buffer / Solution',
              'Micro Media',
            ]),
            cas_number: z.string().optional(),
            lot_number: z.string().min(1),
            vendor: z.string().min(1),
            purity_potency: z.string().optional(),
            quantity: z.number().nonnegative(),
            min_threshold: z.number().nonnegative(),
            unit: z.string().min(1),
            storage_condition: z.string().min(2),
            location: z.string().min(2),
            expiry_date: z.string().min(8),
            notes: z.string().optional(),
          })
          .parse(req.body)

        const prefix = body.category === 'Reference Standard' ? 'REF' : 'RGT'
        const codeRows = db
          .prepare('SELECT item_code FROM reagents WHERE item_code LIKE ?')
          .all(`${prefix}-%`) as Array<{ item_code: string }>
        let maxN = 0
        for (const r of codeRows) {
          const n = Number.parseInt(r.item_code.split('-')[1] || '0', 10)
          if (n > maxN) maxN = n
        }
        const itemCode = `${prefix}-${String(maxN + 1).padStart(4, '0')}`
        const status = computeReagentStatus(body.quantity, body.min_threshold, body.expiry_date)
        const now = new Date().toISOString()

        const id = runInTransaction(() => {
          const r = db
            .prepare(`
              INSERT INTO reagents (
                item_code, name, category, cas_number, lot_number, vendor, purity_potency,
                quantity, min_threshold, unit, storage_condition, location, opened_date,
                expiry_date, status, notes, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `)
            .run(
              itemCode,
              body.name,
              body.category,
              body.cas_number || 'N/A',
              body.lot_number,
              body.vendor,
              body.purity_potency || '',
              body.quantity,
              body.min_threshold,
              body.unit,
              body.storage_condition,
              body.location,
              now.slice(0, 10),
              body.expiry_date,
              status,
              body.notes || null,
              now
            )
          const rId = Number(r.lastInsertRowid)
          db.prepare(`
            INSERT INTO reagent_logs (reagent_id, action, delta, balance_after, reference_code, notes, user_id, user_name, timestamp)
            VALUES (?, 'Received', ?, ?, ?, 'Initial inventory receipt', ?, ?, ?)
          `).run(rId, body.quantity, body.quantity, body.lot_number, req.user!.id, req.user!.full_name, now)

          recordAudit({
            actor: req.user!,
            action: 'REAGENT_ADDED',
            entityType: 'Reagent',
            entityId: itemCode,
            summary: `Received ${body.quantity} ${body.unit} of ${body.name} (Lot ${body.lot_number}).`,
            after: { item_code: itemCode, status, expiry_date: body.expiry_date },
          })
          return rId
        })

        res.status(201).json({ reagent: db.prepare('SELECT * FROM reagents WHERE id = ?').get(id) })
      } catch (err) {
        handleError(res, err)
      }
    }
  )

  app.post(
    '/api/reagents/:id/adjust',
    requireAuth,
    requireRole('ADMIN', 'QA_MANAGER', 'ANALYST', 'MICROBIOLOGIST'),
    (req, res) => {
      try {
        const id = Number(req.params.id)
        const body = z
          .object({
            action: z.enum(['Received', 'Consumed', 'Adjusted', 'Quarantined']),
            amount: z.number().nonnegative(),
            reference_code: z.string().optional(),
            notes: z.string().min(2),
          })
          .parse(req.body)

        const item = db.prepare('SELECT * FROM reagents WHERE id = ?').get(id) as
          | {
              id: number
              item_code: string
              name: string
              quantity: number
              min_threshold: number
              unit: string
              expiry_date: string
              status: string
            }
          | undefined
        if (!item) {
          res.status(404).json({ error: 'Reagent not found' })
          return
        }

        let delta = 0
        let newQty = item.quantity
        let overrideStatus: string | undefined = item.status === 'Quarantined' ? 'Quarantined' : undefined
        if (body.action === 'Received') {
          delta = body.amount
          newQty = +(item.quantity + body.amount).toFixed(3)
        } else if (body.action === 'Consumed') {
          if (body.amount > item.quantity) {
            res.status(400).json({
              error: `Cannot consume ${body.amount} ${item.unit}; only ${item.quantity} ${item.unit} available.`,
            })
            return
          }
          delta = -body.amount
          newQty = +(item.quantity - body.amount).toFixed(3)
        } else if (body.action === 'Adjusted') {
          delta = +(body.amount - item.quantity).toFixed(3)
          newQty = +body.amount.toFixed(3)
        } else if (body.action === 'Quarantined') {
          overrideStatus = 'Quarantined'
        }

        const newStatus = computeReagentStatus(newQty, item.min_threshold, item.expiry_date, overrideStatus)
        const now = new Date().toISOString()

        runInTransaction(() => {
          db.prepare('UPDATE reagents SET quantity = ?, status = ?, updated_at = ? WHERE id = ?').run(
            newQty,
            newStatus,
            now,
            id
          )
          db.prepare(`
            INSERT INTO reagent_logs (reagent_id, action, delta, balance_after, reference_code, notes, user_id, user_name, timestamp)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(id, body.action, delta, newQty, body.reference_code || null, body.notes, req.user!.id, req.user!.full_name, now)

          recordAudit({
            actor: req.user!,
            action: `REAGENT_${body.action.toUpperCase()}`,
            entityType: 'Reagent',
            entityId: item.item_code,
            summary: `${body.action} ${item.name} (${item.item_code}): ${item.quantity} → ${newQty} ${item.unit} (${newStatus}).`,
            before: { quantity: item.quantity, status: item.status },
            after: { quantity: newQty, status: newStatus },
            reason: body.notes,
          })
        })

        res.json({
          reagent: db.prepare('SELECT * FROM reagents WHERE id = ?').get(id),
          logs: db.prepare('SELECT * FROM reagent_logs WHERE reagent_id = ? ORDER BY id DESC LIMIT 20').all(id),
        })
      } catch (err) {
        handleError(res, err)
      }
    }
  )

  app.get('/api/reagents/:id/logs', requireAuth, (req, res) => {
    const id = Number(req.params.id)
    const logs = db
      .prepare('SELECT * FROM reagent_logs WHERE reagent_id = ? ORDER BY id DESC LIMIT 50')
      .all(id)
    res.json({ logs })
  })

  // ==================== EQUIPMENT & CALIBRATION ====================

  app.get('/api/equipment', requireAuth, (_req, res) => {
    const equipment = db
      .prepare(`
        SELECT * FROM equipment
        ORDER BY CASE status WHEN 'Out of Service' THEN 1 WHEN 'Due Calibration' THEN 2 WHEN 'In Maintenance' THEN 3 ELSE 4 END, asset_code ASC
      `)
      .all()
    res.json({ equipment })
  })

  app.post('/api/equipment', requireAuth, requireRole('ADMIN', 'QA_MANAGER'), (req, res) => {
    try {
      const body = z
        .object({
          asset_code: z.string().min(2),
          name: z.string().min(2),
          manufacturer: z.string().min(1),
          model: z.string().min(1),
          serial_number: z.string().min(1),
          location: z.string().min(2),
          category: z.enum([
            'Chromatography',
            'Spectroscopy',
            'Balance',
            'Dissolution',
            'Stability Chamber',
            'pH / Conductivity',
            'Microbiology',
            'RABS / Isolator',
            'Glove Leak Tester',
            'Particle Counter',
            'Air Sampler',
          ]),
          last_calibrated_at: z.string().min(8),
          next_calibration_due: z.string().min(8),
          calibration_interval_days: z.number().int().positive().default(180),
          responsible_owner: z.string().min(2),
          notes: z.string().optional(),
        })
        .parse(req.body)

      const status = computeEquipmentStatus(body.next_calibration_due, 'Operational')
      const now = new Date().toISOString()
      const r = db
        .prepare(`
          INSERT INTO equipment (
            asset_code, name, manufacturer, model, serial_number, location, category,
            status, last_calibrated_at, next_calibration_due, last_pm_at, next_pm_due,
            calibration_interval_days, responsible_owner, notes, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          body.asset_code.toUpperCase(),
          body.name,
          body.manufacturer,
          body.model,
          body.serial_number,
          body.location,
          body.category,
          status,
          body.last_calibrated_at,
          body.next_calibration_due,
          body.last_calibrated_at,
          body.next_calibration_due,
          body.calibration_interval_days,
          body.responsible_owner,
          body.notes || null,
          now
        )
      const created = db.prepare('SELECT * FROM equipment WHERE id = ?').get(Number(r.lastInsertRowid))
      recordAudit({
        actor: req.user!,
        action: 'EQUIPMENT_REGISTERED',
        entityType: 'Equipment',
        entityId: body.asset_code.toUpperCase(),
        summary: `Registered instrument ${body.asset_code.toUpperCase()} — ${body.name}.`,
        after: created,
      })
      res.status(201).json({ equipment: created })
    } catch (err) {
      handleError(res, err)
    }
  })

  app.get('/api/equipment/:id/logs', requireAuth, (req, res) => {
    const id = Number(req.params.id)
    const logs = db
      .prepare('SELECT * FROM equipment_logs WHERE equipment_id = ? ORDER BY performed_at DESC, id DESC')
      .all(id)
    res.json({ logs })
  })

  app.post(
    '/api/equipment/:id/logs',
    requireAuth,
    requireRole('ADMIN', 'QA_MANAGER', 'ANALYST', 'MICROBIOLOGIST'),
    (req, res) => {
      try {
        const id = Number(req.params.id)
        const body = z
          .object({
            log_type: z.enum([
              'Calibration',
              'Preventive Maintenance',
              'Repair',
              'Qualification (IQ/OQ/PQ)',
              'Usage Check',
            ]),
            performed_at: z.string().min(8),
            performed_by: z.string().min(2),
            result: z.enum(['Pass', 'Pass with Adjustment', 'Fail', 'Completed']),
            certificate_ref: z.string().optional(),
            next_due_date: z.string().optional(),
            notes: z.string().min(2),
          })
          .parse(req.body)

        const eq = db.prepare('SELECT * FROM equipment WHERE id = ?').get(id) as
          | {
              id: number
              asset_code: string
              status: string
              calibration_interval_days: number
              next_calibration_due: string
              next_pm_due: string
            }
          | undefined
        if (!eq) {
          res.status(404).json({ error: 'Equipment not found' })
          return
        }

        const now = new Date().toISOString()
        runInTransaction(() => {
          db.prepare(`
            INSERT INTO equipment_logs (
              equipment_id, log_type, performed_at, performed_by, result,
              certificate_ref, next_due_date, notes, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            id,
            body.log_type,
            body.performed_at,
            body.performed_by,
            body.result,
            body.certificate_ref || null,
            body.next_due_date || null,
            body.notes,
            now
          )

          let newStatus = eq.status
          let nextCal = eq.next_calibration_due
          let nextPm = eq.next_pm_due

          if (body.log_type === 'Calibration' || body.log_type === 'Qualification (IQ/OQ/PQ)') {
            if (body.result === 'Fail') {
              newStatus = 'Out of Service'
            } else {
              const computedNext =
                body.next_due_date ||
                (() => {
                  const d = new Date(body.performed_at)
                  d.setDate(d.getDate() + eq.calibration_interval_days)
                  return d.toISOString().slice(0, 10)
                })()
              nextCal = computedNext
              newStatus = computeEquipmentStatus(nextCal, 'Operational')
              db.prepare('UPDATE equipment SET last_calibrated_at = ?, next_calibration_due = ? WHERE id = ?').run(
                body.performed_at,
                nextCal,
                id
              )
            }
          } else if (body.log_type === 'Preventive Maintenance') {
            if (body.next_due_date) nextPm = body.next_due_date
            db.prepare('UPDATE equipment SET last_pm_at = ?, next_pm_due = ? WHERE id = ?').run(
              body.performed_at,
              nextPm,
              id
            )
            if (eq.status === 'In Maintenance' && body.result !== 'Fail') {
              newStatus = computeEquipmentStatus(eq.next_calibration_due, 'Operational')
            }
          }

          db.prepare('UPDATE equipment SET status = ?, updated_at = ? WHERE id = ?').run(newStatus, now, id)

          recordAudit({
            actor: req.user!,
            action: 'EQUIPMENT_LOGGED',
            entityType: 'Equipment',
            entityId: eq.asset_code,
            summary: `Logged ${body.log_type} (${body.result}) on ${eq.asset_code}. Status: ${newStatus}.`,
            before: { status: eq.status },
            after: { status: newStatus, next_calibration_due: nextCal, certificate_ref: body.certificate_ref },
            reason: body.notes,
          })
        })

        res.json({
          equipment: db.prepare('SELECT * FROM equipment WHERE id = ?').get(id),
          logs: db
            .prepare('SELECT * FROM equipment_logs WHERE equipment_id = ? ORDER BY performed_at DESC, id DESC')
            .all(id),
        })
      } catch (err) {
        handleError(res, err)
      }
    }
  )

  // ==================== AUDIT TRAILS & E-SIGNATURES ====================

  app.get('/api/audit-logs', requireAuth, (req, res) => {
    const { entity_type, action, q, limit } = req.query as {
      entity_type?: string
      action?: string
      q?: string
      limit?: string
    }
    const where: string[] = []
    const params: (string | number)[] = []
    if (entity_type && entity_type !== 'All') {
      where.push('entity_type = ?')
      params.push(entity_type)
    }
    if (action && action !== 'All') {
      where.push('action LIKE ?')
      params.push(`%${action}%`)
    }
    if (q && q.trim()) {
      where.push('(summary LIKE ? OR entity_id LIKE ? OR user_name LIKE ?)')
      const like = `%${q.trim()}%`
      params.push(like, like, like)
    }
    const lim = Math.min(Number.parseInt(limit || '150', 10) || 150, 500)
    const logs = db
      .prepare(`
        SELECT * FROM audit_logs
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY id DESC LIMIT ?
      `)
      .all(...params, lim)

    res.json({ logs })
  })

  app.get('/api/audit-logs/verify', requireAuth, (_req, res) => {
    res.json(verifyAuditChain())
  })

  app.get('/api/e-signatures', requireAuth, (_req, res) => {
    const signatures = db.prepare('SELECT * FROM e_signatures ORDER BY id DESC LIMIT 200').all()
    res.json({ signatures })
  })

  // Serve built frontend in production
  const DIST_DIR = resolve(__dirname, '../dist')
  if (existsSync(DIST_DIR)) {
    app.use(express.static(DIST_DIR))
    app.get('/{*splat}', (_req, res) => {
      res.sendFile(resolve(DIST_DIR, 'index.html'))
    })
  }

  return app
}

export const app = createApp()

const isDirectRun =
  Boolean(process.argv[1]) && pathToFileURL(resolve(process.argv[1])).href === import.meta.url

if (isDirectRun) {
  const PORT = Number(process.env.PORT || 3001)
  app.listen(PORT, () => {
    console.log(`PharmaLIMS API listening on http://localhost:${PORT}`)
  })
}
