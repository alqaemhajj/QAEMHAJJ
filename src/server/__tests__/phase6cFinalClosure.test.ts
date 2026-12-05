/**
 * Phase 6-C Final Security Closure Test Suite
 *
 * Strictly isolated in-memory Express + ServerStoreAdapter + temporary media directories.
 * ZERO writes to production Firestore, Cloud Storage, or production environments.
 * Covers all 8 mandatory verification scenarios of Phase 6-C.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { createInMemoryServerStore } from '../serverDb';
import { verifyAdminSessionToken, type VerifiedAdminContext } from '../firestoreRest';
import { registerAdvisorAdminRoutes } from '../advisorAdminApi';
import {
  buildOfficialKnowledgeChunks,
  isKnowledgeItemEligibleForAdvisor,
} from '../advisorRag';
import { registerPilgrimJourneyRoutes } from '../pilgrimJourneyApi';
import {
  sanitizeJourneyRecordForPilgrim,
  sanitizePilgrimForSelfPortal,
} from '../pilgrimPortalApi';
import { registerMediaRoutes } from '../mediaApi';
import { registerPresenceRoutes } from '../presenceApi';
import { registerStaffAuthRoutes } from '../staffAuthApi';
import { recordServerAuditEvent, registerGovernanceRoutes } from '../governanceApi';
import { registerRoleWorkspaceRoutes } from '../roleWorkspaceApi';
import { ApiClientError, createServerPollingSubscription } from '../../lib/adminApiClient';
import { hashPasswordSecure } from '../../utils/pinAuth';
import { getDefaultDetailedPermissionsForRole } from '../../utils/rbac';
import { DEFAULT_ADVISOR_CONFIG, defaultCampaignSettings } from '../../data/initialData';
import type {
  AdminUser,
  AdvisorKnowledgeItem,
  HajjPackage,
  OfficialAdminRole,
  Pilgrim,
  TrustedDevice,
} from '../../types';
import type { PilgrimJourneyRecord } from '../../types/pilgrimJourney';
import type { SavedReportPreset } from '../../types/reportsAndGovernance';

type TestResult = { name: string; ok: boolean; error?: string };

function buildTestAdminUser(params: {
  id: string;
  email: string;
  fullName: string;
  role: OfficialAdminRole;
  pinHash: string;
  status?: AdminUser['status'];
  mustChangePassword?: boolean;
}): AdminUser {
  const dp = getDefaultDetailedPermissionsForRole(params.role);
  return {
    id: params.id,
    username: params.email,
    email: params.email,
    pin: params.pinHash,
    fullName: params.fullName,
    role: params.role,
    isSuperAdminOwner: params.role === 'الإدارة العامة',
    status: params.status || 'active',
    mustChangePassword: Boolean(params.mustChangePassword),
    permissions: {
      managePilgrims: dp.pilgrims.view || dp.pilgrims.edit,
      manageAnnouncements: dp.cultural.edit || dp.cultural.view,
      managePackages: dp.packages.edit,
      manageStaff: dp.staff_system.manage,
      manageFinance: dp.finance.view || dp.finance.edit,
      manageReligiousGuide: dp.religious.view || dp.religious.edit,
      manageTravelKit: dp.gifts_kit.edit || dp.gifts_kit.view,
      manageNotifications: dp.staff_system.manage,
      manageGifts: dp.gifts_kit.edit,
      manageCultural: dp.cultural.view || dp.cultural.edit,
    },
    detailedPermissions: dp,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

function buildAdminProfiles(pinHash: string): Record<string, VerifiedAdminContext> {
  const generalUser = buildTestAdminUser({
    id: 'usr-general',
    email: 'alqaemhajj313@gmail.com',
    fullName: 'مدير القافلة العام',
    role: 'الإدارة العامة',
    pinHash,
  });
  const officeUser = buildTestAdminUser({
    id: 'usr-office',
    email: 'office@alqaem.test',
    fullName: 'مشرف مكتبي',
    role: 'الإشراف المكتبي',
    pinHash,
  });
  const financeUser = buildTestAdminUser({
    id: 'usr-finance',
    email: 'finance@alqaem.test',
    fullName: 'مشرف مالي',
    role: 'الإشراف المالي',
    pinHash,
  });
  const culturalUser = buildTestAdminUser({
    id: 'usr-cultural',
    email: 'cultural@alqaem.test',
    fullName: 'مشرف ثقافي',
    role: 'الإشراف الثقافي',
    pinHash,
  });
  const religiousUser = buildTestAdminUser({
    id: 'usr-religious',
    email: 'religious@alqaem.test',
    fullName: 'مشرف ديني',
    role: 'الإشراف الديني',
    pinHash,
  });

  const makeCtx = (u: AdminUser, opts?: { canManageAdvisor?: boolean; canManageSettings?: boolean }): VerifiedAdminContext => ({
    uid: u.id,
    email: u.email || u.username,
    isAnonymous: false,
    adminName: u.fullName,
    adminRole: u.role,
    canManageAdvisor: opts?.canManageAdvisor ?? u.role === 'الإدارة العامة',
    canManageSettings: opts?.canManageSettings ?? u.role === 'الإدارة العامة',
    adminUser: u,
  });

  return {
    'tok-general': makeCtx(generalUser, { canManageAdvisor: true, canManageSettings: true }),
    'tok-office': makeCtx(officeUser, { canManageAdvisor: false, canManageSettings: false }),
    'tok-finance': makeCtx(financeUser, { canManageAdvisor: false, canManageSettings: false }),
    'tok-cultural': makeCtx(culturalUser, { canManageAdvisor: true, canManageSettings: false }),
    'tok-religious': makeCtx(religiousUser, { canManageAdvisor: true, canManageSettings: false }),
  };
}

async function httpJson(
  baseUrl: string,
  reqPath: string,
  init?: { method?: string; token?: string; headers?: Record<string, string>; body?: any }
) {
  const headers: Record<string, string> = {
    ...(init?.headers || {}),
  };
  if (init?.body !== undefined && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  if (init?.token) {
    headers.Authorization = `Bearer ${init.token}`;
  }
  const resp = await fetch(`${baseUrl}${reqPath}`, {
    method: init?.method || 'GET',
    headers,
    body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const ct = resp.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await resp.json().catch(() => ({})) : await resp.text();
  return { status: resp.status, headers: resp.headers, data };
}

// Valid 1x1 PNG binary buffer (proper PNG magic bytes)
const VALID_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

// Valid minimal PDF binary header
const VALID_PDF_BASE64 = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'utf-8').toString(
  'base64'
);

async function runPhase6cSuite() {
  const results: TestResult[] = [];
  const test = async (name: string, fn: () => void | Promise<void>) => {
    try {
      await fn();
      results.push({ name, ok: true });
      console.log(`✅ [PASS] ${name}`);
    } catch (err: any) {
      const msg = err?.message || String(err);
      results.push({ name, ok: false, error: msg });
      console.error(`❌ [FAIL] ${name}\n   ${msg}`);
    }
  };

  const pinHash = await hashPasswordSecure('Qaem@2026#Strong');
  const profiles = buildAdminProfiles(pinHash);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qaem_phase6c_'));
  const publicMediaDir = path.join(tmpRoot, 'public', 'uploads', 'media');
  const privateMediaDir = path.join(tmpRoot, '.private_uploads');

  const seedPilgrims: Record<string, Pilgrim> = {
    '1011111111_1448': {
      id: '1011111111_1448',
      createdAt: '2026-10-01T00:00:00.000Z',
      termsAccepted: 'نعم',
      registrationReference: '5001',
      fileNumber: 'QAEM-1448-5001',
      firstName: 'حسن',
      secondName: 'محمد',
      thirdName: 'أحمد',
      lastName: 'الأحسائي',
      englishFullName: 'HASAN MOHAMMED AL-AHSAI',
      gender: 'ذكر',
      nationality: 'سعودي',
      nationalId: '1011111111',
      idIssueDate: '2020-01-01',
      idExpiryDate: '2030-01-01',
      birthDate: '1989-02-14',
      mobile: '0551111111',
      whatsapp: '0551111111',
      email: 'hasan.pilgrim@example.com',
      bankAccountName: 'حسن محمد الأحسائي',
      iban: 'SA0335000000012345678901',
      bankName: 'مصرف الراجحي',
      transport: 'طائرة',
      hajjType: 'التمتع',
      lastHajjYear: '',
      currentMarji: 'السيد علي السيستاني',
      previousMarji: '',
      selectedPackage: 'باقة الطيران VIP',
      totalPackagePrice: '16500',
      paidAmount: '12000',
      paymentReceived: true,
      nationalIdImage: '/api/media/private-ref/private%2Fpilgrim1_id.png',
      roomNumberMakkah: '402',
      busNumber: 'B-07',
      groupNumber: 'G-07',
      status: 'تم الاعتماد',
      seasonYear: '1448',
    } as unknown as Pilgrim,
    '1022222222_1448': {
      id: '1022222222_1448',
      createdAt: '2026-10-02T00:00:00.000Z',
      termsAccepted: 'نعم',
      registrationReference: '5002',
      fileNumber: 'QAEM-1448-5002',
      firstName: 'زينب',
      secondName: 'علي',
      thirdName: 'سلمان',
      lastName: 'الحمد',
      gender: 'أنثى',
      nationality: 'سعودي',
      nationalId: '1022222222',
      mobile: '0552222222',
      transport: 'باص',
      hajjType: 'التمتع',
      currentMarji: 'السيد علي السيستاني',
      selectedPackage: 'باقة الباص',
      status: 'قيد المراجعة',
      seasonYear: '1448',
      nationalIdImage: '/api/media/private-ref/private%2Fpilgrim2_secret_id.png',
    } as unknown as Pilgrim,
  };

  const seedJourneyRecords: Record<string, PilgrimJourneyRecord> = {
    '1011111111_1448': {
      id: '1011111111_1448',
      pilgrimId: '1011111111_1448',
      seasonYear: '1448',
      updatedAt: '2026-10-10T00:00:00.000Z',
      documents: [
        {
          id: 'doc_national_id',
          key: 'national_id',
          title: 'صورة الهوية الوطنية',
          mandatory: true,
          status: 'approved',
          fileUrl: '/api/media/private-ref/private%2Fpilgrim1_id.png',
        },
      ],
      adminRequirements: [
        {
          id: 'req_1',
          key: 'data_verified',
          title: 'تطابق الهوية',
          category: 'administrative',
          mandatory: true,
          completed: true,
        },
      ],
      tasks: [
        {
          id: 'tsk_internal_1',
          title: 'مراجعة إدارية سرية للملف',
          department: 'الإدارة العامة',
          priority: 'high',
          status: 'open',
          createdBy: 'المدير العام',
          createdAt: '2026-10-05T00:00:00.000Z',
          updatedAt: '2026-10-05T00:00:00.000Z',
        },
      ],
      serviceRequests: [],
      adminNotes: [
        {
          id: 'note_mgmt',
          content: 'ملاحظة خاصة للإدارة العامة فقط',
          department: 'الإدارة العامة',
          visibility: 'management_only',
          authorId: 'usr-general',
          authorName: 'المدير العام',
          createdAt: '2026-10-05T00:00:00.000Z',
        },
        {
          id: 'note_fin',
          content: 'ملاحظة مالية داخلية خاصة بالقسم المالي',
          department: 'الإشراف المالي',
          visibility: 'department_only',
          authorId: 'usr-finance',
          authorName: 'مشرف مالي',
          createdAt: '2026-10-05T01:00:00.000Z',
        },
        {
          id: 'note_rel',
          content: 'ملاحظة إرشاد ديني',
          department: 'الإشراف الديني',
          visibility: 'department_only',
          authorId: 'usr-religious',
          authorName: 'مشرف ديني',
          createdAt: '2026-10-05T02:00:00.000Z',
        },
      ],
      timeline: [
        {
          id: 'evt_seed_1',
          timestamp: '2026-10-05T00:00:00.000Z',
          category: 'system',
          title: 'فتح الملف',
          actorName: 'النظام',
          source: 'journey',
        },
      ],
    },
  };

  const seedAdminUsers: Record<string, AdminUser> = {};
  Object.values(profiles).forEach((p) => {
    if (p.adminUser) {
      seedAdminUsers[p.adminUser.id] = {
        ...p.adminUser,
        totpSecret: 'SUPER_SECRET_TOTP_SEED',
        ...( { pendingTotpSecret: 'PENDING_SECRET' } as Record<string, any> ),
      };
    }
  });
  seedAdminUsers['usr-suspended'] = buildTestAdminUser({
    id: 'usr-suspended',
    email: 'suspended@alqaem.test',
    fullName: 'حساب معلق',
    role: 'الإشراف المكتبي',
    pinHash,
    status: 'suspended',
  });
  seedAdminUsers['usr-mustchange'] = buildTestAdminUser({
    id: 'usr-mustchange',
    email: 'mustchange@alqaem.test',
    fullName: 'حساب يتطلب تغيير كلمة المرور',
    role: 'الإشراف الديني',
    pinHash,
    mustChangePassword: true,
  });

  // Pre-seed trusted devices with hashed tokens (never plaintext!)
  const activeDeviceToken = 'dev_tok_active_secret_123';
  const suspendedDeviceToken = 'dev_tok_suspended_secret_456';
  const revokedDeviceToken = 'dev_tok_revoked_secret_789';
  const mustChangeDeviceToken = 'dev_tok_mustchange_secret_012';
  const shaHex = (s: string) => crypto.createHash('sha256').update(s, 'utf-8').digest('hex');

  const seedTrustedDevices: Record<string, TrustedDevice> = {
    'dev-office-active': {
      id: 'dev-office-active',
      userId: 'usr-office',
      userEmail: 'office@alqaem.test',
      userName: 'مشرف مكتبي',
      deviceName: 'Test Workstation',
      deviceType: 'desktop',
      browserName: 'Chrome',
      osName: 'Linux',
      deviceTokenHash: shaHex(activeDeviceToken),
      deviceFingerprint: 'fp-office-1',
      trustedAt: '2026-10-01T00:00:00.000Z',
      lastUsedAt: '2026-10-01T00:00:00.000Z',
      revoked: false,
      biometricEnabled: false,
    },
    'dev-suspended': {
      id: 'dev-suspended',
      userId: 'usr-suspended',
      userEmail: 'suspended@alqaem.test',
      userName: 'حساب معلق',
      deviceName: 'Suspended Device',
      deviceType: 'desktop',
      browserName: 'Chrome',
      osName: 'Linux',
      deviceTokenHash: shaHex(suspendedDeviceToken),
      deviceFingerprint: 'fp-susp-1',
      trustedAt: '2026-10-01T00:00:00.000Z',
      lastUsedAt: '2026-10-01T00:00:00.000Z',
      revoked: false,
      biometricEnabled: true,
      biometricCredentialId: 'cred-susp-1',
    },
    'dev-mustchange': {
      id: 'dev-mustchange',
      userId: 'usr-mustchange',
      userEmail: 'mustchange@alqaem.test',
      userName: 'حساب يتطلب تغيير كلمة المرور',
      deviceName: 'MustChange Device',
      deviceType: 'desktop',
      browserName: 'Chrome',
      osName: 'Linux',
      deviceTokenHash: shaHex(mustChangeDeviceToken),
      deviceFingerprint: 'fp-mc-1',
      trustedAt: '2026-10-01T00:00:00.000Z',
      lastUsedAt: '2026-10-01T00:00:00.000Z',
      revoked: false,
      biometricEnabled: true,
      biometricCredentialId: 'cred-mc-1',
    },
    'dev-revoked': {
      id: 'dev-revoked',
      userId: 'usr-office',
      userEmail: 'office@alqaem.test',
      userName: 'مشرف مكتبي',
      deviceName: 'Revoked Device',
      deviceType: 'desktop',
      browserName: 'Chrome',
      osName: 'Linux',
      deviceTokenHash: shaHex(revokedDeviceToken),
      deviceFingerprint: 'fp-rev-1',
      trustedAt: '2026-10-01T00:00:00.000Z',
      lastUsedAt: '2026-10-01T00:00:00.000Z',
      revoked: true,
      biometricEnabled: true,
      biometricCredentialId: 'cred-rev-1',
    },
  };

  const store = createInMemoryServerStore({
    pilgrims: seedPilgrims,
    pilgrim_journey_records: seedJourneyRecords,
    adminUsers: seedAdminUsers,
    trusted_devices: seedTrustedDevices,
    packages: {
      'pkg-air': {
        id: 'pkg-air',
        title: 'باقة الطيران VIP',
        type: 'حج بالطيران',
        price: '16500 ريال',
        transport: 'طائرة',
        accommodationMakkah: 'فندق صفوة',
        accommodationMadinah: 'أنوار المدينة',
        campMina: 'مخيم منى أ',
        features: [],
        image: '',
        seasonYear: '1448',
      } as HajjPackage,
    },
    report_presets: {
      'preset-fin-1': {
        id: 'preset-fin-1',
        name: 'كشف التدفقات المالية',
        reportId: 'finance_total_due',
        category: 'finance',
        filters: {
          seasonYear: '1448',
          selectedColumnKeys: ['fullName', 'paidAmount'],
        } as any,
        createdById: 'usr-finance',
        createdBy: 'مشرف مالي',
        createdAt: '2026-10-10T00:00:00.000Z',
        updatedAt: '2026-10-10T00:00:00.000Z',
      } as SavedReportPreset,
    },
    staff_sessions: {
      'sess-secret-1': {
        id: 'sess-secret-1',
        tokenHash: 'PRIVATE_SESSION_TOKEN_HASH_DO_NOT_BACKUP',
        sessionToken: 'qaem_sess_secret_leak_check',
      },
    },
    auth_lockouts: {
      'lock-secret-1': {
        id: 'lock-secret-1',
        identifier: 'locked@alqaem.test',
        failedAttempts: 5,
      },
    },
    siteStats: {
      global: { id: 'global', totalCount: 412, updatedAt: '2026-10-10T00:00:00.000Z' },
    },
    activityLogs: {
      'log-today-1': {
        id: 'log-today-1',
        timestamp: new Date().toISOString(),
        date: new Date().toISOString().slice(0, 10),
        adminId: 'usr-general',
        adminName: 'مدير القافلة العام',
        userRole: 'الإدارة العامة',
        category: 'المالية والإيصالات',
        action: 'اعتماد إيصال مالي تجريبي',
        target: 'QAEM-1448-5001',
        result: 'نجاح',
      },
    },
  });

  const verifyAdminFromProfiles = async (req: express.Request) => {
    const auth = String(req.headers.authorization || '');
    const match = auth.match(/^Bearer\s+(.+)$/i);
    const token = match?.[1]?.trim();
    if (!token) {
      return { authorized: false, status: 401, error: 'يتطلب رمز جلسة إدارية.' };
    }
    const admin = profiles[token];
    if (!admin) {
      return { authorized: false, status: 401, error: 'رمز جلسة غير صالح.' };
    }
    return { authorized: true, status: 200, admin };
  };

  const verifyAdminPolicyStyle = async (req: express.Request) => {
    const res = await verifyAdminFromProfiles(req);
    return {
      ok: res.authorized,
      admin: res.admin,
      status: res.status,
      error: res.error,
    };
  };

  const app = express();
  app.use(express.json({ limit: '5mb' }));

  registerAdvisorAdminRoutes(app, {
    store,
    verifyAdmin: verifyAdminFromProfiles,
    skipRemoteAudit: false,
  });
  registerPilgrimJourneyRoutes(app, {
    store,
    verifyAdmin: verifyAdminFromProfiles,
  });
  registerMediaRoutes(app, {
    store,
    publicMediaDir,
    privateMediaDir,
    verifyAdmin: verifyAdminFromProfiles,
    skipRemoteAudit: false,
  });
  registerPresenceRoutes(app, {
    store,
    verifyAdmin: verifyAdminFromProfiles,
    async recordAudit(params) {
      await recordServerAuditEvent({ ...params, store });
    },
  });
  registerStaffAuthRoutes(app, {
    store,
    async listAdminUsers() {
      return store.listCollection<AdminUser>('adminUsers');
    },
    verifyAdmin: verifyAdminFromProfiles,
    async recordAudit(params) {
      await recordServerAuditEvent({ ...params, store });
    },
  });
  registerGovernanceRoutes(app, {
    store,
    verifyAdmin: verifyAdminPolicyStyle,
    skipRemoteAudit: false,
  });
  registerRoleWorkspaceRoutes(app, {
    store,
    verifyAdmin: verifyAdminPolicyStyle,
    skipRemoteAudit: true,
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl =
    typeof addr === 'object' && addr ? `http://127.0.0.1:${addr.port}` : 'http://127.0.0.1:0';

  try {
    // =========================================================================
    // 1. Advisor Knowledge Base & RAG Filtering
    // =========================================================================
    await test('1.1 Advisor KB routes enforce RBAC (401 unauth, 403 Finance/Office, 200 General/Religious)', async () => {
      const rUnauth = await httpJson(baseUrl, '/api/advisor/knowledge');
      assert.equal(rUnauth.status, 401);

      const rFinance = await httpJson(baseUrl, '/api/advisor/knowledge', { token: 'tok-finance' });
      assert.equal(rFinance.status, 403);

      const rOffice = await httpJson(baseUrl, '/api/advisor/knowledge', { token: 'tok-office' });
      assert.equal(rOffice.status, 403);

      const rFinInq = await httpJson(baseUrl, '/api/advisor/inquiries', { token: 'tok-finance' });
      assert.equal(rFinInq.status, 403);

      const rRelGet = await httpJson(baseUrl, '/api/advisor/knowledge', { token: 'tok-religious' });
      assert.equal(rRelGet.status, 200);

      // Creating a Confidential item MUST force isApprovedForAdvisor=false & isPublicVisible=false
      const rPostSecret = await httpJson(baseUrl, '/api/advisor/knowledge', {
        method: 'POST',
        token: 'tok-general',
        body: {
          id: 'kb-secret-1',
          title: 'تعليمات سرية للإدارة',
          content: 'أرقام داخلية سرية لا تُنشر',
          classification: 'Confidential',
          isApprovedForAdvisor: true,
          isPublicVisible: true,
        },
      });
      assert.equal(rPostSecret.status, 200);
      assert.equal(rPostSecret.data.item.isApprovedForAdvisor, false);
      assert.equal(rPostSecret.data.item.isPublicVisible, false);

      const rPostAdminOnly = await httpJson(baseUrl, '/api/advisor/knowledge', {
        method: 'POST',
        token: 'tok-general',
        body: {
          id: 'kb-admin-only-1',
          title: 'مذكرة داخلية للموظفين',
          content: 'تكلفة عقد السكن الداخلي',
          classification: 'Admin Only',
          isApprovedForAdvisor: true,
        },
      });
      assert.equal(rPostAdminOnly.status, 200);
      assert.equal(rPostAdminOnly.data.item.isApprovedForAdvisor, false);

      const rPostApproved = await httpJson(baseUrl, '/api/advisor/knowledge', {
        method: 'POST',
        token: 'tok-religious',
        body: {
          id: 'kb-approved-1',
          title: 'موعد انطلاق الحافلات',
          content: 'تنطلق الحافلات من الأحساء الساعة الخامسة مساءً',
          classification: 'Approved',
          isApprovedForAdvisor: true,
        },
      });
      assert.equal(rPostApproved.status, 200);
      assert.equal(rPostApproved.data.item.isApprovedForAdvisor, true);

      const kbItems = await store.listCollection<AdvisorKnowledgeItem>('advisor_knowledge');
      const unapprovedPublic: AdvisorKnowledgeItem = {
        id: 'kb-unapproved-draft',
        title: 'مسودة غير معتمدة',
        content: 'محتوى مسودة تجريبية',
        category: 'عام',
        sourceType: 'admin_knowledge',
        classification: 'Public',
        isApprovedForAdvisor: false,
        isPublicVisible: false,
        createdAt: '2026-10-01T00:00:00.000Z',
        updatedAt: '2026-10-01T00:00:00.000Z',
      };
      const allItems = [...kbItems, unapprovedPublic];

      assert.equal(isKnowledgeItemEligibleForAdvisor(allItems.find((i) => i.id === 'kb-secret-1')!), false);
      assert.equal(isKnowledgeItemEligibleForAdvisor(allItems.find((i) => i.id === 'kb-admin-only-1')!), false);
      assert.equal(isKnowledgeItemEligibleForAdvisor(unapprovedPublic), false);
      assert.equal(isKnowledgeItemEligibleForAdvisor(allItems.find((i) => i.id === 'kb-approved-1')!), true);

      const chunks = buildOfficialKnowledgeChunks({
        campaignSettings: defaultCampaignSettings,
        packages: [],
        announcements: [],
        adminKnowledge: allItems,
        advisorConfig: DEFAULT_ADVISOR_CONFIG,
      });
      const serialized = JSON.stringify(chunks);
      assert.ok(serialized.includes('موعد انطلاق الحافلات'));
      assert.ok(!serialized.includes('أرقام داخلية سرية لا تُنشر'), 'Confidential item leaked into RAG chunks');
      assert.ok(!serialized.includes('تكلفة عقد السكن الداخلي'), 'Admin Only item leaked into RAG chunks');
      assert.ok(!serialized.includes('محتوى مسودة تجريبية'), 'Unapproved item leaked into RAG chunks');
    });

    // =========================================================================
    // 2. Pilgrim Journey API & Pilgrim Portal Redaction + Timeline RBAC
    // =========================================================================
    await test('2.1 GET /api/journey/file redacts PII/finance/notes per role & self-portal sanitizes', async () => {
      const rReligious = await httpJson(baseUrl, '/api/journey/file/1011111111_1448', {
        token: 'tok-religious',
      });
      assert.equal(rReligious.status, 200);
      assert.equal(rReligious.data.pilgrim.iban, undefined, 'Religious role must not see IBAN');
      assert.equal(rReligious.data.pilgrim.paidAmount, undefined, 'Religious role must not see paidAmount');
      assert.equal(rReligious.data.pilgrim.nationalId, undefined, 'Religious role must not see nationalId');
      assert.equal(rReligious.data.pilgrim.mobile, undefined, 'Religious role must not see mobile');
      assert.equal(rReligious.data.pilgrim.nationalIdImage, undefined, 'Religious role must not see ID image');
      assert.equal(rReligious.data.record.documents.length, 0, 'Religious role must not see private documents');
      const relNoteIds = (rReligious.data.record.adminNotes as any[]).map((n) => n.id);
      assert.ok(!relNoteIds.includes('note_mgmt'), 'management_only note must be hidden from Religious');
      assert.ok(!relNoteIds.includes('note_fin'), 'finance department note must be hidden from Religious');
      assert.ok(relNoteIds.includes('note_rel'), 'own department note should remain visible');

      const rOffice = await httpJson(baseUrl, '/api/journey/file/1011111111_1448', {
        token: 'tok-office',
      });
      assert.equal(rOffice.status, 200);
      assert.equal(rOffice.data.pilgrim.iban, undefined, 'Office role must not see financial IBAN');
      assert.equal(rOffice.data.pilgrim.paidAmount, undefined, 'Office role must not see financial amounts');

      const rFinance = await httpJson(baseUrl, '/api/journey/file/1011111111_1448', {
        token: 'tok-finance',
      });
      assert.equal(rFinance.status, 200);
      assert.equal(rFinance.data.pilgrim.iban, 'SA0335000000012345678901');
      assert.equal(rFinance.data.pilgrim.nationalIdImage, undefined, 'Finance role must not see ID card image');

      // Pilgrim Self-Portal sanitization strips internal adminNotes & internal staff tasks
      const selfRecord = sanitizeJourneyRecordForPilgrim(seedJourneyRecords['1011111111_1448']);
      assert.ok(selfRecord);
      assert.equal(selfRecord.adminNotes.length, 0);
      assert.equal(selfRecord.tasks.length, 0);

      const selfPilgrim = sanitizePilgrimForSelfPortal({
        ...seedPilgrims['1011111111_1448'],
        adminNotes: 'سري',
      } as any);
      assert.equal('adminNotes' in selfPilgrim, false);
    });

    await test('2.2 POST /api/journey/file/:id/timeline-event rejects unauth (401) and unauthorized roles (403)', async () => {
      const rUnauth = await httpJson(baseUrl, '/api/journey/file/1011111111_1448/timeline-event', {
        method: 'POST',
        body: { category: 'finance', title: 'اختراق مالي' },
      });
      assert.equal(rUnauth.status, 401);

      const rReligiousFin = await httpJson(baseUrl, '/api/journey/file/1011111111_1448/timeline-event', {
        method: 'POST',
        token: 'tok-religious',
        body: { category: 'finance', title: 'اعتماد مالي غير مصرح' },
      });
      assert.equal(rReligiousFin.status, 403);

      const rFinanceTransport = await httpJson(baseUrl, '/api/journey/file/1011111111_1448/timeline-event', {
        method: 'POST',
        token: 'tok-finance',
        body: { category: 'transport', title: 'تعديل حافلة غير مصرح' },
      });
      assert.equal(rFinanceTransport.status, 403);

      const rFinanceValid = await httpJson(baseUrl, '/api/journey/file/1011111111_1448/timeline-event', {
        method: 'POST',
        token: 'tok-finance',
        body: { category: 'finance', title: 'تأكيد استلام الدفعة الثانية' },
      });
      assert.equal(rFinanceValid.status, 200);
      assert.equal(rFinanceValid.data.ok, true);
    });

    // =========================================================================
    // 3. Media Security (Magic Bytes, Blocked Extensions, Private Dir, IDOR, Signed Token, Clean Audit)
    // =========================================================================
    await test('3.1 Media upload blocks dangerous extensions & spoofed magic bytes, isolates private files, enforces IDOR & audit hygiene', async () => {
      // Dangerous extensions rejected
      for (const dangerousName of ['xss.svg', 'phish.html', 'payload.js']) {
        const rDanger = await httpJson(baseUrl, '/api/media/upload', {
          method: 'POST',
          token: 'tok-office',
          body: {
            scope: 'private',
            fileHash: 'hash_bad_ext',
            mimeType: 'image/png',
            fileName: dangerousName,
            base64Data: VALID_PNG_BASE64,
          },
        });
        assert.equal(rDanger.status, 400, `Expected 400 for ${dangerousName}`);
      }

      // Spoofed magic bytes (plain JavaScript text claiming image/png and application/pdf)
      const spoofedB64 = Buffer.from('<script>alert(1)</script>', 'utf-8').toString('base64');
      const rSpoofPng = await httpJson(baseUrl, '/api/media/upload', {
        method: 'POST',
        token: 'tok-office',
        body: {
          scope: 'private',
          fileHash: 'hash_spoof_png',
          mimeType: 'image/png',
          fileName: 'id_card.png',
          base64Data: spoofedB64,
        },
      });
      assert.equal(rSpoofPng.status, 400);

      const rSpoofPdf = await httpJson(baseUrl, '/api/media/upload', {
        method: 'POST',
        token: 'tok-office',
        body: {
          scope: 'private',
          fileHash: 'hash_spoof_pdf',
          mimeType: 'application/pdf',
          fileName: 'receipt.pdf',
          base64Data: spoofedB64,
        },
      });
      assert.equal(rSpoofPdf.status, 400);

      // Valid private PNG & PDF uploads stored ONLY in privateMediaDir (never under publicMediaDir)
      const rPrivPng = await httpJson(baseUrl, '/api/media/upload', {
        method: 'POST',
        token: 'tok-office',
        body: {
          scope: 'private',
          fileHash: 'pilgrim1_doc_png',
          mimeType: 'image/png',
          fileName: 'id_front.png',
          base64Data: VALID_PNG_BASE64,
          linkedRecordId: '1011111111_1448',
        },
      });
      assert.equal(rPrivPng.status, 200);
      assert.ok(String(rPrivPng.data.url).startsWith('/api/media/private-ref/'));
      const savedPrivPath = path.join(privateMediaDir, String(rPrivPng.data.storagePath));
      assert.equal(fs.existsSync(savedPrivPath), true, 'Private PNG must exist inside privateMediaDir');
      assert.equal(
        fs.existsSync(path.join(publicMediaDir, path.basename(String(rPrivPng.data.storagePath)))),
        false,
        'Private PNG must NEVER be stored under publicMediaDir'
      );

      // Register second pilgrim's private document in mediaAssets so pilgrim IDOR test can run
      await store.setDoc('mediaAssets', 'pilgrim2_secret_asset', {
        id: 'pilgrim2_secret_asset',
        fileHash: 'pilgrim2_secret_asset',
        kind: 'image',
        url: '/api/media/private-ref/private%2Fpilgrim2_secret_id.png',
        storagePath: 'private/pilgrim2_secret_id.png',
        linkedRecordIds: ['1022222222_1448'],
      });
      await fs.promises.writeFile(
        path.join(privateMediaDir, 'private', 'pilgrim2_secret_id.png'),
        Buffer.from(VALID_PNG_BASE64, 'base64')
      );

      // Unauthenticated -> 401
      const rUnauthAccess = await httpJson(baseUrl, '/api/media/private-access-url', {
        method: 'POST',
        body: { storagePath: rPrivPng.data.storagePath },
      });
      assert.equal(rUnauthAccess.status, 401);

      // Unauthorized role (Cultural) -> 403
      const rCulturalAccess = await httpJson(baseUrl, '/api/media/private-access-url', {
        method: 'POST',
        token: 'tok-cultural',
        body: { storagePath: rPrivPng.data.storagePath },
      });
      assert.equal(rCulturalAccess.status, 403);

      // Pilgrim 1 trying to access Pilgrim 2's private file (IDOR) -> 403
      const rPilgrimIdor = await httpJson(baseUrl, '/api/media/private-access-url', {
        method: 'POST',
        headers: {
          'X-Pilgrim-National-Id': '1011111111',
          'X-Pilgrim-Reference': '5001',
        },
        body: { storagePath: 'private/pilgrim2_secret_id.png' },
      });
      assert.equal(rPilgrimIdor.status, 403);

      // Valid authorized access issues short-lived download URL and serves file cleanly
      const rValidAccess = await httpJson(baseUrl, '/api/media/private-access-url', {
        method: 'POST',
        token: 'tok-office',
        body: { storagePath: rPrivPng.data.storagePath },
      });
      assert.equal(rValidAccess.status, 200);
      assert.ok(String(rValidAccess.data.downloadUrl).startsWith('/api/media/private/'));

      const signedToken = String(rValidAccess.data.downloadUrl).replace('/api/media/private/', '');
      const rServe = await fetch(`${baseUrl}${rValidAccess.data.downloadUrl}`);
      assert.equal(rServe.status, 200);
      assert.equal(rServe.headers.get('x-content-type-options'), 'nosniff');

      // Tampered / expired download token -> 401
      const rBadTok = await httpJson(baseUrl, '/api/media/private/eyJleHAiOjF9.invalidSig');
      assert.equal(rBadTok.status, 401);

      // Valid signed-upload-url -> single-use token -> replay blocked (409)
      const rSignedUploadUrl = await httpJson(baseUrl, '/api/media/signed-upload-url', {
        method: 'POST',
        token: 'tok-office',
        body: {
          scope: 'private',
          mimeType: 'application/pdf',
          fileHash: 'pdf_receipt_hash_1',
          fileName: 'receipt.pdf',
        },
      });
      assert.equal(rSignedUploadUrl.status, 200);
      const rFirstPut = await httpJson(baseUrl, rSignedUploadUrl.data.uploadUrl, {
        method: 'POST',
        body: { base64Data: VALID_PDF_BASE64, fileName: 'receipt.pdf' },
      });
      assert.equal(rFirstPut.status, 200);
      const rReplayPut = await httpJson(baseUrl, rSignedUploadUrl.data.uploadUrl, {
        method: 'POST',
        body: { base64Data: VALID_PDF_BASE64, fileName: 'receipt.pdf' },
      });
      assert.equal(rReplayPut.status, 409);

      // Verify zero signed tokens exist inside activityLogs audit records
      await new Promise((r) => setTimeout(r, 30));
      const auditLogs = await store.listCollection<any>('activityLogs');
      const serializedLogs = JSON.stringify(auditLogs);
      assert.equal(serializedLogs.includes(signedToken), false, 'Audit log must NEVER store signed download tokens');
      const uploadToken = String(rSignedUploadUrl.data.uploadUrl).replace('/api/media/signed-upload/', '');
      assert.equal(serializedLogs.includes(uploadToken), false, 'Audit log must NEVER store signed upload tokens');
    });

    // =========================================================================
    // 4. Presence Anti-Spoofing & Visitor Counter RBAC
    // =========================================================================
    await test('4.1 Presence blocks admin spoofing (403) and restricts visitor reset strictly to General Admin', async () => {
      const rSpoof = await httpJson(baseUrl, '/api/presence/admin/heartbeat', {
        method: 'POST',
        token: 'tok-office',
        body: { adminId: 'usr-general' },
      });
      assert.equal(rSpoof.status, 403);

      const rOwn = await httpJson(baseUrl, '/api/presence/admin/heartbeat', {
        method: 'POST',
        token: 'tok-office',
        body: {},
      });
      assert.equal(rOwn.status, 200);
      assert.equal(rOwn.data.presence.id, 'usr-office');

      for (const nonGeneralToken of ['tok-office', 'tok-finance', 'tok-cultural', 'tok-religious']) {
        const rResetDenied = await httpJson(baseUrl, '/api/presence/visitor/reset', {
          method: 'POST',
          token: nonGeneralToken,
        });
        assert.equal(rResetDenied.status, 403, `Expected 403 visitor reset for ${nonGeneralToken}`);
      }

      const rResetGeneral = await httpJson(baseUrl, '/api/presence/visitor/reset', {
        method: 'POST',
        token: 'tok-general',
      });
      assert.equal(rResetGeneral.status, 200);
      assert.equal(rResetGeneral.data.totalVisitorsCount, 0);

      const rStats = await httpJson(baseUrl, '/api/presence/visitor/stats');
      assert.equal(rStats.status, 200);
      assert.equal('visitors' in (rStats.data as any), false);
    });

    // =========================================================================
    // 5. Biometric Challenge/Verify Hardening (WebAuthn SPKI ECDSA + Replay Prevention)
    // =========================================================================
    await test('5.1 Biometric auth rejects suspended/mustChangePassword/revoked, prevents challenge replay, and verifies real ECDSA signature', async () => {
      // Blocked account statuses / revoked devices
      const rSusp = await httpJson(baseUrl, '/api/auth/staff/biometric/challenge', {
        method: 'POST',
        body: {
          userId: 'usr-suspended',
          deviceId: 'dev-suspended',
          credentialId: 'cred-susp-1',
          deviceToken: suspendedDeviceToken,
          deviceFingerprint: 'fp-susp-1',
        },
      });
      assert.equal(rSusp.status, 403);

      const rMustChange = await httpJson(baseUrl, '/api/auth/staff/biometric/challenge', {
        method: 'POST',
        body: {
          userId: 'usr-mustchange',
          deviceId: 'dev-mustchange',
          credentialId: 'cred-mc-1',
          deviceToken: mustChangeDeviceToken,
          deviceFingerprint: 'fp-mc-1',
        },
      });
      assert.equal(rMustChange.status, 403);

      const rRevoked = await httpJson(baseUrl, '/api/auth/staff/biometric/challenge', {
        method: 'POST',
        body: {
          userId: 'usr-office',
          deviceId: 'dev-revoked',
          credentialId: 'cred-rev-1',
          deviceToken: revokedDeviceToken,
          deviceFingerprint: 'fp-rev-1',
        },
      });
      assert.equal(rRevoked.status, 403);

      // Generate real WebAuthn P-256 ECDSA keypair (private key NEVER sent to server)
      const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const spkiB64Url = Buffer.from(
        publicKey.export({ format: 'der', type: 'spki' })
      ).toString('base64url');
      const credId = 'cred-ecdsa-office-1';

      const rReg = await httpJson(baseUrl, '/api/auth/staff/biometric/register', {
        method: 'POST',
        token: 'tok-office',
        body: {
          deviceId: 'dev-office-active',
          credentialId: credId,
          publicKeySpki: spkiB64Url,
          biometricLabel: 'TouchID Office',
        },
      });
      assert.equal(rReg.status, 200);
      assert.equal(rReg.data.device.biometricEnabled, true);
      assert.equal('deviceTokenHash' in rReg.data.device, false);

      // Request server challenge
      const rChallenge = await httpJson(baseUrl, '/api/auth/staff/biometric/challenge', {
        method: 'POST',
        body: {
          userId: 'usr-office',
          deviceId: 'dev-office-active',
          credentialId: credId,
          deviceToken: activeDeviceToken,
          deviceFingerprint: 'fp-office-1',
        },
      });
      assert.equal(rChallenge.status, 200);
      const { challengeId, challengeB64 } = rChallenge.data;
      assert.ok(challengeId && challengeB64);

      // Sign WebAuthn assertion (RP ID hash 32B + flags UP|UV 0x05 + signCount 4B = 37B)
      const authDataBuf = Buffer.alloc(37);
      crypto.createHash('sha256').update('localhost').digest().copy(authDataBuf, 0);
      authDataBuf[32] = 0x05; // UP (0x01) + UV (0x04)
      authDataBuf.writeUInt32BE(1, 33);

      const clientDataBuf = Buffer.from(
        JSON.stringify({
          type: 'webauthn.get',
          challenge: challengeB64,
          origin: 'https://localhost:3000',
        }),
        'utf-8'
      );
      const clientDataHash = crypto.createHash('sha256').update(clientDataBuf).digest();
      const signedPayload = Buffer.concat([authDataBuf, clientDataHash]);
      const sigBuf = crypto.sign('sha256', signedPayload, privateKey);

      const verifyBody = {
        challengeId,
        credentialId: credId,
        clientDataJSON: clientDataBuf.toString('base64url'),
        authenticatorData: authDataBuf.toString('base64url'),
        signature: sigBuf.toString('base64url'),
        deviceToken: activeDeviceToken,
        deviceFingerprint: 'fp-office-1',
      };

      const rVerify = await httpJson(baseUrl, '/api/auth/staff/biometric/verify', {
        method: 'POST',
        body: verifyBody,
      });
      assert.equal(rVerify.status, 200);
      assert.ok(String(rVerify.data.token || '').startsWith('qaem_sess_'));
      const decodedClaim = verifyAdminSessionToken(String(rVerify.data.token));
      assert.ok(decodedClaim && decodedClaim.uid === 'usr-office', 'Issued token must verify cleanly');

      // Challenge replay MUST be rejected (401)
      const rReplay = await httpJson(baseUrl, '/api/auth/staff/biometric/verify', {
        method: 'POST',
        body: verifyBody,
      });
      assert.equal(rReplay.status, 401);
    });

    // =========================================================================
    // 6. Governance API (Daily Audit Logs RBAC, Preset IDOR, Secret-Redacted Backups)
    // =========================================================================
    await test('6.1 Governance enforces daily logs RBAC, preset IDOR, and General-Admin-only secret-redacted backups', async () => {
      // Daily logs denied for non-privileged roles
      for (const nonPrivToken of ['tok-finance', 'tok-cultural', 'tok-religious', 'tok-office']) {
        const rDenied = await httpJson(baseUrl, '/api/governance/audit-logs/daily', {
          token: nonPrivToken,
        });
        assert.equal(rDenied.status, 403, `Expected 403 daily audit logs for ${nonPrivToken}`);
      }

      const todayStr = new Date().toISOString().slice(0, 10);
      const rGeneralLogs = await httpJson(
        baseUrl,
        `/api/governance/audit-logs/daily?date=${todayStr}&page=1&pageSize=20`,
        { token: 'tok-general' }
      );
      assert.equal(rGeneralLogs.status, 200);
      assert.equal(rGeneralLogs.data.immutable, true);
      assert.ok(Array.isArray(rGeneralLogs.data.items));

      // Preset delete IDOR blocked for non-owner (Office deleting Finance preset)
      const rIdorPreset = await httpJson(baseUrl, '/api/governance/report-presets/preset-fin-1', {
        method: 'DELETE',
        token: 'tok-office',
      });
      assert.equal(rIdorPreset.status, 403);

      // Owner CAN delete their preset
      const rOwnerDel = await httpJson(baseUrl, '/api/governance/report-presets/preset-fin-1', {
        method: 'DELETE',
        token: 'tok-finance',
      });
      assert.equal(rOwnerDel.status, 200);

      // Backups & Backup Schedule blocked for Finance / Office / Cultural / Religious
      for (const tok of ['tok-finance', 'tok-office', 'tok-cultural', 'tok-religious']) {
        const rSched = await httpJson(baseUrl, '/api/governance/backup-schedule', { token: tok });
        assert.equal(rSched.status, 403);
        const rList = await httpJson(baseUrl, '/api/governance/backups', { token: tok });
        assert.equal(rList.status, 403);
        const rSnap = await httpJson(baseUrl, '/api/governance/backups/snapshot', {
          method: 'POST',
          token: tok,
          body: { seasonYear: '1448' },
        });
        assert.equal(rSnap.status, 403);
      }

      // General Admin snapshot redacts ALL secrets and omits staff_sessions & auth_lockouts
      const rBackup = await httpJson(baseUrl, '/api/governance/backups/snapshot', {
        method: 'POST',
        token: 'tok-general',
        body: { seasonYear: '1448', triggerType: 'manual' },
      });
      assert.equal(rBackup.status, 201);
      const bundleStr = String(rBackup.data.bundleJson || '');
      const parsedBundle = JSON.parse(bundleStr);
      assert.equal('staff_sessions' in parsedBundle.data, false, 'staff_sessions leaked');
      assert.equal('auth_lockouts' in parsedBundle.data, false, 'auth_lockouts leaked');
      const leakedTotpCols = Object.entries(parsedBundle.data || {})
        .filter(([, rows]) => JSON.stringify(rows).includes('SUPER_SECRET_TOTP_SEED'))
        .map(([col]) => col);
      assert.equal(bundleStr.includes('SUPER_SECRET_TOTP_SEED'), false, `totpSecret leaked in: ${leakedTotpCols.join(',')}`);
      assert.equal(bundleStr.includes('PENDING_SECRET'), false, 'pendingTotpSecret leaked');
      assert.equal(bundleStr.includes(pinHash), false, 'pinHash leaked');
      assert.equal(bundleStr.includes(shaHex(activeDeviceToken)), false, 'deviceTokenHash leaked');
      assert.equal(bundleStr.includes('qaem_sess_secret_leak_check'), false, 'sessionToken leaked');

      for (const admDoc of parsedBundle.data.adminUsers || []) {
        assert.equal('pin' in admDoc, false, 'admDoc.pin leaked');
        assert.equal('totpSecret' in admDoc, false, 'admDoc.totpSecret leaked');
        assert.equal('pendingTotpSecret' in admDoc, false, 'admDoc.pendingTotpSecret leaked');
      }
      for (const devDoc of parsedBundle.data.trusted_devices || []) {
        assert.equal('deviceTokenHash' in devDoc, false, 'devDoc.deviceTokenHash leaked');
        assert.equal('biometricPublicKeySpki' in devDoc, false, 'devDoc.biometricPublicKeySpki leaked');
      }
    });

    // =========================================================================
    // 7. Role Workspace API RBAC Matrix Closure
    // =========================================================================
    await test('7.1 Role Workspace enforces strict domain RBAC across all 5 roles', async () => {
      // Religious inquiries: 403 for Finance, Office, Cultural; 200 for Religious & General Admin
      for (const denied of ['tok-finance', 'tok-office', 'tok-cultural']) {
        const rGet = await httpJson(baseUrl, '/api/role-workspace/religious-inquiries', {
          token: denied,
        });
        assert.equal(rGet.status, 403, `Expected 403 GET religious-inquiries for ${denied}`);
        const rPost = await httpJson(baseUrl, '/api/role-workspace/religious-inquiries', {
          method: 'POST',
          token: denied,
          body: { id: 'inq-denied', question: 'اختبار' },
        });
        assert.equal(rPost.status, 403, `Expected 403 POST religious-inquiries for ${denied}`);
      }
      assert.equal(
        (await httpJson(baseUrl, '/api/role-workspace/religious-inquiries', { token: 'tok-religious' })).status,
        200
      );
      assert.equal(
        (await httpJson(baseUrl, '/api/role-workspace/religious-inquiries', { token: 'tok-general' })).status,
        200
      );

      // Cultural programs: 403 for Finance, Office, Religious; 200 for Cultural & General Admin
      for (const denied of ['tok-finance', 'tok-office', 'tok-religious']) {
        const rGet = await httpJson(baseUrl, '/api/role-workspace/cultural-programs', {
          token: denied,
        });
        assert.equal(rGet.status, 403, `Expected 403 GET cultural-programs for ${denied}`);
        const rPost = await httpJson(baseUrl, '/api/role-workspace/cultural-programs', {
          method: 'POST',
          token: denied,
          body: { id: 'prog-denied', title: 'اختبار' },
        });
        assert.equal(rPost.status, 403, `Expected 403 POST cultural-programs for ${denied}`);
        const rDel = await httpJson(baseUrl, '/api/role-workspace/cultural-programs/p1', {
          method: 'DELETE',
          token: denied,
        });
        assert.equal(rDel.status, 403, `Expected 403 DELETE cultural-programs for ${denied}`);
      }
      assert.equal(
        (await httpJson(baseUrl, '/api/role-workspace/cultural-programs', { token: 'tok-cultural' })).status,
        200
      );
      assert.equal(
        (await httpJson(baseUrl, '/api/role-workspace/cultural-programs', { token: 'tok-general' })).status,
        200
      );
    });

    // =========================================================================
    // 8. createServerPollingSubscription Lifecycle & 401 Session Termination
    // =========================================================================
    await test('8.1 createServerPollingSubscription handles 401 stop, non-overlapping in-flight, hidden visibility pause & unsubscribe', async () => {
      const origWindow = (globalThis as any).window;
      const origDocument = (globalThis as any).document;

      let nextTimerId = 1;
      const intervals = new Map<number, { fn: () => void; ms: number }>();
      const clearedIds: number[] = [];
      const dispatchedEvents: string[] = [];

      const mockDocument = { visibilityState: 'visible' as 'visible' | 'hidden' };
      const mockWindow = {
        setInterval(fn: () => void, ms: number) {
          const id = nextTimerId++;
          intervals.set(id, { fn, ms });
          return id;
        },
        clearInterval(id: number) {
          clearedIds.push(id);
          intervals.delete(id);
        },
        dispatchEvent(evt: any) {
          dispatchedEvents.push(String(evt?.type || ''));
          return true;
        },
        addEventListener() {},
        removeEventListener() {},
      };

      (globalThis as any).window = mockWindow;
      (globalThis as any).document = mockDocument;

      try {
        // 8a. Non-overlapping in-flight guard & hidden visibility pause & clean unsubscribe
        let resolveFirst!: (v: string) => void;
        let fetchCount = 0;
        const received: string[] = [];

        const unsub = createServerPollingSubscription<string>(
          () => {
            fetchCount++;
            if (fetchCount === 1) {
              return new Promise<string>((r) => {
                resolveFirst = r;
              });
            }
            return Promise.resolve(`res_${fetchCount}`);
          },
          (d) => received.push(d),
          { intervalMs: 5000 }
        );

        assert.equal(fetchCount, 1);
        assert.equal(intervals.size, 1);
        const timerEntry = Array.from(intervals.values())[0];

        // Trigger tick while first fetch is still in-flight -> MUST NOT overlap
        timerEntry.fn();
        assert.equal(fetchCount, 1, 'Overlapping tick while in-flight must be skipped');

        resolveFirst('res_1');
        await new Promise((r) => setTimeout(r, 10));
        assert.deepEqual(received, ['res_1']);

        // Hidden tab -> scheduled tick MUST pause
        mockDocument.visibilityState = 'hidden';
        timerEntry.fn();
        assert.equal(fetchCount, 1, 'Tick while document is hidden must be skipped');

        // Visible tab -> scheduled tick resumes
        mockDocument.visibilityState = 'visible';
        timerEntry.fn();
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(fetchCount, 2);
        assert.deepEqual(received, ['res_1', 'res_2']);

        // Unsubscribe cleans up timer
        unsub();
        assert.equal(intervals.size, 0);
        assert.equal(clearedIds.length, 1);

        // 8b. HTTP 401 stops polling immediately, invokes onUnauthorized, dispatches session-expired event
        let unauthorizedCalls = 0;
        let unauthFetchCount = 0;
        createServerPollingSubscription<string>(
          async () => {
            unauthFetchCount++;
            throw new ApiClientError('انتهت الجلسة', 401);
          },
          () => {},
          {
            intervalMs: 5000,
            onUnauthorized: () => {
              unauthorizedCalls++;
            },
          }
        );

        await new Promise((r) => setTimeout(r, 15));
        assert.equal(unauthFetchCount, 1);
        assert.equal(unauthorizedCalls, 1);
        assert.equal(intervals.size, 0, '401 must immediately clear polling timer');
        assert.ok(dispatchedEvents.includes('qaem-admin-session-expired'));
      } finally {
        (globalThis as any).window = origWindow;
        (globalThis as any).document = origDocument;
      }
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\nPhase 6-C Final Closure Summary: ${passed}/${results.length} passed, ${failed} failed\n`);
  if (failed > 0) {
    process.exit(1);
  }
}

void runPhase6cSuite();
