# PharmaLIMS — Pharmaceutical Lab Management System

A full-stack TypeScript **Laboratory Information Management System (LIMS)** tailored for pharmaceutical Quality Control (QC), Quality Assurance (QA), and Stability laboratories.

## Modules Included

1. **Laboratory Overview** — Real-time KPIs, priority sample queue, batch disposition distribution, calibration/reagent alerts, upcoming stability pulls, and live audit stream.
2. **Samples & Chain of Custody** — Sample registration with auto-assigned pharmacopeial specifications, full location/seal custody timeline, inline QC testing, quarantine workflow, **21 CFR Part 11 CoA release with password re-authentication**, and printable Certificate of Analysis (CoA).
3. **QC Testing & Specifications** — Analyst test worklist, automatic numeric/text Pass/Fail evaluation, instrument linkage (blocking Out of Service equipment), QA peer verification, and master specifications register.
4. **Reagents & Reference Standards** — Chemical inventory with CAS numbers, lot numbers, purity/potency, automatic status computation (`Available`, `Low Stock`, `Expiring Soon`, `Expired`, `Quarantined`), and immutable usage ledger.
5. **Equipment & Calibration** — Instrument register with automated due-calibration flagging (14-day window), IQ/OQ/PQ qualification logs, preventive maintenance, and repair records that auto-update due dates.
6. **OOS / OOT, Deviations & CAPA** — Investigation lifecycle tracking with root-cause assessment, corrective/preventive actions, linked sample quarantine, and QA closure via electronic signature.
7. **Stability Studies** — ICH Q1A(R2) long-term, intermediate, and accelerated studies, auto-generated pull timepoint matrices (`T0`–`T36M`), one-click pull execution (auto-registering a linked `Stability` sample), and live SVG assay potency trend charts.
8. **Compliance, Audit Trail & RBAC** — Append-only **SHA-256 hash-chained audit trail**, live chain integrity verifier, electronic signature register, and Admin RBAC user management.

## Tech Stack

- **Frontend:** React 19, TypeScript, Vite 8, Vanilla CSS design system (`Inter` + `IBM Plex Mono`), Lucide icons
- **Backend:** Express, TypeScript (`tsx`), Zod validation, `bcryptjs`, `jsonwebtoken`
- **Database:** SQLite via Node.js built-in `node:sqlite` (`DatabaseSync`, WAL mode, foreign keys)

## Quick Start

```bash
cd pharma-lims
npm install
npm run seed      # Optional: auto-seeds on first server startup
npm run dev       # Runs Express API (:3001) and Vite client (:5173)
```

For production build & single-port serve:

```bash
npm run build
npm start         # Serves API + built UI on http://localhost:3001
```

## Demo Accounts

| Role | Email | Password |
| :--- | :--- | :--- |
| `ADMIN` (Lab Director) | `admin@heliosbio.com` | `Admin!2026` |
| `QA_MANAGER` (QA Release Manager) | `qa@heliosbio.com` | `QaPass!2026` |
| `ANALYST` (Senior QC Analyst) | `analyst@heliosbio.com` | `Analyst!2026` |
| `VIEWER` (Compliance Auditor) | `auditor@heliosbio.com` | `Audit!2026` |

> **Try this workflow:** Sign in as `QA_MANAGER`, open **Samples & CoA**, select **`SMP-2026-0140`** (*Pending QA*), and click **Sign & Release CoA** to experience password re-authentication, e-signature hashing, and the printable Certificate of Analysis.
