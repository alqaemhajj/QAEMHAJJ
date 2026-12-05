import React, { useMemo, useState } from 'react';
import {
  Bell,
  CheckCheck,
  CheckCircle2,
  Clock,
  History,
  Smartphone,
} from 'lucide-react';
import type { Pilgrim, PilgrimNotification } from '../../types';
import type {
  PilgrimNotificationEventType,
  PilgrimUpdateFeedItem,
} from '../../types/pilgrimPortalExperience';
import { NOTIFICATION_EVENT_LABELS } from '../../types/pilgrimPortalExperience';
import { inferEventTypeFromText } from '../../utils/pilgrimPortalEngine';
import {
  requestBrowserPushPermission,
  triggerBrowserNotification,
} from '../../lib/notifications';
import { resolveApiUrl } from '../../lib/apiClient';

interface PilgrimPortalNotificationsPanelProps {
  pilgrim: Pilgrim;
  notifications: PilgrimNotification[];
  updatesFeed: PilgrimUpdateFeedItem[];
  onNotificationsRead?: (inboxIds: string[], readAt: string) => void;
}

function formatArabicDateTime(iso: string): string {
  const ts = Date.parse(iso || '');
  if (!Number.isFinite(ts)) return iso || '—';
  const d = new Date(ts);
  const datePart = d.toLocaleDateString('ar-SA', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
  const timePart = d.toLocaleTimeString('ar-SA', {
    hour: '2-digit',
    minute: '2-digit',
  });
  return `${datePart} · ${timePart}`;
}

export const PilgrimPortalNotificationsPanel: React.FC<
  PilgrimPortalNotificationsPanelProps
> = ({ pilgrim, notifications, updatesFeed, onNotificationsRead }) => {
  const [filterMode, setFilterMode] = useState<'all' | 'unread'>('all');
  const [markingAll, setMarkingAll] = useState(false);
  const [pushEnabled, setPushEnabled] = useState<boolean>(
    Boolean(pilgrim.pushNotificationsEnabled)
  );
  const [pushFeedback, setPushFeedback] = useState<string | null>(null);

  const unreadCount = useMemo(
    () => notifications.filter((n) => !n.isRead).length,
    [notifications]
  );

  const displayedNotifications = useMemo(() => {
    if (filterMode === 'unread') return notifications.filter((n) => !n.isRead);
    return notifications;
  }, [notifications, filterMode]);

  const markSingleReadViaApi = async (notif: PilgrimNotification) => {
    if (!pilgrim.nationalId || !pilgrim.registrationReference) return;
    try {
      const resp = await fetch(resolveApiUrl('/api/pilgrim/portal/notifications/read'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Pilgrim-National-Id': pilgrim.nationalId.trim(),
          'X-Pilgrim-Reference': pilgrim.registrationReference.trim(),
        },
        body: JSON.stringify({ inboxId: notif.id }),
      });
      if (resp.ok) {
        const json = (await resp.json().catch(() => ({}))) as { readAt?: string };
        onNotificationsRead?.([notif.id], json.readAt || new Date().toISOString());
      }
    } catch {
      // Non-blocking UI feedback
    }
  };

  const handleMarkSingleRead = async (notif: PilgrimNotification) => {
    if (notif.isRead) return;
    await markSingleReadViaApi(notif);
  };

  const handleMarkAllRead = async () => {
    const unread = notifications.filter((n) => !n.isRead);
    if (unread.length === 0 || markingAll) return;
    if (!pilgrim.nationalId || !pilgrim.registrationReference) return;
    setMarkingAll(true);
    try {
      const resp = await fetch(resolveApiUrl('/api/pilgrim/portal/notifications/read-all'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Pilgrim-National-Id': pilgrim.nationalId.trim(),
          'X-Pilgrim-Reference': pilgrim.registrationReference.trim(),
        },
        body: JSON.stringify({}),
      });
      if (resp.ok) {
        const json = (await resp.json().catch(() => ({}))) as { readAt?: string };
        onNotificationsRead?.(
          unread.map((u) => u.id),
          json.readAt || new Date().toISOString()
        );
      }
    } catch {
      // Non-blocking
    } finally {
      setMarkingAll(false);
    }
  };

  const handleEnableBrowserPush = async () => {
    const permission = await requestBrowserPushPermission();
    if (permission === 'granted') {
      setPushEnabled(true);
      setPushFeedback('تم تفعيل إشعارات المتصفح لهذا الجهاز بنجاح.');
      if (pilgrim.nationalId && pilgrim.registrationReference) {
        fetch(resolveApiUrl('/api/pilgrim/portal/self-update'), {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'X-Pilgrim-National-Id': pilgrim.nationalId.trim(),
            'X-Pilgrim-Reference': pilgrim.registrationReference.trim(),
          },
          body: JSON.stringify({ patch: { pushNotificationsEnabled: true } }),
        }).catch(() => {});
      }
      triggerBrowserNotification(
        'رحلتي مع قافلة القائم',
        'ستصلك تنبيهات فورية عند تحديث الحجز أو الرحلة أو السكن أو مواعيد التجمع.'
      );
    } else {
      setPushFeedback('لم يتم السماح بإذن الإشعارات في المتصفح.');
    }
    setTimeout(() => setPushFeedback(null), 4000);
  };

  return (
    <div className="space-y-6 text-right" dir="rtl">
      {/* Notifications Center Card */}
      <section className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-3xl p-5 sm:p-6 space-y-5 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-4">
          <div>
            <h3 className="text-base sm:text-lg font-black text-slate-900 dark:text-white flex items-center gap-2">
              <Bell className="w-5 h-5 text-amber-600 dark:text-amber-400" />
              <span>مركز الإشعارات والتنبيهات الآلية</span>
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              سجل خاص بك فقط لإشعارات اعتماد الحجز، التذكرة، الطيران، الحافلة، السكن، مواعيد التجمع، والرد على طلباتك.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {unreadCount > 0 && (
              <button
                type="button"
                onClick={handleMarkAllRead}
                disabled={markingAll}
                className="min-h-[42px] px-3.5 py-2 rounded-xl bg-amber-50 dark:bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-300 dark:border-amber-500/35 text-xs font-black flex items-center gap-1.5 cursor-pointer transition disabled:opacity-50"
              >
                <CheckCheck className="w-4 h-4" />
                <span>تحديد الكل كمقروء ({unreadCount})</span>
              </button>
            )}

            {!pushEnabled ? (
              <button
                type="button"
                onClick={handleEnableBrowserPush}
                className="min-h-[42px] px-3.5 py-2 rounded-xl bg-[#0B1F3A] hover:bg-[#102A4E] text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer transition"
              >
                <Smartphone className="w-4 h-4 text-amber-400" />
                <span>تفعيل تنبيهات الجهاز</span>
              </button>
            ) : (
              <span className="text-xs font-bold text-emerald-700 dark:text-emerald-400 flex items-center gap-1">
                <CheckCircle2 className="w-4 h-4" />
                <span>تنبيهات الجهاز مفعلة</span>
              </span>
            )}
          </div>
        </div>

        {pushFeedback && (
          <div className="text-xs font-bold text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-500/15 border border-emerald-200 dark:border-emerald-500/30 rounded-xl px-4 py-2.5">
            {pushFeedback}
          </div>
        )}

        {/* Filter Bar */}
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setFilterMode('all')}
            className={`min-h-[40px] px-4 py-2 rounded-xl text-xs font-black transition cursor-pointer border ${
              filterMode === 'all'
                ? 'bg-[#0B1F3A] dark:bg-amber-500 text-white dark:text-slate-950 border-transparent'
                : 'bg-slate-50 dark:bg-[#070C18] text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800'
            }`}
          >
            جميع الإشعارات ({notifications.length})
          </button>
          <button
            type="button"
            onClick={() => setFilterMode('unread')}
            className={`min-h-[40px] px-4 py-2 rounded-xl text-xs font-black transition cursor-pointer border ${
              filterMode === 'unread'
                ? 'bg-[#0B1F3A] dark:bg-amber-500 text-white dark:text-slate-950 border-transparent'
                : 'bg-slate-50 dark:bg-[#070C18] text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800'
            }`}
          >
            غير المقروءة ({unreadCount})
          </button>
        </div>

        {/* Notification List */}
        {displayedNotifications.length === 0 ? (
          <div className="py-10 text-center space-y-2 bg-slate-50 dark:bg-[#070C18] rounded-2xl border border-slate-200 dark:border-slate-800">
            <Bell className="w-8 h-8 text-slate-400 mx-auto" />
            <p className="text-sm font-black text-slate-700 dark:text-slate-200">
              {filterMode === 'unread'
                ? 'تمت قراءة جميع إشعاراتك'
                : 'لا توجد إشعارات مسجلة حتى الآن'}
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              عند أي تحديث على حجزك أو رحلتك أو سكنك أو طلباتك سيظهر الإشعار هنا فوراً.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {displayedNotifications.map((notif) => {
              const rawType = (
                notif as unknown as { eventType?: PilgrimNotificationEventType }
              ).eventType;
              const eventType = rawType || inferEventTypeFromText(notif.title);
              return (
                <div
                  key={notif.id}
                  onClick={() => handleMarkSingleRead(notif)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      handleMarkSingleRead(notif);
                    }
                  }}
                  className={`rounded-2xl p-4 border transition cursor-pointer space-y-2 ${
                    notif.isRead
                      ? 'bg-slate-50/70 dark:bg-[#070C18]/70 border-slate-200 dark:border-slate-800'
                      : 'bg-amber-50/70 dark:bg-amber-500/10 border-amber-300 dark:border-amber-500/40 shadow-xs'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-[11px] font-black text-amber-700 dark:text-amber-400">
                        {NOTIFICATION_EVENT_LABELS[eventType]}
                      </span>
                      {notif.priority === 'urgent' && (
                        <span className="text-[10px] font-black text-rose-700 dark:text-rose-300 bg-rose-100 dark:bg-rose-500/20 px-2 py-0.5 rounded-md">
                          عاجل
                        </span>
                      )}
                      {!notif.isRead && (
                        <span className="text-[10px] font-black text-[#0B1F3A] dark:text-amber-300">
                          • جديد
                        </span>
                      )}
                    </div>

                    <span className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                      {formatArabicDateTime(notif.createdAt)}
                    </span>
                  </div>

                  <h4 className="text-sm font-black text-slate-900 dark:text-white">
                    {notif.title}
                  </h4>

                  <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-300 leading-relaxed whitespace-pre-line">
                    {notif.body}
                  </p>

                  <div className="flex items-center justify-between pt-1 text-[11px]">
                    {notif.isRead ? (
                      <span className="text-emerald-700 dark:text-emerald-400 font-bold flex items-center gap-1">
                        <CheckCheck className="w-3.5 h-3.5" />
                        <span>مقروء</span>
                      </span>
                    ) : (
                      <span className="text-amber-700 dark:text-amber-300 font-black">
                        اضغط لتأكيد القراءة
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* «آخر تحديثات رحلتي» Chronological Timeline */}
      <LatestJourneyUpdatesFeed updatesFeed={updatesFeed} maxItems={25} />
    </div>
  );
};

// ============================================================================
// Reusable «آخر تحديثات رحلتي» Component (Also used on Home Hero)
// ============================================================================

export const LatestJourneyUpdatesFeed: React.FC<{
  updatesFeed: PilgrimUpdateFeedItem[];
  maxItems?: number;
  onViewAll?: () => void;
}> = ({ updatesFeed, maxItems = 6, onViewAll }) => {
  const visible = updatesFeed.slice(0, maxItems);

  return (
    <section className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-3xl p-5 sm:p-6 space-y-4 shadow-sm text-right">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 pb-3.5">
        <div>
          <h3 className="text-base font-black text-slate-900 dark:text-white flex items-center gap-2">
            <History className="w-5 h-5 text-amber-600 dark:text-amber-400" />
            <span>آخر تحديثات رحلتي</span>
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            سجل زمني مباشر لأحدث التغييرات والتخصيصات المرتبطة بملفك بالتاريخ والوقت
          </p>
        </div>
        {onViewAll && updatesFeed.length > maxItems && (
          <button
            type="button"
            onClick={onViewAll}
            className="text-xs font-black text-amber-700 dark:text-amber-400 hover:underline cursor-pointer"
          >
            عرض السجل الكامل ({updatesFeed.length}) ←
          </button>
        )}
      </div>

      {visible.length === 0 ? (
        <div className="py-8 text-center text-xs text-slate-500 dark:text-slate-400">
          سيظهر هنا التسلسل الزمني لكل تحديث يتم على حجزك أو نقلك أو سكنك فور اعتماده.
        </div>
      ) : (
        <ol className="space-y-3">
          {visible.map((item) => (
            <li
              key={item.id}
              className="bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-1.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                <span className="font-black text-amber-700 dark:text-amber-400">
                  {item.categoryLabel}
                </span>
                <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400 flex items-center gap-1">
                  <Clock className="w-3 h-3" />
                  <span>{formatArabicDateTime(item.timestamp)}</span>
                </span>
              </div>
              <h4 className="text-sm font-black text-slate-900 dark:text-white">
                {item.title}
              </h4>
              <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed whitespace-pre-line">
                {item.details}
              </p>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
};
