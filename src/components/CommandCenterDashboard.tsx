import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpLeft,
  Building2,
  Bus,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  FileSpreadsheet,
  Filter,
  FolderOpen,
  Headphones,
  Hotel,
  ListTodo,
  Plane,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  TrendingUp,
  UserCheck,
  UserPlus,
  Users,
  Wallet,
} from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type {
  ActivityLog,
  AdminUser,
  CampaignSettings,
  HajjPackage,
  HajjSeason,
  OfficialAdminRole,
  Pilgrim,
  PilgrimFeedback,
} from '../types';
import type {
  JourneyRequirementsConfig,
  PilgrimJourneyRecord,
} from '../types/pilgrimJourney';
import { createServerPollingSubscription, SECONDARY_CATALOG_POLL_MS } from '../lib/adminApiClient';
import { subscribeToAuditLogsFeed } from '../lib/governanceDb';
import { fetchJourneyRecordsMapClient, fetchRequirementsConfigClient } from '../lib/pilgrimJourneyClient';
import { isGeneralAdminUser, canPerformOperation } from '../utils/rbac';
import {
  computeCommandCenterSnapshot,
  DEFAULT_COMMAND_CENTER_FILTERS,
  type CommandCenterAlertItem,
  type CommandCenterAlertSeverity,
  type CommandCenterDrillDownTarget,
  type CommandCenterFilters,
  type CommandCenterPeriodFilter,
} from '../utils/commandCenterEngine';
import { createDefaultRequirementsConfig } from '../utils/pilgrimJourneyEngine';
import type { CrmSettingsConfig, CrmTicket } from '../types/crm';
import type {
  OperationalBus,
  OperationalFlight,
  OperationalGroup,
  OperationalHotel,
} from '../types/operations';
import { fetchCrmConfig, subscribeToCrmTickets } from '../lib/crmDb';
import {
  subscribeToOperationalBuses,
  subscribeToOperationalFlights,
  subscribeToOperationalGroups,
  subscribeToOperationalHotels,
} from '../lib/operationsDb';

interface CommandCenterDashboardProps {
  pilgrims: Pilgrim[];
  packages: HajjPackage[];
  adminUsers: AdminUser[];
  feedback: PilgrimFeedback[];
  seasons?: HajjSeason[];
  campaignSettings: CampaignSettings;
  currentAdminUser: AdminUser | null;
  onDrillDown: (target: CommandCenterDrillDownTarget) => void;
  onRefreshData?: () => Promise<void> | void;
}

const PERIOD_OPTIONS: Array<{ value: CommandCenterPeriodFilter; label: string }> = [
  { value: 'all', label: 'كل الفترات' },
  { value: 'today', label: 'اليوم' },
  { value: '7d', label: 'آخر 7 أيام' },
  { value: '30d', label: 'آخر 30 يوماً' },
  { value: '90d', label: 'آخر 90 يوماً' },
];

const SEVERITY_META: Record<
  CommandCenterAlertSeverity,
  { label: string; textClass: string; bgClass: string; borderClass: string }
> = {
  critical: {
    label: 'عاجل وحرج',
    textClass: 'text-red-700 dark:text-red-400',
    bgClass: 'bg-red-50/70 dark:bg-red-950/30',
    borderClass: 'border-red-200 dark:border-red-900/60',
  },
  high: {
    label: 'أولوية عالية',
    textClass: 'text-amber-700 dark:text-amber-400',
    bgClass: 'bg-amber-50/60 dark:bg-amber-950/25',
    borderClass: 'border-amber-200 dark:border-amber-900/50',
  },
  medium: {
    label: 'متابعة مطلوبة',
    textClass: 'text-slate-700 dark:text-slate-300',
    bgClass: 'bg-slate-50 dark:bg-slate-900/50',
    borderClass: 'border-slate-200 dark:border-slate-800',
  },
};

function formatCurrencySAR(amount: number): string {
  return `${Math.round(amount).toLocaleString('en-US')} ر.س`;
}

function hasActiveFilters(f: CommandCenterFilters): boolean {
  return (
    f.season !== 'all' ||
    f.packageTitle !== 'all' ||
    f.group !== 'all' ||
    f.department !== 'all' ||
    f.supervisor !== 'all' ||
    f.period !== 'all'
  );
}

export const CommandCenterDashboard: React.FC<CommandCenterDashboardProps> = ({
  pilgrims,
  packages,
  adminUsers,
  feedback,
  seasons = [],
  campaignSettings,
  currentAdminUser,
  onDrillDown,
  onRefreshData,
}) => {
  const [filters, setFilters] = useState<CommandCenterFilters>(DEFAULT_COMMAND_CENTER_FILTERS);
  const [showFiltersBar, setShowFiltersBar] = useState<boolean>(false);
  const [alertSeverityFilter, setAlertSeverityFilter] = useState<'all' | CommandCenterAlertSeverity>('all');
  const [showAllAlerts, setShowAllAlerts] = useState<boolean>(false);
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);

  // Live Firestore subscriptions for journey records, activity logs, CRM tickets, and Phase 5 operations
  const [journeyRecordsList, setJourneyRecordsList] = useState<PilgrimJourneyRecord[]>([]);
  const [activityLogs, setActivityLogs] = useState<ActivityLog[]>([]);
  const [crmTickets, setCrmTickets] = useState<CrmTicket[]>([]);
  const [crmConfig, setCrmConfig] = useState<CrmSettingsConfig | null>(null);
  const [operationalGroups, setOperationalGroups] = useState<OperationalGroup[]>([]);
  const [operationalBuses, setOperationalBuses] = useState<OperationalBus[]>([]);
  const [operationalFlights, setOperationalFlights] = useState<OperationalFlight[]>([]);
  const [operationalHotels, setOperationalHotels] = useState<OperationalHotel[]>([]);
  const [requirementsConfig, setRequirementsConfig] = useState<JourneyRequirementsConfig>(() =>
    createDefaultRequirementsConfig()
  );
  const [lastSyncedAt, setLastSyncedAt] = useState<string>(() =>
    new Date().toLocaleTimeString('ar-SA', { hour: '2-digit', minute: '2-digit' })
  );

  useEffect(() => {
    const touchSync = () =>
      setLastSyncedAt(new Date().toLocaleTimeString('ar-SA', { hour: '2-digit', minute: '2-digit' }));

    const unsubJourney = createServerPollingSubscription<PilgrimJourneyRecord[]>(
      () => fetchJourneyRecordsMapClient(currentAdminUser),
      (records) => {
        setJourneyRecordsList(records);
        touchSync();
      },
      { intervalMs: SECONDARY_CATALOG_POLL_MS }
    );
    const canViewAudit =
      isGeneralAdminUser(currentAdminUser) ||
      canPerformOperation(currentAdminUser, 'staff_system', 'view', campaignSettings?.rolePermissionTemplates);
    const unsubLogs = canViewAudit
      ? subscribeToAuditLogsFeed((items) => {
          setActivityLogs((items as ActivityLog[]).slice(0, 300));
        }, 200)
      : () => {};
    const unsubCrm = subscribeToCrmTickets((items) => {
      setCrmTickets(items);
      touchSync();
    });
    const unsubGroups = subscribeToOperationalGroups((items) => {
      setOperationalGroups(items);
      touchSync();
    });
    const unsubBuses = subscribeToOperationalBuses(setOperationalBuses);
    const unsubFlights = subscribeToOperationalFlights(setOperationalFlights);
    const unsubHotels = subscribeToOperationalHotels(setOperationalHotels);

    fetchRequirementsConfigClient(currentAdminUser)
      .then((cfg) => {
        if (cfg) setRequirementsConfig(cfg);
      })
      .catch(() => {});

    fetchCrmConfig()
      .then((cfg) => setCrmConfig(cfg))
      .catch(() => {});

    return () => {
      unsubJourney();
      unsubLogs();
      unsubCrm();
      unsubGroups();
      unsubBuses();
      unsubFlights();
      unsubHotels();
    };
  }, [currentAdminUser?.id]);

  const journeyRecordsMap = useMemo(() => {
    const map: Record<string, PilgrimJourneyRecord> = {};
    for (const r of journeyRecordsList) {
      const key = r.pilgrimId || r.id;
      if (key) map[key] = r;
    }
    return map;
  }, [journeyRecordsList]);

  const snapshot = useMemo(
    () =>
      computeCommandCenterSnapshot({
        pilgrims,
        journeyRecordsMap,
        packages,
        adminUsers,
        activityLogs,
        feedback,
        seasons,
        requirementsConfig,
        campaignSettings,
        crmTickets,
        crmConfig,
        operationalGroups,
        operationalBuses,
        operationalFlights,
        operationalHotels,
        currentAdminUser,
        filters,
      }),
    [
      pilgrims,
      journeyRecordsMap,
      packages,
      adminUsers,
      activityLogs,
      feedback,
      seasons,
      requirementsConfig,
      campaignSettings,
      crmTickets,
      crmConfig,
      operationalGroups,
      operationalBuses,
      operationalFlights,
      operationalHotels,
      currentAdminUser,
      filters,
    ]
  );

  const filteredAlerts = useMemo(() => {
    if (alertSeverityFilter === 'all') return snapshot.alerts;
    return snapshot.alerts.filter((a) => a.severity === alertSeverityFilter);
  }, [snapshot.alerts, alertSeverityFilter]);

  const visibleAlerts = showAllAlerts ? filteredAlerts : filteredAlerts.slice(0, 6);
  const criticalAlertsCount = useMemo(
    () => snapshot.alerts.filter((a) => a.severity === 'critical').length,
    [snapshot.alerts]
  );

  const handleRefresh = async () => {
    setIsRefreshing(true);
    try {
      if (onRefreshData) {
        await onRefreshData();
      }
      const cfg = await fetchRequirementsConfigClient(currentAdminUser);
      if (cfg) setRequirementsConfig(cfg);
      setLastSyncedAt(
        new Date().toLocaleTimeString('ar-SA', { hour: '2-digit', minute: '2-digit' })
      );
    } finally {
      setTimeout(() => setIsRefreshing(false), 300);
    }
  };

  const taskPieData = useMemo(
    () =>
      [
        { name: 'مكتملة', value: snapshot.taskMetrics.completed, color: '#16A34A' },
        { name: 'قيد التنفيذ', value: snapshot.taskMetrics.inProgress, color: '#0284C7' },
        { name: 'معلقة', value: snapshot.taskMetrics.pending, color: '#D97706' },
        { name: 'متأخرة', value: snapshot.taskMetrics.overdue, color: '#DC2626' },
      ].filter((d) => d.value > 0),
    [snapshot.taskMetrics]
  );

  const requestPieData = useMemo(
    () =>
      [
        { name: 'تم حلها', value: snapshot.requestMetrics.resolved, color: '#16A34A' },
        { name: 'قيد المعالجة', value: snapshot.requestMetrics.inProgress, color: '#D97706' },
        { name: 'مفتوحة', value: snapshot.requestMetrics.open, color: '#DC2626' },
      ].filter((d) => d.value > 0),
    [snapshot.requestMetrics]
  );

  const activeFiltersCount = useMemo(() => {
    let n = 0;
    if (filters.season !== 'all') n += 1;
    if (filters.packageTitle !== 'all') n += 1;
    if (filters.group !== 'all') n += 1;
    if (filters.department !== 'all') n += 1;
    if (filters.supervisor !== 'all') n += 1;
    if (filters.period !== 'all') n += 1;
    return n;
  }, [filters]);

  const { accessScope, coreKpis, financialKpis, transportHousingKpis } = snapshot;

  // Quick shortcuts list filtered strictly by RBAC permissions
  const quickActions = useMemo(() => {
    const items: Array<{
      id: string;
      label: string;
      icon: React.ReactNode;
      visible: boolean;
      target: CommandCenterDrillDownTarget;
    }> = [
      {
        id: 'register',
        label: 'تسجيل حاج',
        icon: <UserPlus className="w-4 h-4" />,
        visible: accessScope.canRegisterPilgrim,
        target: { kind: 'action', action: 'register_pilgrim' },
      },
      {
        id: 'search',
        label: 'البحث عن حاج',
        icon: <Search className="w-4 h-4" />,
        visible: true,
        target: { kind: 'journey_directory', directoryFilter: 'all' },
      },
      {
        id: 'groups',
        label: 'إدارة المجموعات',
        icon: <Users className="w-4 h-4" />,
        visible: accessScope.canManageGroups,
        target: { kind: 'tab', tab: 'groupsOps' },
      },
      {
        id: 'tasks',
        label: 'إدارة المهام',
        icon: <ListTodo className="w-4 h-4" />,
        visible: true,
        target: { kind: 'journey_directory', directoryFilter: 'open_tasks' },
      },
      {
        id: 'transport',
        label: 'إدارة النقل',
        icon: <Bus className="w-4 h-4" />,
        visible: accessScope.canViewTransportHousing,
        target: { kind: 'tab', tab: 'busBoarding', busFilter: 'all' },
      },
      {
        id: 'housing',
        label: 'إدارة السكن',
        icon: <Hotel className="w-4 h-4" />,
        visible: accessScope.canViewTransportHousing,
        target: { kind: 'tab', tab: 'housingList', housingFilter: 'all' },
      },
      {
        id: 'service',
        label: 'خدمة الحجاج',
        icon: <Headphones className="w-4 h-4" />,
        visible: accessScope.canViewServiceRequests,
        target: { kind: 'tab', tab: 'serviceCenter' },
      },
      {
        id: 'reports',
        label: 'التقارير',
        icon: <FileSpreadsheet className="w-4 h-4" />,
        visible: accessScope.canViewReports,
        target: { kind: 'action', action: 'open_reports' },
      },
    ];
    return items.filter((item) => item.visible);
  }, [accessScope]);

  return (
    <section dir="rtl" aria-label="مركز القيادة والتحكم – قافلة القائم" className="space-y-6">
      {/* =====================================================================
          HEADER BAR: Title + Live Operational Metadata + Filter & Refresh Controls
         ===================================================================== */}
      <div className="bg-[#0B1221] text-white border border-slate-800 rounded-2xl p-5 sm:p-6">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="min-w-0 space-y-1.5">
            <h1 className="text-xl sm:text-2xl font-black tracking-tight text-white">
              مركز القيادة والتحكم – قافلة القائم
            </h1>
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-slate-300">
              <span>صلاحية العرض: {accessScope.role}</span>
              <span aria-hidden="true" className="text-slate-600">·</span>
              <span>
                متوسط جاهزية الحجاج:{' '}
                <strong className="font-mono tabular-nums text-amber-400">
                  {snapshot.averageOverallCompleteness}%
                </strong>
              </span>
              <span aria-hidden="true" className="text-slate-600">·</span>
              <span>
                مستبعد/ملغى خارج الحساب:{' '}
                <strong className="font-mono tabular-nums text-slate-200">
                  {snapshot.excludedCancelledCount}
                </strong>
              </span>
              <span aria-hidden="true" className="text-slate-600">·</span>
              <span>آخر تحديث: {lastSyncedAt}</span>
            </div>
          </div>

          <div className="flex items-center gap-2.5 flex-wrap shrink-0">
            <button
              type="button"
              onClick={() => setShowFiltersBar((prev) => !prev)}
              className={`px-3.5 py-2 rounded-xl text-xs font-bold border transition inline-flex items-center gap-2 whitespace-nowrap cursor-pointer ${
                showFiltersBar || activeFiltersCount > 0
                  ? 'bg-amber-500 text-slate-950 border-amber-400'
                  : 'bg-[#111B30] text-slate-200 border-slate-700 hover:border-amber-500/60'
              }`}
            >
              <Filter className="w-3.5 h-3.5" />
              <span>
                تصفية اللوحة{activeFiltersCount > 0 ? ` (${activeFiltersCount})` : ''}
              </span>
            </button>

            {hasActiveFilters(filters) && (
              <button
                type="button"
                onClick={() => setFilters(DEFAULT_COMMAND_CENTER_FILTERS)}
                className="px-3 py-2 rounded-xl text-xs font-bold bg-[#111B30] text-amber-300 border border-slate-700 hover:border-amber-500/60 transition inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>إعادة ضبط</span>
              </button>
            )}

            <button
              type="button"
              onClick={handleRefresh}
              disabled={isRefreshing}
              className="px-3.5 py-2 rounded-xl text-xs font-bold bg-[#111B30] text-slate-200 border border-slate-700 hover:border-amber-500/60 transition inline-flex items-center gap-2 whitespace-nowrap cursor-pointer disabled:opacity-60"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
              <span>تحديث</span>
            </button>
          </div>
        </div>

        {/* Section 7: 6 Live Dashboard Filters */}
        {showFiltersBar && (
          <div className="mt-5 pt-5 border-t border-slate-800 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-3">
            <div>
              <label className="block text-[11px] font-bold text-slate-400 mb-1">الموسم</label>
              <select
                value={filters.season}
                onChange={(e) => setFilters((f) => ({ ...f, season: e.target.value }))}
                className="w-full bg-[#070C18] border border-slate-700 rounded-xl px-3 py-2 text-xs text-white focus:outline-none focus:border-amber-400"
              >
                <option value="all">جميع المواسم</option>
                {snapshot.filterOptions.seasons.map((s) => (
                  <option key={s} value={s}>
                    موسم {s}هـ
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-[11px] font-bold text-slate-400 mb-1">الباقة</label>
              <select
                value={filters.packageTitle}
                onChange={(e) => setFilters((f) => ({ ...f, packageTitle: e.target.value }))}
                className="w-full bg-[#070C18] border border-slate-700 rounded-xl px-3 py-2 text-xs text-white focus:outline-none focus:border-amber-400"
              >
                <option value="all">جميع الباقات</option>
                {snapshot.filterOptions.packages.map((pkgTitle) => (
                  <option key={pkgTitle} value={pkgTitle}>
                    {pkgTitle}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-[11px] font-bold text-slate-400 mb-1">المجموعة / الحافلة</label>
              <select
                value={filters.group}
                onChange={(e) => setFilters((f) => ({ ...f, group: e.target.value }))}
                className="w-full bg-[#070C18] border border-slate-700 rounded-xl px-3 py-2 text-xs text-white focus:outline-none focus:border-amber-400"
              >
                <option value="all">جميع المجموعات</option>
                {snapshot.filterOptions.groups.map((grp) => (
                  <option key={grp} value={grp}>
                    {grp}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-[11px] font-bold text-slate-400 mb-1">القسم</label>
              <select
                value={filters.department}
                onChange={(e) =>
                  setFilters((f) => ({
                    ...f,
                    department: e.target.value as 'all' | OfficialAdminRole,
                  }))
                }
                className="w-full bg-[#070C18] border border-slate-700 rounded-xl px-3 py-2 text-xs text-white focus:outline-none focus:border-amber-400"
              >
                <option value="all">جميع الأقسام</option>
                {snapshot.filterOptions.departments.map((dept) => (
                  <option key={dept} value={dept}>
                    {dept}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-[11px] font-bold text-slate-400 mb-1">المشرف</label>
              <select
                value={filters.supervisor}
                onChange={(e) => setFilters((f) => ({ ...f, supervisor: e.target.value }))}
                className="w-full bg-[#070C18] border border-slate-700 rounded-xl px-3 py-2 text-xs text-white focus:outline-none focus:border-amber-400"
              >
                <option value="all">جميع المشرفين</option>
                {snapshot.filterOptions.supervisors.map((sup) => (
                  <option key={sup.id} value={sup.id}>
                    {sup.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-[11px] font-bold text-slate-400 mb-1">الفترة الزمنية</label>
              <select
                value={filters.period}
                onChange={(e) =>
                  setFilters((f) => ({
                    ...f,
                    period: e.target.value as CommandCenterPeriodFilter,
                  }))
                }
                className="w-full bg-[#070C18] border border-slate-700 rounded-xl px-3 py-2 text-xs text-white focus:outline-none focus:border-amber-400"
              >
                {PERIOD_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>
        )}

        {/* Section 6: Executive Quick Access Bar */}
        <div className="mt-5 pt-4 border-t border-slate-800/80 flex items-center gap-2 overflow-x-auto pb-1">
          <span className="text-[11px] font-bold text-amber-400 whitespace-nowrap shrink-0 ml-1">
            وصول سريع:
          </span>
          {quickActions.map((qa) => (
            <button
              key={qa.id}
              type="button"
              onClick={() => onDrillDown(qa.target)}
              className="px-3 py-2 rounded-xl bg-[#111B30] hover:bg-amber-500 text-slate-200 hover:text-slate-950 border border-slate-700/80 hover:border-amber-400 text-xs font-bold transition inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
            >
              {qa.icon}
              <span>{qa.label}</span>
            </button>
          ))}
        </div>
      </div>

      {/* =====================================================================
          SECTION 1: 8 CORE OPERATIONAL KPIs (Clickable Drill-Down Cards)
         ===================================================================== */}
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2 px-1">
          <h2 className="text-base sm:text-lg font-black text-slate-900 dark:text-white">
            المؤشرات الرئيسية للتشغيل
          </h2>
          <span className="text-xs text-slate-500 dark:text-slate-400">
            اضغط على أي مؤشر للانتقال إلى السجلات المرتبطة به
          </span>
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
          <KpiButtonCard
            label="إجمالي الحجاج النشطين"
            value={coreKpis.totalActivePilgrims}
            subtext="مستبعد منها السجلات الملغاة"
            tone="navy"
            icon={<Users className="w-4 h-4" />}
            onClick={() => onDrillDown({ kind: 'tab', tab: 'pilgrims', statusFilter: 'all' })}
          />
          <KpiButtonCard
            label="المسجلون حديثاً"
            value={coreKpis.newlyRegisteredPilgrims}
            subtext={filters.period === 'all' ? 'خلال آخر 7 أيام' : 'ضمن الفترة المحددة'}
            tone="sky"
            icon={<UserPlus className="w-4 h-4" />}
            onClick={() => onDrillDown({ kind: 'tab', tab: 'pilgrims', statusFilter: 'all' })}
          />
          <KpiButtonCard
            label="الحجوزات المؤكدة"
            value={coreKpis.confirmedBookings}
            subtext="مقبول ومؤكد / مكتمل الدفع"
            tone="emerald"
            icon={<CheckCircle2 className="w-4 h-4" />}
            onClick={() =>
              onDrillDown({ kind: 'tab', tab: 'pilgrims', statusFilter: 'مكتمل الدفع' })
            }
          />
          <KpiButtonCard
            label="الحجوزات قيد المراجعة"
            value={coreKpis.underReviewBookings}
            subtext="تنتظر التدقيق والاعتماد"
            tone={coreKpis.underReviewBookings > 0 ? 'amber' : 'neutral'}
            icon={<Clock className="w-4 h-4" />}
            onClick={() =>
              onDrillDown({ kind: 'tab', tab: 'pilgrims', statusFilter: 'قيد المراجعة' })
            }
          />
          <KpiButtonCard
            label="حجاج لم تكتمل متطلباتهم"
            value={coreKpis.incompleteRequirementsPilgrims}
            subtext="نسبة الإنجاز أقل من 100%"
            tone={coreKpis.incompleteRequirementsPilgrims > 0 ? 'amber' : 'emerald'}
            icon={<ClipboardCheck className="w-4 h-4" />}
            onClick={() =>
              onDrillDown({ kind: 'journey_directory', directoryFilter: 'incomplete' })
            }
          />
          <KpiButtonCard
            label="الحجاج الجاهزون للسفر"
            value={coreKpis.readyForTravelPilgrims}
            subtext="اكتمال المتطلبات 100%"
            tone="emerald"
            icon={<UserCheck className="w-4 h-4" />}
            onClick={() =>
              onDrillDown({ kind: 'journey_directory', directoryFilter: 'ready' })
            }
          />
          <KpiButtonCard
            label="المهام المتأخرة"
            value={coreKpis.overdueTasksCount}
            subtext="تجاوزت تاريخ الاستحقاق"
            tone={coreKpis.overdueTasksCount > 0 ? 'crimson' : 'neutral'}
            icon={<ListTodo className="w-4 h-4" />}
            onClick={() =>
              onDrillDown({ kind: 'journey_directory', directoryFilter: 'open_tasks' })
            }
          />
          <KpiButtonCard
            label="الطلبات المفتوحة"
            value={coreKpis.openRequestsCount}
            subtext="خدمة الحجاج والشكاوى"
            tone={coreKpis.openRequestsCount > 0 ? 'crimson' : 'neutral'}
            icon={<Headphones className="w-4 h-4" />}
            onClick={() =>
              onDrillDown({ kind: 'journey_directory', directoryFilter: 'open_requests' })
            }
          />
        </div>
      </div>

      {/* =====================================================================
          SECTION 5 (STRATEGIC PRIORITY POSITION): «تحتاج إلى انتباه الإدارة»
         ===================================================================== */}
      <div className="bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 sm:p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-amber-500/15 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
              <ShieldAlert className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-base sm:text-lg font-black text-slate-900 dark:text-white">
                تحتاج إلى انتباه الإدارة
              </h2>
              <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                <span>
                  إجمالي التنبيهات:{' '}
                  <strong className="font-mono tabular-nums text-slate-900 dark:text-white">
                    {snapshot.alerts.length}
                  </strong>
                </span>
                <span aria-hidden="true">·</span>
                <span>
                  حرج وعاجل:{' '}
                  <strong className="font-mono tabular-nums text-red-600 dark:text-red-400">
                    {criticalAlertsCount}
                  </strong>
                </span>
                <span aria-hidden="true">·</span>
                <span>مرتبة تلقائياً حسب الخطورة وموعد الاستحقاق</span>
              </div>
            </div>
          </div>

          {/* Interactive Severity Filter Segmented Control */}
          <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-900 rounded-xl self-start sm:self-auto">
            {(
              [
                { id: 'all', label: 'الكل' },
                { id: 'critical', label: 'حرج' },
                { id: 'high', label: 'عالي' },
                { id: 'medium', label: 'متابعة' },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setAlertSeverityFilter(opt.id)}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold transition whitespace-nowrap cursor-pointer ${
                  alertSeverityFilter === opt.id
                    ? 'bg-[#0B1221] text-amber-400 dark:bg-amber-500 dark:text-slate-950'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {visibleAlerts.length === 0 ? (
          <div className="py-8 text-center space-y-1.5">
            <CheckCircle2 className="w-8 h-8 text-emerald-600 dark:text-emerald-400 mx-auto" />
            <p className="text-sm font-bold text-slate-900 dark:text-white">
              لا توجد تنبيهات تشغيلية تتطلب تدخلاً عاجلاً ضمن نطاق الفلترة الحالي
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              جميع المتطلبات الحرجة، التذاكر، التسكين، والمهام ضمن المعدلات المستقرة.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-slate-200 dark:divide-slate-800">
            {visibleAlerts.map((alert: CommandCenterAlertItem) => {
              const meta = SEVERITY_META[alert.severity];
              return (
                <button
                  key={alert.id}
                  type="button"
                  onClick={() => onDrillDown(alert.drillDown)}
                  className="w-full text-right py-3.5 px-2 -mx-2 rounded-xl hover:bg-slate-50 dark:hover:bg-slate-900/70 transition flex items-start justify-between gap-4 group cursor-pointer"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px]">
                      <span className={`font-black ${meta.textClass}`}>{meta.label}</span>
                      <span aria-hidden="true" className="text-slate-400">·</span>
                      <span className="font-semibold text-slate-600 dark:text-slate-300">
                        {alert.categoryLabel}
                      </span>
                      <span aria-hidden="true" className="text-slate-400">·</span>
                      <span className="text-slate-500 dark:text-slate-400">{alert.department}</span>
                      {alert.dueDate && (
                        <>
                          <span aria-hidden="true" className="text-slate-400">·</span>
                          <span
                            className={`font-mono tabular-nums ${
                              alert.isOverdue
                                ? 'text-red-600 dark:text-red-400 font-bold'
                                : 'text-slate-500 dark:text-slate-400'
                            }`}
                          >
                            الاستحقاق: {alert.dueDate}
                          </span>
                        </>
                      )}
                    </div>

                    <p className="text-sm font-bold text-slate-900 dark:text-white group-hover:text-amber-600 dark:group-hover:text-amber-400 transition-colors">
                      {alert.title}
                    </p>
                    <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                      {alert.description}
                    </p>
                  </div>

                  <div className="flex items-center gap-2 shrink-0 pt-1">
                    <span className="text-xs font-bold text-amber-600 dark:text-amber-400 whitespace-nowrap hidden sm:inline">
                      معالجة الآن
                    </span>
                    <ArrowUpLeft className="w-4 h-4 text-slate-400 group-hover:text-amber-500 transition-transform group-hover:-translate-x-0.5 group-hover:-translate-y-0.5" />
                  </div>
                </button>
              );
            })}
          </div>
        )}

        {filteredAlerts.length > 6 && (
          <div className="pt-2 border-t border-slate-200 dark:border-slate-800 flex justify-center">
            <button
              type="button"
              onClick={() => setShowAllAlerts((prev) => !prev)}
              className="px-4 py-2 rounded-xl text-xs font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer"
            >
              {showAllAlerts
                ? 'عرض التنبيهات الأكثر إلحاحاً فقط'
                : `عرض جميع التنبيهات (${filteredAlerts.length})`}
            </button>
          </div>
        )}
      </div>

      {/* =====================================================================
          SECTION 2 (FINANCIAL KPIs — Strictly RBAC-Gated)
         ===================================================================== */}
      {financialKpis && (
        <div className="bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 sm:p-6 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-4 border-b border-slate-200 dark:border-slate-800">
            <div className="flex items-center gap-2.5">
              <Wallet className="w-5 h-5 text-amber-600 dark:text-amber-400" />
              <div>
                <h2 className="text-base sm:text-lg font-black text-slate-900 dark:text-white">
                  المؤشرات المالية المباشرة
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  مرتبطة تلقائياً بكشف المدفوعات والباقات المعتمدة للحجاج النشطين
                </p>
              </div>
            </div>
            <div className="text-xs text-slate-600 dark:text-slate-300 font-bold">
              نسبة التحصيل الفعلي:{' '}
              <span className="font-mono tabular-nums text-emerald-600 dark:text-emerald-400 text-sm">
                {financialKpis.collectionRatePercentage}%
              </span>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 sm:gap-4">
            <FinancialStatTile
              label="إجمالي قيمة الحجوزات"
              value={formatCurrencySAR(financialKpis.totalBookingValue)}
              tone="navy"
              onClick={() => onDrillDown({ kind: 'tab', tab: 'paymentsList', financeFilter: 'all' })}
            />
            <FinancialStatTile
              label="إجمالي المبالغ المحصلة"
              value={formatCurrencySAR(financialKpis.totalCollectedAmount)}
              tone="emerald"
              onClick={() =>
                onDrillDown({ kind: 'tab', tab: 'paymentsList', financeFilter: 'confirmed' })
              }
            />
            <FinancialStatTile
              label="المبالغ المتبقية"
              value={formatCurrencySAR(financialKpis.totalRemainingAmount)}
              tone={financialKpis.totalRemainingAmount > 0 ? 'amber' : 'emerald'}
              onClick={() => onDrillDown({ kind: 'tab', tab: 'paymentsList', financeFilter: 'all' })}
            />
            <FinancialStatTile
              label="غير مكتملين السداد"
              value={`${financialKpis.incompletePaymentPilgrimsCount.toLocaleString('en-US')} حاج`}
              tone={financialKpis.incompletePaymentPilgrimsCount > 0 ? 'amber' : 'neutral'}
              onClick={() =>
                onDrillDown({
                  kind: 'tab',
                  tab: 'pilgrims',
                  statusFilter: 'all',
                  paymentDeclarationFilter: 'unpaid',
                })
              }
            />
            <FinancialStatTile
              label="عمليات تحتاج مراجعة"
              value={`${financialKpis.financialReviewNeededCount.toLocaleString('en-US')} عملية`}
              tone={financialKpis.financialReviewNeededCount > 0 ? 'crimson' : 'neutral'}
              onClick={() =>
                onDrillDown({
                  kind: 'tab',
                  tab: 'pilgrims',
                  statusFilter: 'all',
                  paymentDeclarationFilter: 'reported',
                })
              }
            />
          </div>

          {/* Clean Collection Progress Bar */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
              <span>تقدم التحصيل المالي مقابل إجمالي قيمة الحجوزات</span>
              <span className="font-mono tabular-nums font-bold text-slate-900 dark:text-white">
                {formatCurrencySAR(financialKpis.totalCollectedAmount)} /{' '}
                {formatCurrencySAR(financialKpis.totalBookingValue)}
              </span>
            </div>
            <div className="h-2.5 w-full bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden">
              <div
                className="h-full bg-gradient-to-l from-amber-500 to-emerald-500 transition-all duration-300"
                style={{ width: `${Math.min(100, Math.max(0, financialKpis.collectionRatePercentage))}%` }}
              />
            </div>
          </div>
        </div>
      )}

      {/* =====================================================================
          SECTION 3: TRANSPORT & HOUSING KPIs (Clickable Operational Strip)
         ===================================================================== */}
      {accessScope.canViewTransportHousing && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 sm:gap-6">
          {/* Transport Panel */}
          <div className="bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 sm:p-6 space-y-4">
            <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-200 dark:border-slate-800">
              <div className="flex items-center gap-2">
                <Bus className="w-5 h-5 text-amber-600 dark:text-amber-400" />
                <h2 className="text-base font-black text-slate-900 dark:text-white">
                  مؤشرات النقل والتفويج
                </h2>
              </div>
              <span className="text-xs text-slate-500 dark:text-slate-400">طيران وحافلات</span>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <CompactMetricButton
                label="حجاج الطيران"
                value={transportHousingKpis.airPilgrimsCount}
                icon={<Plane className="w-4 h-4 text-sky-600 dark:text-sky-400" />}
                onClick={() =>
                  onDrillDown({
                    kind: 'tab',
                    tab: 'flightsList',
                    flightFilter: 'flight_pilgrims',
                  })
                }
              />
              <CompactMetricButton
                label="حجاج الحافلات"
                value={transportHousingKpis.busPilgrimsCount}
                icon={<Bus className="w-4 h-4 text-amber-600 dark:text-amber-400" />}
                onClick={() =>
                  onDrillDown({ kind: 'tab', tab: 'busBoarding', busFilter: 'all' })
                }
              />
              <CompactMetricButton
                label="التذاكر غير المكتملة"
                value={transportHousingKpis.incompleteTicketsCount}
                highlightTone={transportHousingKpis.incompleteTicketsCount > 0 ? 'crimson' : 'emerald'}
                icon={<AlertTriangle className="w-4 h-4 text-red-500" />}
                onClick={() =>
                  onDrillDown({ kind: 'tab', tab: 'flightsList', flightFilter: 'unassigned' })
                }
              />
              <CompactMetricButton
                label="المقاعد غير المخصصة"
                value={transportHousingKpis.unassignedSeatsCount}
                subNote={
                  transportHousingKpis.seatConflictsCount > 0
                    ? `يوجد ${transportHousingKpis.seatConflictsCount} تعارض مقعد`
                    : undefined
                }
                highlightTone={
                  transportHousingKpis.unassignedSeatsCount > 0 ||
                  transportHousingKpis.seatConflictsCount > 0
                    ? 'amber'
                    : 'emerald'
                }
                icon={<Bus className="w-4 h-4 text-amber-500" />}
                onClick={() =>
                  onDrillDown({ kind: 'tab', tab: 'busBoarding', busFilter: 'unassigned' })
                }
              />
            </div>
          </div>

          {/* Housing Panel */}
          <div className="bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 sm:p-6 space-y-4">
            <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-200 dark:border-slate-800">
              <div className="flex items-center gap-2">
                <Hotel className="w-5 h-5 text-amber-600 dark:text-amber-400" />
                <h2 className="text-base font-black text-slate-900 dark:text-white">
                  مؤشرات السكن والتسكين
                </h2>
              </div>
              <span className="text-xs text-slate-500 dark:text-slate-400">مكة · المدينة · منى</span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <CompactMetricButton
                label="الحجاج غير المسكنين"
                value={transportHousingKpis.unhousedPilgrimsCount}
                highlightTone={transportHousingKpis.unhousedPilgrimsCount > 0 ? 'crimson' : 'emerald'}
                icon={<Building2 className="w-4 h-4 text-red-500" />}
                onClick={() =>
                  onDrillDown({ kind: 'tab', tab: 'housingList', housingFilter: 'unassigned' })
                }
              />
              <CompactMetricButton
                label="الغرف المشغولة"
                value={transportHousingKpis.occupiedRoomsCount}
                subNote="غرف مسجّلة فعلياً"
                icon={<Hotel className="w-4 h-4 text-sky-600 dark:text-sky-400" />}
                onClick={() =>
                  onDrillDown({ kind: 'tab', tab: 'housingList', housingFilter: 'both_assigned' })
                }
              />
              <CompactMetricButton
                label="الغرف المتاحة"
                value={transportHousingKpis.availableRoomsCount}
                subNote={`تشمل ${transportHousingKpis.roomsWithOpenBedsCount} غرفة بأسرّة شاغرة`}
                highlightTone="emerald"
                icon={<CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />}
                onClick={() =>
                  onDrillDown({ kind: 'tab', tab: 'housingList', housingFilter: 'all' })
                }
              />
            </div>
          </div>
        </div>
      )}

      {/* =====================================================================
          SECTION 4: OPERATIONAL PERFORMANCE CHARTS & STAFF EFFICIENCY
         ===================================================================== */}
      {accessScope.canViewPerformance && (
        <div className="space-y-4 sm:space-y-6">
          <div className="flex items-center justify-between gap-2 px-1">
            <h2 className="text-base sm:text-lg font-black text-slate-900 dark:text-white flex items-center gap-2">
              <TrendingUp className="w-5 h-5 text-amber-600 dark:text-amber-400" />
              <span>مؤشرات الأداء التشغيلي وجودة الإنجاز</span>
            </h2>
            <span className="text-xs text-slate-500 dark:text-slate-400">
              بيانات حقيقية محسوبة من ملفات الحجاج والمهام وسجل العمليات
            </span>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 sm:gap-6">
            {/* Chart 1: Pilgrim Requirements Completion by Pillar */}
            <div className="bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 sm:p-6 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm sm:text-base font-black text-slate-900 dark:text-white">
                    نسبة إنجاز متطلبات الحجاج
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    متوسط الاكتمال الفعلي لكل محور إلزامي
                  </p>
                </div>
                <span className="text-sm font-black font-mono tabular-nums text-amber-600 dark:text-amber-400">
                  {snapshot.averageOverallCompleteness}%
                </span>
              </div>

              {snapshot.requirementPillars.length === 0 ? (
                <div className="h-56 flex items-center justify-center text-xs text-slate-500">
                  لا توجد سجلات حجاج ضمن نطاق الفلترة الحالي
                </div>
              ) : (
                <div className="h-64 w-full" dir="ltr">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart
                      data={snapshot.requirementPillars}
                      layout="vertical"
                      margin={{ top: 4, right: 16, left: 16, bottom: 4 }}
                    >
                      <CartesianGrid strokeDasharray="3 3" stroke="rgba(148,163,184,0.2)" horizontal={false} />
                      <XAxis type="number" domain={[0, 100]} tickFormatter={(v) => `${v}%`} tick={{ fontSize: 11, fill: '#94A3B8' }} />
                      <YAxis
                        type="category"
                        dataKey="label"
                        width={115}
                        tick={{ fontSize: 11, fill: '#94A3B8' }}
                      />
                      <Tooltip
                        formatter={(value: any) => [`${value}%`, 'نسبة الإنجاز']}
                        contentStyle={{
                          backgroundColor: '#0B1221',
                          border: '1px solid #334155',
                          borderRadius: '12px',
                          color: '#fff',
                          fontSize: '12px',
                        }}
                      />
                      <Bar dataKey="averagePercentage" radius={[0, 6, 6, 0]} maxBarSize={22}>
                        {snapshot.requirementPillars.map((entry) => (
                          <Cell
                            key={entry.key}
                            fill={
                              entry.averagePercentage >= 80
                                ? '#16A34A'
                                : entry.averagePercentage >= 50
                                ? '#F59E0B'
                                : '#DC2626'
                            }
                          />
                        ))}
                      </Bar>
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              )}
            </div>

            {/* Chart 2: Department Performance */}
            <div className="bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 sm:p-6 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm sm:text-base font-black text-slate-900 dark:text-white">
                    أداء الأقسام
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    نسبة إنجاز المتطلبات والمهام المنجزة لكل قسم
                  </p>
                </div>
              </div>

              {snapshot.departmentPerformance.length === 0 ? (
                <div className="h-56 flex items-center justify-center text-xs text-slate-500">
                  لا توجد بيانات أقسام ضمن الفلتر المحدد
                </div>
              ) : (
                <div className="h-64 w-full" dir="ltr">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart
                      data={snapshot.departmentPerformance}
                      margin={{ top: 8, right: 12, left: 4, bottom: 16 }}
                    >
                      <CartesianGrid strokeDasharray="3 3" stroke="rgba(148,163,184,0.2)" vertical={false} />
                      <XAxis dataKey="shortLabel" tick={{ fontSize: 11, fill: '#94A3B8' }} />
                      <YAxis domain={[0, 100]} tickFormatter={(v) => `${v}%`} tick={{ fontSize: 11, fill: '#94A3B8' }} />
                      <Tooltip
                        formatter={(value: any) => [`${value}%`, 'جاهزية القسم']}
                        contentStyle={{
                          backgroundColor: '#0B1221',
                          border: '1px solid #334155',
                          borderRadius: '12px',
                          color: '#fff',
                          fontSize: '12px',
                        }}
                      />
                      <Bar dataKey="readinessPercentage" radius={[6, 6, 0, 0]} maxBarSize={36}>
                        {snapshot.departmentPerformance.map((entry) => (
                          <Cell
                            key={entry.department}
                            fill={
                              entry.readinessPercentage >= 80
                                ? '#16A34A'
                                : entry.readinessPercentage >= 50
                                ? '#D97706'
                                : '#DC2626'
                            }
                          />
                        ))}
                      </Bar>
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              )}
            </div>
          </div>

          {/* Row 2 of Performance: Tasks vs Requests + Response Speed */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 sm:gap-6">
            {/* Tasks Completed vs Overdue */}
            <div className="bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-black text-slate-900 dark:text-white">
                  المهام المكتملة والمتأخرة
                </h3>
                <button
                  type="button"
                  onClick={() =>
                    onDrillDown({ kind: 'journey_directory', directoryFilter: 'open_tasks' })
                  }
                  className="text-xs font-bold text-amber-600 dark:text-amber-400 hover:underline cursor-pointer"
                >
                  عرض المهام
                </button>
              </div>

              {taskPieData.length === 0 ? (
                <div className="h-40 flex flex-col items-center justify-center text-center text-xs text-slate-500 space-y-1">
                  <ListTodo className="w-6 h-6 text-slate-400" />
                  <span>لم تُضف مهام تشغيلية بعد على ملفات الحجاج</span>
                </div>
              ) : (
                <div className="h-44 w-full" dir="ltr">
                  <ResponsiveContainer width="100%" height="100%">
                    <PieChart>
                      <Pie
                        data={taskPieData}
                        dataKey="value"
                        nameKey="name"
                        innerRadius={42}
                        outerRadius={68}
                        paddingAngle={3}
                      >
                        {taskPieData.map((entry) => (
                          <Cell key={entry.name} fill={entry.color} />
                        ))}
                      </Pie>
                      <Tooltip
                        contentStyle={{
                          backgroundColor: '#0B1221',
                          border: '1px solid #334155',
                          borderRadius: '10px',
                          color: '#fff',
                          fontSize: '12px',
                        }}
                      />
                    </PieChart>
                  </ResponsiveContainer>
                </div>
              )}

              <div className="grid grid-cols-3 gap-2 pt-2 border-t border-slate-200 dark:border-slate-800 text-center">
                <div>
                  <div className="text-base font-black font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                    {snapshot.taskMetrics.completed}
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">مكتملة</div>
                </div>
                <div>
                  <div className="text-base font-black font-mono tabular-nums text-red-600 dark:text-red-400">
                    {snapshot.taskMetrics.overdue}
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">متأخرة</div>
                </div>
                <div>
                  <div className="text-base font-black font-mono tabular-nums text-slate-900 dark:text-white">
                    {snapshot.taskMetrics.completionRate}%
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">نسبة الإنجاز</div>
                </div>
              </div>
            </div>

            {/* Service Requests Resolved */}
            <div className="bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-black text-slate-900 dark:text-white">
                  الطلبات التي تم حلها
                </h3>
                <button
                  type="button"
                  onClick={() =>
                    onDrillDown({ kind: 'journey_directory', directoryFilter: 'open_requests' })
                  }
                  className="text-xs font-bold text-amber-600 dark:text-amber-400 hover:underline cursor-pointer"
                >
                  عرض الطلبات
                </button>
              </div>

              {requestPieData.length === 0 ? (
                <div className="h-40 flex flex-col items-center justify-center text-center text-xs text-slate-500 space-y-1">
                  <Headphones className="w-6 h-6 text-slate-400" />
                  <span>لا توجد طلبات خدمة عملاء مسجلة حالياً</span>
                </div>
              ) : (
                <div className="h-44 w-full" dir="ltr">
                  <ResponsiveContainer width="100%" height="100%">
                    <PieChart>
                      <Pie
                        data={requestPieData}
                        dataKey="value"
                        nameKey="name"
                        innerRadius={42}
                        outerRadius={68}
                        paddingAngle={3}
                      >
                        {requestPieData.map((entry) => (
                          <Cell key={entry.name} fill={entry.color} />
                        ))}
                      </Pie>
                      <Tooltip
                        contentStyle={{
                          backgroundColor: '#0B1221',
                          border: '1px solid #334155',
                          borderRadius: '10px',
                          color: '#fff',
                          fontSize: '12px',
                        }}
                      />
                    </PieChart>
                  </ResponsiveContainer>
                </div>
              )}

              <div className="grid grid-cols-3 gap-2 pt-2 border-t border-slate-200 dark:border-slate-800 text-center">
                <div>
                  <div className="text-base font-black font-mono tabular-nums text-emerald-600 dark:text-emerald-400">
                    {snapshot.requestMetrics.resolved}
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">تم حلها</div>
                </div>
                <div>
                  <div className="text-base font-black font-mono tabular-nums text-amber-600 dark:text-amber-400">
                    {snapshot.requestMetrics.open + snapshot.requestMetrics.inProgress}
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">مفتوحة</div>
                </div>
                <div>
                  <div className="text-base font-black font-mono tabular-nums text-slate-900 dark:text-white">
                    {snapshot.requestMetrics.resolutionRate}%
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">معدل الحل</div>
                </div>
              </div>
            </div>

            {/* Average Response Speed */}
            <div className="bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 flex flex-col justify-between space-y-4">
              <div className="space-y-1">
                <h3 className="text-sm font-black text-slate-900 dark:text-white">
                  متوسط سرعة الاستجابة
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {snapshot.responseSpeed.sourceLabel}
                </p>
              </div>

              <div className="py-4 text-center space-y-2">
                <Clock className="w-8 h-8 text-amber-500 mx-auto" />
                <div className="text-2xl sm:text-3xl font-black font-mono tabular-nums text-slate-900 dark:text-white">
                  {snapshot.responseSpeed.formattedLabel}
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {snapshot.responseSpeed.sampleSize > 0
                    ? `محسوب من ${snapshot.responseSpeed.sampleSize.toLocaleString('en-US')} عملية مكتملة`
                    : 'يُحسب تلقائياً عند إغلاق أول مهمة أو طلب خدمة أو اعتماد سداد'}
                </p>
              </div>

              <div className="pt-3 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs">
                <span className="text-slate-500 dark:text-slate-400">إجمالي السجلات المحلّلة</span>
                <span className="font-mono tabular-nums font-bold text-slate-900 dark:text-white">
                  {(
                    snapshot.taskMetrics.total +
                    snapshot.requestMetrics.total +
                    coreKpis.totalActivePilgrims
                  ).toLocaleString('en-US')}
                </span>
              </div>
            </div>
          </div>

          {/* Staff Performance Table (Compact High-Density RTL Grid) */}
          <div className="bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden">
            <div className="p-5 border-b border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h3 className="text-sm sm:text-base font-black text-slate-900 dark:text-white">
                  أداء الموظفين والمشرفين
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  تقييم فعلي يجمع الحجاج المسندين، إنجاز المهام، معالجة الطلبات، والنشاط المسجّل
                </p>
              </div>
              {accessScope.isGeneralAdmin && (
                <button
                  type="button"
                  onClick={() => onDrillDown({ kind: 'tab', tab: 'staff' })}
                  className="text-xs font-bold text-amber-600 dark:text-amber-400 hover:underline self-start sm:self-auto cursor-pointer"
                >
                  إدارة المشرفين
                </button>
              )}
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-right text-xs">
                <thead className="bg-slate-50 dark:bg-[#090F1E] text-slate-600 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                  <tr>
                    <th className="py-3 px-4 font-bold">الموظف / المشرف</th>
                    <th className="py-3 px-3 font-bold">القسم</th>
                    <th className="py-3 px-3 font-bold text-center">الحجاج المسندون</th>
                    <th className="py-3 px-3 font-bold text-center">جاهزية ملفاتهم</th>
                    <th className="py-3 px-3 font-bold text-center">مهام منجزة / متأخرة</th>
                    <th className="py-3 px-3 font-bold text-center">طلبات محلولة</th>
                    <th className="py-3 px-3 font-bold text-center">عمليات مسجلة</th>
                    <th className="py-3 px-4 font-bold text-left">مؤشر الأداء</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                  {snapshot.staffPerformance.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="py-8 text-center text-slate-500">
                        لا توجد بيانات مشرفين مطابقة لنطاق الفلترة الحالي
                      </td>
                    </tr>
                  ) : (
                    snapshot.staffPerformance.map((st) => (
                      <tr
                        key={st.staffId}
                        onClick={() =>
                          setFilters((prev) => ({
                            ...prev,
                            supervisor: prev.supervisor === st.staffId ? 'all' : st.staffId,
                          }))
                        }
                        className="hover:bg-slate-50 dark:hover:bg-slate-900/60 transition cursor-pointer"
                        title="اضغط لتصفية اللوحة على هذا المشرف"
                      >
                        <td className="py-3 px-4 font-bold text-slate-900 dark:text-white whitespace-nowrap">
                          {st.staffName}
                        </td>
                        <td className="py-3 px-3 text-slate-600 dark:text-slate-300 whitespace-nowrap">
                          {st.role}
                        </td>
                        <td className="py-3 px-3 text-center font-mono tabular-nums font-bold text-slate-900 dark:text-white">
                          {st.assignedPilgrimsCount}
                        </td>
                        <td className="py-3 px-3 text-center font-mono tabular-nums text-slate-700 dark:text-slate-300">
                          {st.assignedPilgrimsCount > 0 ? `${st.avgPilgrimReadiness}%` : '—'}
                        </td>
                        <td className="py-3 px-3 text-center font-mono tabular-nums">
                          <span className="text-emerald-600 dark:text-emerald-400 font-bold">
                            {st.tasksCompleted}
                          </span>
                          <span className="text-slate-400 mx-1">/</span>
                          <span
                            className={
                              st.tasksOverdue > 0
                                ? 'text-red-600 dark:text-red-400 font-bold'
                                : 'text-slate-500'
                            }
                          >
                            {st.tasksOverdue}
                          </span>
                        </td>
                        <td className="py-3 px-3 text-center font-mono tabular-nums text-slate-700 dark:text-slate-300">
                          {st.requestsResolved}
                        </td>
                        <td className="py-3 px-3 text-center font-mono tabular-nums text-slate-700 dark:text-slate-300">
                          {st.recentActionsCount}
                        </td>
                        <td className="py-3 px-4 text-left">
                          <div className="inline-flex items-center gap-2">
                            <div className="w-16 h-1.5 bg-slate-200 dark:bg-slate-800 rounded-full overflow-hidden">
                              <div
                                className={`h-full ${
                                  st.efficiencyScore >= 80
                                    ? 'bg-emerald-500'
                                    : st.efficiencyScore >= 50
                                    ? 'bg-amber-500'
                                    : 'bg-slate-400'
                                }`}
                                style={{ width: `${st.efficiencyScore}%` }}
                              />
                            </div>
                            <span className="font-mono tabular-nums font-bold text-slate-900 dark:text-white w-9 text-left">
                              {st.efficiencyScore}%
                            </span>
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};

// ============================================================================
// Sub-Components (Single-Elevation, Zero-Pill, Tabular Numbers)
// ============================================================================

const KpiButtonCard: React.FC<{
  label: string;
  value: number;
  subtext: string;
  tone: 'navy' | 'sky' | 'emerald' | 'amber' | 'crimson' | 'neutral';
  icon: React.ReactNode;
  onClick: () => void;
}> = ({ label, value, subtext, tone, icon, onClick }) => {
  const valueToneClass: Record<typeof tone, string> = {
    navy: 'text-slate-900 dark:text-white',
    sky: 'text-sky-700 dark:text-sky-400',
    emerald: 'text-emerald-700 dark:text-emerald-400',
    amber: 'text-amber-700 dark:text-amber-400',
    crimson: 'text-red-700 dark:text-red-400',
    neutral: 'text-slate-800 dark:text-slate-200',
  };

  return (
    <button
      type="button"
      onClick={onClick}
      className="text-right bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-800 hover:border-amber-500/70 dark:hover:border-amber-500/60 rounded-2xl p-4 sm:p-5 transition group cursor-pointer flex flex-col justify-between gap-2.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-bold text-slate-600 dark:text-slate-300 truncate">
          {label}
        </span>
        <span className="text-slate-400 group-hover:text-amber-500 transition-colors shrink-0">
          {icon}
        </span>
      </div>

      <div className={`text-2xl sm:text-3xl font-black font-mono tabular-nums ${valueToneClass[tone]}`}>
        {value.toLocaleString('en-US')}
      </div>

      <div className="flex items-center justify-between gap-1 text-[11px] text-slate-500 dark:text-slate-400">
        <span className="truncate">{subtext}</span>
        <ArrowUpLeft className="w-3.5 h-3.5 shrink-0 opacity-0 group-hover:opacity-100 text-amber-500 transition-opacity" />
      </div>
    </button>
  );
};

const FinancialStatTile: React.FC<{
  label: string;
  value: string;
  tone: 'navy' | 'emerald' | 'amber' | 'crimson' | 'neutral';
  onClick: () => void;
}> = ({ label, value, tone, onClick }) => {
  const toneClass: Record<typeof tone, string> = {
    navy: 'text-slate-900 dark:text-white',
    emerald: 'text-emerald-700 dark:text-emerald-400',
    amber: 'text-amber-700 dark:text-amber-400',
    crimson: 'text-red-700 dark:text-red-400',
    neutral: 'text-slate-800 dark:text-slate-200',
  };

  return (
    <button
      type="button"
      onClick={onClick}
      className="text-right bg-slate-50/70 dark:bg-[#090F1E] border border-slate-200 dark:border-slate-800 hover:border-amber-500/60 rounded-xl p-3.5 sm:p-4 transition group cursor-pointer space-y-1.5"
    >
      <div className="flex items-center justify-between gap-1">
        <span className="text-[11px] font-bold text-slate-500 dark:text-slate-400 truncate">
          {label}
        </span>
        <ArrowUpLeft className="w-3.5 h-3.5 text-slate-400 group-hover:text-amber-500 transition-colors shrink-0" />
      </div>
      <div className={`text-base sm:text-lg font-black font-mono tabular-nums ${toneClass[tone]}`}>
        {value}
      </div>
    </button>
  );
};

const CompactMetricButton: React.FC<{
  label: string;
  value: number;
  subNote?: string;
  highlightTone?: 'emerald' | 'amber' | 'crimson';
  icon: React.ReactNode;
  onClick: () => void;
}> = ({ label, value, subNote, highlightTone, icon, onClick }) => {
  const valClass =
    highlightTone === 'crimson'
      ? 'text-red-700 dark:text-red-400'
      : highlightTone === 'amber'
      ? 'text-amber-700 dark:text-amber-400'
      : highlightTone === 'emerald'
      ? 'text-emerald-700 dark:text-emerald-400'
      : 'text-slate-900 dark:text-white';

  return (
    <button
      type="button"
      onClick={onClick}
      className="text-right bg-slate-50/70 dark:bg-[#090F1E] border border-slate-200 dark:border-slate-800 hover:border-amber-500/60 rounded-xl p-3.5 transition group cursor-pointer space-y-1.5"
    >
      <div className="flex items-center justify-between gap-1.5">
        <span className="text-xs font-bold text-slate-600 dark:text-slate-300 truncate">
          {label}
        </span>
        <span className="shrink-0">{icon}</span>
      </div>
      <div className={`text-xl sm:text-2xl font-black font-mono tabular-nums ${valClass}`}>
        {value.toLocaleString('en-US')}
      </div>
      {subNote && (
        <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">{subNote}</div>
      )}
    </button>
  );
};
