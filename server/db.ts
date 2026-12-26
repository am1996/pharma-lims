import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DATA_DIR = resolve(__dirname, 'data')

export const DB_PATH = process.env.PHARMA_LIMS_DB || resolve(DATA_DIR, 'pharmalims.sqlite')
if (DB_PATH !== ':memory:') {
  mkdirSync(dirname(DB_PATH), { recursive: true })
}

export const db = new DatabaseSync(DB_PATH)

// Enable WAL mode (for file DBs) & foreign keys for reliability and referential integrity
if (DB_PATH !== ':memory:') {
  db.exec('PRAGMA journal_mode = WAL;')
}
db.exec('PRAGMA foreign_keys = ON;')

function tableExists(tableName: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { name: string } | undefined
  return Boolean(row)
}

function getTableSql(tableName: string): string {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { sql: string } | undefined
  return row?.sql || ''
}

function getTableColumns(tableName: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>
  return new Set(rows.map((r) => r.name))
}

function addColumnIfMissing(tableName: string, columnName: string, columnDef: string): void {
  const cols = getTableColumns(tableName)
  if (!cols.has(columnName)) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDef};`)
  }
}

function migrateLegacyTables(): void {
  // 1. Upgrade users.role CHECK constraint to all 8 GxP roles if legacy 4-role schema detected
  if (tableExists('users') && !getTableSql('users').includes('QP_APPROVER')) {
    db.exec('PRAGMA foreign_keys = OFF;')
    db.exec('BEGIN IMMEDIATE;')
    try {
      db.exec(`
        CREATE TABLE users_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          email TEXT UNIQUE NOT NULL,
          full_name TEXT NOT NULL,
          role TEXT NOT NULL CHECK (role IN (
            'ADMIN', 'PRODUCTION_OPERATOR', 'ANALYST', 'MICROBIOLOGIST',
            'QC_REVIEWER', 'QA_MANAGER', 'QP_APPROVER', 'VIEWER'
          )),
          department TEXT NOT NULL,
          title TEXT NOT NULL,
          password_hash TEXT NOT NULL,
          active INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL
        );
        INSERT INTO users_new (id, email, full_name, role, department, title, password_hash, active, created_at)
        SELECT id, email, full_name, role, department, title, password_hash, active, created_at FROM users;
        DROP TABLE users;
        ALTER TABLE users_new RENAME TO users;
      `)
      db.exec('COMMIT;')
    } catch (err) {
      db.exec('ROLLBACK;')
      throw err
    } finally {
      db.exec('PRAGMA foreign_keys = ON;')
    }
  }

  // 2. Upgrade equipment.category CHECK constraint if legacy categories detected
  if (tableExists('equipment') && !getTableSql('equipment').includes('Glove Leak Tester')) {
    db.exec('PRAGMA foreign_keys = OFF;')
    db.exec('BEGIN IMMEDIATE;')
    try {
      db.exec(`
        CREATE TABLE equipment_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          asset_code TEXT UNIQUE NOT NULL,
          name TEXT NOT NULL,
          manufacturer TEXT NOT NULL,
          model TEXT NOT NULL,
          serial_number TEXT NOT NULL,
          location TEXT NOT NULL,
          category TEXT NOT NULL CHECK (category IN (
            'Chromatography', 'Spectroscopy', 'Balance', 'Dissolution',
            'Stability Chamber', 'pH / Conductivity', 'Microbiology',
            'RABS / Isolator', 'Glove Leak Tester', 'Particle Counter', 'Air Sampler'
          )),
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
        INSERT INTO equipment_new (
          id, asset_code, name, manufacturer, model, serial_number, location, category,
          status, last_calibrated_at, next_calibration_due, last_pm_at, next_pm_due,
          calibration_interval_days, responsible_owner, notes, updated_at
        )
        SELECT
          id, asset_code, name, manufacturer, model, serial_number, location, category,
          status, last_calibrated_at, next_calibration_due, last_pm_at, next_pm_due,
          calibration_interval_days, responsible_owner, notes, updated_at
        FROM equipment;
        DROP TABLE equipment;
        ALTER TABLE equipment_new RENAME TO equipment;
      `)
      db.exec('COMMIT;')
    } catch (err) {
      db.exec('ROLLBACK;')
      throw err
    } finally {
      db.exec('PRAGMA foreign_keys = ON;')
    }
  }

  // 3. Upgrade sample_tests.status CHECK constraint to allow 'Force-Completed' if legacy schema detected
  if (tableExists('sample_tests') && !getTableSql('sample_tests').includes('Force-Completed')) {
    db.exec('PRAGMA foreign_keys = OFF;')
    db.exec('BEGIN IMMEDIATE;')
    try {
      const cols = getTableColumns('sample_tests')
      db.exec(`
        CREATE TABLE sample_tests_new (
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
          status TEXT NOT NULL DEFAULT 'Assigned' CHECK (status IN ('Assigned', 'In Progress', 'Submitted', 'Verified', 'Force-Completed')),
          instrument_id INTEGER,
          instrument_code TEXT,
          analyst_id INTEGER,
          analyst_name TEXT,
          tested_at TEXT,
          verified_by TEXT,
          verified_at TEXT,
          notes TEXT,
          sap_mic_code TEXT,
          catalog_codes_json TEXT,
          formula_expr TEXT,
          depends_on_mics_json TEXT,
          reagent_id INTEGER REFERENCES reagents(id),
          reagent_code TEXT,
          reagent_qty_used REAL,
          is_mandatory INTEGER NOT NULL DEFAULT 1 CHECK (is_mandatory IN (0, 1)),
          is_invalidated INTEGER NOT NULL DEFAULT 0 CHECK (is_invalidated IN (0, 1)),
          invalidation_reason TEXT,
          retest_of_test_id INTEGER REFERENCES sample_tests(id),
          FOREIGN KEY (sample_id) REFERENCES samples(id) ON DELETE CASCADE,
          FOREIGN KEY (spec_id) REFERENCES test_specifications(id),
          FOREIGN KEY (instrument_id) REFERENCES equipment(id)
        );
      `)
      const baseCols = [
        'id', 'sample_id', 'spec_id', 'test_name', 'method_code', 'category', 'parameter_type',
        'min_limit', 'max_limit', 'unit', 'expected_text', 'result_numeric', 'result_text',
        'pass_fail', 'status', 'instrument_id', 'instrument_code', 'analyst_id', 'analyst_name',
        'tested_at', 'verified_by', 'verified_at', 'notes',
      ]
      const extraCols = [
        'sap_mic_code', 'catalog_codes_json', 'formula_expr', 'depends_on_mics_json',
        'reagent_id', 'reagent_code', 'reagent_qty_used', 'is_mandatory',
        'is_invalidated', 'invalidation_reason', 'retest_of_test_id',
      ].filter((c) => cols.has(c))
      const copyCols = [...baseCols, ...extraCols].join(', ')
      db.exec(`
        INSERT INTO sample_tests_new (${copyCols})
        SELECT ${copyCols} FROM sample_tests;
        DROP TABLE sample_tests;
        ALTER TABLE sample_tests_new RENAME TO sample_tests;
      `)
      db.exec('COMMIT;')
    } catch (err) {
      db.exec('ROLLBACK;')
      throw err
    } finally {
      db.exec('PRAGMA foreign_keys = ON;')
    }
  }
}

export function initSchema(): void {
  migrateLegacyTables()

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT UNIQUE NOT NULL,
      full_name TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN (
        'ADMIN', 'PRODUCTION_OPERATOR', 'ANALYST', 'MICROBIOLOGIST',
        'QC_REVIEWER', 'QA_MANAGER', 'QP_APPROVER', 'VIEWER'
      )),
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
      updated_at TEXT NOT NULL,
      parent_sample_id INTEGER REFERENCES samples(id),
      sample_role TEXT NOT NULL DEFAULT 'Primary' CHECK (sample_role IN ('Primary', 'Aliquot', 'Composite', 'Retain')),
      remaining_quantity REAL,
      seal_number TEXT,
      is_sterile INTEGER NOT NULL DEFAULT 0 CHECK (is_sterile IN (0, 1)),
      qc_review_status TEXT NOT NULL DEFAULT 'Pending' CHECK (qc_review_status IN ('Pending', 'Reviewed', 'Rejected')),
      qc_reviewed_by_id INTEGER REFERENCES users(id),
      qc_reviewed_by_name TEXT,
      qc_reviewed_at TEXT,
      coa_status TEXT CHECK (coa_status IS NULL OR coa_status IN ('Active', 'Revoked')),
      coa_print_count INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS sample_composite_sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      composite_sample_id INTEGER NOT NULL REFERENCES samples(id) ON DELETE CASCADE,
      source_sample_id INTEGER NOT NULL REFERENCES samples(id),
      quantity_contributed REAL NOT NULL CHECK (quantity_contributed > 0),
      unit TEXT NOT NULL,
      container_ref TEXT NOT NULL,
      created_at TEXT NOT NULL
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
      seal_number TEXT,
      seal_intact INTEGER NOT NULL DEFAULT 1 CHECK (seal_intact IN (0, 1)),
      observed_temp_c REAL,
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
      active INTEGER NOT NULL DEFAULT 1,
      sap_mic_code TEXT,
      catalog_codes_json TEXT,
      formula_expr TEXT,
      depends_on_mics_json TEXT,
      is_mandatory INTEGER NOT NULL DEFAULT 1 CHECK (is_mandatory IN (0, 1))
    );

    CREATE TABLE IF NOT EXISTS equipment (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_code TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      manufacturer TEXT NOT NULL,
      model TEXT NOT NULL,
      serial_number TEXT NOT NULL,
      location TEXT NOT NULL,
      category TEXT NOT NULL CHECK (category IN (
        'Chromatography', 'Spectroscopy', 'Balance', 'Dissolution',
        'Stability Chamber', 'pH / Conductivity', 'Microbiology',
        'RABS / Isolator', 'Glove Leak Tester', 'Particle Counter', 'Air Sampler'
      )),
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
      status TEXT NOT NULL DEFAULT 'Assigned' CHECK (status IN ('Assigned', 'In Progress', 'Submitted', 'Verified', 'Force-Completed')),
      instrument_id INTEGER,
      instrument_code TEXT,
      analyst_id INTEGER,
      analyst_name TEXT,
      tested_at TEXT,
      verified_by TEXT,
      verified_at TEXT,
      notes TEXT,
      sap_mic_code TEXT,
      catalog_codes_json TEXT,
      formula_expr TEXT,
      depends_on_mics_json TEXT,
      reagent_id INTEGER REFERENCES reagents(id),
      reagent_code TEXT,
      reagent_qty_used REAL,
      is_mandatory INTEGER NOT NULL DEFAULT 1 CHECK (is_mandatory IN (0, 1)),
      is_invalidated INTEGER NOT NULL DEFAULT 0 CHECK (is_invalidated IN (0, 1)),
      invalidation_reason TEXT,
      retest_of_test_id INTEGER REFERENCES sample_tests(id),
      FOREIGN KEY (sample_id) REFERENCES samples(id) ON DELETE CASCADE,
      FOREIGN KEY (spec_id) REFERENCES test_specifications(id),
      FOREIGN KEY (instrument_id) REFERENCES equipment(id)
    );

    CREATE TABLE IF NOT EXISTS sample_test_reagents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sample_test_id INTEGER NOT NULL REFERENCES sample_tests(id) ON DELETE CASCADE,
      reagent_id INTEGER NOT NULL REFERENCES reagents(id),
      item_code TEXT NOT NULL,
      lot_number TEXT NOT NULL,
      quantity_used REAL NOT NULL CHECK (quantity_used > 0),
      unit TEXT NOT NULL,
      recorded_at TEXT NOT NULL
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
      phase1_lab_error_found INTEGER CHECK (phase1_lab_error_found IS NULL OR phase1_lab_error_found IN (0, 1)),
      phase1_assignable_cause TEXT,
      phase1_completed_at TEXT,
      phase1_approved_by TEXT,
      phase2_triggered_at TEXT,
      max_retests_allowed INTEGER NOT NULL DEFAULT 2,
      retests_authorized_count INTEGER NOT NULL DEFAULT 0,
      max_resamples_allowed INTEGER NOT NULL DEFAULT 1,
      resamples_authorized_count INTEGER NOT NULL DEFAULT 0,
      oos_final_disposition TEXT CHECK (oos_final_disposition IS NULL OR oos_final_disposition IN ('Invalidated - Lab Error', 'Confirmed OOS - Batch Rejected', 'Confirmed OOS - Rework/CAPA')),
      related_batch_number TEXT,
      related_rabs_run_id INTEGER,
      related_rabs_unit_id INTEGER,
      FOREIGN KEY (related_sample_id) REFERENCES samples(id),
      FOREIGN KEY (parent_id) REFERENCES investigations(id)
    );

    CREATE TABLE IF NOT EXISTS oos_retest_authorizations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      investigation_id INTEGER NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
      authorization_type TEXT NOT NULL CHECK (authorization_type IN ('RETEST', 'RESAMPLE')),
      sequence_number INTEGER NOT NULL,
      original_test_id INTEGER NOT NULL REFERENCES sample_tests(id),
      new_test_id INTEGER REFERENCES sample_tests(id),
      new_sample_id INTEGER REFERENCES samples(id),
      rationale TEXT NOT NULL,
      authorized_by_id INTEGER NOT NULL REFERENCES users(id),
      authorized_by_name TEXT NOT NULL,
      authorized_at TEXT NOT NULL
    );

    -- US-001 & US-010: SAP PP/QM Inspection Lots, Movements, Outbound Queue & Stock Consumptions
    CREATE TABLE IF NOT EXISTS sap_inspection_lots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      inspection_lot_number TEXT UNIQUE NOT NULL,
      origin TEXT NOT NULL CHECK (origin IN ('01', '03', '04', '08', '09', '89')),
      sap_plant TEXT NOT NULL,
      material_code TEXT NOT NULL,
      product_name TEXT NOT NULL,
      batch_number TEXT NOT NULL,
      parent_batch_number TEXT,
      process_order TEXT,
      purchase_order TEXT,
      movement_type TEXT NOT NULL CHECK (movement_type IN ('101', '102', '122', '322', 'NONE')),
      lot_quantity REAL NOT NULL CHECK (lot_quantity > 0),
      accumulated_gr_quantity REAL NOT NULL DEFAULT 0,
      unit TEXT NOT NULL,
      accumulation_mode TEXT NOT NULL DEFAULT 'SINGLE_LOT' CHECK (accumulation_mode IN ('SINGLE_LOT', 'SPLIT_LOT')),
      dmr_stage TEXT NOT NULL DEFAULT 'NORMAL' CHECK (dmr_stage IN ('NORMAL', 'TIGHTENED', 'REDUCED', 'SKIP')),
      sampling_procedure TEXT NOT NULL,
      mfg_date TEXT NOT NULL,
      shelf_life_expiry_date TEXT NOT NULL,
      reinspection_date TEXT,
      sap_status TEXT NOT NULL DEFAULT 'REL' CHECK (sap_status IN ('CRTD', 'REL', 'INSP', 'UD_POSTED', 'CANCELLED', 'REVERSED')),
      idoc_number TEXT UNIQUE NOT NULL,
      sample_id INTEGER REFERENCES samples(id),
      is_sterile INTEGER NOT NULL DEFAULT 0 CHECK (is_sterile IN (0, 1)),
      ud_code TEXT CHECK (ud_code IS NULL OR ud_code IN ('A1', 'R1', 'Q1')),
      ud_stock_posting TEXT CHECK (ud_stock_posting IS NULL OR ud_stock_posting IN ('321', '344', '349')),
      ud_decided_by_id INTEGER REFERENCES users(id),
      ud_decided_by_name TEXT,
      ud_decided_at TEXT,
      stock_consumed_quantity REAL NOT NULL DEFAULT 0 CHECK (stock_consumed_quantity >= 0),
      force_completed INTEGER NOT NULL DEFAULT 0 CHECK (force_completed IN (0, 1)),
      force_complete_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sap_lot_movements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lot_id INTEGER NOT NULL REFERENCES sap_inspection_lots(id) ON DELETE CASCADE,
      material_document TEXT UNIQUE NOT NULL,
      movement_type TEXT NOT NULL CHECK (movement_type IN ('101', '102', '122')),
      quantity REAL NOT NULL,
      unit TEXT NOT NULL,
      posted_at TEXT NOT NULL,
      idoc_number TEXT NOT NULL,
      notes TEXT
    );

    CREATE TABLE IF NOT EXISTS sap_outbound_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lot_id INTEGER NOT NULL REFERENCES sap_inspection_lots(id),
      message_type TEXT NOT NULL CHECK (message_type IN ('PARTIAL_RESULT', 'FULL_RESULT', 'USAGE_DECISION', 'BATCH_SHELF_LIFE_UPDATE')),
      idoc_type TEXT NOT NULL DEFAULT 'QALITY02',
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'SENT', 'ACK', 'FAILED')),
      created_at TEXT NOT NULL,
      acknowledged_at TEXT
    );

    CREATE TABLE IF NOT EXISTS sap_stock_consumptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lot_id INTEGER NOT NULL REFERENCES sap_inspection_lots(id) ON DELETE CASCADE,
      material_document TEXT UNIQUE NOT NULL,
      movement_type TEXT NOT NULL CHECK (movement_type IN ('261', '601')),
      quantity REAL NOT NULL CHECK (quantity > 0),
      unit TEXT NOT NULL,
      consumed_at TEXT NOT NULL,
      recorded_by_name TEXT NOT NULL
    );

    -- US-002: RABS Units, Batch Runs & Interventions
    CREATE TABLE IF NOT EXISTS rabs_units (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      unit_code TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      rabs_type TEXT NOT NULL CHECK (rabs_type IN ('Open RABS', 'Closed RABS')),
      iso_grade TEXT NOT NULL DEFAULT 'Grade A (ISO 5)',
      background_grade TEXT NOT NULL DEFAULT 'Grade B (ISO 7)',
      glove_port_count INTEGER NOT NULL CHECK (glove_port_count >= 2),
      airflow_min_ms REAL NOT NULL DEFAULT 0.36,
      airflow_max_ms REAL NOT NULL DEFAULT 0.54,
      min_dp_pa REAL NOT NULL DEFAULT 15.0,
      last_hepa_integrity_date TEXT NOT NULL,
      next_hepa_integrity_due TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Qualified' CHECK (status IN ('Qualified', 'Sanitization Required', 'Locked - Deviation', 'Out of Service')),
      equipment_id INTEGER REFERENCES equipment(id),
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS rabs_batch_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_code TEXT UNIQUE NOT NULL,
      rabs_unit_id INTEGER NOT NULL REFERENCES rabs_units(id),
      product_name TEXT NOT NULL,
      batch_number TEXT NOT NULL,
      process_order TEXT NOT NULL,
      sap_lot_id INTEGER REFERENCES sap_inspection_lots(id),
      sanitization_method TEXT NOT NULL CHECK (sanitization_method IN ('VHP Biodecontamination', 'Sporicidal Wipe + Fogging', 'SIP + VHP')),
      sanitization_cycle_ref TEXT NOT NULL,
      sanitization_completed_at TEXT NOT NULL,
      sanitization_expiry_at TEXT NOT NULL,
      airflow_velocity_ms REAL NOT NULL,
      differential_pressure_pa REAL NOT NULL,
      door_interlock_verified INTEGER NOT NULL CHECK (door_interlock_verified IN (0, 1)),
      line_clearance_status TEXT NOT NULL DEFAULT 'Pending QA' CHECK (line_clearance_status IN ('Pending QA', 'Cleared', 'In Filling', 'Halted - Breach', 'Completed', 'Aborted')),
      cleared_by_id INTEGER REFERENCES users(id),
      cleared_by_name TEXT,
      cleared_at TEXT,
      started_at TEXT,
      completed_at TEXT,
      created_by_id INTEGER NOT NULL REFERENCES users(id),
      created_by TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS rabs_interventions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER NOT NULL REFERENCES rabs_batch_runs(id) ON DELETE CASCADE,
      intervention_type TEXT NOT NULL CHECK (intervention_type IN ('Inherent', 'Corrective', 'Door Opening - Authorized', 'Door Breach - Unauthorized')),
      glove_port_code TEXT,
      description TEXT NOT NULL,
      operator_id INTEGER NOT NULL REFERENCES users(id),
      operator_name TEXT NOT NULL,
      duration_seconds INTEGER NOT NULL CHECK (duration_seconds >= 0),
      aseptic_line_stopped INTEGER NOT NULL DEFAULT 1,
      units_cleared_count INTEGER NOT NULL DEFAULT 0,
      door_opened INTEGER NOT NULL DEFAULT 0,
      linked_deviation_id INTEGER REFERENCES investigations(id),
      timestamp TEXT NOT NULL
    );

    -- US-003: RABS Gloves & Pressure-Decay Leak Tests
    CREATE TABLE IF NOT EXISTS rabs_gloves (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rabs_unit_id INTEGER NOT NULL REFERENCES rabs_units(id) ON DELETE CASCADE,
      port_code TEXT NOT NULL,
      glove_serial TEXT UNIQUE NOT NULL,
      material TEXT NOT NULL,
      lot_number TEXT NOT NULL,
      installed_at TEXT NOT NULL,
      expiry_date TEXT NOT NULL,
      max_cycles INTEGER NOT NULL DEFAULT 10,
      cycles_used INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active', 'Failed - Quarantined', 'Retired', 'Replacement Required')),
      last_test_result TEXT CHECK (last_test_result IS NULL OR last_test_result IN ('Pass', 'Fail')),
      last_tested_at TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS rabs_glove_leak_tests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      glove_id INTEGER NOT NULL REFERENCES rabs_gloves(id) ON DELETE CASCADE,
      run_id INTEGER REFERENCES rabs_batch_runs(id),
      test_phase TEXT NOT NULL CHECK (test_phase IN ('Pre-Use', 'Post-Use', 'Periodic', 'Post-Replacement')),
      tester_equipment_id INTEGER NOT NULL REFERENCES equipment(id),
      test_pressure_pa REAL NOT NULL,
      pressure_decay_pa REAL NOT NULL,
      max_allowed_decay_pa REAL NOT NULL DEFAULT 50.0,
      hold_duration_sec INTEGER NOT NULL DEFAULT 180,
      visual_inspection TEXT NOT NULL CHECK (visual_inspection IN ('Pass', 'Tear / Pinhole', 'Discoloration / Wear')),
      overall_result TEXT NOT NULL CHECK (overall_result IN ('Pass', 'Fail')),
      tested_by_id INTEGER NOT NULL REFERENCES users(id),
      tested_by_name TEXT NOT NULL,
      tested_at TEXT NOT NULL,
      linked_deviation_id INTEGER REFERENCES investigations(id),
      notes TEXT
    );

    -- US-004: Grade A/B Environmental Monitoring
    CREATE TABLE IF NOT EXISTS em_locations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      location_code TEXT UNIQUE NOT NULL,
      rabs_unit_id INTEGER REFERENCES rabs_units(id),
      room_or_zone TEXT NOT NULL,
      cleanroom_grade TEXT NOT NULL CHECK (cleanroom_grade IN ('Grade A', 'Grade B', 'Grade C', 'Grade D')),
      monitoring_type TEXT NOT NULL CHECK (monitoring_type IN ('Active Air', 'Settle Plate', 'Contact Plate', 'Glove Print', 'Non-Viable 0.5um', 'Non-Viable 5.0um')),
      alert_limit REAL NOT NULL,
      action_limit REAL NOT NULL,
      unit TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS em_readings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reading_code TEXT UNIQUE NOT NULL,
      location_id INTEGER NOT NULL REFERENCES em_locations(id),
      rabs_run_id INTEGER REFERENCES rabs_batch_runs(id),
      batch_number TEXT,
      measured_value REAL NOT NULL CHECK (measured_value >= 0),
      unit TEXT NOT NULL,
      excursion_status TEXT NOT NULL CHECK (excursion_status IN ('Within Limits', 'Alert', 'Action')),
      instrument_id INTEGER REFERENCES equipment(id),
      media_reagent_id INTEGER REFERENCES reagents(id),
      incubation_start_at TEXT,
      incubation_end_at TEXT,
      species_identification TEXT,
      recorded_by_id INTEGER NOT NULL REFERENCES users(id),
      recorded_by_name TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      linked_deviation_id INTEGER REFERENCES investigations(id),
      notes TEXT
    );

    -- US-008: RABS Aseptic Process Simulation (Media Fill / APS)
    CREATE TABLE IF NOT EXISTS rabs_aps_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      aps_code TEXT UNIQUE NOT NULL,
      rabs_unit_id INTEGER NOT NULL REFERENCES rabs_units(id),
      protocol_ref TEXT NOT NULL,
      smoke_study_ref TEXT NOT NULL,
      container_format TEXT NOT NULL,
      media_reagent_id INTEGER NOT NULL REFERENCES reagents(id),
      gpt_passed INTEGER NOT NULL CHECK (gpt_passed IN (0, 1)),
      units_filled INTEGER NOT NULL CHECK (units_filled >= 5000),
      units_incubated INTEGER NOT NULL CHECK (units_incubated > 0),
      inherent_interventions_simulated INTEGER NOT NULL CHECK (inherent_interventions_simulated >= 1),
      corrective_interventions_simulated INTEGER NOT NULL CHECK (corrective_interventions_simulated >= 1),
      stage1_temp_c REAL NOT NULL,
      stage1_days INTEGER NOT NULL,
      stage2_temp_c REAL NOT NULL,
      stage2_days INTEGER NOT NULL,
      units_inspected INTEGER DEFAULT 0,
      positive_units_found INTEGER DEFAULT 0,
      result TEXT NOT NULL DEFAULT 'In Incubation' CHECK (result IN ('In Incubation', 'Pass', 'Fail')),
      valid_until TEXT,
      executed_at TEXT NOT NULL,
      approved_by TEXT,
      approved_at TEXT,
      linked_deviation_id INTEGER REFERENCES investigations(id),
      linked_capa_id INTEGER REFERENCES investigations(id),
      notes TEXT
    );

    -- US-009: Stability Studies, Pulls & Shelf-Life Updates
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
      notes TEXT,
      study_type TEXT NOT NULL DEFAULT 'Long-Term' CHECK (study_type IN ('Long-Term', 'Intermediate', 'Accelerated', 'Photostability', 'In-Use')),
      chamber_equipment_id INTEGER REFERENCES equipment(id),
      sap_lot_id INTEGER REFERENCES sap_inspection_lots(id),
      oot_slope_threshold_pct_per_month REAL NOT NULL DEFAULT 0.45,
      oot_drop_from_t0_threshold_pct REAL NOT NULL DEFAULT 3.0,
      approved_shelf_life_months INTEGER NOT NULL DEFAULT 24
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
      window_days INTEGER NOT NULL DEFAULT 7,
      window_start_date TEXT,
      window_end_date TEXT,
      is_out_of_window INTEGER NOT NULL DEFAULT 0 CHECK (is_out_of_window IN (0, 1)),
      out_of_window_days INTEGER NOT NULL DEFAULT 0,
      deviation_id INTEGER REFERENCES investigations(id),
      deviation_approved_by TEXT,
      oot_flagged INTEGER NOT NULL DEFAULT 0 CHECK (oot_flagged IN (0, 1)),
      computed_slope_pct_per_month REAL,
      projected_end_assay REAL,
      oot_investigation_id INTEGER REFERENCES investigations(id),
      FOREIGN KEY (study_id) REFERENCES stability_studies(id) ON DELETE CASCADE,
      FOREIGN KEY (sample_id) REFERENCES samples(id)
    );

    CREATE TABLE IF NOT EXISTS stability_shelf_life_updates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      study_id INTEGER NOT NULL REFERENCES stability_studies(id) ON DELETE CASCADE,
      batch_number TEXT NOT NULL,
      sap_lot_id INTEGER REFERENCES sap_inspection_lots(id),
      previous_expiry_date TEXT NOT NULL,
      proposed_expiry_date TEXT NOT NULL,
      previous_reinspection_date TEXT,
      proposed_reinspection_date TEXT,
      action_type TEXT NOT NULL CHECK (action_type IN ('EXTENSION', 'TRUNCATION', 'RETEST_UPDATE')),
      statistical_justification TEXT NOT NULL,
      approved_by_id INTEGER NOT NULL REFERENCES users(id),
      approved_by_name TEXT NOT NULL,
      approved_at TEXT NOT NULL,
      sap_queue_id INTEGER REFERENCES sap_outbound_queue(id)
    );

    -- US-010: Change Controls & Controlled CoA Print Logs
    CREATE TABLE IF NOT EXISTS change_controls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      cc_code TEXT UNIQUE NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      product_name TEXT,
      batch_number TEXT,
      rabs_unit_id INTEGER REFERENCES rabs_units(id),
      blocks_release INTEGER NOT NULL DEFAULT 1 CHECK (blocks_release IN (0, 1)),
      status TEXT NOT NULL DEFAULT 'Open' CHECK (status IN ('Open', 'In Review', 'Approved', 'Closed')),
      owner_id INTEGER NOT NULL REFERENCES users(id),
      owner_name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      closed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS coa_print_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sample_id INTEGER NOT NULL REFERENCES samples(id) ON DELETE CASCADE,
      coa_number TEXT NOT NULL,
      copy_number INTEGER NOT NULL CHECK (copy_number >= 1),
      watermark_label TEXT NOT NULL,
      printed_by_id INTEGER NOT NULL REFERENCES users(id),
      printed_by_name TEXT NOT NULL,
      printed_by_role TEXT NOT NULL,
      reason TEXT NOT NULL,
      printed_at TEXT NOT NULL,
      document_hash TEXT NOT NULL
    );
  `)

  // Additive column upgrades for existing pre-backlog SQLite databases
  addColumnIfMissing('samples', 'parent_sample_id', 'INTEGER REFERENCES samples(id)')
  addColumnIfMissing('samples', 'sample_role', "TEXT NOT NULL DEFAULT 'Primary'")
  addColumnIfMissing('samples', 'remaining_quantity', 'REAL')
  addColumnIfMissing('samples', 'seal_number', 'TEXT')
  addColumnIfMissing('samples', 'is_sterile', 'INTEGER NOT NULL DEFAULT 0')
  addColumnIfMissing('samples', 'qc_review_status', "TEXT NOT NULL DEFAULT 'Pending'")
  addColumnIfMissing('samples', 'qc_reviewed_by_id', 'INTEGER REFERENCES users(id)')
  addColumnIfMissing('samples', 'qc_reviewed_by_name', 'TEXT')
  addColumnIfMissing('samples', 'qc_reviewed_at', 'TEXT')
  addColumnIfMissing('samples', 'coa_status', 'TEXT')
  addColumnIfMissing('samples', 'coa_print_count', 'INTEGER NOT NULL DEFAULT 0')
  db.exec('UPDATE samples SET remaining_quantity = quantity_received WHERE remaining_quantity IS NULL;')

  addColumnIfMissing('custody_events', 'seal_number', 'TEXT')
  addColumnIfMissing('custody_events', 'seal_intact', 'INTEGER NOT NULL DEFAULT 1')
  addColumnIfMissing('custody_events', 'observed_temp_c', 'REAL')

  addColumnIfMissing('test_specifications', 'sap_mic_code', 'TEXT')
  addColumnIfMissing('test_specifications', 'catalog_codes_json', 'TEXT')
  addColumnIfMissing('test_specifications', 'formula_expr', 'TEXT')
  addColumnIfMissing('test_specifications', 'depends_on_mics_json', 'TEXT')
  addColumnIfMissing('test_specifications', 'is_mandatory', 'INTEGER NOT NULL DEFAULT 1')

  addColumnIfMissing('sample_tests', 'sap_mic_code', 'TEXT')
  addColumnIfMissing('sample_tests', 'catalog_codes_json', 'TEXT')
  addColumnIfMissing('sample_tests', 'formula_expr', 'TEXT')
  addColumnIfMissing('sample_tests', 'depends_on_mics_json', 'TEXT')
  addColumnIfMissing('sample_tests', 'reagent_id', 'INTEGER REFERENCES reagents(id)')
  addColumnIfMissing('sample_tests', 'reagent_code', 'TEXT')
  addColumnIfMissing('sample_tests', 'reagent_qty_used', 'REAL')
  addColumnIfMissing('sample_tests', 'is_mandatory', 'INTEGER NOT NULL DEFAULT 1')
  addColumnIfMissing('sample_tests', 'is_invalidated', 'INTEGER NOT NULL DEFAULT 0')
  addColumnIfMissing('sample_tests', 'invalidation_reason', 'TEXT')
  addColumnIfMissing('sample_tests', 'retest_of_test_id', 'INTEGER REFERENCES sample_tests(id)')

  addColumnIfMissing('investigations', 'phase1_lab_error_found', 'INTEGER')
  addColumnIfMissing('investigations', 'phase1_assignable_cause', 'TEXT')
  addColumnIfMissing('investigations', 'phase1_completed_at', 'TEXT')
  addColumnIfMissing('investigations', 'phase1_approved_by', 'TEXT')
  addColumnIfMissing('investigations', 'phase2_triggered_at', 'TEXT')
  addColumnIfMissing('investigations', 'max_retests_allowed', 'INTEGER NOT NULL DEFAULT 2')
  addColumnIfMissing('investigations', 'retests_authorized_count', 'INTEGER NOT NULL DEFAULT 0')
  addColumnIfMissing('investigations', 'max_resamples_allowed', 'INTEGER NOT NULL DEFAULT 1')
  addColumnIfMissing('investigations', 'resamples_authorized_count', 'INTEGER NOT NULL DEFAULT 0')
  addColumnIfMissing('investigations', 'oos_final_disposition', 'TEXT')
  addColumnIfMissing('investigations', 'related_batch_number', 'TEXT')
  addColumnIfMissing('investigations', 'related_rabs_run_id', 'INTEGER')
  addColumnIfMissing('investigations', 'related_rabs_unit_id', 'INTEGER')

  addColumnIfMissing('stability_studies', 'study_type', "TEXT NOT NULL DEFAULT 'Long-Term'")
  addColumnIfMissing('stability_studies', 'chamber_equipment_id', 'INTEGER REFERENCES equipment(id)')
  addColumnIfMissing('stability_studies', 'sap_lot_id', 'INTEGER REFERENCES sap_inspection_lots(id)')
  addColumnIfMissing('stability_studies', 'oot_slope_threshold_pct_per_month', 'REAL NOT NULL DEFAULT 0.45')
  addColumnIfMissing('stability_studies', 'oot_drop_from_t0_threshold_pct', 'REAL NOT NULL DEFAULT 3.0')
  addColumnIfMissing('stability_studies', 'approved_shelf_life_months', 'INTEGER NOT NULL DEFAULT 24')

  addColumnIfMissing('stability_pulls', 'window_days', 'INTEGER NOT NULL DEFAULT 7')
  addColumnIfMissing('stability_pulls', 'window_start_date', 'TEXT')
  addColumnIfMissing('stability_pulls', 'window_end_date', 'TEXT')
  addColumnIfMissing('stability_pulls', 'is_out_of_window', 'INTEGER NOT NULL DEFAULT 0')
  addColumnIfMissing('stability_pulls', 'out_of_window_days', 'INTEGER NOT NULL DEFAULT 0')
  addColumnIfMissing('stability_pulls', 'deviation_id', 'INTEGER REFERENCES investigations(id)')
  addColumnIfMissing('stability_pulls', 'deviation_approved_by', 'TEXT')
  addColumnIfMissing('stability_pulls', 'oot_flagged', 'INTEGER NOT NULL DEFAULT 0')
  addColumnIfMissing('stability_pulls', 'computed_slope_pct_per_month', 'REAL')
  addColumnIfMissing('stability_pulls', 'projected_end_assay', 'REAL')
  addColumnIfMissing('stability_pulls', 'oot_investigation_id', 'INTEGER REFERENCES investigations(id)')

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_logs(timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_samples_status ON samples(status);
    CREATE INDEX IF NOT EXISTS idx_samples_batch ON samples(batch_number);
    CREATE INDEX IF NOT EXISTS idx_samples_parent ON samples(parent_sample_id);
    CREATE INDEX IF NOT EXISTS idx_tests_sample ON sample_tests(sample_id);
    CREATE INDEX IF NOT EXISTS idx_custody_sample ON custody_events(sample_id);
    CREATE INDEX IF NOT EXISTS idx_pulls_study ON stability_pulls(study_id);
    CREATE INDEX IF NOT EXISTS idx_sap_lots_batch ON sap_inspection_lots(batch_number);
    CREATE INDEX IF NOT EXISTS idx_sap_lots_sample ON sap_inspection_lots(sample_id);
    CREATE INDEX IF NOT EXISTS idx_rabs_runs_batch ON rabs_batch_runs(batch_number);
    CREATE INDEX IF NOT EXISTS idx_rabs_gloves_unit ON rabs_gloves(rabs_unit_id);
    CREATE INDEX IF NOT EXISTS idx_em_readings_loc ON em_readings(location_id);
    CREATE INDEX IF NOT EXISTS idx_em_readings_run ON em_readings(rabs_run_id);
    CREATE INDEX IF NOT EXISTS idx_aps_unit ON rabs_aps_runs(rabs_unit_id);
    CREATE INDEX IF NOT EXISTS idx_change_controls_status ON change_controls(status);
  `)
}

export function clearAllTables(): void {
  db.exec('PRAGMA foreign_keys = OFF;')
  try {
    db.exec(`
      DELETE FROM coa_print_logs;
      DELETE FROM change_controls;
      DELETE FROM stability_shelf_life_updates;
      DELETE FROM stability_pulls;
      DELETE FROM stability_studies;
      DELETE FROM rabs_aps_runs;
      DELETE FROM em_readings;
      DELETE FROM em_locations;
      DELETE FROM rabs_glove_leak_tests;
      DELETE FROM rabs_gloves;
      DELETE FROM rabs_interventions;
      DELETE FROM rabs_batch_runs;
      DELETE FROM rabs_units;
      DELETE FROM sap_stock_consumptions;
      DELETE FROM sap_outbound_queue;
      DELETE FROM sap_lot_movements;
      DELETE FROM sap_inspection_lots;
      DELETE FROM oos_retest_authorizations;
      DELETE FROM investigations;
      DELETE FROM sample_test_reagents;
      DELETE FROM reagent_logs;
      DELETE FROM reagents;
      DELETE FROM sample_tests;
      DELETE FROM equipment_logs;
      DELETE FROM equipment;
      DELETE FROM test_specifications;
      DELETE FROM sample_composite_sources;
      DELETE FROM custody_events;
      DELETE FROM samples;
      DELETE FROM e_signatures;
      DELETE FROM audit_logs;
      DELETE FROM users;
    `)
  } finally {
    db.exec('PRAGMA foreign_keys = ON;')
  }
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
