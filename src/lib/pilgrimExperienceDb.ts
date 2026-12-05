import {
  createServerPollingSubscription,
  SECONDARY_CATALOG_POLL_MS,
} from './adminApiClient';
import { resolveApiUrl } from './apiClient';
import { buildVerifiedAdminHeaders, recordAuditEvent } from './governanceDb';
import type { Pilgrim, PilgrimNotification } from '../types';
import type { PilgrimJourneyRecord } from '../types/pilgrimJourney';
import type {
  JourneyScheduleEvent,
  PilgrimGuideItem,
  PilgrimNotificationEventType,
} from '../types/pilgrimPortalExperience';
import {
  AutoPilgrimNotificationDraft,
  isSafeProtectedDocumentUrl,
  sanitizePublicBroadcastText,
} from '../utils/pilgrimPortalEngine';
import { fetchWithTimeout } from '../utils/safeFetch';

export const JOURNEY_SCHEDULE_COLLECTION = 'journey_schedule_events';
export const PILGRIM_GUIDE_COLLECTION = 'pilgrim_guide_items';

// ============================================================================
// 1. Journey Schedule CRUD & Server-Polled Subscriptions
// ============================================================================

export function subscribeToJourneySchedule(
  onData: (events: JourneyScheduleEvent[]) => void
): () => void {
  return createServerPollingSubscription(
    async () => {
      const resp = await fetchWithTimeout(resolveApiUrl('/api/content/journey-schedule'), {
        method: 'GET',
        timeoutMs: 8000,
      });
      if (!resp.ok) return [];
      const json = await resp.json().catch(() => ({}));
      const rows = Array.isArray(json?.events) ? (json.events as JourneyScheduleEvent[]) : [];
      return [...rows].sort((a, b) => (a.order ?? 99) - (b.order ?? 99));
    },
    onData,
    { intervalMs: SECONDARY_CATALOG_POLL_MS }
  );
}

export async function saveJourneyScheduleEvent(
  event: JourneyScheduleEvent,
  actorName: string
): Promise<JourneyScheduleEvent> {
  const payload: JourneyScheduleEvent = {
    ...event,
    title: event.title.trim().slice(0, 220),
    description: event.description.trim().slice(0, 2000),
    location: event.location.trim().slice(0, 250),
    updatedAt: new Date().toISOString(),
    updatedBy: actorName,
  };
  const headers = await buildVerifiedAdminHeaders();
  if (!headers.Authorization) {
    throw new Error('يلزم تسجيل الدخول بجلسة موثقة لتعديل جدول الرحلة.');
  }
  const resp = await fetchWithTimeout(resolveApiUrl('/api/content/journey-schedule'), {
    method: 'POST',
    headers,
    timeoutMs: 10000,
    body: JSON.stringify(payload),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(json?.error || 'تعذر حفظ حدث جدول الرحلة.');
  }
  const saved = (json?.event as JourneyScheduleEvent) || payload;
  recordAuditEvent({
    adminName: actorName,
    category: 'إدارة الحجاج',
    action: `تحديث جدول الرحلة: ${saved.title}`,
    target: `${saved.date} (${saved.time})`,
  }).catch(() => {});
  return saved;
}

export async function deleteJourneyScheduleEvent(eventId: string): Promise<void> {
  const headers = await buildVerifiedAdminHeaders();
  if (!headers.Authorization) {
    throw new Error('يلزم تسجيل الدخول بجلسة موثقة لحذف حدث جدول الرحلة.');
  }
  const resp = await fetchWithTimeout(
    resolveApiUrl(`/api/content/journey-schedule/${encodeURIComponent(eventId)}`),
    {
      method: 'DELETE',
      headers,
      timeoutMs: 8000,
    }
  );
  if (!resp.ok) {
    const json = await resp.json().catch(() => ({}));
    throw new Error(json?.error || 'تعذر حذف حدث جدول الرحلة.');
  }
}

// ============================================================================
// 2. Targeted Pilgrim Guide CRUD & Server-Polled Subscriptions
// ============================================================================

export function subscribeToPilgrimGuideItems(
  onData: (items: PilgrimGuideItem[]) => void
): () => void {
  return createServerPollingSubscription(
    async () => {
      const resp = await fetchWithTimeout(resolveApiUrl('/api/content/pilgrim-guides'), {
        method: 'GET',
        timeoutMs: 8000,
      });
      if (!resp.ok) return [];
      const json = await resp.json().catch(() => ({}));
      const rows = Array.isArray(json?.items) ? (json.items as PilgrimGuideItem[]) : [];
      return [...rows].sort(
        (a, b) => Date.parse(b.updatedAt || b.createdAt || '') - Date.parse(a.updatedAt || a.createdAt || '')
      );
    },
    onData,
    { intervalMs: SECONDARY_CATALOG_POLL_MS }
  );
}

export async function savePilgrimGuideItem(
  item: PilgrimGuideItem,
  actorName: string
): Promise<PilgrimGuideItem> {
  const cleanUrl =
    item.resourceUrl && isSafeProtectedDocumentUrl(item.resourceUrl)
      ? item.resourceUrl.trim()
      : undefined;

  const payload: PilgrimGuideItem = {
    ...item,
    title: item.title.trim().slice(0, 240),
    summary: item.summary.trim().slice(0, 500),
    content: item.content.trim().slice(0, 6000),
    resourceUrl: cleanUrl,
    updatedAt: new Date().toISOString(),
    updatedBy: actorName,
  };
  const headers = await buildVerifiedAdminHeaders();
  if (!headers.Authorization) {
    throw new Error('يلزم تسجيل الدخول بجلسة موثقة لحفظ عناصر دليل الحاج.');
  }
  const resp = await fetchWithTimeout(resolveApiUrl('/api/content/pilgrim-guides'), {
    method: 'POST',
    headers,
    timeoutMs: 10000,
    body: JSON.stringify(payload),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(json?.error || 'تعذر حفظ عنصر دليل الحاج.');
  }
  const saved = (json?.item as PilgrimGuideItem) || payload;
  recordAuditEvent({
    adminName: actorName,
    category: 'الباقات والإعلانات',
    action: `نشر/تحديث محتوى دليل الحاج: ${saved.title}`,
    target: `الفئة: ${saved.category} | الجمهور: ${saved.targetAudienceType}`,
  }).catch(() => {});
  return saved;
}

export async function deletePilgrimGuideItem(itemId: string): Promise<void> {
  const headers = await buildVerifiedAdminHeaders();
  if (!headers.Authorization) {
    throw new Error('يلزم تسجيل الدخول بجلسة موثقة لحذف عنصر دليل الحاج.');
  }
  const resp = await fetchWithTimeout(
    resolveApiUrl(`/api/content/pilgrim-guides/${encodeURIComponent(itemId)}`),
    {
      method: 'DELETE',
      headers,
      timeoutMs: 8000,
    }
  );
  if (!resp.ok) {
    const json = await resp.json().catch(() => ({}));
    throw new Error(json?.error || 'تعذر حذف عنصر دليل الحاج.');
  }
}

// ============================================================================
// 3. Automated Event-Driven Pilgrim Notifications (Server-Mediated)
// ============================================================================

export async function dispatchAutomatedNotificationsForPilgrim(
  pilgrim: Pick<Pilgrim, 'id' | 'nationalId'>,
  drafts: AutoPilgrimNotificationDraft[]
): Promise<void> {
  const cleanNat = String(pilgrim.nationalId || '').trim();
  if (!cleanNat || drafts.length === 0) return;

  try {
    const headers = await buildVerifiedAdminHeaders();
    if (!headers.Authorization) return;
    await fetchWithTimeout(resolveApiUrl('/api/content/portal-notifications/pilgrim'), {
      method: 'POST',
      headers,
      timeoutMs: 8000,
      body: JSON.stringify({
        nationalId: cleanNat,
        drafts,
      }),
    });
  } catch {
    // Non-blocking notification delivery
  }
}

export async function dispatchAudiencePortalNotification(params: {
  pilgrims?: Pilgrim[];
  targetAudienceType: 'all' | 'transport' | 'package' | 'group';
  targetAudienceValue?: string;
  eventType: PilgrimNotificationEventType;
  title: string;
  body: string;
  priority: 'urgent' | 'high' | 'normal';
}): Promise<number> {
  const headers = await buildVerifiedAdminHeaders();
  if (!headers.Authorization) {
    throw new Error('يلزم تسجيل الدخول بجلسة موثقة لبث إشعارات البوابة.');
  }
  const safeTitle = sanitizePublicBroadcastText(params.title).trim().slice(0, 200);
  const safeBody = sanitizePublicBroadcastText(params.body).trim().slice(0, 2000);
  const resp = await fetchWithTimeout(resolveApiUrl('/api/content/portal-notifications/broadcast'), {
    method: 'POST',
    headers,
    timeoutMs: 15000,
    body: JSON.stringify({
      targetAudienceType: params.targetAudienceType,
      targetAudienceValue: params.targetAudienceValue,
      eventType: params.eventType,
      title: safeTitle,
      body: safeBody,
      priority: params.priority,
    }),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(json?.error || 'تعذر بث التنبيه عبر الخادم.');
  }
  return Number(json?.sentCount || 0);
}

// ============================================================================
// 4. Isolated Server Subscriptions for Authenticated Pilgrim Portal
// ============================================================================

export function subscribeToOwnPilgrimNotifications(
  nationalId: string,
  onData: (items: PilgrimNotification[]) => void,
  registrationReference?: string
): () => void {
  const cleanNat = String(nationalId || '').trim();
  const cleanRef = String(registrationReference || '').trim();
  if (!cleanNat || !cleanRef) {
    onData([]);
    return () => {};
  }
  return createServerPollingSubscription(
    async () => {
      const resp = await fetchWithTimeout(resolveApiUrl('/api/pilgrim/portal/lookup'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        timeoutMs: 8000,
        body: JSON.stringify({
          nationalId: cleanNat,
          registrationReference: cleanRef,
        }),
      });
      if (!resp.ok) return [];
      const json = await resp.json().catch(() => ({}));
      const rows = Array.isArray(json?.notifications)
        ? (json.notifications as PilgrimNotification[])
        : [];
      rows.sort((a, b) => Date.parse(b.createdAt || '') - Date.parse(a.createdAt || ''));
      return rows;
    },
    onData,
    { intervalMs: SECONDARY_CATALOG_POLL_MS }
  );
}

export async function fetchOwnPilgrimJourneyRecord(
  pilgrimId: string,
  pilgrimCredentials?: { nationalId: string; registrationReference: string }
): Promise<PilgrimJourneyRecord | null> {
  const cleanId = String(pilgrimId || '').trim();
  if (!cleanId) return null;
  try {
    const headers: Record<string, string> = {};
    if (pilgrimCredentials?.nationalId && pilgrimCredentials?.registrationReference) {
      headers['X-Pilgrim-National-Id'] = pilgrimCredentials.nationalId.trim();
      headers['X-Pilgrim-Reference'] = pilgrimCredentials.registrationReference.trim();
    } else {
      const adminHeaders = await buildVerifiedAdminHeaders();
      Object.assign(headers, adminHeaders);
    }
    const resp = await fetchWithTimeout(
      resolveApiUrl(`/api/pilgrim-journey/record/${encodeURIComponent(cleanId)}`),
      { method: 'GET', headers, timeoutMs: 8000 }
    );
    if (!resp.ok) return null;
    const json = await resp.json().catch(() => ({}));
    return (json?.record as PilgrimJourneyRecord) || null;
  } catch {
    return null;
  }
}
