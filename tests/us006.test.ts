import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { createTestContext, isoDaysFromNow, type TestContext } from './helpers.js'

describe('US-006: QC MIC Result Execution with Calculated MICs & Instrument/Reagent Hard-Stops', () => {
  let ctx: TestContext

  before(async () => {
    ctx = await createTestContext('us006')
  })

  after(async () => {
    await ctx.close()
  })

  it('TC-US006-01: Valid instrument & reagent linkage deducts inventory and submits passing result', async () => {
    const sample = ctx.db.prepare("SELECT id FROM samples WHERE sample_code = 'SMP-2026-0144'").get() as { id: number }
    const test = ctx.db
      .prepare("SELECT id FROM sample_tests WHERE sample_id = ? AND test_name LIKE '%Assay%' LIMIT 1")
      .get(sample.id) as { id: number }
    const hplc = ctx.db.prepare("SELECT id FROM equipment WHERE asset_code = 'HPLC-01'").get() as { id: number }
    const refStd = ctx.db.prepare("SELECT id, quantity FROM reagents WHERE item_code = 'REF-0018'").get() as {
      id: number
      quantity: number
    }

    const res = await ctx.request<{
      test: { pass_fail: string; status: string; result_numeric: number }
      reagents_used: Array<{ item_code: string; quantity_used: number }>
    }>('PATCH', `/api/tests/${test.id}/result`, {
      role: 'ANALYST',
      body: {
        result_numeric: 99.2,
        instrument_id: hplc.id,
        reagents_used: [{ reagent_id: refStd.id, quantity_used: 20 }],
      },
    })

    assert.equal(res.status, 200)
    assert.equal(res.data.test.pass_fail, 'Pass')
    assert.equal(res.data.test.status, 'Submitted')
    assert.equal(res.data.reagents_used.length, 1)

    const updatedRgt = ctx.db.prepare('SELECT quantity FROM reagents WHERE id = ?').get(refStd.id) as {
      quantity: number
    }
    assert.equal(updatedRgt.quantity, refStd.quantity - 20)
  })

  it('TC-US006-02: Overdue calibration (PH-03) and In-Maintenance (DIS-01) instruments blocked with 400', async () => {
    const sample = ctx.db.prepare("SELECT id FROM samples WHERE sample_code = 'SMP-2026-0144'").get() as { id: number }
    const test = ctx.db
      .prepare("SELECT id FROM sample_tests WHERE sample_id = ? AND status = 'Assigned' LIMIT 1")
      .get(sample.id) as { id: number }
    const ph03 = ctx.db.prepare("SELECT id FROM equipment WHERE asset_code = 'PH-03'").get() as { id: number }
    const dis01 = ctx.db.prepare("SELECT id FROM equipment WHERE asset_code = 'DIS-01'").get() as { id: number }

    const rCal = await ctx.request<{ code: string }>('PATCH', `/api/tests/${test.id}/result`, {
      role: 'ANALYST',
      body: { result_numeric: 8.5, instrument_id: ph03.id },
    })
    assert.equal(rCal.status, 400)
    assert.equal(rCal.data.code, 'TEST_BLOCKED_CALIBRATION_OVERDUE')

    const rMaint = await ctx.request<{ code: string }>('PATCH', `/api/tests/${test.id}/result`, {
      role: 'ANALYST',
      body: { result_numeric: 8.5, instrument_id: dis01.id },
    })
    assert.equal(rMaint.status, 400)
    assert.equal(rMaint.data.code, 'TEST_BLOCKED_MAINTENANCE_DUE')
  })

  it('TC-US006-03: Expired reagent (RGT-0141) blocked with 400 and zero ledger deduction', async () => {
    const sample = ctx.db.prepare("SELECT id FROM samples WHERE sample_code = 'SMP-2026-0144'").get() as { id: number }
    const test = ctx.db
      .prepare("SELECT id FROM sample_tests WHERE sample_id = ? AND status = 'Assigned' LIMIT 1")
      .get(sample.id) as { id: number }
    const bal04 = ctx.db.prepare("SELECT id FROM equipment WHERE asset_code = 'BAL-04'").get() as { id: number }
    const expRgt = ctx.db.prepare("SELECT id, quantity FROM reagents WHERE item_code = 'RGT-0141'").get() as {
      id: number
      quantity: number
    }

    const res = await ctx.request<{ code: string }>('PATCH', `/api/tests/${test.id}/result`, {
      role: 'ANALYST',
      body: {
        result_numeric: 7.4,
        instrument_id: bal04.id,
        reagents_used: [{ reagent_id: expRgt.id, quantity_used: 0.5 }],
      },
    })
    assert.equal(res.status, 400)
    assert.equal(res.data.code, 'TEST_BLOCKED_REAGENT_INVALID')

    const afterRgt = ctx.db.prepare('SELECT quantity FROM reagents WHERE id = ?').get(expRgt.id) as {
      quantity: number
    }
    assert.equal(afterRgt.quantity, expRgt.quantity)
  })

  it('TC-US006-04: Calculated / Dependent MIC auto-computes anhydrous potency & blocks manual override', async () => {
    const sRes = await ctx.request<{ sample: { id: number } }>('POST', '/api/samples', {
      role: 'ANALYST',
      body: {
        product_name: 'Atorvastatin Calcium API',
        batch_number: 'ATV-CALC-01',
        sample_type: 'Raw Material',
        quantity_received: 50,
        unit: 'g',
        supplier_or_line: 'Nordic Synthesis',
        storage_condition: '2–8°C',
        storage_location: 'Lab B',
        due_date: isoDaysFromNow(10),
        assign_product_specs: true,
      },
    })
    assert.equal(sRes.status, 201)

    const tests = ctx.db
      .prepare('SELECT id, sap_mic_code FROM sample_tests WHERE sample_id = ?')
      .all(sRes.data.sample.id) as Array<{ id: number; sap_mic_code: string | null }>

    const assayAsIs = tests.find((t) => t.sap_mic_code === 'ASSAY_AS_IS')!
    const waterPct = tests.find((t) => t.sap_mic_code === 'WATER_PCT')!
    const assayAnh = tests.find((t) => t.sap_mic_code === 'ASSAY_ANH')!
    assert.ok(assayAsIs && waterPct && assayAnh)

    // 1. Direct manual override on ASSAY_ANH -> 400
    const manualBlock = await ctx.request<{ code: string }>('PATCH', `/api/tests/${assayAnh.id}/result`, {
      role: 'ANALYST',
      body: { result_numeric: 100.0 },
    })
    assert.equal(manualBlock.status, 400)
    assert.equal(manualBlock.data.code, 'TEST_BLOCKED_MANUAL_CALC_OVERRIDE')

    // 2. Submit ASSAY_AS_IS = 90.0 and WATER_PCT = 10.0 -> ASSAY_ANH auto-computes 100.0 (Pass)
    const r1 = await ctx.request('PATCH', `/api/tests/${assayAsIs.id}/result`, {
      role: 'ANALYST',
      body: { result_numeric: 90.0 },
    })
    assert.equal(r1.status, 200)

    const r2 = await ctx.request<{ calculated_mics: Array<{ sap_mic_code: string; result_numeric: number; pass_fail: string }> }>(
      'PATCH',
      `/api/tests/${waterPct.id}/result`,
      {
        role: 'ANALYST',
        body: { result_numeric: 10.0 },
      }
    )
    assert.equal(r2.status, 200)
    const calc = r2.data.calculated_mics.find((m) => m.sap_mic_code === 'ASSAY_ANH')
    assert.ok(calc)
    assert.equal(calc.result_numeric, 100.0)
    assert.equal(calc.pass_fail, 'Pass')
  })

  it('TC-US006-05: 4-eyes peer verification (SoD-01 self-verify blocked) & strict RBAC boundaries', async () => {
    const sample = ctx.db.prepare("SELECT id FROM samples WHERE sample_code = 'SMP-2026-0144'").get() as { id: number }
    const submittedTest = ctx.db
      .prepare("SELECT id FROM sample_tests WHERE sample_id = ? AND status = 'Submitted' LIMIT 1")
      .get(sample.id) as { id: number }

    // Unauthorized roles attempting result entry or verification -> 403
    for (const role of ['PRODUCTION_OPERATOR', 'QP_APPROVER', 'ADMIN', 'VIEWER'] as const) {
      const rRes = await ctx.request('PATCH', `/api/tests/${submittedTest.id}/result`, {
        role,
        body: { result_numeric: 99.0, reason: 'Unauthorized edit' },
      })
      assert.equal(rRes.status, 403)

      const rVer = await ctx.request('POST', `/api/tests/${submittedTest.id}/verify`, { role })
      assert.equal(rVer.status, 403)
    }

    // ANALYST & MICROBIOLOGIST blocked from peer verification -> 403
    for (const role of ['ANALYST', 'MICROBIOLOGIST'] as const) {
      const rVer = await ctx.request('POST', `/api/tests/${submittedTest.id}/verify`, { role })
      assert.equal(rVer.status, 403)
    }

    // Exercise SoD-01: create a test authored by QC_REVIEWER's user ID -> QC_REVIEWER self-verify returns 403
    const reviewer = ctx.db.prepare("SELECT id FROM users WHERE role = 'QC_REVIEWER'").get() as { id: number }
    const selfTestIns = ctx.db
      .prepare(`
        INSERT INTO sample_tests (
          sample_id, test_name, method_code, category, parameter_type,
          min_limit, max_limit, unit, result_numeric, pass_fail, status, analyst_id, analyst_name
        ) VALUES (?, 'SoD Self-Verify Probe', 'SOP-SOD', 'Physical', 'Numeric', 0, 10, 'u', 5.0, 'Pass', 'Submitted', ?, 'Dr. Priya Nair')
      `)
      .run(sample.id, reviewer.id)

    const selfVer = await ctx.request<{ code: string }>(
      'POST',
      `/api/tests/${Number(selfTestIns.lastInsertRowid)}/verify`,
      { role: 'QC_REVIEWER' }
    )
    assert.equal(selfVer.status, 403)
    assert.equal(selfVer.data.code, 'TEST_SOD_SELF_VERIFY_BLOCKED')

    // Independent verification by QC_REVIEWER on ANALYST's test succeeds (200)
    const okVer = await ctx.request<{ test: { status: string } }>(
      'POST',
      `/api/tests/${submittedTest.id}/verify`,
      { role: 'QC_REVIEWER' }
    )
    assert.equal(okVer.status, 200)
    assert.equal(okVer.data.test.status, 'Verified')
  })

  it('TC-US006-06: Mandatory reason-for-change on result edit & audit hash-chain verification', async () => {
    const sample = ctx.db.prepare("SELECT id FROM samples WHERE sample_code = 'SMP-2026-0144'").get() as { id: number }
    const test = ctx.db
      .prepare("SELECT id FROM sample_tests WHERE sample_id = ? AND status = 'Assigned' LIMIT 1")
      .get(sample.id) as { id: number }
    const bal04 = ctx.db.prepare("SELECT id FROM equipment WHERE asset_code = 'BAL-04'").get() as { id: number }

    // Initial entry
    const first = await ctx.request('PATCH', `/api/tests/${test.id}/result`, {
      role: 'ANALYST',
      body: { result_numeric: 9.2, instrument_id: bal04.id },
    })
    assert.equal(first.status, 200)

    // Edit without reason -> 400
    const noReason = await ctx.request('PATCH', `/api/tests/${test.id}/result`, {
      role: 'ANALYST',
      body: { result_numeric: 9.5, instrument_id: bal04.id },
    })
    assert.equal(noReason.status, 400)

    // Edit WITH reason -> 200 + before/after audit
    const withReason = await ctx.request<{ test: { result_numeric: number } }>(
      'PATCH',
      `/api/tests/${test.id}/result`,
      {
        role: 'ANALYST',
        body: {
          result_numeric: 9.5,
          instrument_id: bal04.id,
          reason: 'Corrected dilution factor per SOP-QC-012',
        },
      }
    )
    assert.equal(withReason.status, 200)
    assert.equal(withReason.data.test.result_numeric, 9.5)

    const audit = ctx.db
      .prepare("SELECT before_json, after_json, reason FROM audit_logs WHERE entity_type = 'SampleTest' AND entity_id = ? ORDER BY id DESC LIMIT 1")
      .get(String(test.id)) as { before_json: string; after_json: string; reason: string }
    assert.ok(audit.before_json.includes('9.2'))
    assert.ok(audit.after_json.includes('9.5'))
    assert.equal(audit.reason, 'Corrected dilution factor per SOP-QC-012')

    await ctx.assertAuditChainValid()
  })
})
