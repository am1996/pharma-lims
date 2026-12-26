# Test Cases — US-006: QC MIC Result Execution with Calculated MICs & Instrument/Reagent Hard-Stops

Traceability: All test cases map directly to `docs/stories/US-006-mic-result-entry-hard-stops/story.md`.

---

## TC-US006-01: Positive Path — Valid Instrument & Reagent Linkage Deducts Inventory and Submits Passing Result
- **Given** a pending numeric test on sample `SMP-2026-0144`, an `Operational` calibrated instrument `HPLC-01`, and an `Available` reference standard `REF-0018` (`quantity = 420 mg`, unexpired)
- **When** an `ANALYST` calls `PATCH /api/tests/:id/result` with `result_numeric = 99.2`, `instrument_id = HPLC-01`, and `reagents_used = [{ reagent_id: REF-0018, quantity_used: 20 }]`
- **Then** HTTP `200` marks `pass_fail = "Pass"`, `status = "Submitted"`, decrements `REF-0018` quantity to `400 mg`, inserts rows in `sample_test_reagents` and `reagent_logs`, and records `TEST_RESULT_RECORDED` in `audit_logs`.

## TC-US006-02: Hard-Stop — Overdue Calibration (`PH-03`) and In-Maintenance (`DIS-01`) Instruments Blocked
- **Given** instrument `PH-03` (`next_calibration_due` 3 days ago) and `DIS-01` (`status = "In Maintenance"`)
- **When** an `ANALYST` submits a test result referencing `PH-03` or `DIS-01`
- **Then** HTTP `400` is returned with a clear calibration/maintenance lockout error, the test remains `Assigned`, and `TEST_BLOCKED_CALIBRATION_OVERDUE` / `TEST_BLOCKED_MAINTENANCE_DUE` is logged to `audit_logs`.

## TC-US006-03: Hard-Stop — Expired (`RGT-0141`) or Quarantined Reagent Blocked with Zero Ledger Deduction
- **Given** expired reagent `RGT-0141` (`expiry_date` 6 days ago, `status = "Expired"`)
- **When** an `ANALYST` submits a test result linking `RGT-0141` (`quantity_used = 0.5`)
- **Then** HTTP `400` rejects the submission, `RGT-0141` balance remains completely unchanged, the test stays `Assigned`, and `TEST_BLOCKED_REAGENT_INVALID` is logged.

## TC-US006-04: Calculated / Dependent MIC Auto-Computes Anhydrous Potency & Blocks Manual Override
- **Given** a sample with `ASSAY_AS_IS` (numeric), `WATER_PCT` (numeric), and calculated MIC `ASSAY_ANH` with formula `ASSAY_AS_IS / (1 - WATER_PCT / 100)` (`min_limit = 98.0`, `max_limit = 102.0`)
- **When** an `ANALYST` tries to directly post `result_numeric = 100.0` to `ASSAY_ANH`
- **Then** HTTP `400` blocks manual override (`TEST_BLOCKED_MANUAL_CALC_OVERRIDE`).
- **And When** the `ANALYST` submits `ASSAY_AS_IS = 90.0` and `WATER_PCT = 10.0`
- **Then** `ASSAY_ANH` automatically computes `100.0`, evaluates `pass_fail = "Pass"`, and logs `TEST_CALCULATED_MIC_COMPUTED`.

## TC-US006-05: Segregation of Duties — Four-Eyes Peer Verification & Strict Role Boundaries
- **Given** a test result submitted by `ANALYST` (`Omar El-Sayed`) and a seeded test row where `analyst_id` equals `QC_REVIEWER`'s ID (to exercise `SoD-01`)
- **When** `QC_REVIEWER` attempts `POST /api/tests/:id/verify` on the test where `analyst_id === req.user.id`
- **Then** HTTP `403` is returned (`TEST_SOD_SELF_VERIFY_BLOCKED`); when `QC_REVIEWER` (`Dr. Priya Nair`) or `QA_MANAGER` (`David Lindholm`) verifies the `ANALYST`'s test (`analyst_id !== req.user.id`), HTTP `200` succeeds and marks `status = "Verified"`.
- **And When** `PRODUCTION_OPERATOR`, `QP_APPROVER`, `ADMIN`, or `VIEWER` attempts `PATCH /api/tests/:id/result` or `POST /api/tests/:id/verify`, OR `ANALYST` / `MICROBIOLOGIST` attempts `POST /api/tests/:id/verify`
- **Then** HTTP `403` is returned in every case.

## TC-US006-06: 21 CFR Part 11 Reason-for-Change Enforcement on Result Edit & Audit Integrity
- **Given** a test already in `Submitted` status with `result_numeric = 99.2`
- **When** an `ANALYST` modifies `result_numeric` to `99.5` without providing a `reason`
- **Then** HTTP `400` rejects the change; when re-submitted with `reason = "Corrected dilution factor per SOP-QC-012"`, HTTP `200` succeeds with `before_json` (`99.2`) and `after_json` (`99.5`) captured in `audit_logs`, and `GET /api/audit-logs/verify` returns `{ valid: true }`.
