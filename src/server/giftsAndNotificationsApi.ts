import crypto from 'crypto';
import type express from 'express';
import type {
  GiftCommunication,
  GiftDistribution,
  NotificationItem,
  NotificationTargetType,
  Pilgrim,
  PilgrimNotification,
} from '../types';
import { sanitizePublicBroadcastText } from '../utils/pilgrimPortalEngine';
import {
  createDefaultAdminVerifier,
  enforceServerPolicy,
  type AdminVerifierFn,
} from './rbacPolicy';
import {
  getServerStore,
  stripUndefinedDeep,
  type ServerStoreAdapter,
} from './serverDb';
import { recordServerAuditEvent } from './governanceApi';

/**
 * Server-Protected Gifts & Notifications Dispatch API (Phase 6-B Requirement #5)
 *
 * Security & Reliability Guarantees:
 * 1. Enforces 5-role server RBAC on gifts (`gifts.view`/`gifts.edit`) and notifications
 *    (`notifications.view`/`notifications.dispatch`).
 * 2. Prevents accidental duplicate bulk notifications via idempotency keys and a 60-second
 *    content-fingerprint deduplication window (`HTTP 409 Conflict`).
 * 3. Uses an in-flight lock for scheduled notification processing so concurrent requests
 *    cannot double-deliver scheduled alerts.
 * 4. Sanitizes PII (National IDs, IBANs) on public broadcasts automatically on the server.
 * 5. Records dispatch counts, failures, and server audit trails.
 */

export function resolveNotificationRecipientsServer(
  targetType: NotificationTargetType,
  targetValue: string | undefined,
  pilgrims: Pilgrim[]
): Pilgrim[] {
  const active = pilgrims.filter(
    (p) =>
      p &&
      !p.isDeleted &&
      p.status !== 'محذوف' &&
      p.status !== 'معتذر' &&
      p.status !== 'مرفوض'
  );
  const val = String(targetValue || '').trim();

  switch (targetType) {
    case 'all':
      return active;
    case 'transport':
      return val ? active.filter((p) => String(p.transport || '').trim() === val) : active;
    case 'package':
      return val ? active.filter((p) => String(p.selectedPackage || '').trim() === val) : active;
    case 'bus':
      return val ? active.filter((p) => String(p.busNumber || '').trim() === val) : active;
    case 'flight':
      if (!val) return active.filter((p) => p.transport === 'طائرة');
      return active.filter((p) => {
        if (p.transport !== 'طائرة') return false;
        const lower = val.toLowerCase();
        return (
          String(p.flightNumberOutbound || '').trim().toLowerCase() === lower ||
          String(p.flightNumberReturn || '').trim().toLowerCase() === lower ||
          String(p.flightTicketNumber || '').trim().toLowerCase() === lower
        );
      });
    case 'gender':
      return val ? active.filter((p) => String(p.gender || '').trim() === val) : active;
    case 'individual':
      if (!val) return [];
      return active.filter(
        (p) =>
          String(p.nationalId || '').trim() === val ||
          String(p.id || '').trim() === val ||
          String(p.registrationReference || '').trim().toLowerCase() === val.toLowerCase()
      );
    default:
      return active;
  }
}

export interface RegisterGiftsAndNotificationsOptions {
  store?: ServerStoreAdapter;
  verifyAdmin?: AdminVerifierFn;
  skipRemoteAudit?: boolean;
}

export function registerGiftsAndNotificationsRoutes(
  app: express.Express,
  options: RegisterGiftsAndNotificationsOptions = {}
) {
  const store = options.store || getServerStore();
  const verifyAdmin = options.verifyAdmin || createDefaultAdminVerifier();
  const skipAudit = Boolean(options.skipRemoteAudit || options.store);

  // Per-router idempotency & dedup registry (prevents accidental double-click bulk sends)
  const recentDispatchFingerprints = new Map<string, { notificationId: string; expiresAt: number }>();
  const recentIdempotencyKeys = new Map<string, { notificationId: string; expiresAt: number }>();
  let scheduledProcessorInFlight = false;

  const auditSafe = (params: Parameters<typeof recordServerAuditEvent>[0]) => {
    if (skipAudit) return;
    void recordServerAuditEvent(params);
  };

  // =========================================================================
  // 1. GIFTS DISTRIBUTION & FOLLOW-UP ENDPOINTS
  // =========================================================================

  app.get('/api/gifts/distributions', async (req, res) => {
    const admin = await enforceServerPolicy({
      req,
      res,
      verifyAdmin,
      domain: 'gifts',
      action: 'view',
      targetLabel: '/api/gifts/distributions',
      skipRemoteAudit: skipAudit,
    });
    if (!admin) return;

    try {
      const list = await store.listCollection<GiftDistribution>('gift_distributions');
      res.json({ ok: true, distributions: list });
    } catch {
      res.status(500).json({ error: 'تعذر تحميل سجل توزيع الهدايا.' });
    }
  });

  app.get('/api/gifts/communications', async (req, res) => {
    const admin = await enforceServerPolicy({
      req,
      res,
      verifyAdmin,
      domain: 'gifts',
      action: 'view',
      targetLabel: '/api/gifts/communications',
      skipRemoteAudit: skipAudit,
    });
    if (!admin) return;

    try {
      const list = await store.listCollection<GiftCommunication>('gift_communications');
      res.json({ ok: true, communications: list });
    } catch {
      res.status(500).json({ error: 'تعذر تحميل سجل متابعة الهدايا.' });
    }
  });

  app.post('/api/gifts/distributions', async (req, res) => {
    const admin = await enforceServerPolicy({
      req,
      res,
      verifyAdmin,
      domain: 'gifts',
      action: 'edit',
      targetLabel: '/api/gifts/distributions',
      skipRemoteAudit: skipAudit,
    });
    if (!admin) return;

    try {
      const gift = (req.body?.gift || req.body) as Partial<GiftDistribution>;
      const nationalId = String(gift.nationalId || '').trim();
      if (!nationalId) {
        res.status(400).json({ error: 'رقم هوية الحاج مطلوب لتوثيق تسليم الهدية.' });
        return;
      }

      const validStatuses = new Set([
        'not_delivered',
        'delivered_direct',
        'delivered_proxy',
        'pending_followup',
        'declined',
      ]);
      const status = String(gift.status || 'not_delivered');
      if (!validStatuses.has(status)) {
        res.status(400).json({ error: 'حالة تسليم الهدية غير صالحة.' });
        return;
      }

      const docId = String(gift.id || `gift-${nationalId}`).trim();
      const nowIso = new Date().toISOString();
      const saved: GiftDistribution = stripUndefinedDeep({
        ...gift,
        id: docId,
        nationalId,
        status: status as GiftDistribution['status'],
        deliveredBy:
          status === 'delivered_direct' || status === 'delivered_proxy'
            ? gift.deliveredBy || admin.adminName
            : gift.deliveredBy,
        updatedAt: nowIso,
      }) as GiftDistribution;

      await store.setDoc('gift_distributions', docId, saved);

      auditSafe({
        admin,
        category: 'إدارة الحجاج',
        action: `تحديث سجل توزيع الهدية (${status})`,
        target: `${saved.pilgrimName || nationalId} (${nationalId})`,
        result: 'نجاح',
      });

      res.json({ ok: true, distribution: saved });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر حفظ سجل تسليم الهدية.' });
    }
  });

  app.post('/api/gifts/followups', async (req, res) => {
    const admin = await enforceServerPolicy({
      req,
      res,
      verifyAdmin,
      domain: 'gifts',
      action: 'edit',
      targetLabel: '/api/gifts/followups',
      skipRemoteAudit: skipAudit,
    });
    if (!admin) return;

    try {
      const communication = req.body?.communication as Partial<GiftCommunication> | undefined;
      const distribution = req.body?.distribution as Partial<GiftDistribution> | undefined;
      if (!communication || !distribution || !String(distribution.nationalId || '').trim()) {
        res.status(400).json({ error: 'بيانات المتابعة وسجل الهدية مطلوبة.' });
        return;
      }

      const nowIso = new Date().toISOString();
      const commId = String(communication.id || `comm-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`).trim();
      const giftId = String(distribution.id || `gift-${distribution.nationalId}`).trim();

      const savedComm: GiftCommunication = stripUndefinedDeep({
        ...communication,
        id: commId,
        contactStaff: communication.contactStaff || admin.adminName,
        createdAt: communication.createdAt || nowIso,
      }) as GiftCommunication;

      const savedGift: GiftDistribution = stripUndefinedDeep({
        ...distribution,
        id: giftId,
        updatedAt: nowIso,
      }) as GiftDistribution;

      await store.setDoc('gift_communications', commId, savedComm);
      await store.setDoc('gift_distributions', giftId, savedGift);

      auditSafe({
        admin,
        category: 'إدارة الحجاج',
        action: 'تسجيل متابعة تواصل لتسليم هدية عبر الخادم',
        target: `${savedGift.pilgrimName || savedGift.nationalId}`,
        result: 'نجاح',
      });

      res.status(201).json({
        ok: true,
        communication: savedComm,
        distribution: savedGift,
      });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر حفظ سجل المتابعة.' });
    }
  });

  // =========================================================================
  // 2. NOTIFICATIONS READ & IDEMPOTENT BULK DISPATCH ENDPOINTS
  // =========================================================================

  app.get('/api/notifications', async (req, res) => {
    const admin = await enforceServerPolicy({
      req,
      res,
      verifyAdmin,
      domain: 'notifications',
      action: 'view',
      targetLabel: '/api/notifications',
      skipRemoteAudit: skipAudit,
    });
    if (!admin) return;

    try {
      const list = await store.listCollection<NotificationItem>('notifications');
      list.sort((a, b) => Date.parse(b.createdAt || '') - Date.parse(a.createdAt || ''));
      res.json({ ok: true, notifications: list });
    } catch {
      res.status(500).json({ error: 'تعذر تحميل سجل الإشعارات.' });
    }
  });

  app.post('/api/notifications/dispatch', async (req, res) => {
    const admin = await enforceServerPolicy({
      req,
      res,
      verifyAdmin,
      domain: 'notifications',
      action: 'dispatch',
      targetLabel: '/api/notifications/dispatch',
      skipRemoteAudit: skipAudit,
    });
    if (!admin) return;

    try {
      const body = (req.body || {}) as Partial<NotificationItem> & { idempotencyKey?: string };
      const rawTitle = String(body.title || '').trim();
      const rawBody = String(body.body || '').trim();
      if (!rawTitle || !rawBody) {
        res.status(400).json({ error: 'عنوان الإشعار ومحتواه حقول إلزامية.' });
        return;
      }

      const targetType = (body.targetType || 'all') as NotificationTargetType;
      const targetValue = body.targetValue ? String(body.targetValue).trim() : undefined;
      const deliveryType = body.deliveryType === 'scheduled' ? 'scheduled' : 'instant';
      const nowMs = Date.now();

      // Prune expired dedup entries
      for (const [k, v] of recentDispatchFingerprints.entries()) {
        if (v.expiresAt < nowMs) recentDispatchFingerprints.delete(k);
      }
      for (const [k, v] of recentIdempotencyKeys.entries()) {
        if (v.expiresAt < nowMs) recentIdempotencyKeys.delete(k);
      }

      // 1. Explicit Idempotency Key check
      const idempotencyKey = String(req.header('X-Idempotency-Key') || body.idempotencyKey || '').trim();
      if (idempotencyKey && recentIdempotencyKeys.has(idempotencyKey)) {
        const dup = recentIdempotencyKeys.get(idempotencyKey)!;
        res.status(409).json({
          ok: false,
          duplicate: true,
          notificationId: dup.notificationId,
          error: 'تم استلام طلب إرسال مطابق مسبقاً (حماية منع تكرار الإرسال الجماعي).',
        });
        return;
      }

      // 2. Content + Audience 60-second fingerprint dedup check
      const contentFingerprint = crypto
        .createHash('sha256')
        .update(`${targetType}::${targetValue || ''}::${rawTitle}::${rawBody}`)
        .digest('hex');
      if (recentDispatchFingerprints.has(contentFingerprint)) {
        const dup = recentDispatchFingerprints.get(contentFingerprint)!;
        res.status(409).json({
          ok: false,
          duplicate: true,
          notificationId: dup.notificationId,
          error: 'تم إرسال نفس الإشعار لنفس الفئة قبل قليل؛ تم إيقاف التكرار غير المقصود تلقائياً.',
        });
        return;
      }

      const allPilgrims = await store.listCollection<Pilgrim>('pilgrims');
      const recipients = resolveNotificationRecipientsServer(targetType, targetValue, allPilgrims);

      const isInstant =
        deliveryType === 'instant' ||
        !body.scheduledAt ||
        new Date(body.scheduledAt).getTime() <= nowMs + 60_000;

      const isGeneralBroadcast = targetType !== 'individual';
      const safeTitle = isGeneralBroadcast ? sanitizePublicBroadcastText(rawTitle) : rawTitle;
      const safeBody = isGeneralBroadcast ? sanitizePublicBroadcastText(rawBody) : rawBody;

      const nowIso = new Date(nowMs).toISOString();
      const notifId = String(body.id || `notif_${nowMs}_${crypto.randomBytes(3).toString('hex')}`).trim();

      let sentCount = 0;
      let failureCount = 0;
      const errors: string[] = [];

      if (isInstant && recipients.length > 0) {
        for (const pilgrim of recipients) {
          const cleanNat = String(pilgrim.nationalId || '').trim();
          if (!cleanNat) continue;
          const inboxId = `${notifId}_${cleanNat}`;
          const inboxItem: PilgrimNotification = {
            id: inboxId,
            notificationId: notifId,
            pilgrimId: cleanNat,
            title: safeTitle,
            body: safeBody,
            priority: body.priority || 'normal',
            isRead: false,
            createdAt: nowIso,
          };
          try {
            await store.setDoc('pilgrim_notifications', inboxId, {
              ...inboxItem,
              updatedAtIso: nowIso,
            });
            sentCount += 1;
          } catch (err: any) {
            failureCount += 1;
            if (errors.length < 10) errors.push(`${cleanNat}: ${String(err?.message || err)}`);
          }
        }
      }

      const fullNotification: NotificationItem = stripUndefinedDeep({
        id: notifId,
        title: safeTitle,
        body: safeBody,
        priority: body.priority || 'normal',
        targetType,
        targetValue,
        deliveryType,
        scheduledAt: body.scheduledAt,
        status: isInstant ? 'sent' : 'scheduled',
        sentAt: isInstant ? nowIso : undefined,
        createdAt: body.createdAt || nowIso,
        createdBy: {
          adminId: admin.uid,
          adminName: admin.adminName,
          role: admin.adminRole,
        },
        stats: {
          targetCount: recipients.length,
          sentCount,
          readCount: 0,
          failureCount,
        },
      }) as NotificationItem;

      await store.setDoc('notifications', notifId, fullNotification);

      recentDispatchFingerprints.set(contentFingerprint, {
        notificationId: notifId,
        expiresAt: nowMs + 60_000,
      });
      if (idempotencyKey) {
        recentIdempotencyKeys.set(idempotencyKey, {
          notificationId: notifId,
          expiresAt: nowMs + 10 * 60_000,
        });
      }

      auditSafe({
        admin,
        category: 'الباقات والإعلانات',
        action: isInstant
          ? `إرسال إشعار فوري عبر الخادم: ${safeTitle}`
          : `جدولة إشعار عبر الخادم: ${safeTitle}`,
        target: `المستهدفون: ${recipients.length} حاج (${targetType}: ${targetValue || 'الكل'})`,
        details: `نجح: ${sentCount} | فشل: ${failureCount}`,
        result: failureCount > 0 && sentCount === 0 ? 'فشل' : 'نجاح',
      });

      res.status(201).json({
        ok: true,
        success: true,
        notification: fullNotification,
        targetCount: recipients.length,
        sentCount,
        failureCount,
        ...(errors.length > 0 ? { errors } : {}),
      });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err?.message || 'تعذر إرسال الإشعار.' });
    }
  });

  app.post('/api/notifications/process-scheduled', async (req, res) => {
    const admin = await enforceServerPolicy({
      req,
      res,
      verifyAdmin,
      domain: 'notifications',
      action: 'dispatch',
      targetLabel: '/api/notifications/process-scheduled',
      skipRemoteAudit: skipAudit,
    });
    if (!admin) return;

    if (scheduledProcessorInFlight) {
      res.json({ ok: true, processedCount: 0, skipped: 'in_flight' });
      return;
    }

    scheduledProcessorInFlight = true;
    try {
      const [allNotifs, allPilgrims] = await Promise.all([
        store.listCollection<NotificationItem>('notifications'),
        store.listCollection<Pilgrim>('pilgrims'),
      ]);

      const nowMs = Date.now();
      let processedCount = 0;

      for (const notif of allNotifs) {
        if (notif.status !== 'scheduled' || !notif.scheduledAt) continue;
        const schedMs = new Date(notif.scheduledAt).getTime();
        if (!Number.isFinite(schedMs) || schedMs > nowMs) continue;

        const recipients = resolveNotificationRecipientsServer(
          notif.targetType,
          notif.targetValue,
          allPilgrims
        );
        const sentAt = new Date().toISOString();
        let sentCount = 0;
        let failureCount = 0;

        for (const pilgrim of recipients) {
          const cleanNat = String(pilgrim.nationalId || '').trim();
          if (!cleanNat) continue;
          const inboxId = `${notif.id}_${cleanNat}`;
          try {
            await store.setDoc('pilgrim_notifications', inboxId, {
              id: inboxId,
              notificationId: notif.id,
              pilgrimId: cleanNat,
              title: notif.title,
              body: notif.body,
              priority: notif.priority,
              isRead: false,
              createdAt: sentAt,
              updatedAtIso: sentAt,
            });
            sentCount += 1;
          } catch {
            failureCount += 1;
          }
        }

        await store.updateDoc('notifications', notif.id, {
          status: 'sent',
          sentAt,
          stats: {
            ...(notif.stats || { readCount: 0 }),
            targetCount: recipients.length,
            sentCount,
            failureCount,
          },
        });
        processedCount += 1;
      }

      res.json({ ok: true, processedCount });
    } catch {
      res.status(500).json({ error: 'تعذر معالجة الإشعارات المجدولة.' });
    } finally {
      scheduledProcessorInFlight = false;
    }
  });
}
