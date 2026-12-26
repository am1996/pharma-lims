# US-007: OOS/OOT Phase I Laboratory Investigation, Phase II Manufacturing Escalation & Anti-"Testing Into Compliance" Retest/Resample Caps

## Metadata
- **Story ID:** `US-007`
- **Slug:** `oos-phase-i-ii-retest-resampling-caps`
- **Status:** `READY FOR DEV`
- **Regulatory Scope:** FDA Guidance for Industry — Investigating Out-of-Specification (OOS) Test Results for Pharmaceutical Production (May 2022), EU GMP Chapter 6, 21 CFR Part 11, ALCOA+
- **Persona:** QC Laboratory Supervisor / QA Investigation Lead

## User Story
**As a** QC Laboratory Supervisor and QA Investigation Lead,  
**I want** PharmaLIMS to enforce the full FDA OOS two-phase lifecycle—automatically initiating a **Phase I Laboratory Investigation** on any `Fail` test result while preserving the original OOS data permanently, requiring documented assignable laboratory error plus QA e-signature to invalidate an OOS result in Phase I, forcing escalation to **Phase II Full Manufacturing Investigation** whenever no assignable lab error is found, and enforcing hard system caps on **retesting** (max 2 QA-authorized retests on the original sample) and **resampling** (max 1 QA-authorized resample)—  
**So that** "testing into compliance" is technically impossible and every OOS/OOT disposition is scientifically and regulatorily defensible.

---

## System of Record & Integration Triggers

| Domain | System of Record | Interface / Trigger Mechanism | Direction |
| :--- | :--- | :--- | :--- |
| OOS Detection, Phase I Lab Checklist, Retest/Resample Authorizations | **PharmaLIMS** | Auto-triggered by `PATCH /api/tests/:id/result` (`pass_fail = 'Fail'`); managed via `POST /api/investigations/:id/phase1-decision`, `POST /api/investigations/:id/authorize-retest`, `POST /api/investigations/:id/authorize-resample` | QC / QA → LIMS |
| Phase II Manufacturing Investigation & Batch Hold | **PharmaLIMS QMS ↔ SAP QM (Quality Notification `QM01`)** | Links OOS to SAP Process Order / Batch, quarantines sample, blocks SAP UD (`321`) | LIMS → SAP QM |

---

## Data Schema & Validation Rules

### Schema Extensions (`server/db.ts`)

1. **Extend `investigations`:**
   - `phase1_lab_error_found` INTEGER CHECK (`phase1_lab_error_found` IN (0, 1, NULL))
   - `phase1_assignable_cause` TEXT
   - `phase1_completed_at` TEXT
   - `phase1_approved_by` TEXT
   - `phase2_triggered_at` TEXT
   - `max_retests_allowed` INTEGER NOT NULL DEFAULT 2
   - `retests_authorized_count` INTEGER NOT NULL DEFAULT 0
   - `max_resamples_allowed` INTEGER NOT NULL DEFAULT 1
   - `resamples_authorized_count` INTEGER NOT NULL DEFAULT 0
   - `oos_final_disposition` TEXT CHECK (`oos_final_disposition` IN (`'Invalidated - Lab Error'`, `'Confirmed OOS - Batch Rejected'`, `'Confirmed OOS - Rework/CAPA'`, NULL))

2. **`oos_retest_authorizations`**
   - `id` INTEGER PRIMARY KEY AUTOINCREMENT
   - `investigation_id` INTEGER NOT NULL REFERENCES `investigations(id)` ON DELETE CASCADE
   - `authorization_type` TEXT NOT NULL CHECK (`authorization_type` IN (`'RETEST'`, `'RESAMPLE'`))
   - `sequence_number` INTEGER NOT NULL
   - `original_test_id` INTEGER NOT NULL REFERENCES `sample_tests(id)`
   - `new_test_id` INTEGER REFERENCES `sample_tests(id)`
   - `new_sample_id` INTEGER REFERENCES `samples(id)`
   - `rationale` TEXT NOT NULL
   - `authorized_by_id` INTEGER NOT NULL REFERENCES `users(id)`
   - `authorized_by_name` TEXT NOT NULL
   - `authorized_at` TEXT NOT NULL

3. **Extend `sample_tests`:**
   - `is_invalidated` INTEGER NOT NULL DEFAULT 0
   - `invalidation_reason` TEXT
   - `retest_of_test_id` INTEGER REFERENCES `sample_tests(id)`

### Validation & Hard-Stop Rules
- **Auto-OOS Opening & Immediate Sample Quarantine:**
  - Whenever `PATCH /api/tests/:id/result` produces `pass_fail === 'Fail'`, the system MUST automatically (inside the same SQLite transaction):
    1. Open an `OOS` investigation (`severity = 'Critical'`, `status = 'Phase I Lab Review'`) linked to `related_sample_id` and `related_test_id` (unless an open OOS for that exact test already exists).
    2. Move the linked sample to `'Quarantined'` with a custody event (`Auto-quarantined due to OOS result`).
- **Original Result Immutability (Anti-Overwriting):**
  - Once a `sample_tests` row has `pass_fail === 'Fail'`, `PATCH /api/tests/:id/result` MUST **block overwriting it** (`400: OOS test results are immutable; follow Phase I/II retest workflow`).
- **Phase I Decision Gate (`POST /api/investigations/:id/phase1-decision`):**
  - Requires **`QA_MANAGER` or `QP_APPROVER` ONLY** with 21 CFR Part 11 password re-authentication (`ADMIN`, `QC_REVIEWER`, `ANALYST`, `MICROBIOLOGIST`, `PRODUCTION_OPERATOR`, `VIEWER` → HTTP `403` per `SoD-06`).
  - If `lab_error_found === true`: MUST supply `assignable_cause` (≥ 15 chars) citing objective lab evidence (e.g., documented calculation error, broken volumetric flask, power outage). Marks original `sample_tests.is_invalidated = 1` (while keeping its original failing value visible!), sets `invalidation_reason`, and allows a single replacement test.
  - If `lab_error_found === false`: MUST automatically escalate investigation to `status = 'Phase II Investigation'`, set `phase2_triggered_at`, and keep the original OOS result **valid (NOT invalidated)**!
- **Strict Retest & Resample Caps (Anti-"Testing Into Compliance"):**
  - `POST /api/investigations/:id/authorize-retest`:
    - Restricted to **`QA_MANAGER` or `QP_APPROVER` ONLY** with password re-authentication (`e_signatures`).
    - **Hard-Stop HTTP `400`** if `retests_authorized_count >= max_retests_allowed` (default cap = `2`).
    - Creates a new linked `sample_tests` row (`retest_of_test_id = original_test_id`) assigned to a **different analyst** if specified, increments `retests_authorized_count`, and logs in `oos_retest_authorizations`.
  - `POST /api/investigations/:id/authorize-resample`:
    - Restricted to **`QA_MANAGER` or `QP_APPROVER` ONLY** with password re-authentication AND requires investigation to already be in `'Phase II Investigation'` with documented justification that original sample was unrepresentative or damaged.
    - **Hard-Stop HTTP `400`** if `resamples_authorized_count >= max_resamples_allowed` (default cap = `1`).
    - Creates a new child resample record in `samples` linked to the investigation and logs `OOS_RESAMPLE_AUTHORIZED`.

---

## Edge-Case Handling Matrix

| # | Edge Case | Detection Condition | System Enforcement / Hard-Stop | Audit & SAP/LIMS Impact |
| :--- | :--- | :--- | :--- | :--- |
| 1 | **Analyst Overwriting an OOS Result to a Passing Number** | `PATCH /api/tests/:id/result` called on a row with `pass_fail = 'Fail'` | **Hard-Stop HTTP `400`**: OOS results are permanently locked | Audit `OOS_RESULT_OVERWRITE_BLOCKED` |
| 2 | **Invalidating OOS Without Assignable Lab Error** | `phase1-decision` sets `lab_error_found = true` with empty/short `assignable_cause` (`< 15` chars) | **Hard-Stop HTTP `400`**: FDA OOS guidance requires documented objective assignable cause | Validation rejected |
| 3 | **3rd Retest Attempt ("Testing Into Compliance")** | `authorize-retest` called when `retests_authorized_count === 2` | **Hard-Stop HTTP `400`**: maximum retest cap reached; batch disposition must evaluate all results | Audit `OOS_RETEST_CAP_EXCEEDED` |
| 4 | **Resampling Requested During Phase I (Premature)** | `authorize-resample` called while `status !== 'Phase II Investigation'` | **Hard-Stop HTTP `400`**: resampling prohibited until Phase I is completed and Phase II justifies unrepresentative sample | Audit `OOS_RESAMPLE_BLOCKED_PHASE1` |
| 5 | **2nd Resample Attempt** | `authorize-resample` called when `resamples_authorized_count >= 1` | **Hard-Stop HTTP `400`**: maximum resample cap (1) reached | Audit `OOS_RESAMPLE_CAP_EXCEEDED` |
| 6 | **Non-QA/QP Role Attempting OOS Invalidation or Retest/Resample Authorization** | `ANALYST`, `MICROBIOLOGIST`, `QC_REVIEWER`, `PRODUCTION_OPERATOR`, `ADMIN` (`SoD-06`), or `VIEWER` calls `/phase1-decision`, `/authorize-retest`, or `/authorize-resample` | **Hard-Stop HTTP `403`**: QA/QP independence required | Audit `OOS_RBAC_DENIED` |

---

## 21 CFR Part 11 / EU Annex 11 Audit & E-Signature Rules
- Phase I invalidation/escalation, Retest authorization, Resample authorization, and final OOS closure ALL require password re-authentication (`verifyUserPassword`), recording distinct `e_signatures` entries and SHA-256 hash-chained `audit_logs`.
- Original failing `sample_tests` rows are NEVER deleted or mutated; `is_invalidated = 1` merely flags them with strikethrough + invalidation rationale in the UI and CoA review.

## UI & Workflow Requirements
- In **OOS / CAPA**, render a visual **Phase I → Phase II Progress Stepper**, show Retests Used (`0/2`) and Resamples Used (`0/1`) counters with hard-stop badges, and provide QA E-Sign modals for **Phase I Lab Decision**, **Authorize Retest**, and **Authorize Resample**.
