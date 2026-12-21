import bcrypt from 'bcryptjs'
import { recordAudit, recordESignature } from './compliance.js'
import { computeEquipmentStatus, computeReagentStatus, db, initSchema } from './db.js'

function daysFromNow(days: number): string {
  const d = new Date()
  d.setDate(d.getDate() + days)
  return d.toISOString().slice(0, 10)
}

function isoDaysAgo(days: number, hourOffset = 9): string {
  const d = new Date()
  d.setDate(d.getDate() - days)
  d.setHours(hourOffset, 15, 0, 0)
  return d.toISOString()
}

export function seedDatabase(force = false): { seeded: boolean; message: string } {
  initSchema()

  const userCount = (db.prepare('SELECT COUNT(*) as c FROM users').get() as { c: number }).c
  if (userCount > 0 && !force) {
    return { seeded: false, message: 'Database already populated.' }
  }

  if (force) {
    db.exec(`
      DELETE FROM stability_pulls;
      DELETE FROM stability_studies;
      DELETE FROM investigations;
      DELETE FROM reagent_logs;
      DELETE FROM reagents;
      DELETE FROM sample_tests;
      DELETE FROM equipment_logs;
      DELETE FROM equipment;
      DELETE FROM test_specifications;
      DELETE FROM custody_events;
      DELETE FROM samples;
      DELETE FROM e_signatures;
      DELETE FROM audit_logs;
      DELETE FROM users;
    `)
  }

  // 1. Users
  const insertUser = db.prepare(`
    INSERT INTO users (email, full_name, role, department, title, password_hash, active, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?)
  `)

  const adminId = Number(
    insertUser.run(
      'admin@heliosbio.com',
      'Dr. Nadia Mansour',
      'ADMIN',
      'Quality Control',
      'Laboratory Director',
      bcrypt.hashSync('Admin!2026', 10),
      isoDaysAgo(180)
    ).lastInsertRowid
  )
  const qaId = Number(
    insertUser.run(
      'qa@heliosbio.com',
      'David Lindholm',
      'QA_MANAGER',
      'Quality Assurance',
      'QA Release Manager',
      bcrypt.hashSync('QaPass!2026', 10),
      isoDaysAgo(170)
    ).lastInsertRowid
  )
  const analystId = Number(
    insertUser.run(
      'analyst@heliosbio.com',
      'Omar El-Sayed',
      'ANALYST',
      'Analytical Chemistry',
      'Senior QC Analyst',
      bcrypt.hashSync('Analyst!2026', 10),
      isoDaysAgo(160)
    ).lastInsertRowid
  )
  const viewerId = Number(
    insertUser.run(
      'auditor@heliosbio.com',
      'Claire Bennett',
      'VIEWER',
      'Regulatory Affairs',
      'External Compliance Auditor',
      bcrypt.hashSync('Audit!2026', 10),
      isoDaysAgo(90)
    ).lastInsertRowid
  )

  const admin = { id: adminId, full_name: 'Dr. Nadia Mansour', role: 'ADMIN', email: 'admin@heliosbio.com' }
  const qa = { id: qaId, full_name: 'David Lindholm', role: 'QA_MANAGER', email: 'qa@heliosbio.com' }
  const analyst = { id: analystId, full_name: 'Omar El-Sayed', role: 'ANALYST', email: 'analyst@heliosbio.com' }

  recordAudit({
    actor: admin,
    action: 'SYSTEM_INIT',
    entityType: 'System',
    entityId: 'LIMS-CORE',
    summary: 'Initialized PharmaLIMS database with 4 RBAC user accounts and GxP controls.',
    timestamp: isoDaysAgo(160, 8),
  })

  // 2. Test Specifications
  const insertSpec = db.prepare(`
    INSERT INTO test_specifications (
      product_name, test_name, method_code, category, parameter_type,
      min_limit, max_limit, unit, expected_text, active
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
  `)

  const specs = [
    // Amoxicillin 500mg Capsules
    ['Amoxicillin 500mg Capsules', 'Assay (HPLC)', 'USP <621> / AMX-01', 'Assay', 'Numeric', 95.0, 105.0, '% LC', null],
    ['Amoxicillin 500mg Capsules', 'Dissolution (Q=80%, 60 min)', 'USP <711> Apparatus 1', 'Dissolution', 'Numeric', 80.0, 105.0, '%', null],
    ['Amoxicillin 500mg Capsules', 'Water Content (Karl Fischer)', 'USP <921> Method I', 'Physical', 'Numeric', 0.0, 14.5, '% w/w', null],
    ['Amoxicillin 500mg Capsules', 'Related Substances (Total)', 'Ph.Eur. 2.2.29', 'Impurities', 'Numeric', 0.0, 2.0, '%', null],
    ['Amoxicillin 500mg Capsules', 'Appearance', 'SOP-QC-014', 'Identity', 'Text', null, null, '', 'Conforms'],
    // Metformin HCl 850mg Tablets
    ['Metformin HCl 850mg Tablets', 'Assay (UV/HPLC)', 'USP <621> / MET-02', 'Assay', 'Numeric', 95.0, 105.0, '% LC', null],
    ['Metformin HCl 850mg Tablets', 'Dissolution (Q=70%, 45 min)', 'USP <711> Apparatus 2', 'Dissolution', 'Numeric', 70.0, 105.0, '%', null],
    ['Metformin HCl 850mg Tablets', 'Uniformity of Dosage Units', 'USP <905>', 'Physical', 'Numeric', 0.0, 15.0, 'AV', null],
    ['Metformin HCl 850mg Tablets', 'Cyanoguanidine Impurity', 'USP Monograph', 'Impurities', 'Numeric', 0.0, 0.02, '%', null],
    // Atorvastatin Calcium API
    ['Atorvastatin Calcium API', 'HPLC Potency (Anhydrous)', 'USP <621> / ATV-API', 'Assay', 'Numeric', 98.0, 102.0, '%', null],
    ['Atorvastatin Calcium API', 'Residual Solvents (Methanol)', 'USP <467>', 'Impurities', 'Numeric', 0.0, 3000.0, 'ppm', null],
    ['Atorvastatin Calcium API', 'Heavy Metals (ICP-MS)', 'USP <233>', 'Impurities', 'Numeric', 0.0, 10.0, 'ppm', null],
    ['Atorvastatin Calcium API', 'Identification (FTIR)', 'USP <197K>', 'Identity', 'Text', null, null, '', 'Matches Reference Spectrum'],
    // WFI — Water for Injection
    ['WFI — Water for Injection', 'Conductivity (25°C)', 'USP <645>', 'Physical', 'Numeric', 0.0, 1.3, 'µS/cm', null],
    ['WFI — Water for Injection', 'Total Organic Carbon (TOC)', 'USP <643>', 'Impurities', 'Numeric', 0.0, 500.0, 'ppb', null],
    ['WFI — Water for Injection', 'Bacterial Endotoxins (LAL)', 'USP <85>', 'Microbiology', 'Numeric', 0.0, 0.25, 'EU/mL', null],
    ['WFI — Water for Injection', 'Bioburden (TAMC)', 'USP <61>', 'Microbiology', 'Numeric', 0.0, 10.0, 'CFU/100mL', null],
    // Lisinopril 10mg Tablets
    ['Lisinopril 10mg Tablets', 'Assay (HPLC)', 'USP <621> / LIS-04', 'Assay', 'Numeric', 90.0, 110.0, '% LC', null],
    ['Lisinopril 10mg Tablets', 'Dissolution (Q=80%, 30 min)', 'USP <711>', 'Dissolution', 'Numeric', 80.0, 105.0, '%', null],
    ['Lisinopril 10mg Tablets', 'Diketopiperazine Impurity', 'Ph.Eur. 01/2023', 'Impurities', 'Numeric', 0.0, 0.5, '%', null],
  ] as const

  const specIdByKey = new Map<string, number>()
  for (const s of specs) {
    const id = Number(insertSpec.run(...s).lastInsertRowid)
    specIdByKey.set(`${s[0]}::${s[1]}`, id)
  }

  // 3. Equipment
  const insertEq = db.prepare(`
    INSERT INTO equipment (
      asset_code, name, manufacturer, model, serial_number, location, category,
      status, last_calibrated_at, next_calibration_due, last_pm_at, next_pm_due,
      calibration_interval_days, responsible_owner, notes, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)

  const eqData = [
    ['HPLC-01', 'Agilent 1260 Infinity II HPLC', 'Agilent', 'G7111B / G7115A', 'DEAEQ04192', 'Lab B — Suite 204', 'Chromatography', 'Operational', daysFromNow(-62), daysFromNow(118), daysFromNow(-30), daysFromNow(60), 180, 'Omar El-Sayed', 'Primary assay & impurity system with DAD detector.'],
    ['UPLC-02', 'Waters Acquity H-Class UPLC', 'Waters', 'H-Class Plus Bio', 'WTR2209811', 'Lab B — Suite 204', 'Chromatography', 'Due Calibration', daysFromNow(-171), daysFromNow(9), daysFromNow(-85), daysFromNow(5), 180, 'Omar El-Sayed', 'OQ & detector linearity calibration scheduled next week.'],
    ['UV-01', 'Shimadzu UV-1900i Spectrophotometer', 'Shimadzu', 'UV-1900i', 'SHM-99402B', 'Lab A — Suite 108', 'Spectroscopy', 'Operational', daysFromNow(-40), daysFromNow(140), daysFromNow(-40), daysFromNow(140), 180, 'Dr. Nadia Mansour', 'Qualified for dissolution quantitation.'],
    ['BAL-04', 'Mettler Toledo XPR205DR Microbalance', 'Mettler Toledo', 'XPR205DR', 'MT-C844120', 'Weighing Room 102', 'Balance', 'Operational', daysFromNow(-15), daysFromNow(75), daysFromNow(-15), daysFromNow(165), 90, 'Omar El-Sayed', 'Daily verification weights pass (±0.05 mg).'],
    ['DIS-01', 'Erweka DT 950 Dissolution System', 'Erweka', 'DT 950 / 8-Station', 'ERW-771054', 'Lab A — Suite 110', 'Dissolution', 'In Maintenance', daysFromNow(-120), daysFromNow(60), daysFromNow(-180), daysFromNow(-2), 180, 'David Lindholm', 'Vessel #4 shaft wobble adjustment in progress.'],
    ['STAB-01', 'Caron 7000-25 Long-Term Chamber', 'Caron', '7000-25-2', 'CRN-55190A', 'Stability Annex 301', 'Stability Chamber', 'Operational', daysFromNow(-22), daysFromNow(158), daysFromNow(-22), daysFromNow(68), 180, 'David Lindholm', 'Mapped 25°C ± 2°C / 60% RH ± 5%. Continuous SCADA monitoring.'],
    ['STAB-02', 'Binder KBF 720 Accelerated Chamber', 'Binder', 'KBF 720', 'BND-88312X', 'Stability Annex 301', 'Stability Chamber', 'Operational', daysFromNow(-51), daysFromNow(129), daysFromNow(-28), daysFromNow(62), 180, 'Omar El-Sayed', 'Mapped 40°C ± 2°C / 75% RH ± 5%. Alarm test verified.'],
    ['PH-03', 'Metrohm 913 pH / Conductivity Meter', 'Metrohm', '913 Mobile', 'MTH-30294K', 'Lab C — Micro/Water', 'pH / Conductivity', 'Due Calibration', daysFromNow(-183), daysFromNow(-3), daysFromNow(-90), daysFromNow(90), 180, 'Omar El-Sayed', 'OVERDUE calibration — tagged out pending NIST buffer check.'],
  ] as const

  const eqIds = new Map<string, number>()
  for (const e of eqData) {
    const computedStatus = computeEquipmentStatus(e[9], e[7])
    const id = Number(
      insertEq.run(
        e[0], e[1], e[2], e[3], e[4], e[5], e[6],
        computedStatus, e[8], e[9], e[10], e[11], e[12], e[13], e[14], isoDaysAgo(2)
      ).lastInsertRowid
    )
    eqIds.set(e[0], id)
  }

  const insertEqLog = db.prepare(`
    INSERT INTO equipment_logs (
      equipment_id, log_type, performed_at, performed_by, result,
      certificate_ref, next_due_date, notes, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  insertEqLog.run(eqIds.get('HPLC-01') ?? null, 'Calibration', daysFromNow(-62), 'Agilent Field Service', 'Pass', 'CERT-AG-2026-412', daysFromNow(118), 'Flow accuracy, wavelength accuracy, and gradient precision verified.', isoDaysAgo(62))
  insertEqLog.run(eqIds.get('BAL-04') ?? null, 'Calibration', daysFromNow(-15), 'Mettler Service Tech', 'Pass', 'CERT-MT-2026-889', daysFromNow(75), 'USP <41> minimum weight and repeatability verified.', isoDaysAgo(15))
  insertEqLog.run(eqIds.get('DIS-01') ?? null, 'Repair', daysFromNow(-1), 'Internal Metrology', 'Completed', 'WO-2026-094', daysFromNow(30), 'Replaced basket spindle coupling #4; awaiting mechanical qualification re-check.', isoDaysAgo(1))
  insertEqLog.run(eqIds.get('STAB-01') ?? null, 'Qualification (IQ/OQ/PQ)', daysFromNow(-22), 'ValSource Inc.', 'Pass', 'PQ-STAB01-2026', daysFromNow(158), '24-point 3D thermal/RH mapping passed ICH Q1A tolerances.', isoDaysAgo(22))

  // 4. Reagents & Reference Standards
  const insertReagent = db.prepare(`
    INSERT INTO reagents (
      item_code, name, category, cas_number, lot_number, vendor, purity_potency,
      quantity, min_threshold, unit, storage_condition, location, opened_date,
      expiry_date, status, notes, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)

  const reagentData = [
    ['REF-0018', 'Amoxicillin Trihydrate USP RS', 'Reference Standard', '61336-70-7', 'R142X0', 'USP', '86.4% as anhydrous', 420, 150, 'mg', '2–8°C (Desiccated)', 'Ref Std Fridge #1 — Shelf A', daysFromNow(-90), daysFromNow(280), 'Available', 'Primary potency reference standard for AMX-01.'],
    ['REF-0024', 'Metformin HCl USP RS', 'Reference Standard', '1115-70-4', 'R098M2', 'USP', '99.8%', 120, 150, 'mg', '15–25°C (Dry)', 'Ref Std Cabinet — Box 3', daysFromNow(-120), daysFromNow(190), 'Available', 'Reorder initiated — PO #4500912.'],
    ['REF-0031', 'Atorvastatin Calcium Secondary Std', 'Reference Standard', '134523-03-8', 'ATV-SS-24B', 'Sigma-Aldrich', '99.4% HPLC', 310, 100, 'mg', '-20°C', 'Freezer F-02 — Drawer 1', daysFromNow(-35), daysFromNow(310), 'Available', 'Qualified against USP Lot R041A0.'],
    ['RGT-0102', 'Acetonitrile, HPLC Gradient Grade', 'HPLC Solvent', '75-05-8', 'ACN-88412', 'Fisher Chemical', '≥99.9%', 14.5, 8.0, 'L', 'Flammable Cabinet', 'Solvent Vault — Bay 2', daysFromNow(-12), daysFromNow(420), 'Available', 'Used for AMX/LIS HPLC mobile phase.'],
    ['RGT-0109', 'Methanol, LC-MS Grade', 'HPLC Solvent', '67-56-1', 'MEO-77310', 'Merck Supelco', '≥99.95%', 4.0, 6.0, 'L', 'Flammable Cabinet', 'Solvent Vault — Bay 2', daysFromNow(-18), daysFromNow(350), 'Available', 'Below reorder threshold — allocate only to urgent assays.'],
    ['RGT-0115', 'Potassium Dihydrogen Phosphate', 'Chemical Reagent', '7778-77-0', 'KH2-2091', 'Honeywell Fluka', '≥99.5% ACS', 1.8, 0.5, 'kg', '15–25°C', 'Dry Chem Shelf B4', daysFromNow(-60), daysFromNow(510), 'Available', 'Buffer prep reagent for mobile phase A.'],
    ['RGT-0128', 'Karl Fischer Titration Reagent', 'Chemical Reagent', '67-56-1', 'KF-4419C', 'Metrohm', '5 mg H2O/mL', 0.9, 0.5, 'L', '15–25°C (Dark)', 'Moisture Room — Cab 1', daysFromNow(-24), daysFromNow(28), 'Available', 'Expiring within 30 days — verify titer daily.'],
    ['RGT-0134', 'Tryptic Soy Broth (TSB) Media', 'Micro Media', 'N/A', 'TSB-26018', 'BD Difco', 'Sterile / GPT Pass', 2.4, 1.0, 'L', '2–8°C', 'Micro Cold Room #2', daysFromNow(-5), daysFromNow(22), 'Available', 'Growth promotion tested per USP <71>.'],
    ['RGT-0141', '0.1N Hydrochloric Acid Volumetric', 'Buffer / Solution', '7647-01-0', 'HCL-5120', 'VWR', '0.1002 N', 3.2, 1.0, 'L', 'Acid Cabinet', 'Lab A — Under Bench', daysFromNow(-90), daysFromNow(-6), 'Available', 'EXPIRED — pending hazardous disposal pickup.'],
  ] as const

  const rgtIds = new Map<string, number>()
  for (const r of reagentData) {
    const status = computeReagentStatus(r[7], r[8], r[13])
    const id = Number(
      insertReagent.run(
        r[0], r[1], r[2], r[3], r[4], r[5], r[6],
        r[7], r[8], r[9], r[10], r[11], r[12], r[13], status, r[15], isoDaysAgo(2)
      ).lastInsertRowid
    )
    rgtIds.set(r[0], id)
  }

  const insertRgtLog = db.prepare(`
    INSERT INTO reagent_logs (reagent_id, action, delta, balance_after, reference_code, notes, user_id, user_name, timestamp)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  insertRgtLog.run(rgtIds.get('REF-0018') ?? null, 'Consumed', -30, 420, 'SMP-2026-0141', 'Standard prep for Amoxicillin assay run.', analystId, analyst.full_name, isoDaysAgo(3))
  insertRgtLog.run(rgtIds.get('RGT-0102') ?? null, 'Consumed', -2.5, 14.5, 'HPLC-01', 'Mobile phase batch MP-2026-318.', analystId, analyst.full_name, isoDaysAgo(2))
  insertRgtLog.run(rgtIds.get('RGT-0109') ?? null, 'Consumed', -3.0, 4.0, 'SMP-2026-0143', 'Atorvastatin impurity screening run.', analystId, analyst.full_name, isoDaysAgo(1))

  // 5. Samples + Custody + Tests
  const insertSample = db.prepare(`
    INSERT INTO samples (
      sample_code, product_name, batch_number, sample_type, lot_size, quantity_received,
      unit, supplier_or_line, storage_condition, storage_location, priority, status,
      received_at, due_date, coa_number, coa_released_at, notes, created_by, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)

  const insertCustody = db.prepare(`
    INSERT INTO custody_events (
      sample_id, event_type, from_location, to_location, handled_by_id,
      handled_by_name, condition_notes, timestamp
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `)

  const insertSampleTest = db.prepare(`
    INSERT INTO sample_tests (
      sample_id, spec_id, test_name, method_code, category, parameter_type,
      min_limit, max_limit, unit, expected_text, result_numeric, result_text,
      pass_fail, status, instrument_id, instrument_code, analyst_id, analyst_name,
      tested_at, verified_by, verified_at, notes
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)

  // Sample 1: Released Amoxicillin batch with CoA
  const s1Id = Number(insertSample.run(
    'SMP-2026-0138', 'Amoxicillin 500mg Capsules', 'AMX-2611-A', 'Finished Product', '250,000 caps', 120, 'capsules',
    'Packaging Line 3', '15–25°C / Dry', 'Retain Vault A — Bin 14', 'Routine', 'Released',
    isoDaysAgo(14), daysFromNow(-4), 'COA-2026-0084', isoDaysAgo(7, 16),
    'Commercial release batch; all compendial specifications met.', qa.full_name, isoDaysAgo(7, 16)
  ).lastInsertRowid)

  insertCustody.run(s1Id, 'Registered', 'Packaging Line 3', 'Sample Reception Airlock', analystId, analyst.full_name, 'Tamper-evident seal intact.', isoDaysAgo(14, 9))
  insertCustody.run(s1Id, 'Received', 'Sample Reception Airlock', 'Lab B — Bench 04', analystId, analyst.full_name, '120 capsules verified vs sampling plan.', isoDaysAgo(14, 11))
  insertCustody.run(s1Id, 'Status Change', 'Lab B — Bench 04', 'Retain Vault A — Bin 14', qaId, qa.full_name, 'Released to commercial stock under COA-2026-0084.', isoDaysAgo(7, 16))

  insertSampleTest.run(s1Id, specIdByKey.get('Amoxicillin 500mg Capsules::Assay (HPLC) ?? null') ?? null, 'Assay (HPLC)', 'USP <621> / AMX-01', 'Assay', 'Numeric', 95.0, 105.0, '% LC', null, 99.4, null, 'Pass', 'Verified', eqIds.get('HPLC-01') ?? null, 'HPLC-01', analystId, analyst.full_name, isoDaysAgo(11), qa.full_name, isoDaysAgo(8), 'Duplicate injection RSD 0.34%.')
  insertSampleTest.run(s1Id, specIdByKey.get('Amoxicillin 500mg Capsules::Dissolution (Q=80%, 60 min) ?? null') ?? null, 'Dissolution (Q=80%, 60 min)', 'USP <711> Apparatus 1', 'Dissolution', 'Numeric', 80.0, 105.0, '%', null, 92.8, null, 'Pass', 'Verified', eqIds.get('UV-01') ?? null, 'UV-01', analystId, analyst.full_name, isoDaysAgo(10), qa.full_name, isoDaysAgo(8), 'Mean of n=6 vessels (range 89.5–95.2%).')
  insertSampleTest.run(s1Id, specIdByKey.get('Amoxicillin 500mg Capsules::Water Content (Karl Fischer) ?? null') ?? null, 'Water Content (Karl Fischer)', 'USP <921> Method I', 'Physical', 'Numeric', 0.0, 14.5, '% w/w', null, 11.6, null, 'Pass', 'Verified', eqIds.get('BAL-04') ?? null, 'BAL-04', analystId, analyst.full_name, isoDaysAgo(10), qa.full_name, isoDaysAgo(8), 'Triplicate mean.')
  insertSampleTest.run(s1Id, specIdByKey.get('Amoxicillin 500mg Capsules::Related Substances (Total) ?? null') ?? null, 'Related Substances (Total)', 'Ph.Eur. 2.2.29', 'Impurities', 'Numeric', 0.0, 2.0, '%', null, 0.62, null, 'Pass', 'Verified', eqIds.get('HPLC-01') ?? null, 'HPLC-01', analystId, analyst.full_name, isoDaysAgo(9), qa.full_name, isoDaysAgo(8), 'No single impurity > 0.25%.')
  insertSampleTest.run(s1Id, specIdByKey.get('Amoxicillin 500mg Capsules::Appearance') ?? null, 'Appearance', 'SOP-QC-014', 'Identity', 'Text', null, null, '', 'Conforms', null, 'Conforms', 'Pass', 'Verified', null, null, analystId, analyst.full_name, isoDaysAgo(12), qa.full_name, isoDaysAgo(8), 'Scarlet/ivory hard gelatin capsules, defect-free.')

  recordESignature({
    entityType: 'Sample',
    entityId: 'SMP-2026-0138',
    signerId: qaId,
    signerName: qa.full_name,
    signerEmail: qa.email,
    signerRole: qa.role,
    meaning: 'CoA Released',
    reason: 'All QC tests verified within pharmacopeial specifications.',
    signedAt: isoDaysAgo(7, 16),
  })

  // Sample 2: Released WFI loop sample
  const s2Id = Number(insertSample.run(
    'SMP-2026-0139', 'WFI — Water for Injection', 'WFI-2612-L2', 'Water System', 'Loop 2 Hot', 1.0, 'L',
    'Utility Point POU-07', '80°C Sample Cooled', 'Lab C — Bench 01', 'Urgent', 'Released',
    isoDaysAgo(8), daysFromNow(-5), 'COA-2026-0085', isoDaysAgo(5, 14),
    'Routine sanitization verification sample.', qa.full_name, isoDaysAgo(5, 14)
  ).lastInsertRowid)
  insertCustody.run(s2Id, 'Registered', 'Utility Point POU-07', 'Lab C — Micro Cold Box', analystId, analyst.full_name, 'Depyrogenated borosilicate bottle.', isoDaysAgo(8, 7))
  insertSampleTest.run(s2Id, specIdByKey.get('WFI — Water for Injection::Conductivity (25°C) ?? null') ?? null, 'Conductivity (25°C)', 'USP <645>', 'Physical', 'Numeric', 0.0, 1.3, 'µS/cm', null, 0.48, null, 'Pass', 'Verified', eqIds.get('PH-03') ?? null, 'PH-03', analystId, analyst.full_name, isoDaysAgo(7), qa.full_name, isoDaysAgo(6), 'Stage 1 pass.')
  insertSampleTest.run(s2Id, specIdByKey.get('WFI — Water for Injection::Total Organic Carbon (TOC) ?? null') ?? null, 'Total Organic Carbon (TOC)', 'USP <643>', 'Impurities', 'Numeric', 0.0, 500.0, 'ppb', null, 118.0, null, 'Pass', 'Verified', null, 'TOC-01', analystId, analyst.full_name, isoDaysAgo(7), qa.full_name, isoDaysAgo(6), 'System suitability 99% recovery.')
  insertSampleTest.run(s2Id, specIdByKey.get('WFI — Water for Injection::Bacterial Endotoxins (LAL) ?? null') ?? null, 'Bacterial Endotoxins (LAL)', 'USP <85>', 'Microbiology', 'Numeric', 0.0, 0.25, 'EU/mL', null, 0.04, null, 'Pass', 'Verified', null, null, analystId, analyst.full_name, isoDaysAgo(6), qa.full_name, isoDaysAgo(5), 'Kinetic chromogenic assay; PPC 104%.')
  insertSampleTest.run(s2Id, specIdByKey.get('WFI — Water for Injection::Bioburden (TAMC) ?? null') ?? null, 'Bioburden (TAMC)', 'USP <61>', 'Microbiology', 'Numeric', 0.0, 10.0, 'CFU/100mL', null, 0.0, null, 'Pass', 'Verified', null, null, analystId, analyst.full_name, isoDaysAgo(5), qa.full_name, isoDaysAgo(5), 'No growth after 5 days at 30–35°C.')

  recordESignature({
    entityType: 'Sample',
    entityId: 'SMP-2026-0139',
    signerId: qaId,
    signerName: qa.full_name,
    signerEmail: qa.email,
    signerRole: qa.role,
    meaning: 'CoA Released',
    reason: 'Water loop complies with USP WFI limits.',
    signedAt: isoDaysAgo(5, 14),
  })

  // Sample 3: Pending QA — ready for the user to test Sign & Release CoA!
  const s3Id = Number(insertSample.run(
    'SMP-2026-0140', 'Atorvastatin Calcium API', 'ATV-2612-RAW', 'Raw Material', '50 kg drum', 25, 'g',
    'Nordic Synthesis AB', '2–8°C / Protected', 'Raw Material Quarantine Q2', 'Urgent', 'Pending QA',
    isoDaysAgo(6), daysFromNow(2), null, null,
    'Incoming API qualification batch — awaiting final QA CoA release signature.', analyst.full_name, isoDaysAgo(1, 15)
  ).lastInsertRowid)
  insertCustody.run(s3Id, 'Registered', 'Receiving Dock 2', 'Sample Reception Airlock', analystId, analyst.full_name, 'Composite sample from drums 1–3.', isoDaysAgo(6, 10))
  insertCustody.run(s3Id, 'Transferred', 'Sample Reception Airlock', 'Lab B — Suite 204', analystId, analyst.full_name, 'Stored under nitrogen purge.', isoDaysAgo(5, 8))
  insertSampleTest.run(s3Id, specIdByKey.get('Atorvastatin Calcium API::HPLC Potency (Anhydrous) ?? null') ?? null, 'HPLC Potency (Anhydrous)', 'USP <621> / ATV-API', 'Assay', 'Numeric', 98.0, 102.0, '%', null, 99.8, null, 'Pass', 'Verified', eqIds.get('HPLC-01') ?? null, 'HPLC-01', analystId, analyst.full_name, isoDaysAgo(3), qa.full_name, isoDaysAgo(1), 'Within spec; sharp main peak.')
  insertSampleTest.run(s3Id, specIdByKey.get('Atorvastatin Calcium API::Residual Solvents (Methanol) ?? null') ?? null, 'Residual Solvents (Methanol)', 'USP <467>', 'Impurities', 'Numeric', 0.0, 3000.0, 'ppm', null, 412.0, null, 'Pass', 'Verified', eqIds.get('UPLC-02') ?? null, 'UPLC-02', analystId, analyst.full_name, isoDaysAgo(2), qa.full_name, isoDaysAgo(1), 'Well below ICH Q3C limit.')
  insertSampleTest.run(s3Id, specIdByKey.get('Atorvastatin Calcium API::Heavy Metals (ICP-MS) ?? null') ?? null, 'Heavy Metals (ICP-MS)', 'USP <233>', 'Impurities', 'Numeric', 0.0, 10.0, 'ppm', null, 1.8, null, 'Pass', 'Verified', null, null, analystId, analyst.full_name, isoDaysAgo(2), qa.full_name, isoDaysAgo(1), 'Lead, As, Cd, Hg all < LOQ.')
  insertSampleTest.run(s3Id, specIdByKey.get('Atorvastatin Calcium API::Identification (FTIR) ?? null') ?? null, 'Identification (FTIR)', 'USP <197K>', 'Identity', 'Text', null, null, '', 'Matches Reference Spectrum', null, 'Matches Reference Spectrum', 'Pass', 'Verified', null, null, analystId, analyst.full_name, isoDaysAgo(4), qa.full_name, isoDaysAgo(1), 'Correlation coefficient 0.996.')

  // Sample 4: Quarantined with OOS Failure!
  const s4Id = Number(insertSample.run(
    'SMP-2026-0141', 'Metformin HCl 850mg Tablets', 'MET-2612-B4', 'Finished Product', '180,000 tabs', 100, 'tablets',
    'Compression Line 1', '15–25°C', 'Quarantine Cage — Q-09', 'Critical', 'Quarantined',
    isoDaysAgo(4), daysFromNow(1), null, null,
    'HOLD: Assay returned 91.4% LC (OOS vs 95.0–105.0%). OOS-2026-009 active.', analyst.full_name, isoDaysAgo(1, 10)
  ).lastInsertRowid)
  insertCustody.run(s4Id, 'Registered', 'Compression Line 1', 'Sample Reception Airlock', analystId, analyst.full_name, 'Composite end-of-run sample.', isoDaysAgo(4, 14))
  insertCustody.run(s4Id, 'Status Change', 'Lab B — Bench 04', 'Quarantine Cage — Q-09', qaId, qa.full_name, 'Quarantined immediately following OOS assay notification.', isoDaysAgo(1, 10))
  const oosTestId = Number(insertSampleTest.run(
    s4Id, specIdByKey.get('Metformin HCl 850mg Tablets::Assay (UV/HPLC) ?? null') ?? null, 'Assay (UV/HPLC)', 'USP <621> / MET-02', 'Assay', 'Numeric', 95.0, 105.0, '% LC', null, 91.4, null, 'Fail', 'Submitted', eqIds.get('HPLC-01') ?? null, 'HPLC-01', analystId, analyst.full_name, isoDaysAgo(1, 9), null, null, 'OOS observed on both initial injections (91.2%, 91.6%). Notified QA immediately.'
  ).lastInsertRowid)
  insertSampleTest.run(s4Id, specIdByKey.get('Metformin HCl 850mg Tablets::Dissolution (Q=70%, 45 min) ?? null') ?? null, 'Dissolution (Q=70%, 45 min)', 'USP <711> Apparatus 2', 'Dissolution', 'Numeric', 70.0, 105.0, '%', null, 88.1, null, 'Pass', 'Submitted', eqIds.get('UV-01') ?? null, 'UV-01', analystId, analyst.full_name, isoDaysAgo(1, 11), null, null, 'Mean n=6 passes; awaiting Phase I lab investigation.')
  insertSampleTest.run(s4Id, specIdByKey.get('Metformin HCl 850mg Tablets::Uniformity of Dosage Units') ?? null, 'Uniformity of Dosage Units', 'USP <905>', 'Physical', 'Numeric', 0.0, 15.0, 'AV', null, 11.4, null, 'Pass', 'Submitted', eqIds.get('BAL-04') ?? null, 'BAL-04', analystId, analyst.full_name, isoDaysAgo(1, 12), null, null, 'AV elevated relative to historical mean (4.8).')
  insertSampleTest.run(s4Id, specIdByKey.get('Metformin HCl 850mg Tablets::Cyanoguanidine Impurity') ?? null, 'Cyanoguanidine Impurity', 'USP Monograph', 'Impurities', 'Numeric', 0.0, 0.02, '%', null, null, null, 'Pending', 'Assigned', eqIds.get('HPLC-01') ?? null, 'HPLC-01', analystId, analyst.full_name, null, null, null, 'Hold pending OOS sample re-evaluation.')

  // Sample 5: In Testing — Lisinopril
  const s5Id = Number(insertSample.run(
    'SMP-2026-0142', 'Lisinopril 10mg Tablets', 'LIS-2612-09', 'In-Process', '400,000 tabs', 80, 'tablets',
    'Compression Line 2', '15–25°C', 'Lab B — Bench 02', 'Routine', 'In Testing',
    isoDaysAgo(2), daysFromNow(5), null, null,
    'Mid-batch in-process verification sample.', analyst.full_name, isoDaysAgo(1, 14)
  ).lastInsertRowid)
  insertCustody.run(s5Id, 'Registered', 'Compression Line 2', 'Lab B — Bench 02', analystId, analyst.full_name, 'In-process composite sample.', isoDaysAgo(2, 13))
  insertSampleTest.run(s5Id, specIdByKey.get('Lisinopril 10mg Tablets::Assay (HPLC) ?? null') ?? null, 'Assay (HPLC)', 'USP <621> / LIS-04', 'Assay', 'Numeric', 90.0, 110.0, '% LC', null, 98.6, null, 'Pass', 'Submitted', eqIds.get('HPLC-01') ?? null, 'HPLC-01', analystId, analyst.full_name, isoDaysAgo(1, 13), null, null, 'Chromatogram attached; ready for peer review.')
  insertSampleTest.run(s5Id, specIdByKey.get('Lisinopril 10mg Tablets::Dissolution (Q=80%, 30 min) ?? null') ?? null, 'Dissolution (Q=80%, 30 min)', 'USP <711>', 'Dissolution', 'Numeric', 80.0, 105.0, '%', null, null, null, 'Pending', 'In Progress', eqIds.get('UV-01') ?? null, 'UV-01', analystId, analyst.full_name, null, null, null, 'Queued after DIS-01 vessel check.')
  insertSampleTest.run(s5Id, specIdByKey.get('Lisinopril 10mg Tablets::Diketopiperazine Impurity') ?? null, 'Diketopiperazine Impurity', 'Ph.Eur. 01/2023', 'Impurities', 'Numeric', 0.0, 0.5, '%', null, null, null, 'Pending', 'Assigned', eqIds.get('UPLC-02') ?? null, 'UPLC-02', analystId, analyst.full_name, null, null, null, null)

  // Sample 6: Stability Pull In Testing
  const s6Id = Number(insertSample.run(
    'SMP-2026-0143', 'Amoxicillin 500mg Capsules', 'AMX-2512-S1', 'Stability', 'Stability Lot', 60, 'capsules',
    'Chamber STAB-01 (25°C/60% RH)', '25°C / 60% RH', 'Lab B — Bench 01', 'Routine', 'In Testing',
    isoDaysAgo(3), daysFromNow(6), null, null,
    'T12M pull from study STB-2026-001.', analyst.full_name, isoDaysAgo(1, 9)
  ).lastInsertRowid)
  insertCustody.run(s6Id, 'Registered', 'Chamber STAB-01', 'Lab B — Bench 01', analystId, analyst.full_name, 'Pulled on schedule within ±3 day window.', isoDaysAgo(3, 8))
  insertSampleTest.run(s6Id, specIdByKey.get('Amoxicillin 500mg Capsules::Assay (HPLC) ?? null') ?? null, 'Assay (HPLC)', 'USP <621> / AMX-01', 'Assay', 'Numeric', 95.0, 105.0, '% LC', null, 98.1, null, 'Pass', 'Submitted', eqIds.get('HPLC-01') ?? null, 'HPLC-01', analystId, analyst.full_name, isoDaysAgo(1, 9), null, null, 'Consistent with T9M (98.6%).')
  insertSampleTest.run(s6Id, specIdByKey.get('Amoxicillin 500mg Capsules::Related Substances (Total) ?? null') ?? null, 'Related Substances (Total)', 'Ph.Eur. 2.2.29', 'Impurities', 'Numeric', 0.0, 2.0, '%', null, 0.94, null, 'Pass', 'Submitted', eqIds.get('HPLC-01') ?? null, 'HPLC-01', analystId, analyst.full_name, isoDaysAgo(1, 9), null, null, 'Slight expected increase vs T0 (0.48%).')

  // Sample 7: Registered / Intake Queue
  const s7Id = Number(insertSample.run(
    'SMP-2026-0144', 'Metformin HCl 850mg Tablets', 'MET-2612-C1', 'Finished Product', '210,000 tabs', 100, 'tablets',
    'Compression Line 1', '15–25°C', 'Sample Reception Airlock', 'Urgent', 'Received',
    isoDaysAgo(0, 8), daysFromNow(7), null, null,
    'Follow-up lot manufactured after line cleaning post-MET-2612-B4.', analyst.full_name, isoDaysAgo(0, 8)
  ).lastInsertRowid)
  insertCustody.run(s7Id, 'Received', 'Compression Line 1', 'Sample Reception Airlock', analystId, analyst.full_name, 'Sealed shipper bag #90112 intact.', isoDaysAgo(0, 8))
  insertSampleTest.run(s7Id, specIdByKey.get('Metformin HCl 850mg Tablets::Assay (UV/HPLC) ?? null') ?? null, 'Assay (UV/HPLC)', 'USP <621> / MET-02', 'Assay', 'Numeric', 95.0, 105.0, '% LC', null, null, null, 'Pending', 'Assigned', eqIds.get('HPLC-01') ?? null, 'HPLC-01', analystId, analyst.full_name, null, null, null, null)
  insertSampleTest.run(s7Id, specIdByKey.get('Metformin HCl 850mg Tablets::Uniformity of Dosage Units') ?? null, 'Uniformity of Dosage Units', 'USP <905>', 'Physical', 'Numeric', 0.0, 15.0, 'AV', null, null, null, 'Pending', 'Assigned', eqIds.get('BAL-04') ?? null, 'BAL-04', analystId, analyst.full_name, null, null, null, null)

  // 6. Investigations (OOS, OOT, Deviation, CAPA)
  const insertInv = db.prepare(`
    INSERT INTO investigations (
      record_code, record_type, severity, title, description,
      related_sample_id, related_sample_code, related_test_id,
      root_cause_category, root_cause, corrective_action, preventive_action,
      owner_id, owner_name, status, target_close_date, opened_at, closed_at, parent_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)

  const oosId = Number(insertInv.run(
    'OOS-2026-009', 'OOS', 'Critical',
    'Metformin 850mg Assay Below Lower Spec (91.4% LC)',
    'Duplicate HPLC injections for SMP-2026-0141 yielded 91.2% and 91.6% LC (spec: 95.0–105.0%). Batch placed in quarantine.',
    s4Id, 'SMP-2026-0141', oosTestId,
    'Pending Lab Review', 'Phase I checklist initiated: verifying volumetric flask dilution, reference std expiry, and HPLC injection precision.',
    'Batch MET-2612-B4 quarantined. Preserve original test solutions for inspection.',
    'TBD upon Phase II root cause confirmation.',
    qaId, qa.full_name, 'Phase I Lab Review', daysFromNow(5), isoDaysAgo(1, 10), null, null
  ).lastInsertRowid)

  insertInv.run(
    'CAPA-2026-007', 'CAPA', 'Major',
    'Automated Calibration Lockout for Analytical Instruments',
    'Following overdue calibration discovered on PH-03, implement preventive lockout warning 14 days prior to expiration and block result attachment on expired assets.',
    null, null, null,
    'Procedural / System Control', 'Manual Excel tracking lacked automated alerts prior to calibration due dates.',
    'PH-03 tagged Out of Service until NIST buffer calibration completes.',
    'Activate PharmaLIMS automated due-calibration status flagging and pre-run checklist.',
    adminId, admin.full_name, 'Pending QA Closure', daysFromNow(12), isoDaysAgo(10), null, null
  )

  insertInv.run(
    'DEV-2026-014', 'Deviation', 'Major',
    'DIS-01 Vessel #4 Shaft Wobble Detected During Setup',
    'Mechanical run-out exceeded 0.5 mm tolerance during pre-use dissolution check. Testing halted prior to sample run.',
    s5Id, 'SMP-2026-0142', null,
    'Equipment Wear', 'Worn polymer coupling sleeve on shaft #4.',
    'Replaced spindle coupling sleeve; maintenance WO-2026-094 logged.',
    'Shorten PM inspection interval on dissolution drive couplings from 180 to 90 days.',
    qaId, qa.full_name, 'Phase II Investigation', daysFromNow(8), isoDaysAgo(2), null, null
  )

  insertInv.run(
    'OOT-2026-004', 'OOT', 'Minor',
    'Accelerated Stability Trend Dip — Amoxicillin T6M',
    'At 40°C / 75% RH, Amoxicillin assay dropped from 99.7% (T0) to 95.8% (T6M), still within spec (95–105%) but approaching lower trend limit.',
    s6Id, 'SMP-2026-0143', null,
    'Product / Packaging Moisture', 'Elevated moisture ingress detected under ICH accelerated humidity.',
    'Performed additional Karl Fischer testing and foil blister leak test.',
    'Evaluate higher-barrier Alu-Alu blister packaging for Zone IVb markets.',
    analystId, analyst.full_name, 'Open', daysFromNow(18), isoDaysAgo(4), null, oosId
  )

  // 7. Stability Studies & Pull Schedules
  const insertStudy = db.prepare(`
    INSERT INTO stability_studies (
      study_code, product_name, batch_number, protocol_ref, condition,
      chamber_code, packaging, start_date, duration_months, status, lead_analyst, notes
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const insertPull = db.prepare(`
    INSERT INTO stability_pulls (
      study_id, timepoint_label, timepoint_months, scheduled_date, pulled_date,
      pulled_by, sample_id, sample_code, status, assay_result, notes
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)

  const st1Id = Number(insertStudy.run(
    'STB-2026-001', 'Amoxicillin 500mg Capsules', 'AMX-2512-S1', 'PROT-STB-AMX-09',
    '25°C / 60% RH (Long-Term)', 'STAB-01', 'PVC/PVDC-Alu Blister (10s)',
    daysFromNow(-365), 24, 'Active', analyst.full_name, 'ICH Q1A(R2) Zone II registration commitment study.'
  ).lastInsertRowid)

  const st1Pulls = [
    ['T0', 0, daysFromNow(-365), daysFromNow(-365), analyst.full_name, null, 'SMP-2025-0912', 'Completed', 99.8, 'Initial baseline'],
    ['T3M', 3, daysFromNow(-275), daysFromNow(-274), analyst.full_name, null, 'SMP-2026-0021', 'Completed', 99.3, 'All specs pass'],
    ['T6M', 6, daysFromNow(-185), daysFromNow(-185), analyst.full_name, null, 'SMP-2026-0068', 'Completed', 98.9, 'All specs pass'],
    ['T9M', 9, daysFromNow(-95), daysFromNow(-94), analyst.full_name, null, 'SMP-2026-0105', 'Completed', 98.6, 'All specs pass'],
    ['T12M', 12, daysFromNow(-3), daysFromNow(-3), analyst.full_name, s6Id, 'SMP-2026-0143', 'In Testing', 98.1, 'Assay submitted; peer review pending'],
    ['T18M', 18, daysFromNow(180), null, null, null, null, 'Scheduled', null, null],
    ['T24M', 24, daysFromNow(365), null, null, null, null, 'Scheduled', null, null],
  ] as const
  for (const p of st1Pulls) insertPull.run(st1Id, ...p)

  const st2Id = Number(insertStudy.run(
    'STB-2026-002', 'Amoxicillin 500mg Capsules', 'AMX-2512-S1', 'PROT-STB-AMX-09',
    '40°C / 75% RH (Accelerated)', 'STAB-02', 'PVC/PVDC-Alu Blister (10s)',
    daysFromNow(-185), 6, 'Active', analyst.full_name, 'Accelerated arm — OOT-2026-004 monitoring T6M slope.'
  ).lastInsertRowid)
  const st2Pulls = [
    ['T0', 0, daysFromNow(-185), daysFromNow(-185), analyst.full_name, null, 'SMP-2026-0064', 'Completed', 99.7, 'Baseline'],
    ['T1M', 1, daysFromNow(-155), daysFromNow(-155), analyst.full_name, null, 'SMP-2026-0077', 'Completed', 98.8, 'Normal decay'],
    ['T3M', 3, daysFromNow(-95), daysFromNow(-94), analyst.full_name, null, 'SMP-2026-0109', 'Completed', 97.4, 'Moisture +0.9%'],
    ['T6M', 6, daysFromNow(-5), daysFromNow(-4), analyst.full_name, null, 'SMP-2026-0136', 'Completed', 95.8, 'Within spec; OOT-2026-004 opened'],
  ] as const
  for (const p of st2Pulls) insertPull.run(st2Id, ...p)

  const st3Id = Number(insertStudy.run(
    'STB-2026-003', 'Metformin HCl 850mg Tablets', 'MET-2606-S2', 'PROT-STB-MET-14',
    '30°C / 65% RH (Intermediate)', 'STAB-01', 'HDPE Bottle + Desiccant',
    daysFromNow(-175), 12, 'Active', qa.full_name, 'Post-approval excipient supplier qualification.'
  ).lastInsertRowid)
  const st3Pulls = [
    ['T0', 0, daysFromNow(-175), daysFromNow(-175), analyst.full_name, null, 'SMP-2026-0071', 'Completed', 100.2, 'Baseline'],
    ['T3M', 3, daysFromNow(-85), daysFromNow(-84), analyst.full_name, null, 'SMP-2026-0114', 'Completed', 99.9, 'Excellent stability'],
    ['T6M', 6, daysFromNow(4), null, null, null, null, 'Due Soon', null, 'Pull window opens this week'],
    ['T9M', 9, daysFromNow(95), null, null, null, null, 'Scheduled', null, null],
    ['T12M', 12, daysFromNow(185), null, null, null, null, 'Scheduled', null, null],
  ] as const
  for (const p of st3Pulls) insertPull.run(st3Id, ...p)

  // Seed historical audit trail entries (hash-chained)
  recordAudit({
    actor: analyst,
    action: 'SAMPLE_REGISTERED',
    entityType: 'Sample',
    entityId: 'SMP-2026-0138',
    summary: 'Registered Finished Product sample Amoxicillin 500mg Capsules (Batch AMX-2611-A).',
    after: { status: 'Registered', batch_number: 'AMX-2611-A' },
    timestamp: isoDaysAgo(14, 9),
  })
  recordAudit({
    actor: qa,
    action: 'COA_RELEASED',
    entityType: 'Sample',
    entityId: 'SMP-2026-0138',
    summary: 'Electronically signed and released Certificate of Analysis COA-2026-0084.',
    after: { status: 'Released', coa_number: 'COA-2026-0084' },
    reason: 'All QC tests verified within pharmacopeial specifications.',
    timestamp: isoDaysAgo(7, 16),
  })
  recordAudit({
    actor: qa,
    action: 'COA_RELEASED',
    entityType: 'Sample',
    entityId: 'SMP-2026-0139',
    summary: 'Electronically signed and released Certificate of Analysis COA-2026-0085.',
    after: { status: 'Released', coa_number: 'COA-2026-0085' },
    reason: 'Water loop complies with USP WFI limits.',
    timestamp: isoDaysAgo(5, 14),
  })
  recordAudit({
    actor: analyst,
    action: 'TEST_OOS_RECORDED',
    entityType: 'SampleTest',
    entityId: String(oosTestId),
    summary: 'Recorded OOS Assay (HPLC) result of 91.4% LC on SMP-2026-0141 (spec 95.0–105.0%).',
    after: { result_numeric: 91.4, pass_fail: 'Fail' },
    timestamp: isoDaysAgo(1, 9),
  })
  recordAudit({
    actor: qa,
    action: 'SAMPLE_QUARANTINED',
    entityType: 'Sample',
    entityId: 'SMP-2026-0141',
    summary: 'Moved SMP-2026-0141 (Metformin HCl 850mg Tablets) to Quarantine and opened OOS-2026-009.',
    before: { status: 'In Testing' },
    after: { status: 'Quarantined', investigation: 'OOS-2026-009' },
    reason: 'Assay OOS result 91.4% LC requires Phase I/II investigation.',
    timestamp: isoDaysAgo(1, 10),
  })
  recordAudit({
    actor: admin,
    action: 'EQUIPMENT_LOGGED',
    entityType: 'Equipment',
    entityId: 'DIS-01',
    summary: 'Logged shaft coupling repair (WO-2026-094) on Erweka DT 950 Dissolution System.',
    timestamp: isoDaysAgo(1, 14),
  })
  recordAudit({
    actor: analyst,
    action: 'REAGENT_CONSUMED',
    entityType: 'Reagent',
    entityId: 'RGT-0109',
    summary: 'Consumed 3.0 L Methanol LC-MS Grade for SMP-2026-0143; balance fell below threshold (4.0 L).',
    after: { balance: 4.0, status: 'Low Stock' },
    timestamp: isoDaysAgo(1, 15),
  })

  // Suppress unused warning
  void viewerId

  return { seeded: true, message: 'Seeded PharmaLIMS database with realistic pharmaceutical data.' }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const force = process.argv.includes('--force')
  const res = seedDatabase(force)
  console.log(res.message)
}
