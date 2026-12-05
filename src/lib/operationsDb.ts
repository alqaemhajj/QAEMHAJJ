import type { Pilgrim } from '../types';
import type {
  OperationalBus,
  OperationalFlight,
  OperationalGroup,
  OperationalHotel,
  OperationalRoom,
} from '../types/operations';
import {
  validateBusSeatAssignment,
  validateFlightAssignment,
  validateGroupTransfer,
  validateRoomAssignment,
} from '../utils/operationsEngine';
import { safeStorage } from '../utils/safeStorage';
import { resolveApiUrl, SERVER_API_REQUIRED_ERROR } from './apiClient';
import { ADMIN_REALTIME_POLL_MS, ApiClientError } from './adminApiClient';

export const GROUPS_COLLECTION = 'operational_groups';
export const FLIGHTS_COLLECTION = 'operational_flights';
export const BUSES_COLLECTION = 'operational_buses';
export const HOTELS_COLLECTION = 'operational_hotels';
export const ALLOCATION_LOCKS_COLLECTION = 'allocation_locks';

function getOpsAdminHeaders(): Record<string, string> | null {
  try {
    const token = (safeStorage.getItem('qaem_admin_session_token') || '').trim();
    if (!token) return null;
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    };
  } catch {
    return null;
  }
}

// ============================================================================
// 1. Authenticated Server-Backed Catalog Feed & CRUD (Fail-Closed)
// ============================================================================

interface CatalogSnapshot {
  groups: OperationalGroup[];
  flights: OperationalFlight[];
  buses: OperationalBus[];
  hotels: OperationalHotel[];
}

const catalogSubscribers = {
  groups: new Set<(rows: OperationalGroup[]) => void>(),
  flights: new Set<(rows: OperationalFlight[]) => void>(),
  buses: new Set<(rows: OperationalBus[]) => void>(),
  hotels: new Set<(rows: OperationalHotel[]) => void>(),
};

let latestCatalogSnapshot: CatalogSnapshot | null = null;
let catalogPollTimer: number | null = null;
let catalogFetchInFlight = false;

function hasAnyCatalogSubscribers(): boolean {
  return (
    catalogSubscribers.groups.size > 0 ||
    catalogSubscribers.flights.size > 0 ||
    catalogSubscribers.buses.size > 0 ||
    catalogSubscribers.hotels.size > 0
  );
}

function stopCatalogPolling() {
  if (catalogPollTimer !== null && typeof window !== 'undefined') {
    window.clearInterval(catalogPollTimer);
    catalogPollTimer = null;
  }
}

async function refreshOperationsCatalogsFromServer(): Promise<void> {
  if (catalogFetchInFlight) return;
  const headers = getOpsAdminHeaders();
  if (!headers || typeof fetch !== 'function') return;
  catalogFetchInFlight = true;
  try {
    const res = await fetch(resolveApiUrl('/api/operations/catalogs'), {
      method: 'GET',
      headers,
    });
    if (res.status === 401) {
      stopCatalogPolling();
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('qaem-admin-session-expired'));
      }
      return;
    }
    if (!res.ok) return;
    const json = (await res.json()) as Partial<CatalogSnapshot>;
    const next: CatalogSnapshot = {
      groups: Array.isArray(json.groups) ? json.groups : [],
      flights: Array.isArray(json.flights) ? json.flights : [],
      buses: Array.isArray(json.buses) ? json.buses : [],
      hotels: Array.isArray(json.hotels) ? json.hotels : [],
    };
    latestCatalogSnapshot = next;
    catalogSubscribers.groups.forEach((cb) => cb(next.groups));
    catalogSubscribers.flights.forEach((cb) => cb(next.flights));
    catalogSubscribers.buses.forEach((cb) => cb(next.buses));
    catalogSubscribers.hotels.forEach((cb) => cb(next.hotels));
  } catch {
    // Fail-closed: zero direct browser Firestore reads
  } finally {
    catalogFetchInFlight = false;
  }
}

function ensureCatalogPollingStarted() {
  void refreshOperationsCatalogsFromServer();
  if (catalogPollTimer === null && typeof window !== 'undefined') {
    catalogPollTimer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (!hasAnyCatalogSubscribers()) return;
      void refreshOperationsCatalogsFromServer();
    }, ADMIN_REALTIME_POLL_MS);
  }
}

function stopCatalogPollingIfIdle() {
  if (!hasAnyCatalogSubscribers()) {
    stopCatalogPolling();
  }
}

function subscribeCatalogChannel<K extends keyof CatalogSnapshot>(
  channel: K,
  onData: (rows: CatalogSnapshot[K]) => void
): () => void {
  const headers = getOpsAdminHeaders();
  if (!headers || typeof fetch !== 'function') {
    onData([] as unknown as CatalogSnapshot[K]);
    return () => {};
  }
  const set = catalogSubscribers[channel] as Set<(rows: CatalogSnapshot[K]) => void>;
  set.add(onData);
  if (latestCatalogSnapshot) {
    onData(latestCatalogSnapshot[channel]);
  }
  ensureCatalogPollingStarted();
  return () => {
    set.delete(onData);
    stopCatalogPollingIfIdle();
  };
}

export function subscribeToOperationalGroups(onData: (rows: OperationalGroup[]) => void) {
  return subscribeCatalogChannel('groups', onData);
}

export function subscribeToOperationalFlights(onData: (rows: OperationalFlight[]) => void) {
  return subscribeCatalogChannel('flights', onData);
}

export function subscribeToOperationalBuses(onData: (rows: OperationalBus[]) => void) {
  return subscribeCatalogChannel('buses', onData);
}

export function subscribeToOperationalHotels(onData: (rows: OperationalHotel[]) => void) {
  return subscribeCatalogChannel('hotels', onData);
}

async function saveCatalogViaServer<T>(
  endpoint: string,
  responseKey: string,
  payload: T
): Promise<T> {
  const headers = getOpsAdminHeaders();
  if (!headers || typeof fetch !== 'function') {
    throw new ApiClientError(SERVER_API_REQUIRED_ERROR, 0, 'SERVER_API_REQUIRED');
  }
  try {
    const res = await fetch(resolveApiUrl(endpoint), {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    if (res.ok) {
      const json = (await res.json()) as Record<string, any>;
      void refreshOperationsCatalogsFromServer();
      return (json[responseKey] as T) || payload;
    }
    const errJson = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(errJson.error || 'تعذر حفظ البيانات عبر الخادم.');
  } catch (err: any) {
    if (err instanceof Error && err.message && !err.message.toLowerCase().includes('fetch') && !err.message.includes('ECONN')) {
      throw err;
    }
    throw new Error(SERVER_API_REQUIRED_ERROR);
  }
}

async function deleteCatalogViaServer(endpoint: string): Promise<void> {
  const headers = getOpsAdminHeaders();
  if (!headers || typeof fetch !== 'function') {
    throw new Error(SERVER_API_REQUIRED_ERROR);
  }
  try {
    const res = await fetch(resolveApiUrl(endpoint), {
      method: 'DELETE',
      headers,
    });
    if (res.ok) {
      void refreshOperationsCatalogsFromServer();
      return;
    }
    const errJson = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(errJson.error || 'تعذر حذف السجل عبر الخادم.');
  } catch (err: any) {
    if (err instanceof Error && err.message && !err.message.toLowerCase().includes('fetch') && !err.message.includes('ECONN')) {
      throw err;
    }
    throw new Error(SERVER_API_REQUIRED_ERROR);
  }
}

export async function saveOperationalGroup(group: OperationalGroup, _actorName?: string) {
  return saveCatalogViaServer('/api/operations/groups', 'group', group);
}

export async function deleteOperationalGroup(groupId: string) {
  return deleteCatalogViaServer(`/api/operations/groups/${encodeURIComponent(groupId)}`);
}

export async function saveOperationalFlight(flight: OperationalFlight, _actorName?: string) {
  return saveCatalogViaServer('/api/operations/flights', 'flight', flight);
}

export async function deleteOperationalFlight(flightId: string) {
  return deleteCatalogViaServer(`/api/operations/flights/${encodeURIComponent(flightId)}`);
}

export async function saveOperationalBus(bus: OperationalBus, _actorName?: string) {
  return saveCatalogViaServer('/api/operations/buses', 'bus', bus);
}

export async function deleteOperationalBus(busId: string) {
  return deleteCatalogViaServer(`/api/operations/buses/${encodeURIComponent(busId)}`);
}

export async function saveOperationalHotel(hotel: OperationalHotel, _actorName?: string) {
  return saveCatalogViaServer('/api/operations/hotels', 'hotel', hotel);
}

export async function deleteOperationalHotel(hotelId: string) {
  return deleteCatalogViaServer(`/api/operations/hotels/${encodeURIComponent(hotelId)}`);
}

// ============================================================================
// 2. Server-Enforced Atomic Concurrency-Safe Assignments
// ============================================================================

export async function assignBusSeatAtomic(params: {
  pilgrim: Pilgrim;
  bus: OperationalBus | null;
  targetBusNumber: string;
  targetSeatNumber: string;
  allActivePilgrims: Pilgrim[];
  actorName: string;
}): Promise<{ ok: boolean; error?: string; patch?: Partial<Pilgrim> }> {
  const preCheck = validateBusSeatAssignment({
    pilgrim: params.pilgrim,
    targetBusNumber: params.targetBusNumber,
    targetSeatNumber: params.targetSeatNumber,
    busRecord: params.bus,
    allActivePilgrims: params.allActivePilgrims,
  });
  if (!preCheck.valid) {
    return { ok: false, error: preCheck.message };
  }

  const adminHeaders = getOpsAdminHeaders();
  if (!adminHeaders || typeof fetch !== 'function') {
    return { ok: false, error: SERVER_API_REQUIRED_ERROR };
  }

  try {
    const apiRes = await fetch(resolveApiUrl('/api/operations/bus/assign'), {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        pilgrimId: params.pilgrim.id,
        busId: params.bus?.id,
        targetBusNumber: params.targetBusNumber,
        targetSeatNumber: params.targetSeatNumber,
      }),
    });
    if (apiRes.ok) {
      const json = (await apiRes.json()) as { ok: boolean; patch?: Partial<Pilgrim> };
      return { ok: true, patch: json.patch };
    }
    const errJson = (await apiRes.json().catch(() => ({}))) as { error?: string };
    return { ok: false, error: errJson.error || 'تعذر تخصيص مقعد الحافلة.' };
  } catch {
    return { ok: false, error: SERVER_API_REQUIRED_ERROR };
  }
}

export async function assignFlightPassengerAtomic(params: {
  flight: OperationalFlight;
  pilgrim: Pilgrim;
  ticketNumber: string;
  seatNumber: string;
  baggageAllowance?: string;
  notes?: string;
  actorName: string;
}): Promise<{ ok: boolean; error?: string; updatedFlight?: OperationalFlight; patch?: Partial<Pilgrim> }> {
  const preCheck = validateFlightAssignment({
    flight: params.flight,
    pilgrim: params.pilgrim,
    ticketNumber: params.ticketNumber,
    seatNumber: params.seatNumber,
  });
  if (!preCheck.valid) {
    return { ok: false, error: preCheck.message };
  }

  const adminHeaders = getOpsAdminHeaders();
  if (!adminHeaders || typeof fetch !== 'function') {
    return { ok: false, error: SERVER_API_REQUIRED_ERROR };
  }

  try {
    const apiRes = await fetch(resolveApiUrl('/api/operations/flight/assign'), {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        flightId: params.flight.id,
        pilgrimId: params.pilgrim.id,
        ticketNumber: params.ticketNumber,
        seatNumber: params.seatNumber,
        baggageAllowance: params.baggageAllowance,
        notes: params.notes,
      }),
    });
    if (apiRes.ok) {
      const json = (await apiRes.json()) as {
        ok: boolean;
        updatedFlight?: OperationalFlight;
        patch?: Partial<Pilgrim>;
      };
      return { ok: true, updatedFlight: json.updatedFlight, patch: json.patch };
    }
    const errJson = (await apiRes.json().catch(() => ({}))) as { error?: string };
    return { ok: false, error: errJson.error || 'تعذر ربط الحاج برحلة الطيران.' };
  } catch {
    return { ok: false, error: SERVER_API_REQUIRED_ERROR };
  }
}

export async function assignRoomAtomic(params: {
  pilgrim: Pilgrim;
  hotel: OperationalHotel;
  room: OperationalRoom;
  allActivePilgrims: Pilgrim[];
  checkInDate?: string;
  checkOutDate?: string;
  actorName: string;
}): Promise<{ ok: boolean; error?: string; patch?: Partial<Pilgrim> }> {
  const preCheck = validateRoomAssignment({
    pilgrim: params.pilgrim,
    hotel: params.hotel,
    room: params.room,
    allActivePilgrims: params.allActivePilgrims,
    checkInDate: params.checkInDate,
    checkOutDate: params.checkOutDate,
  });
  if (!preCheck.valid) {
    return { ok: false, error: preCheck.message };
  }

  const adminHeaders = getOpsAdminHeaders();
  if (!adminHeaders || typeof fetch !== 'function') {
    return { ok: false, error: SERVER_API_REQUIRED_ERROR };
  }

  try {
    const apiRes = await fetch(resolveApiUrl('/api/operations/housing/assign'), {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        pilgrimId: params.pilgrim.id,
        hotelId: params.hotel.id,
        roomNumber: params.room.roomNumber,
        checkInDate: params.checkInDate,
        checkOutDate: params.checkOutDate,
      }),
    });
    if (apiRes.ok) {
      const json = (await apiRes.json()) as { ok: boolean; patch?: Partial<Pilgrim> };
      return { ok: true, patch: json.patch };
    }
    const errJson = (await apiRes.json().catch(() => ({}))) as { error?: string };
    return { ok: false, error: errJson.error || 'تعذر تسكين الحاج في الغرفة.' };
  } catch {
    return { ok: false, error: SERVER_API_REQUIRED_ERROR };
  }
}

export async function transferPilgrimBetweenGroups(params: {
  pilgrim: Pilgrim;
  targetGroup: OperationalGroup;
  allActivePilgrims: Pilgrim[];
  reason: string;
  actorName: string;
  hasPermission: boolean;
  strictPackageCompatibility?: boolean;
}): Promise<{ ok: boolean; error?: string; patch?: Partial<Pilgrim> }> {
  const preCheck = validateGroupTransfer({
    pilgrim: params.pilgrim,
    targetGroup: params.targetGroup,
    allActivePilgrims: params.allActivePilgrims,
    hasPermission: params.hasPermission,
    strictPackageCompatibility: params.strictPackageCompatibility,
  });
  if (!preCheck.valid) {
    return { ok: false, error: preCheck.message };
  }

  const adminHeaders = getOpsAdminHeaders();
  if (!adminHeaders || typeof fetch !== 'function') {
    return { ok: false, error: SERVER_API_REQUIRED_ERROR };
  }

  try {
    const apiRes = await fetch(resolveApiUrl('/api/operations/groups/transfer'), {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        pilgrimId: params.pilgrim.id,
        targetGroupId: params.targetGroup.id,
        reason: params.reason,
        strictPackageCompatibility: params.strictPackageCompatibility,
      }),
    });
    if (apiRes.ok) {
      const json = (await apiRes.json()) as { ok: boolean; patch?: Partial<Pilgrim> };
      return { ok: true, patch: json.patch };
    }
    const errJson = (await apiRes.json().catch(() => ({}))) as { error?: string };
    return { ok: false, error: errJson.error || 'تعذر نقل الحاج إلى المجموعة.' };
  } catch {
    return { ok: false, error: SERVER_API_REQUIRED_ERROR };
  }
}
