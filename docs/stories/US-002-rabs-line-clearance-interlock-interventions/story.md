# US-002: RABS Pre-Batch Line Clearance, Sanitization/VHP Cycle, Door Interlock & Aseptic Intervention Logging

## Metadata
- **Story ID:** `US-002`
- **Slug:** `rabs-line-clearance-interlock-interventions`
- **Status:** `READY FOR DEV`
- **Regulatory Scope:** EU GMP Annex 1 (2022) §§4.18–4.22, FDA Aseptic Processing Guidance, 21 CFR Part 11, EU Annex 11, ALCOA+
- **Persona:** Sterile Production Supervisor / Aseptic Filling Operator / QA Aseptic Specialist

## User Story
**As a** Sterile Production Supervisor and QA Aseptic Specialist,  
**I want** PharmaLIMS to manage **Restricted Access Barrier System (RABS)** suites (Open/Closed RABS in Grade A within Grade B background), enforce mandatory pre-batch line clearance (VHP/sporicidal biodecontamination cycle verification, HEPA filter integrity, unidirectional airflow velocity `0.45 m/s ± 20%`, and Grade A→B positive differential pressure `≥ 15 Pa`), log every **Inherent** and **Corrective** aseptic glove-port intervention against the active SAP PP-PI Process Order/Batch, and enforce a strict **RABS Door Interlock** rule where any unauthorized door opening during active filling automatically triggers a Critical Deviation and batch hold,  
**So that** aseptic barrier integrity is continuously proven before and during sterile manufacturing and no batch can proceed or be released with an unresolved RABS breach.

---

## System of Record & Integration Triggers

| Domain | System of Record | Interface / Trigger Mechanism | Direction |
| :--- | :--- | :--- | :--- |
| Sterile Process Order & Filling Batch | **SAP PP-PI** | Process Order (`COR1`/`COR2`, Inspection Lot Origin `03`/`04`) linked via `process_order` & `batch_number` | SAP PP-PI → LIMS |
| RABS Asset Registry, Biodecontamination Cycles & Interlock Events | **PharmaLIMS (RABS Module) / MES-SCADA** | REST API `POST /api/rabs/units`, `POST /api/rabs/runs`, `POST /api/rabs/runs/:id/interventions`, `POST /api/rabs/runs/:id/door-events` | SCADA / Operator → LIMS |
| Critical Door Breach / Airflow Failure Escalation | **PharmaLIMS QMS / SAP QM** | Auto-creates Critical `Deviation` in `investigations`, places linked `samples` in `Quarantined`, flags SAP lot hold | LIMS → SAP QM |

---

## Data Schema & Validation Rules

### New SQLite Tables (`server/db.ts`)

1. **`rabs_units`** (Master registry of aseptic filling RABS enclosures)
   - `id` INTEGER PRIMARY KEY AUTOINCREMENT
   - `unit_code` TEXT UNIQUE NOT NULL (e.g., `RABS-LINE-01`, `RABS-LINE-02`)
   - `name` TEXT NOT NULL (e.g., `Closed RABS — Sterile Vial Filling Line 1`)
   - `rabs_type` TEXT NOT NULL CHECK (`rabs_type` IN (`'Open RABS'`, `'Closed RABS'`))
   - `iso_grade` TEXT NOT NULL DEFAULT `'Grade A (ISO 5)'`
   - `background_grade` TEXT NOT NULL DEFAULT `'Grade B (ISO 7)'`
   - `glove_port_count` INTEGER NOT NULL CHECK (`glove_port_count` >= 2)
   - `airflow_min_ms` REAL NOT NULL DEFAULT 0.36 (0.45 m/s − 20%)
   - `airflow_max_ms` REAL NOT NULL DEFAULT 0.54 (0.45 m/s + 20%)
   - `min_dp_pa` REAL NOT NULL DEFAULT 15.0 (EU GMP Annex 1 minimum cascade ΔP)
   - `last_hepa_integrity_date` TEXT NOT NULL
   - `next_hepa_integrity_due` TEXT NOT NULL
   - `status` TEXT NOT NULL DEFAULT `'Qualified'` CHECK (`status` IN (`'Qualified'`, `'Sanitization Required'`, `'Locked - Deviation'`, `'Out of Service'`))
   - `equipment_id` INTEGER REFERENCES `equipment(id)`
   - `updated_at` TEXT NOT NULL

2. **`rabs_batch_runs`** (Per-batch RABS line clearance & aseptic execution record)
   - `id` INTEGER PRIMARY KEY AUTOINCREMENT
   - `run_code` TEXT UNIQUE NOT NULL (e.g., `RRUN-2026-001`)
   - `rabs_unit_id` INTEGER NOT NULL REFERENCES `rabs_units(id)`
   - `product_name` TEXT NOT NULL
   - `batch_number` TEXT NOT NULL
   - `process_order` TEXT NOT NULL
   - `sap_lot_id` INTEGER REFERENCES `sap_inspection_lots(id)`
   - `sanitization_method` TEXT NOT NULL CHECK (`sanitization_method` IN (`'VHP Biodecontamination'`, `'Sporicidal Wipe + Fogging'`, `'SIP + VHP'`))
   - `sanitization_cycle_ref` TEXT NOT NULL
   - `sanitization_completed_at` TEXT NOT NULL
   - `sanitization_expiry_at` TEXT NOT NULL (clean hold time limit, e.g., 24h)
   - `airflow_velocity_ms` REAL NOT NULL
   - `differential_pressure_pa` REAL NOT NULL
   - `door_interlock_verified` INTEGER NOT NULL CHECK (`door_interlock_verified` IN (0, 1))
   - `line_clearance_status` TEXT NOT NULL DEFAULT `'Pending QA'` CHECK (`line_clearance_status` IN (`'Pending QA'`, `'Cleared'`, `'In Filling'`, `'Halted - Breach'`, `'Completed'`, `'Aborted'`))
   - `cleared_by_id` INTEGER REFERENCES `users(id)`
   - `cleared_by_name` TEXT
   - `cleared_at` TEXT
   - `started_at` TEXT
   - `completed_at` TEXT
   - `created_by_id` INTEGER NOT NULL REFERENCES `users(id)`
   - `created_by` TEXT NOT NULL
   - `updated_at` TEXT NOT NULL

3. **`rabs_interventions`** (Every glove-port or door event during a RABS batch run)
   - `id` INTEGER PRIMARY KEY AUTOINCREMENT
   - `run_id` INTEGER NOT NULL REFERENCES `rabs_batch_runs(id)` ON DELETE CASCADE
   - `intervention_type` TEXT NOT NULL CHECK (`intervention_type` IN (`'Inherent'`, `'Corrective'`, `'Door Opening - Authorized'`, `'Door Breach - Unauthorized'`))
   - `glove_port_code` TEXT (required for Inherent/Corrective glove interventions)
   - `description` TEXT NOT NULL
   - `operator_id` INTEGER NOT NULL REFERENCES `users(id)`
   - `operator_name` TEXT NOT NULL
   - `duration_seconds` INTEGER NOT NULL CHECK (`duration_seconds` >= 0)
   - `aseptic_line_stopped` INTEGER NOT NULL DEFAULT 1
   - `units_cleared_count` INTEGER NOT NULL DEFAULT 0 (vials/syringes removed around intervention zone)
   - `door_opened` INTEGER NOT NULL DEFAULT 0
   - `linked_deviation_id` INTEGER REFERENCES `investigations(id)`
   - `timestamp` TEXT NOT NULL

### Validation & Hard-Stop Rules
- **Pre-Batch Line Clearance Gate (`POST /api/rabs/runs/:id/clear`):**
  1. `rabs_units.status` MUST be `'Qualified'` (blocked if `'Locked - Deviation'` or `'Out of Service'`).
  2. HEPA integrity test MUST be current (`next_hepa_integrity_due >= today`).
  3. Biodecontamination / VHP cycle MUST NOT have exceeded clean hold time (`sanitization_expiry_at > now`).
  4. `airflow_velocity_ms` MUST be within `[unit.airflow_min_ms, unit.airflow_max_ms]` (`0.36`–`0.54 m/s`).
  5. `differential_pressure_pa` MUST be `>= unit.min_dp_pa` (`15.0 Pa`).
  6. `door_interlock_verified` MUST be `1` (true).
  7. **Cross-check with US-003 (Glove Integrity):** All glove ports on the RABS unit must have a valid pre-use `Pass` leak test (when glove records exist for the unit).
  8. **Cross-check with US-008 (APS Media Fill):** Unit must not have a failed/expired semi-annual Media Fill lockout.
  9. **RBAC & Segregation of Duties (Aligned with US-010 Master 8-Role Registry):**
     - **Register/Configure RABS Units (`POST/PATCH /api/rabs/units`):** `ADMIN` or `QA_MANAGER`.
     - **Create RABS Batch Run, Start/Complete Filling, Log Interventions & Door Events:** `PRODUCTION_OPERATOR` ONLY (`ADMIN`, `ANALYST`, `MICROBIOLOGIST`, `QC_REVIEWER`, `QA_MANAGER`, `QP_APPROVER`, `VIEWER` → HTTP `403`, preserving shop-floor vs. quality separation `SoD-05` & `SoD-07`).
     - **Approve Pre-Batch RABS Line Clearance (`POST /api/rabs/runs/:id/clear`):** `QA_MANAGER` or `QP_APPROVER` ONLY with 21 CFR Part 11 password re-authentication, AND strictly `req.user.id !== run.created_by_id` (`SoD-02`). `PRODUCTION_OPERATOR`, `ADMIN` (`SoD-06`), `ANALYST`, `MICROBIOLOGIST`, `QC_REVIEWER`, and `VIEWER` → HTTP `403`.
- **RABS Door Opening During Active Filling:**
  - Any `Door Breach - Unauthorized` (or `door_opened = true` while `line_clearance_status = 'In Filling'`) immediately sets `rabs_batch_runs.line_clearance_status = 'Halted - Breach'`, sets `rabs_units.status = 'Locked - Deviation'`, auto-opens a **Critical `Deviation`** in `investigations`, and quarantines all linked `samples` for that `batch_number`.
  - Resuming the RABS unit requires closing the Deviation and executing a fresh biodecontamination/VHP cycle.
- **Corrective Intervention Threshold:**
  - Logging a `Corrective` intervention requires non-zero `units_cleared_count` confirmation or explicit justification and notifies QA if cumulative corrective interventions exceed the validated APS ceiling (default: 3 per batch).

---

## Edge-Case Handling Matrix

| # | Edge Case | Detection Condition | System Enforcement / Hard-Stop | Audit & SAP/LIMS Impact |
| :--- | :--- | :--- | :--- | :--- |
| 1 | **Expired VHP / Clean Hold Time** | `sanitization_expiry_at <= now` at line clearance or filling start | **Hard-Stop HTTP `400`**: block line clearance; require re-sanitization | Audit entry `RABS_CLEARANCE_BLOCKED_HOLD_EXPIRED` |
| 2 | **Out-of-Range Unidirectional Airflow or Low ΔP** | `airflow_velocity_ms < 0.36` or `> 0.54`, OR `differential_pressure_pa < 15.0` | **Hard-Stop HTTP `400`**: cannot clear RABS line for aseptic filling | Audit entry `RABS_CLEARANCE_BLOCKED_ENV_SPEC` |
| 3 | **Overdue HEPA Integrity (DOP/PAO) Test** | `rabs_units.next_hepa_integrity_due < today` | **Hard-Stop HTTP `400`**: block clearance; flag RABS unit status | Audit entry `RABS_CLEARANCE_BLOCKED_HEPA_OVERDUE` |
| 4 | **Unauthorized RABS Door Opening Mid-Batch** | Door event logged while `line_clearance_status = 'In Filling'` | Immediately halt run (`Halted - Breach`), lock RABS unit (`Locked - Deviation`), auto-open Critical `Deviation`, quarantine linked batch samples | Audit `RABS_DOOR_BREACH_HALT`; blocks QA batch release (US-010) |
| 5 | **Self-Clearance Segregation of Duties Violation** | QA user attempting `/clear` is the same `created_by` user who set up the run | **Hard-Stop HTTP `403`**: independent QA verification required | Audit entry `RABS_SOD_VIOLATION_BLOCKED` |
| 6 | **Excessive Corrective Interventions (> Validated APS Cap)** | Count of `Corrective` interventions on a run exceeds `3` | Allow logging (never hide GMP events!) but auto-open Major `Deviation` (`Corrective intervention count exceeded validated APS ceiling`) | Audit `RABS_INTERVENTION_LIMIT_EXCEEDED` |
| 7 | **Starting Filling Before QA Clearance** | Attempt to transition run to `'In Filling'` while status is `'Pending QA'` | **Hard-Stop HTTP `400`**: QA e-signed clearance mandatory before filling start | Audit `RABS_UNAPPROVED_START_BLOCKED` |

---

## 21 CFR Part 11 / EU Annex 11 Audit & E-Signature Rules
- Pre-batch QA RABS Line Clearance (`POST /api/rabs/runs/:id/clear`) requires `QA_MANAGER` or `QP_APPROVER` password re-authentication (`verifyUserPassword`), writes to `e_signatures` (`meaning = 'RABS Line Clearance Approved'`), and writes to `audit_logs`.
- Every RABS intervention and door event is append-only (no `UPDATE` or `DELETE` endpoints permitted) with UTC timestamp, operator identity, glove port, duration, and units cleared.
- Every state change on `rabs_units` and `rabs_batch_runs` writes `before_json`, `after_json`, and `reason` into the SHA-256 hash-chained `audit_logs`.

## UI & Workflow Requirements
- Add a dedicated **RABS Aseptic Suite** navigation item under Quality Operations (with live alert badge if any RABS unit is `Locked - Deviation` or has an active breach).
- Display RABS unit cards with real-time indicators for VHP Hold Time, Airflow (`m/s`), Cascade ΔP (`Pa`), HEPA Due Date, and Interlock status.
- Provide modals for **New RABS Batch Run**, **QA E-Sign Line Clearance**, **Log Glove Intervention**, and **Report Door Interlock Breach**.
