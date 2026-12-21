import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DATA_DIR = resolve(__dirname, 'data')
mkdirSync(DATA_DIR, { recursive: true })

export const DB_PATH = process.env.PHARMA_LIMS_DB || resolve(DATA_DIR, 'pharmalims.sqlite')

export const db = new DatabaseSync(DB_PATH)

// Enable WAL mode & foreign keys for reliability and referential integrity
db.exec('PRAGMA journal_mode = WAL;')
db.exec('PRAGMA foreign_keys = ON;')

export function initSchema(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT UNIQUE NOT NULL,
      full_name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('ADMIN', 'QA_MANAGER', 'ANALYST', 'VIEWER')),
      department TEXT NOT NULL,
      title TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT NOT NULL,
      user_id INTEGER,
      user_name TEXT NOT NULL,
      user_role TEXT NOT NULL,
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      summary TEXT NOT NULL,
      before_json TEXT,
      after_json TEXT,
      reason TEXT,
      prev_hash TEXT NOT NULL,
      entry_hash TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS e_signatures (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      signer_id INTEGER NOT NULL,
      signer_name TEXT NOT NULL,
      signer_email TEXT NOT NULL,
      signer_role TEXT NOT NULL,
      meaning TEXT NOT NULL,
      reason TEXT,
      signed_at TEXT NOT NULL,
      signature_hash TEXT NOT NULL,
      FOREIGN KEY (signer_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS samples (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sample_code TEXT UNIQUE NOT NULL,
      product_name TEXT NOT NULL,
      batch_number TEXT NOT NULL,
      sample_type TEXT NOT NULL CHECK (sample_type IN ('Raw Material', 'In-Process', 'Finished Product', 'Stability', 'Water System')),
      lot_size TEXT,
      quantity_received REAL NOT NULL,
      unit TEXT NOT NULL,
      supplier_or_line TEXT NOT NULL,
      storage_condition TEXT NOT NULL,
      storage_location TEXT NOT NULL,
      priority TEXT NOT NULL DEFAULT 'Routine' CHECK (priority IN ('Routine', 'Urgent', 'Critical')),
      status TEXT NOT NULL DEFAULT 'Registered' CHECK (status IN ('Registered', 'Received', 'In Testing', 'Pending QA', 'Released', 'Rejected', 'Quarantined')),
      received_at TEXT NOT NULL,
      due_date TEXT NOT NULL,
      coa_number TEXT UNIQUE,
      coa_released_at TEXT,
      notes TEXT,
      created_by TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS custody_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sample_id INTEGER NOT NULL,
      event_type TEXT NOT NULL CHECK (event_type IN ('Registered', 'Received', 'Transferred', 'Checked Out', 'Returned', 'Storage Change', 'Status Change', 'Disposed')),
      from_location TEXT,
      to_location TEXT,
      handled_by_id INTEGER,
      handled_by_name TEXT NOT NULL,
      condition_notes TEXT,
      timestamp TEXT NOT NULL,
      FOREIGN KEY (sample_id) REFERENCES samples(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS test_specifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      product_name TEXT NOT NULL,
      test_name TEXT NOT NULL,
      method_code TEXT NOT NULL,
      category TEXT NOT NULL CHECK (category IN ('Assay', 'Impurities', 'Physical', 'Dissolution', 'Microbiology', 'Identity')),
      parameter_type TEXT NOT NULL CHECK (parameter_type IN ('Numeric', 'Text')),
      min_limit REAL,
      max_limit REAL,
      unit TEXT,
      expected_text TEXT,
      active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS equipment (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_code TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      manufacturer TEXT NOT NULL,
      model TEXT NOT NULL,
      serial_number TEXT NOT NULL,
      location TEXT NOT NULL,
      category TEXT NOT NULL CHECK (category IN ('Chromatography', 'Spectroscopy', 'Balance', 'Dissolution', 'Stability Chamber', 'pH / Conductivity', 'Microbiology')),
      status TEXT NOT NULL DEFAULT 'Operational' CHECK (status IN ('Operational', 'Due Calibration', 'Out of Service', 'In Maintenance')),
      last_calibrated_at TEXT NOT NULL,
      next_calibration_due TEXT NOT NULL,
      last_pm_at TEXT NOT NULL,
      next_pm_due TEXT NOT NULL,
      calibration_interval_days INTEGER NOT NULL DEFAULT 180,
      responsible_owner TEXT NOT NULL,
      notes TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS equipment_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      equipment_id INTEGER NOT NULL,
      log_type TEXT NOT NULL CHECK (log_type IN ('Calibration', 'Preventive Maintenance', 'Repair', 'Qualification (IQ/OQ/PQ)', 'Usage Check')),
      performed_at TEXT NOT NULL,
      performed_by TEXT NOT NULL,
      result TEXT NOT NULL CHECK (result IN ('Pass', 'Pass with Adjustment', 'Fail', 'Completed')),
      certificate_ref TEXT,
      next_due_date TEXT,
      notes TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (equipment_id) REFERENCES equipment(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS sample_tests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sample_id INTEGER NOT NULL,
      spec_id INTEGER,
      test_name TEXT NOT NULL,
      method_code TEXT NOT NULL,
      category TEXT NOT NULL,
      parameter_type TEXT NOT NULL CHECK (parameter_type IN ('Numeric', 'Text')),
      min_limit REAL,
      max_limit REAL,
      unit TEXT,
      expected_text TEXT,
      result_numeric REAL,
      result_text TEXT,
      pass_fail TEXT NOT NULL DEFAULT 'Pending' CHECK (pass_fail IN ('Pending', 'Pass', 'Fail', 'OOT')),
      status TEXT NOT NULL DEFAULT 'Assigned' CHECK (status IN ('Assigned', 'In Progress', 'Submitted', 'Verified')),
      instrument_id INTEGER,
      instrument_code TEXT,
      analyst_id INTEGER,
      analyst_name TEXT,
      tested_at TEXT,
      verified_by TEXT,
      verified_at TEXT,
      notes TEXT,
      FOREIGN KEY (sample_id) REFERENCES samples(id) ON DELETE CASCADE,
      FOREIGN KEY (spec_id) REFERENCES test_specifications(id),
      FOREIGN KEY (instrument_id) REFERENCES equipment(id)
    );

    CREATE TABLE IF NOT EXISTS reagents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_code TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      category TEXT NOT NULL CHECK (category IN ('Reference Standard', 'HPLC Solvent', 'Chemical Reagent', 'Buffer / Solution', 'Micro Media')),
      cas_number TEXT,
      lot_number TEXT NOT NULL,
      vendor TEXT NOT NULL,
      purity_potency TEXT,
      quantity REAL NOT NULL,
      min_threshold REAL NOT NULL,
      unit TEXT NOT NULL,
      storage_condition TEXT NOT NULL,
      location TEXT NOT NULL,
      opened_date TEXT,
      expiry_date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Available' CHECK (status IN ('Available', 'Low Stock', 'Expiring Soon', 'Expired', 'Quarantined')),
      notes TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS reagent_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reagent_id INTEGER NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('Received', 'Consumed', 'Adjusted', 'Quarantined', 'Expired')),
      delta REAL NOT NULL,
      balance_after REAL NOT NULL,
      reference_code TEXT,
      notes TEXT,
      user_id INTEGER,
      user_name TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      FOREIGN KEY (reagent_id) REFERENCES reagents(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS investigations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      record_code TEXT UNIQUE NOT NULL,
      record_type TEXT NOT NULL CHECK (record_type IN ('OOS', 'OOT', 'Deviation', 'CAPA')),
      severity TEXT NOT NULL CHECK (severity IN ('Critical', 'Major', 'Minor')),
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      related_sample_id INTEGER,
      related_sample_code TEXT,
      related_test_id INTEGER,
      root_cause_category TEXT,
      root_cause TEXT,
      corrective_action TEXT,
      preventive_action TEXT,
      owner_id INTEGER,
      owner_name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Open' CHECK (status IN ('Open', 'Phase I Lab Review', 'Phase II Investigation', 'Pending QA Closure', 'Closed')),
      target_close_date TEXT NOT NULL,
      opened_at TEXT NOT NULL,
      closed_at TEXT,
      parent_id INTEGER,
      FOREIGN KEY (related_sample_id) REFERENCES samples(id),
      FOREIGN KEY (parent_id) REFERENCES investigations(id)
    );

    CREATE TABLE IF NOT EXISTS stability_studies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      study_code TEXT UNIQUE NOT NULL,
      product_name TEXT NOT NULL,
      batch_number TEXT NOT NULL,
      protocol_ref TEXT NOT NULL,
      condition TEXT NOT NULL,
      chamber_code TEXT NOT NULL,
      packaging TEXT NOT NULL,
      start_date TEXT NOT NULL,
      duration_months INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active', 'Completed', 'On Hold')),
      lead_analyst TEXT NOT NULL,
      notes TEXT
    );

    CREATE TABLE IF NOT EXISTS stability_pulls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      study_id INTEGER NOT NULL,
      timepoint_label TEXT NOT NULL,
      timepoint_months INTEGER NOT NULL,
      scheduled_date TEXT NOT NULL,
      pulled_date TEXT,
      pulled_by TEXT,
      sample_id INTEGER,
      sample_code TEXT,
      status TEXT NOT NULL DEFAULT 'Scheduled' CHECK (status IN ('Scheduled', 'Due Soon', 'Overdue', 'Pulled', 'In Testing', 'Completed')),
      assay_result REAL,
      notes TEXT,
      FOREIGN KEY (study_id) REFERENCES stability_studies(id) ON DELETE CASCADE,
      FOREIGN KEY (sample_id) REFERENCES samples(id)
    );

    CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_logs(timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_samples_status ON samples(status);
    CREATE INDEX IF NOT EXISTS idx_tests_sample ON sample_tests(sample_id);
    CREATE INDEX IF NOT EXISTS idx_custody_sample ON custody_events(sample_id);
    CREATE INDEX IF NOT EXISTS idx_pulls_study ON stability_pulls(study_id);
  `)
}

export function runInTransaction<T>(fn: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

export function computeReagentStatus(
  quantity: number,
  minThreshold: number,
  expiryDate: string,
  currentStatus?: string
): 'Available' | 'Low Stock' | 'Expiring Soon' | 'Expired' | 'Quarantined' {
  if (currentStatus === 'Quarantined') return 'Quarantined'
  const now = new Date()
  const exp = new Date(expiryDate)
  const diffDays = (exp.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)
  if (diffDays < 0) return 'Expired'
  if (quantity <= minThreshold) return 'Low Stock'
  if (diffDays <= 45) return 'Expiring Soon'
  return 'Available'
}

export function computeEquipmentStatus(
  nextCalibrationDue: string,
  currentStatus: string
): 'Operational' | 'Due Calibration' | 'Out of Service' | 'In Maintenance' {
  if (currentStatus === 'Out of Service' || currentStatus === 'In Maintenance') {
    return currentStatus
  }
  const now = new Date()
  const due = new Date(nextCalibrationDue)
  const diffDays = (due.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)
  if (diffDays <= 14) return 'Due Calibration'
  return 'Operational'
}
