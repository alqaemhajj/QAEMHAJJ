import { safeStorage } from './safeStorage';
import { resolveApiUrl, SERVER_API_REQUIRED_ERROR } from '../lib/apiClient';

function getLockoutAdminHeaders(): Record<string, string> | null {
  try {
    const token = (safeStorage.getItem('qaem_admin_session_token') || '').trim();
    if (!token) return null;
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    };
  } catch {
    return null;
  }
}

/**
 * Brute-Force Login Protection & Lockout Manager
 * Authoritative lockout enforcement lives on the server (`/api/auth/staff/login` & `/totp/verify`),
 * with local storage UI mirror for countdown display.
 */

export const MAX_FAILED_AUTH_ATTEMPTS = 5;
export const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes
const LOCAL_LOCKOUT_PREFIX = 'qaem_auth_lockout_v1_';

export interface AuthLockoutRecord {
  id: string;
  identifier: string;
  failedAttempts: number;
  lockedUntil: number; // Unix epoch ms (0 if not locked)
  lastAttemptAt: string;
  lastReason?: string;
}

export interface LockoutStatusResult {
  isLocked: boolean;
  failedAttempts: number;
  remainingAttempts: number;
  lockedUntil: number;
  remainingMs: number;
  remainingSeconds: number;
}

export function normalizeLockoutKey(identifier: string): string {
  const clean = (identifier || '').trim().toLowerCase();
  if (!clean) return 'anonymous_client';
  const safe = clean.replace(/[^a-z0-9]/g, '_').replace(/_+/g, '_').slice(0, 96);
  return `lock_${safe || 'unknown'}`;
}

function readLocalLockout(docId: string): AuthLockoutRecord | null {
  return safeStorage.getJSON<AuthLockoutRecord | null>(`${LOCAL_LOCKOUT_PREFIX}${docId}`, null);
}

function writeLocalLockout(docId: string, record: AuthLockoutRecord | null) {
  if (!record) {
    safeStorage.removeItem(`${LOCAL_LOCKOUT_PREFIX}${docId}`);
  } else {
    safeStorage.setJSON(`${LOCAL_LOCKOUT_PREFIX}${docId}`, record);
  }
}

function computeLockoutStatus(record: AuthLockoutRecord | null): LockoutStatusResult {
  const now = Date.now();
  if (!record) {
    return {
      isLocked: false,
      failedAttempts: 0,
      remainingAttempts: MAX_FAILED_AUTH_ATTEMPTS,
      lockedUntil: 0,
      remainingMs: 0,
      remainingSeconds: 0,
    };
  }

  if (record.lockedUntil > 0 && record.lockedUntil <= now) {
    return {
      isLocked: false,
      failedAttempts: 0,
      remainingAttempts: MAX_FAILED_AUTH_ATTEMPTS,
      lockedUntil: 0,
      remainingMs: 0,
      remainingSeconds: 0,
    };
  }

  if (record.lockedUntil > now) {
    const remainingMs = record.lockedUntil - now;
    return {
      isLocked: true,
      failedAttempts: Math.max(record.failedAttempts || MAX_FAILED_AUTH_ATTEMPTS, MAX_FAILED_AUTH_ATTEMPTS),
      remainingAttempts: 0,
      lockedUntil: record.lockedUntil,
      remainingMs,
      remainingSeconds: Math.ceil(remainingMs / 1000),
    };
  }

  const attempts = Math.max(0, record.failedAttempts || 0);
  return {
    isLocked: false,
    failedAttempts: attempts,
    remainingAttempts: Math.max(0, MAX_FAILED_AUTH_ATTEMPTS - attempts),
    lockedUntil: 0,
    remainingMs: 0,
    remainingSeconds: 0,
  };
}

/**
 * Checks whether an email/identifier is currently locked out (authoritatively via server API).
 */
export async function checkAuthLockout(identifier: string): Promise<LockoutStatusResult> {
  const docId = normalizeLockoutKey(identifier);
  const local = readLocalLockout(docId);

  if (typeof fetch === 'function') {
    try {
      const res = await fetch(
        resolveApiUrl(`/api/auth/staff/lockout-status?identifier=${encodeURIComponent(identifier)}`)
      );
      if (res.ok) {
        const json = (await res.json()) as { status?: LockoutStatusResult };
        if (json.status) {
          if (!json.status.isLocked && json.status.failedAttempts === 0) {
            writeLocalLockout(docId, null);
          }
          return json.status;
        }
      }
    } catch {
      // fall back to local UI mirror only
    }
  }

  const status = computeLockoutStatus(local);
  if (local && local.lockedUntil > 0 && local.lockedUntil <= Date.now()) {
    writeLocalLockout(docId, null);
  }
  return status;
}

/**
 * Updates local lockout UI mirror if invoked client-side; authoritative server lockout is tracked
 * directly in `/api/auth/staff/login`, `/totp/verify`, and `/google-login`.
 */
export async function recordFailedAuthAttempt(
  identifier: string,
  reason: 'password' | 'totp',
  _meta?: { fullName?: string; role?: string }
): Promise<LockoutStatusResult> {
  const cleanId = (identifier || '').trim().toLowerCase() || 'unknown';
  const docId = normalizeLockoutKey(cleanId);

  const currentStatus = await checkAuthLockout(cleanId);
  if (currentStatus.isLocked) {
    return currentStatus;
  }

  const nextAttempts = currentStatus.failedAttempts + 1;
  const now = Date.now();
  const shouldLock = nextAttempts >= MAX_FAILED_AUTH_ATTEMPTS;
  const lockedUntil = shouldLock ? now + LOCKOUT_DURATION_MS : 0;

  const record: AuthLockoutRecord = {
    id: docId,
    identifier: cleanId,
    failedAttempts: nextAttempts,
    lockedUntil,
    lastAttemptAt: new Date(now).toISOString(),
    lastReason: reason === 'totp' ? 'رمز تحقق 2FA خاطئ' : 'كلمة مرور خاطئة',
  };

  writeLocalLockout(docId, record);
  return computeLockoutStatus(record);
}

/**
 * Clears failed attempts and lifts lockout for an identifier strictly via Server Admin API.
 */
export async function clearAuthLockout(identifier: string): Promise<void> {
  const docId = normalizeLockoutKey(identifier);
  writeLocalLockout(docId, null);

  const adminHeaders = getLockoutAdminHeaders();
  if (!adminHeaders || typeof fetch !== 'function') {
    throw new Error(SERVER_API_REQUIRED_ERROR);
  }

  const res = await fetch(
    resolveApiUrl(`/api/auth/staff/lockouts/${encodeURIComponent(identifier)}`),
    {
      method: 'DELETE',
      headers: adminHeaders,
    }
  ).catch(() => null);

  if (!res) {
    throw new Error(SERVER_API_REQUIRED_ERROR);
  }
  if (!res.ok && (res.status === 401 || res.status === 403)) {
    const errJson = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(errJson.error || 'غير مصرح بفك حظر الحسابات.');
  }
}

/**
 * Lists all active (unexpired) lockouts for General Admin visibility in Staff Management.
 */
export async function listActiveAuthLockouts(): Promise<AuthLockoutRecord[]> {
  const adminHeaders = getLockoutAdminHeaders();
  if (!adminHeaders || typeof fetch !== 'function') return [];

  try {
    const res = await fetch(resolveApiUrl('/api/auth/staff/lockouts'), {
      method: 'GET',
      headers: adminHeaders,
    });
    if (!res.ok) return [];
    const json = (await res.json()) as { lockouts?: AuthLockoutRecord[] };
    return Array.isArray(json.lockouts) ? json.lockouts : [];
  } catch {
    return [];
  }
}

export function formatCountdownMMSS(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}
