# US-005: Physical Sample Aliquoting, Compositing/Pooling & Barcode Chain-of-Custody Controls

## Metadata
- **Story ID:** `US-005`
- **Slug:** `physical-sample-aliquoting-compositing-coc`
- **Status:** `READY FOR DEV`
- **Regulatory Scope:** FDA 21 CFR Part 11, EU GMP Annex 11, ISO/IEC 17025 §7.4 (Handling of Test Items), ALCOA+
- **Persona:** QC Sample Reception Specialist / Senior QC Analyst

## User Story
**As a** QC Sample Reception Specialist and Senior QC Analyst,  
**I want** PharmaLIMS to support parent-to-child **physical sample aliquoting** (splitting one received lot sample into Chemistry, Microbiology, and Retain aliquots with strict mass-balance enforcement), **multi-container compositing/pooling** (combining sub-samples from multiple drums/containers into a single composite test sample with full parent traceability), tamper-evident seal ID verification on every custody transfer, and storage temperature excursion flagging,  
**So that** physical sample lineage, remaining quantity, and custody integrity are mathematically preserved from receiving dock to final retain disposal.

---

## System of Record & Integration Triggers

| Domain | System of Record | Interface / Trigger Mechanism | Direction |
| :--- | :--- | :--- | :--- |
| Physical Sample Pool / Containers (QPR2/QPR4) | **SAP QM ↔ PharmaLIMS** | Syncs physical sample IDs (`QPR1` / `BAPI_QPMK_SAVEREPLICA`) with LIMS `sample_aliquots` & `sample_composites` | Bi-directional |
| Aliquoting, Compositing & Seal-Verified Custody Transfers | **PharmaLIMS** | REST `POST /api/samples/:id/aliquots`, `POST /api/samples/composite`, `POST /api/samples/:id/custody` | QC Lab → LIMS |

---

## Data Schema & Validation Rules

### Schema Extensions (`server/db.ts`)

1. **Extend `samples` table (additive columns via migration check):**
   - `parent_sample_id` INTEGER REFERENCES `samples(id)` (populated for aliquots)
   - `sample_role` TEXT NOT NULL DEFAULT `'Primary'` CHECK (`sample_role` IN (`'Primary'`, `'Aliquot'`, `'Composite'`, `'Retain'`))
   - `remaining_quantity` REAL (initialized to `quantity_received`; decremented on aliquoting/consumption)
   - `seal_number` TEXT (tamper-evident barcode/seal identifier)

2. **`sample_composite_sources`** (many-to-one lineage for pooled/composited samples)
   - `id` INTEGER PRIMARY KEY AUTOINCREMENT
   - `composite_sample_id` INTEGER NOT NULL REFERENCES `samples(id)` ON DELETE CASCADE
   - `source_sample_id` INTEGER NOT NULL REFERENCES `samples(id)`
   - `quantity_contributed` REAL NOT NULL CHECK (`quantity_contributed` > 0)
   - `unit` TEXT NOT NULL
   - `container_ref` TEXT NOT NULL (e.g., `Drum 1 of 5`)
   - `created_at` TEXT NOT NULL

3. **Extend `custody_events`:**
   - `seal_number` TEXT
   - `seal_intact` INTEGER NOT NULL DEFAULT 1 CHECK (`seal_intact` IN (0, 1))
   - `observed_temp_c` REAL

### Validation & Hard-Stop Rules
- **Mass-Balance Conservation (Aliquoting):**
  - `POST /api/samples/:id/aliquots` accepts an array of child aliquots (`purpose`, `quantity`, `storage_location`, `storage_condition`, `seal_number`).
  - Sum of requested child `quantity` values MUST be `<= parent.remaining_quantity` (else HTTP `400` hard-stop: insufficient remaining sample mass).
  - Unit of every aliquot MUST match the parent sample's `unit`.
  - Cannot aliquot a sample in `'Rejected'` or `'Disposed'` status (`400`).
  - Atomically decrements `parent.remaining_quantity` and generates child codes (`<parent_code>-A1`, `-A2`, ...), each inheriting `product_name`, `batch_number`, `sample_type`, and an initial `Registered` custody event referencing the parent.
- **Compositing / Pooling Rules (`POST /api/samples/composite`):**
  - Requires ≥ 2 distinct source samples sharing the **exact same `product_name`, `batch_number`, and `unit`**! Cross-batch or cross-product compositing is strictly prohibited (**Hard-Stop HTTP `400`**).
  - Every source sample must have `remaining_quantity >= quantity_contributed` and cannot be `'Rejected'`.
  - Atomically deducts `quantity_contributed` from each source, creates a new `sample_role = 'Composite'` sample with `quantity_received = sum(contributions)`, and links all rows in `sample_composite_sources`.
- **Broken Tamper-Evident Seal Escalation:**
  - If any custody transfer records `seal_intact = false` (`0`), the system logs the custody event, automatically moves the sample to `'Quarantined'`, and auto-opens a **Major `Deviation`** (`Broken Tamper-Evident Seal Detected`) requiring QA investigation!

---

## Edge-Case Handling Matrix

| # | Edge Case | Detection Condition | System Enforcement / Hard-Stop | Audit & SAP/LIMS Impact |
| :--- | :--- | :--- | :--- | :--- |
| 1 | **Over-Aliquoting (Mass Balance Violation)** | Sum of aliquot quantities > `parent.remaining_quantity` | **Hard-Stop HTTP `400`**; transaction rolled back cleanly | Audit `ALIQUOT_BLOCKED_INSUFFICIENT_QTY` |
| 2 | **Cross-Batch / Cross-Product Compositing Attempt** | Source samples in `/api/samples/composite` differ in `batch_number`, `product_name`, or `unit` | **Hard-Stop HTTP `400`**: GMP forbids pooling distinct batches | Audit `COMPOSITE_BLOCKED_BATCH_MISMATCH` |
| 3 | **Broken Tamper-Evident Seal on Transfer** | `seal_intact = false` submitted on `POST /api/samples/:id/custody` | Persist event, move sample to `'Quarantined'`, auto-open Major `Deviation` | Audit `CUSTODY_SEAL_BREACH_QUARANTINE` |
| 4 | **Aliquoting a Rejected / Quarantined Sample** | `parent.status === 'Rejected'` (or `'Quarantined'` without QA/QP role) | Block `Rejected` unconditionally (`400`); allow `Quarantined` aliquoting ONLY for `QA_MANAGER`/`QP_APPROVER` for OOS investigation testing (`ADMIN` blocked per `SoD-06`) | Audit `ALIQUOT_QUARANTINED_QA_OVERRIDE` or blocked |
| 5 | **Duplicate Source Sample in Composite Request** | Same `source_sample_id` listed twice in `sources` array | Reject HTTP `400` to prevent double-counting container pool | Validation error |

---

## 21 CFR Part 11 / EU Annex 11 Audit, RBAC & E-Signature Rules
- Every aliquot split, composite pool creation, and seal-verified custody transfer writes an immutable `audit_logs` record capturing parent/child IDs, before/after `remaining_quantity`, seal status, and operator identity.
- **RBAC (Aligned with US-010 Master 8-Role Registry):**
  - **Custody Handoff / Transfer (`POST /api/samples/:id/custody`):** `PRODUCTION_OPERATOR`, `ANALYST`, `MICROBIOLOGIST`, `QC_REVIEWER`, `QA_MANAGER` (`ADMIN`, `QP_APPROVER`, `VIEWER` → HTTP `403`).
  - **Active Sample Aliquoting & Same-Batch Compositing (`POST .../aliquots`, `POST /api/samples/composite`):** `ANALYST`, `MICROBIOLOGIST`, `QC_REVIEWER`, `QA_MANAGER` (`PRODUCTION_OPERATOR`, `QP_APPROVER`, `ADMIN`, `VIEWER` → HTTP `403`).
  - **Quarantined Sample Aliquot Override:** `QA_MANAGER` or `QP_APPROVER` ONLY (`ANALYST`, `MICROBIOLOGIST`, `QC_REVIEWER`, `ADMIN`, `PRODUCTION_OPERATOR`, `VIEWER` → HTTP `403`).

## UI & Workflow Requirements
- In **Samples & CoA** sample detail drawer, display `sample_role` badge, `remaining_quantity / quantity_received`, parent/child lineage tree (clickable links to parent, aliquots, and composite source drums), **Split Aliquots** modal, **Create Composite Pool** action, and **Tamper-Evident Seal Intact** checkbox in custody transfers.
