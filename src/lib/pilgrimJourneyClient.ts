import { collection, doc, getDoc, getDocs, setDoc } from 'firebase/firestore';
import { auth, db } from './firebase';
import type { AdminUser, HajjPackage, Pilgrim } from '../types';
import type {
  JourneyRequirementsConfig,
  JourneySearchResultItem,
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
  resolveJourneyAccessPolicy,
  resolvePackageRequirementsProfile,
  resolvePilgrimFileNumber,
  resolvePilgrimFullName,
  resolvePilgrimSeasonYear,
  sanitizeJourneyRecordForPolicy,
  sanitizePilgrimForPolicy,
  validateCorePatchAgainstPolicy,
} from '../utils/pilgrimJourneyEngine';
import { fetchWithTimeout } from '../utils/safeFetch';
import { safeStorage } from '../utils/safeStorage';

async function buildJourneyHeaders(currentAdminUser: AdminUser | null): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  let bearerToken: string | null = null;
  try {
    const fbToken = await auth.currentUser?.getIdToken();
    if (fbToken) bearerToken = fbToken;
  } catch {
    // ignore if non-Google staff session
  }
  if (!bearerToken) {
    const storedSess = safeStorage.getItem('qaem_admin_session_token');
    if (storedSess && storedSess.startsWith('qaem_sess_')) {
      bearerToken = storedSess;
    }
  }
  if (bearerToken) {
    headers['Authorization'] = `Bearer ${bearerToken}`;
  }
  if (currentAdminUser?.username) {
    headers['X-Admin-Username'] = encodeURIComponent(currentAdminUser.username);
  }
  if (currentAdminUser?.id) {
    headers['X-Admin-Id'] = encodeURIComponent(currentAdminUser.id);
  }
  return headers;
}

function isJsonResponse(resp: Response): boolean {
  const ct = resp.headers.get('content-type') || '';
  return ct.includes('application/json');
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

/**
 * Appends a cross-department chronological event into pilgrim_journey_records/{pilgrimId}
 * whenever any other section (Transport, Housing, Finance, Pilgrims Table) updates a pilgrim.
 * Non-blocking and preserves all existing data without duplicating pilgrim fields.
 */
export async function appendPilgrimJourneyTimelineEvent(params: {
  pilgrim: Pilgrim;
  category: JourneyTimelineCategory;
  title: string;
  details?: string;
  actorName: string;
  actorRole?: string;
}): Promise<void> {
  try {
    const pilgrimId = String(params.pilgrim?.id || '').trim();
    if (!pilgrimId) return;
    const ref = doc(db, 'pilgrim_journey_records', pilgrimId);
    const snap = await getDoc(ref);
    const profile = resolvePackageRequirementsProfile(params.pilgrim, null, null);
    const existing = snap.exists() ? (snap.data() as PilgrimJourneyRecord) : null;
    const record = hydrateJourneyRecordWithLivePilgrim(params.pilgrim, existing, profile);

    const evt: JourneyTimelineEvent = {
      id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      category: params.category,
      title: params.title.slice(0, 260),
      details: params.details ? params.details.slice(0, 600) : undefined,
      actorName: params.actorName || 'النظام',
      actorRole: params.actorRole || '',
      source: 'journey',
    };

    const nextRecord: PilgrimJourneyRecord = {
      ...record,
      timeline: [evt, ...(record.timeline || [])].slice(0, 120),
      updatedAt: new Date().toISOString(),
    };
    await setDoc(ref, stripUndefined(nextRecord), { merge: true });
  } catch {
    // Non-blocking sync
  }
}

export async function searchJourneyFilesClient(params: {
  query: string;
  searchBy: 'all' | 'fileNumber' | 'name' | 'nationalId' | 'mobile' | 'groupNumber';
  seasonYear?: string;
  currentAdminUser: AdminUser | null;
  fallbackPilgrims: Pilgrim[];
  fallbackPackages: HajjPackage[];
}): Promise<{ items: JourneySearchResultItem[]; error?: string }> {
  const headers = await buildJourneyHeaders(params.currentAdminUser);
  const qs = new URLSearchParams();
  if (params.query.trim()) qs.set('q', params.query.trim());
  qs.set('by', params.searchBy);
  if (params.seasonYear) qs.set('season', params.seasonYear);

  try {
    const resp = await fetchWithTimeout(`/api/journey/search?${qs.toString()}`, {
      headers,
      timeoutMs: 6000,
    });
    if (isJsonResponse(resp)) {
      const data = await resp.json();
      if (!resp.ok) {
        return { items: [], error: data?.error || 'تعذر البحث في ملفات الحجاج.' };
      }
      if (Array.isArray(data.items)) {
        return { items: data.items };
      }
    }
  } catch {
    // Fallback when running static hosting without Express API
  }

  // Fallback client projection with identical strict RBAC policy
  const policy = resolveJourneyAccessPolicy(params.currentAdminUser);
  if (params.searchBy === 'nationalId' && !policy.canSearchByNationalId) {
    return { items: [], error: 'عذراً، دورك الوظيفي لا يملك صلاحية البحث برقم الهوية الوطنية.' };
  }
  if (params.searchBy === 'mobile' && !policy.canSearchByMobile) {
    return { items: [], error: 'عذراً، دورك الوظيفي لا يملك صلاحية البحث برقم الجوال.' };
  }

  const reqConfig = await fetchRequirementsConfigClient(params.currentAdminUser);
  const recordMap = new Map<string, PilgrimJourneyRecord>();
  try {
    const snap = await getDocs(collection(db, 'pilgrim_journey_records'));
    snap.docs.forEach((d) => {
      const rec = d.data() as PilgrimJourneyRecord;
      recordMap.set(d.id, { ...rec, id: d.id, pilgrimId: rec.pilgrimId || d.id });
    });
  } catch {
    // ignore
  }

  const q = params.query.trim().toLowerCase();
  const items: JourneySearchResultItem[] = [];
  for (const p of params.fallbackPilgrims) {
    if (p.isDeleted || p.status === 'محذوف') continue;
    const seasonYear = resolvePilgrimSeasonYear(p);
    if (params.seasonYear && params.seasonYear !== 'all' && seasonYear !== params.seasonYear) continue;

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
      if (params.searchBy === 'fileNumber') matched = matchFile;
      else if (params.searchBy === 'name') matched = matchName;
      else if (params.searchBy === 'groupNumber') matched = matchGroup;
      else if (params.searchBy === 'nationalId') matched = matchNationalId;
      else if (params.searchBy === 'mobile') matched = matchMobile;
      else matched = matchFile || matchName || matchGroup || matchNationalId || matchMobile;
      if (!matched) continue;
    }

    const title = (p.selectedPackage || p.packageType || '').trim().toLowerCase();
    const matchedPkg =
      params.fallbackPackages.find((pkg) => pkg.title.trim().toLowerCase() === title) || null;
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
  return { items };
}

export async function fetchPilgrimJourneyFileClient(params: {
  pilgrimId: string;
  currentAdminUser: AdminUser | null;
  fallbackPilgrim?: Pilgrim | null;
  fallbackPackages: HajjPackage[];
  fallbackAdmins: AdminUser[];
}): Promise<{ data: PilgrimJourneyViewPayload | null; error?: string }> {
  const headers = await buildJourneyHeaders(params.currentAdminUser);

  try {
    const resp = await fetchWithTimeout(`/api/journey/file/${encodeURIComponent(params.pilgrimId)}`, {
      headers,
      timeoutMs: 6500,
    });
    if (isJsonResponse(resp)) {
      const json = await resp.json();
      if (!resp.ok) {
        return { data: null, error: json?.error || 'تعذر تحميل ملف رحلة الحاج.' };
      }
      if (json?.pilgrimId) {
        return { data: json as PilgrimJourneyViewPayload };
      }
    }
  } catch {
    // Fallback to direct Firestore read when Express API is unavailable (e.g. static Cloudflare Pages)
  }

  let pilgrim = params.fallbackPilgrim || null;
  if (!pilgrim) {
    const snap = await getDoc(doc(db, 'pilgrims', params.pilgrimId));
    if (snap.exists()) {
      pilgrim = { ...(snap.data() as Pilgrim), id: snap.id };
    }
  }
  if (!pilgrim) {
    return { data: null, error: 'ملف الحاج غير موجود.' };
  }

  const policy = resolveJourneyAccessPolicy(params.currentAdminUser);
  const reqConfig = await fetchRequirementsConfigClient(params.currentAdminUser);
  const title = (pilgrim.selectedPackage || pilgrim.packageType || '').trim().toLowerCase();
  const matchedPkg =
    params.fallbackPackages.find((pkg) => pkg.title.trim().toLowerCase() === title) || null;
  const profile = resolvePackageRequirementsProfile(pilgrim, matchedPkg, reqConfig);

  let existingRecord: PilgrimJourneyRecord | null = null;
  try {
    const recSnap = await getDoc(doc(db, 'pilgrim_journey_records', pilgrim.id));
    if (recSnap.exists()) {
      existingRecord = { ...(recSnap.data() as PilgrimJourneyRecord), id: recSnap.id };
    }
  } catch {
    // ignore
  }

  const hydrated = hydrateJourneyRecordWithLivePilgrim(pilgrim, existingRecord, profile);
  const completeness = calculateJourneyCompleteness(pilgrim, hydrated, matchedPkg, reqConfig);
  const currentStage = deriveCurrentJourneyStage(pilgrim, completeness);
  const sanitizedRecord = sanitizeJourneyRecordForPolicy(hydrated, policy);

  return {
    data: {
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
      religiousGuide: null,
      record: sanitizedRecord,
      completeness,
      currentStage,
      requirementsProfile: profile,
      accessPolicy: policy,
      availableSupervisors: params.fallbackAdmins
        .filter((a) => a.status !== 'suspended')
        .map((a) => ({ id: a.id, fullName: a.fullName, role: a.role })),
      mergedTimeline: sanitizedRecord.timeline,
    },
  };
}

export async function updatePilgrimJourneyCoreClient(params: {
  pilgrimId: string;
  patch: Record<string, any>;
  currentAdminUser: AdminUser | null;
  fallbackPilgrim?: Pilgrim | null;
  onFallbackUpdatePilgrim?: (updated: Pilgrim) => void;
}): Promise<{ ok: boolean; error?: string }> {
  const headers = await buildJourneyHeaders(params.currentAdminUser);

  try {
    const resp = await fetchWithTimeout(`/api/journey/file/${encodeURIComponent(params.pilgrimId)}/core`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ patch: params.patch }),
      timeoutMs: 6500,
    });
    if (isJsonResponse(resp)) {
      const json = await resp.json();
      if (!resp.ok) {
        return { ok: false, error: json?.error || 'غير مصرح بهذا التعديل.' };
      }
      return { ok: true };
    }
  } catch {
    // Fallback when Express API is unavailable
  }

  const policy = resolveJourneyAccessPolicy(params.currentAdminUser);
  const check = validateCorePatchAgainstPolicy(params.patch, policy);
  if (!check.allowed) {
    return {
      ok: false,
      error: `لا تملك صلاحية تعديل الحقول: ${check.unauthorizedFields.join('، ')}`,
    };
  }
  if (params.fallbackPilgrim && params.onFallbackUpdatePilgrim) {
    const updated: Pilgrim = { ...params.fallbackPilgrim, ...check.sanitizedPatch };
    params.onFallbackUpdatePilgrim(updated);
    return { ok: true };
  }
  await setDoc(doc(db, 'pilgrims', params.pilgrimId), stripUndefined(check.sanitizedPatch), {
    merge: true,
  });
  return { ok: true };
}

export async function runPilgrimJourneyActionClient(params: {
  pilgrimId: string;
  actionType:
    | 'upsert_document'
    | 'review_document'
    | 'toggle_admin_requirement'
    | 'add_admin_requirement'
    | 'upsert_task'
    | 'delete_task'
    | 'upsert_service_request'
    | 'add_admin_note';
  payload: Record<string, any>;
  currentAdminUser: AdminUser | null;
  fallbackPilgrim?: Pilgrim | null;
}): Promise<{ ok: boolean; error?: string }> {
  const headers = await buildJourneyHeaders(params.currentAdminUser);

  try {
    const resp = await fetchWithTimeout(`/api/journey/file/${encodeURIComponent(params.pilgrimId)}/action`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ actionType: params.actionType, payload: params.payload }),
      timeoutMs: 6500,
    });
    if (isJsonResponse(resp)) {
      const json = await resp.json();
      if (!resp.ok) {
        return { ok: false, error: json?.error || 'تعذر تنفيذ العملية.' };
      }
      return { ok: true };
    }
  } catch {
    // Fallback for static hosting
  }

  // Fallback direct Firestore persistence
  const ref = doc(db, 'pilgrim_journey_records', params.pilgrimId);
  const snap = await getDoc(ref);
  const basePilgrim = params.fallbackPilgrim || ({ id: params.pilgrimId } as Pilgrim);
  const profile = resolvePackageRequirementsProfile(basePilgrim, null, null);
  const record = hydrateJourneyRecordWithLivePilgrim(
    basePilgrim,
    snap.exists() ? (snap.data() as PilgrimJourneyRecord) : null,
    profile
  );
  const now = new Date().toISOString();
  const actor = params.currentAdminUser?.fullName || 'مشرف النظام';
  const role = params.currentAdminUser?.role || 'الإدارة العامة';

  if (params.actionType === 'upsert_document' || params.actionType === 'review_document') {
    const key = String(params.payload.key || `custom_${Date.now()}`);
    const idx = record.documents.findIndex((d) => d.key === key);
    const nextDoc = {
      id: idx >= 0 ? record.documents[idx].id : `doc_${key}`,
      key,
      title: String(params.payload.title || record.documents[idx]?.title || 'مستند'),
      mandatory: Boolean(params.payload.mandatory ?? record.documents[idx]?.mandatory ?? false),
      status: params.payload.status || 'submitted',
      fileUrl: params.payload.fileUrl ?? record.documents[idx]?.fileUrl,
      notes: params.payload.notes ?? record.documents[idx]?.notes,
      rejectionReason: params.payload.rejectionReason,
      reviewedBy: actor,
      reviewedAt: now,
    };
    if (idx >= 0) record.documents[idx] = nextDoc;
    else record.documents.push(nextDoc);
  } else if (params.actionType === 'toggle_admin_requirement' || params.actionType === 'add_admin_requirement') {
    const key = String(params.payload.key || `req_${Date.now()}`);
    const idx = record.adminRequirements.findIndex((r) => r.key === key);
    const completed = Boolean(params.payload.completed);
    const nextReq = {
      id: idx >= 0 ? record.adminRequirements[idx].id : `req_${key}`,
      key,
      title: String(params.payload.title || record.adminRequirements[idx]?.title || 'متطلب إداري'),
      category: params.payload.category || record.adminRequirements[idx]?.category || 'administrative',
      mandatory: Boolean(params.payload.mandatory ?? record.adminRequirements[idx]?.mandatory ?? false),
      completed,
      completedBy: completed ? actor : undefined,
      completedAt: completed ? now : undefined,
      notes: params.payload.notes ?? record.adminRequirements[idx]?.notes,
    };
    if (idx >= 0) record.adminRequirements[idx] = nextReq;
    else record.adminRequirements.push(nextReq);
  } else if (params.actionType === 'upsert_task') {
    const id = String(params.payload.id || `tsk_${Date.now()}`);
    const idx = record.tasks.findIndex((t) => t.id === id);
    const nextTask = {
      id,
      title: String(params.payload.title || ''),
      description: params.payload.description,
      department: params.payload.department || (role as any),
      assigneeId: params.payload.assigneeId,
      assigneeName: params.payload.assigneeName,
      priority: params.payload.priority || 'medium',
      status: params.payload.status || 'open',
      dueDate: params.payload.dueDate,
      createdBy: idx >= 0 ? record.tasks[idx].createdBy : actor,
      createdAt: idx >= 0 ? record.tasks[idx].createdAt : now,
      updatedAt: now,
    };
    if (idx >= 0) record.tasks[idx] = nextTask;
    else record.tasks.unshift(nextTask);
  } else if (params.actionType === 'delete_task') {
    record.tasks = record.tasks.filter((t) => t.id !== params.payload.id);
  } else if (params.actionType === 'upsert_service_request') {
    const id = String(params.payload.id || `srq_${Date.now()}`);
    const idx = record.serviceRequests.findIndex((r) => r.id === id);
    const nextSr = {
      id,
      ticketNumber: idx >= 0 ? record.serviceRequests[idx].ticketNumber : `CS-${String(Date.now()).slice(-5)}`,
      category: params.payload.category || 'استفسار عام',
      subject: String(params.payload.subject || ''),
      description: String(params.payload.description || ''),
      priority: params.payload.priority || 'medium',
      status: params.payload.status || 'open',
      assignedTo: params.payload.assignedTo,
      resolutionNote: params.payload.resolutionNote,
      createdBy: idx >= 0 ? record.serviceRequests[idx].createdBy : actor,
      createdAt: idx >= 0 ? record.serviceRequests[idx].createdAt : now,
      updatedAt: now,
    };
    if (idx >= 0) record.serviceRequests[idx] = nextSr;
    else record.serviceRequests.unshift(nextSr);
  } else if (params.actionType === 'add_admin_note') {
    record.adminNotes.unshift({
      id: `note_${Date.now()}`,
      content: String(params.payload.content || ''),
      department: role as any,
      visibility: params.payload.visibility || 'all_staff',
      pinned: Boolean(params.payload.pinned),
      authorId: params.currentAdminUser?.id || 'admin',
      authorName: actor,
      createdAt: now,
    });
  }

  record.updatedAt = now;
  await setDoc(ref, stripUndefined(record), { merge: true });
  return { ok: true };
}

export async function fetchRequirementsConfigClient(
  currentAdminUser: AdminUser | null
): Promise<JourneyRequirementsConfig> {
  const defaults = createDefaultRequirementsConfig();
  const headers = await buildJourneyHeaders(currentAdminUser);

  try {
    const resp = await fetchWithTimeout('/api/journey/requirements-config', {
      headers,
      timeoutMs: 5000,
    });
    if (isJsonResponse(resp) && resp.ok) {
      const json = await resp.json();
      if (json?.config?.profiles) {
        return json.config as JourneyRequirementsConfig;
      }
    }
  } catch {
    // fallback direct Firestore
  }

  try {
    const snap = await getDoc(doc(db, 'settings', 'journey_requirements'));
    if (snap.exists()) {
      const data = snap.data() as Partial<JourneyRequirementsConfig>;
      return {
        id: 'journey_requirements',
        updatedAt: data.updatedAt || defaults.updatedAt,
        updatedBy: data.updatedBy,
        profiles: { ...defaults.profiles, ...(data.profiles || {}) },
      };
    }
  } catch {
    // ignore
  }
  return defaults;
}

export async function saveRequirementsProfileClient(
  profile: PackageRequirementsProfile,
  currentAdminUser: AdminUser | null
): Promise<{ ok: boolean; error?: string; config?: JourneyRequirementsConfig }> {
  const headers = await buildJourneyHeaders(currentAdminUser);

  try {
    const resp = await fetchWithTimeout('/api/journey/requirements-config', {
      method: 'PUT',
      headers,
      body: JSON.stringify({ profile }),
      timeoutMs: 6000,
    });
    if (isJsonResponse(resp)) {
      const json = await resp.json();
      if (!resp.ok) {
        return { ok: false, error: json?.error || 'تعذر حفظ تخصيص المتطلبات.' };
      }
      return { ok: true, config: json.config };
    }
  } catch {
    // fallback direct Firestore
  }

  const current = await fetchRequirementsConfigClient(currentAdminUser);
  const nextConfig: JourneyRequirementsConfig = {
    id: 'journey_requirements',
    updatedAt: new Date().toISOString(),
    updatedBy: currentAdminUser?.fullName || 'الإدارة العامة',
    profiles: {
      ...current.profiles,
      [profile.profileKey]: {
        ...profile,
        updatedAt: new Date().toISOString(),
        updatedBy: currentAdminUser?.fullName || 'الإدارة العامة',
      },
    },
  };
  await setDoc(doc(db, 'settings', 'journey_requirements'), stripUndefined(nextConfig), {
    merge: true,
  });
  return { ok: true, config: nextConfig };
}
