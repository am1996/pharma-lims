import { History, Plus, Wrench } from 'lucide-react'
import React, { useEffect, useState } from 'react'
import { apiFetch } from '../api'
import type { Equipment, EquipmentLog, User } from '../types'
import { fmtDate, Modal, StatusBadge } from './ui'

export function EquipmentView({
  user,
  onNotify,
}: {
  user: User
  onNotify: (msg: string, isError?: boolean) => void
}) {
  const [equipment, setEquipment] = useState<Equipment[]>([])
  const [showAdd, setShowAdd] = useState(false)
  const [logTarget, setLogTarget] = useState<Equipment | null>(null)
  const [historyTarget, setHistoryTarget] = useState<{ eq: Equipment; logs: EquipmentLog[] } | null>(null)

  const canLog = ['ADMIN', 'QA_MANAGER', 'ANALYST', 'MICROBIOLOGIST'].includes(user.role)
  const canCreate = ['ADMIN', 'QA_MANAGER'].includes(user.role)

  async function load() {
    const data = await apiFetch<{ equipment: Equipment[] }>('/api/equipment')
    setEquipment(data.equipment)
  }

  useEffect(() => {
    void load()
  }, [])

  async function openHistory(eq: Equipment) {
    const data = await apiFetch<{ logs: EquipmentLog[] }>(`/api/equipment/${eq.id}/logs`)
    setHistoryTarget({ eq, logs: data.logs })
  }

  return (
    <>
      <div className="panel">
        <div className="panel-header">
          <div>
            <h2>Analytical Instruments &amp; Calibration Register</h2>
            <p>Auto-flags assets within 14 days of calibration expiry and records IQ/OQ/PQ &amp; PM logs</p>
          </div>
          {canCreate && (
            <button className="btn btn-primary" onClick={() => setShowAdd(true)}>
              <Plus size={15} /> Register Instrument
            </button>
          )}
        </div>

        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Asset ID</th>
                <th>Instrument / Model</th>
                <th>Category</th>
                <th>Location</th>
                <th>Last Calibration</th>
                <th>Next Cal Due</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {equipment.map((eq) => (
                <tr key={eq.id}>
                  <td className="mono cell-primary">{eq.asset_code}</td>
                  <td>
                    <div className="cell-primary">{eq.name}</div>
                    <div className="cell-sub mono">{eq.manufacturer} {eq.model} · S/N {eq.serial_number}</div>
                  </td>
                  <td>{eq.category}</td>
                  <td>
                    <div>{eq.location}</div>
                    <div className="cell-sub">{eq.responsible_owner}</div>
                  </td>
                  <td className="tabular">{fmtDate(eq.last_calibrated_at)}</td>
                  <td className="tabular cell-primary">{fmtDate(eq.next_calibration_due)}</td>
                  <td><StatusBadge value={eq.status} /></td>
                  <td>
                    <div style={{ display: 'flex', gap: 6 }}>
                      {canLog && (
                        <button className="btn btn-secondary btn-sm" onClick={() => setLogTarget(eq)}>
                          <Wrench size={12} /> Log Service
                        </button>
                      )}
                      <button className="btn btn-ghost btn-sm" onClick={() => void openHistory(eq)} title="Service History">
                        <History size={14} />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {showAdd && (
        <AddEquipmentModal
          onClose={() => setShowAdd(false)}
          onCreated={async (eq) => {
            setShowAdd(false)
            onNotify(`Registered instrument ${eq.asset_code}.`)
            await load()
          }}
        />
      )}

      {logTarget && (
        <LogServiceModal
          eq={logTarget}
          user={user}
          onClose={() => setLogTarget(null)}
          onSaved={async () => {
            setLogTarget(null)
            onNotify(`Logged service event for ${logTarget.asset_code} and updated schedule.`)
            await load()
          }}
        />
      )}

      {historyTarget && (
        <Modal
          wide
          title={`Calibration & Service Log — ${historyTarget.eq.asset_code}`}
          subtitle={`${historyTarget.eq.name} · S/N ${historyTarget.eq.serial_number}`}
          onClose={() => setHistoryTarget(null)}
          footer={<button className="btn btn-secondary" onClick={() => setHistoryTarget(null)}>Close</button>}
        >
          {historyTarget.logs.length === 0 ? (
            <div className="empty-state">No service or calibration records yet.</div>
          ) : (
            <table className="data-table">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Type</th>
                  <th>Performed By</th>
                  <th>Result</th>
                  <th>Cert / WO #</th>
                  <th>Notes</th>
                </tr>
              </thead>
              <tbody>
                {historyTarget.logs.map((l) => (
                  <tr key={l.id}>
                    <td className="tabular">{fmtDate(l.performed_at)}</td>
                    <td className="cell-primary">{l.log_type}</td>
                    <td>{l.performed_by}</td>
                    <td><StatusBadge value={l.result} /></td>
                    <td className="mono" style={{ fontSize: 12 }}>{l.certificate_ref || '—'}</td>
                    <td style={{ maxWidth: 260 }}>{l.notes}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Modal>
      )}
    </>
  )
}

function AddEquipmentModal({ onClose, onCreated }: { onClose: () => void; onCreated: (eq: Equipment) => Promise<void> }) {
  const today = new Date().toISOString().slice(0, 10)
  const next = new Date()
  next.setDate(next.getDate() + 180)
  const [form, setForm] = useState({
    asset_code: '',
    name: '',
    manufacturer: '',
    model: '',
    serial_number: '',
    location: 'Lab B — Suite 204',
    category: 'Chromatography',
    last_calibrated_at: today,
    next_calibration_due: next.toISOString().slice(0, 10),
    calibration_interval_days: '180',
    responsible_owner: 'Omar El-Sayed',
    notes: '',
  })
  const [error, setError] = useState('')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    try {
      const res = await apiFetch<{ equipment: Equipment }>('/api/equipment', {
        method: 'POST',
        body: JSON.stringify({
          ...form,
          calibration_interval_days: Number(form.calibration_interval_days),
        }),
      })
      await onCreated(res.equipment)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to register instrument')
    }
  }

  return (
    <Modal
      title="Register Analytical Instrument"
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="add-eq-form" className="btn btn-primary">Register Asset</button>
        </>
      }
    >
      <form id="add-eq-form" onSubmit={submit} className="form-grid">
        {error && <div className="alert alert-danger" style={{ gridColumn: '1 / -1' }}>{error}</div>}
        <div className="form-field">
          <label>Asset Code</label>
          <input className="input mono" value={form.asset_code} onChange={(e) => setForm({ ...form, asset_code: e.target.value })} placeholder="HPLC-03" required />
        </div>
        <div className="form-field">
          <label>Category</label>
          <select className="input" value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>
            <option>Chromatography</option>
            <option>Spectroscopy</option>
            <option>Balance</option>
            <option>Dissolution</option>
            <option>Stability Chamber</option>
            <option>pH / Conductivity</option>
            <option>Microbiology</option>
            <option>RABS Isolator</option>
            <option>Glove Leak Tester</option>
            <option>EM Sampler</option>
          </select>
        </div>
        <div className="form-field full">
          <label>Instrument Name</label>
          <input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Agilent 1290 Infinity II UHPLC" required />
        </div>
        <div className="form-field">
          <label>Manufacturer</label>
          <input className="input" value={form.manufacturer} onChange={(e) => setForm({ ...form, manufacturer: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Model</label>
          <input className="input mono" value={form.model} onChange={(e) => setForm({ ...form, model: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Serial Number</label>
          <input className="input mono" value={form.serial_number} onChange={(e) => setForm({ ...form, serial_number: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Location</label>
          <input className="input" value={form.location} onChange={(e) => setForm({ ...form, location: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Last Calibrated</label>
          <input type="date" className="input" value={form.last_calibrated_at} onChange={(e) => setForm({ ...form, last_calibrated_at: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Next Calibration Due</label>
          <input type="date" className="input" value={form.next_calibration_due} onChange={(e) => setForm({ ...form, next_calibration_due: e.target.value })} required />
        </div>
      </form>
    </Modal>
  )
}

function LogServiceModal({
  eq,
  user,
  onClose,
  onSaved,
}: {
  eq: Equipment
  user: User
  onClose: () => void
  onSaved: () => Promise<void>
}) {
  const today = new Date().toISOString().slice(0, 10)
  const next = new Date()
  next.setDate(next.getDate() + eq.calibration_interval_days)
  const [form, setForm] = useState({
    log_type: 'Calibration',
    performed_at: today,
    performed_by: user.full_name,
    result: 'Pass',
    certificate_ref: '',
    next_due_date: next.toISOString().slice(0, 10),
    notes: '',
  })
  const [error, setError] = useState('')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    try {
      await apiFetch(`/api/equipment/${eq.id}/logs`, {
        method: 'POST',
        body: JSON.stringify(form),
      })
      await onSaved()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to log service event')
    }
  }

  return (
    <Modal
      title={`Log Service / Calibration — ${eq.asset_code}`}
      subtitle={eq.name}
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="log-eq-form" className="btn btn-primary">Save Log</button>
        </>
      }
    >
      <form id="log-eq-form" onSubmit={submit} className="form-grid">
        {error && <div className="alert alert-danger" style={{ gridColumn: '1 / -1' }}>{error}</div>}
        <div className="form-field">
          <label>Log Type</label>
          <select className="input" value={form.log_type} onChange={(e) => setForm({ ...form, log_type: e.target.value })}>
            <option>Calibration</option>
            <option>Preventive Maintenance</option>
            <option>Repair</option>
            <option>Qualification (IQ/OQ/PQ)</option>
            <option>Usage Check</option>
          </select>
        </div>
        <div className="form-field">
          <label>Result</label>
          <select className="input" value={form.result} onChange={(e) => setForm({ ...form, result: e.target.value })}>
            <option>Pass</option>
            <option>Pass with Adjustment</option>
            <option>Completed</option>
            <option>Fail</option>
          </select>
        </div>
        <div className="form-field">
          <label>Performed Date</label>
          <input type="date" className="input" value={form.performed_at} onChange={(e) => setForm({ ...form, performed_at: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Next Due Date</label>
          <input type="date" className="input" value={form.next_due_date} onChange={(e) => setForm({ ...form, next_due_date: e.target.value })} />
        </div>
        <div className="form-field">
          <label>Performed By</label>
          <input className="input" value={form.performed_by} onChange={(e) => setForm({ ...form, performed_by: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Certificate / Work Order #</label>
          <input className="input mono" value={form.certificate_ref} onChange={(e) => setForm({ ...form, certificate_ref: e.target.value })} placeholder="CERT-2026-..." />
        </div>
        <div className="form-field full">
          <label>Notes &amp; Standards Used</label>
          <textarea className="textarea" value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} placeholder="Reference weights, NIST buffers, linearity check summary…" required />
        </div>
      </form>
    </Modal>
  )
}
