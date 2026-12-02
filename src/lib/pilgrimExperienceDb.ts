import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  onSnapshot,
  query,
  serverTimestamp,
  where,
  writeBatch,
} from 'firebase/firestore';
import { db } from './firebase';
import { recordActivityLog, setDocument, subscribeToCollection } from './db';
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
  matchesPilgrimAudience,
  sanitizePublicBroadcastText,
} from '../utils/pilgrimPortalEngine';

export const JOURNEY_SCHEDULE_COLLECTION = 'journey_schedule_events';
export const PILGRIM_GUIDE_COLLECTION = 'pilgrim_guide_items';

// ============================================================================
// 1. Journey Schedule CRUD & Real-time Subscriptions
// ============================================================================

export function subscribeToJourneySchedule(
  onData: (events: JourneyScheduleEvent[]) => void
): () => void {
  return subscribeToCollection<JourneyScheduleEvent>(JOURNEY_SCHEDULE_COLLECTION, (rows) => {
    const sorted = [...rows].sort((a, b) => (a.order ?? 99) - (b.order ?? 99));
    onData(sorted);
  });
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
  await setDocument(JOURNEY_SCHEDULE_COLLECTION, payload.id, payload);
  recordActivityLog({
    adminId: actorName,
    adminName: actorName,
    category: 'إدارة الحجاج',
    action: `تحديث جدول الرحلة: ${payload.title}`,
    target: `${payload.date} (${payload.time})`,
  }).catch(() => {});
  return payload;
}

export async function deleteJourneyScheduleEvent(eventId: string): Promise<void> {
  await deleteDoc(doc(db, JOURNEY_SCHEDULE_COLLECTION, eventId));
}

// ============================================================================
// 2. Targeted Pilgrim Guide CRUD & Real-time Subscriptions
// ============================================================================

export function subscribeToPilgrimGuideItems(
  onData: (items: PilgrimGuideItem[]) => void
): () => void {
  return subscribeToCollection<PilgrimGuideItem>(PILGRIM_GUIDE_COLLECTION, (rows) => {
    const sorted = [...rows].sort(
      (a, b) => Date.parse(b.updatedAt || b.createdAt || '') - Date.parse(a.updatedAt || a.createdAt || '')
    );
    onData(sorted);
  });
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
  await setDocument(PILGRIM_GUIDE_COLLECTION, payload.id, payload);
  recordActivityLog({
    adminId: actorName,
    adminName: actorName,
    category: 'الباقات والإعلانات',
    action: `نشر/تحديث محتوى دليل الحاج: ${payload.title}`,
    target: `الفئة: ${payload.category} | الجمهور: ${payload.targetAudienceType}`,
  }).catch(() => {});
  return payload;
}

export async function deletePilgrimGuideItem(itemId: string): Promise<void> {
  await deleteDoc(doc(db, PILGRIM_GUIDE_COLLECTION, itemId));
}

// ============================================================================
// 3. Automated Event-Driven Pilgrim Notifications (Strictly Isolated)
// ============================================================================

/**
 * Sends one or more automatic personal notifications directly to a specific pilgrim's
 * inbox (`pilgrim_notifications`) with unread tracking. Never visible to other pilgrims.
 */
export async function dispatchAutomatedNotificationsForPilgrim(
  pilgrim: Pick<Pilgrim, 'id' | 'nationalId'>,
  drafts: AutoPilgrimNotificationDraft[]
): Promise<void> {
  const cleanNat = String(pilgrim.nationalId || '').trim();
  if (!cleanNat || drafts.length === 0) return;

  try {
    const nowIso = new Date().toISOString();
    const batch = writeBatch(db);
    for (let i = 0; i < drafts.length; i += 1) {
      const d = drafts[i];
      const notifId = `auto_${d.eventType}_${Date.now()}_${i}`;
      const inboxId = `${notifId}_${cleanNat}`;
      const ref = doc(db, 'pilgrim_notifications', inboxId);
      batch.set(ref, {
        id: inboxId,
        notificationId: notifId,
        pilgrimId: cleanNat,
        title: d.title.slice(0, 200),
        body: d.body.slice(0, 2000),
        priority: d.priority,
        eventType: d.eventType,
        isRead: false,
        createdAt: nowIso,
        updatedAt: serverTimestamp(),
      });
    }
    await batch.commit();
  } catch {
    // Non-blocking notification delivery
  }
}

/**
 * Broadcasts a public/targeted notification (e.g., new instructions or assembly schedule update)
 * strictly sanitized to ensure NO private pilgrim PII is ever leaked in shared announcements.
 */
export async function dispatchAudiencePortalNotification(params: {
  pilgrims: Pilgrim[];
  targetAudienceType: 'all' | 'transport' | 'package' | 'group';
  targetAudienceValue?: string;
  eventType: PilgrimNotificationEventType;
  title: string;
  body: string;
  priority: 'urgent' | 'high' | 'normal';
}): Promise<number> {
  const safeTitle = sanitizePublicBroadcastText(params.title).trim().slice(0, 200);
  const safeBody = sanitizePublicBroadcastText(params.body).trim().slice(0, 2000);
  const recipients = params.pilgrims.filter(
    (p) =>
      !p.isDeleted &&
      p.status !== 'محذوف' &&
      p.status !== 'مرفوض' &&
      p.status !== 'معتذر' &&
      matchesPilgrimAudience(params.targetAudienceType, params.targetAudienceValue, p)
  );
  if (recipients.length === 0) return 0;

  const nowIso = new Date().toISOString();
  const notifGroupId = `portal_${params.eventType}_${Date.now()}`;
  const BATCH_SIZE = 400;
  for (let i = 0; i < recipients.length; i += BATCH_SIZE) {
    const chunk = recipients.slice(i, i + BATCH_SIZE);
    const batch = writeBatch(db);
    for (const p of chunk) {
      const cleanNat = String(p.nationalId || '').trim();
      if (!cleanNat) continue;
      const inboxId = `${notifGroupId}_${cleanNat}`;
      batch.set(doc(db, 'pilgrim_notifications', inboxId), {
        id: inboxId,
        notificationId: notifGroupId,
        pilgrimId: cleanNat,
        title: safeTitle,
        body: safeBody,
        priority: params.priority,
        eventType: params.eventType,
        isRead: false,
        createdAt: nowIso,
        updatedAt: serverTimestamp(),
      });
    }
    await batch.commit();
  }
  return recipients.length;
}

// ============================================================================
// 4. Isolated Subscriptions for Authenticated Pilgrim Portal
// ============================================================================

export function subscribeToOwnPilgrimNotifications(
  nationalId: string,
  onData: (items: PilgrimNotification[]) => void
): () => void {
  const cleanNat = String(nationalId || '').trim();
  if (!cleanNat) {
    onData([]);
    return () => {};
  }
  const q = query(
    collection(db, 'pilgrim_notifications'),
    where('pilgrimId', '==', cleanNat)
  );
  return onSnapshot(
    q,
    (snap) => {
      const rows: PilgrimNotification[] = snap.docs.map((d) => ({
        ...(d.data() as PilgrimNotification),
        id: d.id,
      }));
      rows.sort((a, b) => Date.parse(b.createdAt || '') - Date.parse(a.createdAt || ''));
      onData(rows);
    },
    () => {
      onData([]);
    }
  );
}

export async function fetchOwnPilgrimJourneyRecord(
  pilgrimId: string
): Promise<PilgrimJourneyRecord | null> {
  const cleanId = String(pilgrimId || '').trim();
  if (!cleanId) return null;
  try {
    const snap = await getDoc(doc(db, 'pilgrim_journey_records', cleanId));
    return snap.exists() ? (snap.data() as PilgrimJourneyRecord) : null;
  } catch {
    return null;
  }
}
