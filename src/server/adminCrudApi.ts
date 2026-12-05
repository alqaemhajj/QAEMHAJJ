import type express from 'express';
import type {
  Announcement,
  CampaignSettings,
  HajjPackage,
  Pilgrim,
  PilgrimFeedback,
} from '../types';
import {
  createDefaultAdminVerifier,
  enforceServerPolicy,
  FINANCIAL_PILGRIM_FIELDS,
  redactPilgrimForRole,
  resolveEffectiveRole,
  validatePilgrimPatchScope,
  type AdminVerifierFn,
} from './rbacPolicy';
import {
  getServerStore,
  stripUndefinedDeep,
  type ServerStoreAdapter,
} from './serverDb';
import { recordServerAuditEvent } from './governanceApi';
import { saveCampaignSettingsServer } from './firestoreRest';

export interface RegisterAdminCrudOptions {
  store?: ServerStoreAdapter;
  verifyAdmin?: AdminVerifierFn;
  skipRemoteAudit?: boolean;
}

export function registerAdminCrudRoutes(
  app: express.Express,
  options: RegisterAdminCrudOptions = {}
) {
  const store = options.store || getServerStore();
  const verifyAdmin = options.verifyAdmin || createDefaultAdminVerifier();
  const skipAudit = Boolean(options.skipRemoteAudit || options.store);

  const auditSafe = (params: Parameters<typeof recordServerAuditEvent>[0]) => {
    if (skipAudit) return;
    void recordServerAuditEvent(params);
  };

  // =========================================================================
  // 1. PILGRIMS ADMIN CRUD (Role-Scoped Read/Create/Update/Finance/Delete)
  // =========================================================================

  app.get('/api/admin/pilgrims', async (req, res) => {
    const admin = await enforceServerPolicy({
      req,
      res,
      verifyAdmin,
      domain: 'pilgrims',
      action: 'view',
      targetLabel: '/api/admin/pilgrims',
      skipRemoteAudit: skipAudit,
    });
    if (!admin) return;

    try {
      const season = String(req.query.season || '').trim();
      const all = await store.listCollection<Pilgrim>('pilgrims');
      const role = resolveEffectiveRole(admin);
      const filtered = season && season !== 'all'
        ? all.filter(
            (p) =>
              p.seasonYear === season ||
              p.hajjYear === season ||
              String(p.id || '').includes(`_${season}`) ||
              (!p.seasonYear && !p.hajjYear && season === '1448')
          )
        : all;

      res.json({
        ok: true,
        pilgrims: filtered.map((p) => redactPilgrimForRole(p, role)),
      });
    } catch {
      res.status(500).json({ error: 'تعذر تحميل قائمة الحجاج من الخادم.' });
    }
  });

  app.post('/api/admin/pilgrims', async (req, res) => {
    const admin = await enforceServerPolicy({
      req,
      res,
      verifyAdmin,
      domain: 'pilgrims',
      action: 'create',
      targetLabel: '/api/admin/pilgrims',
      skipRemoteAudit: skipAudit,
    });
    if (!admin) return;

    try {
      const body = (req.body || {}) as Partial<Pilgrim>;
      const nationalId = String(body.nationalId || '').trim();
      const firstName = String(body.firstName || '').trim();
      const lastName = String(body.lastName || '').trim();
      if (!nationalId || !firstName || !lastName) {
        res.status(400).json({ error: 'رقم الهوية والاسم الأول والأخير مطلوبة لإنشاء سجل الحاج.' });
        return;
      }

      const seasonYear = String(body.seasonYear || body.hajjYear || '1448').trim() || '1448';
      const docId = String(body.id || `${nationalId}_${seasonYear}`).trim();

      // Prevent non-financial roles from setting approved financial values on create
      const scopeCheck = validatePilgrimPatchScope(admin, body as Record<string, unknown>, null);
      if (!scopeCheck.allowed) {
        res.status(403).json({ error: scopeCheck.error, forbiddenFields: scopeCheck.forbiddenFields });
        return;
      }

      const nowIso = new Date().toISOString();
      const record: Pilgrim = stripUndefinedDeep({
        ...body,
        id: docId,
        nationalId,
        firstName,
        lastName,
        seasonYear,
        hajjYear: body.hajjYear || seasonYear,
        season: body.season || `موسم حج ${seasonYear}هـ`,
        status: body.status || 'قيد المراجعة',
        createdAt: body.createdAt || nowIso.split('T')[0],
        updatedAtIso: nowIso,
      }) as Pilgrim;

      await store.setDoc('pilgrims', docId, record);

      auditSafe({
        admin,
        category: 'إدارة الحجاج',
        action: 'إضافة سجل حاج عبر لوحة الإدارة (خادمي)',
        target: `${firstName} ${lastName} (${nationalId})`,
        result: 'نجاح',
      });

      res.status(201).json({ ok: true, pilgrim: record });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر حفظ سجل الحاج.' });
    }
  });

  app.patch('/api/admin/pilgrims/:id', async (req, res) => {
    const auth = await verifyAdmin(req);
    if (!auth.ok || !auth.admin) {
      res.status(auth.status || 401).json({ error: auth.error || 'غير مصرح.' });
      return;
    }
    const admin = auth.admin;
    const role = resolveEffectiveRole(admin);

    // Must have either pilgrims.edit OR finance.edit
    const hasPilgrimEdit = role === 'الإدارة العامة' || role === 'الإشراف المكتبي';
    const hasFinanceEdit = role === 'الإدارة العامة' || role === 'الإشراف المالي';
    if (!hasPilgrimEdit && !hasFinanceEdit) {
      auditSafe({
        admin,
        category: 'الأمان والمصادقة',
        action: 'رفض محاولة تعديل سجل حاج من دور غير مخوّل',
        target: `pilgrims/${req.params.id}`,
        result: 'مرفوض أمنياً',
      });
      res.status(403).json({ error: `دورك الوظيفي (${role}) لا يملك صلاحية تعديل سجلات الحجاج.` });
      return;
    }

    try {
      const pilgrimId = String(req.params.id || '').trim();
      if (!pilgrimId) {
        res.status(400).json({ error: 'معرّف سجل الحاج مطلوب.' });
        return;
      }

      const existing = await store.getDoc<Pilgrim>('pilgrims', pilgrimId);
      if (!existing) {
        res.status(404).json({ error: 'سجل الحاج غير موجود.' });
        return;
      }

      const rawPatch = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, any>;
      const scope = validatePilgrimPatchScope(admin, rawPatch, existing);
      if (!scope.allowed) {
        auditSafe({
          admin,
          category: 'الأمان والمصادقة',
          action: 'رفض تعديل حقول خارج نطاق الدور الوظيفي',
          target: `pilgrims/${pilgrimId}`,
          details: scope.error,
          result: 'مرفوض أمنياً',
        });
        res.status(403).json({ error: scope.error, forbiddenFields: scope.forbiddenFields });
        return;
      }

      const nowIso = new Date().toISOString();
      const safeUpdate = stripUndefinedDeep({
        ...rawPatch,
        id: pilgrimId,
        updatedAtIso: nowIso,
      });

      await store.updateDoc('pilgrims', pilgrimId, safeUpdate);
      const merged = { ...existing, ...safeUpdate } as Pilgrim;

      auditSafe({
        admin,
        category: Object.keys(rawPatch).some((k) => FINANCIAL_PILGRIM_FIELDS.has(k))
          ? 'المالية والإيصالات'
          : 'إدارة الحجاج',
        action: 'تحديث بيانات حاج عبر الخادم الموثق',
        target: `${merged.firstName} ${merged.lastName} (${merged.nationalId})`,
        result: 'نجاح',
      });

      res.json({ ok: true, pilgrim: redactPilgrimForRole(merged, role) });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر تحديث بيانات الحاج.' });
    }
  });

  app.post('/api/admin/pilgrims/:id/finance-approve', async (req, res) => {
    const admin = await enforceServerPolicy({
      req,
      res,
      verifyAdmin,
      domain: 'finance',
      action: 'approve',
      targetLabel: `pilgrims/${req.params.id}/finance-approve`,
      skipRemoteAudit: skipAudit,
    });
    if (!admin) return;

    try {
      const pilgrimId = String(req.params.id || '').trim();
      const existing = await store.getDoc<Pilgrim>('pilgrims', pilgrimId);
      if (!existing) {
        res.status(404).json({ error: 'سجل الحاج غير موجود.' });
        return;
      }

      const body = (req.body || {}) as Record<string, any>;
      const patch: Record<string, any> = {
        updatedAtIso: new Date().toISOString(),
        paymentApprovedBy: admin.adminName,
        paymentApprovedAt: new Date().toISOString(),
      };
      for (const key of Object.keys(body)) {
        if (FINANCIAL_PILGRIM_FIELDS.has(key) || key === 'status' || key === 'statusNotes') {
          patch[key] = body[key];
        }
      }

      await store.updateDoc('pilgrims', pilgrimId, stripUndefinedDeep(patch));
      const updated = { ...existing, ...patch } as Pilgrim;

      auditSafe({
        admin,
        category: 'المالية والإيصالات',
        action: 'اعتماد وتحديث البيانات المالية للحاج عبر الخادم',
        target: `${updated.firstName} ${updated.lastName} (${updated.nationalId})`,
        details: `المبلغ المسدد: ${Number(updated.paidAmount || 0)} | الاعتماد: ${updated.paymentApprovedByAdmin ? 'معتمد' : 'غير معتمد'}`,
        result: 'نجاح',
      });

      res.json({ ok: true, pilgrim: updated });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر اعتماد العملية المالية.' });
    }
  });

  app.delete('/api/admin/pilgrims/:id', async (req, res) => {
    const isPermanent = String(req.query.permanent || '').toLowerCase() === 'true';
    const admin = await enforceServerPolicy({
      req,
      res,
      verifyAdmin,
      domain: 'pilgrims',
      action: isPermanent ? 'delete_permanent' : 'delete',
      targetLabel: `pilgrims/${req.params.id}`,
      skipRemoteAudit: skipAudit,
    });
    if (!admin) return;

    try {
      const pilgrimId = String(req.params.id || '').trim();
      const existing = await store.getDoc<Pilgrim>('pilgrims', pilgrimId);
      if (!existing) {
        res.status(404).json({ error: 'سجل الحاج غير موجود.' });
        return;
      }

      if (isPermanent) {
        await store.deleteDoc('pilgrims', pilgrimId);
      } else {
        await store.updateDoc('pilgrims', pilgrimId, {
          isDeleted: true,
          status: 'محذوف',
          deletedAt: new Date().toISOString(),
          deletedBy: admin.adminName,
          updatedAtIso: new Date().toISOString(),
        });
      }

      auditSafe({
        admin,
        category: 'إدارة الحجاج',
        action: isPermanent ? 'حذف نهائي لسجل حاج عبر الخادم' : 'أرشفة/حذف ناعم لسجل حاج عبر الخادم',
        target: `${existing.firstName} ${existing.lastName} (${existing.nationalId})`,
        result: 'نجاح',
      });

      res.json({ ok: true, deletedId: pilgrimId, permanent: isPermanent });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر حذف سجل الحاج.' });
    }
  });

  // =========================================================================
  // 2. PACKAGES & PRICING MANAGEMENT (General Admin Only)
  // =========================================================================

  app.post('/api/admin/packages', async (req, res) => {
    const admin = await enforceServerPolicy({
      req,
      res,
      verifyAdmin,
      domain: 'packages',
      action: 'create',
      targetLabel: '/api/admin/packages',
      skipRemoteAudit: skipAudit,
    });
    if (!admin) return;

    try {
      const pkg = (req.body || {}) as Partial<HajjPackage>;
      if (!pkg.id || !String(pkg.title || '').trim()) {
        res.status(400).json({ error: 'معرّف الباقة وعنوانها حقول مطلوبة.' });
        return;
      }
      const saved: HajjPackage = stripUndefinedDeep({
        ...pkg,
        id: String(pkg.id).trim(),
        title: String(pkg.title).trim(),
        updatedAtIso: new Date().toISOString(),
      }) as HajjPackage;
      await store.setDoc('packages', saved.id, saved);
      auditSafe({
        admin,
        category: 'الباقات والإعلانات',
        action: 'إضافة باقة جديدة عبر الخادم',
        target: `${saved.title} (${saved.price || '—'})`,
        result: 'نجاح',
      });
      res.status(201).json({ ok: true, package: saved });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر حفظ الباقة.' });
    }
  });

  app.patch('/api/admin/packages/:id', async (req, res) => {
    const admin = await enforceServerPolicy({
      req,
      res,
      verifyAdmin,
      domain: 'packages',
      action: 'edit',
      targetLabel: `packages/${req.params.id}`,
      skipRemoteAudit: skipAudit,
    });
    if (!admin) return;

    try {
      const id = String(req.params.id || '').trim();
      const patch = stripUndefinedDeep({
        ...(req.body || {}),
        id,
        updatedAtIso: new Date().toISOString(),
      });
      await store.updateDoc('packages', id, patch);
      auditSafe({
        admin,
        category: 'الباقات والإعلانات',
        action: 'تحديث بيانات أو سعر باقة عبر الخادم',
        target: String(patch.title || id),
        result: 'نجاح',
      });
      res.json({ ok: true, package: patch });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر تحديث الباقة.' });
    }
  });

  app.delete('/api/admin/packages/:id', async (req, res) => {
    const admin = await enforceServerPolicy({
      req,
      res,
      verifyAdmin,
      domain: 'packages',
      action: 'delete',
      targetLabel: `packages/${req.params.id}`,
      skipRemoteAudit: skipAudit,
    });
    if (!admin) return;

    try {
      const id = String(req.params.id || '').trim();
      await store.deleteDoc('packages', id);
      auditSafe({
        admin,
        category: 'الباقات والإعلانات',
        action: 'حذف باقة عبر الخادم',
        target: id,
        result: 'نجاح',
      });
      res.json({ ok: true, deletedId: id });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر حذف الباقة.' });
    }
  });

  // =========================================================================
  // 3. ANNOUNCEMENTS MANAGEMENT (General Admin / Cultural / Religious)
  // =========================================================================

  app.post('/api/admin/announcements', async (req, res) => {
    const admin = await enforceServerPolicy({
      req,
      res,
      verifyAdmin,
      domain: 'announcements',
      action: 'create',
      targetLabel: '/api/admin/announcements',
      skipRemoteAudit: skipAudit,
    });
    if (!admin) return;

    try {
      const ann = (req.body || {}) as Partial<Announcement>;
      if (!ann.id || !String(ann.title || '').trim()) {
        res.status(400).json({ error: 'معرّف الإعلان وعنوانه حقول مطلوبة.' });
        return;
      }
      const saved: Announcement = stripUndefinedDeep({
        ...ann,
        id: String(ann.id).trim(),
        title: String(ann.title).trim(),
        updatedAtIso: new Date().toISOString(),
      }) as Announcement;
      await store.setDoc('announcements', saved.id, saved);
      auditSafe({
        admin,
        category: 'الباقات والإعلانات',
        action: 'نشر إعلان جديد عبر الخادم',
        target: saved.title,
        result: 'نجاح',
      });
      res.status(201).json({ ok: true, announcement: saved });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر نشر الإعلان.' });
    }
  });

  app.patch('/api/admin/announcements/:id', async (req, res) => {
    const admin = await enforceServerPolicy({
      req,
      res,
      verifyAdmin,
      domain: 'announcements',
      action: 'edit',
      targetLabel: `announcements/${req.params.id}`,
      skipRemoteAudit: skipAudit,
    });
    if (!admin) return;

    try {
      const id = String(req.params.id || '').trim();
      const patch = stripUndefinedDeep({
        ...(req.body || {}),
        id,
        updatedAtIso: new Date().toISOString(),
      });
      await store.updateDoc('announcements', id, patch);
      res.json({ ok: true, announcement: patch });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر تحديث الإعلان.' });
    }
  });

  app.delete('/api/admin/announcements/:id', async (req, res) => {
    const admin = await enforceServerPolicy({
      req,
      res,
      verifyAdmin,
      domain: 'announcements',
      action: 'delete',
      targetLabel: `announcements/${req.params.id}`,
      skipRemoteAudit: skipAudit,
    });
    if (!admin) return;

    try {
      const id = String(req.params.id || '').trim();
      await store.deleteDoc('announcements', id);
      auditSafe({
        admin,
        category: 'الباقات والإعلانات',
        action: 'حذف إعلان عبر الخادم',
        target: id,
        result: 'نجاح',
      });
      res.json({ ok: true, deletedId: id });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر حذف الإعلان.' });
    }
  });

  // =========================================================================
  // 4. CAMPAIGN SETTINGS (General Admin Only)
  // =========================================================================

  app.get('/api/admin/settings/campaign', async (req, res) => {
    const admin = await enforceServerPolicy({
      req,
      res,
      verifyAdmin,
      domain: 'settings',
      action: 'view',
      targetLabel: 'settings/campaign',
      skipRemoteAudit: skipAudit,
    });
    if (!admin) return;

    try {
      const settings = await store.getDoc<CampaignSettings>('settings', 'campaign');
      res.json({ ok: true, settings: settings || null, data: settings || null });
    } catch {
      res.status(500).json({ error: 'تعذر جلب إعدادات الحملة.' });
    }
  });

  app.put('/api/admin/settings/campaign', async (req, res) => {
    const admin = await enforceServerPolicy({
      req,
      res,
      verifyAdmin,
      domain: 'settings',
      action: 'edit',
      targetLabel: 'settings/campaign',
      skipRemoteAudit: skipAudit,
    });
    if (!admin) return;

    try {
      const settings = (req.body?.data || req.body) as CampaignSettings;
      if (!settings || typeof settings !== 'object') {
        res.status(400).json({ error: 'بيانات الإعدادات غير صالحة.' });
        return;
      }

      if (options.store) {
        await store.setDoc('settings', 'campaign', stripUndefinedDeep({ ...settings, updatedAtIso: new Date().toISOString() }), {
          merge: true,
        });
        res.json({ ok: true, settings, data: settings });
        return;
      }

      const saved = await saveCampaignSettingsServer(settings);
      if (!saved.ok) {
        res.status(500).json({ error: saved.error || 'تعذر حفظ إعدادات الحملة.' });
        return;
      }
      auditSafe({
        admin,
        category: 'المشرفين والإعدادات',
        action: 'تحديث إعدادات القافلة عبر الخادم الموثق',
        target: 'settings/campaign',
        result: 'نجاح',
      });
      res.json({ ok: true, settings: saved.data, data: saved.data });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر حفظ إعدادات الحملة.' });
    }
  });

  // =========================================================================
  // 5. PILGRIM FEEDBACK READ (Authenticated Staff Only)
  // =========================================================================

  app.get('/api/admin/feedback', async (req, res) => {
    const admin = await enforceServerPolicy({
      req,
      res,
      verifyAdmin,
      domain: 'feedback',
      action: 'view',
      targetLabel: '/api/admin/feedback',
      skipRemoteAudit: skipAudit,
    });
    if (!admin) return;

    try {
      const list = await store.listCollection<PilgrimFeedback>('feedback');
      list.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      res.json({ ok: true, feedback: list });
    } catch {
      res.status(500).json({ error: 'تعذر تحميل التقييمات.' });
    }
  });
}
