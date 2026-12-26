import bcrypt from 'bcryptjs'
import type { NextFunction, Request, Response } from 'express'
import jwt from 'jsonwebtoken'
import { recordAudit } from './compliance.js'
import { db } from './db.js'

const JWT_SECRET = process.env.PHARMA_LIMS_JWT_SECRET || 'helios-pharmalims-dev-secret-change-in-prod-2026'

export const ALL_ROLES = [
  'ADMIN',
  'PRODUCTION_OPERATOR',
  'ANALYST',
  'MICROBIOLOGIST',
  'QC_REVIEWER',
  'QA_MANAGER',
  'QP_APPROVER',
  'VIEWER',
] as const

export type UserRole = (typeof ALL_ROLES)[number]

export interface RoleMetadata {
  role: UserRole
  displayName: string
  department: string
  sodSummary: string
}

export const ROLE_REGISTRY: Record<UserRole, RoleMetadata> = {
  ADMIN: {
    role: 'ADMIN',
    displayName: 'System Administrator',
    department: 'Quality Systems / IT',
    sodSummary: 'User/role provisioning & master data only; blocked from batch release, OOS/APS/Clearance approvals (SoD-06).',
  },
  PRODUCTION_OPERATOR: {
    role: 'PRODUCTION_OPERATOR',
    displayName: 'Sterile Production Operator',
    department: 'Sterile Manufacturing',
    sodSummary: 'RABS run operations, glove interventions/leak tests & custody handoff; blocked from QC testing & QA release (SoD-05).',
  },
  ANALYST: {
    role: 'ANALYST',
    displayName: 'QC Analytical Chemist',
    department: 'Analytical Chemistry',
    sodSummary: 'SAP lot intake, aliquoting/compositing, QC MIC testing & in-window stability pulls; blocked from peer verification & release.',
  },
  MICROBIOLOGIST: {
    role: 'MICROBIOLOGIST',
    displayName: 'QC Microbiologist / EM Specialist',
    department: 'QC Microbiology',
    sodSummary: 'Grade A/B EM readings, species ID, glove leak tests & APS Media Fill execution; blocked from APS approval & deviation closure (SoD-08).',
  },
  QC_REVIEWER: {
    role: 'QC_REVIEWER',
    displayName: 'QC Technical Reviewer',
    department: 'Quality Control',
    sodSummary: '4-eyes MIC verification (≠ analyst), SAP result sync, Dual E-Sign Stage 1 & controlled CoA reprint; blocked from Stage 2 release.',
  },
  QA_MANAGER: {
    role: 'QA_MANAGER',
    displayName: 'QA Compliance Manager',
    department: 'Quality Assurance',
    sodSummary: 'RABS Line Clearance, OOS/CAPA/CC/APS/Stability approvals & Non-Sterile Stage 2 release; blocked from Sterile/RABS final release.',
  },
  QP_APPROVER: {
    role: 'QP_APPROVER',
    displayName: 'Qualified Person (QP)',
    department: 'Qualified Person Office (Annex 16)',
    sodSummary: 'Final Stage 2 Usage Decision & CoA release for ALL lots (mandatory for Sterile/RABS); blocked from bench/shop-floor execution (SoD-07).',
  },
  VIEWER: {
    role: 'VIEWER',
    displayName: 'Compliance Auditor (Read-Only)',
    department: 'Regulatory Affairs',
    sodSummary: 'Read-only inspection access across all modules, CoAs, e-signatures, and hash-chain verification; 403 on all mutations.',
  },
}

export interface AuthUser {
  id: number
  email: string
  full_name: string
  role: UserRole
  department: string
  title: string
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser
    }
  }
}

export function signToken(user: AuthUser): string {
  return jwt.sign(
    {
      sub: user.id,
      email: user.email,
      role: user.role,
    },
    JWT_SECRET,
    { expiresIn: '12h' }
  )
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization
  if (!header?.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication required' })
    return
  }
  const token = header.slice(7)
  try {
    const payload = jwt.verify(token, JWT_SECRET) as unknown as { sub: number }
    const user = db
      .prepare(
        'SELECT id, email, full_name, role, department, title, active FROM users WHERE id = ?'
      )
      .get(payload.sub) as (AuthUser & { active: number }) | undefined

    if (!user || !user.active) {
      res.status(401).json({ error: 'User account inactive or not found' })
      return
    }
    req.user = {
      id: user.id,
      email: user.email,
      full_name: user.full_name,
      role: user.role,
      department: user.department,
      title: user.title,
    }
    next()
  } catch {
    res.status(401).json({ error: 'Invalid or expired session token' })
  }
}

export function auditRbacDenial(params: {
  actor: AuthUser
  action?: string
  entityType: string
  entityId: string | number
  summary: string
  sodRule?: string
}): void {
  recordAudit({
    actor: params.actor,
    action: params.action || 'RBAC_ACCESS_DENIED',
    entityType: params.entityType,
    entityId: String(params.entityId),
    summary: params.summary,
    reason: params.sodRule ? `GxP RBAC/SoD Enforcement (${params.sodRule})` : 'GxP RBAC Enforcement',
  })
}

export interface RoleGuardOptions {
  auditAction?: string
  adminAuditAction?: string
  entityType?: string
  sodRule?: string
  errorMessage?: string
}

export function requireRoleWithAudit(roles: UserRole[], options: RoleGuardOptions = {}) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }
    if (!roles.includes(req.user.role)) {
      const action =
        req.user.role === 'ADMIN' && options.adminAuditAction
          ? options.adminAuditAction
          : options.auditAction || 'RBAC_ACCESS_DENIED'
      const entityId = String(req.params.id || req.params.lotNumber || req.params.unitId || req.originalUrl)
      auditRbacDenial({
        actor: req.user,
        action,
        entityType: options.entityType || 'RBAC',
        entityId,
        summary: `Blocked ${req.user.full_name} (${req.user.role}) from ${req.method} ${req.originalUrl}. Required role: ${roles.join(' or ')}.`,
        sodRule: options.sodRule,
      })
      res.status(403).json({
        error:
          options.errorMessage ||
          `Insufficient permissions (${action}). Required role: ${roles.join(' or ')}.`,
        code: action,
      })
      return
    }
    next()
  }
}

export function requireRole(...roles: UserRole[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }
    if (!roles.includes(req.user.role)) {
      auditRbacDenial({
        actor: req.user,
        action: 'RBAC_ACCESS_DENIED',
        entityType: 'RBAC',
        entityId: String(req.params.id || req.params.lotNumber || req.originalUrl),
        summary: `Blocked ${req.user.full_name} (${req.user.role}) from ${req.method} ${req.originalUrl}. Required role: ${roles.join(' or ')}.`,
      })
      res.status(403).json({
        error: `Insufficient permissions. Required role: ${roles.join(' or ')}.`,
        code: 'RBAC_ACCESS_DENIED',
      })
      return
    }
    next()
  }
}

/**
 * SoD-01: QC Verifier !== Test Result Author (analyst_id)
 */
export function enforceSoD01SelfVerify(
  user: AuthUser,
  analystId: number | null,
  testId: number,
  sampleCode: string
): { allowed: true } | { allowed: false; status: 403; code: string; error: string } {
  if (analystId !== null && user.id === analystId) {
    auditRbacDenial({
      actor: user,
      action: 'TEST_SOD_SELF_VERIFY_BLOCKED',
      entityType: 'SampleTest',
      entityId: String(testId),
      summary: `Blocked self-verification (SoD-01): ${user.full_name} (${user.role}) attempted to verify own result on ${sampleCode}.`,
      sodRule: 'SoD-01',
    })
    return {
      allowed: false,
      status: 403,
      code: 'TEST_SOD_SELF_VERIFY_BLOCKED',
      error: 'Segregation of Duties violation (SoD-01): Four-eyes verification requires a verifier different from the test analyst.',
    }
  }
  return { allowed: true }
}

/**
 * SoD-02: RABS Line Clearance Approver !== RABS Run Creator
 */
export function enforceSoD02RabsClearance(
  user: AuthUser,
  createdById: number,
  runCode: string
): { allowed: true } | { allowed: false; status: 403; code: string; error: string } {
  if (user.id === createdById || user.role === 'PRODUCTION_OPERATOR') {
    auditRbacDenial({
      actor: user,
      action: 'RABS_SOD_VIOLATION_BLOCKED',
      entityType: 'RabsBatchRun',
      entityId: runCode,
      summary: `Blocked self-clearance / production clearance (SoD-02) by ${user.full_name} (${user.role}) on ${runCode}.`,
      sodRule: 'SoD-02',
    })
    return {
      allowed: false,
      status: 403,
      code: 'RABS_SOD_VIOLATION_BLOCKED',
      error: 'Segregation of Duties violation (SoD-02): RABS Line Clearance must be approved by an independent QA Manager or QP Approver.',
    }
  }
  return { allowed: true }
}

/**
 * SoD-03: Stage 2 QA/QP Final Release Approver !== Stage 1 QC Technical Reviewer
 */
export function enforceSoD03DualSign(
  user: AuthUser,
  qcReviewedById: number | null,
  entityId: string
): { allowed: true } | { allowed: false; status: 403; code: string; error: string } {
  if (qcReviewedById !== null && user.id === qcReviewedById) {
    auditRbacDenial({
      actor: user,
      action: 'UD_SOD_DUAL_SIGN_CONFLICT',
      entityType: 'BatchRelease',
      entityId,
      summary: `Blocked same-user dual e-signature (SoD-03): ${user.full_name} (${user.role}) already signed Stage 1 QC Review on ${entityId}.`,
      sodRule: 'SoD-03',
    })
    return {
      allowed: false,
      status: 403,
      code: 'UD_SOD_DUAL_SIGN_CONFLICT',
      error: 'Segregation of Duties violation (SoD-03): Dual E-Signature requires two distinct qualified individuals for Stage 1 and Stage 2.',
    }
  }
  return { allowed: true }
}

/**
 * SoD-04: Neither Stage 1 Reviewer nor Stage 2 Final Approver may be analyst_id on any test of the sample
 */
export function enforceSoD04AnalystConflict(
  user: AuthUser,
  sampleId: number,
  entityId: string
): { allowed: true } | { allowed: false; status: 403; code: string; error: string } {
  const authored = db
    .prepare(
      'SELECT COUNT(*) as c FROM sample_tests WHERE sample_id = ? AND analyst_id = ?'
    )
    .get(sampleId, user.id) as { c: number }
  if (authored.c > 0) {
    auditRbacDenial({
      actor: user,
      action: 'UD_SOD_ANALYST_CONFLICT',
      entityType: 'BatchRelease',
      entityId,
      summary: `Blocked test author (SoD-04): ${user.full_name} (${user.role}) authored analytical test results on ${entityId}.`,
      sodRule: 'SoD-04',
    })
    return {
      allowed: false,
      status: 403,
      code: 'UD_SOD_ANALYST_CONFLICT',
      error: 'Segregation of Duties violation (SoD-04): An analyst who authored test results on this batch cannot sign Stage 1 QC Review or Stage 2 Final Release.',
    }
  }
  return { allowed: true }
}

export function verifyUserPassword(userId: number, password: string): boolean {
  const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(userId) as
    | { password_hash: string }
    | undefined
  if (!row) return false
  return bcrypt.compareSync(password, row.password_hash)
}
