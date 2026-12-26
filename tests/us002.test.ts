import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { createTestContext, isoDaysFromNow, ROLE_CREDENTIALS, type TestContext } from './helpers.js'

describe('US-002: RABS Pre-Batch Line Clearance, Sanitization/VHP Cycle, Door Interlock & Interventions', () => {
  let ctx: TestContext

  before(async () => {
    ctx = await createTestContext('us002')
  })

  after(async () => {
    await ctx.close()
  })

  function validRunPayload(rabsUnitId: number, overrides: Record<string, unknown> = {}) {
    const now = new Date()
    const future = new Date(now.getTime() + 12 * 3600 * 1000)
    return {
      rabs_unit_id: rabsUnitId,
      product_name: 'Bevacizumab 25mg/mL Sterile Injection',
      batch_number: 'STR-2612-01',
      process_order: '10005101',
      sanitization_method: 'VHP Biodecontamination',
      sanitization_cycle_ref: 'VHP-2026-101',
      sanitization_completed_at: now.toISOString(),
      sanitization_expiry_at: future.toISOString(),
      airflow_velocity_ms: 0.45,
      differential_pressure_pa: 18.5,
      door_interlock_verified: 1,
      ...overrides,
    }
  }

  it('TC-US002-01: RABS batch run setup, independent QA/QP e-sign clearance & filling start', async () => {
    const unit = ctx.db.prepare("SELECT id FROM rabs_units WHERE unit_code = 'RABS-LINE-01'").get() as { id: number }

    const createRes = await ctx.request<{ run: { id: number; line_clearance_status: string } }>(
      'POST',
      '/api/rabs/runs',
      { role: 'PRODUCTION_OPERATOR', body: validRunPayload(unit.id) }
    )
    assert.equal(createRes.status, 201)
    assert.equal(createRes.data.run.line_clearance_status, 'Pending QA')

    // Starting before clearance blocked (400)
    const earlyStart = await ctx.request('POST', `/api/rabs/runs/${createRes.data.run.id}/start`, {
      role: 'PRODUCTION_OPERATOR',
    })
    assert.equal(earlyStart.status, 400)

    const clearRes = await ctx.request<{ run: { line_clearance_status: string }; signature: { signature_hash: string } }>(
      'POST',
      `/api/rabs/runs/${createRes.data.run.id}/clear`,
      {
        role: 'QA_MANAGER',
        body: {
          password: ROLE_CREDENTIALS.QA_MANAGER.password,
          reason: 'All Annex 1 pre-batch checks verified',
        },
      }
    )
    assert.equal(clearRes.status, 200)
    assert.equal(clearRes.data.run.line_clearance_status, 'Cleared')
    assert.ok(clearRes.data.signature.signature_hash)

    const startRes = await ctx.request<{ run: { line_clearance_status: string } }>(
      'POST',
      `/api/rabs/runs/${createRes.data.run.id}/start`,
      { role: 'PRODUCTION_OPERATOR' }
    )
    assert.equal(startRes.status, 200)
    assert.equal(startRes.data.run.line_clearance_status, 'In Filling')
  })

  it('TC-US002-02: Expired VHP hold time, out-of-spec airflow, low ΔP, or unverified door interlock blocks clearance', async () => {
    const unit = ctx.db.prepare("SELECT id FROM rabs_units WHERE unit_code = 'RABS-LINE-01'").get() as { id: number }
    const pastIso = new Date(Date.now() - 3600 * 1000).toISOString()

    const badCases = [
      validRunPayload(unit.id, { batch_number: 'STR-BAD-VHP', sanitization_expiry_at: pastIso }),
      validRunPayload(unit.id, { batch_number: 'STR-BAD-AF', airflow_velocity_ms: 0.31 }),
      validRunPayload(unit.id, { batch_number: 'STR-BAD-DP', differential_pressure_pa: 11.0 }),
      validRunPayload(unit.id, { batch_number: 'STR-BAD-IL', door_interlock_verified: 0 }),
    ]

    for (const payload of badCases) {
      const rCreate = await ctx.request<{ run: { id: number } }>('POST', '/api/rabs/runs', {
        role: 'PRODUCTION_OPERATOR',
        body: payload,
      })
      assert.equal(rCreate.status, 201)

      const rClear = await ctx.request('POST', `/api/rabs/runs/${rCreate.data.run.id}/clear`, {
        role: 'QA_MANAGER',
        body: { password: ROLE_CREDENTIALS.QA_MANAGER.password, reason: 'Attempt clearance on bad spec' },
      })
      assert.equal(rClear.status, 400)
    }
  })

  it('TC-US002-03: Overdue HEPA filter integrity test blocks clearance', async () => {
    const unit = ctx.db.prepare("SELECT id FROM rabs_units WHERE unit_code = 'RABS-LINE-02'").get() as { id: number }
    ctx.db
      .prepare('UPDATE rabs_units SET next_hepa_integrity_due = ? WHERE id = ?')
      .run(isoDaysFromNow(-1), unit.id)

    const rCreate = await ctx.request<{ run: { id: number } }>('POST', '/api/rabs/runs', {
      role: 'PRODUCTION_OPERATOR',
      body: validRunPayload(unit.id, { batch_number: 'STR-HEPA-01' }),
    })
    assert.equal(rCreate.status, 201)

    const rClear = await ctx.request<{ code: string }>('POST', `/api/rabs/runs/${rCreate.data.run.id}/clear`, {
      role: 'QA_MANAGER',
      body: { password: ROLE_CREDENTIALS.QA_MANAGER.password, reason: 'Attempt clearance with overdue HEPA' },
    })
    assert.equal(rClear.status, 400)
    assert.equal(rClear.data.code, 'RABS_CLEARANCE_BLOCKED_HEPA_OVERDUE')

    // Restore HEPA date
    ctx.db
      .prepare('UPDATE rabs_units SET next_hepa_integrity_due = ? WHERE id = ?')
      .run(isoDaysFromNow(120), unit.id)
  })

  it('TC-US002-05: 4th Corrective intervention auto-escalates to Major Deviation while preserving all 4 events', async () => {
    const activeRun = ctx.db
      .prepare("SELECT id FROM rabs_batch_runs WHERE batch_number = 'STR-2612-01' AND line_clearance_status = 'In Filling'")
      .get() as { id: number }

    for (let i = 1; i <= 3; i++) {
      const res = await ctx.request<{ deviation: unknown }>('POST', `/api/rabs/runs/${activeRun.id}/interventions`, {
        role: 'PRODUCTION_OPERATOR',
        body: {
          intervention_type: 'Corrective',
          glove_port_code: `GLV-L1-P0${i}`,
          description: `Cleared fallen stopper #${i}`,
          duration_seconds: 20,
          units_cleared_count: 5,
        },
      })
      assert.equal(res.status, 201)
      assert.equal(res.data.deviation, null)
    }

    const fourth = await ctx.request<{ deviation: { record_type: string; severity: string } }>(
      'POST',
      `/api/rabs/runs/${activeRun.id}/interventions`,
      {
        role: 'PRODUCTION_OPERATOR',
        body: {
          intervention_type: 'Corrective',
          glove_port_code: 'GLV-L1-P04',
          description: 'Cleared 4th stopper jam — exceeds APS ceiling',
          duration_seconds: 30,
          units_cleared_count: 8,
        },
      }
    )
    assert.equal(fourth.status, 201)
    assert.equal(fourth.data.deviation.record_type, 'Deviation')
    assert.equal(fourth.data.deviation.severity, 'Major')

    const totalInt = (
      ctx.db.prepare('SELECT COUNT(*) as c FROM rabs_interventions WHERE run_id = ?').get(activeRun.id) as { c: number }
    ).c
    assert.equal(totalInt, 4)
  })

  it('TC-US002-04: Mid-batch unauthorized RABS door breach halts run, locks unit, opens Critical Deviation & quarantines batch samples', async () => {
    // Register a linked sample for batch STR-2612-01
    const sRes = await ctx.request<{ sample: { id: number } }>('POST', '/api/samples', {
      role: 'ANALYST',
      body: {
        product_name: 'Bevacizumab 25mg/mL Sterile Injection',
        batch_number: 'STR-2612-01',
        sample_type: 'In-Process',
        quantity_received: 20,
        unit: 'vials',
        supplier_or_line: 'RABS-LINE-01',
        storage_condition: '2–8°C',
        storage_location: 'Lab C',
        due_date: isoDaysFromNow(7),
        is_sterile: true,
      },
    })
    assert.equal(sRes.status, 201)

    const activeRun = ctx.db
      .prepare("SELECT id FROM rabs_batch_runs WHERE batch_number = 'STR-2612-01' AND line_clearance_status = 'In Filling'")
      .get() as { id: number }

    const breachRes = await ctx.request<{
      run: { line_clearance_status: string }
      unit: { status: string }
      deviation: { severity: string; record_type: string }
    }>('POST', `/api/rabs/runs/${activeRun.id}/interventions`, {
      role: 'PRODUCTION_OPERATOR',
      body: {
        intervention_type: 'Door Breach - Unauthorized',
        description: 'Glass door #2 opened during active vial filling without QA authorization',
        door_opened: true,
        duration_seconds: 15,
      },
    })

    assert.equal(breachRes.status, 201)
    assert.equal(breachRes.data.run.line_clearance_status, 'Halted - Breach')
    assert.equal(breachRes.data.unit.status, 'Locked - Deviation')
    assert.equal(breachRes.data.deviation.record_type, 'Deviation')
    assert.equal(breachRes.data.deviation.severity, 'Critical')

    const smpAfter = ctx.db
      .prepare('SELECT status FROM samples WHERE id = ?')
      .get(sRes.data.sample.id) as { status: string }
    assert.equal(smpAfter.status, 'Quarantined')
  })

  it('TC-US002-06: RBAC & SoD-02 — Self-clearance blocked; unauthorized roles denied on /clear and /runs', async () => {
    const unit = ctx.db.prepare("SELECT id FROM rabs_units WHERE unit_code = 'RABS-LINE-02'").get() as { id: number }
    const rCreate = await ctx.request<{ run: { id: number } }>('POST', '/api/rabs/runs', {
      role: 'PRODUCTION_OPERATOR',
      body: validRunPayload(unit.id, { batch_number: 'STR-SOD-02' }),
    })
    assert.equal(rCreate.status, 201)

    // Non-QA/QP roles denied on /clear
    for (const role of ['PRODUCTION_OPERATOR', 'ADMIN', 'ANALYST', 'MICROBIOLOGIST', 'QC_REVIEWER', 'VIEWER'] as const) {
      const res = await ctx.request('POST', `/api/rabs/runs/${rCreate.data.run.id}/clear`, {
        role,
        body: { password: ROLE_CREDENTIALS[role].password, reason: 'Unauthorized clearance attempt' },
      })
      assert.equal(res.status, 403, `Expected 403 for ${role} on /clear`)
    }

    // QP_APPROVER & VIEWER denied on POST /api/rabs/runs (SoD-07)
    for (const role of ['QP_APPROVER', 'VIEWER'] as const) {
      const res = await ctx.request('POST', '/api/rabs/runs', {
        role,
        body: validRunPayload(unit.id, { batch_number: 'STR-DENY' }),
      })
      assert.equal(res.status, 403)
    }

    // Exercise SoD-02: set created_by_id to QA_MANAGER's user ID -> QA_MANAGER attempting /clear gets 403 RABS_SOD_VIOLATION_BLOCKED
    const qaUser = ctx.db.prepare("SELECT id FROM users WHERE role = 'QA_MANAGER'").get() as { id: number }
    ctx.db.prepare('UPDATE rabs_batch_runs SET created_by_id = ? WHERE id = ?').run(qaUser.id, rCreate.data.run.id)

    const selfClear = await ctx.request<{ code: string }>('POST', `/api/rabs/runs/${rCreate.data.run.id}/clear`, {
      role: 'QA_MANAGER',
      body: { password: ROLE_CREDENTIALS.QA_MANAGER.password, reason: 'Self-clearance SoD test' },
    })
    assert.equal(selfClear.status, 403)
    assert.equal(selfClear.data.code, 'RABS_SOD_VIOLATION_BLOCKED')
  })

  it('TC-US002-07: Wrong e-signature password returns 401 and audit hash chain remains valid', async () => {
    const unit = ctx.db.prepare("SELECT id FROM rabs_units WHERE unit_code = 'RABS-LINE-02'").get() as { id: number }
    const rCreate = await ctx.request<{ run: { id: number } }>('POST', '/api/rabs/runs', {
      role: 'PRODUCTION_OPERATOR',
      body: validRunPayload(unit.id, { batch_number: 'STR-PW-07' }),
    })

    const badPw = await ctx.request('POST', `/api/rabs/runs/${rCreate.data.run.id}/clear`, {
      role: 'QA_MANAGER',
      body: { password: 'IncorrectPassword', reason: 'Bad password check' },
    })
    assert.equal(badPw.status, 401)
    await ctx.assertAuditChainValid()
  })
})
