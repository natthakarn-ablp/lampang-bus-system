import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { newPage, USERS, VIEWPORTS, BASE } from '../../scripts/ui-redesign/capture.mjs';
import { researchContextFixture } from './fixtures/researchContext.mjs';

test('research view stays aggregate-only, applies explicit filters, and makes no research writes', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    for (const viewport of [VIEWPORTS.mobile, VIEWPORTS.desktop]) {
      const { ctx, page, errors } = await newPage(browser, USERS.admin, viewport, 'normal');
      const reads = []; const writes = [];
      page.on('request', req => {
        if (new URL(req.url()).pathname.includes('/api/admin/research-context')) reads.push(req.url());
        if (/\/api\/admin\/(research|snapshots)/.test(req.url()) && req.method() !== 'GET') writes.push(req.url());
      });
      await page.goto(`${BASE}/admin/research`);
      await page.getByRole('heading', { name: 'ข้อมูลประกอบงานวิจัย', exact: true }).waitFor();
      await page.getByText('230 ระเบียน').first().waitFor({ state: 'attached' });
      assert.equal(await page.getByText('อัปเดตระบบ', { exact: false }).count(), 0);
      assert.equal(await page.getByRole('button', { name: /บันทึก snapshot|สร้าง baseline|JSON|CSV|Excel/i }).count(), 0);
      assert.equal(await page.getByText('รายการนักเรียน–วัน–รอบ แยกสถานะ', { exact: true }).count() > 0, true);
      assert.equal(await page.getByRole('button', { name: 'ปกปิดค่าน้อยกว่า 5: เปิด', exact: true }).getAttribute('aria-pressed'), 'true');
      await page.getByRole('heading', { name: 'กลุ่มตามงานวิจัยที่ยังรอทะเบียนรับรอง', exact: true }).waitFor();
      await page.getByRole('heading', { name: 'รถตามข้อมูลที่บันทึกในระบบ — ค4 ข้อ 3', exact: true }).waitFor();
      assert.equal(await page.getByText('รอเทียบทะเบียนทางการและรับรองการจับคู่สังกัด — ยังไม่ระบุจำนวน', { exact: true }).count(), 6);
      assert.equal(await page.getByText('ความปลอดภัย', { exact: true }).count(), 0);
      await page.getByRole('heading', { name: 'โรงเรียนนำร่อง 23 แห่งตามบัญชีที่ใช้ตรวจ', exact: true }).waitFor();
      assert.equal(await page.getByText('รอยืนยันชื่อ', { exact: true }).count() > 0, true);
      assert.equal(await page.getByText('พบประวัติขึ้นรถ', { exact: true }).count() > 0, true);
      assert.equal(reads.length, 1);
      await page.getByLabel('สังกัดในทะเบียนระบบ', { exact: true }).selectOption('AFF002');
      assert.equal(reads.length, 1, 'changing a filter must not claim it was applied');
      await page.getByText('เปลี่ยนตัวกรองแล้ว', { exact: false }).waitFor();
      const filtered = page.waitForResponse(res => res.url().includes('affiliation_id=AFF002'));
      await page.getByRole('button', { name: 'ดูข้อมูล', exact: true }).click();
      await filtered;
      assert.equal(new URL(reads.at(-1)).searchParams.get('affiliation_id'), 'AFF002');
      await page.getByRole('button', { name: 'ดูข้อมูล', exact: true }).waitFor();
      await page.getByText('ไม่พบรายการนำร่องในสังกัดที่เลือก', { exact: true }).waitFor();
      assert.deepEqual(writes, []);
      assert.deepEqual(errors, []);
      await ctx.close();
    }
  } finally { await browser.close(); }
});

test('empty, incomplete, and failed previews stay distinct and retry works', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const { ctx, page } = await newPage(browser, USERS.admin, VIEWPORTS.mobile, 'normal');
    let mode = 'failure';
    await page.route('**/api/admin/research-context?*', route => {
      if (mode === 'failure') return route.fulfill({ status: 503, json: { message: 'ข้อมูลไม่พร้อมชั่วคราว' } });
      if (mode === 'incomplete') return route.fulfill({ json: { success: true, data: {} } });
      const data = researchContextFixture();
      data.weekly = []; data.status_coverage = { first_date: null, last_date: null };
      data.by_affiliation = []; data.vehicle_groups = [];
      data.leave_coverage = { first_date: null, last_date: null };
      data.attendance = { bus: null, self: 0, leave: 0, conflict: null };
      data.current = Object.fromEntries(Object.keys(data.current).map(key => [key, 0]));
      data.emergencies.linked_vehicle_total = 0;
      data.participation = { total: 0, groups: [] };
      return route.fulfill({ json: { success: true, data } });
    });
    await page.goto(`${BASE}/admin/research-export`);
    await page.getByText('ข้อมูลไม่พร้อมชั่วคราว', { exact: true }).waitFor();
    assert.equal(await page.getByText('0 ระเบียนโรงเรียน', { exact: false }).count(), 0);
    mode = 'incomplete';
    await page.getByRole('button', { name: /ลองใหม่/ }).click();
    await page.getByText('ข้อมูลรวมไม่ครบหรือโหลดไม่สำเร็จ กรุณาลองใหม่', { exact: true }).waitFor();
    mode = 'empty';
    await page.getByRole('button', { name: /ลองใหม่/ }).click();
    await page.getByText('ไม่พบสถานะที่เก็บอยู่ในช่วงนี้', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'ปกปิดค่าน้อยกว่า 5: เปิด', exact: true }).click();
    assert.equal(await page.getByText('0 ระเบียนโรงเรียน', { exact: false }).count() > 0, true);
    assert.equal(await page.getByText('ขึ้นรถ ยังยืนยันไม่ได้', { exact: false }).count() > 0, true);
    await ctx.close();
  } finally { await browser.close(); }
});

test('school login cannot enter the admin research route or request its data', async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const { ctx, page } = await newPage(browser, USERS.school, VIEWPORTS.mobile, 'normal');
    const reads = [];
    page.on('request', req => { if (req.url().includes('/api/admin/research-context')) reads.push(req.url()); });
    await page.goto(`${BASE}/admin/research`);
    await page.getByRole('heading', { name: 'ไม่มีสิทธิ์เข้าถึง', exact: true }).waitFor();
    assert.deepEqual(reads, []);
    await ctx.close();
  } finally { await browser.close(); }
});
