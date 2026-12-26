# Test Cases — US-009: ICH Q1A(R2) Stability Pull Windows, Chamber Qualification Gates, OOT Slope Auto-Escalation & SAP Shelf-Life Linkage

Traceability: All test cases map directly to `docs/stories/US-009-stability-pull-windows-shelf-life-oot/story.md`.

---

## TC-US009-01: Positive Path — ICH Q1A(R2) Pull Window Computation (`±3d` vs `±7d`) & Qualified Chamber Enrollment
- **Given** an authenticated `QA_MANAGER` and stability chamber `STAB-01` (`status = "Operational"`, valid calibration/PM, passing `Qualification (IQ/OQ/PQ)` log)
- **When** `POST /api/stability/studies` creates a `Long-Term` study (`25°C / 60% RH`) with timepoints `T0`, `T3M`, `T6M`, `T12M`
- **Then** HTTP `201` creates the study and auto-computes `window_days = 3` for `T0` and `T3M` (`±3 days`) and `window_days = 7` for `T6M` and `T12M` (`±7 days`), populates `window_start_date` and `window_end_date` on each pull, and records `STABILITY_STUDY_CREATED` in `audit_logs`.
- **And When** an `ANALYST` pulls `T3M` on `scheduled_date + 2 days` (inside `±3d`)
- **Then** HTTP `200` transitions the pull to `"Pulled"`, sets `is_out_of_window = 0`, auto-creates a linked `Stability` sample with product MICs, and logs `STABILITY_PULL_EXECUTED`.

## TC-US009-02: Hard-Stop — Unqualified, Uncalibrated, or Out-of-Service Stability Chamber Blocked
- **Given** a stability chamber `STAB-BAD` that either:
  1. has `status = "In Maintenance"`, OR
  2. has `next_calibration_due` in the past, OR
  3. lacks a passing `Qualification (IQ/OQ/PQ)` entry in `equipment_logs`
- **When** `QA_MANAGER` attempts `POST /api/stability/studies` referencing `STAB-BAD` OR an `ANALYST` attempts to pull a timepoint from a study assigned to `STAB-BAD`
- **Then** HTTP `400` rejects the action with a chamber qualification compliance error and writes `STABILITY_BLOCKED_CHAMBER_UNQUALIFIED` to `audit_logs`.

## TC-US009-03: Out-of-Window Pull Gate — Blocked for Analyst, Permitted with QA/QP E-Signed Deviation
- **Given** a scheduled `T6M` pull (`window_days = 7`) where `pull_date` is `scheduled_date + 10 days` (`3 days` past window close)
- **When** an `ANALYST` attempts `POST /api/stability/pulls/:id/pull`
- **Then** HTTP `400` blocks the pull (`STABILITY_PULL_OUT_OF_WINDOW_BLOCKED`), keeping pull status unchanged.
- **And When** `QA_MANAGER` or `QP_APPROVER` submits the out-of-window pull with valid password re-authentication and `reason = "Chamber door sensor maintenance delayed pull by 3 days; QA risk assessed"`
- **Then** HTTP `200` executes the pull with `is_out_of_window = 1`, `out_of_window_days = 10`, auto-opens a **Major `Deviation`** linked via `deviation_id`, records an `e_signatures` entry (`Stability Out-of-Window Pull Authorized`), and logs `STABILITY_PULL_OOW_AUTHORIZED`.

## TC-US009-04: ICH Q1E Slope & Significant-Change OOT Auto-Escalation (Within Spec)
- **Given** an active Long-Term study for `Amoxicillin 500mg Capsules` (Assay spec `95.0–105.0 % LC`, `oot_drop_from_t0_threshold_pct = 3.0`, `oot_slope_threshold_pct_per_month = 0.45`) with `T0 = 99.8%` and `T3M = 98.4%`
- **When** an `ANALYST` records `T6M` `assay_result = 96.4%` (still within `95–105%`, but `3.4%` drop from `T0` and slope `-0.57 %/month`) via `PATCH /api/stability/pulls/:id/result`
- **Then** HTTP `200` computes `computed_slope_pct_per_month`, sets `oot_flagged = 1`, automatically creates a **Major `OOT`** investigation in `investigations`, links `oot_investigation_id`, and logs `STABILITY_OOT_SLOPE_ESCALATED` in `audit_logs`.

## TC-US009-05: Stability OOS Failure Places Study On Hold & Auto-Opens Critical OOS
- **Given** an active stability study with Assay spec `95.0–105.0 % LC`
- **When** an `ANALYST` records `T12M` `assay_result = 93.6%` (`< 95.0%`)
- **Then** HTTP `200` automatically opens a **Critical `OOS`** investigation (`Phase I Lab Review`), updates `stability_studies.status = "On Hold"`, quarantines the linked stability sample, and writes `STABILITY_OOS_STUDY_HOLD` to `audit_logs`.

## TC-US009-06: SAP Batch Shelf-Life Extension Blocked During Open OOT/OOS, Truncation Allowed & Queued to SAP
- **Given** a stability study linked to SAP inspection lot `040000182941` (`shelf_life_expiry_date = "2028-12-01"`) that currently has an open `OOT` investigation
- **When** `QA_MANAGER` attempts `POST /api/stability/studies/:id/shelf-life-update` with `action_type = "EXTENSION"`, `proposed_expiry_date = "2029-12-01"`, valid password, and justification
- **Then** HTTP `400` blocks shelf-life extension (`STABILITY_SHELF_LIFE_EXT_BLOCKED_OOT`).
- **And When** `QP_APPROVER` submits `action_type = "TRUNCATION"`, `proposed_expiry_date = "2027-12-01"`, valid password, and `statistical_justification = "ICH Q1E 95% lower confidence bound intersects 95.0% LC at 18 months"`
- **Then** HTTP `201` records `stability_shelf_life_updates`, updates `sap_inspection_lots.shelf_life_expiry_date` to `"2027-12-01"`, enqueues a `BATCH_SHELF_LIFE_UPDATE` (`BAPI_BATCH_CHANGE`) payload in `sap_outbound_queue`, writes `e_signatures`, and logs `STABILITY_SHELF_LIFE_TRUNCATED`.

## TC-US009-07: Boundary — Duplicate Pull Blocked (`409`) & Clean Shelf-Life Extension Succeeds When No OOT/OOS Open
- **Given** a stability pull already in `"Pulled"` status
- **When** an `ANALYST` calls `POST /api/stability/pulls/:id/pull` a second time
- **Then** HTTP `409` is returned without creating a duplicate sample.
- **And Given** a compliant study with zero open OOT/OOS investigations and stable slope (`-0.08 %/month`)
- **When** `QA_MANAGER` approves `action_type = "EXTENSION"` with valid password and justification
- **Then** HTTP `201` updates the SAP lot expiry date and enqueues `BATCH_SHELF_LIFE_UPDATE`.

## TC-US009-08: RBAC Segregation of Duties & SHA-256 Audit Chain Verification
- **Given** authenticated `PRODUCTION_OPERATOR`, `ADMIN`, `QC_REVIEWER`, and `VIEWER` users
- **When** `PRODUCTION_OPERATOR` or `VIEWER` attempts to pull a stability sample or enter stability results
- **Then** HTTP `403` is returned.
- **And When** `ADMIN` or `QC_REVIEWER` attempts `POST /api/stability/studies/:id/shelf-life-update` or an out-of-window pull waiver
- **Then** HTTP `403` is returned (QA/QP exclusive).
- **And When** `GET /api/audit-logs/verify` is called
- **Then** `{ valid: true }` confirms intact 21 CFR Part 11 SHA-256 chain.
