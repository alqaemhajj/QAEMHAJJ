import crypto from 'crypto';
import type express from 'express';
import { isCloudStagingOrProdEnvironment } from './serverDb';

export interface CorsMiddlewareOptions {
  allowedOrigins?: string[];
  allowLocalhost?: boolean;
}

export interface RateLimiterOptions {
  authWindowMs?: number;
  authMaxRequests?: number;
  mutationWindowMs?: number;
  mutationMaxRequests?: number;
  generalWindowMs?: number;
  generalMaxRequests?: number;
}

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, '').toLowerCase();
}

export function isAllowedCorsOrigin(
  origin: string,
  reqHost: string | undefined,
  options?: CorsMiddlewareOptions
): boolean {
  const cleanOrigin = normalizeOrigin(origin);
  if (!cleanOrigin) return true;

  let parsed: URL;
  try {
    parsed = new URL(cleanOrigin);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return false;
  }

  // 1. Always permit exact same host as the server receiving the request
  if (reqHost) {
    const cleanHost = reqHost.split(',')[0].trim().toLowerCase();
    if (parsed.host.toLowerCase() === cleanHost) {
      return true;
    }
  }

  // 2. Explicit allowlist via options or ALLOWED_ORIGINS / APP_URL environment variables
  const configured = new Set<string>();
  const envOrigins = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => normalizeOrigin(s))
    .filter(Boolean);
  for (const o of envOrigins) configured.add(o);

  const appUrl = normalizeOrigin(process.env.APP_URL || '');
  if (appUrl) configured.add(appUrl);

  for (const o of options?.allowedOrigins || []) {
    const n = normalizeOrigin(o);
    if (n) configured.add(n);
  }

  if (configured.has(cleanOrigin)) {
    return true;
  }

  // 3. Permit configured domain & non-cloud preview origins (HTTPS only).
  // In Cloud Staging/Production, arbitrary *.run.app wildcard origins are REJECTED unless explicitly listed.
  const allowRunAppWildcard = !isCloudStagingOrProdEnvironment();
  if (
    parsed.protocol === 'https:' &&
    ((allowRunAppWildcard && parsed.hostname.endsWith('.run.app')) ||
      parsed.hostname === 'alqaemhajj.com' ||
      parsed.hostname.endsWith('.alqaemhajj.com'))
  ) {
    return true;
  }

  // 4. Localhost origins permitted only in non-production or when explicitly enabled
  const allowLocal =
    options?.allowLocalhost !== undefined
      ? options.allowLocalhost
      : process.env.NODE_ENV !== 'production';
  if (
    allowLocal &&
    (parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '[::1]')
  ) {
    return true;
  }

  return false;
}

/**
 * Strict Origin-Checked CORS Middleware.
 * Never emits `Access-Control-Allow-Origin: *` on authenticated `/api/*` routes.
 * Rejects unknown cross-origin browser requests with HTTP 403.
 */
export function createStrictCorsMiddleware(options?: CorsMiddlewareOptions): express.RequestHandler {
  return (req, res, next) => {
    const originHeader = String(req.headers.origin || '').trim();
    if (!originHeader) {
      // Non-CORS same-origin or direct server-to-server call
      return next();
    }

    const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').trim();
    if (!isAllowedCorsOrigin(originHeader, reqHost, options)) {
      logStructuredSecurityEvent('cors_rejected', {
        origin: originHeader,
        path: req.path,
        method: req.method,
        ip: req.ip || req.socket?.remoteAddress || 'unknown',
      });
      res.status(403).json({
        error: 'مصدر الطلب (Origin) غير مصرح له بالوصول إلى واجهة الخادم.',
      });
      return;
    }

    res.setHeader('Access-Control-Allow-Origin', originHeader);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Authorization, Content-Type, X-Pilgrim-National-Id, X-Pilgrim-Reference, X-Admin-Username, X-Admin-Id'
    );
    res.setHeader('Access-Control-Max-Age', '600');

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }

    next();
  };
}

/**
 * Security Headers Middleware tailored for iframe-compatible preview & Cloud Run deployment.
 * Note: Avoids `X-Frame-Options: DENY` / `SAMEORIGIN` so embedded previews remain functional.
 */
export function securityHeadersMiddleware(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  if (req.path.startsWith('/api/')) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
  }
  next();
}

const STRICT_AUTH_PATHS = [
  '/api/admin/session',
  '/api/auth/staff/login',
  '/api/pilgrim/portal/lookup',
  '/api/crm/pilgrim/tickets',
];

/**
 * Tiered In-Memory Rate Limiter (Per-IP + Route Class).
 * - Auth / credential lookup routes: strict brute-force limit (default 20 req / 15 min)
 * - Mutation routes (POST/PATCH/PUT/DELETE): moderate limit (default 60 req / min)
 * - General read routes: standard limit (default 120 req / min)
 */
export function createTieredRateLimiter(options?: RateLimiterOptions): express.RequestHandler {
  const authWindowMs = options?.authWindowMs ?? 15 * 60 * 1000;
  const authMax = options?.authMaxRequests ?? 20;
  const mutationWindowMs = options?.mutationWindowMs ?? 60 * 1000;
  const mutationMax = options?.mutationMaxRequests ?? 60;
  const generalWindowMs = options?.generalWindowMs ?? 60 * 1000;
  const generalMax = options?.generalMaxRequests ?? 120;

  const buckets = new Map<string, { count: number; resetAt: number }>();

  const pruneIfLarge = (now: number) => {
    if (buckets.size > 10_000) {
      for (const [k, v] of buckets.entries()) {
        if (v.resetAt <= now) buckets.delete(k);
      }
    }
  };

  return (req, res, next) => {
    if (req.method === 'OPTIONS' || req.path === '/api/health') {
      return next();
    }

    const rawIp =
      String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
      req.ip ||
      req.socket?.remoteAddress ||
      'unknown';
    const fullPath = req.originalUrl ? req.originalUrl.split('?')[0] : req.path;

    const isStrictAuth = STRICT_AUTH_PATHS.some((p) => fullPath.startsWith(p));
    const isMutation =
      req.method === 'POST' ||
      req.method === 'PATCH' ||
      req.method === 'PUT' ||
      req.method === 'DELETE';

    const tier = isStrictAuth ? 'auth' : isMutation ? 'mutation' : 'general';
    const windowMs = isStrictAuth
      ? authWindowMs
      : isMutation
      ? mutationWindowMs
      : generalWindowMs;
    const maxReq = isStrictAuth ? authMax : isMutation ? mutationMax : generalMax;

    const now = Date.now();
    pruneIfLarge(now);

    const key = `${tier}:${rawIp}:${isStrictAuth ? fullPath : ''}`;
    const entry = buckets.get(key);

    if (!entry || now >= entry.resetAt) {
      buckets.set(key, { count: 1, resetAt: now + windowMs });
      res.setHeader('X-RateLimit-Limit', String(maxReq));
      res.setHeader('X-RateLimit-Remaining', String(Math.max(0, maxReq - 1)));
      return next();
    }

    if (entry.count >= maxReq) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.setHeader('X-RateLimit-Limit', String(maxReq));
      res.setHeader('X-RateLimit-Remaining', '0');
      logStructuredSecurityEvent('rate_limit_exceeded', {
        tier,
        path: fullPath,
        method: req.method,
        ip: rawIp,
        retryAfterSec,
      });
      res.status(429).json({
        error:
          tier === 'auth'
            ? 'تم تجاوز الحد الأقصى لمحاولات التحقق. يرجى الانتظار قليلاً قبل المحاولة مجدداً.'
            : 'تم تجاوز الحد المسموح للطلبات. يرجى الانتظار قليلاً والمحاولة مجدداً.',
        retryAfterSec,
      });
      return;
    }

    entry.count += 1;
    res.setHeader('X-RateLimit-Limit', String(maxReq));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, maxReq - entry.count)));
    next();
  };
}

export function logStructuredSecurityEvent(
  event: string,
  details: Record<string, string | number | boolean | undefined>
) {
  const safePayload = {
    ts: new Date().toISOString(),
    level: 'security',
    event,
    ...details,
  };
  if (process.env.NODE_ENV !== 'test') {
    console.warn(JSON.stringify(safePayload));
  }
}

export function structuredApiErrorHandler(
  err: any,
  req: express.Request,
  res: express.Response,
  _next: express.NextFunction
) {
  const status = typeof err?.status === 'number' && err.status >= 400 && err.status < 600 ? err.status : 500;
  logStructuredSecurityEvent('api_unhandled_error', {
    path: req.path,
    method: req.method,
    status,
    code: String(err?.code || err?.type || 'INTERNAL_ERROR').slice(0, 64),
  });

  if (res.headersSent) return;
  if (err?.type === 'entity.too.large') {
    res.status(413).json({ error: 'حجم البيانات المرسلة يتجاوز الحد المسموح به في هذا المسار.' });
    return;
  }
  res.status(status).json({
    error: status === 500 ? 'حدث خطأ داخلي غير متوقع في الخادم.' : String(err?.message || 'طلب غير صالح.'),
  });
}

/**
 * Structured Cloud Run JSON Request Logger (zero PII, zero tokens, zero query strings, zero bodies).
 */
export function createSafeRequestLoggerMiddleware(): express.RequestHandler {
  return (req, res, next) => {
    const start = Date.now();
    const requestId =
      String(req.headers['x-cloud-trace-context'] || req.headers['x-request-id'] || '')
        .split('/')[0]
        .trim()
        .slice(0, 64) || crypto.randomBytes(8).toString('hex');

    res.setHeader('X-Request-Id', requestId);

    res.on('finish', () => {
      if (process.env.NODE_ENV === 'test' || !req.path.startsWith('/api')) return;
      const entry = {
        ts: new Date().toISOString(),
        level: res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
        event: 'http_request',
        requestId,
        method: req.method,
        path: req.path,
        status: res.statusCode,
        durationMs: Date.now() - start,
      };
      console.log(JSON.stringify(entry));
    });

    next();
  };
}

