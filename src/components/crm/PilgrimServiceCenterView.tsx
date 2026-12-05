import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  CheckCircle2,
  Clock,
  Download,
  ExternalLink,
  FileText,
  Filter,
  FolderOpen,
  Headphones,
  MessageSquare,
  Paperclip,
  Plus,
  Search,
  Send,
  Settings,
  ShieldCheck,
  Star,
  UserCheck,
  X,
  BarChart3,
} from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type { AdminUser, Pilgrim } from '../../types';
import type {
  CrmCategoryConfig,
  CrmDepartment,
  CrmSettingsConfig,
  CrmSlaRule,
  CrmTicket,
  CrmTicketPriority,
  CrmTicketStatus,
} from '../../types/crm';
import {
  CRM_DEPARTMENTS_LIST,
  CRM_PRIORITY_LIST,
  CRM_STATUS_LIST,
} from '../../types/crm';
import {
  buildNewCrmTicket,
  computeCrmMetrics,
  createDefaultCrmConfig,
  evaluateCrmRolePermission,
  evaluateTicketSla,
  isSafeAttachmentUrl,
  resolveLinkedPilgrim,
} from '../../utils/crmEngine';
import {
  createCrmTicket,
  fetchCrmConfig,
  replyToCrmTicket,
  saveCrmConfig,
  subscribeToCrmTickets,
  transferCrmTicket,
  updateCrmTicketStatusAndMeta,
} from '../../lib/crmDb';
import {
  resolvePilgrimFileNumber,
  resolvePilgrimFullName,
} from '../../utils/pilgrimJourneyEngine';

interface PilgrimServiceCenterViewProps {
  pilgrims: Pilgrim[];
  adminUsers: AdminUser[];
  currentAdminUser: AdminUser;
  onOpenPilgrimJourneyFile?: (pilgrimId: string) => void;
}

type AgentQueueFilter =
  | 'all'
  | 'new'
  | 'mine'
  | 'urgent'
  | 'overdue'
  | 'waiting_pilgrim'
  | 'resolved';

type CrmSubTab = 'queue' | 'reports' | 'settings';

export const PilgrimServiceCenterView: React.FC<PilgrimServiceCenterViewProps> = ({
  pilgrims,
  adminUsers,
  currentAdminUser,
  onOpenPilgrimJourneyFile,
}) => {
  const [subTab, setSubTab] = useState<CrmSubTab>('queue');
  const [tickets, setTickets] = useState<CrmTicket[]>([]);
  const [config, setConfig] = useState<CrmSettingsConfig>(() => createDefaultCrmConfig());
  const [loading, setLoading] = useState(true);
  const [feedbackBanner, setFeedbackBanner] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  // Queue filters
  const [queueFilter, setQueueFilter] = useState<AgentQueueFilter>('all');
  const [departmentFilter, setDepartmentFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedTicketId, setSelectedTicketId] = useState<string | null>(null);

  // Reply state
  const [replyBody, setReplyBody] = useState('');
  const [isInternalNote, setIsInternalNote] = useState(false);
  const [replyAttachmentUrl, setReplyAttachmentUrl] = useState('');
  const [replyAttachmentName, setReplyAttachmentName] = useState('');
  const [submittingReply, setSubmittingReply] = useState(false);

  // Transfer panel state
  const [showTransferForm, setShowTransferForm] = useState(false);
  const [transferDept, setTransferDept] = useState<CrmDepartment>('مسؤول الطيران');
  const [transferAssigneeName, setTransferAssigneeName] = useState('');
  const [transferReason, setTransferReason] = useState('');
  const [transferring, setTransferring] = useState(false);

  // New Ticket Modal state
  const [showNewTicketModal, setShowNewTicketModal] = useState(false);
  const [newPilgrimSearch, setNewPilgrimSearch] = useState('');
  const [newCategoryId, setNewCategoryId] = useState('cat_general');
  const [newPriority, setNewPriority] = useState<CrmTicketPriority>('متوسط');
  const [newDepartment, setNewDepartment] = useState<CrmDepartment>('مركز خدمة الحجاج');
  const [newAssigneeName, setNewAssigneeName] = useState(currentAdminUser.fullName || '');
  const [newSubject, setNewSubject] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const [newAttachmentUrl, setNewAttachmentUrl] = useState('');
  const [creatingTicket, setCreatingTicket] = useState(false);

  // Settings drafts
  const [newCatName, setNewCatName] = useState('');
  const [newCatDept, setNewCatDept] = useState<CrmDepartment>('مركز خدمة الحجاج');
  const [newCatIsComplaint, setNewCatIsComplaint] = useState(false);
  const [slaCategoryDraft, setSlaCategoryDraft] = useState('all');
  const [slaPriorityDraft, setSlaPriorityDraft] = useState<CrmTicketPriority>('عاجل');
  const [slaResponseHoursDraft, setSlaResponseHoursDraft] = useState(2);
  const [slaResolutionHoursDraft, setSlaResolutionHoursDraft] = useState(12);
  const [savingSettings, setSavingSettings] = useState(false);

  const actorName = currentAdminUser.fullName || currentAdminUser.username;
  const canConfigCrm = evaluateCrmRolePermission(currentAdminUser.role, 'config_sla_categories');
  const canCreateTicket = evaluateCrmRolePermission(currentAdminUser.role, 'create');
  const canExportCrm = evaluateCrmRolePermission(currentAdminUser.role, 'export');
  const activeStaff = useMemo(
    () => adminUsers.filter((u) => u.status !== 'suspended'),
    [adminUsers]
  );

  useEffect(() => {
    let mounted = true;
    fetchCrmConfig()
      .then((cfg) => {
        if (mounted) setConfig(cfg);
      })
      .catch(() => {});

    const unsub = subscribeToCrmTickets(
      (rows) => {
        if (!mounted) return;
        setTickets(rows);
        setLoading(false);
      },
      () => {
        if (mounted) setLoading(false);
      }
    );

    return () => {
      mounted = false;
      unsub();
    };
  }, []);

  const flash = (type: 'success' | 'error', text: string) => {
    setFeedbackBanner({ type, text });
    window.setTimeout(() => setFeedbackBanner(null), 4500);
  };

  const metrics = useMemo(() => computeCrmMetrics(tickets, config), [tickets, config]);

  const filteredTickets = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return tickets.filter((t) => {
      const isTerminal = t.status === 'تم الحل' || t.status === 'مغلق';
      const slaEval = evaluateTicketSla(t, config);

      if (queueFilter === 'new' && t.status !== 'جديد') return false;
      if (
        queueFilter === 'mine' &&
        t.assignedToId !== currentAdminUser.id &&
        t.assignedToName !== actorName
      ) {
        return false;
      }
      if (queueFilter === 'urgent' && (isTerminal || t.priority !== 'عاجل')) return false;
      if (queueFilter === 'overdue' && !slaEval.isOverdue) return false;
      if (queueFilter === 'waiting_pilgrim' && t.status !== 'بانتظار معلومات من الحاج') return false;
      if (queueFilter === 'resolved' && !isTerminal) return false;

      if (departmentFilter !== 'all' && t.department !== departmentFilter) return false;

      if (q) {
        const hay = `${t.ticketNumber} ${t.pilgrimName} ${t.pilgrimFileNumber} ${t.pilgrimNationalId} ${t.categoryName} ${t.subject}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [tickets, queueFilter, departmentFilter, searchQuery, config, currentAdminUser.id, actorName]);

  const selectedTicket = useMemo(
    () =>
      tickets.find((t) => t.id === selectedTicketId) ||
      filteredTickets[0] ||
      null,
    [tickets, selectedTicketId, filteredTickets]
  );

  const selectedSla = useMemo(
    () => (selectedTicket ? evaluateTicketSla(selectedTicket, config) : null),
    [selectedTicket, config]
  );

  const matchedPilgrimForCreate = useMemo(() => {
    const clean = newPilgrimSearch.trim();
    if (!clean) return null;
    const direct = resolveLinkedPilgrim(pilgrims, {
      nationalId: clean,
      fileNumber: clean,
    });
    if (direct) return direct;
    const lower = clean.toLowerCase();
    return (
      pilgrims.find(
        (p) =>
          !p.isDeleted &&
          resolvePilgrimFullName(p).toLowerCase().includes(lower)
      ) || null
    );
  }, [newPilgrimSearch, pilgrims]);

  const handleCreateTicket = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newSubject.trim() || !newDescription.trim()) {
      flash('error', 'يرجى كتابة عنوان الطلب وتفاصيله.');
      return;
    }
    const category =
      config.categories.find((c) => c.id === newCategoryId) || config.categories[0];
    if (!category) return;

    if (newAttachmentUrl.trim() && !isSafeAttachmentUrl(newAttachmentUrl)) {
      flash('error', 'رابط المرفق غير صالح؛ يجب أن يبدأ بـ https://');
      return;
    }

    setCreatingTicket(true);
    try {
      const assignedStaff = activeStaff.find((s) => s.fullName === newAssigneeName);
      const ticket = buildNewCrmTicket({
        pilgrim: matchedPilgrimForCreate,
        pilgrimNationalId: matchedPilgrimForCreate?.nationalId || newPilgrimSearch.trim(),
        pilgrimName: matchedPilgrimForCreate
          ? resolvePilgrimFullName(matchedPilgrimForCreate)
          : newPilgrimSearch.trim() || 'حاج غير مرتبط',
        pilgrimFileNumber: matchedPilgrimForCreate
          ? resolvePilgrimFileNumber(matchedPilgrimForCreate)
          : 'غير مرتبط',
        category,
        subject: newSubject,
        description: newDescription,
        priority: newPriority,
        department: newDepartment,
        assignedToId: assignedStaff?.id,
        assignedToName: newAssigneeName.trim() || undefined,
        attachments: newAttachmentUrl.trim()
          ? [
              {
                id: `att_${Date.now()}`,
                name: 'مرفق الطلب',
                url: newAttachmentUrl.trim(),
                uploadedBy: actorName,
                uploadedAt: new Date().toISOString(),
              },
            ]
          : [],
        createdByType: 'staff',
        createdByName: actorName,
        existingTickets: tickets,
        config,
      });

      await createCrmTicket(ticket);
      setSelectedTicketId(ticket.id);
      setShowNewTicketModal(false);
      setNewPilgrimSearch('');
      setNewSubject('');
      setNewDescription('');
      setNewAttachmentUrl('');
      flash('success', `تم إنشاء الطلب رقم ${ticket.ticketNumber} وربطه بملف الحاج بنجاح.`);
    } catch (err) {
      flash('error', 'تعذر حفظ الطلب في قاعدة البيانات.');
    } finally {
      setCreatingTicket(false);
    }
  };

  const handleSendReply = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedTicket || !replyBody.trim()) return;
    if (replyAttachmentUrl.trim() && !isSafeAttachmentUrl(replyAttachmentUrl)) {
      flash('error', 'رابط المرفق غير صالح؛ يجب أن يبدأ بـ https://');
      return;
    }
    setSubmittingReply(true);
    try {
      await replyToCrmTicket(selectedTicket, {
        senderType: 'staff',
        senderName: actorName,
        senderRole: currentAdminUser.role,
        body: replyBody,
        isInternalNote,
        attachments: replyAttachmentUrl.trim()
          ? [
              {
                id: `att_${Date.now()}`,
                name: replyAttachmentName.trim() || 'مرفق رد الإدارة',
                url: replyAttachmentUrl.trim(),
                uploadedBy: actorName,
                uploadedAt: new Date().toISOString(),
              },
            ]
          : undefined,
      });
      setReplyBody('');
      setReplyAttachmentUrl('');
      setReplyAttachmentName('');
      setIsInternalNote(false);
      flash('success', isInternalNote ? 'تم حفظ الملاحظة الداخلية.' : 'تم إرسال الرد وحفظه في سجل المحادثة.');
    } catch {
      flash('error', 'تعذر إرسال الرد حالياً.');
    } finally {
      setSubmittingReply(false);
    }
  };

  const handleStatusChange = async (nextStatus: CrmTicketStatus) => {
    if (!selectedTicket || nextStatus === selectedTicket.status) return;
    if (!evaluateCrmRolePermission(currentAdminUser.role, 'close_reopen', selectedTicket.department)) {
      flash('error', 'لا تملك صلاحية تغيير حالة أو إغلاق/إعادة فتح طلبات هذا القسم.');
      return;
    }
    try {
      await updateCrmTicketStatusAndMeta(selectedTicket, { status: nextStatus }, actorName);
      flash('success', `تم تحديث حالة الطلب #${selectedTicket.ticketNumber} إلى «${nextStatus}».`);
    } catch {
      flash('error', 'تعذر تحديث الحالة.');
    }
  };

  const handleAssigneeChange = async (staffName: string) => {
    if (!selectedTicket) return;
    const found = activeStaff.find((s) => (s.fullName || s.username) === staffName);
    try {
      await updateCrmTicketStatusAndMeta(
        selectedTicket,
        { assignedToId: found?.id || '', assignedToName: staffName },
        actorName
      );
      flash('success', staffName ? `تم إسناد الطلب إلى ${staffName}.` : 'تم إلغاء الإسناد.');
    } catch {
      flash('error', 'تعذر تحديث الموظف المسؤول.');
    }
  };

  const handleTransfer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedTicket) return;
    if (!transferReason.trim()) {
      flash('error', 'يرجى كتابة سبب تحويل الطلب لتوثيقه في السجل.');
      return;
    }
    setTransferring(true);
    try {
      const targetStaff = activeStaff.find((s) => (s.fullName || s.username) === transferAssigneeName);
      await transferCrmTicket(selectedTicket, {
        toDepartment: transferDept,
        toAssigneeId: targetStaff?.id,
        toAssigneeName: transferAssigneeName.trim() || undefined,
        transferredBy: actorName,
        reason: transferReason,
      });
      setShowTransferForm(false);
      setTransferReason('');
      setTransferAssigneeName('');
      flash('success', `تم تحويل الطلب #${selectedTicket.ticketNumber} إلى «${transferDept}» مع توثيق السبب.`);
    } catch {
      flash('error', 'تعذر تحويل الطلب.');
    } finally {
      setTransferring(false);
    }
  };

  const handleSaveSettings = async (nextConfig: CrmSettingsConfig, successMsg: string) => {
    if (!canConfigCrm) {
      flash('error', 'تعديل التصنيفات واعتماد سياسات مستوى الخدمة (SLA) محصور بالإدارة العامة فقط.');
      return;
    }
    setSavingSettings(true);
    try {
      const saved = await saveCrmConfig(nextConfig, actorName);
      setConfig(saved);
      flash('success', successMsg);
    } catch {
      flash('error', 'تعذر حفظ إعدادات مركز الخدمة.');
    } finally {
      setSavingSettings(false);
    }
  };

  const handleAddCategory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newCatName.trim()) return;
    const nextCat: CrmCategoryConfig = {
      id: `cat_${Date.now().toString(36)}`,
      name: newCatName.trim(),
      defaultDepartment: newCatDept,
      isActive: true,
      isComplaint: newCatIsComplaint,
      order: config.categories.length + 1,
    };
    await handleSaveSettings(
      { ...config, categories: [...config.categories, nextCat] },
      `تمت إضافة التصنيف «${nextCat.name}».`
    );
    setNewCatName('');
    setNewCatIsComplaint(false);
  };

  const handleAddSlaRule = async (e: React.FormEvent) => {
    e.preventDefault();
    const rule: CrmSlaRule = {
      id: `sla_${Date.now().toString(36)}`,
      categoryId: slaCategoryDraft,
      priority: slaPriorityDraft,
      responseTargetHours: Math.max(1, Number(slaResponseHoursDraft) || 2),
      resolutionTargetHours: Math.max(1, Number(slaResolutionHoursDraft) || 24),
      approvedByAdmin: true,
      approvedBy: actorName,
      approvedAt: new Date().toISOString(),
    };
    const filtered = config.slaRules.filter(
      (r) => !(r.categoryId === rule.categoryId && r.priority === rule.priority)
    );
    await handleSaveSettings(
      { ...config, slaEnabled: true, slaRules: [...filtered, rule] },
      'تم اعتماد قاعدة مستوى الخدمة (SLA) وتفعيلها.'
    );
  };

  const handleExportCrmExcel = async () => {
    if (!canExportCrm) {
      flash('error', 'لا تملك صلاحية تصدير تقارير مركز خدمة الحجاج.');
      return;
    }
    const ExcelJSMod = await import('exceljs');
    const ExcelJSRuntime = (ExcelJSMod as any).default || ExcelJSMod;
    const wb = new ExcelJSRuntime.Workbook();
    const sheet = wb.addWorksheet('تقرير مركز خدمة الحجاج', { views: [{ rightToLeft: true }] });
    sheet.columns = [
      { header: 'رقم الطلب', key: 'ticketNumber', width: 18 },
      { header: 'اسم الحاج', key: 'pilgrimName', width: 26 },
      { header: 'رقم الملف', key: 'pilgrimFileNumber', width: 18 },
      { header: 'النوع', key: 'categoryName', width: 20 },
      { header: 'الموضوع', key: 'subject', width: 28 },
      { header: 'الأولوية', key: 'priority', width: 12 },
      { header: 'القسم المختص', key: 'department', width: 20 },
      { header: 'المسؤول', key: 'assignedToName', width: 20 },
      { header: 'الحالة', key: 'status', width: 20 },
      { header: 'التقييم', key: 'serviceRating', width: 10 },
      { header: 'تاريخ الإنشاء', key: 'createdAt', width: 20 },
    ];
    tickets.forEach((t) => {
      sheet.addRow({
        ticketNumber: t.ticketNumber,
        pilgrimName: t.pilgrimName,
        pilgrimFileNumber: t.pilgrimFileNumber,
        categoryName: t.categoryName,
        subject: t.subject,
        priority: t.priority,
        department: t.department,
        assignedToName: t.assignedToName || 'غير مسند',
        status: t.status,
        serviceRating: t.serviceRating ? `${t.serviceRating}/5` : '—',
        createdAt: t.createdAt.slice(0, 16).replace('T', ' '),
      });
    });
    sheet.getRow(1).font = { bold: true };
    const buf = await wb.xlsx.writeBuffer();
    const blob = new Blob([buf], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `تقرير_مركز_خدمة_الحجاج_${new Date().toISOString().slice(0, 10)}.xlsx`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const priorityTone = (p: CrmTicketPriority) =>
    p === 'عاجل'
      ? 'text-red-700 dark:text-red-400 font-bold'
      : p === 'مرتفع'
      ? 'text-amber-700 dark:text-amber-400 font-bold'
      : 'text-slate-600 dark:text-slate-400';

  const statusTone = (s: CrmTicketStatus) =>
    s === 'تم الحل' || s === 'مغلق'
      ? 'text-emerald-700 dark:text-emerald-400'
      : s === 'جديد'
      ? 'text-amber-700 dark:text-amber-400'
      : s === 'بانتظار معلومات من الحاج'
      ? 'text-sky-700 dark:text-sky-400'
      : 'text-slate-700 dark:text-slate-300';

  return (
    <div className="space-y-6 text-right" dir="rtl">
      {/* Header Bar */}
      <div className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2.5">
            <Headphones className="w-5 h-5 text-[#D97706] dark:text-amber-400 shrink-0" />
            <h2 className="text-xl font-black text-[#0B1221] dark:text-white">
              مركز خدمة الحجاج
            </h2>
          </div>
          <p className="text-xs text-slate-600 dark:text-slate-400">
            منظومة موحدة لاستقبال ومتابعة وتحويل استفسارات وطلبات وشكاوى الحجاج مع ربط مباشر بملف رحلة الحاج ومؤشرات مستوى الخدمة.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-[#070C18] rounded-xl border border-slate-200 dark:border-slate-800">
            <button
              type="button"
              onClick={() => setSubTab('queue')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap transition cursor-pointer ${
                subTab === 'queue'
                  ? 'bg-[#0B1221] dark:bg-amber-500 text-white dark:text-slate-950'
                  : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              لوحة الطلبات ({tickets.length})
            </button>
            <button
              type="button"
              onClick={() => setSubTab('reports')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap transition cursor-pointer ${
                subTab === 'reports'
                  ? 'bg-[#0B1221] dark:bg-amber-500 text-white dark:text-slate-950'
                  : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              التقارير والأداء
            </button>
            {canConfigCrm && (
              <button
                type="button"
                onClick={() => setSubTab('settings')}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap transition cursor-pointer ${
                  subTab === 'settings'
                    ? 'bg-[#0B1221] dark:bg-amber-500 text-white dark:text-slate-950'
                    : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                التصنيفات و SLA
              </button>
            )}
          </div>

          {canCreateTicket && (
            <button
              type="button"
              onClick={() => setShowNewTicketModal(true)}
              className="px-4 py-2 rounded-xl bg-[#D97706] hover:bg-[#B45309] dark:bg-amber-500 dark:hover:bg-amber-400 text-white dark:text-slate-950 text-xs font-black flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition"
            >
              <Plus className="w-4 h-4" />
              <span>إنشاء طلب جديد</span>
            </button>
          )}
        </div>
      </div>

      {feedbackBanner && (
        <div
          className={`px-4 py-3 rounded-xl border text-xs font-bold flex items-center justify-between gap-3 ${
            feedbackBanner.type === 'success'
              ? 'bg-emerald-50 dark:bg-emerald-500/10 border-emerald-200 dark:border-emerald-500/30 text-emerald-800 dark:text-emerald-300'
              : 'bg-red-50 dark:bg-red-500/10 border-red-200 dark:border-red-500/30 text-red-700 dark:text-red-300'
          }`}
        >
          <span>{feedbackBanner.text}</span>
          <button type="button" onClick={() => setFeedbackBanner(null)} className="cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* 7 Core Service Center KPIs */}
      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-3">
        {[
          { label: 'الطلبات الجديدة', value: metrics.newCount, tone: 'text-amber-700 dark:text-amber-400', click: () => { setSubTab('queue'); setQueueFilter('new'); } },
          { label: 'قيد المعالجة', value: metrics.inProgressCount, tone: 'text-[#0B1221] dark:text-white', click: () => { setSubTab('queue'); setQueueFilter('all'); } },
          { label: 'المتأخرة (SLA)', value: metrics.overdueCount, tone: metrics.overdueCount > 0 ? 'text-red-600 dark:text-red-400' : 'text-slate-700 dark:text-slate-300', click: () => { setSubTab('queue'); setQueueFilter('overdue'); } },
          { label: 'الطلبات المحلولة', value: metrics.resolvedCount, tone: 'text-emerald-700 dark:text-emerald-400', click: () => { setSubTab('queue'); setQueueFilter('resolved'); } },
          { label: 'متوسط الاستجابة', value: metrics.avgResponseLabel, tone: 'text-[#0B1221] dark:text-white', click: () => setSubTab('reports') },
          { label: 'متوسط وقت الحل', value: metrics.avgResolutionLabel, tone: 'text-[#0B1221] dark:text-white', click: () => setSubTab('reports') },
          {
            label: 'تقييم الخدمة',
            value: metrics.avgServiceRating !== null ? `${metrics.avgServiceRating} / 5` : 'لا تقييمات بعد',
            sub: metrics.ratedTicketsCount > 0 ? `${metrics.ratedTicketsCount} تقييم` : undefined,
            tone: 'text-amber-700 dark:text-amber-400',
            click: () => setSubTab('reports'),
          },
        ].map((card, i) => (
          <button
            key={i}
            type="button"
            onClick={card.click}
            className="text-right bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-800 hover:border-amber-500/60 rounded-xl p-3.5 transition cursor-pointer space-y-1"
          >
            <div className="text-[11px] font-bold text-slate-500 dark:text-slate-400 truncate">
              {card.label}
            </div>
            <div className={`text-lg font-black font-mono tabular-nums ${card.tone}`}>
              {card.value}
            </div>
            {card.sub && (
              <div className="text-[10px] text-slate-500 dark:text-slate-400">{card.sub}</div>
            )}
          </button>
        ))}
      </div>

      {/* ================= SUB-TAB 1: AGENT QUEUE & CONVERSATION ================= */}
      {subTab === 'queue' && (
        <div className="space-y-4">
          {/* Queue Filters + Search */}
          <div className="bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-3">
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { id: 'all', label: `الكل (${tickets.length})` },
                  { id: 'new', label: `الطلبات الجديدة (${metrics.newCount})` },
                  { id: 'mine', label: 'المسندة إليّ' },
                  { id: 'urgent', label: `العاجلة (${metrics.urgentOpenCount})` },
                  { id: 'overdue', label: `المتأخرة (${metrics.overdueCount})` },
                  { id: 'waiting_pilgrim', label: `بانتظار رد الحاج (${metrics.waitingPilgrimCount})` },
                  { id: 'resolved', label: `المحلولة (${metrics.resolvedCount})` },
                ] as Array<{ id: AgentQueueFilter; label: string }>
              ).map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setQueueFilter(f.id)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap transition cursor-pointer ${
                    queueFilter === f.id
                      ? 'bg-[#0B1221] dark:bg-amber-500 text-white dark:text-slate-950'
                      : 'bg-slate-100 dark:bg-slate-800/80 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800'
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div className="md:col-span-2 relative">
                <Search className="w-4 h-4 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="بحث برقم الطلب، اسم الحاج، رقم الهوية، رقم الملف، أو نوع الطلب..."
                  className="w-full pr-9 pl-3 py-2 text-xs rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white focus:outline-none focus:border-amber-500"
                />
              </div>
              <div className="flex items-center gap-2">
                <Filter className="w-4 h-4 text-slate-400 shrink-0" />
                <select
                  value={departmentFilter}
                  onChange={(e) => setDepartmentFilter(e.target.value)}
                  className="w-full px-3 py-2 text-xs font-bold rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white focus:outline-none focus:border-amber-500"
                >
                  <option value="all">جميع الأقسام المختصة</option>
                  {CRM_DEPARTMENTS_LIST.map((d) => (
                    <option key={d} value={d}>
                      {d}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>

          {/* Master-Detail Split Workspace */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
            {/* Ticket List */}
            <div className="lg:col-span-5 bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs font-bold text-slate-500 dark:text-slate-400">
                <span>قائمة الطلبات ({filteredTickets.length})</span>
                {!config.slaEnabled && (
                  <span className="text-[11px]">مستوى الخدمة SLA غير مفعّل</span>
                )}
              </div>

              {loading ? (
                <div className="p-8 text-center text-xs text-slate-500">جاري تحميل الطلبات...</div>
              ) : filteredTickets.length === 0 ? (
                <div className="p-8 text-center space-y-2">
                  <FolderOpen className="w-8 h-8 text-slate-400 mx-auto" />
                  <p className="text-xs font-bold text-slate-600 dark:text-slate-300">
                    لا توجد طلبات مطابقة للتصفية الحالية
                  </p>
                  <button
                    type="button"
                    onClick={() => setShowNewTicketModal(true)}
                    className="px-3 py-1.5 rounded-lg bg-amber-500 text-slate-950 text-xs font-bold cursor-pointer"
                  >
                    تسجيل أول طلب خدمة
                  </button>
                </div>
              ) : (
                <div className="divide-y divide-slate-200 dark:divide-slate-800 max-h-[680px] overflow-y-auto">
                  {filteredTickets.map((t) => {
                    const active = selectedTicket?.id === t.id;
                    const sla = evaluateTicketSla(t, config);
                    return (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => {
                          setSelectedTicketId(t.id);
                          setShowTransferForm(false);
                        }}
                        className={`w-full text-right p-4 transition cursor-pointer space-y-1.5 ${
                          active
                            ? 'bg-amber-50/70 dark:bg-amber-500/10'
                            : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="font-mono tabular-nums font-black text-[#0B1221] dark:text-amber-400">
                            {t.ticketNumber}
                          </span>
                          <span className={`font-bold ${statusTone(t.status)}`}>{t.status}</span>
                        </div>
                        <div className="text-sm font-bold text-slate-900 dark:text-white line-clamp-1">
                          {t.subject}
                        </div>
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                          <span className="font-bold text-slate-700 dark:text-slate-300">
                            {t.pilgrimName}
                          </span>
                          <span>·</span>
                          <span>{t.categoryName}</span>
                          <span>·</span>
                          <span>{t.department}</span>
                        </div>
                        <div className="flex items-center justify-between gap-2 text-[11px]">
                          <div className="flex items-center gap-2">
                            <span className={priorityTone(t.priority)}>الأولوية: {t.priority}</span>
                            {sla.isOverdue && (
                              <span className="text-red-600 dark:text-red-400 font-bold flex items-center gap-1">
                                <AlertTriangle className="w-3 h-3" />
                                <span>{sla.overdueLabel || 'متأخر'}</span>
                              </span>
                            )}
                          </div>
                          <span className="font-mono tabular-nums text-slate-400">
                            {t.createdAt.slice(0, 10)}
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Ticket Details & Sequential Conversation */}
            <div className="lg:col-span-7 bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden">
              {!selectedTicket ? (
                <div className="p-12 text-center text-xs text-slate-500">
                  اختر طلباً من القائمة لعرض تفاصيله وسجل المحادثة المتسلسل.
                </div>
              ) : (
                <div className="divide-y divide-slate-200 dark:divide-slate-800">
                  {/* Top Metadata & Controls */}
                  <div className="p-5 space-y-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                          <span className="font-mono tabular-nums font-black text-amber-700 dark:text-amber-400">
                            {selectedTicket.ticketNumber}
                          </span>
                          <span>·</span>
                          <span>{selectedTicket.categoryName}</span>
                          <span>·</span>
                          <span className={priorityTone(selectedTicket.priority)}>
                            {selectedTicket.priority}
                          </span>
                          <span>·</span>
                          <span className="font-mono tabular-nums">
                            {selectedTicket.createdAt.slice(0, 16).replace('T', ' ')}
                          </span>
                        </div>
                        <h3 className="text-base font-black text-slate-900 dark:text-white">
                          {selectedTicket.subject}
                        </h3>
                        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
                          <span>الحاج: <strong>{selectedTicket.pilgrimName}</strong></span>
                          <span>·</span>
                          <span className="font-mono tabular-nums">
                            ملف: {selectedTicket.pilgrimFileNumber}
                          </span>
                          {selectedTicket.pilgrimId && onOpenPilgrimJourneyFile && (
                            <button
                              type="button"
                              onClick={() => onOpenPilgrimJourneyFile(selectedTicket.pilgrimId!)}
                              className="text-amber-700 dark:text-amber-400 hover:underline font-bold inline-flex items-center gap-1 cursor-pointer"
                            >
                              <span>فتح ملف رحلة الحاج</span>
                              <ExternalLink className="w-3 h-3" />
                            </button>
                          )}
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() => setShowTransferForm((v) => !v)}
                        className="px-3 py-1.5 rounded-xl border border-slate-300 dark:border-slate-700 hover:border-amber-500 text-xs font-bold text-slate-700 dark:text-slate-200 flex items-center gap-1.5 cursor-pointer transition"
                      >
                        <ArrowLeftRight className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                        <span>تحويل لقسم آخر</span>
                      </button>
                    </div>

                    {/* SLA Banner (only when approved by admin) */}
                    {selectedSla?.hasApprovedSla && (
                      <div
                        className={`px-3.5 py-2.5 rounded-xl text-xs font-bold flex flex-wrap items-center justify-between gap-2 border ${
                          selectedSla.isOverdue
                            ? 'bg-red-50 dark:bg-red-500/10 border-red-200 dark:border-red-500/30 text-red-700 dark:text-red-300'
                            : 'bg-slate-50 dark:bg-slate-900/70 border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300'
                        }`}
                      >
                        <div className="flex items-center gap-2">
                          <Clock className="w-4 h-4 shrink-0" />
                          <span>
                            مستوى الخدمة المعتمد: استجابة خلال {selectedSla.responseTargetHours} س · حل خلال {selectedSla.resolutionTargetHours} س
                          </span>
                        </div>
                        {selectedSla.isOverdue && (
                          <span className="font-black">{selectedSla.overdueLabel}</span>
                        )}
                      </div>
                    )}

                    {/* Workflow Status & Assignment Controls */}
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                      <div className="space-y-1">
                        <label className="text-[11px] font-bold text-slate-500 dark:text-slate-400">
                          حالة الطلب
                        </label>
                        <select
                          value={selectedTicket.status}
                          onChange={(e) => handleStatusChange(e.target.value as CrmTicketStatus)}
                          className="w-full px-3 py-2 text-xs font-bold rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                        >
                          {CRM_STATUS_LIST.map((st) => (
                            <option key={st} value={st}>
                              {st}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="space-y-1">
                        <label className="text-[11px] font-bold text-slate-500 dark:text-slate-400">
                          القسم المختص الحالي
                        </label>
                        <div className="px-3 py-2 text-xs font-bold rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200">
                          {selectedTicket.department}
                        </div>
                      </div>

                      <div className="space-y-1">
                        <label className="text-[11px] font-bold text-slate-500 dark:text-slate-400">
                          الموظف المسؤول
                        </label>
                        <select
                          value={selectedTicket.assignedToName || ''}
                          onChange={(e) => handleAssigneeChange(e.target.value)}
                          className="w-full px-3 py-2 text-xs font-bold rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                        >
                          <option value="">غير مسند</option>
                          {activeStaff.map((s) => (
                            <option key={s.id} value={s.fullName || s.username}>
                              {s.fullName || s.username} ({s.role})
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>

                    {/* Transfer Form Panel */}
                    {showTransferForm && (
                      <form
                        onSubmit={handleTransfer}
                        className="p-4 rounded-xl bg-slate-50 dark:bg-[#070C18] border border-amber-400/50 space-y-3"
                      >
                        <div className="text-xs font-black text-amber-700 dark:text-amber-400 flex items-center gap-1.5">
                          <ArrowLeftRight className="w-4 h-4" />
                          <span>تحويل الطلب إلى القسم المختص (مع توثيق اسم المحوّل والسبب والتاريخ)</span>
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          <select
                            value={transferDept}
                            onChange={(e) => setTransferDept(e.target.value as CrmDepartment)}
                            className="px-3 py-2 text-xs font-bold rounded-xl bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                          >
                            {CRM_DEPARTMENTS_LIST.map((d) => (
                              <option key={d} value={d}>
                                {d}
                              </option>
                            ))}
                          </select>
                          <select
                            value={transferAssigneeName}
                            onChange={(e) => setTransferAssigneeName(e.target.value)}
                            className="px-3 py-2 text-xs font-bold rounded-xl bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                          >
                            <option value="">إسناد لموظف محدد (اختياري)</option>
                            {activeStaff.map((s) => (
                              <option key={s.id} value={s.fullName || s.username}>
                                {s.fullName || s.username} ({s.role})
                              </option>
                            ))}
                          </select>
                        </div>
                        <input
                          type="text"
                          value={transferReason}
                          onChange={(e) => setTransferReason(e.target.value)}
                          placeholder="سبب التحويل (مثال: متعلق بتعديل تذكرة الطيران / مراجعة دفعة مالية / تغيير غرفة)..."
                          required
                          className="w-full px-3 py-2 text-xs rounded-xl bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                        />
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => setShowTransferForm(false)}
                            className="px-3 py-1.5 text-xs font-bold text-slate-600 dark:text-slate-300 cursor-pointer"
                          >
                            إلغاء
                          </button>
                          <button
                            type="submit"
                            disabled={transferring}
                            className="px-4 py-1.5 rounded-xl bg-[#0B1221] dark:bg-amber-500 text-white dark:text-slate-950 text-xs font-black cursor-pointer disabled:opacity-50"
                          >
                            {transferring ? 'جاري التحويل...' : 'تأكيد التحويل'}
                          </button>
                        </div>
                      </form>
                    )}

                    {/* Transfer History Audit */}
                    {(selectedTicket.transferHistory || []).length > 0 && (
                      <div className="space-y-1.5 text-[11px] text-slate-600 dark:text-slate-400">
                        <div className="font-bold text-slate-700 dark:text-slate-300">سجل التحويلات:</div>
                        {selectedTicket.transferHistory.map((tr) => (
                          <div key={tr.id} className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono tabular-nums">{tr.transferredAt.slice(0, 16).replace('T', ' ')}</span>
                            <span>·</span>
                            <span>{tr.fromDepartment} ← {tr.toDepartment}</span>
                            <span>·</span>
                            <span>بواسطة {tr.transferredBy}</span>
                            <span>·</span>
                            <span>السبب: {tr.reason}</span>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Pilgrim Service Rating if submitted */}
                    {selectedTicket.serviceRating && (
                      <div className="px-3.5 py-2.5 rounded-xl bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-500/30 text-xs flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 font-bold text-amber-800 dark:text-amber-300">
                          <Star className="w-4 h-4 fill-amber-500 text-amber-500" />
                          <span>تقييم الحاج للخدمة: {selectedTicket.serviceRating} / 5</span>
                        </div>
                        {selectedTicket.serviceRatingComment && (
                          <span className="text-slate-700 dark:text-slate-300">
                            «{selectedTicket.serviceRatingComment}»
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Sequential Conversation Thread (Append-Only) */}
                  <div className="p-5 space-y-3 max-h-[360px] overflow-y-auto bg-slate-50/50 dark:bg-[#070C18]/60">
                    <div className="text-xs font-black text-slate-700 dark:text-slate-300 flex items-center gap-1.5">
                      <MessageSquare className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                      <span>سجل المحادثات والردود ({(selectedTicket.messages || []).length})</span>
                    </div>

                    {(selectedTicket.messages || []).map((msg) => (
                      <div
                        key={msg.id}
                        className={`p-3.5 rounded-xl border text-xs space-y-1.5 ${
                          msg.isInternalNote
                            ? 'bg-amber-50/70 dark:bg-amber-500/10 border-amber-300/70 dark:border-amber-500/30'
                            : msg.senderType === 'pilgrim'
                            ? 'bg-white dark:bg-[#0D1526] border-slate-200 dark:border-slate-800'
                            : msg.senderType === 'system'
                            ? 'bg-slate-100/80 dark:bg-slate-900/60 border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400'
                            : 'bg-[#0B1221] dark:bg-slate-900 text-white border-[#0B1221] dark:border-slate-700'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2 text-[11px] opacity-85">
                          <span className="font-bold">
                            {msg.senderName}
                            {msg.isInternalNote
                              ? ' — ملاحظة داخلية (لا تظهر للحاج)'
                              : msg.senderRole
                              ? ` · ${msg.senderRole}`
                              : ''}
                          </span>
                          <span className="font-mono tabular-nums">
                            {msg.createdAt.slice(0, 16).replace('T', ' ')}
                          </span>
                        </div>
                        <p className="leading-relaxed whitespace-pre-wrap">{msg.body}</p>
                        {msg.attachments && msg.attachments.length > 0 && (
                          <div className="flex flex-wrap gap-2 pt-1">
                            {msg.attachments.map((att) => (
                              <a
                                key={att.id}
                                href={att.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-1 underline font-bold text-[11px] text-amber-600 dark:text-amber-400"
                              >
                                <Paperclip className="w-3 h-3" />
                                <span>{att.name}</span>
                              </a>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>

                  {/* Reply Composer */}
                  <form onSubmit={handleSendReply} className="p-4 space-y-3">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-bold text-slate-700 dark:text-slate-300">
                        إضافة رد جديد (يحفظ جميع الردود السابقة دون استبدال)
                      </span>
                      <label className="inline-flex items-center gap-1.5 cursor-pointer text-slate-600 dark:text-slate-400">
                        <input
                          type="checkbox"
                          checked={isInternalNote}
                          onChange={(e) => setIsInternalNote(e.target.checked)}
                          className="accent-amber-500"
                        />
                        <span>ملاحظة داخلية للموظفين فقط</span>
                      </label>
                    </div>

                    <textarea
                      rows={3}
                      value={replyBody}
                      onChange={(e) => setReplyBody(e.target.value)}
                      placeholder={
                        isInternalNote
                          ? 'اكتب ملاحظة داخلية لفريق العمل...'
                          : 'اكتب الرد الذي سيظهر للحاج في بوابته...'
                      }
                      className="w-full px-3.5 py-2.5 text-xs rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white focus:outline-none focus:border-amber-500"
                    />

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <input
                        type="url"
                        value={replyAttachmentUrl}
                        onChange={(e) => setReplyAttachmentUrl(e.target.value)}
                        placeholder="رابط مرفق (https://...) اختياري"
                        dir="ltr"
                        className="px-3 py-2 text-xs rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                      />
                      <input
                        type="text"
                        value={replyAttachmentName}
                        onChange={(e) => setReplyAttachmentName(e.target.value)}
                        placeholder="وصف المرفق (مثال: تذكرة محدثة / إشعار السكن)"
                        className="px-3 py-2 text-xs rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                      />
                    </div>

                    <div className="flex items-center justify-end gap-2">
                      <button
                        type="submit"
                        disabled={submittingReply || !replyBody.trim()}
                        className="px-5 py-2 rounded-xl bg-[#D97706] hover:bg-[#B45309] dark:bg-amber-500 dark:hover:bg-amber-400 text-white dark:text-slate-950 text-xs font-black flex items-center gap-1.5 cursor-pointer disabled:opacity-50 transition"
                      >
                        <Send className="w-3.5 h-3.5" />
                        <span>{submittingReply ? 'جاري الإرسال...' : isInternalNote ? 'حفظ ملاحظة داخلية' : 'إرسال الرد للحاج'}</span>
                      </button>
                    </div>
                  </form>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ================= SUB-TAB 2: CRM REPORTS & ANALYTICS ================= */}
      {subTab === 'reports' && (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-base font-black text-slate-900 dark:text-white flex items-center gap-2">
                <BarChart3 className="w-5 h-5 text-amber-600 dark:text-amber-400" />
                <span>تقارير أداء خدمة العملاء وأسباب الشكاوى والأقسام</span>
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                إحصاءات فورية مستخرجة من السجلات الفعلية لطلبات الحجاج.
              </p>
            </div>
            <button
              type="button"
              onClick={handleExportCrmExcel}
              className="px-4 py-2 rounded-xl bg-[#0B1221] dark:bg-amber-500 text-white dark:text-slate-950 text-xs font-black flex items-center gap-1.5 cursor-pointer"
            >
              <Download className="w-4 h-4" />
              <span>تصدير التقرير Excel</span>
            </button>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            {/* Most Active Departments Chart */}
            <div className="bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-3">
              <h4 className="text-sm font-black text-slate-900 dark:text-white">
                الأقسام الأكثر استقبالاً للطلبات
              </h4>
              {metrics.byDepartment.length === 0 ? (
                <p className="text-xs text-slate-500 py-8 text-center">لا توجد بيانات كافية بعد.</p>
              ) : (
                <div className="h-64 w-full" dir="ltr">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={metrics.byDepartment} layout="vertical" margin={{ left: 10, right: 20 }}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#334155" opacity={0.2} />
                      <XAxis type="number" allowDecimals={false} tick={{ fontSize: 11 }} />
                      <YAxis dataKey="department" type="category" width={120} tick={{ fontSize: 11 }} />
                      <Tooltip />
                      <Bar dataKey="total" name="إجمالي الطلبات" fill="#D97706" radius={[0, 6, 6, 0]} />
                      <Bar dataKey="resolved" name="تم الحل" fill="#10B981" radius={[0, 6, 6, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              )}
            </div>

            {/* Complaint Reasons & Categories */}
            <div className="bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
              <h4 className="text-sm font-black text-slate-900 dark:text-white">
                تحليل أسباب الشكاوى وتصنيفات الطلبات
              </h4>
              {metrics.complaintReasons.length > 0 ? (
                <div className="space-y-2">
                  <div className="text-xs font-bold text-red-700 dark:text-red-400">
                    أبرز الشكاوى المسجلة:
                  </div>
                  {metrics.complaintReasons.slice(0, 6).map((c, idx) => (
                    <div
                      key={idx}
                      className="flex items-center justify-between gap-2 text-xs py-1.5 border-b border-slate-100 dark:border-slate-800"
                    >
                      <span className="text-slate-800 dark:text-slate-200 truncate">{c.reason}</span>
                      <span className="font-mono tabular-nums font-bold text-slate-600 dark:text-slate-400 shrink-0">
                        {c.count} ({c.percentage}%)
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-slate-500">لا توجد شكاوى مسجلة حتى الآن.</p>
              )}

              <div className="space-y-1.5 pt-2">
                <div className="text-xs font-bold text-slate-700 dark:text-slate-300">
                  التوزيع حسب نوع الطلب:
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {metrics.byCategory.slice(0, 8).map((cat) => (
                    <div
                      key={cat.categoryId}
                      className="flex items-center justify-between text-xs px-3 py-2 rounded-lg bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-800"
                    >
                      <span className="truncate">{cat.categoryName}</span>
                      <span className="font-mono tabular-nums font-bold text-amber-700 dark:text-amber-400">
                        {cat.total}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>

          {/* Agent Performance Table */}
          <div className="bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <h4 className="text-sm font-black text-slate-900 dark:text-white">
                أداء موظفي خدمة العملاء
              </h4>
              {metrics.slaComplianceRate !== null && (
                <span className="text-xs font-bold text-emerald-700 dark:text-emerald-400 font-mono tabular-nums">
                  الالتزام بـ SLA: {metrics.slaComplianceRate}%
                </span>
              )}
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-right">
                <thead className="bg-slate-50 dark:bg-[#070C18] text-slate-600 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                  <tr>
                    <th className="py-2.5 px-4 font-bold">الموظف</th>
                    <th className="py-2.5 px-4 font-bold">الطلبات المسندة</th>
                    <th className="py-2.5 px-4 font-bold">المحلولة</th>
                    <th className="py-2.5 px-4 font-bold">المتأخرة</th>
                    <th className="py-2.5 px-4 font-bold">متوسط تقييم الحجاج</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                  {metrics.byAgent.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="py-6 text-center text-slate-500">
                        لا توجد طلبات مسندة لموظفين بعد.
                      </td>
                    </tr>
                  ) : (
                    metrics.byAgent.map((ag) => (
                      <tr key={ag.agentName} className="hover:bg-slate-50 dark:hover:bg-slate-800/30">
                        <td className="py-2.5 px-4 font-bold text-slate-900 dark:text-white">
                          {ag.agentName}
                        </td>
                        <td className="py-2.5 px-4 font-mono tabular-nums">{ag.assignedCount}</td>
                        <td className="py-2.5 px-4 font-mono tabular-nums text-emerald-700 dark:text-emerald-400 font-bold">
                          {ag.resolvedCount}
                        </td>
                        <td className="py-2.5 px-4 font-mono tabular-nums text-red-600 dark:text-red-400">
                          {ag.overdueCount}
                        </td>
                        <td className="py-2.5 px-4 font-mono tabular-nums">
                          {ag.avgRating !== null ? `${ag.avgRating} / 5` : '—'}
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

      {/* ================= SUB-TAB 3: CATEGORIES & SLA SETTINGS ================= */}
      {subTab === 'settings' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          {/* Editable Request Categories */}
          <div className="bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
            <div className="space-y-1">
              <h4 className="text-sm font-black text-slate-900 dark:text-white flex items-center gap-2">
                <Settings className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                <span>تصنيفات الطلبات (قابلة للتعديل من الإدارة)</span>
              </h4>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                حدّد أنواع الطلبات الظاهرة للحجاج والموظفين والقسم الافتراضي الذي يوجّه إليه كل نوع تلقائياً.
              </p>
            </div>

            <div className="divide-y divide-slate-200 dark:divide-slate-800 max-h-80 overflow-y-auto border border-slate-200 dark:border-slate-800 rounded-xl">
              {config.categories.map((cat) => (
                <div key={cat.id} className="p-3 flex items-center justify-between gap-2 text-xs">
                  <div>
                    <div className="font-bold text-slate-900 dark:text-white">
                      {cat.name}{' '}
                      {cat.isComplaint && (
                        <span className="text-red-600 dark:text-red-400 text-[11px]">(شكوى)</span>
                      )}
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      التوجيه التلقائي: {cat.defaultDepartment}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={savingSettings}
                      onClick={() => {
                        const updated = config.categories.map((c) =>
                          c.id === cat.id ? { ...c, isActive: !c.isActive } : c
                        );
                        handleSaveSettings(
                          { ...config, categories: updated },
                          `تم ${cat.isActive ? 'تعطيل' : 'تفعيل'} تصنيف «${cat.name}».`
                        );
                      }}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-bold cursor-pointer ${
                        cat.isActive
                          ? 'bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-400'
                          : 'bg-slate-100 dark:bg-slate-800 text-slate-500'
                      }`}
                    >
                      {cat.isActive ? 'مفعّل' : 'موقوف'}
                    </button>
                  </div>
                </div>
              ))}
            </div>

            <form onSubmit={handleAddCategory} className="space-y-2.5 pt-2 border-t border-slate-200 dark:border-slate-800">
              <div className="text-xs font-bold text-slate-700 dark:text-slate-300">إضافة تصنيف جديد</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <input
                  type="text"
                  value={newCatName}
                  onChange={(e) => setNewCatName(e.target.value)}
                  placeholder="اسم التصنيف (مثال: طلب رعاية صحية)"
                  className="px-3 py-2 text-xs rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                />
                <select
                  value={newCatDept}
                  onChange={(e) => setNewCatDept(e.target.value as CrmDepartment)}
                  className="px-3 py-2 text-xs font-bold rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                >
                  {CRM_DEPARTMENTS_LIST.map((d) => (
                    <option key={d} value={d}>
                      {d}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex items-center justify-between gap-2">
                <label className="text-xs text-slate-600 dark:text-slate-400 flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={newCatIsComplaint}
                    onChange={(e) => setNewCatIsComplaint(e.target.checked)}
                    className="accent-amber-500"
                  />
                  <span>يصنّف ضمن الشكاوى في التقارير</span>
                </label>
                <button
                  type="submit"
                  disabled={savingSettings || !newCatName.trim()}
                  className="px-4 py-1.5 rounded-xl bg-[#0B1221] dark:bg-amber-500 text-white dark:text-slate-950 text-xs font-black cursor-pointer disabled:opacity-50"
                >
                  إضافة التصنيف
                </button>
              </div>
            </form>
          </div>

          {/* Admin-Approved SLA Configuration */}
          <div className="bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-1">
                <h4 className="text-sm font-black text-slate-900 dark:text-white flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                  <span>مستوى الخدمة المستهدف (SLA)</span>
                </h4>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  لا يلتزم النظام ولا يعرض أي مدة استجابة أو حل للحاج ما لم تحددها الإدارة وتعتمدها صراحةً هنا.
                </p>
              </div>
              <button
                type="button"
                disabled={savingSettings}
                onClick={() =>
                  handleSaveSettings(
                    { ...config, slaEnabled: !config.slaEnabled },
                    config.slaEnabled ? 'تم إيقاف تتبع مستوى الخدمة SLA.' : 'تم تفعيل تتبع مستوى الخدمة SLA.'
                  )
                }
                className={`px-3 py-1.5 rounded-xl text-xs font-black whitespace-nowrap cursor-pointer ${
                  config.slaEnabled
                    ? 'bg-emerald-600 text-white'
                    : 'bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
                }`}
              >
                {config.slaEnabled ? 'مفعّل ومعتمد' : 'غير مفعّل'}
              </button>
            </div>

            <div className="divide-y divide-slate-200 dark:divide-slate-800 border border-slate-200 dark:border-slate-800 rounded-xl max-h-56 overflow-y-auto">
              {config.slaRules.length === 0 ? (
                <div className="p-4 text-xs text-slate-500 text-center">
                  لم تعتمد الإدارة أي أوقات استجابة مستهدفة بعد.
                </div>
              ) : (
                config.slaRules.map((rule) => {
                  const catName =
                    rule.categoryId === 'all'
                      ? 'جميع الأنواع'
                      : config.categories.find((c) => c.id === rule.categoryId)?.name || rule.categoryId;
                  return (
                    <div key={rule.id} className="p-3 flex items-center justify-between gap-2 text-xs">
                      <div>
                        <div className="font-bold text-slate-900 dark:text-white">
                          {catName} · أولوية {rule.priority}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                          الاستجابة: {rule.responseTargetHours} ساعة · الحل: {rule.resolutionTargetHours} ساعة
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          handleSaveSettings(
                            { ...config, slaRules: config.slaRules.filter((r) => r.id !== rule.id) },
                            'تم حذف قاعدة مستوى الخدمة.'
                          )
                        }
                        className="text-red-600 dark:text-red-400 text-xs font-bold cursor-pointer"
                      >
                        حذف
                      </button>
                    </div>
                  );
                })
              )}
            </div>

            <form onSubmit={handleAddSlaRule} className="space-y-3 pt-2 border-t border-slate-200 dark:border-slate-800">
              <div className="text-xs font-bold text-slate-700 dark:text-slate-300">
                اعتماد مدة مستهدفة لنوع طلب وأولوية:
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <select
                  value={slaCategoryDraft}
                  onChange={(e) => setSlaCategoryDraft(e.target.value)}
                  className="px-3 py-2 text-xs font-bold rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                >
                  <option value="all">جميع أنواع الطلبات</option>
                  {config.categories.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
                <select
                  value={slaPriorityDraft}
                  onChange={(e) => setSlaPriorityDraft(e.target.value as CrmTicketPriority)}
                  className="px-3 py-2 text-xs font-bold rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                >
                  {CRM_PRIORITY_LIST.map((p) => (
                    <option key={p} value={p}>
                      أولوية: {p}
                    </option>
                  ))}
                </select>
                <div className="space-y-1">
                  <label className="text-[11px] text-slate-500">هدف الاستجابة الأولى (ساعة)</label>
                  <input
                    type="number"
                    min={1}
                    max={720}
                    value={slaResponseHoursDraft}
                    onChange={(e) => setSlaResponseHoursDraft(Number(e.target.value))}
                    className="w-full px-3 py-2 text-xs font-mono rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-[11px] text-slate-500">هدف الحل الكامل (ساعة)</label>
                  <input
                    type="number"
                    min={1}
                    max={720}
                    value={slaResolutionHoursDraft}
                    onChange={(e) => setSlaResolutionHoursDraft(Number(e.target.value))}
                    className="w-full px-3 py-2 text-xs font-mono rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                  />
                </div>
              </div>
              <button
                type="submit"
                disabled={savingSettings}
                className="w-full py-2 rounded-xl bg-[#D97706] hover:bg-[#B45309] dark:bg-amber-500 dark:hover:bg-amber-400 text-white dark:text-slate-950 text-xs font-black cursor-pointer"
              >
                اعتماد وحفظ قاعدة مستوى الخدمة
              </button>
            </form>
          </div>
        </div>
      )}

      {/* ================= CREATE NEW TICKET MODAL ================= */}
      {showNewTicketModal && (
        <div className="fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-2xl max-w-xl w-full max-h-[90vh] overflow-y-auto p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
              <h3 className="text-base font-black text-slate-900 dark:text-white">
                إنشاء طلب خدمة جديد
              </h3>
              <button
                type="button"
                onClick={() => setShowNewTicketModal(false)}
                className="text-slate-400 hover:text-slate-700 dark:hover:text-white cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleCreateTicket} className="space-y-3.5 text-xs">
              <div className="space-y-1">
                <label className="font-bold text-slate-700 dark:text-slate-300">
                  ربط بملف الحاج (رقم الهوية / رقم الملف / الاسم)
                </label>
                <input
                  type="text"
                  value={newPilgrimSearch}
                  onChange={(e) => setNewPilgrimSearch(e.target.value)}
                  placeholder="أدخل رقم الهوية أو رقم الملف للربط التلقائي..."
                  className="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                />
                {matchedPilgrimForCreate ? (
                  <div className="text-[11px] font-bold text-emerald-700 dark:text-emerald-400 flex items-center gap-1.5 pt-0.5">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>
                      تم الربط التلقائي: {resolvePilgrimFullName(matchedPilgrimForCreate)} (ملف:{' '}
                      {resolvePilgrimFileNumber(matchedPilgrimForCreate)})
                    </span>
                  </div>
                ) : newPilgrimSearch.trim() ? (
                  <div className="text-[11px] text-amber-700 dark:text-amber-400">
                    لم يتم العثور على حاج مطابق؛ سيتم تسجيل الطلب باسم المدخل.
                  </div>
                ) : null}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label className="font-bold text-slate-700 dark:text-slate-300">نوع الطلب</label>
                  <select
                    value={newCategoryId}
                    onChange={(e) => {
                      setNewCategoryId(e.target.value);
                      const c = config.categories.find((x) => x.id === e.target.value);
                      if (c) setNewDepartment(c.defaultDepartment);
                    }}
                    className="w-full px-3 py-2.5 font-bold rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                  >
                    {config.categories
                      .filter((c) => c.isActive)
                      .map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                  </select>
                </div>

                <div className="space-y-1">
                  <label className="font-bold text-slate-700 dark:text-slate-300">الأولوية</label>
                  <select
                    value={newPriority}
                    onChange={(e) => setNewPriority(e.target.value as CrmTicketPriority)}
                    className="w-full px-3 py-2.5 font-bold rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                  >
                    {CRM_PRIORITY_LIST.map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1">
                  <label className="font-bold text-slate-700 dark:text-slate-300">القسم المختص</label>
                  <select
                    value={newDepartment}
                    onChange={(e) => setNewDepartment(e.target.value as CrmDepartment)}
                    className="w-full px-3 py-2.5 font-bold rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                  >
                    {CRM_DEPARTMENTS_LIST.map((d) => (
                      <option key={d} value={d}>
                        {d}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1">
                  <label className="font-bold text-slate-700 dark:text-slate-300">الموظف المسؤول</label>
                  <select
                    value={newAssigneeName}
                    onChange={(e) => setNewAssigneeName(e.target.value)}
                    className="w-full px-3 py-2.5 font-bold rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                  >
                    <option value="">غير مسند</option>
                    {activeStaff.map((s) => (
                      <option key={s.id} value={s.fullName || s.username}>
                        {s.fullName || s.username}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="space-y-1">
                <label className="font-bold text-slate-700 dark:text-slate-300">عنوان الطلب *</label>
                <input
                  type="text"
                  required
                  value={newSubject}
                  onChange={(e) => setNewSubject(e.target.value)}
                  placeholder="ملخص واضح للاستفسار أو الطلب..."
                  className="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                />
              </div>

              <div className="space-y-1">
                <label className="font-bold text-slate-700 dark:text-slate-300">وصف الطلب *</label>
                <textarea
                  rows={4}
                  required
                  value={newDescription}
                  onChange={(e) => setNewDescription(e.target.value)}
                  placeholder="اكتب كافة التفاصيل والملاحظات المطلوبة للمعالجة..."
                  className="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                />
              </div>

              <div className="space-y-1">
                <label className="font-bold text-slate-700 dark:text-slate-300">
                  رابط مرفق (اختياري — https://...)
                </label>
                <input
                  type="url"
                  dir="ltr"
                  value={newAttachmentUrl}
                  onChange={(e) => setNewAttachmentUrl(e.target.value)}
                  placeholder="https://..."
                  className="w-full px-3.5 py-2 rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowNewTicketModal(false)}
                  className="px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-700 font-bold text-slate-700 dark:text-slate-300 cursor-pointer"
                >
                  إلغاء
                </button>
                <button
                  type="submit"
                  disabled={creatingTicket}
                  className="px-5 py-2 rounded-xl bg-[#D97706] hover:bg-[#B45309] dark:bg-amber-500 dark:hover:bg-amber-400 text-white dark:text-slate-950 font-black cursor-pointer disabled:opacity-50"
                >
                  {creatingTicket ? 'جاري الإنشاء...' : 'حفظ وإصدار رقم الطلب'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
