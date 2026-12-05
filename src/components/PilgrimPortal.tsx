import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  Bell,
  BookOpen,
  Briefcase,
  Bus,
  CheckCircle2,
  Compass,
  CreditCard,
  Headphones,
  Home,
  KeyRound,
  ListChecks,
  Loader2,
  Lock,
  MessageSquare,
  Plane,
  RotateCcw,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Star,
} from 'lucide-react';
import type {
  Announcement,
  CampaignSettings,
  HajjPackage,
  Pilgrim,
  PilgrimNotification,
} from '../types';
import type { PilgrimJourneyRecord } from '../types/pilgrimJourney';
import type {
  JourneyScheduleEvent,
  PilgrimGuideItem,
} from '../types/pilgrimPortalExperience';
import { submitPilgrimFeedbackApi } from '../lib/adminApiClient';
import {
  resolveApiUrl,
  SERVER_API_REQUIRED_ERROR,
} from '../lib/apiClient';
import { PaymentReceiptModal } from './PaymentReceiptModal';
import { PilgrimManasikTracker } from './PilgrimManasikTracker';
import { PilgrimDigitalCard } from './pilgrim/PilgrimDigitalCard';
import { PilgrimConfirmationCard } from './pilgrim/PilgrimConfirmationCard';
import { PilgrimJourneySections } from './pilgrim/PilgrimJourneySections';
import {
  evaluatePilgrimConfirmationCardEligibility,
  verifyConfirmationCardQueryParams,
} from '../utils/pilgrimConfirmationCard';
import {
  PilgrimGuideView,
  PilgrimHelpContactView,
} from './pilgrim/PilgrimGuideAndHelpView';
import {
  LatestJourneyUpdatesFeed,
  PilgrimPortalNotificationsPanel,
} from './pilgrim/PilgrimPortalNotificationsPanel';
import {
  calculateJourneyCompleteness,
  deriveCurrentJourneyStage,
  hydrateJourneyRecordWithLivePilgrim,
  resolvePackageRequirementsProfile,
  resolvePilgrimFileNumber,
  resolvePilgrimFullName,
  resolvePilgrimSeasonYear,
} from '../utils/pilgrimJourneyEngine';
import {
  buildLatestUpdatesFeed,
  createDefaultJourneySchedule,
  createDefaultPilgrimGuideItems,
  filterGuideItemsForPilgrim,
  filterPilgrimSelfEditablePatch,
  filterScheduleForPilgrim,
  resolvePilgrimTransportMode,
  verifyPilgrimRecordAccess,
} from '../utils/pilgrimPortalEngine';
import {
  subscribeToJourneySchedule,
  subscribeToPilgrimGuideItems,
} from '../lib/pilgrimExperienceDb';

interface PilgrimPortalProps {
  pilgrims: Pilgrim[];
  packages?: HajjPackage[];
  announcements?: Announcement[];
  campaignSettings?: CampaignSettings;
}

type PilgrimPortalTab =
  | 'home'
  | 'journey'
  | 'notifications'
  | 'guide'
  | 'help'
  | 'manasik';

export const PilgrimPortal: React.FC<PilgrimPortalProps> = ({
  pilgrims: initialPilgrims,
  packages = [],
  announcements = [],
  campaignSettings = {
    phone: '0534717773',
    whatsapp: '0534717773',
    email: 'alqaemhajj@gmail.com',
    address: 'المملكة العربية السعودية - المنطقة الشرقية (الأحساء-المبرز)',
    marjiList: [],
  },
}) => {
  const [nationalIdInput, setNationalIdInput] = useState('');
  const [registrationRefInput, setRegistrationRefInput] = useState(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      return (params.get('verify') || '').trim();
    }
    return '';
  });
  const [qrVerifyParams] = useState<{ verify: string; code: string } | null>(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const verify = (params.get('verify') || '').trim();
      const code = (params.get('c') || '').trim();
      if (verify) return { verify, code };
    }
    return null;
  });
  const [verifiedSession, setVerifiedSession] = useState<{
    nationalId: string;
    registrationReference: string;
  } | null>(null);
  const [searchedPilgrim, setSearchedPilgrim] = useState<Pilgrim | null>(null);
  const [searched, setSearched] = useState(false);
  const [searching, setSearching] = useState(false);
  const [validationError, setValidationError] = useState('');
  const [showReceiptModal, setShowReceiptModal] = useState(false);
  const [portalTab, setPortalTab] = useState<PilgrimPortalTab>('home');

  // Real-time personal notifications, journey record, schedule, and targeted guide
  const [ownNotifications, setOwnNotifications] = useState<PilgrimNotification[]>([]);
  const [journeyRecord, setJourneyRecord] = useState<PilgrimJourneyRecord | null>(
    null
  );
  const [allScheduleEvents, setAllScheduleEvents] = useState<
    JourneyScheduleEvent[]
  >([]);
  const [allGuideItems, setAllGuideItems] = useState<PilgrimGuideItem[]>([]);

  // Strict session-verified active pilgrim record
  const activePilgrim = useMemo(() => {
    if (!searchedPilgrim || !verifiedSession) return null;
    const candidate =
      initialPilgrims.find(
        (p) =>
          p.id === searchedPilgrim.id ||
          p.nationalId.trim() === searchedPilgrim.nationalId.trim()
      ) || searchedPilgrim;
    return verifyPilgrimRecordAccess(verifiedSession, candidate)
      ? candidate
      : null;
  }, [searchedPilgrim, initialPilgrims, verifiedSession]);

  // Safe, non-PII verification summary when landing from the Confirmation Card QR link (?verify=...&c=...)
  const [qrVerificationBanner, setQrVerificationBanner] = useState<ReturnType<
    typeof verifyConfirmationCardQueryParams
  > | null>(null);
  const [serverHydratedPortal, setServerHydratedPortal] = useState(false);

  useEffect(() => {
    if (!qrVerifyParams) {
      setQrVerificationBanner(null);
      return;
    }
    let cancelled = false;
    const qs = new URLSearchParams({
      verify: qrVerifyParams.verify,
      c: qrVerifyParams.code || '',
    });
    fetch(resolveApiUrl(`/api/pilgrim/portal/verify-card?${qs.toString()}`))
      .then((r) => (r.ok ? r.json() : null))
      .then((summary) => {
        if (!cancelled && summary && typeof summary === 'object') {
          setQrVerificationBanner(summary);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [qrVerifyParams]);

  // Subscribe to public schedule/guide items and run authenticated server polling (25s) while verifiedSession is active
  useEffect(() => {
    if (!activePilgrim) {
      setOwnNotifications([]);
      setJourneyRecord(null);
      return;
    }

    let mounted = true;
    const unsubSchedule = subscribeToJourneySchedule((events) => {
      if (mounted && events.length > 0) setAllScheduleEvents(events);
    });
    const unsubGuide = subscribeToPilgrimGuideItems((items) => {
      if (mounted && items.length > 0) setAllGuideItems(items);
    });

    const timer =
      verifiedSession && typeof window !== 'undefined'
        ? window.setInterval(async () => {
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
            try {
              const resp = await fetch(resolveApiUrl('/api/pilgrim/portal/lookup'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  nationalId: verifiedSession.nationalId,
                  registrationReference: verifiedSession.registrationReference,
                }),
              });
              if (!mounted) return;
              if (resp.status === 401) {
                if (timer !== null) {
                  window.clearInterval(timer);
                }
                setVerifiedSession(null);
                setSearchedPilgrim(null);
                setOwnNotifications([]);
                setJourneyRecord(null);
                return;
              }
              if (!resp.ok) return;
              const payload = (await resp.json()) as {
                ok?: boolean;
                pilgrim?: Pilgrim;
                journeyRecord?: PilgrimJourneyRecord | null;
                notifications?: PilgrimNotification[];
                scheduleEvents?: JourneyScheduleEvent[];
                guideItems?: PilgrimGuideItem[];
              };
              if (payload?.ok && payload.pilgrim) {
                setSearchedPilgrim(payload.pilgrim);
                setJourneyRecord(payload.journeyRecord ?? null);
                if (Array.isArray(payload.notifications)) {
                  setOwnNotifications(payload.notifications);
                }
                if (Array.isArray(payload.scheduleEvents)) {
                  setAllScheduleEvents(payload.scheduleEvents);
                }
                if (Array.isArray(payload.guideItems)) {
                  setAllGuideItems(payload.guideItems);
                }
              }
            } catch {
              // Silent background poll skip on transient connectivity hiccup
            }
          }, 25000)
        : null;

    return () => {
      mounted = false;
      unsubSchedule();
      unsubGuide();
      if (timer !== null && typeof window !== 'undefined') {
        window.clearInterval(timer);
      }
    };
  }, [activePilgrim?.id, activePilgrim?.nationalId, verifiedSession]);

  const pilgrimPackage = useMemo(() => {
    if (!activePilgrim?.selectedPackage || packages.length === 0) return null;
    const targetTitle = activePilgrim.selectedPackage.trim().toLowerCase();
    return (
      packages.find((pkg) => pkg.title.trim().toLowerCase() === targetTitle) ||
      null
    );
  }, [activePilgrim?.selectedPackage, packages]);

  const seasonYear = useMemo(
    () => (activePilgrim ? resolvePilgrimSeasonYear(activePilgrim) : '1448'),
    [activePilgrim]
  );

  // Live dynamic completeness & current journey stage
  const { completeness, journeyStage } = useMemo(() => {
    if (!activePilgrim) {
      return { completeness: null, journeyStage: null };
    }
    const profile = resolvePackageRequirementsProfile(
      activePilgrim,
      pilgrimPackage,
      null
    );
    const hydrated = hydrateJourneyRecordWithLivePilgrim(
      activePilgrim,
      journeyRecord,
      profile
    );
    const comp = calculateJourneyCompleteness(
      activePilgrim,
      hydrated,
      pilgrimPackage,
      null
    );
    const stage = deriveCurrentJourneyStage(activePilgrim, comp);
    return { completeness: comp, journeyStage: stage };
  }, [activePilgrim, pilgrimPackage, journeyRecord]);

  // Audience-matched Journey Schedule (with 1448 default fallback when collection empty)
  const pilgrimSchedule = useMemo(() => {
    if (!activePilgrim) return [];
    const source =
      allScheduleEvents.length > 0
        ? allScheduleEvents
        : createDefaultJourneySchedule(seasonYear);
    return filterScheduleForPilgrim(source, activePilgrim);
  }, [activePilgrim, allScheduleEvents, seasonYear]);

  // Audience-matched Pilgrim Guide (with 1448 default fallback when collection empty)
  const pilgrimGuide = useMemo(() => {
    if (!activePilgrim) return [];
    const source =
      allGuideItems.length > 0
        ? allGuideItems
        : createDefaultPilgrimGuideItems(seasonYear);
    return filterGuideItemsForPilgrim(source, activePilgrim);
  }, [activePilgrim, allGuideItems, seasonYear]);

  const instructionGuideItems = useMemo(
    () =>
      pilgrimGuide.filter(
        (g) => g.category === 'instructions' || g.category === 'pre_travel'
      ),
    [pilgrimGuide]
  );

  const faqGuideItems = useMemo(
    () => pilgrimGuide.filter((g) => g.category === 'faq'),
    [pilgrimGuide]
  );

  // Chronological «آخر تحديثات رحلتي» strictly isolated to this pilgrim
  const updatesFeed = useMemo(() => {
    if (!activePilgrim) return [];
    return buildLatestUpdatesFeed({
      pilgrim: activePilgrim,
      notifications: ownNotifications,
      journeyRecord,
    });
  }, [activePilgrim, ownNotifications, journeyRecord]);

  const unreadNotificationsCount = useMemo(
    () => ownNotifications.filter((n) => !n.isRead).length,
    [ownNotifications]
  );

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanId = nationalIdInput.trim();
    const cleanRef = registrationRefInput.trim().toLowerCase();

    if (!cleanId && !cleanRef) {
      setValidationError(
        'يرجى إدخال رقم الهوية الوطنية ورقم التسجيل المرجعي معاً للدخول.'
      );
      return;
    }
    if (!cleanId) {
      setValidationError('يرجى إدخال رقم الهوية الوطنية أو الإقامة.');
      return;
    }
    if (!cleanRef) {
      setValidationError('يرجى إدخال رقم التسجيل المرجعي الصادر لك عند التسجيل.');
      return;
    }

    setValidationError('');
    setSearching(true);
    setSearched(false);
    setPortalTab('home');

    try {
      let found: Pilgrim | null = null;
      let serverHydrated = false;

      if (typeof fetch === 'function') {
        try {
          const resp = await fetch(resolveApiUrl('/api/pilgrim/portal/lookup'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              nationalId: cleanId,
              registrationReference: cleanRef,
            }),
          });
          if (resp.ok) {
            const payload = (await resp.json()) as {
              ok?: boolean;
              pilgrim?: Pilgrim;
              journeyRecord?: PilgrimJourneyRecord | null;
              notifications?: PilgrimNotification[];
              scheduleEvents?: JourneyScheduleEvent[];
              guideItems?: PilgrimGuideItem[];
            };
            if (payload?.ok && payload.pilgrim) {
              found = payload.pilgrim;
              serverHydrated = true;
              setServerHydratedPortal(true);
              setJourneyRecord(payload.journeyRecord ?? null);
              if (Array.isArray(payload.notifications)) {
                setOwnNotifications(payload.notifications);
              }
              if (Array.isArray(payload.scheduleEvents)) {
                setAllScheduleEvents(payload.scheduleEvents);
              }
              if (Array.isArray(payload.guideItems)) {
                setAllGuideItems(payload.guideItems);
              }
            }
          } else if (resp.status === 401 || resp.status === 429) {
            // Explicit server rejection for invalid credentials or rate limit
            const errBody = (await resp.json().catch(() => ({}))) as { error?: string };
            if (resp.status === 429 && errBody.error) {
              setValidationError(errBody.error);
            }
            found = null;
            serverHydrated = true;
          }
        } catch {
          // Handled below according to legacy fallback policy
        }
      }

      if (!serverHydrated) {
        setValidationError(SERVER_API_REQUIRED_ERROR);
        setVerifiedSession(null);
        setSearchedPilgrim(null);
        return;
      }

      if (found) {
        setVerifiedSession({
          nationalId: cleanId,
          registrationReference: found.registrationReference,
        });
        setSearchedPilgrim(found);
      } else {
        setVerifiedSession(null);
        setSearchedPilgrim(null);
      }
    } catch (err) {
      console.error('Dual-verification search error:', err);
      setVerifiedSession(null);
      setSearchedPilgrim(null);
    } finally {
      setSearching(false);
      setSearched(true);
    }
  };

  const handleResetSearch = () => {
    setNationalIdInput('');
    setRegistrationRefInput('');
    setVerifiedSession(null);
    setSearchedPilgrim(null);
    setOwnNotifications([]);
    setJourneyRecord(null);
    setServerHydratedPortal(false);
    setSearched(false);
    setValidationError('');
    setPortalTab('home');
  };

  // ============================================================================
  // RENDER A: Authenticated Experience — «رحلتي مع قافلة القائم»
  // ============================================================================
  if (activePilgrim && completeness && journeyStage) {
    const fullName = resolvePilgrimFullName(activePilgrim);
    const fileNumber = resolvePilgrimFileNumber(activePilgrim);
    const transportMode = resolvePilgrimTransportMode(activePilgrim);
    const isAir = transportMode === 'طائرة';

    const navItems: Array<{
      id: Exclude<PilgrimPortalTab, 'manasik'>;
      label: string;
      icon: React.ComponentType<{ className?: string }>;
      badge?: number;
    }> = [
      { id: 'home', label: 'الرئيسية', icon: Home },
      { id: 'journey', label: 'ملف الرحلة', icon: Briefcase },
      {
        id: 'notifications',
        label: 'الإشعارات',
        icon: Bell,
        badge: unreadNotificationsCount,
      },
      { id: 'guide', label: 'دليل الحاج', icon: BookOpen },
      { id: 'help', label: 'المساعدة', icon: Headphones },
    ];

    const confirmationEligibility =
      evaluatePilgrimConfirmationCardEligibility(activePilgrim);

    const statusBadgeClass = confirmationEligibility.isEligible
      ? 'bg-emerald-400/20 text-emerald-200 border border-emerald-400/40'
      : activePilgrim.status === 'مقبول ومؤكد' ||
        activePilgrim.status === 'مكتمل الدفع' ||
        activePilgrim.status === 'مكتمل' ||
        activePilgrim.status === 'تم القبول'
      ? 'bg-emerald-400/20 text-emerald-200 border border-emerald-400/40'
      : activePilgrim.status === 'مرفوض'
      ? 'bg-rose-400/20 text-rose-200 border border-rose-400/40'
      : 'bg-amber-400/20 text-amber-200 border border-amber-400/40';

    const headerStatusLabel = confirmationEligibility.isEligible
      ? 'تم الاعتماد'
      : activePilgrim.status;

    return (
      <div
        className="max-w-6xl mx-auto py-5 sm:py-8 px-3 sm:px-6 pb-24 md:pb-10 text-right space-y-6"
        dir="rtl"
      >
        {/* Top Portal Identity Bar (Not sticky on mobile to protect viewport budget) */}
        <header className="bg-gradient-to-l from-[#071429] via-[#0B1F3A] to-[#0E2748] text-white rounded-3xl p-5 sm:p-7 border border-amber-400/35 shadow-xl space-y-5">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="space-y-1">
              <div className="flex items-center gap-2 text-amber-300 text-xs font-black">
                <Compass className="w-4 h-4 shrink-0" />
                <span>رحلتي مع قافلة القائم — موسم حج {seasonYear}هـ</span>
              </div>
              <h1 className="text-xl sm:text-2xl lg:text-3xl font-black text-white leading-tight">
                أهلاً بك، {fullName}
              </h1>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-300 pt-1">
                <span>
                  رقم الملف:{' '}
                  <strong className="text-amber-300 font-mono tabular-nums" dir="ltr">
                    {fileNumber}
                  </strong>
                </span>
                <span>•</span>
                <span>
                  الباقة:{' '}
                  <strong className="text-white">
                    {activePilgrim.selectedPackage || 'التسجيل العام'}
                  </strong>
                </span>
              </div>
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              <span className={`px-3.5 py-1.5 rounded-xl text-xs font-black ${statusBadgeClass}`}>
                {headerStatusLabel}
              </span>
              <button
                type="button"
                onClick={handleResetSearch}
                className="min-h-[40px] px-3.5 py-2 rounded-xl bg-white/10 hover:bg-white/15 border border-white/15 text-xs font-bold text-slate-100 flex items-center gap-1.5 transition cursor-pointer print:hidden"
              >
                <RotateCcw className="w-3.5 h-3.5 text-amber-300" />
                <span>تسجيل خروج</span>
              </button>
            </div>
          </div>

          {/* Live Stage & Requirements Completion Bar */}
          <div className="grid grid-cols-1 md:grid-cols-12 gap-4 pt-3 border-t border-white/10">
            <div className="md:col-span-6 bg-white/5 border border-white/10 rounded-2xl p-4 space-y-2">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="text-slate-300 font-bold">نسبة اكتمال المتطلبات</span>
                <span className="text-amber-300 font-mono font-black tabular-nums text-sm">
                  {completeness.percentage}%
                </span>
              </div>
              <div className="w-full h-2.5 rounded-full bg-white/15 overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all duration-500 ${
                    completeness.percentage === 100
                      ? 'bg-emerald-400'
                      : 'bg-amber-400'
                  }`}
                  style={{ width: `${Math.min(100, Math.max(0, completeness.percentage))}%` }}
                />
              </div>
              <p className="text-[11px] text-slate-300">
                اكتمل {completeness.completedSubItems} من أصل{' '}
                {completeness.totalMandatorySubItems} متطلب أساسي
              </p>
            </div>

            <div className="md:col-span-6 bg-white/5 border border-white/10 rounded-2xl p-4 flex items-center justify-between gap-3">
              <div className="space-y-1">
                <span className="text-[11px] font-bold text-slate-300 block">
                  المرحلة الحالية من الرحلة
                </span>
                <strong className="text-sm sm:text-base font-black text-white block">
                  {journeyStage.label}
                </strong>
                <span className="text-[11px] text-amber-300 font-mono tabular-nums block">
                  المرحلة {journeyStage.stepIndex} من {journeyStage.totalSteps}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setPortalTab('journey')}
                className="min-h-[42px] px-4 py-2 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-black text-xs shrink-0 transition cursor-pointer print:hidden"
              >
                تفاصيل ملف الرحلة
              </button>
            </div>
          </div>
        </header>

        {/* Desktop 5-Tab Bar (Hidden on mobile where bottom nav bar takes over) */}
        <nav
          aria-label="أقسام بوابة رحلتي مع قافلة القائم"
          className="hidden md:grid grid-cols-5 gap-2 bg-white dark:bg-[#0B1221] p-2 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm print:hidden"
        >
          {navItems.map((tab) => {
            const Icon = tab.icon;
            const isActive =
              portalTab === tab.id ||
              (tab.id === 'guide' && portalTab === 'manasik');
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setPortalTab(tab.id)}
                className={`min-h-[46px] px-4 py-2.5 rounded-xl text-xs font-black flex items-center justify-center gap-2 transition cursor-pointer ${
                  isActive
                    ? 'bg-[#0B1F3A] dark:bg-amber-500 text-white dark:text-slate-950 shadow-sm'
                    : 'text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800/70'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span>{tab.label}</span>
                {typeof tab.badge === 'number' && tab.badge > 0 && (
                  <span
                    className={`min-w-[20px] h-5 px-1.5 rounded-full text-[10px] font-mono font-black tabular-nums flex items-center justify-center ${
                      isActive
                        ? 'bg-amber-400 dark:bg-slate-950 text-slate-950 dark:text-amber-300'
                        : 'bg-rose-600 text-white'
                    }`}
                  >
                    {tab.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* TAB CONTENT */}
        {portalTab === 'home' && (
          <div className="space-y-6">
            {/* Quick Journey Snapshot Strip */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
              <div className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-1 shadow-xs">
                <span className="text-[11px] font-bold text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                  {isAir ? (
                    <Plane className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                  ) : (
                    <Bus className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                  )}
                  <span>{isAir ? 'رحلة الطيران' : 'الحافلة والمقعد'}</span>
                </span>
                <strong className="text-xs sm:text-sm font-black text-slate-900 dark:text-white block truncate">
                  {isAir
                    ? activePilgrim.flightNumberOutbound || 'قيد التحديد'
                    : activePilgrim.busNumber
                    ? `${activePilgrim.busNumber}${activePilgrim.busSeat ? ` · مقعد ${activePilgrim.busSeat}` : ''}`
                    : 'قيد التخصيص'}
                </strong>
              </div>

              <div className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-1 shadow-xs">
                <span className="text-[11px] font-bold text-slate-500 dark:text-slate-400 block">
                  سكن مكة المكرمة
                </span>
                <strong className="text-xs sm:text-sm font-black text-slate-900 dark:text-white block truncate">
                  {activePilgrim.roomNumberMakkah || activePilgrim.roomNumber
                    ? `غرفة ${activePilgrim.roomNumberMakkah || activePilgrim.roomNumber}`
                    : 'قيد التخصيص'}
                </strong>
              </div>

              <div className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-1 shadow-xs">
                <span className="text-[11px] font-bold text-slate-500 dark:text-slate-400 block">
                  المجموعة والمشرف
                </span>
                <strong className="text-xs sm:text-sm font-black text-slate-900 dark:text-white block truncate">
                  {activePilgrim.assignedSupervisorName ||
                    activePilgrim.groupNumber ||
                    'فريق الإشراف'}
                </strong>
              </div>

              <button
                type="button"
                onClick={() => setPortalTab('manasik')}
                className="bg-amber-50 dark:bg-amber-500/15 hover:bg-amber-100 dark:hover:bg-amber-500/20 border border-amber-300 dark:border-amber-500/35 rounded-2xl p-4 text-right space-y-1 transition cursor-pointer"
              >
                <span className="text-[11px] font-black text-amber-800 dark:text-amber-300 flex items-center gap-1.5">
                  <ListChecks className="w-3.5 h-3.5" />
                  <span>متابعة مناسكي</span>
                </span>
                <strong className="text-xs sm:text-sm font-black text-slate-900 dark:text-white block">
                  افتح قائمة أعمالي ←
                </strong>
              </button>
            </div>

            {/* Official 4x6 Landscape Pilgrim Trip Confirmation Card (Appears after Admin Approval & Payment Completion) */}
            <PilgrimConfirmationCard
              pilgrim={activePilgrim}
              campaignSettings={campaignSettings}
              scheduleEvents={pilgrimSchedule}
            />

            {/* Electronic Pilgrim Card with Secure Opaque QR, Print & PDF */}
            <PilgrimDigitalCard pilgrim={activePilgrim} />

            {/* «آخر تحديثات رحلتي» Latest Personal Updates */}
            <LatestJourneyUpdatesFeed
              updatesFeed={updatesFeed}
              maxItems={5}
              onViewAll={() => setPortalTab('notifications')}
            />
          </div>
        )}

        {portalTab === 'journey' && (
          <PilgrimJourneySections
            pilgrim={activePilgrim}
            pilgrimPackage={pilgrimPackage}
            campaignSettings={campaignSettings}
            completeness={completeness}
            journeyRecord={journeyRecord}
            scheduleEvents={pilgrimSchedule}
            instructionItems={instructionGuideItems}
            onPilgrimUpdated={(updated) => setSearchedPilgrim(updated)}
            onOpenReceiptModal={() => setShowReceiptModal(true)}
            onNavigateToHelp={() => setPortalTab('help')}
            onNavigateToGuide={() => setPortalTab('guide')}
          />
        )}

        {portalTab === 'notifications' && (
          <div className="space-y-6">
            <PilgrimPortalNotificationsPanel
              pilgrim={activePilgrim}
              notifications={ownNotifications}
              updatesFeed={updatesFeed}
              onNotificationsRead={(inboxIds, readAt) => {
                const idSet = new Set(inboxIds);
                setOwnNotifications((prev) =>
                  prev.map((n) => (idSet.has(n.id) ? { ...n, isRead: true, readAt } : n))
                );
              }}
            />
            <WhatsAppNotificationSection
              pilgrim={activePilgrim}
              onUpdatePilgrim={(updated) => setSearchedPilgrim(updated)}
            />
          </div>
        )}

        {portalTab === 'guide' && (
          <PilgrimGuideView
            guideItems={pilgrimGuide}
            announcements={announcements}
            onOpenManasik={() => setPortalTab('manasik')}
          />
        )}

        {portalTab === 'manasik' && (
          <div className="space-y-4">
            <button
              type="button"
              onClick={() => setPortalTab('guide')}
              className="min-h-[42px] px-4 py-2 rounded-xl bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 text-xs font-black text-slate-700 dark:text-slate-200 inline-flex items-center gap-2 cursor-pointer"
            >
              <ArrowRight className="w-4 h-4 text-amber-600 dark:text-amber-400" />
              <span>العودة إلى دليل الحاج</span>
            </button>
            <PilgrimManasikTracker
              pilgrim={activePilgrim}
              campaignSettings={campaignSettings}
            />
          </div>
        )}

        {portalTab === 'help' && (
          <div className="space-y-6">
            <PilgrimHelpContactView
              pilgrim={activePilgrim}
              campaignSettings={campaignSettings}
              faqItems={faqGuideItems}
            />

            {/* Journey Feedback Form */}
            <section className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-3xl p-5 sm:p-6 space-y-4 shadow-sm">
              <div>
                <h4 className="text-base font-black text-slate-900 dark:text-white flex items-center gap-2">
                  <Sparkles className="w-5 h-5 text-amber-500" />
                  <span>تقييم خدمات قافلة القائم</span>
                </h4>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  شاركنا رأيك وملاحظاتك للارتقاء الدائم بخدمة ضيوف الرحمن.
                </p>
              </div>
              <FeedbackForm
                pilgrimId={activePilgrim.nationalId}
                pilgrimName={fullName}
                registrationReference={activePilgrim.registrationReference}
              />
            </section>
          </div>
        )}

        {/* Official Receipt PDF Modal */}
        {showReceiptModal && (
          <PaymentReceiptModal
            pilgrim={{
              ...activePilgrim,
              pilgrimSequenceNumber:
                (initialPilgrims &&
                  initialPilgrims.findIndex(
                    (p) => p.nationalId === activePilgrim.nationalId
                  ) + 1) ||
                undefined,
              membershipNumber:
                activePilgrim.membershipNumber ||
                `QAEM-${seasonYear}-${activePilgrim.registrationReference || '1001'}`,
            }}
            campaignSettings={campaignSettings}
            onClose={() => setShowReceiptModal(false)}
          />
        )}

        {/* Fixed Thumb-Friendly Mobile Bottom Navigation Bar (< 10% mobile viewport height) */}
        <nav
          aria-label="التنقل السفلي لبوابة الحاج"
          className="md:hidden fixed bottom-0 inset-x-0 z-40 bg-white/95 dark:bg-[#071021]/95 backdrop-blur-md border-t border-slate-200 dark:border-slate-800 px-1.5 py-1.5 shadow-2xl print:hidden"
        >
          <div className="grid grid-cols-5 gap-1">
            {navItems.map((tab) => {
              const Icon = tab.icon;
              const isActive =
                portalTab === tab.id ||
                (tab.id === 'guide' && portalTab === 'manasik');
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setPortalTab(tab.id)}
                  className={`relative min-h-[48px] rounded-xl flex flex-col items-center justify-center gap-1 transition cursor-pointer ${
                    isActive
                      ? 'bg-[#0B1F3A] dark:bg-amber-500 text-white dark:text-slate-950 font-black'
                      : 'text-slate-600 dark:text-slate-400 font-bold'
                  }`}
                >
                  <div className="relative">
                    <Icon className="w-4 h-4" />
                    {typeof tab.badge === 'number' && tab.badge > 0 && (
                      <span className="absolute -top-1.5 -left-2 min-w-[16px] h-4 px-1 rounded-full bg-rose-600 text-white font-mono text-[9px] font-black tabular-nums flex items-center justify-center">
                        {tab.badge}
                      </span>
                    )}
                  </div>
                  <span className="text-[10px] leading-none truncate max-w-full px-0.5">
                    {tab.label}
                  </span>
                </button>
              );
            })}
          </div>
        </nav>
      </div>
    );
  }

  // ============================================================================
  // RENDER B: Dual-Verification Secure Login Gate
  // ============================================================================
  return (
    <div className="max-w-3xl mx-auto py-8 sm:py-12 px-4 sm:px-6 text-right" dir="rtl">
      <div className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-amber-500/30 text-slate-900 dark:text-white rounded-3xl shadow-md dark:shadow-2xl overflow-hidden p-6 sm:p-10">
        <div className="text-center max-w-xl mx-auto mb-8 space-y-3">
          <div className="w-16 h-16 bg-[#0B1F3A] text-amber-400 rounded-2xl flex items-center justify-center mx-auto border border-amber-400/40 shadow-md">
            <ShieldCheck className="w-8 h-8" />
          </div>
          <p className="text-xs font-black text-amber-700 dark:text-amber-400">
            قافلة القائم للحج والعمرة
          </p>
          <h1 className="text-2xl sm:text-3xl font-black text-slate-900 dark:text-white">
            رحلتي مع قافلة القائم
          </h1>
          <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
            أدخل{' '}
            <strong className="text-amber-700 dark:text-amber-400">
              رقم الهوية الوطنية
            </strong>{' '}
            و
            <strong className="text-amber-700 dark:text-amber-400">
              رقم التسجيل المرجعي
            </strong>{' '}
            للدخول الآمن إلى بطاقتك الإلكترونية، ملف رحلتك، جدول المواعيد، الإشعارات، ودليل الحاج.
          </p>
          <div className="inline-flex items-center gap-2 text-emerald-700 dark:text-emerald-300 text-xs font-bold">
            <Lock className="w-3.5 h-3.5" />
            <span>تحقق ثنائي آمن وعزل تام لبيانات كل حاج</span>
          </div>
        </div>

        {/* Non-PII QR Verification Banner when opened via Confirmation Card QR link */}
        {qrVerificationBanner && (
          <div
            className={`mb-6 rounded-2xl p-4 border text-xs space-y-1 ${
              qrVerificationBanner.matched && qrVerificationBanner.isApproved
                ? 'bg-emerald-50 dark:bg-emerald-500/10 border-emerald-300 dark:border-emerald-500/35 text-emerald-900 dark:text-emerald-200'
                : qrVerificationBanner.matched
                ? 'bg-amber-50 dark:bg-amber-500/10 border-amber-300 dark:border-amber-500/35 text-amber-900 dark:text-amber-200'
                : 'bg-rose-50 dark:bg-rose-500/10 border-rose-300 dark:border-rose-500/35 text-rose-900 dark:text-rose-200'
            }`}
          >
            <div className="flex items-center gap-2 font-black">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>
                {qrVerificationBanner.matched && qrVerificationBanner.isApproved
                  ? 'بطاقة تأكيد معتمدة من إدارة قافلة القائم — حالة الطلب: تم الاعتماد'
                  : qrVerificationBanner.matched
                  ? 'رقم الحجز مسجل في قافلة القائم وبانتظار استكمال الاعتماد والسداد'
                  : 'تعذر التحقق من رمز البطاقة المدخل'}
              </span>
            </div>
            {qrVerificationBanner.matched && (
              <p className="opacity-90 leading-relaxed">
                رقم الحجز:{' '}
                <strong className="font-mono tabular-nums" dir="ltr">
                  {qrVerificationBanner.bookingNumber}
                </strong>{' '}
                · الباقة: <strong>{qrVerificationBanner.packageName}</strong> · موسم{' '}
                {qrVerificationBanner.seasonYear}هـ. لعرض التفاصيل الكاملة أدخل رقم الهوية الوطنية أدناه.
              </p>
            )}
          </div>
        )}

        <form
          onSubmit={handleSearch}
          className="space-y-4 bg-slate-50 dark:bg-[#070C18] p-5 sm:p-6 rounded-2xl border border-slate-200 dark:border-slate-800"
        >
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label className="block text-xs font-black text-slate-700 dark:text-slate-200">
                <span className="flex items-center gap-1.5">
                  <CreditCard className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                  <span>1. رقم الهوية الوطنية / الإقامة *</span>
                </span>
              </label>
              <input
                type="text"
                value={nationalIdInput}
                onChange={(e) => {
                  setNationalIdInput(e.target.value);
                  if (validationError) setValidationError('');
                }}
                placeholder="أدخل رقم الهوية (10 أرقام)"
                maxLength={10}
                className="w-full min-h-[48px] bg-white dark:bg-[#090F1E] border border-slate-300 dark:border-slate-700 rounded-xl px-4 py-3 text-sm text-slate-900 dark:text-white focus:outline-none focus:border-amber-500 font-mono font-bold tabular-nums"
                dir="ltr"
              />
            </div>

            <div className="space-y-1.5">
              <label className="block text-xs font-black text-slate-700 dark:text-slate-200">
                <span className="flex items-center gap-1.5">
                  <KeyRound className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                  <span>2. رقم التسجيل المرجعي *</span>
                </span>
              </label>
              <input
                type="text"
                value={registrationRefInput}
                onChange={(e) => {
                  setRegistrationRefInput(e.target.value);
                  if (validationError) setValidationError('');
                }}
                placeholder="مثال: 1001"
                className="w-full min-h-[48px] bg-white dark:bg-[#090F1E] border border-slate-300 dark:border-slate-700 rounded-xl px-4 py-3 text-sm text-slate-900 dark:text-white focus:outline-none focus:border-amber-500 font-mono font-bold tabular-nums"
                dir="ltr"
              />
            </div>
          </div>

          {validationError && (
            <div className="bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-500/30 p-3 rounded-xl text-rose-700 dark:text-rose-300 text-xs font-bold flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{validationError}</span>
            </div>
          )}

          <div className="flex flex-col sm:flex-row items-center gap-3 pt-1">
            <button
              type="submit"
              disabled={searching}
              className="w-full sm:flex-1 min-h-[48px] bg-[#0B1F3A] hover:bg-[#122D54] dark:bg-amber-500 dark:hover:bg-amber-400 text-white dark:text-slate-950 font-black py-3.5 px-6 rounded-xl transition flex items-center justify-center gap-2 shadow-md disabled:opacity-50 cursor-pointer"
            >
              {searching ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Search className="w-4 h-4" />
              )}
              <span>
                {searching
                  ? 'جاري التحقق الآمن...'
                  : 'الدخول إلى «رحلتي مع قافلة القائم»'}
              </span>
            </button>

            {(nationalIdInput || registrationRefInput || searched) && (
              <button
                type="button"
                onClick={handleResetSearch}
                className="w-full sm:w-auto min-h-[48px] bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-700 font-bold py-3 px-5 rounded-xl transition text-xs flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>مسح الحقول</span>
              </button>
            )}
          </div>
        </form>

        {searched && !activePilgrim && (
          <div className="mt-6 text-center py-8 px-5 bg-slate-50 dark:bg-slate-950 border border-rose-300/60 dark:border-rose-500/30 rounded-2xl space-y-3">
            <div className="w-12 h-12 bg-rose-500/10 text-rose-600 dark:text-rose-400 rounded-2xl flex items-center justify-center mx-auto">
              <ShieldAlert className="w-6 h-6" />
            </div>
            <h3 className="text-base font-black text-slate-900 dark:text-white">
              تعذر مطابقة البيانات المدخلة
            </h3>
            <p className="text-xs text-slate-600 dark:text-slate-400 max-w-md mx-auto leading-relaxed">
              تأكد من تطابق رقم الهوية الوطنية مع رقم التسجيل المرجعي الخاص بك. لحماية خصوصية الحجاج لا تُعرض أي بيانات إلا بعد التحقق الثنائي الكامل.
            </p>
          </div>
        )}
      </div>
    </div>
  );
};

// ============================================================================
// Preserved Self-Service Sub-Components (Whitelisted Safe Self-Writes Only)
// ============================================================================

const WhatsAppNotificationSection: React.FC<{
  pilgrim: Pilgrim;
  onUpdatePilgrim?: (updated: Pilgrim) => void;
}> = ({ pilgrim, onUpdatePilgrim }) => {
  const [enabled, setEnabled] = useState<boolean>(
    pilgrim.whatsappNotificationsEnabled ?? true
  );
  const [mobileNumber, setMobileNumber] = useState<string>(
    pilgrim.whatsappNotificationMobile || pilgrim.whatsapp || pilgrim.mobile || ''
  );
  const [selectedTopics, setSelectedTopics] = useState<string[]>(
    pilgrim.whatsappNotificationTopics || [
      'مواعيد المغادرة والرحلات',
      'التفويج ومقاعد الباصات',
      'الإرشاد الديني والمناسك',
      'استلام مفاتيح السكن والغرف',
    ]
  );
  const [isSaving, setIsSaving] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [saveError, setSaveError] = useState('');

  const allTopics = [
    {
      id: 'مواعيد المغادرة والرحلات',
      label: 'تذكير بمواعيد المغادرة وتجهيز الحقائب',
    },
    {
      id: 'التفويج ومقاعد الباصات',
      label: 'تحديثات النقل والتفويج والمقاعد',
    },
    {
      id: 'الإرشاد الديني والمناسك',
      label: 'تنبيهات الإرشاد الديني والمناسك',
    },
    {
      id: 'استلام مفاتيح السكن والغرف',
      label: 'تنبيهات السكن واستلام الغرف',
    },
  ];

  const handleToggleTopic = (topicId: string) => {
    setSelectedTopics((prev) =>
      prev.includes(topicId)
        ? prev.filter((t) => t !== topicId)
        : [...prev, topicId]
    );
  };

  const handleSavePreferences = async () => {
    if (enabled && !mobileNumber.trim()) {
      setSaveError('يرجى إدخال رقم جوال صحيح لربط خدمة الواتساب.');
      return;
    }

    setIsSaving(true);
    setSaveError('');
    setSaveSuccess(false);

    try {
      // Strictly enforce read-only guard on administrative fields via server self-update API
      const safePatch = filterPilgrimSelfEditablePatch({
        whatsappNotificationsEnabled: enabled,
        whatsappNotificationMobile: mobileNumber.trim(),
        whatsappNotificationTopics: selectedTopics,
      });

      const apiRes = await fetch(resolveApiUrl('/api/pilgrim/portal/self-update'), {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Pilgrim-National-Id': pilgrim.nationalId.trim(),
          'X-Pilgrim-Reference': (pilgrim.registrationReference || '').trim(),
        },
        body: JSON.stringify({ patch: safePatch }),
      }).catch(() => null);

      if (apiRes?.ok) {
        const json = (await apiRes.json()) as { pilgrim?: Pilgrim };
        if (onUpdatePilgrim) {
          onUpdatePilgrim(json.pilgrim || { ...pilgrim, ...safePatch });
        }
      } else {
        throw new Error(SERVER_API_REQUIRED_ERROR);
      }

      setSaveSuccess(true);
      setTimeout(() => setSaveSuccess(false), 4000);
    } catch (err: any) {
      setSaveError(err?.message || 'حدث خطأ أثناء حفظ التفضيلات. يرجى المحاولة لاحقاً.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleSendTestMessage = () => {
    const cleanPhone = mobileNumber.replace(/\D/g, '');
    let formattedPhone = cleanPhone;
    if (formattedPhone.startsWith('05')) {
      formattedPhone = `966${formattedPhone.substring(1)}`;
    } else if (formattedPhone.startsWith('5')) {
      formattedPhone = `966${formattedPhone}`;
    }

    const text = encodeURIComponent(
      `سلام الله عليك حاجنا الكريم/ة (${pilgrim.firstName} ${pilgrim.lastName})\nتم تفعيل تذكيرات الواتساب لبوابة «رحلتي مع قافلة القائم».\nرقم الملف: ${resolvePilgrimFileNumber(pilgrim)}`
    );

    const anchor = document.createElement('a');
    anchor.href = `https://wa.me/${formattedPhone}?text=${text}`;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
  };

  return (
    <section className="bg-white dark:bg-[#0B1221] border border-emerald-300/70 dark:border-emerald-500/35 rounded-3xl p-5 sm:p-6 space-y-5 text-right shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-4">
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 rounded-2xl bg-emerald-600 text-white flex items-center justify-center shrink-0">
            <MessageSquare className="w-5 h-5" />
          </div>
          <div>
            <h4 className="text-base font-black text-slate-900 dark:text-white">
              تفضيلات تنبيهات الواتساب
            </h4>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              تخصيص مواضيع التنبيهات التي تصلك عبر الواتساب
            </p>
          </div>
        </div>

        <label className="inline-flex items-center gap-2.5 cursor-pointer">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => setEnabled(e.target.checked)}
            className="w-5 h-5 accent-emerald-600"
          />
          <span className="text-xs font-black text-slate-700 dark:text-slate-200">
            {enabled ? 'مفعلة' : 'معطلة'}
          </span>
        </label>
      </div>

      {enabled && (
        <div className="space-y-4">
          <div className="flex flex-col sm:flex-row gap-2.5">
            <div className="relative flex-1">
              <input
                type="tel"
                value={mobileNumber}
                onChange={(e) => setMobileNumber(e.target.value)}
                placeholder="05XXXXXXXX"
                className="w-full min-h-[44px] bg-slate-50 dark:bg-[#070C18] border border-slate-300 dark:border-slate-700 rounded-xl px-4 py-2.5 text-sm font-mono font-bold text-slate-900 dark:text-white text-left"
                dir="ltr"
              />
              <Smartphone className="w-4 h-4 text-slate-400 absolute left-3 top-3.5" />
            </div>
            <button
              type="button"
              onClick={() =>
                setMobileNumber(pilgrim.whatsapp || pilgrim.mobile || '')
              }
              className="min-h-[44px] px-4 py-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-500/30 font-bold text-xs cursor-pointer"
            >
              استخدام الرقم المسجل
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            {allTopics.map((topic) => {
              const isSelected = selectedTopics.includes(topic.id);
              return (
                <label
                  key={topic.id}
                  className={`min-h-[46px] p-3 rounded-xl border transition cursor-pointer flex items-center gap-2.5 text-xs font-bold ${
                    isSelected
                      ? 'bg-emerald-50 dark:bg-emerald-500/15 border-emerald-400/70 text-slate-900 dark:text-white'
                      : 'bg-slate-50 dark:bg-[#070C18] border-slate-200 dark:border-slate-800 text-slate-500'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={isSelected}
                    onChange={() => handleToggleTopic(topic.id)}
                    className="w-4 h-4 accent-emerald-600"
                  />
                  <span>{topic.label}</span>
                </label>
              );
            })}
          </div>

          {saveError && (
            <p className="text-xs font-bold text-rose-600 dark:text-rose-400">
              {saveError}
            </p>
          )}
          {saveSuccess && (
            <div className="bg-emerald-50 dark:bg-emerald-500/15 border border-emerald-200 dark:border-emerald-500/30 p-3 rounded-xl text-emerald-700 dark:text-emerald-300 text-xs font-bold flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4" />
              <span>تم حفظ تفضيلات تنبيهات الواتساب بنجاح.</span>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={handleSavePreferences}
              disabled={isSaving}
              className="min-h-[44px] bg-emerald-600 hover:bg-emerald-500 text-white font-black px-5 py-2.5 rounded-xl transition text-xs flex items-center gap-2 disabled:opacity-50 cursor-pointer"
            >
              {isSaving ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <CheckCircle2 className="w-4 h-4" />
              )}
              <span>{isSaving ? 'جاري الحفظ...' : 'حفظ التفضيلات'}</span>
            </button>

            <button
              type="button"
              onClick={handleSendTestMessage}
              className="min-h-[44px] bg-slate-900 hover:bg-slate-800 dark:bg-slate-800 dark:hover:bg-slate-700 text-emerald-300 font-bold px-4 py-2.5 rounded-xl transition text-xs flex items-center gap-2 cursor-pointer"
            >
              <Send className="w-3.5 h-3.5" />
              <span>اختبار عبر الواتساب</span>
            </button>
          </div>
        </div>
      )}
    </section>
  );
};

const FeedbackForm: React.FC<{
  pilgrimId: string;
  pilgrimName: string;
  registrationReference: string;
}> = ({
  pilgrimId,
  pilgrimName,
  registrationReference,
}) => {
  const [rating, setRating] = useState(5);
  const [category, setCategory] = useState<string>('عام');
  const [comment, setComment] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setFeedbackError(null);
    try {
      const combinedComment = category && category !== 'عام'
        ? `[${category}] ${comment}`.trim()
        : comment;
      await submitPilgrimFeedbackApi({
        nationalId: pilgrimId,
        registrationReference,
        rating,
        comment: combinedComment,
      });
      setSubmitted(true);
    } catch (err: any) {
      setFeedbackError(err?.message || 'حدث خطأ أثناء إرسال التقييم. يرجى المحاولة لاحقاً.');
    } finally {
      setSubmitting(false);
    }
  };

  if (submitted) {
    return (
      <div className="bg-emerald-50 dark:bg-emerald-500/10 border border-emerald-200 dark:border-emerald-500/30 p-5 rounded-2xl text-center space-y-2">
        <CheckCircle2 className="w-10 h-10 text-emerald-600 dark:text-emerald-400 mx-auto" />
        <h5 className="text-sm font-black text-emerald-700 dark:text-emerald-300">
          شكراً لك! تم استلام تقييمك بنجاح
        </h5>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4 text-right">
      {feedbackError && (
        <div className="bg-rose-50 dark:bg-rose-500/15 border border-rose-200 dark:border-rose-500/30 text-rose-700 dark:text-rose-300 text-xs p-3 rounded-xl font-bold">
          {feedbackError}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-5">
        <div className="space-y-1">
          <label className="text-xs font-bold text-slate-600 dark:text-slate-300 block">
            التصنيف
          </label>
          <select
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            className="min-h-[42px] bg-slate-50 dark:bg-[#070C18] border border-slate-300 dark:border-slate-700 rounded-xl px-3 py-2 text-xs text-slate-900 dark:text-white"
          >
            <option value="عام">تقييم عام</option>
            <option value="التنظيم">التنظيم والتنسيق</option>
            <option value="السكن">السكن والإقامة</option>
            <option value="الإعاشة">الإعاشة والوجبات</option>
            <option value="الإرشاد الديني">الإرشاد الديني</option>
            <option value="المواصلات">المواصلات والنقل</option>
          </select>
        </div>

        <div className="space-y-1">
          <label className="text-xs font-bold text-slate-600 dark:text-slate-300 block">
            التقييم العام
          </label>
          <div className="flex items-center gap-1">
            {[1, 2, 3, 4, 5].map((star) => (
              <button
                key={star}
                type="button"
                onClick={() => setRating(star)}
                className="p-1 cursor-pointer"
                aria-label={`تقييم ${star} من 5`}
              >
                <Star
                  className={`w-6 h-6 ${
                    star <= rating
                      ? 'text-amber-500 fill-amber-500'
                      : 'text-slate-300 dark:text-slate-700'
                  }`}
                />
              </button>
            ))}
          </div>
        </div>
      </div>

      <textarea
        rows={3}
        value={comment}
        onChange={(e) => setComment(e.target.value)}
        placeholder="شاركنا ملاحظاتك واقتراحاتك حول تجربتك مع قافلة القائم..."
        className="w-full bg-slate-50 dark:bg-[#070C18] border border-slate-300 dark:border-slate-700 rounded-xl px-4 py-3 text-sm text-slate-900 dark:text-white focus:outline-none focus:border-amber-500"
      />

      <button
        type="submit"
        disabled={submitting}
        className="min-h-[44px] px-8 py-2.5 bg-[#0B1F3A] hover:bg-[#132E54] dark:bg-amber-500 dark:hover:bg-amber-400 text-white dark:text-slate-950 font-black text-xs rounded-xl transition disabled:opacity-50 cursor-pointer"
      >
        {submitting ? 'جاري الإرسال...' : 'إرسال التقييم'}
      </button>
    </form>
  );
};
