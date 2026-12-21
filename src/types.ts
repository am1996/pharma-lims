export type UserRole = 'ADMIN' | 'QA_MANAGER' | 'ANALYST' | 'VIEWER'

export interface User {
  id: number
  email: string
  full_name: string
  role: UserRole
  department: string
  title: string
  active?: number
  created_at?: string
}

export interface Sample {
  id: number
  sample_code: string
  product_name: string
  batch_number: string
  sample_type: 'Raw Material' | 'In-Process' | 'Finished Product' | 'Stability' | 'Water System'
  lot_size: string
  quantity_received: number
  unit: string
  supplier_or_line: string
  storage_condition: string
  storage_location: string
  priority: 'Routine' | 'Urgent' | 'Critical'
  status: 'Registered' | 'Received' | 'In Testing' | 'Pending QA' | 'Released' | 'Rejected' | 'Quarantined'
  received_at: string
  due_date: string
  coa_number: string | null
  coa_released_at: string | null
  notes: string | null
  created_by: string
  updated_at: string
  test_total?: number
  test_verified?: number
  test_failed?: number
}

export interface CustodyEvent {
  id: number
  sample_id: number
  event_type: string
  from_location: string | null
  to_location: string | null
  handled_by_name: string
  condition_notes: string | null
  timestamp: string
}

export interface SampleTest {
  id: number
  sample_id: number
  spec_id: number | null
  test_name: string
  method_code: string
  category: string
  parameter_type: 'Numeric' | 'Text'
  min_limit: number | null
  max_limit: number | null
  unit: string | null
  expected_text: string | null
  result_numeric: number | null
  result_text: string | null
  pass_fail: 'Pending' | 'Pass' | 'Fail' | 'OOT'
  status: 'Assigned' | 'In Progress' | 'Submitted' | 'Verified'
  instrument_id: number | null
  instrument_code: string | null
  analyst_name: string | null
  tested_at: string | null
  verified_by: string | null
  verified_at: string | null
  notes: string | null
  sample_code?: string
  product_name?: string
  batch_number?: string
  sample_status?: string
  priority?: string
}

export interface Reagent {
  id: number
  item_code: string
  name: string
  category: 'Reference Standard' | 'HPLC Solvent' | 'Chemical Reagent' | 'Buffer / Solution' | 'Micro Media'
  cas_number: string
  lot_number: string
  vendor: string
  purity_potency: string
  quantity: number
  min_threshold: number
  unit: string
  storage_condition: string
  location: string
  opened_date: string
  expiry_date: string
  status: 'Available' | 'Low Stock' | 'Expiring Soon' | 'Expired' | 'Quarantined'
  notes: string | null
  updated_at: string
}

export interface ReagentLog {
  id: number
  reagent_id: number
  action: string
  delta: number
  balance_after: number
  reference_code: string | null
  notes: string | null
  user_name: string
  timestamp: string
}

export interface Equipment {
  id: number
  asset_code: string
  name: string
  manufacturer: string
  model: string
  serial_number: string
  location: string
  category: string
  status: 'Operational' | 'Due Calibration' | 'Out of Service' | 'In Maintenance'
  last_calibrated_at: string
  next_calibration_due: string
  last_pm_at: string
  next_pm_due: string
  calibration_interval_days: number
  responsible_owner: string
  notes: string | null
}

export interface EquipmentLog {
  id: number
  equipment_id: number
  log_type: string
  performed_at: string
  performed_by: string
  result: string
  certificate_ref: string | null
  next_due_date: string | null
  notes: string | null
}

export interface Investigation {
  id: number
  record_code: string
  record_type: 'OOS' | 'OOT' | 'Deviation' | 'CAPA'
  severity: 'Critical' | 'Major' | 'Minor'
  title: string
  description: string
  related_sample_id: number | null
  related_sample_code: string | null
  related_test_id: number | null
  root_cause_category: string | null
  root_cause: string | null
  corrective_action: string | null
  preventive_action: string | null
  owner_name: string
  status: 'Open' | 'Phase I Lab Review' | 'Phase II Investigation' | 'Pending QA Closure' | 'Closed'
  target_close_date: string
  opened_at: string
  closed_at: string | null
}

export interface StabilityPull {
  id: number
  study_id: number
  timepoint_label: string
  timepoint_months: number
  scheduled_date: string
  pulled_date: string | null
  pulled_by: string | null
  sample_id: number | null
  sample_code: string | null
  status: 'Scheduled' | 'Due Soon' | 'Overdue' | 'Pulled' | 'In Testing' | 'Completed'
  assay_result: number | null
  notes: string | null
}

export interface StabilityStudy {
  id: number
  study_code: string
  product_name: string
  batch_number: string
  protocol_ref: string
  condition: string
  chamber_code: string
  packaging: string
  start_date: string
  duration_months: number
  status: string
  lead_analyst: string
  notes: string | null
  pulls: StabilityPull[]
}

export interface AuditLog {
  id: number
  timestamp: string
  user_name: string
  user_role: string
  action: string
  entity_type: string
  entity_id: string
  summary: string
  before_json: string | null
  after_json: string | null
  reason: string | null
  prev_hash: string
  entry_hash: string
}

export interface ESignature {
  id: number
  entity_type: string
  entity_id: string
  signer_name: string
  signer_email: string
  signer_role: string
  meaning: string
  reason: string | null
  signed_at: string
  signature_hash: string
}

export interface TestSpec {
  id: number
  product_name: string
  test_name: string
  method_code: string
  category: string
  parameter_type: 'Numeric' | 'Text'
  min_limit: number | null
  max_limit: number | null
  unit: string | null
  expected_text: string | null
}

export interface DashboardData {
  kpis: {
    totalSamples: number
    pendingQa: number
    quarantined: number
    released: number
    openTests: number
    failedTests: number
    openOos: number
    openInvestigations: number
    equipmentDue: number
    reagentAlerts: number
    auditIntegrity: boolean
    auditCount: number
  }
  sampleCounts: Array<{ status: string; count: number }>
  reagentAlerts: Array<{
    id: number; item_code: string; name: string; quantity: number;
    min_threshold: number; unit: string; expiry_date: string; status: string
  }>
  equipmentAlerts: Array<{
    id: number; asset_code: string; name: string; status: string;
    next_calibration_due: string; location: string
  }>
  upcomingPulls: Array<{
    id: number; timepoint_label: string; scheduled_date: string; status: string;
    study_code: string; product_name: string; batch_number: string; condition: string; chamber_code: string
  }>
  recentAudit: AuditLog[]
  prioritySamples: Array<{
    id: number; sample_code: string; product_name: string; batch_number: string;
    sample_type: string; priority: string; status: string; due_date: string;
    test_total: number; test_verified: number
  }>
}
