import React, { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Clock,
  Headphones,
  Lock,
  MessageSquare,
  Paperclip,
  Plus,
  Send,
  Star,
  Upload,
} from 'lucide-react';
import type { CampaignSettings, Pilgrim } from '../../types';
import type { CrmSettingsConfig, CrmTicket, CrmTicketAttachment } from '../../types/crm';
import {
  buildNewCrmTicket,
  createDefaultCrmConfig,
  isSafeAttachmentUrl,
} from '../../utils/crmEngine';
import {
  createCrmTicket,
  fetchCrmConfig,
  rateCrmTicketByPilgrim,
  replyToCrmTicket,
  subscribeToPilgrimOwnTickets,
} from '../../lib/crmDb';
import { resolvePilgrimFullName } from '../../utils/pilgrimJourneyEngine';
import { uploadMediaAsReference } from '../../utils/announcementMedia';

interface PilgrimMyRequestsSectionProps {
  pilgrim: Pilgrim;
  campaignSettings?: CampaignSettings;
}

export const PilgrimMyRequestsSection: React.FC<PilgrimMyRequestsSectionProps> = ({
  pilgrim,
  campaignSettings,
}) => {
  const [tickets, setTickets] = useState<CrmTicket[]>([]);
  const [config, setConfig] = useState<CrmSettingsConfig>(() => createDefaultCrmConfig());
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showCreateForm, setShowCreateForm] = useState(false);

  // Create form state
  const [categoryId, setCategoryId] = useState('cat_general');
  const [subject, setSubject] = useState('');
  const [description, setDescription] = useState('');
  const [attachmentUrl, setAttachmentUrl] = useState('');
  const [attachmentName, setAttachmentName] = useState('');
  const [uploadingFile, setUploadingFile] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [banner, setBanner] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Follow-up reply state
  const [replyText, setReplyText] = useState('');
  const [sendingReply, setSendingReply] = useState(false);

  // Rating state
  const [ratingVal, setRatingVal] = useState(5);
  const [ratingComment, setRatingComment] = useState('');
  const [savingRating, setSavingRating] = useState(false);

  const pilgrimFullName = useMemo(() => resolvePilgrimFullName(pilgrim), [pilgrim]);
  const activeCategories = useMemo(
    () => config.categories.filter((c) => c.isActive),
    [config.categories]
  );

  useEffect(() => {
    let mounted = true;
    fetchCrmConfig()
      .then((cfg) => {
        if (!mounted) return;
        setConfig(cfg);
        const firstActive = cfg.categories.find((c) => c.isActive);
        if (firstActive) setCategoryId(firstActive.id);
      })
      .catch(() => {});

    // Strictly isolated subscription: queries ONLY this pilgrim's tickets
    const unsub = subscribeToPilgrimOwnTickets(
      pilgrim,
      (ownRows) => {
        if (!mounted) return;
        setTickets(ownRows);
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
  }, [pilgrim.id, pilgrim.nationalId]);

  const selectedTicket = useMemo(
    () => tickets.find((t) => t.id === selectedId) || tickets[0] || null,
    [tickets, selectedId]
  );

  const notify = (type: 'success' | 'error', text: string) => {
    setBanner({ type, text });
    window.setTimeout(() => setBanner(null), 5000);
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      notify('error', 'للمستندات غير المصورة يمكنك لصق رابط المستند الآمن (https://) مباشرة.');
      return;
    }
    setUploadingFile(true);
    try {
      const uploaded = await uploadMediaAsReference(
        file,
        'image',
        undefined,
        campaignSettings?.cloudinaryConfig,
        `crm_ticket_${pilgrim.nationalId}`,
        undefined,
        {
          scope: 'crm_attachments',
          pilgrimCredentials: {
            nationalId: pilgrim.nationalId.trim(),
            registrationReference: pilgrim.registrationReference.trim(),
          },
        }
      );
      if (uploaded?.refUrl && isSafeAttachmentUrl(uploaded.refUrl)) {
        setAttachmentUrl(uploaded.refUrl);
        setAttachmentName(file.name);
        notify('success', `تم إرفاق الملف «${file.name}» بنجاح.`);
      } else {
        notify('error', 'تعذر رفع الملف، يرجى المحاولة مرة أخرى أو لصق رابط https://.');
      }
    } catch {
      notify('error', 'تعذر رفع المستند حالياً؛ يمكنك لصق رابط المستند (https://) بدلاً من ذلك.');
    } finally {
      setUploadingFile(false);
    }
  };

  const handleSubmitTicket = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!subject.trim() || !description.trim()) {
      notify('error', 'يرجى كتابة موضوع الطلب وتفاصيله.');
      return;
    }
    if (attachmentUrl.trim() && !isSafeAttachmentUrl(attachmentUrl)) {
      notify('error', 'رابط المرفق يجب أن يبدأ بـ https://');
      return;
    }

    const cat = activeCategories.find((c) => c.id === categoryId) || activeCategories[0];
    if (!cat) return;

    setSubmitting(true);
    try {
      const attachments: CrmTicketAttachment[] = attachmentUrl.trim()
        ? [
            {
              id: `att_${Date.now()}`,
              name: attachmentName.trim() || 'مستند مرفق من الحاج',
              url: attachmentUrl.trim(),
              uploadedBy: pilgrimFullName,
              uploadedAt: new Date().toISOString(),
            },
          ]
        : [];

      const created = buildNewCrmTicket({
        pilgrim,
        category: cat,
        subject,
        description,
        priority: cat.isComplaint ? 'مرتفع' : 'متوسط',
        attachments,
        createdByType: 'pilgrim',
        createdByName: pilgrimFullName,
        existingTickets: tickets,
        config,
      });

      const savedTicket = await createCrmTicket(created, {
        nationalId: pilgrim.nationalId,
        registrationReference: pilgrim.registrationReference,
      });
      setTickets((prev) => [savedTicket, ...prev.filter((t) => t.id !== savedTicket.id)]);
      setSelectedId(savedTicket.id);
      setShowCreateForm(false);
      setSubject('');
      setDescription('');
      setAttachmentUrl('');
      setAttachmentName('');
      notify(
        'success',
        `تم استلام طلبك بنجاح! رقم المتابعة الخاص بك هو: ${savedTicket.ticketNumber}`
      );
    } catch (err: any) {
      notify('error', err?.message || 'تعذر إرسال الطلب، يرجى المحاولة مجدداً.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSendFollowUp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedTicket || !replyText.trim()) return;
    setSendingReply(true);
    try {
      const updated = await replyToCrmTicket(
        selectedTicket,
        {
          senderType: 'pilgrim',
          senderName: pilgrimFullName,
          senderRole: 'الحاج',
          body: replyText,
          isInternalNote: false,
        },
        {
          nationalId: pilgrim.nationalId,
          registrationReference: pilgrim.registrationReference,
        }
      );
      setTickets((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
      setReplyText('');
      notify('success', 'تم إضافة توضيحك إلى سجل الطلب بنجاح.');
    } catch (err: any) {
      notify('error', err?.message || 'تعذر إرسال التوضيح.');
    } finally {
      setSendingReply(false);
    }
  };

  const handleSubmitRating = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedTicket) return;
    setSavingRating(true);
    try {
      const updated = await rateCrmTicketByPilgrim(selectedTicket, ratingVal, ratingComment, {
        id: pilgrim.id,
        nationalId: pilgrim.nationalId,
        registrationReference: pilgrim.registrationReference,
      });
      setTickets((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
      setRatingComment('');
      notify('success', 'شكراً لك! تم حفظ تقييمك لجودة الخدمة.');
    } catch (err: any) {
      notify('error', err?.message || 'تعذر حفظ التقييم.');
    } finally {
      setSavingRating(false);
    }
  };

  return (
    <div className="space-y-6 text-right" dir="rtl">
      {/* Header */}
      <div className="bg-white dark:bg-[#090F1E] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="space-y-1">
          <h4 className="text-base font-black text-[#0B1221] dark:text-amber-400 flex items-center gap-2">
            <Headphones className="w-5 h-5 text-amber-600 dark:text-amber-400" />
            <span>طلباتي ومساعدتي</span>
          </h4>
          <p className="text-xs text-slate-600 dark:text-slate-400 flex items-center gap-1.5">
            <Lock className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span>
              جميع طلباتك مرتبطة بملفك الشخصي بسرية تامة ولا يمكن لأي حاج آخر الاطلاع عليها.
            </span>
          </p>
        </div>

        <button
          type="button"
          onClick={() => setShowCreateForm((v) => !v)}
          className="px-4 py-2.5 rounded-xl bg-[#D97706] hover:bg-[#B45309] dark:bg-amber-500 dark:hover:bg-amber-400 text-white dark:text-slate-950 text-xs font-black flex items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer transition"
        >
          <Plus className="w-4 h-4" />
          <span>{showCreateForm ? 'إخفاء نموذج الطلب' : 'تقديم طلب جديد'}</span>
        </button>
      </div>

      {banner && (
        <div
          className={`p-3.5 rounded-xl border text-xs font-bold ${
            banner.type === 'success'
              ? 'bg-emerald-50 dark:bg-emerald-500/10 border-emerald-200 dark:border-emerald-500/30 text-emerald-800 dark:text-emerald-300'
              : 'bg-red-50 dark:bg-red-500/10 border-red-200 dark:border-red-500/30 text-red-700 dark:text-red-300'
          }`}
        >
          {banner.text}
        </div>
      )}

      {/* Create Ticket Form */}
      {showCreateForm && (
        <form
          onSubmit={handleSubmitTicket}
          className="bg-white dark:bg-[#090F1E] border border-amber-400/50 rounded-2xl p-5 space-y-4 text-xs"
        >
          <div className="font-black text-sm text-slate-900 dark:text-white">
            تقديم استفسار أو طلب مساعدة جديد
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <label className="font-bold text-slate-700 dark:text-slate-300">نوع الطلب *</label>
              <select
                value={categoryId}
                onChange={(e) => setCategoryId(e.target.value)}
                className="w-full px-3 py-2.5 font-bold rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              >
                {activeCategories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1">
              <label className="font-bold text-slate-700 dark:text-slate-300">موضوع الطلب *</label>
              <input
                type="text"
                required
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                placeholder="مثال: استفسار عن موعد التجمع أو تعديل بيانات..."
                className="w-full px-3 py-2.5 rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              />
            </div>
          </div>

          <div className="space-y-1">
            <label className="font-bold text-slate-700 dark:text-slate-300">التفاصيل *</label>
            <textarea
              rows={4}
              required
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="اشرح طلبك أو استفسارك بوضوح ليتمكن الفريق المختص من خدمتك..."
              className="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
            />
          </div>

          {/* Optional Attachment */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
            <div className="space-y-1">
              <label className="font-bold text-slate-700 dark:text-slate-300">
                إرفاق مستند (اختياري)
              </label>
              <label className="flex items-center justify-center gap-2 px-3 py-2.5 rounded-xl border border-dashed border-slate-300 dark:border-slate-700 hover:border-amber-500 cursor-pointer text-slate-700 dark:text-slate-300 font-bold">
                <Upload className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                <span>{uploadingFile ? 'جاري رفع المستند...' : attachmentName || 'اختر صورة أو مستند PDF'}</span>
                <input
                  type="file"
                  accept="image/*,.pdf"
                  onChange={handleFileUpload}
                  className="hidden"
                />
              </label>
            </div>
            <div className="space-y-1">
              <label className="font-bold text-slate-700 dark:text-slate-300">
                أو رابط مستند مباشر (اختياري)
              </label>
              <input
                type="url"
                dir="ltr"
                value={attachmentUrl}
                onChange={(e) => setAttachmentUrl(e.target.value)}
                placeholder="https://..."
                className="w-full px-3 py-2.5 rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              />
            </div>
          </div>

          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowCreateForm(false)}
              className="px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-700 font-bold cursor-pointer"
            >
              إلغاء
            </button>
            <button
              type="submit"
              disabled={submitting || uploadingFile}
              className="px-5 py-2 rounded-xl bg-[#D97706] hover:bg-[#B45309] dark:bg-amber-500 dark:hover:bg-amber-400 text-white dark:text-slate-950 font-black cursor-pointer disabled:opacity-50"
            >
              {submitting ? 'جاري الإرسال...' : 'إرسال الطلب والحصول على رقم المتابعة'}
            </button>
          </div>
        </form>
      )}

      {/* Pilgrim Own Tickets & Thread */}
      {loading ? (
        <div className="p-8 text-center text-xs text-slate-500">جاري تحميل طلباتك...</div>
      ) : tickets.length === 0 ? (
        <div className="bg-white dark:bg-[#090F1E] border border-slate-200 dark:border-slate-800 rounded-2xl p-8 text-center space-y-3">
          <MessageSquare className="w-8 h-8 text-amber-600 dark:text-amber-400 mx-auto" />
          <div className="text-sm font-black text-slate-900 dark:text-white">
            لا توجد طلبات مسجلة حالياً
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
            يمكنك في أي وقت تقديم استفسار حول الحجز أو السكن أو النقل أو التذاكر، ومتابعة رد الإدارة برقم طلب مخصص.
          </p>
          <button
            type="button"
            onClick={() => setShowCreateForm(true)}
            className="px-4 py-2 rounded-xl bg-amber-500 text-slate-950 text-xs font-black cursor-pointer"
          >
            تقديم أول طلب الآن
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
          {/* Own Tickets List */}
          <div className="lg:col-span-5 bg-white dark:bg-[#090F1E] border border-slate-200 dark:border-slate-800 rounded-2xl divide-y divide-slate-200 dark:divide-slate-800 overflow-hidden">
            {tickets.map((t) => {
              const active = selectedTicket?.id === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setSelectedId(t.id)}
                  className={`w-full text-right p-4 transition cursor-pointer space-y-1 ${
                    active
                      ? 'bg-amber-50 dark:bg-amber-500/10'
                      : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-mono tabular-nums font-black text-amber-700 dark:text-amber-400">
                      {t.ticketNumber}
                    </span>
                    <span className="font-bold text-slate-700 dark:text-slate-300">{t.status}</span>
                  </div>
                  <div className="text-sm font-bold text-slate-900 dark:text-white line-clamp-1">
                    {t.subject}
                  </div>
                  <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
                    <span>{t.categoryName}</span>
                    <span className="font-mono tabular-nums">{t.createdAt.slice(0, 10)}</span>
                  </div>
                </button>
              );
            })}
          </div>

          {/* Selected Ticket Details & Public Replies */}
          {selectedTicket && (
            <div className="lg:col-span-7 bg-white dark:bg-[#090F1E] border border-slate-200 dark:border-slate-800 rounded-2xl overflow-hidden divide-y divide-slate-200 dark:divide-slate-800">
              <div className="p-5 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-mono tabular-nums font-black text-amber-700 dark:text-amber-400">
                    رقم الطلب: {selectedTicket.ticketNumber}
                  </span>
                  <span className="font-bold text-emerald-700 dark:text-emerald-400">
                    الحالة: {selectedTicket.status}
                  </span>
                </div>
                <h5 className="text-sm font-black text-slate-900 dark:text-white">
                  {selectedTicket.subject}
                </h5>
                <div className="text-[11px] text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-2">
                  <span>النوع: {selectedTicket.categoryName}</span>
                  <span>·</span>
                  <span>القسم المتابع: {selectedTicket.department}</span>
                  {selectedTicket.slaPolicyApproved && selectedTicket.slaResponseTargetHours && (
                    <>
                      <span>·</span>
                      <span className="inline-flex items-center gap-1 text-slate-700 dark:text-slate-300">
                        <Clock className="w-3 h-3" />
                        <span>الاستجابة المعتمدة: خلال {selectedTicket.slaResponseTargetHours} ساعة</span>
                      </span>
                    </>
                  )}
                </div>
              </div>

              {/* Conversation Thread (public messages only) */}
              <div className="p-5 space-y-3 max-h-80 overflow-y-auto bg-slate-50/50 dark:bg-[#070C18]/60">
                {(selectedTicket.messages || []).map((m) => (
                  <div
                    key={m.id}
                    className={`p-3.5 rounded-xl border text-xs space-y-1 ${
                      m.senderType === 'pilgrim'
                        ? 'bg-amber-50/70 dark:bg-amber-500/10 border-amber-200 dark:border-amber-500/30'
                        : m.senderType === 'system'
                        ? 'bg-slate-100 dark:bg-slate-900/70 border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400'
                        : 'bg-white dark:bg-[#0D1526] border-slate-200 dark:border-slate-700'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
                      <span className="font-bold text-slate-800 dark:text-slate-200">
                        {m.senderType === 'pilgrim' ? 'أنت' : m.senderName}
                      </span>
                      <span className="font-mono tabular-nums">
                        {m.createdAt.slice(0, 16).replace('T', ' ')}
                      </span>
                    </div>
                    <p className="text-slate-900 dark:text-slate-100 leading-relaxed whitespace-pre-wrap">
                      {m.body}
                    </p>
                    {m.attachments && m.attachments.length > 0 && (
                      <div className="flex flex-wrap gap-2 pt-1">
                        {m.attachments.map((att) => (
                          <a
                            key={att.id}
                            href={att.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 text-[11px] font-bold text-amber-700 dark:text-amber-400 underline"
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

              {/* Follow-up Reply OR Rating when resolved */}
              {selectedTicket.status !== 'مغلق' && (
                <form onSubmit={handleSendFollowUp} className="p-4 space-y-2.5">
                  <textarea
                    rows={2}
                    value={replyText}
                    onChange={(e) => setReplyText(e.target.value)}
                    placeholder="أضف رداً أو توضيحاً إضافياً على طلبك..."
                    className="w-full px-3.5 py-2.5 text-xs rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                  />
                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={sendingReply || !replyText.trim()}
                      className="px-4 py-2 rounded-xl bg-[#0B1221] dark:bg-amber-500 text-white dark:text-slate-950 text-xs font-black flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                    >
                      <Send className="w-3.5 h-3.5" />
                      <span>{sendingReply ? 'جاري الإرسال...' : 'إرسال الرد'}</span>
                    </button>
                  </div>
                </form>
              )}

              {/* Service Rating Box once resolved or closed */}
              {(selectedTicket.status === 'تم الحل' || selectedTicket.status === 'مغلق') && (
                <div className="p-4 bg-amber-50/50 dark:bg-amber-500/5">
                  {selectedTicket.serviceRating ? (
                    <div className="flex items-center gap-2 text-xs font-bold text-emerald-700 dark:text-emerald-400">
                      <CheckCircle2 className="w-4 h-4" />
                      <span>تم تقييم الخدمة ({selectedTicket.serviceRating}/5) — شكراً لملاحظتك.</span>
                    </div>
                  ) : (
                    <form onSubmit={handleSubmitRating} className="space-y-2.5 text-xs">
                      <div className="font-bold text-slate-900 dark:text-white">
                        كيف تقيّم سرعة وجودة معالجة طلبك؟
                      </div>
                      <div className="flex items-center gap-1.5">
                        {[1, 2, 3, 4, 5].map((star) => (
                          <button
                            key={star}
                            type="button"
                            onClick={() => setRatingVal(star)}
                            className="p-1 cursor-pointer"
                            aria-label={`تقييم ${star} من 5`}
                          >
                            <Star
                              className={`w-5 h-5 ${
                                star <= ratingVal
                                  ? 'fill-amber-500 text-amber-500'
                                  : 'text-slate-300 dark:text-slate-600'
                              }`}
                            />
                          </button>
                        ))}
                      </div>
                      <input
                        type="text"
                        value={ratingComment}
                        onChange={(e) => setRatingComment(e.target.value)}
                        placeholder="ملاحظة اختيارية حول الخدمة..."
                        className="w-full px-3 py-2 rounded-xl bg-white dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                      />
                      <button
                        type="submit"
                        disabled={savingRating}
                        className="px-4 py-1.5 rounded-xl bg-amber-500 text-slate-950 font-black cursor-pointer"
                      >
                        {savingRating ? 'جاري الحفظ...' : 'إرسال التقييم'}
                      </button>
                    </form>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
