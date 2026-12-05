import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import {
  createInMemoryServerStore,
  getTargetFirebaseBinding,
  inspectServerAdminSdkReadiness,
  isSandboxServiceAccountEmail,
  LEAST_PRIVILEGE_IAM_SPEC,
} from '../serverDb';
import { registerPilgrimRegistrationRoutes } from '../pilgrimRegistrationApi';
import { registerAdminCrudRoutes } from '../adminCrudApi';
import { registerGiftsAndNotificationsRoutes } from '../giftsAndNotificationsApi';
import {
  createFirestoreStaffAuthAdapter,
  registerStaffAuthRoutes,
} from '../staffAuthApi';
import { registerOperationsRoutes, type OperationsServerAdapter } from '../operationsApi';
import { registerCrmRoutes, type CrmDataAdapter } from '../crmApi';
import { registerPilgrimPortalRoutes, type PilgrimPortalAdapter } from '../pilgrimPortalApi';
import type { VerifiedAdminContext } from '../firestoreRest';
import { createDefaultCrmConfig } from '../../utils/crmEngine';
import { hashPasswordSecure } from '../../utils/pinAuth';
import { generateTotpCode } from '../../utils/totpAuth';
import { isDirectBrowserAccessBlocked, SENSITIVE_BROWSER_COLLECTIONS } from '../../lib/db';
import { SERVER_API_REQUIRED_ERROR } from '../../lib/apiClient';
import { createCrmTicket, saveCrmConfig } from '../../lib/crmDb';
import { saveOperationalGroup } from '../../lib/operationsDb';
import { createAndDispatchNotification } from '../../lib/notifications';
import { clearAuthLockout } from '../../utils/authSecurity';
import { revokeTrustedDevice } from '../../utils/trustedDevices';
import type { AdminUser, Pilgrim } from '../../types';
import type { CrmTicket } from '../../types/crm';
import type {
  OperationalBus,
  OperationalFlight,
  OperationalGroup,
  OperationalHotel,
} from '../../types/operations';

type TestResult = { name: string; ok: boolean; error?: string };

const ADMIN_PROFILES: Record<string, VerifiedAdminContext> = {
  'tok-general': {
    uid: 'usr-1',
    email: 'alqaemhajj313@gmail.com',
    isAnonymous: false,
    adminName: 'المدير العام',
    adminRole: 'الإدارة العامة',
    canManageAdvisor: true,
    canManageSettings: true,
  },
  'tok-office': {
    uid: 'usr-office',
    email: 'office@alqaem.local',
    isAnonymous: false,
    adminName: 'مشرف مكتبي',
    adminRole: 'الإشراف المكتبي',
    canManageAdvisor: false,
    canManageSettings: false,
  },
  'tok-finance': {
    uid: 'usr-finance',
    email: 'finance@alqaem.local',
    isAnonymous: false,
    adminName: 'مشرف مالي',
    adminRole: 'الإشراف المالي',
    canManageAdvisor: false,
    canManageSettings: false,
  },
  'tok-finance-restricted': {
    uid: 'usr-finance-restricted',
    email: 'finance-ro@alqaem.local',
    isAnonymous: false,
    adminName: 'مشرف مالي مقيد',
    adminRole: 'الإشراف المالي',
    canManageAdvisor: false,
    canManageSettings: false,
    adminUser: {
      id: 'usr-finance-restricted',
      username: 'finance-ro@alqaem.local',
      email: 'finance-ro@alqaem.local',
      pin: '',
      fullName: 'مشرف مالي مقيد',
      role: 'الإشراف المالي',
      status: 'active',
      permissions: {} as any,
      createdAt: '2026-01-01',
      detailedPermissions: {
        finance: { view: true, edit: false, approve: false, delete: false },
      } as any,
    },
  },
  'tok-cultural': {
    uid: 'usr-cultural',
    email: 'cultural@alqaem.local',
    isAnonymous: false,
    adminName: 'مشرف ثقافي',
    adminRole: 'الإشراف الثقافي',
    canManageAdvisor: false,
    canManageSettings: false,
  },
  'tok-religious': {
    uid: 'usr-religious',
    email: 'religious@alqaem.local',
    isAnonymous: false,
    adminName: 'مشرف ديني',
    adminRole: 'الإشراف الديني',
    canManageAdvisor: false,
    canManageSettings: false,
  },
};

async function startTestServer() {
  const seedPilgrims: Record<string, Pilgrim> = {
    '1011111111_1448': {
      id: '1011111111_1448',
      firstName: 'أحمد',
      secondName: 'علي',
      thirdName: 'حسن',
      lastName: 'الأحسائي',
      nationalId: '1011111111',
      nationality: 'سعودي',
      gender: 'ذكر',
      mobile: '0551111111',
      iban: 'SA0335000000012345678901',
      bankName: 'مصرف الراجحي',
      bankAccountName: 'أحمد علي الأحسائي',
      selectedPackage: 'باقة طيران ميسرة',
      transport: 'طائرة',
      hajjType: 'التمتع',
      status: 'تم الاعتماد',
      paidAmount: 12000,
      paymentReceived: true,
      seasonYear: '1448',
      hajjYear: '1448',
      registrationReference: '1001',
      groupNumber: 'G-01',
      busNumber: 'B-01',
    } as unknown as Pilgrim,
  };

  const staffPasswordHash = await hashPasswordSecure('TempPass@2026');
  const activeOfficeHash = await hashPasswordSecure('Office@2026!');

  const seedAdminUsers: Record<string, AdminUser> = {
    'usr-1': {
      id: 'usr-1',
      username: 'alqaemhajj313@gmail.com',
      email: 'alqaemhajj313@gmail.com',
      pin: '',
      fullName: 'المدير العام للقافلة',
      role: 'الإدارة العامة',
      isSuperAdminOwner: true,
      status: 'active',
      sessionVersion: 1,
      permissions: {} as any,
      createdAt: '2026-01-01',
    },
    'usr-office': {
      id: 'usr-office',
      username: 'office@alqaem.local',
      email: 'office@alqaem.local',
      pin: activeOfficeHash,
      fullName: 'مشرف مكتبي',
      role: 'الإشراف المكتبي',
      status: 'active',
      mustChangePassword: false,
      totpEnabled: false,
      sessionVersion: 1,
      permissions: {} as any,
      createdAt: '2026-01-02',
    },
    'usr-newbie': {
      id: 'usr-newbie',
      username: 'newbie@alqaem.local',
      email: 'newbie@alqaem.local',
      pin: staffPasswordHash,
      fullName: 'مشرف جديد',
      role: 'الإشراف الثقافي',
      status: 'active',
      mustChangePassword: true,
      totpEnabled: false,
      sessionVersion: 1,
      permissions: {} as any,
      createdAt: '2026-01-03',
    },
  };

  const seedGroups: Record<string, OperationalGroup> = {
    'grp-1': {
      id: 'grp-1',
      groupNumber: 'G-01',
      name: 'المجموعة الأولى',
      capacity: 10,
      supervisorName: 'مشرف 1',
      supervisorPhone: '0500000001',
      seasonYear: '1448',
    } as unknown as OperationalGroup,
  };

  const seedBuses: Record<string, OperationalBus> = {
    'bus-1': {
      id: 'bus-1',
      busNumber: 'B-01',
      capacity: 45,
      driverName: 'السائق 1',
      seasonYear: '1448',
    } as OperationalBus,
  };

  const store = createInMemoryServerStore({
    pilgrims: seedPilgrims,
    adminUsers: seedAdminUsers,
    operational_groups: seedGroups,
    operational_buses: seedBuses,
    operational_flights: {},
    operational_hotels: {},
    packages: {
      'pkg-1': { id: 'pkg-1', title: 'باقة طيران ميسرة', price: '12000', type: 'طيران' },
    },
    announcements: {},
    feedback: {},
    gift_distributions: {},
    gift_communications: {},
    notifications: {
      'sched-due-1': {
        id: 'sched-due-1',
        title: 'تذكير مجدول',
        body: 'موعد التجمع الساعة 6 صباحاً',
        priority: 'normal',
        targetType: 'all',
        deliveryType: 'scheduled',
        scheduledAt: new Date(Date.now() - 60000).toISOString(),
        status: 'scheduled',
        createdAt: new Date(Date.now() - 120000).toISOString(),
        createdBy: { adminId: 'usr-1', adminName: 'المدير العام', role: 'الإدارة العامة' },
        stats: { targetCount: 1, sentCount: 0, readCount: 0, failureCount: 0 },
      },
    },
    pilgrim_notifications: {},
    staff_sessions: {},
    auth_lockouts: {},
    trusted_devices: {
      'td-office-1': {
        id: 'td-office-1',
        userId: 'usr-office',
        userEmail: 'office@alqaem.local',
        userName: 'مشرف مكتبي',
        deviceName: 'Chrome on Windows',
        deviceType: 'desktop',
        browserName: 'Chrome',
        osName: 'Windows',
        deviceTokenHash: 'abc',
        deviceFingerprint: 'fp-1',
        trustedAt: '2026-01-01T00:00:00.000Z',
        lastUsedAt: '2026-01-01T00:00:00.000Z',
        revoked: false,
      },
    },
    settings: {
      campaign: { phone: '0534717773', address: 'الأحساء' },
      crm_config: createDefaultCrmConfig(),
    },
    crm_tickets: {},
  });

  const app = express();
  app.use(express.json());

  const mockVerifyAdmin = async (req: express.Request) => {
    const authHeader = String(req.header('Authorization') || '');
    const token = authHeader.replace(/^Bearer\s+/i, '').trim();
    const profile = ADMIN_PROFILES[token];
    if (!profile) {
      return { ok: false, status: 401, error: 'رمز جلسة غير صالح.' };
    }
    return { ok: true, admin: profile };
  };

  const mockVerifyAdminAuthorized = async (req: express.Request) => {
    const res = await mockVerifyAdmin(req);
    return {
      authorized: res.ok,
      status: res.ok ? 200 : (res.status || 401),
      error: res.ok ? undefined : res.error,
      admin: res.admin,
    };
  };

  // Register all Phase 6-B routers against isolated in-memory store
  registerPilgrimRegistrationRoutes(app, { store, skipRemoteAudit: true });
  registerAdminCrudRoutes(app, { store, verifyAdmin: mockVerifyAdmin, skipRemoteAudit: true });
  registerGiftsAndNotificationsRoutes(app, { store, verifyAdmin: mockVerifyAdmin, skipRemoteAudit: true });

  const staffAdapter = createFirestoreStaffAuthAdapter(store);
  registerStaffAuthRoutes(app, {
    ...staffAdapter,
    verifyAdmin: mockVerifyAdminAuthorized,
    recordAudit: async () => {},
  });

  const opsAdapter: OperationsServerAdapter = {
    txDriver: {
      async runTransaction<T>(fn: any): Promise<T> {
        return fn({
          get: (col: string, id: string) => store.getDoc(col, id),
          set: (col: string, id: string, data: any) => void store.setDoc(col, id, data),
          update: (col: string, id: string, patch: any) => void store.updateDoc(col, id, patch),
          delete: (col: string, id: string) => void store.deleteDoc(col, id),
        });
      },
    },
    async loadLiveInventory() {
      return {
        pilgrims: await store.listCollection<Pilgrim>('pilgrims'),
        buses: await store.listCollection<OperationalBus>('operational_buses'),
        flights: await store.listCollection<OperationalFlight>('operational_flights'),
        hotels: await store.listCollection<OperationalHotel>('operational_hotels'),
        groups: await store.listCollection<OperationalGroup>('operational_groups'),
      };
    },
    async saveCatalogDoc(col, id, data) {
      await store.setDoc(col, id, data);
    },
    async deleteCatalogDoc(col, id) {
      await store.deleteDoc(col, id);
    },
  };
  registerOperationsRoutes(app, { adapter: opsAdapter, verifyAdmin: mockVerifyAdmin });

  const crmAdapter: CrmDataAdapter = {
    verifyPilgrimIdentity: async (nationalId: string, ref: string) => {
      const all = await store.listCollection<Pilgrim>('pilgrims');
      return (
        all.find(
          (p) =>
            p.nationalId === nationalId.trim() &&
            String(p.registrationReference || '').toLowerCase() === ref.trim().toLowerCase()
        ) || null
      );
    },
    listTicketsByPilgrim: async (pilgrim) => {
      const all = await store.listCollection<CrmTicket>('crm_tickets');
      return all.filter((t) => t.pilgrimId === pilgrim.id || t.pilgrimNationalId === pilgrim.nationalId);
    },
    getPilgrimById: (id: string) => store.getDoc<Pilgrim>('pilgrims', id),
    listAllTickets: () => store.listCollection<CrmTicket>('crm_tickets'),
    getTicketById: (id: string) => store.getDoc<CrmTicket>('crm_tickets', id),
    saveTicket: async (t: CrmTicket) => {
      await store.setDoc('crm_tickets', t.id, t);
      return t;
    },
    mutateTicketAtomic: async (id: string, mutator: (live: CrmTicket) => CrmTicket) => {
      const live = await store.getDoc<CrmTicket>('crm_tickets', id);
      if (!live) return null;
      const next = mutator(live);
      await store.setDoc('crm_tickets', id, next);
      return next;
    },
    getConfig: async () =>
      (await store.getDoc('settings', 'crm_config')) || createDefaultCrmConfig(),
    saveConfig: async (cfg: any) => {
      await store.setDoc('settings', 'crm_config', cfg);
      return cfg;
    },
  };
  registerCrmRoutes(app, { adapter: crmAdapter, verifyAdmin: mockVerifyAdmin });

  const portalAdapter: PilgrimPortalAdapter = {
    verifyPilgrimIdentity: async (nat, ref) => {
      const all = await store.listCollection<Pilgrim>('pilgrims');
      return (
        all.find(
          (p) =>
            p.nationalId === nat.trim() &&
            String(p.registrationReference || '').toLowerCase() === ref.trim().toLowerCase()
        ) || null
      );
    },
    listAllPilgrimsForQrVerification: () => store.listCollection<Pilgrim>('pilgrims'),
    getJourneyRecord: async () => null,
    listOwnNotifications: async () => [],
    getNotificationById: async () => null,
    markNotificationRead: async () => {},
    listScheduleEvents: async () => [],
    listGuideItems: async () => [],
    updatePilgrimSelfFields: async (id, patch) => {
      const cur = await store.getDoc<Pilgrim>('pilgrims', id);
      if (!cur) return null;
      const merged = { ...cur, ...patch };
      await store.setDoc('pilgrims', id, merged);
      return merged;
    },
    saveFeedback: async (fb) => {
      await store.setDoc('feedback', String(fb.id), fb);
    },
  };
  registerPilgrimPortalRoutes(app, portalAdapter);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return { server, baseUrl, store };
}

async function callJson(
  baseUrl: string,
  method: string,
  path: string,
  options: { token?: string; headers?: Record<string, string>; body?: any } = {}
) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers || {}),
  };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

async function run() {
  const results: TestResult[] = [];
  const test = async (name: string, fn: () => Promise<void> | void) => {
    try {
      await fn();
      results.push({ name, ok: true });
      console.log(`  PASS: ${name}`);
    } catch (err: any) {
      results.push({ name, ok: false, error: err?.message || String(err) });
      console.error(`  FAIL: ${name} -> ${err?.message || err}`);
    }
  };

  console.log('\n=== Phase 6-B Comprehensive Security & Migration Verification Suite ===\n');
  const { server, baseUrl, store } = await startTestServer();

  try {
    // --- 1. Public Pilgrim Registration & Mass-Assignment Protection ---
    await test('1.1 Public duplicate check returns privacy-preserving boolean only', async () => {
      const existing = await callJson(baseUrl, 'POST', '/api/public/pilgrims/check-duplicate', {
        body: { nationalId: '1011111111', seasonYear: '1448' },
      });
      assert.equal(existing.status, 200);
      assert.equal(existing.json.exists, true);
      assert.equal(existing.json.firstName, undefined);
      assert.equal(existing.json.iban, undefined);

      const fresh = await callJson(baseUrl, 'POST', '/api/public/pilgrims/check-duplicate', {
        body: { nationalId: '1099999999', seasonYear: '1448' },
      });
      assert.equal(fresh.status, 200);
      assert.equal(fresh.json.exists, false);
    });

    await test('1.2 Public registration rejects invalid National ID, mobile, IBAN, and javascript: URLs', async () => {
      const badId = await callJson(baseUrl, 'POST', '/api/public/pilgrims/register', {
        body: { firstName: 'زيد', lastName: 'علي', nationalId: '999', mobile: '0551234567' },
      });
      assert.equal(badId.status, 400);

      const badUrl = await callJson(baseUrl, 'POST', '/api/public/pilgrims/register', {
        body: {
          firstName: 'زيد',
          lastName: 'علي',
          nationalId: '1088888888',
          mobile: '0551234567',
          iban: 'SA0335000000012345678901',
          nationalIdImage: 'javascript:alert(1)',
        },
      });
      assert.equal(badUrl.status, 400);
    });

    await test('1.3 Public registration blocks mass-assignment of financial/admin fields (403)', async () => {
      const tampered = await callJson(baseUrl, 'POST', '/api/public/pilgrims/register', {
        body: {
          firstName: 'سالم',
          lastName: 'حسن',
          nationalId: '1077777777',
          mobile: '0552223334',
          iban: 'SA0335000000012345678901',
          status: 'تم الاعتماد',
          paidAmount: 15000,
          paymentApprovedByAdmin: true,
        },
      });
      assert.equal(tampered.status, 403);
    });

    await test('1.4 Valid public registration forces server defaults and blocks active-season duplicates (409)', async () => {
      const ok = await callJson(baseUrl, 'POST', '/api/public/pilgrims/register', {
        body: {
          firstName: 'سالم',
          secondName: 'محمد',
          lastName: 'حسن',
          nationalId: '1077777777',
          mobile: '0552223334',
          iban: 'SA0335000000012345678901',
          bankName: 'مصرف الراجحي',
          bankAccountName: 'سالم محمد حسن',
          selectedPackage: 'باقة طيران ميسرة',
          seasonYear: '1448',
        },
      });
      assert.equal(ok.status, 201);
      assert.equal(ok.json.pilgrim.status, 'قيد المراجعة');
      assert.equal(ok.json.pilgrim.paidAmount, 0);
      assert.equal(ok.json.pilgrim.paymentReceived, false);
      assert.ok(ok.json.registrationReference);

      const dup = await callJson(baseUrl, 'POST', '/api/public/pilgrims/register', {
        body: {
          firstName: 'سالم',
          lastName: 'حسن',
          nationalId: '1077777777',
          mobile: '0552223334',
          iban: 'SA0335000000012345678901',
          bankName: 'مصرف الراجحي',
          bankAccountName: 'سالم حسن',
          seasonYear: '1448',
        },
      });
      assert.equal(dup.status, 409);
    });

    // --- 2. Admin CRUD 5-Role RBAC Matrix & Field-Level Scope ---
    await test('2.1 Unauthenticated access to /api/admin/pilgrims is rejected (401)', async () => {
      const r = await callJson(baseUrl, 'GET', '/api/admin/pilgrims');
      assert.equal(r.status, 401);
    });

    await test('2.2 Cultural & Religious roles receive redacted pilgrims (IBAN/bank/paidAmount stripped)', async () => {
      const cult = await callJson(baseUrl, 'GET', '/api/admin/pilgrims?season=1448', {
        token: 'tok-cultural',
      });
      assert.equal(cult.status, 200);
      assert.ok(cult.json.pilgrims.length >= 1);
      assert.ok(!cult.json.pilgrims[0].iban);
      assert.equal(cult.json.pilgrims[0].paidAmount, undefined);

      const rel = await callJson(baseUrl, 'GET', '/api/admin/pilgrims?season=1448', {
        token: 'tok-religious',
      });
      assert.equal(rel.status, 200);
      assert.ok(!rel.json.pilgrims[0].iban);
      assert.ok(!rel.json.pilgrims[0].bankName);
    });

    await test('2.3 Office Supervisor can update non-financial pilgrim fields but BLOCKED on financial fields & permanent delete', async () => {
      const okPatch = await callJson(baseUrl, 'PATCH', '/api/admin/pilgrims/1011111111_1448', {
        token: 'tok-office',
        body: { notes: 'متابعة إدارية' },
      });
      assert.equal(okPatch.status, 200);

      const badFin = await callJson(baseUrl, 'PATCH', '/api/admin/pilgrims/1011111111_1448', {
        token: 'tok-office',
        body: { paidAmount: 50000 },
      });
      assert.equal(badFin.status, 403);

      const badApprove = await callJson(
        baseUrl,
        'POST',
        '/api/admin/pilgrims/1011111111_1448/finance-approve',
        { token: 'tok-office', body: { paidAmount: 12000 } }
      );
      assert.equal(badApprove.status, 403);

      const badPermDel = await callJson(
        baseUrl,
        'DELETE',
        '/api/admin/pilgrims/1011111111_1448?permanent=true',
        { token: 'tok-office' }
      );
      assert.equal(badPermDel.status, 403);
    });

    await test('2.4 Financial Supervisor can approve finance ONLY, blocked on personal/bus edits and explicit false override', async () => {
      const okApprove = await callJson(
        baseUrl,
        'POST',
        '/api/admin/pilgrims/1011111111_1448/finance-approve',
        { token: 'tok-finance', body: { paidAmount: 12500, paymentStatus: 'مدفوع بالكامل' } }
      );
      assert.equal(okApprove.status, 200);
      assert.equal(okApprove.json.pilgrim.paidAmount, 12500);

      const blockedOverride = await callJson(
        baseUrl,
        'POST',
        '/api/admin/pilgrims/1011111111_1448/finance-approve',
        { token: 'tok-finance-restricted', body: { paidAmount: 12500 } }
      );
      assert.equal(blockedOverride.status, 403);

      const badBusEdit = await callJson(baseUrl, 'PATCH', '/api/admin/pilgrims/1011111111_1448', {
        token: 'tok-finance',
        body: { busNumber: 'B-99', firstName: 'معدل' },
      });
      assert.equal(badBusEdit.status, 403);
    });

    await test('2.5 Packages & Campaign Settings mutations strictly limited to General Admin', async () => {
      for (const tok of ['tok-office', 'tok-finance', 'tok-cultural', 'tok-religious']) {
        const pkgRes = await callJson(baseUrl, 'POST', '/api/admin/packages', {
          token: tok,
          body: { id: 'pkg-x', title: 'اختبار', price: '100' },
        });
        assert.equal(pkgRes.status, 403, `Expected 403 for ${tok} on packages`);

        const setRes = await callJson(baseUrl, 'PUT', '/api/admin/settings/campaign', {
          token: tok,
          body: { phone: '0500000000' },
        });
        assert.equal(setRes.status, 403, `Expected 403 for ${tok} on settings`);
      }

      const genPkg = await callJson(baseUrl, 'POST', '/api/admin/packages', {
        token: 'tok-general',
        body: { id: 'pkg-2', title: 'باقة جديدة', price: '13000', type: 'طيران' },
      });
      assert.equal(genPkg.status, 201);
    });

    await test('2.6 Announcements RBAC: Cultural & Religious allowed, Financial blocked (403)', async () => {
      const finAnn = await callJson(baseUrl, 'POST', '/api/admin/announcements', {
        token: 'tok-finance',
        body: { id: 'ann-fin', title: 'إعلان', content: 'محتوى', category: 'عام' },
      });
      assert.equal(finAnn.status, 403);

      const cultAnn = await callJson(baseUrl, 'POST', '/api/admin/announcements', {
        token: 'tok-cultural',
        body: { id: 'ann-cult', title: 'إعلان ثقافي', content: 'برنامج ثقافي', category: 'ثقافي' },
      });
      assert.equal(cultAnn.status, 201);
    });

    // --- 3. Staff & Auth Security (Lockout, Forced Password Change, Server TOTP, Staff CRUD, Trusted Devices IDOR) ---
    await test('3.1 Brute-force 5-attempt lockout returns 423 and General Admin unlocks account', async () => {
      for (let i = 0; i < 4; i++) {
        const r = await callJson(baseUrl, 'POST', '/api/auth/staff/login', {
          body: { identifier: 'office@alqaem.local', password: 'WrongPassword!' },
        });
        assert.equal(r.status, 401);
      }
      const fifth = await callJson(baseUrl, 'POST', '/api/auth/staff/login', {
        body: { identifier: 'office@alqaem.local', password: 'WrongPassword!' },
      });
      assert.equal(fifth.status, 423);

      const lockStatus = await callJson(
        baseUrl,
        'GET',
        '/api/auth/staff/lockout-status?identifier=office@alqaem.local'
      );
      assert.equal(lockStatus.status, 200);
      assert.equal(lockStatus.json.status.isLocked, true);

      // Non-General Admin cannot unlock
      const badUnlock = await callJson(
        baseUrl,
        'DELETE',
        '/api/auth/staff/lockouts/office%40alqaem.local',
        { token: 'tok-office' }
      );
      assert.equal(badUnlock.status, 403);

      // General Admin unlocks
      const okUnlock = await callJson(
        baseUrl,
        'DELETE',
        '/api/auth/staff/lockouts/office%40alqaem.local',
        { token: 'tok-general' }
      );
      assert.equal(okUnlock.status, 200);

      const afterStatus = await callJson(
        baseUrl,
        'GET',
        '/api/auth/staff/lockout-status?identifier=office@alqaem.local'
      );
      assert.equal(afterStatus.json.status.isLocked, false);
    });

    await test('3.2 Full interactive gate: login -> force_password_change -> server TOTP setup-init/confirm (zero pin/totpSecret leak)', async () => {
      const login1 = await callJson(baseUrl, 'POST', '/api/auth/staff/login', {
        body: {
          identifier: 'newbie@alqaem.local',
          password: 'TempPass@2026',
          enforceInteractiveGates: true,
        },
      });
      assert.equal(login1.status, 200);
      assert.equal(login1.json.step, 'force_password_change');
      assert.ok(login1.json.challengeToken);
      assert.ok(!login1.json.user.pin);
      assert.ok(!login1.json.user.totpSecret);

      const pwdRes = await callJson(baseUrl, 'POST', '/api/auth/staff/password/force-change', {
        body: {
          challengeToken: login1.json.challengeToken,
          newPassword: 'StrongNew#Password99',
        },
      });
      assert.equal(pwdRes.status, 200);
      assert.equal(pwdRes.json.step, 'totp_setup');
      assert.ok(pwdRes.json.challengeToken);

      const initRes = await callJson(baseUrl, 'POST', '/api/auth/staff/totp/setup-init', {
        body: { challengeToken: pwdRes.json.challengeToken },
      });
      assert.equal(initRes.status, 200);
      assert.ok(initRes.json.secret);
      assert.ok(initRes.json.otpAuthUri.startsWith('otpauth://totp/'));

      const validOtp = await generateTotpCode(initRes.json.secret);
      const confirmRes = await callJson(baseUrl, 'POST', '/api/auth/staff/totp/setup-confirm', {
        body: {
          challengeToken: pwdRes.json.challengeToken,
          secret: initRes.json.secret,
          code: validOtp,
          rememberDevice: true,
          deviceFingerprint: 'fp-newbie-1',
          deviceName: 'Chrome on Linux',
        },
      });
      assert.equal(confirmRes.status, 200);
      assert.equal(confirmRes.json.step, 'authenticated');
      assert.ok(confirmRes.json.token);
      assert.ok(confirmRes.json.trustedDeviceToken);
      assert.ok(!confirmRes.json.user.pin);
      assert.ok(!confirmRes.json.user.totpSecret);
    });

    await test('3.3 Staff CRUD: General Admin only, protects usr-1, and revokes session on suspend', async () => {
      const badCreate = await callJson(baseUrl, 'POST', '/api/auth/staff/users', {
        token: 'tok-office',
        body: { id: 'usr-x', username: 'x@a.com', fullName: 'X', role: 'الإشراف المكتبي', pin: 'Strong#1234' },
      });
      assert.equal(badCreate.status, 403);

      const protectOwner = await callJson(baseUrl, 'DELETE', '/api/auth/staff/users/usr-1', {
        token: 'tok-general',
      });
      assert.equal(protectOwner.status, 403);

      // Login as office user to create an active server session
      const officeLogin = await callJson(baseUrl, 'POST', '/api/auth/staff/login', {
        body: { identifier: 'office@alqaem.local', password: 'Office@2026!' },
      });
      assert.equal(officeLogin.status, 200);
      assert.ok(officeLogin.json.token);

      // Suspend office user -> bumps sessionVersion & revokes active sessions
      const suspendRes = await callJson(baseUrl, 'PATCH', '/api/auth/staff/users/usr-office', {
        token: 'tok-general',
        body: { status: 'suspended' },
      });
      assert.equal(suspendRes.status, 200);
      assert.equal(suspendRes.json.user.status, 'suspended');
      assert.ok((suspendRes.json.user.sessionVersion || 0) >= 2);

      // Re-activate for subsequent tests
      await callJson(baseUrl, 'PATCH', '/api/auth/staff/users/usr-office', {
        token: 'tok-general',
        body: { status: 'active' },
      });
    });

    await test('3.4 Trusted Devices IDOR protection: Financial role cannot revoke Office device (403)', async () => {
      const idorDel = await callJson(
        baseUrl,
        'DELETE',
        '/api/auth/staff/trusted-devices/td-office-1',
        { token: 'tok-finance' }
      );
      assert.equal(idorDel.status, 403);

      const idorRevokeAll = await callJson(
        baseUrl,
        'POST',
        '/api/auth/staff/trusted-devices/revoke-all/usr-office',
        { token: 'tok-finance' }
      );
      assert.equal(idorRevokeAll.status, 403);

      const ownerDel = await callJson(
        baseUrl,
        'DELETE',
        '/api/auth/staff/trusted-devices/td-office-1',
        { token: 'tok-office' }
      );
      assert.equal(ownerDel.status, 200);
    });

    // --- 4. CRM Staff Ticket Create & Config RBAC ---
    await test('4.1 CRM staff ticket create (POST /api/crm/staff/tickets) & SLA config RBAC', async () => {
      const created = await callJson(baseUrl, 'POST', '/api/crm/staff/tickets', {
        token: 'tok-office',
        body: {
          pilgrimId: '1011111111_1448',
          pilgrimNationalId: '1011111111',
          pilgrimName: 'أحمد الأحسائي',
          subject: 'طلب تنسيق نقل',
          description: 'تنسيق مقعد حافلة للحاج',
          priority: 'متوسط',
        },
      });
      assert.equal(created.status, 201);
      assert.ok(created.json.ticket.ticketNumber);

      const badCfg = await callJson(baseUrl, 'PUT', '/api/crm/staff/config', {
        token: 'tok-religious',
        body: { slaEnabled: false },
      });
      assert.equal(badCfg.status, 403);
    });

    // --- 5. Gifts & Notifications RBAC + Duplicate-Send Prevention + PII Redaction ---
    await test('5.1 Gifts RBAC: Office allowed, Financial/Cultural/Religious blocked (403)', async () => {
      for (const tok of ['tok-finance', 'tok-cultural', 'tok-religious']) {
        const res = await callJson(baseUrl, 'POST', '/api/gifts/distributions', {
          token: tok,
          body: {
            id: 'gift-1011111111',
            pilgrimId: '1011111111_1448',
            nationalId: '1011111111',
            pilgrimName: 'أحمد',
            status: 'delivered_direct',
          },
        });
        assert.equal(res.status, 403);
      }
      const ok = await callJson(baseUrl, 'POST', '/api/gifts/distributions', {
        token: 'tok-office',
        body: {
          id: 'gift-1011111111',
          pilgrimId: '1011111111_1448',
          nationalId: '1011111111',
          pilgrimName: 'أحمد',
          status: 'delivered_direct',
        },
      });
      assert.equal(ok.status, 200);
    });

    await test('5.2 Notifications dispatch: RBAC, duplicate-send 409, PII redaction, and scheduled processing', async () => {
      const blocked = await callJson(baseUrl, 'POST', '/api/notifications/dispatch', {
        token: 'tok-finance',
        body: { title: 'تنبيه', body: 'رسالة عامة', targetType: 'all', deliveryType: 'instant' },
      });
      assert.equal(blocked.status, 403);

      const first = await callJson(baseUrl, 'POST', '/api/notifications/dispatch', {
        token: 'tok-cultural',
        headers: { 'X-Idempotency-Key': 'notif-idem-1' },
        body: {
          id: 'notif-1',
          title: 'تنبيه عام',
          body: 'الرجاء التواصل مع الهوية 1011111111 أو الآيبان SA0335000000012345678901',
          targetType: 'all',
          deliveryType: 'instant',
          priority: 'normal',
        },
      });
      assert.equal(first.status, 201);
      assert.ok(!String(first.json.notification.body).includes('SA0335000000012345678901'));

      // Same idempotency key -> 409 Conflict
      const dupKey = await callJson(baseUrl, 'POST', '/api/notifications/dispatch', {
        token: 'tok-cultural',
        headers: { 'X-Idempotency-Key': 'notif-idem-1' },
        body: {
          id: 'notif-2',
          title: 'تنبيه مختلف',
          body: 'رسالة أخرى',
          targetType: 'all',
          deliveryType: 'instant',
        },
      });
      assert.equal(dupKey.status, 409);

      // Identical content+audience within 60s -> 409 Conflict
      const dupContent = await callJson(baseUrl, 'POST', '/api/notifications/dispatch', {
        token: 'tok-cultural',
        body: {
          id: 'notif-3',
          title: 'تنبيه عام',
          body: 'الرجاء التواصل مع الهوية 1011111111 أو الآيبان SA0335000000012345678901',
          targetType: 'all',
          deliveryType: 'instant',
        },
      });
      assert.equal(dupContent.status, 409);

      // Process due scheduled notifications once (and 0 on immediate repeat)
      const sched1 = await callJson(baseUrl, 'POST', '/api/notifications/process-scheduled', {
        token: 'tok-office',
      });
      assert.equal(sched1.status, 200);
      assert.equal(sched1.json.processedCount, 1);

      const sched2 = await callJson(baseUrl, 'POST', '/api/notifications/process-scheduled', {
        token: 'tok-office',
      });
      assert.equal(sched2.json.processedCount, 0);
    });

    // --- 6. Operations Catalogs RBAC & Occupancy Guards ---
    await test('6.1 Operations catalogs feed & CRUD enforce RBAC and capacity/occupancy conflict guards (409)', async () => {
      const unauth = await callJson(baseUrl, 'GET', '/api/operations/catalogs');
      assert.equal(unauth.status, 401);

      const cat = await callJson(baseUrl, 'GET', '/api/operations/catalogs', {
        token: 'tok-office',
      });
      assert.equal(cat.status, 200);
      assert.equal(cat.json.groups.length, 1);

      const badRole = await callJson(baseUrl, 'POST', '/api/operations/groups', {
        token: 'tok-financial'.replace('financial', 'finance'),
        body: { id: 'grp-2', groupNumber: 'G-02', name: 'ثانية', capacity: 10 },
      });
      assert.equal(badRole.status, 403);

      // Cannot delete group G-01 while pilgrim 1011111111_1448 is assigned to it
      const delOccupied = await callJson(baseUrl, 'DELETE', '/api/operations/groups/grp-1', {
        token: 'tok-office',
      });
      assert.equal(delOccupied.status, 409);
    });

    // --- 7. Pilgrim Portal Feedback Endpoint ---
    await test('7.1 Pilgrim feedback requires verified dual credentials (401 vs 201)', async () => {
      const bad = await callJson(baseUrl, 'POST', '/api/pilgrim/portal/feedback', {
        headers: { 'X-Pilgrim-National-Id': '1011111111', 'X-Pilgrim-Reference': '9999' },
        body: { rating: 5, comment: 'ممتاز' },
      });
      assert.equal(bad.status, 401);

      const ok = await callJson(baseUrl, 'POST', '/api/pilgrim/portal/feedback', {
        headers: { 'X-Pilgrim-National-Id': '1011111111', 'X-Pilgrim-Reference': '1001' },
        body: { rating: 5, comment: 'خدمة متميزة' },
      });
      assert.equal(ok.status, 201);
      const savedFb = await store.listCollection('feedback');
      assert.equal(savedFb.length, 1);
    });

    // --- 8. Fail-Closed Browser Guard & Server-Outage Verification ---
    await test('8.1 db.ts default-deny blocks direct browser access to all sensitive collections while allowing public reads', async () => {
      const origWindow = (globalThis as any).window;
      (globalThis as any).window = {};
      try {
        for (const col of ['pilgrims', 'adminUsers', 'crm_tickets', 'gift_distributions', 'notifications', 'trusted_devices']) {
          assert.equal(SENSITIVE_BROWSER_COLLECTIONS.has(col), true);
          assert.equal(isDirectBrowserAccessBlocked(col, 'read'), true);
          assert.equal(isDirectBrowserAccessBlocked(col, 'write'), true);
        }
        assert.equal(isDirectBrowserAccessBlocked('packages', 'read'), false);
        assert.equal(isDirectBrowserAccessBlocked('announcements', 'read'), false);
        assert.equal(isDirectBrowserAccessBlocked('packages', 'write'), true);
      } finally {
        (globalThis as any).window = origWindow;
      }
    });

    await test('8.2 Server outage fails closed across migrated client libs (ZERO silent Firestore fallback)', async () => {
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async () => {
        throw new Error('ECONNREFUSED');
      }) as any;
      try {
        await assert.rejects(
          () =>
            createCrmTicket({
              id: 't-fail',
              ticketNumber: 'T-1',
              pilgrimId: 'p-1',
              pilgrimNationalId: '1011111111',
              pilgrimName: 'حاج',
              pilgrimFileNumber: '1001',
              categoryId: 'general',
              categoryName: 'عام',
              department: 'الإشراف المكتبي',
              subject: 'تجربة',
              description: 'تجربة',
              priority: 'متوسط',
              status: 'جديد',
              createdByType: 'staff',
              createdByName: 'مشرف',
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              messages: [],
              transferHistory: [],
            } as unknown as CrmTicket),
          (err: any) => err?.message === SERVER_API_REQUIRED_ERROR
        );

        await assert.rejects(
          () => saveCrmConfig(createDefaultCrmConfig(), 'المدير'),
          (err: any) => err?.message === SERVER_API_REQUIRED_ERROR
        );

        await assert.rejects(
          () =>
            saveOperationalGroup(
              { id: 'g-fail', groupNumber: 'G-99', name: 'اختبار', capacity: 10 } as OperationalGroup,
              'مشرف'
            ),
          (err: any) => err?.message === SERVER_API_REQUIRED_ERROR
        );

        const notifRes = await createAndDispatchNotification(
          {
            id: 'n-fail',
            title: 'تنبيه',
            body: 'محتوى',
            priority: 'normal',
            targetType: 'all',
            deliveryType: 'instant',
            createdAt: new Date().toISOString(),
            createdBy: { adminId: 'usr-1', adminName: 'المدير', role: 'الإدارة العامة' },
          },
          []
        );
        assert.equal(notifRes.success, false);
        assert.equal(notifRes.error, SERVER_API_REQUIRED_ERROR);

        await assert.rejects(
          () => clearAuthLockout('office@alqaem.local'),
          (err: any) => err?.message === SERVER_API_REQUIRED_ERROR
        );

        await assert.rejects(
          () =>
            revokeTrustedDevice(
              {
                id: 'td-1',
                userId: 'usr-office',
                userEmail: 'office@alqaem.local',
                userName: 'مشرف',
                deviceName: 'Chrome',
                deviceType: 'desktop',
                browserName: 'Chrome',
                osName: 'Windows',
                deviceTokenHash: 'x',
                deviceFingerprint: 'y',
                trustedAt: '',
                lastUsedAt: '',
                revoked: false,
                biometricEnabled: false,
              },
              { id: 'usr-1', fullName: 'المدير', email: 'a@b.c', role: 'الإدارة العامة' }
            ),
          (err: any) => err?.message === SERVER_API_REQUIRED_ERROR
        );
      } finally {
        globalThis.fetch = origFetch;
      }
    });

    // --- 9. Admin SDK Architecture & Least-Privilege IAM Verification ---
    await test('9.1 serverDb.ts binds explicit projectId + databaseId and rejects ais-sandbox@* & broad IAM roles', () => {
      const binding = getTargetFirebaseBinding();
      assert.equal(binding.projectId, 'gen-lang-client-0665824713');
      assert.equal(binding.firestoreDatabaseId, 'ai-studio-e0efccc3-45bb-457a-a60e-9cced12b263f');
      assert.equal(isSandboxServiceAccountEmail('ais-sandbox@developer.gserviceaccount.com'), true);
      assert.equal(isSandboxServiceAccountEmail('qaem-portal-api@gen-lang-client-0665824713.iam.gserviceaccount.com'), false);

      const readiness = inspectServerAdminSdkReadiness();
      assert.equal(readiness.projectId, 'gen-lang-client-0665824713');
      assert.equal(readiness.firestoreDatabaseId, 'ai-studio-e0efccc3-45bb-457a-a60e-9cced12b263f');
      assert.ok(LEAST_PRIVILEGE_IAM_SPEC.prohibitedRoles.includes('roles/owner'));
      assert.ok(LEAST_PRIVILEGE_IAM_SPEC.prohibitedRoles.includes('roles/firebase.admin'));
      assert.ok(LEAST_PRIVILEGE_IAM_SPEC.firestorePermissions.includes('datastore.entities.get'));
      assert.ok(LEAST_PRIVILEGE_IAM_SPEC.storagePermissions.includes('storage.objects.create'));
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\nSummary: ${passed}/${results.length} passed, ${failed} failed\n`);
  if (failed > 0) {
    process.exit(1);
  }
}

void run();
