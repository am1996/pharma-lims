# Test Cases — US-007: OOS/OOT Phase I Laboratory Investigation, Phase II Manufacturing Escalation & Anti-"Testing Into Compliance" Retest/Resample Caps

Traceability: All test cases map directly to `docs/stories/US-007-oos-phase-i-ii-retest-resampling-caps/story.md`.

---

## TC-US007-01: Auto-OOS Creation, Auto-Quarantine & Original OOS Immutability
- **Given** an active sample `SMP-2026-0144` in `"In Testing"` status with numeric Assay spec `95.0–105.0 % LC`
- **When** an `ANALYST` submits `result_numeric = 92.1` via `PATCH /api/tests/:id/result`
- **Then** HTTP `200` marks `pass_fail = "Fail"`, automatically opens a Critical `OOS` investigation in `"Phase I Lab Review"`, moves `SMP-2026-0144` to `"Quarantined"`, and logs `OOS_AUTO_OPENED`.
- **And When** the `ANALYST` subsequently tries to overwrite that same test row with `result_numeric = 99.0`
- **Then** HTTP `400` blocks modification (`OOS_RESULT_OVERWRITE_BLOCKED`), preserving `92.1` permanently.

## TC-US007-02: Phase I Assignable Lab Error Invalidation with QA E-Signature
- **Given** an open OOS investigation in `"Phase I Lab Review"`
- **When** `QA_MANAGER` calls `POST /api/investigations/:id/phase1-decision` with `lab_error_found = true`, `assignable_cause = "Volumetric flask #14 cracked during dilution; verified by supervisor"`, valid `password`, and `reason`
- **Then** HTTP `200` sets `sample_tests.is_invalidated = 1` (keeping `result_numeric = 92.1` intact), records an `e_signatures` entry (`Phase I OOS Invalidation`), and logs `OOS_PHASE1_INVALIDATED`.

## TC-US007-03: Phase I No Lab Error Escalates to Phase II Manufacturing Investigation
- **Given** an open OOS investigation in `"Phase I Lab Review"`
- **When** `QA_MANAGER` calls `POST /api/investigations/:id/phase1-decision` with `lab_error_found = false`, valid `password`, and `reason`
- **Then** HTTP `200` transitions the investigation to `"Phase II Investigation"`, sets `phase2_triggered_at`, keeps `sample_tests.is_invalidated = 0`, and records `e_signatures` + `OOS_ESCALATED_PHASE2`.

## TC-US007-04: Anti-"Testing Into Compliance" — Retest Cap Enforced at 2 Authorizations
- **Given** an OOS investigation in `"Phase II Investigation"` (`max_retests_allowed = 2`, `retests_authorized_count = 0`)
- **When** `QA_MANAGER` authorizes Retest #1 and Retest #2 via `POST /api/investigations/:id/authorize-retest` with valid password and rationale
- **Then** both succeed (`201`), creating 2 linked `sample_tests` rows (`retest_of_test_id` populated) and 2 `oos_retest_authorizations` rows.
- **And When** `QA_MANAGER` attempts a 3rd retest authorization
- **Then** HTTP `400` rejects the request (`Maximum retest cap reached`), preventing testing into compliance and auditing `OOS_RETEST_CAP_EXCEEDED`.

## TC-US007-05: Resampling Blocked in Phase I & Capped at 1 in Phase II
- **Given** an OOS investigation still in `"Phase I Lab Review"`
- **When** `QA_MANAGER` calls `POST /api/investigations/:id/authorize-resample`
- **Then** HTTP `400` rejects premature resampling (`OOS_RESAMPLE_BLOCKED_PHASE1`).
- **And When** the investigation is escalated to `"Phase II Investigation"`, the 1st resample succeeds (`201`, creating a linked child sample), and a 2nd resample attempt is rejected with HTTP `400` (`OOS_RESAMPLE_CAP_EXCEEDED`).

## TC-US007-06: RBAC Denial, Invalid Password & Audit Chain Verification
- **Given** authenticated `ANALYST`, `MICROBIOLOGIST`, `QC_REVIEWER`, `PRODUCTION_OPERATOR`, `ADMIN`, and `VIEWER` users
- **When** any of them attempts `POST /api/investigations/:id/phase1-decision`, `/authorize-retest`, or `/authorize-resample`
- **Then** HTTP `403` is returned (`OOS_RBAC_DENIED`, including `ADMIN` per `SoD-06`); when `QA_MANAGER` or `QP_APPROVER` submits a wrong password, HTTP `401` is returned; and `GET /api/audit-logs/verify` confirms `{ valid: true }`.
