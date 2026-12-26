# Test Cases — US-008: RABS Aseptic Process Simulation (Media Fill / APS) & Smoke Study Qualification

Traceability: All test cases map directly to `docs/stories/US-008-rabs-aseptic-media-fill-aps/story.md`.

---

## TC-US008-01: Positive Path — Compliant Dual-Stage Media Fill Passes Inspection & Qualifies RABS for 180 Days
- **Given** RABS unit `RABS-LINE-01` and unexpired TSB `Micro Media` (`RGT-0134`) with `gpt_passed = 1`
- **When** a `MICROBIOLOGIST` (`Elena Rostova`) registers an APS run (`units_filled = 6000`, `units_incubated = 5980`, `inherent_interventions_simulated = 5`, `corrective_interventions_simulated = 3`, `stage1_temp_c = 22.5`, `stage1_days = 7`, `stage2_temp_c = 32.5`, `stage2_days = 7`, `smoke_study_ref = "SMK-RABS1-2026-01"`), records 100% inspection (`units_inspected = 5980`, `positive_units_found = 0`), and `QA_MANAGER` or `QP_APPROVER` approves via `POST /api/rabs/aps-runs/:id/approve` with valid password
- **Then** `result = "Pass"`, `valid_until` is set to `executed_at + 180 days`, an `e_signatures` entry (`RABS APS Qualification Approved`) is stored, and `audit_logs` records all lifecycle transitions.

## TC-US008-02: Zero-Contamination Target — 1 Positive Unit Fails APS, Locks RABS Unit & Auto-Opens Critical Deviation + CAPA
- **Given** an in-incubation APS run on `RABS-LINE-01` (`units_incubated = 5500`)
- **When** `POST /api/rabs/aps-runs/:id/inspection` records `units_inspected = 5500` and `positive_units_found = 1`
- **Then** HTTP `200` sets `result = "Fail"`, immediately transitions `RABS-LINE-01` status to `"Locked - Deviation"`, automatically creates BOTH a **Critical `Deviation`** and a linked **Critical `CAPA`** in `investigations`, and logs `RABS_APS_FAILED_LINE_LOCKED`.

## TC-US008-03: Hard-Stop — Non-Compliant Incubation Parameters or Failed GPT Media Rejected
- **Given** a request to `POST /api/rabs/aps-runs` with:
  1. `stage1_temp_c = 28.0` (outside `20–25°C`), OR
  2. `stage2_days = 5` (`< 7 days`), OR
  3. `gpt_passed = 0`, OR
  4. an expired `Micro Media` lot
- **Then** each request is rejected with HTTP `400` and zero APS records are created.

## TC-US008-04: Hard-Stop — Cannot Approve a Failed APS Run
- **Given** an APS run with `result = "Fail"` (`positive_units_found = 1`)
- **When** `QA_MANAGER` attempts `POST /api/rabs/aps-runs/:id/approve` with valid password
- **Then** HTTP `400` blocks qualification approval (`RABS_APS_APPROVE_FAILED_BLOCKED`).

## TC-US008-05: Cross-Story Gate — Expired or Failed APS Blocks RABS Batch Line Clearance (US-002)
- **Given** a RABS unit whose only approved APS run has `valid_until` in the past (expired > 180 days)
- **When** `QA_MANAGER` attempts `POST /api/rabs/runs/:id/clear` on that RABS unit
- **Then** HTTP `400` blocks line clearance citing expired semi-annual APS qualification (`RABS_CLEARANCE_BLOCKED_APS_EXPIRED`).

## TC-US008-06: RBAC Denial & SHA-256 Audit Integrity
- **Given** authenticated `MICROBIOLOGIST`, `ANALYST`, `PRODUCTION_OPERATOR`, `ADMIN`, and `VIEWER` users
- **When** `MICROBIOLOGIST` (`SoD-08`), `ADMIN` (`SoD-06`), `ANALYST`, `PRODUCTION_OPERATOR`, or `VIEWER` attempts `POST /api/rabs/aps-runs/:id/approve`
- **Then** HTTP `403` is returned; `ANALYST`, `PRODUCTION_OPERATOR`, `ADMIN`, and `VIEWER` also receive `403` on `POST /api/rabs/aps-runs`; and `GET /api/audit-logs/verify` returns `{ valid: true }`.
