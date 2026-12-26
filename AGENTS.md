# Pharma LIMS & SAP PP/QM Delivery Pipeline

## Handoff Directory Contract
- All User Stories live in `docs/stories/US-XXX-<short-slug>/story.md`.
- All Test Cases live in `docs/stories/US-XXX-<short-slug>/test-cases.md`.
- Master status tracking lives in `docs/stories/BACKLOG.md` using statuses:
  - `READY FOR DEV` (written by PH)
  - `IN PROGRESS` (claimed by Programmer)
  - `IMPLEMENTED (TESTS PASSING)` (verified by Programmer)

## Non-Negotiable GxP Standards
- Every state change on samples, results, inspection lots, batches, recipes, or usage decisions must write an immutable 21 CFR Part 11 / EU Annex 11 audit trail entry (`who`, `what`, `old_value`, `new_value`, `timestamp_utc`, `reason_for_change`).
- Never bypass RBAC segregation of duties (Production Operator vs. QC Analyst vs. QC Reviewer vs. QA/QP Approver).
