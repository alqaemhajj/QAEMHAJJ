import crypto from 'crypto';
import type express from 'express';
import type { AdminUser, PermissionModuleId } from '../types';
import type { BackupScheduleConfig, SavedReportPreset, SystemBackupRecord } from '../types/reportsAndGovernance';
import {
  canManageBackups,
  canPerformGovernanceCapability,
  GOVERNANCE_CAPABILITY_LABELS,
  OFFICIAL_ADMIN_ROLES,
  getDefaultDetailedPermissionsForRole,
  type SeparatedGovernanceCapability,
} from '../utils/rbac';
import {
  buildVerifiedBackupBundle,
  runSandboxRestoreVerification,
  selectBackupsToPrune,
} from '../utils/backupIntegrityEngine';
import { getLocalDateString, getLocalDayTimestampBounds } from '../utils/dateUtils';
import { verifyAdminRequest, type VerifiedAdminContext } from './firestoreRest';
import { createDefaultAdminVerifier, type AdminVerifierFn } from './rbacPolicy';
import { getServerStore, stripUndefinedDeep, type ServerStoreAdapter } from './serverDb';

const VALID_MODULES = new Set<string>([
  'pilgrims',
  'housing_transport',
  'finance',
  'gifts',
  'gifts_kit',
  'religious',
  'cultural',
  'packages',
  'staff_system',
  'flights_transport',
  'housing',
]);

const VALID_CAPABILITIES = new Set<SeparatedGovernanceCapability>([
  'view',
  'create',
  'edit',
  'delete',
  'approve',
  'export',
  'manage_users',
  'view_audit_logs',
]);

const BACKUP_SNAPSHOT_COLLECTIONS = [
  'pilgrims',
  'packages',
  'announcements',
  'feedback',
  'settings',
  'adminUsers',
  'trusted_devices',
  'pilgrim_journey_records',
  'crm_tickets',
  'operational_groups',
  'operational_flights',
  'operational_buses',
  'operational_hotels',
  'gift_distributions',
  'gift_communications',
  'notifications',
  'seasons',
  'manasik_stages',
  'registration_forms',
  'journey_schedule_events',
  'pilgrim_guide_items',
  'religious_guides',
  'religious_programs',
  'religious_lessons',
  'religious_attendance',
  'religious_questions',
  'religious_assessments',
  'religious_pilgrim_progress',
  'religious_references',
  'religious_inquiries',
  'religious_fiqh_sections',
  'cultural_programs',
  'advisor_knowledge',
  'report_presets',
  'activityLogs',
] as const;

const REDACTED_DOC_SECRET_KEYS = new Set([
  'pin',
  'totpSecret',
  'pendingTotpSecret',
  'deviceTokenHash',
  'biometricPublicKeySpki',
  'sessionToken',
  'tokenHash',
]);

export const DEFAULT_SERVER_BACKUP_SCHEDULE: BackupScheduleConfig = {
  id: 'backup_schedule',
  enabled: true,
  frequency: 'daily',
  retentionCount: 15,
  preferredHourRiyadh: 3,
  updatedAt: new Date().toISOString(),
  updatedBy: 'النظام',
};

function sanitizeBackupRecord(doc: Record<string, any>): Record<string, any> {
  if (!doc || typeof doc !== 'object') return doc;
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(doc)) {
    if (REDACTED_DOC_SECRET_KEYS.has(k)) continue;
    out[k] = v;
  }
  return out;
}

function mapModuleToPermissionModule(rawModule: string): PermissionModuleId {
  if (rawModule === 'flights_transport' || rawModule === 'housing') {
    return 'housing_transport';
  }
  if (rawModule === 'gifts' || rawModule === 'gifts_kit') {
    return 'gifts_kit';
  }
  if (
    rawModule === 'pilgrims' ||
    rawModule === 'housing_transport' ||
    rawModule === 'finance' ||
    rawModule === 'religious' ||
    rawModule === 'cultural' ||
    rawModule === 'packages' ||
    rawModule === 'staff_system'
  ) {
    return rawModule;
  }
  return 'pilgrims';
}

function buildAdminUserFromContext(admin: VerifiedAdminContext): AdminUser {
  if (admin.adminUser) return admin.adminUser;
  return {
    id: admin.uid || 'usr-1',
    username: admin.email || 'admin',
    email: admin.email,
    pin: '',
    fullName: admin.adminName,
    role: (admin.adminRole as any) || 'الإدارة العامة',
    isSuperAdminOwner: admin.adminRole === 'الإدارة العامة',
    status: 'active',
    permissions: {
      managePilgrims: admin.adminRole === 'الإدارة العامة' || admin.adminRole === 'الإشراف المكتبي',
      manageAnnouncements: admin.adminRole === 'الإدارة العامة' || admin.adminRole === 'الإشراف الثقافي',
      managePackages: admin.adminRole === 'الإدارة العامة',
      manageStaff: admin.adminRole === 'الإدارة العامة',
      manageFinance: admin.adminRole === 'الإدارة العامة' || admin.adminRole === 'الإشراف المالي',
      manageReligiousGuide: admin.adminRole === 'الإدارة العامة' || admin.adminRole === 'الإشراف الديني',
      manageTravelKit: admin.adminRole === 'الإدارة العامة' || admin.adminRole === 'الإشراف المكتبي',
    },
    createdAt: '',
  };
}

let sharedAuditStore: ServerStoreAdapter | null = null;
function resolveAuditStore(override?: ServerStoreAdapter): ServerStoreAdapter {
  if (override) return override;
  if (!sharedAuditStore) {
    sharedAuditStore = getServerStore();
  }
  return sharedAuditStore;
}

export async function recordServerAuditEvent(params: {
  admin?: VerifiedAdminContext | null;
  department?: string;
  category: string;
  action: string;
  target: string;
  details?: string;
  previousValue?: string;
  newValue?: string;
  result: 'نجاح' | 'فشل' | 'مرفوض أمنياً';
  severity?: 'info' | 'warning' | 'critical';
  store?: ServerStoreAdapter;
}) {
  try {
    const store = resolveAuditStore(params.store);
    const now = new Date();
    const id = `srvlog_${now.getTime()}_${crypto.randomBytes(3).toString('hex')}`;
    const dateStr = getLocalDateString(now);
    const entry = {
      id,
      timestamp: now.toISOString(),
      date: dateStr,
      createdAt: dateStr,
      time: now.toLocaleTimeString('ar-SA', { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
      adminId: params.admin?.uid || 'anonymous',
      adminName: params.admin?.adminName || 'طلب غير موثق',
      username: params.admin?.email || 'unauthenticated',
      userRole: params.admin?.adminRole || 'غير مصرح',
      department: params.department || params.admin?.adminRole || 'الأمن والحوكمة',
      category: params.category,
      action: params.action.slice(0, 950),
      target: params.target.slice(0, 300),
      details: (params.details || '').slice(0, 1200),
      previousValue: (params.previousValue || '').slice(0, 600),
      newValue: (params.newValue || '').slice(0, 600),
      result: params.result,
      severity:
        params.severity ||
        (params.result === 'مرفوض أمنياً' ? 'critical' : params.result === 'فشل' ? 'warning' : 'info'),
    };
    await store.setDoc('activityLogs', id, entry);
    return entry;
  } catch {
    // Non-blocking audit record
    return null;
  }
}

export function evaluateServerAuthorization(params: {
  admin: VerifiedAdminContext;
  moduleId: PermissionModuleId | string;
  capability: SeparatedGovernanceCapability;
}): { allowed: boolean; error?: string } {
  const user = buildAdminUserFromContext(params.admin);
  const permMod = mapModuleToPermissionModule(String(params.moduleId || 'pilgrims'));
  const allowed = canPerformGovernanceCapability(user, permMod, params.capability);
  if (!allowed) {
    const capLabel = GOVERNANCE_CAPABILITY_LABELS[params.capability] || params.capability;
    return {
      allowed: false,
      error: `مرفوض أمنياً: دورك الوظيفي (${user.role}) لا يملك صلاحية «${capLabel}» في هذا القسم.`,
    };
  }
  return { allowed: true };
}

export interface RegisterGovernanceRoutesOptions {
  store?: ServerStoreAdapter;
  verifyAdmin?: AdminVerifierFn;
  skipRemoteAudit?: boolean;
}

export function registerGovernanceRoutes(
  app: express.Express,
  options: RegisterGovernanceRoutesOptions = {}
) {
  const store = options.store || getServerStore();
  const verifyAdmin =
    options.verifyAdmin ||
    (async (req: express.Request) => {
      const check = await verifyAdminRequest(req, { requireSignedToken: true });
      return {
        ok: check.authorized,
        admin: check.admin,
        status: check.status,
        error: check.error,
      };
    });

  const skipAudit = Boolean(options.skipRemoteAudit);

  const auditSafe = (params: Omit<Parameters<typeof recordServerAuditEvent>[0], 'store'>) => {
    if (skipAudit) return Promise.resolve(null);
    return recordServerAuditEvent({ ...params, store });
  };

  /**
   * 1. Server-Side Capability Authorization Gate
   */
  app.post('/api/governance/authorize', async (req, res) => {
    const authCheck = await verifyAdmin(req);
    if (!authCheck.ok || !authCheck.admin) {
      await auditSafe({
        admin: null,
        category: 'الأمان والمصادقة',
        action: 'رفض محاولة وصول غير موثقة إلى بوابة التحقق من الصلاحيات',
        target: String(req.body?.resourceLabel || req.body?.moduleId || '/api/governance/authorize'),
        details: authCheck.error || 'رمز جلسة مفقود أو غير صالح',
        result: 'مرفوض أمنياً',
      });
      res.status(authCheck.status || 401).json({
        allowed: false,
        error: authCheck.error || 'يلزم تسجيل الدخول بجلسة موثقة.',
      });
      return;
    }

    const rawModule = String(req.body?.moduleId || 'pilgrims').trim();
    const rawCap = String(req.body?.capability || 'view').trim() as SeparatedGovernanceCapability;
    const resourceLabel = String(req.body?.resourceLabel || rawModule).trim().slice(0, 200);

    if (!VALID_MODULES.has(rawModule) || !VALID_CAPABILITIES.has(rawCap)) {
      res.status(400).json({ allowed: false, error: 'معاملات التحقق من الصلاحية غير صالحة.' });
      return;
    }

    const decision = evaluateServerAuthorization({
      admin: authCheck.admin,
      moduleId: rawModule,
      capability: rawCap,
    });

    if (!decision.allowed) {
      await auditSafe({
        admin: authCheck.admin,
        category: 'الأمان والمصادقة',
        action: `محاولة تنفيذ عملية غير مصرح بها (${GOVERNANCE_CAPABILITY_LABELS[rawCap]})`,
        target: resourceLabel,
        details: decision.error,
        result: 'مرفوض أمنياً',
      });
      res.status(403).json({ allowed: false, error: decision.error });
      return;
    }

    res.json({
      allowed: true,
      role: authCheck.admin.adminRole,
      actorName: authCheck.admin.adminName,
      capability: rawCap,
      moduleId: rawModule,
    });
  });

  /**
   * 2. Authoritative Server RBAC Matrix (All 5 Roles x 8 Separated Capabilities)
   */
  app.get('/api/governance/rbac-matrix', async (req, res) => {
    const authCheck = await verifyAdmin(req);
    if (!authCheck.ok || !authCheck.admin) {
      res.status(authCheck.status || 401).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }
    const matrix = OFFICIAL_ADMIN_ROLES.map((role) => {
      const perms = getDefaultDetailedPermissionsForRole(role);
      const isGeneral = role === 'الإدارة العامة';
      return {
        role,
        capabilities: {
          view: Object.values(perms).some((m) => m.view),
          create: Object.values(perms).some((m) => m.create),
          edit: Object.values(perms).some((m) => m.edit),
          delete: Object.values(perms).some((m) => m.delete),
          approve: Object.values(perms).some((m) => m.approve),
          export: Object.values(perms).some((m) => m.export),
          manage_users: isGeneral || perms.staff_system.manage,
          view_audit_logs: isGeneral || perms.staff_system.view,
        },
        modules: perms,
      };
    });
    res.json({ ok: true, matrix });
  });

  /**
   * 3. Server-Gated Immutable Audit Logs Read Endpoints (Flat + Daily Paginated + Daily Count)
   */
  app.get('/api/governance/audit-logs', async (req, res) => {
    const authCheck = await verifyAdmin(req);
    if (!authCheck.ok || !authCheck.admin) {
      res.status(authCheck.status || 401).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }
    const decision = evaluateServerAuthorization({
      admin: authCheck.admin,
      moduleId: 'staff_system',
      capability: 'view_audit_logs',
    });
    if (!decision.allowed) {
      await auditSafe({
        admin: authCheck.admin,
        category: 'الأمان والمصادقة',
        action: 'رفض محاولة الاطلاع على سجل العمليات المركزي',
        target: '/api/governance/audit-logs',
        details: decision.error,
        result: 'مرفوض أمنياً',
      });
      res.status(403).json({ error: decision.error });
      return;
    }

    try {
      const maxRows = Math.max(10, Math.min(200, Number(req.query.limit) || 50));
      const all = await store.listCollection<any>('activityLogs');
      const items = [...all]
        .sort((a, b) => String(b.timestamp || b.date || '').localeCompare(String(a.timestamp || a.date || '')))
        .slice(0, maxRows);
      res.json({ ok: true, immutable: true, count: items.length, items });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر جلب سجل العمليات المركزي.' });
    }
  });

  app.get('/api/governance/audit-logs/daily-count', async (req, res) => {
    const authCheck = await verifyAdmin(req);
    if (!authCheck.ok || !authCheck.admin) {
      res.status(authCheck.status || 401).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }
    try {
      const dateStr = String(req.query.date || getLocalDateString()).trim();
      const { startIso, endIso } = getLocalDayTimestampBounds(dateStr);
      const all = await store.listCollection<any>('activityLogs');
      const count = all.filter((l) => {
        const ts = String(l.timestamp || '');
        if (ts && ts >= startIso && ts <= endIso) return true;
        return String(l.date || '') === dateStr;
      }).length;
      res.json({ ok: true, date: dateStr, count });
    } catch {
      res.status(500).json({ error: 'تعذر احتساب عدد سجلات اليوم.' });
    }
  });

  app.get('/api/governance/audit-logs/daily', async (req, res) => {
    const authCheck = await verifyAdmin(req);
    if (!authCheck.ok || !authCheck.admin) {
      res.status(authCheck.status || 401).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }
    const decision = evaluateServerAuthorization({
      admin: authCheck.admin,
      moduleId: 'staff_system',
      capability: 'view_audit_logs',
    });
    if (!decision.allowed) {
      await auditSafe({
        admin: authCheck.admin,
        category: 'الأمان والمصادقة',
        action: 'رفض محاولة استعراض سجل العمليات اليومي',
        target: '/api/governance/audit-logs/daily',
        details: decision.error,
        result: 'مرفوض أمنياً',
      });
      res.status(403).json({ error: decision.error });
      return;
    }

    try {
      const dateStr = String(req.query.date || getLocalDateString()).trim();
      const page = Math.max(1, Number(req.query.page) || 1);
      const pageSize = Math.max(1, Math.min(200, Number(req.query.pageSize) || 50));
      const allMode = String(req.query.all || '') === 'true' || String(req.query.all || '') === '1';
      const searchQ = String(req.query.q || '').trim().toLowerCase();
      const categoryFilter = String(req.query.category || 'all').trim();
      const userFilter = String(req.query.user || 'all').trim();

      const { startIso, endIso } = getLocalDayTimestampBounds(dateStr);
      const all = await store.listCollection<any>('activityLogs');

      const dayLogs = all
        .filter((l) => {
          const ts = String(l.timestamp || '');
          if (ts && ts >= startIso && ts <= endIso) return true;
          return String(l.date || '') === dateStr;
        })
        .sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')));

      const availableUsers = Array.from(
        new Set(dayLogs.map((l) => String(l.adminName || '').trim()).filter(Boolean))
      );

      const filtered = dayLogs.filter((l) => {
        if (categoryFilter && categoryFilter !== 'all' && l.category !== categoryFilter) {
          return false;
        }
        if (userFilter && userFilter !== 'all' && l.adminName !== userFilter) {
          return false;
        }
        if (searchQ) {
          const haystack = [l.adminName, l.action, l.target, l.details, l.category, l.userRole]
            .map((v) => String(v || '').toLowerCase())
            .join(' ');
          if (!haystack.includes(searchQ)) return false;
        }
        return true;
      });

      const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
      const safePage = Math.min(page, totalPages);
      const items = allMode
        ? filtered
        : filtered.slice((safePage - 1) * pageSize, safePage * pageSize);

      res.json({
        ok: true,
        immutable: true,
        date: dateStr,
        dayTotalCount: dayLogs.length,
        filteredTotalCount: filtered.length,
        page: safePage,
        pageSize,
        totalPages,
        availableUsers,
        items,
      });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر جلب سجل العمليات اليومي.' });
    }
  });

  /**
   * Authenticated staff audit event writer (actor identity strictly overwritten from verified session token)
   */
  app.post('/api/governance/audit-events', async (req, res) => {
    const authCheck = await verifyAdmin(req);
    if (!authCheck.ok || !authCheck.admin) {
      res.status(authCheck.status || 401).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const action = String(body.action || '').trim();
    const target = String(body.target || '').trim();
    if (!action || !target) {
      res.status(400).json({ error: 'حقل الحدث والهدف مطلوبان لتسجيل التدقيق.' });
      return;
    }

    const rawResult = body.result;
    const result: 'نجاح' | 'فشل' | 'مرفوض أمنياً' =
      rawResult === 'فشل' || rawResult === 'مرفوض أمنياً' ? rawResult : 'نجاح';

    const entry = await recordServerAuditEvent({
      store,
      admin: authCheck.admin,
      department: typeof body.department === 'string' ? body.department : authCheck.admin.adminRole,
      category: String(body.category || 'المشرفين والإعدادات'),
      action,
      target,
      details: typeof body.details === 'string' ? body.details : undefined,
      previousValue: typeof body.previousValue === 'string' ? body.previousValue : undefined,
      newValue: typeof body.newValue === 'string' ? body.newValue : undefined,
      result,
      severity:
        body.severity === 'critical' || body.severity === 'warning' || body.severity === 'info'
          ? body.severity
          : undefined,
    });

    res.status(201).json({ ok: true, entry });
  });

  /**
   * 4. Saved Report Presets (Authenticated Staff Read/Write + IDOR-Checked Delete)
   */
  app.get('/api/governance/report-presets', async (req, res) => {
    const authCheck = await verifyAdmin(req);
    if (!authCheck.ok || !authCheck.admin) {
      res.status(authCheck.status || 401).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }
    const items = await store.listCollection<SavedReportPreset>('report_presets');
    items.sort((a, b) =>
      String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || ''))
    );
    res.json({ ok: true, items });
  });

  app.post('/api/governance/report-presets', async (req, res) => {
    const authCheck = await verifyAdmin(req);
    if (!authCheck.ok || !authCheck.admin) {
      res.status(authCheck.status || 401).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }

    const body = (req.body || {}) as Partial<SavedReportPreset>;
    const id = String(body.id || `preset_${Date.now()}`).trim();
    const name = String(body.name || '').trim().slice(0, 180);
    if (!name || !body.reportId || !body.filters) {
      res.status(400).json({ error: 'بيانات إعداد التقرير المحفوظ غير مكتملة.' });
      return;
    }

    const nowIso = new Date().toISOString();
    const existing = await store.getDoc<SavedReportPreset>('report_presets', id);
    const isGeneral = authCheck.admin.adminRole === 'الإدارة العامة';
    if (existing && existing.createdById && existing.createdById !== authCheck.admin.uid && !isGeneral) {
      res.status(403).json({ error: 'مرفوض أمنياً: لا يمكنك تعديل إعداد تقرير يخص موظفاً آخر.' });
      return;
    }

    const preset: SavedReportPreset = {
      id,
      name,
      reportId: body.reportId,
      category: body.category || 'pilgrims',
      filters: body.filters,
      createdById: existing?.createdById || authCheck.admin.uid,
      createdBy: existing?.createdBy || authCheck.admin.adminName,
      createdAt: existing?.createdAt || body.createdAt || nowIso,
      updatedAt: nowIso,
    };

    await store.setDoc('report_presets', id, stripUndefinedDeep(preset), { merge: true });
    await auditSafe({
      admin: authCheck.admin,
      category: 'تصدير الكشوفات والتقارير',
      action: 'حفظ إعداد تقرير مخصص (Preset)',
      target: preset.name,
      details: `التقرير: ${preset.reportId} | الأعمدة: ${preset.filters?.selectedColumnKeys?.length || 0}`,
      result: 'نجاح',
    });

    res.json({ ok: true, preset });
  });

  app.delete('/api/governance/report-presets/:id', async (req, res) => {
    const authCheck = await verifyAdmin(req);
    if (!authCheck.ok || !authCheck.admin) {
      res.status(authCheck.status || 401).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }

    const id = String(req.params.id || '').trim();
    if (!id) {
      res.status(400).json({ error: 'معرف الإعداد مطلوب.' });
      return;
    }

    const existing = await store.getDoc<SavedReportPreset>('report_presets', id);
    if (!existing) {
      res.status(404).json({ error: 'إعداد التقرير غير موجود.' });
      return;
    }

    const isGeneral = authCheck.admin.adminRole === 'الإدارة العامة';
    if (existing.createdById && existing.createdById !== authCheck.admin.uid && !isGeneral) {
      await auditSafe({
        admin: authCheck.admin,
        category: 'الأمان والمصادقة',
        action: 'منع حذف إعداد تقرير مخصص لمستخدم آخر (IDOR)',
        target: `${existing.name} (${id})`,
        result: 'مرفوض أمنياً',
      });
      res.status(403).json({ error: 'مرفوض أمنياً: لا يمكنك حذف إعداد تقرير يملكه مشرف آخر.' });
      return;
    }

    await store.deleteDoc('report_presets', id);
    await auditSafe({
      admin: authCheck.admin,
      category: 'تصدير الكشوفات والتقارير',
      action: 'حذف إعداد تقرير محفوظ',
      target: existing.name || id,
      previousValue: id,
      result: 'نجاح',
    });

    res.json({ ok: true, deletedId: id });
  });

  /**
   * 5. Backups, Schedule & Secret-Redacted Server Snapshot (Strictly General Admin Only)
   */
  const requireBackupsAccess = async (
    req: express.Request,
    res: express.Response,
    targetPath: string
  ): Promise<VerifiedAdminContext | null> => {
    const authCheck = await verifyAdmin(req);
    if (!authCheck.ok || !authCheck.admin) {
      res.status(authCheck.status || 401).json({ error: authCheck.error || 'غير مصرح.' });
      return null;
    }
    const user = buildAdminUserFromContext(authCheck.admin);
    if (!canManageBackups(user)) {
      await auditSafe({
        admin: authCheck.admin,
        category: 'الأمان والمصادقة',
        action: 'رفض محاولة وصول إلى النسخ الاحتياطي بدون صلاحية الإدارة العامة',
        target: targetPath,
        result: 'مرفوض أمنياً',
      });
      res.status(403).json({ error: 'تقتصر عمليات النسخ الاحتياطي واختبار الاستعادة على الإدارة العامة فقط.' });
      return null;
    }
    return authCheck.admin;
  };

  app.get('/api/governance/backup-schedule', async (req, res) => {
    const admin = await requireBackupsAccess(req, res, '/api/governance/backup-schedule');
    if (!admin) return;
    try {
      const existing = await store.getDoc<BackupScheduleConfig>('settings', 'backup_schedule');
      res.json({
        ok: true,
        config: {
          ...DEFAULT_SERVER_BACKUP_SCHEDULE,
          ...(existing || {}),
          id: 'backup_schedule',
        },
      });
    } catch {
      res.json({ ok: true, config: DEFAULT_SERVER_BACKUP_SCHEDULE });
    }
  });

  app.put('/api/governance/backup-schedule', async (req, res) => {
    const admin = await requireBackupsAccess(req, res, '/api/governance/backup-schedule');
    if (!admin) return;
    const prev = await store.getDoc<BackupScheduleConfig>('settings', 'backup_schedule');
    const body = (req.body || {}) as Partial<BackupScheduleConfig>;
    const next: BackupScheduleConfig = {
      ...DEFAULT_SERVER_BACKUP_SCHEDULE,
      ...body,
      id: 'backup_schedule',
      retentionCount: Math.max(3, Math.min(50, Number(body.retentionCount ?? prev?.retentionCount ?? 15))),
      preferredHourRiyadh: Math.max(0, Math.min(23, Number(body.preferredHourRiyadh ?? prev?.preferredHourRiyadh ?? 3))),
      updatedAt: new Date().toISOString(),
      updatedBy: admin.adminName,
    };
    await store.setDoc('settings', 'backup_schedule', stripUndefinedDeep(next), { merge: true });
    await auditSafe({
      admin,
      category: 'المشرفين والإعدادات',
      action: 'تحديث جدولة النسخ الاحتياطي الدوري عبر الخادم',
      target: 'إعدادات النسخ الاحتياطي',
      previousValue: prev ? `التكرار: ${prev.frequency} | الاحتفاظ: ${prev.retentionCount}` : undefined,
      newValue: `التكرار: ${next.frequency} | الاحتفاظ: ${next.retentionCount} | مفعّل: ${next.enabled ? 'نعم' : 'لا'}`,
      result: 'نجاح',
    });
    res.json({ ok: true, config: next });
  });

  app.get('/api/governance/backups', async (req, res) => {
    const admin = await requireBackupsAccess(req, res, '/api/governance/backups');
    if (!admin) return;
    const items = await store.listCollection<SystemBackupRecord>('system_backups');
    items.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    res.json({ ok: true, items });
  });

  app.post('/api/governance/backups/snapshot', async (req, res) => {
    const admin = await requireBackupsAccess(req, res, '/api/governance/backups/snapshot');
    if (!admin) return;

    try {
      const seasonYear = String(req.body?.seasonYear || '1448').trim() || '1448';
      const triggerType =
        req.body?.triggerType === 'scheduled' || req.body?.triggerType === 'pre_release'
          ? req.body.triggerType
          : 'manual';
      const notes = String(req.body?.notes || '').trim().slice(0, 500);

      const collectionsData: Record<string, any[]> = {};
      const failedCollections: string[] = [];

      const entries = await Promise.all(
        BACKUP_SNAPSHOT_COLLECTIONS.map(async (colName) => {
          try {
            const docs = await store.listCollection<Record<string, any>>(colName);
            const sanitized =
              colName === 'adminUsers' || colName === 'trusted_devices'
                ? docs.map(sanitizeBackupRecord)
                : docs;
            return [colName, sanitized] as const;
          } catch {
            failedCollections.push(colName);
            return [colName, [] as any[]] as const;
          }
        })
      );

      for (const [colName, rows] of entries) {
        collectionsData[colName] = rows;
      }

      const exportedAt = new Date().toISOString();
      const { bundle, jsonString, sizeBytes } = await buildVerifiedBackupBundle({
        seasonYear,
        collectionsData,
        failedCollections,
        exportedAt,
      });

      const record: SystemBackupRecord = {
        id: bundle.backupId,
        versionLabel: bundle.versionLabel,
        triggerType,
        seasonYear,
        createdAt: bundle.exportedAt,
        createdBy: admin.adminName,
        createdByRole: admin.adminRole,
        totalCollections: bundle.summary.totalCollections,
        totalDocuments: bundle.summary.totalDocuments,
        sizeBytes,
        sha256Checksum: bundle.sha256Checksum,
        collectionCounts: bundle.counts,
        failedCollections: bundle.summary.failedCollections,
        status: bundle.summary.failedCollections.length === 0 ? 'verified' : 'partial',
        notes,
      };

      await store.setDoc('system_backups', record.id, stripUndefinedDeep(record));

      try {
        const schedule =
          (await store.getDoc<BackupScheduleConfig>('settings', 'backup_schedule')) ||
          DEFAULT_SERVER_BACKUP_SCHEDULE;
        const allBackups = await store.listCollection<SystemBackupRecord>('system_backups');
        const excess = selectBackupsToPrune(allBackups, schedule.retentionCount);
        if (excess.length > 0 && triggerType === 'scheduled') {
          await store.setDoc(
            'settings',
            'backup_schedule',
            { lastAutomatedBackupAt: record.createdAt },
            { merge: true }
          );
        }
      } catch {
        // non-blocking schedule touch
      }

      await auditSafe({
        admin,
        category: 'المشرفين والإعدادات',
        action: 'إنشاء نسخة احتياطية موثقة بـ SHA-256 عبر الخادم (مع تنقيح الأسرار)',
        target: `${record.versionLabel} (${record.id})`,
        details: `المجموعات: ${record.totalCollections} | السجلات: ${record.totalDocuments} | البصمة: ${record.sha256Checksum.slice(0, 16)}...`,
        newValue: `SHA-256: ${record.sha256Checksum}`,
        result: record.status === 'verified' ? 'نجاح' : 'فشل',
      });

      const fileName = `qaem-backup-${record.versionLabel}-${seasonYear}.json`;
      res.status(201).json({
        ok: true,
        record,
        bundleJson: jsonString,
        fileName,
      });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر إنشاء النسخة الاحتياطية عبر الخادم.' });
    }
  });

  /**
   * 6. Server-Side Non-Destructive Sandbox Restore Verification (General Admin Only)
   */
  app.post('/api/governance/backups/verify-restore', async (req, res) => {
    const admin = await requireBackupsAccess(req, res, '/api/governance/backups/verify-restore');
    if (!admin) return;

    const bundle = req.body?.bundle;
    if (!bundle || typeof bundle !== 'object') {
      res.status(400).json({ error: 'يرجى إرسال بيانات النسخة الاحتياطية بصيغة JSON صالحة.' });
      return;
    }

    const verification = await runSandboxRestoreVerification(bundle, admin.adminName);
    await auditSafe({
      admin,
      category: 'المشرفين والإعدادات',
      action: 'اختبار استعادة نسخة احتياطية عبر الخادم (Sandbox Dry-Run)',
      target: `${verification.versionLabel} (${verification.backupId})`,
      details: `SHA-256: ${verification.checksumVerified ? 'مطابق' : 'غير مطابق'} | السجلات المختبرة: ${verification.totalRecordsSimulated}`,
      result: verification.overallStatus === 'passed' ? 'نجاح' : 'فشل',
    });

    res.status(verification.overallStatus === 'passed' ? 200 : 422).json({
      ok: verification.overallStatus === 'passed',
      verification,
    });
  });
}
