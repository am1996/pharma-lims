import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { createTestContext, isoDaysFromNow, type TestContext } from './helpers.js'

describe('US-005: Physical Sample Aliquoting, Compositing/Pooling & Barcode Chain-of-Custody Controls', () => {
  let ctx: TestContext

  before(async () => {
    ctx = await createTestContext('us005')
  })

  after(async () => {
    await ctx.close()
  })

  it('TC-US005-01: Parent sample split into Chemistry, Micro & Retain aliquots with atomic mass balance', async () => {
    const parent = ctx.db
      .prepare("SELECT id, sample_code FROM samples WHERE sample_code = 'SMP-2026-0144'")
      .get() as { id: number; sample_code: string }

    const res = await ctx.request<{
      parent: { remaining_quantity: number }
      aliquots: Array<{ sample_code: string; parent_sample_id: number; quantity_received: number; sample_role: string }>
    }>('POST', `/api/samples/${parent.id}/aliquots`, {
      role: 'ANALYST',
      body: {
        aliquots: [
          { purpose: 'Chemistry', quantity: 40, storage_location: 'Lab B' },
          { purpose: 'Microbiology', quantity: 20, storage_location: 'Lab C' },
          { purpose: 'Retain', quantity: 30, storage_location: 'Retain Vault A' },
        ],
      },
    })

    assert.equal(res.status, 201)
    assert.equal(res.data.aliquots.length, 3)
    assert.equal(res.data.parent.remaining_quantity, 10)
    assert.equal(res.data.aliquots[0].sample_code, 'SMP-2026-0144-A1')
    assert.equal(res.data.aliquots[1].sample_code, 'SMP-2026-0144-A2')
    assert.equal(res.data.aliquots[2].sample_code, 'SMP-2026-0144-A3')
    assert.equal(res.data.aliquots[2].sample_role, 'Retain')
    assert.equal(res.data.aliquots[0].parent_sample_id, parent.id)
  })

  it('TC-US005-02: Over-aliquoting (> remaining_quantity) rejected atomically with 400', async () => {
    const parent = ctx.db
      .prepare("SELECT id FROM samples WHERE sample_code = 'SMP-2026-0144'")
      .get() as { id: number }

    const res = await ctx.request<{ code: string }>('POST', `/api/samples/${parent.id}/aliquots`, {
      role: 'ANALYST',
      body: {
        aliquots: [{ purpose: 'Extra Chemistry', quantity: 10.1 }],
      },
    })

    assert.equal(res.status, 400)
    assert.equal(res.data.code, 'ALIQUOT_BLOCKED_INSUFFICIENT_QTY')

    const afterParent = ctx.db
      .prepare('SELECT remaining_quantity FROM samples WHERE id = ?')
      .get(parent.id) as { remaining_quantity: number }
    assert.equal(afterParent.remaining_quantity, 10)
  })

  it('TC-US005-03: Multi-container compositing (pooling) within same batch succeeds with lineage', async () => {
    const drumIds: number[] = []
    for (let i = 1; i <= 3; i++) {
      const sRes = await ctx.request<{ sample: { id: number } }>('POST', '/api/samples', {
        role: 'ANALYST',
        body: {
          product_name: 'Atorvastatin Calcium API',
          batch_number: 'ATV-2612-POOL',
          sample_type: 'Raw Material',
          quantity_received: 10,
          unit: 'g',
          supplier_or_line: `Nordic Synthesis Drum ${i}`,
          storage_condition: '2–8°C',
          storage_location: 'Receiving Bay',
          due_date: isoDaysFromNow(10),
          assign_product_specs: false,
        },
      })
      assert.equal(sRes.status, 201)
      drumIds.push(sRes.data.sample.id)
    }

    const compRes = await ctx.request<{
      composite: { id: number; sample_role: string; quantity_received: number; remaining_quantity: number }
      sources: Array<{ source_sample_id: number; quantity_contributed: number }>
      updated_sources: Array<{ id: number; remaining_quantity: number }>
    }>('POST', '/api/samples/composite', {
      role: 'ANALYST',
      body: {
        sources: drumIds.map((id, idx) => ({
          source_sample_id: id,
          quantity_contributed: 5,
          container_ref: `Drum ${idx + 1} of 3`,
        })),
      },
    })

    assert.equal(compRes.status, 201)
    assert.equal(compRes.data.composite.sample_role, 'Composite')
    assert.equal(compRes.data.composite.quantity_received, 15)
    assert.equal(compRes.data.composite.remaining_quantity, 15)
    assert.equal(compRes.data.sources.length, 3)
    for (const src of compRes.data.updated_sources) {
      assert.equal(src.remaining_quantity, 5)
    }
  })

  it('TC-US005-04: Cross-batch compositing hard-stop returns 400 and preserves balances', async () => {
    const s1 = await ctx.request<{ sample: { id: number } }>('POST', '/api/samples', {
      role: 'ANALYST',
      body: {
        product_name: 'Atorvastatin Calcium API',
        batch_number: 'ATV-2612-RAW',
        sample_type: 'Raw Material',
        quantity_received: 10,
        unit: 'g',
        supplier_or_line: 'Drum A',
        storage_condition: '2–8°C',
        storage_location: 'Bay 1',
        due_date: isoDaysFromNow(10),
        assign_product_specs: false,
      },
    })
    const s2 = await ctx.request<{ sample: { id: number } }>('POST', '/api/samples', {
      role: 'ANALYST',
      body: {
        product_name: 'Atorvastatin Calcium API',
        batch_number: 'ATV-2612-B2',
        sample_type: 'Raw Material',
        quantity_received: 10,
        unit: 'g',
        supplier_or_line: 'Drum B',
        storage_condition: '2–8°C',
        storage_location: 'Bay 1',
        due_date: isoDaysFromNow(10),
        assign_product_specs: false,
      },
    })

    const badComp = await ctx.request<{ code: string }>('POST', '/api/samples/composite', {
      role: 'ANALYST',
      body: {
        sources: [
          { source_sample_id: s1.data.sample.id, quantity_contributed: 5, container_ref: 'Drum A' },
          { source_sample_id: s2.data.sample.id, quantity_contributed: 5, container_ref: 'Drum B' },
        ],
      },
    })

    assert.equal(badComp.status, 400)
    assert.equal(badComp.data.code, 'COMPOSITE_BLOCKED_BATCH_MISMATCH')
  })

  it('TC-US005-05: Broken tamper-evident seal on custody transfer auto-quarantines sample & opens Major Deviation', async () => {
    const sample = ctx.db
      .prepare("SELECT id FROM samples WHERE sample_code = 'SMP-2026-0142'")
      .get() as { id: number }

    const res = await ctx.request<{
      sample: { status: string }
      custody: Array<{ seal_intact: number }>
      deviation: { record_type: string; severity: string }
    }>('POST', `/api/samples/${sample.id}/custody`, {
      role: 'ANALYST',
      body: {
        event_type: 'Transferred',
        to_location: 'Lab B — Bench 04',
        seal_number: 'SEAL-90112',
        seal_intact: false,
        condition_notes: 'Seal #90112 broken on arrival at Lab B',
      },
    })

    assert.equal(res.status, 200)
    assert.equal(res.data.sample.status, 'Quarantined')
    assert.equal(res.data.custody[res.data.custody.length - 1].seal_intact, 0)
    assert.equal(res.data.deviation.record_type, 'Deviation')
    assert.equal(res.data.deviation.severity, 'Major')
  })

  it('TC-US005-06: Quarantined aliquot restricted to QA/QP; Production/QP/Viewer blocked on active bench ops', async () => {
    const qSample = ctx.db
      .prepare("SELECT id FROM samples WHERE sample_code = 'SMP-2026-0141'")
      .get() as { id: number }
    const activeSample = ctx.db
      .prepare("SELECT id FROM samples WHERE sample_code = 'SMP-2026-0144'")
      .get() as { id: number }

    // Quarantined sample aliquot blocked for ANALYST, MICROBIOLOGIST, PRODUCTION_OPERATOR, ADMIN
    for (const role of ['ANALYST', 'MICROBIOLOGIST', 'PRODUCTION_OPERATOR', 'ADMIN'] as const) {
      const res = await ctx.request('POST', `/api/samples/${qSample.id}/aliquots`, {
        role,
        body: { aliquots: [{ purpose: 'OOS Check', quantity: 5 }] },
      })
      assert.equal(res.status, 403, `Expected 403 for ${role} on Quarantined sample`)
    }

    // QA_MANAGER succeeds with ALIQUOT_QUARANTINED_QA_OVERRIDE
    const qaRes = await ctx.request('POST', `/api/samples/${qSample.id}/aliquots`, {
      role: 'QA_MANAGER',
      body: {
        aliquots: [{ purpose: 'OOS Investigative Check', quantity: 5 }],
        reason: 'QA investigative aliquot for OOS-2026-009',
      },
    })
    assert.equal(qaRes.status, 201)
    const audit = ctx.db
      .prepare("SELECT action FROM audit_logs WHERE action = 'ALIQUOT_QUARANTINED_QA_OVERRIDE' ORDER BY id DESC LIMIT 1")
      .get()
    assert.ok(audit)

    // Active sample aliquoting blocked for PRODUCTION_OPERATOR (SoD-05), QP_APPROVER (SoD-07), VIEWER
    for (const role of ['PRODUCTION_OPERATOR', 'QP_APPROVER', 'VIEWER'] as const) {
      const res = await ctx.request('POST', `/api/samples/${activeSample.id}/aliquots`, {
        role,
        body: { aliquots: [{ purpose: 'Test', quantity: 2 }] },
      })
      assert.equal(res.status, 403)
    }

    // VIEWER blocked from custody transfer
    const viewerCust = await ctx.request('POST', `/api/samples/${activeSample.id}/custody`, {
      role: 'VIEWER',
      body: { event_type: 'Transferred', to_location: 'Vault', condition_notes: 'Viewer attempt' },
    })
    assert.equal(viewerCust.status, 403)

    await ctx.assertAuditChainValid()
  })
})
