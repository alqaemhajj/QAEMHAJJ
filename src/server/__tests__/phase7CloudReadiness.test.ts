import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import {
  LEAST_PRIVILEGE_IAM_SPEC,
  assertCloudStagingFailClosedBoot,
  buildPerEnvironmentReadinessMatrix,
  checkAdminPackageInstalled,
  clearTargetFirebaseBindingCacheForTesting,
  createFirebaseAdminSdkStore,
  createInMemoryServerStore,
  executeStagingAdminSdkCrudProbe,
  getServerStore,
  getTargetFirebaseBinding,
  inspectServerAdminSdkReadiness,
  inspectStaticKeyfilePolicy,
  isCloudStagingOrProdEnvironment,
  isSandboxServiceAccountEmail,
  resolveFirebaseAdminClients,
  setAiStudioManagedHostActive,
  verifyLiveCloudReadiness,
} from '../serverDb';
import {
  createGcsMediaObjectStore,
  executeStagingGcsMediaCycleProbe,
  registerMediaRoutes,
} from '../mediaApi';
import { isAllowedCorsOrigin } from '../securityMiddleware';
import { registerStaffAuthRoutes, type StaffAuthAdapter } from '../staffAuthApi';
import type { AdminUser, TrustedDevice } from '../../types';

async function withEnv(
  vars: Record<string, string | undefined>,
  fn: () => Promise<void> | void
): Promise<void> {
  const backup: Record<string, string | undefined> = {};
  for (const key of Object.keys(vars)) {
    backup[key] = process.env[key];
    if (vars[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = vars[key];
    }
  }
  clearTargetFirebaseBindingCacheForTesting();
  try {
    await fn();
  } finally {
    for (const key of Object.keys(vars)) {
      if (backup[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = backup[key];
      }
    }
    clearTargetFirebaseBindingCacheForTesting();
  }
}

function createMockAdminFirestoreDb() {
  const docs = new Map<string, Record<string, any>>();

  const makeDocRef = (docPath: string) => ({
    path: docPath,
    id: docPath.split('/').pop() || '',
    async get() {
      const data = docs.get(docPath);
      return {
        exists: Boolean(data),
        id: docPath.split('/').pop() || '',
        data: () => (data ? structuredClone(data) : undefined),
      };
    },
    async set(data: Record<string, any>, options?: { merge?: boolean }) {
      const prev = options?.merge ? docs.get(docPath) || {} : {};
      docs.set(docPath, structuredClone({ ...prev, ...data }));
    },
    async delete() {
      docs.delete(docPath);
    },
  });

  const makeColRef = (colPath: string) => ({
    doc(id: string) {
      return makeDocRef(`${colPath}/${id}`);
    },
    async get() {
      const prefix = `${colPath}/`;
      const matched = Array.from(docs.entries())
        .filter(([k]) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/'))
        .map(([k, v]) => ({
          id: k.slice(prefix.length),
          data: () => structuredClone(v),
        }));
      return { docs: matched };
    },
    where(field: string, op: string, value: unknown) {
      return {
        async get() {
          const prefix = `${colPath}/`;
          const matched = Array.from(docs.entries())
            .filter(([k, v]) => {
              if (!k.startsWith(prefix) || k.slice(prefix.length).includes('/')) return false;
              if (op === '==') return v[field] === value;
              if (op === '!=') return v[field] !== value;
              return false;
            })
            .map(([k, v]) => ({
              id: k.slice(prefix.length),
              data: () => structuredClone(v),
            }));
          return { docs: matched };
        },
      };
    },
  });

  return {
    collection(colPath: string) {
      return makeColRef(colPath);
    },
    doc(fullPath: string) {
      return makeDocRef(fullPath);
    },
    async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      const ops: Array<() => void> = [];
      const res = await fn({
        async get(ref: any) {
          return ref.get();
        },
        set(ref: any, data: Record<string, any>, opts?: { merge?: boolean }) {
          ops.push(() => {
            const prev = opts?.merge ? docs.get(ref.path) || {} : {};
            docs.set(ref.path, structuredClone({ ...prev, ...data }));
          });
        },
        delete(ref: any) {
          ops.push(() => {
            docs.delete(ref.path);
          });
        },
      });
      for (const apply of ops) apply();
      return res;
    },
  };
}

function createMockGcsBucket() {
  const files = new Map<string, { data: Buffer; metadata: Record<string, any> }>();

  return {
    _files: files,
    file(objectKey: string) {
      return {
        async exists() {
          return [files.has(objectKey)];
        },
        async save(data: Buffer, options?: { contentType?: string; metadata?: Record<string, any> }) {
          files.set(objectKey, {
            data: Buffer.from(data),
            metadata: {
              contentType: options?.contentType || options?.metadata?.contentType || 'application/octet-stream',
              cacheControl: options?.metadata?.cacheControl || '',
            },
          });
        },
        async download() {
          const item = files.get(objectKey);
          if (!item) throw new Error('No such object');
          return [Buffer.from(item.data)];
        },
        async getMetadata() {
          const item = files.get(objectKey);
          return [item ? item.metadata : {}];
        },
        async delete() {
          files.delete(objectKey);
        },
        async getSignedUrl(opts: { action: string; expires: number }) {
          return [`https://storage.googleapis.com/mock-bucket/${encodeURIComponent(objectKey)}?action=${opts.action}&exp=${opts.expires}`];
        },
      };
    },
  };
}

async function runTests() {
  const results: Array<{ name: string; ok: boolean }> = [];
  const test = async (name: string, fn: () => Promise<void> | void) => {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✓ ${name}`);
  };

  console.log('\n[Phase 7 Cloud Readiness & Staging Validation Tests]');

  await test('1. Binding & Admin SDK package resolve exact projectId, named DB, and least-privilege IAM spec', () => {
    const binding = getTargetFirebaseBinding();
    assert.equal(binding.projectId, 'gen-lang-client-0665824713');
    assert.equal(binding.firestoreDatabaseId, 'ai-studio-e0efccc3-45bb-457a-a60e-9cced12b263f');
    assert.equal(binding.storageBucket, 'gen-lang-client-0665824713.firebasestorage.app');
    assert.equal(checkAdminPackageInstalled(), true);
    assert.ok(LEAST_PRIVILEGE_IAM_SPEC.prohibitedRoles.includes('roles/datastore.user'));
    assert.ok(LEAST_PRIVILEGE_IAM_SPEC.prohibitedRoles.includes('roles/owner'));
    assert.equal(LEAST_PRIVILEGE_IAM_SPEC.firestorePermissionRationales.length, LEAST_PRIVILEGE_IAM_SPEC.firestorePermissions.length);
    assert.equal(LEAST_PRIVILEGE_IAM_SPEC.storagePermissionRationales.length, LEAST_PRIVILEGE_IAM_SPEC.storagePermissions.length);
  });

  await test('2. createFirebaseAdminSdkStore executes CRUD, query, nested doc, and atomic transaction', async () => {
    const mockDb = createMockAdminFirestoreDb();
    const adminStore = createFirebaseAdminSdkStore(mockDb);

    await adminStore.setDoc('pilgrims', 'p-1', { fullName: 'حاج تجريبي', busNumber: 'B-01' });
    const fetched = await adminStore.getDoc<any>('pilgrims', 'p-1');
    assert.equal(fetched?.fullName, 'حاج تجريبي');

    const queried = await adminStore.queryEqual<any>('pilgrims', 'busNumber', '==', 'B-01');
    assert.equal(queried.length, 1);

    await adminStore.updateDoc('pilgrims', 'p-1', { roomNumber: '101' });
    const updated = await adminStore.getDoc<any>('pilgrims', 'p-1');
    assert.equal(updated?.roomNumber, '101');

    // Atomic transaction test
    const txOut = await adminStore.runTransaction!(async (tx) => {
      const current = await tx.get<any>('pilgrims', 'p-1');
      assert.equal(current?.roomNumber, '101');
      tx.set('booking_locks', 'lock-1', { holder: 'p-1' });
      tx.update('pilgrims', 'p-1', { roomNumber: '102' });
      return 'committed';
    });
    assert.equal(txOut, 'committed');
    assert.equal((await adminStore.getDoc<any>('pilgrims', 'p-1'))?.roomNumber, '102');
    assert.equal((await adminStore.getDoc<any>('booking_locks', 'lock-1'))?.holder, 'p-1');

    // Legacy subcollection path via getNestedDoc
    await mockDb.doc('settings/mediaStore/assets/IMG1').set({ mimeType: 'image/png', chunkCount: 1 });
    const nested = await adminStore.getNestedDoc!<any>(['settings', 'mediaStore', 'assets', 'IMG1']);
    assert.equal(nested?.mimeType, 'image/png');
    assert.equal(nested?.chunkCount, 1);

    await adminStore.deleteDoc('pilgrims', 'p-1');
    assert.equal(await adminStore.getDoc('pilgrims', 'p-1'), null);
  });

  await test('3. Fail-Closed rejects ais-sandbox SA, static JSON keyfile, missing secrets, and live sandbox metadata', async () => {
    assert.equal(
      isSandboxServiceAccountEmail('ais-sandbox@ais-europe-west2-9ade17d025394.iam.gserviceaccount.com'),
      true
    );

    // 3a. ais-sandbox configured in CLOUD_RUN_SERVICE_ACCOUNT
    await withEnv(
      {
        QAEM_ENV: 'staging',
        QAEM_FIRESTORE_DRIVER: 'admin_sdk',
        QAEM_MEDIA_DRIVER: 'gcs',
        CLOUD_RUN_SERVICE_ACCOUNT: 'ais-sandbox@ais-europe-west2-9ade17d025394.iam.gserviceaccount.com',
        SESSION_SIGNING_SECRET: 'a'.repeat(64),
        MEDIA_SIGNING_SECRET: 'b'.repeat(64),
        GOOGLE_APPLICATION_CREDENTIALS: undefined,
        QAEM_SKIP_METADATA_PROBE: '1',
      },
      async () => {
        const status = inspectServerAdminSdkReadiness();
        assert.equal(status.sandboxAccountRejected, true);
        assert.equal(status.requiredPermissionsStatus, 'blocked_sandbox_identity');
        assert.equal(status.driverMode, 'client_sdk_dev_transitional');
        assert.throws(() => getServerStore(), /Staging|الإنتاج/);
        await assert.rejects(() => assertCloudStagingFailClosedBoot(), /FAIL-CLOSED/);
      }
    );

    // 3b. Static JSON keyfile rejected
    await withEnv(
      {
        QAEM_ENV: 'staging',
        QAEM_FIRESTORE_DRIVER: 'admin_sdk',
        QAEM_MEDIA_DRIVER: 'gcs',
        CLOUD_RUN_SERVICE_ACCOUNT: 'qaem-staging-api@gen-lang-client-0665824713.iam.gserviceaccount.com',
        GOOGLE_APPLICATION_CREDENTIALS: '/tmp/forbidden-keyfile.json',
        SESSION_SIGNING_SECRET: 'a'.repeat(64),
        MEDIA_SIGNING_SECRET: 'b'.repeat(64),
        QAEM_SKIP_METADATA_PROBE: '1',
      },
      async () => {
        const status = inspectServerAdminSdkReadiness();
        assert.equal(status.staticKeyfileRejected, true);
        assert.equal(status.requiredPermissionsStatus, 'blocked_static_keyfile');
        await assert.rejects(() => assertCloudStagingFailClosedBoot(), /FAIL-CLOSED/);
      }
    );

    // 3c. Live GCE metadata probe returning ais-sandbox MUST fail readiness even if env var is clean
    await withEnv(
      {
        QAEM_ENV: 'staging',
        QAEM_FIRESTORE_DRIVER: 'admin_sdk',
        QAEM_MEDIA_DRIVER: 'gcs',
        CLOUD_RUN_SERVICE_ACCOUNT: 'qaem-staging-api@gen-lang-client-0665824713.iam.gserviceaccount.com',
        GOOGLE_APPLICATION_CREDENTIALS: undefined,
        SESSION_SIGNING_SECRET: 'a'.repeat(64),
        MEDIA_SIGNING_SECRET: 'b'.repeat(64),
      },
      async () => {
        const live = await verifyLiveCloudReadiness({
          probeMetadata: async () => 'ais-sandbox@ais-europe-west2-9ade17d025394.iam.gserviceaccount.com',
        });
        assert.equal(live.ready, false);
        assert.equal(live.sandboxAccountRejected, true);
        assert.equal(live.requiredPermissionsStatus, 'blocked_sandbox_identity');

        // Valid dedicated SA + clean metadata + verified Firestore/GCS probe -> ready === true
        const readyOk = await verifyLiveCloudReadiness({
          probeMetadata: async () => 'qaem-staging-api@gen-lang-client-0665824713.iam.gserviceaccount.com',
          probeAdminConnectivity: async () => ({ firestoreOk: true, storageOk: true }),
        });
        assert.equal(readyOk.ready, true);
        assert.equal(readyOk.driverMode, 'admin_sdk');
        assert.equal(readyOk.storageMode, 'gcs_admin');
        assert.equal(readyOk.requiredPermissionsStatus, 'verified');
        assert.equal(readyOk.sandboxAccountRejected, false);
        assert.equal(readyOk.staticKeyfileRejected, false);
      }
    );

    // 3d. AI Studio pre-warming / ais-pre-* preview MUST boot without crashing when QAEM_ENV is unset
    await withEnv(
      {
        QAEM_ENV: undefined,
        NODE_ENV: 'development',
        K_SERVICE: 'ais-pre-j2kqpoq5tdrni7mcax3qqk',
        QAEM_FIRESTORE_DRIVER: undefined,
        QAEM_MEDIA_DRIVER: undefined,
        CLOUD_RUN_SERVICE_ACCOUNT: undefined,
        SESSION_SIGNING_SECRET: undefined,
        MEDIA_SIGNING_SECRET: undefined,
      },
      async () => {
        assert.equal(isCloudStagingOrProdEnvironment(), false);
        const status = await assertCloudStagingFailClosedBoot({
          probeMetadata: async () => 'ais-sandbox@ais-europe-west2-9ade17d025394.iam.gserviceaccount.com',
        });
        assert.equal(status.ready, false);
        assert.equal(status.sandboxAccountRejected, true);
      }
    );

    // 3e. Explicit QAEM_ENV=production or QAEM_FIRESTORE_DRIVER=admin_sdk without dedicated SA MUST Fail-Closed
    await withEnv(
      {
        QAEM_ENV: 'production',
        NODE_ENV: 'production',
        K_SERVICE: 'qaem-prod-api',
        QAEM_FIRESTORE_DRIVER: 'client_sdk_dev_transitional',
        CLOUD_RUN_SERVICE_ACCOUNT: undefined,
        SESSION_SIGNING_SECRET: 'a'.repeat(64),
        MEDIA_SIGNING_SECRET: 'b'.repeat(64),
      },
      async () => {
        assert.equal(isCloudStagingOrProdEnvironment(), true);
        await assert.rejects(() => assertCloudStagingFailClosedBoot({ probeMetadata: async () => null }), /FAIL-CLOSED/);
      }
    );

    // 3f. AI Studio pre-warming / Shared App / Dockerfile container with NODE_ENV=production (even without APP_URL/CONTROL_PLANE_PORT) never crashes boot
    await withEnv(
      {
        QAEM_ENV: undefined,
        NODE_ENV: 'production',
        K_SERVICE: 'warm-runner-01',
        APP_URL: undefined,
        CONTROL_PLANE_PORT: undefined,
        QAEM_FIRESTORE_DRIVER: undefined,
        QAEM_MEDIA_DRIVER: undefined,
      },
      async () => {
        assert.equal(isCloudStagingOrProdEnvironment(), false);
        const status = await assertCloudStagingFailClosedBoot({
          probeMetadata: async () => 'ais-sandbox@ais-europe-west2-9ade17d025394.iam.gserviceaccount.com',
        });
        assert.equal(status.ready, false);
        assert.equal(status.sandboxAccountRejected, true);
      }
    );

    // 3g. AI Studio managed host (where metadata is ais-sandbox@*) boots cleanly in transitional mode even if QAEM_ENV=production is set in secrets, while /api/ready stays 503
    await withEnv(
      {
        QAEM_ENV: 'production',
        NODE_ENV: 'production',
        CLOUD_RUN_SERVICE_ACCOUNT: 'qaem-staging-api@gen-lang-client-0665824713.iam.gserviceaccount.com',
        SESSION_SIGNING_SECRET: 'a'.repeat(64),
        MEDIA_SIGNING_SECRET: 'b'.repeat(64),
      },
      async () => {
        setAiStudioManagedHostActive(true);
        try {
          assert.equal(isCloudStagingOrProdEnvironment(), false);
          const bootStatus = await assertCloudStagingFailClosedBoot({
            probeMetadata: async () => 'ais-sandbox@ais-europe-west2-9ade17d025394.iam.gserviceaccount.com',
          });
          assert.equal(bootStatus.ready, false);
          assert.equal(bootStatus.sandboxAccountRejected, true);
          assert.equal(bootStatus.driverMode, 'client_sdk_dev_transitional');
          assert.equal(bootStatus.storageMode, 'local_dev_ephemeral');
          assert.doesNotThrow(() => getServerStore());
        } finally {
          setAiStudioManagedHostActive(false);
        }
      }
    );
  });

  await test('4. Staging CORS rejects untrusted *.run.app wildcard & WebAuthn enforces origin + rpIdHash', async () => {
    await withEnv(
      {
        QAEM_ENV: 'staging',
        NODE_ENV: 'production',
        ALLOWED_ORIGINS: 'https://qaem-staging.pages.dev,https://staging.alqaemhajj.com',
        ALLOWED_WEBAUTHN_RP_IDS: 'alqaemhajj.com,staging.alqaemhajj.com',
      },
      async () => {
        assert.equal(isAllowedCorsOrigin('https://evil-tenant.run.app', 'qaem-staging-api.run.app'), false);
        assert.equal(isAllowedCorsOrigin('http://localhost:3000', 'qaem-staging-api.run.app'), false);
        assert.equal(isAllowedCorsOrigin('https://qaem-staging.pages.dev', 'qaem-staging-api.run.app'), true);
        assert.equal(isAllowedCorsOrigin('https://staging.alqaemhajj.com', 'qaem-staging-api.run.app'), true);

        const activeDeviceToken = 'dev-tok-' + 'x'.repeat(40);
        const tokenHash = crypto.createHash('sha256').update(activeDeviceToken, 'utf-8').digest('hex');
        const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
        const spkiB64 = Buffer.from(publicKey.export({ format: 'der', type: 'spki' })).toString('base64url');

        const staffUser: AdminUser = {
          id: 'usr-bio-1',
          username: 'office@alqaemhajj.com',
          email: 'office@alqaemhajj.com',
          pin: 'pbkdf2$dummy',
          fullName: 'مشرف اختبار البصمة',
          role: 'الإشراف المكتبي',
          status: 'active',
          sessionVersion: 1,
          permissions: {
            managePilgrims: true,
            manageAnnouncements: false,
            managePackages: false,
            manageStaff: false,
            manageFinance: false,
            manageReligiousGuide: false,
            manageTravelKit: false,
            manageNotifications: false,
            manageGifts: false,
            manageCultural: false,
          },
          createdAt: '2026-01-01',
        };

        const devRec: TrustedDevice = {
          id: 'td-bio-1',
          userId: 'usr-bio-1',
          userEmail: 'office@alqaemhajj.com',
          userName: 'مشرف اختبار البصمة',
          deviceName: 'Pixel Staging',
          deviceType: 'mobile',
          browserName: 'Chrome',
          osName: 'Android',
          deviceTokenHash: tokenHash,
          deviceFingerprint: 'fp-bio-1',
          trustedAt: '2026-01-01',
          lastUsedAt: '2026-01-01',
          biometricEnabled: true,
          biometricCredentialId: 'cred-staging-1',
          biometricPublicKeySpki: spkiB64,
          revoked: false,
        };

        const store = createInMemoryServerStore({
          adminUsers: { [staffUser.id]: staffUser },
          trusted_devices: { [devRec.id]: devRec },
        });
        const adapter: StaffAuthAdapter = {
          store,
          listAdminUsers: async () => [staffUser],
          verifyAdmin: async () => ({ authorized: false, status: 401 }),
        };

        const app = express();
        app.use(express.json());
        registerStaffAuthRoutes(app, adapter);

        const server = http.createServer(app);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as { port: number }).port;
        const base = `http://127.0.0.1:${port}`;

        try {
          const requestAssertion = async (origin: string, rpIdToSign: string) => {
            const chResp = await fetch(`${base}/api/auth/staff/biometric/challenge`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                userId: staffUser.id,
                deviceId: devRec.id,
                credentialId: 'cred-staging-1',
                deviceToken: activeDeviceToken,
                deviceFingerprint: 'fp-bio-1',
              }),
            });
            const chData = (await chResp.json()) as any;
            const authData = Buffer.alloc(37);
            crypto.createHash('sha256').update(rpIdToSign, 'utf-8').digest().copy(authData, 0);
            authData[32] = 0x05;
            authData.writeUInt32BE(2, 33);
            const clientDataBuf = Buffer.from(
              JSON.stringify({
                type: 'webauthn.get',
                challenge: chData.challengeB64,
                origin,
              }),
              'utf-8'
            );
            const payload = Buffer.concat([authData, crypto.createHash('sha256').update(clientDataBuf).digest()]);
            const sig = crypto.sign('sha256', payload, privateKey);
            return fetch(`${base}/api/auth/staff/biometric/verify`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                challengeId: chData.challengeId,
                credentialId: 'cred-staging-1',
                clientDataJSON: clientDataBuf.toString('base64url'),
                authenticatorData: authData.toString('base64url'),
                signature: sig.toString('base64url'),
                deviceToken: activeDeviceToken,
                deviceFingerprint: 'fp-bio-1',
              }),
            });
          };

          // Bad origin -> 401
          const badOrigin = await requestAssertion('https://evil-phish.example', 'evil-phish.example');
          assert.equal(badOrigin.status, 401);

          // Valid origin but wrong rpIdHash -> 401
          const badRpId = await requestAssertion('https://staging.alqaemhajj.com', 'evil-rp.example');
          assert.equal(badRpId.status, 401);

          // Valid origin + valid rpIdHash -> 200
          const validResp = await requestAssertion('https://staging.alqaemhajj.com', 'alqaemhajj.com');
          assert.equal(validResp.status, 200);
          const validJson = (await validResp.json()) as any;
          assert.ok(String(validJson.token || '').startsWith('qaem_sess_'));
        } finally {
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      }
    );
  });

  await test('5. GCS MediaObjectStore persists public & private assets durably and Staging rejects local disk', async () => {
    // 5a. Staging + local media driver MUST throw Fail-Closed
    await withEnv(
      {
        QAEM_ENV: 'staging',
        QAEM_MEDIA_DRIVER: 'local',
        SESSION_SIGNING_SECRET: 'c'.repeat(64),
        MEDIA_SIGNING_SECRET: 'd'.repeat(64),
      },
      () => {
        const tmpApp = express();
        assert.throws(() => registerMediaRoutes(tmpApp, { store: createInMemoryServerStore() }), /FAIL-CLOSED/);
      }
    );

    // 5b. Full GCS upload/serve/private-isolation/delete/legacy-ref workflow
    await withEnv(
      {
        QAEM_ENV: 'staging',
        QAEM_MEDIA_DRIVER: 'gcs',
        SESSION_SIGNING_SECRET: 'c'.repeat(64),
        MEDIA_SIGNING_SECRET: 'd'.repeat(64),
      },
      async () => {
        const mockBucket = createMockGcsBucket();
        const gcsStore = createGcsMediaObjectStore(mockBucket);
        const mockDb = createMockAdminFirestoreDb();
        await mockDb.doc('settings/mediaStore/assets/IMG999').set({ mimeType: 'image/png', chunkCount: 1 });
        const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
        await mockDb.doc('settings/mediaStore/chunks/IMG999_0').set({ data: pngHeader.toString('base64') });

        const adminStore = createFirebaseAdminSdkStore(mockDb);
        const app = express();
        app.use(express.json({ limit: '5mb' }));
        registerMediaRoutes(app, {
          store: adminStore,
          mediaStore: gcsStore,
          skipRemoteAudit: true,
          verifyAdmin: async (req) => {
            if (req.headers.authorization === 'Bearer ok-admin') {
              return {
                authorized: true,
                status: 200,
                admin: {
                  uid: 'usr-1',
                  email: 'admin@alqaemhajj.com',
                  isAnonymous: false,
                  adminName: 'مدير النظام',
                  adminRole: 'الإدارة العامة',
                  canManageAdvisor: true,
                  canManageSettings: true,
                },
              };
            }
            return { authorized: false, status: 401, error: 'Unauthorized' };
          },
        });

        const server = http.createServer(app);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as { port: number }).port;
        const base = `http://127.0.0.1:${port}`;

        try {
          // Public upload via Admin -> stored in GCS uploads/media/...
          const pubUp = await fetch(`${base}/api/media/upload`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: 'Bearer ok-admin',
            },
            body: JSON.stringify({
              scope: 'public',
              fileHash: 'pubhash01',
              mimeType: 'image/png',
              fileName: 'banner.png',
              base64Data: pngHeader.toString('base64'),
            }),
          });
          assert.equal(pubUp.status, 200);
          const pubJson = (await pubUp.json()) as any;
          assert.equal(pubJson.storageMode, 'gcs_admin');
          assert.equal(mockBucket._files.has('uploads/media/pubhash01.png'), true);

          // Serve public file transparently from GCS
          const pubGet = await fetch(`${base}${pubJson.url}`);
          assert.equal(pubGet.status, 200);
          assert.equal(pubGet.headers.get('x-content-type-options'), 'nosniff');
          const pubBuf = Buffer.from(await pubGet.arrayBuffer());
          assert.equal(Buffer.compare(pubBuf, pngHeader), 0);

          // Private upload during registration -> private/ in GCS
          const privUp = await fetch(`${base}/api/media/upload`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              purpose: 'registration_id',
              registrationNationalId: '1012345678',
              scope: 'private',
              fileHash: 'privid01',
              mimeType: 'image/png',
              fileName: 'nid.png',
              base64Data: pngHeader.toString('base64'),
            }),
          });
          assert.equal(privUp.status, 200);
          const privJson = (await privUp.json()) as any;
          assert.equal(privJson.storageMode, 'gcs_admin');
          assert.equal(mockBucket._files.has('private/privid01.png'), true);

          // Unauthenticated request to private access URL MUST fail with 401
          const deniedPriv = await fetch(`${base}/api/media/private-access-url`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ storagePath: 'private/privid01.png' }),
          });
          assert.equal(deniedPriv.status, 401);

          // Authorized admin obtains signed URL (both proxy downloadUrl + GCS signed URL) and downloads bytes from GCS
          const okPriv = await fetch(`${base}/api/media/private-access-url`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: 'Bearer ok-admin',
            },
            body: JSON.stringify({ storagePath: 'private/privid01.png' }),
          });
          assert.equal(okPriv.status, 200);
          const okPrivJson = (await okPriv.json()) as any;
          assert.ok(okPrivJson.downloadUrl.startsWith('/api/media/private/'));
          assert.ok(String(okPrivJson.gcsSignedUrl || '').startsWith('https://storage.googleapis.com/'));

          const dlResp = await fetch(`${base}${okPrivJson.downloadUrl}`);
          assert.equal(dlResp.status, 200);
          assert.ok((dlResp.headers.get('cache-control') || '').includes('no-store'));
          assert.equal(Buffer.compare(Buffer.from(await dlResp.arrayBuffer()), pngHeader), 0);

          // Legacy-ref served via ServerStoreAdapter.getNestedDoc
          const legacyResp = await fetch(`${base}/api/media/legacy-ref/IMG999`);
          assert.equal(legacyResp.status, 200);
          assert.equal(Buffer.compare(Buffer.from(await legacyResp.arrayBuffer()), pngHeader), 0);

          // Delete from GCS physically
          const delResp = await fetch(`${base}/api/media/delete`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: 'Bearer ok-admin',
            },
            body: JSON.stringify({ storagePath: 'private/privid01.png' }),
          });
          assert.equal(delResp.status, 200);
          assert.equal(mockBucket._files.has('private/privid01.png'), false);
        } finally {
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      }
    );
  });

  await test('6. Client apiClient blocks localhost/http in production & vite.config Workbox excludes APIs with NetworkOnly', () => {
    const apiClientSrc = fs.readFileSync(path.join(process.cwd(), 'src/lib/apiClient.ts'), 'utf-8');
    assert.ok(apiClientSrc.includes('isBlockedInProd'));
    assert.ok(apiClientSrc.includes("configured.toLowerCase().includes('ais-dev-')"));
    assert.ok(apiClientSrc.includes('localhost|127\\.0\\.0\\.1'));

    const viteCfgSrc = fs.readFileSync(path.join(process.cwd(), 'vite.config.ts'), 'utf-8');
    assert.ok(viteCfgSrc.includes("handler: 'NetworkOnly'"));
    assert.ok(viteCfgSrc.includes('navigateFallbackDenylist'));
    assert.ok(viteCfgSrc.includes('/^\\/settings\\//'));

    const swPath = path.join(process.cwd(), 'dist', 'sw.js');
    if (fs.existsSync(swPath)) {
      const swContent = fs.readFileSync(swPath, 'utf-8');
      assert.ok(swContent.includes('NetworkOnly'), 'Built dist/sw.js must register NetworkOnly handler');
      assert.ok(swContent.includes('\\/api\\/'), 'Built dist/sw.js must match /api/ exclusion routes');
      assert.ok(swContent.includes('\\/settings\\/'), 'Built dist/sw.js must match /settings/ exclusion routes');
    }
  });

  await test('7. Per-Environment Readiness Matrix (4 envs), 6 IAM Domains, and Static JSON Keyfile rejection diagnostics', async () => {
    // 7a. Verify all 6 IAM domains in LEAST_PRIVILEGE_IAM_SPEC
    assert.equal(LEAST_PRIVILEGE_IAM_SPEC.signBlobPermission.permission, 'iam.serviceAccounts.signBlob');
    assert.equal(LEAST_PRIVILEGE_IAM_SPEC.secretManagerAccess.permission, 'secretmanager.versions.access');
    assert.ok(LEAST_PRIVILEGE_IAM_SPEC.secretManagerAccess.scopedSecrets.includes('SESSION_SIGNING_SECRET'));
    assert.ok(LEAST_PRIVILEGE_IAM_SPEC.secretManagerAccess.scopedSecrets.includes('MEDIA_SIGNING_SECRET'));
    assert.equal(
      LEAST_PRIVILEGE_IAM_SPEC.cloudRunServiceIdentity.stagingServiceAccount,
      'qaem-staging-api@gen-lang-client-0665824713.iam.gserviceaccount.com'
    );
    assert.equal(LEAST_PRIVILEGE_IAM_SPEC.deployerActAsSpec.permission, 'iam.serviceAccounts.actAs');

    // 7b. Static Keyfile Policy: explain staticKeyfileRejected=false when clean, and reject both file path & inline JSON
    await withEnv(
      {
        GOOGLE_APPLICATION_CREDENTIALS: undefined,
        FIREBASE_SERVICE_ACCOUNT_JSON: undefined,
        GOOGLE_APPLICATION_CREDENTIALS_JSON: undefined,
        SERVICE_ACCOUNT_KEY_PATH: undefined,
      },
      () => {
        const cleanPolicy = inspectStaticKeyfilePolicy();
        assert.equal(cleanPolicy.staticKeyfilePolicyEnforced, true);
        assert.equal(cleanPolicy.staticKeyfileDetected, false);
        assert.equal(cleanPolicy.staticKeyfileRejected, false);
        assert.equal(cleanPolicy.staticKeyfileStatus, 'clean_no_static_keyfile');
      }
    );

    await withEnv(
      {
        QAEM_ENV: 'staging',
        QAEM_FIRESTORE_DRIVER: 'admin_sdk',
        CLOUD_RUN_SERVICE_ACCOUNT: 'qaem-staging-api@gen-lang-client-0665824713.iam.gserviceaccount.com',
        FIREBASE_SERVICE_ACCOUNT_JSON: '{"type":"service_account","project_id":"gen-lang-client-0665824713"}',
      },
      async () => {
        const policy = inspectStaticKeyfilePolicy();
        assert.equal(policy.staticKeyfilePolicyEnforced, true);
        assert.equal(policy.staticKeyfileDetected, true);
        assert.equal(policy.staticKeyfileRejected, true);
        assert.equal(policy.staticKeyfileStatus, 'rejected_forbidden_static_keyfile');
        assert.ok(policy.detectedEnvVars.includes('FIREBASE_SERVICE_ACCOUNT_JSON'));
        const readiness = inspectServerAdminSdkReadiness();
        assert.equal(readiness.requiredPermissionsStatus, 'blocked_static_keyfile');
        await assert.rejects(() => assertCloudStagingFailClosedBoot({ probeMetadata: async () => null }), /FAIL-CLOSED/);
      }
    );

    // 7c. 4-Environment Readiness Matrix (Local Dev, Firebase Emulator, Cloud Staging, Production)
    const devStatus = inspectServerAdminSdkReadiness();
    const matrix = buildPerEnvironmentReadinessMatrix({ ...devStatus, ready: false });
    assert.equal(matrix.local_dev.expectedDriverMode, 'client_sdk_dev_transitional');
    assert.equal(matrix.local_dev.expectedStorageMode, 'local_dev_ephemeral');
    assert.equal(matrix.local_dev.sandboxIdentityAllowed, true);
    assert.equal(matrix.firebase_emulator.expectedDriverMode, 'emulator_rules_and_admin_sdk');
    assert.equal(matrix.firebase_emulator.verificationState, 'verified_in_emulator');
    assert.equal(matrix.cloud_staging.expectedDriverMode, 'admin_sdk');
    assert.equal(matrix.cloud_staging.expectedStorageMode, 'gcs_admin');
    assert.equal(matrix.cloud_staging.failClosedEnforced, true);
    assert.equal(matrix.cloud_staging.sandboxIdentityAllowed, false);
    assert.equal(matrix.production.verificationState, 'blocked_by_governance_until_staging_signoff');
    assert.equal(matrix.production.liveCloudReady, false);
  });

  await test('8. Staging Admin SDK CRUD probe (4 steps) & GCS media cycle probe (3 steps) + strict Fail-Closed no-fallback on error', async () => {
    await withEnv(
      {
        QAEM_ENV: 'staging',
        QAEM_FIRESTORE_DRIVER: 'admin_sdk',
        QAEM_MEDIA_DRIVER: 'gcs',
        CLOUD_RUN_SERVICE_ACCOUNT: 'qaem-staging-api@gen-lang-client-0665824713.iam.gserviceaccount.com',
        SESSION_SIGNING_SECRET: 'a'.repeat(64),
        MEDIA_SIGNING_SECRET: 'b'.repeat(64),
      },
      async () => {
        // 8a. 4-step Firestore Admin SDK CRUD probe (create -> read -> update -> delete)
        const mockDb = createMockAdminFirestoreDb();
        const crudRes = await executeStagingAdminSdkCrudProbe({
          adminDbOverride: mockDb,
          probeDocId: 'probe_staging_001',
        });
        assert.equal(crudRes.ok, true);
        assert.equal(crudRes.driverMode, 'admin_sdk');
        assert.deepEqual(crudRes.stepsCompleted, ['create', 'read', 'update', 'delete']);
        assert.equal(crudRes.fallbackToTransitionalUsed, false);

        // 8b. 3-step GCS Media probe (upload -> download -> delete)
        const mockBucket = createMockGcsBucket();
        const gcsRes = await executeStagingGcsMediaCycleProbe({
          bucketOverride: mockBucket,
          objectKey: 'private/_staging_probe_001.txt',
        });
        assert.equal(gcsRes.ok, true);
        assert.equal(gcsRes.storageMode, 'gcs_admin');
        assert.deepEqual(gcsRes.stepsCompleted, ['upload', 'download', 'delete']);
        assert.equal(gcsRes.fallbackToLocalDiskUsed, false);

        // 8c. Fail-Closed when Admin SDK or GCS throws an error (zero fallback to local/transitional)
        const failingDb = {
          collection() {
            return {
              doc() {
                return {
                  async set() {
                    throw new Error('7 PERMISSION_DENIED: Missing or insufficient permissions.');
                  },
                };
              },
            };
          },
        };
        const failedCrud = await executeStagingAdminSdkCrudProbe({
          adminDbOverride: failingDb,
          probeDocId: 'probe_fail_001',
        });
        assert.equal(failedCrud.ok, false);
        assert.equal(failedCrud.fallbackToTransitionalUsed, false);
        assert.match(String(failedCrud.error || ''), /PERMISSION_DENIED/);

        const failingBucket = {
          file() {
            return {
              async exists() {
                throw new Error('403 Forbidden: caller does not have storage.objects.get access');
              },
            };
          },
        };
        const failedGcs = await executeStagingGcsMediaCycleProbe({
          bucketOverride: failingBucket,
          objectKey: 'private/_staging_fail_001.txt',
        });
        assert.equal(failedGcs.ok, false);
        assert.equal(failedGcs.fallbackToLocalDiskUsed, false);
        assert.match(String(failedGcs.error || ''), /403 Forbidden/);
      }
    );

    // 8d. Probes MUST refuse to execute on QAEM_ENV=production
    await withEnv({ QAEM_ENV: 'production' }, async () => {
      await assert.rejects(() => executeStagingAdminSdkCrudProbe(), /يُمنع تشغيل فحص CRUD التجريبي على بيئة الإنتاج/);
      await assert.rejects(() => executeStagingGcsMediaCycleProbe(), /يُمنع تشغيل فحص GCS التجريبي على بيئة الإنتاج/);
    });
  });

  await test('9. Real firebase-admin/firestore & firebase-admin/storage client instantiation + live ais-sandbox metadata block', async () => {
    const clients = await resolveFirebaseAdminClients();
    assert.ok(clients.app, 'Real firebase-admin App instance must be initialized');
    assert.ok(clients.firestoreDb, 'Real firebase-admin Firestore client must be initialized');
    assert.ok(clients.storageBucketObj, 'Real firebase-admin Storage Bucket client must be initialized');
    assert.equal(clients.storageBucketObj.name, 'gen-lang-client-0665824713.firebasestorage.app');

    // When QAEM_FIRESTORE_DRIVER=admin_sdk and QAEM_MEDIA_DRIVER=gcs are enabled with a configured SA
    // but running inside an environment where metadata server returns ais-sandbox@*, live CRUD/GCS calls
    // must be blocked Fail-Closed without falling back to transitional/local storage.
    await withEnv(
      {
        QAEM_ENV: 'staging',
        QAEM_FIRESTORE_DRIVER: 'admin_sdk',
        QAEM_MEDIA_DRIVER: 'gcs',
        CLOUD_RUN_SERVICE_ACCOUNT: 'qaem-staging-api@gen-lang-client-0665824713.iam.gserviceaccount.com',
        SESSION_SIGNING_SECRET: 'a'.repeat(64),
        MEDIA_SIGNING_SECRET: 'b'.repeat(64),
        QAEM_SKIP_METADATA_PROBE: undefined,
      },
      async () => {
        const readiness = inspectServerAdminSdkReadiness();
        assert.equal(readiness.driverMode, 'admin_sdk');
        assert.equal(readiness.storageMode, 'gcs_admin');
        const store = getServerStore();
        const gcsStore = createGcsMediaObjectStore();
        await assert.rejects(
          () => store.getDoc('settings', 'campaign'),
          /FAIL-CLOSED ADMIN SDK|PERMISSION_DENIED/
        );
        await assert.rejects(
          () => gcsStore.exists('private/test.txt'),
          /FAIL-CLOSED GCS|Forbidden|PERMISSION_DENIED/
        );
      }
    );
  });

  console.log(`\n[Phase 7 Suite Passed: ${results.length}/${results.length} assertions]\n`);
}

runTests().catch((err) => {
  console.error('\n[Phase 7 Suite FAILED]', err);
  process.exit(1);
});
