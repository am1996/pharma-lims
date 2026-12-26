# US-009: ICH Q1A(R2) Stability Pull Windows, Chamber Qualification Gates, OOT Slope Auto-Escalation & SAP Shelf-Life Linkage

## Metadata
- **Story ID:** `US-009`
- **Slug:** `stability-pull-windows-shelf-life-oot`
- **Status:** `READY FOR DEV`
- **Regulatory Scope:** ICH Q1A(R2) (Stability Testing), ICH Q1E (Statistical Evaluation of Stability Data), FDA 21 CFR §211.166, 21 CFR Part 11, EU GMP Annex 11, ALCOA+
- **Persona:** Stability Coordinator / QC Analytical Chemist / QC Technical Reviewer / QA Compliance Manager / Qualified Person

## User Story
**As a** Stability Coordinator, QC Analytical Chemist, and QA Compliance Manager,  
**I want** PharmaLIMS to enforce ICH Q1A(R2) stability pull windows (`±3 days` for accelerated or `≤ 3M` timepoints, `±7 days` for `≥ 6M` long-term/intermediate timepoints), verify that the assigned stability chamber has an active IQ/OQ/PQ qualification and current calibration/PM before allowing study enrollment or sample pulls, require a QA/QP e-signed Deviation gate for any out-of-window (early or late) pull, automatically compute degradation slope and significant-change Out-of-Trend (OOT) projections against `T0` to auto-escalate adverse trends into OOT/OOS investigations, and synchronize QA/QP-approved shelf-life or re-inspection date updates directly to SAP Batch Management (`BAPI_BATCH_CHANGE`),  
**So that** shelf-life commitments remain statistically defensible, chamber excursions or missed pull windows are never concealed, and SAP batch expiry dates stay tightly synchronized with validated stability data.

---

## System of Record & Integration Triggers

| Domain | System of Record | Interface / Trigger Mechanism | Direction |
| :--- | :--- | :--- | :--- |
| Stability Protocols, Pull Windows & Trend Calculations | **PharmaLIMS (Stability Module)** | REST `POST /api/stability/studies`, `POST /api/stability/pulls/:id/pull`, `PATCH /api/stability/pulls/:id/result`, `GET /api/stability/studies/:id/trend` | QC / QA → LIMS |
| Stability Chamber Qualification & Calibration Status | **PharmaLIMS Equipment Module / EMS** | Internal FK check against `equipment` (`category = 'Stability Chamber'`) & `equipment_logs` (`Qualification (IQ/OQ/PQ)`) | Internal Hard-Stop |
| Stability Pull Sample Login & MIC Assignment | **PharmaLIMS Samples & QC Module** | Auto-creates `Stability` sample in `samples` with custody event from chamber & assigned product MICs (`sample_tests`) | Internal Transaction |
| Batch Shelf-Life / Re-Inspection Date Update | **PharmaLIMS → SAP BM / SAP QM** | REST `POST /api/stability/studies/:id/shelf-life-update` → updates `sap_inspection_lots` and enqueues `BATCH_SHELF_LIFE_UPDATE` (`BAPI_BATCH_CHANGE` / `MSC2N`) in `sap_outbound_queue` | LIMS → SAP BM/QM |

---

## Data Schema & Validation Rules

### Schema Extensions (`server/db.ts`)

1. **Extend `stability_studies` (additive columns):**
   - `study_type` TEXT NOT NULL DEFAULT `'Long-Term'` CHECK (`study_type` IN (`'Long-Term'`, `'Intermediate'`, `'Accelerated'`, `'Photostability'`, `'In-Use'`))
   - `chamber_equipment_id` INTEGER REFERENCES `equipment(id)`
   - `sap_lot_id` INTEGER REFERENCES `sap_inspection_lots(id)`
   - `oot_slope_threshold_pct_per_month` REAL NOT NULL DEFAULT 0.45 (negative degradation slope ceiling in `% LC / month`)
   - `oot_drop_from_t0_threshold_pct` REAL NOT NULL DEFAULT 3.0 (ICH Q1A(R2) significant change drop from `T0`)
   - `approved_shelf_life_months` INTEGER NOT NULL DEFAULT 24

2. **Extend `stability_pulls` (additive columns):**
   - `window_days` INTEGER NOT NULL DEFAULT 7 (`3` for `timepoint_months <= 3` or `study_type = 'Accelerated'`; `7` for `timepoint_months >= 6` Long-Term/Intermediate)
   - `window_start_date` TEXT (ISO `YYYY-MM-DD`: `scheduled_date - window_days`)
   - `window_end_date` TEXT (ISO `YYYY-MM-DD`: `scheduled_date + window_days`)
   - `is_out_of_window` INTEGER NOT NULL DEFAULT 0 CHECK (`is_out_of_window` IN (0, 1))
   - `out_of_window_days` INTEGER NOT NULL DEFAULT 0 (negative = early days, positive = late days)
   - `deviation_id` INTEGER REFERENCES `investigations(id)`
   - `deviation_approved_by` TEXT
   - `oot_flagged` INTEGER NOT NULL DEFAULT 0 CHECK (`oot_flagged` IN (0, 1))
   - `computed_slope_pct_per_month` REAL
   - `projected_end_assay` REAL (linear projection at `study.duration_months`)
   - `oot_investigation_id` INTEGER REFERENCES `investigations(id)`

3. **New Table: `stability_shelf_life_updates`**
   - `id` INTEGER PRIMARY KEY AUTOINCREMENT
   - `study_id` INTEGER NOT NULL REFERENCES `stability_studies(id)` ON DELETE CASCADE
   - `batch_number` TEXT NOT NULL
   - `sap_lot_id` INTEGER REFERENCES `sap_inspection_lots(id)`
   - `previous_expiry_date` TEXT NOT NULL
   - `proposed_expiry_date` TEXT NOT NULL
   - `previous_reinspection_date` TEXT
   - `proposed_reinspection_date` TEXT
   - `action_type` TEXT NOT NULL CHECK (`action_type` IN (`'EXTENSION'`, `'TRUNCATION'`, `'RETEST_UPDATE'`))
   - `statistical_justification` TEXT NOT NULL
   - `approved_by_id` INTEGER NOT NULL REFERENCES `users(id)`
   - `approved_by_name` TEXT NOT NULL
   - `approved_at` TEXT NOT NULL
   - `sap_queue_id` INTEGER REFERENCES `sap_outbound_queue(id)`

4. **Extend `sap_outbound_queue.message_type` CHECK constraint:**
   - Support `'PARTIAL_RESULT'`, `'FULL_RESULT'`, `'USAGE_DECISION'`, `'BATCH_SHELF_LIFE_UPDATE'`.

### Validation & Hard-Stop Rules

1. **Deterministic ICH Q1A(R2) Pull Window Rules:**
   - When creating a stability study or scheduling pulls:
     - If `study_type === 'Accelerated'` OR `timepoint_months <= 3`: `window_days = 3`.
     - Otherwise (`Long-Term` / `Intermediate` with `timepoint_months >= 6`): `window_days = 7`.
     - Compute `window_start_date = scheduled_date - window_days` and `window_end_date = scheduled_date + window_days`.

2. **Stability Chamber Qualification Hard-Stop:**
   - Before enrolling a study (`POST /api/stability/studies`) OR pulling any timepoint (`POST /api/stability/pulls/:id/pull`), validate `chamber_equipment_id`:
     - Equipment MUST have `category === 'Stability Chamber'`.
     - Equipment MUST have `status === 'Operational'` (block if `'Out of Service'` or `'In Maintenance'`).
     - `next_calibration_due >= today` AND `next_pm_due >= today`.
     - `equipment_logs` MUST contain at least one `log_type === 'Qualification (IQ/OQ/PQ)'` record with `result IN ('Pass', 'Pass with Adjustment')` whose `next_due_date` (if set) is `>= today`.
     - Any failure → **Hard-Stop HTTP `400`** (`STABILITY_BLOCKED_CHAMBER_UNQUALIFIED`).

3. **Out-of-Window Pull Deviation Gate (`POST /api/stability/pulls/:id/pull`):**
   - Compare `pull_date` (default: today UTC) against `[window_start_date, window_end_date]`:
     - **Within Window:** `ANALYST`, `MICROBIOLOGIST`, `QC_REVIEWER`, `QA_MANAGER` may pull directly; auto-creates linked `Stability` sample (`samples`), assigns product specs, records custody event from chamber to lab bench, and transitions pull to `'Pulled'`.
     - **Out of Window (`pull_date < window_start_date` OR `pull_date > window_end_date`):**
       - **Hard-Stop HTTP `400`** (`STABILITY_PULL_OUT_OF_WINDOW_BLOCKED`) if submitted without QA/QP Deviation authorization!
       - Execution of an out-of-window pull requires **`QA_MANAGER` or `QP_APPROVER`** with valid password re-authentication (`verifyUserPassword`), `reason` (≥ 15 chars), and either an existing `deviation_id` or automatic creation of a **Major `Deviation`** (`Stability Pull Executed Outside ICH Window: ±X days`).
       - Records `is_out_of_window = 1`, signed `out_of_window_days`, `deviation_id`, `e_signatures` (`meaning = 'Stability Out-of-Window Pull Authorized'`), and creates the stability sample.
   - Pulling an already `Pulled`, `In Testing`, or `Completed` timepoint returns HTTP `409 Conflict`.

4. **ICH Q1E Linear Regression Slope & Significant-Change OOT/OOS Auto-Escalation:**
   - When `assay_result` is recorded on a pull (`PATCH /api/stability/pulls/:id/result` or propagated from verified Assay test on linked sample):
     - Retrieve product's Assay specification (`min_limit`, `max_limit`, default `95.0–105.0 % LC`) and study's `T0` baseline `assay_result`.
     - Compute Ordinary Least Squares (OLS) linear regression slope `m` (`% LC / month`) across all completed/tested pulls `(x = timepoint_months, y = assay_result)` and projected assay at `study.duration_months`: `projected_end_assay = intercept + m * duration_months`.
     - **OOS Hard-Escalation:** If `assay_result < min_limit` OR `assay_result > max_limit`:
       - Auto-open **Critical `OOS`** investigation (`status = 'Phase I Lab Review'`), set `stability_studies.status = 'On Hold'`, and quarantine linked sample.
     - **OOT Auto-Escalation (within spec, adverse trend):** If within spec, check:
       1. `computed_slope_pct_per_month <= -study.oot_slope_threshold_pct_per_month` (rapid potency loss), OR
       2. `(t0_assay - assay_result) >= study.oot_drop_from_t0_threshold_pct` (ICH Q1A(R2) significant drop from baseline), OR
       3. `projected_end_assay < min_limit` (shelf-life trajectory breach before study completion).
       - If ANY condition holds: set `oot_flagged = 1`, automatically open a **Major `OOT`** investigation in `investigations` (unless already open for that pull), store `oot_investigation_id`, and log `STABILITY_OOT_SLOPE_ESCALATED`.

5. **SAP Batch Shelf-Life / Re-Inspection Linkage (`POST /api/stability/studies/:id/shelf-life-update`):**
   - Restricted to **`QA_MANAGER` or `QP_APPROVER`** with password re-authentication (`e_signatures`, `meaning = 'Stability Shelf-Life Update Approved'`).
   - Requires `statistical_justification` (≥ 15 chars).
   - **Hard-Stop HTTP `400` (`STABILITY_SHELF_LIFE_EXT_BLOCKED_OOT`):** Shelf-life **`EXTENSION`** (`proposed_expiry_date > previous_expiry_date`) is STRICTLY BLOCKED if the study has ANY open `OOS` or `OOT` investigation, any `oot_flagged = 1` unresolved pull, or `study.status === 'On Hold'`.
   - **`TRUNCATION`** (shortening shelf-life due to adverse stability trend) is permitted even when OOT/OOS is open (patient safety priority!).
   - Atomically writes `stability_shelf_life_updates`, updates `sap_inspection_lots.shelf_life_expiry_date` / `reinspection_date` (if linked), and queues `BATCH_SHELF_LIFE_UPDATE` in `sap_outbound_queue`.

---

## RBAC Role & Segregation-of-Duties Matrix (Aligned with US-010 Master Registry)

| Capability / Endpoint | `ADMIN` | `PRODUCTION_OPERATOR` | `ANALYST` | `MICROBIOLOGIST` | `QC_REVIEWER` | `QA_MANAGER` | `QP_APPROVER` | `VIEWER` |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| View Studies, Pull Windows & Trend Plots (`GET`) | Allow | Allow | Allow | Allow | Allow | Allow | Allow | Allow |
| Register Stability Study Protocol (`POST /api/stability/studies`) | Allow | **403** | **403** | **403** | Allow | Allow | **403** | **403** |
| Execute In-Window Stability Pull (`POST /api/stability/pulls/:id/pull`) | **403** | **403** | Allow | Allow | Allow | Allow | **403** | **403** |
| Authorize Out-of-Window Pull + Deviation (`POST .../pull` with E-Sign) | **403** | **403** | **403** | **403** | **403** | **Allow (E-Sign)** | **Allow (E-Sign)** | **403** |
| Record Pull Assay Result & Trigger Slope/OOT Check (`PATCH .../result`) | **403** | **403** | Allow | Allow | **403** | **403** | **403** | **403** |
| Approve SAP Shelf-Life / Re-Inspection Update (`POST .../shelf-life-update`) | **403** | **403** | **403** | **403** | **403** | **Allow (E-Sign)** | **Allow (E-Sign)** | **403** |

*SoD Rule:* The QA/QP approver authorizing an out-of-window pull or SAP shelf-life update CANNOT be the same user who recorded the stability analytical result (`ANALYST`/`MICROBIOLOGIST`). `ADMIN` cannot execute pulls, enter stability results, or approve SAP shelf-life changes.

---

## Edge-Case Handling Matrix

| # | Edge Case | Detection Condition | System Enforcement / Hard-Stop | Audit & SAP/LIMS Impact |
| :--- | :--- | :--- | :--- | :--- |
| 1 | **Early Pull Before Window Opens** | `pull_date < window_start_date` (e.g., 5 days early on T3M `±3d` window) | **Hard-Stop HTTP `400`** unless `QA_MANAGER`/`QP_APPROVER` e-signs Deviation waiver | Audit `STABILITY_PULL_OUT_OF_WINDOW_BLOCKED` or `STABILITY_PULL_OOW_AUTHORIZED` |
| 2 | **Late Pull Past Window Close** | `pull_date > window_end_date` (e.g., 10 days late on T12M `±7d` window) | **Hard-Stop HTTP `400`** unless `QA_MANAGER`/`QP_APPROVER` e-signs Deviation waiver; auto-opens Major `Deviation` | Audit `STABILITY_PULL_OOW_AUTHORIZED`; linked to batch record |
| 3 | **Unqualified or Out-of-Calibration Stability Chamber** | `chamber.status !== 'Operational'`, overdue cal/PM, or missing passing `Qualification (IQ/OQ/PQ)` log | **Hard-Stop HTTP `400`**: block study enrollment and pull execution | Audit `STABILITY_BLOCKED_CHAMBER_UNQUALIFIED` |
| 4 | **Within-Spec Assay with Steep Degradation Slope (OOT)** | `assay_result = 96.2%` (spec `95–105%`), `T0 = 99.8%` (`drop = 3.6% ≥ 3.0%` or slope exceeds threshold) | Flag `oot_flagged = 1`, auto-open Major `OOT` investigation with regression slope & projected expiry | Audit `STABILITY_OOT_SLOPE_ESCALATED` |
| 5 | **OOS Assay on Stability Timepoint** | `assay_result = 93.8%` (`< 95.0%` min spec) | Auto-open Critical `OOS`, set study `status = 'On Hold'`, quarantine stability sample | Audit `STABILITY_OOS_STUDY_HOLD` |
| 6 | **Shelf-Life Extension Attempted During Open OOT/OOS** | `action_type = 'EXTENSION'` while open OOT/OOS exists on study | **Hard-Stop HTTP `400`**: cannot extend batch expiry with unresolved stability trend | Audit `STABILITY_SHELF_LIFE_EXT_BLOCKED_OOT` |
| 7 | **Shelf-Life Truncation During Open OOT/OOS** | `action_type = 'TRUNCATION'` (`proposed_expiry_date < previous_expiry_date`) | **Allowed** with QA/QP e-sign; immediately updates SAP lot expiry & queues `BAPI_BATCH_CHANGE` | Audit `STABILITY_SHELF_LIFE_TRUNCATED` |
| 8 | **Duplicate Pull Execution on Same Timepoint** | Pull already in `Pulled` / `In Testing` / `Completed` status | **Hard-Stop HTTP `409`**: prevent duplicate sample creation for single timepoint | No duplicate sample created |

---

## 21 CFR Part 11 / EU Annex 11 Audit & E-Signature Rules
- Every stability study creation, pull execution, out-of-window authorization, regression OOT flag, and SAP shelf-life update logs an immutable SHA-256 hash-chained entry in `audit_logs` (`who`, `what`, `before_json`, `after_json`, `timestamp_utc`, `reason`).
- Out-of-window pull waivers and SAP batch shelf-life updates require password re-authentication (`verifyUserPassword`) by `QA_MANAGER` or `QP_APPROVER`, recording binding `e_signatures` entries.

## UI & Workflow Requirements
- Upgrade the **Stability Studies** view to display:
  - Chamber qualification & calibration status badge (`IQ/OQ/PQ Valid` vs `Blocked`).
  - Explicit **Pull Window (`[window_start_date .. window_end_date]`, `±3d` / `±7d`)** badges on every timepoint row, highlighting `In Window`, `Due Soon`, and `Out of Window (Deviation Required)`.
  - Linear regression slope (`% LC / month`), `T0` drop delta, projected end-of-study assay, and interactive **OOT Trend Alert** badge.
  - QA/QP E-Sign modals for **Authorize Out-of-Window Pull** and **Approve SAP Shelf-Life / Re-Inspection Update**.
