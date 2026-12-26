import {
  Activity,
  AlertOctagon,
  CheckCircle2,
  FlaskRound,
  Hand,
  Lock,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
} from 'lucide-react'
import React, { useEffect, useState } from 'react'
import { apiFetch } from '../api'
import type {
  EmLocation,
  EmReading,
  Equipment,
  RabsApsRun,
  RabsBatchRun,
  RabsGlove,
  RabsUnit,
  Reagent,
  User,
} from '../types'
import { ESignModal, fmtDate, fmtDateTime, Modal, StatusBadge } from './ui'

export function RabsView({
  user,
  onNotify,
}: {
  user: User
  onNotify: (msg: string, isError?: boolean) => void
}) {
  const [tab, setTab] = useState<'runs' | 'gloves' | 'em' | 'aps'>('runs')
  const [units, setUnits] = useState<RabsUnit[]>([])
  const [runs, setRuns] = useState<RabsBatchRun[]>([])
  const [selectedUnitId, setSelectedUnitId] = useState<number | null>(null)
  const [gloves, setGloves] = useState<RabsGlove[]>([])
  const [emLocations, setEmLocations] = useState<EmLocation[]>([])
  const [emReadings, setEmReadings] = useState<EmReading[]>([])
  const [apsRuns, setApsRuns] = useState<RabsApsRun[]>([])
  const [equipment, setEquipment] = useState<Equipment[]>([])
  const [reagents, setReagents] = useState<Reagent[]>([])

  // Modals
  const [showNewRun, setShowNewRun] = useState(false)
  const [clearingRun, setClearingRun] = useState<RabsBatchRun | null>(null)
  const [interventionRun, setInterventionRun] = useState<{ run: RabsBatchRun; mode: 'intervention' | 'breach' } | null>(null)
  const [unlockingUnit, setUnlockingUnit] = useState<RabsUnit | null>(null)
  const [testingGlove, setTestingGlove] = useState<RabsGlove | null>(null)
  const [replacingGlove, setReplacingGlove] = useState<RabsGlove | null>(null)
  const [showNewEm, setShowNewEm] = useState(false)
  const [idReading, setIdReading] = useState<EmReading | null>(null)
  const [showNewAps, setShowNewAps] = useState(false)
  const [inspectingAps, setInspectingAps] = useState<RabsApsRun | null>(null)
  const [approvingAps, setApprovingAps] = useState<RabsApsRun | null>(null)

  const isOperator = user.role === 'PRODUCTION_OPERATOR'
  const isMicro = user.role === 'MICROBIOLOGIST'
  const isQaOrQp = ['QA_MANAGER', 'QP_APPROVER'].includes(user.role)

  async function loadAll() {
    const [uRes, rRes, locRes, readRes, apsRes, eqRes, rgtRes] = await Promise.all([
      apiFetch<{ units: RabsUnit[] }>('/api/rabs/units'),
      apiFetch<{ runs: RabsBatchRun[] }>('/api/rabs/runs'),
      apiFetch<{ locations: EmLocation[] }>('/api/em/locations'),
      apiFetch<{ readings: EmReading[] }>('/api/em/readings'),
      apiFetch<{ aps_runs: RabsApsRun[] }>('/api/rabs/aps-runs'),
      apiFetch<{ equipment: Equipment[] }>('/api/equipment'),
      apiFetch<{ reagents: Reagent[] }>('/api/reagents'),
    ])
    setUnits(uRes.units)
    setRuns(rRes.runs)
    setEmLocations(locRes.locations)
    setEmReadings(readRes.readings)
    setApsRuns(apsRes.aps_runs)
    setEquipment(eqRes.equipment)
    setReagents(rgtRes.reagents)
    const unitId = selectedUnitId ?? uRes.units[0]?.id ?? null
    setSelectedUnitId(unitId)
    if (unitId) {
      const gRes = await apiFetch<{ gloves: RabsGlove[] }>(`/api/rabs/units/${unitId}/gloves`)
      setGloves(gRes.gloves)
    }
  }

  useEffect(() => {
    void loadAll()
  }, [])

  useEffect(() => {
    if (selectedUnitId) {
      void apiFetch<{ gloves: RabsGlove[] }>(`/api/rabs/units/${selectedUnitId}/gloves`).then((d) =>
        setGloves(d.gloves)
      )
    }
  }, [selectedUnitId])

  async function handleStartRun(run: RabsBatchRun) {
    try {
      await apiFetch(`/api/rabs/runs/${run.id}/start`, { method: 'POST' })
      onNotify(`Started aseptic filling on ${run.run_code}.`)
      await loadAll()
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Unable to start filling', true)
    }
  }

  async function handleCompleteRun(run: RabsBatchRun) {
    try {
      await apiFetch(`/api/rabs/runs/${run.id}/complete`, { method: 'POST' })
      onNotify(`Completed filling run ${run.run_code}; active glove cycles incremented.`)
      await loadAll()
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Unable to complete run', true)
    }
  }

  return (
    <>
      {/* Unit Status Cards */}
      <div className="meta-grid" style={{ marginBottom: 16 }}>
        {units.map((u) => (
          <div key={u.id} className="panel" style={{ padding: 14 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
              <div>
                <div className="mono cell-primary">{u.unit_code}</div>
                <div className="cell-sub">{u.name} · {u.rabs_type}</div>
              </div>
              <StatusBadge value={u.status} />
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, marginTop: 10, fontSize: 12 }}>
              <div>Airflow: <strong className="mono">{u.airflow_min_ms}–{u.airflow_max_ms} m/s</strong></div>
              <div>Min ΔP: <strong className="mono">≥ {u.min_dp_pa} Pa</strong></div>
              <div>HEPA Due: <strong className="mono">{fmtDate(u.next_hepa_integrity_due)}</strong></div>
              <div>APS Valid: <strong className="mono">{u.aps_valid_until ? fmtDate(u.aps_valid_until) : 'None'}</strong></div>
            </div>
            {isQaOrQp && u.status === 'Locked - Deviation' && (
              <button
                className="btn btn-secondary btn-sm"
                style={{ marginTop: 10 }}
                onClick={() => setUnlockingUnit(u)}
              >
                <Lock size={12} /> QA/QP Unlock Unit
              </button>
            )}
          </div>
        ))}
      </div>

      {/* Sub-navigation Tabs */}
      <div className="toolbar">
        <div className="tabs">
          <button className={`tab-btn ${tab === 'runs' ? 'active' : ''}`} onClick={() => setTab('runs')}>
            Line Clearance &amp; Runs ({runs.length})
          </button>
          <button className={`tab-btn ${tab === 'gloves' ? 'active' : ''}`} onClick={() => setTab('gloves')}>
            <Hand size={13} /> Glove Integrity ({gloves.length})
          </button>
          <button className={`tab-btn ${tab === 'em' ? 'active' : ''}`} onClick={() => setTab('em')}>
            <Activity size={13} /> Grade A/B EM ({emReadings.length})
          </button>
          <button className={`tab-btn ${tab === 'aps' ? 'active' : ''}`} onClick={() => setTab('aps')}>
            <FlaskRound size={13} /> APS Media Fill ({apsRuns.length})
          </button>
        </div>

        <div className="toolbar-group">
          {tab === 'runs' && isOperator && (
            <button className="btn btn-primary" onClick={() => setShowNewRun(true)}>
              <Plus size={15} /> New RABS Batch Run
            </button>
          )}
          {tab === 'em' && isMicro && (
            <button className="btn btn-primary" onClick={() => setShowNewEm(true)}>
              <Plus size={15} /> Record EM Reading
            </button>
          )}
          {tab === 'aps' && isMicro && (
            <button className="btn btn-primary" onClick={() => setShowNewAps(true)}>
              <Plus size={15} /> Register APS Media Fill
            </button>
          )}
        </div>
      </div>

      {/* TAB 1: RABS LINE CLEARANCE & RUNS (US-002) */}
      {tab === 'runs' && (
        <div className="panel">
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Run Code / Unit</th>
                  <th>Product &amp; Batch</th>
                  <th>VHP / Sanitization</th>
                  <th>Airflow / ΔP</th>
                  <th>Interventions</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <div className="mono cell-primary">{r.run_code}</div>
                      <div className="cell-sub mono">{r.unit_code}</div>
                    </td>
                    <td>
                      <div className="cell-primary">{r.product_name}</div>
                      <div className="cell-sub mono">{r.batch_number} · PO {r.process_order}</div>
                    </td>
                    <td>
                      <div>{r.sanitization_cycle_ref}</div>
                      <div className="cell-sub">Hold until {fmtDateTime(r.sanitization_expiry_at)}</div>
                    </td>
                    <td className="mono" style={{ fontSize: 12 }}>
                      {r.airflow_velocity_ms} m/s · {r.differential_pressure_pa} Pa
                    </td>
                    <td className="mono" style={{ fontSize: 12 }}>
                      {r.intervention_count || 0} total ({r.corrective_count || 0}/3 corr.)
                    </td>
                    <td><StatusBadge value={r.line_clearance_status} /></td>
                    <td>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        {isQaOrQp && r.line_clearance_status === 'Pending QA' && r.created_by_id !== user.id && (
                          <button className="btn btn-primary btn-sm" onClick={() => setClearingRun(r)}>
                            <Lock size={12} /> E-Sign Clear
                          </button>
                        )}
                        {isOperator && r.line_clearance_status === 'Cleared' && (
                          <button className="btn btn-primary btn-sm" onClick={() => void handleStartRun(r)}>
                            <Play size={12} /> Start Filling
                          </button>
                        )}
                        {isOperator && r.line_clearance_status === 'In Filling' && (
                          <>
                            <button
                              className="btn btn-secondary btn-sm"
                              onClick={() => setInterventionRun({ run: r, mode: 'intervention' })}
                            >
                              Log Intervention
                            </button>
                            <button
                              className="btn btn-danger btn-sm"
                              onClick={() => setInterventionRun({ run: r, mode: 'breach' })}
                            >
                              <AlertOctagon size={12} /> Door Breach
                            </button>
                            <button className="btn btn-primary btn-sm" onClick={() => void handleCompleteRun(r)}>
                              <CheckCircle2 size={12} /> Complete
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 2: GLOVE INTEGRITY MATRIX (US-003) */}
      {tab === 'gloves' && (
        <div className="panel">
          <div className="panel-header">
            <div className="toolbar-group">
              <label style={{ fontSize: 12.5, fontWeight: 600 }}>RABS Unit:</label>
              <select
                className="select"
                value={selectedUnitId ?? ''}
                onChange={(e) => setSelectedUnitId(Number(e.target.value))}
              >
                {units.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.unit_code} — {u.name}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Port</th>
                  <th>Serial &amp; Lot</th>
                  <th>Material</th>
                  <th>Cycles Used</th>
                  <th>Expiry</th>
                  <th>Last Leak Test</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {gloves.map((g) => (
                  <tr key={g.id}>
                    <td className="mono cell-primary">{g.port_code}</td>
                    <td>
                      <div className="mono">{g.glove_serial}</div>
                      <div className="cell-sub mono">Lot {g.lot_number}</div>
                    </td>
                    <td>{g.material}</td>
                    <td className="mono">{g.cycles_used} / {g.max_cycles}</td>
                    <td className="tabular">{fmtDate(g.expiry_date)}</td>
                    <td>
                      {g.last_test_result ? (
                        <div>
                          <StatusBadge value={g.last_test_result} />{' '}
                          <span className="cell-sub mono">{g.last_test_phase || ''} {g.last_decay_pa != null ? `(${g.last_decay_pa} Pa)` : ''}</span>
                        </div>
                      ) : (
                        <span className="cell-sub">Untested</span>
                      )}
                    </td>
                    <td><StatusBadge value={g.status} /></td>
                    <td>
                      {(isOperator || isMicro) && g.status !== 'Retired' && (
                        <div style={{ display: 'flex', gap: 6 }}>
                          <button className="btn btn-primary btn-sm" onClick={() => setTestingGlove(g)}>
                            Leak Test
                          </button>
                          <button className="btn btn-secondary btn-sm" onClick={() => setReplacingGlove(g)}>
                            <RefreshCw size={12} /> Replace
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 3: GRADE A/B ENVIRONMENTAL MONITORING (US-004) */}
      {tab === 'em' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div className="panel">
            <div className="panel-header">
              <strong>Registered EM Locations (EU GMP Annex 1 Limits)</strong>
            </div>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Location Code</th>
                    <th>Zone / RABS Unit</th>
                    <th>Grade</th>
                    <th>Monitoring Type</th>
                    <th>Alert / Action Limit</th>
                    <th>Latest Status</th>
                  </tr>
                </thead>
                <tbody>
                  {emLocations.map((loc) => (
                    <tr key={loc.id}>
                      <td className="mono cell-primary">{loc.location_code}</td>
                      <td>
                        <div>{loc.room_or_zone}</div>
                        <div className="cell-sub mono">{loc.rabs_unit_code || 'Cleanroom'}</div>
                      </td>
                      <td><StatusBadge value={loc.cleanroom_grade} /></td>
                      <td>{loc.monitoring_type}</td>
                      <td className="mono">
                        Alert {loc.alert_limit} / Action {loc.action_limit} {loc.unit}
                      </td>
                      <td>{loc.latest_status ? <StatusBadge value={loc.latest_status} /> : <span className="cell-sub">No readings</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="panel">
            <div className="panel-header">
              <strong>Recent EM Readings &amp; Excursion Log</strong>
            </div>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Reading</th>
                    <th>Location / Grade</th>
                    <th>Batch</th>
                    <th>Value</th>
                    <th>Excursion</th>
                    <th>Species ID</th>
                    <th>Deviation</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {emReadings.map((r) => (
                    <tr key={r.id}>
                      <td>
                        <div className="mono cell-primary">{r.reading_code}</div>
                        <div className="cell-sub">{fmtDateTime(r.recorded_at)}</div>
                      </td>
                      <td>
                        <div className="mono">{r.location_code}</div>
                        <div className="cell-sub">{r.cleanroom_grade} · {r.monitoring_type}</div>
                      </td>
                      <td className="mono">{r.batch_number || '—'}</td>
                      <td className="mono cell-primary">{r.measured_value} {r.unit}</td>
                      <td><StatusBadge value={r.excursion_status} /></td>
                      <td>{r.species_identification || <span className="cell-sub">—</span>}</td>
                      <td className="mono">{r.linked_deviation_code || '—'}</td>
                      <td>
                        {isMicro && r.measured_value > 0 && !r.species_identification && (
                          <button className="btn btn-secondary btn-sm" onClick={() => setIdReading(r)}>
                            Record Species ID
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: APS MEDIA FILL & SMOKE STUDIES (US-008) */}
      {tab === 'aps' && (
        <div className="panel">
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>APS Code / Unit</th>
                  <th>Protocol &amp; Smoke Study</th>
                  <th>Incubation (Dual-Stage)</th>
                  <th>Units Inspected / Positives</th>
                  <th>Result</th>
                  <th>Valid Until (180d)</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {apsRuns.map((a) => (
                  <tr key={a.id}>
                    <td>
                      <div className="mono cell-primary">{a.aps_code}</div>
                      <div className="cell-sub mono">{a.unit_code}</div>
                    </td>
                    <td>
                      <div className="mono">{a.protocol_ref}</div>
                      <div className="cell-sub mono">Smoke: {a.smoke_study_ref}</div>
                    </td>
                    <td className="mono" style={{ fontSize: 12 }}>
                      {a.stage1_temp_c}°C ({a.stage1_days}d) → {a.stage2_temp_c}°C ({a.stage2_days}d)
                    </td>
                    <td className="mono">
                      {a.units_inspected}/{a.units_incubated} ·{' '}
                      <strong style={{ color: a.positive_units_found > 0 ? 'var(--crimson)' : 'inherit' }}>
                        {a.positive_units_found} pos
                      </strong>
                    </td>
                    <td><StatusBadge value={a.result} /></td>
                    <td className="mono">{a.valid_until ? fmtDate(a.valid_until) : 'Pending QA'}</td>
                    <td>
                      <div style={{ display: 'flex', gap: 6 }}>
                        {isMicro && a.result === 'In Incubation' && (
                          <button className="btn btn-primary btn-sm" onClick={() => setInspectingAps(a)}>
                            100% Inspection
                          </button>
                        )}
                        {isQaOrQp && a.result === 'Pass' && !a.approved_at && (
                          <button className="btn btn-primary btn-sm" onClick={() => setApprovingAps(a)}>
                            <Lock size={12} /> Approve APS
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
      )}

      {/* MODALS */}
      {showNewRun && (
        <NewRabsRunModal
          units={units}
          onClose={() => setShowNewRun(false)}
          onCreated={async (code) => {
            setShowNewRun(false)
            onNotify(`Created RABS run ${code} (Pending QA Line Clearance).`)
            await loadAll()
          }}
        />
      )}

      {clearingRun && (
        <ESignModal
          user={user}
          title={`Approve RABS Line Clearance — ${clearingRun.run_code}`}
          entityLabel={clearingRun.run_code}
          defaultMeaning="RABS Line Clearance Approved"
          defaultReason="Verified VHP hold time, HEPA integrity, airflow velocity, ΔP cascade, door interlock, pre-use gloves, and APS qualification."
          onCancel={() => setClearingRun(null)}
          onConfirm={async (payload) => {
            await apiFetch(`/api/rabs/runs/${clearingRun.id}/clear`, {
              method: 'POST',
              body: JSON.stringify({ password: payload.password, reason: payload.reason }),
            })
            setClearingRun(null)
            onNotify(`Cleared ${clearingRun.run_code} for aseptic filling.`)
            await loadAll()
          }}
        />
      )}

      {unlockingUnit && (
        <ESignModal
          user={user}
          title={`Unlock RABS Unit — ${unlockingUnit.unit_code}`}
          entityLabel={unlockingUnit.unit_code}
          defaultMeaning="RABS Unit Re-Qualified"
          defaultReason="All Critical Deviations closed and fresh VHP biodecontamination cycle verified."
          onCancel={() => setUnlockingUnit(null)}
          onConfirm={async (payload) => {
            await apiFetch(`/api/rabs/units/${unlockingUnit.id}/status`, {
              method: 'PATCH',
              body: JSON.stringify({
                status: 'Qualified',
                password: payload.password,
                reason: payload.reason,
              }),
            })
            setUnlockingUnit(null)
            onNotify(`Unlocked ${unlockingUnit.unit_code} to Qualified status.`)
            await loadAll()
          }}
        />
      )}

      {interventionRun && (
        <RabsInterventionModal
          run={interventionRun.run}
          mode={interventionRun.mode}
          onClose={() => setInterventionRun(null)}
          onSaved={async (msg) => {
            setInterventionRun(null)
            onNotify(msg)
            await loadAll()
          }}
        />
      )}

      {testingGlove && (
        <GloveLeakTestModal
          glove={testingGlove}
          runs={runs}
          equipment={equipment}
          onClose={() => setTestingGlove(null)}
          onSaved={async (msg) => {
            setTestingGlove(null)
            onNotify(msg)
            await loadAll()
          }}
        />
      )}

      {replacingGlove && (
        <ReplaceGloveModal
          glove={replacingGlove}
          onClose={() => setReplacingGlove(null)}
          onSaved={async (msg) => {
            setReplacingGlove(null)
            onNotify(msg)
            await loadAll()
          }}
        />
      )}

      {showNewEm && (
        <RecordEmModal
          locations={emLocations}
          runs={runs}
          equipment={equipment}
          reagents={reagents}
          onClose={() => setShowNewEm(false)}
          onSaved={async (msg) => {
            setShowNewEm(false)
            onNotify(msg)
            await loadAll()
          }}
        />
      )}

      {idReading && (
        <SpeciesIdModal
          reading={idReading}
          onClose={() => setIdReading(null)}
          onSaved={async () => {
            setIdReading(null)
            onNotify(`Recorded microbial species ID on ${idReading.reading_code}.`)
            await loadAll()
          }}
        />
      )}

      {showNewAps && (
        <NewApsModal
          units={units}
          reagents={reagents}
          onClose={() => setShowNewAps(false)}
          onSaved={async (code) => {
            setShowNewAps(false)
            onNotify(`Registered APS Media Fill ${code}.`)
            await loadAll()
          }}
        />
      )}

      {inspectingAps && (
        <ApsInspectionModal
          aps={inspectingAps}
          onClose={() => setInspectingAps(null)}
          onSaved={async (msg) => {
            setInspectingAps(null)
            onNotify(msg)
            await loadAll()
          }}
        />
      )}

      {approvingAps && (
        <ESignModal
          user={user}
          title={`Approve APS Media Fill — ${approvingAps.aps_code}`}
          entityLabel={approvingAps.aps_code}
          defaultMeaning="RABS APS Qualification Approved"
          defaultReason="14-day dual-stage incubation and 100% visual inspection confirmed 0 positive units."
          onCancel={() => setApprovingAps(null)}
          onConfirm={async (payload) => {
            await apiFetch(`/api/rabs/aps-runs/${approvingAps.id}/approve`, {
              method: 'POST',
              body: JSON.stringify({ password: payload.password, reason: payload.reason }),
            })
            setApprovingAps(null)
            onNotify(`Approved APS qualification ${approvingAps.aps_code} (180-day validity).`)
            await loadAll()
          }}
        />
      )}
    </>
  )
}

function NewRabsRunModal({
  units,
  onClose,
  onCreated,
}: {
  units: RabsUnit[]
  onClose: () => void
  onCreated: (code: string) => Promise<void>
}) {
  const now = new Date()
  const exp = new Date(now.getTime() + 18 * 3600 * 1000)
  const [form, setForm] = useState({
    rabs_unit_id: String(units[0]?.id || ''),
    product_name: 'Bevacizumab 25mg/mL Sterile Injection',
    batch_number: `BEV-2612-S${Math.floor(Math.random() * 80 + 10)}`,
    process_order: `10004${Math.floor(Math.random() * 899 + 100)}`,
    sanitization_method: 'VHP Biodecontamination',
    sanitization_cycle_ref: 'VHP-2026-099',
    sanitization_completed_at: now.toISOString(),
    sanitization_expiry_at: exp.toISOString(),
    airflow_velocity_ms: '0.45',
    differential_pressure_pa: '18.5',
    door_interlock_verified: true,
  })
  const [error, setError] = useState('')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    try {
      const res = await apiFetch<{ run: RabsBatchRun }>('/api/rabs/runs', {
        method: 'POST',
        body: JSON.stringify({
          ...form,
          rabs_unit_id: Number(form.rabs_unit_id),
          airflow_velocity_ms: Number(form.airflow_velocity_ms),
          differential_pressure_pa: Number(form.differential_pressure_pa),
        }),
      })
      await onCreated(res.run.run_code)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create RABS run')
    }
  }

  return (
    <Modal
      title="New RABS Batch Run Setup"
      subtitle="Requires independent QA Manager / QP e-signed Line Clearance before filling start."
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="rabs-run-form" className="btn btn-primary">Create Run</button>
        </>
      }
    >
      <form id="rabs-run-form" onSubmit={submit} className="form-grid">
        {error && <div className="alert alert-danger" style={{ gridColumn: '1 / -1' }}>{error}</div>}
        <div className="form-field">
          <label>RABS Unit</label>
          <select className="input" value={form.rabs_unit_id} onChange={(e) => setForm({ ...form, rabs_unit_id: e.target.value })}>
            {units.map((u) => <option key={u.id} value={u.id}>{u.unit_code} — {u.rabs_type}</option>)}
          </select>
        </div>
        <div className="form-field">
          <label>SAP Process Order</label>
          <input className="input mono" value={form.process_order} onChange={(e) => setForm({ ...form, process_order: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Product Name</label>
          <input className="input" value={form.product_name} onChange={(e) => setForm({ ...form, product_name: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Batch Number</label>
          <input className="input mono" value={form.batch_number} onChange={(e) => setForm({ ...form, batch_number: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Sanitization Method</label>
          <select className="input" value={form.sanitization_method} onChange={(e) => setForm({ ...form, sanitization_method: e.target.value })}>
            <option>VHP Biodecontamination</option>
            <option>Sporicidal Wipe + Fogging</option>
            <option>SIP + VHP</option>
          </select>
        </div>
        <div className="form-field">
          <label>Cycle Reference</label>
          <input className="input mono" value={form.sanitization_cycle_ref} onChange={(e) => setForm({ ...form, sanitization_cycle_ref: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Airflow Velocity (m/s · 0.36–0.54)</label>
          <input type="number" step="0.01" className="input mono" value={form.airflow_velocity_ms} onChange={(e) => setForm({ ...form, airflow_velocity_ms: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Cascade ΔP (Pa · ≥ 15.0)</label>
          <input type="number" step="0.1" className="input mono" value={form.differential_pressure_pa} onChange={(e) => setForm({ ...form, differential_pressure_pa: e.target.value })} required />
        </div>
        <label style={{ gridColumn: '1 / -1', display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
          <input type="checkbox" checked={form.door_interlock_verified} onChange={(e) => setForm({ ...form, door_interlock_verified: e.target.checked })} />
          RABS Door Interlock verified active and closed
        </label>
      </form>
    </Modal>
  )
}

function RabsInterventionModal({
  run,
  mode,
  onClose,
  onSaved,
}: {
  run: RabsBatchRun
  mode: 'intervention' | 'breach'
  onClose: () => void
  onSaved: (msg: string) => Promise<void>
}) {
  const [type, setType] = useState(mode === 'breach' ? 'Door Breach - Unauthorized' : 'Inherent')
  const [port, setPort] = useState('GLV-L1-P01')
  const [desc, setDesc] = useState('')
  const [duration, setDuration] = useState('25')
  const [cleared, setCleared] = useState('12')
  const [error, setError] = useState('')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    try {
      await apiFetch(`/api/rabs/runs/${run.id}/interventions`, {
        method: 'POST',
        body: JSON.stringify({
          intervention_type: type,
          glove_port_code: mode === 'breach' ? null : port,
          description: desc,
          duration_seconds: Number(duration),
          units_cleared_count: Number(cleared),
          door_opened: mode === 'breach' || type.includes('Door'),
        }),
      })
      await onSaved(
        mode === 'breach'
          ? `CRITICAL: Door breach logged on ${run.run_code} — run halted, unit locked, Critical Deviation opened.`
          : `Logged ${type} intervention on ${run.run_code}.`
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to log event')
    }
  }

  return (
    <Modal
      title={mode === 'breach' ? `Report RABS Door Breach — ${run.run_code}` : `Log Glove Intervention — ${run.run_code}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="rabs-int-form" className={`btn ${mode === 'breach' ? 'btn-danger' : 'btn-primary'}`}>
            {mode === 'breach' ? 'Report Breach & Halt Run' : 'Log Intervention'}
          </button>
        </>
      }
    >
      <form id="rabs-int-form" onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {mode === 'breach' && (
          <div className="alert alert-danger">
            <ShieldAlert size={16} /> Reporting an unauthorized RABS door opening during active filling will immediately halt the run, lock the RABS unit, open a Critical Deviation, and quarantine linked batch samples.
          </div>
        )}
        {error && <div className="alert alert-danger">{error}</div>}
        {mode !== 'breach' && (
          <>
            <div className="form-field">
              <label>Intervention Type</label>
              <select className="input" value={type} onChange={(e) => setType(e.target.value)}>
                <option value="Inherent">Inherent (Planned Routine)</option>
                <option value="Corrective">Corrective (APS Ceiling: 3/batch)</option>
              </select>
            </div>
            <div className="form-field">
              <label>Glove Port Code</label>
              <input className="input mono" value={port} onChange={(e) => setPort(e.target.value)} required />
            </div>
          </>
        )}
        <div className="form-field">
          <label>Description</label>
          <textarea className="textarea" value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="Describe aseptic maneuver or breach circumstances…" required />
        </div>
        <div className="form-grid">
          <div className="form-field">
            <label>Duration (sec)</label>
            <input type="number" className="input mono" value={duration} onChange={(e) => setDuration(e.target.value)} />
          </div>
          <div className="form-field">
            <label>Vials/Units Cleared</label>
            <input type="number" className="input mono" value={cleared} onChange={(e) => setCleared(e.target.value)} />
          </div>
        </div>
      </form>
    </Modal>
  )
}

function GloveLeakTestModal({
  glove,
  runs,
  equipment,
  onClose,
  onSaved,
}: {
  glove: RabsGlove
  runs: RabsBatchRun[]
  equipment: Equipment[]
  onClose: () => void
  onSaved: (msg: string) => Promise<void>
}) {
  const leakTesters = equipment.filter((e) => e.category === 'Glove Leak Tester' || e.asset_code.startsWith('GLT'))
  const [phase, setPhase] = useState<'Pre-Use' | 'Post-Use' | 'Periodic' | 'Post-Replacement'>('Pre-Use')
  const [runId, setRunId] = useState(runs[0] ? String(runs[0].id) : '')
  const [testerId, setTesterId] = useState(leakTesters[0] ? String(leakTesters[0].id) : '')
  const [decay, setDecay] = useState('14.5')
  const [visual, setVisual] = useState<'Pass' | 'Tear / Pinhole' | 'Discoloration / Wear'>('Pass')
  const [error, setError] = useState('')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    try {
      const res = await apiFetch<{ leak_test: { overall_result: string } }>(`/api/rabs/gloves/${glove.id}/leak-tests`, {
        method: 'POST',
        body: JSON.stringify({
          run_id: runId ? Number(runId) : null,
          test_phase: phase,
          tester_equipment_id: Number(testerId),
          test_pressure_pa: 1000,
          pressure_decay_pa: Number(decay),
          max_allowed_decay_pa: 50.0,
          visual_inspection: visual,
        }),
      })
      await onSaved(`Glove ${glove.port_code} ${phase} leak test recorded: ${res.leak_test.overall_result}.`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Leak test rejected')
    }
  }

  return (
    <Modal
      title={`Pressure-Decay Leak Test — ${glove.port_code}`}
      subtitle={`Serial ${glove.glove_serial} · Cycles ${glove.cycles_used}/${glove.max_cycles}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="glv-test-form" className="btn btn-primary">Submit Leak Test</button>
        </>
      }
    >
      <form id="glv-test-form" onSubmit={submit} className="form-grid">
        {error && <div className="alert alert-danger" style={{ gridColumn: '1 / -1' }}>{error}</div>}
        <div className="form-field">
          <label>Test Phase</label>
          <select className="input" value={phase} onChange={(e) => setPhase(e.target.value as typeof phase)}>
            <option>Pre-Use</option>
            <option>Post-Use</option>
            <option>Periodic</option>
            <option>Post-Replacement</option>
          </select>
        </div>
        <div className="form-field">
          <label>Calibrated Leak Tester</label>
          <select className="input" value={testerId} onChange={(e) => setTesterId(e.target.value)} required>
            {leakTesters.map((eq) => (
              <option key={eq.id} value={eq.id}>
                {eq.asset_code} — {eq.status} (Cal due {eq.next_calibration_due})
              </option>
            ))}
          </select>
        </div>
        <div className="form-field">
          <label>Linked RABS Run</label>
          <select className="input" value={runId} onChange={(e) => setRunId(e.target.value)}>
            <option value="">— None —</option>
            {runs.map((r) => <option key={r.id} value={r.id}>{r.run_code} ({r.batch_number})</option>)}
          </select>
        </div>
        <div className="form-field">
          <label>Pressure Decay ΔP (Pa · Max 50.0)</label>
          <input type="number" step="0.1" className="input mono" value={decay} onChange={(e) => setDecay(e.target.value)} required />
        </div>
        <div className="form-field full">
          <label>Visual Inspection</label>
          <select className="input" value={visual} onChange={(e) => setVisual(e.target.value as typeof visual)}>
            <option value="Pass">Pass (No Defects)</option>
            <option value="Tear / Pinhole">Tear / Pinhole (Forces Fail)</option>
            <option value="Discoloration / Wear">Discoloration / Wear (Forces Fail)</option>
          </select>
        </div>
      </form>
    </Modal>
  )
}

function ReplaceGloveModal({
  glove,
  onClose,
  onSaved,
}: {
  glove: RabsGlove
  onClose: () => void
  onSaved: (msg: string) => Promise<void>
}) {
  const exp = new Date()
  exp.setDate(exp.getDate() + 180)
  const [serial, setSerial] = useState(`SN-GLV-${Math.floor(Math.random() * 9000 + 1000)}`)
  const [lot, setLot] = useState('GLV-LOT-26R')
  const [expiry, setExpiry] = useState(exp.toISOString().slice(0, 10))
  const [reason, setReason] = useState('Scheduled replacement after cycle limit / leak failure')
  const [error, setError] = useState('')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    try {
      await apiFetch(`/api/rabs/gloves/${glove.id}/replace`, {
        method: 'POST',
        body: JSON.stringify({ glove_serial: serial, lot_number: lot, expiry_date: expiry, reason }),
      })
      await onSaved(`Replaced glove on ${glove.port_code} with ${serial}.`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Replacement failed')
    }
  }

  return (
    <Modal
      title={`Replace RABS Glove — ${glove.port_code}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="rep-glv-form" className="btn btn-primary">Install Replacement</button>
        </>
      }
    >
      <form id="rep-glv-form" onSubmit={submit} className="form-grid">
        {error && <div className="alert alert-danger" style={{ gridColumn: '1 / -1' }}>{error}</div>}
        <div className="form-field">
          <label>New Glove Serial</label>
          <input className="input mono" value={serial} onChange={(e) => setSerial(e.target.value)} required />
        </div>
        <div className="form-field">
          <label>New Lot Number</label>
          <input className="input mono" value={lot} onChange={(e) => setLot(e.target.value)} required />
        </div>
        <div className="form-field">
          <label>Expiry Date</label>
          <input type="date" className="input" value={expiry} onChange={(e) => setExpiry(e.target.value)} required />
        </div>
        <div className="form-field full">
          <label>Reason for Replacement</label>
          <input className="input" value={reason} onChange={(e) => setReason(e.target.value)} required />
        </div>
      </form>
    </Modal>
  )
}

function RecordEmModal({
  locations,
  runs,
  equipment,
  reagents,
  onClose,
  onSaved,
}: {
  locations: EmLocation[]
  runs: RabsBatchRun[]
  equipment: Equipment[]
  reagents: Reagent[]
  onClose: () => void
  onSaved: (msg: string) => Promise<void>
}) {
  const [locId, setLocId] = useState(locations[0] ? String(locations[0].id) : '')
  const [val, setVal] = useState('0')
  const [batch, setBatch] = useState(runs[0]?.batch_number || '')
  const [instId, setInstId] = useState(equipment.find((e) => e.asset_code === 'AS-01' || e.asset_code === 'PC-01')?.id.toString() || '')
  const [mediaId, setMediaId] = useState(reagents.find((r) => r.category === 'Micro Media' && r.status !== 'Expired')?.id.toString() || '')
  const [error, setError] = useState('')

  const selectedLoc = locations.find((l) => String(l.id) === locId)
  const isViable = selectedLoc && ['Active Air', 'Settle Plate', 'Contact Plate', 'Glove Print'].includes(selectedLoc.monitoring_type)
  const needsInst = selectedLoc && ['Active Air', 'Non-Viable 0.5um', 'Non-Viable 5.0um'].includes(selectedLoc.monitoring_type)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    try {
      const res = await apiFetch<{ reading: EmReading }>('/api/em/readings', {
        method: 'POST',
        body: JSON.stringify({
          location_id: Number(locId),
          batch_number: batch || null,
          measured_value: Number(val),
          instrument_id: needsInst && instId ? Number(instId) : null,
          media_reagent_id: isViable && mediaId ? Number(mediaId) : null,
        }),
      })
      await onSaved(`Recorded EM reading ${res.reading.reading_code} (${res.reading.excursion_status}).`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'EM reading rejected')
    }
  }

  return (
    <Modal
      title="Record Grade A/B Environmental Monitoring Reading"
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="em-form" className="btn btn-primary">Submit EM Reading</button>
        </>
      }
    >
      <form id="em-form" onSubmit={submit} className="form-grid">
        {error && <div className="alert alert-danger" style={{ gridColumn: '1 / -1' }}>{error}</div>}
        <div className="form-field full">
          <label>EM Location</label>
          <select className="input" value={locId} onChange={(e) => setLocId(e.target.value)}>
            {locations.map((l) => (
              <option key={l.id} value={l.id}>
                {l.location_code} — {l.cleanroom_grade} {l.monitoring_type} (Action ≥ {l.action_limit} {l.unit})
              </option>
            ))}
          </select>
        </div>
        <div className="form-field">
          <label>Measured Value ({selectedLoc?.unit || ''})</label>
          <input type="number" step="any" min="0" className="input mono" value={val} onChange={(e) => setVal(e.target.value)} required />
        </div>
        <div className="form-field">
          <label>Batch Number (optional)</label>
          <input className="input mono" value={batch} onChange={(e) => setBatch(e.target.value)} />
        </div>
        {needsInst && (
          <div className="form-field full">
            <label>Calibrated Sampler / Particle Counter</label>
            <select className="input" value={instId} onChange={(e) => setInstId(e.target.value)}>
              <option value="">— Select Instrument —</option>
              {equipment.map((eq) => (
                <option key={eq.id} value={eq.id}>{eq.asset_code} — {eq.name} ({eq.status})</option>
              ))}
            </select>
          </div>
        )}
        {isViable && (
          <div className="form-field full">
            <label>GPT-Qualified Micro Media Lot</label>
            <select className="input" value={mediaId} onChange={(e) => setMediaId(e.target.value)}>
              <option value="">— Select Media Lot —</option>
              {reagents.filter((r) => r.category === 'Micro Media').map((r) => (
                <option key={r.id} value={r.id}>{r.item_code} — {r.name} (Lot {r.lot_number}, {r.status})</option>
              ))}
            </select>
          </div>
        )}
      </form>
    </Modal>
  )
}

function SpeciesIdModal({
  reading,
  onClose,
  onSaved,
}: {
  reading: EmReading
  onClose: () => void
  onSaved: () => Promise<void>
}) {
  const [species, setSpecies] = useState('Staphylococcus epidermidis (MALDI-TOF)')
  const [reason, setReason] = useState('Required per EU GMP Annex 1 §9.31 for Grade A/B isolate')
  const [error, setError] = useState('')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    try {
      await apiFetch(`/api/em/readings/${reading.id}/identification`, {
        method: 'PATCH',
        body: JSON.stringify({ species_identification: species, reason }),
      })
      await onSaved()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save species ID')
    }
  }

  return (
    <Modal
      title={`Microbial Species Identification — ${reading.reading_code}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="sp-id-form" className="btn btn-primary">Save Identification</button>
        </>
      }
    >
      <form id="sp-id-form" onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {error && <div className="alert alert-danger">{error}</div>}
        <div className="form-field">
          <label>Microbial Isolate Species Identification</label>
          <input className="input" value={species} onChange={(e) => setSpecies(e.target.value)} required />
        </div>
        <div className="form-field">
          <label>Audit Reason</label>
          <input className="input" value={reason} onChange={(e) => setReason(e.target.value)} required />
        </div>
      </form>
    </Modal>
  )
}

function NewApsModal({
  units,
  reagents,
  onClose,
  onSaved,
}: {
  units: RabsUnit[]
  reagents: Reagent[]
  onClose: () => void
  onSaved: (code: string) => Promise<void>
}) {
  const microMedia = reagents.filter((r) => r.category === 'Micro Media')
  const [form, setForm] = useState({
    rabs_unit_id: String(units[0]?.id || ''),
    protocol_ref: 'VAL-APS-RABS1-2026-H2',
    smoke_study_ref: 'SMK-RABS1-2026-02',
    media_reagent_id: String(microMedia.find((m) => m.status !== 'Expired')?.id || microMedia[0]?.id || ''),
    gpt_passed: true,
    units_filled: '6000',
    units_incubated: '5980',
    inherent_interventions_simulated: '6',
    corrective_interventions_simulated: '3',
    stage1_temp_c: '22.5',
    stage1_days: '7',
    stage2_temp_c: '32.5',
    stage2_days: '7',
  })
  const [error, setError] = useState('')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    try {
      const res = await apiFetch<{ aps_run: RabsApsRun }>('/api/rabs/aps-runs', {
        method: 'POST',
        body: JSON.stringify({
          ...form,
          rabs_unit_id: Number(form.rabs_unit_id),
          media_reagent_id: Number(form.media_reagent_id),
          units_filled: Number(form.units_filled),
          units_incubated: Number(form.units_incubated),
          inherent_interventions_simulated: Number(form.inherent_interventions_simulated),
          corrective_interventions_simulated: Number(form.corrective_interventions_simulated),
          stage1_temp_c: Number(form.stage1_temp_c),
          stage1_days: Number(form.stage1_days),
          stage2_temp_c: Number(form.stage2_temp_c),
          stage2_days: Number(form.stage2_days),
        }),
      })
      await onSaved(res.aps_run.aps_code)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to register APS run')
    }
  }

  return (
    <Modal
      title="Register RABS APS Media Fill Run"
      subtitle="EU GMP Annex 1 §§9.32–9.49: Dual-stage 14-day incubation & GPT TSB media required."
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="aps-form" className="btn btn-primary">Register APS Run</button>
        </>
      }
    >
      <form id="aps-form" onSubmit={submit} className="form-grid">
        {error && <div className="alert alert-danger" style={{ gridColumn: '1 / -1' }}>{error}</div>}
        <div className="form-field">
          <label>RABS Unit</label>
          <select className="input" value={form.rabs_unit_id} onChange={(e) => setForm({ ...form, rabs_unit_id: e.target.value })}>
            {units.map((u) => <option key={u.id} value={u.id}>{u.unit_code}</option>)}
          </select>
        </div>
        <div className="form-field">
          <label>TSB Media Lot (GPT)</label>
          <select className="input" value={form.media_reagent_id} onChange={(e) => setForm({ ...form, media_reagent_id: e.target.value })}>
            {microMedia.map((m) => <option key={m.id} value={m.id}>{m.item_code} ({m.status})</option>)}
          </select>
        </div>
        <div className="form-field">
          <label>Protocol Ref</label>
          <input className="input mono" value={form.protocol_ref} onChange={(e) => setForm({ ...form, protocol_ref: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Smoke Study Ref</label>
          <input className="input mono" value={form.smoke_study_ref} onChange={(e) => setForm({ ...form, smoke_study_ref: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Units Filled (≥ 5,000)</label>
          <input type="number" className="input mono" value={form.units_filled} onChange={(e) => setForm({ ...form, units_filled: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Units Incubated</label>
          <input type="number" className="input mono" value={form.units_incubated} onChange={(e) => setForm({ ...form, units_incubated: e.target.value })} required />
        </div>
        <div className="form-field">
          <label>Stage 1 (20–25°C / ≥7d)</label>
          <div style={{ display: 'flex', gap: 6 }}>
            <input type="number" step="0.1" className="input mono" value={form.stage1_temp_c} onChange={(e) => setForm({ ...form, stage1_temp_c: e.target.value })} />
            <input type="number" className="input mono" value={form.stage1_days} onChange={(e) => setForm({ ...form, stage1_days: e.target.value })} />
          </div>
        </div>
        <div className="form-field">
          <label>Stage 2 (30–35°C / ≥7d)</label>
          <div style={{ display: 'flex', gap: 6 }}>
            <input type="number" step="0.1" className="input mono" value={form.stage2_temp_c} onChange={(e) => setForm({ ...form, stage2_temp_c: e.target.value })} />
            <input type="number" className="input mono" value={form.stage2_days} onChange={(e) => setForm({ ...form, stage2_days: e.target.value })} />
          </div>
        </div>
        <label style={{ gridColumn: '1 / -1', display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
          <input type="checkbox" checked={form.gpt_passed} onChange={(e) => setForm({ ...form, gpt_passed: e.target.checked })} />
          Growth Promotion Test (GPT) Passed
        </label>
      </form>
    </Modal>
  )
}

function ApsInspectionModal({
  aps,
  onClose,
  onSaved,
}: {
  aps: RabsApsRun
  onClose: () => void
  onSaved: (msg: string) => Promise<void>
}) {
  const [inspected, setInspected] = useState(String(aps.units_incubated))
  const [positives, setPositives] = useState('0')
  const [notes, setNotes] = useState('')
  const [error, setError] = useState('')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    try {
      const res = await apiFetch<{ aps_run: RabsApsRun }>(`/api/rabs/aps-runs/${aps.id}/inspection`, {
        method: 'POST',
        body: JSON.stringify({
          units_inspected: Number(inspected),
          positive_units_found: Number(positives),
          reconciliation_notes: notes || undefined,
        }),
      })
      await onSaved(`APS ${aps.aps_code} 100% inspection recorded: ${res.aps_run.result}.`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Inspection submission failed')
    }
  }

  return (
    <Modal
      title={`100% Visual Inspection — ${aps.aps_code}`}
      subtitle={`Target: 0 positive units out of ${aps.units_incubated} incubated`}
      onClose={onClose}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" form="aps-insp-form" className="btn btn-primary">Record Inspection</button>
        </>
      }
    >
      <form id="aps-insp-form" onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {error && <div className="alert alert-danger">{error}</div>}
        <div className="form-field">
          <label>Units Inspected (must match {aps.units_incubated} unless reconciled)</label>
          <input type="number" className="input mono" value={inspected} onChange={(e) => setInspected(e.target.value)} required />
        </div>
        <div className="form-field">
          <label>Positive / Turbid Units Found (≥ 1 locks RABS + Critical Dev &amp; CAPA)</label>
          <input type="number" min="0" className="input mono" value={positives} onChange={(e) => setPositives(e.target.value)} required />
        </div>
        <div className="form-field">
          <label>Reconciliation Notes (required if variance exists)</label>
          <textarea className="textarea" value={notes} onChange={(e) => setNotes(e.target.value)} />
        </div>
      </form>
    </Modal>
  )
}
