/**
 * Centralized API Client Configuration for Split Hosting
 * (Cloudflare Pages static frontend -> Google Cloud Run Express Node.js API)
 *
 * Security Policy (Phase 6 Hardening):
 * 1. All protected API calls resolve through `VITE_API_BASE_URL` (HTTPS-only in production).
 * 2. Silent direct-Firestore client fallbacks are DISABLED by default (`false`) so that
 *    server-side RBAC, field redaction, and audit trails can NEVER be bypassed silently.
 * 3. Any transitional fallback requires explicit opt-in via
 *    `VITE_ENABLE_LEGACY_FIRESTORE_FALLBACK=true` and is scheduled for complete removal
 *    after Staging cutover (sunset date: 2026-12-31).
 */

export const LEGACY_FIRESTORE_FALLBACK_SUNSET = '2026-12-31';

export const SERVER_API_REQUIRED_ERROR =
  'تعذر الاتصال بخادم بوابة القائم الموثّق لإتمام العملية بأمان. يرجى التحقق من الاتصال والمحاولة مرة أخرى.';

function readViteEnv(key: string): string {
  try {
    const env = (import.meta as unknown as { env?: Record<string, unknown> })?.env;
    const raw = env?.[key];
    return typeof raw === 'string' ? raw.trim() : '';
  } catch {
    return '';
  }
}

function isProdBuild(): boolean {
  try {
    const env = (import.meta as unknown as { env?: { PROD?: boolean } })?.env;
    return Boolean(env?.PROD);
  } catch {
    return false;
  }
}

/**
 * Returns the configured backend API origin (without trailing slash),
 * or empty string for same-origin deployments (e.g. integrated Cloud Run / dev server).
 */
export function getApiBaseUrl(): string {
  const configured = readViteEnv('VITE_API_BASE_URL').replace(/\/+$/, '');
  if (!configured) return '';

  // Strictly forbid non-HTTPS, localhost, 127.0.0.1, or sandbox ais-dev URLs in production/staging builds
  const isBlockedInProd =
    !configured.startsWith('https://') ||
    /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?$/i.test(configured) ||
    configured.toLowerCase().includes('ais-dev-');
  if (isProdBuild() && isBlockedInProd) {
    console.error(
      '[Security] Blocked invalid/insecure VITE_API_BASE_URL in production build:',
      configured
    );
    return '';
  }

  return configured;
}

/**
 * Resolves a relative `/api/...` path against `VITE_API_BASE_URL` when split-hosted,
 * or keeps it same-origin when running integrated server.ts.
 */
export function resolveApiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const base = getApiBaseUrl();
  return base ? `${base}${normalizedPath}` : normalizedPath;
}

/**
 * Transitional guard controlling whether client components may fall back to direct
 * browser Firestore reads/writes when the backend API is unreachable.
 *
 * OFF (`false`) BY DEFAULT — prevents silent bypass of server RBAC & field redaction.
 */
export function isLegacyDirectFirestoreFallbackAllowed(): boolean {
  return readViteEnv('VITE_ENABLE_LEGACY_FIRESTORE_FALLBACK').toLowerCase() === 'true';
}
