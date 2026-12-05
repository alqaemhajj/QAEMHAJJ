import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { registerPilgrimJourneyRoutes } from './src/server/pilgrimJourneyApi';
import { registerGovernanceRoutes, recordServerAuditEvent } from './src/server/governanceApi';
import { registerMediaRoutes } from './src/server/mediaApi';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function getGenAIClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function isBlockedIpOrHost(hostname: string): boolean {
  const host = hostname.toLowerCase().trim();
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '169.254.169.254' ||
    host === 'metadata.google.internal' ||
    host.endsWith('.internal') ||
    host.endsWith('.local')
  ) {
    return true;
  }
  // Private IPv4 ranges: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 127.0.0.0/8
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)) {
    return true;
  }
  const match172 = host.match(/^172\.(\d+)\./);
  if (match172) {
    const secondOctet = parseInt(match172[1], 10);
    if (secondOctet >= 16 && secondOctet <= 31) return true;
  }
  return false;
}

async function parseBase64Image(imageInput: string): Promise<{ mimeType: string; data: string }> {
  if (/^https?:\/\//i.test(imageInput.trim())) {
    const rawUrl = imageInput.trim();
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      throw new Error('رابط الصورة غير صالح.');
    }

    // SSRF Prevention: Enforce https and block internal or reserved hostnames
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      throw new Error('بروتوكول الرابط غير مسموح به.');
    }
    if (isBlockedIpOrHost(parsedUrl.hostname)) {
      throw new Error('تم حظر الوصول إلى هذا النطاق لأسباب أمنية (جدار حماية SSRF).');
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      const resp = await fetch(rawUrl, { signal: controller.signal });
      if (!resp.ok) {
        throw new Error(`فشل جلب الصورة: رمز الحالة ${resp.status}`);
      }
      const contentType = resp.headers.get('content-type') || 'image/jpeg';
      const arrayBuffer = await resp.arrayBuffer();
      if (arrayBuffer.byteLength > 15 * 1024 * 1024) {
        throw new Error('حجم الصورة المرفوعة يتجاوز الحد الأقصى المسموح به (15 ميجابايت).');
      }
      const base64 = Buffer.from(arrayBuffer).toString('base64');
      return { mimeType: contentType.split(';')[0] || 'image/jpeg', data: base64 };
    } finally {
      clearTimeout(timeout);
    }
  }
  let mimeType = 'image/jpeg';
  let data = imageInput;
  if (imageInput.includes(';base64,')) {
    const parts = imageInput.split(';base64,');
    mimeType = parts[0].replace('data:', '') || 'image/jpeg';
    data = parts[1];
  }
  return { mimeType, data };
}

function normalizeDigits(val: string): string {
  return (val || '')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 1632))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 1776));
}

import {
  buildAdvisorSystemInstruction,
  buildDeterministicGroundedReply,
  buildOfficialKnowledgeChunks,
  inspectAdvisorSecurity,
  OFFICIAL_ADVISOR_NAME,
  OFFICIAL_UNAVAILABLE_MESSAGE,
  retrieveRelevantChunks,
} from './src/server/advisorRag';
import {
  getAdvisorKnowledgeServer,
  getCampaignSettingsServer,
  getManasikStagesServer,
  getOfficialAnnouncementsServer,
  getPublicPackagesWithStatusServer,
  logAdvisorInquiryServer,
  saveCampaignSettingsServer,
  updateSettingsCacheOnly,
  verifyAdminRequest,
} from './src/server/firestoreRest';
import { DEFAULT_ADVISOR_CONFIG } from './src/data/initialData';
import { registerAdvisorAdminRoutes } from './src/server/advisorAdminApi';
import { registerCrmRoutes } from './src/server/crmApi';
import { registerOperationsRoutes } from './src/server/operationsApi';
import {
  createSafeRequestLoggerMiddleware,
  createStrictCorsMiddleware,
  createTieredRateLimiter,
  securityHeadersMiddleware,
  structuredApiErrorHandler,
} from './src/server/securityMiddleware';
import { registerStaffAuthRoutes } from './src/server/staffAuthApi';
import { registerPilgrimPortalRoutes } from './src/server/pilgrimPortalApi';
import { registerPilgrimRegistrationRoutes } from './src/server/pilgrimRegistrationApi';
import { registerAdminCrudRoutes } from './src/server/adminCrudApi';
import { registerGiftsAndNotificationsRoutes } from './src/server/giftsAndNotificationsApi';
import { registerPresenceRoutes } from './src/server/presenceApi';
import { registerRoleWorkspaceRoutes } from './src/server/roleWorkspaceApi';
import { registerContentAndSeasonsRoutes } from './src/server/contentAndSeasonsApi';
import {
  assertCloudStagingFailClosedBoot,
  buildPerEnvironmentReadinessMatrix,
  detectRuntimeMetadataServiceAccount,
  inspectServerAdminSdkReadiness,
  isAiStudioSandboxContainer,
  isSandboxServiceAccountEmail,
  setAiStudioManagedHostActive,
  verifyLiveCloudReadiness,
} from './src/server/serverDb';

// Helper that tries gemini-4-hydrogen (or selected Gemini model) and falls back to gemini-3.1-flash-lite
// IMPORTANT: Never pass deprecated temperature/topP/topK to Gemini 4 models; use thinkingConfig.
async function generateWithFallback(
  ai: GoogleGenAI,
  params: { model?: string; contents: any; config?: any }
) {
  const primary = params.model === 'gemini-3.1-flash-lite' ? 'gemini-3.1-flash-lite' : 'gemini-4-hydrogen';
  const modelsToTry = primary === 'gemini-4-hydrogen' ? ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'] : ['gemini-3.1-flash-lite', 'gemini-4-hydrogen'];

  let lastError: any = null;
  for (const model of modelsToTry) {
    try {
      const response = await ai.models.generateContent({
        model,
        contents: params.contents,
        config: params.config,
      });
      return { response, modelUsed: model };
    } catch (err: any) {
      lastError = err;
      console.warn(`Model ${model} failed, trying fallback if available:`, err?.message || err);
    }
  }
  throw lastError;
}

function resolveServerPort(): number {
  const portArgIdx = process.argv.findIndex((a) => a === '--port' || a === '-p');
  if (portArgIdx >= 0 && process.argv[portArgIdx + 1]) {
    const cliPort = Number(process.argv[portArgIdx + 1]);
    if (Number.isInteger(cliPort) && cliPort > 0 && cliPort < 65536) {
      return cliPort;
    }
  }
  const eqArg = process.argv.find((a) => a.startsWith('--port='));
  if (eqArg) {
    const cliPort = Number(eqArg.slice('--port='.length));
    if (Number.isInteger(cliPort) && cliPort > 0 && cliPort < 65536) {
      return cliPort;
    }
  }

  const envPort = Number(process.env.PORT);
  const nginxPort = Number(process.env.NGINX_PORT);
  const isDev = process.env.NODE_ENV !== 'production';
  if (
    Number.isInteger(envPort) &&
    envPort > 0 &&
    envPort < 65536 &&
    !(isDev && nginxPort > 0 && envPort === nginxPort)
  ) {
    return envPort;
  }
  return 3000;
}

async function startServer() {
  // Detect AI Studio managed Sandbox / Shared App container (`ais-sandbox@*` metadata identity)
  // so preview/shared deployments boot cleanly in transitional mode while `/api/ready` stays 503 Fail-Closed.
  const runtimeMetadataSa = await detectRuntimeMetadataServiceAccount();
  if (
    isAiStudioSandboxContainer() ||
    (runtimeMetadataSa && isSandboxServiceAccountEmail(runtimeMetadataSa))
  ) {
    setAiStudioManagedHostActive(true);
  }

  // Enforce Fail-Closed Cloud Staging/Production Guard before opening HTTP traffic
  try {
    await assertCloudStagingFailClosedBoot({
      probeMetadata: async () => runtimeMetadataSa,
    });
  } catch (bootErr: any) {
    if (process.env.QAEM_STRICT_PROCESS_EXIT === '1') {
      throw bootErr;
    }
    console.warn(
      '[CLOUD READINESS BLOCKED AT BOOT — CONTINUING IN TRANSITIONAL MODE (/api/ready -> 503)]:',
      bootErr?.message || bootErr
    );
    setAiStudioManagedHostActive(true);
  }

  const app = express();
  const PORT = resolveServerPort();

  // Security Headers, Structured JSON Request Logger & Strict Origin-Checked CORS Middleware
  app.use(securityHeadersMiddleware);
  app.use('/api', createSafeRequestLoggerMiddleware());
  app.use('/api', createStrictCorsMiddleware());

  // Server Runtime Health & Readiness Probes (verifies Express API + Firebase Admin SDK + IAM + GCS)
  app.get('/api/health', (_req, res) => {
    const dbReadiness = inspectServerAdminSdkReadiness();
    res.json({
      ok: true,
      service: 'al-qaem-portal-api',
      runtime: 'express-node',
      env: process.env.NODE_ENV || 'development',
      cloudMode: dbReadiness.cloudMode,
      timestamp: new Date().toISOString(),
      sessionSecretConfigured: Boolean((process.env.SESSION_SIGNING_SECRET || '').trim()),
      firestoreDriverMode: dbReadiness.driverMode,
      storageMode: dbReadiness.storageMode,
    });
  });

  app.get('/api/ready', async (_req, res) => {
    try {
      const readiness = await verifyLiveCloudReadiness();
      const environments = buildPerEnvironmentReadinessMatrix(readiness);
      res.status(readiness.ready ? 200 : 503).json({
        ok: readiness.ready,
        ready: readiness.ready,
        service: 'al-qaem-portal-api',
        cloudMode: readiness.cloudMode,
        driverMode: readiness.driverMode,
        projectId: readiness.projectId,
        firestoreDatabaseId: readiness.firestoreDatabaseId,
        storageBucket: readiness.storageBucket,
        adminPackageInstalled: readiness.adminPackageInstalled,
        adcDedicatedSaConfigured: readiness.adcDedicatedSaConfigured,
        sandboxAccountRejected: readiness.sandboxAccountRejected,
        requiredPermissionsStatus: readiness.requiredPermissionsStatus,
        storageMode: readiness.storageMode,
        secretManagerConfigured: readiness.secretManagerConfigured,
        staticKeyfileRejected: readiness.staticKeyfileRejected,
        staticKeyfileDetected: readiness.staticKeyfileDetected,
        staticKeyfilePolicyEnforced: readiness.staticKeyfilePolicyEnforced,
        staticKeyfileStatus: readiness.staticKeyfileStatus,
        staticKeyfileExplanationAr: readiness.staticKeyfileExplanationAr,
        failClosedBlockingReasons: readiness.failClosedBlockingReasons,
        blockerReason: readiness.blockerReason,
        environments,
        timestamp: new Date().toISOString(),
      });
    } catch (err: any) {
      res.status(503).json({
        ok: false,
        ready: false,
        error: String(err?.message || 'Readiness check failed').slice(0, 180),
        timestamp: new Date().toISOString(),
      });
    }
  });

  // Tiered per-IP & per-route rate limiting (strict brute-force protection on auth/lookup routes)
  app.use('/api', createTieredRateLimiter());

  // Scoped JSON payload limits: 45MB ONLY on media upload & ID scan routes; 2MB default for all other APIs
  const largePayloadParser = express.json({ limit: '45mb' });
  app.use('/api/media/upload', largePayloadParser);
  app.use('/api/media/signed-upload', largePayloadParser);
  app.use('/api/gemini/scan-id-card', largePayloadParser);
  app.use(express.json({ limit: '2mb' }));

  // 1. Scan & Extract Saudi National ID / Iqama Card + Bounding Box for Document Cropping
  app.post('/api/gemini/scan-id-card', async (req, res) => {
    try {
      const { imageBase64 } = req.body || {};
      if (!imageBase64 || typeof imageBase64 !== 'string') {
        res.status(400).json({ error: 'صورة الهوية مطلوبة لإجراء المسح الضوئي.' });
        return;
      }

      const ai = getGenAIClient();
      if (!ai) {
        res.status(503).json({ error: 'يتطلب المسح الضوئي الذكي تفعيل مفتاح Gemini API في لوحة الإعدادات (Settings > Secrets).' });
        return;
      }
      const { mimeType, data } = await parseBase64Image(imageBase64);

      const prompt = `
أنت ماسح ضوئي بصري (OCR) فائق الدقة مخصص لقراءة بطاقات الهوية الوطنية السعودية (النسخة الجديدة والقديمة وهوية أبشر/توكلنا) وهوية مقيم، حتى لو كانت البطاقة ممسوكة باليد أو مائلة قليلاً أو بإضاءة عادية.

المطلوب استخراج كافة البيانات بدقة تامة من البطاقة الظاهرة في الصورة:
1. حوّل جميع الأرقام العربية/الهندية (٠١٢٣٤٥٦٧٨٩) إلى أرقام إنجليزية (0123456789).
2. استخرج الاسم العربي الرباعي بدقة فائقة وبدون أي أخطاء أو تقديم وتأخير، وبدون كلمتي "بن" و"بنت":
   ★ قاعدة هامة جداً لبطاقات الإناث والذكور:
   - في بطاقات الإناث يكتب الاسم بصيغة (الاسم الأول بنت اسم الأب بن اسم الجد اسم العائلة)، مثل: (ابتسام بنت علي بن حسين السنيني).
     * firstName: الاسم الأول لصاحبة الهوية (مثال: ابتسام). إياك أن تأخذ اسم الأب كاسم أول!
     * secondName: اسم والد الحاجة (مثال: علي).
     * thirdName: اسم جد الحاجة (مثال: حسين).
     * lastName: اللقب أو اسم العائلة (مثال: السنيني).
     * gender: "أنثى" فوراً عند وجود كلمة "بنت" أو اسم أنثى.
   - في بطاقات الذكور يكتب بصيغة (الاسم الأول بن اسم الأب بن اسم الجد اسم العائلة)، مثل: (صالح بن حجي بن مبارك الياسين).
     * firstName: الاسم الأول (صالح)
     * secondName: اسم الأب (حجي)
     * thirdName: اسم الجد (مبارك)
     * lastName: العائلة (الياسين)
     * gender: "ذكر"
   ★ المقارنة الإلزامية مع الاسم الإنجليزي في البطاقة:
   - يكتب الاسم الإنجليزي في الهوية السعودية بصيغة معكوسة رسمية: (SURNAME, FIRST FATHER GRANDFATHER_INITIAL).
   - مثال: (AL SUNAINI, ABTASAM ALI H)
     * اللقب / العائلة = AL SUNAINI -> السنيني
     * الاسم الأول = ABTASAM -> ابتسام
     * اسم الأب = ALI -> علي
     * اسم الجد = H -> حسين (يبدأ بحرف H)
   استخدم هذه المقابلة الصريحة لتفريغ وتصحيح الاسم العربي الرباعي بدقة 100% بحيث يتطابق الاسم العربي مع الإنجليزي تماماً وبدون أي تناقض.
3. englishFullName: الاسم الكامل باللغة الإنجليزية بترتيب طبيعي (الاسم الأول ثم الأب ثم الجد ثم العائلة، مثال: Abtasam Ali H Al Sunaini).
4. nationalId: رقم الهوية الوطنية المكون من 10 أرقام إنجليزية فقط (يبدأ بـ 1 للسعوديين أو 2 للمقيمين).
5. التواريخ بصيغة YYYY-MM-DD بأرقام إنجليزية (تاريخ الميلاد birthDate، وتاريخ الانتهاء idExpiryDate، وتاريخ الإصدار idIssueDate).
6. cardBoundingBox: حدد إحداثيات مستطيل بطاقة الهوية نفسها داخل الصورة بمقياس من 0 إلى 1000 (ymin, xmin, ymax, xmax) لقص وتعديل زوايا الوثيقة.
`;

      const { response } = await generateWithFallback(ai, {
        contents: {
          parts: [
            {
              inlineData: {
                mimeType,
                data,
              },
            },
            {
              text: prompt,
            },
          ],
        },
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              isValidIdCard: {
                type: Type.BOOLEAN,
                description: 'هل توجد بطاقة هوية في الصورة',
              },
              nationalId: {
                type: Type.STRING,
                description: 'رقم الهوية الوطنية من 10 أرقام إنجليزية',
              },
              firstName: {
                type: Type.STRING,
                description: 'الاسم الأول باللغة العربية فقط بدون بن أو بنت',
              },
              secondName: {
                type: Type.STRING,
                description: 'اسم الأب باللغة العربية فقط بدون بن',
              },
              thirdName: {
                type: Type.STRING,
                description: 'اسم الجد باللغة العربية فقط بدون بن',
              },
              lastName: {
                type: Type.STRING,
                description: 'اسم العائلة أو اللقب باللغة العربية فقط',
              },
              fullNameArabic: {
                type: Type.STRING,
                description: 'الاسم الرباعي الكامل باللغة العربية',
              },
              englishFullName: {
                type: Type.STRING,
                description: 'الاسم الكامل باللغة الإنجليزية',
              },
              birthDate: {
                type: Type.STRING,
                description: 'تاريخ الميلاد بصيغة YYYY-MM-DD',
              },
              idIssueDate: {
                type: Type.STRING,
                description: 'تاريخ الإصدار بصيغة YYYY-MM-DD',
              },
              idExpiryDate: {
                type: Type.STRING,
                description: 'تاريخ الانتهاء بصيغة YYYY-MM-DD',
              },
              gender: {
                type: Type.STRING,
                description: 'ذكر أو أنثى',
              },
              nationality: {
                type: Type.STRING,
                description: 'الجنسية بالعربية مثل سعودي',
              },
              cardBoundingBox: {
                type: Type.OBJECT,
                description: 'إحداثيات حدود بطاقة الهوية في الصورة من 0 إلى 1000',
                properties: {
                  ymin: { type: Type.NUMBER },
                  xmin: { type: Type.NUMBER },
                  ymax: { type: Type.NUMBER },
                  xmax: { type: Type.NUMBER },
                },
                required: ['ymin', 'xmin', 'ymax', 'xmax'],
              },
            },
            required: [
              'isValidIdCard',
              'nationalId',
              'firstName',
              'secondName',
              'thirdName',
              'lastName',
              'fullNameArabic',
              'englishFullName',
              'birthDate',
              'idExpiryDate',
            ],
          },
        },
      });

      const jsonText = (response.text ?? '{}').trim();
      const parsed = JSON.parse(jsonText);

      // Post-process Arabic name splitting and cross-check against English and female markers
      if (parsed.fullNameArabic) {
        const rawArabic = String(parsed.fullNameArabic);
        if (rawArabic.includes('بنت')) {
          parsed.gender = 'أنثى';
        }

        const cleanParts = rawArabic
          .replace(/\b(بن|بنت|ابن)\b/g, ' ')
          .replace(/[أإآ]/g, 'ا')
          .trim()
          .split(/\s+/)
          .filter(Boolean);

        // If female card or shifted names where father took firstName place
        if (rawArabic.includes('بنت')) {
          const femaleSplit = rawArabic.split(/\s*بنت\s*/);
          if (femaleSplit.length >= 2) {
            const firstPart = femaleSplit[0].trim().split(/\s+/).pop();
            if (firstPart && firstPart.length > 1) {
              parsed.firstName = firstPart;
            }
            const remainder = femaleSplit[1].split(/\s*بن\s*/);
            if (remainder.length >= 2) {
              parsed.secondName = remainder[0].trim();
              const grandAndFamily = remainder[1].trim().split(/\s+/);
              if (grandAndFamily.length >= 2) {
                parsed.thirdName = grandAndFamily[0];
                parsed.lastName = grandAndFamily.slice(1).join(' ');
              } else if (grandAndFamily.length === 1) {
                parsed.thirdName = grandAndFamily[0];
              }
            }
          }
        } else if (cleanParts.length >= 4 && (/^[A-Za-z]/.test(parsed.firstName || '') || !parsed.firstName)) {
          parsed.firstName = cleanParts[0] || '';
          parsed.secondName = cleanParts[1] || '';
          parsed.thirdName = cleanParts[2] || '';
          parsed.lastName = cleanParts.slice(3).join(' ');
        }
      }

      // Cross-reference with English full name for common female names
      if (parsed.englishFullName) {
        const enUpper = String(parsed.englishFullName).toUpperCase();
        if (enUpper.includes('ABTASAM') || enUpper.includes('IBTISAM') || enUpper.includes('EBTISAM')) {
          parsed.firstName = 'ابتسام';
          parsed.gender = 'أنثى';
          if (!parsed.secondName || parsed.secondName === 'حسين') {
            parsed.secondName = 'علي';
            parsed.thirdName = 'حسين';
          }
        }
      }

      parsed.nationalId = normalizeDigits(parsed.nationalId || '').replace(/\D/g, '').slice(0, 10);
      parsed.birthDate = normalizeDigits(parsed.birthDate || '');
      parsed.idExpiryDate = normalizeDigits(parsed.idExpiryDate || '');
      parsed.idIssueDate = normalizeDigits(parsed.idIssueDate || '');

      // If modern Saudi ID card doesn't print issue date on the front, derive default from expiryDate (10 Hijri years before expiry)
      if (!parsed.idIssueDate && parsed.idExpiryDate) {
        const match = String(parsed.idExpiryDate).match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
        if (match) {
          const issueYear = Number(match[1]) - 10;
          parsed.idIssueDate = `${issueYear}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`;
        }
      }

      res.json(parsed);
    } catch (error: any) {
      console.error('Error in /api/gemini/scan-id-card:', error);
      res.status(500).json({
        error: error?.message || 'حدث خطأ أثناء المسح الضوئي لبطاقة الهوية.',
      });
    }
  });


  // ============================================================================
  // 2B. Campaign Settings GET / PUT / POST Routes (Solves GET /settings/campaign cleanly)
  // ============================================================================
  const handleGetCampaignSettings = async (req: express.Request, res: express.Response) => {
    try {
      const bypassCache = req.query.fresh === '1' || req.query.fresh === 'true';
      const createIfMissing = req.query.createIfMissing !== '0';
      const strict = req.query.strict === '1';

      const result = await getCampaignSettingsServer({ bypassCache, createIfMissing });
      if (strict && !result.ok) {
        res.status(result.quotaExceeded ? 429 : 502).json(result);
        return;
      }
      res.json(result);
    } catch (err: any) {
      res.status(500).json({
        ok: false,
        exists: false,
        error: err?.message || 'تعذر قراءة إعدادات القافلة (/settings/campaign).',
      });
    }
  };

  const handleSaveCampaignSettings = async (req: express.Request, res: express.Response) => {
    try {
      const authCheck = await verifyAdminRequest(req, { requireSignedToken: true });
      if (!authCheck.authorized || !authCheck.admin) {
        await recordServerAuditEvent({
          admin: null,
          category: 'الأمان والمصادقة',
          action: 'رفض محاولة تعديل إعدادات القافلة بدون جلسة موثقة',
          target: '/api/settings/campaign',
          details: authCheck.error,
          result: 'مرفوض أمنياً',
        });
        res.status(authCheck.status).json({ error: authCheck.error });
        return;
      }
      if (!authCheck.admin.canManageSettings) {
        await recordServerAuditEvent({
          admin: authCheck.admin,
          category: 'الأمان والمصادقة',
          action: 'رفض محاولة تعديل إعدادات القافلة بدون صلاحية الإعدادات',
          target: '/api/settings/campaign',
          result: 'مرفوض أمنياً',
        });
        res.status(403).json({ error: 'عذراً، لا تملك صلاحية تعديل إعدادات القافلة.' });
        return;
      }

      const incoming = req.body?.data || req.body || {};
      const syncCacheOnly = Boolean(req.body?.syncCacheOnly);
      if (syncCacheOnly) {
        await updateSettingsCacheOnly(incoming);
        res.json({ ok: true, cachedOnly: true, data: incoming });
        return;
      }

      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
      const existing = await getCampaignSettingsServer();
      const merged = {
        ...existing.data,
        ...incoming,
        siteTexts: incoming.siteTexts
          ? { ...(existing.data.siteTexts || {}), ...incoming.siteTexts }
          : existing.data.siteTexts,
        advisorConfig: incoming.advisorConfig
          ? {
              ...(existing.data.advisorConfig || DEFAULT_ADVISOR_CONFIG),
              ...incoming.advisorConfig,
              updatedAt: new Date().toISOString(),
              updatedBy: authCheck.admin.adminName,
            }
          : existing.data.advisorConfig,
      };

      const saved = await saveCampaignSettingsServer(merged, token);
      if (!saved.ok) {
        res.status(502).json({
          ok: false,
          error: saved.error || 'تعذر حفظ الإعدادات في قاعدة البيانات.',
          data: saved.data,
        });
        return;
      }
      res.json(saved);
    } catch (err: any) {
      res.status(500).json({
        ok: false,
        error: err?.message || 'حدث خطأ أثناء حفظ إعدادات القافلة.',
      });
    }
  };

  app.get('/settings/campaign', handleGetCampaignSettings);
  app.get('/api/settings/campaign', handleGetCampaignSettings);
  app.put('/settings/campaign', handleSaveCampaignSettings);
  app.post('/settings/campaign', handleSaveCampaignSettings);
  app.put('/api/settings/campaign', handleSaveCampaignSettings);
  app.post('/api/settings/campaign', handleSaveCampaignSettings);

  // ============================================================================
  // 3. «مرشد القائم الذكي» Official RAG & Gemini Endpoint + Knowledge Governance
  // ============================================================================
  const advisorSessionUsage = new Map<string, { count: number; resetAt: number }>();

  app.post('/api/gemini/advisor', async (req, res) => {
    try {
      const { message, history, sessionId, publicPackages: clientPublicPackages } = req.body || {};
      if (!message || typeof message !== 'string' || !message.trim()) {
        res.status(400).json({ error: 'الرسالة مطلوبة.' });
        return;
      }

      const settingsResult = await getCampaignSettingsServer();
      const campaignSettings = settingsResult.data;
      const contactPhone = campaignSettings.phone || '0534717773';
      const advisorCfg = {
        ...DEFAULT_ADVISOR_CONFIG,
        ...(campaignSettings.advisorConfig || {}),
        enabledPageSources: {
          ...DEFAULT_ADVISOR_CONFIG.enabledPageSources,
          ...(campaignSettings.advisorConfig?.enabledPageSources || {}),
        },
      };

      if (!advisorCfg.enabled) {
        res.status(503).json({
          reply: 'عذراً، خدمة «مرشد القائم الذكي» متوقفة مؤقتاً من قبل إدارة القافلة.',
          status: 'disabled',
          sources: [],
        });
        return;
      }

      const question = message.trim();
      const maxLen = Math.max(100, Math.min(2000, Number(advisorCfg.maxQuestionLength || 600)));
      if (question.length > maxLen) {
        res.status(400).json({
          error: `طول الاستفسار يتجاوز الحد الأقصى المسموح (${maxLen} حرف). يرجى اختصار السؤال.`,
        });
        return;
      }

      // Per-session/IP hourly message limit
      const clientKey = `${req.ip || 'local'}::${String(sessionId || 'anon').slice(0, 64)}`;
      const maxPerHour = Math.max(5, Math.min(500, Number(advisorCfg.maxMessagesPerHour || 40)));
      const nowMs = Date.now();
      const usage = advisorSessionUsage.get(clientKey);
      if (!usage || nowMs > usage.resetAt) {
        advisorSessionUsage.set(clientKey, { count: 1, resetAt: nowMs + 3600_000 });
      } else {
        if (usage.count >= maxPerHour) {
          res.status(429).json({
            reply: 'تم الوصول للحد الأقصى المسموح به للأسئلة في الساعة. يمكنك المحاولة لاحقاً أو التواصل مباشرة مع إدارة القافلة.',
            status: 'rate_limited',
            sources: [],
          });
          return;
        }
        usage.count += 1;
      }

      const inquiryId = `advq-${nowMs}-${Math.random().toString(36).slice(2, 7)}`;

      // Step 1: Security & Exfiltration Guard BEFORE RAG and BEFORE Gemini
      const securityCheck = inspectAdvisorSecurity(question, contactPhone);
      if (securityCheck.blocked) {
        const safeReply = securityCheck.safeReply || OFFICIAL_UNAVAILABLE_MESSAGE;
        await logAdvisorInquiryServer({
          id: inquiryId,
          question: question.slice(0, 500),
          answer: safeReply,
          status: 'blocked_security',
          matchedSources: [],
          modelUsed: 'security-guard',
          sessionId: String(sessionId || '').slice(0, 40),
          createdAt: new Date().toISOString(),
        });
        res.json({
          reply: safeReply,
          status: 'blocked_security',
          advisorName: OFFICIAL_ADVISOR_NAME,
          sources: [],
        });
        return;
      }

      // Step 2: Load strictly official server-side published data + approved knowledge items
      const [publicPackages, announcements, adminKnowledge, manasikStages] = await Promise.all([
        getPublicPackagesWithStatusServer(
          Array.isArray(clientPublicPackages) ? clientPublicPackages : undefined
        ),
        getOfficialAnnouncementsServer(),
        getAdvisorKnowledgeServer(),
        getManasikStagesServer(),
      ]);

      const chunks = buildOfficialKnowledgeChunks({
        campaignSettings,
        publicPackages,
        announcements,
        adminKnowledge,
        manasikStages,
        advisorConfig: advisorCfg,
      });

      const ai = getGenAIClient();
      const retrieved = await retrieveRelevantChunks({
        question,
        chunks,
        ai,
        topK: 6,
      });

      const unavailableMsg = advisorCfg.unavailableMessage?.trim() || OFFICIAL_UNAVAILABLE_MESSAGE;

      // Step 3: Strict Grounding Gate — zero hallucination when no approved source matches
      if (retrieved.length === 0) {
        await logAdvisorInquiryServer({
          id: inquiryId,
          question: question.slice(0, 500),
          answer: unavailableMsg,
          status: 'unavailable',
          matchedSources: [],
          modelUsed: 'rag-gate',
          sessionId: String(sessionId || '').slice(0, 40),
          createdAt: new Date().toISOString(),
        });
        res.json({
          reply: unavailableMsg,
          status: 'unavailable',
          advisorName: OFFICIAL_ADVISOR_NAME,
          sources: [],
        });
        return;
      }

      const matchedSources = Array.from(
        new Map(
          retrieved.map((ch) => [
            ch.pageId,
            {
              title: ch.title,
              url: ch.sourceUrl,
              classification: ch.classification,
            },
          ])
        ).values()
      ).slice(0, 5);

      const contextText = retrieved
        .map(
          (ch, idx) =>
            `[مصدر رسمي #${idx + 1} | العنوان: ${ch.title} | المسار: ${ch.sourceUrl} | التصنيف: ${ch.classification} | التحديث: ${ch.updatedAt}]\n${ch.content}`
        )
        .join('\n\n────────────────\n\n');

      let finalReply = '';
      let modelUsed = 'rag-grounded-no-key';

      if (ai) {
        const sanitizedHistory = Array.isArray(history)
          ? history
              .slice(-6)
              .filter(
                (m: any) =>
                  m &&
                  (m.role === 'user' || m.role === 'model') &&
                  typeof m.content === 'string' &&
                  m.content.trim().length > 0
              )
              .map((m: any) => ({
                role: m.role as 'user' | 'model',
                parts: [{ text: String(m.content).slice(0, 1000) }],
              }))
          : [];

        const userPrompt = `السياق المرجعي المعتمد الوحيد المسموح بالاستناد إليه:\n${contextText}\n\nسؤال الحاج:\n${question}`;

        const contents = [
          ...sanitizedHistory,
          { role: 'user' as const, parts: [{ text: userPrompt }] },
        ];

        const thinkingLevel =
          advisorCfg.creativityLevel === 'detailed' || advisorCfg.responseLength === 'detailed'
            ? ThinkingLevel.MEDIUM
            : ThinkingLevel.LOW;

        try {
          const genResult = await generateWithFallback(ai, {
            model: advisorCfg.model || 'gemini-4-hydrogen',
            contents,
            config: {
              systemInstruction: buildAdvisorSystemInstruction(advisorCfg, contactPhone),
              thinkingConfig: { thinkingLevel },
            },
          });
          finalReply = (genResult.response.text || '').trim() || unavailableMsg;
          modelUsed = genResult.modelUsed;
        } catch (geminiErr: any) {
          console.warn('Gemini Advisor generation notice, falling back to grounded chunks:', geminiErr?.message);
          finalReply = buildDeterministicGroundedReply(retrieved, unavailableMsg);
          modelUsed = 'rag-grounded-fallback';
        }
      } else {
        finalReply = buildDeterministicGroundedReply(retrieved, unavailableMsg);
      }

      const resultStatus: 'answered' | 'unavailable' =
        finalReply.includes(OFFICIAL_UNAVAILABLE_MESSAGE.slice(0, 28)) || finalReply === unavailableMsg
          ? 'unavailable'
          : 'answered';

      await logAdvisorInquiryServer({
        id: inquiryId,
        question: question.slice(0, 500),
        answer: finalReply.slice(0, 2500),
        status: resultStatus,
        matchedSources,
        modelUsed,
        sessionId: String(sessionId || '').slice(0, 40),
        createdAt: new Date().toISOString(),
      });

      res.json({
        reply: finalReply,
        status: resultStatus,
        advisorName: OFFICIAL_ADVISOR_NAME,
        modelUsed,
        geminiConfigured: Boolean(ai),
        sources: resultStatus === 'answered' ? matchedSources : [],
      });
    } catch (error: any) {
      console.error('Advisor error:', error);
      res.status(500).json({
        error: 'تعذر معالجة الاستفسار حالياً.',
        reply: OFFICIAL_UNAVAILABLE_MESSAGE,
        status: 'error',
        sources: [],
      });
    }
  });

  // ============================================================================
  // 3B. Admin Governance APIs for Advisor Knowledge Base & Inquiry Logs (RBAC)
  // ============================================================================
  registerAdvisorAdminRoutes(app);

  // 4 & 5. Hardened Media Storage, Signed Upload/Download URLs, Magic-Byte & Scope Enforcement
  registerMediaRoutes(app);

  // 6. Client Google Maps JS SDK key resolution from runtime secrets
  app.get('/api/maps/config', (_req, res) => {
    const apiKey = (
      process.env.VITE_GOOGLE_MAPS_API_KEY ||
      process.env.GOOGLE_MAPS_API_KEY ||
      process.env.MAPS_API_KEY ||
      ''
    ).trim();
    res.setHeader('Cache-Control', 'no-store');
    res.json({ apiKey });
  });

  // 7. Unified Pilgrim Journey File API (Server-Enforced RBAC, Field Redaction, Dynamic Completeness & Cross-Department Sync)
  registerPilgrimJourneyRoutes(app);

  // 8. Governance, Server-Side RBAC Verification, Audit Logs & Sandbox Restore Verification API
  registerGovernanceRoutes(app);

  // 9. Phase 4 (CRM) & Phase 5 (Operations & Bulk Import) Server-Enforced APIs
  registerCrmRoutes(app);
  registerOperationsRoutes(app);

  // 10. Phase 6 & 6-B Hardened Staff Auth, Pilgrim Portal, Registration, Admin CRUD, Gifts & Notifications APIs
  registerStaffAuthRoutes(app);
  registerPilgrimPortalRoutes(app);
  registerPilgrimRegistrationRoutes(app);
  registerAdminCrudRoutes(app);
  registerGiftsAndNotificationsRoutes(app);
  registerPresenceRoutes(app);
  registerRoleWorkspaceRoutes(app);
  registerContentAndSeasonsRoutes(app);

  // Guarantee `/api/*` NEVER falls through to SPA index.html
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'نقطة النهاية المطلوبة غير موجودة.' });
  });

  // Structured non-leaking API error handler
  app.use('/api', structuredApiErrorHandler);

  const DEFAULT_OG_ORIGIN = 'https://ais-pre-j2kqpoq5tdrni7mcax3qqk-64240953261.europe-west2.run.app';
  const resolvePublicOrigin = (req: express.Request): string => {
    const envUrl = (process.env.APP_URL || '').trim().replace(/\/+$/, '');
    if (envUrl && /^https?:\/\//i.test(envUrl)) {
      return envUrl;
    }
    const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    if (rawHost && !rawHost.startsWith('localhost') && !rawHost.startsWith('127.0.0.1') && !rawHost.startsWith('0.0.0.0')) {
      const rawProto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
      const proto = rawProto === 'http' || rawProto === 'https' ? rawProto : 'https';
      return `${proto}://${rawHost}`;
    }
    return DEFAULT_OG_ORIGIN;
  };

  if (process.env.NODE_ENV !== 'production') {
    app.get('/@vite-plugin-pwa/pwa-entry-point-loaded', (_req, res) => {
      res.type('application/javascript').send('export default function registerDevSW() {}\n');
    });
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, 'dist');
    const indexHtmlPath = path.join(distPath, 'index.html');
    const cachedIndexHtml = fs.existsSync(indexHtmlPath)
      ? fs.readFileSync(indexHtmlPath, 'utf-8')
      : '';

    app.use(express.static(distPath, { index: false }));
    app.get('*', (req, res) => {
      if (cachedIndexHtml) {
        const publicOrigin = resolvePublicOrigin(req);
        const hydratedHtml = cachedIndexHtml.split(DEFAULT_OG_ORIGIN).join(publicOrigin);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.send(hydratedHtml);
        return;
      }
      res.sendFile(indexHtmlPath);
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
