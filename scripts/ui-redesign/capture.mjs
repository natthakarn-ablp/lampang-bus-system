#!/usr/bin/env node
/**
 * capture.mjs — Before/After visual QA for the UI redesign.
 *
 * Drives the Vite dev server with Playwright, stubbing every /api/** call with
 * synthetic Thai fixtures. No backend, no database, no production data — the
 * stub intercepts before any request leaves the browser, so reaching the real
 * API is structurally impossible.
 *
 * Beyond screenshots it measures, per capture:
 *   - horizontal overflow (documentElement.scrollWidth vs innerWidth)
 *   - tap targets below 44x44 CSS px
 *   - form inputs below 16px (iOS zoom-on-focus trigger)
 *   - console errors / page errors
 *
 * Usage:
 *   cd frontend && npx vite --port 5173      # terminal 1
 *   node scripts/ui-redesign/capture.mjs --tag before
 *   node scripts/ui-redesign/capture.mjs --tag after
 */

import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { researchContextFixture } from '../../frontend/tests/fixtures/researchContext.mjs';
import { createRequire } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');

// playwright is a dev-only dependency of frontend/ (installed with --no-save),
// so resolve it from there rather than requiring a root-level install.
const { chromium } = createRequire(resolve(root, 'frontend/package.json'))('playwright');
const BASE = process.env.BASE_URL || 'http://localhost:5173';
const TAG  = (() => { const i = process.argv.indexOf('--tag'); return i === -1 ? 'before' : process.argv[i + 1]; })();
const ONLY = (() => { const i = process.argv.indexOf('--only'); return i === -1 ? null : process.argv[i + 1]; })();
const OUT  = resolve(root, 'outputs/ui-redesign', TAG);
mkdirSync(OUT, { recursive: true });

// Feature flags exactly as production runs them. `useAuth` reads them from
// localStorage.features (hooks/useAuth.jsx:19) and the menus branch on them
// (MobileBottomNav.jsx:10-16, Sidebar.jsx). Seeding nothing left features
// null, so every shot showed the flag-OFF build: the driver's middle tab read
// "ขึ้นทะเบียน" instead of "รายชื่อเด็ก" — the opposite of what the manual says
// and of what a driver sees.
//
// The values are NOT written here any more. They were, and they rotted: two
// flags were turned on in production on 7 Sep 2026 and this file still said
// false, so the next run of the harness would have reproduced the very bug it
// was written to fix. They now come from scripts/production-feature-flags.json,
// which is the one place to edit when a flag is flipped on the server, and which
// records when and on what evidence each value was last checked.
const PROD_FLAG_RECORD = JSON.parse(
  readFileSync(resolve(here, '..', 'production-feature-flags.json'), 'utf8')
);
const PROD_FEATURES = Object.fromEntries(
  Object.entries(PROD_FLAG_RECORD.flags).map(([name, row]) => [name, row.enabled])
);

const FAKE_TOKEN = 'eyJhbGciOiJIUzI1NiJ9.synthetic.fixture';
const USERS = {
  admin:       { username: 'admin01',       display_name: 'ผู้ดูแลระบบ (ตัวอย่าง)', role: 'admin' },
  province:    { username: 'province01',    display_name: 'จังหวัดลำปาง (ตัวอย่าง)', role: 'province',    scope_type: 'PROVINCE',    scope_id: 'LPG' },
  affiliation: { username: 'affiliation01', display_name: 'สังกัดตัวอย่าง เขต 1',   role: 'affiliation', scope_type: 'AFFILIATION', scope_id: 'AFF001' },
  school:      { username: 'school01',      display_name: 'โรงเรียนตัวอย่าง',       role: 'school',      scope_type: 'SCHOOL',      scope_id: 'SCH0001' },
  teacher:     { username: 'teacher_p1',    display_name: 'ครูประจำชั้น ป.1',       role: 'school',      scope_type: 'SCHOOL',      scope_id: 'SCH0001', grade_scope: 'ป.1' },
  transport:   { id: 6, username: 'transport01', display_name: 'ขนส่งจังหวัด (ตัวอย่าง)', role: 'transport' },
  driver:      { username: 'driver01',      display_name: 'คนขับ ตัวอย่าง',         role: 'driver',      driver_id: 1 },
};

const VIEWPORTS = {
  mobile:  { width: 390,  height: 844 },
  tablet:  { width: 768,  height: 1024 },
  desktop: { width: 1280, height: 800 },
  wide:    { width: 1920, height: 1080 },
};

// ── Synthetic fixtures (no real people, no real plates, no real schools) ────
const dash = (o = {}) => ({
  total_vehicles: 481, total_students: 4696, total_schools: 317, total_affiliations: 5,
  morning_done: 0, morning_total: 0, morning_pending: 0,
  evening_done: 0, evening_total: 0, evening_pending: 0,
  recent_emergencies: 0, ...o,
});

// Synthetic accounts. Deliberately includes a very long Thai display name and
// a long scope name so column truncation and Thai wrapping get exercised.
const USER_ROWS = [
  { id: 1, username: 'admin01',    display_name: 'ผู้ดูแลระบบ (ตัวอย่าง)',                       role: 'admin',       scope_name: null,                            grade_scope: null,  is_active: true,  must_change_password: false },
  { id: 2, username: 'province01', display_name: 'ผู้ใช้ระดับจังหวัด',                            role: 'province',    scope_name: 'จังหวัดลำปาง',                    grade_scope: null,  is_active: true,  must_change_password: false },
  { id: 3, username: 'aff001',     display_name: 'สังกัดตัวอย่าง เขต 1',                          role: 'affiliation', scope_name: 'สังกัดตัวอย่าง เขต 1',            grade_scope: null,  is_active: true,  must_change_password: true  },
  { id: 4, username: 'school0001', display_name: 'โรงเรียนตัวอย่างที่มีชื่อยาวมากเพื่อทดสอบการตัดข้อความ', role: 'school', scope_name: 'โรงเรียนตัวอย่างชื่อยาวมาก', grade_scope: 'ป.4', is_active: true,  must_change_password: false },
  { id: 5, username: 'driver042',  display_name: 'คนขับ ตัวอย่าง',                                role: 'driver',      scope_name: null,                            grade_scope: null,  is_active: false, must_change_password: false },
  { id: 6, username: 'transport1', display_name: 'ขนส่งจังหวัด (ตัวอย่าง)',                        role: 'transport',   scope_name: null,                            grade_scope: null,  is_active: true,  must_change_password: false },
];

const SCHOOL_ROWS = [
  { id: 'SCH0001', name: 'โรงเรียนตัวอย่างที่มีชื่อยาวมากเพื่อทดสอบการตัดข้อความในคอลัมน์', affiliation_name: 'สังกัดตัวอย่าง เขต 1', student_count: 1284, vehicle_count: 42 },
  { id: 'SCH0002', name: 'โรงเรียนตัวอย่าง ข',  affiliation_name: 'สังกัดตัวอย่าง เขต 2', student_count: 96,   vehicle_count: 4 },
  { id: 'SCH0003', name: 'โรงเรียนตัวอย่าง ค',  affiliation_name: 'สังกัดตัวอย่าง เขต 1', student_count: 0,    vehicle_count: 0 },
];

const AFFILIATION_ROWS = [
  { id: 'AFF001', name: 'สังกัดตัวอย่าง เขต 1', school_count: 128, student_count: 12840, vehicle_count: 421, morning_kpi: 98.4, evening_kpi: 97.9, morning_done: 12640, morning_expected: 12840, evening_done: 12570, evening_expected: 12840, emergency_count: 0 },
  { id: 'AFF002', name: 'สังกัดตัวอย่าง เขต 2', school_count: 96,  student_count: 8420,  vehicle_count: 260, morning_kpi: 88.1, evening_kpi: 86.5, morning_done: 7418,  morning_expected: 8420,  evening_done: 7283,  evening_expected: 8420,  emergency_count: 2 },
  { id: 'AFF003', name: 'สังกัดตัวอย่าง เขต 3', school_count: 44,  student_count: 3120,  vehicle_count: 98,  morning_kpi: 62.0, evening_kpi: 60.4, morning_done: 1934,  morning_expected: 3120,  evening_done: 1885,  evening_expected: 3120,  emergency_count: 5 },
];

const VEHICLE_ROWS = [
  { id: 1, plate_no: 'กข-1111 ลำปาง', vehicle_type: 'รถตู้',        school_names: 'โรงเรียนตัวอย่าง ก', student_count: 18, driver_name: 'คนขับ ตัวอย่าง ก', attendant_name: 'ผู้ดูแล ตัวอย่าง', owner_name: 'เจ้าของ ตัวอย่าง', latest_inspection_result: 'PASSED',    insurance_expiry: '2027-03-01' },
  { id: 2, plate_no: 'กข-2222 ลำปาง', vehicle_type: 'รถสองแถว',     school_names: 'โรงเรียนตัวอย่าง ข', student_count: 24, driver_name: 'คนขับ ตัวอย่าง ข', attendant_name: '-',              owner_name: 'เจ้าของ ตัวอย่าง', latest_inspection_result: 'NEEDS_FIX', insurance_expiry: '2026-09-01' },
  { id: 3, plate_no: 'กข-3333 ลำปาง', vehicle_type: 'รถบัสขนาดเล็ก', school_names: 'โรงเรียนตัวอย่าง ค', student_count: 0,  driver_name: '-',               attendant_name: '-',              owner_name: '-',                latest_inspection_result: null,       insurance_expiry: null },
];

const TRANSFER_ROWS = [
  { id: 101, created_at: '2026-08-25T02:10:00Z', student_name: 'นักเรียน ตัวอย่าง ก', student_code: 'STU00001', source_school_name: 'โรงเรียนตัวอย่าง ก', destination_school_name: 'โรงเรียนตัวอย่าง ข', reason: 'ย้ายตามที่อยู่ผู้ปกครอง', status: 'PENDING' },
  { id: 102, created_at: '2026-08-24T07:40:00Z', student_name: 'นักเรียน ตัวอย่าง ข', student_code: 'STU00002', source_school_name: 'โรงเรียนตัวอย่าง ค', destination_school_name: 'โรงเรียนตัวอย่าง ก', reason: 'เหตุผลที่ยาวมากเพื่อทดสอบการตัดข้อความในคอลัมน์เหตุผลของตาราง', status: 'PENDING' },
];

const VEH_REQ_ROWS = [
  { id: 201, created_at: '2026-08-25T03:00:00Z', request_type: 'RESTORE_SOFT_DELETED_VEHICLE', school_name: 'โรงเรียนตัวอย่าง ก', input_plate: 'กข-1111 ลำปาง', import_batch_id: 42, status: 'PENDING' },
  { id: 202, created_at: '2026-08-24T05:00:00Z', request_type: 'USE_EXISTING_SHARED_VEHICLE',  school_name: 'โรงเรียนตัวอย่างที่มีชื่อยาวมาก', input_plate: 'กข-2222 ลำปาง', import_batch_id: null, status: 'PENDING' },
];

const AFF_TRANSFER_ROWS = [
  { id: 301, created_at: '2026-08-25T01:00:00Z', student_name_snapshot: 'นักเรียน ตัวอย่าง ก', student_code: 'STU00001', source_school_name: 'โรงเรียนตัวอย่าง ก', destination_school_name: 'โรงเรียนตัวอย่าง ข', status: 'PENDING' },
  { id: 302, created_at: '2026-08-23T01:00:00Z', student_name_snapshot: 'นักเรียน ตัวอย่าง ข', student_code: 'STU00002', source_school_name: 'โรงเรียนตัวอย่าง ค', destination_school_name: 'โรงเรียนตัวอย่าง ก', status: 'APPLIED' },
];

// Synthetic pupils. No real names, codes, schools or plates.
const STUDENT_ROWS = [
  { id: 90001, prefix: 'ด.ช.', first_name: 'นักเรียน', last_name: 'ตัวอย่าง ก', grade: 'ป.4', classroom: '2', school_name: 'โรงเรียนตัวอย่าง ก', affiliation_name: 'สังกัดตัวอย่าง เขต 1', plate_no: 'กข-1111 ลำปาง', morning_enabled: true,  evening_enabled: true  },
  { id: 90002, prefix: 'ด.ญ.', first_name: 'นักเรียน', last_name: 'ตัวอย่าง ข', grade: 'ม.1', classroom: '1', school_name: 'โรงเรียนตัวอย่างที่มีชื่อยาวมากเพื่อทดสอบ', affiliation_name: 'สังกัดตัวอย่าง เขต 2', plate_no: 'กข-2222 ลำปาง', morning_enabled: true,  evening_enabled: false },
  { id: 90003, prefix: 'ด.ช.', first_name: 'นักเรียน', last_name: 'ตัวอย่าง ค', grade: 'อ.2', classroom: null, school_name: 'โรงเรียนตัวอย่าง ค', affiliation_name: 'สังกัดตัวอย่าง เขต 1', plate_no: null, morning_enabled: false, evening_enabled: false },
];

const AUDIT_ROWS = [
  { id: 1, created_at: '2026-08-26T02:30:00Z', actor_name: 'admin01',    action: 'UPDATE',  entity_type: 'vehicle', entity_id: 'V-002',   old_value: { plate_no: 'กข-2210 ลำปาง' }, new_value: { plate_no: 'กข-2211 ลำปาง' } },
  { id: 2, created_at: '2026-08-26T01:15:00Z', actor_name: 'school0001', action: 'IMPORT',  entity_type: 'student', entity_id: null,      new_value: { success: 28, errors: 2 } },
  { id: 3, created_at: '2026-08-25T09:42:00Z', actor_name: 'admin01',    action: 'DELETE',  entity_type: 'student', entity_id: 'STU-099', old_value: { first_name: 'นักเรียน', last_name: 'ตัวอย่าง' } },
  { id: 4, created_at: '2026-08-25T08:05:00Z', actor_name: 'province01', action: 'EXPORT',  entity_type: 'checkin', entity_id: null,      new_value: { format: 'csv', rows: 1240 } },
  { id: 5, created_at: '2026-08-25T07:50:00Z', actor_name: 'driver042',  action: 'LOGIN',   entity_type: 'user',    entity_id: null,      new_value: {} },
];

// One import batch's detail, covering every branch the modal renders: a plain
// applied row, a guardian mismatch awaiting confirmation, a soft-deleted pupil
// awaiting reactivation, a hard error, and a rolled-back row.
const IMPORT_DETAIL = { data: {
  batch: { id: 'B-2', filename: 'students-aug.csv' },
  summary: { total: 5, applied: 2, warning: 2, error: 1, rolled_back: 1, ready: 1 },
  rows: [
    { row_number: 1, student_code: '52020001', student_name: 'ด.ช. นักเรียน ทดสอบหนึ่ง', classification: 'INSERT_NEW',        status: 'APPLIED',  message_th: 'นำเข้าสำเร็จ',            can_rollback: true,  can_apply: false, can_confirm_guardian_update: false, can_confirm_reactivate: false, rollback_status: null, input_vehicle_plate: 'กข-1111 ลำปาง', matched_display_plate: 'กข-1111 ลำปาง' },
    { row_number: 2, student_code: '52020002', student_name: 'ด.ญ. นักเรียน ทดสอบสอง', classification: 'GUARDIAN_MISMATCH',  status: 'WARNING',  message_th: 'ข้อมูลผู้ปกครองไม่ตรงกับในระบบ', can_rollback: false, can_apply: false, can_confirm_guardian_update: true,  can_confirm_reactivate: false, rollback_status: null, guardian_mismatch: true, guardian_current: 'ผู้ปกครอง เดิม', guardian_input: 'ผู้ปกครอง ใหม่', input_vehicle_plate: 'กข-1111 ลำปาง', matched_display_plate: 'กข-1111 ลำปาง' },
    { row_number: 3, student_code: '52020003', student_name: 'ด.ช. นักเรียน ทดสอบสาม', classification: 'SOFT_DELETED_SAME_SCHOOL_REACTIVATE', status: 'WARNING', message_th: 'เคยถูกลบ ต้องยืนยันกู้คืน', can_rollback: false, can_apply: false, can_confirm_guardian_update: false, can_confirm_reactivate: true, rollback_status: null, action_required: 'ยืนยันกู้คืนนักเรียน', input_vehicle_plate: 'กข-2222 ลำปาง', matched_display_plate: 'กข-2222 ลำปาง' },
    { row_number: 4, student_code: 'BAD',      student_name: null,                        classification: 'VEHICLE_SOFT_DELETED', status: 'ERROR', message_th: 'รถถูกปิดใช้งาน',      can_rollback: false, can_apply: false, can_confirm_guardian_update: false, can_confirm_reactivate: false, rollback_status: null, input_vehicle_plate: 'กข-9999 ลำปาง', matched_display_plate: null },
    { row_number: 5, student_code: '52020005', student_name: 'ด.ญ. นักเรียน ทดสอบห้า',  classification: 'INSERT_NEW',        status: 'APPLIED',  message_th: 'ย้อนกลับแล้ว',           can_rollback: false, can_apply: false, can_confirm_guardian_update: false, can_confirm_reactivate: false, rollback_status: 'ROLLED_BACK', input_vehicle_plate: 'กข-1111 ลำปาง', matched_display_plate: 'กข-1111 ลำปาง' },
  ],
} };

// Synthetic pickup fixtures. Names and plates are invented for this harness;
// no production record is used.
const PICKUP_POINTS = [
  { id: 'PP-1', label: 'หน้าโรงเรียนบ้านตัวอย่าง', latitude: 18.2888, longitude: 99.4908, session: 'both',    notes: 'จอดฝั่งซ้าย',  vehicle_id: 'V-1', plate_no: 'กข-1111 ลำปาง', student_count: 6 },
  { id: 'PP-2', label: 'ปาก ซ.5 ถนนตัวอย่าง',      latitude: 18.2931, longitude: 99.4972, session: 'morning', notes: '',              vehicle_id: 'V-1', plate_no: 'กข-1111 ลำปาง', student_count: 3 },
  { id: 'PP-3', label: 'ตลาดสดตัวอย่าง',            latitude: 18.2802, longitude: 99.4855, session: 'evening', notes: '',              vehicle_id: 'V-2', plate_no: 'กข-2222 ลำปาง', student_count: 4 },
];
const PICKUP_STUDENTS = [
  { id: 'S-1', prefix: 'ด.ช.', first_name: 'นักเรียน', last_name: 'ทดสอบหนึ่ง', grade: 'ป.4', classroom: '1' },
  { id: 'S-2', prefix: 'ด.ญ.', first_name: 'นักเรียน', last_name: 'ทดสอบสอง',  grade: 'ป.4', classroom: '2' },
  { id: 'S-3', prefix: 'ด.ช.', first_name: 'นักเรียน', last_name: 'ทดสอบสาม',  grade: 'ป.5', classroom: '1' },
];
const PICKUP_VEHICLES = [
  { id: 'V-1', plate_no: 'กข-1111 ลำปาง', student_count: 9 },
  { id: 'V-2', plate_no: 'กข-2222 ลำปาง', student_count: 4 },
];

// Admin map + check view: the same three points plus one of each problem the
// check chips count (outside Lampang, zero coords, no students, near-duplicate).
const ADMIN_PICKUP_MAP_POINTS = [
  ...PICKUP_POINTS.map(p => ({ ...p, sequence: 0, school_names: ['โรงเรียนบ้านตัวอย่าง'] })),
  { id: 'PP-4', label: 'หน้าวัดตัวอย่าง (ซ้ำ)', latitude: 18.28890, longitude: 99.49095, session: 'both', notes: '', sequence: 0, vehicle_id: 'V-1', plate_no: 'กข-1111 ลำปาง', student_count: 0, school_names: [] },
  { id: 'PP-5', label: 'จุดปักพิกัดนอกจังหวัด', latitude: 13.7563, longitude: 100.5018, session: 'morning', notes: '', sequence: 0, vehicle_id: 'V-2', plate_no: 'กข-2222 ลำปาง', student_count: 2, school_names: ['โรงเรียนตัวอย่างสอง'] },
  { id: 'PP-6', label: 'จุดยังไม่ปักพิกัด', latitude: 0, longitude: 0, session: 'evening', notes: '', sequence: 0, vehicle_id: 'V-2', plate_no: 'กข-2222 ลำปาง', student_count: 1, school_names: ['โรงเรียนตัวอย่างสอง'] },
];

// Synthetic research fixtures — invented numbers, no production record.
const SNAP_METRICS = {
  total_students: 1240, students_with_vehicle: 1102, students_with_parent: 998,
  total_vehicles: 186, vehicles_with_insurance: 171, vehicles_inspected: 160,
  vehicles_passed: 152, morning_total: 186, morning_done: 174,
  evening_total: 186, evening_done: 168, active_users: 276, total_users: 312,
  emergency_count: 0,
};
const EVAL_SUMMARY = {
  baseline: { date: '2026-01-08', data: { ...SNAP_METRICS, students_with_vehicle: 940, vehicles_inspected: 121 } },
  latest:   { date: '2026-08-25', data: SNAP_METRICS },
  role_actions: {
    driver:      { total: 42, actions: { LOGIN: 20, UPDATE: 14, CREATE: 8 } },
    school:      { total: 24, actions: { IMPORT: 6, UPDATE: 12, EXPORT: 6 } },
    affiliation: { total: 9,  actions: { LOGIN: 5, EXPORT: 4 } },
    province:    { total: 31, actions: { LOGIN: 12, EXPORT: 19 } },
    transport:   { total: 3,  actions: { LOGIN: 3 } },
    admin:       { total: 58, actions: { LOGIN: 22, UPDATE: 20, DELETE: 4, EXPORT: 12 } },
  },
  role_exports: { driver: 0, school: 6, affiliation: 4, province: 19, transport: 0, admin: 12 },
};

const SCENARIOS = {
  'attendance-monthly': {
    '/api/reports/monthly': { data: { month: '2026-11', total_students: 3, days_with_data: 5,
      morning_expected: 3, evening_expected: 3, total_morning_done: 7, total_evening_done: 10,
      total_morning_expected: 7, total_evening_expected: 12, morning_kpi: 100, evening_kpi: 83.33,
      days_morning_100: 2, days_evening_100: 1, emergency_count: 0,
      morning_self: 5, morning_self_people: 1, morning_leave: 3, morning_leave_people: 2,
      evening_self: 2, evening_self_people: 1, evening_leave: 1, evening_leave_people: 1,
      morning_conflict: 0, evening_conflict: 0, schools: [], vehicles: [], daily_trend: [] } },
  },
  'teacher-profile-edit': {
    '/api/school/students': { data: [{ id: 501, student_code: 'T501', prefix: 'เด็กชาย', first_name: 'นักเรียน', last_name: 'ทดสอบ', grade: 'ป.1', classroom: '1', morning_enabled: true, evening_enabled: true, vehicle_id: 'V1', parent_name: 'ผู้ปกครองตัวอย่าง' }], meta: { page: 1, per_page: 20, total: 1 } },
    '/api/school/vehicles': { data: [{ id: 'V1', plate_no: 'กข-9001 ลำปาง', vehicle_type: 'รถตู้', owner_name: 'เจ้าของตัวอย่าง', insurance_status: 'มีประกัน', insurance_type: 'ชั้น 1', insurance_expiry: '2026-12-31', student_count: 1 }] },
  },
  // round not started — the case the old UI wrongly showed as a big warning
  normal: {
    '/api/province/dashboard': { data: dash({ morning_done: 3980, morning_total: 4654, evening_total: 4651, morning_pending: 674 }) },
    '/api/admin/users':                 { data: USER_ROWS, meta: { page: 1, per_page: 50, total: 276 } },
    '/api/admin/users?is_active=false': { data: [], meta: { page: 1, per_page: 5, total: 643 } },
    '/api/admin/users-needing-action': { data: { total: 643, rows: [
      { id: 101, username: 'user-a', display_name: 'ผู้ใช้ตัวอย่าง ก', is_active: true,  must_change_password: true },
      { id: 102, username: 'user-b', display_name: 'ผู้ใช้ตัวอย่าง ข', is_active: true,  must_change_password: true },
      { id: 103, username: 'user-c', display_name: 'ผู้ใช้ตัวอย่าง ค', is_active: false, must_change_password: false },
    ] } },
    '/api/admin/roster-requests-pending': { data: { total: 0, rows: [] } },
    '/api/admin/audit-logs': { data: AUDIT_ROWS, meta: { page: 1, per_page: 30, total: 1284 } },
    '/api/province/schools':      { data: SCHOOL_ROWS, meta: { page: 1, per_page: 50, total: 317 } },
    '/api/province/affiliations': { data: AFFILIATION_ROWS },
    '/api/province/vehicles':     { data: VEHICLE_ROWS },
    '/api/affiliation/vehicles':  { data: VEHICLE_ROWS, meta: { page: 1, per_page: 50, total: 3 } },
    '/api/school/vehicles':       { data: VEHICLE_ROWS, meta: { page: 1, per_page: 50, total: 3 } },
    '/api/transport/vehicles':    { data: VEHICLE_ROWS, meta: { page: 1, per_page: 50, total: 3 } },
    '/api/admin/student-transfer-requests': { data: TRANSFER_ROWS },
    '/api/admin/vehicle-requests': { data: VEH_REQ_ROWS },
    '/api/affiliation/transfer-requests': { data: AFF_TRANSFER_ROWS },
    '/api/affiliation/vehicle-requests':  { data: VEH_REQ_ROWS },
    '/api/province/students':    { data: STUDENT_ROWS, meta: { page: 1, per_page: 50, total: 4696 } },
    '/api/affiliation/schools':  { data: SCHOOL_ROWS },
    '/api/school/students':      { data: STUDENT_ROWS, meta: { page: 1, per_page: 20, total: 1284 } },
    '/api/school/vehicles/all':  { data: VEHICLE_ROWS },
    '/api/affiliation/students': { data: STUDENT_ROWS, meta: { page: 1, per_page: 50, total: 1284 } },
  },
  // everything quiet — verifies empty cards collapse instead of standing tall
  zero: {
    '/api/province/dashboard': { data: dash() },
    '/api/admin/users':                 { data: [], meta: { total: 276 } },
    '/api/admin/users?is_active=false': { data: [], meta: { total: 0 } },
    '/api/admin/users-needing-action': { data: { total: 0, rows: [] } },
    '/api/admin/roster-requests-pending': { data: { total: 0, rows: [] } },
    '/api/admin/audit-logs': { data: [], meta: { total: 0 } },
  },
  // large numbers — verifies tabular-nums alignment and no layout break
  large: {
    '/api/province/dashboard': { data: dash({
      total_vehicles: 128450, total_students: 1284560, total_schools: 12840,
      morning_done: 1180450, morning_total: 1284560, morning_pending: 104110,
      evening_done: 990120, evening_total: 1284560, evening_pending: 294440,
      recent_emergencies: 128,
    }) },
    '/api/admin/users':                 { data: [], meta: { total: 986420 } },
    '/api/admin/users?is_active=false': { data: [], meta: { total: 12480 } },
    '/api/admin/users-needing-action': { data: { total: 12480, rows: [
      { id: 1, display_name: 'ชื่อผู้ใช้ที่ยาวมากเพื่อทดสอบการตัดบรรทัดภาษาไทยในการ์ด', is_active: false, must_change_password: false },
    ] } },
    '/api/admin/roster-requests-pending': { data: { total: 8934, rows: [
      { id: 1, school_name: 'โรงเรียนตัวอย่างที่มีชื่อยาวมากเพื่อทดสอบ', request_type: 'add', created_at: '2026-08-26T01:00:00Z' },
    ] } },
    '/api/admin/audit-logs': { data: [
      { id: 1, actor_name: 'ผู้ใช้ตัวอย่าง', entity_type: 'student', created_at: '2026-08-26T02:00:00Z' },
    ], meta: { total: 4210 } },
  },
  // every call fails — dashboard must degrade, not blank out
  error: { __ALL_FAIL__: true },
  // Some dashboard feeds answer 500 while the rest load. The failed sections
  // must say so and read "—"; before the fix they were swallowed into
  // null / [] and rendered as 0 ("no emergencies", "nothing to do").
  aff_dash_partial_500: {
    '/api/affiliation/dashboard':        { __status: 500, message: 'ระบบขัดข้องชั่วคราว' },
    '/api/affiliation/vehicles-at-risk': { __status: 500, message: 'ระบบขัดข้องชั่วคราว' },
  },
  school_dash_partial_500: {
    '/api/school/dashboard': { __status: 500, message: 'ระบบขัดข้องชั่วคราว' },
    '/api/school/leaves':    { __status: 500, message: 'ระบบขัดข้องชั่วคราว' },
  },
  transport_vehicle_500: {
    '/api/transport/vehicles': { __status: 500, message: 'ระบบขัดข้องชั่วคราว' },
  },

  // บัญชีคนขับที่ยังไม่ผูกกับรถ (`driver_id` ว่าง) — พบจริงบน production
  // 27 ส.ค. 2569 บัญชีแบบนี้เคยติดกับดัก: PretripModal ที่ปิดไม่ได้เปิดขึ้นมา
  // แล้วทุกปุ่มในนั้นล้มเหลวด้วยเหตุเดียวกัน ออกจากหน้าไม่ได้เลย
  // หน้าต้องอธิบายสาเหตุเป็นภาษาไทย ไม่ใช่ปล่อยข้อความอังกฤษดิบหรือเปิดโมดัลค้าง
  // สถานะจริงที่วัดจาก production: 4 เส้นทางตอบ 400 พร้อมข้อความอังกฤษ
  // อีก 2 เส้นทางตอบ 409 พร้อมข้อความไทย — ความไม่สม่ำเสมอนี้จำลองไว้ตามจริง
  driver_unlinked: {
    '/api/driver/pretrip-status':      { __status: 400, message: 'Vehicle not found for this driver account' },
    '/api/driver/status-today':        { __status: 400, message: 'Vehicle not found for this driver account' },
    '/api/driver/roster':              { __status: 400, message: 'Vehicle not found for this driver account' },
    '/api/driver/profile':             { __status: 400, message: 'Vehicle not found for this driver account' },
    '/api/driver/authorized-vehicles': { __status: 409, message: 'บัญชีนี้ยังไม่เชื่อมกับข้อมูลคนขับ' },
    '/api/driver/active-shift':        { __status: 409, message: 'บัญชีนี้ยังไม่เชื่อมกับข้อมูลคนขับ' },
  },
};

// ── การตรวจรับรองรถของขนส่ง — ใช้ทดสอบขั้นตอนที่ "เขียนข้อมูล" ────────────
// รูปทรงข้อมูลลอกจาก production จริง (ตรวจเมื่อ 27 ส.ค. 2569) เพื่อให้ flow
// เริ่มตรวจ → ลงรายการ → ยกเลิก เดินได้เหมือนของจริงโดยไม่แตะฐานข้อมูลจริง
const VERIFY_QUEUE = [
  { id: 9001, request_no: 'VIA-20260827-TEST01', vehicle_id: 1, plate_no: 'กข-1111 ลำปาง',
    vehicle_type: 'รถตู้', status: 'READY_TO_PRINT', verification_status: 'UNVERIFIED',
    issuing_school_name: 'โรงเรียนตัวอย่าง ก', certified_capacity: null,
    peak_rider_count: 12, morning_rider_count: 12, evening_rider_count: 11,
    schools: [{ school_id: 11, school_name: 'โรงเรียนตัวอย่าง ก', morning_rider_count: 12, evening_rider_count: 11, peak_rider_count: 12 }],
    routes: [], drivers: [] },
  { id: 9002, request_no: 'VIA-20260827-TEST02', vehicle_id: 2, plate_no: 'กข-2222 ลำปาง',
    vehicle_type: 'รถสองแถว', status: 'READY_TO_PRINT', verification_status: 'UNVERIFIED',
    issuing_school_name: 'โรงเรียนตัวอย่าง ข', certified_capacity: null,
    peak_rider_count: 20, morning_rider_count: 20, evening_rider_count: 20,
    schools: [{ school_id: 12, school_name: 'โรงเรียนตัวอย่าง ข', morning_rider_count: 20, evening_rider_count: 20, peak_rider_count: 20 }],
    routes: [], drivers: [] },
];

// สถานะจำลองของการตรวจ 1 ครั้ง — จำเป็นเพราะหน้าอ่าน attempts จาก detail
// *หลัง* กดเริ่มตรวจ ถ้า mock ไร้สถานะ ขั้นตอนนี้จะทดสอบไม่ได้เลย
// รีเซ็ตทุกครั้งที่เปิดหน้าใหม่ (ดู newPage) เพื่อไม่ให้ capture รบกวนกัน
let inspectionAttempt = null;
export function resetInspectionState() { inspectionAttempt = null; }

const CHECKLIST_TEMPLATE = {
  template_name: 'รายการตรวจสภาพรถรับส่งนักเรียน', version_no: 3,
  items: [
    { item_code: 'BRAKE',  category: 'ระบบความปลอดภัย', label_th: 'ระบบเบรก' },
    { item_code: 'TIRE',   category: 'ระบบความปลอดภัย', label_th: 'สภาพยางและลมยาง' },
    { item_code: 'BELT',   category: 'ระบบความปลอดภัย', label_th: 'เข็มขัดนิรภัยครบทุกที่นั่ง' },
    { item_code: 'LIGHT',  category: 'อุปกรณ์ไฟ',       label_th: 'ไฟหน้า ไฟท้าย ไฟเลี้ยว' },
    { item_code: 'EXIT',   category: 'ทางออกฉุกเฉิน',   label_th: 'ประตูและทางออกฉุกเฉิน' },
  ],
};

const VERIFY_DRIVERS = [
  { driver_id: 501, name: 'คนขับ ทดสอบหนึ่ง', license_no: null, license_expiry: null },
  { driver_id: 502, name: 'คนขับ ทดสอบสอง', license_no: null, license_expiry: null },
];

// Endpoints shared by every scenario. The pickup editors are the same form on
// two roles; both need points, pupils and (for the school) vehicles before the
// editor can be opened at all.
/* รายชื่อนักเรียนของคนขับ — ชื่อสมมติล้วน ใช้กับหน้าเช็กชื่อซึ่งเป็นภาพหลัก
   ในคู่มือคนขับ ถ้าไม่มี fixture นี้ หน้าจะขึ้น "ยังไม่มีนักเรียนในรถคันนี้"
   แล้วครูจะไม่เห็นสิ่งที่ต้องกดจริง ๆ ตอนใช้งาน
   สถานะจงใจให้ปนกัน: ขึ้นรถแล้ว / ยังไม่ขึ้น / ลา — ครอบคลุมทุกแบบที่คนขับเจอ */
const DRIVER_ROSTER = {
  vehicle: { id: 1, plate_no: 'กข-1111 ลำปาง', vehicle_type: 'รถตู้' },
  students: [
    { id: 501, first_name: 'ก',   last_name: 'ตัวอย่างหนึ่ง', grade: 'ป.3', classroom: '2', school_name: 'โรงเรียนตัวอย่าง ก', morning_done: 1, evening_done: 0, leave_session: null },
    { id: 502, first_name: 'ข',   last_name: 'ตัวอย่างสอง',  grade: 'ป.3', classroom: '2', school_name: 'โรงเรียนตัวอย่าง ก', morning_done: 1, evening_done: 0, leave_session: null },
    { id: 503, first_name: 'ค',   last_name: 'ตัวอย่างสาม',  grade: 'ป.5', classroom: '1', school_name: 'โรงเรียนตัวอย่าง ก', morning_done: 0, evening_done: 0, leave_session: null },
    { id: 504, first_name: 'ง',   last_name: 'ตัวอย่างสี่',   grade: 'ป.6', classroom: '3', school_name: 'โรงเรียนตัวอย่าง ข', morning_done: 0, evening_done: 0, leave_session: 'morning' },
    { id: 505, first_name: 'จ',   last_name: 'ตัวอย่างห้า',   grade: 'ม.1', classroom: '1', school_name: 'โรงเรียนตัวอย่าง ข', morning_done: 0, evening_done: 0, leave_session: null },
  ],
};

/* แดชบอร์ดรายบทบาท — จำนวนถูกตั้งให้ "มีงานค้างอยู่บ้าง" ไม่ใช่ศูนย์และไม่ใช่
   เสร็จครบ เพราะภาพในคู่มือควรแสดงสภาพวันทำงานจริงที่ครูจะเจอ */
const SCHOOL_DASH = {
  school: { id: 'SCH0001', name: 'โรงเรียนตัวอย่าง ก', affiliation_name: 'สังกัดตัวอย่าง เขต 1' },
  date: '2026-08-27',
  total_students: 128, total_vehicles: 10,
  morning_total: 128, morning_done: 121, morning_pending: 7, morning_leave: 1,
  evening_total: 128, evening_done: 96, evening_pending: 32, evening_leave: 1,
  recent_emergencies: 0,
  // ต้องครบทั้ง 6 field — SchoolDashboard หารทีละคู่แล้วเฉลี่ย ถ้าขาดตัวใด
  // ตัวหนึ่งผลลัพธ์กลายเป็น NaN แล้วหน้าจะขึ้น 'NaN% ครบถ้วน'
  completeness: {
    students_total: 128, students_with_vehicle: 118, students_with_parent: 96,
    vehicles_total: 10, vehicles_inspected: 9, vehicles_insured: 10,
  },
};
const AFFILIATION_DASH = { ...dash({
  total_schools: 42, total_students: 1284, total_vehicles: 96, total_affiliations: 1,
  morning_total: 1284, morning_done: 1180, morning_pending: 104,
  evening_total: 1284, evening_done: 902, evening_pending: 382,
}) };
// field ต้องตรงกับที่ TransportDashboard อ่าน — ถ้า total_vehicles หายไป
// หน้าจะขึ้น 'ยังไม่มีรถในระบบ' ทั้งที่รายการข้างล่างแสดงรถอยู่
const TRANSPORT_DASH = {
  total_vehicles: 481,
  passed: 402, not_inspected: 54, needs_fix: 21, failed: 4,
  insurance_ok: 438, no_insurance_data: 19, expired_insurance: 8, expiring_insurance: 16,
  expiring_docs_count: 23, expired_docs_count: 6,
};
const STATUS_TODAY = {
  date: '2026-08-27',
  // SchoolOverrideModal consumes vehicles[].students — the inverted "tick who
  // did NOT board" picker is driven entirely from this shape, so the fixture
  // has to carry one pupil of each state the picker branches on.
  vehicles: [
    { vehicle_id: 1, plate_no: 'กข-1111 ลำปาง', students: [
      { id: 501, name: 'ด.ช.นักเรียน ตัวอย่าง ก', grade: 'ป.3', classroom: '2',
        morning_enabled: true, evening_enabled: true, morning_done: false, evening_done: false, leave_session: null },
      { id: 502, name: 'ด.ญ.นักเรียน ตัวอย่าง ข', grade: 'ป.3', classroom: '2',
        morning_enabled: true, evening_enabled: true, morning_done: false, evening_done: false, leave_session: null },
      { id: 503, name: 'ด.ช.นักเรียน ตัวอย่าง ค', grade: 'ป.5', classroom: '1',
        morning_enabled: true, evening_enabled: true, morning_done: true,  evening_done: false, leave_session: null },
      { id: 504, name: 'ด.ญ.นักเรียน ตัวอย่าง ง', grade: 'ป.6', classroom: '3',
        morning_enabled: true, evening_enabled: true, morning_done: false, evening_done: false, leave_session: 'morning' },
    ] },
    { vehicle_id: 2, plate_no: 'กข-2222 ลำปาง', students: [
      { id: 505, name: 'ด.ช.นักเรียน ตัวอย่าง จ', grade: 'ม.1', classroom: '1',
        morning_enabled: false, evening_enabled: true, morning_done: false, evening_done: false, leave_session: null },
    ] },
  ],
  rows: [
    { vehicle_id: 1, plate_no: 'กข-1111 ลำปาง', driver_name: 'คนขับ ตัวอย่าง ก', school_name: 'โรงเรียนตัวอย่าง ก', morning_total: 9, morning_done: 9, evening_total: 9, evening_done: 8 },
    { vehicle_id: 2, plate_no: 'กข-2222 ลำปาง', driver_name: 'คนขับ ตัวอย่าง ข', school_name: 'โรงเรียนตัวอย่าง ก', morning_total: 4, morning_done: 3, evening_total: 4, evening_done: 4 },
    { vehicle_id: 3, plate_no: 'กข-3333 ลำปาง', driver_name: '-',              school_name: 'โรงเรียนตัวอย่าง ข', morning_total: 0, morning_done: 0, evening_total: 0, evening_done: 0 },
  ],
};
const LIVE_VEHICLES = { vehicles: [
  { vehicle_id: 1, plate_no: 'กข-1111 ลำปาง', driver_name: 'คนขับ ตัวอย่าง ก', latitude: 18.2888, longitude: 99.4908, recorded_at: '2026-08-27T09:12:00+07:00', is_stale: false, students_onboard: 9 },
  { vehicle_id: 2, plate_no: 'กข-2222 ลำปาง', driver_name: 'คนขับ ตัวอย่าง ข', latitude: 18.2801, longitude: 99.5012, recorded_at: '2026-08-27T09:10:00+07:00', is_stale: false, students_onboard: 3 },
] };
const LEAVES = [
  { id: 11, student_id: 504, student_name: 'ง ตัวอย่างสี่', grade: 'ป.6', classroom: '3', leave_session: 'morning', leave_date: '2026-08-27', reason: 'ผู้ปกครองมารับเอง', recorded_by: 'ครูตัวอย่าง' },
];
const EMERGENCIES = [
  { id: 3, vehicle_id: 2, plate_no: 'กข-2222 ลำปาง', driver_name: 'คนขับ ตัวอย่าง ข', kind: 'breakdown', note: 'ยางรั่วระหว่างทาง (ตัวอย่าง)', created_at: '2026-08-26T07:41:00+07:00', resolved_at: '2026-08-26T08:05:00+07:00' },
];
const AUDIT_ROWS_GENERIC = { data: AUDIT_ROWS, meta: { page: 1, per_page: 30, total: 1284 } };
// The emergency pages paginate, so their fixture must carry `meta` like the
// real API does (sendSuccess(res, rows, 'OK', result.meta)).
const EMERGENCIES_PAGED = { data: EMERGENCIES, meta: { page: 1, per_page: 20, total: EMERGENCIES.length } };

// ── เรื่องที่ต้องมีส่วนร่วม (participation cases) ─────────────────────────
// เปิดใช้บน production 7 ก.ย. 2569 แต่ยังไม่เคยมีภาพในคู่มือเลยสักใบ
//
// รูปทรงข้อมูลลอกจาก API จริง ไม่ใช่จากหน้าจอ:
//   - รายการ  = participation.routes.js GET /cases → sendSuccess(rows, meta)
//               ฟิลด์ตามคอลัมน์ที่ SELECT ไว้เป๊ะ ๆ
//   - รายเรื่อง = GET /cases/:id → { ...c.*, events }
//               events ใช้ `occurred_at` ไม่ใช่ created_at (ตาราง events
//               ไม่มีคอลัมน์ created_at เลย — migration 050)
//   - สรุป     = GET /summary → summariseParticipation() ต้องครบทุก bucket
//               ของทุกสถานะ/ประเภท/บทบาท ไม่งั้นการ์ดจะขึ้น 0 ปนกับ undefined
//
// ขอบเขตเป็นของจริงต่อบทบาท ไม่ใช่ชุดเดียวใช้ทุกคน เพราะภาพต้องไม่ขัดกับคู่มือ:
// คนขับ "เห็นเฉพาะเรื่องที่ตัวเองยื่น" (scopeClause: c.initiated_by = ?) ถ้าภาพ
// โชว์เรื่องของโรงเรียนปนมาด้วย ครูที่อ่านคู่มือจะเข้าใจสิทธิ์ผิดทันที
// เช่นเดียวกับขนส่งที่เห็นเฉพาะ scope_type = 'TRANSPORT'
//
// ข้อมูลทั้งหมดสมมติ และตารางชุดนี้จงใจไม่เก็บข้อมูลส่วนบุคคลอยู่แล้ว —
// ไม่มีชื่อเด็ก ไม่มีเบอร์โทร ไม่มีเลขบัตร ไม่มีรหัสนักเรียน ในทุกช่องข้อความ
const P_NOTE = 'ตัวชี้วัดการมีส่วนร่วม แยกจาก operational KPI และไม่ใช่ผลการวิจัย';

const pCase = (o) => ({
  decision: null, decided_at: null, assigned_to: null, due_at: null,
  completed_at: null, feedback_sent_at: null,
  linked_entity_type: null, linked_entity_id: null,
  updated_at: o.created_at, ...o,
});

// เรื่องที่ยัง "ไม่จบ" — ตัวกรองตั้งต้นของหน้าคือ "ที่ยังไม่จบ" (open=true)
// ซึ่งตัด CLOSED/WITHDRAWN ออก ถ้า fixture ใส่เรื่องที่ปิดแล้วเข้ามาด้วย
// ภาพจะขัดกับชิปที่ถูกไฮไลต์อยู่บนหน้าจอเดียวกัน
const P_CASE_SAFETY_SCHOOL = pCase({
  id: 9101, case_no: 'PC-20260907-4F2A10', case_type: 'SAFETY_CONCERN',
  subject: 'จุดจอดรับนักเรียนหน้าโรงเรียนตัวอย่าง ก อยู่บนช่องจราจร',
  scope_type: 'SCHOOL', scope_id: 'SCH0001', initiated_role: 'school',
  status: 'ACKNOWLEDGED', created_at: '2026-09-07T01:15:00Z',
  updated_at: '2026-09-07T04:05:00Z',
});
const P_CASE_POLICY_AFF = pCase({
  id: 9102, case_no: 'PC-20260907-7C1B94', case_type: 'POLICY_PROPOSAL',
  subject: 'เสนอให้กำหนดรอบตรวจสภาพรถรับส่งนักเรียนปีละสองครั้ง',
  scope_type: 'AFFILIATION', scope_id: 'AFF001', initiated_role: 'affiliation',
  status: 'IN_CONSULTATION', created_at: '2026-09-07T02:40:00Z',
  updated_at: '2026-09-08T01:20:00Z',
});
const P_CASE_SERVICE_SCHOOL = pCase({
  id: 9103, case_no: 'PC-20260907-B8E551', case_type: 'SERVICE_ISSUE',
  subject: 'รอบเย็นออกช้ากว่ากำหนดต่อเนื่องสามสัปดาห์',
  scope_type: 'SCHOOL', scope_id: 'SCH0002', initiated_role: 'driver',
  status: 'DECIDED', decision: 'APPROVED', decided_at: '2026-09-08T03:10:00Z',
  created_at: '2026-09-07T03:55:00Z', updated_at: '2026-09-08T03:10:00Z',
});
const P_CASE_DATA_TRANSPORT = pCase({
  id: 9104, case_no: 'PC-20260907-D3A207', case_type: 'DATA_QUALITY',
  subject: 'ทะเบียนรถในระบบสะกดไม่ตรงกับที่จดทะเบียนจริง',
  scope_type: 'TRANSPORT', scope_id: null, initiated_role: 'transport',
  status: 'ASSIGNED', decision: 'APPROVED', decided_at: '2026-09-08T01:35:00Z',
  assigned_to: 6, created_at: '2026-09-07T06:20:00Z', updated_at: '2026-09-08T02:15:00Z',
});
const P_CASE_RESOURCE_PROV = pCase({
  id: 9105, case_no: 'PC-20260908-91FC66', case_type: 'RESOURCE_REQUEST',
  subject: 'ขอสนับสนุนเสื้อสะท้อนแสงสำหรับผู้ดูแลรถประจำภาคเรียน',
  scope_type: 'PROVINCE', scope_id: null, initiated_role: 'province',
  status: 'COMPLETED', decision: 'APPROVED', decided_at: '2026-09-08T02:00:00Z',
  assigned_to: 2, completed_at: '2026-09-08T07:30:00Z',
  created_at: '2026-09-08T00:45:00Z', updated_at: '2026-09-08T07:30:00Z',
});
const P_CASE_SAFETY_TRANSPORT = pCase({
  id: 9106, case_no: 'PC-20260907-5A9D18', case_type: 'SAFETY_CONCERN',
  subject: 'ขอเกณฑ์ตรวจเข็มขัดนิรภัยของรถสองแถวให้ชัดเจนกว่าเดิม',
  scope_type: 'TRANSPORT', scope_id: null, initiated_role: 'school',
  status: 'SUBMITTED', created_at: '2026-09-07T07:45:00Z',
});
const P_CASE_SERVICE_SCH0001 = pCase({
  id: 9107, case_no: 'PC-20260908-2E77A5', case_type: 'SERVICE_ISSUE',
  subject: 'ขอเพิ่มรอบรับ-ส่งสำหรับนักเรียนชั้นอนุบาล',
  scope_type: 'SCHOOL', scope_id: 'SCH0001', initiated_role: 'school',
  status: 'SUBMITTED', created_at: '2026-09-08T02:30:00Z',
});
const P_CASE_RESOURCE_AFF = pCase({
  id: 9108, case_no: 'PC-20260908-3C6E88', case_type: 'RESOURCE_REQUEST',
  subject: 'ขอสนับสนุนงบประมาณอบรมคนขับรถรับส่งนักเรียนประจำปี',
  scope_type: 'AFFILIATION', scope_id: 'AFF001', initiated_role: 'affiliation',
  status: 'SUBMITTED', created_at: '2026-09-08T03:05:00Z',
});
// สองเรื่องนี้คนขับ driver01 เป็นผู้ยื่นเอง — เป็นทั้งหมดที่บัญชีคนขับเห็นได้
const P_CASE_DRIVER_SAFETY = pCase({
  id: 9111, case_no: 'PC-20260907-6D3E02', case_type: 'SAFETY_CONCERN',
  subject: 'จุดรับตรงปากซอยไม่มีที่ให้เด็กยืนรอ ต้องยืนบนไหล่ทาง',
  scope_type: 'SCHOOL', scope_id: 'SCH0001', initiated_role: 'driver',
  status: 'ACKNOWLEDGED', created_at: '2026-09-07T00:30:00Z',
  updated_at: '2026-09-07T04:40:00Z',
});
const P_CASE_DRIVER_ROUTE = pCase({
  id: 9112, case_no: 'PC-20260908-A0F7B9', case_type: 'SERVICE_ISSUE',
  subject: 'เส้นทางที่กำหนดมีช่วงถนนแคบ รถสวนกันไม่ได้ในชั่วโมงเร่งด่วน',
  scope_type: 'SCHOOL', scope_id: 'SCH0001', initiated_role: 'driver',
  status: 'DECIDED', decision: 'DEFERRED', decided_at: '2026-09-08T04:15:00Z',
  created_at: '2026-09-08T00:20:00Z', updated_at: '2026-09-08T04:15:00Z',
});

// เรื่องที่เดินครบวง — ยื่น → รับเรื่อง → มีมติพร้อมเหตุผล → มอบหมาย →
// ดำเนินการเสร็จ → แจ้งผลกลับผู้เสนอ คือลำดับที่คู่มือทุกฉบับอธิบายไว้
// ภาพของหน้ารายเรื่องจึงต้องเห็นครบทั้งหกขั้น ไม่ใช่เรื่องที่เพิ่งยื่น
const P_CASE_CLOSED_LOOP = pCase({
  id: 9001, case_no: 'PC-20260907-C4D5E6', case_type: 'SAFETY_CONCERN',
  subject: 'ขอย้ายจุดรับนักเรียนออกจากปากทางโค้งถนนสายตัวอย่าง',
  body: 'จุดรับปัจจุบันอยู่ปากทางโค้ง รถที่วิ่งสวนมามองไม่เห็นเด็กที่ยืนรอ '
      + 'ขอให้ย้ายไปหน้าศาลาประชาคมซึ่งห่างออกไปประมาณ 80 เมตรและมีไหล่ทางกว้างพอ',
  scope_type: 'SCHOOL', scope_id: 'SCH0001',
  initiated_by: 4, initiated_role: 'school',
  status: 'CLOSED',
  decision: 'APPROVED',
  decision_rationale: 'เห็นชอบให้ย้ายจุดรับไปหน้าศาลาประชาคม เพราะระยะมองเห็นของรถที่วิ่งสวนมายาวกว่าเดิมกว่าสองเท่า และมีไหล่ทางให้เด็กยืนรอพ้นผิวจราจร',
  decided_by: 2, decided_at: '2026-09-07T07:40:00Z',
  assigned_to: 6,
  completed_at: '2026-09-08T06:20:00Z', feedback_sent_at: '2026-09-08T08:05:00Z',
  created_at: '2026-09-07T01:10:00Z', updated_at: '2026-09-08T08:05:00Z',
  events: [
    { id: 5101, event_type: 'SUBMITTED',    actor_role: 'school',
      note: 'จุดรับปัจจุบันอยู่ปากทางโค้ง เด็กต้องยืนรอบนผิวจราจร ขอให้พิจารณาย้ายจุดรับ',
      evidence_ref: null, occurred_at: '2026-09-07T01:10:00Z' },
    { id: 5102, event_type: 'ACKNOWLEDGED', actor_role: 'province',
      note: 'รับเรื่องไว้พิจารณา และนัดลงพื้นที่ดูจุดจริงร่วมกับขนส่งจังหวัดในวันเดียวกัน',
      evidence_ref: null, occurred_at: '2026-09-07T03:25:00Z' },
    { id: 5103, event_type: 'DECIDED',      actor_role: 'province',
      note: 'เห็นชอบให้ย้ายจุดรับไปหน้าศาลาประชาคม เพราะระยะมองเห็นของรถที่วิ่งสวนมายาวกว่าเดิมกว่าสองเท่า และมีไหล่ทางให้เด็กยืนรอพ้นผิวจราจร',
      evidence_ref: 'บันทึกที่ ลป 0001/2569', occurred_at: '2026-09-07T07:40:00Z' },
    { id: 5104, event_type: 'ASSIGNED',     actor_role: 'province',
      note: 'มอบหมายขนส่งจังหวัดติดป้ายจุดรับใหม่ และให้โรงเรียนแจ้งคนขับที่ใช้เส้นทางนี้',
      evidence_ref: null, occurred_at: '2026-09-08T01:50:00Z' },
    { id: 5105, event_type: 'COMPLETED',    actor_role: 'transport',
      note: 'ติดป้ายจุดรับใหม่หน้าศาลาประชาคมเรียบร้อย และแจ้งคนขับที่ใช้เส้นทางนี้ครบทุกคันแล้ว',
      evidence_ref: null, occurred_at: '2026-09-08T06:20:00Z' },
    { id: 5106, event_type: 'FEEDBACK_SENT', actor_role: 'province',
      note: 'แจ้งโรงเรียนผู้เสนอว่าย้ายจุดรับแล้วตั้งแต่รอบเย็นวันนี้ พร้อมส่งภาพป้ายจุดรับใหม่ให้ตรวจสอบ',
      evidence_ref: 'บันทึกที่ ลป 0002/2569', occurred_at: '2026-09-08T08:05:00Z' },
  ],
});

/** เรื่องที่ยังเปิดอยู่ ใช้ถ่ายภาพ "ช่องบันทึกเหตุการณ์ใหม่" ซึ่งเรื่องที่ปิดแล้วไม่มี */
const P_DETAIL_OPEN = pCase({
  ...P_CASE_SAFETY_SCHOOL,
  body: 'รถที่มารับต้องจอดคร่อมช่องจราจรเพราะไม่มีช่องจอด เด็กจึงต้องเดินอ้อมท้ายรถออกไปบนถนน '
      + 'ขอให้พิจารณาตีเส้นช่องจอดชั่วคราวหน้าโรงเรียนในช่วงเวลารับ-ส่ง',
  initiated_by: 4,
  events: [
    { id: 5201, event_type: 'SUBMITTED',    actor_role: 'school',
      note: 'รถต้องจอดคร่อมช่องจราจร เด็กต้องเดินอ้อมท้ายรถออกไปบนถนน ขอให้พิจารณาตีเส้นช่องจอดชั่วคราว',
      evidence_ref: null, occurred_at: '2026-09-07T01:15:00Z' },
    { id: 5202, event_type: 'ACKNOWLEDGED', actor_role: 'province',
      note: 'รับเรื่องแล้ว จะประสานเทศบาลเรื่องการตีเส้นช่องจอดในสัปดาห์นี้',
      evidence_ref: null, occurred_at: '2026-09-07T04:05:00Z' },
  ],
});

const P_DETAIL_TRANSPORT = pCase({
  ...P_CASE_DATA_TRANSPORT,
  body: 'ทะเบียนรถบางคันในระบบสะกดต่างจากที่จดทะเบียนจริง ทำให้ค้นหาไม่เจอตอนตรวจสภาพ '
      + 'ขอให้กำหนดผู้รับผิดชอบแก้ให้ตรงกันทั้งชุด',
  initiated_by: 6,
  events: [
    { id: 5301, event_type: 'SUBMITTED',    actor_role: 'transport',
      note: 'ทะเบียนรถบางคันสะกดไม่ตรงกับที่จดทะเบียนจริง ทำให้ค้นหาไม่เจอตอนตรวจสภาพ',
      evidence_ref: null, occurred_at: '2026-09-07T06:20:00Z' },
    { id: 5302, event_type: 'ACKNOWLEDGED', actor_role: 'province',
      note: 'รับเรื่องแล้ว ขอให้ขนส่งรวบรวมรายการทะเบียนที่ไม่ตรงส่งมาก่อน',
      evidence_ref: null, occurred_at: '2026-09-07T08:10:00Z' },
    { id: 5303, event_type: 'DECIDED',      actor_role: 'province',
      note: 'เห็นชอบให้แก้ทะเบียนให้ตรงกับเอกสารจดทะเบียน โดยยึดเอกสารเป็นหลักเสมอ และบันทึกการแก้ไว้ในประวัติการแก้ไขทุกครั้ง',
      evidence_ref: 'บันทึกที่ ลป 0003/2569', occurred_at: '2026-09-08T01:35:00Z' },
    { id: 5304, event_type: 'ASSIGNED',     actor_role: 'province',
      note: 'มอบหมายเจ้าหน้าที่ขนส่งจังหวัดตรวจสอบและแก้ทะเบียนให้ครบภายในภาคเรียนนี้',
      evidence_ref: null, occurred_at: '2026-09-08T02:15:00Z' },
  ],
});

const P_DETAIL_DRIVER = pCase({
  ...P_CASE_DRIVER_SAFETY,
  body: 'ปากซอยที่รับเด็กไม่มีทางเท้า เด็กต้องยืนรอบนไหล่ทางที่รถมอเตอร์ไซค์ใช้วิ่ง '
      + 'ขอให้ย้ายจุดรับเข้าไปในซอยประมาณ 20 เมตร ซึ่งมีลานหน้าวัดให้ยืนรอได้',
  initiated_by: 1,
  events: [
    { id: 5401, event_type: 'SUBMITTED',    actor_role: 'driver',
      note: 'ปากซอยไม่มีทางเท้า เด็กต้องยืนรอบนไหล่ทางที่รถมอเตอร์ไซค์ใช้วิ่ง ขอให้ย้ายจุดรับเข้าไปในซอย',
      evidence_ref: null, occurred_at: '2026-09-07T00:30:00Z' },
    { id: 5402, event_type: 'ACKNOWLEDGED', actor_role: 'school',
      note: 'โรงเรียนรับเรื่องแล้ว จะสำรวจลานหน้าวัดว่าใช้เป็นจุดรับได้หรือไม่',
      evidence_ref: null, occurred_at: '2026-09-07T04:40:00Z' },
  ],
});

const pSummary = (o) => ({
  by_status: { SUBMITTED: 0, ACKNOWLEDGED: 0, IN_CONSULTATION: 0, DECIDED: 0,
    ASSIGNED: 0, COMPLETED: 0, CLOSED: 0, WITHDRAWN: 0 },
  by_type: { POLICY_PROPOSAL: 0, SERVICE_ISSUE: 0, SAFETY_CONCERN: 0,
    DATA_QUALITY: 0, RESOURCE_REQUEST: 0, OTHER: 0 },
  by_initiator_role: { driver: 0, school: 0, affiliation: 0, province: 0,
    transport: 0, admin: 0, parent: 0 },
  // due_at ว่างทุกแถวบน production เพราะไม่มีหน้าจอไหนกรอกกำหนดเสร็จได้
  // หน้าสรุปจึงไม่แสดงตัวเลขนี้และบอกตรง ๆ ว่ายังวัดไม่ได้ — fixture ต้องเป็น 0
  overdue: 0,
  note: P_NOTE,
  ...o,
});

// ตัวเลขทุกชุดผูกกับรายการของบทบาทนั้นจริง ๆ ไม่ได้สุ่มมา:
//   - ผลรวมของ by_status = total และของ by_type = total และของ by_initiator_role = total
//   - จำนวนสถานะที่ "ยังไม่จบ" (ทุกสถานะยกเว้น CLOSED/WITHDRAWN) = จำนวนแถวในรายการ
//     เพราะหน้ารายการเปิดที่ตัวกรอง "ที่ยังไม่จบ" ภาพสองใบจึงบวกกันได้ลงตัว
//   - closed_feedback_loop = จำนวน CLOSED เป๊ะ ๆ เพราะสถานะ CLOSED มาจาก
//     เหตุการณ์ FEEDBACK_SENT ทางเดียว (EVENT_RESULT_STATUS ใน service)
const P_SUMMARY_ALL = pSummary({
  total: 24,
  by_status: { SUBMITTED: 3, ACKNOWLEDGED: 1, IN_CONSULTATION: 1, DECIDED: 1,
    ASSIGNED: 1, COMPLETED: 1, CLOSED: 14, WITHDRAWN: 2 },
  by_type: { POLICY_PROPOSAL: 4, SERVICE_ISSUE: 7, SAFETY_CONCERN: 6,
    DATA_QUALITY: 3, RESOURCE_REQUEST: 3, OTHER: 1 },
  by_initiator_role: { driver: 5, school: 9, affiliation: 4, province: 3,
    transport: 2, admin: 1, parent: 0 },
  closed_feedback_loop: 14, closed_feedback_loop_pct: 58.33,
  decided_with_rationale: 12,
});
const P_SUMMARY_AFFILIATION = pSummary({
  total: 9,
  by_status: { SUBMITTED: 2, ACKNOWLEDGED: 2, IN_CONSULTATION: 1, DECIDED: 0,
    ASSIGNED: 0, COMPLETED: 0, CLOSED: 4, WITHDRAWN: 0 },
  by_type: { POLICY_PROPOSAL: 2, SERVICE_ISSUE: 3, SAFETY_CONCERN: 3,
    DATA_QUALITY: 0, RESOURCE_REQUEST: 1, OTHER: 0 },
  by_initiator_role: { driver: 2, school: 4, affiliation: 3, province: 0,
    transport: 0, admin: 0, parent: 0 },
  closed_feedback_loop: 4, closed_feedback_loop_pct: 44.44,
  decided_with_rationale: 4,
});
const P_SUMMARY_SCHOOL = pSummary({
  total: 6,
  by_status: { SUBMITTED: 1, ACKNOWLEDGED: 2, IN_CONSULTATION: 0, DECIDED: 0,
    ASSIGNED: 0, COMPLETED: 0, CLOSED: 3, WITHDRAWN: 0 },
  by_type: { POLICY_PROPOSAL: 1, SERVICE_ISSUE: 2, SAFETY_CONCERN: 3,
    DATA_QUALITY: 0, RESOURCE_REQUEST: 0, OTHER: 0 },
  by_initiator_role: { driver: 2, school: 4, affiliation: 0, province: 0,
    transport: 0, admin: 0, parent: 0 },
  closed_feedback_loop: 3, closed_feedback_loop_pct: 50,
  decided_with_rationale: 3,
});
const P_SUMMARY_TRANSPORT = pSummary({
  total: 5,
  by_status: { SUBMITTED: 1, ACKNOWLEDGED: 0, IN_CONSULTATION: 0, DECIDED: 0,
    ASSIGNED: 1, COMPLETED: 0, CLOSED: 3, WITHDRAWN: 0 },
  by_type: { POLICY_PROPOSAL: 1, SERVICE_ISSUE: 0, SAFETY_CONCERN: 2,
    DATA_QUALITY: 2, RESOURCE_REQUEST: 0, OTHER: 0 },
  by_initiator_role: { driver: 1, school: 2, affiliation: 0, province: 0,
    transport: 2, admin: 0, parent: 0 },
  closed_feedback_loop: 3, closed_feedback_loop_pct: 60,
  decided_with_rationale: 3,
});
const P_SUMMARY_DRIVER = pSummary({
  total: 2,
  by_status: { SUBMITTED: 0, ACKNOWLEDGED: 1, IN_CONSULTATION: 0, DECIDED: 1,
    ASSIGNED: 0, COMPLETED: 0, CLOSED: 0, WITHDRAWN: 0 },
  by_type: { POLICY_PROPOSAL: 0, SERVICE_ISSUE: 1, SAFETY_CONCERN: 1,
    DATA_QUALITY: 0, RESOURCE_REQUEST: 0, OTHER: 0 },
  by_initiator_role: { driver: 2, school: 0, affiliation: 0, province: 0,
    transport: 0, admin: 0, parent: 0 },
  closed_feedback_loop: 0, closed_feedback_loop_pct: 0,
  decided_with_rationale: 1,
});

/**
 * fixture ของ participation แยกตามบทบาท — คีย์คือ role ของ token
 *
 * ต้องแยกตามบทบาทจริง ๆ ไม่ใช่ชุดเดียวใช้ทุกคน เพราะ scopeClause() ใน
 * participation.routes.js ตัดสิทธิ์ที่ SQL: คนขับเห็นเฉพาะ c.initiated_by = ตน
 * ขนส่งเห็นเฉพาะ scope_type='TRANSPORT' โรงเรียนเห็นเฉพาะโรงเรียนตน สังกัดเห็น
 * ของตน+โรงเรียนในสังกัด ส่วนจังหวัดกับ admin เห็นทั้งจังหวัด
 * `total` ของรายการคือจำนวนเรื่อง "ที่ยังไม่จบ" ตามตัวกรองตั้งต้นของหน้า
 */
const PARTICIPATION = {
  province: {
    // เรียงใหม่ไปเก่าเหมือน ORDER BY c.created_at DESC ของ route จริง
    rows: [P_CASE_RESOURCE_AFF, P_CASE_SERVICE_SCH0001, P_CASE_RESOURCE_PROV,
      P_CASE_SAFETY_TRANSPORT, P_CASE_DATA_TRANSPORT, P_CASE_SERVICE_SCHOOL,
      P_CASE_POLICY_AFF, P_CASE_SAFETY_SCHOOL],
    details: { 9001: P_CASE_CLOSED_LOOP, 9101: P_DETAIL_OPEN, 9104: P_DETAIL_TRANSPORT },
    summary: P_SUMMARY_ALL,
  },
  admin: {
    // เรียงใหม่ไปเก่าเหมือน ORDER BY c.created_at DESC ของ route จริง
    rows: [P_CASE_RESOURCE_AFF, P_CASE_SERVICE_SCH0001, P_CASE_RESOURCE_PROV,
      P_CASE_SAFETY_TRANSPORT, P_CASE_DATA_TRANSPORT, P_CASE_SERVICE_SCHOOL,
      P_CASE_POLICY_AFF, P_CASE_SAFETY_SCHOOL],
    details: { 9001: P_CASE_CLOSED_LOOP, 9101: P_DETAIL_OPEN, 9104: P_DETAIL_TRANSPORT },
    summary: P_SUMMARY_ALL,
  },
  affiliation: {
    rows: [P_CASE_RESOURCE_AFF, P_CASE_SERVICE_SCH0001, P_CASE_POLICY_AFF,
      P_CASE_SAFETY_SCHOOL, P_CASE_DRIVER_SAFETY],
    details: { 9001: P_CASE_CLOSED_LOOP, 9101: P_DETAIL_OPEN, 9111: P_DETAIL_DRIVER },
    summary: P_SUMMARY_AFFILIATION,
  },
  school: {
    // เรื่องที่คนขับยื่นในขอบเขตโรงเรียนนี้ก็อยู่ในรายการของโรงเรียนด้วย —
    // scopeClause ของโรงเรียนตัดที่ scope_id ไม่ได้ตัดที่ว่าใครเป็นผู้ยื่น
    rows: [P_CASE_SERVICE_SCH0001, P_CASE_SAFETY_SCHOOL, P_CASE_DRIVER_SAFETY],
    details: { 9001: P_CASE_CLOSED_LOOP, 9101: P_DETAIL_OPEN, 9111: P_DETAIL_DRIVER },
    summary: P_SUMMARY_SCHOOL,
  },
  transport: {
    rows: [P_CASE_SAFETY_TRANSPORT, P_CASE_DATA_TRANSPORT],
    details: { 9104: P_DETAIL_TRANSPORT },
    summary: P_SUMMARY_TRANSPORT,
  },
  driver: {
    // เห็นเฉพาะสองเรื่องที่ตัวเองยื่น ไม่มีเรื่องของโรงเรียนหรือของคนขับคนอื่น
    rows: [P_CASE_DRIVER_ROUTE, P_CASE_DRIVER_SAFETY],
    details: { 9111: P_DETAIL_DRIVER },
    summary: P_SUMMARY_DRIVER,
  },
};

/** ตอบ /api/participation/** ตามบทบาทของ token — คืน null ถ้าไม่ใช่เส้นทางนี้ */
function participationMock(pathname, user) {
  const set = PARTICIPATION[user?.role];
  if (!set) return null;
  if (pathname === '/api/participation/cases') {
    return { data: set.rows, meta: { page: 1, per_page: 20, total: set.rows.length } };
  }
  if (pathname === '/api/participation/summary') return { data: set.summary };
  const m = pathname.match(/^\/api\/participation\/cases\/(\d+)$/);
  if (m) {
    const row = set.details[m[1]];
    // ไม่มีในขอบเขต = 404 เหมือนของจริง ไม่ใช่ 200 ที่ data ว่าง
    // (routes: 'ไม่พบเรื่องที่ต้องการ') ถ้าตอบ 200 ว่าง หน้าจะพังแบบเงียบ ๆ
    return row ? { data: row } : { __status: 404, message: 'ไม่พบเรื่องที่ต้องการ' };
  }
  return null;
}

// The last 7 weekdays ending today (Bangkok), so the dashboards' day chart has
// a "วันนี้" column whatever day the screenshots are taken. Values are sample
// percentages; today's evening is mid-round.
const RECENT_DAYS = (() => {
  const out = [];
  let t = Date.now();
  while (out.length < 7) {
    const key = new Date(t).toLocaleDateString('en-CA', { timeZone: 'Asia/Bangkok' });
    const wd = new Date(`${key}T12:00:00Z`).getUTCDay();
    if (wd !== 0 && wd !== 6) out.unshift(key);
    t -= 86400000;
  }
  const M = [97, 96, 98, 95, 97, 96, 95];
  const E = [94, 95, 96, 93, 95, 94, 75];
  return out.map((date, i) => ({ date, morning_pct: M[i], evening_pct: E[i],
    morning_done: Math.round(M[i] * 1.27), evening_done: Math.round(E[i] * 1.27),
    morning_expected: 127, evening_expected: 127, morning_total: 127, evening_total: 127 }));
})();

// Teacher check page (term 2): two buses of a ป.1 teacher's pupils in every
// state the page draws — done by the teacher (undoable), done by the driver,
// boarded-but-not-arrived, on leave, and still to record.
const TEACHER_CHECK = {
  session: 'morning', target_status: 'CHECKED_OUT',
  vehicles: [
    { vehicle_id: 'V-1', plate_no: 'กข-1111 ลำปาง', students: [
      { id: 101, name: 'เด็กชายกิตติ ใจดี', grade: 'ป.1', classroom: '1', on_leave: false, no_vehicle: false,
        status: 'CHECKED_OUT', done: true, checked_at: '2026-10-12T00:42:00Z', checked_by_role: 'school',
        checked_by_name: 'ครูประจำชั้น ป.1', can_undo: true, log_id: 9001 },
      { id: 102, name: 'เด็กหญิงชลธิชา มีสุข', grade: 'ป.1', classroom: '1', on_leave: false, no_vehicle: false,
        status: 'CHECKED_OUT', done: true, checked_at: '2026-10-12T00:40:00Z', checked_by_role: 'driver',
        checked_by_name: null, can_undo: false, log_id: 9002 },
      { id: 103, name: 'เด็กชายธนา รักเรียน', grade: 'ป.1', classroom: '2', on_leave: false, no_vehicle: false,
        status: 'CHECKED_IN', done: false, checked_at: '2026-10-12T00:10:00Z', checked_by_role: 'driver',
        checked_by_name: null, can_undo: false, log_id: 9003 },
      { id: 104, name: 'เด็กหญิงนภา ศรีสวัสดิ์', grade: 'ป.1', classroom: '2', on_leave: true, no_vehicle: false,
        status: null, done: false, checked_at: null, checked_by_role: null, checked_by_name: null, can_undo: false, log_id: null },
    ] },
    { vehicle_id: 'V-2', plate_no: 'นข-2210 ลำปาง', students: [
      { id: 105, name: 'เด็กชายภูมิ แสงทอง', grade: 'ป. 1', classroom: '1', on_leave: false, no_vehicle: false,
        status: null, done: false, checked_at: null, checked_by_role: null, checked_by_name: null, can_undo: false, log_id: null },
      { id: 106, name: 'เด็กหญิงมณี ทองคำ', grade: 'ป.1', classroom: '3', on_leave: false, no_vehicle: false,
        status: null, done: false, checked_at: null, checked_by_role: null, checked_by_name: null, can_undo: false, log_id: null },
      { id: 107, name: 'นักเรียน ทดสอบชั้นสอง', grade: 'ป.2', classroom: '1', on_leave: false, no_vehicle: false,
        status: null, done: false, checked_at: null, checked_by_role: null, checked_by_name: null, can_undo: false, log_id: null },
    ] },
  ],
};

// Shape of pendingQueue.service getSummary(detail=1). No student names.
function PENDING_SUMMARY(role) {
  const item = (id, title, days) => ({ queue: 'x', item_id: String(id), title, school_id: 'S1',
    school_name: 'โรงเรียนตัวอย่าง ก', affiliation_id: '1', age_days: days, overdue: days >= 3, escalated: days >= 7 });
  const queues = {
    school: [
      { key: 'roster_requests', label: 'คำขอปรับรายชื่อนักเรียนบนรถ (จากคนขับ)', count: 2, overdue: 1, oldest_days: 4,
        link: '/school/approvals', items: [item(11, 'ขอเพิ่มนักเรียน · รถ กข-1111 ลำปาง', 4), item(12, 'ขอนำนักเรียนออก · รถ กข-1111 ลำปาง', 1)] },
      { key: 'transfer_incoming', label: 'คำขอรับนักเรียนย้ายเข้า (ต่างสังกัด)', count: 0, overdue: 0, oldest_days: null,
        link: '/school/transfer-requests', items: [] },
    ],
    affiliation: [
      { key: 'transfer_internal', label: 'คำขอโอนย้ายนักเรียนในสังกัด', count: 1, overdue: 0, oldest_days: 1,
        link: '/affiliation/transfer-requests', items: [item(21, 'โอนย้าย ก → ข', 1)] },
      { key: 'vehicle_requests', label: 'คำขอเกี่ยวกับรถ', count: 0, overdue: 0, oldest_days: null,
        link: '/affiliation/vehicle-requests', items: [] },
    ],
    province: [],
    transport: [
      { key: 'inspection_waiting', label: 'รถรอตรวจสภาพ', count: 1, overdue: 1, oldest_days: 5,
        link: '/transport/verification', items: [item(41, 'ตรวจสภาพรถ กข-1111 ลำปาง (VIA-1)', 5)] },
    ],
    admin: [],
  }[role] || [];
  const escalatedItems = ['affiliation', 'province'].includes(role)
    ? [{ ...item(13, 'ขอเพิ่มนักเรียน · รถ กข-2222 ลำปาง', 9), queue: 'roster_requests', queue_label: 'คำขอปรับรายชื่อนักเรียนบนรถ (จากคนขับ)' },
      // Province decides these on the affiliation's behalf (อนุมัติ/ไม่อนุมัติ buttons).
      ...(role === 'province'
        ? [{ ...item(31, 'โอนย้าย โรงเรียนตัวอย่าง ก → โรงเรียนตัวอย่าง ข', 8), queue: 'transfer_internal', queue_label: 'คำขอโอนย้ายนักเรียนในสังกัด' }]
        : [])]
    : [];
  const own = queues.reduce((n, q) => n + q.count, 0);
  return {
    role, overdue_days: 3, escalate_days: 7,
    total: own + escalatedItems.length,
    overdue_total: queues.reduce((n, q) => n + q.overdue, 0),
    queues,
    escalated: { count: escalatedItems.length, items: escalatedItems },
    alerts: [],
  };
}

const COMMON = {
  '/api/driver/roster':         { data: DRIVER_ROSTER },
  // FEATURE_MULTI_TRIP is on in production-feature-flags.json (2026-11-12),
  // so the driver dashboard mounts TripPanel and asks for the trip state.
  '/api/driver/trips':          { data: {
    current_trip: 1, trips: [], boarded: 2, on_board: 2, boarded_this_trip: 2, can_start_next: false,
    reasons: [
      { code: 'SEATS', label: 'ที่นั่งไม่พอ' },
      { code: 'MULTI_SCHOOL', label: 'รับหลายโรงเรียน' },
      { code: 'LONG_ROUTE', label: 'เส้นทางไกล / หลายจุดรับ' },
      { code: 'OTHER', label: 'อื่น ๆ' },
    ],
  } },
  '/api/school/vehicle-trips':      { data: { rows: [] } },
  // School transport certification (FEATURE_SCHOOL_CERTIFICATION, off in
  // production-feature-flags.json) — mocked so a capture with the flag on
  // renders the panels instead of erroring.
  '/api/certification/school/window':       { data: { term_id: '2569-2', term_end_date: '2027-04-01', window: null, window_state: 'NOT_SET' } },
  '/api/certification/school/certificates': { data: [] },
  '/api/certification/school/appointments': { data: [] },
  '/api/certification/transport/appointments': { data: [] },
  '/api/certification/driver/overview':     { data: { vehicle_id: 'V1', caretaker: { name: null, phone: null }, certificates: [] } },
  '/api/affiliation/vehicle-trips': { data: { rows: [] } },
  '/api/province/vehicle-trips':    { data: { rows: [] } },
  '/api/driver/pretrip-status': { data: { done: false } },
  '/api/driver/status-today':   { data: { current_session: 'evening', summary: { total: 5, boarded: 2, remaining: 3 },
    recent: [
      { id: 501, student_name: 'เด็กชายตัวอย่าง หนึ่ง', session: 'evening', status: 'CHECKED_IN', checked_at: '2026-08-27T15:40:00+07:00', can_void: true },
      { id: 500, student_name: 'เด็กหญิงตัวอย่าง สอง', session: 'evening', status: 'CANCELLED', checked_at: '2026-08-27T15:35:00+07:00', can_void: false },
    ] } },
  '/api/driver/vehicle-location': { data: { latitude: 18.2888, longitude: 99.4908, recorded_at: '2026-08-27T09:12:00+07:00', is_sending: false } },
  '/api/driver/profile':        { data: { id: 1, name: 'คนขับ ตัวอย่าง', phone: '0800000000', plate_no: 'กข-1111 ลำปาง', vehicle_type: 'รถตู้', line_linked: false } },
  '/api/driver/schools':        { data: SCHOOL_ROWS },
  '/api/driver/roster-requests': { data: [
    { id: 5, school_name: 'โรงเรียนตัวอย่าง ก', status: 'PENDING', student_count: 2, created_at: '2026-08-26T10:00:00+07:00' },
    { id: 4, school_name: 'โรงเรียนตัวอย่าง ข', status: 'APPROVED', student_count: 1, created_at: '2026-08-20T10:00:00+07:00' },
  ] },

  '/api/school/dashboard':      { data: SCHOOL_DASH },
  '/api/school/status-today':   { data: STATUS_TODAY },
  '/api/school/leaves':         { data: LEAVES },
  '/api/school/emergencies':    EMERGENCIES_PAGED,
  '/api/admin/emergencies':     EMERGENCIES_PAGED,
  // Driver's own open emergencies ("แก้ไขแล้ว" button on /driver/emergency).
  '/api/driver/emergencies/open': { data: [
    { id: 4, vehicle_id: 'V-1', plate_no: 'กข-1111 ลำปาง', detail: 'รถเสียระหว่างทาง (ตัวอย่าง)', note: null, result: null, reported_at: '2026-08-27T07:20:00+07:00' },
  ] },
  '/api/school/live-vehicles':  { data: LIVE_VEHICLES },
  '/api/school/audit-logs':     AUDIT_ROWS_GENERIC,
  '/api/school/teacher-accounts': { data: [
    { id: 21, username: 'teacher-p4', display_name: 'ครูตัวอย่าง ป.4', grade_scope: 'ป.4', is_active: true, must_change_password: true },
    { id: 22, username: 'teacher-p5', display_name: 'ครูตัวอย่าง ป.5', grade_scope: 'ป.5', is_active: true, must_change_password: false },
  ] },
  '/api/school/teacher-accounts/deleted': { data: [
    { id: 23, username: 'teacher-p6', display_name: 'ครูตัวอย่าง ป.6', grade_scope: 'ป.6', deleted_at: '2026-08-20T09:00:00+07:00' },
  ] },
  '/api/school/roster-requests': { data: [
    { id: 9, driver_name: 'คนขับ ตัวอย่าง ก', plate_no: 'กข-1111 ลำปาง', student_count: 2, status: 'PENDING', created_at: '2026-08-26T10:00:00+07:00' },
  ] },
  '/api/school/registrations':  { data: [
    { id: 7, plate_no: 'กข-4444 ลำปาง', owner_name: 'เจ้าของ ตัวอย่าง', driver_name: 'คนขับ ตัวอย่าง ง', status: 'PENDING', submitted_at: '2026-08-25T09:00:00+07:00' },
  ] },
  '/api/verification/school/applications': { data: [
    { id: 12, plate_no: 'กข-2222 ลำปาง', status: 'NEEDS_FIX', submitted_at: '2026-08-24T09:00:00+07:00', reasons: ['ประกันภัยหมดอายุ'] },
  ] },

  '/api/affiliation/dashboard':     { data: AFFILIATION_DASH },
  '/api/affiliation/status-today':  { data: STATUS_TODAY },
  '/api/affiliation/emergencies':   EMERGENCIES_PAGED,
  '/api/affiliation/live-vehicles': { data: LIVE_VEHICLES },
  '/api/affiliation/pickup-map':    { data: PICKUP_POINTS },
  '/api/affiliation/audit-logs':    AUDIT_ROWS_GENERIC,
  '/api/affiliation/vehicles-at-risk': { data: [
      // field ต้องตรงกับที่ VehicleAtRiskRow ใช้ — key={v.id} ถ้าไม่มี id
    // React จะเตือน duplicate key และ gate จะจับได้
    { id: 2, plate_no: 'กข-2222 ลำปาง', driver_name: 'คนขับ ตัวอย่าง ข', student_count: 4,
      school_names: 'โรงเรียนตัวอย่าง ก', risk_reasons: ['ประกันภัยใกล้หมดอายุ'] },
    { id: 3, plate_no: 'กข-3333 ลำปาง', driver_name: '-', student_count: 0,
      school_names: 'โรงเรียนตัวอย่าง ค', risk_reasons: ['ยังไม่มีคนขับ', 'ยังไม่ผ่านการตรวจ'] },
  ] },

  '/api/province/status-today':  { data: STATUS_TODAY },
  '/api/province/emergencies':   EMERGENCIES_PAGED,
  '/api/province/live-vehicles': { data: LIVE_VEHICLES },
  '/api/province/pickup-map':    { data: PICKUP_POINTS },
  '/api/province/audit-logs':    AUDIT_ROWS_GENERIC,
  '/api/province/vehicles-at-risk': { data: [
      // field ต้องตรงกับที่ VehicleAtRiskRow ใช้ — key={v.id} ถ้าไม่มี id
    // React จะเตือน duplicate key และ gate จะจับได้
    { id: 2, plate_no: 'กข-2222 ลำปาง', driver_name: 'คนขับ ตัวอย่าง ข', student_count: 4,
      school_names: 'โรงเรียนตัวอย่าง ก', risk_reasons: ['ประกันภัยใกล้หมดอายุ'] },
    { id: 3, plate_no: 'กข-3333 ลำปาง', driver_name: '-', student_count: 0,
      school_names: 'โรงเรียนตัวอย่าง ค', risk_reasons: ['ยังไม่มีคนขับ', 'ยังไม่ผ่านการตรวจ'] },
  ] },

  '/api/transport/dashboard':  { data: TRANSPORT_DASH },
  '/api/transport/pickup-map': { data: PICKUP_POINTS },

  // GET /api/<role>/pending-summary — backend/src/services/pendingQueue.service.js
  // (TopNavbar bell + PendingQueueCard on each approver dashboard).
  '/api/school/pending-summary': { data: { ...PENDING_SUMMARY('school'), recovery_alerts: [
    { id: 9201, created_at: '2026-11-13T02:00:00Z', kind: 'LINE_RECOVERY_LINKED', subject_role: 'school', subject_name: 'ครูตัวอย่าง', grade_scope: 'ป.1', plate_no: null },
  ] } },
  '/api/affiliation/pending-summary': { data: PENDING_SUMMARY('affiliation') },
  '/api/province/pending-summary': { data: PENDING_SUMMARY('province') },
  '/api/transport/pending-summary': { data: PENDING_SUMMARY('transport') },
  '/api/admin/pending-summary': { data: { ...PENDING_SUMMARY('admin'), ops_alerts: [] } },
  '/api/verification/oversight/applications/stuck': { data: { stuck_days: 3, rows: [
    { id: 9101, request_no: 'VIA-20261101-ABC123', status: 'READY_TO_PRINT', current_term: '2569-2',
      updated_at: '2026-11-01T02:00:00Z', idle_days: 12, plate_no: 'กข-1111 ลำปาง',
      issuing_school_name: 'โรงเรียนตัวอย่าง ก', open_attempts: 0 },
  ] } },
  // Same shape as admin.routes.js GET /pending-requests-count.
  '/api/admin/pending-requests-count': { data: { total: 4, student_transfer: 2, vehicle: 1, roster: 1 } },
  '/api/admin/system-health': { data: {
    db: { status: 'ok', latency_ms: 4 }, api: { status: 'ok', uptime_h: 8 },
    backup: { status: 'ok', last_run: '2026-08-27T02:30:00+07:00', size_mb: 2.5 },
    counters: { users: 1284, students: 4696, vehicles: 481, checkins_today: 1180 },
  } },
  // Shape must match backend/src/services/deploymentReadiness.service.js
  // (sections / status_buckets / gaps / hard_gate_count / warning_count).
  // The old {overall, checks} fixture predated that service, so the page
  // crashed on data.status_buckets.map and every readiness shot was the
  // ErrorBoundary screen.
  '/api/readiness': { data: {
    policy_mode: 'advisory',
    generated_at: '2026-09-06T01:30:00.000Z',
    scope: 'province',
    sections: {
      vehicles:    { total: 481, ready: 402, missing: 79, pct: 84,
                     with_capacity: 455, with_passed_inspection: 402, with_valid_documents: 430,
                     by_status: { ELIGIBLE: 402, EXPIRING: 34, UNVERIFIED: 31, INELIGIBLE: 9, SUSPENDED: 5 } },
      drivers:     { total: 476, ready: 431, missing: 45, pct: 91,
                     linked: 452, unlinked: 24, with_verified_qualification: 431 },
      assignments: { total: 468, ready: 441, missing: 27, pct: 94,
                     with_authorized_driver: 441, with_backup_driver: 96, without_backup_driver: 372 },
    },
    status_buckets: [
      { key: 'ready',      label_th: 'พร้อมใช้งาน',   count: 402 },
      { key: 'needs_data', label_th: 'ต้องเติมข้อมูล', count: 31 },
      { key: 'at_risk',    label_th: 'มีข้อมูลเสี่ยง',  count: 43 },
      { key: 'suspended',  label_th: 'ถูกระงับ',      count: 5 },
    ],
    gaps: [
      { key: 'vehicle_capacity_missing', label_th: 'รถยังไม่มีความจุรับรอง', owner_role: 'school',
        count: 26, next_action_th: 'โรงเรียนกรอกความจุรับรองของรถ', hard_gate: true },
      { key: 'vehicle_inspection_missing', label_th: 'รถยังไม่ผ่านการตรวจสภาพ', owner_role: 'transport',
        count: 79, next_action_th: 'ขนส่งบันทึกผลตรวจสภาพรถ', hard_gate: true },
      { key: 'driver_qualification_missing', label_th: 'คนขับยังไม่มีใบอนุญาตรับรอง', owner_role: 'transport',
        count: 45, next_action_th: 'ขนส่งตรวจและรับรองใบอนุญาตคนขับ', hard_gate: true },
      { key: 'assignment_backup_driver_missing', label_th: 'รถยังไม่มีคนขับสำรอง', owner_role: 'school',
        count: 372, next_action_th: 'โรงเรียนกำหนดคนขับสำรองของรถ', hard_gate: false },
    ],
    hard_gate_count: 150,
    warning_count: 372,
  } },
  '/api/reports/monthly': { data: { month: '2026-08', rows: STATUS_TODAY.rows, daily_trend: RECENT_DAYS } },
  '/api/province/trend':  { data: RECENT_DAYS },
  '/api/school/teacher-check': { data: TEACHER_CHECK },
  '/api/auth/recovery/config': { data: {
    admin_password_recovery: true,
    requires_recovery_code: true,
    policy: { roles: { admin: { enabled: true } } },
  } },
  '/api/auth/recovery/self/status': { data: {
    line_linked: true,
    verified_at: '2026-08-26T01:10:00Z',
    requires_recovery_code: true,
    recovery_codes_remaining: 6,
  } },
  '/api/reports/summary': { data: { term: '1/2569', rows: STATUS_TODAY.rows, totals: { students: 4696, checkins: 128400 } } },
  // analytics ping — ไม่มีผลต่อภาพ แต่ถ้าไม่ตอบจะขึ้นในรายงาน fixture ที่ขาด
  '/api/visits/track': { data: { ok: true } },
  '/api/verification/transport/queue':     { data: VERIFY_QUEUE },
  '/api/verification/transport/checklist': { data: [CHECKLIST_TEMPLATE] },
  '/api/verification/transport/drivers':   { data: VERIFY_DRIVERS },
  '/api/admin/snapshots': { data: [
    { id: 9, snapshot_date: '2026-08-25', is_baseline: false, run_type: 'manual', baseline_note: null, ...SNAP_METRICS },
    { id: 1, snapshot_date: '2026-01-08', is_baseline: true,  run_type: 'manual', baseline_note: 'Research R2 Pre-measure Baseline', research_phase: 'pre-measure', ...SNAP_METRICS, students_with_vehicle: 940, vehicles_inspected: 121 },
  ] },
  '/api/admin/research-export/preview': { data: {
    snapshots: 9, baselines: 1, audit_logs: 1240, export_logs: 41,
    earliest_snapshot: '2026-01-08', latest_snapshot: '2026-08-25',
  } },
  '/api/admin/evaluation-summary': { data: EVAL_SUMMARY },
  '/api/admin/terms': { data: [
    { id: '2569-1', name: 'ภาคเรียนที่ 1/2569', start_date: '2026-05-16', end_date: '2026-10-10', is_current: true },
    { id: '2568-2', name: 'ภาคเรียนที่ 2/2568', start_date: '2025-11-01', end_date: '2026-03-31', is_current: false },
  ] },
  '/api/admin/driver-integrity': { data: {
    vehicles_no_active_driver: 3, active_drivers_no_vehicle: 1,
    inactive_duplicate_candidates: 2, active_unlinked_drivers: 0,
    active_assignment_to_soft_deleted_vehicle: 0, vehicles_multiple_active_drivers: 1,
    blocked_reactivations_30d: 4,
    vehicles_no_driver_list: [
      { id: 'V-7', plate_no: 'กข-7777 ลำปาง' },
      { id: 'V-8', plate_no: 'กข-8888 ลำปาง' },
    ],
  } },
  '/api/geofences': { data: [
    { id: 'G-1', name: 'โรงเรียนบ้านตัวอย่าง', target_type: 'SCHOOL', radius_meters: 200, trigger_on: 'BOTH', is_active: true, plate_no: null },
    { id: 'G-2', name: 'จุดรับ-ส่ง: ปากซอย A', target_type: 'PICKUP_POINT', radius_meters: 150, trigger_on: 'ENTER', is_active: false, plate_no: 'กข-1111 ลำปาง' },
  ] },
  '/api/geofences/events/list': { data: [
    { id: 1, occurred_at: '2026-08-26T01:12:00Z', geofence_name: 'โรงเรียนบ้านตัวอย่าง', vehicle_id: 'V-1', event_type: 'ENTER', notifications_sent: 12 },
    { id: 2, occurred_at: '2026-08-26T01:40:00Z', geofence_name: 'โรงเรียนบ้านตัวอย่าง', vehicle_id: 'V-1', event_type: 'EXIT',  notifications_sent: 12 },
  ] },
  '/api/route-deviations': { data: [
    { id: 1, deviation_type: 'OFF_ROUTE', vehicle_id: 'V-1', offset_meters: 320, occurred_at: '2026-08-26T01:05:00Z', resolved_at: null, severity: 'WARN' },
    { id: 2, deviation_type: 'LATE',      vehicle_id: 'V-2', delay_minutes: 18,  occurred_at: '2026-08-26T00:50:00Z', resolved_at: '2026-08-26T01:20:00Z', severity: 'CRITICAL' },
    { id: 3, deviation_type: 'STALLED',   vehicle_id: 'V-3', delay_minutes: 9,   occurred_at: '2026-08-25T23:30:00Z', resolved_at: null, severity: 'INFO' },
  ] },
  '/api/admin/pickup-points': { data: PICKUP_POINTS, meta: { total: 3, page: 1, limit: 20 } },
  '/api/admin/pickup-points/map': { data: ADMIN_PICKUP_MAP_POINTS, meta: { total: 6, returned: 6, cap: 5000, truncated: false } },
  '/api/province/vehicles': { data: PICKUP_VEHICLES },
  '/api/parent/children': { data: [
    { student_id: 'S-1', prefix: 'ด.ช.', first_name: 'นักเรียน', last_name: 'ทดสอบหนึ่ง',
      school_name: 'โรงเรียนบ้านตัวอย่าง', grade: 'ป.4', classroom: '1',
      plate_no: 'กข-1111 ลำปาง', driver_name: 'คนขับ ทดสอบหนึ่ง',
      morning_status: 'CHECKED_IN',  morning_time: '2026-08-26T00:42:00Z',
      evening_status: 'PENDING',     evening_time: null },
    { student_id: 'S-2', prefix: 'ด.ญ.', first_name: 'นักเรียน', last_name: 'ทดสอบสอง',
      school_name: 'โรงเรียนบ้านตัวอย่าง', grade: 'ป.4', classroom: '2',
      plate_no: 'กข-2222 ลำปาง', driver_name: 'คนขับ ทดสอบสอง',
      morning_status: 'CHECKED_OUT', morning_time: '2026-08-26T00:51:00Z',
      evening_status: 'ABSENT',      evening_time: null },
  ] },
  // Level 2 so the driver row and its tel: link render — at level 1 they are
  // absent, which is why that link went unmeasured in the first pass.
  '/api/qr/vehicle/QR-TEST-TOKEN': { data: {
    level: 2, plate_no: 'กข-1111 ลำปาง',
    inspection_status: 'ผ่าน', insurance_status: 'มีประกันภัย', driver_status: 'ปกติ',
    driver_name: 'คนขับ ทดสอบหนึ่ง', emergency_contact: '0800000000',
  } },
  '/api/reports/daily': { data: {
    date: '2026-08-26',
    morning_total: 186, morning_done: 174, evening_total: 186, evening_done: 168,
    schools: [
      { school_id: 'SC-1', school_name: 'โรงเรียนบ้านตัวอย่าง', morning_total: 96, morning_done: 92, evening_total: 96, evening_done: 90 },
      { school_id: 'SC-2', school_name: 'โรงเรียนตัวอย่างสอง',  morning_total: 90, morning_done: 82, evening_total: 90, evening_done: 78 },
    ],
    vehicles: [
      { vehicle_id: 'V-1', plate_no: 'กข-1111 ลำปาง', driver_name: 'คนขับ ทดสอบหนึ่ง', morning_total: 9, morning_done: 9, evening_total: 9, evening_done: 8 },
      { vehicle_id: 'V-2', plate_no: 'กข-2222 ลำปาง', driver_name: 'คนขับ ทดสอบสอง',  morning_total: 4, morning_done: 3, evening_total: 4, evening_done: 4 },
    ],
  } },
  '/api/school/students': { data: [
    { id: 'S-1', student_code: '52020001', prefix: 'ด.ช.', first_name: 'นักเรียน', last_name: 'ทดสอบหนึ่ง', grade: 'ป.4', classroom: '1', vehicle_id: 'V-1', plate_no: 'กข-1111 ลำปาง', guardian_name: 'ผู้ปกครอง ทดสอบ', guardian_phone: '0800000001' },
    { id: 'S-2', student_code: '52020002', prefix: 'ด.ญ.', first_name: 'นักเรียน', last_name: 'ทดสอบสอง', grade: 'ป.4', classroom: '2', vehicle_id: null, plate_no: null, guardian_name: null, guardian_phone: null },
  ], meta: { total: 2, page: 1, limit: 20 } },
  '/api/terms/current': { data: { term_id: '2569-1', name: 'ภาคเรียนที่ 1/2569', start_date: '2026-05-16', end_date: '2026-10-10' } },
  '/api/school/students/transfer-requests': { data: [
    { id: 'TR-1', student_id: 'S-1', destination_school_id: '52020082', destination_school_name: 'โรงเรียนตัวอย่างปลายทาง', status: 'PENDING', admin_note: null },
  ] },
  '/api/school/students/import/batches': { data: [
    { batch_id: 'B-2', created_at: '2026-08-25T03:00:00Z', filename: 'students-aug.csv', status: 'APPLIED',         rollback_status: null, total_rows: 42, insert_count: 40, error_count: 2, expires_at: '2026-09-25T03:00:00Z' },
    { batch_id: 'B-1', created_at: '2026-07-02T03:00:00Z', filename: 'students-jul.csv', status: 'APPLIED_PARTIAL', rollback_status: null, total_rows: 30, insert_count: 24, error_count: 6, expires_at: '2026-08-02T03:00:00Z' },
  ] },
  '/api/affiliation/school-accounts': { data: [
    { id: 'A-1', school_name: 'โรงเรียนบ้านตัวอย่าง', username: '520341', is_active: true },
    { id: 'A-2', school_name: 'โรงเรียนตัวอย่างสอง',  username: '520342', is_active: false },
  ] },
  '/api/affiliation/schools': { data: [
    { id: 'SC-1', name: 'โรงเรียนบ้านตัวอย่าง' },
    { id: 'SC-2', name: 'โรงเรียนตัวอย่างสอง' },
  ] },
  '/api/driver/registrations': { data: {
    vehicle_id: 'V-1', eligible: true,
    students: [{ id: 'RS-1', raw_student_name: 'เด็กชาย ทดสอบ ใจดี', school_id: 'SC-1', school_name: 'โรงเรียนบ้านตัวอย่าง', review_status: 'PENDING' }],
    schools: [{ id: 'SC-1', name: 'โรงเรียนบ้านตัวอย่าง', approval_status: 'APPROVED' }],
  } },
  '/api/driver/registrations/documents': { data: { vehicle_documents: [], driver_documents: [] } },
  '/api/transport/inspections': { data: [
    { id: 'I-1', plate_no: 'กข-1111 ลำปาง', result: 'PASSED',    inspection_date: '2026-08-01', expiry_date: '2027-08-01', inspector_name: 'เจ้าหน้าที่ ทดสอบ', notes: null },
    { id: 'I-2', plate_no: 'กข-2222 ลำปาง', result: 'NEEDS_FIX', inspection_date: '2026-07-15', expiry_date: null,         inspector_name: 'เจ้าหน้าที่ ทดสอบ', notes: 'ยางสึก' },
  ], meta: { page: 1, per_page: 20, total: 2 } },
  '/api/transport/vehicles': { data: PICKUP_VEHICLES, meta: { page: 1, per_page: 20, total: 2 } },
  // ข้อมูลรถเมื่อเกิดเหตุ (TransportIncidentRoster.jsx) — ชื่อสมมุติทั้งหมด
  '/api/transport/vehicles/V-1/incident-roster': { data: {
    fetched_at: '2026-08-27T01:05:00Z', date: '2026-08-27', session: 'morning',
    vehicle: { id: 'V-1', plate_no: 'กข-1111 ลำปาง', vehicle_type: 'รถตู้', driver_names: ['นายคนขับ ตัวอย่าง'], certified_capacity: 12 },
    current_roster: [
      { id: 'R-1', name: 'ด.ช.นักเรียน ตัวอย่าง ก', school_name: 'โรงเรียนบ้านตัวอย่าง', pickup_points: ['หน้าวัดตัวอย่าง'] },
      { id: 'R-2', name: 'ด.ญ.นักเรียน ตัวอย่าง ข', school_name: 'โรงเรียนบ้านตัวอย่าง', pickup_points: ['ปากซอยตัวอย่าง 3'] },
      { id: 'R-3', name: 'ด.ช.นักเรียน ตัวอย่าง ค', school_name: 'โรงเรียนตัวอย่างสอง', pickup_points: [] },
    ],
    recorded_events: [
      { id: 'E-2', name: 'ด.ญ.นักเรียน ตัวอย่าง ข', school_name: 'โรงเรียนบ้านตัวอย่าง', status: 'CHECKED_IN', checked_at: '2026-08-27T00:42:00Z', updated_at: '2026-08-27T00:42:00Z', pickup_points: ['ปากซอยตัวอย่าง 3'] },
      { id: 'E-1', name: 'ด.ช.นักเรียน ตัวอย่าง ก', school_name: 'โรงเรียนบ้านตัวอย่าง', status: 'CHECKED_IN', checked_at: '2026-08-27T00:35:00Z', updated_at: '2026-08-27T00:35:00Z', pickup_points: ['หน้าวัดตัวอย่าง'] },
    ],
  } },
  // สรุปโรงเรียนในสังกัด (SchoolList.jsx) — ตัวเลขสมมุติ
  '/api/affiliation/schools/report': { data: {
    affiliation: { id: 'AFF001', name: 'สังกัดตัวอย่าง จังหวัดลำปาง' },
    generated_at: '2026-08-27T02:15:00Z',
    summary: { total_schools: 2, total_students: 186, total_vehicles: 9 },
    schools: [
      { id: 'SC-1', name: 'โรงเรียนบ้านตัวอย่าง', student_count: 124, vehicle_count: 6 },
      { id: 'SC-2', name: 'โรงเรียนตัวอย่างสอง', student_count: 62, vehicle_count: 3 },
    ],
  } },
  '/api/transport/schools': { data: [
    { id: 'SC-1', name: 'โรงเรียนบ้านตัวอย่าง' },
    { id: 'SC-2', name: 'โรงเรียนตัวอย่างสอง' },
  ] },
  '/api/province/schools': { data: [
    { id: 'SC-1', name: 'โรงเรียนบ้านตัวอย่าง' },
    { id: 'SC-2', name: 'โรงเรียนตัวอย่างสอง' },
  ] },
  // Province self-serve (2026-11-13): restorable schools and unit accounts.
  '/api/province/schools/deactivated': { data: [], meta: { total: 0 } },
  '/api/province/affiliations/deactivated': { data: [], meta: { total: 0 } },
  '/api/province/unit-accounts': { data: [
    { id: 901, username: 'aff_demo', role: 'affiliation', display_name: 'สังกัดตัวอย่าง', scope_id: 'AF-1',
      is_active: 1, must_change_password: 0, last_login: null, affiliation_name: 'สังกัดตัวอย่าง' },
    { id: 902, username: 'dlt_demo', role: 'transport', display_name: 'ขนส่งจังหวัดตัวอย่าง', scope_id: null,
      is_active: 1, must_change_password: 1, last_login: null, affiliation_name: null },
  ], meta: { total: 2 } },
  '/api/province/unit-accounts/deleted': { data: [], meta: { total: 0 } },
  '/api/admin/live-vehicles': { data: {
    generated_at: '2026-08-26T01:45:00Z',
    vehicles: [
      { vehicle_id: 'V-1', plate_no: 'กข-1111 ลำปาง', driver_name: 'คนขับ ทดสอบหนึ่ง', student_count: 9, status: 'online',  latitude: 18.2888, longitude: 99.4908, accuracy: 8,  last_seen_at: '2026-08-26T01:44:40Z' },
      { vehicle_id: 'V-2', plate_no: 'กข-2222 ลำปาง', driver_name: 'คนขับ ทดสอบสอง', student_count: 4, status: 'stale',   latitude: 18.2802, longitude: 99.4855, accuracy: 45, last_seen_at: '2026-08-26T01:38:00Z' },
      { vehicle_id: 'V-3', plate_no: 'กข-3333 ลำปาง', driver_name: null,               student_count: 0, status: 'offline', latitude: null,    longitude: null,   accuracy: null, last_seen_at: null },
    ],
  } },
  '/api/driver/pickup-points':   { data: { vehicle: PICKUP_VEHICLES[0], points: PICKUP_POINTS.filter(p => p.vehicle_id === 'V-1') } },
  '/api/driver/pickup-students': { data: PICKUP_STUDENTS },
  '/api/school/pickup-points':   { data: PICKUP_POINTS },
  '/api/school/pickup-students': { data: PICKUP_STUDENTS },
  '/api/school/pickup-vehicles': { data: PICKUP_VEHICLES },
};

function mockFor(url, scenario, user) {
  const set = SCENARIOS[scenario] || SCENARIOS.normal;
  try {
    const u = new URL(url);
    if (u.pathname === '/api/admin/research-context') {
      return { data: researchContextFixture({ from: u.searchParams.get('from') || undefined,
        to: u.searchParams.get('to') || undefined, affiliationId: u.searchParams.get('affiliation_id') }) };
    }
    if (['restore-pupil', 'restore-from-add'].includes(scenario) && u.pathname === '/api/school/students' && u.searchParams.get('only_deleted') === '1') {
      return { data: [{ id: 502, student_code: 'T502', prefix: 'เด็กหญิง', first_name: 'ตัวอย่าง', last_name: 'กู้คืน',
        grade: 'ป.1', classroom: '1', is_deleted: true, vehicle_id: null,
        morning_enabled: true, evening_enabled: true }], meta: { page: 1, per_page: 20, total: 1 } };
    }
    if (['restore-pupil', 'restore-from-add'].includes(scenario) && u.pathname === '/api/school/students/deleted-search') {
      // Teacher search: a former P.2 pupil, school-wide, minimal fields only.
      return { data: [{ id: 502, student_code: 'T502', prefix: 'เด็กหญิง', first_name: 'ตัวอย่าง', last_name: 'กู้คืน',
        grade: 'ป.2', classroom: '1', deleted_at: '2026-03-01T00:00:00.000Z' }], meta: { min_chars: 2, limit: 20 } };
    }
    if (u.pathname === '/api/admin/users' && u.searchParams.get('is_active') === 'false') {
      return set['/api/admin/users?is_active=false'] ?? null;
    }
    // participation ตอบตามบทบาทของ token ไม่ใช่ตาม path อย่างเดียว เพราะ API จริง
    // ตัดขอบเขตด้วย scopeClause() จาก token — ถ้า fixture ตอบชุดเดียวให้ทุกบทบาท
    // ภาพของคนขับจะโชว์เรื่องที่คนขับเห็นไม่ได้จริง
    const part = participationMock(u.pathname, user);
    if (part) return part;
    const exact = set[u.pathname] ?? COMMON[u.pathname];
    if (exact) return exact;
    // A few endpoints carry an id in the path.
    if (/^\/api\/school\/students\/import\/[^/]+$/.test(u.pathname)) return IMPORT_DETAIL;
    // Transport verification — the write flow. Start returns an attempt id so the
    // checklist panel can render; finalize/abort answer so the UI can settle.
    if (/^\/api\/verification\/applications\/\d+$/.test(u.pathname)) {
      const id = Number(u.pathname.split('/').pop());
      const row = VERIFY_QUEUE.find(r => r.id === id);
      if (!row) return null;
      const attempts = inspectionAttempt && inspectionAttempt.application_id === id
        ? [inspectionAttempt] : [];
      return { data: { ...row, drivers: [], attempts } };
    }
    if (/^\/api\/verification\/transport\/applications\/(\d+)\/start$/.test(u.pathname)) {
      const appId = Number(u.pathname.match(/applications\/(\d+)\/start/)[1]);
      // inspected_by is the signed-in officer: VerificationQueue only renders the
      // checklist for the attempt's owner.
      inspectionAttempt = { id: 77001, application_id: appId, result: 'IN_PROGRESS',
                            inspected_by: user?.id ?? null, started_at: '2026-08-27T02:00:00Z' };
      return { data: { attempt_id: 77001, result: 'IN_PROGRESS' } };
    }
    if (/^\/api\/verification\/transport\/attempts\/\d+\/(finalize|abort)$/.test(u.pathname)) {
      return { data: { ok: true } };
    }
    if (/^\/api\/verification\/transport\/(vehicles|drivers)\/\d+\/(drivers|qualification)$/.test(u.pathname)) {
      return { data: { ok: true } };
    }
    return null;
  } catch { return null; }
}

async function newPage(browser, user, viewport, scenario) {
  resetInspectionState();
  // deviceScaleFactor เป็น option ของ context ไม่ใช่ของ viewport — ถ้าปล่อยปนอยู่
  // ใน viewport, Playwright จะเมินเงียบ ๆ แล้วได้ภาพความละเอียด 1x
  // (manual-screenshots.mjs ต้องการ 2x ให้ตรงกับภาพเดิมในคู่มือ)
  const { deviceScaleFactor, ...vp } = viewport;
  const ctx = await browser.newContext({
    viewport: vp, deviceScaleFactor, locale: 'th-TH', timezoneId: 'Asia/Bangkok',
  });
  const page = await ctx.newPage();
  const errors = [];
  const renderLoops = [];
  await page.addInitScript(`
    localStorage.setItem('access_token',  ${JSON.stringify(FAKE_TOKEN)});
    localStorage.setItem('refresh_token', ${JSON.stringify(FAKE_TOKEN)});
    localStorage.setItem('user',          ${JSON.stringify(JSON.stringify(user))});
    localStorage.setItem('features',      ${JSON.stringify(JSON.stringify(PROD_FEATURES))});
  `);
  page.on('console',   m => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
  page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));

  // Render-loop guard. A component that writes state during render (rather
  // than from an effect or a handler) makes React throw
  // "Maximum update depth exceeded" / "Too many re-renders". Those surface as
  // console errors, which every capture already asserts to be zero — this
  // records them separately so a loop is named rather than buried in the count.
  page.on('console', m => {
    const t = m.text();
    if (/Maximum update depth exceeded|Too many re-renders|Cannot update a component .* while rendering/i.test(t)) {
      renderLoops.push(t.slice(0, 200));
    }
  });

  // Anchor at the origin root: a bare `**/api/**` also matches Vite's own
  // module URLs (e.g. /src/api/axios.js), which breaks the app boot.
  await page.route(/^https?:\/\/[^/]+\/api\//, async route => {
    if (SCENARIOS[scenario]?.__ALL_FAIL__) {
      return route.fulfill({ status: 500, contentType: 'application/json',
        body: JSON.stringify({ success: false, message: 'ระบบขัดข้องชั่วคราว' }) });
    }
    const m = mockFor(route.request().url(), scenario, user);
    // A fixture may pin a non-2xx status — the only way to exercise the paths
    // that branch on *why* a call failed rather than that it failed.
    if (m?.__status) {
      return route.fulfill({
        status: m.__status, contentType: 'application/json',
        body: JSON.stringify({ success: false, message: m.message || '', errors: [], data: null }),
      });
    }
    await route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify(m ? { success: true, message: 'OK', ...m } : { success: true, message: 'OK', data: {} }),
    });
  });
  return { ctx, page, errors, renderLoops };
}

// The arithmetic lives in scripts/lib/contrast-math.js so it can be checked
// against the WCAG reference values without a browser — page code reaches
// Playwright as a string, which `node --check` does not look inside. The exact
// module source is injected here, so the unit test and the capture run grade
// with one implementation rather than two copies that can drift.
const CONTRAST_MATH = readFileSync(resolve(root, 'scripts', 'lib', 'contrast-math.js'), 'utf8')
  .replace(/^\s*'use strict';\s*$/m, '')
  .replace(/^module\.exports[\s\S]*$/m, '');

const MEASURE = `(() => {
${CONTRAST_MATH}
  const de = document.documentElement;
  // The .tap-target utility extends the hit box to 44px with a centred
  // ::after, which getBoundingClientRect cannot see. Exclude those rather
  // than report a target that is actually compliant.
  //
  // A checkbox or radio wrapped in a <label> is tapped anywhere on that label,
  // so the label is the target 2.5.8 measures — a 20px box inside a 44px row
  // is compliant. Measure the clickable region, not the painted control.
  const hitBox = e => {
    const own = e.getBoundingClientRect();
    if (!/^(checkbox|radio)$/.test(e.type || '')) return own;
    const lab = e.closest('label')
      || (e.id && document.querySelector('label[for="' + CSS.escape(e.id) + '"]'));
    if (!lab) return own;
    const b = lab.getBoundingClientRect();
    return (b.width >= own.width && b.height >= own.height) ? b : own;
  };
  // Leaflet's own marker pins and attribution links are third-party map chrome
  // covered by the 2.5.8 "essential" exception — a pin's size is its position.
  // Its zoom buttons are NOT exempt and are restyled to 44px in index.css, so
  // they stay measured here.
  const exemptMapChrome = e =>
    e.closest('.leaflet-marker-icon, .leaflet-control-attribution') !== null
    || e.classList.contains('leaflet-marker-icon');
  const small = [...document.querySelectorAll('button,a,input,select,[role=button]')]
    .filter(e => !e.classList.contains('tap-target'))
    .filter(e => !exemptMapChrome(e))
    .map(e => { const b = hitBox(e);
      return { label: (e.getAttribute('aria-label') || e.textContent || e.placeholder || '').trim().slice(0, 32),
               w: Math.round(b.width), h: Math.round(b.height) }; })
    .filter(e => e.h > 0 && (e.h < 44 || e.w < 44));
  // Sub-16px input text only matters on mobile, where iOS zooms the viewport on
  // focus. 14px on a desktop form is a deliberate density choice, not a defect.
  // A hidden input (a file picker behind a styled label) has no layout box and
  // never receives a keyboard, so it cannot trigger the zoom this measures.
  // Only controls that raise a text keyboard can trigger the zoom. A checkbox,
  // radio or file picker has no text to zoom into, so its font-size is a
  // styling choice rather than a defect.
  const TYPING = /^(text|search|email|url|tel|number|password|date|datetime-local|month|week|time|)$/;
  const tinyInputs = innerWidth >= 768 ? [] : [...document.querySelectorAll('input,select,textarea')]
    .filter(e => e.tagName !== 'INPUT' || TYPING.test(e.type || ''))
    .filter(e => e.getBoundingClientRect().height > 0)
    .map(e => ({ type: e.type || e.tagName, size: parseFloat(getComputedStyle(e).fontSize) }))
    .filter(e => e.size && e.size < 16);
  const offscreen = [...document.querySelectorAll('*')]
    .filter(e => { const b = e.getBoundingClientRect(); return b.width > 0 && b.right > innerWidth + 1; })
    .slice(0, 5).map(e => e.tagName + '.' + String(e.className).slice(0, 40));
  const scrollers = [...document.querySelectorAll('*')].filter(e => {
    const s = getComputedStyle(e);
    return /auto|scroll/.test(s.overflowY) && e.scrollHeight > e.clientHeight + 4;
  }).length;
  // WCAG 1.4.3 — text must reach 4.5:1 against its background (3:1 when large).
  // The other two accessibility numbers here (44px targets, focus ring) were
  // measured; contrast was the one being asserted in review prose instead, so
  // a palette edit could drop below the threshold without any run noticing.
  //
  // A ratio computed against a background we could not actually determine is
  // worse than no ratio, so anything sitting on a background image, a gradient
  // or a partly transparent ancestor is counted as UNMEASURABLE rather than
  // quietly passing. 'checked' exists for the same reason: a run that measured
  // nothing must not read as a run that found nothing.
  // Walk to the first fully opaque background, compositing the translucent
  // layers found on the way down onto it. Returns null when the answer would
  // be a guess.
  const effectiveBackground = (el) => {
    const layers = [];
    for (let node = el; node && node !== document.documentElement.parentNode; node = node.parentElement) {
      const cs = getComputedStyle(node);
      if (cs.backgroundImage && cs.backgroundImage !== 'none') return null;
      if (parseFloat(cs.opacity) < 1) return null;
      const bg = parseColor(cs.backgroundColor);
      if (!bg || bg.a === 0) continue;
      layers.push(bg);
      if (bg.a === 1) {
        let out = layers.pop();
        while (layers.length) out = composite(layers.pop(), out);
        return out;
      }
    }
    return null;
  };
  const hasOwnText = (el) => [...el.childNodes]
    .some(n => n.nodeType === 3 && n.textContent.trim().length > 0);
  // 1.4.3 exempts inactive controls and text that is part of a logo. Leaflet's
  // attribution strip is third-party map chrome, exempted here for the same
  // reason it is exempted from the target-size measurement above.
  const contrastExempt = (el) => el.closest('.leaflet-control-attribution, [aria-hidden=true]') !== null
    || el.closest('button,input,select,textarea,fieldset,[aria-disabled=true]') !== null
       && el.closest('button,input,select,textarea,fieldset,[aria-disabled=true]').matches(':disabled, [aria-disabled=true]');
  let contrastChecked = 0;
  let contrastUnmeasurable = 0;
  const lowContrast = [];
  for (const el of document.querySelectorAll('body *')) {
    if (!hasOwnText(el)) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none') continue;
    const box = el.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) continue;
    if (contrastExempt(el)) continue;
    const bg = effectiveBackground(el);
    const size = parseFloat(cs.fontSize);
    const weight = parseInt(cs.fontWeight, 10) || 400;
    const graded = gradeContrast(cs.color, bg, size, weight);
    if (graded.status === 'unmeasurable') { contrastUnmeasurable++; continue; }
    contrastChecked++;
    if (graded.status === 'fail') {
      lowContrast.push({
        tag: el.tagName.toLowerCase(),
        text: el.textContent.trim().slice(0, 32),
        ratio: graded.ratio, need: graded.need, size, weight,
        fg: cs.color, bg: 'rgb(' + Math.round(bg.r) + ',' + Math.round(bg.g) + ',' + Math.round(bg.b) + ')',
      });
    }
  }
  return {
    viewport: innerWidth + 'x' + innerHeight,
    overflowPx: Math.max(0, de.scrollWidth - innerWidth),
    offscreen, smallTapTargets: small, tinyInputs, verticalScrollers: scrollers,
    h1: [...document.querySelectorAll('h1')].map(h => h.textContent.trim().slice(0, 40)),
    // A horizontally scrollable table must be reachable and operable by
    // keyboard (WCAG 2.1.1) and needs a name. Recorded so a regression that
    // drops the role/tabIndex from DataTable shows up as a number, not a
    // silent loss.
    keyboardScrollRegions: [...document.querySelectorAll('[role=region][tabindex="0"]')].length,
    unnamedScrollRegions: [...document.querySelectorAll('[role=region][tabindex="0"]')]
      .filter(e => !e.getAttribute('aria-label') && !e.getAttribute('aria-labelledby')).length,
    contrast: { checked: contrastChecked, unmeasurable: contrastUnmeasurable, low: lowContrast.slice(0, 20) },
  };
})()`;

const PRINT_MEASURE = `(() => {
  // getComputedStyle on the element alone misses an ancestor that is
  // display:none — which is exactly how the md: breakpoint hides one of the
  // two renderings. getClientRects() sees the whole chain.
  const vis = el => el.getClientRects().length > 0;
  return {
    // the md: breakpoint is width-based, so record the width the rule sees
    width: innerWidth,
    tables: [...document.querySelectorAll('table')].filter(vis).length,
    mobileCardLists: [...document.querySelectorAll('ul')]
      .filter(el => String(el.className).includes('md:hidden')).filter(vis).length,
  };
})()`;

// A dashboard whose feeds partly failed must not present a number it does not
// have: no KPI or to-do count may read 0, the failed ones must read "—", the
// to-do list must not claim "ไม่มีงานค้าง", and the retry button must be a
// full 44px target.
async function assertPartialFailureShown(page) {
  const found = await page.evaluate(() => {
    const kpi = document.querySelector('section[aria-label="ตัวเลขหลักวันนี้"], section[aria-label="ตัวเลขประกอบวันนี้"]');
    const todoTitle = location.pathname.startsWith('/school') ? 'ข้อมูลที่ควรตรวจสอบ' : 'งานติดตามโรงเรียนและข้อมูลที่ควรตรวจสอบ';
    const todo = [...document.querySelectorAll('section')]
      .find(sec => sec.querySelector(':scope > h2')?.textContent.trim() === todoTitle);
    const leaves = el => (el ? [...el.querySelectorAll('*')].filter(n => n.children.length === 0) : []);
    const texts = [...leaves(kpi), ...leaves(todo)].map(n => n.textContent.trim());
    const attendance = document.querySelector('section[aria-label="แยกการเดินทางและการลา"]');
    const retry = [...document.querySelectorAll('[role=alert] button')]
      .find(b => b.textContent.includes('ลองใหม่'));
    return {
      kpiFound: Boolean(kpi), todoFound: Boolean(todo),
      attendanceDashes: (attendance?.textContent.match(/—/g) || []).length,
      attendanceZero: leaves(attendance).some(node => /^0\s*(คน|ครั้ง)/.test(node.textContent.trim())),
      zeros: texts.filter(t => /^0\s*(%|คน)?$/.test(t)),
      dashes: texts.filter(t => t === '—').length,
      nothingToDo: Boolean(todo && todo.textContent.includes('ไม่มีงานค้าง')),
      retryHeight: retry ? retry.getBoundingClientRect().height : 0,
    };
  });
  if (found.attendanceDashes < 4 || found.attendanceZero) throw new Error('failed attendance breakdown must show unavailable values, never 0');
  if (!found.kpiFound || !found.todoFound) throw new Error('KPI or to-do section not rendered');
  if (found.zeros.length) throw new Error(`failed section shows 0: ${found.zeros.join(', ')}`);
  if (found.dashes === 0) throw new Error('no "—" placeholder for the failed sections');
  if (found.nothingToDo) throw new Error('to-do list claims "ไม่มีงานค้าง" while its source failed');
  if (found.retryHeight < 44) throw new Error(`retry button is ${found.retryHeight}px tall, needs 44`);
}

// path, roles that may view it, which viewports, scenario
const SHOTS = [
  { id: 'public-release-history', url: '/updates', user: null, vps: ['mobile', 'desktop'], expect: ['h1:has-text("ประวัติการอัปเดต")', 'h2:has-text("รุ่น 2.2.0")'] },
  { id: 'public-help-center', url: '/help', user: null, vps: ['mobile', 'desktop'], expect: ['h1:has-text("แจ้งปัญหาและขอความช่วยเหลือ")'] },
  { id: 'driver-pretrip-error', url: '/driver/pretrip', user: 'driver', scenario: 'error', vps: ['mobile', 'desktop'],
    act: async page => { if (await page.getByRole('button', { name: 'ทุกรายการปกติ — ออกได้', exact: true }).count()) throw new Error('pretrip submit visible while status failed'); },
    expect: ['text=ยังตรวจสอบรถของบัญชีนี้ไม่ได้', 'button:has-text("ลองใหม่")'] },
  ...['school', 'teacher'].map(user => ({
    id: `attendance-bulk-full-day-${user}`, url: '/school/teacher-check?session=morning', user, vps: ['mobile', 'desktop'],
    act: async page => {
      const writes = [];
      const students = [
        { id: 201, name: 'นักเรียนตัวอย่างหนึ่ง', grade: 'ป.1', classroom: '1', done: true, status: 'CHECKED_OUT', log_id: 201, checked_at: '2026-11-17T01:00:00Z' },
        { id: 202, name: 'นักเรียนตัวอย่างสอง', grade: 'ป.1', classroom: '1', done: false },
        { id: 203, name: 'นักเรียนตัวอย่างสาม', grade: 'ป.1', classroom: '2', done: true, status: 'CHECKED_OUT', log_id: 203, checked_at: '2026-11-17T01:00:00Z' },
      ];
      await page.route('**/api/school/teacher-check*', route => route.fulfill({ json: { success: true, data: {
        vehicles: [{ vehicle_id: 'V-test', plate_no: 'รถตัวอย่าง', students }], homerooms: [],
      } } }));
      await page.route('**/api/school/attendance-times', async route => {
        const body = route.request().postDataJSON(); writes.push({ path: 'time', body });
        await route.fulfill({ json: { success: true, data: { updated: body.entries.length } } });
      });
      await page.route('**/api/school/leave', async route => {
        const body = route.request().postDataJSON(); writes.push({ path: 'leave', body });
        Object.assign(students[1], { on_leave: true, leave_session: body.session });
        await route.fulfill({ status: 201, json: { success: true, data: { id: 202 } } });
      });
      await page.reload({ waitUntil: 'networkidle' });
      if (user === 'school') await page.getByLabel('สายชั้นที่ต้องการเช็กชื่อ').selectOption('ป.1');
      await page.getByRole('button', { name: 'ปรับเวลาเช็กชื่อทั้งสายชั้น / ห้อง', exact: true }).click();
      const dialog = page.getByRole('alertdialog', { name: 'ปรับเวลาเช็กชื่อทั้งสายชั้น' });
      await dialog.getByText('จะปรับ 2 รายการ', { exact: false }).waitFor();
      await dialog.getByLabel('ห้องที่ต้องการปรับเวลา').selectOption({ label: 'ห้อง 1' });
      await dialog.getByLabel('เวลาใหม่ตามที่เกิดขึ้นจริง').fill('08:15');
      await dialog.getByRole('button', { name: 'บันทึกเวลา 1 รายการ', exact: true }).click();
      await dialog.waitFor({ state: 'hidden' });
      if (JSON.stringify(writes[0].body.entries.map(e => e.id)) !== '[201]' || writes[0].body.session !== 'morning') throw new Error('bulk time selection crossed room/round');
      if (await page.getByLabel('เมื่อเลือกลา').inputValue() !== 'both') throw new Error('full-day leave is not the default');
      await page.getByRole('button', { name: 'เลือกลา นักเรียนตัวอย่างสอง', exact: true }).click();
      await page.getByRole('button', { name: 'ยืนยันรายคน นักเรียนตัวอย่างสอง', exact: true }).click();
      await page.getByText('ลาทั้งวันแล้ว', { exact: true }).waitFor();
      if (writes.at(-1).body.session !== 'both') throw new Error('full-day leave was not persisted as both');
      await page.getByRole('tab', { name: 'เย็น · กลับบ้าน', exact: true }).click();
      await page.getByText('ลาทั้งวันแล้ว', { exact: true }).waitFor();
      if (await page.getByRole('button', { name: 'ยืนยันรายคน นักเรียนตัวอย่างสอง', exact: true }).count()) throw new Error('full-day absent pupil can be checked on return');
      // Keep the new dialog open so the standard tap/focus/overflow audit also measures it.
      await page.getByRole('button', { name: 'ปรับเวลาเช็กชื่อทั้งสายชั้น / ห้อง', exact: true }).click();
    },
    expect: ['[role=alertdialog]', 'text=ปรับเวลาเช็กชื่อทั้งสายชั้น', 'input[type=time]'],
  })),

  ...['school', 'teacher'].flatMap(user => ['morning', 'evening'].map(session => ({
    id: `attendance-self-${user}-${session}`, url: `/school/teacher-check?session=${session}`, user, vps: ['mobile', 'desktop'],
    act: async page => {
      const writes = [];
      let saved = false;
      let selfTimeEdited = false;
      await page.route('**/api/school/teacher-check*', async route => {
        if (route.request().method() === 'POST') {
          const body = route.request().postDataJSON(); writes.push({ path: 'bus', body }); saved = true;
          return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ success: true, data: { results: body.student_ids.map(id => ({ student_id: id, result: 'ok' })) } }) });
        }
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: { vehicles: [{ vehicle_id: 'V1', plate_no: 'กข-9001', students: [11,12,13].map((id,index) => ({ id, name: ['นักเรียนหนึ่ง','นักเรียนสอง','นักเรียนสาม'][index], grade: 'ป.1', classroom: '1', no_vehicle: false, on_leave: saved && id === 12, self_travel: saved && id === 11, self_id: saved && id === 11 ? 901 : null, self_recorded_at: saved && id === 11 ? (selfTimeEdited ? '2026-11-03T00:30:00.000Z' : '2026-11-03T01:00:00.000Z') : null, self_time_edited: selfTimeEdited && id === 11, done: saved && id === 13 })) }] } }) });
      });
      await page.route('**/api/school/self-travel/901/time', async route => {
        writes.push({ path: 'self_time', body: route.request().postDataJSON() });
        selfTimeEdited = true;
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: { id: 901, time_edited: true } }) });
      });
      for (const [path, label] of [['self-travel','self'],['leave','leave']]) await page.route(`**/api/school/${path}`, async route => {
        writes.push({ path: label, body: route.request().postDataJSON() });
        await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ success: true, data: { id: 901 } }) });
      });
      await page.reload({ waitUntil: 'networkidle' });
      if (user === 'school') await page.getByLabel('สายชั้นที่ต้องการเช็กชื่อ').selectOption('ป.1');
      // Preserve explicit half-day coverage now that the default is full-day.
      await page.getByLabel('เมื่อเลือกลา').selectOption(session);
      const selfLabel = session === 'morning' ? 'มาเอง' : 'กลับเอง';
      await page.getByRole('button', { name: `${selfLabel} นักเรียนหนึ่ง`, exact: true }).click();
      await page.getByRole('button', { name: 'เลือกลา นักเรียนสอง', exact: true }).click();
      await page.getByRole('button', { name: /บันทึกทั้งห้อง/ }).click();
      const completed = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/api/school/teacher-check'));
      await page.getByRole('button', { name: 'ยืนยันบันทึกทั้งห้อง', exact: true }).click();
      await completed;
      const expected = [{ path: 'self', body: { student_id: 11, session } }, { path: 'leave', body: { student_id: 12, session } }, { path: 'bus', body: { session, student_ids: [13] } }];
      if (JSON.stringify(writes) !== JSON.stringify(expected)) throw new Error('independent/leave pupils leaked into bus check payload');
      const selfStudent = page.getByRole('listitem').filter({ hasText: 'นักเรียนหนึ่ง' });
      // The selection badge and button both say "มาเอง/กลับเอง" until the
      // saved state arrives. Wait for that button to disappear before checking
      // the persisted status badge, so the assertion proves the UI refreshed.
      await selfStudent.getByRole('button', { name: `${selfLabel} นักเรียนหนึ่ง`, exact: true }).waitFor({ state: 'detached' });
      await selfStudent.locator('span').filter({ hasText: selfLabel }).first().waitFor();
      await page.getByText('ลาแล้ว', { exact: true }).waitFor();
      await page.getByText(/บันทึก ป\.1 ห้อง 1 แล้ว/).waitFor({ state: 'hidden' });
      await selfStudent.getByRole('button', { name: 'แก้เวลา นักเรียนหนึ่ง' }).click();
      await page.getByLabel('เวลาใหม่').fill('07:30');
      await page.getByRole('button', { name: 'บันทึกเวลา' }).click();
      await selfStudent.getByText('แก้ไขเวลาแล้ว', { exact: false }).waitFor();
      if (JSON.stringify(writes.at(-1)) !== JSON.stringify({ path: 'self_time', body: { time: '07:30' } })) {
        throw new Error('self-travel time correction sent an unexpected request');
      }
      await page.getByRole('heading', { name: 'ป.1 / ห้อง 1', exact: true }).locator('xpath=../..').scrollIntoViewIfNeeded();
    }, expect: ['text=บันทึกครบแล้ว'],
  }))),
  ...['school','teacher','affiliation','province','admin'].map(user => ({
    id: `attendance-monthly-${user}`, url: '/reports/monthly', user, scenario: 'attendance-monthly', vps: ['mobile','desktop'],
    act: async page => {
      const summary = page.getByRole('region', { name: 'แยกการเดินทางและการลา', exact: true });
      // The per-round detail sits behind a disclosure (closed by default).
      await summary.getByRole('button', { name: /ดูรายละเอียด/ }).click();
      await summary.getByText('5 ครั้ง / 1 คนไม่ซ้ำ', { exact: true }).waitFor();
      if (await summary.getByText('3 ครั้ง / 2 คนไม่ซ้ำ', { exact: true }).count() !== 1) throw new Error('leave frequency/distinct pupils missing');
      if (await summary.getByText('มาเอง', { exact: true }).count() !== 1 || await summary.getByText('กลับเอง', { exact: true }).count() !== 1) throw new Error('round headings merged');
    }, expect: ['text=ไม่ใช้รถในเดือนนี้ (เดินทางเอง/ลา)'],
  })),
  { id: '01-login',        url: '/login',       user: null,          vps: ['mobile', 'desktop'] },
  { id: '02-admin-dash',   url: '/admin',       user: 'admin',       vps: ['mobile', 'tablet', 'desktop', 'wide'] },
  { id: '03-admin-zero',   url: '/admin',       user: 'admin',       vps: ['desktop'], scenario: 'zero' },
  { id: '04-admin-large',  url: '/admin',       user: 'admin',       vps: ['desktop'], scenario: 'large' },
  { id: '05-admin-error',  url: '/admin',       user: 'admin',       vps: ['desktop'], scenario: 'error' },
  { id: '06-admin-users',  url: '/admin/users', user: 'admin',       vps: ['mobile', 'desktop'], print: true },
  { id: '07-province',     url: '/province',    user: 'province',    vps: ['mobile', 'desktop'] },
  { id: '08-affiliation',  url: '/affiliation', user: 'affiliation', vps: ['mobile', 'desktop'] },
  { id: '09-school',       url: '/school',      user: 'school',      vps: ['mobile', 'desktop'] },
  { id: '08c-affiliation-partial-500', url: '/affiliation', user: 'affiliation', vps: ['mobile', 'desktop'],
    scenario: 'aff_dash_partial_500', act: assertPartialFailureShown,
    // the schools feed still loaded, so its fold renders normally
    expect: ['[role=alert]:has-text("โหลดข้อมูลบางส่วนไม่สำเร็จ")', '[role=alert]:has-text("ภาพรวมวันนี้")',
             '[role=alert]:has-text("รถที่ต้องติดตาม")', 'button:has-text("ลองใหม่")',
             'text=รถที่ต้องติดตาม — คัน', 'text=สถานะโรงเรียนในสังกัด'] },
  { id: '09c-school-partial-500', url: '/school', user: 'school', vps: ['mobile', 'desktop'],
    scenario: 'school_dash_partial_500', act: assertPartialFailureShown,
    // status-today still loaded, so the per-vehicle fold keeps its real count
    expect: ['[role=alert]:has-text("โหลดข้อมูลบางส่วนไม่สำเร็จ")', '[role=alert]:has-text("ตัวเลขภาพรวมวันนี้")',
             '[role=alert]:has-text("รายการลา")', 'button:has-text("ลองใหม่")',
             'text=กดเพื่อดูรายชื่อนักเรียนในแต่ละคัน'] },
  { id: '10-transport',    url: '/transport',   user: 'transport',   vps: ['mobile', 'desktop'] },
  { id: '11-driver',       url: '/driver',      user: 'driver',      vps: ['mobile', 'tablet'] },
  // บัญชีคนขับที่ยังไม่ผูกรถ — ต้องได้คำอธิบายภาษาไทย ไม่ใช่โมดัลบังคับที่ปิดไม่ได้
  { id: '11b-driver-unlinked', url: '/driver',  user: 'driver',      vps: ['mobile'], scenario: 'driver_unlinked',
    expect: ['text=บัญชีนี้ยังไม่ได้ผูกกับรถ', 'text=แจ้งโรงเรียน', 'button:has-text("ตรวจสอบอีกครั้ง")'] },
  { id: '12-reports',      url: '/reports/daily', user: 'admin',     vps: ['desktop'], print: true },
  // AuditLogTable renders a card timeline by design, not a table, so it is
  // not part of the print check.
  { id: '13-audit',        url: '/admin/audit-logs', user: 'admin',  vps: ['desktop'] },
  // List pages migrated onto DataTable / FilterBar
  { id: '20-prov-schools',      url: '/province/schools',      user: 'province', vps: ['mobile', 'desktop'] },
  { id: '21-prov-vehicles',     url: '/province/vehicles',     user: 'province', vps: ['mobile', 'desktop'] },
  { id: '22-prov-affiliations', url: '/province/affiliations', user: 'province', vps: ['desktop'] },
  { id: '22b-prov-unit-accounts', url: '/province/unit-accounts', user: 'province', vps: ['mobile', 'desktop'] },
  { id: '23-aff-vehicles',      url: '/affiliation/vehicles',  user: 'affiliation', vps: ['mobile', 'desktop'] },
  { id: '24-school-vehicles',   url: '/school/vehicles',       user: 'school',   vps: ['mobile', 'desktop'] },
  { id: '25-transport-vehicles', url: '/transport/vehicles',   user: 'transport', vps: ['mobile', 'desktop'] },
  { id: '26-transfer-requests', url: '/admin/transfer-requests', user: 'admin', vps: ['mobile', 'desktop'] },
  { id: '27-vehicle-requests',  url: '/admin/vehicle-requests',  user: 'admin', vps: ['mobile', 'desktop'] },
  { id: '28-aff-transfers',     url: '/affiliation/transfer-requests', user: 'affiliation', vps: ['mobile', 'desktop'] },
  { id: '29-aff-veh-requests',  url: '/affiliation/vehicle-requests',  user: 'affiliation', vps: ['mobile', 'desktop'] },
  { id: '30-prov-students',     url: '/province/students',    user: 'province',    vps: ['mobile', 'desktop'] },
  { id: '31-aff-students',      url: '/affiliation/students', user: 'affiliation', vps: ['mobile', 'desktop'] },
  { id: '32-school-students',   url: '/school/students',      user: 'school', vps: ['mobile', 'desktop'] },
  // ยืนยันแทนคนขับแบบยกชุด — การติ๊กกลับด้าน (ติ๊ก = ไม่ได้ขึ้นรถ) ต้องอ่านไม่ผิด
  // จึงยืนยันว่าคำอธิบายและตัวนับทั้งสองฝั่งปรากฏพร้อมกันบนหน้าจอ
  { id: '09b-school-override-bulk', url: '/school', user: 'school', vps: ['desktop'],
    // The button lives inside the collapsed "ยืนยันแทนคนขับ" section on
    // SchoolDashboard, so it exists in the DOM but is not clickable until the
    // summary is opened.
    act: async (page) => {
      await page.locator('button[aria-expanded]', { hasText: 'ยืนยันแทนคนขับ' }).first().click();
      const btn = page.locator('button:has-text("ยืนยันแทนคนขับ")').last();
      if (await btn.count()) { await btn.click(); await page.waitForTimeout(600); }
    },
    expect: ['[role=dialog], .fixed.inset-0', 'text=ติ๊กเฉพาะคนที่', 'text=ไม่ได้ขึ้นรถ',
             'text=จะยืนยันว่า', 'button:has-text("ยืนยัน")'] },
  // ตัวกรอง "ยังไม่ผูกรถ" ต้องปรากฏให้ทั้งสามบทบาทที่ดูรายชื่อนักเรียนได้
  { id: '32b-school-students-filter', url: '/school/students', user: 'school', vps: ['desktop'],
    expect: ['text=กรองตามการผูกรถ', 'text=ยังไม่ผูกรถ'] },
  { id: '31b-aff-students-filter',    url: '/affiliation/students', user: 'affiliation', vps: ['desktop'],
    expect: ['text=กรองตามการผูกรถ', 'text=ยังไม่ผูกรถ'] },
  { id: '30b-prov-students-filter',   url: '/province/students', user: 'province', vps: ['desktop'],
    expect: ['text=กรองตามการผูกรถ', 'text=ยังไม่ผูกรถ'] },
  { id: '33-teacher-accounts',  url: '/school/teacher-accounts', user: 'school', vps: ['mobile', 'desktop'] },
  { id: '34-reports-monthly',   url: '/reports/monthly',      user: 'admin',  vps: ['mobile', 'desktop'] },
  { id: '35-reports-summary',   url: '/reports/summary',      user: 'admin',  vps: ['desktop'] },
  { id: '36-driver-pretrip',    url: '/driver/pretrip',       user: 'driver', vps: ['mobile'] },
  // ต้องบอกตั้งแต่ต้นว่าบันทึกไม่ได้ ไม่ใช่ปล่อยให้ติ๊กครบ 6 ข้อแล้วค่อยล้มเหลว
  { id: '36b-driver-pretrip-unlinked', url: '/driver/pretrip', user: 'driver', vps: ['mobile'], scenario: 'driver_unlinked',
    expect: ['text=บัญชีนี้ยังไม่ได้ผูกกับรถ', 'button:has-text("กลับหน้าแรก")'] },
  // กวาดหน้าคนขับที่เหลือด้วยสถานการณ์เดียวกัน เพื่อดูว่ามีหน้าใดพังอีก
  { id: '37-driver-roster-req-unlinked', url: '/driver/requests', user: 'driver', vps: ['mobile'], scenario: 'driver_unlinked' },
  { id: '38-driver-emergency-unlinked', url: '/driver/emergency', user: 'driver', vps: ['mobile'], scenario: 'driver_unlinked' },
  { id: '39-driver-profile-unlinked', url: '/driver/profile', user: 'driver', vps: ['mobile'], scenario: 'driver_unlinked',
    expect: ['text=บัญชีนี้ยังไม่ได้ผูกกับรถ'] },
  { id: '64-driver-pickup-unlinked', url: '/driver/pickup-map', user: 'driver', vps: ['mobile'], scenario: 'driver_unlinked' },
  { id: '89-driver-vehicle-reg-unlinked', url: '/driver/vehicle-registration', user: 'driver', vps: ['mobile'], scenario: 'driver_unlinked' },
  { id: '37-driver-roster-req', url: '/driver/requests',      user: 'driver', vps: ['mobile'] },
  { id: '38-driver-emergency',  url: '/driver/emergency',     user: 'driver', vps: ['mobile'] },
  { id: '39-driver-profile',    url: '/driver/profile',       user: 'driver', vps: ['mobile'] },
  { id: '40-change-password',   url: '/change-password',      user: 'school', vps: ['mobile', 'desktop'] },
  { id: '41-prov-pickup-map',   url: '/province/pickup-map',  user: 'province',    vps: ['mobile', 'desktop'] },
  { id: '68-research-metrics', url: '/admin/research',        user: 'admin', vps: ['mobile', 'desktop'],
    expect: ['h1:has-text("ข้อมูลประกอบงานวิจัย")', 'input[type=date]', 'text=รายการนักเรียน–วัน–รอบ'] },
  { id: '69-research-export',  url: '/admin/research-export', user: 'admin', vps: ['mobile', 'desktop'],
    expect: ['h1:has-text("ตรวจรายการข้อมูล ค4")', 'input[type=date]', 'text=หลักเกณฑ์ก่อนนำข้อมูลไปใช้'] },
  { id: '70-evaluation',       url: '/admin/evaluation',      user: 'admin', vps: ['mobile', 'desktop'],
    // the role panels only render once expanded, so open one
    act: async page => { await page.getByRole('button', { name: /คนขับ/ }).first().click(); },
    expect: ['[aria-expanded="true"]', 'text=หลักฐานที่มี', 'text=Baseline vs Current'] },
  { id: '71-executive-print',  url: '/admin/executive-print', user: 'admin', vps: ['desktop'],
    expect: ['table', 'text=สรุปสำหรับผู้บริหาร', 'button:has-text("พิมพ์")'] },
  // These three are components, not routes, so the harness reaches them the
  // way a user does — by clicking the control on StudentSearch that opens
  // them. A build passes with an undefined identifier inside a modal body;
  // only rendering it catches that.
  { id: '79-import-preview', url: '/school/students', user: 'school', vps: ['mobile', 'desktop'],
    act: async page => { await page.getByRole('button', { name: 'เพิ่มหลายคนจากไฟล์' }).first().click(); },
    expect: ['[role=dialog]', 'input[type=file]', 'text=ตรวจสอบไฟล์ก่อนนำเข้า', 'text=ภาคเรียนที่จะบันทึก'] },
  { id: '80-import-history', url: '/school/students', user: 'school', vps: ['mobile', 'desktop'],
    act: async page => {
      await page.locator('summary', { hasText: 'ประวัติและเครื่องมือนำเข้าเพิ่มเติม' }).first().click();
      await page.getByRole('button', { name: 'ประวัติการนำเข้า' }).first().click();
    },
    expect: ['[role=dialog]', 'text=ประวัติการนำเข้า', 'text=students-aug.csv'] },
  { id: '81-import-history-detail', url: '/school/students', user: 'school', vps: ['desktop'],
    act: async page => {
      await page.locator('summary', { hasText: 'ประวัติและเครื่องมือนำเข้าเพิ่มเติม' }).first().click();
      await page.getByRole('button', { name: 'ประวัติการนำเข้า' }).first().click();
      await page.waitForTimeout(400);
      await page.getByRole('button', { name: 'เปิดดู' }).first().click();
    },
    // the detail view is where the three per-row confirmations and the
    // rollback path live
    expect: ['[role=dialog]', 'text=ย้อนกลับ', 'text=อัปเดตผู้ปกครอง', 'text=กู้คืนนักเรียน',
             'button:has-text("ดาวน์โหลดรายงาน (CSV)")'] },
  { id: '82-student-transfer', url: '/school/students', user: 'school', vps: ['mobile', 'desktop'],
    act: async page => {
      await page.getByRole('button', { name: 'แก้ข้อมูล' }).first().click();
      await page.waitForTimeout(400);
      await page.locator('summary', { hasText: 'ย้ายโรงเรียน / นำรายชื่อออก' }).first().click();
      await page.getByRole('button', { name: 'ขอโอนย้ายนักเรียน' }).first().click();
    },
    expect: ['[role=dialog]', 'text=รหัสโรงเรียนปลายทาง', 'text=คำขอนี้ยังไม่ย้ายข้อมูล',
             'text=คำขอของนักเรียนคนนี้'] },
  // The parent/LIFF and public-QR experiences had no captures at all. Outside
  // LINE there is no LIFF SDK, so utils/liff falls back to the ?line_user_id
  // query param — which is how these are reached here.
  // ParentStatus cannot be captured with data outside LINE, and that is the
  // point: getLiffIdToken() has no query-param fallback, so identity can only
  // come from a verified LIFF id_token. What is asserted here is that refusal.
  // The populated view has to be reviewed by a human inside the LINE client.
  { id: '90-parent-status', url: '/parent?line_user_id=U-test-parent', user: null, vps: ['mobile', 'desktop'],
    expect: ['text=ยังไม่ได้ผูกบัญชี LINE'] },
  { id: '91-parent-link',   url: '/parent/link?line_user_id=U-test-parent', user: null, vps: ['mobile', 'desktop'],
    expect: ['text=ผูกบัญชีผู้ปกครอง', 'text=เบอร์โทรศัพท์', 'text=รหัสนักเรียน'] },
  { id: '92-public-qr',     url: '/qr/QR-TEST-TOKEN', user: null, vps: ['mobile', 'desktop'],
    expect: ['text=กข-1111 ลำปาง', 'text=0800000000', 'button:has-text("ความเป็นส่วนตัว")'] },
  // The privacy notice only exists once opened, so its dismiss button was
  // never measured. It is now.
  { id: '93-public-qr-notice', url: '/qr/QR-TEST-TOKEN', user: null, vps: ['mobile', 'desktop'],
    act: async page => { await page.getByRole('button', { name: 'ความเป็นส่วนตัว' }).first().click(); },
    expect: ['text=รับทราบ'] },
  // Regression checks that screenshots alone cannot prove: typing must not
  // reset focus when an inline close callback changes identity, and required
  // FormField controls must participate in native form validation.
  { id: '94-modal-focus', url: '/admin/users', user: 'admin', vps: ['desktop'],
    act: async page => {
      await page.getByRole('button', { name: 'สร้างผู้ใช้ใหม่' }).first().click();
      const password = page.getByLabel(/รหัสผ่าน/).first();
      await password.click();
      await password.pressSequentially('secret12');
      const keptFocus = await password.evaluate(el => document.activeElement === el && el.value === 'secret12');
      if (!keptFocus) throw new Error('modal input lost focus while typing');
    },
    expect: ['[role=dialog]', 'input[type=password]'] },
  { id: '95-required-fields', url: '/change-password', user: 'school', vps: ['desktop'],
    act: async page => {
      const result = await page.locator('form').evaluate(form => ({
        required: [...form.querySelectorAll('input[type=password]')].every(input => input.required),
        valid: form.checkValidity(),
      }));
      if (!result.required || result.valid) throw new Error('required FormField controls do not block an empty form');
    },
    expect: ['input[type=password][required]'] },
  // Eight pages in the final Partial-page migration. Every one is captured at
  // phone and desktop widths; modal/report components are opened through the
  // same controls a user reaches rather than rendered in isolation.
  { id: 'teacher-edit-pupil', url: '/school/students', user: 'teacher', scenario: 'teacher-profile-edit', vps: ['mobile', 'desktop'],
    act: async page => {
      await page.route('**/api/school/students/501', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: { student_id: 501, parent_reassigned: false } }) }));
      await page.getByRole('button', { name: 'แก้ข้อมูล', exact: true }).click();
      let modal = page.getByRole('dialog', { name: 'แก้ไขข้อมูลนักเรียน' });
      if (await modal.getByLabel('ระดับชั้น', { exact: true }).isEnabled()) throw new Error('teacher can change grade');
      if (await modal.getByLabel('ระดับชั้น', { exact: true }).inputValue() !== 'ป.1') throw new Error('wrong teacher grade');
      if (await modal.getByText('ย้ายโรงเรียน / นำรายชื่อออก', { exact: true }).count()) throw new Error('teacher transfer/delete actions exposed');
      await modal.getByRole('textbox', { name: /^ชื่อ(?:\s|$)/ }).fill('นักเรียนปรับปรุง');
      await modal.getByLabel('ห้อง', { exact: true }).fill('9');
      const saveRequest = page.waitForRequest(req => req.method() === 'PUT' && req.url().endsWith('/api/school/students/501'));
      await modal.getByRole('button', { name: 'บันทึกข้อมูลนักเรียน', exact: true }).click();
      const body = (await saveRequest).postDataJSON();
      if (JSON.stringify(body) !== JSON.stringify({ first_name: 'นักเรียนปรับปรุง', classroom: '9' })) throw new Error('pupil save submitted hidden phone or unchanged fields');
      await modal.waitFor({ state: 'hidden' });
      await page.getByRole('button', { name: 'แก้ข้อมูล', exact: true }).click();
    },
    expect: ['[role=dialog]', 'text=เบอร์เดิมไม่แสดง', 'text=แก้ไขข้อมูลนักเรียน'] },
  ...['teacher', 'school'].map(user => ({
    id: `${user}-restore-pupil`, url: '/school/students', user, scenario: 'restore-pupil', vps: ['mobile', 'desktop'],
    act: async page => {
      await page.route('**/api/school/students/502/restore', route => route.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ success: true, data: { status: 'RESTORED', student_id: 502 } }) }));
      const isTeacher = user === 'teacher';
      const listRequest = page.waitForRequest(req => req.method() === 'GET' && (isTeacher
        ? req.url().includes('/api/school/students/deleted-search')
        : req.url().includes('/api/school/students?') && req.url().includes('only_deleted=1')));
      await page.getByRole('combobox', { name: 'สถานะรายชื่อ' }).selectOption('deleted');
      if (isTeacher) await page.getByRole('searchbox', { name: 'ค้นหานักเรียนด้วยชื่อ นามสกุล หรือรหัส' }).fill('T502');
      await listRequest;
      await page.getByRole('button', { name: isTeacher ? 'กู้คืนเข้าสายชั้นนี้' : 'กู้คืน', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'กู้คืนนักเรียนเข้ารายชื่อ' });
      await dialog.getByText('T502').waitFor();
      const restoreRequest = page.waitForRequest(req => req.method() === 'POST' && req.url().endsWith('/api/school/students/502/restore'));
      await dialog.getByRole('button', { name: 'กู้คืนรายชื่อ' }).click();
      await restoreRequest;
    },
    expect: ['text=รายชื่อที่ลบ', user === 'teacher' ? 'text=กู้คืนเข้าสายชั้นของคุณแล้ว' : 'text=กู้คืนนักเรียนแล้ว'],
  })),
  { id: 'teacher-restore-from-add', url: '/school/students', user: 'teacher', scenario: 'restore-from-add', vps: ['mobile', 'desktop'],
    act: async page => {
      await page.route('**/api/school/students/import/preview', route => route.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ success: true, data: { batch_id: 'synthetic-restore', rows: [{
          student_code: 'T502', student_name: 'เด็กหญิงตัวอย่าง กู้คืน', classification: 'SOFT_DELETED_SAME_SCHOOL_REACTIVATE',
          can_apply: false, message_th: 'รหัสนี้เคยถูกลบในโรงเรียนนี้',
        }] } }) }));
      await page.getByRole('button', { name: 'เพิ่มนักเรียนทีละคน' }).click();
      await page.getByRole('textbox', { name: /รหัสนักเรียน/ }).fill('T502');
      await page.getByRole('textbox', { name: /^ชื่อ(?:\s|$)/ }).fill('ตัวอย่าง');
      await page.getByRole('textbox', { name: /นามสกุล/ }).fill('กู้คืน');
      await page.getByRole('button', { name: 'ตรวจสอบก่อนบันทึก' }).click();
      const deletedRequest = page.waitForRequest(req => req.method() === 'GET' && req.url().includes('/api/school/students/deleted-search'));
      await page.getByRole('button', { name: 'กู้คืนเข้าสายชั้นนี้' }).waitFor();
      await page.getByRole('button', { name: 'ดูรายชื่อเดิมและกู้คืน' }).click();
      await deletedRequest;
      if (await page.getByRole('searchbox', { name: 'ค้นหานักเรียนด้วยชื่อ นามสกุล หรือรหัส' }).inputValue() !== 'T502') throw new Error('deleted student code not carried to search');
    }, expect: ['text=รายชื่อที่ลบ', 'text=T502'] },
  { id: 'teacher-edit-vehicle', url: '/school/vehicles', user: 'teacher', scenario: 'teacher-profile-edit', vps: ['mobile', 'desktop'],
    act: async page => {
      await page.route('**/api/school/vehicles/V1', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: { vehicle_id: 'V1' } }) }));
      await page.getByRole('button', { name: 'แก้ไขข้อมูลรถ', exact: true }).click();
      let modal = page.getByRole('dialog', { name: 'แก้ไขข้อมูลรถ' });
      await modal.getByLabel('ประเภทรถ', { exact: true }).fill('รถสองแถว');
      const saveRequest = page.waitForRequest(req => req.method() === 'PUT' && req.url().endsWith('/api/school/vehicles/V1'));
      await modal.getByRole('button', { name: 'บันทึก', exact: true }).click();
      if (JSON.stringify((await saveRequest).postDataJSON()) !== JSON.stringify({ vehicle_type: 'รถสองแถว' })) throw new Error('vehicle save submitted hidden phone or unchanged fields');
      await modal.waitFor({ state: 'hidden' });
      await page.getByRole('button', { name: 'แก้ไขข้อมูลรถ', exact: true }).click();
    },
    expect: ['[role=dialog]', 'text=ข้อมูลรถเป็นข้อมูลกลาง', 'text=เบอร์เดิมไม่แสดง'] },
  { id: 'school-edit-pupil-allowed', url: '/school/students', user: 'school', scenario: 'teacher-profile-edit', vps: ['mobile', 'desktop'],
    act: async page => {
      await page.getByRole('button', { name: 'แก้ข้อมูล', exact: true }).click();
      if (!await page.getByRole('dialog').getByLabel('ระดับชั้น', { exact: true }).isEnabled()) throw new Error('full-school grade edit disabled');
      if (await page.getByText('ย้ายโรงเรียน / นำรายชื่อออก', { exact: true }).count() !== 1) throw new Error('full-school actions missing');
    }, expect: ['[role=dialog]', 'text=แก้ไขข้อมูลนักเรียน'] },
  { id: 'teacher-verification-denied', url: '/school', user: 'teacher', vps: ['mobile', 'desktop'],
    act: async page => {
      const menu = page.getByRole('button', { name: 'เปิดเมนู', exact: true });
      if (await menu.isVisible()) await menu.click();
      if (await page.getByRole('link', { name: 'ส่งตรวจและรับรองรถ', exact: true }).count()) throw new Error('teacher inspection link visible');
      let verificationRequests = 0;
      await page.route('**/api/verification/**', async route => {
        verificationRequests += 1;
        await route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ success: false, message: 'ไม่มีสิทธิ์' }) });
      });
      await page.goto(BASE + '/school/vehicle-verification', { waitUntil: 'networkidle' });
      await page.getByRole('heading', { name: 'ไม่มีสิทธิ์เข้าถึง', exact: true }).waitFor();
      if (verificationRequests) throw new Error('denied page mounted inspection API');
      if (await page.getByRole('link', { name: 'ส่งตรวจและรับรองรถ', exact: true }).count()) throw new Error('direct-route teacher link visible');
    },
    expect: ['text=ไม่มีสิทธิ์เข้าถึง'] },
  { id: 'school-verification-allowed', url: '/school/vehicle-verification', user: 'school', vps: ['mobile', 'desktop'],
    expect: ['text=ส่งตรวจและรับรองรถ', 'text=รถที่โรงเรียนใช้งาน'] },
  { id: '96-teacher-check', url: '/school/teacher-check?session=morning', user: 'school', vps: ['mobile', 'desktop'],
    act: async page => {
      if (await page.getByRole('heading', { name: 'ป.1 / ห้อง 1' }).count()) throw new Error('choose a grade before rendering pupils');
      await page.getByLabel('สายชั้นที่ต้องการเช็กชื่อ').selectOption('ป.1');
      if (await page.getByText('นักเรียน ทดสอบชั้นสอง', { exact: true }).count()) throw new Error('other grade pupil visible');
    },
    expect: ['text=เช็กชื่อรายห้อง', 'text=ป.1 / ห้อง 1', 'text=เด็กชายภูมิ แสงทอง', 'select'] },
  ...['school', 'teacher'].map(user => ({
    id: `attendance-one-time-${user}`, url: '/school/teacher-check?session=evening', user, vps: ['mobile', 'desktop'],
    act: async page => {
      let recorded = false;
      let edited = false;
      const writes = [];
      await page.route(/\/api\/school\/teacher-check(?:\/.*)?(?:\?.*)?$/, async route => {
        const req = route.request();
        if (req.method() === 'POST') {
          writes.push({ method: 'POST', body: req.postDataJSON() }); recorded = true;
          return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ success: true, data: { results: [{ student_id: 11, result: 'ok' }] } }) });
        }
        if (req.method() === 'PATCH') {
          writes.push({ method: 'PATCH', body: req.postDataJSON(), path: new URL(req.url()).pathname }); edited = true;
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: { log_id: 901, time_edited: true } }) });
        }
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: { vehicles: [{ vehicle_id: 'V1', plate_no: 'กข-9001', students: [{ id: 11, name: 'นักเรียนหนึ่ง', grade: 'ป.1', classroom: '1', no_vehicle: false, on_leave: false, self_travel: false, done: recorded, status: recorded ? 'CHECKED_IN' : null, log_id: recorded ? 901 : null, checked_at: recorded ? (edited ? '2026-11-03T09:00:00.000Z' : '2026-11-03T09:30:00.000Z') : null, time_edited: edited }] }] } }) });
      });
      await page.reload({ waitUntil: 'networkidle' });
      if (user === 'school') await page.getByLabel('สายชั้นที่ต้องการเช็กชื่อ').selectOption('ป.1');
      await page.getByRole('button', { name: 'ยืนยันรายคน นักเรียนหนึ่ง' }).click();
      const edit = page.getByRole('button', { name: 'แก้เวลา นักเรียนหนึ่ง' });
      await edit.waitFor({ timeout: 5000 }).catch(() => { throw new Error(`edit action missing after one-person save: ${JSON.stringify(writes)}`); });
      await edit.click();
      await page.getByLabel('เวลาใหม่').fill('16:00');
      if (await page.getByRole('button', { name: 'บันทึกเวลา' }).isDisabled()) {
        throw new Error(`time save disabled: value=${await page.getByLabel('เวลาใหม่').inputValue()}`);
      }
      await page.getByRole('button', { name: 'บันทึกเวลา' }).click();
      await page.getByText('แก้ไขเวลาแล้ว', { exact: false }).first().waitFor({ timeout: 5000 })
        .catch(() => { throw new Error(`edited-time label missing after patch: ${JSON.stringify(writes)}`); });
      if (JSON.stringify(writes) !== JSON.stringify([
        { method: 'POST', body: { session: 'evening', student_ids: [11] } },
        { method: 'PATCH', body: { time: '16:00' }, path: '/api/school/teacher-check/901/time' },
      ])) throw new Error('individual time correction sent an unexpected request');
    },
    expect: ['text=แก้ไขเวลาแล้ว'],
  })),
  { id: '96c-school-grade-save', url: '/school/teacher-check?session=morning', user: 'school', vps: ['mobile', 'desktop'],
    act: async page => {
      const writes = [];
      page.on('request', req => { if (req.method() === 'POST' && /\/school\/(teacher-check|leave)$/.test(new URL(req.url()).pathname)) writes.push({ path: new URL(req.url()).pathname, body: req.postDataJSON() }); });
      await page.route('**/api/school/teacher-check', async route => {
        if (route.request().method() !== 'POST') return route.fallback();
        const { student_ids } = route.request().postDataJSON();
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: { results: student_ids.map(id => ({ student_id: id, result: 'ok' })) } }) });
      });
      await page.getByLabel('สายชั้นที่ต้องการเช็กชื่อ').selectOption('ป.1');
      await page.getByRole('button', { name: 'เลือกลา เด็กชายภูมิ แสงทอง' }).click();
      await page.getByLabel('สายชั้นที่ต้องการเช็กชื่อ').selectOption('ป.2');
      if (await page.locator('button[aria-pressed="true"]').count()) throw new Error('leave draft leaked across grades');
      if (await page.getByRole('heading', { name: 'ป.1 / ห้อง 1' }).count()) throw new Error('previous grade still visible');
      await page.getByRole('button', { name: /บันทึกทั้งห้อง/ }).click();
      if (await page.getByRole('combobox', { name: 'สายชั้นที่ต้องการเช็กชื่อ' }).isEnabled()) throw new Error('grade can change during confirmation');
      if (await page.getByText(/ป.2 ห้อง 1 รอบเช้า: ใช้รถ 1 คน · มาเอง 0 คน · ลา 0 คน/).count() !== 1) throw new Error('wrong grade confirmation');
      const saved = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/api/school/teacher-check'));
      await page.getByRole('button', { name: 'ยืนยันบันทึกทั้งห้อง' }).click();
      await saved;
      if (writes.length !== 1 || JSON.stringify(writes[0].body) !== JSON.stringify({ session: 'morning', student_ids: [107] })) throw new Error('save crossed grade or retained leave draft');
    },
    expect: ['text=เช็กชื่อรายห้อง', 'text=ป.2 / ห้อง 1'] },
  { id: '96b-teacher-classroom', url: '/school/teacher-check?session=morning', user: 'teacher', vps: ['mobile', 'desktop'],
    act: async page => {
      const first = page.getByRole('heading', { name: 'ป.1 / ห้อง 1' });
      if (await first.count() !== 1) throw new Error('classroom must combine pupils from both vehicles');
      const room = first.locator('xpath=../..');
      if (await room.getByText('เด็กชายภูมิ แสงทอง').count() !== 1) throw new Error('second vehicle pupil missing from room');
      await page.getByRole('button', { name: 'เลือกลา เด็กชายภูมิ แสงทอง' }).click();
      await room.getByRole('button', { name: /บันทึกทั้งห้อง/ }).click();
      if (await page.getByText('ใช้รถ 0 คน · มาเอง 0 คน · ลา 1 คน').count() !== 1) throw new Error('leave selection not reflected in confirmation');
    },
    expect: ['text=เช็กชื่อรายห้อง', 'text=ป.1 / ห้อง 1', 'button[aria-pressed="true"]', '[role=alertdialog]'] },
  { id: '97-incident-roster', url: '/transport/vehicles/V-1/incident-roster', user: 'transport', vps: ['mobile', 'desktop'],
    expect: ['text=ข้อมูลรถและนักเรียนเมื่อเกิดเหตุ', 'input[type=date][required]', 'input[type=search]'] },
  { id: '98-add-student', url: '/school/students', user: 'school', vps: ['mobile', 'desktop'],
    act: async page => { await page.getByRole('button', { name: 'เพิ่มนักเรียนทีละคน' }).first().click(); },
    expect: ['[role=dialog]', 'text=1. ข้อมูลนักเรียน', 'input[required]'] },
  { id: '99-account-security', url: '/parent/link/admin-recovery', user: 'admin', vps: ['mobile', 'desktop'],
    expect: ['text=ความปลอดภัยบัญชี', 'text=ผูก LINE แล้ว', 'input[type=password][required]'] },
  { id: '100-participation-detail', url: '/participation/cases/9101', user: 'admin', vps: ['mobile', 'desktop'],
    expect: ['text=ลำดับเหตุการณ์', 'text=บันทึกเหตุการณ์ใหม่', 'select[required]'] },
  { id: '101-school-report', url: '/affiliation/schools', user: 'affiliation', vps: ['mobile', 'desktop'],
    act: async page => { await page.getByRole('button', { name: 'ดูรายงาน' }).click(); },
    expect: ['dialog[open]', 'text=ข้อมูลแยกรายโรงเรียน', 'text=รวมทั้งสังกัด'] },
  { id: '102-forgot-password', url: '/forgot-password', user: null, vps: ['mobile', 'desktop'],
    expect: ['text=ลืมรหัสผ่าน', 'input[required]', 'button:has-text("ส่งลิงก์ไปยัง LINE")'] },
  { id: '103-reset-password', url: '/reset-password#token=fixture-token', user: null, vps: ['mobile', 'desktop'],
    expect: ['text=ตั้งรหัสผ่านใหม่', 'input[type=password][required]', 'button:has-text("ยืนยันรหัสผ่านใหม่")'] },
  { id: '86-aff-accounts', url: '/affiliation/accounts', user: 'affiliation', vps: ['mobile', 'desktop'],
    act: async page => { await page.getByRole('button', { name: 'เปิดฟอร์ม' }).first().click(); },
    expect: ['text=รหัสโรงเรียน', 'text=ชื่อผู้ใช้', 'text=บัญชีที่สร้างล่าสุด', 'text=520341'] },
  { id: '87-aff-accounts-reset', url: '/affiliation/accounts', user: 'affiliation', vps: ['desktop'],
    act: async page => { await page.getByRole('button', { name: 'รีเซ็ตรหัส' }).first().click(); },
    expect: ['[role=dialog]', 'text=รหัสผ่านใหม่', 'text=ยืนยันรหัสผ่านใหม่'] },
  { id: '88-school-bulk-vehicles', url: '/school/bulk-vehicles', user: 'school', vps: ['mobile', 'desktop'],
    expect: ['text=ค้นหารถที่มีอยู่แล้วในระบบ', 'text=ทะเบียนรถ', 'text=หมวดอักษร', 'text=ประเภทรถ'] },
  { id: '89-driver-vehicle-reg', url: '/driver/vehicle-registration', user: 'driver', vps: ['mobile', 'desktop'],
    act: async page => { await page.getByRole('button', { name: /เพิ่มชื่อเด็ก/ }).first().click(); },
    expect: ['[role=radiogroup]', 'text=1. ชื่อเด็ก', 'text=2. โรงเรียน', 'text=3. ขึ้นรถรอบไหน'] },
  { id: '83-inspection-form', url: '/transport/inspections', user: 'transport', vps: ['mobile', 'desktop'],
    act: async page => {
      await page.getByRole('button', { name: 'บันทึกผลตรวจเดิม' }).first().click();
      await page.getByRole('combobox', { name: 'เลือกรถ' }).selectOption('__other__');
      await page.getByRole('textbox', { name: 'หมวดทะเบียน' }).fill('10');
      await page.getByRole('textbox', { name: 'หมายเลข' }).fill('3070');
      await page.getByText('10 3070 ลำปาง', { exact: true }).waitFor();
      await page.getByRole('textbox', { name: 'หมวดทะเบียน' }).fill('1กข');
      await page.getByText('1กข 3070 ลำปาง', { exact: true }).waitFor();
      await page.getByRole('textbox', { name: 'หมวดทะเบียน' }).fill('10');
    },
    expect: ['text=เลือกรถ', 'text=หมวดทะเบียน', 'text=10 3070 ลำปาง', 'text=ผลตรวจ', 'text=วันที่ตรวจ', 'text=หน้านี้เป็นบันทึกแบบเดิม'] },
  { id: '83a-inspection-vehicle-load-error', url: '/transport/inspections', user: 'transport', scenario: 'transport_vehicle_500', vps: ['desktop'],
    act: async page => {
      await page.getByRole('button', { name: 'บันทึกผลตรวจเดิม' }).first().click();
      const select = page.getByRole('combobox', { name: 'เลือกรถ' });
      if (!(await select.isDisabled())) throw new Error('vehicle select must be disabled after a load failure');
      if (await select.locator('option[value="__other__"]').count()) throw new Error('new vehicle option must be hidden after a load failure');
    },
    expect: ['text=โหลดรายชื่อรถไม่สำเร็จ', 'button:has-text("ลองใหม่")'] },
  { id: '83b-inspection-vehicle-load-retry', url: '/transport/inspections', user: 'transport', scenario: 'transport_vehicle_500', vps: ['desktop'],
    act: async page => {
      await page.getByRole('button', { name: 'บันทึกผลตรวจเดิม' }).first().click();
      await page.route('**/api/transport/vehicles*', route => route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ success: true, ...COMMON['/api/transport/vehicles'] }),
      }));
      await page.getByRole('button', { name: 'ลองใหม่' }).click();
      const select = page.getByRole('combobox', { name: 'เลือกรถ' });
      await select.locator('option[value="__other__"]').waitFor({ state: 'attached' });
      if (!(await select.isEnabled())) throw new Error('vehicle select must be enabled after retry succeeds');
      if (await page.getByText('โหลดรายชื่อรถไม่สำเร็จ').count()) throw new Error('load-error banner must clear after retry');
    },
    expect: ['option[value="__other__"]', 'text=กข-1111 ลำปาง'] },
  // ── ขั้นตอนที่เขียนข้อมูลจริงของขนส่ง — ทดสอบด้วย fixture ไม่แตะ production ──
  // 1) เลือกคำขอจากคิว  2) กด "เริ่มตรวจรถคันนี้"  3) ต้องได้รายการตรวจให้ลง
  { id: '84b-transport-start-inspection', url: '/transport/verification', user: 'transport', vps: ['desktop'],
    act: async page => {
      await page.getByText('กข-1111 ลำปาง').first().click();
      await page.getByRole('button', { name: /เริ่มตรวจรถคันนี้/ }).click();
      await page.waitForTimeout(700);
    },
    expect: ['text=ระบบเบรก', 'text=เข็มขัดนิรภัยครบทุกที่นั่ง', 'text=ประตูและทางออกฉุกเฉิน'] },
  // ทางถอยต้องมีจริง — เจ้าหน้าที่ที่กดเริ่มตรวจผิดคันต้องยกเลิกได้ และต้องมี
  // การยืนยันก่อน ไม่ใช่ลบทิ้งทันทีจากการกดพลาด
  { id: '84c-transport-abort-confirms', url: '/transport/verification', user: 'transport', vps: ['desktop'],
    act: async page => {
      await page.getByText('กข-1111 ลำปาง').first().click();
      await page.getByRole('button', { name: /เริ่มตรวจรถคันนี้/ }).click();
      await page.waitForTimeout(700);
      await page.getByRole('button', { name: /ยกเลิกการตรวจ/ }).click();
      await page.waitForTimeout(400);
    },
    expect: ['[role=alertdialog]', 'text=ยกเลิกการตรวจ'] },
  // ลงผล "ผ่านทั้งหมด" ต้องทำให้ครบทุกหัวข้อ ไม่ใช่บางส่วน
  { id: '84d-transport-pass-all', url: '/transport/verification', user: 'transport', vps: ['desktop'],
    act: async page => {
      await page.getByText('กข-1111 ลำปาง').first().click();
      await page.getByRole('button', { name: /เริ่มตรวจรถคันนี้/ }).click();
      await page.waitForTimeout(700);
      await page.getByRole('button', { name: /ผ่านทั้งหมด/ }).click();
      await page.waitForTimeout(400);
    },
    expect: ['text=ตรวจแล้ว 5/5 หัวข้อ'] },
  { id: '84-verification-queue', url: '/transport/verification', user: 'transport', vps: ['mobile', 'desktop'],
    expect: ['text=ค้นหาในคิวตรวจ'] },
  { id: '85-transport-dash', url: '/transport', user: 'transport', vps: ['mobile', 'desktop'],
    expect: ['[role=radiogroup]', 'text=ค้นหาทะเบียนรถ'] },
  { id: '72-term-settings',    url: '/admin/term-settings',   user: 'admin', vps: ['mobile', 'desktop'],
    // the add-term form only exists once opened
    act: async page => { await page.getByRole('button', { name: /เพิ่มภาคเรียน/ }).first().click(); },
    expect: ['input[type=date]', 'text=รหัสภาคเรียน', 'button:has-text("บันทึก")'] },
  { id: '73-vehicle-qr',       url: '/admin/vehicle-qr',      user: 'admin', vps: ['mobile', 'desktop'],
    expect: ['text=รหัสรถ', 'button:has-text("สร้าง/หมุน QR")'] },
  { id: '74-driver-integrity', url: '/admin/driver-integrity', user: 'admin', vps: ['mobile', 'desktop'],
    act: async page => { await page.getByRole('button', { name: /เครื่องมือจัดการคนขับ/ }).first().click(); },
    expect: ['[role=dialog]', 'select', 'text=รหัสผู้ใช้คนขับ', 'button:has-text("ตรวจสอบก่อนดำเนินการ")'] },
  { id: '75-geofences',        url: '/admin/geofences',       user: 'admin', vps: ['mobile', 'desktop'],
    act: async page => { await page.getByRole('button', { name: /เพิ่มจุด/ }).first().click(); },
    expect: ['text=ชื่อจุดเตือนภัย', 'text=ละติจูด', 'text=เหตุการณ์ล่าสุด'] },
  { id: '76-route-deviations', url: '/admin/route-deviations', user: 'admin', vps: ['mobile', 'desktop'],
    expect: ['[role=radiogroup]', 'text=เบี่ยงเส้นทาง'] },
  { id: '77-admin-pickup-mgmt', url: '/admin/pickup-points',  user: 'admin', vps: ['mobile', 'desktop'],
    act: async page => { await page.getByRole('button', { name: /เพิ่มกรณีพิเศษ/ }).first().click(); },
    expect: ['[role=dialog]', 'text=ทะเบียนรถ', 'text=ป้ายชื่อจุด', '[role=radiogroup]'] },
  { id: '77b-admin-pickup-check', url: '/admin/pickup-points', user: 'admin', vps: ['mobile', 'desktop'],
    act: async page => { await page.getByRole('button', { name: /พิกัดผิด/ }).first().click(); await page.waitForTimeout(600); },
    expect: ['text=ตรวจสอบจุดรับส่ง', 'text=อยู่นอกจังหวัดลำปาง', 'text=พิกัดเป็นศูนย์'] },
  { id: '78-admin-live-veh',   url: '/admin/live-vehicles',   user: 'admin', vps: ['mobile', 'desktop'],
    expect: ['[role=radiogroup]', 'text=ตรวจสอบตำแหน่งรถ'] },
  { id: '64-driver-pickup',     url: '/driver/pickup-map',   user: 'driver',      vps: ['mobile', 'desktop'] },
  { id: '65-school-pickup',     url: '/school/pickup-map',   user: 'school',      vps: ['mobile', 'desktop'] },
  // The editor is a modal: capture it OPEN, so its body is actually rendered.
  { id: '66-driver-pickup-edit', url: '/driver/pickup-map',  user: 'driver',      vps: ['mobile', 'desktop'],
    act: async page => { await page.getByRole('button', { name: /เพิ่ม/ }).first().click(); },
    expect: ['[role=dialog]', 'input[type=checkbox]', '[role=radiogroup]',
             'text=ป้ายชื่อจุด', 'text=หมายเหตุ', 'button:has-text("บันทึก")'] },
  { id: '67-school-pickup-edit', url: '/school/pickup-map',  user: 'school',      vps: ['mobile', 'desktop'],
    act: async page => { await page.getByRole('button', { name: /เพิ่มจุดรับส่ง/ }).first().click(); },
    // the school editor additionally picks the vehicle that scopes the pupils
    expect: ['[role=dialog]', 'select', '[role=radiogroup]',
             'text=ป้ายชื่อจุด', 'text=หมายเหตุ', 'button:has-text("บันทึก")'] },
  // School main account edits a point's name / coordinates (PUT /school/pickup-points/:id).
  { id: '67b-school-pickup-location', url: '/school/pickup-map', user: 'school', vps: ['mobile', 'desktop'],
    act: async page => { await page.getByRole('button', { name: 'แก้ชื่อ/ตำแหน่ง', exact: true }).first().click(); },
    expect: ['[role=dialog]', 'text=ป้ายชื่อจุด', 'input[type=number]', 'button:has-text("บันทึก")'] },
  // Owner decision 2026-11-13: grade teachers edit name/position of their own
  // grade's points too, and either account deletes with a confirm.
  { id: '67c-teacher-pickup-location', url: '/school/pickup-map', user: 'teacher', vps: ['mobile'],
    act: async page => { await page.getByRole('button', { name: 'แก้ชื่อ/ตำแหน่ง', exact: true }).first().click(); },
    expect: ['[role=dialog]', 'text=ป้ายชื่อจุด', 'input[type=number]', 'button:has-text("บันทึก")'] },
  { id: '67d-school-pickup-delete', url: '/school/pickup-map', user: 'school', vps: ['mobile'],
    act: async page => { await page.getByRole('button', { name: 'ลบ', exact: true }).first().click(); },
    expect: ['[role=alertdialog]', 'button:has-text("ลบจุดรับส่ง")'] },
  // School main account moves a teacher to another grade / disables it.
  { id: '33b-teacher-edit', url: '/school/teacher-accounts', user: 'school', vps: ['mobile', 'desktop'],
    act: async page => { await page.getByRole('button', { name: /แก้ไข \/ ย้ายชั้น/ }).first().click(); },
    expect: ['[role=dialog]', 'select', 'button:has-text("บันทึก")'] },
  { id: '33c-teacher-deleted', url: '/school/teacher-accounts', user: 'school', vps: ['mobile'],
    act: async page => { await page.getByRole('button', { name: /บัญชีที่ลบแล้ว/ }).first().click(); },
    expect: ['[role=dialog]', 'button:has-text("กู้คืน")'] },
  { id: '42-transport-pickup',  url: '/transport/pickup-map', user: 'transport',   vps: ['desktop'] },
  { id: '43-aff-pickup-map',    url: '/affiliation/pickup-map', user: 'affiliation', vps: ['desktop'] },
];

// รันเป็นสคริปต์เท่านั้น — ไฟล์นี้ถูก import โดย manual-screenshots.mjs เพื่อใช้
// fixtures ชุดเดียวกัน ถ้าไม่มีการ์ดนี้ การ import จะถ่ายภาพทั้ง 132 หน้าทันที
const IS_MAIN = process.argv[1]
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

export { USERS, VIEWPORTS, newPage, BASE };

if (IS_MAIN) await (async () => {
  const browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] });
  const report = [];

  for (const shot of SHOTS) {
    // --only accepts a comma-separated list, so one run can cover a batch
    if (ONLY && !ONLY.split(',').some(f => shot.id.includes(f.trim()))) continue;
    for (const vname of shot.vps) {
      const name = `${shot.id}-${vname}`;
      const user = shot.user ? USERS[shot.user] : { role: 'none' };
      const { ctx, page, errors, renderLoops } = await newPage(browser, user, VIEWPORTS[vname], shot.scenario || 'normal');
      let metrics = null, failed = null;
      try {
        await page.goto(BASE + shot.url, { waitUntil: 'networkidle', timeout: 25000 });
        await page.waitForTimeout(600);
        // A modal only exists once something opens it, so a page-load capture
        // cannot prove its body renders. `act` opens it first — this is how the
        // ChangePassword "FormField is not defined" class of bug (which the
        // build did not catch) gets caught.
        if (shot.act) {
          await shot.act(page);
          await page.waitForTimeout(500);
        }
        // A screenshot proves nothing on its own — a modal that failed to open
        // just looks like the page behind it. These selectors must be present,
        // so a missing runtime identifier fails the capture instead of quietly
        // producing a pretty picture of the wrong thing.
        for (const sel of shot.expect || []) {
          if (await page.locator(sel).count() === 0) {
            throw new Error(`expected on page but missing: ${sel}`);
          }
        }
        await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: false });
        metrics = await page.evaluate(MEASURE);
        // Reports are printed. DataTable renders a desktop <table> and a
        // mobile card list from one definition; the printed page must get the
        // table, not the cards. Assert that rather than assume the print
        // viewport lands above the md breakpoint.
        // A visible focus indicator is a WCAG 2.4.7 requirement, and it can be
        // lost silently: `.focus-ring:focus { outline: none }` and
        // `.focus-ring:focus-visible { outline: … }` have equal specificity, so
        // source order decides which wins. Tabbing once and reading the
        // computed outline turns that into a number instead of an assumption.
        metrics.focusRing = await (async () => {
          await page.keyboard.press('Tab');
          return page.evaluate(() => {
            const el = document.activeElement;
            if (!el || el === document.body) return { reached: false };
            const cs = getComputedStyle(el);
            const visible = cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0;
            return {
              reached: true,
              focusVisible: el.matches(':focus-visible'),
              hasFocusRingClass: el.classList.contains('focus-ring') || el.classList.contains('focus-ring-inverse'),
              outline: `${cs.outlineStyle} ${cs.outlineWidth}`,
              visible,
            };
          });
        })();

        if (shot.print) {
          metrics.screenTables = await page.evaluate(PRINT_MEASURE);
          await page.emulateMedia({ media: 'print' });
          metrics.print = await page.evaluate(PRINT_MEASURE);
          await page.emulateMedia({ media: 'screen' });
        }
      } catch (e) { failed = e.message.split('\n')[0]; }
      await ctx.close();

      const rec = { name, url: shot.url, role: shot.user || 'public',
                    scenario: shot.scenario || 'normal', metrics, errors, renderLoops, failed };
      report.push(rec);
      const flag = failed ? '✗' : (metrics?.overflowPx > 0 ? '⚠ overflow' : '✓');
      console.log(`${flag} ${name}${failed ? '  ' + failed : ''}` +
        (metrics ? `  overflow=${metrics.overflowPx}px tap<44=${metrics.smallTapTargets.length} err=${errors.length}` : ''));
    }
  }

  await browser.close();

  // A --only run must not clobber the rest of the report, or the before/after
  // comparison silently narrows to whatever was captured last.
  let merged = report;
  if (ONLY) {
    try {
      const prev = JSON.parse(readFileSync(`${OUT}/report.json`, 'utf8'));
      const fresh = new Set(report.map(r => r.name));
      merged = [...prev.filter(r => !fresh.has(r.name)), ...report]
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch { /* no previous report — write just this run */ }
  }
  writeFileSync(`${OUT}/report.json`, JSON.stringify(merged, null, 2));

  const overflow = report.filter(r => r.metrics?.overflowPx > 0);
  const withErr  = report.filter(r => r.errors.length);
  // Scenarios that fail calls on purpose log browser-level "Failed to load
  // resource" lines that are the fixture working, not the page misbehaving.
  const FAILS_BY_DESIGN = new Set(['error', 'driver_unlinked', 'aff_dash_partial_500', 'school_dash_partial_500', 'transport_vehicle_500']);
  const unexpectedErr = report.filter(r => r.errors.length && !FAILS_BY_DESIGN.has(r.scenario));
  const failed   = report.filter(r => r.failed);
  const looping  = report.filter(r => r.renderLoops?.length);
  const smallTargets = report.filter(r => r.metrics?.smallTapTargets?.length);
  const tinyInputs = report.filter(r => r.metrics?.tinyInputs?.length);
  const unnamedRegions = report.filter(r => r.metrics?.unnamedScrollRegions > 0);
  const invisibleFocus = report.filter(r => (
    r.metrics?.focusRing?.hasFocusRingClass && !r.metrics.focusRing.visible
  ));
  const lowContrast = report.filter(r => r.metrics?.contrast?.low?.length);
  // A capture that rendered text but graded none of it is not a pass. Without
  // this the contrast gate reports clean on a page whose backgrounds all defeat
  // the walk — the same false green npm audit and git produced elsewhere in
  // this pipeline.
  const contrastNotMeasured = report.filter(r => r.metrics && !r.failed
    && !(r.metrics.contrast?.checked > 0));
  console.log(`\n── ${TAG} summary ──`);
  console.log(`  captures: ${report.length}`);
  console.log(`  horizontal overflow: ${overflow.length}${overflow.length ? ' → ' + overflow.map(r => r.name).join(', ') : ''}`);
  console.log(`  console errors:      ${withErr.length} total · ${unexpectedErr.length} unexpected${unexpectedErr.length ? ' → ' + unexpectedErr.map(r => r.name).join(', ') : ''}`);
  console.log(`  failed captures:     ${failed.length}${failed.length ? ' → ' + failed.map(r => r.name).join(', ') : ''}`);
  console.log(`  render loops:        ${looping.length}${looping.length ? ' → ' + looping.map(r => r.name).join(', ') : ''}`);
  console.log(`  tap targets <44px:   ${smallTargets.length}${smallTargets.length ? ' → ' + smallTargets.map(r => r.name).join(', ') : ''}`);
  console.log(`  mobile inputs <16px: ${tinyInputs.length}${tinyInputs.length ? ' → ' + tinyInputs.map(r => r.name).join(', ') : ''}`);
  console.log(`  unnamed regions:     ${unnamedRegions.length}${unnamedRegions.length ? ' → ' + unnamedRegions.map(r => r.name).join(', ') : ''}`);
  console.log(`  invisible focus:     ${invisibleFocus.length}${invisibleFocus.length ? ' → ' + invisibleFocus.map(r => r.name).join(', ') : ''}`);
  console.log(`  text below 4.5:1:    ${lowContrast.length}${lowContrast.length ? ' → ' + lowContrast.map(r => r.name + '(' + r.metrics.contrast.low.length + ')').join(', ') : ''}`);
  console.log(`  contrast not graded: ${contrastNotMeasured.length}${contrastNotMeasured.length ? ' → ' + contrastNotMeasured.map(r => r.name).join(', ') : ''}`);
  console.log(`  → ${OUT}`);

  // The report is written before this point so failed runs still leave useful
  // evidence. Gate only this fresh run (not stale rows merged by --only).
  const gateFailures = [
    failed,
    overflow,
    unexpectedErr,
    looping,
    smallTargets,
    tinyInputs,
    unnamedRegions,
    invisibleFocus,
    lowContrast,
    contrastNotMeasured,
  ];
  if (gateFailures.some(rows => rows.length > 0)) process.exitCode = 1;
})();
