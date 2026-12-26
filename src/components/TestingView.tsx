import { Calculator, CheckCircle2, Lock, Plus } from 'lucide-react'
import React, { useEffect, useState } from 'react'
import { apiFetch } from '../api'
import type { Equipment, Reagent, SampleTest, TestSpec, User } from '../types'
import { TestResultModal } from './SamplesView'
import { ESignModal, Modal, resultText, specText, StatusBadge } from './ui'

export function TestingView({
  user,
  onSelectSample,
  onNotify,
}: {
  user: User
  onSelectSample: (sampleId: number) => void
  onNotify: (msg: string, isError?: boolean) => void
}) {
  const [tab, setTab] = useState<'worklist' | 'specs'>('worklist')
  const [tests, setTests] = useState<SampleTest[]>([])
  const [specs, setSpecs] = useState<TestSpec[]>([])
  const [equipment, setEquipment] = useState<Equipment[]>([])
  const [reagents, setReagents] = useState<Reagent[]>([])
  const [statusFilter, setStatusFilter] = useState('All')
  const [verdictFilter, setVerdictFilter] = useState('All')
  const [editing, setEditing] = useState<SampleTest | null>(null)
  const [forceTarget, setForceTarget] = useState<SampleTest | null>(null)
  const [showNewSpec, setShowNewSpec] = useState(false)

  const canEnter = ['ANALYST', 'MICROBIOLOGIST'].includes(user.role)
  const canVerify = ['QC_REVIEWER', 'QA_MANAGER'].includes(user.role)
  const canForce = ['QA_MANAGER', 'QP_APPROVER'].includes(user.role)
  const canManageSpecs = ['ADMIN', 'QA_MANAGER'].includes(user.role)

  async function load() {
    const p = new URLSearchParams()
    if (statusFilter !== 'All') p.set('status', statusFilter)
    if (verdictFilter !== 'All') p.set('pass_fail', verdictFilter)
    const [tRes, sRes, eRes, rRes] = await Promise.all([
      apiFetch<{ tests: SampleTest[] }>(`/api/tests?${p.toString()}`),
      apiFetch<{ specs: TestSpec[] }>('/api/specs'),
      apiFetch<{ equipment: Equipment[] }>('/api/equipment'),
      apiFetch<{ reagents: Reagent[] }>('/api/reagents'),
    ])
    setTests(tRes.tests)
    setSpecs(sRes.specs)
    setEquipment(eRes.equipment)
    setReagents(rRes.reagents)
  }

  useEffect(() => {
    void load()
  }, [statusFilter, verdictFilter])

  async function verify(t: SampleTest) {
    try {
      await apiFetch(`/api/tests/${t.id}/verify`, { method: 'POST' })
      onNotify(`Verified ${t.test_name} on ${t.sample_code}.`)
      await load()
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Failed to verify test', true)
    }
  }

  return (
    <>
      <div className="toolbar">
        <div className="tabs">
          <button className={`tab-btn ${tab === 'worklist' ? 'active' : ''}`} onClick={() => setTab('worklist')}>
            QC Test Worklist ({tests.length})
          </button>
          <button className={`tab-btn ${tab === 'specs' ? 'active' : ''}`} onClick={() => setTab('specs')}>
            Master Specifications ({specs.length})
          </button>
        </div>

        {tab === 'worklist' ? (
          <div className="toolbar-group">
            <select className="select" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
              <option value="All">All Workflow States</option>
              <option value="Assigned">Assigned</option>
              <option value="In Progress">In Progress</option>
              <option value="Submitted">Submitted</option>
              <option value="Verified">Verified</option>
            </select>
            <select className="select" value={verdictFilter} onChange={(e) => setVerdictFilter(e.target.value)}>
              <option value="All">All Verdicts</option>
              <option value="Pending">Pending</option>
              <option value="Pass">Pass</option>
              <option value="Fail">Fail (OOS)</option>
            </select>
          </div>
        ) : (
          canManageSpecs && (
            <button className="btn btn-primary" onClick={() => setShowNewSpec(true)}>
              <Plus size={15} /> Add Specification
            </button>
          )
        )}
      </div>

      {tab === 'worklist' ? (
        <div className="panel">
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Sample</th>
                  <th>Test / Method</th>
                  <th>Spec Limit</th>
                  <th>Result</th>
                  <th>Verdict</th>
                  <th>Status</th>
                  <th>Instrument</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {tests.map((t) => (
                  <tr key={t.id}>
                    <td>
                      <button
                        className="btn btn-ghost btn-sm mono"
                        style={{ padding: 0, color: 'var(--accent)', fontWeight: 600 }}
                        onClick={() => onSelectSample(t.sample_id)}
                      >
                        {t.sample_code}
                      </button>
                      <div className="cell-sub">{t.product_name}</div>
                    </td>
                    <td>
                      <div className="cell-primary" style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        {t.test_name}
                        {t.formula_expr && (
                          <span className="badge badge-info mono" title={`Auto-calculated: ${t.formula_expr}`}>
                            <Calculator size={10} /> Calc
                          </span>
                        )}
                        {t.is_mandatory === 0 && <span className="badge badge-neutral">Optional</span>}
                      </div>
                      <div className="cell-sub mono">{t.method_code}{t.sap_mic_code ? ` · ${t.sap_mic_code}` : ''}</div>
                    </td>
                    <td className="mono" style={{ fontSize: 12 }}>{specText(t)}</td>
                    <td className="mono cell-primary" style={t.is_invalidated ? { textDecoration: 'line-through', opacity: 0.6 } : undefined}>{resultText(t)}</td>
                    <td><StatusBadge value={t.is_invalidated ? 'Invalidated' : t.pass_fail} /></td>
                    <td><StatusBadge value={t.status} /></td>
                    <td className="mono" style={{ fontSize: 12 }}>{t.instrument_code || '—'}</td>
                    <td>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        {canEnter && t.sample_status !== 'Released' && !['Verified', 'Force-Completed'].includes(t.status) && !t.formula_expr && t.pass_fail !== 'Fail' && (
                          <button className="btn btn-secondary btn-sm" onClick={() => setEditing(t)}>
                            {t.pass_fail === 'Pending' ? 'Enter' : 'Edit'}
                          </button>
                        )}
                        {canVerify && t.status === 'Submitted' && t.analyst_id !== user.id && (
                          <button className="btn btn-primary btn-sm" onClick={() => void verify(t)}>
                            <CheckCircle2 size={12} /> 4-Eyes Verify
                          </button>
                        )}
                        {canForce && t.is_mandatory === 0 && !['Verified', 'Force-Completed'].includes(t.status) && (
                          <button className="btn btn-secondary btn-sm" onClick={() => setForceTarget(t)}>
                            <Lock size={11} /> Force-Complete
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <div className="panel">
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Product</th>
                  <th>Parameter</th>
                  <th>Category</th>
                  <th>Compendial Method</th>
                  <th>Acceptance Criteria</th>
                  <th>Type</th>
                </tr>
              </thead>
              <tbody>
                {specs.map((sp) => (
                  <tr key={sp.id}>
                    <td className="cell-primary">{sp.product_name}</td>
                    <td>{sp.test_name}</td>
                    <td><StatusBadge value={sp.category} /></td>
                    <td className="mono" style={{ fontSize: 12 }}>{sp.method_code}</td>
                    <td className="mono cell-primary">{specText(sp)}</td>
                    <td>{sp.parameter_type}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {editing && (
        <TestResultModal
          test={editing}
          equipment={equipment}
          reagents={reagents}
          onClose={() => setEditing(null)}
          onSaved={async () => {
            setEditing(null)
            onNotify(`Recorded result for ${editing.test_name}.`)
            await load()
          }}
        />
      )}

      {forceTarget && (
        <ESignModal
          user={user}
          title={`Force-Complete Optional MIC — ${forceTarget.test_name}`}
          entityLabel={`${forceTarget.sample_code} / ${forceTarget.test_name}`}
          defaultMeaning="Optional MIC Force-Completed"
          defaultReason="Approved QA/QP waiver per SOP-QA-019 for informational optional MIC."
          onCancel={() => setForceTarget(null)}
          onConfirm={async (payload) => {
            await apiFetch(`/api/tests/${forceTarget.id}/force-complete`, {
              method: 'POST',
              body: JSON.stringify({ password: payload.password, reason: payload.reason }),
            })
            setForceTarget(null)
            onNotify(`Force-completed optional MIC ${forceTarget.test_name}.`)
            await load()
          }}
        />
      )}

      {showNewSpec && (
        <AddSpecModal
          onClose={() => setShowNewSpec(false)}
          onCreated={async () => {
            setShowNewSpec(false)
            onNotify('Added new master test specification.')
            await load()
          }}
        />
      )}
    </>
  )
}

function AddSpecModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => Promise<void> }) {
  const [form, setForm] = useState({
    product_name: 'Amoxicillin 500mg Capsules',
    test_name: '',
    method_code: 'USP <621>',
    category: 'Assay',
    parameter_type: 'Numeric',
    min_limit: '95',
    max_limit: '105',
    unit: '%',
    expected_text: 'Conforms',
  })
  const [error, setError] = useState('')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    try {
      await apiFetch('/api/specs', {
        method: 'POST',
        body: JSON.stringify({
          product_name: form.product_name,
          test_name: form.test_name,
          method_code: form.method_code,
          category: form.category,
          parameter_type: form.parameter_type,
          min_limit: form.parameter_type === 'Numeric' && form.min_limit !== '' ? Number(form.min_limit) : null,
          max_limit: form.parameter_type === 'Numeric' && form.max_limit !== '' ? Number(form.max_limit) : null,
          unit: form.parameter_type === 'Numeric' ? form.unit : '',
          expected_text: form.parameter_type === 'Text' ? form.expected_text : null,
        }),
      })
      await onCreated()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create specification')
    }
  }

  return (
    <Modal
      title="Add Master Test Specification"
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="spec-form" className="btn btn-primary">Save Specification</button>
        </>
      }
    >
      <form id="spec-form" onSubmit={submit} className="form-grid">
        {error && <div className="alert alert-danger" style={{ gridColumn: '1 / -1' }}>{error}</div>}
        <div className="form-field full">
          <label>Product Name</label>
          <input className="input" value={form.product_name} onChange={(e) => setForm({ ...form, product_name: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Test Parameter</label>
          <input className="input" value={form.test_name} onChange={(e) => setForm({ ...form, test_name: e.target.value })} placeholder="e.g., Assay (HPLC)" required />
        </div>
        <div className="form-field">
          <label>Method Code</label>
          <input className="input mono" value={form.method_code} onChange={(e) => setForm({ ...form, method_code: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Category</label>
          <select className="input" value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>
            <option>Assay</option>
            <option>Impurities</option>
            <option>Physical</option>
            <option>Dissolution</option>
            <option>Microbiology</option>
            <option>Identity</option>
          </select>
        </div>
        <div className="form-field">
          <label>Parameter Type</label>
          <select className="input" value={form.parameter_type} onChange={(e) => setForm({ ...form, parameter_type: e.target.value })}>
            <option value="Numeric">Numeric Range</option>
            <option value="Text">Text / Qualitative</option>
          </select>
        </div>
        {form.parameter_type === 'Numeric' ? (
          <>
            <div className="form-field">
              <label>Lower Spec Limit</label>
              <input type="number" step="any" className="input mono" value={form.min_limit} onChange={(e) => setForm({ ...form, min_limit: e.target.value })} />
            </div>
            <div className="form-field">
              <label>Upper Spec Limit</label>
              <input type="number" step="any" className="input mono" value={form.max_limit} onChange={(e) => setForm({ ...form, max_limit: e.target.value })} />
            </div>
            <div className="form-field full">
              <label>Unit</label>
              <input className="input mono" value={form.unit} onChange={(e) => setForm({ ...form, unit: e.target.value })} placeholder="%, ppm, µS/cm, CFU/100mL" />
            </div>
          </>
        ) : (
          <div className="form-field full">
            <label>Expected Result Text</label>
            <input className="input" value={form.expected_text} onChange={(e) => setForm({ ...form, expected_text: e.target.value })} />
          </div>
        )}
      </form>
    </Modal>
  )
}
