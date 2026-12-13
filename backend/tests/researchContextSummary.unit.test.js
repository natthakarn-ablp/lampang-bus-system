'use strict';

const { weeklyCalendar } = require('../src/services/researchContextSummary');

test('includes all selected weeks and morning before evening without inventing zeros', () => {
  const rows = weeklyCalendar([], { from: '2026-09-22', to: '2026-10-04', coverage: null });
  expect(rows.map(row => `${row.week_start}:${row.session}`)).toEqual([
    '2026-09-21:morning', '2026-09-21:evening', '2026-09-28:morning', '2026-09-28:evening',
  ]);
  expect(rows[0].period_from).toBe('2026-09-22');
  expect(rows.at(-1).period_to).toBe('2026-10-04');
  expect(rows.every(row => row.bus === null && row.self === null && !row.historical_complete)).toBe(true);
});

test('earlier SELF/LEAVE rows do not invent a zero BUS or a zero conflict before BUS observations', () => {
  const rows = weeklyCalendar([{ week_start: '2026-11-02', session: 'morning', bus: 0, self: 8,
    leave: 11, conflict: 0, schools_with_bus: 0, schools_with_activity: 1 }],
  { from: '2026-11-02', to: '2026-11-15', coverage: { first_date: '2026-11-13', last_date: '2026-11-14' } });
  expect(rows[0]).toMatchObject({ bus: null, self: 8, leave: 11, conflict: null, schools_with_bus: null,
    record_state: 'BUS_SOURCE_UNCONFIRMED' });
  expect(rows[2].bus).toBeNull();
});

test('keeps actual observed nonzero journeys and conflicts while never claiming complete history', () => {
  const [row] = weeklyCalendar([{ week_start: '2026-12-07', session: 'morning', bus: 9, self: 0,
    leave: 2, conflict: 1, schools_with_bus: 2 }],
  { from: '2026-12-09', to: '2026-12-11', coverage: { first_date: '2026-11-13', last_date: '2026-12-11' } });
  expect(row).toMatchObject({ bus: 9, self: 0, leave: 2, conflict: 1, period_from: '2026-12-09',
    period_to: '2026-12-11', record_state: 'OBSERVED_ROWS', historical_complete: false });
});
