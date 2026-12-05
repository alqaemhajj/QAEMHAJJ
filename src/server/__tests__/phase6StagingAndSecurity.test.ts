import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import {
  clearRevocationsForTesting,
  issueAdminSessionToken,
  verifyAdminSessionToken,
} from '../firestoreRest';
import {
  createStrictCorsMiddleware,
  createTieredRateLimiter,
  securityHeadersMiddleware,
  structuredApiErrorHandler,
} from '../securityMiddleware';
import { registerStaffAuthRoutes, type StaffAuthAdapter } from '../staffAuthApi';
import { registerPilgrimPortalRoutes, type PilgrimPortalAdapter } from '../pilgrimPortalApi';
import { registerCrmRoutes, type CrmDataAdapter } from '../crmApi';
import { registerOperationsRoutes, type OperationsServerAdapter } from '../operationsApi';
import { createDefaultCrmConfig } from '../../utils/crmEngine';
import { hashPasswordSecure } from '../../utils/pinAuth';
import type { AdminUser, Pilgrim, PilgrimNotification } from '../../types';
import type { PilgrimJourneyRecord } from '../../types/pilgrimJourney';
import type { CrmSettingsConfig, CrmTicket } from '../../types/crm';
import type { OperationalBus, OperationalFlight, OperationalGroup, OperationalHotel } from '../../types/operations';
import type { AtomicTxDriver } from '../../utils/operationsEngine';

async function runPhase6StagingAndSecuritySuite() {
  let passed = 0;
  const check = async (name: string, fn: () => Promise<void> | void) => {
    await fn();
    passed += 1;
    console.log(`  ✅ ${name}`);
  };

  console.log('\n🛡️ Phase 6 Staging & Production-Readiness Security Suite\n');
  clearRevocationsForTesting();

  // ==========================================================================
  // Seed Isolated Staging Dataset (5 Official Roles + Suspended Staff + 2 Pilgrims)
  // ==========================================================================
  const staffPassHash = await hashPasswordSecure('Qaem@2026!Secure');

  const basePerms = {
    managePilgrims: false,
    manageAnnouncements: false,
    managePackages: false,
    manageStaff: false,
    manageFinance: false,
    manageReligiousGuide: false,
    manageTravelKit: false,
  };

  const stagingAdmins: AdminUser[] = [
    {
      id: 'usr-general',
      username: 'general@alqaem.sa',
      email: 'general@alqaem.sa',
      pin: staffPassHash,
      totpEnabled: true,
      totpSecret: 'JBSWY3DPEHPK3PXP',
      fullName: 'مدير الإدارة العامة',
      role: 'الإدارة العامة',
      isSuperAdminOwner: true,
      status: 'active',
      sessionVersion: 1,
      permissions: {
        managePilgrims: true,
        manageAnnouncements: true,
        managePackages: true,
        manageStaff: true,
        manageFinance: true,
        manageReligiousGuide: true,
        manageTravelKit: true,
      },
      createdAt: '2026-01-01',
    },
    {
      id: 'usr-office',
      username: 'office@alqaem.sa',
      email: 'office@alqaem.sa',
      pin: staffPassHash,
      fullName: 'مشرف مكتبي',
      role: 'الإشراف المكتبي',
      status: 'active',
      sessionVersion: 1,
      permissions: { ...basePerms, managePilgrims: true, manageTravelKit: true },
      createdAt: '2026-01-01',
    },
    {
      id: 'usr-finance',
      username: 'finance@alqaem.sa',
      email: 'finance@alqaem.sa',
      pin: staffPassHash,
      fullName: 'مشرف مالي',
      role: 'الإشراف المالي',
      status: 'active',
      sessionVersion: 1,
      permissions: { ...basePerms, manageFinance: true },
      createdAt: '2026-01-01',
    },
    {
      id: 'usr-cultural',
      username: 'cultural@alqaem.sa',
      email: 'cultural@alqaem.sa',
      pin: staffPassHash,
      fullName: 'مشرف ثقافي',
      role: 'الإشراف الثقافي',
      status: 'active',
      sessionVersion: 1,
      permissions: { ...basePerms, manageAnnouncements: true },
      createdAt: '2026-01-01',
    },
    {
      id: 'usr-religious',
      username: 'religious@alqaem.sa',
      email: 'religious@alqaem.sa',
      pin: staffPassHash,
      fullName: 'مشرف ديني',
      role: 'الإشراف الديني',
      status: 'active',
      sessionVersion: 1,
      permissions: { ...basePerms, manageReligiousGuide: true },
      createdAt: '2026-01-01',
    },
    {
      id: 'usr-suspended',
      username: 'frozen@alqaem.sa',
      email: 'frozen@alqaem.sa',
      pin: staffPassHash,
      fullName: 'موظف موقوف',
      role: 'الإشراف المكتبي',
      status: 'suspended',
      sessionVersion: 1,
      permissions: { ...basePerms, managePilgrims: true },
      createdAt: '2026-01-01',
    },
  ];

  const makeStagingPilgrim = (overrides: Partial<Pilgrim> & { id: string; nationalId: string; registrationReference: string }): Pilgrim =>
    ({
      firstName: 'حسن',
      secondName: 'علي',
      thirdName: 'محمد',
      lastName: 'الأحمد',
      englishFullName: 'Hassan Ali Mohammed Al-Ahmad',
      idIssueDate: '2020-01-01',
      idExpiryDate: '2030-01-01',
      birthDate: '1990-01-01',
      gender: 'ذكر',
      nationality: 'سعودي',
      city: 'الأحساء',
      mobile: '0501112233',
      emergencyPhone: '0500000001',
      hasMedicalCondition: false,
      previousHajj: false,
      marji: 'السيستاني',
      needsWheelchair: false,
      selectedPackage: 'باقة القائم الذهبية (حافلة)',
      status: 'بانتظار مراجعة الإدارة',
      paymentReceived: false,
      paymentApprovedByAdmin: false,
      termsAccepted: true,
      createdAt: '2026-02-01T00:00:00.000Z',
      registrationDate: '2026-02-01',
      seasonYear: '1448',
      ...overrides,
    } as Pilgrim);

  const pilgrimsStore = new Map<string, Pilgrim>([
    [
      '1012345678_1448',
      makeStagingPilgrim({
        id: '1012345678_1448',
        registrationReference: 'QAEM-1448-A101',
        nationalId: '1012345678',
        adminNotes: 'ملاحظة إدارية سرية لا يجوز عرضها للحاج',
      } as any),
    ],
    [
      '1099887766_1448',
      makeStagingPilgrim({
        id: '1099887766_1448',
        registrationReference: 'QAEM-1448-B202',
        firstName: 'مريم',
        secondName: 'سالم',
        thirdName: 'أحمد',
        lastName: 'العلي',
        nationalId: '1099887766',
        gender: 'أنثى',
        nationality: 'سعودية',
        mobile: '0509998877',
        selectedPackage: 'باقة القائم المميزة (طيران)',
        status: 'مقبول ومؤكد',
        paymentReceived: true,
        paymentApprovedByAdmin: true,
        createdAt: '2026-02-02T00:00:00.000Z',
      }),
    ],
  ]);

  const journeyStore = new Map<string, PilgrimJourneyRecord>([
    [
      '1012345678_1448',
      {
        id: '1012345678_1448',
        pilgrimId: '1012345678_1448',
        seasonYear: '1448',
        documents: [],
        adminRequirements: [],
        tasks: [{ id: 'task-internal-1', title: 'مراجعة داخلية', department: 'الإشراف المكتبي', priority: 'high', status: 'open', createdAt: '2026-02-01', createdBy: 'مشرف' } as any],
        serviceRequests: [],
        adminNotes: [{ id: 'note-secret-1', content: 'ملاحظة سرية جداً عن الحاج', authorName: 'الإدارة', authorRole: 'الإدارة العامة', createdAt: '2026-02-01', visibility: 'internal' } as any],
        timeline: [],
        updatedAt: '2026-02-01',
      },
    ],
  ]);

  const notificationsStore = new Map<string, PilgrimNotification>([
    [
      'notif-p1',
      {
        id: 'notif-p1',
        notificationId: 'n1',
        pilgrimId: '1012345678',
        title: 'تحديث حجزك',
        body: 'تم استلام طلبك بنجاح.',
        priority: 'normal',
        isRead: false,
        createdAt: '2026-02-03T10:00:00.000Z',
      },
    ],
    [
      'notif-p2',
      {
        id: 'notif-p2',
        notificationId: 'n2',
        pilgrimId: '1099887766',
        title: 'تحديث خاص بحاج آخر',
        body: 'بيانات سرية لحاج آخر.',
        priority: 'normal',
        isRead: false,
        createdAt: '2026-02-03T11:00:00.000Z',
      },
    ],
  ]);

  let crmConfigStore: CrmSettingsConfig = createDefaultCrmConfig();
  const ticketsStore = new Map<string, CrmTicket>();
  const busesStore = new Map<string, OperationalBus>([
    [
      'bus-1',
      {
        id: 'bus-1',
        busNumber: 'حافلة 101',
        driverName: 'سعيد الحربي',
        driverPhone: '0505554433',
        supervisorName: 'مشرف الحافلة 1',
        assemblyPoint: 'ساحة الأحساء',
        departureDateTime: '2026-05-20T06:00:00Z',
        capacity: 45,
        seasonYear: '1448',
        createdAt: '2026-01-01',
        updatedAt: '2026-01-01',
      },
    ],
  ]);
  const hotelsStore = new Map<string, OperationalHotel>([
    [
      'hotel-makkah-1',
      {
        id: 'hotel-makkah-1',
        hotelName: 'فندق أجياد المتميز',
        buildingName: 'البرج أ',
        managerName: 'مسؤول السكن',
        checkInDate: '2026-05-21',
        checkOutDate: '2026-05-30',
        location: 'مكة المكرمة',
        seasonYear: '1448',
        rooms: [
          { id: 'room-305', roomNumber: '305', bedsCount: 2, capacity: 2, floor: '3', genderPolicy: 'ذكر' },
        ],
        createdAt: '2026-01-01',
        updatedAt: '2026-01-01',
      },
    ],
  ]);
  const flightsStore = new Map<string, OperationalFlight>();
  const groupsStore = new Map<string, OperationalGroup>();
  const locksStore = new Map<string, any>();

  const verifyStagingAdmin = async (req: express.Request) => {
    const authHeader = String(req.headers.authorization || '');
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    const token = match?.[1]?.trim() || '';
    const claim = verifyAdminSessionToken(token);
    if (!claim) {
      return { authorized: false, status: 401, error: 'رمز جلسة غير صالح أو ملغى.' };
    }
    const user = stagingAdmins.find((u) => u.id === claim.uid);
    if (!user) return { authorized: false, status: 403, error: 'حساب غير مصرح.' };
    if (user.status === 'suspended') return { authorized: false, status: 403, error: 'حساب مجمد.' };
    if ((user.sessionVersion || 1) > claim.sv) {
      return { authorized: false, status: 401, error: 'انتهت صلاحية الجلسة بسبب تحديث sessionVersion.' };
    }
    return {
      authorized: true,
      status: 200,
      admin: {
        uid: user.id,
        email: user.email || user.username,
        isAnonymous: false,
        adminName: user.fullName,
        adminRole: user.role,
        canManageAdvisor: user.role === 'الإدارة العامة',
        canManageSettings: user.role === 'الإدارة العامة',
        adminUser: user,
      },
    };
  };

  const verifyAdminOkWrapper = async (req: express.Request) => {
    const res = await verifyStagingAdmin(req);
    return { ok: res.authorized, admin: res.admin, status: res.status, error: res.error };
  };

  const staffAuthAdapter: StaffAuthAdapter = {
    listAdminUsers: async () => stagingAdmins,
    verifyAdmin: verifyStagingAdmin,
    recordAudit: async () => {},
  };

  const pilgrimPortalAdapter: PilgrimPortalAdapter = {
    verifyPilgrimIdentity: async (nat, ref) => {
      for (const p of pilgrimsStore.values()) {
        if (
          p.nationalId.trim() === nat.trim() &&
          (p.registrationReference || '').trim().toLowerCase() === ref.trim().toLowerCase()
        ) {
          return p;
        }
      }
      return null;
    },
    listAllPilgrimsForQrVerification: async () => Array.from(pilgrimsStore.values()),
    getJourneyRecord: async (pid) => journeyStore.get(pid) || null,
    listOwnNotifications: async (p) =>
      Array.from(notificationsStore.values()).filter(
        (n) => n.pilgrimId === p.nationalId || n.pilgrimId === p.id
      ),
    getNotificationById: async (id) => notificationsStore.get(id) || null,
    markNotificationRead: async (id, readAt) => {
      const existing = notificationsStore.get(id);
      if (existing) notificationsStore.set(id, { ...existing, isRead: true, readAt });
    },
    listScheduleEvents: async () => [],
    listGuideItems: async () => [],
    updatePilgrimSelfFields: async (pid, patch) => {
      const existing = pilgrimsStore.get(pid);
      if (!existing) return null;
      const merged = { ...existing, ...patch };
      pilgrimsStore.set(pid, merged);
      return merged;
    },
    recordAudit: async () => {},
  };

  const crmAdapter: CrmDataAdapter = {
    verifyPilgrimIdentity: pilgrimPortalAdapter.verifyPilgrimIdentity,
    listAllTickets: async () => Array.from(ticketsStore.values()),
    listTicketsByPilgrim: async (p) =>
      Array.from(ticketsStore.values()).filter(
        (t) => t.pilgrimNationalId === p.nationalId || t.pilgrimId === p.id
      ),
    getTicketById: async (ticketId) => ticketsStore.get(ticketId) || null,
    saveTicket: async (ticket) => {
      ticketsStore.set(ticket.id, ticket);
      return ticket;
    },
    mutateTicketAtomic: async (ticketId, mutator) => {
      const cur = ticketsStore.get(ticketId);
      if (!cur) return null;
      const next = mutator(cur);
      ticketsStore.set(ticketId, next);
      return next;
    },
    getConfig: async () => crmConfigStore,
    saveConfig: async (cfg) => {
      crmConfigStore = cfg;
      return cfg;
    },
    getPilgrimById: async (pilgrimId) => pilgrimsStore.get(pilgrimId) || null,
    syncJourneyTimeline: async () => {},
  };

  const memoryTxDriver: AtomicTxDriver = {
    async runTransaction(fn) {
      const getMap = (col: string): Map<string, any> => {
        if (col === 'pilgrims') return pilgrimsStore;
        if (col === 'operational_buses') return busesStore;
        if (col === 'operational_hotels') return hotelsStore;
        if (col === 'operational_flights') return flightsStore;
        if (col === 'operational_groups') return groupsStore;
        return locksStore;
      };
      return fn({
        async get(col, id) {
          const v = getMap(col).get(id);
          return v ? JSON.parse(JSON.stringify(v)) : null;
        },
        set(col, id, data) {
          getMap(col).set(id, JSON.parse(JSON.stringify(data)));
        },
        update(col, id, patch) {
          const m = getMap(col);
          const cur = m.get(id) || {};
          m.set(id, JSON.parse(JSON.stringify({ ...cur, ...patch })));
        },
        delete(col, id) {
          getMap(col).delete(id);
        },
      });
    },
  };

  const opsAdapter: OperationsServerAdapter = {
    txDriver: memoryTxDriver,
    loadLiveInventory: async () => ({
      pilgrims: Array.from(pilgrimsStore.values()),
      buses: Array.from(busesStore.values()),
      flights: Array.from(flightsStore.values()),
      hotels: Array.from(hotelsStore.values()),
      groups: Array.from(groupsStore.values()),
    }),
  };

  // Boot Staging Express Server on Ephemeral Port
  const app = express();
  app.use(securityHeadersMiddleware);
  app.use('/api', createStrictCorsMiddleware({ allowedOrigins: ['https://staging.alqaemhajj.com'] }));
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'al-qaem-portal-api', runtime: 'express-node', env: 'staging' });
  });
  app.use(
    '/api',
    createTieredRateLimiter({
      authWindowMs: 60_000,
      authMaxRequests: 12,
      mutationWindowMs: 60_000,
      mutationMaxRequests: 80,
      generalWindowMs: 60_000,
      generalMaxRequests: 120,
    })
  );
  app.use(express.json({ limit: '2mb' }));

  registerStaffAuthRoutes(app, staffAuthAdapter);
  registerPilgrimPortalRoutes(app, pilgrimPortalAdapter);
  registerCrmRoutes(app, { adapter: crmAdapter, verifyAdmin: verifyAdminOkWrapper });
  registerOperationsRoutes(app, { adapter: opsAdapter, verifyAdmin: verifyAdminOkWrapper });
  app.use('/api', structuredApiErrorHandler);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    // 1. Health & Security Headers & Strict CORS
    await check('Staging /api/health returns Express readiness + security headers (no wildcard CORS)', async () => {
      const r = await fetch(`${baseUrl}/api/health`, {
        headers: { Origin: 'https://staging.alqaemhajj.com' },
      });
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(r.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
      assert.equal(r.headers.get('access-control-allow-origin'), 'https://staging.alqaemhajj.com');
      assert.notEqual(r.headers.get('access-control-allow-origin'), '*');
      assert.ok((r.headers.get('cache-control') || '').includes('no-store'));
      const json = (await r.json()) as any;
      assert.equal(json.ok, true);
      assert.equal(json.runtime, 'express-node');
    });

    await check('Strict CORS rejects unauthorized cross-origin attacker domain with HTTP 403', async () => {
      const r = await fetch(`${baseUrl}/api/health`, {
        headers: { Origin: 'https://evil-attacker.example' },
      });
      assert.equal(r.status, 403);
      assert.equal(r.headers.get('access-control-allow-origin'), null);
    });

    // 2. Staff Auth Login, Redaction & 5-Role Matrix
    const tokensByRole: Record<string, string> = {};
    await check('All 5 admin roles authenticate via /api/auth/staff/login with pin & totpSecret redacted', async () => {
      for (const admin of stagingAdmins.filter((a) => a.status === 'active')) {
        const r = await fetch(`${baseUrl}/api/auth/staff/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: admin.username, password: 'Qaem@2026!Secure' }),
        });
        assert.equal(r.status, 200, `Login should succeed for ${admin.role}`);
        const json = (await r.json()) as any;
        assert.ok(json.token && json.token.startsWith('qaem_sess_'));
        assert.equal(json.user.pin, '', 'pin hash must NEVER be returned to client');
        assert.equal(json.user.totpSecret, undefined, 'totpSecret must NEVER be returned to client');
        tokensByRole[admin.role] = json.token;
      }
    });

    await check('Suspended staff account is blocked with HTTP 403 and wrong password returns HTTP 401', async () => {
      const rSusp = await fetch(`${baseUrl}/api/auth/staff/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'frozen@alqaem.sa', password: 'Qaem@2026!Secure' }),
      });
      assert.equal(rSusp.status, 403);

      const rBad = await fetch(`${baseUrl}/api/auth/staff/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'office@alqaem.sa', password: 'WrongPassword123!' }),
      });
      assert.equal(rBad.status, 401);
    });

    await check('Staff directory (/api/auth/staff/users) permits ONLY الإدارة العامة and blocks the other 4 roles (403)', async () => {
      const rGen = await fetch(`${baseUrl}/api/auth/staff/users`, {
        headers: { Authorization: `Bearer ${tokensByRole['الإدارة العامة']}` },
      });
      assert.equal(rGen.status, 200);
      const genJson = (await rGen.json()) as any;
      assert.ok(Array.isArray(genJson.users) && genJson.users.length === stagingAdmins.length);
      for (const u of genJson.users) {
        assert.equal(u.pin, '');
        assert.equal(u.totpSecret, undefined);
      }

      for (const otherRole of ['الإشراف المكتبي', 'الإشراف المالي', 'الإشراف الثقافي', 'الإشراف الديني']) {
        const rOther = await fetch(`${baseUrl}/api/auth/staff/users`, {
          headers: { Authorization: `Bearer ${tokensByRole[otherRole]}` },
        });
        assert.equal(rOther.status, 403, `${otherRole} must be blocked from viewing staff directory`);
      }
    });

    // 3. Session Revocation (Logout, Force-Revoke, sessionVersion bump)
    await check('POST /api/auth/staff/logout immediately revokes token so reuse returns HTTP 401', async () => {
      const tempToken = issueAdminSessionToken({
        id: 'usr-cultural',
        username: 'cultural@alqaem.sa',
        role: 'الإشراف الثقافي',
        sessionVersion: 1,
      });

      const rBefore = await fetch(`${baseUrl}/api/auth/staff/session`, {
        headers: { Authorization: `Bearer ${tempToken}` },
      });
      assert.equal(rBefore.status, 200);

      const rOut = await fetch(`${baseUrl}/api/auth/staff/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tempToken}` },
      });
      assert.equal(rOut.status, 200);
      const outJson = (await rOut.json()) as any;
      assert.equal(outJson.revoked, true);

      const rAfter = await fetch(`${baseUrl}/api/auth/staff/session`, {
        headers: { Authorization: `Bearer ${tempToken}` },
      });
      assert.equal(rAfter.status, 401, 'Revoked token must be rejected immediately');
    });

    await check('sessionVersion bump immediately invalidates older signed tokens with HTTP 401', async () => {
      const oldToken = issueAdminSessionToken({
        id: 'usr-finance',
        username: 'finance@alqaem.sa',
        role: 'الإشراف المالي',
        sessionVersion: 1,
      });
      const finUser = stagingAdmins.find((u) => u.id === 'usr-finance')!;
      finUser.sessionVersion = 2;

      const rStale = await fetch(`${baseUrl}/api/auth/staff/session`, {
        headers: { Authorization: `Bearer ${oldToken}` },
      });
      assert.equal(rStale.status, 401);
      finUser.sessionVersion = 1;
    });

    // 4. Pilgrim Portal API Isolation, Anti-Tampering & IDOR Protection
    await check('POST /api/pilgrim/portal/lookup isolates pilgrim data and strips internal adminNotes & tasks', async () => {
      const rOk = await fetch(`${baseUrl}/api/pilgrim/portal/lookup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          nationalId: '1012345678',
          registrationReference: 'QAEM-1448-A101',
        }),
      });
      assert.equal(rOk.status, 200);
      const json = (await rOk.json()) as any;
      assert.equal(json.pilgrim.nationalId, '1012345678');
      assert.equal(json.pilgrim.adminNotes, undefined, 'Pilgrim adminNotes must be stripped');
      assert.deepEqual(json.journeyRecord.adminNotes, [], 'Journey internal adminNotes must be stripped');
      assert.deepEqual(json.journeyRecord.tasks, [], 'Journey internal tasks must be stripped');
      assert.equal(json.notifications.length, 1);
      assert.equal(json.notifications[0].id, 'notif-p1');

      const rBad = await fetch(`${baseUrl}/api/pilgrim/portal/lookup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          nationalId: '1012345678',
          registrationReference: 'WRONG-REF-999',
        }),
      });
      assert.equal(rBad.status, 401);
    });

    await check('PATCH /api/pilgrim/portal/self-update allows whitelisted declarations and BLOCKS admin-field tampering (403)', async () => {
      const rTamper = await fetch(`${baseUrl}/api/pilgrim/portal/self-update`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Pilgrim-National-Id': '1012345678',
          'X-Pilgrim-Reference': 'QAEM-1448-A101',
        },
        body: JSON.stringify({
          patch: {
            status: 'مقبول ومؤكد',
            paymentApprovedByAdmin: true,
            roomNumberMakkah: '999',
            busSeat: '1A',
          },
        }),
      });
      assert.equal(rTamper.status, 403, 'Pure admin-field tampering must be blocked with 403');
      assert.equal(pilgrimsStore.get('1012345678_1448')?.status, 'بانتظار مراجعة الإدارة');
      assert.equal(pilgrimsStore.get('1012345678_1448')?.paymentApprovedByAdmin, false);

      const rMixed = await fetch(`${baseUrl}/api/pilgrim/portal/self-update`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Pilgrim-National-Id': '1012345678',
          'X-Pilgrim-Reference': 'QAEM-1448-A101',
        },
        body: JSON.stringify({
          patch: {
            vaccinationCompleted: true,
            vaccinationDate: '2026-04-15',
            status: 'مقبول ومؤكد',
          },
        }),
      });
      assert.equal(rMixed.status, 200);
      const updated = pilgrimsStore.get('1012345678_1448')!;
      assert.equal(updated.vaccinationCompleted, true);
      assert.equal(updated.status, 'بانتظار مراجعة الإدارة', 'Protected status must never change');
    });

    await check('POST /api/pilgrim/portal/notifications/read permits own notification and BLOCKS cross-pilgrim IDOR (403)', async () => {
      const rOwn = await fetch(`${baseUrl}/api/pilgrim/portal/notifications/read`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Pilgrim-National-Id': '1012345678',
          'X-Pilgrim-Reference': 'QAEM-1448-A101',
        },
        body: JSON.stringify({ inboxId: 'notif-p1' }),
      });
      assert.equal(rOwn.status, 200);
      assert.equal(notificationsStore.get('notif-p1')?.isRead, true);

      const rIdor = await fetch(`${baseUrl}/api/pilgrim/portal/notifications/read`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Pilgrim-National-Id': '1012345678',
          'X-Pilgrim-Reference': 'QAEM-1448-A101',
        },
        body: JSON.stringify({ inboxId: 'notif-p2' }),
      });
      assert.equal(rIdor.status, 403, 'Reading another pilgrim notification must return 403 IDOR');
      assert.equal(notificationsStore.get('notif-p2')?.isRead, false);
    });

    // 5. E2E Cross-Module CRM + Operations Staging Scenarios
    await check('E2E CRM Staging Flow: Pilgrim creates ticket -> Office replies (internal+public) -> Pilgrim sees public only', async () => {
      const rCreate = await fetch(`${baseUrl}/api/crm/pilgrim/tickets`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Pilgrim-National-Id': '1012345678',
          'X-Pilgrim-Reference': 'QAEM-1448-A101',
        },
        body: JSON.stringify({
          categoryId: 'cat_housing',
          subject: 'استفسار عن السكن في مكة',
          description: 'متى يتم تأكيد رقم الغرفة في مكة المكرمة؟',
        }),
      });
      assert.equal(rCreate.status, 201);
      const created = ((await rCreate.json()) as any).ticket as CrmTicket;
      assert.ok(created.id);

      // Office staff adds private internal note
      const rInt = await fetch(`${baseUrl}/api/crm/staff/tickets/${created.id}/reply`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokensByRole['الإشراف المكتبي']}`,
        },
        body: JSON.stringify({ body: 'ملاحظة داخلية بين المشرفين فقط', isInternalNote: true }),
      });
      assert.equal(rInt.status, 200);

      // Pilgrim fetches own tickets via POST /api/crm/pilgrim/tickets/list -> internal note MUST be stripped
      const rList = await fetch(`${baseUrl}/api/crm/pilgrim/tickets/list`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Pilgrim-National-Id': '1012345678',
          'X-Pilgrim-Reference': 'QAEM-1448-A101',
        },
        body: JSON.stringify({}),
      });
      assert.equal(rList.status, 200);
      const listJson = (await rList.json()) as any;
      assert.equal(listJson.tickets.length, 1);
      assert.ok(
        listJson.tickets[0].messages.every((m: any) => !m.isInternalNote),
        'Internal staff notes must never leak to pilgrim'
      );

      // Second pilgrim attempting to read Pilgrim 1's ticket -> 403 IDOR block
      const rCross = await fetch(`${baseUrl}/api/crm/pilgrim/tickets/get`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Pilgrim-National-Id': '1099887766',
          'X-Pilgrim-Reference': 'QAEM-1448-B202',
        },
        body: JSON.stringify({ ticketId: created.id }),
      });
      assert.equal(rCross.status, 403, 'Cross-pilgrim CRM ticket access must return 403');
    });

    await check('E2E Operations Staging Flow: Office assigns bus seat + room; duplicate seat returns 409; Religious role blocked (403)', async () => {
      const rSeat1 = await fetch(`${baseUrl}/api/operations/bus/assign`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokensByRole['الإشراف المكتبي']}`,
        },
        body: JSON.stringify({
          pilgrimId: '1012345678_1448',
          busId: 'bus-1',
          targetBusNumber: 'حافلة 101',
          targetSeatNumber: '12',
        }),
      });
      assert.equal(rSeat1.status, 200);

      // Duplicate seat conflict for Pilgrim 2 -> 409
      const rDup = await fetch(`${baseUrl}/api/operations/bus/assign`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokensByRole['الإشراف المكتبي']}`,
        },
        body: JSON.stringify({
          pilgrimId: '1099887766_1448',
          busId: 'bus-1',
          targetBusNumber: 'حافلة 101',
          targetSeatNumber: '12',
        }),
      });
      assert.equal(rDup.status, 409);

      // Religious supervisor blocked from operations housing assignment -> 403
      const rRelig = await fetch(`${baseUrl}/api/operations/housing/assign`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokensByRole['الإشراف الديني']}`,
        },
        body: JSON.stringify({
          pilgrimId: '1012345678_1448',
          hotelId: 'hotel-makkah-1',
          roomNumber: '305',
        }),
      });
      assert.equal(rRelig.status, 403);
    });

    // 6. Tiered Rate Limiting Brute-Force Protection (HTTP 429)
    await check('Tiered Rate Limiter enforces HTTP 429 + Retry-After on repeated auth endpoint attempts', async () => {
      let got429 = false;
      let retryAfter = '';
      for (let i = 0; i < 15; i += 1) {
        const r = await fetch(`${baseUrl}/api/auth/staff/login`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Forwarded-For': '203.0.113.77',
          },
          body: JSON.stringify({ username: 'unknown@qaem.sa', password: 'bad' }),
        });
        if (r.status === 429) {
          got429 = true;
          retryAfter = r.headers.get('retry-after') || '';
          break;
        }
      }
      assert.equal(got429, true, 'Auth route must trigger HTTP 429 after exceeding strict threshold');
      assert.ok(Number(retryAfter) >= 1, 'Retry-After header must be present on 429');
    });

    console.log(`\n🎉 Phase 6 Staging & Security Suite PASSED (${passed}/${passed} checks)\n`);
  } finally {
    clearRevocationsForTesting();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

runPhase6StagingAndSecuritySuite().catch((err) => {
  console.error('❌ Phase 6 Staging & Security Suite FAILED:', err);
  process.exit(1);
});
