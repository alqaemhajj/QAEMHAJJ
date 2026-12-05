import { auth } from './firebase';
import type { AdminUser, PermissionModuleId } from '../types';
import type {
  AuditLogOutcome,
  BackupRestoreTestResult,
  BackupScheduleConfig,
  GovernanceCapability,
  SavedReportPreset,
  SystemBackupRecord,
} from '../types/reportsAndGovernance';
import {
  ADMIN_REALTIME_POLL_MS,
  createServerPollingSubscription,
  SECONDARY_CATALOG_POLL_MS,
} from './adminApiClient';
import { resolveApiUrl } from './apiClient';
import { fetchWithTimeout } from '../utils/safeFetch';
import { safeStorage } from '../utils/safeStorage';

export const REPORT_PRESETS_COLLECTION = 'report_presets';
export const SYSTEM_BACKUPS_COLLECTION = 'system_backups';
export const BACKUP_SCHEDULE_DOC_ID = 'backup_schedule';

export const DEFAULT_BACKUP_SCHEDULE: BackupScheduleConfig = {
  id: 'backup_schedule',
  enabled: true,
  frequency: 'daily',
  retentionCount: 15,
  preferredHourRiyadh: 3,
  updatedAt: new Date().toISOString(),
  updatedBy: 'النظام',
};

/**
 * Shared client helper to build verified admin auth headers for Express APIs.
 * Always prefers Firebase Auth ID token or server-signed HMAC session token (`qaem_sess_*`).
 */
export async function buildVerifiedAdminHeaders(
  currentAdminUser?: AdminUser | null
): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  let bearerToken: string | null = null;
  const storedSess = (safeStorage.getItem('qaem_admin_session_token') || '').trim();
  if (storedSess && storedSess.startsWith('qaem_sess_')) {
    bearerToken = storedSess;
  }
  if (!bearerToken) {
    try {
      const fbToken = await auth.currentUser?.getIdToken();
      if (fbToken) bearerToken = fbToken;
    } catch {
      // Non-Google PIN staff session
    }
  }
  if (bearerToken) {
    headers['Authorization'] = `Bearer ${bearerToken}`;
  }
  if (currentAdminUser?.username) {
    headers['X-Admin-Username'] = encodeURIComponent(currentAdminUser.username);
  }
  if (currentAdminUser?.id) {
    headers['X-Admin-Id'] = encodeURIComponent(currentAdminUser.id);
  }
  return headers;
}

/**
 * Verifies a privileged action against the Express server RBAC endpoint before
 * executing sensitive actions (report export, backup, restore test, user management).
 */
export async function verifyServerPermission(params: {
  currentAdminUser: AdminUser | null;
  moduleId: PermissionModuleId;
  capability: GovernanceCapability;
  resourceLabel?: string;
}): Promise<{ allowed: boolean; error?: string; verifiedByServer: boolean }> {
  try {
    const headers = await buildVerifiedAdminHeaders(params.currentAdminUser);
    const resp = await fetchWithTimeout(resolveApiUrl('/api/governance/authorize'), {
      method: 'POST',
      headers,
      timeoutMs: 6000,
      body: JSON.stringify({
        moduleId: params.moduleId,
        capability: params.capability,
        resourceLabel: params.resourceLabel || '',
      }),
    });
    const ct = resp.headers.get('content-type') || '';
    if (!ct.includes('application/json')) {
      return { allowed: false, error: 'تعذر التحقق من صلاحية العملية عبر الخادم.', verifiedByServer: false };
    }
    const json = await resp.json().catch(() => ({}));
    if (resp.ok && json?.allowed) {
      return { allowed: true, verifiedByServer: true };
    }
    return {
      allowed: false,
      error: json?.error || 'عذراً، لا تملك الصلاحية المعتمدة من الخادم لإتمام هذه العملية.',
      verifiedByServer: true,
    };
  } catch {
    return {
      allowed: false,
      error: 'تعذر الاتصال بخادم التحقق من الصلاحيات لإتمام العملية.',
      verifiedByServer: false,
    };
  }
}

export async function recordAuditEvent(params: {
  adminUser?: AdminUser | null;
  adminId?: string;
  adminName?: string;
  username?: string;
  userRole?: string;
  department?: string;
  category?:
    | 'تسجيل دخول / خروج'
    | 'الأمان والمصادقة'
    | 'إدارة الحجاج'
    | 'المالية والإيصالات'
    | 'الباقات والإعلانات'
    | 'المشرفين والإعدادات'
    | 'بوابة الحاج والتسجيل'
    | 'تصدير الكشوفات والتقارير';
  severity?: 'info' | 'warning' | 'critical';
  action: string;
  target: string;
  details?: string;
  previousValue?: string;
  newValue?: string;
  result?: AuditLogOutcome;
}): Promise<any> {
  try {
    const headers = await buildVerifiedAdminHeaders(params.adminUser);
    if (!headers.Authorization) return null;
    const resp = await fetchWithTimeout(resolveApiUrl('/api/governance/audit-events'), {
      method: 'POST',
      headers,
      timeoutMs: 6000,
      body: JSON.stringify({
        department: params.department || params.adminUser?.role || params.userRole || 'الإدارة العامة',
        category: params.category || 'المشرفين والإعدادات',
        severity:
          params.result === 'مرفوض أمنياً'
            ? 'critical'
            : params.result === 'فشل'
            ? 'warning'
            : params.severity || 'info',
        action: params.action,
        target: params.target,
        details: params.details,
        previousValue: params.previousValue,
        newValue: params.newValue,
        result: params.result || 'نجاح',
      }),
    });
    if (!resp.ok) return null;
    const json = await resp.json().catch(() => ({}));
    if (json?.entry && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('qaem-activity-logged', { detail: json.entry }));
    }
    return json?.entry || null;
  } catch {
    return null;
  }
}

export interface DailyAuditLogsResponse {
  ok: boolean;
  date: string;
  dayTotalCount: number;
  filteredTotalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
  availableUsers: string[];
  items: any[];
}

export async function fetchDailyAuditLogsApi(params: {
  date: string;
  page?: number;
  pageSize?: number;
  q?: string;
  category?: string;
  user?: string;
  all?: boolean;
}): Promise<DailyAuditLogsResponse> {
  const qs = new URLSearchParams({
    date: params.date,
    page: String(params.page || 1),
    pageSize: String(params.pageSize || 50),
  });
  if (params.q?.trim()) qs.set('q', params.q.trim());
  if (params.category && params.category !== 'all') qs.set('category', params.category);
  if (params.user && params.user !== 'all') qs.set('user', params.user);
  if (params.all) qs.set('all', 'true');

  const headers = await buildVerifiedAdminHeaders();
  if (!headers.Authorization) {
    throw new Error('يلزم تسجيل الدخول بجلسة موثقة لاستعراض سجل العمليات.');
  }
  const resp = await fetchWithTimeout(resolveApiUrl(`/api/governance/audit-logs/daily?${qs.toString()}`), {
    method: 'GET',
    headers,
    timeoutMs: 10000,
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(json?.error || 'تعذر جلب سجل العمليات اليومي من الخادم.');
  }
  return json as DailyAuditLogsResponse;
}

export async function fetchTodayAuditLogsCount(dateStr: string): Promise<number> {
  try {
    const headers = await buildVerifiedAdminHeaders();
    if (!headers.Authorization) return 0;
    const resp = await fetchWithTimeout(
      resolveApiUrl(`/api/governance/audit-logs/daily-count?date=${encodeURIComponent(dateStr)}`),
      { method: 'GET', headers, timeoutMs: 6000 }
    );
    if (!resp.ok) return 0;
    const json = await resp.json().catch(() => ({}));
    return Number(json?.count || 0);
  } catch {
    return 0;
  }
}

export function subscribeToAuditLogsFeed(
  callback: (items: any[]) => void,
  limit = 200
): () => void {
  return createServerPollingSubscription(
    async () => {
      const headers = await buildVerifiedAdminHeaders();
      if (!headers.Authorization) return [];
      const resp = await fetchWithTimeout(
        resolveApiUrl(`/api/governance/audit-logs?limit=${Math.min(200, Math.max(10, limit))}`),
        { method: 'GET', headers, timeoutMs: 8000 }
      );
      if (resp.status === 401) {
        const err: any = new Error('Unauthorized');
        err.status = 401;
        throw err;
      }
      if (!resp.ok) return [];
      const json = await resp.json().catch(() => ({}));
      return Array.isArray(json?.items) ? json.items : [];
    },
    callback,
    { intervalMs: ADMIN_REALTIME_POLL_MS }
  );
}

// ============================================================================
// Saved Report Presets (تخصيص التقارير وحفظ الإعدادات للاستخدام لاحقاً)
// ============================================================================
export function subscribeToReportPresets(
  callback: (presets: SavedReportPreset[]) => void
): () => void {
  return createServerPollingSubscription(
    async () => {
      const headers = await buildVerifiedAdminHeaders();
      if (!headers.Authorization) return [];
      const resp = await fetchWithTimeout(resolveApiUrl('/api/governance/report-presets'), {
        method: 'GET',
        headers,
        timeoutMs: 8000,
      });
      if (resp.status === 401) {
        const err: any = new Error('Unauthorized');
        err.status = 401;
        throw err;
      }
      if (!resp.ok) return [];
      const json = await resp.json().catch(() => ({}));
      return Array.isArray(json?.items) ? (json.items as SavedReportPreset[]) : [];
    },
    callback,
    { intervalMs: SECONDARY_CATALOG_POLL_MS }
  );
}

export async function saveReportPreset(
  preset: SavedReportPreset,
  actor?: AdminUser | null
): Promise<SavedReportPreset> {
  const headers = await buildVerifiedAdminHeaders(actor);
  if (!headers.Authorization) {
    throw new Error('يلزم تسجيل الدخول بجلسة موثقة لحفظ إعدادات التقرير.');
  }
  const resp = await fetchWithTimeout(resolveApiUrl('/api/governance/report-presets'), {
    method: 'POST',
    headers,
    timeoutMs: 8000,
    body: JSON.stringify(preset),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(json?.error || 'تعذر حفظ إعداد التقرير عبر الخادم.');
  }
  return (json.preset || preset) as SavedReportPreset;
}

export async function deleteReportPreset(
  presetId: string,
  _presetName: string,
  actor?: AdminUser | null
): Promise<void> {
  const headers = await buildVerifiedAdminHeaders(actor);
  if (!headers.Authorization) {
    throw new Error('يلزم تسجيل الدخول بجلسة موثقة لحذف إعداد التقرير.');
  }
  const resp = await fetchWithTimeout(
    resolveApiUrl(`/api/governance/report-presets/${encodeURIComponent(presetId)}`),
    {
      method: 'DELETE',
      headers,
      timeoutMs: 8000,
    }
  );
  if (!resp.ok) {
    const json = await resp.json().catch(() => ({}));
    throw new Error(json?.error || 'تعذر حذف إعداد التقرير عبر الخادم.');
  }
}

// ============================================================================
// Backup Schedule, Versioned Snapshots & Sandbox Restore Verification
// ============================================================================
export async function loadBackupScheduleConfig(): Promise<BackupScheduleConfig> {
  try {
    const headers = await buildVerifiedAdminHeaders();
    if (!headers.Authorization) return DEFAULT_BACKUP_SCHEDULE;
    const resp = await fetchWithTimeout(resolveApiUrl('/api/governance/backup-schedule'), {
      method: 'GET',
      headers,
      timeoutMs: 8000,
    });
    if (!resp.ok) return DEFAULT_BACKUP_SCHEDULE;
    const json = await resp.json().catch(() => ({}));
    return {
      ...DEFAULT_BACKUP_SCHEDULE,
      ...(json?.config || {}),
      id: 'backup_schedule',
    };
  } catch {
    return DEFAULT_BACKUP_SCHEDULE;
  }
}

export async function saveBackupScheduleConfig(
  config: BackupScheduleConfig,
  actor: AdminUser | null
): Promise<BackupScheduleConfig> {
  const headers = await buildVerifiedAdminHeaders(actor);
  if (!headers.Authorization) {
    throw new Error('يلزم تسجيل الدخول بجلسة الإدارة العامة لتعديل جدولة النسخ الاحتياطي.');
  }
  const resp = await fetchWithTimeout(resolveApiUrl('/api/governance/backup-schedule'), {
    method: 'PUT',
    headers,
    timeoutMs: 8000,
    body: JSON.stringify(config),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(json?.error || 'تعذر حفظ جدولة النسخ الاحتياطي عبر الخادم.');
  }
  return json.config as BackupScheduleConfig;
}

export function subscribeToSystemBackups(
  callback: (backups: SystemBackupRecord[]) => void
): () => void {
  return createServerPollingSubscription(
    async () => {
      const headers = await buildVerifiedAdminHeaders();
      if (!headers.Authorization) return [];
      const resp = await fetchWithTimeout(resolveApiUrl('/api/governance/backups'), {
        method: 'GET',
        headers,
        timeoutMs: 10000,
      });
      if (resp.status === 401) {
        const err: any = new Error('Unauthorized');
        err.status = 401;
        throw err;
      }
      if (!resp.ok) return [];
      const json = await resp.json().catch(() => ({}));
      return Array.isArray(json?.items) ? (json.items as SystemBackupRecord[]) : [];
    },
    callback,
    { intervalMs: SECONDARY_CATALOG_POLL_MS }
  );
}

export async function createProtectedBackupNow(params: {
  actor: AdminUser | null;
  seasonYear: string;
  triggerType?: 'manual' | 'scheduled' | 'pre_release';
  notes?: string;
  downloadFile?: boolean;
}): Promise<{
  record: SystemBackupRecord;
  bundleJson: string;
  fileName: string;
}> {
  const headers = await buildVerifiedAdminHeaders(params.actor);
  if (!headers.Authorization) {
    throw new Error('يلزم تسجيل الدخول بجلسة الإدارة العامة لإنشاء النسخة الاحتياطية.');
  }
  const resp = await fetchWithTimeout(resolveApiUrl('/api/governance/backups/snapshot'), {
    method: 'POST',
    headers,
    timeoutMs: 30000,
    body: JSON.stringify({
      seasonYear: params.seasonYear || '1448',
      triggerType: params.triggerType || 'manual',
      notes: params.notes || '',
    }),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(json?.error || 'تعذر إنشاء النسخة الاحتياطية عبر الخادم.');
  }

  const record = json.record as SystemBackupRecord;
  const bundleJson = String(json.bundleJson || '');
  const fileName = String(
    json.fileName || `qaem-backup-${record?.versionLabel || 'snapshot'}-${params.seasonYear || '1448'}.json`
  );

  if (params.downloadFile !== false && typeof document !== 'undefined' && bundleJson) {
    const blob = new Blob([bundleJson], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  }

  return { record, bundleJson, fileName };
}

export async function downloadServerSystemBackupSnapshot(
  actor: AdminUser | null,
  seasonYear = '1448'
): Promise<{
  fileName: string;
  totalCollections: number;
  totalDocuments: number;
  exportedAt: string;
  failedCollections: string[];
}> {
  const res = await createProtectedBackupNow({
    actor,
    seasonYear,
    triggerType: 'manual',
    notes: 'تصدير نسخة احتياطية شاملة من الإعدادات',
    downloadFile: true,
  });
  return {
    fileName: res.fileName,
    totalCollections: res.record.totalCollections,
    totalDocuments: res.record.totalDocuments,
    exportedAt: res.record.createdAt,
    failedCollections: res.record.failedCollections || [],
  };
}

export async function runAndLogSandboxRestoreTest(params: {
  rawBundle: unknown;
  actor: AdminUser | null;
}): Promise<BackupRestoreTestResult> {
  const headers = await buildVerifiedAdminHeaders(params.actor);
  if (!headers.Authorization) {
    throw new Error('يلزم تسجيل الدخول بجلسة الإدارة العامة لتنفيذ اختبار الاستعادة.');
  }
  const resp = await fetchWithTimeout(resolveApiUrl('/api/governance/backups/verify-restore'), {
    method: 'POST',
    headers,
    timeoutMs: 25000,
    body: JSON.stringify({ bundle: params.rawBundle }),
  });
  const json = await resp.json().catch(() => ({}));
  if (!json?.verification) {
    throw new Error(json?.error || 'تعذر تنفيذ اختبار الاستعادة على الخادم.');
  }
  return json.verification as BackupRestoreTestResult;
}
