import {
  AlertTriangle,
  ArrowRightLeft,
  CheckCircle2,
  FileCheck2,
  GitBranch,
  Layers,
  Lock,
  Plus,
  Printer,
  RotateCcw,
  Search,
  ShieldAlert,
} from 'lucide-react'
import React, { useEffect, useState } from 'react'
import { apiFetch } from '../api'
import type {
  CoaPrintLog,
  CustodyEvent,
  DispositionCheck,
  Equipment,
  ESignature,
  Investigation,
  Reagent,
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
  'Bevacizumab 25mg/mL Sterile Injection',
]

interface SampleDetailPayload {
  sample: Sample
  parent?: Partial<Sample> | null
  aliquots?: Sample[]
  composite_sources?: Array<{ id: number; source_sample_id: number; source_sample_code: string; quantity_contributed: number; unit: string; container_ref: string }>
  custody: CustodyEvent[]
  tests: SampleTest[]
  signatures: ESignature[]
  investigations: Investigation[]
  coa_print_logs?: CoaPrintLog[]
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
  const [reagents, setReagents] = useState<Reagent[]>([])
  const [statusFilter, setStatusFilter] = useState('All')
  const [typeFilter, setTypeFilter] = useState('All')
  const [query, setQuery] = useState('')
  const [showRegister, setShowRegister] = useState(false)
  const [showCompositeModal, setShowCompositeModal] = useState(false)
  const [detail, setDetail] = useState<SampleDetailPayload | null>(null)
  const [detailTab, setDetailTab] = useState<'tests' | 'custody' | 'sigs'>('tests')
  const [showCustodyModal, setShowCustodyModal] = useState(false)
  const [showAliquotModal, setShowAliquotModal] = useState(false)
  const [showCoaModal, setShowCoaModal] = useState(false)
  const [showStage1Sign, setShowStage1Sign] = useState(false)
  const [showUdModal, setShowUdModal] = useState(false)
  const [showUdReverse, setShowUdReverse] = useState(false)
  const [editingTest, setEditingTest] = useState<SampleTest | null>(null)
  const [disposition, setDisposition] = useState<DispositionCheck | null>(null)
  const [loadingDisposition, setLoadingDisposition] = useState(false)

  const canRegister = ['ADMIN', 'QA_MANAGER', 'ANALYST', 'MICROBIOLOGIST', 'QC_REVIEWER'].includes(user.role)
  const canCustody = ['PRODUCTION_OPERATOR', 'ANALYST', 'MICROBIOLOGIST', 'QC_REVIEWER', 'QA_MANAGER'].includes(user.role)
  const canAliquotActive = ['ANALYST', 'MICROBIOLOGIST', 'QC_REVIEWER', 'QA_MANAGER'].includes(user.role)
  const canEnterResult = ['ANALYST', 'MICROBIOLOGIST'].includes(user.role)
  const canVerify = ['QC_REVIEWER', 'QA_MANAGER'].includes(user.role)
  const canStage1 = ['QC_REVIEWER', 'QA_MANAGER'].includes(user.role)
  const canStage2 = ['QA_MANAGER', 'QP_APPROVER'].includes(user.role)
  const canReprint = ['QP_APPROVER', 'QA_MANAGER', 'QC_REVIEWER'].includes(user.role)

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
    setDisposition(null)
  }

  async function loadDisposition(id: number) {
    setLoadingDisposition(true)
    try {
      const data = await apiFetch<DispositionCheck>(`/api/samples/${id}/disposition-check`)
      setDisposition(data)
    } finally {
      setLoadingDisposition(false)
    }
  }

  useEffect(() => {
    void loadList()
  }, [statusFilter, typeFilter])

  useEffect(() => {
    apiFetch<{ equipment: Equipment[] }>('/api/equipment')
      .then((d) => setEquipment(d.equipment))
      .catch(() => {})
    apiFetch<{ reagents: Reagent[] }>('/api/reagents')
      .then((d) => setReagents(d.reagents))
      .catch(() => {})
  }, [])

  useEffect(() => {
    if (selectedSampleId) {
      void openDetail(selectedSampleId)
      onClearSelected()
    }
  }, [selectedSampleId])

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
            <div className="toolbar-group">
              {canAliquotActive && (
                <button className="btn btn-secondary" onClick={() => setShowCompositeModal(true)}>
                  <Layers size={15} /> Create Composite Pool
                </button>
              )}
              {canRegister && (
                <button className="btn btn-primary" onClick={() => setShowRegister(true)}>
                  <Plus size={15} /> Register Sample
                </button>
              )}
            </div>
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
                        <div className="cell-sub">
                          {s.priority} · {s.sample_role || 'Primary'}
                          {s.is_sterile === 1 ? ' · Sterile' : ''}
                        </div>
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

      {/* Create Composite Pool Modal (US-005) */}
      {showCompositeModal && (
        <CompositePoolModal
          samples={samples}
          onClose={() => setShowCompositeModal(false)}
          onCreated={async (comp) => {
            setShowCompositeModal(false)
            onNotify(`Created Composite pool sample ${comp.sample_code}.`)
            await loadList()
            await openDetail(comp.id)
          }}
        />
      )}

      {/* Sample Detail Modal */}
      {detail && (
        <Modal
          wide
          title={`${detail.sample.sample_code} — ${detail.sample.product_name}`}
          subtitle={`Batch ${detail.sample.batch_number} · ${detail.sample.sample_type} · ${detail.sample.sample_role || 'Primary'}${detail.sample.is_sterile === 1 ? ' · Sterile/RABS (Annex 16 QP)' : ''}`}
          onClose={() => setDetail(null)}
          footer={
            <>
              {canCustody && detail.sample.status !== 'Released' && (
                <button className="btn btn-secondary" onClick={() => setShowCustodyModal(true)}>
                  <ArrowRightLeft size={14} /> Custody Transfer
                </button>
              )}
              {((detail.sample.status === 'Quarantined' && canStage2) || (detail.sample.status !== 'Quarantined' && detail.sample.status !== 'Rejected' && canAliquotActive)) && (
                <button className="btn btn-secondary" onClick={() => setShowAliquotModal(true)}>
                  <GitBranch size={14} /> Split Aliquots
                </button>
              )}
              {canStage2 && !['Released', 'Quarantined', 'Rejected'].includes(detail.sample.status) && (
                <button className="btn btn-danger" onClick={() => void handleQuarantine()}>
                  <ShieldAlert size={14} /> Quarantine
                </button>
              )}
              <button className="btn btn-secondary" onClick={() => setShowCoaModal(true)}>
                <FileCheck2 size={14} /> {detail.sample.coa_number ? 'View / Reprint CoA' : 'Preview CoA'}
              </button>
              <button
                className="btn btn-secondary"
                disabled={loadingDisposition}
                onClick={() => void loadDisposition(detail.sample.id)}
              >
                <CheckCircle2 size={14} /> {loadingDisposition ? 'Checking…' : '9-Gate Readiness'}
              </button>
              {canStage1 && detail.sample.qc_review_status !== 'Reviewed' && detail.sample.status !== 'Released' && (
                <button className="btn btn-secondary" onClick={() => setShowStage1Sign(true)}>
                  <Lock size={14} /> Stage 1: QC Review
                </button>
              )}
              {canStage2 && detail.sample.status !== 'Released' && (
                <button className="btn btn-primary" onClick={() => setShowUdModal(true)}>
                  <Lock size={14} /> Stage 2: Usage Decision
                </button>
              )}
              {canStage2 && detail.sample.status === 'Released' && (
                <button className="btn btn-danger" onClick={() => setShowUdReverse(true)}>
                  <RotateCcw size={14} /> Reverse UD
                </button>
              )}
            </>
          }
        >
          <div className="meta-grid">
            <div className="meta-item">
              <span>Status / Stage 1 QC Review</span>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <StatusBadge value={detail.sample.status} />
                <StatusBadge value={detail.sample.qc_review_status || 'Pending'} />
              </div>
            </div>
            <div className="meta-item">
              <span>Remaining / Received Mass</span>
              <strong className="mono">
                {detail.sample.remaining_quantity ?? detail.sample.quantity_received} / {detail.sample.quantity_received} {detail.sample.unit}
              </strong>
            </div>
            <div className="meta-item">
              <span>Storage Location / Seal</span>
              <strong>{detail.sample.storage_location}{detail.sample.seal_number ? ` · ${detail.sample.seal_number}` : ''}</strong>
            </div>
            <div className="meta-item">
              <span>Condition</span>
              <strong>{detail.sample.storage_condition}</strong>
            </div>
            <div className="meta-item">
              <span>CoA / Prints</span>
              <strong className="mono">
                {detail.sample.coa_number || 'Not Released'}
                {detail.sample.coa_status ? ` (${detail.sample.coa_status}, #${detail.sample.coa_print_count || 1})` : ''}
              </strong>
            </div>
            <div className="meta-item">
              <span>Due Date</span>
              <strong>{fmtDate(detail.sample.due_date)}</strong>
            </div>
          </div>

          {(detail.parent || (detail.aliquots && detail.aliquots.length > 0) || (detail.composite_sources && detail.composite_sources.length > 0)) && (
            <div className="alert alert-info" style={{ flexDirection: 'column', gap: 4 }}>
              <strong>Physical Sample Lineage (US-005)</strong>
              {detail.parent && (
                <div style={{ fontSize: 12.5 }}>
                  Parent Sample:{' '}
                  <button className="btn btn-ghost btn-sm mono" style={{ padding: 0, color: 'var(--accent)' }} onClick={() => void openDetail(detail.parent!.id!)}>
                    {detail.parent.sample_code}
                  </button>
                </div>
              )}
              {detail.aliquots && detail.aliquots.length > 0 && (
                <div style={{ fontSize: 12.5 }}>
                  Child Aliquots ({detail.aliquots.length}):{' '}
                  {detail.aliquots.map((a) => (
                    <button key={a.id} className="btn btn-ghost btn-sm mono" style={{ padding: '0 6px 0 0', color: 'var(--accent)' }} onClick={() => void openDetail(a.id)}>
                      {a.sample_code} ({a.quantity_received} {a.unit})
                    </button>
                  ))}
                </div>
              )}
              {detail.composite_sources && detail.composite_sources.length > 0 && (
                <div style={{ fontSize: 12.5 }}>
                  Composite Sources:{' '}
                  {detail.composite_sources.map((src) => (
                    <span key={src.id} className="mono" style={{ marginRight: 8 }}>
                      {src.source_sample_code} [{src.container_ref}: {src.quantity_contributed} {src.unit}]
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}

          {disposition && (
            <div style={{ marginBottom: 14 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                <strong style={{ fontSize: 13 }}>Batch Disposition Checklist</strong>
                <button
                  className="btn btn-ghost btn-sm"
                  style={{ fontSize: 11.5 }}
                  onClick={() => void loadDisposition(detail.sample.id)}
                >
                  Re-check
                </button>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                {disposition.gates.map((g) => (
                  <div
                    key={g.key}
                    style={{
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: 9,
                      padding: '7px 10px',
                      borderRadius: 7,
                      background: g.pass ? 'var(--green-subtle, #f0faf3)' : 'var(--red-subtle, #fff4f4)',
                      border: `1px solid ${g.pass ? 'var(--green-border, #b6e8c4)' : 'var(--red-border, #fbc8c8)'}`,
                      fontSize: 12.5,
                    }}
                  >
                    {g.pass
                      ? <CheckCircle2 size={14} style={{ color: 'var(--green, #22863a)', flexShrink: 0, marginTop: 1 }} />
                      : <AlertTriangle size={14} style={{ color: 'var(--crimson)', flexShrink: 0, marginTop: 1 }} />
                    }
                    <div>
                      <span style={{ fontWeight: 600 }}>{g.label}</span>
                      <span style={{ color: 'var(--text-muted)', marginLeft: 8 }}>{g.detail}</span>
                    </div>
                  </div>
                ))}
              </div>
              {disposition.ready && (
                <div style={{ marginTop: 8, fontSize: 12, color: 'var(--green, #22863a)', fontWeight: 600 }}>
                  ✓ All disposition gates passed — batch is eligible for CoA release.
                </div>
              )}
            </div>
          )}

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
                          {canEnterResult && detail.sample.status !== 'Released' && !['Verified', 'Force-Completed'].includes(t.status) && !t.formula_expr && t.pass_fail !== 'Fail' && (
                            <button className="btn btn-secondary btn-sm" onClick={() => setEditingTest(t)}>
                              {t.pass_fail === 'Pending' ? 'Enter Result' : 'Edit'}
                            </button>
                          )}
                          {canVerify && t.status === 'Submitted' && t.analyst_id !== user.id && (
                            <button className="btn btn-primary btn-sm" onClick={() => void handleVerifyTest(t)}>
                              <CheckCircle2 size={12} /> 4-Eyes Verify
                            </button>
                          )}
                          {canRegister && t.pass_fail === 'Fail' && (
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

      {/* Split Aliquots Modal (US-005) */}
      {showAliquotModal && detail && (
        <SplitAliquotModal
          parent={detail.sample}
          onClose={() => setShowAliquotModal(false)}
          onSaved={async (count) => {
            setShowAliquotModal(false)
            onNotify(`Split ${detail.sample.sample_code} into ${count} child aliquot(s).`)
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
          reagents={reagents}
          onClose={() => setEditingTest(null)}
          onSaved={async () => {
            setEditingTest(null)
            onNotify(`Recorded result for ${editingTest.test_name}.`)
            await openDetail(detail.sample.id)
            await loadList()
          }}
        />
      )}

      {/* Dual E-Sign Stage 1: QC Technical Review */}
      {showStage1Sign && detail && (
        <ESignModal
          user={user}
          title="Stage 1: QC Technical Review E-Signature"
          entityLabel={detail.sample.sample_code}
          defaultMeaning="Stage 1: QC Technical Review Approved"
          defaultReason="All analytical results, chromatograms, and specifications technically verified."
          onCancel={() => setShowStage1Sign(false)}
          onConfirm={async (payload) => {
            await apiFetch(`/api/samples/${detail.sample.id}/qc-review`, {
              method: 'POST',
              body: JSON.stringify({ password: payload.password, reason: payload.reason }),
            })
            setShowStage1Sign(false)
            onNotify(`Stage 1 QC Technical Review signed for ${detail.sample.sample_code}.`)
            await openDetail(detail.sample.id)
            await loadDisposition(detail.sample.id)
            await loadList()
          }}
        />
      )}

      {/* Dual E-Sign Stage 2: Final QA/QP Usage Decision (A1/321, R1/344, Q1/349) */}
      {showUdModal && detail && (
        <UsageDecisionModal
          user={user}
          sample={detail.sample}
          onClose={() => setShowUdModal(false)}
          onDone={async (msg, openCoa) => {
            setShowUdModal(false)
            setDisposition(null)
            onNotify(msg)
            await openDetail(detail.sample.id)
            await loadList()
            if (openCoa) setShowCoaModal(true)
          }}
        />
      )}

      {/* Reverse Usage Decision Modal */}
      {showUdReverse && detail && (
        <ESignModal
          user={user}
          title="Reverse SAP QM Usage Decision"
          entityLabel={detail.sample.sample_code}
          defaultMeaning="SAP Usage Decision Reversed"
          defaultReason="Correction required prior to warehouse stock issue (0 units consumed)."
          onCancel={() => setShowUdReverse(false)}
          onConfirm={async (payload) => {
            await apiFetch(`/api/samples/${detail.sample.id}/ud-reversal`, {
              method: 'POST',
              body: JSON.stringify({ password: payload.password, reason: payload.reason }),
            })
            setShowUdReverse(false)
            onNotify(`Reversed Usage Decision on ${detail.sample.sample_code}; CoA revoked.`)
            await openDetail(detail.sample.id)
            await loadList()
          }}
        />
      )}

      {/* Printable & Controlled Watermarked Certificate of Analysis Modal */}
      {showCoaModal && detail && (
        <CoaPreviewModal
          sampleId={detail.sample.id}
          canReprint={canReprint}
          onNotify={onNotify}
          onClose={() => setShowCoaModal(false)}
        />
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
  onSubmit: (payload: {
    event_type: string
    to_location: string
    condition_notes: string
    seal_number?: string
    seal_intact: boolean
    observed_temp_c?: number | null
  }) => Promise<void>
}) {
  const [eventType, setEventType] = useState('Transferred')
  const [toLocation, setToLocation] = useState('Lab B — Suite 204')
  const [sealNumber, setSealNumber] = useState('')
  const [sealIntact, setSealIntact] = useState(true)
  const [tempC, setTempC] = useState('21.5')
  const [notes, setNotes] = useState('')
  const [error, setError] = useState('')

  async function handle(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    try {
      await onSubmit({
        event_type: eventType,
        to_location: toLocation,
        condition_notes: notes,
        seal_number: sealNumber || undefined,
        seal_intact: sealIntact,
        observed_temp_c: tempC !== '' ? Number(tempC) : null,
      })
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
        <div className="form-grid">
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
            <label>Tamper-Evident Seal ID</label>
            <input className="input mono" value={sealNumber} onChange={(e) => setSealNumber(e.target.value)} placeholder="e.g., SEAL-90112" />
          </div>
          <div className="form-field">
            <label>Observed Temp (°C)</label>
            <input type="number" step="0.1" className="input mono" value={tempC} onChange={(e) => setTempC(e.target.value)} />
          </div>
        </div>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
          <input type="checkbox" checked={sealIntact} onChange={(e) => setSealIntact(e.target.checked)} />
          Tamper-evident seal intact (unchecking auto-quarantines sample &amp; opens Major Deviation)
        </label>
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
  reagents = [],
  onClose,
  onSaved,
}: {
  test: SampleTest
  equipment: Equipment[]
  reagents?: Reagent[]
  onClose: () => void
  onSaved: () => Promise<void>
}) {
  const [val, setVal] = useState(
    test.parameter_type === 'Numeric'
      ? test.result_numeric !== null ? String(test.result_numeric) : ''
      : test.result_text || ''
  )
  const [instId, setInstId] = useState<string>(test.instrument_id ? String(test.instrument_id) : '')
  const [reagentId, setReagentId] = useState<string>(test.reagent_id ? String(test.reagent_id) : '')
  const [reagentQty, setReagentQty] = useState<string>('10')
  const [notes, setNotes] = useState(test.notes || '')
  const [reason, setReason] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const today = new Date().toISOString().slice(0, 10)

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
      const reagents_used =
        reagentId && Number(reagentQty) > 0
          ? [{ reagent_id: Number(reagentId), quantity_used: Number(reagentQty) }]
          : undefined
      await apiFetch(`/api/tests/${test.id}/result`, {
        method: 'PATCH',
        body: JSON.stringify({
          result_numeric: test.parameter_type === 'Numeric' ? Number(val) : null,
          result_text: test.parameter_type === 'Text' ? val : null,
          instrument_id: instId ? Number(instId) : null,
          reagents_used,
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
      subtitle={`${test.method_code}${test.sap_mic_code ? ` · ${test.sap_mic_code}` : ''} · Acceptance Criteria: ${specText(test)}`}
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
          <label>Observed Result {test.unit ? `(${test.unit})` : ''}</label>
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
                  OOS detected — auto-opens Phase I OOS &amp; quarantines sample.
                </span>
              )}
            </div>
          )}
        </div>
        <div className="form-field">
          <label>Instrument Used (Overdue Cal/PM &amp; Maintenance Blocked)</label>
          <select className="input" value={instId} onChange={(e) => setInstId(e.target.value)}>
            <option value="">— Select Instrument —</option>
            {equipment.map((eq) => {
              const blocked =
                eq.status === 'Out of Service' ||
                eq.status === 'In Maintenance' ||
                eq.next_calibration_due < today ||
                eq.next_pm_due < today
              return (
                <option key={eq.id} value={eq.id} disabled={blocked}>
                  {eq.asset_code} — {eq.name} ({blocked ? `BLOCKED: ${eq.status} / cal ${eq.next_calibration_due}` : eq.status})
                </option>
              )
            })}
          </select>
        </div>
        {reagents.length > 0 && (
          <div className="form-grid">
            <div className="form-field">
              <label>Reagent / Reference Std (Optional)</label>
              <select className="input" value={reagentId} onChange={(e) => setReagentId(e.target.value)}>
                <option value="">— None —</option>
                {reagents.map((r) => {
                  const invalid = r.status === 'Expired' || r.status === 'Quarantined' || r.expiry_date < today
                  return (
                    <option key={r.id} value={r.id} disabled={invalid}>
                      {r.item_code} — {r.name} ({invalid ? `BLOCKED: ${r.status}` : `${r.quantity} ${r.unit}`})
                    </option>
                  )
                })}
              </select>
            </div>
            {reagentId && (
              <div className="form-field">
                <label>Qty Used</label>
                <input type="number" step="any" min="0.01" className="input mono" value={reagentQty} onChange={(e) => setReagentQty(e.target.value)} />
              </div>
            )}
          </div>
        )}
        <div className="form-field">
          <label>Analytical Notes / Raw Data Reference</label>
          <textarea className="textarea" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Injection sequence ID, RSD %, dilution notes…" />
        </div>
        {test.pass_fail !== 'Pending' && (
          <div className="form-field">
            <label>Reason for Modification (Mandatory ≥5 chars — 21 CFR Part 11)</label>
            <input className="input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g., Corrected dilution factor per SOP-QC-012" required />
          </div>
        )}
      </form>
    </Modal>
  )
}

function SplitAliquotModal({
  parent,
  onClose,
  onSaved,
}: {
  parent: Sample
  onClose: () => void
  onSaved: (count: number) => Promise<void>
}) {
  const avail = parent.remaining_quantity ?? parent.quantity_received
  const [chemQty, setChemQty] = useState(String(Math.min(20, +(avail * 0.4).toFixed(2))))
  const [microQty, setMicroQty] = useState(String(Math.min(10, +(avail * 0.2).toFixed(2))))
  const [retainQty, setRetainQty] = useState(String(Math.min(15, +(avail * 0.2).toFixed(2))))
  const [reason, setReason] = useState('Standard Chemistry, Microbiology & Retain aliquoting')
  const [error, setError] = useState('')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    const aliquots = [
      { purpose: 'Chemistry', quantity: Number(chemQty), storage_location: 'Lab B — Bench 04' },
      { purpose: 'Microbiology', quantity: Number(microQty), storage_location: 'Lab C — Micro Bench' },
      { purpose: 'Retain', quantity: Number(retainQty), storage_location: 'Retain Vault A', sample_role: 'Retain' },
    ].filter((a) => a.quantity > 0)

    try {
      const res = await apiFetch<{ aliquots: Sample[] }>(`/api/samples/${parent.id}/aliquots`, {
        method: 'POST',
        body: JSON.stringify({ aliquots, reason }),
      })
      await onSaved(res.aliquots.length)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Aliquoting failed')
    }
  }

  return (
    <Modal
      title={`Split Aliquots — ${parent.sample_code}`}
      subtitle={`Remaining mass: ${avail} ${parent.unit} (Mass balance strictly conserved)`}
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="aliquot-form" className="btn btn-primary">Create Aliquots</button>
        </>
      }
    >
      <form id="aliquot-form" onSubmit={submit} className="form-grid">
        {error && <div className="alert alert-danger" style={{ gridColumn: '1 / -1' }}>{error}</div>}
        <div className="form-field">
          <label>Chemistry Aliquot ({parent.unit})</label>
          <input type="number" step="any" min="0" className="input mono" value={chemQty} onChange={(e) => setChemQty(e.target.value)} />
        </div>
        <div className="form-field">
          <label>Microbiology Aliquot ({parent.unit})</label>
          <input type="number" step="any" min="0" className="input mono" value={microQty} onChange={(e) => setMicroQty(e.target.value)} />
        </div>
        <div className="form-field">
          <label>Retain Aliquot ({parent.unit})</label>
          <input type="number" step="any" min="0" className="input mono" value={retainQty} onChange={(e) => setRetainQty(e.target.value)} />
        </div>
        <div className="form-field full">
          <label>Reason</label>
          <input className="input" value={reason} onChange={(e) => setReason(e.target.value)} required />
        </div>
      </form>
    </Modal>
  )
}

function CompositePoolModal({
  samples,
  onClose,
  onCreated,
}: {
  samples: Sample[]
  onClose: () => void
  onCreated: (comp: Sample) => Promise<void>
}) {
  const [src1, setSrc1] = useState(samples[0] ? String(samples[0].id) : '')
  const [src2, setSrc2] = useState(samples[1] ? String(samples[1].id) : '')
  const [qty1, setQty1] = useState('5')
  const [qty2, setQty2] = useState('5')
  const [error, setError] = useState('')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    try {
      const res = await apiFetch<{ composite: Sample }>('/api/samples/composite', {
        method: 'POST',
        body: JSON.stringify({
          sources: [
            { source_sample_id: Number(src1), quantity_contributed: Number(qty1), container_ref: 'Drum 1' },
            { source_sample_id: Number(src2), quantity_contributed: Number(qty2), container_ref: 'Drum 2' },
          ],
        }),
      })
      await onCreated(res.composite)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Compositing blocked')
    }
  }

  return (
    <Modal
      title="Create Multi-Container Composite Pool"
      subtitle="GMP Rule: All source containers MUST share identical product, batch number, and unit."
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="comp-form" className="btn btn-primary">Create Composite</button>
        </>
      }
    >
      <form id="comp-form" onSubmit={submit} className="form-grid">
        {error && <div className="alert alert-danger" style={{ gridColumn: '1 / -1' }}>{error}</div>}
        <div className="form-field">
          <label>Source Container #1</label>
          <select className="input" value={src1} onChange={(e) => setSrc1(e.target.value)}>
            {samples.map((s) => <option key={s.id} value={s.id}>{s.sample_code} ({s.batch_number} · {s.remaining_quantity ?? s.quantity_received} {s.unit})</option>)}
          </select>
        </div>
        <div className="form-field">
          <label>Qty Contributed #1</label>
          <input type="number" step="any" className="input mono" value={qty1} onChange={(e) => setQty1(e.target.value)} required />
        </div>
        <div className="form-field">
          <label>Source Container #2</label>
          <select className="input" value={src2} onChange={(e) => setSrc2(e.target.value)}>
            {samples.map((s) => <option key={s.id} value={s.id}>{s.sample_code} ({s.batch_number} · {s.remaining_quantity ?? s.quantity_received} {s.unit})</option>)}
          </select>
        </div>
        <div className="form-field">
          <label>Qty Contributed #2</label>
          <input type="number" step="any" className="input mono" value={qty2} onChange={(e) => setQty2(e.target.value)} required />
        </div>
      </form>
    </Modal>
  )
}

function UsageDecisionModal({
  user,
  sample,
  onClose,
  onDone,
}: {
  user: User
  sample: Sample
  onClose: () => void
  onDone: (msg: string, openCoa: boolean) => Promise<void>
}) {
  const [udCode, setUdCode] = useState<'A1' | 'R1' | 'Q1'>('A1')
  const [forceComplete, setForceComplete] = useState(false)
  const [forceReason, setForceReason] = useState('')
  const [password, setPassword] = useState('')
  const [reason, setReason] = useState('All 9 batch release gates verified per EU GMP Annex 16 & 21 CFR Part 11.')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    setSaving(true)
    try {
      const res = await apiFetch<{ coaNumber: string | null }>(`/api/samples/${sample.id}/usage-decision`, {
        method: 'POST',
        body: JSON.stringify({
          ud_code: udCode,
          password,
          reason,
          force_complete: forceComplete,
          force_complete_reason: forceComplete ? forceReason : undefined,
        }),
      })
      await onDone(
        udCode === 'A1'
          ? `Stage 2 Usage Decision A1 (321 Unrestricted) approved — issued ${res.coaNumber}.`
          : `Posted Stage 2 Usage Decision ${udCode} for ${sample.sample_code}.`,
        udCode === 'A1'
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Usage decision blocked')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      title={`Stage 2: QA/QP Usage Decision — ${sample.sample_code}`}
      subtitle={`Signing as ${user.full_name} (${user.role})${sample.is_sterile === 1 ? ' · Sterile/RABS (QP Mandatory)' : ''}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="ud-form" className="btn btn-primary" disabled={saving}>
            <Lock size={14} /> {saving ? 'Signing…' : `Apply E-Sign & Post ${udCode}`}
          </button>
        </>
      }
    >
      <form id="ud-form" onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {error && <div className="alert alert-danger">{error}</div>}
        <div className="form-field">
          <label>SAP QM Usage Decision &amp; Stock Posting</label>
          <select className="input" value={udCode} onChange={(e) => setUdCode(e.target.value as 'A1' | 'R1' | 'Q1')}>
            <option value="A1">A1 — Accept / Release to Unrestricted Stock (321) + Issue CoA</option>
            <option value="R1">R1 — Reject to Blocked Stock (344) · No CoA</option>
            <option value="Q1">Q1 — Return to Quality Inspection Hold (349)</option>
          </select>
        </div>
        {udCode === 'A1' && (
          <>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5 }}>
              <input type="checkbox" checked={forceComplete} onChange={(e) => setForceComplete(e.target.checked)} />
              Force-complete open OPTIONAL MICs only (Mandatory MICs are strictly blocked)
            </label>
            {forceComplete && (
              <div className="form-field">
                <label>Force-Completion Waiver Justification (≥ 15 chars)</label>
                <input className="input" value={forceReason} onChange={(e) => setForceReason(e.target.value)} required />
              </div>
            )}
          </>
        )}
        <div className="form-field">
          <label>QA / QP Disposition Rationale</label>
          <textarea className="textarea" value={reason} onChange={(e) => setReason(e.target.value)} required />
        </div>
        <div className="form-field">
          <label>21 CFR Part 11 Password Re-Authentication</label>
          <input type="password" className="input" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </div>
      </form>
    </Modal>
  )
}

function CoaPreviewModal({
  sampleId,
  canReprint,
  onNotify,
  onClose,
}: {
  sampleId: number
  canReprint: boolean
  onNotify: (msg: string, isError?: boolean) => void
  onClose: () => void
}) {
  const [data, setData] = useState<{
    company: { name: string; facility: string; address: string; accreditation: string }
    sample: Sample
    tests: SampleTest[]
    signatures: ESignature[]
    printLogs?: CoaPrintLog[]
    watermark_label?: string
    generatedAt: string
  } | null>(null)
  const [reprintReason, setReprintReason] = useState('')
  const [showReprintForm, setShowReprintForm] = useState(false)

  async function loadCoa() {
    const d = await apiFetch<typeof data>(`/api/samples/${sampleId}/coa`)
    setData(d)
  }

  useEffect(() => {
    void loadCoa()
  }, [sampleId])

  async function handleControlledReprint(e: React.FormEvent) {
    e.preventDefault()
    try {
      const res = await apiFetch<{ watermark_label: string }>(`/api/samples/${sampleId}/coa/reprint`, {
        method: 'POST',
        body: JSON.stringify({ reason: reprintReason }),
      })
      setShowReprintForm(false)
      setReprintReason('')
      onNotify(`Generated controlled reprint: ${res.watermark_label}.`)
      await loadCoa()
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Controlled reprint blocked', true)
    }
  }

  return (
    <Modal
      wide
      title="Certificate of Analysis (CoA)"
      subtitle={data?.sample.coa_number || 'Draft Preview — Not Officially Released'}
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Close</button>
          {canReprint && data?.sample.status === 'Released' && (
            <button className="btn btn-secondary" onClick={() => setShowReprintForm(!showReprintForm)}>
              Controlled Reprint
            </button>
          )}
          <button className="btn btn-primary" onClick={() => window.print()}>
            <Printer size={14} /> Print / Save PDF
          </button>
        </>
      }
    >
      {showReprintForm && (
        <form onSubmit={handleControlledReprint} className="alert alert-info" style={{ flexDirection: 'column', gap: 8, marginBottom: 14 }}>
          <strong>Issue Watermarked Controlled Reprint (US-010)</strong>
          <input
            className="input"
            value={reprintReason}
            onChange={(e) => setReprintReason(e.target.value)}
            placeholder="Reason for controlled reprint (min 10 chars, e.g., EU distributor regulatory filing)…"
            minLength={10}
            required
          />
          <div>
            <button type="submit" className="btn btn-primary btn-sm">Generate Controlled Copy</button>
          </div>
        </form>
      )}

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
                {data.watermark_label || (data.sample.coa_number ? 'ORIGINAL — CONTROLLED' : 'DRAFT PREVIEW')}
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
                <tr key={t.id} style={t.is_invalidated ? { textDecoration: 'line-through', opacity: 0.65 } : undefined}>
                  <td className="cell-primary">{t.test_name}</td>
                  <td className="mono" style={{ fontSize: 11.5 }}>{t.method_code}</td>
                  <td className="mono" style={{ fontSize: 12 }}>{specText(t)}</td>
                  <td className="mono cell-primary">{resultText(t)}</td>
                  <td><StatusBadge value={t.is_invalidated ? 'Invalidated' : t.pass_fail} /></td>
                </tr>
              ))}
            </tbody>
          </table>

          {data.signatures.length > 0 && (
            <div>
              <div className="demo-accounts-title" style={{ marginBottom: 8 }}>
                Dual Electronic Authorization (21 CFR Part 11)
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

          {data.printLogs && data.printLogs.length > 0 && (
            <div style={{ marginTop: 10 }}>
              <div className="demo-accounts-title" style={{ marginBottom: 6 }}>Controlled Print History ({data.printLogs.length})</div>
              {data.printLogs.map((pl) => (
                <div key={pl.id} className="cell-sub mono" style={{ fontSize: 11 }}>
                  #{pl.copy_number} [{pl.watermark_label}] by {pl.printed_by_name} ({pl.printed_by_role}) · {fmtDateTime(pl.printed_at)} — {pl.reason}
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
