# US-004: RABS Grade A/B Continuous Environmental Monitoring (Viable, Non-Viable Particles & Excursion Escalation)

## Metadata
- **Story ID:** `US-004`
- **Slug:** `rabs-grade-a-environmental-monitoring`
- **Status:** `READY FOR DEV`
- **Regulatory Scope:** EU GMP Annex 1 (2022) §§9.1–9.31 (Environmental & Process Monitoring), ISO 14644-1, USP <1116>, 21 CFR Part 11, ALCOA+
- **Persona:** QC Microbiologist / Environmental Monitoring (EM) Specialist / QA Microbiologist

## User Story
**As a** QC Microbiologist and QA Aseptic Specialist,  
**I want** PharmaLIMS to register Grade A (RABS internal) and Grade B (background cleanroom) Environmental Monitoring (EM) sampling locations (Active Air, Settle Plates, Contact Plates, Glove Prints, and Continuous 0.5 µm / 5.0 µm Non-Viable Particle Counters), enforce EU GMP Annex 1 Alert and Action limits (including the **Grade A zero-recovery action limit: any growth ≥ 1 CFU = immediate Critical Excursion**), require qualified growth-promotion-tested (GPT) media and calibrated particle counters/air samplers, capture microbial species identification for any Grade A/B recovery, and automatically escalate Action excursions into a Critical Deviation and batch release hold,  
**So that** aseptic state-of-control inside and around the RABS is scientifically verified for every sterile lot.

---

## System of Record & Integration Triggers

| Domain | System of Record | Interface / Trigger Mechanism | Direction |
| :--- | :--- | :--- | :--- |
| Continuous Particle Counter Telemetry (0.5 µm / 5.0 µm) | **FMS / EMS → PharmaLIMS** | REST `POST /api/em/readings` linked to `rabs_unit_id` & `rabs_batch_run_id` | FMS/EMS → LIMS |
| Viable EM Sampling (Active Air, Settle, Contact, Glove Print) | **PharmaLIMS (EM Module)** | REST `POST /api/em/locations`, `POST /api/em/readings`, `PATCH /api/em/readings/:id/identification` | QC Micro → LIMS |
| Grade A / Action Excursion Hold | **PharmaLIMS QMS → SAP QM** | Auto-creates Critical `Deviation` (`EM Excursion`), quarantines linked sterile batch `samples`, blocks SAP QM UD (`321`) | LIMS → SAP QM |

### EU GMP Annex 1 (2022) Mandatory Limits Enforced by System
| Cleanroom Grade | Sample Type | Alert Limit | Action Limit |
| :--- | :--- | :--- | :--- |
| **Grade A (RABS)** | Active Air (`CFU/m³`), Settle Plate (`CFU/4h`), Contact Plate (`CFU/plate`), Glove Print (`CFU/glove`) | `≥ 1 CFU` (Any Growth = Immediate Action!) | `≥ 1 CFU` (**No Growth / 0 CFU**) |
| **Grade A (RABS)** | Non-Viable Particles `≥ 0.5 µm` (`/m³`) | `2,500` | `3,520` |
| **Grade A (RABS)** | Non-Viable Particles `≥ 5.0 µm` (`/m³`) | `10` | `29` (in operation) |
| **Grade B (Background)** | Active Air (`CFU/m³`) | `5` | `10` |
| **Grade B (Background)** | Settle Plate (`CFU/4h`) / Contact Plate (`CFU/plate`) / Glove Print (`CFU/glove`) | `3` | `5` |
| **Grade B (Background)** | Non-Viable Particles `≥ 0.5 µm` (`/m³`) | `250,000` | `352,000` (in operation) |
| **Grade B (Background)** | Non-Viable Particles `≥ 5.0 µm` (`/m³`) | `2,000` | `2,930` (in operation) |

---

## Data Schema & Validation Rules

### New SQLite Tables (`server/db.ts`)

1. **`em_locations`**
   - `id` INTEGER PRIMARY KEY AUTOINCREMENT
   - `location_code` TEXT UNIQUE NOT NULL (e.g., `EM-RABS1-AA01`, `EM-RABS1-NV01`, `EM-GB-CP04`)
   - `rabs_unit_id` INTEGER REFERENCES `rabs_units(id)`
   - `room_or_zone` TEXT NOT NULL
   - `cleanroom_grade` TEXT NOT NULL CHECK (`cleanroom_grade` IN (`'Grade A'`, `'Grade B'`, `'Grade C'`, `'Grade D'`))
   - `monitoring_type` TEXT NOT NULL CHECK (`monitoring_type` IN (`'Active Air'`, `'Settle Plate'`, `'Contact Plate'`, `'Glove Print'`, `'Non-Viable 0.5um'`, `'Non-Viable 5.0um'`))
   - `alert_limit` REAL NOT NULL
   - `action_limit` REAL NOT NULL
   - `unit` TEXT NOT NULL (`CFU/m³`, `CFU/4h`, `CFU/plate`, `CFU/glove`, `particles/m³`)
   - `active` INTEGER NOT NULL DEFAULT 1

2. **`em_readings`**
   - `id` INTEGER PRIMARY KEY AUTOINCREMENT
   - `reading_code` TEXT UNIQUE NOT NULL (e.g., `EMR-2026-0001`)
   - `location_id` INTEGER NOT NULL REFERENCES `em_locations(id)`
   - `rabs_run_id` INTEGER REFERENCES `rabs_batch_runs(id)`
   - `batch_number` TEXT
   - `measured_value` REAL NOT NULL CHECK (`measured_value` >= 0)
   - `unit` TEXT NOT NULL
   - `excursion_status` TEXT NOT NULL CHECK (`excursion_status` IN (`'Within Limits'`, `'Alert'`, `'Action'`))
   - `instrument_id` INTEGER REFERENCES `equipment(id)` (required for Active Air & Non-Viable counters)
   - `media_reagent_id` INTEGER REFERENCES `reagents(id)` (required for Viable readings; must be unexpired `Micro Media` with GPT pass)
   - `incubation_start_at` TEXT
   - `incubation_end_at` TEXT
   - `species_identification` TEXT (mandatory to close any Grade A or Grade B recovery `> 0 CFU`)
   - `recorded_by_id` INTEGER NOT NULL REFERENCES `users(id)`
   - `recorded_by_name` TEXT NOT NULL
   - `recorded_at` TEXT NOT NULL
   - `linked_deviation_id` INTEGER REFERENCES `investigations(id)`
   - `notes` TEXT

### Validation & Hard-Stop Rules
- **Deterministic Excursion Classification:**
  - For **Grade A Viable** (`Active Air`, `Settle Plate`, `Contact Plate`, `Glove Print`): `measured_value >= 1` MUST ALWAYS evaluate to `'Action'` (EU GMP Annex 1 zero-recovery rule).
  - For all other locations: `measured_value >= action_limit` → `'Action'`; else if `measured_value >= alert_limit` → `'Alert'`; else `'Within Limits'`.
- **Instrument & Media Hard-Stops:**
  - Active Air / Non-Viable readings MUST specify an `instrument_id` whose `status === 'Operational'` and `next_calibration_due >= today` (else HTTP `400`).
  - Viable readings MUST specify a `media_reagent_id` in category `'Micro Media'` whose status is NOT `'Expired'` and NOT `'Quarantined'` and `expiry_date >= today` (else HTTP `400`).
- **Action Excursion Escalation:**
  - Any `'Action'` excursion automatically opens a **Critical `Deviation`** (for Grade A) or **Major `Deviation`** (for Grade B/C/D) in `investigations`, links `linked_deviation_id`, and (for Grade A linked to a batch) quarantines all associated batch `samples` and blocks CoA release.
- **Species ID Enforcement:**
  - For any viable reading with `measured_value > 0` in Grade A or Grade B, the linked Deviation CANNOT be closed until `species_identification` is documented on `em_readings`!

---

## Edge-Case Handling Matrix

| # | Edge Case | Detection Condition | System Enforcement / Hard-Stop | Audit & SAP/LIMS Impact |
| :--- | :--- | :--- | :--- | :--- |
| 1 | **Single CFU (`1 CFU`) in Grade A RABS** | `cleanroom_grade = 'Grade A'`, viable type, `measured_value = 1` | Immediate `'Action'` excursion; auto-open Critical `Deviation`, quarantine batch samples, flag species ID mandatory | Audit `EM_GRADE_A_ACTION_EXCURSION`; blocks US-010 batch release |
| 2 | **Grade A Non-Viable 5.0 µm Spike (`30 particles/m³`)** | `monitoring_type = 'Non-Viable 5.0um'`, `measured_value >= 29` | Immediate `'Action'` excursion; auto-open Critical `Deviation` and batch hold | Audit `EM_NON_VIABLE_ACTION_EXCURSION` |
| 3 | **Expired Micro Media (TSB/TSA) Used for Viable Plate** | `media_reagent_id` has `status = 'Expired'` or `expiry_date < today` | **Hard-Stop HTTP `400`**: reject viable EM log entry | Audit `EM_BLOCKED_EXPIRED_MEDIA` |
| 4 | **Uncalibrated Particle Counter / Air Sampler** | `instrument_id` is `Out of Service`, `In Maintenance`, or overdue calibration | **Hard-Stop HTTP `400`**: reject EM reading | Audit `EM_BLOCKED_UNCALIBRATED_INSTRUMENT` |
| 5 | **Closing EM Deviation Without Species Identification** | Attempt to close Deviation linked to Grade A/B viable reading (`> 0 CFU`) while `species_identification IS NULL` | **Hard-Stop HTTP `400`**: microbial isolate identification required per EU GMP Annex 1 §9.31 | Audit `EM_CLOSE_BLOCKED_NO_SPECIES_ID` |
| 6 | **Alert Limit Trend (3 Consecutive Alerts at Same Location)** | 3 consecutive `'Alert'` readings on same `location_id` | Auto-open Major `OOT` investigation for adverse EM trend | Audit `EM_CONSECUTIVE_ALERT_OOT_OPENED` |

---

## 21 CFR Part 11 / EU Annex 11 Audit, RBAC & E-Signature Rules
- Every EM location creation, reading entry, and microbial species ID update logs an immutable SHA-256 hash-chained `audit_logs` entry.
- EM readings cannot be deleted; species identification updates require a `reason` and preserve `before_json`/`after_json`.
- **RBAC (Aligned with US-010 Master 8-Role Registry):**
  - **Register EM Locations (`POST /api/em/locations`):** `ADMIN`, `MICROBIOLOGIST`, or `QA_MANAGER`.
  - **Record EM Readings & Update Species Identification (`POST /api/em/readings`, `PATCH .../identification`):** `MICROBIOLOGIST` ONLY (`ADMIN`, `PRODUCTION_OPERATOR`, `ANALYST`, `QC_REVIEWER`, `QA_MANAGER`, `QP_APPROVER`, `VIEWER` → HTTP `403`).
  - **Close Grade A/B EM Excursion Deviation:** `QA_MANAGER` or `QP_APPROVER` ONLY with password re-authentication (`e_signatures`) once `species_identification` is populated (`MICROBIOLOGIST` blocked per `SoD-08`; `ADMIN` blocked per `SoD-06`).

## UI & Workflow Requirements
- Add an **Environmental Monitoring (RABS Grade A/B)** tab inside the RABS Aseptic Suite view displaying Grade A & B zone KPIs, Alert/Action excursion badges, location register, quick EM reading submission (with live limit preview), and species ID capture modal.
