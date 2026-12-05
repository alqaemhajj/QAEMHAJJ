import type express from 'express';
import { getServerStore, stripUndefinedDeep, type ServerStoreAdapter } from './serverDb';
import type { Pilgrim, PilgrimNotification } from '../types';
import type { PilgrimJourneyRecord } from '../types/pilgrimJourney';
import type { JourneyScheduleEvent, PilgrimGuideItem } from '../types/pilgrimPortalExperience';
import {
  createDefaultJourneySchedule,
  createDefaultPilgrimGuideItems,
  filterGuideItemsForPilgrim,
  filterPilgrimSelfEditablePatch,
  filterScheduleForPilgrim,
} from '../utils/pilgrimPortalEngine';
import {
  resolvePilgrimFileNumber,
  resolvePilgrimFullName,
  resolvePilgrimSeasonYear,
} from '../utils/pilgrimJourneyEngine';
import { verifyConfirmationCardQueryParams } from '../utils/pilgrimConfirmationCard';
import { recordServerAuditEvent } from './governanceApi';

export interface PilgrimPortalAdapter {
  verifyPilgrimIdentity(nationalId: string, registrationReference: string): Promise<Pilgrim | null>;
  listAllPilgrimsForQrVerification(): Promise<Pilgrim[]>;
  getJourneyRecord(pilgrimId: string): Promise<PilgrimJourneyRecord | null>;
  listOwnNotifications(pilgrim: Pilgrim): Promise<PilgrimNotification[]>;
  getNotificationById(inboxId: string): Promise<PilgrimNotification | null>;
  markNotificationRead(inboxId: string, readAtIso: string): Promise<void>;
  incrementMasterNotificationReadCount?(notificationId: string): Promise<void>;
  markAllNotificationsRead?(pilgrim: Pilgrim, readAtIso: string): Promise<number>;
  listScheduleEvents(): Promise<JourneyScheduleEvent[]>;
  listGuideItems(): Promise<PilgrimGuideItem[]>;
  updatePilgrimSelfFields(pilgrimId: string, patch: Partial<Pilgrim>): Promise<Pilgrim | null>;
  saveFeedback?(feedbackDoc: Record<string, any>): Promise<void>;
  recordAudit?(params: Parameters<typeof recordServerAuditEvent>[0]): Promise<void>;
}

export async function verifyPilgrimDualCredentials(
  store: ServerStoreAdapter,
  nationalId: string,
  registrationReference: string
): Promise<Pilgrim | null> {
  const cleanId = String(nationalId || '').trim();
  const cleanRef = String(registrationReference || '').trim().toLowerCase();
  if (!cleanId || !cleanRef) return null;

  for (const candidateId of [`${cleanId}_1448`, cleanId]) {
    try {
      const p = await store.getDoc<Pilgrim>('pilgrims', candidateId);
      if (
        p &&
        String(p.nationalId || '').trim() === cleanId &&
        String(p.registrationReference || '').trim().toLowerCase() === cleanRef
      ) {
        return { ...p, id: p.id || candidateId };
      }
    } catch {
      // continue
    }
  }

  try {
    const matched = await store.queryEqual<Pilgrim>('pilgrims', 'nationalId', '==', cleanId);
    for (const p of matched) {
      if (String(p.registrationReference || '').trim().toLowerCase() === cleanRef) {
        return p;
      }
    }
  } catch {
    // fallback scan if store queryEqual isn't indexed
  }

  try {
    const all = await store.listCollection<Pilgrim>('pilgrims');
    return (
      all.find(
        (p) =>
          String(p.nationalId || '').trim() === cleanId &&
          String(p.registrationReference || '').trim().toLowerCase() === cleanRef
      ) || null
    );
  } catch {
    return null;
  }
}

/**
 * Strips staff-only private notes and internal fields from PilgrimJourneyRecord before sending to a pilgrim.
 */
export function sanitizeJourneyRecordForPilgrim(
  record: PilgrimJourneyRecord | null
): PilgrimJourneyRecord | null {
  if (!record) return null;
  return {
    ...record,
    // Pilgrims must NEVER see internal staff adminNotes or staff-internal tasks
    adminNotes: [],
    tasks: [],
  };
}

/**
 * Strips internal administrative notes from a Pilgrim record before sending to the pilgrim portal.
 */
export function sanitizePilgrimForSelfPortal(pilgrim: Pilgrim): Pilgrim {
  const copy = { ...pilgrim };
  // Never leak private internal admin notes to the pilgrim portal
  if ('adminNotes' in copy) {
    delete (copy as any).adminNotes;
  }
  return copy;
}

export function createFirestorePilgrimPortalAdapter(
  store: ServerStoreAdapter = getServerStore()
): PilgrimPortalAdapter {
  return {
    async verifyPilgrimIdentity(nationalId: string, registrationReference: string) {
      return verifyPilgrimDualCredentials(store, nationalId, registrationReference);
    },

    async listAllPilgrimsForQrVerification() {
      return store.listCollection<Pilgrim>('pilgrims');
    },

    async getJourneyRecord(pilgrimId: string) {
      return store.getDoc<PilgrimJourneyRecord>('pilgrim_journey_records', pilgrimId);
    },

    async listOwnNotifications(pilgrim: Pilgrim) {
      const ids = Array.from(new Set([pilgrim.nationalId.trim(), pilgrim.id.trim()].filter(Boolean)));
      const map = new Map<string, PilgrimNotification>();
      for (const key of ids) {
        try {
          const rows = await store.queryEqual<PilgrimNotification>('pilgrim_notifications', 'pilgrimId', '==', key);
          for (const d of rows) {
            map.set(d.id, d);
          }
        } catch {
          // continue
        }
      }
      return Array.from(map.values()).sort(
        (a, b) => Date.parse(b.createdAt || '') - Date.parse(a.createdAt || '')
      );
    },

    async getNotificationById(inboxId: string) {
      return store.getDoc<PilgrimNotification>('pilgrim_notifications', inboxId);
    },

    async markNotificationRead(inboxId: string, readAtIso: string) {
      await store.updateDoc('pilgrim_notifications', inboxId, {
        isRead: true,
        readAt: readAtIso,
      });
    },

    async incrementMasterNotificationReadCount(notificationId: string) {
      if (!notificationId) return;
      try {
        if (store.runTransaction) {
          await store.runTransaction(async (tx) => {
            const docData = await tx.get<Record<string, any>>('notifications', notificationId);
            if (!docData) return;
            const prevStats = (docData.stats && typeof docData.stats === 'object') ? docData.stats : {};
            const nextReadCount = Number(prevStats.readCount || 0) + 1;
            tx.update('notifications', notificationId, {
              stats: { ...prevStats, readCount: nextReadCount },
            });
          });
        } else {
          const docData = await store.getDoc<Record<string, any>>('notifications', notificationId);
          if (docData) {
            const prevStats = (docData.stats && typeof docData.stats === 'object') ? docData.stats : {};
            await store.updateDoc('notifications', notificationId, {
              stats: { ...prevStats, readCount: Number(prevStats.readCount || 0) + 1 },
            });
          }
        }
      } catch {
        // Ignore if notification is an automated ad-hoc notification without a master doc
      }
    },

    async markAllNotificationsRead(pilgrim: Pilgrim, readAtIso: string) {
      const ids = Array.from(new Set([pilgrim.nationalId.trim(), pilgrim.id.trim()].filter(Boolean)));
      let count = 0;
      const seen = new Set<string>();
      for (const key of ids) {
        const rows = await store.queryEqual<PilgrimNotification>('pilgrim_notifications', 'pilgrimId', '==', key);
        for (const d of rows) {
          if (seen.has(d.id)) continue;
          seen.add(d.id);
          if (!d.isRead) {
            await store.updateDoc('pilgrim_notifications', d.id, {
              isRead: true,
              readAt: readAtIso,
            });
            count += 1;
          }
        }
      }
      return count;
    },

    async listScheduleEvents() {
      return store.listCollection<JourneyScheduleEvent>('journey_schedule_events');
    },

    async listGuideItems() {
      return store.listCollection<PilgrimGuideItem>('pilgrim_guide_items');
    },

    async updatePilgrimSelfFields(pilgrimId: string, patch: Partial<Pilgrim>) {
      const existing = await store.getDoc<Pilgrim>('pilgrims', pilgrimId);
      if (!existing) return null;
      const merged: Pilgrim = { ...existing, ...patch };
      await store.setDoc('pilgrims', pilgrimId, stripUndefinedDeep(merged), { merge: true });
      return merged;
    },

    async saveFeedback(feedbackDoc: Record<string, any>) {
      const id = String(feedbackDoc.id || `fb-${Date.now()}`);
      await store.setDoc('feedback', id, stripUndefinedDeep(feedbackDoc));
    },

    async recordAudit(params) {
      await recordServerAuditEvent(params);
    },
  };
}

function extractPilgrimCredentials(req: express.Request): {
  nationalId: string;
  registrationReference: string;
} {
  const nationalId = String(
    req.header('X-Pilgrim-National-Id') || req.body?.nationalId || ''
  ).trim();
  const registrationReference = String(
    req.header('X-Pilgrim-Reference') || req.body?.registrationReference || ''
  ).trim();
  return { nationalId, registrationReference };
}

export function registerPilgrimPortalRoutes(
  app: express.Express,
  adapter: PilgrimPortalAdapter = createFirestorePilgrimPortalAdapter()
) {
  /**
   * 1. Verified Pilgrim Self-Portal Lookup (Dual Credentials -> Isolated Own Data Bundle)
   * Prevents exposing other pilgrims, adminNotes, or unrelated records to the browser.
   */
  app.post('/api/pilgrim/portal/lookup', async (req, res) => {
    try {
      const { nationalId, registrationReference } = extractPilgrimCredentials(req);
      if (!nationalId || !registrationReference) {
        res.status(400).json({
          error: 'يرجى إدخال رقم الهوية الوطنية ورقم التسجيل المرجعي معاً للتحقق.',
        });
        return;
      }

      const pilgrim = await adapter.verifyPilgrimIdentity(nationalId, registrationReference);
      if (!pilgrim) {
        await adapter.recordAudit?.({
          admin: null,
          category: 'بوابة الحاج والتسجيل',
          action: 'فشل تحقق دخول حاج إلى بوابة رحلتي (بيانات غير مطابقة)',
          target: `هوية: ${nationalId.slice(0, 4)}******`,
          result: 'مرفوض أمنياً',
        });
        res.status(401).json({
          error: 'بيانات التحقق غير مطابقة لأي حاج مسجل. يرجى التأكد من رقم الهوية ورقم التسجيل المرجعي.',
        });
        return;
      }

      const seasonYear = resolvePilgrimSeasonYear(pilgrim);
      const [rawJourney, notifications, rawSchedule, rawGuide] = await Promise.all([
        adapter.getJourneyRecord(pilgrim.id).catch(() => null),
        adapter.listOwnNotifications(pilgrim).catch(() => []),
        adapter.listScheduleEvents().catch(() => []),
        adapter.listGuideItems().catch(() => []),
      ]);

      const scheduleSource =
        rawSchedule.length > 0 ? rawSchedule : createDefaultJourneySchedule(seasonYear);
      const guideSource =
        rawGuide.length > 0 ? rawGuide : createDefaultPilgrimGuideItems(seasonYear);

      await adapter.recordAudit?.({
        admin: {
          uid: pilgrim.nationalId,
          email: pilgrim.nationalId,
          isAnonymous: false,
          adminName: resolvePilgrimFullName(pilgrim),
          adminRole: 'حاج مسجل (بوابة رحلتي)',
          canManageAdvisor: false,
          canManageSettings: false,
        },
        category: 'بوابة الحاج والتسجيل',
        action: 'دخول موثق من الخادم إلى واجهة رحلتي مع قافلة القائم',
        target: `رقم الملف: ${resolvePilgrimFileNumber(pilgrim)}`,
        result: 'نجاح',
      });

      res.json({
        ok: true,
        pilgrim: sanitizePilgrimForSelfPortal(pilgrim),
        journeyRecord: sanitizeJourneyRecordForPilgrim(rawJourney),
        notifications,
        scheduleEvents: filterScheduleForPilgrim(scheduleSource, pilgrim),
        guideItems: filterGuideItemsForPilgrim(guideSource, pilgrim),
      });
    } catch {
      res.status(500).json({ error: 'تعذر التحقق من بيانات ملف الحاج حالياً.' });
    }
  });

  /**
   * 2. Verified Pilgrim Self-Service Update (Strictly Whitelisted Fields Only — Anti-Tampering)
   */
  app.patch('/api/pilgrim/portal/self-update', async (req, res) => {
    try {
      const { nationalId, registrationReference } = extractPilgrimCredentials(req);
      const pilgrim = await adapter.verifyPilgrimIdentity(nationalId, registrationReference);
      if (!pilgrim) {
        res.status(401).json({ error: 'تعذر التحقق من هوية الحاج لتحديث البيانات.' });
        return;
      }

      const rawPatch = (req.body?.patch || req.body || {}) as Record<string, unknown>;
      const safePatch = filterPilgrimSelfEditablePatch(rawPatch);

      // Detect if caller explicitly attempted to tamper with protected admin fields
      const protectedAttemptedKeys = Object.keys(rawPatch).filter(
        (k) =>
          k !== 'nationalId' &&
          k !== 'registrationReference' &&
          k !== 'patch' &&
          !(k in safePatch)
      );

      if (Object.keys(safePatch).length === 0) {
        await adapter.recordAudit?.({
          admin: null,
          category: 'الأمان والمصادقة',
          action: 'منع محاولة تعديل حقول إدارية محظورة من بوابة الحاج',
          target: `${resolvePilgrimFullName(pilgrim)} (${pilgrim.id})`,
          details: `حقول مرفوضة: ${protectedAttemptedKeys.join(', ') || 'none'}`,
          result: 'مرفوض أمنياً',
        });
        res.status(403).json({
          error: 'غير مسموح بتعديل الحقول الإدارية أو المالية المعتمدة من بوابة الحاج.',
          rejectedFields: protectedAttemptedKeys,
        });
        return;
      }

      const updated = await adapter.updatePilgrimSelfFields(pilgrim.id, safePatch);
      if (!updated) {
        res.status(404).json({ error: 'ملف الحاج غير موجود.' });
        return;
      }

      const auditSummary =
        typeof req.body?.auditDetails === 'string' && req.body.auditDetails.trim()
          ? req.body.auditDetails.trim().slice(0, 600)
          : `الحقول المحدثة: ${Object.keys(safePatch).join('، ')}`;

      await adapter.recordAudit?.({
        admin: {
          uid: pilgrim.nationalId,
          email: pilgrim.nationalId,
          isAnonymous: false,
          adminName: resolvePilgrimFullName(pilgrim),
          adminRole: 'حاج مسجل (تحديث ذاتي)',
          canManageAdvisor: false,
          canManageSettings: false,
        },
        category: 'بوابة الحاج والتسجيل',
        action: 'تحديث ذاتي موثق لبيانات إقرار السداد أو التطعيم أو الإشعارات',
        target: `رقم الملف: ${resolvePilgrimFileNumber(pilgrim)}`,
        details: auditSummary,
        result: 'نجاح',
      });

      res.json({
        ok: true,
        pilgrim: sanitizePilgrimForSelfPortal(updated),
        updatedFields: Object.keys(safePatch),
        ignoredProtectedFields: protectedAttemptedKeys,
      });
    } catch {
      res.status(500).json({ error: 'تعذر حفظ التحديثات حالياً.' });
    }
  });

  /**
   * 3. Verified Pilgrim Mark Notification Read (Strict Ownership / IDOR Protection)
   */
  app.post('/api/pilgrim/portal/notifications/read', async (req, res) => {
    try {
      const { nationalId, registrationReference } = extractPilgrimCredentials(req);
      const pilgrim = await adapter.verifyPilgrimIdentity(nationalId, registrationReference);
      if (!pilgrim) {
        res.status(401).json({ error: 'يلزم التحقق من هوية الحاج لتحديث حالة الإشعار.' });
        return;
      }

      const inboxId = String(req.body?.inboxId || '').trim();
      if (!inboxId) {
        res.status(400).json({ error: 'معرف الإشعار مطلوب.' });
        return;
      }

      const notif = await adapter.getNotificationById(inboxId);
      if (!notif) {
        res.status(404).json({ error: 'الإشعار غير موجود.' });
        return;
      }

      // IDOR check: Ensure notification belongs strictly to the verified pilgrim
      const belongsToPilgrim =
        notif.pilgrimId === pilgrim.nationalId.trim() ||
        notif.pilgrimId === pilgrim.id.trim();
      if (!belongsToPilgrim) {
        await adapter.recordAudit?.({
          admin: null,
          category: 'الأمان والمصادقة',
          action: 'منع محاولة وصول غير مصرح لإشعار حاج آخر (IDOR)',
          target: inboxId,
          details: `الحاج الطالب: ${pilgrim.id} | صاحب الإشعار: ${notif.pilgrimId}`,
          result: 'مرفوض أمنياً',
        });
        res.status(403).json({ error: 'لا يمكنك تعديل إشعار لا يخص ملفك الشخصي.' });
        return;
      }

      const wasUnread = !notif.isRead;
      const readAtIso = new Date().toISOString();
      await adapter.markNotificationRead(inboxId, readAtIso);
      if (wasUnread && notif.notificationId && (adapter as any).incrementMasterNotificationReadCount) {
        await (adapter as any).incrementMasterNotificationReadCount(notif.notificationId).catch(() => {});
      }
      res.json({ ok: true, inboxId, readAt: readAtIso });
    } catch {
      res.status(500).json({ error: 'تعذر تحديث حالة الإشعار.' });
    }
  });

  app.post('/api/pilgrim/portal/notifications/read-all', async (req, res) => {
    try {
      const { nationalId, registrationReference } = extractPilgrimCredentials(req);
      const pilgrim = await adapter.verifyPilgrimIdentity(nationalId, registrationReference);
      if (!pilgrim) {
        res.status(401).json({ error: 'يلزم التحقق من هوية الحاج لتحديث حالة الإشعارات.' });
        return;
      }
      const readAtIso = new Date().toISOString();
      let markedCount = 0;
      if (adapter.markAllNotificationsRead) {
        markedCount = await adapter.markAllNotificationsRead(pilgrim, readAtIso);
      } else {
        const own = await adapter.listOwnNotifications(pilgrim);
        for (const n of own) {
          if (!n.isRead) {
            await adapter.markNotificationRead(n.id, readAtIso);
            markedCount += 1;
          }
        }
      }
      await adapter.recordAudit?.({
        admin: {
          uid: pilgrim.nationalId,
          email: pilgrim.nationalId,
          isAnonymous: false,
          adminName: resolvePilgrimFullName(pilgrim),
          adminRole: 'حاج مسجل (بوابة رحلتي)',
          canManageAdvisor: false,
          canManageSettings: false,
        },
        category: 'بوابة الحاج والتسجيل',
        action: 'تحديد جميع إشعارات الحاج كمقروءة',
        target: `رقم الملف: ${resolvePilgrimFileNumber(pilgrim)}`,
        details: `عدد الإشعارات المحدثة: ${markedCount}`,
        result: 'نجاح',
      });
      res.json({ ok: true, markedCount, readAt: readAtIso });
    } catch {
      res.status(500).json({ error: 'تعذر تحديث حالة الإشعارات.' });
    }
  });

  /**
   * 4. Public Non-PII Confirmation Card QR Verification Endpoint
   */
  app.get('/api/pilgrim/portal/verify-card', async (req, res) => {
    try {
      const verifyRef = String(req.query.verify || '').trim();
      const code = String(req.query.c || '').trim();
      if (!verifyRef) {
        res.status(400).json({ valid: false, error: 'رقم المرجع مطلوب للتحقق.' });
        return;
      }
      const pilgrims = await adapter.listAllPilgrimsForQrVerification();
      const summary = verifyConfirmationCardQueryParams(pilgrims, verifyRef, code);
      res.json(summary);
    } catch {
      res.status(500).json({ valid: false, error: 'تعذر التحقق من البطاقة حالياً.' });
    }
  });

  /**
   * 5. Verified Pilgrim Feedback Submission (Dual-Credential Verified — No Direct Browser Write)
   */
  app.post('/api/pilgrim/portal/feedback', async (req, res) => {
    try {
      const { nationalId, registrationReference } = extractPilgrimCredentials(req);
      const pilgrim = await adapter.verifyPilgrimIdentity(nationalId, registrationReference);
      if (!pilgrim) {
        res.status(401).json({ error: 'يلزم التحقق من هوية الحاج لإرسال التقييم والملاحظات.' });
        return;
      }

      const rating = Number(req.body?.rating || 0);
      if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
        res.status(400).json({ error: 'يجب اختيار تقييم صحيح بين 1 و 5 نجوم.' });
        return;
      }
      const comment = String(req.body?.comment || '').trim().slice(0, 1500);
      const nowIso = new Date().toISOString();
      const feedbackDoc = {
        id: `fb-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        pilgrimId: pilgrim.id,
        pilgrimNationalId: pilgrim.nationalId,
        pilgrimName: resolvePilgrimFullName(pilgrim),
        rating,
        comment,
        date: nowIso.split('T')[0],
        createdAt: nowIso,
      };

      if (adapter.saveFeedback) {
        await adapter.saveFeedback(feedbackDoc);
      } else {
        await getServerStore().setDoc('feedback', feedbackDoc.id, feedbackDoc);
      }

      await adapter.recordAudit?.({
        admin: {
          uid: pilgrim.nationalId,
          email: pilgrim.nationalId,
          isAnonymous: false,
          adminName: resolvePilgrimFullName(pilgrim),
          adminRole: 'حاج مسجل (تقييم الخدمة)',
          canManageAdvisor: false,
          canManageSettings: false,
        },
        category: 'بوابة الحاج والتسجيل',
        action: `إرسال تقييم تجربة حاج (${rating}/5)`,
        target: `رقم الملف: ${resolvePilgrimFileNumber(pilgrim)}`,
        result: 'نجاح',
      });

      res.status(201).json({ ok: true, feedback: feedbackDoc });
    } catch {
      res.status(500).json({ error: 'تعذر حفظ تقييمك حالياً.' });
    }
  });
}
