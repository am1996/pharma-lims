import bcrypt from 'bcryptjs'
import cors from 'cors'
import express, { type Request, type Response } from 'express'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { requireAuth, requireRole, signToken, verifyUserPassword, type UserRole } from './auth.js'
import { recordAudit, recordESignature, verifyAuditChain } from './compliance.js'
import { computeEquipmentStatus, computeReagentStatus, db, initSchema, runInTransaction } from './db.js'
import { seedDatabase } from './seed.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
initSchema()
seedDatabase(false)

const app = express()
app.use(cors())
app.use(express.json({ limit: '2mb' }))

function nextSequenceCode(table: string, col: string, prefix: string): string {
  const year = new Date().getFullYear()
  const pattern = `${prefix}-${year}-%`
  const rows = db.prepare(`SELECT ${col} as code FROM ${table} WHERE ${col} LIKE ?`).all(pattern) as Array<{ code: string }>
  let maxNum = 0
  for (const r of rows) {
    const parts = r.code.split('-')
    const n = Number.parseInt(parts[parts.length - 1] || '0', 10)
    if (!Number.isNaN(n) && n > maxNum) maxNum = n
  }
  const pad = prefix === 'SMP' || prefix === 'COA' ? 4 : 3
  return `${prefix}-${year}-${String(maxNum + 1).padStart(pad, '0')}`
}

function handleError(res: Response, err: unknown): void {
  if (err instanceof z.ZodError) {
    res.status(400).json({ error: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') })
    return
  }
  const message = err instanceof Error ? err.message : 'Internal server error'
  console.error('[API Error]', err)
  res.status(500).json({ error: message })
}

// Health check
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', service: 'PharmaLIMS API', timestamp: new Date().toISOString() })
})

// ==================== AUTH & USERS ====================

app.post('/api/auth/login', (req, res) => {
  try {
    const body = z.object({
      email: z.string().email(),
      password: z.string().min(1),
    }).parse(req.body)

    const user = db.prepare(
      'SELECT id, email, full_name, role, department, title, password_hash, active FROM users WHERE lower(email) = lower(?)'
    ).get(body.email) as {
      id: number
      email: string
      full_name: string
      role: UserRole
      department: string
      title: string
      password_hash: string
      active: number
    } | undefined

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
  const users = db.prepare(
    'SELECT id, email, full_name, role, department, title, active, created_at FROM users ORDER BY id ASC'
  ).all()
  res.json({ users })
})

app.post('/api/users', requireAuth, requireRole('ADMIN'), (req, res) => {
  try {
    const body = z.object({
      email: z.string().email(),
      full_name: z.string().min(2),
      role: z.enum(['ADMIN', 'QA_MANAGER', 'ANALYST', 'VIEWER']),
      department: z.string().min(2),
      title: z.string().min(2),
      password: z.string().min(8),
    }).parse(req.body)

    const existing = db.prepare('SELECT id FROM users WHERE lower(email) = lower(?)').get(body.email)
    if (existing) {
      res.status(409).json({ error: 'A user with this email already exists.' })
      return
    }

    const now = new Date().toISOString()
    const hash = bcrypt.hashSync(body.password, 10)
    const result = db.prepare(`
      INSERT INTO users (email, full_name, role, department, title, password_hash, active, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?)
    `).run(body.email, body.full_name, body.role, body.department, body.title, hash, now)

    const created = db.prepare(
      'SELECT id, email, full_name, role, department, title, active, created_at FROM users WHERE id = ?'
    ).get(Number(result.lastInsertRowid))

    recordAudit({
      actor: req.user!,
      action: 'USER_CREATED',
      entityType: 'User',
      entityId: String(result.lastInsertRowid),
      summary: `Created user ${body.full_name} (${body.email}) with role ${body.role}.`,
      after: { email: body.email, role: body.role, department: body.department },
    })
    res.status(201).json({ user: created })
  } catch (err) {
    handleError(res, err)
  }
})

app.patch('/api/users/:id', requireAuth, requireRole('ADMIN'), (req, res) => {
  try {
    const id = Number(req.params.id)
    const body = z.object({
      role: z.enum(['ADMIN', 'QA_MANAGER', 'ANALYST', 'VIEWER']).optional(),
      active: z.boolean().optional(),
      department: z.string().min(2).optional(),
      title: z.string().min(2).optional(),
    }).parse(req.body)

    const before = db.prepare(
      'SELECT id, email, full_name, role, department, title, active FROM users WHERE id = ?'
    ).get(id) as Record<string, unknown> | undefined
    if (!before) {
      res.status(404).json({ error: 'User not found' })
      return
    }

    const newRole = body.role ?? (before.role as string)
    const newActive = body.active !== undefined ? (body.active ? 1 : 0) : (before.active as number)
    const newDept = body.department ?? (before.department as string)
    const newTitle = body.title ?? (before.title as string)

    db.prepare('UPDATE users SET role = ?, active = ?, department = ?, title = ? WHERE id = ?')
      .run(newRole, newActive, newDept, newTitle, id)

    const after = db.prepare(
      'SELECT id, email, full_name, role, department, title, active, created_at FROM users WHERE id = ?'
    ).get(id)

    recordAudit({
      actor: req.user!,
      action: 'USER_UPDATED',
      entityType: 'User',
      entityId: String(id),
      summary: `Updated account ${before.email}: role=${newRole}, active=${Boolean(newActive)}.`,
      before,
      after,
    })
    res.json({ user: after })
  } catch (err) {
    handleError(res, err)
  }
})

// ==================== DASHBOARD ====================

app.get('/api/dashboard', requireAuth, (_req, res) => {
  const sampleCounts = db.prepare(
    'SELECT status, COUNT(*) as count FROM samples GROUP BY status'
  ).all() as Array<{ status: string; count: number }>

  const totalSamples = (db.prepare('SELECT COUNT(*) as c FROM samples').get() as { c: number }).c
  const pendingQa = (db.prepare("SELECT COUNT(*) as c FROM samples WHERE status = 'Pending QA'").get() as { c: number }).c
  const quarantined = (db.prepare("SELECT COUNT(*) as c FROM samples WHERE status = 'Quarantined'").get() as { c: number }).c
  const released = (db.prepare("SELECT COUNT(*) as c FROM samples WHERE status = 'Released'").get() as { c: number }).c
  const openTests = (db.prepare("SELECT COUNT(*) as c FROM sample_tests WHERE status IN ('Assigned', 'In Progress', 'Submitted')").get() as { c: number }).c
  const failedTests = (db.prepare("SELECT COUNT(*) as c FROM sample_tests WHERE pass_fail = 'Fail'").get() as { c: number }).c
  const openOos = (db.prepare("SELECT COUNT(*) as c FROM investigations WHERE status != 'Closed' AND record_type = 'OOS'").get() as { c: number }).c
  const openInvestigations = (db.prepare("SELECT COUNT(*) as c FROM investigations WHERE status != 'Closed'").get() as { c: number }).c

  const reagentAlerts = db.prepare(
    "SELECT id, item_code, name, quantity, min_threshold, unit, expiry_date, status FROM reagents WHERE status IN ('Low Stock', 'Expiring Soon', 'Expired') ORDER BY CASE status WHEN 'Expired' THEN 1 WHEN 'Low Stock' THEN 2 ELSE 3 END LIMIT 6"
  ).all()

  const equipmentAlerts = db.prepare(
    "SELECT id, asset_code, name, status, next_calibration_due, location FROM equipment WHERE status != 'Operational' ORDER BY next_calibration_due ASC LIMIT 6"
  ).all()

  const upcomingPulls = db.prepare(`
    SELECT p.id, p.timepoint_label, p.scheduled_date, p.status,
           s.study_code, s.product_name, s.batch_number, s.condition, s.chamber_code
    FROM stability_pulls p
    JOIN stability_studies s ON s.id = p.study_id
    WHERE p.status IN ('Scheduled', 'Due Soon', 'Overdue', 'In Testing')
    ORDER BY p.scheduled_date ASC
    LIMIT 6
  `).all()

  const recentAudit = db.prepare(
    'SELECT id, timestamp, user_name, user_role, action, entity_type, entity_id, summary FROM audit_logs ORDER BY id DESC LIMIT 8'
  ).all()

  const prioritySamples = db.prepare(`
    SELECT s.id, s.sample_code, s.product_name, s.batch_number, s.sample_type,
           s.priority, s.status, s.due_date,
           (SELECT COUNT(*) FROM sample_tests t WHERE t.sample_id = s.id) as test_total,
           (SELECT COUNT(*) FROM sample_tests t WHERE t.sample_id = s.id AND t.status = 'Verified') as test_verified
    FROM samples s
    WHERE s.status NOT IN ('Released', 'Rejected')
    ORDER BY CASE s.priority WHEN 'Critical' THEN 1 WHEN 'Urgent' THEN 2 ELSE 3 END, s.due_date ASC
    LIMIT 6
  `).all()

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
    ? db.prepare('SELECT * FROM test_specifications WHERE active = 1 AND product_name = ? ORDER BY id ASC').all(product)
    : db.prepare('SELECT * FROM test_specifications WHERE active = 1 ORDER BY product_name ASC, id ASC').all()
  res.json({ specs: rows })
})

app.post('/api/specs', requireAuth, requireRole('ADMIN', 'QA_MANAGER'), (req, res) => {
  try {
    const body = z.object({
      product_name: z.string().min(2),
      test_name: z.string().min(2),
      method_code: z.string().min(2),
      category: z.enum(['Assay', 'Impurities', 'Physical', 'Dissolution', 'Microbiology', 'Identity']),
      parameter_type: z.enum(['Numeric', 'Text']),
      min_limit: z.number().nullable().optional(),
      max_limit: z.number().nullable().optional(),
      unit: z.string().optional(),
      expected_text: z.string().nullable().optional(),
    }).parse(req.body)

    const result = db.prepare(`
      INSERT INTO test_specifications (
        product_name, test_name, method_code, category, parameter_type,
        min_limit, max_limit, unit, expected_text, active
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    `).run(
      body.product_name, body.test_name, body.method_code, body.category,
      body.parameter_type, body.min_limit ?? null, body.max_limit ?? null,
      body.unit ?? '', body.expected_text ?? null
    )
    const spec = db.prepare('SELECT * FROM test_specifications WHERE id = ?').get(Number(result.lastInsertRowid))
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

// ==================== SAMPLES & CHAIN OF CUSTODY ====================

app.get('/api/samples', requireAuth, (req, res) => {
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
    where.push('(s.sample_code LIKE ? OR s.product_name LIKE ? OR s.batch_number LIKE ? OR s.supplier_or_line LIKE ?)')
    const like = `%${q.trim()}%`
    params.push(like, like, like, like)
  }

  const sql = `
    SELECT s.*,
      (SELECT COUNT(*) FROM sample_tests t WHERE t.sample_id = s.id) as test_total,
      (SELECT COUNT(*) FROM sample_tests t WHERE t.sample_id = s.id AND t.status = 'Verified') as test_verified,
      (SELECT COUNT(*) FROM sample_tests t WHERE t.sample_id = s.id AND t.pass_fail = 'Fail') as test_failed
    FROM samples s
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY s.id DESC
  `
  const samples = db.prepare(sql).all(...params)
  res.json({ samples })
})

app.get('/api/samples/:id', requireAuth, (req, res) => {
  const id = Number(req.params.id)
  const sample = db.prepare('SELECT * FROM samples WHERE id = ?').get(id) as { sample_code: string } | undefined
  if (!sample) {
    res.status(404).json({ error: 'Sample not found' })
    return
  }
  const custody = db.prepare('SELECT * FROM custody_events WHERE sample_id = ? ORDER BY id ASC').all(id)
  const tests = db.prepare('SELECT * FROM sample_tests WHERE sample_id = ? ORDER BY id ASC').all(id)
  const signatures = db.prepare(
    "SELECT * FROM e_signatures WHERE entity_type = 'Sample' AND entity_id = ? ORDER BY id DESC"
  ).all(sample.sample_code)
  const investigations = db.prepare(
    'SELECT * FROM investigations WHERE related_sample_id = ? ORDER BY id DESC'
  ).all(id)

  res.json({ sample, custody, tests, signatures, investigations })
})

app.post('/api/samples', requireAuth, requireRole('ADMIN', 'QA_MANAGER', 'ANALYST'), (req, res) => {
  try {
    const body = z.object({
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
      assign_product_specs: z.boolean().default(true),
    }).parse(req.body)

    const sample = runInTransaction(() => {
      const code = nextSequenceCode('samples', 'sample_code', 'SMP')
      const now = new Date().toISOString()

      const resInsert = db.prepare(`
        INSERT INTO samples (
          sample_code, product_name, batch_number, sample_type, lot_size,
          quantity_received, unit, supplier_or_line, storage_condition, storage_location,
          priority, status, received_at, due_date, notes, created_by, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Received', ?, ?, ?, ?, ?)
      `).run(
        code, body.product_name, body.batch_number, body.sample_type, body.lot_size ?? '',
        body.quantity_received, body.unit, body.supplier_or_line, body.storage_condition,
        body.storage_location, body.priority, now, body.due_date, body.notes ?? null,
        req.user!.full_name, now
      )

      const sampleId = Number(resInsert.lastInsertRowid)
      db.prepare(`
        INSERT INTO custody_events (
          sample_id, event_type, from_location, to_location, handled_by_id,
          handled_by_name, condition_notes, timestamp
        ) VALUES (?, 'Received', ?, ?, ?, ?, ?, ?)
      `).run(
        sampleId, body.supplier_or_line, body.storage_location,
        req.user!.id, req.user!.full_name,
        `Sample logged (${body.quantity_received} ${body.unit}). ${body.notes || 'Seal intact.'}`,
        now
      )

      if (body.assign_product_specs) {
        const specs = db.prepare(
          'SELECT * FROM test_specifications WHERE active = 1 AND product_name = ?'
        ).all(body.product_name) as Array<{
          id: number; test_name: string; method_code: string; category: string;
          parameter_type: string; min_limit: number | null; max_limit: number | null;
          unit: string | null; expected_text: string | null
        }>
        const insertTest = db.prepare(`
          INSERT INTO sample_tests (
            sample_id, spec_id, test_name, method_code, category, parameter_type,
            min_limit, max_limit, unit, expected_text, pass_fail, status, analyst_id, analyst_name
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', 'Assigned', ?, ?)
        `)
        for (const sp of specs) {
          insertTest.run(
            sampleId, sp.id, sp.test_name, sp.method_code, sp.category,
            sp.parameter_type, sp.min_limit, sp.max_limit, sp.unit, sp.expected_text,
            req.user!.id, req.user!.full_name
          )
        }
      }

      recordAudit({
        actor: req.user!,
        action: 'SAMPLE_REGISTERED',
        entityType: 'Sample',
        entityId: code,
        summary: `Registered ${body.sample_type} sample ${code} for ${body.product_name} (Batch ${body.batch_number}).`,
        after: { sample_code: code, product_name: body.product_name, batch_number: body.batch_number },
      })

      return db.prepare('SELECT * FROM samples WHERE id = ?').get(sampleId)
    })

    res.status(201).json({ sample })
  } catch (err) {
    handleError(res, err)
  }
})

app.post('/api/samples/:id/custody', requireAuth, requireRole('ADMIN', 'QA_MANAGER', 'ANALYST'), (req, res) => {
  try {
    const id = Number(req.params.id)
    const body = z.object({
      event_type: z.enum(['Transferred', 'Checked Out', 'Returned', 'Storage Change', 'Disposed']),
      to_location: z.string().min(2),
      condition_notes: z.string().min(2),
    }).parse(req.body)

    const sample = db.prepare('SELECT * FROM samples WHERE id = ?').get(id) as
      | { id: number; sample_code: string; storage_location: string }
      | undefined
    if (!sample) {
      res.status(404).json({ error: 'Sample not found' })
      return
    }
    const now = new Date().toISOString()

    runInTransaction(() => {
      db.prepare(`
        INSERT INTO custody_events (
          sample_id, event_type, from_location, to_location, handled_by_id,
          handled_by_name, condition_notes, timestamp
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id, body.event_type, sample.storage_location, body.to_location,
        req.user!.id, req.user!.full_name, body.condition_notes, now
      )
      db.prepare('UPDATE samples SET storage_location = ?, updated_at = ? WHERE id = ?')
        .run(body.to_location, now, id)

      recordAudit({
        actor: req.user!,
        action: 'CUSTODY_TRANSFERRED',
        entityType: 'Sample',
        entityId: sample.sample_code,
        summary: `Custody ${body.event_type}: moved ${sample.sample_code} from "${sample.storage_location}" to "${body.to_location}".`,
        before: { storage_location: sample.storage_location },
        after: { storage_location: body.to_location },
        reason: body.condition_notes,
      })
    })

    const updated = db.prepare('SELECT * FROM samples WHERE id = ?').get(id)
    const custody = db.prepare('SELECT * FROM custody_events WHERE sample_id = ? ORDER BY id ASC').all(id)
    res.json({ sample: updated, custody })
  } catch (err) {
    handleError(res, err)
  }
})

app.patch('/api/samples/:id/status', requireAuth, requireRole('ADMIN', 'QA_MANAGER', 'ANALYST'), (req, res) => {
  try {
    const id = Number(req.params.id)
    const body = z.object({
      status: z.enum(['Registered', 'Received', 'In Testing', 'Pending QA', 'Quarantined', 'Rejected']),
      reason: z.string().min(2),
    }).parse(req.body)

    const sample = db.prepare('SELECT * FROM samples WHERE id = ?').get(id) as
      | { id: number; sample_code: string; status: string; storage_location: string }
      | undefined
    if (!sample) {
      res.status(404).json({ error: 'Sample not found' })
      return
    }
    if (body.status === 'Rejected' && !['ADMIN', 'QA_MANAGER'].includes(req.user!.role)) {
      res.status(403).json({ error: 'Only QA Manager or Admin can reject a batch.' })
      return
    }

    const now = new Date().toISOString()
    runInTransaction(() => {
      db.prepare('UPDATE samples SET status = ?, updated_at = ? WHERE id = ?').run(body.status, now, id)
      db.prepare(`
        INSERT INTO custody_events (
          sample_id, event_type, from_location, to_location, handled_by_id,
          handled_by_name, condition_notes, timestamp
        ) VALUES (?, 'Status Change', ?, ?, ?, ?, ?, ?)
      `).run(
        id, sample.storage_location, sample.storage_location,
        req.user!.id, req.user!.full_name,
        `Status changed ${sample.status} → ${body.status}. Reason: ${body.reason}`, now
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
})

// 21 CFR Part 11 Electronic Signature & CoA Release
app.post('/api/samples/:id/release-coa', requireAuth, requireRole('ADMIN', 'QA_MANAGER'), (req, res) => {
  try {
    const id = Number(req.params.id)
    const body = z.object({
      password: z.string().min(1),
      meaning: z.string().min(2).default('CoA Released'),
      reason: z.string().min(3),
    }).parse(req.body)

    if (!verifyUserPassword(req.user!.id, body.password)) {
      res.status(401).json({ error: 'Electronic signature authentication failed: incorrect password.' })
      return
    }

    const sample = db.prepare('SELECT * FROM samples WHERE id = ?').get(id) as
      | { id: number; sample_code: string; status: string; coa_number: string | null; storage_location: string }
      | undefined
    if (!sample) {
      res.status(404).json({ error: 'Sample not found' })
      return
    }
    if (sample.coa_number) {
      res.status(400).json({ error: `CoA ${sample.coa_number} has already been released for this sample.` })
      return
    }

    const tests = db.prepare('SELECT * FROM sample_tests WHERE sample_id = ?').all(id) as Array<{
      status: string; pass_fail: string
    }>
    if (tests.length === 0) {
      res.status(400).json({ error: 'Cannot release CoA: no QC tests are assigned to this sample.' })
      return
    }
    const hasFailed = tests.some((t) => t.pass_fail === 'Fail')
    if (hasFailed) {
      res.status(400).json({ error: 'Cannot release CoA: one or more tests have a failing (OOS) result.' })
      return
    }
    const unverified = tests.some((t) => t.status !== 'Verified')
    if (unverified) {
      res.status(400).json({ error: 'Cannot release CoA: all assigned QC tests must be verified first.' })
      return
    }

    const now = new Date().toISOString()
    const result = runInTransaction(() => {
      const coaNumber = nextSequenceCode('samples', 'coa_number', 'COA')
      db.prepare(
        "UPDATE samples SET status = 'Released', coa_number = ?, coa_released_at = ?, updated_at = ? WHERE id = ?"
      ).run(coaNumber, now, now, id)

      db.prepare(`
        INSERT INTO custody_events (
          sample_id, event_type, from_location, to_location, handled_by_id,
          handled_by_name, condition_notes, timestamp
        ) VALUES (?, 'Status Change', ?, ?, ?, ?, ?, ?)
      `).run(
        id, sample.storage_location, sample.storage_location,
        req.user!.id, req.user!.full_name,
        `Batch Released under ${coaNumber}. E-Signature verified.`, now
      )

      const sig = recordESignature({
        entityType: 'Sample',
        entityId: sample.sample_code,
        signerId: req.user!.id,
        signerName: req.user!.full_name,
        signerEmail: req.user!.email,
        signerRole: req.user!.role,
        meaning: body.meaning,
        reason: body.reason,
        signedAt: now,
      })

      recordAudit({
        actor: req.user!,
        action: 'COA_RELEASED',
        entityType: 'Sample',
        entityId: sample.sample_code,
        summary: `Electronically signed (${body.meaning}) and released ${coaNumber} for ${sample.sample_code}.`,
        before: { status: sample.status },
        after: { status: 'Released', coa_number: coaNumber, signature_hash: sig.signature_hash },
        reason: body.reason,
        timestamp: now,
      })

      return { coaNumber, signature: sig }
    })

    const updated = db.prepare('SELECT * FROM samples WHERE id = ?').get(id)
    res.json({ sample: updated, ...result })
  } catch (err) {
    handleError(res, err)
  }
})

app.get('/api/samples/:id/coa', requireAuth, (req, res) => {
  const id = Number(req.params.id)
  const sample = db.prepare('SELECT * FROM samples WHERE id = ?').get(id) as
    | { sample_code: string }
    | undefined
  if (!sample) {
    res.status(404).json({ error: 'Sample not found' })
    return
  }
  const tests = db.prepare('SELECT * FROM sample_tests WHERE sample_id = ? ORDER BY id ASC').all(id)
  const signatures = db.prepare(
    "SELECT * FROM e_signatures WHERE entity_type = 'Sample' AND entity_id = ? ORDER BY id DESC"
  ).all(sample.sample_code)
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
    generatedAt: new Date().toISOString(),
  })
})

// ==================== QC TEST EXECUTION ====================

app.get('/api/tests', requireAuth, (req, res) => {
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
  const tests = db.prepare(`
    SELECT t.*, s.sample_code, s.product_name, s.batch_number, s.status as sample_status, s.priority
    FROM sample_tests t
    JOIN samples s ON s.id = t.sample_id
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY
      CASE t.pass_fail WHEN 'Fail' THEN 1 WHEN 'Pending' THEN 2 ELSE 3 END,
      t.id DESC
  `).all(...params)
  res.json({ tests })
})

app.post('/api/samples/:id/tests', requireAuth, requireRole('ADMIN', 'QA_MANAGER', 'ANALYST'), (req, res) => {
  try {
    const sampleId = Number(req.params.id)
    const sample = db.prepare('SELECT id, sample_code FROM samples WHERE id = ?').get(sampleId) as
      | { id: number; sample_code: string }
      | undefined
    if (!sample) {
      res.status(404).json({ error: 'Sample not found' })
      return
    }
    const body = z.object({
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
    }).parse(req.body)

    let instCode: string | null = null
    if (body.instrument_id) {
      const eq = db.prepare('SELECT asset_code FROM equipment WHERE id = ?').get(body.instrument_id) as
        | { asset_code: string }
        | undefined
      instCode = eq?.asset_code ?? null
    }

    const r = db.prepare(`
      INSERT INTO sample_tests (
        sample_id, spec_id, test_name, method_code, category, parameter_type,
        min_limit, max_limit, unit, expected_text, pass_fail, status,
        instrument_id, instrument_code, analyst_id, analyst_name
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', 'Assigned', ?, ?, ?, ?)
    `).run(
      sampleId, body.spec_id ?? null, body.test_name, body.method_code,
      body.category, body.parameter_type, body.min_limit ?? null,
      body.max_limit ?? null, body.unit ?? '', body.expected_text ?? null,
      body.instrument_id ?? null, instCode, req.user!.id, req.user!.full_name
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
})

app.patch('/api/tests/:id/result', requireAuth, requireRole('ADMIN', 'QA_MANAGER', 'ANALYST'), (req, res) => {
  try {
    const id = Number(req.params.id)
    const test = db.prepare(`
      SELECT t.*, s.sample_code, s.status as sample_status
      FROM sample_tests t
      JOIN samples s ON s.id = t.sample_id
      WHERE t.id = ?
    `).get(id) as {
      id: number; sample_id: number; sample_code: string; sample_status: string;
      test_name: string; parameter_type: string; min_limit: number | null; max_limit: number | null;
      expected_text: string | null; unit: string | null; result_numeric: number | null; result_text: string | null;
      pass_fail: string; status: string;
    } | undefined

    if (!test) {
      res.status(404).json({ error: 'Test record not found' })
      return
    }
    if (test.sample_status === 'Released') {
      res.status(400).json({ error: 'Cannot modify results on a released batch.' })
      return
    }

    const body = z.object({
      result_numeric: z.number().nullable().optional(),
      result_text: z.string().nullable().optional(),
      instrument_id: z.number().nullable().optional(),
      notes: z.string().optional(),
      reason: z.string().optional(),
    }).parse(req.body)

    let passFail: 'Pass' | 'Fail' = 'Pass'
    if (test.parameter_type === 'Numeric') {
      if (body.result_numeric === undefined || body.result_numeric === null || Number.isNaN(body.result_numeric)) {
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
      if (test.expected_text) {
        const expected = test.expected_text.trim().toLowerCase()
        const actual = body.result_text.trim().toLowerCase()
        passFail = actual === expected || actual.includes('conforms') || actual.includes('matches') ? 'Pass' : 'Fail'
      }
    }

    let instCode: string | null = null
    if (body.instrument_id) {
      const eq = db.prepare('SELECT asset_code, status FROM equipment WHERE id = ?').get(body.instrument_id) as
        | { asset_code: string; status: string }
        | undefined
      if (eq) {
        if (eq.status === 'Out of Service') {
          res.status(400).json({ error: `Instrument ${eq.asset_code} is Out of Service and cannot be used for GMP testing.` })
          return
        }
        instCode = eq.asset_code
      }
    }

    const now = new Date().toISOString()
    runInTransaction(() => {
      db.prepare(`
        UPDATE sample_tests
        SET result_numeric = ?, result_text = ?, pass_fail = ?, status = 'Submitted',
            instrument_id = COALESCE(?, instrument_id),
            instrument_code = COALESCE(?, instrument_code),
            analyst_id = ?, analyst_name = ?, tested_at = ?, notes = ?
        WHERE id = ?
      `).run(
        test.parameter_type === 'Numeric' ? body.result_numeric! : null,
        test.parameter_type === 'Text' ? body.result_text! : null,
        passFail,
        body.instrument_id ?? null,
        instCode,
        req.user!.id,
        req.user!.full_name,
        now,
        body.notes ?? null,
        id
      )

      if (test.sample_status === 'Registered' || test.sample_status === 'Received') {
        db.prepare("UPDATE samples SET status = 'In Testing', updated_at = ? WHERE id = ?").run(now, test.sample_id)
      }

      const displayResult = test.parameter_type === 'Numeric'
        ? `${body.result_numeric} ${test.unit || ''}`.trim()
        : body.result_text

      recordAudit({
        actor: req.user!,
        action: passFail === 'Fail' ? 'TEST_OOS_RECORDED' : 'TEST_RESULT_RECORDED',
        entityType: 'SampleTest',
        entityId: String(id),
        summary: `Recorded ${test.test_name} = ${displayResult} (${passFail}) on ${test.sample_code}.`,
        before: { result_numeric: test.result_numeric, result_text: test.result_text, pass_fail: test.pass_fail },
        after: { result_numeric: body.result_numeric ?? null, result_text: body.result_text ?? null, pass_fail: passFail },
        reason: body.reason ?? null,
      })
    })

    const updated = db.prepare('SELECT * FROM sample_tests WHERE id = ?').get(id)
    res.json({ test: updated })
  } catch (err) {
    handleError(res, err)
  }
})

app.post('/api/tests/:id/verify', requireAuth, requireRole('ADMIN', 'QA_MANAGER'), (req, res) => {
  try {
    const id = Number(req.params.id)
    const test = db.prepare(`
      SELECT t.*, s.sample_code, s.status as sample_status
      FROM sample_tests t
      JOIN samples s ON s.id = t.sample_id
      WHERE t.id = ?
    `).get(id) as {
      id: number; sample_id: number; sample_code: string; sample_status: string;
      test_name: string; status: string; pass_fail: string
    } | undefined

    if (!test) {
      res.status(404).json({ error: 'Test record not found' })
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

      const remaining = db.prepare(
        "SELECT COUNT(*) as c FROM sample_tests WHERE sample_id = ? AND status != 'Verified'"
      ).get(test.sample_id) as { c: number }
      const anyFail = db.prepare(
        "SELECT COUNT(*) as c FROM sample_tests WHERE sample_id = ? AND pass_fail = 'Fail'"
      ).get(test.sample_id) as { c: number }

      if (remaining.c === 0 && anyFail.c === 0 && test.sample_status !== 'Released' && test.sample_status !== 'Quarantined') {
        db.prepare("UPDATE samples SET status = 'Pending QA', updated_at = ? WHERE id = ?").run(now, test.sample_id)
      }

      recordAudit({
        actor: req.user!,
        action: 'TEST_VERIFIED',
        entityType: 'SampleTest',
        entityId: String(id),
        summary: `Verified ${test.test_name} (${test.pass_fail}) for ${test.sample_code}.`,
      })
    })

    const updated = db.prepare('SELECT * FROM sample_tests WHERE id = ?').get(id)
    res.json({ test: updated })
  } catch (err) {
    handleError(res, err)
  }
})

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
  const reagents = db.prepare(`
    SELECT * FROM reagents ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY CASE status WHEN 'Expired' THEN 1 WHEN 'Low Stock' THEN 2 WHEN 'Expiring Soon' THEN 3 ELSE 4 END, item_code ASC
  `).all(...params)
  res.json({ reagents })
})

app.post('/api/reagents', requireAuth, requireRole('ADMIN', 'QA_MANAGER', 'ANALYST'), (req, res) => {
  try {
    const body = z.object({
      name: z.string().min(2),
      category: z.enum(['Reference Standard', 'HPLC Solvent', 'Chemical Reagent', 'Buffer / Solution', 'Micro Media']),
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
    }).parse(req.body)

    const prefix = body.category === 'Reference Standard' ? 'REF' : 'RGT'
    const codeRows = db.prepare("SELECT item_code FROM reagents WHERE item_code LIKE ?").all(`${prefix}-%`) as Array<{ item_code: string }>
    let maxN = 0
    for (const r of codeRows) {
      const n = Number.parseInt(r.item_code.split('-')[1] || '0', 10)
      if (n > maxN) maxN = n
    }
    const itemCode = `${prefix}-${String(maxN + 1).padStart(4, '0')}`
    const status = computeReagentStatus(body.quantity, body.min_threshold, body.expiry_date)
    const now = new Date().toISOString()

    const id = runInTransaction(() => {
      const r = db.prepare(`
        INSERT INTO reagents (
          item_code, name, category, cas_number, lot_number, vendor, purity_potency,
          quantity, min_threshold, unit, storage_condition, location, opened_date,
          expiry_date, status, notes, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        itemCode, body.name, body.category, body.cas_number || 'N/A', body.lot_number,
        body.vendor, body.purity_potency || '', body.quantity, body.min_threshold,
        body.unit, body.storage_condition, body.location, now.slice(0, 10),
        body.expiry_date, status, body.notes || null, now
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
})

app.post('/api/reagents/:id/adjust', requireAuth, requireRole('ADMIN', 'QA_MANAGER', 'ANALYST'), (req, res) => {
  try {
    const id = Number(req.params.id)
    const body = z.object({
      action: z.enum(['Received', 'Consumed', 'Adjusted', 'Quarantined']),
      amount: z.number().nonnegative(),
      reference_code: z.string().optional(),
      notes: z.string().min(2),
    }).parse(req.body)

    const item = db.prepare('SELECT * FROM reagents WHERE id = ?').get(id) as {
      id: number; item_code: string; name: string; quantity: number; min_threshold: number;
      unit: string; expiry_date: string; status: string;
    } | undefined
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
        res.status(400).json({ error: `Cannot consume ${body.amount} ${item.unit}; only ${item.quantity} ${item.unit} available.` })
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
      db.prepare('UPDATE reagents SET quantity = ?, status = ?, updated_at = ? WHERE id = ?')
        .run(newQty, newStatus, now, id)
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
})

app.get('/api/reagents/:id/logs', requireAuth, (req, res) => {
  const id = Number(req.params.id)
  const logs = db.prepare('SELECT * FROM reagent_logs WHERE reagent_id = ? ORDER BY id DESC LIMIT 50').all(id)
  res.json({ logs })
})

// ==================== EQUIPMENT & CALIBRATION ====================

app.get('/api/equipment', requireAuth, (_req, res) => {
  const equipment = db.prepare(`
    SELECT * FROM equipment
    ORDER BY CASE status WHEN 'Out of Service' THEN 1 WHEN 'Due Calibration' THEN 2 WHEN 'In Maintenance' THEN 3 ELSE 4 END, asset_code ASC
  `).all()
  res.json({ equipment })
})

app.post('/api/equipment', requireAuth, requireRole('ADMIN', 'QA_MANAGER'), (req, res) => {
  try {
    const body = z.object({
      asset_code: z.string().min(2),
      name: z.string().min(2),
      manufacturer: z.string().min(1),
      model: z.string().min(1),
      serial_number: z.string().min(1),
      location: z.string().min(2),
      category: z.enum(['Chromatography', 'Spectroscopy', 'Balance', 'Dissolution', 'Stability Chamber', 'pH / Conductivity', 'Microbiology']),
      last_calibrated_at: z.string().min(8),
      next_calibration_due: z.string().min(8),
      calibration_interval_days: z.number().int().positive().default(180),
      responsible_owner: z.string().min(2),
      notes: z.string().optional(),
    }).parse(req.body)

    const status = computeEquipmentStatus(body.next_calibration_due, 'Operational')
    const now = new Date().toISOString()
    const r = db.prepare(`
      INSERT INTO equipment (
        asset_code, name, manufacturer, model, serial_number, location, category,
        status, last_calibrated_at, next_calibration_due, last_pm_at, next_pm_due,
        calibration_interval_days, responsible_owner, notes, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      body.asset_code.toUpperCase(), body.name, body.manufacturer, body.model,
      body.serial_number, body.location, body.category, status,
      body.last_calibrated_at, body.next_calibration_due,
      body.last_calibrated_at, body.next_calibration_due,
      body.calibration_interval_days, body.responsible_owner, body.notes || null, now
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
  const logs = db.prepare('SELECT * FROM equipment_logs WHERE equipment_id = ? ORDER BY performed_at DESC, id DESC').all(id)
  res.json({ logs })
})

app.post('/api/equipment/:id/logs', requireAuth, requireRole('ADMIN', 'QA_MANAGER', 'ANALYST'), (req, res) => {
  try {
    const id = Number(req.params.id)
    const body = z.object({
      log_type: z.enum(['Calibration', 'Preventive Maintenance', 'Repair', 'Qualification (IQ/OQ/PQ)', 'Usage Check']),
      performed_at: z.string().min(8),
      performed_by: z.string().min(2),
      result: z.enum(['Pass', 'Pass with Adjustment', 'Fail', 'Completed']),
      certificate_ref: z.string().optional(),
      next_due_date: z.string().optional(),
      notes: z.string().min(2),
    }).parse(req.body)

    const eq = db.prepare('SELECT * FROM equipment WHERE id = ?').get(id) as {
      id: number; asset_code: string; status: string; calibration_interval_days: number;
      next_calibration_due: string; next_pm_due: string;
    } | undefined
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
        id, body.log_type, body.performed_at, body.performed_by, body.result,
        body.certificate_ref || null, body.next_due_date || null, body.notes, now
      )

      let newStatus = eq.status
      let nextCal = eq.next_calibration_due
      let nextPm = eq.next_pm_due

      if (body.log_type === 'Calibration' || body.log_type === 'Qualification (IQ/OQ/PQ)') {
        if (body.result === 'Fail') {
          newStatus = 'Out of Service'
        } else {
          const computedNext = body.next_due_date || (() => {
            const d = new Date(body.performed_at)
            d.setDate(d.getDate() + eq.calibration_interval_days)
            return d.toISOString().slice(0, 10)
          })()
          nextCal = computedNext
          newStatus = computeEquipmentStatus(nextCal, 'Operational')
          db.prepare('UPDATE equipment SET last_calibrated_at = ?, next_calibration_due = ? WHERE id = ?')
            .run(body.performed_at, nextCal, id)
        }
      } else if (body.log_type === 'Preventive Maintenance') {
        if (body.next_due_date) nextPm = body.next_due_date
        db.prepare('UPDATE equipment SET last_pm_at = ?, next_pm_due = ? WHERE id = ?')
          .run(body.performed_at, nextPm, id)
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
      logs: db.prepare('SELECT * FROM equipment_logs WHERE equipment_id = ? ORDER BY performed_at DESC, id DESC').all(id),
    })
  } catch (err) {
    handleError(res, err)
  }
})

// ==================== OOS / OOT / DEVIATION / CAPA ====================

app.get('/api/investigations', requireAuth, (req, res) => {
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
  const investigations = db.prepare(`
    SELECT * FROM investigations
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY
      CASE status WHEN 'Closed' THEN 2 ELSE 1 END,
      CASE severity WHEN 'Critical' THEN 1 WHEN 'Major' THEN 2 ELSE 3 END,
      id DESC
  `).all(...params)
  res.json({ investigations })
})

app.post('/api/investigations', requireAuth, requireRole('ADMIN', 'QA_MANAGER', 'ANALYST'), (req, res) => {
  try {
    const body = z.object({
      record_type: z.enum(['OOS', 'OOT', 'Deviation', 'CAPA']),
      severity: z.enum(['Critical', 'Major', 'Minor']),
      title: z.string().min(4),
      description: z.string().min(6),
      related_sample_id: z.number().nullable().optional(),
      related_test_id: z.number().nullable().optional(),
      target_close_date: z.string().min(8),
      quarantine_sample: z.boolean().optional(),
    }).parse(req.body)

    const now = new Date().toISOString()
    const created = runInTransaction(() => {
      const code = nextSequenceCode('investigations', 'record_code', body.record_type)
      let sampleCode: string | null = null
      if (body.related_sample_id) {
        const s = db.prepare('SELECT id, sample_code, status, storage_location FROM samples WHERE id = ?')
          .get(body.related_sample_id) as { id: number; sample_code: string; status: string; storage_location: string } | undefined
        if (s) {
          sampleCode = s.sample_code
          if (body.quarantine_sample && s.status !== 'Released') {
            db.prepare("UPDATE samples SET status = 'Quarantined', updated_at = ? WHERE id = ?").run(now, s.id)
            db.prepare(`
              INSERT INTO custody_events (
                sample_id, event_type, from_location, to_location, handled_by_id,
                handled_by_name, condition_notes, timestamp
              ) VALUES (?, 'Status Change', ?, ?, ?, ?, ?, ?)
            `).run(s.id, s.storage_location, s.storage_location, req.user!.id, req.user!.full_name, `Auto-quarantined under ${code}.`, now)
          }
        }
      }

      const r = db.prepare(`
        INSERT INTO investigations (
          record_code, record_type, severity, title, description,
          related_sample_id, related_sample_code, related_test_id,
          owner_id, owner_name, status, target_close_date, opened_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Open', ?, ?)
      `).run(
        code, body.record_type, body.severity, body.title, body.description,
        body.related_sample_id ?? null, sampleCode, body.related_test_id ?? null,
        req.user!.id, req.user!.full_name, body.target_close_date, now
      )

      recordAudit({
        actor: req.user!,
        action: `${body.record_type}_OPENED`,
        entityType: 'Investigation',
        entityId: code,
        summary: `Opened ${body.severity} ${body.record_type} ${code}: ${body.title}${sampleCode ? ` (${sampleCode})` : ''}.`,
        after: { record_code: code, severity: body.severity, related_sample_code: sampleCode },
      })
      return db.prepare('SELECT * FROM investigations WHERE id = ?').get(Number(r.lastInsertRowid))
    })

    res.status(201).json({ investigation: created })
  } catch (err) {
    handleError(res, err)
  }
})

app.patch('/api/investigations/:id', requireAuth, requireRole('ADMIN', 'QA_MANAGER', 'ANALYST'), (req, res) => {
  try {
    const id = Number(req.params.id)
    const body = z.object({
      status: z.enum(['Open', 'Phase I Lab Review', 'Phase II Investigation', 'Pending QA Closure']).optional(),
      root_cause_category: z.string().optional(),
      root_cause: z.string().optional(),
      corrective_action: z.string().optional(),
      preventive_action: z.string().optional(),
      severity: z.enum(['Critical', 'Major', 'Minor']).optional(),
    }).parse(req.body)

    const before = db.prepare('SELECT * FROM investigations WHERE id = ?').get(id) as Record<string, unknown> | undefined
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
      body.status ?? null, body.root_cause_category ?? null, body.root_cause ?? null,
      body.corrective_action ?? null, body.preventive_action ?? null, body.severity ?? null, id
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
})

app.post('/api/investigations/:id/close', requireAuth, requireRole('ADMIN', 'QA_MANAGER'), (req, res) => {
  try {
    const id = Number(req.params.id)
    const body = z.object({
      password: z.string().min(1),
      reason: z.string().min(4),
      root_cause: z.string().min(3).optional(),
      corrective_action: z.string().min(3).optional(),
      preventive_action: z.string().min(3).optional(),
    }).parse(req.body)

    if (!verifyUserPassword(req.user!.id, body.password)) {
      res.status(401).json({ error: 'Electronic signature authentication failed: incorrect password.' })
      return
    }

    const inv = db.prepare('SELECT * FROM investigations WHERE id = ?').get(id) as {
      id: number; record_code: string; status: string
    } | undefined
    if (!inv) {
      res.status(404).json({ error: 'Investigation not found' })
      return
    }
    if (inv.status === 'Closed') {
      res.status(400).json({ error: 'Investigation is already closed.' })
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
            preventive_action = COALESCE(?, preventive_action)
        WHERE id = ?
      `).run(now, body.root_cause ?? null, body.corrective_action ?? null, body.preventive_action ?? null, id)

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
})

// ==================== STABILITY STUDIES & PULL SCHEDULES ====================

app.get('/api/stability', requireAuth, (_req, res) => {
  const studies = db.prepare('SELECT * FROM stability_studies ORDER BY id DESC').all() as Array<{ id: number }>
  const pulls = db.prepare('SELECT * FROM stability_pulls ORDER BY study_id ASC, timepoint_months ASC').all() as Array<{ study_id: number }>

  const pullsByStudy = new Map<number, typeof pulls>()
  for (const p of pulls) {
    const arr = pullsByStudy.get(p.study_id) || []
    arr.push(p)
    pullsByStudy.set(p.study_id, arr)
  }

  res.json({
    studies: studies.map((s) => ({ ...s, pulls: pullsByStudy.get(s.id) || [] })),
  })
})

app.post('/api/stability', requireAuth, requireRole('ADMIN', 'QA_MANAGER', 'ANALYST'), (req, res) => {
  try {
    const body = z.object({
      product_name: z.string().min(2),
      batch_number: z.string().min(2),
      protocol_ref: z.string().min(2),
      condition: z.string().min(4),
      chamber_code: z.string().min(2),
      packaging: z.string().min(2),
      start_date: z.string().min(8),
      duration_months: z.number().int().min(3).max(36),
      notes: z.string().optional(),
    }).parse(req.body)

    const study = runInTransaction(() => {
      const code = nextSequenceCode('stability_studies', 'study_code', 'STB')
      const r = db.prepare(`
        INSERT INTO stability_studies (
          study_code, product_name, batch_number, protocol_ref, condition,
          chamber_code, packaging, start_date, duration_months, status, lead_analyst, notes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Active', ?, ?)
      `).run(
        code, body.product_name, body.batch_number, body.protocol_ref,
        body.condition, body.chamber_code, body.packaging, body.start_date,
        body.duration_months, req.user!.full_name, body.notes || null
      )
      const studyId = Number(r.lastInsertRowid)
      const baseTimepoints = body.duration_months <= 6
        ? [0, 1, 3, 6]
        : body.duration_months <= 12
          ? [0, 3, 6, 9, 12]
          : [0, 3, 6, 9, 12, 18, 24, 36].filter((m) => m <= body.duration_months)

      const insertPull = db.prepare(`
        INSERT INTO stability_pulls (study_id, timepoint_label, timepoint_months, scheduled_date, status)
        VALUES (?, ?, ?, ?, ?)
      `)
      const now = new Date()
      for (const m of baseTimepoints) {
        const dt = new Date(body.start_date)
        dt.setMonth(dt.getMonth() + m)
        const scheduled = dt.toISOString().slice(0, 10)
        const diffDays = (dt.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)
        const status = diffDays < 0 ? 'Overdue' : diffDays <= 14 ? 'Due Soon' : 'Scheduled'
        insertPull.run(studyId, m === 0 ? 'T0' : `T${m}M`, m, scheduled, status)
      }

      recordAudit({
        actor: req.user!,
        action: 'STABILITY_STUDY_CREATED',
        entityType: 'StabilityStudy',
        entityId: code,
        summary: `Created stability study ${code} (${body.product_name}, ${body.condition}).`,
      })
      const created = db.prepare('SELECT * FROM stability_studies WHERE id = ?').get(studyId) as Record<string, unknown>
      const pulls = db.prepare('SELECT * FROM stability_pulls WHERE study_id = ? ORDER BY timepoint_months ASC').all(studyId)
      return { ...created, pulls }
    })

    res.status(201).json({ study })
  } catch (err) {
    handleError(res, err)
  }
})

app.post('/api/stability/pulls/:id/execute', requireAuth, requireRole('ADMIN', 'QA_MANAGER', 'ANALYST'), (req, res) => {
  try {
    const id = Number(req.params.id)
    const pull = db.prepare(`
      SELECT p.*, s.study_code, s.product_name, s.batch_number, s.condition, s.chamber_code
      FROM stability_pulls p
      JOIN stability_studies s ON s.id = p.study_id
      WHERE p.id = ?
    `).get(id) as {
      id: number; study_id: number; timepoint_label: string; status: string; sample_code: string | null;
      study_code: string; product_name: string; batch_number: string; condition: string; chamber_code: string;
    } | undefined
    if (!pull) {
      res.status(404).json({ error: 'Stability pull not found' })
      return
    }
    if (pull.sample_code) {
      res.status(400).json({ error: 'Pull has already been executed.' })
      return
    }

    const now = new Date().toISOString()
    const due = new Date()
    due.setDate(due.getDate() + 10)
    const dueStr = due.toISOString().slice(0, 10)

    const result = runInTransaction(() => {
      const sampleCode = nextSequenceCode('samples', 'sample_code', 'SMP')
      const resSample = db.prepare(`
        INSERT INTO samples (
          sample_code, product_name, batch_number, sample_type, lot_size,
          quantity_received, unit, supplier_or_line, storage_condition, storage_location,
          priority, status, received_at, due_date, notes, created_by, updated_at
        ) VALUES (?, ?, ?, 'Stability', 'Stability Pull', 60, 'units', ?, ?, 'Lab B — Bench 01', 'Routine', 'In Testing', ?, ?, ?, ?, ?)
      `).run(
        sampleCode, pull.product_name, pull.batch_number,
        `Chamber ${pull.chamber_code} (${pull.condition})`,
        pull.condition, now, dueStr,
        `${pull.timepoint_label} pull from stability study ${pull.study_code}.`,
        req.user!.full_name, now
      )
      const sampleId = Number(resSample.lastInsertRowid)
      db.prepare(`
        INSERT INTO custody_events (
          sample_id, event_type, from_location, to_location, handled_by_id,
          handled_by_name, condition_notes, timestamp
        ) VALUES (?, 'Received', ?, 'Lab B — Bench 01', ?, ?, ?, ?)
      `).run(
        sampleId, `Chamber ${pull.chamber_code}`, req.user!.id, req.user!.full_name,
        `Stability pull ${pull.timepoint_label} for ${pull.study_code}.`, now
      )

      // Assign matching specs
      const specs = db.prepare('SELECT * FROM test_specifications WHERE active = 1 AND product_name = ? LIMIT 3')
        .all(pull.product_name) as Array<{
          id: number; test_name: string; method_code: string; category: string;
          parameter_type: string; min_limit: number | null; max_limit: number | null;
          unit: string | null; expected_text: string | null
        }>
      const insTest = db.prepare(`
        INSERT INTO sample_tests (
          sample_id, spec_id, test_name, method_code, category, parameter_type,
          min_limit, max_limit, unit, expected_text, pass_fail, status, analyst_id, analyst_name
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', 'Assigned', ?, ?)
      `)
      for (const sp of specs) {
        insTest.run(sampleId, sp.id, sp.test_name, sp.method_code, sp.category, sp.parameter_type, sp.min_limit, sp.max_limit, sp.unit, sp.expected_text, req.user!.id, req.user!.full_name)
      }

      db.prepare(`
        UPDATE stability_pulls
        SET pulled_date = ?, pulled_by = ?, sample_id = ?, sample_code = ?, status = 'In Testing'
        WHERE id = ?
      `).run(now.slice(0, 10), req.user!.full_name, sampleId, sampleCode, id)

      recordAudit({
        actor: req.user!,
        action: 'STABILITY_PULL_EXECUTED',
        entityType: 'StabilityPull',
        entityId: `${pull.study_code}:${pull.timepoint_label}`,
        summary: `Executed ${pull.timepoint_label} pull for ${pull.study_code} and registered sample ${sampleCode}.`,
        after: { sample_code: sampleCode, status: 'In Testing' },
      })

      return { pull: db.prepare('SELECT * FROM stability_pulls WHERE id = ?').get(id), sampleCode }
    })

    res.json(result)
  } catch (err) {
    handleError(res, err)
  }
})

app.patch('/api/stability/pulls/:id', requireAuth, requireRole('ADMIN', 'QA_MANAGER', 'ANALYST'), (req, res) => {
  try {
    const id = Number(req.params.id)
    const body = z.object({
      assay_result: z.number().optional(),
      status: z.enum(['Scheduled', 'Due Soon', 'Overdue', 'Pulled', 'In Testing', 'Completed']).optional(),
      notes: z.string().optional(),
    }).parse(req.body)

    const pull = db.prepare('SELECT * FROM stability_pulls WHERE id = ?').get(id) as
      | { id: number; study_id: number; timepoint_label: string }
      | undefined
    if (!pull) {
      res.status(404).json({ error: 'Stability pull not found' })
      return
    }
    db.prepare(`
      UPDATE stability_pulls
      SET assay_result = COALESCE(?, assay_result),
          status = COALESCE(?, status),
          notes = COALESCE(?, notes)
      WHERE id = ?
    `).run(body.assay_result ?? null, body.status ?? null, body.notes ?? null, id)

    recordAudit({
      actor: req.user!,
      action: 'STABILITY_PULL_UPDATED',
      entityType: 'StabilityPull',
      entityId: String(id),
      summary: `Updated stability pull ${pull.timepoint_label}: assay=${body.assay_result ?? 'unchanged'}%, status=${body.status ?? 'unchanged'}.`,
    })

    res.json({ pull: db.prepare('SELECT * FROM stability_pulls WHERE id = ?').get(id) })
  } catch (err) {
    handleError(res, err)
  }
})

// ==================== AUDIT TRAILS & E-SIGNATURES ====================

app.get('/api/audit-logs', requireAuth, (req, res) => {
  const { entity_type, action, q, limit } = req.query as {
    entity_type?: string; action?: string; q?: string; limit?: string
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
  const logs = db.prepare(`
    SELECT * FROM audit_logs
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY id DESC LIMIT ?
  `).all(...params, lim)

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

const PORT = Number(process.env.PORT || 3001)
app.listen(PORT, () => {
  console.log(`PharmaLIMS API listening on http://localhost:${PORT}`)
})
