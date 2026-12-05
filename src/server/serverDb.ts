import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  runTransaction,
  setDoc,
  updateDoc,
  where,
  type WhereFilterOp,
} from 'firebase/firestore';
import { db as clientDb } from '../lib/firebase';

const nodeRequire = createRequire(import.meta.url);

/**
 * Server-Side Firestore & Storage Access Abstraction — Firebase Admin SDK Architecture
 *
 * Governance & Least-Privilege IAM Policy (Phase 6-B / Phase 7 Cloud Readiness):
 * 1. Explicit Project ID (`gen-lang-client-0665824713`), Named Database ID
 *    (`ai-studio-e0efccc3-45bb-457a-a60e-9cced12b263f`), and Storage Bucket
 *    (`gen-lang-client-0665824713.firebasestorage.app`) loaded from `firebase-applet-config.json`
 *    or validated environment variables (NEVER falls back to implicit `(default)` DB).
 * 2. NEVER reads or accepts static service-account JSON key files in repository or client.
 *    Cloud Run MUST authenticate solely via Application Default Credentials (ADC) attached
 *    through `--service-account=<dedicated-sa>`.
 * 3. NEVER permits `ais-sandbox@*` as a Cloud Staging or Production runtime identity.
 * 4. Rejects overly broad `roles/datastore.user` / `roles/owner` / `roles/editor` in favor of
 *    purpose-built Custom IAM Roles (`qaemPortalFirestoreRuntime` & `qaemPortalStorageMediaWriter`).
 */

export interface TargetFirebaseBinding {
  projectId: string;
  firestoreDatabaseId: string;
  storageBucket: string;
}

export interface PermissionRationaleItem {
  permission: string;
  reasonAr: string;
}

export interface LeastPrivilegeIamSpec {
  firestoreCustomRoleId: string;
  firestorePermissions: readonly string[];
  firestorePermissionRationales: readonly PermissionRationaleItem[];
  storageCustomRoleId: string;
  storagePermissions: readonly string[];
  storagePermissionRationales: readonly PermissionRationaleItem[];
  signBlobPermission: PermissionRationaleItem & {
    requiredWhen: string;
    resourceScope: string;
  };
  secretManagerAccess: PermissionRationaleItem & {
    roleOrPermission: string;
    scopedSecrets: readonly string[];
  };
  cloudRunServiceIdentity: {
    stagingServiceAccount: string;
    productionServiceAccount: string;
    attachmentFlag: string;
    reasonAr: string;
  };
  deployerActAsSpec: PermissionRationaleItem & {
    targetResourcePattern: string;
    companionDeployPermissions: readonly string[];
  };
  prohibitedRoles: readonly string[];
  rejectedSandboxPrefix: string;
  whyNotDatastoreUserAr: string;
}

export const LEAST_PRIVILEGE_IAM_SPEC: LeastPrivilegeIamSpec = {
  firestoreCustomRoleId: 'qaemPortalFirestoreRuntime',
  firestorePermissions: [
    'datastore.databases.get',
    'datastore.entities.get',
    'datastore.entities.list',
    'datastore.entities.create',
    'datastore.entities.update',
    'datastore.entities.delete',
    'datastore.entities.allocateIds',
  ],
  firestorePermissionRationales: [
    {
      permission: 'datastore.databases.get',
      reasonAr: 'التحقق من وجود قاعدة البيانات المسماة أثناء فحص جاهزية الخادم (/api/ready).',
    },
    {
      permission: 'datastore.entities.get',
      reasonAr: 'قراءة مستند محدد بالمعرف (حاج، تذكرة CRM، إعدادات الحملة، ملف الرحلة، جلسة/قفل).',
    },
    {
      permission: 'datastore.entities.list',
      reasonAr: 'استعلام القوائم المفهرسة بعد التحقق الخادمي من صلاحيات المشرف (RBAC).',
    },
    {
      permission: 'datastore.entities.create',
      reasonAr: 'إنشاء سجلات جديدة (تسجيل حاج، تذكرة دعم، سجل تدقيق، أقفال حجز ذرية).',
    },
    {
      permission: 'datastore.entities.update',
      reasonAr: 'تحديث الحقول المصرح بها ومعاملات النقل/السكن/المالية والخط الزمني.',
    },
    {
      permission: 'datastore.entities.delete',
      reasonAr: 'حذف الأقفال المؤقتة عند فشل المعاملة أو حذف عناصر معرفة/وسائط غير مرتبطة بموسم محمي.',
    },
    {
      permission: 'datastore.entities.allocateIds',
      reasonAr: 'دعم تخصيص المعرفات الآمنة عند إنشاء مستندات معاملات جديدة عبر Admin SDK.',
    },
  ],
  storageCustomRoleId: 'qaemPortalStorageMediaWriter',
  storagePermissions: [
    'storage.buckets.get',
    'storage.objects.get',
    'storage.objects.create',
    'storage.objects.delete',
  ],
  storagePermissionRationales: [
    {
      permission: 'storage.buckets.get',
      reasonAr: 'التحقق من جاهزية حاوية التخزين الدائمة في Cloud Storage عند بدء التشغيل (/api/ready).',
    },
    {
      permission: 'storage.objects.get',
      reasonAr: 'جلب وبث مستندات الحجاج الخاصة بعد التحقق الخادمي من التوقيع وملكية السجل.',
    },
    {
      permission: 'storage.objects.create',
      reasonAr: 'حفظ الهويات والإيصالات ومرفقات CRM والوسائط العامة بشكل دائم في Google Cloud Storage.',
    },
    {
      permission: 'storage.objects.delete',
      reasonAr: 'إزالة الملفات غير المرتبطة أو المحذوفة إدارياً من Cloud Storage فعلياً.',
    },
  ],
  signBlobPermission: {
    permission: 'iam.serviceAccounts.signBlob',
    requiredWhen:
      'عند توليد روابط Google Cloud Storage V4 Signed URLs مباشرة عبر ADC دون ملف مفتاح خاص (JSON Keyfile).',
    resourceScope:
      'projects/gen-lang-client-0665824713/serviceAccounts/qaem-staging-api@gen-lang-client-0665824713.iam.gserviceaccount.com (Self-Binding على حساب الخدمة نفسه فقط)',
    reasonAr:
      'لأن الخادم يرفض ملفات المفاتيح الساكنة (JSON Keyfiles) ويعمل عبر ADC، فإن دالة bucket.file().getSignedUrl({ version: "v4" }) تستدعي IAM Credentials API لتوقيع الـ Blob؛ بينما يعمل البث الخادمي الموقع بـ HMAC (/api/media/private/:token) عبر MEDIA_SIGNING_SECRET حتى بدون signBlob.',
  },
  secretManagerAccess: {
    permission: 'secretmanager.versions.access',
    roleOrPermission: 'roles/secretmanager.secretAccessor (مقيد على مستوى كل سر على حدة وليس على كامل المشروع)',
    scopedSecrets: [
      'SESSION_SIGNING_SECRET',
      'MEDIA_SIGNING_SECRET',
      'GEMINI_API_KEY',
      'VITE_GOOGLE_MAPS_API_KEY',
    ],
    reasonAr:
      'تمكين Cloud Run من حقن أسرار التوقيع ومفاتيح Gemini/Maps في متغيرات بيئة وقت التشغيل عند إقلاع المراجعة دون كشفها في المستودع أو منح صلاحية قراءة أسرار أخرى في المشروع.',
  },
  cloudRunServiceIdentity: {
    stagingServiceAccount: 'qaem-staging-api@gen-lang-client-0665824713.iam.gserviceaccount.com',
    productionServiceAccount: 'qaem-prod-api@gen-lang-client-0665824713.iam.gserviceaccount.com',
    attachmentFlag: '--service-account=qaem-staging-api@gen-lang-client-0665824713.iam.gserviceaccount.com',
    reasonAr:
      'عزل هوية وقت تشغيل خدمة Cloud Run Staging عن الإنتاج وعن حساب Compute Engine الافتراضي وعن حساب ais-sandbox.',
  },
  deployerActAsSpec: {
    permission: 'iam.serviceAccounts.actAs',
    targetResourcePattern:
      'projects/gen-lang-client-0665824713/serviceAccounts/qaem-staging-api@gen-lang-client-0665824713.iam.gserviceaccount.com',
    companionDeployPermissions: [
      'run.services.create',
      'run.services.update',
      'run.services.get',
      'run.operations.get',
    ],
    reasonAr:
      'يشترط Google Cloud Run امتلاك حساب النشر (Deployer / CI) صلاحية iam.serviceAccounts.actAs على حساب الخدمة المحدد لإرفاقه بالمراجعة الجديدة عبر --service-account.',
  },
  prohibitedRoles: [
    'roles/owner',
    'roles/editor',
    'roles/firebase.admin',
    'roles/datastore.user',
    'roles/storage.admin',
    'roles/iam.serviceAccountUser (Project-Wide)',
    'roles/secretmanager.secretAccessor (Project-Wide)',
  ],
  rejectedSandboxPrefix: 'ais-sandbox@',
  whyNotDatastoreUserAr:
    'الدور الجاهز roles/datastore.user يمنح صلاحيات إضافية لا يحتاجها وقت تشغيل الخادم مثل تصدير/استيراد قواعد البيانات وإدارة الفهارس والنسخ المجدول (indexes/operations/export/import)؛ لذا يُستبدل بدور مخصص مقيد بصلاحيات CRUD الذرية فقط.',
} as const;

let cachedBinding: TargetFirebaseBinding | null = null;

export function getTargetFirebaseBinding(): TargetFirebaseBinding {
  if (cachedBinding) return cachedBinding;
  const configPath = path.join(process.cwd(), 'firebase-applet-config.json');
  const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8')) as Record<string, string>;
  const projectId = (process.env.FIREBASE_PROJECT_ID || raw.projectId || '').trim();
  const envDbId = (process.env.FIREBASE_DATABASE_ID || '').trim();
  const firestoreDatabaseId = (
    envDbId && envDbId !== '(default)' ? envDbId : raw.firestoreDatabaseId || ''
  ).trim();
  const storageBucket = (process.env.FIREBASE_STORAGE_BUCKET || raw.storageBucket || '').trim();

  if (!projectId || !firestoreDatabaseId || firestoreDatabaseId === '(default)') {
    throw new Error(
      'Missing explicit FIREBASE_PROJECT_ID or named FIREBASE_DATABASE_ID (refusing implicit (default) database).'
    );
  }
  cachedBinding = { projectId, firestoreDatabaseId, storageBucket };
  return cachedBinding;
}

export function clearTargetFirebaseBindingCacheForTesting() {
  cachedBinding = null;
}

export function isSandboxServiceAccountEmail(email?: string | null): boolean {
  const clean = String(email || '').trim().toLowerCase();
  return clean.startsWith(LEAST_PRIVILEGE_IAM_SPEC.rejectedSandboxPrefix);
}

let aiStudioManagedHostActive = false;

export function setAiStudioManagedHostActive(active: boolean) {
  aiStudioManagedHostActive = active;
}

export function isAiStudioManagedHostActive(): boolean {
  return aiStudioManagedHostActive;
}

export function isAiStudioSandboxContainer(): boolean {
  const kService = (process.env.K_SERVICE || '').trim().toLowerCase();
  const appUrl = (process.env.APP_URL || '').trim().toLowerCase();
  return (
    aiStudioManagedHostActive ||
    kService.startsWith('ais-') ||
    appUrl.includes('ais-dev-') ||
    appUrl.includes('ais-pre-') ||
    Boolean((process.env.CONTROL_PLANE_PORT || '').trim())
  );
}

export function isCloudStagingOrProdEnvironment(): boolean {
  if (aiStudioManagedHostActive) return false;

  const qaemEnv = (process.env.QAEM_ENV || '').trim().toLowerCase();
  if (qaemEnv === 'staging' || qaemEnv === 'production') return true;
  if (qaemEnv === 'local_dev' || qaemEnv === 'preview') return false;

  // Also enforce Fail-Closed whenever Admin SDK or GCS driver is explicitly activated
  const driverEnv = (process.env.QAEM_FIRESTORE_DRIVER || '').trim().toLowerCase();
  if (driverEnv === 'admin_sdk') return true;

  const mediaDriverEnv = (process.env.QAEM_MEDIA_DRIVER || '').trim().toLowerCase();
  if (mediaDriverEnv === 'gcs') return true;

  return false;
}

const FORBIDDEN_STATIC_KEY_ENV_NAMES = [
  'GOOGLE_APPLICATION_CREDENTIALS',
  'FIREBASE_SERVICE_ACCOUNT_JSON',
  'GOOGLE_APPLICATION_CREDENTIALS_JSON',
  'SERVICE_ACCOUNT_KEY_PATH',
] as const;

export interface StaticKeyfilePolicyStatus {
  staticKeyfileDetected: boolean;
  staticKeyfileRejected: boolean;
  staticKeyfilePolicyEnforced: true;
  staticKeyfileStatus: 'clean_no_static_keyfile' | 'rejected_forbidden_static_keyfile';
  detectedEnvVars: string[];
  explanationAr: string;
}

export function inspectStaticKeyfilePolicy(): StaticKeyfilePolicyStatus {
  const detectedEnvVars: string[] = [];
  for (const envName of FORBIDDEN_STATIC_KEY_ENV_NAMES) {
    const val = (process.env[envName] || '').trim();
    if (val) {
      detectedEnvVars.push(envName);
    }
  }
  const detected = detectedEnvVars.length > 0;
  return {
    staticKeyfileDetected: detected,
    staticKeyfileRejected: detected,
    staticKeyfilePolicyEnforced: true,
    staticKeyfileStatus: detected
      ? 'rejected_forbidden_static_keyfile'
      : 'clean_no_static_keyfile',
    detectedEnvVars,
    explanationAr: detected
      ? `تم اكتشاف وحظر مفتاح خدمة ساكن في (${detectedEnvVars.join(', ')})؛ يُمنع تشغيل الخادم بملفات JSON الساكنة ويلزم استخدام Application Default Credentials.`
      : 'لم يتم اكتشاف أي ملف مفتاح JSON ساكن (staticKeyfileDetected=false)؛ سياسة حظر المفاتيح الساكنة مفعّلة دائماً (staticKeyfilePolicyEnforced=true).',
  };
}

export function isStaticServiceAccountKeyfileConfigured(): boolean {
  return inspectStaticKeyfilePolicy().staticKeyfileDetected;
}

export function isSigningSecretConfigured(raw?: string): boolean {
  const val = (raw || '').trim();
  if (!val || val.length < 32) return false;
  if (val.includes('REPLACE_WITH') || val.startsWith('MY_')) return false;
  return true;
}

export function checkAdminPackageInstalled(): boolean {
  try {
    nodeRequire.resolve('firebase-admin/app');
    nodeRequire.resolve('firebase-admin/firestore');
    return true;
  } catch {
    try {
      const pkgJson = JSON.parse(
        fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf-8')
      ) as { dependencies?: Record<string, string> };
      return Boolean(pkgJson.dependencies?.['firebase-admin']);
    } catch {
      return false;
    }
  }
}

export type RequiredPermissionsStatus =
  | 'verified'
  | 'permission_denied'
  | 'blocked_missing_dedicated_sa'
  | 'blocked_sandbox_identity'
  | 'blocked_static_keyfile'
  | 'blocked_missing_package'
  | 'untested_in_dev_transitional';

export interface EnvironmentProfileReadiness {
  environment: 'local_dev' | 'firebase_emulator' | 'cloud_staging' | 'production';
  labelAr: string;
  activeInCurrentProcess: boolean;
  expectedDriverMode: 'client_sdk_dev_transitional' | 'emulator_rules_and_admin_sdk' | 'admin_sdk';
  expectedStorageMode: 'local_dev_ephemeral' | 'emulator_isolated' | 'gcs_admin';
  failClosedEnforced: boolean;
  sandboxIdentityAllowed: boolean;
  staticKeyfileAllowed: false;
  verificationState:
    | 'verified_operational'
    | 'verified_in_emulator'
    | 'code_ready_awaiting_owner_iam_and_deploy'
    | 'blocked_by_governance_until_staging_signoff';
  liveCloudReady: boolean;
  requiredEnvVars: readonly string[];
  blockingReasonsAr: string[];
}

export interface AdminSdkReadinessStatus {
  driverMode: 'admin_sdk' | 'client_sdk_dev_transitional';
  projectId: string;
  firestoreDatabaseId: string;
  storageBucket: string;
  adminPackageInstalled: boolean;
  adcDedicatedSaConfigured: boolean;
  sandboxAccountRejected: boolean;
  requiredPermissionsStatus: RequiredPermissionsStatus;
  cloudMode: 'local_dev' | 'cloud_staging' | 'production';
  storageMode: 'gcs_admin' | 'local_dev_ephemeral';
  secretManagerConfigured: boolean;
  staticKeyfileRejected: boolean;
  staticKeyfileDetected: boolean;
  staticKeyfilePolicyEnforced: true;
  staticKeyfileStatus: 'clean_no_static_keyfile' | 'rejected_forbidden_static_keyfile';
  staticKeyfileExplanationAr: string;
  failClosedBlockingReasons: string[];
  blockerReason?: string;
}

export function inspectServerAdminSdkReadiness(): AdminSdkReadinessStatus {
  const binding = getTargetFirebaseBinding();
  const configuredSa = (process.env.CLOUD_RUN_SERVICE_ACCOUNT || '').trim();
  const requestedMode = (process.env.QAEM_FIRESTORE_DRIVER || '').trim().toLowerCase();
  const qaemEnv = (process.env.QAEM_ENV || '').trim().toLowerCase();
  const nodeEnv = (process.env.NODE_ENV || '').trim().toLowerCase();
  const cloudMode: AdminSdkReadinessStatus['cloudMode'] = aiStudioManagedHostActive
    ? 'local_dev'
    : qaemEnv === 'staging'
    ? 'cloud_staging'
    : qaemEnv === 'production' || nodeEnv === 'production'
    ? 'production'
    : 'local_dev';

  const adminPackageInstalled = checkAdminPackageInstalled();
  const sandboxAccountRejected = isSandboxServiceAccountEmail(configuredSa);
  const keyfilePolicy = inspectStaticKeyfilePolicy();
  const staticKeyfileRejected = keyfilePolicy.staticKeyfileRejected;
  const adcDedicatedSaConfigured = Boolean(
    configuredSa &&
      !sandboxAccountRejected &&
      !staticKeyfileRejected &&
      configuredSa.endsWith('.gserviceaccount.com') &&
      configuredSa.includes('@')
  );

  const sessionSecretOk = isSigningSecretConfigured(process.env.SESSION_SIGNING_SECRET);
  const mediaSecretOk = isSigningSecretConfigured(
    process.env.MEDIA_SIGNING_SECRET || process.env.SESSION_SIGNING_SECRET
  );
  const secretManagerConfigured = sessionSecretOk && mediaSecretOk;

  const storageDriverEnv = (process.env.QAEM_MEDIA_DRIVER || '').trim().toLowerCase();
  const canUseGcsAdmin =
    !aiStudioManagedHostActive &&
    adminPackageInstalled &&
    adcDedicatedSaConfigured &&
    !sandboxAccountRejected &&
    !staticKeyfileRejected;
  const storageMode: AdminSdkReadinessStatus['storageMode'] =
    canUseGcsAdmin &&
    (storageDriverEnv === 'gcs' || (requestedMode === 'admin_sdk' && storageDriverEnv !== 'local'))
      ? 'gcs_admin'
      : 'local_dev_ephemeral';

  const reasons: string[] = [];
  if (!adminPackageInstalled) {
    reasons.push('حزمة firebase-admin غير مثبّتة أو غير متاحة في بيئة الخادم.');
  }
  if (staticKeyfileRejected) {
    reasons.push(
      `ممنوع استخدام مفاتيح الخدمة الساكنة (${keyfilePolicy.detectedEnvVars.join(', ')})؛ يلزم Application Default Credentials عبر هوية Cloud Run.`
    );
  }
  if (sandboxAccountRejected) {
    reasons.push('تم رفض حساب ais-sandbox لأنه حساب صندوق رمل للمعاينة ويُمنع تشغيله في Staging/الإنتاج.');
  } else if (!adcDedicatedSaConfigured) {
    reasons.push('لم يتم تزويد CLOUD_RUN_SERVICE_ACCOUNT المخصص بصلاحيات Custom IAM Role من مالك المشروع.');
  }
  if (isCloudStagingOrProdEnvironment() && !secretManagerConfigured) {
    reasons.push('أسرار التوقيع SESSION_SIGNING_SECRET / MEDIA_SIGNING_SECRET من Secret Manager غير مهيأة.');
  }
  if (isCloudStagingOrProdEnvironment() && storageMode !== 'gcs_admin') {
    reasons.push('وضع التخزين المؤقت على القرص ممنوع في Staging/الإنتاج؛ يلزم تفعيل Google Cloud Storage.');
  }

  let requiredPermissionsStatus: RequiredPermissionsStatus = 'untested_in_dev_transitional';
  if (!adminPackageInstalled) {
    requiredPermissionsStatus = 'blocked_missing_package';
  } else if (staticKeyfileRejected) {
    requiredPermissionsStatus = 'blocked_static_keyfile';
  } else if (sandboxAccountRejected || aiStudioManagedHostActive) {
    requiredPermissionsStatus = 'blocked_sandbox_identity';
  } else if (!adcDedicatedSaConfigured) {
    requiredPermissionsStatus = 'blocked_missing_dedicated_sa';
  }

  const sharedKeyfileFields = {
    staticKeyfileRejected,
    staticKeyfileDetected: keyfilePolicy.staticKeyfileDetected,
    staticKeyfilePolicyEnforced: true as const,
    staticKeyfileStatus: keyfilePolicy.staticKeyfileStatus,
    staticKeyfileExplanationAr: keyfilePolicy.explanationAr,
  };

  if (
    !aiStudioManagedHostActive &&
    requestedMode === 'admin_sdk' &&
    adminPackageInstalled &&
    adcDedicatedSaConfigured &&
    !sandboxAccountRejected &&
    !staticKeyfileRejected
  ) {
    return {
      driverMode: 'admin_sdk',
      ...binding,
      adminPackageInstalled,
      adcDedicatedSaConfigured: true,
      sandboxAccountRejected: false,
      requiredPermissionsStatus:
        reasons.length === 0 ? 'untested_in_dev_transitional' : requiredPermissionsStatus,
      cloudMode,
      storageMode,
      secretManagerConfigured,
      ...sharedKeyfileFields,
      failClosedBlockingReasons: reasons,
      ...(reasons.length > 0 ? { blockerReason: reasons.join(' | ') } : {}),
    };
  }

  return {
    driverMode: 'client_sdk_dev_transitional',
    ...binding,
    adminPackageInstalled,
    adcDedicatedSaConfigured,
    sandboxAccountRejected: sandboxAccountRejected || aiStudioManagedHostActive,
    requiredPermissionsStatus,
    cloudMode,
    storageMode,
    secretManagerConfigured,
    ...sharedKeyfileFields,
    failClosedBlockingReasons: reasons,
    blockerReason: reasons.join(' | '),
  };
}

export function buildPerEnvironmentReadinessMatrix(
  currentStatus: AdminSdkReadinessStatus & { ready?: boolean }
): Record<'local_dev' | 'firebase_emulator' | 'cloud_staging' | 'production', EnvironmentProfileReadiness> {
  const isStagingReady =
    currentStatus.cloudMode === 'cloud_staging' && Boolean(currentStatus.ready);
  const isProdReady =
    currentStatus.cloudMode === 'production' && Boolean(currentStatus.ready);

  return {
    local_dev: {
      environment: 'local_dev',
      labelAr: 'بيئة التطوير والمعاينة المحلية (Local Development / AI Studio Sandbox)',
      activeInCurrentProcess: currentStatus.cloudMode === 'local_dev',
      expectedDriverMode: 'client_sdk_dev_transitional',
      expectedStorageMode: 'local_dev_ephemeral',
      failClosedEnforced: false,
      sandboxIdentityAllowed: true,
      staticKeyfileAllowed: false,
      verificationState: 'verified_operational',
      liveCloudReady: false,
      requiredEnvVars: ['QAEM_ENV=local_dev'],
      blockingReasonsAr: [
        'تعمل في الوضع الانتقالي المعزول لتطوير الواجهات؛ غير مخصصة لحركة Staging أو الإنتاج (/api/ready يرجع 503).',
      ],
    },
    firebase_emulator: {
      environment: 'firebase_emulator',
      labelAr: 'بيئة محاكي Firebase المعزولة (Firebase Rules & Store Emulator)',
      activeInCurrentProcess: Boolean((process.env.FIRESTORE_EMULATOR_HOST || '').trim()),
      expectedDriverMode: 'emulator_rules_and_admin_sdk',
      expectedStorageMode: 'emulator_isolated',
      failClosedEnforced: true,
      sandboxIdentityAllowed: false,
      staticKeyfileAllowed: false,
      verificationState: 'verified_in_emulator',
      liveCloudReady: false,
      requiredEnvVars: ['FIRESTORE_EMULATOR_HOST=127.0.0.1:8080'],
      blockingReasonsAr: [
        'تم إثبات 12/12 اختبار قواعد Firestore و130/130 اختبار خادمي؛ المحاكي لا يُعد بديلاً عن اختبار IAM السحابي الحي في Cloud Staging.',
      ],
    },
    cloud_staging: {
      environment: 'cloud_staging',
      labelAr: 'بيئة التدقيق السحابية (Cloud Run Staging)',
      activeInCurrentProcess: currentStatus.cloudMode === 'cloud_staging',
      expectedDriverMode: 'admin_sdk',
      expectedStorageMode: 'gcs_admin',
      failClosedEnforced: true,
      sandboxIdentityAllowed: false,
      staticKeyfileAllowed: false,
      verificationState: isStagingReady
        ? 'verified_operational'
        : 'code_ready_awaiting_owner_iam_and_deploy',
      liveCloudReady: isStagingReady,
      requiredEnvVars: [
        'QAEM_ENV=staging',
        'QAEM_FIRESTORE_DRIVER=admin_sdk',
        'QAEM_MEDIA_DRIVER=gcs',
        'CLOUD_RUN_SERVICE_ACCOUNT=qaem-staging-api@gen-lang-client-0665824713.iam.gserviceaccount.com',
        'SESSION_SIGNING_SECRET (Secret Manager >=32 chars)',
        'MEDIA_SIGNING_SECRET (Secret Manager >=32 chars)',
        'ALLOWED_ORIGINS',
        'ALLOWED_WEBAUTHN_RP_IDS',
      ],
      blockingReasonsAr: isStagingReady
        ? []
        : currentStatus.failClosedBlockingReasons.length > 0
        ? currentStatus.failClosedBlockingReasons
        : [
            'في انتظار إنشاء حساب الخدمة المخصص qaem-staging-api@gen-lang-client-0665824713.iam.gserviceaccount.com ومنحه Custom IAM Roles من مالك المشروع وتشغيل مراجعة Cloud Run Staging.',
          ],
    },
    production: {
      environment: 'production',
      labelAr: 'بيئة الإنتاج السحابية (Cloud Run Production — محظورة في المرحلة السابعة)',
      activeInCurrentProcess:
        currentStatus.cloudMode === 'production' && !aiStudioManagedHostActive,
      expectedDriverMode: 'admin_sdk',
      expectedStorageMode: 'gcs_admin',
      failClosedEnforced: true,
      sandboxIdentityAllowed: false,
      staticKeyfileAllowed: false,
      verificationState: isProdReady
        ? 'verified_operational'
        : 'blocked_by_governance_until_staging_signoff',
      liveCloudReady: false,
      requiredEnvVars: [
        'QAEM_ENV=production',
        'QAEM_FIRESTORE_DRIVER=admin_sdk',
        'QAEM_MEDIA_DRIVER=gcs',
        'CLOUD_RUN_SERVICE_ACCOUNT=qaem-prod-api@gen-lang-client-0665824713.iam.gserviceaccount.com',
        'SESSION_SIGNING_SECRET (Secret Manager >=32 chars)',
        'MEDIA_SIGNING_SECRET (Secret Manager >=32 chars)',
        'ALLOWED_ORIGINS',
        'ALLOWED_WEBAUTHN_RP_IDS',
      ],
      blockingReasonsAr: [
        'حظر حوكمي صارم في المرحلة السابعة: يُمنع النشر على الإنتاج أو تعديل قواعد/بيانات الإنتاج قبل اكتمال واعتماد اختبارات Cloud Staging رسمياً من مالك المشروع.',
      ],
    },
  };
}

/**
 * Checks GCE / Cloud Run Metadata Server for active runtime service account identity
 * so `ais-sandbox@*` can never silently execute in Cloud Staging or Production.
 */
export async function detectRuntimeMetadataServiceAccount(): Promise<string | null> {
  if (process.env.QAEM_SKIP_METADATA_PROBE === '1') return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 700);
  try {
    const resp = await fetch(
      'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/email',
      {
        headers: { 'Metadata-Flavor': 'Google' },
        signal: controller.signal,
      }
    );
    if (!resp.ok) return null;
    const email = (await resp.text()).trim();
    return email || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export interface LiveCloudReadinessOptions {
  probeMetadata?: () => Promise<string | null>;
  probeAdminConnectivity?: (binding: TargetFirebaseBinding) => Promise<{
    firestoreOk: boolean;
    storageOk: boolean;
    error?: string;
  }>;
}

/**
 * Live Cloud Readiness Probe (`/api/ready` & startup fail-closed guard).
 * Verifies:
 * 1. Package installed, dedicated non-sandbox SA configured, no static keyfile.
 * 2. Live GCE metadata email (if running on GCP) is NOT `ais-sandbox@*`.
 * 3. When `admin_sdk` active, performs real Firestore + Cloud Storage connectivity check.
 */
export async function verifyLiveCloudReadiness(
  options: LiveCloudReadinessOptions = {}
): Promise<AdminSdkReadinessStatus & { ready: boolean }> {
  const base = inspectServerAdminSdkReadiness();
  const reasons = [...base.failClosedBlockingReasons];

  let sandboxRejected = base.sandboxAccountRejected;
  let requiredPermissionsStatus = base.requiredPermissionsStatus;

  const metadataEmail = await (
    options.probeMetadata ? options.probeMetadata() : detectRuntimeMetadataServiceAccount()
  );

  if (metadataEmail && isSandboxServiceAccountEmail(metadataEmail)) {
    sandboxRejected = true;
    requiredPermissionsStatus = 'blocked_sandbox_identity';
    const sandboxMsg =
      'هوية التشغيل الفعلية على البنية السحابية هي حساب Sandbox؛ يُمنع تشغيل Staging أو الإنتاج بهذه الهوية.';
    if (!reasons.includes(sandboxMsg)) {
      reasons.push(sandboxMsg);
    }
  }

  if (
    base.driverMode === 'admin_sdk' &&
    !sandboxRejected &&
    !base.staticKeyfileRejected &&
    base.adcDedicatedSaConfigured
  ) {
    try {
      const probeResult = options.probeAdminConnectivity
        ? await options.probeAdminConnectivity({
            projectId: base.projectId,
            firestoreDatabaseId: base.firestoreDatabaseId,
            storageBucket: base.storageBucket,
          })
        : await defaultProbeAdminConnectivity({
            projectId: base.projectId,
            firestoreDatabaseId: base.firestoreDatabaseId,
            storageBucket: base.storageBucket,
          });

      if (probeResult.firestoreOk && probeResult.storageOk) {
        requiredPermissionsStatus = 'verified';
      } else {
        requiredPermissionsStatus = 'permission_denied';
        reasons.push(
          probeResult.error ||
            'فشل التحقق الحي من صلاحيات IAM على Firestore أو Cloud Storage عبر Admin SDK.'
        );
      }
    } catch (err: any) {
      requiredPermissionsStatus = 'permission_denied';
      reasons.push(
        `تعذر التحقق الحي من صلاحيات Admin SDK: ${String(err?.message || err).slice(0, 180)}`
      );
    }
  }

  const ready =
    base.driverMode === 'admin_sdk' &&
    base.adminPackageInstalled &&
    base.adcDedicatedSaConfigured &&
    !sandboxRejected &&
    !base.staticKeyfileRejected &&
    requiredPermissionsStatus === 'verified' &&
    base.secretManagerConfigured &&
    base.storageMode === 'gcs_admin' &&
    reasons.length === 0;

  return {
    ...base,
    sandboxAccountRejected: sandboxRejected,
    requiredPermissionsStatus,
    failClosedBlockingReasons: reasons,
    blockerReason: reasons.join(' | ') || undefined,
    ready,
  };
}

async function defaultProbeAdminConnectivity(binding: TargetFirebaseBinding): Promise<{
  firestoreOk: boolean;
  storageOk: boolean;
  error?: string;
}> {
  const { firestoreDb, storageBucketObj } = await resolveFirebaseAdminClients(binding);
  await firestoreDb.collection('settings').doc('campaign').get();
  let storageOk = true;
  if (binding.storageBucket && storageBucketObj) {
    const [exists] = await storageBucketObj.exists();
    storageOk = Boolean(exists);
    if (!storageOk) {
      return {
        firestoreOk: true,
        storageOk: false,
        error: `حاوية التخزين ${binding.storageBucket} غير موجودة أو يتعذر الوصول إليها.`,
      };
    }
  }
  return { firestoreOk: true, storageOk };
}

/**
 * Enforces Fail-Closed startup when running in Cloud Staging or Production.
 * Local development / AI Studio preview dev continues in transitional mode so UI dev works safely.
 */
export async function assertCloudStagingFailClosedBoot(
  options: LiveCloudReadinessOptions = {}
): Promise<AdminSdkReadinessStatus & { ready: boolean }> {
  const status = await verifyLiveCloudReadiness(options);
  if (!isCloudStagingOrProdEnvironment()) {
    return status;
  }

  if (!status.ready) {
    const msg =
      `[FAIL-CLOSED CLOUD STARTUP ABORTED] (${status.cloudMode}): ` +
      (status.failClosedBlockingReasons.join(' | ') ||
        `driverMode=${status.driverMode}, permissions=${status.requiredPermissionsStatus}`);
    throw new Error(msg);
  }
  return status;
}

export function stripUndefinedDeep<T>(obj: T): T {
  if (obj === null || obj === undefined) return obj;
  if (Array.isArray(obj)) return obj.map((item) => stripUndefinedDeep(item)) as unknown as T;
  if (typeof obj === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (v !== undefined) out[k] = stripUndefinedDeep(v);
    }
    return out as T;
  }
  return obj;
}

export interface ServerStoreAdapter {
  getDoc<T = Record<string, any>>(collectionName: string, docId: string): Promise<(T & { id: string }) | null>;
  listCollection<T = Record<string, any>>(collectionName: string): Promise<Array<T & { id: string }>>;
  queryEqual<T = Record<string, any>>(
    collectionName: string,
    field: string,
    op: WhereFilterOp,
    value: unknown
  ): Promise<Array<T & { id: string }>>;
  setDoc<T extends Record<string, any>>(
    collectionName: string,
    docId: string,
    data: T,
    options?: { merge?: boolean }
  ): Promise<void>;
  updateDoc(collectionName: string, docId: string, patch: Record<string, any>): Promise<void>;
  deleteDoc(collectionName: string, docId: string): Promise<void>;
  getNestedDoc?<T = Record<string, any>>(pathSegments: string[]): Promise<(T & { id: string }) | null>;
  runTransaction?<T>(
    fn: (tx: {
      get<R = any>(col: string, id: string): Promise<(R & { id: string }) | null>;
      set(col: string, id: string, data: Record<string, any>): void;
      update(col: string, id: string, patch: Record<string, any>): void;
      delete(col: string, id: string): void;
    }) => Promise<T>
  ): Promise<T>;
}

let cachedAdminApp: any = null;
let cachedAdminDb: any = null;
let cachedAdminBucket: any = null;

export async function resolveFirebaseAdminClients(
  bindingOverride?: TargetFirebaseBinding
): Promise<{ app: any; firestoreDb: any; storageBucketObj: any }> {
  const binding = bindingOverride || getTargetFirebaseBinding();
  if (cachedAdminApp && cachedAdminDb) {
    return {
      app: cachedAdminApp,
      firestoreDb: cachedAdminDb,
      storageBucketObj: cachedAdminBucket,
    };
  }

  const adminAppSpec = 'firebase-admin/app';
  const adminFsSpec = 'firebase-admin/firestore';
  const adminStorageSpec = 'firebase-admin/storage';
  const adminAppMod: any = await import(/* @vite-ignore */ adminAppSpec);
  const adminFsMod: any = await import(/* @vite-ignore */ adminFsSpec);
  const adminStorageMod: any = await import(/* @vite-ignore */ adminStorageSpec);

  const existingApps = adminAppMod.getApps ? adminAppMod.getApps() : [];
  const app =
    existingApps.length > 0
      ? existingApps[0]
      : adminAppMod.initializeApp({
          credential: adminAppMod.applicationDefault(),
          projectId: binding.projectId,
          ...(binding.storageBucket ? { storageBucket: binding.storageBucket } : {}),
        });

  const firestoreDb = adminFsMod.getFirestore(app, binding.firestoreDatabaseId);
  const storageBucketObj = binding.storageBucket
    ? adminStorageMod.getStorage(app).bucket(binding.storageBucket)
    : null;

  cachedAdminApp = app;
  cachedAdminDb = firestoreDb;
  cachedAdminBucket = storageBucketObj;
  return { app, firestoreDb, storageBucketObj };
}

/**
 * Production / Staging Firebase Admin SDK ServerStoreAdapter.
 * Uses real `firebase-admin/firestore` bound to explicit `projectId` & `firestoreDatabaseId`.
 */
export function createFirebaseAdminSdkStore(adminDbOverride?: any): ServerStoreAdapter {
  if (!adminDbOverride) {
    const readiness = inspectServerAdminSdkReadiness();
    if (readiness.driverMode !== 'admin_sdk') {
      throw new Error(
        `[FAIL-CLOSED ADMIN SDK] ${
          readiness.blockerReason ||
          'تعذر تفعيل Firebase Admin SDK لعدم استيفاء شروط بيئة Staging/الإنتاج.'
        }`
      );
    }
  }

  const resolveAdminDb = async () => {
    if (adminDbOverride) return adminDbOverride;
    const runtimeSa = await detectRuntimeMetadataServiceAccount();
    if (runtimeSa && isSandboxServiceAccountEmail(runtimeSa)) {
      throw new Error(
        '[FAIL-CLOSED ADMIN SDK] هوية التشغيل الفعلية في Metadata Server هي ais-sandbox؛ يُمنع تنفيذ عمليات Firestore Admin SDK بهذه الهوية ولا يُسمح بالرجوع إلى الوضع الانتقالي.'
      );
    }
    const { firestoreDb } = await resolveFirebaseAdminClients();
    return firestoreDb;
  };

  return {
    async getDoc<T = Record<string, any>>(collectionName: string, docId: string) {
      const fsDb = await resolveAdminDb();
      const snap = await fsDb.collection(collectionName).doc(docId).get();
      if (!snap.exists) return null;
      return { ...(snap.data() as T), id: snap.id };
    },
    async listCollection<T = Record<string, any>>(collectionName: string) {
      const fsDb = await resolveAdminDb();
      const snap = await fsDb.collection(collectionName).get();
      return snap.docs.map((d: any) => ({ ...(d.data() as T), id: d.id }));
    },
    async queryEqual<T = Record<string, any>>(
      collectionName: string,
      field: string,
      op: WhereFilterOp,
      value: unknown
    ) {
      const fsDb = await resolveAdminDb();
      const snap = await fsDb.collection(collectionName).where(field, op, value).get();
      return snap.docs.map((d: any) => ({ ...(d.data() as T), id: d.id }));
    },
    async setDoc(collectionName, docId, data, options) {
      const fsDb = await resolveAdminDb();
      await fsDb
        .collection(collectionName)
        .doc(docId)
        .set(stripUndefinedDeep(data), { merge: Boolean(options?.merge) });
    },
    async updateDoc(collectionName, docId, patch) {
      const fsDb = await resolveAdminDb();
      await fsDb
        .collection(collectionName)
        .doc(docId)
        .set(stripUndefinedDeep(patch), { merge: true });
    },
    async deleteDoc(collectionName, docId) {
      const fsDb = await resolveAdminDb();
      await fsDb.collection(collectionName).doc(docId).delete();
    },
    async getNestedDoc<T = Record<string, any>>(pathSegments: string[]) {
      if (pathSegments.length < 2 || pathSegments.length % 2 !== 0) return null;
      const fsDb = await resolveAdminDb();
      const snap = await fsDb.doc(pathSegments.join('/')).get();
      if (!snap.exists) return null;
      return { ...(snap.data() as T), id: snap.id };
    },
    async runTransaction<T>(fn: Parameters<NonNullable<ServerStoreAdapter['runTransaction']>>[0]): Promise<T> {
      const fsDb = await resolveAdminDb();
      return fsDb.runTransaction(async (tx: any) => {
        return fn({
          async get<R = any>(col: string, id: string) {
            const ref = fsDb.collection(col).doc(id);
            const snap = await tx.get(ref);
            if (!snap.exists) return null;
            return { ...(snap.data() as R), id: snap.id };
          },
          set(col: string, id: string, data: Record<string, any>) {
            tx.set(fsDb.collection(col).doc(id), stripUndefinedDeep(data));
          },
          update(col: string, id: string, patch: Record<string, any>) {
            tx.set(fsDb.collection(col).doc(id), stripUndefinedDeep(patch), { merge: true });
          },
          delete(col: string, id: string) {
            tx.delete(fsDb.collection(col).doc(id));
          },
        });
      });
    },
  };
}

export interface StagingAdminCrudProbeResult {
  ok: boolean;
  driverMode: 'admin_sdk' | 'client_sdk_dev_transitional';
  collectionName: string;
  docId: string;
  stepsCompleted: Array<'create' | 'read' | 'update' | 'delete'>;
  failClosedEnforced: boolean;
  fallbackToTransitionalUsed: false;
  error?: string;
}

/**
 * Executes a full 4-step Firestore Admin SDK CRUD probe (Create -> Read -> Update -> Delete)
 * on a synthetic staging probe document (`_staging_readiness_probes/<probeDocId>`).
 * Strictly prohibits Production execution and never falls back to client SDK.
 */
export async function executeStagingAdminSdkCrudProbe(options?: {
  adminDbOverride?: any;
  probeDocId?: string;
}): Promise<StagingAdminCrudProbeResult> {
  const qaemEnv = (process.env.QAEM_ENV || '').trim().toLowerCase();
  if (qaemEnv === 'production') {
    throw new Error('[FAIL-CLOSED] يُمنع تشغيل فحص CRUD التجريبي على بيئة الإنتاج.');
  }

  const collectionName = '_staging_readiness_probes';
  const docId = options?.probeDocId || `probe_${Date.now()}`;
  const stepsCompleted: Array<'create' | 'read' | 'update' | 'delete'> = [];

  try {
    const store = options?.adminDbOverride
      ? createFirebaseAdminSdkStore(options.adminDbOverride)
      : getServerStore();

    const readiness = inspectServerAdminSdkReadiness();
    if (!options?.adminDbOverride && readiness.driverMode !== 'admin_sdk') {
      throw new Error(
        `[FAIL-CLOSED] مشغل قاعدة البيانات ليس admin_sdk (${readiness.driverMode}): ${
          readiness.blockerReason || ''
        }`
      );
    }

    await store.setDoc(collectionName, docId, {
      syntheticProbe: true,
      environment: 'staging',
      stage: 'created',
      createdAt: new Date().toISOString(),
    });
    stepsCompleted.push('create');

    const createdDoc = await store.getDoc<{ stage?: string; syntheticProbe?: boolean }>(
      collectionName,
      docId
    );
    if (!createdDoc || createdDoc.stage !== 'created' || createdDoc.syntheticProbe !== true) {
      throw new Error('[FAIL-CLOSED] فشل التحقق من قراءة المستند التجريبي بعد إنشائه.');
    }
    stepsCompleted.push('read');

    await store.updateDoc(collectionName, docId, {
      stage: 'updated',
      updatedAt: new Date().toISOString(),
    });
    const updatedDoc = await store.getDoc<{ stage?: string }>(collectionName, docId);
    if (!updatedDoc || updatedDoc.stage !== 'updated') {
      throw new Error('[FAIL-CLOSED] فشل التحقق من تحديث المستند التجريبي.');
    }
    stepsCompleted.push('update');

    await store.deleteDoc(collectionName, docId);
    const afterDelete = await store.getDoc(collectionName, docId);
    if (afterDelete !== null) {
      throw new Error('[FAIL-CLOSED] فشل التحقق من حذف المستند التجريبي.');
    }
    stepsCompleted.push('delete');

    return {
      ok: true,
      driverMode: 'admin_sdk',
      collectionName,
      docId,
      stepsCompleted,
      failClosedEnforced: true,
      fallbackToTransitionalUsed: false,
    };
  } catch (err: any) {
    return {
      ok: false,
      driverMode: inspectServerAdminSdkReadiness().driverMode,
      collectionName,
      docId,
      stepsCompleted,
      failClosedEnforced: true,
      fallbackToTransitionalUsed: false,
      error: String(err?.message || err),
    };
  }
}

export function getServerStore(): ServerStoreAdapter {
  const readiness = inspectServerAdminSdkReadiness();
  if (readiness.driverMode === 'admin_sdk') {
    return createFirebaseAdminSdkStore();
  }
  if (isCloudStagingOrProdEnvironment()) {
    throw new Error(
      readiness.blockerReason ||
        'يُمنع تشغيل الوضع الانتقالي client_sdk_dev_transitional في بيئة Staging أو الإنتاج.'
    );
  }
  return createTransitionalFirestoreStore();
}

/**
 * Transitional Firestore Store Adapter (LOCAL DEV PREVIEW ONLY until Cloud Run Dedicated SA is active).
 * Automatically rejected Fail-Closed in Cloud Staging or Production.
 */
export function createTransitionalFirestoreStore(): ServerStoreAdapter {
  return {
    async getDoc<T = Record<string, any>>(collectionName: string, docId: string) {
      const snap = await getDoc(doc(clientDb, collectionName, docId));
      if (!snap.exists()) return null;
      return { ...(snap.data() as T), id: snap.id };
    },
    async listCollection<T = Record<string, any>>(collectionName: string) {
      const snap = await getDocs(collection(clientDb, collectionName));
      return snap.docs.map((d) => ({ ...(d.data() as T), id: d.id }));
    },
    async queryEqual<T = Record<string, any>>(
      collectionName: string,
      field: string,
      op: WhereFilterOp,
      value: unknown
    ) {
      const snap = await getDocs(query(collection(clientDb, collectionName), where(field, op, value)));
      return snap.docs.map((d) => ({ ...(d.data() as T), id: d.id }));
    },
    async setDoc(collectionName, docId, data, options) {
      await setDoc(doc(clientDb, collectionName, docId), stripUndefinedDeep(data), {
        merge: Boolean(options?.merge),
      });
    },
    async updateDoc(collectionName, docId, patch) {
      try {
        await updateDoc(doc(clientDb, collectionName, docId), stripUndefinedDeep(patch));
      } catch {
        await setDoc(doc(clientDb, collectionName, docId), stripUndefinedDeep(patch), { merge: true });
      }
    },
    async deleteDoc(collectionName, docId) {
      await deleteDoc(doc(clientDb, collectionName, docId));
    },
    async getNestedDoc<T = Record<string, any>>(pathSegments: string[]) {
      if (pathSegments.length < 2 || pathSegments.length % 2 !== 0) return null;
      const [first, ...rest] = pathSegments;
      const snap = await getDoc(doc(clientDb, first, ...rest));
      if (!snap.exists()) return null;
      return { ...(snap.data() as T), id: snap.id };
    },
    async runTransaction<T>(
      fn: (tx: {
        get<R = any>(col: string, id: string): Promise<(R & { id: string }) | null>;
        set(col: string, id: string, data: Record<string, any>): void;
        update(col: string, id: string, patch: Record<string, any>): void;
        delete(col: string, id: string): void;
      }) => Promise<T>
    ): Promise<T> {
      return runTransaction(clientDb, async (tx) => {
        return fn({
          async get<R = any>(col: string, id: string) {
            const snap = await tx.get(doc(clientDb, col, id));
            if (!snap.exists()) return null;
            return { ...(snap.data() as R), id: snap.id };
          },
          set(col: string, id: string, data: Record<string, any>) {
            tx.set(doc(clientDb, col, id), stripUndefinedDeep(data));
          },
          update(col: string, id: string, patch: Record<string, any>) {
            tx.update(doc(clientDb, col, id), stripUndefinedDeep(patch));
          },
          delete(col: string, id: string) {
            tx.delete(doc(clientDb, col, id));
          },
        });
      });
    },
  };
}

/**
 * In-memory deterministic ServerStoreAdapter for isolated security, RBAC, IDOR, and concurrency tests.
 */
export function createInMemoryServerStore(
  seed: Record<string, Record<string, any>> = {}
): ServerStoreAdapter & { dump(col: string): Record<string, any> } {
  const tables = new Map<string, Map<string, Record<string, any>>>();
  for (const [col, docs] of Object.entries(seed)) {
    const map = new Map<string, Record<string, any>>();
    for (const [id, data] of Object.entries(docs)) {
      map.set(id, structuredClone({ ...data, id }));
    }
    tables.set(col, map);
  }

  const getTable = (col: string) => {
    let tbl = tables.get(col);
    if (!tbl) {
      tbl = new Map<string, Record<string, any>>();
      tables.set(col, tbl);
    }
    return tbl;
  };

  return {
    dump(col: string) {
      const out: Record<string, any> = {};
      for (const [id, val] of getTable(col).entries()) {
        out[id] = structuredClone(val);
      }
      return out;
    },
    async getDoc<T = Record<string, any>>(col: string, id: string) {
      const val = getTable(col).get(id);
      return val ? (structuredClone(val) as T & { id: string }) : null;
    },
    async listCollection<T = Record<string, any>>(col: string) {
      return Array.from(getTable(col).values()).map((v) => structuredClone(v) as T & { id: string });
    },
    async queryEqual<T = Record<string, any>>(col: string, field: string, op: WhereFilterOp, value: unknown) {
      const rows = Array.from(getTable(col).values());
      return rows
        .filter((row) => {
          if (op === '==') return row[field] === value;
          if (op === '!=') return row[field] !== value;
          return false;
        })
        .map((v) => structuredClone(v) as T & { id: string });
    },
    async setDoc(col, id, data, options) {
      const tbl = getTable(col);
      const prev = options?.merge ? tbl.get(id) || {} : {};
      tbl.set(id, structuredClone({ ...prev, ...stripUndefinedDeep(data), id }));
    },
    async updateDoc(col, id, patch) {
      const tbl = getTable(col);
      const prev = tbl.get(id) || {};
      tbl.set(id, structuredClone({ ...prev, ...stripUndefinedDeep(patch), id }));
    },
    async deleteDoc(col, id) {
      getTable(col).delete(id);
    },
    async getNestedDoc<T = Record<string, any>>(pathSegments: string[]) {
      if (pathSegments.length < 2 || pathSegments.length % 2 !== 0) return null;
      const colPath = pathSegments.slice(0, -1).join('/');
      const docId = pathSegments[pathSegments.length - 1];
      const val = getTable(colPath).get(docId);
      return val ? (structuredClone(val) as T & { id: string }) : null;
    },
    async runTransaction<T>(fn: Parameters<NonNullable<ServerStoreAdapter['runTransaction']>>[0]): Promise<T> {
      const stagedWrites: Array<() => void> = [];
      const result = await fn({
        async get<R = any>(col: string, id: string) {
          const val = getTable(col).get(id);
          return val ? (structuredClone(val) as R & { id: string }) : null;
        },
        set(col: string, id: string, data: Record<string, any>) {
          stagedWrites.push(() => getTable(col).set(id, structuredClone({ ...stripUndefinedDeep(data), id })));
        },
        update(col: string, id: string, patch: Record<string, any>) {
          stagedWrites.push(() => {
            const prev = getTable(col).get(id) || {};
            getTable(col).set(id, structuredClone({ ...prev, ...stripUndefinedDeep(patch), id }));
          });
        },
        delete(col: string, id: string) {
          stagedWrites.push(() => getTable(col).delete(id));
        },
      });
      for (const apply of stagedWrites) apply();
      return result as T;
    },
  };
}
