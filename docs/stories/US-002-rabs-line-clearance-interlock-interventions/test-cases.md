# Test Cases — US-002: RABS Pre-Batch Line Clearance, Sanitization/VHP Cycle, Door Interlock & Aseptic Intervention Logging

Traceability: All test cases map directly to `docs/stories/US-002-rabs-line-clearance-interlock-interventions/story.md`.

---

## TC-US002-01: Positive Path — RABS Batch Run Setup, Independent QA/QP E-Sign Clearance & Filling Start
- **Given** a `Qualified` RABS unit `RABS-LINE-01` with valid HEPA integrity (`next_hepa_integrity_due` in future) and no active lockouts
- **When** a `PRODUCTION_OPERATOR` (`Marcus Vance`) creates a RABS batch run (`POST /api/rabs/runs`) with valid VHP cycle (`sanitization_expiry_at` +12h), `airflow_velocity_ms = 0.45`, `differential_pressure_pa = 18.5`, `door_interlock_verified = 1`, and an independent `QA_MANAGER` (`David Lindholm`) or `QP_APPROVER` (`Dr. Henrik Lindqvist`) approves clearance via `POST /api/rabs/runs/:id/clear` with valid password and reason, then `PRODUCTION_OPERATOR` transitions the run to `In Filling`
- **Then** clearance succeeds (`200`), `line_clearance_status` becomes `'Cleared'` then `'In Filling'`, an `e_signatures` entry (`RABS Line Clearance Approved`) is stored, and immutable `audit_logs` entries are written with intact SHA-256 chain.

## TC-US002-02: Hard-Stop — Expired VHP Hold Time or Out-of-Spec Airflow / ΔP Blocks Clearance
- **Given** a RABS batch run created with:
  1. `sanitization_expiry_at` in the past (clean hold expired), OR
  2. `airflow_velocity_ms = 0.31` (below `0.36 m/s`), OR
  3. `differential_pressure_pa = 11.0` (below `15.0 Pa`), OR
  4. `door_interlock_verified = 0`
- **When** `QA_MANAGER` attempts `POST /api/rabs/runs/:id/clear`
- **Then** HTTP `400` is returned with the exact Annex 1 parameter violation, `line_clearance_status` remains `'Pending QA'`, and the blocked attempt is logged to `audit_logs`.

## TC-US002-03: Hard-Stop — Overdue HEPA Filter Integrity Test Blocks Clearance
- **Given** a RABS unit whose `next_hepa_integrity_due` is yesterday
- **When** `QA_MANAGER` attempts to clear a batch run on that RABS unit
- **Then** HTTP `400` is returned citing overdue HEPA integrity testing, blocking aseptic production start.

## TC-US002-04: Mid-Batch Unauthorized RABS Door Breach Halts Run, Locks Unit, Opens Critical Deviation & Quarantines Samples
- **Given** an active RABS batch run in `'In Filling'` status for batch `STR-2612-01` with a linked LIMS sample in `'In Testing'` status
- **When** a `Door Breach - Unauthorized` event (`door_opened = true`) is logged via `POST /api/rabs/runs/:id/interventions`
- **Then** the run immediately transitions to `'Halted - Breach'`, the RABS unit status becomes `'Locked - Deviation'`, a **Critical `Deviation`** is automatically created in `investigations` referencing the batch/sample, the linked sample is moved to `'Quarantined'`, and `RABS_DOOR_BREACH_HALT` is recorded in `audit_logs`.

## TC-US002-05: Corrective Intervention Threshold Auto-Escalates to Major Deviation
- **Given** an active RABS batch run in `'In Filling'` status
- **When** 3 `Corrective` glove-port interventions are logged, followed by a 4th `Corrective` intervention
- **Then** all 4 interventions are persisted immutably (never rejected or hidden), and on the 4th intervention a Major `Deviation` is automatically opened citing exceedance of the validated APS corrective intervention ceiling, with audit entry `RABS_INTERVENTION_LIMIT_EXCEEDED`.

## TC-US002-06: RBAC & Segregation of Duties — Production/Admin/Analyst/Viewer Clearance Denied & Self-Clearance Blocked
- **Given** a pending RABS batch run created by `PRODUCTION_OPERATOR` (and a seeded run whose `created_by_id` matches `QA_MANAGER` to test `SoD-02`)
- **When** `QA_MANAGER` attempts to approve `POST /api/rabs/runs/:id/clear` on the run where `created_by_id === req.user.id`
- **Then** HTTP `403` is returned enforcing independent QA verification (`RABS_SOD_VIOLATION_BLOCKED`).
- **And When** `PRODUCTION_OPERATOR`, `ADMIN` (`SoD-06`), `ANALYST`, `MICROBIOLOGIST`, `QC_REVIEWER`, or `VIEWER` attempts `POST /api/rabs/runs/:id/clear`
- **Then** HTTP `403` is returned; and when `QP_APPROVER` or `VIEWER` attempts `POST /api/rabs/runs` (`SoD-07`), HTTP `403` is returned.

## TC-US002-07: Audit Trail Immutability & E-Signature Password Validation
- **Given** a valid pending RABS batch run
- **When** `QA_MANAGER` calls `POST /api/rabs/runs/:id/clear` with an incorrect password
- **Then** HTTP `401` is returned, no signature is recorded, and `GET /api/audit-logs/verify` confirms the SHA-256 chain remains valid.
