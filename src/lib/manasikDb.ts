import { INITIAL_MANASIK_STAGES } from '../data/manasikSeedData';
import { ManasikRitualItem, ManasikStage, PilgrimManasikProgress } from '../types';
import { safeStorage } from '../utils/safeStorage';
import { fetchWithTimeout } from '../utils/safeFetch';
import {
  createServerPollingSubscription,
  SECONDARY_CATALOG_POLL_MS,
} from './adminApiClient';
import { resolveApiUrl } from './apiClient';
import { buildVerifiedAdminHeaders, recordAuditEvent } from './governanceDb';

export const MANASIK_COLLECTION = 'manasik_stages';
export const PILGRIM_PROGRESS_COLLECTION = 'pilgrim_manasik_progress';
export const MANASIK_STAGES_CACHE_KEY = 'qaem_manasik_stages_cache_v1';
export const MANASIK_PROGRESS_STORAGE_KEY = 'qaem_manasik_completed_ids_v1';
const MANASIK_SEED_GUARD_KEY = 'qaem_manasik_seeded_once_v1';

function stripUndefinedDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== undefined)
      .map((item) => stripUndefinedDeep(item)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value as Record<string, any>)) {
      if (v !== undefined) {
        out[k] = stripUndefinedDeep(v);
      }
    }
    return out as T;
  }
  return value;
}

export function normalizeStageRituals(rituals: unknown): ManasikRitualItem[] {
  if (!Array.isArray(rituals)) return [];
  return rituals
    .filter((r) => r && typeof r === 'object' && typeof (r as any).title === 'string')
    .map((r: any, idx: number) => {
      const item: ManasikRitualItem = {
        id: String(r.id || `ritual-${idx + 1}`).slice(0, 120),
        title: String(r.title || '').trim().slice(0, 300),
        ruling: (r.ruling || '') as ManasikRitualItem['ruling'],
        explanation: String(r.explanation || '').slice(0, 5000),
        campaignNote: String(r.campaignNote || '').slice(0, 1000),
        order: typeof r.order === 'number' && Number.isFinite(r.order) ? r.order : idx + 1,
        isEnabled: r.isEnabled !== false,
      };
      if (r.updatedAt) {
        item.updatedAt = String(r.updatedAt);
      }
      return item;
    })
    .sort((a, b) => a.order - b.order);
}

export function normalizeManasikStage(raw: any, docId?: string): ManasikStage {
  const stage: ManasikStage = {
    id: String(raw?.id || docId || `stage-${Date.now()}`).slice(0, 120),
    title: String(raw?.title || '').trim().slice(0, 250),
    subtitle: String(raw?.subtitle || '').slice(0, 300),
    summary: String(raw?.summary || '').slice(0, 2000),
    campaignTip: String(raw?.campaignTip || '').slice(0, 1500),
    order: typeof raw?.order === 'number' && Number.isFinite(raw.order) ? raw.order : 99,
    isEnabled: raw?.isEnabled !== false,
    rituals: normalizeStageRituals(raw?.rituals),
  };
  if (raw?.updatedAt) {
    stage.updatedAt = String(raw.updatedAt);
  }
  if (raw?.updatedBy) {
    stage.updatedBy = String(raw.updatedBy).slice(0, 120);
  }
  return stage;
}

export function readCachedManasikStages(): ManasikStage[] {
  try {
    const raw = safeStorage.getItem(MANASIK_STAGES_CACHE_KEY);
    if (!raw) {
      const wasSeeded = safeStorage.getItem(MANASIK_SEED_GUARD_KEY) === '1';
      return wasSeeded ? [] : INITIAL_MANASIK_STAGES;
    }
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return INITIAL_MANASIK_STAGES;
    return parsed.map((s: any) => normalizeManasikStage(s)).sort((a, b) => a.order - b.order);
  } catch {
    return INITIAL_MANASIK_STAGES;
  }
}

export function writeCachedManasikStages(stages: ManasikStage[]): void {
  safeStorage.setJSON(MANASIK_STAGES_CACHE_KEY, stages);
}

let manasikSeedPromise: Promise<ManasikStage[]> | null = null;

export async function ensureManasikSeededOnce(): Promise<ManasikStage[]> {
  if (manasikSeedPromise) return manasikSeedPromise;

  manasikSeedPromise = (async () => {
    try {
      const resp = await fetchWithTimeout(resolveApiUrl('/api/content/manasik'), {
        method: 'GET',
        timeoutMs: 8000,
      });
      if (!resp.ok) return readCachedManasikStages();
      const json = await resp.json().catch(() => ({}));
      const list = Array.isArray(json?.stages)
        ? json.stages.map((d: any) => normalizeManasikStage(d, d?.id)).sort((a: ManasikStage, b: ManasikStage) => a.order - b.order)
        : [];
      safeStorage.setItem(MANASIK_SEED_GUARD_KEY, '1');
      writeCachedManasikStages(list);
      return list;
    } catch {
      return readCachedManasikStages();
    } finally {
      manasikSeedPromise = null;
    }
  })();

  return manasikSeedPromise;
}

export function subscribeToManasikStages(
  onStages: (stages: ManasikStage[]) => void
): () => void {
  onStages(readCachedManasikStages());

  return createServerPollingSubscription(
    async () => {
      const resp = await fetchWithTimeout(resolveApiUrl('/api/content/manasik'), {
        method: 'GET',
        timeoutMs: 8000,
      });
      if (!resp.ok) return readCachedManasikStages();
      const json = await resp.json().catch(() => ({}));
      const list = Array.isArray(json?.stages)
        ? json.stages.map((d: any) => normalizeManasikStage(d, d?.id)).sort((a: ManasikStage, b: ManasikStage) => a.order - b.order)
        : [];
      safeStorage.setItem(MANASIK_SEED_GUARD_KEY, '1');
      writeCachedManasikStages(list);
      return list;
    },
    onStages,
    { intervalMs: SECONDARY_CATALOG_POLL_MS }
  );
}

export async function saveManasikStage(
  stage: ManasikStage,
  actorName?: string
): Promise<ManasikStage> {
  const nowIso = new Date().toISOString();
  const normalized = stripUndefinedDeep(
    normalizeManasikStage(
      {
        ...stage,
        updatedAt: nowIso,
        updatedBy: actorName || stage.updatedBy || 'الإشراف الديني',
      },
      stage.id
    )
  );

  const headers = await buildVerifiedAdminHeaders();
  if (!headers.Authorization) {
    throw new Error('يلزم تسجيل الدخول بجلسة موثقة لتعديل مراحل دليل المناسك.');
  }
  const resp = await fetchWithTimeout(resolveApiUrl('/api/content/manasik/stage'), {
    method: 'POST',
    headers,
    timeoutMs: 10000,
    body: JSON.stringify(normalized),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(json?.error || 'تعذر حفظ مرحلة المناسك عبر الخادم.');
  }
  const saved = normalizeManasikStage(json?.stage || normalized, normalized.id);
  const cached = readCachedManasikStages();
  const exists = cached.some((s) => s.id === saved.id);
  const nextCache = (exists
    ? cached.map((s) => (s.id === saved.id ? saved : s))
    : [...cached, saved]
  ).sort((a, b) => a.order - b.order);
  writeCachedManasikStages(nextCache);

  if (actorName) {
    recordAuditEvent({
      adminName: actorName,
      category: 'المشرفين والإعدادات',
      action: exists ? 'تحديث مرحلة أو مناسك في دليل الحاج' : 'إضافة مرحلة جديدة لدليل المناسك',
      target: saved.title,
      details: `عدد المناسك: ${saved.rituals.length} | الحالة: ${saved.isEnabled ? 'مفعّل' : 'مخفي'}`,
    }).catch(() => {});
  }
  return saved;
}

export async function saveAllManasikStagesBatch(
  stages: ManasikStage[],
  actorName?: string
): Promise<ManasikStage[]> {
  const nowIso = new Date().toISOString();
  const normalizedList = stages.map((st, idx) =>
    stripUndefinedDeep(
      normalizeManasikStage(
        {
          ...st,
          order: idx + 1,
          updatedAt: nowIso,
          updatedBy: actorName || st.updatedBy || 'الإشراف الديني',
        },
        st.id
      )
    )
  );

  const headers = await buildVerifiedAdminHeaders();
  if (!headers.Authorization) {
    throw new Error('يلزم تسجيل الدخول بجلسة موثقة لترتيب مراحل المناسك.');
  }
  const resp = await fetchWithTimeout(resolveApiUrl('/api/content/manasik/batch'), {
    method: 'POST',
    headers,
    timeoutMs: 12000,
    body: JSON.stringify({ stages: normalizedList }),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(json?.error || 'تعذر حفظ ترتيب مراحل المناسك عبر الخادم.');
  }
  const savedList = Array.isArray(json?.stages)
    ? json.stages.map((d: any) => normalizeManasikStage(d, d?.id))
    : normalizedList;
  writeCachedManasikStages(savedList);
  return savedList;
}

export async function deleteManasikStage(
  stageId: string,
  stageTitle?: string,
  actorName?: string
): Promise<void> {
  const headers = await buildVerifiedAdminHeaders();
  if (!headers.Authorization) {
    throw new Error('يلزم تسجيل الدخول بجلسة موثقة لحذف مرحلة المناسك.');
  }
  const resp = await fetchWithTimeout(
    resolveApiUrl(`/api/content/manasik/stage/${encodeURIComponent(stageId)}`),
    {
      method: 'DELETE',
      headers,
      timeoutMs: 8000,
    }
  );
  if (!resp.ok) {
    const json = await resp.json().catch(() => ({}));
    throw new Error(json?.error || 'تعذر حذف مرحلة المناسك عبر الخادم.');
  }
  const nextCache = readCachedManasikStages().filter((s) => s.id !== stageId);
  writeCachedManasikStages(nextCache);

  if (actorName) {
    recordAuditEvent({
      adminName: actorName,
      category: 'المشرفين والإعدادات',
      action: 'حذف مرحلة من دليل المناسك',
      target: stageTitle || stageId,
    }).catch(() => {});
  }
}

export async function restoreDefaultManasikStages(actorName?: string): Promise<ManasikStage[]> {
  const headers = await buildVerifiedAdminHeaders();
  if (!headers.Authorization) {
    throw new Error('يلزم تسجيل الدخول بجلسة موثقة لاستعادة المراحل الافتراضية.');
  }
  const resp = await fetchWithTimeout(resolveApiUrl('/api/content/manasik/restore'), {
    method: 'POST',
    headers,
    timeoutMs: 12000,
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(json?.error || 'تعذر استعادة المراحل الافتراضية عبر الخادم.');
  }
  const restored = Array.isArray(json?.stages)
    ? json.stages.map((d: any) => normalizeManasikStage(d, d?.id))
    : INITIAL_MANASIK_STAGES;
  safeStorage.setItem(MANASIK_SEED_GUARD_KEY, '1');
  writeCachedManasikStages(restored);
  if (actorName) {
    recordAuditEvent({
      adminName: actorName,
      category: 'المشرفين والإعدادات',
      action: 'استعادة مراحل دليل المناسك الافتراضية',
      target: 'دليل المناسك',
    }).catch(() => {});
  }
  return restored;
}

// ============================================================================
// Cloud-Synced Per-Pilgrim Progress via Authenticated Express API
// ============================================================================

export function getPilgrimProgressDocId(nationalId?: string, pilgrimId?: string): string {
  const cleanNat = String(nationalId || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '');
  if (cleanNat) return cleanNat;
  return String(pilgrimId || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '');
}

function getPilgrimLocalCacheKey(docId: string): string {
  return `qaem_pilgrim_manasik_v1_${docId}`;
}

export function readCachedPilgrimProgress(docId: string): string[] {
  if (!docId) return [];
  const parsed = safeStorage.getJSON<unknown>(getPilgrimLocalCacheKey(docId), []);
  if (!Array.isArray(parsed)) return [];
  return Array.from(new Set(parsed.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)));
}

export function writeCachedPilgrimProgress(docId: string, ids: string[]): void {
  if (!docId) return;
  const unique = Array.from(new Set(ids.filter((id) => typeof id === 'string' && id.trim().length > 0)));
  safeStorage.setJSON(getPilgrimLocalCacheKey(docId), unique);
}

async function buildManasikProgressHeaders(params: {
  nationalId?: string;
  registrationReference?: string;
}): Promise<Record<string, string>> {
  const headers = await buildVerifiedAdminHeaders();
  if (params.nationalId && params.registrationReference) {
    headers['X-Pilgrim-National-Id'] = params.nationalId.trim();
    headers['X-Pilgrim-Reference'] = params.registrationReference.trim();
  }
  return headers;
}

export function subscribeToPilgrimManasikProgress(
  params: { nationalId: string; pilgrimId?: string; registrationReference?: string },
  onChange: (completedIds: string[], syncedFromCloud: boolean) => void
): () => void {
  const docId = getPilgrimProgressDocId(params.nationalId, params.pilgrimId);
  if (!docId) {
    onChange([], false);
    return () => {};
  }

  onChange(readCachedPilgrimProgress(docId), false);

  return createServerPollingSubscription(
    async () => {
      const headers = await buildManasikProgressHeaders(params);
      if (!headers.Authorization && !headers['X-Pilgrim-Reference']) {
        return { ids: readCachedPilgrimProgress(docId), synced: false };
      }
      const resp = await fetchWithTimeout(
        resolveApiUrl(`/api/content/manasik/progress/${encodeURIComponent(docId)}`),
        { method: 'GET', headers, timeoutMs: 8000 }
      );
      if (!resp.ok) {
        return { ids: readCachedPilgrimProgress(docId), synced: false };
      }
      const json = await resp.json().catch(() => ({}));
      const data = (json?.progress || {}) as Partial<PilgrimManasikProgress>;
      const list = Array.isArray(data.completedRitualIds)
        ? Array.from(
            new Set(
              data.completedRitualIds.filter((id) => typeof id === 'string' && id.trim().length > 0)
            )
          )
        : readCachedPilgrimProgress(docId);
      writeCachedPilgrimProgress(docId, list);
      return { ids: list, synced: true };
    },
    (res) => onChange(res.ids, res.synced),
    { intervalMs: SECONDARY_CATALOG_POLL_MS }
  );
}

export async function savePilgrimManasikProgress(params: {
  nationalId: string;
  pilgrimId?: string;
  registrationReference?: string;
  completedRitualIds: string[];
}): Promise<void> {
  const docId = getPilgrimProgressDocId(params.nationalId, params.pilgrimId);
  if (!docId) return;

  const uniqueIds = Array.from(
    new Set(
      (params.completedRitualIds || []).filter(
        (id) => typeof id === 'string' && id.trim().length > 0
      )
    )
  ).slice(0, 500);

  writeCachedPilgrimProgress(docId, uniqueIds);

  const payload = stripUndefinedDeep<PilgrimManasikProgress & { registrationReference?: string }>({
    id: docId,
    pilgrimId: String(params.pilgrimId || docId).slice(0, 128),
    nationalId: String(params.nationalId || docId).trim().slice(0, 30),
    registrationReference: params.registrationReference,
    completedRitualIds: uniqueIds,
    updatedAt: new Date().toISOString(),
  });

  try {
    const headers = await buildManasikProgressHeaders(params);
    if (!headers.Authorization && !headers['X-Pilgrim-Reference']) return;
    await fetchWithTimeout(resolveApiUrl('/api/content/manasik/progress'), {
      method: 'PUT',
      headers,
      timeoutMs: 8000,
      body: JSON.stringify(payload),
    });
  } catch {
    // Offline fallback saved cleanly in local cache
  }
}

export async function pruneDeletedRitualIdsFromAllPilgrims(
  validRitualIds: Set<string>
): Promise<number> {
  try {
    const headers = await buildVerifiedAdminHeaders();
    if (!headers.Authorization) return 0;
    const resp = await fetchWithTimeout(resolveApiUrl('/api/content/manasik/prune-progress'), {
      method: 'POST',
      headers,
      timeoutMs: 12000,
      body: JSON.stringify({ validRitualIds: Array.from(validRitualIds) }),
    });
    if (!resp.ok) return 0;
    const json = await resp.json().catch(() => ({}));
    return Number(json?.updatedCount || 0);
  } catch {
    return 0;
  }
}

export function loadCompletedRitualIds(): string[] {
  const parsed = safeStorage.getJSON<unknown>(MANASIK_PROGRESS_STORAGE_KEY, []);
  if (!Array.isArray(parsed)) return [];
  return Array.from(new Set(parsed.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)));
}

export function saveCompletedRitualIds(ids: string[]): void {
  const unique = Array.from(new Set(ids.filter((id) => typeof id === 'string' && id.trim().length > 0)));
  safeStorage.setJSON(MANASIK_PROGRESS_STORAGE_KEY, unique);
}

export function clearCompletedRitualIds(): void {
  safeStorage.removeItem(MANASIK_PROGRESS_STORAGE_KEY);
}
