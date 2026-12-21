import {
  AlertTriangle,
  ArrowRightLeft,
  CheckCircle2,
  FileCheck2,
  Lock,
  Plus,
  Printer,
  Search,
  ShieldAlert,
} from 'lucide-react'
import React, { useEffect, useState } from 'react'
import { apiFetch } from '../api'
import type {
  CustodyEvent,
  Equipment,
  ESignature,
  Investigation,
  Sample,
  SampleTest,
  User,
} from '../types'
import { ESignModal, fmtDate, fmtDateTime, Modal, resultText, specText, StatusBadge } from './ui'

const PRODUCTS = [
  'Amoxicillin 500mg Capsules',
  'Metformin HCl 850mg Tablets',
  'Atorvastatin Calcium API',
  'WFI — Water for Injection',
  'Lisinopril 10mg Tablets',
]

interface SampleDetailPayload {
  sample: Sample
  custody: CustodyEvent[]
  tests: SampleTest[]
  signatures: ESignature[]
  investigations: Investigation[]
}

export function SamplesView({
  user,
  selectedSampleId,
  onClearSelected,
  onNotify,
}: {
  user: User
  selectedSampleId: number | null
  onClearSelected: () => void
  onNotify: (msg: string, isError?: boolean) => void
}) {
  const [samples, setSamples] = useState<Sample[]>([])
  const [equipment, setEquipment] = useState<Equipment[]>([])
  const [statusFilter, setStatusFilter] = useState('All')
  const [typeFilter, setTypeFilter] = useState('All')
  const [query, setQuery] = useState('')
  const [showRegister, setShowRegister] = useState(false)
  const [detail, setDetail] = useState<SampleDetailPayload | null>(null)
  const [detailTab, setDetailTab] = useState<'tests' | 'custody' | 'sigs'>('tests')
  const [showCustodyModal, setShowCustodyModal] = useState(false)
  const [showCoaModal, setShowCoaModal] = useState(false)
  const [showReleaseSign, setShowReleaseSign] = useState(false)
  const [editingTest, setEditingTest] = useState<SampleTest | null>(null)

  const canEdit = ['ADMIN', 'QA_MANAGER', 'ANALYST'].includes(user.role)
  const canQa = ['ADMIN', 'QA_MANAGER'].includes(user.role)

  async function loadList() {
    const params = new URLSearchParams()
    if (statusFilter !== 'All') params.set('status', statusFilter)
    if (typeFilter !== 'All') params.set('type', typeFilter)
    if (query.trim()) params.set('q', query.trim())
    const data = await apiFetch<{ samples: Sample[] }>(`/api/samples?${params.toString()}`)
    setSamples(data.samples)
  }

  async function openDetail(id: number) {
    const data = await apiFetch<SampleDetailPayload>(`/api/samples/${id}`)
    setDetail(data)
    setDetailTab('tests')
  }

  useEffect(() => {
    void loadList()
  }, [statusFilter, typeFilter])

  useEffect(() => {
    apiFetch<{ equipment: Equipment[] }>('/api/equipment')
      .then((d) => setEquipment(d.equipment))
      .catch(() => {})
  }, [])

  useEffect(() => {
    if (selectedSampleId) {
      void openDetail(selectedSampleId)
      onClearSelected()
    }
  }, [selectedSampleId])

  const allTestsVerified =
    detail && detail.tests.length > 0 && detail.tests.every((t) => t.status === 'Verified')
  const anyTestFailed = detail && detail.tests.some((t) => t.pass_fail === 'Fail')

  async function handleVerifyTest(t: SampleTest) {
    try {
      await apiFetch(`/api/tests/${t.id}/verify`, { method: 'POST' })
      onNotify(`Verified ${t.test_name}.`)
      if (detail) await openDetail(detail.sample.id)
      await loadList()
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Verification failed', true)
    }
  }

  async function handleQuickOos(t: SampleTest) {
    if (!detail) return
    try {
      const target = new Date()
      target.setDate(target.getDate() + 5)
      const res = await apiFetch<{ investigation: Investigation }>('/api/investigations', {
        method: 'POST',
        body: JSON.stringify({
          record_type: 'OOS',
          severity: 'Critical',
          title: `OOS: ${detail.sample.product_name} — ${t.test_name} (${resultText(t)})`,
          description: `Auto-escalated from sample ${detail.sample.sample_code}. Result ${resultText(t)} failed specification (${specText(t)}).`,
          related_sample_id: detail.sample.id,
          related_test_id: t.id,
          target_close_date: target.toISOString().slice(0, 10),
          quarantine_sample: true,
        }),
      })
      onNotify(`Opened ${res.investigation.record_code} and quarantined ${detail.sample.sample_code}.`)
      await openDetail(detail.sample.id)
      await loadList()
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to open OOS', true)
    }
  }

  async function handleQuarantine() {
    if (!detail) return
    try {
      await apiFetch(`/api/samples/${detail.sample.id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'Quarantined', reason: 'Manual QA hold placed pending review.' }),
      })
      onNotify(`Sample ${detail.sample.sample_code} placed in Quarantine.`)
      await openDetail(detail.sample.id)
      await loadList()
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to quarantine sample', true)
    }
  }

  return (
    <>
      <div className="panel">
        <div className="panel-header">
          <div className="toolbar" style={{ width: '100%' }}>
            <div className="toolbar-group">
              <div className="search-wrap">
                <Search size={15} />
                <input
                  className="input with-icon"
                  placeholder="Search sample ID, product, batch…"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && void loadList()}
                />
              </div>
              <select className="select" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
                <option value="All">All Statuses</option>
                <option value="Received">Received</option>
                <option value="In Testing">In Testing</option>
                <option value="Pending QA">Pending QA</option>
                <option value="Released">Released</option>
                <option value="Quarantined">Quarantined</option>
                <option value="Rejected">Rejected</option>
              </select>
              <select className="select" value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)}>
                <option value="All">All Types</option>
                <option value="Raw Material">Raw Material</option>
                <option value="In-Process">In-Process</option>
                <option value="Finished Product">Finished Product</option>
                <option value="Stability">Stability</option>
                <option value="Water System">Water System</option>
              </select>
              <button className="btn btn-secondary btn-sm" onClick={() => void loadList()}>
                Filter
              </button>
            </div>
            {canEdit && (
              <button className="btn btn-primary" onClick={() => setShowRegister(true)}>
                <Plus size={15} /> Register Sample
              </button>
            )}
          </div>
        </div>

        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Sample ID</th>
                <th>Product &amp; Batch</th>
                <th>Type</th>
                <th>Storage Location</th>
                <th>QC Progress</th>
                <th>CoA</th>
                <th>Status</th>
                <th>Due</th>
              </tr>
            </thead>
            <tbody>
              {samples.length === 0 ? (
                <tr>
                  <td colSpan={8}>
                    <div className="empty-state">No samples match your current filters.</div>
                  </td>
                </tr>
              ) : (
                samples.map((s) => {
                  const total = s.test_total || 0
                  const verified = s.test_verified || 0
                  const pct = total ? Math.round((verified / total) * 100) : 0
                  return (
                    <tr key={s.id} className="clickable" onClick={() => void openDetail(s.id)}>
                      <td>
                        <div className="mono cell-primary">{s.sample_code}</div>
                        <div className="cell-sub">{s.priority}</div>
                      </td>
                      <td>
                        <div className="cell-primary">{s.product_name}</div>
                        <div className="cell-sub mono">{s.batch_number}</div>
                      </td>
                      <td>{s.sample_type}</td>
                      <td>
                        <div>{s.storage_location}</div>
                        <div className="cell-sub">{s.storage_condition}</div>
                      </td>
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <div className="progress-track">
                            <div
                              className={`progress-fill ${(s.test_failed || 0) > 0 ? 'danger' : pct === 100 ? 'good' : ''}`}
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                          <span className="mono" style={{ fontSize: 11.5 }}>
                            {verified}/{total}
                          </span>
                        </div>
                      </td>
                      <td className="mono" style={{ fontSize: 12 }}>
                        {s.coa_number || '—'}
                      </td>
                      <td>
                        <StatusBadge value={s.status} />
                      </td>
                      <td className="tabular">{fmtDate(s.due_date)}</td>
                    </tr>
                  )
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Register Sample Modal */}
      {showRegister && (
        <RegisterSampleModal
          onClose={() => setShowRegister(false)}
          onCreated={async (created) => {
            setShowRegister(false)
            onNotify(`Registered sample ${created.sample_code} with auto-assigned specs.`)
            await loadList()
            await openDetail(created.id)
          }}
        />
      )}

      {/* Sample Detail Modal */}
      {detail && (
        <Modal
          wide
          title={`${detail.sample.sample_code} — ${detail.sample.product_name}`}
          subtitle={`Batch ${detail.sample.batch_number} · ${detail.sample.sample_type} · ${detail.sample.supplier_or_line}`}
          onClose={() => setDetail(null)}
          footer={
            <>
              {canEdit && detail.sample.status !== 'Released' && (
                <button className="btn btn-secondary" onClick={() => setShowCustodyModal(true)}>
                  <ArrowRightLeft size={14} /> Log Custody Transfer
                </button>
              )}
              {canQa && !['Released', 'Quarantined', 'Rejected'].includes(detail.sample.status) && (
                <button className="btn btn-danger" onClick={() => void handleQuarantine()}>
                  <ShieldAlert size={14} /> Quarantine
                </button>
              )}
              <button className="btn btn-secondary" onClick={() => setShowCoaModal(true)}>
                <FileCheck2 size={14} /> {detail.sample.coa_number ? 'View / Print CoA' : 'Preview CoA'}
              </button>
              {canQa && !detail.sample.coa_number && allTestsVerified && !anyTestFailed && (
                <button className="btn btn-primary" onClick={() => setShowReleaseSign(true)}>
                  <Lock size={14} /> Sign &amp; Release CoA
                </button>
              )}
            </>
          }
        >
          <div className="meta-grid">
            <div className="meta-item">
              <span>Status</span>
              <strong><StatusBadge value={detail.sample.status} /></strong>
            </div>
            <div className="meta-item">
              <span>Quantity</span>
              <strong className="mono">{detail.sample.quantity_received} {detail.sample.unit}</strong>
            </div>
            <div className="meta-item">
              <span>Storage Location</span>
              <strong>{detail.sample.storage_location}</strong>
            </div>
            <div className="meta-item">
              <span>Condition</span>
              <strong>{detail.sample.storage_condition}</strong>
            </div>
            <div className="meta-item">
              <span>Certificate of Analysis</span>
              <strong className="mono">{detail.sample.coa_number || 'Not Released'}</strong>
            </div>
            <div className="meta-item">
              <span>Due Date</span>
              <strong>{fmtDate(detail.sample.due_date)}</strong>
            </div>
          </div>

          {detail.investigations.length > 0 && (
            <div className="alert alert-danger">
              <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
              <div>
                Linked investigation(s):{' '}
                {detail.investigations.map((inv) => (
                  <strong key={inv.id} className="mono" style={{ marginRight: 8 }}>
                    {inv.record_code} ({inv.status})
                  </strong>
                ))}
              </div>
            </div>
          )}

          <div className="tabs">
            <button className={`tab-btn ${detailTab === 'tests' ? 'active' : ''}`} onClick={() => setDetailTab('tests')}>
              QC Tests ({detail.tests.length})
            </button>
            <button className={`tab-btn ${detailTab === 'custody' ? 'active' : ''}`} onClick={() => setDetailTab('custody')}>
              Chain of Custody ({detail.custody.length})
            </button>
            <button className={`tab-btn ${detailTab === 'sigs' ? 'active' : ''}`} onClick={() => setDetailTab('sigs')}>
              E-Signatures ({detail.signatures.length})
            </button>
          </div>

          {detailTab === 'tests' && (
            <div className="table-wrap" style={{ border: '1px solid var(--border-subtle)', borderRadius: 9 }}>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Test / Method</th>
                    <th>Specification</th>
                    <th>Result</th>
                    <th>Verdict</th>
                    <th>Status</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.tests.map((t) => (
                    <tr key={t.id}>
                      <td>
                        <div className="cell-primary">{t.test_name}</div>
                        <div className="cell-sub mono">
                          {t.method_code}{t.instrument_code ? ` · ${t.instrument_code}` : ''}
                        </div>
                      </td>
                      <td className="mono" style={{ fontSize: 12 }}>{specText(t)}</td>
                      <td className="mono cell-primary">{resultText(t)}</td>
                      <td><StatusBadge value={t.pass_fail} /></td>
                      <td><StatusBadge value={t.status} /></td>
                      <td>
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          {canEdit && detail.sample.status !== 'Released' && t.status !== 'Verified' && (
                            <button className="btn btn-secondary btn-sm" onClick={() => setEditingTest(t)}>
                              {t.pass_fail === 'Pending' ? 'Enter Result' : 'Edit'}
                            </button>
                          )}
                          {canQa && t.status === 'Submitted' && (
                            <button className="btn btn-primary btn-sm" onClick={() => void handleVerifyTest(t)}>
                              <CheckCircle2 size={12} /> Verify
                            </button>
                          )}
                          {canEdit && t.pass_fail === 'Fail' && (
                            <button className="btn btn-danger btn-sm" onClick={() => void handleQuickOos(t)}>
                              Open OOS
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {detailTab === 'custody' && (
            <div className="timeline">
              {detail.custody.map((c) => (
                <div key={c.id} className="timeline-item">
                  <span className="timeline-dot" />
                  <div className="timeline-title">
                    <StatusBadge value={c.event_type} />
                    <span>{c.to_location}</span>
                    {c.from_location && c.from_location !== c.to_location && (
                      <span className="cell-sub">from {c.from_location}</span>
                    )}
                  </div>
                  <div className="timeline-meta">
                    {c.handled_by_name} · {fmtDateTime(c.timestamp)}
                  </div>
                  {c.condition_notes && <div className="timeline-note">{c.condition_notes}</div>}
                </div>
              ))}
            </div>
          )}

          {detailTab === 'sigs' && (
            detail.signatures.length === 0 ? (
              <div className="empty-state">No electronic signatures applied to this sample yet.</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {detail.signatures.map((sig) => (
                  <div key={sig.id} className="sig-box">
                    <div>
                      <div className="cell-primary">
                        {sig.meaning} — {sig.signer_name} ({sig.signer_role})
                      </div>
                      <div className="cell-sub">{sig.reason}</div>
                      <div className="cell-sub mono" style={{ marginTop: 3 }}>
                        SHA-256: {sig.signature_hash.slice(0, 32)}…
                      </div>
                    </div>
                    <div className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                      {fmtDateTime(sig.signed_at)}
                    </div>
                  </div>
                ))}
              </div>
            )
          )}
        </Modal>
      )}

      {/* Custody Transfer Modal */}
      {showCustodyModal && detail && (
        <CustodyModal
          currentLocation={detail.sample.storage_location}
          onClose={() => setShowCustodyModal(false)}
          onSubmit={async (payload) => {
            await apiFetch(`/api/samples/${detail.sample.id}/custody`, {
              method: 'POST',
              body: JSON.stringify(payload),
            })
            setShowCustodyModal(false)
            onNotify('Chain of custody event logged.')
            await openDetail(detail.sample.id)
            await loadList()
          }}
        />
      )}

      {/* Enter Test Result Modal */}
      {editingTest && detail && (
        <TestResultModal
          test={editingTest}
          equipment={equipment}
          onClose={() => setEditingTest(null)}
          onSaved={async () => {
            setEditingTest(null)
            onNotify(`Recorded result for ${editingTest.test_name}.`)
            await openDetail(detail.sample.id)
            await loadList()
          }}
        />
      )}

      {/* 21 CFR Part 11 CoA Release E-Signature Modal */}
      {showReleaseSign && detail && (
        <ESignModal
          user={user}
          title="Release Certificate of Analysis (CoA)"
          entityLabel={detail.sample.sample_code}
          defaultMeaning="CoA Released"
          defaultReason="All pharmacopeial QC tests verified and compliant with specifications."
          onCancel={() => setShowReleaseSign(false)}
          onConfirm={async (payload) => {
            const res = await apiFetch<{ coaNumber: string }>(`/api/samples/${detail.sample.id}/release-coa`, {
              method: 'POST',
              body: JSON.stringify(payload),
            })
            setShowReleaseSign(false)
            onNotify(`Released ${res.coaNumber} with verified electronic signature.`)
            await openDetail(detail.sample.id)
            await loadList()
            setShowCoaModal(true)
          }}
        />
      )}

      {/* Printable Certificate of Analysis Modal */}
      {showCoaModal && detail && (
        <CoaPreviewModal sampleId={detail.sample.id} onClose={() => setShowCoaModal(false)} />
      )}
    </>
  )
}

function RegisterSampleModal({
  onClose,
  onCreated,
}: {
  onClose: () => void
  onCreated: (sample: Sample) => Promise<void>
}) {
  const defaultDue = new Date()
  defaultDue.setDate(defaultDue.getDate() + 7)
  const [form, setForm] = useState({
    product_name: PRODUCTS[0],
    batch_number: `AMX-2612-N${Math.floor(Math.random() * 90 + 10)}`,
    sample_type: 'Finished Product',
    lot_size: '200,000 caps',
    quantity_received: '100',
    unit: 'capsules',
    supplier_or_line: 'Packaging Line 2',
    storage_condition: '15–25°C / Dry',
    storage_location: 'Sample Reception Airlock',
    priority: 'Routine',
    due_date: defaultDue.toISOString().slice(0, 10),
    notes: '',
    assign_product_specs: true,
  })
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    setSaving(true)
    try {
      const res = await apiFetch<{ sample: Sample }>('/api/samples', {
        method: 'POST',
        body: JSON.stringify({
          ...form,
          quantity_received: Number(form.quantity_received),
        }),
      })
      await onCreated(res.sample)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to register sample.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      title="Register New Laboratory Sample"
      subtitle="Auto-generates unique Sample ID, logs initial Chain of Custody, and assigns product QC specifications."
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="reg-sample-form" className="btn btn-primary" disabled={saving}>
            {saving ? 'Registering…' : 'Register Sample'}
          </button>
        </>
      }
    >
      <form id="reg-sample-form" onSubmit={submit} className="form-grid">
        {error && <div className="alert alert-danger full" style={{ gridColumn: '1 / -1' }}>{error}</div>}
        <div className="form-field full">
          <label>Product / Material Name</label>
          <select className="input" value={form.product_name} onChange={(e) => setForm({ ...form, product_name: e.target.value })}>
            {PRODUCTS.map((p) => <option key={p} value={p}>{p}</option>)}
          </select>
        </div>
        <div className="form-field">
          <label>Batch / Lot Number</label>
          <input className="input mono" value={form.batch_number} onChange={(e) => setForm({ ...form, batch_number: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Sample Type</label>
          <select className="input" value={form.sample_type} onChange={(e) => setForm({ ...form, sample_type: e.target.value })}>
            <option>Raw Material</option>
            <option>In-Process</option>
            <option>Finished Product</option>
            <option>Stability</option>
            <option>Water System</option>
          </select>
        </div>
        <div className="form-field">
          <label>Quantity Received</label>
          <input type="number" step="any" min="0.01" className="input mono" value={form.quantity_received} onChange={(e) => setForm({ ...form, quantity_received: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Unit</label>
          <input className="input" value={form.unit} onChange={(e) => setForm({ ...form, unit: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Supplier / Mfg Line</label>
          <input className="input" value={form.supplier_or_line} onChange={(e) => setForm({ ...form, supplier_or_line: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Storage Location</label>
          <input className="input" value={form.storage_location} onChange={(e) => setForm({ ...form, storage_location: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Storage Condition</label>
          <input className="input" value={form.storage_condition} onChange={(e) => setForm({ ...form, storage_condition: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Priority &amp; Target Due Date</label>
          <div style={{ display: 'flex', gap: 8 }}>
            <select className="input" style={{ width: '44%' }} value={form.priority} onChange={(e) => setForm({ ...form, priority: e.target.value })}>
              <option>Routine</option>
              <option>Urgent</option>
              <option>Critical</option>
            </select>
            <input type="date" className="input" value={form.due_date} onChange={(e) => setForm({ ...form, due_date: e.target.value })} required />
          </div>
        </div>
        <div className="form-field full">
          <label>Condition / Sampling Notes</label>
          <textarea className="textarea" value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} placeholder="Seal ID, sampling plan reference, container integrity…" />
        </div>
        <label style={{ gridColumn: '1 / -1', display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
          <input
            type="checkbox"
            checked={form.assign_product_specs}
            onChange={(e) => setForm({ ...form, assign_product_specs: e.target.checked })}
          />
          Automatically assign master pharmacopeial QC test specifications for this product
        </label>
      </form>
    </Modal>
  )
}

function CustodyModal({
  currentLocation,
  onClose,
  onSubmit,
}: {
  currentLocation: string
  onClose: () => void
  onSubmit: (payload: { event_type: string; to_location: string; condition_notes: string }) => Promise<void>
}) {
  const [eventType, setEventType] = useState('Transferred')
  const [toLocation, setToLocation] = useState('Lab B — Suite 204')
  const [notes, setNotes] = useState('')
  const [error, setError] = useState('')

  async function handle(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    try {
      await onSubmit({ event_type: eventType, to_location: toLocation, condition_notes: notes })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to log custody transfer.')
    }
  }

  return (
    <Modal
      title="Log Chain of Custody Transfer"
      subtitle={`Current location: ${currentLocation}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="custody-form" className="btn btn-primary">Record Custody Event</button>
        </>
      }
    >
      <form id="custody-form" onSubmit={handle} style={{ display: 'flex', flexDirection: 'column', gap: 13 }}>
        {error && <div className="alert alert-danger">{error}</div>}
        <div className="form-field">
          <label>Event Type</label>
          <select className="input" value={eventType} onChange={(e) => setEventType(e.target.value)}>
            <option>Transferred</option>
            <option>Checked Out</option>
            <option>Returned</option>
            <option>Storage Change</option>
            <option>Disposed</option>
          </select>
        </div>
        <div className="form-field">
          <label>Destination Location</label>
          <input className="input" value={toLocation} onChange={(e) => setToLocation(e.target.value)} required />
        </div>
        <div className="form-field">
          <label>Seal / Condition Notes</label>
          <textarea className="textarea" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Verify tamper-evident seal, temperature exposure, quantity withdrawn…" required />
        </div>
      </form>
    </Modal>
  )
}

export function TestResultModal({
  test,
  equipment,
  onClose,
  onSaved,
}: {
  test: SampleTest
  equipment: Equipment[]
  onClose: () => void
  onSaved: () => Promise<void>
}) {
  const [val, setVal] = useState(
    test.parameter_type === 'Numeric'
      ? test.result_numeric !== null ? String(test.result_numeric) : ''
      : test.result_text || ''
  )
  const [instId, setInstId] = useState<string>(test.instrument_id ? String(test.instrument_id) : '')
  const [notes, setNotes] = useState(test.notes || '')
  const [reason, setReason] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  const previewPass = (() => {
    if (!val.trim()) return null
    if (test.parameter_type === 'Numeric') {
      const n = Number(val)
      if (Number.isNaN(n)) return null
      if (test.min_limit !== null && n < test.min_limit) return 'Fail'
      if (test.max_limit !== null && n > test.max_limit) return 'Fail'
      return 'Pass'
    }
    if (test.expected_text) {
      const e = test.expected_text.toLowerCase()
      const a = val.toLowerCase()
      return a === e || a.includes('conforms') || a.includes('matches') ? 'Pass' : 'Fail'
    }
    return 'Pass'
  })()

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    setSaving(true)
    try {
      await apiFetch(`/api/tests/${test.id}/result`, {
        method: 'PATCH',
        body: JSON.stringify({
          result_numeric: test.parameter_type === 'Numeric' ? Number(val) : null,
          result_text: test.parameter_type === 'Text' ? val : null,
          instrument_id: instId ? Number(instId) : null,
          notes,
          reason: reason || undefined,
        }),
      })
      await onSaved()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save test result.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      title={`Enter Result — ${test.test_name}`}
      subtitle={`${test.method_code} · Acceptance Criteria: ${specText(test)}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="result-form" className="btn btn-primary" disabled={saving}>
            {saving ? 'Saving…' : 'Submit Result'}
          </button>
        </>
      }
    >
      <form id="result-form" onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 13 }}>
        {error && <div className="alert alert-danger">{error}</div>}
        <div className="form-field">
          <label>
            Observed Result {test.unit ? `(${test.unit})` : ''}
          </label>
          <input
            type={test.parameter_type === 'Numeric' ? 'number' : 'text'}
            step="any"
            className="input mono"
            value={val}
            onChange={(e) => setVal(e.target.value)}
            placeholder={test.parameter_type === 'Text' ? test.expected_text || 'Conforms' : 'Enter numeric value'}
            autoFocus
            required
          />
          {previewPass && (
            <div style={{ marginTop: 4 }}>
              Auto-evaluation: <StatusBadge value={previewPass} />
              {previewPass === 'Fail' && (
                <span className="cell-sub" style={{ marginLeft: 8, color: 'var(--crimson)' }}>
                  Out-of-Specification detected — QA escalation will be available.
                </span>
              )}
            </div>
          )}
        </div>
        <div className="form-field">
          <label>Instrument Used</label>
          <select className="input" value={instId} onChange={(e) => setInstId(e.target.value)}>
            <option value="">— Select Instrument —</option>
            {equipment.map((eq) => (
              <option key={eq.id} value={eq.id} disabled={eq.status === 'Out of Service'}>
                {eq.asset_code} — {eq.name} ({eq.status})
              </option>
            ))}
          </select>
        </div>
        <div className="form-field">
          <label>Analytical Notes / Raw Data Reference</label>
          <textarea className="textarea" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Injection sequence ID, RSD %, dilution notes…" />
        </div>
        {test.pass_fail !== 'Pending' && (
          <div className="form-field">
            <label>Reason for Modification (Audit Trail)</label>
            <input className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g., Transcription correction per raw chromatogram" />
          </div>
        )}
      </form>
    </Modal>
  )
}

function CoaPreviewModal({ sampleId, onClose }: { sampleId: number; onClose: () => void }) {
  const [data, setData] = useState<{
    company: { name: string; facility: string; address: string; accreditation: string }
    sample: Sample
    tests: SampleTest[]
    signatures: ESignature[]
    generatedAt: string
  } | null>(null)

  useEffect(() => {
    apiFetch(`/api/samples/${sampleId}/coa`).then((d) => setData(d as typeof data))
  }, [sampleId])

  return (
    <Modal
      wide
      title="Certificate of Analysis (CoA)"
      subtitle={data?.sample.coa_number || 'Draft Preview — Not Officially Released'}
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Close</button>
          <button className="btn btn-primary" onClick={() => window.print()}>
            <Printer size={14} /> Print / Save PDF
          </button>
        </>
      }
    >
      {!data ? (
        <div className="empty-state">Generating Certificate of Analysis…</div>
      ) : (
        <div className="coa-sheet printable-coa">
          <div className="coa-header">
            <div>
              <h2>{data.company.name}</h2>
              <div className="cell-sub">{data.company.facility}</div>
              <div className="cell-sub">{data.company.address}</div>
              <div className="cell-sub mono" style={{ marginTop: 4 }}>{data.company.accreditation}</div>
            </div>
            <div>
              <div className={`coa-stamp ${data.sample.coa_number ? '' : 'pending'}`}>
                {data.sample.coa_number ? 'RELEASED' : 'DRAFT PREVIEW'}
              </div>
              <div className="mono" style={{ fontSize: 11.5, marginTop: 6, textAlign: 'right' }}>
                {data.sample.coa_number || 'UNASSIGNED'}
              </div>
            </div>
          </div>

          <div className="meta-grid">
            <div className="meta-item">
              <span>Product Name</span>
              <strong>{data.sample.product_name}</strong>
            </div>
            <div className="meta-item">
              <span>Batch / Lot Number</span>
              <strong className="mono">{data.sample.batch_number}</strong>
            </div>
            <div className="meta-item">
              <span>Sample ID</span>
              <strong className="mono">{data.sample.sample_code}</strong>
            </div>
            <div className="meta-item">
              <span>Sample Type</span>
              <strong>{data.sample.sample_type}</strong>
            </div>
            <div className="meta-item">
              <span>Supplier / Line</span>
              <strong>{data.sample.supplier_or_line}</strong>
            </div>
            <div className="meta-item">
              <span>Date Received</span>
              <strong>{fmtDate(data.sample.received_at)}</strong>
            </div>
          </div>

          <table className="data-table" style={{ border: '1px solid var(--border-subtle)' }}>
            <thead>
              <tr>
                <th>Analytical Test</th>
                <th>Compendial Method</th>
                <th>Specification Limit</th>
                <th>Result</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {data.tests.map((t) => (
                <tr key={t.id}>
                  <td className="cell-primary">{t.test_name}</td>
                  <td className="mono" style={{ fontSize: 11.5 }}>{t.method_code}</td>
                  <td className="mono" style={{ fontSize: 12 }}>{specText(t)}</td>
                  <td className="mono cell-primary">{resultText(t)}</td>
                  <td><StatusBadge value={t.pass_fail} /></td>
                </tr>
              ))}
            </tbody>
          </table>

          {data.signatures.length > 0 && (
            <div>
              <div className="demo-accounts-title" style={{ marginBottom: 8 }}>
                Electronic Authorization (21 CFR Part 11)
              </div>
              {data.signatures.map((sig) => (
                <div key={sig.id} className="sig-box">
                  <div>
                    <strong>{sig.signer_name}</strong> · {sig.signer_role} ({sig.meaning})
                    <div className="cell-sub">{sig.reason}</div>
                    <div className="cell-sub mono">Signature Hash: {sig.signature_hash}</div>
                  </div>
                  <div className="mono" style={{ fontSize: 11.5 }}>{fmtDateTime(sig.signed_at)}</div>
                </div>
              ))}
            </div>
          )}

          <div className="cell-sub" style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 10, display: 'flex', justifyContent: 'space-between' }}>
            <span>Controlled electronic record generated by PharmaLIMS.</span>
            <span className="mono">Printed {fmtDateTime(data.generatedAt)}</span>
          </div>
        </div>
      )}
    </Modal>
  )
}
