import type { CampaignSettings, Pilgrim } from '../types';
import type { JourneyScheduleEvent } from '../types/pilgrimPortalExperience';
import { getPilgrimPaymentDeclaration } from './pilgrimDeclarations';
import {
  resolvePilgrimFileNumber,
  resolvePilgrimFullName,
  resolvePilgrimSeasonYear,
} from './pilgrimJourneyEngine';
import {
  buildOpaquePilgrimQrToken,
  resolvePilgrimTransportMode,
} from './pilgrimPortalEngine';

export interface PilgrimConfirmationCardEligibility {
  isEligible: boolean;
  isAdminApproved: boolean;
  isPaymentCompleted: boolean;
  isExcluded: boolean;
  statusLabel: 'تم الاعتماد' | 'بانتظار استكمال الاعتماد والسداد' | 'غير مؤهل للبطاقة';
  missingReasons: string[];
}

export interface PilgrimConfirmationCardData {
  fullName: string;
  nationalId: string;
  bookingNumber: string;
  fileNumber: string;
  nationality: string;
  mobile: string;
  packageName: string;
  seasonYear: string;
  transportMode: 'طائرة' | 'باص';
  transportFieldLabel: string;
  transportValue: string;
  travelDate: string;
  assemblyPoint: string;
  departureTime: string;
  verificationCode: string;
  verificationUrl: string;
  qrPayload: string;
  supervisorName: string;
  groupLabel: string;
  campaignPhone: string;
  campaignWhatsapp: string;
  approvalDateLabel: string;
}

const EXCLUDED_STATUSES = new Set<string>(['معتذر', 'مرفوض', 'محذوف']);
const APPROVED_STATUSES = new Set<string>([
  'تم القبول',
  'مقبول ومؤكد',
  'مكتمل الدفع',
  'مكتمل',
]);

/**
 * Evaluates whether a pilgrim is eligible to view, print, and download
 * the official 4x6 Pilgrim Trip Confirmation Card («بطاقة تأكيد رحلة الحاج»).
 * Requires BOTH admin approval AND completed/approved payment.
 */
export function evaluatePilgrimConfirmationCardEligibility(
  pilgrim: Pick<
    Pilgrim,
    | 'status'
    | 'applicationStatus'
    | 'isDeleted'
    | 'paymentReceived'
    | 'paymentApprovedByAdmin'
    | 'paymentReportedByPilgrim'
    | 'paymentReportedDate'
    | 'paymentReportedDateHijri'
    | 'paymentReceiptDate'
  >
): PilgrimConfirmationCardEligibility {
  const isExcluded = Boolean(pilgrim.isDeleted || EXCLUDED_STATUSES.has(pilgrim.status));
  if (isExcluded) {
    return {
      isEligible: false,
      isAdminApproved: false,
      isPaymentCompleted: false,
      isExcluded: true,
      statusLabel: 'غير مؤهل للبطاقة',
      missingReasons: ['حالة الطلب الحالية غير فعّالة لإصدار بطاقة التأكيد.'],
    };
  }

  const isAdminApproved = Boolean(
    APPROVED_STATUSES.has(pilgrim.status) ||
      pilgrim.applicationStatus === 'تم القبول' ||
      pilgrim.applicationStatus === 'مكتمل'
  );

  const paymentSummary = getPilgrimPaymentDeclaration(pilgrim);
  const isPaymentCompleted = Boolean(paymentSummary.isApproved);

  const missingReasons: string[] = [];
  if (!isAdminApproved) {
    missingReasons.push('اعتماد الطلب من إدارة القافلة');
  }
  if (!isPaymentCompleted) {
    missingReasons.push('اكتمال واعتماد السداد المالي');
  }

  const isEligible = isAdminApproved && isPaymentCompleted;

  return {
    isEligible,
    isAdminApproved,
    isPaymentCompleted,
    isExcluded: false,
    statusLabel: isEligible ? 'تم الاعتماد' : 'بانتظار استكمال الاعتماد والسداد',
    missingReasons,
  };
}

/**
 * Resolves all display, travel, verification QR, and contact fields
 * needed for the official 4x6 landscape Pilgrim Trip Confirmation Card.
 */
export function resolvePilgrimConfirmationCardData(
  pilgrim: Pilgrim,
  campaignSettings?: CampaignSettings,
  scheduleEvents: JourneyScheduleEvent[] = []
): PilgrimConfirmationCardData {
  const fullName = resolvePilgrimFullName(pilgrim);
  const fileNumber = resolvePilgrimFileNumber(pilgrim);
  const seasonYear = resolvePilgrimSeasonYear(pilgrim);
  const transportMode = resolvePilgrimTransportMode(pilgrim);
  const isAir = transportMode === 'طائرة';

  const bookingNumber =
    (pilgrim.registrationReference || '').trim() || fileNumber;

  const qrToken = buildOpaquePilgrimQrToken(pilgrim);
  const verificationUrl = `https://qaemhajj.pages.dev/?view=portal&verify=${encodeURIComponent(
    bookingNumber
  )}&c=${encodeURIComponent(qrToken.verificationCode)}`;

  // QR contains booking reference + official verification URL (zero sensitive PII)
  const qrPayload = verificationUrl;

  // Locate earliest departure / assembly schedule event if pilgrim-level fields are blank
  const departureEvent = scheduleEvents.find(
    (ev) => ev.stageType === 'departure' || ev.stageType === 'assembly'
  );

  const transportFieldLabel = isAir ? 'رقم الرحلة' : 'رقم الحافلة';
  let transportValue = '';
  if (isAir) {
    const parts = [
      pilgrim.flightNumberOutbound,
      pilgrim.flightAirline,
      pilgrim.flightSeatNumber ? `مقعد ${pilgrim.flightSeatNumber}` : '',
    ].filter(Boolean);
    transportValue = parts.join(' · ') || 'سيُحدد في جدول التفويج';
  } else {
    const parts = [
      pilgrim.busNumber,
      pilgrim.busSeat ? `مقعد ${pilgrim.busSeat}` : '',
    ].filter(Boolean);
    transportValue = parts.join(' · ') || 'سيُحدد في جدول التفويج';
  }

  const travelDate =
    (pilgrim.flightDepartureDate || '').trim() ||
    (departureEvent?.hijriDate && departureEvent?.date
      ? `${departureEvent.hijriDate} (${departureEvent.date})`
      : departureEvent?.hijriDate || departureEvent?.date || '') ||
    `موسم حج ${seasonYear}هـ`;

  const assemblyPoint =
    (isAir ? pilgrim.flightDepartureAirport : pilgrim.busAssemblyPoint)?.trim() ||
    (pilgrim.busAssemblyPoint || '').trim() ||
    (departureEvent?.location || '').trim() ||
    (campaignSettings?.address || '').trim() ||
    'مقر قافلة القائم — الأحساء';

  const departureTime =
    (isAir ? pilgrim.flightDepartureTime : pilgrim.busDepartureTime)?.trim() ||
    (pilgrim.busDepartureTime || '').trim() ||
    (departureEvent?.time || '').trim() ||
    'يُحدد قبل الانطلاق';

  const groupLabel =
    [pilgrim.groupNumber, pilgrim.groupName].filter(Boolean).join(' — ') ||
    'مجموعة القافلة المعتمدة';

  const rawApprovedAt =
    pilgrim.paymentApprovedAt ||
    pilgrim.paymentReceiptDate ||
    pilgrim.createdAt ||
    '';
  let approvalDateLabel = `موسم ${seasonYear}هـ`;
  if (rawApprovedAt) {
    const parsed = new Date(rawApprovedAt);
    if (!Number.isNaN(parsed.getTime())) {
      approvalDateLabel = parsed.toLocaleDateString('ar-SA-u-ca-gregory', {
        year: 'numeric',
        month: 'long',
        day: 'numeric',
      });
    }
  }

  return {
    fullName,
    nationalId: (pilgrim.nationalId || '—').trim(),
    bookingNumber,
    fileNumber,
    nationality: (pilgrim.nationality || 'سعودي').trim(),
    mobile: (pilgrim.mobile || '—').trim(),
    packageName: (
      pilgrim.selectedPackage ||
      pilgrim.packageType ||
      'باقة قافلة القائم المعتمدة'
    ).trim(),
    seasonYear,
    transportMode,
    transportFieldLabel,
    transportValue,
    travelDate,
    assemblyPoint,
    departureTime,
    verificationCode: qrToken.verificationCode,
    verificationUrl,
    qrPayload,
    supervisorName:
      (pilgrim.assignedSupervisorName || '').trim() || 'إدارة الإشراف والتفويج',
    groupLabel,
    campaignPhone: (campaignSettings?.phone || '0534717773').trim(),
    campaignWhatsapp: (
      campaignSettings?.whatsapp ||
      campaignSettings?.phone ||
      '0534717773'
    ).trim(),
    approvalDateLabel,
  };
}

export interface ConfirmationQrVerificationResult {
  matched: boolean;
  isApproved: boolean;
  bookingNumber: string;
  seasonYear?: string;
  packageName?: string;
}

/**
 * Verifies an incoming QR scan query (?verify=<bookingNumber>&c=<code>)
 * strictly without exposing sensitive PII (no National ID, mobile, email, or IBAN).
 */
export function verifyConfirmationCardQueryParams(
  pilgrims: Pilgrim[],
  bookingNumberParam: string,
  verificationCodeParam?: string
): ConfirmationQrVerificationResult {
  const cleanBooking = (bookingNumberParam || '').trim();
  const cleanCode = (verificationCodeParam || '').trim().toUpperCase();
  if (!cleanBooking) {
    return { matched: false, isApproved: false, bookingNumber: '' };
  }

  const candidate = pilgrims.find((p) => {
    const ref = (p.registrationReference || '').trim().toLowerCase();
    const fileNo = resolvePilgrimFileNumber(p).trim().toLowerCase();
    const needle = cleanBooking.toLowerCase();
    return ref === needle || fileNo === needle;
  });

  if (!candidate) {
    return { matched: false, isApproved: false, bookingNumber: cleanBooking };
  }

  if (cleanCode) {
    const expected = buildOpaquePilgrimQrToken(candidate).verificationCode.toUpperCase();
    if (expected !== cleanCode) {
      return { matched: false, isApproved: false, bookingNumber: cleanBooking };
    }
  }

  const eligibility = evaluatePilgrimConfirmationCardEligibility(candidate);
  return {
    matched: true,
    isApproved: eligibility.isEligible,
    bookingNumber: (candidate.registrationReference || cleanBooking).trim(),
    seasonYear: resolvePilgrimSeasonYear(candidate),
    packageName: candidate.selectedPackage || candidate.packageType || 'باقة قافلة القائم',
  };
}

export const CONFIRMATION_CARD_PORTRAIT_SPEC = {
  widthInches: 4,
  heightInches: 6,
  orientation: 'portrait' as const,
  dpi: 300,
  baseWidthPx: 600,
  baseHeightPx: 900,
  exportPixelRatio: 2,
  exportWidthPx: 1200,
  exportHeightPx: 1800,
  printScaleFactor: 0.64,
};

export function buildConfirmationCardPdfFileName(bookingNumber: string): string {
  const safeRef = (bookingNumber || '').trim().replace(/[^\w\u0600-\u06FF-]+/g, '');
  return `بطاقة_الحاج_${safeRef || 'معتمد'}.pdf`;
}
