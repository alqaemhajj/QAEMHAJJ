import { CloudinaryConfig, MediaUploadPolicy } from '../types';
import { fetchWithTimeout } from '../utils/safeFetch';
import { getAdminAuthHeaders } from './adminApiClient';
import { resolveApiUrl } from './apiClient';
import {
  extractHijriYear,
  linkEntityToSeason,
  normalizeSeasonId,
} from './seasons';

export interface MediaSeasonLinkEvent {
  seasonId: string;
  seasonName?: string;
  recordId?: string;
  action: 'linked' | 'reused' | 'copied' | 'replaced' | 'unlinked';
  timestamp: string;
  note?: string;
}

export interface MediaRetentionPolicy {
  preserveInArchive: boolean;
  status: 'active' | 'archived_protected' | 'pending_cleanup';
  lastReferencedAt: string;
  unlinkedAt?: string;
  retentionMinDays?: number;
}

export interface MediaAssetMetadata {
  id: string;
  fileHash: string;
  kind: 'image' | 'video';
  url: string;
  thumbnailUrl: string;
  storagePath: string;
  thumbnailStoragePath?: string;
  provider: 'firebase_storage' | 'cloudinary' | 'server_cdn' | 'external';
  fileName: string;
  mimeType: string;
  format: 'webp' | 'jpeg' | 'avif' | 'mp4' | 'webm';
  originalSizeBytes: number;
  compressedSizeBytes: number;
  savingsPercent: number;
  width?: number;
  height?: number;
  durationSec?: number;
  uploadedAt: string;
  uploadPolicy: MediaUploadPolicy;
  version: number;
  parentAssetId?: string;
  linkedSeasonIds: string[];
  linkedRecordIds: string[];
  seasonLinksHistory?: MediaSeasonLinkEvent[];
  retentionPolicy?: MediaRetentionPolicy;
}

export interface DuplicateInspectionResult {
  isDuplicate: boolean;
  fileHash: string;
  existingMatches: MediaAssetMetadata[];
  primaryMatch: MediaAssetMetadata | null;
}

export interface MediaUploadOptions {
  kind: 'image' | 'video';
  linkedRecordId?: string;
  seasonId?: string;
  seasonName?: string;
  scope?: 'public' | 'private' | 'crm_attachments';
  pilgrimCredentials?: { nationalId: string; registrationReference: string };
  registrationNationalId?: string;
  duplicateResolution?:
    | 'reuse_existing'
    | 'upload_new_seasonal_copy'
    | 'upload_modified_version';
  existingAssetIdToReuse?: string;
  replacingAssetUrlOrId?: string;
  maxDimension?: number;
  quality?: number;
  generateThumbnail?: boolean;
  cloudinaryConfig?: CloudinaryConfig;
  onProgress?: (percent: number, stageText?: string) => void;
}

const inMemoryAssetCache = new Map<string, MediaAssetMetadata>();

async function buildMediaRequestHeaders(params?: {
  pilgrimCredentials?: { nationalId: string; registrationReference: string };
}): Promise<Record<string, string>> {
  const extra: Record<string, string> = {};
  if (params?.pilgrimCredentials?.nationalId && params?.pilgrimCredentials?.registrationReference) {
    extra['X-Pilgrim-National-Id'] = params.pilgrimCredentials.nationalId.trim();
    extra['X-Pilgrim-Reference'] = params.pilgrimCredentials.registrationReference.trim();
  }
  return getAdminAuthHeaders(extra);
}

/**
 * Resolves a short-lived signed download URL for private documents / CRM attachments.
 */
export async function getSignedPrivateMediaUrl(
  storagePathOrRef: string,
  pilgrimCredentials?: { nationalId: string; registrationReference: string }
): Promise<string> {
  const clean = String(storagePathOrRef || '').trim();
  if (!clean) return '';
  if (!clean.startsWith('/api/media/private-ref/') && !clean.startsWith('private/') && !clean.startsWith('crm_attachments/')) {
    return clean;
  }
  const headers = await buildMediaRequestHeaders({ pilgrimCredentials });
  const resp = await fetchWithTimeout(resolveApiUrl('/api/media/private-access-url'), {
    method: 'POST',
    timeoutMs: 6000,
    headers,
    body: JSON.stringify({ storagePath: clean }),
  });
  if (!resp.ok) {
    throw new Error('تعذر إصدار تصريح الوصول المؤقت للمستند الخاص.');
  }
  const data = await resp.json().catch(() => ({}));
  return data?.downloadUrl ? resolveApiUrl(String(data.downloadUrl)) : '';
}

/**
 * Computes SHA-256 hex digest of a Blob/File/ArrayBuffer for content-based deduplication.
 */
export async function computeFileSha256(input: Blob | ArrayBuffer): Promise<string> {
  const buffer = input instanceof Blob ? await input.arrayBuffer() : input;
  if (typeof window !== 'undefined' && window.crypto?.subtle) {
    const hashBuffer = await window.crypto.subtle.digest('SHA-256', buffer);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 40);
  }
  const bytes = new Uint8Array(buffer);
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  const step = Math.max(1, Math.floor(bytes.length / 4096));
  for (let i = 0; i < bytes.length; i += step) {
    h1 ^= bytes[i];
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= bytes[bytes.length - 1 - i];
    h2 = Math.imul(h2, 0x811c9dc5);
  }
  return `fnv_${(h1 >>> 0).toString(16)}_${(h2 >>> 0).toString(16)}_${bytes.length}`;
}

export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = String(reader.result || '');
      const base64 = result.includes(';base64,') ? result.split(';base64,')[1] || '' : result;
      resolve(base64);
    };
    reader.onerror = (err) => reject(err);
    reader.readAsDataURL(blob);
  });
}

export function dataUrlToFile(dataUrl: string, defaultName = 'asset.webp'): File {
  const parts = dataUrl.split(';base64,');
  const mime = parts[0]?.replace('data:', '') || 'image/webp';
  const bstr = atob(parts[1] || '');
  let n = bstr.length;
  const u8arr = new Uint8Array(n);
  while (n--) {
    u8arr[n] = bstr.charCodeAt(n);
  }
  const ext = mime.includes('png')
    ? 'png'
    : mime.includes('webp')
    ? 'webp'
    : mime.includes('mp4')
    ? 'mp4'
    : 'jpg';
  const finalName = defaultName.includes('.') ? defaultName : `${defaultName}.${ext}`;
  return new File([u8arr], finalName, { type: mime });
}

/**
 * Inspects a file BEFORE upload using its SHA-256 content fingerprint through the backend catalog.
 */
export async function inspectMediaFileBeforeUpload(
  fileOrBlob: File | Blob,
  kind: 'image' | 'video'
): Promise<DuplicateInspectionResult> {
  const fileHash = await computeFileSha256(fileOrBlob);
  const matchesMap = new Map<string, MediaAssetMetadata>();

  for (const cached of inMemoryAssetCache.values()) {
    if (
      cached.fileHash === fileHash &&
      cached.kind === kind &&
      cached.url &&
      !cached.url.startsWith('blob:') &&
      !cached.url.startsWith('data:')
    ) {
      matchesMap.set(cached.id, cached);
    }
  }

  try {
    const headers = await getAdminAuthHeaders();
    const resp = await fetchWithTimeout(resolveApiUrl('/api/media/inspect'), {
      method: 'POST',
      timeoutMs: 5000,
      headers,
      body: JSON.stringify({ fileHash, kind }),
    });
    if (resp.ok) {
      const data = await resp.json().catch(() => ({}));
      const rows = Array.isArray(data.existingMatches) ? (data.existingMatches as MediaAssetMetadata[]) : [];
      for (const d of rows) {
        if (d?.url && !d.url.startsWith('blob:') && !d.url.startsWith('data:')) {
          matchesMap.set(d.id, d);
        }
      }
    }
  } catch {
    // Graceful when offline
  }

  const existingMatches = Array.from(matchesMap.values()).sort(
    (a, b) => Number(a.version || 1) - Number(b.version || 1)
  );
  return {
    isDuplicate: existingMatches.length > 0,
    fileHash,
    existingMatches,
    primaryMatch: existingMatches[0] || null,
  };
}

/**
 * Compresses and converts an image to WebP (with JPEG fallback) and generates an optional thumbnail.
 */
export async function optimizeImageToWebP(
  file: File | Blob,
  maxDim = 1280,
  quality = 0.8
): Promise<{
  blob: Blob;
  mimeType: string;
  format: 'webp' | 'jpeg';
  width: number;
  height: number;
}> {
  return new Promise((resolve) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new window.Image();
    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      let width = img.naturalWidth || img.width || 800;
      let height = img.naturalHeight || img.height || 600;

      if (width > height) {
        if (width > maxDim) {
          height = Math.max(1, Math.round((height * maxDim) / width));
          width = maxDim;
        }
      } else {
        if (height > maxDim) {
          width = Math.max(1, Math.round((width * maxDim) / height));
          height = maxDim;
        }
      }

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        resolve({
          blob: file,
          mimeType: file.type || 'image/jpeg',
          format: 'jpeg',
          width,
          height,
        });
        return;
      }

      ctx.drawImage(img, 0, 0, width, height);

      canvas.toBlob(
        (webpBlob) => {
          if (webpBlob && webpBlob.size > 0 && webpBlob.type === 'image/webp') {
            resolve({
              blob: webpBlob,
              mimeType: 'image/webp',
              format: 'webp',
              width,
              height,
            });
          } else {
            canvas.toBlob(
              (jpegBlob) => {
                resolve({
                  blob: jpegBlob || file,
                  mimeType: 'image/jpeg',
                  format: 'jpeg',
                  width,
                  height,
                });
              },
              'image/jpeg',
              quality
            );
          }
        },
        'image/webp',
        quality
      );
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      resolve({
        blob: file,
        mimeType: file.type || 'image/jpeg',
        format: 'jpeg',
        width: 800,
        height: 600,
      });
    };
    img.src = objectUrl;
  });
}

/**
 * Validates a video file and extracts a compressed WebP thumbnail frame at t=0.5s.
 */
export async function inspectAndExtractVideoThumbnail(
  file: File | Blob,
  maxThumbDim = 480
): Promise<{
  thumbnailBlob: Blob | null;
  durationSec: number;
  width: number;
  height: number;
}> {
  return new Promise((resolve) => {
    const objectUrl = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;

    let resolved = false;
    const finish = (res: {
      thumbnailBlob: Blob | null;
      durationSec: number;
      width: number;
      height: number;
    }) => {
      if (resolved) return;
      resolved = true;
      URL.revokeObjectURL(objectUrl);
      resolve(res);
    };

    const timeout = setTimeout(() => {
      finish({ thumbnailBlob: null, durationSec: 0, width: 640, height: 360 });
    }, 6000);

    video.onloadedmetadata = () => {
      const targetTime = Math.min(0.5, Math.max(0, (video.duration || 1) * 0.1));
      video.currentTime = targetTime;
    };

    video.onseeked = () => {
      clearTimeout(timeout);
      const vw = video.videoWidth || 640;
      const vh = video.videoHeight || 360;
      const durationSec = Math.round(video.duration || 0);

      let tw = vw;
      let th = vh;
      if (tw > maxThumbDim) {
        th = Math.max(1, Math.round((th * maxThumbDim) / tw));
        tw = maxThumbDim;
      }

      const canvas = document.createElement('canvas');
      canvas.width = tw;
      canvas.height = th;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        finish({ thumbnailBlob: null, durationSec, width: vw, height: vh });
        return;
      }
      ctx.drawImage(video, 0, 0, tw, th);
      canvas.toBlob(
        (blob) => {
          finish({ thumbnailBlob: blob, durationSec, width: vw, height: vh });
        },
        'image/webp',
        0.78
      );
    };

    video.onerror = () => {
      clearTimeout(timeout);
      finish({ thumbnailBlob: null, durationSec: 0, width: 640, height: 360 });
    };

    video.src = objectUrl;
  });
}

async function uploadBinaryBlobToServer(params: {
  blob: Blob;
  storageKey: string;
  mimeType: string;
  ext: string;
  fileName?: string;
  scope?: 'public' | 'private' | 'crm_attachments';
  linkedRecordId?: string;
  pilgrimCredentials?: { nationalId: string; registrationReference: string };
  registrationNationalId?: string;
  isThumbnail?: boolean;
  cloudinaryConfig?: CloudinaryConfig;
}): Promise<{
  url: string;
  storagePath: string;
  provider: 'cloudinary' | 'server_cdn';
}> {
  const {
    blob,
    storageKey,
    mimeType,
    ext,
    fileName,
    scope,
    linkedRecordId,
    pilgrimCredentials,
    registrationNationalId,
    isThumbnail,
    cloudinaryConfig,
  } = params;
  const suffix = isThumbnail ? '_thumb' : '';
  const storageFileName = `${storageKey}${suffix}.${ext}`;

  const effectiveScope: 'public' | 'private' | 'crm_attachments' =
    scope ||
    (linkedRecordId?.startsWith('crm_')
      ? 'crm_attachments'
      : linkedRecordId?.startsWith('pilgrims/') || registrationNationalId
      ? 'private'
      : 'public');

  // Optional Cloudinary CDN ONLY for public campaign media
  if (effectiveScope === 'public') {
    const envCloudName = (import.meta as any).env?.VITE_CLOUDINARY_CLOUD_NAME || '';
    const envUploadPreset = (import.meta as any).env?.VITE_CLOUDINARY_UPLOAD_PRESET || '';
    const cloudName = (cloudinaryConfig?.cloudName || envCloudName || '').trim();
    const uploadPreset = (cloudinaryConfig?.uploadPreset || envUploadPreset || '').trim();

    if (cloudName && uploadPreset) {
      try {
        const resourceType = mimeType.startsWith('video/') ? 'video' : 'image';
        const endpoint = `https://api.cloudinary.com/v1_1/${cloudName}/${resourceType}/upload`;
        const formData = new FormData();
        formData.append('file', blob, storageFileName);
        formData.append('upload_preset', uploadPreset);

        const resp = await fetch(endpoint, { method: 'POST', body: formData });
        if (resp.ok) {
          const data = await resp.json();
          if (data?.secure_url) {
            const optimizedUrl = String(data.secure_url).includes('/upload/')
              ? String(data.secure_url).replace('/upload/', '/upload/f_auto,q_auto/')
              : String(data.secure_url);
            return {
              url: optimizedUrl,
              storagePath: String(data.public_id || `cloudinary/${storageFileName}`),
              provider: 'cloudinary',
            };
          }
        }
      } catch {
        // Fall through to authenticated Express server upload
      }
    }
  }

  const base64Data = await blobToBase64(blob);
  const headers = await buildMediaRequestHeaders({ pilgrimCredentials });
  const bodyPayload: Record<string, any> = {
    fileHash: storageKey,
    mimeType,
    fileName: fileName || storageFileName,
    base64Data,
    scope: effectiveScope,
    linkedRecordId,
    isThumbnail: Boolean(isThumbnail),
  };
  if (registrationNationalId) {
    bodyPayload.purpose = 'registration_id';
    bodyPayload.registrationNationalId = registrationNationalId;
  }

  const resp = await fetchWithTimeout(resolveApiUrl('/api/media/upload'), {
    method: 'POST',
    timeoutMs: 30000,
    headers,
    body: JSON.stringify(bodyPayload),
  });

  const result = await resp.json().catch(() => ({}));
  if (!resp.ok || !result?.url) {
    throw new Error(result?.error || 'تعذر رفع الملف عبر الخادم الآمن. يرجى التحقق من الجلسة وصيغة الملف.');
  }

  return {
    url: String(result.url),
    storagePath: String(result.storagePath || `uploads/media/${storageFileName}`),
    provider: 'server_cdn',
  };
}

/**
 * Reuses an existing MediaAsset across seasons/records WITHOUT creating a duplicate physical file.
 */
export async function reuseExistingMediaAsset(
  assetId: string,
  params: {
    linkedRecordId?: string;
    seasonId?: string;
    seasonName?: string;
    note?: string;
  }
): Promise<MediaAssetMetadata | null> {
  const { linkedRecordId, seasonId, seasonName, note } = params;
  const cleanSeasonId = seasonId ? normalizeSeasonId(seasonId) : undefined;

  try {
    const headers = await getAdminAuthHeaders();
    const resp = await fetchWithTimeout(
      resolveApiUrl(`/api/media/assets/${encodeURIComponent(assetId)}/reuse`),
      {
        method: 'POST',
        timeoutMs: 6000,
        headers,
        body: JSON.stringify({ linkedRecordId, seasonId: cleanSeasonId, seasonName, note }),
      }
    );
    if (!resp.ok) return null;
    const data = await resp.json().catch(() => ({}));
    const updated = data?.asset as MediaAssetMetadata | undefined;
    if (!updated) return null;

    if (cleanSeasonId) {
      linkEntityToSeason({
        seasonIdOrYear: cleanSeasonId,
        entityType: 'mediaAsset',
        entityId: assetId,
        note: `إعادة استخدام الملف (${updated.fileName})`,
      }).catch(() => {});
    }

    inMemoryAssetCache.set(assetId, updated);
    return updated;
  } catch {
    return null;
  }
}

/**
 * Main Season-Aware Media Upload & Policy Engine (Server-Validated Binary + Magic Bytes).
 */
export async function uploadOptimizedMedia(
  fileOrBlob: File | Blob,
  options: MediaUploadOptions
): Promise<MediaAssetMetadata> {
  const {
    kind,
    linkedRecordId,
    seasonId,
    seasonName,
    scope,
    pilgrimCredentials,
    registrationNationalId,
    duplicateResolution = 'reuse_existing',
    existingAssetIdToReuse,
    replacingAssetUrlOrId,
    maxDimension = 1280,
    quality = 0.8,
    generateThumbnail = true,
    cloudinaryConfig,
    onProgress,
  } = options;

  const originalSizeBytes = fileOrBlob.size || 0;
  const rawFileName = (fileOrBlob as File).name || `${kind}_${Date.now()}`;
  const cleanSeasonId = seasonId ? normalizeSeasonId(seasonId) : undefined;
  const effectiveSeasonLabel = seasonName || (cleanSeasonId ? `حج ${extractHijriYear(cleanSeasonId)}هـ` : undefined);
  const nowIso = new Date().toISOString();

  if (kind === 'video') {
    const maxVideoBytes = 35 * 1024 * 1024;
    if (originalSizeBytes > maxVideoBytes) {
      throw new Error('حجم الفيديو يتجاوز الحد الأقصى المسموح به (35 ميجابايت). يرجى اختيار فيديو أقصر أو أقل حجماً.');
    }
  } else {
    const maxImageBytes = 15 * 1024 * 1024;
    if (originalSizeBytes > maxImageBytes) {
      throw new Error('حجم الصورة يتجاوز الحد الأقصى المسموح به (15 ميجابايت).');
    }
  }

  onProgress?.(10, 'جاري فحص البصمة الرقمية للمحتوى (SHA-256)...');
  const inspection = await inspectMediaFileBeforeUpload(fileOrBlob, kind);
  const rawHash = inspection.fileHash;

  if (replacingAssetUrlOrId && linkedRecordId) {
    unlinkAndCleanupMediaIfUnused(replacingAssetUrlOrId, linkedRecordId, cleanSeasonId).catch(() => {});
  }

  if (duplicateResolution === 'reuse_existing' && (existingAssetIdToReuse || inspection.primaryMatch)) {
    const targetAssetId = existingAssetIdToReuse || inspection.primaryMatch!.id;
    const reused = await reuseExistingMediaAsset(targetAssetId, {
      linkedRecordId,
      seasonId: cleanSeasonId,
      seasonName: effectiveSeasonLabel,
      note: 'إعادة استخدام تلقائي/اختياري للملف المطابق دون إنشاء نسخة مادية جديدة',
    });
    if (reused) {
      onProgress?.(100, 'تم ربط الملف الموجود مسبقاً بنجاح دون استهلاك مساحة إضافية');
      return reused;
    }
  }

  const hasExistingMatches = inspection.existingMatches.length > 0;
  let uploadPolicy: MediaUploadPolicy = 'new_file';
  let parentAssetId: string | undefined = undefined;
  let version = 1;
  let assetId = rawHash;
  let storageKey = rawHash;

  if (duplicateResolution === 'upload_new_seasonal_copy') {
    uploadPolicy = 'new_seasonal_copy';
    const maxVer = inspection.existingMatches.reduce((m, a) => Math.max(m, Number(a.version || 1)), 0);
    version = maxVer + 1;
    parentAssetId = inspection.primaryMatch?.id;
    const suffix = `${cleanSeasonId || 'global'}_${Date.now().toString(36).slice(-4)}`;
    assetId = `${rawHash}_c_${suffix}`;
    storageKey = assetId;
  } else if (duplicateResolution === 'upload_modified_version' || replacingAssetUrlOrId) {
    uploadPolicy = 'modified_version';
    const maxVer = inspection.existingMatches.reduce((m, a) => Math.max(m, Number(a.version || 1)), 0);
    version = maxVer + 1;
    parentAssetId = inspection.primaryMatch?.id;
    if (hasExistingMatches) {
      const suffix = `v${version}_${Date.now().toString(36).slice(-4)}`;
      assetId = `${rawHash}_${suffix}`;
      storageKey = assetId;
    }
  }

  const initialHistoryEvent: MediaSeasonLinkEvent = {
    seasonId: cleanSeasonId || 'global',
    seasonName: effectiveSeasonLabel,
    recordId: linkedRecordId,
    action:
      uploadPolicy === 'new_seasonal_copy'
        ? 'copied'
        : uploadPolicy === 'modified_version'
        ? 'replaced'
        : 'linked',
    timestamp: nowIso,
    note:
      uploadPolicy === 'new_seasonal_copy'
        ? 'نسخة مستقلة جديدة للموسم الحالي'
        : uploadPolicy === 'modified_version'
        ? 'نسخة معدّلة/محدثة مستقلة مع الحفاظ على النسخة السابقة'
        : 'رفع وتوثيق ملف جديد في المكتبة المركزية',
  };

  const registerAssetCatalog = async (metadata: MediaAssetMetadata) => {
    try {
      const headers = await buildMediaRequestHeaders({ pilgrimCredentials });
      const payload = registrationNationalId
        ? { ...metadata, purpose: 'registration_id', registrationNationalId }
        : metadata;
      await fetchWithTimeout(resolveApiUrl('/api/media/assets'), {
        method: 'POST',
        timeoutMs: 6000,
        headers,
        body: JSON.stringify(payload),
      });
    } catch {
      // Non-blocking catalog index sync
    }
  };

  if (kind === 'image') {
    onProgress?.(25, 'جاري ضغط الصورة وتحويلها إلى صيغة WebP عالية الكفاءة...');
    const optimized = await optimizeImageToWebP(fileOrBlob, maxDimension, quality);
    const ext = optimized.format === 'webp' ? 'webp' : 'jpg';

    onProgress?.(55, 'جاري رفع الصورة المضغوطة إلى الخادم الآمن...');
    const mainUpload = await uploadBinaryBlobToServer({
      blob: optimized.blob,
      storageKey,
      mimeType: optimized.mimeType,
      ext,
      fileName: rawFileName.replace(/\.[^.]+$/, `.${ext}`),
      scope,
      linkedRecordId,
      pilgrimCredentials,
      registrationNationalId,
      isThumbnail: false,
      cloudinaryConfig,
    });

    let thumbnailUrl = mainUpload.url;
    let thumbnailStoragePath = mainUpload.storagePath;

    if (generateThumbnail && (optimized.width > 420 || optimized.height > 420)) {
      onProgress?.(80, 'جاري توليد الصورة المصغرة (Thumbnail)...');
      const thumbOptimized = await optimizeImageToWebP(fileOrBlob, 380, 0.72);
      const thumbUpload = await uploadBinaryBlobToServer({
        blob: thumbOptimized.blob,
        storageKey,
        mimeType: thumbOptimized.mimeType,
        ext: thumbOptimized.format === 'webp' ? 'webp' : 'jpg',
        fileName: `${storageKey}_thumb.${thumbOptimized.format === 'webp' ? 'webp' : 'jpg'}`,
        scope,
        linkedRecordId,
        pilgrimCredentials,
        registrationNationalId,
        isThumbnail: true,
        cloudinaryConfig,
      });
      thumbnailUrl = thumbUpload.url;
      thumbnailStoragePath = thumbUpload.storagePath;
    }

    const compressedSizeBytes = optimized.blob.size;
    const savingsPercent =
      originalSizeBytes > 0
        ? Math.max(0, Math.round(((originalSizeBytes - compressedSizeBytes) / originalSizeBytes) * 100))
        : 0;

    const metadata: MediaAssetMetadata = {
      id: assetId,
      fileHash: rawHash,
      kind: 'image',
      url: mainUpload.url,
      thumbnailUrl,
      storagePath: mainUpload.storagePath,
      thumbnailStoragePath,
      provider: mainUpload.provider,
      fileName: rawFileName.replace(/\.[^.]+$/, `.${ext}`),
      mimeType: optimized.mimeType,
      format: optimized.format,
      originalSizeBytes,
      compressedSizeBytes,
      savingsPercent,
      width: optimized.width,
      height: optimized.height,
      uploadedAt: nowIso,
      uploadPolicy,
      version,
      ...(parentAssetId ? { parentAssetId } : {}),
      linkedSeasonIds: cleanSeasonId ? [cleanSeasonId] : [],
      linkedRecordIds: linkedRecordId ? [linkedRecordId] : [],
      seasonLinksHistory: [initialHistoryEvent],
      retentionPolicy: {
        preserveInArchive: true,
        status: 'active',
        lastReferencedAt: nowIso,
        retentionMinDays: 365,
      },
    };

    await registerAssetCatalog(metadata);
    if (cleanSeasonId) {
      linkEntityToSeason({
        seasonIdOrYear: cleanSeasonId,
        entityType: 'mediaAsset',
        entityId: assetId,
        note: `رفع صورة (${metadata.fileName})`,
      }).catch(() => {});
    }

    inMemoryAssetCache.set(assetId, metadata);
    onProgress?.(100, 'اكتمل ضغط ورفع الصورة بنجاح');
    return metadata;
  } else {
    onProgress?.(25, 'جاري فحص الفيديو واستخراج صورة مصغرة (Thumbnail)...');
    const videoInfo = await inspectAndExtractVideoThumbnail(fileOrBlob);
    const mimeType = fileOrBlob.type || 'video/mp4';
    const ext = mimeType.includes('webm') ? 'webm' : 'mp4';

    onProgress?.(55, 'جاري رفع الفيديو إلى الخادم الآمن...');
    const mainUpload = await uploadBinaryBlobToServer({
      blob: fileOrBlob,
      storageKey,
      mimeType,
      ext,
      fileName: rawFileName,
      scope,
      linkedRecordId,
      pilgrimCredentials,
      registrationNationalId,
      isThumbnail: false,
      cloudinaryConfig,
    });

    let thumbnailUrl = '';
    let thumbnailStoragePath = '';

    if (videoInfo.thumbnailBlob) {
      onProgress?.(85, 'جاري حفظ الصورة المصغرة للفيديو...');
      const thumbUpload = await uploadBinaryBlobToServer({
        blob: videoInfo.thumbnailBlob,
        storageKey,
        mimeType: 'image/webp',
        ext: 'webp',
        fileName: `${storageKey}_thumb.webp`,
        scope,
        linkedRecordId,
        pilgrimCredentials,
        registrationNationalId,
        isThumbnail: true,
        cloudinaryConfig,
      });
      thumbnailUrl = thumbUpload.url;
      thumbnailStoragePath = thumbUpload.storagePath;
    }

    const metadata: MediaAssetMetadata = {
      id: assetId,
      fileHash: rawHash,
      kind: 'video',
      url: mainUpload.url,
      thumbnailUrl,
      storagePath: mainUpload.storagePath,
      thumbnailStoragePath,
      provider: mainUpload.provider,
      fileName: rawFileName,
      mimeType,
      format: ext === 'webm' ? 'webm' : 'mp4',
      originalSizeBytes,
      compressedSizeBytes: originalSizeBytes,
      savingsPercent: 0,
      width: videoInfo.width,
      height: videoInfo.height,
      durationSec: videoInfo.durationSec,
      uploadedAt: nowIso,
      uploadPolicy,
      version,
      ...(parentAssetId ? { parentAssetId } : {}),
      linkedSeasonIds: cleanSeasonId ? [cleanSeasonId] : [],
      linkedRecordIds: linkedRecordId ? [linkedRecordId] : [],
      seasonLinksHistory: [initialHistoryEvent],
      retentionPolicy: {
        preserveInArchive: true,
        status: 'active',
        lastReferencedAt: nowIso,
        retentionMinDays: 365,
      },
    };

    await registerAssetCatalog(metadata);
    if (cleanSeasonId) {
      linkEntityToSeason({
        seasonIdOrYear: cleanSeasonId,
        entityType: 'mediaAsset',
        entityId: assetId,
        note: `رفع فيديو (${metadata.fileName})`,
      }).catch(() => {});
    }

    inMemoryAssetCache.set(assetId, metadata);
    onProgress?.(100, 'اكتمل رفع الفيديو وتوليد المصغرة بنجاح');
    return metadata;
  }
}

/**
 * Fetches all media assets from the authenticated backend catalog.
 */
export async function getMediaLibraryAssets(filters?: {
  seasonId?: string;
  kind?: 'image' | 'video';
}): Promise<MediaAssetMetadata[]> {
  try {
    const headers = await getAdminAuthHeaders();
    const qs = new URLSearchParams();
    if (filters?.seasonId) qs.set('seasonId', filters.seasonId);
    if (filters?.kind) qs.set('kind', filters.kind);
    const resp = await fetchWithTimeout(resolveApiUrl(`/api/media/assets?${qs.toString()}`), {
      timeoutMs: 6000,
      headers,
    });
    if (!resp.ok) return [];
    const data = await resp.json().catch(() => ({}));
    return Array.isArray(data.assets) ? (data.assets as MediaAssetMetadata[]) : [];
  } catch {
    return [];
  }
}

/**
 * Season-Aware Unlink & Retention-Protected Cleanup through the backend API.
 */
export async function unlinkAndCleanupMediaIfUnused(
  mediaUrlOrAssetId: string | undefined,
  linkedRecordId: string,
  seasonId?: string
): Promise<{ deletedPhysically: boolean; reason: string }> {
  if (!mediaUrlOrAssetId || typeof mediaUrlOrAssetId !== 'string') {
    return { deletedPhysically: false, reason: 'no_url' };
  }
  const cleanTarget = mediaUrlOrAssetId.trim();
  if (!cleanTarget || cleanTarget.startsWith('data:')) {
    return { deletedPhysically: false, reason: 'invalid_url' };
  }

  try {
    const headers = await getAdminAuthHeaders();
    const resp = await fetchWithTimeout(resolveApiUrl('/api/media/unlink'), {
      method: 'POST',
      timeoutMs: 6000,
      headers,
      body: JSON.stringify({ mediaUrlOrAssetId: cleanTarget, linkedRecordId, seasonId }),
    });
    if (!resp.ok) return { deletedPhysically: false, reason: 'error' };
    const data = await resp.json().catch(() => ({}));
    if (data?.deletedPhysically) {
      inMemoryAssetCache.clear();
    }
    return {
      deletedPhysically: Boolean(data?.deletedPhysically),
      reason: String(data?.reason || 'done'),
    };
  } catch {
    return { deletedPhysically: false, reason: 'error' };
  }
}

/**
 * Sanitizes document fields before backend submission (converts any inline data URLs via server upload).
 */
export async function sanitizeDocumentMediaFields<T extends Record<string, any>>(
  collectionPath: string,
  docId: string,
  data: T
): Promise<T> {
  if (!data || typeof data !== 'object') return data;

  const clone: Record<string, any> = Array.isArray(data) ? [...data] : { ...data };
  const recordKey = `${collectionPath}/${docId}`;
  const docSeason =
    (typeof clone.seasonId === 'string' && clone.seasonId) ||
    (typeof clone.seasonYear === 'string' && clone.seasonYear) ||
    (typeof clone.hajjYear === 'string' && clone.hajjYear) ||
    undefined;

  for (const [key, value] of Object.entries(clone)) {
    if (typeof value === 'string' && value.startsWith('data:')) {
      if (value.startsWith('data:image/')) {
        try {
          const file = dataUrlToFile(value, `${collectionPath}_${docId}_${key}.webp`);
          const uploaded = await uploadOptimizedMedia(file, {
            kind: 'image',
            linkedRecordId: recordKey,
            seasonId: docSeason,
            duplicateResolution: 'reuse_existing',
            maxDimension: key === 'nationalIdImage' ? 1200 : 1280,
            quality: 0.8,
            generateThumbnail: key === 'image' || key === 'imageUrl',
          });
          clone[key] = uploaded.url;
          if ((key === 'image' || key === 'imageUrl') && uploaded.thumbnailUrl) {
            clone[`${key}Thumbnail`] = uploaded.thumbnailUrl;
          }
        } catch {
          if (value.length > 500_000) {
            clone[key] = '';
          }
        }
      } else if (value.startsWith('data:video/')) {
        try {
          const file = dataUrlToFile(value, `${collectionPath}_${docId}_${key}.mp4`);
          const uploaded = await uploadOptimizedMedia(file, {
            kind: 'video',
            linkedRecordId: recordKey,
            seasonId: docSeason,
            duplicateResolution: 'reuse_existing',
          });
          clone[key] = uploaded.url;
          if (uploaded.thumbnailUrl) {
            clone.videoThumbnailUrl = uploaded.thumbnailUrl;
          }
        } catch {
          clone[key] = '';
        }
      }
    } else if (value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)) {
      if (!('_methodName' in value) && typeof value.toDate !== 'function') {
        clone[key] = await sanitizeDocumentMediaFields(collectionPath, `${docId}_${key}`, value);
      }
    }
  }

  return clone as T;
}

/**
 * Triggers server-side media retention and orphan cleanup audit (General Admin only).
 */
export async function runMediaStorageAuditAndCleanup(): Promise<{
  totalAssetsScanned: number;
  orphansDeleted: number;
  protectedArchivedCount: number;
  base64MigratedCount: number;
  bytesSavedEstimate: number;
}> {
  try {
    const headers = await getAdminAuthHeaders();
    const resp = await fetchWithTimeout(resolveApiUrl('/api/media/cleanup-audit'), {
      method: 'POST',
      timeoutMs: 12000,
      headers,
    });
    if (resp.ok) {
      const data = await resp.json().catch(() => ({}));
      return {
        totalAssetsScanned: Number(data.totalAssetsScanned || 0),
        orphansDeleted: Number(data.orphansDeleted || 0),
        protectedArchivedCount: Number(data.protectedArchivedCount || 0),
        base64MigratedCount: Number(data.base64MigratedCount || 0),
        bytesSavedEstimate: Number(data.bytesSavedEstimate || 0),
      };
    }
  } catch {
    // Non-blocking audit
  }

  return {
    totalAssetsScanned: 0,
    orphansDeleted: 0,
    protectedArchivedCount: 0,
    base64MigratedCount: 0,
    bytesSavedEstimate: 0,
  };
}

const AUDIO_EXT_MAP: Record<string, string> = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/webm': 'weba',
};

export function extractAudioDurationSeconds(blob: Blob): Promise<number> {
  return new Promise((resolve) => {
    try {
      const objectUrl = URL.createObjectURL(blob);
      const audio = document.createElement('audio');
      audio.preload = 'metadata';
      let done = false;
      const finish = (secs: number) => {
        if (done) return;
        done = true;
        URL.revokeObjectURL(objectUrl);
        resolve(Number.isFinite(secs) && secs > 0 ? Math.round(secs) : 0);
      };
      const timer = setTimeout(() => finish(0), 4000);
      audio.onloadedmetadata = () => {
        clearTimeout(timer);
        finish(audio.duration);
      };
      audio.onerror = () => {
        clearTimeout(timer);
        finish(0);
      };
      audio.src = objectUrl;
    } catch {
      resolve(0);
    }
  });
}

/**
 * Uploads a short supervisor ritual explanation audio clip (up to 15 MB) to /api/media/upload.
 */
export async function uploadRitualAudioBlob(params: {
  blob: Blob;
  fileName?: string;
  mimeType?: string;
  cloudinaryConfig?: CloudinaryConfig;
}): Promise<{
  url: string;
  storagePath: string;
  fileHash: string;
  durationSeconds: number;
  fileSizeBytes: number;
  mimeType: string;
}> {
  const { blob, fileName, mimeType, cloudinaryConfig } = params;
  const maxBytes = 15 * 1024 * 1024;
  if (!blob || blob.size === 0) {
    throw new Error('الملف الصوتي فارغ أو غير صالح.');
  }
  if (blob.size > maxBytes) {
    throw new Error('حجم التسجيل الصوتي يتجاوز الحد الأقصى المسموح (15 ميجابايت للتسجيلات القصيرة).');
  }

  let cleanMime = String(mimeType || blob.type || '').split(';')[0].trim().toLowerCase();
  if (!AUDIO_EXT_MAP[cleanMime] && fileName) {
    const lowerName = fileName.toLowerCase();
    if (lowerName.endsWith('.mp3')) cleanMime = 'audio/mpeg';
    else if (lowerName.endsWith('.m4a')) cleanMime = 'audio/mp4';
    else if (lowerName.endsWith('.aac')) cleanMime = 'audio/aac';
    else if (lowerName.endsWith('.wav')) cleanMime = 'audio/wav';
    else if (lowerName.endsWith('.ogg')) cleanMime = 'audio/ogg';
    else if (lowerName.endsWith('.webm') || lowerName.endsWith('.weba')) cleanMime = 'audio/webm';
  }

  const ext = AUDIO_EXT_MAP[cleanMime];
  if (!ext) {
    throw new Error('صيغة الملف الصوتي غير مدعومة. الصيغ المدعومة: MP3, M4A, AAC, WAV, OGG, WebM.');
  }

  const [fileHash, durationSeconds] = await Promise.all([
    computeFileSha256(blob),
    extractAudioDurationSeconds(blob),
  ]);

  const base64Data = await blobToBase64(blob);
  const headers = await getAdminAuthHeaders();
  const resp = await fetchWithTimeout(resolveApiUrl('/api/media/upload'), {
    method: 'POST',
    timeoutMs: 25000,
    headers,
    body: JSON.stringify({
      fileHash: `audio_${fileHash}`,
      mimeType: cleanMime,
      fileName: fileName || `audio_${fileHash}.${ext}`,
      scope: 'public',
      base64Data,
      isThumbnail: false,
    }),
  });
  if (resp.ok) {
    const data = await resp.json().catch(() => ({}));
    if (data?.url) {
      return {
        url: String(data.url),
        storagePath: String(data.storagePath || `uploads/media/audio_${fileHash}.${ext}`),
        fileHash,
        durationSeconds,
        fileSizeBytes: blob.size,
        mimeType: cleanMime,
      };
    }
  }

  const cloudName = (cloudinaryConfig?.cloudName || '').trim();
  const uploadPreset = (cloudinaryConfig?.uploadPreset || '').trim();
  if (cloudName && uploadPreset) {
    const formData = new FormData();
    formData.append('file', blob, `audio_${fileHash}.${ext}`);
    formData.append('upload_preset', uploadPreset);
    const cdnResp = await fetchWithTimeout(`https://api.cloudinary.com/v1_1/${cloudName}/video/upload`, {
      method: 'POST',
      timeoutMs: 25000,
      body: formData,
    });
    if (cdnResp.ok) {
      const data = await cdnResp.json();
      if (data?.secure_url) {
        return {
          url: String(data.secure_url),
          storagePath: String(data.public_id || `alqaem_audio/audio_${fileHash}.${ext}`),
          fileHash,
          durationSeconds,
          fileSizeBytes: blob.size,
          mimeType: cleanMime,
        };
      }
    }
  }

  throw new Error('تعذر رفع التسجيل الصوتي إلى الخادم الآمن. يرجى المحاولة مرة أخرى.');
}

export async function deleteRitualAudioFile(storagePath?: string): Promise<void> {
  if (!storagePath) return;
  try {
    const headers = await getAdminAuthHeaders();
    await fetchWithTimeout(resolveApiUrl('/api/media/delete'), {
      method: 'POST',
      timeoutMs: 6000,
      headers,
      body: JSON.stringify({ storagePath }),
    });
  } catch {
    // Ignore cleanup errors gracefully
  }
}
