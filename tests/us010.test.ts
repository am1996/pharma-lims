import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { createTestContext, ROLE_CREDENTIALS, type TestContext } from './helpers.js'

describe('US-010: Master GxP RBAC & SoD Engine, Dual E-Sign QA/QP Usage Decision, 9-Gate Holds & Controlled CoA', () => {
  let ctx: TestContext

  before(async () => {
    ctx = await createTestContext('us010')
  })

  after(async () => {
    await ctx.close()
  })

  it('TC-US010-03: Sterile/RABS batch blocks QA_MANAGER from Stage 2 Usage Decision (403 EU GMP Annex 16)', async () => {
    // Seeded Sterile RABS lot 040000182930 (BEV-2612-S01, SMP-2026-0145)
    const lot = ctx.db
      .prepare("SELECT id, sample_id FROM sap_inspection_lots WHERE inspection_lot_number = '040000182930'")
      .get() as { id: number; sample_id: number }

    // Stage 1: QC_REVIEWER signs QC Technical Review
    const st1 = await ctx.request<{ sample: { qc_review_status: string }; signature: { signature_hash: string } }>(
      'POST',
      `/api/samples/${lot.sample_id}/qc-review`,
      {
        role: 'QC_REVIEWER',
        body: {
          password: ROLE_CREDENTIALS.QC_REVIEWER.password,
          reason: 'All sterile assay, sterility, and endotoxin MICs verified',
        },
      }
    )
    assert.equal(st1.status, 200)
    assert.equal(st1.data.sample.qc_review_status, 'Reviewed')
    assert.ok(st1.data.signature.signature_hash)

    // QA_MANAGER blocked on Sterile/RABS Stage 2 -> 403 UD_BLOCKED_QP_REQUIRED_FOR_STERILE
    const qaBlocked = await ctx.request<{ code: string }>('POST', `/api/sap-lots/${lot.id}/usage-decision`, {
      role: 'QA_MANAGER',
      body: {
        ud_code: 'A1',
        password: ROLE_CREDENTIALS.QA_MANAGER.password,
        reason: 'QA attempting sterile final release',
      },
    })
    assert.equal(qaBlocked.status, 403)
    assert.equal(qaBlocked.data.code, 'UD_BLOCKED_QP_REQUIRED_FOR_STERILE')
  })

  it('TC-US010-01: Dual E-Sign Sterile/RABS Release — QP_APPROVER Stage 2 A1/321 issues Original CoA & queues SAP UD', async () => {
    const lot = ctx.db
      .prepare("SELECT id, sample_id FROM sap_inspection_lots WHERE inspection_lot_number = '040000182930'")
      .get() as { id: number; sample_id: number }

    // QP_APPROVER signs Stage 2 A1/321 -> 200 + Original CoA + SAP Outbound Queue
    const st2 = await ctx.request<{
      lot: { ud_code: string; ud_stock_posting: string; sap_status: string }
      sample: { status: string; coa_number: string; coa_status: string; coa_print_count: number }
      coa_print_log: { copy_number: number; watermark_label: string }
      queue_item: { message_type: string }
    }>('POST', `/api/sap-lots/${lot.id}/usage-decision`, {
      role: 'QP_APPROVER',
      body: {
        ud_code: 'A1',
        password: ROLE_CREDENTIALS.QP_APPROVER.password,
        reason: 'EU GMP Annex 16 Qualified Person sterile batch certification complete',
      },
    })
    assert.equal(st2.status, 200)
    assert.equal(st2.data.lot.ud_code, 'A1')
    assert.equal(st2.data.lot.ud_stock_posting, '321')
    assert.equal(st2.data.lot.sap_status, 'UD_POSTED')
    assert.equal(st2.data.sample.status, 'Released')
    assert.ok(st2.data.sample.coa_number)
    assert.equal(st2.data.sample.coa_status, 'Active')
    assert.equal(st2.data.sample.coa_print_count, 1)
    assert.equal(st2.data.coa_print_log.copy_number, 1)
    assert.equal(st2.data.coa_print_log.watermark_label, 'ORIGINAL — CONTROLLED')
    assert.equal(st2.data.queue_item.message_type, 'USAGE_DECISION')
  })

  it('TC-US010-02: SoD enforcement — ADMIN blocked (SoD-06), Same-user Dual-Sign blocked (SoD-03) & Analyst Self-Review blocked (SoD-04)', async () => {
    // Seeded non-sterile lot 010000094120 (ATV-2612-RAW, SMP-2026-0140) where ANALYST authored tests
    const lot = ctx.db
      .prepare("SELECT id, sample_id FROM sap_inspection_lots WHERE inspection_lot_number = '010000094120'")
      .get() as { id: number; sample_id: number }

    // 1. ADMIN blocked on Stage 1 and Stage 2 (SoD-06)
    const adminS1 = await ctx.request<{ code: string }>('POST', `/api/samples/${lot.sample_id}/qc-review`, {
      role: 'ADMIN',
      body: { password: ROLE_CREDENTIALS.ADMIN.password, reason: 'Admin Stage 1 attempt' },
    })
    assert.equal(adminS1.status, 403)
    assert.equal(adminS1.data.code, 'UD_SOD_ADMIN_PROHIBITED')

    const adminS2 = await ctx.request<{ code: string }>('POST', `/api/sap-lots/${lot.id}/usage-decision`, {
      role: 'ADMIN',
      body: { ud_code: 'A1', password: ROLE_CREDENTIALS.ADMIN.password, reason: 'Admin Stage 2 attempt' },
    })
    assert.equal(adminS2.status, 403)
    assert.equal(adminS2.data.code, 'UD_SOD_ADMIN_PROHIBITED')

    // 2. ANALYST (test author) blocked on Stage 1 and Stage 2 (SoD-04)
    const analystS1 = await ctx.request<{ code: string }>('POST', `/api/samples/${lot.sample_id}/qc-review`, {
      role: 'ANALYST',
      body: { password: ROLE_CREDENTIALS.ANALYST.password, reason: 'Analyst self-review attempt' },
    })
    assert.equal(analystS1.status, 403)
    assert.equal(analystS1.data.code, 'UD_SOD_ANALYST_CONFLICT')

    const analystS2 = await ctx.request<{ code: string }>('POST', `/api/sap-lots/${lot.id}/usage-decision`, {
      role: 'ANALYST',
      body: { ud_code: 'A1', password: ROLE_CREDENTIALS.ANALYST.password, reason: 'Analyst release attempt' },
    })
    assert.equal(analystS2.status, 403)
    assert.equal(analystS2.data.code, 'UD_SOD_ANALYST_CONFLICT')

    // 3. QA_MANAGER signs Stage 1 on non-sterile lot -> then attempts Stage 2 on SAME lot -> 403 SoD-03
    const qaS1 = await ctx.request('POST', `/api/samples/${lot.sample_id}/qc-review`, {
      role: 'QA_MANAGER',
      body: { password: ROLE_CREDENTIALS.QA_MANAGER.password, reason: 'QA signing Stage 1 on non-sterile API lot' },
    })
    assert.equal(qaS1.status, 200)

    const qaSelfS2 = await ctx.request<{ code: string }>('POST', `/api/sap-lots/${lot.id}/usage-decision`, {
      role: 'QA_MANAGER',
      body: { ud_code: 'A1', password: ROLE_CREDENTIALS.QA_MANAGER.password, reason: 'Same-user Stage 2 attempt' },
    })
    assert.equal(qaSelfS2.status, 403)
    assert.equal(qaSelfS2.data.code, 'UD_SOD_DUAL_SIGN_CONFLICT')
  })

  it('TC-US010-04: Force-Completion gate — mandatory MIC strictly blocked (400); optional MIC allowed with e-sign justification (200)', async () => {
    // Ingest a fresh non-sterile SAP lot with 1 mandatory MIC + 1 optional MIC
    const ing = await ctx.request<{ lot: { id: number }; sample: { id: number } }>(
      'POST',
      '/api/integrations/sap/inspection-lots',
      {
        role: 'ANALYST',
        body: {
          inspection_lot_number: '040000189104',
          origin: '04',
          process_order: '10009104',
          product_name: 'Custom Force-Complete Tablet',
          batch_number: 'FC-2612-01',
          lot_quantity: 10000,
          unit: 'tablets',
          mfg_date: '2026-12-01',
          shelf_life_expiry_date: '2028-12-01',
          idoc_number: 'IDOC-FC-0104',
        },
      }
    )
    assert.equal(ing.status, 201)

    const mandTest = await ctx.request<{ test: { id: number } }>('POST', `/api/samples/${ing.data.sample.id}/tests`, {
      role: 'QA_MANAGER',
      body: {
        test_name: 'Assay (Mandatory)',
        method_code: 'USP <621>',
        category: 'Assay',
        parameter_type: 'Numeric',
        min_limit: 95,
        max_limit: 105,
        unit: '%',
        is_mandatory: true,
      },
    })
    const optTest = await ctx.request<{ test: { id: number } }>('POST', `/api/samples/${ing.data.sample.id}/tests`, {
      role: 'QA_MANAGER',
      body: {
        test_name: 'Supplemental Color Index (Optional)',
        method_code: 'SOP-OPT-01',
        category: 'Physical',
        parameter_type: 'Numeric',
        min_limit: 0,
        max_limit: 10,
        unit: 'CI',
        is_mandatory: false,
      },
    })

    // Mark Stage 1 QC Reviewed (by QC_REVIEWER) to test Stage 2 mandatory force-complete block
    const reviewer = ctx.db.prepare("SELECT id FROM users WHERE role = 'QC_REVIEWER'").get() as { id: number }
    ctx.db
      .prepare("UPDATE samples SET qc_review_status = 'Reviewed', qc_reviewed_by_id = ?, qc_reviewed_by_name = 'Dr. Priya Nair' WHERE id = ?")
      .run(reviewer.id, ing.data.sample.id)

    // Attempt force_complete while mandatory MIC is open -> 400 UD_FORCE_COMPLETE_MANDATORY_BLOCKED
    const badForce = await ctx.request<{ code: string }>('POST', `/api/sap-lots/${ing.data.lot.id}/usage-decision`, {
      role: 'QA_MANAGER',
      body: {
        ud_code: 'A1',
        password: ROLE_CREDENTIALS.QA_MANAGER.password,
        reason: 'Attempt force complete with open mandatory Assay',
        force_complete: true,
        force_complete_reason: 'Approved waiver per QA-019 for open tests',
      },
    })
    assert.equal(badForce.status, 400)
    assert.equal(badForce.data.code, 'UD_FORCE_COMPLETE_MANDATORY_BLOCKED')

    // Complete & verify mandatory Assay, leaving ONLY optional MIC open
    await ctx.request('PATCH', `/api/tests/${mandTest.data.test.id}/result`, {
      role: 'ANALYST',
      body: { result_numeric: 99.6 },
    })
    await ctx.request('POST', `/api/tests/${mandTest.data.test.id}/verify`, { role: 'QC_REVIEWER' })

    // Now force_complete with ≥15 char justification succeeds (200)
    const okForce = await ctx.request<{ lot: { force_completed: number; ud_stock_posting: string } }>(
      'POST',
      `/api/sap-lots/${ing.data.lot.id}/usage-decision`,
      {
        role: 'QA_MANAGER',
        body: {
          ud_code: 'A1',
          password: ROLE_CREDENTIALS.QA_MANAGER.password,
          reason: 'All mandatory MICs verified; optional informational MIC waived',
          force_complete: true,
          force_complete_reason: 'Approved QA waiver per SOP-QA-019 for informational test',
        },
      }
    )
    assert.equal(okForce.status, 200)
    assert.equal(okForce.data.lot.force_completed, 1)
    assert.equal(okForce.data.lot.ud_stock_posting, '321')

    const optRow = ctx.db.prepare('SELECT status FROM sample_tests WHERE id = ?').get(optTest.data.test.id) as {
      status: string
    }
    assert.equal(optRow.status, 'Force-Completed')
  })

  it('TC-US010-05: Active Change Control / Quality holds block A1/321 (409) while permitting R1/344 rejection (200)', async () => {
    const lot = ctx.db
      .prepare("SELECT id, sample_id, batch_number FROM sap_inspection_lots WHERE inspection_lot_number = '010000094120'")
      .get() as { id: number; sample_id: number; batch_number: string }

    // Open a release-blocking Change Control for this batch
    const ccRes = await ctx.request('POST', '/api/change-controls', {
      role: 'QA_MANAGER',
      body: {
        title: 'API Supplier Impurity Profile Change Hold',
        description: 'Requires toxicology sign-off before releasing ATV-2612-RAW.',
        batch_number: lot.batch_number,
        blocks_release: true,
      },
    })
    assert.equal(ccRes.status, 201)

    // Readiness check must report eligible: false with UD_BLOCKED_OPEN_CHANGE_CONTROL
    const readyRes = await ctx.request<{ eligible: boolean; blocking_codes: string[] }>(
      'GET',
      `/api/sap-lots/${lot.id}/release-readiness`,
      { role: 'QP_APPROVER' }
    )
    assert.equal(readyRes.status, 200)
    assert.equal(readyRes.data.eligible, false)
    assert.ok(readyRes.data.blocking_codes.includes('UD_BLOCKED_OPEN_CHANGE_CONTROL'))

    // A1 release blocked with 409 UD_RELEASE_BLOCKED_ACTIVE_HOLDS
    const a1Blocked = await ctx.request<{ code: string }>('POST', `/api/sap-lots/${lot.id}/usage-decision`, {
      role: 'QP_APPROVER',
      body: {
        ud_code: 'A1',
        password: ROLE_CREDENTIALS.QP_APPROVER.password,
        reason: 'Attempting A1 with open Change Control hold',
      },
    })
    assert.equal(a1Blocked.status, 409)
    assert.equal(a1Blocked.data.code, 'UD_RELEASE_BLOCKED_ACTIVE_HOLDS')

    // R1 (344 Blocked) rejection succeeds (200) with no CoA issued
    const r1Ok = await ctx.request<{
      lot: { ud_code: string; ud_stock_posting: string }
      sample: { status: string; coa_number: string | null }
      queue_item: { message_type: string }
    }>('POST', `/api/sap-lots/${lot.id}/usage-decision`, {
      role: 'QP_APPROVER',
      body: {
        ud_code: 'R1',
        password: ROLE_CREDENTIALS.QP_APPROVER.password,
        reason: 'Batch rejected to blocked stock due to unapproved supplier change',
      },
    })
    assert.equal(r1Ok.status, 200)
    assert.equal(r1Ok.data.lot.ud_stock_posting, '344')
    assert.equal(r1Ok.data.sample.status, 'Rejected')
    assert.equal(r1Ok.data.sample.coa_number, null)
    assert.equal(r1Ok.data.queue_item.message_type, 'USAGE_DECISION')
  })

  it('TC-US010-06: UD reversal succeeds when stock unconsumed (revoking CoA), hard-stopped (409) once stock consumed (601)', async () => {
    const lot = ctx.db
      .prepare("SELECT id, sample_id FROM sap_inspection_lots WHERE inspection_lot_number = '040000182930'")
      .get() as { id: number; sample_id: number }

    // 1. Unconsumed lot -> reversal succeeds (200), revokes CoA
    const revOk = await ctx.request<{
      lot: { sap_status: string; ud_code: string | null }
      sample: { status: string; coa_status: string }
    }>('POST', `/api/sap-lots/${lot.id}/usage-decision/reverse`, {
      role: 'QP_APPROVER',
      body: {
        password: ROLE_CREDENTIALS.QP_APPROVER.password,
        reason: 'Correction of batch label packaging review before warehouse issue',
      },
    })
    assert.equal(revOk.status, 200)
    assert.equal(revOk.data.lot.sap_status, 'INSP')
    assert.equal(revOk.data.lot.ud_code, null)
    assert.equal(revOk.data.sample.status, 'Pending QA')
    assert.equal(revOk.data.sample.coa_status, 'Revoked')

    // 2. Re-release lot A1/321, then post SAP MM 601 consumption -> subsequent reversal blocked (409)
    const reRel = await ctx.request('POST', `/api/sap-lots/${lot.id}/usage-decision`, {
      role: 'QP_APPROVER',
      body: {
        ud_code: 'A1',
        password: ROLE_CREDENTIALS.QP_APPROVER.password,
        reason: 'Re-certified after packaging label verification completed',
      },
    })
    assert.equal(reRel.status, 200)

    const consume = await ctx.request('POST', `/api/sap-lots/${lot.id}/consume-stock`, {
      role: 'PRODUCTION_OPERATOR',
      body: { movement_type: '601', quantity: 5000, material_document: '6010008811' },
    })
    assert.equal(consume.status, 201)

    const revBlocked = await ctx.request<{ code: string }>('POST', `/api/sap-lots/${lot.id}/usage-decision/reverse`, {
      role: 'QP_APPROVER',
      body: {
        password: ROLE_CREDENTIALS.QP_APPROVER.password,
        reason: 'Attempting UD reversal after 5000 vials already shipped',
      },
    })
    assert.equal(revBlocked.status, 409)
    assert.equal(revBlocked.data.code, 'UD_REVERSAL_BLOCKED_STOCK_CONSUMED')
  })

  it('TC-US010-07: Controlled watermarked CoA reprinting increments copy count & locks on post-release Critical Deviation', async () => {
    const released = ctx.db
      .prepare("SELECT id FROM samples WHERE sample_code = 'SMP-2026-0138'")
      .get() as { id: number }

    const rep = await ctx.request<{
      copy_number: number
      watermark_label: string
      document_hash: string
    }>('POST', `/api/samples/${released.id}/coa/reprint`, {
      role: 'QA_MANAGER',
      body: { reason: 'EU Qualified Person regulatory dossier copy' },
    })
    assert.equal(rep.status, 201)
    assert.equal(rep.data.copy_number, 2)
    assert.equal(rep.data.watermark_label, 'COPY #2 — CONTROLLED REPRINT')
    assert.ok(rep.data.document_hash)

    // Open a post-release Critical Deviation against SMP-2026-0138 -> reprint must now be blocked (409)
    await ctx.request('POST', '/api/investigations', {
      role: 'QA_MANAGER',
      body: {
        record_type: 'Deviation',
        severity: 'Critical',
        title: 'Post-release temperature excursion complaint',
        description: 'Cold chain excursion reported during distributor transit for AMX-2611-A.',
        related_sample_id: released.id,
        target_close_date: '2027-01-15',
      },
    })

    const blockedRep = await ctx.request<{ code: string }>('POST', `/api/samples/${released.id}/coa/reprint`, {
      role: 'QA_MANAGER',
      body: { reason: 'Attempt reprint while Critical Deviation open' },
    })
    assert.equal(blockedRep.status, 409)
    assert.equal(blockedRep.data.code, 'COA_REPRINT_BLOCKED')
  })

  it('TC-US010-08: 8-Role RBAC matrix enforcement, Admin provisioning, self-deactivation hard-stop & audit verify', async () => {
    // 1. ADMIN creates a new QC_REVIEWER user -> 201
    const newUser = await ctx.request<{ user: { id: number; role: string } }>('POST', '/api/users', {
      role: 'ADMIN',
      body: {
        email: 'reviewer2@heliosbio.com',
        full_name: 'Dr. Samira Haddad',
        role: 'QC_REVIEWER',
        department: 'Quality Control',
        title: 'QC Technical Reviewer',
        password: 'ReviewPass!2026',
        reason: 'Onboarding second shift QC reviewer',
      },
    })
    assert.equal(newUser.status, 201)
    assert.equal(newUser.data.user.role, 'QC_REVIEWER')

    // 2. ADMIN self-deactivation blocked (400 ADMIN_SELF_DEACTIVATE_BLOCKED)
    const adminRow = ctx.db.prepare("SELECT id FROM users WHERE role = 'ADMIN' LIMIT 1").get() as { id: number }
    const selfDeact = await ctx.request<{ code: string }>('PATCH', `/api/users/${adminRow.id}`, {
      role: 'ADMIN',
      body: { active: false, reason: 'Testing self-deactivation hard-stop' },
    })
    assert.equal(selfDeact.status, 400)
    assert.equal(selfDeact.data.code, 'ADMIN_SELF_DEACTIVATE_BLOCKED')

    // 3. Non-admin roles blocked from user provisioning (403)
    for (const role of ['QA_MANAGER', 'QP_APPROVER', 'ANALYST', 'VIEWER'] as const) {
      const r = await ctx.request('POST', '/api/users', {
        role,
        body: {
          email: `unauth-${role.toLowerCase()}@heliosbio.com`,
          full_name: 'Unauthorized User',
          role: 'VIEWER',
          department: 'QA',
          title: 'Auditor',
          password: 'Password!2026',
        },
      })
      assert.equal(r.status, 403)
    }

    // 4. VIEWER blocked on mutating endpoints across modules
    const v1 = await ctx.request('POST', '/api/change-controls', {
      role: 'VIEWER',
      body: { title: 'Viewer CC', description: 'Should fail' },
    })
    assert.equal(v1.status, 403)

    const v2 = await ctx.request('POST', '/api/samples', {
      role: 'VIEWER',
      body: {
        product_name: 'Test',
        batch_number: 'B1',
        sample_type: 'Raw Material',
        quantity_received: 1,
        unit: 'g',
        supplier_or_line: 'S',
        storage_condition: 'RT',
        storage_location: 'Lab',
        due_date: '2027-01-01',
      },
    })
    assert.equal(v2.status, 403)

    await ctx.assertAuditChainValid()
  })
})
