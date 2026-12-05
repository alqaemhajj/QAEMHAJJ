import { getAdminAuthHeaders } from '../lib/adminApiClient';
import { resolveApiUrl, SERVER_API_REQUIRED_ERROR } from '../lib/apiClient';
import { AdminUser, TrustedDevice } from '../types';
import { safeStorage } from './safeStorage';
import {
  computeDeviceFingerprint,
  detectDeviceEnvironment,
  getLocalTrustedToken,
} from './trustedDevices';

/**
 * WebAuthn / Biometric Authentication (Platform Authenticator Opt-In)
 *
 * Security model:
 * - Enrollment binds only the WebAuthn Credential ID + optional public key (SPKI) on the server
 *   strictly to an active Trusted Device owned by the authenticated staff member.
 * - Quick Login requests a single-use cryptographic challenge from `/api/auth/staff/biometric/challenge`,
 *   executes `navigator.credentials.get` locally in the browser, and sends the assertion to
 *   `/api/auth/staff/biometric/verify` which verifies live account & device state, consumes the
 *   challenge atomically, and issues a real signed staff session token (`qaem_sess_*`).
 */

const BIOMETRIC_BINDING_KEY = 'qaem_biometric_device_binding_v1';

export interface LocalBiometricBinding {
  userId: string;
  userEmail: string;
  userName: string;
  userRole: string;
  deviceId: string;
  credentialId: string; // Base64URL
  deviceName: string;
  enabledAt: string;
}

export interface BiometricSupportStatus {
  supported: boolean;
  platformAvailable: boolean;
  inCrossOriginIframe: boolean;
  reasonAr?: string;
}

function bufferToBase64Url(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToUint8Array(base64url: string): Uint8Array {
  const pad = '='.repeat((4 - (base64url.length % 4)) % 4);
  const base64 = (base64url + pad).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const arr = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    arr[i] = raw.charCodeAt(i);
  }
  return arr;
}

function generateChallengeBytes(size = 32): Uint8Array {
  const bytes = new Uint8Array(size);
  crypto.getRandomValues(bytes);
  return bytes;
}

function getSafeRpId(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  const host = (window.location.hostname || '').trim().toLowerCase();
  if (!host || host === '0.0.0.0') return undefined;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')) {
    return undefined;
  }
  return host;
}

function detectCrossOriginIframe(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

export async function checkBiometricSupport(): Promise<BiometricSupportStatus> {
  if (typeof window === 'undefined' || !window.isSecureContext) {
    return {
      supported: false,
      platformAvailable: false,
      inCrossOriginIframe: detectCrossOriginIframe(),
      reasonAr: 'تتطلب المصادقة بالبصمة اتصالاً آمناً عبر HTTPS.',
    };
  }

  const hasWebAuthn =
    typeof window.PublicKeyCredential !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    typeof navigator.credentials?.create === 'function' &&
    typeof navigator.credentials?.get === 'function';

  const inIframe = detectCrossOriginIframe();

  if (!hasWebAuthn) {
    return {
      supported: false,
      platformAvailable: false,
      inCrossOriginIframe: inIframe,
      reasonAr: 'هذا المتصفح لا يدعم معيار WebAuthn للمصادقة الحيوية.',
    };
  }

  let platformAvailable = false;
  try {
    if (typeof PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable === 'function') {
      platformAvailable =
        await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
    }
  } catch {
    platformAvailable = false;
  }

  return {
    supported: true,
    platformAvailable,
    inCrossOriginIframe: inIframe,
    reasonAr: !platformAvailable
      ? 'لم يتم اكتشاف مستشعر بصمة/وجه مفعل (مثل Windows Hello أو Touch ID / Face ID) على هذا الجهاز.'
      : undefined,
  };
}

export function getLocalBiometricBindings(): LocalBiometricBinding[] {
  const raw = safeStorage.getJSON<unknown>(BIOMETRIC_BINDING_KEY, []);
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is LocalBiometricBinding =>
      Boolean(item && typeof item === 'object' && (item as any).userId && (item as any).credentialId)
  );
}

function saveLocalBiometricBindings(list: LocalBiometricBinding[]): void {
  safeStorage.setJSON(BIOMETRIC_BINDING_KEY, list);
}

export function getLocalBiometricBindingForUser(userId: string): LocalBiometricBinding | null {
  if (!userId) return null;
  return getLocalBiometricBindings().find((b) => b.userId === userId) || null;
}

export function removeLocalBiometricBinding(userId: string, deviceId?: string): void {
  const current = getLocalBiometricBindings();
  const next = current.filter((b) => {
    if (b.userId !== userId) return true;
    if (deviceId && b.deviceId !== deviceId) return true;
    return false;
  });
  saveLocalBiometricBindings(next);
}

/**
 * Registers a platform biometric credential (`navigator.credentials.create`) and saves ONLY
 * the credential ID & public key on the server via `/api/auth/staff/biometric/register`.
 */
export async function enrollDeviceBiometric(params: {
  user: AdminUser;
  trustedDevice: TrustedDevice;
}): Promise<{ credentialId: string; updatedDevice: TrustedDevice }> {
  const { user, trustedDevice } = params;
  const support = await checkBiometricSupport();
  if (!support.supported) {
    throw new Error(support.reasonAr || 'المتصفح لا يدعم تسجيل البصمة الحيوية.');
  }

  const headers = await getAdminAuthHeaders();
  if (!headers.Authorization) {
    throw new Error('انتهت الجلسة الإدارية. يرجى تسجيل الدخول مجدداً.');
  }

  const cleanEmail = (user.email || user.username || 'staff@alqaemhajj.com').trim().toLowerCase();
  const challenge = generateChallengeBytes(32);
  const userIdBytes = new TextEncoder().encode(`alqaem:${user.id}`);
  const rpId = getSafeRpId();

  const publicKeyOptions: PublicKeyCredentialCreationOptions = {
    challenge: challenge as unknown as BufferSource,
    rp: {
      name: 'قافلة القائم للحج والعمرة',
      ...(rpId ? { id: rpId } : {}),
    },
    user: {
      id: userIdBytes as unknown as BufferSource,
      name: cleanEmail,
      displayName: user.fullName || cleanEmail,
    },
    pubKeyCredParams: [
      { type: 'public-key', alg: -7 }, // ES256 (ECDSA P-256)
      { type: 'public-key', alg: -257 }, // RS256
    ],
    authenticatorSelection: {
      authenticatorAttachment: 'platform',
      userVerification: 'required',
      residentKey: 'preferred',
    },
    timeout: 60000,
    attestation: 'none',
  };

  let created: Credential | null = null;
  try {
    created = await navigator.credentials.create({ publicKey: publicKeyOptions });
  } catch (err: any) {
    const errName = err?.name || '';
    const errMsg = String(err?.message || '');
    if (errName === 'NotAllowedError') {
      if (support.inCrossOriginIframe || errMsg.toLowerCase().includes('publickey-credentials')) {
        throw new Error(
          'نافذة المعاينة المضمنة (iframe) تقيّد الوصول المباشر لمستشعر البصمة. افتح البوابة في تبويب مستقل لتسجيل البصمة.'
        );
      }
      throw new Error('تم إلغاء عملية تسجيل البصمة أو انتهت المهلة. يرجى المحاولة مرة أخرى.');
    }
    if (errName === 'SecurityError') {
      throw new Error(
        'تعذر الوصول لمستشعر البصمة داخل الإطار المضمن. يرجى فتح البوابة مباشرة في نافذة مستقلة عبر HTTPS.'
      );
    }
    if (errName === 'InvalidStateError') {
      throw new Error('هذا الجهاز مسجل مسبقاً ببصمة لهذا الحساب.');
    }
    throw new Error('تعذر تفعيل البصمة على هذا الجهاز. تأكد من تفعيل Windows Hello أو Touch ID / Face ID.');
  }

  if (!created || created.type !== 'public-key') {
    throw new Error('لم يُرجع المتصفح مفتاح مصادقة حيوية صالحاً.');
  }

  const pkCred = created as PublicKeyCredential;
  const credentialId = pkCred.id || bufferToBase64Url(pkCred.rawId);
  const attestationResp = pkCred.response as AuthenticatorAttestationResponse & {
    getPublicKey?: () => ArrayBuffer | null;
  };

  let publicKeySpki: string | undefined;
  try {
    const spkiBuf = attestationResp.getPublicKey?.();
    if (spkiBuf) {
      publicKeySpki = bufferToBase64Url(spkiBuf);
    }
  } catch {
    // Some browsers omit getPublicKey(); credentialId remains verified
  }

  const env = detectDeviceEnvironment();
  const biometricLabel =
    env.osName === 'iPhone' || env.osName === 'iPad'
      ? 'Face ID / Touch ID'
      : env.osName === 'Windows'
      ? 'Windows Hello'
      : env.osName === 'macOS'
      ? 'Touch ID (macOS)'
      : env.osName === 'Android'
      ? 'بصمة جهاز Android'
      : 'البصمة الحيوية للجهاز';

  const res = await fetch(resolveApiUrl('/api/auth/staff/biometric/register'), {
    method: 'POST',
    headers,
    body: JSON.stringify({
      deviceId: trustedDevice.id,
      credentialId,
      ...(publicKeySpki ? { publicKeySpki } : {}),
      biometricLabel,
    }),
  }).catch(() => null);

  if (!res) {
    throw new Error(SERVER_API_REQUIRED_ERROR);
  }
  if (!res.ok) {
    const errJson = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(errJson.error || 'تعذر حفظ بيانات البصمة على الخادم.');
  }

  const json = (await res.json()) as { device: TrustedDevice };
  const updatedDevice = json.device || {
    ...trustedDevice,
    biometricEnabled: true,
    biometricCredentialId: credentialId,
    biometricLabel,
  };

  const existingBindings = getLocalBiometricBindings().filter((b) => b.userId !== user.id);
  saveLocalBiometricBindings([
    {
      userId: user.id,
      userEmail: cleanEmail,
      userName: user.fullName || cleanEmail,
      userRole: user.role,
      deviceId: trustedDevice.id,
      credentialId,
      deviceName: trustedDevice.deviceName,
      enabledAt: updatedDevice.biometricEnabledAt || new Date().toISOString(),
    },
    ...existingBindings,
  ]);

  return { credentialId, updatedDevice };
}

/**
 * Disables biometric login on a specific trusted device via Server API.
 */
export async function disableDeviceBiometric(
  user: AdminUser,
  trustedDevice: TrustedDevice
): Promise<TrustedDevice> {
  const headers = await getAdminAuthHeaders();
  if (!headers.Authorization || typeof fetch !== 'function') {
    throw new Error(SERVER_API_REQUIRED_ERROR);
  }

  const res = await fetch(resolveApiUrl('/api/auth/staff/biometric/disable'), {
    method: 'POST',
    headers,
    body: JSON.stringify({ deviceId: trustedDevice.id }),
  }).catch(() => null);

  if (!res) {
    throw new Error(SERVER_API_REQUIRED_ERROR);
  }
  if (!res.ok) {
    const errJson = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(errJson.error || 'تعذر إيقاف البصمة على الخادم.');
  }

  const json = (await res.json()) as { device?: TrustedDevice };
  removeLocalBiometricBinding(user.id, trustedDevice.id);

  return (
    json.device || {
      ...trustedDevice,
      biometricEnabled: false,
      biometricCredentialId: '',
      biometricPublicKeySpki: '',
    }
  );
}

/**
 * Authenticates a user on the Login Gate using server-issued single-use WebAuthn challenges:
 * 1. Requests a single-use challenge from `POST /api/auth/staff/biometric/challenge` (verifies device trust & active status).
 * 2. Executes `navigator.credentials.get` locally with the server challenge.
 * 3. Submits the assertion to `POST /api/auth/staff/biometric/verify` which verifies challenge, flags, SPKI signature & issues a real `qaem_sess_*` token.
 */
export async function verifyBiometricQuickLogin(
  binding: LocalBiometricBinding
): Promise<{ user: AdminUser; device: TrustedDevice; token: string }> {
  const support = await checkBiometricSupport();
  if (!support.supported) {
    throw new Error(support.reasonAr || 'المصادقة بالبصمة غير مدعومة على هذا المتصفح.');
  }

  const rawDeviceToken = getLocalTrustedToken(binding.userId);
  if (!rawDeviceToken || rawDeviceToken.length < 32) {
    removeLocalBiometricBinding(binding.userId);
    throw new Error(
      'تم مسح رمز الجهاز الموثوق من هذا المتصفح. يرجى تسجيل الدخول بالطريقة الاعتيادية وإعادة التوثيق.'
    );
  }

  const deviceFingerprint = await computeDeviceFingerprint();

  const challengeRes = await fetch(resolveApiUrl('/api/auth/staff/biometric/challenge'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      userId: binding.userId,
      deviceId: binding.deviceId,
      credentialId: binding.credentialId,
      deviceToken: rawDeviceToken,
      deviceFingerprint,
    }),
  }).catch(() => null);

  if (!challengeRes) {
    throw new Error(SERVER_API_REQUIRED_ERROR);
  }
  const challengeJson = (await challengeRes.json().catch(() => ({}))) as {
    error?: string;
    challengeId?: string;
    challengeB64?: string;
  };
  if (!challengeRes.ok || !challengeJson.challengeId || !challengeJson.challengeB64) {
    if (challengeRes.status === 403 || challengeRes.status === 404) {
      removeLocalBiometricBinding(binding.userId);
    }
    throw new Error(challengeJson.error || 'تعذر التحقق من صلاحية البصمة لهذا الجهاز.');
  }

  const rpId = getSafeRpId();
  let assertion: Credential | null = null;
  try {
    assertion = await navigator.credentials.get({
      publicKey: {
        challenge: base64UrlToUint8Array(challengeJson.challengeB64) as unknown as BufferSource,
        allowCredentials: [
          {
            id: base64UrlToUint8Array(binding.credentialId) as unknown as BufferSource,
            type: 'public-key',
            transports: ['internal'],
          },
        ],
        userVerification: 'required',
        timeout: 60000,
        ...(rpId ? { rpId } : {}),
      },
    });
  } catch (err: any) {
    if (err?.name === 'NotAllowedError') {
      throw new Error('تم إلغاء التحقق بالبصمة أو تعذر قراءتها. يمكنك المحاولة مجدداً أو الدخول بكلمة المرور.');
    }
    throw new Error('تعذر التحقق بالبصمة على هذا الجهاز. يرجى الدخول بالطريقة الاعتيادية.');
  }

  if (!assertion || assertion.type !== 'public-key') {
    throw new Error('فشل التحقق من استجابة المصادقة الحيوية.');
  }

  const pkAssertion = assertion as PublicKeyCredential;
  const resp = pkAssertion.response as AuthenticatorAssertionResponse;
  const returnedId = pkAssertion.id || bufferToBase64Url(pkAssertion.rawId);

  const verifyRes = await fetch(resolveApiUrl('/api/auth/staff/biometric/verify'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      challengeId: challengeJson.challengeId,
      credentialId: returnedId,
      clientDataJSON: bufferToBase64Url(resp.clientDataJSON),
      authenticatorData: bufferToBase64Url(resp.authenticatorData),
      signature: resp.signature ? bufferToBase64Url(resp.signature) : '',
      deviceToken: rawDeviceToken,
      deviceFingerprint,
    }),
  }).catch(() => null);

  if (!verifyRes) {
    throw new Error(SERVER_API_REQUIRED_ERROR);
  }
  const verifyJson = (await verifyRes.json().catch(() => ({}))) as {
    error?: string;
    token?: string;
    user?: AdminUser;
    device?: TrustedDevice;
  };
  if (!verifyRes.ok || !verifyJson.token || !verifyJson.user || !verifyJson.device) {
    if (verifyRes.status === 403) {
      removeLocalBiometricBinding(binding.userId);
    }
    throw new Error(verifyJson.error || 'فشل التحقق الخادمي من المصادقة الحيوية.');
  }

  return {
    user: verifyJson.user,
    device: verifyJson.device,
    token: verifyJson.token,
  };
}
