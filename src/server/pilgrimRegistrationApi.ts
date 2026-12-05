import crypto from 'crypto';
import type express from 'express';
import type { Pilgrim } from '../types';
import {
  getServerStore,
  stripUndefinedDeep,
  type ServerStoreAdapter,
} from './serverDb';
import { recordServerAuditEvent } from './governanceApi';

/**
 * Server-Protected Pilgrim Public Registration API (Phase 6-B Requirement #1)
 *
 * Security Guarantees:
 * 1. Validates all mandatory registration fields (National ID, mobile, IBAN, names, package).
 * 2. Prevents duplicate active registrations within the same Hijri season on the server.
 * 3. Strictly strips ALL administrative, financial, transport, housing, and approval fields
 *    so a malicious client can NEVER self-approve, mark paid, or assign seats/rooms.
 * 4. Validates attachment URLs (blocks javascript:, data:, arbitrary untrusted schemes).
 * 5. Preserves exact Firestore document ID convention (`${nationalId}_${seasonYear}`) and
 *    field names without altering database schema.
 */

function normalizeDigits(val: unknown): string {
  return String(val ?? '')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 1632))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 1776))
    .trim();
}

function isSafeRegistrationMediaUrl(url: unknown): boolean {
  if (!url) return true;
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return true;
  if (/^(javascript|vbscript|data):/i.test(trimmed)) return false;
  if (
    (trimmed.startsWith('/uploads/media/') || trimmed.startsWith('/api/media/private-ref/')) &&
    !trimmed.includes('..')
  ) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function sanitizeText(val: unknown, maxLen = 200): string {
  return String(val ?? '').trim().slice(0, maxLen);
}

export interface RegisterPilgrimRegistrationOptions {
  store?: ServerStoreAdapter;
  skipRemoteAudit?: boolean;
}

export function registerPilgrimRegistrationRoutes(
  app: express.Express,
  options: RegisterPilgrimRegistrationOptions = {}
) {
  const store = options.store || getServerStore();

  const auditSafe = (params: Parameters<typeof recordServerAuditEvent>[0]) => {
    if (options.skipRemoteAudit || options.store) return;
    void recordServerAuditEvent(params);
  };

  /**
   * 1. Privacy-Preserving Duplicate Check for Active Season
   * Returns ONLY `{ exists: boolean }` — NEVER exposes pilgrim PII.
   */
  app.post('/api/public/pilgrims/check-duplicate', async (req, res) => {
    try {
      const nationalId = normalizeDigits(req.body?.nationalId);
      const seasonYear = normalizeDigits(req.body?.seasonYear || '1448').slice(0, 4) || '1448';

      if (!/^[12]\d{9}$/.test(nationalId)) {
        res.status(400).json({ error: 'رقم الهوية الوطنية أو الإقامة يجب أن يتكون من 10 أرقام ويبدأ بـ 1 أو 2.' });
        return;
      }

      const seasonalDocId = `${nationalId}_${seasonYear}`;
      let existing = await store.getDoc<Pilgrim>('pilgrims', seasonalDocId);
      if (!existing) {
        const legacy = await store.getDoc<Pilgrim>('pilgrims', nationalId);
        if (
          legacy &&
          (legacy.hajjYear === seasonYear ||
            legacy.seasonYear === seasonYear ||
            String(legacy.season || '').includes(seasonYear) ||
            !legacy.hajjYear)
        ) {
          existing = legacy;
        }
      }

      const activeExists = Boolean(
        existing && existing.status !== 'محذوف' && !existing.isDeleted
      );
      res.json({ ok: true, exists: activeExists, seasonYear });
    } catch {
      res.status(500).json({ error: 'تعذر التحقق من سجل التسجيل حالياً.' });
    }
  });

  /**
   * 2. Hardened New Pilgrim Registration Endpoint
   */
  app.post('/api/public/pilgrims/register', async (req, res) => {
    try {
      const raw = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, any>;

      // Reject explicit tampering attempts if client injects privileged admin/financial fields
      const forbiddenInjected = [
        'paymentApprovedByAdmin',
        'paymentReceived',
        'paidAmount',
        'paymentInstallments',
        'documentsReceived',
        'busNumber',
        'busSeat',
        'roomNumberMakkah',
        'roomNumberMadinah',
        'roomNumberMina',
        'flightNumberOutbound',
        'flightTicketNumber',
        'groupNumber',
        'assignedSupervisorId',
        'isDeleted',
        'adminNotes',
      ].filter((field) => {
        const v = raw[field];
        if (v === undefined || v === null || v === '' || v === false) return false;
        if (Array.isArray(v) && v.length === 0) return false;
        if (field === 'paidAmount' && Number(v) === 0) return false;
        return true;
      });

      if (raw.status && raw.status !== 'قيد المراجعة') {
        forbiddenInjected.push('status');
      }

      if (forbiddenInjected.length > 0) {
        auditSafe({
          admin: null,
          category: 'الأمان والمصادقة',
          action: 'منع محاولة حقن حقول إدارية أو مالية أثناء تسجيل حاج جديد',
          target: '/api/public/pilgrims/register',
          details: `الحقول المرفوضة: ${forbiddenInjected.join(', ')}`,
          result: 'مرفوض أمنياً',
        });
        res.status(403).json({
          error: 'غير مصرح بتعيين الحقول الإدارية أو المالية من خلال نموذج التسجيل العام.',
          rejectedFields: forbiddenInjected,
        });
        return;
      }

      const nationalId = normalizeDigits(raw.nationalId);
      const firstName = sanitizeText(raw.firstName, 80);
      const secondName = sanitizeText(raw.secondName, 80);
      const thirdName = sanitizeText(raw.thirdName, 80);
      const lastName = sanitizeText(raw.lastName, 80);
      const mobile = normalizeDigits(raw.mobile);
      const whatsapp = normalizeDigits(raw.whatsapp || mobile);
      const iban = String(raw.iban || '').replace(/\s+/g, '').toUpperCase();
      const bankAccountName = sanitizeText(raw.bankAccountName, 140);
      const bankName = sanitizeText(raw.bankName, 100);
      const seasonYear = normalizeDigits(raw.seasonYear || raw.hajjYear || '1448').slice(0, 4) || '1448';

      if (!/^[12]\d{9}$/.test(nationalId)) {
        res.status(400).json({ error: 'رقم الهوية الوطنية أو الإقامة غير صحيح (يجب أن يكون 10 أرقام ويبدأ بـ 1 أو 2).' });
        return;
      }
      if (!firstName || !lastName) {
        res.status(400).json({ error: 'الاسم الأول واسم العائلة حقول إلزامية.' });
        return;
      }
      if (!/^(\+?966|05|5|00966)?\d{8,12}$/.test(mobile.replace(/\s+/g, ''))) {
        res.status(400).json({ error: 'رقم الجوال المدخل غير صالح.' });
        return;
      }
      if (!bankAccountName || !bankName) {
        res.status(400).json({ error: 'اسم صاحب الحساب واسم البنك حقول إلزامية.' });
        return;
      }
      if (!/^SA[A-Z0-9]{22}$/.test(iban)) {
        res.status(400).json({ error: 'رقم الآيبان (IBAN) يجب أن يبدأ بـ SA ويتكون من 24 خانة.' });
        return;
      }

      if (raw.nationalIdImage && !isSafeRegistrationMediaUrl(raw.nationalIdImage)) {
        res.status(400).json({ error: 'رابط صورة الهوية غير آمن أو غير معتمد.' });
        return;
      }

      // Duplicate prevention within the active season
      const pilgrimId = `${nationalId}_${seasonYear}`;
      const existingSeasonal = await store.getDoc<Pilgrim>('pilgrims', pilgrimId);
      if (existingSeasonal && existingSeasonal.status !== 'محذوف' && !existingSeasonal.isDeleted) {
        res.status(409).json({
          error: `رقم الهوية الوطنية مسجل مسبقاً في موسم حج ${seasonYear}هـ الحالي. يرجى متابعة طلبك عبر بوابة الاستعلام.`,
        });
        return;
      }
      const existingLegacy = await store.getDoc<Pilgrim>('pilgrims', nationalId);
      if (
        existingLegacy &&
        existingLegacy.status !== 'محذوف' &&
        !existingLegacy.isDeleted &&
        (existingLegacy.hajjYear === seasonYear ||
          existingLegacy.seasonYear === seasonYear ||
          String(existingLegacy.season || '').includes(seasonYear) ||
          !existingLegacy.hajjYear)
      ) {
        res.status(409).json({
          error: `رقم الهوية الوطنية مسجل مسبقاً في موسم حج ${seasonYear}هـ الحالي. يرجى متابعة طلبك عبر بوابة الاستعلام.`,
        });
        return;
      }

      const allPilgrims = await store.listCollection<Pilgrim>('pilgrims');
      const existingRefs = new Set(
        allPilgrims.map((p) => String(p.registrationReference || '').trim()).filter(Boolean)
      );
      let seqNum = 1001 + allPilgrims.length;
      while (existingRefs.has(String(seqNum))) {
        seqNum += 1;
      }
      const registrationReference = String(seqNum);
      const selectedPackage = sanitizeText(raw.selectedPackage || raw.packageType || '', 140);
      const isAirPackage =
        selectedPackage.includes('طيران') || String(raw.transport || '').trim() === 'طائرة';

      const cleanedCompanions =
        Boolean(raw.hasMahram) && Array.isArray(raw.mahramDetails)
          ? raw.mahramDetails
              .slice(0, 10)
              .map((m: any) => ({
                name: sanitizeText(m?.name, 100),
                nationalId: normalizeDigits(m?.nationalId || '').slice(0, 15),
                relation: sanitizeText(m?.relation, 60),
              }))
              .filter((m: any) => m.name || m.nationalId || m.relation)
          : [];

      const nowIso = new Date().toISOString();
      const genderVal = raw.gender === 'أنثى' ? 'أنثى' : 'ذكر';

      // Whitelisted pilgrim record — ALL admin & financial fields strictly forced server-side
      const sanitizedPilgrim: Pilgrim = stripUndefinedDeep({
        id: pilgrimId,
        firstName,
        secondName,
        thirdName,
        lastName,
        termsAccepted: raw.termsAccepted === false ? '' : String(raw.termsAccepted || 'نعم'),
        lastHajjYear: sanitizeText(raw.lastHajjYear, 20),
        previousMarji: sanitizeText(raw.previousMarji, 80),
        englishFullName: sanitizeText(raw.englishFullName, 140) || undefined,
        nationalId,
        idIssueDate: sanitizeText(raw.idIssueDate, 30),
        idIssueDateHijri: sanitizeText(raw.idIssueDateHijri, 30),
        idExpiryDate: sanitizeText(raw.idExpiryDate, 30),
        idExpiryDateHijri: sanitizeText(raw.idExpiryDateHijri, 30),
        birthDate: sanitizeText(raw.birthDate, 30),
        birthDateHijri: sanitizeText(raw.birthDateHijri, 30),
        nationality: sanitizeText(raw.nationality || 'سعودي', 60),
        gender: genderVal,
        mobile,
        whatsapp,
        email: sanitizeText(raw.email, 140) || undefined,
        city: sanitizeText(raw.city, 80) || undefined,
        address: sanitizeText(raw.address, 220) || undefined,
        emergencyContactName: sanitizeText(raw.emergencyContactName, 100) || undefined,
        emergencyContactPhone: normalizeDigits(raw.emergencyContactPhone || '').slice(0, 20) || undefined,
        selectedPackage,
        packageType: sanitizeText(raw.packageType || selectedPackage, 100),
        transport: isAirPackage ? 'طائرة' : 'باص',
        hajjType: sanitizeText(raw.hajjType || 'حج التمتع', 60),
        hasChronicDisease: Boolean(raw.hasChronicDisease),
        chronicDiseaseDetails: sanitizeText(raw.chronicDiseaseDetails, 300) || undefined,
        bloodType: sanitizeText(raw.bloodType, 10) || undefined,
        specialNeeds: sanitizeText(raw.specialNeeds, 300) || undefined,
        currentMarji: sanitizeText(raw.currentMarji, 120) || undefined,
        customMarji: sanitizeText(raw.customMarji, 120) || undefined,
        hasMahram: Boolean(raw.hasMahram && cleanedCompanions.length > 0),
        mahramDetails: cleanedCompanions,
        madinahPrivateRoomRequested: Boolean(raw.madinahPrivateRoomRequested),
        madinahPrivateRoomNote: raw.madinahPrivateRoomRequested
          ? sanitizeText(raw.madinahPrivateRoomNote, 300)
          : '',
        bankAccountName,
        bankName,
        iban,
        ...(raw.nationalIdImage ? { nationalIdImage: String(raw.nationalIdImage).trim() } : {}),
        ...(raw.customFields && typeof raw.customFields === 'object'
          ? { customFields: raw.customFields }
          : {}),
        // Server-enforced immutable defaults
        seasonYear,
        hajjYear: seasonYear,
        season: `موسم حج ${seasonYear}هـ`,
        registrationReference,
        pilgrimSequenceNumber: allPilgrims.length + 1,
        membershipNumber: `QAEM-${seasonYear}-${registrationReference}`,
        status: 'قيد المراجعة',
        paidAmount: 0,
        paymentReceived: false,
        paymentApprovedByAdmin: false,
        documentsReceived: false,
        isDeleted: false,
        busNumber: '',
        busSeat: '',
        createdAt: nowIso.split('T')[0],
        updatedAtIso: nowIso,
      }) as unknown as Pilgrim;

      await store.setDoc('pilgrims', pilgrimId, sanitizedPilgrim);

      try {
        const sId = `season-${seasonYear}`;
        const existingSeason = await store.getDoc<any>('seasons', sId);
        const existingIds = Array.isArray(existingSeason?.linkedPilgrimIds)
          ? existingSeason.linkedPilgrimIds
          : [];
        if (!existingIds.includes(pilgrimId)) {
          await store.setDoc(
            'seasons',
            sId,
            {
              id: sId,
              hijriYear: seasonYear,
              name: existingSeason?.name || `حج ${seasonYear}هـ`,
              status: existingSeason?.status || (seasonYear === '1448' ? 'active' : 'archived'),
              linkedPilgrimIds: [...existingIds, pilgrimId],
              updatedAt: nowIso,
            },
            { merge: true }
          );
        }
      } catch {
        // Non-blocking season link
      }

      auditSafe({
        admin: null,
        category: 'بوابة الحاج والتسجيل',
        action: 'تسجيل طلب التحاق جديد بالقافلة عبر الخادم الموثق',
        target: `${firstName} ${lastName} (${nationalId})`,
        details: `الموسم: ${sanitizedPilgrim.season} | الباقة: ${selectedPackage || 'غير محدد'} | رقم المرجع: #${registrationReference}`,
        result: 'نجاح',
      });

      res.status(201).json({
        ok: true,
        pilgrim: sanitizedPilgrim,
        registrationReference,
        receiptId: `reg_${crypto.randomBytes(6).toString('hex')}`,
      });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر إتمام تسجيل الطلب حالياً.' });
    }
  });
}
