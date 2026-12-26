import { FlaskConical, ShieldCheck } from 'lucide-react'
import React, { useState } from 'react'
import { apiFetch, setToken } from '../api'
import type { User } from '../types'

const DEMO_ACCOUNTS = [
  { label: 'System Admin', role: 'ADMIN', email: 'admin@heliosbio.com', pass: 'Admin!2026', scope: 'Users & Master Data · No Release (SoD-06)' },
  { label: 'Sterile Operator', role: 'PRODUCTION_OPERATOR', email: 'operator@heliosbio.com', pass: 'Operator!2026', scope: 'RABS Runs, Gloves & Interlocks (SoD-05)' },
  { label: 'QC Analyst', role: 'ANALYST', email: 'analyst@heliosbio.com', pass: 'Analyst!2026', scope: 'SAP Intake, Aliquots, MIC Tests & Pulls' },
  { label: 'Microbiologist', role: 'MICROBIOLOGIST', email: 'micro@heliosbio.com', pass: 'Micro!2026', scope: 'Grade A/B EM, Gloves & APS Media Fill' },
  { label: 'QC Reviewer', role: 'QC_REVIEWER', email: 'reviewer@heliosbio.com', pass: 'Reviewer!2026', scope: '4-Eyes Verify & Stage 1 QC Review' },
  { label: 'QA Manager', role: 'QA_MANAGER', email: 'qa@heliosbio.com', pass: 'QaPass!2026', scope: 'RABS Clear, OOS/CAPA & Non-Sterile Stage 2' },
  { label: 'Qualified Person', role: 'QP_APPROVER', email: 'qp@heliosbio.com', pass: 'QpRelease!2026', scope: 'Annex 16 Sterile Stage 2 Release & UD' },
  { label: 'Compliance Auditor', role: 'VIEWER', email: 'auditor@heliosbio.com', pass: 'Audit!2026', scope: 'Read-Only Inspection & Hash-Chain Verify' },
]

export function LoginView({ onLogin }: { onLogin: (user: User) => void }) {
  const [email, setEmail] = useState('qa@heliosbio.com')
  const [password, setPassword] = useState('QaPass!2026')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  async function submit(e?: React.FormEvent, overrideEmail?: string, overridePass?: string) {
    e?.preventDefault()
    setError('')
    setLoading(true)
    try {
      const data = await apiFetch<{ token: string; user: User }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          email: overrideEmail ?? email,
          password: overridePass ?? password,
        }),
      })
      setToken(data.token)
      onLogin(data.user)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to sign in.')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="login-shell">
      <div className="login-aside">
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <div className="brand-mark" style={{ width: 40, height: 40 }}>
            <FlaskConical size={20} />
          </div>
          <div>
            <strong style={{ fontSize: 16, display: 'block', letterSpacing: '-0.01em' }}>
              Helios BioPharma
            </strong>
            <span style={{ fontSize: 12, color: 'hsl(198, 18%, 68%)' }}>
              PharmaLIMS · Site 01 Quality Control
            </span>
          </div>
        </div>

        <div>
          <h1>GxP-ready laboratory control from intake to CoA release.</h1>
          <p>
            Manage pharmaceutical samples, execute pharmacopeial QC tests, track reagents and
            instrument calibrations, investigate OOS events, run ICH stability studies, and inspect
            tamper-evident audit trails in one unified system.
          </p>

          <div className="login-features">
            <div className="login-feat">
              <strong>Chain of Custody</strong>
              <span>End-to-end sample tracking with location &amp; seal verification</span>
            </div>
            <div className="login-feat">
              <strong>21 CFR Part 11</strong>
              <span>Password re-auth e-signatures &amp; SHA-256 hash-chained logs</span>
            </div>
            <div className="login-feat">
              <strong>OOS / CAPA Engine</strong>
              <span>Auto-flagged spec failures linked to quarantine workflows</span>
            </div>
            <div className="login-feat">
              <strong>ICH Stability</strong>
              <span>Multi-condition pull scheduling with assay trend charts</span>
            </div>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'hsl(198, 18%, 65%)' }}>
          <ShieldCheck size={16} color="hsl(174, 65%, 62%)" />
          ISO/IEC 17025:2017 · cGMP · 21 CFR Part 11 Demonstration Environment
        </div>
      </div>

      <div className="login-panel-wrap">
        <div className="login-card">
          <div>
            <h2>Sign in to PharmaLIMS</h2>
            <p className="cell-sub" style={{ marginTop: 4 }}>
              Authenticate with your laboratory credentials to access controlled records.
            </p>
          </div>

          {error && <div className="alert alert-danger">{error}</div>}

          <form onSubmit={(e) => submit(e)} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div className="form-field">
              <label htmlFor="login-email">Work Email</label>
              <input
                id="login-email"
                type="email"
                className="input"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </div>
            <div className="form-field">
              <label htmlFor="login-password">Password</label>
              <input
                id="login-password"
                type="password"
                className="input"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </div>
            <button type="submit" className="btn btn-primary" disabled={loading} style={{ padding: '10px 14px' }}>
              {loading ? 'Authenticating…' : 'Sign In'}
            </button>
          </form>

          <div className="demo-accounts">
            <span className="demo-accounts-title">Quick Demo Role Access</span>
            <div className="demo-grid">
              {DEMO_ACCOUNTS.map((acc) => (
                <button
                  key={acc.email}
                  type="button"
                  className="demo-btn"
                  onClick={() => {
                    setEmail(acc.email)
                    setPassword(acc.pass)
                    void submit(undefined, acc.email, acc.pass)
                  }}
                >
                  <strong>{acc.label}</strong>
                  <span className="mono">{acc.role}</span>
                  <span style={{ fontSize: 10.5, opacity: 0.78, marginTop: 2 }}>{acc.scope}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
