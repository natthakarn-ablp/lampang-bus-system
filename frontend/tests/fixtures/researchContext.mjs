// Invented aggregate counts only; shared by runtime captures and browser tests.
export function researchContextFixture({ from = '2026-09-22', to = '2026-12-13', affiliationId = null } = {}) {
  return {
    observed_at: '2026-12-13T06:50:00Z', from, to, affiliation_id: affiliationId,
    affiliations: [{ id: 'AFF001', name: 'สังกัดตัวอย่างหนึ่ง' }, { id: 'AFF002', name: 'สังกัดตัวอย่างสอง' }],
    formal_c4_ready: false, cutoff_verified: false, population_verified: false,
    pilot_schools: { roster_size: 23, official_registry_verified: false, rows: affiliationId === 'AFF002' ? [] : [
      { id: 'SYNTHETIC-PILOT', listed_name: 'โรงเรียนตัวอย่างนำร่อง', system_name: 'ชื่อโรงเรียนตัวอย่างในระบบ',
        name_confirmation_pending: true, affiliation_name: 'สังกัดตัวอย่างหนึ่ง', affiliation_id: 'AFF001', registry_state: 'ACTIVE',
        students: 23, vehicles: 3, attendance_state: 'BUS_HISTORY', last_bus_activity: '2026-12-10', last_retained_bus: null, last_self_leave: null },
    ] },
    current: { schools: 18, students: 230, vehicles: 32, without_vehicle: 4, unavailable_vehicle: 1, driver_profiles: 23, parent_profiles: 190 },
    attendance: { bus: 140, self: 10, leave: 4, conflict: 1 },
    weekly: [
      { week_start: '2026-12-07', session: 'morning', schools_with_activity: 5, schools_with_bus: 4, bus: 70, self: 5, leave: 2, conflict: 1, record_state: 'OBSERVED_ROWS' },
      { week_start: '2026-12-07', session: 'evening', schools_with_activity: 5, schools_with_bus: 4, bus: 70, self: 5, leave: 2, conflict: 0, record_state: 'OBSERVED_ROWS' },
    ],
    status_coverage: { first_date: '2026-11-13', last_date: '2026-12-11' },
    leave_coverage: { first_date: '2026-11-02', last_date: '2026-12-11' },
    by_affiliation: [{ affiliation_id: 'AFF001', name: 'สังกัดตัวอย่างหนึ่ง', schools: 18, schools_with_students: 10, students: 230, without_vehicle: 4, vehicles: 32 }],
    vehicle_as_of: '2026-12-13',
    vehicle_groups: [{ type: 'รถตู้', insurance: 'DATE_NOT_EXPIRED', inspection: 'PASSED_NOT_EXPIRED', total: 32 }],
    emergencies: { linked_vehicle_total: 2, classification_verified: false },
    participation: { total: 3, groups: [{ type: 'DATA_QUALITY', status: 'SUBMITTED', total: 3 }] },
  };
}
