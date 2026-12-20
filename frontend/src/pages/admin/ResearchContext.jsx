import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { FlaskConical } from 'lucide-react';
import api from '../../api/axios';
import PageHeader from '../../components/PageHeader';
import LoadingState from '../../components/LoadingState';
import ErrorState from '../../components/ErrorState';
import { AppCard, AlertBanner, DataTable, FormField, SectionTitle, StatusBadge } from '../../components/ui';
import { c4Rows, researchCount, readResearchPreview, RESEARCH_START, RESEARCH_AFFILIATIONS, USAGE_LEVELS,
  INSURANCE_LABELS, INSPECTION_LABELS, PARTICIPATION_TYPES, PARTICIPATION_STATUSES, RECORD_LABELS, PILOT_ATTENDANCE_LABELS } from '../../utils/researchContextView.mjs';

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
  const [suppressSmall, setSuppressSmall] = useState(true);
  const displayCount = value => researchCount(value, suppressSmall);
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
    { key: 'readiness', header: 'สถานะเตรียม ค4', wrap: true, cell: row => <StatusBadge variant="warn">{row.readiness}</StatusBadge> },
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
    { key: 'record_state', header: 'ขอบเขตข้อมูล', wrap: true, cell: row => RECORD_LABELS[row.record_state] || 'รอตรวจความครอบคลุม' },
  ];
  const affiliationColumns = [
    { key: 'name', header: 'สังกัดในระบบ', primary: true, wrap: true, cell: row => row.name },
    ...[['schools', 'ระเบียนโรงเรียน'], ['schools_with_students', 'โรงเรียนที่มีนักเรียนปัจจุบัน'], ['students', 'นักเรียน'],
      ['without_vehicle', 'ยังไม่ระบุรถ'], ['vehicles', 'รถไม่ซ้ำในสังกัด']]
      .map(([key, header]) => ({ key, header, numeric: true, cell: row => displayCount(row[key]) })),
  ];
  const pilotColumns = [
    { key: 'listed_name', header: 'โรงเรียนตามบัญชี', primary: true, wrap: true, cell: row => <>
      <span>{row.listed_name}</span>
      {row.name_confirmation_pending && <span className="mt-1 block space-y-1"><StatusBadge variant="warn">รอยืนยันชื่อ</StatusBadge>
        <span className="block text-sm text-ink-muted">ชื่อในระบบ: {row.system_name || 'ไม่พบระเบียน'}</span></span>}
      {row.registry_state === 'DELETED' && <span className="block text-sm text-warn-ink mt-1">ระเบียนโรงเรียนถูกลบ — รอตรวจสอบ</span>}
    </> },
    { key: 'affiliation_name', header: 'สังกัดในระบบ', wrap: true, cell: row => row.affiliation_name || 'รอยืนยันสังกัด' },
    { key: 'students', header: 'นักเรียนปัจจุบัน', numeric: true, cell: row => displayCount(row.students) },
    { key: 'vehicles', header: 'รถผูกนักเรียนไม่ซ้ำ', numeric: true, cell: row => displayCount(row.vehicles) },
    { key: 'attendance_state', header: 'สถานะการเช็กชื่อในช่วงที่เลือก', wrap: true, cell: row => <>
      <StatusBadge variant={row.attendance_state === 'RETAINED_BUS' ? 'success' : 'neutral'}>{PILOT_ATTENDANCE_LABELS[row.attendance_state] || 'ยังยืนยันไม่ได้'}</StatusBadge>
      {row.last_bus_activity && <p className="text-sm text-ink-muted mt-1">ประวัติขึ้นรถล่าสุด: {dateLabel(row.last_bus_activity)}</p>}
      {row.last_retained_bus && <p className="text-sm text-ink-muted mt-1">สถานะขึ้นรถล่าสุดที่เก็บอยู่: {dateLabel(row.last_retained_bus)}</p>}
      {row.last_self_leave && <p className="text-sm text-ink-muted mt-1">มาเอง/ลาล่าสุด: {dateLabel(row.last_self_leave)}</p>}
    </> },
  ];
  const vehicleColumns = [
    { key: 'type', header: 'ประเภทรถที่บันทึก', primary: true, wrap: true, cell: row => row.type === 'UNCLASSIFIED' ? 'ยังไม่เข้าหมวดที่กำหนด/ไม่ระบุ' : row.type },
    { key: 'insurance', header: 'วันหมดอายุประกัน', wrap: true, cell: row => INSURANCE_LABELS[row.insurance] || 'รอตรวจข้อมูล' },
    { key: 'inspection', header: 'ผลตรวจล่าสุด', wrap: true, cell: row => INSPECTION_LABELS[row.inspection] || 'รอตรวจข้อมูล' },
    { key: 'total', header: 'คันไม่ซ้ำ', numeric: true, cell: row => displayCount(row.total) },
  ];
  const participationColumns = [
    { key: 'type', header: 'ประเภทในระบบ', primary: true, wrap: true, cell: row => PARTICIPATION_TYPES[row.type] || 'รอเทียบประเภท' },
    { key: 'status', header: 'สถานะในระบบ', wrap: true, cell: row => PARTICIPATION_STATUSES[row.status] || 'รอเทียบสถานะ' },
    { key: 'total', header: 'เรื่อง', numeric: true, cell: row => displayCount(row.total) },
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
        <AppCard padding="md" className="mb-5">
          <SectionTitle title="ความพร้อมของชุด ค4" className="mb-3" />
          <p className="text-sm text-ink-muted mb-3">วันตัดยอด: รอผู้วิจัยกำหนดและรับรอง · วันดึงข้อมูลทางการ: รอหลังวันตัดยอดอย่างน้อย 7 วัน · ผู้ตรวจทานและหนังสืออนุญาต: รอหลักฐาน</p>
          <button type="button" aria-pressed={suppressSmall} onClick={() => setSuppressSmall(value => !value)}
            className="focus-ring min-h-[44px] rounded-lg border border-surface-border px-4 text-sm font-semibold">
            ปกปิดค่าน้อยกว่า 5: {suppressSmall ? 'เปิด' : 'ปิด (ดูภายใน)'}
          </button>
          <p className="text-sm text-ink-muted mt-2">ปกปิดค่าตั้งแต่ 0–4 เป็น “น้อยกว่า 5” ทุกตาราง การปกปิดนี้ยังไม่ใช่การรับรองว่าป้องกันการย้อนอนุมานแล้ว ห้ามนำออกเป็นชุดวิจัยทางการก่อนผู้ตรวจทานรับรอง</p>
        </AppCard>
        {!checklist && <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-5">
          {[
            ['ระเบียนโรงเรียนปัจจุบัน', data.current.schools], ['ระเบียนนักเรียนปัจจุบัน', data.current.students],
            ['รถผูกนักเรียนไม่ซ้ำ', data.current.vehicles], ['โปรไฟล์ผู้ปกครองอนุมัติ', data.current.parent_profiles],
          ].map(([label, value]) => <AppCard key={label} padding="md">
            <p className="text-sm text-ink-muted">{label}</p><p className="text-2xl font-bold text-ink mt-2 tabular-nums">{displayCount(value)}</p>
          </AppCard>)}
        </div>}
        <div className="mb-5"><DataTable columns={columns} rows={c4Rows(data, { suppressSmall })} rowKey={row => row.id} caption="รายการข้อมูล ค4 ทั้ง 9 รายการ" /></div>
        <AlertBanner variant="warn" title="ยังไม่ยืนยันจำนวนประชากรและวันตัดยอด" className="mb-5">
          จำนวนระเบียนในระบบไม่ใช่จำนวนประชากรวิจัย ต้องเทียบทะเบียนทางการปี 2570 และบัญชีนำร่องก่อน
          การจำแนกเพื่อบรรยายใช้ 6 สังกัด ส่วนการทดสอบตามแผนใช้ 4 กลุ่ม และไม่ใช้ระดับการบันทึกแทนสถานะนำร่อง
        </AlertBanner>
        <AppCard padding="md" className="mb-5">
          <SectionTitle title="โรงเรียนนำร่อง 23 แห่งตามบัญชีที่ใช้ตรวจ" className="mb-3" />
          <p className="text-sm text-ink-muted mb-3">รายชื่อ 23 แห่งที่ผู้ใช้ยืนยันให้แสดง ข้อมูลจำนวนอ่านใหม่จากระบบตามเวลาที่แสดงด้านบน รายการที่ชื่อไม่ตรงคงสถานะรอยืนยัน ไม่แก้ชื่อหรือรวมรหัสโรงเรียนอัตโนมัติ และยังไม่ใช้บัญชีนี้รับรองประชากรวิจัยปี 2570</p>
          <p className="text-sm text-ink-muted mb-3">จำนวนนักเรียนและรถเป็นทะเบียนปัจจุบันที่ไม่ถูกลบ สถานะการเช็กชื่อใช้ช่วงวันที่เลือกและนักเรียนในทะเบียนปัจจุบัน ประวัติขึ้นรถอ่านจากตารางปกติและคลังประวัติ อาจมีรายการที่ถูกแก้หรือยกเลิกภายหลัง ไม่ใช้แทนการเช็กชื่อครบทุกวันหรือสังกัดในอดีตก่อนย้ายโรงเรียน</p>
          <DataTable columns={pilotColumns} rows={data.pilot_schools.rows} rowKey={row => row.id}
            caption="โรงเรียนนำร่องตามบัญชีที่ใช้ตรวจ — แสดงตามตัวกรองสังกัด"
            empty={{ title: 'ไม่พบรายการนำร่องในสังกัดที่เลือก', description: 'ไม่เพิ่มโรงเรียนหรือเดาการจับคู่สังกัดแทนทะเบียนที่รับรอง' }} />
          <p className="text-sm text-ink-muted mt-3">รถหนึ่งคันอาจใช้ร่วมหลายโรงเรียน ห้ามบวกยอดรถแต่ละโรงเรียนเป็นจำนวนรถไม่ซ้ำทั้งหมด “ไม่พบในช่วงที่เลือก” ไม่ได้แปลว่าไม่เคยใช้ระบบ ค่าต่ำกว่า 5 ใช้การปกปิดเดียวกับตารางอื่น</p>
        </AppCard>
        <AppCard padding="md" className="mb-5">
          <SectionTitle title="ทะเบียนปัจจุบันแยกสังกัดในระบบ — ค4 ข้อ 1–2" className="mb-3" />
          <p className="text-sm text-ink-muted mb-3">นับจากระเบียนที่ไม่ถูกลบและตัดรหัสทดสอบ ไม่ใช่ประชากรปี 2570 หรือการจัดระดับการใช้งาน รถหนึ่งคันอาจอยู่หลายสังกัด ห้ามบวกยอดรถแยกสังกัดเป็นยอดรวม</p>
          <DataTable columns={affiliationColumns} rows={data.by_affiliation} rowKey={row => row.affiliation_id || 'unassigned'}
            caption="ข้อมูลรวมตามสังกัดในทะเบียนระบบ" empty={{ title: 'ไม่พบระเบียนในขอบเขต', description: 'ไม่ใช่หลักฐานว่าไม่มีสถานศึกษาทางการ' }} />
          <SectionTitle title="กลุ่มตามงานวิจัยที่ยังรอทะเบียนรับรอง" className="mt-5 mb-3" />
          <div className="grid gap-2 sm:grid-cols-2">{RESEARCH_AFFILIATIONS.map(name => <div key={name} className="rounded-lg border border-surface-border p-3 text-sm">
            <strong>{name}</strong><p>รอเทียบทะเบียนทางการและรับรองการจับคู่สังกัด — ยังไม่ระบุจำนวน</p>
          </div>)}</div>
          <p className="text-sm text-ink-muted mt-3">ไม่ถือว่า ศธจ. เท่ากับเอกชน และไม่สร้างยอด อปท. ขึ้นเอง กลุ่มนำร่อง/ไม่นำร่องรอบัญชีที่รับรอง แยก 6 สังกัดเพื่อบรรยายกับ 4 กลุ่มสำหรับการทดสอบตามแผน</p>
          <p className="text-sm text-ink-muted mt-2">ระดับการใช้งาน 3 ระดับ: {USAGE_LEVELS.join(' / ')} — รอรับรองการจัดระดับจากประวัติครบ ไม่อนุมานจากการไม่มีแถวหรือจากมาเอง/ลาอย่างเดียว</p>
        </AppCard>
        <AppCard padding="md" className="mb-5">
          <SectionTitle title="รถตามข้อมูลที่บันทึกในระบบ — ค4 ข้อ 3" className="mb-3" />
          <p className="text-sm text-ink-muted mb-3">ณ {dateLabel(data.vehicle_as_of)} เฉพาะรถไม่ถูกลบที่ผูกนักเรียนปัจจุบัน นับแต่ละคันครั้งเดียวในตารางนี้ ประกันจำแนกจากวันหมดอายุที่บันทึก ไม่ยืนยันกรมธรรม์หรือความคุ้มครอง ผลตรวจใช้ผลล่าสุดที่เสร็จสิ้นในระบบร่วมก่อน แล้วจึงใช้ประวัติเดิมเมื่อไม่มีผลระบบร่วม ไม่รวมความหมายของใบรับรองทุกชนิด</p>
          <DataTable columns={vehicleColumns} rows={data.vehicle_groups} rowKey={row => `${row.type}:${row.insurance}:${row.inspection}`}
            caption="รถแยกประเภท วันหมดอายุประกัน และผลตรวจล่าสุด" empty={{ title: 'ไม่พบรถในขอบเขต', description: 'เฉพาะรถที่ผูกนักเรียนปัจจุบัน' }} />
          <p className="text-sm text-ink-muted mt-3">รอรับรองชนิดประกัน ใบรับรอง และวันอ้างอิงสำหรับชุดวิจัย ไม่ตีความข้อมูลนี้ว่ารถปลอดภัยหรือได้รับอนุญาตครบแล้ว</p>
        </AppCard>
        <AppCard padding="md" className="mb-5">
          <SectionTitle title="สถานะการเดินทางที่เก็บอยู่รายสัปดาห์" className="mb-3" />
          <p className="text-sm text-ink-muted mb-3">แหล่งสถานะขึ้นรถที่ยังเก็บอยู่: {dateLabel(data.status_coverage.first_date)} ถึง {dateLabel(data.status_coverage.last_date)} · แหล่งมาเอง/ลาไม่ยกเลิก: {dateLabel(data.leave_coverage.first_date)} ถึง {dateLabel(data.leave_coverage.last_date)} ช่วงเหล่านี้คือวันที่พบข้อมูลของแต่ละแหล่งในขอบเขต ไม่ยืนยันว่ามีประวัติครบทุกวัน</p>
          <p className="text-sm text-ink-muted mb-3">แสดงทุกสัปดาห์ที่ทับกับช่วงที่เลือก เรียงเช้าก่อนเย็น วันที่หัวแถวคือวันจันทร์ของสัปดาห์ ช่วงก่อน Kick off/นอกตัวกรองไม่นับ แถวที่ไม่พบข้อมูลแสดง “ยังยืนยันไม่ได้” แทนศูนย์ รอประวัติครบและบัญชีนำร่องสำหรับ ค4 ข้อ 5 ไม่ตีความว่าเช็กชื่อครบ</p>
          <DataTable columns={weeklyColumns} rows={data.weekly} rowKey={row => `${row.week_start}:${row.session}`}
            caption="สถานะที่เก็บอยู่แยกสัปดาห์และรอบ"
            empty={{ title: 'ไม่พบสถานะที่เก็บอยู่ในช่วงนี้', description: 'ยังไม่ยืนยันว่าไม่มีการเดินทางหรือไม่มีประวัติการบันทึก' }} />
        </AppCard>
        <AppCard padding="md" className="mb-5">
          <SectionTitle title="เหตุการณ์และการมีส่วนร่วม — ค4 ข้อ 7 และ 9" className="mb-3" />
          <AlertBanner variant="warn" title="เหตุการณ์: รอคู่มือจำแนกและรับรอง">
            ขณะนี้แสดงได้เฉพาะยอดเหตุที่ผูกกับรถในขอบเขต ยังไม่มีหมวดประเภท/สถานะที่รับรองสำหรับวิจัย ไม่อ่านหรือตีความข้อความรายละเอียด หมายเหตุ หรือผลดำเนินการมาสร้างหมวดเอง
          </AlertBanner>
          <p className="text-sm text-ink-muted my-3">เรื่องการมีส่วนร่วมด้านล่างจำแนกตามรหัสประเภทและสถานะที่มีอยู่ในระบบ ไม่ใช่หมวดเหตุการณ์ และยังไม่ใช่สถานะย้อนหลัง ณ วันตัดยอด</p>
          <DataTable columns={participationColumns} rows={data.participation.groups} rowKey={row => `${row.type}:${row.status}`}
            caption="เรื่องการมีส่วนร่วมแยกประเภทและสถานะในระบบ" empty={{ title: 'ไม่พบเรื่องการมีส่วนร่วมในขอบเขต', description: 'ไม่ใช้แทนข้อสรุปว่าไม่มีการมีส่วนร่วมภายนอกระบบ' }} />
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
