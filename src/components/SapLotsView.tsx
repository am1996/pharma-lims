import { ArrowDownToLine, ArrowUpFromLine, Lock, Plus, RotateCcw, Send } from 'lucide-react'
import React, { useEffect, useState } from 'react'
import { apiFetch } from '../api'
import type { SapInspectionLot, SapOutboundMessage, User } from '../types'
import { ESignModal, fmtDate, fmtDateTime, Modal, StatusBadge } from './ui'

export function SapLotsView({
  user,
  onSelectSample,
  onNotify,
}: {
  user: User
  onSelectSample: (sampleId: number) => void
  onNotify: (msg: string, isError?: boolean) => void
}) {
  const [tab, setTab] = useState<'lots' | 'queue'>('lots')
  const [lots, setLots] = useState<SapInspectionLot[]>([])
  const [queue, setQueue] = useState<SapOutboundMessage[]>([])
  const [originFilter, setOriginFilter] = useState('All')

  const [showIngest, setShowIngest] = useState(false)
  const [grLot, setGrLot] = useState<SapInspectionLot | null>(null)
  const [revLot, setRevLot] = useState<SapInspectionLot | null>(null)
  const [dmrLot, setDmrLot] = useState<SapInspectionLot | null>(null)
  const [consumeLot, setConsumeLot] = useState<SapInspectionLot | null>(null)

  const canIngest = ['ADMIN', 'ANALYST', 'QC_REVIEWER', 'QA_MANAGER'].includes(user.role)
  const canSync = ['ANALYST', 'QC_REVIEWER', 'QA_MANAGER'].includes(user.role)
  const isQaOrQp = ['QA_MANAGER', 'QP_APPROVER'].includes(user.role)
  const canConsume = ['ADMIN', 'QA_MANAGER', 'QP_APPROVER', 'PRODUCTION_OPERATOR'].includes(user.role)

  async function load() {
    const p = new URLSearchParams()
    if (originFilter !== 'All') p.set('origin', originFilter)
    const [lRes, qRes] = await Promise.all([
      apiFetch<{ lots: SapInspectionLot[] }>(`/api/sap-lots?${p.toString()}`),
      apiFetch<{ queue: SapOutboundMessage[] }>('/api/sap-outbound-queue'),
    ])
    setLots(lRes.lots)
    setQueue(qRes.queue)
  }

  useEffect(() => {
    void load()
  }, [originFilter])

  async function handleSync(lot: SapInspectionLot, mode: 'PARTIAL_RESULT' | 'FULL_RESULT') {
    try {
      const res = await apiFetch<{ synced_mic_count: number }>(`/api/sap-lots/${lot.id}/sync-results`, {
        method: 'POST',
        body: JSON.stringify({ mode }),
      })
      onNotify(`Queued ${mode} (${res.synced_mic_count} verified MICs) for SAP lot ${lot.inspection_lot_number}.`)
      await load()
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'SAP sync failed', true)
    }
  }

  return (
    <>
      <div className="toolbar">
        <div className="tabs">
          <button className={`tab-btn ${tab === 'lots' ? 'active' : ''}`} onClick={() => setTab('lots')}>
            SAP Inspection Lots ({lots.length})
          </button>
          <button className={`tab-btn ${tab === 'queue' ? 'active' : ''}`} onClick={() => setTab('queue')}>
            SAP Outbound Queue ({queue.length})
          </button>
        </div>

        <div className="toolbar-group">
          {tab === 'lots' && (
            <select className="select" value={originFilter} onChange={(e) => setOriginFilter(e.target.value)}>
              <option value="All">All SAP Origins</option>
              <option value="01">01 — PO Goods Receipt</option>
              <option value="03">03 — In-Process (IPC)</option>
              <option value="04">04 — Production GR</option>
              <option value="08">08 — Stock Transfer</option>
              <option value="09">09 — Recurring Re-Inspection</option>
              <option value="89">89 — Manual / Misc</option>
            </select>
          )}
          {canIngest && (
            <button className="btn btn-primary" onClick={() => setShowIngest(true)}>
              <Plus size={15} /> Ingest QALITY02 Lot
            </button>
          )}
        </div>
      </div>

      {tab === 'lots' ? (
        <div className="panel">
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>SAP Lot / Origin</th>
                  <th>Product &amp; Batch</th>
                  <th>Order / DMR</th>
                  <th>GR Qty / Consumed</th>
                  <th>Expiry / Re-Test</th>
                  <th>Linked Sample</th>
                  <th>SAP Status / UD</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {lots.map((l) => (
                  <tr key={l.id}>
                    <td>
                      <div className="mono cell-primary">{l.inspection_lot_number}</div>
                      <div style={{ display: 'flex', gap: 4, marginTop: 3 }}>
                        <span className="badge badge-info mono">Origin {l.origin}</span>
                        {l.is_sterile === 1 && <span className="badge badge-danger">Sterile</span>}
                      </div>
                    </td>
                    <td>
                      <div className="cell-primary">{l.product_name}</div>
                      <div className="cell-sub mono">{l.batch_number}</div>
                    </td>
                    <td>
                      <div className="mono" style={{ fontSize: 12 }}>
                        {l.process_order ? `PO ${l.process_order}` : l.purchase_order ? `Purch ${l.purchase_order}` : '—'}
                      </div>
                      <StatusBadge value={l.dmr_stage} />
                    </td>
                    <td className="mono" style={{ fontSize: 12 }}>
                      <div>{l.accumulated_gr_quantity.toLocaleString()} {l.unit}</div>
                      {l.stock_consumed_quantity > 0 && (
                        <div className="cell-sub" style={{ color: 'var(--crimson)' }}>
                          Consumed: {l.stock_consumed_quantity.toLocaleString()}
                        </div>
                      )}
                    </td>
                    <td className="mono" style={{ fontSize: 12 }}>
                      <div>Exp: {fmtDate(l.shelf_life_expiry_date)}</div>
                      {l.reinspection_date && <div className="cell-sub">Retest: {fmtDate(l.reinspection_date)}</div>}
                    </td>
                    <td>
                      {l.sample_id && l.sample_code ? (
                        <button
                          className="btn btn-ghost btn-sm mono"
                          style={{ padding: 0, color: 'var(--accent)', fontWeight: 600 }}
                          onClick={() => onSelectSample(l.sample_id!)}
                        >
                          {l.sample_code}
                        </button>
                      ) : '—'}
                      {l.sample_status && <div className="cell-sub">{l.sample_status}</div>}
                    </td>
                    <td>
                      <StatusBadge value={l.sap_status} />
                      {l.ud_code && (
                        <div className="cell-sub mono">
                          UD {l.ud_code} ({l.ud_stock_posting})
                        </div>
                      )}
                    </td>
                    <td>
                      <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                        {canIngest && ['REL', 'INSP'].includes(l.sap_status) && (
                          <button className="btn btn-secondary btn-sm" onClick={() => setGrLot(l)}>
                            <ArrowDownToLine size={11} /> +GR 101
                          </button>
                        )}
                        {canSync && ['REL', 'INSP'].includes(l.sap_status) && (
                          <>
                            <button className="btn btn-secondary btn-sm" onClick={() => void handleSync(l, 'PARTIAL_RESULT')}>
                              <Send size={11} /> Partial
                            </button>
                            <button className="btn btn-primary btn-sm" onClick={() => void handleSync(l, 'FULL_RESULT')}>
                              Full Sync
                            </button>
                          </>
                        )}
                        {isQaOrQp && (
                          <>
                            <button className="btn btn-secondary btn-sm" onClick={() => setDmrLot(l)}>
                              <Lock size={11} /> DMR
                            </button>
                            {['REL', 'INSP'].includes(l.sap_status) && (
                              <button className="btn btn-danger btn-sm" onClick={() => setRevLot(l)}>
                                <RotateCcw size={11} /> Rev 102
                              </button>
                            )}
                          </>
                        )}
                        {canConsume && l.sap_status === 'UD_POSTED' && l.ud_code === 'A1' && (
                          <button className="btn btn-secondary btn-sm" onClick={() => setConsumeLot(l)}>
                            <ArrowUpFromLine size={11} /> Consume 601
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
                  <th>Queue #</th>
                  <th>SAP Lot / Batch</th>
                  <th>Message Type</th>
                  <th>IDoc / BAPI</th>
                  <th>Status</th>
                  <th>Created At</th>
                </tr>
              </thead>
              <tbody>
                {queue.length === 0 ? (
                  <tr>
                    <td colSpan={6}><div className="empty-state">No outbound SAP QM messages queued yet.</div></td>
                  </tr>
                ) : (
                  queue.map((q) => (
                    <tr key={q.id}>
                      <td className="mono">{q.id}</td>
                      <td>
                        <div className="mono cell-primary">{q.inspection_lot_number}</div>
                        <div className="cell-sub mono">{q.batch_number}</div>
                      </td>
                      <td><StatusBadge value={q.message_type} /></td>
                      <td className="mono">{q.idoc_type}</td>
                      <td><StatusBadge value={q.status} /></td>
                      <td className="mono" style={{ fontSize: 11.5 }}>{fmtDateTime(q.created_at)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {showIngest && (
        <IngestLotModal
          onClose={() => setShowIngest(false)}
          onCreated={async (msg) => {
            setShowIngest(false)
            onNotify(msg)
            await load()
          }}
        />
      )}

      {grLot && (
        <PartialGrModal
          lot={grLot}
          onClose={() => setGrLot(null)}
          onSaved={async (msg) => {
            setGrLot(null)
            onNotify(msg)
            await load()
          }}
        />
      )}

      {revLot && (
        <ReversalModal
          lot={revLot}
          onClose={() => setRevLot(null)}
          onSaved={async (msg) => {
            setRevLot(null)
            onNotify(msg)
            await load()
          }}
        />
      )}

      {dmrLot && (
        <DmrOverrideModal
          user={user}
          lot={dmrLot}
          onClose={() => setDmrLot(null)}
          onSaved={async (msg) => {
            setDmrLot(null)
            onNotify(msg)
            await load()
          }}
        />
      )}

      {consumeLot && (
        <ConsumeStockModal
          lot={consumeLot}
          onClose={() => setConsumeLot(null)}
          onSaved={async (msg) => {
            setConsumeLot(null)
            onNotify(msg)
            await load()
          }}
        />
      )}
    </>
  )
}

function IngestLotModal({ onClose, onCreated }: { onClose: () => void; onCreated: (msg: string) => Promise<void> }) {
  const rand = Math.floor(Math.random() * 899 + 100)
  const [form, setForm] = useState({
    inspection_lot_number: `040000182${rand}`,
    origin: '04',
    product_name: 'Amoxicillin 500mg Capsules',
    batch_number: `AMX-2612-S${rand}`,
    process_order: `10004${rand}`,
    purchase_order: '',
    lot_quantity: '250000',
    unit: 'capsules',
    dmr_stage: 'NORMAL',
    mfg_date: new Date().toISOString().slice(0, 10),
    shelf_life_expiry_date: '2028-12-31',
    idoc_number: `IDOC-QALITY02-${rand}`,
    is_sterile: false,
  })
  const [error, setError] = useState('')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    try {
      const res = await apiFetch<{ idempotent: boolean; lot: SapInspectionLot }>('/api/integrations/sap/inspection-lots', {
        method: 'POST',
        body: JSON.stringify({
          ...form,
          lot_quantity: Number(form.lot_quantity),
          process_order: form.process_order || null,
          purchase_order: form.purchase_order || null,
        }),
      })
      await onCreated(
        res.idempotent
          ? `Idempotent replay: lot ${res.lot.inspection_lot_number} already exists.`
          : `Ingested SAP Lot ${res.lot.inspection_lot_number} with auto-assigned MICs.`
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ingestion failed')
    }
  }

  return (
    <Modal
      title="Ingest SAP QALITY02 Inspection Lot"
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="ingest-lot-form" className="btn btn-primary">Ingest Lot</button>
        </>
      }
    >
      <form id="ingest-lot-form" onSubmit={submit} className="form-grid">
        {error && <div className="alert alert-danger" style={{ gridColumn: '1 / -1' }}>{error}</div>}
        <div className="form-field">
          <label>SAP Lot Number</label>
          <input className="input mono" value={form.inspection_lot_number} onChange={(e) => setForm({ ...form, inspection_lot_number: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>SAP Origin</label>
          <select className="input" value={form.origin} onChange={(e) => setForm({ ...form, origin: e.target.value })}>
            <option value="01">01 — PO GR</option>
            <option value="03">03 — In-Process</option>
            <option value="04">04 — Production GR</option>
            <option value="08">08 — Stock Transfer</option>
            <option value="09">09 — Recurring Re-Test</option>
            <option value="89">89 — Manual</option>
          </select>
        </div>
        <div className="form-field full">
          <label>Product Name</label>
          <select className="input" value={form.product_name} onChange={(e) => setForm({ ...form, product_name: e.target.value })}>
            <option>Amoxicillin 500mg Capsules</option>
            <option>Metformin HCl 850mg Tablets</option>
            <option>Atorvastatin Calcium API</option>
            <option>Bevacizumab 25mg/mL Sterile Injection</option>
            <option>Lisinopril 10mg Tablets</option>
          </select>
        </div>
        <div className="form-field">
          <label>Batch Number</label>
          <input className="input mono" value={form.batch_number} onChange={(e) => setForm({ ...form, batch_number: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>IDoc Number (Idempotency Key)</label>
          <input className="input mono" value={form.idoc_number} onChange={(e) => setForm({ ...form, idoc_number: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Process Order (Origin 03/04)</label>
          <input className="input mono" value={form.process_order} onChange={(e) => setForm({ ...form, process_order: e.target.value })} />
        </div>
        <div className="form-field">
          <label>Purchase Order (Origin 01)</label>
          <input className="input mono" value={form.purchase_order} onChange={(e) => setForm({ ...form, purchase_order: e.target.value })} />
        </div>
        <div className="form-field">
          <label>Lot Quantity &amp; Unit</label>
          <div style={{ display: 'flex', gap: 6 }}>
            <input type="number" className="input mono" value={form.lot_quantity} onChange={(e) => setForm({ ...form, lot_quantity: e.target.value })} required />
            <input className="input" style={{ width: '42%' }} value={form.unit} onChange={(e) => setForm({ ...form, unit: e.target.value })} required />
          </div>
        </div>
        <div className="form-field">
          <label>DMR Stage</label>
          <select className="input" value={form.dmr_stage} onChange={(e) => setForm({ ...form, dmr_stage: e.target.value })}>
            <option value="NORMAL">NORMAL</option>
            <option value="TIGHTENED">TIGHTENED</option>
            <option value="REDUCED">REDUCED</option>
            <option value="SKIP">SKIP (Blocked on Sterile)</option>
          </select>
        </div>
        <div className="form-field">
          <label>Mfg Date</label>
          <input type="date" className="input" value={form.mfg_date} onChange={(e) => setForm({ ...form, mfg_date: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Shelf-Life Expiry Date</label>
          <input type="date" className="input" value={form.shelf_life_expiry_date} onChange={(e) => setForm({ ...form, shelf_life_expiry_date: e.target.value })} required />
        </div>
        <label style={{ gridColumn: '1 / -1', display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
          <input type="checkbox" checked={form.is_sterile} onChange={(e) => setForm({ ...form, is_sterile: e.target.checked })} />
          Sterile / RABS Aseptic Product (QP mandatory for Stage 2 release; SKIP-lot prohibited)
        </label>
      </form>
    </Modal>
  )
}

function PartialGrModal({ lot, onClose, onSaved }: { lot: SapInspectionLot; onClose: () => void; onSaved: (msg: string) => Promise<void> }) {
  const [qty, setQty] = useState('25000')
  const [doc, setDoc] = useState(`50000${Math.floor(Math.random() * 89999 + 10000)}`)
  const [error, setError] = useState('')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    try {
      await apiFetch(`/api/integrations/sap/inspection-lots/${lot.inspection_lot_number}/movements`, {
        method: 'POST',
        body: JSON.stringify({ movement_type: '101', quantity: Number(qty), material_document: doc }),
      })
      await onSaved(`Accumulated +${qty} ${lot.unit} partial GR 101 onto ${lot.inspection_lot_number}.`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Partial GR rejected')
    }
  }

  return (
    <Modal
      title={`Post Partial GR (101) — ${lot.inspection_lot_number}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="pgr-form" className="btn btn-primary">Post GR 101</button>
        </>
      }
    >
      <form id="pgr-form" onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {error && <div className="alert alert-danger">{error}</div>}
        <div className="form-field">
          <label>Additional Quantity ({lot.unit})</label>
          <input type="number" className="input mono" value={qty} onChange={(e) => setQty(e.target.value)} required />
        </div>
        <div className="form-field">
          <label>SAP Material Document</label>
          <input className="input mono" value={doc} onChange={(e) => setDoc(e.target.value)} required />
        </div>
      </form>
    </Modal>
  )
}

function ReversalModal({ lot, onClose, onSaved }: { lot: SapInspectionLot; onClose: () => void; onSaved: (msg: string) => Promise<void> }) {
  const [mvt, setMvt] = useState<'102' | '122'>('102')
  const [qty, setQty] = useState(String(lot.accumulated_gr_quantity))
  const [reason, setReason] = useState('SAP MM Goods Receipt reversal posted')
  const [error, setError] = useState('')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    try {
      await apiFetch(`/api/integrations/sap/inspection-lots/${lot.inspection_lot_number}/reversal`, {
        method: 'POST',
        body: JSON.stringify({ movement_type: mvt, quantity: Number(qty), reason }),
      })
      await onSaved(`Processed GR reversal (${mvt}) on ${lot.inspection_lot_number}.`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Reversal failed')
    }
  }

  return (
    <Modal
      title={`Post GR Reversal (102/122) — ${lot.inspection_lot_number}`}
      subtitle="Preserves all executed GMP test records per ALCOA+ and auto-opens Major Deviation if tested."
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="rev-form" className="btn btn-danger">Execute Reversal</button>
        </>
      }
    >
      <form id="rev-form" onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {error && <div className="alert alert-danger">{error}</div>}
        <div className="form-field">
          <label>Movement Type</label>
          <select className="input" value={mvt} onChange={(e) => setMvt(e.target.value as '102' | '122')}>
            <option value="102">102 — GR Reversal</option>
            <option value="122">122 — Return Delivery to Vendor</option>
          </select>
        </div>
        <div className="form-field">
          <label>Reversed Quantity ({lot.unit})</label>
          <input type="number" className="input mono" value={qty} onChange={(e) => setQty(e.target.value)} required />
        </div>
        <div className="form-field">
          <label>Reason</label>
          <textarea className="textarea" value={reason} onChange={(e) => setReason(e.target.value)} required />
        </div>
      </form>
    </Modal>
  )
}

function DmrOverrideModal({
  user,
  lot,
  onClose,
  onSaved,
}: {
  user: User
  lot: SapInspectionLot
  onClose: () => void
  onSaved: (msg: string) => Promise<void>
}) {
  const [stage, setStage] = useState<'NORMAL' | 'TIGHTENED' | 'REDUCED' | 'SKIP'>(lot.dmr_stage)
  const [signing, setSigning] = useState(false)

  if (signing) {
    return (
      <ESignModal
        user={user}
        title={`Confirm DMR Override (${lot.dmr_stage} → ${stage})`}
        entityLabel={lot.inspection_lot_number}
        defaultMeaning={`SAP DMR Stage Override (${lot.dmr_stage} -> ${stage})`}
        defaultReason={`Quality risk assessment supports transitioning lot to ${stage} inspection.`}
        onCancel={() => setSigning(false)}
        onConfirm={async (payload) => {
          await apiFetch(`/api/sap-lots/${lot.id}/dmr-override`, {
            method: 'POST',
            body: JSON.stringify({ dmr_stage: stage, password: payload.password, reason: payload.reason }),
          })
          await onSaved(`Updated DMR stage on ${lot.inspection_lot_number} to ${stage}.`)
        }}
      />
    )
  }

  return (
    <Modal
      title={`Override SAP DMR Stage — ${lot.inspection_lot_number}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" onClick={() => setSigning(true)}>
            <Lock size={13} /> Continue to E-Sign
          </button>
        </>
      }
    >
      <div className="form-field">
        <label>Target DMR Stage (current: {lot.dmr_stage})</label>
        <select className="input" value={stage} onChange={(e) => setStage(e.target.value as typeof stage)}>
          <option value="NORMAL">NORMAL</option>
          <option value="TIGHTENED">TIGHTENED</option>
          <option value="REDUCED">REDUCED</option>
          <option value="SKIP">SKIP (Blocked on Sterile)</option>
        </select>
      </div>
    </Modal>
  )
}

function ConsumeStockModal({ lot, onClose, onSaved }: { lot: SapInspectionLot; onClose: () => void; onSaved: (msg: string) => Promise<void> }) {
  const [mvt, setMvt] = useState<'261' | '601'>('601')
  const [qty, setQty] = useState('5000')
  const [error, setError] = useState('')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    try {
      await apiFetch(`/api/sap-lots/${lot.id}/consume-stock`, {
        method: 'POST',
        body: JSON.stringify({ movement_type: mvt, quantity: Number(qty) }),
      })
      await onSaved(`Recorded SAP MM ${mvt} consumption of ${qty} ${lot.unit}; UD reversal now locked.`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Stock consumption failed')
    }
  }

  return (
    <Modal
      title={`Record SAP Stock Consumption — ${lot.inspection_lot_number}`}
      subtitle="Once stock is consumed (261/601), SAP QM Usage Decision reversal is permanently locked (HTTP 409)."
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="consume-form" className="btn btn-primary">Post Consumption</button>
        </>
      }
    >
      <form id="consume-form" onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {error && <div className="alert alert-danger">{error}</div>}
        <div className="form-field">
          <label>SAP MM Movement Type</label>
          <select className="input" value={mvt} onChange={(e) => setMvt(e.target.value as '261' | '601')}>
            <option value="601">601 — Delivery Goods Issue to Customer</option>
            <option value="261">261 — Production Order Goods Issue</option>
          </select>
        </div>
        <div className="form-field">
          <label>Quantity Consumed ({lot.unit})</label>
          <input type="number" className="input mono" value={qty} onChange={(e) => setQty(e.target.value)} required />
        </div>
      </form>
    </Modal>
  )
}
