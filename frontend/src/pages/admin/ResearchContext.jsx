import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { FlaskConical } from 'lucide-react';
import api from '../../api/axios';
import PageHeader from '../../components/PageHeader';
import LoadingState from '../../components/LoadingState';
import ErrorState from '../../components/ErrorState';
import { AppCard, AlertBanner, DataTable, FormField, SectionTitle, StatusBadge } from '../../components/ui';
import { c4Rows, displayCount, readResearchPreview, RESEARCH_START } from '../../utils/researchContextView.mjs';

function dateLabel(value) {
  if (!value) return 'ยังไม่มีข้อมูล';
  return new Date(`${value}T00:00:00+07:00`).toLocaleDateString('th-TH', { timeZone: 'Asia/Bangkok' });
}

export default function ResearchContext({ checklist = false }) {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Bangkok' });
  const [from, setFrom] = useState(RESEARCH_START);
  const [to, setTo] = useState(today);
  const [affiliation, setAffiliation] = useState('');
  const [affiliations, setAffiliations] = useState([]);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const request = useRef(null);

  async function load(filters) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true); setError(null); setData(null);
    try {
      const response = await api.get('/admin/research-context', { params: filters, signal: controller.signal });
      if (!controller.signal.aborted) {
        const preview = readResearchPreview(response.data.data);
        setData(preview);
        setAffiliations(preview.affiliations);
      }
    } catch (err) {
      if (!controller.signal.aborted) setError(err.response?.data?.message || 'ข้อมูลรวมไม่ครบหรือโหลดไม่สำเร็จ กรุณาลองใหม่');
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  useEffect(() => {
    load({ from: RESEARCH_START, to: today });
    return () => request.current?.abort();
  }, []); // A changed filter is applied explicitly with the form, not on every keystroke.

  const changed = data && (from !== data.from || to !== data.to || affiliation !== (data.affiliation_id || ''));
  const columns = [
    { key: 'id', header: 'ข้อ', numeric: true, cell: row => row.id },
    { key: 'title', header: 'รายการ ค4', primary: true, wrap: true, cell: row => row.title },
    { key: 'value', header: 'ข้อมูลเตรียมการ', wrap: true, cell: row => row.value },
    { key: 'note', header: 'ขอบเขตและสิ่งที่ยังไม่รับรอง', wrap: true, cell: row => row.note },
  ];
  const weeklyColumns = [
    { key: 'week_start', header: 'สัปดาห์เริ่มวันจันทร์', primary: true, cell: row => dateLabel(row.week_start) },
    { key: 'session', header: 'รอบ', cell: row => row.session === 'morning' ? 'เช้า' : 'เย็น' },
    { key: 'schools_with_bus', header: 'โรงเรียนที่มีสถานะขึ้นรถ', numeric: true, cell: row => displayCount(row.schools_with_bus) },
    { key: 'bus', header: 'ขึ้นรถ', numeric: true, cell: row => displayCount(row.bus) },
    { key: 'self', header: 'มาเอง/กลับเอง', numeric: true, cell: row => displayCount(row.self) },
    { key: 'leave', header: 'ลา', numeric: true, cell: row => displayCount(row.leave) },
    { key: 'conflict', header: 'ข้อมูลขัดกัน', numeric: true, cell: row => displayCount(row.conflict) },
  ];

  return (
    <div className="p-3 sm:p-6 max-w-7xl mx-auto pb-10">
      <PageHeader icon={FlaskConical} title={checklist ? 'ตรวจรายการข้อมูล ค4' : 'ข้อมูลประกอบงานวิจัย'}
        subtitle="ข้อมูลระดับรวมเพื่อบรรยายบริบทของสถานศึกษา"
        actions={<StatusBadge variant="info">เฉพาะแอดมิน</StatusBadge>} />
      <AlertBanner variant="info" title="มุมมองข้อมูลเตรียมการ" className="mb-5">
        ข้อมูลนี้ยังไม่ใช่ชุด ค4 ที่ลงนามรับรอง ไม่ใช้วัดประสิทธิผลหรือความปลอดภัย และไม่ใช่การประเมินก่อน–หลัง
        หน้านี้ดูข้อมูลรวมเท่านั้น ไม่มีการสร้างค่าตั้งต้นหรือส่งออกประวัติระดับผู้ใช้
      </AlertBanner>
      <AppCard padding="md" className="mb-5">
        <form onSubmit={event => { event.preventDefault(); load({ from, to, ...(affiliation ? { affiliation_id: affiliation } : {}) }); }}>
          <SectionTitle title="เลือกขอบเขตข้อมูล" className="mb-3" />
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 items-end">
            <FormField label="เริ่มช่วงวันเดินทาง/รับแจ้ง" type="date" value={from} onChange={setFrom} required min={RESEARCH_START} max={today} />
            <FormField label="สิ้นสุดช่วงวันเดินทาง/รับแจ้ง" type="date" value={to} onChange={setTo} required min={from || RESEARCH_START} max={today} />
            <FormField label="สังกัดในทะเบียนระบบ">
              {control => <select {...control} value={affiliation} onChange={event => setAffiliation(event.target.value)}
                className="focus-ring w-full min-h-[44px] rounded-lg border border-surface-border bg-surface-raised px-3 text-base">
                <option value="">ทุกสังกัดในระบบ</option>
                {affiliations.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
              </select>}
            </FormField>
            <button type="submit" disabled={loading} className="focus-ring min-h-[44px] rounded-lg px-4 bg-brand-600 hover:bg-brand-700 text-white font-semibold disabled:opacity-50">
              {loading ? 'กำลังอ่านข้อมูล…' : 'ดูข้อมูล'}
            </button>
          </div>
          <p className="text-sm text-ink-muted mt-3">ช่วงวันที่นี้ไม่ใช่วันตัดยอด ค4 ทะเบียนนักเรียน รถ และความสัมพันธ์เป็นสถานะปัจจุบัน ณ เวลาดู ไม่ย้อนกลับตามช่วงวันที่</p>
          {changed && <p role="status" className="text-sm text-warn-ink mt-2">เปลี่ยนตัวกรองแล้ว กดดูข้อมูลเพื่อใช้ขอบเขตใหม่</p>}
        </form>
      </AppCard>
      <nav aria-label="หน้าข้อมูลวิจัย" className="flex flex-wrap gap-3 mb-5">
        <Link className="focus-ring inline-flex items-center min-h-[44px] rounded-lg border border-surface-border bg-surface-raised px-4 text-brand-700" to="/admin/research">ภาพรวมข้อมูลวิจัย</Link>
        <Link className="focus-ring inline-flex items-center min-h-[44px] rounded-lg border border-surface-border bg-surface-raised px-4 text-brand-700" to="/admin/research-export">ตรวจรายการ ค4</Link>
      </nav>
      {loading ? <LoadingState message="กำลังอ่านข้อมูลรวม…" /> : error ? <ErrorState title="อ่านข้อมูลไม่สำเร็จ" message={error}
        onRetry={() => load({ from, to, ...(affiliation ? { affiliation_id: affiliation } : {}) })} /> : data && <>
        <p className="text-sm text-ink-muted mb-4" role="status">
          ขอบเขตที่แสดง {dateLabel(data.from)} – {dateLabel(data.to)} · {data.affiliations.find(row => row.id === data.affiliation_id)?.name || 'ทุกสังกัดในระบบ'}
          {' · อ่านเมื่อ '}{new Date(data.observed_at).toLocaleString('th-TH', { timeZone: 'Asia/Bangkok' })}
        </p>
        {!checklist && <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-5">
          {[
            ['ระเบียนโรงเรียนปัจจุบัน', data.current.schools], ['ระเบียนนักเรียนปัจจุบัน', data.current.students],
            ['รถผูกนักเรียนไม่ซ้ำ', data.current.vehicles], ['โปรไฟล์ผู้ปกครองอนุมัติ', data.current.parent_profiles],
          ].map(([label, value]) => <AppCard key={label} padding="md">
            <p className="text-sm text-ink-muted">{label}</p><p className="text-2xl font-bold text-ink mt-2 tabular-nums">{displayCount(value)}</p>
          </AppCard>)}
        </div>}
        <div className="mb-5"><DataTable columns={columns} rows={c4Rows(data)} rowKey={row => row.id} caption="รายการข้อมูล ค4 ทั้ง 9 รายการ" /></div>
        <AlertBanner variant="warn" title="ยังไม่ยืนยันจำนวนประชากรและวันตัดยอด" className="mb-5">
          จำนวนระเบียนในระบบไม่ใช่จำนวนประชากรวิจัย ต้องเทียบทะเบียนทางการปี 2570 และบัญชีนำร่องก่อน
          การจำแนกเพื่อบรรยายใช้ 6 สังกัด ส่วนการทดสอบตามแผนใช้ 4 กลุ่ม และไม่ใช้ระดับการบันทึกแทนสถานะนำร่อง
        </AlertBanner>
        <AppCard padding="md" className="mb-5">
          <SectionTitle title="สถานะการเดินทางที่เก็บอยู่รายสัปดาห์" className="mb-3" />
          <p className="text-sm text-ink-muted mb-3">ตารางสถานะที่พบในขอบเขตมีช่วง {dateLabel(data.status_coverage.first_date)} ถึง {dateLabel(data.status_coverage.last_date)}
            {' '}รวมเฉพาะวันในช่วงที่เลือก วันที่ก่อนเริ่มมีตารางหรือไม่มีแถวไม่เท่ากับไม่เคยใช้งาน ไม่รวมโรงเรียนหรือจำนวนคนข้ามรอบด้วยการบวก และไม่ตีความว่าเช็กชื่อครบ</p>
          <DataTable columns={weeklyColumns} rows={data.weekly} rowKey={row => `${row.week_start}:${row.session}`}
            caption="สถานะที่เก็บอยู่แยกสัปดาห์และรอบ"
            empty={{ title: 'ไม่พบสถานะที่เก็บอยู่ในช่วงนี้', description: 'ยังไม่ยืนยันว่าไม่มีการเดินทางหรือไม่มีประวัติการบันทึก' }} />
        </AppCard>
        <AppCard padding="md">
          <SectionTitle title="หลักเกณฑ์ก่อนนำข้อมูลไปใช้" className="mb-3" />
          <ul className="list-disc pl-5 space-y-2 text-sm text-ink-muted">
            <li>คงระดับการใช้งาน 3 ระดับ: ไม่มีข้อมูล ข้อมูลพื้นฐานอย่างเดียว และบันทึกขึ้น–ลงรถ กรณีมีเฉพาะมาเอง/กลับเอง/ลาให้ทบทวนก่อนจัดระดับ</li>
            <li>กำหนดวันบันทึกถึงวันตัดยอดและวิธีนับการแก้ย้อนหลังล่วงหน้า การเลือกวันเดินทางในหน้านี้ไม่ยืนยันสถานะย้อนหลัง ณ วันตัดยอด</li>
            <li>ประเภทและสถานะเหตุการณ์ต้องมีคู่มือที่ตรงแผนอนุญาตก่อนดึงจริง ไม่กำหนดหมวดเพิ่มจากข้อความหรืออ่านข้อมูลรายบุคคลในหน้านี้</li>
            <li>ดึง ค4 ทางการหลังวันตัดยอดอย่างน้อย 7 วันต่อหน้าผู้ตรวจทานตามแผน ตรวจปกปิดค่าน้อยกว่า 5 และการย้อนอนุมานก่อนนำออก</li>
            <li>หน้านี้เป็นข้อมูลเตรียมการภายใน ไม่ใช่ฉบับเผยแพร่ที่ปกปิดจำนวนเล็กแล้ว และไม่เชื่อมรหัสผู้ตอบแบบสอบถามกลับเข้าชื่อโรงเรียนหรือบัญชีผู้ใช้</li>
          </ul>
        </AppCard>
      </>}
    </div>
  );
}
