# Test Cases — US-010: Master GxP RBAC & Segregation of Duties Engine, Dual E-Sign QA/QP Usage Decision, Quality/RABS Hold Gates & Controlled CoA Reprinting

Traceability: All test cases map directly to `docs/stories/US-010-gxp-rbac-dual-esign-qa-usage-decision/story.md`.

---

## TC-US010-01: Positive Path — Dual E-Signature Release (`QC_REVIEWER` Stage 1 + `QP_APPROVER` Stage 2) with SAP `A1`/`321` & Original CoA
- **Given** a sterile RABS SAP inspection lot (`is_sterile = 1`) with all mandatory MICs `Verified` by `QC_REVIEWER`, completed RABS run (`US-002`), passing Pre/Post-Use gloves (`US-003`), clean Grade A EM (`US-004`), valid APS (`US-008`), and zero open Investigations or Change Controls
- **When** `QC_REVIEWER` (`Dr. Priya Nair`) signs Stage 1 via `POST /api/samples/:id/qc-review` with valid password and reason, AND `QP_APPROVER` (`Dr. Henrik Lindqvist`) executes Stage 2 via `POST /api/sap-lots/:id/usage-decision` with `ud_code = "A1"`, valid password, and reason
- **Then** Stage 1 returns `200` (`qc_review_status = "Reviewed"`) and records `e_signatures` (`Stage 1: QC Technical Review Approved`), Stage 2 returns `200`, sets `ud_code = "A1"`, `ud_stock_posting = "321"`, `sap_status = "UD_POSTED"`, `sample.status = "Released"`, issues `coa_number` (`coa_status = "Active"`, `coa_print_count = 1`), writes `coa_print_logs` (`copy_number = 1`, `watermark_label = "ORIGINAL — CONTROLLED"`), enqueues `USAGE_DECISION` (`321`) in `sap_outbound_queue`, and records two distinct `e_signatures` entries + immutable `audit_logs`.

## TC-US010-02: SoD Enforcement — `ADMIN` Blocked from Release, Same-User Dual-Sign Blocked & Analyst Self-Review Blocked
- **Given** a release-ready sample where `ANALYST` (`Omar El-Sayed`) entered the MIC results and `QA_MANAGER` (`David Lindholm`) signed Stage 1 QC Technical Review on a non-sterile lot
- **When**:
  1. `ADMIN` (`Dr. Nadia Mansour`) attempts Stage 1 (`qc-review`) or Stage 2 (`usage-decision`)
  2. `QA_MANAGER` (`David Lindholm`) attempts Stage 2 (`usage-decision`) on the same lot they just reviewed in Stage 1
  3. `ANALYST` (`Omar El-Sayed`) attempts Stage 1 (`qc-review`) or Stage 2 (`usage-decision`)
- **Then** ALL three attempts return HTTP `403` with explicit SoD violation errors (`UD_SOD_ADMIN_PROHIBITED`, `UD_SOD_DUAL_SIGN_CONFLICT`, `UD_SOD_ANALYST_CONFLICT`) logged to `audit_logs`.

## TC-US010-03: EU GMP Annex 16 Authority — Sterile/RABS Batch Requires `QP_APPROVER` (Blocks `QA_MANAGER`)
- **Given** a Stage-1-reviewed Sterile/RABS batch (`is_sterile = 1` or linked to a `rabs_batch_runs` record)
- **When** `QA_MANAGER` (`David Lindholm`) attempts Stage 2 `POST /api/sap-lots/:id/usage-decision` with `ud_code = "A1"`
- **Then** HTTP `403` is returned (`UD_BLOCKED_QP_REQUIRED_FOR_STERILE`); when `QP_APPROVER` (`Dr. Henrik Lindqvist`) executes the same request with valid password, HTTP `200` succeeds.

## TC-US010-04: Force-Completion Gate — Optional MIC Allowed with E-Sign Reason, Mandatory MIC Strictly Blocked
- **Given** a Stage-1-reviewed non-sterile lot with 1 optional MIC (`is_mandatory = 0`, `status = "Assigned"`) and 1 mandatory MIC (`Assay`, `is_mandatory = 1`, `status = "Assigned"`)
- **When** `QA_MANAGER` calls `POST /api/sap-lots/:id/usage-decision` with `ud_code = "A1"`, `force_complete = true`, and `force_complete_reason = "Approved waiver per QA-019"`
- **Then** HTTP `400` blocks release because mandatory MIC `Assay` is unverified (`UD_FORCE_COMPLETE_MANDATORY_BLOCKED`).
- **And When** `Assay` is completed and independently verified, leaving ONLY the optional MIC (`is_mandatory = 0`) open, and `QA_MANAGER` re-submits with `force_complete = true` and `force_complete_reason` (≥ 15 chars)
- **Then** HTTP `200` marks the optional MIC `"Force-Completed"`, posts `A1`/`321`, sets `force_completed = 1`, and audits the justification.

## TC-US010-05: Comprehensive Quality & RABS Hold Gates Block `A1`/`321` Release (Allow `R1`/`344` Rejection)
- **Given** a Stage-1-reviewed lot where ANY ONE of the following holds is active:
  1. Open `OOS`, `OOT`, `Deviation`, or `CAPA` in `investigations` (`status != "Closed"`), OR
  2. Open `Change Control` (`blocks_release = 1`, `status != "Closed"`) for the batch/product, OR
  3. Linked `rabs_batch_runs` is `'Halted - Breach'` or has a `'Fail'` Post-Use glove leak test, OR
  4. Linked Grade A `'Action'` EM reading has an open Deviation, OR
  5. RABS unit has an expired/failed APS qualification
- **When** `QP_APPROVER` calls `GET /api/sap-lots/:id/release-readiness` and attempts `POST /api/sap-lots/:id/usage-decision` with `ud_code = "A1"`
- **Then** `/release-readiness` reports `eligible: false` with the exact blocking gate codes, and `A1` release is rejected with HTTP `409` (`UD_RELEASE_BLOCKED_ACTIVE_HOLDS`).
- **And When** `QP_APPROVER` instead posts `ud_code = "R1"` (`344 Blocked`) with valid password and reason
- **Then** HTTP `200` succeeds, sets `ud_stock_posting = "344"`, moves sample to `"Rejected"`, issues NO CoA, and enqueues `USAGE_DECISION` (`344`).

## TC-US010-06: Usage Decision Reversal — Allowed When Unconsumed, Hard-Stopped (`409`) Once Stock Is Consumed (`261`/`601`)
- **Given** an `A1`/`321` released SAP lot `040000182941` with `stock_consumed_quantity = 0`
- **When** `QP_APPROVER` calls `POST /api/sap-lots/:id/usage-decision/reverse` with valid password and `reason = "Correction of batch label packaging review before warehouse issue"`
- **Then** HTTP `200` reverses the UD (`sap_status = "INSP"`, `ud_code = null`), returns sample to `"Pending QA"`, marks `coa_status = "Revoked"`, and logs `UD_REVERSED`.
- **And Given** the lot is released again (`A1`/`321`) and SAP MM posts stock consumption (`POST /api/sap-lots/:id/consume-stock`, `movement_type = "601"`, `quantity = 5000`)
- **When** `QP_APPROVER` subsequently attempts `POST /api/sap-lots/:id/usage-decision/reverse`
- **Then** HTTP `409` blocks reversal (`UD_REVERSAL_BLOCKED_STOCK_CONSUMED`), preserving `UD_POSTED` status and advising formal recall/CAPA.

## TC-US010-07: Controlled CoA Watermarked Reprinting & Post-Release Hold Lockout
- **Given** a `"Released"` sample with `coa_status = "Active"` and `coa_print_count = 1` (`ORIGINAL — CONTROLLED`)
- **When** `QA_MANAGER` calls `POST /api/samples/:id/coa/reprint` with `reason = "EU Qualified Person regulatory dossier copy"`
- **Then** HTTP `201` increments `coa_print_count` to `2`, returns a CoA payload stamped `watermark_label = "COPY #2 — CONTROLLED REPRINT"` with unique SHA-256 `document_hash`, persists a `coa_print_logs` row, and audits `COA_REPRINTED`.
- **And When** the CoA is revoked via UD reversal OR a new Critical Deviation is opened against the batch and a reprint is attempted
- **Then** HTTP `409` blocks reprinting (`COA_REPRINT_BLOCKED`).

## TC-US010-08: 8-Role RBAC Matrix Enforcement, Admin User Provisioning & Audit Trail Verification
- **Given** all 8 seeded accounts (`ADMIN`, `PRODUCTION_OPERATOR`, `ANALYST`, `MICROBIOLOGIST`, `QC_REVIEWER`, `QA_MANAGER`, `QP_APPROVER`, `VIEWER`)
- **When**:
  1. `ADMIN` creates a new user with role `QC_REVIEWER` via `POST /api/users` with a reason → succeeds (`201`) and audits `USER_CREATED`.
  2. `ADMIN` attempts to deactivate their own active account (`PATCH /api/users/:selfId { active: false }`) → rejected (`400`, `ADMIN_SELF_DEACTIVATE_BLOCKED`).
  3. Non-admin roles (`QA_MANAGER`, `QP_APPROVER`, `ANALYST`, `VIEWER`) attempt `POST /api/users` → rejected (`403`).
  4. `PRODUCTION_OPERATOR` attempts QC test result entry (`US-006`) or `QP_APPROVER` attempts QC test result entry (`SoD-07`) → rejected (`403`).
  5. `VIEWER` attempts ANY mutating endpoint across `US-001`–`US-010` → rejected (`403`).
- **Then** every RBAC/SoD boundary holds with zero bypasses, and `GET /api/audit-logs/verify` returns `{ valid: true }`.
