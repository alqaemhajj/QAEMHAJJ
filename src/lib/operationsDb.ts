import { deleteDoc, doc, runTransaction } from 'firebase/firestore';
import { db } from './firebase';
import {
  getDocument,
  recordActivityLog,
  setDocument,
  subscribeToCollection,
  updateDocument,
} from './db';
import type { Pilgrim } from '../types';
import type { PilgrimJourneyRecord } from '../types/pilgrimJourney';
import type {
  AllocationLockRecord,
  FlightPassengerAssignment,
  GroupTransferLog,
  OperationalBus,
  OperationalFlight,
  OperationalGroup,
  OperationalHotel,
  OperationalRoom,
} from '../types/operations';
import {
  buildBusSeatLockId,
  buildFlightSeatLockId,
  buildRoomLockId,
  diffPilgrimLogisticsChanges,
  validateBusSeatAssignment,
  validateFlightAssignment,
  validateGroupTransfer,
  validateRoomAssignment,
} from '../utils/operationsEngine';
import { resolvePilgrimFullName, resolvePilgrimSeasonYear } from '../utils/pilgrimJourneyEngine';
import { detectAutomatedPilgrimNotifications } from '../utils/pilgrimPortalEngine';
import { dispatchAutomatedNotificationsForPilgrim } from './pilgrimExperienceDb';

export const GROUPS_COLLECTION = 'operational_groups';
export const FLIGHTS_COLLECTION = 'operational_flights';
export const BUSES_COLLECTION = 'operational_buses';
export const HOTELS_COLLECTION = 'operational_hotels';
export const ALLOCATION_LOCKS_COLLECTION = 'allocation_locks';

// ============================================================================
// 1. Live Subscriptions & CRUD
// ============================================================================

export function subscribeToOperationalGroups(
  onData: (rows: OperationalGroup[]) => void
) {
  return subscribeToCollection<OperationalGroup>(GROUPS_COLLECTION, onData);
}

export function subscribeToOperationalFlights(
  onData: (rows: OperationalFlight[]) => void
) {
  return subscribeToCollection<OperationalFlight>(FLIGHTS_COLLECTION, onData);
}

export function subscribeToOperationalBuses(
  onData: (rows: OperationalBus[]) => void
) {
  return subscribeToCollection<OperationalBus>(BUSES_COLLECTION, onData);
}

export function subscribeToOperationalHotels(
  onData: (rows: OperationalHotel[]) => void
) {
  return subscribeToCollection<OperationalHotel>(HOTELS_COLLECTION, onData);
}

export async function saveOperationalGroup(group: OperationalGroup, actorName: string) {
  const payload = { ...group, updatedAt: new Date().toISOString() };
  await setDocument(GROUPS_COLLECTION, payload.id, payload);
  recordActivityLog({
    adminId: actorName,
    adminName: actorName,
    category: 'إدارة الحجاج',
    action: `حفظ بيانات المجموعة ${payload.groupNumber}`,
    target: payload.name,
    details: `السعة: ${payload.capacity} | المشرف: ${payload.supervisorName}`,
  }).catch(() => {});
  return payload;
}

export async function deleteOperationalGroup(groupId: string) {
  await deleteDoc(doc(db, GROUPS_COLLECTION, groupId));
}

export async function saveOperationalFlight(flight: OperationalFlight, actorName: string) {
  const payload = { ...flight, updatedAt: new Date().toISOString() };
  await setDocument(FLIGHTS_COLLECTION, payload.id, payload);
  recordActivityLog({
    adminId: actorName,
    adminName: actorName,
    category: 'إدارة الحجاج',
    action: `حفظ بيانات رحلة الطيران ${payload.flightNumber}`,
    target: `${payload.airline} (${payload.departureAirport} -> ${payload.arrivalAirport})`,
  }).catch(() => {});
  return payload;
}

export async function deleteOperationalFlight(flightId: string) {
  await deleteDoc(doc(db, FLIGHTS_COLLECTION, flightId));
}

export async function saveOperationalBus(bus: OperationalBus, actorName: string) {
  const payload = { ...bus, updatedAt: new Date().toISOString() };
  await setDocument(BUSES_COLLECTION, payload.id, payload);
  recordActivityLog({
    adminId: actorName,
    adminName: actorName,
    category: 'إدارة الحجاج',
    action: `حفظ بيانات الحافلة ${payload.busNumber}`,
    target: `السائق: ${payload.driverName || 'غير محدد'} | السعة: ${payload.capacity}`,
  }).catch(() => {});
  return payload;
}

export async function deleteOperationalBus(busId: string) {
  await deleteDoc(doc(db, BUSES_COLLECTION, busId));
}

export async function saveOperationalHotel(hotel: OperationalHotel, actorName: string) {
  const payload = { ...hotel, updatedAt: new Date().toISOString() };
  await setDocument(HOTELS_COLLECTION, payload.id, payload);
  recordActivityLog({
    adminId: actorName,
    adminName: actorName,
    category: 'إدارة الحجاج',
    action: `حفظ بيانات السكن (${payload.location})`,
    target: `${payload.hotelName} — ${payload.rooms.length} غرفة`,
  }).catch(() => {});
  return payload;
}

export async function deleteOperationalHotel(hotelId: string) {
  await deleteDoc(doc(db, HOTELS_COLLECTION, hotelId));
}

// ============================================================================
// 2. Shared Audit & Pilgrim Journey Timeline Sync
// ============================================================================

async function logPilgrimLogisticsAudit(params: {
  pilgrim: Pilgrim;
  patch: Partial<Pilgrim>;
  timelineCategory: 'transport' | 'housing' | 'group_supervisor';
  actionTitle: string;
  actorName: string;
  reason?: string;
}): Promise<void> {
  const changes = diffPilgrimLogisticsChanges(params.pilgrim, params.patch);
  if (changes.length === 0 && !params.reason) return;

  const prevSummary = changes.map((c) => `${c.label}: ${c.previousValue}`).join(' | ') || '—';
  const nextSummary = changes.map((c) => `${c.label}: ${c.newValue}`).join(' | ') || '—';
  const nowIso = new Date().toISOString();

  recordActivityLog({
    adminId: params.actorName,
    adminName: params.actorName,
    category: 'إدارة الحجاج',
    action: params.actionTitle,
    target: resolvePilgrimFullName(params.pilgrim),
    previousValue: prevSummary,
    newValue: nextSummary,
    details: params.reason,
  }).catch(() => {});

  // Append change event into pilgrim_journey_records timeline automatically
  try {
    const existing = await getDocument<PilgrimJourneyRecord>(
      'pilgrim_journey_records',
      params.pilgrim.id
    );
    const tlEvent = {
      id: `tl_ops_${Date.now().toString(36)}`,
      timestamp: nowIso,
      category: params.timelineCategory,
      title: params.actionTitle,
      details: `${prevSummary}  ←  ${nextSummary}${params.reason ? ` | السبب: ${params.reason}` : ''}`,
      actorName: params.actorName,
      source: 'journey' as const,
    };
    const nextRecord: PilgrimJourneyRecord = {
      id: params.pilgrim.id,
      pilgrimId: params.pilgrim.id,
      seasonYear: resolvePilgrimSeasonYear(params.pilgrim),
      documents: existing?.documents || [],
      adminRequirements: existing?.adminRequirements || [],
      tasks: existing?.tasks || [],
      serviceRequests: existing?.serviceRequests || [],
      adminNotes: existing?.adminNotes || [],
      timeline: [tlEvent, ...(existing?.timeline || [])].slice(0, 120),
      updatedAt: nowIso,
    };
    await setDocument('pilgrim_journey_records', params.pilgrim.id, nextRecord);
  } catch (err) {
    console.warn('Non-blocking operations timeline sync warning:', err);
  }

  // Trigger automated pilgrim notifications for flight/ticket/bus/seat/housing/assembly changes
  const nextPilgrimSnapshot: Pilgrim = { ...params.pilgrim, ...params.patch };
  const autoDrafts = detectAutomatedPilgrimNotifications(params.pilgrim, nextPilgrimSnapshot);
  if (autoDrafts.length > 0) {
    void dispatchAutomatedNotificationsForPilgrim(nextPilgrimSnapshot, autoDrafts);
  }
}

// ============================================================================
// 3. Atomic Concurrency-Safe Assignments (Firestore Transactions)
// ============================================================================

export async function assignBusSeatAtomic(params: {
  pilgrim: Pilgrim;
  bus: OperationalBus | null;
  targetBusNumber: string;
  targetSeatNumber: string;
  allActivePilgrims: Pilgrim[];
  actorName: string;
}): Promise<{ ok: boolean; error?: string; patch?: Partial<Pilgrim> }> {
  const validation = validateBusSeatAssignment({
    pilgrim: params.pilgrim,
    targetBusNumber: params.targetBusNumber,
    targetSeatNumber: params.targetSeatNumber,
    busRecord: params.bus,
    allActivePilgrims: params.allActivePilgrims,
  });
  if (!validation.valid) {
    return { ok: false, error: validation.message };
  }

  const cleanBus = params.targetBusNumber.trim();
  const cleanSeat = params.targetSeatNumber.trim();
  const prevBus = String(params.pilgrim.busNumber || '').trim();
  const prevSeat = String(params.pilgrim.busSeat || '').trim();
  const nowIso = new Date().toISOString();

  const patch: Partial<Pilgrim> = {
    busId: params.bus?.id || '',
    busNumber: cleanBus,
    busSeat: cleanSeat,
    busAssemblyPoint: params.bus?.assemblyPoint || '',
    busDepartureTime: params.bus?.departureDateTime || '',
    busDriverName: params.bus?.driverName || '',
    busDriverPhone: params.bus?.driverPhone || '',
  };

  try {
    await runTransaction(db, async (tx) => {
      const pilgrimRef = doc(db, 'pilgrims', params.pilgrim.id);

      // 1. Check new lock if assigning a seat
      if (cleanBus && cleanSeat) {
        const newLockId = buildBusSeatLockId(cleanBus, cleanSeat);
        const newLockRef = doc(db, ALLOCATION_LOCKS_COLLECTION, newLockId);
        const newLockSnap = await tx.get(newLockRef);
        if (newLockSnap.exists()) {
          const lockData = newLockSnap.data() as AllocationLockRecord;
          const otherHolder = (lockData.holderPilgrimIds || []).find((id) => id !== params.pilgrim.id);
          if (otherHolder) {
            throw new Error(
              `تعارض متزامن: تم حجز المقعد (${cleanSeat}) في (${cleanBus}) للتو لحاج آخر. يرجى اختيار مقعد بديل.`
            );
          }
        }
        tx.set(newLockRef, {
          id: newLockId,
          resourceType: 'bus_seat',
          resourceKey: `${cleanBus}::${cleanSeat}`,
          holderPilgrimIds: [params.pilgrim.id],
          capacity: 1,
          updatedAt: nowIso,
          updatedBy: params.actorName,
        } satisfies AllocationLockRecord);
      }

      // 2. Release previous seat lock if moving away
      if (prevBus && prevSeat && (prevBus !== cleanBus || prevSeat !== cleanSeat)) {
        const oldLockId = buildBusSeatLockId(prevBus, prevSeat);
        const oldLockRef = doc(db, ALLOCATION_LOCKS_COLLECTION, oldLockId);
        const oldSnap = await tx.get(oldLockRef);
        if (oldSnap.exists()) {
          const oldData = oldSnap.data() as AllocationLockRecord;
          const remaining = (oldData.holderPilgrimIds || []).filter((id) => id !== params.pilgrim.id);
          if (remaining.length === 0) {
            tx.delete(oldLockRef);
          } else {
            tx.set(oldLockRef, { ...oldData, holderPilgrimIds: remaining, updatedAt: nowIso });
          }
        }
      }

      // 3. Update pilgrim document atomically
      tx.update(pilgrimRef, { ...patch, updatedAtIso: nowIso });
    });

    await logPilgrimLogisticsAudit({
      pilgrim: params.pilgrim,
      patch,
      timelineCategory: 'transport',
      actionTitle: cleanSeat ? `تخصيص حافلة ومقعد (${cleanBus} - مقعد ${cleanSeat})` : 'تعديل تخصيص الحافلة',
      actorName: params.actorName,
    });

    return { ok: true, patch };
  } catch (err: any) {
    return {
      ok: false,
      error: err?.message || 'تعذر حفظ تخصيص المقعد بسبب تعارض متزامن.',
    };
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
  const validation = validateFlightAssignment({
    flight: params.flight,
    pilgrim: params.pilgrim,
    ticketNumber: params.ticketNumber,
    seatNumber: params.seatNumber,
  });
  if (!validation.valid) {
    return { ok: false, error: validation.message };
  }

  const cleanTicket = params.ticketNumber.trim();
  const cleanSeat = params.seatNumber.trim().toUpperCase();
  const nowIso = new Date().toISOString();

  const assignment: FlightPassengerAssignment = {
    pilgrimId: params.pilgrim.id,
    pilgrimName: resolvePilgrimFullName(params.pilgrim),
    nationalId: params.pilgrim.nationalId,
    ticketNumber: cleanTicket,
    seatNumber: cleanSeat,
    baggageAllowance: params.baggageAllowance?.trim() || params.flight.defaultBaggage,
    notes: params.notes?.trim() || '',
    assignedAt: nowIso,
    assignedBy: params.actorName,
  };

  const patch: Partial<Pilgrim> = {
    flightId: params.flight.id,
    flightAirline: params.flight.airline,
    flightNumberOutbound: params.flight.flightNumber,
    flightNumberReturn: params.flight.returnFlightNumber || params.pilgrim.flightNumberReturn || '',
    flightTicketNumber: cleanTicket,
    flightSeatNumber: cleanSeat,
    flightBaggage: assignment.baggageAllowance,
    flightDepartureDate: params.flight.departureDate,
    flightDepartureTime: params.flight.departureTime,
    flightDepartureAirport: params.flight.departureAirport,
    flightArrivalAirport: params.flight.arrivalAirport,
  };

  try {
    let finalFlight: OperationalFlight = params.flight;
    await runTransaction(db, async (tx) => {
      const flightRef = doc(db, FLIGHTS_COLLECTION, params.flight.id);
      const pilgrimRef = doc(db, 'pilgrims', params.pilgrim.id);
      const liveFlightSnap = await tx.get(flightRef);
      const liveFlight = liveFlightSnap.exists()
        ? ({ ...(liveFlightSnap.data() as OperationalFlight), id: liveFlightSnap.id })
        : params.flight;

      const liveValidation = validateFlightAssignment({
        flight: liveFlight,
        pilgrim: params.pilgrim,
        ticketNumber: cleanTicket,
        seatNumber: cleanSeat,
      });
      if (!liveValidation.valid) {
        throw new Error(liveValidation.message);
      }

      if (cleanSeat) {
        const lockId = buildFlightSeatLockId(params.flight.id, cleanSeat);
        const lockRef = doc(db, ALLOCATION_LOCKS_COLLECTION, lockId);
        const lockSnap = await tx.get(lockRef);
        if (lockSnap.exists()) {
          const data = lockSnap.data() as AllocationLockRecord;
          if ((data.holderPilgrimIds || []).some((id) => id !== params.pilgrim.id)) {
            throw new Error(`تعارض متزامن: المقعد (${cleanSeat}) على الرحلة (${params.flight.flightNumber}) محجوز مسبقاً.`);
          }
        }
        tx.set(lockRef, {
          id: lockId,
          resourceType: 'flight_seat',
          resourceKey: `${params.flight.id}::${cleanSeat}`,
          holderPilgrimIds: [params.pilgrim.id],
          capacity: 1,
          updatedAt: nowIso,
          updatedBy: params.actorName,
        } satisfies AllocationLockRecord);
      }

      finalFlight = {
        ...liveFlight,
        passengers: {
          ...(liveFlight.passengers || {}),
          [params.pilgrim.id]: assignment,
        },
        updatedAt: nowIso,
      };

      tx.set(flightRef, finalFlight);
      tx.update(pilgrimRef, { ...patch, updatedAtIso: nowIso });
    });

    await logPilgrimLogisticsAudit({
      pilgrim: params.pilgrim,
      patch,
      timelineCategory: 'transport',
      actionTitle: `ربط برحلة الطيران ${params.flight.flightNumber}`,
      actorName: params.actorName,
    });

    return { ok: true, updatedFlight: finalFlight, patch };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'تعذر حفظ تخصيص رحلة الطيران.' };
  }
}

export async function assignRoomAtomic(params: {
  pilgrim: Pilgrim;
  hotel: OperationalHotel;
  room: OperationalRoom;
  allActivePilgrims: Pilgrim[];
  actorName: string;
}): Promise<{ ok: boolean; error?: string; patch?: Partial<Pilgrim> }> {
  const validation = validateRoomAssignment({
    pilgrim: params.pilgrim,
    hotel: params.hotel,
    room: params.room,
    allActivePilgrims: params.allActivePilgrims,
  });
  if (!validation.valid) {
    return { ok: false, error: validation.message };
  }

  const nowIso = new Date().toISOString();
  const capacity = Math.max(1, Number(params.room.capacity || params.room.bedsCount || 4));
  const checkIn = params.room.checkInDate || params.hotel.checkInDate;
  const checkOut = params.room.checkOutDate || params.hotel.checkOutDate;

  const patch: Partial<Pilgrim> =
    params.hotel.location === 'مكة المكرمة'
      ? {
          roomNumberMakkah: params.room.roomNumber,
          roomNumber: params.room.roomNumber,
          hotelMakkahName: params.hotel.hotelName,
          hotelMakkahFloor: params.room.floor,
          roomCheckInDate: checkIn,
          roomCheckOutDate: checkOut,
        }
      : params.hotel.location === 'المدينة المنورة'
      ? {
          roomNumberMadinah: params.room.roomNumber,
          hotelMadinahName: params.hotel.hotelName,
          hotelMadinahFloor: params.room.floor,
          roomCheckInDate: checkIn,
          roomCheckOutDate: checkOut,
        }
      : {
          roomNumberMina: params.room.roomNumber,
          roomCheckInDate: checkIn,
          roomCheckOutDate: checkOut,
        };

  try {
    await runTransaction(db, async (tx) => {
      const lockId = buildRoomLockId(params.hotel.location, params.hotel.id, params.room.roomNumber);
      const lockRef = doc(db, ALLOCATION_LOCKS_COLLECTION, lockId);
      const pilgrimRef = doc(db, 'pilgrims', params.pilgrim.id);

      const lockSnap = await tx.get(lockRef);
      const currentHolders: string[] = lockSnap.exists()
        ? ((lockSnap.data() as AllocationLockRecord).holderPilgrimIds || [])
        : [];
      const uniqueHolders = Array.from(new Set([...currentHolders, params.pilgrim.id]));
      if (uniqueHolders.length > capacity) {
        throw new Error(
          `تعارض متزامن: الغرفة (${params.room.roomNumber}) في ${params.hotel.hotelName} وصلت للسعة القصوى (${capacity}).`
        );
      }

      tx.set(lockRef, {
        id: lockId,
        resourceType: 'hotel_room',
        resourceKey: `${params.hotel.id}::${params.room.roomNumber}`,
        holderPilgrimIds: uniqueHolders,
        capacity,
        updatedAt: nowIso,
        updatedBy: params.actorName,
      } satisfies AllocationLockRecord);

      tx.update(pilgrimRef, { ...patch, updatedAtIso: nowIso });
    });

    await logPilgrimLogisticsAudit({
      pilgrim: params.pilgrim,
      patch,
      timelineCategory: 'housing',
      actionTitle: `تسكين في ${params.hotel.location} — ${params.hotel.hotelName} (غرفة ${params.room.roomNumber})`,
      actorName: params.actorName,
    });

    return { ok: true, patch };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'تعذر حفظ التسكين بسبب تعارض السعة.' };
  }
}

export async function transferPilgrimBetweenGroups(params: {
  pilgrim: Pilgrim;
  targetGroup: OperationalGroup;
  allActivePilgrims: Pilgrim[];
  reason: string;
  actorName: string;
  hasPermission: boolean;
}): Promise<{ ok: boolean; error?: string; patch?: Partial<Pilgrim> }> {
  const validation = validateGroupTransfer({
    pilgrim: params.pilgrim,
    targetGroup: params.targetGroup,
    allActivePilgrims: params.allActivePilgrims,
    hasPermission: params.hasPermission,
  });
  if (!validation.valid) {
    return { ok: false, error: validation.message };
  }
  if (!params.reason.trim()) {
    return { ok: false, error: 'يجب إدخال سبب النقل لتوثيق العملية.' };
  }

  const nowIso = new Date().toISOString();
  const patch: Partial<Pilgrim> = {
    groupNumber: params.targetGroup.groupNumber,
    groupName: params.targetGroup.name,
    assignedSupervisorId: params.targetGroup.supervisorId || params.pilgrim.assignedSupervisorId,
    assignedSupervisorName: params.targetGroup.supervisorName || params.pilgrim.assignedSupervisorName,
  };

  const transferEntry: GroupTransferLog = {
    id: `gtr_${Date.now().toString(36)}`,
    pilgrimId: params.pilgrim.id,
    pilgrimName: resolvePilgrimFullName(params.pilgrim),
    fromGroupNumber: params.pilgrim.groupNumber || 'بدون مجموعة',
    toGroupNumber: params.targetGroup.groupNumber,
    reason: params.reason.trim().slice(0, 500),
    approvedBy: params.actorName,
    transferredAt: nowIso,
  };

  await updateDocument('pilgrims', params.pilgrim.id, patch);
  await setDocument(GROUPS_COLLECTION, params.targetGroup.id, {
    ...params.targetGroup,
    transferLogs: [transferEntry, ...(params.targetGroup.transferLogs || [])].slice(0, 100),
    updatedAt: nowIso,
  });

  await logPilgrimLogisticsAudit({
    pilgrim: params.pilgrim,
    patch,
    timelineCategory: 'group_supervisor',
    actionTitle: `نقل الحاج إلى المجموعة ${params.targetGroup.groupNumber} (${params.targetGroup.name})`,
    actorName: params.actorName,
    reason: params.reason.trim(),
  });

  return { ok: true, patch };
}
