import { History, Plus, Search } from 'lucide-react'
import React, { useEffect, useState } from 'react'
import { apiFetch } from '../api'
import type { Reagent, ReagentLog, User } from '../types'
import { fmtDate, fmtDateTime, Modal, StatusBadge } from './ui'

export function ReagentsView({
  user,
  onNotify,
}: {
  user: User
  onNotify: (msg: string, isError?: boolean) => void
}) {
  const [reagents, setReagents] = useState<Reagent[]>([])
  const [category, setCategory] = useState('All')
  const [status, setStatus] = useState('All')
  const [q, setQ] = useState('')
  const [showAdd, setShowAdd] = useState(false)
  const [adjustItem, setAdjustItem] = useState<Reagent | null>(null)
  const [historyItem, setHistoryItem] = useState<{ item: Reagent; logs: ReagentLog[] } | null>(null)

  const canEdit = ['ADMIN', 'QA_MANAGER', 'ANALYST', 'MICROBIOLOGIST'].includes(user.role)

  async function load() {
    const p = new URLSearchParams()
    if (category !== 'All') p.set('category', category)
    if (status !== 'All') p.set('status', status)
    if (q.trim()) p.set('q', q.trim())
    const data = await apiFetch<{ reagents: Reagent[] }>(`/api/reagents?${p.toString()}`)
    setReagents(data.reagents)
  }

  useEffect(() => {
    void load()
  }, [category, status])

  async function openHistory(item: Reagent) {
    const data = await apiFetch<{ logs: ReagentLog[] }>(`/api/reagents/${item.id}/logs`)
    setHistoryItem({ item, logs: data.logs })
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
                  placeholder="Search item code, name, CAS, lot…"
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && void load()}
                />
              </div>
              <select className="select" value={category} onChange={(e) => setCategory(e.target.value)}>
                <option value="All">All Categories</option>
                <option>Reference Standard</option>
                <option>HPLC Solvent</option>
                <option>Chemical Reagent</option>
                <option>Buffer / Solution</option>
                <option>Micro Media</option>
              </select>
              <select className="select" value={status} onChange={(e) => setStatus(e.target.value)}>
                <option value="All">All Statuses</option>
                <option>Available</option>
                <option>Low Stock</option>
                <option>Expiring Soon</option>
                <option>Expired</option>
                <option>Quarantined</option>
              </select>
              <button className="btn btn-secondary btn-sm" onClick={() => void load()}>Filter</button>
            </div>
            {canEdit && (
              <button className="btn btn-primary" onClick={() => setShowAdd(true)}>
                <Plus size={15} /> Receive Reagent / Std
              </button>
            )}
          </div>
        </div>

        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Code</th>
                <th>Material / Reference Standard</th>
                <th>CAS / Lot</th>
                <th>Balance</th>
                <th>Storage Location</th>
                <th>Expiry</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {reagents.map((r) => (
                <tr key={r.id}>
                  <td className="mono cell-primary">{r.item_code}</td>
                  <td>
                    <div className="cell-primary">{r.name}</div>
                    <div className="cell-sub">{r.category} · {r.vendor} {r.purity_potency ? `(${r.purity_potency})` : ''}</div>
                  </td>
                  <td>
                    <div className="mono" style={{ fontSize: 12 }}>{r.cas_number || '—'}</div>
                    <div className="cell-sub mono">Lot {r.lot_number}</div>
                  </td>
                  <td>
                    <div className="mono cell-primary">{r.quantity} {r.unit}</div>
                    <div className="cell-sub mono">Min {r.min_threshold} {r.unit}</div>
                  </td>
                  <td>
                    <div>{r.location}</div>
                    <div className="cell-sub">{r.storage_condition}</div>
                  </td>
                  <td className="tabular">{fmtDate(r.expiry_date)}</td>
                  <td><StatusBadge value={r.status} /></td>
                  <td>
                    <div style={{ display: 'flex', gap: 6 }}>
                      {canEdit && (
                        <button className="btn btn-secondary btn-sm" onClick={() => setAdjustItem(r)}>
                          Log Usage
                        </button>
                      )}
                      <button className="btn btn-ghost btn-sm" onClick={() => void openHistory(r)} title="Usage Ledger">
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
        <AddReagentModal
          onClose={() => setShowAdd(false)}
          onCreated={async (r) => {
            setShowAdd(false)
            onNotify(`Received ${r.item_code} — ${r.name}.`)
            await load()
          }}
        />
      )}

      {adjustItem && (
        <AdjustReagentModal
          item={adjustItem}
          onClose={() => setAdjustItem(null)}
          onDone={async () => {
            setAdjustItem(null)
            onNotify(`Updated stock ledger for ${adjustItem.item_code}.`)
            await load()
          }}
        />
      )}

      {historyItem && (
        <Modal
          title={`Ledger — ${historyItem.item.item_code}`}
          subtitle={`${historyItem.item.name} (Lot ${historyItem.item.lot_number})`}
          onClose={() => setHistoryItem(null)}
          footer={<button className="btn btn-secondary" onClick={() => setHistoryItem(null)}>Close</button>}
        >
          {historyItem.logs.length === 0 ? (
            <div className="empty-state">No usage transactions recorded yet.</div>
          ) : (
            <table className="data-table">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Action</th>
                  <th>Delta</th>
                  <th>Balance</th>
                  <th>Ref / User</th>
                </tr>
              </thead>
              <tbody>
                {historyItem.logs.map((l) => (
                  <tr key={l.id}>
                    <td className="mono" style={{ fontSize: 11.5 }}>{fmtDateTime(l.timestamp)}</td>
                    <td><StatusBadge value={l.action} /></td>
                    <td className="mono" style={{ color: l.delta < 0 ? 'var(--crimson)' : 'var(--emerald)' }}>
                      {l.delta > 0 ? `+${l.delta}` : l.delta} {historyItem.item.unit}
                    </td>
                    <td className="mono cell-primary">{l.balance_after} {historyItem.item.unit}</td>
                    <td>
                      <div>{l.user_name}</div>
                      <div className="cell-sub">{l.reference_code ? `${l.reference_code} — ` : ''}{l.notes}</div>
                    </td>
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

function AddReagentModal({ onClose, onCreated }: { onClose: () => void; onCreated: (r: Reagent) => Promise<void> }) {
  const exp = new Date()
  exp.setFullYear(exp.getFullYear() + 1)
  const [form, setForm] = useState({
    name: '',
    category: 'Reference Standard',
    cas_number: '',
    lot_number: '',
    vendor: 'USP',
    purity_potency: '99.5%',
    quantity: '250',
    min_threshold: '100',
    unit: 'mg',
    storage_condition: '2–8°C',
    location: 'Ref Std Fridge #1',
    expiry_date: exp.toISOString().slice(0, 10),
    notes: '',
  })
  const [error, setError] = useState('')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    try {
      const res = await apiFetch<{ reagent: Reagent }>('/api/reagents', {
        method: 'POST',
        body: JSON.stringify({
          ...form,
          quantity: Number(form.quantity),
          min_threshold: Number(form.min_threshold),
        }),
      })
      await onCreated(res.reagent)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add reagent')
    }
  }

  return (
    <Modal
      title="Receive Reagent or Reference Standard"
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="add-rgt-form" className="btn btn-primary">Add to Inventory</button>
        </>
      }
    >
      <form id="add-rgt-form" onSubmit={submit} className="form-grid">
        {error && <div className="alert alert-danger" style={{ gridColumn: '1 / -1' }}>{error}</div>}
        <div className="form-field full">
          <label>Material Name</label>
          <input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Category</label>
          <select className="input" value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>
            <option>Reference Standard</option>
            <option>HPLC Solvent</option>
            <option>Chemical Reagent</option>
            <option>Buffer / Solution</option>
            <option>Micro Media</option>
          </select>
        </div>
        <div className="form-field">
          <label>CAS Number</label>
          <input className="input mono" value={form.cas_number} onChange={(e) => setForm({ ...form, cas_number: e.target.value })} placeholder="e.g., 67-56-1" />
        </div>
        <div className="form-field">
          <label>Vendor / Manufacturer</label>
          <input className="input" value={form.vendor} onChange={(e) => setForm({ ...form, vendor: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Lot Number</label>
          <input className="input mono" value={form.lot_number} onChange={(e) => setForm({ ...form, lot_number: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Quantity</label>
          <input type="number" step="any" min="0" className="input mono" value={form.quantity} onChange={(e) => setForm({ ...form, quantity: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Reorder Threshold &amp; Unit</label>
          <div style={{ display: 'flex', gap: 8 }}>
            <input type="number" step="any" min="0" className="input mono" value={form.min_threshold} onChange={(e) => setForm({ ...form, min_threshold: e.target.value })} required />
            <input className="input mono" style={{ width: 82 }} value={form.unit} onChange={(e) => setForm({ ...form, unit: e.target.value })} required />
          </div>
        </div>
        <div className="form-field">
          <label>Storage Location</label>
          <input className="input" value={form.location} onChange={(e) => setForm({ ...form, location: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Expiry Date</label>
          <input type="date" className="input" value={form.expiry_date} onChange={(e) => setForm({ ...form, expiry_date: e.target.value })} required />
        </div>
      </form>
    </Modal>
  )
}

function AdjustReagentModal({
  item,
  onClose,
  onDone,
}: {
  item: Reagent
  onClose: () => void
  onDone: () => Promise<void>
}) {
  const [action, setAction] = useState<'Consumed' | 'Received' | 'Adjusted' | 'Quarantined'>('Consumed')
  const [amount, setAmount] = useState('1')
  const [ref, setRef] = useState('')
  const [notes, setNotes] = useState('')
  const [error, setError] = useState('')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    try {
      await apiFetch(`/api/reagents/${item.id}/adjust`, {
        method: 'POST',
        body: JSON.stringify({
          action,
          amount: action === 'Quarantined' ? 0 : Number(amount),
          reference_code: ref || undefined,
          notes,
        }),
      })
      await onDone()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to adjust inventory')
    }
  }

  return (
    <Modal
      title={`Update Stock — ${item.item_code}`}
      subtitle={`${item.name} · Current Balance: ${item.quantity} ${item.unit}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="adj-rgt-form" className="btn btn-primary">Record Transaction</button>
        </>
      }
    >
      <form id="adj-rgt-form" onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 13 }}>
        {error && <div className="alert alert-danger">{error}</div>}
        <div className="form-field">
          <label>Transaction Type</label>
          <select className="input" value={action} onChange={(e) => setAction(e.target.value as typeof action)}>
            <option value="Consumed">Consumed (Withdraw)</option>
            <option value="Received">Received (Restock)</option>
            <option value="Adjusted">Adjusted (Set Exact Balance)</option>
            <option value="Quarantined">Quarantine Lot</option>
          </select>
        </div>
        {action !== 'Quarantined' && (
          <div className="form-field">
            <label>{action === 'Adjusted' ? 'New Exact Quantity' : 'Amount'} ({item.unit})</label>
            <input type="number" step="any" min="0" className="input mono" value={amount} onChange={(e) => setAmount(e.target.value)} required />
          </div>
        )}
        <div className="form-field">
          <label>Reference Sample / Batch / Instrument (optional)</label>
          <input className="input mono" value={ref} onChange={(e) => setRef(e.target.value)} placeholder="e.g., SMP-2026-0142 or HPLC-01" />
        </div>
        <div className="form-field">
          <label>Notes / Justification</label>
          <textarea className="textarea" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Mobile phase prep, assay run, reconciliation…" required />
        </div>
      </form>
    </Modal>
  )
}
