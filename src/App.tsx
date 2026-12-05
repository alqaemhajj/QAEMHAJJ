import React, { Suspense, lazy, useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { onAuthStateChanged, User } from 'firebase/auth';
import { Pilgrim, HajjPackage, Announcement, AdminUser, CampaignSettings, PilgrimFeedback, NotificationItem, HajjSeason } from './types';
import { hajjPackages as defaultPackages, announcements as defaultAnnouncements, initialAdminUsers, defaultCampaignSettings } from './data/initialData';
import { Navbar, GuideTabId } from './components/Navbar';
import { Footer } from './components/Footer';
import { Home } from './components/Home';
import { WifiOff, AlertTriangle } from 'lucide-react';
import { auth } from './lib/firebase';

const RegistrationForm = lazy(() =>
  import('./components/RegistrationForm').then((m) => ({ default: m.RegistrationForm }))
);
const PilgrimPortal = lazy(() =>
  import('./components/PilgrimPortal').then((m) => ({ default: m.PilgrimPortal }))
);
const AdminDashboard = lazy(() =>
  import('./components/AdminDashboard').then((m) => ({ default: m.AdminDashboard }))
);
const PackagesView = lazy(() =>
  import('./components/PackagesView').then((m) => ({ default: m.PackagesView }))
);
const GuideView = lazy(() =>
  import('./components/GuideView').then((m) => ({ default: m.GuideView }))
);
const AiAdvisor = lazy(() =>
  import('./components/AiAdvisor').then((m) => ({ default: m.AiAdvisor }))
);
const ContactView = lazy(() =>
  import('./components/ContactView').then((m) => ({ default: m.ContactView }))
);
import { PWAInstallButton } from './components/pwa/PWAInstallButton';
import { subscribeToCentralSyncState, type CentralSyncState } from './utils/networkSync';
import { recordAuditEvent as recordActivityLog } from './lib/governanceDb';
import {
  createAdminPilgrimApi,
  createAnnouncementApi,
  createPackageApi,
  createServerPollingSubscription,
  createStaffUserApi,
  deleteAdminPilgrimApi,
  deleteAnnouncementApi,
  deletePackageApi,
  deleteStaffUserApi,
  fetchAdminCampaignSettingsApi,
  fetchAdminFeedbackApi,
  fetchAdminPilgrimsApi,
  fetchNotificationsApi,
  fetchPublicBootstrapApi,
  fetchStaffUsersApi,
  registerPilgrimPublicApi,
  SECONDARY_CATALOG_POLL_MS,
  staffGoogleLoginApi,
  updateAdminPilgrimApi,
  updateAnnouncementApi,
  updateCampaignSettingsApi,
  updatePackageApi,
  updateStaffUserApi,
} from './lib/adminApiClient';
import { runMediaStorageAuditAndCleanup } from './lib/mediaManager';
import { resolveApiUrl } from './lib/apiClient';
import {
  ensureInitialSeasonsOnce,
  subscribeToSeasons,
  linkEntityToSeason,
  unlinkEntityFromSeason,
  normalizeSeasonId,
  extractHijriYear,
} from './lib/seasons';
import { calculatePilgrimStatsBreakdown, getActiveSeasonYear } from './utils/pilgrimStats';
import { processDueScheduledNotifications } from './lib/notifications';
import {
  isGeneralAdminUser,
  isSuperAdminGoogleEmail,
  migrateAdminUserRecord,
  SUPER_ADMIN_GOOGLE_EMAIL,
} from './utils/rbac';
import { DynamicFormTemplate } from './types/dynamicForms';
import { subscribeToDynamicForms } from './lib/dynamicFormsDb';
import { safeStorage } from './utils/safeStorage';
import { appendPilgrimJourneyTimelineEvent } from './lib/pilgrimJourneyClient';
import { fetchWithTimeout } from './utils/safeFetch';
import { computeDeviceFingerprint, detectDeviceEnvironment, getLocalTrustedToken } from './utils/trustedDevices';
import type { AdminAuthMethod } from './components/AdminAuthGate';
import { detectAutomatedPilgrimNotifications } from './utils/pilgrimPortalEngine';
import { dispatchAutomatedNotificationsForPilgrim } from './lib/pilgrimExperienceDb';

export default function App() {
  const [currentView, setCurrentView] = useState(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const requestedView = (params.get('view') || '').trim().toLowerCase();
      if (requestedView === 'portal' || params.has('verify')) {
        return 'portal';
      }
    }
    return 'home';
  });
  const [pilgrims, setPilgrims] = useState<Pilgrim[]>([]);
  const [packages, setPackages] = useState<HajjPackage[]>(defaultPackages);
  const [announcements, setAnnouncements] = useState<Announcement[]>(defaultAnnouncements);
  const [adminUsers, setAdminUsers] = useState<AdminUser[]>(initialAdminUsers);
  const [feedback, setFeedback] = useState<PilgrimFeedback[]>([]);
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [seasons, setSeasons] = useState<HajjSeason[]>([]);
  const [dynamicForms, setDynamicForms] = useState<DynamicFormTemplate[]>([]);
  const [campaignSettings, setCampaignSettings] = useState<CampaignSettings>(defaultCampaignSettings);
  const [selectedPackageForReg, setSelectedPackageForReg] = useState<string>('');
  const [adminLoggedIn, setAdminLoggedIn] = useState(false);
  const [currentAdminUser, setCurrentAdminUser] = useState<AdminUser | null>(null);
  const [pendingSuperAdmin2FA, setPendingSuperAdmin2FA] = useState<AdminUser | null>(null);
  const [authGateNotice, setAuthGateNotice] = useState<string>('');
  const superAdmin2faVerifiedRef = useRef<boolean>(false);
  const adminInitRanRef = useRef<boolean>(false);
  const [loading, setLoading] = useState(true);
  const [guideSubTab, setGuideSubTab] = useState<GuideTabId>('all');
  const [adminSubTab, setAdminSubTab] = useState<string>('dashboard');
  const [highlightedPackageId, setHighlightedPackageId] = useState<string | null>(null);
  const [syncState, setSyncState] = useState<CentralSyncState>({
    status: 'online',
    pendingWrites: 0,
    lastSyncedAt: null,
    lastError: null,
    skippedRedundantWrites: 0,
  });

  const [mapsQuotaExceeded, setMapsQuotaExceeded] = useState(false);

  // Visitor Theme Preference (Dark / Light) persisted via safeStorage (iframe-resilient)
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    const saved = safeStorage.getItem('qaem_theme_preference');
    if (saved === 'light' || saved === 'dark') return saved;
    return 'dark';
  });

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    safeStorage.setItem('qaem_theme_preference', theme);
  }, [theme]);

  const handleToggleTheme = useCallback(() => {
    setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
  }, []);

  // Global Site Font Scale controlled from Admin Dashboard (compact: 90%, normal: 100%, large: 110%)
  useEffect(() => {
    const scale = campaignSettings.fontScale || 'normal';
    const scalePercentMap: Record<'compact' | 'normal' | 'large', string> = {
      compact: '90%',
      normal: '100%',
      large: '110%',
    };
    const pct = scalePercentMap[scale] || '100%';
    document.documentElement.style.setProperty('--qaem-root-font-size', pct);
    safeStorage.setItem('qaem_font_scale', scale);
  }, [campaignSettings.fontScale]);

  useEffect(() => {
    const handleQuotaExceeded = () => setMapsQuotaExceeded(true);
    window.addEventListener('gmp-quota-exceeded', handleQuotaExceeded);
    return () => window.removeEventListener('gmp-quota-exceeded', handleQuotaExceeded);
  }, []);

  useEffect(() => {
    return subscribeToCentralSyncState((state) => {
      setSyncState(state);
    });
  }, []);

  // Prevent mobile hardware Back button from exiting the app when on a sub-view
  useEffect(() => {
    if (currentView !== 'home') {
      window.history.pushState({ appView: currentView }, '');
    }
  }, [currentView]);

  useEffect(() => {
    const handleViewPopState = (e: PopStateEvent) => {
      // Prevent returning to protected admin views after logout via browser Back button
      if (!adminLoggedIn && (currentView === 'admin' || e.state?.appView === 'admin')) {
        window.history.replaceState({ appView: 'home', loggedOut: true }, '', window.location.pathname);
        setCurrentView('home');
        return;
      }
      // If an admin modal was just closed via popstate, do not also exit the admin view
      if (e.state && e.state.appView) {
        return;
      }
      if (currentView !== 'home') {
        setCurrentView('home');
      }
    };
    window.addEventListener('popstate', handleViewPopState);
    return () => window.removeEventListener('popstate', handleViewPopState);
  }, [currentView, adminLoggedIn]);

  // Strict Super Admin Google Whitelist helpers (ONLY alqaemhajj313@gmail.com)
  const normalizeAdminKey = (val?: string) => (val || '').trim().toLowerCase();
  const isMasterAdminAlias = (username?: string) => {
    const norm = normalizeAdminKey(username);
    return (
      norm === SUPER_ADMIN_GOOGLE_EMAIL ||
      norm === 'admin' ||
      norm === 'admin@alqaemhajj.com'
    );
  };

  // Deduplicate adminUsers list and automatically remove redundant duplicate docs from Firestore
  const deduplicateAndSyncAdmins = (rawList: AdminUser[]): AdminUser[] => {
    const seenByKey = new Map<string, AdminUser>();
    const seenByName = new Map<string, AdminUser>();
    const duplicateIdsToDelete: string[] = [];

    // Sort so canonical IDs ('usr-1', 'usr-2') come first and are preserved over random/UID duplicates
    const sorted = [...rawList].sort((a, b) => {
      const aCanonical = a.id === 'usr-1' || a.id === 'usr-2' ? 0 : 1;
      const bCanonical = b.id === 'usr-1' || b.id === 'usr-2' ? 0 : 1;
      return aCanonical - bCanonical;
    });

    for (const item of sorted) {
      const normUser = normalizeAdminKey(item.username);
      const normName = (item.fullName || '').trim().replace(/\s+/g, ' ').toLowerCase();
      const canonicalKey =
        isMasterAdminAlias(normUser) ||
        ((item.role === 'مدير عام (Master Admin)' || item.role === 'الإدارة العامة') &&
          normName === 'المدير العام للقافلة')
          ? '__master_admin__'
          : normUser;

      if (!canonicalKey) continue;

      const existing = seenByKey.get(canonicalKey) || (normName ? seenByName.get(normName) : undefined);
      if (!existing) {
        const migrated = migrateAdminUserRecord(item, campaignSettings.rolePermissionTemplates);
        seenByKey.set(canonicalKey, migrated);
        if (normName) seenByName.set(normName, migrated);
      }
    }

    return Array.from(seenByKey.values());
  };

  // Initialize Auth Listener and Public Bootstrap Sync (Zero Direct Firestore Access)
  useEffect(() => {

    // Auth Listener — STRICT Super Admin Google Whitelist (ONLY alqaemhajj313@gmail.com)
    const unsubscribeAuth = onAuthStateChanged(auth, async (user: User | null) => {
      if (user) {
        try {
          // Anonymous auth is never sufficient by itself to grant dashboard access;
          // staff login is strictly handled through AdminAuthGate (Email + Password + 2FA).
          if (user.isAnonymous) {
            return;
          }

          const normEmail = normalizeAdminKey(user.email || '');

          // Strict Google Whitelist: ONLY alqaemhajj313@gmail.com with verified email is permitted
          if (!isSuperAdminGoogleEmail(normEmail) || user.emailVerified === false) {
            await auth.signOut().catch(() => {});
            superAdmin2faVerifiedRef.current = false;
            setPendingSuperAdmin2FA(null);
            setAdminLoggedIn(false);
            setCurrentAdminUser(null);
            setAuthGateNotice('عذراً، هذا الحساب غير مصرح له بالدخول عبر Google');
            return;
          }

          const [idToken, fingerprint] = await Promise.all([
            user.getIdToken(),
            computeDeviceFingerprint(),
          ]);
          const devEnv = detectDeviceEnvironment();
          const localDevToken =
            safeStorage.getItem(`qaem_td_token_email_${SUPER_ADMIN_GOOGLE_EMAIL}`) ||
            getLocalTrustedToken('usr-1');

          const loginRes = await staffGoogleLoginApi({
            idToken,
            deviceToken: localDevToken,
            deviceFingerprint: fingerprint,
            deviceName: devEnv.deviceName,
            browserName: devEnv.browserName,
            osName: devEnv.osName,
          });

          const superAdminRecord = migrateAdminUserRecord(
            loginRes.user,
            campaignSettings.rolePermissionTemplates
          );

          if (
            loginRes.step === 'totp_verify' &&
            loginRes.challengeToken &&
            !superAdmin2faVerifiedRef.current
          ) {
            safeStorage.setItem('qaem_pending_2fa_challenge', loginRes.challengeToken);
            setPendingSuperAdmin2FA(superAdminRecord);
            setAdminLoggedIn(false);
            setCurrentAdminUser(null);
            return;
          }

          if (loginRes.token) {
            safeStorage.setItem('qaem_admin_session_token', loginRes.token);
          }
          superAdmin2faVerifiedRef.current = true;
          setPendingSuperAdmin2FA(null);
          setAuthGateNotice('');
          setAdminLoggedIn(true);
          setCurrentAdminUser(superAdminRecord);
        } catch {
          // Non-blocking fallback when auth profile hydration is offline
        }
      } else {
        superAdmin2faVerifiedRef.current = false;
        setPendingSuperAdmin2FA(null);
        // Only clear adminLoggedIn if the current user was authenticated via Google (Super Admin),
        // or if not logged in via staff session
        setCurrentAdminUser((prev) => {
          if (prev && (prev.isSuperAdminOwner || isSuperAdminGoogleEmail(prev.email || prev.username))) {
            setAdminLoggedIn(false);
            return null;
          }
          return prev;
        });
      }
    });

    const applyPublicBootstrap = (boot: Awaited<ReturnType<typeof fetchPublicBootstrapApi>>) => {
      if (boot.packages.length > 0) setPackages(boot.packages);
      if (boot.announcements.length > 0) setAnnouncements(boot.announcements);
      if (boot.campaignSettings) {
        setCampaignSettings((prev) => ({
          ...prev,
          ...boot.campaignSettings,
          rolePermissionTemplates:
            prev.rolePermissionTemplates ||
            (boot.campaignSettings as CampaignSettings).rolePermissionTemplates,
        }));
      }
      if (boot.seasons.length > 0) setSeasons(boot.seasons as HajjSeason[]);
      if (boot.dynamicForms.length > 0) {
        setDynamicForms(boot.dynamicForms as DynamicFormTemplate[]);
      }
    };

    const unsubBootstrap = createServerPollingSubscription(
      fetchPublicBootstrapApi,
      applyPublicBootstrap,
      { intervalMs: SECONDARY_CATALOG_POLL_MS }
    );

    const unsubSeasons = subscribeToSeasons((data) => {
      if (data.length > 0) setSeasons(data);
    });
    const unsubDynamicForms = subscribeToDynamicForms((data) => {
      setDynamicForms(data);
    });

    return () => {
      unsubscribeAuth();
      unsubBootstrap();
      unsubSeasons();
      unsubDynamicForms();
    };
  }, []);

  // Derive current active Hijri season year dynamically from Seasons registry or Campaign Settings
  const activeSeasonObj = seasons.find((s) => s.status === 'active');
  const activeSeasonYear =
    activeSeasonObj?.hijriYear ||
    getActiveSeasonYear(campaignSettings) ||
    '1448';
  const activeSeasonId = activeSeasonObj?.id || normalizeSeasonId(activeSeasonYear);

  // Authenticated season-scoped pilgrims polling (strictly attached ONLY when admin is logged in)
  useEffect(() => {
    if (!adminLoggedIn) {
      setPilgrims([]);
      return;
    }
    const unsubPilgrims = createServerPollingSubscription<Pilgrim[]>(
      () => fetchAdminPilgrimsApi(activeSeasonYear),
      (data) => setPilgrims(data),
      { intervalMs: 12000 }
    );
    return () => {
      unsubPilgrims();
    };
  }, [adminLoggedIn, activeSeasonYear]);

  const refreshAllData = async () => {
    try {
      const [boot, freshPilgrims, freshAdminSettings] = await Promise.all([
        fetchPublicBootstrapApi().catch(() => null),
        adminLoggedIn ? fetchAdminPilgrimsApi(activeSeasonYear).catch(() => []) : Promise.resolve([]),
        adminLoggedIn ? fetchAdminCampaignSettingsApi().catch(() => null) : Promise.resolve(null),
      ]);
      if (adminLoggedIn) setPilgrims(freshPilgrims);
      if (boot) {
        if (boot.packages.length > 0) setPackages(boot.packages);
        if (boot.announcements.length > 0) setAnnouncements(boot.announcements);
        if (boot.seasons.length > 0) setSeasons(boot.seasons as HajjSeason[]);
        if (boot.dynamicForms.length > 0) {
          setDynamicForms(boot.dynamicForms as DynamicFormTemplate[]);
        }
      }
      if (freshAdminSettings) {
        setCampaignSettings(freshAdminSettings);
      } else if (boot?.campaignSettings) {
        setCampaignSettings((prev) => ({
          ...prev,
          ...boot.campaignSettings,
          rolePermissionTemplates: prev.rolePermissionTemplates,
        }));
      }
    } catch {
      // Offline cache remains active on manual refresh failure
    }
  };

  // Privileged Authenticated Polling Subscriptions (Admin Users, Feedback, Notifications)
  // Strictly attached ONLY when an administrative session is authenticated
  useEffect(() => {
    if (!adminLoggedIn) {
      setFeedback([]);
      setNotifications([]);
      return;
    }

    const unsubAdmins = createServerPollingSubscription<AdminUser[]>(
      () => fetchStaffUsersApi(),
      (data) => {
        if (data.length > 0) {
          const uniqueAdmins = deduplicateAndSyncAdmins(data);
          setAdminUsers(uniqueAdmins);
          setCurrentAdminUser((prevUser) => {
            if (!prevUser) return null;
            const updatedSelf = uniqueAdmins.find(
              (u) =>
                u.id === prevUser.id ||
                normalizeAdminKey(u.username) === normalizeAdminKey(prevUser.username) ||
                (u.email && prevUser.email && normalizeAdminKey(u.email) === normalizeAdminKey(prevUser.email))
            );

            const isOwner = Boolean(
              prevUser.isSuperAdminOwner || isSuperAdminGoogleEmail(prevUser.email || prevUser.username)
            );

            if (!updatedSelf && !isOwner) {
              superAdmin2faVerifiedRef.current = false;
              auth.signOut().catch(() => {});
              setAdminLoggedIn(false);
              setPendingSuperAdmin2FA(null);
              setAuthGateNotice('تم حذف حسابك أو إنهاء جلستك من قِبل المالك الرئيسي للنظام.');
              return null;
            }

            if (!updatedSelf) return prevUser;

            const prevVer = prevUser.sessionVersion || 1;
            const nextVer = updatedSelf.sessionVersion || 1;
            if (!isOwner && (updatedSelf.status === 'suspended' || nextVer > prevVer)) {
              superAdmin2faVerifiedRef.current = false;
              auth.signOut().catch(() => {});
              setAdminLoggedIn(false);
              setPendingSuperAdmin2FA(null);
              setAuthGateNotice(
                updatedSelf.status === 'suspended'
                  ? 'تم تجميد وإيقاف حسابك فوراً من قِبل المالك الرئيسي للنظام وتم تسجيل خروجك تلقائياً.'
                  : 'تم إنهاء جلستك النشطة من قِبل المالك الرئيسي (إعادة تعيين المصادقة أو تحديث أمني). يرجى تسجيل الدخول مجدداً.'
              );
              return null;
            }
            return updatedSelf;
          });
        }
      },
      { intervalMs: 15000 }
    );

    const unsubFeedback = createServerPollingSubscription<PilgrimFeedback[]>(
      () => fetchAdminFeedbackApi(),
      (data) => {
        setFeedback(
          [...data].sort((a, b) =>
            String(typeof b.createdAt === 'string' ? b.createdAt : '').localeCompare(
              String(typeof a.createdAt === 'string' ? a.createdAt : '')
            )
          )
        );
      },
      { intervalMs: 20000 }
    );

    const unsubNotifications = createServerPollingSubscription<NotificationItem[]>(
      () => fetchNotificationsApi(),
      (data) => {
        setNotifications(
          [...data].sort((a, b) =>
            new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
          )
        );
      },
      { intervalMs: 15000 }
    );

    return () => {
      unsubAdmins();
      unsubFeedback();
      unsubNotifications();
    };
  }, [adminLoggedIn]);

  // Periodic background dispatcher for scheduled notifications when admin is active
  useEffect(() => {
    if (!adminLoggedIn || notifications.length === 0 || pilgrims.length === 0) return;

    const checkScheduled = () => {
      processDueScheduledNotifications(notifications, pilgrims).catch(() => {});
    };
    checkScheduled();
    const timer = setInterval(checkScheduled, 30000);
    return () => clearInterval(timer);
  }, [adminLoggedIn, notifications, pilgrims]);

  // Safe Admin Session Verification & Background Media Cleanup (Runs at most once per admin session)
  useEffect(() => {
    const isMaster = isGeneralAdminUser(currentAdminUser) || isMasterAdminAlias(currentAdminUser?.username);

    if (!adminLoggedIn) {
      adminInitRanRef.current = false;
      const timer = setTimeout(() => setLoading(false), 350);
      return () => clearTimeout(timer);
    }

    if (currentAdminUser && !isMaster) {
      setLoading(false);
      return;
    }

    if (!isMaster || adminInitRanRef.current) {
      setLoading(false);
      return;
    }

    adminInitRanRef.current = true;
    const verifyAdminAndOptimizeStorage = async () => {
      try {
        const [fullCampaignSettings, existingAdmins] = await Promise.all([
          fetchAdminCampaignSettingsApi().catch(() => null),
          fetchStaffUsersApi().catch(() => []),
        ]);
        if (fullCampaignSettings) {
          setCampaignSettings(fullCampaignSettings);
        }
        if (existingAdmins.length > 0) {
          deduplicateAndSyncAdmins(existingAdmins);
        }

        // Run background media audit to migrate any legacy Base64 fields to Storage URLs & clean orphans
        runMediaStorageAuditAndCleanup().catch(() => {});
      } catch {
        // Non-blocking background maintenance
      } finally {
        setLoading(false);
      }
    };
    verifyAdminAndOptimizeStorage();
  }, [adminLoggedIn, currentAdminUser]);

  const getActorMeta = () => ({
    adminId: currentAdminUser?.id || auth.currentUser?.uid || 'admin',
    adminName: currentAdminUser?.fullName || auth.currentUser?.displayName || 'المدير العام',
    username: currentAdminUser?.username || auth.currentUser?.email || 'admin',
    userRole: currentAdminUser?.role || 'مدير عام (Master Admin)',
  });

  const handlePublicRegisterPilgrim = async (newPilgrim: Pilgrim) => {
    const pSeasonYear = extractHijriYear(newPilgrim.seasonYear || newPilgrim.hajjYear || activeSeasonYear);
    const regRes = await registerPilgrimPublicApi({
      ...newPilgrim,
      seasonYear: pSeasonYear,
      hajjYear: newPilgrim.hajjYear || pSeasonYear,
      season: newPilgrim.season || `موسم حج ${pSeasonYear}هـ`,
      status: undefined,
      paidAmount: undefined,
      paymentReceived: undefined,
      paymentApprovedByAdmin: undefined,
      registrationReference: undefined,
      membershipNumber: undefined,
    });
    const saved = regRes.pilgrim;
    linkEntityToSeason({
      seasonIdOrYear: pSeasonYear,
      entityType: 'pilgrim',
      entityId: saved.id,
      note: `تسجيل الحاج: ${saved.firstName} ${saved.lastName}`,
    }).catch(() => {});
  };

  const handleAddPilgrim = async (newPilgrim: Pilgrim) => {
    const pSeasonYear = extractHijriYear(newPilgrim.seasonYear || newPilgrim.hajjYear || activeSeasonYear);
    const enriched: Pilgrim = {
      ...newPilgrim,
      seasonYear: pSeasonYear,
      hajjYear: newPilgrim.hajjYear || pSeasonYear,
      season: newPilgrim.season || `موسم حج ${pSeasonYear}هـ`,
    };
    const saved = await createAdminPilgrimApi(enriched);
    setPilgrims((prev) => [saved, ...prev.filter((p) => p.id !== saved.id)]);
    linkEntityToSeason({
      seasonIdOrYear: pSeasonYear,
      entityType: 'pilgrim',
      entityId: saved.id,
      note: `تسجيل الحاج: ${saved.firstName} ${saved.lastName}`,
    }).catch(() => {});
  };

  const handleUpdatePilgrim = async (updated: Pilgrim) => {
    const prev = pilgrims.find(p => p.id === updated.id);
    const enriched: Pilgrim = {
      ...updated,
      seasonYear: updated.seasonYear || '1448',
      hajjYear: updated.hajjYear || '1448',
      season: updated.season || 'موسم حج 1448هـ',
    };
    const saved = await updateAdminPilgrimApi(enriched.id, enriched);
    setPilgrims((list) => list.map((p) => (p.id === saved.id ? saved : p)));

    const changes: string[] = [];
    if (prev && prev.status !== updated.status) {
      if (updated.status === 'مرفوض') {
        const reason = updated.rejectionReason || updated.statusNotes;
        changes.push(`رفض طلب التسجيل${reason ? ` (السبب: ${reason})` : ''}`);
      } else {
        changes.push(`تغيير الحالة من (${prev.status}) إلى (${updated.status})`);
      }
    } else if (updated.status === 'مرفوض' && prev && (prev.rejectionReason || '') !== (updated.rejectionReason || '')) {
      changes.push(`تحديث سبب الرفض: ${updated.rejectionReason || 'غير محدد'}`);
    }
    if (prev && Boolean(prev.documentsReceived) !== Boolean(updated.documentsReceived)) {
      changes.push(updated.documentsReceived ? 'تأكيد استلام المستندات ✓' : 'إلغاء استلام المستندات');
    }
    if (prev && Boolean(prev.paymentReceived) !== Boolean(updated.paymentReceived)) {
      changes.push(updated.paymentReceived ? 'تأكيد استلام الدفعة المالية وإصدار العضوية ✓' : 'إلغاء تأكيد السداد');
    }
    if (prev && Boolean(prev.paymentApprovedByAdmin) !== Boolean(updated.paymentApprovedByAdmin)) {
      changes.push(
        updated.paymentApprovedByAdmin
          ? 'اعتماد سداد وزارة الحج من الإدارة ✓'
          : 'إلغاء اعتماد سداد وزارة الحج'
      );
    }
    if (prev && Number(prev.paidAmount || 0) !== Number(updated.paidAmount || 0)) {
      changes.push(
        `تعديل المبلغ المسدد من (${Number(prev.paidAmount || 0).toLocaleString('ar-SA')} ر.س) إلى (${Number(updated.paidAmount || 0).toLocaleString('ar-SA')} ر.س)`
      );
    }
    if (prev) {
      const prevInst = prev.paymentInstallments || [];
      const nextInst = updated.paymentInstallments || [];
      if (nextInst.length > prevInst.length) {
        const added = nextInst[nextInst.length - 1];
        changes.push(`إضافة دفعة مالية جديدة (${added?.amount || 0} ر.س)`);
      } else if (nextInst.length < prevInst.length) {
        changes.push('حذف دفعة مالية مسجلة');
      } else if (JSON.stringify(prevInst) !== JSON.stringify(nextInst)) {
        changes.push('تعديل بيانات دفعة مالية مسجلة');
      }
    }
    if (prev && Boolean(prev.isDeleted) !== Boolean(updated.isDeleted)) {
      changes.push(updated.isDeleted ? 'نقل سجل الحجز/الحاج إلى سلة المحذوفات' : 'استعادة سجل الحاج من المحذوفات');
    }
    if (prev && (prev.selectedPackage || '') !== (updated.selectedPackage || '')) {
      changes.push(`تعديل الباقة إلى (${updated.selectedPackage || 'التسجيل العام'})`);
    }
    if (prev && prev.transport !== updated.transport) {
      changes.push(`تعديل المواصلات إلى (${updated.transport})`);
    }
    if (prev && prev.hajjType !== updated.hajjType) {
      changes.push(`تعديل نوع النسك إلى (${updated.hajjType})`);
    }
    if (
      prev &&
      (`${prev.firstName} ${prev.secondName} ${prev.thirdName} ${prev.lastName}` !==
        `${updated.firstName} ${updated.secondName} ${updated.thirdName} ${updated.lastName}` ||
        prev.nationalId !== updated.nationalId ||
        prev.mobile !== updated.mobile)
    ) {
      changes.push('تعديل البيانات الشخصية/الهوية/الجوال');
    }
    if (prev && ((prev.roomNumberMakkah || prev.roomNumber || '') !== (updated.roomNumberMakkah || updated.roomNumber || ''))) {
      changes.push(`سكن مكة: ${updated.roomNumberMakkah || updated.roomNumber || 'غير محدد'}`);
    }
    if (prev && ((prev.roomNumberMadinah || '') !== (updated.roomNumberMadinah || ''))) {
      changes.push(`سكن المدينة: ${updated.roomNumberMadinah || 'غير محدد'}`);
    }
    if (prev && ((prev.roomNumberMina || '') !== (updated.roomNumberMina || ''))) {
      changes.push(`تسكين منى: ${updated.roomNumberMina || 'غير محدد'}`);
    }
    if (prev && (prev.busNumber || '') !== (updated.busNumber || '')) {
      changes.push(`تخصيص الباص: ${updated.busNumber || 'غير مخصص'}`);
    }
    if (prev && prev.busSeat !== updated.busSeat) {
      changes.push(`مقعد الباص/الرحلة: ${updated.busSeat || 'غير محدد'}`);
    }
    if (
      prev &&
      ((prev.flightNumberOutbound || '') !== (updated.flightNumberOutbound || '') ||
        (prev.flightNumberReturn || '') !== (updated.flightNumberReturn || '') ||
        (prev.flightTicketNumber || '') !== (updated.flightTicketNumber || ''))
    ) {
      changes.push(`تحديث بيانات رحلة الطيران (${updated.flightNumberOutbound || '—'} / ${updated.flightNumberReturn || '—'})`);
    }

    const rejectionSummary =
      updated.status === 'مرفوض' && (updated.rejectionReason || updated.statusNotes)
        ? ` | سبب الرفض: ${updated.rejectionReason || updated.statusNotes}`
        : '';

    const isFinancialChange = changes.some(
      (c) => c.includes('المالية') || c.includes('المبلغ') || c.includes('دفعة') || c.includes('السداد') || c.includes('سداد')
    );
    const isDestructiveChange =
      Boolean(updated.isDeleted && !prev?.isDeleted) ||
      updated.status === 'محذوف' ||
      changes.some((c) => c.includes('حذف'));

    await recordActivityLog({
      ...getActorMeta(),
      category: isFinancialChange ? 'المالية والإيصالات' : 'إدارة الحجاج',
      severity: isDestructiveChange ? 'warning' : 'info',
      action: changes.length > 0 ? changes.join(' + ') : 'تحديث بيانات وطلب حاج مسجل',
      target: `الحاج: ${updated.firstName} ${updated.lastName} (${updated.nationalId})`,
      details: `الحالة: ${updated.status}${rejectionSummary} | الباقة: ${updated.selectedPackage || 'التسجيل العام'} | سكن مكة: ${updated.roomNumberMakkah || updated.roomNumber || '—'} | سكن المدينة: ${updated.roomNumberMadinah || '—'} | تسكين منى: ${updated.roomNumberMina || '—'} | الباص: ${updated.busNumber || '—'} | الطيران: ${updated.flightNumberOutbound || '—'}`,
    });

    // Cross-department sync: record chronological event in the unified Pilgrim Journey File automatically
    const journeyCategory = isFinancialChange
      ? 'finance'
      : changes.some((c) => c.includes('الباص') || c.includes('الطيران') || c.includes('مقعد'))
      ? 'transport'
      : changes.some((c) => c.includes('سكن') || c.includes('تسكين'))
      ? 'housing'
      : changes.some((c) => c.includes('الحالة') || c.includes('الباقة'))
      ? 'booking'
      : 'system';

    const actor = getActorMeta();
    void appendPilgrimJourneyTimelineEvent({
      pilgrim: updated,
      category: journeyCategory,
      title: changes.length > 0 ? changes.join(' + ') : 'تحديث بيانات الحاج من أقسام النظام',
      details: `الباقة: ${updated.selectedPackage || 'التسجيل العام'} | الباص: ${updated.busNumber || '—'} | سكن مكة: ${updated.roomNumberMakkah || updated.roomNumber || '—'}`,
      actorName: actor.adminName,
      actorRole: actor.userRole,
    });

    // Automated event-driven pilgrim notifications (اعتماد الحجز، التذكرة، الطيران، الحافلة، السكن، التجمع، استكمال البيانات)
    const autoNotificationDrafts = detectAutomatedPilgrimNotifications(prev, updated);
    if (autoNotificationDrafts.length > 0) {
      void dispatchAutomatedNotificationsForPilgrim(updated, autoNotificationDrafts);
    }
  };

  const handleDeletePilgrim = async (id: string) => {
    await deleteAdminPilgrimApi(id, { permanent: true });
    setPilgrims((prev) => prev.filter((p) => p.id !== id));
  };

  const handleAddPackage = async (pkg: HajjPackage): Promise<boolean> => {
    const pkgSeasonId = normalizeSeasonId(pkg.seasonId || pkg.seasonYear || activeSeasonId);
    const enrichedPkg: HajjPackage = {
      ...pkg,
      seasonId: pkgSeasonId,
      seasonYear: extractHijriYear(pkg.seasonYear || pkgSeasonId),
    };
    try {
      const saved = await createPackageApi(enrichedPkg);
      setPackages((prev) => [saved, ...prev.filter((p) => p.id !== saved.id)]);
      linkEntityToSeason({
        seasonIdOrYear: pkgSeasonId,
        entityType: 'package',
        entityId: saved.id,
        note: `إضافة باقة: ${saved.title}`,
        actorName: getActorMeta().adminName,
      }).catch(() => {});
      return true;
    } catch {
      return false;
    }
  };

  const handleUpdatePackage = async (updated: HajjPackage): Promise<boolean> => {
    const prev = packages.find((p) => p.id === updated.id);
    const pkgSeasonId = normalizeSeasonId(updated.seasonId || updated.seasonYear || activeSeasonId);
    const enrichedPkg: HajjPackage = {
      ...updated,
      seasonId: pkgSeasonId,
      seasonYear: extractHijriYear(updated.seasonYear || pkgSeasonId),
    };
    try {
      const saved = await updatePackageApi(enrichedPkg.id, enrichedPkg);
      setPackages((list) => list.map((p) => (p.id === saved.id ? saved : p)));
      if (prev?.image && enrichedPkg.image && prev.image !== enrichedPkg.image) {
        const { unlinkAndCleanupMediaIfUnused } = await import('./lib/mediaManager');
        unlinkAndCleanupMediaIfUnused(prev.mediaAssetId || prev.image, `packages/${enrichedPkg.id}`, pkgSeasonId).catch(() => {});
      }
      linkEntityToSeason({
        seasonIdOrYear: pkgSeasonId,
        entityType: 'package',
        entityId: enrichedPkg.id,
        note: `تحديث باقة: ${enrichedPkg.title}`,
        actorName: getActorMeta().adminName,
      }).catch(() => {});
      return true;
    } catch {
      return false;
    }
  };

  const handleDeletePackage = async (id: string): Promise<boolean> => {
    const pkg = packages.find((p) => p.id === id);
    try {
      await deletePackageApi(id);
      setPackages((prev) => prev.filter((p) => p.id !== id));
      const pkgSeasonId = normalizeSeasonId(pkg?.seasonId || pkg?.seasonYear || activeSeasonId);
      if (pkg?.image) {
        const { unlinkAndCleanupMediaIfUnused } = await import('./lib/mediaManager');
        unlinkAndCleanupMediaIfUnused(pkg.mediaAssetId || pkg.image, `packages/${id}`, pkgSeasonId).catch(() => {});
      }
      unlinkEntityFromSeason({
        seasonIdOrYear: pkgSeasonId,
        entityType: 'package',
        entityId: id,
        note: `حذف باقة: ${pkg?.title || id}`,
        actorName: getActorMeta().adminName,
      }).catch(() => {});
      return true;
    } catch {
      return false;
    }
  };

  const handleAddAnnouncement = async (ann: Announcement): Promise<boolean> => {
    const annSeasonId = normalizeSeasonId(ann.seasonId || ann.seasonYear || activeSeasonId);
    const enrichedAnn: Announcement = {
      ...ann,
      seasonId: annSeasonId,
      seasonYear: extractHijriYear(ann.seasonYear || annSeasonId),
    };
    try {
      const saved = await createAnnouncementApi(enrichedAnn);
      setAnnouncements((prev) => [saved, ...prev.filter((a) => a.id !== saved.id)]);
      linkEntityToSeason({
        seasonIdOrYear: annSeasonId,
        entityType: 'announcement',
        entityId: saved.id,
        note: `نشر تعميم: ${saved.title}`,
        actorName: getActorMeta().adminName,
      }).catch(() => {});
      return true;
    } catch {
      return false;
    }
  };

  const handleUpdateAnnouncement = async (updated: Announcement): Promise<boolean> => {
    const prev = announcements.find((a) => a.id === updated.id);
    const annSeasonId = normalizeSeasonId(updated.seasonId || updated.seasonYear || activeSeasonId);
    const enrichedAnn: Announcement = {
      ...updated,
      seasonId: annSeasonId,
      seasonYear: extractHijriYear(updated.seasonYear || annSeasonId),
    };
    try {
      const saved = await updateAnnouncementApi(enrichedAnn.id, enrichedAnn);
      setAnnouncements((list) => list.map((a) => (a.id === saved.id ? saved : a)));
      if (prev?.imageUrl && prev.imageUrl !== enrichedAnn.imageUrl) {
        const { unlinkAndCleanupMediaIfUnused } = await import('./lib/mediaManager');
        unlinkAndCleanupMediaIfUnused(prev.imageAssetId || prev.imageUrl, `announcements/${enrichedAnn.id}`, annSeasonId).catch(() => {});
      }
      if (prev?.videoUrl && prev.videoUrl !== enrichedAnn.videoUrl) {
        const { unlinkAndCleanupMediaIfUnused } = await import('./lib/mediaManager');
        unlinkAndCleanupMediaIfUnused(prev.videoAssetId || prev.videoUrl, `announcements/${enrichedAnn.id}`, annSeasonId).catch(() => {});
      }
      return true;
    } catch {
      return false;
    }
  };

  const handleDeleteAnnouncement = async (id: string): Promise<boolean> => {
    const ann = announcements.find((a) => a.id === id);
    try {
      await deleteAnnouncementApi(id);
      setAnnouncements((prev) => prev.filter((a) => a.id !== id));
      const annSeasonId = normalizeSeasonId(ann?.seasonId || ann?.seasonYear || activeSeasonId);
      if (ann?.imageUrl || ann?.videoUrl) {
        const { unlinkAndCleanupMediaIfUnused } = await import('./lib/mediaManager');
        if (ann.imageUrl) unlinkAndCleanupMediaIfUnused(ann.imageAssetId || ann.imageUrl, `announcements/${id}`, annSeasonId).catch(() => {});
        if (ann.videoUrl) unlinkAndCleanupMediaIfUnused(ann.videoAssetId || ann.videoUrl, `announcements/${id}`, annSeasonId).catch(() => {});
      }
      unlinkEntityFromSeason({
        seasonIdOrYear: annSeasonId,
        entityType: 'announcement',
        entityId: id,
        note: `حذف تعميم: ${ann?.title || id}`,
        actorName: getActorMeta().adminName,
      }).catch(() => {});
      return true;
    } catch {
      return false;
    }
  };

  const handleAddAdminUser = async (user: AdminUser) => {
    const saved = await createStaffUserApi(user);
    setAdminUsers((prev) => [saved, ...prev.filter((u) => u.id !== saved.id)]);
  };

  const handleUpdateAdminUser = async (updated: AdminUser) => {
    const saved = await updateStaffUserApi(updated.id, updated);
    setAdminUsers((prev) => {
      const exists = prev.some((u) => u.id === saved.id);
      if (!exists) return [saved, ...prev];
      return prev.map((u) => (u.id === saved.id ? saved : u));
    });
  };

  const handleDeleteAdminUser = async (id: string) => {
    await deleteStaffUserApi(id);
    setAdminUsers((prev) => prev.filter((u) => u.id !== id));
  };

  const handleUpdateSettings = async (settings: CampaignSettings): Promise<boolean> => {
    try {
      const saved = await updateCampaignSettingsApi(settings);
      setCampaignSettings(saved || settings);
      return true;
    } catch {
      return false;
    }
  };

  const handleAuthGateSuccess = (
    user: AdminUser,
    method: AdminAuthMethod
  ) => {
    if (
      method === 'google' ||
      method === 'google_2fa' ||
      user.isSuperAdminOwner ||
      isSuperAdminGoogleEmail(user.email || user.username)
    ) {
      superAdmin2faVerifiedRef.current = true;
    }
    setPendingSuperAdmin2FA(null);
    setAuthGateNotice('');
    setCurrentAdminUser(user);
    setAdminLoggedIn(true);
  };

  const handleCancelPendingSuperAdmin2FA = async () => {
    superAdmin2faVerifiedRef.current = false;
    setPendingSuperAdmin2FA(null);
    try {
      await auth.signOut();
    } catch {
      // ignore
    }
  };

  const handleAdminLogout = async () => {
    if (currentAdminUser) {
      await recordActivityLog({
        ...getActorMeta(),
        category: 'تسجيل دخول / خروج',
        action: 'تسجيل خروج من الحساب (القائمة الرئيسية)',
        target: `${currentAdminUser.fullName} (${currentAdminUser.username})`,
      });
    }
    superAdmin2faVerifiedRef.current = false;
    setPendingSuperAdmin2FA(null);
    try {
      const storedToken =
        typeof window !== 'undefined'
          ? window.localStorage.getItem('qaem_admin_session_token') || ''
          : '';
      if (storedToken) {
        await fetch(resolveApiUrl('/api/auth/staff/logout'), {
          method: 'POST',
          headers: { Authorization: `Bearer ${storedToken}` },
        }).catch(() => {});
        window.localStorage.removeItem('qaem_admin_session_token');
      }
      await auth.signOut();
    } catch (e) {
      console.error('Logout error:', e);
    }
    // Clear sensitive admin session states immediately
    setFeedback([]);
    setAdminLoggedIn(false);
    setCurrentAdminUser(null);
    setAdminSubTab('dashboard');
    setCurrentView('home');
    // Replace history state so pressing Back cannot re-enter protected admin pages
    window.history.replaceState({ appView: 'home', loggedOut: true }, '', window.location.pathname);
  };

  const pilgrimStatsBreakdown = useMemo(
    () => calculatePilgrimStatsBreakdown(pilgrims, campaignSettings),
    [pilgrims, campaignSettings]
  );

  if (loading) {
    return (
      <div className="min-h-screen bg-[#F1F5F9] dark:bg-slate-950 flex items-center justify-center transition-colors duration-200">
        <div className="w-12 h-12 border-4 border-amber-600 dark:border-amber-500 border-t-transparent rounded-full animate-spin"></div>
      </div>
    );
  }

  return (
    <div className="min-h-screen w-full max-w-[100vw] overflow-x-clip bg-[#F1F5F9] dark:bg-slate-950 text-[#0F172A] dark:text-slate-100 flex flex-col selection:bg-amber-500 selection:text-slate-950 transition-colors duration-200">
      {mapsQuotaExceeded && (
        <div
          dir="ltr"
          className="bg-amber-50 border-b border-amber-300 text-amber-950 px-4 py-2.5 text-xs md:text-sm text-center sticky top-0 z-50 shadow-sm"
        >
          <span>
            Google Maps Platform quota reached. If you are the app owner, visit{' '}
            <a
              href="https://developers.google.com/maps/ai/ai-studio?utm_campaign=gmp_mcp_codeassist_v1_aistudio#quota_exceeded_errors"
              target="_blank"
              rel="noopener noreferrer"
              className="underline font-semibold text-amber-950 hover:text-amber-800"
            >
              maps developer site
            </a>{' '}
            for instructions to update your account.
          </span>
        </div>
      )}
      <Navbar
        currentView={currentView}
        setCurrentView={setCurrentView}
        adminLoggedIn={adminLoggedIn}
        currentAdminUser={currentAdminUser}
        campaignSettings={campaignSettings}
        packages={packages}
        guideSubTab={guideSubTab}
        onSelectGuideSubTab={(tab) => setGuideSubTab(tab)}
        adminSubTab={adminSubTab}
        onSelectAdminSubTab={(tab) => setAdminSubTab(tab)}
        highlightedPackageId={highlightedPackageId}
        onSelectPackageHighlight={(pkgId) => setHighlightedPackageId(pkgId)}
        onLogout={handleAdminLogout}
        theme={theme}
        onToggleTheme={handleToggleTheme}
      />

      {(syncState.status === 'offline' || (syncState.status === 'error' && syncState.lastError)) && (
        <div
          dir="rtl"
          className={`px-4 py-2 text-xs font-bold flex items-center justify-center gap-2 border-b ${
            syncState.status === 'offline'
              ? 'bg-amber-50 dark:bg-amber-500/15 border-amber-300 dark:border-amber-500/30 text-amber-900 dark:text-amber-300'
              : 'bg-rose-50 dark:bg-rose-500/15 border-rose-300 dark:border-rose-500/30 text-rose-900 dark:text-rose-300'
          }`}
        >
          {syncState.status === 'offline' ? (
            <>
              <WifiOff className="w-4 h-4 shrink-0" />
              <span>الاتصال بالإنترنت متوقف حالياً — يتم عرض البيانات المخبأة ولن تُحفظ التعديلات على السحابة حتى عودة الاتصال.</span>
            </>
          ) : (
            <>
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{syncState.lastError}</span>
            </>
          )}
        </div>
      )}

      <main className="flex-1">
        {currentView === 'home' && (
          <Home
            setCurrentView={setCurrentView}
            pilgrimCount={pilgrimStatsBreakdown.totalPilgrims}
            pilgrims={pilgrims}
            announcements={announcements}
            packages={packages}
            campaignSettings={campaignSettings}
            onSelectPackageForRegistration={(pkgTitle) => setSelectedPackageForReg(pkgTitle)}
          />
        )}
        <Suspense
          fallback={
            <div className="min-h-[60vh] flex flex-col items-center justify-center gap-3 px-4" dir="rtl">
              <div className="w-10 h-10 border-4 border-amber-600 dark:border-amber-500 border-t-transparent rounded-full animate-spin" />
              <p className="text-xs font-bold text-slate-600 dark:text-slate-400">جاري تحميل القسم...</p>
            </div>
          }
        >
          {currentView === 'register' && (
            <RegistrationForm
              onAddPilgrim={handlePublicRegisterPilgrim}
              onSuccessNavigate={() => setCurrentView('portal')}
              selectedPackage={selectedPackageForReg}
              onSelectPackage={(pkgTitle) => setSelectedPackageForReg(pkgTitle)}
              onNavigateToPackages={() => setCurrentView('packages')}
              packages={packages}
              campaignSettings={campaignSettings}
              pilgrims={pilgrims}
              dynamicForms={dynamicForms}
            />
          )}
          {currentView === 'portal' && (
            <PilgrimPortal
              pilgrims={pilgrims}
              packages={packages}
              announcements={announcements}
              campaignSettings={campaignSettings}
            />
          )}
          {currentView === 'packages' && (
            <PackagesView
              setCurrentView={setCurrentView}
              packages={packages}
              pilgrims={pilgrims}
              onSelectPackageForRegistration={(pkgTitle) => setSelectedPackageForReg(pkgTitle)}
              externalHighlightedPkgId={highlightedPackageId}
            />
          )}
          {currentView === 'guide' && (
            <GuideView
              campaignSettings={campaignSettings}
              initialTab={guideSubTab}
              onNavigateToPortal={() => setCurrentView('portal')}
            />
          )}
          {currentView === 'ai-advisor' && (
            <AiAdvisor
              announcements={announcements}
              packages={packages}
              pilgrims={pilgrims}
              campaignSettings={campaignSettings}
            />
          )}
          {currentView === 'contact' && <ContactView campaignSettings={campaignSettings} />}
          {currentView === 'admin' && (
            <AdminDashboard
              pilgrims={pilgrims}
              packages={packages}
              announcements={announcements}
              notifications={notifications}
              seasons={seasons}
              dynamicForms={dynamicForms}
              adminUsers={adminUsers}
              feedback={feedback}
              currentAdminUser={currentAdminUser}
              campaignSettings={campaignSettings}
              onAddPilgrim={handleAddPilgrim}
              onUpdatePilgrim={handleUpdatePilgrim}
              onDeletePilgrim={handleDeletePilgrim}
              onAddPackage={handleAddPackage}
              onUpdatePackage={handleUpdatePackage}
              onDeletePackage={handleDeletePackage}
              onAddAnnouncement={handleAddAnnouncement}
              onUpdateAnnouncement={handleUpdateAnnouncement}
              onDeleteAnnouncement={handleDeleteAnnouncement}
              onAddAdminUser={handleAddAdminUser}
              onUpdateAdminUser={handleUpdateAdminUser}
              onDeleteAdminUser={handleDeleteAdminUser}
              onUpdateCampaignSettings={handleUpdateSettings}
              adminLoggedIn={adminLoggedIn}
              setAdminLoggedIn={setAdminLoggedIn}
              setCurrentAdminUser={setCurrentAdminUser}
              pendingSuperAdmin2FA={pendingSuperAdmin2FA}
              authGateNotice={authGateNotice}
              onClearAuthGateNotice={() => setAuthGateNotice('')}
              onCancelPendingSuperAdmin2FA={handleCancelPendingSuperAdmin2FA}
              onAuthGateSuccess={handleAuthGateSuccess}
              externalActiveTab={adminSubTab}
              onActiveTabChange={(tab) => setAdminSubTab(tab)}
              onRefreshData={refreshAllData}
            />
          )}
        </Suspense>

        <PWAInstallButton variant="floating" />
      </main>

      {/* Public Footer - Hidden inside the Admin Dashboard to keep admin workspace clean */}
      {currentView !== 'admin' && (
        <Footer setCurrentView={setCurrentView} campaignSettings={campaignSettings} />
      )}
    </div>
  );
}
