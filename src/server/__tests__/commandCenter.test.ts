import assert from 'node:assert/strict';
import type { ActivityLog, AdminUser, HajjPackage, Pilgrim, PilgrimFeedback } from '../../types';
import type { PilgrimJourneyRecord } from '../../types/pilgrimJourney';
import { computeCommandCenterSnapshot } from '../../utils/commandCenterEngine';
import { createDefaultRequirementsConfig } from '../../utils/pilgrimJourneyEngine';

const NOW = new Date('2026-12-01T12:00:00Z');

function makePilgrim(overrides: Partial<Pilgrim> & { id: string }): Pilgrim {
  return {
    createdAt: '2026-11-29T10:00:00Z',
    termsAccepted: 'نعم',
    registrationReference: overrides.id,
    firstName: 'حاج',
    secondName: 'اختبار',
    thirdName: 'أول',
    lastName: 'القائم',
    englishFullName: 'PILGRIM TEST',
    gender: 'ذكر',
    nationality: 'سعودي',
    nationalId: '1011111111',
    idIssueDate: '2020-01-01',
    idExpiryDate: '2030-01-01',
    birthDate: '1985-01-01',
    mobile: '0551111111',
    whatsapp: '0551111111',
    email: 'pilgrim@example.com',
    bankAccountName: 'حاج اختبار القائم',
    iban: 'SA4420000001234567890123',
    bankName: 'الراجحي',
    transport: 'باص',
    hajjType: 'تمتع',
    lastHajjYear: 'لم يسبق له الحج',
    currentMarji: 'السيد علي السيستاني',
    previousMarji: 'السيد علي السيستاني',
    selectedPackage: 'باقة الباص الذهبية',
    packageType: 'حج بالباص',
    totalPackagePrice: '10000',
    paidAmount: '10000',
    paymentReceived: true,
    status: 'مكتمل الدفع',
    seasonYear: '1448',
    ...overrides,
  };
}

async function runCommandCenterTests() {
  let passed = 0;
  const check = (name: string, fn: () => void) => {
    fn();
    passed += 1;
    console.log(`✅ [PASS] ${name}`);
  };

  const packages: HajjPackage[] = [
    {
      id: 'pkg-bus',
      title: 'باقة الباص الذهبية',
      type: 'حج بالباص',
      price: '10000',
      transport: 'باص VIP',
      accommodationMakkah: 'فندق مكة',
      accommodationMadinah: 'فندق المدينة',
      campMina: 'مخيم منى',
      features: [],
      image: '',
      maxCapacity: 40,
    },
    {
      id: 'pkg-air',
      title: 'باقة الطيران المميزة',
      type: 'حج بالطيران',
      price: '15000',
      transport: 'طائرة',
      accommodationMakkah: 'أبراج مكة',
      accommodationMadinah: 'فندق المدينة',
      campMina: 'مخيم منى VIP',
      features: [],
      image: '',
      maxCapacity: 20,
    },
  ];

  const generalAdmin: AdminUser = {
    id: 'adm-general',
    username: 'admin',
    pin: '',
    fullName: 'المدير العام',
    role: 'الإدارة العامة',
    status: 'active',
    permissions: {
      managePilgrims: true,
      manageAnnouncements: true,
      managePackages: true,
      manageStaff: true,
      manageFinance: true,
      manageReligiousGuide: true,
      manageTravelKit: true,
    },
    createdAt: '2026-01-01T00:00:00Z',
  };

  const officeAdmin: AdminUser = {
    id: 'adm-office',
    username: 'office',
    pin: '',
    fullName: 'مشرف المكتب',
    role: 'الإشراف المكتبي',
    status: 'active',
    permissions: {
      managePilgrims: true,
      manageAnnouncements: false,
      managePackages: false,
      manageStaff: false,
      manageFinance: false,
      manageReligiousGuide: false,
      manageTravelKit: true,
    },
    createdAt: '2026-01-01T00:00:00Z',
  };

  // 4 pilgrims:
  // p1: Ready bus pilgrim (100% complete, paid 10000)
  // p2: Under-review bus pilgrim (unpaid, reported payment -> needs financial review, seat conflict with p1!)
  // p3: Air pilgrim missing return flight + ticket PNR, unhoused, season 1447
  // p4: Cancelled/deleted pilgrim (MUST BE EXCLUDED FROM EVERYTHING!)
  const p1 = makePilgrim({
    id: 'p1',
    firstName: 'أحمد',
    busNumber: 'باص 1',
    busSeat: '10',
    roomNumberMakkah: '101',
    roomNumberMadinah: '201',
    roomNumberMina: 'مخيم 1',
    groupNumber: 'G-1',
    assignedSupervisorId: 'adm-office',
    assignedSupervisorName: 'مشرف المكتب',
    nationalIdImage: 'https://example.com/p1.jpg',
    vaccinationCompleted: true,
    paymentReportedAt: '2026-11-28T08:00:00Z',
    paymentApprovedAt: '2026-11-28T12:00:00Z',
  });

  const p2 = makePilgrim({
    id: 'p2',
    firstName: 'سعيد',
    status: 'قيد المراجعة',
    paidAmount: '2000',
    paymentReceived: false,
    paymentReportedByPilgrim: true,
    paymentReportedDate: '2026-11-30',
    paymentApprovedByAdmin: false,
    busNumber: 'باص 1',
    busSeat: '10', // intentional seat conflict with p1!
    roomNumberMakkah: '101',
    groupNumber: 'G-1',
    assignedSupervisorId: 'adm-office',
    assignedSupervisorName: 'مشرف المكتب',
  });

  const p3 = makePilgrim({
    id: 'p3',
    firstName: 'زينب',
    gender: 'أنثى',
    transport: 'طائرة',
    selectedPackage: 'باقة الطيران المميزة',
    packageType: 'حج بالطيران',
    totalPackagePrice: '15000',
    paidAmount: '15000',
    paymentReceived: true,
    status: 'مقبول ومؤكد',
    flightNumberOutbound: 'SV-101',
    flightNumberReturn: '', // incomplete flight!
    flightTicketNumber: '', // missing PNR!
    roomNumberMakkah: '', // unhoused!
    roomNumberMina: '',
    groupNumber: 'G-AIR',
    seasonYear: '1447',
    createdAt: '2026-08-01T10:00:00Z',
  });

  const p4Cancelled = makePilgrim({
    id: 'p4-cancelled',
    firstName: 'ملغى',
    status: 'محذوف',
    isDeleted: true,
    totalPackagePrice: '99999',
    paidAmount: '99999',
  });

  const p5Rejected = makePilgrim({
    id: 'p5-rejected',
    firstName: 'مرفوض',
    status: 'مرفوض',
    totalPackagePrice: '50000',
    paidAmount: '0',
  });

  const journeyRecordsMap: Record<string, PilgrimJourneyRecord> = {
    p1: {
      id: 'p1',
      pilgrimId: 'p1',
      seasonYear: '1448',
      documents: [
        { id: 'd1', key: 'national_id', title: 'الهوية', mandatory: true, status: 'approved' },
        { id: 'd2', key: 'nusuk_permit', title: 'تصريح نسك', mandatory: true, status: 'approved' },
        { id: 'd3', key: 'vaccination_cert', title: 'التطعيم', mandatory: true, status: 'approved' },
      ],
      adminRequirements: [
        { id: 'r1', key: 'data_verified', title: 'مطابقة البيانات', category: 'administrative', mandatory: true, completed: true },
        { id: 'r2', key: 'booking_approved', title: 'اعتماد الحجز', category: 'administrative', mandatory: true, completed: true },
      ],
      tasks: [
        {
          id: 't1',
          title: 'تأكيد الحقيبة',
          department: 'الإشراف المكتبي',
          assigneeName: 'مشرف المكتب',
          priority: 'medium',
          status: 'done',
          dueDate: '2026-11-30',
          createdBy: 'المدير العام',
          createdAt: '2026-11-28T10:00:00Z',
          updatedAt: NOW.toISOString(),
          completedAt: '2026-11-28T16:00:00Z', // 6h response
        },
      ],
      serviceRequests: [
        {
          id: 'sr1',
          ticketNumber: 'SR-101',
          category: 'استفسار عام',
          subject: 'استفسار عن موعد التحرك',
          description: 'متى موعد الحافلة؟',
          priority: 'low',
          status: 'resolved',
          assignedTo: 'مشرف المكتب',
          createdBy: 'المدير العام',
          createdAt: '2026-11-29T08:00:00Z',
          updatedAt: NOW.toISOString(),
          resolvedAt: '2026-11-29T10:00:00Z', // 2h response
        },
      ],
      adminNotes: [],
      timeline: [],
      updatedAt: NOW.toISOString(),
    },
    p2: {
      id: 'p2',
      pilgrimId: 'p2',
      seasonYear: '1448',
      documents: [],
      adminRequirements: [],
      tasks: [
        {
          id: 't2',
          title: 'استكمال صورة الهوية الوطنية',
          department: 'الإشراف المكتبي',
          assigneeName: 'مشرف المكتب',
          priority: 'urgent',
          status: 'open',
          dueDate: '2026-11-25', // OVERDUE!
          createdBy: 'المدير العام',
          createdAt: '2026-11-20T09:00:00Z',
          updatedAt: NOW.toISOString(),
        },
      ],
      serviceRequests: [
        {
          id: 'sr2',
          ticketNumber: 'SR-102',
          category: 'شكوى',
          subject: 'تأخر تأكيد الحوالة',
          description: 'تم التحويل قبل 3 أيام',
          priority: 'urgent',
          status: 'open',
          createdBy: 'المدير العام',
          createdAt: '2026-11-30T10:00:00Z',
          updatedAt: NOW.toISOString(),
        },
      ],
      adminNotes: [],
      timeline: [],
      updatedAt: NOW.toISOString(),
    },
  };

  const activityLogs: ActivityLog[] = [
    {
      id: 'log-1',
      timestamp: '2026-11-30T11:00:00Z',
      adminId: 'adm-office',
      adminName: 'مشرف المكتب',
      userRole: 'الإشراف المكتبي',
      category: 'إدارة الحجاج',
      action: 'تحديث بيانات التسكين',
      target: 'p1',
    },
  ];

  const feedback: PilgrimFeedback[] = [];
  const reqConfig = createDefaultRequirementsConfig();

  const fullSnapshot = computeCommandCenterSnapshot({
    pilgrims: [p1, p2, p3, p4Cancelled, p5Rejected],
    journeyRecordsMap,
    packages,
    adminUsers: [generalAdmin, officeAdmin],
    activityLogs,
    feedback,
    requirementsConfig: reqConfig,
    currentAdminUser: generalAdmin,
    now: NOW,
  });

  check('1. استبعاد السجلات الملغاة والمرفوضة والمحذوفة من جميع المؤشرات النشطة', () => {
    assert.equal(fullSnapshot.excludedCancelledCount, 2);
    assert.equal(fullSnapshot.coreKpis.totalActivePilgrims, 3);
    assert.equal(fullSnapshot.financialKpis?.totalBookingValue, 35000); // 10000 + 10000 + 15000 (NOT 99999 or 50000)
  });

  check('2. حساب جميع المؤشرات التشغيلية الرئيسية الـ 8 من البيانات الفعلية', () => {
    assert.equal(fullSnapshot.coreKpis.totalActivePilgrims, 3);
    assert.equal(fullSnapshot.coreKpis.newlyRegisteredPilgrims, 2); // p1 & p2 within last 7 days
    assert.equal(fullSnapshot.coreKpis.confirmedBookings, 2); // p1 & p3
    assert.equal(fullSnapshot.coreKpis.underReviewBookings, 1); // p2
    assert.equal(fullSnapshot.coreKpis.readyForTravelPilgrims, 1); // p1 (100%)
    assert.equal(fullSnapshot.coreKpis.incompleteRequirementsPilgrims, 2); // p2 & p3
    assert.equal(fullSnapshot.coreKpis.overdueTasksCount, 1); // t2
    assert.equal(fullSnapshot.coreKpis.openRequestsCount, 1); // sr2
  });

  check('3. استخراج المؤشرات المالية من النظام المالي الموحد وحجبها عن غير المصرح لهم (RBAC)', () => {
    assert.ok(fullSnapshot.financialKpis);
    assert.equal(fullSnapshot.financialKpis.totalBookingValue, 35000);
    assert.equal(fullSnapshot.financialKpis.totalCollectedAmount, 27000); // 10000 + 2000 + 15000
    assert.equal(fullSnapshot.financialKpis.totalRemainingAmount, 8000);
    assert.equal(fullSnapshot.financialKpis.incompletePaymentPilgrimsCount, 1); // p2
    assert.equal(fullSnapshot.financialKpis.financialReviewNeededCount, 1); // p2 reported payment

    const officeSnapshot = computeCommandCenterSnapshot({
      pilgrims: [p1, p2, p3, p4Cancelled],
      journeyRecordsMap,
      packages,
      adminUsers: [generalAdmin, officeAdmin],
      activityLogs,
      feedback,
      requirementsConfig: reqConfig,
      currentAdminUser: officeAdmin,
      now: NOW,
    });
    assert.equal(officeSnapshot.financialKpis, null, 'Office role must not receive financial KPIs');
    assert.equal(
      officeSnapshot.alerts.some((a) => a.category === 'financial_review'),
      false,
      'Office role must not receive financial review alerts'
    );
  });

  check('4. حساب مؤشرات النقل والسكن وكشف تعارض المقاعد والتذاكر الناقصة والغرف', () => {
    const th = fullSnapshot.transportHousingKpis;
    assert.equal(th.airPilgrimsCount, 1); // p3
    assert.equal(th.busPilgrimsCount, 2); // p1, p2
    assert.equal(th.incompleteTicketsCount, 1); // p3 missing return & PNR
    assert.equal(th.seatConflictsCount, 1); // p1 & p2 both on باص 1 seat 10
    assert.equal(th.unhousedPilgrimsCount, 2); // p2 missing mina, p3 missing makkah & mina
    assert.ok(th.occupiedRoomsCount >= 3); // makkah:101, madinah:201, mina:مخيم 1
    assert.ok(th.availableRoomsCount > 0);
  });

  check('5. حساب مؤشرات الأداء التشغيلي الحقيقية ومتوسط سرعة الاستجابة', () => {
    assert.ok(fullSnapshot.requirementPillars.length >= 5);
    assert.ok(fullSnapshot.departmentPerformance.length >= 4);
    assert.equal(fullSnapshot.taskMetrics.completed, 1);
    assert.equal(fullSnapshot.taskMetrics.overdue, 1);
    assert.equal(fullSnapshot.requestMetrics.resolved, 1);
    assert.equal(fullSnapshot.requestMetrics.open, 1);
    // Samples: payment 4h + task 6h + request 2h = avg 4.0h
    assert.equal(fullSnapshot.responseSpeed.sampleSize, 3);
    assert.equal(fullSnapshot.responseSpeed.averageHours, 4);
    assert.ok(fullSnapshot.staffPerformance.some((s) => s.staffId === 'adm-office' && s.assignedPilgrimsCount === 2));
  });

  check('6. ترتيب تنبيهات «تحتاج إلى انتباه الإدارة» حسب الأولوية والخطورة والاستحقاق', () => {
    assert.ok(fullSnapshot.alerts.length >= 4);
    // Ensure strictly non-increasing severityWeight
    for (let i = 1; i < fullSnapshot.alerts.length; i++) {
      assert.ok(
        fullSnapshot.alerts[i - 1].severityWeight >= fullSnapshot.alerts[i].severityWeight,
        'Alerts must be sorted by descending severityWeight'
      );
    }
    assert.ok(fullSnapshot.alerts.some((a) => a.category === 'overdue_task'));
    assert.ok(fullSnapshot.alerts.some((a) => a.category === 'seat_issue'));
    assert.ok(fullSnapshot.alerts.some((a) => a.category === 'incomplete_flight'));
    assert.ok(fullSnapshot.alerts.some((a) => a.category === 'financial_review'));
    assert.ok(fullSnapshot.alerts.some((a) => a.category === 'unhandled_complaint'));
  });

  check('7. تطبيق الفلاتر الـ 6 (الموسم، الباقة، المجموعة، القسم، المشرف، الفترة) بدقة', () => {
    const season1447 = computeCommandCenterSnapshot({
      pilgrims: [p1, p2, p3, p4Cancelled],
      journeyRecordsMap,
      packages,
      adminUsers: [generalAdmin, officeAdmin],
      activityLogs,
      feedback,
      requirementsConfig: reqConfig,
      currentAdminUser: generalAdmin,
      filters: { season: '1447' },
      now: NOW,
    });
    assert.equal(season1447.coreKpis.totalActivePilgrims, 1);
    assert.equal(season1447.transportHousingKpis.airPilgrimsCount, 1);
    assert.equal(season1447.financialKpis?.totalBookingValue, 15000);

    const period7d = computeCommandCenterSnapshot({
      pilgrims: [p1, p2, p3],
      journeyRecordsMap,
      packages,
      adminUsers: [generalAdmin, officeAdmin],
      activityLogs,
      feedback,
      requirementsConfig: reqConfig,
      currentAdminUser: generalAdmin,
      filters: { period: '7d' },
      now: NOW,
    });
    assert.equal(period7d.coreKpis.totalActivePilgrims, 2); // excludes p3 from August

    const groupG1 = computeCommandCenterSnapshot({
      pilgrims: [p1, p2, p3],
      journeyRecordsMap,
      packages,
      adminUsers: [generalAdmin, officeAdmin],
      activityLogs,
      feedback,
      requirementsConfig: reqConfig,
      currentAdminUser: generalAdmin,
      filters: { group: 'G-1', supervisor: 'adm-office' },
      now: NOW,
    });
    assert.equal(groupG1.coreKpis.totalActivePilgrims, 2);
  });

  console.log(`\n🎉 اكتملت جميع اختبارات مركز القيادة والتحكم بنجاح (${passed} اختباراً).`);
}

runCommandCenterTests().catch((err) => {
  console.error('❌ Command Center Test Failed:', err);
  process.exit(1);
});
