# Test Cases — US-003: RABS Glove & Sleeve Integrity Testing (Pressure Decay / Leak Test) & Lot Impact Assessment

Traceability: All test cases map directly to `docs/stories/US-003-rabs-glove-integrity-testing/story.md`.

---

## TC-US003-01: Positive Path — Pre-Use & Post-Use Pressure Decay Leak Test Pass
- **Given** an active glove `GLV-L1-P01` on `RABS-LINE-01` (`cycles_used = 2`, `max_cycles = 10`, unexpired) and an `Operational` calibrated leak tester instrument
- **When** a `PRODUCTION_OPERATOR` or `MICROBIOLOGIST` posts a `Pre-Use` leak test (`test_pressure_pa = 1000`, `pressure_decay_pa = 18.4`, `max_allowed_decay_pa = 50.0`, `visual_inspection = "Pass"`) via `POST /api/rabs/gloves/:id/leak-tests`
- **Then** HTTP `201` is returned with computed `overall_result = "Pass"`, `rabs_gloves.last_test_result` updates to `"Pass"`, and an immutable `audit_logs` entry (`RABS_GLOVE_LEAK_TEST_PASS`) is recorded.

## TC-US003-02: Boundary Failure — Pressure Decay Exceeds Limit OR Visual Tear Forces `Fail`
- **Given** an active glove `GLV-L1-P02`
- **When** a leak test is submitted with `pressure_decay_pa = 50.1` (`> 50.0`) and `visual_inspection = "Pass"`, OR with `pressure_decay_pa = 12.0` and `visual_inspection = "Tear / Pinhole"`
- **Then** the system deterministically computes `overall_result = "Fail"`, updates `rabs_gloves.status = "Failed - Quarantined"`, and refuses any client attempt to supply `overall_result = "Pass"`.

## TC-US003-03: Critical Impact — Post-Use Glove Leak Failure Locks RABS Unit, Opens Critical Deviation & Quarantines Batch Samples
- **Given** a RABS batch run `RRUN-2026-001` for batch `STR-2612-01` with a linked LIMS sample in `"Pending QA"` status
- **When** a `Post-Use` leak test on `GLV-L1-P01` fails (`pressure_decay_pa = 84.0`)
- **Then** `rabs_gloves.status` becomes `"Failed - Quarantined"`, `rabs_units.status` becomes `"Locked - Deviation"`, a **Critical `Deviation`** is automatically opened in `investigations`, the linked batch sample is automatically moved to `"Quarantined"` with a custody event, and `RABS_POST_USE_GLOVE_BREACH` is logged to `audit_logs`.

## TC-US003-04: Hard-Stop — Out-of-Calibration or Out-of-Service Leak Tester Rejected
- **Given** an instrument with `status = "Out of Service"` or `next_calibration_due` in the past
- **When** a `PRODUCTION_OPERATOR` or `MICROBIOLOGIST` submits `POST /api/rabs/gloves/:id/leak-tests` referencing that `tester_equipment_id`
- **Then** HTTP `400` is returned blocking use of the non-compliant leak tester and writing `RABS_GLOVE_TEST_BLOCKED_EQUIPMENT` to `audit_logs`.

## TC-US003-05: Hard-Stop — Glove Exceeding Max Run Cycles or Past Expiry Blocked from Pre-Use Pass
- **Given** a glove with `cycles_used = 10` (`max_cycles = 10`) or `expiry_date` in the past
- **When** a `PRODUCTION_OPERATOR` or `MICROBIOLOGIST` attempts to record a `Pre-Use` leak test for that glove
- **Then** HTTP `400` is returned, glove status transitions to `"Replacement Required"`, and `RABS_GLOVE_CYCLE_LIMIT_EXCEEDED` is audited.

## TC-US003-06: Glove Replacement Lifecycle & Port Continuity
- **Given** a glove in `"Failed - Quarantined"` status on port `GLV-L1-P02`
- **When** `PRODUCTION_OPERATOR` or `MICROBIOLOGIST` executes `POST /api/rabs/gloves/:id/replace` with a new `glove_serial`, `lot_number`, `expiry_date`, and `reason`
- **Then** the old glove transitions to `"Retired"`, a new `"Active"` glove is mounted at `GLV-L1-P02` with `cycles_used = 0` and `last_test_result = null`, and `RABS_GLOVE_REPLACED` logs both old and new serials in `audit_logs`.

## TC-US003-07: RBAC Enforcement & Hash-Chain Verification
- **Given** authenticated `VIEWER`, `ANALYST`, and `ADMIN` users
- **When** `VIEWER` or `ANALYST` attempts `POST /api/rabs/gloves/:id/leak-tests` or `POST /api/rabs/gloves/:id/replace`, OR `ADMIN` attempts to close/unlock a post-use glove breach RABS lock (`SoD-06`)
- **Then** HTTP `403` is returned in each case, and `GET /api/audit-logs/verify` confirms `{ valid: true }`.
