import assert from 'node:assert/strict';
import type { Pilgrim, PilgrimNotification } from '../../types';
import type { PilgrimJourneyRecord } from '../../types/pilgrimJourney';
import {
  buildLatestUpdatesFeed,
  buildOpaquePilgrimQrToken,
  containsPrivatePilgrimPii,
  createDefaultJourneySchedule,
  createDefaultPilgrimGuideItems,
  detectAutomatedPilgrimNotifications,
  filterGuideItemsForPilgrim,
  filterPilgrimSelfEditablePatch,
  filterScheduleForPilgrim,
  isSafeProtectedDocumentUrl,
  matchesPilgrimAudience,
  resolvePilgrimTransportMode,
  sanitizePublicBroadcastText,
  verifyOpaquePilgrimQrPayload,
  verifyPilgrimRecordAccess,
} from '../../utils/pilgrimPortalEngine';

function makePilgrim(overrides: Partial<Pilgrim> = {}): Pilgrim {
  return {
    id: '1012345678_1448',
    createdAt: '2026-01-01T10:00:00.000Z',
    termsAccepted: 'نعم',
    firstName: 'أحمد',
    secondName: 'علي',
    thirdName: 'حسن',
    lastName: 'الموسى',
    englishFullName: 'AHMED ALI ALMUSA',
    gender: 'ذكر',
    nationality: 'سعودي',
    nationalId: '1012345678',
    idIssueDate: '2020-01-01',
    idExpiryDate: '2030-01-01',
    birthDate: '1990-05-05',
    mobile: '0551234567',
    whatsapp: '0551234567',
    email: 'ahmed@example.com',
    bankAccountName: 'أحمد علي الموسى',
    iban: 'SA1234567890123456789012',
    bankName: 'مصرف الراجحي',
    transport: 'طائرة',
    hajjType: 'تمتع',
    seasonYear: '1448',
    lastHajjYear: 'لم يسبق لي الحج',
    currentMarji: 'السيد السيستاني',
    previousMarji: 'السيد السيستاني',
    status: 'قيد المراجعة',
    selectedPackage: 'باقة الطيران المميزة',
    registrationReference: 'QA1001',
    fileNumber: 'QAEM-1448-QA1001',
    groupNumber: 'G-01',
    groupName: 'مجموعة النور',
    ...overrides,
  };
}

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed += 1;
  console.log(`PASS [${passed}]: ${name}`);
}

test('Opaque QR token contains ZERO sensitive PII and verifies deterministically', () => {
  const pilgrim = makePilgrim();
  const token = buildOpaquePilgrimQrToken(pilgrim);
  assert.ok(token.qrPayload.startsWith('https://qaemhajj.pages.dev/verify?'));
  assert.ok(!token.qrPayload.includes(pilgrim.nationalId), 'QR must never contain National ID');
  assert.ok(!token.qrPayload.includes(pilgrim.mobile), 'QR must never contain mobile');
  assert.ok(!token.qrPayload.includes(pilgrim.iban), 'QR must never contain IBAN');
  assert.ok(!token.qrPayload.includes(pilgrim.email), 'QR must never contain email');
  assert.equal(verifyOpaquePilgrimQrPayload(token.qrPayload, pilgrim), true);
  assert.equal(verifyOpaquePilgrimQrPayload(`${token.qrPayload}x`, pilgrim), false);
});

test('Transport mode strictly adapts between Air and Bus pilgrims', () => {
  const airPilgrim = makePilgrim({ transport: 'طائرة', selectedPackage: 'باقة الطيران VIP' });
  const busPilgrim = makePilgrim({ transport: 'باص', selectedPackage: 'باقة الحافلات الاقتصادية' });
  assert.equal(resolvePilgrimTransportMode(airPilgrim), 'طائرة');
  assert.equal(resolvePilgrimTransportMode(busPilgrim), 'باص');
});

test('Audience targeting matches all / transport / package / group accurately', () => {
  const airPilgrim = makePilgrim({ transport: 'طائرة', selectedPackage: 'باقة الطيران المميزة', groupNumber: 'G-01' });
  const busPilgrim = makePilgrim({ transport: 'باص', selectedPackage: 'باقة الباص', groupNumber: 'G-02' });

  assert.equal(matchesPilgrimAudience('all', undefined, airPilgrim), true);
  assert.equal(matchesPilgrimAudience('transport', 'طائرة', airPilgrim), true);
  assert.equal(matchesPilgrimAudience('transport', 'طائرة', busPilgrim), false);
  assert.equal(matchesPilgrimAudience('package', 'باقة الباص', busPilgrim), true);
  assert.equal(matchesPilgrimAudience('package', 'باقة الباص', airPilgrim), false);
  assert.equal(matchesPilgrimAudience('group', 'G-01', airPilgrim), true);
  assert.equal(matchesPilgrimAudience('group', 'G-01', busPilgrim), false);
});

test('Schedule and Guide filters exclude non-matching audiences', () => {
  const busPilgrim = makePilgrim({ transport: 'باص', selectedPackage: 'باقة الباص', groupNumber: 'G-02' });
  const schedule = [
    ...createDefaultJourneySchedule('1448'),
    {
      id: 'air_only_event',
      stageType: 'departure' as const,
      title: 'إقلاع رحلة مطار الدمام',
      description: 'خاص بحجاج الطيران',
      date: '1448-12-04',
      time: '07:00 ص',
      location: 'مطار الملك فهد',
      targetAudienceType: 'transport' as const,
      targetAudienceValue: 'طائرة',
      order: 2,
      isActive: true,
      seasonYear: '1448',
      updatedAt: new Date().toISOString(),
    },
  ];
  const filteredSchedule = filterScheduleForPilgrim(schedule, busPilgrim);
  assert.equal(filteredSchedule.some((e) => e.id === 'air_only_event'), false);
  assert.equal(filteredSchedule.length, 6);

  const guide = [
    ...createDefaultPilgrimGuideItems('1448'),
    {
      id: 'g01_only_guide',
      category: 'instructions' as const,
      title: 'تعليمات خاصة بالمجموعة G-01',
      summary: 'خاصة',
      content: 'محتوى خاص',
      targetAudienceType: 'group' as const,
      targetAudienceValue: 'G-01',
      isActive: true,
      seasonYear: '1448',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  ];
  const filteredGuide = filterGuideItemsForPilgrim(guide, busPilgrim);
  assert.equal(filteredGuide.some((g) => g.id === 'g01_only_guide'), false);
});

test('Automated notification diff engine detects all 7 pilgrim-record triggers', () => {
  const prev = makePilgrim({ status: 'قيد المراجعة', documentsReceived: false });
  const next = makePilgrim({
    status: 'مقبول ومؤكد',
    documentsReceived: true,
    flightTicketNumber: 'SV-PNR-9988',
    flightNumberOutbound: 'SV1120',
    busNumber: 'حافلة 4',
    busSeat: '14',
    roomNumberMakkah: '502',
    hotelMakkahName: 'فندق القصر',
    busAssemblyPoint: 'مقر المبرز',
    busDepartureTime: '05:00 عصراً',
  });

  const drafts = detectAutomatedPilgrimNotifications(prev, next);
  const types = new Set(drafts.map((d) => d.eventType));
  assert.equal(types.has('booking_approved'), true);
  assert.equal(types.has('data_completed'), true);
  assert.equal(types.has('ticket_added'), true);
  assert.equal(types.has('flight_changed'), true);
  assert.equal(types.has('bus_seat_changed'), true);
  assert.equal(types.has('housing_updated'), true);
  assert.equal(types.has('assembly_changed'), true);
});

test('Public broadcast sanitizer redacts National IDs and IBANs', () => {
  const leaky = 'تنبيه: هوية الحاج 1098765432 وحسابه SA1234567890123456789012';
  assert.equal(containsPrivatePilgrimPii(leaky), true);
  const sanitized = sanitizePublicBroadcastText(leaky);
  assert.ok(!sanitized.includes('1098765432'));
  assert.ok(!sanitized.includes('SA1234567890123456789012'));
});

test('Protected document URL guard allows only HTTPS and blocks javascript/data/http', () => {
  assert.equal(isSafeProtectedDocumentUrl('https://qaemhajj.pages.dev/guide.pdf'), true);
  assert.equal(isSafeProtectedDocumentUrl('http://insecure.example.com/file.pdf'), false);
  assert.equal(isSafeProtectedDocumentUrl('javascript:alert(1)'), false);
  assert.equal(isSafeProtectedDocumentUrl('data:text/html,<script>alert(1)</script>'), false);
});

test('Pilgrim isolation and read-only guard protect admin fields and other pilgrims', () => {
  const p1 = makePilgrim({ nationalId: '1012345678', registrationReference: 'QA1001' });
  const p2 = makePilgrim({ id: '1099999999_1448', nationalId: '1099999999', registrationReference: 'QA2002' });

  assert.equal(
    verifyPilgrimRecordAccess({ nationalId: '1012345678', registrationReference: 'qa1001' }, p1),
    true
  );
  assert.equal(
    verifyPilgrimRecordAccess({ nationalId: '1012345678', registrationReference: 'qa1001' }, p2),
    false
  );

  // Attempting to tamper with admin-only fields is stripped completely
  const safePatch = filterPilgrimSelfEditablePatch({
    status: 'مكتمل الدفع',
    paymentApprovedByAdmin: true,
    roomNumberMakkah: '999',
    whatsappNotificationsEnabled: true,
    vaccinationCompleted: true,
  });
  assert.equal('status' in safePatch, false);
  assert.equal('paymentApprovedByAdmin' in safePatch, false);
  assert.equal('roomNumberMakkah' in safePatch, false);
  assert.equal(safePatch.whatsappNotificationsEnabled, true);
  assert.equal(safePatch.vaccinationCompleted, true);
});

test('Latest updates feed strictly isolates pilgrim notifications and hides internal admin notes', () => {
  const pilgrim = makePilgrim();
  const notifications: PilgrimNotification[] = [
    {
      id: 'n1',
      notificationId: 'master1',
      pilgrimId: pilgrim.nationalId,
      title: 'تم تحديث بيانات السكن والغرف',
      body: 'غرفة 401 في مكة',
      priority: 'high',
      isRead: false,
      createdAt: '2026-05-01T12:00:00.000Z',
    },
    {
      id: 'n2_other_pilgrim',
      notificationId: 'master2',
      pilgrimId: '1099999999',
      title: 'إشعار خاص بحاج آخر',
      body: 'سري للغاية',
      priority: 'high',
      isRead: false,
      createdAt: '2026-05-01T12:05:00.000Z',
    },
  ];
  const journeyRecord: PilgrimJourneyRecord = {
    id: pilgrim.id,
    pilgrimId: pilgrim.id,
    seasonYear: '1448',
    documents: [],
    adminRequirements: [],
    tasks: [],
    serviceRequests: [],
    adminNotes: [],
    timeline: [
      {
        id: 'tl1',
        timestamp: '2026-05-01T11:00:00.000Z',
        category: 'transport',
        title: 'تخصيص حافلة ومقعد',
        details: 'حافلة 2 مقعد 10',
        actorName: 'مشرف التشغيل',
        source: 'journey',
      },
      {
        id: 'tl_internal',
        timestamp: '2026-05-01T11:30:00.000Z',
        category: 'booking',
        title: 'إضافة ملاحظة إدارية داخلية',
        details: 'سرية للإدارة فقط',
        actorName: 'الإدارة',
        source: 'journey',
      },
    ],
    updatedAt: '2026-05-01T12:00:00.000Z',
  };

  const feed = buildLatestUpdatesFeed({ pilgrim, notifications, journeyRecord });
  assert.equal(feed.length, 2);
  assert.equal(feed.some((i) => i.title.includes('بحاج آخر')), false);
  assert.equal(feed.some((i) => i.title.includes('ملاحظة إدارية')), false);
});

console.log(`\nALL ${passed} PILGRIM PORTAL EXPERIENCE TESTS PASSED!`);
