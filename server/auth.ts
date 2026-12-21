import bcrypt from 'bcryptjs'
import type { NextFunction, Request, Response } from 'express'
import jwt from 'jsonwebtoken'
import { db } from './db.js'

const JWT_SECRET = process.env.PHARMA_LIMS_JWT_SECRET || 'helios-pharmalims-dev-secret-change-in-prod-2026'

export type UserRole = 'ADMIN' | 'QA_MANAGER' | 'ANALYST' | 'VIEWER'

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

export function requireRole(...roles: UserRole[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }
    if (!roles.includes(req.user.role)) {
      res.status(403).json({
        error: `Insufficient permissions. Required role: ${roles.join(' or ')}.`,
      })
      return
    }
    next()
  }
}

export function verifyUserPassword(userId: number, password: string): boolean {
  const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(userId) as
    | { password_hash: string }
    | undefined
  if (!row) return false
  return bcrypt.compareSync(password, row.password_hash)
}
