import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { OfficialAdminRole, Pilgrim } from '../../types';
import type { CrmSettingsConfig, CrmTicket } from '../../types/crm';
import type {
  AllocationLockRecord,
  OperationalBus,
  OperationalFlight,
  OperationalGroup,
  OperationalHotel,
} from '../../types/operations';
import {
  appendMessageToTicket,
  applyTicketStatusAndMetaUpdate,
  buildNewCrmTicket,
  computeCrmMetrics,
  createDefaultCrmConfig,
  evaluateTicketSla,
  filterTicketsForPilgrim,
  isSafeAttachmentUrl,
  sanitizeTicketForPilgrim,
  transferTicketToDepartment,
} from '../../utils/crmEngine';
import {
  buildBusSeatLockId,
  buildFlightSeatLockId,
  buildFlightTicketLockId,
  buildRoomLockId,
  executeAtomicBusSeatAssignment,
  executeAtomicFlightAssignment,
  executeAtomicGroupTransfer,
  executeAtomicRoomAssignment,
  validateBulkOperationsRows,
  type AtomicTxDriver,
} from '../../utils/operationsEngine';
import {
  computeCommandCenterSnapshot,
  DEFAULT_COMMAND_CENTER_FILTERS,
} from '../../utils/commandCenterEngine';
import {
  calculateJourneyCompleteness,
  createDefaultRequirementsConfig,
  hydrateJourneyRecordWithLivePilgrim,
  resolvePackageRequirementsProfile,
} from '../../utils/pilgrimJourneyEngine';
import { verifyPilgrimRecordAccess } from '../../utils/pilgrimPortalEngine';
import { registerCrmRoutes, type CrmDataAdapter } from '../crmApi';
import { registerOperationsRoutes, type OperationsServerAdapter } from '../operationsApi';
import type { VerifiedAdminContext } from '../firestoreRest';

// ============================================================================
// ISOLATED IN-MEMORY MVCC TRANSACTION DRIVER (REAL PARALLEL CONTENTION ENGINE)
// ============================================================================

class InMemoryMvccStore {
  collections = new Map<string, Map<string, { version: number; data: any }>>();
  injectTransientErrorsRemaining = 0;
  injectHardCommitError: string | null = null;
  yieldMsBetweenReadAndWrite = 5;

  private getCol(col: string) {
    let m = this.collections.get(col);
    if (!m) {
      m = new Map();
      this.collections.set(col, m);
    }
    return m;
  }

  seed(col: string, id: string, data: any) {
    this.getCol(col).set(id, { version: 1, data: structuredClone(data) });
  }

  readRaw<T = any>(col: string, id: string): T | null {
    const entry = this.getCol(col).get(id);
    return entry ? structuredClone(entry.data) : null;
  }

  listRaw<T = any>(col: string): T[] {
    return Array.from(this.getCol(col).values()).map((v) => structuredClone(v.data));
  }

  createDriver(): AtomicTxDriver {
    type TxParam = Parameters<Parameters<AtomicTxDriver['runTransaction']>[0]>[0];
    return {
      runTransaction: async <T>(work: (tx: TxParam) => Promise<T>): Promise<T> => {
        const MAX_MVCC_RETRIES = 6;
        for (let mvccAttempt = 0; mvccAttempt < MAX_MVCC_RETRIES; mvccAttempt += 1) {
          if (this.injectTransientErrorsRemaining > 0) {
            this.injectTransientErrorsRemaining -= 1;
            const err: any = new Error('Firestore transient contention');
            err.code = 'aborted';
            throw err;
          }

          const readSet = new Map<string, number>();
          const pendingWrites: Array<
            | { op: 'set'; col: string; id: string; data: any }
            | { op: 'update'; col: string; id: string; patch: Record<string, any> }
            | { op: 'delete'; col: string; id: string }
          > = [];

          const tx: TxParam = {
            get: async <D = any>(col: string, id: string): Promise<D | null> => {
              const key = `${col}/${id}`;
              const entry = this.getCol(col).get(id);
              readSet.set(key, entry ? entry.version : 0);
              return entry ? structuredClone(entry.data) : null;
            },
            set: (col: string, id: string, data: any) => {
              pendingWrites.push({ op: 'set', col, id, data: structuredClone(data) });
            },
            update: (col: string, id: string, patch: Record<string, any>) => {
              pendingWrites.push({ op: 'update', col, id, patch: structuredClone(patch) });
            },
            delete: (col: string, id: string) => {
              pendingWrites.push({ op: 'delete', col, id });
            },
          };

          const result = await work(tx);

          // Force realistic overlap window so Promise.all parallel callers truly contend
          if (this.yieldMsBetweenReadAndWrite > 0) {
            await new Promise((r) => setTimeout(r, this.yieldMsBetweenReadAndWrite));
          }

          // Validate MVCC read set versions atomically before commit
          let conflicted = false;
          for (const [key, expectedVersion] of readSet.entries()) {
            const [col, id] = key.split('/');
            const live = this.getCol(col).get(id);
            const liveVersion = live ? live.version : 0;
            if (liveVersion !== expectedVersion) {
              conflicted = true;
              break;
            }
          }

          if (conflicted) {
            if (mvccAttempt < MAX_MVCC_RETRIES - 1) {
              continue; // Retry transaction with fresh snapshot (matches Firestore runTransaction)
            }
            const err: any = new Error('Transaction aborted due to contention');
            err.code = 'aborted';
            throw err;
          }

          // Optional hard write failure mid-commit -> verify zero partial state
          if (this.injectHardCommitError) {
            const msg = this.injectHardCommitError;
            this.injectHardCommitError = null;
            throw new Error(msg);
          }

          // Atomic all-or-nothing commit
          for (const w of pendingWrites) {
            const colMap = this.getCol(w.col);
            const prev = colMap.get(w.id);
            const nextVer = (prev?.version || 0) + 1;
            if (w.op === 'set') {
              colMap.set(w.id, { version: nextVer, data: w.data });
            } else if (w.op === 'update') {
              if (!prev) throw new Error(`Missing document ${w.col}/${w.id}`);
              colMap.set(w.id, { version: nextVer, data: { ...prev.data, ...w.patch } });
            } else if (w.op === 'delete') {
              colMap.delete(w.id);
            }
          }
          return result;
        }
        throw new Error('Transaction failed after retries');
      },
    };
  }
}

// ============================================================================
// SYNTHETIC FIXTURES (ZERO LIVE DATABASE ACCESS)
// ============================================================================

function makePilgrim(overrides: Partial<Pilgrim> & { id: string }): Pilgrim {
  const { id, ...rest } = overrides;
  return {
    id,
    nationalId: rest.nationalId || '1011223344',
    registrationReference: rest.registrationReference || 'QM-1448-1001',
    firstName: rest.firstName || 'محمد',
    secondName: rest.secondName || 'أحمد',
    thirdName: rest.thirdName || 'علي',
    lastName: rest.lastName || 'الحسن',
    gender: rest.gender || 'ذكر',
    mobile: rest.mobile || '0501234567',
    selectedPackage: rest.selectedPackage || 'باقة القائم البرية (الباص)',
    packageType: rest.packageType || 'حافلة',
    status: rest.status || 'مقبول ومؤكد',
    seasonYear: rest.seasonYear || '1448',
    paymentReportedByPilgrim: rest.paymentReportedByPilgrim ?? true,
    vaccinationCompleted: rest.vaccinationCompleted ?? true,
    ...rest,
  } as Pilgrim;
}

function makeBus(overrides: Partial<OperationalBus> & { id: string }): OperationalBus {
  const { id, ...rest } = overrides;
  return {
    id,
    busNumber: rest.busNumber || 'B-01',
    driverName: rest.driverName || 'خالد السائق',
    driverPhone: rest.driverPhone || '0551112222',
    supervisorName: rest.supervisorName || 'مشرف الحافلة',
    capacity: rest.capacity ?? 49,
    assemblyPoint: rest.assemblyPoint || 'الأحساء - البوابة الشرقية',
    departureDateTime: rest.departureDateTime || '2027-05-20T06:00',
    seasonYear: rest.seasonYear || '1448',
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
    ...rest,
  };
}

function makeFlight(overrides: Partial<OperationalFlight> & { id: string }): OperationalFlight {
  const { id, ...rest } = overrides;
  return {
    id,
    airline: rest.airline || 'الخطوط السعودية',
    flightNumber: rest.flightNumber || 'SV-1448',
    direction: rest.direction || 'ذهاب وعودة',
    departureDate: rest.departureDate || '2027-05-21',
    departureTime: rest.departureTime || '08:30',
    departureAirport: rest.departureAirport || 'DMM',
    arrivalAirport: rest.arrivalAirport || 'JED',
    defaultBaggage: rest.defaultBaggage || '23kg + 7kg',
    passengers: rest.passengers || {},
    seasonYear: rest.seasonYear || '1448',
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
    ...rest,
  };
}

function makeHotel(overrides: Partial<OperationalHotel> & { id: string }): OperationalHotel {
  const { id, ...rest } = overrides;
  return {
    id,
    hotelName: rest.hotelName || 'فندق برج الساعة مكة',
    buildingName: rest.buildingName || 'البرج أ',
    managerName: rest.managerName || 'مدير التسكين',
    location: rest.location || 'مكة المكرمة',
    checkInDate: rest.checkInDate || '2027-05-22',
    checkOutDate: rest.checkOutDate || '2027-05-28',
    rooms: rest.rooms || [
      {
        id: 'rm_101',
        roomNumber: '101',
        floor: '1',
        capacity: 2,
        bedsCount: 2,
        genderPolicy: 'ذكر',
      },
      {
        id: 'rm_102',
        roomNumber: '102',
        floor: '1',
        capacity: 4,
        bedsCount: 4,
        genderPolicy: 'أنثى',
      },
    ],
    seasonYear: rest.seasonYear || '1448',
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
    ...rest,
  };
}

function makeGroup(overrides: Partial<OperationalGroup> & { id: string }): OperationalGroup {
  const { id, ...rest } = overrides;
  return {
    id,
    groupNumber: rest.groupNumber || 'G-01',
    name: rest.name || 'مجموعة القائم البرية 1',
    packageTitle: rest.packageTitle || 'باقة القائم البرية (الباص)',
    supervisorName: rest.supervisorName || 'المشرف سالم',
    capacity: rest.capacity ?? 50,
    seasonYear: rest.seasonYear || '1448',
    transferLogs: rest.transferLogs || [],
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
    ...rest,
  };
}

// ============================================================================
// TEST HARNESS RUNNER
// ============================================================================

interface TestResult {
  name: string;
  section: string;
  passed: boolean;
  error?: string;
}

const results: TestResult[] = [];

async function runCase(section: string, name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    results.push({ section, name, passed: true });
    console.log(`✅ [${section}] ${name}`);
  } catch (err: any) {
    results.push({ section, name, passed: false, error: err?.stack || err?.message || String(err) });
    console.error(`❌ [${section}] ${name}: ${err?.message || err}`);
  }
}

async function main() {
  // Build isolated HTTP test server for real Express CRM + Operations APIs
  const store = new InMemoryMvccStore();
  let crmConfig: CrmSettingsConfig = createDefaultCrmConfig();
  const journeySyncLog: Array<{ ticketId: string; title: string }> = [];

  const pA = makePilgrim({
    id: 'p_A',
    nationalId: '1011111111',
    registrationReference: 'QM-48-AAA',
    firstName: 'أحمد',
    lastName: 'العلوي',
    gender: 'ذكر',
  });
  const pB = makePilgrim({
    id: 'p_B',
    nationalId: '1022222222',
    registrationReference: 'QM-48-BBB',
    firstName: 'حسين',
    lastName: 'الموسوي',
    gender: 'ذكر',
  });
  const pC = makePilgrim({
    id: 'p_C',
    nationalId: '1033333333',
    registrationReference: 'QM-48-CCC',
    firstName: 'فاطمة',
    lastName: 'الزهراء',
    gender: 'أنثى',
    selectedPackage: 'باقة الطيران المباشر',
    packageType: 'طيران',
  });
  const pD = makePilgrim({
    id: 'p_D',
    nationalId: '1044444444',
    registrationReference: 'QM-48-DDD',
    firstName: 'علي',
    lastName: 'النجفي',
    gender: 'ذكر',
  });
  const pCancelled = makePilgrim({
    id: 'p_CANCELLED',
    nationalId: '1099999999',
    registrationReference: 'QM-48-XXX',
    firstName: 'سعيد',
    lastName: 'الملغي',
    status: 'معتذر',
  });

  [pA, pB, pC, pD, pCancelled].forEach((p) => store.seed('pilgrims', p.id, p));

  const bus1 = makeBus({ id: 'bus_1', busNumber: 'B-01', capacity: 2 });
  const bus2 = makeBus({ id: 'bus_2', busNumber: 'B-02', capacity: 49 });
  store.seed('operational_buses', bus1.id, bus1);
  store.seed('operational_buses', bus2.id, bus2);

  const fl1 = makeFlight({ id: 'fl_1', flightNumber: 'SV-101' });
  const fl2 = makeFlight({ id: 'fl_2', flightNumber: 'SV-202' });
  store.seed('operational_flights', fl1.id, fl1);
  store.seed('operational_flights', fl2.id, fl2);

  const hotelMakkah = makeHotel({ id: 'hot_makkah', hotelName: 'فندق مكة الملكي', location: 'مكة المكرمة' });
  const hotelMadinah = makeHotel({
    id: 'hot_madinah',
    hotelName: 'فندق المدينة المنورة',
    location: 'المدينة المنورة',
    rooms: [
      {
        id: 'rm_201',
        roomNumber: '201',
        floor: '2',
        capacity: 2,
        bedsCount: 2,
        genderPolicy: 'ذكر',
      },
    ],
  });
  store.seed('operational_hotels', hotelMakkah.id, hotelMakkah);
  store.seed('operational_hotels', hotelMadinah.id, hotelMadinah);

  const grpBus = makeGroup({
    id: 'grp_bus',
    groupNumber: 'G-01',
    name: 'مجموعة الباص 1',
    packageTitle: 'باقة القائم البرية (الباص)',
    capacity: 2,
  });
  const grpAir = makeGroup({
    id: 'grp_air',
    groupNumber: 'G-AIR',
    name: 'مجموعة الطيران 1',
    packageTitle: 'باقة الطيران المباشر',
    capacity: 10,
  });
  store.seed('operational_groups', grpBus.id, grpBus);
  store.seed('operational_groups', grpAir.id, grpAir);

  // Synthetic CrmDataAdapter backed by InMemoryMvccStore
  const crmAdapter: CrmDataAdapter = {
    async verifyPilgrimIdentity(nationalId, registrationReference) {
      const cleanNat = nationalId.trim();
      const cleanRef = registrationReference.trim().toUpperCase();
      const all = store.listRaw<Pilgrim>('pilgrims');
      return (
        all.find(
          (p) =>
            !p.isDeleted &&
            p.nationalId === cleanNat &&
            String(p.registrationReference || '').toUpperCase() === cleanRef
        ) || null
      );
    },
    async listAllTickets() {
      return store.listRaw<CrmTicket>('crm_tickets');
    },
    async listTicketsByPilgrim(pilgrim) {
      return filterTicketsForPilgrim(store.listRaw<CrmTicket>('crm_tickets'), pilgrim);
    },
    async getTicketById(ticketId) {
      return store.readRaw<CrmTicket>('crm_tickets', ticketId);
    },
    async saveTicket(ticket) {
      store.seed('crm_tickets', ticket.id, ticket);
      return ticket;
    },
    async mutateTicketAtomic(ticketId, mutator) {
      return store.createDriver().runTransaction(async (tx) => {
        const live = await tx.get<CrmTicket>('crm_tickets', ticketId);
        if (!live) return null;
        const updated = mutator(live);
        tx.set('crm_tickets', ticketId, updated);
        return updated;
      });
    },
    async getConfig() {
      return structuredClone(crmConfig);
    },
    async saveConfig(next) {
      crmConfig = structuredClone(next);
      return crmConfig;
    },
    async getPilgrimById(pilgrimId) {
      return store.readRaw<Pilgrim>('pilgrims', pilgrimId);
    },
    async syncJourneyTimeline(ticket, title) {
      journeySyncLog.push({ ticketId: ticket.id, title });
    },
  };

  // Synthetic OperationsServerAdapter backed by InMemoryMvccStore
  const opsAdapter: OperationsServerAdapter = {
    txDriver: store.createDriver(),
    async loadLiveInventory() {
      return {
        pilgrims: store.listRaw<Pilgrim>('pilgrims'),
        buses: store.listRaw<OperationalBus>('operational_buses'),
        flights: store.listRaw<OperationalFlight>('operational_flights'),
        hotels: store.listRaw<OperationalHotel>('operational_hotels'),
        groups: store.listRaw<OperationalGroup>('operational_groups'),
      };
    },
  };

  // Role-based test authenticator using header `x-test-role`
  const verifyAdminMock = async (
    req: express.Request
  ): Promise<{ ok: boolean; admin?: VerifiedAdminContext; status?: number; error?: string }> => {
    const roleHeader = req.header('x-test-role');
    if (!roleHeader) {
      return { ok: false, status: 401, error: 'مطلوب تسجيل دخول معتمد.' };
    }
    const role = decodeURIComponent(roleHeader) as OfficialAdminRole;
    return {
      ok: true,
      admin: {
        uid: `adm_${role}`,
        email: 'audit@alqaem.example',
        isAnonymous: false,
        adminName: `موظف ${role}`,
        adminRole: role,
        canManageAdvisor: role === 'الإدارة العامة',
        canManageSettings: role === 'الإدارة العامة',
      },
    };
  };

  const app = express();
  app.use(express.json());
  registerCrmRoutes(app, { adapter: crmAdapter, verifyAdmin: verifyAdminMock });
  registerOperationsRoutes(app, { adapter: opsAdapter, verifyAdmin: verifyAdminMock });

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const api = async (
    method: string,
    path: string,
    options: { body?: any; role?: OfficialAdminRole; headers?: Record<string, string> } = {}
  ) => {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    };
    if (options.role) {
      headers['x-test-role'] = encodeURIComponent(options.role);
    }
    const resp = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
    const json = await resp.json().catch(() => ({}));
    return { status: resp.status, body: json };
  };

  try {
    // =========================================================================
    // SECTION A: PHASE 4 — CRM (مركز خدمة الحجاج)
    // =========================================================================

    let ticketAId = '';
    let ticketBId = '';

    await runCase('Phase 4 - CRM', '1. Pilgrim creates ticket via authenticated server API + journey timeline syncs', async () => {
      const r1 = await api('POST', '/api/crm/pilgrim/tickets', {
        body: {
          nationalId: pA.nationalId,
          registrationReference: pA.registrationReference,
          categoryId: 'cat_housing',
          subject: 'طلب تأكيد غرفة مكة',
          description: 'أرغب في التأكد من الدور الأرضي لكبير السن.',
          attachments: [{ name: 'تقرير طبي', url: 'https://cdn.alqaem.example/med.pdf' }],
        },
      });
      assert.equal(r1.status, 201);
      assert.equal(r1.body.ok, true);
      assert.equal(r1.body.ticket.pilgrimId, pA.id);
      assert.equal(r1.body.ticket.status, 'جديد');
      ticketAId = r1.body.ticket.id;
      assert.ok(journeySyncLog.some((j) => j.ticketId === ticketAId));

      // Create a second ticket owned by Pilgrim B
      const r2 = await api('POST', '/api/crm/pilgrim/tickets', {
        body: {
          nationalId: pB.nationalId,
          registrationReference: pB.registrationReference,
          categoryId: 'cat_finance',
          subject: 'استفسار عن دفعة السداد',
          description: 'هل وصلت الدفعة الثانية؟',
        },
      });
      assert.equal(r2.status, 201);
      ticketBId = r2.body.ticket.id;
    });

    await runCase('Phase 4 - CRM', '2. Safe attachments validation blocks javascript:, data:, http:, and path traversal', async () => {
      assert.equal(isSafeAttachmentUrl('https://cdn.alqaem.org/file.pdf'), true);
      assert.equal(isSafeAttachmentUrl('/api/media/abc123.jpg'), true);
      assert.equal(isSafeAttachmentUrl('javascript:alert(1)'), false);
      assert.equal(isSafeAttachmentUrl('data:text/html;base64,PHNjcmlwdD4='), false);
      assert.equal(isSafeAttachmentUrl('http://insecure.example/a.pdf'), false);
      assert.equal(isSafeAttachmentUrl('/api/media/../../etc/passwd'), false);

      const badAttResp = await api('POST', '/api/crm/pilgrim/tickets', {
        body: {
          nationalId: pA.nationalId,
          registrationReference: pA.registrationReference,
          categoryId: 'cat_general',
          subject: 'مرفق خبيث',
          description: 'اختبار رفض رابط javascript',
          attachments: [{ name: 'xss', url: 'javascript:alert(1)' }],
        },
      });
      assert.equal(badAttResp.status, 400);
    });

    await runCase('Phase 4 - CRM', '3. Strict Pilgrim Isolation & IDOR PoC (401 on wrong ref, 403 on cross-pilgrim read/reply/rate)', async () => {
      // Unauthenticated / forged reference -> 401
      const wrongRef = await api('POST', '/api/crm/pilgrim/tickets/list', {
        body: { nationalId: pA.nationalId, registrationReference: 'WRONG-REF' },
      });
      assert.equal(wrongRef.status, 401);

      // Pilgrim A lists tickets -> sees ONLY Ticket A, never Ticket B
      const listA = await api('POST', '/api/crm/pilgrim/tickets/list', {
        body: { nationalId: pA.nationalId, registrationReference: pA.registrationReference },
      });
      assert.equal(listA.status, 200);
      assert.equal(listA.body.tickets.length, 1);
      assert.equal(listA.body.tickets[0].id, ticketAId);

      // IDOR PoC 1: Pilgrim A tries to fetch Pilgrim B's ticket by ID -> 403
      const idorGet = await api('POST', '/api/crm/pilgrim/tickets/get', {
        body: {
          nationalId: pA.nationalId,
          registrationReference: pA.registrationReference,
          ticketId: ticketBId,
        },
      });
      assert.equal(idorGet.status, 403);

      // IDOR PoC 2: Pilgrim A tries to reply on Pilgrim B's ticket -> 403
      const idorReply = await api('POST', `/api/crm/pilgrim/tickets/${ticketBId}/reply`, {
        body: {
          nationalId: pA.nationalId,
          registrationReference: pA.registrationReference,
          body: 'محاولة حقن رد في تذكرة حاج آخر',
        },
      });
      assert.equal(idorReply.status, 403);

      // IDOR PoC 3: Pilgrim A tries to rate Pilgrim B's ticket -> 403
      const idorRate = await api('POST', `/api/crm/pilgrim/tickets/${ticketBId}/rate`, {
        body: {
          nationalId: pA.nationalId,
          registrationReference: pA.registrationReference,
          rating: 1,
        },
      });
      assert.equal(idorRate.status, 403);
    });

    await runCase('Phase 4 - CRM', '4. Internal notes vs pilgrim replies separation + concurrent replies atomic (0 lost messages)', async () => {
      // Staff posts 1 internal note AND 1 public reply simultaneously!
      const [internalResp, publicResp] = await Promise.all([
        api('POST', `/api/crm/staff/tickets/${ticketAId}/reply`, {
          role: 'الإشراف المكتبي',
          body: { body: 'ملاحظة داخلية سرية للإدارة فقط', isInternalNote: true },
        }),
        api('POST', `/api/crm/staff/tickets/${ticketAId}/reply`, {
          role: 'الإدارة العامة',
          body: { body: 'تم استلام طلبكم وسيتم الترتيب للدور الأرضي.', isInternalNote: false },
        }),
      ]);
      assert.equal(internalResp.status, 200);
      assert.equal(publicResp.status, 200);

      // Verify zero lost replies in stored ticket (initial 1 + 2 concurrent = 3)
      const fullTicket = store.readRaw<CrmTicket>('crm_tickets', ticketAId)!;
      assert.equal(fullTicket.messages.length, 3);
      assert.equal(fullTicket.messages.filter((m) => m.isInternalNote).length, 1);

      // Verify Pilgrim A receives sanitized ticket with internal note completely stripped
      const pilgrimView = await api('POST', '/api/crm/pilgrim/tickets/get', {
        body: {
          nationalId: pA.nationalId,
          registrationReference: pA.registrationReference,
          ticketId: ticketAId,
        },
      });
      assert.equal(pilgrimView.status, 200);
      assert.equal(pilgrimView.body.ticket.messages.length, 2);
      assert.ok(pilgrimView.body.ticket.messages.every((m: any) => !m.isInternalNote));
      assert.equal(pilgrimView.body.ticket.editHistory, undefined);
    });

    await runCase('Phase 4 - CRM', '5. Department transfer enforces mandatory reason & writes audit trail', async () => {
      // Reject empty reason
      const noReason = await api('POST', `/api/crm/staff/tickets/${ticketAId}/transfer`, {
        role: 'الإشراف المكتبي',
        body: { toDepartment: 'الإشراف المالي', reason: '   ' },
      });
      assert.equal(noReason.status, 400);

      // Valid transfer with reason
      const okTransfer = await api('POST', `/api/crm/staff/tickets/${ticketAId}/transfer`, {
        role: 'الإشراف المكتبي',
        body: {
          toDepartment: 'مسؤول السكن',
          toAssigneeName: 'مسؤول التسكين',
          reason: 'التحقق من توفر غرفة في الدور الأرضي',
        },
      });
      assert.equal(okTransfer.status, 200);
      assert.equal(okTransfer.body.ticket.department, 'مسؤول السكن');
      assert.equal(okTransfer.body.ticket.transferHistory.length, 1);
      assert.equal(okTransfer.body.ticket.transferHistory[0].reason, 'التحقق من توفر غرفة في الدور الأرضي');
    });

    await runCase('Phase 4 - CRM', '6. Ticket lifecycle: Edit (audit trail) -> Resolve -> Close -> Reopen (clears resolvedAt/closedAt)', async () => {
      // Edit priority & subject
      const editResp = await api('PATCH', `/api/crm/staff/tickets/${ticketAId}`, {
        role: 'الإدارة العامة',
        body: { priority: 'عاجل', subject: 'طلب غرفة دور أرضي لكبير سن (عاجل)' },
      });
      assert.equal(editResp.status, 200);
      assert.equal(editResp.body.ticket.priority, 'عاجل');
      assert.ok((editResp.body.ticket.editHistory?.length || 0) >= 2);

      // Reject invalid status enum
      const invalidStatus = await api('PATCH', `/api/crm/staff/tickets/${ticketAId}`, {
        role: 'الإدارة العامة',
        body: { status: 'حالة_وهمية' },
      });
      assert.equal(invalidStatus.status, 400);

      // Resolve & Close
      const closeResp = await api('PATCH', `/api/crm/staff/tickets/${ticketAId}`, {
        role: 'الإدارة العامة',
        body: { status: 'مغلق' },
      });
      assert.equal(closeResp.status, 200);
      assert.ok(closeResp.body.ticket.closedAt);
      assert.ok(closeResp.body.ticket.resolvedAt);

      // Reopen ticket
      const reopenResp = await api('PATCH', `/api/crm/staff/tickets/${ticketAId}`, {
        role: 'الإدارة العامة',
        body: { status: 'قيد المعالجة', reopenReason: 'طلب الحاج تأكيد رقم السرير أيضاً' },
      });
      assert.equal(reopenResp.status, 200);
      assert.equal(reopenResp.body.wasReopened, true);
      assert.equal(reopenResp.body.ticket.reopenCount, 1);
      assert.equal(reopenResp.body.ticket.closedAt, undefined);
      assert.equal(reopenResp.body.ticket.resolvedAt, undefined);
      assert.ok(reopenResp.body.ticket.reopenedAt);
    });

    await runCase('Phase 4 - CRM', '7. Service rating strictly bound to owned resolved/closed ticket + valid 1..5 range', async () => {
      // Ticket A is currently reopened ('قيد المعالجة') -> rating MUST be rejected (400)
      const rateOpen = await api('POST', `/api/crm/pilgrim/tickets/${ticketAId}/rate`, {
        body: {
          nationalId: pA.nationalId,
          registrationReference: pA.registrationReference,
          rating: 5,
        },
      });
      assert.equal(rateOpen.status, 400);

      // Resolve Ticket A
      const resolveResp = await api('PATCH', `/api/crm/staff/tickets/${ticketAId}`, {
        role: 'الإدارة العامة',
        body: { status: 'تم الحل' },
      });
      assert.equal(resolveResp.status, 200);

      // Out-of-range rating 6 -> 400
      const badScore = await api('POST', `/api/crm/pilgrim/tickets/${ticketAId}/rate`, {
        body: {
          nationalId: pA.nationalId,
          registrationReference: pA.registrationReference,
          rating: 6,
        },
      });
      assert.equal(badScore.status, 400);

      // Valid owner rating -> 200
      const goodRate = await api('POST', `/api/crm/pilgrim/tickets/${ticketAId}/rate`, {
        body: {
          nationalId: pA.nationalId,
          registrationReference: pA.registrationReference,
          rating: 5,
          comment: 'خدمة متميزة وسريعة جداً',
        },
      });
      assert.equal(goodRate.status, 200);
      assert.equal(goodRate.body.ticket.serviceRating, 5);
    });

    await runCase('Phase 4 - CRM', '8. SLA policy strictly inactive by default & unapproved rules; active ONLY when enabled + approved', async () => {
      const tOld = store.readRaw<CrmTicket>('crm_tickets', ticketBId)!;
      // Backdate ticketB by 100 hours to test SLA behavior
      const backdated: CrmTicket = {
        ...tOld,
        createdAt: new Date(Date.now() - 100 * 3600000).toISOString(),
        status: 'جديد',
      };
      const sampleRule = {
        id: 'sla_test_1',
        categoryId: 'all',
        priority: backdated.priority,
        responseTargetHours: 4,
        resolutionTargetHours: 24,
        approvedByAdmin: false,
      };

      // Default config has slaEnabled = false -> MUST be inactive
      const cfgDefault = createDefaultCrmConfig();
      assert.equal(cfgDefault.slaEnabled, false);
      const evalDefault = evaluateTicketSla(backdated, { ...cfgDefault, slaRules: [{ ...sampleRule, approvedByAdmin: true }] });
      assert.equal(evalDefault.hasApprovedSla, false);
      assert.equal(evalDefault.isOverdue, false);

      // Enabled globally, but rule NOT approvedByAdmin -> MUST remain inactive
      const cfgUnapproved: CrmSettingsConfig = {
        ...cfgDefault,
        slaEnabled: true,
        slaRules: [{ ...sampleRule, approvedByAdmin: false }],
      };
      const evalUnapproved = evaluateTicketSla(backdated, cfgUnapproved);
      assert.equal(evalUnapproved.hasApprovedSla, false);
      assert.equal(evalUnapproved.isOverdue, false);

      // Enabled globally AND approvedByAdmin = true -> detects breach accurately
      const cfgApproved: CrmSettingsConfig = {
        ...cfgDefault,
        slaEnabled: true,
        slaRules: [{ ...sampleRule, approvedByAdmin: true }],
      };
      const evalApproved = evaluateTicketSla(backdated, cfgApproved);
      assert.equal(evalApproved.hasApprovedSla, true);
      assert.equal(evalApproved.isOverdue, true);
    });

    await runCase('Phase 4 - CRM', '9. CRM 5-Role Server RBAC Matrix (config_sla_categories strictly General Admin; department scoping)', async () => {
      const nonGeneralRoles: OfficialAdminRole[] = [
        'الإشراف المكتبي',
        'الإشراف المالي',
        'الإشراف الثقافي',
        'الإشراف الديني',
      ];
      for (const role of nonGeneralRoles) {
        const cfgAttempt = await api('PUT', '/api/crm/staff/config', {
          role,
          body: { slaEnabled: true },
        });
        assert.equal(cfgAttempt.status, 403, `Expected 403 for ${role} on PUT /api/crm/staff/config`);
      }

      // General Admin succeeds on PUT /api/crm/staff/config
      const adminCfg = await api('PUT', '/api/crm/staff/config', {
        role: 'الإدارة العامة',
        body: { slaEnabled: false },
      });
      assert.equal(adminCfg.status, 200);

      // Financial Supervisor CANNOT edit/close a ticket belonging to 'النقل والسكن' (Ticket A) -> 403
      const crossDeptClose = await api('PATCH', `/api/crm/staff/tickets/${ticketAId}`, {
        role: 'الإشراف المالي',
        body: { status: 'مغلق' },
      });
      assert.equal(crossDeptClose.status, 403);

      // Financial Supervisor CAN close a ticket belonging to 'الإشراف المالي' (Ticket B) -> 200
      const ownDeptUpdate = await api('PATCH', `/api/crm/staff/tickets/${ticketBId}`, {
        role: 'الإشراف المالي',
        body: { status: 'قيد المعالجة' },
      });
      assert.equal(ownDeptUpdate.status, 200);

      // Cultural Supervisor CANNOT create new CRM tickets -> 403
      const culturalCreate = await api('POST', '/api/crm/staff/tickets', {
        role: 'الإشراف الثقافي',
        body: { pilgrimId: pA.id, subject: 'غير مصرح', description: 'اختبار صلاحيات' },
      });
      assert.equal(culturalCreate.status, 403);
    });

    // =========================================================================
    // SECTION B: PHASE 5 — OPERATIONS + MANDATORY PARALLEL CONCURRENCY SIMULATION
    // =========================================================================

    await runCase('Phase 5 - Concurrency', '10. MANDATORY Parallel Bus Seat Contention: 2 staff book Bus B-01 Seat 1 simultaneously -> 1 succeeds, 1 SEAT_TAKEN', async () => {
      const driver = store.createDriver();
      const [resA, resB] = await Promise.all([
        executeAtomicBusSeatAssignment(driver, {
          pilgrimId: pA.id,
          bus: bus1,
          targetBusNumber: 'B-01',
          targetSeatNumber: '1',
          actorName: 'موظف العمليات 1',
        }),
        executeAtomicBusSeatAssignment(driver, {
          pilgrimId: pB.id,
          bus: bus1,
          targetBusNumber: 'B-01',
          targetSeatNumber: '1',
          actorName: 'موظف العمليات 2',
        }),
      ]);

      const successes = [resA, resB].filter((r) => r.ok);
      const failures = [resA, resB].filter((r) => !r.ok);
      assert.equal(successes.length, 1, 'Exactly 1 concurrent booking must succeed');
      assert.equal(failures.length, 1, 'Exactly 1 concurrent booking must fail');
      assert.equal(failures[0].code, 'SEAT_TAKEN');

      const seatLock = store.readRaw<AllocationLockRecord>('allocation_locks', buildBusSeatLockId('B-01', '1'));
      assert.ok(seatLock);
      assert.equal(seatLock!.holderPilgrimIds.length, 1);
    });

    await runCase('Phase 5 - Concurrency', '11. MANDATORY Parallel Bus Capacity Limit (cap=2, 1 occupied): 2 staff book Seat 2A & Seat 2B -> 1 succeeds, 1 BUS_CAPACITY_EXCEEDED', async () => {
      const driver = store.createDriver();
      // Find who didn't get Seat 1 yet (either pA or pB), plus pD
      const liveA = store.readRaw<Pilgrim>('pilgrims', pA.id)!;
      const contender1 = liveA.busSeat === '1' ? pB.id : pA.id;
      const contender2 = pD.id;

      const [r1, r2] = await Promise.all([
        executeAtomicBusSeatAssignment(driver, {
          pilgrimId: contender1,
          bus: bus1,
          targetBusNumber: 'B-01',
          targetSeatNumber: '2A',
          actorName: 'موظف 1',
        }),
        executeAtomicBusSeatAssignment(driver, {
          pilgrimId: contender2,
          bus: bus1,
          targetBusNumber: 'B-01',
          targetSeatNumber: '2B',
          actorName: 'موظف 2',
        }),
      ]);

      const okList = [r1, r2].filter((r) => r.ok);
      const failList = [r1, r2].filter((r) => !r.ok);
      assert.equal(okList.length, 1);
      assert.equal(failList.length, 1);
      assert.equal(failList[0].code, 'BUS_CAPACITY_EXCEEDED');
    });

    await runCase('Phase 5 - Concurrency', '12. MANDATORY Parallel Room/Bed Contention (cap=2) + Date-Overlap + Gender Policy + Non-Overlapping Success', async () => {
      const driver = store.createDriver();
      const maleRoom101 = hotelMakkah.rooms[0]; // capacity 2, genderPolicy 'ذكور'

      // Gender mismatch: female pilgrim pC into male room -> GENDER_MISMATCH
      const genderFail = await executeAtomicRoomAssignment(driver, {
        pilgrimId: pC.id,
        hotel: hotelMakkah,
        room: maleRoom101,
        checkInDate: '2027-05-22',
        checkOutDate: '2027-05-28',
        actorName: 'موظف السكن',
      });
      assert.equal(genderFail.ok, false);
      assert.equal(genderFail.code, 'GENDER_MISMATCH');

      // Invalid date order: checkOut <= checkIn -> INVALID_DATE_RANGE
      const badDate = await executeAtomicRoomAssignment(driver, {
        pilgrimId: pA.id,
        hotel: hotelMakkah,
        room: maleRoom101,
        checkInDate: '2027-05-28',
        checkOutDate: '2027-05-22',
        actorName: 'موظف السكن',
      });
      assert.equal(badDate.ok, false);
      assert.equal(badDate.code, 'INVALID_DATE_RANGE');

      // Assign first bed to pA (May 22 - May 28)
      const firstBed = await executeAtomicRoomAssignment(driver, {
        pilgrimId: pA.id,
        hotel: hotelMakkah,
        room: maleRoom101,
        checkInDate: '2027-05-22',
        checkOutDate: '2027-05-28',
        actorName: 'موظف السكن',
      });
      assert.equal(firstBed.ok, true);

      // Parallel race for the LAST bed in Room 101 (overlapping dates May 23 - May 27): pB vs pD
      const [raceB, raceD] = await Promise.all([
        executeAtomicRoomAssignment(driver, {
          pilgrimId: pB.id,
          hotel: hotelMakkah,
          room: maleRoom101,
          checkInDate: '2027-05-23',
          checkOutDate: '2027-05-27',
          actorName: 'موظف السكن 1',
        }),
        executeAtomicRoomAssignment(driver, {
          pilgrimId: pD.id,
          hotel: hotelMakkah,
          room: maleRoom101,
          checkInDate: '2027-05-24',
          checkOutDate: '2027-05-28',
          actorName: 'موظف السكن 2',
        }),
      ]);

      const okBeds = [raceB, raceD].filter((r) => r.ok);
      const failBeds = [raceB, raceD].filter((r) => !r.ok);
      assert.equal(okBeds.length, 1, 'Exactly 1 concurrent booking for the last bed must succeed');
      assert.equal(failBeds.length, 1);
      assert.equal(failBeds[0].code, 'ROOM_CAPACITY_EXCEEDED');

      // Non-overlapping stay (May 29 - Jun 02) for the pilgrim who lost the race MUST succeed!
      const loserId = raceB.ok ? pD.id : pB.id;
      const nonOverlap = await executeAtomicRoomAssignment(driver, {
        pilgrimId: loserId,
        hotel: hotelMakkah,
        room: maleRoom101,
        checkInDate: '2027-05-29',
        checkOutDate: '2027-06-02',
        actorName: 'موظف السكن',
      });
      assert.equal(nonOverlap.ok, true);
    });

    await runCase('Phase 5 - Cleanup', '13. Flight assignment + Flight change cleans up old flight passenger map & orphaned seat/ticket locks', async () => {
      const driver = store.createDriver();
      const firstFl = await executeAtomicFlightAssignment(driver, {
        flight: fl1,
        pilgrimId: pC.id,
        ticketNumber: 'TKT-9001',
        seatNumber: '12A',
        actorName: 'موظف الطيران',
      });
      assert.equal(firstFl.ok, true);
      assert.ok(store.readRaw('allocation_locks', buildFlightSeatLockId('fl_1', '12A')));
      assert.ok(store.readRaw('allocation_locks', buildFlightTicketLockId('fl_1', 'TKT-9001')));
      assert.ok(store.readRaw<OperationalFlight>('operational_flights', 'fl_1')!.passengers[pC.id]);

      // Move pC to Flight 2 -> Flight 1 passenger & locks MUST be cleaned up!
      const secondFl = await executeAtomicFlightAssignment(driver, {
        flight: fl2,
        pilgrimId: pC.id,
        ticketNumber: 'TKT-9002',
        seatNumber: '14B',
        actorName: 'موظف الطيران',
      });
      assert.equal(secondFl.ok, true);
      assert.equal(store.readRaw('allocation_locks', buildFlightSeatLockId('fl_1', '12A')), null);
      assert.equal(store.readRaw('allocation_locks', buildFlightTicketLockId('fl_1', 'TKT-9001')), null);
      assert.equal(store.readRaw<OperationalFlight>('operational_flights', 'fl_1')!.passengers[pC.id], undefined);
      assert.ok(store.readRaw<OperationalFlight>('operational_flights', 'fl_2')!.passengers[pC.id]);
    });

    await runCase('Phase 5 - Concurrency', '14. MANDATORY Simultaneous Transfer/Edit on Same Pilgrim (expectedOpsVersion) + Cross-Department Compatibility', async () => {
      const driver = store.createDriver();
      const liveP = store.readRaw<Pilgrim>('pilgrims', pA.id)!;
      const curVer = Number((liveP as any).opsVersion || 0);

      // Cross-department compatibility: pA has a bus seat (if on B-01) -> strict transfer to Air-only group MUST be rejected
      if (liveP.busNumber || liveP.busSeat) {
        const incompat = await executeAtomicGroupTransfer(driver, {
          pilgrimId: pA.id,
          targetGroupId: grpAir.id,
          reason: 'اختبار التوافق',
          actorName: 'موظف التفويج',
          hasPermission: true,
          strictPackageCompatibility: true,
        });
        assert.equal(incompat.ok, false);
        assert.equal(incompat.code, 'PACKAGE_COMPATIBILITY_MISMATCH');
      }

      // 2 staff simultaneously transfer pA with the same expectedOpsVersion -> 1 succeeds, 1 CONCURRENT_EDIT_CONFLICT
      const [t1, t2] = await Promise.all([
        executeAtomicGroupTransfer(driver, {
          pilgrimId: pA.id,
          targetGroupId: grpBus.id,
          reason: 'نقل من الموظف الأول',
          actorName: 'موظف 1',
          hasPermission: true,
          expectedOpsVersion: curVer,
        }),
        executeAtomicGroupTransfer(driver, {
          pilgrimId: pA.id,
          targetGroupId: grpBus.id,
          reason: 'نقل من الموظف الثاني',
          actorName: 'موظف 2',
          hasPermission: true,
          expectedOpsVersion: curVer,
        }),
      ]);

      const okT = [t1, t2].filter((r) => r.ok);
      const failT = [t1, t2].filter((r) => !r.ok);
      assert.equal(okT.length, 1);
      assert.equal(failT.length, 1);
      assert.equal(failT[0].code, 'CONCURRENT_EDIT_CONFLICT');
    });

    await runCase('Phase 5 - Reliability', '15. Transient failure auto-retry succeeds & hard commit failure rolls back 100% (zero partial state)', async () => {
      const driver = store.createDriver();

      // Inject 1 transient 'aborted' error -> should retry automatically and succeed
      store.injectTransientErrorsRemaining = 1;
      const retryRes = await executeAtomicRoomAssignment(driver, {
        pilgrimId: pA.id,
        hotel: hotelMadinah,
        room: hotelMadinah.rooms[0],
        checkInDate: '2027-06-03',
        checkOutDate: '2027-06-06',
        actorName: 'موظف السكن',
      });
      assert.equal(retryRes.ok, true);
      assert.ok((retryRes.attempts || 0) >= 2, 'Should have retried transient failure');

      // Inject hard failure mid-commit on bus transfer for pD -> verify 0 partial writes!
      const beforePilgrimD = store.readRaw<Pilgrim>('pilgrims', pD.id)!;
      const beforeLock = store.readRaw('allocation_locks', buildBusSeatLockId('B-02', '25'));
      store.injectHardCommitError = 'SIMULATED_STORAGE_OUTAGE';
      const hardFail = await executeAtomicBusSeatAssignment(driver, {
        pilgrimId: pD.id,
        bus: bus2,
        targetBusNumber: 'B-02',
        targetSeatNumber: '25',
        actorName: 'موظف النقل',
      });
      assert.equal(hardFail.ok, false);
      assert.deepEqual(store.readRaw<Pilgrim>('pilgrims', pD.id), beforePilgrimD);
      assert.equal(store.readRaw('allocation_locks', buildBusSeatLockId('B-02', '25')), beforeLock);
    });

    // =========================================================================
    // SECTION C: BULK EXCEL IMPORT (ALL 6 SCENARIOS + ALL-OR-NOTHING + RBAC)
    // =========================================================================

    await runCase('Bulk Excel Import', '16. Scenario 1 (Fully Valid) validates 0 errors & commits atomically via server API', async () => {
      const validRows = [
        {
          identifier: pD.nationalId,
          busNumber: 'B-02',
          busSeat: '10',
          roomNumberMina: 'M-101',
          checkInDate: '2027-06-01',
          checkOutDate: '2027-06-05',
        },
      ];
      const valResp = await api('POST', '/api/operations/bulk-import/validate', {
        role: 'الإشراف المكتبي',
        body: { rows: validRows },
      });
      assert.equal(valResp.status, 200);
      assert.equal(valResp.body.summary.errorRows, 0);
      assert.equal(valResp.body.summary.validRows, 1);

      const commitResp = await api('POST', '/api/operations/bulk-import/commit', {
        role: 'الإشراف المكتبي',
        body: { rows: validRows, mode: 'all_or_nothing' },
      });
      assert.equal(commitResp.status, 200);
      assert.equal(commitResp.body.acceptedCount, 1);
      assert.equal(commitResp.body.rejectedCount, 0);
      assert.equal(store.readRaw<Pilgrim>('pilgrims', pD.id)!.busNumber, 'B-02');
      assert.equal(store.readRaw<Pilgrim>('pilgrims', pD.id)!.busSeat, '10');
    });

    await runCase('Bulk Excel Import', '17. Scenarios 2-6: Missing fields, Duplicate IDs, Conflicts, Invalid dates, Out-of-capacity (Row+Col+Reason)', async () => {
      const inv = await opsAdapter.loadLiveInventory();
      const mixedRows = [
        // Row 2 — Scenario 2: Missing identifier
        { identifier: '', busNumber: 'B-02', busSeat: '11' },
        // Row 3 & Row 4 — Scenario 3: Duplicate IDs in same file (pB twice)
        { identifier: pB.nationalId, busNumber: 'B-02', busSeat: '12' },
        { identifier: pB.nationalId, busNumber: 'B-02', busSeat: '13' },
        // Row 5 — Scenario 4: Conflict with live bus seat (B-02 Seat 10 already assigned to pD) + live flight ticket TKT-9002
        {
          identifier: pA.nationalId,
          busNumber: 'B-02',
          busSeat: '10',
          flightNumber: 'SV-202',
          flightTicketNumber: 'TKT-9002',
        },
        // Row 6 — Scenario 5: Invalid dates (2027-02-30 impossible calendar date + checkOut <= checkIn)
        {
          identifier: pC.nationalId,
          checkInDate: '2027-02-30',
          checkOutDate: '2027-02-20',
        },
        // Row 7 — Scenario 6: Out-of-capacity bus seat (99 > capacity 49)
        {
          identifier: pD.nationalId,
          busNumber: 'B-02',
          busSeat: '99',
        },
      ];

      const summary = validateBulkOperationsRows({
        rawRows: mixedRows,
        pilgrims: inv.pilgrims,
        buses: inv.buses,
        hotels: inv.hotels,
        groups: inv.groups,
        flights: inv.flights,
      });

      assert.equal(summary.errorRows, 5); // Rows 2, 4, 5, 6, 7 have errors; Row 3 is valid first occurrence
      const byRow = new Map(summary.rows.map((r) => [r.rowIndex, r]));

      // Verify exact Row + Column + Reason on every scenario
      assert.ok(byRow.get(2)!.cellErrors.some((e) => e.column === 'identifier' && e.columnLabel));
      assert.ok(byRow.get(4)!.cellErrors.some((e) => e.column === 'identifier' && e.reason.includes('تكرار')));
      assert.ok(byRow.get(5)!.cellErrors.some((e) => e.column === 'busSeat'));
      assert.ok(byRow.get(5)!.cellErrors.some((e) => e.column === 'flightTicketNumber'));
      assert.ok(byRow.get(6)!.cellErrors.some((e) => e.column === 'checkInDate'));
      assert.ok(byRow.get(7)!.cellErrors.some((e) => e.column === 'busSeat'));
    });

    await runCase('Bulk Excel Import', '18. Strict All-or-Nothing Commit & Server Re-Validation (1 valid + 1 invalid -> HTTP 422, 0 DB writes)', async () => {
      const beforeB = store.readRaw<Pilgrim>('pilgrims', pB.id)!;
      const resp = await api('POST', '/api/operations/bulk-import/commit', {
        role: 'الإدارة العامة',
        body: {
          mode: 'all_or_nothing',
          rows: [
            { identifier: pB.nationalId, roomNumberMina: 'M-205' },
            { identifier: pD.nationalId, busNumber: 'B-02', busSeat: '999' }, // invalid
          ],
        },
      });
      assert.equal(resp.status, 422);
      assert.equal(resp.body.acceptedCount, 0);
      assert.equal(store.readRaw<Pilgrim>('pilgrims', pB.id)!.roomNumberMina, beforeB.roomNumberMina);
    });

    // =========================================================================
    // SECTION D: OPERATIONS 5-ROLE SERVER RBAC MATRIX
    // =========================================================================

    await runCase('RBAC & Security', '19. Operations 5-Role Server RBAC Matrix (General & Office allowed; Financial/Cultural/Religious denied 403)', async () => {
      const deniedRoles: OfficialAdminRole[] = ['الإشراف المالي', 'الإشراف الثقافي', 'الإشراف الديني'];
      for (const role of deniedRoles) {
        const rBus = await api('POST', '/api/operations/bus/assign', {
          role,
          body: { pilgrimId: pD.id, bus: bus2, targetBusNumber: 'B-02', targetSeatNumber: '15' },
        });
        assert.equal(rBus.status, 403, `Expected 403 for ${role} on /api/operations/bus/assign`);

        const rGrp = await api('POST', '/api/operations/groups/transfer', {
          role,
          body: { pilgrimId: pD.id, targetGroupId: grpBus.id, reason: 'اختبار' },
        });
        assert.equal(rGrp.status, 403, `Expected 403 for ${role} on /api/operations/groups/transfer`);

        const rImp = await api('POST', '/api/operations/bulk-import/commit', {
          role,
          body: { rows: [{ rowIndex: 2, pilgrimIdentifier: pD.nationalId, roomNumberMina: 'M-9' }] },
        });
        assert.equal(rImp.status, 403, `Expected 403 for ${role} on /api/operations/bulk-import/commit`);
      }

      // Unauthenticated request -> 401
      const unauth = await api('POST', '/api/operations/bus/assign', {
        body: { pilgrimId: pD.id, bus: bus2, targetBusNumber: 'B-02', targetSeatNumber: '15' },
      });
      assert.equal(unauth.status, 401);
    });

    // =========================================================================
    // SECTION E: 5-MODULE DATA UNIFICATION + COMMAND CENTER RECONCILIATION
    // =========================================================================

    await runCase('5-Module Sync & KPIs', '20. Single Source of Truth across CRM, Operations, Journey File, Command Center & Pilgrim Portal + Excludes Cancelled', async () => {
      // Seed a CRM ticket for the CANCELLED pilgrim to verify Command Center excludes cancelled pilgrims' tickets!
      const cancelledTicket = buildNewCrmTicket({
        pilgrim: pCancelled,
        category: crmConfig.categories[0],
        subject: 'طلب لحاج ملغي',
        description: 'يجب استبعاده من مؤشرات مركز القيادة',
        priority: 'عاجل',
        createdByType: 'staff',
        createdByName: 'الإدارة',
        existingTickets: store.listRaw<CrmTicket>('crm_tickets'),
        config: crmConfig,
      });
      store.seed('crm_tickets', cancelledTicket.id, cancelledTicket);

      const livePilgrims = store.listRaw<Pilgrim>('pilgrims');
      const liveTickets = store.listRaw<CrmTicket>('crm_tickets');
      const liveGroups = store.listRaw<OperationalGroup>('operational_groups');
      const liveBuses = store.listRaw<OperationalBus>('operational_buses');
      const liveFlights = store.listRaw<OperationalFlight>('operational_flights');
      const liveHotels = store.listRaw<OperationalHotel>('operational_hotels');

      // 1. Operations live record for pA
      const livePA = livePilgrims.find((p) => p.id === pA.id)!;
      assert.equal(livePA.groupNumber, 'G-01');
      assert.equal(livePA.roomNumberMakkah, '101');
      assert.equal(livePA.roomNumberMadinah, '201');

      // 2. Pilgrim Journey File hydrates directly from the exact same live Pilgrim
      const reqCfg = createDefaultRequirementsConfig();
      const profileA = resolvePackageRequirementsProfile(livePA, null, reqCfg);
      const hydrated = hydrateJourneyRecordWithLivePilgrim(livePA, null, profileA);
      assert.equal(hydrated.pilgrimId, livePA.id);
      const comp = calculateJourneyCompleteness(livePA, hydrated, null, reqCfg);
      assert.ok(comp.percentage > 0);

      // 3. Pilgrim Portal session access & ticket isolation
      assert.equal(
        verifyPilgrimRecordAccess(
          { nationalId: pA.nationalId, registrationReference: pA.registrationReference! },
          livePA
        ),
        true
      );
      const portalTicketsA = filterTicketsForPilgrim(liveTickets, livePA).map(sanitizeTicketForPilgrim);
      assert.equal(portalTicketsA.length, 1);
      assert.equal(portalTicketsA[0].id, ticketAId);

      // 4. Command & Control Center 1:1 Reconciliation (excludes cancelled pilgrim pCancelled & its ticket!)
      const snap = computeCommandCenterSnapshot({
        pilgrims: livePilgrims,
        journeyRecordsMap: { [livePA.id]: hydrated },
        packages: [],
        adminUsers: [],
        activityLogs: [],
        feedback: [],
        requirementsConfig: reqCfg,
        filters: DEFAULT_COMMAND_CENTER_FILTERS,
        currentAdminUser: null,
        crmTickets: liveTickets,
        crmConfig,
        operationalGroups: liveGroups,
        operationalBuses: liveBuses,
        operationalFlights: liveFlights,
        operationalHotels: liveHotels,
      });

      // Active pilgrims = 4 (pA, pB, pC, pD); pCancelled excluded from operational counts
      assert.equal(snap.coreKpis.totalActivePilgrims, 4);
      assert.equal(snap.excludedCancelledCount, 1);

      // CRM tickets in Command Center: Ticket A ('تم الحل') + Ticket B ('قيد المعالجة') = 2 (cancelledTicket excluded!)
      assert.equal(snap.requestMetrics.total, 2);
      assert.equal(snap.requestMetrics.resolved, 1);
      assert.equal(snap.requestMetrics.inProgress, 1);

      // Phase 5 Operations KPIs 1:1 exact check
      assert.equal(snap.transportHousingKpis.totalGroupsCount, 2);
      assert.equal(snap.transportHousingKpis.groupedPilgrimsCount, 1); // pA in G-01
      assert.equal(snap.transportHousingKpis.totalBusesCount, 2);
      assert.equal(snap.transportHousingKpis.totalBusSeatsCapacity, 51); // 2 + 49
      assert.equal(snap.transportHousingKpis.assignedBusSeatsCount, 3); // 2 on B-01 + 1 (pD) on B-02
      assert.equal(snap.transportHousingKpis.totalFlightsCount, 2);
      assert.equal(snap.transportHousingKpis.totalHotelsCount, 2);
      assert.equal(snap.transportHousingKpis.totalHotelRoomsCount, 3); // 2 Makkah + 1 Madinah
      assert.equal(snap.transportHousingKpis.totalHotelBedsCapacity, 8); // (2+4) + 2
      assert.equal(snap.transportHousingKpis.occupiedHotelBedsCount, 3); // 2 physical beds in Makkah 101 (capped at room capacity) + 1 in Madinah 201
      assert.equal(snap.transportHousingKpis.hotelOccupancyRate, 38); // Math.round(3/8 * 100) = 38%

      // Verify CRM Engine metrics match raw active+all tickets accurately
      const crmMetricsAll = computeCrmMetrics(liveTickets, crmConfig);
      assert.equal(crmMetricsAll.totalTickets, 3);
      assert.equal(crmMetricsAll.avgServiceRating, 5);
      assert.equal(crmMetricsAll.ratedTicketsCount, 1);
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  const passedCount = results.filter((r) => r.passed).length;
  const failedCount = results.filter((r) => !r.passed).length;
  console.log(`\n=== Phase 4 & 5 Certification Suite Summary: ${passedCount}/${results.length} passed, ${failedCount} failed ===`);
  if (failedCount > 0) {
    process.exitCode = 1;
  }
}

void main();
