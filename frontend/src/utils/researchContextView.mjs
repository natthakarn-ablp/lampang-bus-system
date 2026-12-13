export const RESEARCH_START = '2026-09-22';

export function readResearchPreview(data) {
  const objects = ['current', 'attendance', 'emergencies', 'participation', 'status_coverage'];
  if (!data || !Array.isArray(data.affiliations) || !Array.isArray(data.weekly)
      || objects.some(key => !data[key] || typeof data[key] !== 'object' || Array.isArray(data[key]))
      || typeof data.from !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(data.from)
      || typeof data.to !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(data.to)
      || !data.observed_at || !Number.isFinite(Date.parse(data.observed_at))) {
    throw new Error('ข้อมูลรวมที่ตอบกลับไม่ครบ กรุณาลองใหม่');
  }
  return data;
}

export function displayCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value.toLocaleString('th-TH') : 'ยังยืนยันไม่ได้';
}

export function c4Rows(data) {
  const c = data.current || {};
  const a = data.attendance || {};
  return [
    { id: 1, title: 'สถานศึกษาที่มีข้อมูลในระบบ', value: `${displayCount(c.schools)} ระเบียนโรงเรียน`,
      note: 'เป็นทะเบียนปัจจุบันที่ไม่ถูกลบและตัดรหัสทดสอบที่กำหนดไว้ ยังไม่ใช่ประชากรวิจัย และยังไม่จัดกลุ่มนำร่องหรือระดับการใช้งานแทนทะเบียนที่รับรอง' },
    { id: 2, title: 'นักเรียนในระบบและนักเรียนที่ยังไม่ระบุรถ',
      value: `${displayCount(c.students)} ระเบียน · ไม่ระบุรถ ${displayCount(c.without_vehicle)} · อ้างรถที่ไม่พร้อมใช้ ${displayCount(c.unavailable_vehicle)}`,
      note: 'เฉพาะนักเรียนไม่ถูกลบ ณ เวลาดู แยกไม่มีรหัสรถออกจากรถถูกลบหรือไม่พบ ไม่ใช้แทนทะเบียนนักเรียนย้อนหลัง' },
    { id: 3, title: 'รถรับส่งนักเรียนไม่ซ้ำ', value: `${displayCount(c.vehicles)} คันตามรหัสรถ`,
      note: 'รถไม่ถูกลบที่ผูกกับนักเรียนปัจจุบันในขอบเขต ไม่รวมยอดรายโรงเรียนซ้ำกัน ส่วนประเภท ประกัน และการรับรองรอเกณฑ์จำแนกที่รับรอง' },
    { id: 4, title: 'ผู้ให้บริการที่ผูกกับรถ', value: `${displayCount(c.driver_profiles)} โปรไฟล์`,
      note: 'โปรไฟล์ไม่ถูกลบและมีการผูกรถที่ใช้งาน ไม่ใช่จำนวนบุคคลที่ยืนยันแล้วหรือรายชื่อสำหรับจับสลาก ยังต้องรับรองเกณฑ์สถานะการผูกและอายุการมอบหมาย' },
    { id: 5, title: 'สถานศึกษาที่บันทึกขึ้น–ลงรถรายสัปดาห์', value: 'ดูตารางสถานะที่เก็บอยู่ด้านล่าง',
      note: 'แยกขึ้นรถจากมาเอง/กลับเอง/ลา ตารางเป็นสถานะที่เก็บ ณ เวลาดู ไม่ใช่ประวัติการบันทึกครบทุกช่วง จึงยังไม่รับรองยอด ค4 ข้อนี้' },
    { id: 6, title: 'รายการนักเรียน–วัน–รอบ แยกสถานะ',
      value: `ขึ้นรถ ${displayCount(a.bus)} · มาเอง/กลับเอง ${displayCount(a.self)} · ลา ${displayCount(a.leave)} · ขัดกัน ${displayCount(a.conflict)}`,
      note: 'รวมเฉพาะสถานะที่เก็บอยู่และรายการมาเอง/ลาที่ไม่ยกเลิก แยกเช้า–เย็นในตาราง ไม่รวมสถานะขัดกันซ้ำหมวด และไม่คำนวณอัตราเช็กชื่อครบจากตัวหารที่ยังไม่ยืนยัน' },
    { id: 7, title: 'เหตุการณ์ที่แจ้งผ่านระบบ', value: `${displayCount(data.emergencies?.linked_vehicle_total)} เหตุการณ์ที่ผูกกับรถในขอบเขต`,
      note: 'ตามเวลาแจ้งในช่วงที่เลือก เฉพาะรถที่ผูกนักเรียนปัจจุบัน ยังไม่ครอบคลุมเหตุที่ผูกรถไม่ได้ ไม่อ่านรายละเอียดเหตุการณ์หรือจัดหมวดประเภท/สถานะเอง' },
    { id: 8, title: 'ผู้ปกครองที่ผูกกับนักเรียน', value: `${displayCount(c.parent_profiles)} โปรไฟล์ที่อนุมัติความสัมพันธ์`,
      note: 'นับรหัสโปรไฟล์ไม่ซ้ำที่ไม่ถูกลบและผูกนักเรียนปัจจุบัน การอนุมัติความสัมพันธ์ไม่ใช่ความยินยอมวิจัย และไม่ส่งรายชื่อให้ผู้วิจัย' },
    { id: 9, title: 'เรื่องการมีส่วนร่วม', value: `${displayCount(data.participation?.total)} เรื่อง`,
      note: 'ตามเวลารับเรื่องและสถานะที่เก็บอยู่ ณ เวลาดู เมื่อเลือกสังกัดไม่รวมเรื่องระดับจังหวัด/ขนส่งที่ยังผูกสังกัดไม่ได้ ยังไม่ใช่สถานะย้อนหลัง ณ วันตัดยอด' },
  ];
}
