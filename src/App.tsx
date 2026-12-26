import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  ClipboardCheck,
  Database,
  FlaskConical,
  LayoutDashboard,
  LogOut,
  Menu,
  Package,
  Shield,
  ShieldCheck,
  Wrench,
  X,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { apiFetch, getToken, setToken } from './api'
import { ComplianceView } from './components/ComplianceView'
import { EquipmentView } from './components/EquipmentView'
import { InvestigationsView } from './components/InvestigationsView'
import { LoginView } from './components/LoginView'
import { OverviewView } from './components/OverviewView'
import { RabsView } from './components/RabsView'
import { ReagentsView } from './components/ReagentsView'
import { SamplesView } from './components/SamplesView'
import { SapLotsView } from './components/SapLotsView'
import { StabilityView } from './components/StabilityView'
import { TestingView } from './components/TestingView'
import { initials } from './components/ui'
import type { DashboardData, User } from './types'

type NavKey =
  | 'overview'
  | 'sap'
  | 'rabs'
  | 'samples'
  | 'testing'
  | 'reagents'
  | 'equipment'
  | 'investigations'
  | 'stability'
  | 'compliance'

const VIEW_META: Record<NavKey, { title: string; subtitle: string }> = {
  overview: { title: 'Laboratory Overview', subtitle: 'Real-time QC operations, batch pipeline, and compliance posture' },
  sap: { title: 'SAP PP/QM Inspection Lots', subtitle: 'QALITY02 lot ingestion, partial GR (101), reversals (102/122), DMR & outbound sync' },
  rabs: { title: 'RABS Aseptic Suite (EU GMP Annex 1)', subtitle: 'Line clearance, door interlocks, glove leak integrity, Grade A/B EM & APS Media Fill' },
  samples: { title: 'Samples & Chain of Custody', subtitle: 'Aliquoting, compositing, seal-verified CoC, 9-gate readiness & Dual E-Sign CoA release' },
  testing: { title: 'QC Testing & Specifications', subtitle: 'MIC result execution, instrument/reagent hard-stops, calculated MICs & 4-eyes verify' },
  reagents: { title: 'Reagents & Reference Standards', subtitle: 'Chemical inventory, expiry tracking, potency records, and usage ledger' },
  equipment: { title: 'Equipment & Calibration', subtitle: 'Instrument qualification, preventive maintenance, and calibration lockouts' },
  investigations: { title: 'OOS / OOT, Deviations & CAPA', subtitle: 'FDA OOS Phase I/II workflow, retest/resample caps & 21 CFR Part 11 QA closure' },
  stability: { title: 'Stability Studies', subtitle: 'ICH Q1A(R2) pull windows, chamber qualification, Q1E OOT slopes & SAP shelf-life sync' },
  compliance: { title: 'Audit Trail, RBAC & Change Controls', subtitle: '8-Role SoD governance, Change Controls, SHA-256 hash chain & electronic signatures' },
}

export default function App() {
  const [user, setUser] = useState<User | null>(null)
  const [booting, setBooting] = useState(true)
  const [active, setActive] = useState<NavKey>('overview')
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [selectedSampleId, setSelectedSampleId] = useState<number | null>(null)
  const [counts, setCounts] = useState<DashboardData['kpis'] | null>(null)
  const [toast, setToast] = useState<{ msg: string; isError?: boolean } | null>(null)

  function notify(msg: string, isError = false) {
    setToast({ msg, isError })
    window.setTimeout(() => {
      setToast((prev) => (prev?.msg === msg ? null : prev))
    }, 3800)
  }

  function refreshBadges() {
    apiFetch<DashboardData>('/api/dashboard')
      .then((d) => setCounts(d.kpis))
      .catch(() => {})
  }

  useEffect(() => {
    const token = getToken()
    if (!token) {
      setBooting(false)
      return
    }
    apiFetch<{ user: User }>('/api/auth/me')
      .then((d) => {
        setUser(d.user)
        refreshBadges()
      })
      .catch(() => {
        setToken(null)
      })
      .finally(() => setBooting(false))
  }, [])

  useEffect(() => {
    if (user) refreshBadges()
  }, [user, active])

  function navigate(tab: string) {
    setActive(tab as NavKey)
    setSidebarOpen(false)
  }

  function jumpToSample(sampleId: number) {
    setSelectedSampleId(sampleId)
    setActive('samples')
    setSidebarOpen(false)
  }

  function handleLogout() {
    setToken(null)
    setUser(null)
    setActive('overview')
  }

  if (booting) {
    return (
      <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', color: 'var(--text-muted)' }}>
        Initializing PharmaLIMS workspace…
      </div>
    )
  }

  if (!user) {
    return (
      <LoginView
        onLogin={(u) => {
          setUser(u)
          notify(`Signed in as ${u.full_name} (${u.role}).`)
        }}
      />
    )
  }

  const meta = VIEW_META[active]

  return (
    <div className="app-shell">
      <aside className={`sidebar ${sidebarOpen ? 'open' : ''}`}>
        <div className="sidebar-brand">
          <div className="brand-mark">
            <FlaskConical size={18} />
          </div>
          <div className="brand-text">
            <strong>PharmaLIMS</strong>
            <span>Helios BioPharma · QC</span>
          </div>
          <button
            className="btn btn-ghost mobile-menu-btn"
            style={{ marginLeft: 'auto', color: '#fff', borderColor: 'transparent', background: 'transparent' }}
            onClick={() => setSidebarOpen(false)}
          >
            <X size={18} />
          </button>
        </div>

        <nav className="sidebar-nav">
          <button className={`nav-item ${active === 'overview' ? 'active' : ''}`} onClick={() => navigate('overview')}>
            <LayoutDashboard size={17} />
            Overview
          </button>

          <div className="nav-section-label">Quality Operations</div>
          <button className={`nav-item ${active === 'sap' ? 'active' : ''}`} onClick={() => navigate('sap')}>
            <Database size={17} />
            SAP PP/QM Lots
            {counts && (counts.sapLotsOpen || 0) > 0 && (
              <span className="nav-badge warn">{counts.sapLotsOpen}</span>
            )}
          </button>
          <button className={`nav-item ${active === 'rabs' ? 'active' : ''}`} onClick={() => navigate('rabs')}>
            <Shield size={17} />
            RABS Aseptic Suite
            {counts && ((counts.rabsLocked || 0) > 0 || (counts.emExcursions || 0) > 0) && (
              <span className="nav-badge">{(counts.rabsLocked || 0) + (counts.emExcursions || 0)}</span>
            )}
          </button>
          <button className={`nav-item ${active === 'samples' ? 'active' : ''}`} onClick={() => navigate('samples')}>
            <FlaskConical size={17} />
            Samples &amp; CoA
            {counts && counts.pendingQa > 0 && (
              <span className="nav-badge warn">{counts.pendingQa}</span>
            )}
          </button>
          <button className={`nav-item ${active === 'testing' ? 'active' : ''}`} onClick={() => navigate('testing')}>
            <ClipboardCheck size={17} />
            QC Testing &amp; Specs
            {counts && counts.failedTests > 0 && (
              <span className="nav-badge">{counts.failedTests}</span>
            )}
          </button>
          <button className={`nav-item ${active === 'stability' ? 'active' : ''}`} onClick={() => navigate('stability')}>
            <CalendarClock size={17} />
            Stability Studies
          </button>

          <div className="nav-section-label">Lab Resources</div>
          <button className={`nav-item ${active === 'reagents' ? 'active' : ''}`} onClick={() => navigate('reagents')}>
            <Package size={17} />
            Reagents &amp; Standards
            {counts && counts.reagentAlerts > 0 && (
              <span className="nav-badge warn">{counts.reagentAlerts}</span>
            )}
          </button>
          <button className={`nav-item ${active === 'equipment' ? 'active' : ''}`} onClick={() => navigate('equipment')}>
            <Wrench size={17} />
            Equipment &amp; Cal
            {counts && counts.equipmentDue > 0 && (
              <span className="nav-badge warn">{counts.equipmentDue}</span>
            )}
          </button>

          <div className="nav-section-label">Quality Assurance</div>
          <button className={`nav-item ${active === 'investigations' ? 'active' : ''}`} onClick={() => navigate('investigations')}>
            <AlertTriangle size={17} />
            OOS / CAPA
            {counts && counts.openOos > 0 && (
              <span className="nav-badge">{counts.openOos}</span>
            )}
          </button>
          <button className={`nav-item ${active === 'compliance' ? 'active' : ''}`} onClick={() => navigate('compliance')}>
            <ShieldCheck size={17} />
            Audit &amp; RBAC
          </button>
        </nav>

        <div className="sidebar-footer">
          <div className="user-chip">
            <div className="avatar">{initials(user.full_name)}</div>
            <div className="user-chip-info">
              <strong>{user.full_name}</strong>
              <span>{user.role}</span>
            </div>
          </div>
          <button className="btn btn-sidebar" onClick={handleLogout}>
            <LogOut size={14} /> Sign Out / Switch Role
          </button>
        </div>
      </aside>

      <div className="main-area">
        <header className="topbar">
          <div className="topbar-left">
            <button
              className="mobile-menu-btn"
              onClick={() => setSidebarOpen(true)}
              aria-label="Open navigation menu"
            >
              <Menu size={18} />
            </button>
            <div>
              <h1>{meta.title}</h1>
              <div className="topbar-sub">{meta.subtitle}</div>
            </div>
          </div>
          <div className="topbar-right">
            <div className="compliance-indicator">
              <CheckCircle2 size={14} />
              21 CFR Part 11 · Chain Verified
            </div>
          </div>
        </header>

        <main className="content">
          {active === 'overview' && (
            <OverviewView onNavigate={navigate} onSelectSample={jumpToSample} />
          )}
          {active === 'sap' && (
            <SapLotsView
              user={user}
              onSelectSample={jumpToSample}
              onNotify={(msg, err) => {
                notify(msg, err)
                refreshBadges()
              }}
            />
          )}
          {active === 'rabs' && (
            <RabsView
              user={user}
              onNotify={(msg, err) => {
                notify(msg, err)
                refreshBadges()
              }}
            />
          )}
          {active === 'samples' && (
            <SamplesView
              user={user}
              selectedSampleId={selectedSampleId}
              onClearSelected={() => setSelectedSampleId(null)}
              onNotify={(msg, err) => {
                notify(msg, err)
                refreshBadges()
              }}
            />
          )}
          {active === 'testing' && (
            <TestingView
              user={user}
              onSelectSample={jumpToSample}
              onNotify={(msg, err) => {
                notify(msg, err)
                refreshBadges()
              }}
            />
          )}
          {active === 'reagents' && (
            <ReagentsView
              user={user}
              onNotify={(msg, err) => {
                notify(msg, err)
                refreshBadges()
              }}
            />
          )}
          {active === 'equipment' && (
            <EquipmentView
              user={user}
              onNotify={(msg, err) => {
                notify(msg, err)
                refreshBadges()
              }}
            />
          )}
          {active === 'investigations' && (
            <InvestigationsView
              user={user}
              onSelectSample={jumpToSample}
              onNotify={(msg, err) => {
                notify(msg, err)
                refreshBadges()
              }}
            />
          )}
          {active === 'stability' && (
            <StabilityView
              user={user}
              onSelectSample={jumpToSample}
              onNotify={(msg, err) => {
                notify(msg, err)
                refreshBadges()
              }}
            />
          )}
          {active === 'compliance' && (
            <ComplianceView
              user={user}
              onNotify={(msg, err) => {
                notify(msg, err)
                refreshBadges()
              }}
            />
          )}
        </main>
      </div>

      {toast && (
        <div className={`toast ${toast.isError ? 'error' : ''}`} role="status">
          {toast.isError ? <AlertTriangle size={16} /> : <CheckCircle2 size={16} />}
          {toast.msg}
        </div>
      )}
    </div>
  )
}
