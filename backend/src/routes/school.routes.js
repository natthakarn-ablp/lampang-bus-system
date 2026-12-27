'use strict';

const express = require('express');
const multer  = require('multer');
const { multipartLimits } = require('../utils/multipartLimits');
const path    = require('path');
const fs      = require('fs');
const ExcelJS = require('exceljs');
const router  = express.Router();
const { authenticate } = require('../middleware/auth');
const { requireRole } = require('../middleware/roleGuard');
const { sendSuccess, sendError } = require('../utils/response');
const { isCalendarDate } = require('../utils/calendarDate');
const { readIdParam } = require('../utils/pathParams');
const { pool } = require('../config/database');
const { logAudit } = require('../utils/audit');
const { auditExportBeforeSend } = require('../utils/exportAudit');
const env     = require('../config/env');
const { getCurrentTermCachedSync } = require('../services/term.service');
const { importExportLimiter, exportFormatLimiter } = require('../middleware/rateLimiters');
const schoolSvc = require('../services/school.service');
const leaveSvc = require('../services/leave.service');
const { classifyStudentImport } = require('../utils/studentImport');
const { isOle2, isAllowedImport } = require('../utils/fileType');
const { decodeCsvBuffer } = require('../utils/readCsvWithEncoding');
const { parseCsvRecords } = require('../utils/csv');
const { readWorkbookSafely } = require('../utils/xlsxPreflight');
const rosterReqSvc = require('../services/rosterRequest.service');
const ppSvc = require('../services/pickupPoint.service');
const vllSvc = require('../services/vehicleLocation.service');
const { makeTrackHandlers } = require('./vehicleTrackHandlers');
const { trackingInfo } = require('../utils/gpsTrackingWindow');
const checkinSvc = require('../services/checkin.service');
const tripSvc = require('../services/vehicleTrip.service');
const homeroomSvc = require('../services/homeroom.service');
const { consumePolicyAction } = require('../utils/policyActionEvidence');

/**
 * Minimal RFC 4180 CSV parser — handles quoted fields with embedded commas
 * and escaped double-quotes ("" inside a quoted field). Replaces the old
 * split(',') which broke on any field containing a comma.
 * @param {string} text
 * @returns {string[][]} array of rows, each an array of field strings
 */
function parseCsv(text) {
  return parseCsvRecords(text);
}

/**
 * Resolve school scope: admin uses ?school_id query param, school role uses scopeId.
 * Returns null if admin doesn't specify (for list-all queries).
 */
function resolveSchoolId(req) {
  if (req.user.role === 'admin') return req.query.school_id || req.body?.school_id || null;
  return req.user.scopeId;
}

// Phase 7.11.5 — extracted into shared util so admin.routes.js can
// use the same whitelist.
const { VALID_GRADE_SCOPES, isValidGradeScope, gradeEquivalents, normalizeGrade, storedGrade } = require('../utils/gradeScope');
const { todayBangkok, toBangkokDate } = require('../utils/thaiTime');

/**
 * Resolve grade scope for a school-scoped request.
 *
 * Behaviour:
 *   • Teacher sub-account (role='school' + grade_scope set) → that
 *     grade (Thai canonical, e.g. 'ป.4'). The JWT carries the value.
 *   • School main account (role='school' + grade_scope null) → null
 *     (no grade filter; see full school).
 *   • Admin → ?grade= or ?grade_scope= query param if it matches the
 *     canonical whitelist; otherwise null. Used for support / probes.
 *   • Any other role → null.
 *
 * Phase 7.11.2 only exposes the helper. Endpoint-level filtering
 * lands in Phase 7.11.3.
 */
function resolveGradeScope(req) {
  if (req.user.role === 'admin') {
    const q = req.query.grade || req.query.grade_scope || null;
    return VALID_GRADE_SCOPES.includes(q) ? q : null;
  }
  return req.user.gradeScope || null;
}

const teacherGradeScope = (req) => req.user?.role === 'school' ? req.user.gradeScope || null : null;

/**
 * Full-school safety net for operations that cannot be scoped to one grade.
 * Grade teachers may use the few explicitly scoped entry and assignment
 * routes; every other school-wide mutation still uses this guard.
 *
 * Cleanly 403s with a Thai-language reason so a teacher tapping a
 * stale frontend button sees a meaningful toast — but no data leaks.
 * Full school accounts (grade_scope=null) and admin pass through
 * untouched; their existing behaviour is preserved.
 */
function requireFullSchoolScope(req, res, next) {
  if (req.user?.role === 'school' && req.user?.gradeScope) {
    return sendError(
      res,
      'บัญชีครูประจำสายชั้นไม่มีสิทธิ์ดำเนินการนี้',
      [],
      403
    );
  }
  next();
}

// Multer for student import uploads
const importUploadDir = path.join(__dirname, '../../uploads/imports');
if (!fs.existsSync(importUploadDir)) fs.mkdirSync(importUploadDir, { recursive: true });
const importUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, importUploadDir),
    filename: (req, file, cb) => cb(null, `import-${req.user.id}-${Date.now()}${path.extname(file.originalname)}`),
  }),
  limits: multipartLimits(5 * 1024 * 1024),
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, ['.xlsx', '.xls', '.csv'].includes(ext));
  },
});

// multer/busboy decodes the multipart Content-Disposition filename as latin1, so
// a Thai filename arrives as mojibake ("à¹à¸…"). Re-decode latin1→utf8 to recover
// the real UTF-8 name before it is stored/shown. Safe for ASCII (identity). The
// on-disk name uses path.extname (ASCII) only, so it is unaffected.
function decodeUploadFilename(name) {
  try { return Buffer.from(String(name || ''), 'latin1').toString('utf8'); }
  catch { return String(name || ''); }
}

// Phone normalization is shared with the preview importer and the LINE bind
// lookup (parent-02) so a stored phone always matches what the parent types.
const { normalizePhone, isValidPhone, PHONE_ERROR_TH } = require('../utils/phone');
// A non-empty input that is not a valid phone once normalized ('abc' would
// normalize to '' and silently clear the phone otherwise).
const phoneInputInvalid = (raw, normalized) =>
  String(raw == null ? '' : raw).trim() !== '' && !isValidPhone(normalized);

const { csvCell, redactAuditValue } = require('../utils/exportSecurity');
const { rejectOverLongFields } = require('../utils/fieldLength');

// Shared CSV helper for audit export
function auditRowsToCsv(rows) {
  const ACTION_TH = { CREATE: 'สร้าง', UPDATE: 'แก้ไข', DELETE: 'ลบ', EXPORT: 'ส่งออก', LOGIN: 'เข้าสู่ระบบ', IMPORT: 'นำเข้า', APPROVE: 'อนุมัติ' };
  const ENTITY_TH = { student: 'นักเรียน', vehicle: 'รถรับส่ง', user: 'บัญชีผู้ใช้', roster_request: 'คำขอรายชื่อ', self_travel: 'เดินทางเอง', leave: 'การลา', checkin: 'เช็กอิน', checkin_override: 'ยืนยันแทนคนขับ', checkin_teacher: 'ครูเช็กชื่อ' };
  // Phase 10.12G — neutralise every cell + redact PII from audit values.
  const esc = csvCell;
  const header = 'วันเวลา,ผู้ดำเนินการ,บทบาท,การกระทำ,ประเภท,รหัส,ค่าเดิม,ค่าใหม่';
  const lines = rows.map(r => [
    esc(new Date(r.created_at).toLocaleString('th-TH', { timeZone: 'Asia/Bangkok' })),
    esc(r.actor_name || '-'),
    esc(r.actor_role || '-'),
    esc(ACTION_TH[r.action] || r.action),
    esc(ENTITY_TH[r.entity_type] || r.entity_type || '-'),
    esc(r.entity_id || '-'),
    esc(r.old_value ? redactAuditValue(r.old_value) : '-'),
    esc(r.new_value ? redactAuditValue(r.new_value) : '-'),
  ].join(','));
  return [header, ...lines].join('\n');
}

// All school routes require authentication + role 'school' or 'admin'
router.use(authenticate, requireRole('school', 'admin'));

// Requests waiting for this role (badge + งานรออนุมัติ page) — pendingQueue.service.js
router.get('/pending-summary', require('./pendingSummaryHandler').pendingSummaryHandler());


/**
 * GET /api/school/dashboard
 * Dashboard summary for the school user's own school.
 */
router.get('/dashboard', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียนที่ผูกกับบัญชีนี้', [], req.user.role === 'admin' ? 400 : 403);
    const gradeFilter = resolveGradeScope(req);
    const data = await schoolSvc.getDashboard(schoolId, { gradeFilter });
    return sendSuccess(res, data);
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/school/students
 * Search/list students for the school with optional filters.
 * Query params: search, grade, vehicle_id, morning_enabled, evening_enabled, page, per_page, sort, order
 */
// ─── GET /no-show ─── students who should have boarded but did not (no CHECKED_IN),
// excluding those on leave. Reliable (CHECKED_IN ~90%+), unlike checkout. ?session=morning|evening&date=YYYY-MM-DD
router.get('/no-show', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    const session = req.query.session === 'evening' ? 'evening' : 'morning';
    // SCH-ATT-8 (school audit 2026-11-08): a real calendar date, not after
    // today (2026-13-45 reached MySQL; a future date listed every rider).
    let date = null;
    if (req.query.date !== undefined && req.query.date !== '') {
      const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Bangkok' });
      if (typeof req.query.date !== 'string' || !isCalendarDate(req.query.date) || req.query.date > today) {
        return sendError(res, 'วันที่ไม่ถูกต้อง', [{ field: 'date', message: 'วันที่ไม่ถูกต้อง' }], 400);
      }
      date = req.query.date;
    }
    // AUD-004 — this was the one read on the router that consulted neither
    // resolveGradeScope nor requireFullSchoolScope, so a teacher pinned to one
    // grade could name every child school-wide who missed the bus, on any date.
    const gradeFilter = resolveGradeScope(req);
    const students = await checkinSvc.getNoShowStudents(pool, { schoolId, session, date, gradeFilter });
    return sendSuccess(res, { session, date: date || 'today', count: students.length, students, grade_scope: gradeFilter || null });
  } catch (err) { next(err); }
});

router.get('/students/classrooms', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    const gradeFilter = teacherGradeScope(req);
    if (!schoolId || !gradeFilter) return sendError(res, 'สำหรับบัญชีครูประจำสายชั้นเท่านั้น', [], 403);
    const grades = gradeEquivalents(gradeFilter);
    const [rows] = await pool.query(
      `SELECT DISTINCT classroom FROM students WHERE school_id = ? AND is_deleted = FALSE
       AND grade IN (${grades.map(() => '?').join(',')}) AND classroom IS NOT NULL AND classroom <> ''`,
      [schoolId, ...grades]
    );
    return sendSuccess(res, rows.map(row => row.classroom).sort((a, b) => String(a).localeCompare(String(b), 'th', { numeric: true })), 'OK');
  } catch (err) { next(err); }
});

// Search withdrawn pupils school-wide: a pupil deleted under one grade may come
// back under another. Needs a 2+ char term, max 20 rows, no PII beyond
// name/code/former grade/classroom/deleted date.
router.get('/students/deleted-search', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (q.length > 100) return sendError(res, 'คำค้นยาวเกินไป', [], 400);
    const rows = await schoolSvc.searchDeletedStudents(pool, { schoolId, q });
    return sendSuccess(res, rows, 'OK', { min_chars: 2, limit: 20 });
  } catch (err) { next(err); }
});

// ─── GET /grade-vehicle-summary — นักเรียนผูกรถ/ยังไม่ผูกรถ แยกตามสายชั้น ──────────
// School main account: every grade. Grade teacher: own grade only
// (resolveGradeScope). ?format=xlsx downloads the same data as Excel
// (rate-limited per user and audit-logged before any bytes are sent).
router.get('/grade-vehicle-summary', exportFormatLimiter, async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    const gvs = require('../services/gradeVehicleSummary.service');
    const gradeFilter = resolveGradeScope(req);
    const summary = await gvs.getGradeVehicleSummary(schoolId, { gradeFilter });

    if (req.query.format === 'xlsx') {
      const buf = await gvs.buildGradeVehicleWorkbook(summary);
      if (!await auditExportBeforeSend(req, res, {
        entityType: 'grade_vehicle_summary_xlsx', entityId: schoolId,
        metadata: { format: 'xlsx', role: req.user.role, scope: schoolId, grade_scope: gradeFilter || null, rows: summary.totals.total },
      })) return;
      const name = `grade-vehicle-summary_${todayBangkok()}.xlsx`;
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
      return res.send(Buffer.from(buf));
    }
    return sendSuccess(res, summary);
  } catch (err) { next(err); }
});

// ─── GET /students/export — ดาวน์โหลดรายชื่อนักเรียน (Excel) ตามตัวกรอง ─────────────
// Same filters as GET /students (search, grade, classroom, vehicle_id,
// has_vehicle); active pupils only. Grade teachers are pinned to their grade
// by resolveGradeScope. No parent contact, address or CID in the file.
// Rate-limited per user and audit-logged before any bytes are sent.
const STUDENT_EXPORT_CAP = 5000;
router.get('/students/export', importExportLimiter, async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    const { search, grade, classroom, vehicle_id, has_vehicle } = req.query;
    for (const [k, v] of Object.entries({ search, grade, classroom, vehicle_id, has_vehicle })) {
      if (v !== undefined && (typeof v !== 'string' || v.length > 100)) return sendError(res, `${k} ไม่ถูกต้อง`, [], 400);
    }
    const gradeFilter = resolveGradeScope(req);
    const filters = { search, grade, classroom: classroom?.trim(), vehicle_id, has_vehicle };

    // One row per pupil (no parent join), active only, capped.
    const { rows, total } = await schoolSvc.getStudentExportRows(schoolId, { ...filters, gradeFilter }, { limit: STUDENT_EXPORT_CAP });
    const truncated = total > rows.length;
    const gradeRank = (g) => { const i = VALID_GRADE_SCOPES.indexOf(normalizeGrade(g)); return i < 0 ? 999 : i; };
    const list = rows.slice(0, STUDENT_EXPORT_CAP).sort((a, b) =>
      gradeRank(a.grade) - gradeRank(b.grade)
      || String(a.classroom ?? '').localeCompare(String(b.classroom ?? ''), 'th', { numeric: true })
      || String(a.first_name ?? '').localeCompare(String(b.first_name ?? ''), 'th')
      || a.id - b.id);

    // Pickup point labels (a pupil may be on one point per session).
    const points = new Map();
    for (let i = 0; i < list.length; i += 500) {
      const ids = list.slice(i, i + 500).map(s => s.id);
      if (!ids.length) break;
      const [pp] = await pool.query(
        `SELECT spp.student_id, pp.label, pp.session
           FROM student_pickup_points spp
           JOIN pickup_points pp ON pp.id = spp.pickup_point_id AND pp.is_deleted = FALSE
          WHERE spp.student_id IN (?)
          ORDER BY pp.session, pp.label`, [ids]);
      for (const r of pp) {
        const sess = r.session === 'morning' ? ' (เช้า)' : r.session === 'evening' ? ' (เย็น)' : '';
        points.set(r.student_id, [...(points.get(r.student_id) || []), `${r.label}${sess}`]);
      }
    }

    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('รายชื่อนักเรียน');
    ws.columns = [
      { header: 'รหัสนักเรียน', key: 'id', width: 14 },
      { header: 'คำนำหน้า', key: 'prefix', width: 12 },
      { header: 'ชื่อ', key: 'first', width: 18 },
      { header: 'นามสกุล', key: 'last', width: 20 },
      { header: 'สายชั้น', key: 'grade', width: 10 },
      { header: 'ห้อง', key: 'room', width: 8 },
      { header: 'ทะเบียนรถ', key: 'plate', width: 16 },
      { header: 'รอบเช้า', key: 'am', width: 9 },
      { header: 'รอบเย็น', key: 'pm', width: 9 },
      { header: 'จุดรับส่ง', key: 'point', width: 30 },
    ];
    if (homeroomSvc.enabled()) ws.columns = [...ws.columns, { header: 'ครูประจำชั้น', key: 'homeroom', width: 34 }];
    ws.getRow(1).font = { bold: true };
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    const text = v => (v == null ? '' : String(v));
    for (const s of list) {
      // Plain string/number cells (never formulas).
      ws.addRow({
        id: s.id, prefix: text(s.prefix), first: text(s.first_name), last: text(s.last_name),
        grade: text(normalizeGrade(s.grade) || s.grade), room: text(s.classroom),
        plate: s.vehicle_id ? text(s.plate_no) : 'ยังไม่ผูกรถ',
        am: s.morning_enabled ? 'ใช้' : '-', pm: s.evening_enabled ? 'ใช้' : '-',
        point: (points.get(s.id) || []).join(', '),
        ...(homeroomSvc.enabled() ? { homeroom: homeroomSvc.formatTeachers(s.homeroom_teachers) } : {}),
      });
    }
    if (truncated) ws.addRow({ id: `แสดง ${list.length} จาก ${total} คน — ใช้ตัวกรองเพื่อแบ่งดาวน์โหลด` });
    const buf = await wb.xlsx.writeBuffer();

    if (!await auditExportBeforeSend(req, res, {
      entityType: 'student_list_xlsx', entityId: schoolId,
      metadata: { format: 'xlsx', role: req.user.role, scope: schoolId, grade_scope: gradeFilter || null, filters, rows: list.length, truncated },
    })) return;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="students_${todayBangkok()}.xlsx"`);
    if (truncated) res.setHeader('X-Truncated', 'true');
    return res.send(Buffer.from(buf));
  } catch (err) { next(err); }
});

router.get('/students', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);

    const { search, grade, classroom, vehicle_id, has_vehicle, morning_enabled, evening_enabled, sort, order } = req.query;
    if (classroom !== undefined && (typeof classroom !== 'string' || classroom.length > 30)) {
      return sendError(res, 'เลขห้องไม่ถูกต้อง', [], 400);
    }
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const per_page = Math.min(100, Math.max(1, parseInt(req.query.per_page, 10) || 20));
    const include_deleted = req.query.include_deleted === '1' || req.query.include_deleted === 'true';
    const only_deleted = req.query.only_deleted === '1' || req.query.only_deleted === 'true';

    const gradeFilter = resolveGradeScope(req);
    const result = await schoolSvc.getStudents(schoolId, {
      search, grade, classroom: classroom?.trim(), vehicle_id, has_vehicle, morning_enabled, evening_enabled,
      page, per_page, sort, order, gradeFilter, include_deleted, only_deleted,
    });

    return sendSuccess(res, result.students, 'OK', result.meta);
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/school/vehicles
 * Vehicles serving this school with driver info and student count.
 */
router.get('/vehicles', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    const gradeFilter = resolveGradeScope(req);
    const vehicles = await schoolSvc.getVehicles(schoolId, { gradeFilter });
    return sendSuccess(res, vehicles);
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/school/status-today
 * Today's checkin/checkout status for all students, grouped by vehicle.
 */
router.get('/status-today', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    const gradeFilter = resolveGradeScope(req);
    const data = await schoolSvc.getStatusToday(schoolId, { gradeFilter });
    return sendSuccess(res, data);
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/school/pickup-points
 * Phase 6: read-only list of pickup points serving this school's roster,
 * with the assigned students embedded per point. Cross-school students
 * at the same physical point are NOT exposed (filtered defensively in
 * the inner SQL by school_id).
 *
 * Optional ?session=morning|evening narrows to that session.
 */
router.get('/pickup-points', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);

    const session = req.query.session;
    if (session && !['morning', 'evening'].includes(session)) {
      return sendError(res, "session must be 'morning' or 'evening'", [], 400);
    }

    const gradeFilter = resolveGradeScope(req);
    const points = await ppSvc.getPickupPointsForSchool(schoolId, { session, gradeFilter });
    return sendSuccess(res, points);
  } catch (err) { next(err); }
});

/**
 * GET /api/school/pickup-vehicles
 * Phase 6.1: lightweight list of vehicles that serve this school's
 * roster — populates the create-pickup modal's vehicle dropdown.
 * Returns only id + plate_no + student_count (no PII).
 */
router.get('/pickup-vehicles', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);

    const gradeFilter = resolveGradeScope(req);
    const vehicles = await ppSvc.getVehiclesForSchool(schoolId, { gradeFilter });
    return sendSuccess(res, vehicles);
  } catch (err) { next(err); }
});

/**
 * GET /api/school/pickup-students?vehicle_id=...
 * Phase 6.1: lightweight student roster filtered by school + vehicle —
 * populates the create-pickup modal's student checklist after the
 * school user picks a vehicle. Cross-school students are NOT exposed
 * (the SQL filters by school_id AND vehicle_id together).
 */
router.get('/pickup-students', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);

    const vehicleId = req.query.vehicle_id;
    if (!vehicleId) return sendError(res, 'vehicle_id required', [], 400);
    // SB-A2-01: reject arrays/objects (?vehicle_id[a]=1). vehicles.id is
    // VARCHAR(20), normally 'V-' + 12 hex (utils/hash.js generateVehicleId).
    if (typeof vehicleId !== 'string' || !/^[A-Za-z0-9_-]{1,20}$/.test(vehicleId)) {
      return sendError(res, 'vehicle_id ไม่ถูกต้อง', [{ field: 'vehicle_id', message: 'vehicle_id ไม่ถูกต้อง' }], 400);
    }

    // Phase 6.1 hotfix-4: optional ?session filter excludes students
    // already assigned on this vehicle with a conflicting session.
    const session = req.query.session;
    if (session && !['morning', 'evening', 'both'].includes(session)) {
      return sendError(res, "session must be 'morning', 'evening', or 'both'", [], 400);
    }

    const gradeFilter = resolveGradeScope(req);
    const students = await ppSvc.getStudentsForSchoolAndVehicle(schoolId, vehicleId, { session, gradeFilter });
    return sendSuccess(res, students);
  } catch (err) { next(err); }
});

/**
 * POST /api/school/pickup-points
 * Phase 6.1: school creates a pickup point for a vehicle that serves
 * its roster, optionally assigning students in one atomic transaction.
 *
 * Scope enforcement:
 *  - vehicle_id must serve at least one student in this school
 *    (validateVehicleServesSchool)
 *  - every student_id must belong to this school AND this vehicle
 *    (validateStudentsBelongToSchoolAndVehicle)
 */
// Grade teachers may create points too (owner decision 2026-11-11), limited to
// vehicles carrying their grade and pupils of their grade.
router.post('/pickup-points', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);

    // Input validation
    const errors = [];
    if (!req.body.vehicle_id) errors.push({ field: 'vehicle_id', message: 'vehicle_id required' });
    if (!req.body.label || String(req.body.label).trim().length === 0) {
      errors.push({ field: 'label', message: 'label required' });
    } else if (String(req.body.label).length > 100) {
      errors.push({ field: 'label', message: 'label must be ≤ 100 chars' });
    }
    const lat = parseFloat(req.body.latitude);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
      errors.push({ field: 'latitude', message: 'latitude must be a number in [-90, 90]' });
    }
    const lng = parseFloat(req.body.longitude);
    if (!Number.isFinite(lng) || lng < -180 || lng > 180) {
      errors.push({ field: 'longitude', message: 'longitude must be a number in [-180, 180]' });
    }
    if (req.body.session && !['morning', 'evening', 'both'].includes(req.body.session)) {
      errors.push({ field: 'session', message: "session must be 'morning', 'evening', or 'both'" });
    }
    if (errors.length > 0) return sendError(res, 'ข้อมูลไม่ถูกต้อง', errors, 400);

    // Scope: vehicle must serve this school
    const ok = await ppSvc.validateVehicleServesSchool(req.body.vehicle_id, schoolId);
    if (!ok) return sendError(res, 'รถคันนี้ไม่ได้ให้บริการโรงเรียนนี้', [], 400);
    const gradeFilter = teacherGradeScope(req);
    if (gradeFilter && !(await ppSvc.vehicleCarriesSchoolGrade(req.body.vehicle_id, schoolId, gradeFilter))) {
      return sendError(res, 'รถคันนี้ไม่มีนักเรียนในสายชั้นของท่าน', [], 400);
    }

    const studentIds = Array.isArray(req.body.student_ids)
      ? req.body.student_ids.map(Number).filter(Number.isInteger)
      : [];
    // A teacher's map lists only points holding their grade, so an empty point
    // they created would vanish from their view: require at least one pupil.
    if (gradeFilter && studentIds.length === 0) {
      return sendError(res, 'กรุณาเลือกนักเรียนในสายชั้นของท่านอย่างน้อย 1 คน', [{ field: 'student_ids', message: 'ต้องเลือกนักเรียนอย่างน้อย 1 คน' }], 400);
    }

    if (studentIds.length > 0) {
      const studentsOk = await ppSvc.validateStudentsBelongToSchoolAndVehicle(
        studentIds, schoolId, req.body.vehicle_id, { gradeFilter }
      );
      if (!studentsOk) return sendError(res, 'นักเรียนบางรายไม่ใช่ของโรงเรียนหรือรถคันนี้', [], 400);

      // Phase 6.1 hotfix-4: server-side duplicate-assignment guard.
      // Same vehicle/session conflict logic as the driver POST flow.
      const noDup = await ppSvc.validateNoDuplicateAssignmentsForVehicle(
        studentIds, req.body.vehicle_id, req.body.session || 'both'
      );
      if (!noDup) return sendError(res, 'นักเรียนบางรายมีจุดรับส่งในรอบนี้แล้ว', [], 400);
    }

    const id = await ppSvc.createPickupPointWithStudents(req.body, studentIds, {
      actorId: req.user.id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });

    return sendSuccess(res, { id }, 'สร้างจุดรับส่งสำเร็จ', null, 201);
  } catch (err) { next(err); }
});

// ─── Pickup-point write scope (owner decision 2026-11-13) ────────────────────
// Pickup points belong to one school's own pupils and are never shared with
// another school, so the school MAIN account and grade teachers (own grade)
// add / edit / delete them without admin. A point is in a caller's write scope
// when (no migration — derived from the existing schema):
//   • its vehicle carries at least one live pupil of the caller's school; and
//   • no live pupil of ANOTHER school is assigned to it (safety guard → 409
//     naming the school(s); per owner this should never happen); and
//   • grade teacher only: the vehicle carries a live pupil of their grade and
//     every live pupil on the point is a same-school pupil of that grade
//     (otherwise 409 POINT_SHARED_WITH_OTHER_GRADE). An empty point on such a
//     vehicle counts — that is how a point they just emptied stays theirs.
// Returns the point row, or null after sending the error response.
async function loadSchoolWritablePoint(req, res, id, schoolId, verb) {
  const point = await ppSvc.getPickupPointById(id);
  if (!point) { sendError(res, 'ไม่พบจุดรับส่ง', [], 404); return null; }
  if (!(await ppSvc.validateVehicleServesSchool(point.vehicle_id, schoolId))) {
    sendError(res, 'จุดรับส่งนี้ไม่ได้อยู่ในขอบเขตโรงเรียนของท่าน', [], 403);
    return null;
  }
  if (!(await ppSvc.isPickupPointVisibleToSchool(id, schoolId))) { sendError(res, 'ไม่พบจุดรับส่ง', [], 404); return null; }
  const teacherGrade = teacherGradeScope(req);
  if (teacherGrade) {
    if (!(await ppSvc.vehicleCarriesSchoolGrade(point.vehicle_id, schoolId, teacherGrade))) {
      sendError(res, 'จุดรับส่งนี้ไม่ได้อยู่ในรถของสายชั้นท่าน', [], 403);
      return null;
    }
    const outside = await ppSvc.countStudentsOnPointOutsideGrade(id, schoolId, teacherGrade);
    if (outside > 0) {
      sendError(
        res,
        `จุดรับส่งนี้มีนักเรียนสายชั้นอื่นใช้อยู่ จึง${verb}ไม่ได้ — ให้แก้ไขรายชื่อเพื่อนำนักเรียนในสายชั้นของท่านออกจากจุดนี้ หรือแจ้งบัญชีหลักของโรงเรียน`,
        [{ code: 'POINT_SHARED_WITH_OTHER_GRADE' }],
        409
      );
      return null;
    }
  }
  const others = await ppSvc.countOtherSchoolStudentsOnPoint(id, schoolId);
  if (others > 0) {
    sendOtherSchoolConflict(res, await ppSvc.getOtherSchoolUsageOnPoint(id, schoolId), others, verb);
    return null;
  }
  return point;
}

function sendOtherSchoolConflict(res, usage, total, verb) {
  const names = (usage || []).map(u => `${u.school_name} ${u.count} คน`).join(', ');
  const who = names ? `นักเรียนของโรงเรียนอื่นใช้อยู่ (${names})` : `นักเรียนของโรงเรียนอื่นใช้อยู่ ${total} คน`;
  return sendError(
    res,
    `จุดรับส่งนี้มี${who} จึง${verb}ไม่ได้ — จุดรับส่งต้องเป็นของนักเรียนโรงเรียนเดียว กรุณาแจ้งผู้ดูแลระบบให้แยกจุด หรือสร้างจุดใหม่แล้วย้ายนักเรียนของโรงเรียนท่านไปจุดนั้น`,
    [{ code: 'POINT_SHARED_WITH_OTHER_SCHOOL', schools: (usage || []).map(u => u.school_name) }],
    409
  );
}

// ─── DELETE /pickup-points/:id — ลบจุดรับส่งของนักเรียนโรงเรียนตน ─────────────
// School main account + grade teacher (own grade), owner decision 2026-11-13.
// One transaction: re-check guards, clear every pupil's reference to the point
// (student_pickup_points), soft-delete the point, audit with cleared pupil ids.
router.delete('/pickup-points/:id', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    const id = readIdParam(req, res, 'id');
    if (id === null) return;

    const point = await loadSchoolWritablePoint(req, res, id, schoolId, 'ลบ');
    if (!point) return;

    const result = await ppSvc.deletePickupPointForSchool(id, {
      schoolId,
      gradeFilter: teacherGradeScope(req),
      actorId: req.user.id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      scope: teacherGradeScope(req) ? 'grade_teacher' : 'school',
    });
    if (result.conflict === 'OTHER_SCHOOL') {
      return sendOtherSchoolConflict(res, await ppSvc.getOtherSchoolUsageOnPoint(id, schoolId), 1, 'ลบ');
    }
    if (result.conflict === 'OTHER_GRADE') {
      return sendError(res, 'จุดรับส่งนี้มีนักเรียนสายชั้นอื่นใช้อยู่ จึงลบไม่ได้', [{ code: 'POINT_SHARED_WITH_OTHER_GRADE' }], 409);
    }
    if (!result.deleted) return sendError(res, 'ไม่พบจุดรับส่ง', [], 404);
    const cleared = result.cleared_student_ids.length;
    return sendSuccess(
      res,
      { id, cleared_students: cleared },
      cleared > 0 ? `ลบจุดรับส่งสำเร็จ — นักเรียน ${cleared} คนยังไม่มีจุดรับส่ง กรุณากำหนดจุดใหม่` : 'ลบจุดรับส่งสำเร็จ'
    );
  } catch (err) { next(err); }
});

// ─── PUT /pickup-points/:id — แก้ชื่อ/พิกัด/หมายเหตุจุดรับส่ง ─────────────────────
// Mirrors PUT /api/admin/pickup-points/:id. School main account (#175) and,
// since owner decision 2026-11-13, grade teachers for points of their own
// grade — same write scope as DELETE (loadSchoolWritablePoint). Only
// label/latitude/longitude/notes are editable — session/sequence stay with
// admin (they can collide with other assignments on the vehicle).
router.put('/pickup-points/:id', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    const id = readIdParam(req, res, 'id');
    if (id === null) return;

    const body = req.body || {};
    const present = (k) => body[k] !== undefined && body[k] !== null && body[k] !== '';
    const input = {};
    const errors = [];
    if (body.label !== undefined) {
      const label = String(body.label || '').trim();
      if (!label) errors.push({ field: 'label', message: 'กรุณาระบุชื่อจุดรับส่ง' });
      else if (label.length > 100) errors.push({ field: 'label', message: 'ชื่อจุดรับส่งต้องไม่เกิน 100 ตัวอักษร' });
      else input.label = label;
    }
    if (present('latitude') !== present('longitude')) {
      errors.push({ field: 'latitude', message: 'ต้องระบุละติจูดและลองจิจูดพร้อมกัน' });
    } else if (present('latitude')) {
      const lat = parseFloat(body.latitude);
      const lng = parseFloat(body.longitude);
      if (!Number.isFinite(lat) || lat < -90 || lat > 90) errors.push({ field: 'latitude', message: 'latitude must be a number in [-90, 90]' });
      if (!Number.isFinite(lng) || lng < -180 || lng > 180) errors.push({ field: 'longitude', message: 'longitude must be a number in [-180, 180]' });
      input.latitude = lat; input.longitude = lng;
    }
    if (body.notes !== undefined) {
      if (body.notes !== null && String(body.notes).length > 255) errors.push({ field: 'notes', message: 'หมายเหตุต้องไม่เกิน 255 ตัวอักษร' });
      else input.notes = body.notes;
    }
    if (errors.length) return sendError(res, 'ข้อมูลจุดรับส่งไม่ถูกต้อง', errors, 400);
    if (!Object.keys(input).length) return sendError(res, 'ไม่มีข้อมูลที่ต้องแก้ไข', [], 400);

    const oldRow = await loadSchoolWritablePoint(req, res, id, schoolId, 'แก้ไข');
    if (!oldRow) return;

    const ok = await ppSvc.updatePickupPoint(id, input);
    if (!ok) return sendError(res, 'ไม่พบจุดรับส่ง', [], 404);
    const newRow = await ppSvc.getPickupPointById(id);
    const grade = teacherGradeScope(req);
    await logAudit({
      userId: req.user.id, action: 'UPDATE', entityType: 'pickup_point', entityId: id,
      oldValue: { label: oldRow.label, latitude: oldRow.latitude, longitude: oldRow.longitude, notes: oldRow.notes },
      newValue: {
        label: newRow?.label, latitude: newRow?.latitude, longitude: newRow?.longitude, notes: newRow?.notes,
        scope: grade ? 'grade_teacher' : 'school', grade_scope: grade,
      },
      ipAddress: req.ip, userAgent: req.headers['user-agent'],
    });
    return sendSuccess(res, newRow, 'อัปเดตจุดรับส่งสำเร็จ');
  } catch (err) { next(err); }
});

/**
 * GET /api/school/pickup-points/:id/assignable-students
 * Phase 6.1 hotfix-7: edit-students modal feed. Returns the school's
 * roster on this point's vehicle, filtered to students that can be
 * checked into THIS point. Students currently on this point are
 * included with currently_assigned=true so the modal pre-checks them;
 * students locked to OTHER conflicting points are excluded.
 */
router.get('/pickup-points/:id/assignable-students', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);

    const pointId = readIdParam(req, res, 'id');
    if (pointId === null) return;

    const point = await ppSvc.getPickupPointById(pointId);
    if (!point) return sendError(res, 'ไม่พบจุดรับส่ง', [], 404);

    const vehicleOk = await ppSvc.validateVehicleServesSchool(point.vehicle_id, schoolId);
    if (!vehicleOk) return sendError(res, 'จุดรับส่งนี้ไม่ใช่ของโรงเรียนคุณ', [], 403);
    // AUD-SCH-01: a point holding only another school's pupils is not ours.
    if (!(await ppSvc.isPickupPointVisibleToSchool(pointId, schoolId))) return sendError(res, 'ไม่พบจุดรับส่ง', [], 404);

    const gradeFilter = resolveGradeScope(req);
    const students = await ppSvc.getAssignableStudentsForPickupPoint(point, { schoolId, gradeFilter });
    return sendSuccess(res, { point, students });
  } catch (err) { next(err); }
});

/**
 * PUT /api/school/pickup-points/:id/students
 * Phase 6.1 hotfix-7: replace the student list of a pickup point.
 * Validations:
 *   - point must belong to a vehicle serving this school
 *   - every student_id must belong to this school AND that vehicle
 *   - no conflicts with OTHER pickup points (excludes self-point)
 */
router.put('/pickup-points/:id/students', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);

    const pointId = readIdParam(req, res, 'id');
    if (pointId === null) return;

    if (!Array.isArray(req.body.student_ids)) {
      return sendError(res, 'student_ids must be an array', [], 400);
    }
    const studentIds = req.body.student_ids.map(Number).filter(Number.isInteger);

    const point = await ppSvc.getPickupPointById(pointId);
    if (!point) return sendError(res, 'ไม่พบจุดรับส่ง', [], 404);

    const vehicleOk = await ppSvc.validateVehicleServesSchool(point.vehicle_id, schoolId);
    if (!vehicleOk) return sendError(res, 'จุดรับส่งนี้ไม่ใช่ของโรงเรียนคุณ', [], 403);
    // AUD-SCH-01: a point holding only another school's pupils is not ours.
    if (!(await ppSvc.isPickupPointVisibleToSchool(pointId, schoolId))) return sendError(res, 'ไม่พบจุดรับส่ง', [], 404);

    if (studentIds.length > 0) {
      const studentsOk = await ppSvc.validateStudentsBelongToSchoolAndVehicle(
        studentIds, schoolId, point.vehicle_id, { gradeFilter: teacherGradeScope(req) }
      );
      if (!studentsOk) return sendError(res, 'นักเรียนบางรายไม่ใช่ของโรงเรียนหรือรถคันนี้', [], 400);

      const noDup = await ppSvc.validateNoDuplicateAssignmentsForVehicle(
        studentIds, point.vehicle_id, point.session, { excludePointId: pointId }
      );
      if (!noDup) return sendError(res, 'นักเรียนบางรายมีจุดรับส่งในรอบนี้แล้ว', [], 400);
    }

    const result = await ppSvc.replacePickupPointStudents(pointId, studentIds, {
      actorId: req.user.id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      // Audit 2026-06-18 (authz-scope): only this school's students may be
      // removed from a shared point — other schools' rows are preserved.
      restrictToSchoolId: schoolId,
      // Grade teacher: only their own grade's rows are replaced.
      restrictToGrade: teacherGradeScope(req),
    });

    return sendSuccess(res, result, 'อัปเดตรายชื่อนักเรียนสำเร็จ');
  } catch (err) { next(err); }
});

/**
 * GET /api/school/emergencies
 * Emergency logs for vehicles serving this school.
 * Query params: page, per_page
 */
router.get('/emergencies', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);

    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const per_page = Math.min(100, Math.max(1, parseInt(req.query.per_page, 10) || 20));

    const gradeFilter = resolveGradeScope(req);
    const result = await schoolSvc.getEmergencies(schoolId, { page, per_page, gradeFilter });
    return sendSuccess(res, result.emergencies, 'OK', result.meta);
  } catch (err) {
    next(err);
  }
});

// ─── GET /missing ────────────────────────────────────────────────────────────

router.get('/missing', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Bangkok' });
    const session = req.query.session; // optional: morning | evening
    const gradeFilter = resolveGradeScope(req);
    // Tolerant match, like every other grade filter in the school module. An
    // exact `= ?` here hides a teacher's own pupils whenever their grade is
    // stored in a variant spelling — the divergence gradeScopeCounts.test.js
    // exists to catch, and the direction that fails silently.
    const eqGrades = gradeFilter ? gradeEquivalents(gradeFilter) : null;
    const gradeAnd  = eqGrades ? ` AND s.grade IN (${eqGrades.map(() => '?').join(',')})` : '';
    const baseParams = [today, today, session || 'morning', schoolId];
    if (eqGrades) baseParams.push(...eqGrades);
    baseParams.push(session, session, session);

    const [rows] = await pool.query(
      `SELECT s.id, CONCAT(IFNULL(s.prefix,''), s.first_name, ' ', s.last_name) AS student_name,
              s.grade, s.classroom, s.vehicle_id, v.plate_no,
              s.morning_enabled, s.evening_enabled,
              ds.morning_done, ds.evening_done
       FROM students s
       LEFT JOIN vehicles v ON v.id = s.vehicle_id
       LEFT JOIN daily_status ds ON ds.student_id = s.id AND ds.check_date = ?
       LEFT JOIN student_leaves sl ON sl.student_id = s.id AND sl.leave_date = ? AND sl.cancelled = FALSE
         AND (sl.session = 'both' OR sl.session = ?)
       WHERE s.school_id = ? AND s.is_deleted = FALSE AND sl.id IS NULL${gradeAnd}
         AND ((? = 'morning' AND s.morning_enabled = TRUE AND (ds.morning_done IS NULL OR ds.morning_done = FALSE))
           OR (? = 'evening' AND s.evening_enabled = TRUE AND (ds.evening_done IS NULL OR ds.evening_done = FALSE))
           OR (? IS NULL AND (
             (s.morning_enabled = TRUE AND (ds.morning_done IS NULL OR ds.morning_done = FALSE))
             OR (s.evening_enabled = TRUE AND (ds.evening_done IS NULL OR ds.evening_done = FALSE))
           )))
       ORDER BY v.plate_no, s.first_name`,
      baseParams
    );
    return sendSuccess(res, { date: today, session: session || 'all', students: rows });
  } catch (err) { next(err); }
});

// ─── GET /leaves ─────────────────────────────────────────────────────────────

router.get('/leaves', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    const date = req.query.date || new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Bangkok' });
    // SCH-ATT-8: the date went straight into SQL unchecked.
    if (typeof date !== 'string' || !isCalendarDate(date)) {
      return sendError(res, 'วันที่ไม่ถูกต้อง', [{ field: 'date', message: 'วันที่ไม่ถูกต้อง' }], 400);
    }
    const gradeFilter = resolveGradeScope(req);
    const leaves = await leaveSvc.getLeavesForSchool(schoolId, date, { gradeFilter });
    return sendSuccess(res, leaves);
  } catch (err) { next(err); }
});

// ─── POST /leave ─────────────────────────────────────────────────────────────

router.post('/leave', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    const { student_id, vehicle_id, leave_date, session, reason } = req.body;
    if (!student_id || !session) return sendError(res, 'student_id and session are required', [], 400);
    // SCH-ATT-3 (school audit 2026-11-08): an unknown session or an over-long
    // reason reached the ENUM / VARCHAR(255) columns and came back as a 500.
    if (!['morning', 'evening', 'both'].includes(session)) {
      return sendError(res, 'รอบไม่ถูกต้อง (morning / evening / both)', [{ field: 'session', message: 'รอบไม่ถูกต้อง' }], 400);
    }
    if (reason != null && (typeof reason !== 'string' || reason.length > 255)) {
      return sendError(res, 'เหตุผลต้องไม่เกิน 255 ตัวอักษร', [{ field: 'reason', message: 'เหตุผลยาวเกินไป' }], 400);
    }
    const gradeScope = req.user.role === 'school' ? req.user.gradeScope || null : null;
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Bangkok' });
    if (gradeScope && (leave_date && leave_date !== today)) {
      return sendError(res, 'ครูประจำสายชั้นบันทึกการลาได้เฉพาะรอบวันนี้', [], 403);
    }

    // Verify student belongs to this school
    const [[st]] = await pool.query(
      `SELECT vehicle_id, grade, morning_enabled, evening_enabled FROM students WHERE id = ? AND school_id = ? AND is_deleted = FALSE`, [student_id, schoolId]
    );
    if (!st) return sendError(res, 'ไม่พบนักเรียนในโรงเรียนนี้', [], 404);
    if (gradeScope && normalizeGrade(st.grade) !== gradeScope) return sendError(res, 'ไม่พบนักเรียนในสายชั้นที่รับผิดชอบ', [], 404);
    if (gradeScope && (!st.vehicle_id || !(session === 'both' ? st.morning_enabled || st.evening_enabled : session === 'morning' ? st.morning_enabled : st.evening_enabled))) {
      return sendError(res, 'นักเรียนไม่ได้ใช้รถในรอบนี้', [], 409);
    }

    const date = gradeScope ? today : leave_date || today;
    const result = await leaveSvc.createLeave({
      studentId: student_id, vehicleId: gradeScope ? st.vehicle_id : vehicle_id || st.vehicle_id,
      leaveDate: date, session, reason, userId: req.user.id, userRole: 'school', schoolId, gradeScope,
    });
    return sendSuccess(res, result, 'บันทึกการลาสำเร็จ', null, 201);
  } catch (err) { next(err); }
});

// ─── DELETE /leaves/:id — ยกเลิกการลาที่บันทึกผิด (ในขอบเขตโรงเรียน) ─────────────
// grade-teacher-03: a grade teacher may cancel today's leave for a pupil in
// their own grade (the same scope POST /leave lets them record); the service
// enforces grade + today + single round.
router.delete('/leaves/:id', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    const id = readIdParam(req, res, 'id');
    if (id === null) return;
    const result = await leaveSvc.cancelLeaveBySchool(id, req.user.id, schoolId, {
      gradeScope: teacherGradeScope(req), userRole: req.user.role,
    });
    return sendSuccess(res, result, 'ยกเลิกการลาสำเร็จ');
  } catch (err) { next(err); }
});

// ─── POST /checkin-override ──────────────────────────────────────────────────
// Phase 10.8B — school confirms attendance on behalf of the driver.
// Reuses driver checkin transaction + appends an extra audit row
// (entity_type='checkin_override'). Grade-scoped teachers are blocked.

router.post('/checkin-override', requireFullSchoolScope, async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) {
      return sendError(
        res,
        req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียนที่ผูกกับบัญชีนี้',
        [],
        req.user.role === 'admin' ? 400 : 403
      );
    }

    const { student_id, session, status, reason } = req.body || {};
    const errors = [];
    const sid = Number.parseInt(student_id, 10);
    if (!Number.isInteger(sid) || sid <= 0) {
      errors.push({ field: 'student_id', message: 'student_id จำเป็นต้องระบุ' });
    }
    if (!['morning', 'evening'].includes(session)) {
      errors.push({ field: 'session', message: "session ต้องเป็น 'morning' หรือ 'evening'" });
    }
    const finalStatus = status || 'CHECKED_IN';
    if (!['CHECKED_IN', 'CHECKED_OUT'].includes(finalStatus)) {
      errors.push({ field: 'status', message: "status ต้องเป็น 'CHECKED_IN' หรือ 'CHECKED_OUT'" });
    }
    const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
    if (!trimmedReason) {
      errors.push({ field: 'reason', message: 'กรุณาระบุเหตุผลการยืนยันแทน' });
    } else if (trimmedReason.length > 500) {
      errors.push({ field: 'reason', message: 'เหตุผลต้องไม่เกิน 500 ตัวอักษร' });
    }
    if (errors.length) {
      return sendError(res, 'ข้อมูลไม่ครบถ้วน', errors, 400);
    }

    const result = await checkinSvc.processSchoolOverride(pool, {
      userId:          req.user.id,
      userRole:        req.user.role,
      userDisplayName: req.user.displayName || req.user.username || null,
      ipAddress:       req.ip,
      userAgent:       req.headers['user-agent'],
      schoolId,
      studentId:       sid,
      session,
      status:          finalStatus,
      reason:          trimmedReason,
    });

    return sendSuccess(res, result, 'ยืนยันการรับ-ส่งสำเร็จ', null, 201);
  } catch (err) { next(err); }
});

// ─── POST /checkin-override/all ──────────────────────────────────────────────
// School confirms a whole session on behalf of the driver, ticking only the
// pupils who did NOT board. Everyone else eligible is confirmed present.
// Same guard as the single-student path: grade-scoped teachers are blocked.

router.post('/checkin-override/all', requireFullSchoolScope, async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) {
      return sendError(
        res,
        req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียนที่ผูกกับบัญชีนี้',
        [],
        req.user.role === 'admin' ? 400 : 403
      );
    }

    const { session, status, reason, absent_student_ids } = req.body || {};
    const errors = [];
    if (!['morning', 'evening'].includes(session)) {
      errors.push({ field: 'session', message: "session ต้องเป็น 'morning' หรือ 'evening'" });
    }
    const finalStatus = status || 'CHECKED_IN';
    if (!['CHECKED_IN', 'CHECKED_OUT'].includes(finalStatus)) {
      errors.push({ field: 'status', message: "status ต้องเป็น 'CHECKED_IN' หรือ 'CHECKED_OUT'" });
    }
    const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
    if (!trimmedReason) {
      errors.push({ field: 'reason', message: 'กรุณาระบุเหตุผลการยืนยันแทน' });
    } else if (trimmedReason.length > 500) {
      errors.push({ field: 'reason', message: 'เหตุผลต้องไม่เกิน 500 ตัวอักษร' });
    }
    // Cap the exception list. It names pupils who will NOT be confirmed, so an
    // unbounded array is a way to make the request do nothing while looking
    // like it worked; a school roster never legitimately needs more than this.
    if (absent_student_ids !== undefined) {
      if (!Array.isArray(absent_student_ids)) {
        errors.push({ field: 'absent_student_ids', message: 'absent_student_ids ต้องเป็น array' });
      } else if (absent_student_ids.length > 2000) {
        errors.push({ field: 'absent_student_ids', message: 'รายชื่อที่ไม่ยืนยันยาวเกินกำหนด' });
      }
    }
    if (errors.length) return sendError(res, 'ข้อมูลไม่ครบถ้วน', errors, 400);

    const result = await checkinSvc.processSchoolOverrideAll(pool, {
      userId:          req.user.id,
      userRole:        req.user.role,
      userDisplayName: req.user.displayName || req.user.username || null,
      ipAddress:       req.ip,
      userAgent:       req.headers['user-agent'],
      schoolId,
      session,
      status:            finalStatus,
      reason:            trimmedReason,
      absentStudentIds:  absent_student_ids || [],
    });

    return sendSuccess(
      res,
      result,
      `ยืนยันการรับ-ส่งแล้ว ${result.confirmed_count} คน · ไม่ยืนยัน ${result.absent_marked_count} คน`,
      null,
      201
    );
  } catch (err) { next(err); }
});

// ─── Teacher check (term 2, phase 1) ─────────────────────────────────────────
// Teachers record arrivals (morning) and boardings (evening) at the school as
// routine work. Unlike /checkin-override these are OPEN to grade teachers,
// limited to their own grade by resolveGradeScope, and need no reason — the
// audit row records who tapped. Full school accounts see the whole school.

function teacherActor(req, schoolId) {
  return {
    userId:          req.user.id,
    userRole:        req.user.role,
    userDisplayName: req.user.displayName || req.user.username || null,
    ipAddress:       req.ip,
    userAgent:       req.headers['user-agent'],
    schoolId,
    gradeFilter:     resolveGradeScope(req),
  };
}

function sendNoSchool(req, res) {
  return sendError(
    res,
    req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียนที่ผูกกับบัญชีนี้',
    [],
    req.user.role === 'admin' ? 400 : 403
  );
}

router.post('/self-travel', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendNoSchool(req, res);
    const data = await require('../services/selfTravel.service').recordSelfTravel(pool, {
      schoolId, gradeFilter: resolveGradeScope(req), userId: req.user.id,
      studentId: req.body?.student_id, session: req.body?.session,
    });
    return sendSuccess(res, data, 'บันทึกการเดินทางเองแล้ว', null, 201);
  } catch (err) { next(err); }
});

router.post('/self-travel/:id/undo', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendNoSchool(req, res);
    const id = readIdParam(req, res, 'id');
    if (id === null) return;
    const data = await require('../services/selfTravel.service').undoSelfTravel(pool, {
      id, schoolId, gradeFilter: resolveGradeScope(req), userId: req.user.id,
    });
    return sendSuccess(res, data, 'ยกเลิกการเดินทางเองแล้ว');
  } catch (err) { next(err); }
});

router.patch('/self-travel/:id/time', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendNoSchool(req, res);
    const id = readIdParam(req, res, 'id');
    if (id === null) return;
    const data = await require('../services/selfTravel.service').correctSelfTravelTime(pool, {
      id, schoolId, gradeFilter: resolveGradeScope(req), userId: req.user.id,
      time: req.body?.time, ipAddress: req.ip, userAgent: req.headers['user-agent'],
    });
    return sendSuccess(res, data, data.unchanged ? 'เวลาเดิมไม่เปลี่ยน' : 'แก้เวลาแล้ว');
  } catch (err) { next(err); }
});

router.get('/teacher-check', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendNoSchool(req, res);
    const session = req.query.session;
    if (!['morning', 'evening'].includes(session)) {
      return sendError(res, "session ต้องเป็น 'morning' หรือ 'evening'", [], 400);
    }
    const gradeFilter = resolveGradeScope(req);
    const data = await checkinSvc.getTeacherRoster(pool, {
      schoolId, gradeFilter, session, userId: req.user.id,
    });
    // Homeroom teachers per room (FEATURE_HOMEROOM_TEACHERS); [] while off.
    data.homerooms = await homeroomSvc.teachersBySchool(pool, schoolId, {
      grades: gradeFilter ? gradeEquivalents(gradeFilter) : null,
    });
    return sendSuccess(res, data);
  } catch (err) { next(err); }
});

router.post('/teacher-check', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendNoSchool(req, res);
    const { session, student_ids } = req.body || {};
    if (!['morning', 'evening'].includes(session)) {
      return sendError(res, "session ต้องเป็น 'morning' หรือ 'evening'", [], 400);
    }
    if (!Array.isArray(student_ids) || !student_ids.length) {
      return sendError(res, 'กรุณาเลือกนักเรียน', [{ field: 'student_ids', message: 'ต้องเป็น array ที่ไม่ว่าง' }], 400);
    }
    const result = await checkinSvc.processTeacherCheck(pool, {
      ...teacherActor(req, schoolId), session, studentIds: student_ids,
    });
    return sendSuccess(res, result, `บันทึกแล้ว ${result.recorded} คน`, null, 201);
  } catch (err) { next(err); }
});

// One transaction: any stale/out-of-scope row rolls back the entire time batch.
router.patch('/attendance-times', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendNoSchool(req, res);
    const result = await require('../services/attendanceBulkTime.service').correctAttendanceTimes(pool, {
      ...teacherActor(req, schoolId), session: req.body?.session,
      time: req.body?.time, entries: req.body?.entries, checkDate: req.body?.check_date ?? null,
    });
    return sendSuccess(res, result, `แก้เวลาแล้ว ${result.updated} รายการ`);
  } catch (err) { next(err); }
});

router.patch('/teacher-check/:logId/time', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendNoSchool(req, res);
    const logId = readIdParam(req, res, 'logId');
    if (logId === null) return;
    const result = await checkinSvc.correctTeacherCheckTime(pool, {
      ...teacherActor(req, schoolId), logId, time: req.body?.time,
    });
    return sendSuccess(res, result, result.unchanged ? 'เวลาเดิมไม่เปลี่ยน' : 'แก้เวลาแล้ว');
  } catch (err) { next(err); }
});

router.post('/teacher-check/:logId/undo', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendNoSchool(req, res);
    const logId = readIdParam(req, res, 'logId');
    if (logId === null) return;
    const result = await checkinSvc.undoTeacherCheck(pool, { ...teacherActor(req, schoolId), logId });
    return sendSuccess(res, result, 'ยกเลิกรายการแล้ว');
  } catch (err) { next(err); }
});

// ─── GET /roster-requests ────────────────────────────────────────────────────

router.get('/roster-requests', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const gradeFilter = resolveGradeScope(req);
    const result = await rosterReqSvc.getRequestsForSchool(schoolId, {
      status: req.query.status, page, per_page: 20, gradeFilter,
    });
    return sendSuccess(res, result.requests, 'OK', result.meta);
  } catch (err) { next(err); }
});

// ─── PUT /roster-requests/:id ────────────────────────────────────────────────

router.put('/roster-requests/:id', requireFullSchoolScope, async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    const requestId = readIdParam(req, res, 'id');
    if (requestId === null) return;
    const { status, review_note } = req.body;
    if (!['approved', 'rejected'].includes(status)) return sendError(res, "status ต้องเป็น 'approved' หรือ 'rejected'", [], 400);

    const result = await rosterReqSvc.reviewRequest({
      requestId,
      schoolId, status, reviewNote: review_note, userId: req.user.id,
    });
    return sendSuccess(res, result, status === 'approved' ? 'อนุมัติสำเร็จ' : 'ปฏิเสธสำเร็จ');
  } catch (err) { next(err); }
});

// ─── PUT /students/:id (update student profile + parent) ────────────────────

router.put('/students/:id', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    const studentId = readIdParam(req, res, 'id');
    if (studentId === null) return;
    const gradeScope = teacherGradeScope(req);
    if (gradeScope) {
      const allowed = new Set(['prefix', 'first_name', 'last_name', 'grade', 'classroom', 'morning_enabled', 'evening_enabled', 'parent_name', 'parent_phone']);
      if (Object.keys(req.body || {}).some(key => !allowed.has(key)) ||
          (req.body.grade !== undefined && normalizeGrade(req.body.grade) !== gradeScope)) {
        return sendError(res, 'แก้ไขได้เฉพาะข้อมูลนักเรียนในสายชั้นที่รับผิดชอบ ไม่สามารถย้ายข้ามสายชั้นได้', [], 403);
      }
    }

    // Verify student belongs to this school + fetch old values for audit
    const profileSql = `SELECT s.id, s.prefix, s.first_name, s.last_name, s.grade, s.classroom,
              s.morning_enabled, s.evening_enabled, s.dropoff_address,
              p.name AS parent_name, p.phone AS parent_phone
       FROM students s
       LEFT JOIN parent_student ps ON ps.student_id = s.id AND ps.approved = TRUE
       LEFT JOIN parents p ON p.id = ps.parent_id AND p.is_deleted = FALSE
       WHERE s.id = ? AND s.school_id = ? AND s.is_deleted = FALSE
       ${gradeScope ? 'AND s.grade IN (?)' : ''} ORDER BY ps.parent_id LIMIT 1`;
    const profileParams = [studentId, schoolId, ...(gradeScope ? [gradeEquivalents(gradeScope)] : [])];
    let [[st]] = await pool.query(profileSql, profileParams);
    if (!st) return sendError(res, 'ไม่พบนักเรียนในโรงเรียนนี้', [], 404);
    if (gradeScope && normalizeGrade(st.grade) !== gradeScope) return sendError(res, 'ไม่พบนักเรียนในสายชั้นที่รับผิดชอบ', [], 404);

    const { prefix, first_name, last_name, grade, classroom, morning_enabled, evening_enabled, dropoff_address, parent_name, parent_phone } = req.body;

    // Validate required fields
    if (first_name !== undefined && (typeof first_name !== 'string' || !first_name.trim())) return sendError(res, 'กรุณากรอกชื่อนักเรียน', [], 400);
    if (last_name !== undefined && (typeof last_name !== 'string' || !last_name.trim())) return sendError(res, 'กรุณากรอกนามสกุลนักเรียน', [], 400);
    // Normalize phone (strip dashes) before validation
    const normalizedParentPhone = parent_phone !== undefined ? normalizePhone(parent_phone) : undefined;
    // parent-02: only a 10-digit mobile can be linked to LINE. A value that is
    // unchanged from what is already stored (e.g. an old 9-digit landline sent
    // back by the edit form) is still accepted so other fields can be saved.
    if (parent_phone !== undefined && phoneInputInvalid(parent_phone, normalizedParentPhone)
        && normalizedParentPhone !== String(st.parent_phone || '')) {
      return sendError(res, PHONE_ERROR_TH, [{ field: 'parent_phone', message: PHONE_ERROR_TH }], 400);
    }
    // Audit 2026-06-18 (limitations): reject over-length values with a clean 400
    // instead of letting MySQL raise a 500 on column overflow. parent_name is in
    // the list because this handler inserts it into parents.name (varchar 100)
    // further down — a different table from the rest.
    if (rejectOverLongFields(res, req.body, {
      prefix: 20, first_name: 100, last_name: 100, grade: 20, classroom: 20, parent_name: 100,
    })) return;

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      if (gradeScope) {
        // Current locking read: a concurrent transfer/grade change cannot turn
        // the earlier read into an out-of-scope student or guardian mutation.
        const [[current]] = await conn.query(`${profileSql} FOR UPDATE`, profileParams);
        if (!current || normalizeGrade(current.grade) !== gradeScope) {
          const err = new Error('ข้อมูลนักเรียนเปลี่ยนไป กรุณาโหลดรายชื่อใหม่');
          err.statusCode = 409; throw err;
        }
        st = current;
      }

      // 1. Update student fields
      const updates = [];
      const params = [];
      if (prefix !== undefined) { updates.push('prefix = ?'); params.push(prefix || null); }
      if (first_name !== undefined) { updates.push('first_name = ?'); params.push(first_name); }
      if (last_name !== undefined) { updates.push('last_name = ?'); params.push(last_name); }
      // A typed 'ป1' / 'ป. 1' / 'ประถมศึกษาปีที่ 1' is stored as 'ป.1' (live QA
      // gt1-05). A value normalizeGrade does not recognise is kept as typed.
      if (grade !== undefined) { updates.push('grade = ?'); params.push(storedGrade(grade)); }
      if (classroom !== undefined) { updates.push('classroom = ?'); params.push(classroom || null); }
      if (morning_enabled !== undefined) { updates.push('morning_enabled = ?'); params.push(morning_enabled ? 1 : 0); }
      if (evening_enabled !== undefined) { updates.push('evening_enabled = ?'); params.push(evening_enabled ? 1 : 0); }
      if (dropoff_address !== undefined) { updates.push('dropoff_address = ?'); params.push(dropoff_address || null); }

      if (updates.length > 0) {
        params.push(studentId);
        if (gradeScope) params.push(schoolId, st.grade);
        await conn.query(`UPDATE students SET ${updates.join(', ')} WHERE id = ?${gradeScope ? ' AND school_id = ? AND grade <=> ? AND is_deleted = FALSE' : ''}`, params);
      }

      // 2. Parent reassignment (Phase 10.3E final rule).
      //
      // Business rule: a student-parent link is defined by
      //   (student_id, parent_phone)  — and indirectly parent_name.
      // ANY change to the submitted name or phone is treated as a per-student
      // parent reassignment: detach this student only, create a NEW parent
      // row, and link. The shared parent master is NEVER UPDATEd from the
      // student-edit flow — that prevented the household-cascade bug where
      // editing one student silently changed every sibling that shared the
      // same parent record.
      //
      // QA invariants (Phase 10.3E hardening):
      //   • Old parent row is preserved (other students keep their link)
      //   • line_user_id is NOT carried to the new parent row
      //   • New parent row is created fresh — no phone-based reuse that
      //     would merge this student into an unrelated household
      let parentReassigned = false;
      if (parent_name !== undefined || normalizedParentPhone !== undefined) {
        const [[currentLink]] = await conn.query(
          `SELECT ps.parent_id, p.name AS current_name, p.phone AS current_phone
           FROM   parent_student ps
           JOIN   parents p ON p.id = ps.parent_id AND p.is_deleted = FALSE
           WHERE  ps.student_id = ? AND ps.approved = TRUE
           ORDER BY ps.parent_id
           LIMIT  1`,
          [studentId]
        );

        // Resolve effective new identity (submitted fields override current
        // for what's actually sent; missing fields fall through unchanged).
        const newName  = parent_name !== undefined
          ? (parent_name ? String(parent_name).trim() : null)
          : (currentLink?.current_name || null);
        const newPhone = normalizedParentPhone !== undefined
          ? (normalizedParentPhone || null)
          : (currentLink?.current_phone || null);

        const noChange = currentLink
          && (newName  || '') === (currentLink.current_name  || '')
          && (newPhone || '') === (currentLink.current_phone || '');

        if (!noChange && (newName || newPhone)) {
          // Detach this student from current parent (preserve old parent row
          // and any sibling links that point to it).
          // SCH-STU-4 (school audit 2026-11-08): replace only the guardian
          // being edited. Deleting every link of the child dropped a second
          // approved guardian (and their LINE access) silently.
          if (currentLink) {
            await conn.query(
              `DELETE FROM parent_student WHERE student_id = ? AND parent_id = ?`,
              [studentId, currentLink.parent_id]
            );
          }
          // ALWAYS INSERT a fresh parent row — never look up by phone.
          const [r] = await conn.query(
            `INSERT INTO parents (name, phone) VALUES (?, ?)`,
            [newName, newPhone]
          );
          const newParentId = r.insertId;
          await conn.query(
            `INSERT INTO parent_student (parent_id, student_id, approved, approved_by, approved_at)
             VALUES (?, ?, TRUE, ?, NOW())
             ON DUPLICATE KEY UPDATE approved = TRUE`,
            [newParentId, studentId, req.user.id]
          );
          parentReassigned = true;
        }
      }

      // 3. Build changed-fields audit (only log fields that actually changed)
      const auditFields = { prefix, first_name, last_name, grade, classroom, morning_enabled, evening_enabled, parent_name, parent_phone: normalizedParentPhone };
      const oldMap = {
        prefix: st.prefix, first_name: st.first_name, last_name: st.last_name,
        grade: st.grade, classroom: st.classroom,
        morning_enabled: !!st.morning_enabled, evening_enabled: !!st.evening_enabled,
        parent_name: st.parent_name, parent_phone: st.parent_phone,
      };
      const oldValue = {};
      const newValue = {};
      for (const [k, v] of Object.entries(auditFields)) {
        if (v === undefined) continue; // field not sent in request
        const oldV = oldMap[k];
        const newV = (typeof v === 'boolean') ? v : (v || null);
        if (String(oldV ?? '') !== String(newV ?? '')) {
          oldValue[k] = oldV ?? null;
          newValue[k] = newV;
        }
      }

      if (Object.keys(newValue).length > 0) {
        await logAudit({
          userId: req.user.id, action: 'UPDATE', entityType: 'student', entityId: studentId,
          oldValue, newValue,
          ipAddress: req.ip, userAgent: req.headers['user-agent'], conn, ...(gradeScope ? { required: true } : {}),
        });
      }

      await conn.commit();
      // parent_reassigned tells the UI to surface a "ผู้ปกครองใหม่ยังไม่ได้
      // ผูกบัญชี LINE" notice — a freshly-created parent row never carries
      // a line_user_id, so the message is unconditional when this flag is true.
      return sendSuccess(res, {
        student_id: studentId,
        parent_reassigned: parentReassigned,
      }, 'บันทึกข้อมูลนักเรียนเรียบร้อยแล้ว');
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  } catch (err) { next(err); }
});

// ─── POST /students/move ─────────────────────────────────────────────────────

router.post('/students/move', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    const { student_id, vehicle_id } = req.body;
    if (!student_id) return sendError(res, 'student_id is required', [], 400);

    const [[st]] = await pool.query(
      `SELECT s.id, s.vehicle_id, s.grade, s.classroom, v.plate_no
       FROM students s LEFT JOIN vehicles v ON v.id = s.vehicle_id
       WHERE s.id = ? AND s.school_id = ? AND s.is_deleted = FALSE`, [student_id, schoolId]
    );
    if (!st) return sendError(res, 'ไม่พบนักเรียนในโรงเรียนนี้', [], 404);
    if (teacherGradeScope(req) && normalizeGrade(st.grade) !== teacherGradeScope(req)) {
      return sendError(res, 'ไม่พบนักเรียนในสายชั้นที่รับผิดชอบ', [], 404);
    }

    if (vehicle_id) {
      const [[veh]] = await pool.query('SELECT id FROM vehicles WHERE id = ? AND is_deleted = FALSE', [vehicle_id]);
      if (!veh) return sendError(res, 'ไม่พบรถที่ระบุ', [], 404);
    }

    // Recheck the same school and stored grade in the write itself. A concurrent
    // grade/school change must not turn the earlier read into cross-scope write.
    const [updated] = await pool.query(
      'UPDATE students SET vehicle_id = ? WHERE id = ? AND school_id = ? AND grade <=> ? AND is_deleted = FALSE',
      [vehicle_id || null, student_id, schoolId, st.grade]
    );
    if (!updated.affectedRows) return sendError(res, 'ข้อมูลนักเรียนเปลี่ยนไป กรุณาโหลดรายชื่อใหม่', [], 409);
    await require('../services/pickupCleanup.service').clearStalePickupAssignments(pool, student_id);  // SCH-STU-7

    await logAudit({
      userId: req.user.id, action: 'UPDATE', entityType: 'student', entityId: student_id,
      oldValue: { vehicle_id: st.vehicle_id, plate_no: st.plate_no, grade: st.grade, classroom: st.classroom },
      newValue: { vehicle_id: vehicle_id || null, action: 'move_vehicle' },
      ipAddress: req.ip, userAgent: req.headers['user-agent'],
    });

    return sendSuccess(res, { student_id, vehicle_id: vehicle_id || null }, 'ย้ายรถสำเร็จ');
  } catch (err) { next(err); }
});

// ─── DELETE /students/:id (soft delete — ลาออก) ─────────────────────────────

router.delete('/students/:id', async (req, res, next) => {
  let conn;
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    const studentId = readIdParam(req, res, 'id');
    if (studentId === null) return;

    conn = await pool.getConnection();
    await conn.beginTransaction();
    const [[st]] = await conn.query(
      `SELECT s.id, s.prefix, s.first_name, s.last_name, s.grade, s.classroom,
              s.vehicle_id, v.plate_no
       FROM students s
       LEFT JOIN vehicles v ON v.id = s.vehicle_id
       WHERE s.id = ? AND s.school_id = ? AND s.is_deleted = FALSE FOR UPDATE`,
      [studentId, schoolId]
    );
    if (!st || (teacherGradeScope(req) && normalizeGrade(st.grade) !== teacherGradeScope(req))) {
      await conn.rollback();
      return sendError(res, 'ไม่พบนักเรียนในสายชั้นที่รับผิดชอบ', [], 404);
    }

    await conn.query(
      `UPDATE students SET is_deleted = TRUE, deleted_at = NOW(), vehicle_id = NULL WHERE id = ? AND school_id = ? AND is_deleted = FALSE`,
      [studentId, schoolId]
    );
    await require('../services/pickupCleanup.service').clearStalePickupAssignments(conn, studentId);  // SCH-STU-7
    await logAudit({
      userId: req.user.id, action: 'DELETE', entityType: 'student', entityId: studentId,
      oldValue: {
        student_name: `${st.prefix || ''}${st.first_name} ${st.last_name}`,
        grade: st.grade, classroom: st.classroom,
        vehicle_id: st.vehicle_id, plate_no: st.plate_no,
      },
      newValue: { action: 'withdraw', is_deleted: true },
      ipAddress: req.ip, userAgent: req.headers['user-agent'], conn, required: true,
    });
    await conn.commit();

    return sendSuccess(res, { student_id: studentId }, 'ลบนักเรียนออกจากระบบเรียบร้อยแล้ว');
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    next(err);
  } finally { if (conn) conn.release(); }
});

// ─── POST /students/bulk-delete — ลบนักเรียนหลายคนพร้อมกัน ────────────────────
// Owner request 2026-11-12: schools that test-imported many rows need to clear
// them without deleting one by one. Same rule as DELETE /students/:id for every
// id: same school, not already deleted, a grade teacher only within their own
// grade; soft delete (restorable from "รายชื่อที่ลบ"), vehicle unlinked, stale
// pickup assignments cleared, one audit row per pupil — all in ONE transaction,
// so either every eligible pupil is withdrawn or none is. Ids that are not
// eligible are reported back, never touched.
const BULK_DELETE_MAX = 500;

router.post('/students/bulk-delete', async (req, res, next) => {
  let conn;
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    const raw = Array.isArray(req.body?.student_ids) ? req.body.student_ids : null;
    if (!raw || raw.length === 0) return sendError(res, 'กรุณาเลือกนักเรียนอย่างน้อย 1 คน', [], 400);
    const ids = [...new Set(raw.map(Number))];
    if (ids.some(id => !Number.isInteger(id) || id <= 0)) return sendError(res, 'รายการนักเรียนไม่ถูกต้อง', [], 400);
    if (ids.length > BULK_DELETE_MAX) return sendError(res, `ลบได้ครั้งละไม่เกิน ${BULK_DELETE_MAX} คน`, [], 400);

    conn = await pool.getConnection();
    await conn.beginTransaction();
    const [rows] = await conn.query(
      `SELECT s.id, s.prefix, s.first_name, s.last_name, s.grade, s.classroom,
              s.vehicle_id, v.plate_no
         FROM students s
         LEFT JOIN vehicles v ON v.id = s.vehicle_id
        WHERE s.id IN (${ids.map(() => '?').join(',')}) AND s.school_id = ? AND s.is_deleted = FALSE
        FOR UPDATE`,
      [...ids, schoolId]
    );
    const teacherGrade = teacherGradeScope(req);
    const eligible = rows.filter(st => !teacherGrade || normalizeGrade(st.grade) === teacherGrade);
    const eligibleIds = new Set(eligible.map(st => st.id));
    const skipped = ids.filter(id => !eligibleIds.has(id));
    if (eligible.length === 0) {
      await conn.rollback();
      return sendError(res, 'ไม่พบนักเรียนที่ลบได้ในรายการที่เลือก', [{ code: 'NONE_ELIGIBLE', skipped }], 404);
    }

    const pickupCleanup = require('../services/pickupCleanup.service');
    await conn.query(
      `UPDATE students SET is_deleted = TRUE, deleted_at = NOW(), vehicle_id = NULL
        WHERE id IN (${eligible.map(() => '?').join(',')}) AND school_id = ? AND is_deleted = FALSE`,
      [...eligible.map(st => st.id), schoolId]
    );
    for (const st of eligible) {
      await pickupCleanup.clearStalePickupAssignments(conn, st.id);  // SCH-STU-7
      await logAudit({
        userId: req.user.id, action: 'DELETE', entityType: 'student', entityId: st.id,
        oldValue: {
          student_name: `${st.prefix || ''}${st.first_name} ${st.last_name}`,
          grade: st.grade, classroom: st.classroom,
          vehicle_id: st.vehicle_id, plate_no: st.plate_no,
        },
        newValue: { action: 'withdraw', is_deleted: true, bulk: true, bulk_size: eligible.length },
        ipAddress: req.ip, userAgent: req.headers['user-agent'], conn, required: true,
      });
    }
    await conn.commit();

    return sendSuccess(res, { deleted: eligible.length, deleted_ids: [...eligibleIds], skipped },
      skipped.length
        ? `ลบนักเรียน ${eligible.length} คนแล้ว · ข้าม ${skipped.length} คน (ลบไปแล้ว หรืออยู่นอกขอบเขตที่รับผิดชอบ)`
        : `ลบนักเรียน ${eligible.length} คนแล้ว กู้คืนได้ที่ "รายชื่อที่ลบ"`);
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    next(err);
  } finally { if (conn) conn.release(); }
});

// ─── POST /students/:id/restore — กู้คืนนักเรียนที่ถูกลบ (ในขอบเขตโรงเรียน) ─────
// Reverses DELETE /students/:id (withdraw). Operators previously had to hand-run
// UPDATE students SET is_deleted=FALSE for a mis-deleted student.
/**
 * M3 one-time LINE bind codes (parent audit 2026-11-08). Full school account
 * only; dark until FEATURE_PARENT_CLAIM_CODE=true (migration 057).
 *   POST /api/school/students/:id/claim-code          → one pupil
 *   POST /api/school/claim-codes  { grade, classroom? } → a whole class/grade
 * The plain code is returned once (for printing); only its hash is stored.
 */
function claimCodesEnabled(res) {
  if (env.features.parentClaimCode === true) return true;
  sendError(res, 'ยังไม่เปิดใช้งานรหัสผูกบัญชี LINE', [{ code: 'FEATURE_DISABLED' }], 404);
  return false;
}

router.post('/students/:id/claim-code', requireFullSchoolScope, async (req, res, next) => {
  try {
    if (!claimCodesEnabled(res)) return;
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    const id = readIdParam(req, res, 'id');
    if (id === null) return;
    const claimSvc = require('../services/parentClaimCode.service');
    const rows = await claimSvc.issueForStudents({
      schoolId, studentIds: [id], userId: req.user.id, ip: req.ip, ua: req.headers['user-agent'],
    });
    if (!rows.length) return sendError(res, 'ไม่พบนักเรียน', [], 404);
    return sendSuccess(res, { codes: rows, valid_days: claimSvc.VALID_DAYS }, 'ออกรหัสผูกบัญชีแล้ว', null, 201);
  } catch (err) { next(err); }
});

router.post('/claim-codes', requireFullSchoolScope, async (req, res, next) => {
  try {
    if (!claimCodesEnabled(res)) return;
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    const grade = typeof req.body?.grade === 'string' ? req.body.grade.trim() : '';
    const classroom = typeof req.body?.classroom === 'string' ? req.body.classroom.trim() : '';
    if (!grade || grade.length > 20 || classroom.length > 30) {
      return sendError(res, 'กรุณาเลือกระดับชั้น', [{ field: 'grade', message: 'กรุณาเลือกระดับชั้น' }], 400);
    }
    const claimSvc = require('../services/parentClaimCode.service');
    // Tolerant grade match: students.grade is stored in several spellings.
    const grades = gradeEquivalents(grade);
    const [students] = await pool.query(
      `SELECT id FROM students WHERE school_id = ? AND is_deleted = FALSE
          AND grade IN (${grades.map(() => '?').join(',')})${classroom ? ' AND classroom = ?' : ''}
        ORDER BY id LIMIT ?`,
      [schoolId, ...grades, ...(classroom ? [classroom] : []), claimSvc.BULK_MAX]
    );
    if (!students.length) return sendError(res, 'ไม่พบนักเรียนในชั้นที่เลือก', [], 404);
    const rows = await claimSvc.issueForStudents({
      schoolId, studentIds: students.map(s => s.id), userId: req.user.id, ip: req.ip, ua: req.headers['user-agent'],
    });
    return sendSuccess(res, { codes: rows, valid_days: claimSvc.VALID_DAYS }, `ออกรหัสผูกบัญชีแล้ว ${rows.length} คน`, null, 201);
  } catch (err) { next(err); }
});

/**
 * POST /api/school/students/:id/parent-line/unlink   body: { reason }
 * P-04 (parent audit 2026-11-08, owner-approved): a full school account can
 * cut the LINE binding(s) of this pupil's parent(s) — wrong person bound,
 * custody dispute, lost phone. The binding is keyed on the parent PHONE, so
 * it ends that LINE account's access to every child filed under the phone;
 * a legitimate parent can bind again. Audited; the unbound LINE account is
 * told (best effort). Grade teachers cannot do this.
 */
router.post('/students/:id/parent-line/unlink', requireFullSchoolScope, async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    const id = readIdParam(req, res, 'id');
    if (id === null) return;
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
    if (reason.length < 3 || reason.length > 200) {
      return sendError(res, 'กรุณาระบุเหตุผล (3–200 ตัวอักษร)', [{ field: 'reason', message: 'กรุณาระบุเหตุผล' }], 400);
    }

    const [[student]] = await pool.query(
      'SELECT id FROM students WHERE id = ? AND school_id = ? AND is_deleted = FALSE LIMIT 1',
      [id, schoolId]
    );
    if (!student) return sendError(res, 'ไม่พบนักเรียน', [], 404);

    const [bindings] = await pool.query(
      `SELECT DISTINCT lb.line_user_id, lb.phone
         FROM parent_student ps
         JOIN parents p ON p.id = ps.parent_id AND p.is_deleted = FALSE
         JOIN line_bindings lb ON lb.phone = p.phone AND lb.is_active = TRUE
        WHERE ps.student_id = ? AND ps.approved = TRUE`,
      [id]
    );
    // M2: co-guardians on the same parent phone(s) are cut too.
    let coPhones = [];
    if (env.features.coGuardian === true) {
      const [rows] = await pool.query(
        `SELECT DISTINCT cg.phone
           FROM parent_student ps
           JOIN parents p ON p.id = ps.parent_id AND p.is_deleted = FALSE
           JOIN line_co_guardians cg ON cg.phone = p.phone AND cg.is_active = TRUE
          WHERE ps.student_id = ? AND ps.approved = TRUE`,
        [id]
      );
      coPhones = rows.map(r => r.phone);
    }
    if (!bindings.length && !coPhones.length) return sendError(res, 'ผู้ปกครองของนักเรียนคนนี้ยังไม่ได้ผูก LINE', [], 404);

    const lineSvc = require('../services/line.service');
    for (const b of bindings) {
      // Audit first (required): no unbind may happen without its record.
      await logAudit({
        userId: req.user.id, action: 'DELETE', entityType: 'line_binding', entityId: id,
        oldValue: { student_id: id, phone_last4: String(b.phone || '').slice(-4) },
        newValue: { reason },
        ipAddress: req.ip, userAgent: req.headers['user-agent'], required: true,
      });
      await lineSvc.unbindLineUser(b.line_user_id);
      try {
        await lineSvc.sendTextMessage(b.line_user_id,
          'โรงเรียนได้ยกเลิกการผูกบัญชี LINE ของท่านกับข้อมูลนักเรียนแล้ว หากไม่ถูกต้อง กรุณาติดต่อโรงเรียน');
      } catch { /* best effort: the unbind already happened */ }
    }
    let coRemoved = 0;
    if (coPhones.length) {
      const coSvc = require('../services/coGuardian.service');
      await logAudit({
        userId: req.user.id, action: 'DELETE', entityType: 'line_co_guardian', entityId: id,
        oldValue: { student_id: id, phones_last4: coPhones.map(p => String(p || '').slice(-4)) },
        newValue: { reason },
        ipAddress: req.ip, userAgent: req.headers['user-agent'], required: true,
      });
      for (const phone of coPhones) {
        const removed = await coSvc.removeAllForPhone(phone);
        coRemoved += removed.length;
        for (const lu of removed) {
          try {
            await lineSvc.sendTextMessage(lu,
              'โรงเรียนได้ยกเลิกการผูกบัญชี LINE ของท่านกับข้อมูลนักเรียนแล้ว หากไม่ถูกต้อง กรุณาติดต่อโรงเรียน');
          } catch { /* best effort */ }
        }
      }
    }
    return sendSuccess(res, { unlinked: bindings.length + coRemoved }, 'ยกเลิกการผูก LINE ของผู้ปกครองแล้ว');
  } catch (err) { next(err); }
});

router.post('/students/:id/restore', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    const studentId = readIdParam(req, res, 'id');
    if (studentId === null) return;

    const result = await schoolSvc.restoreStudent(pool, {
      schoolId, studentId, actorId: req.user.id,
      gradeScope: teacherGradeScope(req),
      grade: req.body?.grade, classroom: req.body?.classroom,
      ip: req.ip, userAgent: req.headers['user-agent'],
    });

    return sendSuccess(res, result, result.status === 'RESTORED' ? 'กู้คืนนักเรียนสำเร็จ' : 'นักเรียนรายนี้ใช้งานอยู่แล้ว');
  } catch (err) { next(err); }
});

// ─── GET /vehicles/all (for vehicle dropdown) ───────────────────────────────

router.get('/vehicles/all', async (req, res, next) => {
  try {
    // Phase 10.13A-22A — include active_students so province-variant duplicates
    // (0 students, with a canonical sibling) can be marked for the UI to hide.
    const [rows] = await pool.query(
      // owner_name (a person's name) is intentionally NOT selected here: this is
      // the cross-school assignment dropdown (province-shared fleet). Plate +
      // type identify the vehicle; the owner name stays on the owning school's
      // GET /school/vehicles only (PDPA data minimization).
      `SELECT v.id, v.plate_no, v.vehicle_type,
              (SELECT COUNT(*) FROM students s
                WHERE s.vehicle_id = v.id AND COALESCE(s.is_deleted, FALSE) = FALSE) AS active_students
       FROM vehicles v WHERE v.is_deleted = FALSE ORDER BY v.plate_no`
    );
    const { annotateVehicleList } = require('../services/vehicleDedup.service');
    return sendSuccess(res, annotateVehicleList(rows));
  } catch (err) { next(err); }
});

// ─── GET /vehicles/check-plate (Phase 10.13A-15) ────────────────────────────
// Read-only duplicate preflight: warns the UI about existing exact/normalized/
// province-variant vehicles BEFORE the operator saves. Never writes.
router.get('/vehicles/check-plate', async (req, res, next) => {
  try {
    const { findPlateMatches, classifyPlateAgainstDb, preflightStatus } = require('../services/vehicleDedup.service');
    const { buildDisplayPlate } = require('../utils/plateIdentity');
    const { validatePlateNo } = require('../utils/vehiclePlate');
    const { plate_no, plate_prefix, plate_number, province } = req.query;
    const schoolId = resolveSchoolId(req);
    // Structured fields take precedence; fall back to legacy plate_no.
    const structured = (plate_prefix != null || plate_number != null || province != null);
    const plateInput = structured ? { plate_prefix, plate_number, province } : plate_no;
    const plateStr = structured ? buildDisplayPlate(plateInput) : plate_no;
    const validation = validatePlateNo(plateStr);
    if (!validation.valid) {
      return sendSuccess(res, {
        status: 'INVALID', candidates: [],
        classification: { code: validation.code, message: validation.error },
      });
    }

    // Phase 10.13A-25B — status comes from the deterministic, province-alias-aware
    // classification (so กทม↔กรุงเทพมหานคร dups are flagged); findPlateMatches only
    // contributes its normalized/variant candidate list.
    const classification = await classifyPlateAgainstDb(pool, plateInput, { schoolId });
    let candidates = [];
    try { candidates = (await findPlateMatches(plateStr)).candidates || []; } catch { /* invalid/ambiguous */ }
    if (classification.vehicle_id && classification.display_plate
        && !candidates.some((c) => c.plate_no === classification.display_plate)) {
      candidates = [{ plate_no: classification.display_plate, duplicate_type: classification.code }, ...candidates];
    }
    const status = preflightStatus(classification);
    // Phase 10.13A-27 — don't reveal WHICH other school owns a conflicting plate
    // to a school user (the message + display_plate are enough). Admins keep it.
    if (req.user.role !== 'admin' && classification) { delete classification.school_id; delete classification.school_name; }
    return sendSuccess(res, { status, candidates, classification });
  } catch (err) { return next(err); }
});

// ─── POST /vehicles ──────────────────────────────────────────────────────────

router.post('/vehicles', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    const { plate_no, plate_prefix, plate_number, plate_province, vehicle_type, driver_name, driver_phone, owner_name } = req.body;
    if (teacherGradeScope(req) && [driver_name, driver_phone, owner_name].some(v => String(v || '').trim())) {
      return sendError(res, 'ครูประจำสายชั้นเพิ่มได้เฉพาะข้อมูลรถ กรุณาให้บัญชีหลักโรงเรียนจัดการคนขับและเจ้าของรถ', [], 403);
    }

    // Phase 10.13A-22 — prefer structured plate fields (หมวดอักษร / เลขทะเบียน /
    // จังหวัด); the backend builds the canonical display plate_no so operators
    // cannot free-type spacing/province variants. Legacy free-text plate_no is
    // still accepted for compatibility.
    const { validatePlateNo, isProvinceVariant, buildStructuredPlate } = require('../utils/vehiclePlate');
    let effectivePlateNo = plate_no;
    if (plate_prefix != null || plate_number != null || plate_province != null) {
      const built = buildStructuredPlate({ prefix: plate_prefix, number: plate_number, province: plate_province });
      if (!built.valid) return sendError(res, built.error, [{ code: built.code }], 400);
      effectivePlateNo = built.plateNo;
    }

    // Phase 10.6B — whitespace/dash-agnostic plate validation. The duplicate
    // check below uses normalized_plate, so users entering "นข 2210 ลำปาง" /
    // "นข2210ลำปาง" / "นข-2210-ลำปาง" all reuse the same vehicle row.
    const validation = validatePlateNo(effectivePlateNo);
    if (!validation.valid) return sendError(res, validation.error, [], 400);
    const { trimmed: trimmedPlate, normalized: normalizedPlate } = validation;

    const crypto = require('crypto');
    const vehicleId = 'V-' + crypto.createHash('sha256').update(trimmedPlate).digest('hex').substring(0, 12);

    const conn = await pool.getConnection();
    let driverAccountCreated = false;
    let driverTemporaryPassword = null;

    try {
      await conn.beginTransaction();

      // 1. Create or reuse vehicle (dedup by normalized_plate, not raw plate)
      // SCH-VEH-2b (school audit 2026-11-08): only an ACTIVE row is reused. A
      // soft-deleted plate falls through to classifyPlateAgainstDb, which
      // answers 409 so the school goes through the restore request instead of
      // silently reviving the deleted vehicle (and attaching a driver to it).
      const [[existingVehicle]] = await conn.query(
        `SELECT id FROM vehicles WHERE normalized_plate = ? AND is_deleted = FALSE`,
        [normalizedPlate]
      );
      const vId = existingVehicle ? existingVehicle.id : vehicleId;
      if (!existingVehicle) {
        // Phase 10.13A-25B — alias-aware conflict classification. Exact-normalized
        // reuse is handled above; here any remaining conflict is blocked, including
        // province aliases (กทม↔กรุงเทพมหานคร), soft-deleted vehicles, and
        // province-omitted/ambiguous plates — superseding the 10.13A-13 guard.
        const { classifyPlateAgainstDb } = require('../services/vehicleDedup.service');
        const conflict = await classifyPlateAgainstDb(conn, trimmedPlate, { schoolId });
        if (conflict.code !== 'VALID_NEW_VEHICLE') {
          const softOrFormat = conflict.code === 'AMBIGUOUS_PLATE_NEEDS_PROVINCE' || conflict.code === 'PLATE_FORMAT_INVALID';
          const e = new Error(conflict.message || 'พบทะเบียนรถนี้ในระบบแล้ว กรุณาตรวจสอบทะเบียนและจังหวัด');
          e.statusCode = softOrFormat ? 400 : 409;
          e.errors = [{
            code: conflict.code,
            vehicle_id: conflict.vehicle_id || null,
            existing_plate: conflict.display_plate || null,
            is_deleted: conflict.is_deleted || false,
            school_id: req.user.role === 'admin' ? (conflict.school_id || null) : null,  // 10.13A-27: hide other-school id from school users
          }];
          throw e;
        }
        // Phase 10.13B-3 — store canonical_plate so the DB unique
        // (uq_vehicles_active_canonical) enforces alias-aware identity.
        const { canonicalPlateForStorage } = require('../utils/plateIdentity');
        await conn.query(
          `INSERT INTO vehicles (id, plate_no, normalized_plate, canonical_plate, vehicle_type, owner_name) VALUES (?, ?, ?, ?, ?, ?)`,
          [vehicleId, trimmedPlate, normalizedPlate, canonicalPlateForStorage(trimmedPlate), vehicle_type || 'รถตู้', (owner_name && String(owner_name).trim().slice(0, 100)) || null]
        );
      } else if (owner_name && String(owner_name).trim()) {
        // Reusing an existing active vehicle (e.g. selectExisting): fill a BLANK
        // owner only — never clobber an owner another school may have set, since
        // the fleet is shared province-wide. slice(0,100) matches VARCHAR(100).
        await conn.query(
          `UPDATE vehicles SET owner_name = ? WHERE id = ? AND (owner_name IS NULL OR owner_name = '')`,
          [String(owner_name).trim().slice(0, 100), vId]
        );
      }

      // 2. Create/reuse driver profile + login user + assignment, with the user
      //    linked to the profile via users.driver_id (Phase 10.13A-18). Dedups
      //    the drivers profile (by phone/name) and the user (by normalized
      //    username); throws 409 DRIVER_USER_PROFILE_CONFLICT if the user is
      //    already linked to a different driver profile.
      if (driver_name) {
        const { linkOrCreateDriverForVehicle } = require('../services/driverProfile.service');
        const { userCreated, temporaryPassword } = await linkOrCreateDriverForVehicle(conn, {
          driverName: driver_name,
          driverPhone: driver_phone,
          normalizedPlate,
          plateNo: trimmedPlate,
          vehicleId: vId,
          schoolId,
        });
        driverAccountCreated = userCreated;
        driverTemporaryPassword = temporaryPassword || null;
      }

      await logAudit({
        userId: req.user.id, action: 'CREATE', entityType: 'vehicle', entityId: vId,
        newValue: { plate_no: trimmedPlate, normalized_plate: normalizedPlate, vehicle_type, driver_name, driverAccountCreated },
        ipAddress: req.ip, userAgent: req.headers['user-agent'], conn,
      });

      await conn.commit();

      const responseData = { vehicle_id: vId, plate_no: trimmedPlate };
      if (driverAccountCreated) {
        responseData.driver_credentials = {
          username: trimmedPlate,
          temporary_password: driverTemporaryPassword,
          message: 'ชื่อผู้ใช้คือทะเบียนรถ รหัสผ่านชั่วคราวแสดงเพียงครั้งเดียว กรุณาส่งให้คนขับ คนขับต้องเปลี่ยนรหัสผ่านเมื่อเข้าสู่ระบบครั้งแรก',
        };
      }

      return sendSuccess(res, responseData,
        driverAccountCreated ? 'เพิ่มรถและสร้างบัญชีคนขับสำเร็จ' : 'เพิ่มรถสำเร็จ',
        null, 201);
    } catch (err) {
      await conn.rollback();
      // Phase 10.13B-3 — a concurrent add that raced past the code-level guard
      // hits the DB unique; map it to the same clear Thai duplicate message.
      if (err && err.code === 'ER_DUP_ENTRY' && /uq_vehicles_active_canonical/.test(err.sqlMessage || err.message || '')) {
        const e = new Error('ทะเบียนรถนี้มีอยู่ในระบบแล้ว กรุณาตรวจสอบรถเดิมก่อนเพิ่มใหม่');
        e.statusCode = 409;
        e.errors = [{ code: 'DUPLICATE_ACTIVE_VEHICLE' }];
        throw e;
      }
      throw err;
    } finally {
      conn.release();
    }
  } catch (err) { next(err); }
});

// CS5-02 — normalise a client-supplied value into a Bangkok calendar date
// before it reaches a DATE column.
//
// The two shapes are NOT interchangeable and must not be collapsed by
// slicing. A bare 'YYYY-MM-DD' is already a calendar date, and re-parsing it
// would reinterpret it as UTC midnight and shift it back a day. Anything else
// is an instant — including the '2026-08-04T17:00:00.000Z' that a stale
// frontend bundle still sends for 2026-08-05 — and the Bangkok date of that
// instant is what belongs in the column. `toBangkokDate` is not enough on its
// own here: its date-prefix rule slices an instant string rather than
// converting it, which is the very off-by-one this route is fixing.
// Returns undefined for input that is neither, so the caller can answer 400
// rather than silently storing a wrong or NULL date.
function toCalendarDate(value) {
  const s = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const parsed = new Date(s);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return toBangkokDate(parsed);
}

// ─── PUT /vehicles/:id — แก้ไขข้อมูลรถในขอบเขตโรงเรียน (ลดการพึ่งแอดมิน) ─────────
// School self-service: edit vehicle type / owner / insurance for a vehicle that
// serves this school. Does NOT touch plate identity or driver assignment (Tier 3).
router.put('/vehicles/:id', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    const vehicleId = req.params.id;
    const gradeScope = teacherGradeScope(req);
    const b = req.body || {};
    // SCH-VEH-3 (owner decision 2026-11-08): insurance of a shared vehicle is
    // maintained by the vehicle owner/driver (driver profile), not by any one
    // of the schools that ride it — a school's value fed vehicle eligibility
    // for every school. Schools still see it (GET /vehicles).
    const INSURANCE_FIELDS = ['insurance_status', 'insurance_type', 'insurance_expiry'];
    if (INSURANCE_FIELDS.some((k) => Object.prototype.hasOwnProperty.call(req.body || {}, k))) {
      return sendError(res, 'ข้อมูลประกันรถให้เจ้าของรถหรือคนขับแก้ไขในระบบคนขับ', [{ code: 'INSURANCE_OWNER_ONLY' }], 403);
    }
    const editable = new Set(['vehicle_type', 'owner_name', 'owner_phone']);
    if (gradeScope && Object.keys(b).some(key => !editable.has(key))) {
      return sendError(res, 'แก้ไขได้เฉพาะประเภทและเจ้าของรถ', [], 403);
    }
    const sets = [], params = [], newVal = {};
    // whitelist of editable columns (column names are hardcoded → safe to interpolate)
    const strField = (key, max) => {
      if (b[key] === undefined) return;
      const v = (b[key] === null || String(b[key]).trim() === '') ? null : String(b[key]).trim().slice(0, max);
      sets.push(`${key} = ?`); params.push(v); newVal[key] = v;
    };
    strField('vehicle_type', 50);
    strField('owner_name', 100);
    strField('owner_phone', 20);
    if (!sets.length) return sendError(res, 'ไม่มีข้อมูลที่ต้องแก้ไข', [], 400);

    const conn = gradeScope ? await pool.getConnection() : null;
    const db = conn || pool;
    try {
      if (conn) {
        await conn.beginTransaction();
        // Lock a current pupil link first, then the vehicle. Its existence in
        // this school and grade authorizes shared-master edits (owner decision).
        const [[rider]] = await conn.query(
          `SELECT id FROM students WHERE vehicle_id = ? AND school_id = ?
             AND grade IN (?) AND is_deleted = FALSE ORDER BY id LIMIT 1 FOR UPDATE`,
          [vehicleId, schoolId, gradeEquivalents(gradeScope)]
        );
        if (!rider) {
          const err = new Error('ไม่พบรถที่นักเรียนในสายชั้นของท่านใช้งาน');
          err.statusCode = 404; throw err;
        }
      } else if (!await ppSvc.validateVehicleServesSchool(vehicleId, schoolId)) {
        const err = new Error('ไม่พบรถคันนี้ในโรงเรียนของท่าน');
        err.statusCode = 404; throw err;
      }
      const [[old]] = await db.query(
        `SELECT id, vehicle_type, owner_name, owner_phone, insurance_status, insurance_type, insurance_expiry
           FROM vehicles WHERE id = ? AND is_deleted = FALSE${conn ? ' FOR UPDATE' : ''}`,
        [vehicleId]
      );
      if (!old) { const err = new Error('ไม่พบรถในระบบ'); err.statusCode = 404; throw err; }
      params.push(vehicleId);
      await db.query(`UPDATE vehicles SET ${sets.join(', ')} WHERE id = ?`, params);

      await logAudit({
        userId: req.user.id, action: 'UPDATE', entityType: 'vehicle', entityId: vehicleId,
        oldValue: {
          vehicle_type: old.vehicle_type, owner_name: old.owner_name, owner_phone: old.owner_phone,
          // CS5-02 — store the previous Bangkok calendar date in the audit.
          insurance_status: old.insurance_status, insurance_type: old.insurance_type,
          insurance_expiry: toBangkokDate(old.insurance_expiry),
        },
        newValue: newVal, ipAddress: req.ip, userAgent: req.headers['user-agent'], ...(conn ? { conn, required: true } : {}),
      });
      if (conn) await conn.commit();
      return sendSuccess(res, { vehicle_id: vehicleId }, 'แก้ไขข้อมูลรถสำเร็จ');
    } catch (err) {
      if (conn) await conn.rollback();
      throw err;
    } finally {
      if (conn) conn.release();
    }
  } catch (err) { next(err); }
});

// ─── Driver account of a vehicle (owner decision 2026-11-13) ────────────────
// The driver login belongs to the vehicle (username = plate). Every school
// whose pupils ride the vehicle may reset its password and change the driver;
// scope is proven in driverAccountSelfService (students.vehicle_id link).
// Main school account only — grade teachers cannot manage accounts.
const driverAcctSvc = require('../services/driverAccountSelfService.service');
function driverActor(req) {
  return { id: req.user.id, role: req.user.role, ip: req.ip, userAgent: req.headers['user-agent'] };
}
function driverScopeForSchool(req, res) {
  const schoolId = resolveSchoolId(req);
  if (!schoolId) {
    sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    return null;
  }
  return { schoolId };
}

router.post('/vehicles/:id/driver/reset-password', requireFullSchoolScope, async (req, res, next) => {
  try {
    const scope = driverScopeForSchool(req, res);
    if (!scope) return;
    const out = await driverAcctSvc.resetDriverPassword(pool, { vehicleId: req.params.id, scope, actor: driverActor(req) });
    return sendSuccess(res, out, 'รีเซ็ตรหัสผ่านคนขับแล้ว รหัสชั่วคราวแสดงครั้งเดียว คนขับต้องเปลี่ยนรหัสเมื่อเข้าสู่ระบบ');
  } catch (err) { next(err); }
});

router.put('/vehicles/:id/driver', requireFullSchoolScope, async (req, res, next) => {
  try {
    const scope = driverScopeForSchool(req, res);
    if (!scope) return;
    const b = req.body || {};
    const out = await driverAcctSvc.updateDriverDetails(pool, {
      vehicleId: req.params.id, scope, actor: driverActor(req), name: b.name, phone: b.phone,
    });
    return sendSuccess(res, out, 'แก้ไขข้อมูลคนขับแล้ว');
  } catch (err) { next(err); }
});

router.post('/vehicles/:id/driver/replace', requireFullSchoolScope, async (req, res, next) => {
  try {
    const scope = driverScopeForSchool(req, res);
    if (!scope) return;
    const b = req.body || {};
    const out = await driverAcctSvc.replaceDriver(pool, {
      vehicleId: req.params.id, scope, actor: driverActor(req), name: b.name, phone: b.phone, reason: b.reason,
    });
    return sendSuccess(res, out, 'เปลี่ยนคนขับแล้ว คนขับเดิมเข้าระบบไม่ได้อีก รหัสชั่วคราวแสดงครั้งเดียว');
  } catch (err) { next(err); }
});

// Re-enable the plate account the admin deactivated (not a deleted one).
router.post('/vehicles/:id/driver/reactivate', requireFullSchoolScope, async (req, res, next) => {
  try {
    const scope = driverScopeForSchool(req, res);
    if (!scope) return;
    const out = await driverAcctSvc.reactivateDriverAccount(pool, { vehicleId: req.params.id, scope, actor: driverActor(req) });
    return sendSuccess(res, out, 'เปิดใช้งานบัญชีคนขับแล้ว คนขับเข้าสู่ระบบด้วยรหัสผ่านเดิมได้ หากเปลี่ยนคนขับให้ใช้ "เปลี่ยนคนขับ"');
  } catch (err) { next(err); }
});

// ─── POST /emergencies/:id/close — โรงเรียนปิดเหตุฉุกเฉินของรถที่นักเรียนใช้ ─────
router.post('/emergencies/:id/close', requireFullSchoolScope, async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    const id = readIdParam(req, res, 'id');
    if (id === null) return;
    const emSvc = require('../services/emergencyAdmin.service');
    const b = req.body || {};
    const out = await emSvc.closeEmergencyScoped(pool, {
      id, result: b.result, note: b.note,
      actor: { id: req.user.id, role: req.user.role, name: req.user.displayName || req.user.username, ip: req.ip, userAgent: req.headers['user-agent'] },
      scope: { schoolId },
    });
    return sendSuccess(res, out, 'ปิดเหตุฉุกเฉินแล้ว');
  } catch (err) { next(err); }
});

// ─── GET /audit-logs ─────────────────────────────────────────────────────────
// Audit trail for school actions

router.get('/audit-logs', requireFullSchoolScope, exportFormatLimiter, async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);

    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const per_page = Math.min(100, Math.max(1, parseInt(req.query.per_page, 10) || 30));
    const offset = (page - 1) * per_page;
    const { action, date_from, date_to } = req.query;
    // Shared with /api/reports and the other three routers: a shape-only
    // regex accepted 2026-13-45. Ignore-if-invalid behaviour is unchanged.
    const isValidDate = isCalendarDate;

    // Match each entity_type against its OWN id space: 'student' ids live in
    // students, 'roster_request' ids live in roster_change_requests (a separate
    // BIGINT sequence). A merged IN(...) leaked another school's roster_request
    // audit row whenever its rcr.id numerically collided with one of this
    // school's student ids.
    let scopeWhere = `((u.scope_id = ? AND u.scope_type = 'SCHOOL')
       OR (al.entity_type = 'student' AND al.entity_id IN (
         SELECT CAST(s.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci FROM students s WHERE s.school_id = ?
       ))
       OR (al.entity_type = 'roster_request' AND al.entity_id IN (
         SELECT CAST(rcr.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci FROM roster_change_requests rcr WHERE rcr.school_id = ?
       )))`;
    const params = [schoolId, schoolId, schoolId];

    if (action) { scopeWhere += ' AND al.action = ?'; params.push(action); }
    if (date_from && isValidDate(date_from)) { scopeWhere += ' AND al.created_at >= ?'; params.push(`${date_from} 00:00:00`); }
    if (date_to && isValidDate(date_to)) { scopeWhere += ' AND al.created_at <= ?'; params.push(`${date_to} 23:59:59`); }

    // CSV export mode
    if (req.query.format === 'csv') {
      // Audit 2026-06-18 (limitations): +1 row to detect truncation.
      const [rows] = await pool.query(
        `SELECT al.id, al.action, al.entity_type, al.entity_id,
                al.old_value, al.new_value, al.created_at,
                u.display_name AS actor_name, u.role AS actor_role
         FROM audit_logs al LEFT JOIN users u ON u.id = al.user_id
         WHERE ${scopeWhere} ORDER BY al.created_at DESC LIMIT 5001`,
        params
      );
      const truncated = rows.length > 5000;
      const csv = auditRowsToCsv(rows.slice(0, 5000));
      if (!await auditExportBeforeSend(req, res, {
        entityType: 'audit_csv', entityId: schoolId,
        metadata: { format: 'csv', role: req.user.role, scope: schoolId, truncated },
      })) return;
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename=audit_school_${todayBangkok()}.csv`);
      if (truncated) res.setHeader('X-Truncated', 'true');
      return res.send('\uFEFF' + csv +
        (truncated ? '\n"# \u0E41\u0E2A\u0E14\u0E07 5000 \u0E41\u0E16\u0E27\u0E25\u0E48\u0E32\u0E2A\u0E38\u0E14 \u2014 \u0E23\u0E30\u0E1A\u0E38\u0E0A\u0E48\u0E27\u0E07\u0E27\u0E31\u0E19\u0E17\u0E35\u0E48\u0E40\u0E1E\u0E37\u0E48\u0E2D\u0E14\u0E39\u0E17\u0E31\u0E49\u0E07\u0E2B\u0E21\u0E14"' : ''));
    }

    const [[{ total }]] = await pool.query(
      `SELECT COUNT(*) AS total FROM audit_logs al LEFT JOIN users u ON u.id = al.user_id WHERE ${scopeWhere}`, params
    );

    const [rows] = await pool.query(
      `SELECT al.id, al.user_id, al.action, al.entity_type, al.entity_id,
              al.old_value, al.new_value, al.created_at,
              u.display_name AS actor_name, u.role AS actor_role
       FROM audit_logs al
       LEFT JOIN users u ON u.id = al.user_id
       WHERE ${scopeWhere}
       ORDER BY al.created_at DESC
       LIMIT ? OFFSET ?`,
      [...params, per_page, offset]
    );

    // Redact PII in old_value/new_value before returning JSON, matching the CSV
    // branch above and the province, affiliation and admin handlers — school was
    // the only one of the four still returning them raw. Verified against the
    // sandbox: an audit row carrying parent_phone and line_user_id came back as
    // "0812345678" and "U1234567890abcdef" here, and as "081****678" and
    // "U1234567…[redacted]" everywhere else.
    //
    // A school does see its own students' guardian phones through
    // /api/school/students, so the phone is not new exposure there — but
    // line_user_id is not surfaced to this role anywhere else, and the scope
    // filter admits transfer and roster rows whose values describe another
    // school's record.
    //
    // redactAuditValue is imported at module scope. Do NOT re-declare it inside
    // this handler: a function-scoped const shadows it for the whole function and
    // puts the CSV branch above into a temporal dead zone, which is how the same
    // change turned ?format=csv into a 500 in admin.routes.js.
    const redactVal = (v) => {
      if (v === null || v === undefined) return v;
      const t = redactAuditValue(v);
      try { return JSON.parse(t); } catch { return t; }
    };
    const safeRows = rows.map((r) => ({
      ...r, old_value: redactVal(r.old_value), new_value: redactVal(r.new_value),
    }));

    return sendSuccess(res, safeRows, 'OK', { page, per_page, total });
  } catch (err) { next(err); }
});

// ─── GET /students/template ──────────────────────────────────────────────────
// Download Excel template for student import

router.get('/students/template', importExportLimiter, async (req, res, next) => {
  try {
    const wb = new ExcelJS.Workbook();

    // Sheet 1: Data entry
    const ws = wb.addWorksheet('ข้อมูลนักเรียน');
    ws.columns = [
      { header: 'รหัสนักเรียน*', key: 'id', width: 16 },
      { header: 'คำนำหน้า', key: 'prefix', width: 14 },
      { header: 'ชื่อ*', key: 'first_name', width: 18 },
      { header: 'นามสกุล*', key: 'last_name', width: 18 },
      { header: 'ระดับชั้น', key: 'grade', width: 12 },
      { header: 'ห้อง', key: 'classroom', width: 10 },
      { header: 'ทะเบียนรถ', key: 'plate_no', width: 22 },
      { header: 'ใช้บริการเช้า', key: 'morning', width: 14 },
      { header: 'ใช้บริการเย็น', key: 'evening', width: 14 },
      { header: 'ชื่อผู้ปกครอง', key: 'parent_name', width: 20 },
      { header: 'เบอร์โทรผู้ปกครอง', key: 'parent_phone', width: 18 },
    ];

    // Style header row
    ws.getRow(1).eachCell(cell => {
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E40AF' } };
      cell.alignment = { horizontal: 'center' };
    });

    // Example row
    ws.addRow({
      id: 22001, prefix: 'เด็กชาย', first_name: 'สมชาย', last_name: 'ใจดี',
      grade: 'ป.3', classroom: '1', plate_no: 'นข 2210 ลำปาง',
      morning: 'Y', evening: 'Y', parent_name: 'นายสมศักดิ์ ใจดี', parent_phone: '0812345678',
    });

    // Sheet 2: Instructions
    const guide = wb.addWorksheet('คู่มือการใช้งาน');
    guide.getColumn('A').width = 60;
    const instructions = [
      'คู่มือการนำเข้าข้อมูลนักเรียน',
      '',
      'ขั้นตอน:',
      '1. กรอกข้อมูลในชีต "ข้อมูลนักเรียน"',
      '2. คอลัมน์ที่มีเครื่องหมาย * เป็นข้อมูลบังคับ',
      '3. บันทึกไฟล์เป็น .xlsx แล้วอัปโหลดเข้าระบบ',
      '',
      'รายละเอียดคอลัมน์:',
      '• รหัสนักเรียน* — ตัวเลข ต้องไม่ซ้ำกับที่มีในระบบ',
      '• คำนำหน้า — เด็กชาย, เด็กหญิง, นาย, นางสาว, นาง',
      '• ชื่อ* — ชื่อจริงของนักเรียน',
      '• นามสกุล* — นามสกุลของนักเรียน',
      '• ระดับชั้น — เช่น ป.1, ป.2, ม.1, ม.3',
      '• ห้อง — เช่น 1, 2, 1/1',
      '• ทะเบียนรถ — ทะเบียนรถรับส่งที่ใช้ ถ้าไม่มีให้เว้นว่าง',
      '• ใช้บริการเช้า — Y = ใช้, N = ไม่ใช้ (ค่าเริ่มต้น Y)',
      '• ใช้บริการเย็น — Y = ใช้, N = ไม่ใช้ (ค่าเริ่มต้น Y)',
      '• ชื่อผู้ปกครอง — ชื่อผู้ปกครองหรือผู้ดูแล',
      '• เบอร์โทรผู้ปกครอง — ตัวเลข 10 หลัก เช่น 0812345678',
      '',
      'หมายเหตุ:',
      '• ลบแถวตัวอย่าง (แถวที่ 2) ก่อนกรอกข้อมูลจริง',
      '• ระบบจะเพิ่มเฉพาะนักเรียนในโรงเรียนของท่านเท่านั้น',
      '• ถ้ารหัสนักเรียนซ้ำ ระบบจะข้ามแถวนั้นและแจ้งผลให้ทราบ',
    ];
    instructions.forEach((text, i) => {
      const row = guide.getRow(i + 1);
      row.getCell(1).value = text;
      if (i === 0) row.getCell(1).font = { bold: true, size: 14 };
    });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename=student_import_template.xlsx');
    await wb.xlsx.write(res);
    res.end();
  } catch (err) { next(err); }
});

// ─── POST /students/import ──────────────────────────────────────────────────
// Import students from Excel file

router.post('/students/import', importExportLimiter, requireFullSchoolScope, importUpload.single('file'), async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    if (!req.file) return sendError(res, 'กรุณาเลือกไฟล์ (.xlsx หรือ .csv)', [], 400);

    // Audit 2026-06-18 (fileupload-import): validate the real bytes, not just the
    // extension. Reject legacy .xls (OLE2) up front with a clear message — ExcelJS
    // cannot parse it and previously threw an unhandled 500. The orphaned upload
    // is removed by the finally block at the end of the handler.
    let head;
    try { head = fs.readFileSync(req.file.path).subarray(0, 16); } catch { head = Buffer.alloc(0); }
    if (isOle2(head)) {
      return sendError(res, 'ไฟล์ .xls (รุ่นเก่า) ไม่รองรับ กรุณาบันทึกเป็น .xlsx หรือ .csv', [], 400);
    }
    if (!isAllowedImport(head)) {
      return sendError(res, 'ไฟล์ไม่ถูกต้อง รองรับเฉพาะ .xlsx หรือ .csv', [], 400);
    }

    const ext = path.extname(req.file.originalname).toLowerCase();
    const rows = [];

    if (ext === '.csv') {
      // Parse CSV (UTF-8 with BOM support)
      // Medium fix: use a proper RFC 4180 CSV parser that handles quoted
      // fields (e.g. parent names containing commas like "สมชาย, สมหญิง")
      // instead of split(',') which would shift columns silently.
      const raw = decodeCsvBuffer(fs.readFileSync(req.file.path)).replace(/^\uFEFF/, '');
      const csvRows = parseCsv(raw);
      if (csvRows.length < 2) return sendError(res, 'ไม่พบข้อมูลในไฟล์ (ไม่มีแถวข้อมูล)', [], 400);

      // Detect column order from header
      const headers = csvRows[0].map(h => h.trim().replace(/\*/g, ''));
      const colMap = {};
      headers.forEach((h, i) => {
        if (h.includes('รหัสนักเรียน')) colMap.id = i;
        else if (h.includes('คำนำหน้า')) colMap.prefix = i;
        else if (h === 'ชื่อ') colMap.first_name = i;
        else if (h.includes('นามสกุล')) colMap.last_name = i;
        else if (h === 'ชั้น') colMap.grade = i;
        else if (h === 'ห้อง') colMap.classroom = i;
        else if (h.includes('ทะเบียนรถ')) colMap.plate_no = i;
        else if (h.includes('ผู้ปกครอง') && !h.includes('เบอร์')) colMap.parent_name = i;
        else if (h.includes('เบอร์โทร')) colMap.parent_phone = i;
      });

      for (let i = 1; i < csvRows.length; i++) {
        const cols = csvRows[i];
        const get = (key) => (cols[colMap[key]] || '').trim();
        rows.push({
          rowNum: i + 1,
          id: get('id'), prefix: get('prefix'),
          first_name: get('first_name'), last_name: get('last_name'),
          grade: get('grade'), classroom: get('classroom'),
          plate_no: get('plate_no'),
          morning: '', evening: '',
          parent_name: get('parent_name'), parent_phone: get('parent_phone'),
        });
      }
    } else {
      // Parse Excel
      const wb = new ExcelJS.Workbook();
      await readWorkbookSafely(wb, req.file.path);
      const ws = wb.getWorksheet(1) || wb.worksheets[0];
      if (!ws) return sendError(res, 'ไม่พบข้อมูลในไฟล์', [], 400);

      const headerValues = (ws.getRow(1).values || []).slice(1).map((v) => (v == null ? '' : String(v).replace(/\*/g, '').trim()));
      const colMap = {};
      headerValues.forEach((h, i) => {
        if (h.includes('รหัสนักเรียน')) colMap.id = i + 1;
        else if (h.includes('คำนำหน้า')) colMap.prefix = i + 1;
        else if (h === 'ชื่อ') colMap.first_name = i + 1;
        else if (h.includes('นามสกุล')) colMap.last_name = i + 1;
        else if (h === 'ชั้น' || h.includes('ระดับชั้น') || h.includes('ระดับ')) colMap.grade = i + 1;
        else if (h === 'ห้อง') colMap.classroom = i + 1;
        else if (h.includes('ทะเบียนรถ')) colMap.plate_no = i + 1;
        else if (h.includes('ใช้บริการเช้า')) colMap.morning = i + 1;
        else if (h.includes('ใช้บริการเย็น')) colMap.evening = i + 1;
        else if (h.includes('ผู้ปกครอง') && !h.includes('เบอร์')) colMap.parent_name = i + 1;
        else if (h.includes('เบอร์')) colMap.parent_phone = i + 1;
      });

      ws.eachRow((row, rowNum) => {
        if (rowNum === 1) return;
        const get = (key) => {
          const col = colMap[key];
          if (!col) return '';
          const cell = row.getCell(col);
          return cell.value !== null && cell.value !== undefined ? String(cell.value).trim() : '';
        };
        const item = {
          rowNum,
          id: get('id'), prefix: get('prefix'),
          first_name: get('first_name'), last_name: get('last_name'),
          grade: get('grade'), classroom: get('classroom'),
          plate_no: get('plate_no'),
          morning: get('morning'), evening: get('evening'),
          parent_name: get('parent_name'), parent_phone: get('parent_phone'),
        };
        if (item.id || item.first_name || item.last_name || item.plate_no || item.parent_name || item.parent_phone) rows.push(item);
      });
    }

    if (rows.length === 0) return sendError(res, 'ไม่พบข้อมูลในไฟล์ (ไม่มีแถวข้อมูล)', [], 400);
    // Audit 2026-06-18 (fileupload-import): bound the work a single upload can
    // trigger so a (possibly decompression-bombed) file can't exhaust memory/CPU.
    if (rows.length > 5000) return sendError(res, 'ไฟล์มีจำนวนแถวมากเกินไป (เกิน 5000 แถว) กรุณาแบ่งไฟล์', [], 400);

    // Pre-load vehicles for plate lookup. Phase 10.13A-25B — match by CANONICAL
    // plate identity (province-alias + spacing/dash insensitive) so a file plate
    // like "ออ 7332 กรุงเทพมหานคร" resolves to an existing "ออ 7332 กทม".
    const plateId = require('../utils/plateIdentity');
    const [allVehicles] = await pool.query(`SELECT id, plate_no FROM vehicles WHERE is_deleted = FALSE`);
    const [allVehiclesInclDeleted] = await pool.query(`SELECT id, plate_no, is_deleted FROM vehicles`);
    const canonOf = (plate) => {
      const parts = plateId.parseLegacyPlateText(plate);
      return parts ? plateId.buildCanonicalPlate(parts) : '';
    };
    const canonicalMap = {};         // canonical → vehicle id (active only)
    for (const v of allVehicles) { const c = canonOf(v.plate_no); if (c) canonicalMap[c] = v.id; }

    const crypto = require('crypto');
    const results = { success: 0, vehicle_linked: 0, errors: [] };

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      for (const r of rows) {
        // Validate required fields. Phase 10.13A-24B — student identity is now
        // school-scoped: `student_code` is the VISIBLE code from the file;
        // students.id is an internal surrogate (auto-increment). Two schools may
        // legitimately use the same code.
        const studentCode = String(r.id == null ? '' : r.id).trim();
        if (!studentCode) {
          results.errors.push({ row: r.rowNum, message: 'รหัสนักเรียนไม่ถูกต้อง' });
          continue;
        }
        if (!r.first_name) {
          results.errors.push({ row: r.rowNum, message: 'ไม่มีชื่อนักเรียน' });
          continue;
        }
        if (!r.last_name) {
          results.errors.push({ row: r.rowNum, message: 'ไม่มีนามสกุลนักเรียน' });
          continue;
        }

        // Duplicate check scoped to THIS school (10.13A-24B). The same code at a
        // different school is allowed; only a duplicate within the same school is
        // blocked. Soft-deleted matches in this school are reactivated below.
        const [[existing]] = await conn.query(
          `SELECT id, is_deleted,
                  EXISTS(SELECT 1 FROM student_transfer_requests tr
                          WHERE tr.student_id = students.id AND tr.status = 'APPLIED') AS transferred_out
             FROM students WHERE school_id = ? AND student_code = ? LIMIT 1`,
          [schoolId, studentCode]
        );
        // SCH-STU-2: never silently revive a pupil who was transferred out.
        if (existing && existing.is_deleted && Number(existing.transferred_out)) {
          results.errors.push({ row: r.rowNum, message: `รหัสนักเรียน ${studentCode}: นักเรียนคนนี้โอนย้ายไปโรงเรียนอื่นแล้ว นำเข้าเพื่อกู้คืนไม่ได้ หากต้องการรับกลับให้ใช้คำขอโอนย้าย` });
          continue;
        }
        if (classifyStudentImport(existing) === 'SKIP') {
          results.errors.push({ row: r.rowNum, message: `รหัสนักเรียน ${studentCode} มีอยู่แล้วในโรงเรียนนี้` });
          continue;
        }

        // Normalize + validate parent phone with the shared helper (parent-02):
        // the leading 0 Excel drops is restored, anything else that is not a
        // 10-digit phone is a row error (same rule as the preview importer).
        const rawParentPhone = r.parent_phone;
        r.parent_phone = normalizePhone(rawParentPhone);
        if (phoneInputInvalid(rawParentPhone, r.parent_phone)) {
          results.errors.push({ row: r.rowNum, message: PHONE_ERROR_TH });
          continue;
        }

        // Resolve vehicle by CANONICAL identity (10.13A-25B) — alias/spacing
        // insensitive. On a miss, classify the likely reason for the operator
        // (do NOT auto-create the vehicle).
        let vehicleId = null;
        if (r.plate_no) {
          vehicleId = canonicalMap[canonOf(r.plate_no)] || null;
          if (!vehicleId) {
            const cls = plateId.classifyVehiclePlateConflict(r.plate_no, allVehiclesInclDeleted);
            let why = 'ไม่พบรถทะเบียนนี้ในระบบ (ยังไม่ได้ลงทะเบียนรถ)';
            if (cls.code === 'AMBIGUOUS_PLATE_NEEDS_PROVINCE') why = 'ทะเบียนรถในไฟล์ไม่มีจังหวัด ทำให้จับคู่ไม่ได้ กรุณาระบุจังหวัด';
            else if (cls.code === 'SOFT_DELETED_VEHICLE_EXISTS') why = `ทะเบียนรถตรงกับรถที่ถูกปิดใช้งานแล้ว (${cls.display_plate || ''}) กรุณากู้คืนรถก่อน`;
            else if (cls.code === 'PROVINCE_ALIAS_DUPLICATE') why = `ทะเบียนรถตรงกับรถที่มีอยู่ในระบบ (${cls.display_plate || ''}) แต่ชื่อจังหวัดเขียนต่างกัน`;
            results.errors.push({ row: r.rowNum, message: `ไม่พบรถทะเบียน "${r.plate_no}" — ${why}` });
            continue;
          }
        }

        // Generate a synthetic cid_hash marker (unique per row, not a national-ID hash).
        // Audit 2026-06-18 (HIGH, fileupload-import): this used an undefined
        // `studentId` (it lives only in the PUT/DELETE handlers), throwing a
        // ReferenceError that rolled back the whole import → 500 every time. Use
        // the in-scope school + student_code, which is unique per row here.
        const cidHash = crypto.createHash('sha256').update(`import-${schoolId}-${studentCode}-${Date.now()}-${r.rowNum}`).digest('hex');

        const morningEnabled = (r.morning || '').toUpperCase() === 'N' ? 0 : 1;
        const eveningEnabled = (r.evening || '').toUpperCase() === 'N' ? 0 : 1;

        // Insert or reactivate student. `effectiveStudentId` is the internal
        // students.id used for the parent link below (existing id on reactivate,
        // new surrogate id on insert).
        let effectiveStudentId;
        try {
          if (existing && existing.is_deleted) {
            // Reactivate the soft-deleted student in THIS school with new data.
            await conn.query(
              `UPDATE students SET cid_hash = ?, prefix = ?, first_name = ?, last_name = ?,
               grade = ?, classroom = ?, vehicle_id = ?,
               morning_enabled = ?, evening_enabled = ?, term_id = ?,
               is_deleted = FALSE, deleted_at = NULL
               WHERE id = ?`,
              [cidHash, r.prefix || null, r.first_name, r.last_name,
               r.grade || null, r.classroom || null, vehicleId,
               morningEnabled, eveningEnabled, getCurrentTermCachedSync(), existing.id]
            );
            await require('../services/pickupCleanup.service').clearStalePickupAssignments(conn, existing.id);  // SCH-STU-7
            effectiveStudentId = existing.id;
          } else {
            // New student: surrogate id = MAX(id)+1 (10.13A-24B fallback — id is
            // an FK-referenced PK so it can't be AUTO_INCREMENT). Computed inside
            // this transaction, so successive inserts in the same import advance
            // correctly. student_code keeps the visible code so the same code can
            // exist at another school. Phase 10.13B-2 — atomic allocator (was
            // MAX(id)+1) so concurrent imports cannot race on the surrogate id.
            const { allocateStudentId } = require('../services/idAllocator.service');
            const newStudentId = await allocateStudentId(conn);
            await conn.query(
              `INSERT INTO students (id, student_code, cid_hash, prefix, first_name, last_name, grade, classroom, school_id, vehicle_id, morning_enabled, evening_enabled, term_id)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [newStudentId, studentCode, cidHash, r.prefix || null, r.first_name, r.last_name,
               r.grade || null, r.classroom || null, schoolId, vehicleId,
               morningEnabled, eveningEnabled, getCurrentTermCachedSync()]
            );
            effectiveStudentId = newStudentId;
          }
        } catch (insertErr) {
          results.errors.push({ row: r.rowNum, message: `บันทึกรหัส ${studentCode} ไม่สำเร็จ: ${insertErr.code || insertErr.message}` });
          continue;
        }

        // Create parent if provided (dedupe by phone)
        if (r.parent_name || r.parent_phone) {
          let parentId;
          if (r.parent_phone) {
            const [[ep]] = await conn.query(
              `SELECT id FROM parents WHERE phone = ? AND is_deleted = FALSE LIMIT 1`, [r.parent_phone]
            );
            parentId = ep?.id;
          }
          if (!parentId) {
            const [parentResult] = await conn.query(
              `INSERT INTO parents (name, phone) VALUES (?, ?)`,
              [r.parent_name || null, r.parent_phone || null]
            );
            parentId = parentResult.insertId;
          }
          await conn.query(
            `INSERT INTO parent_student (parent_id, student_id, approved, approved_by, approved_at) VALUES (?, ?, TRUE, ?, NOW())
             ON DUPLICATE KEY UPDATE approved = TRUE`,
            [parentId, effectiveStudentId, req.user.id]
          );
        }

        results.success++;
        if (vehicleId) results.vehicle_linked++;
      }

      await logAudit({
        userId: req.user.id, action: 'IMPORT', entityType: 'student', entityId: null,
        newValue: { total_rows: rows.length, success: results.success, errors: results.errors.length, schoolId },
        ipAddress: req.ip, userAgent: req.headers['user-agent'], conn,
      });

      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

    const message = `นำเข้าสำเร็จ ${results.success} รายการ` +
      (results.vehicle_linked > 0 ? ` (ผูกรถ ${results.vehicle_linked} คน)` : '') +
      (results.errors.length > 0 ? ` · ไม่สำเร็จ ${results.errors.length} รายการ` : '');

    return sendSuccess(res, results, message, null, results.success > 0 ? 201 : 200);
  } catch (err) { next(err); }
  finally {
    // Audit 2026-06-18 (fileupload-import): always delete the uploaded PII file —
    // previously early validation returns / errors left it orphaned under uploads/.
    if (req.file && req.file.path) fs.unlink(req.file.path, () => {});
  }
});

// ─── Phase 10.13B-5 — Import History / Correction Center ────────────────────
// GET /students/import/batches — school-scoped list of past imports. Registered
// BEFORE the /:batchId routes so 'batches' is not captured as a batch id.
router.get('/students/import/batches', requireFullSchoolScope, async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    const importPreview = require('../services/studentImportPreview.service');
    const out = await importPreview.listBatches(pool, { schoolId, page: parseInt(req.query.page, 10) || 1, perPage: parseInt(req.query.per_page, 10) || 30 });
    return sendSuccess(res, out.batches, 'OK', out.meta);
  } catch (err) { next(err); }
});

// GET /students/import/:batchId — batch detail + row-level results (reopenable).
router.get('/students/import/:batchId', requireFullSchoolScope, async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    const batchId = readIdParam(req, res, 'batchId');
    if (batchId === null) return;
    const importPreview = require('../services/studentImportPreview.service');
    const out = await importPreview.getBatchDetail(pool, { batchId, schoolId });
    return sendSuccess(res, out);
  } catch (err) { next(err); }
});

// ─── Phase 10.13A-26A — Import Preview / Apply / Report ─────────────────────
// Transparent, re-checkable, auditable imports. The legacy POST /students/import
// above is untouched. Preview RETAINS the uploaded file (no fs.unlink).

// POST /students/import/preview — analyse rows row-by-row, persist batch + rows,
// return summary + classifications. Writes NO student/vehicle/parent data.
router.post('/students/import/preview', importExportLimiter, importUpload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) return sendError(res, 'ไม่พบไฟล์ที่อัปโหลด', [], 400);
    // Phase 10.13B-1 — retained preview files may contain guardian PII; keep them
    // owner-only (600) so they are not world/group-readable on the host.
    try { fs.chmodSync(req.file.path, 0o600); } catch { /* best-effort */ }
    const schoolId = resolveSchoolId(req);
    const importPreview = require('../services/studentImportPreview.service');
    // Phase 10.15A — schools can opt in to auto-create missing vehicles during import.
    const autoCreateVehicle = req.body && (req.body.auto_create_vehicle === 'true' || req.body.auto_create_vehicle === true);
    if (teacherGradeScope(req) && autoCreateVehicle) return sendError(res, 'กรุณาเพิ่มรถแยกก่อนเพิ่มนักเรียน', [], 403);
    const out = await importPreview.runPreview(pool, {
      schoolId, importedBy: req.user.id, filePath: req.file.path, originalName: decodeUploadFilename(req.file.originalname),
      autoCreateVehicle, gradeScope: teacherGradeScope(req),
    });
    await logAudit({
      userId: req.user.id, action: 'IMPORT', entityType: 'import_batch', entityId: String(out.batch_id),
      newValue: { mode: 'preview', school_id: schoolId, ...out.summary },
      ipAddress: req.ip, userAgent: req.headers['user-agent'],
    });
    return sendSuccess(res, out, 'วิเคราะห์ไฟล์นำเข้าสำเร็จ (ยังไม่บันทึกข้อมูลนักเรียน)');
  } catch (err) { next(err); }
});

// POST /students/import/:batchId/apply — apply can_apply (INSERT) rows, idempotent.
router.post('/students/import/:batchId/apply', importExportLimiter, async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    const batchId = readIdParam(req, res, 'batchId');
    if (batchId === null) return;
    // Phase 10.13B-4 — explicit apply modes; risky modes act only on selected rows.
    const { mode = 'insert_ready', selected_row_ids, confirm_guardian_update, confirm_reactivate, auto_create_vehicle } = req.body || {};
    const VALID_MODES = ['insert_ready', 'update_guardian_confirmed', 'reactivate_student_confirmed', 'mixed_confirmed'];
    if (!VALID_MODES.includes(mode)) return sendError(res, 'โหมดการนำเข้าไม่ถูกต้อง', [], 400);
    if (teacherGradeScope(req) && (mode !== 'insert_ready' || !!confirm_guardian_update || !!confirm_reactivate || !!auto_create_vehicle || (Array.isArray(selected_row_ids) && selected_row_ids.length))) {
      return sendError(res, 'ครูประจำสายชั้นเพิ่มนักเรียนใหม่ได้ครั้งละหนึ่งคนเท่านั้น', [], 403);
    }
    const importPreview = require('../services/studentImportPreview.service');
    if (teacherGradeScope(req)) await importPreview.assertScopedBatch(pool, {
      batchId, schoolId, userId: req.user.id, gradeScope: teacherGradeScope(req),
    });
    if (!await consumePolicyAction(req, res, {
      context: 'school.student_import_apply', subjectType: 'import_batch', subjectId: batchId,
    })) return;
    const out = await importPreview.applyBatch(pool, {
      batchId, schoolId, userId: req.user.id, mode,
      selectedRowIds: Array.isArray(selected_row_ids) ? selected_row_ids : [],
      confirmGuardianUpdate: !!confirm_guardian_update,
      confirmReactivate: !!confirm_reactivate,
      autoCreateVehicle: !!auto_create_vehicle, gradeScope: teacherGradeScope(req),
    });
    await logAudit({
      userId: req.user.id, action: 'IMPORT', entityType: 'import_batch', entityId: String(batchId),
      newValue: { phase: 'apply', school_id: schoolId, ...out },
      ipAddress: req.ip, userAgent: req.headers['user-agent'],
    });
    const parts = [];
    if (out.applied) parts.push(`เพิ่มใหม่ ${out.applied}`);
    if (out.guardian_updated) parts.push(`อัปเดตผู้ปกครอง ${out.guardian_updated}`);
    if (out.reactivated) parts.push(`กู้คืน ${out.reactivated}`);
    if (out.already_applied) parts.push(`มีอยู่แล้ว ${out.already_applied}`);
    if (out.vehicle_blocked) parts.push(`ติดปัญหารถ ${out.vehicle_blocked}`);
    if (out.stale) parts.push(`ต้องพรีวิวใหม่ ${out.stale}`);
    if (out.failed) parts.push(`ไม่สำเร็จ ${out.failed}`);
    return sendSuccess(res, out, parts.length ? 'ดำเนินการสำเร็จ · ' + parts.join(' · ') : 'ไม่มีรายการที่ต้องดำเนินการ');
  } catch (err) { next(err); }
});

// GET /students/import/:batchId/report — row-level results (PII-safe).
router.get('/students/import/:batchId/report', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    const batchId = readIdParam(req, res, 'batchId');
    if (batchId === null) return;
    const importPreview = require('../services/studentImportPreview.service');
    const out = await importPreview.getReport(pool, { batchId, schoolId, userId: req.user.id, gradeScope: teacherGradeScope(req) });
    return sendSuccess(res, out);
  } catch (err) { next(err); }
});

// POST /students/import/:batchId/rollback — soft-delete ONLY the students this
// batch inserted (Phase 10.13B-5). Selected rows only; idempotent; audited.
router.post('/students/import/:batchId/rollback', importExportLimiter, requireFullSchoolScope, async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    const batchId = readIdParam(req, res, 'batchId');
    if (batchId === null) return;
    const { selected_row_ids, reason } = req.body || {};
    const importPreview = require('../services/studentImportPreview.service');
    const out = await importPreview.rollbackBatch(pool, {
      batchId, schoolId, userId: req.user.id,
      selectedRowIds: Array.isArray(selected_row_ids) ? selected_row_ids : [], reason,
    });
    await logAudit({
      userId: req.user.id, action: 'DELETE', entityType: 'import_batch', entityId: String(batchId),
      newValue: { phase: 'rollback', school_id: schoolId, reason: String(reason || '').slice(0, 200), ...out, details: undefined },
      ipAddress: req.ip, userAgent: req.headers['user-agent'],
    });
    const parts = [];
    if (out.rolled_back) parts.push(`ย้อนกลับ ${out.rolled_back}`);
    if (out.already_rolled_back) parts.push(`ย้อนกลับแล้ว ${out.already_rolled_back}`);
    if (out.skipped) parts.push(`ข้าม ${out.skipped}`);
    if (out.failed) parts.push(`ไม่สำเร็จ ${out.failed}`);
    return sendSuccess(res, out, parts.length ? 'ย้อนกลับสำเร็จ · ' + parts.join(' · ') : 'ไม่มีรายการที่ย้อนกลับได้');
  } catch (err) { next(err); }
});

// ─── Phase 10.13B-6 — Student Transfer / Wrong-School Workflow ──────────────
// A request changes NO student data; the move happens only on admin approval.
// GET /students/transfer-requests registered before the :studentId POST so the
// literal path is not captured as a student id.
router.get('/students/transfer-requests', requireFullSchoolScope, async (req, res, next) => {
  try {
    const transfer = require('../services/studentTransfer.service');
    const out = await transfer.listForSchool(pool, { schoolId: resolveSchoolId(req) });
    return sendSuccess(res, out);
  } catch (err) { next(err); }
});

router.post('/students/transfer-requests/:id/cancel', requireFullSchoolScope, async (req, res, next) => {
  try {
    const requestId = readIdParam(req, res, 'id');
    if (requestId === null) return;
    const transfer = require('../services/studentTransfer.service');
    const out = await transfer.cancelRequest(pool, { requestId, schoolId: resolveSchoolId(req), userId: req.user.id });
    return sendSuccess(res, out, 'ยกเลิกคำขอแล้ว');
  } catch (err) { next(err); }
});

// Incoming cross-affiliation transfers (QA affiliation-03). When the pupil comes
// from a school in a DIFFERENT affiliation, the receiving school decides, not
// the source affiliation. The service only finds rows whose
// destination_school_id is the caller's school; requireFullSchoolScope keeps
// grade-scoped teacher accounts out.
router.get('/students/transfer-requests/:id', requireFullSchoolScope, async (req, res, next) => {
  try {
    const requestId = readIdParam(req, res, 'id');
    if (requestId === null) return;
    const transfer = require('../services/studentTransfer.service');
    return sendSuccess(res, await transfer.getIncomingDetailForSchool(pool, { requestId, schoolId: resolveSchoolId(req) }));
  } catch (err) { next(err); }
});

router.post('/students/transfer-requests/:id/approve', requireFullSchoolScope, async (req, res, next) => {
  try {
    const requestId = readIdParam(req, res, 'id');
    if (requestId === null) return;
    const transfer = require('../services/studentTransfer.service');
    const out = await transfer.approveAsDestinationSchool(pool, {
      requestId, schoolId: resolveSchoolId(req), userId: req.user.id, note: (req.body || {}).note,
    });
    await logAudit({ userId: req.user.id, action: 'APPROVE', entityType: 'student_transfer_request', entityId: String(requestId),
      newValue: { result: out.status, approved_by_destination_school: true }, ipAddress: req.ip, userAgent: req.headers['user-agent'] });
    return sendSuccess(res, out, transfer.approveOutcomeMessage(out));
  } catch (err) { next(err); }
});

router.post('/students/transfer-requests/:id/reject', requireFullSchoolScope, async (req, res, next) => {
  try {
    const requestId = readIdParam(req, res, 'id');
    if (requestId === null) return;
    const transfer = require('../services/studentTransfer.service');
    const out = await transfer.rejectAsDestinationSchool(pool, {
      requestId, schoolId: resolveSchoolId(req), userId: req.user.id, note: (req.body || {}).note,
    });
    await logAudit({ userId: req.user.id, action: 'UPDATE', entityType: 'student_transfer_request', entityId: String(requestId),
      newValue: { result: 'REJECTED', rejected_by_destination_school: true }, ipAddress: req.ip, userAgent: req.headers['user-agent'] });
    return sendSuccess(res, out, 'ไม่อนุมัติคำขอแล้ว');
  } catch (err) { next(err); }
});

router.post('/students/:studentId/transfer-request', requireFullSchoolScope, async (req, res, next) => {
  try {
    const studentId = readIdParam(req, res, 'studentId');
    if (studentId === null) return;
    const transfer = require('../services/studentTransfer.service');
    const { destination_school_id, reason, evidence_note, request_type } = req.body || {};
    const out = await transfer.createRequest(pool, {
      studentId, schoolId: resolveSchoolId(req), userId: req.user.id,
      destinationSchoolId: destination_school_id, reason, evidenceNote: evidence_note, requestType: request_type || 'TRANSFER_TO_SCHOOL',
    });
    return sendSuccess(res, out, out.cross_affiliation
      ? 'ส่งคำขอโอนย้ายแล้ว · รอโรงเรียนปลายทางพิจารณา (โอนย้ายข้ามสังกัด)'
      : 'ส่งคำขอโอนย้ายแล้ว · รอสังกัดหรือผู้ดูแลระบบตรวจสอบ', null, 201);
  } catch (err) { next(err); }
});

// ─── Phase 10.13B-7 — Vehicle restore / shared-fleet request ────────────────
// A request changes NO vehicle data; restore happens only on admin approval.
router.get('/vehicles/requests', requireFullSchoolScope, async (req, res, next) => {
  try {
    const vr = require('../services/vehicleRequest.service');
    return sendSuccess(res, await vr.listSchoolVehicleRequests(pool, { schoolId: resolveSchoolId(req) }));
  } catch (err) { next(err); }
});
router.get('/vehicles/requests/:id', requireFullSchoolScope, async (req, res, next) => {
  try {
    const requestId = readIdParam(req, res, 'id');
    if (requestId === null) return;
    const vr = require('../services/vehicleRequest.service');
    return sendSuccess(res, await vr.getSchoolVehicleRequest(pool, { requestId, schoolId: resolveSchoolId(req) }));
  } catch (err) { next(err); }
});
router.post('/vehicles/requests/:id/cancel', requireFullSchoolScope, async (req, res, next) => {
  try {
    const requestId = readIdParam(req, res, 'id');
    if (requestId === null) return;
    const vr = require('../services/vehicleRequest.service');
    return sendSuccess(res, await vr.cancelVehicleRequest(pool, { requestId, schoolId: resolveSchoolId(req), userId: req.user.id }), 'ยกเลิกคำขอแล้ว');
  } catch (err) { next(err); }
});
router.post('/vehicles/requests', requireFullSchoolScope, async (req, res, next) => {
  try {
    const vr = require('../services/vehicleRequest.service');
    const b = req.body || {};
    const out = await vr.createVehicleRequest(pool, {
      schoolId: resolveSchoolId(req), userId: req.user.id, requestType: b.request_type, vehicleId: b.vehicle_id,
      platePrefix: b.plate_prefix, plateNumber: b.plate_number, province: b.province, inputPlate: b.input_plate,
      reason: b.reason, importBatchId: b.import_batch_id, importRowId: b.import_row_id,
    });
    return sendSuccess(res, out, 'ส่งคำขอแล้ว · รอสังกัดของโรงเรียนตรวจสอบ', null, 201);
  } catch (err) { next(err); }
});

// ─── Phase 7.2 — GET /api/school/live-vehicles ──────────────────────────────
// Vehicles serving this school. No audit (single-scope, not aggregate).
router.get('/live-vehicles', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) {
      return sendError(res,
        req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน',
        [], req.user.role === 'admin' ? 400 : 403);
    }
    const gradeFilter = resolveGradeScope(req);
    const vehicles = await vllSvc.listForSchool(schoolId, gradeFilter);
    return sendSuccess(res, { vehicles, generated_at: new Date().toISOString(), tracking: trackingInfo() });
  } catch (err) { next(err); }
});

// GPS route history (replay) — the same scope as /live-vehicles: vehicles
// carrying an active pupil of this school; a grade teacher (grade_scope)
// only those carrying a pupil of her own grade (tolerant grade match).
{
  const h = makeTrackHandlers((req, res) => {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) {
      sendError(res,
        req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน',
        [], req.user.role === 'admin' ? 400 : 403);
      return null;
    }
    return { schoolId, gradeFilter: resolveGradeScope(req) };
  });
  router.get('/vehicles/:vehicleId/track', h.track);
  router.get('/vehicles/:vehicleId/track-days', h.days);
}

/* ── Phase 7.11.5 — Grade teacher account management ──────────────────────
 *
 * 4 endpoints under /api/school/teacher-accounts let a FULL school account
 * create / list / reset / soft-delete grade-level teacher sub-accounts for
 * its OWN school. Teacher accounts themselves cannot reach any of these —
 * `requireFullSchoolScope` middleware (already defined for write routes)
 * returns 403 when req.user.gradeScope is set.
 *
 * Server-trusted scope: school_id is resolved from req.user.scopeId (or
 * admin's ?school_id=); a client-supplied school_id is IGNORED.
 *
 * Hard rules enforced here:
 *   • role hard-coded to 'school', scope_type to 'SCHOOL'
 *   • grade_scope mandatory + canonical-whitelist validated
 *   • password_hash never returned in any response
 *   • must_change_password = 1 on create + reset
 *   • all four ops audit-logged (CREATE, UPDATE for reset, DELETE)
 *   • soft-delete only — historical audit chain stays intact
 *   • cannot target a non-teacher row (defensive WHERE on every UPDATE)
 *   • cannot target another school's teacher (school_id check on every row)
 */

const bcrypt = require('bcrypt');
const BCRYPT_COST_TEACHER = 12;
const { validatePassword } = require('../utils/passwordPolicy');
const { releaseRecoveryBinding } = require('../utils/recoveryBinding');

router.get('/teacher-accounts', requireFullSchoolScope, async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);

    const [rows] = await pool.query(
      `SELECT id, username, display_name, grade_scope, is_active,
              must_change_password, last_login, created_at, updated_at
       FROM users
       WHERE role = 'school'
         AND scope_type = 'SCHOOL'
         AND scope_id = ?
         AND grade_scope IS NOT NULL
         AND is_deleted = FALSE
       ORDER BY grade_scope, username`,
      [schoolId]
    );
    return sendSuccess(res, rows);
  } catch (err) { next(err); }
});

router.post('/teacher-accounts', requireFullSchoolScope, async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);

    const { username, password, display_name, grade_scope } = req.body || {};
    // users.username is varchar(100), users.display_name varchar(200).
    if (rejectOverLongFields(res, req.body, { username: 100, display_name: 200 })) return;
    const errors = [];
    if (!username || !String(username).trim()) errors.push({ field: 'username', message: 'จำเป็นต้องระบุชื่อผู้ใช้' });
    if (!password) errors.push({ field: 'password', message: 'จำเป็นต้องระบุรหัสผ่าน' });
    else {
      const pwCheck = validatePassword(password, { username: String(username || '').trim() });
      if (!pwCheck.ok) errors.push({ field: 'password', message: pwCheck.message });
    }
    if (!isValidGradeScope(grade_scope)) {
      errors.push({ field: 'grade_scope', message: `ระดับชั้นต้องเป็นค่าใดค่าหนึ่งใน: ${VALID_GRADE_SCOPES.join(', ')}` });
    }
    if (errors.length) return sendError(res, 'ข้อมูลไม่ถูกต้อง', errors, 400);

    const uname = String(username).trim();

    // Duplicate username check. The unique index covers soft-deleted rows too,
    // so checking only active users pushed the collision down to the database
    // and back up as an untranslated "Duplicate entry" (fixed 2026-09-07).
    const [[existing]] = await pool.query(
      'SELECT id, is_deleted FROM users WHERE username = ?', [uname]
    );
    if (existing && !existing.is_deleted) {
      return sendError(res, 'ชื่อผู้ใช้นี้มีอยู่ในระบบแล้ว', [], 409);
    }
    if (existing) {
      return sendError(
        res,
        'ชื่อผู้ใช้นี้เคยถูกใช้โดยบัญชีที่ถูกลบไปแล้ว กรุณาใช้ชื่ออื่น หรือแจ้งผู้ดูแลระบบให้กู้คืนบัญชีเดิม',
        [{ code: 'USERNAME_TAKEN_BY_DELETED', field: 'username' }],
        409
      );
    }

    const hash = await bcrypt.hash(String(password), BCRYPT_COST_TEACHER);
    const [result] = await pool.query(
      `INSERT INTO users (username, password_hash, role, scope_type, scope_id, grade_scope,
                          display_name, must_change_password, is_active)
       VALUES (?, ?, 'school', 'SCHOOL', ?, ?, ?, TRUE, TRUE)`,
      [uname, hash, schoolId, String(grade_scope).trim(), display_name || uname]
    );

    await logAudit({
      userId: req.user.id, action: 'CREATE', entityType: 'user', entityId: result.insertId,
      newValue: { username: uname, role: 'school', scope_type: 'SCHOOL', scope_id: schoolId,
                  grade_scope: String(grade_scope).trim(), display_name: display_name || uname,
                  account_type: 'grade_teacher' },
      ipAddress: req.ip, userAgent: req.headers['user-agent'],
    });

    return sendSuccess(res,
      { id: result.insertId, username: uname, display_name: display_name || uname,
        grade_scope: String(grade_scope).trim(), is_active: true, must_change_password: true },
      'สร้างบัญชีครูประจำสายชั้นสำเร็จ', null, 201);
  } catch (err) { next(err); }
});

router.post('/teacher-accounts/:id/reset-password', requireFullSchoolScope, async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);

    const userId = readIdParam(req, res, 'id');
    if (userId === null) return;

    const { password } = req.body || {};
    if (!password) {
      return sendError(res, 'จำเป็นต้องระบุรหัสผ่าน', [], 400);
    }

    // Verify the target is a teacher of THIS school
    const [[target]] = await pool.query(
      `SELECT id, username FROM users
       WHERE id = ? AND role = 'school' AND scope_id = ?
         AND grade_scope IS NOT NULL AND is_deleted = FALSE
       LIMIT 1`,
      [userId, schoolId]
    );
    if (!target) return sendError(res, 'ไม่พบบัญชีครูในโรงเรียนนี้', [], 404);

    // Strength check after the lookup so the username-equality rule sees the
    // target teacher's username.
    const pwCheck = validatePassword(password, { username: target.username });
    if (!pwCheck.ok) {
      return sendError(res, pwCheck.message, [], 400);
    }

    const hash = await bcrypt.hash(String(password), BCRYPT_COST_TEACHER);
    // A reset by the school is how a teacher account changes hands (owner
    // decision 2026-11-13), so it also releases the teacher's LINE recovery
    // binding — otherwise the previous holder could recover the account again.
    // Only password columns change; school/grade scope stays as it was.
    let released = 0;
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [userId]);
      await conn.query(
        // Phase 10.12D — set password_changed_at = NOW() so any refresh token
        // issued before the reset is rejected (H3 — invalidate old sessions).
        `UPDATE users SET password_hash = ?, must_change_password = TRUE, password_changed_at = NOW()
         WHERE id = ?`,
        [hash, userId]
      );
      released = await releaseRecoveryBinding(conn, userId);
      await logAudit({
        userId: req.user.id, action: 'UPDATE', entityType: 'user', entityId: userId,
        newValue: { username: target.username, action_detail: 'reset_password', must_change_password: true,
                    account_type: 'grade_teacher', recovery_channels_released: released },
        ipAddress: req.ip, userAgent: req.headers['user-agent'], conn,
      });
      await conn.commit();
    } catch (err) {
      try { await conn.rollback(); } catch { /* keep the original error */ }
      throw err;
    } finally {
      conn.release();
    }

    return sendSuccess(res, { recovery_channels_released: released },
      released ? 'รีเซ็ตรหัสผ่านสำเร็จ และยกเลิก LINE ที่ผูกไว้สำหรับกู้รหัสผ่านแล้ว' : 'รีเซ็ตรหัสผ่านสำเร็จ');
  } catch (err) { next(err); }
});

router.delete('/teacher-accounts/:id', requireFullSchoolScope, async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);

    const userId = readIdParam(req, res, 'id');
    if (userId === null) return;

    const [[target]] = await pool.query(
      `SELECT id, username, grade_scope FROM users
       WHERE id = ? AND role = 'school' AND scope_id = ?
         AND grade_scope IS NOT NULL AND is_deleted = FALSE
       LIMIT 1`,
      [userId, schoolId]
    );
    if (!target) return sendError(res, 'ไม่พบบัญชีครูในโรงเรียนนี้', [], 404);

    // Deleting also releases the teacher's LINE recovery binding, as the admin
    // and affiliation delete paths do: one LINE identity may hold only one
    // account, and a deleted account can never sign in to unbind it itself.
    let released = 0;
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('SELECT id FROM users WHERE id = ? FOR UPDATE', [userId]);
      await conn.query(
        `UPDATE users SET is_deleted = TRUE, deleted_at = NOW(), is_active = FALSE
         WHERE id = ?`,
        [userId]
      );
      released = await releaseRecoveryBinding(conn, userId);
      await logAudit({
        userId: req.user.id, action: 'DELETE', entityType: 'user', entityId: userId,
        oldValue: { username: target.username, grade_scope: target.grade_scope, account_type: 'grade_teacher' },
        newValue: { recovery_channels_released: released },
        ipAddress: req.ip, userAgent: req.headers['user-agent'], conn,
      });
      await conn.commit();
    } catch (err) {
      try { await conn.rollback(); } catch { /* keep the original error */ }
      throw err;
    } finally {
      conn.release();
    }

    return sendSuccess(res, { recovery_channels_released: released }, 'ลบบัญชีครูประจำสายชั้นสำเร็จ');
  } catch (err) { next(err); }
});

/* ── School self-management of teacher accounts (2026-11-13) ──────────────
 * The school MAIN account (requireFullSchoolScope) can, for its OWN school's
 * grade-teacher sub-accounts only:
 *   GET   /teacher-accounts/deleted      soft-deleted teachers (restore picker)
 *   PATCH /teacher-accounts/:id          { grade_scope?, display_name?, is_active? }
 *   POST  /teacher-accounts/:id/restore  undo a soft delete (restored DISABLED)
 * so a new school year no longer means delete + recreate every teacher.
 * Every lookup pins role='school' AND scope_id=<this school> AND grade_scope
 * IS NOT NULL — a main account (grade_scope NULL) is never reachable here and
 * grade_scope can never be cleared (no teacher → main-account promotion).
 */
router.get('/teacher-accounts/deleted', requireFullSchoolScope, async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    const [rows] = await pool.query(
      `SELECT id, username, display_name, grade_scope, deleted_at
       FROM users
       WHERE role = 'school' AND scope_type = 'SCHOOL' AND scope_id = ?
         AND grade_scope IS NOT NULL AND is_deleted = TRUE
       ORDER BY deleted_at DESC, username
       LIMIT 200`,
      [schoolId]
    );
    return sendSuccess(res, rows);
  } catch (err) { next(err); }
});

router.patch('/teacher-accounts/:id', requireFullSchoolScope, async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    const userId = readIdParam(req, res, 'id');
    if (userId === null) return;

    const body = req.body || {};
    if (rejectOverLongFields(res, body, { display_name: 200 })) return;
    const errors = [];
    if (body.grade_scope !== undefined && !isValidGradeScope(body.grade_scope)) {
      errors.push({ field: 'grade_scope', message: `ระดับชั้นต้องเป็นค่าใดค่าหนึ่งใน: ${VALID_GRADE_SCOPES.join(', ')}` });
    }
    if (body.is_active !== undefined && typeof body.is_active !== 'boolean') {
      errors.push({ field: 'is_active', message: 'is_active ต้องเป็น true หรือ false' });
    }
    if (body.display_name !== undefined && !String(body.display_name || '').trim()) {
      errors.push({ field: 'display_name', message: 'ชื่อแสดงต้องไม่ว่าง' });
    }
    if (errors.length) return sendError(res, 'ข้อมูลไม่ถูกต้อง', errors, 400);

    const [[target]] = await pool.query(
      `SELECT id, username, display_name, grade_scope, is_active FROM users
       WHERE id = ? AND role = 'school' AND scope_type = 'SCHOOL' AND scope_id = ?
         AND grade_scope IS NOT NULL AND is_deleted = FALSE
       LIMIT 1`,
      [userId, schoolId]
    );
    if (!target) return sendError(res, 'ไม่พบบัญชีครูในโรงเรียนนี้', [], 404);

    const updates = [];
    const params = [];
    const newValue = {};
    const nextGrade = body.grade_scope !== undefined ? String(body.grade_scope).trim() : null;
    if (nextGrade !== null && nextGrade !== target.grade_scope) {
      updates.push('grade_scope = ?'); params.push(nextGrade); newValue.grade_scope = nextGrade;
    }
    if (body.display_name !== undefined && String(body.display_name).trim() !== target.display_name) {
      const dn = String(body.display_name).trim();
      updates.push('display_name = ?'); params.push(dn); newValue.display_name = dn;
    }
    if (body.is_active !== undefined && (body.is_active ? 1 : 0) !== (target.is_active ? 1 : 0)) {
      updates.push('is_active = ?'); params.push(body.is_active ? 1 : 0); newValue.is_active = body.is_active;
    }
    if (!updates.length) return sendSuccess(res, { id: userId, unchanged: true }, 'ไม่มีข้อมูลเปลี่ยนแปลง');
    // The JWT carries grade_scope: a grade change must end existing sessions so
    // the teacher cannot keep working on the old grade until the token expires.
    if (newValue.grade_scope !== undefined) updates.push('password_changed_at = NOW()');

    params.push(userId, schoolId);
    await pool.query(
      `UPDATE users SET ${updates.join(', ')}
       WHERE id = ? AND role = 'school' AND scope_id = ? AND grade_scope IS NOT NULL AND is_deleted = FALSE`,
      params
    );

    await logAudit({
      userId: req.user.id, action: 'UPDATE', entityType: 'user', entityId: userId,
      oldValue: { username: target.username, grade_scope: target.grade_scope,
                  display_name: target.display_name, is_active: !!target.is_active,
                  account_type: 'grade_teacher' },
      newValue: { ...newValue, account_type: 'grade_teacher' },
      ipAddress: req.ip, userAgent: req.headers['user-agent'],
    });

    return sendSuccess(res, { id: userId, ...newValue }, 'แก้ไขบัญชีครูสำเร็จ');
  } catch (err) { next(err); }
});

router.post('/teacher-accounts/:id/restore', requireFullSchoolScope, async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    const userId = readIdParam(req, res, 'id');
    if (userId === null) return;

    const [[target]] = await pool.query(
      `SELECT id, username, grade_scope FROM users
       WHERE id = ? AND role = 'school' AND scope_type = 'SCHOOL' AND scope_id = ?
         AND grade_scope IS NOT NULL AND is_deleted = TRUE
       LIMIT 1`,
      [userId, schoolId]
    );
    if (!target) return sendError(res, 'ไม่พบบัญชีครูที่ถูกลบในโรงเรียนนี้', [], 404);

    // Restored DISABLED, like admin restore — the school re-enables it on purpose.
    await pool.query(
      `UPDATE users SET is_deleted = FALSE, deleted_at = NULL, is_active = FALSE
       WHERE id = ? AND role = 'school' AND scope_id = ? AND grade_scope IS NOT NULL AND is_deleted = TRUE`,
      [userId, schoolId]
    );

    await logAudit({
      userId: req.user.id, action: 'UPDATE', entityType: 'user', entityId: userId,
      oldValue: { is_deleted: true },
      newValue: { action: 'restore', is_deleted: false, is_active: false, username: target.username,
                  grade_scope: target.grade_scope, account_type: 'grade_teacher' },
      ipAddress: req.ip, userAgent: req.headers['user-agent'],
    });

    return sendSuccess(res, { id: userId, is_active: false },
      'กู้คืนบัญชีครูสำเร็จ (สถานะปิดใช้งาน — กดเปิดใช้งานเมื่อพร้อม)');
  } catch (err) { next(err); }
});

// ─── POST /api/school/checkin/:logId/void ────────────────────────────────────
// School reverses a wrong check-in / check-out for a student in its OWN school
// (mirror of /checkin-override). Writes a CANCELLED compensating checkin_logs
// row + resets daily_status, in one transaction. Reason required; original log
// kept. Grade-scoped teachers are blocked (requireFullSchoolScope). The service
// asserts the log's student belongs to that school.
router.post('/checkin/:logId/void', requireFullSchoolScope, async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) {
      return sendError(
        res,
        req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียนที่ผูกกับบัญชีนี้',
        [],
        req.user.role === 'admin' ? 400 : 403
      );
    }

    const logId = readIdParam(req, res, 'logId');
    if (logId === null) return;

    const reason = (req.body || {}).reason;
    if (!String(reason || '').trim()) {
      return sendError(res, 'กรุณาระบุเหตุผล', [{ field: 'reason', message: 'จำเป็นต้องระบุเหตุผล' }], 400);
    }

    const result = await checkinSvc.voidCheckin(pool, {
      userId:          req.user.id,
      userRole:        req.user.role,
      userDisplayName: req.user.displayName || req.user.username || null,
      ipAddress:       req.ip,
      userAgent:       req.headers['user-agent'],
      logId,
      reason,
      scope:           { kind: 'school', schoolId },
    });

    return sendSuccess(res, result, 'ยกเลิกรายการเช็กอินสำเร็จ', null, 201);
  } catch (err) { next(err); }
});

// ─── Backdated attendance (เช็คชื่อย้อนหลัง) ──────────────────────────────────
// School accounts can read 365 past days and correct the last seven.
// school_id comes from the token (resolveSchoolId); a
// grade teacher is limited to their own grade (gradeScope from the token). The
// service re-checks school and grade under the student row lock.
// A wrong backdated row is reversed with POST /checkin/:logId/void above.
router.get('/backdated-attendance', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendNoSchool(req, res);
    const backdated = require('../services/backdatedAttendance.service');
    const data = await backdated.getBackdatedRoster(pool, {
      schoolId, gradeFilter: resolveGradeScope(req), checkDate: req.query.date,
    });
    return sendSuccess(res, data);
  } catch (err) { next(err); }
});

router.post('/backdated-attendance', async (req, res, next) => {
  try {
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendNoSchool(req, res);
    const backdated = require('../services/backdatedAttendance.service');
    const { student_id, check_date, session, status, time, reason } = req.body || {};
    const result = await backdated.recordBackdatedCheck(pool, {
      userId:          req.user.id,
      userRole:        req.user.role,
      userDisplayName: req.user.displayName || req.user.username || null,
      ipAddress:       req.ip,
      userAgent:       req.headers['user-agent'],
      schoolId,
      gradeFilter:     teacherGradeScope(req),
      studentId:       student_id,
      checkDate:       check_date,
      session,
      status,
      time,
      reason,
    });
    return sendSuccess(res, result, 'บันทึกการเช็คชื่อย้อนหลังแล้ว', null, 201);
  } catch (err) { next(err); }
});

// ─── Homeroom teachers per classroom (owner decision 2026-11-12) ────────────
// FEATURE_HOMEROOM_TEACHERS + migration 061. Read: every school account (a
// grade teacher sees only their grade). Write: the school MAIN account only
// (requireFullSchoolScope), scoped to the token's school by the service.

function homeroomEnabled(res) {
  if (homeroomSvc.enabled()) return true;
  sendError(res, 'ยังไม่เปิดใช้ข้อมูลครูประจำชั้น', [], 404);
  return false;
}

function homeroomSchoolId(req, res) {
  const schoolId = resolveSchoolId(req);
  if (!schoolId) {
    sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    return null;
  }
  return schoolId;
}

function homeroomInput(body = {}) {
  return {
    grade: body.grade, classroom: body.classroom,
    teacherName: body.teacher_name, phone: body.phone,
  };
}

router.get('/homeroom-teachers', async (req, res, next) => {
  try {
    if (!homeroomEnabled(res)) return;
    const schoolId = homeroomSchoolId(req, res);
    if (!schoolId) return;
    const gradeScope = resolveGradeScope(req);
    const grades = gradeScope ? gradeEquivalents(gradeScope) : null;
    const rooms = await homeroomSvc.listRooms(pool, schoolId, { grades });
    return sendSuccess(res, { rooms, can_edit: !(req.user.role === 'school' && req.user.gradeScope) });
  } catch (err) { next(err); }
});

router.post('/homeroom-teachers', requireFullSchoolScope, async (req, res, next) => {
  try {
    if (!homeroomEnabled(res)) return;
    const schoolId = homeroomSchoolId(req, res);
    if (!schoolId) return;
    const out = await homeroomSvc.addTeacher(pool, {
      schoolId, input: homeroomInput(req.body), actorId: req.user.id, ip: req.ip, userAgent: req.headers['user-agent'],
    });
    return sendSuccess(res, out, 'เพิ่มครูประจำชั้นแล้ว', null, 201);
  } catch (err) { next(err); }
});

router.put('/homeroom-teachers/:id', requireFullSchoolScope, async (req, res, next) => {
  try {
    if (!homeroomEnabled(res)) return;
    const schoolId = homeroomSchoolId(req, res);
    if (!schoolId) return;
    const id = readIdParam(req, res, 'id');
    if (id === null) return;
    const out = await homeroomSvc.updateTeacher(pool, {
      schoolId, id, input: homeroomInput(req.body), actorId: req.user.id, ip: req.ip, userAgent: req.headers['user-agent'],
    });
    return sendSuccess(res, out, 'บันทึกแล้ว');
  } catch (err) { next(err); }
});

router.delete('/homeroom-teachers/:id', requireFullSchoolScope, async (req, res, next) => {
  try {
    if (!homeroomEnabled(res)) return;
    const schoolId = homeroomSchoolId(req, res);
    if (!schoolId) return;
    const id = readIdParam(req, res, 'id');
    if (id === null) return;
    const out = await homeroomSvc.deleteTeacher(pool, {
      schoolId, id, actorId: req.user.id, ip: req.ip, userAgent: req.headers['user-agent'],
    });
    return sendSuccess(res, out, 'ลบรายชื่อครูแล้ว');
  } catch (err) { next(err); }
});

function tripsEnabled(res) {
  if (tripSvc.enabled()) return true;
  sendError(res, 'ยังไม่เปิดใช้การบันทึกหลายเที่ยว', [], 404);
  return false;
}

// GET /api/school/vehicle-trips?date_from&date_to — buses of this school's pupils
// that ran extra trips, with the drivers' reasons (FEATURE_MULTI_TRIP).
router.get('/vehicle-trips', async (req, res, next) => {
  try {
    if (!tripsEnabled(res)) return;
    const schoolId = resolveSchoolId(req);
    if (!schoolId) return sendError(res, req.user.role === 'admin' ? 'กรุณาระบุ school_id' : 'ไม่พบข้อมูลโรงเรียน', [], req.user.role === 'admin' ? 400 : 403);
    const range = tripSvc.parseRange(req.query);
    const rows = await tripSvc.tripSummary(pool, {
      ...range,
      vehicleScopeSql: 'SELECT DISTINCT vehicle_id FROM students WHERE school_id = ? AND vehicle_id IS NOT NULL',
      vehicleScopeParams: [schoolId],
    });
    return sendSuccess(res, { ...range, rows });
  } catch (err) { next(err); }
});

module.exports = router;

// Exposed for unit testing only. These are PURE request-scope resolvers and the
// linchpin of cross-school / grade isolation; attaching them to the router
// object does not affect `app.use('/api/school', router)`.
module.exports.resolveSchoolId = resolveSchoolId;
module.exports.resolveGradeScope = resolveGradeScope;
