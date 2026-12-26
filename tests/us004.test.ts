import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { createTestContext, isoDaysFromNow, ROLE_CREDENTIALS, type TestContext } from './helpers.js'

describe('US-004: RABS Grade A/B Continuous Environmental Monitoring & Excursion Escalation', () => {
  let ctx: TestContext

  before(async () => {
    ctx = await createTestContext('us004')
  })

  after(async () => {
    await ctx.close()
  })

  it('TC-US004-01: Grade A RABS Viable (0 CFU) & Non-Viable readings within limits succeed cleanly', async () => {
    const locAa = ctx.db.prepare("SELECT id FROM em_locations WHERE location_code = 'EM-RABS1-AA01'").get() as { id: number }
    const locNv = ctx.db.prepare("SELECT id FROM em_locations WHERE location_code = 'EM-RABS1-NV05'").get() as { id: number }
    const sampler = ctx.db.prepare("SELECT id FROM equipment WHERE asset_code = 'AS-01'").get() as { id: number }
    const counter = ctx.db.prepare("SELECT id FROM equipment WHERE asset_code = 'PC-01'").get() as { id: number }
    const media = ctx.db.prepare("SELECT id FROM reagents WHERE item_code = 'RGT-0134'").get() as { id: number }

    const r1 = await ctx.request<{ reading: { excursion_status: string }; deviation: unknown }>(
      'POST',
      '/api/em/readings',
      {
        role: 'MICROBIOLOGIST',
        body: {
          location_id: locAa.id,
          measured_value: 0,
          instrument_id: sampler.id,
          media_reagent_id: media.id,
        },
      }
    )
    assert.equal(r1.status, 201)
    assert.equal(r1.data.reading.excursion_status, 'Within Limits')
    assert.equal(r1.data.deviation, null)

    const r2 = await ctx.request<{ reading: { excursion_status: string }; deviation: unknown }>(
      'POST',
      '/api/em/readings',
      {
        role: 'MICROBIOLOGIST',
        body: {
          location_id: locNv.id,
          measured_value: 120,
          instrument_id: counter.id,
        },
      }
    )
    assert.equal(r2.status, 201)
    assert.equal(r2.data.reading.excursion_status, 'Within Limits')
    assert.equal(r2.data.deviation, null)
  })

  it('TC-US004-02: Grade A zero-recovery rule — 1 CFU triggers Action excursion, Critical Deviation & batch sample quarantine', async () => {
    const sRes = await ctx.request<{ sample: { id: number } }>('POST', '/api/samples', {
      role: 'ANALYST',
      body: {
        product_name: 'Bevacizumab 25mg/mL Sterile Injection',
        batch_number: 'STR-EM-2612',
        sample_type: 'Finished Product',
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

    const locSp = ctx.db.prepare("SELECT id FROM em_locations WHERE location_code = 'EM-RABS1-SP01'").get() as { id: number }
    const media = ctx.db.prepare("SELECT id FROM reagents WHERE item_code = 'RGT-0146'").get() as { id: number }

    const res = await ctx.request<{
      reading: { id: number; excursion_status: string; linked_deviation_id: number }
      deviation: { id: number; record_type: string; severity: string }
    }>('POST', '/api/em/readings', {
      role: 'MICROBIOLOGIST',
      body: {
        location_id: locSp.id,
        batch_number: 'STR-EM-2612',
        measured_value: 1,
        media_reagent_id: media.id,
      },
    })

    assert.equal(res.status, 201)
    assert.equal(res.data.reading.excursion_status, 'Action')
    assert.equal(res.data.deviation.record_type, 'Deviation')
    assert.equal(res.data.deviation.severity, 'Critical')
    assert.equal(res.data.reading.linked_deviation_id, res.data.deviation.id)

    const smp = ctx.db.prepare('SELECT status FROM samples WHERE id = ?').get(sRes.data.sample.id) as { status: string }
    assert.equal(smp.status, 'Quarantined')
  })

  it('TC-US004-03: Grade A Non-Viable 5.0 um spike (>= 29 particles/m3) auto-escalates to Critical Deviation', async () => {
    const locNv50 = ctx.db.prepare("SELECT id FROM em_locations WHERE location_code = 'EM-RABS1-NV50'").get() as { id: number }
    const counter = ctx.db.prepare("SELECT id FROM equipment WHERE asset_code = 'PC-01'").get() as { id: number }

    const res = await ctx.request<{ reading: { excursion_status: string }; deviation: { severity: string } }>(
      'POST',
      '/api/em/readings',
      {
        role: 'MICROBIOLOGIST',
        body: {
          location_id: locNv50.id,
          measured_value: 32,
          instrument_id: counter.id,
        },
      }
    )

    assert.equal(res.status, 201)
    assert.equal(res.data.reading.excursion_status, 'Action')
    assert.equal(res.data.deviation.severity, 'Critical')
  })

  it('TC-US004-04: Expired Micro Media or uncalibrated sampler blocked with 400', async () => {
    const locAa = ctx.db.prepare("SELECT id FROM em_locations WHERE location_code = 'EM-RABS1-AA01'").get() as { id: number }
    const sampler = ctx.db.prepare("SELECT id FROM equipment WHERE asset_code = 'AS-01'").get() as { id: number }
    const badEq = ctx.db.prepare("SELECT id FROM equipment WHERE asset_code = 'PH-03'").get() as { id: number }
    const expiredMedia = ctx.db.prepare("SELECT id FROM reagents WHERE item_code = 'RGT-0145'").get() as { id: number }
    const validMedia = ctx.db.prepare("SELECT id FROM reagents WHERE item_code = 'RGT-0146'").get() as { id: number }

    const rExpMedia = await ctx.request<{ code: string }>('POST', '/api/em/readings', {
      role: 'MICROBIOLOGIST',
      body: {
        location_id: locAa.id,
        measured_value: 0,
        instrument_id: sampler.id,
        media_reagent_id: expiredMedia.id,
      },
    })
    assert.equal(rExpMedia.status, 400)
    assert.equal(rExpMedia.data.code, 'EM_BLOCKED_EXPIRED_MEDIA')

    const rBadEq = await ctx.request<{ code: string }>('POST', '/api/em/readings', {
      role: 'MICROBIOLOGIST',
      body: {
        location_id: locAa.id,
        measured_value: 0,
        instrument_id: badEq.id,
        media_reagent_id: validMedia.id,
      },
    })
    assert.equal(rBadEq.status, 400)
    assert.equal(rBadEq.data.code, 'EM_BLOCKED_UNCALIBRATED_INSTRUMENT')
  })

  it('TC-US004-05: Species identification gate blocks closing Grade A/B EM Deviation until species ID documented', async () => {
    const reading = ctx.db
      .prepare("SELECT id, linked_deviation_id FROM em_readings WHERE batch_number = 'STR-EM-2612' AND excursion_status = 'Action' LIMIT 1")
      .get() as { id: number; linked_deviation_id: number }

    // Attempt close without species_identification -> 400
    const blockedClose = await ctx.request<{ code: string }>(
      'POST',
      `/api/investigations/${reading.linked_deviation_id}/close`,
      {
        role: 'QA_MANAGER',
        body: {
          password: ROLE_CREDENTIALS.QA_MANAGER.password,
          reason: 'Attempting closure before MALDI-TOF ID',
        },
      }
    )
    assert.equal(blockedClose.status, 400)
    assert.equal(blockedClose.data.code, 'EM_CLOSE_BLOCKED_NO_SPECIES_ID')

    // MICROBIOLOGIST documents species ID
    const idRes = await ctx.request('PATCH', `/api/em/readings/${reading.id}/identification`, {
      role: 'MICROBIOLOGIST',
      body: {
        species_identification: 'Staphylococcus epidermidis (MALDI-TOF)',
        reason: 'Completed MALDI-TOF microbial isolate identification per Annex 1 §9.31',
      },
    })
    assert.equal(idRes.status, 200)

    // QA_MANAGER closes deviation -> 200
    const okClose = await ctx.request<{ investigation: { status: string } }>(
      'POST',
      `/api/investigations/${reading.linked_deviation_id}/close`,
      {
        role: 'QA_MANAGER',
        body: {
          password: ROLE_CREDENTIALS.QA_MANAGER.password,
          reason: 'Species identified and CAPA completed',
        },
      }
    )
    assert.equal(okClose.status, 200)
    assert.equal(okClose.data.investigation.status, 'Closed')
  })

  it('TC-US004-06: 3 consecutive Grade B Alerts auto-open Major OOT investigation', async () => {
    const locGb = ctx.db.prepare("SELECT id FROM em_locations WHERE location_code = 'EM-GB-AA01'").get() as { id: number }
    const sampler = ctx.db.prepare("SELECT id FROM equipment WHERE asset_code = 'AS-01'").get() as { id: number }
    const media = ctx.db.prepare("SELECT id FROM reagents WHERE item_code = 'RGT-0146'").get() as { id: number }

    for (const val of [6, 7]) {
      const r = await ctx.request<{ reading: { excursion_status: string }; oot_investigation: unknown }>(
        'POST',
        '/api/em/readings',
        {
          role: 'MICROBIOLOGIST',
          body: { location_id: locGb.id, measured_value: val, instrument_id: sampler.id, media_reagent_id: media.id },
        }
      )
      assert.equal(r.status, 201)
      assert.equal(r.data.reading.excursion_status, 'Alert')
      assert.equal(r.data.oot_investigation, null)
    }

    const third = await ctx.request<{ reading: { excursion_status: string }; oot_investigation: { record_type: string; severity: string } }>(
      'POST',
      '/api/em/readings',
      {
        role: 'MICROBIOLOGIST',
        body: { location_id: locGb.id, measured_value: 6, instrument_id: sampler.id, media_reagent_id: media.id },
      }
    )
    assert.equal(third.status, 201)
    assert.equal(third.data.reading.excursion_status, 'Alert')
    assert.equal(third.data.oot_investigation.record_type, 'OOT')
    assert.equal(third.data.oot_investigation.severity, 'Major')
  })

  it('TC-US004-07: RBAC denials (VIEWER/PRODUCTION_OPERATOR/ANALYST on readings; MICROBIOLOGIST on deviation close) & audit chain verify', async () => {
    const locGb = ctx.db.prepare("SELECT id FROM em_locations WHERE location_code = 'EM-GB-AA01'").get() as { id: number }
    const reading = ctx.db.prepare('SELECT id FROM em_readings ORDER BY id DESC LIMIT 1').get() as { id: number }
    const openDev = ctx.db.prepare("SELECT id FROM investigations WHERE status != 'Closed' LIMIT 1").get() as { id: number }

    for (const role of ['VIEWER', 'PRODUCTION_OPERATOR', 'ANALYST'] as const) {
      const r1 = await ctx.request('POST', '/api/em/readings', {
        role,
        body: { location_id: locGb.id, measured_value: 0 },
      })
      assert.equal(r1.status, 403)

      const r2 = await ctx.request('PATCH', `/api/em/readings/${reading.id}/identification`, {
        role,
        body: { species_identification: 'Bacillus spp.', reason: 'Unauthorized attempt' },
      })
      assert.equal(r2.status, 403)
    }

    // MICROBIOLOGIST blocked from closing EM/APS deviation (SoD-08)
    const microClose = await ctx.request('POST', `/api/investigations/${openDev.id}/close`, {
      role: 'MICROBIOLOGIST',
      body: { password: ROLE_CREDENTIALS.MICROBIOLOGIST.password, reason: 'Micro self-closure attempt' },
    })
    assert.equal(microClose.status, 403)

    await ctx.assertAuditChainValid()
  })
})
