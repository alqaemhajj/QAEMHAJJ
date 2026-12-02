import assert from 'node:assert/strict';
import type { Pilgrim } from '../../types';
import {
  appendMessageToTicket,
  buildNewCrmTicket,
  computeCrmMetrics,
  createDefaultCrmConfig,
  evaluateTicketSla,
  filterTicketsForPilgrim,
  generateUniqueTicketNumber,
  isSafeAttachmentUrl,
  resolveLinkedPilgrim,
  transferTicketToDepartment,
} from '../../utils/crmEngine';
import {
  buildBusSeatLockId,
  buildFlightSeatLockId,
  diffPilgrimLogisticsChanges,
  doDateRangesOverlap,
  validateBulkOperationsRows,
  validateBusSeatAssignment,
  validateFlightAssignment,
  validateGroupTransfer,
  validateRoomAssignment,
} from '../../utils/operationsEngine';
import type {
  OperationalBus,
  OperationalFlight,
  OperationalGroup,
  OperationalHotel,
} from '../../types/operations';

function makePilgrim(overrides: Partial<Pilgrim> & { id: string; nationalId: string }): Pilgrim {
  return {
    createdAt: '2026-01-10T08:00:00.000Z',
    termsAccepted: 'نعم',
    firstName: 'محمد',
    secondName: 'علي',
    thirdName: 'حسين',
    lastName: 'الأحمد',
    englishFullName: 'Mohammed Ali Alahmad',
    gender: 'ذكر',
    nationality: 'سعودي',
    idIssueDate: '2022-01-01',
    idExpiryDate: '2030-01-01',
    birthDate: '1988-05-01',
    mobile: '0551112223',
    whatsapp: '0551112223',
    email: 'pilgrim@example.com',
    bankAccountName: 'محمد علي',
    iban: 'SA1234567890123456789012',
    bankName: 'الراجحي',
    transport: 'باص',
    hajjType: 'تمتع',
    lastHajjYear: '1445',
    currentMarji: 'السيد السيستاني',
    previousMarji: '',
    hasMahram: false,
    mobilityIndependence: 'نعم',
    status: 'مقبول ومؤكد',
    selectedPackage: 'باقة البر المتميزة',
    registrationReference: '1001',
    ...overrides,
  };
}

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

console.log('Running Phase 4 (CRM) & Phase 5 (Operations) Engine Tests...');

// ============================================================================
// PHASE 4: PILGRIM SERVICE CENTER CRM TESTS
// ============================================================================

test('CRM: generates unique ticket numbers and auto-links pilgrim by National ID or File Number', () => {
  const p1 = makePilgrim({
    id: '1010101010_1448',
    nationalId: '1010101010',
    registrationReference: '1001',
    fileNumber: 'QAEM-1448-1001',
  });
  const p2 = makePilgrim({
    id: '2020202020_1448',
    nationalId: '2020202020',
    registrationReference: '1002',
    firstName: 'فاطمة',
    lastName: 'السالم',
  });

  const cfg = createDefaultCrmConfig();
  const firstTicket = buildNewCrmTicket({
    pilgrim: p1,
    category: cfg.categories[0],
    subject: 'استفسار أول',
    description: 'تفاصيل',
    priority: 'متوسط',
    createdByType: 'pilgrim',
    createdByName: 'محمد',
    existingTickets: [],
    config: cfg,
  });

  assert.equal(firstTicket.ticketNumber, 'SRV-1448-1001');
  const nextNumber = generateUniqueTicketNumber('1448', [firstTicket]);
  assert.equal(nextNumber, 'SRV-1448-1002');

  assert.equal(resolveLinkedPilgrim([p1, p2], { nationalId: '1010101010' })?.id, p1.id);
  assert.equal(resolveLinkedPilgrim([p1, p2], { fileNumber: 'QAEM-1448-1001' })?.id, p1.id);
  assert.equal(resolveLinkedPilgrim([p1, p2], { fileNumber: '1002' })?.id, p2.id);
  assert.equal(resolveLinkedPilgrim([p1, p2], { nationalId: '9999999999' }), null);
});

test('CRM: safe attachment URL blocks javascript:, data:, and http: schemes', () => {
  assert.equal(isSafeAttachmentUrl('https://res.cloudinary.com/demo/image/upload/doc.webp'), true);
  assert.equal(isSafeAttachmentUrl('javascript:alert(1)'), false);
  assert.equal(isSafeAttachmentUrl('data:text/html;base64,PHNjcmlwdD4='), false);
  assert.equal(isSafeAttachmentUrl('http://insecure.example.com/file.pdf'), false);
});

test('CRM: append-only conversation never overwrites previous replies & preserves transfer audit trail', () => {
  const cfg = createDefaultCrmConfig();
  const cat = cfg.categories[0];
  const p1 = makePilgrim({ id: '1010101010_1448', nationalId: '1010101010' });

  const ticket = buildNewCrmTicket({
    pilgrim: p1,
    category: cat,
    subject: 'استفسار عن موعد التجمع',
    description: 'متى موعد انطلاق الحافلة؟',
    priority: 'مرتفع',
    createdByType: 'pilgrim',
    createdByName: 'محمد الأحمد',
    existingTickets: [],
    config: cfg,
    now: new Date('2026-03-01T08:00:00.000Z'),
  });

  assert.equal(ticket.messages.length, 1);
  assert.equal(ticket.status, 'جديد');

  // Staff replies publicly
  const afterReply1 = appendMessageToTicket(
    ticket,
    {
      senderType: 'staff',
      senderName: 'أحمد العلي',
      senderRole: 'موظف خدمة الحجاج',
      body: 'موعد التجمع الساعة 4 عصراً بإذن الله.',
      isInternalNote: false,
    },
    new Date('2026-03-01T09:00:00.000Z')
  );

  // Staff adds internal note
  const afterInternal = appendMessageToTicket(
    afterReply1,
    {
      senderType: 'staff',
      senderName: 'أحمد العلي',
      senderRole: 'موظف خدمة الحجاج',
      body: 'ملاحظة داخلية: يحتاج متابعة مع مشرف الحافلة.',
      isInternalNote: true,
    },
    new Date('2026-03-01T09:15:00.000Z')
  );

  // Transfer to Transport department
  const afterTransfer = transferTicketToDepartment(afterInternal, {
    toDepartment: 'مسؤول النقل والحافلات',
    transferredBy: 'أحمد العلي',
    reason: 'تأكيد بوابة التجمع للباص رقم 2',
    now: new Date('2026-03-01T09:30:00.000Z'),
  });

  assert.equal(afterTransfer.messages.length, 4);
  assert.equal(afterTransfer.messages[0].body, 'متى موعد انطلاق الحافلة؟');
  assert.equal(afterTransfer.messages[1].body, 'موعد التجمع الساعة 4 عصراً بإذن الله.');
  assert.equal(afterTransfer.messages[2].isInternalNote, true);
  assert.equal(afterTransfer.transferHistory.length, 1);
  assert.equal(afterTransfer.transferHistory[0].toDepartment, 'مسؤول النقل والحافلات');
  assert.equal(afterTransfer.transferHistory[0].transferredBy, 'أحمد العلي');
  assert.equal(afterTransfer.status, 'محول إلى قسم آخر');
  assert.equal(afterTransfer.firstResponseAt, '2026-03-01T09:00:00.000Z');
});

test('CRM: strict pilgrim privacy isolation filters out other pilgrims and strips internal staff notes', () => {
  const cfg = createDefaultCrmConfig();
  const cat = cfg.categories[0];
  const p1 = makePilgrim({ id: 'p1', nationalId: '1010101010' });
  const p2 = makePilgrim({ id: 'p2', nationalId: '2020202020', firstName: 'خالد' });

  let t1 = buildNewCrmTicket({
    pilgrim: p1,
    category: cat,
    subject: 'طلب الحاج الأول',
    description: 'تفاصيل الطلب الأول',
    priority: 'منخفض',
    createdByType: 'pilgrim',
    createdByName: 'محمد',
    existingTickets: [],
    config: cfg,
  });
  t1 = appendMessageToTicket(t1, {
    senderType: 'staff',
    senderName: 'المشرف',
    body: 'ملاحظة سرية للإدارة فقط',
    isInternalNote: true,
  });
  t1 = appendMessageToTicket(t1, {
    senderType: 'staff',
    senderName: 'المشرف',
    body: 'رد ظاهر للحاج',
    isInternalNote: false,
  });

  const t2 = buildNewCrmTicket({
    pilgrim: p2,
    category: cat,
    subject: 'طلب الحاج الثاني',
    description: 'تفاصيل سرية للحاج الثاني',
    priority: 'عاجل',
    createdByType: 'pilgrim',
    createdByName: 'خالد',
    existingTickets: [t1],
    config: cfg,
  });

  const visibleToP1 = filterTicketsForPilgrim([t1, t2], {
    id: p1.id,
    nationalId: p1.nationalId,
  });

  assert.equal(visibleToP1.length, 1);
  assert.equal(visibleToP1[0].ticketNumber, t1.ticketNumber);
  assert.equal(
    visibleToP1[0].messages.some((m) => m.isInternalNote),
    false,
    'Internal notes MUST never leak to pilgrims'
  );
  assert.equal(
    visibleToP1[0].messages.some((m) => m.body === 'رد ظاهر للحاج'),
    true
  );
});

test('CRM: strict admin-approved SLA policy never claims SLA unless enabled and approved', () => {
  const cfg = createDefaultCrmConfig();
  assert.equal(cfg.slaEnabled, false);

  const ticket = buildNewCrmTicket({
    pilgrimName: 'حاج اختبار',
    category: cfg.categories[0],
    subject: 'اختبار',
    description: 'تفاصيل',
    priority: 'عاجل',
    createdByType: 'pilgrim',
    createdByName: 'حاج اختبار',
    existingTickets: [],
    config: cfg,
    now: new Date('2026-03-01T00:00:00.000Z'),
  });

  // Unapproved SLA must NOT claim any breach or target even 72 hours later
  const unapprovedEval = evaluateTicketSla(ticket, cfg, new Date('2026-03-04T00:00:00.000Z'));
  assert.equal(unapprovedEval.hasApprovedSla, false);
  assert.equal(unapprovedEval.isOverdue, false);

  // Enabled with UNAPPROVED rule must still NOT claim SLA
  const unapprovedRuleCfg = {
    ...cfg,
    slaEnabled: true,
    slaRules: [
      {
        id: 'rule_draft',
        categoryId: 'all',
        priority: 'عاجل' as const,
        responseTargetHours: 2,
        resolutionTargetHours: 12,
        approvedByAdmin: false,
      },
    ],
  };
  assert.equal(
    evaluateTicketSla(ticket, unapprovedRuleCfg, new Date('2026-03-04T00:00:00.000Z')).hasApprovedSla,
    false
  );

  // Once explicitly enabled AND approved by management:
  const approvedCfg = {
    ...cfg,
    slaEnabled: true,
    slaRules: [
      {
        id: 'rule_urgent',
        categoryId: 'all',
        priority: 'عاجل' as const,
        responseTargetHours: 2,
        resolutionTargetHours: 12,
        approvedByAdmin: true,
        approvedBy: 'الإدارة العامة',
        approvedAt: '2026-03-01T00:00:00.000Z',
      },
    ],
  };

  const breachedEval = evaluateTicketSla(ticket, approvedCfg, new Date('2026-03-01T04:00:00.000Z'));
  assert.equal(breachedEval.hasApprovedSla, true);
  assert.equal(breachedEval.responseBreached, true);
  assert.equal(breachedEval.resolutionBreached, false);
  assert.equal(breachedEval.isOverdue, true);

  const metrics = computeCrmMetrics([ticket], approvedCfg, new Date('2026-03-01T04:00:00.000Z'));
  assert.equal(metrics.newCount, 1);
  assert.equal(metrics.overdueCount, 1);
});

// ============================================================================
// PHASE 5: INTERCONNECTED OPERATIONS & CONFLICT PREVENTION TESTS
// ============================================================================

test('Operations: prevents duplicate bus seat, capacity overflow, and air-pilgrim on bus', () => {
  const bus: OperationalBus = {
    id: 'bus_1',
    busNumber: 'باص 1',
    capacity: 2,
    driverName: 'سالم الدوسري',
    driverPhone: '0500000001',
    supervisorName: 'خالد الحربي',
    assemblyPoint: 'مقر القافلة بالأحساء',
    departureDateTime: '2026-06-01T06:00',
    seasonYear: '1448',
    createdAt: '2026-01-01',
    updatedAt: '2026-01-01',
  };

  const p1 = makePilgrim({ id: 'p1', nationalId: '1000000001', busNumber: 'باص 1', busSeat: '1' });
  const p2 = makePilgrim({ id: 'p2', nationalId: '1000000002', busNumber: 'باص 1', busSeat: '2' });
  const p3 = makePilgrim({ id: 'p3', nationalId: '1000000003' });
  const pAir = makePilgrim({
    id: 'pAir',
    nationalId: '1000000004',
    transport: 'طائرة',
    selectedPackage: 'باقة الطيران',
  });

  // Air pilgrim blocked from bus
  const airCheck = validateBusSeatAssignment({
    pilgrim: pAir,
    targetBusNumber: 'باص 1',
    targetSeatNumber: '1',
    busRecord: bus,
    allActivePilgrims: [p1, p3, pAir],
  });
  assert.equal(airCheck.valid, false);
  assert.equal(airCheck.code, 'AIR_PILGRIM_ON_BUS');

  // Duplicate seat blocked
  const dupSeatCheck = validateBusSeatAssignment({
    pilgrim: p3,
    targetBusNumber: 'باص 1',
    targetSeatNumber: '1',
    busRecord: { ...bus, capacity: 10 },
    allActivePilgrims: [p1, p3],
  });
  assert.equal(dupSeatCheck.valid, false);
  assert.equal(dupSeatCheck.code, 'SEAT_TAKEN');

  // Capacity overflow blocked
  const capCheck = validateBusSeatAssignment({
    pilgrim: p3,
    targetBusNumber: 'باص 1',
    targetSeatNumber: '2',
    busRecord: bus,
    allActivePilgrims: [p1, p2, p3],
  });
  assert.equal(capCheck.valid, false);
  assert.equal(capCheck.code, 'BUS_CAPACITY_EXCEEDED');

  // Valid free seat succeeds
  const validCheck = validateBusSeatAssignment({
    pilgrim: p3,
    targetBusNumber: 'باص 1',
    targetSeatNumber: '3',
    busRecord: { ...bus, capacity: 10 },
    allActivePilgrims: [p1, p2, p3],
  });
  assert.equal(validCheck.valid, true);

  // Deterministic lock ID format
  assert.ok(buildBusSeatLockId('باص 1', '3').startsWith('bus_'));
  assert.ok(buildFlightSeatLockId('flt_1', '12A').startsWith('flight_'));
});

test('Operations: prevents duplicate flight seat and duplicate ticket number', () => {
  const flight: OperationalFlight = {
    id: 'flt_1',
    airline: 'الخطوط السعودية',
    flightNumber: 'SV1042',
    direction: 'ذهاب وعودة',
    departureDate: '2026-06-01',
    departureTime: '08:30',
    departureAirport: 'DMM',
    arrivalAirport: 'JED',
    defaultBaggage: '23kg + 7kg',
    seasonYear: '1448',
    passengers: {
      a1: {
        pilgrimId: 'a1',
        pilgrimName: 'محمد الأحمد',
        nationalId: '1111111111',
        ticketNumber: 'TKT-9001',
        seatNumber: '12A',
        assignedAt: '2026-03-01T10:00:00Z',
      },
    },
    createdAt: '2026-01-01',
    updatedAt: '2026-01-01',
  };

  const a2 = makePilgrim({
    id: 'a2',
    nationalId: '2222222222',
    transport: 'طائرة',
    selectedPackage: 'باقة طيران',
  });

  const dupSeat = validateFlightAssignment({
    flight,
    pilgrim: a2,
    ticketNumber: 'TKT-9002',
    seatNumber: '12a',
  });
  assert.equal(dupSeat.valid, false);
  assert.equal(dupSeat.code, 'FLIGHT_SEAT_TAKEN');

  const dupTicket = validateFlightAssignment({
    flight,
    pilgrim: a2,
    ticketNumber: 'tkt-9001',
    seatNumber: '12B',
  });
  assert.equal(dupTicket.valid, false);
  assert.equal(dupTicket.code, 'FLIGHT_TICKET_DUPLICATE');

  const valid = validateFlightAssignment({
    flight,
    pilgrim: a2,
    ticketNumber: 'TKT-9002',
    seatNumber: '12B',
  });
  assert.equal(valid.valid, true);
});

test('Operations: blocks room capacity overflow on overlapping dates, allows non-overlapping stays', () => {
  assert.equal(doDateRangesOverlap('2026-06-01', '2026-06-05', '2026-06-04', '2026-06-10'), true);
  assert.equal(doDateRangesOverlap('2026-06-01', '2026-06-05', '2026-06-05', '2026-06-10'), false);

  const hotel: OperationalHotel = {
    id: 'hot_1',
    hotelName: 'فندق أبراج القائم',
    buildingName: 'برج أ',
    managerName: 'عبدالله السالم',
    location: 'مكة المكرمة',
    checkInDate: '2026-06-01',
    checkOutDate: '2026-06-06',
    seasonYear: '1448',
    createdAt: '2026-01-01',
    updatedAt: '2026-01-01',
    rooms: [
      {
        id: 'rm_101',
        roomNumber: '101',
        floor: '1',
        capacity: 1,
        bedsCount: 1,
        checkInDate: '2026-06-01',
        checkOutDate: '2026-06-06',
      },
    ],
  };

  const p1 = makePilgrim({
    id: 'p1',
    nationalId: '3000000001',
    roomNumberMakkah: '101',
    hotelMakkahName: 'فندق أبراج القائم',
    roomCheckInDate: '2026-06-01',
    roomCheckOutDate: '2026-06-06',
  });
  const p2 = makePilgrim({ id: 'p2', nationalId: '3000000002' });

  // Overlapping period violates capacity=1
  const overlapBlocked = validateRoomAssignment({
    pilgrim: p2,
    hotel,
    room: hotel.rooms[0],
    allActivePilgrims: [p1, p2],
    checkInDate: '2026-06-03',
    checkOutDate: '2026-06-08',
  });
  assert.equal(overlapBlocked.valid, false);
  assert.equal(overlapBlocked.code, 'ROOM_CAPACITY_EXCEEDED');

  // Non-overlapping checkout->checkin is permitted
  const nonOverlapOk = validateRoomAssignment({
    pilgrim: p2,
    hotel,
    room: hotel.rooms[0],
    allActivePilgrims: [p1, p2],
    checkInDate: '2026-06-06',
    checkOutDate: '2026-06-10',
  });
  assert.equal(nonOverlapOk.valid, true);
});

test('Operations: enforces RBAC and capacity on group transfers & builds accurate audit diffs', () => {
  const gTarget: OperationalGroup = {
    id: 'grp_2',
    groupNumber: 'G-02',
    name: 'مجموعة النور',
    seasonYear: '1448',
    packageTitle: 'باقة البر المتميزة',
    supervisorName: 'حسين العبدالله',
    capacity: 1,
    transferLogs: [],
    createdAt: '2026-01-01',
    updatedAt: '2026-01-01',
  };

  const pExisting = makePilgrim({ id: 'p1', nationalId: '4000000001', groupNumber: 'G-02' });
  const pMoving = makePilgrim({ id: 'p2', nationalId: '4000000002', groupNumber: 'G-01', busSeat: '5' });

  assert.equal(
    validateGroupTransfer({
      pilgrim: pMoving,
      targetGroup: gTarget,
      allActivePilgrims: [pMoving],
      hasPermission: false,
    }).code,
    'PERMISSION_DENIED'
  );
  assert.equal(
    validateGroupTransfer({
      pilgrim: pMoving,
      targetGroup: gTarget,
      allActivePilgrims: [pExisting, pMoving],
      hasPermission: true,
    }).code,
    'GROUP_CAPACITY_EXCEEDED'
  );

  const diffs = diffPilgrimLogisticsChanges(pMoving, { groupNumber: 'G-02', busSeat: '10' });
  assert.equal(diffs.length, 2);
  assert.deepEqual(
    diffs.find((d) => d.field === 'groupNumber'),
    { field: 'groupNumber', label: 'رقم المجموعة', previousValue: 'G-01', newValue: 'G-02' }
  );
});

test('Operations: bulk Excel validation preview detects intra-file seat conflicts, unknown pilgrims & blocks invalid rows', () => {
  const p1 = makePilgrim({ id: 'p1', nationalId: '5000000001', firstName: 'سلمان' });
  const p2 = makePilgrim({ id: 'p2', nationalId: '5000000002', firstName: 'ناصر' });
  const bus: OperationalBus = {
    id: 'bus_1',
    busNumber: 'باص 1',
    capacity: 49,
    driverName: 'سالم',
    driverPhone: '0500000001',
    supervisorName: 'خالد',
    assemblyPoint: 'الأحساء',
    departureDateTime: '2026-06-01T06:00',
    seasonYear: '1448',
    createdAt: '2026-01-01',
    updatedAt: '2026-01-01',
  };

  const summary = validateBulkOperationsRows({
    rawRows: [
      { identifier: '5000000001', busNumber: 'باص 1', busSeat: '7' },
      { identifier: '5000000002', busNumber: 'باص 1', busSeat: '7' }, // intra-file seat conflict!
      { identifier: '9999999999', busNumber: 'باص 1', busSeat: '8' }, // unknown pilgrim!
    ],
    pilgrims: [p1, p2],
    buses: [bus],
    hotels: [],
    groups: [],
  });

  assert.equal(summary.totalRows, 3);
  assert.equal(summary.validRows, 1);
  assert.equal(summary.errorRows, 2);
  assert.equal(summary.rows[1].status, 'error');
  assert.ok(summary.rows[1].errors.some((e) => e.includes('تعارض مقعد')));
  assert.equal(summary.rows[2].status, 'error');
  assert.ok(summary.rows[2].errors.some((e) => e.includes('لم يتم العثور')));
});

console.log(`\nAll ${passed} CRM & Operations tests passed!`);
