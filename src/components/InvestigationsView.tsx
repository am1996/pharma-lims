import { Lock, Plus } from 'lucide-react'
import React, { useEffect, useState } from 'react'
import { apiFetch } from '../api'
import type { Investigation, Sample, User } from '../types'
import { ESignModal, fmtDate, Modal, StatusBadge } from './ui'

export function InvestigationsView({
  user,
  onSelectSample,
  onNotify,
}: {
  user: User
  onSelectSample: (sampleId: number) => void
  onNotify: (msg: string, isError?: boolean) => void
}) {
  const [items, setItems] = useState<Investigation[]>([])
  const [samples, setSamples] = useState<Sample[]>([])
  const [typeFilter, setTypeFilter] = useState('All')
  const [showNew, setShowNew] = useState(false)
  const [active, setActive] = useState<Investigation | null>(null)
  const [closing, setClosing] = useState<Investigation | null>(null)
  const [phase1Target, setPhase1Target] = useState<Investigation | null>(null)
  const [retestTarget, setRetestTarget] = useState<Investigation | null>(null)
  const [resampleTarget, setResampleTarget] = useState<Investigation | null>(null)

  const canCreate = user.role !== 'VIEWER'
  const canEdit = ['QA_MANAGER', 'QP_APPROVER', 'QC_REVIEWER', 'ANALYST', 'MICROBIOLOGIST'].includes(user.role)
  const canQaOrQp = ['QA_MANAGER', 'QP_APPROVER'].includes(user.role)

  async function load() {
    const p = new URLSearchParams()
    if (typeFilter !== 'All') p.set('type', typeFilter)
    const [invRes, smpRes] = await Promise.all([
      apiFetch<{ investigations: Investigation[] }>(`/api/investigations?${p.toString()}`),
      apiFetch<{ samples: Sample[] }>('/api/samples'),
    ])
    setItems(invRes.investigations)
    setSamples(smpRes.samples)
  }

  useEffect(() => {
    void load()
  }, [typeFilter])

  return (
    <>
      <div className="panel">
        <div className="panel-header">
          <div className="toolbar" style={{ width: '100%' }}>
            <div className="tabs">
              {['All', 'OOS', 'OOT', 'Deviation', 'CAPA'].map((t) => (
                <button
                  key={t}
                  className={`tab-btn ${typeFilter === t ? 'active' : ''}`}
                  onClick={() => setTypeFilter(t)}
                >
                  {t}
                </button>
              ))}
            </div>
            {canCreate && (
              <button className="btn btn-primary" onClick={() => setShowNew(true)}>
                <Plus size={15} /> Open Investigation
              </button>
            )}
          </div>
        </div>

        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Record ID</th>
                <th>Type / Severity</th>
                <th>Title &amp; Summary</th>
                <th>Linked Sample</th>
                <th>Owner</th>
                <th>Target Close</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {items.map((inv) => (
                <tr key={inv.id} className="clickable" onClick={() => setActive(inv)}>
                  <td className="mono cell-primary">{inv.record_code}</td>
                  <td>
                    <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                      <StatusBadge value={inv.record_type} />
                      <StatusBadge value={inv.severity} />
                    </div>
                  </td>
                  <td style={{ maxWidth: 360 }}>
                    <div className="cell-primary">{inv.title}</div>
                    <div className="cell-sub" style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {inv.description}
                    </div>
                  </td>
                  <td>
                    {inv.related_sample_id ? (
                      <button
                        className="btn btn-ghost btn-sm mono"
                        style={{ padding: 0, color: 'var(--accent)', fontWeight: 600 }}
                        onClick={(e) => {
                          e.stopPropagation()
                          onSelectSample(inv.related_sample_id!)
                        }}
                      >
                        {inv.related_sample_code}
                      </button>
                    ) : '—'}
                  </td>
                  <td>{inv.owner_name}</td>
                  <td className="tabular">{fmtDate(inv.target_close_date)}</td>
                  <td><StatusBadge value={inv.status} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {showNew && (
        <NewInvestigationModal
          samples={samples}
          onClose={() => setShowNew(false)}
          onCreated={async (inv) => {
            setShowNew(false)
            onNotify(`Opened ${inv.record_code}.`)
            await load()
          }}
        />
      )}

      {active && (
        <InvestigationDetailModal
          inv={active}
          canEdit={canEdit && active.status !== 'Closed'}
          canClose={canQaOrQp && active.status !== 'Closed'}
          canOosGovern={canQaOrQp && active.record_type === 'OOS' && active.status !== 'Closed'}
          onClose={() => setActive(null)}
          onRequestCloseSign={() => setClosing(active)}
          onPhase1={() => setPhase1Target(active)}
          onAuthorizeRetest={() => setRetestTarget(active)}
          onAuthorizeResample={() => setResampleTarget(active)}
          onUpdated={async () => {
            onNotify(`Updated ${active.record_code}.`)
            await load()
            const fresh = await apiFetch<{ investigations: Investigation[] }>('/api/investigations')
            setActive(fresh.investigations.find((x) => x.id === active.id) || null)
          }}
        />
      )}

      {phase1Target && (
        <OosPhase1Modal
          user={user}
          inv={phase1Target}
          onClose={() => setPhase1Target(null)}
          onDone={async (msg) => {
            setPhase1Target(null)
            onNotify(msg)
            await load()
            const fresh = await apiFetch<{ investigations: Investigation[] }>('/api/investigations')
            setActive(fresh.investigations.find((x) => x.id === phase1Target.id) || null)
          }}
        />
      )}

      {retestTarget && (
        <ESignModal
          user={user}
          title={`Authorize OOS Retest — ${retestTarget.record_code}`}
          entityLabel={`${retestTarget.record_code} (Retest ${(retestTarget.retests_authorized_count ?? 0) + 1}/${retestTarget.max_retests_allowed ?? 2})`}
          defaultMeaning="OOS Retest Authorized"
          defaultReason="QA-authorized independent retest on original retained sample under FDA OOS protocol."
          onCancel={() => setRetestTarget(null)}
          onConfirm={async (payload) => {
            await apiFetch(`/api/investigations/${retestTarget.id}/authorize-retest`, {
              method: 'POST',
              body: JSON.stringify({ password: payload.password, rationale: payload.reason }),
            })
            setRetestTarget(null)
            onNotify(`Authorized OOS retest on ${retestTarget.record_code}.`)
            await load()
            const fresh = await apiFetch<{ investigations: Investigation[] }>('/api/investigations')
            setActive(fresh.investigations.find((x) => x.id === retestTarget.id) || null)
          }}
        />
      )}

      {resampleTarget && (
        <ESignModal
          user={user}
          title={`Authorize Phase II Resample — ${resampleTarget.record_code}`}
          entityLabel={`${resampleTarget.record_code} (Resample ${(resampleTarget.resamples_authorized_count ?? 0) + 1}/${resampleTarget.max_resamples_allowed ?? 1})`}
          defaultMeaning="OOS Resample Authorized"
          defaultReason="Phase II manufacturing investigation confirmed original sample container was damaged/unrepresentative."
          onCancel={() => setResampleTarget(null)}
          onConfirm={async (payload) => {
            await apiFetch(`/api/investigations/${resampleTarget.id}/authorize-resample`, {
              method: 'POST',
              body: JSON.stringify({ password: payload.password, rationale: payload.reason }),
            })
            setResampleTarget(null)
            onNotify(`Authorized Phase II OOS resample on ${resampleTarget.record_code}.`)
            await load()
            const fresh = await apiFetch<{ investigations: Investigation[] }>('/api/investigations')
            setActive(fresh.investigations.find((x) => x.id === resampleTarget.id) || null)
          }}
        />
      )}

      {closing && (
        <ESignModal
          user={user}
          title={`Close ${closing.record_code}`}
          entityLabel={closing.record_code}
          defaultMeaning="Investigation Closed"
          defaultReason="Root cause verified and CAPA effectiveness documented."
          onCancel={() => setClosing(null)}
          onConfirm={async (payload) => {
            await apiFetch(`/api/investigations/${closing.id}/close`, {
              method: 'POST',
              body: JSON.stringify({ password: payload.password, reason: payload.reason }),
            })
            setClosing(null)
            setActive(null)
            onNotify(`Closed ${closing.record_code} with electronic signature.`)
            await load()
          }}
        />
      )}
    </>
  )
}

function NewInvestigationModal({
  samples,
  onClose,
  onCreated,
}: {
  samples: Sample[]
  onClose: () => void
  onCreated: (inv: Investigation) => Promise<void>
}) {
  const target = new Date()
  target.setDate(target.getDate() + 10)
  const [form, setForm] = useState({
    record_type: 'Deviation',
    severity: 'Major',
    title: '',
    description: '',
    related_sample_id: '',
    target_close_date: target.toISOString().slice(0, 10),
    quarantine_sample: false,
  })
  const [error, setError] = useState('')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    try {
      const res = await apiFetch<{ investigation: Investigation }>('/api/investigations', {
        method: 'POST',
        body: JSON.stringify({
          ...form,
          related_sample_id: form.related_sample_id ? Number(form.related_sample_id) : null,
        }),
      })
      await onCreated(res.investigation)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to open investigation')
    }
  }

  return (
    <Modal
      title="Open OOS / OOT / Deviation / CAPA"
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="new-inv-form" className="btn btn-primary">Create Record</button>
        </>
      }
    >
      <form id="new-inv-form" onSubmit={submit} className="form-grid">
        {error && <div className="alert alert-danger" style={{ gridColumn: '1 / -1' }}>{error}</div>}
        <div className="form-field">
          <label>Record Type</label>
          <select className="input" value={form.record_type} onChange={(e) => setForm({ ...form, record_type: e.target.value })}>
            <option value="OOS">OOS (Out of Specification)</option>
            <option value="OOT">OOT (Out of Trend)</option>
            <option value="Deviation">Deviation</option>
            <option value="CAPA">CAPA</option>
          </select>
        </div>
        <div className="form-field">
          <label>Severity</label>
          <select className="input" value={form.severity} onChange={(e) => setForm({ ...form, severity: e.target.value })}>
            <option>Critical</option>
            <option>Major</option>
            <option>Minor</option>
          </select>
        </div>
        <div className="form-field full">
          <label>Title</label>
          <input className="input" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="Concise summary of finding…" required />
        </div>
        <div className="form-field full">
          <label>Event Description &amp; Immediate Containment</label>
          <textarea className="textarea" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Linked Sample (optional)</label>
          <select className="input" value={form.related_sample_id} onChange={(e) => setForm({ ...form, related_sample_id: e.target.value })}>
            <option value="">— None —</option>
            {samples.map((s) => (
              <option key={s.id} value={s.id}>{s.sample_code} — {s.product_name}</option>
            ))}
          </select>
        </div>
        <div className="form-field">
          <label>Target Closure Date</label>
          <input type="date" className="input" value={form.target_close_date} onChange={(e) => setForm({ ...form, target_close_date: e.target.value })} required />
        </div>
        {form.related_sample_id && (
          <label style={{ gridColumn: '1 / -1', display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
            <input
              type="checkbox"
              checked={form.quarantine_sample}
              onChange={(e) => setForm({ ...form, quarantine_sample: e.target.checked })}
            />
            Automatically move linked sample to Quarantine status
          </label>
        )}
      </form>
    </Modal>
  )
}

function InvestigationDetailModal({
  inv,
  canEdit,
  canClose,
  canOosGovern,
  onClose,
  onUpdated,
  onRequestCloseSign,
  onPhase1,
  onAuthorizeRetest,
  onAuthorizeResample,
}: {
  inv: Investigation
  canEdit: boolean
  canClose: boolean
  canOosGovern: boolean
  onClose: () => void
  onUpdated: () => Promise<void>
  onRequestCloseSign: () => void
  onPhase1: () => void
  onAuthorizeRetest: () => void
  onAuthorizeResample: () => void
}) {
  const [status, setStatus] = useState(inv.status)
  const [category, setCategory] = useState(inv.root_cause_category || '')
  const [rootCause, setRootCause] = useState(inv.root_cause || '')
  const [corrective, setCorrective] = useState(inv.corrective_action || '')
  const [preventive, setPreventive] = useState(inv.preventive_action || '')
  const [saving, setSaving] = useState(false)

  const retestsUsed = inv.retests_authorized_count ?? 0
  const maxRetests = inv.max_retests_allowed ?? 2
  const resamplesUsed = inv.resamples_authorized_count ?? 0
  const maxResamples = inv.max_resamples_allowed ?? 1

  async function save() {
    setSaving(true)
    try {
      await apiFetch(`/api/investigations/${inv.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          status: status === 'Closed' ? undefined : status,
          root_cause_category: category,
          root_cause: rootCause,
          corrective_action: corrective,
          preventive_action: preventive,
        }),
      })
      await onUpdated()
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      wide
      title={`${inv.record_code} — ${inv.title}`}
      subtitle={`${inv.record_type} · ${inv.severity} · Owner: ${inv.owner_name}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Close Window</button>
          {canOosGovern && (
            <>
              <button className="btn btn-secondary" onClick={onPhase1}>
                <Lock size={13} /> Phase I Decision
              </button>
              <button className="btn btn-secondary" onClick={onAuthorizeRetest} disabled={retestsUsed >= maxRetests}>
                Authorize Retest ({retestsUsed}/{maxRetests})
              </button>
              <button
                className="btn btn-secondary"
                onClick={onAuthorizeResample}
                disabled={inv.status !== 'Phase II Investigation' || resamplesUsed >= maxResamples}
              >
                Authorize Resample ({resamplesUsed}/{maxResamples})
              </button>
            </>
          )}
          {canEdit && (
            <button className="btn btn-secondary" onClick={() => void save()} disabled={saving}>
              {saving ? 'Saving…' : 'Save Updates'}
            </button>
          )}
          {canClose && (
            <button className="btn btn-primary" onClick={onRequestCloseSign}>
              <Lock size={14} /> QA/QP Sign &amp; Close
            </button>
          )}
        </>
      }
    >
      {inv.record_type === 'OOS' && (
        <div className="meta-grid" style={{ marginBottom: 12 }}>
          <div className="meta-item">
            <span>FDA OOS Phase Stepper</span>
            <strong>{inv.status}</strong>
          </div>
          <div className="meta-item">
            <span>Retests Authorized (Cap)</span>
            <strong className="mono">{retestsUsed} / {maxRetests}</strong>
          </div>
          <div className="meta-item">
            <span>Resamples Authorized (Phase II Cap)</span>
            <strong className="mono">{resamplesUsed} / {maxResamples}</strong>
          </div>
          <div className="meta-item">
            <span>OOS Disposition</span>
            <strong>{inv.oos_final_disposition || 'Pending Assessment'}</strong>
          </div>
        </div>
      )}
      <div className="meta-grid">
        <div className="meta-item">
          <span>Status</span>
          <strong><StatusBadge value={inv.status} /></strong>
        </div>
        <div className="meta-item">
          <span>Linked Sample</span>
          <strong className="mono">{inv.related_sample_code || '—'}</strong>
        </div>
        <div className="meta-item">
          <span>Opened</span>
          <strong>{fmtDate(inv.opened_at)}</strong>
        </div>
        <div className="meta-item">
          <span>Target Close</span>
          <strong>{fmtDate(inv.target_close_date)}</strong>
        </div>
      </div>

      <div className="alert alert-info">{inv.description}</div>

      <div className="form-grid">
        <div className="form-field">
          <label>Investigation Phase</label>
          <select className="input" value={status} onChange={(e) => setStatus(e.target.value as typeof status)} disabled={!canEdit}>
            <option>Open</option>
            <option>Phase I Lab Review</option>
            <option>Phase II Investigation</option>
            <option>Pending QA Closure</option>
            {inv.status === 'Closed' && <option>Closed</option>}
          </select>
        </div>
        <div className="form-field">
          <label>Root Cause Category</label>
          <input className="input" value={category} onChange={(e) => setCategory(e.target.value)} placeholder="Analytical / Equipment / Process / Material" disabled={!canEdit} />
        </div>
        <div className="form-field full">
          <label>Root Cause Assessment</label>
          <textarea className="textarea" value={rootCause} onChange={(e) => setRootCause(e.target.value)} disabled={!canEdit} />
        </div>
        <div className="form-field">
          <label>Corrective Action</label>
          <textarea className="textarea" value={corrective} onChange={(e) => setCorrective(e.target.value)} disabled={!canEdit} />
        </div>
        <div className="form-field">
          <label>Preventive Action (CAPA)</label>
          <textarea className="textarea" value={preventive} onChange={(e) => setPreventive(e.target.value)} disabled={!canEdit} />
        </div>
      </div>
    </Modal>
  )
}

function OosPhase1Modal({
  user,
  inv,
  onClose,
  onDone,
}: {
  user: User
  inv: Investigation
  onClose: () => void
  onDone: (msg: string) => Promise<void>
}) {
  const [labErrorFound, setLabErrorFound] = useState(false)
  const [assignableCause, setAssignableCause] = useState('')
  const [reason, setReason] = useState('Completed Phase I laboratory checklist and chromatogram review.')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    try {
      await apiFetch(`/api/investigations/${inv.id}/phase1-decision`, {
        method: 'POST',
        body: JSON.stringify({
          lab_error_found: labErrorFound,
          assignable_cause: assignableCause || undefined,
          reason,
          password,
        }),
      })
      await onDone(
        labErrorFound
          ? `Phase I assignable lab error signed on ${inv.record_code}; original OOS test marked invalidated (raw data preserved).`
          : `No lab error found on ${inv.record_code}; escalated to Phase II Full Manufacturing Investigation.`
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Phase I decision failed')
    }
  }

  return (
    <Modal
      title={`OOS Phase I Laboratory Decision — ${inv.record_code}`}
      subtitle={`Signing as ${user.full_name} (${user.role})`}
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="p1-form" className="btn btn-primary">
            <Lock size={13} /> E-Sign Phase I Decision
          </button>
        </>
      }
    >
      <form id="p1-form" onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {error && <div className="alert alert-danger">{error}</div>}
        <div className="form-field">
          <label>Phase I Laboratory Finding</label>
          <select className="input" value={labErrorFound ? 'true' : 'false'} onChange={(e) => setLabErrorFound(e.target.value === 'true')}>
            <option value="false">No Assignable Lab Error — Escalate to Phase II Manufacturing Investigation</option>
            <option value="true">Assignable Lab Error Confirmed — Invalidate Original OOS (Preserve Raw Data)</option>
          </select>
        </div>
        {labErrorFound && (
          <div className="form-field">
            <label>Objective Assignable Lab Cause (≥ 15 chars)</label>
            <textarea className="textarea" value={assignableCause} onChange={(e) => setAssignableCause(e.target.value)} placeholder="e.g., Volumetric flask #14 cracked during dilution; verified by supervisor" required />
          </div>
        )}
        <div className="form-field">
          <label>QA / QP Decision Rationale</label>
          <input className="input" value={reason} onChange={(e) => setReason(e.target.value)} required />
        </div>
        <div className="form-field">
          <label>21 CFR Part 11 Password Re-Authentication</label>
          <input type="password" className="input" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </div>
      </form>
    </Modal>
  )
}
