export const RESEARCH_START = '2026-09-22';

export function readResearchPreview(data) {
  const objects = ['current', 'attendance', 'emergencies', 'participation', 'status_coverage'];
  if (!data || !Array.isArray(data.affiliations) || !Array.isArray(data.weekly)
      || objects.some(key => !data[key] || typeof data[key] !== 'object' || Array.isArray(data[key]))
      || typeof data.from !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(data.from)
      || typeof data.to !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(data.to)
      || !Array.isArray(data.by_affiliation) || !Array.isArray(data.vehicle_groups)
      || !Array.isArray(data.participation.groups) || !data.leave_coverage
      || !data.pilot_schools || !Array.isArray(data.pilot_schools.rows)
      || !data.observed_at || !Number.isFinite(Date.parse(data.observed_at))) {
    throw new Error('ข้อมูลรวมที่ตอบกลับไม่ครบ กรุณาลองใหม่');
  }
  return data;
}

export function displayCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value.toLocaleString('th-TH') : 'ยังยืนยันไม่ได้';
}

export function c4Rows(data, { suppressSmall = false } = {}) {
  const formatCount = value => researchCount(value, suppressSmall);
  const c = data.current || {};
  const a = data.attendance || {};
  return [
    { id: 1, title: 'สถานศึกษาที่มีข้อมูลในระบบ', value: `${formatCount(c.schools)} ระเบียนโรงเรียน`,
      note: 'เป็นทะเบียนปัจจุบันที่ไม่ถูกลบและตัดรหัสทดสอบที่กำหนดไว้ ยังไม่ใช่ประชากรวิจัย และยังไม่จัดกลุ่มนำร่องหรือระดับการใช้งานแทนทะเบียนที่รับรอง' },
    { id: 2, title: 'นักเรียนในระบบและนักเรียนที่ยังไม่ระบุรถ',
      value: `${formatCount(c.students)} ระเบียน · ไม่ระบุรถ ${formatCount(c.without_vehicle)} · อ้างรถที่ไม่พร้อมใช้ ${formatCount(c.unavailable_vehicle)}`,
      note: 'เฉพาะนักเรียนไม่ถูกลบ ณ เวลาดู แยกไม่มีรหัสรถออกจากรถถูกลบหรือไม่พบ ไม่ใช้แทนทะเบียนนักเรียนย้อนหลัง' },
    { id: 3, title: 'รถรับส่งนักเรียนไม่ซ้ำ', value: `${formatCount(c.vehicles)} คันตามรหัสรถ`,
      note: 'รถไม่ถูกลบที่ผูกกับนักเรียนปัจจุบันในขอบเขต ไม่รวมยอดรายโรงเรียนซ้ำกัน มีตารางประเภท/วันหมดอายุประกัน/ผลตรวจล่าสุดตามข้อมูลระบบด้านล่าง รอรับรองขอบเขตประกันและใบรับรองที่ใช้วิจัย' },
    { id: 4, title: 'ผู้ให้บริการที่ผูกกับรถ', value: `${formatCount(c.driver_profiles)} โปรไฟล์`,
      note: 'โปรไฟล์ไม่ถูกลบและมีการผูกรถที่ใช้งาน ไม่ใช่จำนวนบุคคลที่ยืนยันแล้วหรือรายชื่อสำหรับจับสลาก ยังต้องรับรองเกณฑ์สถานะการผูกและอายุการมอบหมาย' },
    { id: 5, title: 'สถานศึกษาที่บันทึกขึ้น–ลงรถรายสัปดาห์', value: 'ดูตารางสถานะที่เก็บอยู่ด้านล่าง — รอประวัติย้อนหลังครบและบัญชีนำร่อง',
      note: 'แยกขึ้นรถจากมาเอง/กลับเอง/ลา ตารางเป็นสถานะที่เก็บ ณ เวลาดู ไม่ใช่ประวัติการบันทึกครบทุกช่วง จึงยังไม่รับรองยอด ค4 ข้อนี้' },
    { id: 6, title: 'รายการนักเรียน–วัน–รอบ แยกสถานะ',
      value: `ขึ้นรถ ${formatCount(a.bus)} · มาเอง/กลับเอง ${formatCount(a.self)} · ลา ${formatCount(a.leave)} · ขัดกัน ${formatCount(a.conflict)}`,
      note: 'รวมเฉพาะสถานะที่เก็บอยู่และรายการมาเอง/ลาที่ไม่ยกเลิก แยกเช้า–เย็นในตาราง ไม่รวมสถานะขัดกันซ้ำหมวด และไม่คำนวณอัตราเช็กชื่อครบจากตัวหารที่ยังไม่ยืนยัน' },
    { id: 7, title: 'เหตุการณ์ที่แจ้งผ่านระบบ', value: `${formatCount(data.emergencies?.linked_vehicle_total)} เหตุการณ์ที่ผูกกับรถในขอบเขต`,
      note: 'ตามเวลาแจ้งในช่วงที่เลือก เฉพาะรถที่ผูกนักเรียนปัจจุบัน ยังไม่ครอบคลุมเหตุที่ผูกรถไม่ได้ ไม่อ่านรายละเอียดเหตุการณ์หรือจัดหมวดประเภท/สถานะเอง' },
    { id: 8, title: 'ผู้ปกครองที่ผูกกับนักเรียน', value: `${formatCount(c.parent_profiles)} โปรไฟล์ที่อนุมัติความสัมพันธ์`,
      note: 'นับรหัสโปรไฟล์ไม่ซ้ำที่ไม่ถูกลบและผูกนักเรียนปัจจุบัน การอนุมัติความสัมพันธ์ไม่ใช่ความยินยอมวิจัย และไม่ส่งรายชื่อให้ผู้วิจัย' },
    { id: 9, title: 'เรื่องการมีส่วนร่วม', value: `${formatCount(data.participation?.total)} เรื่อง`,
      note: 'ตามเวลารับเรื่องและสถานะที่เก็บอยู่ ณ เวลาดู เมื่อเลือกสังกัดไม่รวมเรื่องระดับจังหวัด/ขนส่งที่ยังผูกสังกัดไม่ได้ ยังไม่ใช่สถานะย้อนหลัง ณ วันตัดยอด' },
  ].map(row => ({ ...row, readiness: ({1:'รอทะเบียน',2:'รอทะเบียน',3:'รอรับรอง',4:'รอรับรอง',5:'รอประวัติ/ทะเบียน',6:'รอวันตัดยอด',7:'รอคู่มือจำแนก',8:'ข้อมูลรวมปัจจุบัน',9:'ข้อมูลรวมปัจจุบัน'})[row.id] }));
}


export function researchCount(value, suppressSmall = true) {
  if (!Number.isSafeInteger(value) || value < 0) return 'ยังยืนยันไม่ได้';
  return suppressSmall && value < 5 ? 'น้อยกว่า 5' : displayCount(value);
}

export const RESEARCH_AFFILIATIONS = ['สพป.ลำปาง เขต 1', 'สพป.ลำปาง เขต 2', 'สพป.ลำปาง เขต 3', 'สพม.', 'เอกชน', 'อปท.'];
export const USAGE_LEVELS = ['ไม่มีข้อมูล', 'บันทึกข้อมูลพื้นฐานอย่างเดียว', 'มีการบันทึกการขึ้น–ลงรถ'];
export const INSURANCE_LABELS = { DATE_NOT_EXPIRED: 'วันหมดอายุที่บันทึกยังไม่ถึงกำหนด', DATE_EXPIRED: 'วันหมดอายุที่บันทึกผ่านแล้ว', UNKNOWN: 'ไม่ระบุวันหมดอายุ' };
export const INSPECTION_LABELS = { PASSED_NOT_EXPIRED: 'ผลล่าสุดผ่านและวันหมดอายุยังไม่ถึงกำหนด', PASSED_EXPIRED: 'ผลล่าสุดผ่านแต่วันหมดอายุผ่านแล้ว', NOT_PASSED: 'ผลล่าสุดไม่ใช่ผ่าน', UNKNOWN: 'ไม่มีผลหรือวันหมดอายุที่ยืนยันได้' };
export const PARTICIPATION_TYPES = { POLICY_PROPOSAL: 'ข้อเสนอเชิงนโยบาย', SERVICE_ISSUE: 'ปัญหาการให้บริการ', SAFETY_CONCERN: 'ข้อกังวลด้านความปลอดภัย', DATA_QUALITY: 'คุณภาพข้อมูล', RESOURCE_REQUEST: 'คำขอทรัพยากร', OTHER: 'อื่น ๆ', UNKNOWN: 'รอเทียบประเภท' };
export const PARTICIPATION_STATUSES = { SUBMITTED: 'รับเรื่อง', ACKNOWLEDGED: 'รับทราบ', IN_CONSULTATION: 'อยู่ระหว่างหารือ', DECIDED: 'มีข้อสรุป', ASSIGNED: 'มอบหมายแล้ว', COMPLETED: 'ดำเนินการแล้ว', CLOSED: 'ปิดเรื่อง', WITHDRAWN: 'ถอนเรื่อง', UNKNOWN: 'รอเทียบสถานะ' };
export const RECORD_LABELS = { NO_RETAINED_ROW: 'ไม่พบแถวข้อมูลที่เก็บอยู่ — ยังยืนยันยอดไม่ได้', BUS_SOURCE_UNCONFIRMED: 'พบมาเอง/ลา แต่ช่วงข้อมูลขึ้นรถยังไม่ยืนยัน', OBSERVED_ROWS: 'พบสถานะบางรายการ — ไม่ยืนยันประวัติครบ' };
export const PILOT_ATTENDANCE_LABELS = { RETAINED_BUS: 'พบสถานะขึ้นรถที่ยังเก็บอยู่', BUS_HISTORY: 'พบประวัติขึ้นรถ',
  SELF_LEAVE_ONLY: 'พบเฉพาะมาเอง/ลา', NO_RECORD_FOUND: 'ไม่พบในช่วงที่เลือก', UNVERIFIED: 'รอตรวจทะเบียนในระบบ' };
