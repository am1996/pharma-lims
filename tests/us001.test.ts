import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { createTestContext, ROLE_CREDENTIALS, type TestContext } from './helpers.js'

describe('US-001: SAP PP/QM Inspection Lot Auto-Ingestion, Partial GR & Reversal Handling', () => {
  let ctx: TestContext

  before(async () => {
    ctx = await createTestContext('us001')
  })

  after(async () => {
    await ctx.close()
  })

  it('TC-US001-01: Auto-ingest Origin 04 Production GR Lot (QALITY02) with auto-assigned MICs', async () => {
    const res = await ctx.request<{
      idempotent: boolean
      lot: { id: number; inspection_lot_number: string; sap_status: string; accumulated_gr_quantity: number }
      sample: { id: number; sample_code: string; sample_type: string }
      tests: Array<{ id: number; test_name: string }>
    }>('POST', '/api/integrations/sap/inspection-lots', {
      role: 'ANALYST',
      body: {
        inspection_lot_number: '040000182941',
        origin: '04',
        product_name: 'Amoxicillin 500mg Capsules',
        batch_number: 'AMX-2612-LOT1',
        process_order: '10004582',
        movement_type: '101',
        lot_quantity: 250000,
        unit: 'capsules',
        mfg_date: '2026-12-01',
        shelf_life_expiry_date: '2028-12-01',
        dmr_stage: 'NORMAL',
        idoc_number: 'IDOC-QALITY02-0001',
      },
    })

    assert.equal(res.status, 201)
    assert.equal(res.data.idempotent, false)
    assert.equal(res.data.lot.sap_status, 'REL')
    assert.equal(res.data.lot.accumulated_gr_quantity, 250000)
    assert.equal(res.data.sample.sample_type, 'Finished Product')
    assert.ok(res.data.tests.length >= 4, 'Active MICs should be auto-assigned')

    const audit = ctx.db
      .prepare("SELECT action FROM audit_logs WHERE action = 'SAP_LOT_INGESTED' AND entity_id = '040000182941'")
      .get()
    assert.ok(audit)
  })

  it('TC-US001-02: Duplicate QALITY02 IDoc delivery is idempotent and does not duplicate lot or sample', async () => {
    const beforeCount = (ctx.db.prepare('SELECT COUNT(*) as c FROM samples').get() as { c: number }).c
    const res = await ctx.request<{ idempotent: boolean; lot: { inspection_lot_number: string } }>(
      'POST',
      '/api/integrations/sap/inspection-lots',
      {
        role: 'ANALYST',
        body: {
          inspection_lot_number: '040000182941',
          origin: '04',
          product_name: 'Amoxicillin 500mg Capsules',
          batch_number: 'AMX-2612-LOT1',
          process_order: '10004582',
          movement_type: '101',
          lot_quantity: 250000,
          unit: 'capsules',
          mfg_date: '2026-12-01',
          shelf_life_expiry_date: '2028-12-01',
          dmr_stage: 'NORMAL',
          idoc_number: 'IDOC-QALITY02-0001',
        },
      }
    )

    assert.equal(res.status, 200)
    assert.equal(res.data.idempotent, true)
    assert.equal(res.data.lot.inspection_lot_number, '040000182941')
    const afterCount = (ctx.db.prepare('SELECT COUNT(*) as c FROM samples').get() as { c: number }).c
    assert.equal(afterCount, beforeCount)

    const dupAudit = ctx.db
      .prepare("SELECT action FROM audit_logs WHERE action = 'SAP_IDOC_DUPLICATE_IGNORED' AND entity_id = '040000182941'")
      .get()
    assert.ok(dupAudit)
  })

  it('TC-US001-03: Partial GR (101) accumulation succeeds on open lot and returns 409 after UD_POSTED', async () => {
    // Accumulate +50000 on 040000182941 (currently 250000 -> 300000)
    const grRes = await ctx.request<{ lot: { accumulated_gr_quantity: number } }>(
      'POST',
      '/api/integrations/sap/inspection-lots/040000182941/movements',
      {
        role: 'ANALYST',
        body: {
          movement_type: '101',
          quantity: 50000,
          material_document: '5000012346',
        },
      }
    )
    assert.equal(grRes.status, 200)
    assert.equal(grRes.data.lot.accumulated_gr_quantity, 300000)

    const audit = ctx.db
      .prepare("SELECT before_json, after_json FROM audit_logs WHERE action = 'SAP_PARTIAL_GR_ACCUMULATED' ORDER BY id DESC LIMIT 1")
      .get() as { before_json: string; after_json: string }
    assert.ok(audit.before_json.includes('250000'))
    assert.ok(audit.after_json.includes('300000'))

    // Attempt partial GR on seeded UD_POSTED lot 040000182901 -> 409 Conflict
    const postUdRes = await ctx.request<{ code: string }>(
      'POST',
      '/api/integrations/sap/inspection-lots/040000182901/movements',
      {
        role: 'ANALYST',
        body: {
          movement_type: '101',
          quantity: 1000,
          material_document: '5000099999',
        },
      }
    )
    assert.equal(postUdRes.status, 409)
    assert.equal(postUdRes.data.code, 'SAP_GR_AFTER_UD_REJECTED')
  })

  it('TC-US001-04: GR Reversal (102) after test execution quarantines sample, preserves tests & opens Major Deviation', async () => {
    const lot = ctx.db
      .prepare("SELECT id, sample_id FROM sap_inspection_lots WHERE inspection_lot_number = '040000182941'")
      .get() as { id: number; sample_id: number }
    const firstTest = ctx.db
      .prepare("SELECT id FROM sample_tests WHERE sample_id = ? AND parameter_type = 'Numeric' LIMIT 1")
      .get(lot.sample_id) as { id: number }

    // Submit a test result first
    const submitRes = await ctx.request('PATCH', `/api/tests/${firstTest.id}/result`, {
      role: 'ANALYST',
      body: { result_numeric: 99.5 },
    })
    assert.equal(submitRes.status, 200)

    // QA_MANAGER posts full GR reversal 102
    const revRes = await ctx.request<{
      lot: { sap_status: string }
      sample: { status: string }
      deviation: { record_type: string; severity: string }
    }>('POST', '/api/integrations/sap/inspection-lots/040000182941/reversal', {
      role: 'QA_MANAGER',
      body: {
        movement_type: '102',
        quantity: 300000,
        reason: 'Production order posting error reversed in SAP MM',
      },
    })

    assert.equal(revRes.status, 200)
    assert.equal(revRes.data.lot.sap_status, 'REVERSED')
    assert.equal(revRes.data.sample.status, 'Quarantined')
    assert.equal(revRes.data.deviation.record_type, 'Deviation')
    assert.equal(revRes.data.deviation.severity, 'Major')

    // ALCOA+: existing submitted test row MUST still exist intact
    const preserved = ctx.db
      .prepare('SELECT result_numeric, status FROM sample_tests WHERE id = ?')
      .get(firstTest.id) as { result_numeric: number; status: string }
    assert.equal(preserved.result_numeric, 99.5)
    assert.equal(preserved.status, 'Submitted')
  })

  it('TC-US001-05: Missing origin reference, invalid expiry, and sterile skip-lot are blocked with 400', async () => {
    // 1. Origin 01 without purchase_order
    const r1 = await ctx.request('POST', '/api/integrations/sap/inspection-lots', {
      role: 'QA_MANAGER',
      body: {
        inspection_lot_number: '010000999001',
        origin: '01',
        product_name: 'Atorvastatin Calcium API',
        batch_number: 'ATV-ERR-01',
        lot_quantity: 50,
        unit: 'kg',
        mfg_date: '2026-12-01',
        shelf_life_expiry_date: '2028-12-01',
        idoc_number: 'IDOC-ERR-01',
      },
    })
    assert.equal(r1.status, 400)

    // 2. shelf_life_expiry_date <= mfg_date
    const r2 = await ctx.request('POST', '/api/integrations/sap/inspection-lots', {
      role: 'QA_MANAGER',
      body: {
        inspection_lot_number: '040000999002',
        origin: '04',
        process_order: '10009999',
        product_name: 'Amoxicillin 500mg Capsules',
        batch_number: 'AMX-ERR-02',
        lot_quantity: 1000,
        unit: 'capsules',
        mfg_date: '2026-12-01',
        shelf_life_expiry_date: '2026-12-01',
        idoc_number: 'IDOC-ERR-02',
      },
    })
    assert.equal(r2.status, 400)

    // 3. Sterile SKIP-lot hard-stop
    const r3 = await ctx.request<{ code: string }>('POST', '/api/integrations/sap/inspection-lots', {
      role: 'QA_MANAGER',
      body: {
        inspection_lot_number: '040000999003',
        origin: '04',
        process_order: '10009998',
        product_name: 'Bevacizumab 25mg/mL Sterile Injection',
        batch_number: 'BEV-ERR-03',
        lot_quantity: 5000,
        unit: 'vials',
        mfg_date: '2026-12-01',
        shelf_life_expiry_date: '2028-12-01',
        dmr_stage: 'SKIP',
        is_sterile: true,
        idoc_number: 'IDOC-ERR-03',
      },
    })
    assert.equal(r3.status, 400)
    assert.equal(r3.data.code, 'SAP_DMR_SKIP_BLOCKED')
  })

  it('TC-US001-06: Split batch derivation blocks child expiry exceeding parent expiry', async () => {
    // Seeded parent AMX-2611-A has shelf_life_expiry_date ~2 years ahead; explicitly set to 2028-06-30 for determinism
    ctx.db
      .prepare("UPDATE sap_inspection_lots SET shelf_life_expiry_date = '2028-06-30' WHERE batch_number = 'AMX-2611-A'")
      .run()

    const badSplit = await ctx.request('POST', '/api/integrations/sap/inspection-lots', {
      role: 'ANALYST',
      body: {
        inspection_lot_number: '040000182988',
        origin: '04',
        process_order: '10004900',
        product_name: 'Amoxicillin 500mg Capsules',
        batch_number: 'AMX-2611-A-S1',
        parent_batch_number: 'AMX-2611-A',
        accumulation_mode: 'SPLIT_LOT',
        lot_quantity: 50000,
        unit: 'capsules',
        mfg_date: '2026-12-01',
        shelf_life_expiry_date: '2029-01-01',
        idoc_number: 'IDOC-SPLIT-BAD',
      },
    })
    assert.equal(badSplit.status, 400)

    const goodSplit = await ctx.request<{ lot: { parent_batch_number: string } }>(
      'POST',
      '/api/integrations/sap/inspection-lots',
      {
        role: 'ANALYST',
        body: {
          inspection_lot_number: '040000182989',
          origin: '04',
          process_order: '10004900',
          product_name: 'Amoxicillin 500mg Capsules',
          batch_number: 'AMX-2611-A-S1',
          parent_batch_number: 'AMX-2611-A',
          accumulation_mode: 'SPLIT_LOT',
          lot_quantity: 50000,
          unit: 'capsules',
          mfg_date: '2026-12-01',
          shelf_life_expiry_date: '2028-06-30',
          idoc_number: 'IDOC-SPLIT-GOOD',
        },
      }
    )
    assert.equal(goodSplit.status, 201)
    assert.equal(goodSplit.data.lot.parent_batch_number, 'AMX-2611-A')
  })

  it('TC-US001-07: Partial result sync queues verified MICs only; full sync blocked until all mandatory MICs verified', async () => {
    const lot = ctx.db
      .prepare("SELECT id, sample_id FROM sap_inspection_lots WHERE inspection_lot_number = '040000182989'")
      .get() as { id: number; sample_id: number }
    const tests = ctx.db
      .prepare("SELECT id, parameter_type, min_limit, max_limit FROM sample_tests WHERE sample_id = ? ORDER BY id ASC")
      .all(lot.sample_id) as Array<{ id: number; parameter_type: string; min_limit: number | null; max_limit: number | null }>

    // Enter & verify first 2 MICs, leaving remaining Pending
    for (const t of tests.slice(0, 2)) {
      const val = t.parameter_type === 'Numeric' ? ((t.min_limit ?? 0) + (t.max_limit ?? 100)) / 2 : 'Conforms'
      const rSub = await ctx.request('PATCH', `/api/tests/${t.id}/result`, {
        role: 'ANALYST',
        body: t.parameter_type === 'Numeric' ? { result_numeric: val } : { result_text: val },
      })
      assert.equal(rSub.status, 200)
      const rVer = await ctx.request('POST', `/api/tests/${t.id}/verify`, { role: 'QC_REVIEWER' })
      assert.equal(rVer.status, 200)
    }

    const partialRes = await ctx.request<{ synced_mic_count: number }>('POST', `/api/sap-lots/${lot.id}/sync-results`, {
      role: 'QC_REVIEWER',
      body: { mode: 'PARTIAL_RESULT' },
    })
    assert.equal(partialRes.status, 201)
    assert.equal(partialRes.data.synced_mic_count, 2)

    const fullRes = await ctx.request('POST', `/api/sap-lots/${lot.id}/sync-results`, {
      role: 'QC_REVIEWER',
      body: { mode: 'FULL_RESULT' },
    })
    assert.equal(fullRes.status, 400)
  })

  it('TC-US001-08: RBAC SoD enforcement, DMR override password re-auth & audit chain verification', async () => {
    const lot = ctx.db
      .prepare("SELECT id FROM sap_inspection_lots WHERE inspection_lot_number = '040000182989'")
      .get() as { id: number }

    // VIEWER & PRODUCTION_OPERATOR blocked from ingestion and DMR override
    for (const role of ['VIEWER', 'PRODUCTION_OPERATOR'] as const) {
      const rIng = await ctx.request('POST', '/api/integrations/sap/inspection-lots', {
        role,
        body: {
          inspection_lot_number: '040000888888',
          origin: '04',
          process_order: '10001',
          product_name: 'Amoxicillin 500mg Capsules',
          batch_number: 'B-RBAC',
          lot_quantity: 100,
          unit: 'capsules',
          mfg_date: '2026-12-01',
          shelf_life_expiry_date: '2028-12-01',
          idoc_number: `IDOC-RBAC-${role}`,
        },
      })
      assert.equal(rIng.status, 403)
    }

    // ADMIN blocked from DMR override and GR reversal (SoD-06)
    const adminDmr = await ctx.request('POST', `/api/sap-lots/${lot.id}/dmr-override`, {
      role: 'ADMIN',
      body: { dmr_stage: 'REDUCED', password: ROLE_CREDENTIALS.ADMIN.password, reason: 'Admin attempt' },
    })
    assert.equal(adminDmr.status, 403)

    const adminRev = await ctx.request('POST', '/api/integrations/sap/inspection-lots/040000182989/reversal', {
      role: 'ADMIN',
      body: { movement_type: '102', quantity: 100, reason: 'Admin reversal attempt' },
    })
    assert.equal(adminRev.status, 403)

    // QA_MANAGER wrong password -> 401
    const badPass = await ctx.request('POST', `/api/sap-lots/${lot.id}/dmr-override`, {
      role: 'QA_MANAGER',
      body: { dmr_stage: 'REDUCED', password: 'WrongPassword!', reason: 'Consecutive 10 lots passed' },
    })
    assert.equal(badPass.status, 401)

    // QA_MANAGER valid password -> 200 + e_signatures
    const okDmr = await ctx.request<{ lot: { dmr_stage: string }; signature: { signature_hash: string } }>(
      'POST',
      `/api/sap-lots/${lot.id}/dmr-override`,
      {
        role: 'QA_MANAGER',
        body: {
          dmr_stage: 'REDUCED',
          password: ROLE_CREDENTIALS.QA_MANAGER.password,
          reason: 'Ten consecutive passing lots per DMR rule',
        },
      }
    )
    assert.equal(okDmr.status, 200)
    assert.equal(okDmr.data.lot.dmr_stage, 'REDUCED')
    assert.ok(okDmr.data.signature.signature_hash)

    await ctx.assertAuditChainValid()
  })
})
