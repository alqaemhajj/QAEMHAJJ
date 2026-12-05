import crypto from 'crypto';
import type express from 'express';
import { initialAdminUsers } from '../data/initialData';
import type { AdminUser, TrustedDevice } from '../types';
import { hashPasswordSecure, validateStrongPassword, verifyPasswordSecure } from '../utils/pinAuth';
import { buildOtpAuthUri, generateTotpSecret, verifyTotpCode } from '../utils/totpAuth';
import {
  getFirebaseAppletConfig,
  issueAdminSessionToken,
  revokeAdminSessionToken,
  revokeAllSessionsForAdmin,
  sanitizeAdminUserForClient,
  verifyAdminRequest,
  type VerifiedAdminContext,
} from './firestoreRest';
import { evaluateServerAuthorization, recordServerAuditEvent } from './governanceApi';
import { isAllowedCorsOrigin } from './securityMiddleware';
import {
  getServerStore,
  stripUndefinedDeep,
  type ServerStoreAdapter,
} from './serverDb';

export const MAX_FAILED_LOGIN_ATTEMPTS = 5;
export const LOCKOUT_DURATION_MS = 15 * 60 * 1000;
const SUPER_ADMIN_GOOGLE_EMAIL = 'alqaemhajj313@gmail.com';

export interface AuthLockoutRecord {
  id: string;
  identifier: string;
  failedAttempts: number;
  lockedUntil: number;
  lastAttemptAt: string;
  lastReason?: string;
}

export interface StaffAuthAdapter {
  listAdminUsers(): Promise<AdminUser[]>;
  verifyAdmin(req: express.Request): Promise<{
    authorized: boolean;
    status: number;
    error?: string;
    admin?: VerifiedAdminContext;
  }>;
  recordAudit?(params: Parameters<typeof recordServerAuditEvent>[0]): Promise<void>;
  store?: ServerStoreAdapter;
  verifyGoogleIdToken?(idToken: string): Promise<{ uid: string; email: string; emailVerified: boolean; displayName: string } | null>;
}

function normalizeLockoutDocId(identifier: string): string {
  const clean = String(identifier || '').trim().toLowerCase();
  if (!clean) return 'lock_anonymous';
  const safe = clean.replace(/[^a-z0-9]/g, '_').replace(/_+/g, '_').slice(0, 96);
  return `lock_${safe || 'unknown'}`;
}

function sha256HexServer(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf-8').digest('hex');
}

function safeTimingEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

export function createFirestoreStaffAuthAdapter(storeOverride?: ServerStoreAdapter): StaffAuthAdapter {
  const store = storeOverride || getServerStore();
  return {
    store,
    async listAdminUsers() {
      let adminsList: AdminUser[] = [];
      try {
        adminsList = await store.listCollection<AdminUser>('adminUsers');
      } catch {
        // fallback if offline
      }
      return adminsList.length > 0 ? adminsList : initialAdminUsers;
    },
    async verifyAdmin(req) {
      return verifyAdminRequest(req, { requireSignedToken: true });
    },
    async recordAudit(params) {
      await recordServerAuditEvent(params);
    },
  };
}

export function registerStaffAuthRoutes(
  app: express.Express,
  adapter: StaffAuthAdapter = createFirestoreStaffAuthAdapter()
) {
  const store = adapter.store || getServerStore();

  // In-memory short-lived pre-auth challenges for forced password change & 2FA TOTP enrollment/verify
  const preAuthChallenges = new Map<
    string,
    {
      adminId: string;
      email: string;
      method: 'password_2fa' | 'google_2fa';
      pendingTotpSecret?: string;
      expiresAt: number;
    }
  >();

  // In-memory mirror for lockouts so tests with custom StaffAuthAdapter without `store` still enforce lockout
  const memoryLockouts = new Map<string, AuthLockoutRecord>();

  const pruneChallenges = () => {
    const now = Date.now();
    for (const [k, v] of preAuthChallenges.entries()) {
      if (v.expiresAt < now) preAuthChallenges.delete(k);
    }
  };

  const issuePreAuthChallenge = (data: {
    adminId: string;
    email: string;
    method: 'password_2fa' | 'google_2fa';
  }): string => {
    pruneChallenges();
    const token = `qaem_pre_${crypto.randomBytes(24).toString('base64url')}`;
    preAuthChallenges.set(token, {
      ...data,
      expiresAt: Date.now() + 10 * 60 * 1000,
    });
    return token;
  };

  const getLockoutRecord = async (identifier: string): Promise<AuthLockoutRecord | null> => {
    const docId = normalizeLockoutDocId(identifier);
    const mem = memoryLockouts.get(docId) || null;
    let remote: AuthLockoutRecord | null = null;
    if (adapter.store) {
      try {
        remote = await store.getDoc<AuthLockoutRecord>('auth_lockouts', docId);
      } catch {
        // ignore
      }
    }
    const merged = remote || mem;
    if (!merged) return null;
    if (merged.lockedUntil > 0 && merged.lockedUntil <= Date.now()) {
      memoryLockouts.delete(docId);
      if (adapter.store) {
        await store.deleteDoc('auth_lockouts', docId).catch(() => {});
      }
      return null;
    }
    return merged;
  };

  const recordFailedAttemptServer = async (
    identifier: string,
    reason: 'password' | 'totp'
  ): Promise<{ isLocked: boolean; failedAttempts: number; remainingAttempts: number; lockedUntil: number; remainingSeconds: number }> => {
    const clean = String(identifier || '').trim().toLowerCase() || 'unknown';
    const docId = normalizeLockoutDocId(clean);
    const current = await getLockoutRecord(clean);
    const now = Date.now();
    if (current && current.lockedUntil > now) {
      const remMs = current.lockedUntil - now;
      return {
        isLocked: true,
        failedAttempts: current.failedAttempts,
        remainingAttempts: 0,
        lockedUntil: current.lockedUntil,
        remainingSeconds: Math.ceil(remMs / 1000),
      };
    }

    const nextAttempts = (current?.failedAttempts || 0) + 1;
    const lockedUntil = nextAttempts >= MAX_FAILED_LOGIN_ATTEMPTS ? now + LOCKOUT_DURATION_MS : 0;
    const record: AuthLockoutRecord = {
      id: docId,
      identifier: clean,
      failedAttempts: nextAttempts,
      lockedUntil,
      lastAttemptAt: new Date(now).toISOString(),
      lastReason: reason === 'totp' ? 'رمز تحقق 2FA خاطئ' : 'كلمة مرور خاطئة',
    };
    memoryLockouts.set(docId, record);
    if (adapter.store) {
      await store.setDoc('auth_lockouts', docId, record).catch(() => {});
    }
    return {
      isLocked: lockedUntil > now,
      failedAttempts: nextAttempts,
      remainingAttempts: Math.max(0, MAX_FAILED_LOGIN_ATTEMPTS - nextAttempts),
      lockedUntil,
      remainingSeconds: lockedUntil > now ? Math.ceil((lockedUntil - now) / 1000) : 0,
    };
  };

  const clearLockoutServer = async (identifier: string): Promise<void> => {
    const docId = normalizeLockoutDocId(identifier);
    memoryLockouts.delete(docId);
    if (adapter.store) {
      await store.deleteDoc('auth_lockouts', docId).catch(() => {});
    }
  };

  const verifyTrustedDeviceServer = async (
    userId: string,
    rawDeviceToken?: string,
    deviceFingerprint?: string
  ): Promise<TrustedDevice | null> => {
    if (!userId || !rawDeviceToken || rawDeviceToken.length < 32 || !deviceFingerprint) {
      return null;
    }
    try {
      const all = await store.listCollection<TrustedDevice>('trusted_devices');
      const tokenHash = sha256HexServer(rawDeviceToken);
      const matched = all.find(
        (d) =>
          d &&
          !d.revoked &&
          d.userId === userId &&
          safeTimingEqual(String(d.deviceTokenHash || ''), tokenHash) &&
          safeTimingEqual(String(d.deviceFingerprint || ''), deviceFingerprint)
      );
      if (!matched) return null;
      const nowIso = new Date().toISOString();
      await store.updateDoc('trusted_devices', matched.id, { lastUsedAt: nowIso }).catch(() => {});
      return { ...matched, lastUsedAt: nowIso };
    } catch {
      return null;
    }
  };

  const registerTrustedDeviceServer = async (
    user: AdminUser,
    meta: {
      deviceFingerprint: string;
      deviceName?: string;
      browserName?: string;
      osName?: string;
      deviceType?: 'desktop' | 'mobile' | 'tablet';
    }
  ): Promise<{ device: TrustedDevice; rawDeviceToken: string }> => {
    const rawDeviceToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = sha256HexServer(rawDeviceToken);
    const nowIso = new Date().toISOString();
    const safeUserPart = String(user.id || 'usr').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 36);
    const deviceId = `td_${safeUserPart}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;

    const device: TrustedDevice = {
      id: deviceId,
      userId: user.id,
      userEmail: String(user.email || user.username || '').trim().toLowerCase(),
      userName: user.fullName || user.username,
      deviceName: String(meta.deviceName || 'Web Browser').slice(0, 120),
      deviceType: meta.deviceType || 'desktop',
      browserName: String(meta.browserName || 'Browser').slice(0, 60),
      osName: String(meta.osName || 'OS').slice(0, 60),
      deviceTokenHash: tokenHash,
      deviceFingerprint: String(meta.deviceFingerprint).slice(0, 128),
      trustedAt: nowIso,
      lastUsedAt: nowIso,
      biometricEnabled: false,
      revoked: false,
    };

    await store.setDoc('trusted_devices', deviceId, device);
    return { device, rawDeviceToken };
  };

  const findAdminById = async (adminId: string): Promise<AdminUser | null> => {
    const list = await adapter.listAdminUsers();
    return list.find((u) => u.id === adminId) || null;
  };

  /**
   * 1. Server-Verified Staff Login (Enforces 5-attempt lockout, never leaks pin/totpSecret)
   */
  app.post('/api/auth/staff/login', async (req, res) => {
    try {
      const body = (req.body || {}) as {
        username?: string;
        email?: string;
        identifier?: string;
        password?: string;
        deviceToken?: string;
        deviceFingerprint?: string;
        enforceInteractiveGates?: boolean;
      };
      const cleanUser = String(body.username || body.email || body.identifier || '').trim().toLowerCase().slice(0, 160);
      const rawPassword = String(body.password || '');

      if (!cleanUser || !rawPassword) {
        res.status(400).json({ error: 'يرجى إدخال البريد الإلكتروني وكلمة المرور.' });
        return;
      }

      // Brute-force lockout check BEFORE password verification
      const existingLock = await getLockoutRecord(cleanUser);
      if (existingLock && existingLock.lockedUntil > Date.now()) {
        const remainingSeconds = Math.ceil((existingLock.lockedUntil - Date.now()) / 1000);
        res.status(423).json({
          error: 'تم حظر تسجيل الدخول مؤقتاً لمدة 15 دقيقة بسبب تكرار المحاولات الخاطئة.',
          locked: true,
          lockedUntil: existingLock.lockedUntil,
          remainingSeconds,
        });
        return;
      }

      const adminsList = await adapter.listAdminUsers();
      const matched = adminsList.find((u) => {
        const uName = String(u.username || '').trim().toLowerCase();
        const uEmail = String(u.email || '').trim().toLowerCase();
        return uName === cleanUser || uEmail === cleanUser;
      });

      if (!matched) {
        const lockState = await recordFailedAttemptServer(cleanUser, 'password');
        await adapter.recordAudit?.({
          admin: null,
          category: 'الأمان والمصادقة',
          action: 'فشل محاولة تسجيل دخول إداري (حساب غير موجود)',
          target: cleanUser,
          result: 'مرفوض أمنياً',
        });
        res.status(lockState.isLocked ? 423 : 401).json({
          error: lockState.isLocked
            ? 'تم تعليق الدخول مؤقتاً لمدة 15 دقيقة بعد 5 محاولات فاشلة متتالية.'
            : 'البريد الإلكتروني أو كلمة المرور غير صحيحة.',
          locked: lockState.isLocked,
          lockedUntil: lockState.lockedUntil,
          remainingAttempts: lockState.remainingAttempts,
        });
        return;
      }

      if (matched.status === 'suspended') {
        await adapter.recordAudit?.({
          admin: null,
          category: 'الأمان والمصادقة',
          action: 'منع تسجيل دخول لحساب إداري مجمد',
          target: `${matched.fullName} (${cleanUser})`,
          result: 'مرفوض أمنياً',
        });
        res.status(403).json({ error: 'تم تعليق صلاحيات هذا الحساب الإداري.' });
        return;
      }

      const passwordOk = await verifyPasswordSecure(matched.pin, rawPassword);
      if (!passwordOk) {
        const lockState = await recordFailedAttemptServer(cleanUser, 'password');
        await adapter.recordAudit?.({
          admin: null,
          category: 'الأمان والمصادقة',
          action: 'فشل محاولة تسجيل دخول إداري (كلمة مرور غير صحيحة)',
          target: `${matched.fullName} (${cleanUser})`,
          result: 'مرفوض أمنياً',
        });
        res.status(lockState.isLocked ? 423 : 401).json({
          error: lockState.isLocked
            ? 'تم حظر تسجيل الدخول مؤقتاً لمدة 15 دقيقة بعد 5 محاولات فاشلة متتالية.'
            : 'البريد الإلكتروني أو كلمة المرور غير صحيحة.',
          locked: lockState.isLocked,
          lockedUntil: lockState.lockedUntil,
          remainingAttempts: lockState.remainingAttempts,
        });
        return;
      }

      const trustedDevice = await verifyTrustedDeviceServer(
        matched.id,
        body.deviceToken,
        body.deviceFingerprint
      );

      const mustChangePassword = Boolean(matched.mustChangePassword);
      const hasTotpConfigured = Boolean(matched.totpEnabled && matched.totpSecret);
      const needsTotpSetup = Boolean(body.enforceInteractiveGates && !hasTotpConfigured);
      const needsTotpVerify = Boolean(body.enforceInteractiveGates && hasTotpConfigured && !trustedDevice);

      if (body.enforceInteractiveGates && (mustChangePassword || needsTotpSetup || needsTotpVerify)) {
        const challengeToken = issuePreAuthChallenge({
          adminId: matched.id,
          email: cleanUser,
          method: 'password_2fa',
        });
        const step = mustChangePassword
          ? 'force_password_change'
          : needsTotpSetup
          ? 'totp_setup'
          : 'totp_verify';
        res.status(200).json({
          ok: true,
          step,
          challengeRequired: true,
          challengeToken,
          nextStep: mustChangePassword
            ? 'force_password_change'
            : needsTotpSetup
            ? 'setup_2fa'
            : 'verify_2fa',
          user: sanitizeAdminUserForClient(matched),
          mustChangePassword,
          requires2FA: hasTotpConfigured,
        });
        return;
      }

      await clearLockoutServer(cleanUser);
      const nowIso = new Date().toISOString();
      if (adapter.store) {
        await store.updateDoc('adminUsers', matched.id, { lastLoginAt: nowIso }).catch(() => {});
      }

      const token = issueAdminSessionToken({
        id: matched.id,
        username: matched.username || matched.email || cleanUser,
        role: matched.role,
        sessionVersion: matched.sessionVersion || 1,
      });

      res.status(200).json({
        ok: true,
        step: 'authenticated',
        token,
        user: sanitizeAdminUserForClient({ ...matched, lastLoginAt: nowIso }),
        mustChangePassword,
        requires2FA: hasTotpConfigured,
        trustedDeviceMatched: Boolean(trustedDevice),
        trustedDeviceName: trustedDevice?.deviceName,
      });
    } catch {
      res.status(500).json({ error: 'تعذر إتمام التحقق الإداري حالياً.' });
    }
  });

  /**
   * 1b. Server-Verified Google Owner Login Exchange (alqaemhajj313@gmail.com ONLY)
   */
  app.post('/api/auth/staff/google-login', async (req, res) => {
    try {
      const headerAuth = String(req.header('Authorization') || '');
      const bearerToken = headerAuth.startsWith('Bearer ') ? headerAuth.slice(7).trim() : '';
      const idToken = String(req.body?.idToken || bearerToken || '').trim();
      const deviceToken = String(req.body?.deviceToken || '').trim();
      const deviceFingerprint = String(req.body?.deviceFingerprint || '').trim();
      if (!idToken) {
        res.status(400).json({ error: 'رمز مصادقة Google مطلوب.' });
        return;
      }

      let fbInfo: { uid: string; email: string; emailVerified: boolean; displayName: string } | null = null;
      if (adapter.verifyGoogleIdToken) {
        fbInfo = await adapter.verifyGoogleIdToken(idToken);
      } else {
        const cfg = getFirebaseAppletConfig();
        const verifyResp = await fetch(
          `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(cfg.apiKey)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ idToken }),
          }
        );
        if (verifyResp.ok) {
          const verifyJson = (await verifyResp.json()) as any;
          const u = verifyJson?.users?.[0];
          if (u?.localId) {
            fbInfo = {
              uid: String(u.localId),
              email: String(u.email || '').trim().toLowerCase(),
              emailVerified: Boolean(u.emailVerified),
              displayName: String(u.displayName || ''),
            };
          }
        }
      }

      if (!fbInfo || !fbInfo.emailVerified || fbInfo.email !== SUPER_ADMIN_GOOGLE_EMAIL) {
        await adapter.recordAudit?.({
          admin: null,
          category: 'الأمان والمصادقة',
          action: 'رفض تسجيل دخول عبر Google لحساب غير مدرج في القائمة البيضاء للمالك الرئيسي',
          target: fbInfo?.email || 'unknown',
          result: 'مرفوض أمنياً',
        });
        res.status(403).json({ error: 'عذراً، هذا الحساب غير مصرح له بالدخول عبر Google.' });
        return;
      }

      const lockCheck = await getLockoutRecord(SUPER_ADMIN_GOOGLE_EMAIL);
      if (lockCheck && lockCheck.lockedUntil > Date.now()) {
        res.status(423).json({
          error: 'تم حظر محاولات الدخول مؤقتاً لمدة 15 دقيقة بسبب تكرار المحاولات الخاطئة.',
          locked: true,
          lockedUntil: lockCheck.lockedUntil,
        });
        return;
      }

      const admins = await adapter.listAdminUsers();
      const existingOwner = admins.find(
        (u) =>
          u.id === 'usr-1' ||
          u.isSuperAdminOwner === true ||
          String(u.email || '').toLowerCase() === SUPER_ADMIN_GOOGLE_EMAIL ||
          String(u.username || '').toLowerCase() === SUPER_ADMIN_GOOGLE_EMAIL
      );

      const nowIso = new Date().toISOString();
      const ownerRecord: AdminUser = existingOwner
        ? {
            ...existingOwner,
            username: SUPER_ADMIN_GOOGLE_EMAIL,
            email: SUPER_ADMIN_GOOGLE_EMAIL,
            role: 'الإدارة العامة',
            isSuperAdminOwner: true,
            status: 'active',
            lastLoginAt: nowIso,
            updatedAt: nowIso,
          }
        : {
            id: 'usr-1',
            username: SUPER_ADMIN_GOOGLE_EMAIL,
            email: SUPER_ADMIN_GOOGLE_EMAIL,
            pin: '',
            fullName: fbInfo.displayName || 'المالك الرئيسي — الإدارة العامة للقافلة',
            role: 'الإدارة العامة',
            isSuperAdminOwner: true,
            status: 'active',
            totpEnabled: false,
            sessionVersion: 1,
            permissions: {
              managePilgrims: true,
              manageAnnouncements: true,
              managePackages: true,
              manageStaff: true,
              manageFinance: true,
              manageReligiousGuide: true,
              manageTravelKit: true,
              manageNotifications: true,
              manageGifts: true,
              manageCultural: true,
            },
            createdAt: nowIso.split('T')[0],
            lastLoginAt: nowIso,
          };

      if (adapter.store) {
        await store.setDoc('adminUsers', ownerRecord.id, ownerRecord, { merge: true }).catch(() => {});
      }

      if (ownerRecord.totpEnabled && ownerRecord.totpSecret) {
        const trusted = await verifyTrustedDeviceServer(ownerRecord.id, deviceToken, deviceFingerprint);
        if (!trusted) {
          const challengeToken = issuePreAuthChallenge({
            adminId: ownerRecord.id,
            email: SUPER_ADMIN_GOOGLE_EMAIL,
            method: 'google_2fa',
          });
          res.json({
            ok: true,
            step: 'totp_verify',
            challengeRequired: true,
            challengeToken,
            nextStep: 'verify_2fa',
            user: sanitizeAdminUserForClient(ownerRecord),
          });
          return;
        }
      }

      await clearLockoutServer(SUPER_ADMIN_GOOGLE_EMAIL);
      const token = issueAdminSessionToken({
        id: ownerRecord.id,
        username: SUPER_ADMIN_GOOGLE_EMAIL,
        role: 'الإدارة العامة',
        sessionVersion: ownerRecord.sessionVersion || 1,
      });

      res.json({
        ok: true,
        step: 'authenticated',
        token,
        user: sanitizeAdminUserForClient(ownerRecord),
      });
    } catch {
      res.status(500).json({ error: 'تعذر التحقق من تسجيل الدخول عبر Google.' });
    }
  });

  /**
   * 1c. Server-Side Forced First-Login Password Change (Hashes PBKDF2-SHA256 on server)
   */
  app.post('/api/auth/staff/password/force-change', async (req, res) => {
    try {
      const challengeToken = String(req.body?.challengeToken || '').trim();
      const newPassword = String(req.body?.newPassword || '');
      const challenge = preAuthChallenges.get(challengeToken);
      if (!challenge || challenge.expiresAt < Date.now()) {
        res.status(401).json({ error: 'انتهت صلاحية جلسة تغيير كلمة المرور. يرجى تسجيل الدخول مجدداً.' });
        return;
      }

      const strength = validateStrongPassword(newPassword);
      if (!strength.isValid) {
        res.status(400).json({ error: strength.errors[0] || 'كلمة المرور الجديدة ضعيفة.' });
        return;
      }

      const liveUser = await findAdminById(challenge.adminId);
      if (!liveUser || liveUser.status === 'suspended') {
        preAuthChallenges.delete(challengeToken);
        res.status(403).json({ error: 'تم إيقاف هذا الحساب الإداري.' });
        return;
      }

      const nowIso = new Date().toISOString();
      const newHash = await hashPasswordSecure(newPassword);
      const nextSessionVersion = (liveUser.sessionVersion || 1) + 1;
      await store.updateDoc('adminUsers', liveUser.id, {
        pin: newHash,
        mustChangePassword: false,
        passwordChangedAt: nowIso,
        sessionVersion: nextSessionVersion,
        updatedAt: nowIso,
      });
      revokeAllSessionsForAdmin(liveUser.id);

      const hasTotp = Boolean(liveUser.totpEnabled && liveUser.totpSecret);
      res.json({
        ok: true,
        step: hasTotp ? 'totp_verify' : 'totp_setup',
        challengeToken,
        nextStep: hasTotp ? 'verify_2fa' : 'setup_2fa',
        user: sanitizeAdminUserForClient({
          ...liveUser,
          mustChangePassword: false,
          passwordChangedAt: nowIso,
          sessionVersion: nextSessionVersion,
        }),
      });
    } catch {
      res.status(500).json({ error: 'تعذر تحديث كلمة المرور.' });
    }
  });

  /**
   * 1d. Server-Side TOTP Setup Initialization (Generates secret on server; never returns stored secret later)
   */
  app.post('/api/auth/staff/totp/setup-init', async (req, res) => {
    try {
      const challengeToken = String(req.body?.challengeToken || '').trim();
      let accountEmail = '';
      if (challengeToken) {
        const challenge = preAuthChallenges.get(challengeToken);
        if (!challenge || challenge.expiresAt < Date.now()) {
          res.status(401).json({ error: 'جلسة تهيئة التحقق بخطوتين غير صالحة أو منتهية.' });
          return;
        }
        const secret = generateTotpSecret(20);
        challenge.pendingTotpSecret = secret;
        preAuthChallenges.set(challengeToken, challenge);
        accountEmail = challenge.email;
        const otpauthUri = buildOtpAuthUri(accountEmail, secret);
        res.json({
          ok: true,
          secret,
          otpAuthUri: otpauthUri,
          otpauthUri,
          issuer: 'قافلة القائم',
          accountLabel: accountEmail,
        });
        return;
      }

      // Authenticated staff initializing TOTP from Security Settings modal
      const authCheck = await adapter.verifyAdmin(req);
      if (!authCheck.authorized || !authCheck.admin) {
        res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
        return;
      }
      const secret = generateTotpSecret(20);
      accountEmail = authCheck.admin.email || authCheck.admin.adminName;
      const issuedChallenge = issuePreAuthChallenge({
        adminId: authCheck.admin.uid,
        email: accountEmail,
        method: 'password_2fa',
      });
      const ch = preAuthChallenges.get(issuedChallenge);
      if (ch) {
        ch.pendingTotpSecret = secret;
        preAuthChallenges.set(issuedChallenge, ch);
      }
      const otpauthUri = buildOtpAuthUri(accountEmail, secret);
      res.json({
        ok: true,
        challengeToken: issuedChallenge,
        secret,
        otpAuthUri: otpauthUri,
        otpauthUri,
        issuer: 'قافلة القائم',
        accountLabel: accountEmail,
      });
    } catch {
      res.status(500).json({ error: 'تعذر تهيئة رمز التحقق بخطوتين.' });
    }
  });

  /**
   * 1e. Server-Side TOTP Setup Confirmation -> Issues Full Signed Session Token
   */
  app.post('/api/auth/staff/totp/setup-confirm', async (req, res) => {
    try {
      const body = (req.body || {}) as Record<string, any>;
      const challengeToken = String(body.challengeToken || '').trim();
      const code = String(body.code || '').trim();
      const shouldTrust = Boolean(body.trustDevice || body.rememberDevice);
      const deviceMeta = body.deviceMeta || {
        deviceFingerprint: body.deviceFingerprint,
        deviceName: body.deviceName,
        browserName: body.browserName,
        osName: body.osName,
        deviceType: body.deviceType,
      };

      let targetAdminId = '';
      let targetEmail = '';
      let secretToVerify = '';

      if (challengeToken) {
        const challenge = preAuthChallenges.get(challengeToken);
        if (!challenge || challenge.expiresAt < Date.now() || !challenge.pendingTotpSecret) {
          res.status(401).json({ error: 'جلسة تفعيل 2FA منتهية. يرجى إعادة تسجيل الدخول.' });
          return;
        }
        targetAdminId = challenge.adminId;
        targetEmail = challenge.email;
        secretToVerify = challenge.pendingTotpSecret;
      } else {
        const authCheck = await adapter.verifyAdmin(req);
        if (!authCheck.authorized || !authCheck.admin) {
          res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
          return;
        }
        targetAdminId = authCheck.admin.uid;
        targetEmail = authCheck.admin.email;
        secretToVerify = String(body.secret || '').trim();
        if (!secretToVerify) {
          res.status(400).json({ error: 'المفتاح السري مطلوب لتفعيل التحقق بخطوتين.' });
          return;
        }
      }

      const valid = await verifyTotpCode(secretToVerify, code);
      if (!valid) {
        const lockState = await recordFailedAttemptServer(targetEmail, 'totp');
        res.status(lockState.isLocked ? 423 : 401).json({
          error: lockState.isLocked
            ? 'تم حظر الدخول مؤقتاً لمدة 15 دقيقة بعد 5 محاولات خاطئة.'
            : 'رمز التحقق غير صحيح أو منتهي الصلاحية.',
          locked: lockState.isLocked,
          lockedUntil: lockState.lockedUntil,
          remainingAttempts: lockState.remainingAttempts,
        });
        return;
      }

      const liveUser = await findAdminById(targetAdminId);
      if (!liveUser || liveUser.status === 'suspended') {
        if (challengeToken) preAuthChallenges.delete(challengeToken);
        res.status(403).json({ error: 'تم إيقاف هذا الحساب الإداري.' });
        return;
      }

      const nowIso = new Date().toISOString();
      await store.updateDoc('adminUsers', liveUser.id, {
        totpEnabled: true,
        totpSecret: secretToVerify,
        totpConfiguredAt: nowIso,
        lastLoginAt: nowIso,
        updatedAt: nowIso,
      });

      if (challengeToken) preAuthChallenges.delete(challengeToken);
      await clearLockoutServer(targetEmail);

      let trustedDeviceResult: { device: TrustedDevice; rawDeviceToken: string } | null = null;
      if (shouldTrust && deviceMeta?.deviceFingerprint) {
        trustedDeviceResult = await registerTrustedDeviceServer(liveUser, deviceMeta);
      }

      const token = issueAdminSessionToken({
        id: liveUser.id,
        username: liveUser.username || liveUser.email || targetEmail,
        role: liveUser.role,
        sessionVersion: liveUser.sessionVersion || 1,
      });

      res.json({
        ok: true,
        step: 'authenticated',
        token,
        user: sanitizeAdminUserForClient({
          ...liveUser,
          totpEnabled: true,
          totpConfiguredAt: nowIso,
          lastLoginAt: nowIso,
        }),
        ...(trustedDeviceResult
          ? {
              trustedDeviceToken: trustedDeviceResult.rawDeviceToken,
              trustedDeviceId: trustedDeviceResult.device.id,
              trustedDevice: {
                id: trustedDeviceResult.device.id,
                deviceName: trustedDeviceResult.device.deviceName,
                rawDeviceToken: trustedDeviceResult.rawDeviceToken,
              },
            }
          : {}),
      });
    } catch {
      res.status(500).json({ error: 'تعذر تفعيل التحقق بخطوتين.' });
    }
  });

  /**
   * 1f. Server-Side TOTP Verification on Subsequent Logins -> Issues Full Signed Session Token
   */
  app.post('/api/auth/staff/totp/verify', async (req, res) => {
    try {
      const body = (req.body || {}) as Record<string, any>;
      const challengeToken = String(body.challengeToken || '').trim();
      const code = String(body.code || '').trim();
      const shouldTrust = Boolean(body.trustDevice || body.rememberDevice);
      const deviceMeta = body.deviceMeta || {
        deviceFingerprint: body.deviceFingerprint,
        deviceName: body.deviceName,
        browserName: body.browserName,
        osName: body.osName,
        deviceType: body.deviceType,
      };
      const challenge = preAuthChallenges.get(challengeToken);
      if (!challenge || challenge.expiresAt < Date.now()) {
        res.status(401).json({ error: 'انتهت صلاحية جلسة التحقق بخطوتين. يرجى تسجيل الدخول مجدداً.' });
        return;
      }

      const existingLock = await getLockoutRecord(challenge.email);
      if (existingLock && existingLock.lockedUntil > Date.now()) {
        res.status(423).json({
          error: 'تم حظر الدخول مؤقتاً لمدة 15 دقيقة بسبب تكرار المحاولات الخاطئة.',
          locked: true,
          lockedUntil: existingLock.lockedUntil,
        });
        return;
      }

      const liveUser = await findAdminById(challenge.adminId);
      if (!liveUser || liveUser.status === 'suspended' || !liveUser.totpSecret) {
        preAuthChallenges.delete(challengeToken);
        res.status(403).json({ error: 'تعذر التحقق من حالة الحساب أو التفعيل.' });
        return;
      }

      const valid = await verifyTotpCode(liveUser.totpSecret, code);
      if (!valid) {
        const lockState = await recordFailedAttemptServer(challenge.email, 'totp');
        res.status(lockState.isLocked ? 423 : 401).json({
          error: lockState.isLocked
            ? 'تم حظر الدخول مؤقتاً لمدة 15 دقيقة بعد 5 محاولات خاطئة.'
            : 'رمز التحقق بخطوتين غير صحيح.',
          locked: lockState.isLocked,
          lockedUntil: lockState.lockedUntil,
          remainingAttempts: lockState.remainingAttempts,
        });
        return;
      }

      preAuthChallenges.delete(challengeToken);
      await clearLockoutServer(challenge.email);
      const nowIso = new Date().toISOString();
      await store.updateDoc('adminUsers', liveUser.id, { lastLoginAt: nowIso }).catch(() => {});

      let trustedDeviceResult: { device: TrustedDevice; rawDeviceToken: string } | null = null;
      if (shouldTrust && deviceMeta?.deviceFingerprint) {
        trustedDeviceResult = await registerTrustedDeviceServer(liveUser, deviceMeta);
      }

      const token = issueAdminSessionToken({
        id: liveUser.id,
        username: liveUser.username || liveUser.email || challenge.email,
        role: liveUser.role,
        sessionVersion: liveUser.sessionVersion || 1,
      });

      res.json({
        ok: true,
        step: 'authenticated',
        token,
        user: sanitizeAdminUserForClient({ ...liveUser, lastLoginAt: nowIso }),
        ...(trustedDeviceResult
          ? {
              trustedDeviceToken: trustedDeviceResult.rawDeviceToken,
              trustedDeviceId: trustedDeviceResult.device.id,
              trustedDevice: {
                id: trustedDeviceResult.device.id,
                deviceName: trustedDeviceResult.device.deviceName,
                rawDeviceToken: trustedDeviceResult.rawDeviceToken,
              },
            }
          : {}),
      });
    } catch {
      res.status(500).json({ error: 'تعذر التحقق من رمز 2FA.' });
    }
  });

  /**
   * 2. Verify Current Admin Session Status (Checks revocation + suspension + sessionVersion)
   */
  app.get('/api/auth/staff/session', async (req, res) => {
    const authCheck = await adapter.verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin) {
      res.status(authCheck.status).json({ authenticated: false, error: authCheck.error });
      return;
    }

    const sanitizedUser = authCheck.admin.adminUser
      ? sanitizeAdminUserForClient(authCheck.admin.adminUser)
      : {
          id: authCheck.admin.uid,
          username: authCheck.admin.email,
          fullName: authCheck.admin.adminName,
          role: authCheck.admin.adminRole,
          pin: '' as const,
          hasTotpConfigured: false,
        };

    res.json({
      authenticated: true,
      user: sanitizedUser,
    });
  });

  /**
   * 3. Immediate Server-Side Session Logout & Token Revocation
   */
  app.post('/api/auth/staff/logout', async (req, res) => {
    const authHeader = String(req.headers.authorization || '');
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    const token = match?.[1]?.trim() || '';

    const authCheck = await adapter.verifyAdmin(req);
    const revoked = token ? revokeAdminSessionToken(token) : false;

    if (authCheck.authorized && authCheck.admin) {
      await adapter.recordAudit?.({
        admin: authCheck.admin,
        category: 'تسجيل دخول / خروج',
        action: 'تسجيل خروج إداري وإلغاء رمز الجلسة على الخادم',
        target: authCheck.admin.email || authCheck.admin.uid,
        result: 'نجاح',
      });
    }

    res.json({ ok: true, revoked });
  });

  /**
   * 4. Sanitized Staff Directory & CRUD (General Admin Only — NEVER exposes pin hashes or totpSecret)
   */
  app.get('/api/auth/staff/users', async (req, res) => {
    const authCheck = await adapter.verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin) {
      res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }

    const cap = evaluateServerAuthorization({
      admin: authCheck.admin,
      moduleId: 'staff_system',
      capability: 'manage_users',
    });
    if (!cap.allowed) {
      await adapter.recordAudit?.({
        admin: authCheck.admin,
        category: 'الأمان والمصادقة',
        action: 'رفض محاولة استعراض قائمة حسابات الموظفين لعدم توفر صلاحية الإدارة العامة',
        target: '/api/auth/staff/users',
        result: 'مرفوض أمنياً',
      });
      res.status(403).json({ error: cap.error });
      return;
    }

    const users = await adapter.listAdminUsers();
    res.json({
      users: users.map((u) => sanitizeAdminUserForClient(u)),
    });
  });

  app.post('/api/auth/staff/users', async (req, res) => {
    const authCheck = await adapter.verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin) {
      res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }
    const cap = evaluateServerAuthorization({
      admin: authCheck.admin,
      moduleId: 'staff_system',
      capability: 'manage_users',
    });
    if (!cap.allowed) {
      res.status(403).json({ error: cap.error });
      return;
    }

    try {
      const body = (req.body || {}) as Partial<AdminUser> & { plainPassword?: string };
      const cleanUsername = String(body.username || body.email || '').trim().toLowerCase();
      const cleanName = String(body.fullName || '').trim();
      if (!cleanUsername || !cleanName) {
        res.status(400).json({ error: 'اسم المستخدم/البريد والاسم الكامل حقول مطلوبة.' });
        return;
      }

      const existingUsers = await adapter.listAdminUsers();
      const duplicate = existingUsers.find(
        (u) => String(u.username || '').trim().toLowerCase() === cleanUsername
      );
      if (duplicate) {
        res.status(409).json({ error: 'يوجد حساب مشرف مسجل مسبقاً بنفس البريد الإلكتروني.' });
        return;
      }

      const rawPinOrPass = String(body.plainPassword || body.pin || '').trim();
      const finalHash = rawPinOrPass
        ? rawPinOrPass.startsWith('pbkdf2$') || rawPinOrPass.startsWith('sha256$')
          ? rawPinOrPass
          : await hashPasswordSecure(rawPinOrPass)
        : '';

      const nowIso = new Date().toISOString();
      const newId = String(body.id || `usr-${Date.now()}`).trim();
      const newUser: AdminUser = stripUndefinedDeep({
        ...body,
        id: newId,
        username: cleanUsername,
        email: cleanUsername,
        fullName: cleanName,
        pin: finalHash,
        role: body.role || 'الإشراف المكتبي',
        status: body.status || 'active',
        sessionVersion: 1,
        createdAt: body.createdAt || nowIso.split('T')[0],
        updatedAt: nowIso,
      }) as AdminUser;

      await store.setDoc('adminUsers', newId, newUser);
      await adapter.recordAudit?.({
        admin: authCheck.admin,
        category: 'المشرفين والإعدادات',
        action: 'إنشاء حساب موظف/مشرف جديد عبر الخادم',
        target: `${newUser.fullName} (${newUser.username})`,
        details: `الدور: ${newUser.role}`,
        result: 'نجاح',
      });

      res.status(201).json({ ok: true, user: sanitizeAdminUserForClient(newUser) });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر إنشاء حساب المشرف.' });
    }
  });

  app.patch('/api/auth/staff/users/:id', async (req, res) => {
    const authCheck = await adapter.verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin) {
      res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }
    const cap = evaluateServerAuthorization({
      admin: authCheck.admin,
      moduleId: 'staff_system',
      capability: 'manage_users',
    });
    if (!cap.allowed) {
      res.status(403).json({ error: cap.error });
      return;
    }

    try {
      const targetId = String(req.params.id || '').trim();
      const existingUsers = await adapter.listAdminUsers();
      const target = existingUsers.find((u) => u.id === targetId);
      if (!target) {
        res.status(404).json({ error: 'حساب المشرف غير موجود.' });
        return;
      }

      const patch = (req.body || {}) as Partial<AdminUser> & {
        plainPassword?: string;
        resetTotp?: boolean;
      };

      // Prevent suspending or demoting the Owner or the last active General Admin
      const activeGenerals = existingUsers.filter(
        (u) => u.status !== 'suspended' && (u.role === 'الإدارة العامة' || u.isSuperAdminOwner)
      );
      const isTargetLastGeneral =
        (target.role === 'الإدارة العامة' || target.isSuperAdminOwner) &&
        activeGenerals.length <= 1;
      if (
        (target.id === 'usr-1' || target.isSuperAdminOwner || isTargetLastGeneral) &&
        (patch.status === 'suspended' || (patch.role && patch.role !== 'الإدارة العامة'))
      ) {
        res.status(403).json({
          error: 'يمنع النظام تجميد أو تخفيض صلاحية المالك الرئيسي أو آخر حساب إدارة عامة نشط.',
        });
        return;
      }

      const nowIso = new Date().toISOString();
      const nextPatch: Record<string, any> = {
        ...patch,
        id: targetId,
        updatedAt: nowIso,
      };
      delete nextPatch.plainPassword;
      delete nextPatch.resetTotp;

      // Preserve existing pin if client sent empty redacted pin ''
      if (patch.plainPassword && patch.plainPassword.trim()) {
        nextPatch.pin = await hashPasswordSecure(patch.plainPassword.trim());
        nextPatch.sessionVersion = (target.sessionVersion || 1) + 1;
        revokeAllSessionsForAdmin(targetId);
      } else if (patch.pin === '' || patch.pin === undefined) {
        delete nextPatch.pin;
      } else if (typeof patch.pin === 'string' && !patch.pin.startsWith('pbkdf2$') && !patch.pin.startsWith('sha256$')) {
        nextPatch.pin = await hashPasswordSecure(patch.pin);
        nextPatch.sessionVersion = (target.sessionVersion || 1) + 1;
        revokeAllSessionsForAdmin(targetId);
      }

      if (patch.resetTotp) {
        nextPatch.totpEnabled = false;
        nextPatch.totpSecret = '';
        nextPatch.sessionVersion = Math.max(Number(nextPatch.sessionVersion || 0), (target.sessionVersion || 1) + 1);
        revokeAllSessionsForAdmin(targetId);
      }

      if (patch.status === 'suspended') {
        nextPatch.sessionVersion = Math.max(Number(nextPatch.sessionVersion || 0), (target.sessionVersion || 1) + 1);
        revokeAllSessionsForAdmin(targetId);
      }

      // Never allow client to arbitrarily read or inject totpSecret directly via staff CRUD
      if (!patch.resetTotp) {
        delete nextPatch.totpSecret;
      }

      await store.updateDoc('adminUsers', targetId, stripUndefinedDeep(nextPatch));
      const merged: AdminUser = { ...target, ...nextPatch };

      await adapter.recordAudit?.({
        admin: authCheck.admin,
        category: 'المشرفين والإعدادات',
        action: 'تحديث بيانات أو صلاحيات مشرف عبر الخادم',
        target: `${merged.fullName} (${merged.username})`,
        details: `الدور: ${merged.role} | الحالة: ${merged.status || 'active'}`,
        result: 'نجاح',
      });

      res.json({ ok: true, user: sanitizeAdminUserForClient(merged) });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر تحديث بيانات المشرف.' });
    }
  });

  app.delete('/api/auth/staff/users/:id', async (req, res) => {
    const authCheck = await adapter.verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin) {
      res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }
    const cap = evaluateServerAuthorization({
      admin: authCheck.admin,
      moduleId: 'staff_system',
      capability: 'manage_users',
    });
    if (!cap.allowed) {
      res.status(403).json({ error: cap.error });
      return;
    }

    try {
      const targetId = String(req.params.id || '').trim();
      const existingUsers = await adapter.listAdminUsers();
      const target = existingUsers.find((u) => u.id === targetId);
      if (!target) {
        res.status(404).json({ error: 'حساب المشرف غير موجود.' });
        return;
      }
      const activeGenerals = existingUsers.filter(
        (u) => u.status !== 'suspended' && (u.role === 'الإدارة العامة' || u.isSuperAdminOwner)
      );
      if (
        targetId === 'usr-1' ||
        target.isSuperAdminOwner ||
        (target.role === 'الإدارة العامة' && activeGenerals.length <= 1)
      ) {
        res.status(403).json({ error: 'يمنع النظام حذف المالك الرئيسي أو آخر حساب إدارة عامة.' });
        return;
      }

      await store.deleteDoc('adminUsers', targetId);
      revokeAllSessionsForAdmin(targetId);

      await adapter.recordAudit?.({
        admin: authCheck.admin,
        category: 'المشرفين والإعدادات',
        action: 'حذف حساب مشرف وإنهاء جلساته عبر الخادم',
        target: `${target.fullName} (${target.username})`,
        result: 'نجاح',
      });

      res.json({ ok: true, deletedId: targetId });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر حذف حساب المشرف.' });
    }
  });

  /**
   * 5. Force-Revoke All Active Sessions for a Target Staff User (General Admin Only)
   */
  app.post('/api/auth/staff/revoke-user', async (req, res) => {
    const authCheck = await adapter.verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin) {
      res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }

    const cap = evaluateServerAuthorization({
      admin: authCheck.admin,
      moduleId: 'staff_system',
      capability: 'manage_users',
    });
    if (!cap.allowed) {
      res.status(403).json({ error: cap.error });
      return;
    }

    const targetAdminId = String(req.body?.adminId || '').trim();
    if (!targetAdminId) {
      res.status(400).json({ error: 'معرف الحساب المستهدف مطلوب.' });
      return;
    }

    revokeAllSessionsForAdmin(targetAdminId);
    const target = await findAdminById(targetAdminId);
    if (target && adapter.store) {
      await store
        .updateDoc('adminUsers', targetAdminId, {
          sessionVersion: (target.sessionVersion || 1) + 1,
          updatedAt: new Date().toISOString(),
        })
        .catch(() => {});
    }

    await adapter.recordAudit?.({
      admin: authCheck.admin,
      category: 'الأمان والمصادقة',
      action: 'إنهاء فوري لجميع جلسات موظف نشطة على الخادم',
      target: targetAdminId,
      result: 'نجاح',
    });

    res.json({ ok: true, revokedAdminId: targetAdminId });
  });

  /**
   * 6. Lockout Status & General Admin Lockout Management
   */
  app.get('/api/auth/staff/lockout-status', async (req, res) => {
    const identifier = String(req.query.identifier || '').trim().toLowerCase();
    const emptyStatus = {
      isLocked: false,
      failedAttempts: 0,
      remainingAttempts: MAX_FAILED_LOGIN_ATTEMPTS,
      lockedUntil: 0,
      remainingMs: 0,
      remainingSeconds: 0,
    };
    if (!identifier) {
      res.json({ ok: true, ...emptyStatus, status: emptyStatus });
      return;
    }
    const rec = await getLockoutRecord(identifier);
    const now = Date.now();
    if (!rec) {
      res.json({ ok: true, ...emptyStatus, status: emptyStatus });
      return;
    }
    const isLocked = rec.lockedUntil > now;
    const remainingMs = isLocked ? rec.lockedUntil - now : 0;
    const status = {
      isLocked,
      failedAttempts: rec.failedAttempts || 0,
      remainingAttempts: isLocked ? 0 : Math.max(0, MAX_FAILED_LOGIN_ATTEMPTS - (rec.failedAttempts || 0)),
      lockedUntil: isLocked ? rec.lockedUntil : 0,
      remainingMs,
      remainingSeconds: Math.ceil(remainingMs / 1000),
    };
    res.json({ ok: true, ...status, status });
  });

  app.get('/api/auth/staff/lockouts', async (req, res) => {
    const authCheck = await adapter.verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin) {
      res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }
    const cap = evaluateServerAuthorization({
      admin: authCheck.admin,
      moduleId: 'staff_system',
      capability: 'manage_users',
    });
    if (!cap.allowed) {
      res.status(403).json({ error: cap.error });
      return;
    }
    const now = Date.now();
    const remote = adapter.store ? await store.listCollection<AuthLockoutRecord>('auth_lockouts').catch(() => []) : [];
    const combined = new Map<string, AuthLockoutRecord>();
    for (const r of [...Array.from(memoryLockouts.values()), ...remote]) {
      if ((r.lockedUntil || 0) > now) combined.set(r.id, r);
    }
    res.json({ ok: true, lockouts: Array.from(combined.values()) });
  });

  app.delete('/api/auth/staff/lockouts/:identifier', async (req, res) => {
    const authCheck = await adapter.verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin) {
      res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }
    const cap = evaluateServerAuthorization({
      admin: authCheck.admin,
      moduleId: 'staff_system',
      capability: 'manage_users',
    });
    if (!cap.allowed) {
      res.status(403).json({ error: cap.error });
      return;
    }
    const identifier = decodeURIComponent(String(req.params.identifier || '')).trim().toLowerCase();
    await clearLockoutServer(identifier);
    res.json({ ok: true, unlocked: identifier });
  });

  /**
   * 7. Trusted Devices Management (Own Devices for Staff; All Devices for General Admin)
   */
  app.get('/api/auth/staff/trusted-devices', async (req, res) => {
    const authCheck = await adapter.verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin) {
      res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }
    const isGeneral = authCheck.admin.adminRole === 'الإدارة العامة';
    const all = await store.listCollection<TrustedDevice>('trusted_devices').catch(() => []);
    const active = all.filter((d) => d && !d.revoked);
    const scoped = isGeneral ? active : active.filter((d) => d.userId === authCheck.admin!.uid);
    // Never expose raw deviceTokenHash over network
    const sanitized = scoped.map(({ deviceTokenHash: _h, ...safe }) => safe);
    res.json({ ok: true, devices: sanitized });
  });

  app.post('/api/auth/staff/trusted-devices/register', async (req, res) => {
    const authCheck = await adapter.verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin) {
      res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }
    const fingerprint = String(req.body?.deviceFingerprint || '').trim();
    if (!fingerprint) {
      res.status(400).json({ error: 'بصمة الجهاز مطلوبة.' });
      return;
    }
    const user: AdminUser = authCheck.admin.adminUser || {
      id: authCheck.admin.uid,
      username: authCheck.admin.email,
      email: authCheck.admin.email,
      pin: '',
      fullName: authCheck.admin.adminName,
      role: authCheck.admin.adminRole as any,
      permissions: {
        managePilgrims: false,
        manageAnnouncements: false,
        managePackages: false,
        manageStaff: false,
        manageFinance: false,
        manageReligiousGuide: false,
        manageTravelKit: false,
      },
      createdAt: '',
    };
    const { device, rawDeviceToken } = await registerTrustedDeviceServer(user, {
      deviceFingerprint: fingerprint,
      deviceName: req.body?.deviceName,
      browserName: req.body?.browserName,
      osName: req.body?.osName,
      deviceType: req.body?.deviceType,
    });
    const { deviceTokenHash: _h, ...safeDevice } = device;
    res.status(201).json({ ok: true, device: safeDevice, rawToken: rawDeviceToken, rawDeviceToken });
  });

  app.delete('/api/auth/staff/trusted-devices/:deviceId', async (req, res) => {
    const authCheck = await adapter.verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin) {
      res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }
    const deviceId = String(req.params.deviceId || '').trim();
    const existing = await store.getDoc<TrustedDevice>('trusted_devices', deviceId);
    if (!existing) {
      res.status(404).json({ error: 'الجهاز غير موجود.' });
      return;
    }
    const isGeneral = authCheck.admin.adminRole === 'الإدارة العامة';
    if (!isGeneral && existing.userId !== authCheck.admin.uid) {
      res.status(403).json({ error: 'غير مصرح بإلغاء توثيق جهاز لا يخص حسابك.' });
      return;
    }
    await store.deleteDoc('trusted_devices', deviceId);
    res.json({ ok: true, revokedDeviceId: deviceId });
  });

  app.post('/api/auth/staff/trusted-devices/revoke-all/:userId', async (req, res) => {
    const authCheck = await adapter.verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin) {
      res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }
    const targetUserId = String(req.params.userId || '').trim();
    const isGeneral = authCheck.admin.adminRole === 'الإدارة العامة';
    if (!isGeneral && targetUserId !== authCheck.admin.uid) {
      res.status(403).json({ error: 'غير مصرح بإلغاء أجهزة موظف آخر.' });
      return;
    }

    const all = await store.listCollection<TrustedDevice>('trusted_devices').catch(() => []);
    const targets = all.filter((d) => d && d.userId === targetUserId);
    for (const dev of targets) {
      await store.deleteDoc('trusted_devices', dev.id).catch(() => {});
    }
    revokeAllSessionsForAdmin(targetUserId);
    const liveUser = await findAdminById(targetUserId);
    if (liveUser) {
      await store
        .updateDoc('adminUsers', targetUserId, {
          sessionVersion: (liveUser.sessionVersion || 1) + 1,
          updatedAt: new Date().toISOString(),
        })
        .catch(() => {});
    }

    res.json({ ok: true, revokedCount: targets.length });
  });

  app.patch('/api/auth/staff/me/alert-dismiss', async (req, res) => {
    const authCheck = await adapter.verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin) {
      res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }
    const existing = await findAdminById(authCheck.admin.uid);
    if (existing?.lastNewDeviceAlert) {
      await store
        .updateDoc('adminUsers', existing.id, {
          lastNewDeviceAlert: { ...existing.lastNewDeviceAlert, dismissed: true },
        })
        .catch(() => {});
    }
    res.json({ ok: true });
  });

  app.patch('/api/auth/staff/trusted-devices/touch', async (req, res) => {
    const authCheck = await adapter.verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin) {
      res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }
    const deviceId = String(req.body?.deviceId || '').trim();
    if (!deviceId) {
      res.status(400).json({ error: 'معرّف الجهاز مطلوب.' });
      return;
    }
    const existing = await store.getDoc<TrustedDevice>('trusted_devices', deviceId).catch(() => null);
    if (!existing || existing.revoked || existing.userId !== authCheck.admin.uid) {
      res.status(404).json({ error: 'الجهاز الموثوق غير متاح.' });
      return;
    }
    const nowIso = new Date().toISOString();
    await store.updateDoc('trusted_devices', deviceId, { lastUsedAt: nowIso }).catch(() => {});
    res.json({ ok: true, lastUsedAt: nowIso });
  });

  /**
   * 8. Hardened WebAuthn Biometric Enrollment & Single-Use Challenge/Assertion Verification
   */
  const biometricChallenges = new Map<
    string,
    {
      challengeId: string;
      challengeB64: string;
      userId: string;
      deviceId: string;
      credentialId: string;
      expiresAt: number;
    }
  >();

  const pruneBiometricChallenges = () => {
    const now = Date.now();
    for (const [k, v] of biometricChallenges.entries()) {
      if (v.expiresAt < now) biometricChallenges.delete(k);
    }
  };

  app.post('/api/auth/staff/biometric/register', async (req, res) => {
    const authCheck = await adapter.verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin) {
      res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }

    const body = (req.body || {}) as Record<string, any>;
    if ('privateKey' in body || 'biometricPrivateKey' in body || 'secretKey' in body) {
      res.status(400).json({ error: 'ممنوع إرسال أو تخزين أي مفاتيح خاصة على الخادم.' });
      return;
    }

    const deviceId = String(body.deviceId || '').trim();
    const credentialId = String(body.credentialId || '').trim();
    const publicKeySpki = typeof body.publicKeySpki === 'string' ? body.publicKeySpki.trim().slice(0, 1024) : '';
    const biometricLabel = String(body.biometricLabel || 'البصمة الحيوية للجهاز').trim().slice(0, 120);

    if (!deviceId || !credentialId || credentialId.length > 512) {
      res.status(400).json({ error: 'بيانات ربط البصمة الحيوية غير مكتملة.' });
      return;
    }

    const existing = await store.getDoc<TrustedDevice>('trusted_devices', deviceId).catch(() => null);
    if (!existing || existing.revoked) {
      res.status(404).json({ error: 'الجهاز الموثوق غير موجود أو تم إلغاء توثيقه.' });
      return;
    }

    const isGeneral = authCheck.admin.adminRole === 'الإدارة العامة';
    if (!isGeneral && existing.userId !== authCheck.admin.uid) {
      res.status(403).json({ error: 'غير مصرح بربط بصمة لجهاز لا يخص حسابك.' });
      return;
    }

    const nowIso = new Date().toISOString();
    const updatedFields: Partial<TrustedDevice> = {
      biometricEnabled: true,
      biometricCredentialId: credentialId,
      ...(publicKeySpki ? { biometricPublicKeySpki: publicKeySpki } : {}),
      biometricEnabledAt: nowIso,
      biometricLabel,
      lastUsedAt: nowIso,
    };

    await store.updateDoc('trusted_devices', deviceId, updatedFields);

    const mergedDevice = { ...existing, ...updatedFields };
    const { deviceTokenHash: _h, ...safeDevice } = mergedDevice;

    await adapter.recordAudit?.({
      admin: authCheck.admin,
      category: 'الأمان والمصادقة',
      action: `تفعيل الدخول السريع بالبصمة الحيوية (${biometricLabel}) على الجهاز الموثوق`,
      target: `المستخدم: ${existing.userName} — الجهاز: ${existing.deviceName}`,
      details: 'تم ربط مفتاح WebAuthn العام بالجهاز الموثوق عبر الخادم بنجاح.',
      result: 'نجاح',
    });

    res.json({ ok: true, device: safeDevice });
  });

  app.post('/api/auth/staff/biometric/disable', async (req, res) => {
    const authCheck = await adapter.verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin) {
      res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }

    const deviceId = String(req.body?.deviceId || '').trim();
    if (!deviceId) {
      res.status(400).json({ error: 'معرّف الجهاز مطلوب.' });
      return;
    }

    const existing = await store.getDoc<TrustedDevice>('trusted_devices', deviceId).catch(() => null);
    if (!existing) {
      res.status(404).json({ error: 'الجهاز غير موجود.' });
      return;
    }

    const isGeneral = authCheck.admin.adminRole === 'الإدارة العامة';
    if (!isGeneral && existing.userId !== authCheck.admin.uid) {
      res.status(403).json({ error: 'غير مصرح بتعطيل البصمة على جهاز لا يخص حسابك.' });
      return;
    }

    const clearPatch: Partial<TrustedDevice> = {
      biometricEnabled: false,
      biometricCredentialId: '',
      biometricPublicKeySpki: '',
    };
    await store.updateDoc('trusted_devices', deviceId, clearPatch);

    const { deviceTokenHash: _h, ...safeDevice } = { ...existing, ...clearPatch };

    await adapter.recordAudit?.({
      admin: authCheck.admin,
      category: 'الأمان والمصادقة',
      action: `إيقاف الدخول بالبصمة الحيوية على الجهاز (${existing.deviceName})`,
      target: `المستخدم: ${existing.userName} (${existing.userEmail})`,
      result: 'نجاح',
    });

    res.json({ ok: true, device: safeDevice });
  });

  app.post('/api/auth/staff/biometric/challenge', async (req, res) => {
    pruneBiometricChallenges();
    const userId = String(req.body?.userId || '').trim();
    const deviceId = String(req.body?.deviceId || '').trim();
    const credentialId = String(req.body?.credentialId || '').trim();
    const deviceToken = String(req.body?.deviceToken || '').trim();
    const deviceFingerprint = String(req.body?.deviceFingerprint || '').trim();

    if (!userId || !deviceId || !credentialId || !deviceToken || !deviceFingerprint) {
      res.status(400).json({ error: 'بيانات طلب تحدي البصمة غير مكتملة.' });
      return;
    }

    const liveUser = await findAdminById(userId);
    if (!liveUser) {
      res.status(404).json({ error: 'لم يعد هذا الحساب موجوداً في النظام.' });
      return;
    }

    const cleanIdentifier = String(liveUser.email || liveUser.username || liveUser.id).trim().toLowerCase();
    const lock = await getLockoutRecord(cleanIdentifier);
    if (lock && lock.lockedUntil > Date.now()) {
      res.status(423).json({
        error: 'تم حظر تسجيل الدخول مؤقتاً لمدة 15 دقيقة بسبب تكرار المحاولات الخاطئة.',
        locked: true,
        lockedUntil: lock.lockedUntil,
      });
      return;
    }

    if (liveUser.status === 'suspended') {
      res.status(403).json({ error: 'عذراً، تم إيقاف وتجميد هذا الحساب من قِبل الإدارة العامة.' });
      return;
    }
    if (liveUser.mustChangePassword) {
      res.status(403).json({ error: 'يتطلب هذا الحساب تغيير كلمة المرور أولاً عبر نموذج البريد وكلمة المرور.' });
      return;
    }

    const dev = await store.getDoc<TrustedDevice>('trusted_devices', deviceId).catch(() => null);
    const tokenHash = sha256HexServer(deviceToken);
    if (
      !dev ||
      dev.revoked ||
      dev.userId !== liveUser.id ||
      !dev.biometricEnabled ||
      !safeTimingEqual(String(dev.biometricCredentialId || ''), credentialId) ||
      !safeTimingEqual(String(dev.deviceTokenHash || ''), tokenHash) ||
      !safeTimingEqual(String(dev.deviceFingerprint || ''), deviceFingerprint)
    ) {
      res.status(403).json({
        error: 'تم إلغاء توثيق هذا الجهاز أو تعطيل البصمة عليه. يرجى تسجيل الدخول بالطريقة الاعتيادية وإعادة التوثيق.',
      });
      return;
    }

    const challengeId = `bio_ch_${crypto.randomBytes(18).toString('base64url')}`;
    const challengeB64 = crypto.randomBytes(32).toString('base64url');
    biometricChallenges.set(challengeId, {
      challengeId,
      challengeB64,
      userId: liveUser.id,
      deviceId: dev.id,
      credentialId,
      expiresAt: Date.now() + 60_000,
    });

    res.json({ ok: true, challengeId, challengeB64, ttlSeconds: 60 });
  });

  app.post('/api/auth/staff/biometric/verify', async (req, res) => {
    pruneBiometricChallenges();
    const challengeId = String(req.body?.challengeId || '').trim();
    const credentialId = String(req.body?.credentialId || '').trim();
    const clientDataJSONB64 = String(req.body?.clientDataJSON || '').trim();
    const authenticatorDataB64 = String(req.body?.authenticatorData || '').trim();
    const signatureB64 = typeof req.body?.signature === 'string' ? req.body.signature.trim() : '';
    const deviceToken = String(req.body?.deviceToken || '').trim();
    const deviceFingerprint = String(req.body?.deviceFingerprint || '').trim();

    if (!challengeId || !credentialId || !clientDataJSONB64 || !authenticatorDataB64 || !deviceToken || !deviceFingerprint) {
      res.status(400).json({ error: 'حقول التحقق من البصمة غير مكتملة.' });
      return;
    }

    const entry = biometricChallenges.get(challengeId);
    // Atomic single-use delete BEFORE any validation so challenge replay is strictly impossible
    biometricChallenges.delete(challengeId);

    if (!entry) {
      res.status(401).json({ error: 'انتهى تحدي المصادقة بالبصمة أو تم استخدامه مسبقاً.' });
      return;
    }
    if (entry.expiresAt < Date.now()) {
      res.status(401).json({ error: 'انتهت صلاحية تحدي البصمة الحيوية. يرجى المحاولة مجدداً.' });
      return;
    }
    if (!safeTimingEqual(entry.credentialId, credentialId)) {
      res.status(403).json({ error: 'مفتاح البصمة لا يطابق الجهاز الموثوق المسجل.' });
      return;
    }

    const liveUser = await findAdminById(entry.userId);
    if (!liveUser || liveUser.status === 'suspended' || liveUser.mustChangePassword) {
      res.status(403).json({ error: 'الحساب غير نشط أو يتطلب تغيير كلمة المرور أولاً.' });
      return;
    }

    const dev = await store.getDoc<TrustedDevice>('trusted_devices', entry.deviceId).catch(() => null);
    const tokenHash = sha256HexServer(deviceToken);
    if (
      !dev ||
      dev.revoked ||
      dev.userId !== liveUser.id ||
      !dev.biometricEnabled ||
      !safeTimingEqual(String(dev.biometricCredentialId || ''), credentialId) ||
      !safeTimingEqual(String(dev.deviceTokenHash || ''), tokenHash) ||
      !safeTimingEqual(String(dev.deviceFingerprint || ''), deviceFingerprint)
    ) {
      res.status(403).json({ error: 'تم إلغاء توثيق هذا الجهاز أو تعطيل البصمة عليه.' });
      return;
    }

    // Verify clientDataJSON
    let clientDataBuf: Buffer;
    let clientData: { type?: string; challenge?: string; origin?: string };
    try {
      clientDataBuf = Buffer.from(clientDataJSONB64, 'base64url');
      clientData = JSON.parse(clientDataBuf.toString('utf-8')) as {
        type?: string;
        challenge?: string;
        origin?: string;
      };
    } catch {
      res.status(400).json({ error: 'بيانات clientDataJSON غير صالحة.' });
      return;
    }

    if (clientData.type !== 'webauthn.get' || clientData.challenge !== entry.challengeB64) {
      res.status(401).json({ error: 'فشل التحقق التشفيري من تحدي المصادقة الحيوية.' });
      return;
    }

    // Strict WebAuthn origin check
    const originStr = String(clientData.origin || '').trim();
    const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').trim();
    let parsedOrigin: URL | null = null;
    try {
      parsedOrigin = originStr ? new URL(originStr) : null;
    } catch {
      parsedOrigin = null;
    }
    if (!parsedOrigin || !isAllowedCorsOrigin(originStr, reqHost)) {
      await adapter.recordAudit?.({
        admin: null,
        category: 'الأمان والمصادقة',
        action: 'رفض مصادقة بصمة WebAuthn لعدم تطابق النطاق المعتمد (origin)',
        target: originStr || 'missing-origin',
        result: 'مرفوض أمنياً',
      });
      res.status(401).json({ error: 'مصدر طلب البصمة الحيوية (Origin) غير موثوق أو غير متطابق.' });
      return;
    }

    // Verify authenticatorData length, rpIdHash & flags: UP (0x01) + UV (0x04)
    const authDataBuf = Buffer.from(authenticatorDataB64, 'base64url');
    if (authDataBuf.length < 37) {
      res.status(400).json({ error: 'طول authenticatorData غير صالح.' });
      return;
    }

    const originHost = parsedOrigin.hostname.toLowerCase();
    const rpIdCandidates = new Set<string>();
    if (originHost) rpIdCandidates.add(originHost);
    if (reqHost) {
      const cleanReqHost = reqHost.split(',')[0].trim().split(':')[0].toLowerCase();
      if (cleanReqHost) rpIdCandidates.add(cleanReqHost);
    }
    for (const rpEnv of (process.env.ALLOWED_WEBAUTHN_RP_IDS || '').split(',')) {
      const cleanRp = rpEnv.trim().toLowerCase();
      if (cleanRp) rpIdCandidates.add(cleanRp);
    }
    const hostParts = originHost.split('.');
    if (hostParts.length >= 2) {
      const registrable = hostParts.slice(-2).join('.');
      if (registrable !== 'run.app' && registrable !== 'pages.dev' && registrable !== 'web.app') {
        rpIdCandidates.add(registrable);
      }
    }

    const receivedRpIdHash = authDataBuf.subarray(0, 32);
    const rpIdMatched = Array.from(rpIdCandidates).some((rpId) => {
      const expectedHash = crypto.createHash('sha256').update(rpId, 'utf-8').digest();
      return crypto.timingSafeEqual(receivedRpIdHash, expectedHash);
    });
    if (!rpIdMatched) {
      await adapter.recordAudit?.({
        admin: null,
        category: 'الأمان والمصادقة',
        action: 'رفض مصادقة بصمة WebAuthn لعدم تطابق بصمة النطاق (rpIdHash)',
        target: originHost,
        result: 'مرفوض أمنياً',
      });
      res.status(401).json({ error: 'بصمة النطاق (RP ID) في بيانات البصمة لا تطابق نطاق النظام الموثوق.' });
      return;
    }

    const flags = authDataBuf[32];
    const userPresent = (flags & 0x01) !== 0;
    const userVerified = (flags & 0x04) !== 0;
    if (!userPresent || !userVerified) {
      res.status(401).json({ error: 'لم يؤكد الجهاز التحقق الحيوي من هوية المستخدم.' });
      return;
    }

    // Verify cryptographic signature if SPKI public key is stored on the device
    if (dev.biometricPublicKeySpki) {
      if (!signatureB64) {
        res.status(401).json({ error: 'التوقيع التشفيري للبصمة مفقود.' });
        return;
      }
      try {
        const spkiDer = Buffer.from(dev.biometricPublicKeySpki, 'base64url');
        const publicKey = crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
        const clientDataHash = crypto.createHash('sha256').update(clientDataBuf).digest();
        const signedPayload = Buffer.concat([authDataBuf, clientDataHash]);
        const sigBuf = Buffer.from(signatureB64, 'base64url');

        const isEc = publicKey.asymmetricKeyType === 'ec';
        const verified = isEc
          ? crypto.verify('sha256', signedPayload, { key: publicKey, dsaEncoding: 'ieee-p1363' }, sigBuf) ||
            crypto.verify('sha256', signedPayload, publicKey, sigBuf)
          : crypto.verify('sha256', signedPayload, publicKey, sigBuf);

        if (!verified) {
          res.status(401).json({ error: 'فشل التحقق من التوقيع الرقمي لمفتاح البصمة.' });
          return;
        }
      } catch {
        res.status(401).json({ error: 'تعذر التحقق التشفيري من مفتاح البصمة العام.' });
        return;
      }
    }

    const nowIso = new Date().toISOString();
    const cleanEmail = String(liveUser.email || liveUser.username || '').trim().toLowerCase();
    await clearLockoutServer(cleanEmail);
    await Promise.all([
      store.updateDoc('adminUsers', liveUser.id, { lastLoginAt: nowIso }).catch(() => {}),
      store.updateDoc('trusted_devices', dev.id, { lastUsedAt: nowIso }).catch(() => {}),
    ]);

    const token = issueAdminSessionToken(liveUser);
    const expiresAt = new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString();
    const updatedUser = sanitizeAdminUserForClient({ ...liveUser, lastLoginAt: nowIso });
    const { deviceTokenHash: _h, ...safeDevice } = { ...dev, lastUsedAt: nowIso };
    const isGeneral = liveUser.role === 'الإدارة العامة';

    await adapter.recordAudit?.({
      admin: {
        uid: liveUser.id,
        email: cleanEmail,
        isAnonymous: false,
        adminName: liveUser.fullName,
        adminRole: liveUser.role,
        canManageAdvisor:
          isGeneral ||
          Boolean(
            liveUser.detailedPermissions?.religious?.edit ||
              liveUser.detailedPermissions?.cultural?.edit ||
              liveUser.permissions?.manageReligiousGuide ||
              liveUser.permissions?.manageAnnouncements
          ),
        canManageSettings:
          isGeneral ||
          Boolean(liveUser.detailedPermissions?.staff_system?.edit || liveUser.permissions?.manageStaff),
        adminUser: updatedUser as AdminUser,
      },
      category: 'تسجيل دخول / خروج',
      action: `تسجيل دخول سريع بالبصمة الحيوية من جهاز موثوق (${dev.deviceName})`,
      target: `المستخدم: ${liveUser.fullName} (${cleanEmail})`,
      details: 'تم التحقق الخادمي من تحدي WebAuthn ومطابقة الجهاز الموثوق وإصدار جلسة موقّعة.',
      result: 'نجاح',
    });

    res.json({
      ok: true,
      token,
      expiresAt,
      user: updatedUser,
      device: safeDevice,
    });
  });
}
