import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import express from 'express';
import type { HajjSeason, Pilgrim } from '../types';
import type { MediaAssetMetadata, MediaSeasonLinkEvent } from '../lib/mediaManager';
import {
  detectRuntimeMetadataServiceAccount,
  getServerStore,
  inspectServerAdminSdkReadiness,
  isCloudStagingOrProdEnvironment,
  isSandboxServiceAccountEmail,
  isSigningSecretConfigured,
  resolveFirebaseAdminClients,
  stripUndefinedDeep,
  type ServerStoreAdapter,
} from './serverDb';
import { verifyAdminRequest, type VerifiedAdminContext } from './firestoreRest';
import { recordServerAuditEvent } from './governanceApi';
import { verifyPilgrimDualCredentials } from './pilgrimPortalApi';

export type MediaScope = 'public' | 'private' | 'crm_attachments';

const PUBLIC_MEDIA_DIR = path.join(process.cwd(), 'public', 'uploads', 'media');
const PRIVATE_MEDIA_DIR = path.join(process.cwd(), '.private_uploads');

let cachedDevMediaSecret = '';

function getMediaSigningSecret(): string {
  const configured = (
    process.env.MEDIA_SIGNING_SECRET ||
    process.env.SESSION_SIGNING_SECRET ||
    ''
  ).trim();
  if (isSigningSecretConfigured(configured)) {
    return configured;
  }
  if (isCloudStagingOrProdEnvironment()) {
    throw new Error(
      '[FAIL-CLOSED] MEDIA_SIGNING_SECRET أو SESSION_SIGNING_SECRET غير مهيأ (يلزم >= 32 حرفاً عبر Secret Manager في Staging/الإنتاج).'
    );
  }
  if (!cachedDevMediaSecret) {
    cachedDevMediaSecret = crypto.randomBytes(32).toString('hex');
  }
  return cachedDevMediaSecret;
}

const ALLOWED_MIME_EXT: Record<string, string> = {
  'image/webp': 'webp',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/avif': 'avif',
  'application/pdf': 'pdf',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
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

const EXT_TO_MIME: Record<string, string> = {
  webp: 'image/webp',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  avif: 'image/avif',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  weba: 'audio/webm',
};

const BLOCKED_EXTENSIONS = new Set([
  '.svg',
  '.html',
  '.htm',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.php',
  '.sh',
  '.bash',
  '.exe',
  '.bat',
  '.cmd',
  '.dll',
  '.msi',
  '.scr',
  '.pif',
  '.xml',
  '.xhtml',
]);

// Single-use upload JTIs
const usedUploadJtis = new Map<string, number>();

function pruneUsedUploadJtis() {
  const now = Date.now();
  if (usedUploadJtis.size > 3000) {
    for (const [k, exp] of usedUploadJtis.entries()) {
      if (exp < now) usedUploadJtis.delete(k);
    }
  }
}

export function isDangerousFileName(fileName?: string): boolean {
  if (!fileName) return false;
  const clean = String(fileName).trim().toLowerCase();
  if (clean.includes('..') || clean.includes('/') || clean.includes('\\') || clean.includes('\0')) {
    return true;
  }
  const ext = path.extname(clean);
  if (ext && BLOCKED_EXTENSIONS.has(ext)) return true;
  return false;
}

export function verifyMagicBytes(buffer: Buffer, declaredMime: string): boolean {
  if (!buffer || buffer.byteLength < 4) return false;
  const mime = declaredMime.split(';')[0].trim().toLowerCase();

  if (mime === 'image/jpeg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mime === 'image/png') {
    return (
      buffer.byteLength >= 8 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47
    );
  }
  if (mime === 'image/webp') {
    return (
      buffer.byteLength >= 12 &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  if (mime === 'image/avif') {
    return buffer.byteLength >= 12 && buffer.subarray(4, 8).toString('ascii') === 'ftyp';
  }
  if (mime === 'application/pdf') {
    return buffer.byteLength >= 5 && buffer.subarray(0, 5).toString('ascii') === '%PDF-';
  }
  if (mime === 'video/mp4' || mime === 'video/quicktime' || mime === 'audio/mp4' || mime === 'audio/x-m4a') {
    const box = buffer.byteLength >= 8 ? buffer.subarray(4, 8).toString('ascii') : '';
    return box === 'ftyp' || box === 'moov' || box === 'mdat' || box === 'wide' || box === 'free';
  }
  if (mime === 'video/webm' || mime === 'audio/webm') {
    return buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3;
  }
  if (mime === 'audio/mpeg' || mime === 'audio/mp3') {
    const id3 = buffer.subarray(0, 3).toString('ascii') === 'ID3';
    const frameSync = buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0;
    return id3 || frameSync;
  }
  if (mime === 'audio/wav' || mime === 'audio/x-wav') {
    return (
      buffer.byteLength >= 12 &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WAVE'
    );
  }
  if (mime === 'audio/ogg') {
    return buffer.subarray(0, 4).toString('ascii') === 'OggS';
  }
  if (mime === 'audio/aac') {
    const adts = buffer[0] === 0xff && (buffer[1] & 0xf0) === 0xf0;
    const adif = buffer.subarray(0, 4).toString('ascii') === 'ADIF';
    return adts || adif;
  }
  return false;
}

function normalizeScope(rawScope: unknown, linkedRecordId?: string): MediaScope {
  const s = String(rawScope || '').trim().toLowerCase();
  if (s === 'private') return 'private';
  if (s === 'crm_attachments') return 'crm_attachments';
  if (s === 'public') return 'public';
  const lr = String(linkedRecordId || '').trim().toLowerCase();
  if (lr.startsWith('crm_ticket_') || lr.includes('crm_')) return 'crm_attachments';
  if (lr.startsWith('pilgrims/')) return 'private';
  return 'public';
}

function normalizeHijriSeasonKey(raw: string): string {
  const yr = String(raw || '').match(/(14\d{2})/)?.[1] || String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '');
  return yr ? `season-${yr}` : 'global';
}

function extractSeasonYearNum(raw: string): string {
  return String(raw || '').match(/(14\d{2})/)?.[1] || '';
}

function signTokenPayload(claim: Record<string, any>): string {
  const secret = getMediaSigningSecret();
  const payload = Buffer.from(JSON.stringify(claim), 'utf-8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifySignedTokenPayload<T = Record<string, any>>(token: string): T | null {
  const secret = getMediaSigningSecret();
  const parts = String(token || '').split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8')) as T & { exp?: number };
    if (!parsed || typeof parsed.exp !== 'number' || parsed.exp < Date.now()) return null;
    return parsed;
  } catch {
    return null;
  }
}

export interface MediaObjectStore {
  mode: 'gcs_admin' | 'local_dev_ephemeral';
  putObject(objectKey: string, data: Buffer, contentType: string): Promise<{ deduplicated: boolean }>;
  getObject(objectKey: string): Promise<{ data: Buffer; contentType?: string } | null>;
  exists(objectKey: string): Promise<boolean>;
  deleteObject(objectKey: string): Promise<void>;
  getSignedReadUrl?(objectKey: string, ttlMs: number): Promise<string | null>;
  getSignedWriteUrl?(objectKey: string, contentType: string, ttlMs: number): Promise<string | null>;
}

/**
 * Durable Google Cloud Storage Backend via Firebase Admin SDK (`firebase-admin/storage`).
 * Used exclusively in Cloud Staging / Production so uploads survive Cloud Run container restarts/scaling.
 */
export function createGcsMediaObjectStore(bucketOverride?: any): MediaObjectStore {
  if (!bucketOverride) {
    const readiness = inspectServerAdminSdkReadiness();
    if (readiness.storageMode !== 'gcs_admin') {
      throw new Error(
        `[FAIL-CLOSED GCS] ${
          readiness.blockerReason ||
          'تعذر تفعيل Google Cloud Storage لعدم استيفاء شروط الهوية أو الصلاحيات في Staging/الإنتاج.'
        }`
      );
    }
  }

  const resolveBucket = async () => {
    if (bucketOverride) return bucketOverride;
    const runtimeSa = await detectRuntimeMetadataServiceAccount();
    if (runtimeSa && isSandboxServiceAccountEmail(runtimeSa)) {
      throw new Error(
        '[FAIL-CLOSED GCS] هوية التشغيل الفعلية في Metadata Server هي ais-sandbox؛ يُمنع تنفيذ عمليات Google Cloud Storage بهذه الهوية ولا يُسمح بالرجوع إلى التخزين المحلي.'
      );
    }
    const { storageBucketObj } = await resolveFirebaseAdminClients();
    if (!storageBucketObj) {
      throw new Error('[FAIL-CLOSED GCS] لم يتم تهيئة حاوية Google Cloud Storage (FIREBASE_STORAGE_BUCKET).');
    }
    return storageBucketObj;
  };

  return {
    mode: 'gcs_admin',
    async putObject(objectKey, data, contentType) {
      const bucket = await resolveBucket();
      const file = bucket.file(objectKey);
      const [already] = await file.exists();
      if (already) {
        return { deduplicated: true };
      }
      const isPublic = objectKey.startsWith('uploads/media/');
      await file.save(data, {
        contentType,
        resumable: false,
        metadata: {
          contentType,
          cacheControl: isPublic
            ? 'public, max-age=31536000, immutable'
            : 'private, no-store, max-age=0',
        },
      });
      return { deduplicated: false };
    },
    async getObject(objectKey) {
      const bucket = await resolveBucket();
      const file = bucket.file(objectKey);
      const [exists] = await file.exists();
      if (!exists) return null;
      const [data] = await file.download();
      const [meta] = await file.getMetadata().catch(() => [{} as Record<string, any>]);
      return {
        data: Buffer.isBuffer(data) ? data : Buffer.from(data),
        contentType: typeof meta?.contentType === 'string' ? meta.contentType : undefined,
      };
    },
    async exists(objectKey) {
      const bucket = await resolveBucket();
      const [ok] = await bucket.file(objectKey).exists();
      return Boolean(ok);
    },
    async deleteObject(objectKey) {
      const bucket = await resolveBucket();
      await bucket.file(objectKey).delete({ ignoreNotFound: true });
    },
    async getSignedReadUrl(objectKey, ttlMs) {
      try {
        const bucket = await resolveBucket();
        const [url] = await bucket.file(objectKey).getSignedUrl({
          version: 'v4',
          action: 'read',
          expires: Date.now() + ttlMs,
        });
        return typeof url === 'string' ? url : null;
      } catch {
        return null;
      }
    },
    async getSignedWriteUrl(objectKey, contentType, ttlMs) {
      try {
        const bucket = await resolveBucket();
        const [url] = await bucket.file(objectKey).getSignedUrl({
          version: 'v4',
          action: 'write',
          contentType,
          expires: Date.now() + ttlMs,
        });
        return typeof url === 'string' ? url : null;
      } catch {
        return null;
      }
    },
  };
}

export interface StagingGcsMediaProbeResult {
  ok: boolean;
  storageMode: 'gcs_admin' | 'local_dev_ephemeral';
  objectKey: string;
  stepsCompleted: Array<'upload' | 'download' | 'delete'>;
  failClosedEnforced: boolean;
  fallbackToLocalDiskUsed: false;
  error?: string;
}

/**
 * Executes a full 3-step Google Cloud Storage probe (Upload -> Download -> Delete)
 * on a synthetic staging object (`private/_staging_probe_<ts>.txt`).
 * Strictly prohibits Production execution and never falls back to local disk.
 */
export async function executeStagingGcsMediaCycleProbe(options?: {
  bucketOverride?: any;
  objectKey?: string;
}): Promise<StagingGcsMediaProbeResult> {
  const qaemEnv = (process.env.QAEM_ENV || '').trim().toLowerCase();
  if (qaemEnv === 'production') {
    throw new Error('[FAIL-CLOSED] يُمنع تشغيل فحص GCS التجريبي على بيئة الإنتاج.');
  }

  const objectKey = options?.objectKey || `private/_staging_probe_${Date.now()}.txt`;
  const stepsCompleted: Array<'upload' | 'download' | 'delete'> = [];

  try {
    const store = createGcsMediaObjectStore(options?.bucketOverride);
    const payload = Buffer.from(`qaem-staging-gcs-probe:${objectKey}`, 'utf-8');

    await store.putObject(objectKey, payload, 'text/plain');
    stepsCompleted.push('upload');

    const downloaded = await store.getObject(objectKey);
    if (!downloaded || downloaded.data.toString('utf-8') !== payload.toString('utf-8')) {
      throw new Error('[FAIL-CLOSED GCS] فشل التحقق من تطابق محتوى الملف التجريبي بعد تنزيله من GCS.');
    }
    stepsCompleted.push('download');

    await store.deleteObject(objectKey);
    const stillExists = await store.exists(objectKey);
    if (stillExists) {
      throw new Error('[FAIL-CLOSED GCS] فشل التحقق من حذف الملف التجريبي من GCS.');
    }
    stepsCompleted.push('delete');

    return {
      ok: true,
      storageMode: 'gcs_admin',
      objectKey,
      stepsCompleted,
      failClosedEnforced: true,
      fallbackToLocalDiskUsed: false,
    };
  } catch (err: any) {
    return {
      ok: false,
      storageMode: inspectServerAdminSdkReadiness().storageMode,
      objectKey,
      stepsCompleted,
      failClosedEnforced: true,
      fallbackToLocalDiskUsed: false,
      error: String(err?.message || err),
    };
  }
}

/**
 * Local Disk Transitional Media Backend — PERMITTED ONLY IN LOCAL DEV PREVIEW / ISOLATED UNIT TESTS.
 */
export function createLocalDiskMediaObjectStore(
  publicDir = PUBLIC_MEDIA_DIR,
  privateDir = PRIVATE_MEDIA_DIR
): MediaObjectStore {
  fs.mkdirSync(publicDir, { recursive: true });
  fs.mkdirSync(path.join(privateDir, 'private'), { recursive: true });
  fs.mkdirSync(path.join(privateDir, 'crm_attachments'), { recursive: true });

  const resolveDiskPath = (objectKey: string): string | null => {
    const clean = String(objectKey || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!clean || clean.includes('..') || clean.includes('\0')) return null;

    if (clean.startsWith('uploads/media/')) {
      const baseName = path.basename(clean);
      const resolvedBase = path.resolve(publicDir);
      const fullPath = path.resolve(publicDir, baseName);
      return fullPath.startsWith(resolvedBase + path.sep) ? fullPath : null;
    }

    if (clean.startsWith('private/') || clean.startsWith('crm_attachments/')) {
      const resolvedBase = path.resolve(privateDir);
      const fullPath = path.resolve(privateDir, clean);
      return fullPath.startsWith(resolvedBase + path.sep) ? fullPath : null;
    }

    return null;
  };

  return {
    mode: 'local_dev_ephemeral',
    async putObject(objectKey, data) {
      const fullPath = resolveDiskPath(objectKey);
      if (!fullPath) throw new Error('مسار التخزين المحلي غير صالح.');
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      const alreadyExisted = fs.existsSync(fullPath);
      if (!alreadyExisted) {
        await fs.promises.writeFile(fullPath, data);
      }
      return { deduplicated: alreadyExisted };
    },
    async getObject(objectKey) {
      const fullPath = resolveDiskPath(objectKey);
      if (!fullPath || !fs.existsSync(fullPath)) return null;
      const data = await fs.promises.readFile(fullPath);
      const ext = path.extname(fullPath).replace('.', '').toLowerCase();
      return { data, contentType: EXT_TO_MIME[ext] };
    },
    async exists(objectKey) {
      const fullPath = resolveDiskPath(objectKey);
      return Boolean(fullPath && fs.existsSync(fullPath));
    },
    async deleteObject(objectKey) {
      const fullPath = resolveDiskPath(objectKey);
      if (fullPath && fs.existsSync(fullPath)) {
        await fs.promises.unlink(fullPath).catch(() => {});
      }
    },
  };
}

function resolvePrivateStorageDiskPath(storagePath: string): { safeRelPath: string; fullPath: string } | null {
  const normalized = String(storagePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.includes('..') || normalized.includes('\0')) return null;

  let rel = '';
  if (normalized.startsWith('private/')) rel = normalized;
  else if (normalized.startsWith('crm_attachments/')) rel = normalized;
  else return null;

  const resolvedBase = path.resolve(PRIVATE_MEDIA_DIR);
  const fullPath = path.resolve(PRIVATE_MEDIA_DIR, rel);
  if (!fullPath.startsWith(resolvedBase + path.sep)) return null;
  return { safeRelPath: rel, fullPath };
}

function resolvePublicStorageDiskPath(storagePathOrUrl: string): { baseName: string; fullPath: string } | null {
  const clean = String(storagePathOrUrl || '').replace(/\\/g, '/').trim();
  if (!clean || clean.includes('..') || clean.includes('\0')) return null;
  const baseName = path.basename(clean);
  if (!baseName || baseName.includes('..')) return null;
  const resolvedBase = path.resolve(PUBLIC_MEDIA_DIR);
  const fullPath = path.resolve(PUBLIC_MEDIA_DIR, baseName);
  if (!fullPath.startsWith(resolvedBase + path.sep)) return null;
  return { baseName, fullPath };
}

function safeNormalizePrivateKey(relPath: string): { safeRelPath: string } | null {
  const normalized = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.includes('..') || normalized.includes('\0')) return null;
  if (!normalized.startsWith('private/') && !normalized.startsWith('crm_attachments/')) return null;
  return { safeRelPath: normalized };
}

function safeNormalizePublicKey(target: string): { baseName: string; objectKey: string } | null {
  const clean = String(target || '').replace(/\\/g, '/').trim();
  if (!clean || clean.includes('..') || clean.includes('\0')) return null;
  const baseName = path.basename(clean);
  if (!baseName || baseName.includes('..')) return null;
  return { baseName, objectKey: `uploads/media/${baseName}` };
}

function hasPublicMediaUploadPermission(admin: VerifiedAdminContext): boolean {
  if (admin.adminRole === 'الإدارة العامة') return true;
  if (admin.canManageAdvisor || admin.canManageSettings) return true;
  const perms = admin.adminUser?.permissions;
  const dp = admin.adminUser?.detailedPermissions as any;
  return Boolean(
    perms?.manageAnnouncements ||
      perms?.managePackages ||
      perms?.manageTravelKit ||
      perms?.manageCultural ||
      perms?.manageReligiousGuide ||
      perms?.managePilgrims ||
      dp?.packages?.edit ||
      dp?.packages?.create ||
      dp?.announcements?.edit ||
      dp?.announcements?.create ||
      dp?.cultural?.edit ||
      dp?.religious?.edit ||
      dp?.pilgrims?.edit
  );
}

function hasPrivateMediaAccessPermission(admin: VerifiedAdminContext): boolean {
  if (admin.adminRole === 'الإدارة العامة') return true;
  if (
    admin.adminRole === 'الإشراف المكتبي' ||
    admin.adminRole === 'الإشراف المالي'
  ) {
    return true;
  }
  const perms = admin.adminUser?.permissions;
  const dp = admin.adminUser?.detailedPermissions as any;
  return Boolean(
    dp?.pilgrims?.edit ||
      dp?.finance?.view ||
      dp?.finance?.edit ||
      perms?.manageFinance
  );
}

export type MediaVerifyAdminFn = (req: express.Request) => Promise<{
  authorized: boolean;
  status: number;
  error?: string;
  admin?: VerifiedAdminContext;
}>;

async function resolveCallerContext(
  req: express.Request,
  store: ServerStoreAdapter,
  verifyAdmin: MediaVerifyAdminFn
): Promise<
  | { kind: 'admin'; admin: VerifiedAdminContext }
  | { kind: 'pilgrim'; pilgrim: Pilgrim }
  | { kind: 'public_registration'; nationalId: string }
  | null
> {
  const adminCheck = await verifyAdmin(req);
  if (adminCheck.authorized && adminCheck.admin) {
    return { kind: 'admin', admin: adminCheck.admin };
  }

  const pilgrimNat = String(req.header('X-Pilgrim-National-Id') || req.body?.pilgrimNationalId || '').trim();
  const pilgrimRef = String(req.header('X-Pilgrim-Reference') || req.body?.pilgrimReference || '').trim();
  if (pilgrimNat && pilgrimRef) {
    const verified = await verifyPilgrimDualCredentials(store, pilgrimNat, pilgrimRef);
    if (verified) {
      return { kind: 'pilgrim', pilgrim: verified };
    }
  }

  const purpose = String(req.body?.purpose || '').trim();
  const regNat = String(req.body?.registrationNationalId || '').replace(/[^\d]/g, '').trim();
  if (purpose === 'registration_id' && /^[12]\d{9}$/.test(regNat)) {
    return { kind: 'public_registration', nationalId: regNat };
  }

  return null;
}

export interface RegisterMediaRoutesOptions {
  store?: ServerStoreAdapter;
  mediaStore?: MediaObjectStore;
  publicMediaDir?: string;
  privateMediaDir?: string;
  skipRemoteAudit?: boolean;
  verifyAdmin?: MediaVerifyAdminFn;
}

export function registerMediaRoutes(
  app: express.Express,
  options: RegisterMediaRoutesOptions = {}
) {
  const store = options.store || getServerStore();
  const verifyAdmin: MediaVerifyAdminFn =
    options.verifyAdmin ||
    ((req) => verifyAdminRequest(req, { requireSignedToken: true }));

  const publicDir = options.publicMediaDir || PUBLIC_MEDIA_DIR;
  const privateDir = options.privateMediaDir || PRIVATE_MEDIA_DIR;

  let mediaStore: MediaObjectStore;
  if (options.mediaStore) {
    mediaStore = options.mediaStore;
  } else if (options.publicMediaDir || options.privateMediaDir) {
    mediaStore = createLocalDiskMediaObjectStore(publicDir, privateDir);
  } else {
    const readiness = inspectServerAdminSdkReadiness();
    if (readiness.storageMode === 'gcs_admin') {
      mediaStore = createGcsMediaObjectStore();
    } else if (isCloudStagingOrProdEnvironment()) {
      throw new Error(
        '[FAIL-CLOSED] التخزين المحلي المؤقت للوسائط ممنوع في بيئة Staging أو الإنتاج؛ يلزم تفعيل Google Cloud Storage عبر Admin SDK (QAEM_MEDIA_DRIVER=gcs).'
      );
    } else {
      mediaStore = createLocalDiskMediaObjectStore(publicDir, privateDir);
    }
  }

  const auditSafe = (params: Omit<Parameters<typeof recordServerAuditEvent>[0], 'store'>) => {
    if (options.skipRemoteAudit) return;
    if (options.store) {
      void recordServerAuditEvent({ ...params, store: options.store });
      return;
    }
    void recordServerAuditEvent(params);
  };

  async function processValidatedUpload(params: {
    scope: MediaScope;
    fileHash: string;
    mimeType: string;
    fileName?: string;
    base64Data: string;
    isThumbnail?: boolean;
    ownerId?: string;
    linkedRecordId?: string;
  }): Promise<{ ok: true; payload: Record<string, any> } | { ok: false; status: number; error: string }> {
    if (isDangerousFileName(params.fileName)) {
      return { ok: false, status: 400, error: 'نوع أو اسم الملف محظور أمنياً.' };
    }

    const cleanMime = String(params.mimeType || '').split(';')[0].trim().toLowerCase();
    const ext = ALLOWED_MIME_EXT[cleanMime];
    if (!ext) {
      return { ok: false, status: 400, error: 'صيغة الملف غير مدعومة للرفع الآمن.' };
    }

    const cleanHash = String(params.fileHash || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
    if (!cleanHash) {
      return { ok: false, status: 400, error: 'بصمة الملف غير صالحة.' };
    }

    const cleanBase64 = params.base64Data.includes(';base64,')
      ? params.base64Data.split(';base64,')[1] || ''
      : params.base64Data;
    const buffer = Buffer.from(cleanBase64, 'base64');

    const isVideo = cleanMime.startsWith('video/');
    const isAudio = cleanMime.startsWith('audio/');
    const isPdf = cleanMime === 'application/pdf';
    const maxBytes = isVideo
      ? 35 * 1024 * 1024
      : isAudio
      ? 15 * 1024 * 1024
      : isPdf
      ? 2 * 1024 * 1024
      : 10 * 1024 * 1024;

    if (buffer.byteLength === 0 || buffer.byteLength > maxBytes) {
      return {
        ok: false,
        status: 413,
        error: isPdf
          ? 'حجم ملف PDF يتجاوز الحد الأقصى المسموح به (2 ميجابايت).'
          : isAudio
          ? 'حجم التسجيل الصوتي يتجاوز الحد الأقصى المسموح به (15 ميجابايت).'
          : 'حجم الملف يتجاوز الحد الأقصى المسموح للتخزين.',
      };
    }

    if (!verifyMagicBytes(buffer, cleanMime)) {
      return {
        ok: false,
        status: 400,
        error: 'توقيع الملف الثنائي (Magic Bytes) لا يطابق الصيغة المصرّح بها.',
      };
    }

    const suffix = params.isThumbnail ? '_thumb' : '';
    const storedFileName = `${cleanHash}${suffix}.${ext}`;

    if (params.scope === 'public') {
      const objectKey = `uploads/media/${storedFileName}`;
      const { deduplicated } = await mediaStore.putObject(objectKey, buffer, cleanMime);
      return {
        ok: true,
        payload: {
          ok: true,
          scope: 'public',
          storageMode: mediaStore.mode,
          url: `/uploads/media/${storedFileName}`,
          storagePath: objectKey,
          sizeBytes: buffer.byteLength,
          deduplicated,
        },
      };
    }

    const subFolder = params.scope === 'crm_attachments' ? 'crm_attachments' : 'private';
    const relPath = `${subFolder}/${storedFileName}`;
    const resolved = safeNormalizePrivateKey(relPath);
    if (!resolved) {
      return { ok: false, status: 400, error: 'مسار التخزين الخاص غير صالح.' };
    }

    const { deduplicated } = await mediaStore.putObject(resolved.safeRelPath, buffer, cleanMime);

    // Issue immediate short-lived signed download URL (180s) for instant authorized preview,
    // while persisting ONLY the canonical private reference (zero secret tokens stored in Firestore!).
    const downloadToken = signTokenPayload({
      kind: 'download',
      storagePath: resolved.safeRelPath,
      mimeType: cleanMime,
      ownerId: params.ownerId || '',
      exp: Date.now() + 180_000,
    });

    return {
      ok: true,
      payload: {
        ok: true,
        scope: params.scope,
        storageMode: mediaStore.mode,
        url: `/api/media/private-ref/${encodeURIComponent(resolved.safeRelPath)}`,
        storagePath: resolved.safeRelPath,
        signedPreviewUrl: `/api/media/private/${downloadToken}`,
        sizeBytes: buffer.byteLength,
        deduplicated,
      },
    };
  }

  // 1. Public Campaign Media Serving ONLY (Private docs NEVER served here)
  if (mediaStore.mode === 'gcs_admin') {
    app.get('/uploads/media/:fileName', async (req, res) => {
      try {
        const pub = safeNormalizePublicKey(req.params.fileName);
        if (!pub || isDangerousFileName(pub.baseName)) {
          res.status(400).json({ error: 'اسم الملف غير صالح.' });
          return;
        }
        const obj = await mediaStore.getObject(pub.objectKey);
        if (!obj) {
          res.status(404).json({ error: 'الملف غير موجود.' });
          return;
        }
        const ext = path.extname(pub.baseName).replace('.', '').toLowerCase();
        res.setHeader('Content-Type', obj.contentType || EXT_TO_MIME[ext] || 'application/octet-stream');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        res.send(obj.data);
      } catch {
        res.status(500).json({ error: 'تعذر جلب الوسائط العامة.' });
      }
    });
  } else {
    app.use(
      '/uploads/media',
      (_req, res, next) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        next();
      },
      express.static(publicDir, {
        maxAge: '365d',
        immutable: true,
      })
    );
  }

  // 2. External tmpfiles resolver (restricted strictly to tmpfiles.org)
  app.get('/api/media/resolve-external', async (req, res) => {
    try {
      const rawUrl = String(req.query.url || '').trim();
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawUrl);
      } catch {
        res.status(400).json({ error: 'الرابط غير صالح' });
        return;
      }
      const host = parsedUrl.hostname.toLowerCase();
      if (host !== 'tmpfiles.org' && host !== 'www.tmpfiles.org') {
        res.json({ resolvedUrl: rawUrl });
        return;
      }
      const pageUrl = rawUrl.replace('https://tmpfiles.org/dl/', 'https://tmpfiles.org/');
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 6000);
      try {
        const htmlResp = await fetch(pageUrl, { signal: controller.signal });
        const html = await htmlResp.text();
        const match = html.match(/https:\/\/tmpfiles\.org\/dl\/[^"'\s>]+/i);
        res.json({ resolvedUrl: match ? match[0] : rawUrl });
      } finally {
        clearTimeout(timeout);
      }
    } catch {
      res.json({ resolvedUrl: String(req.query.url || '') });
    }
  });

  // 3. Issue Short-Lived Signed Upload URL
  app.post('/api/media/signed-upload-url', async (req, res) => {
    try {
      const caller = await resolveCallerContext(req, store, verifyAdmin);
      if (!caller) {
        res.status(401).json({ error: 'يتطلب طلب رابط الرفع الموقّع مصادقة موثقة.' });
        return;
      }

      const { scope: rawScope, mimeType, fileHash, fileName, linkedRecordId, isThumbnail } = req.body || {};
      const scope = normalizeScope(rawScope, linkedRecordId);

      if (scope === 'public') {
        if (caller.kind !== 'admin' || !hasPublicMediaUploadPermission(caller.admin)) {
          res.status(403).json({ error: 'رفع وسائط الحملة العامة متاح للمشرفين المصرح لهم فقط.' });
          return;
        }
      } else if (caller.kind === 'public_registration') {
        if (scope !== 'private' || !String(mimeType || '').startsWith('image/')) {
          res.status(403).json({ error: 'نموذج التسجيل العام مسموح له برفع صورة الهوية في النطاق الخاص فقط.' });
          return;
        }
      } else if (caller.kind === 'pilgrim') {
        if (
          linkedRecordId &&
          !String(linkedRecordId).includes(caller.pilgrim.nationalId) &&
          !String(linkedRecordId).includes(caller.pilgrim.id)
        ) {
          res.status(403).json({ error: 'لا يمكن للحاج طلب رفع مرفقات تخص حاجاً آخر.' });
          return;
        }
      }

      if (isDangerousFileName(fileName)) {
        res.status(400).json({ error: 'امتداد أو اسم الملف محظور أمنياً.' });
        return;
      }

      const cleanMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
      const ext = ALLOWED_MIME_EXT[cleanMime];
      if (!ext) {
        res.status(400).json({ error: 'صيغة الملف غير مدعومة.' });
        return;
      }

      const cleanHash = String(fileHash || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
      const expiresAtMs = Date.now() + 120_000;
      const uploadToken = signTokenPayload({
        kind: 'upload',
        jti: crypto.randomBytes(12).toString('hex'),
        scope,
        mimeType: cleanMime,
        fileHash: cleanHash,
        isThumbnail: Boolean(isThumbnail),
        ownerId:
          caller.kind === 'pilgrim'
            ? caller.pilgrim.nationalId
            : caller.kind === 'public_registration'
            ? caller.nationalId
            : caller.admin.uid,
        linkedRecordId: linkedRecordId ? String(linkedRecordId).slice(0, 120) : '',
        exp: expiresAtMs,
      });

      const previewObjectKey =
        cleanHash
          ? scope === 'public'
            ? `uploads/media/${cleanHash}${isThumbnail ? '_thumb' : ''}.${ext}`
            : `${scope === 'crm_attachments' ? 'crm_attachments' : 'private'}/${cleanHash}${isThumbnail ? '_thumb' : ''}.${ext}`
          : '';
      const gcsSignedWriteUrl =
        previewObjectKey && mediaStore.getSignedWriteUrl
          ? await mediaStore.getSignedWriteUrl(previewObjectKey, cleanMime, 120_000)
          : null;

      res.json({
        ok: true,
        storageMode: mediaStore.mode,
        uploadUrl: `/api/media/signed-upload/${uploadToken}`,
        ...(gcsSignedWriteUrl ? { gcsSignedWriteUrl } : {}),
        expiresAt: new Date(expiresAtMs).toISOString(),
        scope,
      });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر إصدار رابط الرفع الموقّع.' });
    }
  });

  // 4. Execute Signed Upload (single-use + short TTL + magic-bytes verified)
  const handleSignedUpload = async (req: express.Request, res: express.Response) => {
    try {
      const claims = verifySignedTokenPayload<{
        kind: string;
        jti: string;
        scope: MediaScope;
        mimeType: string;
        fileHash: string;
        isThumbnail?: boolean;
        ownerId?: string;
        linkedRecordId?: string;
        exp: number;
      }>(req.params.token);

      if (!claims || claims.kind !== 'upload') {
        res.status(401).json({ error: 'رابط الرفع الموقّع منتهي الصلاحية أو غير صالح.' });
        return;
      }

      pruneUsedUploadJtis();
      if (usedUploadJtis.has(claims.jti)) {
        res.status(409).json({ error: 'تم استخدام رابط الرفع الموقّع هذا مسبقاً.' });
        return;
      }
      usedUploadJtis.set(claims.jti, claims.exp);

      const { base64Data, fileName, fileHash } = req.body || {};
      if (!base64Data || typeof base64Data !== 'string') {
        res.status(400).json({ error: 'بيانات الملف مطلوبة.' });
        return;
      }

      const result = await processValidatedUpload({
        scope: claims.scope,
        fileHash: claims.fileHash || String(fileHash || ''),
        mimeType: claims.mimeType,
        fileName,
        base64Data,
        isThumbnail: claims.isThumbnail,
        ownerId: claims.ownerId,
        linkedRecordId: claims.linkedRecordId,
      });

      if (!result.ok) {
        res.status(result.status).json({ error: result.error });
        return;
      }

      res.json(result.payload);
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر إتمام الرفع الموقّع.' });
    }
  };
  app.post('/api/media/signed-upload/:token', handleSignedUpload);
  app.put('/api/media/signed-upload/:token', handleSignedUpload);

  // 5. Authenticated Direct Server Upload (Public Media vs Private Docs vs CRM Attachments)
  app.post('/api/media/upload', async (req, res) => {
    try {
      const caller = await resolveCallerContext(req, store, verifyAdmin);
      if (!caller) {
        auditSafe({
          admin: null,
          category: 'الأمان والمصادقة',
          action: 'رفض محاولة رفع ملف وسائط بدون مصادقة موثقة',
          target: '/api/media/upload',
          result: 'مرفوض أمنياً',
        });
        res.status(401).json({ error: 'يتطلب رفع الملفات مصادقة إدارية أو تحقق هوية الحاج.' });
        return;
      }

      const { fileHash, mimeType, base64Data, isThumbnail, scope: rawScope, linkedRecordId, fileName } = req.body || {};
      const scope = normalizeScope(rawScope, linkedRecordId);

      if (scope === 'public') {
        if (caller.kind !== 'admin' || !hasPublicMediaUploadPermission(caller.admin)) {
          res.status(403).json({ error: 'غير مصرح برفع ملفات إلى الوسائط العامة للحملة.' });
          return;
        }
      } else if (caller.kind === 'public_registration') {
        if (scope !== 'private' || !String(mimeType || '').startsWith('image/')) {
          res.status(403).json({ error: 'مسار التسجيل العام يقبل رفع صورة الهوية الخاصة فقط.' });
          return;
        }
      } else if (caller.kind === 'pilgrim') {
        if (
          linkedRecordId &&
          !String(linkedRecordId).includes(caller.pilgrim.nationalId) &&
          !String(linkedRecordId).includes(caller.pilgrim.id)
        ) {
          res.status(403).json({ error: 'غير مصرح برفع ملفات مرتبطة بسجل حاج آخر.' });
          return;
        }
      }

      if (!fileHash || !base64Data || typeof base64Data !== 'string') {
        res.status(400).json({ error: 'بيانات ملف الوسائط غير مكتملة.' });
        return;
      }

      const ownerId =
        caller.kind === 'pilgrim'
          ? caller.pilgrim.nationalId
          : caller.kind === 'public_registration'
          ? caller.nationalId
          : caller.admin.uid;

      const result = await processValidatedUpload({
        scope,
        fileHash,
        mimeType,
        fileName,
        base64Data,
        isThumbnail: Boolean(isThumbnail),
        ownerId,
        linkedRecordId,
      });

      if (!result.ok) {
        res.status(result.status).json({ error: result.error });
        return;
      }

      res.json(result.payload);
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر حفظ ملف الوسائط.' });
    }
  });

  // 6. Issue Short-Lived Signed Private Download URL (ZERO tokens written to activityLogs)
  app.post('/api/media/private-access-url', async (req, res) => {
    try {
      const caller = await resolveCallerContext(req, store, verifyAdmin);
      if (!caller || caller.kind === 'public_registration') {
        res.status(401).json({ error: 'يتطلب الوصول للمستندات الخاصة مصادقة موثقة.' });
        return;
      }

      const rawPath = String(req.body?.storagePath || req.body?.refUrl || '').trim();
      const normalizedRel = rawPath.startsWith('/api/media/private-ref/')
        ? decodeURIComponent(rawPath.slice('/api/media/private-ref/'.length))
        : rawPath;

      const resolved = safeNormalizePrivateKey(normalizedRel);
      if (!resolved) {
        res.status(400).json({ error: 'مسار الملف الخاص غير صالح.' });
        return;
      }

      if (caller.kind === 'admin') {
        if (!hasPrivateMediaAccessPermission(caller.admin)) {
          res.status(403).json({ error: 'لا تملك صلاحية الاطلاع على مستندات الحجاج الخاصة.' });
          return;
        }
      } else if (caller.kind === 'pilgrim') {
        const ownsAsset =
          caller.pilgrim.nationalIdImage?.includes(resolved.safeRelPath) ||
          (await store.listCollection<MediaAssetMetadata>('mediaAssets')).some(
            (a) =>
              (a.storagePath === resolved.safeRelPath || a.thumbnailStoragePath === resolved.safeRelPath) &&
              (a.linkedRecordIds || []).some(
                (rid) => rid.includes(caller.pilgrim.nationalId) || rid.includes(caller.pilgrim.id)
              )
          );
        if (!ownsAsset) {
          res.status(403).json({ error: 'غير مصرح بالوصول إلى مستندات حاج آخر.' });
          return;
        }
      }

      const ext = path.extname(resolved.safeRelPath).replace('.', '').toLowerCase();
      const mimeType = EXT_TO_MIME[ext] || 'application/octet-stream';
      const expiresAtMs = Date.now() + 180_000;
      const downloadToken = signTokenPayload({
        kind: 'download',
        storagePath: resolved.safeRelPath,
        mimeType,
        exp: expiresAtMs,
      });

      const gcsSignedUrl = mediaStore.getSignedReadUrl
        ? await mediaStore.getSignedReadUrl(resolved.safeRelPath, 180_000)
        : null;

      // Security rule: NEVER include downloadToken or signed URL in audit logs!
      auditSafe({
        admin: caller.kind === 'admin' ? caller.admin : null,
        category: 'بوابة الحاج والتسجيل',
        action: 'إصدار تصريح عرض مؤقت لمستند خاص',
        target: resolved.safeRelPath,
        result: 'نجاح',
      });

      res.json({
        ok: true,
        storageMode: mediaStore.mode,
        downloadUrl: `/api/media/private/${downloadToken}`,
        ...(gcsSignedUrl ? { gcsSignedUrl } : {}),
        expiresAt: new Date(expiresAtMs).toISOString(),
      });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر إصدار رابط العرض الآمن.' });
    }
  });

  // 7. Serve Private Document ONLY via valid HMAC Signed Token (GCS or local dev store)
  app.get('/api/media/private/:token', async (req, res) => {
    try {
      const claims = verifySignedTokenPayload<{
        kind: string;
        storagePath: string;
        mimeType: string;
        exp: number;
      }>(req.params.token);

      if (!claims || claims.kind !== 'download') {
        res.status(401).json({ error: 'انتهت صلاحية رابط العرض الآمن أو أنه غير صالح.' });
        return;
      }

      const resolved = safeNormalizePrivateKey(claims.storagePath);
      if (!resolved) {
        res.status(404).json({ error: 'المستند الخاص غير موجود.' });
        return;
      }

      const obj = await mediaStore.getObject(resolved.safeRelPath);
      if (!obj) {
        res.status(404).json({ error: 'المستند الخاص غير موجود.' });
        return;
      }

      res.setHeader('Content-Type', claims.mimeType || obj.contentType || 'application/octet-stream');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store, max-age=0');
      res.send(obj.data);
    } catch {
      res.status(500).json({ error: 'تعذر عرض المستند الخاص.' });
    }
  });

  // 8. Legacy Cloud Reference Resolver (uses ServerStoreAdapter — zero browser/client SDK!)
  app.get('/api/media/legacy-ref/:mediaId', async (req, res) => {
    try {
      const mediaId = String(req.params.mediaId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
      if (!mediaId) {
        res.status(400).json({ error: 'معرف الوسائط غير صالح.' });
        return;
      }
      if (!store.getNestedDoc) {
        res.status(404).json({ error: 'الملف غير موجود.' });
        return;
      }
      const meta = await store.getNestedDoc<{ mimeType?: string; chunkCount?: number }>([
        'settings',
        'mediaStore',
        'assets',
        mediaId,
      ]);
      if (!meta) {
        res.status(404).json({ error: 'الملف غير موجود.' });
        return;
      }
      const chunkCount = Number(meta.chunkCount || 0);
      if (chunkCount <= 0 || chunkCount > 200) {
        res.status(404).json({ error: 'بيانات الملف غير مكتملة.' });
        return;
      }
      const parts: string[] = [];
      for (let i = 0; i < chunkCount; i++) {
        const chunkDoc = await store.getNestedDoc<{ data?: string }>([
          'settings',
          'mediaStore',
          'chunks',
          `${mediaId}_${i}`,
        ]);
        parts.push(chunkDoc?.data ? String(chunkDoc.data) : '');
      }
      const buffer = Buffer.from(parts.join(''), 'base64');
      const mimeType = meta.mimeType || (mediaId.startsWith('IMG') ? 'image/jpeg' : 'video/mp4');
      res.setHeader('Content-Type', mimeType);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.send(buffer);
    } catch {
      res.status(500).json({ error: 'تعذر جلب الملف المؤرشف.' });
    }
  });

  // 9. Media Assets Catalog & Deduplication Inspection
  app.post('/api/media/inspect', async (req, res) => {
    try {
      const adminCheck = await verifyAdmin(req);
      const fileHash = String(req.body?.fileHash || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
      const kind = req.body?.kind === 'video' ? 'video' : 'image';

      if (!fileHash) {
        res.status(400).json({ error: 'بصمة الملف مطلوبة.' });
        return;
      }

      if (!adminCheck.authorized) {
        res.json({ ok: true, isDuplicate: false, fileHash, existingMatches: [], primaryMatch: null });
        return;
      }

      const allAssets = await store.listCollection<MediaAssetMetadata>('mediaAssets');
      const matches = allAssets
        .filter(
          (a) =>
            (a.id === fileHash || a.fileHash === fileHash) &&
            a.kind === kind &&
            Boolean(a.url) &&
            !a.url.startsWith('blob:') &&
            !a.url.startsWith('data:')
        )
        .sort((a, b) => Number(a.version || 1) - Number(b.version || 1));

      res.json({
        ok: true,
        isDuplicate: matches.length > 0,
        fileHash,
        existingMatches: matches,
        primaryMatch: matches[0] || null,
      });
    } catch {
      res.status(500).json({ error: 'تعذر فحص بصمة الملف.' });
    }
  });

  app.get('/api/media/assets', async (req, res) => {
    const authCheck = await verifyAdmin(req);
    if (!authCheck.authorized) {
      res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح بعرض مكتبة الوسائط.' });
      return;
    }

    try {
      const seasonId = String(req.query.seasonId || '').trim();
      const kind = req.query.kind === 'image' || req.query.kind === 'video' ? req.query.kind : undefined;
      const normSeason = seasonId ? normalizeHijriSeasonKey(seasonId) : null;
      const rawYear = seasonId ? extractSeasonYearNum(seasonId) : null;

      const assets = await store.listCollection<MediaAssetMetadata>('mediaAssets');
      const filtered = assets
        .filter((asset) => {
          if (kind && asset.kind !== kind) return false;
          if (normSeason) {
            const seasons = asset.linkedSeasonIds || [];
            const hasSeason =
              seasons.includes(normSeason) ||
              (rawYear ? seasons.includes(rawYear) : false) ||
              (asset.seasonLinksHistory || []).some(
                (h) => h.seasonId === normSeason || (rawYear ? h.seasonId === rawYear : false)
              );
            if (!hasSeason) return false;
          }
          return Boolean(asset.url && !asset.url.startsWith('blob:'));
        })
        .sort((a, b) => String(b.uploadedAt || '').localeCompare(String(a.uploadedAt || '')));

      res.json({ ok: true, assets: filtered });
    } catch {
      res.status(500).json({ error: 'تعذر جلب مكتبة الوسائط.' });
    }
  });

  app.post('/api/media/assets', async (req, res) => {
    try {
      const caller = await resolveCallerContext(req, store, verifyAdmin);
      if (!caller) {
        res.status(401).json({ error: 'يتطلب توثيق بيانات الملف مصادقة.' });
        return;
      }

      const metadata = req.body as MediaAssetMetadata | undefined;
      if (!metadata || !metadata.id || !metadata.url) {
        res.status(400).json({ error: 'بيانات تعريف الملف غير مكتملة.' });
        return;
      }

      if (caller.kind !== 'admin' && metadata.storagePath?.startsWith('uploads/media/')) {
        res.status(403).json({ error: 'توثيق الوسائط العامة متاح للإدارة فقط.' });
        return;
      }

      const cleanId = String(metadata.id).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128);
      await store.setDoc('mediaAssets', cleanId, stripUndefinedDeep({ ...metadata, id: cleanId }), {
        merge: true,
      });
      res.json({ ok: true, asset: { ...metadata, id: cleanId } });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر حفظ سجل الملف.' });
    }
  });

  app.post('/api/media/assets/:id/reuse', async (req, res) => {
    const authCheck = await verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin) {
      res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }

    const assetId = String(req.params.id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128);
    if (!assetId) {
      res.status(400).json({ error: 'معرف الملف غير صالح.' });
      return;
    }

    try {
      const existing = await store.getDoc<MediaAssetMetadata>('mediaAssets', assetId);
      if (!existing) {
        res.status(404).json({ error: 'الملف المطلوب إعادة استخدامه غير موجود.' });
        return;
      }

      const { linkedRecordId, seasonId, seasonName, note } = req.body || {};
      const cleanSeasonId = seasonId ? normalizeHijriSeasonKey(String(seasonId)) : undefined;
      const yr = cleanSeasonId ? extractSeasonYearNum(cleanSeasonId) : '';
      const nowIso = new Date().toISOString();

      const historyEvent: MediaSeasonLinkEvent = {
        seasonId: cleanSeasonId || 'global',
        seasonName: seasonName || (yr ? `حج ${yr}هـ` : undefined),
        recordId: linkedRecordId,
        action: 'reused',
        timestamp: nowIso,
        note: note || 'إعادة استخدام نفس الملف الموثق دون تكرار مساحة التخزين',
      };

      const nextLinkedSeasons = Array.from(
        new Set([...(existing.linkedSeasonIds || []), ...(cleanSeasonId ? [cleanSeasonId] : [])])
      );
      const nextLinkedRecords = Array.from(
        new Set([...(existing.linkedRecordIds || []), ...(linkedRecordId ? [String(linkedRecordId)] : [])])
      );
      const updated: MediaAssetMetadata = {
        ...existing,
        id: assetId,
        linkedSeasonIds: nextLinkedSeasons,
        linkedRecordIds: nextLinkedRecords,
        seasonLinksHistory: [historyEvent, ...(existing.seasonLinksHistory || [])].slice(0, 40),
        uploadPolicy:
          existing.uploadPolicy === 'new_file' && nextLinkedSeasons.length > 1
            ? 'reused_existing'
            : existing.uploadPolicy || 'reused_existing',
        retentionPolicy: {
          preserveInArchive: true,
          status: 'active',
          lastReferencedAt: nowIso,
          retentionMinDays: existing.retentionPolicy?.retentionMinDays ?? 365,
        },
      };

      await store.setDoc('mediaAssets', assetId, stripUndefinedDeep(updated), { merge: true });
      res.json({ ok: true, asset: updated });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر إعادة استخدام الملف.' });
    }
  });

  app.post('/api/media/unlink', async (req, res) => {
    const authCheck = await verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin) {
      res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }

    try {
      const { mediaUrlOrAssetId, linkedRecordId, seasonId } = req.body || {};
      const cleanTarget = String(mediaUrlOrAssetId || '').trim();
      if (!cleanTarget || cleanTarget.startsWith('data:')) {
        res.json({ ok: true, deletedPhysically: false, reason: 'invalid_url' });
        return;
      }

      const [assets, seasons] = await Promise.all([
        store.listCollection<MediaAssetMetadata>('mediaAssets'),
        store.listCollection<HajjSeason>('seasons'),
      ]);

      const asset = assets.find(
        (d) => d.id === cleanTarget || d.url === cleanTarget || d.thumbnailUrl === cleanTarget
      );
      if (!asset) {
        res.json({ ok: true, deletedPhysically: false, reason: 'asset_not_indexed' });
        return;
      }

      const remainingLinks = (asset.linkedRecordIds || []).filter((id) => id !== linkedRecordId);
      const nowIso = new Date().toISOString();
      const normSeason = seasonId ? normalizeHijriSeasonKey(String(seasonId)) : undefined;

      const protectedSeasonIds = new Set<string>();
      const protectedMediaAssetIds = new Set<string>();
      for (const s of seasons) {
        if (s.protectArchivedMedia || s.status === 'archived' || s.status === 'active') {
          protectedSeasonIds.add(normalizeHijriSeasonKey(s.id || s.hijriYear));
          if (Array.isArray(s.linkedMediaAssetIds)) {
            s.linkedMediaAssetIds.forEach((mid: string) => protectedMediaAssetIds.add(mid));
          }
        }
      }

      const hasOtherProtectedSeason = (asset.linkedSeasonIds || []).some((sid) => {
        const nSid = normalizeHijriSeasonKey(sid);
        if (normSeason && nSid === normSeason && remainingLinks.length === 0) {
          return protectedMediaAssetIds.has(asset.id);
        }
        return protectedSeasonIds.has(nSid);
      });

      if (remainingLinks.length > 0 || protectedMediaAssetIds.has(asset.id) || hasOtherProtectedSeason) {
        const historyEntry: MediaSeasonLinkEvent = {
          seasonId: normSeason || 'global',
          recordId: linkedRecordId,
          action: 'unlinked',
          timestamp: nowIso,
          note: 'فك ارتباط الملف من السجل الحالي',
        };
        await store.setDoc(
          'mediaAssets',
          asset.id,
          stripUndefinedDeep({
            linkedRecordIds: remainingLinks,
            seasonLinksHistory: [historyEntry, ...(asset.seasonLinksHistory || [])].slice(0, 40),
            retentionPolicy: {
              preserveInArchive: true,
              status: remainingLinks.length > 0 ? 'active' : 'archived_protected',
              lastReferencedAt: asset.retentionPolicy?.lastReferencedAt || nowIso,
              ...(remainingLinks.length === 0 ? { unlinkedAt: nowIso } : {}),
              retentionMinDays: asset.retentionPolicy?.retentionMinDays ?? 365,
            },
          }),
          { merge: true }
        );
        res.json({
          ok: true,
          deletedPhysically: false,
          reason:
            remainingLinks.length > 0 ? 'still_linked_to_other_records' : 'protected_by_season_archive_policy',
        });
        return;
      }

      for (const p of [asset.storagePath, asset.thumbnailStoragePath]) {
        if (!p) continue;
        const priv = safeNormalizePrivateKey(p);
        if (priv) {
          await mediaStore.deleteObject(priv.safeRelPath);
          continue;
        }
        const pub = safeNormalizePublicKey(p);
        if (pub) {
          await mediaStore.deleteObject(pub.objectKey);
        }
      }
      await store.deleteDoc('mediaAssets', asset.id);
      res.json({ ok: true, deletedPhysically: true, reason: 'no_links_and_retention_cleared' });
    } catch {
      res.status(500).json({ ok: false, deletedPhysically: false, reason: 'error' });
    }
  });

  app.post('/api/media/delete', async (req, res) => {
    try {
      const authCheck = await verifyAdmin(req);
      if (!authCheck.authorized || !authCheck.admin) {
        auditSafe({
          admin: null,
          category: 'الأمان والمصادقة',
          action: 'رفض محاولة حذف ملف وسائط بدون مصادقة إدارية',
          target: String(req.body?.storagePath || '/api/media/delete'),
          result: 'مرفوض أمنياً',
        });
        res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح بحذف ملفات الوسائط.' });
        return;
      }

      const { storagePath } = req.body || {};
      if (!storagePath || typeof storagePath !== 'string') {
        res.status(400).json({ error: 'مسار الملف مطلوب.' });
        return;
      }

      const priv = safeNormalizePrivateKey(storagePath);
      if (priv) {
        await mediaStore.deleteObject(priv.safeRelPath);
        auditSafe({
          admin: authCheck.admin,
          category: 'المشرفين والإعدادات',
          action: 'حذف ملف وسائط خاص من الخادم',
          target: priv.safeRelPath,
          result: 'نجاح',
        });
        res.json({ deleted: true, storageMode: mediaStore.mode });
        return;
      }

      const pub = safeNormalizePublicKey(storagePath);
      if (!pub) {
        res.status(400).json({ error: 'مسار الملف غير صالح.' });
        return;
      }
      await mediaStore.deleteObject(pub.objectKey);
      auditSafe({
        admin: authCheck.admin,
        category: 'المشرفين والإعدادات',
        action: 'حذف ملف وسائط مادي من الخادم',
        target: pub.baseName,
        result: 'نجاح',
      });
      res.json({ deleted: true, storageMode: mediaStore.mode });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر حذف الملف القديم.' });
    }
  });

  app.post('/api/media/cleanup-audit', async (req, res) => {
    const authCheck = await verifyAdmin(req);
    if (!authCheck.authorized || !authCheck.admin) {
      res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
      return;
    }
    if (authCheck.admin.adminRole !== 'الإدارة العامة') {
      res.status(403).json({ error: 'مراجعة وتنظيف مكتبة الوسائط متاح للإدارة العامة فقط.' });
      return;
    }

    try {
      const [pkgs, anns, pilgrims, assets, seasons] = await Promise.all([
        store.listCollection<Record<string, any>>('packages'),
        store.listCollection<Record<string, any>>('announcements'),
        store.listCollection<Record<string, any>>('pilgrims'),
        store.listCollection<MediaAssetMetadata>('mediaAssets'),
        store.listCollection<HajjSeason>('seasons'),
      ]);

      const referencedUrls = new Set<string>();
      for (const colRows of [pkgs, anns, pilgrims]) {
        for (const row of colRows) {
          for (const val of Object.values(row || {})) {
            if (typeof val === 'string' && (val.startsWith('http') || val.startsWith('/uploads/media/') || val.startsWith('/api/media/'))) {
              referencedUrls.add(val.trim());
            }
          }
        }
      }

      const protectedSeasonIds = new Set<string>();
      const protectedAssetIds = new Set<string>();
      for (const s of seasons) {
        if (s.protectArchivedMedia || s.status === 'archived' || s.status === 'active') {
          protectedSeasonIds.add(normalizeHijriSeasonKey(s.id || s.hijriYear));
          if (Array.isArray(s.linkedMediaAssetIds)) {
            s.linkedMediaAssetIds.forEach((id: string) => protectedAssetIds.add(id));
          }
        }
      }

      let orphansDeleted = 0;
      let protectedArchivedCount = 0;
      let bytesSavedEstimate = 0;

      for (const asset of assets) {
        const isReferenced =
          referencedUrls.has(asset.url) ||
          (asset.thumbnailUrl && referencedUrls.has(asset.thumbnailUrl)) ||
          (asset.linkedRecordIds || []).length > 0;
        if (isReferenced) continue;

        const isProtected =
          protectedAssetIds.has(asset.id) ||
          (asset.linkedSeasonIds || []).some((sid) => protectedSeasonIds.has(normalizeHijriSeasonKey(sid)));
        if (isProtected && asset.retentionPolicy?.preserveInArchive !== false) {
          protectedArchivedCount++;
          continue;
        }

        for (const p of [asset.storagePath, asset.thumbnailStoragePath]) {
          if (!p) continue;
          const priv = safeNormalizePrivateKey(p);
          if (priv) {
            await mediaStore.deleteObject(priv.safeRelPath);
            continue;
          }
          const pub = safeNormalizePublicKey(p);
          if (pub) {
            await mediaStore.deleteObject(pub.objectKey);
          }
        }
        await store.deleteDoc('mediaAssets', asset.id);
        orphansDeleted++;
        bytesSavedEstimate += Number(asset.compressedSizeBytes || 0);
      }

      res.json({
        ok: true,
        storageMode: mediaStore.mode,
        totalAssetsScanned: assets.length,
        orphansDeleted,
        protectedArchivedCount,
        base64MigratedCount: 0,
        bytesSavedEstimate,
      });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر تنفيذ تدقيق الوسائط.' });
    }
  });
}

// Re-export helpers for direct unit testing if needed
export { resolvePrivateStorageDiskPath, resolvePublicStorageDiskPath };
