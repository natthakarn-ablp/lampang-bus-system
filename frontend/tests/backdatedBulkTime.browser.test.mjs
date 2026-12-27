import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
let server, browser, base;
before(async () => {
  server = await createServer({ root: fileURLToPath(new URL('../', import.meta.url)), server: { host: '127.0.0.1', port: 0 } });
  await server.listen(); base = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch({ headless: true, ...(process.env.TEST_BROWSER ? { executablePath: process.env.TEST_BROWSER } : {}) });
});
after(async () => { await browser?.close(); await server?.close(); });
for (const teacher of [true, false]) for (const session of ['morning', 'evening']) test(`past bulk ${teacher ? 'grade' : 'school'} ${session}`, async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  const page = await context.newPage(); page.setDefaultTimeout(10000);
  const writes = [], faults = [], network = [];
  page.on('pageerror', e => faults.push(e.message)); page.on('requestfailed', r => network.push(r.url()));
  await page.addInitScript(teacher => {
    localStorage.setItem('access_token', 'synthetic'); localStorage.setItem('features', '{}');
    localStorage.setItem('user', JSON.stringify({ id: 7, role: 'school', scope_id: 'TEST', display_name: 'ทดสอบ', ...(teacher ? { gradeScope: 'ป.4' } : {}) }));
  }, teacher);
  let selectedDate;
  await page.route(url => url.pathname.startsWith('/api/'), async route => {
    const url = new URL(route.request().url()); let data = {};
    if (url.pathname.endsWith('/backdated-attendance')) {
      selectedDate = url.searchParams.get('date');
      const stamp = new Date(`${selectedDate}T08:00:00+07:00`).toISOString();
      const pupils = [
        [1, '1', 'bus'], [2, '2', 'bus'], [3, '1', 'LEAVE'], [4, '1', 'SELF'], [5, '1', 'pending'],
      ].map(([id, room, kind]) => ({ id, name: `นักเรียนทดสอบ ${id}`, grade: 'ป.4', classroom: room,
        ...Object.fromEntries(['morning','evening'].map(round => [round, { enabled: true, done: kind === 'bus',
          leave: ['LEAVE','SELF'].includes(kind) ? kind : null,
          ...(kind === 'SELF' ? { self_id: 204, self_recorded_at: stamp, self_session: round } : {}),
          logs: kind === 'bus' ? [{ log_id: 100 + id, status: round === 'morning' ? 'CHECKED_OUT' : 'CHECKED_IN', checked_at: stamp, time: '08:00' }] : [],
        }])) }));
      data = { check_date: selectedDate, students: pupils, grade_scope: teacher ? 'ป.4' : null };
    }
    if (route.request().method() === 'PATCH') { writes.push(route.request().postDataJSON()); data = { updated: writes.at(-1).entries.length }; }
    await route.fulfill({ json: { success: true, data } });
  });
  try {
    await page.goto(`${base}/school/backdated-attendance`);
    await page.getByText('นักเรียนทดสอบ 1', { exact: true }).waitFor();
    const open = page.getByRole('button', { name: 'ปรับเวลาเช็กชื่อทั้งสายชั้น / ห้อง', exact: true });
    if (!teacher) { assert.equal(await open.isDisabled(), true); await page.getByLabel('สายชั้นที่ต้องการปรับเวลา').selectOption('ป.4'); }
    if (session === 'evening') await page.getByRole('radio', { name: 'รอบเย็น', exact: true }).click();
    await open.click(); const dialog = page.getByRole('alertdialog', { name: 'ปรับเวลาเช็กชื่อทั้งสายชั้น', exact: true });
    assert.match(await dialog.innerText(), /จะปรับ 3 รายการ/);
    await dialog.getByLabel('ห้องที่ต้องการปรับเวลา').selectOption({ label: 'ห้อง 1' });
    assert.match(await dialog.innerText(), /จะปรับ 2 รายการ/);
    const small = await dialog.locator('button,input,select').evaluateAll(nodes => nodes.filter(n => {const r = n.getBoundingClientRect(); return r.width > 0 && r.height < 44;}).length);
    assert.equal(small, 0); assert.equal(await page.getByLabel('วันที่', { exact: true }).isDisabled(), true);
    await dialog.getByLabel('เวลาใหม่ตามที่เกิดขึ้นจริง').fill(session === 'morning' ? '08:15' : '16:30');
    if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/backdated-dialog-${teacher ? 'grade' : 'school'}-${session}.png`, fullPage: true });
    await dialog.getByRole('button', { name: 'บันทึกเวลา 2 รายการ', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(writes.length, 1); assert.equal(writes[0].check_date, selectedDate); assert.equal(writes[0].session, session);
    assert.deepEqual(writes[0].entries.map(e => [e.kind,e.id]), [['bus',101],['self',204]]);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false); assert.deepEqual(faults, []);
    console.log(JSON.stringify({ teacher, session, environmentalNetwork: network }));
    if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/backdated-${teacher ? 'grade' : 'school'}-${session}.png`, fullPage: true });
  } finally { await context.close(); }
});

for (const teacher of [true, false]) test(`history boundaries and actions for ${teacher ? 'grade' : 'school'}`, async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const writes = [], faults = [];
  page.on('pageerror', e => faults.push(e.message));
  await page.clock.setFixedTime(new Date('2026-12-27T01:00:00+07:00'));
  await page.addInitScript(gradeTeacher => {
    localStorage.setItem('access_token', 'synthetic');
    localStorage.setItem('features', '{}');
    localStorage.setItem('user', JSON.stringify({ id: 7, role: 'school', scope_id: 'TEST',
      display_name: 'ทดสอบ', ...(gradeTeacher ? { gradeScope: 'ป.4' } : {}) }));
  }, teacher);
  await page.route(url => url.pathname.startsWith('/api/'), async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() !== 'GET' && url.pathname.includes('/school/')) writes.push(req.method());
    let data = {};
    if (url.pathname.endsWith('/backdated-attendance')) {
      const date = url.searchParams.get('date');
      const editable = date >= '2026-12-20' && date !== '2026-12-21';
      const morning = { enabled: true, done: true, time: '07:45',
        logs: [{ log_id: 101, status: 'CHECKED_IN', plate_no: 'TEST-BUS', time: '07:45', checked_at: `${date}T00:45:00Z` }] };
      const evening = { enabled: true, done: true, time: '16:10', logs: [] };
      const student = { id: 1, name: `ทดสอบ ${date}`, grade: 'ป.4', classroom: '1', morning, evening };
      const self = { enabled: true, done: false, leave: 'SELF', logs: [] };
      const noRide = { enabled: true, done: false, logs: [] };
      data = {
        check_date: date, max_days: 365, min_date: '2025-12-27', max_date: '2026-12-26',
        edit_max_days: 7, edit_min_date: '2026-12-20', can_edit: editable,
        students: date === '2025-12-28' ? [] : [
          student,
          { ...student, id: 2, name: 'ทดสอบเดินทางเอง', morning: self, evening: self },
          { ...student, id: 3, name: 'ทดสอบลา', morning: { ...noRide, leave: 'LEAVE' }, evening: { ...noRide, leave: 'LEAVE' } },
          ...(!editable ? [{ ...student, id: 5, name: 'ทดสอบขาดผลสรุป',
            morning: { ...morning, done: false, unconfirmed: true, logs: [{ log_id: 105, status: 'CHECKED_IN', time: '08:22' }] },
            evening: { ...noRide, enabled: false } }] : []),
          ...(editable ? [{ ...student, id: 4, name: 'ทดสอบยังไม่เช็ก', morning: noRide, evening: noRide }] : []),
        ],
      };
    }
    await route.fulfill({ json: { success: true, data } });
  });
  try {
    await page.goto(`${base}/school/backdated-attendance`);
    const field = page.getByLabel('วันที่', { exact: true });
    const bulk = page.getByRole('button', { name: 'ปรับเวลาเช็กชื่อทั้งสายชั้น / ห้อง' });
    const notice = page.getByText('ข้อมูลย้อนหลังสำหรับตรวจสอบเท่านั้น ไม่สามารถแก้ไขได้', { exact: true });
    async function select(date) {
      await field.fill(date);
      await page.getByText(`ทดสอบ ${date}`, { exact: true }).waitFor();
    }
    async function checkReadOnly() {
      await notice.waitFor();
      assert.equal(await page.getByRole('button', { name: /^(บันทึก|ยกเลิก|ปรับเวลา)/ }).count(), 0);
      assert.equal(await page.locator('[role=dialog],[role=alertdialog]').count(), 0);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    }
    await bulk.waitFor();
    assert.equal(await field.getAttribute('min'), '2025-12-27');
    assert.equal(await field.getAttribute('max'), '2026-12-26');
    await select('2026-12-20'); // day 7
    assert.equal(await notice.count(), 0);
    assert.ok(await page.getByRole('button', { name: /^บันทึก/ }).count() > 0);
    assert.equal(await page.getByRole('button', { name: 'ยกเลิก', exact: true }).count(), teacher ? 0 : 1);
    if (!teacher) await page.getByLabel('สายชั้นที่ต้องการปรับเวลา').selectOption('ป.4');
    assert.equal(await bulk.isEnabled(), true);
    await select('2026-12-19'); // day 8
    await checkReadOnly();
    assert.equal(await page.getByText('รับขึ้นรถ 07:45 น.', { exact: true }).count(), 1);
    assert.equal(await page.getByText(/TEST-BUS/).count(), 1);
    assert.equal(await page.getByText(/พบประวัติแต่ไม่มีผลสรุปประจำวัน/).count(), 1);
    assert.equal(await page.getByText(/พบการเช็กชื่อขึ้นรถ 1 คน/).count(), 1);
    assert.equal(await page.getByText('มาเอง', { exact: true }).count(), 1);
    assert.equal(await page.getByText('ลา', { exact: true }).count(), 1);
    await page.getByRole('radio', { name: 'รอบเย็น' }).click();
    await select('2025-12-27'); // day 365
    await checkReadOnly();
    assert.equal(await page.getByText('บันทึกแล้ว 16:10 น.', { exact: true }).count(), 1);
    assert.equal(await page.getByText('กลับเอง', { exact: true }).count(), 1);
    await field.fill('2025-12-28');
    await page.getByText('ไม่พบรายการย้อนหลังตามเงื่อนไขที่เลือก').waitFor();
    await checkReadOnly();
    assert.equal(await page.getByText('0/0 คน').count(), 0);
    await select('2026-12-21'); // explicit server denial even inside the window
    await checkReadOnly();
    await select('2026-12-20');
    await bulk.waitFor();
    assert.equal(await notice.count(), 0);
    assert.deepEqual(writes, []);
    assert.deepEqual(faults, []);
  } finally { await context.close(); }
});
