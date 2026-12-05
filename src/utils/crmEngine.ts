import type { Pilgrim } from '../types';
import type {
  CrmCategoryConfig,
  CrmDepartment,
  CrmMetricsSnapshot,
  CrmSettingsConfig,
  CrmSlaEvaluation,
  CrmSlaRule,
  CrmTicket,
  CrmTicketAttachment,
  CrmTicketMessage,
  CrmTicketPriority,
  CrmTicketStatus,
  CrmTransferRecord,
} from '../types/crm';
import { CRM_DEPARTMENTS_LIST } from '../types/crm';
import {
  resolvePilgrimFileNumber,
  resolvePilgrimFullName,
  resolvePilgrimSeasonYear,
} from './pilgrimJourneyEngine';

export const DEFAULT_CRM_CATEGORIES: CrmCategoryConfig[] = [
  { id: 'cat_general', name: 'استفسار عام', defaultDepartment: 'مركز خدمة الحجاج', isActive: true, order: 1 },
  { id: 'cat_booking', name: 'استفسار عن الحجز', defaultDepartment: 'الإشراف المكتبي', isActive: true, order: 2 },
  { id: 'cat_finance', name: 'استفسار مالي', defaultDepartment: 'الإشراف المالي', isActive: true, order: 3 },
  { id: 'cat_profile_edit', name: 'طلب تعديل بيانات', defaultDepartment: 'الإشراف المكتبي', isActive: true, order: 4 },
  { id: 'cat_ticket', name: 'طلب متعلق بالتذكرة', defaultDepartment: 'مسؤول الطيران', isActive: true, order: 5 },
  { id: 'cat_housing', name: 'طلب متعلق بالسكن', defaultDepartment: 'مسؤول السكن', isActive: true, order: 6 },
  { id: 'cat_transport', name: 'طلب متعلق بالنقل', defaultDepartment: 'مسؤول النقل والحافلات', isActive: true, order: 7 },
  { id: 'cat_assistance', name: 'طلب مساعدة', defaultDepartment: 'مركز خدمة الحجاج', isActive: true, order: 8 },
  { id: 'cat_complaint', name: 'شكوى', defaultDepartment: 'الإدارة العامة', isActive: true, isComplaint: true, order: 9 },
  { id: 'cat_suggestion', name: 'اقتراح', defaultDepartment: 'الإدارة العامة', isActive: true, order: 10 },
  { id: 'cat_supervisor', name: 'طلب التواصل مع المشرف', defaultDepartment: 'الإشراف المكتبي', isActive: true, order: 11 },
];

export function createDefaultCrmConfig(updatedBy = 'النظام'): CrmSettingsConfig {
  return {
    id: 'crm_config',
    categories: DEFAULT_CRM_CATEGORIES.map((c) => ({ ...c })),
    // SLA starts disabled until management explicitly defines & approves target hours
    slaEnabled: false,
    slaRules: [],
    updatedAt: new Date().toISOString(),
    updatedBy,
  };
}

export function isSafeAttachmentUrl(url: string): boolean {
  const trimmed = String(url || '').trim();
  if (!trimmed || trimmed.length > 2048) return false;
  if (/[\x00-\x1f\x7f\s]/.test(trimmed)) return false;
  // Allow authenticated internal CRM media references without path traversal
  if (trimmed.startsWith('/api/media/') && !trimmed.includes('..')) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function generateUniqueTicketNumber(seasonYear: string, existingTickets: CrmTicket[] = []): string {
  const cleanYear = String(seasonYear || '1448').replace(/[^\d]/g, '').slice(0, 4) || '1448';
  const existingSet = new Set(existingTickets.map((t) => t.ticketNumber));
  let seq = 1001 + existingTickets.length;
  let candidate = `SRV-${cleanYear}-${seq}`;
  while (existingSet.has(candidate)) {
    seq += 1;
    candidate = `SRV-${cleanYear}-${seq}`;
  }
  return candidate;
}

export function resolveLinkedPilgrim(
  pilgrims: Pilgrim[],
  query: { pilgrimId?: string; nationalId?: string; fileNumber?: string }
): Pilgrim | null {
  if (!pilgrims || pilgrims.length === 0) return null;
  if (query.pilgrimId) {
    const byId = pilgrims.find((p) => p.id === query.pilgrimId);
    if (byId) return byId;
  }
  const cleanNat = String(query.nationalId || '').trim();
  if (cleanNat) {
    const byNat = pilgrims.find((p) => !p.isDeleted && String(p.nationalId || '').trim() === cleanNat);
    if (byNat) return byNat;
  }
  const cleanFile = String(query.fileNumber || '').trim().toLowerCase();
  if (cleanFile) {
    const byFile = pilgrims.find((p) => {
      if (p.isDeleted) return false;
      const fNum = resolvePilgrimFileNumber(p).toLowerCase();
      const ref = String(p.registrationReference || '').trim().toLowerCase();
      return fNum === cleanFile || ref === cleanFile;
    });
    if (byFile) return byFile;
  }
  return null;
}

export function resolveApprovedSlaRule(
  config: CrmSettingsConfig | null | undefined,
  categoryId: string,
  priority: CrmTicketPriority
): CrmSlaRule | null {
  if (!config || !config.slaEnabled) return null;
  const approvedRules = (config.slaRules || []).filter(
    (r) =>
      r.approvedByAdmin &&
      Number.isFinite(r.responseTargetHours) &&
      r.responseTargetHours > 0 &&
      Number.isFinite(r.resolutionTargetHours) &&
      r.resolutionTargetHours > 0
  );
  // Exact category + priority match first, then wildcard 'all' + priority
  return (
    approvedRules.find((r) => r.categoryId === categoryId && r.priority === priority) ||
    approvedRules.find((r) => r.categoryId === 'all' && r.priority === priority) ||
    null
  );
}

export function evaluateTicketSla(
  ticket: CrmTicket,
  config?: CrmSettingsConfig | null,
  now: Date = new Date()
): CrmSlaEvaluation {
  const createdMs = Date.parse(ticket.createdAt);
  const nowMs = now.getTime();
  const elapsedHours = Number.isNaN(createdMs) ? 0 : Math.max(0, (nowMs - createdMs) / (1000 * 60 * 60));

  // If management explicitly disabled SLA in config, do NOT enforce SLA
  if (config && config.slaEnabled === false) {
    return {
      hasApprovedSla: false,
      responseTargetHours: null,
      resolutionTargetHours: null,
      responseBreached: false,
      resolutionBreached: false,
      isOverdue: false,
      elapsedHours,
    };
  }

  const liveRule = resolveApprovedSlaRule(config, ticket.categoryId, ticket.priority);
  const hasApprovedSla = Boolean(
    (ticket.slaPolicyApproved && ticket.slaResponseTargetHours && ticket.slaResolutionTargetHours) ||
      liveRule
  );

  if (!hasApprovedSla) {
    return {
      hasApprovedSla: false,
      responseTargetHours: null,
      resolutionTargetHours: null,
      responseBreached: false,
      resolutionBreached: false,
      isOverdue: false,
      elapsedHours,
    };
  }

  const responseTargetHours =
    (ticket.slaPolicyApproved && ticket.slaResponseTargetHours) || liveRule?.responseTargetHours || null;
  const resolutionTargetHours =
    (ticket.slaPolicyApproved && ticket.slaResolutionTargetHours) || liveRule?.resolutionTargetHours || null;

  const isTerminal = ticket.status === 'تم الحل' || ticket.status === 'مغلق';

  const firstResponseMs = ticket.firstResponseAt ? Date.parse(ticket.firstResponseAt) : NaN;
  const responseElapsed = !Number.isNaN(firstResponseMs) && !Number.isNaN(createdMs)
    ? Math.max(0, (firstResponseMs - createdMs) / (1000 * 60 * 60))
    : elapsedHours;

  const resolvedMs = isTerminal && ticket.resolvedAt ? Date.parse(ticket.resolvedAt) : NaN;
  const resolutionElapsed = !Number.isNaN(resolvedMs) && !Number.isNaN(createdMs)
    ? Math.max(0, (resolvedMs - createdMs) / (1000 * 60 * 60))
    : elapsedHours;

  const responseBreached =
    responseTargetHours !== null &&
    !ticket.firstResponseAt &&
    !isTerminal &&
    responseElapsed > responseTargetHours;

  const resolutionBreached =
    resolutionTargetHours !== null &&
    !isTerminal &&
    resolutionElapsed > resolutionTargetHours;

  const isOverdue = responseBreached || resolutionBreached;

  let overdueLabel: string | undefined;
  if (resolutionBreached && resolutionTargetHours !== null) {
    const excess = Math.max(0.5, resolutionElapsed - resolutionTargetHours);
    overdueLabel = `تجاوز مدة الحل بـ ${formatDurationHours(excess)}`;
  } else if (responseBreached && responseTargetHours !== null) {
    const excess = Math.max(0.5, responseElapsed - responseTargetHours);
    overdueLabel = `تجاوز مدة الاستجابة بـ ${formatDurationHours(excess)}`;
  }

  return {
    hasApprovedSla: true,
    responseTargetHours,
    resolutionTargetHours,
    responseBreached,
    resolutionBreached,
    isOverdue,
    overdueLabel,
    elapsedHours,
  };
}

export function formatDurationHours(hours: number | null): string {
  if (hours === null || !Number.isFinite(hours)) return 'غير متوفر بعد';
  if (hours < 1) {
    const mins = Math.max(1, Math.round(hours * 60));
    return `${mins} دقيقة`;
  }
  if (hours < 24) {
    return `${hours.toFixed(1)} ساعة`;
  }
  return `${(hours / 24).toFixed(1)} يوم`;
}

export function buildNewCrmTicket(params: {
  pilgrim?: Pilgrim | null;
  pilgrimNationalId?: string;
  pilgrimName?: string;
  pilgrimFileNumber?: string;
  pilgrimMobile?: string;
  category: CrmCategoryConfig;
  subject: string;
  description: string;
  priority: CrmTicketPriority;
  department?: CrmDepartment;
  assignedToId?: string;
  assignedToName?: string;
  attachments?: CrmTicketAttachment[];
  createdByType: 'pilgrim' | 'staff';
  createdByName: string;
  existingTickets: CrmTicket[];
  config?: CrmSettingsConfig | null;
  now?: Date;
}): CrmTicket {
  const nowIso = (params.now || new Date()).toISOString();
  const seasonYear = params.pilgrim ? resolvePilgrimSeasonYear(params.pilgrim) : '1448';
  const ticketNumber = generateUniqueTicketNumber(seasonYear, params.existingTickets);
  const safeAttachments = (params.attachments || []).filter((a) => isSafeAttachmentUrl(a.url));
  const slaRule = resolveApprovedSlaRule(params.config, params.category.id, params.priority);

  const pilgrimName = params.pilgrim
    ? resolvePilgrimFullName(params.pilgrim)
    : String(params.pilgrimName || 'حاج غير مرتبط').trim();
  const pilgrimNationalId = params.pilgrim
    ? String(params.pilgrim.nationalId || '').trim()
    : String(params.pilgrimNationalId || '').trim();
  const pilgrimFileNumber = params.pilgrim
    ? resolvePilgrimFileNumber(params.pilgrim)
    : String(params.pilgrimFileNumber || 'غير مرتبط').trim();

  const initialMessage: CrmTicketMessage = {
    id: `msg_${Date.now()}_init`,
    senderType: params.createdByType,
    senderName: params.createdByName,
    senderRole: params.createdByType === 'pilgrim' ? 'الحاج' : 'موظف خدمة الحجاج',
    body: params.description.trim(),
    attachments: safeAttachments.length > 0 ? safeAttachments : undefined,
    isInternalNote: false,
    createdAt: nowIso,
  };

  return {
    id: `crm_${ticketNumber.replace(/[^a-zA-Z0-9_-]/g, '_')}_${Date.now().toString(36)}`,
    ticketNumber,
    pilgrimId: params.pilgrim?.id,
    pilgrimNationalId,
    pilgrimName,
    pilgrimFileNumber,
    pilgrimMobile: params.pilgrim?.mobile || params.pilgrimMobile,
    seasonYear,
    categoryId: params.category.id,
    categoryName: params.category.name,
    subject: params.subject.trim().slice(0, 240),
    description: params.description.trim().slice(0, 4000),
    priority: params.priority,
    department: params.department || params.category.defaultDepartment || 'مركز خدمة الحجاج',
    assignedToId: params.assignedToId,
    assignedToName: params.assignedToName,
    status: 'جديد',
    attachments: safeAttachments,
    messages: [initialMessage],
    transferHistory: [],
    editHistory: [],
    slaResponseTargetHours: slaRule ? slaRule.responseTargetHours : null,
    slaResolutionTargetHours: slaRule ? slaRule.resolutionTargetHours : null,
    slaPolicyApproved: Boolean(slaRule),
    reopenCount: 0,
    version: 1,
    createdByType: params.createdByType,
    createdByName: params.createdByName,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

/**
 * Append-only message helper: NEVER replaces previous replies in the conversation.
 */
export function appendMessageToTicket(
  ticket: CrmTicket,
  message: Omit<CrmTicketMessage, 'id' | 'createdAt'>,
  now: Date = new Date()
): CrmTicket {
  const trimmedBody = String(message.body || '').trim();
  if (!trimmedBody) {
    throw new Error('لا يمكن إرسال رد فارغ.');
  }
  const nowIso = now.toISOString();
  const safeAttachments = (message.attachments || []).filter((a) => isSafeAttachmentUrl(a.url));
  const nextMessage: CrmTicketMessage = {
    ...message,
    id: `msg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    body: trimmedBody.slice(0, 3000),
    attachments: safeAttachments.length > 0 ? safeAttachments : undefined,
    isInternalNote: message.senderType === 'pilgrim' ? false : Boolean(message.isInternalNote),
    createdAt: nowIso,
  };

  const isFirstPublicStaffReply =
    message.senderType === 'staff' && !nextMessage.isInternalNote && !ticket.firstResponseAt;

  let nextStatus: CrmTicketStatus = ticket.status;
  if (message.senderType === 'staff' && !nextMessage.isInternalNote && ticket.status === 'جديد') {
    nextStatus = 'قيد المعالجة';
  } else if (message.senderType === 'pilgrim' && ticket.status === 'بانتظار معلومات من الحاج') {
    nextStatus = 'قيد المعالجة';
  }

  return {
    ...ticket,
    status: nextStatus,
    firstResponseAt: isFirstPublicStaffReply ? nowIso : ticket.firstResponseAt,
    attachments: [...(ticket.attachments || []), ...safeAttachments],
    messages: [...(ticket.messages || []), nextMessage],
    version: (ticket.version || 1) + 1,
    updatedAt: nowIso,
  };
}

/**
 * Department transfer builder: requires non-empty reason, records actor, timestamp, and appends system trace.
 */
export function transferTicketToDepartment(
  ticket: CrmTicket,
  params: {
    toDepartment: CrmDepartment;
    toAssigneeId?: string;
    toAssigneeName?: string;
    transferredBy: string;
    reason: string;
    now?: Date;
  }
): CrmTicket {
  const cleanReason = String(params.reason || '').trim();
  if (!cleanReason) {
    throw new Error('يجب إدخال سبب التحويل قبل تحويل الطلب إلى قسم آخر.');
  }
  if (!CRM_DEPARTMENTS_LIST.includes(params.toDepartment)) {
    throw new Error('القسم المستهدف للتحويل غير معتمد.');
  }
  const nowIso = (params.now || new Date()).toISOString();
  const transferRecord: CrmTransferRecord = {
    id: `tr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
    fromDepartment: ticket.department,
    toDepartment: params.toDepartment,
    fromAssignee: ticket.assignedToName,
    toAssignee: params.toAssigneeName,
    transferredBy: params.transferredBy,
    reason: cleanReason.slice(0, 800),
    transferredAt: nowIso,
  };

  const systemMsg: CrmTicketMessage = {
    id: `msg_tr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
    senderType: 'system',
    senderName: params.transferredBy,
    senderRole: 'تحويل إداري',
    body: `تم تحويل الطلب من «${ticket.department}» إلى «${params.toDepartment}»${
      params.toAssigneeName ? ` (المسؤول: ${params.toAssigneeName})` : ''
    }. السبب: ${transferRecord.reason}`,
    isInternalNote: false,
    createdAt: nowIso,
  };

  return {
    ...ticket,
    department: params.toDepartment,
    assignedToId: params.toAssigneeId ?? ticket.assignedToId,
    assignedToName: params.toAssigneeName ?? ticket.assignedToName,
    status: 'محول إلى قسم آخر',
    transferHistory: [...(ticket.transferHistory || []), transferRecord],
    messages: [...(ticket.messages || []), systemMsg],
    version: (ticket.version || 1) + 1,
    updatedAt: nowIso,
  };
}

/**
 * Controlled ticket update & lifecycle transition (including closing & reopening with full audit).
 */
export function applyTicketStatusAndMetaUpdate(
  ticket: CrmTicket,
  patch: {
    status?: CrmTicketStatus;
    priority?: CrmTicketPriority;
    subject?: string;
    description?: string;
    categoryId?: string;
    categoryName?: string;
    assignedToId?: string;
    assignedToName?: string;
    attachments?: CrmTicketAttachment[];
    reopenReason?: string;
  },
  actorName: string,
  now: Date = new Date()
): { updated: CrmTicket; statusChanged: boolean; wasReopened: boolean; editedFields: string[] } {
  const nowIso = now.toISOString();
  const validStatuses: readonly CrmTicketStatus[] = [
    'جديد',
    'تم الاستلام',
    'قيد المعالجة',
    'بانتظار معلومات من الحاج',
    'محول إلى قسم آخر',
    'تم الحل',
    'مغلق',
  ];
  const validPriorities: readonly CrmTicketPriority[] = ['عاجل', 'مرتفع', 'متوسط', 'منخفض'];

  if (patch.status && !validStatuses.includes(patch.status)) {
    throw new Error('حالة الطلب المحددة غير صالحة.');
  }
  if (patch.priority && !validPriorities.includes(patch.priority)) {
    throw new Error('أولوية الطلب المحددة غير صالحة.');
  }

  const nextStatus = patch.status || ticket.status;
  const statusChanged = nextStatus !== ticket.status;
  const wasTerminal = ticket.status === 'تم الحل' || ticket.status === 'مغلق';
  const isNowTerminal = nextStatus === 'تم الحل' || nextStatus === 'مغلق';
  const wasReopened = wasTerminal && !isNowTerminal;

  const extraMessages: CrmTicketMessage[] = [];
  const nextEditHistory = [...(ticket.editHistory || [])];
  const editedFields: string[] = [];

  if (patch.subject !== undefined) {
    const cleanSub = patch.subject.trim().slice(0, 240);
    if (cleanSub && cleanSub !== ticket.subject) {
      editedFields.push('موضوع الطلب');
      nextEditHistory.push({
        id: `ed_${Date.now().toString(36)}_sub`,
        editedBy: actorName,
        editedAt: nowIso,
        field: 'موضوع الطلب',
        previousValue: ticket.subject,
        newValue: cleanSub,
      });
    }
  }
  if (patch.categoryName !== undefined && patch.categoryName.trim() && patch.categoryName !== ticket.categoryName) {
    editedFields.push('التصنيف');
    nextEditHistory.push({
      id: `ed_${Date.now().toString(36)}_cat`,
      editedBy: actorName,
      editedAt: nowIso,
      field: 'التصنيف',
      previousValue: ticket.categoryName,
      newValue: patch.categoryName.trim(),
    });
  }
  if (patch.priority !== undefined && patch.priority !== ticket.priority) {
    editedFields.push('الأولوية');
    nextEditHistory.push({
      id: `ed_${Date.now().toString(36)}_pri`,
      editedBy: actorName,
      editedAt: nowIso,
      field: 'الأولوية',
      previousValue: ticket.priority,
      newValue: patch.priority,
    });
  }

  if (statusChanged) {
    extraMessages.push({
      id: `msg_st_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
      senderType: 'system',
      senderName: actorName,
      senderRole: wasReopened ? 'إعادة فتح الطلب' : 'تحديث الحالة',
      body: wasReopened
        ? `تم إعادة فتح الطلب من «${ticket.status}» إلى «${nextStatus}»${
            patch.reopenReason?.trim() ? ` — السبب: ${patch.reopenReason.trim()}` : ''
          }.`
        : `تم تحديث حالة الطلب من «${ticket.status}» إلى «${nextStatus}».`,
      isInternalNote: false,
      createdAt: nowIso,
    });
  }

  const safeAttachments = patch.attachments
    ? patch.attachments.filter((a) => isSafeAttachmentUrl(a.url))
    : ticket.attachments || [];

  const updated: CrmTicket = {
    ...ticket,
    subject: patch.subject?.trim() ? patch.subject.trim().slice(0, 240) : ticket.subject,
    description: patch.description?.trim() ? patch.description.trim().slice(0, 4000) : ticket.description,
    categoryId: patch.categoryId ?? ticket.categoryId,
    categoryName: patch.categoryName?.trim() || ticket.categoryName,
    priority: patch.priority ?? ticket.priority,
    assignedToId: patch.assignedToId !== undefined ? patch.assignedToId : ticket.assignedToId,
    assignedToName: patch.assignedToName !== undefined ? patch.assignedToName : ticket.assignedToName,
    attachments: safeAttachments,
    status: nextStatus,
    // Reopening explicitly clears stale resolvedAt / closedAt so SLA & resolution metrics remain accurate
    resolvedAt: wasReopened
      ? undefined
      : nextStatus === 'تم الحل' || nextStatus === 'مغلق'
      ? ticket.resolvedAt || nowIso
      : ticket.resolvedAt,
    closedAt: wasReopened
      ? undefined
      : nextStatus === 'مغلق'
      ? ticket.closedAt || nowIso
      : ticket.closedAt,
    reopenedAt: wasReopened ? nowIso : ticket.reopenedAt,
    reopenCount: wasReopened ? (ticket.reopenCount || 0) + 1 : ticket.reopenCount || 0,
    editHistory: nextEditHistory,
    messages: [...(ticket.messages || []), ...extraMessages],
    version: (ticket.version || 1) + 1,
    updatedAt: nowIso,
  };

  return { updated, statusChanged, wasReopened, editedFields };
}

/**
 * Verifies strict ownership of a CRM ticket by a specific pilgrim.
 */
export function matchesPilgrimOwner(
  ticket: CrmTicket,
  pilgrim: Pick<Pilgrim, 'id' | 'nationalId'>
): boolean {
  const targetNat = String(pilgrim.nationalId || '').trim();
  const targetId = String(pilgrim.id || '').trim();
  const ticketNat = String(ticket.pilgrimNationalId || '').trim();
  const ticketId = String(ticket.pilgrimId || '').trim();

  if (!targetNat && !targetId) return false;
  // If ticket carries both ID and National ID, ensure there is no cross-pilgrim mismatch
  if (ticketId && targetId && ticketNat && targetNat) {
    return ticketId === targetId && ticketNat === targetNat;
  }
  if (ticketId && targetId) return ticketId === targetId;
  if (ticketNat && targetNat) return ticketNat === targetNat;
  return false;
}

/**
 * Strips all staff-only / internal fields from a ticket before returning it to a pilgrim.
 */
export function sanitizeTicketForPilgrim(ticket: CrmTicket): CrmTicket {
  const { editHistory: _hiddenEdits, assignedToId: _hiddenAssigneeId, ...rest } = ticket;
  return {
    ...rest,
    messages: (ticket.messages || [])
      .filter((m) => !m.isInternalNote)
      .map((m) => ({
        ...m,
        isInternalNote: false,
      })),
  };
}

/**
 * Strict owner-verified rating application for a resolved/closed CRM ticket.
 */
export function applyPilgrimRatingToTicket(
  ticket: CrmTicket,
  pilgrim: Pick<Pilgrim, 'id' | 'nationalId'>,
  rating: number,
  comment?: string,
  now: Date = new Date()
): CrmTicket {
  if (!matchesPilgrimOwner(ticket, pilgrim)) {
    throw new Error('غير مصرح بتقييم طلب لا يعود إلى ملفك الشخصي.');
  }
  if (ticket.status !== 'تم الحل' && ticket.status !== 'مغلق') {
    throw new Error('يتاح تقييم الخدمة فقط بعد حل الطلب أو إغلاقه.');
  }
  if (!Number.isFinite(rating) || rating < 1 || rating > 5) {
    throw new Error('قيمة التقييم يجب أن تكون بين 1 و 5 نجوم.');
  }
  const cleanRating = Math.min(5, Math.max(1, Math.round(rating)));
  const nowIso = now.toISOString();
  return {
    ...ticket,
    serviceRating: cleanRating,
    serviceRatingComment: comment ? comment.trim().slice(0, 600) : ticket.serviceRatingComment,
    ratedAt: nowIso,
    version: (ticket.version || 1) + 1,
    updatedAt: nowIso,
  };
}

export type CrmStaffAction =
  | 'view'
  | 'create'
  | 'edit'
  | 'reply'
  | 'internal_note'
  | 'transfer'
  | 'close_reopen'
  | 'export'
  | 'config_sla_categories'
  | 'delete';

/**
 * Unified RBAC evaluator for Phase 4 (CRM) across all 5 official roles.
 */
export function evaluateCrmRolePermission(
  role: string | undefined,
  action: CrmStaffAction,
  ticketDepartment?: CrmDepartment
): boolean {
  const cleanRole = String(role || '').trim();
  if (!cleanRole) return false;
  if (cleanRole === 'الإدارة العامة' || cleanRole === 'مدير عام (Master Admin)') {
    return true;
  }
  if (action === 'config_sla_categories' || action === 'delete') {
    return false;
  }
  if (cleanRole === 'الإشراف المكتبي' || cleanRole === 'مشرف إداري') {
    return true; // Full operational CRM workflow except SLA/category governance & deletion
  }
  if (cleanRole === 'الإشراف المالي' || cleanRole === 'محاسب القافلة') {
    if (action === 'view' || action === 'reply' || action === 'internal_note' || action === 'transfer') {
      return true;
    }
    if (action === 'close_reopen' || action === 'edit') {
      return !ticketDepartment || ticketDepartment === 'الإشراف المالي' || ticketDepartment === 'مركز خدمة الحجاج';
    }
    if (action === 'export') return true;
    return false;
  }
  if (cleanRole === 'الإشراف الثقافي') {
    if (action === 'view' || action === 'reply' || action === 'internal_note' || action === 'transfer') {
      return true;
    }
    if (action === 'close_reopen') {
      return ticketDepartment === 'الإشراف الثقافي';
    }
    return false;
  }
  if (cleanRole === 'الإشراف الديني' || cleanRole === 'مشرف إرشاد وديني') {
    if (action === 'view' || action === 'reply' || action === 'internal_note' || action === 'transfer') {
      return true;
    }
    if (action === 'close_reopen') {
      return ticketDepartment === 'الإشراف الديني';
    }
    return false;
  }
  return false;
}

/**
 * Strict Pilgrim Isolation Filter:
 * Ensures a pilgrim can ONLY view their own tickets and NEVER sees internal staff notes.
 */
export function filterTicketsForPilgrim(
  tickets: CrmTicket[],
  pilgrim: Pick<Pilgrim, 'id' | 'nationalId'>
): CrmTicket[] {
  const targetNat = String(pilgrim.nationalId || '').trim();
  const targetId = String(pilgrim.id || '').trim();
  if (!targetNat && !targetId) return [];

  return tickets
    .filter((t) => matchesPilgrimOwner(t, pilgrim))
    .map((t) => sanitizeTicketForPilgrim(t))
    .sort((a, b) => Date.parse(b.updatedAt || b.createdAt) - Date.parse(a.updatedAt || a.createdAt));
}

export function computeCrmMetrics(
  tickets: CrmTicket[],
  config?: CrmSettingsConfig | null,
  now: Date = new Date()
): CrmMetricsSnapshot {
  let newCount = 0;
  let receivedCount = 0;
  let inProgressCount = 0;
  let waitingPilgrimCount = 0;
  let transferredCount = 0;
  let resolvedCount = 0;
  let closedCount = 0;
  let urgentOpenCount = 0;
  let overdueCount = 0;

  let slaTrackedCount = 0;
  let slaCompliantCount = 0;

  const responseHoursSamples: number[] = [];
  const resolutionHoursSamples: number[] = [];
  const ratingsSamples: number[] = [];

  const deptMap = new Map<
    CrmDepartment,
    { department: CrmDepartment; total: number; open: number; resolved: number; overdue: number }
  >();
  for (const d of CRM_DEPARTMENTS_LIST) {
    deptMap.set(d, { department: d, total: 0, open: 0, resolved: 0, overdue: 0 });
  }

  const catMap = new Map<
    string,
    { categoryId: string; categoryName: string; isComplaint: boolean; total: number; open: number; resolved: number }
  >();
  const complaintReasonsMap = new Map<string, number>();
  const agentMap = new Map<
    string,
    { agentName: string; assignedCount: number; resolvedCount: number; overdueCount: number; ratings: number[] }
  >();

  const configuredCatLookup = new Map<string, CrmCategoryConfig>();
  for (const c of config?.categories || DEFAULT_CRM_CATEGORIES) {
    configuredCatLookup.set(c.id, c);
  }

  for (const t of tickets) {
    const isTerminal = t.status === 'تم الحل' || t.status === 'مغلق';
    if (t.status === 'جديد') newCount += 1;
    else if (t.status === 'تم الاستلام') receivedCount += 1;
    else if (t.status === 'قيد المعالجة') inProgressCount += 1;
    else if (t.status === 'بانتظار معلومات من الحاج') waitingPilgrimCount += 1;
    else if (t.status === 'محول إلى قسم آخر') transferredCount += 1;
    else if (t.status === 'تم الحل') resolvedCount += 1;
    else if (t.status === 'مغلق') closedCount += 1;

    if (!isTerminal && t.priority === 'عاجل') {
      urgentOpenCount += 1;
    }

    const slaEval = evaluateTicketSla(t, config, now);
    if (slaEval.isOverdue) {
      overdueCount += 1;
    }
    if (slaEval.hasApprovedSla) {
      slaTrackedCount += 1;
      if (!slaEval.isOverdue) slaCompliantCount += 1;
    }

    const createdMs = Date.parse(t.createdAt);
    if (!Number.isNaN(createdMs)) {
      if (t.firstResponseAt) {
        const respMs = Date.parse(t.firstResponseAt);
        if (!Number.isNaN(respMs) && respMs >= createdMs) {
          responseHoursSamples.push((respMs - createdMs) / (1000 * 60 * 60));
        }
      }
      if (t.resolvedAt) {
        const resMs = Date.parse(t.resolvedAt);
        if (!Number.isNaN(resMs) && resMs >= createdMs) {
          resolutionHoursSamples.push((resMs - createdMs) / (1000 * 60 * 60));
        }
      }
    }

    if (typeof t.serviceRating === 'number' && t.serviceRating >= 1 && t.serviceRating <= 5) {
      ratingsSamples.push(t.serviceRating);
    }

    // Department aggregation
    const deptKey = t.department || 'مركز خدمة الحجاج';
    const dEntry = deptMap.get(deptKey) || {
      department: deptKey,
      total: 0,
      open: 0,
      resolved: 0,
      overdue: 0,
    };
    dEntry.total += 1;
    if (isTerminal) dEntry.resolved += 1;
    else dEntry.open += 1;
    if (slaEval.isOverdue) dEntry.overdue += 1;
    deptMap.set(deptKey, dEntry);

    // Category aggregation
    const catCfg = configuredCatLookup.get(t.categoryId);
    const isComplaint = Boolean(catCfg?.isComplaint || t.categoryName.includes('شكوى'));
    const cEntry = catMap.get(t.categoryId || t.categoryName) || {
      categoryId: t.categoryId || t.categoryName,
      categoryName: t.categoryName,
      isComplaint,
      total: 0,
      open: 0,
      resolved: 0,
    };
    cEntry.total += 1;
    if (isTerminal) cEntry.resolved += 1;
    else cEntry.open += 1;
    catMap.set(cEntry.categoryId, cEntry);

    if (isComplaint) {
      const reasonKey = `${t.department} — ${t.subject.slice(0, 48)}`;
      complaintReasonsMap.set(reasonKey, (complaintReasonsMap.get(reasonKey) || 0) + 1);
    }

    // Agent aggregation
    if (t.assignedToName?.trim()) {
      const aName = t.assignedToName.trim();
      const aEntry = agentMap.get(aName) || {
        agentName: aName,
        assignedCount: 0,
        resolvedCount: 0,
        overdueCount: 0,
        ratings: [],
      };
      aEntry.assignedCount += 1;
      if (isTerminal) aEntry.resolvedCount += 1;
      if (slaEval.isOverdue) aEntry.overdueCount += 1;
      if (typeof t.serviceRating === 'number' && t.serviceRating >= 1 && t.serviceRating <= 5) {
        aEntry.ratings.push(t.serviceRating);
      }
      agentMap.set(aName, aEntry);
    }
  }

  const avgResponseHours =
    responseHoursSamples.length > 0
      ? Number((responseHoursSamples.reduce((a, b) => a + b, 0) / responseHoursSamples.length).toFixed(2))
      : null;

  const avgResolutionHours =
    resolutionHoursSamples.length > 0
      ? Number((resolutionHoursSamples.reduce((a, b) => a + b, 0) / resolutionHoursSamples.length).toFixed(2))
      : null;

  const avgServiceRating =
    ratingsSamples.length > 0
      ? Number((ratingsSamples.reduce((a, b) => a + b, 0) / ratingsSamples.length).toFixed(2))
      : null;

  const totalComplaints = Array.from(complaintReasonsMap.values()).reduce((a, b) => a + b, 0);
  const complaintReasons = Array.from(complaintReasonsMap.entries())
    .map(([reason, count]) => ({
      reason,
      count,
      percentage: totalComplaints > 0 ? Math.round((count / totalComplaints) * 100) : 0,
    }))
    .sort((a, b) => b.count - a.count);

  return {
    totalTickets: tickets.length,
    newCount,
    receivedCount,
    inProgressCount: inProgressCount + receivedCount + transferredCount,
    waitingPilgrimCount,
    transferredCount,
    resolvedCount: resolvedCount + closedCount,
    closedCount,
    urgentOpenCount,
    overdueCount,
    avgResponseHours,
    avgResponseLabel: formatDurationHours(avgResponseHours),
    avgResolutionHours,
    avgResolutionLabel: formatDurationHours(avgResolutionHours),
    avgServiceRating,
    ratedTicketsCount: ratingsSamples.length,
    slaComplianceRate:
      slaTrackedCount > 0 ? Math.round((slaCompliantCount / slaTrackedCount) * 100) : null,
    byDepartment: Array.from(deptMap.values())
      .filter((d) => d.total > 0)
      .sort((a, b) => b.total - a.total),
    byCategory: Array.from(catMap.values()).sort((a, b) => b.total - a.total),
    complaintReasons,
    byAgent: Array.from(agentMap.values())
      .map((a) => ({
        agentName: a.agentName,
        assignedCount: a.assignedCount,
        resolvedCount: a.resolvedCount,
        overdueCount: a.overdueCount,
        avgRating:
          a.ratings.length > 0
            ? Number((a.ratings.reduce((x, y) => x + y, 0) / a.ratings.length).toFixed(1))
            : null,
      }))
      .sort((a, b) => b.resolvedCount - a.resolvedCount),
  };
}
