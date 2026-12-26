import { CheckCircle2, KeyRound, Plus, Search, ShieldAlert, ShieldCheck } from 'lucide-react'
import React, { useEffect, useState } from 'react'
import { apiFetch } from '../api'
import type { AuditLog, ChangeControl, ESignature, RoleMetadata, User } from '../types'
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
  const [tab, setTab] = useState<'audit' | 'sigs' | 'users' | 'cc'>('audit')
  const [logs, setLogs] = useState<AuditLog[]>([])
  const [sigs, setSigs] = useState<ESignature[]>([])
  const [users, setUsers] = useState<User[]>([])
  const [roles, setRoles] = useState<RoleMetadata[]>([])
  const [changeControls, setChangeControls] = useState<ChangeControl[]>([])
  const [entityType, setEntityType] = useState('All')
  const [q, setQ] = useState('')
  const [report, setReport] = useState<IntegrityReport | null>(null)
  const [showNewUser, setShowNewUser] = useState(false)
  const [showNewCc, setShowNewCc] = useState(false)

  const isAdmin = user.role === 'ADMIN'
  const isQaOrQp = ['QA_MANAGER', 'QP_APPROVER'].includes(user.role)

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
    void apiFetch<{ roles: RoleMetadata[] }>('/api/rbac/roles').then((d) => setRoles(d.roles)).catch(() => {})
    void apiFetch<{ change_controls: ChangeControl[] }>('/api/change-controls').then((d) => setChangeControls(d.change_controls)).catch(() => {})
  }, [entityType])

  async function closeChangeControl(cc: ChangeControl) {
    try {
      await apiFetch(`/api/change-controls/${cc.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'Closed', reason: 'Change Control verified and closed by QA/QP.' }),
      })
      const d = await apiFetch<{ change_controls: ChangeControl[] }>('/api/change-controls')
      setChangeControls(d.change_controls)
      onNotify(`Closed Change Control ${cc.cc_code}.`)
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to close Change Control', true)
    }
  }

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
            8-Role RBAC ({users.length})
          </button>
          <button className={`tab-btn ${tab === 'cc' ? 'active' : ''}`} onClick={() => setTab('cc')}>
            Change Controls ({changeControls.length})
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
          {tab === 'cc' && isQaOrQp && (
            <button className="btn btn-primary" onClick={() => setShowNewCc(true)}>
              <Plus size={15} /> New Change Control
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
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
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

          {roles.length > 0 && (
            <div className="panel">
              <div className="panel-header">
                <strong>Master 8-Role GxP RBAC &amp; Segregation of Duties (SoD) Registry</strong>
              </div>
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Role Enum</th>
                      <th>Display Name</th>
                      <th>Department</th>
                      <th>GxP Authority &amp; SoD Boundary</th>
                    </tr>
                  </thead>
                  <tbody>
                    {roles.map((r) => (
                      <tr key={r.role}>
                        <td><span className="badge badge-accent mono">{r.role}</span></td>
                        <td className="cell-primary">{r.displayName}</td>
                        <td>{r.department}</td>
                        <td style={{ fontSize: 12.5 }}>{r.sodSummary}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {tab === 'cc' && (
        <div className="panel">
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>CC Code</th>
                  <th>Title &amp; Description</th>
                  <th>Scope (Product / Batch)</th>
                  <th>Release Hold</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {changeControls.map((cc) => (
                  <tr key={cc.id}>
                    <td className="mono cell-primary">{cc.cc_code}</td>
                    <td style={{ maxWidth: 340 }}>
                      <div className="cell-primary">{cc.title}</div>
                      <div className="cell-sub">{cc.description}</div>
                    </td>
                    <td className="mono" style={{ fontSize: 12 }}>
                      {cc.batch_number || cc.product_name || 'Facility / RABS'}
                    </td>
                    <td>
                      <span className={`badge ${cc.blocks_release ? 'badge-danger' : 'badge-neutral'}`}>
                        {cc.blocks_release ? 'Blocks Release' : 'Informational'}
                      </span>
                    </td>
                    <td><StatusBadge value={cc.status} /></td>
                    <td>
                      {isQaOrQp && cc.status !== 'Closed' && (
                        <button className="btn btn-primary btn-sm" onClick={() => void closeChangeControl(cc)}>
                          Close CC
                        </button>
                      )}
                    </td>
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

      {showNewCc && (
        <AddChangeControlModal
          onClose={() => setShowNewCc(false)}
          onCreated={async (code) => {
            setShowNewCc(false)
            const d = await apiFetch<{ change_controls: ChangeControl[] }>('/api/change-controls')
            setChangeControls(d.change_controls)
            onNotify(`Opened Change Control ${code}.`)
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
          <label>RBAC Role (8-Role GxP Registry)</label>
          <select className="input" value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
            <option value="ADMIN">ADMIN (System Administrator)</option>
            <option value="PRODUCTION_OPERATOR">PRODUCTION_OPERATOR (Sterile Operator)</option>
            <option value="ANALYST">ANALYST (QC Analytical Chemist)</option>
            <option value="MICROBIOLOGIST">MICROBIOLOGIST (QC Micro / EM)</option>
            <option value="QC_REVIEWER">QC_REVIEWER (QC Technical Reviewer)</option>
            <option value="QA_MANAGER">QA_MANAGER (QA Compliance Manager)</option>
            <option value="QP_APPROVER">QP_APPROVER (Qualified Person — Annex 16)</option>
            <option value="VIEWER">VIEWER (Compliance Auditor)</option>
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

function AddChangeControlModal({
  onClose,
  onCreated,
}: {
  onClose: () => void
  onCreated: (code: string) => Promise<void>
}) {
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [productName, setProductName] = useState('')
  const [batchNumber, setBatchNumber] = useState('')
  const [blocksRelease, setBlocksRelease] = useState(true)
  const [error, setError] = useState('')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    try {
      const res = await apiFetch<{ change_control: ChangeControl }>('/api/change-controls', {
        method: 'POST',
        body: JSON.stringify({
          title,
          description,
          product_name: productName || null,
          batch_number: batchNumber || null,
          blocks_release: blocksRelease,
        }),
      })
      await onCreated(res.change_control.cc_code)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create Change Control')
    }
  }

  return (
    <Modal
      title="Open Change Control Record (US-010)"
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="cc-form" className="btn btn-primary">Open Change Control</button>
        </>
      }
    >
      <form id="cc-form" onSubmit={submit} className="form-grid">
        {error && <div className="alert alert-danger" style={{ gridColumn: '1 / -1' }}>{error}</div>}
        <div className="form-field full">
          <label>Title</label>
          <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} required />
        </div>
        <div className="form-field full">
          <label>Description &amp; Impact</label>
          <textarea className="textarea" value={description} onChange={(e) => setDescription(e.target.value)} required />
        </div>
        <div className="form-field">
          <label>Affected Product (optional)</label>
          <input className="input" value={productName} onChange={(e) => setProductName(e.target.value)} />
        </div>
        <div className="form-field">
          <label>Affected Batch Number (optional)</label>
          <input className="input mono" value={batchNumber} onChange={(e) => setBatchNumber(e.target.value)} />
        </div>
        <label style={{ gridColumn: '1 / -1', display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
          <input type="checkbox" checked={blocksRelease} onChange={(e) => setBlocksRelease(e.target.checked)} />
          Blocks SAP Usage Decision A1/321 &amp; CoA release until Closed (Gate 6)
        </label>
      </form>
    </Modal>
  )
}
