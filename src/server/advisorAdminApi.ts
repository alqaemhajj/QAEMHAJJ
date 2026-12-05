import type express from 'express';
import type { AdvisorInquiryLog, AdvisorKnowledgeItem, KnowledgeClassification } from '../types';
import {
  deleteAdvisorKnowledgeItemServer,
  getAdvisorKnowledgeServer,
  listAdvisorInquiriesServer,
  saveAdvisorKnowledgeItemServer,
  verifyAdminRequest,
  type VerifiedAdminContext,
} from './firestoreRest';
import { recordServerAuditEvent } from './governanceApi';
import { stripUndefinedDeep, type ServerStoreAdapter } from './serverDb';

const VALID_CLASSIFICATIONS = new Set<KnowledgeClassification>([
  'Public',
  'Approved',
  'Admin Only',
  'Confidential',
]);

export interface RegisterAdvisorAdminOptions {
  store?: ServerStoreAdapter;
  verifyAdmin?: (req: express.Request) => Promise<{
    authorized: boolean;
    status: number;
    error?: string;
    admin?: VerifiedAdminContext;
  }>;
  skipRemoteAudit?: boolean;
}

export function registerAdvisorAdminRoutes(
  app: express.Express,
  options: RegisterAdvisorAdminOptions = {}
) {
  const verifyAdmin =
    options.verifyAdmin ||
    ((req: express.Request) => verifyAdminRequest(req, { requireSignedToken: true }));
  const skipAudit = Boolean(options.skipRemoteAudit || options.store);

  const listKnowledge = async (token: string): Promise<AdvisorKnowledgeItem[]> => {
    if (options.store) {
      return options.store.listCollection<AdvisorKnowledgeItem>('advisor_knowledge');
    }
    return getAdvisorKnowledgeServer(token);
  };

  const saveKnowledge = async (
    item: AdvisorKnowledgeItem,
    token: string
  ): Promise<{ ok: boolean; error?: string }> => {
    if (options.store) {
      await options.store.setDoc('advisor_knowledge', item.id, stripUndefinedDeep(item), {
        merge: true,
      });
      return { ok: true };
    }
    return saveAdvisorKnowledgeItemServer(item, token);
  };

  const deleteKnowledge = async (
    id: string,
    token: string
  ): Promise<{ ok: boolean; error?: string }> => {
    if (options.store) {
      await options.store.deleteDoc('advisor_knowledge', id);
      return { ok: true };
    }
    return deleteAdvisorKnowledgeItemServer(id, token);
  };

  const listInquiries = async (token: string): Promise<AdvisorInquiryLog[]> => {
    if (options.store) {
      return options.store.listCollection<AdvisorInquiryLog>('advisor_inquiries');
    }
    return listAdvisorInquiriesServer(token);
  };

  const auditSafe = async (params: Omit<Parameters<typeof recordServerAuditEvent>[0], 'store'>) => {
    if (skipAudit) return null;
    return recordServerAuditEvent(params);
  };

  app.get('/api/advisor/knowledge', async (req, res) => {
    const authCheck = await verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin?.canManageAdvisor) {
      res
        .status(authCheck.authorized ? 403 : authCheck.status || 401)
        .json({ error: authCheck.error || 'غير مصرح بالوصول.' });
      return;
    }
    const token = String(req.headers.authorization || '')
      .replace(/^Bearer\s+/i, '')
      .trim();
    const items = await listKnowledge(token);
    res.json({ items });
  });

  app.post('/api/advisor/knowledge', async (req, res) => {
    const authCheck = await verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin?.canManageAdvisor) {
      res
        .status(authCheck.authorized ? 403 : authCheck.status || 401)
        .json({ error: authCheck.error || 'غير مصرح بالتعديل.' });
      return;
    }
    const body = req.body || {};
    if (!body.title || !body.content) {
      res.status(400).json({ error: 'العنوان والمحتوى مطلوبان.' });
      return;
    }
    const requestedApproved =
      body.isApprovedForAdvisor !== undefined ? Boolean(body.isApprovedForAdvisor) : true;
    const classification: KnowledgeClassification = VALID_CLASSIFICATIONS.has(body.classification)
      ? body.classification
      : requestedApproved
      ? 'Approved'
      : 'Admin Only';

    const nowIso = new Date().toISOString();
    const isApprovedForAdvisor =
      classification === 'Confidential' || classification === 'Admin Only'
        ? false
        : requestedApproved;

    const item: AdvisorKnowledgeItem = {
      id: body.id || `akb-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      title: String(body.title).trim().slice(0, 250),
      content: String(body.content).trim().slice(0, 12000),
      summary: body.summary ? String(body.summary).trim().slice(0, 400) : '',
      category: String(body.category || 'تعليمات عامة').trim().slice(0, 120),
      sourceType: 'admin_knowledge',
      sourceUrl: String(body.sourceUrl || '/#ai-advisor').trim().slice(0, 300),
      pageTitle: String(body.pageTitle || 'بنك المعلومات').trim().slice(0, 150),
      classification,
      isApprovedForAdvisor,
      isPublicVisible:
        classification === 'Confidential' || classification === 'Admin Only'
          ? false
          : body.isPublicVisible !== undefined
          ? Boolean(body.isPublicVisible)
          : isApprovedForAdvisor,
      disabledInAdvisor: Boolean(body.disabledInAdvisor),
      approvedBy: isApprovedForAdvisor ? authCheck.admin.adminName : '',
      approvedAt: isApprovedForAdvisor ? nowIso : '',
      createdAt: String(body.createdAt || nowIso),
      updatedAt: nowIso,
      tags: Array.isArray(body.tags) ? body.tags.map(String).slice(0, 15) : [],
    };

    const token = String(req.headers.authorization || '')
      .replace(/^Bearer\s+/i, '')
      .trim();
    const saved = await saveKnowledge(item, token);
    if (!saved.ok) {
      res.status(502).json({ error: saved.error, item });
      return;
    }
    await auditSafe({
      admin: authCheck.admin,
      category: 'بنك المعلومات',
      action: `إضافة بند معرفي: ${item.title}`,
      target: item.id,
      details: `التصنيف: ${item.category} | الحالة: ${item.classification}`,
      result: 'نجاح',
    });
    res.json({ ok: true, item });
  });

  app.patch('/api/advisor/knowledge/:id', async (req, res) => {
    const authCheck = await verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin?.canManageAdvisor) {
      res
        .status(authCheck.authorized ? 403 : authCheck.status || 401)
        .json({ error: authCheck.error || 'غير مصرح بالتعديل.' });
      return;
    }
    const token = String(req.headers.authorization || '')
      .replace(/^Bearer\s+/i, '')
      .trim();
    const list = await listKnowledge(token);
    const existing = list.find((i) => i.id === req.params.id);
    if (!existing) {
      res.status(404).json({ error: 'السجل غير موجود.' });
      return;
    }

    const patch = req.body || {};
    let nextClass: KnowledgeClassification = VALID_CLASSIFICATIONS.has(patch.classification)
      ? patch.classification
      : existing.classification;

    if (
      patch.isApprovedForAdvisor === true &&
      !patch.classification &&
      (nextClass === 'Admin Only' || nextClass === 'Confidential')
    ) {
      nextClass = 'Approved';
    }

    const isRestricted = nextClass === 'Confidential' || nextClass === 'Admin Only';
    const nextApproved = isRestricted
      ? false
      : patch.isApprovedForAdvisor !== undefined
      ? Boolean(patch.isApprovedForAdvisor)
      : existing.isApprovedForAdvisor;

    const nowIso = new Date().toISOString();
    const updated: AdvisorKnowledgeItem = {
      ...existing,
      ...patch,
      id: existing.id,
      classification: nextClass,
      isApprovedForAdvisor: nextApproved,
      disabledInAdvisor:
        patch.disabledInAdvisor !== undefined
          ? Boolean(patch.disabledInAdvisor)
          : !nextApproved,
      isPublicVisible: isRestricted
        ? false
        : patch.isPublicVisible !== undefined
        ? Boolean(patch.isPublicVisible)
        : existing.isPublicVisible,
      approvedBy: nextApproved ? existing.approvedBy || authCheck.admin.adminName : '',
      approvedAt: nextApproved ? existing.approvedAt || nowIso : '',
      updatedAt: nowIso,
    };

    const saved = await saveKnowledge(updated, token);
    if (!saved.ok) {
      res.status(502).json({ error: saved.error });
      return;
    }
    await auditSafe({
      admin: authCheck.admin,
      category: 'بنك المعلومات',
      action: `تحديث بند معرفي: ${updated.title}`,
      target: updated.id,
      details: `الحالة: ${updated.classification} | مفعّل للمرشد: ${updated.isApprovedForAdvisor ? 'نعم' : 'لا'}`,
      result: 'نجاح',
    });
    res.json({ ok: true, item: updated });
  });

  app.delete('/api/advisor/knowledge/:id', async (req, res) => {
    const authCheck = await verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin?.canManageAdvisor) {
      res
        .status(authCheck.authorized ? 403 : authCheck.status || 401)
        .json({ error: authCheck.error || 'غير مصرح بالحذف.' });
      return;
    }
    const token = String(req.headers.authorization || '')
      .replace(/^Bearer\s+/i, '')
      .trim();
    const deleted = await deleteKnowledge(req.params.id, token);
    if (!deleted.ok) {
      res.status(502).json({ error: deleted.error });
      return;
    }
    await auditSafe({
      admin: authCheck.admin,
      category: 'بنك المعلومات',
      action: 'حذف بند من بنك المعلومات',
      target: req.params.id,
      result: 'نجاح',
    });
    res.json({ ok: true });
  });

  app.get('/api/advisor/inquiries', async (req, res) => {
    const authCheck = await verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin?.canManageAdvisor) {
      res
        .status(authCheck.authorized ? 403 : authCheck.status || 401)
        .json({ error: authCheck.error || 'غير مصرح بعرض سجل الاستفسارات.' });
      return;
    }
    const token = String(req.headers.authorization || '')
      .replace(/^Bearer\s+/i, '')
      .trim();
    const items = await listInquiries(token);
    res.json({ items });
  });
}
