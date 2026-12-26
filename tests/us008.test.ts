import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { createTestContext, isoDaysFromNow, ROLE_CREDENTIALS, type TestContext } from './helpers.js'

describe('US-008: RABS Aseptic Process Simulation (Media Fill / APS) & Smoke Study Qualification', () => {
  let ctx: TestContext
  let failedApsId: number

  before(async () => {
    ctx = await createTestContext('us008')
  })

  after(async () => {
    await ctx.close()
  })

  it('TC-US008-01: Compliant dual-stage Media Fill passes inspection & qualifies RABS for 180 days', async () => {
    const unit = ctx.db.prepare("SELECT id FROM rabs_units WHERE unit_code = 'RABS-LINE-01'").get() as { id: number }
    const tsb = ctx.db.prepare("SELECT id FROM reagents WHERE item_code = 'RGT-0134'").get() as { id: number }

    const createRes = await ctx.request<{ aps_run: { id: number; aps_code: string; result: string } }>(
      'POST',
      '/api/rabs/aps-runs',
      {
        role: 'MICROBIOLOGIST',
        body: {
          rabs_unit_id: unit.id,
          protocol_ref: 'VAL-APS-RABS1-2026-H2',
          smoke_study_ref: 'SMK-RABS1-2026-01',
          media_reagent_id: tsb.id,
          gpt_passed: 1,
          units_filled: 6000,
          units_incubated: 5980,
          inherent_interventions_simulated: 5,
          corrective_interventions_simulated: 3,
          stage1_temp_c: 22.5,
          stage1_days: 7,
          stage2_temp_c: 32.5,
          stage2_days: 7,
          executed_at: '2026-12-01',
        },
      }
    )
    assert.equal(createRes.status, 201)
    assert.equal(createRes.data.aps_run.result, 'In Incubation')

    const inspRes = await ctx.request<{ aps_run: { result: string } }>(
      'POST',
      `/api/rabs/aps-runs/${createRes.data.aps_run.id}/inspection`,
      {
        role: 'MICROBIOLOGIST',
        body: { units_inspected: 5980, positive_units_found: 0 },
      }
    )
    assert.equal(inspRes.status, 200)
    assert.equal(inspRes.data.aps_run.result, 'Pass')

    const appRes = await ctx.request<{
      aps_run: { valid_until: string; approved_by: string }
      signature: { signature_hash: string }
    }>('POST', `/api/rabs/aps-runs/${createRes.data.aps_run.id}/approve`, {
      role: 'QA_MANAGER',
      body: {
        password: ROLE_CREDENTIALS.QA_MANAGER.password,
        reason: 'Zero turbid units verified across 5,980 incubated vials',
      },
    })
    assert.equal(appRes.status, 200)
    assert.equal(appRes.data.aps_run.valid_until, '2027-05-30')
    assert.ok(appRes.data.signature.signature_hash)
  })

  it('TC-US008-02: 1 positive unit fails APS, locks RABS unit & opens Critical Deviation + Critical CAPA', async () => {
    const unit = ctx.db.prepare("SELECT id FROM rabs_units WHERE unit_code = 'RABS-LINE-01'").get() as { id: number }
    const tsb = ctx.db.prepare("SELECT id FROM reagents WHERE item_code = 'RGT-0134'").get() as { id: number }

    const createRes = await ctx.request<{ aps_run: { id: number } }>('POST', '/api/rabs/aps-runs', {
      role: 'MICROBIOLOGIST',
      body: {
        rabs_unit_id: unit.id,
        protocol_ref: 'VAL-APS-FAIL-01',
        smoke_study_ref: 'SMK-RABS1-2026-02',
        media_reagent_id: tsb.id,
        gpt_passed: 1,
        units_filled: 5500,
        units_incubated: 5500,
        inherent_interventions_simulated: 4,
        corrective_interventions_simulated: 2,
        stage1_temp_c: 22.0,
        stage1_days: 7,
        stage2_temp_c: 32.0,
        stage2_days: 7,
      },
    })
    assert.equal(createRes.status, 201)
    failedApsId = createRes.data.aps_run.id

    const inspRes = await ctx.request<{
      aps_run: { result: string; positive_units_found: number }
      unit: { status: string }
      deviation: { record_type: string; severity: string }
      capa: { record_type: string; severity: string }
    }>('POST', `/api/rabs/aps-runs/${failedApsId}/inspection`, {
      role: 'MICROBIOLOGIST',
      body: { units_inspected: 5500, positive_units_found: 1 },
    })

    assert.equal(inspRes.status, 200)
    assert.equal(inspRes.data.aps_run.result, 'Fail')
    assert.equal(inspRes.data.unit.status, 'Locked - Deviation')
    assert.equal(inspRes.data.deviation.record_type, 'Deviation')
    assert.equal(inspRes.data.deviation.severity, 'Critical')
    assert.equal(inspRes.data.capa.record_type, 'CAPA')
    assert.equal(inspRes.data.capa.severity, 'Critical')
  })

  it('TC-US008-04: Approving a failed APS run is hard-stopped with 400 RABS_APS_APPROVE_FAILED_BLOCKED', async () => {
    const badApprove = await ctx.request<{ code: string }>('POST', `/api/rabs/aps-runs/${failedApsId}/approve`, {
      role: 'QA_MANAGER',
      body: {
        password: ROLE_CREDENTIALS.QA_MANAGER.password,
        reason: 'Attempting to approve failed APS',
      },
    })
    assert.equal(badApprove.status, 400)
    assert.equal(badApprove.data.code, 'RABS_APS_APPROVE_FAILED_BLOCKED')
  })

  it('TC-US008-03: Non-compliant incubation parameters, failed GPT, or expired Micro Media rejected with 400', async () => {
    const unit = ctx.db.prepare("SELECT id FROM rabs_units WHERE unit_code = 'RABS-LINE-02'").get() as { id: number }
    const tsb = ctx.db.prepare("SELECT id FROM reagents WHERE item_code = 'RGT-0134'").get() as { id: number }
    const expMedia = ctx.db.prepare("SELECT id FROM reagents WHERE item_code = 'RGT-0145'").get() as { id: number }

    const base = {
      rabs_unit_id: unit.id,
      protocol_ref: 'VAL-APS-BAD',
      smoke_study_ref: 'SMK-RABS2-01',
      media_reagent_id: tsb.id,
      gpt_passed: 1,
      units_filled: 5000,
      units_incubated: 5000,
      inherent_interventions_simulated: 3,
      corrective_interventions_simulated: 2,
      stage1_temp_c: 22.5,
      stage1_days: 7,
      stage2_temp_c: 32.5,
      stage2_days: 7,
    }

    const badCases = [
      { ...base, stage1_temp_c: 28.0 },
      { ...base, stage2_days: 5 },
      { ...base, gpt_passed: 0 },
      { ...base, media_reagent_id: expMedia.id },
    ]

    for (const payload of badCases) {
      const r = await ctx.request('POST', '/api/rabs/aps-runs', { role: 'MICROBIOLOGIST', body: payload })
      assert.equal(r.status, 400)
    }
  })

  it('TC-US008-05: Expired semi-annual APS qualification blocks RABS Line Clearance (US-002 cross-gate)', async () => {
    const unit = ctx.db.prepare("SELECT id FROM rabs_units WHERE unit_code = 'RABS-LINE-02'").get() as { id: number }
    // Expire all approved APS runs for RABS-LINE-02
    ctx.db
      .prepare('UPDATE rabs_aps_runs SET valid_until = ? WHERE rabs_unit_id = ?')
      .run(isoDaysFromNow(-10), unit.id)

    const now = new Date()
    const runRes = await ctx.request<{ run: { id: number } }>('POST', '/api/rabs/runs', {
      role: 'PRODUCTION_OPERATOR',
      body: {
        rabs_unit_id: unit.id,
        product_name: 'Bevacizumab 25mg/mL Sterile Injection',
        batch_number: 'STR-APS-EXP',
        process_order: '10008801',
        sanitization_method: 'VHP Biodecontamination',
        sanitization_cycle_ref: 'VHP-EXP-TEST',
        sanitization_completed_at: now.toISOString(),
        sanitization_expiry_at: new Date(now.getTime() + 12 * 3600 * 1000).toISOString(),
        airflow_velocity_ms: 0.45,
        differential_pressure_pa: 18.0,
        door_interlock_verified: 1,
      },
    })
    assert.equal(runRes.status, 201)

    const clearRes = await ctx.request<{ code: string }>('POST', `/api/rabs/runs/${runRes.data.run.id}/clear`, {
      role: 'QA_MANAGER',
      body: { password: ROLE_CREDENTIALS.QA_MANAGER.password, reason: 'Attempt clearance with expired APS' },
    })
    assert.equal(clearRes.status, 400)
    assert.equal(clearRes.data.code, 'RABS_CLEARANCE_BLOCKED_APS_EXPIRED')
  })

  it('TC-US008-06: RBAC denial (SoD-08 Micro cannot approve APS; SoD-06 Admin blocked) & audit chain verify', async () => {
    const unit = ctx.db.prepare("SELECT id FROM rabs_units WHERE unit_code = 'RABS-LINE-02'").get() as { id: number }
    const tsb = ctx.db.prepare("SELECT id FROM reagents WHERE item_code = 'RGT-0134'").get() as { id: number }
    const aps = ctx.db.prepare('SELECT id FROM rabs_aps_runs ORDER BY id DESC LIMIT 1').get() as { id: number }

    for (const role of ['MICROBIOLOGIST', 'ADMIN', 'ANALYST', 'PRODUCTION_OPERATOR', 'VIEWER'] as const) {
      const rApp = await ctx.request('POST', `/api/rabs/aps-runs/${aps.id}/approve`, {
        role,
        body: { password: ROLE_CREDENTIALS[role].password, reason: 'Unauthorized APS approval' },
      })
      assert.equal(rApp.status, 403, `Expected 403 for ${role} on APS approve`)
    }

    for (const role of ['ANALYST', 'PRODUCTION_OPERATOR', 'ADMIN', 'VIEWER'] as const) {
      const rReg = await ctx.request('POST', '/api/rabs/aps-runs', {
        role,
        body: {
          rabs_unit_id: unit.id,
          protocol_ref: 'VAL-DENY',
          smoke_study_ref: 'SMK-DENY',
          media_reagent_id: tsb.id,
          gpt_passed: 1,
          units_filled: 5000,
          units_incubated: 5000,
          inherent_interventions_simulated: 2,
          corrective_interventions_simulated: 1,
          stage1_temp_c: 22,
          stage1_days: 7,
          stage2_temp_c: 32,
          stage2_days: 7,
        },
      })
      assert.equal(rReg.status, 403)
    }

    await ctx.assertAuditChainValid()
  })
})
