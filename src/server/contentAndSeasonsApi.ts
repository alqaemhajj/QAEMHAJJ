import type express from 'express';
import {
  announcements as defaultAnnouncements,
  defaultCampaignSettings,
  hajjPackages as defaultPackages,
} from '../data/initialData';
import { INITIAL_MANASIK_STAGES } from '../data/manasikSeedData';
import type {
  Announcement,
  CampaignSettings,
  HajjPackage,
  HajjSeason,
  ManasikStage,
  Pilgrim,
  PilgrimManasikProgress,
} from '../types';
import type { DynamicFormTemplate } from '../types/dynamicForms';
import type { JourneyScheduleEvent, PilgrimGuideItem } from '../types/pilgrimPortalExperience';
import {
  matchesPilgrimAudience,
  sanitizePublicBroadcastText,
  isSafeProtectedDocumentUrl,
} from '../utils/pilgrimPortalEngine';
import { verifyAdminRequest, type VerifiedAdminContext } from './firestoreRest';
import { recordServerAuditEvent } from './governanceApi';
import { evaluateRolePermission, resolveEffectiveRole, type AdminVerifierFn } from './rbacPolicy';
import { getServerStore, stripUndefinedDeep, type ServerStoreAdapter } from './serverDb';

function extractHijriYear(seasonIdOrYear?: string): string {
  if (!seasonIdOrYear) return '1448';
  const digits = String(seasonIdOrYear).replace(/[^\d]/g, '');
  return digits.length >= 4 ? digits.slice(0, 4) : '1448';
}

function normalizeSeasonId(seasonIdOrYear?: string): string {
  if (!seasonIdOrYear || !String(seasonIdOrYear).trim()) return 'season-1448';
  const trimmed = String(seasonIdOrYear).trim();
  if (trimmed.startsWith('season-')) return trimmed;
  const digits = trimmed.replace(/[^\d]/g, '');
  if (digits.length >= 4) return `season-${digits.slice(0, 4)}`;
  return `season-${trimmed.replace(/[^a-zA-Z0-9_-]/g, '') || '1448'}`;
}

export interface RegisterContentAndSeasonsOptions {
  store?: ServerStoreAdapter;
  verifyAdmin?: AdminVerifierFn;
  skipRemoteAudit?: boolean;
}

export function registerContentAndSeasonsRoutes(
  app: express.Express,
  options: RegisterContentAndSeasonsOptions = {}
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

  const verifyPilgrimByHeaders = async (req: express.Request): Promise<Pilgrim | null> => {
    const nat = String(req.header('X-Pilgrim-National-Id') || req.body?.nationalId || '').trim();
    const ref = String(req.header('X-Pilgrim-Reference') || req.body?.registrationReference || '')
      .trim()
      .toUpperCase();
    if (!nat || !ref) return null;
    const rows = await store.queryEqual<Pilgrim>('pilgrims', 'nationalId', '==', nat);
    for (const p of rows) {
      if (p.isDeleted) continue;
      if (String(p.registrationReference || '').trim().toUpperCase() === ref) {
        return p;
      }
    }
    return null;
  };

  const ensureDefaultSeasons = async (): Promise<HajjSeason[]> => {
    let list = await store.listCollection<HajjSeason>('seasons');
    if (list.length === 0) {
      const nowIso = new Date().toISOString();
      const s1448: HajjSeason = {
        id: 'season-1448',
        hijriYear: '1448',
        name: 'حج 1448هـ',
        startDate: '2026-06-01',
        endDate: '2026-12-30',
        status: 'active',
        protectArchivedMedia: true,
        retentionDays: 365,
        notes: 'الموسم التشغيلي النشط حالياً',
        linkedPackageIds: [],
        linkedAnnouncementIds: [],
        linkedPilgrimIds: [],
        linkedMediaAssetIds: [],
        history: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const s1447: HajjSeason = {
        id: 'season-1447',
        hijriYear: '1447',
        name: 'حج 1447هـ',
        startDate: '2025-05-01',
        endDate: '2025-11-30',
        status: 'archived',
        protectArchivedMedia: true,
        retentionDays: 730,
        notes: 'أرشيف الموسم السابق',
        linkedPackageIds: [],
        linkedAnnouncementIds: [],
        linkedPilgrimIds: [],
        linkedMediaAssetIds: [],
        history: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      await store.setDoc('seasons', s1448.id, s1448, { merge: true });
      await store.setDoc('seasons', s1447.id, s1447, { merge: true });
      list = [s1448, s1447];
    }
    return list.sort((a, b) => Number(b.hijriYear || 0) - Number(a.hijriYear || 0));
  };

  const ensureDefaultManasik = async (): Promise<ManasikStage[]> => {
    const existing = await store.listCollection<ManasikStage>('manasik_stages');
    if (existing.length > 0) {
      return [...existing].sort((a, b) => (a.order ?? 99) - (b.order ?? 99));
    }
    const meta = await store.getDoc<{ isSeeded?: boolean }>('settings', 'manasikMeta');
    if (meta?.isSeeded) {
      return [];
    }
    const nowIso = new Date().toISOString();
    for (const st of INITIAL_MANASIK_STAGES) {
      await store.setDoc(
        'manasik_stages',
        st.id,
        stripUndefinedDeep({ ...st, updatedAt: nowIso, updatedBy: 'النظام (تعبئة أولية)' }),
        { merge: true }
      );
    }
    await store.setDoc('settings', 'manasikMeta', { isSeeded: true, seededAt: nowIso }, { merge: true });
    return [...INITIAL_MANASIK_STAGES].sort((a, b) => a.order - b.order);
  };

  // =========================================================================
  // 1. Public Portal Bootstrap (Zero PII, Zero Credentials)
  // =========================================================================

  app.get('/api/public/bootstrap', async (_req, res) => {
    try {
      const [pkgsRaw, annsRaw, campaignRaw, seasons, formsRaw] = await Promise.all([
        store.listCollection<HajjPackage>('packages').catch(() => []),
        store.listCollection<Announcement>('announcements').catch(() => []),
        store.getDoc<CampaignSettings>('settings', 'campaign').catch(() => null),
        ensureDefaultSeasons().catch(() => []),
        store.listCollection<DynamicFormTemplate>('registration_forms').catch(() => []),
      ]);

      const packages = pkgsRaw.length > 0 ? pkgsRaw : defaultPackages;
      const announcements = annsRaw.length > 0 ? annsRaw : defaultAnnouncements;
      const rawCampaign = campaignRaw || defaultCampaignSettings;

      // Strip admin-only role templates from anonymous public bootstrap
      const { rolePermissionTemplates: _hiddenTemplates, ...publicCampaignSettings } =
        rawCampaign as CampaignSettings & { rolePermissionTemplates?: unknown };

      const dynamicForms = [...formsRaw].sort(
        (a, b) =>
          Date.parse(b.updatedAt || b.createdAt || '') - Date.parse(a.updatedAt || a.createdAt || '')
      );

      res.json({
        ok: true,
        packages,
        announcements,
        campaignSettings: publicCampaignSettings,
        seasons,
        dynamicForms,
      });
    } catch {
      res.status(500).json({ error: 'تعذر تحميل البيانات العامة للمنصة.' });
    }
  });

  // =========================================================================
  // 2. Seasons Management APIs
  // =========================================================================

  app.get('/api/content/seasons', async (_req, res) => {
    try {
      const seasons = await ensureDefaultSeasons();
      res.json({ ok: true, seasons });
    } catch {
      res.status(500).json({ error: 'تعذر جلب المواسم.' });
    }
  });

  app.post('/api/content/seasons', async (req, res) => {
    const admin = await requireAuth(req, res);
    if (!admin) return;
    const role = resolveEffectiveRole(admin);
    const allowed =
      role === 'الإدارة العامة' ||
      evaluateRolePermission(admin, 'packages', 'edit').allowed ||
      evaluateRolePermission(admin, 'pilgrims', 'edit').allowed;
    if (!allowed) {
      res.status(403).json({ error: 'غير مصرح بإدارة مواسم الحج.' });
      return;
    }

    const body = (req.body || {}) as HajjSeason;
    const seasonId = normalizeSeasonId(body.id || body.hijriYear);
    const hijriYear = extractHijriYear(body.hijriYear || seasonId);
    const nowIso = new Date().toISOString();
    const payload: HajjSeason = stripUndefinedDeep({
      ...body,
      id: seasonId,
      hijriYear,
      name: (body.name || `حج ${hijriYear}هـ`).trim(),
      linkedPackageIds: Array.from(new Set(body.linkedPackageIds || [])),
      linkedAnnouncementIds: Array.from(new Set(body.linkedAnnouncementIds || [])),
      linkedPilgrimIds: Array.from(new Set(body.linkedPilgrimIds || [])),
      linkedMediaAssetIds: Array.from(new Set(body.linkedMediaAssetIds || [])),
      createdAt: body.createdAt || nowIso,
      updatedAt: nowIso,
    });
    await store.setDoc('seasons', payload.id, payload, { merge: true });
    await auditSafe({
      admin,
      category: 'المشرفين والإعدادات',
      action: 'تحديث سجل موسم الحج',
      target: payload.name,
      result: 'نجاح',
    });
    res.json({ ok: true, season: payload });
  });

  app.post('/api/content/seasons/link', async (req, res) => {
    const admin = await requireAuth(req, res);
    if (!admin) return;
    const allowed =
      resolveEffectiveRole(admin) === 'الإدارة العامة' ||
      evaluateRolePermission(admin, 'packages', 'edit').allowed ||
      evaluateRolePermission(admin, 'pilgrims', 'edit').allowed ||
      evaluateRolePermission(admin, 'announcements', 'edit').allowed;
    if (!allowed) {
      res.status(403).json({ error: 'غير مصرح بربط السجلات بالمواسم.' });
      return;
    }

    const { seasonIdOrYear = '1448', entityType, entityId, note } = req.body || {};
    if (!entityId) {
      res.status(400).json({ error: 'معرف السجل مطلوب.' });
      return;
    }
    const seasonId = normalizeSeasonId(seasonIdOrYear);
    const hijriYear = extractHijriYear(seasonIdOrYear);
    const fieldMap: Record<string, keyof HajjSeason> = {
      package: 'linkedPackageIds',
      announcement: 'linkedAnnouncementIds',
      pilgrim: 'linkedPilgrimIds',
      mediaAsset: 'linkedMediaAssetIds',
    };
    const field = fieldMap[String(entityType)] || 'linkedPilgrimIds';
    const existing = await store.getDoc<HajjSeason>('seasons', seasonId);
    const nowIso = new Date().toISOString();
    const list = Array.isArray(existing?.[field]) ? ([...(existing![field] as string[])]) : [];
    if (!list.includes(entityId)) list.push(String(entityId));

    const updated: HajjSeason = {
      id: seasonId,
      hijriYear,
      name: existing?.name || `حج ${hijriYear}هـ`,
      startDate: existing?.startDate || `${new Date().getFullYear()}-01-01`,
      endDate: existing?.endDate || `${new Date().getFullYear()}-12-30`,
      status: existing?.status || (hijriYear === '1448' ? 'active' : 'archived'),
      protectArchivedMedia: existing?.protectArchivedMedia ?? true,
      retentionDays: existing?.retentionDays ?? 365,
      linkedPackageIds: existing?.linkedPackageIds || [],
      linkedAnnouncementIds: existing?.linkedAnnouncementIds || [],
      linkedPilgrimIds: existing?.linkedPilgrimIds || [],
      linkedMediaAssetIds: existing?.linkedMediaAssetIds || [],
      [field]: list,
      history: [
        {
          id: `sa-${Date.now()}`,
          timestamp: nowIso,
          action: `ربط سجل بالموسم (${entityType})`,
          details: String(note || `المعرف: ${entityId}`),
          actorName: admin.adminName,
        },
        ...(existing?.history || []),
      ].slice(0, 60),
      createdAt: existing?.createdAt || nowIso,
      updatedAt: nowIso,
    };
    await store.setDoc('seasons', seasonId, stripUndefinedDeep(updated), { merge: true });
    res.json({ ok: true, season: updated });
  });

  app.post('/api/content/seasons/unlink', async (req, res) => {
    const admin = await requireAuth(req, res);
    if (!admin) return;
    const allowed =
      resolveEffectiveRole(admin) === 'الإدارة العامة' ||
      evaluateRolePermission(admin, 'packages', 'edit').allowed ||
      evaluateRolePermission(admin, 'pilgrims', 'edit').allowed ||
      evaluateRolePermission(admin, 'announcements', 'edit').allowed;
    if (!allowed) {
      res.status(403).json({ error: 'غير مصرح بفك ارتباط السجلات بالمواسم.' });
      return;
    }

    const { seasonIdOrYear = '1448', entityType, entityId } = req.body || {};
    const seasonId = normalizeSeasonId(seasonIdOrYear);
    const existing = await store.getDoc<HajjSeason>('seasons', seasonId);
    if (!existing || !entityId) {
      res.json({ ok: true });
      return;
    }
    const fieldMap: Record<string, keyof HajjSeason> = {
      package: 'linkedPackageIds',
      announcement: 'linkedAnnouncementIds',
      pilgrim: 'linkedPilgrimIds',
      mediaAsset: 'linkedMediaAssetIds',
    };
    const field = fieldMap[String(entityType)] || 'linkedPilgrimIds';
    const nextList = ((existing[field] as string[] | undefined) || []).filter((x) => x !== entityId);
    await store.setDoc(
      'seasons',
      seasonId,
      {
        [field]: nextList,
        updatedAt: new Date().toISOString(),
      },
      { merge: true }
    );
    res.json({ ok: true });
  });

  // =========================================================================
  // 3. Manasik Guide & Pilgrim Manasik Progress
  // =========================================================================

  app.get('/api/content/manasik', async (_req, res) => {
    try {
      const stages = await ensureDefaultManasik();
      res.json({ ok: true, stages });
    } catch {
      res.status(500).json({ error: 'تعذر تحميل مراحل دليل المناسك.' });
    }
  });

  app.post('/api/content/manasik/stage', async (req, res) => {
    const admin = await requireAuth(req, res);
    if (!admin) return;
    const decision = evaluateRolePermission(admin, 'religious_guidance', 'edit');
    if (!decision.allowed) {
      res.status(403).json({ error: decision.error || 'مرفوض أمنياً.' });
      return;
    }
    const stage = req.body as ManasikStage;
    if (!stage?.id) {
      res.status(400).json({ error: 'معرف المرحلة مطلوب.' });
      return;
    }
    const saved = stripUndefinedDeep({
      ...stage,
      updatedAt: new Date().toISOString(),
      updatedBy: admin.adminName,
    });
    await store.setDoc('manasik_stages', saved.id, saved, { merge: true });
    res.json({ ok: true, stage: saved });
  });

  app.post('/api/content/manasik/batch', async (req, res) => {
    const admin = await requireAuth(req, res);
    if (!admin) return;
    const decision = evaluateRolePermission(admin, 'religious_guidance', 'edit');
    if (!decision.allowed) {
      res.status(403).json({ error: decision.error || 'مرفوض أمنياً.' });
      return;
    }
    const stages = Array.isArray(req.body?.stages) ? (req.body.stages as ManasikStage[]) : [];
    const nowIso = new Date().toISOString();
    for (let i = 0; i < stages.length; i += 1) {
      const st = stripUndefinedDeep({
        ...stages[i],
        order: i + 1,
        updatedAt: nowIso,
        updatedBy: admin.adminName,
      });
      await store.setDoc('manasik_stages', st.id, st, { merge: true });
    }
    res.json({ ok: true, stages });
  });

  app.post('/api/content/manasik/restore', async (req, res) => {
    const admin = await requireAuth(req, res);
    if (!admin) return;
    const decision = evaluateRolePermission(admin, 'religious_guidance', 'edit');
    if (!decision.allowed) {
      res.status(403).json({ error: decision.error || 'مرفوض أمنياً.' });
      return;
    }
    const existing = await store.listCollection<ManasikStage>('manasik_stages');
    const defIds = new Set(INITIAL_MANASIK_STAGES.map((s) => s.id));
    for (const d of existing) {
      if (!defIds.has(d.id)) {
        await store.deleteDoc('manasik_stages', d.id);
      }
    }
    const nowIso = new Date().toISOString();
    const restored = INITIAL_MANASIK_STAGES.map((st) =>
      stripUndefinedDeep({ ...st, updatedAt: nowIso, updatedBy: admin.adminName })
    );
    for (const st of restored) {
      await store.setDoc('manasik_stages', st.id, st);
    }
    await store.setDoc('settings', 'manasikMeta', { isSeeded: true, seededAt: nowIso }, { merge: true });
    res.json({ ok: true, stages: restored });
  });

  app.delete('/api/content/manasik/stage/:id', async (req, res) => {
    const admin = await requireAuth(req, res);
    if (!admin) return;
    const decision = evaluateRolePermission(admin, 'religious_guidance', 'delete');
    if (!decision.allowed) {
      res.status(403).json({ error: decision.error || 'مرفوض أمنياً.' });
      return;
    }
    await store.deleteDoc('manasik_stages', String(req.params.id));
    res.json({ ok: true });
  });

  app.get('/api/content/manasik/progress/:docId', async (req, res) => {
    const docId = String(req.params.docId || '').trim();
    const authCheck = await verifyAdmin(req);
    if (authCheck.ok && authCheck.admin) {
      const progress = await store.getDoc<PilgrimManasikProgress>('pilgrim_manasik_progress', docId);
      res.json({ ok: true, progress });
      return;
    }

    const pilgrim = await verifyPilgrimByHeaders(req);
    if (!pilgrim) {
      res.status(401).json({ error: 'يلزم التحقق من هوية الحاج أو جلسة إدارية للوصول إلى تقدم المناسك.' });
      return;
    }
    const ownKeys = new Set([pilgrim.id, pilgrim.nationalId, `${pilgrim.nationalId}_1448`].filter(Boolean));
    if (!ownKeys.has(docId) && !docId.startsWith(`${pilgrim.nationalId}_`)) {
      res.status(403).json({ error: 'لا يمكنك الوصول إلى سجل مناسك حاج آخر.' });
      return;
    }
    const progress = await store.getDoc<PilgrimManasikProgress>('pilgrim_manasik_progress', docId);
    res.json({ ok: true, progress });
  });

  app.put('/api/content/manasik/progress', async (req, res) => {
    const body = (req.body || {}) as Partial<PilgrimManasikProgress>;
    const docId = String(body.pilgrimId || body.nationalId || '').trim();
    if (!docId) {
      res.status(400).json({ error: 'معرف الحاج مطلوب.' });
      return;
    }

    const authCheck = await verifyAdmin(req);
    if (!authCheck.ok || !authCheck.admin) {
      const pilgrim = await verifyPilgrimByHeaders(req);
      if (!pilgrim) {
        res.status(401).json({ error: 'يلزم التحقق من الهوية لحفظ تقدم المناسك.' });
        return;
      }
      if (
        docId !== pilgrim.id &&
        docId !== pilgrim.nationalId &&
        !docId.startsWith(`${pilgrim.nationalId}_`)
      ) {
        res.status(403).json({ error: 'مرفوض أمنياً: لا يمكنك تعديل سجل مناسك حاج آخر.' });
        return;
      }
    }

    const saved: PilgrimManasikProgress = stripUndefinedDeep({
      id: docId,
      pilgrimId: docId,
      nationalId: String(body.nationalId || docId).trim(),
      completedRitualIds: Array.isArray(body.completedRitualIds)
        ? body.completedRitualIds.map(String)
        : [],
      updatedAt: new Date().toISOString(),
    });
    await store.setDoc('pilgrim_manasik_progress', docId, saved, { merge: true });
    res.json({ ok: true, progress: saved });
  });

  app.post('/api/content/manasik/prune-progress', async (req, res) => {
    const admin = await requireAuth(req, res);
    if (!admin) return;
    const decision = evaluateRolePermission(admin, 'religious_guidance', 'edit');
    if (!decision.allowed) {
      res.status(403).json({ error: decision.error || 'مرفوض أمنياً.' });
      return;
    }
    const validIds = new Set(
      (Array.isArray(req.body?.validRitualIds) ? req.body.validRitualIds : []).map(String)
    );
    const all = await store.listCollection<PilgrimManasikProgress>('pilgrim_manasik_progress');
    let updatedCount = 0;
    const nowIso = new Date().toISOString();
    for (const p of all) {
      const existing = Array.isArray(p.completedRitualIds) ? p.completedRitualIds : [];
      const cleaned = existing.filter((id) => validIds.has(id));
      if (cleaned.length !== existing.length) {
        await store.setDoc(
          'pilgrim_manasik_progress',
          p.id,
          { completedRitualIds: cleaned, updatedAt: nowIso },
          { merge: true }
        );
        updatedCount += 1;
      }
    }
    res.json({ ok: true, updatedCount });
  });

  // =========================================================================
  // 4. Dynamic Registration Forms
  // =========================================================================

  app.get('/api/content/dynamic-forms', async (_req, res) => {
    const forms = await store.listCollection<DynamicFormTemplate>('registration_forms');
    forms.sort(
      (a, b) =>
        Date.parse(b.updatedAt || b.createdAt || '') - Date.parse(a.updatedAt || a.createdAt || '')
    );
    res.json({ ok: true, forms });
  });

  app.post('/api/content/dynamic-forms', async (req, res) => {
    const admin = await requireAuth(req, res);
    if (!admin) return;
    if (resolveEffectiveRole(admin) !== 'الإدارة العامة') {
      res.status(403).json({ error: 'تقتصر إدارة قوالب التسجيل الديناميكية على الإدارة العامة.' });
      return;
    }
    const tpl = req.body as DynamicFormTemplate;
    if (!tpl?.id) {
      res.status(400).json({ error: 'معرف الاستمارة مطلوب.' });
      return;
    }
    const saved = stripUndefinedDeep({ ...tpl, updatedAt: new Date().toISOString() });
    await store.setDoc('registration_forms', saved.id, saved, { merge: true });
    res.json({ ok: true, savedTemplate: saved });
  });

  app.delete('/api/content/dynamic-forms/:id', async (req, res) => {
    const admin = await requireAuth(req, res);
    if (!admin) return;
    if (resolveEffectiveRole(admin) !== 'الإدارة العامة') {
      res.status(403).json({ error: 'تقتصر إدارة قوالب التسجيل على الإدارة العامة.' });
      return;
    }
    await store.deleteDoc('registration_forms', String(req.params.id));
    res.json({ ok: true });
  });

  // =========================================================================
  // 5. Pilgrim Experience: Journey Schedule, Guides & Audience Broadcasts
  // =========================================================================

  app.get('/api/content/journey-schedule', async (_req, res) => {
    const events = await store.listCollection<JourneyScheduleEvent>('journey_schedule_events');
    events.sort((a, b) => (a.order ?? 99) - (b.order ?? 99));
    res.json({ ok: true, events });
  });

  app.post('/api/content/journey-schedule', async (req, res) => {
    const admin = await requireAuth(req, res);
    if (!admin) return;
    const allowed =
      resolveEffectiveRole(admin) === 'الإدارة العامة' ||
      evaluateRolePermission(admin, 'pilgrims', 'edit').allowed ||
      evaluateRolePermission(admin, 'religious_guidance', 'edit').allowed ||
      evaluateRolePermission(admin, 'announcements', 'edit').allowed;
    if (!allowed) {
      res.status(403).json({ error: 'غير مصرح بتعديل جدول الرحلة.' });
      return;
    }
    const ev = (req.body || {}) as JourneyScheduleEvent;
    if (!ev.id) {
      res.status(400).json({ error: 'معرف الحدث مطلوب.' });
      return;
    }
    const saved: JourneyScheduleEvent = stripUndefinedDeep({
      ...ev,
      title: String(ev.title || '').trim().slice(0, 220),
      description: String(ev.description || '').trim().slice(0, 2000),
      location: String(ev.location || '').trim().slice(0, 250),
      updatedAt: new Date().toISOString(),
      updatedBy: admin.adminName,
    });
    await store.setDoc('journey_schedule_events', saved.id, saved, { merge: true });
    res.json({ ok: true, event: saved });
  });

  app.delete('/api/content/journey-schedule/:id', async (req, res) => {
    const admin = await requireAuth(req, res);
    if (!admin) return;
    if (
      resolveEffectiveRole(admin) !== 'الإدارة العامة' &&
      !evaluateRolePermission(admin, 'pilgrims', 'delete').allowed
    ) {
      res.status(403).json({ error: 'غير مصرح بحذف عناصر جدول الرحلة.' });
      return;
    }
    await store.deleteDoc('journey_schedule_events', String(req.params.id));
    res.json({ ok: true });
  });

  app.get('/api/content/pilgrim-guides', async (_req, res) => {
    const items = await store.listCollection<PilgrimGuideItem>('pilgrim_guide_items');
    items.sort(
      (a, b) =>
        Date.parse(b.updatedAt || b.createdAt || '') - Date.parse(a.updatedAt || a.createdAt || '')
    );
    res.json({ ok: true, items });
  });

  app.post('/api/content/pilgrim-guides', async (req, res) => {
    const admin = await requireAuth(req, res);
    if (!admin) return;
    const allowed =
      resolveEffectiveRole(admin) === 'الإدارة العامة' ||
      evaluateRolePermission(admin, 'religious_guidance', 'edit').allowed ||
      evaluateRolePermission(admin, 'announcements', 'edit').allowed ||
      evaluateRolePermission(admin, 'pilgrims', 'edit').allowed;
    if (!allowed) {
      res.status(403).json({ error: 'غير مصرح بتعديل دليل الحاج.' });
      return;
    }
    const item = (req.body || {}) as PilgrimGuideItem;
    if (!item.id) {
      res.status(400).json({ error: 'معرف الدليل مطلوب.' });
      return;
    }
    const cleanUrl =
      item.resourceUrl && isSafeProtectedDocumentUrl(item.resourceUrl)
        ? item.resourceUrl.trim()
        : undefined;
    const saved: PilgrimGuideItem = stripUndefinedDeep({
      ...item,
      title: String(item.title || '').trim().slice(0, 240),
      summary: String(item.summary || '').trim().slice(0, 500),
      content: String(item.content || '').trim().slice(0, 6000),
      resourceUrl: cleanUrl,
      updatedAt: new Date().toISOString(),
      updatedBy: admin.adminName,
    });
    await store.setDoc('pilgrim_guide_items', saved.id, saved, { merge: true });
    res.json({ ok: true, item: saved });
  });

  app.delete('/api/content/pilgrim-guides/:id', async (req, res) => {
    const admin = await requireAuth(req, res);
    if (!admin) return;
    if (
      resolveEffectiveRole(admin) !== 'الإدارة العامة' &&
      !evaluateRolePermission(admin, 'religious_guidance', 'delete').allowed
    ) {
      res.status(403).json({ error: 'غير مصرح بحذف عناصر الدليل.' });
      return;
    }
    await store.deleteDoc('pilgrim_guide_items', String(req.params.id));
    res.json({ ok: true });
  });

  app.post('/api/content/portal-notifications/pilgrim', async (req, res) => {
    const admin = await requireAuth(req, res);
    if (!admin) return;
    const allowed =
      resolveEffectiveRole(admin) === 'الإدارة العامة' ||
      evaluateRolePermission(admin, 'pilgrims', 'edit').allowed ||
      evaluateRolePermission(admin, 'operations_catalog', 'edit').allowed ||
      evaluateRolePermission(admin, 'gifts', 'edit').allowed;
    if (!allowed) {
      res.status(403).json({ error: 'غير مصرح بإرسال إشعارات آلية للحجاج.' });
      return;
    }
    const { nationalId, drafts } = req.body || {};
    const cleanNat = String(nationalId || '').trim();
    const list = Array.isArray(drafts) ? drafts : [];
    if (!cleanNat || list.length === 0) {
      res.json({ ok: true, sentCount: 0 });
      return;
    }
    const nowIso = new Date().toISOString();
    for (let i = 0; i < list.length; i += 1) {
      const d = list[i];
      const notifId = `auto_${String(d.eventType || 'update')}_${Date.now()}_${i}`;
      const inboxId = `${notifId}_${cleanNat}`;
      await store.setDoc('pilgrim_notifications', inboxId, {
        id: inboxId,
        notificationId: notifId,
        pilgrimId: cleanNat,
        title: String(d.title || '').slice(0, 200),
        body: String(d.body || '').slice(0, 2000),
        priority: d.priority || 'normal',
        eventType: d.eventType,
        isRead: false,
        createdAt: nowIso,
      });
    }
    res.json({ ok: true, sentCount: list.length });
  });

  app.post('/api/content/portal-notifications/broadcast', async (req, res) => {
    const admin = await requireAuth(req, res);
    if (!admin) return;
    const allowed =
      resolveEffectiveRole(admin) === 'الإدارة العامة' ||
      evaluateRolePermission(admin, 'announcements', 'create').allowed ||
      evaluateRolePermission(admin, 'pilgrims', 'edit').allowed;
    if (!allowed) {
      res.status(403).json({ error: 'غير مصرح ببث تنبيهات بوابة الحاج.' });
      return;
    }
    const { targetAudienceType, targetAudienceValue, eventType, title, body, priority } =
      req.body || {};
    const safeTitle = sanitizePublicBroadcastText(String(title || '')).trim().slice(0, 200);
    const safeBody = sanitizePublicBroadcastText(String(body || '')).trim().slice(0, 2000);
    const pilgrims = await store.listCollection<Pilgrim>('pilgrims');
    const recipients = pilgrims.filter(
      (p) =>
        !p.isDeleted &&
        p.status !== 'محذوف' &&
        p.status !== 'مرفوض' &&
        p.status !== 'معتذر' &&
        matchesPilgrimAudience(targetAudienceType, targetAudienceValue, p)
    );
    const nowIso = new Date().toISOString();
    const notifGroupId = `portal_${String(eventType || 'broadcast')}_${Date.now()}`;
    let sentCount = 0;
    for (const p of recipients) {
      const cleanNat = String(p.nationalId || '').trim();
      if (!cleanNat) continue;
      const inboxId = `${notifGroupId}_${cleanNat}`;
      await store.setDoc('pilgrim_notifications', inboxId, {
        id: inboxId,
        notificationId: notifGroupId,
        pilgrimId: cleanNat,
        title: safeTitle,
        body: safeBody,
        priority: priority || 'normal',
        eventType: eventType || 'guide_published',
        isRead: false,
        createdAt: nowIso,
      });
      sentCount += 1;
    }
    res.json({ ok: true, sentCount });
  });
}
