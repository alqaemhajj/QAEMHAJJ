import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  Building2,
  Bus,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  FileCheck,
  FileText,
  FolderOpen,
  Headphones,
  History,
  Hotel,
  ListTodo,
  Loader2,
  Lock,
  MessageSquare,
  Package,
  Phone,
  Plane,
  Plus,
  RefreshCw,
  Save,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  StickyNote,
  Trash2,
  User,
  UserCheck,
  Users,
  Wallet,
  XCircle,
} from 'lucide-react';
import type { AdminUser, CampaignSettings, HajjPackage, Pilgrim } from '../../types';
import type {
  JourneyRequirementsConfig,
  JourneySearchResultItem,
  JourneySectionId,
  JourneyServiceRequestItem,
  JourneyTaskItem,
  JourneyTimelineCategory,
  PilgrimJourneyViewPayload,
} from '../../types/pilgrimJourney';
import {
  computePilgrimFinancialSummary,
  createDefaultRequirementsConfig,
  isAirPackageOrPilgrim,
  resolveJourneyAccessPolicy,
} from '../../utils/pilgrimJourneyEngine';
import {
  fetchPilgrimJourneyFileClient,
  fetchRequirementsConfigClient,
  runPilgrimJourneyActionClient,
  searchJourneyFilesClient,
  updatePilgrimJourneyCoreClient,
} from '../../lib/pilgrimJourneyClient';
import { PackageRequirementsConfigModal } from './PackageRequirementsConfigModal';

type JourneyTabKey =
  | 'personal_contact'
  | 'booking'
  | 'finance'
  | 'documents'
  | 'transport'
  | 'housing'
  | 'group_supervisor'
  | 'admin_requirements'
  | 'tasks'
  | 'service_requests'
  | 'admin_notes'
  | 'audit_log';

export type JourneyDirectoryFilterMode = 'all' | 'incomplete' | 'ready' | 'open_tasks' | 'open_requests';

interface PilgrimJourneyFileViewProps {
  pilgrims: Pilgrim[];
  packages: HajjPackage[];
  adminUsers: AdminUser[];
  campaignSettings: CampaignSettings;
  currentAdminUser: AdminUser | null;
  selectedPilgrimId: string | null;
  onSelectPilgrimId: (id: string | null) => void;
  onUpdatePilgrim: (updated: Pilgrim) => void;
  onOpenOfficialReceipt?: (pilgrim: Pilgrim) => void;
  initialDirectoryFilter?: JourneyDirectoryFilterMode;
  initialFocusTab?: JourneyTabKey;
}

const STAGE_STEPS = [
  'التسجيل والمراجعة',
  'المستندات والسداد',
  'التجهيز اللوجستي',
  'جاهز للتفويج',
  'أثناء المناسك',
  'اكتمال الرحلة',
];

const TIMELINE_CATEGORY_LABELS: Record<JourneyTimelineCategory, string> = {
  registration: 'التسجيل',
  booking: 'الحجز والباقة',
  finance: 'المالية',
  documents: 'المستندات',
  transport: 'النقل',
  housing: 'السكن',
  group_supervisor: 'المجموعة والمشرف',
  requirements: 'المتطلبات',
  tasks: 'المهام',
  service_request: 'خدمة العملاء',
  notes: 'الملاحظات',
  system: 'النظام',
};

const formatTimestampAr = (iso?: string): string => {
  if (!iso) return '—';
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    return d.toLocaleString('ar-SA', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
};

export const PilgrimJourneyFileView: React.FC<PilgrimJourneyFileViewProps> = ({
  pilgrims,
  packages,
  adminUsers,
  campaignSettings,
  currentAdminUser,
  selectedPilgrimId,
  onSelectPilgrimId,
  onUpdatePilgrim,
  onOpenOfficialReceipt,
  initialDirectoryFilter = 'all',
  initialFocusTab,
}) => {
  const clientPolicy = useMemo(() => resolveJourneyAccessPolicy(currentAdminUser), [currentAdminUser]);

  // Directory / Search state
  const [searchQuery, setSearchQuery] = useState('');
  const [searchBy, setSearchBy] = useState<
    'all' | 'fileNumber' | 'name' | 'nationalId' | 'mobile' | 'groupNumber'
  >('all');
  const [stageFilter, setStageFilter] = useState<JourneyDirectoryFilterMode>(initialDirectoryFilter);
  const [searchResults, setSearchResults] = useState<JourneySearchResultItem[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState('');

  // Active Journey File state
  const [fileData, setFileData] = useState<PilgrimJourneyViewPayload | null>(null);
  const [loadingFile, setLoadingFile] = useState(false);
  const [fileError, setFileError] = useState('');
  const [activeTab, setActiveTab] = useState<JourneyTabKey>(initialFocusTab || 'personal_contact');
  const [savingMsg, setSavingMsg] = useState('');
  const [actionError, setActionError] = useState('');
  const [busyAction, setBusyAction] = useState(false);

  useEffect(() => {
    setStageFilter(initialDirectoryFilter);
  }, [initialDirectoryFilter]);

  useEffect(() => {
    if (initialFocusTab) {
      setActiveTab(initialFocusTab);
    }
  }, [initialFocusTab, selectedPilgrimId]);

  // Requirements config modal
  const [reqConfig, setReqConfig] = useState<JourneyRequirementsConfig>(() =>
    createDefaultRequirementsConfig()
  );
  const [showReqModal, setShowReqModal] = useState(false);

  // Inline editable form states synced with live fileData
  const [personalForm, setPersonalForm] = useState<Record<string, any>>({});
  const [bookingForm, setBookingForm] = useState<Record<string, any>>({});
  const [transportForm, setTransportForm] = useState<Record<string, any>>({});
  const [housingForm, setHousingForm] = useState<Record<string, any>>({});
  const [groupForm, setGroupForm] = useState<Record<string, any>>({});
  const [financeForm, setFinanceForm] = useState<Record<string, any>>({});

  // Operational creation forms
  const [newDocTitle, setNewDocTitle] = useState('');
  const [newDocUrl, setNewDocUrl] = useState('');
  const [newDocMandatory, setNewDocMandatory] = useState(false);
  const [rejectingDocKey, setRejectingDocKey] = useState<string | null>(null);
  const [rejectReasonInput, setRejectReasonInput] = useState('');

  const [newReqTitle, setNewReqTitle] = useState('');
  const [newReqMandatory, setNewReqMandatory] = useState(true);

  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [newTaskPriority, setNewTaskPriority] = useState<JourneyTaskItem['priority']>('medium');
  const [newTaskAssignee, setNewTaskAssignee] = useState('');
  const [newTaskDueDate, setNewTaskDueDate] = useState('');

  const [newSrCategory, setNewSrCategory] = useState<JourneyServiceRequestItem['category']>('استفسار عام');
  const [newSrSubject, setNewSrSubject] = useState('');
  const [newSrDesc, setNewSrDesc] = useState('');
  const [newSrPriority, setNewSrPriority] = useState<JourneyTaskItem['priority']>('medium');
  const [resolvingSrId, setResolvingSrId] = useState<string | null>(null);
  const [srResolutionText, setSrResolutionText] = useState('');

  const [newNoteContent, setNewNoteContent] = useState('');
  const [newNoteVisibility, setNewNoteVisibility] = useState<
    'all_staff' | 'department_only' | 'management_only'
  >('all_staff');

  const [timelineFilter, setTimelineFilter] = useState<string>('all');

  // Keep live reference to matching pilgrim from parent state for instant cross-department sync
  const liveParentPilgrim = useMemo(
    () => (selectedPilgrimId ? pilgrims.find((p) => p.id === selectedPilgrimId) || null : null),
    [pilgrims, selectedPilgrimId]
  );

  // Signature of parent pilgrim fields so any edit in Transport/Housing/Finance/Pilgrims automatically refreshes Journey File
  const liveParentSyncKey = useMemo(() => {
    if (!liveParentPilgrim) return '';
    return JSON.stringify([
      liveParentPilgrim.status,
      liveParentPilgrim.selectedPackage,
      liveParentPilgrim.transport,
      liveParentPilgrim.busNumber,
      liveParentPilgrim.busSeat,
      liveParentPilgrim.flightNumberOutbound,
      liveParentPilgrim.flightNumberReturn,
      liveParentPilgrim.flightTicketNumber,
      liveParentPilgrim.roomNumberMakkah,
      liveParentPilgrim.roomNumberMadinah,
      liveParentPilgrim.roomNumberMina,
      liveParentPilgrim.paymentApprovedByAdmin,
      liveParentPilgrim.paidAmount,
      liveParentPilgrim.paymentInstallments?.length,
      liveParentPilgrim.groupNumber,
      liveParentPilgrim.groupName,
      liveParentPilgrim.assignedSupervisorName,
      liveParentPilgrim.journeyStage,
      liveParentPilgrim.vaccinationCompleted,
      liveParentPilgrim.nationalIdImage,
    ]);
  }, [liveParentPilgrim]);

  const showSuccessBanner = (msg: string) => {
    setSavingMsg(msg);
    setActionError('');
    setTimeout(() => setSavingMsg((prev) => (prev === msg ? '' : prev)), 3200);
  };

  const loadDirectory = useCallback(async () => {
    setSearching(true);
    setSearchError('');
    const res = await searchJourneyFilesClient({
      query: searchQuery,
      searchBy,
      currentAdminUser,
      fallbackPilgrims: pilgrims,
      fallbackPackages: packages,
    });
    setSearching(false);
    if (res.error) {
      setSearchError(res.error);
      setSearchResults([]);
    } else {
      setSearchResults(res.items);
    }
  }, [searchQuery, searchBy, currentAdminUser, pilgrims, packages]);

  useEffect(() => {
    if (!selectedPilgrimId) {
      const timer = setTimeout(() => {
        void loadDirectory();
      }, 150);
      return () => clearTimeout(timer);
    }
  }, [selectedPilgrimId, loadDirectory]);

  const loadJourneyFile = useCallback(
    async (pilgrimId: string) => {
      setLoadingFile(true);
      setFileError('');
      const res = await fetchPilgrimJourneyFileClient({
        pilgrimId,
        currentAdminUser,
        fallbackPilgrim: pilgrims.find((p) => p.id === pilgrimId) || null,
        fallbackPackages: packages,
        fallbackAdmins: adminUsers,
      });
      setLoadingFile(false);
      if (res.error || !res.data) {
        setFileError(res.error || 'تعذر فتح ملف رحلة الحاج.');
        setFileData(null);
        return;
      }
      setFileData(res.data);
      const p = res.data.pilgrim;
      setPersonalForm({
        firstName: p.firstName || '',
        secondName: p.secondName || '',
        thirdName: p.thirdName || '',
        lastName: p.lastName || '',
        englishFullName: p.englishFullName || '',
        nationality: p.nationality || '',
        currentMarji: p.currentMarji || '',
        mobile: p.mobile || '',
        whatsapp: p.whatsapp || '',
        email: p.email || '',
      });
      setBookingForm({
        selectedPackage: p.selectedPackage || '',
        hajjType: p.hajjType || 'تمتع',
        status: p.status || 'قيد المراجعة',
        journeyStage: p.journeyStage || '',
        statusNotes: p.statusNotes || '',
      });
      setTransportForm({
        transport: p.transport || 'باص',
        busNumber: p.busNumber || '',
        busSeat: p.busSeat || '',
        flightNumberOutbound: p.flightNumberOutbound || '',
        flightNumberReturn: p.flightNumberReturn || '',
        flightTicketNumber: p.flightTicketNumber || '',
      });
      setHousingForm({
        roomNumberMakkah: p.roomNumberMakkah || p.roomNumber || '',
        roomNumberMadinah: p.roomNumberMadinah || '',
        roomNumberMina: p.roomNumberMina || '',
        madinahPrivateRoomRequested: Boolean(p.madinahPrivateRoomRequested),
        madinahPrivateRoomNote: p.madinahPrivateRoomNote || '',
      });
      setGroupForm({
        groupNumber: p.groupNumber || '',
        groupName: p.groupName || '',
        assignedSupervisorId: p.assignedSupervisorId || '',
        assignedSupervisorName: p.assignedSupervisorName || '',
      });
      setFinanceForm({
        totalPackagePrice: p.totalPackagePrice || res.data.matchedPackage?.price || '',
        paidAmount: p.paidAmount || p.transferAmount || '',
        paymentApprovedByAdmin: Boolean(p.paymentApprovedByAdmin),
        bankReferenceNumber: p.bankReferenceNumber || '',
        paymentReceiptDate: p.paymentReceiptDate || '',
      });
    },
    [currentAdminUser, pilgrims, packages, adminUsers]
  );

  // Auto-load & auto-sync whenever selectedPilgrimId OR live parent pilgrim data changes
  useEffect(() => {
    if (selectedPilgrimId) {
      void loadJourneyFile(selectedPilgrimId);
    } else {
      setFileData(null);
    }
  }, [selectedPilgrimId, liveParentSyncKey]);

  useEffect(() => {
    fetchRequirementsConfigClient(currentAdminUser)
      .then((cfg) => setReqConfig(cfg))
      .catch(() => {});
  }, [currentAdminUser]);

  const policy = fileData?.accessPolicy || clientPolicy;

  const handleSaveCoreSection = async (patch: Record<string, any>, successMessage: string) => {
    if (!fileData) return;
    setBusyAction(true);
    setActionError('');
    const res = await updatePilgrimJourneyCoreClient({
      pilgrimId: fileData.pilgrimId,
      patch,
      currentAdminUser,
      fallbackPilgrim: liveParentPilgrim,
      onFallbackUpdatePilgrim: onUpdatePilgrim,
    });
    setBusyAction(false);
    if (!res.ok) {
      setActionError(res.error || 'تعذر حفظ التعديلات.');
      return;
    }
    // Also reflect immediately into parent React state if pilgrim exists locally
    if (liveParentPilgrim) {
      onUpdatePilgrim({ ...liveParentPilgrim, ...patch });
    }
    await loadJourneyFile(fileData.pilgrimId);
    showSuccessBanner(successMessage);
  };

  const handleJourneyAction = async (
    actionType:
      | 'upsert_document'
      | 'review_document'
      | 'toggle_admin_requirement'
      | 'add_admin_requirement'
      | 'upsert_task'
      | 'delete_task'
      | 'upsert_service_request'
      | 'add_admin_note',
    payload: Record<string, any>,
    successMessage: string
  ) => {
    if (!fileData) return;
    setBusyAction(true);
    setActionError('');
    const res = await runPilgrimJourneyActionClient({
      pilgrimId: fileData.pilgrimId,
      actionType,
      payload,
      currentAdminUser,
      fallbackPilgrim: liveParentPilgrim,
    });
    setBusyAction(false);
    if (!res.ok) {
      setActionError(res.error || 'تعذر تنفيذ الإجراء.');
      return;
    }
    await loadJourneyFile(fileData.pilgrimId);
    showSuccessBanner(successMessage);
  };

  const filteredDirectory = useMemo(() => {
    return searchResults.filter((item) => {
      if (stageFilter === 'ready') return item.completenessPercentage === 100;
      if (stageFilter === 'incomplete') return item.completenessPercentage < 100;
      if (stageFilter === 'open_tasks') return item.openTasksCount > 0;
      if (stageFilter === 'open_requests') return item.openServiceRequestsCount > 0;
      return true;
    });
  }, [searchResults, stageFilter]);

  // Define visible tabs dynamically based on server-enforced accessPolicy
  const availableTabs = useMemo(() => {
    const tabs: Array<{
      id: JourneyTabKey;
      label: string;
      icon: React.FC<{ className?: string }>;
      visible: boolean;
      count?: number;
    }> = [
      {
        id: 'personal_contact',
        label: 'الشخصية والاتصال',
        icon: User,
        visible: policy.sections.personal.view || policy.sections.contact.view,
      },
      {
        id: 'booking',
        label: 'الحجز والباقة',
        icon: Package,
        visible: policy.sections.booking.view,
      },
      {
        id: 'finance',
        label: 'الحالة المالية',
        icon: Wallet,
        visible: policy.sections.finance.view,
      },
      {
        id: 'documents',
        label: 'المستندات',
        icon: FileText,
        visible: policy.sections.documents.view,
        count: fileData?.record.documents.filter((d) => d.mandatory && d.status !== 'approved').length,
      },
      {
        id: 'transport',
        label: 'النقل',
        icon: Bus,
        visible: policy.sections.transport.view,
      },
      {
        id: 'housing',
        label: 'السكن',
        icon: Hotel,
        visible: policy.sections.housing.view,
      },
      {
        id: 'group_supervisor',
        label: 'المجموعة والمشرف',
        icon: Users,
        visible: policy.sections.group.view || policy.sections.supervisor.view,
      },
      {
        id: 'admin_requirements',
        label: 'المتطلبات الإدارية',
        icon: ClipboardCheck,
        visible: policy.sections.adminRequirements.view,
        count: fileData?.record.adminRequirements.filter((r) => r.mandatory && !r.completed).length,
      },
      {
        id: 'tasks',
        label: 'المهام',
        icon: ListTodo,
        visible: policy.sections.tasks.view,
        count: fileData?.record.tasks.filter((t) => t.status !== 'done').length,
      },
      {
        id: 'service_requests',
        label: 'خدمة العملاء',
        icon: Headphones,
        visible: policy.sections.serviceRequests.view,
        count: fileData?.record.serviceRequests.filter(
          (r) => r.status === 'open' || r.status === 'in_progress'
        ).length,
      },
      {
        id: 'admin_notes',
        label: 'الملاحظات',
        icon: StickyNote,
        visible: policy.sections.adminNotes.view,
        count: fileData?.record.adminNotes.length,
      },
      {
        id: 'audit_log',
        label: 'السجل والتعديلات',
        icon: History,
        visible: policy.sections.auditLog.view,
      },
    ];
    return tabs.filter((t) => t.visible);
  }, [policy, fileData]);

  // Ensure activeTab is always a permitted tab
  useEffect(() => {
    if (availableTabs.length > 0 && !availableTabs.some((t) => t.id === activeTab)) {
      setActiveTab(availableTabs[0].id);
    }
  }, [availableTabs, activeTab]);

  // ============================================================================
  // VIEW A: SEARCH & DIRECTORY OF PILGRIM JOURNEY FILES
  // ============================================================================
  if (!selectedPilgrimId) {
    return (
      <div className="space-y-6 text-right">
        {/* Top Executive Header */}
        <div className="bg-[#0C1220] border border-amber-500/25 rounded-2xl p-5 sm:p-6 text-white">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
            <div className="space-y-1.5">
              <div className="flex items-center gap-2 text-xs text-slate-300">
                <span>إدارة الحجاج</span>
                <span aria-hidden="true">·</span>
                <span className="text-[#F4C84A] font-semibold">المرجع المركزي الموحّد</span>
                <span aria-hidden="true">·</span>
                <span>الدور الحالي: {clientPolicy.role}</span>
              </div>
              <h2 className="text-xl sm:text-2xl font-black text-white flex items-center gap-2.5">
                <FolderOpen className="w-6 h-6 text-[#F4C84A] shrink-0" />
                <span>ملفات رحلة الحجاج</span>
              </h2>
              <p className="text-xs sm:text-sm text-slate-300 max-w-2xl leading-relaxed">
                ملف إلكتروني شامل ومرتبط لحظياً بكافة أقسام النقل والسكن والمالية والمجموعات دون تكرار للبيانات، مع حساب ديناميكي لاكتمال المتطلبات وصلاحيات محمية على مستوى الخادم.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2.5 shrink-0">
              {clientPolicy.canManageRequirementsConfig && (
                <button
                  type="button"
                  onClick={() => setShowReqModal(true)}
                  className="px-4 py-2.5 rounded-xl bg-[#F4C84A] hover:bg-amber-400 text-slate-950 text-xs font-black flex items-center gap-2 transition whitespace-nowrap cursor-pointer"
                >
                  <SlidersHorizontal className="w-4 h-4" />
                  <span>تخصيص متطلبات الباقات</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => void loadDirectory()}
                className="px-3.5 py-2.5 rounded-xl bg-slate-800/90 hover:bg-slate-700 text-slate-100 border border-slate-700 text-xs font-bold flex items-center gap-1.5 transition whitespace-nowrap cursor-pointer"
              >
                <RefreshCw className={`w-4 h-4 ${searching ? 'animate-spin' : ''}`} />
                <span>تحديث</span>
              </button>
            </div>
          </div>
        </div>

        {/* Role-Aware Search Bar */}
        <div className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-2xl p-4 sm:p-5 space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-12 gap-3">
            <div className="md:col-span-6 relative">
              <Search className="w-4 h-4 text-slate-400 absolute right-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={
                  clientPolicy.canSearchByNationalId && clientPolicy.canSearchByMobile
                    ? 'ابحث برقم الملف، الاسم، رقم الهوية، الجوال، أو رقم المجموعة...'
                    : 'ابحث برقم الملف، الاسم، أو رقم المجموعة...'
                }
                className="w-full bg-slate-50 dark:bg-[#10192D] border border-slate-300 dark:border-slate-700 rounded-xl pr-10 pl-4 py-2.5 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none focus:border-amber-500"
              />
            </div>

            <div className="md:col-span-3">
              <select
                value={searchBy}
                onChange={(e) => setSearchBy(e.target.value as any)}
                className="w-full bg-slate-50 dark:bg-[#10192D] border border-slate-300 dark:border-slate-700 rounded-xl px-3.5 py-2.5 text-xs font-bold text-slate-800 dark:text-slate-200 focus:outline-none focus:border-amber-500"
              >
                <option value="all">بحث شامل (وفق الصلاحيات)</option>
                <option value="fileNumber">رقم ملف الحاج</option>
                <option value="name">اسم الحاج</option>
                <option value="groupNumber">رقم / اسم المجموعة</option>
                {clientPolicy.canSearchByNationalId && (
                  <option value="nationalId">رقم الهوية الوطنية</option>
                )}
                {clientPolicy.canSearchByMobile && <option value="mobile">رقم الجوال</option>}
              </select>
            </div>

            <div className="md:col-span-3 flex items-center gap-1 p-1 bg-slate-100 dark:bg-[#10192D] rounded-xl border border-slate-200 dark:border-slate-800 overflow-x-auto">
              {(
                [
                  { id: 'all', label: 'الكل' },
                  { id: 'incomplete', label: 'قيد الاستكمال' },
                  { id: 'ready', label: 'مكتمل 100%' },
                  { id: 'open_tasks', label: 'لديهم مهام' },
                  { id: 'open_requests', label: 'لديهم طلبات' },
                ] as const
              ).map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setStageFilter(f.id)}
                  className={`flex-1 py-1.5 px-2 rounded-lg text-xs font-bold transition whitespace-nowrap cursor-pointer ${
                    stageFilter === f.id
                      ? 'bg-[#0C1220] text-[#F4C84A] dark:bg-[#F4C84A] dark:text-slate-950'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>

          {(!clientPolicy.canSearchByNationalId || !clientPolicy.canSearchByMobile) && (
            <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
              <Lock className="w-3.5 h-3.5 text-amber-500 shrink-0" />
              <span>
                يتم تقييد البحث بالهوية والجوال وعرض الحقول الحساسة تلقائياً من الخادم وفق صلاحيات دور «{clientPolicy.role}».
              </span>
            </div>
          )}

          {searchError && (
            <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/30 text-red-600 dark:text-red-400 text-xs font-bold flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{searchError}</span>
            </div>
          )}
        </div>

        {/* Results Grid / Table */}
        {searching && searchResults.length === 0 ? (
          <div className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-2xl p-12 flex flex-col items-center justify-center gap-3 text-slate-500">
            <Loader2 className="w-7 h-7 animate-spin text-amber-500" />
            <span className="text-sm font-semibold">جاري تحميل ملفات رحلة الحجاج...</span>
          </div>
        ) : filteredDirectory.length === 0 ? (
          <div className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-2xl p-10 text-center space-y-2">
            <FolderOpen className="w-10 h-10 text-slate-400 mx-auto" />
            <h3 className="text-base font-bold text-slate-800 dark:text-slate-200">
              لا توجد ملفات مطابقة لمعايير البحث الحالية
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              جرّب تعديل كلمة البحث أو اختيار تصنيف آخر لعرض ملفات الحجاج المسجلين.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {filteredDirectory.map((item) => (
              <div
                key={item.id}
                className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 hover:border-amber-500/60 rounded-2xl p-4 sm:p-5 flex flex-col justify-between gap-4 transition-colors"
              >
                <div className="space-y-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                        <span className="text-amber-700 dark:text-[#F4C84A] font-bold">
                          {item.fileNumber}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>موسم {item.seasonYear}هـ</span>
                      </div>
                      <h3 className="text-base font-bold text-slate-900 dark:text-white mt-0.5 truncate">
                        {item.fullName}
                      </h3>
                    </div>
                    <span className="text-xs font-black font-mono tabular-nums text-amber-700 dark:text-[#F4C84A] shrink-0">
                      {item.completenessPercentage}%
                    </span>
                  </div>

                  {/* Progress Bar */}
                  <div className="space-y-1.5">
                    <div className="w-full h-2 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all duration-300 ${
                          item.completenessPercentage === 100
                            ? 'bg-emerald-500'
                            : item.completenessPercentage >= 60
                            ? 'bg-[#F4C84A]'
                            : 'bg-amber-600'
                        }`}
                        style={{ width: `${item.completenessPercentage}%` }}
                      />
                    </div>
                    <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
                      <span className="truncate">{item.currentStage.label}</span>
                      <span className="font-semibold text-slate-700 dark:text-slate-300 shrink-0">
                        {item.status}
                      </span>
                    </div>
                  </div>

                  {/* Clean Metadata Row */}
                  <div className="space-y-1 text-xs text-slate-600 dark:text-slate-300 pt-2 border-t border-slate-100 dark:border-slate-800/80">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-500 dark:text-slate-400">الباقة</span>
                      <span className="font-semibold truncate max-w-[65%]">
                        {item.selectedPackage}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-slate-500 dark:text-slate-400">المجموعة / المشرف</span>
                      <span className="font-semibold truncate max-w-[65%]">
                        {item.groupNumber ? `مجموعة ${item.groupNumber}` : 'غير مخصصة'}
                        {item.assignedSupervisorName ? ` · ${item.assignedSupervisorName}` : ''}
                      </span>
                    </div>
                    {item.nationalId && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-slate-500 dark:text-slate-400">الهوية</span>
                        <span className="font-mono tabular-nums" dir="ltr">
                          {item.nationalId}
                        </span>
                      </div>
                    )}
                    {item.mobile && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-slate-500 dark:text-slate-400">الجوال</span>
                        <span className="font-mono tabular-nums" dir="ltr">
                          {item.mobile}
                        </span>
                      </div>
                    )}
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 pt-3 border-t border-slate-100 dark:border-slate-800/80">
                  <div className="flex items-center gap-2 text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                    <span>مهام: {item.openTasksCount}</span>
                    <span aria-hidden="true">·</span>
                    <span>طلبات: {item.openServiceRequestsCount}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => onSelectPilgrimId(item.id)}
                    className="px-4 py-2 rounded-xl bg-[#0C1220] hover:bg-slate-800 dark:bg-[#F4C84A] dark:hover:bg-amber-400 text-[#F4C84A] dark:text-slate-950 text-xs font-black transition whitespace-nowrap cursor-pointer"
                  >
                    فتح ملف الرحلة
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {showReqModal && (
          <PackageRequirementsConfigModal
            config={reqConfig}
            packages={packages}
            currentAdminUser={currentAdminUser}
            onClose={() => setShowReqModal(false)}
            onSaved={(nextCfg) => {
              setReqConfig(nextCfg);
              void loadDirectory();
            }}
          />
        )}
      </div>
    );
  }

  // ============================================================================
  // VIEW B: UNIFIED PILGRIM JOURNEY FILE PAGE
  // ============================================================================
  if (loadingFile && !fileData) {
    return (
      <div className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-2xl p-14 flex flex-col items-center justify-center gap-3 text-slate-500">
        <Loader2 className="w-8 h-8 animate-spin text-amber-500" />
        <span className="text-sm font-bold">جاري تحميل ملف رحلة الحاج وتطبيق صلاحيات القسم...</span>
      </div>
    );
  }

  if (fileError || !fileData) {
    return (
      <div className="bg-white dark:bg-[#0B1221] border border-red-500/30 rounded-2xl p-8 text-center space-y-4">
        <AlertCircle className="w-10 h-10 text-red-500 mx-auto" />
        <p className="text-sm font-bold text-red-600 dark:text-red-400">
          {fileError || 'تعذر العثور على ملف الحاج.'}
        </p>
        <button
          type="button"
          onClick={() => onSelectPilgrimId(null)}
          className="px-5 py-2.5 rounded-xl bg-slate-900 text-white text-xs font-bold cursor-pointer"
        >
          العودة لقائمة ملفات الحجاج
        </button>
      </div>
    );
  }

  const p = fileData.pilgrim;
  const fullName = [p.firstName, p.secondName, p.thirdName, p.lastName].filter(Boolean).join(' ') || 'حاج مسجل';
  const initials = `${(p.firstName || 'ح').slice(0, 1)}${(p.lastName || '').slice(0, 1)}`;
  const isAir = isAirPackageOrPilgrim(p, fileData.matchedPackage);
  const finSummary = computePilgrimFinancialSummary(p, fileData.matchedPackage);

  const jumpToCategoryTab = (catKey: string) => {
    const map: Record<string, JourneyTabKey> = {
      basicData: 'personal_contact',
      documents: 'documents',
      financial: 'finance',
      transport: 'transport',
      housing: 'housing',
      groupSupervisor: 'group_supervisor',
      adminRequirements: 'admin_requirements',
    };
    const target = map[catKey];
    if (target && availableTabs.some((t) => t.id === target)) {
      setActiveTab(target);
    }
  };

  return (
    <div className="space-y-5 text-right">
      {/* Top Breadcrumb & Actions Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 text-xs text-slate-600 dark:text-slate-400">
          <button
            type="button"
            onClick={() => onSelectPilgrimId(null)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 hover:border-amber-500/50 text-slate-800 dark:text-slate-200 font-bold transition cursor-pointer"
          >
            <ArrowRight className="w-3.5 h-3.5" />
            <span>كافة الملفات</span>
          </button>
          <span aria-hidden="true">/</span>
          <span className="font-mono tabular-nums font-bold text-amber-700 dark:text-[#F4C84A]">
            {fileData.fileNumber}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {policy.canManageRequirementsConfig && (
            <button
              type="button"
              onClick={() => setShowReqModal(true)}
              className="px-3.5 py-2 rounded-xl bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-700 hover:border-amber-500 text-xs font-bold text-slate-800 dark:text-slate-200 flex items-center gap-1.5 transition cursor-pointer"
            >
              <SlidersHorizontal className="w-3.5 h-3.5 text-amber-500" />
              <span>تخصيص متطلبات الباقة</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => void loadJourneyFile(fileData.pilgrimId)}
            className="px-3.5 py-2 rounded-xl bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-700 hover:border-amber-500 text-xs font-bold text-slate-800 dark:text-slate-200 flex items-center gap-1.5 transition cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingFile ? 'animate-spin' : ''}`} />
            <span>مزامنة فورية</span>
          </button>
        </div>
      </div>

      {/* Feedback banners */}
      {savingMsg && (
        <div className="px-4 py-3 rounded-xl bg-emerald-500/12 border border-emerald-500/35 text-emerald-700 dark:text-emerald-300 text-xs font-bold flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{savingMsg}</span>
        </div>
      )}
      {actionError && (
        <div className="px-4 py-3 rounded-xl bg-red-500/12 border border-red-500/35 text-red-700 dark:text-red-300 text-xs font-bold flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{actionError}</span>
        </div>
      )}

      {/* EXECUTIVE PILGRIM IDENTITY CARD (Navy & Gold Signature) */}
      <div className="bg-[#0C1220] border border-amber-500/30 rounded-2xl p-5 sm:p-6 text-white space-y-5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-5">
          {/* Identity Summary */}
          <div className="flex items-start gap-4 min-w-0">
            <div className="w-14 h-14 sm:w-16 sm:h-16 rounded-2xl bg-[#12192C] border border-[#F4C84A]/45 text-[#F4C84A] flex items-center justify-center text-xl font-black shrink-0">
              {initials}
            </div>
            <div className="min-w-0 space-y-1.5">
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-slate-300">
                <span className="font-mono tabular-nums font-bold text-[#F4C84A]">
                  ملف رقم: {fileData.fileNumber}
                </span>
                <span aria-hidden="true">·</span>
                <span>موسم {fileData.seasonYear}هـ</span>
                <span aria-hidden="true">·</span>
                <span>{fileData.matchedPackage?.type || (isAir ? 'طيران' : 'بري')}</span>
                <span aria-hidden="true">·</span>
                <span className="font-semibold text-white">الحالة: {p.status || 'قيد المراجعة'}</span>
              </div>
              <h1 className="text-xl sm:text-2xl font-black text-white leading-snug break-words">
                {fullName}
              </h1>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-300">
                <span>الباقة: <strong className="text-white">{p.selectedPackage || 'التسجيل العام'}</strong></span>
                <span aria-hidden="true">·</span>
                <span>
                  المشرف المسؤول:{' '}
                  <strong className="text-[#F4C84A]">
                    {p.assignedSupervisorName || 'غير معيّن بعد'}
                  </strong>
                </span>
                <span aria-hidden="true">·</span>
                <span>
                  المجموعة:{' '}
                  <strong className="text-white">
                    {p.groupNumber ? `${p.groupNumber}${p.groupName ? ` (${p.groupName})` : ''}` : 'غير مخصصة'}
                  </strong>
                </span>
              </div>
            </div>
          </div>

          {/* Dynamic Completeness Indicator */}
          <div className="flex items-center gap-4 bg-[#12192C] border border-slate-700/80 rounded-2xl px-4 py-3.5 shrink-0">
            <div className="relative w-16 h-16 shrink-0">
              <svg viewBox="0 0 36 36" className="w-16 h-16 -rotate-90">
                <path
                  d="M18 2.0845 a 15.9155 15.9155 0 0 1 0 31.831 a 15.9155 15.9155 0 0 1 0 -31.831"
                  fill="none"
                  stroke="#1E293B"
                  strokeWidth="3.2"
                />
                <path
                  d="M18 2.0845 a 15.9155 15.9155 0 0 1 0 31.831 a 15.9155 15.9155 0 0 1 0 -31.831"
                  fill="none"
                  stroke={
                    fileData.completeness.percentage === 100
                      ? '#20B995'
                      : fileData.completeness.percentage >= 60
                      ? '#F4C84A'
                      : '#D97706'
                  }
                  strokeWidth="3.2"
                  strokeDasharray={`${fileData.completeness.percentage}, 100`}
                  strokeLinecap="round"
                />
              </svg>
              <div className="absolute inset-0 flex items-center justify-center font-mono tabular-nums text-sm font-black text-white">
                {fileData.completeness.percentage}%
              </div>
            </div>
            <div className="space-y-1 min-w-0">
              <div className="text-xs font-bold text-[#F4C84A]">اكتمال متطلبات الملف</div>
              <div className="text-xs text-slate-300 font-mono tabular-nums">
                {fileData.completeness.completedSubItems} من {fileData.completeness.totalMandatorySubItems} متطلب إلزامي
              </div>
              <div className="text-[11px] text-slate-400 truncate max-w-[200px]">
                المرحلة: {fileData.currentStage.label}
              </div>
            </div>
          </div>
        </div>

        {/* 6-Step Journey Stage Bar */}
        <div className="pt-4 border-t border-slate-800/90 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="text-slate-300 font-semibold">
              المرحلة الحالية من الرحلة:{' '}
              <strong className="text-[#F4C84A]">{fileData.currentStage.label}</strong>
            </span>
            <span className="text-[11px] text-slate-400">
              قالب المتطلبات المطبق: {fileData.completeness.profileUsed}
            </span>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-6 gap-2">
            {STAGE_STEPS.map((label, idx) => {
              const stepNum = idx + 1;
              const isDone = fileData.currentStage.stepIndex > stepNum;
              const isCurrent = fileData.currentStage.stepIndex === stepNum;
              return (
                <div
                  key={label}
                  className={`px-2.5 py-2 rounded-xl border text-[11px] font-bold flex items-center gap-1.5 ${
                    isCurrent
                      ? 'bg-[#F4C84A]/15 border-[#F4C84A] text-[#F4C84A]'
                      : isDone
                      ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                      : 'bg-[#12192C]/60 border-slate-800 text-slate-400'
                  }`}
                >
                  <span className="font-mono tabular-nums">{stepNum}.</span>
                  <span className="truncate">{label}</span>
                </div>
              );
            })}
          </div>
        </div>

        {/* Interactive Completeness Pillar Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2 pt-2">
          {fileData.completeness.categories.map((cat) => (
            <button
              key={cat.key}
              type="button"
              onClick={() => jumpToCategoryTab(cat.key)}
              className={`text-right px-3 py-2 rounded-xl border transition cursor-pointer ${
                !cat.mandatory
                  ? 'bg-[#12192C]/40 border-slate-800/80 text-slate-400'
                  : cat.completed
                  ? 'bg-emerald-500/10 border-emerald-500/35 text-emerald-200 hover:border-emerald-400'
                  : 'bg-[#12192C] border-amber-500/30 text-slate-200 hover:border-[#F4C84A]'
              }`}
              title={cat.missingDetails.length > 0 ? `ناقص: ${cat.missingDetails.join('، ')}` : 'مكتمل'}
            >
              <div className="flex items-center justify-between gap-1 text-[11px] font-mono tabular-nums">
                <span className={cat.completed ? 'text-emerald-400 font-bold' : 'text-[#F4C84A] font-bold'}>
                  {cat.percentage}%
                </span>
                <span className="text-slate-400">
                  {cat.completedSubItems}/{cat.totalSubItems}
                </span>
              </div>
              <div className="text-[11px] font-semibold truncate mt-0.5">{cat.label}</div>
            </button>
          ))}
        </div>
      </div>

      {/* ORGANIZED TABS NAVIGATION */}
      <div className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-2xl p-2 overflow-x-auto">
        <div className="flex items-center gap-1.5 min-w-max">
          {availableTabs.map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`px-3.5 py-2.5 rounded-xl text-xs font-bold flex items-center gap-2 transition whitespace-nowrap shrink-0 cursor-pointer ${
                  active
                    ? 'bg-[#0C1220] text-[#F4C84A] dark:bg-[#F4C84A] dark:text-slate-950'
                    : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-[#10192D]'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span>{tab.label}</span>
                {typeof tab.count === 'number' && tab.count > 0 && (
                  <span
                    className={`font-mono tabular-nums text-[11px] ${
                      active ? 'opacity-90' : 'text-amber-600 dark:text-[#F4C84A]'
                    }`}
                  >
                    ({tab.count})
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* TAB CONTENT WORKSPACE */}
      <div className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 sm:p-6">
        {/* TAB 1: PERSONAL + CONTACT */}
        {activeTab === 'personal_contact' && (
          <div className="space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-200 dark:border-slate-800">
              <div>
                <h3 className="text-base font-bold text-slate-900 dark:text-white">
                  البيانات الشخصية وبيانات الاتصال
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  مرتبطة مباشرة بسجل الحاج الأساسي دون نسخ مكررة — يتم إخفاء الحقول الحساسة تلقائياً لغير المخولين
                </p>
              </div>
              {policy.sections.personal.edit && (
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={() => {
                    const patch: Record<string, any> = {
                      firstName: personalForm.firstName,
                      secondName: personalForm.secondName,
                      thirdName: personalForm.thirdName,
                      lastName: personalForm.lastName,
                      englishFullName: personalForm.englishFullName,
                      nationality: personalForm.nationality,
                      currentMarji: personalForm.currentMarji,
                    };
                    if (policy.sections.contact.edit) {
                      patch.mobile = personalForm.mobile;
                      patch.whatsapp = personalForm.whatsapp;
                      patch.email = personalForm.email;
                    }
                    void handleSaveCoreSection(patch, 'تم تحديث البيانات الشخصية والاتصال وانعكاسها في جميع الأقسام.');
                  }}
                  className="px-4 py-2 rounded-xl bg-[#D97706] hover:bg-[#B45309] dark:bg-[#F4C84A] dark:hover:bg-amber-400 text-white dark:text-slate-950 text-xs font-black flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>حفظ التعديلات</span>
                </button>
              )}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {[
                { key: 'firstName', label: 'الاسم الأول' },
                { key: 'secondName', label: 'اسم الأب' },
                { key: 'thirdName', label: 'اسم الجد' },
                { key: 'lastName', label: 'اسم العائلة' },
                { key: 'englishFullName', label: 'الاسم بالإنجليزية', dir: 'ltr' },
                { key: 'nationality', label: 'الجنسية' },
                { key: 'currentMarji', label: 'مرجع التقليد' },
              ].map((field) => (
                <div key={field.key} className="space-y-1">
                  <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400">
                    {field.label}
                  </label>
                  <input
                    type="text"
                    dir={field.dir || 'rtl'}
                    disabled={!policy.sections.personal.edit}
                    value={personalForm[field.key] || ''}
                    onChange={(e) =>
                      setPersonalForm((prev) => ({ ...prev, [field.key]: e.target.value }))
                    }
                    className="w-full bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2 text-sm text-slate-900 dark:text-white disabled:opacity-75 focus:outline-none focus:border-amber-500"
                  />
                </div>
              ))}

              {/* National ID — Shown ONLY if permitted by server policy */}
              <div className="space-y-1">
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400">
                  رقم الهوية الوطنية / الإقامة
                </label>
                {policy.canViewNationalId ? (
                  <div
                    className="w-full bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2 text-sm font-mono tabular-nums text-slate-900 dark:text-white"
                    dir="ltr"
                  >
                    {p.nationalId || '—'}
                  </div>
                ) : (
                  <div className="w-full bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-3.5 py-2 text-xs text-slate-500 flex items-center gap-1.5">
                    <Lock className="w-3.5 h-3.5 text-amber-500" />
                    <span>محجوب وفق صلاحيات الدور</span>
                  </div>
                )}
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400">
                  تاريخ الميلاد / الجنس
                </label>
                <div className="w-full bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2 text-sm text-slate-900 dark:text-white">
                  {p.gender || '—'}
                  {policy.canViewNationalId && (p.birthDateHijri || p.birthDate)
                    ? ` · ${p.birthDateHijri || p.birthDate}`
                    : ''}
                </div>
              </div>
            </div>

            {/* Contact Section */}
            <div className="pt-4 border-t border-slate-200 dark:border-slate-800 space-y-3">
              <h4 className="text-sm font-bold text-slate-900 dark:text-[#F4C84A] flex items-center gap-2">
                <Phone className="w-4 h-4" />
                <span>بيانات الاتصال</span>
              </h4>
              {policy.sections.contact.view ? (
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  <div className="space-y-1">
                    <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400">
                      رقم الجوال
                    </label>
                    <input
                      type="text"
                      dir="ltr"
                      disabled={!policy.sections.contact.edit}
                      value={personalForm.mobile || ''}
                      onChange={(e) =>
                        setPersonalForm((prev) => ({ ...prev, mobile: e.target.value }))
                      }
                      className="w-full bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2 text-sm font-mono tabular-nums text-slate-900 dark:text-white disabled:opacity-75"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400">
                      رقم الواتساب
                    </label>
                    <input
                      type="text"
                      dir="ltr"
                      disabled={!policy.sections.contact.edit}
                      value={personalForm.whatsapp || ''}
                      onChange={(e) =>
                        setPersonalForm((prev) => ({ ...prev, whatsapp: e.target.value }))
                      }
                      className="w-full bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2 text-sm font-mono tabular-nums text-slate-900 dark:text-white disabled:opacity-75"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400">
                      البريد الإلكتروني
                    </label>
                    <input
                      type="email"
                      dir="ltr"
                      disabled={!policy.sections.contact.edit}
                      value={personalForm.email || ''}
                      onChange={(e) =>
                        setPersonalForm((prev) => ({ ...prev, email: e.target.value }))
                      }
                      className="w-full bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2 text-sm font-mono text-slate-900 dark:text-white disabled:opacity-75"
                    />
                  </div>
                </div>
              ) : (
                <div className="p-4 rounded-xl bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-800 text-xs text-slate-500 flex items-center gap-2">
                  <Lock className="w-4 h-4 text-amber-500" />
                  <span>بيانات الاتصال الشخصية محجوبة عن دور «{policy.role}» حفاظاً على خصوصية الحاج.</span>
                </div>
              )}
            </div>

            {/* Companions & Health Snapshot */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-4 border-t border-slate-200 dark:border-slate-800">
              <div className="space-y-2">
                <h4 className="text-xs font-bold text-slate-700 dark:text-slate-300">المرافقون والمحرم</h4>
                {Array.isArray(p.mahramDetails) && p.mahramDetails.length > 0 ? (
                  <div className="space-y-1.5">
                    {p.mahramDetails.map((m: any, idx: number) => (
                      <div
                        key={idx}
                        className="px-3.5 py-2 rounded-xl bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-800 text-xs flex items-center justify-between"
                      >
                        <span className="font-bold text-slate-900 dark:text-white">{m.name}</span>
                        <span className="text-slate-500 dark:text-slate-400">
                          {m.relation}
                          {m.nationalId ? ` · ${m.nationalId}` : ''}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-slate-500">لا يوجد مرافقون مسجلون في الاستمارة.</p>
                )}
              </div>

              {policy.canViewHealth && (
                <div className="space-y-2">
                  <h4 className="text-xs font-bold text-slate-700 dark:text-slate-300">الحالة الصحية والتطعيم</h4>
                  <div className="px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-800 text-xs space-y-1 text-slate-700 dark:text-slate-300">
                    <div>
                      الحالات الصحية:{' '}
                      <strong>
                        {Array.isArray(p.healthConditions) && p.healthConditions.length > 0
                          ? p.healthConditions.join('، ')
                          : 'سليم ولله الحمد'}
                      </strong>
                    </div>
                    <div>
                      التطعيمات:{' '}
                      <strong className={p.vaccinationCompleted ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600'}>
                        {p.vaccinationCompleted ? `مكتملة (${p.vaccinationDate || 'مؤكد'})` : 'لم يتم التبليغ بعد'}
                      </strong>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* TAB 2: BOOKING & PACKAGE */}
        {activeTab === 'booking' && (
          <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-200 dark:border-slate-800">
              <div>
                <h3 className="text-base font-bold text-slate-900 dark:text-white">بيانات الحجز والباقة</h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  تعديل حالة الحجز أو الباقة ينعكس فوراً في سجل الحجاج ومؤشر اكتمال الملف
                </p>
              </div>
              {policy.sections.booking.edit && (
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={() =>
                    void handleSaveCoreSection(
                      bookingForm,
                      'تم حفظ تحديثات الحجز والباقة وتحديث المرحلة تلقائياً.'
                    )
                  }
                  className="px-4 py-2 rounded-xl bg-[#D97706] hover:bg-[#B45309] dark:bg-[#F4C84A] dark:hover:bg-amber-400 text-white dark:text-slate-950 text-xs font-black flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>حفظ بيانات الحجز</span>
                </button>
              )}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
              <div className="space-y-1">
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400">
                  الباقة المختارة
                </label>
                <select
                  disabled={!policy.sections.booking.edit}
                  value={bookingForm.selectedPackage || ''}
                  onChange={(e) =>
                    setBookingForm((prev) => ({ ...prev, selectedPackage: e.target.value }))
                  }
                  className="w-full bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2 text-sm text-slate-900 dark:text-white disabled:opacity-75"
                >
                  <option value="">التسجيل العام</option>
                  {packages.map((pkg) => (
                    <option key={pkg.id} value={pkg.title}>
                      {pkg.title} ({pkg.price})
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400">
                  حالة الحجز
                </label>
                <select
                  disabled={!policy.sections.booking.edit}
                  value={bookingForm.status || 'قيد المراجعة'}
                  onChange={(e) => setBookingForm((prev) => ({ ...prev, status: e.target.value }))}
                  className="w-full bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2 text-sm text-slate-900 dark:text-white disabled:opacity-75"
                >
                  {['قيد المراجعة', 'تم القبول', 'مقبول ومؤكد', 'مكتمل الدفع', 'مكتمل', 'معتذر', 'مرفوض'].map(
                    (st) => (
                      <option key={st} value={st}>
                        {st}
                      </option>
                    )
                  )}
                </select>
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400">
                  نوع النسك / الحج
                </label>
                <input
                  type="text"
                  disabled={!policy.sections.booking.edit}
                  value={bookingForm.hajjType || ''}
                  onChange={(e) => setBookingForm((prev) => ({ ...prev, hajjType: e.target.value }))}
                  className="w-full bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2 text-sm text-slate-900 dark:text-white disabled:opacity-75"
                />
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400">
                  المرحلة التشغيلية للرحلة
                </label>
                <select
                  disabled={!policy.sections.booking.edit}
                  value={bookingForm.journeyStage || ''}
                  onChange={(e) =>
                    setBookingForm((prev) => ({ ...prev, journeyStage: e.target.value }))
                  }
                  className="w-full bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2 text-sm text-slate-900 dark:text-white disabled:opacity-75"
                >
                  <option value="">تلقائي حسب اكتمال المتطلبات</option>
                  <option value="in_rituals">أثناء أداء المناسك والرحلة</option>
                  <option value="completed">اكتملت الرحلة بحمد الله</option>
                </select>
              </div>
            </div>

            {fileData.matchedPackage && (
              <div className="p-4 rounded-xl bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-800 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
                <div>
                  <span className="text-slate-500 block">نوع النقل بالباقة</span>
                  <strong className="text-slate-900 dark:text-white">{fileData.matchedPackage.transport}</strong>
                </div>
                <div>
                  <span className="text-slate-500 block">سكن مكة المكرمة</span>
                  <strong className="text-slate-900 dark:text-white">
                    {fileData.matchedPackage.accommodationMakkah || '—'}
                  </strong>
                </div>
                <div>
                  <span className="text-slate-500 block">سكن المدينة المنورة</span>
                  <strong className="text-slate-900 dark:text-white">
                    {fileData.matchedPackage.accommodationMadinah || '—'}
                  </strong>
                </div>
                <div>
                  <span className="text-slate-500 block">مخيم منى</span>
                  <strong className="text-slate-900 dark:text-white">
                    {fileData.matchedPackage.campMina || '—'}
                  </strong>
                </div>
              </div>
            )}
          </div>
        )}

        {/* TAB 3: FINANCE */}
        {activeTab === 'finance' && policy.sections.finance.view && (
          <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-200 dark:border-slate-800">
              <div>
                <h3 className="text-base font-bold text-slate-900 dark:text-white">الحالة المالية والدفعات</h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  تظهر هذه البيانات للإدارة العامة والإشراف المالي فقط وتنعكس تلقائياً مع قسم المالية
                </p>
              </div>
              <div className="flex items-center gap-2">
                {onOpenOfficialReceipt && liveParentPilgrim && (
                  <button
                    type="button"
                    onClick={() => onOpenOfficialReceipt(liveParentPilgrim)}
                    className="px-3.5 py-2 rounded-xl border border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                  >
                    <FileCheck className="w-3.5 h-3.5" />
                    <span>سند القبض الرسمي</span>
                  </button>
                )}
                {policy.sections.finance.edit && (
                  <button
                    type="button"
                    disabled={busyAction}
                    onClick={() =>
                      void handleSaveCoreSection(
                        {
                          totalPackagePrice: financeForm.totalPackagePrice,
                          paidAmount: financeForm.paidAmount,
                          paymentApprovedByAdmin: financeForm.paymentApprovedByAdmin,
                          paymentReceived: financeForm.paymentApprovedByAdmin,
                          bankReferenceNumber: financeForm.bankReferenceNumber,
                          paymentReceiptDate: financeForm.paymentReceiptDate,
                        },
                        'تم تحديث الحالة المالية واعتمادها في النظام المالي وملف الحاج.'
                      )
                    }
                    className="px-4 py-2 rounded-xl bg-[#D97706] hover:bg-[#B45309] dark:bg-[#F4C84A] dark:hover:bg-amber-400 text-white dark:text-slate-950 text-xs font-black flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    <Save className="w-3.5 h-3.5" />
                    <span>حفظ التحديث المالي</span>
                  </button>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div className="p-4 rounded-xl bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-800">
                <div className="text-xs text-slate-500 dark:text-slate-400">إجمالي سعر الباقة</div>
                <div className="text-xl font-black font-mono tabular-nums text-slate-900 dark:text-white mt-1">
                  {finSummary.totalPrice.toLocaleString('en-US')} ر.س
                </div>
              </div>
              <div className="p-4 rounded-xl bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-800">
                <div className="text-xs text-slate-500 dark:text-slate-400">إجمالي المسدد</div>
                <div className="text-xl font-black font-mono tabular-nums text-emerald-600 dark:text-emerald-400 mt-1">
                  {finSummary.totalPaid.toLocaleString('en-US')} ر.س
                </div>
              </div>
              <div className="p-4 rounded-xl bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-800">
                <div className="text-xs text-slate-500 dark:text-slate-400">المتبقي</div>
                <div className="text-xl font-black font-mono tabular-nums text-amber-600 dark:text-[#F4C84A] mt-1">
                  {finSummary.remaining.toLocaleString('en-US')} ر.س
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
              <div className="space-y-1">
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400">
                  سعر الباقة المعتمد (ر.س)
                </label>
                <input
                  type="text"
                  dir="ltr"
                  disabled={!policy.sections.finance.edit}
                  value={financeForm.totalPackagePrice || ''}
                  onChange={(e) =>
                    setFinanceForm((prev) => ({ ...prev, totalPackagePrice: e.target.value }))
                  }
                  className="w-full bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2 text-sm font-mono tabular-nums text-slate-900 dark:text-white disabled:opacity-75"
                />
              </div>
              <div className="space-y-1">
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400">
                  المبلغ المسدد (ر.س)
                </label>
                <input
                  type="text"
                  dir="ltr"
                  disabled={!policy.sections.finance.edit}
                  value={financeForm.paidAmount || ''}
                  onChange={(e) =>
                    setFinanceForm((prev) => ({ ...prev, paidAmount: e.target.value }))
                  }
                  className="w-full bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2 text-sm font-mono tabular-nums text-slate-900 dark:text-white disabled:opacity-75"
                />
              </div>
              <div className="space-y-1">
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400">
                  رقم مرجع الحوالة
                </label>
                <input
                  type="text"
                  dir="ltr"
                  disabled={!policy.sections.finance.edit}
                  value={financeForm.bankReferenceNumber || ''}
                  onChange={(e) =>
                    setFinanceForm((prev) => ({ ...prev, bankReferenceNumber: e.target.value }))
                  }
                  className="w-full bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2 text-sm font-mono text-slate-900 dark:text-white disabled:opacity-75"
                />
              </div>
              <div className="space-y-1">
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400">
                  اعتماد السداد المالي
                </label>
                <label className="flex items-center justify-between px-3.5 py-2 rounded-xl bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-700 cursor-pointer">
                  <span className="text-xs font-bold text-slate-800 dark:text-slate-200">
                    {financeForm.paymentApprovedByAdmin ? 'معتمد ومؤكد ✓' : 'بانتظار الاعتماد'}
                  </span>
                  <input
                    type="checkbox"
                    disabled={!policy.sections.finance.edit}
                    checked={Boolean(financeForm.paymentApprovedByAdmin)}
                    onChange={(e) =>
                      setFinanceForm((prev) => ({
                        ...prev,
                        paymentApprovedByAdmin: e.target.checked,
                      }))
                    }
                    className="w-4 h-4 accent-emerald-500"
                  />
                </label>
              </div>
            </div>

            {Array.isArray(p.paymentInstallments) && p.paymentInstallments.length > 0 && (
              <div className="space-y-2 pt-3 border-t border-slate-200 dark:border-slate-800">
                <h4 className="text-xs font-bold text-slate-700 dark:text-slate-300">
                  سجل الدفعات المسجلة ({p.paymentInstallments.length})
                </h4>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs text-right">
                    <thead className="bg-slate-50 dark:bg-[#10192D] text-slate-500 dark:text-slate-400">
                      <tr>
                        <th className="px-3 py-2.5 font-bold">البيان</th>
                        <th className="px-3 py-2.5 font-bold">المبلغ</th>
                        <th className="px-3 py-2.5 font-bold">التاريخ</th>
                        <th className="px-3 py-2.5 font-bold">الطريقة / المرجع</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                      {p.paymentInstallments.map((inst: any) => (
                        <tr key={inst.id}>
                          <td className="px-3 py-2.5 font-semibold text-slate-900 dark:text-white">
                            {inst.title}
                          </td>
                          <td className="px-3 py-2.5 font-mono tabular-nums font-bold text-emerald-600 dark:text-emerald-400">
                            {inst.amount} ر.س
                          </td>
                          <td className="px-3 py-2.5 font-mono tabular-nums text-slate-500">
                            {inst.date}
                          </td>
                          <td className="px-3 py-2.5 text-slate-600 dark:text-slate-300">
                            {inst.paymentMethod} {inst.referenceNumber ? `· ${inst.referenceNumber}` : ''}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}

        {/* TAB 4: DOCUMENTS */}
        {activeTab === 'documents' && policy.sections.documents.view && (
          <div className="space-y-5">
            <div className="pb-3 border-b border-slate-200 dark:border-slate-800">
              <h3 className="text-base font-bold text-slate-900 dark:text-white">
                المستندات والوثائق المطلوبة للباقة
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                تتزامن تلقائياً مع صورة الهوية والتطعيم وتذكرة الطيران، وتؤثر مباشرة في نسبة اكتمال الملف
              </p>
            </div>

            <div className="space-y-3">
              {fileData.record.documents.map((docItem) => (
                <div
                  key={docItem.id}
                  className="p-4 rounded-xl bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                >
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span className="font-bold text-slate-900 dark:text-white">{docItem.title}</span>
                      <span aria-hidden="true">·</span>
                      <span className="text-slate-500 dark:text-slate-400">
                        {docItem.mandatory ? 'إلزامي' : 'اختياري'}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span
                        className={`font-bold ${
                          docItem.status === 'approved'
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : docItem.status === 'rejected'
                            ? 'text-red-600 dark:text-red-400'
                            : docItem.status === 'submitted'
                            ? 'text-sky-600 dark:text-sky-400'
                            : 'text-amber-600 dark:text-[#F4C84A]'
                        }`}
                      >
                        {docItem.status === 'approved'
                          ? 'معتمد ✓'
                          : docItem.status === 'rejected'
                          ? 'مرفوض'
                          : docItem.status === 'submitted'
                          ? 'مرفوع بانتظار الاعتماد'
                          : 'بانتظار الاستلام'}
                      </span>
                    </div>
                    {docItem.rejectionReason && (
                      <div className="text-xs text-red-600 dark:text-red-400">
                        سبب الرفض: {docItem.rejectionReason}
                      </div>
                    )}
                    {docItem.notes && (
                      <div className="text-xs text-slate-500 dark:text-slate-400">{docItem.notes}</div>
                    )}
                    {docItem.fileUrl && (
                      <a
                        href={docItem.fileUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-xs font-bold text-amber-700 dark:text-[#F4C84A] hover:underline"
                      >
                        <FileText className="w-3.5 h-3.5" />
                        <span>معاينة المرفق</span>
                      </a>
                    )}
                  </div>

                  {policy.sections.documents.edit && (
                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      {docItem.status !== 'approved' && (
                        <button
                          type="button"
                          disabled={busyAction}
                          onClick={() =>
                            void handleJourneyAction(
                              'review_document',
                              { key: docItem.key, title: docItem.title, status: 'approved' },
                              `تم اعتماد مستند «${docItem.title}».`
                            )
                          }
                          className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold flex items-center gap-1 cursor-pointer"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          <span>اعتماد</span>
                        </button>
                      )}
                      {docItem.status !== 'rejected' && (
                        <button
                          type="button"
                          onClick={() => {
                            setRejectingDocKey(docItem.key);
                            setRejectReasonInput(docItem.rejectionReason || '');
                          }}
                          className="px-3 py-1.5 rounded-lg border border-red-500/40 text-red-600 dark:text-red-400 hover:bg-red-500/10 text-xs font-bold flex items-center gap-1 cursor-pointer"
                        >
                          <XCircle className="w-3.5 h-3.5" />
                          <span>رفض</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>

            {rejectingDocKey && (
              <div className="p-4 rounded-xl bg-red-500/5 border border-red-500/30 space-y-2.5">
                <div className="text-xs font-bold text-red-600 dark:text-red-400">
                  أدخل سبب رفض المستند
                </div>
                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    type="text"
                    value={rejectReasonInput}
                    onChange={(e) => setRejectReasonInput(e.target.value)}
                    placeholder="مثلاً: الصورة غير واضحة أو منتهية الصلاحية..."
                    className="flex-1 bg-white dark:bg-[#0B1221] border border-red-500/30 rounded-xl px-3.5 py-2 text-xs text-slate-900 dark:text-white"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      const key = rejectingDocKey;
                      setRejectingDocKey(null);
                      void handleJourneyAction(
                        'review_document',
                        { key, status: 'rejected', rejectionReason: rejectReasonInput.trim() || 'غير مطابق' },
                        'تم تسجيل حالة رفض المستند وإضافتها للسجل.'
                      );
                    }}
                    className="px-4 py-2 rounded-xl bg-red-600 text-white text-xs font-bold cursor-pointer"
                  >
                    تأكيد الرفض
                  </button>
                  <button
                    type="button"
                    onClick={() => setRejectingDocKey(null)}
                    className="px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-bold cursor-pointer"
                  >
                    إلغاء
                  </button>
                </div>
              </div>
            )}

            {policy.sections.documents.edit && (
              <div className="pt-4 border-t border-slate-200 dark:border-slate-800 space-y-3">
                <h4 className="text-xs font-bold text-slate-700 dark:text-slate-300">
                  إضافة مستند جديد لملف الحاج
                </h4>
                <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
                  <input
                    type="text"
                    value={newDocTitle}
                    onChange={(e) => setNewDocTitle(e.target.value)}
                    placeholder="اسم المستند (مثلاً: تصريح نسك 1448)"
                    className="sm:col-span-5 bg-slate-50 dark:bg-[#10192D] border border-slate-300 dark:border-slate-700 rounded-xl px-3.5 py-2 text-xs text-slate-900 dark:text-white"
                  />
                  <input
                    type="url"
                    dir="ltr"
                    value={newDocUrl}
                    onChange={(e) => setNewDocUrl(e.target.value)}
                    placeholder="رابط المرفق (اختياري https://...)"
                    className="sm:col-span-4 bg-slate-50 dark:bg-[#10192D] border border-slate-300 dark:border-slate-700 rounded-xl px-3.5 py-2 text-xs text-slate-900 dark:text-white"
                  />
                  <label className="sm:col-span-1 flex items-center justify-center gap-1.5 text-xs text-slate-600 dark:text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={newDocMandatory}
                      onChange={(e) => setNewDocMandatory(e.target.checked)}
                      className="accent-amber-500"
                    />
                    <span>إلزامي</span>
                  </label>
                  <button
                    type="button"
                    disabled={busyAction || !newDocTitle.trim()}
                    onClick={() => {
                      const title = newDocTitle.trim();
                      setNewDocTitle('');
                      setNewDocUrl('');
                      void handleJourneyAction(
                        'upsert_document',
                        {
                          key: `custom_${Date.now().toString(36)}`,
                          title,
                          fileUrl: newDocUrl.trim() || undefined,
                          mandatory: newDocMandatory,
                          status: newDocUrl.trim() ? 'submitted' : 'pending',
                        },
                        `تمت إضافة مستند «${title}» لملف الحاج.`
                      );
                    }}
                    className="sm:col-span-2 px-3.5 py-2 rounded-xl bg-[#0C1220] dark:bg-[#F4C84A] text-[#F4C84A] dark:text-slate-950 text-xs font-black flex items-center justify-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>إضافة</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* TAB 5: TRANSPORT (LIVE TWO-WAY SYNC) */}
        {activeTab === 'transport' && policy.sections.transport.view && (
          <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-200 dark:border-slate-800">
              <div>
                <h3 className="text-base font-bold text-slate-900 dark:text-white flex items-center gap-2">
                  {isAir ? <Plane className="w-4 h-4 text-sky-500" /> : <Bus className="w-4 h-4 text-emerald-500" />}
                  <span>بيانات النقل والرحلات</span>
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  أي تعديل من قسم الحافلات أو الطيران ينعكس هنا لحظياً، وأي حفظ هنا يُحدّث قسم النقل مباشرة
                </p>
              </div>
              {policy.sections.transport.edit && (
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={() =>
                    void handleSaveCoreSection(
                      transportForm,
                      'تم حفظ بيانات النقل ومزامنتها تلقائياً مع قسم الحافلات والطيران.'
                    )
                  }
                  className="px-4 py-2 rounded-xl bg-[#D97706] hover:bg-[#B45309] dark:bg-[#F4C84A] dark:hover:bg-amber-400 text-white dark:text-slate-950 text-xs font-black flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>حفظ بيانات النقل</span>
                </button>
              )}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div className="space-y-1">
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400">
                  وسيلة النقل
                </label>
                <select
                  disabled={!policy.sections.transport.edit}
                  value={transportForm.transport || 'باص'}
                  onChange={(e) =>
                    setTransportForm((prev) => ({ ...prev, transport: e.target.value }))
                  }
                  className="w-full bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2 text-sm text-slate-900 dark:text-white disabled:opacity-75"
                >
                  <option value="باص">باص (نقل بري)</option>
                  <option value="طائرة">طائرة (نقل جوي)</option>
                </select>
              </div>
              <div className="space-y-1">
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400">
                  رقم الحافلة (الباص)
                </label>
                <input
                  type="text"
                  disabled={!policy.sections.transport.edit}
                  value={transportForm.busNumber || ''}
                  onChange={(e) =>
                    setTransportForm((prev) => ({ ...prev, busNumber: e.target.value }))
                  }
                  placeholder="مثلاً: باص 1"
                  list="journey-bus-options"
                  className="w-full bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2 text-sm text-slate-900 dark:text-white disabled:opacity-75"
                />
                <datalist id="journey-bus-options">
                  {(campaignSettings.busList || []).map((b) => (
                    <option key={b} value={b} />
                  ))}
                </datalist>
              </div>
              <div className="space-y-1">
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400">
                  رقم المقعد في الحافلة (1-49)
                </label>
                <input
                  type="text"
                  dir="ltr"
                  disabled={!policy.sections.transport.edit}
                  value={transportForm.busSeat || ''}
                  onChange={(e) =>
                    setTransportForm((prev) => ({ ...prev, busSeat: e.target.value }))
                  }
                  className="w-full bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2 text-sm font-mono tabular-nums text-slate-900 dark:text-white disabled:opacity-75"
                />
              </div>
              <div className="space-y-1">
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400">
                  رحلة الطيران (الذهاب)
                </label>
                <input
                  type="text"
                  disabled={!policy.sections.transport.edit}
                  value={transportForm.flightNumberOutbound || ''}
                  onChange={(e) =>
                    setTransportForm((prev) => ({ ...prev, flightNumberOutbound: e.target.value }))
                  }
                  placeholder="SV 1120 — الدمام ← جدة"
                  className="w-full bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2 text-sm text-slate-900 dark:text-white disabled:opacity-75"
                />
              </div>
              <div className="space-y-1">
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400">
                  رحلة الطيران (العودة)
                </label>
                <input
                  type="text"
                  disabled={!policy.sections.transport.edit}
                  value={transportForm.flightNumberReturn || ''}
                  onChange={(e) =>
                    setTransportForm((prev) => ({ ...prev, flightNumberReturn: e.target.value }))
                  }
                  placeholder="SV 1125 — جدة ← الدمام"
                  className="w-full bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2 text-sm text-slate-900 dark:text-white disabled:opacity-75"
                />
              </div>
              <div className="space-y-1">
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400">
                  رقم التذكرة / مرجع الحجز (PNR)
                </label>
                <input
                  type="text"
                  dir="ltr"
                  disabled={!policy.sections.transport.edit}
                  value={transportForm.flightTicketNumber || ''}
                  onChange={(e) =>
                    setTransportForm((prev) => ({ ...prev, flightTicketNumber: e.target.value }))
                  }
                  className="w-full bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2 text-sm font-mono text-slate-900 dark:text-white disabled:opacity-75"
                />
              </div>
            </div>
          </div>
        )}

        {/* TAB 6: HOUSING (LIVE TWO-WAY SYNC) */}
        {activeTab === 'housing' && policy.sections.housing.view && (
          <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-200 dark:border-slate-800">
              <div>
                <h3 className="text-base font-bold text-slate-900 dark:text-white flex items-center gap-2">
                  <Building2 className="w-4 h-4 text-amber-500" />
                  <span>بيانات السكن والتسكين</span>
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  مرتبطة تلقائياً بقسم السكن والتسكين؛ جميع التحديثات تنعكس في الاتجاهين دون إعادة إدخال
                </p>
              </div>
              {policy.sections.housing.edit && (
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={() =>
                    void handleSaveCoreSection(
                      {
                        ...housingForm,
                        roomNumber: housingForm.roomNumberMakkah,
                      },
                      'تم حفظ بيانات السكن ومزامنتها تلقائياً مع قسم التسكين.'
                    )
                  }
                  className="px-4 py-2 rounded-xl bg-[#D97706] hover:bg-[#B45309] dark:bg-[#F4C84A] dark:hover:bg-amber-400 text-white dark:text-slate-950 text-xs font-black flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>حفظ بيانات السكن</span>
                </button>
              )}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div className="space-y-1">
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400">
                  غرفة سكن مكة المكرمة
                </label>
                <input
                  type="text"
                  disabled={!policy.sections.housing.edit}
                  value={housingForm.roomNumberMakkah || ''}
                  onChange={(e) =>
                    setHousingForm((prev) => ({ ...prev, roomNumberMakkah: e.target.value }))
                  }
                  placeholder="مثلاً: برج 2 — غرفة 405"
                  className="w-full bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2 text-sm text-slate-900 dark:text-white disabled:opacity-75"
                />
              </div>
              <div className="space-y-1">
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400">
                  غرفة سكن المدينة المنورة
                </label>
                <input
                  type="text"
                  disabled={!policy.sections.housing.edit}
                  value={housingForm.roomNumberMadinah || ''}
                  onChange={(e) =>
                    setHousingForm((prev) => ({ ...prev, roomNumberMadinah: e.target.value }))
                  }
                  placeholder="مثلاً: الدور 5 — غرفة 512"
                  className="w-full bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2 text-sm text-slate-900 dark:text-white disabled:opacity-75"
                />
              </div>
              <div className="space-y-1">
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400">
                  تسكين مخيم منى
                </label>
                <input
                  type="text"
                  disabled={!policy.sections.housing.edit}
                  value={housingForm.roomNumberMina || ''}
                  onChange={(e) =>
                    setHousingForm((prev) => ({ ...prev, roomNumberMina: e.target.value }))
                  }
                  placeholder="مثلاً: خيمة B-14 — سرير 8"
                  className="w-full bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2 text-sm text-slate-900 dark:text-white disabled:opacity-75"
                />
              </div>
            </div>

            <div className="p-4 rounded-xl bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <label className="flex items-center gap-2 text-xs font-bold text-slate-800 dark:text-slate-200 cursor-pointer">
                <input
                  type="checkbox"
                  disabled={!policy.sections.housing.edit}
                  checked={Boolean(housingForm.madinahPrivateRoomRequested)}
                  onChange={(e) =>
                    setHousingForm((prev) => ({
                      ...prev,
                      madinahPrivateRoomRequested: e.target.checked,
                    }))
                  }
                  className="w-4 h-4 accent-amber-500"
                />
                <span>طلب غرفة خاصة في المدينة المنورة</span>
              </label>
              <input
                type="text"
                disabled={!policy.sections.housing.edit}
                value={housingForm.madinahPrivateRoomNote || ''}
                onChange={(e) =>
                  setHousingForm((prev) => ({ ...prev, madinahPrivateRoomNote: e.target.value }))
                }
                placeholder="ملاحظات التسكين أو الغرفة الخاصة..."
                className="flex-1 sm:max-w-md bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2 text-xs text-slate-900 dark:text-white disabled:opacity-75"
              />
            </div>
          </div>
        )}

        {/* TAB 7: GROUP & SUPERVISOR */}
        {activeTab === 'group_supervisor' && (
          <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-200 dark:border-slate-800">
              <div>
                <h3 className="text-base font-bold text-slate-900 dark:text-white">
                  بيانات المجموعة والمشرف المسؤول
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  تخصيص الفوج والمشرف الإداري والربط التلقائي مع المرشد الديني والمطوّف
                </p>
              </div>
              {(policy.sections.group.edit || policy.sections.supervisor.edit) && (
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={() => {
                    const patch: Record<string, any> = {};
                    if (policy.sections.group.edit) {
                      patch.groupNumber = groupForm.groupNumber;
                      patch.groupName = groupForm.groupName;
                    }
                    if (policy.sections.supervisor.edit) {
                      patch.assignedSupervisorId = groupForm.assignedSupervisorId;
                      patch.assignedSupervisorName = groupForm.assignedSupervisorName;
                    }
                    void handleSaveCoreSection(patch, 'تم تحديث بيانات المجموعة والمشرف المسؤول بنجاح.');
                  }}
                  className="px-4 py-2 rounded-xl bg-[#D97706] hover:bg-[#B45309] dark:bg-[#F4C84A] dark:hover:bg-amber-400 text-white dark:text-slate-950 text-xs font-black flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>حفظ المجموعة والمشرف</span>
                </button>
              )}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="space-y-1">
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400">
                  رقم المجموعة / الفوج
                </label>
                <input
                  type="text"
                  disabled={!policy.sections.group.edit}
                  value={groupForm.groupNumber || ''}
                  onChange={(e) =>
                    setGroupForm((prev) => ({ ...prev, groupNumber: e.target.value }))
                  }
                  placeholder="مثلاً: G-01"
                  className="w-full bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2 text-sm text-slate-900 dark:text-white disabled:opacity-75"
                />
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400">
                  اسم المجموعة / الفوج
                </label>
                <input
                  type="text"
                  disabled={!policy.sections.group.edit}
                  value={groupForm.groupName || ''}
                  onChange={(e) =>
                    setGroupForm((prev) => ({ ...prev, groupName: e.target.value }))
                  }
                  placeholder="مثلاً: فوج القائم الأول — الدمام"
                  className="w-full bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2 text-sm text-slate-900 dark:text-white disabled:opacity-75"
                />
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400">
                  المشرف الإداري المسؤول
                </label>
                <select
                  disabled={!policy.sections.supervisor.edit}
                  value={groupForm.assignedSupervisorId || ''}
                  onChange={(e) => {
                    const chosenId = e.target.value;
                    const sup = fileData.availableSupervisors.find((s) => s.id === chosenId);
                    setGroupForm((prev) => ({
                      ...prev,
                      assignedSupervisorId: chosenId,
                      assignedSupervisorName: sup ? sup.fullName : prev.assignedSupervisorName,
                    }));
                  }}
                  className="w-full bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2 text-sm text-slate-900 dark:text-white disabled:opacity-75"
                >
                  <option value="">— اختر المشرف المسؤول —</option>
                  {fileData.availableSupervisors.map((sup) => (
                    <option key={sup.id} value={sup.id}>
                      {sup.fullName} ({sup.role})
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-semibold text-slate-600 dark:text-slate-400">
                  اسم المشرف (مخصص أو تلقائي)
                </label>
                <input
                  type="text"
                  disabled={!policy.sections.supervisor.edit}
                  value={groupForm.assignedSupervisorName || ''}
                  onChange={(e) =>
                    setGroupForm((prev) => ({ ...prev, assignedSupervisorName: e.target.value }))
                  }
                  placeholder="اسم المشرف المسؤول"
                  className="w-full bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-700 rounded-xl px-3.5 py-2 text-sm text-slate-900 dark:text-white disabled:opacity-75"
                />
              </div>
            </div>

            {/* Linked Religious Guide */}
            <div className="p-4 rounded-xl bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <UserCheck className="w-5 h-5 text-amber-500 shrink-0" />
                <div>
                  <div className="text-xs font-bold text-slate-900 dark:text-white">
                    المرشد الديني / المطوّف المرتبط
                  </div>
                  <div className="text-xs text-slate-500 dark:text-slate-400">
                    {fileData.religiousGuide
                      ? `${fileData.religiousGuide.fullName}${fileData.religiousGuide.specialization ? ` · ${fileData.religiousGuide.specialization}` : ''}`
                      : 'لم يتم ربط مرشد ديني محدد لهذا الحاج أو مجموعته بعد (يُدار من قسم الإرشاد الديني).'}
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* TAB 8: ADMINISTRATIVE REQUIREMENTS */}
        {activeTab === 'admin_requirements' && policy.sections.adminRequirements.view && (
          <div className="space-y-5">
            <div className="pb-3 border-b border-slate-200 dark:border-slate-800">
              <h3 className="text-base font-bold text-slate-900 dark:text-white">
                المتطلبات الإدارية والتشغيلية
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                كل متطلب إلزامي مُنجز يرفع نسبة اكتمال ملف الحاج تلقائياً ويُسجَّل في السجل الزمني
              </p>
            </div>

            <div className="space-y-2.5">
              {fileData.record.adminRequirements.map((reqItem) => (
                <label
                  key={reqItem.id}
                  className="p-3.5 rounded-xl bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3 cursor-pointer hover:border-amber-500/40 transition"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <input
                      type="checkbox"
                      disabled={!policy.sections.adminRequirements.edit || busyAction}
                      checked={reqItem.completed}
                      onChange={(e) =>
                        void handleJourneyAction(
                          'toggle_admin_requirement',
                          {
                            key: reqItem.key,
                            title: reqItem.title,
                            completed: e.target.checked,
                            mandatory: reqItem.mandatory,
                          },
                          e.target.checked
                            ? `تم إنجاز المتطلب «${reqItem.title}».`
                            : `تم إلغاء إنجاز المتطلب «${reqItem.title}».`
                        )
                      }
                      className="w-4 h-4 accent-emerald-500 shrink-0"
                    />
                    <div className="min-w-0">
                      <div
                        className={`text-sm font-bold ${
                          reqItem.completed
                            ? 'line-through text-slate-400 dark:text-slate-500'
                            : 'text-slate-900 dark:text-white'
                        }`}
                      >
                        {reqItem.title}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">
                        {reqItem.mandatory ? 'متطلب إلزامي' : 'متطلب إضافي'}
                        {reqItem.completedBy ? ` · أنجزه: ${reqItem.completedBy}` : ''}
                      </div>
                    </div>
                  </div>
                  <span
                    className={`text-xs font-bold shrink-0 ${
                      reqItem.completed
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : 'text-amber-600 dark:text-[#F4C84A]'
                    }`}
                  >
                    {reqItem.completed ? 'مكتمل ✓' : 'قيد الانتظار'}
                  </span>
                </label>
              ))}
            </div>

            {policy.sections.adminRequirements.edit && (
              <div className="flex flex-col sm:flex-row gap-2 pt-3 border-t border-slate-200 dark:border-slate-800">
                <input
                  type="text"
                  value={newReqTitle}
                  onChange={(e) => setNewReqTitle(e.target.value)}
                  placeholder="أضف متطلباً إدارياً خاصاً بهذا الحاج..."
                  className="flex-1 bg-slate-50 dark:bg-[#10192D] border border-slate-300 dark:border-slate-700 rounded-xl px-3.5 py-2 text-xs text-slate-900 dark:text-white"
                />
                <label className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300 px-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={newReqMandatory}
                    onChange={(e) => setNewReqMandatory(e.target.checked)}
                    className="accent-amber-500"
                  />
                  <span>إلزامي</span>
                </label>
                <button
                  type="button"
                  disabled={busyAction || !newReqTitle.trim()}
                  onClick={() => {
                    const title = newReqTitle.trim();
                    setNewReqTitle('');
                    void handleJourneyAction(
                      'add_admin_requirement',
                      {
                        key: `req_${Date.now().toString(36)}`,
                        title,
                        mandatory: newReqMandatory,
                        completed: false,
                      },
                      `تمت إضافة المتطلب «${title}».`
                    );
                  }}
                  className="px-4 py-2 rounded-xl bg-[#0C1220] dark:bg-[#F4C84A] text-[#F4C84A] dark:text-slate-950 text-xs font-black flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>إضافة متطلب</span>
                </button>
              </div>
            )}
          </div>
        )}

        {/* TAB 9: TASKS */}
        {activeTab === 'tasks' && policy.sections.tasks.view && (
          <div className="space-y-5">
            <div className="pb-3 border-b border-slate-200 dark:border-slate-800">
              <h3 className="text-base font-bold text-slate-900 dark:text-white">المهام المرتبطة بالحاج</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                متابعة المهام التشغيلية الموكلة للمشرفين والأقسام وتواريخ استحقاقها
              </p>
            </div>

            {policy.sections.tasks.edit && (
              <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 p-4 rounded-xl bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-800">
                <input
                  type="text"
                  value={newTaskTitle}
                  onChange={(e) => setNewTaskTitle(e.target.value)}
                  placeholder="عنوان المهمة (مثلاً: التأكد من إصدار تصريح نسك للحاج)..."
                  className="sm:col-span-5 bg-white dark:bg-[#0B1221] border border-slate-300 dark:border-slate-700 rounded-xl px-3.5 py-2 text-xs text-slate-900 dark:text-white"
                />
                <select
                  value={newTaskAssignee}
                  onChange={(e) => setNewTaskAssignee(e.target.value)}
                  className="sm:col-span-2 bg-white dark:bg-[#0B1221] border border-slate-300 dark:border-slate-700 rounded-xl px-2.5 py-2 text-xs text-slate-900 dark:text-white"
                >
                  <option value="">المسؤول</option>
                  {fileData.availableSupervisors.map((s) => (
                    <option key={s.id} value={s.fullName}>
                      {s.fullName}
                    </option>
                  ))}
                </select>
                <select
                  value={newTaskPriority}
                  onChange={(e) => setNewTaskPriority(e.target.value as any)}
                  className="sm:col-span-2 bg-white dark:bg-[#0B1221] border border-slate-300 dark:border-slate-700 rounded-xl px-2.5 py-2 text-xs text-slate-900 dark:text-white"
                >
                  <option value="low">أولوية عادية</option>
                  <option value="medium">متوسطة</option>
                  <option value="high">عالية</option>
                  <option value="urgent">عاجلة</option>
                </select>
                <input
                  type="date"
                  value={newTaskDueDate}
                  onChange={(e) => setNewTaskDueDate(e.target.value)}
                  className="sm:col-span-2 bg-white dark:bg-[#0B1221] border border-slate-300 dark:border-slate-700 rounded-xl px-2.5 py-2 text-xs font-mono text-slate-900 dark:text-white"
                />
                <button
                  type="button"
                  disabled={busyAction || !newTaskTitle.trim()}
                  onClick={() => {
                    const title = newTaskTitle.trim();
                    setNewTaskTitle('');
                    void handleJourneyAction(
                      'upsert_task',
                      {
                        title,
                        assigneeName: newTaskAssignee || undefined,
                        priority: newTaskPriority,
                        dueDate: newTaskDueDate || undefined,
                        status: 'open',
                      },
                      `تمت إضافة المهمة «${title}».`
                    );
                  }}
                  className="sm:col-span-1 px-3 py-2 rounded-xl bg-[#D97706] dark:bg-[#F4C84A] text-white dark:text-slate-950 text-xs font-black flex items-center justify-center cursor-pointer disabled:opacity-50"
                  title="إضافة مهمة"
                >
                  <Plus className="w-4 h-4" />
                </button>
              </div>
            )}

            {fileData.record.tasks.length === 0 ? (
              <p className="text-xs text-slate-500 text-center py-6">
                لا توجد مهام مسجلة حالياً لهذا الحاج.
              </p>
            ) : (
              <div className="space-y-2.5">
                {fileData.record.tasks.map((task) => (
                  <div
                    key={task.id}
                    className="p-3.5 rounded-xl bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="space-y-1 min-w-0">
                      <div
                        className={`text-sm font-bold ${
                          task.status === 'done'
                            ? 'line-through text-slate-400'
                            : 'text-slate-900 dark:text-white'
                        }`}
                      >
                        {task.title}
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-500 dark:text-slate-400">
                        <span>القسم: {task.department}</span>
                        {task.assigneeName && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>المسؤول: {task.assigneeName}</span>
                          </>
                        )}
                        {task.dueDate && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono tabular-nums">الاستحقاق: {task.dueDate}</span>
                          </>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <select
                        disabled={!policy.sections.tasks.edit || busyAction}
                        value={task.status}
                        onChange={(e) =>
                          void handleJourneyAction(
                            'upsert_task',
                            { ...task, status: e.target.value },
                            'تم تحديث حالة المهمة.'
                          )
                        }
                        className="bg-white dark:bg-[#0B1221] border border-slate-300 dark:border-slate-700 rounded-lg px-2.5 py-1.5 text-xs font-bold text-slate-800 dark:text-slate-200"
                      >
                        <option value="open">مفتوحة</option>
                        <option value="in_progress">قيد التنفيذ</option>
                        <option value="done">مكتملة ✓</option>
                      </select>
                      {policy.sections.tasks.edit && (
                        <button
                          type="button"
                          onClick={() =>
                            void handleJourneyAction(
                              'delete_task',
                              { id: task.id },
                              'تم حذف المهمة من ملف الحاج.'
                            )
                          }
                          className="p-1.5 text-slate-400 hover:text-red-500 transition cursor-pointer"
                          title="حذف المهمة"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* TAB 10: CUSTOMER SERVICE REQUESTS */}
        {activeTab === 'service_requests' && policy.sections.serviceRequests.view && (
          <div className="space-y-5">
            <div className="pb-3 border-b border-slate-200 dark:border-slate-800">
              <h3 className="text-base font-bold text-slate-900 dark:text-white">
                طلبات خدمة العملاء والاستفسارات
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                توثيق ومعالجة طلبات الحاج (سكن، نقل، مالية، إرشاد) برقم تذكرة مرجعي وملاحظة الحل
              </p>
            </div>

            {policy.sections.serviceRequests.edit && (
              <div className="p-4 rounded-xl bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-800 space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <select
                    value={newSrCategory}
                    onChange={(e) => setNewSrCategory(e.target.value as any)}
                    className="bg-white dark:bg-[#0B1221] border border-slate-300 dark:border-slate-700 rounded-xl px-3 py-2 text-xs font-bold text-slate-900 dark:text-white"
                  >
                    {['استفسار عام', 'سكن', 'نقل', 'مالية', 'مستندات', 'إرشاد ديني', 'شكوى'].map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                  <input
                    type="text"
                    value={newSrSubject}
                    onChange={(e) => setNewSrSubject(e.target.value)}
                    placeholder="موضوع الطلب..."
                    className="bg-white dark:bg-[#0B1221] border border-slate-300 dark:border-slate-700 rounded-xl px-3.5 py-2 text-xs text-slate-900 dark:text-white"
                  />
                  <select
                    value={newSrPriority}
                    onChange={(e) => setNewSrPriority(e.target.value as any)}
                    className="bg-white dark:bg-[#0B1221] border border-slate-300 dark:border-slate-700 rounded-xl px-3 py-2 text-xs font-bold text-slate-900 dark:text-white"
                  >
                    <option value="low">أولوية عادية</option>
                    <option value="medium">متوسطة</option>
                    <option value="high">مرتفعة</option>
                    <option value="urgent">عاجلة</option>
                  </select>
                </div>
                <div className="flex flex-col sm:flex-row gap-2.5">
                  <input
                    type="text"
                    value={newSrDesc}
                    onChange={(e) => setNewSrDesc(e.target.value)}
                    placeholder="تفاصيل طلب الحاج..."
                    className="flex-1 bg-white dark:bg-[#0B1221] border border-slate-300 dark:border-slate-700 rounded-xl px-3.5 py-2 text-xs text-slate-900 dark:text-white"
                  />
                  <button
                    type="button"
                    disabled={busyAction || !newSrSubject.trim()}
                    onClick={() => {
                      const subject = newSrSubject.trim();
                      setNewSrSubject('');
                      setNewSrDesc('');
                      void handleJourneyAction(
                        'upsert_service_request',
                        {
                          category: newSrCategory,
                          subject,
                          description: newSrDesc.trim(),
                          priority: newSrPriority,
                          status: 'open',
                        },
                        `تم فتح طلب خدمة عملاء جديد: «${subject}».`
                      );
                    }}
                    className="px-4 py-2 rounded-xl bg-[#D97706] dark:bg-[#F4C84A] text-white dark:text-slate-950 text-xs font-black flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>فتح طلب جديد</span>
                  </button>
                </div>
              </div>
            )}

            {fileData.record.serviceRequests.length === 0 ? (
              <p className="text-xs text-slate-500 text-center py-6">
                لا توجد طلبات خدمة عملاء مسجلة لهذا الحاج حالياً.
              </p>
            ) : (
              <div className="space-y-3">
                {fileData.record.serviceRequests.map((sr) => (
                  <div
                    key={sr.id}
                    className="p-4 rounded-xl bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-800 space-y-2.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-xs">
                        <span className="font-mono tabular-nums font-bold text-amber-700 dark:text-[#F4C84A]">
                          #{sr.ticketNumber}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="font-bold text-slate-900 dark:text-white">{sr.subject}</span>
                        <span aria-hidden="true">·</span>
                        <span className="text-slate-500">{sr.category}</span>
                      </div>
                      <select
                        disabled={!policy.sections.serviceRequests.edit || busyAction}
                        value={sr.status}
                        onChange={(e) => {
                          const nextStatus = e.target.value;
                          if (nextStatus === 'resolved' || nextStatus === 'closed') {
                            setResolvingSrId(sr.id);
                            setSrResolutionText(sr.resolutionNote || '');
                          } else {
                            void handleJourneyAction(
                              'upsert_service_request',
                              { ...sr, status: nextStatus },
                              `تم تحديث حالة الطلب #${sr.ticketNumber}.`
                            );
                          }
                        }}
                        className="bg-white dark:bg-[#0B1221] border border-slate-300 dark:border-slate-700 rounded-lg px-2.5 py-1 text-xs font-bold text-slate-800 dark:text-slate-200"
                      >
                        <option value="open">مفتوح</option>
                        <option value="in_progress">قيد المعالجة</option>
                        <option value="resolved">تم الحل ✓</option>
                        <option value="closed">مغلق</option>
                      </select>
                    </div>
                    {sr.description && (
                      <p className="text-xs text-slate-600 dark:text-slate-300">{sr.description}</p>
                    )}
                    {sr.resolutionNote && (
                      <div className="text-xs text-emerald-700 dark:text-emerald-400">
                        ملاحظة الحل: {sr.resolutionNote}
                      </div>
                    )}
                    {resolvingSrId === sr.id && (
                      <div className="flex flex-col sm:flex-row gap-2 pt-2">
                        <input
                          type="text"
                          value={srResolutionText}
                          onChange={(e) => setSrResolutionText(e.target.value)}
                          placeholder="أدخل ملخص الإجراء المتخذ لحل الطلب..."
                          className="flex-1 bg-white dark:bg-[#0B1221] border border-emerald-500/40 rounded-xl px-3 py-1.5 text-xs text-slate-900 dark:text-white"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            setResolvingSrId(null);
                            void handleJourneyAction(
                              'upsert_service_request',
                              { ...sr, status: 'resolved', resolutionNote: srResolutionText.trim() },
                              `تم إغلاق وحل الطلب #${sr.ticketNumber}.`
                            );
                          }}
                          className="px-3.5 py-1.5 rounded-xl bg-emerald-600 text-white text-xs font-bold cursor-pointer"
                        >
                          تأكيد الحل
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* TAB 11: ADMIN NOTES */}
        {activeTab === 'admin_notes' && policy.sections.adminNotes.view && (
          <div className="space-y-5">
            <div className="pb-3 border-b border-slate-200 dark:border-slate-800">
              <h3 className="text-base font-bold text-slate-900 dark:text-white">الملاحظات الإدارية</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                ملاحظات موثّقة بالتاريخ والقسم ومستوى الخصوصية (محمية بالصلاحيات من الخادم)
              </p>
            </div>

            {policy.sections.adminNotes.edit && (
              <div className="space-y-2.5 p-4 rounded-xl bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-800">
                <textarea
                  rows={2}
                  value={newNoteContent}
                  onChange={(e) => setNewNoteContent(e.target.value)}
                  placeholder="اكتب ملاحظة إدارية حول الحاج..."
                  className="w-full bg-white dark:bg-[#0B1221] border border-slate-300 dark:border-slate-700 rounded-xl px-3.5 py-2.5 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-amber-500"
                />
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <select
                    value={newNoteVisibility}
                    onChange={(e) => setNewNoteVisibility(e.target.value as any)}
                    className="bg-white dark:bg-[#0B1221] border border-slate-300 dark:border-slate-700 rounded-xl px-3 py-1.5 text-xs font-semibold text-slate-800 dark:text-slate-200"
                  >
                    <option value="all_staff">مرئية لجميع المشرفين</option>
                    <option value="department_only">مرئية لقسمي فقط ({policy.role})</option>
                    {policy.isSuperAdmin && (
                      <option value="management_only">سرية للإدارة العامة فقط</option>
                    )}
                  </select>
                  <button
                    type="button"
                    disabled={busyAction || !newNoteContent.trim()}
                    onClick={() => {
                      const content = newNoteContent.trim();
                      setNewNoteContent('');
                      void handleJourneyAction(
                        'add_admin_note',
                        { content, visibility: newNoteVisibility },
                        'تمت إضافة الملاحظة الإدارية وتوثيقها في السجل.'
                      );
                    }}
                    className="px-4 py-2 rounded-xl bg-[#D97706] dark:bg-[#F4C84A] text-white dark:text-slate-950 text-xs font-black flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    <MessageSquare className="w-3.5 h-3.5" />
                    <span>حفظ الملاحظة</span>
                  </button>
                </div>
              </div>
            )}

            {fileData.record.adminNotes.length === 0 ? (
              <p className="text-xs text-slate-500 text-center py-6">
                لا توجد ملاحظات إدارية مسجلة حالياً.
              </p>
            ) : (
              <div className="space-y-2.5">
                {fileData.record.adminNotes.map((note) => (
                  <div
                    key={note.id}
                    className="p-4 rounded-xl bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-800 space-y-1.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
                      <span className="font-bold text-slate-800 dark:text-slate-200">
                        {note.authorName} · {note.department}
                      </span>
                      <span className="font-mono tabular-nums">{formatTimestampAr(note.createdAt)}</span>
                    </div>
                    <p className="text-xs sm:text-sm text-slate-800 dark:text-slate-200 leading-relaxed whitespace-pre-wrap">
                      {note.content}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* TAB 12: CHRONOLOGICAL TIMELINE & AUDIT LOG */}
        {activeTab === 'audit_log' && policy.sections.auditLog.view && (
          <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-200 dark:border-slate-800">
              <div>
                <h3 className="text-base font-bold text-slate-900 dark:text-white">
                  السجل الزمني وسجل التعديلات
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  يوثّق التسجيل، اعتماد الحجز، تحديثات النقل والسكن والمالية، المستندات، وإنجاز المتطلبات
                </p>
              </div>
              <select
                value={timelineFilter}
                onChange={(e) => setTimelineFilter(e.target.value)}
                className="bg-slate-50 dark:bg-[#10192D] border border-slate-300 dark:border-slate-700 rounded-xl px-3 py-1.5 text-xs font-bold text-slate-800 dark:text-slate-200"
              >
                <option value="all">جميع الأحداث ({fileData.mergedTimeline.length})</option>
                {Object.entries(TIMELINE_CATEGORY_LABELS).map(([k, lbl]) => (
                  <option key={k} value={k}>
                    {lbl}
                  </option>
                ))}
              </select>
            </div>

            {fileData.mergedTimeline.filter((e) => timelineFilter === 'all' || e.category === timelineFilter)
              .length === 0 ? (
              <p className="text-xs text-slate-500 text-center py-6">لا توجد أحداث مسجلة ضمن هذا التصنيف.</p>
            ) : (
              <div className="space-y-3">
                {fileData.mergedTimeline
                  .filter((e) => timelineFilter === 'all' || e.category === timelineFilter)
                  .map((evt) => (
                    <div
                      key={evt.id}
                      className="p-3.5 rounded-xl bg-slate-50 dark:bg-[#10192D] border border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row sm:items-start justify-between gap-2"
                    >
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2 text-xs">
                          <span className="font-bold text-amber-700 dark:text-[#F4C84A]">
                            {TIMELINE_CATEGORY_LABELS[evt.category] || 'تحديث'}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className="font-bold text-slate-900 dark:text-white">{evt.title}</span>
                        </div>
                        {evt.details && (
                          <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                            {evt.details}
                          </p>
                        )}
                        <div className="text-[11px] text-slate-500 dark:text-slate-400">
                          بواسطة: {evt.actorName}
                          {evt.actorRole ? ` (${evt.actorRole})` : ''}
                        </div>
                      </div>
                      <div className="flex items-center gap-1 text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400 shrink-0">
                        <Clock className="w-3.5 h-3.5" />
                        <span>{formatTimestampAr(evt.timestamp)}</span>
                      </div>
                    </div>
                  ))}
              </div>
            )}
          </div>
        )}
      </div>

      {showReqModal && (
        <PackageRequirementsConfigModal
          config={reqConfig}
          packages={packages}
          initialProfileKey={fileData.requirementsProfile.profileKey}
          currentAdminUser={currentAdminUser}
          onClose={() => setShowReqModal(false)}
          onSaved={(nextCfg) => {
            setReqConfig(nextCfg);
            void loadJourneyFile(fileData.pilgrimId);
          }}
        />
      )}
    </div>
  );
};
