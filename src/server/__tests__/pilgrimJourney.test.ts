import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { deleteDoc, doc, getDoc, setDoc } from 'firebase/firestore';
import { db } from '../../lib/firebase';
import type { AdminUser, HajjPackage, Pilgrim } from '../../types';
import {
  calculateJourneyCompleteness,
  createDefaultRequirementsConfig,
  deriveCurrentJourneyStage,
  hydrateJourneyRecordWithLivePilgrim,
  resolveJourneyAccessPolicy,
  resolvePackageRequirementsProfile,
  resolvePilgrimFileNumber,
  sanitizeJourneyRecordForPolicy,
  sanitizePilgrimForPolicy,
  validateCorePatchAgainstPolicy,
} from '../../utils/pilgrimJourneyEngine';
import { hashPasswordSecure } from '../../utils/pinAuth';
import { issueAdminSessionToken } from '../firestoreRest';
import { registerPilgrimJourneyRoutes } from '../pilgrimJourneyApi';

const TEST_PREFIX = `test_journey_${Date.now()}`;
const BUS_PILGRIM_ID = `${TEST_PREFIX}_bus_001`;
const AIR_PILGRIM_ID = `${TEST_PREFIX}_air_001`;
const STAFF_IDS = {
  general: `${TEST_PREFIX}_staff_general`,
  office: `${TEST_PREFIX}_staff_office`,
  finance: `${TEST_PREFIX}_staff_finance`,
  religious: `${TEST_PREFIX}_staff_religious`,
  cultural: `${TEST_PREFIX}_staff_cultural`,
};

function makeBusPilgrim(overrides: Partial<Pilgrim> = {}): Pilgrim {
  return {
    id: BUS_PILGRIM_ID,
    createdAt: new Date().toISOString(),
    termsAccepted: 'نعم',
    registrationReference: '99101',
    fileNumber: 'QAEM-1448-99101',
    firstName: 'أحمد',
    secondName: 'حسن',
    thirdName: 'علي',
    lastName: 'الاختباري',
    englishFullName: '',
    gender: 'ذكر',
    nationality: 'سعودي',
    nationalId: '1099887766',
    idIssueDate: '2020-01-01',
    idExpiryDate: '2030-01-01',
    birthDate: '1988-05-12',
    mobile: '0559988776',
    whatsapp: '0559988776',
    email: 'test.bus@example.com',
    bankAccountName: 'أحمد حسن الاختباري',
    iban: 'SA4420000001234567890123',
    bankName: 'مصرف الراجحي',
    transport: 'باص',
    hajjType: 'تمتع',
    lastHajjYear: 'لم يسبق له الحج',
    currentMarji: 'السيد علي السيستاني',
    previousMarji: 'السيد علي السيستاني',
    selectedPackage: 'باقة الحج بالباص — الذهبية',
    packageType: 'حج بالباص',
    totalPackagePrice: '12000',
    paidAmount: '0',
    paymentReceived: false,
    status: 'قيد المراجعة',
    seasonYear: '1448',
    ...overrides,
  };
}

function makeAirPilgrim(overrides: Partial<Pilgrim> = {}): Pilgrim {
  return {
    id: AIR_PILGRIM_ID,
    createdAt: new Date().toISOString(),
    termsAccepted: 'نعم',
    registrationReference: '99102',
    fileNumber: 'QAEM-1448-99102',
    firstName: 'فاطمة',
    secondName: 'محمد',
    thirdName: 'سالم',
    lastName: 'الاختباري',
    englishFullName: 'FATIMAH MOHAMMED AL-TEST',
    gender: 'أنثى',
    nationality: 'سعودي',
    nationalId: '1088776655',
    idIssueDate: '2020-01-01',
    idExpiryDate: '2030-01-01',
    birthDate: '1992-03-20',
    mobile: '0558877665',
    whatsapp: '0558877665',
    email: 'test.air@example.com',
    bankAccountName: 'فاطمة محمد الاختباري',
    iban: 'SA4420000009876543210987',
    bankName: 'مصرف الراجحي',
    transport: 'طائرة',
    hajjType: 'تمتع',
    lastHajjYear: 'لم يسبق له الحج',
    currentMarji: 'السيد علي السيستاني',
    previousMarji: 'السيد علي السيستاني',
    selectedPackage: 'باقة الحج بالطيران — VIP',
    packageType: 'حج بالطيران',
    totalPackagePrice: '16500',
    paidAmount: '16500',
    paymentReceived: true,
    status: 'مكتمل الدفع',
    flightNumberOutbound: 'SV-1448',
    flightNumberReturn: 'SV-1449',
    flightTicketNumber: 'PNR-QAEM88',
    roomNumberMakkah: 'M-405',
    roomNumberMina: 'C-12',
    groupNumber: 'GRP-AIR-01',
    assignedSupervisorId: STAFF_IDS.office,
    assignedSupervisorName: 'مشرف مكتب اختباري',
    nationalIdImage: 'https://example.com/id.jpg',
    vaccinationCompleted: true,
    seasonYear: '1448',
    ...overrides,
  };
}

async function runPilgrimJourneySuite() {
  let passed = 0;
  const check = async (name: string, fn: () => Promise<void> | void) => {
    await fn();
    passed += 1;
    console.log(`✅ [PASS] ${name}`);
  };

  const defaultConfig = createDefaultRequirementsConfig();
  const busPkg: HajjPackage = {
    id: 'pkg-bus-test',
    title: 'باقة الحج بالباص — الذهبية',
    type: 'حج بالباص',
    price: '12000',
    transport: 'حافلة VIP',
    accommodationMakkah: 'فندق مكة',
    accommodationMadinah: 'فندق المدينة',
    campMina: 'مخيم منى المطور',
    features: [],
    image: '',
  };
  const airPkg: HajjPackage = {
    id: 'pkg-air-test',
    title: 'باقة الحج بالطيران — VIP',
    type: 'حج بالطيران VIP',
    price: '16500',
    transport: 'طيران مباشر',
    accommodationMakkah: 'فندق أبراج مكة',
    accommodationMadinah: 'فندق المدينة المركزي',
    campMina: 'مخيم منى VIP',
    features: [],
    image: '',
  };
  const umrahPkg: HajjPackage = {
    id: 'pkg-umrah-test',
    title: 'باقة العمرة الرجبية',
    type: 'عمرة',
    price: '3500',
    transport: 'حافلة حديثة',
    accommodationMakkah: 'فندق قريب من الحرم',
    accommodationMadinah: 'فندق قريب من الحرم النبوي',
    campMina: '',
    features: [],
    image: '',
  };

  // =========================================================================
  // PART 1: Engine Unit Tests (Completeness, Package Profiles, RBAC Policy)
  // =========================================================================
  await check('1. حساب مؤشر اكتمال الملف ديناميكياً وتغيّره الفوري عند استكمال المتطلبات', () => {
    const partialBus = makeBusPilgrim();
    const busProfile = resolvePackageRequirementsProfile(partialBus, busPkg, defaultConfig);
    const record = hydrateJourneyRecordWithLivePilgrim(partialBus, null, busProfile);

    const compInitial = calculateJourneyCompleteness(partialBus, record, busPkg, defaultConfig);
    assert.ok(compInitial.percentage > 0 && compInitial.percentage < 50, `Expected low initial %, got ${compInitial.percentage}`);
    assert.equal(compInitial.missingSummary.length > 0, true);
    assert.equal(deriveCurrentJourneyStage(partialBus, compInitial).id, 'under_review');

    // Now complete all mandatory requirements on the same pilgrim
    const completedBus = makeBusPilgrim({
      status: 'مكتمل الدفع',
      paidAmount: '12000',
      paymentReceived: true,
      nationalIdImage: 'https://example.com/nid-bus.jpg',
      vaccinationCompleted: true,
      busNumber: 'باص 1',
      busSeat: '14',
      roomNumberMakkah: '205',
      roomNumberMadinah: '305',
      roomNumberMina: 'مخيم 4',
      groupNumber: 'G-01',
      assignedSupervisorName: 'أ. محمد المشرف',
    });
    const hydratedComplete = hydrateJourneyRecordWithLivePilgrim(completedBus, record, busProfile);
    // Mark all mandatory admin requirements completed and docs approved
    hydratedComplete.documents = hydratedComplete.documents.map((d) => ({ ...d, status: 'approved' }));
    hydratedComplete.adminRequirements = hydratedComplete.adminRequirements.map((r) => ({ ...r, completed: true }));

    const compFull = calculateJourneyCompleteness(completedBus, hydratedComplete, busPkg, defaultConfig);
    assert.equal(compFull.percentage, 100, `Expected 100%, got ${compFull.percentage}, missing: ${JSON.stringify(compFull.missingSummary)}`);
    assert.equal(compFull.missingSummary.length, 0);
    assert.equal(deriveCurrentJourneyStage(completedBus, compFull).id, 'ready_for_departure');
  });

  await check('2. تخصيص المتطلبات الإلزامية حسب نوع الباقة (حافلة مقابل طيران مقابل VIP مقابل عمرة)', () => {
    const vipAirPilgrim = makeAirPilgrim();
    const vipProfile = resolvePackageRequirementsProfile(vipAirPilgrim, airPkg, defaultConfig);
    assert.equal(vipProfile.profileKey, 'type:vip');

    const stdAirPilgrim = makeAirPilgrim({ selectedPackage: 'باقة الحج بالطيران — الأساسية' });
    const stdAirProfile = resolvePackageRequirementsProfile(stdAirPilgrim, null, defaultConfig);
    assert.equal(stdAirProfile.profileKey, 'type:air');
    assert.ok(stdAirProfile.mandatoryDocumentKeys.some((d) => d.key === 'flight_ticket_copy'));

    const umrahPilgrim = makeBusPilgrim({
      selectedPackage: umrahPkg.title,
      packageType: 'عمرة',
    });
    const umrahProfile = resolvePackageRequirementsProfile(umrahPilgrim, umrahPkg, defaultConfig);
    assert.equal(umrahProfile.requireHousingMina, false, 'Umrah must not require Mina camp');
    assert.equal(umrahProfile.requireHousingMakkah, true);

    // Custom package-specific override changes completeness dynamically
    const customConfig = createDefaultRequirementsConfig();
    customConfig.profiles[`pkg:${busPkg.id}`] = {
      ...resolvePackageRequirementsProfile(makeBusPilgrim(), busPkg, defaultConfig),
      profileKey: `pkg:${busPkg.id}`,
      label: busPkg.title,
      requireHousingMina: false,
      requireHousingMadinah: false,
      requireGroupAndSupervisor: false,
      mandatoryAdminRequirements: [],
    };
    const pPartial = makeBusPilgrim({ busNumber: 'باص 2', busSeat: '5', roomNumberMakkah: '101' });
    const profDefault = resolvePackageRequirementsProfile(pPartial, busPkg, defaultConfig);
    const profCustom = resolvePackageRequirementsProfile(pPartial, busPkg, customConfig);
    const compDefault = calculateJourneyCompleteness(pPartial, hydrateJourneyRecordWithLivePilgrim(pPartial, null, profDefault), busPkg, defaultConfig);
    const compCustom = calculateJourneyCompleteness(pPartial, hydrateJourneyRecordWithLivePilgrim(pPartial, null, profCustom), busPkg, customConfig);
    assert.ok(compCustom.percentage > compDefault.percentage, 'Relaxed custom package profile must raise completeness percentage');
  });

  await check('3. عزل الصلاحيات وإخفاء الحقول الحساسة في المحرك حسب الدور (RBAC Engine)', () => {
    const p = makeAirPilgrim({ iban: 'SA9900001111222233334444' });
    const prof = resolvePackageRequirementsProfile(p, airPkg, defaultConfig);
    const rec = hydrateJourneyRecordWithLivePilgrim(p, null, prof);

    const religiousUser: AdminUser = {
      id: 'u-rel',
      username: 'rel',
      pin: '',
      fullName: 'مرشد ديني',
      role: 'الإشراف الديني',
      permissions: { managePilgrims: false, manageAnnouncements: false, managePackages: false, manageStaff: false, manageFinance: false, manageReligiousGuide: true, manageTravelKit: false },
      createdAt: '',
    };
    const relPolicy = resolveJourneyAccessPolicy(religiousUser);
    assert.equal(relPolicy.canSearchByNationalId, false);
    assert.equal(relPolicy.canSearchByMobile, false);
    assert.equal(relPolicy.canViewFinancialDetails, false);
    const sanitizedForRel = sanitizePilgrimForPolicy(p, relPolicy);
    assert.equal(sanitizedForRel.nationalId, undefined);
    assert.equal(sanitizedForRel.mobile, undefined);
    assert.equal(sanitizedForRel.iban, undefined);
    assert.equal(sanitizedForRel.paidAmount, undefined);

    const sanitizedRec = sanitizeJourneyRecordForPolicy(rec, relPolicy);
    assert.equal(sanitizedRec.documents.length, 0);

    const financeUser: AdminUser = {
      id: 'u-fin',
      username: 'fin',
      pin: '',
      fullName: 'مشرف مالي',
      role: 'الإشراف المالي',
      permissions: { managePilgrims: false, manageAnnouncements: false, managePackages: false, manageStaff: false, manageFinance: true, manageReligiousGuide: false, manageTravelKit: false },
      createdAt: '',
    };
    const finPolicy = resolveJourneyAccessPolicy(financeUser);
    assert.equal(validateCorePatchAgainstPolicy({ paidAmount: 5000, paymentReceived: true }, finPolicy).allowed, true);
    assert.equal(validateCorePatchAgainstPolicy({ busNumber: 'باص 9' }, finPolicy).allowed, false);
  });

  // =========================================================================
  // PART 2: Live Isolated Integration Test Against Express Routes + Firestore
  // =========================================================================
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  registerPilgrimJourneyRoutes(app);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object', 'Ephemeral server must bind to a port');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const testPassword = 'QaemTest#2026Strong!';
  const testPasswordHash = await hashPasswordSecure(testPassword);

  const staffDocs: AdminUser[] = [
    {
      id: STAFF_IDS.general,
      username: `${TEST_PREFIX}_general@alqaemhajj.com`,
      email: `${TEST_PREFIX}_general@alqaemhajj.com`,
      pin: testPasswordHash,
      fullName: 'مدير عام اختباري',
      role: 'الإدارة العامة',
      status: 'active',
      permissions: { managePilgrims: true, manageAnnouncements: true, managePackages: true, manageStaff: true, manageFinance: true, manageReligiousGuide: true, manageTravelKit: true },
      createdAt: new Date().toISOString(),
    },
    {
      id: STAFF_IDS.office,
      username: `${TEST_PREFIX}_office@alqaemhajj.com`,
      email: `${TEST_PREFIX}_office@alqaemhajj.com`,
      pin: testPasswordHash,
      fullName: 'مشرف مكتب اختباري',
      role: 'الإشراف المكتبي',
      status: 'active',
      permissions: { managePilgrims: true, manageAnnouncements: false, managePackages: false, manageStaff: false, manageFinance: false, manageReligiousGuide: false, manageTravelKit: true },
      createdAt: new Date().toISOString(),
    },
    {
      id: STAFF_IDS.finance,
      username: `${TEST_PREFIX}_finance@alqaemhajj.com`,
      email: `${TEST_PREFIX}_finance@alqaemhajj.com`,
      pin: testPasswordHash,
      fullName: 'مشرف مالي اختباري',
      role: 'الإشراف المالي',
      status: 'active',
      permissions: { managePilgrims: false, manageAnnouncements: false, managePackages: false, manageStaff: false, manageFinance: true, manageReligiousGuide: false, manageTravelKit: false },
      createdAt: new Date().toISOString(),
    },
    {
      id: STAFF_IDS.religious,
      username: `${TEST_PREFIX}_religious@alqaemhajj.com`,
      email: `${TEST_PREFIX}_religious@alqaemhajj.com`,
      pin: testPasswordHash,
      fullName: 'مرشد ديني اختباري',
      role: 'الإشراف الديني',
      status: 'active',
      permissions: { managePilgrims: false, manageAnnouncements: false, managePackages: false, manageStaff: false, manageFinance: false, manageReligiousGuide: true, manageTravelKit: false },
      createdAt: new Date().toISOString(),
    },
    {
      id: STAFF_IDS.cultural,
      username: `${TEST_PREFIX}_cultural@alqaemhajj.com`,
      email: `${TEST_PREFIX}_cultural@alqaemhajj.com`,
      pin: testPasswordHash,
      fullName: 'مشرف ثقافي اختباري',
      role: 'الإشراف الثقافي',
      status: 'active',
      permissions: { managePilgrims: false, manageAnnouncements: true, managePackages: false, manageStaff: false, manageFinance: false, manageReligiousGuide: false, manageTravelKit: false, manageCultural: true },
      createdAt: new Date().toISOString(),
    },
  ];

  const tokens = {
    general: issueAdminSessionToken(staffDocs[0]),
    office: issueAdminSessionToken(staffDocs[1]),
    finance: issueAdminSessionToken(staffDocs[2]),
    religious: issueAdminSessionToken(staffDocs[3]),
    cultural: issueAdminSessionToken(staffDocs[4]),
  };

  try {
    // Seed ONLY isolated test records (never touching real pilgrims or staff)
    for (const s of staffDocs) {
      await setDoc(doc(db, 'adminUsers', s.id), s);
    }
    await setDoc(doc(db, 'pilgrims', BUS_PILGRIM_ID), makeBusPilgrim());
    await setDoc(doc(db, 'pilgrims', AIR_PILGRIM_ID), makeAirPilgrim());

    await check('4. رفض الطلبات غير الموثقة أو المنتحلة عبر X-Admin-Username بدون رمز جلسة موقّع (401)', async () => {
      const r1 = await fetch(`${baseUrl}/api/journey/search`);
      assert.equal(r1.status, 401);

      // Header spoofing attempt without valid signed token MUST fail with 401!
      const rSpoof = await fetch(`${baseUrl}/api/journey/search`, {
        headers: { 'X-Admin-Username': staffDocs[0].username, 'X-Admin-Id': staffDocs[0].id },
      });
      assert.equal(rSpoof.status, 401, 'Spoofed header without signed Bearer token must return 401');

      // Credential-verified POST /api/admin/session issues valid signed token
      const rSessBad = await fetch(`${baseUrl}/api/admin/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: staffDocs[0].username, password: 'wrong-password' }),
      });
      assert.equal(rSessBad.status, 401);

      const rSessOk = await fetch(`${baseUrl}/api/admin/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: staffDocs[0].username, password: testPassword }),
      });
      assert.equal(rSessOk.status, 200);
      const sessJson: any = await rSessOk.json();
      assert.ok(String(sessJson.token || '').startsWith('qaem_sess_'));
    });

    await check('5. البحث المرن برقم الملف والاسم والهوية والجوال والمجموعة مع فرض صلاحيات البحث', async () => {
      // Search by fileNumber (General Admin)
      const rFile = await fetch(
        `${baseUrl}/api/journey/search?q=${encodeURIComponent('QAEM-1448-99101')}&by=fileNumber`,
        { headers: { Authorization: `Bearer ${tokens.general}` } }
      );
      assert.equal(rFile.status, 200);
      const fileJson: any = await rFile.json();
      assert.ok(fileJson.items.some((x: any) => x.id === BUS_PILGRIM_ID));

      // Search by groupNumber (Religious Guide allowed, PII redacted!)
      const rGroup = await fetch(
        `${baseUrl}/api/journey/search?q=${encodeURIComponent('GRP-AIR-01')}&by=groupNumber`,
        { headers: { Authorization: `Bearer ${tokens.religious}` } }
      );
      assert.equal(rGroup.status, 200);
      const groupJson: any = await rGroup.json();
      const airMatch = groupJson.items.find((x: any) => x.id === AIR_PILGRIM_ID);
      assert.ok(airMatch, 'Religious supervisor should find pilgrim by groupNumber');
      assert.equal(airMatch.nationalId, undefined, 'Religious supervisor must not receive nationalId');
      assert.equal(airMatch.mobile, undefined, 'Religious supervisor must not receive mobile');

      // Religious supervisor attempting nationalId or mobile search -> 403
      const rForbiddenNid = await fetch(
        `${baseUrl}/api/journey/search?q=1099887766&by=nationalId`,
        { headers: { Authorization: `Bearer ${tokens.religious}` } }
      );
      assert.equal(rForbiddenNid.status, 403);

      const rForbiddenMob = await fetch(
        `${baseUrl}/api/journey/search?q=0559988776&by=mobile`,
        { headers: { Authorization: `Bearer ${tokens.cultural}` } }
      );
      assert.equal(rForbiddenMob.status, 403);
    });

    await check('6. الترابط الحي عبر الأقسام دون ازدواجية (Single Source of Truth -> Journey File والعكس)', async () => {
      // (A) Simulate direct update from Housing/Transport module on pilgrims/{BUS_PILGRIM_ID}
      await setDoc(
        doc(db, 'pilgrims', BUS_PILGRIM_ID),
        { busNumber: 'باص 3', busSeat: '21', roomNumberMakkah: 'M-777' },
        { merge: true }
      );

      // Immediately read from Journey File API -> must reflect live without duplicate record
      const rGet = await fetch(`${baseUrl}/api/journey/file/${BUS_PILGRIM_ID}`, {
        headers: { Authorization: `Bearer ${tokens.general}` },
      });
      assert.equal(rGet.status, 200);
      const payload: any = await rGet.json();
      assert.equal(payload.pilgrim.busNumber, 'باص 3');
      assert.equal(payload.pilgrim.busSeat, '21');
      assert.equal(payload.pilgrim.roomNumberMakkah, 'M-777');
      assert.equal(payload.fileNumber, resolvePilgrimFileNumber(makeBusPilgrim()));

      // (B) Edit from Journey File (Office Supervisor updates roomNumberMina & groupNumber) -> reflects directly on pilgrims/{BUS_PILGRIM_ID}
      const rPatch = await fetch(`${baseUrl}/api/journey/file/${BUS_PILGRIM_ID}/core`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokens.office}`,
        },
        body: JSON.stringify({
          patch: {
            roomNumberMina: 'مخيم 9',
            groupNumber: 'GRP-BUS-03',
            assignedSupervisorName: 'مشرف مكتب اختباري',
          },
        }),
      });
      assert.equal(rPatch.status, 200);
      const patchJson: any = await rPatch.json();
      assert.ok(patchJson.completeness.percentage > payload.completeness.percentage, 'Completeness must increase after filling housing & group');

      // Verify core pilgrims collection updated directly
      const rawPilgrimSnap = await getDoc(doc(db, 'pilgrims', BUS_PILGRIM_ID));
      const rawPilgrim = rawPilgrimSnap.data() as Pilgrim;
      assert.equal(rawPilgrim.roomNumberMina, 'مخيم 9');
      assert.equal(rawPilgrim.groupNumber, 'GRP-BUS-03');
    });

    await check('7. منع التعديل غير المصرح به على الخادم (403) وعزل البيانات بين المالي والمكتبي والديني', async () => {
      // Office supervisor tries to tamper with financial fields -> 403
      const rOfficeFinance = await fetch(`${baseUrl}/api/journey/file/${BUS_PILGRIM_ID}/core`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.office}` },
        body: JSON.stringify({ patch: { paidAmount: 12000, paymentReceived: true } }),
      });
      assert.equal(rOfficeFinance.status, 403, 'Office supervisor must get 403 on financial fields');

      // Finance supervisor tries to tamper with transport/housing -> 403
      const rFinanceBus = await fetch(`${baseUrl}/api/journey/file/${BUS_PILGRIM_ID}/core`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.finance}` },
        body: JSON.stringify({ patch: { busNumber: 'باص 99' } }),
      });
      assert.equal(rFinanceBus.status, 403, 'Finance supervisor must get 403 on transport fields');

      // Finance supervisor updates paidAmount & paymentReceived -> 200
      const rFinanceOk = await fetch(`${baseUrl}/api/journey/file/${BUS_PILGRIM_ID}/core`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.finance}` },
        body: JSON.stringify({ patch: { paidAmount: 12000, paymentReceived: true, status: 'مكتمل الدفع' } }),
      });
      assert.equal(rFinanceOk.status, 200);

      // Religious supervisor reads file -> sensitive PII & financial fields must be stripped
      const rRelFile = await fetch(`${baseUrl}/api/journey/file/${BUS_PILGRIM_ID}`, {
        headers: { Authorization: `Bearer ${tokens.religious}` },
      });
      assert.equal(rRelFile.status, 200);
      const relPayload: any = await rRelFile.json();
      assert.equal(relPayload.pilgrim.nationalId, undefined);
      assert.equal(relPayload.pilgrim.mobile, undefined);
      assert.equal(relPayload.pilgrim.iban, undefined);
      assert.equal(relPayload.financial ?? null, null);

      // Religious supervisor adds a note -> 200, and it appears in chronological timeline
      const rNote = await fetch(`${baseUrl}/api/journey/file/${BUS_PILGRIM_ID}/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.religious}` },
        body: JSON.stringify({
          actionType: 'add_admin_note',
          payload: {
            category: 'religious',
            visibility: 'all_staff',
            content: 'ملاحظة اختبارية من الإشراف الديني للتحقق من سجل الأحداث.',
          },
        }),
      });
      assert.equal(rNote.status, 200);
      const noteJson: any = await rNote.json();
      assert.ok(noteJson.timelineEvent?.title);
      assert.ok(noteJson.record.adminNotes.length >= 1);

      // Non-general-admin trying to modify package requirements config -> 403
      const rCfgForbid = await fetch(`${baseUrl}/api/journey/requirements-config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens.office}` },
        body: JSON.stringify({ profiles: defaultConfig.profiles }),
      });
      assert.equal(rCfgForbid.status, 403);
    });
  } finally {
    // Guaranteed cleanup of ALL isolated test records and closing ephemeral HTTP server
    await new Promise<void>((resolve) => server.close(() => resolve()));
    const cleanupTargets: Array<[string, string]> = [
      ['pilgrims', BUS_PILGRIM_ID],
      ['pilgrims', AIR_PILGRIM_ID],
      ['pilgrim_journey_records', BUS_PILGRIM_ID],
      ['pilgrim_journey_records', AIR_PILGRIM_ID],
      ['adminUsers', STAFF_IDS.general],
      ['adminUsers', STAFF_IDS.office],
      ['adminUsers', STAFF_IDS.finance],
      ['adminUsers', STAFF_IDS.religious],
      ['adminUsers', STAFF_IDS.cultural],
    ];
    for (const [col, id] of cleanupTargets) {
      try {
        await deleteDoc(doc(db, col, id));
      } catch {
        // ignore if already absent
      }
    }
  }

  console.log(`\n🎉 اكتملت جميع اختبارات ملف رحلة الحاج بنجاح مع تنظيف كافة السجلات التجريبية (${passed} اختباراً).`);
}

runPilgrimJourneySuite()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Pilgrim Journey Test Suite Failed:', err);
    process.exit(1);
  });
