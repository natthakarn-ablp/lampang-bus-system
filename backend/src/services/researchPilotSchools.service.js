'use strict';

// User-requested display list; not a certified population or official pilot mapping.
const PILOT_ROSTER = Object.freeze([
  {
    "id": "SCH0001",
    "listed_name": "โรงเรียนอนุบาลลำปางเขลางค์รัตน์อนุสรณ์",
    "name_confirmation_pending": false
  },
  {
    "id": "52010088",
    "listed_name": "โรงเรียนบ้านปงสนุก",
    "name_confirmation_pending": false
  },
  {
    "id": "52010110",
    "listed_name": "โรงเรียนอนุบาลแม่เมาะ",
    "name_confirmation_pending": true
  },
  {
    "id": "52010195",
    "listed_name": "โรงเรียนอนุบาลห้างฉัตร",
    "name_confirmation_pending": false
  },
  {
    "id": "52020186",
    "listed_name": "โรงเรียนอนุบาลสบปราบ",
    "name_confirmation_pending": false
  },
  {
    "id": "52020100",
    "listed_name": "โรงเรียนอนุบาลเถิน",
    "name_confirmation_pending": true
  },
  {
    "id": "52020046",
    "listed_name": "โรงเรียนอนุบาลเสริมงาม",
    "name_confirmation_pending": false
  },
  {
    "id": "52030001",
    "listed_name": "โรงเรียนอนุบาลแจ้ห่ม",
    "name_confirmation_pending": false
  },
  {
    "id": "52030081",
    "listed_name": "โรงเรียนอนุบาลวังเหนือ",
    "name_confirmation_pending": false
  },
  {
    "id": "52030035",
    "listed_name": "โรงเรียนทุ่งคาวิทยาคม",
    "name_confirmation_pending": true
  },
  {
    "id": "52030098",
    "listed_name": "โรงเรียนอนุบาลเมืองปาน",
    "name_confirmation_pending": true
  },
  {
    "id": "012010",
    "listed_name": "โรงเรียนเตรียมอุดมศึกษาพัฒนาการเขลางค์นคร",
    "name_confirmation_pending": false
  },
  {
    "id": "022004",
    "listed_name": "โรงเรียนเสริมงามวิทยา",
    "name_confirmation_pending": true
  },
  {
    "id": "012014",
    "listed_name": "โรงเรียนห้างฉัตรวิทยา",
    "name_confirmation_pending": false
  },
  {
    "id": "012009",
    "listed_name": "โรงเรียนสบจางวิทยา",
    "name_confirmation_pending": false
  },
  {
    "id": "012011",
    "listed_name": "โรงเรียนเสด็จวนชยางค์กูล",
    "name_confirmation_pending": true
  },
  {
    "id": "022002",
    "listed_name": "โรงเรียนสบปราบพิทยาคม",
    "name_confirmation_pending": false
  },
  {
    "id": "012007",
    "listed_name": "โรงเรียนแม่เมาะวิทยา",
    "name_confirmation_pending": false
  },
  {
    "id": "1152100002",
    "listed_name": "โรงเรียนพินิจวิทยา",
    "name_confirmation_pending": false
  },
  {
    "id": "1152100017",
    "listed_name": "โรงเรียนประทานพรภักดี นครลำปาง",
    "name_confirmation_pending": false
  },
  {
    "id": "1152100006",
    "listed_name": "โรงเรียนลำปางวิทยา",
    "name_confirmation_pending": false
  },
  {
    "id": "1152100004",
    "listed_name": "โรงเรียนวิชชานารี",
    "name_confirmation_pending": false
  },
  {
    "id": "1152100011",
    "listed_name": "โรงเรียนอรุโณทัย",
    "name_confirmation_pending": false
  }
].map(row => Object.freeze(row)));

const normalized = name => String(name || '').normalize('NFC').replace(/^โรงเรียน/, '').replace(/\s+/g, '');
function number(value) {
  const n = Number(value);
  if (value == null || value === '' || !Number.isSafeInteger(n) || n < 0) throw Error('Invalid pilot aggregate');
  return n;
}

async function getPilotSchoolContext(db, { from, to, affiliationId }) {
  const ids = PILOT_ROSTER.map(row => row.id);
  const [rows] = await db.query(`WITH current_pupils AS (
      SELECT id, school_id, vehicle_id, morning_enabled, evening_enabled FROM students
      WHERE is_deleted = FALSE AND school_id IN (?)
    ), history AS (
      SELECT cl.student_id, cl.check_date FROM checkin_logs cl JOIN current_pupils p ON p.id = cl.student_id
      WHERE cl.status IN ('CHECKED_IN','CHECKED_OUT') AND cl.check_date BETWEEN ? AND ?
      UNION SELECT cl.student_id, cl.check_date FROM checkin_logs_archive cl JOIN current_pupils p ON p.id = cl.student_id
      WHERE cl.status IN ('CHECKED_IN','CHECKED_OUT') AND cl.check_date BETWEEN ? AND ?
    ), activity AS (
      SELECT p.school_id, DATE_FORMAT(MAX(h.check_date), '%Y-%m-%d') last_bus_activity
      FROM history h JOIN current_pupils p ON p.id = h.student_id GROUP BY p.school_id
    ), retained AS (
      SELECT p.school_id, DATE_FORMAT(MAX(ds.check_date), '%Y-%m-%d') last_retained_bus
      FROM daily_status ds JOIN current_pupils p ON p.id = ds.student_id
      WHERE (ds.morning_done = TRUE OR ds.evening_done = TRUE) AND ds.check_date BETWEEN ? AND ? GROUP BY p.school_id
    ), others AS (
      SELECT p.school_id, DATE_FORMAT(MAX(sl.leave_date), '%Y-%m-%d') last_self_leave
      FROM student_leaves sl JOIN current_pupils p ON p.id = sl.student_id
      WHERE sl.cancelled = FALSE AND sl.attendance_kind IN ('SELF','LEAVE') AND sl.leave_date BETWEEN ? AND ?
        AND ((sl.session IN ('morning','both') AND COALESCE(sl.morning_enabled_snapshot, p.morning_enabled) = TRUE)
          OR (sl.session IN ('evening','both') AND COALESCE(sl.evening_enabled_snapshot, p.evening_enabled) = TRUE))
      GROUP BY p.school_id
    ), counts AS (
      SELECT p.school_id, COUNT(*) students, COUNT(DISTINCT v.id) vehicles FROM current_pupils p
      LEFT JOIN vehicles v ON v.id = p.vehicle_id AND v.is_deleted = FALSE GROUP BY p.school_id
    ) SELECT sc.id, sc.name, sc.affiliation_id, sc.is_deleted, af.name affiliation_name,
      COALESCE(c.students, 0) students, COALESCE(c.vehicles, 0) vehicles,
      a.last_bus_activity, r.last_retained_bus, o.last_self_leave
    FROM schools sc LEFT JOIN affiliations af ON af.id = sc.affiliation_id
    LEFT JOIN counts c ON c.school_id = sc.id LEFT JOIN activity a ON a.school_id = sc.id
    LEFT JOIN retained r ON r.school_id = sc.id LEFT JOIN others o ON o.school_id = sc.id
    WHERE sc.id IN (?)`, [ids, from, to, from, to, from, to, from, to, ids]);
  const result = PILOT_ROSTER.map(entry => {
    const row = rows.find(r => String(r.id) === entry.id);
    const available = !!row && Number(row.is_deleted) === 0;
    const lastBus = available ? row.last_bus_activity || null : null;
    const lastRetained = available ? row.last_retained_bus || null : null;
    const lastOther = available ? row.last_self_leave || null : null;
    return {
      id: entry.id, listed_name: entry.listed_name, system_name: row?.name == null ? null : String(row.name),
      name_confirmation_pending: entry.name_confirmation_pending || !available || normalized(entry.listed_name) !== normalized(row?.name),
      affiliation_id: row?.affiliation_id == null ? null : String(row.affiliation_id),
      affiliation_name: row?.affiliation_name == null ? null : String(row.affiliation_name),
      registry_state: !row ? 'NOT_FOUND' : available ? 'ACTIVE' : 'DELETED',
      students: available ? number(row.students) : null, vehicles: available ? number(row.vehicles) : null,
      last_bus_activity: lastBus, last_retained_bus: lastRetained, last_self_leave: lastOther,
      attendance_state: !available ? 'UNVERIFIED' : lastRetained ? 'RETAINED_BUS'
        : lastBus ? 'BUS_HISTORY' : lastOther ? 'SELF_LEAVE_ONLY' : 'NO_RECORD_FOUND',
    };
  }).filter(row => !affiliationId || row.affiliation_id === affiliationId);
  return { roster_size: PILOT_ROSTER.length, official_registry_verified: false, rows: result };
}

module.exports = { PILOT_ROSTER, getPilotSchoolContext };

