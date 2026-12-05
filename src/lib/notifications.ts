import { NotificationItem, Pilgrim, NotificationTargetType } from '../types';
import { resolveApiUrl, SERVER_API_REQUIRED_ERROR } from './apiClient';
import { safeStorage } from '../utils/safeStorage';

function getNotificationAdminHeaders(idempotencyKey?: string): Record<string, string> | null {
  try {
    const token = (safeStorage.getItem('qaem_admin_session_token') || '').trim();
    if (!token) return null;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    };
    if (idempotencyKey) {
      headers['X-Idempotency-Key'] = idempotencyKey;
    }
    return headers;
  } catch {
    return null;
  }
}

/**
 * Filter active pilgrims matching a specific notification target criteria.
 */
export function resolveTargetPilgrims(
  targetType: NotificationTargetType,
  targetValue: string | undefined,
  pilgrims: Pilgrim[]
): Pilgrim[] {
  const activePilgrims = pilgrims.filter(
    (p) =>
      !p.isDeleted &&
      p.status !== 'محذوف' &&
      p.status !== 'معتذر' &&
      p.status !== 'مرفوض'
  );

  switch (targetType) {
    case 'all':
      return activePilgrims;

    case 'transport':
      if (!targetValue) return activePilgrims;
      return activePilgrims.filter(
        (p) => (p.transport || '').trim() === targetValue.trim()
      );

    case 'package':
      if (!targetValue) return activePilgrims;
      return activePilgrims.filter(
        (p) => (p.selectedPackage || '').trim() === targetValue.trim()
      );

    case 'bus':
      if (!targetValue) return activePilgrims;
      return activePilgrims.filter(
        (p) => (p.busNumber || '').trim() === targetValue.trim()
      );

    case 'flight':
      if (!targetValue) {
        return activePilgrims.filter((p) => p.transport === 'طائرة');
      }
      return activePilgrims.filter((p) => {
        if (p.transport !== 'طائرة') return false;
        const cleanVal = targetValue.trim().toLowerCase();
        return (
          (p.flightNumberOutbound || '').trim().toLowerCase() === cleanVal ||
          (p.flightNumberReturn || '').trim().toLowerCase() === cleanVal ||
          (p.flightTicketNumber || '').trim().toLowerCase() === cleanVal
        );
      });

    case 'gender':
      if (!targetValue) return activePilgrims;
      return activePilgrims.filter(
        (p) => (p.gender || '').trim() === targetValue.trim()
      );

    case 'individual':
      if (!targetValue) return [];
      return activePilgrims.filter(
        (p) =>
          p.nationalId.trim() === targetValue.trim() ||
          p.id.trim() === targetValue.trim() ||
          (p.registrationReference || '').trim().toLowerCase() === targetValue.trim().toLowerCase()
      );

    default:
      return activePilgrims;
  }
}

/**
 * Dispatches an instant notification or schedules a notification strictly via Express server API.
 */
export async function createAndDispatchNotification(
  notification: Omit<NotificationItem, 'stats' | 'status'> & {
    stats?: Partial<NotificationItem['stats']>;
    status?: NotificationItem['status'];
  },
  _pilgrims: Pilgrim[]
): Promise<{ success: boolean; targetCount: number; error?: string }> {
  const adminHeaders = getNotificationAdminHeaders(notification.id);
  if (!adminHeaders || typeof fetch !== 'function') {
    return {
      success: false,
      targetCount: 0,
      error: SERVER_API_REQUIRED_ERROR,
    };
  }

  try {
    const res = await fetch(resolveApiUrl('/api/notifications/dispatch'), {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify(notification),
    });
    if (res.ok) {
      const json = (await res.json()) as { targetCount?: number };
      return {
        success: true,
        targetCount: Number(json.targetCount ?? 0),
      };
    }
    const errJson = (await res.json().catch(() => ({}))) as { error?: string };
    return {
      success: false,
      targetCount: 0,
      error: errJson.error || 'تعذر إرسال الإشعار عبر الخادم.',
    };
  } catch {
    return {
      success: false,
      targetCount: 0,
      error: SERVER_API_REQUIRED_ERROR,
    };
  }
}

/**
 * Check and process due scheduled notifications strictly on the server.
 */
export async function processDueScheduledNotifications(
  _scheduledNotifications: NotificationItem[],
  _pilgrims: Pilgrim[]
): Promise<number> {
  const adminHeaders = getNotificationAdminHeaders();
  if (!adminHeaders || typeof fetch !== 'function') {
    return 0;
  }
  try {
    const res = await fetch(resolveApiUrl('/api/notifications/process-scheduled'), {
      method: 'POST',
      headers: adminHeaders,
    });
    if (res.ok) {
      const json = (await res.json()) as { processedCount?: number };
      return Number(json.processedCount || 0);
    }
    return 0;
  } catch {
    return 0;
  }
}

/**
 * Mark a pilgrim notification as read strictly via verified Pilgrim Portal server endpoint.
 */
export async function markNotificationAsRead(
  inboxId: string,
  _notificationId: string,
  pilgrimCredentials?: { nationalId: string; registrationReference: string }
): Promise<void> {
  const nat = String(pilgrimCredentials?.nationalId || '').trim();
  const ref = String(pilgrimCredentials?.registrationReference || '').trim();
  if (!nat || !ref || typeof fetch !== 'function') return;

  try {
    await fetch(resolveApiUrl('/api/pilgrim/portal/notifications/read'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Pilgrim-National-Id': nat,
        'X-Pilgrim-Reference': ref,
      },
      body: JSON.stringify({ inboxId }),
    });
  } catch {
    // Non-blocking read-receipt update
  }
}

export async function requestBrowserPushPermission(): Promise<'granted' | 'denied' | 'default'> {
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return 'denied';
  }
  try {
    return await Notification.requestPermission();
  } catch {
    return 'denied';
  }
}

export function triggerBrowserNotification(
  title: string,
  body: string,
  options?: { icon?: string; tag?: string }
): void {
  if (
    typeof window !== 'undefined' &&
    'Notification' in window &&
    Notification.permission === 'granted'
  ) {
    try {
      new Notification(title, {
        body,
        icon:
          options?.icon ||
          '/assets/aistudio/Screenshot_20261107_174409_com_instagram_android_InstagramMainActivity_441b738d.png',
        tag: options?.tag || 'qaem-notification',
        dir: 'rtl',
        lang: 'ar',
      });
    } catch {
      // Ignore restricted iframe errors
    }
  }
}
