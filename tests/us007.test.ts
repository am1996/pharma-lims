import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { createTestContext, ROLE_CREDENTIALS, type TestContext } from './helpers.js'

describe('US-007: OOS/OOT Phase I/II Investigation & Anti-"Testing Into Compliance" Retest/Resample Caps', () => {
  let ctx: TestContext
  let autoOosId: number
  let oosTestId: number

  before(async () => {
    ctx = await createTestContext('us007')
  })

  after(async () => {
    await ctx.close()
  })

  it('TC-US007-01: Auto-OOS creation, auto-quarantine & permanent OOS result immutability', async () => {
    const sample = ctx.db.prepare("SELECT id FROM samples WHERE sample_code = 'SMP-2026-0144'").get() as { id: number }
    const test = ctx.db
      .prepare("SELECT id FROM sample_tests WHERE sample_id = ? AND test_name LIKE '%Assay%' LIMIT 1")
      .get(sample.id) as { id: number }
    const hplc = ctx.db.prepare("SELECT id FROM equipment WHERE asset_code = 'HPLC-01'").get() as { id: number }
    oosTestId = test.id

    const res = await ctx.request<{
      test: { pass_fail: string; result_numeric: number }
      auto_oos: { id: number; record_type: string; severity: string; status: string }
    }>('PATCH', `/api/tests/${test.id}/result`, {
      role: 'ANALYST',
      body: { result_numeric: 92.1, instrument_id: hplc.id },
    })

    assert.equal(res.status, 200)
    assert.equal(res.data.test.pass_fail, 'Fail')
    assert.equal(res.data.auto_oos.record_type, 'OOS')
    assert.equal(res.data.auto_oos.severity, 'Critical')
    assert.equal(res.data.auto_oos.status, 'Phase I Lab Review')
    autoOosId = res.data.auto_oos.id

    const smpAfter = ctx.db.prepare('SELECT status FROM samples WHERE id = ?').get(sample.id) as { status: string }
    assert.equal(smpAfter.status, 'Quarantined')

    // Overwrite attempt -> 400 OOS_RESULT_OVERWRITE_BLOCKED, preserving 92.1
    const overwrite = await ctx.request<{ code: string }>('PATCH', `/api/tests/${test.id}/result`, {
      role: 'ANALYST',
      body: { result_numeric: 99.0, instrument_id: hplc.id, reason: 'Trying to overwrite OOS' },
    })
    assert.equal(overwrite.status, 400)
    assert.equal(overwrite.data.code, 'OOS_RESULT_OVERWRITE_BLOCKED')

    const preserved = ctx.db.prepare('SELECT result_numeric FROM sample_tests WHERE id = ?').get(test.id) as {
      result_numeric: number
    }
    assert.equal(preserved.result_numeric, 92.1)
  })

  it('TC-US007-02: Phase I assignable lab error invalidation with QA e-signature (preserving raw failing data)', async () => {
    // Reject short/empty assignable_cause (< 15 chars)
    const shortCause = await ctx.request('POST', `/api/investigations/${autoOosId}/phase1-decision`, {
      role: 'QA_MANAGER',
      body: {
        lab_error_found: true,
        assignable_cause: 'Bad flask',
        password: ROLE_CREDENTIALS.QA_MANAGER.password,
        reason: 'Phase I review',
      },
    })
    assert.equal(shortCause.status, 400)

    // Valid Phase I assignable lab error invalidation
    const res = await ctx.request<{
      original_test: { is_invalidated: number; result_numeric: number }
      signature: { signature_hash: string }
    }>('POST', `/api/investigations/${autoOosId}/phase1-decision`, {
      role: 'QA_MANAGER',
      body: {
        lab_error_found: true,
        assignable_cause: 'Volumetric flask #14 cracked during dilution; verified by supervisor',
        password: ROLE_CREDENTIALS.QA_MANAGER.password,
        reason: 'Verified physical laboratory error evidence',
      },
    })

    assert.equal(res.status, 200)
    assert.equal(res.data.original_test.is_invalidated, 1)
    assert.equal(res.data.original_test.result_numeric, 92.1)
    assert.ok(res.data.signature.signature_hash)
    void oosTestId
  })

  it('TC-US007-03: Phase I no assignable lab error escalates to Phase II Investigation (preserving failing result)', async () => {
    // Use seeded OOS-2026-009 (status = 'Phase I Lab Review')
    const seededOos = ctx.db
      .prepare("SELECT id, related_test_id FROM investigations WHERE record_code = 'OOS-2026-009'")
      .get() as { id: number; related_test_id: number }

    // Also verify premature resample attempt while in Phase I Lab Review -> 400
    const prematureResample = await ctx.request<{ code: string }>(
      'POST',
      `/api/investigations/${seededOos.id}/authorize-resample`,
      {
        role: 'QA_MANAGER',
        body: {
          rationale: 'Attempting premature resample before Phase II investigation',
          password: ROLE_CREDENTIALS.QA_MANAGER.password,
        },
      }
    )
    assert.equal(prematureResample.status, 400)
    assert.equal(prematureResample.data.code, 'OOS_RESAMPLE_BLOCKED_PHASE1')

    // Phase I decision lab_error_found = false escalates to Phase II Investigation
    const escRes = await ctx.request<{
      investigation: { status: string; phase2_triggered_at: string | null }
      original_test: { is_invalidated: number }
    }>('POST', `/api/investigations/${seededOos.id}/phase1-decision`, {
      role: 'QA_MANAGER',
      body: {
        lab_error_found: false,
        password: ROLE_CREDENTIALS.QA_MANAGER.password,
        reason: 'No assignable laboratory error detected during Phase I checklist',
      },
    })

    assert.equal(escRes.status, 200)
    assert.equal(escRes.data.investigation.status, 'Phase II Investigation')
    assert.ok(escRes.data.investigation.phase2_triggered_at)
    assert.equal(escRes.data.original_test.is_invalidated, 0)
  })

  it('TC-US007-04: Anti-"Testing Into Compliance" — Retest cap strictly enforced at 2 authorizations', async () => {
    const seededOos = ctx.db
      .prepare("SELECT id, related_test_id FROM investigations WHERE record_code = 'OOS-2026-009'")
      .get() as { id: number; related_test_id: number }

    for (let i = 1; i <= 2; i++) {
      const r = await ctx.request<{
        new_test: { retest_of_test_id: number }
        investigation: { retests_authorized_count: number }
      }>('POST', `/api/investigations/${seededOos.id}/authorize-retest`, {
        role: 'QA_MANAGER',
        body: {
          rationale: `Authorized independent retest #${i} on original sample per FDA OOS protocol`,
          password: ROLE_CREDENTIALS.QA_MANAGER.password,
        },
      })
      assert.equal(r.status, 201)
      assert.equal(r.data.new_test.retest_of_test_id, seededOos.related_test_id)
      assert.equal(r.data.investigation.retests_authorized_count, i)
    }

    // 3rd retest attempt -> 400 OOS_RETEST_CAP_EXCEEDED
    const third = await ctx.request<{ code: string }>(
      'POST',
      `/api/investigations/${seededOos.id}/authorize-retest`,
      {
        role: 'QA_MANAGER',
        body: {
          rationale: 'Attempting 3rd retest to test into compliance',
          password: ROLE_CREDENTIALS.QA_MANAGER.password,
        },
      }
    )
    assert.equal(third.status, 400)
    assert.equal(third.data.code, 'OOS_RETEST_CAP_EXCEEDED')
  })

  it('TC-US007-05: Resampling Phase II gate — 1st Resample succeeds in Phase II, 2nd Resample blocked with 400', async () => {
    const seededOos = ctx.db
      .prepare("SELECT id FROM investigations WHERE record_code = 'OOS-2026-009'")
      .get() as { id: number }

    const first = await ctx.request<{ resample: { id: number; sample_code: string } }>(
      'POST',
      `/api/investigations/${seededOos.id}/authorize-resample`,
      {
        role: 'QA_MANAGER',
        body: {
          rationale: 'Phase II root cause confirmed original composite bag was unrepresentative',
          password: ROLE_CREDENTIALS.QA_MANAGER.password,
        },
      }
    )
    assert.equal(first.status, 201)
    assert.ok(first.data.resample.sample_code.includes('-RS1'))

    const second = await ctx.request<{ code: string }>(
      'POST',
      `/api/investigations/${seededOos.id}/authorize-resample`,
      {
        role: 'QA_MANAGER',
        body: {
          rationale: 'Attempting second resample beyond GMP cap',
          password: ROLE_CREDENTIALS.QA_MANAGER.password,
        },
      }
    )
    assert.equal(second.status, 400)
    assert.equal(second.data.code, 'OOS_RESAMPLE_CAP_EXCEEDED')
  })

  it('TC-US007-06: RBAC denial (including ADMIN SoD-06), invalid password (401) & audit chain verify', async () => {
    const seededOos = ctx.db
      .prepare("SELECT id FROM investigations WHERE record_code = 'OOS-2026-009'")
      .get() as { id: number }

    for (const role of ['ANALYST', 'MICROBIOLOGIST', 'QC_REVIEWER', 'PRODUCTION_OPERATOR', 'ADMIN', 'VIEWER'] as const) {
      const r1 = await ctx.request<{ code: string }>(
        'POST',
        `/api/investigations/${seededOos.id}/phase1-decision`,
        {
          role,
          body: {
            lab_error_found: false,
            password: ROLE_CREDENTIALS[role].password,
            reason: 'Unauthorized OOS action',
          },
        }
      )
      assert.equal(r1.status, 403, `Expected 403 for ${role} on phase1-decision`)
      assert.equal(r1.data.code, 'OOS_RBAC_DENIED')

      const r2 = await ctx.request('POST', `/api/investigations/${seededOos.id}/authorize-retest`, {
        role,
        body: { rationale: 'Unauthorized retest request', password: ROLE_CREDENTIALS[role].password },
      })
      assert.equal(r2.status, 403)
    }

    // QA_MANAGER / QP_APPROVER wrong password -> 401
    const badPw = await ctx.request('POST', `/api/investigations/${seededOos.id}/phase1-decision`, {
      role: 'QP_APPROVER',
      body: { lab_error_found: false, password: 'WrongPassword!', reason: 'Testing wrong password' },
    })
    assert.equal(badPw.status, 401)

    await ctx.assertAuditChainValid()
  })
})
