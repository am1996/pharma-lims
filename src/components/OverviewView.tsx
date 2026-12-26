import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  ClipboardCheck,
  FlaskConical,
  Package,
  ShieldCheck,
  Wrench,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { apiFetch } from '../api'
import type { DashboardData } from '../types'
import { fmtDate, fmtDateTime, StatusBadge } from './ui'

const BAR_COLORS: Record<string, string> = {
  Released: 'var(--emerald)',
  'Pending QA': 'var(--amber)',
  'In Testing': 'var(--blue)',
  Received: 'hsl(200, 35%, 52%)',
  Registered: 'hsl(205, 18%, 62%)',
  Quarantined: 'var(--crimson)',
  Rejected: 'hsl(354, 48%, 32%)',
}

export function OverviewView({
  onNavigate,
  onSelectSample,
}: {
  onNavigate: (tab: string) => void
  onSelectSample: (sampleId: number) => void
}) {
  const [data, setData] = useState<DashboardData | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    apiFetch<DashboardData>('/api/dashboard')
      .then(setData)
      .catch((e) => setError(e instanceof Error ? e.message : 'Failed to load dashboard'))
  }, [])

  if (error) return <div className="alert alert-danger">{error}</div>
  if (!data) {
    return (
      <div className="panel">
        <div className="empty-state">Loading laboratory telemetry…</div>
      </div>
    )
  }

  const { kpis } = data
  const maxStatus = Math.max(1, ...data.sampleCounts.map((s) => s.count))

  return (
    <>
      <div className="kpi-grid">
        <button className="kpi-card" onClick={() => onNavigate('samples')}>
          <div className="kpi-top">
            <span>Active Samples</span>
            <FlaskConical size={16} />
          </div>
          <div className="kpi-value">{kpis.totalSamples}</div>
          <div className="kpi-meta">
            {kpis.released} released · {kpis.pendingQa} pending QA
          </div>
        </button>

        <button className="kpi-card" onClick={() => onNavigate('testing')}>
          <div className="kpi-top">
            <span>Open QC Tests</span>
            <ClipboardCheck size={16} />
          </div>
          <div className={`kpi-value ${kpis.failedTests > 0 ? 'warn' : ''}`}>{kpis.openTests}</div>
          <div className="kpi-meta">
            {kpis.failedTests > 0 ? `${kpis.failedTests} failing (OOS)` : 'All entered tests passing'}
          </div>
        </button>

        <button className="kpi-card" onClick={() => onNavigate('investigations')}>
          <div className="kpi-top">
            <span>OOS &amp; CAPA Open</span>
            <AlertTriangle size={16} />
          </div>
          <div className={`kpi-value ${kpis.openOos > 0 ? 'danger' : ''}`}>
            {kpis.openInvestigations}
          </div>
          <div className="kpi-meta">
            {kpis.openOos} active OOS · {kpis.quarantined} quarantined
          </div>
        </button>

        <button className="kpi-card" onClick={() => onNavigate('equipment')}>
          <div className="kpi-top">
            <span>Equipment Alerts</span>
            <Wrench size={16} />
          </div>
          <div className={`kpi-value ${kpis.equipmentDue > 0 ? 'warn' : 'good'}`}>
            {kpis.equipmentDue}
          </div>
          <div className="kpi-meta">Due calibration or maintenance</div>
        </button>

        <button className="kpi-card" onClick={() => onNavigate('reagents')}>
          <div className="kpi-top">
            <span>Reagent Alerts</span>
            <Package size={16} />
          </div>
          <div className={`kpi-value ${kpis.reagentAlerts > 0 ? 'warn' : 'good'}`}>
            {kpis.reagentAlerts}
          </div>
          <div className="kpi-meta">Low stock, expiring, or expired</div>
        </button>

        <button className="kpi-card" onClick={() => onNavigate('sap-lots')}>
          <div className="kpi-top">
            <span>SAP Inspection Lots</span>
            <Package size={16} />
          </div>
          <div className="kpi-value">{kpis.sapLotsOpen ?? 0}</div>
          <div className="kpi-meta">Open QALITY02 lots awaiting UD</div>
        </button>

        <button className="kpi-card" onClick={() => onNavigate('rabs')}>
          <div className="kpi-top">
            <span>RABS / Annex 1 Status</span>
            <AlertTriangle size={16} />
          </div>
          <div className={`kpi-value ${(kpis.rabsLocked ?? 0) > 0 || (kpis.emExcursions ?? 0) > 0 ? 'danger' : 'good'}`}>
            {(kpis.rabsLocked ?? 0) + (kpis.emExcursions ?? 0)}
          </div>
          <div className="kpi-meta">
            {kpis.rabsLocked ?? 0} locked · {kpis.emExcursions ?? 0} EM alerts · {kpis.apsAlerts ?? 0} APS
          </div>
        </button>

        <button className="kpi-card" onClick={() => onNavigate('compliance')}>
          <div className="kpi-top">
            <span>Audit Chain &amp; CCs</span>
            <ShieldCheck size={16} />
          </div>
          <div className={`kpi-value ${kpis.auditIntegrity ? 'good' : 'danger'}`}>
            {kpis.auditIntegrity ? 'Valid' : 'Alert'}
          </div>
          <div className="kpi-meta">
            {kpis.auditCount} SHA-256 events · {kpis.openChangeControls ?? 0} open CCs
          </div>
        </button>
      </div>

      <div className="two-col">
        <div className="panel">
          <div className="panel-header">
            <div>
              <h2>Priority Sample Queue</h2>
              <p>Active batches ordered by criticality and target release date</p>
            </div>
            <button className="btn btn-secondary btn-sm" onClick={() => onNavigate('samples')}>
              View All Samples
            </button>
          </div>
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Sample ID</th>
                  <th>Product / Batch</th>
                  <th>Tests</th>
                  <th>Due</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {data.prioritySamples.map((s) => {
                  const pct = s.test_total ? Math.round((s.test_verified / s.test_total) * 100) : 0
                  return (
                    <tr
                      key={s.id}
                      className="clickable"
                      onClick={() => onSelectSample(s.id)}
                    >
                      <td>
                        <div className="mono cell-primary">{s.sample_code}</div>
                        <div className="cell-sub">{s.priority}</div>
                      </td>
                      <td>
                        <div className="cell-primary">{s.product_name}</div>
                        <div className="cell-sub mono">{s.batch_number}</div>
                      </td>
                      <td>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <div className="progress-track">
                            <div
                              className={`progress-fill ${s.status === 'Quarantined' ? 'danger' : pct === 100 ? 'good' : ''}`}
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                          <span className="mono" style={{ fontSize: 11.5 }}>
                            {s.test_verified}/{s.test_total}
                          </span>
                        </div>
                      </td>
                      <td className="tabular">{fmtDate(s.due_date)}</td>
                      <td>
                        <StatusBadge value={s.status} />
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>

        <div className="panel">
          <div className="panel-header">
            <div>
              <h2>Batch Status Distribution</h2>
              <p>Current sample disposition across the QC pipeline</p>
            </div>
          </div>
          <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 13 }}>
            {data.sampleCounts.map((row) => (
              <div key={row.status} className="bar-row">
                <span className="bar-row-label">{row.status}</span>
                <div className="bar-row-track">
                  <div
                    className="bar-row-fill"
                    style={{
                      width: `${Math.max(8, (row.count / maxStatus) * 100)}%`,
                      background: BAR_COLORS[row.status] || 'var(--accent)',
                    }}
                  />
                </div>
                <span className="bar-row-val">{row.count}</span>
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="three-col">
        <div className="panel">
          <div className="panel-header">
            <h3>
              <Wrench size={14} style={{ verticalAlign: -2, marginRight: 6 }} />
              Calibration &amp; Service
            </h3>
            <button className="btn btn-ghost btn-sm" onClick={() => onNavigate('equipment')}>
              Manage
            </button>
          </div>
          <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {data.equipmentAlerts.length === 0 ? (
              <div className="cell-sub" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <CheckCircle2 size={15} color="var(--emerald)" /> All instruments operational.
              </div>
            ) : (
              data.equipmentAlerts.map((eq) => (
                <div
                  key={eq.id}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 8,
                    paddingBottom: 9,
                    borderBottom: '1px solid var(--border-subtle)',
                  }}
                >
                  <div>
                    <div className="cell-primary">
                      <span className="mono">{eq.asset_code}</span> · {eq.name}
                    </div>
                    <div className="cell-sub">Cal due: {fmtDate(eq.next_calibration_due)}</div>
                  </div>
                  <StatusBadge value={eq.status} />
                </div>
              ))
            )}
          </div>
        </div>

        <div className="panel">
          <div className="panel-header">
            <h3>
              <Package size={14} style={{ verticalAlign: -2, marginRight: 6 }} />
              Reagents Requiring Action
            </h3>
            <button className="btn btn-ghost btn-sm" onClick={() => onNavigate('reagents')}>
              Inventory
            </button>
          </div>
          <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {data.reagentAlerts.length === 0 ? (
              <div className="cell-sub">All stock levels and expiries healthy.</div>
            ) : (
              data.reagentAlerts.map((r) => (
                <div
                  key={r.id}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 8,
                    paddingBottom: 9,
                    borderBottom: '1px solid var(--border-subtle)',
                  }}
                >
                  <div>
                    <div className="cell-primary">{r.name}</div>
                    <div className="cell-sub mono">
                      {r.quantity} {r.unit} · Exp {fmtDate(r.expiry_date)}
                    </div>
                  </div>
                  <StatusBadge value={r.status} />
                </div>
              ))
            )}
          </div>
        </div>

        <div className="panel">
          <div className="panel-header">
            <h3>
              <CalendarClock size={14} style={{ verticalAlign: -2, marginRight: 6 }} />
              Upcoming Stability Pulls
            </h3>
            <button className="btn btn-ghost btn-sm" onClick={() => onNavigate('stability')}>
              Schedule
            </button>
          </div>
          <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {data.upcomingPulls.map((p) => (
              <div
                key={p.id}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 8,
                  paddingBottom: 9,
                  borderBottom: '1px solid var(--border-subtle)',
                }}
              >
                <div>
                  <div className="cell-primary">
                    <span className="mono">{p.study_code}</span> · {p.timepoint_label}
                  </div>
                  <div className="cell-sub">
                    {p.product_name} ({p.chamber_code}) · {fmtDate(p.scheduled_date)}
                  </div>
                </div>
                <StatusBadge value={p.status} />
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="panel">
        <div className="panel-header">
          <div>
            <h2>Recent Compliance &amp; Audit Activity</h2>
            <p>Latest immutable events recorded to the SHA-256 hash chain</p>
          </div>
          <button className="btn btn-secondary btn-sm" onClick={() => onNavigate('compliance')}>
            Full Audit Trail
          </button>
        </div>
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Timestamp</th>
                <th>Actor</th>
                <th>Action</th>
                <th>Entity</th>
                <th>Summary</th>
              </tr>
            </thead>
            <tbody>
              {data.recentAudit.map((a) => (
                <tr key={a.id}>
                  <td className="mono" style={{ whiteSpace: 'nowrap' }}>{fmtDateTime(a.timestamp)}</td>
                  <td>
                    <div className="cell-primary">{a.user_name}</div>
                    <div className="cell-sub mono">{a.user_role}</div>
                  </td>
                  <td className="mono" style={{ fontSize: 11.5 }}>{a.action}</td>
                  <td className="mono">{a.entity_id}</td>
                  <td>{a.summary}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </>
  )
}
