import crypto from 'crypto';
import type express from 'express';
import { getServerStore, type ServerStoreAdapter } from './serverDb';
import type { AdminUser, HajjPackage, Pilgrim } from '../types';
import type {
  JourneyAdminNoteItem,
  JourneyAdminRequirementItem,
  JourneyDocumentItem,
  JourneyRequirementsConfig,
  JourneySearchResultItem,
  JourneyServiceRequestItem,
  JourneyTaskItem,
  JourneyTimelineCategory,
  JourneyTimelineEvent,
  PackageRequirementsProfile,
  PilgrimJourneyRecord,
  PilgrimJourneyViewPayload,
} from '../types/pilgrimJourney';
import {
  calculateJourneyCompleteness,
  createDefaultRequirementsConfig,
  deriveCurrentJourneyStage,
  hydrateJourneyRecordWithLivePilgrim,
  resolvePackageRequirementsProfile,
  resolvePilgrimFileNumber,
  resolvePilgrimFullName,
  resolvePilgrimSeasonYear,
  sanitizeJourneyRecordForPolicy,
  sanitizePilgrimForPolicy,
  validateCorePatchAgainstPolicy,
} from '../utils/pilgrimJourneyEngine';
import {
  issueAdminSessionToken,
  verifyAdminRequest,
  type VerifiedAdminContext,
} from './firestoreRest';
import { verifyPasswordSecure } from '../utils/pinAuth';
import { initialAdminUsers } from '../data/initialData';

const MAX_TIMELINE_EVENTS = 120;
const MAX_DOCS = 40;
const MAX_REQS = 40;
const MAX_TASKS = 80;
const MAX_REQUESTS = 80;
const MAX_NOTES = 100;

function stripUndefinedDeep<T>(input: T): T {
  if (input === null || input === undefined) return input;
  if (Array.isArray(input)) {
    return input.map((item) => stripUndefinedDeep(item)) as unknown as T;
  }
  if (typeof input === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(input as Record<string, any>)) {
      if (v !== undefined) {
        out[k] = stripUndefinedDeep(v);
      }
    }
    return out as T;
  }
  return input;
}

function sanitizeDocId(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 128);
}

function safeString(val: unknown, maxLen = 500): string {
  return String(val ?? '').trim().slice(0, maxLen);
}

function isSafeUrl(raw: unknown): boolean {
  const s = String(raw || '').trim();
  if (!s) return true;
  if (s.startsWith('/uploads/')) return true;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

async function loadRequirementsConfigServer(store: ServerStoreAdapter): Promise<JourneyRequirementsConfig> {
  const defaults = createDefaultRequirementsConfig();
  try {
    const data = await store.getDoc<Partial<JourneyRequirementsConfig>>('settings', 'journey_requirements');
    if (data) {
      return {
        id: 'journey_requirements',
        updatedAt: data.updatedAt || defaults.updatedAt,
        updatedBy: data.updatedBy,
        profiles: {
          ...defaults.profiles,
          ...(data.profiles || {}),
        },
      };
    }
  } catch {
    // fallback to defaults
  }
  return defaults;
}

async function loadAllPackagesServer(store: ServerStoreAdapter): Promise<HajjPackage[]> {
  try {
    return await store.listCollection<HajjPackage>('packages');
  } catch {
    return [];
  }
}

async function loadJourneyRecordServer(
  store: ServerStoreAdapter,
  pilgrimId: string
): Promise<PilgrimJourneyRecord | null> {
  try {
    const data = await store.getDoc<PilgrimJourneyRecord>('pilgrim_journey_records', pilgrimId);
    if (!data) return null;
    return { ...data, id: data.id || pilgrimId, pilgrimId: data.pilgrimId || pilgrimId };
  } catch {
    return null;
  }
}

async function saveJourneyRecordServer(
  store: ServerStoreAdapter,
  record: PilgrimJourneyRecord
): Promise<void> {
  const bounded: PilgrimJourneyRecord = {
    ...record,
    documents: (record.documents || []).slice(0, MAX_DOCS),
    adminRequirements: (record.adminRequirements || []).slice(0, MAX_REQS),
    tasks: (record.tasks || []).slice(0, MAX_TASKS),
    serviceRequests: (record.serviceRequests || []).slice(0, MAX_REQUESTS),
    adminNotes: (record.adminNotes || []).slice(0, MAX_NOTES),
    timeline: (record.timeline || []).slice(0, MAX_TIMELINE_EVENTS),
    updatedAt: new Date().toISOString(),
  };
  await store.setDoc('pilgrim_journey_records', bounded.pilgrimId, stripUndefinedDeep(bounded), {
    merge: true,
  });
}

async function recordActivityLogServer(
  store: ServerStoreAdapter,
  params: {
    admin: VerifiedAdminContext;
    category: string;
    action: string;
    target: string;
    details?: string;
  }
) {
  try {
    const id = `log_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    await store.setDoc('activityLogs', id, {
      id,
      timestamp: new Date().toISOString(),
      adminId: params.admin.uid,
      adminName: params.admin.adminName,
      username: params.admin.email,
      userRole: params.admin.adminRole,
      category: params.category,
      action: params.action.slice(0, 950),
      target: params.target.slice(0, 300),
      details: params.details ? params.details.slice(0, 1200) : '',
      severity: 'info',
    });
  } catch {
    // Non-blocking audit log write
  }
}

function matchPackageForPilgrim(pilgrim: Pilgrim, packages: HajjPackage[]): HajjPackage | null {
  const title = (pilgrim.selectedPackage || pilgrim.packageType || '').trim().toLowerCase();
  if (!title) return null;
  return (
    packages.find((p) => p.title.trim().toLowerCase() === title) ||
    packages.find((p) => title.includes(p.title.trim().toLowerCase()) || p.title.trim().toLowerCase().includes(title)) ||
    null
  );
}

function resolveAdminUserFromVerified(admin: VerifiedAdminContext): AdminUser {
  if (admin.adminUser) return admin.adminUser;
  return {
    id: admin.uid || 'usr-1',
    username: admin.email || 'admin',
    email: admin.email,
    pin: '',
    fullName: admin.adminName,
    role: (admin.adminRole as any) || 'الإدارة العامة',
    isSuperAdminOwner: admin.adminRole === 'الإدارة العامة',
    status: 'active',
    permissions: {
      managePilgrims: admin.adminRole === 'الإدارة العامة' || admin.adminRole === 'الإشراف المكتبي',
      manageAnnouncements: admin.adminRole === 'الإدارة العامة' || admin.adminRole === 'الإشراف الثقافي',
      managePackages: admin.adminRole === 'الإدارة العامة',
      manageStaff: admin.adminRole === 'الإدارة العامة',
      manageFinance: admin.adminRole === 'الإدارة العامة' || admin.adminRole === 'الإشراف المالي',
      manageReligiousGuide: admin.adminRole === 'الإدارة العامة' || admin.adminRole === 'الإشراف الديني',
      manageTravelKit: admin.adminRole === 'الإدارة العامة' || admin.adminRole === 'الإشراف المكتبي',
    },
    createdAt: '',
  };
}

function describeCoreDiff(prev: Pilgrim, patch: Record<string, any>): { title: string; details: string; category: JourneyTimelineCategory } {
  const parts: string[] = [];
  let category: JourneyTimelineCategory = 'system';

  if (patch.status && patch.status !== prev.status) {
    parts.push(`حالة الحجز: ${prev.status || '—'} ← ${patch.status}`);
    category = 'booking';
  }
  if (patch.selectedPackage && patch.selectedPackage !== prev.selectedPackage) {
    parts.push(`الباقة: ${patch.selectedPackage}`);
    category = 'booking';
  }
  if (patch.journeyStage && patch.journeyStage !== prev.journeyStage) {
    parts.push(`المرحلة: ${patch.journeyStage}`);
    category = 'booking';
  }
  if (
    ('busNumber' in patch && patch.busNumber !== prev.busNumber) ||
    ('busSeat' in patch && patch.busSeat !== prev.busSeat) ||
    ('flightNumberOutbound' in patch && patch.flightNumberOutbound !== prev.flightNumberOutbound) ||
    ('flightNumberReturn' in patch && patch.flightNumberReturn !== prev.flightNumberReturn) ||
    ('flightTicketNumber' in patch && patch.flightTicketNumber !== prev.flightTicketNumber)
  ) {
    parts.push(
      `تحديث النقل (باص: ${patch.busNumber ?? prev.busNumber ?? '—'}، مقعد: ${patch.busSeat ?? prev.busSeat ?? '—'}، طيران: ${patch.flightNumberOutbound ?? prev.flightNumberOutbound ?? '—'})`
    );
    category = 'transport';
  }
  if (
    ('roomNumberMakkah' in patch && patch.roomNumberMakkah !== prev.roomNumberMakkah) ||
    ('roomNumberMadinah' in patch && patch.roomNumberMadinah !== prev.roomNumberMadinah) ||
    ('roomNumberMina' in patch && patch.roomNumberMina !== prev.roomNumberMina)
  ) {
    parts.push(
      `تحديث السكن (مكة: ${patch.roomNumberMakkah ?? prev.roomNumberMakkah ?? '—'}، المدينة: ${patch.roomNumberMadinah ?? prev.roomNumberMadinah ?? '—'}، منى: ${patch.roomNumberMina ?? prev.roomNumberMina ?? '—'})`
    );
    category = 'housing';
  }
  if (
    ('groupNumber' in patch && patch.groupNumber !== prev.groupNumber) ||
    ('groupName' in patch && patch.groupName !== prev.groupName) ||
    ('assignedSupervisorName' in patch && patch.assignedSupervisorName !== prev.assignedSupervisorName)
  ) {
    parts.push(
      `المجموعة/المشرف (مجموعة: ${patch.groupNumber ?? prev.groupNumber ?? '—'}، المشرف: ${patch.assignedSupervisorName ?? prev.assignedSupervisorName ?? '—'})`
    );
    category = 'group_supervisor';
  }
  if (
    'paymentApprovedByAdmin' in patch ||
    'paymentReceived' in patch ||
    'paidAmount' in patch ||
    'paymentInstallments' in patch ||
    'totalPackagePrice' in patch
  ) {
    parts.push('تحديث الحالة المالية / الدفعات');
    category = 'finance';
  }

  return {
    title: parts.length > 0 ? parts[0] : 'تحديث بيانات ملف رحلة الحاج',
    details: parts.join(' | ') || `الحقول المعدّلة: ${Object.keys(patch).join('، ')}`,
    category,
  };
}

export interface RegisterPilgrimJourneyOptions {
  store?: ServerStoreAdapter;
  verifyAdmin?: (req: express.Request) => Promise<{
    authorized: boolean;
    status: number;
    error?: string;
    admin?: VerifiedAdminContext;
  }>;
}

export function registerPilgrimJourneyRoutes(
  app: express.Express,
  options: RegisterPilgrimJourneyOptions = {}
) {
  const store = options.store || getServerStore();
  const verifyAdmin =
    options.verifyAdmin ||
    ((req: express.Request) => verifyAdminRequest(req, { requireSignedToken: true }));

  // 0. Server-Verified Staff Session Token Issuer (HMAC-SHA256)
  app.post('/api/admin/session', async (req, res) => {
    try {
      const body = (req.body || {}) as { username?: string; password?: string };
      const cleanUser = safeString(body.username, 160).toLowerCase();
      const rawPassword = String(body.password || '');
      if (!cleanUser || !rawPassword) {
        res.status(400).json({ error: 'بيانات التحقق غير مكتملة.' });
        return;
      }

      let adminsList: AdminUser[] = [];
      try {
        adminsList = await store.listCollection<AdminUser>('adminUsers');
      } catch {
        // fallback if offline
      }
      if (adminsList.length === 0) {
        adminsList = initialAdminUsers;
      }

      const matched = adminsList.find((u) => {
        const uName = String(u.username || '').trim().toLowerCase();
        const uEmail = String(u.email || '').trim().toLowerCase();
        return uName === cleanUser || uEmail === cleanUser;
      });

      if (!matched) {
        res.status(401).json({ error: 'بيانات الدخول غير صحيحة.' });
        return;
      }
      if (matched.status === 'suspended') {
        res.status(403).json({ error: 'تم تعليق صلاحيات هذا الحساب الإداري.' });
        return;
      }

      const passwordOk = await verifyPasswordSecure(matched.pin, rawPassword);
      if (!passwordOk) {
        res.status(401).json({ error: 'بيانات الدخول غير صحيحة.' });
        return;
      }

      const token = issueAdminSessionToken({
        id: matched.id,
        username: matched.username || matched.email || cleanUser,
        role: matched.role,
      });
      res.status(200).json({ ok: true, token });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر إنشاء جلسة التحقق الآمنة.' });
    }
  });

  // 1. Role-Aware Search Across Pilgrim Journey Files
  app.get('/api/journey/search', async (req, res) => {
    const authCheck = await verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin) {
      res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }

    try {
      const adminUser = resolveAdminUserFromVerified(authCheck.admin);
      const { resolveJourneyAccessPolicy } = await import('../utils/pilgrimJourneyEngine');
      const policy = resolveJourneyAccessPolicy(adminUser);

      const q = safeString(req.query.q, 120).toLowerCase();
      const searchBy = safeString(req.query.by, 32) || 'all';
      const seasonFilter = safeString(req.query.season, 12);

      // Server-side enforcement: block direct search by nationalId or mobile if role lacks permission
      if (searchBy === 'nationalId' && !policy.canSearchByNationalId) {
        res.status(403).json({
          error: 'عذراً، دورك الوظيفي لا يملك صلاحية البحث برقم الهوية الوطنية.',
          accessPolicy: policy,
        });
        return;
      }
      if (searchBy === 'mobile' && !policy.canSearchByMobile) {
        res.status(403).json({
          error: 'عذراً، دورك الوظيفي لا يملك صلاحية البحث برقم الجوال.',
          accessPolicy: policy,
        });
        return;
      }

      const [pilgrimsList, recordsList, packages, reqConfig] = await Promise.all([
        store.listCollection<Pilgrim>('pilgrims'),
        store.listCollection<PilgrimJourneyRecord>('pilgrim_journey_records'),
        loadAllPackagesServer(store),
        loadRequirementsConfigServer(store),
      ]);

      const recordMap = new Map<string, PilgrimJourneyRecord>();
      recordsList.forEach((rec) => {
        const rid = rec.id || rec.pilgrimId;
        if (rid) {
          recordMap.set(rid, { ...rec, id: rid, pilgrimId: rec.pilgrimId || rid });
        }
      });

      const items: JourneySearchResultItem[] = [];
      for (const p of pilgrimsList) {
        if (p.isDeleted || p.status === 'محذوف') continue;

        const seasonYear = resolvePilgrimSeasonYear(p);
        if (seasonFilter && seasonFilter !== 'all' && seasonYear !== seasonFilter) continue;

        const fileNumber = resolvePilgrimFileNumber(p);
        const fullName = resolvePilgrimFullName(p);
        const groupNumber = String(p.groupNumber || '').trim();
        const groupName = String(p.groupName || '').trim();

        if (q) {
          const matchFile = fileNumber.toLowerCase().includes(q) || String(p.registrationReference || '').toLowerCase().includes(q);
          const matchName = fullName.toLowerCase().includes(q) || String(p.englishFullName || '').toLowerCase().includes(q);
          const matchGroup = groupNumber.toLowerCase().includes(q) || groupName.toLowerCase().includes(q);
          const matchNationalId = policy.canSearchByNationalId && String(p.nationalId || '').toLowerCase().includes(q);
          const matchMobile =
            policy.canSearchByMobile &&
            (String(p.mobile || '').toLowerCase().includes(q) || String(p.whatsapp || '').toLowerCase().includes(q));

          let matched = false;
          if (searchBy === 'fileNumber') matched = matchFile;
          else if (searchBy === 'name') matched = matchName;
          else if (searchBy === 'groupNumber') matched = matchGroup;
          else if (searchBy === 'nationalId') matched = matchNationalId;
          else if (searchBy === 'mobile') matched = matchMobile;
          else matched = matchFile || matchName || matchGroup || matchNationalId || matchMobile;

          if (!matched) continue;
        }

        const matchedPkg = matchPackageForPilgrim(p, packages);
        const profile = resolvePackageRequirementsProfile(p, matchedPkg, reqConfig);
        const hydrated = hydrateJourneyRecordWithLivePilgrim(p, recordMap.get(p.id), profile);
        const completeness = calculateJourneyCompleteness(p, hydrated, matchedPkg, reqConfig);
        const currentStage = deriveCurrentJourneyStage(p, completeness);

        items.push({
          id: p.id,
          fileNumber,
          fullName,
          seasonYear,
          selectedPackage: p.selectedPackage || p.packageType || 'التسجيل العام',
          packageType: matchedPkg?.type || p.transport || 'باص',
          status: p.status || 'قيد المراجعة',
          transport: p.transport || 'باص',
          groupNumber,
          groupName,
          assignedSupervisorName: p.assignedSupervisorName || '',
          ...(policy.canViewNationalId ? { nationalId: p.nationalId } : {}),
          ...(policy.canViewMobile ? { mobile: p.mobile } : {}),
          completenessPercentage: completeness.percentage,
          currentStage,
          openTasksCount: hydrated.tasks.filter((t) => t.status !== 'done').length,
          openServiceRequestsCount: hydrated.serviceRequests.filter(
            (r) => r.status === 'open' || r.status === 'in_progress'
          ).length,
        });
      }

      items.sort((a, b) => a.fileNumber.localeCompare(b.fileNumber));
      res.json({ items, accessPolicy: policy });
    } catch (err: any) {
      console.error('Error in GET /api/journey/search:', err);
      res.status(500).json({ error: 'تعذر البحث في ملفات رحلة الحجاج.' });
    }
  });

  // 2. Get Unified Server-Filtered Pilgrim Journey File
  app.get('/api/journey/file/:pilgrimId', async (req, res) => {
    const authCheck = await verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin) {
      res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }

    const pilgrimId = sanitizeDocId(req.params.pilgrimId);
    if (!pilgrimId) {
      res.status(400).json({ error: 'معرّف الحاج غير صالح.' });
      return;
    }

    try {
      const adminUser = resolveAdminUserFromVerified(authCheck.admin);
      const { resolveJourneyAccessPolicy } = await import('../utils/pilgrimJourneyEngine');
      const policy = resolveJourneyAccessPolicy(adminUser);

      const pilgrim = await store.getDoc<Pilgrim>('pilgrims', pilgrimId);
      if (!pilgrim) {
        res.status(404).json({ error: 'ملف الحاج غير موجود في قاعدة البيانات.' });
        return;
      }
      if (!pilgrim.id) pilgrim.id = pilgrimId;

      const [existingRecord, packages, reqConfig, guidesList, adminsList, logsList] = await Promise.all([
        loadJourneyRecordServer(store, pilgrimId),
        loadAllPackagesServer(store),
        loadRequirementsConfigServer(store),
        store.listCollection<any>('religious_guides').catch(() => [] as any[]),
        store.listCollection<any>('adminUsers').catch(() => [] as any[]),
        store.listCollection<any>('activityLogs').catch(() => [] as any[]),
      ]);

      const matchedPkg = matchPackageForPilgrim(pilgrim, packages);
      const profile = resolvePackageRequirementsProfile(pilgrim, matchedPkg, reqConfig);
      const hydratedRecord = hydrateJourneyRecordWithLivePilgrim(pilgrim, existingRecord, profile);
      const completeness = calculateJourneyCompleteness(pilgrim, hydratedRecord, matchedPkg, reqConfig);
      const currentStage = deriveCurrentJourneyStage(pilgrim, completeness);

      // Find assigned religious guide if any (from religious_guides collection)
      let religiousGuide: PilgrimJourneyViewPayload['religiousGuide'] = null;
      if (guidesList.length > 0) {
        for (const g of guidesList) {
          const assignedIds: string[] = Array.isArray(g.assignedPilgrimIds) ? g.assignedPilgrimIds : [];
          const assignedGroups: string[] = Array.isArray(g.assignedGroups) ? g.assignedGroups : [];
          const matchesPilgrim =
            assignedIds.includes(pilgrim.id) ||
            assignedIds.includes(pilgrim.nationalId) ||
            (pilgrim.groupNumber && assignedGroups.includes(pilgrim.groupNumber)) ||
            (pilgrim.busNumber && assignedGroups.includes(pilgrim.busNumber));
          if (matchesPilgrim) {
            religiousGuide = {
              id: g.id,
              fullName: String(g.fullName || g.name || ''),
              phone: policy.canViewMobile ? String(g.phone || g.mobile || '') : undefined,
              specialization: String(g.specialization || g.role || ''),
              marji: String(g.marji || ''),
            };
            break;
          }
        }
      }

      // Safe list of supervisors (names & roles ONLY — never pins/secrets!)
      const availableSupervisors: Array<{ id: string; fullName: string; role: string }> = [];
      if (adminsList.length > 0) {
        adminsList.forEach((a) => {
          if (a.status === 'suspended') return;
          availableSupervisors.push({
            id: a.id,
            fullName: String(a.fullName || a.username || ''),
            role: String(a.role || ''),
          });
        });
      }

      // Merge activityLogs related to this pilgrim with journey timeline (only if allowed to view auditLog)
      const sanitizedRecord = sanitizeJourneyRecordForPolicy(hydratedRecord, policy);
      const mergedTimeline: JourneyTimelineEvent[] = [...sanitizedRecord.timeline];
      if (policy.sections.auditLog.view && logsList.length > 0) {
        const nid = String(pilgrim.nationalId || '').trim();
        const ref = String(pilgrim.registrationReference || '').trim();
        const fullName = resolvePilgrimFullName(pilgrim);
        logsList.forEach((log, idx) => {
          const logId = String(log.id || idx);
          const targetStr = String(log.target || '');
          const detailsStr = String(log.details || '');
          const isRelated =
            (nid && (targetStr.includes(nid) || detailsStr.includes(nid))) ||
            (ref && (targetStr.includes(`#${ref}`) || targetStr.includes(ref))) ||
            (fullName && targetStr.includes(fullName));
          if (!isRelated) return;

          // Redact national ID from audit log strings if user cannot view nationalId
          const cleanTarget = !policy.canViewNationalId && nid ? targetStr.split(nid).join('***') : targetStr;
          const cleanDetails = !policy.canViewNationalId && nid ? detailsStr.split(nid).join('***') : detailsStr;
          const logCat = String(log.category || '');
          const mappedCategory: JourneyTimelineCategory = logCat.includes('المالية')
            ? 'finance'
            : String(log.action || '').includes('الباص') || String(log.action || '').includes('الطيران')
            ? 'transport'
            : String(log.action || '').includes('سكن') || String(log.action || '').includes('تسكين')
            ? 'housing'
            : 'system';

          // Hide financial audit details from roles without finance access
          if (mappedCategory === 'finance' && !policy.canViewFinancialDetails) return;

          mergedTimeline.push({
            id: `act_${logId}`,
            timestamp: String(log.timestamp || ''),
            category: mappedCategory,
            title: String(log.action || 'تحديث على السجل'),
            details: cleanDetails || cleanTarget,
            actorName: String(log.adminName || log.username || 'النظام'),
            actorRole: String(log.userRole || ''),
            source: 'activity_log',
          });
        });
      }

      // Deduplicate & sort descending by timestamp
      const seenKeys = new Set<string>();
      const uniqueTimeline = mergedTimeline
        .filter((e) => {
          const key = `${e.timestamp.slice(0, 19)}_${e.title}`;
          if (seenKeys.has(key)) return false;
          seenKeys.add(key);
          return true;
        })
        .sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')));

      const payload: PilgrimJourneyViewPayload = {
        pilgrimId: pilgrim.id,
        fileNumber: resolvePilgrimFileNumber(pilgrim),
        seasonYear: resolvePilgrimSeasonYear(pilgrim),
        pilgrim: sanitizePilgrimForPolicy(pilgrim, policy),
        matchedPackage: matchedPkg
          ? {
              id: matchedPkg.id,
              title: matchedPkg.title,
              type: matchedPkg.type,
              price: matchedPkg.price,
              transport: matchedPkg.transport,
              accommodationMakkah: matchedPkg.accommodationMakkah,
              accommodationMadinah: matchedPkg.accommodationMadinah,
              campMina: matchedPkg.campMina,
            }
          : null,
        religiousGuide,
        record: sanitizedRecord,
        completeness,
        currentStage,
        requirementsProfile: profile,
        accessPolicy: policy,
        availableSupervisors,
        mergedTimeline: uniqueTimeline,
      };

      res.json(payload);
    } catch (err: any) {
      console.error('Error in GET /api/journey/file/:pilgrimId:', err);
      res.status(500).json({ error: 'تعذر تحميل ملف رحلة الحاج.' });
    }
  });

  // 3. Server-Enforced Core Pilgrim Update (Single Source of Truth -> Reflects Across All Modules!)
  app.patch('/api/journey/file/:pilgrimId/core', async (req, res) => {
    const authCheck = await verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin) {
      res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }

    const pilgrimId = sanitizeDocId(req.params.pilgrimId);
    if (!pilgrimId) {
      res.status(400).json({ error: 'معرّف الحاج غير صالح.' });
      return;
    }

    try {
      const adminUser = resolveAdminUserFromVerified(authCheck.admin);
      const { resolveJourneyAccessPolicy } = await import('../utils/pilgrimJourneyEngine');
      const policy = resolveJourneyAccessPolicy(adminUser);

      const patch = req.body?.patch;
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        res.status(400).json({ error: 'بيانات التحديث غير صالحة.' });
        return;
      }

      const validation = validateCorePatchAgainstPolicy(patch, policy);
      if (!validation.allowed) {
        res.status(403).json({
          error: `عذراً، لا تملك صلاحية تعديل الحقول التالية: ${validation.unauthorizedFields.join('، ')}`,
          unauthorizedFields: validation.unauthorizedFields,
        });
        return;
      }

      if (Object.keys(validation.sanitizedPatch).length === 0) {
        res.status(400).json({ error: 'لا توجد حقول صالحة للتحديث.' });
        return;
      }

      const prevPilgrim = await store.getDoc<Pilgrim>('pilgrims', pilgrimId);
      if (!prevPilgrim) {
        res.status(404).json({ error: 'سجل الحاج غير موجود.' });
        return;
      }
      if (!prevPilgrim.id) prevPilgrim.id = pilgrimId;
      const updatedPilgrim: Pilgrim = {
        ...prevPilgrim,
        ...validation.sanitizedPatch,
      };

      await store.setDoc('pilgrims', pilgrimId, stripUndefinedDeep(updatedPilgrim), { merge: true });

      // Append timeline event to pilgrim_journey_records
      const [existingRecord, packages, reqConfig] = await Promise.all([
        loadJourneyRecordServer(store, pilgrimId),
        loadAllPackagesServer(store),
        loadRequirementsConfigServer(store),
      ]);
      const matchedPkg = matchPackageForPilgrim(updatedPilgrim, packages);
      const profile = resolvePackageRequirementsProfile(updatedPilgrim, matchedPkg, reqConfig);
      const hydrated = hydrateJourneyRecordWithLivePilgrim(updatedPilgrim, existingRecord, profile);
      const diff = describeCoreDiff(prevPilgrim, validation.sanitizedPatch);

      const newEvent: JourneyTimelineEvent = {
        id: `evt_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        timestamp: new Date().toISOString(),
        category: diff.category,
        title: diff.title,
        details: diff.details,
        actorName: authCheck.admin.adminName,
        actorRole: authCheck.admin.adminRole,
        source: 'journey',
      };
      hydrated.timeline = [newEvent, ...(hydrated.timeline || [])].slice(0, MAX_TIMELINE_EVENTS);
      await saveJourneyRecordServer(store, hydrated);

      await recordActivityLogServer(store, {
        admin: authCheck.admin,
        category: diff.category === 'finance' ? 'المالية والإيصالات' : 'ملف رحلة الحاج',
        action: diff.title,
        target: `ملف الحاج: ${resolvePilgrimFullName(updatedPilgrim)} (${resolvePilgrimFileNumber(updatedPilgrim)})`,
        details: diff.details,
      });

      const completeness = calculateJourneyCompleteness(updatedPilgrim, hydrated, matchedPkg, reqConfig);
      const currentStage = deriveCurrentJourneyStage(updatedPilgrim, completeness);

      res.json({
        ok: true,
        pilgrim: sanitizePilgrimForPolicy(updatedPilgrim, policy),
        completeness,
        currentStage,
        timelineEvent: newEvent,
      });
    } catch (err: any) {
      console.error('Error in PATCH /api/journey/file/:pilgrimId/core:', err);
      res.status(500).json({ error: 'تعذر حفظ التعديلات على ملف الحاج.' });
    }
  });

  // 4. Server-Enforced Operational Actions (Documents, Requirements, Tasks, Service Requests, Notes)
  app.post('/api/journey/file/:pilgrimId/action', async (req, res) => {
    const authCheck = await verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin) {
      res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }

    const pilgrimId = sanitizeDocId(req.params.pilgrimId);
    if (!pilgrimId) {
      res.status(400).json({ error: 'معرّف الحاج غير صالح.' });
      return;
    }

    try {
      const adminUser = resolveAdminUserFromVerified(authCheck.admin);
      const { resolveJourneyAccessPolicy } = await import('../utils/pilgrimJourneyEngine');
      const policy = resolveJourneyAccessPolicy(adminUser);

      const { actionType, payload } = req.body || {};
      const pilgrim = await store.getDoc<Pilgrim>('pilgrims', pilgrimId);
      if (!pilgrim) {
        res.status(404).json({ error: 'سجل الحاج غير موجود.' });
        return;
      }
      if (!pilgrim.id) pilgrim.id = pilgrimId;

      const [existingRecord, packages, reqConfig] = await Promise.all([
        loadJourneyRecordServer(store, pilgrimId),
        loadAllPackagesServer(store),
        loadRequirementsConfigServer(store),
      ]);
      const matchedPkg = matchPackageForPilgrim(pilgrim, packages);
      const profile = resolvePackageRequirementsProfile(pilgrim, matchedPkg, reqConfig);
      const record = hydrateJourneyRecordWithLivePilgrim(pilgrim, existingRecord, profile);
      const now = new Date().toISOString();

      let timelineEvent: JourneyTimelineEvent | null = null;

      if (actionType === 'upsert_document' || actionType === 'review_document') {
        if (!policy.sections.documents.edit && !policy.sections.documents.approve) {
          res.status(403).json({ error: 'عذراً، لا تملك صلاحية تعديل أو اعتماد المستندات.' });
          return;
        }
        const docKey = sanitizeDocId(payload?.key || `custom_${Date.now()}`);
        const title = safeString(payload?.title, 180);
        const status = ['pending', 'submitted', 'approved', 'rejected'].includes(payload?.status)
          ? payload.status
          : 'submitted';
        if (status === 'approved' && !policy.sections.documents.approve && !policy.isSuperAdmin) {
          res.status(403).json({ error: 'عذراً، لا تملك صلاحية اعتماد المستندات.' });
          return;
        }
        if (payload?.fileUrl && !isSafeUrl(payload.fileUrl)) {
          res.status(400).json({ error: 'رابط المستند غير صالح.' });
          return;
        }

        const existingIdx = record.documents.findIndex((d) => d.key === docKey);
        const updatedDoc: JourneyDocumentItem = {
          id: existingIdx >= 0 ? record.documents[existingIdx].id : `doc_${docKey}`,
          key: docKey,
          title: title || (existingIdx >= 0 ? record.documents[existingIdx].title : 'مستند إضافي'),
          mandatory:
            typeof payload?.mandatory === 'boolean'
              ? payload.mandatory
              : existingIdx >= 0
              ? record.documents[existingIdx].mandatory
              : false,
          status,
          fileUrl: payload?.fileUrl !== undefined ? safeString(payload.fileUrl, 2000) || undefined : record.documents[existingIdx]?.fileUrl,
          notes: payload?.notes !== undefined ? safeString(payload.notes, 500) : record.documents[existingIdx]?.notes,
          rejectionReason: status === 'rejected' ? safeString(payload?.rejectionReason, 300) : undefined,
          uploadedAt: payload?.fileUrl ? now : record.documents[existingIdx]?.uploadedAt,
          reviewedBy: status === 'approved' || status === 'rejected' ? authCheck.admin.adminName : record.documents[existingIdx]?.reviewedBy,
          reviewedAt: status === 'approved' || status === 'rejected' ? now : record.documents[existingIdx]?.reviewedAt,
        };
        if (existingIdx >= 0) record.documents[existingIdx] = updatedDoc;
        else record.documents.push(updatedDoc);

        const statusLabel =
          status === 'approved' ? 'معتمد' : status === 'rejected' ? 'مرفوض' : status === 'submitted' ? 'مرفوع للمراجعة' : 'بانتظار الرفع';
        timelineEvent = {
          id: `evt_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          timestamp: now,
          category: 'documents',
          title: `تحديث مستند: ${updatedDoc.title} (${statusLabel})`,
          details: updatedDoc.rejectionReason ? `سبب الرفض: ${updatedDoc.rejectionReason}` : updatedDoc.notes,
          actorName: authCheck.admin.adminName,
          actorRole: authCheck.admin.adminRole,
          source: 'journey',
        };
      } else if (actionType === 'toggle_admin_requirement' || actionType === 'add_admin_requirement') {
        if (!policy.sections.adminRequirements.edit) {
          res.status(403).json({ error: 'عذراً، لا تملك صلاحية تعديل المتطلبات الإدارية.' });
          return;
        }
        const key = sanitizeDocId(payload?.key || `req_${Date.now()}`);
        const idx = record.adminRequirements.findIndex((r) => r.key === key);
        const completed = Boolean(payload?.completed);
        const item: JourneyAdminRequirementItem = {
          id: idx >= 0 ? record.adminRequirements[idx].id : `req_${key}`,
          key,
          title: safeString(payload?.title, 200) || (idx >= 0 ? record.adminRequirements[idx].title : 'متطلب إداري'),
          category: ['administrative', 'health', 'logistics', 'religious', 'financial'].includes(payload?.category)
            ? payload.category
            : idx >= 0
            ? record.adminRequirements[idx].category
            : 'administrative',
          mandatory:
            typeof payload?.mandatory === 'boolean'
              ? payload.mandatory
              : idx >= 0
              ? record.adminRequirements[idx].mandatory
              : false,
          completed,
          completedBy: completed ? authCheck.admin.adminName : undefined,
          completedAt: completed ? now : undefined,
          notes: payload?.notes !== undefined ? safeString(payload.notes, 400) : record.adminRequirements[idx]?.notes,
        };
        if (idx >= 0) record.adminRequirements[idx] = item;
        else record.adminRequirements.push(item);

        timelineEvent = {
          id: `evt_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          timestamp: now,
          category: 'requirements',
          title: completed ? `إنجاز متطلب إداري: ${item.title}` : `تحديث متطلب إداري: ${item.title}`,
          details: item.notes,
          actorName: authCheck.admin.adminName,
          actorRole: authCheck.admin.adminRole,
          source: 'journey',
        };
      } else if (actionType === 'upsert_task') {
        if (!policy.sections.tasks.edit) {
          res.status(403).json({ error: 'عذراً، لا تملك صلاحية إدارة المهام.' });
          return;
        }
        const taskId = sanitizeDocId(payload?.id || `tsk_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`);
        const title = safeString(payload?.title, 220);
        if (!title) {
          res.status(400).json({ error: 'عنوان المهمة مطلوب.' });
          return;
        }
        const idx = record.tasks.findIndex((t) => t.id === taskId);
        const status = ['open', 'in_progress', 'done'].includes(payload?.status) ? payload.status : 'open';
        const priority = ['low', 'medium', 'high', 'urgent'].includes(payload?.priority) ? payload.priority : 'medium';
        const taskItem: JourneyTaskItem = {
          id: taskId,
          title,
          description: safeString(payload?.description, 800) || undefined,
          department: payload?.department || policy.role,
          assigneeId: safeString(payload?.assigneeId, 120) || undefined,
          assigneeName: safeString(payload?.assigneeName, 160) || undefined,
          priority,
          status,
          dueDate: safeString(payload?.dueDate, 30) || undefined,
          createdBy: idx >= 0 ? record.tasks[idx].createdBy : authCheck.admin.adminName,
          createdAt: idx >= 0 ? record.tasks[idx].createdAt : now,
          updatedAt: now,
          completedAt: status === 'done' ? now : undefined,
        };
        if (idx >= 0) record.tasks[idx] = taskItem;
        else record.tasks.unshift(taskItem);

        timelineEvent = {
          id: `evt_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          timestamp: now,
          category: 'tasks',
          title: idx >= 0 ? `تحديث مهمة: ${taskItem.title} (${status === 'done' ? 'مكتملة' : status === 'in_progress' ? 'قيد التنفيذ' : 'مفتوحة'})` : `إضافة مهمة جديدة: ${taskItem.title}`,
          details: taskItem.assigneeName ? `المسؤول: ${taskItem.assigneeName}` : undefined,
          actorName: authCheck.admin.adminName,
          actorRole: authCheck.admin.adminRole,
          source: 'journey',
        };
      } else if (actionType === 'delete_task') {
        if (!policy.sections.tasks.edit) {
          res.status(403).json({ error: 'غير مصرح بحذف المهام.' });
          return;
        }
        const taskId = sanitizeDocId(payload?.id);
        const existing = record.tasks.find((t) => t.id === taskId);
        record.tasks = record.tasks.filter((t) => t.id !== taskId);
        if (existing) {
          timelineEvent = {
            id: `evt_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
            timestamp: now,
            category: 'tasks',
            title: `حذف مهمة: ${existing.title}`,
            actorName: authCheck.admin.adminName,
            actorRole: authCheck.admin.adminRole,
            source: 'journey',
          };
        }
      } else if (actionType === 'upsert_service_request') {
        if (!policy.sections.serviceRequests.edit) {
          res.status(403).json({ error: 'غير مصرح بإدارة طلبات خدمة العملاء.' });
          return;
        }
        const reqId = sanitizeDocId(payload?.id || `srq_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`);
        const subject = safeString(payload?.subject, 220);
        if (!subject) {
          res.status(400).json({ error: 'موضوع الطلب مطلوب.' });
          return;
        }
        const idx = record.serviceRequests.findIndex((r) => r.id === reqId);
        const status = ['open', 'in_progress', 'resolved', 'closed'].includes(payload?.status)
          ? payload.status
          : 'open';
        const priority = ['low', 'medium', 'high', 'urgent'].includes(payload?.priority) ? payload.priority : 'medium';
        const srItem: JourneyServiceRequestItem = {
          id: reqId,
          ticketNumber: idx >= 0 ? record.serviceRequests[idx].ticketNumber : `CS-${String(Date.now()).slice(-5)}`,
          category: payload?.category || 'استفسار عام',
          subject,
          description: safeString(payload?.description, 1500),
          priority,
          status,
          assignedTo: safeString(payload?.assignedTo, 160) || undefined,
          resolutionNote: safeString(payload?.resolutionNote, 800) || undefined,
          createdBy: idx >= 0 ? record.serviceRequests[idx].createdBy : authCheck.admin.adminName,
          createdAt: idx >= 0 ? record.serviceRequests[idx].createdAt : now,
          updatedAt: now,
          resolvedAt: status === 'resolved' || status === 'closed' ? now : undefined,
        };
        if (idx >= 0) record.serviceRequests[idx] = srItem;
        else record.serviceRequests.unshift(srItem);

        timelineEvent = {
          id: `evt_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          timestamp: now,
          category: 'service_request',
          title: idx >= 0 ? `تحديث طلب خدمة عملاء #${srItem.ticketNumber}: ${srItem.subject}` : `فتح طلب خدمة عملاء #${srItem.ticketNumber}: ${srItem.subject}`,
          details: srItem.resolutionNote || srItem.description.slice(0, 180),
          actorName: authCheck.admin.adminName,
          actorRole: authCheck.admin.adminRole,
          source: 'journey',
        };
      } else if (actionType === 'add_admin_note') {
        if (!policy.sections.adminNotes.edit) {
          res.status(403).json({ error: 'غير مصرح بإضافة الملاحظات الإدارية.' });
          return;
        }
        const content = safeString(payload?.content, 1500);
        if (!content) {
          res.status(400).json({ error: 'نص الملاحظة مطلوب.' });
          return;
        }
        const visibility = ['all_staff', 'department_only', 'management_only'].includes(payload?.visibility)
          ? payload.visibility
          : 'all_staff';
        const noteItem: JourneyAdminNoteItem = {
          id: `note_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`,
          content,
          department: policy.role,
          visibility: visibility === 'management_only' && !policy.isSuperAdmin ? 'department_only' : visibility,
          pinned: Boolean(payload?.pinned),
          authorId: authCheck.admin.uid,
          authorName: authCheck.admin.adminName,
          createdAt: now,
        };
        record.adminNotes.unshift(noteItem);

        timelineEvent = {
          id: `evt_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
          timestamp: now,
          category: 'notes',
          title: 'إضافة ملاحظة إدارية على ملف الحاج',
          details: content.slice(0, 140),
          actorName: authCheck.admin.adminName,
          actorRole: authCheck.admin.adminRole,
          source: 'journey',
        };
      } else {
        res.status(400).json({ error: 'نوع العملية غير مدعوم.' });
        return;
      }

      if (timelineEvent) {
        record.timeline = [timelineEvent, ...(record.timeline || [])].slice(0, MAX_TIMELINE_EVENTS);
      }
      await saveJourneyRecordServer(store, record);

      if (timelineEvent) {
        await recordActivityLogServer(store, {
          admin: authCheck.admin,
          category: 'ملف رحلة الحاج',
          action: timelineEvent.title,
          target: `ملف الحاج: ${resolvePilgrimFullName(pilgrim)} (${resolvePilgrimFileNumber(pilgrim)})`,
          details: timelineEvent.details,
        });
      }

      const completeness = calculateJourneyCompleteness(pilgrim, record, matchedPkg, reqConfig);
      const currentStage = deriveCurrentJourneyStage(pilgrim, completeness);

      res.json({
        ok: true,
        record: sanitizeJourneyRecordForPolicy(record, policy),
        completeness,
        currentStage,
        timelineEvent,
      });
    } catch (err: any) {
      console.error('Error in POST /api/journey/file/:pilgrimId/action:', err);
      res.status(500).json({ error: 'تعذر تنفيذ العملية على ملف رحلة الحاج.' });
    }
  });

  // 5. Customizable Per-Package Mandatory Requirements Configuration
  app.get('/api/journey/requirements-config', async (req, res) => {
    const authCheck = await verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin) {
      res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }
    const config = await loadRequirementsConfigServer(store);
    res.json({ config });
  });

  app.put('/api/journey/requirements-config', async (req, res) => {
    const authCheck = await verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin) {
      res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }

    const adminUser = resolveAdminUserFromVerified(authCheck.admin);
    const { resolveJourneyAccessPolicy } = await import('../utils/pilgrimJourneyEngine');
    const policy = resolveJourneyAccessPolicy(adminUser);

    if (!policy.canManageRequirementsConfig) {
      res.status(403).json({ error: 'عذراً، تخصيص المتطلبات الإلزامية للباقات متاح للإدارة العامة فقط.' });
      return;
    }

    const profile = req.body?.profile as PackageRequirementsProfile | undefined;
    if (!profile || typeof profile.profileKey !== 'string' || !profile.profileKey.trim()) {
      res.status(400).json({ error: 'بيانات قالب متطلبات الباقة غير مكتملة.' });
      return;
    }

    try {
      const current = await loadRequirementsConfigServer(store);
      const cleanKey = profile.profileKey.trim().slice(0, 120);
      const now = new Date().toISOString();
      const updatedProfile: PackageRequirementsProfile = {
        profileKey: cleanKey,
        label: safeString(profile.label, 180) || cleanKey,
        requireBasicData: Boolean(profile.requireBasicData),
        requireDocuments: Boolean(profile.requireDocuments),
        requireFinancial: Boolean(profile.requireFinancial),
        requireTransport: Boolean(profile.requireTransport),
        requireHousing: Boolean(profile.requireHousing),
        requireHousingMakkah: Boolean(profile.requireHousingMakkah),
        requireHousingMadinah: Boolean(profile.requireHousingMadinah),
        requireHousingMina: Boolean(profile.requireHousingMina),
        requireGroupAndSupervisor: Boolean(profile.requireGroupAndSupervisor),
        requireAdminRequirements: Boolean(profile.requireAdminRequirements),
        mandatoryDocumentKeys: Array.isArray(profile.mandatoryDocumentKeys)
          ? profile.mandatoryDocumentKeys.slice(0, 20).map((d) => ({
              key: sanitizeDocId(d.key || `doc_${Date.now()}`),
              title: safeString(d.title, 180),
              mandatory: Boolean(d.mandatory),
            }))
          : [],
        mandatoryAdminRequirements: Array.isArray(profile.mandatoryAdminRequirements)
          ? profile.mandatoryAdminRequirements.slice(0, 20).map((r) => ({
              key: sanitizeDocId(r.key || `req_${Date.now()}`),
              title: safeString(r.title, 180),
              mandatory: Boolean(r.mandatory),
            }))
          : [],
        updatedAt: now,
        updatedBy: authCheck.admin.adminName,
      };

      const nextConfig: JourneyRequirementsConfig = {
        id: 'journey_requirements',
        profiles: {
          ...current.profiles,
          [cleanKey]: updatedProfile,
        },
        updatedAt: now,
        updatedBy: authCheck.admin.adminName,
      };

      await store.setDoc('settings', 'journey_requirements', stripUndefinedDeep(nextConfig), {
        merge: true,
      });

      await recordActivityLogServer(store, {
        admin: authCheck.admin,
        category: 'إعدادات المتطلبات والباقات',
        action: `تحديث المتطلبات الإلزامية لملف الرحلة (${updatedProfile.label})`,
        target: cleanKey,
      });

      res.json({ ok: true, config: nextConfig, profile: updatedProfile });
    } catch (err: any) {
      console.error('Error in PUT /api/journey/requirements-config:', err);
      res.status(500).json({ error: 'تعذر حفظ تخصيص المتطلبات الإلزامية للباقة.' });
    }
  });

  // 6. Role-Filtered Journey Records List (for Command Center & Reports Library)
  app.get('/api/journey/records', async (req, res) => {
    const authCheck = await verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin) {
      res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }

    try {
      const adminUser = resolveAdminUserFromVerified(authCheck.admin);
      const { resolveJourneyAccessPolicy } = await import('../utils/pilgrimJourneyEngine');
      const policy = resolveJourneyAccessPolicy(adminUser);

      const list = await store.listCollection<PilgrimJourneyRecord>('pilgrim_journey_records');
      const records: PilgrimJourneyRecord[] = list.map((d) => {
        const raw = { ...d, pilgrimId: d.pilgrimId || d.id };
        return sanitizeJourneyRecordForPolicy(raw, policy);
      });
      res.json({ ok: true, records });
    } catch (err: any) {
      console.error('Error in GET /api/journey/records:', err);
      res.status(500).json({ error: 'تعذر تحميل سجلات رحلة الحجاج.' });
    }
  });

  // 7. Server-Authenticated & Role-Enforced Cross-Department Timeline Event Append
  app.post('/api/journey/file/:pilgrimId/timeline-event', async (req, res) => {
    const authCheck = await verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin) {
      res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }

    const pilgrimId = sanitizeDocId(req.params.pilgrimId);
    if (!pilgrimId) {
      res.status(400).json({ error: 'معرّف الحاج غير صالح.' });
      return;
    }

    try {
      const body = (req.body || {}) as {
        category?: JourneyTimelineCategory;
        title?: string;
        details?: string;
      };
      const title = safeString(body.title, 260);
      if (!title) {
        res.status(400).json({ error: 'عنوان الحدث مطلوب.' });
        return;
      }

      const validCategories = new Set<JourneyTimelineCategory>([
        'booking',
        'documents',
        'requirements',
        'finance',
        'transport',
        'housing',
        'group_supervisor',
        'tasks',
        'service_request',
        'notes',
        'system',
      ]);
      const category: JourneyTimelineCategory = validCategories.has(body.category as JourneyTimelineCategory)
        ? (body.category as JourneyTimelineCategory)
        : 'system';

      const adminUser = resolveAdminUserFromVerified(authCheck.admin);
      const { resolveJourneyAccessPolicy } = await import('../utils/pilgrimJourneyEngine');
      const policy = resolveJourneyAccessPolicy(adminUser);

      const isAuthorizedCategory = (() => {
        if (policy.isSuperAdmin) return true;
        if (category === 'finance') return Boolean(policy.sections.finance.edit);
        if (category === 'transport') return Boolean(policy.sections.transport.edit);
        if (category === 'housing') return Boolean(policy.sections.housing.edit);
        if (category === 'documents') return Boolean(policy.sections.documents.edit);
        if (category === 'booking' || category === 'requirements') {
          return Boolean(policy.sections.booking.edit || policy.sections.adminRequirements.edit);
        }
        if (category === 'group_supervisor') {
          return Boolean(policy.sections.group.edit || policy.sections.supervisor.edit);
        }
        if (category === 'tasks') return Boolean(policy.sections.tasks.edit);
        if (category === 'service_request') return Boolean(policy.sections.serviceRequests.edit);
        if (category === 'notes') return Boolean(policy.sections.adminNotes.edit);
        return policy.role === 'الإشراف المكتبي';
      })();

      if (!isAuthorizedCategory) {
        res.status(403).json({
          error: `مرفوض أمنياً: دورك الوظيفي (${policy.role}) لا يملك صلاحية تسجيل أحداث زمنية ضمن تصنيف «${category}».`,
        });
        return;
      }

      const [pilgrimDoc, existingRecord, packages, reqConfig] = await Promise.all([
        store.getDoc<Pilgrim>('pilgrims', pilgrimId),
        loadJourneyRecordServer(store, pilgrimId),
        loadAllPackagesServer(store),
        loadRequirementsConfigServer(store),
      ]);

      const pilgrim = pilgrimDoc
        ? ({ ...pilgrimDoc, id: pilgrimDoc.id || pilgrimId } as Pilgrim)
        : ({ id: pilgrimId } as Pilgrim);
      const matchedPkg = matchPackageForPilgrim(pilgrim, packages);
      const profile = resolvePackageRequirementsProfile(pilgrim, matchedPkg, reqConfig);
      const hydrated = hydrateJourneyRecordWithLivePilgrim(pilgrim, existingRecord, profile);

      const evt: JourneyTimelineEvent = {
        id: `evt_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        timestamp: new Date().toISOString(),
        category,
        title,
        details: body.details ? safeString(body.details, 600) : undefined,
        actorName: authCheck.admin.adminName || 'النظام',
        actorRole: authCheck.admin.adminRole || '',
        source: 'journey',
      };

      hydrated.timeline = [evt, ...(hydrated.timeline || [])].slice(0, MAX_TIMELINE_EVENTS);
      await saveJourneyRecordServer(store, hydrated);

      res.json({ ok: true, timelineEvent: evt });
    } catch (err: any) {
      console.error('Error in POST /api/journey/file/:pilgrimId/timeline-event:', err);
      res.status(500).json({ error: 'تعذر تسجيل الحدث الزمني.' });
    }
  });
}
