import type { Pilgrim } from '../types';
import type {
  CrmDepartment,
  CrmSettingsConfig,
  CrmTicket,
  CrmTicketAttachment,
  CrmTicketMessage,
  CrmTicketStatus,
} from '../types/crm';
import { createDefaultCrmConfig } from '../utils/crmEngine';
import { safeStorage } from '../utils/safeStorage';
import { resolveApiUrl, SERVER_API_REQUIRED_ERROR } from './apiClient';
import { ADMIN_REALTIME_POLL_MS, createServerPollingSubscription } from './adminApiClient';

export const CRM_TICKETS_COLLECTION = 'crm_tickets';
export const CRM_CONFIG_DOC_ID = 'crm_config';

function getStoredAdminToken(): string {
  try {
    return (safeStorage.getItem('qaem_admin_session_token') || '').trim();
  } catch {
    return '';
  }
}

function buildAdminApiHeaders(): Record<string, string> | null {
  const token = getStoredAdminToken();
  if (!token) return null;
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  };
}

function buildPilgrimApiHeaders(
  pilgrim?: { nationalId?: string; registrationReference?: string } | null
): Record<string, string> | null {
  const nat = String(pilgrim?.nationalId || '').trim();
  const ref = String(pilgrim?.registrationReference || '').trim();
  if (!nat || !ref) return null;
  return {
    'Content-Type': 'application/json',
    'X-Pilgrim-National-Id': nat,
    'X-Pilgrim-Reference': ref,
  };
}

export async function fetchCrmConfig(): Promise<CrmSettingsConfig> {
  if (typeof fetch !== 'function') {
    return createDefaultCrmConfig();
  }
  try {
    const res = await fetch(resolveApiUrl('/api/crm/config'), {
      method: 'GET',
      headers: { 'Content-Type': 'application/json' },
    });
    if (res.ok) {
      const json = (await res.json()) as { config?: CrmSettingsConfig };
      if (json.config && Array.isArray(json.config.categories) && json.config.categories.length > 0) {
        return json.config;
      }
    }
  } catch {
    // fallback to static defaults when offline
  }
  return createDefaultCrmConfig();
}

export async function saveCrmConfig(
  config: CrmSettingsConfig,
  _actorName: string
): Promise<CrmSettingsConfig> {
  const adminHeaders = buildAdminApiHeaders();
  if (!adminHeaders || typeof fetch !== 'function') {
    throw new Error(SERVER_API_REQUIRED_ERROR);
  }
  try {
    const res = await fetch(resolveApiUrl('/api/crm/staff/config'), {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        categories: config.categories,
        slaEnabled: config.slaEnabled,
        slaRules: config.slaRules,
      }),
    });

    if (res.ok) {
      const json = (await res.json()) as { config?: CrmSettingsConfig };
      if (json.config) return json.config;
      return config;
    }
    const errJson = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(errJson.error || 'غير مصرح بتعديل إعدادات مركز الخدمة.');
  } catch (err: any) {
    if (err instanceof Error && err.message && !err.message.toLowerCase().includes('fetch') && !err.message.includes('ECONN')) {
      throw err;
    }
    throw new Error(SERVER_API_REQUIRED_ERROR);
  }
}

export function subscribeToCrmTickets(
  onData: (tickets: CrmTicket[]) => void,
  onError?: (err: unknown) => void
): () => void {
  const adminHeaders = buildAdminApiHeaders();
  if (!adminHeaders || typeof fetch !== 'function') {
    onData([]);
    return () => {};
  }

  return createServerPollingSubscription(
    async () => {
      const headers = buildAdminApiHeaders();
      if (!headers) return [];
      const res = await fetch(resolveApiUrl('/api/crm/staff/tickets'), {
        method: 'GET',
        headers,
      });
      if (res.status === 401) {
        const err: any = new Error('Unauthorized');
        err.status = 401;
        throw err;
      }
      if (!res.ok) return [];
      const json = (await res.json()) as { tickets?: CrmTicket[] };
      const rows = Array.isArray(json.tickets) ? json.tickets : [];
      return [...rows].sort(
        (a, b) => Date.parse(b.updatedAt || b.createdAt) - Date.parse(a.updatedAt || a.createdAt)
      );
    },
    onData,
    { intervalMs: ADMIN_REALTIME_POLL_MS, onError }
  );
}

/**
 * Strictly isolated live subscription for a single authenticated pilgrim.
 * Routes strictly through server-enforced `/api/crm/pilgrim/tickets/list`
 * (stripping internal staff notes on the server).
 */
export function subscribeToPilgrimOwnTickets(
  pilgrim: Pick<Pilgrim, 'id' | 'nationalId'> & { registrationReference?: string },
  onData: (tickets: CrmTicket[]) => void,
  onError?: (err: unknown) => void
): () => void {
  const pilgrimHeaders = buildPilgrimApiHeaders(pilgrim);
  if (!pilgrimHeaders || typeof fetch !== 'function') {
    onData([]);
    return () => {};
  }

  return createServerPollingSubscription(
    async () => {
      const res = await fetch(resolveApiUrl('/api/crm/pilgrim/tickets/list'), {
        method: 'POST',
        headers: pilgrimHeaders,
        body: JSON.stringify({
          nationalId: pilgrim.nationalId,
          registrationReference: pilgrim.registrationReference,
        }),
      });
      if (res.status === 401) {
        const err: any = new Error('Unauthorized');
        err.status = 401;
        throw err;
      }
      if (!res.ok) return [];
      const json = (await res.json()) as { tickets?: CrmTicket[] };
      return Array.isArray(json.tickets) ? json.tickets : [];
    },
    onData,
    { intervalMs: ADMIN_REALTIME_POLL_MS, onError }
  );
}

export async function createCrmTicket(
  ticket: CrmTicket,
  pilgrimCredentials?: { nationalId: string; registrationReference: string }
): Promise<CrmTicket> {
  if (ticket.createdByType === 'pilgrim') {
    const headers = buildPilgrimApiHeaders(pilgrimCredentials);
    if (!headers || typeof fetch !== 'function') {
      throw new Error(SERVER_API_REQUIRED_ERROR);
    }
    try {
      const res = await fetch(resolveApiUrl('/api/crm/pilgrim/tickets'), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          categoryId: ticket.categoryId,
          subject: ticket.subject,
          description: ticket.description,
          attachments: ticket.attachments || [],
        }),
      });
      if (res.ok) {
        const json = (await res.json()) as { ticket?: CrmTicket };
        if (json.ticket) return json.ticket;
      }
      const errJson = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(errJson.error || 'تعذر إنشاء الطلب عبر الخادم.');
    } catch (err: any) {
      if (err instanceof Error && err.message && !err.message.toLowerCase().includes('fetch') && !err.message.includes('ECONN')) {
        throw err;
      }
      throw new Error(SERVER_API_REQUIRED_ERROR);
    }
  }

  const adminHeaders = buildAdminApiHeaders();
  if (!adminHeaders || typeof fetch !== 'function') {
    throw new Error(SERVER_API_REQUIRED_ERROR);
  }
  try {
    const res = await fetch(resolveApiUrl('/api/crm/staff/tickets'), {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        pilgrimId: ticket.pilgrimId,
        pilgrimNationalId: ticket.pilgrimNationalId,
        pilgrimName: ticket.pilgrimName,
        pilgrimFileNumber: ticket.pilgrimFileNumber,
        categoryId: ticket.categoryId,
        subject: ticket.subject,
        description: ticket.description,
        priority: ticket.priority,
        department: ticket.department,
        assignedToId: ticket.assignedToId,
        assignedToName: ticket.assignedToName,
        attachments: ticket.attachments || [],
      }),
    });
    if (res.ok) {
      const json = (await res.json()) as { ticket?: CrmTicket };
      if (json.ticket) return json.ticket;
    }
    const errJson = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(errJson.error || 'غير مصرح بإنشاء طلب جديد في مركز الخدمة.');
  } catch (err: any) {
    if (err instanceof Error && err.message && !err.message.toLowerCase().includes('fetch') && !err.message.includes('ECONN')) {
      throw err;
    }
    throw new Error(SERVER_API_REQUIRED_ERROR);
  }
}

export async function replyToCrmTicket(
  ticket: CrmTicket,
  message: Omit<CrmTicketMessage, 'id' | 'createdAt'>,
  pilgrimCredentials?: { nationalId: string; registrationReference: string }
): Promise<CrmTicket> {
  if (message.senderType === 'pilgrim') {
    const headers = buildPilgrimApiHeaders(pilgrimCredentials);
    if (!headers || typeof fetch !== 'function') {
      throw new Error(SERVER_API_REQUIRED_ERROR);
    }
    try {
      const res = await fetch(
        resolveApiUrl(`/api/crm/pilgrim/tickets/${encodeURIComponent(ticket.id)}/reply`),
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            body: message.body,
            attachments: message.attachments || [],
          }),
        }
      );
      if (res.ok) {
        const json = (await res.json()) as { ticket?: CrmTicket };
        if (json.ticket) return json.ticket;
      }
      const errJson = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(errJson.error || 'تعذر إرسال الرد.');
    } catch (err: any) {
      if (err instanceof Error && err.message && !err.message.toLowerCase().includes('fetch') && !err.message.includes('ECONN')) {
        throw err;
      }
      throw new Error(SERVER_API_REQUIRED_ERROR);
    }
  }

  const adminHeaders = buildAdminApiHeaders();
  if (!adminHeaders || typeof fetch !== 'function') {
    throw new Error(SERVER_API_REQUIRED_ERROR);
  }
  try {
    const res = await fetch(
      resolveApiUrl(`/api/crm/staff/tickets/${encodeURIComponent(ticket.id)}/reply`),
      {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          body: message.body,
          isInternalNote: Boolean(message.isInternalNote),
          attachments: message.attachments || [],
        }),
      }
    );
    if (res.ok) {
      const json = (await res.json()) as { ticket?: CrmTicket };
      if (json.ticket) return json.ticket;
    }
    const errJson = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(errJson.error || 'غير مصرح بالرد على هذا الطلب.');
  } catch (err: any) {
    if (err instanceof Error && err.message && !err.message.toLowerCase().includes('fetch') && !err.message.includes('ECONN')) {
      throw err;
    }
    throw new Error(SERVER_API_REQUIRED_ERROR);
  }
}

export async function updateCrmTicketStatusAndMeta(
  ticket: CrmTicket,
  patch: {
    status?: CrmTicketStatus;
    priority?: CrmTicket['priority'];
    subject?: string;
    description?: string;
    categoryId?: string;
    categoryName?: string;
    assignedToId?: string;
    assignedToName?: string;
    attachments?: CrmTicketAttachment[];
    reopenReason?: string;
  },
  _actorName: string
): Promise<CrmTicket> {
  const adminHeaders = buildAdminApiHeaders();
  if (!adminHeaders || typeof fetch !== 'function') {
    throw new Error(SERVER_API_REQUIRED_ERROR);
  }
  try {
    const res = await fetch(
      resolveApiUrl(`/api/crm/staff/tickets/${encodeURIComponent(ticket.id)}`),
      {
        method: 'PATCH',
        headers: adminHeaders,
        body: JSON.stringify(patch),
      }
    );
    if (res.ok) {
      const json = (await res.json()) as { ticket?: CrmTicket };
      if (json.ticket) return json.ticket;
    }
    const errJson = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(errJson.error || 'غير مصرح بتعديل هذا الطلب.');
  } catch (err: any) {
    if (err instanceof Error && err.message && !err.message.toLowerCase().includes('fetch') && !err.message.includes('ECONN')) {
      throw err;
    }
    throw new Error(SERVER_API_REQUIRED_ERROR);
  }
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
  const adminHeaders = buildAdminApiHeaders();
  if (!adminHeaders || typeof fetch !== 'function') {
    throw new Error(SERVER_API_REQUIRED_ERROR);
  }
  try {
    const res = await fetch(
      resolveApiUrl(`/api/crm/staff/tickets/${encodeURIComponent(ticket.id)}/transfer`),
      {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          toDepartment: params.toDepartment,
          toAssigneeId: params.toAssigneeId,
          toAssigneeName: params.toAssigneeName,
          reason: params.reason,
        }),
      }
    );
    if (res.ok) {
      const json = (await res.json()) as { ticket?: CrmTicket };
      if (json.ticket) return json.ticket;
    }
    const errJson = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(errJson.error || 'غير مصرح بتحويل هذا الطلب.');
  } catch (err: any) {
    if (err instanceof Error && err.message && !err.message.toLowerCase().includes('fetch') && !err.message.includes('ECONN')) {
      throw err;
    }
    throw new Error(SERVER_API_REQUIRED_ERROR);
  }
}

export async function rateCrmTicketByPilgrim(
  ticket: CrmTicket,
  rating: number,
  comment?: string,
  pilgrimIdentity?: Pick<Pilgrim, 'id' | 'nationalId'> & { registrationReference?: string }
): Promise<CrmTicket> {
  const headers = buildPilgrimApiHeaders(pilgrimIdentity);
  if (!headers || typeof fetch !== 'function') {
    throw new Error(SERVER_API_REQUIRED_ERROR);
  }
  try {
    const res = await fetch(
      resolveApiUrl(`/api/crm/pilgrim/tickets/${encodeURIComponent(ticket.id)}/rate`),
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ rating, comment }),
      }
    );
    if (res.ok) {
      const json = (await res.json()) as { ticket?: CrmTicket };
      if (json.ticket) return json.ticket;
    }
    const errJson = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(errJson.error || 'تعذر حفظ تقييم الخدمة.');
  } catch (err: any) {
    if (err instanceof Error && err.message && !err.message.toLowerCase().includes('fetch') && !err.message.includes('ECONN')) {
      throw err;
    }
    throw new Error(SERVER_API_REQUIRED_ERROR);
  }
}
