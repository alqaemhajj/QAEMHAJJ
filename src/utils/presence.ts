import { useEffect, useState } from 'react';
import { getAdminAuthHeaders } from '../lib/adminApiClient';
import { resolveApiUrl, SERVER_API_REQUIRED_ERROR } from '../lib/apiClient';
import { AdminUser } from '../types';
import { safeSessionStorage, safeStorage } from './safeStorage';

export interface AdminPresence {
  id: string;
  name: string;
  role: string;
  username: string;
  lastSeen: number;
}

export interface VisitorPresence {
  sessionId: string;
  lastSeen: number;
}

function getVisitorSessionId(): string {
  if (typeof window === 'undefined') return 'server';
  let sid = safeSessionStorage.getItem('qaem_visitor_sid');
  if (!sid) {
    sid = `visitor_${Math.random().toString(36).substring(2)}_${Date.now()}`;
    safeSessionStorage.setItem('qaem_visitor_sid', sid);
  }
  return sid;
}

export async function resetVisitorStats(): Promise<boolean> {
  if (typeof fetch !== 'function') {
    throw new Error(SERVER_API_REQUIRED_ERROR);
  }
  const headers = await getAdminAuthHeaders();
  if (!headers.Authorization) {
    throw new Error('انتهت صلاحية الجلسة الإدارية. يرجى تسجيل الدخول مجدداً.');
  }

  const res = await fetch(resolveApiUrl('/api/presence/visitor/reset'), {
    method: 'POST',
    headers,
  }).catch(() => null);

  if (!res) {
    throw new Error(SERVER_API_REQUIRED_ERROR);
  }
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error || 'غير مصرح بتصفير عداد الزوار.');
  }

  if (typeof window !== 'undefined') {
    safeSessionStorage.removeItem('qaem_total_counted');
    safeStorage.removeItem('qaem_total_visitors');
  }
  return true;
}

export function useOnlinePresence(adminLoggedIn: boolean, currentAdminUser?: AdminUser | null) {
  const [activeAdmins, setActiveAdmins] = useState<AdminPresence[]>([]);
  const [onlineVisitorsCount, setOnlineVisitorsCount] = useState<number>(0);
  const [totalVisitorsCount, setTotalVisitorsCount] = useState<number>(0);

  // 1. Authenticated Admin Presence Heartbeat & Active Admins Polling (auto-stops on 401/logout/unmount)
  useEffect(() => {
    if (!adminLoggedIn || !currentAdminUser) {
      setActiveAdmins([]);
      return;
    }

    let disposed = false;
    let heartbeatTimer: number | null = null;
    let pollTimer: number | null = null;
    let heartbeatInFlight = false;
    let pollInFlight = false;

    const stopAdminTimers = () => {
      disposed = true;
      if (heartbeatTimer !== null && typeof window !== 'undefined') {
        window.clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      if (pollTimer !== null && typeof window !== 'undefined') {
        window.clearInterval(pollTimer);
        pollTimer = null;
      }
    };

    const sendHeartbeat = async () => {
      if (disposed || heartbeatInFlight || typeof fetch !== 'function') return;
      heartbeatInFlight = true;
      try {
        const headers = await getAdminAuthHeaders();
        if (!headers.Authorization || disposed) {
          stopAdminTimers();
          return;
        }
        const res = await fetch(resolveApiUrl('/api/presence/admin/heartbeat'), {
          method: 'POST',
          headers,
          body: JSON.stringify({}),
        });
        if (res.status === 401) {
          stopAdminTimers();
          setActiveAdmins([]);
        }
      } catch {
        // non-blocking
      } finally {
        heartbeatInFlight = false;
      }
    };

    const pollActiveAdmins = async () => {
      if (disposed || pollInFlight || typeof fetch !== 'function') return;
      pollInFlight = true;
      try {
        const headers = await getAdminAuthHeaders();
        if (!headers.Authorization || disposed) {
          stopAdminTimers();
          return;
        }
        const res = await fetch(resolveApiUrl('/api/presence/admin/active'), {
          method: 'GET',
          headers,
        });
        if (res.status === 401) {
          stopAdminTimers();
          setActiveAdmins([]);
          return;
        }
        if (res.ok && !disposed) {
          const json = (await res.json()) as { activeAdmins?: AdminPresence[] };
          if (Array.isArray(json.activeAdmins)) {
            setActiveAdmins(json.activeAdmins);
          }
        }
      } catch {
        // non-blocking
      } finally {
        pollInFlight = false;
      }
    };

    void sendHeartbeat();
    void pollActiveAdmins();

    if (typeof window !== 'undefined') {
      heartbeatTimer = window.setInterval(() => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        void sendHeartbeat();
      }, 20000);
      pollTimer = window.setInterval(() => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        void pollActiveAdmins();
      }, 25000);
    }

    return () => {
      stopAdminTimers();
    };
  }, [adminLoggedIn, currentAdminUser?.id]);

  // 2. Visitor Online Heartbeat & Aggregated Stats Polling (never reads raw visitor collection directly)
  useEffect(() => {
    if (typeof fetch !== 'function') return;

    let disposed = false;
    let inFlight = false;
    const sessionId = getVisitorSessionId();

    const syncVisitorHeartbeat = async () => {
      if (disposed || inFlight) return;
      inFlight = true;
      try {
        const hasCounted = Boolean(safeSessionStorage.getItem('qaem_total_counted'));
        const res = await fetch(resolveApiUrl('/api/presence/visitor/heartbeat'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionId,
            countNewVisit: !hasCounted,
          }),
        });
        if (res.ok && !disposed) {
          const json = (await res.json()) as {
            onlineVisitorsCount?: number;
            totalVisitorsCount?: number;
          };
          if (!hasCounted) {
            safeSessionStorage.setItem('qaem_total_counted', 'true');
          }
          if (typeof json.onlineVisitorsCount === 'number') {
            setOnlineVisitorsCount(Math.max(0, json.onlineVisitorsCount));
          }
          if (typeof json.totalVisitorsCount === 'number') {
            setTotalVisitorsCount(Math.max(0, json.totalVisitorsCount));
          }
        }
      } catch {
        // fallback silently without polluting visitor UI
      } finally {
        inFlight = false;
      }
    };

    const pollVisitorStats = async () => {
      if (disposed) return;
      try {
        const res = await fetch(resolveApiUrl('/api/presence/visitor/stats'));
        if (res.ok && !disposed) {
          const json = (await res.json()) as {
            onlineVisitorsCount?: number;
            totalVisitorsCount?: number;
          };
          if (typeof json.onlineVisitorsCount === 'number') {
            setOnlineVisitorsCount(Math.max(0, json.onlineVisitorsCount));
          }
          if (typeof json.totalVisitorsCount === 'number') {
            setTotalVisitorsCount(Math.max(0, json.totalVisitorsCount));
          }
        }
      } catch {
        // non-blocking
      }
    };

    void syncVisitorHeartbeat();

    const heartbeatInterval =
      typeof window !== 'undefined'
        ? window.setInterval(() => {
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
            void syncVisitorHeartbeat();
          }, 25000)
        : null;

    const statsInterval =
      typeof window !== 'undefined'
        ? window.setInterval(() => {
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
            void pollVisitorStats();
          }, 30000)
        : null;

    return () => {
      disposed = true;
      if (heartbeatInterval !== null && typeof window !== 'undefined') {
        window.clearInterval(heartbeatInterval);
      }
      if (statsInterval !== null && typeof window !== 'undefined') {
        window.clearInterval(statsInterval);
      }
    };
  }, []);

  return {
    activeAdmins,
    onlineVisitorsCount,
    totalVisitorsCount,
  };
}
