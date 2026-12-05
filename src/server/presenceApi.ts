import type express from 'express';
import { verifyAdminRequest, type VerifiedAdminContext } from './firestoreRest';
import { recordServerAuditEvent } from './governanceApi';
import { getServerStore, type ServerStoreAdapter } from './serverDb';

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

export interface SiteVisitorStats {
  totalCount: number;
  updatedAt?: string;
}

export interface PresenceApiAdapter {
  store: ServerStoreAdapter;
  verifyAdmin(req: express.Request): Promise<{
    authorized: boolean;
    status: number;
    error?: string;
    admin?: VerifiedAdminContext;
  }>;
  recordAudit(params: Parameters<typeof recordServerAuditEvent>[0]): Promise<void>;
}

export function createFirestorePresenceAdapter(
  storeOverride?: ServerStoreAdapter
): PresenceApiAdapter {
  const store = storeOverride || getServerStore();
  return {
    store,
    async verifyAdmin(req) {
      return verifyAdminRequest(req, { requireSignedToken: true });
    },
    async recordAudit(params) {
      await recordServerAuditEvent(params);
    },
  };
}

function sanitizeVisitorSessionId(raw: unknown): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 80);
  return cleaned;
}

export function registerPresenceRoutes(
  app: express.Express,
  adapter: PresenceApiAdapter = createFirestorePresenceAdapter()
) {
  const { store } = adapter;
  const countedVisitorSessions = new Set<string>();

  /**
   * 1. Authenticated Admin Presence Heartbeat (Server-derived identity, anti-spoofing)
   */
  app.post('/api/presence/admin/heartbeat', async (req, res) => {
    try {
      const authCheck = await adapter.verifyAdmin(req);
      if (!authCheck.authorized || !authCheck.admin) {
        res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
        return;
      }

      const requestedId = String(req.body?.adminId || req.body?.id || '').trim();
      if (requestedId && requestedId !== authCheck.admin.uid) {
        await adapter.recordAudit({
          admin: authCheck.admin,
          category: 'الأمان والمصادقة',
          action: 'رفض محاولة إرسال نبض حضور باسم مشرف آخر',
          target: requestedId,
          result: 'مرفوض أمنياً',
        });
        res.status(403).json({ error: 'يُمنع انتحال هوية مشرف آخر في سجل الحضور.' });
        return;
      }

      const presence: AdminPresence = {
        id: authCheck.admin.uid,
        name: authCheck.admin.adminName || authCheck.admin.email || 'مشرف القافلة',
        role: authCheck.admin.adminRole || 'مشرف إداري',
        username: authCheck.admin.email || authCheck.admin.uid,
        lastSeen: Date.now(),
      };

      await store.setDoc('adminPresences', presence.id, presence);
      res.json({ ok: true, presence });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر تحديث حالة الحضور الإداري.' });
    }
  });

  /**
   * 2. Authenticated Active Admins List (within 60s window)
   */
  app.get('/api/presence/admin/active', async (req, res) => {
    try {
      const authCheck = await adapter.verifyAdmin(req);
      if (!authCheck.authorized || !authCheck.admin) {
        res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
        return;
      }

      const all = await store.listCollection<AdminPresence>('adminPresences').catch(() => []);
      const now = Date.now();
      const activeAdmins = all.filter(
        (item) => item && typeof item.lastSeen === 'number' && now - item.lastSeen < 60_000
      );
      res.json({ ok: true, activeAdmins });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر جلب قائمة المشرفين المتصلين.' });
    }
  });

  /**
   * 3. Visitor Presence Heartbeat & Session-Deduplicated Total Visits Counter
   */
  app.post('/api/presence/visitor/heartbeat', async (req, res) => {
    try {
      const sessionId = sanitizeVisitorSessionId(req.body?.sessionId);
      if (!sessionId || sessionId.length < 4) {
        res.status(400).json({ error: 'معرّف جلسة الزائر مطلوب.' });
        return;
      }

      const now = Date.now();
      await store.setDoc('onlineVisitors', sessionId, { sessionId, lastSeen: now });

      const countNewVisit = Boolean(req.body?.countNewVisit);
      let stats = await store.getDoc<SiteVisitorStats>('siteStats', 'global').catch(() => null);
      let totalVisitorsCount = typeof stats?.totalCount === 'number' && stats.totalCount >= 0 ? stats.totalCount : 0;

      if (countNewVisit && !countedVisitorSessions.has(sessionId)) {
        countedVisitorSessions.add(sessionId);
        // Cap set size to avoid unbounded memory growth across long-lived processes
        if (countedVisitorSessions.size > 50_000) {
          const oldest = countedVisitorSessions.values().next().value;
          if (oldest) countedVisitorSessions.delete(oldest);
        }
        totalVisitorsCount += 1;
        await store
          .setDoc('siteStats', 'global', {
            totalCount: totalVisitorsCount,
            updatedAt: new Date(now).toISOString(),
          })
          .catch(() => {});
      }

      const visitors = await store.listCollection<VisitorPresence>('onlineVisitors').catch(() => []);
      const onlineVisitorsCount = visitors.filter(
        (v) => v && typeof v.lastSeen === 'number' && now - v.lastSeen < 50_000
      ).length;

      res.json({ ok: true, onlineVisitorsCount, totalVisitorsCount });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر تسجيل نشاط الزائر.' });
    }
  });

  /**
   * 4. Public Aggregated Visitor Counts (Never exposes individual visitor records)
   */
  app.get('/api/presence/visitor/stats', async (_req, res) => {
    try {
      const now = Date.now();
      const [visitors, stats] = await Promise.all([
        store.listCollection<VisitorPresence>('onlineVisitors').catch(() => []),
        store.getDoc<SiteVisitorStats>('siteStats', 'global').catch(() => null),
      ]);
      const onlineVisitorsCount = visitors.filter(
        (v) => v && typeof v.lastSeen === 'number' && now - v.lastSeen < 50_000
      ).length;
      const totalVisitorsCount = typeof stats?.totalCount === 'number' && stats.totalCount >= 0 ? stats.totalCount : 0;
      res.json({ ok: true, onlineVisitorsCount, totalVisitorsCount });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر جلب إحصائيات الزوار.' });
    }
  });

  /**
   * 5. Reset Visitor Counter (Strictly General Admin Only)
   */
  app.post('/api/presence/visitor/reset', async (req, res) => {
    try {
      const authCheck = await adapter.verifyAdmin(req);
      if (!authCheck.authorized || !authCheck.admin) {
        res.status(authCheck.status).json({ error: authCheck.error || 'غير مصرح.' });
        return;
      }

      if (authCheck.admin.adminRole !== 'الإدارة العامة') {
        await adapter.recordAudit({
          admin: authCheck.admin,
          category: 'الأمان والمصادقة',
          action: 'رفض محاولة تصفير عداد الزوار بدون صلاحية الإدارة العامة',
          target: 'siteStats/global',
          result: 'مرفوض أمنياً',
        });
        res.status(403).json({ error: 'تصفير عداد الزوار مقتصر على الإدارة العامة فقط.' });
        return;
      }

      countedVisitorSessions.clear();
      await store.setDoc('siteStats', 'global', {
        totalCount: 0,
        updatedAt: new Date().toISOString(),
      });

      await adapter.recordAudit({
        admin: authCheck.admin,
        category: 'النظام والإعدادات',
        action: 'تصفير العداد الإجمالي لزوار البوابة',
        target: 'siteStats/global',
        result: 'نجاح',
      });

      res.json({ ok: true, totalVisitorsCount: 0 });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || 'تعذر تصفير عداد الزوار.' });
    }
  });
}
