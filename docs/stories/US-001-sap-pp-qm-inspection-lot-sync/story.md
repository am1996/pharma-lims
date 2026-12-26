# US-001: SAP PP/QM Inspection Lot Auto-Ingestion, Partial GR & Reversal Handling

## Metadata
- **Story ID:** `US-001`
- **Slug:** `sap-pp-qm-inspection-lot-sync`
- **Status:** `READY FOR DEV`
- **Regulatory Scope:** FDA 21 CFR Part 11, EU GMP Annex 11, ALCOA+, GAMP 5
- **Persona:** QC Sample Coordinator / SAP QM Integration Specialist

## User Story
**As a** QC Sample Coordinator and Quality Systems Engineer,  
**I want** PharmaLIMS to automatically ingest SAP PP/PP-PI and SAP QM Inspection Lots across all GMP origins (`01`, `03`, `04`, `08`, `09`, `89`), manage partial Goods Receipts (`101`) and GR reversals (`102`/`122`), derive parent/split batch genealogy and shelf-life/re-inspection dates, and auto-generate LIMS samples with Master Inspection Characteristics (MICs) and Dynamic Modification Rules (DMR / skip-lot),  
**So that** every manufacturing, purchasing, and recurring-inspection lot is synchronized deterministically between SAP and LIMS with zero orphan samples, zero duplicate logins, and full 21 CFR Part 11 traceability.

---

## System of Record & Integration Triggers

| Domain | System of Record | Interface / Trigger Mechanism | Direction |
| :--- | :--- | :--- | :--- |
| Process Order & Goods Movement (`101`, `102`, `122`) | **SAP PP / PP-PI** | Material Document posting → Inspection Lot creation (`QA01`/`MIGO`/`COR6N`) | SAP PP → SAP QM |
| Inspection Lot, MICs, Sampling Procedure, DMR | **SAP QM** | IDoc `QALITY02` / BAPI `BAPI_INSPLOT_GETDETAIL` / OData `API_INSPECTIONLOT_SRV` → PharmaLIMS `POST /api/integrations/sap/inspection-lots` | SAP QM → LIMS |
| GR Reversal / Lot Cancellation (`102`/`122`) | **SAP MM / PP** | IDoc `QALITY02` (`STATUS=CRTD/LTCA` or `MOVEMENT_TYPE IN (102,122)`) → PharmaLIMS `POST /api/integrations/sap/inspection-lots/:lotNumber/reversal` | SAP QM → LIMS |
| Physical Sample Login, Testing, Partial/Full Results | **PharmaLIMS** | REST API `POST /api/sap-lots/:id/sync-results` → outbound queue (`QALITY02` / `BAPI_INSPOPER_RECORDRESULTS`) | LIMS → SAP QM |
| Batch Genealogy & Shelf-Life / Re-Inspection Dates | **SAP BM / LIMS** | Batch Derivation (`MSC2N` / `BAPI_BATCH_CHANGE`) synced on lot ingestion & UD | Bi-directional |

### Supported SAP Inspection Lot Origins
- `01` — Goods Receipt for Purchase Order (Raw Materials / Packaging)
- `03` — In-Process Control (IPC) triggered on Process Order Release (`COR2`)
- `04` — Goods Receipt from Production (Movement `101`, Finished / Bulk Product)
- `08` — Stock Transfer Inspection
- `09` — Recurring Batch Re-inspection (triggered when `next_reinspection_date` approaches)
- `89` — Miscellaneous / Manual Inspection Lot

---

## Data Schema & Validation Rules

### New SQLite Tables (`server/db.ts`)

1. **`sap_inspection_lots`**
   - `id` INTEGER PRIMARY KEY AUTOINCREMENT
   - `inspection_lot_number` TEXT UNIQUE NOT NULL (12-digit SAP lot number, e.g., `040000182941`)
   - `origin` TEXT NOT NULL CHECK (`origin` IN (`'01'`, `'03'`, `'04'`, `'08'`, `'09'`, `'89'`))
   - `sap_plant` TEXT NOT NULL (e.g., `1000`)
   - `material_code` TEXT NOT NULL
   - `product_name` TEXT NOT NULL
   - `batch_number` TEXT NOT NULL
   - `parent_batch_number` TEXT (nullable; populated for split or derived batches)
   - `process_order` TEXT (nullable; required when `origin` IN (`'03'`, `'04'`))
   - `purchase_order` TEXT (nullable; required when `origin = '01'`)
   - `movement_type` TEXT NOT NULL CHECK (`movement_type` IN (`'101'`, `'102'`, `'122'`, `'322'`, `'NONE'`))
   - `lot_quantity` REAL NOT NULL CHECK (`lot_quantity` > 0)
   - `accumulated_gr_quantity` REAL NOT NULL DEFAULT 0
   - `unit` TEXT NOT NULL
   - `accumulation_mode` TEXT NOT NULL DEFAULT `'SINGLE_LOT'` CHECK (`accumulation_mode` IN (`'SINGLE_LOT'`, `'SPLIT_LOT'`))
   - `dmr_stage` TEXT NOT NULL DEFAULT `'NORMAL'` CHECK (`dmr_stage` IN (`'NORMAL'`, `'TIGHTENED'`, `'REDUCED'`, `'SKIP'`))
   - `sampling_procedure` TEXT NOT NULL
   - `mfg_date` TEXT NOT NULL (ISO `YYYY-MM-DD`)
   - `shelf_life_expiry_date` TEXT NOT NULL (ISO `YYYY-MM-DD`, must be > `mfg_date`)
   - `reinspection_date` TEXT (ISO `YYYY-MM-DD`, computed from material shelf-life / re-test interval)
   - `sap_status` TEXT NOT NULL DEFAULT `'REL'` CHECK (`sap_status` IN (`'CRTD'`, `'REL'`, `'INSP'`, `'UD_POSTED'`, `'CANCELLED'`, `'REVERSED'`))
   - `idoc_number` TEXT UNIQUE NOT NULL (idempotency key for `QALITY02`)
   - `sample_id` INTEGER REFERENCES `samples(id)`
   - `created_at` TEXT NOT NULL
   - `updated_at` TEXT NOT NULL

2. **`sap_lot_movements`** (tracks partial GR `101` accumulations and `102`/`122` reversals)
   - `id` INTEGER PRIMARY KEY AUTOINCREMENT
   - `lot_id` INTEGER NOT NULL REFERENCES `sap_inspection_lots(id)` ON DELETE CASCADE
   - `material_document` TEXT UNIQUE NOT NULL
   - `movement_type` TEXT NOT NULL CHECK (`movement_type` IN (`'101'`, `'102'`, `'122'`))
   - `quantity` REAL NOT NULL
   - `unit` TEXT NOT NULL
   - `posted_at` TEXT NOT NULL
   - `idoc_number` TEXT NOT NULL
   - `notes` TEXT

3. **`sap_outbound_queue`** (guaranteed delivery ledger for partial/full result transfer back to SAP QM)
   - `id` INTEGER PRIMARY KEY AUTOINCREMENT
   - `lot_id` INTEGER NOT NULL REFERENCES `sap_inspection_lots(id)`
   - `message_type` TEXT NOT NULL CHECK (`message_type` IN (`'PARTIAL_RESULT'`, `'FULL_RESULT'`, `'USAGE_DECISION'`))
   - `idoc_type` TEXT NOT NULL DEFAULT `'QALITY02'`
   - `payload_json` TEXT NOT NULL
   - `status` TEXT NOT NULL DEFAULT `'PENDING'` CHECK (`status` IN (`'PENDING'`, `'SENT'`, `'ACK'`, `'FAILED'`))
   - `created_at` TEXT NOT NULL
   - `acknowledged_at` TEXT

### Validation & RBAC Rules
- **Idempotency:** Duplicate `idoc_number` MUST return HTTP `200` (idempotent replay) without creating a duplicate lot or sample.
- **Origin Enforcement:** `origin = '01'` requires `purchase_order`; `origin IN ('03','04')` requires `process_order`.
- **Shelf-Life / Re-inspection Derivation:** `shelf_life_expiry_date` must be strictly later than `mfg_date`; if `reinspection_date` is omitted on `origin = '01'` or `'09'`, auto-compute `min(mfg_date + retest_interval_days, shelf_life_expiry_date)`.
- **DMR Skip-Lot Control:** When `dmr_stage = 'SKIP'`, LIMS logs the lot as `SKIP` (no mandatory physical QC tests generated unless a QA Manager manually overrides to `'NORMAL'` due to active deviation/OOS on the material). However, **sterile/aseptic RABS batches (`origin = '04'` with sterile flag) can NEVER be set to `SKIP`** — hard-stop HTTP `400`.
- **RBAC (Aligned with US-010 Master 8-Role GxP Registry):**
  - **Ingest `QALITY02` Lots & Post Partial GR (`101`):** `ADMIN`, `ANALYST`, `QC_REVIEWER`, `QA_MANAGER` (`PRODUCTION_OPERATOR`, `MICROBIOLOGIST`, `QP_APPROVER`, `VIEWER` → HTTP `403`).
  - **Trigger Partial/Full Result Sync (`POST /api/sap-lots/:id/sync-results`):** `ANALYST`, `QC_REVIEWER`, `QA_MANAGER` (`ADMIN`, `PRODUCTION_OPERATOR`, `MICROBIOLOGIST`, `QP_APPROVER`, `VIEWER` → HTTP `403`).
  - **GR Reversal Governance (`102`/`122`) & E-Signed DMR Stage Override (`NORMAL` ↔ `REDUCED`/`TIGHTENED`/`SKIP`):** `QA_MANAGER` or `QP_APPROVER` ONLY (`ADMIN` is blocked per `SoD-06`; `ANALYST`, `QC_REVIEWER`, `MICROBIOLOGIST`, `PRODUCTION_OPERATOR`, `VIEWER` → HTTP `403`).

---

## Edge-Case Handling Matrix

| # | Edge Case | Detection Condition | System Enforcement / Hard-Stop | Audit & SAP/LIMS Impact |
| :--- | :--- | :--- | :--- | :--- |
| 1 | **Duplicate `QALITY02` IDoc Delivery** | Incoming `idoc_number` already exists in `sap_inspection_lots` or `sap_lot_movements` | Return HTTP `200` with `idempotent: true` and existing record; do not duplicate sample/tests | Audit entry `SAP_IDOC_DUPLICATE_IGNORED` logged |
| 2 | **Partial GR (`101`) Accumulation** | Additional `101` movement arrives for existing `SINGLE_LOT` with `sap_status IN ('REL','INSP')` | Append to `sap_lot_movements`, increment `accumulated_gr_quantity`, update `samples.lot_size` & custody event without resetting verified tests | Audit entry `SAP_PARTIAL_GR_ACCUMULATED` with old/new quantity |
| 3 | **Partial GR (`101`) After Lot Already Completed/Released** | `101` arrives for lot with `sap_status = 'UD_POSTED'` | Reject accumulation (`409 Conflict`); require SAP to generate a new split inspection lot | Audit entry `SAP_GR_AFTER_UD_REJECTED` |
| 4 | **GR Reversal (`102`/`122`) Before Verification** | Reversal movement arrives where net quantity becomes `0` and no tests are `Verified` | Set `sap_status = 'REVERSED'`, set linked sample status to `'Rejected'` (cancelled), lock further result entry | Audit entry `SAP_GR_REVERSAL_LOCKED`; custody event logged |
| 5 | **GR Reversal (`102`/`122`) After Partial Testing / Verification** | Reversal arrives when ≥1 test is `Submitted` or `Verified`, or sample is `Released` | **Hard-Stop:** Flag lot `REVERSED`, place sample in `'Quarantined'` (if not Released), auto-open Major `Deviation` requiring QA assessment; block silent deletion of GMP test data | Preserves ALCOA+ data integrity; audit entry `SAP_GR_REVERSAL_DEVIATION_OPENED` |
| 6 | **Skip-Lot Attempt on Sterile / RABS Material** | `dmr_stage = 'SKIP'` submitted for sterile product or `origin = '04'` marked `is_sterile = true` | Reject with HTTP `400`: sterile/RABS lots are ineligible for skip-lot | Audit entry `SAP_DMR_SKIP_BLOCKED` |
| 7 | **Split Batch Derivation** | `parent_batch_number` supplied with `accumulation_mode = 'SPLIT_LOT'` | Link child lot to parent batch; inherit `mfg_date` and earliest `shelf_life_expiry_date` (child cannot exceed parent expiry) | Audit entry `SAP_SPLIT_BATCH_DERIVED` |
| 8 | **Partial Result Sync vs. Full Completion** | Outbound sync invoked while some MICs remain `Pending` | Queue `PARTIAL_RESULT` payload containing only `Verified` MICs; block `FULL_RESULT` until 100% of mandatory MICs are `Verified` | Audit entry `SAP_PARTIAL_RESULT_QUEUED` or `SAP_FULL_RESULT_QUEUED` |

---

## 21 CFR Part 11 / EU Annex 11 Audit & E-Signature Rules
- Every lot ingestion, partial GR accumulation, GR reversal, DMR stage override, and outbound SAP result transfer writes an immutable entry to `audit_logs` via `recordAudit()` capturing `who` (`user_id`, `user_name`, `user_role`), `what` (`action`, `entity_type`, `entity_id`), `old_value` (`before_json`), `new_value` (`after_json`), `timestamp_utc`, and `reason_for_change` (`reason`).
- Manual DMR stage reduction (`NORMAL` → `REDUCED`/`SKIP`) requires `QA_MANAGER` or `QP_APPROVER` password re-authentication via `verifyUserPassword()` and records a binding entry in `e_signatures` (`ADMIN` excluded per `SoD-06`).
- Existing test records on a reversed lot are NEVER deleted (`DELETE` prohibited) — preserving ALCOA+ Attributable, Legible, Contemporaneous, Original, Accurate, Complete, Consistent, Enduring, and Available principles.

## UI & Workflow Requirements
- Add a **SAP PP/QM Lots** panel (or tab within Samples & CoA) displaying `inspection_lot_number`, `origin` badge (`01`/`03`/`04`/`08`/`09`/`89`), `process_order`/`purchase_order`, `dmr_stage`, `accumulated_gr_quantity`, `shelf_life_expiry_date`, `reinspection_date`, and `sap_status`.
- Provide actions to simulate/ingest a `QALITY02` Inspection Lot payload, record a Partial GR (`101`) or Reversal (`102`/`122`), and push Partial/Full Results to the SAP outbound queue with live payload inspection.
