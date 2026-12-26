# Test Cases — US-005: Physical Sample Aliquoting, Compositing/Pooling & Barcode Chain-of-Custody Controls

Traceability: All test cases map directly to `docs/stories/US-005-physical-sample-aliquoting-compositing-coc/story.md`.

---

## TC-US005-01: Positive Path — Parent Sample Split into Chemistry, Micro & Retain Aliquots with Mass Balance
- **Given** a `Primary` sample `SMP-2026-0144` with `quantity_received = 100`, `remaining_quantity = 100`, `unit = "tablets"`
- **When** an `ANALYST` calls `POST /api/samples/:id/aliquots` requesting 3 aliquots: Chemistry (`40`), Micro (`20`), and Retain (`30`)
- **Then** HTTP `201` creates 3 child samples (`SMP-2026-0144-A1`, `-A2`, `-A3`) with `parent_sample_id` set, `parent.remaining_quantity` decreases atomically from `100` to `10`, custody events are recorded on parent and children, and `SAMPLE_ALIQUOTED` is audited with before/after quantities.

## TC-US005-02: Boundary Failure — Over-Aliquoting Rejected Atomically
- **Given** `SMP-2026-0144` now has `remaining_quantity = 10` tablets
- **When** an `ANALYST` requests aliquots totaling `10.1` tablets
- **Then** HTTP `400` is returned (`Insufficient remaining sample quantity`), `remaining_quantity` remains `10`, zero child samples are created, and `ALIQUOT_BLOCKED_INSUFFICIENT_QTY` is audited.

## TC-US005-03: Positive Path — Multi-Container Compositing (Pooling) Within Same Batch
- **Given** 3 received drum sub-samples (`Drum 1`, `Drum 2`, `Drum 3`) for the same `product_name = "Atorvastatin Calcium API"`, `batch_number = "ATV-2612-RAW"`, and `unit = "g"`, each with `remaining_quantity = 10`
- **When** an `ANALYST` calls `POST /api/samples/composite` contributing `5 g` from each drum
- **Then** HTTP `201` creates a `Composite` sample with `quantity_received = 15 g` and `remaining_quantity = 15 g`, decrements each drum's `remaining_quantity` to `5 g`, inserts 3 `sample_composite_sources` lineage rows, and logs `SAMPLE_COMPOSITED` in `audit_logs`.

## TC-US005-04: Hard-Stop — Cross-Batch or Cross-Product Compositing Prohibited
- **Given** two samples with different `batch_number` values (e.g., `ATV-2612-RAW` and `ATV-2612-B2`)
- **When** an `ANALYST` attempts `POST /api/samples/composite` combining them
- **Then** HTTP `400` is returned blocking cross-batch pooling, source balances remain unchanged, and `COMPOSITE_BLOCKED_BATCH_MISMATCH` is audited.

## TC-US005-05: Broken Tamper-Evident Seal Auto-Quarantines Sample & Opens Major Deviation
- **Given** a sample in `"In Testing"` status
- **When** an `ANALYST` posts a custody transfer with `seal_intact = false` and `condition_notes = "Seal #90112 broken on arrival at Lab B"`
- **Then** HTTP `200` logs the custody event with `seal_intact = 0`, transitions the sample to `"Quarantined"`, auto-creates a **Major `Deviation`** in `investigations`, and logs `CUSTODY_SEAL_BREACH_QUARANTINE`.

## TC-US005-06: Segregation / RBAC — Quarantined Sample Aliquot Restricted to QA/QP, Production/Admin/Viewer Blocked
- **Given** a sample in `"Quarantined"` status
- **When** an `ANALYST`, `MICROBIOLOGIST`, `PRODUCTION_OPERATOR`, or `ADMIN` attempts `POST /api/samples/:id/aliquots`
- **Then** HTTP `403` is returned; when `QA_MANAGER` or `QP_APPROVER` performs the same aliquot for OOS investigative testing, HTTP `201` succeeds with `ALIQUOT_QUARANTINED_QA_OVERRIDE` audited.
- **And When** a `PRODUCTION_OPERATOR` or `QP_APPROVER` attempts active aliquoting/compositing (`SoD-05` / `SoD-07`), or a `VIEWER` attempts aliquoting, compositing, or custody transfer, HTTP `403` is returned and `GET /api/audit-logs/verify` returns `{ valid: true }`.
