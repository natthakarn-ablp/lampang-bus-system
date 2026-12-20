'use strict';

const { PILOT_ROSTER, getPilotSchoolContext } = require('../src/services/researchPilotSchools.service');
const filters = { from: '2026-09-22', to: '2026-12-20', affiliationId: null };
const active = (index, extra = {}) => ({ id: PILOT_ROSTER[index].id, name: PILOT_ROSTER[index].listed_name,
  affiliation_id: 'AFF001', affiliation_name: 'สังกัดตัวอย่าง', is_deleted: 0, students: '0', vehicles: 0, ...extra });
const database = rows => ({ query: jest.fn().mockResolvedValue([rows]) });

test('uses exactly the requested23 unique school codes and retains six unresolved name pairs', () => {
  expect(PILOT_ROSTER).toHaveLength(23);
  expect(new Set(PILOT_ROSTER.map(row => row.id)).size).toBe(23);
  expect(PILOT_ROSTER.filter(row => row.name_confirmation_pending)).toHaveLength(6);
  expect(PILOT_ROSTER[0].id).toBe('SCH0001');
  expect(PILOT_ROSTER.some(row => ['1052500048', '52010089'].includes(row.id))).toBe(false);
});

test('distinguishes retained BUS, old BUS history, SELF/LEAVE, no record and unavailable registry', async () => {
  const db = database([
    active(0, { students: '10', vehicles: '2', last_retained_bus: '2026-12-18', last_bus_activity: '2026-12-18' }),
    active(1, { last_bus_activity: '2026-11-12' }), active(2, { last_self_leave: '2026-12-18' }), active(3),
    active(4, { is_deleted: 1, students: 99, vehicles: 99, last_bus_activity: '2026-12-18' }),
  ]);
  const r = await getPilotSchoolContext(db, filters);
  expect(r.rows.slice(0, 6).map(row => row.attendance_state)).toEqual([
    'RETAINED_BUS', 'BUS_HISTORY', 'SELF_LEAVE_ONLY', 'NO_RECORD_FOUND', 'UNVERIFIED', 'UNVERIFIED',
  ]);
  expect(r.rows[3]).toMatchObject({ students: 0, vehicles: 0, registry_state: 'ACTIVE' });
  expect(r.rows[4]).toMatchObject({ students: null, vehicles: null, registry_state: 'DELETED', last_bus_activity: null });
  expect(r.rows[5]).toMatchObject({ students: null, vehicles: null, registry_state: 'NOT_FOUND' });
  expect(r.official_registry_verified).toBe(false);
  const [sql, args] = db.query.mock.calls[0];
  expect(sql).toMatch(/^WITH\b/);
  expect(sql).toContain('checkin_logs_archive');
  expect(sql).toContain('sl.cancelled = FALSE');
  expect(sql).not.toMatch(/student_name|owner_name|phone|line_user_id|checked_by|cid_hash/);
  expect(args.slice(1, 9)).toEqual(Array(4).fill([filters.from, filters.to]).flat());
  expect(args[0]).toEqual(PILOT_ROSTER.map(row => row.id));
});

test('new name discrepancies and previously unresolved names stay pending without raw personal fields', async () => {
  const r = await getPilotSchoolContext(database([
    active(0, { name: 'ชื่อโรงเรียนเปลี่ยนในระบบ', student_name: 'MUST_NOT_LEAVE', phone: 'MUST_NOT_LEAVE' }),
    active(2),
  ]), filters);
  expect(r.rows[0].name_confirmation_pending).toBe(true);
  expect(r.rows[2].name_confirmation_pending).toBe(true);
  expect(JSON.stringify(r)).not.toMatch(/MUST_NOT_LEAVE|student_name|phone/);
});

test('affiliation filter limits rows but never recertifies or shrinks the source roster', async () => {
  const r = await getPilotSchoolContext(database([active(0), active(1, { affiliation_id: 'AFF002' })]), { ...filters, affiliationId: 'AFF002' });
  expect(r.roster_size).toBe(23);
  expect(r.rows).toHaveLength(1);
  expect(r.rows[0].id).toBe(PILOT_ROSTER[1].id);
  expect(r.official_registry_verified).toBe(false);
});

test('query failure or a missing aggregate is never replaced by a plausible zero', async () => {
  await expect(getPilotSchoolContext(database([active(0, { students: undefined })]), filters)).rejects.toThrow('Invalid pilot aggregate');
  await expect(getPilotSchoolContext({ query: jest.fn().mockRejectedValue(Error('offline')) }, filters)).rejects.toThrow('offline');
});
