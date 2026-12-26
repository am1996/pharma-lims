# US-003: RABS Glove & Sleeve Integrity Testing (Pressure Decay / Leak Test) & Lot Impact Assessment

## Metadata
- **Story ID:** `US-003`
- **Slug:** `rabs-glove-integrity-testing`
- **Status:** `READY FOR DEV`
- **Regulatory Scope:** EU GMP Annex 1 (2022) §4.21 (Barrier Glove Integrity), FDA Aseptic Processing Guidance, 21 CFR Part 11, ALCOA+
- **Persona:** Sterile Quality Control Technician / Aseptic Production Lead / QA Microbiologist

## User Story
**As a** Sterile QC Technician and QA Microbiologist,  
**I want** PharmaLIMS to track every RABS glove/sleeve port (`GLV-PORT-01..N`) with lot/serial number, usage cycle limits, and mandatory **pre-use and post-use physical pressure-decay leak testing** plus visual inspection, block RABS batch clearance if any glove lacks a passing pre-use test or exceeds its maximum run life, and automatically trigger a **Critical Deviation and Batch/Sample Quarantine** whenever a post-use glove leak failure occurs,  
**So that** microbial ingress through compromised RABS gauntlets is prevented before filling and rigorously contained after filling.

---

## System of Record & Integration Triggers

| Domain | System of Record | Interface / Trigger Mechanism | Direction |
| :--- | :--- | :--- | :--- |
| RABS Glove/Sleeve Inventory & Port Assignment | **PharmaLIMS (RABS Module)** | REST `GET/POST /api/rabs/units/:unitId/gloves`, `POST /api/rabs/gloves/:id/replace` | Operator / QC → LIMS |
| Automated Glove Leak Tester (Pressure Decay) Results | **Glove Leak Tester (e.g., Sartorius/ATEQ) → PharmaLIMS** | REST `POST /api/rabs/gloves/:id/leak-tests` (linked to calibrated `equipment_id` leak tester) | Instrument / QC → LIMS |
| Post-Use Failure Batch Hold & SAP QM Block | **PharmaLIMS QMS → SAP QM** | Auto-opens Critical `Deviation`, quarantines batch `samples`, blocks SAP UD release (`321`) | LIMS → SAP QM |

---

## Data Schema & Validation Rules

### New SQLite Tables (`server/db.ts`)

1. **`rabs_gloves`**
   - `id` INTEGER PRIMARY KEY AUTOINCREMENT
   - `rabs_unit_id` INTEGER NOT NULL REFERENCES `rabs_units(id)` ON DELETE CASCADE
   - `port_code` TEXT NOT NULL (e.g., `GLV-L1-P01`, unique per `rabs_unit_id` for active glove)
   - `glove_serial` TEXT UNIQUE NOT NULL
   - `material` TEXT NOT NULL (e.g., `CSM Hypalon 0.4mm`, `EPDM 0.6mm`)
   - `lot_number` TEXT NOT NULL
   - `installed_at` TEXT NOT NULL
   - `expiry_date` TEXT NOT NULL
   - `max_cycles` INTEGER NOT NULL DEFAULT 10
   - `cycles_used` INTEGER NOT NULL DEFAULT 0
   - `status` TEXT NOT NULL DEFAULT `'Active'` CHECK (`status` IN (`'Active'`, `'Failed - Quarantined'`, `'Retired'`, `'Replacement Required'`))
   - `last_test_result` TEXT CHECK (`last_test_result` IN (`'Pass'`, `'Fail'`, NULL))
   - `last_tested_at` TEXT
   - `updated_at` TEXT NOT NULL

2. **`rabs_glove_leak_tests`**
   - `id` INTEGER PRIMARY KEY AUTOINCREMENT
   - `glove_id` INTEGER NOT NULL REFERENCES `rabs_gloves(id)` ON DELETE CASCADE
   - `run_id` INTEGER REFERENCES `rabs_batch_runs(id)`
   - `test_phase` TEXT NOT NULL CHECK (`test_phase` IN (`'Pre-Use'`, `'Post-Use'`, `'Periodic'`, `'Post-Replacement'`))
   - `tester_equipment_id` INTEGER NOT NULL REFERENCES `equipment(id)` (must be calibrated & `Operational`!)
   - `test_pressure_pa` REAL NOT NULL (e.g., `1000 Pa`)
   - `pressure_decay_pa` REAL NOT NULL (measured ΔP over hold period)
   - `max_allowed_decay_pa` REAL NOT NULL DEFAULT 50.0 (pass criterion: `pressure_decay_pa <= max_allowed_decay_pa`)
   - `hold_duration_sec` INTEGER NOT NULL DEFAULT 180
   - `visual_inspection` TEXT NOT NULL CHECK (`visual_inspection` IN (`'Pass'`, `'Tear / Pinhole'`, `'Discoloration / Wear'`))
   - `overall_result` TEXT NOT NULL CHECK (`overall_result` IN (`'Pass'`, `'Fail'`))
   - `tested_by_id` INTEGER NOT NULL REFERENCES `users(id)`
   - `tested_by_name` TEXT NOT NULL
   - `tested_at` TEXT NOT NULL
   - `linked_deviation_id` INTEGER REFERENCES `investigations(id)`
   - `notes` TEXT

### Validation & Hard-Stop Rules
- **Automatic Pass/Fail Computation:** `overall_result = 'Fail'` if `pressure_decay_pa > max_allowed_decay_pa` OR `visual_inspection !== 'Pass'`. Users CANNOT manually override a computed `Fail` to `Pass`.
- **Calibrated Leak Tester Hard-Stop:** `tester_equipment_id` MUST exist and have `status === 'Operational'` AND `next_calibration_due >= today`; otherwise HTTP `400` hard-stop.
- **Glove Lifecycle Hard-Stop:** If `glove.cycles_used >= glove.max_cycles` OR `glove.expiry_date < today`, block Pre-Use Pass clearance (`400`) and mark glove `'Replacement Required'`.
- **Pre-Use Failure Impact:** Sets `rabs_gloves.status = 'Failed - Quarantined'`, sets `rabs_units.status = 'Sanitization Required'`, and blocks RABS line clearance until the glove is replaced (`POST /api/rabs/gloves/:id/replace`) and passes a `'Post-Replacement'` leak test.
- **Post-Use Failure Impact (Critical Annex 1 Control):**
  - Sets `rabs_gloves.status = 'Failed - Quarantined'`.
  - Sets `rabs_units.status = 'Locked - Deviation'`.
  - Auto-creates a **Critical `Deviation`** in `investigations` linked to the batch run (`run_id`) and batch samples.
  - Automatically places ALL linked `samples` for that `batch_number` into `'Quarantined'` status with Custody Event explaining post-use RABS glove leak failure.
  - Blocks batch CoA release / SAP QM Usage Decision (`321`) until QA closes the Critical Deviation.

---

## Edge-Case Handling Matrix

| # | Edge Case | Detection Condition | System Enforcement / Hard-Stop | Audit & SAP/LIMS Impact |
| :--- | :--- | :--- | :--- | :--- |
| 1 | **Out-of-Calibration Glove Leak Tester** | `tester_equipment_id` is `Out of Service`, `In Maintenance`, or `next_calibration_due < today` | **Hard-Stop HTTP `400`**: reject leak test recording | Audit `RABS_GLOVE_TEST_BLOCKED_EQUIPMENT` |
| 2 | **Visual Tear with Passing Pressure Decay** | `pressure_decay_pa <= 50` BUT `visual_inspection = 'Tear / Pinhole'` | Force `overall_result = 'Fail'`; quarantine glove | Audit `RABS_GLOVE_FAIL_VISUAL` |
| 3 | **Glove Exceeds Max Sanitization/Run Cycles** | `cycles_used >= max_cycles` or `expiry_date < today` | Reject Pre-Use test clearance (`400`), transition glove to `Replacement Required` | Audit `RABS_GLOVE_CYCLE_LIMIT_EXCEEDED` |
| 4 | **Post-Use Leak Failure on Completed Batch** | `test_phase = 'Post-Use'` and `overall_result = 'Fail'` on a batch run | Lock RABS unit, auto-open Critical `Deviation`, quarantine all batch samples | Audit `RABS_POST_USE_GLOVE_BREACH`; blocks US-010 release |
| 5 | **Attempt to Clear RABS Run with Missing Pre-Use Glove Test** | Any active port on `rabs_unit_id` lacks a `Pre-Use` `Pass` for `run_id` | Block `POST /api/rabs/runs/:id/clear` with HTTP `400` listing untested ports | Audit `RABS_CLEARANCE_BLOCKED_GLOVE_MISSING` |
| 6 | **Glove Replacement Audit & Re-Sanitization** | `POST /api/rabs/gloves/:id/replace` executed | Retire old glove (`Retired`), install new serial at same `port_code` (`cycles_used = 0`), require new `Post-Replacement` leak test + QA sign-off | Audit `RABS_GLOVE_REPLACED` with old/new serial & lot |

---

## 21 CFR Part 11 / EU Annex 11 Audit, RBAC & E-Signature Rules
- Every glove installation, replacement, and leak test writes an immutable `audit_logs` entry (`who`, `what`, `before_json`, `after_json`, `timestamp_utc`, `reason`).
- **RBAC (Aligned with US-010 Master 8-Role Registry):**
  - **Install/Replace Gloves & Record Pressure-Decay Leak Tests:** `PRODUCTION_OPERATOR` or `MICROBIOLOGIST` ONLY (`ADMIN`, `ANALYST`, `QC_REVIEWER`, `QA_MANAGER`, `QP_APPROVER`, `VIEWER` → HTTP `403`).
  - **Close Post-Use Glove Breach Deviation & Unlock `Locked - Deviation` RABS Unit:** `QA_MANAGER` or `QP_APPROVER` ONLY with password re-authentication (`e_signatures`); `PRODUCTION_OPERATOR`, `MICROBIOLOGIST`, `ADMIN` (`SoD-06`), and `VIEWER` → HTTP `403`.

## UI & Workflow Requirements
- Inside the **RABS Aseptic Suite** view, add a **Glove Integrity Matrix** showing each port (`GLV-L1-P01..P06`), serial/lot, cycles (`cycles_used / max_cycles`), expiry date, Pre-Use status, Post-Use status, and quick buttons for **Record Leak Test** and **Replace Glove**.
