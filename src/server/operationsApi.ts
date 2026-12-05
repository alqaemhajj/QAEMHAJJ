import type express from 'express';
import type { Pilgrim } from '../types';
import type {
  AllocationLockRecord,
  OperationalBus,
  OperationalFlight,
  OperationalGroup,
  OperationalHotel,
  OperationalRoom,
} from '../types/operations';
import {
  buildBusPoolLockId,
  buildBusSeatLockId,
  buildFlightSeatLockId,
  buildFlightTicketLockId,
  buildGroupPoolLockId,
  buildRoomLockId,
  diffPilgrimLogisticsChanges,
  evaluateOperationsRolePermission,
  executeAtomicBusSeatAssignment,
  executeAtomicFlightAssignment,
  executeAtomicGroupTransfer,
  executeAtomicRoomAssignment,
  validateBulkOperationsRows,
  type AtomicTxDriver,
  type AtomicTxHandle,
  type RawBulkImportRow,
} from '../utils/operationsEngine';
import { verifyAdminRequest, type VerifiedAdminContext } from './firestoreRest';
import { recordServerAuditEvent } from './governanceApi';
import { getServerStore, stripUndefinedDeep, type ServerStoreAdapter } from './serverDb';

export interface OperationsServerAdapter {
  txDriver: AtomicTxDriver;
  loadLiveInventory(): Promise<{
    pilgrims: Pilgrim[];
    buses: OperationalBus[];
    flights: OperationalFlight[];
    hotels: OperationalHotel[];
    groups: OperationalGroup[];
  }>;
  saveCatalogDoc?(collectionName: string, docId: string, data: Record<string, any>): Promise<void>;
  deleteCatalogDoc?(collectionName: string, docId: string): Promise<void>;
}

export function createFirestoreOperationsAdapter(
  store: ServerStoreAdapter = getServerStore()
): OperationsServerAdapter {
  const txDriver: AtomicTxDriver = {
    async runTransaction<T>(fn: (tx: AtomicTxHandle) => Promise<T>): Promise<T> {
      if (!store.runTransaction) {
        throw new Error('Server store does not support atomic transactions.');
      }
      return store.runTransaction<T>(async (tx) => {
        return fn({
          async get<R = any>(col: string, id: string): Promise<R | null> {
            return (await tx.get<R>(col, id)) as R | null;
          },
          set(col: string, id: string, data: any) {
            tx.set(col, id, data);
          },
          update(col: string, id: string, patch: Record<string, any>) {
            tx.update(col, id, patch);
          },
          delete(col: string, id: string) {
            tx.delete(col, id);
          },
        });
      });
    },
  };

  return {
    txDriver,
    async loadLiveInventory() {
      const [pilgrims, buses, flights, hotels, groups] = await Promise.all([
        store.listCollection<Pilgrim>('pilgrims'),
        store.listCollection<OperationalBus>('operational_buses'),
        store.listCollection<OperationalFlight>('operational_flights'),
        store.listCollection<OperationalHotel>('operational_hotels'),
        store.listCollection<OperationalGroup>('operational_groups'),
      ]);
      return { pilgrims, buses, flights, hotels, groups };
    },
    async saveCatalogDoc(collectionName: string, docId: string, data: Record<string, any>) {
      await store.setDoc(collectionName, docId, stripUndefinedDeep(data));
    },
    async deleteCatalogDoc(collectionName: string, docId: string) {
      await store.deleteDoc(collectionName, docId);
    },
  };
}

export interface RegisterOperationsRoutesOptions {
  adapter?: OperationsServerAdapter;
  verifyAdmin?: (
    req: express.Request
  ) => Promise<{ ok: boolean; admin?: VerifiedAdminContext; status?: number; error?: string }>;
}

export function registerOperationsRoutes(
  app: express.Express,
  options: RegisterOperationsRoutesOptions = {}
) {
  const adapter = options.adapter || createFirestoreOperationsAdapter();
  const verifyAdmin =
    options.verifyAdmin ||
    (async (req: express.Request) => {
      const check = await verifyAdminRequest(req, { requireSignedToken: true });
      return {
        ok: check.authorized,
        admin: check.admin,
        status: check.status,
        error: check.error,
      };
    });

  const auditSafe = (params: Parameters<typeof recordServerAuditEvent>[0]) => {
    if (options.adapter) return;
    void recordServerAuditEvent(params);
  };

  const saveCatalog = async (col: string, id: string, data: Record<string, any>) => {
    if (adapter.saveCatalogDoc) {
      await adapter.saveCatalogDoc(col, id, data);
      return;
    }
    await adapter.txDriver.runTransaction(async (tx) => {
      tx.set(col, id, stripUndefinedDeep(data));
    });
  };

  const deleteCatalog = async (col: string, id: string) => {
    if (adapter.deleteCatalogDoc) {
      await adapter.deleteCatalogDoc(col, id);
      return;
    }
    await adapter.txDriver.runTransaction(async (tx) => {
      tx.delete(col, id);
    });
  };

  // 0. Authenticated Operations Catalog Feed (Replaces direct browser subscribeToCollection)
  app.get('/api/operations/catalogs', async (req, res) => {
    const auth = await verifyAdmin(req);
    if (!auth.ok || !auth.admin) {
      return res.status(auth.status || 401).json({ error: auth.error || 'غير مصرح.' });
    }
    try {
      const inv = await adapter.loadLiveInventory();
      return res.json({
        ok: true,
        groups: inv.groups,
        flights: inv.flights,
        buses: inv.buses,
        hotels: inv.hotels,
      });
    } catch {
      return res.status(500).json({ error: 'تعذر تحميل كتالوجات النقل والسكن والمجموعات.' });
    }
  });

  // 0b. Server-Protected Operational Groups CRUD
  app.post('/api/operations/groups', async (req, res) => {
    const auth = await verifyAdmin(req);
    if (!auth.ok || !auth.admin) return res.status(auth.status || 401).json({ error: auth.error || 'غير مصرح.' });
    if (!evaluateOperationsRolePermission(auth.admin.adminRole, 'assign_transport_housing')) {
      return res.status(403).json({ error: 'لا تملك صلاحية إدارة كتالوج المجموعات.' });
    }
    const grp = (req.body || {}) as Partial<OperationalGroup>;
    if (!grp.id || !String(grp.groupNumber || '').trim() || !String(grp.name || '').trim()) {
      return res.status(400).json({ error: 'معرّف المجموعة ورقمها واسمها حقول إلزامية.' });
    }
    const capacity = Number(grp.capacity || 0);
    if (!Number.isFinite(capacity) || capacity < 1) {
      return res.status(400).json({ error: 'سعة المجموعة يجب أن تكون رقماً موجباً.' });
    }
    const inv = await adapter.loadLiveInventory();
    const activeAssigned = inv.pilgrims.filter(
      (p) => !p.isDeleted && p.status !== 'محذوف' && String(p.groupNumber || '').trim() === String(grp.groupNumber).trim()
    ).length;
    if (capacity < activeAssigned) {
      return res.status(409).json({ error: `لا يمكن تقليص سعة المجموعة إلى ${capacity} لوجود ${activeAssigned} حاج مسكنين فيها حالياً.` });
    }
    const payload: OperationalGroup = stripUndefinedDeep({
      ...grp,
      id: String(grp.id).trim(),
      capacity,
      updatedAt: new Date().toISOString(),
    }) as OperationalGroup;
    await saveCatalog('operational_groups', payload.id, payload);
    auditSafe({ admin: auth.admin, category: 'إدارة الحجاج', action: `حفظ بيانات المجموعة ${payload.groupNumber}`, target: payload.name, result: 'نجاح' });
    return res.json({ ok: true, group: payload });
  });

  app.delete('/api/operations/groups/:id', async (req, res) => {
    const auth = await verifyAdmin(req);
    if (!auth.ok || !auth.admin) return res.status(auth.status || 401).json({ error: auth.error || 'غير مصرح.' });
    if (!evaluateOperationsRolePermission(auth.admin.adminRole, 'assign_transport_housing')) {
      return res.status(403).json({ error: 'لا تملك صلاحية حذف المجموعات.' });
    }
    const id = String(req.params.id || '').trim();
    const inv = await adapter.loadLiveInventory();
    const grp = inv.groups.find((g) => g.id === id);
    if (grp) {
      const assigned = inv.pilgrims.filter((p) => !p.isDeleted && p.status !== 'محذوف' && String(p.groupNumber || '').trim() === grp.groupNumber.trim()).length;
      if (assigned > 0) {
        return res.status(409).json({ error: `لا يمكن حذف المجموعة لارتباط ${assigned} حاج بها حالياً.` });
      }
    }
    await deleteCatalog('operational_groups', id);
    auditSafe({ admin: auth.admin, category: 'إدارة الحجاج', action: 'حذف مجموعة تشغيلية عبر الخادم', target: id, result: 'نجاح' });
    return res.json({ ok: true, deletedId: id });
  });

  // 0c. Server-Protected Operational Flights CRUD
  app.post('/api/operations/flights', async (req, res) => {
    const auth = await verifyAdmin(req);
    if (!auth.ok || !auth.admin) return res.status(auth.status || 401).json({ error: auth.error || 'غير مصرح.' });
    if (!evaluateOperationsRolePermission(auth.admin.adminRole, 'assign_transport_housing')) {
      return res.status(403).json({ error: 'لا تملك صلاحية إدارة رحلات الطيران.' });
    }
    const fl = (req.body || {}) as Partial<OperationalFlight>;
    if (!fl.id || !String(fl.flightNumber || '').trim()) {
      return res.status(400).json({ error: 'معرّف الرحلة ورقم الرحلة حقول إلزامية.' });
    }
    const payload: OperationalFlight = stripUndefinedDeep({
      ...fl,
      id: String(fl.id).trim(),
      updatedAt: new Date().toISOString(),
    }) as OperationalFlight;
    await saveCatalog('operational_flights', payload.id, payload);
    auditSafe({ admin: auth.admin, category: 'إدارة الحجاج', action: `حفظ بيانات رحلة الطيران ${payload.flightNumber}`, target: payload.airline || payload.id, result: 'نجاح' });
    return res.json({ ok: true, flight: payload });
  });

  app.delete('/api/operations/flights/:id', async (req, res) => {
    const auth = await verifyAdmin(req);
    if (!auth.ok || !auth.admin) return res.status(auth.status || 401).json({ error: auth.error || 'غير مصرح.' });
    if (!evaluateOperationsRolePermission(auth.admin.adminRole, 'assign_transport_housing')) {
      return res.status(403).json({ error: 'لا تملك صلاحية حذف رحلات الطيران.' });
    }
    const id = String(req.params.id || '').trim();
    await deleteCatalog('operational_flights', id);
    auditSafe({ admin: auth.admin, category: 'إدارة الحجاج', action: 'حذف رحلة طيران عبر الخادم', target: id, result: 'نجاح' });
    return res.json({ ok: true, deletedId: id });
  });

  // 0d. Server-Protected Operational Buses CRUD
  app.post('/api/operations/buses', async (req, res) => {
    const auth = await verifyAdmin(req);
    if (!auth.ok || !auth.admin) return res.status(auth.status || 401).json({ error: auth.error || 'غير مصرح.' });
    if (!evaluateOperationsRolePermission(auth.admin.adminRole, 'assign_transport_housing')) {
      return res.status(403).json({ error: 'لا تملك صلاحية إدارة الحافلات.' });
    }
    const bus = (req.body || {}) as Partial<OperationalBus>;
    if (!bus.id || !String(bus.busNumber || '').trim()) {
      return res.status(400).json({ error: 'معرّف الحافلة ورقمها حقول إلزامية.' });
    }
    const capacity = Number(bus.capacity || 49);
    const inv = await adapter.loadLiveInventory();
    const assigned = inv.pilgrims.filter((p) => !p.isDeleted && p.status !== 'محذوف' && String(p.busNumber || '').trim() === String(bus.busNumber).trim()).length;
    if (capacity < assigned) {
      return res.status(409).json({ error: `لا يمكن تقليص سعة الحافلة إلى ${capacity} لوجود ${assigned} راكب مخصصين فيها.` });
    }
    const payload: OperationalBus = stripUndefinedDeep({
      ...bus,
      id: String(bus.id).trim(),
      capacity,
      updatedAt: new Date().toISOString(),
    }) as OperationalBus;
    await saveCatalog('operational_buses', payload.id, payload);
    auditSafe({ admin: auth.admin, category: 'إدارة الحجاج', action: `حفظ بيانات الحافلة ${payload.busNumber}`, target: payload.driverName || payload.busNumber, result: 'نجاح' });
    return res.json({ ok: true, bus: payload });
  });

  app.delete('/api/operations/buses/:id', async (req, res) => {
    const auth = await verifyAdmin(req);
    if (!auth.ok || !auth.admin) return res.status(auth.status || 401).json({ error: auth.error || 'غير مصرح.' });
    if (!evaluateOperationsRolePermission(auth.admin.adminRole, 'assign_transport_housing')) {
      return res.status(403).json({ error: 'لا تملك صلاحية حذف الحافلات.' });
    }
    const id = String(req.params.id || '').trim();
    const inv = await adapter.loadLiveInventory();
    const bus = inv.buses.find((b) => b.id === id);
    if (bus) {
      const assigned = inv.pilgrims.filter((p) => !p.isDeleted && p.status !== 'محذوف' && String(p.busNumber || '').trim() === bus.busNumber.trim()).length;
      if (assigned > 0) {
        return res.status(409).json({ error: `لا يمكن حذف الحافلة لارتباط ${assigned} حاج بها حالياً.` });
      }
    }
    await deleteCatalog('operational_buses', id);
    auditSafe({ admin: auth.admin, category: 'إدارة الحجاج', action: 'حذف حافلة عبر الخادم', target: id, result: 'نجاح' });
    return res.json({ ok: true, deletedId: id });
  });

  // 0e. Server-Protected Operational Hotels CRUD
  app.post('/api/operations/hotels', async (req, res) => {
    const auth = await verifyAdmin(req);
    if (!auth.ok || !auth.admin) return res.status(auth.status || 401).json({ error: auth.error || 'غير مصرح.' });
    if (!evaluateOperationsRolePermission(auth.admin.adminRole, 'assign_transport_housing')) {
      return res.status(403).json({ error: 'لا تملك صلاحية إدارة السكن والغرف.' });
    }
    const hotel = (req.body || {}) as Partial<OperationalHotel>;
    if (!hotel.id || !String(hotel.hotelName || '').trim()) {
      return res.status(400).json({ error: 'معرّف الفندق واسمه حقول إلزامية.' });
    }
    const payload: OperationalHotel = stripUndefinedDeep({
      ...hotel,
      id: String(hotel.id).trim(),
      rooms: Array.isArray(hotel.rooms) ? hotel.rooms : [],
      updatedAt: new Date().toISOString(),
    }) as OperationalHotel;
    await saveCatalog('operational_hotels', payload.id, payload);
    auditSafe({ admin: auth.admin, category: 'إدارة الحجاج', action: `حفظ بيانات السكن (${payload.location})`, target: payload.hotelName, result: 'نجاح' });
    return res.json({ ok: true, hotel: payload });
  });

  app.delete('/api/operations/hotels/:id', async (req, res) => {
    const auth = await verifyAdmin(req);
    if (!auth.ok || !auth.admin) return res.status(auth.status || 401).json({ error: auth.error || 'غير مصرح.' });
    if (!evaluateOperationsRolePermission(auth.admin.adminRole, 'assign_transport_housing')) {
      return res.status(403).json({ error: 'لا تملك صلاحية حذف السكن.' });
    }
    const id = String(req.params.id || '').trim();
    await deleteCatalog('operational_hotels', id);
    auditSafe({ admin: auth.admin, category: 'إدارة الحجاج', action: 'حذف فندق/سكن عبر الخادم', target: id, result: 'نجاح' });
    return res.json({ ok: true, deletedId: id });
  });

  // 1. Atomic Bus Seat Assignment (Server RBAC + Transaction)
  app.post('/api/operations/bus/assign', async (req, res) => {
    const auth = await verifyAdmin(req);
    if (!auth.ok || !auth.admin) {
      return res.status(auth.status || 401).json({ error: auth.error || 'غير مصرح.' });
    }
    if (!evaluateOperationsRolePermission(auth.admin.adminRole, 'assign_transport_housing')) {
      auditSafe({
        admin: auth.admin,
        category: 'الأمن والحوكمة',
        action: 'رفض تخصيص مقعد حافلة لعدم الصلاحية',
        target: '/api/operations/bus/assign',
        result: 'مرفوض أمنياً',
      });
      return res.status(403).json({ error: 'لا تملك صلاحية تخصيص مقاعد الحافلات.' });
    }

    const { pilgrimId, bus, targetBusNumber, targetSeatNumber, expectedOpsVersion } = req.body || {};
    if (!pilgrimId) return res.status(400).json({ error: 'معرّف الحاج مطلوب.' });

    const result = await executeAtomicBusSeatAssignment(adapter.txDriver, {
      pilgrimId: String(pilgrimId),
      bus: (bus as OperationalBus) || null,
      targetBusNumber: String(targetBusNumber || ''),
      targetSeatNumber: String(targetSeatNumber || ''),
      actorName: auth.admin.adminName,
      expectedOpsVersion:
        expectedOpsVersion !== undefined ? Number(expectedOpsVersion) : undefined,
    });

    if (!result.ok) {
      return res.status(409).json({ ok: false, code: result.code, error: result.error });
    }
    return res.json({ ok: true, patch: result.patch, attempts: result.attempts });
  });

  // 2. Atomic Flight Passenger Assignment (Server RBAC + Transaction + Old Flight Cleanup)
  app.post('/api/operations/flight/assign', async (req, res) => {
    const auth = await verifyAdmin(req);
    if (!auth.ok || !auth.admin) {
      return res.status(auth.status || 401).json({ error: auth.error || 'غير مصرح.' });
    }
    if (!evaluateOperationsRolePermission(auth.admin.adminRole, 'assign_transport_housing')) {
      return res.status(403).json({ error: 'لا تملك صلاحية تخصيص رحلات الطيران.' });
    }

    const { flight, pilgrimId, ticketNumber, seatNumber, baggageAllowance, notes, expectedOpsVersion } =
      req.body || {};
    if (!pilgrimId || !flight?.id) {
      return res.status(400).json({ error: 'بيانات الرحلة ومعرّف الحاج مطلوبة.' });
    }

    const result = await executeAtomicFlightAssignment(adapter.txDriver, {
      flight: flight as OperationalFlight,
      pilgrimId: String(pilgrimId),
      ticketNumber: String(ticketNumber || ''),
      seatNumber: String(seatNumber || ''),
      baggageAllowance,
      notes,
      actorName: auth.admin.adminName,
      expectedOpsVersion:
        expectedOpsVersion !== undefined ? Number(expectedOpsVersion) : undefined,
    });

    if (!result.ok) {
      return res.status(409).json({ ok: false, code: result.code, error: result.error });
    }
    return res.json({
      ok: true,
      patch: result.patch,
      updatedFlight: result.updatedFlight,
      attempts: result.attempts,
    });
  });

  // 3. Atomic Housing Room Assignment (Server RBAC + Transaction + Date Overlap + Previous Room Release)
  app.post('/api/operations/housing/assign', async (req, res) => {
    const auth = await verifyAdmin(req);
    if (!auth.ok || !auth.admin) {
      return res.status(auth.status || 401).json({ error: auth.error || 'غير مصرح.' });
    }
    if (!evaluateOperationsRolePermission(auth.admin.adminRole, 'assign_transport_housing')) {
      return res.status(403).json({ error: 'لا تملك صلاحية التسكين وإدارة الغرف.' });
    }

    const { pilgrimId, hotel, room, checkInDate, checkOutDate, expectedOpsVersion } = req.body || {};
    if (!pilgrimId || !hotel?.id || !room?.roomNumber) {
      return res.status(400).json({ error: 'بيانات الفندق والغرفة ومعرّف الحاج مطلوبة.' });
    }

    const result = await executeAtomicRoomAssignment(adapter.txDriver, {
      pilgrimId: String(pilgrimId),
      hotel: hotel as OperationalHotel,
      room: room as OperationalRoom,
      checkInDate,
      checkOutDate,
      actorName: auth.admin.adminName,
      expectedOpsVersion:
        expectedOpsVersion !== undefined ? Number(expectedOpsVersion) : undefined,
    });

    if (!result.ok) {
      return res.status(409).json({ ok: false, code: result.code, error: result.error });
    }
    return res.json({ ok: true, patch: result.patch, attempts: result.attempts });
  });

  // 4. Atomic Group Transfer (Server RBAC + Capacity + Compatibility + Transaction)
  app.post('/api/operations/groups/transfer', async (req, res) => {
    const auth = await verifyAdmin(req);
    if (!auth.ok || !auth.admin) {
      return res.status(auth.status || 401).json({ error: auth.error || 'غير مصرح.' });
    }
    const allowed = evaluateOperationsRolePermission(auth.admin.adminRole, 'transfer_group');
    if (!allowed) {
      auditSafe({
        admin: auth.admin,
        category: 'الأمن والحوكمة',
        action: 'رفض نقل حاج بين المجموعات لعدم الصلاحية',
        target: '/api/operations/groups/transfer',
        result: 'مرفوض أمنياً',
      });
      return res.status(403).json({ error: 'لا تملك صلاحية نقل الحجاج بين المجموعات.' });
    }

    const { pilgrimId, targetGroupId, targetGroup, reason, strictPackageCompatibility, expectedOpsVersion } =
      req.body || {};
    if (!pilgrimId || !targetGroupId) {
      return res.status(400).json({ error: 'معرّف الحاج ومعرّف المجموعة المستهدفة مطلوبان.' });
    }

    const result = await executeAtomicGroupTransfer(adapter.txDriver, {
      pilgrimId: String(pilgrimId),
      targetGroupId: String(targetGroupId),
      targetGroupFallback: targetGroup as OperationalGroup | undefined,
      reason: String(reason || ''),
      actorName: auth.admin.adminName,
      hasPermission: allowed,
      strictPackageCompatibility: Boolean(strictPackageCompatibility),
      expectedOpsVersion:
        expectedOpsVersion !== undefined ? Number(expectedOpsVersion) : undefined,
    });

    if (!result.ok) {
      return res.status(409).json({ ok: false, code: result.code, error: result.error });
    }
    return res.json({
      ok: true,
      patch: result.patch,
      updatedGroup: result.updatedGroup,
      attempts: result.attempts,
    });
  });

  // 5. Server-Side Bulk Excel Import Validation Preview (Exact Row + Column + Reason)
  app.post('/api/operations/bulk-import/validate', async (req, res) => {
    const auth = await verifyAdmin(req);
    if (!auth.ok || !auth.admin) {
      return res.status(auth.status || 401).json({ error: auth.error || 'غير مصرح.' });
    }
    if (!evaluateOperationsRolePermission(auth.admin.adminRole, 'bulk_import')) {
      return res.status(403).json({ error: 'لا تملك صلاحية استيراد ملفات التوزيع الجماعي.' });
    }

    const rawRows = Array.isArray(req.body?.rows) ? (req.body.rows as RawBulkImportRow[]) : [];
    if (rawRows.length === 0) {
      return res.status(400).json({ error: 'لا توجد صفوف لفحصها.' });
    }
    try {
      const inv = await adapter.loadLiveInventory();
      const summary = validateBulkOperationsRows({
        rawRows,
        pilgrims: inv.pilgrims,
        buses: inv.buses,
        hotels: inv.hotels,
        groups: inv.groups,
        flights: inv.flights,
      });
      return res.json({ ok: true, summary });
    } catch {
      return res.status(500).json({ error: 'تعذر فحص ملف الاستيراد على الخادم.' });
    }
  });

  // 6. Server-Side Bulk Excel Import Commit (RBAC + Server Re-Validation + Strict All-or-Nothing Atomic Commit)
  app.post('/api/operations/bulk-import/commit', async (req, res) => {
    const auth = await verifyAdmin(req);
    if (!auth.ok || !auth.admin) {
      return res.status(auth.status || 401).json({ error: auth.error || 'غير مصرح.' });
    }
    if (!evaluateOperationsRolePermission(auth.admin.adminRole, 'bulk_import')) {
      auditSafe({
        admin: auth.admin,
        category: 'الأمن والحوكمة',
        action: 'رفض اعتماد استيراد جماعي Excel لعدم الصلاحية',
        target: '/api/operations/bulk-import/commit',
        result: 'مرفوض أمنياً',
      });
      return res.status(403).json({
        error: 'لا تملك صلاحية اعتماد التحديث الجماعي عبر Excel.',
      });
    }

    const rawRows = Array.isArray(req.body?.rows) ? (req.body.rows as RawBulkImportRow[]) : [];
    const mode = req.body?.mode === 'partial' ? 'partial' : 'all_or_nothing';
    if (rawRows.length === 0) {
      return res.status(400).json({ error: 'لا توجد صفوف للاعتماد.' });
    }

    try {
      // Mandatory Server-Side Re-Validation against LIVE inventory before writing anything!
      const inv = await adapter.loadLiveInventory();
      const summary = validateBulkOperationsRows({
        rawRows,
        pilgrims: inv.pilgrims,
        buses: inv.buses,
        hotels: inv.hotels,
        groups: inv.groups,
        flights: inv.flights,
      });

      if (mode === 'all_or_nothing' && summary.errorRows > 0) {
        return res.status(422).json({
          ok: false,
          mode,
          acceptedCount: 0,
          rejectedCount: summary.totalRows,
          errorRowsCount: summary.errorRows,
          error: `تم رفض الاعتماد بالكامل (نظام الكل أو لا شيء): يحتوي الملف على ${summary.errorRows} صفوف بها أخطاء أو تعارضات. لم يتم حفظ أي صف.`,
          summary,
        });
      }

      const validRows = summary.rows.filter((r) => r.status === 'valid' && r.matchedPilgrimId);
      if (validRows.length === 0) {
        return res.status(422).json({
          ok: false,
          mode,
          acceptedCount: 0,
          rejectedCount: summary.totalRows,
          error: 'لا توجد صفوف صالحة للاعتماد.',
          summary,
        });
      }

      const nowIso = new Date().toISOString();
      const groupLookup = new Map(inv.groups.map((g) => [g.groupNumber.trim(), g]));
      const busLookup = new Map(inv.buses.map((b) => [b.busNumber.trim(), b]));
      const flightLookup = new Map(inv.flights.map((f) => [f.flightNumber.trim().toLowerCase(), f]));
      const hotelRoomLookup = new Map<string, { hotel: OperationalHotel; room: OperationalRoom }>();
      for (const h of inv.hotels) {
        for (const rm of h.rooms || []) {
          hotelRoomLookup.set(`${h.location}::${rm.roomNumber.trim()}`, { hotel: h, room: rm });
        }
      }

      const committedPatches: Array<{ pilgrimId: string; patch: Partial<Pilgrim> }> = [];

      // Single atomic all-or-nothing transaction updating pilgrims + allocation locks (preserving existing holders)
      await adapter.txDriver.runTransaction(async (tx) => {
        // Phase A: Read all target pilgrims and any existing shared pool/room locks first
        const livePilgrims = new Map<string, Pilgrim>();
        const lockIdsToRead = new Set<string>();
        for (const row of validRows) {
          const lp = await tx.get<Pilgrim>('pilgrims', row.matchedPilgrimId!);
          if (!lp) {
            throw new Error(`الصف ${row.rowIndex}: تعذر العثور على سجل الحاج أثناء الاعتماد.`);
          }
          livePilgrims.set(lp.id, lp);
          if (row.groupNumber) lockIdsToRead.add(buildGroupPoolLockId(row.groupNumber));
          if (row.busNumber) lockIdsToRead.add(buildBusPoolLockId(row.busNumber));
          if (row.roomNumberMakkah) {
            const hr = hotelRoomLookup.get(`مكة المكرمة::${row.roomNumberMakkah}`);
            if (hr) lockIdsToRead.add(buildRoomLockId('مكة المكرمة', hr.hotel.id, hr.room.roomNumber));
          }
          if (row.roomNumberMadinah) {
            const hr = hotelRoomLookup.get(`المدينة المنورة::${row.roomNumberMadinah}`);
            if (hr) lockIdsToRead.add(buildRoomLockId('المدينة المنورة', hr.hotel.id, hr.room.roomNumber));
          }
        }

        const lockState = new Map<string, AllocationLockRecord>();
        for (const lockId of lockIdsToRead) {
          const existing = await tx.get<AllocationLockRecord>('allocation_locks', lockId);
          if (existing) {
            lockState.set(lockId, {
              ...existing,
              holderPilgrimIds: [...(existing.holderPilgrimIds || [])],
              holderStays: existing.holderStays ? { ...existing.holderStays } : undefined,
            });
          }
        }

        const mergePoolLock = (
          lockId: string,
          resourceType: AllocationLockRecord['resourceType'],
          resourceKey: string,
          pilgrimId: string,
          capacity: number,
          stay?: { checkInDate?: string; checkOutDate?: string }
        ) => {
          const cur = lockState.get(lockId);
          const holders = Array.from(new Set([...(cur?.holderPilgrimIds || []), pilgrimId]));
          const nextStays =
            resourceType === 'hotel_room'
              ? { ...(cur?.holderStays || {}), [pilgrimId]: stay || {} }
              : cur?.holderStays;
          lockState.set(lockId, {
            id: lockId,
            resourceType,
            resourceKey,
            holderPilgrimIds: holders,
            ...(nextStays ? { holderStays: nextStays } : {}),
            capacity: Math.max(1, capacity),
            updatedAt: nowIso,
            updatedBy: auth.admin!.adminName,
          });
        };

        // Phase B: Prepare and apply all updates atomically
        for (const row of validRows) {
          const liveP = livePilgrims.get(row.matchedPilgrimId!)!;
          const patch: Partial<Pilgrim> = {};
          if (row.groupNumber) {
            patch.groupNumber = row.groupNumber;
            const grp = groupLookup.get(row.groupNumber);
            if (grp) {
              patch.groupName = grp.name;
              if (grp.supervisorName) patch.assignedSupervisorName = grp.supervisorName;
              mergePoolLock(
                buildGroupPoolLockId(grp.groupNumber),
                'group_pool',
                grp.groupNumber,
                liveP.id,
                grp.capacity || 100
              );
            }
          }
          if (row.busNumber) {
            patch.busNumber = row.busNumber;
            const busRec = busLookup.get(row.busNumber);
            if (busRec) {
              patch.busId = busRec.id;
              patch.busAssemblyPoint = busRec.assemblyPoint;
              patch.busDepartureTime = busRec.departureDateTime;
            }
            mergePoolLock(
              buildBusPoolLockId(row.busNumber),
              'bus_pool',
              row.busNumber,
              liveP.id,
              busRec?.capacity || 49
            );
          }
          if (row.busSeat) {
            patch.busSeat = row.busSeat;
            const effBus = row.busNumber || liveP.busNumber || '';
            if (effBus) {
              const sLockId = buildBusSeatLockId(effBus, row.busSeat);
              tx.set('allocation_locks', sLockId, {
                id: sLockId,
                resourceType: 'bus_seat',
                resourceKey: `${effBus}::${row.busSeat}`,
                holderPilgrimIds: [liveP.id],
                capacity: 1,
                updatedAt: nowIso,
                updatedBy: auth.admin!.adminName,
              } satisfies AllocationLockRecord);
            }
          }
          if (row.flightNumber) {
            patch.flightNumberOutbound = row.flightNumber;
            const flRec = flightLookup.get(row.flightNumber.toLowerCase());
            if (flRec) {
              patch.flightId = flRec.id;
              patch.flightAirline = flRec.airline;
              if (row.flightSeatNumber) {
                const fsLock = buildFlightSeatLockId(flRec.id, row.flightSeatNumber.toUpperCase());
                tx.set('allocation_locks', fsLock, {
                  id: fsLock,
                  resourceType: 'flight_seat',
                  resourceKey: `${flRec.id}::${row.flightSeatNumber.toUpperCase()}`,
                  holderPilgrimIds: [liveP.id],
                  capacity: 1,
                  updatedAt: nowIso,
                  updatedBy: auth.admin!.adminName,
                } satisfies AllocationLockRecord);
              }
              if (row.flightTicketNumber) {
                const ftLock = buildFlightTicketLockId(flRec.id, row.flightTicketNumber.toUpperCase());
                tx.set('allocation_locks', ftLock, {
                  id: ftLock,
                  resourceType: 'flight_ticket',
                  resourceKey: `${flRec.id}::${row.flightTicketNumber.toUpperCase()}`,
                  holderPilgrimIds: [liveP.id],
                  capacity: 1,
                  updatedAt: nowIso,
                  updatedBy: auth.admin!.adminName,
                } satisfies AllocationLockRecord);
              }
            }
          }
          if (row.flightTicketNumber) patch.flightTicketNumber = row.flightTicketNumber;
          if (row.flightSeatNumber) patch.flightSeatNumber = row.flightSeatNumber;
          if (row.roomNumberMakkah) {
            patch.roomNumberMakkah = row.roomNumberMakkah;
            patch.roomNumber = row.roomNumberMakkah;
            const hr = hotelRoomLookup.get(`مكة المكرمة::${row.roomNumberMakkah}`);
            if (hr) {
              patch.hotelMakkahName = hr.hotel.hotelName;
              const rlId = buildRoomLockId('مكة المكرمة', hr.hotel.id, hr.room.roomNumber);
              (patch as Record<string, any>).makkahRoomLockId = rlId;
              mergePoolLock(
                rlId,
                'hotel_room',
                `${hr.hotel.id}::${hr.room.roomNumber}`,
                liveP.id,
                hr.room.capacity || hr.room.bedsCount || 4,
                {
                  checkInDate: row.checkInDate || hr.room.checkInDate || hr.hotel.checkInDate,
                  checkOutDate: row.checkOutDate || hr.room.checkOutDate || hr.hotel.checkOutDate,
                }
              );
            }
          }
          if (row.roomNumberMadinah) {
            patch.roomNumberMadinah = row.roomNumberMadinah;
            const hr = hotelRoomLookup.get(`المدينة المنورة::${row.roomNumberMadinah}`);
            if (hr) {
              patch.hotelMadinahName = hr.hotel.hotelName;
              const rlId = buildRoomLockId('المدينة المنورة', hr.hotel.id, hr.room.roomNumber);
              (patch as Record<string, any>).madinahRoomLockId = rlId;
              mergePoolLock(
                rlId,
                'hotel_room',
                `${hr.hotel.id}::${hr.room.roomNumber}`,
                liveP.id,
                hr.room.capacity || hr.room.bedsCount || 4,
                {
                  checkInDate: row.checkInDate || hr.room.checkInDate || hr.hotel.checkInDate,
                  checkOutDate: row.checkOutDate || hr.room.checkOutDate || hr.hotel.checkOutDate,
                }
              );
            }
          }
          if (row.roomNumberMina) patch.roomNumberMina = row.roomNumberMina;
          if (row.checkInDate) patch.roomCheckInDate = row.checkInDate;
          if (row.checkOutDate) patch.roomCheckOutDate = row.checkOutDate;

          const changes = diffPilgrimLogisticsChanges(liveP, patch);
          if (changes.length > 0) {
            const liveVer = Number((liveP as any).opsVersion || 0);
            tx.update('pilgrims', liveP.id, {
              ...patch,
              opsVersion: liveVer + 1,
              updatedAtIso: nowIso,
            });
            committedPatches.push({ pilgrimId: liveP.id, patch });
          }
        }

        // Flush merged shared locks once at end of transaction
        for (const [lockId, lockRec] of lockState.entries()) {
          tx.set('allocation_locks', lockId, lockRec);
        }
      });

      auditSafe({
        admin: auth.admin,
        category: 'إدارة الحجاج',
        action: 'اعتماد استيراد جماعي Excel عبر الخادم',
        target: `عدد الصفوف المقبولة: ${committedPatches.length}`,
        details: `الإجمالي: ${summary.totalRows} | المقبولة: ${committedPatches.length} | المرفوضة: ${summary.errorRows}`,
        result: 'نجاح',
      });

      return res.json({
        ok: true,
        mode,
        totalRows: summary.totalRows,
        acceptedCount: committedPatches.length,
        rejectedCount: summary.errorRows,
        committedPatches,
        summary,
      });
    } catch (err: any) {
      return res.status(500).json({
        ok: false,
        acceptedCount: 0,
        error: err?.message || 'فشل الاعتماد الذري لملف الاستيراد؛ تم التراجع عن كافة التغييرات.',
      });
    }
  });
}
