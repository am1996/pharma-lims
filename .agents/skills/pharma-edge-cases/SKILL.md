---
name: pharma-edge-cases
description: Exhaustive checklist of SAP PP/PP-PI, SAP QM, LIMS, and QA/QC edge cases to embed into every user story and test suite.
---

# Corner-to-Corner Pharma Edge-Case Checklist

Ensure every User Story and Test Suite explicitly addresses applicable items below:

1. **SAP PP ↔ SAP QM Triggers:**
   - Inspection Lot origins (`01` Purchasing GR, `03` In-Process Control on Process Order release, `04` Production GR movement `101`, `08` Stock Transfer, `09` Recurring Batch Re-inspection, `89` Manual).
   - Partial Goods Receipts (`101`) vs. single lot accumulation, and Goods Receipt reversals (`102` / `122`) after LIMS sample login.
   - Batch derivation, split batches, and shelf-life / re-inspection date calculation.

2. **SAP QM ↔ LIMS Synchronization:**
   - Master Inspection Characteristics (MICs: quantitative tolerances, qualitative catalog codes, calculated/dependent MICs), Sampling Procedures, and Dynamic Modification Rules (DMR / skip-lot).
   - Physical sample creation, aliquoting, compositing/pooling, and chain-of-custody transfers.
   - Partial result transfer vs. full lot completion back to SAP QM.

3. **Lab Execution & OOS/OOT Controls:**
   - Hard-stops on out-of-calibration / overdue maintenance instruments and expired reagents or reference standards.
   - Phase I (laboratory error invalidation) vs. Phase II (full manufacturing OOS investigation) workflows.
   - Strict caps on retesting vs. resampling to prevent "testing into compliance."
   - Stability study pull windows and Environmental Monitoring (EM) alert/action excursions.

4. **QA Disposition & Usage Decision (UD):**
   - Force-completion rules for open MICs and dual e-signatures (QC Reviewer + QA/QP Approver).
   - Automated/manual UD stock postings (`321` Unrestricted, `344` Blocked, `349` Return to Quality Inspection) and UD reversal restrictions once stock is consumed.
   - Active Deviation, CAPA, or Change Control holds blocking batch release and Certificate of Analysis (CoA) generation/reprinting.
