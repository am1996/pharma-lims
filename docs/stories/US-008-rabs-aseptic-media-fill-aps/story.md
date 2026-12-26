# US-008: RABS Aseptic Process Simulation (Media Fill / APS) & Smoke Study Qualification

## Metadata
- **Story ID:** `US-008`
- **Slug:** `rabs-aseptic-media-fill-aps`
- **Status:** `READY FOR DEV`
- **Regulatory Scope:** EU GMP Annex 1 (2022) §§9.32–9.49 (Aseptic Process Simulation), FDA Sterile Drug Products Guidance, USP <1116>, 21 CFR Part 11, ALCOA+
- **Persona:** Sterile Validation Lead / QC Microbiology Manager / QA Approver

## User Story
**As a** Sterile Validation Lead and QA Microbiology Manager,  
**I want** PharmaLIMS to manage **RABS Aseptic Process Simulation (APS / Media Fill)** protocols and airflow visualization (**Smoke Study**) qualifications for every RABS filling line—tracking worst-case container-closure configurations, simulated inherent and corrective RABS glove interventions, qualified Growth-Promotion-Tested (GPT) TSB media lots, mandatory dual-temperature incubation (20–25°C for 7 days followed by 30–35°C for 7 days), 100% visual inspection results, and enforcing the **EU GMP Annex 1 zero-contaminated-unit target** (where **≥ 1 positive/turbid unit = immediate APS failure, RABS line lockout, Critical Deviation, and CAPA requiring 3 consecutive passing requalification runs**)—  
**So that** no commercial sterile batch can ever be cleared on a RABS line with an expired or failed Media Fill qualification.

---

## System of Record & Integration Triggers

| Domain | System of Record | Interface / Trigger Mechanism | Direction |
| :--- | :--- | :--- | :--- |
| RABS APS Media Fill Protocol, Incubation & 100% Inspection | **PharmaLIMS (RABS APS Module)** | REST `GET/POST /api/rabs/aps-runs`, `POST /api/rabs/aps-runs/:id/inspection`, `POST /api/rabs/aps-runs/:id/approve` | Micro / Validation / QA → LIMS |
| Semi-Annual APS Qualification Lockout | **PharmaLIMS → RABS Line Clearance (US-002) & SAP PP-PI** | Automatically locks `rabs_units.status = 'Locked - Deviation'` on APS failure or expiry (`> 6 months` since last passing APS) | LIMS → RABS / SAP QM |
| TSB Media Lot GPT Traceability | **PharmaLIMS Reagents Module** | Validates `media_reagent_id` is unexpired `Micro Media` (`TSB`) with passing GPT | Internal FK + Hard-Stop |

---

## Data Schema & Validation Rules

### New SQLite Tables (`server/db.ts`)

1. **`rabs_aps_runs`** (Aseptic Process Simulation / Media Fill records)
   - `id` INTEGER PRIMARY KEY AUTOINCREMENT
   - `aps_code` TEXT UNIQUE NOT NULL (e.g., `APS-2026-001`)
   - `rabs_unit_id` INTEGER NOT NULL REFERENCES `rabs_units(id)`
   - `protocol_ref` TEXT NOT NULL (e.g., `VAL-APS-RABS1-2026-H2`)
   - `smoke_study_ref` TEXT NOT NULL (e.g., `SMK-RABS1-2026-01`, linked airflow visualization qualification)
   - `container_format` TEXT NOT NULL (e.g., `10 mL Type I Glass Vial + 20mm Stopper`)
   - `media_reagent_id` INTEGER NOT NULL REFERENCES `reagents(id)` (must be unexpired `Micro Media`)
   - `gpt_passed` INTEGER NOT NULL CHECK (`gpt_passed` IN (0, 1))
   - `units_filled` INTEGER NOT NULL CHECK (`units_filled` >= 5000) (EU GMP Annex 1 / FDA baseline minimum for routine commercial lines; configurable flag for small-batch clinical exceptions)
   - `units_incubated` INTEGER NOT NULL CHECK (`units_incubated` > 0)
   - `inherent_interventions_simulated` INTEGER NOT NULL CHECK (`inherent_interventions_simulated` >= 1)
   - `corrective_interventions_simulated` INTEGER NOT NULL CHECK (`corrective_interventions_simulated` >= 1)
   - `stage1_temp_c` REAL NOT NULL (must be within `20.0–25.0 °C`)
   - `stage1_days` INTEGER NOT NULL (must be `>= 7`)
   - `stage2_temp_c` REAL NOT NULL (must be within `30.0–35.0 °C`)
   - `stage2_days` INTEGER NOT NULL (must be `>= 7`)
   - `units_inspected` INTEGER DEFAULT 0
   - `positive_units_found` INTEGER DEFAULT 0
   - `result` TEXT NOT NULL DEFAULT `'In Incubation'` CHECK (`result` IN (`'In Incubation'`, `'Pass'`, `'Fail'`))
   - `valid_until` TEXT (computed as `executed_at + 180 days` on QA approval of a `'Pass'` APS)
   - `executed_at` TEXT NOT NULL
   - `approved_by` TEXT
   - `approved_at` TEXT
   - `linked_deviation_id` INTEGER REFERENCES `investigations(id)`
   - `linked_capa_id` INTEGER REFERENCES `investigations(id)`
   - `notes` TEXT

### Validation & Hard-Stop Rules
- **Media & GPT Hard-Stop:** `media_reagent_id` MUST belong to category `'Micro Media'`, be unexpired (`expiry_date >= today`, not `Quarantined`), and `gpt_passed` MUST be `1` (else HTTP `400`).
- **Dual-Temperature Incubation Enforcement (EU GMP Annex 1 §9.43):**
  - `stage1_temp_c` MUST be between `20.0` and `25.0` °C with `stage1_days >= 7`.
  - `stage2_temp_c` MUST be between `30.0` and `35.0` °C with `stage2_days >= 7` (total `>= 14` days).
  - Non-compliant incubation parameters are rejected (`400`).
- **Zero-Contaminated-Unit Target (EU GMP Annex 1 §9.47):**
  - When `POST /api/rabs/aps-runs/:id/inspection` records 100% visual inspection (`units_inspected` MUST equal `units_incubated`, else `400` unless reconciliation variance documented):
    - If `positive_units_found === 0`: sets `result = 'Pass'`, ready for QA e-sign approval (which sets `valid_until = executed_at + 180 days`).
    - If `positive_units_found >= 1`: **IMMEDIATELY sets `result = 'Fail'`**, locks `rabs_units.status = 'Locked - Deviation'`, auto-opens a **Critical `Deviation`** AND a linked **Critical `CAPA`** (`APS Media Fill Failure — 3 Consecutive Passing Requalification Runs Required`), and blocks all commercial batch line clearances on that RABS unit!
- **Semi-Annual Requalification Gate (Cross-check with US-002):**
  - RABS Line Clearance (`POST /api/rabs/runs/:id/clear`) verifies the RABS unit has a QA-approved `'Pass'` APS run with `valid_until >= today`; if expired or failed, clearance is blocked with HTTP `400`!

---

## Edge-Case Handling Matrix

| # | Edge Case | Detection Condition | System Enforcement / Hard-Stop | Audit & SAP/LIMS Impact |
| :--- | :--- | :--- | :--- | :--- |
| 1 | **Single Turbid/Positive Unit (`positive_units_found = 1`)** | Any `positive_units_found >= 1` out of e.g. 10,000 units | Immediate `'Fail'`, lock RABS unit (`Locked - Deviation`), auto-open Critical `Deviation` + Critical `CAPA` | Audit `RABS_APS_FAILED_LINE_LOCKED`; blocks US-002 clearance |
| 2 | **Incomplete Incubation (`stage1_days < 7` or temp out of range)** | `stage1_temp_c` outside `20–25°C` or `stage2_temp_c` outside `30–35°C` or `< 7` days each | **Hard-Stop HTTP `400`**: Annex 1 dual-stage 14-day incubation mandatory | Validation rejected |
| 3 | **Failed Growth Promotion Test (GPT) or Expired TSB Media** | `gpt_passed = 0` or `media_reagent_id` expired/quarantined | **Hard-Stop HTTP `400`**: APS invalid without verified fertile media | Audit `RABS_APS_BLOCKED_MEDIA_GPT` |
| 4 | **Incomplete Unit Inspection Reconciliation** | `units_inspected < units_incubated` without documented breakage/reconciliation notes | **Hard-Stop HTTP `400`**: 100% inspection of all incubated units required | Validation rejected |
| 5 | **Attempt to Approve a Failed APS Run as Qualified** | `POST /api/rabs/aps-runs/:id/approve` invoked on a run with `result = 'Fail'` | **Hard-Stop HTTP `400`**: failed APS can never qualify a RABS line | Audit `RABS_APS_APPROVE_FAILED_BLOCKED` |
| 6 | **Expired Semi-Annual APS (`valid_until < today`)** | RABS unit's latest approved APS expired > 6 months ago | Block RABS batch line clearance (US-002) with HTTP `400` | Audit `RABS_CLEARANCE_BLOCKED_APS_EXPIRED` |

---

## 21 CFR Part 11 / EU Annex 11 Audit, RBAC & E-Signature Rules
- **RBAC (Aligned with US-010 Master 8-Role Registry):**
  - **Register APS Media Fill Run & Record 100% Visual Inspection (`POST /api/rabs/aps-runs`, `POST .../inspection`):** `MICROBIOLOGIST` ONLY (`ADMIN`, `PRODUCTION_OPERATOR`, `ANALYST`, `QC_REVIEWER`, `QA_MANAGER`, `QP_APPROVER`, `VIEWER` → HTTP `403`).
  - **Final QA/QP Approval of Passing APS Run (`POST /api/rabs/aps-runs/:id/approve`):** `QA_MANAGER` or `QP_APPROVER` ONLY with password re-authentication (`e_signatures`, `meaning = 'RABS APS Qualification Approved'`). `MICROBIOLOGIST` (`SoD-08`), `ADMIN` (`SoD-06`), `ANALYST`, `QC_REVIEWER`, `PRODUCTION_OPERATOR`, and `VIEWER` → HTTP `403`.
- All APS creations, inspection recordings, failures, lockouts, and approvals are immutably logged in `audit_logs`.

## UI & Workflow Requirements
- Add an **APS / Media Fill & Smoke Studies** tab inside the **RABS Aseptic Suite** view displaying each RABS unit's current APS validity countdown (180-day window), Smoke Study reference, dual-stage incubation tracker, 100% inspection recording modal, and QA e-signature approval button.
