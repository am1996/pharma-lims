# US-010: Master GxP RBAC & Segregation of Duties Engine, Dual E-Sign QA/QP Usage Decision, Quality/RABS Hold Gates & Controlled CoA Reprinting

## Metadata
- **Story ID:** `US-010`
- **Slug:** `gxp-rbac-dual-esign-qa-usage-decision`
- **Status:** `READY FOR DEV`
- **Regulatory Scope:** FDA 21 CFR Part 11 (Subpart B & C Electronic Signatures), EU GMP Annex 11 (§12 Security & §14 Electronic Signatures), EU GMP Annex 16 (Certification by a Qualified Person and Batch Release), EU GMP Annex 1 (Sterile Release Prerequisites), SAP QM (`QA11`/`QA12` Usage Decision & Stock Posting `321`/`344`/`349`), ALCOA+
- **Persona:** Quality Systems Administrator / QC Technical Reviewer / QA Compliance Manager / Qualified Person (QP) / Compliance Auditor

## User Story
**As a** Qualified Person (QP), QA Compliance Manager, QC Technical Reviewer, and Quality Systems Administrator,  
**I want** PharmaLIMS to enforce a unified 8-role **Pharmaceutical GxP RBAC & Segregation of Duties (SoD)** engine across the entire platform, require **Dual 21 CFR Part 11 Electronic Signatures** (Stage 1 `QC_REVIEWER` Technical Review + Stage 2 independent `QA_MANAGER`/`QP_APPROVER` Final Usage Decision, with `QP_APPROVER` mandatory for Sterile/RABS batches and `ADMIN` permanently excluded from batch release), enforce strict **Force-Completion rules** for non-mandatory open MICs, execute **SAP QM Usage Decision stock postings** (`A1`/`321` Unrestricted, `R1`/`344` Blocked, `Q1`/`349` Return to QI) with an ironclad **UD reversal hard-stop** once stock is consumed (`261`/`601`), block `A1`/`321` release and CoA issuance whenever ANY active **OOS/OOT/Deviation/CAPA/Change Control/RABS/Glove/EM/APS/SAP Reversal hold** exists, and govern **controlled CoA issuance and watermarked reprinting**,  
**So that** batch disposition is legally defensible under FDA and EU Annex 16 inspections with zero possibility of unauthorized release, self-approval, or unwatermarked CoA proliferation.

---

## System of Record & Integration Triggers

| Domain | System of Record | Interface / Trigger Mechanism | Direction |
| :--- | :--- | :--- | :--- |
| GxP Identity, 8-Role RBAC & SoD Enforcement | **PharmaLIMS Auth & RBAC Middleware** | `server/auth.ts` (`requireAuth`, `requireRole`, `enforceSoD`), `GET/POST/PATCH /api/users` | Internal Security Layer |
| Change Control & Release Hold Governance | **PharmaLIMS QMS (`change_controls` + `investigations`)** | REST `GET/POST/PATCH /api/change-controls`, `GET /api/samples/:id/release-readiness`, `GET /api/sap-lots/:id/release-readiness` | QA / QP → LIMS |
| Stage 1 QC Technical Review E-Signature | **PharmaLIMS** | REST `POST /api/samples/:id/qc-review` (and `/api/sap-lots/:id/qc-review`) | QC Reviewer → LIMS |
| Stage 2 QA/QP Usage Decision & Stock Posting (`321`/`344`/`349`) | **PharmaLIMS → SAP QM / SAP MM** | REST `POST /api/sap-lots/:id/usage-decision` & `POST /api/samples/:id/release-coa` → enqueues `USAGE_DECISION` (`BAPI_INSPLOT_SETUSAGEDECISION` / `QALITY02`) in `sap_outbound_queue` | LIMS → SAP QM/MM |
| Stock Consumption Sync (`261`/`601`) & UD Reversal Gate | **SAP MM ↔ PharmaLIMS** | REST `POST /api/sap-lots/:id/consume-stock` (records `261`/`601`), `POST /api/sap-lots/:id/usage-decision/reverse` | Bi-directional |
| Controlled CoA Generation & Watermarked Reprinting | **PharmaLIMS CoA Engine** | Auto-issued on `A1`/`321`; reprints via `POST /api/samples/:id/coa/reprint`, ledger via `GET /api/samples/:id/coa/history` | QA / QP / QC Reviewer → LIMS |

---

## Master Pharmaceutical GxP RBAC Architecture

### 1. Unified 8-Role Registry & Demo Seed Accounts (Backward-Compatible)

Existing roles (`ADMIN`, `QA_MANAGER`, `ANALYST`, `VIEWER`) are preserved 100% intact and expanded with four regulated GMP roles (`PRODUCTION_OPERATOR`, `MICROBIOLOGIST`, `QC_REVIEWER`, `QP_APPROVER`).

| # | Role Enum Code | Display Name | Department | Demo Seed Email | Demo Seed Password | Seeded User & Title |
| :- | :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | `ADMIN` | System Administrator | Quality Systems / IT | `admin@heliosbio.com` | `Admin!2026` | Dr. Nadia Mansour — Quality Systems & Lab IT Director |
| 2 | `PRODUCTION_OPERATOR` | Sterile Production Operator | Sterile Manufacturing | `operator@heliosbio.com` | `Operator!2026` | Marcus Vance — Lead Aseptic RABS Operator |
| 3 | `ANALYST` | QC Analytical Chemist | Analytical Chemistry | `analyst@heliosbio.com` | `Analyst!2026` | Omar El-Sayed — Senior QC Analyst |
| 4 | `MICROBIOLOGIST` | QC Microbiologist / EM Specialist | QC Microbiology | `micro@heliosbio.com` | `Micro!2026` | Elena Rostova — Senior Sterile Microbiologist |
| 5 | `QC_REVIEWER` | QC Technical Reviewer | Quality Control | `reviewer@heliosbio.com` | `Reviewer!2026` | Dr. Priya Nair — QC Laboratory Supervisor |
| 6 | `QA_MANAGER` | QA Compliance Manager | Quality Assurance | `qa@heliosbio.com` | `QaPass!2026` | David Lindholm — QA Release Manager |
| 7 | `QP_APPROVER` | Qualified Person (QP) | Qualified Person Office | `qp@heliosbio.com` | `QpRelease!2026` | Dr. Henrik Lindqvist — Qualified Person (EU GMP Annex 16) |
| 8 | `VIEWER` | Compliance Auditor (Read-Only) | Regulatory Affairs | `auditor@heliosbio.com` | `Audit!2026` | Claire Bennett — External Compliance Auditor |

### 2. Master Role-to-Capability Permission Matrix (All 10 Stories)

| Story / Module | Capability / Action | `ADMIN` | `PRODUCTION_OPERATOR` | `ANALYST` | `MICROBIOLOGIST` | `QC_REVIEWER` | `QA_MANAGER` | `QP_APPROVER` | `VIEWER` |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Global** | Read-Only Dashboards, Reports, CoAs, Audit Logs & Hash Verify (`GET`) | Allow | Allow | Allow | Allow | Allow | Allow | Allow | Allow |
| **US-001** | Ingest SAP `QALITY02` Lots & Partial GR (`101`) | Allow | 403 | Allow | 403 | Allow | Allow | 403 | 403 |
| **US-001** | Trigger Partial/Full Result Sync to SAP (`sync-results`) | 403 | 403 | Allow | 403 | Allow | Allow | 403 | 403 |
| **US-001** | Handle GR Reversal (`102`/`122`) & E-Signed DMR Override | 403 | 403 | 403 | 403 | 403 | Allow (E-Sign) | Allow (E-Sign) | 403 |
| **US-002** | Register/Configure RABS Units (Master Data) | Allow | 403 | 403 | 403 | 403 | Allow | 403 | 403 |
| **US-002** | Create RABS Batch Run, Start/Complete Filling, Log Interventions & Door Events | 403 | Allow | 403 | 403 | 403 | 403 | 403 | 403 |
| **US-002** | Approve Pre-Batch RABS Line Clearance (E-Sign, ≠ Creator) | 403 | 403 | 403 | 403 | 403 | Allow (E-Sign) | Allow (E-Sign) | 403 |
| **US-003** | Install/Replace RABS Gloves & Record Pressure-Decay Leak Tests | 403 | Allow | 403 | Allow | 403 | 403 | 403 | 403 |
| **US-003** | Unlock RABS Unit & Close Post-Use Glove Breach Deviation | 403 | 403 | 403 | 403 | 403 | Allow (E-Sign) | Allow (E-Sign) | 403 |
| **US-004** | Register EM Locations (Grade A/B/C/D) | Allow | 403 | 403 | Allow | 403 | Allow | 403 | 403 |
| **US-004** | Record Grade A/B Viable & Non-Viable EM Readings & Species ID | 403 | 403 | 403 | Allow | 403 | 403 | 403 | 403 |
| **US-004** | Close Grade A/B EM Excursion Deviation (Species ID Gate) | 403 | 403 | 403 | 403 | 403 | Allow (E-Sign) | Allow (E-Sign) | 403 |
| **US-005** | Sample Custody Handoff / Transfer (`POST /custody`) | 403 | Allow | Allow | Allow | Allow | Allow | 403 | 403 |
| **US-005** | Sample Aliquoting & Same-Batch Compositing (Active Samples) | 403 | 403 | Allow | Allow | Allow | Allow | 403 | 403 |
| **US-005** | Aliquot a `Quarantined` Sample for OOS Investigation | 403 | 403 | 403 | 403 | 403 | Allow | Allow | 403 |
| **US-006** | Enter QC MIC Test Results & Consume Reagents (`PATCH /tests/:id/result`) | 403 | 403 | Allow | Allow | 403 | 403 | 403 | 403 |
| **US-006** | 4-Eyes Peer Verification of QC MIC Results (`POST /tests/:id/verify`, ≠ Analyst) | 403 | 403 | 403 | 403 | Allow | Allow | 403 | 403 |
| **US-007** | OOS Phase I Lab Decision, Authorize Retest (≤2), Authorize Resample (≤1) & Close | 403 | 403 | 403 | 403 | 403 | Allow (E-Sign) | Allow (E-Sign) | 403 |
| **US-008** | Register RABS APS Media Fill Run & Record 100% Visual Inspection | 403 | 403 | 403 | Allow | 403 | 403 | 403 | 403 |
| **US-008** | Approve RABS APS Qualification (180-Day Validity, E-Sign) | 403 | 403 | 403 | 403 | 403 | Allow (E-Sign) | Allow (E-Sign) | 403 |
| **US-009** | Register Stability Study Protocol | Allow | 403 | 403 | 403 | Allow | Allow | 403 | 403 |
| **US-009** | Execute In-Window Stability Pull & Enter Pull Assay Result | 403 | 403 | Allow | Allow | 403 | 403 | 403 | 403 |
| **US-009** | Authorize Out-of-Window Pull (Deviation) & Approve SAP Shelf-Life Update | 403 | 403 | 403 | 403 | 403 | Allow (E-Sign) | Allow (E-Sign) | 403 |
| **US-010** | User Account & RBAC Role Provisioning (`GET/POST/PATCH /api/users`) | Allow | 403 | 403 | 403 | 403 | 403 | 403 | 403 |
| **US-010** | Manage Change Control Holds (`POST/PATCH /api/change-controls`) | 403 | 403 | 403 | 403 | 403 | Allow | Allow | 403 |
| **US-010** | **Dual E-Sign Stage 1:** QC Technical Review E-Signature (`≠ Test Analyst`) | 403 | 403 | 403 | 403 | **Allow (E-Sign)** | Allow (Non-Sterile, ≠ Stage 2) | 403 | 403 |
| **US-010** | **Dual E-Sign Stage 2:** Final Usage Decision (`A1`/`R1`/`Q1`) & CoA Release — **Non-Sterile** | **403** | **403** | **403** | **403** | **403** | **Allow (E-Sign, ≠ Stage 1)** | **Allow (E-Sign, ≠ Stage 1)** | **403** |
| **US-010** | **Dual E-Sign Stage 2:** Final Usage Decision (`A1`/`R1`/`Q1`) & CoA Release — **Sterile / RABS** | **403** | **403** | **403** | **403** | **403** | **403 (QP Mandatory)** | **Allow (E-Sign, ≠ Stage 1)** | **403** |
| **US-010** | Force-Complete Non-Mandatory Open MICs & UD Reversal (Unconsumed Stock Only) | 403 | 403 | 403 | 403 | 403 | Allow (Non-Sterile, E-Sign) | Allow (All, E-Sign) | 403 |
| **US-010** | Watermarked CoA Reprint (`POST /api/samples/:id/coa/reprint`) | 403 | 403 | 403 | 403 | Allow | Allow | Allow | 403 |

### 3. Explicit Segregation of Duties (SoD) Conflict Rules (Enforced Server-Side)

| SoD Rule ID | Conflict Description | Enforcement Check | HTTP Status & Audit Action |
| :--- | :--- | :--- | :--- |
| `SoD-01` | **Analyst ≠ QC Verifier** | On `POST /api/tests/:id/verify`: `req.user.id === test.analyst_id` | `403` — `TEST_SOD_SELF_VERIFY_BLOCKED` |
| `SoD-02` | **RABS Run Creator ≠ QA Line Clearance Approver** | On `POST /api/rabs/runs/:id/clear`: `req.user.id === run.created_by_id` OR `PRODUCTION_OPERATOR` role | `403` — `RABS_SOD_VIOLATION_BLOCKED` |
| `SoD-03` | **Stage 1 QC Reviewer ≠ Stage 2 QA/QP Final Release Approver** | On `POST .../usage-decision` / `release-coa`: `req.user.id === sample.qc_reviewed_by_id` | `403` — `UD_SOD_DUAL_SIGN_CONFLICT` |
| `SoD-04` | **Test Author ≠ Stage 1 Reviewer or Stage 2 Final Approver** | On `qc-review` or `usage-decision`: `req.user.id` appears as `analyst_id` on any `sample_tests` row for that sample/lot | `403` — `UD_SOD_ANALYST_CONFLICT` |
| `SoD-05` | **Production ≠ Quality Control / Quality Assurance** | `PRODUCTION_OPERATOR` blocked from QC result entry, verification, SAP DMR override, OOS, Stability, and Usage Decision | `403` — `RBAC_ACCESS_DENIED` |
| `SoD-06` | **System Admin ≠ Batch Release / QA Approval Authority** | `ADMIN` blocked from Stage 1 QC Review, Stage 2 Final Usage Decision / CoA release, OOS authorizations, RABS Line Clearance, APS Approval, and Shelf-Life Approval; `ADMIN` cannot self-deactivate or delete/alter `audit_logs` / `e_signatures` | `403` — `UD_SOD_ADMIN_PROHIBITED` / `ADMIN_SELF_DEACTIVATE_BLOCKED` |
| `SoD-07` | **Qualified Person (QP) Independence from Bench & Shop Floor** | `QP_APPROVER` blocked from entering QC MIC results, creating/running RABS filling runs, and performing sample aliquoting/compositing | `403` — `RBAC_ACCESS_DENIED` |
| `SoD-08` | **Microbiologist ≠ EM/APS Qualification Approver** | `MICROBIOLOGIST` blocked from approving APS Media Fill qualification (`US-008`) and closing Grade A/B EM or APS Deviations (`US-004`/`US-008`) | `403` — `RBAC_ACCESS_DENIED` |

---

## Data Schema & Validation Rules

### Schema Extensions & New Tables (`server/db.ts`)

1. **Upgrade `users.role` CHECK constraint (migration-safe):**
   - `role TEXT NOT NULL CHECK (role IN ('ADMIN', 'PRODUCTION_OPERATOR', 'ANALYST', 'MICROBIOLOGIST', 'QC_REVIEWER', 'QA_MANAGER', 'QP_APPROVER', 'VIEWER'))`
   - Must migrate any existing SQLite `users` table cleanly without losing seeded users or audit logs.

2. **Extend `samples` (additive columns):**
   - `is_sterile` INTEGER NOT NULL DEFAULT 0 CHECK (`is_sterile` IN (0, 1))
   - `qc_review_status` TEXT NOT NULL DEFAULT `'Pending'` CHECK (`qc_review_status` IN (`'Pending'`, `'Reviewed'`, `'Rejected'`))
   - `qc_reviewed_by_id` INTEGER REFERENCES `users(id)`
   - `qc_reviewed_by_name` TEXT
   - `qc_reviewed_at` TEXT
   - `coa_status` TEXT CHECK (`coa_status` IN (`'Active'`, `'Revoked'`, NULL))
   - `coa_print_count` INTEGER NOT NULL DEFAULT 0

3. **Extend `sap_inspection_lots` (additive columns):**
   - `is_sterile` INTEGER NOT NULL DEFAULT 0 CHECK (`is_sterile` IN (0, 1))
   - `ud_code` TEXT CHECK (`ud_code` IN (`'A1'`, `'R1'`, `'Q1'`, NULL))
   - `ud_stock_posting` TEXT CHECK (`ud_stock_posting` IN (`'321'`, `'344'`, `'349'`, NULL))
   - `ud_decided_by_id` INTEGER REFERENCES `users(id)`
   - `ud_decided_by_name` TEXT
   - `ud_decided_at` TEXT
   - `stock_consumed_quantity` REAL NOT NULL DEFAULT 0 CHECK (`stock_consumed_quantity` >= 0)
   - `force_completed` INTEGER NOT NULL DEFAULT 0 CHECK (`force_completed` IN (0, 1))
   - `force_complete_reason` TEXT

4. **Extend `test_specifications` & `sample_tests`:**
   - `is_mandatory` INTEGER NOT NULL DEFAULT 1 CHECK (`is_mandatory` IN (0, 1)) (Assay, Identity, Sterility, Endotoxins, Bioburden, Dissolution = `1`; optional informational/supplementary tests = `0`)
   - Extend `sample_tests.status` CHECK to include `'Force-Completed'`.

5. **New Table: `change_controls`** (Change Control records capable of blocking batch release)
   - `id` INTEGER PRIMARY KEY AUTOINCREMENT
   - `cc_code` TEXT UNIQUE NOT NULL (e.g., `CC-2026-004`)
   - `title` TEXT NOT NULL
   - `description` TEXT NOT NULL
   - `product_name` TEXT
   - `batch_number` TEXT
   - `rabs_unit_id` INTEGER REFERENCES `rabs_units(id)`
   - `blocks_release` INTEGER NOT NULL DEFAULT 1 CHECK (`blocks_release` IN (0, 1))
   - `status` TEXT NOT NULL DEFAULT `'Open'` CHECK (`status` IN (`'Open'`, `'In Review'`, `'Approved'`, `'Closed'`))
   - `owner_id` INTEGER NOT NULL REFERENCES `users(id)`
   - `owner_name` TEXT NOT NULL
   - `created_at` TEXT NOT NULL
   - `closed_at` TEXT

6. **New Table: `coa_print_logs`** (Controlled CoA original & watermarked reprint ledger)
   - `id` INTEGER PRIMARY KEY AUTOINCREMENT
   - `sample_id` INTEGER NOT NULL REFERENCES `samples(id)` ON DELETE CASCADE
   - `coa_number` TEXT NOT NULL
   - `copy_number` INTEGER NOT NULL CHECK (`copy_number` >= 1)
   - `watermark_label` TEXT NOT NULL (`'ORIGINAL — CONTROLLED'` for `#1`; `'COPY #2 — CONTROLLED REPRINT'`, etc.)
   - `printed_by_id` INTEGER NOT NULL REFERENCES `users(id)`
   - `printed_by_name` TEXT NOT NULL
   - `printed_by_role` TEXT NOT NULL
   - `reason` TEXT NOT NULL
   - `printed_at` TEXT NOT NULL
   - `document_hash` TEXT NOT NULL (SHA-256 of CoA payload + copy_number + timestamp)

7. **New Table: `sap_stock_consumptions`** (Tracks SAP MM `261` / `601` consumption against released lots)
   - `id` INTEGER PRIMARY KEY AUTOINCREMENT
   - `lot_id` INTEGER NOT NULL REFERENCES `sap_inspection_lots(id)` ON DELETE CASCADE
   - `material_document` TEXT UNIQUE NOT NULL
   - `movement_type` TEXT NOT NULL CHECK (`movement_type` IN (`'261'`, `'601'`))
   - `quantity` REAL NOT NULL CHECK (`quantity` > 0)
   - `unit` TEXT NOT NULL
   - `consumed_at` TEXT NOT NULL
   - `recorded_by_name` TEXT NOT NULL

### Detailed Business & Hard-Stop Rules

1. **Dual E-Signature Stage 1 — QC Technical Review (`POST /api/samples/:id/qc-review`):**
   - Allowed roles: `QC_REVIEWER` (all lots), `QA_MANAGER` (non-sterile lots only; still cannot act as Stage 2 on same lot).
   - Requires password re-authentication (`verifyUserPassword`) + `reason` (≥ 5 chars).
   - **SoD-04 Check:** Signer MUST NOT have `analyst_id === req.user.id` on any `sample_tests` row for this sample (`403`).
   - **MIC Completeness Check:** All mandatory tests (`is_mandatory = 1`) MUST be `'Verified'` (or have no unverified mandatory results unless flagged for QA/QP force-completion of optional tests); zero active non-invalidated `'Fail'` results may be approved as passing review.
   - Writes `qc_review_status = 'Reviewed'`, `qc_reviewed_by_id`, `qc_reviewed_by_name`, `qc_reviewed_at`, appends `e_signatures` (`meaning = 'Stage 1: QC Technical Review Approved'`), and logs `QC_TECHNICAL_REVIEW_SIGNED`.

2. **Comprehensive Release-Readiness & Hold Gate Engine (`evaluateBatchReleaseHolds(sampleId, lotId)`):**
   Before allowing Stage 2 Usage Decision **`A1` (`321 Unrestricted`)** or CoA Release, evaluate ALL 9 hard-stop gates and return structured blocking reasons (HTTP `400` or `409`):
   - **Gate 1 — Stage 1 QC Review Missing:** `sample.qc_review_status !== 'Reviewed'` → block (`UD_BLOCKED_MISSING_QC_REVIEW`).
   - **Gate 2 — Dual-Sign SoD Violation (`SoD-03` & `SoD-04`):** `req.user.id === sample.qc_reviewed_by_id` OR `req.user.id` is an `analyst_id` on any test of the sample → block HTTP `403`.
   - **Gate 3 — Sterile/RABS QP Authority Check:** If `sample.is_sterile === 1` OR `lot.is_sterile === 1` OR linked `rabs_batch_runs` exists for `batch_number`: `req.user.role` MUST be `'QP_APPROVER'` (even `QA_MANAGER` returns HTTP `403` `UD_BLOCKED_QP_REQUIRED_FOR_STERILE`!).
   - **Gate 4 — Open Mandatory MICs / Unverified Results / Unresolved Failing Tests:**
     - If any non-invalidated test has `pass_fail === 'Fail'` → block `A1` release (`UD_BLOCKED_UNRESOLVED_FAILING_TEST`).
     - If any `is_mandatory === 1` test has `status !== 'Verified'` → **block unconditionally** even if `force_complete = true` (`UD_FORCE_COMPLETE_MANDATORY_BLOCKED`).
     - If any `is_mandatory === 0` test has `status !== 'Verified'`: block UNLESS `force_complete = true` AND `force_complete_reason` (≥ 15 chars) is provided by `QP_APPROVER`/`QA_MANAGER`, which marks those optional tests `'Force-Completed'`.
   - **Gate 5 — Active Investigation Holds (OOS / OOT / Deviation / CAPA):** Any row in `investigations` linked to `related_sample_id` OR matching the batch/RABS run with `status !== 'Closed'` → block (`UD_BLOCKED_OPEN_INVESTIGATION`).
   - **Gate 6 — Active Change Control Hold:** Any row in `change_controls` with `blocks_release = 1` AND `status !== 'Closed'` matching `product_name`, `batch_number`, or linked `rabs_unit_id` → block (`UD_BLOCKED_OPEN_CHANGE_CONTROL`).
   - **Gate 7 — RABS Line Clearance & Door Breach Hold (US-002):** If a `rabs_batch_runs` record exists for `batch_number` and `line_clearance_status !== 'Completed'` OR linked `rabs_units.status === 'Locked - Deviation'` → block (`UD_BLOCKED_RABS_NOT_CLEARED_OR_BREACHED`).
   - **Gate 8 — RABS Glove Integrity & EM Excursion Hold (US-003 & US-004):** Any `'Fail'` glove leak test on the batch's RABS run OR any `'Action'` EM reading on the batch/run without a closed Deviation + documented `species_identification` → block (`UD_BLOCKED_RABS_GLOVE_OR_EM_HOLD`).
   - **Gate 9 — RABS APS Qualification & SAP Reversal Hold (US-008 & US-001):** If the batch's RABS unit lacks a valid passing APS qualification covering the run date OR linked SAP lot has `sap_status IN ('REVERSED', 'CANCELLED')` → block (`UD_BLOCKED_APS_OR_SAP_REVERSED`).

3. **Stage 2 Usage Decision Stock Postings (`POST /api/sap-lots/:id/usage-decision`):**
   - `ud_code = 'A1'` (`321` Unrestricted): Runs all 9 hold gates; if all pass, transitions `sap_status = 'UD_POSTED'`, `ud_stock_posting = '321'`, `sample.status = 'Released'`, generates `coa_number`, sets `coa_status = 'Active'`, `coa_print_count = 1`, inserts `coa_print_logs` (`copy_number = 1`, `'ORIGINAL — CONTROLLED'`), records Stage 2 `e_signatures` (`meaning = 'Stage 2: Final QA/QP Usage Decision A1 (321 Unrestricted) & CoA Released'`), and queues `USAGE_DECISION` in `sap_outbound_queue`.
   - `ud_code = 'R1'` (`344` Blocked): Permitted even when holds/OOS exist (rejection is how QA/QP dispositions a failed batch!), still enforces Stage 2 RBAC + password e-sign + SoD; sets `sap_status = 'UD_POSTED'`, `ud_stock_posting = '344'`, `sample.status = 'Rejected'`, NO CoA issued, queues `USAGE_DECISION` (`344`).
   - `ud_code = 'Q1'` (`349` Return to QI): Returns batch to inspection hold (`sap_status = 'INSP'`, `ud_stock_posting = '349'`, `sample.status = 'Quarantined'`), queues `USAGE_DECISION` (`349`).

4. **UD Reversal Hard-Stop (`POST /api/sap-lots/:id/usage-decision/reverse`):**
   - Requires `QP_APPROVER` (sterile) or `QA_MANAGER`/`QP_APPROVER` (non-sterile) with password e-sign + `reason` (≥ 15 chars).
   - **Hard-Stop HTTP `409 Conflict` (`UD_REVERSAL_BLOCKED_STOCK_CONSUMED`):** If `lot.stock_consumed_quantity > 0` (i.e. SAP MM `261` Production Issue or `601` Delivery Goods Issue already consumed any quantity of the batch), reversal is strictly forbidden!
   - If `stock_consumed_quantity === 0`: resets `ud_code = null`, `ud_stock_posting = null`, `sap_status = 'INSP'`, `sample.status = 'Pending QA'`, sets `sample.coa_status = 'Revoked'`, records `e_signatures` (`meaning = 'SAP Usage Decision Reversed'`), and logs `UD_REVERSED`.

5. **Controlled Watermarked CoA Reprinting (`POST /api/samples/:id/coa/reprint`):**
   - Allowed roles: `QP_APPROVER`, `QA_MANAGER`, `QC_REVIEWER`.
   - Requires `reason` (≥ 10 chars, e.g., `"Customer regulatory filing copy requested by EU distributor"`).
   - **Hard-Stop HTTP `400`/`409`:** Blocked if `sample.status !== 'Released'`, `sample.coa_status !== 'Active'`, OR if any post-release open `Critical`/`Major` Deviation or Change Control hold exists for the batch!
   - Atomically increments `sample.coa_print_count`, inserts a new immutable `coa_print_logs` row with `watermark_label = 'COPY #<N> — CONTROLLED REPRINT'` and SHA-256 `document_hash`, and logs `COA_REPRINTED`.

---

## Edge-Case Handling Matrix

| # | Edge Case | Detection Condition | System Enforcement / Hard-Stop | Audit & SAP/LIMS Impact |
| :--- | :--- | :--- | :--- | :--- |
| 1 | **`ADMIN` Attempting Final Batch Release** | `req.user.role === 'ADMIN'` calls Stage 1 or Stage 2 release | **Hard-Stop HTTP `403`**: System Admins cannot bypass GxP release independence (`SoD-06`) | Audit `UD_SOD_ADMIN_PROHIBITED` |
| 2 | **Same User Signing Both Stage 1 & Stage 2** | `req.user.id === sample.qc_reviewed_by_id` on Stage 2 UD | **Hard-Stop HTTP `403`**: Dual E-Sign requires two distinct qualified individuals (`SoD-03`) | Audit `UD_SOD_DUAL_SIGN_CONFLICT` |
| 3 | **`QA_MANAGER` Attempting Final Release of Sterile/RABS Batch** | `is_sterile = 1` (or linked RABS run) and `req.user.role = 'QA_MANAGER'` | **Hard-Stop HTTP `403`**: EU GMP Annex 16 mandates `QP_APPROVER` for sterile batch release | Audit `UD_BLOCKED_QP_REQUIRED_FOR_STERILE` |
| 4 | **Force-Complete Attempt on Mandatory Critical MIC** | `force_complete = true` while `Assay` or `Sterility` (`is_mandatory = 1`) is still `Assigned`/`Submitted` | **Hard-Stop HTTP `400`**: mandatory MICs can never be force-completed | Audit `UD_FORCE_COMPLETE_MANDATORY_BLOCKED` |
| 5 | **Release Attempt with Active OOS / Deviation / CAPA / Change Control / RABS / EM / Glove / APS Hold** | Any of Gates 5–9 fails when posting `ud_code = 'A1'` (`321`) | **Hard-Stop HTTP `409`** returning exact array of blocking hold codes & record IDs | Audit `UD_RELEASE_BLOCKED_ACTIVE_HOLDS` |
| 6 | **UD Reversal After Stock Consumption (`261`/`601`)** | `lot.stock_consumed_quantity > 0` on `/usage-decision/reverse` | **Hard-Stop HTTP `409`**: SAP QM forbids UD reversal once stock is issued/consumed | Audit `UD_REVERSAL_BLOCKED_STOCK_CONSUMED` |
| 7 | **CoA Reprint on Revoked, Unreleased, or Post-Release Hold Batch** | `coa_status !== 'Active'` or active Critical Deviation opened after release | **Hard-Stop HTTP `409`**: controlled CoA printing locked | Audit `COA_REPRINT_BLOCKED` |
| 8 | **Admin Attempting Self-Deactivation or Invalid Role Assignment** | `ADMIN` tries `PATCH /api/users/:selfId { active: false }` or unknown role enum | **Hard-Stop HTTP `400`**: cannot lock out active admin or assign non-GxP role | Audit `USER_ADMIN_BLOCKED` |

---

## 21 CFR Part 11 / EU Annex 11 Audit & E-Signature Rules
- Stage 1 QC Review, Stage 2 Usage Decision (`A1`/`R1`/`Q1`), Force-Completion, and UD Reversal ALL require live password re-authentication (`verifyUserPassword`), writing tamper-evident SHA-256 entries into BOTH `e_signatures` and `audit_logs`.
- All RBAC/SoD `403` denials on critical endpoints (QC verify, RABS clearance, OOS authorization, Stage 1/2 release, UD reversal) log a security audit entry in `audit_logs`.
- User creation, role changes, and activation/deactivation (`ADMIN` only) require a `reason` and log `before_json`/`after_json` in `audit_logs`.

## UI & Workflow Requirements
- **RBAC Role Switcher / Demo Login & User Administration View:** Display all 8 GxP roles with clear department/SoD badges on the Login screen (quick-fill demo credentials for testing all 8 personas) and an **RBAC & Users** management panel (visible to `ADMIN` for provisioning, read-only role matrix visible to Auditors/QA).
- **Batch Release Readiness & Dual E-Sign Usage Decision Drawer:** Show live 9-Gate Release Readiness Checklist (Green/Red per gate: QC Review, SoD, QP Authority, MICs, Investigations, Change Controls, RABS Clearance, RABS Gloves/EM, APS/SAP), Stage 1 `QC_REVIEWER` E-Sign button, Stage 2 `QA_MANAGER`/`QP_APPROVER` Usage Decision modal (`A1/321`, `R1/344`, `Q1/349` + Force-Complete toggle for optional MICs), UD Reversal button (disabled with lock tooltip if stock consumed), and **Controlled CoA Viewer** displaying live `ORIGINAL — CONTROLLED` / `COPY #N — CONTROLLED REPRINT` watermark + print history ledger.
