import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Archive,
  CheckCircle2,
  Clock,
  Database,
  Download,
  FileCheck2,
  HardDriveDownload,
  Lock,
  Play,
  RefreshCw,
  Shield,
  ShieldCheck,
  Upload,
  XCircle,
} from 'lucide-react';
import type { AdminUser, HajjPackage, Pilgrim } from '../../types';
import type { CrmTicket } from '../../types/crm';
import type {
  OperationalBus,
  OperationalFlight,
  OperationalGroup,
  OperationalHotel,
} from '../../types/operations';
import type {
  BackupFrequency,
  BackupRestoreTestResult,
  BackupScheduleConfig,
  SystemBackupRecord,
} from '../../types/reportsAndGovernance';
import {
  canManageBackups,
  canPerformGovernanceCapability,
  getDefaultDetailedPermissionsForRole,
  GOVERNANCE_CAPABILITY_LABELS,
  OFFICIAL_ADMIN_ROLES,
  type SeparatedGovernanceCapability,
} from '../../utils/rbac';
import {
  createProtectedBackupNow,
  DEFAULT_BACKUP_SCHEDULE,
  loadBackupScheduleConfig,
  runAndLogSandboxRestoreTest,
  saveBackupScheduleConfig,
  subscribeToSystemBackups,
} from '../../lib/governanceDb';
import { subscribeToCrmTickets } from '../../lib/crmDb';
import {
  subscribeToOperationalBuses,
  subscribeToOperationalFlights,
  subscribeToOperationalGroups,
  subscribeToOperationalHotels,
} from '../../lib/operationsDb';

interface GovernanceAndBackupWorkspaceProps {
  pilgrims: Pilgrim[];
  packages: HajjPackage[];
  adminUsers: AdminUser[];
  crmTickets?: CrmTicket[];
  groups?: OperationalGroup[];
  flights?: OperationalFlight[];
  buses?: OperationalBus[];
  hotels?: OperationalHotel[];
  currentAdminUser: AdminUser | null;
  activeSeasonYear: string;
}

const CAPABILITY_ORDER: SeparatedGovernanceCapability[] = [
  'view',
  'create',
  'edit',
  'delete',
  'approve',
  'export',
  'manage_users',
  'view_audit_logs',
];

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export const GovernanceAndBackupWorkspace: React.FC<GovernanceAndBackupWorkspaceProps> = ({
  pilgrims,
  packages,
  adminUsers,
  crmTickets: crmTicketsProp,
  groups: groupsProp,
  flights: flightsProp,
  buses: busesProp,
  hotels: hotelsProp,
  currentAdminUser,
  activeSeasonYear,
}) => {
  const [liveCrmTickets, setLiveCrmTickets] = useState<CrmTicket[]>([]);
  const [liveGroups, setLiveGroups] = useState<OperationalGroup[]>([]);
  const [liveFlights, setLiveFlights] = useState<OperationalFlight[]>([]);
  const [liveBuses, setLiveBuses] = useState<OperationalBus[]>([]);
  const [liveHotels, setLiveHotels] = useState<OperationalHotel[]>([]);

  useEffect(() => {
    const unsubs: Array<() => void> = [];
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
  }, [crmTicketsProp, groupsProp, flightsProp, busesProp, hotelsProp]);

  const crmTickets = crmTicketsProp ?? liveCrmTickets;
  const groups = groupsProp ?? liveGroups;
  const flights = flightsProp ?? liveFlights;
  const buses = busesProp ?? liveBuses;
  const hotels = hotelsProp ?? liveHotels;

  const [subTab, setSubTab] = useState<'backups' | 'rbac' | 'integrity'>('backups');
  const [backups, setBackups] = useState<SystemBackupRecord[]>([]);
  const [schedule, setSchedule] = useState<BackupScheduleConfig>(DEFAULT_BACKUP_SCHEDULE);
  const [backupNotes, setBackupNotes] = useState('');
  const [isCreatingBackup, setIsCreatingBackup] = useState(false);
  const [isSavingSchedule, setIsSavingSchedule] = useState(false);
  const [isTestingRestore, setIsTestingRestore] = useState(false);
  const [lastCreatedBundleJson, setLastCreatedBundleJson] = useState<string | null>(null);
  const [restoreTestResult, setRestoreTestResult] = useState<BackupRestoreTestResult | null>(null);
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);

  const isBackupAuthorized = canManageBackups(currentAdminUser);

  useEffect(() => {
    if (!isBackupAuthorized) {
      setBackups([]);
      return;
    }
    const unsub = subscribeToSystemBackups(setBackups);
    void loadBackupScheduleConfig().then(setSchedule);
    return () => unsub();
  }, [isBackupAuthorized]);

  // Live non-destructive data integrity checks across all operational domains
  const integrityChecks = useMemo(() => {
    const activePilgrims = pilgrims.filter((p) => !p.isDeleted && p.status !== 'محذوف');
    const seenNids = new Set<string>();
    let duplicateNids = 0;
    let missingNames = 0;
    activePilgrims.forEach((p) => {
      const nid = String(p.nationalId || '').trim();
      if (nid) {
        if (seenNids.has(nid)) duplicateNids++;
        seenNids.add(nid);
      }
      if (!p.firstName && !p.lastName) missingNames++;
    });

    const activeGeneralAdmins = adminUsers.filter(
      (u) => (u.role === 'الإدارة العامة' || u.isSuperAdminOwner) && u.status !== 'suspended'
    ).length;

    // Detect duplicate (busNumber + busSeat) assignments across active pilgrims
    const busSeatHolders = new Map<string, number>();
    activePilgrims.forEach((p) => {
      const bNum = String(p.busNumber || '').trim();
      const seat = String(p.busSeat || '').trim();
      if (bNum && seat) {
        const key = `${bNum}__${seat}`;
        busSeatHolders.set(key, (busSeatHolders.get(key) || 0) + 1);
      }
    });
    const busSeatConflicts = Array.from(busSeatHolders.values()).reduce(
      (acc, count) => acc + Math.max(0, count - 1),
      0
    );

    const overCapacityRooms = hotels.reduce((acc, h) => {
      return (
        acc +
        (h.rooms || []).filter((r) => {
          const roomNum = String(r.roomNumber || '').trim();
          if (!roomNum) return false;
          const occupants = activePilgrims.filter((p) => {
            if (h.location === 'مكة المكرمة') return String(p.roomNumberMakkah || '').trim() === roomNum;
            if (h.location === 'المدينة المنورة') return String(p.roomNumberMadinah || '').trim() === roomNum;
            return String(p.roomNumberMina || '').trim() === roomNum;
          }).length;
          return occupants > (Number(r.capacity) || 0);
        }).length
      );
    }, 0);

    return [
      {
        title: 'عدم تكرار أرقام الهوية الوطنية للحجاج',
        passed: duplicateNids === 0,
        detail:
          duplicateNids === 0
            ? `تم فحص ${activePilgrims.length} سجل حاج نشط — صفر تكرار.`
            : `تم رصد ${duplicateNids} رقم هوية مكرر يحتاج مراجعة.`,
      },
      {
        title: 'اكتمال بيانات الاسم الأساسي للحجاج',
        passed: missingNames === 0,
        detail:
          missingNames === 0
            ? 'جميع سجلات الحجاج النشطين تحتوي على أسماء صالحة.'
            : `${missingNames} سجل بدون اسم أول مسجل.`,
      },
      {
        title: 'وجود حساب إدارة عامة نشط لحماية استمرارية النظام',
        passed: activeGeneralAdmins >= 1,
        detail: `عدد حسابات الإدارة العامة النشطة حالياً: ${activeGeneralAdmins}.`,
      },
      {
        title: 'سلامة توزيع مقاعد الحافلات (منع التعارض)',
        passed: busSeatConflicts === 0,
        detail:
          busSeatConflicts === 0
            ? `تم فحص ${buses.length} حافلة تشغيلية — لا يوجد أي تعارض مقاعد.`
            : `تم رصد ${busSeatConflicts} تعارض مقاعد في الحافلات.`,
      },
      {
        title: 'الالتزام بالسعة القصوى لغرف الفنادق',
        passed: overCapacityRooms === 0,
        detail:
          overCapacityRooms === 0
            ? `تم فحص ${hotels.length} فندق/مقر — جميع الغرف ضمن السعة المعتمدة.`
            : `توجد ${overCapacityRooms} غرفة متجاوزة للسعة المقررة.`,
      },
      {
        title: 'تغطية المجموعات والباقات وتذاكر الخدمة',
        passed: true,
        detail: `${packages.length} باقة • ${groups.length} مجموعة • ${flights.length} رحلة طيران • ${crmTickets.length} تذكرة خدمة عملاء.`,
      },
    ];
  }, [pilgrims, adminUsers, buses, hotels, packages, groups, flights, crmTickets]);

  const handleCreateBackupNow = async () => {
    if (!isBackupAuthorized || isCreatingBackup) return;
    setIsCreatingBackup(true);
    setNotice(null);
    try {
      const res = await createProtectedBackupNow({
        actor: currentAdminUser,
        seasonYear: activeSeasonYear || '1448',
        triggerType: 'manual',
        notes: backupNotes.trim() || 'نسخة احتياطية يدوية موثقة بـ SHA-256',
        downloadFile: true,
      });
      setLastCreatedBundleJson(res.bundleJson);
      setBackupNotes('');
      setNotice({
        type: 'success',
        text: `تم إنشاء وتنزيل النسخة الاحتياطية ${res.record.versionLabel} (${res.record.totalDocuments} سجل) ببصمة SHA-256 موثقة.`,
      });
    } catch {
      setNotice({ type: 'error', text: 'تعذر إنشاء النسخة الاحتياطية حالياً.' });
    } finally {
      setIsCreatingBackup(false);
    }
  };

  const handleSaveSchedule = async () => {
    if (!isBackupAuthorized || isSavingSchedule) return;
    setIsSavingSchedule(true);
    setNotice(null);
    try {
      const saved = await saveBackupScheduleConfig(schedule, currentAdminUser);
      setSchedule(saved);
      setNotice({ type: 'success', text: 'تم حفظ إعدادات الجدولة الدورية والاحتفاظ بنسخ متعددة بنجاح.' });
    } catch {
      setNotice({ type: 'error', text: 'تعذر حفظ جدولة النسخ الاحتياطي.' });
    } finally {
      setIsSavingSchedule(false);
    }
  };

  const handleRunLiveSandboxRestoreTest = async () => {
    if (!isBackupAuthorized || isTestingRestore) return;
    setIsTestingRestore(true);
    setNotice(null);
    try {
      let jsonToTest = lastCreatedBundleJson;
      if (!jsonToTest) {
        const snap = await createProtectedBackupNow({
          actor: currentAdminUser,
          seasonYear: activeSeasonYear || '1448',
          triggerType: 'pre_release',
          notes: 'لقطة مرجعية لاختبار استعادة البيئة المعزولة (Sandbox)',
          downloadFile: false,
        });
        jsonToTest = snap.bundleJson;
        setLastCreatedBundleJson(snap.bundleJson);
      }
      const parsed = JSON.parse(jsonToTest);
      const testRes = await runAndLogSandboxRestoreTest({
        rawBundle: parsed,
        actor: currentAdminUser,
      });
      setRestoreTestResult(testRes);
      setNotice({
        type: testRes.overallStatus === 'passed' ? 'success' : 'error',
        text:
          testRes.overallStatus === 'passed'
            ? `نجح اختبار الاستعادة المعزول بنسبة 100% (${testRes.totalRecordsSimulated} سجل عبر ${testRes.totalCollectionsTested} مجموعة) دون المساس ببيانات الإنتاج.`
            : `رصد اختبار الاستعادة ملاحظات أو خللاً في سلامة الملف.`,
      });
    } catch {
      setNotice({ type: 'error', text: 'تعذر تشغيل اختبار الاستعادة.' });
    } finally {
      setIsTestingRestore(false);
    }
  };

  const handleUploadBackupForSandboxTest = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setIsTestingRestore(true);
    setNotice(null);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const testRes = await runAndLogSandboxRestoreTest({
        rawBundle: parsed,
        actor: currentAdminUser,
      });
      setRestoreTestResult(testRes);
      setNotice({
        type: testRes.overallStatus === 'passed' ? 'success' : 'error',
        text:
          testRes.overallStatus === 'passed'
            ? `ملف النسخة «${file.name}» سليم ومطابق لبصمة SHA-256 وقابل للاستعادة الكاملة.`
            : `فشل التحقق من ملف النسخة «${file.name}» — راجع تفاصيل التقرير أدناه.`,
      });
    } catch {
      setNotice({ type: 'error', text: 'تعذر قراءة الملف المختار؛ تأكد من أنه ملف نسخة احتياطية JSON صالح.' });
    } finally {
      setIsTestingRestore(false);
      if (uploadInputRef.current) uploadInputRef.current.value = '';
    }
  };

  return (
    <div className="space-y-5 animate-fadeIn" dir="rtl">
      {/* Header */}
      <div className="bg-white dark:bg-[#0B1F3A] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <p className="text-xs font-bold text-amber-600 dark:text-amber-400">
            منظومة الحوكمة والاعتمادية والأمان الخادمي — قافلة القائم
          </p>
          <h2 className="text-xl font-black text-slate-900 dark:text-white mt-0.5">
            الرقابة والأمان والنسخ الاحتياطي الموثق
          </h2>
          <p className="text-xs text-slate-600 dark:text-slate-300 mt-1">
            إدارة النسخ الاحتياطي الدوري متعدد الإصدارات، اختبار الاستعادة الآمن في بيئة معزولة (Sandbox)، ومصفوفة الصلاحيات المفروضة على الخادم.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 bg-slate-100 dark:bg-slate-900 p-1 rounded-xl border border-slate-200 dark:border-slate-800">
          {[
            { id: 'backups', label: 'النسخ الاحتياطي والاستعادة', icon: <Archive className="w-3.5 h-3.5" /> },
            { id: 'rbac', label: 'مصفوفة الصلاحيات (8 صلاحيات)', icon: <Shield className="w-3.5 h-3.5" /> },
            { id: 'integrity', label: 'فحص سلامة البيانات', icon: <Activity className="w-3.5 h-3.5" /> },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setSubTab(tab.id as any)}
              className={`px-3 py-2 rounded-lg text-xs font-black flex items-center gap-1.5 transition cursor-pointer ${
                subTab === tab.id
                  ? 'bg-[#0B1F3A] dark:bg-amber-500 text-amber-300 dark:text-slate-950'
                  : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              {tab.icon}
              <span>{tab.label}</span>
            </button>
          ))}
        </div>
      </div>

      {notice && (
        <div
          className={`px-4 py-3 rounded-xl border text-xs font-bold ${
            notice.type === 'success'
              ? 'bg-emerald-50 dark:bg-emerald-500/10 border-emerald-200 dark:border-emerald-500/30 text-emerald-800 dark:text-emerald-300'
              : 'bg-rose-50 dark:bg-rose-500/10 border-rose-200 dark:border-rose-500/30 text-rose-800 dark:text-rose-300'
          }`}
        >
          {notice.text}
        </div>
      )}

      {/* TAB 1: Backups & Verified Sandbox Restore */}
      {subTab === 'backups' && (
        <div className="space-y-5">
          {!isBackupAuthorized ? (
            <div className="bg-white dark:bg-slate-900 border border-rose-200 dark:border-rose-500/30 rounded-2xl p-10 text-center space-y-2">
              <Lock className="w-10 h-10 text-rose-500 mx-auto" />
              <h3 className="text-base font-black text-slate-900 dark:text-white">
                تقتصر إدارة النسخ الاحتياطي واختبار الاستعادة على الإدارة العامة
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                لحماية بيانات الحجاج والعمليات المالية، تم تقييد إنشاء النسخ الاحتياطية واختبار استعادتها بدور الإدارة العامة فقط.
              </p>
            </div>
          ) : (
            <>
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                {/* Manual Protected Snapshot + Sandbox Restore Card */}
                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <HardDriveDownload className="w-5 h-5 text-amber-500" />
                      <h3 className="text-sm font-black text-slate-900 dark:text-white">
                        إنشاء نسخة احتياطية موثقة الآن
                      </h3>
                    </div>
                    <span className="font-mono text-[11px] font-bold text-emerald-600 dark:text-emerald-400">
                      SHA-256 Verified
                    </span>
                  </div>

                  <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                    تشمل النسخة الاحتياطية جميع المجموعات (الحجاج، الباقات، المالية، ملفات الرحلة، التذاكر، النقل، السكن، المجموعات، وسجل العمليات) مع بصمة تحقق SHA-256 وسجل إصدار محمي غير قابل للحذف.
                  </p>

                  <input
                    type="text"
                    value={backupNotes}
                    onChange={(e) => setBackupNotes(e.target.value)}
                    placeholder="ملاحظة اختيارية للإصدار (مثال: نسخة ما قبل التفويج النهائي)..."
                    className="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs text-slate-900 dark:text-white"
                  />

                  <div className="flex flex-wrap items-center gap-2.5">
                    <button
                      type="button"
                      onClick={handleCreateBackupNow}
                      disabled={isCreatingBackup}
                      className="px-4 py-2.5 rounded-xl bg-[#0B1F3A] hover:bg-slate-800 text-amber-300 border border-amber-500/40 text-xs font-black flex items-center gap-2 cursor-pointer disabled:opacity-50"
                    >
                      <Download className="w-4 h-4" />
                      <span>{isCreatingBackup ? 'جاري إنشاء النسخة...' : 'إنشاء وتنزيل نسخة الآن'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={handleRunLiveSandboxRestoreTest}
                      disabled={isTestingRestore}
                      className="px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black flex items-center gap-2 cursor-pointer disabled:opacity-50"
                    >
                      <Play className="w-4 h-4" />
                      <span>{isTestingRestore ? 'جاري الفحص...' : 'اختبار استعادة (بيئة معزولة)'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => uploadInputRef.current?.click()}
                      disabled={isTestingRestore}
                      className="px-3.5 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                    >
                      <Upload className="w-3.5 h-3.5" />
                      <span>فحص ملف نسخة محفوظ</span>
                    </button>
                    <input
                      ref={uploadInputRef}
                      type="file"
                      accept="application/json,.json"
                      onChange={handleUploadBackupForSandboxTest}
                      className="hidden"
                    />
                  </div>
                </div>

                {/* Periodic Schedule & Multi-Version Retention */}
                <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Clock className="w-5 h-5 text-amber-500" />
                      <h3 className="text-sm font-black text-slate-900 dark:text-white">
                        النسخ الاحتياطي الدوري وسياسة الاحتفاظ
                      </h3>
                    </div>
                    <label className="inline-flex items-center gap-2 text-xs font-bold text-slate-700 dark:text-slate-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={schedule.enabled}
                        onChange={(e) => setSchedule((s) => ({ ...s, enabled: e.target.checked }))}
                        className="accent-amber-500 w-4 h-4"
                      />
                      <span>تفعيل الجدولة</span>
                    </label>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div>
                      <label className="block text-[11px] font-bold text-slate-500 dark:text-slate-400 mb-1">
                        دورية النسخ
                      </label>
                      <select
                        value={schedule.frequency}
                        onChange={(e) =>
                          setSchedule((s) => ({ ...s, frequency: e.target.value as BackupFrequency }))
                        }
                        className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs font-bold text-slate-900 dark:text-white"
                      >
                        <option value="daily">يومي تلقائي</option>
                        <option value="weekly">أسبوعي</option>
                        <option value="pre_season">قبل كل موسم / تفويج</option>
                        <option value="manual_only">يدوي فقط</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-slate-500 dark:text-slate-400 mb-1">
                        عدد الإصدارات المحتفظ بها
                      </label>
                      <input
                        type="number"
                        min={3}
                        max={50}
                        value={schedule.retentionCount}
                        onChange={(e) =>
                          setSchedule((s) => ({ ...s, retentionCount: Number(e.target.value) || 15 }))
                        }
                        className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs font-mono font-bold text-slate-900 dark:text-white"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-bold text-slate-500 dark:text-slate-400 mb-1">
                        ساعة التنفيذ (توقيت مكة)
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={23}
                        value={schedule.preferredHourRiyadh}
                        onChange={(e) =>
                          setSchedule((s) => ({
                            ...s,
                            preferredHourRiyadh: Math.max(0, Math.min(23, Number(e.target.value) || 0)),
                          }))
                        }
                        className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs font-mono font-bold text-slate-900 dark:text-white"
                      />
                    </div>
                  </div>

                  <div className="flex items-center justify-between pt-2 border-t border-slate-200 dark:border-slate-800">
                    <span className="text-[11px] text-slate-500 dark:text-slate-400">
                      آخر تحديث: <span className="font-mono">{schedule.updatedAt?.slice(0, 10) || '—'}</span>
                    </span>
                    <button
                      type="button"
                      onClick={handleSaveSchedule}
                      disabled={isSavingSchedule}
                      className="px-4 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-black cursor-pointer disabled:opacity-50"
                    >
                      {isSavingSchedule ? 'جاري الحفظ...' : 'حفظ سياسة النسخ'}
                    </button>
                  </div>
                </div>
              </div>

              {/* Sandbox Restore Verification Result Panel */}
              {restoreTestResult && (
                <div className="bg-white dark:bg-slate-900 border border-emerald-300 dark:border-emerald-500/40 rounded-2xl p-5 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-200 dark:border-slate-800">
                    <div className="flex items-center gap-2">
                      <FileCheck2
                        className={`w-5 h-5 ${
                          restoreTestResult.overallStatus === 'passed'
                            ? 'text-emerald-500'
                            : 'text-rose-500'
                        }`}
                      />
                      <div>
                        <h3 className="text-sm font-black text-slate-900 dark:text-white">
                          تقرير اختبار استعادة النسخة الاحتياطية (Sandbox — غير مدمر)
                        </h3>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400">
                          الإصدار: <span className="font-mono">{restoreTestResult.versionLabel}</span> • بيانات الإنتاج الفعلية محمية ولم يتم تعديلها.
                        </p>
                      </div>
                    </div>
                    <span
                      className={`px-3 py-1 rounded-lg text-xs font-black ${
                        restoreTestResult.overallStatus === 'passed'
                          ? 'bg-emerald-100 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300'
                          : 'bg-rose-100 dark:bg-rose-500/20 text-rose-700 dark:text-rose-300'
                      }`}
                    >
                      {restoreTestResult.overallStatus === 'passed' ? 'اجتاز الاختبار بنجاح' : 'رُصد خلل في الملف'}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                    <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                      <div className="text-slate-500 text-[11px]">سلامة SHA-256</div>
                      <div className="font-black mt-1 text-slate-900 dark:text-white">
                        {restoreTestResult.checksumVerified ? 'مطابق 100%' : 'غير مطابق (ملف معدل)'}
                      </div>
                    </div>
                    <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                      <div className="text-slate-500 text-[11px]">المجموعات المختبرة</div>
                      <div className="font-mono tabular-nums font-black mt-1 text-slate-900 dark:text-white">
                        {restoreTestResult.totalCollectionsTested}
                      </div>
                    </div>
                    <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                      <div className="text-slate-500 text-[11px]">السجلات المحاكاة</div>
                      <div className="font-mono tabular-nums font-black mt-1 text-slate-900 dark:text-white">
                        {restoreTestResult.totalRecordsSimulated}
                      </div>
                    </div>
                    <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                      <div className="text-slate-500 text-[11px]">السجلات التالفة</div>
                      <div className="font-mono tabular-nums font-black mt-1 text-slate-900 dark:text-white">
                        {restoreTestResult.totalInvalidRecords}
                      </div>
                    </div>
                  </div>

                  {restoreTestResult.errors.length > 0 && (
                    <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-500/10 border border-rose-200 dark:border-rose-500/30 text-xs text-rose-700 dark:text-rose-300 space-y-1">
                      {restoreTestResult.errors.map((err, i) => (
                        <div key={i}>• {err}</div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Multi-Version Backup Registry Table */}
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden">
                <div className="px-4 py-3.5 bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
                  <div className="flex items-center gap-2 text-xs font-black text-slate-900 dark:text-white">
                    <Database className="w-4 h-4 text-amber-500" />
                    <span>سجل إصدارات النسخ الاحتياطي الموثقة (غير قابلة للتعديل أو الحذف)</span>
                  </div>
                  <span className="font-mono text-xs text-slate-500">{backups.length} إصدار</span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-right border-collapse text-xs">
                    <thead>
                      <tr className="bg-[#0B1F3A] text-white">
                        <th className="px-3.5 py-3 font-black">الإصدار</th>
                        <th className="px-3.5 py-3 font-black">النوع</th>
                        <th className="px-3.5 py-3 font-black">الموسم</th>
                        <th className="px-3.5 py-3 font-black">السجلات / المجموعات</th>
                        <th className="px-3.5 py-3 font-black">الحجم</th>
                        <th className="px-3.5 py-3 font-black">بصمة SHA-256</th>
                        <th className="px-3.5 py-3 font-black">بواسطة</th>
                        <th className="px-3.5 py-3 font-black">التاريخ</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                      {backups.length === 0 ? (
                        <tr>
                          <td colSpan={8} className="px-6 py-10 text-center text-slate-500 font-bold">
                            لم يتم تسجيل أي نسخة احتياطية موثقة بعد. اضغط «إنشاء وتنزيل نسخة الآن» لبدء السجل.
                          </td>
                        </tr>
                      ) : (
                        backups.map((b) => (
                          <tr key={b.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                            <td className="px-3.5 py-3 font-mono font-black text-slate-900 dark:text-amber-300">
                              {b.versionLabel}
                            </td>
                            <td className="px-3.5 py-3 font-bold text-slate-700 dark:text-slate-300">
                              {b.triggerType === 'scheduled'
                                ? 'دوري'
                                : b.triggerType === 'pre_release'
                                ? 'فحص إطلاق'
                                : 'يدوي'}
                            </td>
                            <td className="px-3.5 py-3 font-mono">{b.seasonYear}هـ</td>
                            <td className="px-3.5 py-3 font-mono tabular-nums font-bold">
                              {b.totalDocuments} سجل / {b.totalCollections} مجموعة
                            </td>
                            <td className="px-3.5 py-3 font-mono tabular-nums">{formatBytes(b.sizeBytes)}</td>
                            <td className="px-3.5 py-3 font-mono text-[11px] text-emerald-700 dark:text-emerald-400" dir="ltr">
                              {b.sha256Checksum?.slice(0, 18)}...
                            </td>
                            <td className="px-3.5 py-3 font-bold">{b.createdBy}</td>
                            <td className="px-3.5 py-3 font-mono text-[11px]" dir="ltr">
                              {b.createdAt?.slice(0, 16).replace('T', ' ')}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}
        </div>
      )}

      {/* TAB 2: Server-Enforced 8-Capability RBAC Matrix */}
      {subTab === 'rbac' && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden">
          <div className="p-5 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-black text-slate-900 dark:text-white flex items-center gap-2">
                <ShieldCheck className="w-5 h-5 text-emerald-500" />
                <span>مصفوفة الصلاحيات الثمانية المفصولة والمفروضة على الخادم</span>
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                يتم التحقق من كل عملية على الخادم (Server-Side RBAC) برمز جلسة موقع HMAC-SHA256، وتُسجّل أي محاولة مرفوضة تلقائياً في سجل العمليات المركزي.
              </p>
            </div>
            <span className="text-[11px] font-bold text-slate-600 dark:text-slate-300">
              المستخدمون المسجلون: <strong className="font-mono">{adminUsers.length}</strong>
            </span>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-right border-collapse text-xs">
              <thead>
                <tr className="bg-[#0B1F3A] text-white">
                  <th className="px-4 py-3 font-black">الدور الوظيفي</th>
                  {CAPABILITY_ORDER.map((cap) => (
                    <th key={cap} className="px-3 py-3 text-center font-black whitespace-nowrap">
                      {GOVERNANCE_CAPABILITY_LABELS[cap]}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {OFFICIAL_ADMIN_ROLES.map((role) => {
                  const defaultPerms = getDefaultDetailedPermissionsForRole(role);
                  const syntheticUser: AdminUser = {
                    id: `role-preview-${role}`,
                    username: role,
                    pin: '',
                    fullName: role,
                    role,
                    status: 'active',
                    permissions: {
                      managePilgrims: false,
                      manageAnnouncements: false,
                      managePackages: false,
                      manageStaff: false,
                      manageFinance: false,
                      manageReligiousGuide: false,
                      manageTravelKit: false,
                    },
                    detailedPermissions: defaultPerms,
                    createdAt: '',
                  };
                  return (
                    <tr key={role} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                      <td className="px-4 py-3.5 font-black text-slate-900 dark:text-white whitespace-nowrap">
                        {role}
                      </td>
                      {CAPABILITY_ORDER.map((cap) => {
                        const granted =
                          cap === 'manage_users' || cap === 'view_audit_logs'
                            ? canPerformGovernanceCapability(syntheticUser, 'staff_system', cap)
                            : (['pilgrims', 'housing_transport', 'finance', 'gifts_kit', 'religious', 'cultural', 'packages', 'staff_system'] as const).some(
                                (m) => canPerformGovernanceCapability(syntheticUser, m, cap)
                              );
                        return (
                          <td key={cap} className="px-3 py-3.5 text-center">
                            {granted ? (
                              <span className="inline-flex items-center justify-center w-6 h-6 rounded-lg bg-emerald-100 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300">
                                <CheckCircle2 className="w-4 h-4" />
                              </span>
                            ) : (
                              <span className="inline-flex items-center justify-center w-6 h-6 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-400">
                                <XCircle className="w-4 h-4" />
                              </span>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 3: Live Data Integrity Diagnostics */}
      {subTab === 'integrity' && (
        <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
          <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-200 dark:border-slate-800">
            <div>
              <h3 className="text-sm font-black text-slate-900 dark:text-white">
                فحص سلامة وتكامل البيانات التشغيلية (قراءة فقط — بدون تعديل)
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                فحص لحظي لعدم تكرار الهويات، تعارض المقاعد، سعة الغرف، وتوافر حسابات الإدارة العامة.
              </p>
            </div>
            <RefreshCw className="w-4 h-4 text-emerald-500" />
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {integrityChecks.map((chk, idx) => (
              <div
                key={idx}
                className={`p-4 rounded-xl border flex items-start gap-3 ${
                  chk.passed
                    ? 'bg-emerald-50/50 dark:bg-emerald-500/5 border-emerald-200 dark:border-emerald-500/25'
                    : 'bg-amber-50/70 dark:bg-amber-500/10 border-amber-300 dark:border-amber-500/35'
                }`}
              >
                {chk.passed ? (
                  <CheckCircle2 className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
                ) : (
                  <AlertTriangle className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                )}
                <div>
                  <div className="text-xs font-black text-slate-900 dark:text-white">{chk.title}</div>
                  <div className="text-[11px] text-slate-600 dark:text-slate-400 mt-1 leading-relaxed">
                    {chk.detail}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
