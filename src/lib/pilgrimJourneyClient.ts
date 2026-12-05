import type { AdminUser, HajjPackage, Pilgrim } from '../types';
import type {
  JourneyRequirementsConfig,
  JourneySearchResultItem,
  JourneyTimelineCategory,
  PackageRequirementsProfile,
  PilgrimJourneyRecord,
  PilgrimJourneyViewPayload,
} from '../types/pilgrimJourney';
import { createDefaultRequirementsConfig } from '../utils/pilgrimJourneyEngine';
import { fetchWithTimeout } from '../utils/safeFetch';
import { getAdminAuthHeaders } from './adminApiClient';
import { resolveApiUrl, SERVER_API_REQUIRED_ERROR } from './apiClient';

async function buildJourneyHeaders(currentAdminUser: AdminUser | null): Promise<Record<string, string>> {
  const extra: Record<string, string> = {};
  if (currentAdminUser?.username) {
    extra['X-Admin-Username'] = encodeURIComponent(currentAdminUser.username);
  }
  if (currentAdminUser?.id) {
    extra['X-Admin-Id'] = encodeURIComponent(currentAdminUser.id);
  }
  return getAdminAuthHeaders(extra);
}

function isJsonResponse(resp: Response): boolean {
  const ct = resp.headers.get('content-type') || '';
  return ct.includes('application/json');
}

/**
 * Appends a cross-department chronological event into pilgrim_journey_records/{pilgrimId}
 * through the authenticated backend endpoint whenever another section updates a pilgrim.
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
    const headers = await getAdminAuthHeaders();
    if (!headers.Authorization) return;

    await fetchWithTimeout(
      resolveApiUrl(`/api/journey/file/${encodeURIComponent(pilgrimId)}/timeline-event`),
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          category: params.category,
          title: params.title,
          details: params.details,
        }),
        timeoutMs: 6000,
      }
    );
  } catch {
    // Non-blocking sync
  }
}

export async function fetchJourneyRecordsMapClient(
  currentAdminUser: AdminUser | null
): Promise<PilgrimJourneyRecord[]> {
  const headers = await buildJourneyHeaders(currentAdminUser);
  if (!headers.Authorization) return [];

  const resp = await fetchWithTimeout(resolveApiUrl('/api/journey/records'), {
    headers,
    timeoutMs: 8000,
  });
  if (!resp.ok) {
    const data = isJsonResponse(resp) ? await resp.json().catch(() => ({})) : {};
    throw new Error(data?.error || SERVER_API_REQUIRED_ERROR);
  }
  const json = await resp.json().catch(() => ({}));
  return Array.isArray(json?.records) ? (json.records as PilgrimJourneyRecord[]) : [];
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
    const resp = await fetchWithTimeout(resolveApiUrl(`/api/journey/search?${qs.toString()}`), {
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
    // Fail closed below
  }

  return { items: [], error: SERVER_API_REQUIRED_ERROR };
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
    const resp = await fetchWithTimeout(
      resolveApiUrl(`/api/journey/file/${encodeURIComponent(params.pilgrimId)}`),
      {
        headers,
        timeoutMs: 6500,
      }
    );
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
    // Fail closed below
  }

  return { data: null, error: SERVER_API_REQUIRED_ERROR };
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
    const resp = await fetchWithTimeout(
      resolveApiUrl(`/api/journey/file/${encodeURIComponent(params.pilgrimId)}/core`),
      {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ patch: params.patch }),
        timeoutMs: 6500,
      }
    );
    if (isJsonResponse(resp)) {
      const json = await resp.json();
      if (!resp.ok) {
        return { ok: false, error: json?.error || 'غير مصرح بهذا التعديل.' };
      }
      return { ok: true };
    }
  } catch {
    // Fail closed below
  }

  return { ok: false, error: SERVER_API_REQUIRED_ERROR };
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
    const resp = await fetchWithTimeout(
      resolveApiUrl(`/api/journey/file/${encodeURIComponent(params.pilgrimId)}/action`),
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ actionType: params.actionType, payload: params.payload }),
        timeoutMs: 6500,
      }
    );
    if (isJsonResponse(resp)) {
      const json = await resp.json();
      if (!resp.ok) {
        return { ok: false, error: json?.error || 'تعذر تنفيذ العملية.' };
      }
      return { ok: true };
    }
  } catch {
    // Fail closed below
  }

  return { ok: false, error: SERVER_API_REQUIRED_ERROR };
}

export async function fetchRequirementsConfigClient(
  currentAdminUser: AdminUser | null
): Promise<JourneyRequirementsConfig> {
  const defaults = createDefaultRequirementsConfig();
  const headers = await buildJourneyHeaders(currentAdminUser);

  try {
    const resp = await fetchWithTimeout(resolveApiUrl('/api/journey/requirements-config'), {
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
    // Return defaults on transient failure
  }

  return defaults;
}

export async function saveRequirementsProfileClient(
  profile: PackageRequirementsProfile,
  currentAdminUser: AdminUser | null
): Promise<{ ok: boolean; error?: string; config?: JourneyRequirementsConfig }> {
  const headers = await buildJourneyHeaders(currentAdminUser);

  try {
    const resp = await fetchWithTimeout(resolveApiUrl('/api/journey/requirements-config'), {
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
    // Fail closed below
  }

  return { ok: false, error: SERVER_API_REQUIRED_ERROR };
}
