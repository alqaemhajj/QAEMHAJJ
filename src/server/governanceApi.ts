import crypto from 'crypto';
import type express from 'express';
import { collection, doc, getDocs, limit, orderBy, query, setDoc } from 'firebase/firestore';
import { db } from '../lib/firebase';
import type { AdminUser, PermissionModuleId } from '../types';
import {
  canManageBackups,
  canPerformGovernanceCapability,
  GOVERNANCE_CAPABILITY_LABELS,
  OFFICIAL_ADMIN_ROLES,
  getDefaultDetailedPermissionsForRole,
  type SeparatedGovernanceCapability,
} from '../utils/rbac';
import { runSandboxRestoreVerification } from '../utils/backupIntegrityEngine';
import { verifyAdminRequest, type VerifiedAdminContext } from './firestoreRest';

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
}) {
  try {
    const now = new Date();
    const id = `srvlog_${now.getTime()}_${crypto.randomBytes(3).toString('hex')}`;
    const dateStr = now.toISOString().slice(0, 10);
    await setDoc(doc(db, 'activityLogs', id), {
      id,
      timestamp: now.toISOString(),
      date: dateStr,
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
      severity: params.result === 'مرفوض أمنياً' ? 'critical' : params.result === 'فشل' ? 'warning' : 'info',
    });
  } catch {
    // Non-blocking audit record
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

export function registerGovernanceRoutes(app: express.Express) {
  /**
   * 1. Server-Side Capability Authorization Gate
   * Verifies signed session token + role capability before sensitive exports, approvals, user edits, or audit reads.
   */
  app.post('/api/governance/authorize', async (req, res) => {
    const authCheck = await verifyAdminRequest(req, { requireSignedToken: true });
    if (!authCheck.authorized || !authCheck.admin) {
      await recordServerAuditEvent({
        admin: null,
        category: 'الأمان والمصادقة',
        action: 'رفض محاولة وصول غير موثقة إلى بوابة التحقق من الصلاحيات',
        target: String(req.body?.resourceLabel || req.body?.moduleId || '/api/governance/authorize'),
        details: authCheck.error || 'رمز جلسة مفقود أو غير صالح',
        result: 'مرفوض أمنياً',
      });
      res.status(authCheck.status).json({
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
      await recordServerAuditEvent({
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
    const authCheck = await verifyAdminRequest(req, { requireSignedToken: true });
    if (!authCheck.authorized || !authCheck.admin) {
      res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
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
   * 3. Server-Gated Immutable Audit Logs Read Endpoint
   * Enforces `view_audit_logs` strictly on the server.
   */
  app.get('/api/governance/audit-logs', async (req, res) => {
    const authCheck = await verifyAdminRequest(req, { requireSignedToken: true });
    if (!authCheck.authorized || !authCheck.admin) {
      res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }
    const decision = evaluateServerAuthorization({
      admin: authCheck.admin,
      moduleId: 'staff_system',
      capability: 'view_audit_logs',
    });
    if (!decision.allowed) {
      await recordServerAuditEvent({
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
      const snap = await getDocs(
        query(collection(db, 'activityLogs'), orderBy('timestamp', 'desc'), limit(maxRows))
      );
      const items = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      res.json({ ok: true, immutable: true, count: items.length, items });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر جلب سجل العمليات المركزي.' });
    }
  });

  /**
   * 4. Server-Side Non-Destructive Sandbox Restore Verification
   * Strictly restricted to General Admin (`canManageBackups`), NEVER mutates production collections.
   */
  app.post('/api/governance/backups/verify-restore', async (req, res) => {
    const authCheck = await verifyAdminRequest(req, { requireSignedToken: true });
    if (!authCheck.authorized || !authCheck.admin) {
      res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }
    const user = buildAdminUserFromContext(authCheck.admin);
    if (!canManageBackups(user)) {
      await recordServerAuditEvent({
        admin: authCheck.admin,
        category: 'الأمان والمصادقة',
        action: 'رفض محاولة اختبار استعادة نسخة احتياطية بدون صلاحية الإدارة العامة',
        target: '/api/governance/backups/verify-restore',
        result: 'مرفوض أمنياً',
      });
      res.status(403).json({ error: 'تقتصر عمليات النسخ الاحتياطي واختبار الاستعادة على الإدارة العامة فقط.' });
      return;
    }

    const bundle = req.body?.bundle;
    if (!bundle || typeof bundle !== 'object') {
      res.status(400).json({ error: 'يرجى إرسال بيانات النسخة الاحتياطية بصيغة JSON صالحة.' });
      return;
    }

    const verification = await runSandboxRestoreVerification(bundle, authCheck.admin.adminName);
    await recordServerAuditEvent({
      admin: authCheck.admin,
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
