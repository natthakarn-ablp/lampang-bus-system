'use strict';

jest.mock('../src/config/database', () => ({ pool: { query: jest.fn() } }));
jest.mock('../src/utils/audit', () => ({ logAudit: jest.fn() }));

const { pool } = require('../src/config/database');
const { logAudit } = require('../src/utils/audit');
const { voidCheckin } = require('../src/services/checkin.service');
const { cancelLeaveBySchool } = require('../src/services/leave.service');

// Bangkok is already on the 27th. A mysql2 DATE for the 20th is still
// the 19th in UTC, so the cutoff must use Bangkok calendar days.
const today = '2026-12-27';
const day7 = new Date('2026-12-19T17:00:00Z');
const day8 = '2026-12-19';
const expired = { statusCode: 400, code: 'OUTSIDE_BACKDATE_WINDOW' };

beforeEach(() => {
  jest.useFakeTimers().setSystemTime(new Date('2026-12-26T17:01:00Z'));
  jest.clearAllMocks();
  pool.query.mockReset();
});
afterEach(() => jest.useRealTimers());

describe('voidCheckin uses the stored attendance day', () => {
  function fixture(day, schoolId = 'SCH1') {
    const conn = {
      beginTransaction: jest.fn(), commit: jest.fn(), rollback: jest.fn(), release: jest.fn(),
      query: jest.fn(async sql => {
        if (/FROM checkin_logs\s+WHERE id = \?\s+FOR UPDATE/.test(sql)) {
          return [[{ id: 1, student_id: 2, vehicle_id: 'V1', session: 'morning', status: 'CHECKED_OUT', check_date: day }]];
        }
        if (sql.includes('FROM students')) return [[{ school_id: schoolId }]];
        if (sql.includes('INSERT INTO checkin_logs')) return [{ insertId: 33 }];
        if (sql.includes('UPDATE daily_status')) return [{ affectedRows: 1 }];
        return [[]];
      }),
    };
    const cancel = (userRole = 'school', scope = { kind: 'school', schoolId: 'SCH1' }) =>
      voidCheckin({ getConnection: async () => conn }, { userId: 7, logId: 1, reason: 'test', userRole, scope });
    return { conn, cancel };
  }

  test('day 8 rejects the void with no compensating write or audit', async () => {
    const { conn, cancel } = fixture(day8);
    await expect(cancel()).rejects.toMatchObject(expired);
    expect(conn.query.mock.calls.some(([sql]) => /^\s*(INSERT|UPDATE)/.test(sql))).toBe(false);
    expect(logAudit).not.toHaveBeenCalled();
    expect(conn.rollback).toHaveBeenCalledTimes(1);
    expect(conn.release).toHaveBeenCalledTimes(1);
  });

  test('a different school receives 404 before date validation', async () => {
    await expect(fixture(day8, 'SCH2').cancel()).rejects.toMatchObject({ statusCode: 404 });
  });

  test.each([today, day7])('school may still void %s', async day => {
    const { conn, cancel } = fixture(day);
    await expect(cancel()).resolves.toMatchObject({ status: 'CANCELLED' });
    expect(conn.commit).toHaveBeenCalledTimes(1);
    expect(logAudit).toHaveBeenCalledTimes(1);
  });

  test('admin acting in school scope and driver with own vehicle keep their existing rules', async () => {
    await expect(fixture(day8).cancel('admin')).resolves.toMatchObject({ status: 'CANCELLED' });
    await expect(fixture(day8).cancel('driver', { kind: 'driver', vehicleId: 'V1' }))
      .resolves.toMatchObject({ status: 'CANCELLED' });
  });
});

describe('cancelLeaveBySchool respects both the date and the original role restrictions', () => {
  function cancel(day, options) {
    pool.query.mockResolvedValueOnce([[{ id: 1, grade: 'ป.4', session: 'morning', reported_by: 7, leave_date: day }]])
      .mockResolvedValueOnce([{ affectedRows: 1 }]);
    return cancelLeaveBySchool(1, 7, 'SCH1', options);
  }

  test('day 8 is read-only for school', async () => {
    await expect(cancel(day8)).rejects.toMatchObject(expired);
    expect(pool.query).toHaveBeenCalledTimes(1);
    expect(logAudit).not.toHaveBeenCalled();
  });

  test.each([today, day7, '2026-12-28'])('school can cancel leave on %s', async day => {
    await expect(cancel(day)).resolves.toMatchObject({ cancelled: true });
    expect(logAudit).toHaveBeenCalledTimes(1);
  });

  test('grade teacher still cannot cancel yesterday’s leave', async () => {
    await expect(cancel('2026-12-26', { gradeScope: 'ป.4' })).rejects.toMatchObject({ statusCode: 403 });
    expect(pool.query).toHaveBeenCalledTimes(1);
  });

  test('admin acting in school scope keeps existing permissions', async () => {
    await expect(cancel(day8, { userRole: 'admin' })).resolves.toMatchObject({ cancelled: true });
  });
});
