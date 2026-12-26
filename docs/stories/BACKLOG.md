# PharmaLIMS — Enterprise GxP, SAP PP/QM & RABS Master Backlog

**Author:** PH (Principal Pharmaceutical Enterprise & Quality Systems Architect)  
**Compliance Baseline:** FDA 21 CFR Part 11, FDA 21 CFR Part 211, EU GMP Annex 1 (2022), EU GMP Annex 11, EU GMP Annex 16 (QP Certification), ICH Q1A(R2) / Q1E, ALCOA+, GAMP 5  
**Total Stories:** `10` (`US-001` – `US-010`) | **Total Traceable Test Cases:** `69`

---

## Master GxP RBAC Role Registry & Demo Seed Accounts (Single Source of Truth)

> **Backward Compatibility:** All 4 original roles (`ADMIN`, `QA_MANAGER`, `ANALYST`, `VIEWER`) and their existing seed credentials are preserved intact, expanded with 4 specialized sterile/GMP roles (`PRODUCTION_OPERATOR`, `MICROBIOLOGIST`, `QC_REVIEWER`, `QP_APPROVER`). Full Role-to-Capability Matrix & SoD Rules are defined in [`US-010/story.md`](./US-010-gxp-rbac-dual-esign-qa-usage-decision/story.md).

| # | Role Enum Code | Display Name | Department | Seed Email | Seed Password | Seeded Full Name & Title | Core GxP Authority & SoD Boundary |
| :- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | `ADMIN` | System Administrator | Quality Systems / IT | `admin@heliosbio.com` | `Admin!2026` | Dr. Nadia Mansour — Quality Systems & Lab IT Director | User/role provisioning, master data (RABS units, EM locations, equipment, specs, studies), audit verify. **Blocked (`403`) from QA/QP batch release, OOS/APS/Clearance approvals (`SoD-06`).** |
| 2 | `PRODUCTION_OPERATOR` | Sterile Production Operator | Sterile Manufacturing | `operator@heliosbio.com` | `Operator!2026` | Marcus Vance — Lead Aseptic RABS Operator | RABS batch run prep/start/complete, glove-port interventions, door events, glove leak testing & replacement, production custody handoff. **Blocked (`403`) from QC testing, QA clearance, SAP DMR & disposition (`SoD-05`).** |
| 3 | `ANALYST` | QC Analytical Chemist | Analytical Chemistry | `analyst@heliosbio.com` | `Analyst!2026` | Omar El-Sayed — Senior QC Analyst | SAP lot intake/sync, active sample aliquoting/compositing/CoC, QC MIC result entry & reagent consumption, in-window stability pulls & pull assay entry. **Blocked (`403`) from peer verification, OOS authorization & release.** |
| 4 | `MICROBIOLOGIST` | QC Microbiologist / EM Specialist | QC Microbiology | `micro@heliosbio.com` | `Micro!2026` | Elena Rostova — Senior Sterile Microbiologist | Grade A/B EM readings & microbial species ID, RABS glove leak tests/replacement, RABS APS Media Fill execution & 100% inspection, micro MIC testing, micro sample CoC/stability pulls. **Blocked (`403`) from APS approval, deviation closure & release (`SoD-08`).** |
| 5 | `QC_REVIEWER` | QC Technical Reviewer | Quality Control | `reviewer@heliosbio.com` | `Reviewer!2026` | Dr. Priya Nair — QC Laboratory Supervisor | 4-eyes independent MIC verification (`analyst_id != req.user.id`), SAP partial/full result sync, **Dual E-Sign Stage 1 (QC Technical Review)**, controlled CoA reprinting. **Blocked (`403`) from Stage 2 Final Usage Decision.** |
| 6 | `QA_MANAGER` | QA Compliance Manager | Quality Assurance | `qa@heliosbio.com` | `QaPass!2026` | David Lindholm — QA Release Manager | RABS Line Clearance (`!= creator`), OOS Phase I/II & Retest/Resample authorizations, Deviation/CAPA/Change Control governance, APS approval, Stability OOW/Shelf-Life approval, SAP DMR/reversal governance, **Dual E-Sign Stage 2 (Non-Sterile Lots Only, `!= Stage 1`)**. **Blocked (`403`) from Sterile/RABS Final Release.** |
| 7 | `QP_APPROVER` | Qualified Person (QP) | Qualified Person Office (Annex 16) | `qp@heliosbio.com` | `QpRelease!2026` | Dr. Henrik Lindqvist — Qualified Person (EU GMP Annex 16) | **Dual E-Sign Stage 2 Final Release & SAP QM Usage Decision (`A1`/`321`, `R1`/`344`, `Q1`/`349`) for ALL lots (mandatory for Sterile/RABS)**, Force-Completion of optional MICs, UD reversal (unconsumed stock), CoA reprint, RABS Clearance, APS & OOS approvals. **Blocked (`403`) from bench/shop-floor execution (`SoD-07`).** |
| 8 | `VIEWER` | Compliance Auditor (Read-Only) | Regulatory Affairs | `auditor@heliosbio.com` | `Audit!2026` | Claire Bennett — External Compliance Auditor | Read-only access across all LIMS, SAP QM, RABS, EM, APS, Stability, QMS, CoA, E-Signature, and Audit Trail endpoints (`GET` + hash-chain verify). **HTTP `403` on all mutating endpoints.** |

### Non-Negotiable Server-Side Segregation of Duties (SoD) Rules
- **`SoD-01`:** QC Verifier (`QC_REVIEWER`/`QA_MANAGER`) `!==` Test Result Author (`analyst_id`).
- **`SoD-02`:** RABS Line Clearance Approver (`QA_MANAGER`/`QP_APPROVER`) `!==` RABS Run Creator (`created_by_id`).
- **`SoD-03`:** Dual E-Sign Stage 2 Approver (`QA_MANAGER`/`QP_APPROVER`) `!==` Stage 1 QC Technical Reviewer (`qc_reviewed_by_id`).
- **`SoD-04`:** Neither Stage 1 Reviewer nor Stage 2 Approver may be the `analyst_id` on any test of the lot being released.
- **`SoD-05`:** `PRODUCTION_OPERATOR` excluded from QC testing, verification, SAP DMR override, OOS, Stability, and batch release.
- **`SoD-06`:** `ADMIN` excluded from Stage 1/2 batch release, OOS/Retest/Resample authorizations, RABS Line Clearance, APS approval, and SAP shelf-life/DMR approvals; cannot self-deactivate or alter/delete `audit_logs`/`e_signatures`.
- **`SoD-07`:** `QP_APPROVER` excluded from entering raw QC results, operating RABS runs, and performing active bench aliquoting/compositing.
- **`SoD-08`:** `MICROBIOLOGIST` excluded from approving APS qualifications and closing EM/APS Deviations.

---

## User Story Backlog

| Story ID | Title | Folder Path | Key Scope / SAP / RABS / GxP Coverage | Test Cases | Status |
| :--- | :--- | :--- | :--- | :---: | :--- |
| `US-001` | SAP PP/QM Inspection Lot Auto-Ingestion, Partial GR & Reversal Handling | `docs/stories/US-001-sap-pp-qm-inspection-lot-sync/` | SAP Origins (`01`/`03`/`04`/`08`/`09`/`89`), `QALITY02` idempotency, Partial GR (`101`), Reversals (`102`/`122`), Split Batch derivation, DMR/skip-lot sterile hard-stop, Partial vs Full result sync | 8 | `IN PROGRESS` |
| `US-002` | RABS Pre-Batch Line Clearance, Sanitization/VHP Cycle, Door Interlock & Aseptic Intervention Logging | `docs/stories/US-002-rabs-line-clearance-interlock-interventions/` | EU GMP Annex 1 Open/Closed RABS, VHP clean hold expiry, airflow `0.36–0.54 m/s`, ΔP `≥15 Pa`, HEPA integrity, independent QA/QP e-sign clearance, door breach auto-halt/lockout, corrective intervention APS cap | 7 | `IN PROGRESS` |
| `US-003` | RABS Glove & Sleeve Integrity Testing (Pressure Decay / Leak Test) & Lot Impact Assessment | `docs/stories/US-003-rabs-glove-integrity-testing/` | Per-port glove lifecycle (`cycles_used/max_cycles`, expiry), calibrated pressure-decay leak tester hard-stop, visual tear override, Post-Use leak failure auto-lock + Critical Deviation + sample quarantine | 7 | `IN PROGRESS` |
| `US-004` | RABS Grade A/B Continuous Environmental Monitoring (Viable, Non-Viable Particles & Excursion Escalation) | `docs/stories/US-004-rabs-grade-a-environmental-monitoring/` | Annex 1 Grade A zero-recovery (`≥1 CFU` = Critical Action), 0.5/5.0 µm non-viable limits, calibrated sampler & unexpired GPT media hard-stops, mandatory microbial species ID closure gate, 3-Alert OOT trend | 7 | `IN PROGRESS` |
| `US-005` | Physical Sample Aliquoting, Compositing/Pooling & Barcode Chain-of-Custody Controls | `docs/stories/US-005-physical-sample-aliquoting-compositing-coc/` | Parent-to-child mass-balance aliquoting, same-batch multi-container compositing/pooling, cross-batch hard-stop, tamper-evident seal breach auto-quarantine + Major Deviation, QA/QP quarantined aliquot override | 6 | `IN PROGRESS` |
| `US-006` | QC MIC Result Execution with Calculated MICs & Instrument/Reagent Hard-Stops | `docs/stories/US-006-mic-result-entry-hard-stops/` | Overdue calibration/PM & maintenance instrument lockouts, expired/quarantined reagent lockouts + ledger deduction, qualitative SAP catalog codes, safe calculated/dependent MICs, 4-eyes peer verification (`SoD-01`) | 6 | `IN PROGRESS` |
| `US-007` | OOS/OOT Phase I Laboratory Investigation, Phase II Manufacturing Escalation & Anti-"Testing Into Compliance" Retest/Resample Caps | `docs/stories/US-007-oos-phase-i-ii-retest-resampling-caps/` | Auto-OOS + quarantine on Fail, immutable original OOS result, QA/QP e-signed Phase I invalidation vs Phase II escalation, hard retest cap (`≤2`), Phase II-only resample cap (`≤1`) | 6 | `IN PROGRESS` |
| `US-008` | RABS Aseptic Process Simulation (Media Fill / APS) & Smoke Study Qualification | `docs/stories/US-008-rabs-aseptic-media-fill-aps/` | Smoke study linkage, GPT TSB media hard-stop, Annex 1 dual-stage 14-day incubation (`20–25°C` + `30–35°C`), 100% inspection reconciliation, zero-contaminated-unit target (`≥1` locks RABS + Critical Deviation + CAPA), 180-day clearance gate | 6 | `IN PROGRESS` |
| `US-009` | ICH Q1A(R2) Stability Pull Windows, Chamber Qualification Gates, OOT Slope Auto-Escalation & SAP Shelf-Life Linkage | `docs/stories/US-009-stability-pull-windows-shelf-life-oot/` | ICH Q1A(R2) pull windows (`±3d` / `±7d`), chamber IQ/OQ/PQ & calibration hard-stop, QA/QP e-signed out-of-window deviation gate, ICH Q1E OLS slope & `T0`-drop OOT auto-escalation, SAP `BAPI_BATCH_CHANGE` shelf-life extension/truncation | 8 | `IN PROGRESS` |
| `US-010` | Master GxP RBAC & Segregation of Duties Engine, Dual E-Sign QA/QP Usage Decision, Quality/RABS Hold Gates & Controlled CoA Reprinting | `docs/stories/US-010-gxp-rbac-dual-esign-qa-usage-decision/` | 8-role RBAC & 8 SoD rules, Dual E-Sign (Stage 1 `QC_REVIEWER` + Stage 2 `QA_MANAGER`/`QP_APPROVER`; `QP_APPROVER` mandatory for sterile; `ADMIN` blocked), mandatory vs optional MIC force-completion, SAP UD (`A1/321`, `R1/344`, `Q1/349`), UD reversal stock-consumed (`261`/`601`) hard-stop, 9-gate active hold checks, watermarked CoA reprinting | 8 | `IN PROGRESS` |

---

## Recommended Implementation Sequence for `programmer`
1. **Foundation First (`US-010` RBAC/Auth/Schema Core):** Upgrade `users.role` migration, `server/auth.ts` 8-role `UserRole` union + SoD helpers, and `server/seed.ts` 8 demo accounts before building story routes.
2. **Core SAP & Sample/QC Pipeline:** `US-001` → `US-005` → `US-006` → `US-007`.
3. **Sterile RABS Annex 1 Suite:** `US-002` → `US-003` → `US-004` → `US-008`.
4. **Stability & Final Disposition / CoA Controls:** `US-009` → `US-010` (Dual E-Sign Usage Decision, 9-Gate Release Readiness, Change Controls, UD Reversal & Controlled CoA Reprinting).
5. **Status Protocol:** Update each row in this table from `READY FOR DEV` → `IN PROGRESS` → `IMPLEMENTED (TESTS PASSING)` as each story's automated test suite passes.
