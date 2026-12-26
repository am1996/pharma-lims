# Test Cases — US-001: SAP PP/QM Inspection Lot Auto-Ingestion, Partial GR & Reversal Handling

Traceability: All test cases map directly to `docs/stories/US-001-sap-pp-qm-inspection-lot-sync/story.md`.

---

## TC-US001-01: Positive Path — Auto-Ingest Origin `04` Production GR Lot (`QALITY02`) with Auto-Assigned MICs
- **Given** an authenticated `ANALYST`, `QC_REVIEWER`, `QA_MANAGER`, or `ADMIN` user and active master specifications for `Amoxicillin 500mg Capsules`
- **When** `POST /api/integrations/sap/inspection-lots` is called with `inspection_lot_number = "040000182941"`, `origin = "04"`, `process_order = "10004582"`, `movement_type = "101"`, `lot_quantity = 250000`, `unit = "capsules"`, `mfg_date = "2026-12-01"`, `shelf_life_expiry_date = "2028-12-01"`, `dmr_stage = "NORMAL"`, and unique `idoc_number = "IDOC-QALITY02-0001"`
- **Then** HTTP `201` is returned, a `sap_inspection_lots` record with `sap_status = "REL"` is created, a linked `samples` record (`In-Process`/`Finished Product`) is auto-created with all active MICs assigned in `sample_tests`, a `sap_lot_movements` (`101`) row is recorded, and an immutable `audit_logs` entry (`SAP_LOT_INGESTED`) is appended with valid SHA-256 chain hash.

## TC-US001-02: Idempotency — Duplicate `QALITY02` IDoc Delivery Does Not Duplicate Lot or Sample
- **Given** inspection lot `040000182941` was already ingested with `idoc_number = "IDOC-QALITY02-0001"`
- **When** the exact same `POST /api/integrations/sap/inspection-lots` request with `idoc_number = "IDOC-QALITY02-0001"` is re-sent
- **Then** HTTP `200` is returned with `idempotent: true`, the existing lot and sample IDs are returned unchanged, no duplicate `samples` or `sample_tests` rows are created, and an audit entry `SAP_IDOC_DUPLICATE_IGNORED` is recorded.

## TC-US001-03: Partial GR (`101`) Accumulation vs. Rejection After Usage Decision
- **Given** an open `SINGLE_LOT` inspection lot `040000182941` with `accumulated_gr_quantity = 100000`
- **When** a second partial Goods Receipt (`movement_type = "101"`, `quantity = 50000`, `material_document = "5000012346"`) is posted via `POST /api/integrations/sap/inspection-lots/040000182941/movements`
- **Then** `accumulated_gr_quantity` increases to `150000`, `sap_lot_movements` stores the new movement, existing verified test results remain untouched, and `SAP_PARTIAL_GR_ACCUMULATED` is logged with `before_json` (`100000`) and `after_json` (`150000`).
- **And When** another `101` movement is posted after the lot reaches `sap_status = "UD_POSTED"`
- **Then** HTTP `409` is returned blocking accumulation on a completed lot and logging `SAP_GR_AFTER_UD_REJECTED`.

## TC-US001-04: GR Reversal (`102`/`122`) After Test Execution Triggers Quarantine & Major Deviation (ALCOA+ Preservation)
- **Given** inspection lot `040000182941` has a linked sample with at least one `Submitted` or `Verified` test result
- **When** a full GR reversal (`movement_type = "102"`, `quantity = 150000`) is posted to `POST /api/integrations/sap/inspection-lots/040000182941/reversal`
- **Then** the lot transitions to `sap_status = "REVERSED"`, the linked sample is placed in `"Quarantined"` status (not deleted), all existing `sample_tests` remain intact and immutable, a Major `Deviation` investigation is automatically opened referencing the sample, and `SAP_GR_REVERSAL_DEVIATION_OPENED` is recorded in `audit_logs`.

## TC-US001-05: Negative / Boundary — Missing Origin References, Invalid Expiry, and Sterile Skip-Lot Hard-Stop
- **Given** an authenticated `QA_MANAGER`
- **When** `POST /api/integrations/sap/inspection-lots` is called with:
  1. `origin = "01"` without `purchase_order`, OR
  2. `shelf_life_expiry_date <= mfg_date`, OR
  3. `dmr_stage = "SKIP"` with `is_sterile = true`
- **Then** each request is rejected with HTTP `400`, a clear regulatory validation error message, zero partial rows committed to SQLite, and blocked skip-lot attempts write `SAP_DMR_SKIP_BLOCKED` to `audit_logs`.

## TC-US001-06: Split Batch Derivation — Child Expiry Cannot Exceed Parent Batch Shelf-Life
- **Given** a parent batch `AMX-2611-A` with `shelf_life_expiry_date = "2028-06-30"`
- **When** a split lot (`accumulation_mode = "SPLIT_LOT"`, `parent_batch_number = "AMX-2611-A"`) is ingested with `shelf_life_expiry_date = "2029-01-01"`
- **Then** HTTP `400` is returned preventing shelf-life extension beyond the parent batch expiry; when ingested with `shelf_life_expiry_date = "2028-06-30"`, HTTP `201` succeeds and links parent-child genealogy.

## TC-US001-07: Partial Result Sync vs. Full Result Sync Gate
- **Given** an inspection lot with 4 assigned MICs where 2 are `Verified` and 2 remain `Pending`
- **When** `POST /api/sap-lots/:id/sync-results` is called with `mode = "PARTIAL_RESULT"`
- **Then** HTTP `201` queues a `PARTIAL_RESULT` outbound `QALITY02` message containing only the 2 `Verified` MICs.
- **And When** called with `mode = "FULL_RESULT"` while 2 MICs remain unverified
- **Then** HTTP `400` rejects the full-lot completion sync until all mandatory MICs are `Verified`.

## TC-US001-08: RBAC Segregation of Duties & Audit Trail Chain Integrity
- **Given** authenticated `VIEWER`, `PRODUCTION_OPERATOR`, `ADMIN`, and `QA_MANAGER` / `QP_APPROVER` users
- **When** `VIEWER` or `PRODUCTION_OPERATOR` attempts `POST /api/integrations/sap/inspection-lots` or `POST /api/sap-lots/:id/dmr-override`
- **Then** HTTP `403` is returned; when `ADMIN` attempts `POST /api/sap-lots/:id/dmr-override` or `POST /api/integrations/sap/inspection-lots/:lotNumber/reversal`, HTTP `403` is returned (`SoD-06`); when `QA_MANAGER` or `QP_APPROVER` performs a DMR reduction (`NORMAL` → `REDUCED`) without valid password re-authentication, HTTP `401` is returned; when re-authenticated with valid password, HTTP `200` succeeds, writes to `e_signatures`, and `GET /api/audit-logs/verify` returns `{ valid: true }`.
