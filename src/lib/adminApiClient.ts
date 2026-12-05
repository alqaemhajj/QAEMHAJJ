import { auth } from './firebase';
import { resolveApiUrl, SERVER_API_REQUIRED_ERROR } from './apiClient';
import { safeStorage } from '../utils/safeStorage';
import type {
  AdminUser,
  Announcement,
  CampaignSettings,
  PilgrimFeedback,
  GiftCommunication,
  GiftDistribution,
  HajjPackage,
  NotificationItem,
  Pilgrim,
  TrustedDevice,
} from '../types';
import type {
  OperationalBus,
  OperationalFlight,
  OperationalGroup,
  OperationalHotel,
} from '../types/operations';
import type { AuthLockoutRecord, LockoutStatusResult } from '../utils/authSecurity';

export class ApiClientError extends Error {
  status: number;
  code?: string;
  payload?: any;

  constructor(message: string, status = 500, code?: string, payload?: any) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.payload = payload;
  }
}

export async function getAdminAuthHeaders(extra?: Record<string, string>): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(extra || {}),
  };
  try {
    const sessionToken = (safeStorage.getItem('qaem_admin_session_token') || '').trim();
    if (sessionToken) {
      headers.Authorization = `Bearer ${sessionToken}`;
      return headers;
    }
  } catch {
    // ignore storage error
  }
  try {
    const fbToken = await auth.currentUser?.getIdToken().catch(() => '');
    if (fbToken) {
      headers.Authorization = `Bearer ${fbToken}`;
    }
  } catch {
    // ignore firebase token error
  }
  return headers;
}

async function requestJson<T>(
  path: string,
  options: {
    method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    body?: any;
    authenticated?: boolean;
    headers?: Record<string, string>;
  } = {}
): Promise<T> {
  const method = options.method || 'GET';
  const baseHeaders = options.authenticated
    ? await getAdminAuthHeaders(options.headers)
    : { 'Content-Type': 'application/json', ...(options.headers || {}) };

  let res: Response;
  try {
    res = await fetch(resolveApiUrl(path), {
      method,
      headers: baseHeaders,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
  } catch {
    throw new ApiClientError(SERVER_API_REQUIRED_ERROR, 0, 'NETWORK_ERROR');
  }

  const contentType = res.headers.get('content-type') || '';
  const data = contentType.includes('application/json')
    ? await res.json().catch(() => ({}))
    : {};

  if (!res.ok) {
    const errMsg =
      (data && typeof data.error === 'string' && data.error) ||
      (res.status === 401
        ? 'انتهت صلاحية الجلسة الإدارية. يرجى تسجيل الدخول مجدداً.'
        : res.status === 403
        ? 'لا تملك الصلاحية اللازمة لتنفيذ هذه العملية.'
        : SERVER_API_REQUIRED_ERROR);
    throw new ApiClientError(errMsg, res.status, data?.code, data);
  }

  return data as T;
}

export const ADMIN_REALTIME_POLL_MS = 12000;
export const PRESENCE_POLL_MS = 25000;
export const SECONDARY_CATALOG_POLL_MS = 20000;

/**
 * Reusable authenticated polling subscription replacing direct browser Firestore
 * `onSnapshot` listeners on sensitive collections.
 * Enforces:
 *  - strict single in-flight request guard (non-overlapping)
 *  - background visibility pause
 *  - automatic interval termination on HTTP 401 session expiry
 *  - clean timer teardown on unmount
 */
export function createServerPollingSubscription<T>(
  fetcher: () => Promise<T>,
  onData: (data: T) => void,
  options?: {
    intervalMs?: number;
    onError?: (err: unknown) => void;
    onUnauthorized?: (err: unknown) => void;
  }
): () => void {
  let disposed = false;
  let inFlight = false;
  let timer: number | null = null;
  const intervalMs = options?.intervalMs ?? ADMIN_REALTIME_POLL_MS;

  const stopTimer = () => {
    disposed = true;
    if (timer !== null && typeof window !== 'undefined') {
      window.clearInterval(timer);
      timer = null;
    }
  };

  const run = async () => {
    if (disposed || inFlight) return;
    inFlight = true;
    try {
      const data = await fetcher();
      if (!disposed) {
        onData(data);
      }
    } catch (err) {
      const status =
        err instanceof ApiClientError
          ? err.status
          : typeof (err as any)?.status === 'number'
          ? Number((err as any).status)
          : 0;
      if (status === 401) {
        stopTimer();
        options?.onUnauthorized?.(err);
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('qaem-admin-session-expired'));
        }
        return;
      }
      if (!disposed && options?.onError) {
        options.onError(err);
      }
    } finally {
      inFlight = false;
    }
  };

  void run();

  timer =
    typeof window !== 'undefined' && intervalMs > 0
      ? window.setInterval(() => {
          if (disposed) return;
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
          void run();
        }, intervalMs)
      : null;

  return stopTimer;
}

// ============================================================================
// 1. Public Pilgrim Registration & Portal Feedback APIs
// ============================================================================

export async function checkPilgrimDuplicateApi(params: {
  nationalId: string;
  seasonYear?: string;
}): Promise<{ exists: boolean; seasonYear: string }> {
  return requestJson('/api/public/pilgrims/check-duplicate', {
    method: 'POST',
    body: params,
  });
}

export async function registerPilgrimPublicApi(
  payload: Record<string, any>
): Promise<{
  ok: boolean;
  pilgrim: Pilgrim;
  registrationReference: string;
  membershipNumber: string;
  seasonYear: string;
}> {
  return requestJson('/api/public/pilgrims/register', {
    method: 'POST',
    body: payload,
  });
}

export async function submitPilgrimFeedbackApi(params: {
  nationalId: string;
  registrationReference: string;
  rating: number;
  comment: string;
}): Promise<{ ok: boolean; feedback: PilgrimFeedback }> {
  return requestJson('/api/pilgrim/portal/feedback', {
    method: 'POST',
    headers: {
      'X-Pilgrim-National-Id': params.nationalId.trim(),
      'X-Pilgrim-Reference': params.registrationReference.trim(),
    },
    body: {
      rating: params.rating,
      comment: params.comment,
    },
  });
}

// ============================================================================
// 2. Admin CRUD APIs (Pilgrims, Finance, Packages, Announcements, Settings, Feedback)
// ============================================================================

export async function fetchAdminPilgrimsApi(seasonYear?: string): Promise<Pilgrim[]> {
  const qs = seasonYear ? `?season=${encodeURIComponent(seasonYear)}` : '';
  const res = await requestJson<{ ok: boolean; pilgrims: Pilgrim[] }>(`/api/admin/pilgrims${qs}`, {
    authenticated: true,
  });
  return Array.isArray(res.pilgrims) ? res.pilgrims : [];
}

export async function createAdminPilgrimApi(payload: Partial<Pilgrim>): Promise<Pilgrim> {
  const res = await requestJson<{ ok: boolean; pilgrim: Pilgrim }>('/api/admin/pilgrims', {
    method: 'POST',
    authenticated: true,
    body: payload,
  });
  return res.pilgrim;
}

export async function updateAdminPilgrimApi(
  id: string,
  patch: Partial<Pilgrim>
): Promise<Pilgrim> {
  const res = await requestJson<{ ok: boolean; pilgrim: Pilgrim }>(
    `/api/admin/pilgrims/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      authenticated: true,
      body: patch,
    }
  );
  return res.pilgrim;
}

export async function approvePilgrimFinanceApi(
  id: string,
  payload: {
    paidAmount?: number;
    paymentStatus?: string;
    status?: string;
    paymentConfirmedDate?: string;
    financeNotes?: string;
  }
): Promise<Pilgrim> {
  const res = await requestJson<{ ok: boolean; pilgrim: Pilgrim }>(
    `/api/admin/pilgrims/${encodeURIComponent(id)}/finance-approve`,
    {
      method: 'POST',
      authenticated: true,
      body: payload,
    }
  );
  return res.pilgrim;
}

export async function deleteAdminPilgrimApi(
  id: string,
  options?: { permanent?: boolean }
): Promise<{ ok: boolean; mode: 'soft' | 'permanent'; pilgrim?: Pilgrim }> {
  const qs = options?.permanent ? '?permanent=true' : '';
  return requestJson(`/api/admin/pilgrims/${encodeURIComponent(id)}${qs}`, {
    method: 'DELETE',
    authenticated: true,
  });
}

export async function createPackageApi(pkg: HajjPackage): Promise<HajjPackage> {
  const res = await requestJson<{ ok: boolean; package: HajjPackage }>('/api/admin/packages', {
    method: 'POST',
    authenticated: true,
    body: pkg,
  });
  return res.package;
}

export async function updatePackageApi(id: string, patch: Partial<HajjPackage>): Promise<HajjPackage> {
  const res = await requestJson<{ ok: boolean; package: HajjPackage }>(
    `/api/admin/packages/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      authenticated: true,
      body: patch,
    }
  );
  return res.package;
}

export async function deletePackageApi(id: string): Promise<void> {
  await requestJson(`/api/admin/packages/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    authenticated: true,
  });
}

export async function createAnnouncementApi(ann: Announcement): Promise<Announcement> {
  const res = await requestJson<{ ok: boolean; announcement: Announcement }>(
    '/api/admin/announcements',
    {
      method: 'POST',
      authenticated: true,
      body: ann,
    }
  );
  return res.announcement;
}

export async function updateAnnouncementApi(
  id: string,
  patch: Partial<Announcement>
): Promise<Announcement> {
  const res = await requestJson<{ ok: boolean; announcement: Announcement }>(
    `/api/admin/announcements/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      authenticated: true,
      body: patch,
    }
  );
  return res.announcement;
}

export async function deleteAnnouncementApi(id: string): Promise<void> {
  await requestJson(`/api/admin/announcements/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    authenticated: true,
  });
}

export async function fetchPublicBootstrapApi(): Promise<{
  packages: HajjPackage[];
  announcements: Announcement[];
  campaignSettings: Partial<CampaignSettings> | null;
  seasons: any[];
  dynamicForms: any[];
}> {
  const res = await requestJson<{
    ok: boolean;
    packages?: HajjPackage[];
    announcements?: Announcement[];
    campaignSettings?: Partial<CampaignSettings>;
    seasons?: any[];
    dynamicForms?: any[];
  }>('/api/public/bootstrap');
  return {
    packages: Array.isArray(res.packages) ? res.packages : [],
    announcements: Array.isArray(res.announcements) ? res.announcements : [],
    campaignSettings: res.campaignSettings || null,
    seasons: Array.isArray(res.seasons) ? res.seasons : [],
    dynamicForms: Array.isArray(res.dynamicForms) ? res.dynamicForms : [],
  };
}

export async function fetchAdminCampaignSettingsApi(): Promise<CampaignSettings | null> {
  const res = await requestJson<{ ok: boolean; settings?: CampaignSettings | null; data?: CampaignSettings | null }>(
    '/api/admin/settings/campaign',
    { authenticated: true }
  );
  return res.settings || res.data || null;
}

export async function updateCampaignSettingsApi(
  settings: Partial<CampaignSettings>
): Promise<CampaignSettings> {
  const res = await requestJson<{ ok: boolean; settings?: CampaignSettings; data?: CampaignSettings }>(
    '/api/admin/settings/campaign',
    {
      method: 'PUT',
      authenticated: true,
      body: settings,
    }
  );
  return (res.settings || res.data || settings) as CampaignSettings;
}

export async function fetchAdminFeedbackApi(): Promise<PilgrimFeedback[]> {
  const res = await requestJson<{ ok: boolean; feedback: PilgrimFeedback[] }>('/api/admin/feedback', {
    authenticated: true,
  });
  return Array.isArray(res.feedback) ? res.feedback : [];
}

// ============================================================================
// 3. Staff Auth, Security, TOTP, Lockouts & Trusted Devices APIs
// ============================================================================

export interface StaffLoginApiResponse {
  ok: boolean;
  step?: 'authenticated' | 'force_password_change' | 'totp_setup' | 'totp_verify';
  token?: string;
  challengeToken?: string;
  expiresAt?: string;
  trustedDeviceMatched?: boolean;
  isNewUntrustedDevice?: boolean;
  user: AdminUser;
}

export async function staffLoginApi(params: {
  identifier: string;
  password: string;
  enforceInteractiveGates?: boolean;
  deviceToken?: string | null;
  deviceFingerprint?: string;
  deviceName?: string;
  browserName?: string;
  osName?: string;
}): Promise<StaffLoginApiResponse> {
  return requestJson('/api/auth/staff/login', {
    method: 'POST',
    body: params,
  });
}

export async function staffGoogleLoginApi(params: {
  idToken: string;
  deviceToken?: string | null;
  deviceFingerprint?: string;
  deviceName?: string;
  browserName?: string;
  osName?: string;
}): Promise<StaffLoginApiResponse> {
  return requestJson('/api/auth/staff/google-login', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${params.idToken}`,
    },
    body: {
      deviceToken: params.deviceToken,
      deviceFingerprint: params.deviceFingerprint,
      deviceName: params.deviceName,
      browserName: params.browserName,
      osName: params.osName,
    },
  });
}

export async function staffForcePasswordChangeApi(params: {
  challengeToken: string;
  newPassword: string;
}): Promise<StaffLoginApiResponse> {
  return requestJson('/api/auth/staff/password/force-change', {
    method: 'POST',
    body: params,
  });
}

export async function staffTotpSetupInitApi(params?: {
  challengeToken?: string;
}): Promise<{ ok: boolean; secret: string; otpAuthUri: string; issuer: string; accountLabel: string }> {
  return requestJson('/api/auth/staff/totp/setup-init', {
    method: 'POST',
    authenticated: !params?.challengeToken,
    body: params || {},
  });
}

export async function staffTotpSetupConfirmApi(params: {
  challengeToken?: string;
  secret: string;
  code: string;
  rememberDevice?: boolean;
  deviceFingerprint?: string;
  deviceName?: string;
  browserName?: string;
  osName?: string;
  deviceType?: 'desktop' | 'mobile' | 'tablet';
}): Promise<StaffLoginApiResponse & { trustedDeviceToken?: string; trustedDeviceId?: string }> {
  return requestJson('/api/auth/staff/totp/setup-confirm', {
    method: 'POST',
    authenticated: !params.challengeToken,
    body: params,
  });
}

export async function staffTotpVerifyApi(params: {
  challengeToken: string;
  code: string;
  rememberDevice?: boolean;
  deviceFingerprint?: string;
  deviceName?: string;
  browserName?: string;
  osName?: string;
  deviceType?: 'desktop' | 'mobile' | 'tablet';
}): Promise<StaffLoginApiResponse & { trustedDeviceToken?: string; trustedDeviceId?: string }> {
  return requestJson('/api/auth/staff/totp/verify', {
    method: 'POST',
    body: params,
  });
}

export async function fetchStaffUsersApi(): Promise<AdminUser[]> {
  const res = await requestJson<{ ok: boolean; users: AdminUser[] }>('/api/auth/staff/users', {
    authenticated: true,
  });
  return Array.isArray(res.users) ? res.users : [];
}

export async function createStaffUserApi(user: AdminUser): Promise<AdminUser> {
  const res = await requestJson<{ ok: boolean; user: AdminUser }>('/api/auth/staff/users', {
    method: 'POST',
    authenticated: true,
    body: user,
  });
  return res.user;
}

export async function updateStaffUserApi(id: string, patch: Partial<AdminUser>): Promise<AdminUser> {
  const res = await requestJson<{ ok: boolean; user: AdminUser }>(
    `/api/auth/staff/users/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      authenticated: true,
      body: patch,
    }
  );
  return res.user;
}

export async function deleteStaffUserApi(id: string): Promise<void> {
  await requestJson(`/api/auth/staff/users/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    authenticated: true,
  });
}

export async function fetchLockoutStatusApi(identifier: string): Promise<LockoutStatusResult> {
  const res = await requestJson<{ ok: boolean; status: LockoutStatusResult }>(
    `/api/auth/staff/lockout-status?identifier=${encodeURIComponent(identifier)}`
  );
  return res.status;
}

export async function fetchActiveLockoutsApi(): Promise<AuthLockoutRecord[]> {
  const res = await requestJson<{ ok: boolean; lockouts: AuthLockoutRecord[] }>(
    '/api/auth/staff/lockouts',
    { authenticated: true }
  );
  return Array.isArray(res.lockouts) ? res.lockouts : [];
}

export async function unlockAccountApi(identifier: string): Promise<void> {
  await requestJson(`/api/auth/staff/lockouts/${encodeURIComponent(identifier)}`, {
    method: 'DELETE',
    authenticated: true,
  });
}

export async function fetchTrustedDevicesApi(userId?: string): Promise<TrustedDevice[]> {
  const qs = userId ? `?userId=${encodeURIComponent(userId)}` : '';
  const res = await requestJson<{ ok: boolean; devices: TrustedDevice[] }>(
    `/api/auth/staff/trusted-devices${qs}`,
    { authenticated: true }
  );
  return Array.isArray(res.devices) ? res.devices : [];
}

export async function registerTrustedDeviceApi(payload: {
  deviceName: string;
  deviceType: 'desktop' | 'mobile' | 'tablet';
  browserName: string;
  osName: string;
  deviceFingerprint: string;
}): Promise<{ ok: boolean; device: TrustedDevice; rawToken: string }> {
  return requestJson('/api/auth/staff/trusted-devices/register', {
    method: 'POST',
    authenticated: true,
    body: payload,
  });
}

export async function revokeTrustedDeviceApi(deviceId: string): Promise<void> {
  await requestJson(`/api/auth/staff/trusted-devices/${encodeURIComponent(deviceId)}`, {
    method: 'DELETE',
    authenticated: true,
  });
}

export async function revokeAllTrustedDevicesApi(userId: string): Promise<number> {
  const res = await requestJson<{ ok: boolean; revokedCount: number }>(
    `/api/auth/staff/trusted-devices/revoke-all/${encodeURIComponent(userId)}`,
    {
      method: 'POST',
      authenticated: true,
    }
  );
  return Number(res.revokedCount || 0);
}

export async function dismissNewDeviceAlertApi(): Promise<void> {
  await requestJson('/api/auth/staff/me/alert-dismiss', {
    method: 'PATCH',
    authenticated: true,
  });
}

// ============================================================================
// 4. Gifts & Notifications APIs
// ============================================================================

export async function fetchGiftDistributionsApi(): Promise<GiftDistribution[]> {
  const res = await requestJson<{ ok: boolean; distributions: GiftDistribution[] }>(
    '/api/gifts/distributions',
    { authenticated: true }
  );
  return Array.isArray(res.distributions) ? res.distributions : [];
}

export async function fetchGiftCommunicationsApi(): Promise<GiftCommunication[]> {
  const res = await requestJson<{ ok: boolean; communications: GiftCommunication[] }>(
    '/api/gifts/communications',
    { authenticated: true }
  );
  return Array.isArray(res.communications) ? res.communications : [];
}

export async function saveGiftDistributionApi(
  record: GiftDistribution
): Promise<GiftDistribution> {
  const res = await requestJson<{ ok: boolean; distribution: GiftDistribution }>(
    '/api/gifts/distributions',
    {
      method: 'POST',
      authenticated: true,
      body: record,
    }
  );
  return res.distribution;
}

export async function saveGiftFollowUpApi(params: {
  communication: GiftCommunication;
  distribution: GiftDistribution;
}): Promise<{
  ok: boolean;
  communication: GiftCommunication;
  distribution: GiftDistribution;
}> {
  return requestJson('/api/gifts/followups', {
    method: 'POST',
    authenticated: true,
    body: params,
  });
}

export async function fetchNotificationsApi(): Promise<NotificationItem[]> {
  const res = await requestJson<{ ok: boolean; notifications: NotificationItem[] }>(
    '/api/notifications',
    { authenticated: true }
  );
  return Array.isArray(res.notifications) ? res.notifications : [];
}

export async function dispatchNotificationApi(
  notification: Record<string, any>,
  idempotencyKey?: string
): Promise<{ ok: boolean; notification: NotificationItem; targetCount: number; sentCount: number }> {
  return requestJson('/api/notifications/dispatch', {
    method: 'POST',
    authenticated: true,
    headers: idempotencyKey ? { 'X-Idempotency-Key': idempotencyKey } : undefined,
    body: notification,
  });
}

export async function processScheduledNotificationsApi(): Promise<number> {
  const res = await requestJson<{ ok: boolean; processedCount: number }>(
    '/api/notifications/process-scheduled',
    {
      method: 'POST',
      authenticated: true,
    }
  );
  return Number(res.processedCount || 0);
}

// ============================================================================
// 5. Operations Catalogs APIs
// ============================================================================

export async function fetchOperationsCatalogsApi(): Promise<{
  groups: OperationalGroup[];
  flights: OperationalFlight[];
  buses: OperationalBus[];
  hotels: OperationalHotel[];
}> {
  const res = await requestJson<{
    ok: boolean;
    groups: OperationalGroup[];
    flights: OperationalFlight[];
    buses: OperationalBus[];
    hotels: OperationalHotel[];
  }>('/api/operations/catalogs', { authenticated: true });
  return {
    groups: Array.isArray(res.groups) ? res.groups : [],
    flights: Array.isArray(res.flights) ? res.flights : [],
    buses: Array.isArray(res.buses) ? res.buses : [],
    hotels: Array.isArray(res.hotels) ? res.hotels : [],
  };
}

export async function saveOperationalGroupApi(group: OperationalGroup): Promise<OperationalGroup> {
  const res = await requestJson<{ ok: boolean; group: OperationalGroup }>('/api/operations/groups', {
    method: 'POST',
    authenticated: true,
    body: group,
  });
  return res.group;
}

export async function deleteOperationalGroupApi(id: string): Promise<void> {
  await requestJson(`/api/operations/groups/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    authenticated: true,
  });
}

export async function saveOperationalFlightApi(
  flight: OperationalFlight
): Promise<OperationalFlight> {
  const res = await requestJson<{ ok: boolean; flight: OperationalFlight }>(
    '/api/operations/flights',
    {
      method: 'POST',
      authenticated: true,
      body: flight,
    }
  );
  return res.flight;
}

export async function deleteOperationalFlightApi(id: string): Promise<void> {
  await requestJson(`/api/operations/flights/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    authenticated: true,
  });
}

export async function saveOperationalBusApi(bus: OperationalBus): Promise<OperationalBus> {
  const res = await requestJson<{ ok: boolean; bus: OperationalBus }>('/api/operations/buses', {
    method: 'POST',
    authenticated: true,
    body: bus,
  });
  return res.bus;
}

export async function deleteOperationalBusApi(id: string): Promise<void> {
  await requestJson(`/api/operations/buses/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    authenticated: true,
  });
}

export async function saveOperationalHotelApi(hotel: OperationalHotel): Promise<OperationalHotel> {
  const res = await requestJson<{ ok: boolean; hotel: OperationalHotel }>(
    '/api/operations/hotels',
    {
      method: 'POST',
      authenticated: true,
      body: hotel,
    }
  );
  return res.hotel;
}

export async function deleteOperationalHotelApi(id: string): Promise<void> {
  await requestJson(`/api/operations/hotels/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    authenticated: true,
  });
}
