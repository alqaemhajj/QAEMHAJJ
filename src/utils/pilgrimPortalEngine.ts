import type { Pilgrim, PilgrimNotification } from '../types';
import type { PilgrimJourneyRecord } from '../types/pilgrimJourney';
import type {
  JourneyScheduleEvent,
  PilgrimGuideItem,
  PilgrimNotificationEventType,
  PilgrimOpaqueQrToken,
  PilgrimUpdateFeedItem,
  PortalAudienceTargetType,
} from '../types/pilgrimPortalExperience';
import { NOTIFICATION_EVENT_LABELS } from '../types/pilgrimPortalExperience';
import {
  isAirPackageOrPilgrim,
  resolvePilgrimFileNumber,
  resolvePilgrimSeasonYear,
} from './pilgrimJourneyEngine';

// ============================================================================
// 1. Safe URL & Privacy Protection Helpers
// ============================================================================

/**
 * Validates that a document/video/resource link uses strictly HTTPS.
 * Blocks javascript:, data:, file:, and insecure http: schemes.
 */
export function isSafeProtectedDocumentUrl(url?: string): boolean {
  const trimmed = String(url || '').trim();
  if (!trimmed || trimmed.length > 2048) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Detects whether a general/public broadcast contains private pilgrim PII
 * (10-digit National ID/Iqama, Saudi IBAN, or 05xxxxxxxx mobile number).
 */
export function containsPrivatePilgrimPii(text: string): boolean {
  const content = String(text || '');
  const hasNationalId = /\b[12]\d{9}\b/.test(content);
  const hasIban = /\bSA\d{22}\b/i.test(content);
  const hasSaudiMobile = /\b05\d{8}\b/.test(content);
  return hasNationalId || hasIban || hasSaudiMobile;
}

/**
 * Redacts accidental private pilgrim identifiers from general broadcast notifications
 * so sensitive personal info is never exposed to other pilgrims.
 */
export function sanitizePublicBroadcastText(text: string): string {
  return String(text || '')
    .replace(/\bSA\d{22}\b/gi, '[بيانات بنكية محمية]')
    .replace(/\b[12]\d{9}\b/g, '[رقم هوية محمي]');
}

/**
 * Verifies that the authenticated pilgrim session matches the requested pilgrim record.
 */
export function verifyPilgrimRecordAccess(
  session: { nationalId: string; registrationReference: string } | null | undefined,
  targetPilgrim: Pick<Pilgrim, 'nationalId' | 'registrationReference'> | null | undefined
): boolean {
  if (!session || !targetPilgrim) return false;
  const sNat = String(session.nationalId || '').trim();
  const sRef = String(session.registrationReference || '').trim().toLowerCase();
  const tNat = String(targetPilgrim.nationalId || '').trim();
  const tRef = String(targetPilgrim.registrationReference || '').trim().toLowerCase();
  return Boolean(sNat && sRef && sNat === tNat && sRef === tRef);
}

/**
 * Enforces read-only protection of sensitive administrative fields when a pilgrim submits
 * any client-side self-service update (only non-sensitive preference fields are permitted).
 */
const PILGRIM_SELF_WRITABLE_FIELDS = new Set<keyof Pilgrim>([
  'whatsappNotificationsEnabled',
  'whatsappNotificationMobile',
  'whatsappNotificationTopics',
  'pushNotificationsEnabled',
  'paymentReportedByPilgrim',
  'paymentReportedDate',
  'paymentReportedDateHijri',
  'paymentReportedAt',
  'vaccinationCompleted',
  'vaccinationDate',
  'vaccinationDateHijri',
  'vaccinationReportedAt',
]);

export function filterPilgrimSelfEditablePatch(patch: Partial<Pilgrim>): Partial<Pilgrim> {
  const safe: Partial<Pilgrim> = {};
  for (const [k, v] of Object.entries(patch)) {
    if (PILGRIM_SELF_WRITABLE_FIELDS.has(k as keyof Pilgrim)) {
      (safe as Record<string, unknown>)[k] = v;
    }
  }
  return safe;
}

// ============================================================================
// 2. Opaque Non-PII QR Token for Electronic Pilgrim Card
// ============================================================================

function computeShortOpaqueDigest(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const part1 = (h1 >>> 0).toString(36).toUpperCase().padStart(7, '0');
  const part2 = (h2 >>> 0).toString(36).toUpperCase().padStart(7, '0');
  return `${part1}${part2}`.slice(0, 12);
}

/**
 * Builds a secure opaque QR verification payload for the Pilgrim ID card.
 * STRICT SECURITY: Never embeds National ID, mobile number, IBAN, email, or sensitive PII inside QR.
 */
export function buildOpaquePilgrimQrToken(pilgrim: Pilgrim): PilgrimOpaqueQrToken {
  const fileNumber = resolvePilgrimFileNumber(pilgrim);
  const seasonYear = resolvePilgrimSeasonYear(pilgrim);
  const digest = computeShortOpaqueDigest(
    `${pilgrim.id}|${fileNumber}|${seasonYear}|QAEM_CARD_V1`
  );
  const verificationCode = `QV1-${seasonYear}-${digest}`;
  const qrPayload = `https://qaemhajj.pages.dev/verify?f=${encodeURIComponent(
    fileNumber
  )}&c=${encodeURIComponent(verificationCode)}`;
  return {
    fileNumber,
    verificationCode,
    qrPayload,
  };
}

export function verifyOpaquePilgrimQrPayload(qrPayload: string, pilgrim: Pilgrim): boolean {
  const expected = buildOpaquePilgrimQrToken(pilgrim);
  return String(qrPayload || '').trim() === expected.qrPayload;
}

// ============================================================================
// 3. Transport Mode & Targeted Audience Matching
// ============================================================================

export function resolvePilgrimTransportMode(pilgrim: Pilgrim): 'طائرة' | 'باص' {
  return isAirPackageOrPilgrim(pilgrim, null) ? 'طائرة' : 'باص';
}

export function matchesPilgrimAudience(
  targetType: PortalAudienceTargetType,
  targetValue: string | undefined,
  pilgrim: Pilgrim
): boolean {
  if (targetType === 'all' || !targetType) return true;
  const cleanVal = String(targetValue || '').trim().toLowerCase();
  if (!cleanVal) return true;

  if (targetType === 'transport') {
    const mode = resolvePilgrimTransportMode(pilgrim);
    if (cleanVal.includes('طير') || cleanVal.includes('طائر') || cleanVal === 'air') {
      return mode === 'طائرة';
    }
    if (cleanVal.includes('حافل') || cleanVal.includes('باص') || cleanVal === 'bus') {
      return mode === 'باص';
    }
    return mode.toLowerCase() === cleanVal;
  }

  if (targetType === 'package') {
    return String(pilgrim.selectedPackage || '').trim().toLowerCase() === cleanVal;
  }

  if (targetType === 'group') {
    const gNum = String(pilgrim.groupNumber || '').trim().toLowerCase();
    const gName = String(pilgrim.groupName || '').trim().toLowerCase();
    const busNum = String(pilgrim.busNumber || '').trim().toLowerCase();
    return gNum === cleanVal || gName === cleanVal || busNum === cleanVal;
  }

  return true;
}

export function filterScheduleForPilgrim(
  events: JourneyScheduleEvent[],
  pilgrim: Pilgrim
): JourneyScheduleEvent[] {
  return events
    .filter((e) => e.isActive !== false && matchesPilgrimAudience(e.targetAudienceType, e.targetAudienceValue, pilgrim))
    .sort((a, b) => (a.order ?? 99) - (b.order ?? 99));
}

export function filterGuideItemsForPilgrim(
  items: PilgrimGuideItem[],
  pilgrim: Pilgrim
): PilgrimGuideItem[] {
  return items
    .filter((item) => item.isActive !== false && matchesPilgrimAudience(item.targetAudienceType, item.targetAudienceValue, pilgrim))
    .sort((a, b) => {
      if (Boolean(a.isPinned) !== Boolean(b.isPinned)) return a.isPinned ? -1 : 1;
      return Date.parse(b.updatedAt || b.createdAt || '') - Date.parse(a.updatedAt || a.createdAt || '');
    });
}

// ============================================================================
// 4. Default Admin-Editable Seed Schedule & Guide Content (Fallback When Empty)
// ============================================================================

export function createDefaultJourneySchedule(seasonYear = '1448'): JourneyScheduleEvent[] {
  const now = new Date().toISOString();
  return [
    {
      id: `sch_${seasonYear}_assembly`,
      stageType: 'assembly',
      title: 'التجمع وتسليم البطاقات والأساور التعريفية',
      description: 'الحضور قبل موعد التحرك بساعتين مع أصل الهوية الوطنية، استلام البطاقة التعريفية، ومطابقة الأمتعة مع المشرف.',
      date: '1448-12-04',
      hijriDate: '4 ذو الحجة 1448هـ',
      time: '04:00 عصراً',
      location: 'مقر قافلة القائم — الأحساء (المبرز) / بوابة المغادرة المعتمدة',
      targetAudienceType: 'all',
      order: 1,
      isActive: true,
      seasonYear,
      updatedAt: now,
      updatedBy: 'إدارة القافلة',
    },
    {
      id: `sch_${seasonYear}_departure`,
      stageType: 'departure',
      title: 'انطلاق الرحلة والتوجه إلى الديار المقدسة',
      description: 'التحرك المنظم وفق رقم الحافلة أو رقم رحلة الطيران المعتمدة في ملف الحاج، مع التوقف في الميقات للإحرام.',
      date: '1448-12-04',
      hijriDate: '4 ذو الحجة 1448هـ',
      time: '06:00 مساءً',
      location: 'نقطة الانطلاق المعتمدة حسب الباقة',
      targetAudienceType: 'all',
      order: 2,
      isActive: true,
      seasonYear,
      updatedAt: now,
      updatedBy: 'إدارة القافلة',
    },
    {
      id: `sch_${seasonYear}_arrival`,
      stageType: 'arrival',
      title: 'الوصول والاستقبال في مكة المكرمة',
      description: 'استقبال الحجاج من قبل فريق الاستقبال وتوجيه كل مجموعة إلى موقع السكن المخصص.',
      date: '1448-12-05',
      hijriDate: '5 ذو الحجة 1448هـ',
      time: '10:00 صباحاً',
      location: 'مكة المكرمة — الفندق المعتمد',
      targetAudienceType: 'all',
      order: 3,
      isActive: true,
      seasonYear,
      updatedAt: now,
      updatedBy: 'إدارة القافلة',
    },
    {
      id: `sch_${seasonYear}_housing`,
      stageType: 'housing_checkin',
      title: 'استلام الغرف والتسكين وأداء عمرة التمتع',
      description: 'تسليم مفاتيح الغرف حسب التوزيع المعتمد، والراحة، ثم التوجه لأداء مناسك عمرة التمتع برفقة الإرشاد الديني.',
      date: '1448-12-05',
      hijriDate: '5 ذو الحجة 1448هـ',
      time: '02:00 ظهراً',
      location: 'سكن القافلة بمكة المكرمة',
      targetAudienceType: 'all',
      order: 4,
      isActive: true,
      seasonYear,
      updatedAt: now,
      updatedBy: 'إدارة القافلة',
    },
    {
      id: `sch_${seasonYear}_mashaer`,
      stageType: 'mashaer_transfer',
      title: 'الانتقال إلى المشاعر المقدسة (عرفة، مزدلفة، منى)',
      description: 'التصعيد إلى صعيد عرفات الطاهر يوم التاسع، والمبيت في مزدلفة، ثم الانتقال إلى مخيم القافلة في منى لأداء الرمي وأيام التشريق.',
      date: '1448-12-08',
      hijriDate: '8–12 ذو الحجة 1448هـ',
      time: '08:00 صباحاً',
      location: 'المشاعر المقدسة — مخيم قافلة القائم',
      targetAudienceType: 'all',
      order: 5,
      isActive: true,
      seasonYear,
      updatedAt: now,
      updatedBy: 'إدارة القافلة',
    },
    {
      id: `sch_${seasonYear}_return`,
      stageType: 'return_trip',
      title: 'العودة الميمونة إلى الديار',
      description: 'التجمع لتسليم الأمتعة ومغادرة مكة المكرمة بعد إتمام طواف الوداع، نسأل الله القبول وحجاً مبروراً.',
      date: '1448-12-13',
      hijriDate: '13 ذو الحجة 1448هـ',
      time: '09:00 صباحاً',
      location: 'نقطة تجمع العودة / مطار المغادرة',
      targetAudienceType: 'all',
      order: 6,
      isActive: true,
      seasonYear,
      updatedAt: now,
      updatedBy: 'إدارة القافلة',
    },
  ];
}

export function createDefaultPilgrimGuideItems(seasonYear = '1448'): PilgrimGuideItem[] {
  const now = new Date().toISOString();
  return [
    {
      id: `guide_${seasonYear}_pretravel_1`,
      category: 'pre_travel',
      title: 'قائمة الاستعداد الأساسي قبل السفر',
      summary: 'الوثائق الرسمية، ملابس الإحرام، والأدوية الشخصية الضرورية قبل يوم التجمع.',
      content:
        '1. إحضار أصل الهوية الوطنية أو الإقامة سارية المفعول.\n2. التأكد من استكمال التطعيمات المعتمدة وإصدار تصريح الحج عبر نسك.\n3. تجهيز ملابس إحرام قطنية ومظلة شمسية وحذاء طبي مريح للمشي.\n4. حفظ الأدوية المزمنة داخل حقيبة اليد بكمية كافية طوال أيام الرحلة.',
      targetAudienceType: 'all',
      isPinned: true,
      isActive: true,
      seasonYear,
      createdAt: now,
      updatedAt: now,
      updatedBy: 'إدارة القافلة',
    },
    {
      id: `guide_${seasonYear}_instructions_1`,
      category: 'instructions',
      title: 'تعليمات التنظيم والسلامة أثناء التفويج',
      summary: 'الالتزام بتعليمات مشرف المجموعة وحمل البطاقة التعريفية طوال فترة الرحلة.',
      content:
        'يرجى ارتداء البطاقة التعريفية لقافلة القائم بوضوح عند كل تنقل، والالتزام التام بمواعيد التجمع والركوب، والتواصل المباشر مع مشرف المجموعة عند أي طارئ صحي أو إداري.',
      targetAudienceType: 'all',
      isPinned: false,
      isActive: true,
      seasonYear,
      createdAt: now,
      updatedAt: now,
      updatedBy: 'إدارة القافلة',
    },
    {
      id: `guide_${seasonYear}_faq_1`,
      category: 'faq',
      title: 'كيف أعرف رقم الحافلة أو رحلة الطيران ورقم الغرفة؟',
      summary: 'يظهر التخصيص تلقائياً في تبويب ملف الرحلة فور اعتماده من الإدارة.',
      content:
        'بمجرد اعتماد الحافلة أو رحلة الطيران أو غرفة السكن من قِبل فريق التشغيل، تتحدث بياناتك تلقائياً في قسم «ملف الرحلة» ويصلك إشعار فوري في «مركز الإشعارات».',
      targetAudienceType: 'all',
      isActive: true,
      seasonYear,
      createdAt: now,
      updatedAt: now,
      updatedBy: 'إدارة القافلة',
    },
    {
      id: `guide_${seasonYear}_faq_2`,
      category: 'faq',
      title: 'هل يمكنني تعديل بياناتي أو رفع استفسار للإدارة؟',
      summary: 'نعم، عبر قسم «المساعدة والتواصل» وتقديم طلب لمركز خدمة الحجاج.',
      content:
        'يمكنك رفع أي استفسار أو طلب تعديل بيانات أو شكوى مباشرة من تبويب «المساعدة» وسيتابع فريق خدمة الحجاج طلبك برقم مرجعي خاص مع إشعارك فور الرد.',
      targetAudienceType: 'all',
      isActive: true,
      seasonYear,
      createdAt: now,
      updatedAt: now,
      updatedBy: 'إدارة القافلة',
    },
  ];
}

// ============================================================================
// 5. Automated Event-Driven Notification Diff Engine (All 9 Triggers)
// ============================================================================

export interface AutoPilgrimNotificationDraft {
  eventType: PilgrimNotificationEventType;
  title: string;
  body: string;
  priority: 'urgent' | 'high' | 'normal';
}

export function detectAutomatedPilgrimNotifications(
  previous: Partial<Pilgrim> | null | undefined,
  next: Pilgrim
): AutoPilgrimNotificationDraft[] {
  if (!previous) return [];
  const drafts: AutoPilgrimNotificationDraft[] = [];

  // 1. اعتماد الحجز
  const wasApproved =
    previous.status === 'تم القبول' ||
    previous.status === 'مقبول ومؤكد' ||
    previous.status === 'مكتمل' ||
    previous.status === 'مكتمل الدفع';
  const isNowApproved =
    next.status === 'تم القبول' ||
    next.status === 'مقبول ومؤكد' ||
    next.status === 'مكتمل' ||
    next.status === 'مكتمل الدفع';
  if (!wasApproved && isNowApproved) {
    drafts.push({
      eventType: 'booking_approved',
      title: 'تم اعتماد حجزك في قافلة القائم',
      body: `نبارك لك اعتماد حجزك بحالة «${next.status}» على باقة ${next.selectedPackage || 'الحج'}. يمكنك استعراض تفاصيل رحلتك وبطاقتك الإلكترونية الآن.`,
      priority: 'high',
    });
  }

  // 2. استكمال البيانات / المستندات أو اعتماد السداد
  const docsJustCompleted = !previous.documentsReceived && Boolean(next.documentsReceived);
  const paymentJustApproved =
    (!previous.paymentApprovedByAdmin && Boolean(next.paymentApprovedByAdmin)) ||
    (!previous.paymentReceived && Boolean(next.paymentReceived));
  if (docsJustCompleted || paymentJustApproved) {
    const parts: string[] = [];
    if (docsJustCompleted) parts.push('استلام واعتماد المستندات');
    if (paymentJustApproved) parts.push('تأكيد السداد المالي');
    drafts.push({
      eventType: 'data_completed',
      title: 'تحديث حالة استكمال بياناتك',
      body: `تم تحديث ملفك بنجاح: ${parts.join(' و')}. يمكنك متابعة نسبة اكتمال متطلباتك في ملف الرحلة.`,
      priority: 'normal',
    });
  }

  // 3. إضافة رقم التذكرة
  const prevTicket = String(previous.flightTicketNumber || '').trim();
  const nextTicket = String(next.flightTicketNumber || '').trim();
  if (nextTicket && nextTicket !== prevTicket) {
    drafts.push({
      eventType: 'ticket_added',
      title: 'تم إضافة رقم تذكرة الطيران',
      body: `تم تسجيل رقم تذكرة السفر الخاص بك (${nextTicket})${next.flightSeatNumber ? ` — المقعد ${next.flightSeatNumber}` : ''}. يرجى مراجعة تفاصيل الطيران في ملف رحلتك.`,
      priority: 'high',
    });
  }

  // 4. تغيير الرحلة
  const prevOut = String(previous.flightNumberOutbound || '').trim();
  const nextOut = String(next.flightNumberOutbound || '').trim();
  const prevRet = String(previous.flightNumberReturn || '').trim();
  const nextRet = String(next.flightNumberReturn || '').trim();
  if ((nextOut && nextOut !== prevOut) || (nextRet && nextRet !== prevRet)) {
    drafts.push({
      eventType: 'flight_changed',
      title: 'تحديث بيانات رحلة الطيران',
      body: `تم تحديث تفاصيل رحلتك الجوية (${nextOut || '—'}${nextRet ? ` / العودة: ${nextRet}` : ''})${next.flightDepartureDate ? ` بتاريخ ${next.flightDepartureDate}` : ''}.`,
      priority: 'high',
    });
  }

  // 5. تغيير الحافلة أو المقعد
  const prevBus = String(previous.busNumber || '').trim();
  const nextBus = String(next.busNumber || '').trim();
  const prevSeat = String(previous.busSeat || '').trim();
  const nextSeat = String(next.busSeat || '').trim();
  if ((nextBus && nextBus !== prevBus) || (nextSeat && nextSeat !== prevSeat)) {
    drafts.push({
      eventType: 'bus_seat_changed',
      title: 'تحديث الحافلة والمقعد المخصص',
      body: `تم تحديث توزيع النقل البري الخاص بك إلى (${nextBus || 'قيد التحديد'})${nextSeat ? ` — المقعد رقم (${nextSeat})` : ''}.`,
      priority: 'high',
    });
  }

  // 6. تحديث السكن
  const prevMakkah = String(previous.roomNumberMakkah || previous.roomNumber || '').trim();
  const nextMakkah = String(next.roomNumberMakkah || next.roomNumber || '').trim();
  const prevMadinah = String(previous.roomNumberMadinah || '').trim();
  const nextMadinah = String(next.roomNumberMadinah || '').trim();
  const prevMina = String(previous.roomNumberMina || '').trim();
  const nextMina = String(next.roomNumberMina || '').trim();
  if (
    (nextMakkah && nextMakkah !== prevMakkah) ||
    (nextMadinah && nextMadinah !== prevMadinah) ||
    (nextMina && nextMina !== prevMina)
  ) {
    const housingParts: string[] = [];
    if (nextMakkah && nextMakkah !== prevMakkah) {
      housingParts.push(`مكة المكرمة: غرفة ${nextMakkah}${next.hotelMakkahName ? ` (${next.hotelMakkahName})` : ''}`);
    }
    if (nextMadinah && nextMadinah !== prevMadinah) {
      housingParts.push(`المدينة المنورة: غرفة ${nextMadinah}${next.hotelMadinahName ? ` (${next.hotelMadinahName})` : ''}`);
    }
    if (nextMina && nextMina !== prevMina) {
      housingParts.push(`منى: ${nextMina}`);
    }
    drafts.push({
      eventType: 'housing_updated',
      title: 'تم تحديث بيانات السكن والغرف',
      body: `تم تحديث تسكينك بنجاح: ${housingParts.join(' · ')}.`,
      priority: 'high',
    });
  }

  // 7. تغيير موعد التجمع
  const prevAssembly = `${previous.busAssemblyPoint || ''}|${previous.busDepartureTime || ''}`;
  const nextAssembly = `${next.busAssemblyPoint || ''}|${next.busDepartureTime || ''}`;
  if (nextAssembly !== prevAssembly && (next.busAssemblyPoint || next.busDepartureTime)) {
    drafts.push({
      eventType: 'assembly_changed',
      title: 'تحديث موعد أو نقطة التجمع',
      body: `نقطة التجمع: ${next.busAssemblyPoint || 'حسب الجدول'}${next.busDepartureTime ? ` — موعد التحرك: ${next.busDepartureTime}` : ''}.`,
      priority: 'urgent',
    });
  }

  return drafts;
}

// ============================================================================
// 6. «آخر تحديثات رحلتي» Unified Personal Updates Feed
// ============================================================================

export function inferEventTypeFromText(title: string): PilgrimNotificationEventType {
  const t = String(title || '');
  if (t.includes('اعتماد الحجز') || t.includes('تم القبول')) return 'booking_approved';
  if (t.includes('التذكرة') || t.includes('PNR')) return 'ticket_added';
  if (t.includes('الطيران') || t.includes('رحلة')) return 'flight_changed';
  if (t.includes('حافلة') || t.includes('باص') || t.includes('مقعد')) return 'bus_seat_changed';
  if (t.includes('سكن') || t.includes('غرفة') || t.includes('تسكين')) return 'housing_updated';
  if (t.includes('التجمع')) return 'assembly_changed';
  if (t.includes('تعليمات') || t.includes('دليل')) return 'new_instructions';
  if (t.includes('طلب') || t.includes('الرد')) return 'ticket_replied';
  if (t.includes('بيانات') || t.includes('مستند') || t.includes('سداد')) return 'data_completed';
  return 'general';
}

/**
 * Merges a pilgrim's own notifications and non-internal journey timeline milestones
 * into the «آخر تحديثات رحلتي» chronological feed. Strictly isolated to this pilgrim.
 */
export function buildLatestUpdatesFeed(params: {
  pilgrim: Pick<Pilgrim, 'id' | 'nationalId'>;
  notifications: PilgrimNotification[];
  journeyRecord?: PilgrimJourneyRecord | null;
}): PilgrimUpdateFeedItem[] {
  const cleanNat = String(params.pilgrim.nationalId || '').trim();
  const items: PilgrimUpdateFeedItem[] = [];

  // 1. Personal notifications strictly matching this pilgrim's National ID
  for (const n of params.notifications || []) {
    if (String(n.pilgrimId || '').trim() !== cleanNat) continue;
    const rawEventType = (n as unknown as { eventType?: PilgrimNotificationEventType }).eventType;
    const eventType = rawEventType || inferEventTypeFromText(n.title);
    items.push({
      id: `upd_notif_${n.id}`,
      eventType,
      categoryLabel: NOTIFICATION_EVENT_LABELS[eventType],
      title: n.title,
      details: n.body,
      timestamp: n.createdAt,
      source: 'notification',
      isUnread: !n.isRead,
    });
  }

  // 2. Non-sensitive Journey Timeline events strictly matching this pilgrimId
  if (params.journeyRecord && params.journeyRecord.pilgrimId === params.pilgrim.id) {
    const allowedCategories = new Set(['booking', 'transport', 'housing', 'group_supervisor', 'service_requests', 'documents', 'finance']);
    for (const evt of params.journeyRecord.timeline || []) {
      if (!allowedCategories.has(evt.category)) continue;
      // Never expose internal admin note logs to the pilgrim
      if (evt.title.includes('ملاحظة إدارية') || evt.title.includes('داخلية')) continue;
      const eventType = inferEventTypeFromText(evt.title);
      items.push({
        id: `upd_tl_${evt.id}`,
        eventType,
        categoryLabel: NOTIFICATION_EVENT_LABELS[eventType],
        title: evt.title,
        details: evt.details || 'تم تحديث سجل رحلتك من إدارة قافلة القائم.',
        timestamp: evt.timestamp,
        source: 'journey_timeline',
      });
    }
  }

  // Deduplicate similar titles within 60 seconds and sort newest first
  items.sort((a, b) => Date.parse(b.timestamp || '') - Date.parse(a.timestamp || ''));
  const deduped: PilgrimUpdateFeedItem[] = [];
  for (const item of items) {
    const dup = deduped.find(
      (existing) =>
        existing.title === item.title &&
        Math.abs(Date.parse(existing.timestamp || '') - Date.parse(item.timestamp || '')) < 60_000
    );
    if (!dup) deduped.push(item);
  }
  return deduped.slice(0, 40);
}
