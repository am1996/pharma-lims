import { Play, Plus } from 'lucide-react'
import React, { useEffect, useState } from 'react'
import { apiFetch } from '../api'
import type { StabilityPull, StabilityStudy, User } from '../types'
import { fmtDate, Modal, StatusBadge } from './ui'

export function StabilityView({
  user,
  onSelectSample,
  onNotify,
}: {
  user: User
  onSelectSample: (sampleId: number) => void
  onNotify: (msg: string, isError?: boolean) => void
}) {
  const [studies, setStudies] = useState<StabilityStudy[]>([])
  const [showNew, setShowNew] = useState(false)
  const [editingPull, setEditingPull] = useState<{ study: StabilityStudy; pull: StabilityPull } | null>(null)

  const canEdit = ['ADMIN', 'QA_MANAGER', 'ANALYST'].includes(user.role)

  async function load() {
    const data = await apiFetch<{ studies: StabilityStudy[] }>('/api/stability')
    setStudies(data.studies)
  }

  useEffect(() => {
    void load()
  }, [])

  async function executePull(study: StabilityStudy, pull: StabilityPull) {
    try {
      const res = await apiFetch<{ sampleCode: string }>(`/api/stability/pulls/${pull.id}/execute`, {
        method: 'POST',
      })
      onNotify(`Pulled ${pull.timepoint_label} for ${study.study_code} → registered ${res.sampleCode}.`)
      await load()
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to execute pull', true)
    }
  }

  return (
    <>
      <div className="toolbar">
        <div>
          <h2 style={{ fontSize: 16, fontWeight: 650 }}>ICH Q1A Stability Studies &amp; Pull Schedule</h2>
          <p className="cell-sub">Long-term, intermediate, and accelerated chamber pull execution with live assay trend charts</p>
        </div>
        {canEdit && (
          <button className="btn btn-primary" onClick={() => setShowNew(true)}>
            <Plus size={15} /> New Stability Study
          </button>
        )}
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
        {studies.map((study) => (
          <div key={study.id} className="panel">
            <div className="panel-header">
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  <h3 className="mono">{study.study_code}</h3>
                  <strong>{study.product_name}</strong>
                  <StatusBadge value={study.status} />
                </div>
                <p>
                  Batch <span className="mono">{study.batch_number}</span> · {study.condition} · Chamber{' '}
                  <span className="mono">{study.chamber_code}</span> · {study.packaging} · Protocol{' '}
                  <span className="mono">{study.protocol_ref}</span>
                </p>
              </div>
              <span className="cell-sub">Lead: {study.lead_analyst}</span>
            </div>

            <div className="panel-body">
              <div className="two-col" style={{ alignItems: 'center' }}>
                <div>
                  <div className="demo-accounts-title" style={{ marginBottom: 10 }}>
                    Pull Timepoint Matrix
                  </div>
                  <div className="pull-pills">
                    {study.pulls.map((p) => {
                      const cls =
                        p.status === 'Completed'
                          ? 'done'
                          : p.status === 'In Testing' || p.status === 'Pulled'
                            ? 'testing'
                            : p.status === 'Due Soon' || p.status === 'Overdue'
                              ? 'due'
                              : ''
                      return (
                        <div key={p.id} className={`pull-card ${cls}`}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                            <strong className="mono">{p.timepoint_label}</strong>
                            <StatusBadge value={p.status} />
                          </div>
                          <div className="cell-sub">{fmtDate(p.scheduled_date)}</div>
                          {p.assay_result !== null && (
                            <div className="mono" style={{ fontSize: 12.5, fontWeight: 600 }}>
                              Assay: {p.assay_result}%
                            </div>
                          )}
                          {p.sample_id && (
                            <button
                              className="btn btn-ghost btn-sm mono"
                              style={{ padding: '2px 0', justifyContent: 'flex-start', color: 'var(--accent)', fontSize: 11.5 }}
                              onClick={() => onSelectSample(p.sample_id!)}
                            >
                              {p.sample_code}
                            </button>
                          )}
                          {canEdit && !p.sample_code && ['Scheduled', 'Due Soon', 'Overdue'].includes(p.status) && (
                            <button
                              className="btn btn-primary btn-sm"
                              style={{ marginTop: 4 }}
                              onClick={() => void executePull(study, p)}
                            >
                              <Play size={11} /> Execute Pull
                            </button>
                          )}
                          {canEdit && (p.sample_code || p.status === 'Completed' || p.status === 'In Testing') && (
                            <button
                              className="btn btn-secondary btn-sm"
                              style={{ marginTop: 4 }}
                              onClick={() => setEditingPull({ study, pull: p })}
                            >
                              {p.assay_result !== null ? 'Update Assay' : 'Log Assay %'}
                            </button>
                          )}
                        </div>
                      )
                    })}
                  </div>
                </div>

                <div>
                  <div className="demo-accounts-title" style={{ marginBottom: 8 }}>
                    Assay Potency Trend (% LC · Spec 95–105%)
                  </div>
                  <AssayTrendChart pulls={study.pulls} />
                </div>
              </div>
            </div>
          </div>
        ))}
      </div>

      {showNew && (
        <NewStudyModal
          onClose={() => setShowNew(false)}
          onCreated={async (s) => {
            setShowNew(false)
            onNotify(`Created stability study ${s.study_code} with auto-generated pull schedule.`)
            await load()
          }}
        />
      )}

      {editingPull && (
        <UpdatePullModal
          study={editingPull.study}
          pull={editingPull.pull}
          onClose={() => setEditingPull(null)}
          onSaved={async () => {
            setEditingPull(null)
            onNotify(`Updated ${editingPull.pull.timepoint_label} assay record.`)
            await load()
          }}
        />
      )}
    </>
  )
}

function AssayTrendChart({ pulls }: { pulls: StabilityPull[] }) {
  const points = pulls.filter((p) => p.assay_result !== null)
  if (points.length === 0) {
    return (
      <div
        style={{
          border: '1px dashed var(--border-strong)',
          borderRadius: 9,
          padding: 24,
          textAlign: 'center',
          color: 'var(--text-muted)',
          fontSize: 12.5,
        }}
      >
        No assay trend data recorded yet. Execute pulls and log assay results to plot potency decay.
      </div>
    )
  }

  const w = 360
  const h = 150
  const padL = 38
  const padR = 16
  const padT = 16
  const padB = 26
  const yMin = 93
  const yMax = 104
  const maxM = Math.max(6, ...points.map((p) => p.timepoint_months))

  const xPos = (m: number) => padL + (m / maxM) * (w - padL - padR)
  const yPos = (v: number) => {
    const clamped = Math.max(yMin, Math.min(yMax, v))
    return padT + ((yMax - clamped) / (yMax - yMin)) * (h - padT - padB)
  }

  const polyline = points.map((p) => `${xPos(p.timepoint_months)},${yPos(p.assay_result!)}`).join(' ')
  const specLowY = yPos(95)

  return (
    <div style={{ background: 'var(--bg-subtle)', border: '1px solid var(--border-subtle)', borderRadius: 9, padding: 10 }}>
      <svg viewBox={`0 0 ${w} ${h}`} style={{ width: '100%', height: 150, display: 'block' }}>
        {/* Grid */}
        {[95, 98, 100, 102].map((val) => (
          <g key={val}>
            <line
              x1={padL}
              y1={yPos(val)}
              x2={w - padR}
              y2={yPos(val)}
              stroke={val === 95 ? 'hsl(354, 65%, 58%)' : 'hsl(205, 16%, 85%)'}
              strokeDasharray={val === 95 ? '4 3' : undefined}
              strokeWidth={1}
            />
            <text x={padL - 6} y={yPos(val) + 3.5} textAnchor="end" fontSize="9.5" fill="hsl(206, 12%, 45%)" fontFamily="IBM Plex Mono">
              {val}%
            </text>
          </g>
        ))}

        {/* Spec Lower Limit label */}
        <text x={w - padR - 2} y={specLowY - 4} textAnchor="end" fontSize="8.5" fill="hsl(354, 70%, 42%)" fontFamily="IBM Plex Mono">
          LSL 95.0%
        </text>

        {/* Trend Line */}
        <polyline fill="none" stroke="hsl(174, 72%, 28%)" strokeWidth={2.2} points={polyline} />

        {/* Data Points */}
        {points.map((p) => (
          <g key={p.id}>
            <circle cx={xPos(p.timepoint_months)} cy={yPos(p.assay_result!)} r={4} fill="#fff" stroke="hsl(174, 72%, 28%)" strokeWidth={2} />
            <text x={xPos(p.timepoint_months)} y={h - 8} textAnchor="middle" fontSize="9.5" fill="hsl(206, 12%, 45%)" fontFamily="IBM Plex Mono">
              {p.timepoint_label}
            </text>
            <text x={xPos(p.timepoint_months)} y={yPos(p.assay_result!) - 8} textAnchor="middle" fontSize="9" fill="hsl(206, 30%, 18%)" fontFamily="IBM Plex Mono" fontWeight={600}>
              {p.assay_result}%
            </text>
          </g>
        ))}
      </svg>
    </div>
  )
}

function NewStudyModal({ onClose, onCreated }: { onClose: () => void; onCreated: (s: StabilityStudy) => Promise<void> }) {
  const [form, setForm] = useState({
    product_name: 'Amoxicillin 500mg Capsules',
    batch_number: 'AMX-2612-S3',
    protocol_ref: 'PROT-STB-2026-18',
    condition: '25°C / 60% RH (Long-Term)',
    chamber_code: 'STAB-01',
    packaging: 'Alu-Alu Cold Form Blister',
    start_date: new Date().toISOString().slice(0, 10),
    duration_months: '24',
    notes: '',
  })
  const [error, setError] = useState('')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    try {
      const res = await apiFetch<{ study: StabilityStudy }>('/api/stability', {
        method: 'POST',
        body: JSON.stringify({ ...form, duration_months: Number(form.duration_months) }),
      })
      await onCreated(res.study)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create stability study')
    }
  }

  return (
    <Modal
      title="Create Stability Study"
      subtitle="Automatically generates ICH pull schedule timepoints from T0 through study duration."
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="stb-form" className="btn btn-primary">Create Study</button>
        </>
      }
    >
      <form id="stb-form" onSubmit={submit} className="form-grid">
        {error && <div className="alert alert-danger" style={{ gridColumn: '1 / -1' }}>{error}</div>}
        <div className="form-field full">
          <label>Product Name</label>
          <input className="input" value={form.product_name} onChange={(e) => setForm({ ...form, product_name: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Batch Number</label>
          <input className="input mono" value={form.batch_number} onChange={(e) => setForm({ ...form, batch_number: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Protocol Reference</label>
          <input className="input mono" value={form.protocol_ref} onChange={(e) => setForm({ ...form, protocol_ref: e.target.value })} required />
        </div>
        <div className="form-field full">
          <label>ICH Storage Condition</label>
          <select className="input" value={form.condition} onChange={(e) => setForm({ ...form, condition: e.target.value })}>
            <option>25°C / 60% RH (Long-Term)</option>
            <option>30°C / 65% RH (Intermediate)</option>
            <option>40°C / 75% RH (Accelerated)</option>
            <option>5°C ± 3°C (Refrigerated)</option>
          </select>
        </div>
        <div className="form-field">
          <label>Chamber Code</label>
          <input className="input mono" value={form.chamber_code} onChange={(e) => setForm({ ...form, chamber_code: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Duration (Months)</label>
          <select className="input" value={form.duration_months} onChange={(e) => setForm({ ...form, duration_months: e.target.value })}>
            <option value="6">6 Months (Accelerated)</option>
            <option value="12">12 Months (Intermediate)</option>
            <option value="24">24 Months (Long-Term)</option>
            <option value="36">36 Months (Extended)</option>
          </select>
        </div>
        <div className="form-field">
          <label>Packaging Configuration</label>
          <input className="input" value={form.packaging} onChange={(e) => setForm({ ...form, packaging: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Study Start Date</label>
          <input type="date" className="input" value={form.start_date} onChange={(e) => setForm({ ...form, start_date: e.target.value })} required />
        </div>
      </form>
    </Modal>
  )
}

function UpdatePullModal({
  study,
  pull,
  onClose,
  onSaved,
}: {
  study: StabilityStudy
  pull: StabilityPull
  onClose: () => void
  onSaved: () => Promise<void>
}) {
  const [assay, setAssay] = useState(pull.assay_result !== null ? String(pull.assay_result) : '')
  const [status, setStatus] = useState(pull.status)
  const [notes, setNotes] = useState(pull.notes || '')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    await apiFetch(`/api/stability/pulls/${pull.id}`, {
      method: 'PATCH',
      body: JSON.stringify({
        assay_result: assay !== '' ? Number(assay) : undefined,
        status,
        notes,
      }),
    })
    await onSaved()
  }

  return (
    <Modal
      title={`Record Assay — ${study.study_code} ${pull.timepoint_label}`}
      subtitle={`${study.product_name} (${study.condition})`}
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="pull-upd-form" className="btn btn-primary">Save</button>
        </>
      }
    >
      <form id="pull-upd-form" onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 13 }}>
        <div className="form-field">
          <label>Assay Result (% LC)</label>
          <input type="number" step="0.01" className="input mono" value={assay} onChange={(e) => setAssay(e.target.value)} placeholder="e.g., 98.4" required />
        </div>
        <div className="form-field">
          <label>Timepoint Status</label>
          <select className="input" value={status} onChange={(e) => setStatus(e.target.value as typeof status)}>
            <option>In Testing</option>
            <option>Completed</option>
            <option>Pulled</option>
          </select>
        </div>
        <div className="form-field">
          <label>Notes</label>
          <textarea className="textarea" value={notes} onChange={(e) => setNotes(e.target.value)} />
        </div>
      </form>
    </Modal>
  )
}
