import React, { useMemo, useState } from 'react';
import {
  BookOpen,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  FileText,
  Headphones,
  HelpCircle,
  ListChecks,
  MessageCircle,
  Phone,
  PlayCircle,
  Search,
  Sparkles,
  UserCheck,
} from 'lucide-react';
import type { Announcement, CampaignSettings, Pilgrim } from '../../types';
import type {
  PilgrimGuideCategory,
  PilgrimGuideItem,
} from '../../types/pilgrimPortalExperience';
import { GUIDE_CATEGORY_LABELS } from '../../types/pilgrimPortalExperience';
import { isSafeProtectedDocumentUrl } from '../../utils/pilgrimPortalEngine';
import { resolvePilgrimFileNumber } from '../../utils/pilgrimJourneyEngine';
import { PilgrimMyRequestsSection } from './PilgrimMyRequestsSection';

function buildWhatsAppUrl(phone: string, text: string): string {
  const digits = String(phone || '').replace(/\D/g, '');
  let normalized = digits;
  if (normalized.startsWith('05')) normalized = `966${normalized.slice(1)}`;
  else if (normalized.startsWith('5') && normalized.length === 9) normalized = `966${normalized}`;
  return `https://wa.me/${normalized}?text=${encodeURIComponent(text)}`;
}

// ============================================================================
// 1. دليل الحاج (7 Categories with Targeted Content + Announcements + Manasik CTA)
// ============================================================================

interface PilgrimGuideViewProps {
  guideItems: PilgrimGuideItem[];
  announcements?: Announcement[];
  onOpenManasik: () => void;
}

const ORDERED_GUIDE_CATEGORIES: PilgrimGuideCategory[] = [
  'pre_travel',
  'instructions',
  'guide_files',
  'videos',
  'religious_programs',
  'cultural_programs',
  'faq',
];

export const PilgrimGuideView: React.FC<PilgrimGuideViewProps> = ({
  guideItems,
  announcements = [],
  onOpenManasik,
}) => {
  const [selectedCategory, setSelectedCategory] = useState<'all' | PilgrimGuideCategory>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const mergedItems = useMemo(() => {
    const announcementMapped: PilgrimGuideItem[] = announcements.map((ann) => ({
      id: `ann_${ann.id}`,
      category:
        ann.category === 'مواعيد'
          ? 'pre_travel'
          : ann.videoUrl
          ? 'videos'
          : 'instructions',
      title: ann.title,
      summary: ann.content.slice(0, 140),
      content: ann.content,
      resourceUrl:
        ann.videoUrl && isSafeProtectedDocumentUrl(ann.videoUrl)
          ? ann.videoUrl
          : undefined,
      resourceLabel: ann.videoUrl ? 'مشاهدة الفيديو الإرشادي' : undefined,
      targetAudienceType: 'all',
      isPinned: ann.category === 'هام',
      isActive: true,
      seasonYear: ann.seasonYear || '1448',
      createdAt: ann.date || new Date().toISOString(),
      updatedAt: ann.date || new Date().toISOString(),
      updatedBy: 'إعلانات القافلة',
    }));

    const combined = [...guideItems, ...announcementMapped];
    const q = searchQuery.trim().toLowerCase();

    return combined.filter((item) => {
      if (selectedCategory !== 'all' && item.category !== selectedCategory) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.summary.toLowerCase().includes(q) ||
        item.content.toLowerCase().includes(q)
      );
    });
  }, [guideItems, announcements, selectedCategory, searchQuery]);

  return (
    <div className="space-y-6 text-right" dir="rtl">
      {/* Header + Personal Manasik Tracker Shortcut */}
      <div className="bg-gradient-to-l from-[#0B1F3A] to-[#132E54] text-white rounded-3xl p-5 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4 border border-amber-400/30 shadow-md">
        <div className="space-y-1">
          <h3 className="text-lg font-black text-amber-300 flex items-center gap-2">
            <BookOpen className="w-5 h-5" />
            <span>دليل الحاج الشامل والبرامج الإرشادية</span>
          </h3>
          <p className="text-xs text-slate-200 leading-relaxed max-w-xl">
            جميع التعليمات، الملفات الإرشادية، الفيديوهات، البرامج الدينية والثقافية، وتعليمات ما قبل السفر المخصصة لمجموعتك وباقتك.
          </p>
        </div>

        <button
          type="button"
          onClick={onOpenManasik}
          className="min-h-[46px] px-5 py-3 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-black text-xs flex items-center justify-center gap-2 shrink-0 transition cursor-pointer"
        >
          <ListChecks className="w-4 h-4" />
          <span>متابعة مناسكي وأعمالي</span>
        </button>
      </div>

      {/* Search & 7 Category Filters */}
      <div className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-3 shadow-sm">
        <div className="relative">
          <Search className="w-4 h-4 text-slate-400 absolute right-3.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="ابحث في التعليمات، البرامج الدينية، الأسئلة الشائعة..."
            className="w-full min-h-[44px] bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 rounded-xl pr-10 pl-4 py-2.5 text-xs sm:text-sm text-slate-900 dark:text-white focus:outline-none focus:border-amber-500"
          />
        </div>

        <div className="flex items-center gap-2 overflow-x-auto pb-1 no-scrollbar">
          <button
            type="button"
            onClick={() => setSelectedCategory('all')}
            className={`min-h-[40px] px-3.5 py-2 rounded-xl text-xs font-black whitespace-nowrap transition cursor-pointer border ${
              selectedCategory === 'all'
                ? 'bg-[#0B1F3A] dark:bg-amber-500 text-white dark:text-slate-950 border-transparent'
                : 'bg-slate-50 dark:bg-[#070C18] text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800'
            }`}
          >
            الكل ({guideItems.length + announcements.length})
          </button>

          {ORDERED_GUIDE_CATEGORIES.map((cat) => (
            <button
              key={cat}
              type="button"
              onClick={() => setSelectedCategory(cat)}
              className={`min-h-[40px] px-3.5 py-2 rounded-xl text-xs font-black whitespace-nowrap transition cursor-pointer border ${
                selectedCategory === cat
                  ? 'bg-[#0B1F3A] dark:bg-amber-500 text-white dark:text-slate-950 border-transparent'
                  : 'bg-slate-50 dark:bg-[#070C18] text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:border-amber-400'
              }`}
            >
              {GUIDE_CATEGORY_LABELS[cat]}
            </button>
          ))}
        </div>
      </div>

      {/* Guide Cards List */}
      {mergedItems.length === 0 ? (
        <div className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-3xl p-10 text-center space-y-2">
          <BookOpen className="w-8 h-8 text-slate-400 mx-auto" />
          <p className="text-sm font-black text-slate-700 dark:text-slate-200">
            لا توجد مواد مطابقة حالياً
          </p>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            جرب اختيار فئة أخرى أو مسح عبارة البحث.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {mergedItems.map((item) => {
            const isExpanded = expandedId === item.id;
            const hasSafeLink =
              Boolean(item.resourceUrl) && isSafeProtectedDocumentUrl(item.resourceUrl);
            return (
              <article
                key={item.id}
                className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 flex flex-col justify-between gap-3 shadow-sm"
              >
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="font-black text-amber-700 dark:text-amber-400">
                      {GUIDE_CATEGORY_LABELS[item.category]}
                    </span>
                    {item.isPinned && (
                      <span className="font-bold text-emerald-700 dark:text-emerald-400 flex items-center gap-1">
                        <Sparkles className="w-3 h-3" />
                        <span>مهم</span>
                      </span>
                    )}
                  </div>

                  <h4 className="text-sm sm:text-base font-black text-slate-900 dark:text-white leading-snug">
                    {item.title}
                  </h4>

                  <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed whitespace-pre-line">
                    {isExpanded ? item.content || item.summary : item.summary || item.content}
                  </p>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-100 dark:border-slate-800/80">
                  {item.content && item.content.length > 140 && (
                    <button
                      type="button"
                      onClick={() => setExpandedId(isExpanded ? null : item.id)}
                      className="min-h-[38px] text-xs font-black text-[#0B1F3A] dark:text-amber-400 flex items-center gap-1 cursor-pointer"
                    >
                      <span>{isExpanded ? 'إخفاء التفاصيل' : 'قراءة التفاصيل كاملة'}</span>
                      {isExpanded ? (
                        <ChevronUp className="w-4 h-4" />
                      ) : (
                        <ChevronDown className="w-4 h-4" />
                      )}
                    </button>
                  )}

                  {hasSafeLink && item.resourceUrl && (
                    <a
                      href={item.resourceUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="min-h-[40px] px-3.5 py-2 rounded-xl bg-amber-50 dark:bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-300/70 dark:border-amber-500/30 font-black text-xs inline-flex items-center gap-1.5 hover:bg-amber-100 dark:hover:bg-amber-500/25 transition"
                    >
                      {item.category === 'videos' ? (
                        <PlayCircle className="w-4 h-4" />
                      ) : item.category === 'guide_files' ? (
                        <FileText className="w-4 h-4" />
                      ) : (
                        <ExternalLink className="w-4 h-4" />
                      )}
                      <span>
                        {item.resourceLabel ||
                          (item.category === 'videos'
                            ? 'مشاهدة الفيديو'
                            : 'فتح الملف الإرشادي')}
                      </span>
                    </a>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
};

// ============================================================================
// 2. المساعدة والتواصل (Direct Supervisor Call, WhatsApp, CRM Requests, FAQs)
// ============================================================================

interface PilgrimHelpContactViewProps {
  pilgrim: Pilgrim;
  campaignSettings: CampaignSettings;
  faqItems: PilgrimGuideItem[];
}

export const PilgrimHelpContactView: React.FC<PilgrimHelpContactViewProps> = ({
  pilgrim,
  campaignSettings,
  faqItems,
}) => {
  const [openFaqId, setOpenFaqId] = useState<string | null>(faqItems[0]?.id || null);
  const fileNumber = useMemo(() => resolvePilgrimFileNumber(pilgrim), [pilgrim]);
  const phone = campaignSettings.phone || '0534717773';
  const whatsapp = campaignSettings.whatsapp || phone;

  return (
    <div className="space-y-6 text-right" dir="rtl">
      {/* Direct Communication Strip: Call Supervisor & WhatsApp */}
      <div className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-3xl p-5 sm:p-6 space-y-4 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-base sm:text-lg font-black text-slate-900 dark:text-white flex items-center gap-2">
              <Headphones className="w-5 h-5 text-amber-600 dark:text-amber-400" />
              <span>التواصل المباشر مع المشرف وإدارة القافلة</span>
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              المشرف المسؤول: <strong className="text-slate-800 dark:text-slate-200">{pilgrim.assignedSupervisorName || 'فريق الإشراف الميداني'}</strong>
            </p>
          </div>
          <span className="text-xs font-mono font-bold text-slate-500 dark:text-slate-400 tabular-nums" dir="ltr">
            {phone}
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <a
            href={`tel:${phone}`}
            className="min-h-[52px] px-5 py-3.5 rounded-2xl bg-[#0B1F3A] hover:bg-[#112A4E] text-white font-black text-sm flex items-center justify-center gap-2.5 transition shadow-sm"
          >
            <Phone className="w-5 h-5 text-amber-400" />
            <span>اتصال مباشر بالمشرف</span>
          </a>

          <a
            href={buildWhatsAppUrl(
              whatsapp,
              `السلام عليكم ورحمة الله وبركاته، أنا الحاج ${pilgrim.firstName} ${pilgrim.lastName} — رقم الملف: ${fileNumber}، أحتاج مساعدة بخصوص رحلتي.`
            )}
            target="_blank"
            rel="noopener noreferrer"
            className="min-h-[52px] px-5 py-3.5 rounded-2xl bg-emerald-600 hover:bg-emerald-500 text-white font-black text-sm flex items-center justify-center gap-2.5 transition shadow-sm"
          >
            <MessageCircle className="w-5 h-5" />
            <span>التواصل عبر واتساب القافلة</span>
          </a>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-500 dark:text-slate-400 pt-1">
          <span className="flex items-center gap-1.5">
            <UserCheck className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
            <span>المجموعة: {[pilgrim.groupNumber, pilgrim.groupName].filter(Boolean).join(' — ') || 'قيد التوزيع'}</span>
          </span>
          <span>•</span>
          <span>البريد الرسمي: {campaignSettings.email}</span>
        </div>
      </div>

      {/* Submit & Track Personal CRM Help Requests */}
      <PilgrimMyRequestsSection
        pilgrim={pilgrim}
        campaignSettings={campaignSettings}
      />

      {/* Frequently Asked Questions Accordion */}
      {faqItems.length > 0 && (
        <section className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-3xl p-5 sm:p-6 space-y-4 shadow-sm">
          <h3 className="text-base font-black text-slate-900 dark:text-white flex items-center gap-2">
            <HelpCircle className="w-5 h-5 text-amber-600 dark:text-amber-400" />
            <span>الأسئلة الشائعة للحجاج</span>
          </h3>

          <div className="divide-y divide-slate-200 dark:divide-slate-800">
            {faqItems.map((faq) => {
              const isOpen = openFaqId === faq.id;
              return (
                <div key={faq.id} className="py-3 first:pt-0 last:pb-0">
                  <button
                    type="button"
                    onClick={() => setOpenFaqId(isOpen ? null : faq.id)}
                    className="w-full min-h-[44px] flex items-center justify-between gap-3 text-right cursor-pointer"
                  >
                    <span className="text-sm font-black text-slate-900 dark:text-white">
                      {faq.title}
                    </span>
                    {isOpen ? (
                      <ChevronUp className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                    ) : (
                      <ChevronDown className="w-4 h-4 text-slate-400 shrink-0" />
                    )}
                  </button>
                  {isOpen && (
                    <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-300 leading-relaxed pt-2 whitespace-pre-line">
                      {faq.content || faq.summary}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
};
