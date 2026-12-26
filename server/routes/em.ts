import { Router } from 'express'
import { z } from 'zod'
import { requireAuth, requireRole } from '../auth.js'
import { recordAudit } from '../compliance.js'
import { db, runInTransaction } from '../db.js'
import { addDaysIso, handleError, nextSequenceCode, todayIsoDate } from '../utils.js'

export const emRouter = Router()

const VIABLE_TYPES = new Set(['Active Air', 'Settle Plate', 'Contact Plate', 'Glove Print'])
const INSTRUMENT_TYPES = new Set(['Active Air', 'Non-Viable 0.5um', 'Non-Viable 5.0um'])

// List EM Locations
emRouter.get('/api/em/locations', requireAuth, (_req, res) => {
  try {
    const locations = db
      .prepare(`
        SELECT l.*, u.unit_code as rabs_unit_code, u.name as rabs_unit_name,
          (SELECT COUNT(*) FROM em_readings r WHERE r.location_id = l.id) as reading_count,
          (SELECT r.excursion_status FROM em_readings r WHERE r.location_id = l.id ORDER BY r.id DESC LIMIT 1) as latest_status
        FROM em_locations l
        LEFT JOIN rabs_units u ON u.id = l.rabs_unit_id
        WHERE l.active = 1
        ORDER BY l.cleanroom_grade ASC, l.location_code ASC
      `)
      .all()
    res.json({ locations })
  } catch (err) {
    handleError(res, err)
  }
})

// Register EM Location (ADMIN, MICROBIOLOGIST, QA_MANAGER)
emRouter.post(
  '/api/em/locations',
  requireAuth,
  requireRole('ADMIN', 'MICROBIOLOGIST', 'QA_MANAGER'),
  (req, res) => {
    try {
      const body = z
        .object({
          location_code: z.string().min(3),
          rabs_unit_id: z.number().int().positive().nullable().optional(),
          room_or_zone: z.string().min(2),
          cleanroom_grade: z.enum(['Grade A', 'Grade B', 'Grade C', 'Grade D']),
          monitoring_type: z.enum([
            'Active Air',
            'Settle Plate',
            'Contact Plate',
            'Glove Print',
            'Non-Viable 0.5um',
            'Non-Viable 5.0um',
          ]),
          alert_limit: z.number().nonnegative(),
          action_limit: z.number().nonnegative(),
          unit: z.string().min(1),
        })
        .parse(req.body)

      // Enforce Annex 1 Grade A zero-recovery limits for viable monitoring
      const isGradeAViable = body.cleanroom_grade === 'Grade A' && VIABLE_TYPES.has(body.monitoring_type)
      const alertLimit = isGradeAViable ? 1 : body.alert_limit
      const actionLimit = isGradeAViable ? 1 : body.action_limit

      const ins = db
        .prepare(`
          INSERT INTO em_locations (
            location_code, rabs_unit_id, room_or_zone, cleanroom_grade,
            monitoring_type, alert_limit, action_limit, unit, active
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
        `)
        .run(
          body.location_code.toUpperCase(),
          body.rabs_unit_id ?? null,
          body.room_or_zone,
          body.cleanroom_grade,
          body.monitoring_type,
          alertLimit,
          actionLimit,
          body.unit
        )

      const location = db.prepare('SELECT * FROM em_locations WHERE id = ?').get(Number(ins.lastInsertRowid))
      recordAudit({
        actor: req.user!,
        action: 'EM_LOCATION_REGISTERED',
        entityType: 'EmLocation',
        entityId: body.location_code.toUpperCase(),
        summary: `Registered ${body.cleanroom_grade} ${body.monitoring_type} EM location ${body.location_code.toUpperCase()} (Alert ${alertLimit}, Action ${actionLimit} ${body.unit}).`,
        after: location,
      })

      res.status(201).json({ location })
    } catch (err) {
      handleError(res, err)
    }
  }
)

// List EM Readings
emRouter.get('/api/em/readings', requireAuth, (req, res) => {
  try {
    const { grade, excursion_status, location_id, batch_number } = req.query as {
      grade?: string
      excursion_status?: string
      location_id?: string
      batch_number?: string
    }
    const where: string[] = []
    const params: (string | number)[] = []
    if (grade && grade !== 'All') {
      where.push('l.cleanroom_grade = ?')
      params.push(grade)
    }
    if (excursion_status && excursion_status !== 'All') {
      where.push('r.excursion_status = ?')
      params.push(excursion_status)
    }
    if (location_id) {
      where.push('r.location_id = ?')
      params.push(Number(location_id))
    }
    if (batch_number) {
      where.push('r.batch_number = ?')
      params.push(batch_number)
    }

    const readings = db
      .prepare(`
        SELECT r.*, l.location_code, l.room_or_zone, l.cleanroom_grade, l.monitoring_type,
               l.alert_limit, l.action_limit, e.asset_code as instrument_code,
               rg.item_code as media_code, rg.lot_number as media_lot,
               i.record_code as linked_deviation_code, i.status as linked_deviation_status
        FROM em_readings r
        JOIN em_locations l ON l.id = r.location_id
        LEFT JOIN equipment e ON e.id = r.instrument_id
        LEFT JOIN reagents rg ON rg.id = r.media_reagent_id
        LEFT JOIN investigations i ON i.id = r.linked_deviation_id
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY r.id DESC
        LIMIT 200
      `)
      .all(...params)

    res.json({ readings })
  } catch (err) {
    handleError(res, err)
  }
})

// US-004: Record EM Reading (MICROBIOLOGIST ONLY per US-004 & US-010 RBAC)
emRouter.post('/api/em/readings', requireAuth, requireRole('MICROBIOLOGIST'), (req, res) => {
  try {
    const body = z
      .object({
        location_id: z.number().int().positive(),
        rabs_run_id: z.number().int().positive().nullable().optional(),
        batch_number: z.string().nullable().optional(),
        measured_value: z.number().min(0),
        instrument_id: z.number().int().positive().nullable().optional(),
        media_reagent_id: z.number().int().positive().nullable().optional(),
        incubation_start_at: z.string().nullable().optional(),
        incubation_end_at: z.string().nullable().optional(),
        species_identification: z.string().nullable().optional(),
        notes: z.string().optional(),
      })
      .parse(req.body)

    const loc = db.prepare('SELECT * FROM em_locations WHERE id = ?').get(body.location_id) as
      | {
          id: number
          location_code: string
          rabs_unit_id: number | null
          room_or_zone: string
          cleanroom_grade: string
          monitoring_type: string
          alert_limit: number
          action_limit: number
          unit: string
        }
      | undefined
    if (!loc) {
      res.status(404).json({ error: 'EM location not found' })
      return
    }

    const today = todayIsoDate()
    const isViable = VIABLE_TYPES.has(loc.monitoring_type)
    const needsInstrument = INSTRUMENT_TYPES.has(loc.monitoring_type)

    // Hard-Stop 1: Calibrated Operational Sampler / Particle Counter
    if (needsInstrument || body.instrument_id) {
      if (!body.instrument_id) {
        recordAudit({
          actor: req.user!,
          action: 'EM_BLOCKED_UNCALIBRATED_INSTRUMENT',
          entityType: 'EmLocation',
          entityId: loc.location_code,
          summary: `Blocked EM reading at ${loc.location_code}: calibrated instrument_id is required for ${loc.monitoring_type}.`,
        })
        res.status(400).json({
          error: `A calibrated Operational instrument_id is required for ${loc.monitoring_type} monitoring.`,
          code: 'EM_BLOCKED_UNCALIBRATED_INSTRUMENT',
        })
        return
      }
      const eq = db
        .prepare('SELECT id, asset_code, name, status, next_calibration_due FROM equipment WHERE id = ?')
        .get(body.instrument_id) as
        | { id: number; asset_code: string; name: string; status: string; next_calibration_due: string }
        | undefined
      if (!eq || eq.status !== 'Operational' || eq.next_calibration_due < today) {
        recordAudit({
          actor: req.user!,
          action: 'EM_BLOCKED_UNCALIBRATED_INSTRUMENT',
          entityType: 'EmLocation',
          entityId: loc.location_code,
          summary: `Blocked EM reading at ${loc.location_code}: instrument ${eq?.asset_code || body.instrument_id} is ${eq?.status || 'missing'} (cal due ${eq?.next_calibration_due || 'N/A'}).`,
        })
        res.status(400).json({
          error: `Instrument ${eq?.asset_code || body.instrument_id} is non-compliant (status: ${eq?.status || 'not found'}, cal due: ${eq?.next_calibration_due || 'N/A'}).`,
          code: 'EM_BLOCKED_UNCALIBRATED_INSTRUMENT',
        })
        return
      }
    }

    // Hard-Stop 2: Unexpired, Non-Quarantined GPT Micro Media for Viable readings
    if (isViable || body.media_reagent_id) {
      if (!body.media_reagent_id) {
        recordAudit({
          actor: req.user!,
          action: 'EM_BLOCKED_EXPIRED_MEDIA',
          entityType: 'EmLocation',
          entityId: loc.location_code,
          summary: `Blocked viable EM reading at ${loc.location_code}: qualified Micro Media reagent ID is required.`,
        })
        res.status(400).json({
          error: `A valid, unexpired Micro Media reagent lot (media_reagent_id) is required for viable ${loc.monitoring_type} monitoring.`,
          code: 'EM_BLOCKED_EXPIRED_MEDIA',
        })
        return
      }
      const media = db.prepare('SELECT * FROM reagents WHERE id = ?').get(body.media_reagent_id) as
        | { id: number; item_code: string; name: string; category: string; status: string; expiry_date: string }
        | undefined
      if (
        !media ||
        media.category !== 'Micro Media' ||
        media.status === 'Expired' ||
        media.status === 'Quarantined' ||
        media.expiry_date < today
      ) {
        recordAudit({
          actor: req.user!,
          action: 'EM_BLOCKED_EXPIRED_MEDIA',
          entityType: 'EmLocation',
          entityId: loc.location_code,
          summary: `Blocked viable EM reading at ${loc.location_code}: media ${media?.item_code || body.media_reagent_id} is invalid/expired (${media?.status || 'not found'}, expiry ${media?.expiry_date || 'N/A'}).`,
        })
        res.status(400).json({
          error: `Micro Media ${media?.item_code || body.media_reagent_id} is invalid, quarantined, or expired (${media?.expiry_date || 'N/A'}) and cannot be used for viable EM.`,
          code: 'EM_BLOCKED_EXPIRED_MEDIA',
        })
        return
      }
    }

    // Deterministic Excursion Classification (EU GMP Annex 1 Grade A zero-recovery)
    let excursionStatus: 'Within Limits' | 'Alert' | 'Action' = 'Within Limits'
    if (loc.cleanroom_grade === 'Grade A' && isViable) {
      excursionStatus = body.measured_value >= 1 ? 'Action' : 'Within Limits'
    } else if (body.measured_value >= loc.action_limit) {
      excursionStatus = 'Action'
    } else if (body.measured_value >= loc.alert_limit) {
      excursionStatus = 'Alert'
    }

    // Resolve batch_number from rabs_run_id if not directly provided
    let batchNumber = body.batch_number ?? null
    if (!batchNumber && body.rabs_run_id) {
      const runRow = db
        .prepare('SELECT batch_number FROM rabs_batch_runs WHERE id = ?')
        .get(body.rabs_run_id) as { batch_number: string } | undefined
      batchNumber = runRow?.batch_number ?? null
    }

    const now = new Date().toISOString()

    const outcome = runInTransaction(() => {
      const readingCode = nextSequenceCode('em_readings', 'reading_code', 'EMR')
      const ins = db
        .prepare(`
          INSERT INTO em_readings (
            reading_code, location_id, rabs_run_id, batch_number, measured_value, unit,
            excursion_status, instrument_id, media_reagent_id, incubation_start_at,
            incubation_end_at, species_identification, recorded_by_id, recorded_by_name,
            recorded_at, notes
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          readingCode,
          loc.id,
          body.rabs_run_id ?? null,
          batchNumber,
          body.measured_value,
          loc.unit,
          excursionStatus,
          body.instrument_id ?? null,
          body.media_reagent_id ?? null,
          body.incubation_start_at ?? null,
          body.incubation_end_at ?? null,
          body.species_identification ?? null,
          req.user!.id,
          req.user!.full_name,
          now,
          body.notes ?? null
        )
      const readingId = Number(ins.lastInsertRowid)

      let deviation: Record<string, unknown> | null = null
      let ootInvestigation: Record<string, unknown> | null = null

      if (excursionStatus === 'Action') {
        const isGradeA = loc.cleanroom_grade === 'Grade A'
        const severity = isGradeA ? 'Critical' : 'Major'
        const batchSamples = batchNumber
          ? (db
              .prepare("SELECT id, sample_code, status, storage_location FROM samples WHERE batch_number = ? AND status != 'Released'")
              .all(batchNumber) as Array<{
                id: number
                sample_code: string
                status: string
                storage_location: string
              }>)
          : []
        const primarySample = batchSamples[0]

        const devCode = nextSequenceCode('investigations', 'record_code', 'DEV')
        const devIns = db
          .prepare(`
            INSERT INTO investigations (
              record_code, record_type, severity, title, description,
              related_sample_id, related_sample_code, related_batch_number,
              related_rabs_run_id, related_rabs_unit_id,
              owner_id, owner_name, status, target_close_date, opened_at
            ) VALUES (?, 'Deviation', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Open', ?, ?)
          `)
          .run(
            devCode,
            severity,
            `${loc.cleanroom_grade} EM Action Excursion (${body.measured_value} ${loc.unit}) — ${loc.location_code}`,
            `EU GMP Annex 1 Action limit excursion recorded at ${loc.location_code} (${loc.room_or_zone}, ${loc.monitoring_type}): measured ${body.measured_value} ${loc.unit} vs Action limit ${loc.action_limit} ${loc.unit}.${isViable && (isGradeA || loc.cleanroom_grade === 'Grade B') ? ' Microbial species identification is mandatory prior to closing this deviation (§9.31).' : ''}`,
            primarySample?.id ?? null,
            primarySample?.sample_code ?? null,
            batchNumber,
            body.rabs_run_id ?? null,
            loc.rabs_unit_id,
            req.user!.id,
            req.user!.full_name,
            addDaysIso(now.slice(0, 10), isGradeA ? 5 : 10),
            now
          )
        const devId = Number(devIns.lastInsertRowid)
        db.prepare('UPDATE em_readings SET linked_deviation_id = ? WHERE id = ?').run(devId, readingId)

        if (isGradeA && batchSamples.length > 0) {
          for (const s of batchSamples) {
            db.prepare("UPDATE samples SET status = 'Quarantined', updated_at = ? WHERE id = ?").run(now, s.id)
            db.prepare(`
              INSERT INTO custody_events (
                sample_id, event_type, from_location, to_location, handled_by_id,
                handled_by_name, condition_notes, timestamp, seal_intact
              ) VALUES (?, 'Status Change', ?, ?, ?, ?, ?, ?, 1)
            `).run(
              s.id,
              s.storage_location,
              s.storage_location,
              req.user!.id,
              req.user!.full_name,
              `Auto-quarantined due to Grade A EM Action excursion ${readingCode} (${devCode}).`,
              now
            )
          }
        }

        deviation = db.prepare('SELECT * FROM investigations WHERE id = ?').get(devId) as Record<string, unknown>

        const auditAction =
          isGradeA && isViable
            ? 'EM_GRADE_A_ACTION_EXCURSION'
            : !isViable
              ? 'EM_NON_VIABLE_ACTION_EXCURSION'
              : 'EM_ACTION_EXCURSION'

        recordAudit({
          actor: req.user!,
          action: auditAction,
          entityType: 'EmReading',
          entityId: readingCode,
          summary: `${severity} EM Action excursion at ${loc.location_code} (${loc.cleanroom_grade} ${loc.monitoring_type}): ${body.measured_value} ${loc.unit}. Auto-opened ${devCode}${isGradeA && batchSamples.length ? ` and quarantined ${batchSamples.length} batch sample(s)` : ''}.`,
          after: {
            reading_code: readingCode,
            measured_value: body.measured_value,
            excursion_status: 'Action',
            deviation_code: devCode,
            quarantined_samples: isGradeA ? batchSamples.map((s) => s.sample_code) : [],
          },
          timestamp: now,
        })
      } else if (excursionStatus === 'Alert') {
        // Check 3 consecutive Alerts at same location_id (Edge Case 6, TC-US004-06)
        const last3 = db
          .prepare('SELECT id, excursion_status FROM em_readings WHERE location_id = ? ORDER BY id DESC LIMIT 3')
          .all(loc.id) as Array<{ id: number; excursion_status: string }>

        if (last3.length === 3 && last3.every((r) => r.excursion_status === 'Alert')) {
          const ootCode = nextSequenceCode('investigations', 'record_code', 'OOT')
          const ootIns = db
            .prepare(`
              INSERT INTO investigations (
                record_code, record_type, severity, title, description,
                related_batch_number, related_rabs_run_id, related_rabs_unit_id,
                owner_id, owner_name, status, target_close_date, opened_at
              ) VALUES (?, 'OOT', 'Major', ?, ?, ?, ?, ?, ?, ?, 'Open', ?, ?)
            `)
            .run(
              ootCode,
              `Adverse EM Trend: 3 Consecutive Alert Readings at ${loc.location_code}`,
              `Three consecutive Alert-level environmental monitoring readings recorded at ${loc.location_code} (${loc.cleanroom_grade} ${loc.monitoring_type}, Alert limit ${loc.alert_limit} ${loc.unit}). Latest reading: ${body.measured_value} ${loc.unit} (${readingCode}).`,
              batchNumber,
              body.rabs_run_id ?? null,
              loc.rabs_unit_id,
              req.user!.id,
              req.user!.full_name,
              addDaysIso(now.slice(0, 10), 10),
              now
            )
          ootInvestigation = db
            .prepare('SELECT * FROM investigations WHERE id = ?')
            .get(Number(ootIns.lastInsertRowid)) as Record<string, unknown>

          recordAudit({
            actor: req.user!,
            action: 'EM_CONSECUTIVE_ALERT_OOT_OPENED',
            entityType: 'EmReading',
            entityId: readingCode,
            summary: `3 consecutive Alert readings at ${loc.location_code}: auto-opened Major OOT investigation ${ootCode}.`,
            after: { reading_code: readingCode, measured_value: body.measured_value, oot_code: ootCode },
            timestamp: now,
          })
        } else {
          recordAudit({
            actor: req.user!,
            action: 'EM_READING_RECORDED',
            entityType: 'EmReading',
            entityId: readingCode,
            summary: `Recorded EM Alert reading ${readingCode} at ${loc.location_code}: ${body.measured_value} ${loc.unit}.`,
            after: { reading_code: readingCode, measured_value: body.measured_value, excursion_status: 'Alert' },
            timestamp: now,
          })
        }
      } else {
        recordAudit({
          actor: req.user!,
          action: 'EM_READING_RECORDED',
          entityType: 'EmReading',
          entityId: readingCode,
          summary: `Recorded EM reading ${readingCode} at ${loc.location_code} (${loc.cleanroom_grade} ${loc.monitoring_type}): ${body.measured_value} ${loc.unit} (Within Limits).`,
          after: { reading_code: readingCode, measured_value: body.measured_value, excursion_status: 'Within Limits' },
          timestamp: now,
        })
      }

      return {
        reading: db.prepare('SELECT * FROM em_readings WHERE id = ?').get(readingId),
        deviation,
        oot_investigation: ootInvestigation,
      }
    })

    res.status(201).json(outcome)
  } catch (err) {
    handleError(res, err)
  }
})

// US-004: Record Microbial Species Identification (MICROBIOLOGIST ONLY per US-004 & TC-US004-07)
emRouter.patch(
  '/api/em/readings/:id/identification',
  requireAuth,
  requireRole('MICROBIOLOGIST'),
  (req, res) => {
    try {
      const id = Number(req.params.id)
      const body = z
        .object({
          species_identification: z.string().min(3),
          reason: z.string().min(4),
        })
        .parse(req.body)

      const existing = db.prepare('SELECT * FROM em_readings WHERE id = ?').get(id) as
        | { id: number; reading_code: string; species_identification: string | null }
        | undefined
      if (!existing) {
        res.status(404).json({ error: 'EM reading not found' })
        return
      }

      db.prepare('UPDATE em_readings SET species_identification = ? WHERE id = ?').run(
        body.species_identification.trim(),
        id
      )

      const updated = db.prepare('SELECT * FROM em_readings WHERE id = ?').get(id)
      recordAudit({
        actor: req.user!,
        action: 'EM_SPECIES_IDENTIFIED',
        entityType: 'EmReading',
        entityId: existing.reading_code,
        summary: `Documented microbial species ID on ${existing.reading_code}: "${body.species_identification.trim()}".`,
        before: { species_identification: existing.species_identification },
        after: { species_identification: body.species_identification.trim() },
        reason: body.reason,
      })

      res.json({ reading: updated })
    } catch (err) {
      handleError(res, err)
    }
  }
)
