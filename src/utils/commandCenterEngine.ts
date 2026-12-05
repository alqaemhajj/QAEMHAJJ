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
  CompletenessCategoryKey,
  JourneyCompletenessBreakdown,
  JourneyRequirementsConfig,
  JourneyServiceRequestItem,
  JourneyTaskItem,
  PilgrimJourneyRecord,
} from '../types/pilgrimJourney';
import {
  calculateJourneyCompleteness,
  computePilgrimFinancialSummary,
  createDefaultRequirementsConfig,
  deriveCurrentJourneyStage,
  hydrateJourneyRecordWithLivePilgrim,
  isAirPackageOrPilgrim,
  resolveJourneyAccessPolicy,
  resolvePackageRequirementsProfile,
  resolvePilgrimFileNumber,
  resolvePilgrimFullName,
  resolvePilgrimSeasonYear,
} from './pilgrimJourneyEngine';
import { canPerformOperation, isGeneralAdminUser, normalizeOfficialRole } from './rbac';
import type { CrmSettingsConfig, CrmTicket } from '../types/crm';
import type {
  OperationalBus,
  OperationalFlight,
  OperationalGroup,
  OperationalHotel,
} from '../types/operations';
import { evaluateTicketSla } from './crmEngine';
import { getPilgrimRoomForLocation } from './operationsEngine';

// ============================================================================
// 1. Types & Contracts for Command & Control Center
// ============================================================================

export type CommandCenterPeriodFilter = 'all' | 'today' | '7d' | '30d' | '90d';

export interface CommandCenterFilters {
  season: string; // 'all' | '1448' | ...
  packageTitle: string; // 'all' | package title
  group: string; // 'all' | groupNumber / groupName / busNumber
  department: 'all' | OfficialAdminRole;
  supervisor: string; // 'all' | supervisor name or id
  period: CommandCenterPeriodFilter;
}

export const DEFAULT_COMMAND_CENTER_FILTERS: CommandCenterFilters = {
  season: 'all',
  packageTitle: 'all',
  group: 'all',
  department: 'all',
  supervisor: 'all',
  period: 'all',
};

export interface CommandCenterAccessScope {
  role: OfficialAdminRole;
  isGeneralAdmin: boolean;
  canViewCoreOperations: boolean;
  canViewFinance: boolean;
  canViewTransportHousing: boolean;
  canViewPerformance: boolean;
  canRegisterPilgrim: boolean;
  canManageGroups: boolean;
  canViewReports: boolean;
  canViewServiceRequests: boolean;
}

export type CommandCenterAlertSeverity = 'critical' | 'high' | 'medium';

export type CommandCenterAlertCategory =
  | 'critical_requirements'
  | 'overdue_task'
  | 'incomplete_flight'
  | 'seat_issue'
  | 'housing_gap'
  | 'unhandled_complaint'
  | 'financial_review';

export type CommandCenterDrillDownTarget =
  | { kind: 'tab'; tab: 'pilgrims'; statusFilter?: string; paymentDeclarationFilter?: 'all' | 'paid' | 'reported' | 'approved' | 'unpaid'; searchQuery?: string }
  | { kind: 'tab'; tab: 'serviceCenter' }
  | { kind: 'tab'; tab: 'groupsOps' }
  | { kind: 'tab'; tab: 'busBoarding'; busFilter?: string }
  | { kind: 'tab'; tab: 'flightsList'; flightFilter?: 'flight_pilgrims' | 'assigned' | 'unassigned' }
  | { kind: 'tab'; tab: 'housingList'; housingFilter?: 'all' | 'both_assigned' | 'makkah_unassigned' | 'madinah_unassigned' | 'mina_unassigned' | 'unassigned' | 'madinah_private_requested' }
  | { kind: 'tab'; tab: 'paymentsList'; financeFilter?: 'confirmed' | 'all' }
  | { kind: 'tab'; tab: 'feedback' }
  | { kind: 'tab'; tab: 'staff' }
  | { kind: 'journey_directory'; directoryFilter: 'all' | 'incomplete' | 'ready' | 'open_tasks' | 'open_requests' }
  | { kind: 'journey_file'; pilgrimId: string; focusTab?: 'personal_contact' | 'booking' | 'finance' | 'documents' | 'transport' | 'housing' | 'group_supervisor' | 'admin_requirements' | 'tasks' | 'service_requests' | 'admin_notes' | 'audit_log' }
  | { kind: 'action'; action: 'register_pilgrim' | 'open_reports' };

export interface CommandCenterAlertItem {
  id: string;
  category: CommandCenterAlertCategory;
  categoryLabel: string;
  severity: CommandCenterAlertSeverity;
  severityWeight: number; // higher = more urgent
  title: string;
  description: string;
  department: OfficialAdminRole;
  dueDate?: string; // ISO YYYY-MM-DD or ISO timestamp
  isOverdue?: boolean;
  affectedCount: number;
  pilgrimId?: string;
  pilgrimName?: string;
  drillDown: CommandCenterDrillDownTarget;
}

export interface CoreOperationalKPIs {
  totalActivePilgrims: number;
  newlyRegisteredPilgrims: number; // within selected period or last 7 days
  confirmedBookings: number;
  underReviewBookings: number;
  incompleteRequirementsPilgrims: number;
  readyForTravelPilgrims: number;
  overdueTasksCount: number;
  openRequestsCount: number;
}

export interface FinancialKPIs {
  totalBookingValue: number;
  totalCollectedAmount: number;
  totalRemainingAmount: number;
  collectionRatePercentage: number;
  incompletePaymentPilgrimsCount: number;
  financialReviewNeededCount: number;
}

export interface TransportHousingKPIs {
  airPilgrimsCount: number;
  busPilgrimsCount: number;
  incompleteTicketsCount: number;
  unassignedSeatsCount: number;
  seatConflictsCount: number;
  unhousedPilgrimsCount: number;
  occupiedRoomsCount: number;
  availableRoomsCount: number;
  estimatedTotalRoomPool: number;
  roomsWithOpenBedsCount: number;
  // Exact Phase 5 live operational inventory metrics
  totalGroupsCount: number;
  groupedPilgrimsCount: number;
  ungroupedPilgrimsCount: number;
  totalBusesCount: number;
  assignedBusSeatsCount: number;
  totalBusSeatsCapacity: number;
  busSeatOccupancyRate: number;
  totalFlightsCount: number;
  totalHotelsCount: number;
  totalHotelRoomsCount: number;
  totalHotelBedsCapacity: number;
  occupiedHotelBedsCount: number;
  hotelOccupancyRate: number;
  transportCompletenessRate: number;
  housingCompletenessRate: number;
}

export interface RequirementPillarProgress {
  key: CompletenessCategoryKey;
  label: string;
  averagePercentage: number;
  completedCount: number;
  totalCount: number;
}

export interface DepartmentPerformanceItem {
  department: OfficialAdminRole;
  shortLabel: string;
  readinessPercentage: number;
  completedCount: number;
  pendingCount: number;
  overdueCount: number;
}

export interface StaffPerformanceItem {
  staffId: string;
  staffName: string;
  role: OfficialAdminRole;
  assignedPilgrimsCount: number;
  avgPilgrimReadiness: number;
  tasksCompleted: number;
  tasksOverdue: number;
  requestsResolved: number;
  recentActionsCount: number;
  efficiencyScore: number;
}

export interface TaskBreakdownMetrics {
  total: number;
  completed: number;
  inProgress: number;
  overdue: number;
  pending: number;
  completionRate: number;
}

export interface RequestBreakdownMetrics {
  total: number;
  resolved: number;
  open: number;
  inProgress: number;
  overdue: number;
  managementInterventionCount: number;
  resolutionRate: number;
}

export interface ResponseSpeedMetrics {
  averageHours: number | null;
  formattedLabel: string;
  sampleSize: number;
  sourceLabel: string;
}

export interface CommandCenterFilterOptions {
  seasons: string[];
  packages: string[];
  groups: string[];
  supervisors: Array<{ id: string; name: string; role: string }>;
  departments: OfficialAdminRole[];
}

export interface CommandCenterSnapshot {
  generatedAt: string;
  accessScope: CommandCenterAccessScope;
  excludedCancelledCount: number;
  coreKpis: CoreOperationalKPIs;
  financialKpis: FinancialKPIs | null; // null if caller lacks finance view permission
  transportHousingKpis: TransportHousingKPIs;
  requirementPillars: RequirementPillarProgress[];
  departmentPerformance: DepartmentPerformanceItem[];
  staffPerformance: StaffPerformanceItem[];
  taskMetrics: TaskBreakdownMetrics;
  requestMetrics: RequestBreakdownMetrics;
  responseSpeed: ResponseSpeedMetrics;
  alerts: CommandCenterAlertItem[];
  filterOptions: CommandCenterFilterOptions;
  averageOverallCompleteness: number;
}

// ============================================================================
// 2. Access Scope & RBAC Resolver
// ============================================================================

export function resolveCommandCenterAccessScope(
  currentAdminUser: AdminUser | null | undefined,
  campaignSettings?: CampaignSettings | null
): CommandCenterAccessScope {
  const role = normalizeOfficialRole(currentAdminUser?.role, currentAdminUser?.username);
  const isGeneral = isGeneralAdminUser(currentAdminUser);
  const templates = campaignSettings?.rolePermissionTemplates;
  const journeyPolicy = resolveJourneyAccessPolicy(currentAdminUser);

  const canViewFinance =
    isGeneral ||
    journeyPolicy.canViewFinancialDetails ||
    canPerformOperation(currentAdminUser, 'finance', 'view', templates) ||
    Boolean(currentAdminUser?.permissions?.manageFinance);

  const canViewPilgrims =
    isGeneral ||
    canPerformOperation(currentAdminUser, 'pilgrims', 'view', templates) ||
    Boolean(currentAdminUser?.permissions?.managePilgrims);

  const canViewTransportHousing =
    isGeneral ||
    canPerformOperation(currentAdminUser, 'housing_transport', 'view', templates) ||
    canViewPilgrims ||
    role === 'الإشراف الديني';

  const canRegisterPilgrim =
    isGeneral ||
    canPerformOperation(currentAdminUser, 'pilgrims', 'create', templates) ||
    Boolean(currentAdminUser?.permissions?.managePilgrims);

  const canManageGroups =
    isGeneral ||
    canPerformOperation(currentAdminUser, 'housing_transport', 'edit', templates) ||
    Boolean(currentAdminUser?.permissions?.managePilgrims);

  const canViewReports =
    isGeneral ||
    canPerformOperation(currentAdminUser, 'pilgrims', 'export', templates) ||
    canPerformOperation(currentAdminUser, 'finance', 'export', templates) ||
    canViewPilgrims ||
    canViewFinance;

  return {
    role,
    isGeneralAdmin: isGeneral,
    canViewCoreOperations: Boolean(currentAdminUser),
    canViewFinance,
    canViewTransportHousing,
    canViewPerformance: Boolean(currentAdminUser),
    canRegisterPilgrim,
    canManageGroups,
    canViewReports,
    canViewServiceRequests: Boolean(currentAdminUser),
  };
}

// ============================================================================
// 3. Date, Period & Matching Helpers
// ============================================================================

function parseTimestampMs(raw?: string): number | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? null : parsed;
}

function getPeriodCutoffMs(period: CommandCenterPeriodFilter, nowMs: number): number | null {
  if (period === 'all') return null;
  const dayMs = 24 * 60 * 60 * 1000;
  if (period === 'today') {
    const startOfDay = new Date(nowMs);
    startOfDay.setHours(0, 0, 0, 0);
    return startOfDay.getTime();
  }
  if (period === '7d') return nowMs - 7 * dayMs;
  if (period === '30d') return nowMs - 30 * dayMs;
  if (period === '90d') return nowMs - 90 * dayMs;
  return null;
}

function isWithinPeriod(rawDate: string | undefined, cutoffMs: number | null): boolean {
  if (cutoffMs === null) return true;
  const ts = parseTimestampMs(rawDate);
  if (ts === null) return false;
  return ts >= cutoffMs;
}

function isPilgrimExcludedOrCancelled(p: Partial<Pilgrim>): boolean {
  const st = String(p.status || '').trim();
  return (
    Boolean(p.isDeleted) ||
    st === 'محذوف' ||
    st === 'مرفوض' ||
    st === 'معتذر' ||
    st === 'ملغي' ||
    st === 'ملغى'
  );
}

function isTaskOverdue(task: JourneyTaskItem, todayYmd: string): boolean {
  if (task.status === 'done') return false;
  if (!task.dueDate || !task.dueDate.trim()) return false;
  const due = task.dueDate.trim().slice(0, 10);
  return due < todayYmd;
}

function mapTaskDepartmentToRole(dept?: string): OfficialAdminRole {
  const s = String(dept || '').trim();
  if (s === 'المالية' || s === 'الإشراف المالي') return 'الإشراف المالي';
  if (s === 'الديني' || s === 'الإرشاد الديني' || s === 'الإشراف الديني') return 'الإشراف الديني';
  if (s === 'الثقافي' || s === 'الإشراف الثقافي') return 'الإشراف الثقافي';
  if (s === 'الإدارة العامة') return 'الإدارة العامة';
  return 'الإشراف المكتبي';
}

function matchPackageForPilgrim(pilgrim: Pilgrim, packages: HajjPackage[]): HajjPackage | null {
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

function resolvePilgrimGroupLabel(pilgrim: Pilgrim): string {
  const grp = (pilgrim.groupNumber || pilgrim.groupName || '').trim();
  if (grp) return grp;
  const bus = (pilgrim.busNumber || '').trim();
  if (bus) return bus;
  return '';
}

function formatResponseHours(avgHours: number | null): string {
  if (avgHours === null || !Number.isFinite(avgHours)) return 'لا توجد بيانات كافية';
  if (avgHours < 1) {
    const mins = Math.max(1, Math.round(avgHours * 60));
    return `${mins} دقيقة`;
  }
  if (avgHours < 24) {
    return `${avgHours.toFixed(1)} ساعة`;
  }
  const days = avgHours / 24;
  return `${days.toFixed(1)} يوم`;
}

// ============================================================================
// 4. Main Command & Control Snapshot Computation Engine (100% Real Data)
// ============================================================================

export function computeCommandCenterSnapshot(params: {
  pilgrims: Pilgrim[];
  journeyRecordsMap: Record<string, PilgrimJourneyRecord>;
  packages: HajjPackage[];
  adminUsers: AdminUser[];
  activityLogs: ActivityLog[];
  feedback: PilgrimFeedback[];
  seasons?: HajjSeason[];
  requirementsConfig?: JourneyRequirementsConfig | null;
  campaignSettings?: CampaignSettings | null;
  crmTickets?: CrmTicket[];
  crmConfig?: CrmSettingsConfig | null;
  operationalGroups?: OperationalGroup[];
  operationalBuses?: OperationalBus[];
  operationalFlights?: OperationalFlight[];
  operationalHotels?: OperationalHotel[];
  currentAdminUser: AdminUser | null;
  filters?: Partial<CommandCenterFilters>;
  now?: Date;
}): CommandCenterSnapshot {
  const nowDate = params.now || new Date();
  const nowMs = nowDate.getTime();
  const todayYmd = nowDate.toISOString().slice(0, 10);

  const filters: CommandCenterFilters = {
    ...DEFAULT_COMMAND_CENTER_FILTERS,
    ...(params.filters || {}),
  };

  const accessScope = resolveCommandCenterAccessScope(
    params.currentAdminUser,
    params.campaignSettings
  );
  const reqConfig = params.requirementsConfig || createDefaultRequirementsConfig();
  const allPilgrims = params.pilgrims || [];
  const packages = params.packages || [];
  const adminUsers = params.adminUsers || [];
  const activityLogs = params.activityLogs || [];
  const feedbackList = params.feedback || [];
  const liveCrmTickets = params.crmTickets || [];
  const crmConfig = params.crmConfig || null;
  const opGroups = params.operationalGroups || [];
  const opBuses = params.operationalBuses || [];
  const opFlights = params.operationalFlights || [];
  const opHotels = params.operationalHotels || [];

  // Step A: Strictly separate Active vs Cancelled/Excluded records
  const activePool: Pilgrim[] = [];
  let excludedCancelledCount = 0;
  for (const p of allPilgrims) {
    if (isPilgrimExcludedOrCancelled(p)) {
      excludedCancelledCount += 1;
    } else {
      activePool.push(p);
    }
  }

  // Build dynamic filter options from ALL active records (before applying current filters)
  const seasonsSet = new Set<string>();
  for (const s of params.seasons || []) {
    if (s.hijriYear) seasonsSet.add(String(s.hijriYear).trim());
  }
  const packagesSet = new Set<string>(packages.map((p) => p.title.trim()).filter(Boolean));
  const groupsSet = new Set<string>();
  const supervisorsMap = new Map<string, { id: string; name: string; role: string }>();

  for (const u of adminUsers) {
    if (u.status === 'suspended') continue;
    supervisorsMap.set(u.id, {
      id: u.id,
      name: u.fullName || u.username,
      role: normalizeOfficialRole(u.role, u.username),
    });
  }

  for (const p of activePool) {
    seasonsSet.add(resolvePilgrimSeasonYear(p));
    if (p.selectedPackage?.trim()) packagesSet.add(p.selectedPackage.trim());
    const grp = resolvePilgrimGroupLabel(p);
    if (grp) groupsSet.add(grp);
    if (p.assignedSupervisorName?.trim()) {
      const supKey = p.assignedSupervisorId || p.assignedSupervisorName.trim();
      if (!supervisorsMap.has(supKey)) {
        supervisorsMap.set(supKey, {
          id: supKey,
          name: p.assignedSupervisorName.trim(),
          role: 'الإشراف المكتبي',
        });
      }
    }
  }

  const filterOptions: CommandCenterFilterOptions = {
    seasons: Array.from(seasonsSet).sort((a, b) => b.localeCompare(a)),
    packages: Array.from(packagesSet),
    groups: Array.from(groupsSet).sort((a, b) => a.localeCompare(b, 'ar')),
    supervisors: Array.from(supervisorsMap.values()),
    departments: [
      'الإدارة العامة',
      'الإشراف المكتبي',
      'الإشراف المالي',
      'الإشراف الديني',
      'الإشراف الثقافي',
    ],
  };

  // Step B: Apply Active Dashboard Filters
  const periodCutoffMs = getPeriodCutoffMs(filters.period, nowMs);
  const recent7dCutoffMs = nowMs - 7 * 24 * 60 * 60 * 1000;

  const filteredPilgrims = activePool.filter((p) => {
    if (filters.season !== 'all' && resolvePilgrimSeasonYear(p) !== filters.season) {
      return false;
    }
    if (filters.packageTitle !== 'all') {
      const pPkg = (p.selectedPackage || p.packageType || '').trim();
      if (pPkg !== filters.packageTitle) return false;
    }
    if (filters.group !== 'all') {
      const pGrp = resolvePilgrimGroupLabel(p);
      if (pGrp !== filters.group) return false;
    }
    if (filters.supervisor !== 'all') {
      const supMatch =
        (p.assignedSupervisorId && p.assignedSupervisorId === filters.supervisor) ||
        (p.assignedSupervisorName && p.assignedSupervisorName.trim() === filters.supervisor);
      if (!supMatch) return false;
    }
    if (periodCutoffMs !== null && !isWithinPeriod(p.createdAt, periodCutoffMs)) {
      return false;
    }
    return true;
  });

  // Step C: Hydrate Journey Records & Evaluate Dynamic Completeness per Filtered Pilgrim
  interface EvaluatedPilgrim {
    pilgrim: Pilgrim;
    pkg: HajjPackage | null;
    record: PilgrimJourneyRecord;
    completeness: JourneyCompletenessBreakdown;
    stageId: string;
    isAir: boolean;
    financial: ReturnType<typeof computePilgrimFinancialSummary>;
  }

  const evaluated: EvaluatedPilgrim[] = filteredPilgrims.map((pilgrim) => {
    const pkg = matchPackageForPilgrim(pilgrim, packages);
    const profile = resolvePackageRequirementsProfile(pilgrim, pkg, reqConfig);
    const existingRecord = params.journeyRecordsMap[pilgrim.id] || null;
    const record = hydrateJourneyRecordWithLivePilgrim(pilgrim, existingRecord, profile);
    const completeness = calculateJourneyCompleteness(pilgrim, record, pkg, reqConfig);
    const stage = deriveCurrentJourneyStage(pilgrim, completeness);
    const isAir = isAirPackageOrPilgrim(pilgrim, pkg);
    const financial = computePilgrimFinancialSummary(pilgrim, pkg);
    return {
      pilgrim,
      pkg,
      record,
      completeness,
      stageId: stage.id,
      isAir,
      financial,
    };
  });

  // Step D: Section 1 — Core Operational KPIs + Tasks & Requests Aggregation
  let newlyRegisteredPilgrims = 0;
  let confirmedBookings = 0;
  let underReviewBookings = 0;
  let incompleteRequirementsPilgrims = 0;
  let readyForTravelPilgrims = 0;

  let totalTasks = 0;
  let completedTasks = 0;
  let inProgressTasks = 0;
  let overdueTasksCount = 0;
  let pendingTasks = 0;

  let totalRequests = 0;
  let resolvedRequests = 0;
  let openRequests = 0;
  let inProgressRequests = 0;

  const responseDurationHours: number[] = [];
  let responseSourceLabel = 'من طلبات خدمة الحجاج والمهام المنجزة';

  // Financial accumulators
  let totalBookingValue = 0;
  let totalCollectedAmount = 0;
  let totalRemainingAmount = 0;
  let incompletePaymentPilgrimsCount = 0;
  let financialReviewNeededCount = 0;

  // Transport & Housing accumulators
  let airPilgrimsCount = 0;
  let busPilgrimsCount = 0;
  let incompleteTicketsCount = 0;
  let unassignedSeatsCount = 0;
  let unhousedPilgrimsCount = 0;

  const seatOccupancyMap = new Map<string, Pilgrim[]>();
  const roomOccupancyMap = new Map<string, number>();

  // Pillar accumulators
  const pillarTotals = new Map<
    CompletenessCategoryKey,
    { label: string; sumPct: number; completedCount: number; totalCount: number }
  >();

  // Department accumulators
  const deptStats = new Map<
    OfficialAdminRole,
    { shortLabel: string; completed: number; pending: number; overdue: number }
  >([
    ['الإدارة العامة', { shortLabel: 'الإدارة العامة', completed: 0, pending: 0, overdue: 0 }],
    ['الإشراف المكتبي', { shortLabel: 'المكتبي والوثائق', completed: 0, pending: 0, overdue: 0 }],
    ['الإشراف المالي', { shortLabel: 'الإشراف المالي', completed: 0, pending: 0, overdue: 0 }],
    ['الإشراف الديني', { shortLabel: 'الإشراف الديني', completed: 0, pending: 0, overdue: 0 }],
    ['الإشراف الثقافي', { shortLabel: 'الإشراف الثقافي', completed: 0, pending: 0, overdue: 0 }],
  ]);

  // Alerts collector
  const alerts: CommandCenterAlertItem[] = [];

  // Staff stats accumulator
  const staffMap = new Map<
    string,
    {
      staffId: string;
      staffName: string;
      role: OfficialAdminRole;
      assignedPilgrims: number;
      readinessSum: number;
      tasksCompleted: number;
      tasksOverdue: number;
      requestsResolved: number;
      recentActions: number;
    }
  >();

  for (const u of adminUsers) {
    if (u.status === 'suspended') continue;
    const uRole = normalizeOfficialRole(u.role, u.username);
    if (filters.department !== 'all' && uRole !== filters.department) continue;
    staffMap.set(u.id, {
      staffId: u.id,
      staffName: u.fullName || u.username,
      role: uRole,
      assignedPilgrims: 0,
      readinessSum: 0,
      tasksCompleted: 0,
      tasksOverdue: 0,
      requestsResolved: 0,
      recentActions: 0,
    });
  }

  const findOrEnsureStaff = (nameOrId?: string, fallbackRole: OfficialAdminRole = 'الإشراف المكتبي') => {
    const key = String(nameOrId || '').trim();
    if (!key) return null;
    if (staffMap.has(key)) return staffMap.get(key)!;
    for (const entry of staffMap.values()) {
      if (entry.staffName.trim().toLowerCase() === key.toLowerCase()) {
        return entry;
      }
    }
    if (filters.department !== 'all' && fallbackRole !== filters.department) return null;
    const created = {
      staffId: `ext_${key}`,
      staffName: key,
      role: fallbackRole,
      assignedPilgrims: 0,
      readinessSum: 0,
      tasksCompleted: 0,
      tasksOverdue: 0,
      requestsResolved: 0,
      recentActions: 0,
    };
    staffMap.set(created.staffId, created);
    return created;
  };

  let overallCompletenessSum = 0;

  for (const ev of evaluated) {
    const { pilgrim, record, completeness, stageId, isAir, financial } = ev;
    const fullName = resolvePilgrimFullName(pilgrim);
    overallCompletenessSum += completeness.percentage;

    // Newly registered check (last 7 days or within active period if narrower)
    const regTs = parseTimestampMs(pilgrim.createdAt);
    if (regTs !== null && regTs >= (periodCutoffMs !== null ? Math.max(periodCutoffMs, recent7dCutoffMs) : recent7dCutoffMs)) {
      newlyRegisteredPilgrims += 1;
    }

    // Booking status classification
    if (
      pilgrim.status === 'مكتمل الدفع' ||
      pilgrim.status === 'مقبول ومؤكد' ||
      pilgrim.status === 'تم القبول' ||
      pilgrim.status === 'مكتمل'
    ) {
      confirmedBookings += 1;
    } else if (pilgrim.status === 'قيد المراجعة') {
      underReviewBookings += 1;
    }

    // Completeness & Travel Readiness
    const isReady =
      completeness.percentage === 100 ||
      stageId === 'ready_for_departure' ||
      stageId === 'in_rituals' ||
      stageId === 'completed';
    if (isReady) {
      readyForTravelPilgrims += 1;
    } else {
      incompleteRequirementsPilgrims += 1;
    }

    // Critical requirements alert (completeness < 50% OR has rejected mandatory document)
    const rejectedMandatoryDoc = (record.documents || []).find(
      (d) => d.mandatory && d.status === 'rejected'
    );
    if (rejectedMandatoryDoc) {
      alerts.push({
        id: `alert_doc_${pilgrim.id}_${rejectedMandatoryDoc.key}`,
        category: 'critical_requirements',
        categoryLabel: 'متطلبات حرجة',
        severity: 'critical',
        severityWeight: 95,
        title: `مستند إلزامي مرفوض: ${fullName}`,
        description: `تم رفض «${rejectedMandatoryDoc.title}» (${rejectedMandatoryDoc.rejectionReason || 'يرجى استكمال البديل'}).`,
        department: 'الإشراف المكتبي',
        affectedCount: 1,
        pilgrimId: pilgrim.id,
        pilgrimName: fullName,
        drillDown: { kind: 'journey_file', pilgrimId: pilgrim.id, focusTab: 'documents' },
      });
    } else if (completeness.percentage < 50 && completeness.missingSummary.length > 0) {
      alerts.push({
        id: `alert_critreq_${pilgrim.id}`,
        category: 'critical_requirements',
        categoryLabel: 'متطلبات حرجة',
        severity: completeness.percentage < 30 ? 'critical' : 'high',
        severityWeight: completeness.percentage < 30 ? 88 : 72,
        title: `نقص حرج في المتطلبات (${completeness.percentage}%): ${fullName}`,
        description: `المتطلبات الناقصة: ${completeness.missingSummary.slice(0, 3).join('، ')}`,
        department: 'الإشراف المكتبي',
        affectedCount: completeness.missingSummary.length,
        pilgrimId: pilgrim.id,
        pilgrimName: fullName,
        drillDown: { kind: 'journey_file', pilgrimId: pilgrim.id, focusTab: 'admin_requirements' },
      });
    }

    // Financial calculations (from unified computePilgrimFinancialSummary)
    totalBookingValue += financial.totalPrice;
    totalCollectedAmount += financial.totalPaid;
    totalRemainingAmount += financial.remaining;
    if (!financial.isFullyPaid) {
      incompletePaymentPilgrimsCount += 1;
      deptStats.get('الإشراف المالي')!.pending += 1;
    } else {
      deptStats.get('الإشراف المالي')!.completed += 1;
    }

    const needsFinancialReview =
      (Boolean(pilgrim.paymentReportedByPilgrim) && !Boolean(pilgrim.paymentApprovedByAdmin) && !financial.isFullyPaid) ||
      (financial.totalPaid > 0 && !financial.isFullyPaid && pilgrim.status === 'قيد المراجعة') ||
      (Boolean(pilgrim.transferAmount) && !Boolean(pilgrim.paymentReceived));

    if (needsFinancialReview) {
      financialReviewNeededCount += 1;
      deptStats.get('الإشراف المالي')!.overdue += 1;
      if (accessScope.canViewFinance) {
        alerts.push({
          id: `alert_fin_${pilgrim.id}`,
          category: 'financial_review',
          categoryLabel: 'مراجعة مالية',
          severity: pilgrim.paymentReportedByPilgrim ? 'critical' : 'high',
          severityWeight: pilgrim.paymentReportedByPilgrim ? 92 : 76,
          title: `عملية مالية تحتاج مراجعة: ${fullName}`,
          description: pilgrim.paymentReportedByPilgrim
            ? 'أبلغ الحاج عن سداد الباقة وبانتظار مطابقة واعتماد الإشراف المالي.'
            : `متبقي ${financial.remaining.toLocaleString('en-US')} ر.س والحجز قيد المراجعة.`,
          department: 'الإشراف المالي',
          dueDate: pilgrim.paymentReportedDate || pilgrim.paymentReceiptDate,
          affectedCount: 1,
          pilgrimId: pilgrim.id,
          pilgrimName: fullName,
          drillDown: { kind: 'journey_file', pilgrimId: pilgrim.id, focusTab: 'finance' },
        });
      }
    }

    // Response time fallback from payment approval timestamp if available
    if (pilgrim.paymentReportedAt && pilgrim.paymentApprovedAt) {
      const startMs = parseTimestampMs(pilgrim.paymentReportedAt);
      const endMs = parseTimestampMs(pilgrim.paymentApprovedAt);
      if (startMs !== null && endMs !== null && endMs >= startMs) {
        responseDurationHours.push((endMs - startMs) / (1000 * 60 * 60));
      }
    }

    // Transport & Housing calculations
    if (isAir) {
      airPilgrimsCount += 1;
      const missingFlightParts: string[] = [];
      if (!pilgrim.flightNumberOutbound?.trim()) missingFlightParts.push('رحلة الذهاب');
      if (!pilgrim.flightNumberReturn?.trim()) missingFlightParts.push('رحلة العودة');
      if (!pilgrim.flightTicketNumber?.trim()) missingFlightParts.push('رقم التذكرة PNR');
      if (missingFlightParts.length > 0) {
        incompleteTicketsCount += 1;
        alerts.push({
          id: `alert_flight_${pilgrim.id}`,
          category: 'incomplete_flight',
          categoryLabel: 'بيانات الطيران',
          severity: 'high',
          severityWeight: 78,
          title: `رحلة طيران غير مكتملة: ${fullName}`,
          description: `ينقص الحاج: ${missingFlightParts.join('، ')}.`,
          department: 'الإشراف المكتبي',
          affectedCount: 1,
          pilgrimId: pilgrim.id,
          pilgrimName: fullName,
          drillDown: { kind: 'journey_file', pilgrimId: pilgrim.id, focusTab: 'transport' },
        });
      }
    } else {
      busPilgrimsCount += 1;
      const bus = (pilgrim.busNumber || '').trim();
      const seat = (pilgrim.busSeat || '').trim();
      if (!bus || !seat) {
        unassignedSeatsCount += 1;
      } else {
        const key = `${bus}::${seat}`;
        const list = seatOccupancyMap.get(key) || [];
        list.push(pilgrim);
        seatOccupancyMap.set(key, list);
      }
    }

    // Housing occupancy & gaps
    const makkahRoom = (pilgrim.roomNumberMakkah || pilgrim.roomNumber || '').trim();
    const madinahRoom = (pilgrim.roomNumberMadinah || '').trim();
    const minaRoom = (pilgrim.roomNumberMina || '').trim();
    const isUmrah =
      (pilgrim.selectedPackage || pilgrim.packageType || '').includes('عمرة') ||
      pilgrim.hajjType === 'عمرة';

    if (makkahRoom) {
      const k = `makkah:${makkahRoom}`;
      roomOccupancyMap.set(k, (roomOccupancyMap.get(k) || 0) + 1);
    }
    if (madinahRoom) {
      const k = `madinah:${madinahRoom}`;
      roomOccupancyMap.set(k, (roomOccupancyMap.get(k) || 0) + 1);
    }
    if (minaRoom) {
      const k = `mina:${minaRoom}`;
      roomOccupancyMap.set(k, (roomOccupancyMap.get(k) || 0) + 1);
    }

    const missingHousing = !makkahRoom || (!isUmrah && !minaRoom);
    if (missingHousing) {
      unhousedPilgrimsCount += 1;
    }

    // Pillar progress aggregation
    for (const cat of completeness.categories) {
      if (!cat.mandatory) continue;
      const cur = pillarTotals.get(cat.key) || {
        label: cat.label,
        sumPct: 0,
        completedCount: 0,
        totalCount: 0,
      };
      cur.sumPct += cat.percentage;
      if (cat.completed) cur.completedCount += 1;
      cur.totalCount += 1;
      pillarTotals.set(cat.key, cur);

      // Map pillars to departments
      if (cat.key === 'basicData' || cat.key === 'documents' || cat.key === 'adminRequirements' || cat.key === 'transport' || cat.key === 'housing') {
        if (cat.completed) deptStats.get('الإشراف المكتبي')!.completed += 1;
        else deptStats.get('الإشراف المكتبي')!.pending += 1;
      }
    }

    // Religious marji readiness
    if (pilgrim.currentMarji?.trim()) {
      deptStats.get('الإشراف الديني')!.completed += 1;
    } else {
      deptStats.get('الإشراف الديني')!.pending += 1;
    }

    // Cultural / Group readiness
    if (resolvePilgrimGroupLabel(pilgrim)) {
      deptStats.get('الإشراف الثقافي')!.completed += 1;
    } else {
      deptStats.get('الإشراف الثقافي')!.pending += 1;
    }

    // General Admin confirmation readiness
    if (
      pilgrim.status === 'مكتمل الدفع' ||
      pilgrim.status === 'مقبول ومؤكد' ||
      pilgrim.status === 'تم القبول' ||
      pilgrim.status === 'مكتمل'
    ) {
      deptStats.get('الإدارة العامة')!.completed += 1;
    } else {
      deptStats.get('الإدارة العامة')!.pending += 1;
    }

    // Staff assignment tracking
    const assignedStaff = findOrEnsureStaff(
      pilgrim.assignedSupervisorId || pilgrim.assignedSupervisorName,
      'الإشراف المكتبي'
    );
    if (assignedStaff) {
      assignedStaff.assignedPilgrims += 1;
      assignedStaff.readinessSum += completeness.percentage;
    }

    // Tasks aggregation from pilgrim_journey_records
    for (const task of record.tasks || []) {
      const taskDept = mapTaskDepartmentToRole(task.department);
      if (filters.department !== 'all' && taskDept !== filters.department) continue;
      if (periodCutoffMs !== null && !isWithinPeriod(task.createdAt, periodCutoffMs)) continue;

      totalTasks += 1;
      const overdue = isTaskOverdue(task, todayYmd);

      const assigneeRef = task.assigneeName || task.assigneeId;

      if (task.status === 'done') {
        completedTasks += 1;
        deptStats.get(taskDept)!.completed += 1;
        const assignee = findOrEnsureStaff(assigneeRef, taskDept);
        if (assignee) assignee.tasksCompleted += 1;

        const cMs = parseTimestampMs(task.createdAt);
        const dMs = parseTimestampMs(task.completedAt);
        if (cMs !== null && dMs !== null && dMs >= cMs) {
          responseDurationHours.push((dMs - cMs) / (1000 * 60 * 60));
        }
      } else if (overdue) {
        overdueTasksCount += 1;
        deptStats.get(taskDept)!.overdue += 1;
        const assignee = findOrEnsureStaff(assigneeRef, taskDept);
        if (assignee) assignee.tasksOverdue += 1;

        alerts.push({
          id: `alert_task_${pilgrim.id}_${task.id}`,
          category: 'overdue_task',
          categoryLabel: 'مهمة متأخرة',
          severity: task.priority === 'urgent' || task.priority === 'high' ? 'critical' : 'high',
          severityWeight: task.priority === 'urgent' ? 98 : 85,
          title: `مهمة متأخرة: ${task.title}`,
          description: `للحاج ${fullName} — المسند إليه: ${assigneeRef || 'غير محدد'} — الاستحقاق: ${task.dueDate}`,
          department: taskDept,
          dueDate: task.dueDate,
          isOverdue: true,
          affectedCount: 1,
          pilgrimId: pilgrim.id,
          pilgrimName: fullName,
          drillDown: { kind: 'journey_file', pilgrimId: pilgrim.id, focusTab: 'tasks' },
        });
      } else if (task.status === 'in_progress') {
        inProgressTasks += 1;
        deptStats.get(taskDept)!.pending += 1;
      } else if (task.status === 'open') {
        pendingTasks += 1;
        deptStats.get(taskDept)!.pending += 1;
      }
    }

    // Service requests aggregation from pilgrim_journey_records (skip duplicates already present in liveCrmTickets)
    const liveCrmIdOrNumberSet = new Set<string>();
    for (const t of liveCrmTickets) {
      if (t.id) liveCrmIdOrNumberSet.add(t.id);
      if (t.ticketNumber) liveCrmIdOrNumberSet.add(t.ticketNumber);
    }

    for (const sr of record.serviceRequests || []) {
      if (
        (sr.id && liveCrmIdOrNumberSet.has(sr.id)) ||
        (sr.ticketNumber && liveCrmIdOrNumberSet.has(sr.ticketNumber))
      ) {
        continue; // Authoritatively counted from live crm_tickets collection below
      }
      if (periodCutoffMs !== null && !isWithinPeriod(sr.createdAt, periodCutoffMs)) continue;
      totalRequests += 1;

      if (sr.status === 'resolved' || sr.status === 'closed') {
        resolvedRequests += 1;
        const resolver = findOrEnsureStaff(sr.assignedTo || sr.createdBy, 'الإشراف المكتبي');
        if (resolver) resolver.requestsResolved += 1;

        const cMs = parseTimestampMs(sr.createdAt);
        const rMs = parseTimestampMs(sr.resolvedAt);
        if (cMs !== null && rMs !== null && rMs >= cMs) {
          responseDurationHours.push((rMs - cMs) / (1000 * 60 * 60));
        }
      } else {
        if (sr.status === 'in_progress') inProgressRequests += 1;
        else openRequests += 1;

        const isComplaint = sr.category === 'شكوى' || sr.priority === 'urgent' || sr.priority === 'high';
        alerts.push({
          id: `alert_sr_${pilgrim.id}_${sr.id}`,
          category: 'unhandled_complaint',
          categoryLabel: sr.category === 'شكوى' ? 'شكوى غير معالجة' : 'طلب خدمة مفتوح',
          severity: sr.category === 'شكوى' || sr.priority === 'urgent' ? 'critical' : 'medium',
          severityWeight: isComplaint ? 90 : 62,
          title: `${sr.category === 'شكوى' ? 'شكوى' : 'طلب'} #${sr.ticketNumber}: ${sr.subject}`,
          description: `للحاج ${fullName} — الحالة: ${sr.status === 'in_progress' ? 'قيد المعالجة' : 'مفتوح'}`,
          department: 'الإشراف المكتبي',
          dueDate: sr.createdAt?.slice(0, 10),
          affectedCount: 1,
          pilgrimId: pilgrim.id,
          pilgrimName: fullName,
          drillDown: { kind: 'journey_file', pilgrimId: pilgrim.id, focusTab: 'service_requests' },
        });
      }
    }
  }

  // Step D2: Authoritative Phase 4 CRM Tickets reconciliation (excluding cancelled/deleted pilgrims)
  const excludedPilgrimIds = new Set<string>();
  const excludedPilgrimNats = new Set<string>();
  for (const p of allPilgrims) {
    if (isPilgrimExcludedOrCancelled(p)) {
      if (p.id) excludedPilgrimIds.add(p.id);
      if (p.nationalId) excludedPilgrimNats.add(String(p.nationalId).trim());
    }
  }
  const filteredPilgrimIds = new Set(filteredPilgrims.map((p) => p.id));
  const filteredPilgrimNats = new Set(filteredPilgrims.map((p) => String(p.nationalId || '').trim()));
  const hasPilgrimScopeFilter =
    filters.season !== 'all' ||
    filters.packageTitle !== 'all' ||
    filters.group !== 'all' ||
    filters.supervisor !== 'all';

  let overdueRequestsCount = 0;
  let managementInterventionRequestsCount = 0;

  for (const ticket of liveCrmTickets) {
    // Strictly exclude tickets belonging to cancelled/rejected/deleted pilgrims
    const linkedToExcluded =
      (ticket.pilgrimId && excludedPilgrimIds.has(ticket.pilgrimId)) ||
      (ticket.pilgrimNationalId && excludedPilgrimNats.has(String(ticket.pilgrimNationalId).trim()));
    if (linkedToExcluded) continue;

    if (hasPilgrimScopeFilter) {
      const inScope =
        (ticket.pilgrimId && filteredPilgrimIds.has(ticket.pilgrimId)) ||
        (ticket.pilgrimNationalId && filteredPilgrimNats.has(String(ticket.pilgrimNationalId).trim()));
      if (!inScope) continue;
    }

    if (periodCutoffMs !== null && !isWithinPeriod(ticket.createdAt, periodCutoffMs)) continue;

    totalRequests += 1;
    const isTerminal = ticket.status === 'تم الحل' || ticket.status === 'مغلق';
    const slaEval = evaluateTicketSla(ticket, crmConfig, nowDate);
    if (slaEval.isOverdue) overdueRequestsCount += 1;

    if (isTerminal) {
      resolvedRequests += 1;
      const resolver = findOrEnsureStaff(ticket.assignedToName || ticket.createdByName, 'الإشراف المكتبي');
      if (resolver) resolver.requestsResolved += 1;

      const cMs = parseTimestampMs(ticket.createdAt);
      const rMs = parseTimestampMs(ticket.firstResponseAt || ticket.resolvedAt);
      if (cMs !== null && rMs !== null && rMs >= cMs) {
        responseDurationHours.push((rMs - cMs) / (1000 * 60 * 60));
      }
    } else {
      if (ticket.status === 'جديد') openRequests += 1;
      else inProgressRequests += 1;

      const isComplaint = ticket.categoryName.includes('شكوى');
      const needsManagement =
        isComplaint ||
        ticket.priority === 'عاجل' ||
        slaEval.isOverdue ||
        ticket.department === 'الإدارة العامة';
      if (needsManagement) managementInterventionRequestsCount += 1;

      const mappedDept: OfficialAdminRole =
        ticket.department === 'الإشراف المالي'
          ? 'الإشراف المالي'
          : ticket.department === 'الإشراف الديني'
          ? 'الإشراف الديني'
          : ticket.department === 'الإشراف الثقافي'
          ? 'الإشراف الثقافي'
          : ticket.department === 'الإدارة العامة'
          ? 'الإدارة العامة'
          : 'الإشراف المكتبي';

      alerts.push({
        id: `alert_crm_${ticket.id}`,
        category: 'unhandled_complaint',
        categoryLabel: slaEval.isOverdue
          ? 'تأخر طلب CRM (SLA)'
          : isComplaint
          ? 'شكوى مفتوحة'
          : 'طلب خدمة مفتوح',
        severity:
          slaEval.isOverdue || ticket.priority === 'عاجل' || isComplaint
            ? 'critical'
            : ticket.priority === 'مرتفع'
            ? 'high'
            : 'medium',
        severityWeight: slaEval.isOverdue ? 97 : ticket.priority === 'عاجل' ? 95 : isComplaint ? 91 : 65,
        title: `#${ticket.ticketNumber}: ${ticket.subject}`,
        description: `للحاج ${ticket.pilgrimName} — القسم: ${ticket.department} — الحالة: ${ticket.status}${
          slaEval.overdueLabel ? ` (${slaEval.overdueLabel})` : ''
        }`,
        department: mappedDept,
        dueDate: ticket.createdAt?.slice(0, 10),
        isOverdue: slaEval.isOverdue,
        affectedCount: 1,
        pilgrimId: ticket.pilgrimId,
        pilgrimName: ticket.pilgrimName,
        drillDown: { kind: 'tab', tab: 'serviceCenter' },
      });
    }
  }

  // Step E: Aggregate Seat Conflicts, Unassigned Seats, and Housing Gaps into Executive Alerts
  let seatConflictsCount = 0;
  for (const [seatKey, occupants] of seatOccupancyMap.entries()) {
    if (occupants.length > 1) {
      seatConflictsCount += 1;
      const [busName, seatNum] = seatKey.split('::');
      alerts.push({
        id: `alert_seat_conflict_${seatKey}`,
        category: 'seat_issue',
        categoryLabel: 'تعارض مقاعد',
        severity: 'critical',
        severityWeight: 96,
        title: `تعارض حجز مقعد في ${busName} — مقعد ${seatNum}`,
        description: `تم تخصيص نفس المقعد لـ ${occupants.length} حجاج (${occupants.map((o) => resolvePilgrimFullName(o)).slice(0, 2).join(' و ')}).`,
        department: 'الإشراف المكتبي',
        affectedCount: occupants.length,
        drillDown: { kind: 'tab', tab: 'busBoarding', busFilter: busName },
      });
    }
  }

  if (unassignedSeatsCount > 0) {
    alerts.push({
      id: 'alert_unassigned_seats_summary',
      category: 'seat_issue',
      categoryLabel: 'توزيع المقاعد',
      severity: unassignedSeatsCount >= 10 ? 'high' : 'medium',
      severityWeight: unassignedSeatsCount >= 10 ? 74 : 58,
      title: `${unassignedSeatsCount} من حجاج الحافلات بدون مقعد أو باص مخصص`,
      description: 'يلزم استكمال توزيع أرقام الحافلات والمقاعد قبل موعد التفويج.',
      department: 'الإشراف المكتبي',
      affectedCount: unassignedSeatsCount,
      drillDown: { kind: 'tab', tab: 'busBoarding', busFilter: 'unassigned' },
    });
  }

  if (unhousedPilgrimsCount > 0) {
    alerts.push({
      id: 'alert_unhoused_summary',
      category: 'housing_gap',
      categoryLabel: 'بيانات التسكين',
      severity: unhousedPilgrimsCount >= 10 ? 'high' : 'medium',
      severityWeight: unhousedPilgrimsCount >= 10 ? 75 : 60,
      title: `${unhousedPilgrimsCount} حاج لديهم نقص في بيانات التسكين (مكة أو منى)`,
      description: 'يرجى استكمال تخصيص أرقام الغرف ومخيمات منى لضمان جاهزية التسكين.',
      department: 'الإشراف المكتبي',
      affectedCount: unhousedPilgrimsCount,
      drillDown: { kind: 'tab', tab: 'housingList', housingFilter: 'unassigned' },
    });
  }

  // Include unresolved low-rating Pilgrim Feedback complaints in alerts & open requests
  const filteredFeedback = feedbackList.filter((f) =>
    periodCutoffMs !== null ? isWithinPeriod(f.createdAt, periodCutoffMs) : true
  );
  const lowRatingComplaints = filteredFeedback.filter((f) => Number(f.rating || 5) <= 3);
  for (const fb of lowRatingComplaints.slice(0, 5)) {
    alerts.push({
      id: `alert_fb_${fb.id}`,
      category: 'unhandled_complaint',
      categoryLabel: 'ملاحظة وتقييم حاج',
      severity: Number(fb.rating || 3) <= 2 ? 'high' : 'medium',
      severityWeight: Number(fb.rating || 3) <= 2 ? 79 : 55,
      title: `تقييم منخفض (${fb.rating}/5) من ${fb.pilgrimName || 'حاج'}`,
      description: (fb.comment || 'يرجى مراجعة ملاحظة الحاج والتواصل معه.').slice(0, 140),
      department: 'الإدارة العامة',
      dueDate: fb.createdAt?.slice(0, 10),
      affectedCount: 1,
      drillDown: { kind: 'tab', tab: 'feedback' },
    });
  }

  // Step F: Exact Phase 5 Room, Bus, Flight & Group Capacity Reconciliation
  const groupedPilgrimsCount = filteredPilgrims.filter((p) =>
    Boolean(String(p.groupNumber || p.groupName || '').trim())
  ).length;
  const ungroupedPilgrimsCount = Math.max(0, filteredPilgrims.length - groupedPilgrimsCount);
  const distinctAssignedGroups = new Set(
    filteredPilgrims
      .map((p) => String(p.groupNumber || p.groupName || '').trim())
      .filter(Boolean)
  );
  const totalGroupsCount = opGroups.length > 0 ? opGroups.length : distinctAssignedGroups.size;

  const assignedBusSeatsCount = filteredPilgrims.filter(
    (p) => !isAirPackageOrPilgrim(p, null) && Boolean(String(p.busNumber || '').trim() && String(p.busSeat || '').trim())
  ).length;
  const totalBusesCount =
    opBuses.length > 0
      ? opBuses.length
      : new Set(
          filteredPilgrims
            .filter((p) => !isAirPackageOrPilgrim(p, null))
            .map((p) => String(p.busNumber || '').trim())
            .filter(Boolean)
        ).size;
  const totalBusSeatsCapacity =
    opBuses.length > 0
      ? opBuses.reduce((sum, b) => sum + Math.max(1, Number(b.capacity || 49)), 0)
      : totalBusesCount * 49;
  const busSeatOccupancyRate =
    totalBusSeatsCapacity > 0
      ? Math.min(100, Math.round((assignedBusSeatsCount / totalBusSeatsCapacity) * 100))
      : 0;

  const totalFlightsCount =
    opFlights.length > 0
      ? opFlights.length
      : new Set(
          filteredPilgrims
            .filter((p) => isAirPackageOrPilgrim(p, null))
            .map((p) => String(p.flightNumberOutbound || '').trim())
            .filter(Boolean)
        ).size;

  let occupiedRoomsCount = roomOccupancyMap.size;
  let roomsWithOpenBedsCount = 0;
  let estimatedTotalRoomPool = 0;
  let availableRoomsCount = 0;
  let totalHotelRoomsCount = 0;
  let totalHotelBedsCapacity = 0;
  let occupiedHotelBedsCount = 0;

  if (opHotels.length > 0) {
    occupiedRoomsCount = 0;
    roomsWithOpenBedsCount = 0;
    let emptyRoomsCount = 0;
    for (const hotel of opHotels) {
      for (const room of hotel.rooms || []) {
        totalHotelRoomsCount += 1;
        const cap = Math.max(1, Number(room.capacity || room.bedsCount || 4));
        totalHotelBedsCapacity += cap;
        const occ = filteredPilgrims.filter(
          (p) => getPilgrimRoomForLocation(p, hotel.location) === String(room.roomNumber || '').trim()
        ).length;
        occupiedHotelBedsCount += Math.min(occ, cap);
        if (occ > 0) {
          occupiedRoomsCount += 1;
          if (occ < cap) roomsWithOpenBedsCount += 1;
        } else {
          emptyRoomsCount += 1;
        }
      }
    }
    estimatedTotalRoomPool = Math.max(totalHotelRoomsCount, occupiedRoomsCount);
    availableRoomsCount = emptyRoomsCount + roomsWithOpenBedsCount;
  } else {
    for (const occupantsCount of roomOccupancyMap.values()) {
      if (occupantsCount < 4) roomsWithOpenBedsCount += 1;
      occupiedHotelBedsCount += occupantsCount;
    }
    const totalPackageCapacity = packages.reduce(
      (sum, p) => sum + (typeof p.maxCapacity === 'number' && p.maxCapacity > 0 ? p.maxCapacity : 0),
      0
    );
    estimatedTotalRoomPool =
      totalPackageCapacity > 0
        ? Math.max(occupiedRoomsCount, Math.ceil(totalPackageCapacity / 4))
        : Math.max(occupiedRoomsCount, Math.ceil(Math.max(filteredPilgrims.length, 4) / 4));
    const unallocatedRooms = Math.max(0, estimatedTotalRoomPool - occupiedRoomsCount);
    availableRoomsCount = unallocatedRooms + roomsWithOpenBedsCount;
    totalHotelRoomsCount = estimatedTotalRoomPool;
    totalHotelBedsCapacity = estimatedTotalRoomPool * 4;
  }

  const hotelOccupancyRate =
    totalHotelBedsCapacity > 0
      ? Math.min(100, Math.round((occupiedHotelBedsCount / totalHotelBedsCapacity) * 100))
      : 0;

  const transportReadyCount =
    Math.max(0, airPilgrimsCount - incompleteTicketsCount) +
    Math.max(0, busPilgrimsCount - unassignedSeatsCount);
  const transportCompletenessRate =
    filteredPilgrims.length > 0
      ? Math.min(100, Math.round((transportReadyCount / filteredPilgrims.length) * 100))
      : 0;
  const housingCompletenessRate =
    filteredPilgrims.length > 0
      ? Math.min(
          100,
          Math.round(((filteredPilgrims.length - unhousedPilgrimsCount) / filteredPilgrims.length) * 100)
        )
      : 0;

  // Step G: Activity Logs -> Staff Recent Activity
  for (const log of activityLogs) {
    if (periodCutoffMs !== null && !isWithinPeriod(log.timestamp, periodCutoffMs)) continue;
    const staffEntry = findOrEnsureStaff(
      log.adminId || log.adminName,
      normalizeOfficialRole(log.userRole)
    );
    if (staffEntry) {
      staffEntry.recentActions += 1;
    }
  }

  // Step H: Build Chart Series
  const pillarOrder: CompletenessCategoryKey[] = [
    'basicData',
    'documents',
    'financial',
    'transport',
    'housing',
    'groupSupervisor',
    'adminRequirements',
  ];
  const requirementPillars: RequirementPillarProgress[] = pillarOrder
    .map((key) => {
      const entry = pillarTotals.get(key);
      if (!entry || entry.totalCount === 0) return null;
      return {
        key,
        label: entry.label,
        averagePercentage: Math.round(entry.sumPct / entry.totalCount),
        completedCount: entry.completedCount,
        totalCount: entry.totalCount,
      };
    })
    .filter((x): x is RequirementPillarProgress => Boolean(x));

  const departmentPerformance: DepartmentPerformanceItem[] = Array.from(deptStats.entries())
    .filter(([dept]) => filters.department === 'all' || dept === filters.department)
    .filter(([dept]) => dept !== 'الإشراف المالي' || accessScope.canViewFinance)
    .map(([dept, stat]) => {
      const denom = stat.completed + stat.pending + stat.overdue;
      const readinessPercentage = denom > 0 ? Math.round((stat.completed / denom) * 100) : 100;
      return {
        department: dept,
        shortLabel: stat.shortLabel,
        readinessPercentage,
        completedCount: stat.completed,
        pendingCount: stat.pending,
        overdueCount: stat.overdue,
      };
    });

  const staffPerformance: StaffPerformanceItem[] = Array.from(staffMap.values())
    .map((s) => {
      const avgReadiness =
        s.assignedPilgrims > 0 ? Math.round(s.readinessSum / s.assignedPilgrims) : 0;
      const taskDenom = s.tasksCompleted + s.tasksOverdue;
      const taskScore = taskDenom > 0 ? Math.round((s.tasksCompleted / taskDenom) * 100) : 100;
      const hasWorkload =
        s.assignedPilgrims > 0 || taskDenom > 0 || s.requestsResolved > 0 || s.recentActions > 0;
      const efficiencyScore = !hasWorkload
        ? 0
        : Math.min(
            100,
            Math.round(
              (s.assignedPilgrims > 0 ? avgReadiness * 0.55 : taskScore * 0.55) +
                taskScore * 0.3 +
                Math.min(15, s.requestsResolved * 5 + s.recentActions)
            )
          );
      return {
        staffId: s.staffId,
        staffName: s.staffName,
        role: s.role,
        assignedPilgrimsCount: s.assignedPilgrims,
        avgPilgrimReadiness: avgReadiness,
        tasksCompleted: s.tasksCompleted,
        tasksOverdue: s.tasksOverdue,
        requestsResolved: s.requestsResolved,
        recentActionsCount: s.recentActions,
        efficiencyScore,
      };
    })
    .sort((a, b) => b.efficiencyScore - a.efficiencyScore || b.recentActionsCount - a.recentActionsCount)
    .slice(0, 12);

  // Filter alerts by department & role scope, then sort by Severity -> DueDate -> Impact
  const visibleAlerts = alerts
    .filter((a) => {
      if (a.category === 'financial_review' && !accessScope.canViewFinance) return false;
      if (filters.department !== 'all' && a.department !== filters.department) return false;
      return true;
    })
    .sort((a, b) => {
      if (b.severityWeight !== a.severityWeight) return b.severityWeight - a.severityWeight;
      const aDue = a.dueDate || '9999-12-31';
      const bDue = b.dueDate || '9999-12-31';
      if (aDue !== bDue) return aDue.localeCompare(bDue);
      return b.affectedCount - a.affectedCount;
    });

  // Compute response speed
  const avgResponseHours =
    responseDurationHours.length > 0
      ? responseDurationHours.reduce((sum, h) => sum + h, 0) / responseDurationHours.length
      : null;

  const openTotalRequests = openRequests + inProgressRequests;
  const totalReqDenom = totalRequests;
  const collectionRatePercentage =
    totalBookingValue > 0
      ? Math.min(100, Math.round((totalCollectedAmount / totalBookingValue) * 100))
      : 0;

  return {
    generatedAt: nowDate.toISOString(),
    accessScope,
    excludedCancelledCount,
    coreKpis: {
      totalActivePilgrims: filteredPilgrims.length,
      newlyRegisteredPilgrims,
      confirmedBookings,
      underReviewBookings,
      incompleteRequirementsPilgrims,
      readyForTravelPilgrims,
      overdueTasksCount,
      openRequestsCount: openTotalRequests + lowRatingComplaints.length,
    },
    financialKpis: accessScope.canViewFinance
      ? {
          totalBookingValue,
          totalCollectedAmount,
          totalRemainingAmount,
          collectionRatePercentage,
          incompletePaymentPilgrimsCount,
          financialReviewNeededCount,
        }
      : null,
    transportHousingKpis: {
      airPilgrimsCount,
      busPilgrimsCount,
      incompleteTicketsCount,
      unassignedSeatsCount,
      seatConflictsCount,
      unhousedPilgrimsCount,
      occupiedRoomsCount,
      availableRoomsCount,
      estimatedTotalRoomPool,
      roomsWithOpenBedsCount,
      totalGroupsCount,
      groupedPilgrimsCount,
      ungroupedPilgrimsCount,
      totalBusesCount,
      assignedBusSeatsCount,
      totalBusSeatsCapacity,
      busSeatOccupancyRate,
      totalFlightsCount,
      totalHotelsCount: opHotels.length,
      totalHotelRoomsCount,
      totalHotelBedsCapacity,
      occupiedHotelBedsCount,
      hotelOccupancyRate,
      transportCompletenessRate,
      housingCompletenessRate,
    },
    requirementPillars,
    departmentPerformance,
    staffPerformance,
    taskMetrics: {
      total: totalTasks,
      completed: completedTasks,
      inProgress: inProgressTasks,
      overdue: overdueTasksCount,
      pending: pendingTasks,
      completionRate: totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0,
    },
    requestMetrics: {
      total: totalReqDenom,
      resolved: resolvedRequests,
      open: openRequests,
      inProgress: inProgressRequests,
      overdue: overdueRequestsCount,
      managementInterventionCount: managementInterventionRequestsCount + lowRatingComplaints.length,
      resolutionRate:
        totalReqDenom > 0 ? Math.round((resolvedRequests / totalReqDenom) * 100) : 0,
    },
    responseSpeed: {
      averageHours: avgResponseHours,
      formattedLabel: formatResponseHours(avgResponseHours),
      sampleSize: responseDurationHours.length,
      sourceLabel: responseSourceLabel,
    },
    alerts: visibleAlerts,
    filterOptions,
    averageOverallCompleteness:
      evaluated.length > 0 ? Math.round(overallCompletenessSum / evaluated.length) : 0,
  };
}

export function getPilgrimFileNumberSafe(pilgrim: Pilgrim): string {
  return resolvePilgrimFileNumber(pilgrim);
}
