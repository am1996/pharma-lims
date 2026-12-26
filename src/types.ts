export type UserRole =
  | 'ADMIN'
  | 'PRODUCTION_OPERATOR'
  | 'ANALYST'
  | 'MICROBIOLOGIST'
  | 'QC_REVIEWER'
  | 'QA_MANAGER'
  | 'QP_APPROVER'
  | 'VIEWER'

export interface RoleMetadata {
  role: UserRole
  displayName: string
  department: string
  sodSummary: string
}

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
  remaining_quantity?: number | null
  unit: string
  supplier_or_line: string
  storage_condition: string
  storage_location: string
  priority: 'Routine' | 'Urgent' | 'Critical'
  status: 'Registered' | 'Received' | 'In Testing' | 'Pending QA' | 'Released' | 'Rejected' | 'Quarantined'
  sample_role?: 'Primary' | 'Aliquot' | 'Composite' | 'Retain'
  parent_sample_id?: number | null
  seal_number?: string | null
  is_sterile?: number
  qc_review_status?: 'Pending' | 'Reviewed' | 'Rejected'
  qc_reviewed_by_id?: number | null
  qc_reviewed_by_name?: string | null
  qc_reviewed_at?: string | null
  received_at: string
  due_date: string
  coa_number: string | null
  coa_released_at: string | null
  coa_status?: 'Active' | 'Revoked' | null
  coa_print_count?: number
  notes: string | null
  created_by: string
  updated_at: string
  test_total?: number
  test_verified?: number
  test_failed?: number
  aliquot_count?: number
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
  seal_number?: string | null
  seal_intact?: number
  observed_temp_c?: number | null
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
  status: 'Assigned' | 'In Progress' | 'Submitted' | 'Verified' | 'Force-Completed'
  instrument_id: number | null
  instrument_code: string | null
  analyst_id?: number | null
  analyst_name: string | null
  tested_at: string | null
  verified_by: string | null
  verified_at: string | null
  notes: string | null
  sap_mic_code?: string | null
  catalog_codes_json?: string | null
  formula_expr?: string | null
  depends_on_mics_json?: string | null
  reagent_id?: number | null
  reagent_code?: string | null
  reagent_qty_used?: number | null
  is_mandatory?: number
  is_invalidated?: number
  invalidation_reason?: string | null
  retest_of_test_id?: number | null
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
  related_batch_number?: string | null
  root_cause_category: string | null
  root_cause: string | null
  corrective_action: string | null
  preventive_action: string | null
  owner_name: string
  status: 'Open' | 'Phase I Lab Review' | 'Phase II Investigation' | 'Pending QA Closure' | 'Closed'
  target_close_date: string
  opened_at: string
  closed_at: string | null
  phase1_lab_error_found?: number | null
  phase1_assignable_cause?: string | null
  phase1_completed_at?: string | null
  phase1_approved_by?: string | null
  phase2_triggered_at?: string | null
  max_retests_allowed?: number
  retests_authorized_count?: number
  max_resamples_allowed?: number
  resamples_authorized_count?: number
  oos_final_disposition?: string | null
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
  window_days?: number
  window_start_date?: string | null
  window_end_date?: string | null
  is_out_of_window?: number
  out_of_window_days?: number
  deviation_id?: number | null
  oot_flagged?: number
  computed_slope_pct_per_month?: number | null
  projected_end_assay?: number | null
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
  study_type?: string
  chamber_qualified?: boolean
  trend?: { slope: number | null; intercept: number | null; projectedEnd: number | null }
  pulls: StabilityPull[]
}

export interface SapInspectionLot {
  id: number
  inspection_lot_number: string
  origin: '01' | '03' | '04' | '08' | '09' | '89'
  sap_plant: string
  material_code: string
  product_name: string
  batch_number: string
  parent_batch_number: string | null
  process_order: string | null
  purchase_order: string | null
  movement_type: string
  lot_quantity: number
  accumulated_gr_quantity: number
  unit: string
  accumulation_mode: 'SINGLE_LOT' | 'SPLIT_LOT'
  dmr_stage: 'NORMAL' | 'TIGHTENED' | 'REDUCED' | 'SKIP'
  sampling_procedure: string
  mfg_date: string
  shelf_life_expiry_date: string
  reinspection_date: string | null
  sap_status: 'CRTD' | 'REL' | 'INSP' | 'UD_POSTED' | 'CANCELLED' | 'REVERSED'
  idoc_number: string
  sample_id: number | null
  sample_code?: string | null
  sample_status?: string | null
  qc_review_status?: string | null
  coa_number?: string | null
  is_sterile: number
  ud_code: 'A1' | 'R1' | 'Q1' | null
  ud_stock_posting: '321' | '344' | '349' | null
  ud_decided_by_name?: string | null
  ud_decided_at?: string | null
  stock_consumed_quantity: number
  test_total?: number
  test_verified?: number
  outbound_count?: number
  created_at: string
}

export interface SapOutboundMessage {
  id: number
  lot_id: number
  inspection_lot_number?: string
  batch_number?: string
  product_name?: string
  message_type: 'PARTIAL_RESULT' | 'FULL_RESULT' | 'USAGE_DECISION' | 'BATCH_SHELF_LIFE_UPDATE'
  idoc_type: string
  payload_json: string
  status: 'PENDING' | 'SENT' | 'ACK' | 'FAILED'
  created_at: string
}

export interface RabsUnit {
  id: number
  unit_code: string
  name: string
  rabs_type: 'Open RABS' | 'Closed RABS'
  iso_grade: string
  background_grade: string
  glove_port_count: number
  airflow_min_ms: number
  airflow_max_ms: number
  min_dp_pa: number
  last_hepa_integrity_date: string
  next_hepa_integrity_due: string
  status: 'Qualified' | 'Sanitization Required' | 'Locked - Deviation' | 'Out of Service'
  active_gloves_count?: number
  failed_gloves_count?: number
  aps_valid_until?: string | null
  aps_valid?: boolean
  hepa_overdue?: boolean
}

export interface RabsBatchRun {
  id: number
  run_code: string
  rabs_unit_id: number
  unit_code?: string
  unit_name?: string
  product_name: string
  batch_number: string
  process_order: string
  sanitization_method: string
  sanitization_cycle_ref: string
  sanitization_completed_at: string
  sanitization_expiry_at: string
  airflow_velocity_ms: number
  differential_pressure_pa: number
  door_interlock_verified: number
  line_clearance_status: 'Pending QA' | 'Cleared' | 'In Filling' | 'Halted - Breach' | 'Completed' | 'Aborted'
  cleared_by_name: string | null
  cleared_at: string | null
  created_by_id: number
  created_by: string
  intervention_count?: number
  corrective_count?: number
}

export interface RabsIntervention {
  id: number
  run_id: number
  intervention_type: 'Inherent' | 'Corrective' | 'Door Opening - Authorized' | 'Door Breach - Unauthorized'
  glove_port_code: string | null
  description: string
  operator_name: string
  duration_seconds: number
  units_cleared_count: number
  door_opened: number
  linked_deviation_id: number | null
  timestamp: string
}

export interface RabsGlove {
  id: number
  rabs_unit_id: number
  port_code: string
  glove_serial: string
  material: string
  lot_number: string
  installed_at: string
  expiry_date: string
  max_cycles: number
  cycles_used: number
  status: 'Active' | 'Failed - Quarantined' | 'Retired' | 'Replacement Required'
  last_test_result: 'Pass' | 'Fail' | null
  last_tested_at: string | null
  last_test_phase?: string | null
  last_decay_pa?: number | null
}

export interface RabsGloveLeakTest {
  id: number
  glove_id: number
  run_id: number | null
  test_phase: 'Pre-Use' | 'Post-Use' | 'Periodic' | 'Post-Replacement'
  tester_equipment_id: number
  tester_code?: string
  test_pressure_pa: number
  pressure_decay_pa: number
  max_allowed_decay_pa: number
  visual_inspection: string
  overall_result: 'Pass' | 'Fail'
  tested_by_name: string
  tested_at: string
}

export interface EmLocation {
  id: number
  location_code: string
  rabs_unit_id: number | null
  rabs_unit_code?: string | null
  room_or_zone: string
  cleanroom_grade: 'Grade A' | 'Grade B' | 'Grade C' | 'Grade D'
  monitoring_type: 'Active Air' | 'Settle Plate' | 'Contact Plate' | 'Glove Print' | 'Non-Viable 0.5um' | 'Non-Viable 5.0um'
  alert_limit: number
  action_limit: number
  unit: string
  reading_count?: number
  latest_status?: string | null
}

export interface EmReading {
  id: number
  reading_code: string
  location_id: number
  location_code?: string
  room_or_zone?: string
  cleanroom_grade?: string
  monitoring_type?: string
  rabs_run_id: number | null
  batch_number: string | null
  measured_value: number
  unit: string
  excursion_status: 'Within Limits' | 'Alert' | 'Action'
  instrument_code?: string | null
  media_code?: string | null
  species_identification: string | null
  recorded_by_name: string
  recorded_at: string
  linked_deviation_id: number | null
  linked_deviation_code?: string | null
  linked_deviation_status?: string | null
}

export interface RabsApsRun {
  id: number
  aps_code: string
  rabs_unit_id: number
  unit_code?: string
  protocol_ref: string
  smoke_study_ref: string
  container_format: string
  media_code?: string
  media_lot?: string
  gpt_passed: number
  units_filled: number
  units_incubated: number
  inherent_interventions_simulated: number
  corrective_interventions_simulated: number
  stage1_temp_c: number
  stage1_days: number
  stage2_temp_c: number
  stage2_days: number
  units_inspected: number
  positive_units_found: number
  result: 'In Incubation' | 'Pass' | 'Fail'
  valid_until: string | null
  executed_at: string
  approved_by: string | null
  approved_at: string | null
}

export interface ChangeControl {
  id: number
  cc_code: string
  title: string
  description: string
  product_name: string | null
  batch_number: string | null
  rabs_unit_id: number | null
  blocks_release: number
  status: 'Open' | 'In Review' | 'Approved' | 'Closed'
  owner_name: string
  created_at: string
  closed_at: string | null
}

export interface CoaPrintLog {
  id: number
  sample_id: number
  coa_number: string
  copy_number: number
  watermark_label: string
  printed_by_name: string
  printed_by_role: string
  reason: string
  printed_at: string
  document_hash: string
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
  sap_mic_code?: string | null
  formula_expr?: string | null
  is_mandatory?: number
}

export interface DispositionGate {
  key: string
  gate_number?: number
  label: string
  pass: boolean
  code?: string
  detail: string
  blocking_records?: string[]
}

export interface ReleaseReadiness {
  eligible: boolean
  ready: boolean
  is_sterile?: boolean
  gates: DispositionGate[]
  blocking_codes?: string[]
}

export type DispositionCheck = ReleaseReadiness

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
    sapLotsActive?: number
    sapLotsOpen?: number
    rabsLocked?: number
    emExcursions?: number
    openChangeControls?: number
    apsAlerts?: number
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
