'use strict';

const { isCalendarDate } = require('../utils/calendarDate');
const { todayBangkok } = require('../utils/thaiTime');
const { weeklyCalendar } = require('./researchContextSummary');
const { getPilotSchoolContext } = require('./researchPilotSchools.service');

const KICKOFF = '2026-09-22';
// Working exclusions only, never a definition of the thesis population.
const TEST_SCHOOLS = Object.freeze(['1234567890', 'SCH0002', '9990000001', '__UATSCH']);
const CASE_TYPES = ['POLICY_PROPOSAL', 'SERVICE_ISSUE', 'SAFETY_CONCERN', 'DATA_QUALITY', 'RESOURCE_REQUEST', 'OTHER'];
const CASE_STATUSES = ['SUBMITTED', 'ACKNOWLEDGED', 'IN_CONSULTATION', 'DECIDED', 'ASSIGNED', 'COMPLETED', 'CLOSED', 'WITHDRAWN'];

function invalid(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function parseFilters(query, today = todayBangkok()) {
  if (Object.keys(query).some(key => !['from', 'to', 'affiliation_id'].includes(key))) {
    throw invalid('ตัวกรองไม่ถูกต้อง รองรับเฉพาะช่วงวันเดินทางและสังกัด');
  }
  const from = query.from === undefined ? KICKOFF : query.from;
  const to = query.to === undefined ? today : query.to;
  const affiliationId = query.affiliation_id === undefined || query.affiliation_id === '' ? null : query.affiliation_id;
  if (!isCalendarDate(from) || !isCalendarDate(to) || from < KICKOFF || from > to || to > today) {
    throw invalid('กรุณาระบุวันตั้งแต่ 22 กันยายน 2569 ถึงวันนี้ โดยวันเริ่มต้นไม่เกินวันสิ้นสุด');
  }
  if ((Date.parse(to) - Date.parse(from)) / 86400000 >= 366) {
    throw invalid('กรุณาเลือกช่วงข้อมูลไม่เกิน 366 วัน');
  }
  if (affiliationId !== null && (typeof affiliationId !== 'string' || !/^[A-Za-z0-9_-]{1,20}$/.test(affiliationId))) {
    throw invalid('รหัสสังกัดไม่ถูกต้อง');
  }
  return { from, to, affiliationId };
}

function count(value) {
  if (value === null || value === undefined || value === '') throw new Error('Missing aggregate count');
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) throw new Error('Invalid aggregate count');
  return number;
}

function bangkokEpoch(date, extraDays = 0) {
  return Date.parse(`${date}T00:00:00+07:00`) / 1000 + extraDays * 86400;
}

/** SELECT-only preview. No raw pupil/driver/parent/case rows leave this service.
 * Current school/vehicle links are explicitly NOT historical cutoff snapshots.
 * It does not use or activate the old pre/post research protocol.
 */
async function getResearchContext(db, filters) {
  const { from, to, affiliationId } = filters;
  const schoolScope = 'sc.is_deleted = FALSE AND sc.id NOT IN (?) AND (? IS NULL OR sc.affiliation_id = ?)';
  const scopeArgs = () => [TEST_SCHOOLS, affiliationId, affiliationId];
  const rangeArgs = () => [from, to];
  const read = async (sql, args = []) => {
    if (!/^\s*(SELECT|WITH)\b/i.test(sql)) throw new Error('Read-only query required');
    return (await db.query(sql, args))[0];
  };
  const affiliations = (await read('SELECT id, name FROM affiliations ORDER BY id'))
    .map(row => ({ id: String(row.id), name: String(row.name) }));
  if (affiliationId && !affiliations.some(row => row.id === affiliationId)) throw invalid('ไม่พบสังกัดที่เลือก');

  const [schools] = await read(`SELECT COUNT(*) total FROM schools sc WHERE ${schoolScope}`, scopeArgs());
  const [students] = await read(`SELECT COUNT(*) total,
      COALESCE(SUM(s.vehicle_id IS NULL OR s.vehicle_id = ''), 0) without_vehicle,
      COALESCE(SUM(s.vehicle_id IS NOT NULL AND s.vehicle_id <> '' AND v.id IS NULL), 0) unavailable_vehicle,
      COUNT(DISTINCT v.id) vehicles
    FROM students s JOIN schools sc ON sc.id = s.school_id
    LEFT JOIN vehicles v ON v.id = s.vehicle_id AND v.is_deleted = FALSE
    WHERE s.is_deleted = FALSE AND ${schoolScope}`, scopeArgs());
  const [drivers] = await read(`SELECT COUNT(DISTINCT d.id) total
    FROM drivers d JOIN driver_vehicle_assignments a ON a.driver_id = d.id AND a.is_active = TRUE
    JOIN vehicles v ON v.id = a.vehicle_id AND v.is_deleted = FALSE
    WHERE d.is_deleted = FALSE AND EXISTS (
      SELECT 1 FROM students s JOIN schools sc ON sc.id = s.school_id
      WHERE s.vehicle_id = v.id AND s.is_deleted = FALSE AND ${schoolScope})`, scopeArgs());
  const [parents] = await read(`SELECT COUNT(DISTINCT p.id) total
    FROM parents p JOIN parent_student ps ON ps.parent_id = p.id AND ps.approved = TRUE
    JOIN students s ON s.id = ps.student_id JOIN schools sc ON sc.id = s.school_id
    WHERE p.is_deleted = FALSE AND s.is_deleted = FALSE AND ${schoolScope}`, scopeArgs());

  // Daily status honours compensating cancellations. Historical CHECKED_* logs
  // alone would count voided records as current BUS and invent conflicts.
  const weeklyRows = await read(`WITH events AS (
    SELECT student_id, check_date dt, 'morning' session, 1 bus, 0 self, 0 leave_flag
      FROM daily_status WHERE morning_done = TRUE AND check_date BETWEEN ? AND ?
    UNION ALL SELECT student_id, check_date, 'evening', 1, 0, 0
      FROM daily_status WHERE evening_done = TRUE AND check_date BETWEEN ? AND ?
    UNION ALL SELECT sl.student_id, sl.leave_date, 'morning', 0, sl.attendance_kind = 'SELF', sl.attendance_kind = 'LEAVE'
      FROM student_leaves sl JOIN students s ON s.id = sl.student_id
      WHERE sl.cancelled = FALSE AND sl.session IN ('morning','both')
      AND COALESCE(sl.morning_enabled_snapshot, s.morning_enabled) = TRUE AND sl.leave_date BETWEEN ? AND ?
    UNION ALL SELECT sl.student_id, sl.leave_date, 'evening', 0, sl.attendance_kind = 'SELF', sl.attendance_kind = 'LEAVE'
      FROM student_leaves sl JOIN students s ON s.id = sl.student_id
      WHERE sl.cancelled = FALSE AND sl.session IN ('evening','both')
      AND COALESCE(sl.evening_enabled_snapshot, s.evening_enabled) = TRUE AND sl.leave_date BETWEEN ? AND ?
    ), slots AS (
      SELECT student_id, dt, session, MAX(bus) bus, MAX(self) self, MAX(leave_flag) leave_flag
      FROM events GROUP BY student_id, dt, session
    ) SELECT DATE_FORMAT(DATE_SUB(e.dt, INTERVAL WEEKDAY(e.dt) DAY), '%Y-%m-%d') week_start, e.session,
      COUNT(DISTINCT sc.id) schools_with_activity,
      COUNT(DISTINCT CASE WHEN e.bus = 1 AND e.self = 0 AND e.leave_flag = 0 THEN sc.id END) schools_with_bus,
      SUM(e.bus = 1 AND e.self = 0 AND e.leave_flag = 0) bus,
      SUM(e.bus = 0 AND e.self = 1 AND e.leave_flag = 0) self,
      SUM(e.bus = 0 AND e.self = 0 AND e.leave_flag = 1) leave_count,
      SUM(e.bus + e.self + e.leave_flag > 1) conflict
    FROM slots e JOIN students s ON s.id = e.student_id JOIN schools sc ON sc.id = s.school_id
    WHERE s.is_deleted = FALSE AND ${schoolScope}
    GROUP BY week_start, e.session ORDER BY week_start, e.session`,
  [...rangeArgs(), ...rangeArgs(), ...rangeArgs(), ...rangeArgs(), ...scopeArgs()]);
  const weekly = weeklyRows.map(row => ({
    week_start: String(row.week_start), session: row.session === 'morning' ? 'morning' : 'evening',
    schools_with_activity: count(row.schools_with_activity), schools_with_bus: count(row.schools_with_bus),
    bus: count(row.bus), self: count(row.self), leave: count(row.leave_count), conflict: count(row.conflict),
  }));
  const [coverage] = await read(`SELECT DATE_FORMAT(MIN(ds.check_date), '%Y-%m-%d') first_date,
      DATE_FORMAT(MAX(ds.check_date), '%Y-%m-%d') last_date
    FROM daily_status ds JOIN students s ON s.id = ds.student_id JOIN schools sc ON sc.id = s.school_id
    WHERE s.is_deleted = FALSE AND ${schoolScope}`, scopeArgs());

  const [emergencies] = await read(`SELECT COUNT(*) total FROM emergency_logs el
    WHERE el.is_deleted = FALSE AND el.reported_at >= FROM_UNIXTIME(?) AND el.reported_at < FROM_UNIXTIME(?)
    AND EXISTS (SELECT 1 FROM students s JOIN schools sc ON sc.id = s.school_id
      WHERE s.vehicle_id = el.vehicle_id AND s.is_deleted = FALSE AND ${schoolScope})`,
  [bangkokEpoch(from), bangkokEpoch(to, 1), ...scopeArgs()]);
  const caseRows = await read(`SELECT pc.case_type, pc.status, COUNT(*) total FROM participation_cases pc
    WHERE pc.created_at >= FROM_UNIXTIME(?) AND pc.created_at < FROM_UNIXTIME(?) AND (
      (pc.scope_type = 'SCHOOL' AND EXISTS (SELECT 1 FROM schools sc WHERE sc.id = pc.scope_id AND ${schoolScope}))
      OR (pc.scope_type = 'AFFILIATION' AND EXISTS (SELECT 1 FROM affiliations af WHERE af.id = pc.scope_id)
          AND (? IS NULL OR pc.scope_id = ?))
      OR (? IS NULL AND pc.scope_type IN ('PROVINCE','TRANSPORT')))
    GROUP BY pc.case_type, pc.status ORDER BY pc.case_type, pc.status`,
  [bangkokEpoch(from), bangkokEpoch(to, 1), ...scopeArgs(), affiliationId, affiliationId, affiliationId]);
  const cases = caseRows.map(row => ({
    type: CASE_TYPES.includes(row.case_type) ? row.case_type : 'UNKNOWN',
    status: CASE_STATUSES.includes(row.status) ? row.status : 'UNKNOWN', total: count(row.total),
  }));
  const affiliationRows = await read(`SELECT sc.affiliation_id, COUNT(DISTINCT sc.id) schools,
      COUNT(DISTINCT s.id) students,
      COALESCE(SUM(s.id IS NOT NULL AND (s.vehicle_id IS NULL OR s.vehicle_id = '')), 0) without_vehicle,
      COUNT(DISTINCT v.id) vehicles, COUNT(DISTINCT CASE WHEN s.id IS NOT NULL THEN sc.id END) schools_with_students
    FROM schools sc LEFT JOIN students s ON s.school_id = sc.id AND s.is_deleted = FALSE
    LEFT JOIN vehicles v ON v.id = s.vehicle_id AND v.is_deleted = FALSE
    WHERE ${schoolScope} GROUP BY sc.affiliation_id ORDER BY sc.affiliation_id`, scopeArgs());
  const byAffiliation = affiliationRows.map(row => ({
    affiliation_id: row.affiliation_id == null ? null : String(row.affiliation_id),
    name: affiliations.find(a => a.id === String(row.affiliation_id))?.name || 'ไม่ระบุหรือไม่พบสังกัดในทะเบียน',
    schools: count(row.schools), schools_with_students: count(row.schools_with_students),
    students: count(row.students), without_vehicle: count(row.without_vehicle), vehicles: count(row.vehicles),
  }));
  // Reuse the existing verification precedence: latest finalized shared attempt,
  // then legacy inspection only when there is no finalized shared attempt.
  const vehicleRows = await read(`WITH shared AS (
      SELECT a.vehicle_id, ia.result, ia.expiry_date,
        ROW_NUMBER() OVER (PARTITION BY a.vehicle_id ORDER BY ia.inspection_date DESC, ia.finalized_at DESC, ia.id DESC) rn
      FROM inspection_attempts ia JOIN vehicle_inspection_applications a ON a.id = ia.application_id
      WHERE ia.result <> 'IN_PROGRESS' AND ia.finalized_at IS NOT NULL
    ), legacy AS (
      SELECT vehicle_id, result, expiry_date,
        ROW_NUMBER() OVER (PARTITION BY vehicle_id ORDER BY inspection_date DESC, id DESC) rn FROM vehicle_inspections
    ), scoped AS (
      SELECT CASE WHEN v.vehicle_type IN ('รถตู้','รถสองแถว','รถบัส','อื่นๆ') THEN v.vehicle_type ELSE 'UNCLASSIFIED' END type,
        v.insurance_expiry,
        CASE WHEN sh.vehicle_id IS NOT NULL THEN sh.result ELSE le.result END inspection_result,
        CASE WHEN sh.vehicle_id IS NOT NULL THEN sh.expiry_date ELSE le.expiry_date END inspection_expiry
      FROM vehicles v LEFT JOIN shared sh ON sh.vehicle_id = v.id AND sh.rn = 1
      LEFT JOIN legacy le ON le.vehicle_id = v.id AND le.rn = 1
      WHERE v.is_deleted = FALSE AND EXISTS (SELECT 1 FROM students s JOIN schools sc ON sc.id = s.school_id
        WHERE s.vehicle_id = v.id AND s.is_deleted = FALSE AND ${schoolScope})
    ) SELECT type,
      CASE WHEN insurance_expiry IS NULL THEN 'UNKNOWN' WHEN insurance_expiry >= ? THEN 'DATE_NOT_EXPIRED' ELSE 'DATE_EXPIRED' END insurance,
      CASE WHEN inspection_result IS NULL THEN 'UNKNOWN' WHEN inspection_result <> 'PASSED' THEN 'NOT_PASSED'
        WHEN inspection_expiry IS NULL THEN 'UNKNOWN' WHEN inspection_expiry >= ? THEN 'PASSED_NOT_EXPIRED' ELSE 'PASSED_EXPIRED' END inspection,
      COUNT(*) total FROM scoped GROUP BY type, insurance, inspection ORDER BY type, insurance, inspection`,
  [...scopeArgs(), todayBangkok(), todayBangkok()]);
  const vehicleGroups = vehicleRows.map(row => ({
    type: ['รถตู้', 'รถสองแถว', 'รถบัส', 'อื่นๆ'].includes(row.type) ? row.type : 'UNCLASSIFIED',
    insurance: ['DATE_NOT_EXPIRED', 'DATE_EXPIRED'].includes(row.insurance) ? row.insurance : 'UNKNOWN',
    inspection: ['PASSED_NOT_EXPIRED', 'PASSED_EXPIRED', 'NOT_PASSED'].includes(row.inspection) ? row.inspection : 'UNKNOWN',
    total: count(row.total),
  }));
  const [leaveCoverage] = await read(`SELECT DATE_FORMAT(MIN(sl.leave_date), '%Y-%m-%d') first_date,
      DATE_FORMAT(MAX(sl.leave_date), '%Y-%m-%d') last_date
    FROM student_leaves sl JOIN students s ON s.id = sl.student_id JOIN schools sc ON sc.id = s.school_id
    WHERE sl.cancelled = FALSE AND s.is_deleted = FALSE AND ${schoolScope}`, scopeArgs());
  const attendance = { bus: 0, self: 0, leave: 0, conflict: 0 };
  for (const row of weekly) for (const key of Object.keys(attendance)) attendance[key] += row[key];
  // No stored BUS-status source is not evidence of zero bus journeys.
  if (!coverage?.first_date || to < coverage.first_date || from > coverage.last_date) {
    if (!attendance.bus) attendance.bus = null;
    if (!attendance.conflict) attendance.conflict = null;
    for (const row of weekly) {
      row.bus = null;
      row.schools_with_bus = null;
      if (!row.conflict) row.conflict = null;
    }
  }

  const pilotSchools = await getPilotSchoolContext(db, filters);

  return {
    observed_at: new Date().toISOString(), from, to, affiliation_id: affiliationId, affiliations,
    formal_c4_ready: false, cutoff_verified: false, population_verified: false,
    current: { schools: count(schools?.total), students: count(students?.total),
      without_vehicle: count(students?.without_vehicle), unavailable_vehicle: count(students?.unavailable_vehicle),
      vehicles: count(students?.vehicles), driver_profiles: count(drivers?.total), parent_profiles: count(parents?.total) },
    attendance, weekly: weeklyCalendar(weekly, { from, to, coverage }),
    by_affiliation: byAffiliation,
    vehicle_groups: vehicleGroups,
    vehicle_as_of: todayBangkok(),
    pilot_schools: pilotSchools,
    status_coverage: { first_date: coverage?.first_date || null, last_date: coverage?.last_date || null },
    leave_coverage: { first_date: leaveCoverage?.first_date || null, last_date: leaveCoverage?.last_date || null },
    emergencies: { linked_vehicle_total: count(emergencies?.total), classification_verified: false },
    participation: { total: cases.reduce((sum, row) => sum + row.total, 0), groups: cases },
  };
}

module.exports = { KICKOFF, TEST_SCHOOLS, parseFilters, getResearchContext };
