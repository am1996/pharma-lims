import { Lock, X } from 'lucide-react'
import React, { useState } from 'react'
import type { SampleTest, User } from '../types'

export function fmtDate(iso?: string | null): string {
  if (!iso) return '—'
  const d = new Date(iso.length === 10 ? `${iso}T00:00:00` : iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
}

export function fmtDateTime(iso?: string | null): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export function initials(name: string): string {
  return name
    .replace(/^Dr\.\s*/i, '')
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() || '')
    .join('')
}

export function specText(t: Pick<SampleTest, 'parameter_type' | 'min_limit' | 'max_limit' | 'unit' | 'expected_text'>): string {
  if (t.parameter_type === 'Text') return t.expected_text || 'Conforms'
  const u = t.unit ? ` ${t.unit}` : ''
  if (t.min_limit !== null && t.max_limit !== null) return `${t.min_limit} – ${t.max_limit}${u}`
  if (t.min_limit !== null) return `≥ ${t.min_limit}${u}`
  if (t.max_limit !== null) return `≤ ${t.max_limit}${u}`
  return '—'
}

export function resultText(t: Pick<SampleTest, 'parameter_type' | 'result_numeric' | 'result_text' | 'unit'>): string {
  if (t.parameter_type === 'Text') return t.result_text || '—'
  if (t.result_numeric === null || t.result_numeric === undefined) return '—'
  return `${t.result_numeric}${t.unit ? ` ${t.unit}` : ''}`
}

export function StatusBadge({ value }: { value: string }) {
  const v = value.toLowerCase()
  let cls = 'badge-neutral'
  if (
    [
      'released', 'pass', 'operational', 'available', 'verified', 'completed', 'closed', 'active',
      'qualified', 'cleared', 'within limits', 'ud_posted', 'reviewed', 'approved', 'force-completed',
    ].includes(v)
  ) {
    cls = 'badge-good'
  } else if (
    [
      'fail', 'oos', 'quarantined', 'expired', 'out of service', 'rejected', 'critical', 'overdue',
      'locked - deviation', 'halted - breach', 'action', 'failed - quarantined', 'reversed', 'cancelled', 'revoked', 'on hold',
    ].includes(v)
  ) {
    cls = 'badge-danger'
  } else if (
    [
      'pending qa', 'low stock', 'expiring soon', 'due calibration', 'due soon', 'major', 'in maintenance',
      'phase i lab review', 'phase ii investigation', 'pending qa closure', 'oot',
      'alert', 'sanitization required', 'replacement required', 'tightened',
    ].includes(v)
  ) {
    cls = 'badge-warn'
  } else if (
    [
      'in testing', 'in progress', 'received', 'submitted', 'urgent', 'scheduled', 'deviation', 'capa',
      'in filling', 'in incubation', 'rel', 'insp', 'in review', 'normal', 'reduced', 'skip',
    ].includes(v)
  ) {
    cls = 'badge-info'
  }
  return <span className={`badge ${cls}`}>{value}</span>
}

export function Modal({
  title,
  subtitle,
  wide,
  onClose,
  children,
  footer,
}: {
  title: string
  subtitle?: string
  wide?: boolean
  onClose: () => void
  children: React.ReactNode
  footer?: React.ReactNode
}) {
  return (
    <div
      className="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className={`modal ${wide ? 'wide' : ''}`} role="dialog" aria-modal="true">
        <div className="modal-header no-print">
          <div>
            <h3>{title}</h3>
            {subtitle && <p className="cell-sub">{subtitle}</p>}
          </div>
          <button className="btn btn-ghost" onClick={onClose} aria-label="Close modal">
            <X size={18} />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-footer no-print">{footer}</div>}
      </div>
    </div>
  )
}

export function ESignModal({
  user,
  title,
  entityLabel,
  defaultMeaning,
  defaultReason = '',
  onCancel,
  onConfirm,
}: {
  user: User
  title: string
  entityLabel: string
  defaultMeaning: string
  defaultReason?: string
  onCancel: () => void
  onConfirm: (payload: { password: string; meaning: string; reason: string }) => Promise<void>
}) {
  const [meaning, setMeaning] = useState(defaultMeaning)
  const [reason, setReason] = useState(defaultReason)
  const [password, setPassword] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    if (!password) {
      setError('Password re-authentication is required to apply an electronic signature.')
      return
    }
    if (reason.trim().length < 4) {
      setError('Please enter a rationale/reason of at least 4 characters.')
      return
    }
    setSubmitting(true)
    try {
      await onConfirm({ password, meaning, reason: reason.trim() })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Signature failed.')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal
      title={title}
      subtitle="21 CFR Part 11 Electronic Signature Re-Authentication"
      onClose={onCancel}
      footer={
        <>
          <button type="button" className="btn btn-secondary" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" form="esign-form" className="btn btn-primary" disabled={submitting}>
            <Lock size={14} />
            {submitting ? 'Verifying…' : 'Apply Electronic Signature'}
          </button>
        </>
      }
    >
      <form id="esign-form" onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div className="alert alert-info">
          <Lock size={16} style={{ flexShrink: 0, marginTop: 2 }} />
          <div>
            Signing record <strong className="mono">{entityLabel}</strong> as{' '}
            <strong>{user.full_name}</strong> ({user.email}, {user.role}). This signature is legally
            binding and immutably recorded in the SHA-256 audit chain.
          </div>
        </div>
        {error && <div className="alert alert-danger">{error}</div>}
        <div className="form-field">
          <label>Signature Meaning</label>
          <select className="input" value={meaning} onChange={(e) => setMeaning(e.target.value)}>
            <option value={defaultMeaning}>{defaultMeaning}</option>
            <option value="Reviewed & Approved">Reviewed &amp; Approved</option>
            <option value="Quality Release Authorized">Quality Release Authorized</option>
            <option value="Investigation Closed">Investigation Closed</option>
          </select>
        </div>
        <div className="form-field">
          <label>Reason / QA Statement</label>
          <textarea
            className="textarea"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="e.g., All pharmacopeial specifications met and raw chromatograms verified."
            required
          />
        </div>
        <div className="form-field">
          <label>Re-enter Account Password</label>
          <input
            type="password"
            className="input"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Enter password to confirm identity"
            autoFocus
            required
          />
        </div>
      </form>
    </Modal>
  )
}
