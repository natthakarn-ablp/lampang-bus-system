'use strict';

const express = require('express');
const request = require('supertest');
jest.mock('../src/middleware/auth', () => ({ authenticate: (req, res, next) => next() }));
const createRouter = require('../src/routes/researchContext.routes');
const { parseFilters, getResearchContext, TEST_SCHOOLS } = require('../src/services/researchContext.service');

const valid = { from: '2026-11-13', to: '2026-12-12' };
function database({ zero = false, vehicleRow = null, noWeekly = false } = {}) {
  const answers = [
    [{ id: 'AFF001', name: 'สังกัดตัวอย่าง', private_value: 'MUST_NOT_LEAVE' }],
    [{ total: zero ? 0 : '7', student_name: 'MUST_NOT_LEAVE' }],
    [{ total: zero ? 0 : '11', without_vehicle: 0, unavailable_vehicle: 1, vehicles: 2 }],
    [{ total: 2 }], [{ total: zero ? 0 : 8 }],
    zero || noWeekly ? [] : [{ week_start: '2026-11-09', session: 'morning', schools_with_activity: '2', schools_with_bus: '1',
      bus: '3', self: '2', leave_count: '1', conflict: '1', student_id: 'MUST_NOT_LEAVE' }],
    [{ first_date: zero ? null : '2026-11-13', last_date: zero ? null : '2026-12-11' }],
    [{ total: zero ? 0 : 1 }],
    zero ? [] : [{ case_type: 'SAFETY_CONCERN', status: 'SUBMITTED', total: '2', body: 'MUST_NOT_LEAVE' }],
    zero ? [] : [{ affiliation_id: 'AFF001', schools: 7, schools_with_students: 3, students: 11, without_vehicle: 0, vehicles: 2, school_name: 'MUST_NOT_LEAVE' }],
    zero ? [] : [vehicleRow || { type: 'รถตู้', insurance: 'DATE_NOT_EXPIRED', inspection: 'PASSED_NOT_EXPIRED', total: 2, plate_no: 'MUST_NOT_LEAVE' }],
    [{ first_date: zero ? null : '2026-11-02', last_date: zero ? null : '2026-12-11' }],
    [],
  ];
  return { query: jest.fn(async () => {
    const next = answers.shift();
    if (!next) throw new Error('Unexpected query');
    return [next];
  }) };
}

describe('research context filters', () => {
  test('defaults use kickoff and the Bangkok calendar date supplied by the clock', () => {
    expect(parseFilters({}, '2026-12-13')).toEqual({ from: '2026-09-22', to: '2026-12-13', affiliationId: null });
  });
  test.each([
    { from: '2026-02-30' }, { from: ['2026-11-13'] }, { from: '2026-09-21' },
    { from: '2026-12-13', to: '2026-12-12' }, { to: '9999-01-01' },
    { affiliation_id: { id: 'AFF001' } }, { affiliation_id: "AFF001' OR 1=1" },
    { cutoff: '2026-11-13' }, { school_id: 'SCH0001' },
  ])('rejects invalid or unsupported filters before reading data: %j', filters => {
    expect(() => parseFilters(filters, '2026-12-13')).toThrow();
  });
  test('bounds an inclusive 366-day range and rejects a larger range', () => {
    expect(parseFilters({ from: '2026-09-22', to: '2027-09-22' }, '2027-09-23')).toBeTruthy();
    expect(() => parseFilters({ from: '2026-09-22', to: '2027-09-23' }, '2027-09-23')).toThrow('366');
  });
});

describe('aggregate-only research preview', () => {
  test('normalizes numeric SQL strings, returns no raw rows, and never marks research ready', async () => {
    const db = database();
    const data = await getResearchContext(db, { ...valid, affiliationId: 'AFF001' });
    expect(data.current).toEqual({ schools: 7, students: 11, without_vehicle: 0, unavailable_vehicle: 1,
      vehicles: 2, driver_profiles: 2, parent_profiles: 8 });
    expect(data.attendance).toEqual({ bus: 3, self: 2, leave: 1, conflict: 1 });
    expect(data.formal_c4_ready).toBe(false);
    expect(data.cutoff_verified).toBe(false);
    expect(data.population_verified).toBe(false);
    expect(JSON.stringify(data)).not.toMatch(/MUST_NOT_LEAVE|student_id|student_name|user_id|body|new_value|baseline|version/);
    expect(db.query).toHaveBeenCalledTimes(13);
    expect(data.by_affiliation[0]).toEqual({ affiliation_id: 'AFF001', name: 'สังกัดตัวอย่าง', schools: 7, schools_with_students: 3, students: 11, without_vehicle: 0, vehicles: 2 });
    expect(data.vehicle_groups[0]).toEqual({ type: 'รถตู้', insurance: 'DATE_NOT_EXPIRED', inspection: 'PASSED_NOT_EXPIRED', total: 2 });
    expect(data.leave_coverage.first_date).toBe('2026-11-02');
    const vehicleSql = db.query.mock.calls[10][0];
    expect(vehicleSql).toContain('ROW_NUMBER() OVER');
    expect(vehicleSql).toContain('sh.rn = 1');
    expect(vehicleSql).toContain('CASE WHEN sh.vehicle_id IS NOT NULL THEN sh.expiry_date ELSE le.expiry_date END');
    expect(vehicleSql).not.toMatch(/owner_name|plate_no|detail/);
    for (const [sql] of db.query.mock.calls) expect(sql).toMatch(/^\s*(SELECT|WITH)\b/i);
    // Every pupil/school-derived query carries the scope values as bound args.
    for (const [, args] of db.query.mock.calls.slice(1, 12)) {
      expect(args).toContainEqual(TEST_SCHOOLS);
      expect(args).toContain('AFF001');
    }
    const weeklySql = db.query.mock.calls[5][0];
    expect(weeklySql).toContain('daily_status');
    expect(weeklySql).toContain('sl.cancelled = FALSE');
    expect(weeklySql).not.toContain('checkin_logs');
    // Timestamp ranges bind Bangkok midnight as epoch seconds, independent of session timezone.
    expect(db.query.mock.calls[7][1].slice(0, 2)).toEqual([
      Date.parse('2026-11-13T00:00:00+07:00') / 1000, Date.parse('2026-12-13T00:00:00+07:00') / 1000,
    ]);
  });
  test('keeps genuine zeros but leaves missing coverage unavailable', async () => {
    const data = await getResearchContext(database({ zero: true }), { ...valid, affiliationId: null });
    expect(data.current.schools).toBe(0);
    expect(data.weekly).toHaveLength(10);
    expect(data.weekly.every(row => row.bus === null && row.self === null && row.record_state === 'NO_RETAINED_ROW')).toBe(true);
    expect(data.status_coverage).toEqual({ first_date: null, last_date: null });
    expect(data.attendance).toEqual({ bus: null, self: 0, leave: 0, conflict: null });
    expect(data.formal_c4_ready).toBe(false);
  });
  test('unknown affiliation stops after the registry lookup', async () => {
    const db = database();
    await expect(getResearchContext(db, { ...valid, affiliationId: 'UNKNOWN' })).rejects.toThrow('ไม่พบสังกัด');
    expect(db.query).toHaveBeenCalledTimes(1);
  });
  test('does not leak arbitrary vehicle text or assume unfamiliar insurance/inspection codes', async () => {
    const data = await getResearchContext(database({ vehicleRow: { type: 'MUST_NOT_LEAVE',
      insurance: 'MUST_NOT_LEAVE', inspection: 'MUST_NOT_LEAVE', total: '2' } }), { ...valid, affiliationId: null });
    expect(data.vehicle_groups).toEqual([{ type: 'UNCLASSIFIED', insurance: 'UNKNOWN', inspection: 'UNKNOWN', total: 2 }]);
    expect(JSON.stringify(data)).not.toContain('MUST_NOT_LEAVE');
  });
  test('a selected period before the retained BUS source is unknown rather than zero', async () => {
    const data = await getResearchContext(database({ noWeekly: true }), { from: '2026-09-22', to: '2026-10-01', affiliationId: null });
    expect(data.attendance.bus).toBeNull();
    expect(data.attendance.conflict).toBeNull();
    expect(data.weekly.every(row => row.bus === null && row.record_state === 'NO_RETAINED_ROW')).toBe(true);
    expect(data.weekly[0].period_from).toBe('2026-09-22');
    expect(data.weekly.at(-1).period_to).toBe('2026-10-01');
  });
  test('missing aggregate input and SQL failure are errors, never plausible zero results', async () => {
    const db = database();
    db.query.mockImplementationOnce(async () => [[{ id: 'AFF001', name: 'สังกัด' }]])
      .mockImplementationOnce(async () => [[]]);
    await expect(getResearchContext(db, { ...valid, affiliationId: null })).rejects.toThrow('Missing aggregate');
    await expect(getResearchContext({ query: jest.fn().mockRejectedValue(new Error('database unavailable')) }, valid))
      .rejects.toThrow('database unavailable');
  });
});

describe('admin-only endpoint', () => {
  function app(db, role) {
    const server = express();
    server.use((req, res, next) => { if (role) req.user = { role }; next(); });
    server.use('/api/admin/research-context', createRouter(db));
    server.use((err, req, res, next) => res.status(500).json({ message: 'อ่านข้อมูลไม่สำเร็จ' }));
    return server;
  }
  test.each([undefined, 'school', 'affiliation', 'province', 'transport', 'driver', 'parent'])('blocks %s without reading the database', async role => {
    const db = database();
    const res = await request(app(db, role)).get('/api/admin/research-context');
    expect(res.status).toBe(role ? 403 : 401);
    expect(db.query).not.toHaveBeenCalled();
  });
  test('admin may read aggregate preview but cannot create snapshots or write via this endpoint', async () => {
    const db = database();
    const server = app(db, 'admin');
    const res = await request(server).get('/api/admin/research-context').query(valid);
    expect(res.status).toBe(200);
    expect(res.body.data.formal_c4_ready).toBe(false);
    db.query.mockClear();
    expect((await request(server).post('/api/admin/research-context').send({ is_baseline: true })).status).toBe(404);
    expect(db.query).not.toHaveBeenCalled();
  });
  test('bad filters cannot reach the database and query failures are not an empty success', async () => {
    const db = database();
    expect((await request(app(db, 'admin')).get('/api/admin/research-context?cutoff=2026-12-12')).status).toBe(400);
    expect(db.query).not.toHaveBeenCalled();
    db.query.mockRejectedValue(new Error('private database failure'));
    const res = await request(app(db, 'admin')).get('/api/admin/research-context').query(valid);
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('private database failure');
  });
});
