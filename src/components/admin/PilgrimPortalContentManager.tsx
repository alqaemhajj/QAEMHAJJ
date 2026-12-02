import React, { useEffect, useMemo, useState } from 'react';
import {
  Bell,
  BookOpen,
  Calendar,
  CheckCircle2,
  Edit3,
  ExternalLink,
  Plus,
  Save,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type { HajjPackage, Pilgrim } from '../../types';
import type {
  JourneyScheduleEvent,
  JourneyScheduleStageType,
  PilgrimGuideCategory,
  PilgrimGuideItem,
  PortalAudienceTargetType,
} from '../../types/pilgrimPortalExperience';
import {
  GUIDE_CATEGORY_LABELS,
  SCHEDULE_STAGE_LABELS,
} from '../../types/pilgrimPortalExperience';
import {
  createDefaultJourneySchedule,
  createDefaultPilgrimGuideItems,
  isSafeProtectedDocumentUrl,
} from '../../utils/pilgrimPortalEngine';
import {
  deleteJourneyScheduleEvent,
  deletePilgrimGuideItem,
  dispatchAudiencePortalNotification,
  saveJourneyScheduleEvent,
  savePilgrimGuideItem,
  subscribeToJourneySchedule,
  subscribeToPilgrimGuideItems,
} from '../../lib/pilgrimExperienceDb';

interface PilgrimPortalContentManagerProps {
  pilgrims: Pilgrim[];
  packages: HajjPackage[];
  actorName: string;
  seasonYear?: string;
}

const STAGE_OPTIONS: JourneyScheduleStageType[] = [
  'assembly',
  'departure',
  'arrival',
  'housing_checkin',
  'mashaer_transfer',
  'return_trip',
];

const GUIDE_CATEGORY_OPTIONS: PilgrimGuideCategory[] = [
  'instructions',
  'guide_files',
  'videos',
  'religious_programs',
  'cultural_programs',
  'faq',
  'pre_travel',
];

const AUDIENCE_LABELS: Record<PortalAudienceTargetType, string> = {
  all: 'جميع الحجاج',
  transport: 'حسب وسيلة النقل (طائرة / باص)',
  package: 'حسب الباقة المختارة',
  group: 'حسب المجموعة / الحافلة',
};

export const PilgrimPortalContentManager: React.FC<
  PilgrimPortalContentManagerProps
> = ({ pilgrims, packages, actorName, seasonYear = '1448' }) => {
  const [subTab, setSubTab] = useState<'schedule' | 'guide'>('schedule');
  const [scheduleEvents, setScheduleEvents] = useState<JourneyScheduleEvent[]>([]);
  const [guideItems, setGuideItems] = useState<PilgrimGuideItem[]>([]);
  const [banner, setBanner] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  // Schedule editor modal state
  const [editingSchedule, setEditingSchedule] = useState<JourneyScheduleEvent | null>(
    null
  );
  const [notifyScheduleAudience, setNotifyScheduleAudience] = useState(false);

  // Guide editor modal state
  const [editingGuide, setEditingGuide] = useState<PilgrimGuideItem | null>(null);
  const [notifyGuideAudience, setNotifyGuideAudience] = useState(false);

  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const unsubSchedule = subscribeToJourneySchedule(setScheduleEvents);
    const unsubGuide = subscribeToPilgrimGuideItems(setGuideItems);
    return () => {
      unsubSchedule();
      unsubGuide();
    };
  }, []);

  const groupOptions = useMemo(() => {
    const set = new Set<string>();
    for (const p of pilgrims) {
      if (p.groupNumber) set.add(p.groupNumber.trim());
      if (p.groupName) set.add(p.groupName.trim());
      if (p.busNumber) set.add(p.busNumber.trim());
    }
    return Array.from(set).filter(Boolean).sort();
  }, [pilgrims]);

  const showMessage = (type: 'success' | 'error', text: string) => {
    setBanner({ type, text });
    setTimeout(() => setBanner(null), 5000);
  };

  // Seed default schedule or guide items
  const handleSeedDefaults = async () => {
    setSaving(true);
    try {
      if (subTab === 'schedule') {
        const defaults = createDefaultJourneySchedule(seasonYear);
        for (const ev of defaults) {
          await saveJourneyScheduleEvent(ev, actorName);
        }
        showMessage('success', 'تم تحميل جدول الرحلة الافتراضي (6 محطات) بنجاح ويمكنك تعديله بحرية.');
      } else {
        const defaults = createDefaultPilgrimGuideItems(seasonYear);
        for (const item of defaults) {
          await savePilgrimGuideItem(item, actorName);
        }
        showMessage('success', 'تم تحميل محتوى دليل الحاج الأساسي بنجاح.');
      }
    } catch {
      showMessage('error', 'تعذر تحميل القوالب الافتراضية.');
    } finally {
      setSaving(false);
    }
  };

  const handleSaveSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingSchedule) return;
    if (!editingSchedule.title.trim() || !editingSchedule.date.trim()) {
      showMessage('error', 'يرجى إدخال عنوان المحطة والتاريخ.');
      return;
    }
    setSaving(true);
    try {
      const saved = await saveJourneyScheduleEvent(editingSchedule, actorName);
      let notifiedCount = 0;
      if (notifyScheduleAudience) {
        notifiedCount = await dispatchAudiencePortalNotification({
          pilgrims,
          targetAudienceType: saved.targetAudienceType,
          targetAudienceValue: saved.targetAudienceValue,
          eventType:
            saved.stageType === 'assembly' ? 'assembly_changed' : 'general',
          title: `تحديث جدول الرحلة: ${saved.title}`,
          body: `${SCHEDULE_STAGE_LABELS[saved.stageType]} — ${saved.hijriDate || saved.date} الساعة ${saved.time} في ${saved.location}.`,
          priority: saved.stageType === 'assembly' ? 'urgent' : 'high',
        });
      }
      setEditingSchedule(null);
      setNotifyScheduleAudience(false);
      showMessage(
        'success',
        notifiedCount > 0
          ? `تم حفظ محطة الجدول الزمني وإرسال إشعار فوري إلى ${notifiedCount} حاج.`
          : 'تم حفظ محطة الجدول الزمني بنجاح.'
      );
    } catch {
      showMessage('error', 'حدث خطأ أثناء حفظ الجدول الزمني.');
    } finally {
      setSaving(false);
    }
  };

  const handleSaveGuide = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingGuide) return;
    if (!editingGuide.title.trim() || !editingGuide.content.trim()) {
      showMessage('error', 'يرجى إدخال عنوان المحتوى ونص التعليمات.');
      return;
    }
    if (
      editingGuide.resourceUrl &&
      editingGuide.resourceUrl.trim() &&
      !isSafeProtectedDocumentUrl(editingGuide.resourceUrl)
    ) {
      showMessage('error', 'يجب أن يبدأ رابط الملف أو الفيديو ببروتوكول آمن (https://).');
      return;
    }

    setSaving(true);
    try {
      const saved = await savePilgrimGuideItem(editingGuide, actorName);
      let notifiedCount = 0;
      if (notifyGuideAudience) {
        notifiedCount = await dispatchAudiencePortalNotification({
          pilgrims,
          targetAudienceType: saved.targetAudienceType,
          targetAudienceValue: saved.targetAudienceValue,
          eventType: 'new_instructions',
          title: `تعليمات جديدة في دليل الحاج: ${saved.title}`,
          body: saved.summary || saved.content.slice(0, 180),
          priority: saved.isPinned ? 'high' : 'normal',
        });
      }
      setEditingGuide(null);
      setNotifyGuideAudience(false);
      showMessage(
        'success',
        notifiedCount > 0
          ? `تم نشر المحتوى في دليل الحاج وإشعار ${notifiedCount} حاج مستهدف.`
          : 'تم حفظ المحتوى في دليل الحاج بنجاح.'
      );
    } catch {
      showMessage('error', 'حدث خطأ أثناء حفظ محتوى دليل الحاج.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-6 text-right" dir="rtl">
      {/* Header */}
      <div className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-3xl p-5 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-sm">
        <div>
          <h2 className="text-lg sm:text-xl font-black text-slate-900 dark:text-white flex items-center gap-2">
            <Sparkles className="w-5 h-5 text-amber-600 dark:text-amber-400" />
            <span>إدارة بوابة «رحلتي مع قافلة القائم» (الجدول الزمني ودليل الحاج)</span>
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
            تحكم كامل بمواعيد التجمع والتحرك والمشاعر ومواد دليل الحاج المستهدفة حسب الفئة أو الباقة أو المجموعة مع إرسال الإشعارات الفورية.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setSubTab('schedule')}
            className={`min-h-[42px] px-4 py-2 rounded-xl text-xs font-black flex items-center gap-2 transition cursor-pointer ${
              subTab === 'schedule'
                ? 'bg-[#0B1F3A] dark:bg-amber-500 text-white dark:text-slate-950'
                : 'bg-slate-100 dark:bg-slate-900 text-slate-700 dark:text-slate-300'
            }`}
          >
            <Calendar className="w-4 h-4" />
            <span>جدول الرحلة ({scheduleEvents.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setSubTab('guide')}
            className={`min-h-[42px] px-4 py-2 rounded-xl text-xs font-black flex items-center gap-2 transition cursor-pointer ${
              subTab === 'guide'
                ? 'bg-[#0B1F3A] dark:bg-amber-500 text-white dark:text-slate-950'
                : 'bg-slate-100 dark:bg-slate-900 text-slate-700 dark:text-slate-300'
            }`}
          >
            <BookOpen className="w-4 h-4" />
            <span>دليل الحاج المستهدف ({guideItems.length})</span>
          </button>
        </div>
      </div>

      {banner && (
        <div
          className={`rounded-2xl px-4 py-3 text-xs font-bold flex items-center gap-2 border ${
            banner.type === 'success'
              ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-800 dark:text-emerald-300 border-emerald-200 dark:border-emerald-500/30'
              : 'bg-rose-50 dark:bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-500/30'
          }`}
        >
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{banner.text}</span>
        </div>
      )}

      {/* TAB 1: Journey Schedule Management */}
      {subTab === 'schedule' ? (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => {
                setNotifyScheduleAudience(false);
                setEditingSchedule({
                  id: `sch_${Date.now()}`,
                  stageType: 'assembly',
                  title: '',
                  description: '',
                  date: '',
                  hijriDate: '',
                  time: '',
                  location: '',
                  targetAudienceType: 'all',
                  targetAudienceValue: '',
                  order: scheduleEvents.length + 1,
                  isActive: true,
                  seasonYear,
                  updatedAt: new Date().toISOString(),
                });
              }}
              className="min-h-[42px] px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-black text-xs flex items-center gap-2 cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>إضافة محطة جديدة للجدول الزمني</span>
            </button>

            {scheduleEvents.length === 0 && (
              <button
                type="button"
                onClick={handleSeedDefaults}
                disabled={saving}
                className="min-h-[42px] px-4 py-2 rounded-xl bg-slate-900 dark:bg-slate-800 text-white font-bold text-xs flex items-center gap-2 cursor-pointer disabled:opacity-50"
              >
                <Sparkles className="w-4 h-4 text-amber-400" />
                <span>تحميل الجدول الافتراضي لموسم {seasonYear}هـ</span>
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {scheduleEvents.map((ev) => (
              <div
                key={ev.id}
                className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-2.5 shadow-sm"
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <span className="text-[11px] font-black text-amber-700 dark:text-amber-400 block">
                      #{ev.order} · {SCHEDULE_STAGE_LABELS[ev.stageType]}
                    </span>
                    <h4 className="text-sm font-black text-slate-900 dark:text-white mt-0.5">
                      {ev.title}
                    </h4>
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        setNotifyScheduleAudience(false);
                        setEditingSchedule(ev);
                      }}
                      className="p-2 rounded-lg text-slate-500 hover:text-amber-600 hover:bg-amber-50 dark:hover:bg-slate-800 cursor-pointer"
                      title="تعديل"
                    >
                      <Edit3 className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        await deleteJourneyScheduleEvent(ev.id);
                        showMessage('success', 'تم حذف المحطة من جدول الرحلة.');
                      }}
                      className="p-2 rounded-lg text-slate-500 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-slate-800 cursor-pointer"
                      title="حذف"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
                <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                  {ev.description}
                </p>
                <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-500 dark:text-slate-400 pt-1 border-t border-slate-100 dark:border-slate-800">
                  <span className="font-mono tabular-nums">
                    {ev.hijriDate || ev.date} — {ev.time}
                  </span>
                  <span>•</span>
                  <span>
                    الجمهور: {AUDIENCE_LABELS[ev.targetAudienceType]}
                    {ev.targetAudienceValue ? ` (${ev.targetAudienceValue})` : ''}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : (
        /* TAB 2: Targeted Pilgrim Guide Management */
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => {
                setNotifyGuideAudience(false);
                setEditingGuide({
                  id: `guide_${Date.now()}`,
                  category: 'instructions',
                  title: '',
                  summary: '',
                  content: '',
                  resourceUrl: '',
                  resourceLabel: '',
                  targetAudienceType: 'all',
                  targetAudienceValue: '',
                  isPinned: false,
                  isActive: true,
                  seasonYear,
                  createdAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                });
              }}
              className="min-h-[42px] px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-black text-xs flex items-center gap-2 cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>نشر مادة جديدة في دليل الحاج</span>
            </button>

            {guideItems.length === 0 && (
              <button
                type="button"
                onClick={handleSeedDefaults}
                disabled={saving}
                className="min-h-[42px] px-4 py-2 rounded-xl bg-slate-900 dark:bg-slate-800 text-white font-bold text-xs flex items-center gap-2 cursor-pointer disabled:opacity-50"
              >
                <Sparkles className="w-4 h-4 text-amber-400" />
                <span>تحميل محتوى الدليل الافتراضي</span>
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {guideItems.map((item) => (
              <div
                key={item.id}
                className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-2.5 shadow-sm"
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <span className="text-[11px] font-black text-amber-700 dark:text-amber-400 block">
                      {GUIDE_CATEGORY_LABELS[item.category]}
                    </span>
                    <h4 className="text-sm font-black text-slate-900 dark:text-white mt-0.5">
                      {item.title}
                    </h4>
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        setNotifyGuideAudience(false);
                        setEditingGuide(item);
                      }}
                      className="p-2 rounded-lg text-slate-500 hover:text-amber-600 hover:bg-amber-50 dark:hover:bg-slate-800 cursor-pointer"
                    >
                      <Edit3 className="w-4 h-4" />
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        await deletePilgrimGuideItem(item.id);
                        showMessage('success', 'تم حذف المادة من دليل الحاج.');
                      }}
                      className="p-2 rounded-lg text-slate-500 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-slate-800 cursor-pointer"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
                <p className="text-xs text-slate-600 dark:text-slate-300 line-clamp-2">
                  {item.summary || item.content}
                </p>
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400 pt-1 border-t border-slate-100 dark:border-slate-800">
                  <span>
                    الجمهور: {AUDIENCE_LABELS[item.targetAudienceType]}
                    {item.targetAudienceValue ? ` (${item.targetAudienceValue})` : ''}
                  </span>
                  {item.resourceUrl && (
                    <a
                      href={item.resourceUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-amber-700 dark:text-amber-400 font-bold inline-flex items-center gap-1"
                    >
                      <ExternalLink className="w-3 h-3" />
                      <span>رابط مرفق</span>
                    </a>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Schedule Editor Modal */}
      {editingSchedule && (
        <div className="fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
          <form
            onSubmit={handleSaveSchedule}
            className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-700 rounded-3xl w-full max-w-xl p-6 space-y-4 shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
              <h3 className="text-base font-black text-slate-900 dark:text-white">
                تحرير محطة جدول الرحلة
              </h3>
              <button
                type="button"
                onClick={() => setEditingSchedule(null)}
                className="p-1.5 rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-white cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <div>
                <label className="font-bold text-slate-600 dark:text-slate-300 block mb-1">
                  نوع المحطة
                </label>
                <select
                  value={editingSchedule.stageType}
                  onChange={(e) =>
                    setEditingSchedule({
                      ...editingSchedule,
                      stageType: e.target.value as JourneyScheduleStageType,
                    })
                  }
                  className="w-full bg-slate-50 dark:bg-[#070C18] border border-slate-300 dark:border-slate-700 rounded-xl px-3 py-2.5 text-slate-900 dark:text-white"
                >
                  {STAGE_OPTIONS.map((st) => (
                    <option key={st} value={st}>
                      {SCHEDULE_STAGE_LABELS[st]}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="font-bold text-slate-600 dark:text-slate-300 block mb-1">
                  الترتيب
                </label>
                <input
                  type="number"
                  min={1}
                  value={editingSchedule.order}
                  onChange={(e) =>
                    setEditingSchedule({
                      ...editingSchedule,
                      order: Number(e.target.value) || 1,
                    })
                  }
                  className="w-full bg-slate-50 dark:bg-[#070C18] border border-slate-300 dark:border-slate-700 rounded-xl px-3 py-2.5 text-slate-900 dark:text-white font-mono"
                />
              </div>

              <div className="sm:col-span-2">
                <label className="font-bold text-slate-600 dark:text-slate-300 block mb-1">
                  عنوان المحطة *
                </label>
                <input
                  type="text"
                  required
                  value={editingSchedule.title}
                  onChange={(e) =>
                    setEditingSchedule({ ...editingSchedule, title: e.target.value })
                  }
                  placeholder="مثال: التجمع وتسليم البطاقات التعريفية"
                  className="w-full bg-slate-50 dark:bg-[#070C18] border border-slate-300 dark:border-slate-700 rounded-xl px-3 py-2.5 text-slate-900 dark:text-white"
                />
              </div>

              <div>
                <label className="font-bold text-slate-600 dark:text-slate-300 block mb-1">
                  التاريخ *
                </label>
                <input
                  type="text"
                  required
                  value={editingSchedule.date}
                  onChange={(e) =>
                    setEditingSchedule({ ...editingSchedule, date: e.target.value })
                  }
                  placeholder="1448-12-04"
                  className="w-full bg-slate-50 dark:bg-[#070C18] border border-slate-300 dark:border-slate-700 rounded-xl px-3 py-2.5 text-slate-900 dark:text-white font-mono"
                />
              </div>

              <div>
                <label className="font-bold text-slate-600 dark:text-slate-300 block mb-1">
                  التاريخ الهجري للعرض
                </label>
                <input
                  type="text"
                  value={editingSchedule.hijriDate || ''}
                  onChange={(e) =>
                    setEditingSchedule({
                      ...editingSchedule,
                      hijriDate: e.target.value,
                    })
                  }
                  placeholder="4 ذو الحجة 1448هـ"
                  className="w-full bg-slate-50 dark:bg-[#070C18] border border-slate-300 dark:border-slate-700 rounded-xl px-3 py-2.5 text-slate-900 dark:text-white"
                />
              </div>

              <div>
                <label className="font-bold text-slate-600 dark:text-slate-300 block mb-1">
                  الوقت
                </label>
                <input
                  type="text"
                  value={editingSchedule.time}
                  onChange={(e) =>
                    setEditingSchedule({ ...editingSchedule, time: e.target.value })
                  }
                  placeholder="04:00 عصراً"
                  className="w-full bg-slate-50 dark:bg-[#070C18] border border-slate-300 dark:border-slate-700 rounded-xl px-3 py-2.5 text-slate-900 dark:text-white"
                />
              </div>

              <div>
                <label className="font-bold text-slate-600 dark:text-slate-300 block mb-1">
                  الموقع
                </label>
                <input
                  type="text"
                  value={editingSchedule.location}
                  onChange={(e) =>
                    setEditingSchedule({
                      ...editingSchedule,
                      location: e.target.value,
                    })
                  }
                  placeholder="مقر القافلة / المطار / الفندق"
                  className="w-full bg-slate-50 dark:bg-[#070C18] border border-slate-300 dark:border-slate-700 rounded-xl px-3 py-2.5 text-slate-900 dark:text-white"
                />
              </div>

              <AudienceSelector
                audienceType={editingSchedule.targetAudienceType}
                audienceValue={editingSchedule.targetAudienceValue || ''}
                packages={packages}
                groupOptions={groupOptions}
                onChange={(t, v) =>
                  setEditingSchedule({
                    ...editingSchedule,
                    targetAudienceType: t,
                    targetAudienceValue: v,
                  })
                }
              />

              <div className="sm:col-span-2">
                <label className="font-bold text-slate-600 dark:text-slate-300 block mb-1">
                  التفاصيل والإرشادات
                </label>
                <textarea
                  rows={3}
                  value={editingSchedule.description}
                  onChange={(e) =>
                    setEditingSchedule({
                      ...editingSchedule,
                      description: e.target.value,
                    })
                  }
                  className="w-full bg-slate-50 dark:bg-[#070C18] border border-slate-300 dark:border-slate-700 rounded-xl px-3 py-2.5 text-slate-900 dark:text-white"
                />
              </div>

              <label className="sm:col-span-2 flex items-center gap-2.5 bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/30 rounded-xl p-3 cursor-pointer">
                <input
                  type="checkbox"
                  checked={notifyScheduleAudience}
                  onChange={(e) => setNotifyScheduleAudience(e.target.checked)}
                  className="w-4 h-4 accent-amber-500"
                />
                <Bell className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                <span className="font-bold text-slate-800 dark:text-slate-200">
                  إرسال إشعار فوري للجمهور المستهدف بهذا التحديث في مركز الإشعارات
                </span>
              </label>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setEditingSchedule(null)}
                className="px-4 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-xs font-bold cursor-pointer"
              >
                إلغاء
              </button>
              <button
                type="submit"
                disabled={saving}
                className="px-5 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-black flex items-center gap-2 cursor-pointer disabled:opacity-50"
              >
                <Save className="w-4 h-4" />
                <span>{saving ? 'جاري الحفظ...' : 'حفظ المحطة'}</span>
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Guide Editor Modal */}
      {editingGuide && (
        <div className="fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
          <form
            onSubmit={handleSaveGuide}
            className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-700 rounded-3xl w-full max-w-xl p-6 space-y-4 shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
              <h3 className="text-base font-black text-slate-900 dark:text-white">
                تحرير مادة في دليل الحاج
              </h3>
              <button
                type="button"
                onClick={() => setEditingGuide(null)}
                className="p-1.5 rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-white cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <div>
                <label className="font-bold text-slate-600 dark:text-slate-300 block mb-1">
                  تصنيف الدليل
                </label>
                <select
                  value={editingGuide.category}
                  onChange={(e) =>
                    setEditingGuide({
                      ...editingGuide,
                      category: e.target.value as PilgrimGuideCategory,
                    })
                  }
                  className="w-full bg-slate-50 dark:bg-[#070C18] border border-slate-300 dark:border-slate-700 rounded-xl px-3 py-2.5 text-slate-900 dark:text-white"
                >
                  {GUIDE_CATEGORY_OPTIONS.map((cat) => (
                    <option key={cat} value={cat}>
                      {GUIDE_CATEGORY_LABELS[cat]}
                    </option>
                  ))}
                </select>
              </div>

              <label className="flex items-center gap-2 pt-5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={Boolean(editingGuide.isPinned)}
                  onChange={(e) =>
                    setEditingGuide({ ...editingGuide, isPinned: e.target.checked })
                  }
                  className="w-4 h-4 accent-amber-500"
                />
                <span className="font-bold text-slate-700 dark:text-slate-200">
                  تثبيت كتعليمات هامة أعلى الدليل
                </span>
              </label>

              <div className="sm:col-span-2">
                <label className="font-bold text-slate-600 dark:text-slate-300 block mb-1">
                  العنوان *
                </label>
                <input
                  type="text"
                  required
                  value={editingGuide.title}
                  onChange={(e) =>
                    setEditingGuide({ ...editingGuide, title: e.target.value })
                  }
                  className="w-full bg-slate-50 dark:bg-[#070C18] border border-slate-300 dark:border-slate-700 rounded-xl px-3 py-2.5 text-slate-900 dark:text-white"
                />
              </div>

              <div className="sm:col-span-2">
                <label className="font-bold text-slate-600 dark:text-slate-300 block mb-1">
                  ملخص قصير
                </label>
                <input
                  type="text"
                  value={editingGuide.summary}
                  onChange={(e) =>
                    setEditingGuide({ ...editingGuide, summary: e.target.value })
                  }
                  className="w-full bg-slate-50 dark:bg-[#070C18] border border-slate-300 dark:border-slate-700 rounded-xl px-3 py-2.5 text-slate-900 dark:text-white"
                />
              </div>

              <AudienceSelector
                audienceType={editingGuide.targetAudienceType}
                audienceValue={editingGuide.targetAudienceValue || ''}
                packages={packages}
                groupOptions={groupOptions}
                onChange={(t, v) =>
                  setEditingGuide({
                    ...editingGuide,
                    targetAudienceType: t,
                    targetAudienceValue: v,
                  })
                }
              />

              <div>
                <label className="font-bold text-slate-600 dark:text-slate-300 block mb-1">
                  رابط ملف PDF أو فيديو (HTTPS فقط)
                </label>
                <input
                  type="url"
                  value={editingGuide.resourceUrl || ''}
                  onChange={(e) =>
                    setEditingGuide({
                      ...editingGuide,
                      resourceUrl: e.target.value,
                    })
                  }
                  placeholder="https://..."
                  dir="ltr"
                  className="w-full bg-slate-50 dark:bg-[#070C18] border border-slate-300 dark:border-slate-700 rounded-xl px-3 py-2.5 text-slate-900 dark:text-white font-mono"
                />
              </div>

              <div>
                <label className="font-bold text-slate-600 dark:text-slate-300 block mb-1">
                  نص زر الرابط (اختياري)
                </label>
                <input
                  type="text"
                  value={editingGuide.resourceLabel || ''}
                  onChange={(e) =>
                    setEditingGuide({
                      ...editingGuide,
                      resourceLabel: e.target.value,
                    })
                  }
                  placeholder="تحميل الدليل الإرشادي PDF"
                  className="w-full bg-slate-50 dark:bg-[#070C18] border border-slate-300 dark:border-slate-700 rounded-xl px-3 py-2.5 text-slate-900 dark:text-white"
                />
              </div>

              <div className="sm:col-span-2">
                <label className="font-bold text-slate-600 dark:text-slate-300 block mb-1">
                  المحتوى الكامل *
                </label>
                <textarea
                  rows={4}
                  required
                  value={editingGuide.content}
                  onChange={(e) =>
                    setEditingGuide({ ...editingGuide, content: e.target.value })
                  }
                  className="w-full bg-slate-50 dark:bg-[#070C18] border border-slate-300 dark:border-slate-700 rounded-xl px-3 py-2.5 text-slate-900 dark:text-white"
                />
              </div>

              <label className="sm:col-span-2 flex items-center gap-2.5 bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/30 rounded-xl p-3 cursor-pointer">
                <input
                  type="checkbox"
                  checked={notifyGuideAudience}
                  onChange={(e) => setNotifyGuideAudience(e.target.checked)}
                  className="w-4 h-4 accent-amber-500"
                />
                <Bell className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                <span className="font-bold text-slate-800 dark:text-slate-200">
                  إرسال إشعار فوري بتعليمات جديدة للجمهور المستهدف
                </span>
              </label>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setEditingGuide(null)}
                className="px-4 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-xs font-bold cursor-pointer"
              >
                إلغاء
              </button>
              <button
                type="submit"
                disabled={saving}
                className="px-5 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-black flex items-center gap-2 cursor-pointer disabled:opacity-50"
              >
                <Save className="w-4 h-4" />
                <span>{saving ? 'جاري النشر...' : 'حفظ ونشر المادة'}</span>
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};

const AudienceSelector: React.FC<{
  audienceType: PortalAudienceTargetType;
  audienceValue: string;
  packages: HajjPackage[];
  groupOptions: string[];
  onChange: (type: PortalAudienceTargetType, value: string) => void;
}> = ({ audienceType, audienceValue, packages, groupOptions, onChange }) => (
  <>
    <div>
      <label className="font-bold text-slate-600 dark:text-slate-300 block mb-1">
        الجمهور المستهدف
      </label>
      <select
        value={audienceType}
        onChange={(e) => onChange(e.target.value as PortalAudienceTargetType, '')}
        className="w-full bg-slate-50 dark:bg-[#070C18] border border-slate-300 dark:border-slate-700 rounded-xl px-3 py-2.5 text-slate-900 dark:text-white"
      >
        {(Object.keys(AUDIENCE_LABELS) as PortalAudienceTargetType[]).map((k) => (
          <option key={k} value={k}>
            {AUDIENCE_LABELS[k]}
          </option>
        ))}
      </select>
    </div>

    <div>
      <label className="font-bold text-slate-600 dark:text-slate-300 block mb-1">
        تحديد الفئة المستهدفة
      </label>
      {audienceType === 'all' ? (
        <input
          type="text"
          disabled
          value="جميع الحجاج"
          className="w-full bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-3 py-2.5 text-slate-500"
        />
      ) : audienceType === 'transport' ? (
        <select
          value={audienceValue}
          onChange={(e) => onChange(audienceType, e.target.value)}
          className="w-full bg-slate-50 dark:bg-[#070C18] border border-slate-300 dark:border-slate-700 rounded-xl px-3 py-2.5 text-slate-900 dark:text-white"
        >
          <option value="">اختر وسيلة النقل...</option>
          <option value="طائرة">حجاج الطيران</option>
          <option value="باص">حجاج الحافلات (الباص)</option>
        </select>
      ) : audienceType === 'package' ? (
        <select
          value={audienceValue}
          onChange={(e) => onChange(audienceType, e.target.value)}
          className="w-full bg-slate-50 dark:bg-[#070C18] border border-slate-300 dark:border-slate-700 rounded-xl px-3 py-2.5 text-slate-900 dark:text-white"
        >
          <option value="">اختر الباقة...</option>
          {packages.map((pkg) => (
            <option key={pkg.id} value={pkg.title}>
              {pkg.title}
            </option>
          ))}
        </select>
      ) : (
        <input
          list="qaem-portal-groups-list"
          type="text"
          value={audienceValue}
          onChange={(e) => onChange(audienceType, e.target.value)}
          placeholder="أدخل رقم أو اسم المجموعة / الحافلة"
          className="w-full bg-slate-50 dark:bg-[#070C18] border border-slate-300 dark:border-slate-700 rounded-xl px-3 py-2.5 text-slate-900 dark:text-white"
        />
      )}
      <datalist id="qaem-portal-groups-list">
        {groupOptions.map((g) => (
          <option key={g} value={g} />
        ))}
      </datalist>
    </div>
  </>
);
