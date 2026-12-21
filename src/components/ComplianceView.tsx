import { CheckCircle2, KeyRound, Plus, Search, ShieldAlert, ShieldCheck } from 'lucide-react'
import React, { useEffect, useState } from 'react'
import { apiFetch } from '../api'
import type { AuditLog, ESignature, User } from '../types'
import { fmtDateTime, Modal, StatusBadge } from './ui'

interface IntegrityReport {
  valid: boolean
  totalEntries: number
  brokenAtId: number | null
  latestHash: string
  checkedAt: string
}

export function ComplianceView({
  user,
  onNotify,
}: {
  user: User
  onNotify: (msg: string, isError?: boolean) => void
}) {
  const [tab, setTab] = useState<'audit' | 'sigs' | 'users'>('audit')
  const [logs, setLogs] = useState<AuditLog[]>([])
  const [sigs, setSigs] = useState<ESignature[]>([])
  const [users, setUsers] = useState<User[]>([])
  const [entityType, setEntityType] = useState('All')
  const [q, setQ] = useState('')
  const [report, setReport] = useState<IntegrityReport | null>(null)
  const [showNewUser, setShowNewUser] = useState(false)

  const isAdmin = user.role === 'ADMIN'

  async function loadAudit() {
    const p = new URLSearchParams()
    if (entityType !== 'All') p.set('entity_type', entityType)
    if (q.trim()) p.set('q', q.trim())
    const data = await apiFetch<{ logs: AuditLog[] }>(`/api/audit-logs?${p.toString()}`)
    setLogs(data.logs)
  }

  async function verifyChain() {
    const res = await apiFetch<IntegrityReport>('/api/audit-logs/verify')
    setReport(res)
    onNotify(res.valid ? `Audit chain verified (${res.totalEntries} intact entries).` : 'Audit chain integrity mismatch detected!', !res.valid)
  }

  useEffect(() => {
    void loadAudit()
    void apiFetch<{ signatures: ESignature[] }>('/api/e-signatures').then((d) => setSigs(d.signatures))
    void apiFetch<{ users: User[] }>('/api/users').then((d) => setUsers(d.users))
  }, [entityType])

  async function toggleUserActive(u: User) {
    try {
      await apiFetch(`/api/users/${u.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ active: !u.active }),
      })
      const d = await apiFetch<{ users: User[] }>('/api/users')
      setUsers(d.users)
      onNotify(`Updated status for ${u.full_name}.`)
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to update user', true)
    }
  }

  return (
    <>
      <div className="toolbar">
        <div className="tabs">
          <button className={`tab-btn ${tab === 'audit' ? 'active' : ''}`} onClick={() => setTab('audit')}>
            Audit Trail ({logs.length})
          </button>
          <button className={`tab-btn ${tab === 'sigs' ? 'active' : ''}`} onClick={() => setTab('sigs')}>
            E-Signatures ({sigs.length})
          </button>
          <button className={`tab-btn ${tab === 'users' ? 'active' : ''}`} onClick={() => setTab('users')}>
            RBAC Users ({users.length})
          </button>
        </div>

        <div className="toolbar-group">
          <button className="btn btn-secondary" onClick={() => void verifyChain()}>
            <ShieldCheck size={15} /> Verify SHA-256 Chain
          </button>
          {tab === 'users' && isAdmin && (
            <button className="btn btn-primary" onClick={() => setShowNewUser(true)}>
              <Plus size={15} /> Add User
            </button>
          )}
        </div>
      </div>

      {report && (
        <div className={`alert ${report.valid ? 'alert-good' : 'alert-danger'}`}>
          {report.valid ? <CheckCircle2 size={16} style={{ marginTop: 2 }} /> : <ShieldAlert size={16} style={{ marginTop: 2 }} />}
          <div>
            <strong>{report.valid ? 'Hash Chain Integrity Verified' : `Integrity Failure at Entry #${report.brokenAtId}`}</strong>
            <div style={{ fontSize: 12, marginTop: 2 }}>
              Checked {report.totalEntries} immutable audit entries at {fmtDateTime(report.checkedAt)}. Latest hash:{' '}
              <span className="mono">{report.latestHash.slice(0, 32)}…</span>
            </div>
          </div>
        </div>
      )}

      {tab === 'audit' && (
        <div className="panel">
          <div className="panel-header">
            <div className="toolbar-group">
              <div className="search-wrap">
                <Search size={15} />
                <input
                  className="input with-icon"
                  placeholder="Search user, entity ID, summary…"
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && void loadAudit()}
                />
              </div>
              <select className="select" value={entityType} onChange={(e) => setEntityType(e.target.value)}>
                <option value="All">All Entity Types</option>
                <option>Sample</option>
                <option>SampleTest</option>
                <option>Reagent</option>
                <option>Equipment</option>
                <option>Investigation</option>
                <option>StabilityStudy</option>
                <option>StabilityPull</option>
                <option>User</option>
                <option>Session</option>
              </select>
              <button className="btn btn-secondary btn-sm" onClick={() => void loadAudit()}>Filter</button>
            </div>
          </div>
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Timestamp</th>
                  <th>Actor / Role</th>
                  <th>Action</th>
                  <th>Entity</th>
                  <th>Summary &amp; Reason</th>
                  <th>Entry Hash</th>
                </tr>
              </thead>
              <tbody>
                {logs.map((l) => (
                  <tr key={l.id}>
                    <td className="mono" style={{ color: 'var(--text-muted)' }}>{l.id}</td>
                    <td className="mono" style={{ whiteSpace: 'nowrap', fontSize: 11.5 }}>{fmtDateTime(l.timestamp)}</td>
                    <td>
                      <div className="cell-primary">{l.user_name}</div>
                      <div className="cell-sub mono">{l.user_role}</div>
                    </td>
                    <td className="mono" style={{ fontSize: 11.5 }}>{l.action}</td>
                    <td>
                      <div className="mono cell-primary">{l.entity_id}</div>
                      <div className="cell-sub">{l.entity_type}</div>
                    </td>
                    <td style={{ maxWidth: 340 }}>
                      <div>{l.summary}</div>
                      {l.reason && <div className="cell-sub">Reason: {l.reason}</div>}
                    </td>
                    <td className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                      {l.entry_hash.slice(0, 14)}…
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'sigs' && (
        <div className="panel">
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Signed At</th>
                  <th>Signer</th>
                  <th>Meaning</th>
                  <th>Record</th>
                  <th>Statement / Reason</th>
                  <th>Signature Hash</th>
                </tr>
              </thead>
              <tbody>
                {sigs.map((s) => (
                  <tr key={s.id}>
                    <td className="mono" style={{ whiteSpace: 'nowrap', fontSize: 11.5 }}>{fmtDateTime(s.signed_at)}</td>
                    <td>
                      <div className="cell-primary">{s.signer_name}</div>
                      <div className="cell-sub mono">{s.signer_email} · {s.signer_role}</div>
                    </td>
                    <td><StatusBadge value="Verified" /> <span style={{ marginLeft: 4 }}>{s.meaning}</span></td>
                    <td className="mono cell-primary">{s.entity_type}: {s.entity_id}</td>
                    <td style={{ maxWidth: 280 }}>{s.reason}</td>
                    <td className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                      <KeyRound size={12} style={{ verticalAlign: -2, marginRight: 4 }} />
                      {s.signature_hash.slice(0, 18)}…
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'users' && (
        <div className="panel">
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>User</th>
                  <th>Email</th>
                  <th>Department / Title</th>
                  <th>Role</th>
                  <th>Status</th>
                  {isAdmin && <th>Actions</th>}
                </tr>
              </thead>
              <tbody>
                {users.map((u) => (
                  <tr key={u.id}>
                    <td className="cell-primary">{u.full_name}</td>
                    <td className="mono" style={{ fontSize: 12 }}>{u.email}</td>
                    <td>
                      <div>{u.department}</div>
                      <div className="cell-sub">{u.title}</div>
                    </td>
                    <td><span className="badge badge-accent mono">{u.role}</span></td>
                    <td><StatusBadge value={u.active ? 'Active' : 'Inactive'} /></td>
                    {isAdmin && (
                      <td>
                        {u.id !== user.id && (
                          <button className="btn btn-secondary btn-sm" onClick={() => void toggleUserActive(u)}>
                            {u.active ? 'Deactivate' : 'Reactivate'}
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {showNewUser && (
        <AddUserModal
          onClose={() => setShowNewUser(false)}
          onCreated={async () => {
            setShowNewUser(false)
            const d = await apiFetch<{ users: User[] }>('/api/users')
            setUsers(d.users)
            onNotify('Created new user account.')
          }}
        />
      )}
    </>
  )
}

function AddUserModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => Promise<void> }) {
  const [form, setForm] = useState({
    full_name: '',
    email: '',
    role: 'ANALYST',
    department: 'Analytical Chemistry',
    title: 'QC Analyst',
    password: '',
  })
  const [error, setError] = useState('')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    try {
      await apiFetch('/api/users', { method: 'POST', body: JSON.stringify(form) })
      await onCreated()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create user')
    }
  }

  return (
    <Modal
      title="Create RBAC User Account"
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="add-user-form" className="btn btn-primary">Create Account</button>
        </>
      }
    >
      <form id="add-user-form" onSubmit={submit} className="form-grid">
        {error && <div className="alert alert-danger" style={{ gridColumn: '1 / -1' }}>{error}</div>}
        <div className="form-field">
          <label>Full Name</label>
          <input className="input" value={form.full_name} onChange={(e) => setForm({ ...form, full_name: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Work Email</label>
          <input type="email" className="input" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>RBAC Role</label>
          <select className="input" value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
            <option value="ANALYST">ANALYST</option>
            <option value="QA_MANAGER">QA_MANAGER</option>
            <option value="VIEWER">VIEWER (Auditor)</option>
            <option value="ADMIN">ADMIN</option>
          </select>
        </div>
        <div className="form-field">
          <label>Department</label>
          <input className="input" value={form.department} onChange={(e) => setForm({ ...form, department: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Title</label>
          <input className="input" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Initial Password (min 8 chars)</label>
          <input type="password" minLength={8} className="input" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} required />
        </div>
      </form>
    </Modal>
  )
}
