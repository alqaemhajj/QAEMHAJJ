import type express from 'express';
import { INITIAL_FIQH_SECTIONS } from '../data/religiousGuidanceData';
import { verifyAdminRequest, type VerifiedAdminContext } from './firestoreRest';
import { recordServerAuditEvent } from './governanceApi';
import { evaluateRolePermission, type AdminVerifierFn } from './rbacPolicy';
import { getServerStore, stripUndefinedDeep, type ServerStoreAdapter } from './serverDb';

const RELIGIOUS_COLLECTIONS_ALLOWLIST = new Set([
  'religious_guides',
  'religious_programs',
  'religious_lessons',
  'religious_attendance',
  'religious_questions',
  'religious_assessments',
  'religious_pilgrim_progress',
  'religious_references',
  'religious_inquiries',
  'religious_fiqh_sections',
]);

export interface RegisterRoleWorkspaceOptions {
  store?: ServerStoreAdapter;
  verifyAdmin?: AdminVerifierFn;
  skipRemoteAudit?: boolean;
}

export function registerRoleWorkspaceRoutes(
  app: express.Express,
  options: RegisterRoleWorkspaceOptions = {}
) {
  const store = options.store || getServerStore();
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
  const skipAudit = Boolean(options.skipRemoteAudit || options.store);

  const auditSafe = (params: Omit<Parameters<typeof recordServerAuditEvent>[0], 'store'>) => {
    if (skipAudit) return Promise.resolve(null);
    return recordServerAuditEvent({ ...params, store });
  };

  const requireAuth = async (
    req: express.Request,
    res: express.Response
  ): Promise<VerifiedAdminContext | null> => {
    const authCheck = await verifyAdmin(req);
    if (!authCheck.ok || !authCheck.admin) {
      res.status(authCheck.status || 401).json({ error: authCheck.error || 'غير مصرح.' });
      return null;
    }
    return authCheck.admin;
  };

  // =========================================================================
  // 1. Religious Inquiries (Religious Supervision & General Admin)
  // =========================================================================

  app.get('/api/role-workspace/religious-inquiries', async (req, res) => {
    const admin = await requireAuth(req, res);
    if (!admin) return;

    const decision = evaluateRolePermission(admin, 'religious_guidance', 'view');
    if (!decision.allowed) {
      res.status(403).json({ error: decision.error || 'مرفوض أمنياً.' });
      return;
    }

    const items = await store.listCollection('religious_inquiries');
    res.json({ ok: true, items });
  });

  app.post('/api/role-workspace/religious-inquiries', async (req, res) => {
    const admin = await requireAuth(req, res);
    if (!admin) return;

    const decision = evaluateRolePermission(admin, 'religious_guidance', 'edit');
    if (!decision.allowed) {
      res.status(403).json({ error: decision.error || 'مرفوض أمنياً.' });
      return;
    }

    const item = req.body && typeof req.body === 'object' ? req.body : {};
    const id = String(item.id || `inq-${Date.now()}`).trim();
    if (!id) {
      res.status(400).json({ error: 'معرف المسألة الشرعية مطلوب.' });
      return;
    }

    const saved = stripUndefinedDeep({
      ...item,
      id,
      updatedAt: new Date().toISOString(),
    });
    await store.setDoc('religious_inquiries', id, saved, { merge: true });
    await auditSafe({
      admin,
      category: 'المشرفين والإعدادات',
      action: 'حفظ/الرد على مسألة شرعية في منصة الإرشاد الديني',
      target: String(item.question || id).slice(0, 120),
      result: 'نجاح',
    });
    res.json({ ok: true, item: saved });
  });

  // =========================================================================
  // 2. Cultural Programs (Cultural Supervision & General Admin)
  // =========================================================================

  app.get('/api/role-workspace/cultural-programs', async (req, res) => {
    const admin = await requireAuth(req, res);
    if (!admin) return;

    const decision = evaluateRolePermission(admin, 'cultural_programs', 'view');
    if (!decision.allowed) {
      res.status(403).json({ error: decision.error || 'مرفوض أمنياً.' });
      return;
    }

    const items = await store.listCollection('cultural_programs');
    res.json({ ok: true, items });
  });

  app.post('/api/role-workspace/cultural-programs', async (req, res) => {
    const admin = await requireAuth(req, res);
    if (!admin) return;

    const decision = evaluateRolePermission(admin, 'cultural_programs', 'edit');
    if (!decision.allowed) {
      res.status(403).json({ error: decision.error || 'مرفوض أمنياً.' });
      return;
    }

    const item = req.body && typeof req.body === 'object' ? req.body : {};
    const id = String(item.id || `prog-${Date.now()}`).trim();
    if (!id || !String(item.title || '').trim()) {
      res.status(400).json({ error: 'عنوان البرنامج الثقافي مطلوب.' });
      return;
    }

    const saved = stripUndefinedDeep({
      ...item,
      id,
      updatedAt: new Date().toISOString(),
    });
    await store.setDoc('cultural_programs', id, saved, { merge: true });
    await auditSafe({
      admin,
      category: 'الباقات والإعلانات',
      action: 'حفظ برنامج/نشاط ثقافي',
      target: String(item.title).slice(0, 120),
      result: 'نجاح',
    });
    res.json({ ok: true, item: saved });
  });

  app.delete('/api/role-workspace/cultural-programs/:id', async (req, res) => {
    const admin = await requireAuth(req, res);
    if (!admin) return;

    const decision = evaluateRolePermission(admin, 'cultural_programs', 'delete');
    if (!decision.allowed) {
      res.status(403).json({ error: decision.error || 'مرفوض أمنياً.' });
      return;
    }

    const id = String(req.params.id || '').trim();
    await store.deleteDoc('cultural_programs', id);
    res.json({ ok: true, deletedId: id });
  });

  // =========================================================================
  // 3. Educational Progress & Mutawwif Lookup
  // =========================================================================

  app.get('/api/role-workspace/educational-progress', async (req, res) => {
    const admin = await requireAuth(req, res);
    if (!admin) return;

    const canView =
      evaluateRolePermission(admin, 'religious_guidance', 'view').allowed ||
      evaluateRolePermission(admin, 'pilgrims', 'view').allowed;
    if (!canView) {
      res.status(403).json({ error: 'غير مصرح بالاطلاع على سجل التقدم الديني والتطويف.' });
      return;
    }

    const items = await store.listCollection('religious_pilgrim_progress');
    res.json({ ok: true, items });
  });

  app.post('/api/role-workspace/educational-progress', async (req, res) => {
    const admin = await requireAuth(req, res);
    if (!admin) return;

    const decision = evaluateRolePermission(admin, 'religious_guidance', 'edit');
    if (!decision.allowed) {
      res.status(403).json({ error: decision.error || 'مرفوض أمنياً.' });
      return;
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const items = Array.isArray(body.items) ? body.items : [body];
    for (const entry of items) {
      if (entry && entry.id) {
        await store.setDoc('religious_pilgrim_progress', String(entry.id), stripUndefinedDeep(entry), {
          merge: true,
        });
      }
    }
    res.json({ ok: true, savedCount: items.length });
  });

  app.get('/api/role-workspace/religious-guides', async (req, res) => {
    const admin = await requireAuth(req, res);
    if (!admin) return;
    const items = await store.listCollection('religious_guides');
    res.json({ ok: true, items });
  });

  app.post('/api/role-workspace/religious-guides', async (req, res) => {
    const admin = await requireAuth(req, res);
    if (!admin) return;
    const decision = evaluateRolePermission(admin, 'religious_guidance', 'edit');
    if (!decision.allowed) {
      res.status(403).json({ error: decision.error || 'مرفوض أمنياً.' });
      return;
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const items = Array.isArray(body.items) ? body.items : [body];
    for (const entry of items) {
      if (entry && entry.id) {
        await store.setDoc('religious_guides', String(entry.id), stripUndefinedDeep(entry), {
          merge: true,
        });
      }
    }
    res.json({ ok: true, savedCount: items.length });
  });

  // =========================================================================
  // 4. Allowlisted Religious Collections Bundle & CRUD
  // =========================================================================

  app.get('/api/role-workspace/collections/:name', async (req, res) => {
    const admin = await requireAuth(req, res);
    if (!admin) return;

    const colName = String(req.params.name || '').trim();
    if (!RELIGIOUS_COLLECTIONS_ALLOWLIST.has(colName)) {
      res.status(400).json({ error: 'اسم المجموعة غير مصرح به.' });
      return;
    }

    const canView =
      evaluateRolePermission(admin, 'religious_guidance', 'view').allowed ||
      ((colName === 'religious_guides' || colName === 'religious_pilgrim_progress') &&
        evaluateRolePermission(admin, 'pilgrims', 'view').allowed);
    if (!canView) {
      res.status(403).json({ error: 'لا تملك صلاحية الاطلاع على بيانات الإرشاد الديني.' });
      return;
    }

    let items = await store.listCollection<any>(colName);
    if (colName === 'religious_fiqh_sections' && items.length === 0) {
      for (const sec of INITIAL_FIQH_SECTIONS) {
        await store.setDoc('religious_fiqh_sections', sec.id, stripUndefinedDeep(sec), { merge: true });
      }
      items = [...INITIAL_FIQH_SECTIONS];
    }

    res.json({ ok: true, items });
  });

  app.post('/api/role-workspace/collections/:name/batch', async (req, res) => {
    const admin = await requireAuth(req, res);
    if (!admin) return;

    const colName = String(req.params.name || '').trim();
    if (!RELIGIOUS_COLLECTIONS_ALLOWLIST.has(colName)) {
      res.status(400).json({ error: 'اسم المجموعة غير مصرح به.' });
      return;
    }

    const decision = evaluateRolePermission(admin, 'religious_guidance', 'edit');
    if (!decision.allowed) {
      res.status(403).json({ error: decision.error || 'مرفوض أمنياً.' });
      return;
    }

    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    for (const item of items) {
      if (item && item.id) {
        await store.setDoc(colName, String(item.id), stripUndefinedDeep(item), { merge: true });
      }
    }
    res.json({ ok: true, savedCount: items.length });
  });

  app.put('/api/role-workspace/collections/:name/:id', async (req, res) => {
    const admin = await requireAuth(req, res);
    if (!admin) return;

    const colName = String(req.params.name || '').trim();
    const id = String(req.params.id || '').trim();
    if (!RELIGIOUS_COLLECTIONS_ALLOWLIST.has(colName) || !id) {
      res.status(400).json({ error: 'معاملات غير صالحة.' });
      return;
    }

    const decision = evaluateRolePermission(admin, 'religious_guidance', 'edit');
    if (!decision.allowed) {
      res.status(403).json({ error: decision.error || 'مرفوض أمنياً.' });
      return;
    }

    const payload = stripUndefinedDeep({ ...(req.body || {}), id });
    await store.setDoc(colName, id, payload, { merge: true });
    res.json({ ok: true, item: payload });
  });

  app.delete('/api/role-workspace/collections/:name/:id', async (req, res) => {
    const admin = await requireAuth(req, res);
    if (!admin) return;

    const colName = String(req.params.name || '').trim();
    const id = String(req.params.id || '').trim();
    if (!RELIGIOUS_COLLECTIONS_ALLOWLIST.has(colName) || !id) {
      res.status(400).json({ error: 'معاملات غير صالحة.' });
      return;
    }

    const decision = evaluateRolePermission(admin, 'religious_guidance', 'delete');
    if (!decision.allowed) {
      res.status(403).json({ error: decision.error || 'مرفوض أمنياً.' });
      return;
    }

    await store.deleteDoc(colName, id);
    res.json({ ok: true, deletedId: id });
  });
}
