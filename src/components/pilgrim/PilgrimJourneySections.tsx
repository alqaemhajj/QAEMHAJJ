import React, { useMemo, useState } from 'react';
import {
  AlertCircle,
  BookOpen,
  Building2,
  Bus,
  Calendar,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  ExternalLink,
  FileCheck,
  Headphones,
  Hotel,
  MapPin,
  MessageCircle,
  Phone,
  Plane,
  ShieldCheck,
  Sparkles,
  UserCheck,
  Users,
} from 'lucide-react';
import type { CampaignSettings, HajjPackage, Pilgrim } from '../../types';
import type {
  JourneyCompletenessBreakdown,
  PilgrimJourneyRecord,
} from '../../types/pilgrimJourney';
import type {
  JourneyScheduleEvent,
  PilgrimGuideItem,
} from '../../types/pilgrimPortalExperience';
import { SCHEDULE_STAGE_LABELS } from '../../types/pilgrimPortalExperience';
import {
  isSafeProtectedDocumentUrl,
  resolvePilgrimTransportMode,
} from '../../utils/pilgrimPortalEngine';
import { formatDualDateSummary } from '../../utils/dualCalendar';
import { getPilgrimCustomFieldEntries } from '../../lib/dynamicFormsDb';
import { PilgrimGroupMiniMap } from '../maps/PilgrimGroupMiniMap';
import { resolvePilgrimGroupLocation } from '../maps/mapsUtils';
import { PilgrimPaymentVaccinationCard } from './PilgrimPaymentVaccinationCard';
import { resolvePilgrimFileNumber } from '../../utils/pilgrimJourneyEngine';

interface PilgrimJourneySectionsProps {
  pilgrim: Pilgrim;
  pilgrimPackage?: HajjPackage | null;
  campaignSettings: CampaignSettings;
  completeness: JourneyCompletenessBreakdown;
  journeyRecord?: PilgrimJourneyRecord | null;
  scheduleEvents: JourneyScheduleEvent[];
  instructionItems: PilgrimGuideItem[];
  onPilgrimUpdated: (updated: Pilgrim) => void;
  onOpenReceiptModal: () => void;
  onNavigateToHelp: () => void;
  onNavigateToGuide: () => void;
}

type JourneySubFilter =
  | 'all'
  | 'booking'
  | 'transport'
  | 'housing'
  | 'group_supervisor'
  | 'requirements'
  | 'schedule'
  | 'instructions'
  | 'help';

function buildWhatsAppLink(phone: string, text: string): string {
  const digits = String(phone || '').replace(/\D/g, '');
  let normalized = digits;
  if (normalized.startsWith('05')) normalized = `966${normalized.slice(1)}`;
  else if (normalized.startsWith('5') && normalized.length === 9) normalized = `966${normalized}`;
  return `https://wa.me/${normalized}?text=${encodeURIComponent(text)}`;
}

export const PilgrimJourneySections: React.FC<PilgrimJourneySectionsProps> = ({
  pilgrim,
  pilgrimPackage,
  campaignSettings,
  completeness,
  scheduleEvents,
  instructionItems,
  onPilgrimUpdated,
  onOpenReceiptModal,
  onNavigateToHelp,
  onNavigateToGuide,
}) => {
  const [activeFilter, setActiveFilter] = useState<JourneySubFilter>('all');

  const transportMode = useMemo(() => resolvePilgrimTransportMode(pilgrim), [pilgrim]);
  const isAir = transportMode === 'طائرة';
  const fileNumber = useMemo(() => resolvePilgrimFileNumber(pilgrim), [pilgrim]);
  const assignedGroupLocation = useMemo(
    () => resolvePilgrimGroupLocation(pilgrim, campaignSettings),
    [pilgrim, campaignSettings]
  );
  const customEntries = useMemo(
    () => getPilgrimCustomFieldEntries(pilgrim, { onlyForPortal: true }),
    [pilgrim]
  );

  const showSection = (key: JourneySubFilter) =>
    activeFilter === 'all' || activeFilter === key;

  const isPaidApproved =
    pilgrim.status === 'مكتمل الدفع' || pilgrim.status === 'مكتمل';
  const isAccepted =
    pilgrim.status === 'تم القبول' || pilgrim.status === 'مقبول ومؤكد';

  const supervisorPhone = campaignSettings.phone || '0534717773';
  const supervisorWhatsapp = campaignSettings.whatsapp || supervisorPhone;

  const quickNavItems: Array<{ id: JourneySubFilter; label: string }> = [
    { id: 'all', label: 'عرض الكل' },
    { id: 'booking', label: '1. الحجز' },
    { id: 'transport', label: isAir ? '2. الطيران' : '2. الحافلة' },
    { id: 'housing', label: '3. السكن' },
    { id: 'group_supervisor', label: '4-5. المجموعة والمشرف' },
    { id: 'requirements', label: '6. المتطلبات' },
    { id: 'schedule', label: '7. الجدول الزمني' },
    { id: 'instructions', label: '8. التعليمات' },
    { id: 'help', label: '9. المساعدة' },
  ];

  return (
    <div className="space-y-6 text-right" dir="rtl">
      {/* Compact Horizontal Section Filter */}
      <div className="flex items-center gap-2 overflow-x-auto pb-1 no-scrollbar">
        {quickNavItems.map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setActiveFilter(tab.id)}
            className={`min-h-[40px] px-3.5 py-2 rounded-xl text-xs font-black whitespace-nowrap transition cursor-pointer border ${
              activeFilter === tab.id
                ? 'bg-[#0B1F3A] dark:bg-amber-500 text-white dark:text-slate-950 border-[#0B1F3A] dark:border-amber-500 shadow-sm'
                : 'bg-white dark:bg-[#0B1221] text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:border-amber-400'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* 1. بيانات الحجز */}
      {showSection('booking') && (
        <section className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-3xl p-5 sm:p-6 space-y-5 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 pb-3.5">
            <h3 className="text-base font-black text-slate-900 dark:text-white flex items-center gap-2">
              <FileCheck className="w-5 h-5 text-amber-600 dark:text-amber-400" />
              <span>1. بيانات الحجز والباقة</span>
            </h3>
            <span className="text-xs font-mono font-bold text-slate-500 dark:text-slate-400 tabular-nums" dir="ltr">
              {fileNumber}
            </span>
          </div>

          {pilgrim.status === 'مرفوض' && (
            <div className="bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-500/30 rounded-2xl p-4 flex items-start gap-3">
              <AlertCircle className="w-5 h-5 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
              <div className="space-y-1 text-xs">
                <strong className="text-rose-700 dark:text-rose-300 block">
                  نعتذر، لم يتم اعتماد طلب التسجيل
                </strong>
                <p className="text-slate-700 dark:text-slate-300 leading-relaxed">
                  {pilgrim.rejectionReason ||
                    pilgrim.statusNotes ||
                    'يرجى التواصل مع مركز خدمة الحجاج لمزيد من الإيضاح.'}
                </p>
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 text-sm">
            <div className="sm:col-span-2 lg:col-span-3 bg-amber-50/70 dark:bg-amber-500/10 border border-amber-300/70 dark:border-amber-500/30 rounded-2xl p-4">
              <span className="text-[11px] font-bold text-amber-800 dark:text-amber-300 block">
                الباقة المختارة
              </span>
              <strong className="text-base font-black text-slate-900 dark:text-white mt-0.5 block">
                {pilgrim.selectedPackage || 'التسجيل العام'}
              </strong>
            </div>

            <InfoCell label="حالة الحجز" value={pilgrim.status} highlight />
            <InfoCell
              label="الرقم المرجعي للتسجيل"
              value={pilgrim.registrationReference}
              mono
            />
            <InfoCell label="نوع النسك / الحجة" value={pilgrim.hajjType || 'تمتع'} />
            <InfoCell label="مرجع التقليد" value={pilgrim.currentMarji || 'غير محدد'} />
            <InfoCell
              label="تاريخ الميلاد"
              value={formatDualDateSummary(pilgrim.birthDate, pilgrim.birthDateHijri)}
              mono
            />
            <InfoCell
              label="تاريخ انتهاء الهوية"
              value={formatDualDateSummary(pilgrim.idExpiryDate, pilgrim.idExpiryDateHijri)}
              mono
            />
            <InfoCell
              label="البنك المعتمد"
              value={pilgrim.bankName || 'غير محدد'}
            />
            <InfoCell
              label="اسم صاحب الحساب"
              value={pilgrim.bankAccountName || 'غير محدد'}
            />
            <InfoCell
              label="سنة آخر حجة"
              value={
                pilgrim.lastHajjYear
                  ? pilgrim.lastHajjYear === 'لا أتذكر'
                    ? 'لا أتذكر'
                    : `${pilgrim.lastHajjYear} هـ`
                  : 'غير محددة'
              }
            />
          </div>

          {/* Official Electronic Payment Receipt PDF Banner */}
          {isPaidApproved ? (
            <div className="bg-emerald-50 dark:bg-emerald-500/10 border border-emerald-300 dark:border-emerald-500/35 p-4 rounded-2xl flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <CheckCircle2 className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                <div>
                  <strong className="text-sm font-black text-slate-900 dark:text-white block">
                    سند القبض الإلكتروني المعتمد (PDF)
                  </strong>
                  <span className="text-xs text-slate-600 dark:text-slate-300">
                    تم اعتماد السداد المالي لحجزك بنجاح ويمكنك تحميل السند الرسمي.
                  </span>
                </div>
              </div>
              <button
                type="button"
                onClick={onOpenReceiptModal}
                className="min-h-[44px] px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs flex items-center gap-2 transition cursor-pointer"
              >
                <FileCheck className="w-4 h-4" />
                <span>تحميل / طباعة سند الدفع PDF</span>
              </button>
            </div>
          ) : isAccepted ? (
            <div className="bg-sky-50 dark:bg-sky-500/10 border border-sky-200 dark:border-sky-500/30 p-4 rounded-2xl flex items-center gap-3 text-xs">
              <ShieldCheck className="w-5 h-5 text-sky-600 dark:text-sky-400 shrink-0" />
              <div>
                <strong className="text-slate-900 dark:text-white block text-sm">
                  تم قبول الطلب مبدئياً — بانتظار اعتماد السداد
                </strong>
                <span className="text-slate-600 dark:text-slate-300">
                  يصدر سند القبض الرسمي تلقائياً فور تأكيد الإدارة المالية لاستلام السداد.
                </span>
              </div>
            </div>
          ) : (
            <div className="bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/30 p-4 rounded-2xl flex items-center gap-3 text-xs">
              <Clock className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0" />
              <div>
                <strong className="text-slate-900 dark:text-white block text-sm">
                  الطلب قيد المراجعة الإدارية
                </strong>
                <span className="text-slate-600 dark:text-slate-300">
                  ستصلك رسالة إشعار فورية داخل مركز الإشعارات فور اعتماد الحجز.
                </span>
              </div>
            </div>
          )}

          {/* Self-Declaration Card for Payment & Vaccination (Safe Whitelisted Fields Only) */}
          <PilgrimPaymentVaccinationCard
            pilgrim={pilgrim}
            onUpdated={onPilgrimUpdated}
          />

          {/* Custom Dynamic Form Entries (If Present) */}
          {customEntries.length > 0 && (
            <div className="bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-3">
              <h4 className="text-xs font-black text-amber-700 dark:text-amber-400 flex items-center gap-1.5">
                <Sparkles className="w-4 h-4" />
                <span>بيانات الاستمارة الإضافية</span>
              </h4>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
                {customEntries.map((entry) => (
                  <div
                    key={entry.key}
                    className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-xl p-3 space-y-1"
                  >
                    <span className="text-[11px] text-slate-500 dark:text-slate-400 block font-bold">
                      {entry.label}
                    </span>
                    {entry.type === 'file' &&
                    typeof entry.rawValue === 'string' &&
                    isSafeProtectedDocumentUrl(entry.rawValue) ? (
                      <a
                        href={entry.rawValue}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-xs font-bold text-amber-700 dark:text-amber-400 hover:underline inline-flex items-center gap-1"
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                        <span>عرض المرفق الآمن</span>
                      </a>
                    ) : (
                      <strong className="text-xs font-bold text-slate-900 dark:text-white block">
                        {entry.displayValue}
                      </strong>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>
      )}

      {/* 2. بيانات الطيران أو الحافلة (Strictly Adapted to Package/Transport) */}
      {showSection('transport') && (
        <section className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-3xl p-5 sm:p-6 space-y-4 shadow-sm">
          <div className="flex items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 pb-3.5">
            <h3 className="text-base font-black text-slate-900 dark:text-white flex items-center gap-2">
              {isAir ? (
                <Plane className="w-5 h-5 text-amber-600 dark:text-amber-400" />
              ) : (
                <Bus className="w-5 h-5 text-amber-600 dark:text-amber-400" />
              )}
              <span>{isAir ? '2. بيانات الطيران والرحلة الجوية' : '2. بيانات الحافلة والنقل البري'}</span>
            </h3>
            <span className="text-xs font-black text-amber-700 dark:text-amber-400">
              {isAir ? 'باقة طيران' : 'نقل بالحافلات'}
            </span>
          </div>

          {isAir ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              <InfoCell label="شركة الطيران" value={pilgrim.flightAirline || 'قيد التحديد'} />
              <InfoCell label="رقم رحلة الذهاب" value={pilgrim.flightNumberOutbound || 'قيد التحديد'} mono highlight />
              <InfoCell label="رقم رحلة العودة" value={pilgrim.flightNumberReturn || 'قيد التحديد'} mono />
              <InfoCell label="رقم التذكرة / الحجز (PNR)" value={pilgrim.flightTicketNumber || 'قيد الإصدار'} mono highlight />
              <InfoCell label="رقم المقعد" value={pilgrim.flightSeatNumber || 'يحدد عند إصدار بطاقة الصعود'} mono />
              <InfoCell label="الوزن والأمتعة المسموحة" value={pilgrim.flightBaggage || 'حسب سياسة الناقل الجوي'} />
              <InfoCell
                label="مسار الرحلة"
                value={
                  pilgrim.flightDepartureAirport && pilgrim.flightArrivalAirport
                    ? `${pilgrim.flightDepartureAirport} → ${pilgrim.flightArrivalAirport}`
                    : 'قيد التحديث'
                }
              />
              <InfoCell
                label="تاريخ ووقت الإقلاع"
                value={
                  pilgrim.flightDepartureDate
                    ? `${pilgrim.flightDepartureDate}${pilgrim.flightDepartureTime ? ` — ${pilgrim.flightDepartureTime}` : ''}`
                    : 'قيد التحديد'
                }
                mono
              />
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              <InfoCell label="رقم الحافلة (الباص)" value={pilgrim.busNumber || 'قيد التخصيص'} highlight />
              <InfoCell label="رقم المقعد" value={pilgrim.busSeat ? `مقعد رقم ${pilgrim.busSeat}` : 'قيد التخصيص'} highlight />
              <InfoCell label="نقطة التجمع المعتمدة" value={pilgrim.busAssemblyPoint || 'حسب الجدول الزمني المعتمد'} />
              <InfoCell label="موعد التحرك والانطلاق" value={pilgrim.busDepartureTime || 'حسب الجدول الزمني المعتمد'} />
              <InfoCell label="اسم سائق الحافلة" value={pilgrim.busDriverName || 'يعلن قبل الانطلاق'} />
              <InfoCell label="جوال السائق" value={pilgrim.busDriverPhone || '—'} mono />
            </div>
          )}
        </section>
      )}

      {/* 3. بيانات السكن */}
      {showSection('housing') && (
        <section className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-3xl p-5 sm:p-6 space-y-4 shadow-sm">
          <div className="flex items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 pb-3.5">
            <h3 className="text-base font-black text-slate-900 dark:text-white flex items-center gap-2">
              <Hotel className="w-5 h-5 text-amber-600 dark:text-amber-400" />
              <span>3. بيانات السكن والتسكين</span>
            </h3>
            {(pilgrim.roomCheckInDate || pilgrim.roomCheckOutDate) && (
              <span className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400" dir="ltr">
                {pilgrim.roomCheckInDate || '—'} → {pilgrim.roomCheckOutDate || '—'}
              </span>
            )}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div className="bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-1.5">
              <span className="text-xs font-bold text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                <Building2 className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                <span>سكن مكة المكرمة</span>
              </span>
              <strong className="text-base font-black text-amber-700 dark:text-amber-400 block">
                {pilgrim.roomNumberMakkah || pilgrim.roomNumber
                  ? `غرفة ${pilgrim.roomNumberMakkah || pilgrim.roomNumber}`
                  : 'قيد التخصيص'}
              </strong>
              <p className="text-xs text-slate-600 dark:text-slate-300">
                {pilgrim.hotelMakkahName ||
                  pilgrimPackage?.accommodationMakkah ||
                  'الفندق المعتمد لباقة الحاج'}
                {pilgrim.hotelMakkahFloor ? ` · الدور ${pilgrim.hotelMakkahFloor}` : ''}
              </p>
            </div>

            <div className="bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-1.5">
              <span className="text-xs font-bold text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                <Building2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                <span>سكن المدينة المنورة</span>
              </span>
              <strong className="text-base font-black text-slate-900 dark:text-white block">
                {pilgrim.roomNumberMadinah
                  ? `غرفة ${pilgrim.roomNumberMadinah}`
                  : 'قيد التخصيص'}
              </strong>
              <p className="text-xs text-slate-600 dark:text-slate-300">
                {pilgrim.hotelMadinahName ||
                  pilgrimPackage?.accommodationMadinah ||
                  'سكن القافلة بالمدينة المنورة'}
                {pilgrim.hotelMadinahFloor ? ` · الدور ${pilgrim.hotelMadinahFloor}` : ''}
              </p>
              {pilgrim.madinahPrivateRoomRequested && (
                <span className="text-[11px] font-bold text-amber-700 dark:text-amber-300 block">
                  طلب غرفة خاصة مسجل {pilgrim.madinahPrivateRoomNote ? `(${pilgrim.madinahPrivateRoomNote})` : ''}
                </span>
              )}
            </div>

            <div className="bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-1.5">
              <span className="text-xs font-bold text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                <MapPin className="w-4 h-4 text-sky-600 dark:text-sky-400" />
                <span>مخيم المشاعر (منى)</span>
              </span>
              <strong className="text-base font-black text-slate-900 dark:text-white block">
                {pilgrim.roomNumberMina || 'قيد التخصيص'}
              </strong>
              <p className="text-xs text-slate-600 dark:text-slate-300">
                {pilgrimPackage?.campMina || 'مخيم قافلة القائم المعتمد بمشعر منى'}
              </p>
            </div>
          </div>
        </section>
      )}

      {/* 4 & 5. بيانات المجموعة والمشرف */}
      {showSection('group_supervisor') && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          {/* 4. بيانات المجموعة */}
          <section className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-3xl p-5 sm:p-6 space-y-4 shadow-sm">
            <h3 className="text-base font-black text-slate-900 dark:text-white flex items-center gap-2 border-b border-slate-200 dark:border-slate-800 pb-3">
              <Users className="w-5 h-5 text-amber-600 dark:text-amber-400" />
              <span>4. بيانات المجموعة والمرافقين</span>
            </h3>

            <div className="grid grid-cols-2 gap-3">
              <InfoCell label="رقم المجموعة / الفوج" value={pilgrim.groupNumber || 'قيد التوزيع'} highlight />
              <InfoCell label="مسمى المجموعة" value={pilgrim.groupName || 'قيد التوزيع'} />
            </div>

            {(pilgrim.mahramDetails || []).length > 0 && (
              <div className="space-y-2 pt-2">
                <span className="text-xs font-bold text-slate-500 dark:text-slate-400 block">
                  المحرم والمرافقون المسجلون ({(pilgrim.mahramDetails || []).length})
                </span>
                <div className="space-y-2">
                  {(pilgrim.mahramDetails || []).map((comp, idx) => (
                    <div
                      key={idx}
                      className="flex items-center justify-between gap-2 bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-800 rounded-xl px-3.5 py-2.5 text-xs"
                    >
                      <strong className="text-slate-900 dark:text-white font-bold">
                        {comp.name || '—'}
                      </strong>
                      <span className="text-amber-700 dark:text-amber-300 font-bold">
                        {comp.relation || 'مرافق'}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {assignedGroupLocation && (
              <div className="pt-2">
                <PilgrimGroupMiniMap
                  groupLocation={assignedGroupLocation}
                  pilgrim={pilgrim}
                  pilgrimName={`${pilgrim.firstName} ${pilgrim.lastName}`.trim()}
                  campaignSettings={campaignSettings}
                  pilgrimPackage={pilgrimPackage || null}
                />
              </div>
            )}
          </section>

          {/* 5. بيانات المشرف */}
          <section className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-3xl p-5 sm:p-6 space-y-4 shadow-sm flex flex-col justify-between">
            <div className="space-y-4">
              <h3 className="text-base font-black text-slate-900 dark:text-white flex items-center gap-2 border-b border-slate-200 dark:border-slate-800 pb-3">
                <UserCheck className="w-5 h-5 text-amber-600 dark:text-amber-400" />
                <span>5. بيانات المشرف المسؤول</span>
              </h3>

              <div className="bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-2">
                <span className="text-[11px] font-bold text-slate-500 dark:text-slate-400 block">
                  مشرف المجموعة والمتابعة الميدانية
                </span>
                <strong className="text-lg font-black text-slate-900 dark:text-white block">
                  {pilgrim.assignedSupervisorName || 'فريق الإشراف الميداني — قافلة القائم'}
                </strong>
                <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                  يتولى مشرفك الميداني متابعة التجمع، التسكين، الإرشاد الميداني، والرد على استفساراتك طوال أيام الرحلة.
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2">
              <a
                href={`tel:${supervisorPhone}`}
                className="min-h-[46px] px-4 py-3 rounded-xl bg-[#0B1F3A] hover:bg-[#102A4E] text-white font-bold text-xs flex items-center justify-center gap-2 transition"
              >
                <Phone className="w-4 h-4 text-amber-400" />
                <span>اتصال مباشر بالمشرف</span>
              </a>
              <a
                href={buildWhatsAppLink(
                  supervisorWhatsapp,
                  `السلام عليكم، أنا الحاج ${pilgrim.firstName} ${pilgrim.lastName} (رقم الملف: ${fileNumber})، أرغب بالتواصل مع مشرف المجموعة.`
                )}
                target="_blank"
                rel="noopener noreferrer"
                className="min-h-[46px] px-4 py-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs flex items-center justify-center gap-2 transition"
              >
                <MessageCircle className="w-4 h-4" />
                <span>محادثة واتساب فورية</span>
              </a>
            </div>
          </section>
        </div>
      )}

      {/* 6. المتطلبات المتبقية (Real Dynamic Completeness) */}
      {showSection('requirements') && (
        <section className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-3xl p-5 sm:p-6 space-y-4 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 pb-3.5">
            <h3 className="text-base font-black text-slate-900 dark:text-white flex items-center gap-2">
              <ClipboardCheck className="w-5 h-5 text-amber-600 dark:text-amber-400" />
              <span>6. المتطلبات المتبقية ونسبة الجاهزية</span>
            </h3>
            <span className="text-sm font-black text-amber-700 dark:text-amber-400 font-mono tabular-nums">
              {completeness.percentage}% مكتمل ({completeness.completedSubItems}/{completeness.totalMandatorySubItems})
            </span>
          </div>

          {/* Real Progress Bar */}
          <div className="w-full h-3 rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
            <div
              className={`h-full rounded-full transition-all duration-500 ${
                completeness.percentage === 100
                  ? 'bg-emerald-500'
                  : completeness.percentage >= 65
                  ? 'bg-amber-500'
                  : 'bg-sky-500'
              }`}
              style={{ width: `${Math.min(100, Math.max(0, completeness.percentage))}%` }}
            />
          </div>

          {completeness.missingSummary.length === 0 ? (
            <div className="bg-emerald-50 dark:bg-emerald-500/10 border border-emerald-200 dark:border-emerald-500/30 rounded-2xl p-4 flex items-center gap-3 text-xs font-bold text-emerald-800 dark:text-emerald-300">
              <CheckCircle2 className="w-5 h-5 shrink-0" />
              <span>ما شاء الله! جميع متطلبات ملفك مكتملة بالكامل وأنت جاهز للانطلاق بإذن الله.</span>
            </div>
          ) : (
            <div className="space-y-2.5">
              <p className="text-xs font-bold text-slate-600 dark:text-slate-300">
                المتطلبات الجارية أو المتبقية لإكمال جاهزية رحلتك:
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {completeness.missingSummary.map((item, idx) => (
                  <div
                    key={idx}
                    className="bg-amber-50/70 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/25 rounded-xl px-3.5 py-2.5 flex items-center gap-2.5 text-xs font-bold text-slate-800 dark:text-slate-200"
                  >
                    <Clock className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                    <span>{item}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Category Progress Grid */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 pt-1">
            {completeness.categories
              .filter((c) => c.mandatory)
              .map((cat) => (
                <div
                  key={cat.key}
                  className="bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-800 rounded-xl p-3 flex items-center justify-between gap-2 text-xs"
                >
                  <span className="font-bold text-slate-700 dark:text-slate-300 truncate">
                    {cat.label}
                  </span>
                  <span
                    className={`font-mono font-black tabular-nums shrink-0 ${
                      cat.completed
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : 'text-amber-600 dark:text-amber-400'
                    }`}
                  >
                    {cat.percentage}%
                  </span>
                </div>
              ))}
          </div>
        </section>
      )}

      {/* 7. الجدول الزمني للرحلة */}
      {showSection('schedule') && (
        <section className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-3xl p-5 sm:p-6 space-y-5 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 pb-3.5">
            <div>
              <h3 className="text-base font-black text-slate-900 dark:text-white flex items-center gap-2">
                <Calendar className="w-5 h-5 text-amber-600 dark:text-amber-400" />
                <span>7. الجدول الزمني للرحلة</span>
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                مواعيد التجمع، التحرك، الوصول، استلام السكن، الانتقال إلى المشاعر، والعودة
              </p>
            </div>
            <span className="text-xs font-mono font-bold text-slate-500 dark:text-slate-400 tabular-nums">
              {scheduleEvents.length} محطات
            </span>
          </div>

          <div className="space-y-3">
            {scheduleEvents.map((ev, index) => (
              <div
                key={ev.id}
                className="bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-800 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-start gap-4"
              >
                <div className="flex items-center gap-3 sm:w-44 shrink-0">
                  <div className="w-9 h-9 rounded-xl bg-[#0B1F3A] dark:bg-amber-500 text-amber-300 dark:text-slate-950 font-mono font-black text-sm flex items-center justify-center shrink-0 tabular-nums">
                    {index + 1}
                  </div>
                  <div className="min-w-0">
                    <span className="text-[11px] font-black text-amber-700 dark:text-amber-400 block">
                      {SCHEDULE_STAGE_LABELS[ev.stageType]}
                    </span>
                    <span className="text-xs font-bold text-slate-700 dark:text-slate-200 block">
                      {ev.hijriDate || ev.date}
                    </span>
                    <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400 block tabular-nums">
                      {ev.time}
                    </span>
                  </div>
                </div>

                <div className="flex-1 space-y-1.5 border-t sm:border-t-0 sm:border-r border-slate-200 dark:border-slate-800 pt-3 sm:pt-0 sm:pr-4">
                  <h4 className="text-sm font-black text-slate-900 dark:text-white">
                    {ev.title}
                  </h4>
                  <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                    {ev.description}
                  </p>
                  {ev.location && (
                    <p className="text-[11px] font-bold text-slate-500 dark:text-slate-400 flex items-center gap-1.5 pt-1">
                      <MapPin className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                      <span>{ev.location}</span>
                    </p>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 8. التعليمات */}
      {showSection('instructions') && (
        <section className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-3xl p-5 sm:p-6 space-y-4 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 pb-3.5">
            <h3 className="text-base font-black text-slate-900 dark:text-white flex items-center gap-2">
              <BookOpen className="w-5 h-5 text-amber-600 dark:text-amber-400" />
              <span>8. تعليمات الرحلة وما قبل السفر</span>
            </h3>
            <button
              type="button"
              onClick={onNavigateToGuide}
              className="text-xs font-black text-amber-700 dark:text-amber-400 hover:underline cursor-pointer"
            >
              فتح دليل الحاج الكامل ←
            </button>
          </div>

          {instructionItems.length === 0 ? (
            <p className="text-xs text-slate-500 dark:text-slate-400">
              لا توجد تعليمات إضافية حالياً؛ يمكنك استعراض دليل الحاج الشامل من التبويب المخصص.
            </p>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {instructionItems.slice(0, 4).map((item) => (
                <div
                  key={item.id}
                  className="bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-2"
                >
                  <h4 className="text-sm font-black text-slate-900 dark:text-white">
                    {item.title}
                  </h4>
                  <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed whitespace-pre-line">
                    {item.content || item.summary}
                  </p>
                  {item.resourceUrl && isSafeProtectedDocumentUrl(item.resourceUrl) && (
                    <a
                      href={item.resourceUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 text-xs font-black text-amber-700 dark:text-amber-400 hover:underline pt-1"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                      <span>{item.resourceLabel || 'فتح الملف الإرشادي الآمن'}</span>
                    </a>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* 9. طلبات المساعدة */}
      {showSection('help') && (
        <section className="bg-gradient-to-l from-[#0B1F3A] to-[#112A4E] text-white rounded-3xl p-5 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-md border border-amber-400/30">
          <div className="space-y-1.5">
            <h3 className="text-base font-black flex items-center gap-2 text-amber-300">
              <Headphones className="w-5 h-5" />
              <span>9. طلبات المساعدة ومركز خدمة الحجاج</span>
            </h3>
            <p className="text-xs text-slate-200 leading-relaxed max-w-xl">
              هل تحتاج إلى استفسار حول التذكرة، السكن، النقل، أو تعديل بياناتك؟ ارفع طلباً مباشراً برقم مرجعي وتابع الرد خطوة بخطوة.
            </p>
          </div>
          <button
            type="button"
            onClick={onNavigateToHelp}
            className="min-h-[46px] px-5 py-3 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-black text-xs flex items-center justify-center gap-2 shrink-0 transition cursor-pointer"
          >
            <Headphones className="w-4 h-4" />
            <span>فتح طلبات المساعدة والتواصل</span>
          </button>
        </section>
      )}
    </div>
  );
};

const InfoCell: React.FC<{
  label: string;
  value: string;
  mono?: boolean;
  highlight?: boolean;
}> = ({ label, value, mono = false, highlight = false }) => (
  <div className="bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-800 rounded-2xl p-3.5 space-y-1">
    <span className="text-[11px] font-bold text-slate-500 dark:text-slate-400 block">
      {label}
    </span>
    <strong
      className={`text-xs sm:text-sm font-black block break-words ${
        highlight
          ? 'text-amber-700 dark:text-amber-400'
          : 'text-slate-900 dark:text-white'
      } ${mono ? 'font-mono tabular-nums' : ''}`}
      dir={mono ? 'ltr' : 'rtl'}
    >
      {value}
    </strong>
  </div>
);
