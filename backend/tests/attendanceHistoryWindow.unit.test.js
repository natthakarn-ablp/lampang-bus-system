'use strict';

const {
  assertBackdateWindow, backdateWindow, getBackdatedRoster,
} = require('../src/services/backdatedAttendance.service');

// Midnight 1 March in Bangkok, immediately after leap day.
const now = new Date('2024-02-29T17:00:00Z');
const get = (pool, checkDate, gradeFilter = null) =>
  getBackdatedRoster(pool, { schoolId: 'TEST', checkDate, gradeFilter, now });

test('Bangkok calendar boundaries move together across midnight and leap day', () => {
  expect(backdateWindow(new Date(now.getTime() - 1))).toMatchObject({
    min_date: '2023-03-01', max_date: '2024-02-28', edit_min_date: '2024-02-22',
  });
  expect(backdateWindow(now)).toEqual({
    min_date: '2023-03-02', max_date: '2024-02-29', max_days: 365,
    edit_min_date: '2024-02-23', edit_max_days: 7,
  });
  expect(assertBackdateWindow('2024-02-23', now)).toBe('2024-02-23');
  expect(() => assertBackdateWindow('2024-02-22', now, { maxDays: 365, allowToday: true }))
    .toThrow(expect.objectContaining({ code: 'OUTSIDE_BACKDATE_WINDOW' }));
});

test.each([null, 'ป.4'])('same history limits for scope %s, no SQL on invalid dates', async grade => {
  const pool = { query: jest.fn().mockResolvedValue([[]]) };
  for (const date of ['2023-03-01', '2024-03-01', '2024-03-02', '2024-02-30', 'invalid']) {
    await expect(get(pool, date, grade)).rejects.toMatchObject({ statusCode: 400 });
  }
  expect(pool.query).not.toHaveBeenCalled();
  for (const [date, editable] of [['2023-03-02', false], ['2024-02-22', false], ['2024-02-23', true]]) {
    await expect(get(pool, date, grade)).resolves.toMatchObject({
      can_edit: editable, check_date: date, grade_scope: grade, students: [],
    });
    const [sql, args] = pool.query.mock.lastCall;
    expect(sql).toMatch(/s.school_id = \? AND s.is_deleted = FALSE/);
    expect(sql.includes('s.grade IN (?)')).toBe(Boolean(grade));
    expect(args.slice(0, 2)).toEqual([date, 'TEST']);
    if (grade) expect(args[2]).toContain(grade);
    expect((sql.match(/\?/g) || []).length).toBe(args.length);
  }
});

test('history respects summary, time, trip plate, leave snapshots and cancellations', async () => {
  const stamp = '2024-02-22T00:45:00Z';
  const students = [
    { id: 1, summary_student_id: 1, morning_done: 1, morning_ts: stamp, morning_enabled: 0 },
    { id: 2, morning_enabled: 1, evening_enabled: 0 },
    { id: 3 }, { id: 4 }, { id: 5, summary_student_id: 5, morning_done: 0 },
    { id: 6, summary_student_id: 6, evening_done: 1, evening_ts: '2024-02-22T09:20:00Z' },
  ];
  const event = { session: 'morning', status: 'CHECKED_IN', checked_at: stamp };
  const logs = [
    { ...event, id: 1, student_id: 1, plate_no: 'TEST-TRIP' },
    { ...event, id: 2, student_id: 3 },
    { ...event, id: 3, student_id: 3, status: 'CANCELLED' },
    { ...event, id: 4, student_id: 4 },
    { ...event, id: 5, student_id: 5 },
  ];
  const leaves = [
    { student_id: 1, session: 'evening', attendance_kind: 'SELF', evening_enabled_snapshot: 1 },
    { student_id: 2, session: 'both', attendance_kind: 'LEAVE',
      morning_enabled_snapshot: 0, evening_enabled_snapshot: 1 },
  ];
  const pool = { query: jest.fn().mockResolvedValueOnce([students])
    .mockResolvedValueOnce([logs]).mockResolvedValueOnce([leaves]) };
  const result = await get(pool, '2024-02-22');
  expect(result.students.map(s => s.id)).toEqual([1, 2, 4, 6]);
  const [bus, leave, unconfirmed, restored] = result.students;
  expect(bus.morning).toMatchObject({ enabled: true, done: true, time: '07:45' });
  expect(bus.morning.logs[0].plate_no).toBe('TEST-TRIP');
  expect(bus.evening.leave).toBe('SELF');
  expect(bus.evening).not.toHaveProperty('self_id');
  expect(leave.morning.enabled).toBe(false);
  expect(leave.evening).toMatchObject({ enabled: true, leave: 'LEAVE' });
  expect(unconfirmed.morning).toMatchObject({ done: false, unconfirmed: true });
  expect(restored.evening).toMatchObject({ done: true, time: '16:20', logs: [] });
  for (const [sql] of pool.query.mock.calls) expect(sql).toMatch(/^SELECT /);
});
