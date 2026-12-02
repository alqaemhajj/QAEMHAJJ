import type { AdminUser, HajjPackage, Pilgrim } from '../types';
import type { PilgrimJourneyRecord } from '../types/pilgrimJourney';
import type { CrmTicket } from '../types/crm';
import type {
  OperationalBus,
  OperationalFlight,
  OperationalGroup,
  OperationalHotel,
} from '../types/operations';
import type {
  GeneratedReportDataset,
  ReportCategoryId,
  ReportColumnDefinition,
  ReportDefinition,
  ReportFilterConfig,
  ReportId,
  ReportSummaryMetric,
} from '../types/reportsAndGovernance';
import {
  calculateJourneyCompleteness,
  hydrateJourneyRecordWithLivePilgrim,
  resolvePackageRequirementsProfile,
  resolvePilgrimFileNumber,
  resolvePilgrimFullName,
  resolvePilgrimSeasonYear,
} from './pilgrimJourneyEngine';

function parseSarAmount(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.max(0, raw);
  const str = String(raw ?? '')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[,،\s]/g, '');
  const match = str.match(/-?\d+(?:\.\d+)?/);
  if (!match) return 0;
  const parsed = Number(match[0]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export interface ReportsDataContext {
  pilgrims: Pilgrim[];
  packages: HajjPackage[];
  journeyRecords: Record<string, PilgrimJourneyRecord>;
  crmTickets: CrmTicket[];
  groups: OperationalGroup[];
  flights: OperationalFlight[];
  buses: OperationalBus[];
  hotels: OperationalHotel[];
  adminUsers: AdminUser[];
  now?: Date;
}

export const REPORT_CATEGORIES: Array<{
  id: ReportCategoryId;
  label: string;
  subtitle: string;
}> = [
  { id: 'pilgrims', label: 'تقارير الحجاج', subtitle: 'كشوف الحجاج والباقات والمجموعات واكتمال البيانات' },
  { id: 'finance', label: 'التقارير المالية', subtitle: 'المبالغ المستحقة والمحصلة والمتبقية والمتأخرات والحركات' },
  { id: 'transport', label: 'تقارير النقل', subtitle: 'كشوف الطيران والتذاكر والحافلات والمقاعد والرحلات الناقصة' },
  { id: 'housing', label: 'تقارير السكن', subtitle: 'كشف الغرف والفنادق والغرف الشاغرة وغير المسكنين' },
  { id: 'operations', label: 'التقارير التشغيلية', subtitle: 'المهام وأداء الأقسام والموظفين ومركز خدمة الحجاج والشكاوى' },
];

const c = (
  key: string,
  label: string,
  opts?: { defaultVisible?: boolean; isNumeric?: boolean; isCurrency?: boolean }
): ReportColumnDefinition => ({
  key,
  label,
  defaultVisible: opts?.defaultVisible ?? true,
  isNumeric: opts?.isNumeric,
  isCurrency: opts?.isCurrency,
});

export const OFFICIAL_REPORTS_CATALOG: ReportDefinition[] = [
  // ======================== 1. تقارير الحجاج ========================
  {
    id: 'pilgrims_total',
    category: 'pilgrims',
    categoryLabel: 'تقارير الحجاج',
    title: 'تقرير إجمالي الحجاج المعتمد',
    description: 'الكشف الشامل بجميع الحجاج المسجلين مع الباقة والمجموعة وحالة الحجز ونسبة الاكتمال.',
    requiredModule: 'pilgrims',
    defaultOrientation: 'landscape',
    columns: [
      c('seq', 'م'),
      c('fileNumber', 'رقم الملف'),
      c('fullName', 'اسم الحاج'),
      c('nationalId', 'رقم الهوية'),
      c('mobile', 'الجوال'),
      c('gender', 'الجنس'),
      c('seasonYear', 'الموسم'),
      c('packageTitle', 'الباقة'),
      c('groupNumber', 'المجموعة'),
      c('status', 'حالة الحجز'),
      c('completeness', 'نسبة الاكتمال', { isNumeric: true }),
      c('createdAt', 'تاريخ التسجيل'),
    ],
  },
  {
    id: 'pilgrims_by_package',
    category: 'pilgrims',
    categoryLabel: 'تقارير الحجاج',
    title: 'تقرير الحجاج حسب الباقة',
    description: 'توزيع أعداد الحجاج وحالاتهم وقيمة الباقات مجمعة حسب كل باقة حج أو عمرة.',
    requiredModule: 'pilgrims',
    defaultOrientation: 'landscape',
    columns: [
      c('seq', 'م'),
      c('packageTitle', 'اسم الباقة'),
      c('transportType', 'وسيلة النقل'),
      c('totalCount', 'إجمالي الحجاج', { isNumeric: true }),
      c('confirmedCount', 'المؤكدون', { isNumeric: true }),
      c('reviewCount', 'قيد المراجعة', { isNumeric: true }),
      c('maleCount', 'رجال', { isNumeric: true }),
      c('femaleCount', 'نساء', { isNumeric: true }),
      c('avgCompleteness', 'متوسط الاكتمال'),
      c('totalDue', 'إجمالي قيمة الباقة', { isNumeric: true, isCurrency: true }),
    ],
  },
  {
    id: 'pilgrims_by_group',
    category: 'pilgrims',
    categoryLabel: 'تقارير الحجاج',
    title: 'تقرير الحجاج حسب المجموعة',
    description: 'توزيع الحجاج على المجموعات مع اسم المشرف والسعة ونسبة الإشغال.',
    requiredModule: 'pilgrims',
    defaultOrientation: 'landscape',
    columns: [
      c('seq', 'م'),
      c('groupNumber', 'رقم المجموعة'),
      c('groupName', 'اسم المجموعة'),
      c('supervisor', 'المشرف المسؤول'),
      c('assignedCount', 'عدد الحجاج', { isNumeric: true }),
      c('capacity', 'السعة', { isNumeric: true }),
      c('occupancy', 'نسبة الإشغال'),
      c('confirmedCount', 'المؤكدون', { isNumeric: true }),
      c('readyCount', 'الجاهزون للسفر', { isNumeric: true }),
    ],
  },
  {
    id: 'pilgrims_by_status',
    category: 'pilgrims',
    categoryLabel: 'تقارير الحجاج',
    title: 'تقرير الحجاج حسب حالة الحجز',
    description: 'إحصاء وتصنيف الحجاج حسب حالة الحجز (مؤكد، قيد المراجعة، ملغي) مع النسب والمبالغ.',
    requiredModule: 'pilgrims',
    defaultOrientation: 'portrait',
    columns: [
      c('seq', 'م'),
      c('status', 'حالة الحجز'),
      c('count', 'عدد الحجاج', { isNumeric: true }),
      c('share', 'النسبة المئوية'),
      c('totalDue', 'المستحق', { isNumeric: true, isCurrency: true }),
      c('totalPaid', 'المحصل', { isNumeric: true, isCurrency: true }),
      c('totalRemaining', 'المتبقي', { isNumeric: true, isCurrency: true }),
    ],
  },
  {
    id: 'pilgrims_incomplete',
    category: 'pilgrims',
    categoryLabel: 'تقارير الحجاج',
    title: 'تقرير الحجاج الذين لم تكتمل بياناتهم',
    description: 'حصر الحجاج ذوي المتطلبات أو المستندات أو البيانات الناقصة للمتابعة الفورية.',
    requiredModule: 'pilgrims',
    defaultOrientation: 'landscape',
    columns: [
      c('seq', 'م'),
      c('fileNumber', 'رقم الملف'),
      c('fullName', 'اسم الحاج'),
      c('mobile', 'الجوال'),
      c('packageTitle', 'الباقة'),
      c('groupNumber', 'المجموعة'),
      c('completeness', 'نسبة الاكتمال', { isNumeric: true }),
      c('missingCount', 'عدد النواقص', { isNumeric: true }),
      c('missingDetails', 'أبرز البيانات والمتطلبات الناقصة'),
    ],
  },

  // ======================== 2. التقارير المالية ========================
  {
    id: 'finance_total_due',
    category: 'finance',
    categoryLabel: 'التقارير المالية',
    title: 'تقرير إجمالي المبالغ المستحقة',
    description: 'بيان تفصيلي بقيمة الباقات والمستحقات المالية الإجمالية على كل حاج.',
    requiredModule: 'finance',
    defaultOrientation: 'landscape',
    columns: [
      c('seq', 'م'),
      c('fileNumber', 'رقم الملف'),
      c('fullName', 'اسم الحاج'),
      c('packageTitle', 'الباقة'),
      c('groupNumber', 'المجموعة'),
      c('dueAmount', 'المبلغ المستحق (ريال)', { isNumeric: true, isCurrency: true }),
      c('paidAmount', 'المبلغ المحصل (ريال)', { isNumeric: true, isCurrency: true }),
      c('remainingAmount', 'المتبقي (ريال)', { isNumeric: true, isCurrency: true }),
      c('paymentStatus', 'الحالة المالية'),
    ],
  },
  {
    id: 'finance_collected',
    category: 'finance',
    categoryLabel: 'التقارير المالية',
    title: 'تقرير المبالغ المحصلة',
    description: 'كشف الحجاج المسددين كلياً أو جزئياً مع تفاصيل المبالغ المحصلة والبنك وتاريخ الاعتماد.',
    requiredModule: 'finance',
    defaultOrientation: 'landscape',
    columns: [
      c('seq', 'م'),
      c('fileNumber', 'رقم الملف'),
      c('fullName', 'اسم الحاج'),
      c('packageTitle', 'الباقة'),
      c('paidAmount', 'المبلغ المحصل (ريال)', { isNumeric: true, isCurrency: true }),
      c('bankName', 'البنك / القناة'),
      c('approvalStatus', 'اعتماد المالية'),
      c('paymentDate', 'تاريخ السداد'),
    ],
  },
  {
    id: 'finance_remaining',
    category: 'finance',
    categoryLabel: 'التقارير المالية',
    title: 'تقرير المبالغ المتبقية',
    description: 'كشف الحجاج الذين لا يزال عليهم رصيد متبقٍ مع نسبة السداد وقيمة المتبقي.',
    requiredModule: 'finance',
    defaultOrientation: 'landscape',
    columns: [
      c('seq', 'م'),
      c('fileNumber', 'رقم الملف'),
      c('fullName', 'اسم الحاج'),
      c('mobile', 'الجوال'),
      c('packageTitle', 'الباقة'),
      c('dueAmount', 'المستحق (ريال)', { isNumeric: true, isCurrency: true }),
      c('paidAmount', 'المدفوع (ريال)', { isNumeric: true, isCurrency: true }),
      c('remainingAmount', 'المتبقي (ريال)', { isNumeric: true, isCurrency: true }),
      c('collectionRate', 'نسبة السداد'),
    ],
  },
  {
    id: 'finance_overdue',
    category: 'finance',
    categoryLabel: 'التقارير المالية',
    title: 'تقرير المتأخرات المالية',
    description: 'حصر الحجاج المتأخرين في السداد (بدون سداد أو برصيد متأخر يتجاوز 14 يوماً أو بانتظار الاعتماد).',
    requiredModule: 'finance',
    defaultOrientation: 'landscape',
    columns: [
      c('seq', 'م'),
      c('fileNumber', 'رقم الملف'),
      c('fullName', 'اسم الحاج'),
      c('mobile', 'الجوال'),
      c('packageTitle', 'الباقة'),
      c('dueAmount', 'المستحق (ريال)', { isNumeric: true, isCurrency: true }),
      c('remainingAmount', 'المتأخر (ريال)', { isNumeric: true, isCurrency: true }),
      c('daysSinceReg', 'أيام منذ التسجيل', { isNumeric: true }),
      c('overdueReason', 'تصنيف التأخر'),
    ],
  },
  {
    id: 'finance_transactions',
    category: 'finance',
    categoryLabel: 'التقارير المالية',
    title: 'تقرير الحركات المالية والدفعات',
    description: 'سجل تفصيلي لجميع الدفعات والحوالات المسجلة (سداد كامل أو أقساط) مع المراجع والبنوك.',
    requiredModule: 'finance',
    defaultOrientation: 'landscape',
    columns: [
      c('seq', 'م'),
      c('txDate', 'تاريخ الحركة'),
      c('fileNumber', 'رقم الملف'),
      c('fullName', 'اسم الحاج'),
      c('txType', 'نوع الدفعة'),
      c('amount', 'المبلغ (ريال)', { isNumeric: true, isCurrency: true }),
      c('bankName', 'البنك'),
      c('reference', 'الرقم المرجعي'),
      c('status', 'حالة الاعتماد'),
    ],
  },

  // ======================== 3. تقارير النقل ========================
  {
    id: 'transport_flights_manifest',
    category: 'transport',
    categoryLabel: 'تقارير النقل',
    title: 'تقرير كشوف الطيران',
    description: 'كشف المسافرين جواً مع شركة الطيران وأرقام رحلات الذهاب والعودة والمطارات.',
    requiredModule: 'housing_transport',
    defaultOrientation: 'landscape',
    columns: [
      c('seq', 'م'),
      c('fileNumber', 'رقم الملف'),
      c('fullName', 'اسم الحاج'),
      c('englishName', 'الاسم بالإنجليزية'),
      c('airline', 'شركة الطيران'),
      c('outboundFlight', 'رحلة الذهاب'),
      c('returnFlight', 'رحلة العودة'),
      c('departureDate', 'تاريخ الذهاب'),
      c('seatNumber', 'المقعد'),
    ],
  },
  {
    id: 'transport_tickets',
    category: 'transport',
    categoryLabel: 'تقارير النقل',
    title: 'تقرير أرقام التذاكر والحجوزات (PNR)',
    description: 'متابعة إصدار تذاكر الطيران وأكواد الحجز وحالة التذكرة لكل حاج.',
    requiredModule: 'housing_transport',
    defaultOrientation: 'landscape',
    columns: [
      c('seq', 'م'),
      c('fileNumber', 'رقم الملف'),
      c('fullName', 'اسم الحاج'),
      c('nationalId', 'رقم الهوية'),
      c('ticketNumber', 'رقم التذكرة'),
      c('pnr', 'رمز الحجز PNR'),
      c('outboundFlight', 'رقم الرحلة'),
      c('ticketStatus', 'حالة الإصدار'),
    ],
  },
  {
    id: 'transport_buses_manifest',
    category: 'transport',
    categoryLabel: 'تقارير النقل',
    title: 'تقرير كشوف الحافلات والإركاب',
    description: 'بيان الحجاج الموزعين على الحافلات مع رقم الحافلة والمقعد والمجموعة ونقطة التجمع.',
    requiredModule: 'housing_transport',
    defaultOrientation: 'landscape',
    columns: [
      c('seq', 'م'),
      c('busNumber', 'رقم الحافلة'),
      c('seatNumber', 'رقم المقعد'),
      c('fileNumber', 'رقم الملف'),
      c('fullName', 'اسم الحاج'),
      c('mobile', 'الجوال'),
      c('groupNumber', 'المجموعة'),
      c('driverOrRoute', 'المسار / السائق'),
    ],
  },
  {
    id: 'transport_seat_distribution',
    category: 'transport',
    categoryLabel: 'تقارير النقل',
    title: 'تقرير توزيع المقاعد وإشغال الحافلات',
    description: 'ملخص السعة والمقاعد المحجوزة والشاغرة ونسبة الإشغال لكل حافلة.',
    requiredModule: 'housing_transport',
    defaultOrientation: 'portrait',
    columns: [
      c('seq', 'م'),
      c('busNumber', 'الحافلة'),
      c('driverName', 'السائق'),
      c('capacity', 'السعة الكلية', { isNumeric: true }),
      c('occupied', 'المقاعد المشغولة', { isNumeric: true }),
      c('vacant', 'المقاعد الشاغرة', { isNumeric: true }),
      c('occupancyRate', 'نسبة الإشغال'),
      c('status', 'الحالة التشغيلية'),
    ],
  },
  {
    id: 'transport_incomplete_trips',
    category: 'transport',
    categoryLabel: 'تقارير النقل',
    title: 'تقرير الرحلات وبيانات النقل غير المكتملة',
    description: 'حصر الحجاج الذين تنقصهم بيانات الحافلة أو المقعد أو رحلة الطيران أو رقم التذكرة.',
    requiredModule: 'housing_transport',
    defaultOrientation: 'landscape',
    columns: [
      c('seq', 'م'),
      c('fileNumber', 'رقم الملف'),
      c('fullName', 'اسم الحاج'),
      c('mobile', 'الجوال'),
      c('transportType', 'وسيلة النقل'),
      c('packageTitle', 'الباقة'),
      c('missingTransport', 'النواقص في النقل والتفويج'),
    ],
  },

  // ======================== 4. تقارير السكن ========================
  {
    id: 'housing_rooms_roster',
    category: 'housing',
    categoryLabel: 'تقارير السكن',
    title: 'تقرير كشف الغرف والتسكين',
    description: 'بيان تفصيلي بالغرف وأسماء الحجاج المسكنين في مكة المكرمة والمدينة المنورة ومنى.',
    requiredModule: 'housing_transport',
    defaultOrientation: 'landscape',
    columns: [
      c('seq', 'م'),
      c('fileNumber', 'رقم الملف'),
      c('fullName', 'اسم الحاج'),
      c('gender', 'الجنس'),
      c('groupNumber', 'المجموعة'),
      c('makkahRoom', 'غرفة مكة'),
      c('madinahRoom', 'غرفة المدينة'),
      c('minaCamp', 'خيمة / غرفة منى'),
      c('housingStatus', 'حالة التسكين'),
    ],
  },
  {
    id: 'housing_by_hotel',
    category: 'housing',
    categoryLabel: 'تقارير السكن',
    title: 'تقرير كشف الحجاج حسب الفندق',
    description: 'ملخص إشغال الفنادق والمقرات مع عدد الغرف والأسرة المشغولة والشاغرة.',
    requiredModule: 'housing_transport',
    defaultOrientation: 'landscape',
    columns: [
      c('seq', 'م'),
      c('hotelName', 'اسم الفندق / المقر'),
      c('location', 'الموقع'),
      c('roomsCount', 'عدد الغرف', { isNumeric: true }),
      c('totalBeds', 'إجمالي الأسرة', { isNumeric: true }),
      c('occupiedBeds', 'المسكنون', { isNumeric: true }),
      c('vacantBeds', 'الأسرة الشاغرة', { isNumeric: true }),
      c('occupancyRate', 'نسبة الإشغال'),
    ],
  },
  {
    id: 'housing_vacant_rooms',
    category: 'housing',
    categoryLabel: 'تقارير السكن',
    title: 'تقرير الغرف الشاغرة والمتاحة للتسكين',
    description: 'حصر الغرف الفارغة أو ذات الأسرة المتاحة في جميع فنادق ومقرات القافلة.',
    requiredModule: 'housing_transport',
    defaultOrientation: 'portrait',
    columns: [
      c('seq', 'م'),
      c('hotelName', 'الفندق'),
      c('location', 'الموقع'),
      c('roomNumber', 'رقم الغرفة'),
      c('roomType', 'النوع / التصنيف'),
      c('capacity', 'السعة', { isNumeric: true }),
      c('occupied', 'المسكنون', { isNumeric: true }),
      c('vacant', 'الأسرة المتاحة', { isNumeric: true }),
    ],
  },
  {
    id: 'housing_unassigned_pilgrims',
    category: 'housing',
    categoryLabel: 'تقارير السكن',
    title: 'تقرير الحجاج غير المسكنين',
    description: 'قائمة الحجاج النشطين الذين لم يتم تخصيص غرف لهم في مكة أو المدينة أو منى بعد.',
    requiredModule: 'housing_transport',
    defaultOrientation: 'landscape',
    columns: [
      c('seq', 'م'),
      c('fileNumber', 'رقم الملف'),
      c('fullName', 'اسم الحاج'),
      c('gender', 'الجنس'),
      c('mobile', 'الجوال'),
      c('packageTitle', 'الباقة'),
      c('groupNumber', 'المجموعة'),
      c('missingLocations', 'المقرات غير المسكن بها'),
    ],
  },

  // ======================== 5. التقارير التشغيلية ========================
  {
    id: 'ops_completed_tasks',
    category: 'operations',
    categoryLabel: 'التقارير التشغيلية',
    title: 'تقرير المهام المكتملة',
    description: 'سجل المهام التشغيلية المنجزة المرتبطة بملفات الحجاج مع المسؤول وتاريخ الإنجاز.',
    requiredModule: 'pilgrims',
    defaultOrientation: 'landscape',
    columns: [
      c('seq', 'م'),
      c('taskTitle', 'عنوان المهمة'),
      c('pilgrimName', 'الحاج المرتبط'),
      c('department', 'القسم'),
      c('assignee', 'المسؤول'),
      c('priority', 'الأولوية'),
      c('completedAt', 'تاريخ الإنجاز'),
    ],
  },
  {
    id: 'ops_overdue_tasks',
    category: 'operations',
    categoryLabel: 'التقارير التشغيلية',
    title: 'تقرير المهام المتأخرة والمفتوحة',
    description: 'متابعة المهام المتجاوزة لتاريخ الاستحقاق أو العالقة في ملفات الحجاج.',
    requiredModule: 'pilgrims',
    defaultOrientation: 'landscape',
    columns: [
      c('seq', 'م'),
      c('taskTitle', 'عنوان المهمة'),
      c('pilgrimName', 'الحاج المرتبط'),
      c('department', 'القسم'),
      c('assignee', 'المسؤول'),
      c('priority', 'الأولوية'),
      c('dueDate', 'تاريخ الاستحقاق'),
      c('status', 'الحالة'),
    ],
  },
  {
    id: 'ops_department_performance',
    category: 'operations',
    categoryLabel: 'التقارير التشغيلية',
    title: 'تقرير أداء الأقسام التشغيلية',
    description: 'مقارنة إنجاز المهام وإغلاق تذاكر خدمة الحجاج ومعدل الإنجاز لكل قسم.',
    requiredModule: 'staff_system',
    defaultOrientation: 'landscape',
    columns: [
      c('seq', 'م'),
      c('department', 'القسم'),
      c('totalTasks', 'إجمالي المهام', { isNumeric: true }),
      c('completedTasks', 'المهام المكتملة', { isNumeric: true }),
      c('overdueTasks', 'المهام المتأخرة', { isNumeric: true }),
      c('totalTickets', 'تذاكر الخدمة', { isNumeric: true }),
      c('resolvedTickets', 'التذاكر المغلقة', { isNumeric: true }),
      c('completionRate', 'نسبة الإنجاز'),
    ],
  },
  {
    id: 'ops_employee_performance',
    category: 'operations',
    categoryLabel: 'التقارير التشغيلية',
    title: 'تقرير أداء الموظفين والمشرفين',
    description: 'تقييم حجم المهام والتذاكر المسندة والمنجزة لكل مشرف وموظف في القافلة.',
    requiredModule: 'staff_system',
    defaultOrientation: 'landscape',
    columns: [
      c('seq', 'م'),
      c('staffName', 'اسم الموظف / المشرف'),
      c('role', 'الدور الوظيفي'),
      c('status', 'حالة الحساب'),
      c('assignedTasks', 'المهام المسندة', { isNumeric: true }),
      c('completedTasks', 'المهام المنجزة', { isNumeric: true }),
      c('handledTickets', 'تذاكر الخدمة المعالجة', { isNumeric: true }),
      c('avgRating', 'متوسط التقييم'),
    ],
  },
  {
    id: 'ops_crm_requests',
    category: 'operations',
    categoryLabel: 'التقارير التشغيلية',
    title: 'تقرير طلبات خدمة العملاء (CRM)',
    description: 'سجل شامل بجميع تذاكر وطلبات مركز خدمة الحجاج وحالاتها وأولوياتها والأقسام المختصة.',
    requiredModule: 'pilgrims',
    defaultOrientation: 'landscape',
    columns: [
      c('seq', 'م'),
      c('ticketNumber', 'رقم التذكرة'),
      c('pilgrimName', 'اسم الحاج'),
      c('categoryName', 'نوع الطلب'),
      c('subject', 'الموضوع'),
      c('department', 'القسم المختص'),
      c('assignee', 'الموظف المسؤول'),
      c('priority', 'الأولوية'),
      c('status', 'الحالة'),
      c('createdAt', 'تاريخ الإنشاء'),
    ],
  },
  {
    id: 'ops_complaints_status',
    category: 'operations',
    categoryLabel: 'التقارير التشغيلية',
    title: 'تقرير الشكاوى المفتوحة والمغلقة',
    description: 'متابعة دقيقة لجميع الشكاوى المسجلة وحالة حلها ومدة المعالجة وتقييم رضا الحاج.',
    requiredModule: 'pilgrims',
    defaultOrientation: 'landscape',
    columns: [
      c('seq', 'م'),
      c('ticketNumber', 'رقم الشكوى'),
      c('pilgrimName', 'اسم الحاج'),
      c('subject', 'موضوع الشكوى'),
      c('department', 'القسم المختص'),
      c('priority', 'الأولوية'),
      c('status', 'الحالة'),
      c('stateBucket', 'التصنيف'),
      c('rating', 'التقييم'),
      c('createdAt', 'التاريخ'),
    ],
  },
];

export function getReportDefinition(reportId: ReportId): ReportDefinition {
  return (
    OFFICIAL_REPORTS_CATALOG.find((r) => r.id === reportId) || OFFICIAL_REPORTS_CATALOG[0]
  );
}

export function createDefaultReportFilters(reportId: ReportId): ReportFilterConfig {
  const def = getReportDefinition(reportId);
  return {
    dateFrom: '',
    dateTo: '',
    seasonYear: 'all',
    groupNumber: 'all',
    packageName: 'all',
    department: 'all',
    status: 'all',
    selectedColumnKeys: def.columns.filter((col) => col.defaultVisible).map((col) => col.key),
    includeSummaryCards: true,
    includeTotalsRow: true,
    orientation: 'auto',
  };
}

function formatSar(amount: number): string {
  return `${Math.round(amount).toLocaleString('en-US')} ريال`;
}

function normalizeDateKey(raw?: string): string {
  if (!raw) return '';
  const str = String(raw).trim();
  const isoMatch = str.match(/^(\d{4}-\d{2}-\d{2})/);
  if (isoMatch) return isoMatch[1];
  const parsed = new Date(str);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString().slice(0, 10);
  }
  return '';
}

function matchesDateRange(rawDate: string | undefined, from: string, to: string): boolean {
  if (!from && !to) return true;
  const key = normalizeDateKey(rawDate);
  if (!key) return false;
  if (from && key < from) return false;
  if (to && key > to) return false;
  return true;
}

function matchPackage(pilgrim: Pilgrim, packages: HajjPackage[]): HajjPackage | null {
  const title = (pilgrim.selectedPackage || pilgrim.packageType || '').trim().toLowerCase();
  if (!title) return null;
  return (
    packages.find((p) => p.title.trim().toLowerCase() === title) ||
    packages.find(
      (p) =>
        title.includes(p.title.trim().toLowerCase()) ||
        p.title.trim().toLowerCase().includes(title)
    ) ||
    null
  );
}

function resolveFinancials(pilgrim: Pilgrim, matchedPkg: HajjPackage | null) {
  const due =
    typeof pilgrim.totalPackagePrice === 'number' && pilgrim.totalPackagePrice > 0
      ? pilgrim.totalPackagePrice
      : parseSarAmount(matchedPkg?.price);
  const installmentsSum = Array.isArray(pilgrim.paymentInstallments)
    ? pilgrim.paymentInstallments.reduce((acc, ins) => acc + (Number(ins.amount) || 0), 0)
    : 0;
  let paid = 0;
  if (typeof pilgrim.paidAmount === 'number' && pilgrim.paidAmount > 0) {
    paid = pilgrim.paidAmount;
  } else if (installmentsSum > 0) {
    paid = installmentsSum;
  } else if (pilgrim.paymentApprovedByAdmin || pilgrim.paymentReceived) {
    paid = due;
  }
  const remaining = Math.max(0, due - paid);
  return { due, paid, remaining };
}

function buildFilterSummaryText(filters: ReportFilterConfig): string {
  const parts: string[] = [];
  if (filters.seasonYear && filters.seasonYear !== 'all') parts.push(`الموسم: ${filters.seasonYear}هـ`);
  if (filters.packageName && filters.packageName !== 'all') parts.push(`الباقة: ${filters.packageName}`);
  if (filters.groupNumber && filters.groupNumber !== 'all') parts.push(`المجموعة: ${filters.groupNumber}`);
  if (filters.department && filters.department !== 'all') parts.push(`القسم: ${filters.department}`);
  if (filters.status && filters.status !== 'all') parts.push(`الحالة: ${filters.status}`);
  if (filters.dateFrom || filters.dateTo) {
    parts.push(`الفترة: ${filters.dateFrom || 'البداية'} ← ${filters.dateTo || 'اليوم'}`);
  }
  return parts.length > 0 ? parts.join(' • ') : 'كافة السجلات (بدون قيود تصفية)';
}

function projectRowsBySelectedColumns(
  definition: ReportDefinition,
  rawRecords: Record<string, string | number>[],
  filters: ReportFilterConfig,
  totalsRecord?: Record<string, string | number>
): {
  columns: ReportColumnDefinition[];
  rows: (string | number)[][];
  totalsRow?: (string | number)[];
} {
  const selectedSet = new Set(
    filters.selectedColumnKeys.length > 0
      ? filters.selectedColumnKeys
      : definition.columns.map((c) => c.key)
  );
  const columns = definition.columns.filter((col) => selectedSet.has(col.key));
  const effectiveCols = columns.length > 0 ? columns : definition.columns;

  const rows = rawRecords.map((rec) => effectiveCols.map((col) => rec[col.key] ?? '—'));
  const totalsRow =
    filters.includeTotalsRow && totalsRecord
      ? effectiveCols.map((col, idx) => {
          if (totalsRecord[col.key] !== undefined) return totalsRecord[col.key];
          return idx === 0 ? 'الإجمالي' : '';
        })
      : undefined;

  return { columns: effectiveCols, rows, totalsRow };
}

export function generateOfficialReport(
  reportId: ReportId,
  ctx: ReportsDataContext,
  inputFilters?: Partial<ReportFilterConfig>
): GeneratedReportDataset {
  const definition = getReportDefinition(reportId);
  const defaults = createDefaultReportFilters(reportId);
  const filters: ReportFilterConfig = {
    ...defaults,
    ...(inputFilters || {}),
    selectedColumnKeys:
      inputFilters?.selectedColumnKeys && inputFilters.selectedColumnKeys.length > 0
        ? inputFilters.selectedColumnKeys
        : defaults.selectedColumnKeys,
  };
  const now = ctx.now || new Date();
  const todayIso = now.toISOString().slice(0, 10);

  const activePilgrims = (ctx.pilgrims || []).filter((p) => !p.isDeleted && p.status !== 'محذوف');

  // Pre-filter pilgrims by global customizer criteria
  const filteredPilgrims = activePilgrims.filter((p) => {
    const season = resolvePilgrimSeasonYear(p);
    if (filters.seasonYear !== 'all' && season !== filters.seasonYear) return false;
    const pkgTitle = p.selectedPackage || p.packageType || 'التسجيل العام';
    if (filters.packageName !== 'all' && pkgTitle !== filters.packageName) return false;
    const grp = String(p.groupNumber || p.groupName || '').trim();
    if (filters.groupNumber !== 'all' && grp !== filters.groupNumber) return false;
    if (
      filters.status !== 'all' &&
      definition.category !== 'operations' &&
      String(p.status || '') !== filters.status
    ) {
      return false;
    }
    if (!matchesDateRange(p.createdAt, filters.dateFrom, filters.dateTo)) {
      return false;
    }
    return true;
  });

  const isConfirmedStatus = (st?: string) =>
    st === 'مقبول ومؤكد' || st === 'تم القبول' || st === 'مكتمل' || st === 'مكتمل الدفع';
  const isExcludedStatus = (st?: string) =>
    st === 'مرفوض' || st === 'معتذر' || st === 'محذوف';

  // Helper to compute completeness per pilgrim
  const computePilgrimEval = (p: Pilgrim) => {
    const pkg = matchPackage(p, ctx.packages || []);
    const profile = resolvePackageRequirementsProfile(p, pkg, null);
    const hydrated = hydrateJourneyRecordWithLivePilgrim(p, ctx.journeyRecords?.[p.id], profile);
    const completeness = calculateJourneyCompleteness(p, hydrated, pkg, null);
    const fin = resolveFinancials(p, pkg);
    return { pkg, hydrated, completeness, fin };
  };

  let rawRows: Record<string, string | number>[] = [];
  let summaryCards: ReportSummaryMetric[] = [];
  let totalsRecord: Record<string, string | number> | undefined;
  let totalSourceRecords = activePilgrims.length;

  switch (reportId) {
    // =========================================================================
    // 1. تقارير الحجاج
    // =========================================================================
    case 'pilgrims_total': {
      let sumComp = 0;
      let confirmed = 0;
      rawRows = filteredPilgrims.map((p, idx) => {
        const { completeness } = computePilgrimEval(p);
        sumComp += completeness.percentage;
        if (isConfirmedStatus(p.status)) confirmed++;
        return {
          seq: idx + 1,
          fileNumber: resolvePilgrimFileNumber(p),
          fullName: resolvePilgrimFullName(p),
          nationalId: p.nationalId || '—',
          mobile: p.mobile || '—',
          gender: p.gender || '—',
          seasonYear: `${resolvePilgrimSeasonYear(p)}هـ`,
          packageTitle: p.selectedPackage || p.packageType || 'التسجيل العام',
          groupNumber: p.groupNumber || p.groupName || 'غير مسند',
          status: p.status || 'قيد المراجعة',
          completeness: `${completeness.percentage}%`,
          createdAt: normalizeDateKey(p.createdAt) || '—',
        };
      });
      const avgComp = filteredPilgrims.length ? Math.round(sumComp / filteredPilgrims.length) : 0;
      summaryCards = [
        { label: 'إجمالي الحجاج', value: filteredPilgrims.length },
        { label: 'الحجوزات المؤكدة', value: confirmed, tone: 'positive' },
        { label: 'متوسط اكتمال الملفات', value: `${avgComp}%` },
        { label: 'قيد المراجعة', value: filteredPilgrims.length - confirmed, tone: 'warning' },
      ];
      totalsRecord = {
        seq: 'الإجمالي',
        fullName: `${filteredPilgrims.length} حاج`,
        completeness: `${avgComp}%`,
      };
      break;
    }

    case 'pilgrims_by_package': {
      const map = new Map<string, Pilgrim[]>();
      filteredPilgrims.forEach((p) => {
        const key = p.selectedPackage || p.packageType || 'التسجيل العام';
        const list = map.get(key) || [];
        list.push(p);
        map.set(key, list);
      });
      let grandTotal = 0;
      let grandConfirmed = 0;
      let grandDue = 0;
      rawRows = Array.from(map.entries()).map(([pkgTitle, list], idx) => {
        let confirmed = 0;
        let review = 0;
        let males = 0;
        let females = 0;
        let compSum = 0;
        let dueSum = 0;
        const matched = (ctx.packages || []).find((p) => p.title === pkgTitle) || null;
        list.forEach((p) => {
          const ev = computePilgrimEval(p);
          if (isConfirmedStatus(p.status)) confirmed++;
          else if (!isExcludedStatus(p.status)) review++;
          if (p.gender === 'أنثى') females++;
          else males++;
          compSum += ev.completeness.percentage;
          dueSum += ev.fin.due;
        });
        grandTotal += list.length;
        grandConfirmed += confirmed;
        grandDue += dueSum;
        return {
          seq: idx + 1,
          packageTitle: pkgTitle,
          transportType: matched?.transport || list[0]?.transport || 'غير محدد',
          totalCount: list.length,
          confirmedCount: confirmed,
          reviewCount: review,
          maleCount: males,
          femaleCount: females,
          avgCompleteness: `${list.length ? Math.round(compSum / list.length) : 0}%`,
          totalDue: formatSar(dueSum),
        };
      });
      summaryCards = [
        { label: 'عدد الباقات', value: rawRows.length },
        { label: 'إجمالي الحجاج', value: grandTotal },
        { label: 'المؤكدون', value: grandConfirmed, tone: 'positive' },
        { label: 'إجمالي قيمة الباقات', value: formatSar(grandDue) },
      ];
      totalsRecord = {
        seq: 'الإجمالي الكلي',
        totalCount: grandTotal,
        confirmedCount: grandConfirmed,
        totalDue: formatSar(grandDue),
      };
      break;
    }

    case 'pilgrims_by_group': {
      const groupByKey = new Map<string, OperationalGroup>();
      (ctx.groups || []).forEach((g) => {
        groupByKey.set(g.groupNumber, g);
      });
      const buckets = new Map<string, Pilgrim[]>();
      (ctx.groups || []).forEach((g) => {
        if (filters.groupNumber === 'all' || filters.groupNumber === g.groupNumber) {
          buckets.set(g.groupNumber, []);
        }
      });
      filteredPilgrims.forEach((p) => {
        const key = String(p.groupNumber || p.groupName || 'غير مسند لمجموعة').trim();
        const arr = buckets.get(key) || [];
        arr.push(p);
        buckets.set(key, arr);
      });
      let totalAssigned = 0;
      let totalCap = 0;
      let totalReady = 0;
      rawRows = Array.from(buckets.entries()).map(([grpKey, list], idx) => {
        const meta = groupByKey.get(grpKey);
        const cap = meta?.capacity || Math.max(list.length, 45);
        const confirmed = list.filter((p) => isConfirmedStatus(p.status)).length;
        const ready = list.filter((p) => computePilgrimEval(p).completeness.percentage >= 85).length;
        const occ = cap > 0 ? Math.min(100, Math.round((list.length / cap) * 100)) : 0;
        totalAssigned += list.length;
        totalCap += cap;
        totalReady += ready;
        return {
          seq: idx + 1,
          groupNumber: grpKey,
          groupName: meta?.name || grpKey,
          supervisor: meta?.supervisorName || list[0]?.assignedSupervisorName || 'غير معين',
          assignedCount: list.length,
          capacity: cap,
          occupancy: `${occ}%`,
          confirmedCount: confirmed,
          readyCount: ready,
        };
      });
      summaryCards = [
        { label: 'عدد المجموعات', value: rawRows.length },
        { label: 'إجمالي الحجاج', value: totalAssigned },
        { label: 'الجاهزون للسفر', value: totalReady, tone: 'positive' },
        { label: 'السعة الاستيعابية', value: totalCap },
      ];
      totalsRecord = {
        seq: 'الإجمالي الكلي',
        assignedCount: totalAssigned,
        capacity: totalCap,
        readyCount: totalReady,
      };
      break;
    }

    case 'pilgrims_by_status': {
      const buckets = new Map<string, { count: number; due: number; paid: number; rem: number }>();
      filteredPilgrims.forEach((p) => {
        const st = p.status || 'قيد المراجعة';
        const cur = buckets.get(st) || { count: 0, due: 0, paid: 0, rem: 0 };
        const { fin } = computePilgrimEval(p);
        cur.count += 1;
        cur.due += fin.due;
        cur.paid += fin.paid;
        cur.rem += fin.remaining;
        buckets.set(st, cur);
      });
      const total = filteredPilgrims.length;
      let gDue = 0;
      let gPaid = 0;
      let gRem = 0;
      rawRows = Array.from(buckets.entries()).map(([st, v], idx) => {
        gDue += v.due;
        gPaid += v.paid;
        gRem += v.rem;
        return {
          seq: idx + 1,
          status: st,
          count: v.count,
          share: total > 0 ? `${Math.round((v.count / total) * 100)}%` : '0%',
          totalDue: formatSar(v.due),
          totalPaid: formatSar(v.paid),
          totalRemaining: formatSar(v.rem),
        };
      });
      summaryCards = [
        { label: 'إجمالي السجلات', value: total },
        { label: 'إجمالي المستحق', value: formatSar(gDue) },
        { label: 'إجمالي المحصل', value: formatSar(gPaid), tone: 'positive' },
        { label: 'إجمالي المتبقي', value: formatSar(gRem), tone: 'warning' },
      ];
      totalsRecord = {
        seq: 'الإجمالي الكلي',
        count: total,
        share: '100%',
        totalDue: formatSar(gDue),
        totalPaid: formatSar(gPaid),
        totalRemaining: formatSar(gRem),
      };
      break;
    }

    case 'pilgrims_incomplete': {
      const incompleteItems = filteredPilgrims
        .map((p) => ({ p, ev: computePilgrimEval(p) }))
        .filter(({ ev }) => ev.completeness.percentage < 100);
      rawRows = incompleteItems.map(({ p, ev }, idx) => {
        const missingList = Array.isArray(ev.completeness.missingSummary)
          ? ev.completeness.missingSummary
          : [];
        return {
          seq: idx + 1,
          fileNumber: resolvePilgrimFileNumber(p),
          fullName: resolvePilgrimFullName(p),
          mobile: p.mobile || '—',
          packageTitle: p.selectedPackage || p.packageType || 'التسجيل العام',
          groupNumber: p.groupNumber || 'غير مسند',
          completeness: `${ev.completeness.percentage}%`,
          missingCount: missingList.length,
          missingDetails: missingList.slice(0, 4).join('، ') || 'استكمال المراجعة',
        };
      });
      summaryCards = [
        { label: 'حجاج ببيانات غير مكتملة', value: incompleteItems.length, tone: 'warning' },
        { label: 'أقل من 50% اكتمالاً', value: incompleteItems.filter((x) => x.ev.completeness.percentage < 50).length, tone: 'danger' },
        { label: 'إجمالي المفحوصين', value: filteredPilgrims.length },
      ];
      totalsRecord = { seq: 'الإجمالي', fullName: `${incompleteItems.length} حاج يحتاج استكمال` };
      break;
    }

    // =========================================================================
    // 2. التقارير المالية
    // =========================================================================
    case 'finance_total_due': {
      let gDue = 0;
      let gPaid = 0;
      let gRem = 0;
      rawRows = filteredPilgrims.map((p, idx) => {
        const { fin } = computePilgrimEval(p);
        gDue += fin.due;
        gPaid += fin.paid;
        gRem += fin.remaining;
        const payStatus =
          fin.remaining <= 0 && fin.due > 0
            ? 'مسدد بالكامل'
            : fin.paid > 0
            ? 'سداد جزئي'
            : 'غير مسدد';
        return {
          seq: idx + 1,
          fileNumber: resolvePilgrimFileNumber(p),
          fullName: resolvePilgrimFullName(p),
          packageTitle: p.selectedPackage || p.packageType || '—',
          groupNumber: p.groupNumber || '—',
          dueAmount: formatSar(fin.due),
          paidAmount: formatSar(fin.paid),
          remainingAmount: formatSar(fin.remaining),
          paymentStatus: payStatus,
        };
      });
      summaryCards = [
        { label: 'إجمالي المستحقات', value: formatSar(gDue) },
        { label: 'إجمالي المحصل', value: formatSar(gPaid), tone: 'positive' },
        { label: 'إجمالي المتبقي', value: formatSar(gRem), tone: 'warning' },
        { label: 'نسبة التحصيل', value: `${gDue > 0 ? Math.round((gPaid / gDue) * 100) : 0}%` },
      ];
      totalsRecord = {
        seq: 'الإجمالي الكلي',
        dueAmount: formatSar(gDue),
        paidAmount: formatSar(gPaid),
        remainingAmount: formatSar(gRem),
      };
      break;
    }

    case 'finance_collected': {
      let gPaid = 0;
      let approvedCount = 0;
      const paidList = filteredPilgrims
        .map((p) => ({ p, ev: computePilgrimEval(p) }))
        .filter(({ ev }) => ev.fin.paid > 0);
      rawRows = paidList.map(({ p, ev }, idx) => {
        gPaid += ev.fin.paid;
        if (p.paymentApprovedByAdmin) approvedCount++;
        return {
          seq: idx + 1,
          fileNumber: resolvePilgrimFileNumber(p),
          fullName: resolvePilgrimFullName(p),
          packageTitle: p.selectedPackage || p.packageType || '—',
          paidAmount: formatSar(ev.fin.paid),
          bankName: p.bankName || p.paymentInstallments?.[0]?.bankName || 'تحويل بنكي',
          approvalStatus: p.paymentApprovedByAdmin ? 'معتمد مالياً' : 'بانتظار الاعتماد',
          paymentDate: normalizeDateKey(p.paymentApprovedAt || p.paymentInstallments?.[0]?.date || p.createdAt) || '—',
        };
      });
      summaryCards = [
        { label: 'عدد المسددين', value: paidList.length, tone: 'positive' },
        { label: 'إجمالي المبالغ المحصلة', value: formatSar(gPaid), tone: 'positive' },
        { label: 'عمليات معتمدة', value: approvedCount },
        { label: 'بانتظار الاعتماد', value: paidList.length - approvedCount, tone: 'warning' },
      ];
      totalsRecord = { seq: 'الإجمالي الكلي', paidAmount: formatSar(gPaid) };
      break;
    }

    case 'finance_remaining': {
      let gDue = 0;
      let gPaid = 0;
      let gRem = 0;
      const remList = filteredPilgrims
        .map((p) => ({ p, ev: computePilgrimEval(p) }))
        .filter(({ ev }) => ev.fin.remaining > 0);
      rawRows = remList.map(({ p, ev }, idx) => {
        gDue += ev.fin.due;
        gPaid += ev.fin.paid;
        gRem += ev.fin.remaining;
        const rate = ev.fin.due > 0 ? Math.round((ev.fin.paid / ev.fin.due) * 100) : 0;
        return {
          seq: idx + 1,
          fileNumber: resolvePilgrimFileNumber(p),
          fullName: resolvePilgrimFullName(p),
          mobile: p.mobile || '—',
          packageTitle: p.selectedPackage || p.packageType || '—',
          dueAmount: formatSar(ev.fin.due),
          paidAmount: formatSar(ev.fin.paid),
          remainingAmount: formatSar(ev.fin.remaining),
          collectionRate: `${rate}%`,
        };
      });
      summaryCards = [
        { label: 'حجاج عليهم مبالغ متبقية', value: remList.length, tone: 'warning' },
        { label: 'إجمالي المتبقي', value: formatSar(gRem), tone: 'danger' },
        { label: 'المدفوع منهم حتى الآن', value: formatSar(gPaid) },
      ];
      totalsRecord = {
        seq: 'الإجمالي الكلي',
        dueAmount: formatSar(gDue),
        paidAmount: formatSar(gPaid),
        remainingAmount: formatSar(gRem),
      };
      break;
    }

    case 'finance_overdue': {
      let gOverdue = 0;
      const overdueItems = filteredPilgrims
        .map((p) => {
          const ev = computePilgrimEval(p);
          const regDate = new Date(p.createdAt || now.toISOString());
          const daysSince = Math.max(
            0,
            Math.floor((now.getTime() - (Number.isNaN(regDate.getTime()) ? now.getTime() : regDate.getTime())) / 86400000)
          );
          const hasPendingPaymentDeclaration = Boolean(
            p.paymentReportedByPilgrim && !p.paymentApprovedByAdmin
          );
          const isOverdue =
            ev.fin.remaining > 0 &&
            (ev.fin.paid === 0 || daysSince >= 14 || hasPendingPaymentDeclaration);
          const reason = hasPendingPaymentDeclaration
            ? 'إشعار سداد مرفوع بانتظار الاعتماد'
            : ev.fin.paid === 0
            ? 'لم يتم تسجيل أي دفعة'
            : `رصيد متأخر منذ ${daysSince} يوماً`;
          return { p, ev, daysSince, isOverdue, reason };
        })
        .filter((item) => item.isOverdue);

      rawRows = overdueItems.map(({ p, ev, daysSince, reason }, idx) => {
        gOverdue += ev.fin.remaining;
        return {
          seq: idx + 1,
          fileNumber: resolvePilgrimFileNumber(p),
          fullName: resolvePilgrimFullName(p),
          mobile: p.mobile || '—',
          packageTitle: p.selectedPackage || p.packageType || '—',
          dueAmount: formatSar(ev.fin.due),
          remainingAmount: formatSar(ev.fin.remaining),
          daysSinceReg: daysSince,
          overdueReason: reason,
        };
      });
      summaryCards = [
        { label: 'إجمالي حالات التأخر', value: overdueItems.length, tone: 'danger' },
        { label: 'إجمالي المتأخرات', value: formatSar(gOverdue), tone: 'danger' },
      ];
      totalsRecord = { seq: 'الإجمالي الكلي', remainingAmount: formatSar(gOverdue) };
      break;
    }

    case 'finance_transactions': {
      let txTotal = 0;
      const txList: Record<string, string | number>[] = [];
      filteredPilgrims.forEach((p) => {
        const ev = computePilgrimEval(p);
        const fileNum = resolvePilgrimFileNumber(p);
        const name = resolvePilgrimFullName(p);
        if (Array.isArray(p.paymentInstallments) && p.paymentInstallments.length > 0) {
          p.paymentInstallments.forEach((ins, iIdx) => {
            const amt = Number(ins.amount) || 0;
            txTotal += amt;
            txList.push({
              seq: txList.length + 1,
              txDate: normalizeDateKey(ins.date) || '—',
              fileNumber: fileNum,
              fullName: name,
              txType: `دفعة رقم ${iIdx + 1}`,
              amount: formatSar(amt),
              bankName: ins.bankName || p.bankName || 'تحويل بنكي',
              reference: ins.referenceNumber || p.registrationReference || '—',
              status: p.paymentApprovedByAdmin ? 'معتمد' : 'قيد المراجعة',
            });
          });
        } else if (ev.fin.paid > 0) {
          txTotal += ev.fin.paid;
          txList.push({
            seq: txList.length + 1,
            txDate: normalizeDateKey(p.paymentApprovedAt || p.createdAt) || '—',
            fileNumber: fileNum,
            fullName: name,
            txType: ev.fin.remaining === 0 ? 'سداد كامل' : 'دفعة مسجلة',
            amount: formatSar(ev.fin.paid),
            bankName: p.bankName || 'تحويل بنكي',
            reference: p.registrationReference || '—',
            status: p.paymentApprovedByAdmin ? 'معتمد' : 'بانتظار الاعتماد',
          });
        }
      });
      rawRows = txList;
      summaryCards = [
        { label: 'إجمالي الحركات المالية', value: txList.length },
        { label: 'إجمالي قيمة الحركات', value: formatSar(txTotal), tone: 'positive' },
      ];
      totalsRecord = { seq: 'الإجمالي الكلي', amount: formatSar(txTotal) };
      break;
    }

    // =========================================================================
    // 3. تقارير النقل
    // =========================================================================
    case 'transport_flights_manifest': {
      const airPilgrims = filteredPilgrims.filter(
        (p) =>
          p.transport === 'طائرة' ||
          Boolean(p.flightNumberOutbound || p.flightNumberReturn || p.flightTicketNumber)
      );
      const flightByPilgrim = new Map<
        string,
        { airline: string; seat: string; departureDate: string; flightNumber: string; returnFlight: string }
      >();
      (ctx.flights || []).forEach((f) => {
        Object.values(f.passengers || {}).forEach((pax) => {
          flightByPilgrim.set(pax.pilgrimId, {
            airline: f.airline,
            seat: pax.seatNumber || '—',
            departureDate: f.departureDate || '—',
            flightNumber: f.flightNumber || '—',
            returnFlight: f.returnFlightNumber || '—',
          });
        });
      });

      rawRows = airPilgrims.map((p, idx) => {
        const flMeta = flightByPilgrim.get(p.id);
        return {
          seq: idx + 1,
          fileNumber: resolvePilgrimFileNumber(p),
          fullName: resolvePilgrimFullName(p),
          englishName: p.englishFullName || '—',
          airline: flMeta?.airline || p.flightAirline || 'الخطوط السعودية',
          outboundFlight: p.flightNumberOutbound || flMeta?.flightNumber || 'غير محدد',
          returnFlight: p.flightNumberReturn || flMeta?.returnFlight || 'غير محدد',
          departureDate: p.flightDepartureDate || flMeta?.departureDate || '—',
          seatNumber: flMeta?.seat || '—',
        };
      });
      summaryCards = [
        { label: 'إجمالي ركاب الطيران', value: airPilgrims.length },
        { label: 'رحلات مجدولة', value: (ctx.flights || []).length },
        {
          label: 'مكتملو رقم الرحلة',
          value: airPilgrims.filter((p) => Boolean(p.flightNumberOutbound || flightByPilgrim.has(p.id))).length,
          tone: 'positive',
        },
      ];
      totalsRecord = { seq: 'الإجمالي', fullName: `${airPilgrims.length} مسافر جوي` };
      break;
    }

    case 'transport_tickets': {
      const airPilgrims = filteredPilgrims.filter(
        (p) =>
          p.transport === 'طائرة' ||
          Boolean(p.flightNumberOutbound || p.flightTicketNumber)
      );
      const paxByPilgrim = new Map<string, { ticket: string; seat: string; flightNo: string }>();
      (ctx.flights || []).forEach((f) => {
        Object.values(f.passengers || {}).forEach((pax) => {
          paxByPilgrim.set(pax.pilgrimId, {
            ticket: pax.ticketNumber || '',
            seat: pax.seatNumber || '—',
            flightNo: f.flightNumber || '—',
          });
        });
      });
      let issued = 0;
      rawRows = airPilgrims.map((p, idx) => {
        const pax = paxByPilgrim.get(p.id);
        const ticketNo = p.flightTicketNumber || pax?.ticket || '';
        const hasTicket = Boolean(ticketNo);
        if (hasTicket) issued++;
        return {
          seq: idx + 1,
          fileNumber: resolvePilgrimFileNumber(p),
          fullName: resolvePilgrimFullName(p),
          nationalId: p.nationalId || '—',
          ticketNumber: ticketNo || 'لم تصدر بعد',
          pnr: pax?.seat || '—',
          outboundFlight: p.flightNumberOutbound || pax?.flightNo || '—',
          ticketStatus: hasTicket ? 'مكتمل (تم الإصدار)' : 'بانتظار الإصدار',
        };
      });
      summaryCards = [
        { label: 'إجمالي مستحقي التذاكر', value: airPilgrims.length },
        { label: 'تذاكر صادرة', value: issued, tone: 'positive' },
        { label: 'بانتظار الإصدار', value: airPilgrims.length - issued, tone: 'warning' },
      ];
      totalsRecord = { seq: 'الإجمالي', ticketStatus: `${issued} صادرة / ${airPilgrims.length}` };
      break;
    }

    case 'transport_buses_manifest': {
      const busPilgrims = filteredPilgrims.filter(
        (p) => p.transport !== 'طائرة' || Boolean(p.busNumber)
      );
      const busMap = new Map<string, OperationalBus>();
      (ctx.buses || []).forEach((b) => busMap.set(b.busNumber, b));
      rawRows = busPilgrims.map((p, idx) => {
        const busMeta = p.busNumber ? busMap.get(p.busNumber) : undefined;
        return {
          seq: idx + 1,
          busNumber: p.busNumber || 'غير مخصص',
          seatNumber: p.busSeat || '—',
          fileNumber: resolvePilgrimFileNumber(p),
          fullName: resolvePilgrimFullName(p),
          mobile: p.mobile || '—',
          groupNumber: p.groupNumber || '—',
          driverOrRoute: busMeta
            ? `${busMeta.assemblyPoint || 'المسار الرسمي'} (${busMeta.driverName || '—'})`
            : '—',
        };
      });
      summaryCards = [
        { label: 'إجمالي ركاب الحافلات', value: busPilgrims.length },
        { label: 'مخصصو حافلة', value: busPilgrims.filter((p) => Boolean(p.busNumber)).length, tone: 'positive' },
        { label: 'عدد الحافلات التشغيلية', value: (ctx.buses || []).length },
      ];
      totalsRecord = { seq: 'الإجمالي', fullName: `${busPilgrims.length} راكب` };
      break;
    }

    case 'transport_seat_distribution': {
      totalSourceRecords = (ctx.buses || []).length;
      let totalCap = 0;
      let totalOcc = 0;
      const busesSource: OperationalBus[] =
        (ctx.buses || []).length > 0
          ? ctx.buses
          : Array.from(new Set(filteredPilgrims.map((p) => p.busNumber).filter(Boolean))).map(
              (busNum, i): OperationalBus => ({
                id: `derived-${i}`,
                busNumber: String(busNum),
                capacity: 49,
                seasonYear: '1448',
                driverName: '—',
                driverPhone: '',
                supervisorName: '—',
                assemblyPoint: '—',
                departureDateTime: '',
                createdAt: todayIso,
                updatedAt: todayIso,
              })
            );
      rawRows = busesSource.map((bus, idx) => {
        const occupied = filteredPilgrims.filter((p) => p.busNumber === bus.busNumber).length;
        const cap = Number(bus.capacity) || 49;
        const vacant = Math.max(0, cap - occupied);
        const rate = cap > 0 ? Math.min(100, Math.round((occupied / cap) * 100)) : 0;
        totalCap += cap;
        totalOcc += occupied;
        return {
          seq: idx + 1,
          busNumber: bus.busNumber,
          driverName: bus.driverName || '—',
          capacity: cap,
          occupied,
          vacant,
          occupancyRate: `${rate}%`,
          status: vacant === 0 ? 'مكتملة العدد' : 'متاحة للإركاب',
        };
      });
      summaryCards = [
        { label: 'إجمالي الحافلات', value: busesSource.length },
        { label: 'إجمالي المقاعد', value: totalCap },
        { label: 'المقاعد المشغولة', value: totalOcc, tone: 'positive' },
        { label: 'المقاعد الشاغرة', value: Math.max(0, totalCap - totalOcc) },
      ];
      totalsRecord = {
        seq: 'الإجمالي الكلي',
        capacity: totalCap,
        occupied: totalOcc,
        vacant: Math.max(0, totalCap - totalOcc),
      };
      break;
    }

    case 'transport_incomplete_trips': {
      const incomplete = filteredPilgrims
        .map((p) => {
          const issues: string[] = [];
          if (p.transport === 'طائرة') {
            if (!p.flightNumberOutbound) issues.push('رقم رحلة الذهاب');
            if (!p.flightTicketNumber) issues.push('رقم التذكرة');
            if (!p.flightDepartureDate) issues.push('تاريخ الرحلة');
          } else {
            if (!p.busNumber) issues.push('تخصيص الحافلة');
            if (!p.busSeat) issues.push('رقم المقعد');
          }
          return { p, issues };
        })
        .filter((x) => x.issues.length > 0);

      rawRows = incomplete.map(({ p, issues }, idx) => ({
        seq: idx + 1,
        fileNumber: resolvePilgrimFileNumber(p),
        fullName: resolvePilgrimFullName(p),
        mobile: p.mobile || '—',
        transportType: p.transport || 'باص',
        packageTitle: p.selectedPackage || p.packageType || '—',
        missingTransport: issues.join(' • '),
      }));
      summaryCards = [
        { label: 'حجاج ببيانات نقل ناقصة', value: incomplete.length, tone: 'warning' },
        { label: 'إجمالي الحجاج المفحوصين', value: filteredPilgrims.length },
      ];
      totalsRecord = { seq: 'الإجمالي', fullName: `${incomplete.length} حاج` };
      break;
    }

    // =========================================================================
    // 4. تقارير السكن
    // =========================================================================
    case 'housing_rooms_roster': {
      let fullyAssigned = 0;
      rawRows = filteredPilgrims.map((p, idx) => {
        const hasMakkah = Boolean(p.roomNumberMakkah);
        const hasMadinah = Boolean(p.roomNumberMadinah);
        const hasMina = Boolean(p.roomNumberMina);
        if (hasMakkah && hasMadinah) fullyAssigned++;
        return {
          seq: idx + 1,
          fileNumber: resolvePilgrimFileNumber(p),
          fullName: resolvePilgrimFullName(p),
          gender: p.gender || '—',
          groupNumber: p.groupNumber || '—',
          makkahRoom: p.roomNumberMakkah || 'غير مسكن',
          madinahRoom: p.roomNumberMadinah || 'غير مسكن',
          minaCamp: p.roomNumberMina || 'غير مسكن',
          housingStatus:
            hasMakkah && hasMadinah ? 'مكتمل التسكين' : hasMakkah || hasMadinah || hasMina ? 'تسكين جزئي' : 'غير مسكن',
        };
      });
      summaryCards = [
        { label: 'إجمالي الحجاج', value: filteredPilgrims.length },
        { label: 'مكتملو التسكين', value: fullyAssigned, tone: 'positive' },
        { label: 'غير مكتمل التسكين', value: filteredPilgrims.length - fullyAssigned, tone: 'warning' },
      ];
      totalsRecord = { seq: 'الإجمالي', fullName: `${filteredPilgrims.length} حاج` };
      break;
    }

    case 'housing_by_hotel': {
      totalSourceRecords = (ctx.hotels || []).length;
      let gRooms = 0;
      let gBeds = 0;
      let gOcc = 0;
      const countRoomOccupants = (location: OperationalHotel['location'], roomNumber: string) => {
        const cleanRoom = String(roomNumber || '').trim();
        if (!cleanRoom) return 0;
        return activePilgrims.filter((p) => {
          if (location === 'مكة المكرمة') return String(p.roomNumberMakkah || '').trim() === cleanRoom;
          if (location === 'المدينة المنورة') return String(p.roomNumberMadinah || '').trim() === cleanRoom;
          return String(p.roomNumberMina || '').trim() === cleanRoom;
        }).length;
      };
      rawRows = (ctx.hotels || []).map((hotel, idx) => {
        const rooms = hotel.rooms || [];
        const totalBeds = rooms.reduce((s, r) => s + (Number(r.capacity) || 0), 0);
        const occBeds = rooms.reduce((s, r) => s + countRoomOccupants(hotel.location, r.roomNumber), 0);
        const vacant = Math.max(0, totalBeds - occBeds);
        const rate = totalBeds > 0 ? Math.min(100, Math.round((occBeds / totalBeds) * 100)) : 0;
        gRooms += rooms.length;
        gBeds += totalBeds;
        gOcc += occBeds;
        return {
          seq: idx + 1,
          hotelName: hotel.hotelName,
          location: hotel.location,
          roomsCount: rooms.length,
          totalBeds,
          occupiedBeds: occBeds,
          vacantBeds: vacant,
          occupancyRate: `${rate}%`,
        };
      });
      summaryCards = [
        { label: 'عدد الفنادق والمقرات', value: (ctx.hotels || []).length },
        { label: 'إجمالي الغرف', value: gRooms },
        { label: 'الأسرة المشغولة', value: gOcc, tone: 'positive' },
        { label: 'الأسرة الشاغرة', value: Math.max(0, gBeds - gOcc) },
      ];
      totalsRecord = {
        seq: 'الإجمالي الكلي',
        roomsCount: gRooms,
        totalBeds: gBeds,
        occupiedBeds: gOcc,
        vacantBeds: Math.max(0, gBeds - gOcc),
      };
      break;
    }

    case 'housing_vacant_rooms': {
      const vacantList: Record<string, string | number>[] = [];
      let totalVacantBeds = 0;
      (ctx.hotels || []).forEach((hotel) => {
        (hotel.rooms || []).forEach((room) => {
          const cap = Number(room.capacity) || 0;
          const cleanRoom = String(room.roomNumber || '').trim();
          const occ = cleanRoom
            ? activePilgrims.filter((p) => {
                if (hotel.location === 'مكة المكرمة') return String(p.roomNumberMakkah || '').trim() === cleanRoom;
                if (hotel.location === 'المدينة المنورة') return String(p.roomNumberMadinah || '').trim() === cleanRoom;
                return String(p.roomNumberMina || '').trim() === cleanRoom;
              }).length
            : 0;
          const vacant = Math.max(0, cap - occ);
          if (vacant > 0) {
            totalVacantBeds += vacant;
            vacantList.push({
              seq: vacantList.length + 1,
              hotelName: hotel.hotelName,
              location: hotel.location,
              roomNumber: room.roomNumber,
              roomType: room.genderPolicy || 'مفتوح',
              capacity: cap,
              occupied: occ,
              vacant,
            });
          }
        });
      });
      rawRows = vacantList;
      summaryCards = [
        { label: 'غرف بها شواغر', value: vacantList.length },
        { label: 'إجمالي الأسرة المتاحة', value: totalVacantBeds, tone: 'positive' },
      ];
      totalsRecord = { seq: 'الإجمالي الكلي', vacant: totalVacantBeds };
      break;
    }

    case 'housing_unassigned_pilgrims': {
      const unassigned = filteredPilgrims
        .map((p) => {
          const missing: string[] = [];
          if (!p.roomNumberMakkah) missing.push('مكة المكرمة');
          if (!p.roomNumberMadinah) missing.push('المدينة المنورة');
          if (!p.roomNumberMina) missing.push('منى');
          return { p, missing };
        })
        .filter((x) => x.missing.length > 0);
      rawRows = unassigned.map(({ p, missing }, idx) => ({
        seq: idx + 1,
        fileNumber: resolvePilgrimFileNumber(p),
        fullName: resolvePilgrimFullName(p),
        gender: p.gender || '—',
        mobile: p.mobile || '—',
        packageTitle: p.selectedPackage || p.packageType || '—',
        groupNumber: p.groupNumber || '—',
        missingLocations: missing.join(' • '),
      }));
      summaryCards = [
        { label: 'حجاج غير مكتملي التسكين', value: unassigned.length, tone: 'warning' },
        {
          label: 'بدون أي سكن مطلقاً',
          value: unassigned.filter((x) => x.missing.length === 3).length,
          tone: 'danger',
        },
      ];
      totalsRecord = { seq: 'الإجمالي', fullName: `${unassigned.length} حاج` };
      break;
    }

    // =========================================================================
    // 5. التقارير التشغيلية
    // =========================================================================
    case 'ops_completed_tasks':
    case 'ops_overdue_tasks': {
      const allTasks: Array<{
        taskTitle: string;
        pilgrimName: string;
        department: string;
        assignee: string;
        priority: string;
        status: string;
        dueDate: string;
        completedAt: string;
        createdAt: string;
      }> = [];
      const pilgrimNameById = new Map<string, string>();
      activePilgrims.forEach((p) => pilgrimNameById.set(p.id, resolvePilgrimFullName(p)));

      Object.values(ctx.journeyRecords || {}).forEach((rec) => {
        const pName = pilgrimNameById.get(rec.pilgrimId) || rec.pilgrimId;
        (rec.tasks || []).forEach((t) => {
          if (filters.department !== 'all' && String(t.department || '') !== filters.department) return;
          if (!matchesDateRange(t.createdAt, filters.dateFrom, filters.dateTo)) return;
          allTasks.push({
            taskTitle: t.title,
            pilgrimName: pName,
            department: String(t.department || 'الإشراف المكتبي'),
            assignee: t.assigneeName || 'غير معين',
            priority:
              t.priority === 'urgent'
                ? 'عاجل'
                : t.priority === 'high'
                ? 'مرتفع'
                : t.priority === 'low'
                ? 'منخفض'
                : 'متوسط',
            status: t.status,
            dueDate: t.dueDate || '—',
            completedAt: normalizeDateKey(t.completedAt) || '—',
            createdAt: t.createdAt || '',
          });
        });
      });

      totalSourceRecords = allTasks.length;
      const isTaskCompleted = (st: string) =>
        st === 'done' || st === 'مكتمل' || st === 'مكتملة' || st === 'منجز';
      if (reportId === 'ops_completed_tasks') {
        const done = allTasks.filter((t) => isTaskCompleted(t.status));
        rawRows = done.map((t, idx) => ({
          seq: idx + 1,
          taskTitle: t.taskTitle,
          pilgrimName: t.pilgrimName,
          department: t.department,
          assignee: t.assignee,
          priority: t.priority,
          completedAt: t.completedAt,
        }));
        summaryCards = [
          { label: 'المهام المكتملة', value: done.length, tone: 'positive' },
          { label: 'إجمالي المهام المسجلة', value: allTasks.length },
          {
            label: 'نسبة الإنجاز',
            value: `${allTasks.length ? Math.round((done.length / allTasks.length) * 100) : 0}%`,
          },
        ];
        totalsRecord = { seq: 'الإجمالي', taskTitle: `${done.length} مهمة مكتملة` };
      } else {
        const overdue = allTasks.filter(
          (t) => !isTaskCompleted(t.status) && (t.dueDate === '—' || t.dueDate <= todayIso)
        );
        rawRows = overdue.map((t, idx) => ({
          seq: idx + 1,
          taskTitle: t.taskTitle,
          pilgrimName: t.pilgrimName,
          department: t.department,
          assignee: t.assignee,
          priority: t.priority,
          dueDate: t.dueDate,
          status: t.dueDate !== '—' && t.dueDate < todayIso ? 'متأخرة' : 'مفتوحة / قيد التنفيذ',
        }));
        summaryCards = [
          { label: 'المهام المتأخرة والمفتوحة', value: overdue.length, tone: 'danger' },
          { label: 'إجمالي المهام', value: allTasks.length },
        ];
        totalsRecord = { seq: 'الإجمالي', taskTitle: `${overdue.length} مهمة تحتاج متابعة` };
      }
      break;
    }

    case 'ops_department_performance': {
      const deptStats = new Map<
        string,
        { totalTasks: number; doneTasks: number; overdueTasks: number; totalTickets: number; doneTickets: number }
      >();
      const ensureDept = (name: string) => {
        const clean = name || 'الإدارة العامة';
        if (!deptStats.has(clean)) {
          deptStats.set(clean, {
            totalTasks: 0,
            doneTasks: 0,
            overdueTasks: 0,
            totalTickets: 0,
            doneTickets: 0,
          });
        }
        return deptStats.get(clean)!;
      };

      Object.values(ctx.journeyRecords || {}).forEach((rec) => {
        (rec.tasks || []).forEach((t) => {
          const st = ensureDept(String(t.department || 'الإشراف المكتبي'));
          st.totalTasks++;
          const stVal = String(t.status || '');
          if (stVal === 'done' || stVal === 'مكتمل' || stVal === 'مكتملة') st.doneTasks++;
          else if (t.dueDate && t.dueDate < todayIso) st.overdueTasks++;
        });
      });

      (ctx.crmTickets || []).forEach((tk) => {
        if (!matchesDateRange(tk.createdAt, filters.dateFrom, filters.dateTo)) return;
        const st = ensureDept(tk.department || 'خدمة الحجاج');
        st.totalTickets++;
        if (tk.status === 'تم الحل' || tk.status === 'مغلق') st.doneTickets++;
      });

      let gTasks = 0;
      let gDoneTasks = 0;
      let gTickets = 0;
      let gDoneTickets = 0;
      rawRows = Array.from(deptStats.entries())
        .filter(([dept]) => filters.department === 'all' || dept === filters.department)
        .map(([dept, s], idx) => {
          const totalWork = s.totalTasks + s.totalTickets;
          const totalDone = s.doneTasks + s.doneTickets;
          const rate = totalWork > 0 ? Math.round((totalDone / totalWork) * 100) : 100;
          gTasks += s.totalTasks;
          gDoneTasks += s.doneTasks;
          gTickets += s.totalTickets;
          gDoneTickets += s.doneTickets;
          return {
            seq: idx + 1,
            department: dept,
            totalTasks: s.totalTasks,
            completedTasks: s.doneTasks,
            overdueTasks: s.overdueTasks,
            totalTickets: s.totalTickets,
            resolvedTickets: s.doneTickets,
            completionRate: `${rate}%`,
          };
        });
      totalSourceRecords = rawRows.length;
      summaryCards = [
        { label: 'عدد الأقسام النشطة', value: rawRows.length },
        { label: 'إجمالي المهام', value: gTasks },
        { label: 'إجمالي التذاكر', value: gTickets },
        {
          label: 'معدل الإنجاز العام',
          value: `${gTasks + gTickets > 0 ? Math.round(((gDoneTasks + gDoneTickets) / (gTasks + gTickets)) * 100) : 100}%`,
          tone: 'positive',
        },
      ];
      totalsRecord = {
        seq: 'الإجمالي الكلي',
        totalTasks: gTasks,
        completedTasks: gDoneTasks,
        totalTickets: gTickets,
        resolvedTickets: gDoneTickets,
      };
      break;
    }

    case 'ops_employee_performance': {
      const staffList = ctx.adminUsers || [];
      totalSourceRecords = staffList.length;
      rawRows = staffList
        .filter((u) => filters.department === 'all' || String(u.role) === filters.department)
        .map((u, idx) => {
          let assignedTasks = 0;
          let completedTasks = 0;
          Object.values(ctx.journeyRecords || {}).forEach((rec) => {
            (rec.tasks || []).forEach((t) => {
              const tAny = t as any;
              if (tAny.assigneeId === u.id || tAny.assigneeName === u.fullName || tAny.assignedTo === u.fullName) {
                assignedTasks++;
                const stVal = String(t.status || '');
                if (stVal === 'done' || stVal === 'مكتمل' || stVal === 'مكتملة') completedTasks++;
              }
            });
          });
          const staffTickets = (ctx.crmTickets || []).filter((tk) => {
            const tkAny = tk as any;
            return (
              tkAny.assignedStaffId === u.id ||
              tkAny.assignedToId === u.id ||
              tkAny.assignedStaffName === u.fullName ||
              tkAny.assignedToName === u.fullName
            );
          });
          const rated = staffTickets.filter((tk) => typeof tk.serviceRating === 'number');
          const avgRating =
            rated.length > 0
              ? (rated.reduce((s, tk) => s + (tk.serviceRating || 0), 0) / rated.length).toFixed(1)
              : '—';
          return {
            seq: idx + 1,
            staffName: u.fullName || u.username,
            role: u.role,
            status: u.status === 'suspended' ? 'موقوف' : 'نشط',
            assignedTasks,
            completedTasks,
            handledTickets: staffTickets.length,
            avgRating: avgRating === '—' ? '—' : `${avgRating} / 5`,
          };
        });
      summaryCards = [
        { label: 'إجمالي الموظفين والمشرفين', value: rawRows.length },
        {
          label: 'الحسابات النشطة',
          value: staffList.filter((u) => u.status !== 'suspended').length,
          tone: 'positive',
        },
      ];
      totalsRecord = { seq: 'الإجمالي', staffName: `${rawRows.length} موظف` };
      break;
    }

    case 'ops_crm_requests': {
      const tickets = (ctx.crmTickets || []).filter((tk) => {
        if (filters.department !== 'all' && tk.department !== filters.department) return false;
        if (filters.status !== 'all' && tk.status !== filters.status) return false;
        if (!matchesDateRange(tk.createdAt, filters.dateFrom, filters.dateTo)) return false;
        return true;
      });
      totalSourceRecords = (ctx.crmTickets || []).length;
      const resolved = tickets.filter((tk) => tk.status === 'تم الحل' || tk.status === 'مغلق').length;
      rawRows = tickets.map((tk, idx) => ({
        seq: idx + 1,
        ticketNumber: tk.ticketNumber,
        pilgrimName: tk.pilgrimName,
        categoryName: tk.categoryName,
        subject: tk.subject,
        department: tk.department,
        assignee: (tk as any).assignedStaffName || (tk as any).assignedToName || 'غير معين',
        priority: tk.priority,
        status: tk.status,
        createdAt: normalizeDateKey(tk.createdAt) || '—',
      }));
      summaryCards = [
        { label: 'إجمالي الطلبات', value: tickets.length },
        { label: 'تم الحل / مغلق', value: resolved, tone: 'positive' },
        { label: 'مفتوحة / قيد المعالجة', value: tickets.length - resolved, tone: 'warning' },
      ];
      totalsRecord = { seq: 'الإجمالي', ticketNumber: `${tickets.length} طلب` };
      break;
    }

    case 'ops_complaints_status': {
      const complaints = (ctx.crmTickets || []).filter((tk) => {
        const isComplaint =
          tk.categoryId === 'complaint' ||
          String(tk.categoryName || '').includes('شكوى') ||
          String(tk.subject || '').includes('شكوى');
        if (!isComplaint) return false;
        if (filters.department !== 'all' && tk.department !== filters.department) return false;
        if (filters.status !== 'all' && tk.status !== filters.status) return false;
        if (!matchesDateRange(tk.createdAt, filters.dateFrom, filters.dateTo)) return false;
        return true;
      });
      totalSourceRecords = complaints.length;
      const closedCount = complaints.filter((tk) => tk.status === 'تم الحل' || tk.status === 'مغلق').length;
      const openCount = complaints.length - closedCount;
      rawRows = complaints.map((tk, idx) => {
        const isClosed = tk.status === 'تم الحل' || tk.status === 'مغلق';
        return {
          seq: idx + 1,
          ticketNumber: tk.ticketNumber,
          pilgrimName: tk.pilgrimName,
          subject: tk.subject,
          department: tk.department,
          priority: tk.priority,
          status: tk.status,
          stateBucket: isClosed ? 'شكوى مغلقة' : 'شكوى مفتوحة',
          rating: tk.serviceRating ? `${tk.serviceRating} / 5` : '—',
          createdAt: normalizeDateKey(tk.createdAt) || '—',
        };
      });
      summaryCards = [
        { label: 'إجمالي الشكاوى', value: complaints.length },
        { label: 'الشكاوى المفتوحة', value: openCount, tone: openCount > 0 ? 'danger' : 'positive' },
        { label: 'الشكاوى المغلقة', value: closedCount, tone: 'positive' },
      ];
      totalsRecord = { seq: 'الإجمالي', subject: `${openCount} مفتوحة • ${closedCount} مغلقة` };
      break;
    }
  }

  const projected = projectRowsBySelectedColumns(definition, rawRows, filters, totalsRecord);
  return {
    definition,
    columns: projected.columns,
    rows: projected.rows,
    totalsRow: projected.totalsRow,
    summaryCards: filters.includeSummaryCards ? summaryCards : [],
    filterSummary: buildFilterSummaryText(filters),
    totalSourceRecords,
    matchedRecords: projected.rows.length,
    generatedAtIso: now.toISOString(),
  };
}
