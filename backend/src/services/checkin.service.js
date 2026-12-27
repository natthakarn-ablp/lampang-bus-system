'use strict';

/**
 * checkin.service.js
 *
 * Core business logic for the driver check-in / check-out flow.
 * Every write operation that touches more than one table uses a
 * MySQL transaction so the result is always consistent.
 *
 * Exported functions:
 *  getDriverVehicle(pool, username)
 *  resolveVehicleForEmergency(pool, user)  ← shift-independent (emergency path)
 *  getRoster(pool, vehicleId, session)
 *  processCheckin(pool, params)   ← CHECKED_IN
 *  processCheckout(pool, params)  ← CHECKED_OUT
 *  processCheckinAll(pool, params)
 *  getStatusToday(pool, vehicleId, { userId })
 */

const { sessionTimeError } = require('../utils/sessionTimeWindow');
const env = require('../config/env');
const { activeBindingsSql } = require('./lineBindingSource');
const { getCurrentTerm } = require('./term.service');
const { logAudit } = require('../utils/audit');
const { normalizePlate } = require('../utils/vehiclePlate');
const { gradeEquivalents } = require('../utils/gradeScope');
const { toBangkokDate } = require('../utils/thaiTime');
const { withDeadlockRetry, isDeadlock } = require('../utils/transactionRetry');

// ─── helpers ─────────────────────────────────────────────────────────────────

function makeError(message, statusCode = 400, code = null) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.errors = [{ code }];
  return err;
}

/**
 * Validate that session is 'morning' or 'evening'.
 */
function assertSession(session) {
  if (!['morning', 'evening'].includes(session)) {
    throw makeError("session must be 'morning' or 'evening'", 400);
  }
}

// ─── getDriverVehicle ─────────────────────────────────────────────────────────

/**
 * Resolve the active vehicle for a driver user.
 *
 * Resolution order (Phase 10.13A-20):
 *   1. If the user is LINKED (users.driver_id set), resolve via the relational
 *      model: driver_vehicle_assignments.driver_id → vehicles (active). Exactly
 *      one active vehicle → return it; several → the one whose plate is the
 *      login username, else fail closed; zero → rejected (DP-01).
 *   2. LEGACY fallback (also for unlinked YELLOW users with driver_id NULL):
 *      match the login username to vehicles.plate_no / normalized_plate
 *      (Phase 10.13A-8). normalized_plate is UNIQUE among active vehicles, so at
 *      most one matches — we never guess.
 *
 * Accepts either a user object { username, driver_id } or a bare username string
 * (legacy callers / tests → driver_id treated as NULL → legacy path).
 *
 * @param {import('mysql2/promise').Pool} pool
 * @param {{username:string, driver_id?:number}|string} userOrUsername
 * @returns {{ vehicle_id, plate_no }}
 * @throws 400 if no vehicle / no active assignment / ambiguous match
 */
async function getDriverVehicle(pool, userOrUsername) {
  const isObj = userOrUsername != null && typeof userOrUsername === 'object';
  const username = isObj ? (userOrUsername.username || '') : String(userOrUsername || '');
  const driverId = isObj ? (userOrUsername.driver_id ?? userOrUsername.driverId ?? null) : null;

  // Optional rollout gate for the multi-vehicle driver pool. Once enabled,
  // every operational endpoint that resolves a vehicle uses the driver's
  // explicitly opened shift, so check-in/location/emergency writes are always
  // attributed to the actual vehicle and driver for that round.
  if (env.features.driverShiftSelection) {
    if (driverId == null) {
      throw makeError('Driver profile is not linked to this account', 409, 'DRIVER_PROFILE_NOT_LINKED');
    }
    const [activeShifts] = await pool.query(
      `SELECT vos.id AS shift_id, v.id AS vehicle_id, v.plate_no
         FROM vehicle_operating_shifts vos
         JOIN vehicles v ON v.id = vos.vehicle_id AND v.is_deleted = FALSE
        WHERE vos.driver_id = ? AND vos.status = 'OPEN' AND vos.ended_at IS NULL
        LIMIT 2`,
      [driverId]
    );
    if (activeShifts.length === 1) {
      return {
        vehicle_id: activeShifts[0].vehicle_id,
        plate_no: activeShifts[0].plate_no,
        driver_id: Number(driverId),
        shift_id: activeShifts[0].shift_id ?? null,
      };
    }
    if (activeShifts.length > 1) {
      throw makeError('Multiple open shifts found for this driver', 409, 'MULTIPLE_OPEN_SHIFTS');
    }
    throw makeError('กรุณาเลือกรถและเริ่มรอบก่อนปฏิบัติงาน', 409, 'ACTIVE_SHIFT_REQUIRED');
  }

  // Shift feature OFF — resolve via relational link / legacy plate.
  return resolveVehicleShiftIndependent(pool, { username, driverId });
}

// ─── resolveVehicleShiftIndependent ───────────────────────────────────────────

/**
 * Resolve a driver's vehicle WITHOUT requiring an open operating shift.
 *
 * This is exactly the resolution getDriverVehicle uses when the shift feature is
 * OFF: prefer the relational path (driver_id → single active assignment → linked
 * vehicle), else the legacy plate / normalized-plate path. Extracted so the
 * emergency path (FIX 1) can reuse it even while FEATURE_DRIVER_SHIFT_SELECTION
 * is ON — an emergency must never be gated on having opened a shift.
 *
 * @param {import('mysql2/promise').Pool} pool
 * @param {{username:string, driverId:number|null}} ident
 * @returns {{ vehicle_id, plate_no, driver_id, shift_id }}
 * @throws 400 if no vehicle / no active assignment / ambiguous match
 */
async function resolveVehicleShiftIndependent(pool, { username = '', driverId = null } = {}) {
  // 1) Linked drivers resolve via the relational model (authoritative — works
  //    even if the login username no longer matches the plate text).
  if (driverId != null) {
    const [linked] = await pool.query(
      `SELECT v.id AS vehicle_id, v.plate_no
       FROM   driver_vehicle_assignments dva
       JOIN   vehicles v ON v.id = dva.vehicle_id AND v.is_deleted = FALSE
       WHERE  dva.driver_id = ? AND dva.is_active = TRUE
       GROUP  BY v.id, v.plate_no`,
      [driverId]
    );
    if (linked.length === 1) {
      return { vehicle_id: linked[0].vehicle_id, plate_no: linked[0].plate_no, driver_id: Number(driverId), shift_id: null };
    }
    if (linked.length > 1) {
      // One driver profile shared by several plate accounts (the school added
      // another vehicle with the same driver name/phone). Each account logs in
      // AS its plate, so the login itself says which vehicle is meant — but only
      // among the vehicles this driver is actively assigned to (DP-01 holds).
      const wanted = normalizePlate(username);
      const own = wanted
        ? linked.filter((v) => normalizePlate(String(v.plate_no || '')) === wanted)
        : [];
      if (own.length === 1) {
        return { vehicle_id: own[0].vehicle_id, plate_no: own[0].plate_no, driver_id: Number(driverId), shift_id: null };
      }
      // Login does not name one of the assigned vehicles — never guess.
      throw makeError(
        'Multiple active vehicles assigned to this driver — please contact admin',
        400, 'MULTIPLE_ACTIVE_DRIVER_ASSIGNMENTS'
      );
    }
    // Linked driver with zero active assigned vehicles (assignment ended):
    // never fall back to plate resolution — that would let a former driver
    // keep access to a vehicle now served by someone else (DP-01).
    throw makeError(
      'บัญชีคนขับนี้ไม่มีรถที่ได้รับมอบหมายในขณะนี้ กรุณาติดต่อผู้ดูแลระบบ',
      403, 'NO_ACTIVE_ASSIGNMENT'
    );
  }

  // 2) Legacy plate / normalized-plate resolution.
  const normalized = normalizePlate(username);
  const [vehicles] = await pool.query(
    `SELECT id AS vehicle_id, plate_no
     FROM   vehicles
     WHERE  is_deleted = FALSE
       AND  (plate_no = ? OR normalized_plate = ?)
     LIMIT  2`,
    [username, normalized]
  );

  if (!vehicles.length) {
    throw makeError('Vehicle not found for this driver account', 400);
  }
  if (vehicles.length > 1) {
    // Defensive: unreachable while normalized_plate is unique among active
    // vehicles. Never pick one arbitrarily — surface the misconfiguration.
    throw makeError('Multiple vehicles match this driver account — please contact admin', 400);
  }

  const { vehicle_id, plate_no } = vehicles[0];

  // Confirm at least one active assignment exists for this vehicle (validates
  // the vehicle is still in-service this term).
  const [assignments] = await pool.query(
    `SELECT driver_id
     FROM   driver_vehicle_assignments
     WHERE  vehicle_id = ?
       AND  is_active  = TRUE
     LIMIT  2`,
    [vehicle_id]
  );

  if (!assignments.length) {
    throw makeError('No active driver assignment found for vehicle ' + plate_no, 400);
  }

  const assignmentDriverId = assignments.length === 1 && assignments[0].driver_id != null
    ? Number(assignments[0].driver_id)
    : null;

  return {
    vehicle_id,
    plate_no,
    driver_id: Number.isFinite(assignmentDriverId) ? assignmentDriverId : null,
    shift_id: null,
  };
}

// ─── resolveVehicleForEmergency ───────────────────────────────────────────────

/**
 * Resolve a driver's vehicle for the EMERGENCY path (FIX 1, HIGH).
 *
 * Emergency reporting must NEVER be gated on having opened a shift. This resolver
 * ignores FEATURE_DRIVER_SHIFT_SELECTION entirely and always uses the
 * shift-independent resolution (relational link first, then legacy plate) — i.e.
 * the same logic getDriverVehicle uses when the shift feature is OFF. This lets
 * an emergency be filed even when the driver has no open shift (which otherwise
 * makes getDriverVehicle throw ACTIVE_SHIFT_REQUIRED / MULTIPLE_OPEN_SHIFTS).
 *
 * @param {import('mysql2/promise').Pool} pool
 * @param {{username:string, driver_id?:number}|string} userOrUsername
 * @returns {{ vehicle_id, plate_no, driver_id, shift_id }}
 */
async function resolveVehicleForEmergency(pool, userOrUsername) {
  const isObj = userOrUsername != null && typeof userOrUsername === 'object';
  const username = isObj ? (userOrUsername.username || '') : String(userOrUsername || '');
  const driverId = isObj ? (userOrUsername.driver_id ?? userOrUsername.driverId ?? null) : null;
  return resolveVehicleShiftIndependent(pool, { username, driverId });
}

// ─── getRoster ───────────────────────────────────────────────────────────────

/**
 * Return students for a vehicle with today's daily_status joined.
 *
 * @param {import('mysql2/promise').Pool} pool
 * @param {string} vehicleId
 * @param {string|undefined} session - 'morning' | 'evening' | undefined (all)
 * @returns {Array}
 */
async function getRoster(pool, vehicleId, session) {
  let sessionFilter = '';
  if (session === 'morning') sessionFilter = 'AND s.morning_enabled = TRUE';
  if (session === 'evening') sessionFilter = 'AND s.evening_enabled = TRUE';

  const [rows] = await pool.query(
    `SELECT s.id,
            s.prefix,
            s.first_name,
            s.last_name,
            s.grade,
            s.classroom,
            s.school_id,
            sc.name AS school_name,
            s.dropoff_address,
            s.morning_enabled,
            EXISTS(SELECT 1 FROM student_leaves sx WHERE sx.student_id = s.id
              AND sx.leave_date = CURDATE() AND sx.cancelled = FALSE
              AND sx.attendance_kind = 'SELF' AND sx.session = 'morning') AS morning_self,
            EXISTS(SELECT 1 FROM student_leaves sx WHERE sx.student_id = s.id
              AND sx.leave_date = CURDATE() AND sx.cancelled = FALSE
              AND sx.attendance_kind = 'SELF' AND sx.session = 'evening') AS evening_self,
            s.evening_enabled,
            COALESCE(ds.morning_done, FALSE) AS morning_done,
            ds.morning_ts,
            COALESCE(ds.evening_done, FALSE) AS evening_done,
            ds.evening_ts,
            (SELECT CASE
               WHEN COUNT(*) = 0 THEN NULL
               WHEN MAX(sl2.session = 'both') = 1 THEN 'both'
               WHEN COUNT(DISTINCT sl2.session) > 1 THEN 'both'
               ELSE MAX(sl2.session)
             END
             FROM student_leaves sl2
             WHERE sl2.student_id = s.id AND sl2.leave_date = CURDATE() AND sl2.cancelled = FALSE AND sl2.attendance_kind = 'LEAVE'
            ) AS leave_session,
            (SELECT sl3.id FROM student_leaves sl3
             WHERE sl3.student_id = s.id AND sl3.leave_date = CURDATE() AND sl3.cancelled = FALSE AND sl3.attendance_kind = 'LEAVE'
             ORDER BY sl3.id DESC LIMIT 1
            ) AS leave_id,
            COALESCE(ov.morning_override_by_school, 0) AS morning_override_by_school,
            COALESCE(ov.evening_override_by_school, 0) AS evening_override_by_school,
            ov.morning_override_at,
            ov.evening_override_at
     FROM   students s
     LEFT JOIN schools sc ON sc.id = s.school_id
     LEFT JOIN daily_status ds
               ON ds.student_id = s.id
               AND ds.check_date = CURDATE()
     LEFT JOIN (
       SELECT CAST(entity_id AS UNSIGNED) AS student_id,
              MAX(CASE WHEN JSON_UNQUOTE(JSON_EXTRACT(new_value, '$.session')) = 'morning'
                       THEN 1 ELSE 0 END) AS morning_override_by_school,
              MAX(CASE WHEN JSON_UNQUOTE(JSON_EXTRACT(new_value, '$.session')) = 'evening'
                       THEN 1 ELSE 0 END) AS evening_override_by_school,
              MAX(CASE WHEN JSON_UNQUOTE(JSON_EXTRACT(new_value, '$.session')) = 'morning'
                       THEN created_at END) AS morning_override_at,
              MAX(CASE WHEN JSON_UNQUOTE(JSON_EXTRACT(new_value, '$.session')) = 'evening'
                       THEN created_at END) AS evening_override_at
       FROM   audit_logs
       WHERE  entity_type = 'checkin_override'
         AND  DATE(created_at) = CURDATE()
       GROUP BY entity_id
     ) ov ON ov.student_id = s.id
     WHERE  s.vehicle_id = ?
       AND  s.is_deleted = FALSE
       ${sessionFilter}
     ORDER BY s.first_name, s.last_name`,
    [vehicleId]
  );

  // Phase 10.8F-B — cast TINYINT to boolean for the driver-side passive badge.
  // Reason/actor metadata stays in audit_logs and is intentionally NOT exposed
  // to the driver response (PDPA).
  return rows.map(r => ({
    ...r,
    morning_override_by_school: !!r.morning_override_by_school,
    evening_override_by_school: !!r.evening_override_by_school,
  }));
}

// ─── beginCheckinTransaction ─────────────────────────────────────────────────

/**
 * Open a check-in transaction at READ COMMITTED.
 *
 * CS5-04. The duplicate guard in _buildCheckinTransaction needs two things: a
 * per-student mutex (the students row, locked FOR UPDATE) and a read of
 * checkin_logs that is no older than that mutex. Under the server default
 * REPEATABLE READ the second is only obtainable with a locking read, and a
 * locking read that matches no row takes a gap lock — which is what turned one
 * busload of simultaneous check-ins into deadlock 500s and lost boardings.
 *
 * READ COMMITTED gives the freshness without the gap locks: no gap locking, and
 * every statement gets its own read view, so a waiter sees the winner's row and
 * a long batch transaction no longer answers this check from a snapshot taken at
 * its first student. Bare SET TRANSACTION (no SESSION/GLOBAL) applies to the
 * NEXT transaction only, so the pooled connection reverts to the server default
 * as soon as this transaction ends and no other code path changes behaviour.
 *
 * The cost is real and deliberate: inside these transactions a repeated read can
 * now see another transaction's commit. Nothing on this path re-reads a row it
 * has already read, and every write is keyed by the student row it holds locked,
 * so the non-repeatable read is unobservable today — but any statement added
 * here later must not assume a stable snapshot.
 */
async function beginCheckinTransaction(conn) {
  await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
  await conn.beginTransaction();
}

// SB-B1-05: for call sites that start the transaction before their try/finally,
// release the pooled connection if starting it fails (otherwise it leaks).
async function beginCheckinTransactionOrRelease(conn) {
  try {
    await beginCheckinTransaction(conn);
  } catch (err) {
    conn.release();
    throw err;
  }
}

// ─── _buildCheckinTransaction ─────────────────────────────────────────────────

/**
 * Inner function executed inside a transaction connection.
 * Handles: checkin_logs insert + daily_status upsert + notifications + audit.
 */
async function _buildCheckinTransaction(conn, {
  userId,
  vehicleId,
  plateNo,
  studentId,
  session,
  status,           // 'CHECKED_IN' | 'CHECKED_OUT'
  termId,
  source,
  refuseLeave = false,
  requireBoarded = false,
}) {
  // 1. Verify student belongs to this vehicle
  // CS5-04 — FOR UPDATE makes this row the per-student mutex for the whole
  // check-in transaction. Without it the guard below is a bare read-then-write:
  // three simultaneous taps all read "no log yet" and all insert, producing
  // three checkin_logs rows and three parent notifications for one boarding.
  const [students] = await conn.query(
    `SELECT id, cid_hash, first_name, last_name, morning_enabled, evening_enabled
     FROM   students
     WHERE  id = ? AND vehicle_id = ? AND is_deleted = FALSE
     LIMIT  1
     FOR    UPDATE`,
    [studentId, vehicleId]
  );
  if (!students.length) {
    throw makeError('Student not found in this vehicle', 404);
  }
  const student = students[0];
  const studentName = `${student.first_name} ${student.last_name}`;

  // DP-03 — a child not enrolled in this session must not be boarded by any
  // path (driver single/batch/override). Strict 0/false so mocks without the
  // column are unaffected; the DB always returns it.
  const enrolled = session === 'morning' ? student.morning_enabled : student.evening_enabled;
  if (enrolled === 0 || enrolled === false) {
    throw makeError('นักเรียนไม่ได้ใช้บริการรอบนี้', 409, 'NOT_RIDER');
  }

  // Independent travel and a bus journey are mutually exclusive. This must
  // apply to driver, override and batch paths as well as classroom teachers.
  const [selfTravel] = await conn.query(
    `SELECT id FROM student_leaves WHERE student_id = ? AND leave_date = CURDATE()
       AND cancelled = FALSE AND attendance_kind = 'SELF' AND session IN (?, 'both') LIMIT 1`,
    [student.id, session]
  );
  if (selfTravel.length) throw makeError('นักเรียนเดินทางเองในรอบนี้แล้ว', 409, 'SELF_TRAVEL');

  // The roster's earlier leave lookup can become stale while a teacher waits
  // for the student lock. Recheck under that same lock before writing a tap.
  if (refuseLeave) {
    const [activeLeave] = await conn.query(
      `SELECT id FROM student_leaves WHERE student_id = ? AND leave_date = CURDATE()
         AND cancelled = FALSE AND session IN (?, 'both') LIMIT 1`,
      [student.id, session]
    );
    if (activeLeave.length) throw makeError('นักเรียนลารอบนี้แล้ว', 409, 'ON_LEAVE');
  }

  // 1b. Idempotency guard (audit 2026-06-18, business-logic-txn). Reject an exact
  // duplicate of the same session+status for today so a double-tap or network
  // retry can't create duplicate checkin_logs AND duplicate parent notifications.
  // A different status (board CHECKED_IN → dropoff CHECKED_OUT) is still allowed.
  // CS5-04 — this read must stay a PLAIN read. Under REPEATABLE READ a
  // SELECT ... FOR UPDATE that matches nothing takes a gap lock, and when a whole
  // bus checks in at once every student's gap lock lands in the same empty range
  // of idx_cl_date_student; the INSERT below then wants an insert-intention lock
  // inside a gap another transaction is already holding. Measured against the
  // test database: 33 of 40 concurrent taps across 20 students died with
  // ER_LOCK_DEADLOCK — HTTP 500 to the driver — and 14 of the 20 children ended
  // the run with no boarding row at all. A duplicate is visible and correctable;
  // a lost boarding is silent, so that trade was the wrong way round.
  // The lock this guard actually needs is the students row above. What the
  // locking read was additionally buying — a CURRENT read, so a caller that
  // waited on the student row sees the winner's committed row instead of a stale
  // snapshot — is supplied instead by running the transaction at READ COMMITTED
  // (see beginCheckinTransaction), where every statement reads fresh. That also
  // fixes the batch paths, whose snapshot was taken at their FIRST student.
  const [dupLog] = await conn.query(
    `SELECT id, status FROM checkin_logs
     WHERE student_id = ? AND session = ? AND check_date = CURDATE()
     ORDER BY id DESC
     LIMIT 1`,
    [student.id, session]
  );
  // DP-02 — the driver's single drop-off must follow a live boarding. Without
  // this a child who never boarded (or whose boarding was voided, which appends
  // a non-CHECKED_IN row) got a CHECKED_OUT row and a "dropped off" notification
  // to the parent, the same fabricated drop-off checkout-all already refuses.
  // School/teacher paths do not pass requireBoarded: recording arrival without
  // a board is a legitimate school-side action.
  if (requireBoarded && status === 'CHECKED_OUT'
      && !(dupLog.length && dupLog[0].status === 'CHECKED_IN')) {
    throw makeError('นักเรียนยังไม่ได้ขึ้นรถในรอบนี้ — ไม่สามารถบันทึกการส่งได้', 409, 'NOT_BOARDED');
  }
  if (dupLog.length) {
    const lastStatus = dupLog[0].status;
    if (lastStatus === status) {
      // Exact duplicate — same status as the most recent log for today.
      throw makeError('รายการนี้ถูกบันทึกไปแล้ว', 409);
    }
    // Phase 11A audit fix H2: reject invalid state transitions.
    // CHECKED_OUT → CHECKED_IN is not allowed (student already dropped off).
    // CHECKED_IN → CHECKED_IN is caught above. Only CHECKED_IN → CHECKED_OUT
    // is a valid forward transition.
    if (lastStatus === 'CHECKED_OUT' && status === 'CHECKED_IN') {
      throw makeError('นักเรียนถูกส่งแล้วในรอบนี้ — ไม่สามารถเช็กอินซ้ำได้', 409);
    }
  }

  // 2. Insert checkin_log
  const [logResult] = await conn.query(
    `INSERT INTO checkin_logs
       (term_id, vehicle_id, plate_no, student_id, cid_hash,
        student_name, session, status, check_date, checked_by, source)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURDATE(), ?, ?)`,
    [termId, vehicleId, plateNo, student.id, student.cid_hash,
     studentName, session, status, userId, source]
  );

  // 3. Upsert daily_status
  //    morning session (CHECKED_IN = board, CHECKED_OUT = school dropoff) → morning_done
  //    evening session (CHECKED_IN = board, CHECKED_OUT = home dropoff)   → evening_done
  if (session === 'morning') {
    await conn.query(
      `INSERT INTO daily_status
         (check_date, vehicle_id, student_id, cid_hash, student_name, morning_done, morning_ts)
       VALUES (CURDATE(), ?, ?, ?, ?, TRUE, NOW())
       ON DUPLICATE KEY UPDATE morning_done = TRUE, morning_ts = NOW()`,
      [vehicleId, student.id, student.cid_hash, studentName]
    );
  } else {
    await conn.query(
      `INSERT INTO daily_status
         (check_date, vehicle_id, student_id, cid_hash, student_name, evening_done, evening_ts)
       VALUES (CURDATE(), ?, ?, ?, ?, TRUE, NOW())
       ON DUPLICATE KEY UPDATE evening_done = TRUE, evening_ts = NOW()`,
      [vehicleId, student.id, student.cid_hash, studentName]
    );
  }

  // 4. Insert notification records for linked + approved parents
  //
  // Phase 10.9B — phone-based LINE recipient resolver (Round 2).
  // Old resolver (Round 0) joined line_users.parent_id which only matched
  // ONE parents row per LINE user — broken for multi-child families because
  // each child has its own parents row sharing the same phone (per-student
  // parents rows since refactor baf2cea). The new resolver follows the
  // phone path established by Round 1: parents.phone → line_bindings.phone
  // → line_users.line_user_id. line_users is still in the JOIN so we (a)
  // satisfy the notifications.target_line_user_id FK (FK→line_users), and
  // (b) filter to verified accounts only.
  const notifType = status === 'CHECKED_IN' ? 'checkin' : 'checkout';
  const [linkedParents] = await conn.query(
    `SELECT DISTINCT lu.line_user_id
     FROM   parent_student ps
     JOIN   parents p
            ON p.id = ps.parent_id
            AND p.is_deleted = FALSE
            AND p.phone IS NOT NULL
            AND TRIM(p.phone) <> ''
     JOIN   ${activeBindingsSql()} lb
            ON lb.phone = p.phone
            AND lb.is_active = TRUE
     JOIN   line_users lu
            ON lu.line_user_id = lb.line_user_id
            AND lu.user_type = 'parent'
            AND lu.verified = TRUE
     WHERE  ps.student_id = ?
       AND  ps.approved   = TRUE`,
    [student.id]
  );

  for (const { line_user_id } of linkedParents) {
    await conn.query(
      `INSERT INTO notifications
         (target_line_user_id, notification_type, student_id, message_json, sent)
       VALUES (?, ?, ?, ?, FALSE)`,
      [
        line_user_id,
        notifType,
        student.id,
        JSON.stringify({
          studentName,
          status,
          session,
          plateNo,
          checkedAt: new Date().toISOString(),
        }),
      ]
    );
  }

  // 5. Audit log
  await conn.query(
    `INSERT INTO audit_logs
       (user_id, action, entity_type, entity_id, new_value)
     VALUES (?, 'CREATE', 'checkin', ?, ?)`,
    [
      userId,
      String(logResult.insertId),
      JSON.stringify({ studentId: student.id, studentName, session, status, vehicleId }),
    ]
  );

  return {
    log_id:       logResult.insertId,
    student_id:   student.id,
    student_name: studentName,
    session,
    status,
    checked_at:   new Date().toISOString(),
  };
}

// ─── processCheckin ───────────────────────────────────────────────────────────

/**
 * Checkin a single student (status = CHECKED_IN).
 * Fully atomic — uses a MySQL transaction.
 */
async function processCheckin(pool, { userId, vehicleId, plateNo, studentId, session, source = 'web' }) {
  assertSession(session);
  const termId = await getCurrentTerm(pool);

  return withDeadlockRetry(pool, beginCheckinTransaction, conn =>
    _buildCheckinTransaction(conn, {
      userId, vehicleId, plateNo, studentId, session,
      status: 'CHECKED_IN', termId, source, refuseLeave: true,
    })
  );
}

// ─── processCheckout ──────────────────────────────────────────────────────────

/**
 * Checkout a single student (status = CHECKED_OUT).
 * Fully atomic — uses a MySQL transaction.
 */
async function processCheckout(pool, { userId, vehicleId, plateNo, studentId, session, source = 'web' }) {
  assertSession(session);
  const termId = await getCurrentTerm(pool);

  return withDeadlockRetry(pool, beginCheckinTransaction, conn =>
    _buildCheckinTransaction(conn, {
      userId, vehicleId, plateNo, studentId, session,
      status: 'CHECKED_OUT', termId, source, requireBoarded: true,
    })
  );
}

// ─── processCheckinAll ────────────────────────────────────────────────────────

/**
 * Batch-checkin all students in the vehicle for a session.
 * Each student is wrapped in the same transaction.
 * Returns { success: [], failed: [] }.
 */
async function processCheckinAll(pool, { userId, vehicleId, plateNo, session, source = 'web' }) {
  assertSession(session);
  const termId = await getCurrentTerm(pool);

  // Fetch all eligible students (not yet checked in for this session today)
  const sessionFilter = session === 'morning'
    ? 'AND s.morning_enabled = TRUE'
    : 'AND s.evening_enabled = TRUE';

  const doneColumn = session === 'morning' ? 'ds.morning_done' : 'ds.evening_done';

  const leaveExclude = session === 'morning'
    ? "AND NOT EXISTS (SELECT 1 FROM student_leaves sl WHERE sl.student_id = s.id AND sl.leave_date = CURDATE() AND sl.cancelled = FALSE AND (sl.session = 'morning' OR sl.session = 'both'))"
    : "AND NOT EXISTS (SELECT 1 FROM student_leaves sl WHERE sl.student_id = s.id AND sl.leave_date = CURDATE() AND sl.cancelled = FALSE AND (sl.session = 'evening' OR sl.session = 'both'))";

  const [students] = await pool.query(
    `SELECT s.id
     FROM   students s
     LEFT JOIN daily_status ds
               ON ds.student_id = s.id AND ds.check_date = CURDATE()
     WHERE  s.vehicle_id  = ?
       AND  s.is_deleted  = FALSE
       AND  (${doneColumn} IS NULL OR ${doneColumn} = FALSE)
       ${sessionFilter}
       ${leaveExclude}`,
    [vehicleId]
  );

  // Audit 2026-06-18 (limitations-scalability): use ONE pooled connection for the
  // whole batch instead of getConnection()/commit() per student, which thrashed
  // the 10-slot pool when many buses ran "check-in all" at 07:00. Each student is
  // isolated with a SAVEPOINT so one failure doesn't abort the rest (preserving
  // the partial-success contract). studentId is an integer, safe to interpolate
  // into the savepoint name.
  return withDeadlockRetry(pool, beginCheckinTransaction, async conn => {
    // A deadlock rolls back the ENTIRE transaction, including earlier students.
    // Keep result lists inside each attempt so aborted success cannot escape.
    const succeeded = [];
    const failed = [];
    for (const { id: studentId } of students) {
      const sp = `ca_${studentId}`;
      try {
        await conn.query(`SAVEPOINT ${sp}`);
        const result = await _buildCheckinTransaction(conn, {
          userId, vehicleId, plateNo, studentId, session,
          status: 'CHECKED_IN', termId, source,
        });
        await conn.query(`RELEASE SAVEPOINT ${sp}`);
        succeeded.push(result);
      } catch (err) {
        if (isDeadlock(err)) throw err;
        await conn.query(`ROLLBACK TO SAVEPOINT ${sp}`);
        failed.push({ student_id: studentId, error: err.message });
      }
    }
    return { succeeded, failed };
  });
}

// ─── processCheckoutAll ───────────────────────────────────────────────────────

/**
 * Batch-checkout (drop-off) all students who BOARDED this session but have not
 * yet been dropped. One-tap "ส่งครบทุกคน" at the end of a route so checkout is
 * actually recorded (real data showed checkout was scanned only ~11% of the time,
 * making a "left-behind" signal impossible). Eligibility is computed from
 * checkin_logs directly (CHECKED_IN without a matching CHECKED_OUT) — NOT from
 * daily_status.*_done, which is already TRUE after the morning board; the
 * daily_status flag is consulted only to drop a board that was VOIDED (CS5-01).
 * A student who never boarded is never dropped, so this cannot fabricate a
 * checkout.
 * Returns { succeeded: [], failed: [] }.
 */
async function processCheckoutAll(pool, { userId, vehicleId, plateNo, session, source = 'web' }) {
  assertSession(session);
  const termId = await getCurrentTerm(pool);

  // CS5-01 — a board that was voided must never be droppable. voidCheckin keeps
  // the original CHECKED_IN row (history is append-only) and records the reversal
  // as a CANCELLED row plus a reset of daily_status.<session>_done. Reading
  // checkin_logs alone therefore still saw a child whose boarding was cancelled as
  // "on the bus", and wrote a CHECKED_OUT row plus a checkout notification to the
  // parent of a child who never rode. Honour the state the void writer resets —
  // the same state the sibling path processCheckinAll reads. Only a session we
  // positively know was reset is excluded, so a day with no daily_status row
  // behaves exactly as before.
  const doneColumn = session === 'morning' ? 'ds.morning_done' : 'ds.evening_done';

  const [students] = await pool.query(
    `SELECT DISTINCT ci.student_id AS id
       FROM checkin_logs ci
      WHERE ci.vehicle_id = ? AND ci.session = ? AND ci.check_date = CURDATE()
        AND ci.status = 'CHECKED_IN'
        AND NOT EXISTS (
          SELECT 1 FROM checkin_logs co
           WHERE co.student_id = ci.student_id AND co.session = ci.session
             AND co.check_date = CURDATE() AND co.status = 'CHECKED_OUT')
        AND NOT EXISTS (
          SELECT 1 FROM daily_status ds
           WHERE ds.student_id = ci.student_id AND ds.check_date = ci.check_date
             AND ${doneColumn} = FALSE)`,
    [vehicleId, session]
  );

  return withDeadlockRetry(pool, beginCheckinTransaction, async conn => {
    const succeeded = [];
    const failed = [];
    for (const { id: studentId } of students) {
      const sp = `co_${studentId}`;
      try {
        await conn.query(`SAVEPOINT ${sp}`);
        const result = await _buildCheckinTransaction(conn, {
          userId, vehicleId, plateNo, studentId, session,
          status: 'CHECKED_OUT', termId, source,
        });
        await conn.query(`RELEASE SAVEPOINT ${sp}`);
        succeeded.push(result);
      } catch (err) {
        if (isDeadlock(err)) throw err;
        await conn.query(`ROLLBACK TO SAVEPOINT ${sp}`);
        failed.push({ student_id: studentId, error: err.message });
      }
    }
    return { succeeded, failed };
  });
}

// ─── getStatusToday ───────────────────────────────────────────────────────────

/**
 * Summary of today's check-in status for a vehicle.
 *
 * Also returns `current_session` resolved server-side using Bangkok time and
 * the configured DRIVER_SESSION_SWITCH_HOUR — this is the source of truth
 * that the frontend should use instead of relying solely on browser clock.
 */
async function getStatusToday(pool, vehicleId, { userId = null } = {}) {
  const [[summary]] = await pool.query(
    `SELECT
       COUNT(*)                                                         AS total,
       SUM(COALESCE(ds.morning_done, 0))                               AS morning_done,
       SUM(COALESCE(ds.evening_done, 0))                               AS evening_done,
       SUM(
         s.morning_enabled = TRUE
         AND COALESCE(ds.morning_done, 0) = 0
         AND NOT EXISTS (
           SELECT 1 FROM student_leaves sl
           WHERE sl.student_id = s.id AND sl.leave_date = CURDATE() AND sl.cancelled = FALSE
             AND (sl.session = 'morning' OR sl.session = 'both')
         )
       ) AS morning_pending,
       SUM(
         s.evening_enabled = TRUE
         AND COALESCE(ds.evening_done, 0) = 0
         AND NOT EXISTS (
           SELECT 1 FROM student_leaves sl
           WHERE sl.student_id = s.id AND sl.leave_date = CURDATE() AND sl.cancelled = FALSE
             AND (sl.session = 'evening' OR sl.session = 'both')
         )
       ) AS evening_pending
     FROM   students s
     LEFT JOIN daily_status ds
               ON ds.student_id = s.id AND ds.check_date = CURDATE()
     WHERE  s.vehicle_id = ?
       AND  s.is_deleted = FALSE`,
    [vehicleId]
  );

  // Recent activity log (last 20 entries today).
  // can_void (2026-11-13, driver "ยกเลิกรายการที่กดผิด"): only the caller's own
  // tap, still a live CHECKED_IN/CHECKED_OUT, and the LATEST row for that
  // pupil/session today — voiding an older row under a newer one would reset
  // the session state the newer row set. The void route re-checks vehicle
  // ownership and idempotency inside its transaction.
  const [recentRows] = await pool.query(
    `SELECT cl.id, cl.student_name, cl.session, cl.status, cl.checked_at,
            (cl.status IN ('CHECKED_IN', 'CHECKED_OUT')
             AND cl.checked_by = ?
             AND NOT EXISTS (SELECT 1 FROM checkin_logs c2
                              WHERE c2.student_id = cl.student_id AND c2.session = cl.session
                                AND c2.check_date = cl.check_date AND c2.id > cl.id)) AS can_void
     FROM   checkin_logs cl
     WHERE  cl.vehicle_id  = ?
       AND  cl.check_date  = CURDATE()
     ORDER BY cl.checked_at DESC, cl.id DESC
     LIMIT 20`,
    [userId, vehicleId]
  );
  const recent = (recentRows || []).map(r => ({ ...r, can_void: userId != null && !!Number(r.can_void) }));

  // Resolve current session server-side in Bangkok time (source of truth for frontend).
  // Uses DRIVER_SESSION_SWITCH_HOUR from env (default 12).
  const switchHour = env.app.driverSessionSwitchHour;
  const nowBangkok = new Date(
    new Date().toLocaleString('en-US', { timeZone: 'Asia/Bangkok' })
  );
  const current_session = nowBangkok.getHours() < switchHour ? 'morning' : 'evening';

  return { summary, recent, current_session, switch_hour: switchHour };
}

// ─── processSchoolOverride ────────────────────────────────────────────────────

/**
 * Phase 10.8B — school confirms attendance on behalf of the driver.
 *
 * Reuses `_buildCheckinTransaction` to write checkin_logs + daily_status +
 * notifications + audit-CREATE-checkin exactly like the driver path, then
 * appends one extra audit row (entity_type='checkin_override') carrying the
 * actor / reason / prior daily_status snapshot. checkin_logs.source stays
 * 'web' — override semantics live in the audit row.
 *
 * Caller (route handler) maps thrown errors to HTTP status via err.statusCode.
 */
async function processSchoolOverride(pool, {
  userId,
  userRole,
  userDisplayName,
  ipAddress,
  userAgent,
  schoolId,
  studentId,
  session,
  status = 'CHECKED_IN',
  reason,
}) {
  assertSession(session);
  if (!['CHECKED_IN', 'CHECKED_OUT'].includes(status)) {
    throw makeError("status must be 'CHECKED_IN' or 'CHECKED_OUT'", 400);
  }
  const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
  if (!trimmedReason) {
    throw makeError('กรุณาระบุเหตุผลการยืนยันแทน', 400);
  }
  if (trimmedReason.length > 500) {
    throw makeError('เหตุผลต้องไม่เกิน 500 ตัวอักษร', 400);
  }
  if (!schoolId) {
    throw makeError('ไม่พบข้อมูลโรงเรียน', 400);
  }

  // 1. Load student + vehicle plate (joined)
  const [[student]] = await pool.query(
    `SELECT s.id, s.school_id, s.vehicle_id, s.prefix, s.first_name, s.last_name,
            s.cid_hash, s.morning_enabled, s.evening_enabled, s.is_deleted,
            v.plate_no
     FROM   students s
     LEFT JOIN vehicles v ON v.id = s.vehicle_id
     WHERE  s.id = ?
     LIMIT  1`,
    [studentId]
  );
  if (!student || student.is_deleted || String(student.school_id) !== String(schoolId)) {
    throw makeError('ไม่พบนักเรียนในโรงเรียนนี้', 404);
  }
  if (session === 'morning' && !student.morning_enabled) {
    throw makeError('นักเรียนไม่ได้ใช้บริการรอบนี้', 400);
  }
  if (session === 'evening' && !student.evening_enabled) {
    throw makeError('นักเรียนไม่ได้ใช้บริการรอบนี้', 400);
  }
  if (!student.vehicle_id) {
    throw makeError('นักเรียนยังไม่ได้กำหนดรถรับ-ส่ง', 400);
  }

  // 2. Active non-cancelled leave for today + session
  const [[leaveHit]] = await pool.query(
    `SELECT id FROM student_leaves
     WHERE  student_id = ?
       AND  leave_date = CURDATE()
       AND  cancelled  = FALSE
       AND  (session = ? OR session = 'both')
     LIMIT 1`,
    [studentId, session]
  );
  if (leaveHit) {
    throw makeError('นักเรียนลาในรอบนี้ ไม่สามารถยืนยันแทนได้', 409);
  }

  // 3. Snapshot daily_status; reject if already done
  const [[prior]] = await pool.query(
    `SELECT morning_done, morning_ts, evening_done, evening_ts
     FROM   daily_status
     WHERE  check_date = CURDATE() AND student_id = ?
     LIMIT 1`,
    [studentId]
  );
  const priorDailyStatus = prior
    ? {
        morning_done: !!prior.morning_done,
        morning_ts:   prior.morning_ts ? new Date(prior.morning_ts).toISOString() : null,
        evening_done: !!prior.evening_done,
        evening_ts:   prior.evening_ts ? new Date(prior.evening_ts).toISOString() : null,
      }
    : { morning_done: false, morning_ts: null, evening_done: false, evening_ts: null };

  const sessionDoneKey = session === 'morning' ? 'morning_done' : 'evening_done';
  if (priorDailyStatus[sessionDoneKey]) {
    throw makeError('รอบนี้ได้รับการยืนยันแล้ว', 409);
  }

  // 4. Reuse driver transaction worker
  const conn = await pool.getConnection();
  await beginCheckinTransactionOrRelease(conn);
  try {
    const result = await _buildCheckinTransaction(conn, {
      userId,
      vehicleId: student.vehicle_id,
      plateNo:   student.plate_no || null,
      studentId: student.id,
      session,
      status,
      termId:    await getCurrentTerm(pool),
      source:    'web',
    });

    const studentName = `${student.first_name} ${student.last_name}`;
    const confirmedAt = new Date().toISOString();

    await logAudit({
      conn,
      userId,
      action:     'UPDATE',
      entityType: 'checkin_override',
      entityId:   String(student.id),
      oldValue:   priorDailyStatus,
      newValue: {
        school_id:                   schoolId,
        student_id:                  student.id,
        student_name:                studentName,
        vehicle_id:                  student.vehicle_id,
        plate_no:                    student.plate_no || null,
        session,
        status,
        reason:                      trimmedReason,
        confirmed_by_user_id:        userId,
        confirmed_by_role:           userRole || null,
        confirmed_by_display_name:   userDisplayName || null,
        override_checkin_log_id:     result.log_id,
        timestamp_utc:               confirmedAt,
      },
      ipAddress: ipAddress || null,
      userAgent: userAgent || null,
    });

    await conn.commit();
    return {
      checkin_log_id: result.log_id,
      student_id:     student.id,
      session,
      status,
      confirmed_at:   confirmedAt,
      confirmed_by:   userDisplayName || null,
      override:       true,
    };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

// ─── processSchoolOverrideAll ─────────────────────────────────────────────────

/**
 * School confirms a whole session on behalf of the driver, marking only the
 * exceptions.
 *
 * The single-student override (processSchoolOverride) required the school to
 * pick pupils one at a time, which does not match how the day actually works:
 * the driver ran the route and almost everyone boarded. The school knows the
 * short list of who did not. So the selection is inverted — the caller sends
 * `absentStudentIds`, and every other eligible pupil is confirmed present.
 *
 * Eligibility mirrors processCheckinAll (the driver's own bulk path) so the two
 * cannot disagree about who counts:
 *   - assigned to a vehicle
 *   - session enabled for that pupil
 *   - not already done for the session today
 *   - no active leave record for today + session
 * A pupil on recorded leave is therefore never confirmed present even if the
 * caller forgets to tick them — the leave record wins, matching the 409 the
 * single-student path raises.
 *
 * Transaction shape follows processCheckinAll: one pooled connection for the
 * whole batch (a per-pupil getConnection() thrashed the 10-slot pool at 07:00),
 * with a SAVEPOINT per pupil so one failure does not discard the rest.
 *
 * Each confirmed pupil gets the same checkin_override audit row the
 * single-student path writes, plus one batch-level row recording the whole
 * decision — including who was left out and why the school says so.
 */
async function processSchoolOverrideAll(pool, {
  userId,
  userRole,
  userDisplayName,
  ipAddress,
  userAgent,
  schoolId,
  session,
  status = 'CHECKED_IN',
  reason,
  absentStudentIds = [],
  gradeFilter = null,
}) {
  assertSession(session);
  if (!['CHECKED_IN', 'CHECKED_OUT'].includes(status)) {
    throw makeError("status must be 'CHECKED_IN' or 'CHECKED_OUT'", 400);
  }
  const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
  if (!trimmedReason) throw makeError('กรุณาระบุเหตุผลการยืนยันแทน', 400);
  if (trimmedReason.length > 500) throw makeError('เหตุผลต้องไม่เกิน 500 ตัวอักษร', 400);
  if (!schoolId) throw makeError('ไม่พบข้อมูลโรงเรียน', 400);

  // Absent ids arrive from a form; keep only positive integers so a malformed
  // entry cannot silently widen the set that gets confirmed present.
  const absentSet = new Set(
    (Array.isArray(absentStudentIds) ? absentStudentIds : [])
      .map(n => Number.parseInt(n, 10))
      .filter(n => Number.isInteger(n) && n > 0)
  );

  const sessionFilter = session === 'morning'
    ? 'AND s.morning_enabled = TRUE'
    : 'AND s.evening_enabled = TRUE';
  const doneColumn = session === 'morning' ? 'ds.morning_done' : 'ds.evening_done';
  // Tolerant grade match, not `= ?`. The route in front of this currently blocks
  // grade teachers outright, so gradeFilter is null today — but an exact match is
  // the bug gradeScopeCounts.test.js was written for (variant spellings like
  // 'ประถมศึกษาปีที่ 4' silently match nothing), and leaving it here would hand
  // that bug to whoever wires the parameter up later.
  const eqGrades = gradeFilter ? gradeEquivalents(gradeFilter) : null;
  const gradeAnd = eqGrades ? ` AND s.grade IN (${eqGrades.map(() => '?').join(',')})` : '';

  const params = [schoolId];
  if (eqGrades) params.push(...eqGrades);
  params.push(session);

  const [eligible] = await pool.query(
    `SELECT s.id, s.vehicle_id, s.first_name, s.last_name, v.plate_no
       FROM students s
       LEFT JOIN vehicles v ON v.id = s.vehicle_id
       LEFT JOIN daily_status ds
              ON ds.student_id = s.id AND ds.check_date = CURDATE()
      WHERE s.school_id = ?
        AND s.is_deleted = FALSE
        AND s.vehicle_id IS NOT NULL
        AND (${doneColumn} IS NULL OR ${doneColumn} = FALSE)
        ${sessionFilter}${gradeAnd}
        AND NOT EXISTS (
          SELECT 1 FROM student_leaves sl
           WHERE sl.student_id = s.id
             AND sl.leave_date = CURDATE()
             AND sl.cancelled = FALSE
             AND (sl.session = ? OR sl.session = 'both'))`,
    params
  );

  const toConfirm = eligible.filter(s => !absentSet.has(Number(s.id)));
  const skipped = eligible
    .filter(s => absentSet.has(Number(s.id)))
    .map(s => ({ student_id: s.id, reason: 'marked_absent' }));

  const succeeded = [];
  const failed = [];
  const confirmedAt = new Date().toISOString();
  const termId = await getCurrentTerm(pool);

  const conn = await pool.getConnection();
  try {
    await beginCheckinTransaction(conn);

    for (const student of toConfirm) {
      const sp = `sov_${student.id}`;
      try {
        await conn.query(`SAVEPOINT ${sp}`);

        const [[prior]] = await conn.query(
          `SELECT morning_done, morning_ts, evening_done, evening_ts
             FROM daily_status WHERE check_date = CURDATE() AND student_id = ? LIMIT 1`,
          [student.id]
        );
        const priorDailyStatus = prior
          ? {
            morning_done: !!prior.morning_done,
            morning_ts: prior.morning_ts ? new Date(prior.morning_ts).toISOString() : null,
            evening_done: !!prior.evening_done,
            evening_ts: prior.evening_ts ? new Date(prior.evening_ts).toISOString() : null,
          }
          : { morning_done: false, morning_ts: null, evening_done: false, evening_ts: null };

        const result = await _buildCheckinTransaction(conn, {
          userId,
          vehicleId: student.vehicle_id,
          plateNo: student.plate_no || null,
          studentId: student.id,
          session,
          status,
          termId,
          source: 'web',
        });

        await logAudit({
          conn,
          userId,
          action: 'UPDATE',
          entityType: 'checkin_override',
          entityId: String(student.id),
          oldValue: priorDailyStatus,
          newValue: {
            school_id: schoolId,
            student_id: student.id,
            student_name: `${student.first_name} ${student.last_name}`,
            vehicle_id: student.vehicle_id,
            plate_no: student.plate_no || null,
            session,
            status,
            reason: trimmedReason,
            confirmed_by_user_id: userId,
            confirmed_by_role: userRole || null,
            confirmed_by_display_name: userDisplayName || null,
            override_checkin_log_id: result.log_id,
            timestamp_utc: confirmedAt,
            batch: true,
          },
          ipAddress: ipAddress || null,
          userAgent: userAgent || null,
        });

        await conn.query(`RELEASE SAVEPOINT ${sp}`);
        succeeded.push({ student_id: student.id, checkin_log_id: result.log_id });
      } catch (err) {
        if (isDeadlock(err)) throw err;
        await conn.query(`ROLLBACK TO SAVEPOINT ${sp}`);
        failed.push({ student_id: student.id, error: err.message });
      }
    }

    // One row describing the whole decision. Without it the audit trail shows a
    // burst of individual confirmations with no record of who was deliberately
    // left out — which is the half a complaint would actually ask about.
    await logAudit({
      conn,
      userId,
      action: 'UPDATE',
      entityType: 'checkin_override_batch',
      entityId: String(schoolId),
      oldValue: null,
      newValue: {
        school_id: schoolId,
        session,
        status,
        reason: trimmedReason,
        grade_scope: gradeFilter || null,
        eligible_count: eligible.length,
        confirmed_count: succeeded.length,
        absent_marked_count: skipped.length,
        failed_count: failed.length,
        absent_student_ids: skipped.map(s => s.student_id),
        confirmed_by_user_id: userId,
        confirmed_by_role: userRole || null,
        confirmed_by_display_name: userDisplayName || null,
        timestamp_utc: confirmedAt,
      },
      ipAddress: ipAddress || null,
      userAgent: userAgent || null,
    });

    await conn.commit();
  } catch (err) {
    try { await conn.rollback(); } catch { /* swallow */ }
    throw err;
  } finally {
    conn.release();
  }

  return {
    session,
    status,
    eligible_count: eligible.length,
    confirmed_count: succeeded.length,
    absent_marked_count: skipped.length,
    failed_count: failed.length,
    confirmed_at: confirmedAt,
    confirmed_by: userDisplayName || null,
    succeeded,
    skipped,
    failed,
  };
}

// ─── getNoShowStudents (roadmap A — no-show; checkout-independent) ─────────────
// Students who SHOULD have boarded (assigned to a bus + session-enabled) but have
// NO CHECKED_IN for the day/session, excluding those on leave. Built on CHECKED_IN
// (reliably recorded ~90%+) so it is trustworthy even though checkout is not.
// AUD-004 — `gradeFilter` pins the result to one grade for a teacher sub-account.
// This read names children who did NOT board, with their classroom and bus, for any
// date the caller asks for; it is the most sensitive roster on the school router, so
// it follows the same grade boundary as every other /api/school read rather than
// being the one exception. Matched tolerantly (gradeEquivalents) because
// students.grade is stored inconsistently — an exact match would hide a teacher's
// own missing pupils, which is the failure that matters here.
async function getNoShowStudents(pool, { schoolId, session, date = null, gradeFilter = null }) {
  assertSession(session);
  const enabledCol = session === 'morning' ? 's.morning_enabled' : 's.evening_enabled';
  // CS5-01 (same root cause as processCheckoutAll): a CHECKED_IN row that was
  // voided still sits in checkin_logs, so a child whose boarding was cancelled
  // dropped out of the no-show list while GET /api/school/missing (which reads
  // daily_status) correctly listed them. Ignore a board whose session flag was
  // positively reset by the void.
  //
  // Known consequence, measured and documented in
  // docs/audit/core-scope-defect-hunt-2026-09-04.md §10.7: checkin_logs has no
  // column linking a CANCELLED row to the row it reverses, so "was this boarding
  // voided" has to be inferred from daily_status.<session>_done — and that one
  // flag covers BOTH the board and the drop-off. Voiding a CHECK-OUT therefore
  // resets it too, and this query then lists a pupil who demonstrably did board.
  // It goes away only when that linkage column exists (§10.4 option B).
  const doneCol = session === 'morning' ? 'ds.morning_done' : 'ds.evening_done';
  const eq = gradeFilter ? gradeEquivalents(gradeFilter) : null;
  const gradeAnd = eq ? ` AND s.grade IN (${eq.map(() => '?').join(',')})` : '';
  const [rows] = await pool.query(
    `SELECT s.id, s.prefix, s.first_name, s.last_name, s.grade, s.classroom, s.vehicle_id, v.plate_no
       FROM students s
       LEFT JOIN vehicles v ON v.id = s.vehicle_id AND v.is_deleted = FALSE
      WHERE s.school_id = ? AND s.is_deleted = FALSE${gradeAnd}
        AND ${enabledCol} = TRUE
        AND s.vehicle_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM checkin_logs ci
                         WHERE ci.student_id = s.id AND ci.session = ?
                           AND ci.check_date = COALESCE(?, CURDATE()) AND ci.status = 'CHECKED_IN'
                           AND NOT EXISTS (SELECT 1 FROM daily_status ds
                                            WHERE ds.student_id = ci.student_id
                                              AND ds.check_date = ci.check_date
                                              AND ${doneCol} = FALSE))
        AND NOT EXISTS (SELECT 1 FROM student_leaves sl
                         WHERE sl.student_id = s.id AND sl.leave_date = COALESCE(?, CURDATE())
                           AND sl.cancelled = FALSE AND (sl.session = ? OR sl.session = 'both'))
      ORDER BY s.grade, s.classroom, s.first_name`,
    eq ? [schoolId, ...eq, session, date, date, session]
       : [schoolId, session, date, date, session]
  );
  return rows;
}

// ─── voidCheckin (GOAL #6 — reverse a wrong check-in / check-out) ─────────────
//
// Writes a COMPENSATING checkin_logs row (status='CANCELLED') for the SAME
// student/session/check_date/vehicle as an existing log, then resets that
// session's daily_status flag (morning_done/evening_done → FALSE, *_ts → NULL).
// The original log is NEVER hard-deleted — history is preserved; the CANCELLED
// row is the audit-grade reversal record. Fully atomic (one transaction), the
// original row is locked FOR UPDATE, and ownership is enforced INSIDE the txn
// after the lock so concurrent callers can't race a stale scope check.
//
// scope:
//   { kind: 'admin' }              — no ownership constraint
//   { kind: 'driver', vehicleId }  — log.vehicle_id must equal vehicleId
//   { kind: 'school', schoolId }   — student.school_id must equal schoolId
async function voidCheckin(pool, {
  userId,
  userRole = null,
  userDisplayName = null,
  ipAddress = null,
  userAgent = null,
  logId,
  reason,
  scope = { kind: 'admin' },
  // When the voided row was not the only check for that session (e.g. the
  // driver boarded the child, then a teacher recorded the school arrival and
  // undoes it), keep the session "done" on the strength of the earlier row
  // instead of clearing it. Off by default so the existing void paths keep
  // their exact behaviour.
  restorePriorDone = false,
}) {
  const id = Number.parseInt(logId, 10);
  if (!Number.isInteger(id) || id <= 0) {
    throw makeError('logId ไม่ถูกต้อง', 400);
  }
  const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
  if (!trimmedReason) {
    throw makeError('กรุณาระบุเหตุผลการยกเลิกรายการ', 400);
  }
  if (trimmedReason.length > 500) {
    throw makeError('เหตุผลต้องไม่เกิน 500 ตัวอักษร', 400);
  }

  const conn = await pool.getConnection();
  await conn.beginTransaction();
  try {
    // 1. Lock the target log row FOR UPDATE.
    const [logs] = await conn.query(
      `SELECT id, term_id, vehicle_id, plate_no, student_id, cid_hash,
              student_name, session, status, check_date
         FROM checkin_logs
        WHERE id = ?
        FOR UPDATE`,
      [id]
    );
    if (!logs.length) {
      throw makeError('ไม่พบรายการเช็กอินที่ต้องการยกเลิก', 404);
    }
    const log = logs[0];

    // 1b. A CANCELLED row cannot itself be voided.
    if (log.status === 'CANCELLED') {
      throw makeError('รายการนี้เป็นรายการยกเลิกอยู่แล้ว', 409, 'ALREADY_CANCELLED');
    }
    if (!['CHECKED_IN', 'CHECKED_OUT'].includes(log.status)) {
      throw makeError('สถานะรายการนี้ไม่สามารถยกเลิกได้', 409);
    }

    // 2. Scope enforcement (inside the lock — authoritative).
    if (scope.kind === 'driver') {
      if (!scope.vehicleId || String(log.vehicle_id) !== String(scope.vehicleId)) {
        throw makeError('รายการนี้ไม่ใช่ของรถคุณ', 403);
      }
    } else if (scope.kind === 'school') {
      const [[stu]] = await conn.query(
        `SELECT school_id FROM students WHERE id = ? AND is_deleted = FALSE LIMIT 1`,
        [log.student_id]
      );
      if (!stu || String(stu.school_id) !== String(scope.schoolId)) {
        throw makeError('ไม่พบนักเรียนในโรงเรียนนี้', 404);
      }
      // Voiding changes the attendance record. Use the locked row's date,
      // after checking school ownership, even when only a log ID was supplied.
      if (userRole !== 'admin') {
        require('./backdatedAttendance.service').assertBackdateWindow(
          toBangkokDate(log.check_date), new Date(), { allowToday: true }
        );
      }
    }

    // 3. Idempotency: reject if a CANCELLED compensating row for this
    //    student/session/date was already written AFTER the target log.
    const [dupVoid] = await conn.query(
      `SELECT id FROM checkin_logs
        WHERE student_id = ? AND session = ? AND check_date = ?
          AND status = 'CANCELLED' AND id > ?
        LIMIT 1`,
      [log.student_id, log.session, log.check_date, log.id]
    );
    if (dupVoid.length) {
      throw makeError('รายการนี้ถูกยกเลิกไปแล้ว', 409, 'ALREADY_VOIDED');
    }

    // 4. Snapshot daily_status BEFORE reset (old_value for audit).
    const [[priorDs]] = await conn.query(
      `SELECT morning_done, morning_ts, evening_done, evening_ts
         FROM daily_status
        WHERE check_date = ? AND student_id = ?
        LIMIT 1`,
      [log.check_date, log.student_id]
    );

    // 5. Write the COMPENSATING checkin_logs row (status='CANCELLED').
    const [voidResult] = await conn.query(
      `INSERT INTO checkin_logs
         (term_id, vehicle_id, plate_no, student_id, cid_hash,
          student_name, session, status, check_date, checked_by, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'CANCELLED', ?, ?, ?)`,
      [log.term_id, log.vehicle_id, log.plate_no, log.student_id, log.cid_hash,
       log.student_name, log.session, log.check_date, userId, 'web']
    );

    // 6. Reset the matching daily_status session flag (only the row's session).
    const doneCol = log.session === 'morning' ? 'morning_done' : 'evening_done';
    const tsCol   = log.session === 'morning' ? 'morning_ts'   : 'evening_ts';
    let prior = null;
    if (restorePriorDone) {
      const [[p]] = await conn.query(
        `SELECT id, status, checked_at FROM checkin_logs
          WHERE student_id = ? AND session = ? AND check_date = ? AND id < ?
          ORDER BY id DESC LIMIT 1`,
        [log.student_id, log.session, log.check_date, log.id]
      );
      if (p && (p.status === 'CHECKED_IN' || p.status === 'CHECKED_OUT')) prior = p;
    }
    if (prior) {
      await conn.query(
        `UPDATE daily_status
            SET ${doneCol} = TRUE, ${tsCol} = ?
          WHERE check_date = ? AND student_id = ?`,
        [prior.checked_at, log.check_date, log.student_id]
      );
    } else {
      await conn.query(
        `UPDATE daily_status
            SET ${doneCol} = FALSE, ${tsCol} = NULL
          WHERE check_date = ? AND student_id = ?`,
        [log.check_date, log.student_id]
      );
    }

    // 7. Audit (DELETE = the business reversal). conn-scoped so it commits atomically.
    await logAudit({
      conn,
      userId,
      action:     'DELETE',
      entityType: 'checkin',
      entityId:   String(log.id),
      oldValue: {
        original_log_id: log.id,
        student_id:      log.student_id,
        student_name:    log.student_name,
        session:         log.session,
        status:          log.status,
        vehicle_id:      log.vehicle_id,
        check_date:      toBangkokDate(log.check_date),
        daily_status: priorDs
          ? { morning_done: !!priorDs.morning_done, evening_done: !!priorDs.evening_done }
          : null,
      },
      newValue: {
        action:               'void_checkin',
        compensating_log_id:  voidResult.insertId,
        status:               'CANCELLED',
        reason:               trimmedReason,
        voided_by_user_id:    userId,
        voided_by_role:       userRole,
        voided_by_display_name: userDisplayName,
        scope:                scope.kind,
      },
      ipAddress,
      userAgent,
    });

    await conn.commit();
    return {
      original_log_id:     log.id,
      compensating_log_id: voidResult.insertId,
      student_id:          log.student_id,
      student_name:        log.student_name,
      session:             log.session,
      voided_status:       log.status,
      status:              'CANCELLED',
    };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

// ─── Teacher check (term 2, phase 1) ──────────────────────────────────────────
//
// In the first phase, teachers record attendance themselves as ROUTINE work —
// not as an exception like /checkin-override (no reason, grade teachers allowed
// for their own grade). A teacher stands at the school, so they can only attest
// to what happens there:
//   morning → the child ARRIVED at school    → CHECKED_OUT (school drop-off)
//   evening → the child BOARDED to go home   → CHECKED_IN  (school boarding)
// Both set the session's daily_status flag, exactly like the driver's taps.
// Drivers may still check in their app; whoever records first counts, and the
// duplicate / transition guards in _buildCheckinTransaction keep a second tap
// from double-counting (a teacher's tap on an already-recorded child is skipped).

const TEACHER_STATUS = Object.freeze({ morning: 'CHECKED_OUT', evening: 'CHECKED_IN' });
const TEACHER_BATCH_MAX = 200;

function teacherStatusFor(session) {
  return TEACHER_STATUS[session] || null;
}

/**
 * Who may take back today's latest check from the teacher page.
 *  - the teacher's own tap (the teacher's status for that round), as before;
 *  - the user's own "ยืนยันแทนคนขับ" override, whichever status it recorded;
 *  - for a full-school account (no grade scope), any check a school account
 *    recorded today, so a wrong same-day override can be reversed from the UI
 *    (live QA swt-04). The void endpoint already allows exactly this for
 *    full-school accounts; only the page had no way to reach it.
 * A driver's check is never offered here.
 */
function canUndoSchoolCheck({ status, target, checkedBy, checkedByRole, userId, gradeFilter }) {
  if (!status || !['CHECKED_IN', 'CHECKED_OUT'].includes(status)) return false;
  const own = checkedBy != null && Number(checkedBy) === Number(userId);
  if (own && status === target) return true;
  if (checkedByRole !== 'school') return false;
  return own || !gradeFilter;
}

/**
 * Today's roster for the teacher check page: the school's riders (only the
 * teacher's own grade when gradeFilter is set), grouped by vehicle, each with
 * the latest check for `session` today and who recorded it.
 */
async function getTeacherRoster(pool, { schoolId, gradeFilter = null, session, userId }) {
  if (!teacherStatusFor(session)) throw makeError("session ต้องเป็น 'morning' หรือ 'evening'", 400);
  const enabledCol = session === 'morning' ? 's.morning_enabled' : 's.evening_enabled';
  const params = [session, schoolId];
  let gradeAnd = '';
  if (gradeFilter) {
    gradeAnd = ' AND s.grade IN (?)';
    params.push(gradeEquivalents(gradeFilter));
  }
  const [rows] = await pool.query(
    `SELECT s.id, s.prefix, s.first_name, s.last_name, s.grade, s.classroom,
            s.vehicle_id, v.plate_no,
            cl.id AS log_id, cl.status AS log_status, cl.checked_at, cl.checked_by,
            EXISTS(SELECT 1 FROM audit_logs a
                    WHERE a.entity_type = 'checkin_time' AND a.entity_id = CAST(cl.id AS CHAR) COLLATE utf8mb4_unicode_ci
                    LIMIT 1) AS time_edited,
            u.role AS checked_by_role, u.display_name AS checked_by_name,
            (sx.id IS NOT NULL) AS self_travel, sx.id AS self_id, sx.reported_by AS self_reported_by,
            sx.created_at AS self_recorded_at,
            EXISTS(SELECT 1 FROM audit_logs a
                    WHERE a.entity_type = 'self_travel_time' AND a.entity_id = CAST(sx.id AS CHAR) COLLATE utf8mb4_unicode_ci
                    LIMIT 1) AS self_time_edited,
            (SELECT CASE WHEN COUNT(*) = 0 THEN NULL
                         WHEN MAX(sl.session = 'both') = 1 THEN 'both'
                         WHEN COUNT(DISTINCT sl.session) > 1 THEN 'both'
                         ELSE MAX(sl.session) END
               FROM student_leaves sl
              WHERE sl.student_id = s.id AND sl.leave_date = CURDATE() AND sl.cancelled = FALSE AND sl.attendance_kind = 'LEAVE'
            ) AS leave_session,
            (SELECT MAX(sl.id) FROM student_leaves sl
              WHERE sl.student_id = s.id AND sl.leave_date = CURDATE() AND sl.cancelled = FALSE
                AND sl.attendance_kind = 'LEAVE' AND sl.session IN ('${session}', 'both')
            ) AS leave_id,
            (SELECT sl.reported_by FROM student_leaves sl
              WHERE sl.student_id = s.id AND sl.leave_date = CURDATE() AND sl.cancelled = FALSE
                AND sl.attendance_kind = 'LEAVE' AND sl.session IN ('${session}', 'both')
              ORDER BY sl.id DESC LIMIT 1
            ) AS leave_reported_by
       FROM students s
       LEFT JOIN vehicles v ON v.id = s.vehicle_id
       LEFT JOIN checkin_logs cl
              ON cl.id = (SELECT MAX(c2.id) FROM checkin_logs c2
                           WHERE c2.student_id = s.id AND c2.session = ?
                             AND c2.check_date = CURDATE())
       LEFT JOIN users u ON u.id = cl.checked_by
       LEFT JOIN student_leaves sx ON sx.student_id = s.id AND sx.leave_date = CURDATE()
         AND sx.cancelled = FALSE AND sx.attendance_kind = 'SELF' AND sx.session = '${session}'
      WHERE s.school_id = ? AND s.is_deleted = FALSE AND ${enabledCol} = TRUE${gradeAnd}
      ORDER BY v.plate_no IS NULL, v.plate_no, s.grade, s.classroom, s.first_name`,
    params
  );

  const target = teacherStatusFor(session);
  const byVehicle = new Map();
  for (const r of rows) {
    const key = r.vehicle_id || '__none';
    if (!byVehicle.has(key)) {
      byVehicle.set(key, { vehicle_id: r.vehicle_id || null, plate_no: r.plate_no || null, students: [] });
    }
    const onLeave = r.leave_session === 'both' || r.leave_session === session;
    const status = r.log_status && r.log_status !== 'CANCELLED' ? r.log_status : null;
    // "done" for the teacher = the thing the teacher attests to has been
    // recorded, or the session is already finished (evening drop-off at home).
    // A school account's morning CHECKED_IN is the "ยืนยันแทนคนขับ" override:
    // the school has confirmed the pupil came, and the dashboard already counts
    // it as done (daily_status.morning_done). A teacher tap in the morning is
    // CHECKED_OUT, so this only ever matches an override (live QA swt-05). A
    // driver's own morning boarding still waits for the teacher.
    const schoolWrite = !!status && r.checked_by_role === 'school';
    const done = !!status && (status === target || (session === 'evening' && status === 'CHECKED_OUT')
      || (session === 'morning' && status === 'CHECKED_IN' && schoolWrite));
    byVehicle.get(key).students.push({
      id: r.id,
      name: `${r.prefix || ''}${r.first_name} ${r.last_name}`.trim(),
      grade: r.grade,
      classroom: r.classroom,
      on_leave: onLeave,
      leave_session: r.leave_session || null,
      self_travel: !!r.self_travel,
      self_id: r.self_id || null,
      self_recorded_at: r.self_recorded_at || null,
      self_time_edited: !!r.self_time_edited,
      no_vehicle: !r.vehicle_id,
      own_check: !!status && r.checked_by != null && Number(r.checked_by) === Number(userId),
      status,
      done,
      checked_at: status ? r.checked_at : null,
      time_edited: status ? !!r.time_edited : false,
      checked_by_role: status ? r.checked_by_role || null : null,
      checked_by_name: status ? r.checked_by_name || null : null,
      // Only the teacher's own, still-current tap can be undone from this page.
      // A leave for this round or both rounds that this user
      // recorded can also be cancelled here — grade-teacher-03. A leave a parent,
      // driver or another account reported is not offered; DELETE
      // /school/leaves/:id enforces the same rule for grade teachers.
      can_undo: r.self_travel
        ? r.self_reported_by === userId
        : onLeave
          ? !!r.leave_id && r.leave_reported_by != null && Number(r.leave_reported_by) === Number(userId)
          : canUndoSchoolCheck({ status, target, checkedBy: r.checked_by, checkedByRole: r.checked_by_role, userId, gradeFilter }),
      log_id: status ? r.log_id : null,
      leave_id: onLeave && r.leave_id ? r.leave_id : null,
    });
  }
  return { session, target_status: target, vehicles: [...byVehicle.values()] };
}

/**
 * Record what the teacher saw for one or more students. Each student is its own
 * transaction (one failure never blocks the rest of the bus). Returns per-student
 * outcomes: 'ok' | 'already' | 'on_leave' | 'no_vehicle' | 'not_rider' | 'not_found'.
 */
async function processTeacherCheck(pool, {
  userId, userRole = null, userDisplayName = null, ipAddress = null, userAgent = null,
  schoolId, gradeFilter = null, session, studentIds,
}) {
  const status = teacherStatusFor(session);
  if (!status) throw makeError("session ต้องเป็น 'morning' หรือ 'evening'", 400);
  if (!schoolId) throw makeError('ไม่พบข้อมูลโรงเรียน', 400);
  const ids = [...new Set((Array.isArray(studentIds) ? studentIds : [])
    .map(x => Number.parseInt(x, 10)).filter(n => Number.isInteger(n) && n > 0))];
  if (!ids.length) throw makeError('กรุณาเลือกนักเรียน', 400);
  if (ids.length > TEACHER_BATCH_MAX) throw makeError(`เลือกได้ครั้งละไม่เกิน ${TEACHER_BATCH_MAX} คน`, 400);

  const params = [ids, schoolId];
  let gradeAnd = '';
  if (gradeFilter) {
    gradeAnd = ' AND s.grade IN (?)';
    params.push(gradeEquivalents(gradeFilter));
  }
  const [students] = await pool.query(
    `SELECT s.id, s.first_name, s.last_name, s.vehicle_id, v.plate_no,
            s.morning_enabled, s.evening_enabled
       FROM students s
       LEFT JOIN vehicles v ON v.id = s.vehicle_id
      WHERE s.id IN (?) AND s.school_id = ? AND s.is_deleted = FALSE${gradeAnd}`,
    params
  );
  const byId = new Map(students.map(s => [s.id, s]));
  const [leaves] = await pool.query(
    `SELECT student_id, attendance_kind FROM student_leaves
      WHERE student_id IN (?) AND leave_date = CURDATE() AND cancelled = FALSE
        AND session IN (?, 'both')`,
    [ids, session]
  );
  const selfTravelIds = new Set(leaves.filter(l => l.attendance_kind === 'SELF').map(l => l.student_id));
  const onLeave = new Set(leaves.filter(l => l.attendance_kind !== 'SELF').map(l => l.student_id));
  const termId = await getCurrentTerm(pool);

  const results = [];
  for (const id of ids) {
    const st = byId.get(id);
    // Outside the school or outside the teacher's grade looks the same as
    // "not found" — the response never confirms a student exists elsewhere.
    if (!st) { results.push({ student_id: id, result: 'not_found' }); continue; }
    const enabled = session === 'morning' ? st.morning_enabled : st.evening_enabled;
    if (!enabled) { results.push({ student_id: id, result: 'not_rider' }); continue; }
    if (!st.vehicle_id) { results.push({ student_id: id, result: 'no_vehicle' }); continue; }
    if (selfTravelIds.has(id)) { results.push({ student_id: id, result: 'self_travel' }); continue; }
    if (onLeave.has(id)) { results.push({ student_id: id, result: 'on_leave' }); continue; }

    const conn = await pool.getConnection();
    await beginCheckinTransactionOrRelease(conn);
    try {
      const scopeParams = [id, schoolId, st.vehicle_id];
      const lockedGrade = gradeFilter ? ' AND grade IN (?)' : '';
      if (gradeFilter) scopeParams.push(gradeEquivalents(gradeFilter));
      const [[current]] = await conn.query(
        `SELECT id,morning_enabled,evening_enabled FROM students WHERE id=? AND school_id=?
          AND vehicle_id=? AND is_deleted=FALSE${lockedGrade} FOR UPDATE`, scopeParams);
      if (!current) throw makeError('ไม่พบนักเรียนในขอบเขตปัจจุบัน', 404, 'SCOPE_CHANGED');
      if (!(session === 'morning' ? current.morning_enabled : current.evening_enabled)) throw makeError('ไม่ได้ใช้รถในรอบนี้', 409, 'NOT_RIDER');
      const r = await _buildCheckinTransaction(conn, {
        userId, vehicleId: st.vehicle_id, plateNo: st.plate_no || null,
        studentId: st.id, session, status, termId, source: 'web', refuseLeave: true,
      });
      await logAudit({
        conn, userId, action: 'CREATE', entityType: 'checkin_teacher', entityId: String(r.log_id),
        newValue: {
          school_id: schoolId, student_id: st.id, student_name: r.student_name,
          vehicle_id: st.vehicle_id, session, status, grade_scope: gradeFilter || null,
          recorded_by_user_id: userId, recorded_by_role: userRole, recorded_by_display_name: userDisplayName,
        },
        ipAddress, userAgent,
      });
      await conn.commit();
      results.push({ student_id: id, result: 'ok', log_id: r.log_id, checked_at: r.checked_at });
    } catch (err) {
      await conn.rollback();
      // 409 = already recorded (by the driver or another teacher) or the
      // session is already finished — first record wins, so it is a skip.
      if (err.errors?.some(item => item.code === 'SCOPE_CHANGED')) results.push({ student_id: id, result: 'not_found' });
      else if (err.errors?.some(item => item.code === 'NOT_RIDER')) results.push({ student_id: id, result: 'not_rider' });
      else if (err.errors?.some(item => item.code === 'SELF_TRAVEL')) results.push({ student_id: id, result: 'self_travel' });
      else if (err.errors?.some(item => item.code === 'ON_LEAVE')) results.push({ student_id: id, result: 'on_leave' });
      else if (err.statusCode === 409) results.push({ student_id: id, result: 'already' });
      else throw err;
    } finally {
      conn.release();
    }
  }
  const count = k => results.filter(r => r.result === k).length;
  return {
    session, status, results,
    recorded: count('ok'), already: count('already'),
    skipped: results.length - count('ok') - count('already'),
  };
}

/** Correct an explicitly bounded recorded event time without changing the event or sending another notification. */
async function correctTeacherCheckTime(pool, {
  userId, ipAddress = null, userAgent = null,
  schoolId, gradeFilter = null, logId, time, connection = null, expectedAt = null, expectedSession = null, checkDate = null,
}) {
  if (checkDate !== null) require('./backdatedAttendance.service').assertBackdateWindow(checkDate);
  const id = Number(logId);
  if (!Number.isSafeInteger(id) || id <= 0) throw makeError('logId ไม่ถูกต้อง', 400);
  if (typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    throw makeError('กรุณาระบุเวลาแบบ HH:mm', 400);
  }
  if (!schoolId) throw makeError('ไม่พบข้อมูลโรงเรียน', 400);

  const conn = connection || await pool.getConnection();
  if (!connection) await beginCheckinTransactionOrRelease(conn);
  try {
    // Take the student lock before the log lock, matching the check-in path.
    const [[candidate]] = await conn.query('SELECT student_id FROM checkin_logs WHERE id = ?', [id]);
    if (!candidate) throw makeError('ไม่พบรายการเช็กชื่อ', 404);
    const params = [candidate.student_id, schoolId];
    const gradeAnd = gradeFilter ? ' AND grade IN (?)' : '';
    if (gradeFilter) params.push(gradeEquivalents(gradeFilter));
    const [[student]] = await conn.query(
      `SELECT id FROM students WHERE id = ? AND school_id = ? AND is_deleted = FALSE${gradeAnd} FOR UPDATE`,
      params
    );
    if (!student) throw makeError('ไม่พบรายการเช็กชื่อในขอบเขตของคุณ', 404);

    const [[log]] = await conn.query(
      `SELECT id, student_id, session, status, checked_at,
              DATE_FORMAT(check_date, '%Y-%m-%d') AS check_date,
              DATE_FORMAT(checked_at, '%Y-%m-%d %H:%i:%s') AS old_local,
              DATE_FORMAT(checked_at, '%H:%i') AS old_time,
              check_date = CURDATE() AS is_today
         FROM checkin_logs WHERE id = ? FOR UPDATE`, [id]
    );
    if (!log || Number(log.student_id) !== Number(student.id)) throw makeError('ไม่พบรายการเช็กชื่อ', 404);
    if ((checkDate ? log.check_date !== checkDate : !Number(log.is_today)) || !['CHECKED_IN', 'CHECKED_OUT'].includes(log.status)) {
      throw makeError(checkDate ? 'รายการไม่ตรงกับวันที่ย้อนหลังที่เลือก' : 'แก้เวลาได้เฉพาะรายการเช็กชื่อของวันนี้', 409);
    }
    if ((expectedSession && log.session !== expectedSession) || (expectedAt && new Date(log.checked_at).getTime() !== new Date(expectedAt).getTime())) {
      throw makeError('รายการเปลี่ยนไปแล้ว กรุณาโหลดรายชื่อใหม่', 409);
    }
    const windowError = sessionTimeError(log.session, time);
    if (windowError) throw makeError(windowError, 400);
    const [[clock]] = await conn.query("SELECT TIME_FORMAT(CURTIME(), '%H:%i') AS now_hm");
    if (Number(log.is_today) && time > clock.now_hm) throw makeError('เวลาใหม่ต้องไม่อยู่ในอนาคต', 400);
    if (time === log.old_time) {
      if (!connection) await conn.commit();
      return { log_id: id, checked_at: log.checked_at, time_edited: false, unchanged: true };
    }

    const [laterVoids] = await conn.query(
      `SELECT id FROM checkin_logs WHERE student_id = ? AND session = ? AND check_date = ?
        AND status = 'CANCELLED' AND id > ? LIMIT 1`, [student.id, log.session, log.check_date, id]
    );
    if (laterVoids.length) throw makeError('รายการนี้ถูกยกเลิกแล้ว จึงแก้เวลาไม่ได้', 409);
    const [otherEvents] = await conn.query(
      `SELECT id, DATE_FORMAT(checked_at, '%H:%i') AS event_time FROM checkin_logs
        WHERE student_id = ? AND session = ? AND check_date = ?
          AND status IN ('CHECKED_IN', 'CHECKED_OUT') AND id <> ? ORDER BY id`,
      [student.id, log.session, log.check_date, id]
    );
    const previous = otherEvents.filter(event => Number(event.id) < id).at(-1);
    const next = otherEvents.find(event => Number(event.id) > id);
    if (expectedSession && next) throw makeError('มีรายการใหม่แล้ว กรุณาโหลดรายชื่อใหม่', 409);
    if ((previous && time < previous.event_time) || (next && time > next.event_time)) {
      const error = makeError('เวลาใหม่ต้องเรียงตามลำดับรับและส่งนักเรียน', 409);
      error.errors = [{ code: 'EVENT_TIME_ORDER', earliest_time: previous?.event_time || null, latest_time: next?.event_time || null }];
      throw error;
    }

    const nextLocal = `${log.check_date} ${time}:00`;
    await conn.query('UPDATE checkin_logs SET checked_at = ? WHERE id = ?', [nextLocal, id]);
    const [[latest]] = await conn.query(
      `SELECT id FROM checkin_logs WHERE student_id = ? AND session = ? AND check_date = ?
        ORDER BY id DESC LIMIT 1`, [student.id, log.session, log.check_date]
    );
    // The snapshot follows only the newest event, never an earlier boarding
    // that was followed by a separate drop-off event.
    if (Number(latest?.id) === id) {
      const col = log.session === 'morning' ? 'morning' : 'evening';
      await conn.query(
        `UPDATE daily_status SET ${col}_ts = ?
          WHERE check_date = ? AND student_id = ? AND ${col}_done = TRUE`,
        [nextLocal, log.check_date, student.id]
      );
    }
    await logAudit({
      conn, required: true, userId, action: 'UPDATE', entityType: 'checkin_time', entityId: String(id),
      oldValue: { checked_at_local: log.old_local, session: log.session, status: log.status },
      newValue: { checked_at_local: nextLocal, session: log.session, status: log.status },
      ipAddress, userAgent,
    });
    if (!connection) await conn.commit();
    return { log_id: id, checked_at: new Date(`${log.check_date}T${time}:00+07:00`).toISOString(), time_edited: true };
  } catch (err) {
    if (!connection) await conn.rollback();
    throw err;
  } finally {
    if (!connection) conn.release();
  }
}

/**
 * A teacher takes back their OWN tap from today (a mis-tap). Only the latest
 * check for that student/session, recorded by this user, with the teacher's
 * status, inside their school and grade. If the driver had recorded something
 * earlier in that session, the session stays done on the strength of it.
 */
async function undoTeacherCheck(pool, {
  userId, userRole = null, userDisplayName = null, ipAddress = null, userAgent = null,
  schoolId, gradeFilter = null, logId,
}) {
  const id = Number.parseInt(logId, 10);
  if (!Number.isInteger(id) || id <= 0) throw makeError('logId ไม่ถูกต้อง', 400);
  const params = [id, schoolId];
  let gradeAnd = '';
  if (gradeFilter) {
    gradeAnd = ' AND s.grade IN (?)';
    params.push(gradeEquivalents(gradeFilter));
  }
  const [[log]] = await pool.query(
    `SELECT cl.id, cl.student_id, cl.session, cl.status, cl.checked_by,
            (SELECT u.role FROM users u WHERE u.id = cl.checked_by) AS checked_by_role,
            cl.check_date = CURDATE() AS is_today,
            (SELECT MAX(c2.id) FROM checkin_logs c2
              WHERE c2.student_id = cl.student_id AND c2.session = cl.session
                AND c2.check_date = cl.check_date) AS latest_id
       FROM checkin_logs cl
       JOIN students s ON s.id = cl.student_id
      WHERE cl.id = ? AND s.school_id = ? AND s.is_deleted = FALSE${gradeAnd}`,
    params
  );
  if (!log) throw makeError('ไม่พบรายการที่ต้องการยกเลิก', 404);
  if (!canUndoSchoolCheck({
    status: log.status, target: teacherStatusFor(log.session), checkedBy: log.checked_by,
    checkedByRole: log.checked_by_role, userId, gradeFilter,
  })) {
    throw makeError(gradeFilter
      ? 'ยกเลิกได้เฉพาะรายการที่คุณบันทึกเอง'
      : 'ยกเลิกได้เฉพาะรายการที่บัญชีโรงเรียนบันทึก รายการของคนขับให้ติดต่อผู้ดูแลระบบ', 403);
  }
  const ownTap = Number(log.checked_by) === Number(userId) && log.status === teacherStatusFor(log.session);
  if (!Number(log.is_today)) throw makeError('ยกเลิกได้เฉพาะรายการของวันนี้', 409);
  if (Number(log.latest_id) !== Number(log.id)) {
    throw makeError('มีการบันทึกรายการใหม่ต่อจากนี้แล้ว จึงยกเลิกไม่ได้', 409);
  }
  return voidCheckin(pool, {
    userId, userRole, userDisplayName, ipAddress, userAgent,
    logId: id, reason: ownTap ? 'ครูยกเลิกรายการที่บันทึกผิด' : 'โรงเรียนยกเลิกรายการยืนยันแทนที่บันทึกผิด',
    scope: { kind: 'school', schoolId }, restorePriorDone: true,
  });
}

module.exports = {
  getDriverVehicle,
  resolveVehicleForEmergency,
  getRoster,
  processCheckin,
  processCheckout,
  processCheckinAll,
  processCheckoutAll,
  getStatusToday,
  getNoShowStudents,
  processSchoolOverride,
  processSchoolOverrideAll,
  voidCheckin,
  TEACHER_STATUS,
  getTeacherRoster,
  processTeacherCheck,
  correctTeacherCheckTime,
  undoTeacherCheck,
  canUndoSchoolCheck,
};
