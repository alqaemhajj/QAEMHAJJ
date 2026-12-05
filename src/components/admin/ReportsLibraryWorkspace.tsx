import React, { useEffect, useMemo, useState } from 'react';
import {
  BarChart3,
  Bookmark,
  BookmarkCheck,
  Building2,
  Bus,
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  FileSpreadsheet,
  Filter,
  Printer,
  RotateCcw,
  Save,
  Search,
  ShieldAlert,
  SlidersHorizontal,
  Trash2,
  Users,
  Wallet,
  X,
} from 'lucide-react';
import type { AdminUser, HajjPackage, PermissionModuleId, Pilgrim } from '../../types';
import type { PilgrimJourneyRecord } from '../../types/pilgrimJourney';
import type { CrmTicket } from '../../types/crm';
import type {
  OperationalBus,
  OperationalFlight,
  OperationalGroup,
  OperationalHotel,
} from '../../types/operations';
import type {
  ReportCategoryId,
  ReportFilterConfig,
  ReportId,
  SavedReportPreset,
} from '../../types/reportsAndGovernance';
import {
  createDefaultReportFilters,
  generateOfficialReport,
  OFFICIAL_REPORTS_CATALOG,
  REPORT_CATEGORIES,
} from '../../utils/reportsLibraryEngine';
import { exportAlQaemExcelReport } from '../../utils/alqaemExcelEngine';
import { OfficialReportPrintModal } from '../common/OfficialReportPrintModal';
import { canPerformGovernanceCapability, OFFICIAL_ADMIN_ROLES } from '../../utils/rbac';
import {
  deleteReportPreset,
  recordAuditEvent,
  saveReportPreset,
  subscribeToReportPresets,
  verifyServerPermission,
} from '../../lib/governanceDb';
import { createServerPollingSubscription, SECONDARY_CATALOG_POLL_MS } from '../../lib/adminApiClient';
import { fetchJourneyRecordsMapClient } from '../../lib/pilgrimJourneyClient';
import { subscribeToCrmTickets } from '../../lib/crmDb';
import {
  subscribeToOperationalBuses,
  subscribeToOperationalFlights,
  subscribeToOperationalGroups,
  subscribeToOperationalHotels,
} from '../../lib/operationsDb';
import { paginateList } from '../../utils/performanceGuard';

interface ReportsLibraryWorkspaceProps {
  pilgrims: Pilgrim[];
  packages: HajjPackage[];
  journeyRecords?: Record<string, PilgrimJourneyRecord>;
  crmTickets?: CrmTicket[];
  groups?: OperationalGroup[];
  flights?: OperationalFlight[];
  buses?: OperationalBus[];
  hotels?: OperationalHotel[];
  adminUsers: AdminUser[];
  currentAdminUser: AdminUser | null;
  activeSeasonYear: string;
}

const CATEGORY_ICONS: Record<ReportCategoryId, React.ReactNode> = {
  pilgrims: <Users className="w-4 h-4" />,
  finance: <Wallet className="w-4 h-4" />,
  transport: <Bus className="w-4 h-4" />,
  housing: <Building2 className="w-4 h-4" />,
  operations: <BarChart3 className="w-4 h-4" />,
};

function mapRequiredModuleToPerm(mod: string): PermissionModuleId {
  if (mod === 'flights_transport' || mod === 'housing') return 'housing_transport';
  if (mod === 'gifts' || mod === 'gifts_kit') return 'gifts_kit';
  if (
    mod === 'pilgrims' ||
    mod === 'housing_transport' ||
    mod === 'finance' ||
    mod === 'religious' ||
    mod === 'cultural' ||
    mod === 'packages' ||
    mod === 'staff_system'
  ) {
    return mod;
  }
  return 'pilgrims';
}

export const ReportsLibraryWorkspace: React.FC<ReportsLibraryWorkspaceProps> = ({
  pilgrims,
  packages,
  journeyRecords: journeyRecordsProp,
  crmTickets: crmTicketsProp,
  groups: groupsProp,
  flights: flightsProp,
  buses: busesProp,
  hotels: hotelsProp,
  adminUsers,
  currentAdminUser,
  activeSeasonYear,
}) => {
  const [liveJourneyRecords, setLiveJourneyRecords] = useState<Record<string, PilgrimJourneyRecord>>({});
  const [liveCrmTickets, setLiveCrmTickets] = useState<CrmTicket[]>([]);
  const [liveGroups, setLiveGroups] = useState<OperationalGroup[]>([]);
  const [liveFlights, setLiveFlights] = useState<OperationalFlight[]>([]);
  const [liveBuses, setLiveBuses] = useState<OperationalBus[]>([]);
  const [liveHotels, setLiveHotels] = useState<OperationalHotel[]>([]);

  useEffect(() => {
    const unsubs: Array<() => void> = [];
    if (!journeyRecordsProp) {
      unsubs.push(
        createServerPollingSubscription<PilgrimJourneyRecord[]>(
          () => fetchJourneyRecordsMapClient(currentAdminUser),
          (list) => {
            const mapped: Record<string, PilgrimJourneyRecord> = {};
            list.forEach((rec) => {
              const key = rec.pilgrimId || rec.id;
              if (key) mapped[key] = rec;
            });
            setLiveJourneyRecords(mapped);
          },
          { intervalMs: SECONDARY_CATALOG_POLL_MS }
        )
      );
    }
    if (!crmTicketsProp) {
      unsubs.push(subscribeToCrmTickets(setLiveCrmTickets));
    }
    if (!groupsProp) {
      unsubs.push(subscribeToOperationalGroups(setLiveGroups));
    }
    if (!flightsProp) {
      unsubs.push(subscribeToOperationalFlights(setLiveFlights));
    }
    if (!busesProp) {
      unsubs.push(subscribeToOperationalBuses(setLiveBuses));
    }
    if (!hotelsProp) {
      unsubs.push(subscribeToOperationalHotels(setLiveHotels));
    }
    return () => {
      unsubs.forEach((u) => {
        try {
          u();
        } catch {
          // ignore
        }
      });
    };
  }, [journeyRecordsProp, crmTicketsProp, groupsProp, flightsProp, busesProp, hotelsProp, currentAdminUser]);

  const journeyRecords = journeyRecordsProp ?? liveJourneyRecords;
  const crmTickets = crmTicketsProp ?? liveCrmTickets;
  const groups = groupsProp ?? liveGroups;
  const flights = flightsProp ?? liveFlights;
  const buses = busesProp ?? liveBuses;
  const hotels = hotelsProp ?? liveHotels;

  const [selectedCategory, setSelectedCategory] = useState<ReportCategoryId>('pilgrims');
  const [selectedReportId, setSelectedReportId] = useState<ReportId>('pilgrims_total');
  const [filters, setFilters] = useState<ReportFilterConfig>(() =>
    createDefaultReportFilters('pilgrims_total')
  );
  const [showCustomizer, setShowCustomizer] = useState(false);
  const [showPrintModal, setShowPrintModal] = useState(false);
  const [tableSearch, setTableSearch] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [presets, setPresets] = useState<SavedReportPreset[]>([]);
  const [presetNameInput, setPresetNameInput] = useState('');
  const [savingPreset, setSavingPreset] = useState(false);
  const [exportingExcel, setExportingExcel] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  useEffect(() => {
    const unsub = subscribeToReportPresets(setPresets);
    return () => unsub();
  }, []);

  const categoryReports = useMemo(
    () => OFFICIAL_REPORTS_CATALOG.filter((r) => r.category === selectedCategory),
    [selectedCategory]
  );

  const activeDef = useMemo(
    () =>
      OFFICIAL_REPORTS_CATALOG.find((r) => r.id === selectedReportId) || categoryReports[0],
    [selectedReportId, categoryReports]
  );

  const permModule = mapRequiredModuleToPerm(activeDef.requiredModule);
  const canViewReport = canPerformGovernanceCapability(currentAdminUser, permModule, 'view');
  const canExportReport = canPerformGovernanceCapability(currentAdminUser, permModule, 'export');

  const handleSelectCategory = (cat: ReportCategoryId) => {
    setSelectedCategory(cat);
    const first = OFFICIAL_REPORTS_CATALOG.find((r) => r.category === cat);
    if (first) {
      setSelectedReportId(first.id);
      setFilters(createDefaultReportFilters(first.id));
      setTableSearch('');
      setPage(1);
    }
  };

  const handleSelectReport = (id: ReportId) => {
    setSelectedReportId(id);
    setFilters(createDefaultReportFilters(id));
    setTableSearch('');
    setPage(1);
    setFeedback(null);
  };

  const dataset = useMemo(() => {
    if (!canViewReport) return null;
    return generateOfficialReport(
      activeDef.id,
      {
        pilgrims,
        packages,
        journeyRecords,
        crmTickets,
        groups,
        flights,
        buses,
        hotels,
        adminUsers,
      },
      filters
    );
  }, [
    canViewReport,
    activeDef.id,
    pilgrims,
    packages,
    journeyRecords,
    crmTickets,
    groups,
    flights,
    buses,
    hotels,
    adminUsers,
    filters,
  ]);

  // Fast client search + pagination for large tables
  const searchedRows = useMemo(() => {
    if (!dataset) return [];
    const q = tableSearch.trim().toLowerCase();
    if (!q) return dataset.rows;
    return dataset.rows.filter((row) =>
      row.some((cell) => String(cell ?? '').toLowerCase().includes(q))
    );
  }, [dataset, tableSearch]);

  const paginated = useMemo(
    () => paginateList(searchedRows, page, pageSize),
    [searchedRows, page, pageSize]
  );

  const availableSeasons = useMemo(() => {
    const s = new Set<string>([activeSeasonYear || '1448']);
    pilgrims.forEach((p) => {
      if (p.seasonYear) s.add(String(p.seasonYear));
    });
    return Array.from(s).sort().reverse();
  }, [pilgrims, activeSeasonYear]);

  const availablePackages = useMemo(() => {
    const s = new Set<string>();
    packages.forEach((pkg) => {
      if (pkg.title) s.add(pkg.title);
    });
    pilgrims.forEach((p) => {
      const t = p.selectedPackage || p.packageType;
      if (t) s.add(t);
    });
    return Array.from(s);
  }, [packages, pilgrims]);

  const availableGroups = useMemo(() => {
    const s = new Set<string>();
    groups.forEach((g) => {
      if (g.groupNumber) s.add(g.groupNumber);
    });
    pilgrims.forEach((p) => {
      if (p.groupNumber) s.add(String(p.groupNumber));
    });
    return Array.from(s).sort();
  }, [groups, pilgrims]);

  const reportPresets = useMemo(
    () => presets.filter((p) => p.reportId === activeDef.id),
    [presets, activeDef.id]
  );

  const toggleColumnKey = (key: string) => {
    setFilters((prev) => {
      const exists = prev.selectedColumnKeys.includes(key);
      if (exists && prev.selectedColumnKeys.length <= 1) return prev;
      return {
        ...prev,
        selectedColumnKeys: exists
          ? prev.selectedColumnKeys.filter((k) => k !== key)
          : [...prev.selectedColumnKeys, key],
      };
    });
  };

  const handleSavePreset = async () => {
    const name = presetNameInput.trim();
    if (!name) {
      setFeedback({ type: 'error', text: 'يرجى كتابة اسم واضح لحفظ إعداد التقرير.' });
      return;
    }
    setSavingPreset(true);
    setFeedback(null);
    try {
      const nowIso = new Date().toISOString();
      const preset: SavedReportPreset = {
        id: `preset_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        name,
        reportId: activeDef.id,
        category: activeDef.category,
        filters,
        createdBy: currentAdminUser?.fullName || 'الإدارة العامة',
        createdById: currentAdminUser?.id || 'usr-1',
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      await saveReportPreset(preset, currentAdminUser);
      setPresetNameInput('');
      setFeedback({ type: 'success', text: `تم حفظ إعداد التقرير «${name}» بنجاح لاستخدامه لاحقاً.` });
    } catch {
      setFeedback({ type: 'error', text: 'تعذر حفظ إعداد التقرير في قاعدة البيانات.' });
    } finally {
      setSavingPreset(false);
    }
  };

  const handleApplyPreset = (preset: SavedReportPreset) => {
    setFilters(preset.filters);
    setPage(1);
    setFeedback({ type: 'success', text: `تم تطبيق الإعداد المحفوظ «${preset.name}».` });
  };

  const handleDeletePreset = async (preset: SavedReportPreset) => {
    try {
      await deleteReportPreset(preset.id, preset.name, currentAdminUser);
      setFeedback({ type: 'success', text: `تم حذف الإعداد المحفوظ «${preset.name}».` });
    } catch {
      setFeedback({ type: 'error', text: 'تعذر حذف الإعداد المحفوظ.' });
    }
  };

  const handleExportExcel = async () => {
    if (!dataset || exportingExcel) return;
    setFeedback(null);
    if (!canExportReport) {
      await recordAuditEvent({
        adminUser: currentAdminUser,
        category: 'الأمان والمصادقة',
        action: 'رفض محاولة تصدير تقرير Excel بدون صلاحية التصدير',
        target: activeDef.title,
        result: 'مرفوض أمنياً',
      });
      setFeedback({ type: 'error', text: 'عذراً، لا تملك صلاحية تصدير التقارير في هذا القسم.' });
      return;
    }

    setExportingExcel(true);
    try {
      const serverCheck = await verifyServerPermission({
        currentAdminUser,
        moduleId: activeDef.requiredModule,
        capability: 'export',
        resourceLabel: activeDef.title,
      });
      if (!serverCheck.allowed) {
        setFeedback({ type: 'error', text: serverCheck.error || 'رفض الخادم طلب التصدير لعدم كفاية الصلاحيات.' });
        return;
      }

      const exportRows = dataset.totalsRow
        ? [...searchedRows, dataset.totalsRow]
        : searchedRows;

      await exportAlQaemExcelReport({
        reportTitle: activeDef.title,
        subtitle: `${activeDef.categoryLabel} — ${dataset.filterSummary}`,
        category: activeDef.categoryLabel,
        filename: `قافلة_القائم_${activeDef.id}_${activeSeasonYear || '1448'}`,
        columns: dataset.columns.map((c) => c.label),
        rows: exportRows,
        summaryCards: dataset.summaryCards.map((s) => ({ label: s.label, value: s.value })),
        generatedBy: currentAdminUser?.fullName || 'الإدارة العامة',
      });

      setFeedback({ type: 'success', text: `تم تصدير «${activeDef.title}» بصيغة Excel بنجاح.` });
    } catch {
      setFeedback({ type: 'error', text: 'حدث خطأ أثناء إنشاء ملف Excel.' });
    } finally {
      setExportingExcel(false);
    }
  };

  const handleOpenPdfModal = async () => {
    if (!dataset) return;
    setFeedback(null);
    if (!canExportReport) {
      await recordAuditEvent({
        adminUser: currentAdminUser,
        category: 'الأمان والمصادقة',
        action: 'رفض محاولة طباعة / تصدير تقرير PDF بدون صلاحية التصدير',
        target: activeDef.title,
        result: 'مرفوض أمنياً',
      });
      setFeedback({ type: 'error', text: 'عذراً، لا تملك صلاحية تصدير أو طباعة التقارير في هذا القسم.' });
      return;
    }
    const serverCheck = await verifyServerPermission({
      currentAdminUser,
      moduleId: activeDef.requiredModule,
      capability: 'export',
      resourceLabel: `${activeDef.title} (PDF)`,
    });
    if (!serverCheck.allowed) {
      setFeedback({ type: 'error', text: serverCheck.error || 'رفض الخادم طلب تصدير PDF.' });
      return;
    }
    await recordAuditEvent({
      adminUser: currentAdminUser,
      category: 'تصدير الكشوفات والتقارير',
      action: 'معاينة وتصدير تقرير رسمي PDF',
      target: activeDef.title,
      details: `النطاق: ${dataset.filterSummary} | السجلات: ${searchedRows.length}`,
      result: 'نجاح',
    });
    setShowPrintModal(true);
  };

  return (
    <div className="space-y-5 animate-fadeIn" dir="rtl">
      {/* Top Header Strip */}
      <div className="bg-white dark:bg-[#0B1F3A] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <p className="text-xs font-bold text-amber-600 dark:text-amber-400">
            منظومة التقارير الإدارية والمالية والتشغيلية — موسم {activeSeasonYear || '1448'}هـ
          </p>
          <h2 className="text-xl font-black text-slate-900 dark:text-white mt-0.5">
            مكتبة التقارير الرسمية المتكاملة (25 تقريراً معتمداً)
          </h2>
          <p className="text-xs text-slate-600 dark:text-slate-300 mt-1">
            تخصيص الأعمدة والفلاتر وحفظ الإعدادات المفضلة مع التصدير المباشر بهوية قافلة القائم المعتمدة (Excel & PDF).
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setShowCustomizer((v) => !v)}
            className={`px-3.5 py-2.5 rounded-xl border text-xs font-bold flex items-center gap-2 transition cursor-pointer whitespace-nowrap ${
              showCustomizer
                ? 'bg-amber-500/15 border-amber-500 text-amber-800 dark:text-amber-300'
                : 'bg-slate-50 dark:bg-slate-900 border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 hover:border-amber-500/60'
            }`}
          >
            <SlidersHorizontal className="w-4 h-4 text-amber-500" />
            <span>تخصيص التقرير والفلاتر</span>
          </button>

          <button
            type="button"
            onClick={handleOpenPdfModal}
            disabled={!canViewReport || !dataset}
            className="px-3.5 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-slate-950 text-xs font-black flex items-center gap-2 transition cursor-pointer whitespace-nowrap"
          >
            <Printer className="w-4 h-4" />
            <span>طباعة / PDF رسمي</span>
          </button>

          <button
            type="button"
            onClick={handleExportExcel}
            disabled={!canViewReport || !dataset || exportingExcel}
            className="px-3.5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-black flex items-center gap-2 transition cursor-pointer whitespace-nowrap"
          >
            <FileSpreadsheet className="w-4 h-4" />
            <span>{exportingExcel ? 'جاري التصدير...' : 'تصدير Excel'}</span>
          </button>
        </div>
      </div>

      {/* Category Switcher (5 Official Domains) */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5">
        {REPORT_CATEGORIES.map((cat) => {
          const isActive = cat.id === selectedCategory;
          const count = OFFICIAL_REPORTS_CATALOG.filter((r) => r.category === cat.id).length;
          return (
            <button
              key={cat.id}
              type="button"
              onClick={() => handleSelectCategory(cat.id)}
              className={`p-3.5 rounded-xl border text-right transition cursor-pointer ${
                isActive
                  ? 'bg-[#0B1F3A] text-white border-amber-500 shadow-sm'
                  : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-200 hover:border-amber-500/50'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className={isActive ? 'text-amber-400' : 'text-amber-600 dark:text-amber-400'}>
                  {CATEGORY_ICONS[cat.id]}
                </span>
                <span className="font-mono tabular-nums text-[11px] font-black opacity-75">
                  {count} تقارير
                </span>
              </div>
              <div className="text-sm font-black mt-2">{cat.label}</div>
              <div
                className={`text-[11px] mt-0.5 line-clamp-1 ${
                  isActive ? 'text-slate-300' : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                {cat.subtitle}
              </div>
            </button>
          );
        })}
      </div>

      {feedback && (
        <div
          className={`px-4 py-3 rounded-xl border text-xs font-bold flex items-center justify-between gap-3 ${
            feedback.type === 'success'
              ? 'bg-emerald-50 dark:bg-emerald-500/10 border-emerald-200 dark:border-emerald-500/30 text-emerald-800 dark:text-emerald-300'
              : 'bg-rose-50 dark:bg-rose-500/10 border-rose-200 dark:border-rose-500/30 text-rose-800 dark:text-rose-300'
          }`}
        >
          <span>{feedback.text}</span>
          <button type="button" onClick={() => setFeedback(null)} className="cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Main Split: Report Catalog List + Active Report Preview */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* Left Catalog Sidebar */}
        <div className="lg:col-span-4 xl:col-span-3 space-y-3">
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden">
            <div className="px-4 py-3 bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <span className="text-xs font-black text-slate-900 dark:text-white">
                {REPORT_CATEGORIES.find((c) => c.id === selectedCategory)?.label}
              </span>
              <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                {categoryReports.length}
              </span>
            </div>
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {categoryReports.map((rep) => {
                const selected = rep.id === activeDef.id;
                const permitted = canPerformGovernanceCapability(
                  currentAdminUser,
                  mapRequiredModuleToPerm(rep.requiredModule),
                  'view'
                );
                return (
                  <button
                    key={rep.id}
                    type="button"
                    onClick={() => handleSelectReport(rep.id)}
                    className={`w-full p-3.5 text-right transition cursor-pointer block ${
                      selected
                        ? 'bg-amber-50 dark:bg-amber-500/10 text-slate-950 dark:text-white'
                        : 'hover:bg-slate-50 dark:hover:bg-slate-800/50 text-slate-700 dark:text-slate-300'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-xs font-black leading-snug">{rep.title}</span>
                      {!permitted && (
                        <ShieldAlert className="w-3.5 h-3.5 text-rose-500 shrink-0 mt-0.5" />
                      )}
                    </div>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 leading-relaxed">
                      {rep.description}
                    </p>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Saved Presets Box */}
          <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-xs font-black text-slate-900 dark:text-white">
                <Bookmark className="w-4 h-4 text-amber-500" />
                <span>الإعدادات المحفوظة لهذا التقرير</span>
              </div>
              <span className="font-mono text-[11px] text-slate-500">{reportPresets.length}</span>
            </div>

            {reportPresets.length === 0 ? (
              <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                لا توجد إعدادات محفوظة لهذا التقرير بعد. افتح «تخصيص التقرير والفلاتر» لحفظ إعداداتك للاستخدام المتكرر.
              </p>
            ) : (
              <div className="space-y-2">
                {reportPresets.map((pr) => (
                  <div
                    key={pr.id}
                    className="flex items-center justify-between gap-2 p-2.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800"
                  >
                    <button
                      type="button"
                      onClick={() => handleApplyPreset(pr)}
                      className="text-right flex-1 min-w-0 cursor-pointer"
                    >
                      <div className="text-xs font-bold text-slate-900 dark:text-white truncate flex items-center gap-1.5">
                        <BookmarkCheck className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
                        <span className="truncate">{pr.name}</span>
                      </div>
                      <div className="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5">
                        {pr.filters.selectedColumnKeys.length} عمود • {pr.createdBy}
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDeletePreset(pr)}
                      className="p-1.5 rounded-lg text-slate-400 hover:text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-500/10 cursor-pointer"
                      title="حذف الإعداد المحفوظ"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Right Active Report Workspace */}
        <div className="lg:col-span-8 xl:col-span-9 space-y-4">
          {!canViewReport ? (
            <div className="bg-white dark:bg-slate-900 border border-rose-200 dark:border-rose-500/30 rounded-2xl p-10 text-center space-y-2">
              <ShieldAlert className="w-10 h-10 text-rose-500 mx-auto" />
              <h3 className="text-base font-black text-slate-900 dark:text-white">
                هذا التقرير خارج نطاق صلاحياتك الحالية
              </h3>
              <p className="text-xs text-slate-600 dark:text-slate-400 max-w-md mx-auto">
                يخضع عرض وتصدير «{activeDef.title}» لصلاحيات القسم المختص أو الإدارة العامة وفق سياسة الصلاحيات المعتمدة.
              </p>
            </div>
          ) : (
            <>
              {/* Report Customizer Drawer (Pre-Export Filters, Columns & Save Preset) */}
              {showCustomizer && (
                <div className="bg-white dark:bg-slate-900 border border-amber-300 dark:border-amber-500/40 rounded-2xl p-5 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-200 dark:border-slate-800">
                    <div className="flex items-center gap-2">
                      <Filter className="w-4 h-4 text-amber-500" />
                      <h3 className="text-sm font-black text-slate-900 dark:text-white">
                        تخصيص التقرير قبل التصدير (Excel / PDF)
                      </h3>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setFilters(createDefaultReportFilters(activeDef.id));
                        setPage(1);
                      }}
                      className="text-xs font-bold text-amber-600 dark:text-amber-400 flex items-center gap-1 cursor-pointer hover:underline"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>إعادة الافتراضي</span>
                    </button>
                  </div>

                  {/* Filter Grid */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                    <div>
                      <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-400 mb-1">
                        من تاريخ
                      </label>
                      <input
                        type="date"
                        value={filters.dateFrom}
                        onChange={(e) => {
                          setFilters((f) => ({ ...f, dateFrom: e.target.value }));
                          setPage(1);
                        }}
                        className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs text-slate-900 dark:text-white font-mono"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-400 mb-1">
                        إلى تاريخ
                      </label>
                      <input
                        type="date"
                        value={filters.dateTo}
                        onChange={(e) => {
                          setFilters((f) => ({ ...f, dateTo: e.target.value }));
                          setPage(1);
                        }}
                        className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs text-slate-900 dark:text-white font-mono"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-400 mb-1">
                        الموسم
                      </label>
                      <select
                        value={filters.seasonYear}
                        onChange={(e) => {
                          setFilters((f) => ({ ...f, seasonYear: e.target.value }));
                          setPage(1);
                        }}
                        className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs text-slate-900 dark:text-white font-bold"
                      >
                        <option value="all">جميع المواسم</option>
                        {availableSeasons.map((yr) => (
                          <option key={yr} value={yr}>
                            موسم {yr}هـ
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-400 mb-1">
                        الباقة
                      </label>
                      <select
                        value={filters.packageName}
                        onChange={(e) => {
                          setFilters((f) => ({ ...f, packageName: e.target.value }));
                          setPage(1);
                        }}
                        className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs text-slate-900 dark:text-white font-bold"
                      >
                        <option value="all">جميع الباقات</option>
                        {availablePackages.map((pkg) => (
                          <option key={pkg} value={pkg}>
                            {pkg}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-400 mb-1">
                        المجموعة
                      </label>
                      <select
                        value={filters.groupNumber}
                        onChange={(e) => {
                          setFilters((f) => ({ ...f, groupNumber: e.target.value }));
                          setPage(1);
                        }}
                        className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs text-slate-900 dark:text-white font-bold"
                      >
                        <option value="all">جميع المجموعات</option>
                        {availableGroups.map((g) => (
                          <option key={g} value={g}>
                            {g}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-slate-600 dark:text-slate-400 mb-1">
                        القسم / الدور
                      </label>
                      <select
                        value={filters.department}
                        onChange={(e) => {
                          setFilters((f) => ({ ...f, department: e.target.value }));
                          setPage(1);
                        }}
                        className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs text-slate-900 dark:text-white font-bold"
                      >
                        <option value="all">جميع الأقسام</option>
                        {OFFICIAL_ADMIN_ROLES.map((role) => (
                          <option key={role} value={role}>
                            {role}
                          </option>
                        ))}
                        <option value="خدمة الحجاج">خدمة الحجاج</option>
                      </select>
                    </div>
                  </div>

                  {/* Column Picker */}
                  <div className="space-y-2 pt-2 border-t border-slate-200 dark:border-slate-800">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-black text-slate-800 dark:text-slate-200">
                        الأعمدة والحقول الظاهرة في التقرير ({filters.selectedColumnKeys.length} / {activeDef.columns.length})
                      </span>
                      <div className="flex items-center gap-3 text-[11px] font-bold">
                        <label className="inline-flex items-center gap-1.5 cursor-pointer text-slate-700 dark:text-slate-300">
                          <input
                            type="checkbox"
                            checked={filters.includeSummaryCards}
                            onChange={(e) =>
                              setFilters((f) => ({ ...f, includeSummaryCards: e.target.checked }))
                            }
                            className="accent-amber-500"
                          />
                          <span>تضمين بطاقات الملخص</span>
                        </label>
                        <label className="inline-flex items-center gap-1.5 cursor-pointer text-slate-700 dark:text-slate-300">
                          <input
                            type="checkbox"
                            checked={filters.includeTotalsRow}
                            onChange={(e) =>
                              setFilters((f) => ({ ...f, includeTotalsRow: e.target.checked }))
                            }
                            className="accent-amber-500"
                          />
                          <span>تضمين صف الإجمالي</span>
                        </label>
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {activeDef.columns.map((col) => {
                        const checked = filters.selectedColumnKeys.includes(col.key);
                        return (
                          <button
                            key={col.key}
                            type="button"
                            onClick={() => toggleColumnKey(col.key)}
                            className={`px-2.5 py-1.5 rounded-lg border text-[11px] font-bold flex items-center gap-1.5 transition cursor-pointer ${
                              checked
                                ? 'bg-[#0B1F3A] text-amber-300 border-amber-500/60'
                                : 'bg-slate-50 dark:bg-slate-950 text-slate-500 dark:text-slate-400 border-slate-200 dark:border-slate-800'
                            }`}
                          >
                            {checked && <Check className="w-3 h-3" />}
                            <span>{col.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Save Preset Bar */}
                  <div className="flex flex-wrap items-center gap-2 pt-3 border-t border-slate-200 dark:border-slate-800">
                    <input
                      type="text"
                      value={presetNameInput}
                      onChange={(e) => setPresetNameInput(e.target.value)}
                      placeholder="اسم الإعداد المحفوظ (مثال: كشف المتأخرات المالية — باقة الطيران)..."
                      className="flex-1 min-w-[220px] px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs text-slate-900 dark:text-white"
                    />
                    <button
                      type="button"
                      onClick={handleSavePreset}
                      disabled={savingPreset}
                      className="px-4 py-2 rounded-xl bg-[#0B1F3A] hover:bg-slate-800 text-amber-300 border border-amber-500/40 text-xs font-black flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      <Save className="w-3.5 h-3.5" />
                      <span>{savingPreset ? 'جاري الحفظ...' : 'حفظ إعدادات التقرير'}</span>
                    </button>
                  </div>
                </div>
              )}

              {/* KPI Summary Strip */}
              {dataset && dataset.summaryCards.length > 0 && (
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                  {dataset.summaryCards.map((card, idx) => (
                    <div
                      key={idx}
                      className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-3.5"
                    >
                      <div className="text-[11px] font-bold text-slate-500 dark:text-slate-400">
                        {card.label}
                      </div>
                      <div
                        className={`text-lg font-black font-mono tabular-nums mt-1 ${
                          card.tone === 'positive'
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : card.tone === 'danger'
                            ? 'text-rose-600 dark:text-rose-400'
                            : card.tone === 'warning'
                            ? 'text-amber-600 dark:text-amber-400'
                            : 'text-slate-900 dark:text-white'
                        }`}
                      >
                        {card.value}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Data Table Panel */}
              {dataset && (
                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden">
                  {/* Table Toolbar */}
                  <div className="p-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h3 className="text-sm font-black text-slate-900 dark:text-white">
                        {activeDef.title}
                      </h3>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                        {dataset.filterSummary} • السجلات المعروضة:{' '}
                        <span className="font-mono font-bold">{searchedRows.length}</span>
                      </p>
                    </div>

                    <div className="flex items-center gap-2 flex-wrap">
                      <div className="relative">
                        <Search className="w-3.5 h-3.5 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2" />
                        <input
                          type="text"
                          value={tableSearch}
                          onChange={(e) => {
                            setTableSearch(e.target.value);
                            setPage(1);
                          }}
                          placeholder="بحث سريع داخل التقرير..."
                          className="pr-8 pl-3 py-1.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs text-slate-900 dark:text-white w-52"
                        />
                      </div>

                      <select
                        value={pageSize}
                        onChange={(e) => {
                          setPageSize(Number(e.target.value));
                          setPage(1);
                        }}
                        className="px-2.5 py-1.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs font-bold text-slate-700 dark:text-slate-300"
                      >
                        <option value={25}>25 صف / صفحة</option>
                        <option value={50}>50 صف / صفحة</option>
                        <option value={100}>100 صف / صفحة</option>
                      </select>
                    </div>
                  </div>

                  {/* Responsive Data Grid */}
                  <div className="overflow-x-auto">
                    <table className="w-full text-right border-collapse text-xs">
                      <thead>
                        <tr className="bg-[#0B1F3A] text-white">
                          {dataset.columns.map((col) => (
                            <th
                              key={col.key}
                              className="px-3.5 py-3 font-black whitespace-nowrap border-l border-slate-800 last:border-l-0"
                            >
                              {col.label}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                        {paginated.items.length === 0 ? (
                          <tr>
                            <td
                              colSpan={dataset.columns.length}
                              className="px-6 py-12 text-center text-slate-500 dark:text-slate-400 font-bold"
                            >
                              لا توجد بيانات مطابقة لمعايير التقرير الحالية.
                            </td>
                          </tr>
                        ) : (
                          paginated.items.map((row, rIdx) => (
                            <tr
                              key={rIdx}
                              className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition"
                            >
                              {row.map((cell, cIdx) => {
                                const col = dataset.columns[cIdx];
                                return (
                                  <td
                                    key={cIdx}
                                    className={`px-3.5 py-2.5 whitespace-nowrap ${
                                      col?.isNumeric || col?.isCurrency
                                        ? 'font-mono tabular-nums font-bold text-slate-900 dark:text-amber-300'
                                        : cIdx === 1
                                        ? 'font-bold text-slate-900 dark:text-white'
                                        : 'text-slate-700 dark:text-slate-300'
                                    }`}
                                  >
                                    {cell}
                                  </td>
                                );
                              })}
                            </tr>
                          ))
                        )}
                      </tbody>
                      {dataset.totalsRow && paginated.items.length > 0 && (
                        <tfoot>
                          <tr className="bg-amber-50 dark:bg-amber-500/10 border-t-2 border-amber-400 font-black text-slate-950 dark:text-amber-200">
                            {dataset.totalsRow.map((val, idx) => (
                              <td
                                key={idx}
                                className="px-3.5 py-3 whitespace-nowrap font-mono tabular-nums"
                              >
                                {val}
                              </td>
                            ))}
                          </tr>
                        </tfoot>
                      )}
                    </table>
                  </div>

                  {/* Pagination Footer */}
                  <div className="px-4 py-3 bg-slate-50 dark:bg-slate-950 border-t border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="text-slate-600 dark:text-slate-400 font-bold">
                      عرض{' '}
                      <span className="font-mono tabular-nums text-slate-900 dark:text-white">
                        {paginated.totalItems === 0 ? 0 : paginated.startIndex + 1}–{paginated.endIndex}
                      </span>{' '}
                      من إجمالي{' '}
                      <span className="font-mono tabular-nums text-slate-900 dark:text-white">
                        {paginated.totalItems}
                      </span>{' '}
                      سجل
                    </span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={paginated.page <= 1}
                        onClick={() => setPage((p) => Math.max(1, p - 1))}
                        className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 disabled:opacity-40 text-slate-700 dark:text-slate-200 flex items-center gap-1 cursor-pointer"
                      >
                        <ChevronRight className="w-3.5 h-3.5" />
                        <span>السابق</span>
                      </button>
                      <span className="px-2 font-mono tabular-nums font-bold text-slate-800 dark:text-slate-200">
                        {paginated.page} / {paginated.totalPages}
                      </span>
                      <button
                        type="button"
                        disabled={paginated.page >= paginated.totalPages}
                        onClick={() => setPage((p) => Math.min(paginated.totalPages, p + 1))}
                        className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 disabled:opacity-40 text-slate-700 dark:text-slate-200 flex items-center gap-1 cursor-pointer"
                      >
                        <span>التالي</span>
                        <ChevronLeft className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* Official PDF & Print Preview Modal with Page Numbering */}
      {showPrintModal && dataset && (
        <OfficialReportPrintModal
          title={activeDef.title}
          subtitle={`${activeDef.categoryLabel} — صادر رسمياً من مكتبة التقارير الإدارية`}
          category={activeDef.categoryLabel}
          generatedBy={currentAdminUser?.fullName || 'الإدارة العامة'}
          filterSummary={dataset.filterSummary}
          columns={dataset.columns.map((c) => c.label)}
          data={dataset.totalsRow ? [...searchedRows, dataset.totalsRow] : searchedRows}
          summaryCards={dataset.summaryCards.map((s) => ({ label: s.label, value: s.value }))}
          excelFilename={`قافلة_القائم_${activeDef.id}_${activeSeasonYear || '1448'}`}
          orientation={filters.orientation === 'auto' ? activeDef.defaultOrientation : filters.orientation}
          seasonLabel={`موسم ${activeSeasonYear || '1448'}هـ`}
          onExportExcel={handleExportExcel}
          onClose={() => setShowPrintModal(false)}
        />
      )}
    </div>
  );
};
