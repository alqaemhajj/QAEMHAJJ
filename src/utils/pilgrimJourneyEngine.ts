import type { AdminUser, HajjPackage, Pilgrim } from '../types';
import type {
  CompletenessCategoryScore,
  JourneyAccessPolicy,
  JourneyAdminRequirementItem,
  JourneyCompletenessBreakdown,
  JourneyDocumentItem,
  JourneyRequirementsConfig,
  JourneySectionAccess,
  JourneySectionId,
  JourneyStageInfo,
  JourneyTimelineEvent,
  PackageRequirementsProfile,
  PilgrimJourneyRecord,
} from '../types/pilgrimJourney';
import {
  canPerformOperation,
  getEffectiveDetailedPermissions,
  isGeneralAdminUser,
  normalizeOfficialRole,
} from './rbac';

// ============================================================================
// 1. Unified File Number & Season Helpers (Zero Duplication)
// ============================================================================
export function resolvePilgrimSeasonYear(pilgrim: Partial<Pilgrim>): string {
  const raw = String(pilgrim.seasonYear || pilgrim.hajjYear || pilgrim.season || '1448');
  const match = raw.match(/14\d{2}/);
  return match ? match[0] : '1448';
}

export function resolvePilgrimFileNumber(pilgrim: Partial<Pilgrim>): string {
  if (pilgrim.fileNumber && pilgrim.fileNumber.trim()) {
    return pilgrim.fileNumber.trim();
  }
  if (pilgrim.membershipNumber && pilgrim.membershipNumber.trim()) {
    return pilgrim.membershipNumber.trim();
  }
  const year = resolvePilgrimSeasonYear(pilgrim);
  const ref = String(pilgrim.registrationReference || pilgrim.id || '0000')
    .replace(/[^a-zA-Z0-9-]/g, '')
    .slice(0, 16);
  return `QAEM-${year}-${ref}`;
}

export function resolvePilgrimFullName(pilgrim: Partial<Pilgrim>): string {
  const parts = [
    pilgrim.firstName,
    pilgrim.secondName,
    pilgrim.thirdName,
    pilgrim.lastName,
  ]
    .map((p) => String(p || '').trim())
    .filter(Boolean);
  if (parts.length > 0) return parts.join(' ');
  return String(pilgrim.name || 'حاج غير مسمى').trim();
}

export function isAirPackageOrPilgrim(
  pilgrim: Partial<Pilgrim>,
  pkg?: Partial<HajjPackage> | null
): boolean {
  const transportStr = `${pilgrim.transport || ''} ${pilgrim.selectedPackage || ''} ${pkg?.transport || ''} ${pkg?.type || ''} ${pkg?.title || ''}`;
  return transportStr.includes('طائرة') || transportStr.includes('طيران') || transportStr.includes('جوي');
}

export function isUmrahPackageOrPilgrim(
  pilgrim: Partial<Pilgrim>,
  pkg?: Partial<HajjPackage> | null
): boolean {
  const str = `${pilgrim.hajjType || ''} ${pilgrim.selectedPackage || ''} ${pkg?.type || ''} ${pkg?.title || ''}`;
  return str.includes('عمرة') && !str.includes('حج');
}

export function detectPackageProfileKey(
  pilgrim: Partial<Pilgrim>,
  pkg?: Partial<HajjPackage> | null
): string {
  if (pkg?.id) return `pkg:${pkg.id}`;
  if (isUmrahPackageOrPilgrim(pilgrim, pkg)) return 'type:umrah';
  const combined = `${pilgrim.selectedPackage || ''} ${pkg?.type || ''} ${pkg?.title || ''}`.toLowerCase();
  if (combined.includes('vip') || combined.includes('مميز') || combined.includes('فاخر')) {
    return 'type:vip';
  }
  if (isAirPackageOrPilgrim(pilgrim, pkg)) return 'type:air';
  return 'type:bus';
}

// ============================================================================
// 2. Default Customizable Package Requirement Profiles
// ============================================================================
export function createDefaultRequirementsConfig(): JourneyRequirementsConfig {
  const now = new Date().toISOString();
  return {
    id: 'journey_requirements',
    updatedAt: now,
    profiles: {
      'type:bus': {
        profileKey: 'type:bus',
        label: 'باقات الحج البري (حافلات)',
        requireBasicData: true,
        requireDocuments: true,
        requireFinancial: true,
        requireTransport: true,
        requireHousing: true,
        requireHousingMakkah: true,
        requireHousingMadinah: true,
        requireHousingMina: true,
        requireGroupAndSupervisor: true,
        requireAdminRequirements: true,
        mandatoryDocumentKeys: [
          { key: 'national_id', title: 'صورة الهوية الوطنية / الإقامة', mandatory: true },
          { key: 'nusuk_permit', title: 'تصريح الحج (منصة نسك)', mandatory: true },
          { key: 'vaccination_cert', title: 'تطعيمات الحج المعتمدة', mandatory: true },
          { key: 'personal_photo', title: 'صورة شخصية حديثة لبطاقة الحاج', mandatory: false },
        ],
        mandatoryAdminRequirements: [
          { key: 'data_verified', title: 'مطابقة البيانات الأساسية مع الهوية', mandatory: true },
          { key: 'booking_approved', title: 'اعتماد قبول الحجز في القافلة', mandatory: true },
          { key: 'travel_kit_ready', title: 'تجهيز حقيبة السفر والبطاقة التعريفية', mandatory: false },
        ],
      },
      'type:air': {
        profileKey: 'type:air',
        label: 'باقات الحج بالطيران',
        requireBasicData: true,
        requireDocuments: true,
        requireFinancial: true,
        requireTransport: true,
        requireHousing: true,
        requireHousingMakkah: true,
        requireHousingMadinah: true,
        requireHousingMina: true,
        requireGroupAndSupervisor: true,
        requireAdminRequirements: true,
        mandatoryDocumentKeys: [
          { key: 'national_id', title: 'صورة الهوية الوطنية / الإقامة', mandatory: true },
          { key: 'nusuk_permit', title: 'تصريح الحج (منصة نسك)', mandatory: true },
          { key: 'vaccination_cert', title: 'تطعيمات الحج المعتمدة', mandatory: true },
          { key: 'flight_ticket_copy', title: 'نسخة تذكرة الطيران / مرجع الحجز PNR', mandatory: true },
        ],
        mandatoryAdminRequirements: [
          { key: 'data_verified', title: 'مطابقة الاسم الإنجليزي لتذكرة الطيران', mandatory: true },
          { key: 'booking_approved', title: 'اعتماد قبول الحجز في القافلة', mandatory: true },
          { key: 'flight_confirmed', title: 'تأكيد حجوزات الذهاب والعودة الجوية', mandatory: true },
        ],
      },
      'type:vip': {
        profileKey: 'type:vip',
        label: 'باقات VIP والمميزة',
        requireBasicData: true,
        requireDocuments: true,
        requireFinancial: true,
        requireTransport: true,
        requireHousing: true,
        requireHousingMakkah: true,
        requireHousingMadinah: true,
        requireHousingMina: true,
        requireGroupAndSupervisor: true,
        requireAdminRequirements: true,
        mandatoryDocumentKeys: [
          { key: 'national_id', title: 'صورة الهوية الوطنية / الإقامة', mandatory: true },
          { key: 'nusuk_permit', title: 'تصريح الحج (منصة نسك)', mandatory: true },
          { key: 'vaccination_cert', title: 'تطعيمات الحج المعتمدة', mandatory: true },
          { key: 'personal_photo', title: 'صورة شخصية لبطاقة VIP', mandatory: true },
        ],
        mandatoryAdminRequirements: [
          { key: 'data_verified', title: 'مطابقة البيانات الأساسية والغرف الخاصة', mandatory: true },
          { key: 'booking_approved', title: 'اعتماد حجز باقة VIP', mandatory: true },
          { key: 'vip_hospitality_ready', title: 'تجهيز ضيافة وحقيبة VIP', mandatory: true },
        ],
      },
      'type:umrah': {
        profileKey: 'type:umrah',
        label: 'باقات العمرة والزيارة',
        requireBasicData: true,
        requireDocuments: true,
        requireFinancial: true,
        requireTransport: true,
        requireHousing: true,
        requireHousingMakkah: true,
        requireHousingMadinah: true,
        requireHousingMina: false,
        requireGroupAndSupervisor: true,
        requireAdminRequirements: true,
        mandatoryDocumentKeys: [
          { key: 'national_id', title: 'صورة الهوية الوطنية / الإقامة', mandatory: true },
          { key: 'umrah_permit', title: 'تصريح العمرة والروضة الشريفة', mandatory: false },
        ],
        mandatoryAdminRequirements: [
          { key: 'data_verified', title: 'مطابقة بيانات المعتمر', mandatory: true },
          { key: 'booking_approved', title: 'اعتماد الحجز', mandatory: true },
        ],
      },
    },
  };
}

export function resolvePackageRequirementsProfile(
  pilgrim: Partial<Pilgrim>,
  pkg?: Partial<HajjPackage> | null,
  config?: JourneyRequirementsConfig | null
): PackageRequirementsProfile {
  const defaults = createDefaultRequirementsConfig();
  const mergedProfiles = {
    ...defaults.profiles,
    ...(config?.profiles || {}),
  };

  // 1. Exact package ID override
  if (pkg?.id && mergedProfiles[`pkg:${pkg.id}`]) {
    return mergedProfiles[`pkg:${pkg.id}`];
  }
  // 2. Fallback by package type
  const fallbackKey = isUmrahPackageOrPilgrim(pilgrim, pkg)
    ? 'type:umrah'
    : `${pilgrim.selectedPackage || ''} ${pkg?.type || ''} ${pkg?.title || ''}`.toLowerCase().includes('vip')
    ? 'type:vip'
    : isAirPackageOrPilgrim(pilgrim, pkg)
    ? 'type:air'
    : 'type:bus';

  return mergedProfiles[fallbackKey] || defaults.profiles['type:bus'];
}

// ============================================================================
// 3. Synchronize Journey Record With Live Pilgrim Core Data (No Duplication)
// ============================================================================
export function createEmptyJourneyRecord(
  pilgrim: Partial<Pilgrim>,
  profile: PackageRequirementsProfile
): PilgrimJourneyRecord {
  const now = new Date().toISOString();
  const pilgrimId = String(pilgrim.id || '');
  const seasonYear = resolvePilgrimSeasonYear(pilgrim);

  const documents: JourneyDocumentItem[] = profile.mandatoryDocumentKeys.map((tpl) => {
    if (tpl.key === 'national_id') {
      const hasIdImg = Boolean(pilgrim.nationalIdImage);
      return {
        id: `doc_${tpl.key}`,
        key: tpl.key,
        title: tpl.title,
        mandatory: tpl.mandatory,
        status: hasIdImg ? (pilgrim.documentsReceived ? 'approved' : 'submitted') : 'pending',
        fileUrl: pilgrim.nationalIdImage || undefined,
      };
    }
    if (tpl.key === 'vaccination_cert') {
      return {
        id: `doc_${tpl.key}`,
        key: tpl.key,
        title: tpl.title,
        mandatory: tpl.mandatory,
        status: pilgrim.vaccinationCompleted ? 'approved' : 'pending',
        notes: pilgrim.vaccinationDate ? `تاريخ التطعيم المسجل: ${pilgrim.vaccinationDate}` : undefined,
      };
    }
    if (tpl.key === 'flight_ticket_copy') {
      return {
        id: `doc_${tpl.key}`,
        key: tpl.key,
        title: tpl.title,
        mandatory: tpl.mandatory,
        status: pilgrim.flightTicketNumber ? 'approved' : 'pending',
        notes: pilgrim.flightTicketNumber ? `مرجع التذكرة: ${pilgrim.flightTicketNumber}` : undefined,
      };
    }
    return {
      id: `doc_${tpl.key}`,
      key: tpl.key,
      title: tpl.title,
      mandatory: tpl.mandatory,
      status: pilgrim.documentsReceived && tpl.mandatory ? 'approved' : 'pending',
    };
  });

  const isBookingApproved = ['تم القبول', 'مقبول ومؤكد', 'مكتمل الدفع', 'مكتمل'].includes(
    String(pilgrim.status || '')
  );

  const adminRequirements: JourneyAdminRequirementItem[] = profile.mandatoryAdminRequirements.map(
    (tpl) => ({
      id: `req_${tpl.key}`,
      key: tpl.key,
      title: tpl.title,
      category: tpl.key === 'flight_confirmed' ? 'logistics' : 'administrative',
      mandatory: tpl.mandatory,
      completed: tpl.key === 'booking_approved' ? isBookingApproved : false,
    })
  );

  const timeline: JourneyTimelineEvent[] = [];
  if (pilgrim.createdAt) {
    timeline.push({
      id: `evt_reg_${pilgrimId}`,
      timestamp: pilgrim.createdAt,
      category: 'registration',
      title: 'تسجيل الحاج وإنشاء ملف الرحلة',
      details: `الباقة: ${pilgrim.selectedPackage || 'التسجيل العام'} — رقم الملف: ${resolvePilgrimFileNumber(pilgrim)}`,
      actorName: resolvePilgrimFullName(pilgrim),
      actorRole: 'بوابة التسجيل',
      source: 'journey',
    });
  }

  return {
    id: pilgrimId,
    pilgrimId,
    seasonYear,
    documents,
    adminRequirements,
    tasks: [],
    serviceRequests: [],
    adminNotes: [],
    timeline,
    updatedAt: now,
  };
}

export function hydrateJourneyRecordWithLivePilgrim(
  pilgrim: Partial<Pilgrim>,
  existing: PilgrimJourneyRecord | null | undefined,
  profile: PackageRequirementsProfile
): PilgrimJourneyRecord {
  const base = createEmptyJourneyRecord(pilgrim, profile);
  if (!existing) return base;

  // Merge profile-required documents with stored documents (preserve reviews/uploads + live sync with pilgrim core)
  const docMap = new Map<string, JourneyDocumentItem>();
  for (const d of base.documents) {
    docMap.set(d.key, d);
  }
  for (const d of existing.documents || []) {
    const merged: JourneyDocumentItem = { ...d };
    // Live reflect nationalIdImage from core pilgrim if uploaded during registration or edit
    if (d.key === 'national_id' && pilgrim.nationalIdImage && !merged.fileUrl) {
      merged.fileUrl = pilgrim.nationalIdImage;
      if (merged.status === 'pending') merged.status = 'submitted';
    }
    if (d.key === 'vaccination_cert' && pilgrim.vaccinationCompleted && merged.status === 'pending') {
      merged.status = 'approved';
    }
    if (d.key === 'flight_ticket_copy' && pilgrim.flightTicketNumber && merged.status === 'pending') {
      merged.status = 'approved';
    }
    // Sync mandatory flag with latest package profile
    const tpl = profile.mandatoryDocumentKeys.find((t) => t.key === d.key);
    if (tpl) {
      merged.mandatory = tpl.mandatory;
    }
    docMap.set(d.key, merged);
  }

  // Merge profile-required admin requirements with stored items
  const reqMap = new Map<string, JourneyAdminRequirementItem>();
  for (const r of base.adminRequirements) {
    reqMap.set(r.key, r);
  }
  const isBookingApproved = ['تم القبول', 'مقبول ومؤكد', 'مكتمل الدفع', 'مكتمل'].includes(
    String(pilgrim.status || '')
  );
  for (const r of existing.adminRequirements || []) {
    const merged: JourneyAdminRequirementItem = { ...r };
    const tpl = profile.mandatoryAdminRequirements.find((t) => t.key === r.key);
    if (tpl) {
      merged.mandatory = tpl.mandatory;
    }
    if (r.key === 'booking_approved' && isBookingApproved) {
      merged.completed = true;
    }
    reqMap.set(r.key, merged);
  }

  return {
    ...existing,
    id: String(pilgrim.id || existing.id),
    pilgrimId: String(pilgrim.id || existing.pilgrimId),
    seasonYear: resolvePilgrimSeasonYear(pilgrim),
    documents: Array.from(docMap.values()),
    adminRequirements: Array.from(reqMap.values()),
    tasks: Array.isArray(existing.tasks) ? existing.tasks : [],
    serviceRequests: Array.isArray(existing.serviceRequests) ? existing.serviceRequests : [],
    adminNotes: Array.isArray(existing.adminNotes) ? existing.adminNotes : [],
    timeline: Array.isArray(existing.timeline) && existing.timeline.length > 0 ? existing.timeline : base.timeline,
    updatedAt: existing.updatedAt || base.updatedAt,
  };
}

// ============================================================================
// 4. Real Dynamic Completeness Engine (Zero Hardcoded Percentages)
// ============================================================================
export function parseMoneyAmount(val?: string | number | null): number {
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  if (!val) return 0;
  const cleaned = String(val).replace(/[^0-9.]/g, '');
  const num = parseFloat(cleaned);
  return Number.isFinite(num) ? num : 0;
}

export function computePilgrimFinancialSummary(
  pilgrim: Partial<Pilgrim>,
  pkg?: Partial<HajjPackage> | null
): {
  totalPrice: number;
  totalPaid: number;
  remaining: number;
  isFullyPaid: boolean;
  installmentsCount: number;
} {
  const installments = Array.isArray(pilgrim.paymentInstallments) ? pilgrim.paymentInstallments : [];
  const installmentsPaid = installments.reduce((sum, item) => sum + parseMoneyAmount(item.amount), 0);
  const directPaid = parseMoneyAmount(pilgrim.paidAmount) || parseMoneyAmount(pilgrim.transferAmount);
  const totalPaid = installments.length > 0 ? installmentsPaid : directPaid;

  const totalPrice =
    parseMoneyAmount(pilgrim.totalPackagePrice) ||
    parseMoneyAmount(pkg?.price) ||
    0;

  const remaining = totalPrice > 0 ? Math.max(0, totalPrice - totalPaid) : 0;
  const isFullyPaid = Boolean(
    pilgrim.paymentApprovedByAdmin ||
      pilgrim.paymentReceived ||
      pilgrim.status === 'مكتمل الدفع' ||
      (totalPrice > 0 && totalPaid >= totalPrice)
  );

  return {
    totalPrice,
    totalPaid,
    remaining,
    isFullyPaid,
    installmentsCount: installments.length,
  };
}

export function calculateJourneyCompleteness(
  pilgrim: Partial<Pilgrim>,
  record: PilgrimJourneyRecord,
  pkg?: Partial<HajjPackage> | null,
  config?: JourneyRequirementsConfig | null
): JourneyCompletenessBreakdown {
  const profile = resolvePackageRequirementsProfile(pilgrim, pkg, config);
  const isAir = isAirPackageOrPilgrim(pilgrim, pkg);
  const categories: CompletenessCategoryScore[] = [];

  // 1. Basic Data (البيانات الأساسية)
  {
    const checks: Array<{ ok: boolean; label: string }> = [
      { ok: Boolean(pilgrim.firstName?.trim() && pilgrim.lastName?.trim()), label: 'الاسم الكامل' },
      { ok: Boolean(pilgrim.nationalId?.trim() && pilgrim.nationalId.trim().length >= 10), label: 'رقم الهوية الوطنية' },
      { ok: Boolean(pilgrim.mobile?.trim()), label: 'رقم الجوال' },
      { ok: Boolean(pilgrim.birthDate?.trim() || pilgrim.birthDateHijri?.trim()), label: 'تاريخ الميلاد' },
      { ok: Boolean(pilgrim.selectedPackage?.trim()), label: 'الباقة المختارة' },
    ];
    if (isAir) {
      checks.push({ ok: Boolean(pilgrim.englishFullName?.trim()), label: 'الاسم بالإنجليزية (للطيران)' });
    }
    const done = checks.filter((c) => c.ok).length;
    const missing = checks.filter((c) => !c.ok).map((c) => c.label);
    categories.push({
      key: 'basicData',
      label: 'البيانات الأساسية والاتصال',
      mandatory: profile.requireBasicData,
      completed: done === checks.length,
      completedSubItems: done,
      totalSubItems: checks.length,
      percentage: Math.round((done / Math.max(1, checks.length)) * 100),
      missingDetails: missing,
    });
  }

  // 2. Documents (المستندات والوثائق)
  {
    const mandatoryDocs = record.documents.filter((d) => d.mandatory);
    const done = mandatoryDocs.filter((d) => d.status === 'approved').length;
    const missing = mandatoryDocs
      .filter((d) => d.status !== 'approved')
      .map((d) => `${d.title} (${d.status === 'submitted' ? 'بانتظار الاعتماد' : d.status === 'rejected' ? 'مرفوض' : 'ناقص'})`);
    const total = mandatoryDocs.length;
    categories.push({
      key: 'documents',
      label: 'المستندات والوثائق المعتمدة',
      mandatory: profile.requireDocuments && total > 0,
      completed: total === 0 || done === total,
      completedSubItems: done,
      totalSubItems: total,
      percentage: total === 0 ? 100 : Math.round((done / total) * 100),
      missingDetails: missing,
    });
  }

  // 3. Financial (المتطلبات المالية)
  {
    const fin = computePilgrimFinancialSummary(pilgrim, pkg);
    const checks: Array<{ ok: boolean; label: string }> = [
      {
        ok: fin.isFullyPaid,
        label:
          fin.remaining > 0
            ? `استكمال السداد (متبقي ${fin.remaining.toLocaleString('en-US')} ر.س)`
            : 'اعتماد السداد المالي من الإدارة المالية',
      },
    ];
    const done = checks.filter((c) => c.ok).length;
    categories.push({
      key: 'financial',
      label: 'المتطلبات المالية والسداد',
      mandatory: profile.requireFinancial,
      completed: done === checks.length,
      completedSubItems: done,
      totalSubItems: checks.length,
      percentage: Math.round((done / checks.length) * 100),
      missingDetails: checks.filter((c) => !c.ok).map((c) => c.label),
    });
  }

  // 4. Transport (بيانات النقل — تتكيف تلقائياً بين الطيران والباص)
  {
    const checks: Array<{ ok: boolean; label: string }> = isAir
      ? [
          { ok: Boolean(pilgrim.flightNumberOutbound?.trim()), label: 'رقم رحلة الذهاب الجوية' },
          { ok: Boolean(pilgrim.flightNumberReturn?.trim()), label: 'رقم رحلة العودة الجوية' },
          { ok: Boolean(pilgrim.flightTicketNumber?.trim()), label: 'رقم تذكرة الطيران / PNR' },
        ]
      : [
          { ok: Boolean(pilgrim.busNumber?.trim()), label: 'تخصيص رقم الحافلة (الباص)' },
          { ok: Boolean(pilgrim.busSeat?.trim()), label: 'تحديد رقم المقعد في الحافلة' },
        ];
    const done = checks.filter((c) => c.ok).length;
    categories.push({
      key: 'transport',
      label: isAir ? 'بيانات النقل والطيران' : 'بيانات النقل والحافلات',
      mandatory: profile.requireTransport,
      completed: done === checks.length,
      completedSubItems: done,
      totalSubItems: checks.length,
      percentage: Math.round((done / Math.max(1, checks.length)) * 100),
      missingDetails: checks.filter((c) => !c.ok).map((c) => c.label),
    });
  }

  // 5. Housing (بيانات السكن — تتكيف مع باقات الحج والعمرة)
  {
    const checks: Array<{ ok: boolean; label: string }> = [];
    if (profile.requireHousingMakkah) {
      checks.push({
        ok: Boolean((pilgrim.roomNumberMakkah || pilgrim.roomNumber || pilgrim.hotelRoom || '').trim()),
        label: 'تسكين غرفة مكة المكرمة',
      });
    }
    if (profile.requireHousingMadinah) {
      checks.push({
        ok: Boolean(pilgrim.roomNumberMadinah?.trim()),
        label: 'تسكين غرفة المدينة المنورة',
      });
    }
    if (profile.requireHousingMina) {
      checks.push({
        ok: Boolean(pilgrim.roomNumberMina?.trim()),
        label: 'تسكين مخيم منى',
      });
    }
    const total = checks.length;
    const done = checks.filter((c) => c.ok).length;
    categories.push({
      key: 'housing',
      label: 'بيانات السكن والتسكين',
      mandatory: profile.requireHousing && total > 0,
      completed: total === 0 || done === total,
      completedSubItems: done,
      totalSubItems: total,
      percentage: total === 0 ? 100 : Math.round((done / total) * 100),
      missingDetails: checks.filter((c) => !c.ok).map((c) => c.label),
    });
  }

  // 6. Group & Supervisor (المجموعة والمشرف المسؤول)
  {
    const checks: Array<{ ok: boolean; label: string }> = [
      { ok: Boolean((pilgrim.groupNumber || pilgrim.groupName || '').trim()), label: 'تخصيص المجموعة / الفوج' },
      { ok: Boolean((pilgrim.assignedSupervisorName || pilgrim.assignedSupervisorId || '').trim()), label: 'تعيين المشرف المسؤول' },
    ];
    const done = checks.filter((c) => c.ok).length;
    categories.push({
      key: 'groupSupervisor',
      label: 'المجموعة والمشرف المسؤول',
      mandatory: profile.requireGroupAndSupervisor,
      completed: done === checks.length,
      completedSubItems: done,
      totalSubItems: checks.length,
      percentage: Math.round((done / checks.length) * 100),
      missingDetails: checks.filter((c) => !c.ok).map((c) => c.label),
    });
  }

  // 7. Administrative Requirements (المتطلبات الإدارية)
  {
    const mandatoryReqs = record.adminRequirements.filter((r) => r.mandatory);
    const done = mandatoryReqs.filter((r) => r.completed).length;
    const total = mandatoryReqs.length;
    categories.push({
      key: 'adminRequirements',
      label: 'المتطلبات الإدارية المعتمدة',
      mandatory: profile.requireAdminRequirements && total > 0,
      completed: total === 0 || done === total,
      completedSubItems: done,
      totalSubItems: total,
      percentage: total === 0 ? 100 : Math.round((done / total) * 100),
      missingDetails: mandatoryReqs.filter((r) => !r.completed).map((r) => r.title),
    });
  }

  const mandatoryCats = categories.filter((c) => c.mandatory);
  const completedSubItems = mandatoryCats.reduce((acc, c) => acc + c.completedSubItems, 0);
  const totalMandatorySubItems = mandatoryCats.reduce((acc, c) => acc + c.totalSubItems, 0);
  const percentage =
    totalMandatorySubItems === 0
      ? 100
      : Math.round((completedSubItems / totalMandatorySubItems) * 100);

  return {
    percentage,
    completedCategories: mandatoryCats.filter((c) => c.completed).length,
    totalMandatoryCategories: mandatoryCats.length,
    completedSubItems,
    totalMandatorySubItems,
    categories,
    missingSummary: mandatoryCats.flatMap((c) => c.missingDetails),
    profileUsed: profile.label,
  };
}

export function deriveCurrentJourneyStage(
  pilgrim: Partial<Pilgrim>,
  completeness: JourneyCompletenessBreakdown
): JourneyStageInfo {
  const status = String(pilgrim.status || '');
  if (pilgrim.isDeleted || status === 'محذوف' || status === 'مرفوض' || status === 'معتذر') {
    return {
      id: 'cancelled_or_excluded',
      label: status === 'معتذر' ? 'معتذر عن الرحلة' : status === 'مرفوض' ? 'طلب مرفوض' : 'ملف مستبعد',
      stepIndex: 0,
      totalSteps: 6,
      tone: 'red',
    };
  }

  if (pilgrim.journeyStage === 'in_rituals') {
    return {
      id: 'in_rituals',
      label: 'أثناء أداء المناسك والرحلة',
      stepIndex: 5,
      totalSteps: 6,
      tone: 'emerald',
    };
  }
  if (pilgrim.journeyStage === 'completed') {
    return {
      id: 'completed',
      label: 'اكتملت الرحلة بحمد الله',
      stepIndex: 6,
      totalSteps: 6,
      tone: 'emerald',
    };
  }

  const byKey = new Map(completeness.categories.map((c) => [c.key, c]));
  const docsDone = byKey.get('documents')?.completed ?? true;
  const finDone = byKey.get('financial')?.completed ?? true;
  const transportDone = byKey.get('transport')?.completed ?? true;
  const housingDone = byKey.get('housing')?.completed ?? true;

  if (completeness.percentage === 100) {
    return {
      id: 'ready_for_departure',
      label: 'جاهز للتفويج والانطلاق',
      stepIndex: 4,
      totalSteps: 6,
      tone: 'emerald',
    };
  }

  if (status === 'قيد المراجعة') {
    return {
      id: 'under_review',
      label: 'قيد المراجعة وتدقيق البيانات',
      stepIndex: 1,
      totalSteps: 6,
      tone: 'amber',
    };
  }

  if (!docsDone || !finDone) {
    return {
      id: 'financial_pending',
      label: !finDone ? 'استكمال السداد والمستندات' : 'استكمال واعتماد المستندات',
      stepIndex: 2,
      totalSteps: 6,
      tone: 'amber',
    };
  }

  if (!transportDone || !housingDone) {
    return {
      id: 'logistics_prep',
      label: 'تجهيز النقل والتسكين والمجموعة',
      stepIndex: 3,
      totalSteps: 6,
      tone: 'sky',
    };
  }

  return {
    id: 'booking_confirmed',
    label: 'حجز معتمد — استكمال المتطلبات النهائية',
    stepIndex: 3,
    totalSteps: 6,
    tone: 'sky',
  };
}

// ============================================================================
// 5. Server & Client Strict RBAC Policy Engine (Least-Privilege Per Department)
// ============================================================================
export function resolveJourneyAccessPolicy(user: AdminUser | null | undefined): JourneyAccessPolicy {
  const role = normalizeOfficialRole(user?.role);
  const isSuper = isGeneralAdminUser(user);
  const perms = getEffectiveDetailedPermissions(user);

  const full: JourneySectionAccess = { view: true, edit: true, approve: true };
  const none: JourneySectionAccess = { view: false, edit: false, approve: false };

  if (isSuper) {
    return {
      role: 'الإدارة العامة',
      isSuperAdmin: true,
      canSearchByNationalId: true,
      canSearchByMobile: true,
      canViewNationalId: true,
      canViewMobile: true,
      canViewEmail: true,
      canViewHealth: true,
      canViewFinancialDetails: true,
      canViewIdImage: true,
      canManageRequirementsConfig: true,
      sections: {
        personal: full,
        contact: full,
        booking: full,
        finance: full,
        documents: full,
        transport: full,
        housing: full,
        group: full,
        supervisor: full,
        adminRequirements: full,
        tasks: full,
        serviceRequests: full,
        adminNotes: full,
        auditLog: { view: true, edit: false },
      },
    };
  }

  const canPilgrimsView = canPerformOperation(user, 'pilgrims', 'view');
  const canPilgrimsEdit = canPerformOperation(user, 'pilgrims', 'edit');
  const canPilgrimsApprove = canPerformOperation(user, 'pilgrims', 'approve');
  const canHousingTransportView = canPerformOperation(user, 'housing_transport', 'view');
  const canHousingTransportEdit = canPerformOperation(user, 'housing_transport', 'edit');
  const canFinanceView = canPerformOperation(user, 'finance', 'view');
  const canFinanceEdit = canPerformOperation(user, 'finance', 'edit');
  const canFinanceApprove = canPerformOperation(user, 'finance', 'approve');
  const canPackagesManage = canPerformOperation(user, 'packages', 'manage') || canPerformOperation(user, 'staff_system', 'manage');

  // Fine-grained field visibility per department function:
  // - الإشراف المكتبي: operational full access except Finance (unless explicitly overridden)
  // - الإشراف المالي: financial full access + basic identity, NO ID card image or transport/housing edits
  // - الإشراف الديني: guidance essentials (name, marji, hajjType, group, supervisor, bus/housing view), NO nationalId/mobile/IBAN/finance/ID image
  // - الإشراف الثقافي: program essentials (name, package, group, supervisor, tasks/notes), NO nationalId/mobile/IBAN/finance/housing/ID image
  const isOffice = role === 'الإشراف المكتبي';
  const isFinance = role === 'الإشراف المالي';
  const isReligious = role === 'الإشراف الديني';
  const isCultural = role === 'الإشراف الثقافي';

  const canViewNationalId = isOffice || isFinance || Boolean(user?.customPermissionsOverride && perms.pilgrims.edit);
  const canViewMobile = isOffice || isFinance || Boolean(user?.customPermissionsOverride && perms.pilgrims.edit);
  const canViewEmail = isOffice || isFinance;
  const canViewHealth = isOffice || isReligious;
  const canViewIdImage = isOffice || Boolean(canPilgrimsApprove && !isFinance && !isReligious && !isCultural);
  const canViewFinancialDetails = canFinanceView;

  const sections: Record<JourneySectionId, JourneySectionAccess> = {
    personal: {
      view: true, // Always see safe non-PII identity (full name, gender, nationality, marji)
      edit: isOffice && canPilgrimsEdit,
    },
    contact: {
      view: canViewMobile || canViewEmail,
      edit: isOffice && canPilgrimsEdit,
    },
    booking: {
      view: true,
      edit: isOffice && canPilgrimsEdit,
      approve: isOffice && canPilgrimsApprove,
    },
    finance: canFinanceView
      ? {
          view: true,
          edit: canFinanceEdit,
          approve: canFinanceApprove,
        }
      : none,
    documents:
      isOffice || canPilgrimsApprove
        ? {
            view: true,
            edit: canPilgrimsEdit,
            approve: canPilgrimsApprove,
          }
        : isFinance
        ? { view: true, edit: false, approve: false } // Finance sees document status list (without ID image)
        : none,
    transport:
      canHousingTransportView || isReligious
        ? {
            view: true,
            edit: canHousingTransportEdit && !isReligious && !isCultural,
          }
        : none,
    housing:
      canHousingTransportView || isReligious
        ? {
            view: true,
            edit: canHousingTransportEdit && !isReligious && !isCultural,
          }
        : none,
    group: {
      view: true,
      edit: isOffice && canHousingTransportEdit,
    },
    supervisor: {
      view: true,
      edit: isOffice && canPilgrimsEdit,
    },
    adminRequirements: {
      view: isOffice || isFinance || canPilgrimsView,
      edit: (isOffice && canPilgrimsEdit) || (isFinance && canFinanceEdit),
      approve: isOffice && canPilgrimsApprove,
    },
    tasks: {
      view: true,
      edit: true, // Every department can create/update tasks for their workflow
    },
    serviceRequests: {
      view: true,
      edit: true, // Every department can log/update customer service tickets
    },
    adminNotes: {
      view: true,
      edit: true,
    },
    auditLog: {
      view: isOffice || isFinance || isReligious || canPilgrimsView,
      edit: false,
    },
  };

  return {
    role,
    isSuperAdmin: false,
    canSearchByNationalId: canViewNationalId,
    canSearchByMobile: canViewMobile,
    canViewNationalId,
    canViewMobile,
    canViewEmail,
    canViewHealth,
    canViewFinancialDetails,
    canViewIdImage,
    canManageRequirementsConfig: canPackagesManage,
    sections,
  };
}

// ============================================================================
// 6. Server-Side Data Projection & Redaction (Strips Unauthorized Fields!)
// ============================================================================
export function sanitizePilgrimForPolicy(
  pilgrim: Pilgrim,
  policy: JourneyAccessPolicy
): Record<string, any> {
  const safe: Record<string, any> = {
    id: pilgrim.id,
    createdAt: pilgrim.createdAt,
    fileNumber: resolvePilgrimFileNumber(pilgrim),
    registrationReference: pilgrim.registrationReference,
    membershipNumber: pilgrim.membershipNumber,
    firstName: pilgrim.firstName,
    secondName: pilgrim.secondName,
    thirdName: pilgrim.thirdName,
    lastName: pilgrim.lastName,
    englishFullName: pilgrim.englishFullName,
    gender: pilgrim.gender,
    nationality: pilgrim.nationality,
    seasonYear: resolvePilgrimSeasonYear(pilgrim),
    hajjYear: pilgrim.hajjYear,
    season: pilgrim.season,
    selectedPackage: pilgrim.selectedPackage,
    packageType: pilgrim.packageType,
    hajjType: pilgrim.hajjType,
    lastHajjYear: pilgrim.lastHajjYear,
    currentMarji: pilgrim.currentMarji,
    customMarji: pilgrim.customMarji,
    previousMarji: pilgrim.previousMarji,
    status: pilgrim.status,
    rejectionReason: pilgrim.rejectionReason,
    statusNotes: pilgrim.statusNotes,
    isDeleted: pilgrim.isDeleted,
    transport: pilgrim.transport,
    groupNumber: pilgrim.groupNumber || '',
    groupName: pilgrim.groupName || '',
    assignedSupervisorId: pilgrim.assignedSupervisorId || '',
    assignedSupervisorName: pilgrim.assignedSupervisorName || '',
    journeyStage: pilgrim.journeyStage || '',
    hasMahram: pilgrim.hasMahram,
    mahramDetails: Array.isArray(pilgrim.mahramDetails)
      ? pilgrim.mahramDetails.map((m) => ({
          name: m.name,
          relation: m.relation,
          ...(policy.canViewNationalId ? { nationalId: m.nationalId } : {}),
        }))
      : [],
  };

  if (policy.canViewNationalId) {
    safe.nationalId = pilgrim.nationalId;
    safe.idIssueDate = pilgrim.idIssueDate;
    safe.idIssueDateHijri = pilgrim.idIssueDateHijri;
    safe.idExpiryDate = pilgrim.idExpiryDate;
    safe.idExpiryDateHijri = pilgrim.idExpiryDateHijri;
    safe.birthDate = pilgrim.birthDate;
    safe.birthDateHijri = pilgrim.birthDateHijri;
  }

  if (policy.canViewIdImage) {
    safe.nationalIdImage = pilgrim.nationalIdImage;
  }

  if (policy.canViewMobile) {
    safe.mobile = pilgrim.mobile;
    safe.whatsapp = pilgrim.whatsapp;
    safe.whatsappNotificationsEnabled = pilgrim.whatsappNotificationsEnabled;
    safe.whatsappNotificationMobile = pilgrim.whatsappNotificationMobile;
  }

  if (policy.canViewEmail) {
    safe.email = pilgrim.email;
  }

  if (policy.canViewHealth) {
    safe.healthConditions = pilgrim.healthConditions || [];
    safe.otherHealthCondition = pilgrim.otherHealthCondition;
    safe.hasBackPain = pilgrim.hasBackPain;
    safe.needsAssistance = pilgrim.needsAssistance;
    safe.isPregnant = pilgrim.isPregnant;
    safe.hasSpeechDifficulty = pilgrim.hasSpeechDifficulty;
    safe.mobilityIndependence = pilgrim.mobilityIndependence;
    safe.vaccinationCompleted = pilgrim.vaccinationCompleted;
    safe.vaccinationDate = pilgrim.vaccinationDate;
    safe.vaccinationDateHijri = pilgrim.vaccinationDateHijri;
  }

  if (policy.sections.transport.view) {
    safe.busNumber = pilgrim.busNumber;
    safe.busSeat = pilgrim.busSeat;
    safe.flightNumberOutbound = pilgrim.flightNumberOutbound;
    safe.flightNumberReturn = pilgrim.flightNumberReturn;
    safe.flightTicketNumber = pilgrim.flightTicketNumber;
  }

  if (policy.sections.housing.view) {
    safe.roomNumber = pilgrim.roomNumber;
    safe.roomNumberMakkah = pilgrim.roomNumberMakkah;
    safe.roomNumberMadinah = pilgrim.roomNumberMadinah;
    safe.roomNumberMina = pilgrim.roomNumberMina;
    safe.madinahPrivateRoomRequested = pilgrim.madinahPrivateRoomRequested;
    safe.madinahPrivateRoomNote = pilgrim.madinahPrivateRoomNote;
  }

  if (policy.canViewFinancialDetails && policy.sections.finance.view) {
    safe.totalPackagePrice = pilgrim.totalPackagePrice;
    safe.paidAmount = pilgrim.paidAmount;
    safe.remainingAmount = pilgrim.remainingAmount;
    safe.transferAmount = pilgrim.transferAmount;
    safe.paymentReceiptDate = pilgrim.paymentReceiptDate;
    safe.bankName = pilgrim.bankName;
    safe.bankAccountName = pilgrim.bankAccountName;
    safe.iban = pilgrim.iban;
    safe.bankReferenceNumber = pilgrim.bankReferenceNumber;
    safe.paymentInstallments = pilgrim.paymentInstallments || [];
    safe.paymentReceived = pilgrim.paymentReceived;
    safe.paymentReportedByPilgrim = pilgrim.paymentReportedByPilgrim;
    safe.paymentReportedDate = pilgrim.paymentReportedDate;
    safe.paymentReportedDateHijri = pilgrim.paymentReportedDateHijri;
    safe.paymentApprovedByAdmin = pilgrim.paymentApprovedByAdmin;
    safe.paymentApprovedBy = pilgrim.paymentApprovedBy;
    safe.paymentApprovedAt = pilgrim.paymentApprovedAt;
  }

  return safe;
}

export function sanitizeJourneyRecordForPolicy(
  record: PilgrimJourneyRecord,
  policy: JourneyAccessPolicy
): PilgrimJourneyRecord {
  return {
    ...record,
    documents: policy.sections.documents.view
      ? record.documents.map((docItem) => ({
          ...docItem,
          fileUrl:
            docItem.key === 'national_id' && !policy.canViewIdImage
              ? undefined
              : docItem.fileUrl,
        }))
      : [],
    adminRequirements: policy.sections.adminRequirements.view ? record.adminRequirements : [],
    tasks: policy.sections.tasks.view ? record.tasks : [],
    serviceRequests: policy.sections.serviceRequests.view ? record.serviceRequests : [],
    adminNotes: policy.sections.adminNotes.view
      ? record.adminNotes.filter((note) => {
          if (policy.isSuperAdmin) return true;
          if (note.visibility === 'management_only') return false;
          if (note.visibility === 'department_only') return note.department === policy.role;
          return true;
        })
      : [],
    timeline: policy.sections.auditLog.view ? record.timeline : [],
  };
}

// ============================================================================
// 7. Allowed Editable Core Fields Per Policy (Server-Side Write Enforcement)
// ============================================================================
const SECTION_FIELD_MAP: Record<string, string[]> = {
  personal: [
    'firstName',
    'secondName',
    'thirdName',
    'lastName',
    'englishFullName',
    'gender',
    'nationality',
    'nationalId',
    'birthDate',
    'birthDateHijri',
    'idIssueDate',
    'idExpiryDate',
    'currentMarji',
    'customMarji',
    'healthConditions',
    'otherHealthCondition',
    'needsAssistance',
    'mobilityIndependence',
  ],
  contact: ['mobile', 'whatsapp', 'email', 'whatsappNotificationsEnabled', 'whatsappNotificationMobile'],
  booking: ['selectedPackage', 'hajjType', 'status', 'rejectionReason', 'statusNotes', 'journeyStage', 'fileNumber'],
  finance: [
    'totalPackagePrice',
    'paidAmount',
    'remainingAmount',
    'transferAmount',
    'paymentReceiptDate',
    'bankName',
    'bankAccountName',
    'iban',
    'bankReferenceNumber',
    'paymentInstallments',
    'paymentReceived',
    'paymentApprovedByAdmin',
    'paymentApprovedBy',
    'paymentApprovedAt',
  ],
  transport: [
    'transport',
    'busNumber',
    'busSeat',
    'flightNumberOutbound',
    'flightNumberReturn',
    'flightTicketNumber',
  ],
  housing: [
    'roomNumber',
    'roomNumberMakkah',
    'roomNumberMadinah',
    'roomNumberMina',
    'madinahPrivateRoomRequested',
    'madinahPrivateRoomNote',
  ],
  group: ['groupNumber', 'groupName'],
  supervisor: ['assignedSupervisorId', 'assignedSupervisorName'],
};

export function validateCorePatchAgainstPolicy(
  patch: Record<string, any>,
  policy: JourneyAccessPolicy
): { allowed: boolean; unauthorizedFields: string[]; sanitizedPatch: Record<string, any>; touchedCategories: string[] } {
  const unauthorizedFields: string[] = [];
  const sanitizedPatch: Record<string, any> = {};
  const touchedCategories = new Set<string>();

  for (const [field, value] of Object.entries(patch || {})) {
    let matchedSection: JourneySectionId | null = null;
    for (const [sec, fields] of Object.entries(SECTION_FIELD_MAP)) {
      if (fields.includes(field)) {
        matchedSection = sec as JourneySectionId;
        break;
      }
    }
    if (!matchedSection) {
      unauthorizedFields.push(field);
      continue;
    }
    if (!policy.sections[matchedSection]?.edit) {
      const isFinanceStatusConfirm =
        field === 'status' &&
        Boolean(policy.sections.finance?.edit) &&
        (value === 'مكتمل الدفع' || value === 'قيد المراجعة');
      if (!isFinanceStatusConfirm) {
        unauthorizedFields.push(field);
        continue;
      }
      sanitizedPatch[field] = value;
      touchedCategories.add('finance');
      continue;
    }
    sanitizedPatch[field] = value;
    touchedCategories.add(matchedSection);
  }

  return {
    allowed: unauthorizedFields.length === 0,
    unauthorizedFields,
    sanitizedPatch,
    touchedCategories: Array.from(touchedCategories),
  };
}
