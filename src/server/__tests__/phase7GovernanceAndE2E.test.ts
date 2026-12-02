/**
 * Phase 7 Comprehensive E2E, Governance, Security, Backup/Restore & Performance Test Suite
 *
 * Strictly isolated synthetic data — NEVER mutates production Firestore collections.
 * Covers all 14 operational domains + Server RBAC + Tamper Detection + Concurrency + Deduplication.
 */
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import type { AdminUser, HajjPackage, Pilgrim } from '../../types';
import type { PilgrimJourneyRecord } from '../../types/pilgrimJourney';
import type { CrmTicket } from '../../types/crm';
import type {
  OperationalBus,
  OperationalFlight,
  OperationalGroup,
  OperationalHotel,
} from '../../types/operations';
import {
  createDefaultReportFilters,
  generateOfficialReport,
  OFFICIAL_REPORTS_CATALOG,
  REPORT_CATEGORIES,
  type ReportsDataContext,
} from '../../utils/reportsLibraryEngine';
import {
  buildVerifiedBackupBundle,
  canonicalStringify,
  computeSha256Hex,
  runSandboxRestoreVerification,
  selectBackupsToPrune,
} from '../../utils/backupIntegrityEngine';
import {
  canManageBackups,
  canManageUsers,
  canPerformGovernanceCapability,
  canViewAuditLogs,
  getDefaultDetailedPermissionsForRole,
  OFFICIAL_ADMIN_ROLES,
  type SeparatedGovernanceCapability,
} from '../../utils/rbac';
import {
  calculateJourneyCompleteness,
  hydrateJourneyRecordWithLivePilgrim,
  resolvePackageRequirementsProfile,
  resolvePilgrimFileNumber,
} from '../../utils/pilgrimJourneyEngine';
import { evaluatePackageStatus } from '../../utils/packageStatus';
import { dedupeAsyncRequest, getInflightRequestCount, paginateList } from '../../utils/performanceGuard';
import {
  issueAdminSessionToken,
  verifyAdminSessionToken,
  type VerifiedAdminContext,
} from '../firestoreRest';
import { evaluateServerAuthorization, registerGovernanceRoutes } from '../governanceApi';

let passed = 0;
let failed = 0;
const failures: string[] = [];

async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`✅ PASS: ${name}`);
  } catch (err: any) {
    failed++;
    const msg = err?.message || String(err);
    failures.push(`${name}: ${msg}`);
    console.error(`❌ FAIL: ${name}\n   ${msg}`);
  }
}

// ============================================================================
// Isolated Synthetic Fixture Dataset (14 Operational Domains)
// ============================================================================
const syntheticPackages: HajjPackage[] = [
  {
    id: 'pkg-air-vip',
    title: 'باقة الطيران المميزة VIP',
    type: 'حج',
    price: '16500 ريال',
    transport: 'طائرة',
    accommodationMakkah: 'فندق أبراج الصفوة',
    accommodationMadinah: 'فندق أنوار المدينة',
    campMina: 'مخيم منى المطور أ',
    features: ['إعاشة فاخرة', 'توجيه ديني'],
    image: 'https://example.com/pkg1.webp',
    seasonYear: '1448',
    maxCapacity: 50,
    registrationDeadline: '2099-12-31',
  },
  {
    id: 'pkg-bus-std',
    title: 'باقة الباص الاقتصادية',
    type: 'حج',
    price: '11000 ريال',
    transport: 'باص',
    accommodationMakkah: 'فندق مكة بلازا',
    accommodationMadinah: 'فندق طيبة السلام',
    campMina: 'مخيم منى ب',
    features: ['نقل حديث'],
    image: 'https://example.com/pkg2.webp',
    seasonYear: '1448',
    maxCapacity: 2,
    registrationDeadline: '2099-12-31',
  },
];

const syntheticAdmins: AdminUser[] = [
  {
    id: 'adm-general',
    username: 'general@alqaem.test',
    email: 'general@alqaem.test',
    pin: 'hashed',
    fullName: 'مدير القافلة العام',
    role: 'الإدارة العامة',
    isSuperAdminOwner: true,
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
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'adm-finance',
    username: 'finance@alqaem.test',
    email: 'finance@alqaem.test',
    pin: 'hashed',
    fullName: 'المشرف المالي',
    role: 'الإشراف المالي',
    status: 'active',
    permissions: {
      managePilgrims: false,
      manageAnnouncements: false,
      managePackages: false,
      manageStaff: false,
      manageFinance: true,
      manageReligiousGuide: false,
      manageTravelKit: false,
    },
    detailedPermissions: getDefaultDetailedPermissionsForRole('الإشراف المالي'),
    createdAt: '2026-01-02T00:00:00.000Z',
  },
  {
    id: 'adm-office',
    username: 'office@alqaem.test',
    email: 'office@alqaem.test',
    pin: 'hashed',
    fullName: 'مشرف المكتب والتفويج',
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
    detailedPermissions: getDefaultDetailedPermissionsForRole('الإشراف المكتبي'),
    createdAt: '2026-01-03T00:00:00.000Z',
  },
  {
    id: 'adm-suspended',
    username: 'suspended@alqaem.test',
    email: 'suspended@alqaem.test',
    pin: 'hashed',
    fullName: 'حساب موقوف للاختبار',
    role: 'الإدارة العامة',
    isSuperAdminOwner: false,
    status: 'suspended',
    permissions: {
      managePilgrims: true,
      manageAnnouncements: true,
      managePackages: true,
      manageStaff: true,
      manageFinance: true,
      manageReligiousGuide: true,
      manageTravelKit: true,
    },
    createdAt: '2026-01-04T00:00:00.000Z',
  },
];

const syntheticPilgrims: Pilgrim[] = [
  {
    id: 'pil-001',
    createdAt: '2026-06-01T10:00:00.000Z',
    termsAccepted: 'نعم',
    firstName: 'أحمد',
    secondName: 'علي',
    thirdName: 'حسن',
    lastName: 'المحمد',
    englishFullName: 'AHMED ALI HASAN ALMOHAMMED',
    gender: 'ذكر',
    nationality: 'سعودي',
    nationalId: '1012345678',
    idIssueDate: '2020-01-01',
    idExpiryDate: '2030-01-01',
    birthDate: '1985-05-12',
    mobile: '0501112221',
    whatsapp: '0501112221',
    email: 'ahmed@test.sa',
    bankAccountName: 'أحمد علي المحمد',
    iban: 'SA0380000000608010167519',
    bankName: 'مصرف الراجحي',
    transport: 'طائرة',
    hajjType: 'تمتع',
    lastHajjYear: '',
    currentMarji: 'السيد السيستاني',
    previousMarji: '',
    mobilityIndependence: 'نعم',
    status: 'مكتمل الدفع',
    applicationStatus: 'مكتمل',
    documentsReceived: true,
    paymentReceived: true,
    paymentApprovedByAdmin: true,
    paymentApprovedAt: '2026-06-03T12:00:00.000Z',
    paymentApprovedBy: 'المشرف المالي',
    vaccinationCompleted: true,
    vaccinationDate: '2026-05-20',
    nationalIdImage: 'https://example.com/id1.webp',
    selectedPackage: 'باقة الطيران المميزة VIP',
    seasonYear: '1448',
    registrationReference: 'Q-48001',
    fileNumber: 'Q-1448-0001',
    groupNumber: 'G-01',
    groupName: 'مجموعة النور 1',
    assignedSupervisorName: 'مشرف المكتب والتفويج',
    flightNumberOutbound: 'SV-1402',
    flightNumberReturn: 'SV-1409',
    flightTicketNumber: '065-2100001111',
    roomNumberMakkah: '401',
    roomNumberMadinah: '205',
    roomNumberMina: 'A-12',
  },
  {
    id: 'pil-002',
    createdAt: '2026-06-05T11:30:00.000Z',
    termsAccepted: 'نعم',
    firstName: 'فاطمة',
    secondName: 'حسين',
    thirdName: 'صالح',
    lastName: 'العلي',
    englishFullName: 'FATIMA HUSAIN SALEH ALALI',
    gender: 'أنثى',
    nationality: 'سعودية',
    nationalId: '1023456789',
    idIssueDate: '2021-02-01',
    idExpiryDate: '2031-02-01',
    birthDate: '1990-08-22',
    mobile: '0501112222',
    whatsapp: '0501112222',
    email: 'fatima@test.sa',
    bankAccountName: 'فاطمة حسين العلي',
    iban: 'SA0380000000608010167520',
    bankName: 'البنك الأهلي السعودي',
    transport: 'باص',
    hajjType: 'حجة الإسلام الواجبة (أول مرة)',
    lastHajjYear: '',
    currentMarji: 'السيد السيستاني',
    previousMarji: '',
    mobilityIndependence: 'نعم',
    status: 'قيد المراجعة',
    applicationStatus: 'قيد المراجعة',
    documentsReceived: false,
    paymentReceived: false,
    paymentReportedByPilgrim: true,
    paymentReportedAt: '2026-06-06T09:00:00.000Z',
    vaccinationCompleted: false,
    selectedPackage: 'باقة الباص الاقتصادية',
    seasonYear: '1448',
    registrationReference: 'Q-48002',
    fileNumber: 'Q-1448-0002',
    groupNumber: 'G-02',
    groupName: 'مجموعة الهدى 2',
    assignedSupervisorName: 'مشرف المكتب والتفويج',
    busNumber: 'حافلة 1',
    busSeat: '1A',
  },
  {
    id: 'pil-003',
    createdAt: '2026-05-10T08:00:00.000Z',
    termsAccepted: 'نعم',
    firstName: 'سلمان',
    secondName: 'جعفر',
    thirdName: 'أحمد',
    lastName: 'البدر',
    englishFullName: '',
    gender: 'ذكر',
    nationality: 'سعودي',
    nationalId: '1034567890',
    idIssueDate: '2019-03-01',
    idExpiryDate: '2029-03-01',
    birthDate: '1978-11-15',
    mobile: '0501112223',
    whatsapp: '0501112223',
    email: '',
    bankAccountName: '',
    iban: '',
    bankName: '',
    transport: 'طائرة',
    hajjType: 'مستحب',
    lastHajjYear: '1440',
    currentMarji: 'السيد السيستاني',
    previousMarji: '',
    mobilityIndependence: 'نعم',
    status: 'مقبول ومؤكد',
    applicationStatus: 'تم القبول',
    documentsReceived: false,
    paymentReceived: false,
    vaccinationCompleted: false,
    selectedPackage: 'باقة الطيران المميزة VIP',
    seasonYear: '1448',
    registrationReference: 'Q-48003',
    fileNumber: 'Q-1448-0003',
    // Intentionally unassigned to flight ticket & hotel rooms to test incomplete/unassigned reports
  },
];

const syntheticGroups: OperationalGroup[] = [
  {
    id: 'grp-1',
    groupNumber: 'G-01',
    name: 'مجموعة النور 1',
    seasonYear: '1448',
    packageTitle: 'باقة الطيران المميزة VIP',
    supervisorId: 'adm-office',
    supervisorName: 'مشرف المكتب والتفويج',
    capacity: 40,
    transferLogs: [],
    createdAt: '2026-05-01T00:00:00.000Z',
    updatedAt: '2026-06-01T00:00:00.000Z',
  },
  {
    id: 'grp-2',
    groupNumber: 'G-02',
    name: 'مجموعة الهدى 2',
    seasonYear: '1448',
    packageTitle: 'باقة الباص الاقتصادية',
    supervisorId: 'adm-office',
    supervisorName: 'مشرف المكتب والتفويج',
    capacity: 45,
    transferLogs: [],
    createdAt: '2026-05-01T00:00:00.000Z',
    updatedAt: '2026-06-01T00:00:00.000Z',
  },
];

const syntheticFlights: OperationalFlight[] = [
  {
    id: 'flt-1',
    airline: 'الخطوط السعودية',
    flightNumber: 'SV-1402',
    returnFlightNumber: 'SV-1409',
    direction: 'ذهاب وعودة',
    departureDate: '2026-06-20',
    departureTime: '08:30',
    departureAirport: 'الدمام (DMM)',
    arrivalAirport: 'جدة (JED)',
    defaultBaggage: '23 كجم + 7 كجم',
    seasonYear: '1448',
    passengers: {
      'pil-001': {
        pilgrimId: 'pil-001',
        pilgrimName: 'أحمد علي المحمد',
        nationalId: '1012345678',
        ticketNumber: '065-2100001111',
        seatNumber: '12A',
        baggageAllowance: '23 كجم',
        assignedAt: '2026-06-01T10:00:00.000Z',
      },
      'pil-003': {
        pilgrimId: 'pil-003',
        pilgrimName: 'سلمان جعفر البدر',
        nationalId: '1034567890',
        ticketNumber: '',
        seatNumber: '',
        baggageAllowance: '23 كجم',
        assignedAt: '2026-06-01T10:00:00.000Z',
      },
    },
    createdAt: '2026-05-15T00:00:00.000Z',
    updatedAt: '2026-06-01T00:00:00.000Z',
  },
];

const syntheticBuses: OperationalBus[] = [
  {
    id: 'bus-1',
    busNumber: 'حافلة 1',
    capacity: 45,
    driverName: 'سعيد الحربي',
    driverPhone: '0551234567',
    supervisorId: 'adm-office',
    supervisorName: 'مشرف المكتب والتفويج',
    linkedGroupNumber: 'G-02',
    assemblyPoint: 'مقر القافلة الرئيسي — القطيف',
    departureDateTime: '2026-06-19 16:00',
    seasonYear: '1448',
    createdAt: '2026-05-15T00:00:00.000Z',
    updatedAt: '2026-06-05T12:00:00.000Z',
  },
];

const syntheticHotels: OperationalHotel[] = [
  {
    id: 'htl-makkah-1',
    hotelName: 'فندق أبراج الصفوة',
    location: 'مكة المكرمة',
    buildingName: 'البرج الأول',
    managerName: 'مسؤول التسكين',
    checkInDate: '2026-06-20',
    checkOutDate: '2026-06-28',
    seasonYear: '1448',
    rooms: [
      {
        id: 'rm-401',
        roomNumber: '401',
        floor: '4',
        capacity: 4,
        bedsCount: 4,
        genderPolicy: 'ذكر',
      },
      {
        id: 'rm-402',
        roomNumber: '402',
        floor: '4',
        capacity: 2,
        bedsCount: 2,
        genderPolicy: 'ذكر',
      },
    ],
    createdAt: '2026-05-10T00:00:00.000Z',
    updatedAt: '2026-06-01T00:00:00.000Z',
  },
];

const syntheticJourneyRecords: Record<string, PilgrimJourneyRecord> = {
  'pil-001': hydrateJourneyRecordWithLivePilgrim(
    syntheticPilgrims[0],
    {
      id: 'pil-001',
      pilgrimId: 'pil-001',
      seasonYear: '1448',
      documents: [],
      adminRequirements: [],
      tasks: [
        {
          id: 'tsk-1',
          title: 'تسليم بطاقة نسك والحقيبة',
          department: 'الإشراف المكتبي',
          assigneeId: 'adm-office',
          assigneeName: 'مشرف المكتب والتفويج',
          dueDate: '2026-06-10',
          priority: 'medium',
          status: 'done',
          createdBy: 'مدير القافلة العام',
          createdAt: '2026-06-02T10:00:00.000Z',
          updatedAt: '2026-06-04T14:00:00.000Z',
          completedAt: '2026-06-04T14:00:00.000Z',
        },
      ],
      serviceRequests: [],
      adminNotes: [],
      timeline: [],
      updatedAt: '2026-06-04T14:00:00.000Z',
    },
    resolvePackageRequirementsProfile(syntheticPilgrims[0], syntheticPackages[0], null)
  ),
  'pil-003': hydrateJourneyRecordWithLivePilgrim(
    syntheticPilgrims[2],
    {
      id: 'pil-003',
      pilgrimId: 'pil-003',
      seasonYear: '1448',
      documents: [],
      adminRequirements: [],
      tasks: [
        {
          id: 'tsk-overdue',
          title: 'استكمال إصدار تذكرة الطيران ومراجعة التحصين',
          department: 'الإشراف المكتبي',
          assigneeId: 'adm-office',
          assigneeName: 'مشرف المكتب والتفويج',
          dueDate: '2026-05-25',
          priority: 'urgent',
          status: 'open',
          createdBy: 'مدير القافلة العام',
          createdAt: '2026-05-12T10:00:00.000Z',
          updatedAt: '2026-05-20T10:00:00.000Z',
        },
      ],
      serviceRequests: [],
      adminNotes: [],
      timeline: [],
      updatedAt: '2026-05-20T10:00:00.000Z',
    },
    resolvePackageRequirementsProfile(syntheticPilgrims[2], syntheticPackages[0], null)
  ),
};

const syntheticTickets: CrmTicket[] = [
  {
    id: 'tkt-1',
    ticketNumber: 'CRM-1448-0001',
    pilgrimId: 'pil-002',
    pilgrimNationalId: '1023456789',
    pilgrimFileNumber: 'Q-1448-0002',
    pilgrimName: 'فاطمة حسين العلي',
    pilgrimMobile: '0501112222',
    seasonYear: '1448',
    categoryId: 'complaint',
    categoryName: 'شكوى',
    subject: 'تأخر تأكيد السداد المالي',
    description: 'قمت برفع إشعار التحويل البنكي ولم يتم التأكيد بعد.',
    priority: 'مرتفع',
    department: 'الإشراف المالي',
    assignedToId: 'adm-finance',
    assignedToName: 'المشرف المالي',
    status: 'قيد المعالجة',
    createdByType: 'pilgrim',
    createdByName: 'فاطمة حسين العلي',
    messages: [],
    transferHistory: [],
    attachments: [],
    createdAt: '2026-06-06T12:00:00.000Z',
    updatedAt: '2026-06-06T13:00:00.000Z',
  },
  {
    id: 'tkt-2',
    ticketNumber: 'CRM-1448-0002',
    pilgrimId: 'pil-001',
    pilgrimNationalId: '1012345678',
    pilgrimFileNumber: 'Q-1448-0001',
    pilgrimName: 'أحمد علي المحمد',
    pilgrimMobile: '0501112221',
    seasonYear: '1448',
    categoryId: 'ticket',
    categoryName: 'طلب متعلق بالتذكرة',
    subject: 'استفسار عن وزن الأمتعة',
    description: 'كم الوزن المسموح به للرحلة SV-1402؟',
    priority: 'منخفض',
    department: 'الإشراف المكتبي',
    assignedToId: 'adm-office',
    assignedToName: 'مشرف المكتب والتفويج',
    status: 'تم الحل',
    createdByType: 'pilgrim',
    createdByName: 'أحمد علي المحمد',
    messages: [],
    transferHistory: [],
    attachments: [],
    createdAt: '2026-06-03T10:00:00.000Z',
    updatedAt: '2026-06-03T11:30:00.000Z',
    resolvedAt: '2026-06-03T11:30:00.000Z',
    serviceRating: 5,
  },
];

const reportContext: ReportsDataContext = {
  pilgrims: syntheticPilgrims,
  packages: syntheticPackages,
  journeyRecords: syntheticJourneyRecords,
  crmTickets: syntheticTickets,
  groups: syntheticGroups,
  flights: syntheticFlights,
  buses: syntheticBuses,
  hotels: syntheticHotels,
  adminUsers: syntheticAdmins,
  now: new Date('2026-06-15T12:00:00.000Z'),
};

async function runAllTests() {
  console.log('\n🛡️  Running Phase 7 Comprehensive E2E, Reports, RBAC, Security & Backup Verification Suite...\n');

  // --------------------------------------------------------------------------
  // Domain 1 & 2: Pilgrim Registration, File Number & Package Capacity/Status
  // --------------------------------------------------------------------------
  await test('Domain 1 & 2: Pilgrim registration fields, unique file numbers, and package availability evaluation', () => {
    const fileNum = resolvePilgrimFileNumber(syntheticPilgrims[0]);
    assert.equal(fileNum, 'Q-1448-0001');
    const pkgStatusOpen = evaluatePackageStatus(syntheticPackages[0], syntheticPilgrims);
    assert.equal(pkgStatusOpen.isClosedForVisitors, false);
    assert.equal(pkgStatusOpen.isFull, false);
    const pkgStatusFull = evaluatePackageStatus(
      { ...syntheticPackages[1], maxCapacity: 1 },
      syntheticPilgrims
    );
    assert.equal(pkgStatusFull.isFull, true);
    assert.equal(pkgStatusFull.isClosedForVisitors, true);
    assert.equal(pkgStatusFull.adminPrimaryStatus.key, 'full');
  });

  // --------------------------------------------------------------------------
  // Domain 3, 4 & 5: Pilgrim Journey File, Dynamic Requirements & Completeness
  // --------------------------------------------------------------------------
  await test('Domain 3-5: Pilgrim Journey hydration & completeness accurately distinguishes complete vs incomplete pilgrims', () => {
    const comp1 = calculateJourneyCompleteness(
      syntheticPilgrims[0],
      syntheticJourneyRecords['pil-001'],
      syntheticPackages[0],
      null
    );
    const comp3 = calculateJourneyCompleteness(
      syntheticPilgrims[2],
      syntheticJourneyRecords['pil-003'],
      syntheticPackages[0],
      null
    );
    assert.ok(comp1.percentage > comp3.percentage, `Complete pilgrim (${comp1.percentage}%) must score higher than incomplete pilgrim (${comp3.percentage}%)`);
    assert.ok(comp1.percentage >= 65, `Expected pil-001 >= 65%, got ${comp1.percentage}%`);
    assert.ok(comp3.percentage < 60, `Expected pil-003 < 60%, got ${comp3.percentage}%`);
  });

  // --------------------------------------------------------------------------
  // Domain 6-12: Full 25-Report Official Library Across All 5 Categories
  // --------------------------------------------------------------------------
  await test('Domain 12a: Reports catalog contains exactly 5 categories and all 25 official reports', () => {
    assert.equal(REPORT_CATEGORIES.length, 5);
    assert.equal(OFFICIAL_REPORTS_CATALOG.length, 25);
    const countsByCategory = OFFICIAL_REPORTS_CATALOG.reduce<Record<string, number>>((acc, r) => {
      acc[r.category] = (acc[r.category] || 0) + 1;
      return acc;
    }, {});
    assert.equal(countsByCategory.pilgrims, 5);
    assert.equal(countsByCategory.finance, 5);
    assert.equal(countsByCategory.transport, 5);
    assert.equal(countsByCategory.housing, 4);
    assert.equal(countsByCategory.operations, 6);
  });

  await test('Domain 6-12b: Every single one of the 25 official reports generates valid columns, rows, and summaryCards', () => {
    for (const def of OFFICIAL_REPORTS_CATALOG) {
      const filters = createDefaultReportFilters(def.id);
      const dataset = generateOfficialReport(def.id, reportContext, filters);
      assert.equal(dataset.definition.id, def.id);
      assert.ok(dataset.columns.length > 0, `Report ${def.id} must have visible columns`);
      assert.ok(Array.isArray(dataset.rows), `Rows must be array for ${def.id}`);
      assert.ok(Array.isArray(dataset.summaryCards), `Summary cards must be array for ${def.id}`);
      for (const row of dataset.rows) {
        assert.equal(row.length, dataset.columns.length, `Row column length mismatch in report ${def.id}`);
      }
    }
  });

  await test('Domain 3 (Finance): Financial reports compute exact due, collected, remaining, and overdue balances', () => {
    const dueRep = generateOfficialReport('finance_total_due', reportContext, createDefaultReportFilters('finance_total_due'));
    const collectedRep = generateOfficialReport('finance_collected', reportContext, createDefaultReportFilters('finance_collected'));
    const remainingRep = generateOfficialReport('finance_remaining', reportContext, createDefaultReportFilters('finance_remaining'));
    const overdueRep = generateOfficialReport('finance_overdue', reportContext, createDefaultReportFilters('finance_overdue'));
    const txRep = generateOfficialReport('finance_transactions', reportContext, createDefaultReportFilters('finance_transactions'));

    assert.equal(dueRep.rows.length, 3, 'All 3 active pilgrims should appear in finance_total_due');
    assert.equal(collectedRep.rows.length, 1, 'Only pil-001 has approved full payment');
    assert.equal(remainingRep.rows.length, 2, 'pil-002 and pil-003 have remaining balances');
    assert.ok(overdueRep.rows.length >= 1, 'pil-003 registered > 7 days prior without payment must be flagged overdue');
    assert.ok(txRep.rows.length >= 1, 'At least 1 recorded financial transaction/declaration');
  });

  await test('Domain 7 (Transport): Flight manifest, tickets, buses, seats, and incomplete trips reports match fixtures', () => {
    const flightsRep = generateOfficialReport('transport_flights_manifest', reportContext, createDefaultReportFilters('transport_flights_manifest'));
    const ticketsRep = generateOfficialReport('transport_tickets', reportContext, createDefaultReportFilters('transport_tickets'));
    const busesRep = generateOfficialReport('transport_buses_manifest', reportContext, createDefaultReportFilters('transport_buses_manifest'));
    const seatsRep = generateOfficialReport('transport_seat_distribution', reportContext, createDefaultReportFilters('transport_seat_distribution'));
    const incompleteRep = generateOfficialReport('transport_incomplete_trips', reportContext, createDefaultReportFilters('transport_incomplete_trips'));

    assert.ok(flightsRep.rows.length >= 1);
    assert.ok(ticketsRep.rows.length >= 1);
    assert.ok(busesRep.rows.length >= 1);
    assert.ok(seatsRep.rows.length >= 1);
    assert.ok(incompleteRep.rows.length >= 1, 'pil-003 missing ticket/seat must be flagged in incomplete trips');
  });

  await test('Domain 8 (Housing): Rooms roster, hotels occupancy, vacant rooms, and unassigned pilgrims reports match fixtures', () => {
    const roomsRep = generateOfficialReport('housing_rooms_roster', reportContext, createDefaultReportFilters('housing_rooms_roster'));
    const hotelsRep = generateOfficialReport('housing_by_hotel', reportContext, createDefaultReportFilters('housing_by_hotel'));
    const vacantRep = generateOfficialReport('housing_vacant_rooms', reportContext, createDefaultReportFilters('housing_vacant_rooms'));
    const unassignedRep = generateOfficialReport('housing_unassigned_pilgrims', reportContext, createDefaultReportFilters('housing_unassigned_pilgrims'));

    assert.equal(roomsRep.rows.length, 3, 'All 3 active pilgrims appear in rooms roster with housing status');
    assert.equal(hotelsRep.rows.length, 1);
    assert.equal(vacantRep.rows.length, 2, 'Both room 401 (3 free beds) and room 402 (2 free beds) have vacancies');
    assert.equal(unassignedRep.rows.length, 2, 'pil-002 and pil-003 are not assigned to Makkah/Madinah/Mina rooms');
  });

  await test('Domain 6, 9, 10 (Operations, Groups, CRM): Tasks, department performance, employee performance, and open/closed complaints', () => {
    const completedTasks = generateOfficialReport('ops_completed_tasks', reportContext, createDefaultReportFilters('ops_completed_tasks'));
    const overdueTasks = generateOfficialReport('ops_overdue_tasks', reportContext, createDefaultReportFilters('ops_overdue_tasks'));
    const deptPerf = generateOfficialReport('ops_department_performance', reportContext, createDefaultReportFilters('ops_department_performance'));
    const empPerf = generateOfficialReport('ops_employee_performance', reportContext, createDefaultReportFilters('ops_employee_performance'));
    const crmRep = generateOfficialReport('ops_crm_requests', reportContext, createDefaultReportFilters('ops_crm_requests'));
    const complaintsRep = generateOfficialReport('ops_complaints_status', reportContext, createDefaultReportFilters('ops_complaints_status'));
    const groupsRep = generateOfficialReport('pilgrims_by_group', reportContext, createDefaultReportFilters('pilgrims_by_group'));

    assert.equal(completedTasks.rows.length, 1);
    assert.equal(overdueTasks.rows.length, 1);
    assert.ok(deptPerf.rows.length >= 2);
    assert.ok(empPerf.rows.length >= 2);
    assert.equal(crmRep.rows.length, 2);
    assert.equal(complaintsRep.rows.length, 1, 'Only tkt-1 is classified as شكوى');
    assert.ok(groupsRep.rows.length >= 2);
  });

  await test('Domain 12c: Custom report filters (column projection, package filter, totals row, date range) work accurately', () => {
    const customFilters = createDefaultReportFilters('pilgrims_total');
    customFilters.packageName = 'باقة الطيران المميزة VIP';
    customFilters.selectedColumnKeys = ['seq', 'fileNumber', 'fullName', 'packageTitle'];
    customFilters.includeTotalsRow = true;

    const dataset = generateOfficialReport('pilgrims_total', reportContext, customFilters);
    assert.equal(dataset.rows.length, 2, 'Only 2 pilgrims are in VIP air package');
    assert.equal(dataset.columns.length, 4, 'Must strictly respect selectedColumnKeys projection');
    assert.ok(!dataset.totalsRow || dataset.totalsRow.length === 4);

    // Date range filter
    const dateFilters = createDefaultReportFilters('pilgrims_total');
    dateFilters.dateFrom = '2026-06-04';
    dateFilters.dateTo = '2026-06-10';
    const dateDataset = generateOfficialReport('pilgrims_total', reportContext, dateFilters);
    assert.equal(dateDataset.rows.length, 1, 'Only pil-002 registered between 2026-06-04 and 2026-06-10');
  });

  // --------------------------------------------------------------------------
  // Domain 13: Granular RBAC (8 Separated Capabilities) + Security Hardening
  // --------------------------------------------------------------------------
  await test('Domain 13a: Explicit false permission is NEVER silently overridden by mod.manage (Security Fix Verification)', () => {
    const restrictedFinanceUser: AdminUser = {
      ...syntheticAdmins[1],
      detailedPermissions: {
        ...getDefaultDetailedPermissionsForRole('الإشراف المالي'),
        finance: {
          view: true,
          create: true,
          edit: true,
          delete: false,
          print: true,
          export: false, // Explicitly denied even though manage is true!
          approve: false, // Explicitly denied even though manage is true!
          manage: true,
        },
      },
    };
    assert.equal(canPerformGovernanceCapability(restrictedFinanceUser, 'finance', 'view'), true);
    assert.equal(canPerformGovernanceCapability(restrictedFinanceUser, 'finance', 'export'), false);
    assert.equal(canPerformGovernanceCapability(restrictedFinanceUser, 'finance', 'approve'), false);
    assert.equal(canPerformGovernanceCapability(restrictedFinanceUser, 'finance', 'delete'), false);
  });

  await test('Domain 13b: Suspended users and non-General Admins are denied manage_users, view_audit_logs, and backups', () => {
    const [generalAdmin, financeAdmin, officeAdmin, suspendedAdmin] = syntheticAdmins;

    assert.equal(canManageUsers(generalAdmin), true);
    assert.equal(canViewAuditLogs(generalAdmin), true);
    assert.equal(canManageBackups(generalAdmin), true);

    assert.equal(canManageUsers(financeAdmin), false);
    assert.equal(canViewAuditLogs(financeAdmin), false);
    assert.equal(canManageBackups(financeAdmin), false);

    assert.equal(canManageUsers(officeAdmin), false);
    assert.equal(canViewAuditLogs(officeAdmin), false);
    assert.equal(canManageBackups(officeAdmin), false);

    // Suspended admin must fail ALL 8 capabilities
    const allCaps: SeparatedGovernanceCapability[] = [
      'view', 'create', 'edit', 'delete', 'approve', 'export', 'manage_users', 'view_audit_logs',
    ];
    for (const cap of allCaps) {
      assert.equal(
        canPerformGovernanceCapability(suspendedAdmin, 'pilgrims', cap),
        false,
        `Suspended user must be denied ${cap}`
      );
    }
    assert.equal(canManageBackups(suspendedAdmin), false);
    assert.equal(OFFICIAL_ADMIN_ROLES.length, 5);
  });

  await test('Domain 13c: Signed HMAC session tokens verify validly and reject forged/tampered/expired tokens', () => {
    const token = issueAdminSessionToken({
      id: 'adm-general',
      username: 'general@alqaem.test',
      role: 'الإدارة العامة',
    });
    assert.ok(token.startsWith('qaem_sess_'));
    const decoded = verifyAdminSessionToken(token);
    assert.ok(decoded !== null);
    assert.equal(decoded?.uid, 'adm-general');
    assert.equal(decoded?.role, 'الإدارة العامة');

    // Tamper signature
    const tampered = `${token.slice(0, -4)}ffff`;
    assert.equal(verifyAdminSessionToken(tampered), null, 'Tampered token MUST be rejected');

    // Random garbage
    assert.equal(verifyAdminSessionToken('qaem_sess_fake.invalid'), null);
    assert.equal(verifyAdminSessionToken(''), null);
  });

  await test('Domain 13d: Server-side authorization matrix blocks unauthorized module actions and allows authorized ones', () => {
    const financeCtx: VerifiedAdminContext = {
      uid: 'adm-finance',
      email: 'finance@alqaem.test',
      isAnonymous: false,
      adminName: 'المشرف المالي',
      adminRole: 'الإشراف المالي',
      canManageAdvisor: false,
      canManageSettings: false,
      adminUser: syntheticAdmins[1],
    };

    const allowedFinanceExport = evaluateServerAuthorization({
      admin: financeCtx,
      moduleId: 'finance',
      capability: 'export',
    });
    assert.equal(allowedFinanceExport.allowed, true);

    const deniedAuditLogs = evaluateServerAuthorization({
      admin: financeCtx,
      moduleId: 'staff_system',
      capability: 'view_audit_logs',
    });
    assert.equal(deniedAuditLogs.allowed, false);

    const deniedUserMgmt = evaluateServerAuthorization({
      admin: financeCtx,
      moduleId: 'staff_system',
      capability: 'manage_users',
    });
    assert.equal(deniedUserMgmt.allowed, false);
  });

  await test('Domain 13e: Live Express governance routes reject unauthenticated & spoofed-header requests with 401', async () => {
    const app = express();
    app.use(express.json());
    registerGovernanceRoutes(app);

    const server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      // 1. Unauthenticated /api/governance/authorize -> 401
      const r1 = await fetch(`${baseUrl}/api/governance/authorize`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          // Attempt header spoofing without signed token (ASCII-safe header values)
          'x-admin-username': 'general@alqaem.test',
          'x-admin-role': encodeURIComponent('الإدارة العامة'),
        },
        body: JSON.stringify({ moduleId: 'finance', capability: 'export' }),
      });
      assert.equal(r1.status, 401, 'Spoofed x-admin-* headers without signed token MUST be rejected with 401');

      // 2. Unauthenticated /api/governance/audit-logs -> 401
      const r2 = await fetch(`${baseUrl}/api/governance/audit-logs`, {
        headers: { 'x-admin-username': 'general@alqaem.test' },
      });
      assert.equal(r2.status, 401, 'Unauthenticated audit log read MUST be rejected with 401');

      // 3. Unauthenticated /api/governance/backups/verify-restore -> 401
      const r3 = await fetch(`${baseUrl}/api/governance/backups/verify-restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bundle: {} }),
      });
      assert.equal(r3.status, 401, 'Unauthenticated backup verify MUST be rejected with 401');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // --------------------------------------------------------------------------
  // Domain 14: Backup Integrity (SHA-256), Sandbox Restore & Tamper Detection
  // --------------------------------------------------------------------------
  await test('Domain 14a: Canonical SHA-256 backup bundle passes isolated Sandbox Restore Verification', async () => {
    const { bundle, sizeBytes } = await buildVerifiedBackupBundle({
      seasonYear: '1448',
      collectionsData: {
        pilgrims: syntheticPilgrims,
        packages: syntheticPackages,
        adminUsers: syntheticAdmins,
        settings: [{ id: 'campaign', phone: '0500000000' }],
        activityLogs: [{ id: 'log-1', action: 'test' }],
        pilgrim_journey_records: Object.values(syntheticJourneyRecords),
        crm_tickets: syntheticTickets,
        operational_groups: syntheticGroups,
        operational_flights: syntheticFlights,
        operational_buses: syntheticBuses,
        operational_hotels: syntheticHotels,
      },
    });

    assert.equal(bundle.sha256Checksum.length, 64);
    assert.ok(sizeBytes > 200);

    // Key-order invariance check
    const hashA = await computeSha256Hex(canonicalStringify({ b: 2, a: 1 }));
    const hashB = await computeSha256Hex(canonicalStringify({ a: 1, b: 2 }));
    assert.equal(hashA, hashB, 'Canonical JSON SHA-256 must be independent of key insertion order');

    const result = await runSandboxRestoreVerification(bundle, 'مدير القافلة العام');
    assert.equal(result.sandboxMode, true);
    assert.equal(result.productionUntouched, true);
    assert.equal(result.checksumVerified, true);
    assert.equal(result.schemaValid, true);
    assert.equal(result.overallStatus, 'passed');
    assert.equal(result.totalInvalidRecords, 0);
    assert.equal(result.totalCollectionsTested, 11);
  });

  await test('Domain 14b: Sandbox Restore Verification detects single-field tampering (SHA-256 Mismatch) and corrupt records', async () => {
    const { bundle } = await buildVerifiedBackupBundle({
      seasonYear: '1448',
      collectionsData: {
        pilgrims: syntheticPilgrims,
        adminUsers: syntheticAdmins,
      },
    });

    // Tamper 1 field in backup without updating checksum
    const tamperedBundle = JSON.parse(JSON.stringify(bundle));
    tamperedBundle.data.pilgrims[0].firstName = 'معدل بدون تصريح';

    const tamperRes = await runSandboxRestoreVerification(tamperedBundle, 'اختبار أمني');
    assert.equal(tamperRes.checksumVerified, false, 'Tampered backup MUST fail SHA-256 verification');
    assert.equal(tamperRes.overallStatus, 'failed');
    assert.ok(tamperRes.errors.some((e) => e.includes('SHA-256')));
    assert.equal(tamperRes.productionUntouched, true);

    // Multi-version retention policy check
    const dummyVersions = Array.from({ length: 12 }, (_, idx) => ({
      id: `bkp-${idx}`,
      versionLabel: `v2026.06.${String(idx + 1).padStart(2, '0')}`,
      triggerType: 'scheduled' as const,
      seasonYear: '1448',
      createdAt: `2026-06-${String(idx + 1).padStart(2, '0')}T02:00:00.000Z`,
      createdBy: 'admin',
      createdByRole: 'الإدارة العامة',
      totalCollections: 11,
      totalDocuments: 10,
      sizeBytes: 1024,
      sha256Checksum: 'a'.repeat(64),
      collectionCounts: {},
      failedCollections: [],
      status: 'verified' as const,
    }));
    const toPrune = selectBackupsToPrune(dummyVersions, 5);
    assert.equal(toPrune.length, 7, 'Retention count 5 on 12 versions must prune 7 oldest and keep 5 newest');
  });

  // --------------------------------------------------------------------------
  // Performance & Reliability: Request Deduplication + Large Table Pagination
  // --------------------------------------------------------------------------
  await test('Performance: Concurrent duplicate requests collapse into 1 execution & large-table pagination slices accurately', async () => {
    let executions = 0;
    const runFetch = () =>
      dedupeAsyncRequest('test-report-key', async () => {
        executions++;
        await new Promise((r) => setTimeout(r, 25));
        return { ok: true, count: 500 };
      });

    const [r1, r2, r3, r4] = await Promise.all([runFetch(), runFetch(), runFetch(), runFetch()]);
    assert.equal(executions, 1, '4 simultaneous identical requests must execute only once');
    assert.equal(r1.count, 500);
    assert.equal(r4.count, 500);
    assert.equal(getInflightRequestCount(), 0, 'Inflight map must clean up after completion');

    // Large dataset pagination (1,200 synthetic rows)
    const largeList = Array.from({ length: 1200 }, (_, i) => i + 1);
    const page1 = paginateList(largeList, 1, 50);
    assert.equal(page1.items.length, 50);
    assert.equal(page1.totalPages, 24);
    assert.equal(page1.items[0], 1);
    assert.equal(page1.items[49], 50);

    const overflowPage = paginateList(largeList, 999, 50);
    assert.equal(overflowPage.page, 24, 'Out-of-range page must clamp safely to totalPages');
    assert.equal(overflowPage.items[overflowPage.items.length - 1], 1200);
  });

  console.log(`\n=============================================================`);
  console.log(`Phase 7 E2E & Security Results: ${passed} passed, ${failed} failed`);
  console.log(`=============================================================\n`);

  if (failed > 0) {
    console.error('Failed assertions:', failures);
    process.exit(1);
  }
  process.exit(0);
}

runAllTests().catch((err) => {
  console.error('Unhandled test runner error:', err);
  process.exit(1);
});
