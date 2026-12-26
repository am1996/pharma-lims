import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { rmSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export type TestRole =
  | 'ADMIN'
  | 'PRODUCTION_OPERATOR'
  | 'ANALYST'
  | 'MICROBIOLOGIST'
  | 'QC_REVIEWER'
  | 'QA_MANAGER'
  | 'QP_APPROVER'
  | 'VIEWER'

export const ROLE_CREDENTIALS: Record<TestRole, { email: string; password: string }> = {
  ADMIN: { email: 'admin@heliosbio.com', password: 'Admin!2026' },
  PRODUCTION_OPERATOR: { email: 'operator@heliosbio.com', password: 'Operator!2026' },
  ANALYST: { email: 'analyst@heliosbio.com', password: 'Analyst!2026' },
  MICROBIOLOGIST: { email: 'micro@heliosbio.com', password: 'Micro!2026' },
  QC_REVIEWER: { email: 'reviewer@heliosbio.com', password: 'Reviewer!2026' },
  QA_MANAGER: { email: 'qa@heliosbio.com', password: 'QaPass!2026' },
  QP_APPROVER: { email: 'qp@heliosbio.com', password: 'QpRelease!2026' },
  VIEWER: { email: 'auditor@heliosbio.com', password: 'Audit!2026' },
}

export interface ApiResponse<T = Record<string, unknown>> {
  status: number
  data: T
}

export interface TestContext {
  baseUrl: string
  server: Server
  dbPath: string
  db: import('node:sqlite').DatabaseSync
  tokens: Partial<Record<TestRole, string>>
  resetDb: () => void
  loginAs: (role: TestRole) => Promise<string>
  request: <T = Record<string, unknown>>(
    method: string,
    path: string,
    options?: { token?: string; role?: TestRole; body?: unknown }
  ) => Promise<ApiResponse<T>>
  assertAuditChainValid: () => Promise<void>
  close: () => Promise<void>
}

export async function createTestContext(suiteName: string): Promise<TestContext> {
  const dbPath = join(
    tmpdir(),
    `pharmalims-${suiteName}-${process.pid}-${randomBytes(4).toString('hex')}.sqlite`
  )
  process.env.PHARMA_LIMS_DB = dbPath

  const [{ createApp }, { db }, { seedDatabase }] = await Promise.all([
    import('../server/index.js'),
    import('../server/db.js'),
    import('../server/seed.js'),
  ])

  seedDatabase(true)

  const app = createApp()
  const server = await new Promise<Server>((resolvePromise) => {
    const s = app.listen(0, '127.0.0.1', () => resolvePromise(s))
  })
  const addr = server.address() as AddressInfo
  const baseUrl = `http://127.0.0.1:${addr.port}`

  const tokens: Partial<Record<TestRole, string>> = {}

  async function request<T = Record<string, unknown>>(
    method: string,
    path: string,
    options: { token?: string; role?: TestRole; body?: unknown } = {}
  ): Promise<ApiResponse<T>> {
    const token = options.token ?? (options.role ? await loginAs(options.role) : undefined)
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (token) headers.Authorization = `Bearer ${token}`

    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    })
    const data = (await res.json().catch(() => ({}))) as T
    return { status: res.status, data }
  }

  async function loginAs(role: TestRole): Promise<string> {
    if (tokens[role]) return tokens[role]!
    const creds = ROLE_CREDENTIALS[role]
    const res = await request<{ token: string }>('POST', '/api/auth/login', { body: creds })
    assert.equal(res.status, 200, `Expected login success for ${role}, got ${res.status}`)
    tokens[role] = res.data.token
    return res.data.token
  }

  function resetDb(): void {
    for (const key of Object.keys(tokens) as TestRole[]) {
      delete tokens[key]
    }
    seedDatabase(true)
  }

  async function assertAuditChainValid(): Promise<void> {
    const res = await request<{ valid: boolean; totalEntries: number; brokenAtId: number | null }>(
      'GET',
      '/api/audit-logs/verify',
      { role: 'VIEWER' }
    )
    assert.equal(res.status, 200)
    assert.equal(res.data.valid, true, `Audit chain broken at ID ${res.data.brokenAtId}`)
    assert.ok(res.data.totalEntries > 0)
  }

  async function close(): Promise<void> {
    await new Promise<void>((resolvePromise, rejectPromise) => {
      server.close((err) => (err ? rejectPromise(err) : resolvePromise()))
    })
    try {
      db.close()
    } catch {
      // ignore if already closed
    }
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        rmSync(`${dbPath}${suffix}`, { force: true })
      } catch {
        // ignore cleanup race on Windows
      }
    }
  }

  return {
    baseUrl,
    server,
    dbPath,
    db,
    tokens,
    resetDb,
    loginAs,
    request,
    assertAuditChainValid,
    close,
  }
}

export function isoDaysFromNow(days: number): string {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}
