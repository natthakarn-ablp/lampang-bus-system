import test from 'node:test';
import assert from 'node:assert/strict';
import { c4Rows, displayCount, researchCount, readResearchPreview, RESEARCH_START, RESEARCH_AFFILIATIONS, USAGE_LEVELS } from '../src/utils/researchContextView.mjs';
import { researchContextFixture } from './fixtures/researchContext.mjs';

test('incomplete success responses are not rendered as a blank or zero dataset', () => {
  for (const value of [null, {}, { current: {} }, { ...researchContextFixture(), weekly: null }]) {
    assert.throws(() => readResearchPreview(value), /ไม่ครบ/);
  }
  assert.equal(readResearchPreview(researchContextFixture()).formal_c4_ready, false);
});

test('zero is real data; absent or malformed counts are not zero', () => {
  assert.equal(displayCount(0), '0');
  for (const value of [null, undefined, '', '0', NaN, -1]) assert.equal(displayCount(value), 'ยังยืนยันไม่ได้');
});

test('keeps the nine C4 items and the approved distinctions', () => {
  const rows = c4Rows({ current: { schools: 0, driver_profiles: 2 }, attendance: { bus: 3, self: 1, leave: 2, conflict: 1 } });
  assert.deepEqual(rows.map(row => row.id), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.match(rows[0].value, /0 ระเบียน/);
  assert.match(rows[1].value, /ยังยืนยันไม่ได้/);
  assert.match(rows[3].note, /ไม่ใช่จำนวนบุคคล/);
  assert.match(rows[4].title, /ขึ้น–ลงรถ/);
  assert.match(rows[5].value, /ขึ้นรถ 3.*มาเอง\/กลับเอง 1.*ลา 2.*ขัดกัน 1/);
  assert.match(rows[6].note, /ไม่อ่านรายละเอียด/);
  assert.match(rows[7].note, /ไม่ส่งรายชื่อ/);
  assert.equal(RESEARCH_START, '2026-09-22');
});

test('suppresses every numeric cell below five without converting missing values to low counts', () => {
  for (const n of [0, 1, 2, 3, 4]) assert.equal(researchCount(n), 'น้อยกว่า 5');
  assert.equal(researchCount(5), '5');
  assert.equal(researchCount(null), 'ยังยืนยันไม่ได้');
  assert.equal(researchCount('1'), 'ยังยืนยันไม่ได้');
  assert.equal(researchCount(0, false), '0');
  const rows = c4Rows(researchContextFixture(), { suppressSmall: true });
  assert.match(rows[5].value, /ลา น้อยกว่า 5/);
  assert.equal(rows[0].readiness, 'รอทะเบียน');
});

test('keeps research groups and usage definitions separate from unapproved system mappings', () => {
  assert.equal(RESEARCH_AFFILIATIONS.length, 6);
  assert.ok(RESEARCH_AFFILIATIONS.includes('อปท.'));
  assert.ok(RESEARCH_AFFILIATIONS.includes('เอกชน'));
  assert.equal(USAGE_LEVELS.length, 3);
  const fixture = researchContextFixture();
  assert.equal('population' in fixture, false);
  assert.equal(fixture.pilot_schools.roster_size, 23);
  assert.equal(fixture.pilot_schools.official_registry_verified, false);
});
