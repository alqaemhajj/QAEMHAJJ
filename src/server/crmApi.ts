import type express from 'express';
import { getServerStore, stripUndefinedDeep, type ServerStoreAdapter } from './serverDb';
import type { Pilgrim } from '../types';
import type {
  CrmDepartment,
  CrmSettingsConfig,
  CrmTicket,
  CrmTicketAttachment,
  CrmTicketPriority,
  CrmTicketStatus,
} from '../types/crm';
import { CRM_DEPARTMENTS_LIST } from '../types/crm';
import {
  appendMessageToTicket,
  applyPilgrimRatingToTicket,
  applyTicketStatusAndMetaUpdate,
  buildNewCrmTicket,
  computeCrmMetrics,
  createDefaultCrmConfig,
  evaluateCrmRolePermission,
  filterTicketsForPilgrim,
  isSafeAttachmentUrl,
  matchesPilgrimOwner,
  sanitizeTicketForPilgrim,
  transferTicketToDepartment,
} from '../utils/crmEngine';
import { resolvePilgrimFullName } from '../utils/pilgrimJourneyEngine';
import { verifyAdminRequest, type VerifiedAdminContext } from './firestoreRest';
import { recordServerAuditEvent } from './governanceApi';

export interface CrmDataAdapter {
  verifyPilgrimIdentity(nationalId: string, registrationReference: string): Promise<Pilgrim | null>;
  listAllTickets(): Promise<CrmTicket[]>;
  listTicketsByPilgrim(pilgrim: Pick<Pilgrim, 'id' | 'nationalId'>): Promise<CrmTicket[]>;
  getTicketById(ticketId: string): Promise<CrmTicket | null>;
  saveTicket(ticket: CrmTicket): Promise<CrmTicket>;
  mutateTicketAtomic(
    ticketId: string,
    mutator: (live: CrmTicket) => CrmTicket
  ): Promise<CrmTicket | null>;
  getConfig(): Promise<CrmSettingsConfig>;
  saveConfig(config: CrmSettingsConfig): Promise<CrmSettingsConfig>;
  getPilgrimById(pilgrimId: string): Promise<Pilgrim | null>;
  syncJourneyTimeline?: (
    ticket: CrmTicket,
    title: string,
    details: string,
    actorName: string
  ) => Promise<void>;
}

function stripUndefined<T>(obj: T): T {
  if (obj === null || obj === undefined) return obj;
  if (Array.isArray(obj)) return obj.map((v) => stripUndefined(v)) as unknown as T;
  if (typeof obj === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(obj as Record<string, any>)) {
      if (v !== undefined) out[k] = stripUndefined(v);
    }
    return out as T;
  }
  return obj;
}

export function createFirestoreCrmAdapter(
  store: ServerStoreAdapter = getServerStore()
): CrmDataAdapter {
  return {
    async verifyPilgrimIdentity(nationalId: string, registrationReference: string): Promise<Pilgrim | null> {
      const cleanNat = String(nationalId || '').trim();
      const cleanRef = String(registrationReference || '').trim().toUpperCase();
      if (!cleanNat || !cleanRef) return null;

      const matched = await store.queryEqual<Pilgrim>('pilgrims', 'nationalId', '==', cleanNat);
      for (const p of matched) {
        if (p.isDeleted) continue;
        const storedRef = String(p.registrationReference || '').trim().toUpperCase();
        if (storedRef && storedRef === cleanRef) {
          return p;
        }
      }
      return null;
    },

    async listAllTickets(): Promise<CrmTicket[]> {
      const docs = await store.listCollection<CrmTicket>('crm_tickets');
      return docs.sort((a, b) => Date.parse(b.updatedAt || b.createdAt) - Date.parse(a.updatedAt || a.createdAt));
    },

    async listTicketsByPilgrim(pilgrim: Pick<Pilgrim, 'id' | 'nationalId'>): Promise<CrmTicket[]> {
      const cleanNat = String(pilgrim.nationalId || '').trim();
      if (!cleanNat) return [];
      const raw = await store.queryEqual<CrmTicket>('crm_tickets', 'pilgrimNationalId', '==', cleanNat);
      return filterTicketsForPilgrim(raw, pilgrim);
    },

    async getTicketById(ticketId: string): Promise<CrmTicket | null> {
      return store.getDoc<CrmTicket>('crm_tickets', ticketId);
    },

    async saveTicket(ticket: CrmTicket): Promise<CrmTicket> {
      await store.setDoc('crm_tickets', ticket.id, stripUndefinedDeep(ticket));
      return ticket;
    },

    async mutateTicketAtomic(
      ticketId: string,
      mutator: (live: CrmTicket) => CrmTicket
    ): Promise<CrmTicket | null> {
      if (store.runTransaction) {
        return store.runTransaction(async (tx) => {
          const live = await tx.get<CrmTicket>('crm_tickets', ticketId);
          if (!live) return null;
          const updated = mutator(live);
          tx.set('crm_tickets', ticketId, stripUndefinedDeep(updated));
          return updated;
        });
      }
      const live = await store.getDoc<CrmTicket>('crm_tickets', ticketId);
      if (!live) return null;
      const updated = mutator(live);
      await store.setDoc('crm_tickets', ticketId, stripUndefinedDeep(updated));
      return updated;
    },

    async getConfig(): Promise<CrmSettingsConfig> {
      const data = await store.getDoc<CrmSettingsConfig>('settings', 'crm_config');
      if (data && Array.isArray(data.categories) && data.categories.length > 0) {
        return data;
      }
      return createDefaultCrmConfig();
    },

    async saveConfig(config: CrmSettingsConfig): Promise<CrmSettingsConfig> {
      await store.setDoc('settings', 'crm_config', stripUndefinedDeep(config));
      return config;
    },

    async getPilgrimById(pilgrimId: string): Promise<Pilgrim | null> {
      return store.getDoc<Pilgrim>('pilgrims', pilgrimId);
    },
  };
}

export interface RegisterCrmRoutesOptions {
  adapter?: CrmDataAdapter;
  verifyAdmin?: (req: express.Request) => Promise<{ ok: boolean; admin?: VerifiedAdminContext; status?: number; error?: string }>;
}

export function registerCrmRoutes(app: express.Express, options: RegisterCrmRoutesOptions = {}) {
  const adapter = options.adapter || createFirestoreCrmAdapter();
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

  const auditSafe = (params: Parameters<typeof recordServerAuditEvent>[0]) => {
    if (options.adapter) return; // Keep isolated test adapters off production Firestore logs
    void recordServerAuditEvent(params);
  };

  // Public/shared safe CRM metadata (ticket categories & SLA thresholds, zero PII)
  app.get('/api/crm/config', async (_req, res) => {
    try {
      const config = await adapter.getConfig();
      res.json({ ok: true, config });
    } catch {
      res.json({ ok: true, config: createDefaultCrmConfig() });
    }
  });

  // =========================================================================
  // 1. PILGRIM-OWNED CRM ENDPOINTS (Strict Server-Side Dual-Credential Isolation)
  // =========================================================================

  const resolveVerifiedPilgrimFromReq = async (req: express.Request): Promise<Pilgrim | null> => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const nationalId = String(
      req.header('X-Pilgrim-National-Id') || body.nationalId || ''
    ).trim();
    const registrationReference = String(
      req.header('X-Pilgrim-Reference') || body.registrationReference || ''
    ).trim();
    if (!nationalId || !registrationReference) return null;
    return adapter.verifyPilgrimIdentity(nationalId, registrationReference);
  };

  // List ONLY the authenticated pilgrim's own tickets (internal staff notes stripped server-side)
  app.post('/api/crm/pilgrim/tickets/list', async (req, res) => {
    try {
      const pilgrim = await resolveVerifiedPilgrimFromReq(req);
      if (!pilgrim) {
        return res.status(401).json({
          error: 'تعذر التحقق من هوية الحاج (رقم الهوية والرقم المرجعي مطلوبان).',
        });
      }
      const ownTickets = await adapter.listTicketsByPilgrim(pilgrim);
      return res.json({
        ok: true,
        pilgrimId: pilgrim.id,
        tickets: ownTickets.map(sanitizeTicketForPilgrim),
      });
    } catch {
      return res.status(500).json({ error: 'حدث خطأ أثناء تحميل طلبات الحاج.' });
    }
  });

  // Get a single ticket strictly verified against pilgrim owner (prevents IDOR / ticket ID tampering)
  app.post('/api/crm/pilgrim/tickets/get', async (req, res) => {
    try {
      const pilgrim = await resolveVerifiedPilgrimFromReq(req);
      if (!pilgrim) {
        return res.status(401).json({
          error: 'تعذر التحقق من هوية الحاج.',
        });
      }
      const ticketId = String(req.body?.ticketId || '').trim();
      if (!ticketId) {
        return res.status(400).json({ error: 'معرّف الطلب مطلوب.' });
      }
      const ticket = await adapter.getTicketById(ticketId);
      if (!ticket) {
        return res.status(404).json({ error: 'الطلب غير موجود.' });
      }
      if (!matchesPilgrimOwner(ticket, pilgrim)) {
        auditSafe({
          category: 'الأمن والحوكمة',
          action: 'محاولة وصول حاج إلى طلب حاج آخر (IDOR Blocked)',
          target: `crm_tickets/${ticketId}`,
          details: `حاج صاحب هوية ${pilgrim.nationalId} حاول قراءة تذكرة لا تخصه`,
          result: 'مرفوض أمنياً',
        });
        return res.status(403).json({
          error: 'غير مصرح بالاطلاع على طلب لا يعود لملفك الشخصي.',
        });
      }
      return res.json({ ok: true, ticket: sanitizeTicketForPilgrim(ticket) });
    } catch {
      return res.status(500).json({ error: 'حدث خطأ أثناء استرجاع تفاصيل الطلب.' });
    }
  });

  // Create a ticket as verified pilgrim (server forces owner identity & safe attachments)
  app.post('/api/crm/pilgrim/tickets', async (req, res) => {
    try {
      const pilgrim = await resolveVerifiedPilgrimFromReq(req);
      if (!pilgrim) {
        return res.status(401).json({ error: 'تعذر التحقق من هوية الحاج.' });
      }
      const { categoryId, subject, description, attachments } = req.body || {};
      const cleanSubject = String(subject || '').trim();
      const cleanDescription = String(description || '').trim();
      if (!cleanSubject || !cleanDescription) {
        return res.status(400).json({ error: 'موضوع الطلب وتفاصيله حقول إلزامية.' });
      }

      const rawAtts = Array.isArray(attachments) ? attachments : [];
      for (const att of rawAtts) {
        if (!att || typeof att.url !== 'string' || !isSafeAttachmentUrl(att.url)) {
          return res.status(400).json({
            error: 'رابط المرفق غير آمن أو غير صالح؛ يسمح فقط بروابط HTTPS المعتمدة.',
          });
        }
      }

      const config = await adapter.getConfig();
      const category =
        config.categories.find((c) => c.id === String(categoryId || '') && c.isActive) ||
        config.categories.find((c) => c.isActive) ||
        config.categories[0];

      const existing = await adapter.listAllTickets();
      const pilgrimName = resolvePilgrimFullName(pilgrim);
      const safeAttachments: CrmTicketAttachment[] = rawAtts.map((a: any, idx: number) => ({
        id: `att_${Date.now()}_${idx}`,
        name: String(a.name || 'مستند مرفق').trim().slice(0, 120),
        url: String(a.url).trim(),
        uploadedBy: pilgrimName,
        uploadedAt: new Date().toISOString(),
      }));

      const ticket = buildNewCrmTicket({
        pilgrim,
        category,
        subject: cleanSubject,
        description: cleanDescription,
        priority: category.isComplaint ? 'مرتفع' : 'متوسط',
        attachments: safeAttachments,
        createdByType: 'pilgrim',
        createdByName: pilgrimName,
        existingTickets: existing,
        config,
      });

      await adapter.saveTicket(ticket);
      if (adapter.syncJourneyTimeline) {
        await adapter.syncJourneyTimeline(
          ticket,
          `طلب خدمة جديد #${ticket.ticketNumber} (${ticket.categoryName})`,
          `${ticket.subject} — القسم المختص: ${ticket.department}`,
          pilgrimName
        );
      }

      return res.status(201).json({ ok: true, ticket: sanitizeTicketForPilgrim(ticket) });
    } catch (err: any) {
      return res.status(400).json({ error: err?.message || 'تعذر إنشاء الطلب.' });
    }
  });

  // Pilgrim reply to own ticket (server verifies owner & forces isInternalNote=false)
  app.post('/api/crm/pilgrim/tickets/:ticketId/reply', async (req, res) => {
    try {
      const pilgrim = await resolveVerifiedPilgrimFromReq(req);
      if (!pilgrim) {
        return res.status(401).json({ error: 'تعذر التحقق من هوية الحاج.' });
      }
      const ticketId = String(req.params.ticketId || '').trim();
      const bodyText = String(req.body?.body || '').trim();
      if (!bodyText) {
        return res.status(400).json({ error: 'نص الرد مطلوب.' });
      }

      const rawAtts = Array.isArray(req.body?.attachments) ? req.body.attachments : [];
      for (const att of rawAtts) {
        if (!att || typeof att.url !== 'string' || !isSafeAttachmentUrl(att.url)) {
          return res.status(400).json({ error: 'رابط المرفق غير آمن.' });
        }
      }

      const existing = await adapter.getTicketById(ticketId);
      if (!existing) return res.status(404).json({ error: 'الطلب غير موجود.' });
      if (!matchesPilgrimOwner(existing, pilgrim)) {
        auditSafe({
          category: 'الأمن والحوكمة',
          action: 'محاولة رد حاج على طلب حاج آخر (IDOR Blocked)',
          target: `crm_tickets/${ticketId}`,
          result: 'مرفوض أمنياً',
        });
        return res.status(403).json({ error: 'غير مصرح بالرد على طلب لا يعود لملفك.' });
      }
      if (existing.status === 'مغلق') {
        return res.status(400).json({ error: 'الطلب مغلق؛ لا يمكن إضافة ردود جديدة قبل إعادة فتحه من الإدارة.' });
      }

      const pilgrimName = resolvePilgrimFullName(pilgrim);
      const updated = await adapter.mutateTicketAtomic(ticketId, (live) => {
        if (!matchesPilgrimOwner(live, pilgrim)) {
          throw new Error('FORBIDDEN_OWNER');
        }
        return appendMessageToTicket(live, {
          senderType: 'pilgrim',
          senderName: pilgrimName,
          senderRole: 'الحاج',
          body: bodyText,
          isInternalNote: false,
          attachments: rawAtts.map((a: any, idx: number) => ({
            id: `att_${Date.now()}_${idx}`,
            name: String(a.name || 'مرفق').slice(0, 120),
            url: String(a.url).trim(),
            uploadedBy: pilgrimName,
            uploadedAt: new Date().toISOString(),
          })),
        });
      });

      if (!updated) return res.status(404).json({ error: 'الطلب غير موجود.' });
      return res.json({ ok: true, ticket: sanitizeTicketForPilgrim(updated) });
    } catch (err: any) {
      if (err?.message === 'FORBIDDEN_OWNER') {
        return res.status(403).json({ error: 'غير مصرح بالوصول إلى هذا الطلب.' });
      }
      return res.status(400).json({ error: err?.message || 'تعذر إضافة الرد.' });
    }
  });

  // Pilgrim rating strictly bound to owned resolved/closed ticket
  app.post('/api/crm/pilgrim/tickets/:ticketId/rate', async (req, res) => {
    try {
      const pilgrim = await resolveVerifiedPilgrimFromReq(req);
      if (!pilgrim) {
        return res.status(401).json({ error: 'تعذر التحقق من هوية الحاج.' });
      }
      const ticketId = String(req.params.ticketId || '').trim();
      const rating = Number(req.body?.rating);
      const comment = req.body?.comment ? String(req.body.comment) : undefined;

      const existing = await adapter.getTicketById(ticketId);
      if (!existing) return res.status(404).json({ error: 'الطلب غير موجود.' });
      if (!matchesPilgrimOwner(existing, pilgrim)) {
        return res.status(403).json({ error: 'غير مصرح بتقييم طلب لا يعود لملفك الشخصي.' });
      }

      const updated = await adapter.mutateTicketAtomic(ticketId, (live) =>
        applyPilgrimRatingToTicket(live, pilgrim, rating, comment)
      );
      if (!updated) return res.status(404).json({ error: 'الطلب غير موجود.' });
      return res.json({ ok: true, ticket: sanitizeTicketForPilgrim(updated) });
    } catch (err: any) {
      return res.status(400).json({ error: err?.message || 'تعذر حفظ التقييم.' });
    }
  });

  // =========================================================================
  // 2. STAFF-AUTHENTICATED CRM ENDPOINTS (Signed Session + 5-Role RBAC)
  // =========================================================================

  app.get('/api/crm/staff/tickets', async (req, res) => {
    const auth = await verifyAdmin(req);
    if (!auth.ok || !auth.admin) {
      return res.status(auth.status || 401).json({ error: auth.error || 'غير مصرح.' });
    }
    if (!evaluateCrmRolePermission(auth.admin.adminRole, 'view')) {
      return res.status(403).json({ error: 'لا تملك صلاحية عرض طلبات مركز خدمة الحجاج.' });
    }
    try {
      const tickets = await adapter.listAllTickets();
      return res.json({ ok: true, tickets });
    } catch {
      return res.status(500).json({ error: 'تعذر تحميل التذاكر.' });
    }
  });

  app.get('/api/crm/staff/metrics', async (req, res) => {
    const auth = await verifyAdmin(req);
    if (!auth.ok || !auth.admin) {
      return res.status(auth.status || 401).json({ error: auth.error || 'غير مصرح.' });
    }
    if (!evaluateCrmRolePermission(auth.admin.adminRole, 'view')) {
      return res.status(403).json({ error: 'لا تملك صلاحية عرض مؤشرات مركز الخدمة.' });
    }
    try {
      const [tickets, config] = await Promise.all([adapter.listAllTickets(), adapter.getConfig()]);
      return res.json({ ok: true, metrics: computeCrmMetrics(tickets, config) });
    } catch {
      return res.status(500).json({ error: 'تعذر احتساب مؤشرات مركز الخدمة.' });
    }
  });

  app.post('/api/crm/staff/tickets', async (req, res) => {
    const auth = await verifyAdmin(req);
    if (!auth.ok || !auth.admin) {
      return res.status(auth.status || 401).json({ error: auth.error || 'غير مصرح.' });
    }
    if (!evaluateCrmRolePermission(auth.admin.adminRole, 'create')) {
      auditSafe({
        admin: auth.admin,
        category: 'الأمن والحوكمة',
        action: 'رفض إنشاء تذكرة CRM لعدم توفر الصلاحية',
        target: '/api/crm/staff/tickets',
        result: 'مرفوض أمنياً',
      });
      return res.status(403).json({ error: 'لا تملك صلاحية إنشاء طلبات جديدة في مركز خدمة الحجاج.' });
    }
    try {
      const {
        pilgrimId,
        pilgrimNationalId,
        pilgrimName,
        pilgrimFileNumber,
        categoryId,
        subject,
        description,
        priority,
        department,
        assignedToId,
        assignedToName,
        attachments,
      } = req.body || {};

      if (!String(subject || '').trim() || !String(description || '').trim()) {
        return res.status(400).json({ error: 'عنوان الطلب وتفاصيله مطلوبة.' });
      }
      const rawAtts = Array.isArray(attachments) ? attachments : [];
      for (const att of rawAtts) {
        if (!att || typeof att.url !== 'string' || !isSafeAttachmentUrl(att.url)) {
          return res.status(400).json({ error: 'رابط المرفق غير آمن.' });
        }
      }

      const [config, existing, linkedPilgrim] = await Promise.all([
        adapter.getConfig(),
        adapter.listAllTickets(),
        pilgrimId ? adapter.getPilgrimById(String(pilgrimId)) : Promise.resolve(null),
      ]);
      const category =
        config.categories.find((c) => c.id === String(categoryId || '')) || config.categories[0];

      const ticket = buildNewCrmTicket({
        pilgrim: linkedPilgrim,
        pilgrimNationalId,
        pilgrimName,
        pilgrimFileNumber,
        category,
        subject: String(subject),
        description: String(description),
        priority: (priority as CrmTicketPriority) || 'متوسط',
        department: CRM_DEPARTMENTS_LIST.includes(department) ? (department as CrmDepartment) : category.defaultDepartment,
        assignedToId,
        assignedToName,
        attachments: rawAtts,
        createdByType: 'staff',
        createdByName: auth.admin.adminName,
        existingTickets: existing,
        config,
      });

      await adapter.saveTicket(ticket);
      if (adapter.syncJourneyTimeline) {
        await adapter.syncJourneyTimeline(
          ticket,
          `طلب خدمة جديد #${ticket.ticketNumber} (${ticket.categoryName})`,
          `${ticket.subject} — القسم المختص: ${ticket.department}`,
          auth.admin.adminName
        );
      }
      return res.status(201).json({ ok: true, ticket });
    } catch (err: any) {
      return res.status(400).json({ error: err?.message || 'تعذر إنشاء التذكرة.' });
    }
  });

  app.post('/api/crm/staff/tickets/:ticketId/reply', async (req, res) => {
    const auth = await verifyAdmin(req);
    if (!auth.ok || !auth.admin) {
      return res.status(auth.status || 401).json({ error: auth.error || 'غير مصرح.' });
    }
    const isInternal = Boolean(req.body?.isInternalNote);
    if (!evaluateCrmRolePermission(auth.admin.adminRole, isInternal ? 'internal_note' : 'reply')) {
      return res.status(403).json({ error: 'لا تملك صلاحية الرد على طلبات مركز الخدمة.' });
    }
    try {
      const ticketId = String(req.params.ticketId || '').trim();
      const bodyText = String(req.body?.body || '').trim();
      const rawAtts = Array.isArray(req.body?.attachments) ? req.body.attachments : [];
      for (const att of rawAtts) {
        if (!att || typeof att.url !== 'string' || !isSafeAttachmentUrl(att.url)) {
          return res.status(400).json({ error: 'رابط المرفق غير آمن.' });
        }
      }
      const updated = await adapter.mutateTicketAtomic(ticketId, (live) =>
        appendMessageToTicket(live, {
          senderType: 'staff',
          senderName: auth.admin!.adminName,
          senderRole: auth.admin!.adminRole,
          body: bodyText,
          isInternalNote: isInternal,
          attachments: rawAtts,
        })
      );
      if (!updated) return res.status(404).json({ error: 'الطلب غير موجود.' });
      if (!isInternal && adapter.syncJourneyTimeline) {
        await adapter.syncJourneyTimeline(
          updated,
          `رد على الطلب #${updated.ticketNumber}`,
          `${auth.admin.adminName}: ${bodyText.slice(0, 120)}`,
          auth.admin.adminName
        );
      }
      return res.json({ ok: true, ticket: updated });
    } catch (err: any) {
      return res.status(400).json({ error: err?.message || 'تعذر إرسال الرد.' });
    }
  });

  app.post('/api/crm/staff/tickets/:ticketId/transfer', async (req, res) => {
    const auth = await verifyAdmin(req);
    if (!auth.ok || !auth.admin) {
      return res.status(auth.status || 401).json({ error: auth.error || 'غير مصرح.' });
    }
    if (!evaluateCrmRolePermission(auth.admin.adminRole, 'transfer')) {
      return res.status(403).json({ error: 'لا تملك صلاحية تحويل الطلبات بين الأقسام.' });
    }
    try {
      const ticketId = String(req.params.ticketId || '').trim();
      const { toDepartment, toAssigneeId, toAssigneeName, reason } = req.body || {};
      const updated = await adapter.mutateTicketAtomic(ticketId, (live) =>
        transferTicketToDepartment(live, {
          toDepartment,
          toAssigneeId,
          toAssigneeName,
          transferredBy: auth.admin!.adminName,
          reason: String(reason || ''),
        })
      );
      if (!updated) return res.status(404).json({ error: 'الطلب غير موجود.' });
      if (adapter.syncJourneyTimeline) {
        await adapter.syncJourneyTimeline(
          updated,
          `تحويل الطلب #${updated.ticketNumber} إلى ${toDepartment}`,
          `السبب: ${String(reason || '').trim()}`,
          auth.admin.adminName
        );
      }
      return res.json({ ok: true, ticket: updated });
    } catch (err: any) {
      return res.status(400).json({ error: err?.message || 'تعذر تحويل الطلب.' });
    }
  });

  app.patch('/api/crm/staff/tickets/:ticketId', async (req, res) => {
    const auth = await verifyAdmin(req);
    if (!auth.ok || !auth.admin) {
      return res.status(auth.status || 401).json({ error: auth.error || 'غير مصرح.' });
    }
    try {
      const ticketId = String(req.params.ticketId || '').trim();
      const liveExisting = await adapter.getTicketById(ticketId);
      if (!liveExisting) return res.status(404).json({ error: 'الطلب غير موجود.' });

      const body = req.body || {};
      const wantsStatusChange = body.status !== undefined && body.status !== liveExisting.status;
      const wantsEdit =
        body.subject !== undefined ||
        body.description !== undefined ||
        body.priority !== undefined ||
        body.categoryId !== undefined;

      if (
        wantsStatusChange &&
        !evaluateCrmRolePermission(auth.admin.adminRole, 'close_reopen', liveExisting.department)
      ) {
        return res.status(403).json({
          error: 'لا تملك صلاحية تغيير حالة أو إغلاق/إعادة فتح طلبات هذا القسم.',
        });
      }
      if (
        wantsEdit &&
        !evaluateCrmRolePermission(auth.admin.adminRole, 'edit', liveExisting.department)
      ) {
        return res.status(403).json({
          error: 'لا تملك صلاحية تعديل بيانات هذا الطلب.',
        });
      }

      const metaHolder: { value: ReturnType<typeof applyTicketStatusAndMetaUpdate> | null } = {
        value: null,
      };
      const updated = await adapter.mutateTicketAtomic(ticketId, (live) => {
        metaHolder.value = applyTicketStatusAndMetaUpdate(
          live,
          {
            status: body.status as CrmTicketStatus | undefined,
            priority: body.priority as CrmTicketPriority | undefined,
            subject: body.subject,
            description: body.description,
            categoryId: body.categoryId,
            categoryName: body.categoryName,
            assignedToId: body.assignedToId,
            assignedToName: body.assignedToName,
            reopenReason: body.reopenReason,
          },
          auth.admin!.adminName
        );
        return metaHolder.value.updated;
      });
      if (!updated) return res.status(404).json({ error: 'الطلب غير موجود.' });
      const metaResult = metaHolder.value;
      if (adapter.syncJourneyTimeline && metaResult && (metaResult.statusChanged || metaResult.editedFields.length > 0)) {
        await adapter.syncJourneyTimeline(
          updated,
          metaResult.wasReopened
            ? `إعادة فتح الطلب #${updated.ticketNumber}`
            : `تحديث الطلب #${updated.ticketNumber} (${updated.status})`,
          metaResult.editedFields.join('، ') || `الحالة الحالية: ${updated.status}`,
          auth.admin.adminName
        );
      }
      return res.json({
        ok: true,
        ticket: updated,
        wasReopened: metaResult?.wasReopened || false,
      });
    } catch (err: any) {
      return res.status(400).json({ error: err?.message || 'تعذر تحديث الطلب.' });
    }
  });

  // SLA & Categories configuration strictly restricted to General Admin
  app.put('/api/crm/staff/config', async (req, res) => {
    const auth = await verifyAdmin(req);
    if (!auth.ok || !auth.admin) {
      return res.status(auth.status || 401).json({ error: auth.error || 'غير مصرح.' });
    }
    if (!evaluateCrmRolePermission(auth.admin.adminRole, 'config_sla_categories')) {
      auditSafe({
        admin: auth.admin,
        category: 'الأمن والحوكمة',
        action: 'رفض تعديل إعدادات SLA وتصنيفات CRM',
        target: '/api/crm/staff/config',
        result: 'مرفوض أمنياً',
      });
      return res.status(403).json({
        error: 'تعديل التصنيفات واعتماد سياسات مستوى الخدمة (SLA) محصور بالإدارة العامة فقط.',
      });
    }
    try {
      const body = req.body || {};
      const current = await adapter.getConfig();
      const next: CrmSettingsConfig = {
        id: 'crm_config',
        categories: Array.isArray(body.categories) && body.categories.length > 0 ? body.categories : current.categories,
        slaEnabled: typeof body.slaEnabled === 'boolean' ? body.slaEnabled : current.slaEnabled,
        slaRules: Array.isArray(body.slaRules) ? body.slaRules : current.slaRules,
        updatedAt: new Date().toISOString(),
        updatedBy: auth.admin.adminName,
      };
      const saved = await adapter.saveConfig(next);
      return res.json({ ok: true, config: saved });
    } catch {
      return res.status(500).json({ error: 'تعذر حفظ إعدادات مركز الخدمة.' });
    }
  });
}
