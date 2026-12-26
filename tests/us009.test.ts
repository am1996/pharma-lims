import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { createTestContext, isoDaysFromNow, ROLE_CREDENTIALS, type TestContext } from './helpers.js'

describe('US-009: ICH Q1A(R2) Stability Pull Windows, Chamber Qualification, OOT Slope & SAP Shelf-Life Linkage', () => {
  let ctx: TestContext
  let createdStudyId: number
  let t3PullId: number
  let t6PullId: number
  let t12PullId: number

  before(async () => {
    ctx = await createTestContext('us009')
  })

  after(async () => {
    await ctx.close()
  })

  it('TC-US009-01: ICH Q1A(R2) pull window computation (±3d vs ±7d) & compliant in-window pull execution', async () => {
    const stab01 = ctx.db.prepare("SELECT id FROM equipment WHERE asset_code = 'STAB-01'").get() as { id: number }
    const sapLot = ctx.db.prepare("SELECT id FROM sap_inspection_lots WHERE inspection_lot_number = '040000182901'").get() as {
      id: number
    }

    const res = await ctx.request<{
      study: {
        id: number
        pulls: Array<{
          id: number
          timepoint_label: string
          timepoint_months: number
          scheduled_date: string
          window_days: number
          window_start_date: string
          window_end_date: string
        }>
      }
    }>('POST', '/api/stability/studies', {
      role: 'QA_MANAGER',
      body: {
        product_name: 'Amoxicillin 500mg Capsules',
        batch_number: 'AMX-2611-A',
        protocol_ref: 'PROT-STB-ICH-01',
        condition: '25°C / 60% RH (Long-Term)',
        study_type: 'Long-Term',
        chamber_equipment_id: stab01.id,
        sap_lot_id: sapLot.id,
        start_date: '2026-01-01',
        duration_months: 12,
        timepoints: [0, 3, 6, 12],
      },
    })

    assert.equal(res.status, 201)
    createdStudyId = res.data.study.id
    const t0 = res.data.study.pulls.find((p) => p.timepoint_label === 'T0')!
    const t3 = res.data.study.pulls.find((p) => p.timepoint_label === 'T3M')!
    const t6 = res.data.study.pulls.find((p) => p.timepoint_label === 'T6M')!
    const t12 = res.data.study.pulls.find((p) => p.timepoint_label === 'T12M')!
    t3PullId = t3.id
    t6PullId = t6.id
    t12PullId = t12.id

    assert.equal(t0.window_days, 3)
    assert.equal(t3.window_days, 3)
    assert.equal(t6.window_days, 7)
    assert.equal(t12.window_days, 7)
    assert.ok(t3.window_start_date && t3.window_end_date)

    // Pull T0 and T3M within ±3d window
    const pullT0 = await ctx.request('POST', `/api/stability/pulls/${t0.id}/pull`, {
      role: 'ANALYST',
      body: { pull_date: t0.scheduled_date },
    })
    assert.equal(pullT0.status, 200)

    const dPlus2 = new Date(`${t3.scheduled_date}T00:00:00.000Z`)
    dPlus2.setUTCDate(dPlus2.getUTCDate() + 2)
    const pullT3 = await ctx.request<{ pull: { status: string; is_out_of_window: number }; sampleCode: string }>(
      'POST',
      `/api/stability/pulls/${t3.id}/pull`,
      {
        role: 'ANALYST',
        body: { pull_date: dPlus2.toISOString().slice(0, 10) },
      }
    )
    assert.equal(pullT3.status, 200)
    assert.equal(pullT3.data.pull.status, 'Pulled')
    assert.equal(pullT3.data.pull.is_out_of_window, 0)
    assert.ok(pullT3.data.sampleCode)
  })

  it('TC-US009-02: Unqualified, uncalibrated, or In-Maintenance stability chamber blocked with 400', async () => {
    // Register a new Stability Chamber WITHOUT any IQ/OQ/PQ qualification log
    const eqRes = await ctx.request<{ equipment: { id: number } }>('POST', '/api/equipment', {
      role: 'ADMIN',
      body: {
        asset_code: 'STAB-BAD',
        name: 'Unmapped Stability Chamber',
        manufacturer: 'TestCo',
        model: 'X1',
        serial_number: 'SN-BAD-1',
        location: 'Annex',
        category: 'Stability Chamber',
        last_calibrated_at: isoDaysFromNow(-10),
        next_calibration_due: isoDaysFromNow(120),
        responsible_owner: 'Admin',
      },
    })
    assert.equal(eqRes.status, 201)

    const blockedStudy = await ctx.request<{ code: string }>('POST', '/api/stability/studies', {
      role: 'QA_MANAGER',
      body: {
        product_name: 'Amoxicillin 500mg Capsules',
        batch_number: 'AMX-BAD-CH',
        protocol_ref: 'PROT-BAD-01',
        condition: '25°C / 60% RH (Long-Term)',
        chamber_equipment_id: eqRes.data.equipment.id,
        start_date: '2026-01-01',
        duration_months: 12,
      },
    })
    assert.equal(blockedStudy.status, 400)
    assert.equal(blockedStudy.data.code, 'STABILITY_BLOCKED_CHAMBER_UNQUALIFIED')
  })

  it('TC-US009-03: Out-of-window pull blocked for Analyst, authorized for QA/QP with e-sign & Major Deviation', async () => {
    const t6 = ctx.db.prepare('SELECT scheduled_date FROM stability_pulls WHERE id = ?').get(t6PullId) as {
      scheduled_date: string
    }
    const lateDate = new Date(`${t6.scheduled_date}T00:00:00.000Z`)
    lateDate.setUTCDate(lateDate.getUTCDate() + 10) // +10 days > ±7d window
    const lateStr = lateDate.toISOString().slice(0, 10)

    // ANALYST blocked with 400
    const analystAttempt = await ctx.request<{ code: string }>('POST', `/api/stability/pulls/${t6PullId}/pull`, {
      role: 'ANALYST',
      body: { pull_date: lateStr },
    })
    assert.equal(analystAttempt.status, 400)
    assert.equal(analystAttempt.data.code, 'STABILITY_PULL_OUT_OF_WINDOW_BLOCKED')

    // QA_MANAGER authorizes OOW pull with e-signature
    const qaAttempt = await ctx.request<{
      pull: { is_out_of_window: number; out_of_window_days: number; deviation_id: number }
      deviation: { record_type: string; severity: string }
      signature: { signature_hash: string }
    }>('POST', `/api/stability/pulls/${t6PullId}/pull`, {
      role: 'QA_MANAGER',
      body: {
        pull_date: lateStr,
        password: ROLE_CREDENTIALS.QA_MANAGER.password,
        reason: 'Chamber door sensor maintenance delayed pull by 3 days; QA risk assessed',
      },
    })
    assert.equal(qaAttempt.status, 200)
    assert.equal(qaAttempt.data.pull.is_out_of_window, 1)
    assert.equal(qaAttempt.data.pull.out_of_window_days, 10)
    assert.equal(qaAttempt.data.deviation.record_type, 'Deviation')
    assert.equal(qaAttempt.data.deviation.severity, 'Major')
    assert.ok(qaAttempt.data.signature.signature_hash)
  })

  it('TC-US009-04: ICH Q1E OLS slope & significant-change drop from T0 auto-escalates Major OOT', async () => {
    const t0 = ctx.db
      .prepare("SELECT id FROM stability_pulls WHERE study_id = ? AND timepoint_label = 'T0'")
      .get(createdStudyId) as { id: number }

    await ctx.request('PATCH', `/api/stability/pulls/${t0.id}/result`, {
      role: 'ANALYST',
      body: { assay_result: 99.8 },
    })
    await ctx.request('PATCH', `/api/stability/pulls/${t3PullId}/result`, {
      role: 'ANALYST',
      body: { assay_result: 98.4 },
    })

    // T6M = 96.4% (within 95-105%, drop = 3.4% >= 3.0% and slope = -0.57%/mo <= -0.45%/mo)
    const t6Res = await ctx.request<{
      pull: { oot_flagged: number; computed_slope_pct_per_month: number; oot_investigation_id: number }
      oot_investigation: { record_type: string; severity: string }
    }>('PATCH', `/api/stability/pulls/${t6PullId}/result`, {
      role: 'ANALYST',
      body: { assay_result: 96.4 },
    })
    assert.equal(t6Res.status, 200)
    assert.equal(t6Res.data.pull.oot_flagged, 1)
    assert.ok(t6Res.data.pull.computed_slope_pct_per_month <= -0.45)
    assert.equal(t6Res.data.oot_investigation.record_type, 'OOT')
    assert.equal(t6Res.data.oot_investigation.severity, 'Major')
  })

  it('TC-US009-06: SAP shelf-life EXTENSION blocked during open OOT; TRUNCATION allowed & queued to SAP', async () => {
    // Attempt EXTENSION while OOT open -> 400
    const badExt = await ctx.request<{ code: string }>(
      'POST',
      `/api/stability/studies/${createdStudyId}/shelf-life-update`,
      {
        role: 'QA_MANAGER',
        body: {
          action_type: 'EXTENSION',
          proposed_expiry_date: '2029-12-01',
          statistical_justification: 'Attempted shelf-life extension during unresolved OOT trend',
          password: ROLE_CREDENTIALS.QA_MANAGER.password,
        },
      }
    )
    assert.equal(badExt.status, 400)
    assert.equal(badExt.data.code, 'STABILITY_SHELF_LIFE_EXT_BLOCKED_OOT')

    // QP_APPROVER approves TRUNCATION -> 201 + updates SAP lot + queues BAPI_BATCH_CHANGE
    const okTrunc = await ctx.request<{
      sap_lot: { shelf_life_expiry_date: string }
      queue_item: { message_type: string; idoc_type: string }
      signature: { signature_hash: string }
    }>('POST', `/api/stability/studies/${createdStudyId}/shelf-life-update`, {
      role: 'QP_APPROVER',
      body: {
        action_type: 'TRUNCATION',
        proposed_expiry_date: '2027-12-01',
        statistical_justification: 'ICH Q1E 95% lower confidence bound intersects 95.0% LC at 18 months',
        password: ROLE_CREDENTIALS.QP_APPROVER.password,
      },
    })
    assert.equal(okTrunc.status, 201)
    assert.equal(okTrunc.data.sap_lot.shelf_life_expiry_date, '2027-12-01')
    assert.equal(okTrunc.data.queue_item.message_type, 'BATCH_SHELF_LIFE_UPDATE')
    assert.ok(okTrunc.data.signature.signature_hash)
  })

  it('TC-US009-05: Stability OOS failure (< 95.0% LC) opens Critical OOS, sets study On Hold & quarantines sample', async () => {
    const t12 = ctx.db.prepare('SELECT scheduled_date FROM stability_pulls WHERE id = ?').get(t12PullId) as {
      scheduled_date: string
    }
    await ctx.request('POST', `/api/stability/pulls/${t12PullId}/pull`, {
      role: 'ANALYST',
      body: { pull_date: t12.scheduled_date },
    })

    const oosRes = await ctx.request<{
      study: { status: string }
      oos_investigation: { record_type: string; severity: string; status: string }
      pull: { sample_id: number }
    }>('PATCH', `/api/stability/pulls/${t12PullId}/result`, {
      role: 'ANALYST',
      body: { assay_result: 93.6 },
    })
    assert.equal(oosRes.status, 200)
    assert.equal(oosRes.data.study.status, 'On Hold')
    assert.equal(oosRes.data.oos_investigation.record_type, 'OOS')
    assert.equal(oosRes.data.oos_investigation.severity, 'Critical')
    assert.equal(oosRes.data.oos_investigation.status, 'Phase I Lab Review')

    const smp = ctx.db.prepare('SELECT status FROM samples WHERE id = ?').get(oosRes.data.pull.sample_id) as {
      status: string
    }
    assert.equal(smp.status, 'Quarantined')
  })

  it('TC-US009-07: Duplicate pull blocked (409) & clean shelf-life EXTENSION succeeds when no OOT/OOS open', async () => {
    // Duplicate pull -> 409
    const dupPull = await ctx.request('POST', `/api/stability/pulls/${t3PullId}/pull`, {
      role: 'ANALYST',
      body: {},
    })
    assert.equal(dupPull.status, 409)

    // Clean study STB-2026-003 (Metformin, zero open OOT/OOS) -> EXTENSION succeeds (201)
    const cleanStudy = ctx.db
      .prepare("SELECT id FROM stability_studies WHERE study_code = 'STB-2026-003'")
      .get() as { id: number }

    const okExt = await ctx.request('POST', `/api/stability/studies/${cleanStudy.id}/shelf-life-update`, {
      role: 'QA_MANAGER',
      body: {
        action_type: 'EXTENSION',
        proposed_expiry_date: '2029-06-30',
        statistical_justification: 'Stable ICH Q1E slope -0.08%/month with zero open OOT/OOS investigations',
        password: ROLE_CREDENTIALS.QA_MANAGER.password,
      },
    })
    assert.equal(okExt.status, 201)
  })

  it('TC-US009-08: RBAC Segregation of Duties & SHA-256 audit chain verification', async () => {
    const cleanStudy = ctx.db
      .prepare("SELECT id FROM stability_studies WHERE study_code = 'STB-2026-003'")
      .get() as { id: number }
    const schedPull = ctx.db
      .prepare("SELECT id, scheduled_date FROM stability_pulls WHERE study_id = ? AND status = 'Scheduled' LIMIT 1")
      .get(cleanStudy.id) as { id: number; scheduled_date: string }

    for (const role of ['PRODUCTION_OPERATOR', 'VIEWER'] as const) {
      const rPull = await ctx.request('POST', `/api/stability/pulls/${schedPull.id}/pull`, {
        role,
        body: { pull_date: schedPull.scheduled_date },
      })
      assert.equal(rPull.status, 403)

      const rRes = await ctx.request('PATCH', `/api/stability/pulls/${schedPull.id}/result`, {
        role,
        body: { assay_result: 99.5 },
      })
      assert.equal(rRes.status, 403)
    }

    // ADMIN and QC_REVIEWER blocked from shelf-life approval & OOW pull waiver
    for (const role of ['ADMIN', 'QC_REVIEWER'] as const) {
      const rSl = await ctx.request('POST', `/api/stability/studies/${cleanStudy.id}/shelf-life-update`, {
        role,
        body: {
          action_type: 'EXTENSION',
          proposed_expiry_date: '2030-01-01',
          statistical_justification: 'Unauthorized shelf-life attempt by non-QA/QP',
          password: ROLE_CREDENTIALS[role].password,
        },
      })
      assert.equal(rSl.status, 403)

      const rOow = await ctx.request('POST', `/api/stability/pulls/${schedPull.id}/pull`, {
        role,
        body: {
          pull_date: '2030-01-01',
          password: ROLE_CREDENTIALS[role].password,
          reason: 'Unauthorized OOW waiver attempt',
        },
      })
      assert.equal(rOow.status, 403)
    }

    await ctx.assertAuditChainValid()
  })
})
