import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { createTestContext, isoDaysFromNow, ROLE_CREDENTIALS, type TestContext } from './helpers.js'

describe('US-003: RABS Glove & Sleeve Integrity Testing & Lot Impact Assessment', () => {
  let ctx: TestContext

  before(async () => {
    ctx = await createTestContext('us003')
  })

  after(async () => {
    await ctx.close()
  })

  it('TC-US003-01: Pre-Use pressure decay leak test passes with calibrated Operational tester', async () => {
    const glove = ctx.db.prepare("SELECT id FROM rabs_gloves WHERE port_code = 'GLV-L1-P01'").get() as { id: number }
    const tester = ctx.db.prepare("SELECT id FROM equipment WHERE asset_code = 'GLT-01'").get() as { id: number }

    const res = await ctx.request<{ leak_test: { overall_result: string }; glove: { last_test_result: string } }>(
      'POST',
      `/api/rabs/gloves/${glove.id}/leak-tests`,
      {
        role: 'PRODUCTION_OPERATOR',
        body: {
          test_phase: 'Pre-Use',
          tester_equipment_id: tester.id,
          test_pressure_pa: 1000,
          pressure_decay_pa: 18.4,
          max_allowed_decay_pa: 50.0,
          visual_inspection: 'Pass',
        },
      }
    )

    assert.equal(res.status, 201)
    assert.equal(res.data.leak_test.overall_result, 'Pass')
    assert.equal(res.data.glove.last_test_result, 'Pass')
  })

  it('TC-US003-02: Pressure decay > limit OR visual tear deterministically forces Fail (client override ignored)', async () => {
    const g2 = ctx.db.prepare("SELECT id FROM rabs_gloves WHERE port_code = 'GLV-L1-P02'").get() as { id: number }
    const g3 = ctx.db.prepare("SELECT id FROM rabs_gloves WHERE port_code = 'GLV-L1-P03'").get() as { id: number }
    const tester = ctx.db.prepare("SELECT id FROM equipment WHERE asset_code = 'GLT-01'").get() as { id: number }

    // 1. Decay exceeds 50.0 Pa (even if client tries to pass overall_result: 'Pass')
    const rDecay = await ctx.request<{ leak_test: { overall_result: string }; glove: { status: string } }>(
      'POST',
      `/api/rabs/gloves/${g2.id}/leak-tests`,
      {
        role: 'MICROBIOLOGIST',
        body: {
          test_phase: 'Pre-Use',
          tester_equipment_id: tester.id,
          pressure_decay_pa: 50.1,
          max_allowed_decay_pa: 50.0,
          visual_inspection: 'Pass',
          overall_result: 'Pass',
        },
      }
    )
    assert.equal(rDecay.status, 201)
    assert.equal(rDecay.data.leak_test.overall_result, 'Fail')
    assert.equal(rDecay.data.glove.status, 'Failed - Quarantined')

    // 2. Visual tear with passing decay -> forced Fail
    const rVisual = await ctx.request<{ leak_test: { overall_result: string }; glove: { status: string } }>(
      'POST',
      `/api/rabs/gloves/${g3.id}/leak-tests`,
      {
        role: 'MICROBIOLOGIST',
        body: {
          test_phase: 'Pre-Use',
          tester_equipment_id: tester.id,
          pressure_decay_pa: 12.0,
          max_allowed_decay_pa: 50.0,
          visual_inspection: 'Tear / Pinhole',
          overall_result: 'Pass',
        },
      }
    )
    assert.equal(rVisual.status, 201)
    assert.equal(rVisual.data.leak_test.overall_result, 'Fail')
    assert.equal(rVisual.data.glove.status, 'Failed - Quarantined')
  })

  it('TC-US003-03: Post-Use glove leak failure locks RABS unit, opens Critical Deviation & quarantines batch samples', async () => {
    const glove = ctx.db.prepare("SELECT id FROM rabs_gloves WHERE port_code = 'GLV-L1-P01'").get() as { id: number }
    const run = ctx.db.prepare("SELECT id, batch_number FROM rabs_batch_runs WHERE run_code = 'RRUN-2026-001'").get() as {
      id: number
      batch_number: string
    }
    const tester = ctx.db.prepare("SELECT id FROM equipment WHERE asset_code = 'GLT-01'").get() as { id: number }

    const res = await ctx.request<{
      glove: { status: string }
      unit: { status: string }
      deviation: { record_type: string; severity: string }
    }>('POST', `/api/rabs/gloves/${glove.id}/leak-tests`, {
      role: 'MICROBIOLOGIST',
      body: {
        run_id: run.id,
        test_phase: 'Post-Use',
        tester_equipment_id: tester.id,
        pressure_decay_pa: 84.0,
        max_allowed_decay_pa: 50.0,
        visual_inspection: 'Pass',
      },
    })

    assert.equal(res.status, 201)
    assert.equal(res.data.glove.status, 'Failed - Quarantined')
    assert.equal(res.data.unit.status, 'Locked - Deviation')
    assert.equal(res.data.deviation.record_type, 'Deviation')
    assert.equal(res.data.deviation.severity, 'Critical')

    const batchSample = ctx.db
      .prepare('SELECT status FROM samples WHERE batch_number = ?')
      .get(run.batch_number) as { status: string }
    assert.equal(batchSample.status, 'Quarantined')
  })

  it('TC-US003-04: Out-of-calibration leak tester (GLT-02) blocked with 400', async () => {
    const glove = ctx.db.prepare("SELECT id FROM rabs_gloves WHERE port_code = 'GLV-L2-P01'").get() as { id: number }
    const badTester = ctx.db.prepare("SELECT id FROM equipment WHERE asset_code = 'GLT-02'").get() as { id: number }

    const res = await ctx.request<{ code: string }>('POST', `/api/rabs/gloves/${glove.id}/leak-tests`, {
      role: 'PRODUCTION_OPERATOR',
      body: {
        test_phase: 'Pre-Use',
        tester_equipment_id: badTester.id,
        pressure_decay_pa: 10.0,
        visual_inspection: 'Pass',
      },
    })

    assert.equal(res.status, 400)
    assert.equal(res.data.code, 'RABS_GLOVE_TEST_BLOCKED_EQUIPMENT')
  })

  it('TC-US003-05: Glove at max cycles blocked from Pre-Use pass and marked Replacement Required', async () => {
    const glove = ctx.db.prepare("SELECT id FROM rabs_gloves WHERE port_code = 'GLV-L2-P02'").get() as { id: number }
    const tester = ctx.db.prepare("SELECT id FROM equipment WHERE asset_code = 'GLT-01'").get() as { id: number }
    ctx.db.prepare('UPDATE rabs_gloves SET cycles_used = max_cycles WHERE id = ?').run(glove.id)

    const res = await ctx.request<{ code: string }>('POST', `/api/rabs/gloves/${glove.id}/leak-tests`, {
      role: 'PRODUCTION_OPERATOR',
      body: {
        test_phase: 'Pre-Use',
        tester_equipment_id: tester.id,
        pressure_decay_pa: 10.0,
        visual_inspection: 'Pass',
      },
    })

    assert.equal(res.status, 400)
    assert.equal(res.data.code, 'RABS_GLOVE_CYCLE_LIMIT_EXCEEDED')

    const updated = ctx.db.prepare('SELECT status FROM rabs_gloves WHERE id = ?').get(glove.id) as { status: string }
    assert.equal(updated.status, 'Replacement Required')
  })

  it('TC-US003-06: Glove replacement retires old glove and mounts new Active glove at same port', async () => {
    const failedGlove = ctx.db.prepare("SELECT id, port_code FROM rabs_gloves WHERE port_code = 'GLV-L1-P02'").get() as {
      id: number
      port_code: string
    }

    const res = await ctx.request<{
      retired_glove: { status: string }
      new_glove: { port_code: string; status: string; cycles_used: number; last_test_result: string | null }
    }>('POST', `/api/rabs/gloves/${failedGlove.id}/replace`, {
      role: 'PRODUCTION_OPERATOR',
      body: {
        glove_serial: 'SN-GLV-L1-NEW-002',
        lot_number: 'GLV-LOT-26Z',
        expiry_date: isoDaysFromNow(180),
        reason: 'Replacing failed glove after pressure decay excursion',
      },
    })

    assert.equal(res.status, 201)
    assert.equal(res.data.retired_glove.status, 'Retired')
    assert.equal(res.data.new_glove.port_code, failedGlove.port_code)
    assert.equal(res.data.new_glove.status, 'Active')
    assert.equal(res.data.new_glove.cycles_used, 0)
    assert.equal(res.data.new_glove.last_test_result, null)
  })

  it('TC-US003-07: RBAC enforcement (VIEWER/ANALYST blocked on leak tests/replace; ADMIN blocked on RABS unlock) & audit verify', async () => {
    const glove = ctx.db.prepare("SELECT id FROM rabs_gloves WHERE port_code = 'GLV-L2-P01'").get() as { id: number }
    const tester = ctx.db.prepare("SELECT id FROM equipment WHERE asset_code = 'GLT-01'").get() as { id: number }
    const lockedUnit = ctx.db.prepare("SELECT id FROM rabs_units WHERE unit_code = 'RABS-LINE-01'").get() as { id: number }

    for (const role of ['VIEWER', 'ANALYST'] as const) {
      const rTest = await ctx.request('POST', `/api/rabs/gloves/${glove.id}/leak-tests`, {
        role,
        body: { test_phase: 'Pre-Use', tester_equipment_id: tester.id, pressure_decay_pa: 10 },
      })
      assert.equal(rTest.status, 403)

      const rRep = await ctx.request('POST', `/api/rabs/gloves/${glove.id}/replace`, {
        role,
        body: { glove_serial: `SN-DENY-${role}`, lot_number: 'L1', expiry_date: isoDaysFromNow(90), reason: 'Denied' },
      })
      assert.equal(rRep.status, 403)
    }

    // ADMIN blocked from unlocking Locked - Deviation RABS unit (SoD-06)
    const adminUnlock = await ctx.request('PATCH', `/api/rabs/units/${lockedUnit.id}/status`, {
      role: 'ADMIN',
      body: {
        status: 'Qualified',
        password: ROLE_CREDENTIALS.ADMIN.password,
        reason: 'Admin unlock attempt',
      },
    })
    assert.equal(adminUnlock.status, 403)

    await ctx.assertAuditChainValid()
  })
})
