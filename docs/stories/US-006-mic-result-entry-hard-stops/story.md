# US-006: QC MIC Result Execution with Calculated MICs & Instrument/Reagent Hard-Stops

## Metadata
- **Story ID:** `US-006`
- **Slug:** `mic-result-entry-hard-stops`
- **Status:** `READY FOR DEV`
- **Regulatory Scope:** FDA 21 CFR Part 11, 21 CFR §211.160(b)(4) (Instrument Calibration), 21 CFR §211.194 (Lab Records & Reagent Traceability), EU GMP Annex 11, ALCOA+
- **Persona:** Senior QC Analyst / QC Laboratory Reviewer

## User Story
**As a** Senior QC Analyst and QC Reviewer,  
**I want** PharmaLIMS to enforce mandatory **GMP hard-stops** during Master Inspection Characteristic (MIC) test execution—blocking result submission if the linked instrument is `Out of Service`, `In Maintenance`, or past its calibration/PM due date, OR if any linked Reagent / Reference Standard / Micro Media is `Expired`, `Quarantined`, or has insufficient balance—while supporting **qualitative SAP QM catalog codes**, **calculated/dependent MICs** (e.g., Assay on Anhydrous Basis, Total Impurities summation), and automatic reagent ledger deduction,  
**So that** no analytical result can ever be generated using unqualified equipment or expired reference materials, and calculated specifications cannot suffer manual spreadsheet transcription errors.

---

## System of Record & Integration Triggers

| Domain | System of Record | Interface / Trigger Mechanism | Direction |
| :--- | :--- | :--- | :--- |
| Master Inspection Characteristics (Quantitative, Qualitative Catalog, Calculated) | **SAP QM ↔ PharmaLIMS** | Syncs MIC code (`VERWMERKM`), catalog group (`KATALOGART`), formula, tolerances (`TOLERANZUN`/`TOLERANZOB`) | SAP QM → LIMS |
| Test Result Capture, Instrument & Reagent Linkage | **PharmaLIMS** | REST `PATCH /api/tests/:id/result`, `POST /api/samples/:id/recalculate-mics`, `POST /api/tests/:id/verify` | QC Analyst / Reviewer → LIMS |
| Verified MIC Results Outbound | **PharmaLIMS → SAP QM** | Queues `BAPI_INSPOPER_RECORDRESULTS` / `QALITY02` payload per US-001 | LIMS → SAP QM |

---

## Data Schema & Validation Rules

### Schema Extensions (`server/db.ts`)

1. **Extend `test_specifications` and `sample_tests`:**
   - `sap_mic_code` TEXT (e.g., `MIC-ASSAY-01`, `MIC-KF-H2O`, `MIC-ASSAY-ANH`)
   - `catalog_codes_json` TEXT (JSON array of valid SAP QM qualitative codes, e.g., `["CONF","NCONF"]`)
   - `formula_expr` TEXT (for calculated/dependent MICs, e.g., `ASSAY_AS_IS / (1 - WATER_PCT / 100)` or `SUM(IMP_A, IMP_B)`)
   - `depends_on_mics_json` TEXT (JSON array of prerequisite `sap_mic_code` values)
   - `reagent_id` INTEGER REFERENCES `reagents(id)`
   - `reagent_code` TEXT
   - `reagent_qty_used` REAL

2. **`sample_test_reagents`** (supports multiple reagents/standards linked to one test execution)
   - `id` INTEGER PRIMARY KEY AUTOINCREMENT
   - `sample_test_id` INTEGER NOT NULL REFERENCES `sample_tests(id)` ON DELETE CASCADE
   - `reagent_id` INTEGER NOT NULL REFERENCES `reagents(id)`
   - `item_code` TEXT NOT NULL
   - `lot_number` TEXT NOT NULL
   - `quantity_used` REAL NOT NULL CHECK (`quantity_used` > 0)
   - `unit` TEXT NOT NULL
   - `recorded_at` TEXT NOT NULL

### Validation & Hard-Stop Rules
- **Instrument Compliance Hard-Stop (Upgrading existing `PATCH /api/tests/:id/result`):**
  - If `instrument_id` is supplied (or required by the test category), check `equipment`:
    - Block (`400`) if `status IN ('Out of Service', 'In Maintenance')`.
    - Block (`400`) if `next_calibration_due < today` (overdue calibration hard-stop even if `status` says `'Due Calibration'`).
    - Block (`400`) if `next_pm_due < today` (overdue preventive maintenance hard-stop).
    - Allow `'Due Calibration'` ONLY if `next_calibration_due >= today` (within the 14-day warning window before actual expiration), attaching a warning header/flag.
- **Reagent / Reference Standard Hard-Stop:**
  - Every `reagents_used[]` item (`{ reagent_id, quantity_used }`) passed on result entry MUST be checked:
    - Block (`400`) if `reagent.status IN ('Expired', 'Quarantined')` OR `reagent.expiry_date < today`.
    - Block (`400`) if `quantity_used > reagent.quantity` (insufficient inventory).
    - On valid submission, atomically deduct `quantity_used` from `reagents.quantity`, recompute `reagents.status`, insert into `reagent_logs` (`action = 'Consumed'`, `reference_code = sample_code`), and record in `sample_test_reagents`.
- **Qualitative Catalog Validation:**
  - When `catalog_codes_json` is defined on a Text MIC, submitted `result_text` MUST match an allowed catalog code (`400` otherwise).
- **Calculated / Dependent MIC Auto-Evaluation:**
  - A calculated MIC (with non-null `formula_expr`) CANNOT be manually typed by an analyst (`400` if manually overridden).
  - Once all prerequisite `depends_on_mics_json` tests on the same sample are `Submitted` or `Verified`, the server automatically computes the formula using a strict safe math parser (no `eval()`!), stores `result_numeric` rounded to 2 decimal places, evaluates Pass/Fail against `min_limit`/`max_limit`, and logs `TEST_CALCULATED_MIC_COMPUTED`.
- **RBAC & Segregation of Duties (Aligned with US-010 Master 8-Role Registry):**
  - **Enter QC MIC Test Results & Consume Reagents (`PATCH /api/tests/:id/result`):** `ANALYST` or `MICROBIOLOGIST` ONLY (`PRODUCTION_OPERATOR`, `QC_REVIEWER`, `QA_MANAGER`, `QP_APPROVER`, `ADMIN`, `VIEWER` → HTTP `403`, enforcing `SoD-05`, `SoD-06`, `SoD-07`).
  - **4-Eyes Peer Verification (`POST /api/tests/:id/verify`):** `QC_REVIEWER` or `QA_MANAGER` ONLY, AND strictly **`req.user.id !== test.analyst_id`** (`SoD-01`)! Self-verification MUST return HTTP `403` (`TEST_SOD_SELF_VERIFY_BLOCKED`). `ANALYST`, `MICROBIOLOGIST`, `PRODUCTION_OPERATOR`, `QP_APPROVER`, `ADMIN`, and `VIEWER` → HTTP `403`.

---

## Edge-Case Handling Matrix

| # | Edge Case | Detection Condition | System Enforcement / Hard-Stop | Audit & SAP/LIMS Impact |
| :--- | :--- | :--- | :--- | :--- |
| 1 | **Overdue Instrument Calibration (`next_calibration_due < today`)** | Instrument status is `Due Calibration` AND due date has passed (e.g., `PH-03`) | **Hard-Stop HTTP `400`**: reject result submission | Audit `TEST_BLOCKED_CALIBRATION_OVERDUE` |
| 2 | **Instrument in Maintenance (`DIS-01`) or Overdue PM** | `status = 'In Maintenance'` or `next_pm_due < today` | **Hard-Stop HTTP `400`**: reject result submission | Audit `TEST_BLOCKED_MAINTENANCE_DUE` |
| 3 | **Expired or Quarantined Reagent / Reference Standard (`RGT-0141`)** | `reagent.expiry_date < today` or `status IN ('Expired','Quarantined')` | **Hard-Stop HTTP `400`**: reject result & zero inventory deducted | Audit `TEST_BLOCKED_REAGENT_INVALID` |
| 4 | **Manual Override of Calculated MIC** | Client attempts to post `result_numeric` directly on a test with `formula_expr` | **Hard-Stop HTTP `400`**: calculated MICs are system-derived only | Audit `TEST_BLOCKED_MANUAL_CALC_OVERRIDE` |
| 5 | **Self-Verification of Own QC Result** | `req.user.id === test.analyst_id` on `POST /api/tests/:id/verify` | **Hard-Stop HTTP `403`**: 4-eyes Segregation of Duties required | Audit `TEST_SOD_SELF_VERIFY_BLOCKED` |
| 6 | **Modification of Result Without Reason** | Result already existed (`test.result_numeric !== null`) and is modified without `reason` (≥ 5 chars) | **Hard-Stop HTTP `400`**: 21 CFR Part 11 requires mandatory reason-for-change on any re-entry | Preserves `before_json` / `after_json` in `audit_logs` |

---

## 21 CFR Part 11 / EU Annex 11 Audit, RBAC & E-Signature Rules
- All hard-stop rejections, result entries, reagent deductions, calculated MIC evaluations, and independent peer verifications are immutably logged in `audit_logs`.
- Editing any previously submitted result requires an explicit `reason` (≥ 5 chars) and writes full `before_json` and `after_json`.
- `VIEWER`, `PRODUCTION_OPERATOR`, `ADMIN`, and `QP_APPROVER` are blocked (`403`) from entering QC MIC test results and performing peer verification.

## UI & Workflow Requirements
- In **QC Testing & Specs**, add a Reagent/Standard picker alongside the Instrument picker in the result entry modal, visibly flagging expired/quarantined reagents and overdue-calibration instruments as disabled/blocked with clear tooltips.
- Render Calculated MICs with a lock/formula badge showing their live dependency status and auto-calculated value.
