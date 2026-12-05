import {
  CampaignSettings,
  HajjSeason,
  SeasonAuditEntry,
  SeasonStatus,
} from '../types';
import { createServerPollingSubscription, SECONDARY_CATALOG_POLL_MS } from './adminApiClient';
import { resolveApiUrl } from './apiClient';
import { buildVerifiedAdminHeaders } from './governanceDb';
import { fetchWithTimeout } from '../utils/safeFetch';

export function extractHijriYear(seasonIdOrYear?: string): string {
  if (!seasonIdOrYear) return '1448';
  const digits = seasonIdOrYear.replace(/[^\d]/g, '');
  if (digits.length >= 4) return digits.slice(0, 4);
  return '1448';
}

export function normalizeSeasonId(seasonIdOrYear?: string): string {
  if (!seasonIdOrYear || !seasonIdOrYear.trim()) return 'season-1448';
  const trimmed = seasonIdOrYear.trim();
  if (trimmed.startsWith('season-')) return trimmed;
  const digits = trimmed.replace(/[^\d]/g, '');
  if (digits.length >= 4) return `season-${digits.slice(0, 4)}`;
  return `season-${trimmed.replace(/[^a-zA-Z0-9_-]/g, '') || '1448'}`;
}

export function getSeasonStatusArabic(status: SeasonStatus): string {
  if (status === 'active') return 'نشط';
  if (status === 'completed') return 'مكتمل';
  return 'مؤرشف';
}

function buildAuditEntry(
  action: string,
  details?: string,
  actorName = 'إدارة النظام'
): SeasonAuditEntry {
  return {
    id: `sa-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    timestamp: new Date().toISOString(),
    action,
    details: details || '',
    actorName,
  };
}

function appendAuditHistory(
  existing: SeasonAuditEntry[] | undefined,
  entry: SeasonAuditEntry
): SeasonAuditEntry[] {
  const list = Array.isArray(existing) ? existing : [];
  return [entry, ...list].slice(0, 60);
}

/**
 * Server auto-seeds initial seasons (`season-1448` & `season-1447`) via GET /api/content/seasons.
 */
export async function ensureInitialSeasonsOnce(_params?: {
  activeYear?: string;
  packageIds?: string[];
  announcementIds?: string[];
}): Promise<void> {
  try {
    await getSeasons();
  } catch {
    // non-blocking
  }
}

export async function getSeasons(): Promise<HajjSeason[]> {
  if (typeof fetch !== 'function') return [];
  try {
    const resp = await fetchWithTimeout(resolveApiUrl('/api/content/seasons'), {
      method: 'GET',
      timeoutMs: 8000,
    });
    if (!resp.ok) return [];
    const json = await resp.json().catch(() => ({}));
    return Array.isArray(json?.seasons) ? (json.seasons as HajjSeason[]) : [];
  } catch {
    return [];
  }
}

export function subscribeToSeasons(callback: (seasons: HajjSeason[]) => void): () => void {
  return createServerPollingSubscription(getSeasons, callback, {
    intervalMs: SECONDARY_CATALOG_POLL_MS,
  });
}

export async function saveSeason(
  season: HajjSeason,
  auditAction = 'تحديث بيانات الموسم',
  auditDetails?: string,
  actorName = 'إدارة النظام'
): Promise<boolean> {
  const nowIso = new Date().toISOString();
  const payload: HajjSeason = {
    ...season,
    id: normalizeSeasonId(season.id || season.hijriYear),
    hijriYear: extractHijriYear(season.hijriYear || season.id),
    name: (season.name || `حج ${extractHijriYear(season.hijriYear)}هـ`).trim(),
    linkedPackageIds: Array.from(new Set(season.linkedPackageIds || [])),
    linkedAnnouncementIds: Array.from(new Set(season.linkedAnnouncementIds || [])),
    linkedPilgrimIds: Array.from(new Set(season.linkedPilgrimIds || [])),
    linkedMediaAssetIds: Array.from(new Set(season.linkedMediaAssetIds || [])),
    history: appendAuditHistory(
      season.history,
      buildAuditEntry(auditAction, auditDetails, actorName)
    ),
    createdAt: season.createdAt || nowIso,
    updatedAt: nowIso,
  };

  try {
    const headers = await buildVerifiedAdminHeaders();
    if (!headers.Authorization) return false;
    const resp = await fetchWithTimeout(resolveApiUrl('/api/content/seasons'), {
      method: 'POST',
      headers,
      timeoutMs: 8000,
      body: JSON.stringify(payload),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

export async function updateSeasonStatus(
  season: HajjSeason,
  nextStatus: SeasonStatus,
  actorName = 'إدارة النظام'
): Promise<boolean> {
  const label = getSeasonStatusArabic(nextStatus);
  return saveSeason(
    {
      ...season,
      status: nextStatus,
      protectArchivedMedia: nextStatus === 'archived' ? true : season.protectArchivedMedia,
    },
    `تغيير حالة الموسم إلى (${label})`,
    `الموسم: ${season.name} (${season.hijriYear})`,
    actorName
  );
}

export async function activateSeasonAcrossSystem(params: {
  targetSeason: HajjSeason;
  allSeasons: HajjSeason[];
  campaignSettings: CampaignSettings;
  onUpdateCampaignSettings: (settings: CampaignSettings) => Promise<boolean> | boolean | void;
  actorName?: string;
}): Promise<boolean> {
  const {
    targetSeason,
    allSeasons,
    campaignSettings,
    onUpdateCampaignSettings,
    actorName = 'المدير العام',
  } = params;

  for (const s of allSeasons) {
    if (s.id !== targetSeason.id && s.status === 'active') {
      await saveSeason(
        { ...s, status: 'completed' },
        'تحويل حالة الموسم إلى مكتمل',
        `تم تفعيل موسم ${targetSeason.name} بدلاً منه`,
        actorName
      );
    }
  }

  const ok = await saveSeason(
    { ...targetSeason, status: 'active' },
    'تفعيل الموسم كـ (موسم نشط)',
    `تم اعتماد ${targetSeason.name} كموسم نشط في النظام`,
    actorName
  );

  if (ok) {
    await onUpdateCampaignSettings({
      ...campaignSettings,
      pilgrimStatsConfig: {
        ...(campaignSettings.pilgrimStatsConfig || {
          baseHistoricalCount: 0,
          historicalRecords: [],
          autoIncludeCurrentPassengers: true,
        }),
        activeSeasonYear: targetSeason.hijriYear,
      },
    });
  }

  return ok;
}

export async function linkEntityToSeason(params: {
  seasonIdOrYear?: string;
  entityType: 'package' | 'announcement' | 'pilgrim' | 'mediaAsset';
  entityId: string;
  note?: string;
  actorName?: string;
}): Promise<void> {
  if (!params.entityId) return;
  try {
    const headers = await buildVerifiedAdminHeaders();
    if (!headers.Authorization) return;
    await fetchWithTimeout(resolveApiUrl('/api/content/seasons/link'), {
      method: 'POST',
      headers,
      timeoutMs: 6000,
      body: JSON.stringify(params),
    });
  } catch {
    // Non-blocking
  }
}

export async function unlinkEntityFromSeason(params: {
  seasonIdOrYear?: string;
  entityType: 'package' | 'announcement' | 'pilgrim' | 'mediaAsset';
  entityId: string;
  note?: string;
  actorName?: string;
}): Promise<void> {
  if (!params.entityId) return;
  try {
    const headers = await buildVerifiedAdminHeaders();
    if (!headers.Authorization) return;
    await fetchWithTimeout(resolveApiUrl('/api/content/seasons/unlink'), {
      method: 'POST',
      headers,
      timeoutMs: 6000,
      body: JSON.stringify(params),
    });
  } catch {
    // Non-blocking
  }
}

export async function getProtectedSeasonMediaMap(): Promise<{
  protectedSeasonIds: Set<string>;
  protectedMediaAssetIds: Set<string>;
  seasonRetentionDaysById: Map<string, number>;
}> {
  const protectedSeasonIds = new Set<string>();
  const protectedMediaAssetIds = new Set<string>();
  const seasonRetentionDaysById = new Map<string, number>();

  try {
    const seasons = await getSeasons();
    for (const s of seasons) {
      const sId = normalizeSeasonId(s.id || s.hijriYear);
      const isProtected =
        s.status === 'active' ||
        s.status === 'archived' ||
        s.protectArchivedMedia !== false;

      if (isProtected) {
        protectedSeasonIds.add(sId);
        if (s.hijriYear) protectedSeasonIds.add(s.hijriYear);
        (s.linkedMediaAssetIds || []).forEach((mid) => protectedMediaAssetIds.add(mid));
      }
      seasonRetentionDaysById.set(
        sId,
        Number(s.retentionDays || (s.status === 'archived' ? 730 : 365))
      );
    }
  } catch {
    // non-fatal
  }

  return {
    protectedSeasonIds,
    protectedMediaAssetIds,
    seasonRetentionDaysById,
  };
}
