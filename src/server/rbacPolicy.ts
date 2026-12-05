import type express from 'express';
import type { AdminUser, OfficialAdminRole, Pilgrim } from '../types';
import { normalizeOfficialRole } from '../utils/rbac';
import { verifyAdminRequest, type VerifiedAdminContext } from './firestoreRest';
import { recordServerAuditEvent } from './governanceApi';

/**
 * Centralized Server-Side RBAC Policy Matrix for All 5 Official Roles:
 * 1. الإدارة العامة
 * 2. الإشراف المكتبي
 * 3. الإشراف المالي
 * 4. الإشراف الثقافي
 * 5. الإشراف الديني
 *
 * Every protected API endpoint enforces identity + session validity + role +
 * explicit action permission + field/data scope strictly on the server.
 */

export type PolicyDomain =
  | 'pilgrims'
  | 'finance'
  | 'packages'
  | 'announcements'
  | 'settings'
  | 'staff'
  | 'crm'
  | 'gifts'
  | 'notifications'
  | 'operations_catalog'
  | 'feedback'
  | 'audit'
  | 'religious_guidance'
  | 'cultural_programs';

export type PolicyAction =
  | 'view'
  | 'create'
  | 'edit'
  | 'delete'
  | 'delete_permanent'
  | 'approve'
  | 'dispatch'
  | 'manage'
  | 'internal_note';

export const FIVE_ROLE_RBAC_MATRIX: Record<
  OfficialAdminRole,
  Record<PolicyDomain, readonly PolicyAction[]>
> = {
  'الإدارة العامة': {
    pilgrims: ['view', 'create', 'edit', 'delete', 'delete_permanent', 'approve', 'manage'],
    finance: ['view', 'create', 'edit', 'delete', 'approve', 'manage'],
    packages: ['view', 'create', 'edit', 'delete', 'manage'],
    announcements: ['view', 'create', 'edit', 'delete', 'manage'],
    settings: ['view', 'edit', 'manage'],
    staff: ['view', 'create', 'edit', 'delete', 'manage'],
    crm: ['view', 'create', 'edit', 'approve', 'internal_note', 'manage'],
    gifts: ['view', 'create', 'edit', 'approve', 'manage'],
    notifications: ['view', 'create', 'dispatch', 'manage'],
    operations_catalog: ['view', 'create', 'edit', 'delete', 'manage'],
    feedback: ['view', 'manage'],
    audit: ['view', 'manage'],
    religious_guidance: ['view', 'create', 'edit', 'delete', 'manage'],
    cultural_programs: ['view', 'create', 'edit', 'delete', 'manage'],
  },
  'الإشراف المكتبي': {
    pilgrims: ['view', 'create', 'edit', 'delete', 'approve'],
    finance: [],
    packages: ['view'],
    announcements: ['view'],
    settings: ['view'],
    staff: [],
    crm: ['view', 'create', 'edit', 'approve', 'internal_note'],
    gifts: ['view', 'create', 'edit', 'approve'],
    notifications: ['view', 'create', 'dispatch'],
    operations_catalog: ['view', 'create', 'edit', 'delete'],
    feedback: ['view'],
    audit: [],
    religious_guidance: [],
    cultural_programs: [],
  },
  'الإشراف المالي': {
    pilgrims: ['view'],
    finance: ['view', 'create', 'edit', 'approve'],
    packages: ['view'],
    announcements: ['view'],
    settings: [],
    staff: [],
    crm: ['view', 'create', 'edit', 'internal_note'],
    gifts: ['view'],
    notifications: ['view'],
    operations_catalog: ['view'],
    feedback: [],
    audit: [],
    religious_guidance: [],
    cultural_programs: [],
  },
  'الإشراف الثقافي': {
    pilgrims: ['view'],
    finance: [],
    packages: ['view'],
    announcements: ['view', 'create', 'edit'],
    settings: [],
    staff: [],
    crm: ['view', 'create', 'edit', 'internal_note'],
    gifts: ['view'],
    notifications: ['view', 'create', 'dispatch'],
    operations_catalog: ['view'],
    feedback: ['view'],
    audit: [],
    religious_guidance: [],
    cultural_programs: ['view', 'create', 'edit', 'delete'],
  },
  'الإشراف الديني': {
    pilgrims: ['view'],
    finance: [],
    packages: ['view'],
    announcements: ['view', 'create', 'edit'],
    settings: [],
    staff: [],
    crm: ['view', 'create', 'edit', 'internal_note'],
    gifts: ['view'],
    notifications: ['view'],
    operations_catalog: ['view'],
    feedback: ['view'],
    audit: [],
    religious_guidance: ['view', 'create', 'edit', 'delete', 'manage'],
    cultural_programs: [],
  },
};

export const FINANCIAL_PILGRIM_FIELDS = new Set<string>([
  'paidAmount',
  'totalAmount',
  'discountAmount',
  'remainingAmount',
  'paymentReceived',
  'paymentApprovedByAdmin',
  'paymentApprovedAt',
  'paymentApprovedBy',
  'paymentInstallments',
  'paymentMethod',
  'paymentDate',
  'paymentReference',
  'paymentStatus',
  'financialNotes',
  'bankName',
  'bankAccountName',
  'iban',
  'refundAmount',
  'refundStatus',
  'refundNotes',
  'receiptUrl',
  'receiptUploadedAt',
]);

export const OPERATIONAL_AND_PERSONAL_PILGRIM_FIELDS = new Set<string>([
  'firstName',
  'secondName',
  'thirdName',
  'lastName',
  'name',
  'englishFullName',
  'nationalId',
  'nationalIdImage',
  'idIssueDate',
  'idIssueDateHijri',
  'idExpiryDate',
  'idExpiryDateHijri',
  'birthDate',
  'birthDateHijri',
  'nationality',
  'gender',
  'mobile',
  'whatsapp',
  'email',
  'city',
  'address',
  'emergencyContactName',
  'emergencyContactPhone',
  'selectedPackage',
  'packageType',
  'transport',
  'hajjType',
  'seasonYear',
  'hajjYear',
  'season',
  'status',
  'statusNotes',
  'rejectionReason',
  'documentsReceived',
  'vaccinationCompleted',
  'vaccinationDate',
  'vaccinationNotes',
  'paymentDeclaredByPilgrim',
  'paymentDeclaredDate',
  'hasChronicDisease',
  'chronicDiseaseDetails',
  'bloodType',
  'specialNeeds',
  'medicalNotes',
  'currentMarji',
  'customMarji',
  'hasMahram',
  'mahramDetails',
  'companions',
  'madinahPrivateRoomRequested',
  'madinahPrivateRoomNote',
  'groupNumber',
  'groupName',
  'assignedSupervisorId',
  'assignedSupervisorName',
  'busId',
  'busNumber',
  'busSeat',
  'busAssemblyPoint',
  'busDepartureTime',
  'flightId',
  'flightAirline',
  'flightNumberOutbound',
  'flightNumberReturn',
  'flightTicketNumber',
  'flightSeatNumber',
  'hotelMakkahName',
  'hotelMadinahName',
  'roomNumber',
  'roomNumberMakkah',
  'roomNumberMadinah',
  'roomNumberMina',
  'roomCheckInDate',
  'roomCheckOutDate',
  'makkahRoomLockId',
  'madinahRoomLockId',
  'isDeleted',
  'deletedAt',
  'deletedBy',
  'notes',
  'adminNotes',
  'customFields',
  'registrationReference',
  'membershipNumber',
  'pilgrimSequenceNumber',
]);

export function resolveEffectiveRole(admin: VerifiedAdminContext): OfficialAdminRole {
  if (admin.adminUser?.isSuperAdminOwner || admin.uid === 'usr-1') {
    return 'الإدارة العامة';
  }
  return normalizeOfficialRole(admin.adminRole);
}

/**
 * Checks whether the verified admin has permission for `(domain, action)`.
 * Respects explicit `false` overrides in `detailedPermissions` so restricted accounts
 * cannot elevate privileges silently.
 */
export function canAdminPerformPolicyAction(
  admin: VerifiedAdminContext,
  domain: PolicyDomain,
  action: PolicyAction
): { allowed: boolean; role: OfficialAdminRole; error?: string } {
  const role = resolveEffectiveRole(admin);
  if (role === 'الإدارة العامة') {
    return { allowed: true, role };
  }

  const user = admin.adminUser;
  if (user?.status === 'suspended') {
    return {
      allowed: false,
      role,
      error: 'تم تعليق صلاحيات هذا الحساب الإداري.',
    };
  }

  // Respect explicit `false` override on matching detailedPermissions module
  const dp = user?.detailedPermissions;
  const moduleMap: Partial<Record<PolicyDomain, keyof NonNullable<AdminUser['detailedPermissions']>>> = {
    pilgrims: 'pilgrims',
    finance: 'finance',
    packages: 'packages',
    announcements: 'cultural',
    gifts: 'gifts_kit',
    operations_catalog: 'housing_transport',
    staff: 'staff_system',
    settings: 'staff_system',
    audit: 'staff_system',
    religious_guidance: 'religious',
    cultural_programs: 'cultural',
  };
  const mappedMod = moduleMap[domain];
  if (dp && mappedMod && dp[mappedMod]) {
    const modPerms = dp[mappedMod];
    if (action === 'view' && modPerms.view === false) {
      return { allowed: false, role, error: `تم تقييد صلاحية المشاهدة لهذا الحساب في قسم (${domain}).` };
    }
    if (action === 'create' && modPerms.create === false) {
      return { allowed: false, role, error: `تم تقييد صلاحية الإضافة لهذا الحساب في قسم (${domain}).` };
    }
    if (action === 'edit' && modPerms.edit === false) {
      return { allowed: false, role, error: `تم تقييد صلاحية التعديل لهذا الحساب في قسم (${domain}).` };
    }
    if ((action === 'delete' || action === 'delete_permanent') && modPerms.delete === false) {
      return { allowed: false, role, error: `تم تقييد صلاحية الحذف لهذا الحساب في قسم (${domain}).` };
    }
    if (action === 'approve' && modPerms.approve === false) {
      return { allowed: false, role, error: `تم تقييد صلاحية الاعتماد لهذا الحساب في قسم (${domain}).` };
    }
  }

  const allowedActions = FIVE_ROLE_RBAC_MATRIX[role]?.[domain] || [];
  if (allowedActions.includes(action)) {
    return { allowed: true, role };
  }

  return {
    allowed: false,
    role,
    error: `مرفوض أمنياً: دورك الوظيفي (${role}) لا يملك صلاحية (${action}) على مورد (${domain}).`,
  };
}

export const evaluateRolePermission = canAdminPerformPolicyAction;

/**
 * Validates field-level scope when patching a pilgrim record:
 * - الإدارة العامة: all valid fields allowed.
 * - الإشراف المكتبي: operational/personal fields allowed; financial amounts/approvals FORBIDDEN (403).
 * - الإشراف المالي: ONLY financial fields (+ payment-related status) allowed; personal/housing/transport FORBIDDEN (403).
 * - الإشراف الثقافي / الديني: ALL pilgrim mutations FORBIDDEN (403).
 */
export function validatePilgrimPatchScope(
  admin: VerifiedAdminContext,
  patch: Record<string, unknown>,
  previous?: Partial<Pilgrim> | null
): { allowed: boolean; forbiddenFields: string[]; error?: string } {
  const role = resolveEffectiveRole(admin);
  if (role === 'الإدارة العامة') {
    return { allowed: true, forbiddenFields: [] };
  }

  const metadataKeys = new Set(['id', '_version', 'updatedAt', 'updatedAtIso', 'createdAt']);
  const changedKeys = Object.keys(patch).filter((k) => {
    if (metadataKeys.has(k) || patch[k] === undefined) return false;
    if (!previous) return true;
    try {
      return JSON.stringify((previous as any)[k]) !== JSON.stringify(patch[k]);
    } catch {
      return (previous as any)[k] !== patch[k];
    }
  });

  if (changedKeys.length === 0) {
    return { allowed: true, forbiddenFields: [] };
  }

  if (role === 'الإشراف المالي') {
    const allowedForFinance = new Set([...FINANCIAL_PILGRIM_FIELDS, 'status', 'statusNotes']);
    const forbidden = changedKeys.filter((k) => !allowedForFinance.has(k));
    if (forbidden.length > 0) {
      return {
        allowed: false,
        forbiddenFields: forbidden,
        error: `دور الإشراف المالي مخوّل بتعديل الحقول المالية فقط؛ غير مصرح بتعديل: ${forbidden.join('، ')}.`,
      };
    }
    return { allowed: true, forbiddenFields: [] };
  }

  if (role === 'الإشراف المكتبي') {
    const forbidden = changedKeys.filter(
      (k) => FINANCIAL_PILGRIM_FIELDS.has(k) && k !== 'bankName' && k !== 'bankAccountName' && k !== 'iban'
    );
    if (forbidden.length > 0) {
      return {
        allowed: false,
        forbiddenFields: forbidden,
        error: `دور الإشراف المكتبي لا يملك صلاحية تعديل المبالغ أو الاعتماد المالي (${forbidden.join('، ')}).`,
      };
    }
    return { allowed: true, forbiddenFields: [] };
  }

  return {
    allowed: false,
    forbiddenFields: changedKeys,
    error: `دورك الوظيفي (${role}) لا يملك صلاحية تعديل سجلات الحجاج.`,
  };
}

/**
 * Redacts sensitive pilgrim financial/banking fields for roles that do not have financial scope
 * (e.g., Cultural and Religious roles only need guidance/logistics fields).
 */
export function redactPilgrimForRole(pilgrim: Pilgrim, role: OfficialAdminRole): Pilgrim {
  if (role === 'الإدارة العامة' || role === 'الإشراف المالي' || role === 'الإشراف المكتبي') {
    return pilgrim;
  }
  const clone: Record<string, any> = { ...pilgrim };
  delete clone.iban;
  delete clone.bankAccountName;
  delete clone.bankName;
  delete clone.paidAmount;
  delete clone.totalAmount;
  delete clone.discountAmount;
  delete clone.paymentInstallments;
  delete clone.financialNotes;
  delete clone.receiptUrl;
  return clone as Pilgrim;
}

export type AdminVerifierFn = (
  req: express.Request
) => Promise<{ ok: boolean; admin?: VerifiedAdminContext; status?: number; error?: string }>;

export function createDefaultAdminVerifier(): AdminVerifierFn {
  return async (req: express.Request) => {
    const check = await verifyAdminRequest(req, { requireSignedToken: true });
    return {
      ok: check.authorized,
      admin: check.admin,
      status: check.status,
      error: check.error,
    };
  };
}

export async function enforceServerPolicy(params: {
  req: express.Request;
  res: express.Response;
  verifyAdmin: AdminVerifierFn;
  domain: PolicyDomain;
  action: PolicyAction;
  targetLabel: string;
  skipRemoteAudit?: boolean;
}): Promise<VerifiedAdminContext | null> {
  const auth = await params.verifyAdmin(params.req);
  if (!auth.ok || !auth.admin) {
    params.res.status(auth.status || 401).json({
      error: auth.error || 'يلزم تسجيل الدخول بجلسة موثقة من الخادم.',
    });
    return null;
  }

  const check = canAdminPerformPolicyAction(auth.admin, params.domain, params.action);
  if (!check.allowed) {
    if (!params.skipRemoteAudit) {
      void recordServerAuditEvent({
        admin: auth.admin,
        category: 'الأمان والمصادقة',
        action: `رفض عملية غير مصرح بها (${params.domain}:${params.action})`,
        target: params.targetLabel,
        details: check.error,
        result: 'مرفوض أمنياً',
      });
    }
    params.res.status(403).json({ error: check.error });
    return null;
  }

  return auth.admin;
}
