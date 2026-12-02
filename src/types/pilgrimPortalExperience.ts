export type JourneyScheduleStageType =
  | 'assembly' // مواعيد التجمع
  | 'departure' // مواعيد التحرك
  | 'arrival' // الوصول
  | 'housing_checkin' // استلام السكن
  | 'mashaer_transfer' // الانتقال إلى المشاعر
  | 'return_trip'; // العودة

export type PortalAudienceTargetType = 'all' | 'transport' | 'package' | 'group';

export interface JourneyScheduleEvent {
  id: string;
  stageType: JourneyScheduleStageType;
  title: string;
  description: string;
  date: string; // YYYY-MM-DD or Hijri/Gregorian formatted
  hijriDate?: string;
  time: string; // e.g. "06:30 ص" or "14:00"
  location: string;
  targetAudienceType: PortalAudienceTargetType;
  targetAudienceValue?: string; // e.g. 'طائرة' | 'باص' | packageTitle | groupNumber
  order: number;
  isActive: boolean;
  seasonYear: string;
  updatedAt: string;
  updatedBy?: string;
}

export type PilgrimGuideCategory =
  | 'instructions' // التعليمات
  | 'guide_files' // الملفات الإرشادية
  | 'videos' // الفيديوهات
  | 'religious_programs' // البرامج الدينية
  | 'cultural_programs' // البرامج الثقافية
  | 'faq' // الأسئلة الشائعة
  | 'pre_travel'; // تعليمات ما قبل السفر

export interface PilgrimGuideItem {
  id: string;
  category: PilgrimGuideCategory;
  title: string;
  summary: string;
  content: string;
  /** Optional HTTPS-only URL for PDF/file or video */
  resourceUrl?: string;
  resourceLabel?: string;
  targetAudienceType: PortalAudienceTargetType;
  targetAudienceValue?: string;
  isPinned?: boolean;
  isActive: boolean;
  seasonYear: string;
  createdAt: string;
  updatedAt: string;
  updatedBy?: string;
}

export type PilgrimNotificationEventType =
  | 'booking_approved' // اعتماد الحجز
  | 'data_completed' // استكمال البيانات
  | 'ticket_added' // إضافة رقم التذكرة
  | 'flight_changed' // تغيير الرحلة
  | 'bus_seat_changed' // تغيير الحافلة أو المقعد
  | 'housing_updated' // تحديث السكن
  | 'assembly_changed' // تغيير موعد التجمع
  | 'new_instructions' // إضافة تعليمات جديدة
  | 'ticket_replied' // الرد على طلبه
  | 'general';

export interface PilgrimUpdateFeedItem {
  id: string;
  eventType: PilgrimNotificationEventType;
  categoryLabel: string;
  title: string;
  details: string;
  timestamp: string;
  source: 'notification' | 'journey_timeline';
  isUnread?: boolean;
}

export interface PilgrimOpaqueQrToken {
  fileNumber: string;
  verificationCode: string;
  /** Opaque URI encoded into QR — strictly free of National ID, phone, IBAN, or sensitive PII */
  qrPayload: string;
}

export const SCHEDULE_STAGE_LABELS: Record<JourneyScheduleStageType, string> = {
  assembly: 'مواعيد التجمع',
  departure: 'مواعيد التحرك',
  arrival: 'الوصول',
  housing_checkin: 'استلام السكن',
  mashaer_transfer: 'الانتقال إلى المشاعر',
  return_trip: 'العودة',
};

export const GUIDE_CATEGORY_LABELS: Record<PilgrimGuideCategory, string> = {
  instructions: 'التعليمات',
  guide_files: 'الملفات الإرشادية',
  videos: 'الفيديوهات',
  religious_programs: 'البرامج الدينية',
  cultural_programs: 'البرامج الثقافية',
  faq: 'الأسئلة الشائعة',
  pre_travel: 'تعليمات ما قبل السفر',
};

export const NOTIFICATION_EVENT_LABELS: Record<PilgrimNotificationEventType, string> = {
  booking_approved: 'اعتماد الحجز',
  data_completed: 'استكمال البيانات',
  ticket_added: 'إصدار التذكرة',
  flight_changed: 'تحديث الطيران',
  bus_seat_changed: 'تحديث الحافلة والمقعد',
  housing_updated: 'تحديث السكن',
  assembly_changed: 'موعد التجمع',
  new_instructions: 'تعليمات جديدة',
  ticket_replied: 'رد على طلبك',
  general: 'إشعار عام',
};
