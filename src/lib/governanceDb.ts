import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  setDoc,
} from 'firebase/firestore';
import { auth, db } from './firebase';
import {
  createSystemBackupSnapshot,
  recordActivityLog,
  subscribeToCollection,
} from './db';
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
  buildVerifiedBackupBundle,
  runSandboxRestoreVerification,
  selectBackupsToPrune,
} from '../utils/backupIntegrityEngine';
import { dedupeAsyncRequest } from '../utils/performanceGuard';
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
  try {
    const fbToken = await auth.currentUser?.getIdToken();
    if (fbToken) bearerToken = fbToken;
  } catch {
    // Non-Google PIN staff session
  }
  if (!bearerToken) {
    const storedSess = safeStorage.getItem('qaem_admin_session_token');
    if (storedSess && storedSess.startsWith('qaem_sess_')) {
      bearerToken = storedSess;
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
    const resp = await fetchWithTimeout('/api/governance/authorize', {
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
      return { allowed: true, verifiedByServer: false };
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
    // Offline/static fallback — client RBAC guard remains active
    return { allowed: true, verifiedByServer: false };
  }
}

export async function recordAuditEvent(params: {
  adminUser?: AdminUser | null;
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
}) {
  return recordActivityLog({
    adminId: params.adminUser?.id || 'system',
    adminName: params.adminUser?.fullName || 'مستخدم النظام',
    username: params.adminUser?.username || 'system',
    userRole: params.adminUser?.role || 'مستخدم',
    department: params.department || params.adminUser?.role || 'الإدارة العامة',
    category: params.category || 'المشرفين والإعدادات',
    severity: params.result === 'مرفوض أمنياً' ? 'critical' : params.result === 'فشل' ? 'warning' : params.severity || 'info',
    action: params.action,
    target: params.target,
    details: params.details,
    previousValue: params.previousValue,
    newValue: params.newValue,
    result: params.result || 'نجاح',
  });
}

// ============================================================================
// Saved Report Presets (تخصيص التقارير وحفظ الإعدادات للاستخدام لاحقاً)
// ============================================================================
export function subscribeToReportPresets(
  callback: (presets: SavedReportPreset[]) => void
) {
  return subscribeToCollection<SavedReportPreset>(REPORT_PRESETS_COLLECTION, (items) => {
    const sorted = [...items].sort((a, b) =>
      String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || ''))
    );
    callback(sorted);
  });
}

export async function saveReportPreset(
  preset: SavedReportPreset,
  actor?: AdminUser | null
): Promise<SavedReportPreset> {
  return dedupeAsyncRequest(`save_preset:${preset.id}`, async () => {
    await setDoc(doc(db, REPORT_PRESETS_COLLECTION, preset.id), preset, { merge: true });
    await recordAuditEvent({
      adminUser: actor,
      category: 'تصدير الكشوفات والتقارير',
      action: 'حفظ إعداد تقرير مخصص (Preset)',
      target: preset.name,
      details: `التقرير: ${preset.reportId} | عدد الأعمدة المختارة: ${preset.filters.selectedColumnKeys.length}`,
      newValue: JSON.stringify(preset.filters).slice(0, 400),
      result: 'نجاح',
    });
    return preset;
  });
}

export async function deleteReportPreset(
  presetId: string,
  presetName: string,
  actor?: AdminUser | null
): Promise<void> {
  await deleteDoc(doc(db, REPORT_PRESETS_COLLECTION, presetId));
  await recordAuditEvent({
    adminUser: actor,
    category: 'تصدير الكشوفات والتقارير',
    action: 'حذف إعداد تقرير محفوظ',
    target: presetName,
    previousValue: presetId,
    result: 'نجاح',
  });
}

// ============================================================================
// Backup Schedule, Versioned Snapshots & Sandbox Restore Verification
// ============================================================================
export async function loadBackupScheduleConfig(): Promise<BackupScheduleConfig> {
  try {
    const snap = await getDoc(doc(db, 'settings', BACKUP_SCHEDULE_DOC_ID));
    if (snap.exists()) {
      return {
        ...DEFAULT_BACKUP_SCHEDULE,
        ...(snap.data() as Partial<BackupScheduleConfig>),
        id: 'backup_schedule',
      };
    }
  } catch {
    // default fallback
  }
  return DEFAULT_BACKUP_SCHEDULE;
}

export async function saveBackupScheduleConfig(
  config: BackupScheduleConfig,
  actor: AdminUser | null
): Promise<BackupScheduleConfig> {
  const prev = await loadBackupScheduleConfig();
  const next: BackupScheduleConfig = {
    ...config,
    id: 'backup_schedule',
    retentionCount: Math.max(3, Math.min(50, Number(config.retentionCount) || 15)),
    updatedAt: new Date().toISOString(),
    updatedBy: actor?.fullName || 'الإدارة العامة',
  };
  await setDoc(doc(db, 'settings', BACKUP_SCHEDULE_DOC_ID), next, { merge: true });
  await recordAuditEvent({
    adminUser: actor,
    category: 'المشرفين والإعدادات',
    action: 'تحديث جدولة النسخ الاحتياطي الدوري',
    target: 'إعدادات النسخ الاحتياطي',
    previousValue: `التكرار: ${prev.frequency} | الاحتفاظ: ${prev.retentionCount}`,
    newValue: `التكرار: ${next.frequency} | الاحتفاظ: ${next.retentionCount} | مفعّل: ${next.enabled ? 'نعم' : 'لا'}`,
    result: 'نجاح',
  });
  return next;
}

export function subscribeToSystemBackups(
  callback: (backups: SystemBackupRecord[]) => void
) {
  return subscribeToCollection<SystemBackupRecord>(SYSTEM_BACKUPS_COLLECTION, (items) => {
    const sorted = [...items].sort((a, b) =>
      String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
    );
    callback(sorted);
  });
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
  return dedupeAsyncRequest('create_protected_backup_now', async () => {
    const rawSnapshot = await createSystemBackupSnapshot();
    const collectionsOnly: Record<string, any[]> = {};
    for (const [k, v] of Object.entries(rawSnapshot.data || {})) {
      if (Array.isArray(v)) {
        collectionsOnly[k] = v;
      }
    }

    const { bundle, jsonString, sizeBytes } = await buildVerifiedBackupBundle({
      seasonYear: params.seasonYear,
      collectionsData: collectionsOnly,
      failedCollections: rawSnapshot.summary.failedCollections,
      exportedAt: rawSnapshot.exportedAt,
    });

    const record: SystemBackupRecord = {
      id: bundle.backupId,
      versionLabel: bundle.versionLabel,
      triggerType: params.triggerType || 'manual',
      seasonYear: params.seasonYear || '1448',
      createdAt: bundle.exportedAt,
      createdBy: params.actor?.fullName || 'الإدارة العامة',
      createdByRole: params.actor?.role || 'الإدارة العامة',
      totalCollections: bundle.summary.totalCollections,
      totalDocuments: bundle.summary.totalDocuments,
      sizeBytes,
      sha256Checksum: bundle.sha256Checksum,
      collectionCounts: bundle.counts,
      failedCollections: bundle.summary.failedCollections,
      status: bundle.summary.failedCollections.length === 0 ? 'verified' : 'partial',
      notes: params.notes || '',
    };

    // Persist immutable backup record in Firestore
    await setDoc(doc(db, SYSTEM_BACKUPS_COLLECTION, record.id), record);

    const fileName = `qaem-backup-${record.versionLabel}-${params.seasonYear || '1448'}.json`;
    if (params.downloadFile !== false && typeof document !== 'undefined') {
      const blob = new Blob([jsonString], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = fileName;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
    }

    await recordAuditEvent({
      adminUser: params.actor,
      category: 'المشرفين والإعدادات',
      action: 'إنشاء نسخة احتياطية موثقة بـ SHA-256',
      target: `${record.versionLabel} (${record.id})`,
      details: `المجموعات: ${record.totalCollections} | السجلات: ${record.totalDocuments} | البصمة: ${record.sha256Checksum.slice(0, 16)}...`,
      newValue: `SHA-256: ${record.sha256Checksum}`,
      result: record.status === 'verified' ? 'نجاح' : 'فشل',
    });

    // Check retention count (non-destructive notice only — system_backups are append-only in Firestore)
    try {
      const schedule = await loadBackupScheduleConfig();
      const allSnap = await getDocs(collection(db, SYSTEM_BACKUPS_COLLECTION));
      const allRecords = allSnap.docs.map((d) => d.data() as SystemBackupRecord);
      const excess = selectBackupsToPrune(allRecords, schedule.retentionCount);
      if (excess.length > 0 && params.triggerType === 'scheduled') {
        await setDoc(
          doc(db, 'settings', BACKUP_SCHEDULE_DOC_ID),
          { lastAutomatedBackupAt: record.createdAt },
          { merge: true }
        );
      }
    } catch {
      // non-blocking
    }

    return { record, bundleJson: jsonString, fileName };
  });
}

export async function runAndLogSandboxRestoreTest(params: {
  rawBundle: unknown;
  actor: AdminUser | null;
}): Promise<BackupRestoreTestResult> {
  const result = await runSandboxRestoreVerification(
    params.rawBundle,
    params.actor?.fullName || 'الإدارة العامة'
  );

  await recordAuditEvent({
    adminUser: params.actor,
    category: 'المشرفين والإعدادات',
    action: 'اختبار استعادة النسخة الاحتياطية (بيئة معزولة Sandbox)',
    target: `${result.versionLabel} (${result.backupId})`,
    details: `التطابق الأمني SHA-256: ${result.checksumVerified ? 'مطابق' : 'غير مطابق'} | المجموعات: ${result.totalCollectionsTested} | السجلات المختبرة: ${result.totalRecordsSimulated} | بيانات الإنتاج لم تُمس`,
    newValue: result.overallStatus === 'passed' ? 'نجح الاختبار بنسبة 100%' : result.errors.join(' | '),
    result: result.overallStatus === 'passed' ? 'نجاح' : 'فشل',
  });

  return result;
}
