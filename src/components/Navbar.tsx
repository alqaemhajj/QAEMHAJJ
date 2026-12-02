import React, { useState, useEffect, useRef } from 'react';
import {
  Menu,
  X,
  Shield,
  Phone,
  UserCheck,
  Users,
  Calendar,
  BookOpen,
  Sparkles,
  Home as HomeIcon,
  Package,
  Share2,
  ChevronDown,
  Bus,
  Plane,
  Hotel,
  HeartPulse,
  CreditCard,
  Settings,
  BarChart3,
  Megaphone,
  Compass,
  CheckSquare,
  FileText,
  UserPlus,
  Lock,
  LogOut,
  Bell,
  Sun,
  Moon,
  LogIn,
  Info,
} from 'lucide-react';
import { CampaignSettings, HajjPackage, AdminUser } from '../types';
import { PWAInstallButton } from './pwa/PWAInstallButton';
import { isGeneralAdminUser, isSuperAdminUser, canPerformOperation, normalizeOfficialRole } from '../utils/rbac';
import { useOnlinePresence } from '../utils/presence';
import { getActiveSocialLinks, SocialPlatformIcon } from './common/SocialMediaConfig';
import { SharePortalModal } from './common/SharePortalModal';

export type GuideTabId = 'all' | 'day1' | 'day2' | 'day3' | 'day4' | 'day5' | 'checklist';

interface SubMenuItem {
  id: string;
  label: string;
  subtitle?: string;
  icon: React.ComponentType<{ className?: string }>;
  isActive: boolean;
  onSelect: () => void;
}

interface MainMenuItem {
  id: string;
  label: string;
  subtitle: string;
  icon: React.ComponentType<{ className?: string }>;
  isActive: boolean;
  onMainSelect: () => void;
  subItems?: SubMenuItem[];
}

interface NavbarProps {
  currentView: string;
  setCurrentView: (view: string) => void;
  onSelectAbout?: () => void;
  adminLoggedIn: boolean;
  currentAdminUser?: AdminUser | null;
  campaignSettings: CampaignSettings;
  packages?: HajjPackage[];
  guideSubTab?: GuideTabId;
  onSelectGuideSubTab?: (tab: GuideTabId) => void;
  adminSubTab?: string;
  onSelectAdminSubTab?: (tab: string) => void;
  highlightedPackageId?: string | null;
  onSelectPackageHighlight?: (pkgId: string | null) => void;
  onLogout?: () => Promise<void> | void;
  theme?: 'dark' | 'light';
  onToggleTheme?: () => void;
}

export const Navbar: React.FC<NavbarProps> = ({
  currentView,
  setCurrentView,
  onSelectAbout,
  adminLoggedIn,
  currentAdminUser,
  campaignSettings,
  packages = [],
  guideSubTab = 'all',
  onSelectGuideSubTab,
  adminSubTab = 'dashboard',
  onSelectAdminSubTab,
  highlightedPackageId = null,
  onSelectPackageHighlight,
  onLogout,
  theme = 'dark',
  onToggleTheme,
}) => {
  const [isScrolled, setIsScrolled] = useState(false);
  const [isAboutActive, setIsAboutActive] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [expandedMobileMenuId, setExpandedMobileMenuId] = useState<string | null>(null);
  const [showAuthMenu, setShowAuthMenu] = useState(false);
  const [showShareModal, setShowShareModal] = useState(false);
  const [showLogoutConfirmModal, setShowLogoutConfirmModal] = useState(false);
  const [isLoggingOut, setIsLoggingOut] = useState(false);

  const { activeAdmins } = useOnlinePresence(adminLoggedIn, currentAdminUser);
  const authMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onScroll = () => {
      setIsScrolled(window.scrollY > 14);
    };
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  useEffect(() => {
    if (currentView !== 'home') {
      setIsAboutActive(false);
    }
  }, [currentView]);

  useEffect(() => {
    if (mobileMenuOpen) {
      const prevOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      return () => {
        document.body.style.overflow = prevOverflow;
      };
    } else {
      document.body.style.overflow = '';
    }
  }, [mobileMenuOpen]);

  useEffect(() => {
    if (mobileMenuOpen) {
      if (['packages', 'portal', 'guide', 'admin'].includes(currentView)) {
        setExpandedMobileMenuId(currentView);
      } else {
        setExpandedMobileMenuId(null);
      }
    }
  }, [mobileMenuOpen, currentView]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (showLogoutConfirmModal) {
          setShowLogoutConfirmModal(false);
          return;
        }
        setMobileMenuOpen(false);
        setShowAuthMenu(false);
      }
    };
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (authMenuRef.current && !authMenuRef.current.contains(target)) {
        setShowAuthMenu(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [showLogoutConfirmModal]);

  const handleConfirmLogout = async () => {
    if (isLoggingOut) return;
    setIsLoggingOut(true);
    try {
      await onLogout?.();
    } finally {
      setIsLoggingOut(false);
      setShowLogoutConfirmModal(false);
      setMobileMenuOpen(false);
      setShowAuthMenu(false);
    }
  };

  const handleShareSite = () => {
    setMobileMenuOpen(false);
    setShowAuthMenu(false);
    setShowShareModal(true);
  };

  const handleGoHome = () => {
    setIsAboutActive(false);
    setCurrentView('home');
  };

  const handleGoAbout = () => {
    setIsAboutActive(true);
    setMobileMenuOpen(false);
    setShowAuthMenu(false);
    if (onSelectAbout) {
      onSelectAbout();
    } else {
      setCurrentView('home');
      window.setTimeout(() => {
        document.getElementById('about-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 100);
    }
  };

  const brandName = campaignSettings.siteTexts?.brandName || 'قافلة القائم';
  const brandSubtitle = campaignSettings.siteTexts?.brandSubtitle || 'للحج والعمرة والزيارة';
  const activeSocialLinks = getActiveSocialLinks(campaignSettings.socialAccounts);

  // Desktop 5 primary links strictly matching user specification
  const desktopLinks = [
    {
      id: 'home',
      label: 'الرئيسية',
      isActive: currentView === 'home' && !isAboutActive,
      onClick: handleGoHome,
    },
    {
      id: 'packages',
      label: 'الباقات والرحلات',
      isActive: currentView === 'packages',
      onClick: () => {
        setIsAboutActive(false);
        onSelectPackageHighlight?.(null);
        setCurrentView('packages');
      },
    },
    {
      id: 'guide',
      label: 'مناسك الحج',
      isActive: currentView === 'guide',
      onClick: () => {
        setIsAboutActive(false);
        onSelectGuideSubTab?.('all');
        setCurrentView('guide');
      },
    },
    {
      id: 'about',
      label: 'من نحن',
      isActive: currentView === 'home' && isAboutActive,
      onClick: handleGoAbout,
    },
    {
      id: 'contact',
      label: 'تواصل معنا',
      isActive: currentView === 'contact',
      onClick: () => {
        setIsAboutActive(false);
        setCurrentView('contact');
      },
    },
  ];

  // Role-based Admin sub-items for Mobile Drawer
  const roleTemplates = campaignSettings.rolePermissionTemplates;
  const isMasterAdmin = isGeneralAdminUser(currentAdminUser);
  const canManagePilgrims = Boolean(
    isMasterAdmin ||
      canPerformOperation(currentAdminUser, 'pilgrims', 'view', roleTemplates) ||
      canPerformOperation(currentAdminUser, 'housing_transport', 'view', roleTemplates) ||
      currentAdminUser?.permissions?.managePilgrims
  );
  const canManageReligious = Boolean(
    isMasterAdmin ||
      canPerformOperation(currentAdminUser, 'religious', 'view', roleTemplates) ||
      currentAdminUser?.permissions?.manageReligiousGuide ||
      normalizeOfficialRole(currentAdminUser?.role) === 'الإشراف الديني'
  );
  const canManageAnnouncements = Boolean(
    isMasterAdmin ||
      canPerformOperation(currentAdminUser, 'cultural', 'view', roleTemplates) ||
      currentAdminUser?.permissions?.manageAnnouncements ||
      currentAdminUser?.permissions?.manageCultural ||
      normalizeOfficialRole(currentAdminUser?.role) === 'الإشراف الثقافي'
  );
  const canManageFinance = Boolean(
    isMasterAdmin ||
      canPerformOperation(currentAdminUser, 'finance', 'view', roleTemplates) ||
      canPerformOperation(currentAdminUser, 'packages', 'view', roleTemplates) ||
      currentAdminUser?.permissions?.manageFinance ||
      currentAdminUser?.permissions?.managePackages ||
      normalizeOfficialRole(currentAdminUser?.role) === 'الإشراف المالي'
  );

  const adminSubItems: SubMenuItem[] = [];
  if (adminLoggedIn) {
    adminSubItems.push({
      id: 'admin-dashboard',
      label: 'لوحة البيانات والإحصائيات',
      subtitle: 'الملخص العام والمؤشرات المباشرة',
      icon: BarChart3,
      isActive: currentView === 'admin' && adminSubTab === 'dashboard',
      onSelect: () => {
        onSelectAdminSubTab?.('dashboard');
        setCurrentView('admin');
      },
    });
    if (canManagePilgrims) {
      adminSubItems.push(
        {
          id: 'admin-pilgrims',
          label: 'سجل الحجاج',
          subtitle: 'كشف الحجاج المعتمدين والمستبعدين',
          icon: FileText,
          isActive: currentView === 'admin' && (adminSubTab === 'pilgrims' || adminSubTab === 'excluded'),
          onSelect: () => {
            onSelectAdminSubTab?.('pilgrims');
            setCurrentView('admin');
          },
        },
        {
          id: 'admin-buses',
          label: 'رحلات الحافلات',
          subtitle: 'إركاب الباصات وتوزيع المقاعد',
          icon: Bus,
          isActive: currentView === 'admin' && adminSubTab === 'busBoarding',
          onSelect: () => {
            onSelectAdminSubTab?.('busBoarding');
            setCurrentView('admin');
          },
        },
        {
          id: 'admin-flights',
          label: 'رحلات الطيران',
          subtitle: 'تذاكر السفر الجوي وأرقام الرحلات',
          icon: Plane,
          isActive: currentView === 'admin' && adminSubTab === 'flightsList',
          onSelect: () => {
            onSelectAdminSubTab?.('flightsList');
            setCurrentView('admin');
          },
        },
        {
          id: 'admin-housing',
          label: 'السكن والفنادق',
          subtitle: 'تسكين مكة والمدينة ومخيمات منى',
          icon: Hotel,
          isActive: currentView === 'admin' && adminSubTab === 'housingList',
          onSelect: () => {
            onSelectAdminSubTab?.('housingList');
            setCurrentView('admin');
          },
        },
        {
          id: 'admin-health',
          label: 'الحالات الصحية',
          subtitle: 'الرعاية الطبية والاحتياجات الخاصة',
          icon: HeartPulse,
          isActive: currentView === 'admin' && adminSubTab === 'healthList',
          onSelect: () => {
            onSelectAdminSubTab?.('healthList');
            setCurrentView('admin');
          },
        }
      );
    }
    if (canManageReligious) {
      adminSubItems.push({
        id: 'admin-manasik-guide',
        label: 'إدارة دليل المناسك',
        subtitle: 'المراحل، المناسك التفاعلية، الأدعية والتنبيهات',
        icon: BookOpen,
        isActive: currentView === 'admin' && (adminSubTab === 'manasikGuide' || adminSubTab === 'hajjTimeline'),
        onSelect: () => {
          onSelectAdminSubTab?.('manasikGuide');
          setCurrentView('admin');
        },
      });
    }
    if (canManageAnnouncements || isMasterAdmin) {
      adminSubItems.push(
        {
          id: 'admin-announcements',
          label: 'الإعلانات والدروس',
          subtitle: 'المستجدات والمرئيات وبث يوتيوب',
          icon: Megaphone,
          isActive: currentView === 'admin' && adminSubTab === 'announcements',
          onSelect: () => {
            onSelectAdminSubTab?.('announcements');
            setCurrentView('admin');
          },
        },
        {
          id: 'admin-notifications',
          label: 'إدارة الإشعارات',
          subtitle: 'بث الرسائل الفورية والمجدولة للحجاج',
          icon: Bell,
          isActive: currentView === 'admin' && adminSubTab === 'notifications',
          onSelect: () => {
            onSelectAdminSubTab?.('notifications');
            setCurrentView('admin');
          },
        }
      );
    }
    if (canManageFinance) {
      adminSubItems.push({
        id: 'admin-finance',
        label: 'الإدارة المالية والباقات',
        subtitle: 'كشف المدفوعات وإدارة الباقات',
        icon: CreditCard,
        isActive: currentView === 'admin' && (adminSubTab === 'paymentsList' || adminSubTab === 'packages'),
        onSelect: () => {
          onSelectAdminSubTab?.('paymentsList');
          setCurrentView('admin');
        },
      });
    }
    adminSubItems.push({
      id: 'admin-settings',
      label: 'إعدادات القافلة',
      subtitle: isSuperAdminUser(currentAdminUser) ? 'الإعدادات والمشرفون وسجل التدقيق' : 'إعدادات القافلة والتواصل',
      icon: Settings,
      isActive: currentView === 'admin' && (adminSubTab === 'settings' || adminSubTab === 'staff' || adminSubTab === 'activityLog'),
      onSelect: () => {
        onSelectAdminSubTab?.('settings');
        setCurrentView('admin');
      },
    });
  }

  const packageSubItems: SubMenuItem[] = [
    {
      id: 'pkg-all',
      label: 'جميع باقات الحج والعمرة',
      subtitle: 'استعراض كافة الباقات والأسعار المتاحة',
      icon: Package,
      isActive: currentView === 'packages' && !highlightedPackageId,
      onSelect: () => {
        onSelectPackageHighlight?.(null);
        setCurrentView('packages');
      },
    },
    ...packages
      .filter((pkg) => pkg.showOnHomepage !== false)
      .slice(0, 4)
      .map((pkg) => {
        const isAir = (pkg.transport || '').includes('طيران') || (pkg.title || '').includes('طيران');
        return {
          id: `pkg-${pkg.id}`,
          label: pkg.title,
          subtitle: `${pkg.price} · ${pkg.transport}`,
          icon: isAir ? Plane : Bus,
          isActive: currentView === 'packages' && highlightedPackageId === pkg.id,
          onSelect: () => {
            onSelectPackageHighlight?.(pkg.id);
            setCurrentView('packages');
          },
        };
      }),
    {
      id: 'pkg-register',
      label: 'التسجيل والالتحاق بالقافلة',
      subtitle: 'تعبئة استمارة التسجيل الإلكتروني',
      icon: UserPlus,
      isActive: currentView === 'register',
      onSelect: () => setCurrentView('register'),
    },
  ];

  const guideSubItems: SubMenuItem[] = [
    {
      id: 'guide-all',
      label: 'جميع المراحل (الدليل المرجعي)',
      subtitle: 'تصفح مراحل الحج والأدعية وتوجيهات القافلة',
      icon: BookOpen,
      isActive: currentView === 'guide' && guideSubTab === 'all',
      onSelect: () => {
        onSelectGuideSubTab?.('all');
        setCurrentView('guide');
      },
    },
    {
      id: 'guide-day1',
      label: '8 ذو الحجة — يوم التروية',
      icon: Calendar,
      isActive: currentView === 'guide' && guideSubTab === 'day1',
      onSelect: () => {
        onSelectGuideSubTab?.('day1');
        setCurrentView('guide');
      },
    },
    {
      id: 'guide-day2',
      label: '9 ذو الحجة — يوم عرفة',
      icon: Compass,
      isActive: currentView === 'guide' && guideSubTab === 'day2',
      onSelect: () => {
        onSelectGuideSubTab?.('day2');
        setCurrentView('guide');
      },
    },
    {
      id: 'guide-day3',
      label: '10 ذو الحجة — يوم العيد',
      icon: Calendar,
      isActive: currentView === 'guide' && guideSubTab === 'day3',
      onSelect: () => {
        onSelectGuideSubTab?.('day3');
        setCurrentView('guide');
      },
    },
    {
      id: 'guide-checklist',
      label: 'حقيبة وتجهيزات الحاج',
      icon: CheckSquare,
      isActive: currentView === 'guide' && guideSubTab === 'checklist',
      onSelect: () => {
        onSelectGuideSubTab?.('checklist');
        setCurrentView('guide');
      },
    },
  ];

  const mainMenuItems: MainMenuItem[] = [
    {
      id: 'home',
      label: 'الرئيسية',
      subtitle: 'الصفحة الرئيسية ومستجدات القافلة',
      icon: HomeIcon,
      isActive: currentView === 'home' && !isAboutActive,
      onMainSelect: handleGoHome,
    },
    {
      id: 'packages',
      label: 'الباقات والرحلات',
      subtitle: 'باقات الطيران والحافلات والتسجيل',
      icon: Package,
      isActive: currentView === 'packages' || currentView === 'register',
      onMainSelect: () => {
        onSelectPackageHighlight?.(null);
        setCurrentView('packages');
      },
      subItems: packageSubItems,
    },
    {
      id: 'guide',
      label: 'مناسك الحج',
      subtitle: 'الدليل المرجعي لمناسك الحج وحقيبة الحاج',
      icon: BookOpen,
      isActive: currentView === 'guide',
      onMainSelect: () => setCurrentView('guide'),
      subItems: guideSubItems,
    },
    {
      id: 'about',
      label: 'من نحن',
      subtitle: 'رسالة قافلة القائم ومميزات خدماتنا',
      icon: Info,
      isActive: currentView === 'home' && isAboutActive,
      onMainSelect: handleGoAbout,
    },
    {
      id: 'contact',
      label: 'تواصل معنا',
      subtitle: 'أرقام الهواتف وموقع مكتب القافلة',
      icon: Phone,
      isActive: currentView === 'contact',
      onMainSelect: () => setCurrentView('contact'),
    },
    {
      id: 'portal',
      label: 'بوابة الحاج',
      subtitle: 'الاستعلام عن الطلب والسكن والمقعد',
      icon: UserCheck,
      isActive: currentView === 'portal',
      onMainSelect: () => setCurrentView('portal'),
    },
    {
      id: 'ai-advisor',
      label: 'مرشد القائم الذكي',
      subtitle: 'المساعد الرسمي المعتمد لاستفسارات الحج والعمرة',
      icon: Sparkles,
      isActive: currentView === 'ai-advisor',
      onMainSelect: () => setCurrentView('ai-advisor'),
    },
    ...(adminLoggedIn
      ? [
          {
            id: 'admin',
            label: 'لوحة التحكم',
            subtitle: 'إدارة الحجاج والعمليات التشغيلية',
            icon: Shield,
            isActive: currentView === 'admin',
            onMainSelect: () => setCurrentView('admin'),
            subItems: adminSubItems,
          },
        ]
      : []),
  ];

  return (
    <>
      <header
        className={`sticky top-0 z-50 w-full transition-all duration-300 ${
          isScrolled
            ? 'bg-white/95 dark:bg-[#0B1221]/95 backdrop-blur-xl border-b border-slate-200/90 dark:border-slate-800/90 shadow-sm'
            : 'bg-white/75 dark:bg-[#0B1221]/75 backdrop-blur-md border-b border-slate-200/50 dark:border-slate-800/50'
        }`}
      >
        <div className="max-w-7xl mx-auto px-3 sm:px-6 lg:px-8">
          <div className="flex items-center justify-between h-16 sm:h-[68px] gap-2 sm:gap-4">
            {/* ZONE 1 (RTL Visual Far Right / أقصى اليمين): Prominent Register/Login CTA + Mobile Menu */}
            <div className="flex items-center gap-1.5 sm:gap-2 shrink-0" ref={authMenuRef}>
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setShowAuthMenu((prev) => !prev)}
                  aria-expanded={showAuthMenu}
                  aria-haspopup="menu"
                  className="h-9 sm:h-10 px-3 sm:px-4 rounded-xl bg-[#D97706] hover:bg-[#B45309] dark:bg-amber-500 dark:hover:bg-amber-400 text-white dark:text-slate-950 font-bold text-xs sm:text-sm shadow-xs hover:shadow-sm transition-all flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer active:scale-[0.98]"
                >
                  {adminLoggedIn ? (
                    <>
                      <Shield className="w-4 h-4 shrink-0" />
                      <span>حسابي / الإدارة</span>
                    </>
                  ) : (
                    <>
                      <LogIn className="w-4 h-4 shrink-0" />
                      <span>التسجيل / الدخول</span>
                    </>
                  )}
                  <ChevronDown
                    className={`w-3.5 h-3.5 shrink-0 transition-transform duration-200 ${
                      showAuthMenu ? 'rotate-180' : ''
                    }`}
                  />
                </button>

                {showAuthMenu && (
                  <div
                    role="menu"
                    className="absolute right-0 top-full mt-2 w-72 max-w-[calc(100vw-1.5rem)] bg-white dark:bg-[#0F172A] border border-slate-200 dark:border-slate-800 rounded-2xl shadow-xl p-2 z-50 text-right space-y-1 animate-fadeIn"
                  >
                    {adminLoggedIn && currentAdminUser && (
                      <div className="px-3 py-2.5 mb-1 rounded-xl bg-emerald-50 dark:bg-emerald-500/10 border border-emerald-200 dark:border-emerald-500/25">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-black text-emerald-800 dark:text-emerald-300 truncate">
                            {currentAdminUser.fullName || currentAdminUser.username}
                          </span>
                          <span className="text-[10px] font-bold text-emerald-700 dark:text-emerald-400 shrink-0">
                            {activeAdmins.length} متصل
                          </span>
                        </div>
                        <span className="text-[11px] text-slate-600 dark:text-slate-400 block truncate mt-0.5">
                          {currentAdminUser.role || 'صاحب صلاحية'}
                        </span>
                      </div>
                    )}

                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowAuthMenu(false);
                        setCurrentView('register');
                      }}
                      className="w-full text-right px-3 py-2.5 rounded-xl hover:bg-amber-50 dark:hover:bg-slate-800/80 transition-colors flex items-center gap-3 cursor-pointer"
                    >
                      <div className="w-8 h-8 rounded-lg bg-amber-500/15 text-[#B45309] dark:text-amber-400 flex items-center justify-center shrink-0">
                        <UserPlus className="w-4 h-4" />
                      </div>
                      <div className="min-w-0">
                        <span className="text-xs font-bold text-slate-900 dark:text-white block">
                          تسجيل حاج جديد
                        </span>
                        <span className="text-[11px] text-slate-500 dark:text-slate-400 block">
                          تعبئة استمارة الالتحاق بالقافلة
                        </span>
                      </div>
                    </button>

                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowAuthMenu(false);
                        setCurrentView('portal');
                      }}
                      className="w-full text-right px-3 py-2.5 rounded-xl hover:bg-amber-50 dark:hover:bg-slate-800/80 transition-colors flex items-center gap-3 cursor-pointer"
                    >
                      <div className="w-8 h-8 rounded-lg bg-sky-500/15 text-sky-700 dark:text-sky-400 flex items-center justify-center shrink-0">
                        <UserCheck className="w-4 h-4" />
                      </div>
                      <div className="min-w-0">
                        <span className="text-xs font-bold text-slate-900 dark:text-white block">
                          بوابة الحاج (الدخول والاستعلام)
                        </span>
                        <span className="text-[11px] text-slate-500 dark:text-slate-400 block">
                          متابعة الطلب والسكن والحافلة برقم الهوية
                        </span>
                      </div>
                    </button>

                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowAuthMenu(false);
                        setCurrentView('ai-advisor');
                      }}
                      className="w-full text-right px-3 py-2.5 rounded-xl hover:bg-amber-50 dark:hover:bg-slate-800/80 transition-colors flex items-center gap-3 cursor-pointer"
                    >
                      <div className="w-8 h-8 rounded-lg bg-purple-500/15 text-purple-700 dark:text-purple-400 flex items-center justify-center shrink-0">
                        <Sparkles className="w-4 h-4" />
                      </div>
                      <div className="min-w-0">
                        <span className="text-xs font-bold text-slate-900 dark:text-white block">
                          مرشد القائم الذكي
                        </span>
                        <span className="text-[11px] text-slate-500 dark:text-slate-400 block">
                          الاستفسارات الفقهية والإدارية الفورية
                        </span>
                      </div>
                    </button>

                    <div className="my-1 border-t border-slate-200 dark:border-slate-800" />

                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowAuthMenu(false);
                        setCurrentView('admin');
                      }}
                      className="w-full text-right px-3 py-2.5 rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800/80 transition-colors flex items-center gap-3 cursor-pointer"
                    >
                      <div className="w-8 h-8 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 flex items-center justify-center shrink-0">
                        <Lock className="w-4 h-4" />
                      </div>
                      <div className="min-w-0">
                        <span className="text-xs font-bold text-slate-900 dark:text-white block">
                          {adminLoggedIn ? 'فتح لوحة تحكم الإدارة' : 'دخول المشرفين والإدارة'}
                        </span>
                        <span className="text-[11px] text-slate-500 dark:text-slate-400 block">
                          {adminLoggedIn ? 'إدارة الحجاج والباقات والتقارير' : 'بوابة المصادقة الآمنة للمخولين'}
                        </span>
                      </div>
                    </button>

                    {adminLoggedIn && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setShowAuthMenu(false);
                          setShowLogoutConfirmModal(true);
                        }}
                        className="w-full text-right px-3 py-2 rounded-xl hover:bg-rose-50 dark:hover:bg-rose-500/10 text-rose-700 dark:text-rose-300 transition-colors flex items-center gap-2.5 text-xs font-bold cursor-pointer"
                      >
                        <LogOut className="w-4 h-4 shrink-0" />
                        <span>تسجيل الخروج</span>
                      </button>
                    )}
                  </div>
                )}
              </div>

              {/* Mobile Menu Trigger (<1024px) */}
              <button
                type="button"
                onClick={() => setMobileMenuOpen(true)}
                className="lg:hidden w-9 h-9 rounded-xl bg-slate-100/90 dark:bg-slate-800/80 hover:bg-amber-50 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-200/80 dark:border-slate-700/80 flex items-center justify-center transition-colors cursor-pointer shrink-0"
                aria-label="فتح القائمة الرئيسية"
                aria-expanded={mobileMenuOpen}
              >
                <Menu className="w-4 h-4" />
              </button>
            </div>

            {/* ZONE 2 (Center): Clean Typography Links (Desktop lg+) */}
            <nav
              aria-label="التنقل الرئيسي"
              className="hidden lg:flex items-center justify-center gap-6 xl:gap-8 min-w-0"
            >
              {desktopLinks.map((link) => (
                <button
                  key={link.id}
                  type="button"
                  onClick={link.onClick}
                  className={`relative py-2 text-sm font-bold whitespace-nowrap shrink-0 transition-colors cursor-pointer focus-visible:outline-none focus-visible:text-[#B45309] dark:focus-visible:text-amber-400 ${
                    link.isActive
                      ? 'text-[#B45309] dark:text-amber-400'
                      : 'text-slate-700 dark:text-slate-200 hover:text-[#B45309] dark:hover:text-amber-300'
                  }`}
                >
                  <span>{link.label}</span>
                  {link.isActive && (
                    <span className="absolute bottom-0 inset-x-0 h-0.5 rounded-full bg-[#D97706] dark:bg-amber-400" />
                  )}
                </button>
              ))}
            </nav>

            {/* ZONE 3 (RTL Visual Far Left / على اليسار): Theme/Share Controls + Campaign Logo */}
            <div className="flex items-center gap-1.5 sm:gap-2.5 shrink-0">
              {onToggleTheme && (
                <button
                  type="button"
                  onClick={onToggleTheme}
                  className="w-9 h-9 rounded-xl text-slate-600 dark:text-slate-300 hover:text-[#B45309] dark:hover:text-amber-400 hover:bg-slate-100/80 dark:hover:bg-slate-800/80 transition-colors flex items-center justify-center cursor-pointer shrink-0"
                  title={theme === 'dark' ? 'التبديل إلى الوضع الفاتح' : 'التبديل إلى الوضع الداكن'}
                  aria-label={theme === 'dark' ? 'التبديل إلى الوضع الفاتح' : 'التبديل إلى الوضع الداكن'}
                >
                  {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
                </button>
              )}

              <button
                type="button"
                onClick={handleShareSite}
                className="hidden sm:flex w-9 h-9 rounded-xl text-slate-600 dark:text-slate-300 hover:text-[#B45309] dark:hover:text-amber-400 hover:bg-slate-100/80 dark:hover:bg-slate-800/80 transition-colors items-center justify-center cursor-pointer shrink-0"
                title="مشاركة الموقع"
                aria-label="مشاركة الموقع"
              >
                <Share2 className="w-4 h-4" />
              </button>

              {/* Campaign Brand Logo strictly on the Visual Left (على اليسار) */}
              <button
                type="button"
                onClick={handleGoHome}
                className="flex items-center gap-2 sm:gap-2.5 cursor-pointer group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 rounded-xl p-1 -ml-1 shrink-0"
                aria-label="الصفحة الرئيسية - قافلة القائم"
              >
                <span className="text-sm sm:text-base font-black tracking-tight text-slate-900 dark:text-white group-hover:text-[#B45309] dark:group-hover:text-amber-300 transition-colors whitespace-nowrap">
                  {brandName}
                </span>
                <div className="w-9 h-9 sm:w-10 sm:h-10 bg-white rounded-xl p-1 shadow-xs border border-slate-200 dark:border-amber-500/40 group-hover:border-amber-500 transition-colors overflow-hidden shrink-0 flex items-center justify-center">
                  <img
                    src="/assets/aistudio/Screenshot_20261107_174409_com_instagram_android_InstagramMainActivity_441b738d.png"
                    alt="شعار قافلة القائم"
                    className="w-full h-full object-contain"
                  />
                </div>
              </button>
            </div>
          </div>
        </div>
      </header>

      {/* Mobile & Tablet Slide-Over Navigation Drawer */}
      <div
        className={`lg:hidden fixed inset-0 z-[100] transition-all duration-300 ${
          mobileMenuOpen ? 'pointer-events-auto visible' : 'pointer-events-none invisible'
        }`}
        aria-hidden={!mobileMenuOpen}
      >
        <div
          onClick={() => setMobileMenuOpen(false)}
          className={`fixed inset-0 bg-slate-950/75 backdrop-blur-sm transition-opacity duration-300 ${
            mobileMenuOpen ? 'opacity-100' : 'opacity-0'
          }`}
        />

        <aside
          aria-label="القائمة الرئيسية للجوال"
          className={`fixed inset-y-0 right-0 w-full max-w-[360px] bg-white dark:bg-[#0B1221] border-l border-slate-200 dark:border-slate-800 shadow-2xl flex flex-col justify-between text-right transition-transform duration-300 ease-out ${
            mobileMenuOpen ? 'translate-x-0' : 'translate-x-full'
          }`}
        >
          {/* Drawer Header */}
          <div className="p-4 bg-slate-50/80 dark:bg-[#0F172A] border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3 shrink-0">
            <div
              onClick={() => {
                handleGoHome();
                setMobileMenuOpen(false);
              }}
              className="flex items-center gap-3 cursor-pointer min-w-0 flex-1"
            >
              <div className="w-10 h-10 bg-white rounded-xl p-1 shadow-xs flex items-center justify-center border border-amber-500/40 shrink-0">
                <img
                  src="/assets/aistudio/Screenshot_20261107_174409_com_instagram_android_InstagramMainActivity_441b738d.png"
                  alt="شعار قافلة القائم"
                  className="w-full h-full object-contain"
                />
              </div>
              <div className="min-w-0">
                <h2 className="text-sm font-black text-slate-900 dark:text-white truncate">{brandName}</h2>
                <p className="text-[11px] text-[#B45309] dark:text-amber-400 font-semibold truncate">
                  {brandSubtitle}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {onToggleTheme && (
                <button
                  type="button"
                  onClick={onToggleTheme}
                  className="w-9 h-9 rounded-xl bg-white dark:bg-slate-800 text-amber-600 dark:text-amber-400 border border-slate-200 dark:border-slate-700 flex items-center justify-center cursor-pointer"
                  aria-label={theme === 'dark' ? 'التبديل إلى الوضع الفاتح' : 'التبديل إلى الوضع الداكن'}
                >
                  {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
                </button>
              )}
              <button
                type="button"
                onClick={handleShareSite}
                className="w-9 h-9 rounded-xl bg-white dark:bg-slate-800 text-slate-700 dark:text-amber-400 border border-slate-200 dark:border-slate-700 flex items-center justify-center cursor-pointer"
                aria-label="مشاركة الموقع"
              >
                <Share2 className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                className="w-9 h-9 rounded-xl bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700 flex items-center justify-center cursor-pointer"
                aria-label="إغلاق القائمة"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
          </div>

          {/* Drawer Navigation List */}
          <div className="flex-1 overflow-y-auto overscroll-contain px-4 py-4 space-y-2">
            {mainMenuItems.map((item) => {
              const Icon = item.icon;
              const hasSub = Boolean(item.subItems && item.subItems.length > 0);
              const isExpanded = expandedMobileMenuId === item.id;

              return (
                <div key={item.id} className="space-y-1.5">
                  <div
                    className={`w-full rounded-2xl border transition-all flex items-center justify-between ${
                      item.isActive
                        ? 'bg-amber-50 dark:bg-amber-500/10 border-amber-500/50 text-slate-900 dark:text-white'
                        : 'bg-slate-50 dark:bg-[#10192D] border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-200'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        item.onMainSelect();
                        setMobileMenuOpen(false);
                      }}
                      className="flex-1 text-right py-3 pr-3.5 pl-2 flex items-center gap-3 min-w-0 cursor-pointer"
                    >
                      <div
                        className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 border ${
                          item.isActive
                            ? 'bg-amber-500/15 text-[#B45309] dark:text-amber-400 border-amber-500/40'
                            : 'bg-white dark:bg-[#0B1221] text-amber-700 dark:text-amber-400 border-slate-200 dark:border-slate-800'
                        }`}
                      >
                        <Icon className="w-4 h-4" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <span className="text-sm font-bold block leading-snug">{item.label}</span>
                        <span className="text-[11px] text-slate-500 dark:text-slate-400 block mt-0.5 truncate">
                          {item.subtitle}
                        </span>
                      </div>
                    </button>

                    {hasSub && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setExpandedMobileMenuId((prev) => (prev === item.id ? null : item.id));
                        }}
                        aria-expanded={isExpanded}
                        aria-label={`القائمة الفرعية لـ ${item.label}`}
                        className="pl-3 pr-2 py-3 self-stretch flex items-center justify-center cursor-pointer"
                      >
                        <ChevronDown
                          className={`w-4 h-4 text-slate-500 transition-transform duration-200 ${
                            isExpanded ? 'rotate-180 text-amber-600' : ''
                          }`}
                        />
                      </button>
                    )}
                  </div>

                  {hasSub && isExpanded && (
                    <div className="mr-4 pr-3 border-r-2 border-amber-500/35 space-y-1 py-1">
                      {item.subItems?.map((sub) => {
                        const SubIcon = sub.icon;
                        return (
                          <button
                            key={sub.id}
                            type="button"
                            onClick={() => {
                              sub.onSelect();
                              setMobileMenuOpen(false);
                            }}
                            className={`w-full text-right px-3 py-2 rounded-xl border text-xs font-bold flex items-center gap-2.5 cursor-pointer transition-colors ${
                              sub.isActive
                                ? 'bg-amber-50 dark:bg-amber-500/15 border-amber-500/45 text-[#92400E] dark:text-amber-300'
                                : 'bg-white dark:bg-[#0D1628] border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300'
                            }`}
                          >
                            <SubIcon className="w-3.5 h-3.5 text-[#D97706] dark:text-amber-400 shrink-0" />
                            <span className="truncate">{sub.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}

            {activeSocialLinks.length > 0 && (
              <div className="pt-3 border-t border-slate-200 dark:border-slate-800">
                <span className="text-[11px] font-bold text-slate-500 dark:text-slate-400 block mb-2">
                  حسابات التواصل الاجتماعي
                </span>
                <div className="flex flex-wrap gap-2">
                  {activeSocialLinks.map((item) => (
                    <a
                      key={item.key}
                      href={item.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      title={item.tooltip}
                      aria-label={item.tooltip}
                      className="w-9 h-9 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-[#B45309] dark:text-amber-400 hover:bg-amber-500 hover:text-white flex items-center justify-center transition-colors"
                    >
                      <SocialPlatformIcon platform={item.key} className="w-4 h-4" />
                    </a>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Drawer Footer */}
          <div className="bg-slate-50 dark:bg-[#080D1A] border-t border-slate-200 dark:border-slate-800 p-3.5 shrink-0 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <a
                href={`tel:${campaignSettings.phone}`}
                className="flex-1 min-w-[130px] h-10 px-3 rounded-xl bg-white dark:bg-[#10192D] border border-slate-200 dark:border-slate-800 text-[#B45309] dark:text-amber-400 text-xs font-bold flex items-center justify-center gap-2"
              >
                <Phone className="w-3.5 h-3.5" />
                <span dir="ltr">{campaignSettings.phone}</span>
              </a>
              <PWAInstallButton />
              {adminLoggedIn ? (
                <button
                  type="button"
                  onClick={() => {
                    setMobileMenuOpen(false);
                    setShowLogoutConfirmModal(true);
                  }}
                  className="h-10 px-3 rounded-xl bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-500/30 text-rose-700 dark:text-rose-300 text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  <span>خروج</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setCurrentView('admin');
                    setMobileMenuOpen(false);
                  }}
                  className="h-10 px-3 rounded-xl bg-white dark:bg-[#10192D] border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                >
                  <Lock className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                  <span>الإدارة</span>
                </button>
              )}
            </div>
          </div>
        </aside>
      </div>

      {/* Logout Confirmation Modal */}
      {showLogoutConfirmModal && adminLoggedIn && (
        <div
          className="fixed inset-0 z-[120] flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="logout-modal-title"
        >
          <div
            onClick={() => !isLoggingOut && setShowLogoutConfirmModal(false)}
            className="fixed inset-0 bg-slate-950/75 backdrop-blur-sm transition-opacity animate-fadeIn"
          />

          <div className="relative w-full max-w-md bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-amber-500/30 rounded-3xl p-6 shadow-2xl text-right space-y-5 z-10 animate-fadeIn">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3.5">
                <div className="w-12 h-12 rounded-2xl bg-rose-500/15 border border-rose-500/35 text-rose-600 dark:text-rose-400 flex items-center justify-center shrink-0">
                  <LogOut className="w-6 h-6" />
                </div>
                <div>
                  <h3 id="logout-modal-title" className="text-lg font-black text-slate-900 dark:text-white leading-snug">
                    تسجيل الخروج
                  </h3>
                  <p className="text-xs text-amber-700 dark:text-amber-400/90 font-semibold mt-0.5">
                    إدارة الحساب · {brandName}
                  </p>
                </div>
              </div>

              <button
                type="button"
                disabled={isLoggingOut}
                onClick={() => setShowLogoutConfirmModal(false)}
                className="w-9 h-9 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 flex items-center justify-center cursor-pointer"
                aria-label="إغلاق نافذة التأكيد"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="bg-slate-50 dark:bg-[#080D1A]/90 border border-slate-200 dark:border-slate-800 rounded-2xl p-4">
              <p className="text-sm text-slate-700 dark:text-slate-200 font-medium leading-relaxed">
                هل أنت متأكد أنك تريد تسجيل الخروج من حسابك؟
              </p>
              {currentAdminUser?.fullName && (
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-2 flex items-center gap-1.5">
                  <span>الحساب الحالي:</span>
                  <span className="font-bold text-amber-700 dark:text-amber-300">{currentAdminUser.fullName}</span>
                </p>
              )}
            </div>

            <div className="flex flex-col-reverse sm:flex-row items-center gap-2.5 pt-1">
              <button
                type="button"
                disabled={isLoggingOut}
                onClick={() => setShowLogoutConfirmModal(false)}
                className="w-full sm:flex-1 h-11 px-4 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-100 text-xs sm:text-sm font-bold cursor-pointer"
              >
                البقاء في الحساب
              </button>

              <button
                type="button"
                disabled={isLoggingOut}
                onClick={handleConfirmLogout}
                className="w-full sm:flex-1 h-11 px-4 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs sm:text-sm font-bold flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
              >
                <LogOut className="w-4 h-4" />
                <span>{isLoggingOut ? 'جاري تسجيل الخروج...' : 'نعم، تسجيل الخروج'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Share Portal QR Code Modal */}
      <SharePortalModal
        isOpen={showShareModal}
        onClose={() => setShowShareModal(false)}
        campaignSettings={campaignSettings}
      />
    </>
  );
};
