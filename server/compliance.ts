import { createHash } from 'node:crypto'
import { db } from './db.js'

export interface AuditActor {
  id: number | null
  full_name: string
  role: string
  email?: string
}

const GENESIS_HASH = '0000000000000000000000000000000000000000000000000000000000000000'

export function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex')
}

export function recordAudit(params: {
  actor: AuditActor
  action: string
  entityType: string
  entityId: string | number
  summary: string
  before?: unknown
  after?: unknown
  reason?: string | null
  timestamp?: string
}): { id: number; entry_hash: string } {
  const timestamp = params.timestamp || new Date().toISOString()
  const lastRow = db.prepare('SELECT entry_hash FROM audit_logs ORDER BY id DESC LIMIT 1').get() as
    | { entry_hash: string }
    | undefined
  const prevHash = lastRow?.entry_hash ?? GENESIS_HASH
  const beforeJson = params.before !== undefined ? JSON.stringify(params.before) : null
  const afterJson = params.after !== undefined ? JSON.stringify(params.after) : null
  const entityId = String(params.entityId)
  const reason = params.reason ?? null

  const payload = JSON.stringify({
    prevHash,
    timestamp,
    userId: params.actor.id,
    userName: params.actor.full_name,
    userRole: params.actor.role,
    action: params.action,
    entityType: params.entityType,
    entityId,
    summary: params.summary,
    beforeJson,
    afterJson,
    reason,
  })

  const entryHash = sha256(payload)

  const res = db
    .prepare(
      `INSERT INTO audit_logs (
        timestamp, user_id, user_name, user_role, action,
        entity_type, entity_id, summary, before_json, after_json,
        reason, prev_hash, entry_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      timestamp,
      params.actor.id,
      params.actor.full_name,
      params.actor.role,
      params.action,
      params.entityType,
      entityId,
      params.summary,
      beforeJson,
      afterJson,
      reason,
      prevHash,
      entryHash
    )

  return { id: Number(res.lastInsertRowid), entry_hash: entryHash }
}

export function verifyAuditChain(): {
  valid: boolean
  totalEntries: number
  brokenAtId: number | null
  latestHash: string
  checkedAt: string
} {
  const rows = db
    .prepare('SELECT * FROM audit_logs ORDER BY id ASC')
    .all() as Array<{
      id: number
      timestamp: string
      user_id: number | null
      user_name: string
      user_role: string
      action: string
      entity_type: string
      entity_id: string
      summary: string
      before_json: string | null
      after_json: string | null
      reason: string | null
      prev_hash: string
      entry_hash: string
    }>

  let expectedPrev = GENESIS_HASH
  for (const row of rows) {
    if (row.prev_hash !== expectedPrev) {
      return {
        valid: false,
        totalEntries: rows.length,
        brokenAtId: row.id,
        latestHash: expectedPrev,
        checkedAt: new Date().toISOString(),
      }
    }
    const payload = JSON.stringify({
      prevHash: row.prev_hash,
      timestamp: row.timestamp,
      userId: row.user_id,
      userName: row.user_name,
      userRole: row.user_role,
      action: row.action,
      entityType: row.entity_type,
      entityId: row.entity_id,
      summary: row.summary,
      beforeJson: row.before_json,
      afterJson: row.after_json,
      reason: row.reason,
    })
    const recomputed = sha256(payload)
    if (recomputed !== row.entry_hash) {
      return {
        valid: false,
        totalEntries: rows.length,
        brokenAtId: row.id,
        latestHash: row.entry_hash,
        checkedAt: new Date().toISOString(),
      }
    }
    expectedPrev = row.entry_hash
  }

  return {
    valid: true,
    totalEntries: rows.length,
    brokenAtId: null,
    latestHash: expectedPrev,
    checkedAt: new Date().toISOString(),
  }
}

export function recordESignature(params: {
  entityType: string
  entityId: string | number
  signerId: number
  signerName: string
  signerEmail: string
  signerRole: string
  meaning: string
  reason?: string | null
  signedAt?: string
}): { id: number; signature_hash: string; signed_at: string } {
  const signedAt = params.signedAt || new Date().toISOString()
  const entityId = String(params.entityId)
  const reason = params.reason ?? null
  const signatureHash = sha256(
    JSON.stringify({
      entityType: params.entityType,
      entityId,
      signerId: params.signerId,
      signerEmail: params.signerEmail,
      meaning: params.meaning,
      reason,
      signedAt,
    })
  )

  const res = db
    .prepare(
      `INSERT INTO e_signatures (
        entity_type, entity_id, signer_id, signer_name, signer_email,
        signer_role, meaning, reason, signed_at, signature_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      params.entityType,
      entityId,
      params.signerId,
      params.signerName,
      params.signerEmail,
      params.signerRole,
      params.meaning,
      reason,
      signedAt,
      signatureHash
    )

  return { id: Number(res.lastInsertRowid), signature_hash: signatureHash, signed_at: signedAt }
}
