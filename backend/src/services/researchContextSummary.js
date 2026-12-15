'use strict';

const { toBangkokDate } = require('../utils/thaiTime');

function day(value, delta = 0) {
  return toBangkokDate(Date.parse(`${value}T00:00:00+07:00`) + delta * 86400000);
}

// Missing retained rows never become invented zero journeys or zero schools.
function weeklyCalendar(rows, { from, to, coverage }) {
  const date = new Date(`${from}T00:00:00Z`);
  const monday = day(from, -((date.getUTCDay() + 6) % 7));
  const found = new Map(rows.map(row => [`${row.week_start}:${row.session}`, row]));
  const result = [];
  for (let week = monday; week <= to; week = day(week, 7)) {
    const start = week < from ? from : week;
    const end = day(week, 6) > to ? to : day(week, 6);
    for (const session of ['morning', 'evening']) {
      const row = found.get(`${week}:${session}`);
      const item = row ? { ...row } : { week_start: week, session, bus: null, self: null, leave: null,
        conflict: null, schools_with_bus: null, schools_with_activity: null };
      const outsideBusSource = !coverage?.first_date || end < coverage.first_date || start > coverage.last_date;
      if (outsideBusSource && !item.bus) {
        item.bus = null;
        item.schools_with_bus = null;
        if (!item.conflict) item.conflict = null;
      }
      result.push({ ...item, period_from: start, period_to: end,
        record_state: !row ? 'NO_RETAINED_ROW' : outsideBusSource ? 'BUS_SOURCE_UNCONFIRMED' : 'OBSERVED_ROWS',
        historical_complete: false });
    }
  }
  return result;
}

module.exports = { weeklyCalendar };
