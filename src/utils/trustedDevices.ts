import { AdminUser, TrustedDevice } from '../types';
import { sha256Hex } from './pinAuth';
import { safeStorage } from './safeStorage';
import { resolveApiUrl, SERVER_API_REQUIRED_ERROR } from '../lib/apiClient';

function getTrustedDeviceAdminHeaders(): Record<string, string> | null {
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
 * Trusted Device Recognition, Cryptographic Token Verification & Server API Persistence
 *
 * Security model:
 * - Each trusted device holds a 256-bit cryptographically random `device_token` stored
 *   locally via `safeStorage` scoped per user ID.
 * - Backend (`trusted_devices/{docId}`) stores ONLY `SHA-256(device_token)` and
 *   `SHA-256(deviceFingerprint)` — never exposes raw token hashes over the network.
 */

export const TRUSTED_DEVICES_COLLECTION = 'trusted_devices';
const LOCAL_TOKEN_PREFIX = 'qaem_td_token_v1_';
const LOCAL_DEVICE_ID_PREFIX = 'qaem_td_id_v1_';

export interface DeviceEnvironmentInfo {
  deviceName: string;
  browserName: string;
  osName: string;
  deviceType: 'desktop' | 'mobile' | 'tablet';
}

/**
 * Parses the current browser and OS into a readable label such as
 * "Chrome on Windows" or "Safari on iPhone".
 */
export function detectDeviceEnvironment(): DeviceEnvironmentInfo {
  if (typeof navigator === 'undefined') {
    return {
      deviceName: 'Web Browser',
      browserName: 'Web Browser',
      osName: 'Unknown OS',
      deviceType: 'desktop',
    };
  }

  const ua = navigator.userAgent || '';

  let osName = 'Unknown OS';
  let deviceType: 'desktop' | 'mobile' | 'tablet' = 'desktop';

  if (/iPhone/i.test(ua)) {
    osName = 'iPhone';
    deviceType = 'mobile';
  } else if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1)) {
    osName = 'iPad';
    deviceType = 'tablet';
  } else if (/Android/i.test(ua)) {
    osName = 'Android';
    deviceType = /Mobile/i.test(ua) ? 'mobile' : 'tablet';
  } else if (/Windows NT/i.test(ua) || /Win32|Win64/i.test(ua)) {
    osName = 'Windows';
    deviceType = 'desktop';
  } else if (/Macintosh|Mac OS X/i.test(ua)) {
    osName = 'macOS';
    deviceType = 'desktop';
  } else if (/CrOS/i.test(ua)) {
    osName = 'ChromeOS';
    deviceType = 'desktop';
  } else if (/Linux/i.test(ua)) {
    osName = 'Linux';
    deviceType = 'desktop';
  }

  let browserName = 'Browser';
  if (/Edg\//i.test(ua) || /EdgiOS|EdgA/i.test(ua)) {
    browserName = 'Edge';
  } else if (/OPR\/|Opera/i.test(ua)) {
    browserName = 'Opera';
  } else if (/SamsungBrowser/i.test(ua)) {
    browserName = 'Samsung Internet';
  } else if (/Firefox\/|FxiOS/i.test(ua)) {
    browserName = 'Firefox';
  } else if (/CriOS/i.test(ua) || (/Chrome\//i.test(ua) && !/Edg\//i.test(ua))) {
    browserName = 'Chrome';
  } else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) {
    browserName = 'Safari';
  }

  return {
    deviceName: `${browserName} on ${osName}`,
    browserName,
    osName,
    deviceType,
  };
}

/**
 * Generates a deterministic, privacy-preserving SHA-256 fingerprint of the current
 * browser + OS + hardware/timezone environment.
 */
export async function computeDeviceFingerprint(): Promise<string> {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return sha256Hex('server-runtime');
  }

  const env = detectDeviceEnvironment();
  let timezone = 'UTC';
  try {
    timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    timezone = 'UTC';
  }

  const screenBucket =
    typeof screen !== 'undefined'
      ? `${Math.min(screen.width || 0, screen.height || 0)}x${Math.max(screen.width || 0, screen.height || 0)}x${screen.colorDepth || 24}`
      : '0x0x24';

  const rawSignals = [
    env.osName,
    env.browserName,
    env.deviceType,
    navigator.platform || '',
    navigator.language || '',
    String(navigator.hardwareConcurrency || 0),
    screenBucket,
    timezone,
  ].join('|');

  return sha256Hex(`qaem_fp_v1::${rawSignals}`);
}

export function getLocalTrustedToken(userId: string): string | null {
  if (!userId) return null;
  return safeStorage.getItem(`${LOCAL_TOKEN_PREFIX}${userId}`);
}

export function getLocalTrustedDeviceId(userId: string): string | null {
  if (!userId) return null;
  return safeStorage.getItem(`${LOCAL_DEVICE_ID_PREFIX}${userId}`);
}

export function clearLocalTrustedDeviceCredentials(userId: string): void {
  if (!userId) return;
  safeStorage.removeItem(`${LOCAL_TOKEN_PREFIX}${userId}`);
  safeStorage.removeItem(`${LOCAL_DEVICE_ID_PREFIX}${userId}`);
}

/**
 * Fetches all active (non-revoked) trusted devices for a specific user via Server API.
 */
export async function listUserTrustedDevices(userId: string): Promise<TrustedDevice[]> {
  if (!userId) return [];
  const adminHeaders = getTrustedDeviceAdminHeaders();
  if (!adminHeaders || typeof fetch !== 'function') return [];

  try {
    const res = await fetch(
      resolveApiUrl(`/api/auth/staff/trusted-devices?userId=${encodeURIComponent(userId)}`),
      { method: 'GET', headers: adminHeaders }
    );
    if (!res.ok) return [];
    const json = (await res.json()) as { devices?: TrustedDevice[] };
    const list = Array.isArray(json.devices) ? json.devices : [];
    return list.filter((d) => d && d.userId === userId && !d.revoked);
  } catch {
    return [];
  }
}

/**
 * Fetches all active trusted devices across all staff/admins (for General Admin oversight).
 */
export async function listAllActiveTrustedDevices(): Promise<TrustedDevice[]> {
  const adminHeaders = getTrustedDeviceAdminHeaders();
  if (!adminHeaders || typeof fetch !== 'function') return [];

  try {
    const res = await fetch(resolveApiUrl('/api/auth/staff/trusted-devices'), {
      method: 'GET',
      headers: adminHeaders,
    });
    if (!res.ok) return [];
    const json = (await res.json()) as { devices?: TrustedDevice[] };
    return Array.isArray(json.devices) ? json.devices : [];
  } catch {
    return [];
  }
}

/**
 * Authenticated polling subscription to active trusted devices (auto-stops on 401/logout/unmount).
 */
export function subscribeToTrustedDevices(
  onUpdate: (devices: TrustedDevice[]) => void
): () => void {
  const adminHeaders = getTrustedDeviceAdminHeaders();
  if (!adminHeaders || typeof fetch !== 'function') {
    onUpdate([]);
    return () => {};
  }

  let disposed = false;
  let inFlight = false;
  let timer: number | null = null;

  const stop = () => {
    disposed = true;
    if (timer !== null && typeof window !== 'undefined') {
      window.clearInterval(timer);
      timer = null;
    }
  };

  const load = async () => {
    if (disposed || inFlight) return;
    const latestHeaders = getTrustedDeviceAdminHeaders();
    if (!latestHeaders) {
      stop();
      onUpdate([]);
      return;
    }
    inFlight = true;
    try {
      const res = await fetch(resolveApiUrl('/api/auth/staff/trusted-devices'), {
        method: 'GET',
        headers: latestHeaders,
      });
      if (res.status === 401 || res.status === 403) {
        stop();
        onUpdate([]);
        return;
      }
      if (res.ok && !disposed) {
        const json = (await res.json()) as { devices?: TrustedDevice[] };
        onUpdate(Array.isArray(json.devices) ? json.devices : []);
      }
    } catch {
      // non-blocking
    } finally {
      inFlight = false;
    }
  };

  void load();
  if (typeof window !== 'undefined') {
    timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void load();
    }, 15000);
  }

  return stop;
}

/**
 * Verifies whether the current authenticated browser/device matches an active trusted device
 * record returned from the Server API.
 */
export async function verifyCurrentDeviceTrust(userId: string): Promise<TrustedDevice | null> {
  if (!userId) return null;
  const rawToken = getLocalTrustedToken(userId);
  if (!rawToken || rawToken.length < 32) return null;

  try {
    const [fingerprint, userDevices] = await Promise.all([
      computeDeviceFingerprint(),
      listUserTrustedDevices(userId),
    ]);

    const localDevId = getLocalTrustedDeviceId(userId);
    const matched =
      userDevices.find(
        (dev) =>
          !dev.revoked &&
          (!localDevId || dev.id === localDevId) &&
          dev.deviceFingerprint === fingerprint
      ) || null;

    if (!matched) {
      return null;
    }

    const nowIso = new Date().toISOString();
    safeStorage.setItem(`${LOCAL_DEVICE_ID_PREFIX}${userId}`, matched.id);

    const adminHeaders = getTrustedDeviceAdminHeaders();
    if (adminHeaders && typeof fetch === 'function') {
      fetch(resolveApiUrl('/api/auth/staff/trusted-devices/touch'), {
        method: 'PATCH',
        headers: adminHeaders,
        body: JSON.stringify({ deviceId: matched.id }),
      }).catch(() => {});
    }

    return { ...matched, lastUsedAt: nowIso };
  } catch {
    return null;
  }
}

/**
 * Registers the current device as a Trusted Device for `user` strictly via Server API.
 */
export async function registerTrustedDeviceForUser(
  user: AdminUser
): Promise<TrustedDevice> {
  const env = detectDeviceEnvironment();
  const fingerprint = await computeDeviceFingerprint();

  const adminHeaders = getTrustedDeviceAdminHeaders();
  if (!adminHeaders || typeof fetch !== 'function') {
    throw new Error(SERVER_API_REQUIRED_ERROR);
  }

  const res = await fetch(resolveApiUrl('/api/auth/staff/trusted-devices/register'), {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      deviceName: env.deviceName,
      deviceType: env.deviceType,
      browserName: env.browserName,
      osName: env.osName,
      deviceFingerprint: fingerprint,
    }),
  }).catch(() => null);

  if (!res) {
    throw new Error(SERVER_API_REQUIRED_ERROR);
  }
  if (!res.ok) {
    const errJson = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(errJson.error || 'تعذر توثيق الجهاز عبر الخادم.');
  }

  const json = (await res.json()) as { device: TrustedDevice; rawToken?: string };
  if (json.rawToken) {
    safeStorage.setItem(`${LOCAL_TOKEN_PREFIX}${user.id}`, json.rawToken);
  }
  if (json.device?.id) {
    safeStorage.setItem(`${LOCAL_DEVICE_ID_PREFIX}${user.id}`, json.device.id);
  }
  return json.device;
}

/**
 * Revokes a single trusted device strictly via Server API.
 */
export async function revokeTrustedDevice(
  device: TrustedDevice,
  _actor: { id: string; fullName: string; email: string; role: string }
): Promise<void> {
  const adminHeaders = getTrustedDeviceAdminHeaders();
  if (!adminHeaders || typeof fetch !== 'function') {
    throw new Error(SERVER_API_REQUIRED_ERROR);
  }

  const res = await fetch(
    resolveApiUrl(`/api/auth/staff/trusted-devices/${encodeURIComponent(device.id)}`),
    { method: 'DELETE', headers: adminHeaders }
  ).catch(() => null);

  if (!res) {
    throw new Error(SERVER_API_REQUIRED_ERROR);
  }
  if (!res.ok) {
    const errJson = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(errJson.error || 'غير مصرح بإلغاء توثيق هذا الجهاز.');
  }

  const localDevId = getLocalTrustedDeviceId(device.userId);
  if (localDevId === device.id) {
    clearLocalTrustedDeviceCredentials(device.userId);
  }
}

/**
 * Admin Oversight Action: Revokes ALL trusted devices for a target supervisor/employee strictly via Server API.
 */
export async function revokeAllTrustedDevicesForUser(
  targetUser: AdminUser,
  _actor: { id: string; fullName: string; email: string; role: string }
): Promise<number> {
  const adminHeaders = getTrustedDeviceAdminHeaders();
  if (!adminHeaders || typeof fetch !== 'function') {
    throw new Error(SERVER_API_REQUIRED_ERROR);
  }

  const res = await fetch(
    resolveApiUrl(`/api/auth/staff/trusted-devices/revoke-all/${encodeURIComponent(targetUser.id)}`),
    { method: 'POST', headers: adminHeaders }
  ).catch(() => null);

  if (!res) {
    throw new Error(SERVER_API_REQUIRED_ERROR);
  }
  if (!res.ok) {
    const errJson = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(errJson.error || 'غير مصرح بإلغاء أجهزة هذا المستخدم.');
  }

  const json = (await res.json()) as { revokedCount?: number };
  clearLocalTrustedDeviceCredentials(targetUser.id);
  return Number(json.revokedCount || 0);
}

/**
 * No-op client compatibility wrapper: New-device security alerts are recorded authoritatively on the server
 * inside `/api/auth/staff/login` and `/api/auth/staff/google-login`.
 */
export async function recordNewDeviceSecurityAlert(_user: AdminUser): Promise<void> {
  // Handled exclusively on the server during login flows.
}

/**
 * Formats an ISO timestamp into a clean Arabic date+time string for Trusted Devices cards.
 */
export function formatDeviceTimestampAr(iso?: string): string {
  if (!iso) return '—';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString('ar-SA', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}
