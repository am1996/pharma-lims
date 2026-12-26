# Test Cases — US-004: RABS Grade A/B Continuous Environmental Monitoring (Viable, Non-Viable Particles & Excursion Escalation)

Traceability: All test cases map directly to `docs/stories/US-004-rabs-grade-a-environmental-monitoring/story.md`.

---

## TC-US004-01: Positive Path — Grade A RABS Viable (`0 CFU`) & Non-Viable Readings Within Limits
- **Given** registered Grade A RABS locations `EM-RABS1-AA01` (Active Air, Action `1 CFU/m³`) and `EM-RABS1-NV05` (Non-Viable 0.5 µm, Action `3520 /m³`), an `Operational` calibrated air sampler/particle counter, and valid unexpired `Micro Media` (`RGT-0134`)
- **When** a `MICROBIOLOGIST` (`Elena Rostova`) records `measured_value = 0` on `EM-RABS1-AA01` and `measured_value = 120` on `EM-RABS1-NV05` via `POST /api/em/readings`
- **Then** HTTP `201` is returned for both with `excursion_status = "Within Limits"`, no deviation is created, and `EM_READING_RECORDED` audit entries are appended.

## TC-US004-02: Grade A Zero-Recovery Rule — `1 CFU` Triggers Immediate Action Excursion, Critical Deviation & Sample Quarantine
- **Given** a Grade A RABS settle plate location `EM-RABS1-SP01` linked to batch `STR-2612-01` (with an active LIMS sample)
- **When** a `MICROBIOLOGIST` records `measured_value = 1` CFU via `POST /api/em/readings`
- **Then** HTTP `201` sets `excursion_status = "Action"`, automatically creates a **Critical `Deviation`** in `investigations`, sets `linked_deviation_id`, moves linked batch samples to `"Quarantined"`, and writes `EM_GRADE_A_ACTION_EXCURSION` to `audit_logs`.

## TC-US004-03: Grade A Non-Viable 5.0 µm Action Excursion (`>= 29 particles/m³`) Escalates Automatically
- **Given** Grade A location `EM-RABS1-NV50` (`action_limit = 29`)
- **When** a telemetry reading of `32` particles/m³ is posted
- **Then** `excursion_status = "Action"` is assigned, a Critical `Deviation` is auto-opened, and `EM_NON_VIABLE_ACTION_EXCURSION` is logged.

## TC-US004-04: Hard-Stop — Expired Micro Media or Uncalibrated Sampler Blocked
- **Given** an expired `Micro Media` reagent lot OR an `Out of Service` / overdue-calibration air sampler
- **When** a `MICROBIOLOGIST` posts a viable or active-air EM reading referencing the expired media or invalid instrument
- **Then** HTTP `400` is returned blocking the non-compliant record and auditing `EM_BLOCKED_EXPIRED_MEDIA` or `EM_BLOCKED_UNCALIBRATED_INSTRUMENT`.

## TC-US004-05: Species Identification Gate on Closing Grade A/B EM Deviation
- **Given** an open Critical `Deviation` auto-created from a `1 CFU` Grade A reading (`species_identification = null`)
- **When** `QA_MANAGER` attempts to close the Deviation via `POST /api/investigations/:id/close` before recording microbial identification
- **Then** HTTP `400` blocks closure citing EU GMP Annex 1 §9.31 (`Species identification required`).
- **And When** `MICROBIOLOGIST` calls `PATCH /api/em/readings/:id/identification` to record `species_identification = "Staphylococcus epidermidis (MALDI-TOF)"` with a reason, and `QA_MANAGER` or `QP_APPROVER` re-attempts closure with valid e-signature password
- **Then** closure succeeds (`200`) and both species ID and closure are audited.

## TC-US004-06: Adverse Trend Detection — 3 Consecutive Grade B Alerts Auto-Open OOT Investigation
- **Given** Grade B location `EM-GB-AA02` (`alert_limit = 5`, `action_limit = 10`)
- **When** 3 consecutive readings of `6`, `7`, and `6` CFU/m³ are submitted
- **Then** each is classified as `"Alert"`, and on the 3rd consecutive Alert an `OOT` investigation (`Major`) is automatically created and `EM_CONSECUTIVE_ALERT_OOT_OPENED` is logged.

## TC-US004-07: RBAC Denial & Audit Chain Integrity
- **Given** authenticated `VIEWER`, `PRODUCTION_OPERATOR`, `ANALYST`, and `MICROBIOLOGIST` users
- **When** `VIEWER`, `PRODUCTION_OPERATOR`, or `ANALYST` attempts `POST /api/em/readings` or `PATCH /api/em/readings/:id/identification`, OR `MICROBIOLOGIST` attempts to close an EM Deviation (`SoD-08`)
- **Then** HTTP `403` is returned in each case and `GET /api/audit-logs/verify` returns `{ valid: true }`.
