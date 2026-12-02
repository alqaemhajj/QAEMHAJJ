import { collection, onSnapshot, query, where } from 'firebase/firestore';
import { db } from './firebase';
import { getDocument, recordActivityLog, setDocument, subscribeToCollection } from './db';
import type { Pilgrim } from '../types';
import type {
  CrmDepartment,
  CrmSettingsConfig,
  CrmTicket,
  CrmTicketAttachment,
  CrmTicketMessage,
  CrmTicketStatus,
} from '../types/crm';
import type { PilgrimJourneyRecord } from '../types/pilgrimJourney';
import {
  appendMessageToTicket,
  createDefaultCrmConfig,
  filterTicketsForPilgrim,
  transferTicketToDepartment,
} from '../utils/crmEngine';
import { dispatchAutomatedNotificationsForPilgrim } from './pilgrimExperienceDb';

export const CRM_TICKETS_COLLECTION = 'crm_tickets';
export const CRM_CONFIG_DOC_ID = 'crm_config';

export async function fetchCrmConfig(): Promise<CrmSettingsConfig> {
  const existing = await getDocument<CrmSettingsConfig>('settings', CRM_CONFIG_DOC_ID);
  if (existing && Array.isArray(existing.categories) && existing.categories.length > 0) {
    return existing;
  }
  return createDefaultCrmConfig();
}

export async function saveCrmConfig(
  config: CrmSettingsConfig,
  actorName: string
): Promise<CrmSettingsConfig> {
  const payload: CrmSettingsConfig = {
    ...config,
    id: 'crm_config',
    updatedAt: new Date().toISOString(),
    updatedBy: actorName,
  };
  await setDocument('settings', CRM_CONFIG_DOC_ID, payload);
  recordActivityLog({
    adminId: actorName,
    adminName: actorName,
    category: 'المشرفين والإعدادات',
    action: 'تحديث إعدادات مركز خدمة الحجاج ومستوى الخدمة (SLA)',
    target: 'settings/crm_config',
    details: `التصنيفات: ${payload.categories.length} | تفعيل SLA: ${payload.slaEnabled ? 'مفعل' : 'غير مفعل'}`,
  }).catch(() => {});
  return payload;
}

export function subscribeToCrmTickets(
  onData: (tickets: CrmTicket[]) => void,
  _onError?: (err: unknown) => void
): () => void {
  return subscribeToCollection<CrmTicket>(
    CRM_TICKETS_COLLECTION,
    (rows) => {
      const sorted = [...rows].sort(
        (a, b) => Date.parse(b.updatedAt || b.createdAt) - Date.parse(a.updatedAt || a.createdAt)
      );
      onData(sorted);
    }
  );
}

/**
 * Strictly isolated real-time subscription for a single authenticated pilgrim.
 * Queries ONLY tickets matching the pilgrim's National ID and strips internal staff notes.
 */
export function subscribeToPilgrimOwnTickets(
  pilgrim: Pick<Pilgrim, 'id' | 'nationalId'>,
  onData: (tickets: CrmTicket[]) => void,
  onError?: (err: unknown) => void
): () => void {
  const cleanNat = String(pilgrim.nationalId || '').trim();
  if (!cleanNat) {
    onData([]);
    return () => {};
  }

  const q = query(
    collection(db, CRM_TICKETS_COLLECTION),
    where('pilgrimNationalId', '==', cleanNat)
  );

  return onSnapshot(
    q,
    (snap) => {
      const raw: CrmTicket[] = snap.docs.map((d) => ({
        ...(d.data() as CrmTicket),
        id: d.id,
      }));
      onData(filterTicketsForPilgrim(raw, pilgrim));
    },
    (err) => {
      console.warn('Pilgrim CRM tickets subscription error:', err);
      if (onError) onError(err);
    }
  );
}

async function syncTicketToPilgrimJourneyTimeline(
  ticket: CrmTicket,
  eventTitle: string,
  eventDetails: string,
  actorName: string
): Promise<void> {
  if (!ticket.pilgrimId) return;
  try {
    const existing = await getDocument<PilgrimJourneyRecord>(
      'pilgrim_journey_records',
      ticket.pilgrimId
    );
    const nowIso = new Date().toISOString();
    const mappedStatus: 'open' | 'in_progress' | 'resolved' | 'closed' =
      ticket.status === 'مغلق'
        ? 'closed'
        : ticket.status === 'تم الحل'
        ? 'resolved'
        : ticket.status === 'جديد'
        ? 'open'
        : 'in_progress';

    const mappedPriority: 'low' | 'medium' | 'high' | 'urgent' =
      ticket.priority === 'عاجل'
        ? 'urgent'
        : ticket.priority === 'مرتفع'
        ? 'high'
        : ticket.priority === 'منخفض'
        ? 'low'
        : 'medium';

    const mappedCategory = ticket.categoryName.includes('شكوى')
      ? 'شكوى'
      : ticket.categoryName.includes('سكن')
      ? 'سكن'
      : ticket.categoryName.includes('نقل') || ticket.categoryName.includes('تذكرة')
      ? 'نقل'
      : ticket.categoryName.includes('مالي')
      ? 'مالية'
      : 'استفسار عام';

    const summaryItem = {
      id: ticket.id,
      ticketNumber: ticket.ticketNumber,
      category: mappedCategory as any,
      subject: ticket.subject,
      description: ticket.description,
      priority: mappedPriority,
      status: mappedStatus,
      assignedTo: ticket.assignedToName || ticket.department,
      createdBy: ticket.createdByName,
      createdAt: ticket.createdAt,
      updatedAt: nowIso,
      resolvedAt: ticket.resolvedAt,
    };

    const timelineEntry = {
      id: `tl_crm_${Date.now().toString(36)}`,
      timestamp: nowIso,
      category: 'service_request' as const,
      title: eventTitle,
      details: eventDetails,
      actorName,
      source: 'journey' as const,
    };

    const currentRequests = existing?.serviceRequests || [];
    const idx = currentRequests.findIndex((r) => r.id === ticket.id || r.ticketNumber === ticket.ticketNumber);
    const nextRequests =
      idx >= 0
        ? currentRequests.map((r, i) => (i === idx ? summaryItem : r))
        : [summaryItem, ...currentRequests].slice(0, 80);

    const nextRecord: PilgrimJourneyRecord = {
      id: ticket.pilgrimId,
      pilgrimId: ticket.pilgrimId,
      seasonYear: ticket.seasonYear || '1448',
      documents: existing?.documents || [],
      adminRequirements: existing?.adminRequirements || [],
      tasks: existing?.tasks || [],
      serviceRequests: nextRequests,
      adminNotes: existing?.adminNotes || [],
      timeline: [timelineEntry, ...(existing?.timeline || [])].slice(0, 120),
      updatedAt: nowIso,
    };

    await setDocument('pilgrim_journey_records', ticket.pilgrimId, nextRecord);
  } catch (err) {
    console.warn('Non-blocking CRM -> Journey File sync warning:', err);
  }
}

export async function createCrmTicket(ticket: CrmTicket): Promise<CrmTicket> {
  await setDocument(CRM_TICKETS_COLLECTION, ticket.id, ticket);
  await syncTicketToPilgrimJourneyTimeline(
    ticket,
    `طلب خدمة جديد #${ticket.ticketNumber} (${ticket.categoryName})`,
    `${ticket.subject} — القسم المختص: ${ticket.department}`,
    ticket.createdByName
  );
  recordActivityLog({
    adminId: ticket.createdByType === 'pilgrim' ? ticket.pilgrimNationalId : ticket.createdByName,
    adminName: ticket.createdByName,
    userRole: ticket.createdByType === 'pilgrim' ? 'حاج مسجل (بوابة الحاج)' : 'مركز خدمة الحجاج',
    category: 'إدارة الحجاج',
    action: `إنشاء طلب خدمة #${ticket.ticketNumber}`,
    target: `${ticket.pilgrimName} (${ticket.pilgrimFileNumber})`,
    details: `${ticket.categoryName} | ${ticket.subject} | الأولوية: ${ticket.priority}`,
  }).catch(() => {});
  return ticket;
}

export async function replyToCrmTicket(
  ticket: CrmTicket,
  message: Omit<CrmTicketMessage, 'id' | 'createdAt'>
): Promise<CrmTicket> {
  const updated = appendMessageToTicket(ticket, message);
  await setDocument(CRM_TICKETS_COLLECTION, updated.id, updated);
  if (!message.isInternalNote) {
    await syncTicketToPilgrimJourneyTimeline(
      updated,
      `رد على الطلب #${updated.ticketNumber}`,
      `${message.senderName}: ${message.body.slice(0, 120)}`,
      message.senderName
    );
    if (message.senderType === 'staff' && updated.pilgrimNationalId) {
      void dispatchAutomatedNotificationsForPilgrim(
        {
          id: updated.pilgrimId || updated.pilgrimNationalId,
          nationalId: updated.pilgrimNationalId,
        },
        [
          {
            eventType: 'ticket_replied',
            title: `رد جديد على طلبك رقم #${updated.ticketNumber}`,
            body: `${message.senderName} (${updated.department}): ${message.body.slice(0, 260)}`,
            priority: updated.priority === 'عاجل' ? 'urgent' : 'high',
          },
        ]
      );
    }
  }
  return updated;
}

export async function updateCrmTicketStatusAndMeta(
  ticket: CrmTicket,
  patch: {
    status?: CrmTicketStatus;
    priority?: CrmTicket['priority'];
    assignedToId?: string;
    assignedToName?: string;
    attachments?: CrmTicketAttachment[];
  },
  actorName: string
): Promise<CrmTicket> {
  const nowIso = new Date().toISOString();
  const nextStatus = patch.status || ticket.status;
  const statusChanged = nextStatus !== ticket.status;

  const extraMessages: CrmTicketMessage[] = [];
  if (statusChanged) {
    extraMessages.push({
      id: `msg_st_${Date.now().toString(36)}`,
      senderType: 'system',
      senderName: actorName,
      senderRole: 'تحديث الحالة',
      body: `تم تحديث حالة الطلب من «${ticket.status}» إلى «${nextStatus}».`,
      isInternalNote: false,
      createdAt: nowIso,
    });
  }

  const updated: CrmTicket = {
    ...ticket,
    ...patch,
    status: nextStatus,
    resolvedAt: nextStatus === 'تم الحل' ? ticket.resolvedAt || nowIso : ticket.resolvedAt,
    closedAt: nextStatus === 'مغلق' ? ticket.closedAt || nowIso : ticket.closedAt,
    messages: [...(ticket.messages || []), ...extraMessages],
    updatedAt: nowIso,
  };

  await setDocument(CRM_TICKETS_COLLECTION, updated.id, updated);
  if (statusChanged) {
    await syncTicketToPilgrimJourneyTimeline(
      updated,
      `تحديث حالة الطلب #${updated.ticketNumber} إلى «${nextStatus}»`,
      `الحالة السابقة: ${ticket.status}`,
      actorName
    );
    recordActivityLog({
      adminId: actorName,
      adminName: actorName,
      category: 'إدارة الحجاج',
      action: `تحديث حالة طلب خدمة #${updated.ticketNumber}`,
      target: updated.pilgrimName,
      previousValue: ticket.status,
      newValue: nextStatus,
    }).catch(() => {});
  }
  return updated;
}

export async function transferCrmTicket(
  ticket: CrmTicket,
  params: {
    toDepartment: CrmDepartment;
    toAssigneeId?: string;
    toAssigneeName?: string;
    transferredBy: string;
    reason: string;
  }
): Promise<CrmTicket> {
  const updated = transferTicketToDepartment(ticket, params);
  await setDocument(CRM_TICKETS_COLLECTION, updated.id, updated);
  await syncTicketToPilgrimJourneyTimeline(
    updated,
    `تحويل الطلب #${updated.ticketNumber} إلى ${params.toDepartment}`,
    `السبب: ${params.reason}`,
    params.transferredBy
  );
  recordActivityLog({
    adminId: params.transferredBy,
    adminName: params.transferredBy,
    category: 'إدارة الحجاج',
    action: `تحويل طلب خدمة #${updated.ticketNumber}`,
    target: updated.pilgrimName,
    previousValue: ticket.department,
    newValue: params.toDepartment,
    details: params.reason,
  }).catch(() => {});
  return updated;
}

export async function rateCrmTicketByPilgrim(
  ticket: CrmTicket,
  rating: number,
  comment?: string
): Promise<CrmTicket> {
  const cleanRating = Math.min(5, Math.max(1, Math.round(rating)));
  const nowIso = new Date().toISOString();
  const updated: CrmTicket = {
    ...ticket,
    serviceRating: cleanRating,
    serviceRatingComment: comment ? comment.trim().slice(0, 600) : ticket.serviceRatingComment,
    ratedAt: nowIso,
    updatedAt: nowIso,
  };
  await setDocument(CRM_TICKETS_COLLECTION, updated.id, updated);
  return updated;
}
