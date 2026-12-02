import type { Pilgrim } from '../types';
import type {
  BulkImportRowPreview,
  BulkImportValidationSummary,
  HousingLocationCity,
  OperationalBus,
  OperationalFlight,
  OperationalGroup,
  OperationalHotel,
  OperationalRoom,
  OperationsConflictResult,
} from '../types/operations';
import {
  isAirPackageOrPilgrim,
  resolvePilgrimFileNumber,
  resolvePilgrimFullName,
} from './pilgrimJourneyEngine';

export function isPilgrimActiveForOps(p: Partial<Pilgrim>): boolean {
  return !(
    Boolean(p.isDeleted) ||
    p.status === 'محذوف' ||
    p.status === 'مرفوض' ||
    p.status === 'معتذر'
  );
}

export function sanitizeLockSegment(raw: string): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_')
    .replace(/[^a-z0-9_\u0600-\u06FF-]/g, '')
    .slice(0, 48);
}

export function buildBusSeatLockId(busNumber: string, seatNumber: string): string {
  return `bus_${sanitizeLockSegment(busNumber)}_seat_${sanitizeLockSegment(seatNumber)}`;
}

export function buildFlightSeatLockId(flightId: string, seatNumber: string): string {
  return `flight_${sanitizeLockSegment(flightId)}_seat_${sanitizeLockSegment(seatNumber)}`;
}

export function buildRoomLockId(
  location: HousingLocationCity,
  hotelId: string,
  roomNumber: string
): string {
  const locCode =
    location === 'مكة المكرمة' ? 'makkah' : location === 'المدينة المنورة' ? 'madinah' : 'mina';
  return `room_${locCode}_${sanitizeLockSegment(hotelId)}_${sanitizeLockSegment(roomNumber)}`;
}

export function doDateRangesOverlap(
  startA?: string,
  endA?: string,
  startB?: string,
  endB?: string
): boolean {
  if (!startA || !endA || !startB || !endB) {
    // If either range is unspecified in the same season, conservatively treat as overlapping
    return true;
  }
  const sA = Date.parse(startA);
  const eA = Date.parse(endA);
  const sB = Date.parse(startB);
  const eB = Date.parse(endB);
  if ([sA, eA, sB, eB].some((n) => Number.isNaN(n))) return true;
  // Standard half-open hotel check-in/check-out overlap: check-out on same day as next check-in does NOT overlap
  return sA < eB && sB < eA;
}

// ============================================================================
// 1. Bus Seat & Capacity Conflict Prevention
// ============================================================================

export function validateBusSeatAssignment(params: {
  pilgrim: Pilgrim;
  targetBusNumber: string;
  targetSeatNumber: string;
  busRecord?: OperationalBus | null;
  allActivePilgrims: Pilgrim[];
  defaultCapacity?: number;
}): OperationsConflictResult {
  const { pilgrim, busRecord, allActivePilgrims } = params;
  const cleanBus = String(params.targetBusNumber || '').trim();
  const cleanSeat = String(params.targetSeatNumber || '').trim();
  const capacity = busRecord?.capacity && busRecord.capacity > 0 ? busRecord.capacity : params.defaultCapacity || 49;

  if (!cleanBus && !cleanSeat) return { valid: true };

  if (isAirPackageOrPilgrim(pilgrim, null)) {
    return {
      valid: false,
      code: 'AIR_PILGRIM_ON_BUS',
      message: `الحاج «${resolvePilgrimFullName(pilgrim)}» مسجل على رحلات الطيران ولا يمكن تخصيص مقعد حافلة له قبل تعديل وسيلة النقل.`,
    };
  }

  const activeBusPilgrims = allActivePilgrims.filter((p) => isPilgrimActiveForOps(p));

  // Rule A: Bus Capacity Limit
  if (cleanBus) {
    const othersInBus = activeBusPilgrims.filter(
      (p) => p.id !== pilgrim.id && String(p.busNumber || '').trim() === cleanBus
    );
    if (othersInBus.length >= capacity) {
      return {
        valid: false,
        code: 'BUS_CAPACITY_EXCEEDED',
        message: `لا يمكن تجاوز سعة الحافلة (${cleanBus}): وصلت السعة القصوى (${capacity} مقعداً).`,
      };
    }
  }

  // Rule B: Seat range check (1..capacity)
  if (cleanSeat) {
    const numericSeat = parseInt(cleanSeat.replace(/[^\d]/g, ''), 10);
    if (!Number.isNaN(numericSeat) && (numericSeat < 1 || numericSeat > capacity)) {
      return {
        valid: false,
        code: 'SEAT_OUT_OF_RANGE',
        message: `رقم المقعد (${numericSeat}) خارج نطاق سعة الحافلة (1 إلى ${capacity}).`,
      };
    }

    // Rule C: Same seat cannot be assigned to two pilgrims on the same bus
    if (cleanBus) {
      const holder = activeBusPilgrims.find(
        (p) =>
          p.id !== pilgrim.id &&
          String(p.busNumber || '').trim() === cleanBus &&
          String(p.busSeat || '').trim().toLowerCase() === cleanSeat.toLowerCase()
      );
      if (holder) {
        return {
          valid: false,
          code: 'SEAT_TAKEN',
          message: `تعارض مقعد: المقعد (${cleanSeat}) في (${cleanBus}) مخصص بالفعل للحاج «${resolvePilgrimFullName(holder)}».`,
        };
      }
    }
  }

  return { valid: true };
}

// ============================================================================
// 2. Flight Passenger, Seat & Ticket Conflict Prevention
// ============================================================================

export function validateFlightAssignment(params: {
  flight: OperationalFlight;
  pilgrim: Pilgrim;
  ticketNumber: string;
  seatNumber: string;
}): OperationsConflictResult {
  const { flight, pilgrim } = params;
  const cleanSeat = String(params.seatNumber || '').trim().toUpperCase();
  const cleanTicket = String(params.ticketNumber || '').trim().toUpperCase();
  const passengers = Object.values(flight.passengers || {});

  if (cleanSeat) {
    const seatConflict = passengers.find(
      (p) =>
        p.pilgrimId !== pilgrim.id &&
        String(p.seatNumber || '').trim().toUpperCase() === cleanSeat
    );
    if (seatConflict) {
      return {
        valid: false,
        code: 'FLIGHT_SEAT_TAKEN',
        message: `تعارض مقعد طيران: المقعد (${cleanSeat}) على الرحلة (${flight.flightNumber}) محجوز للحاج «${seatConflict.pilgrimName}».`,
      };
    }
  }

  if (cleanTicket) {
    const ticketConflict = passengers.find(
      (p) =>
        p.pilgrimId !== pilgrim.id &&
        String(p.ticketNumber || '').trim().toUpperCase() === cleanTicket
    );
    if (ticketConflict) {
      return {
        valid: false,
        code: 'FLIGHT_TICKET_DUPLICATE',
        message: `رقم التذكرة (${cleanTicket}) مستخدم مسبقاً للحاج «${ticketConflict.pilgrimName}» على نفس الرحلة.`,
      };
    }
  }

  return { valid: true };
}

// ============================================================================
// 3. Housing Room Capacity & Date-Overlap Conflict Prevention
// ============================================================================

export function getPilgrimRoomForLocation(
  pilgrim: Pilgrim,
  location: HousingLocationCity
): string {
  if (location === 'مكة المكرمة') {
    return String(pilgrim.roomNumberMakkah || pilgrim.roomNumber || '').trim();
  }
  if (location === 'المدينة المنورة') {
    return String(pilgrim.roomNumberMadinah || '').trim();
  }
  return String(pilgrim.roomNumberMina || '').trim();
}

export function validateRoomAssignment(params: {
  pilgrim: Pilgrim;
  hotel: OperationalHotel;
  room: OperationalRoom;
  allActivePilgrims: Pilgrim[];
  checkInDate?: string;
  checkOutDate?: string;
}): OperationsConflictResult {
  const { pilgrim, hotel, room, allActivePilgrims } = params;
  const targetRoomNum = String(room.roomNumber || '').trim();
  const effectiveCapacity = Math.max(1, Number(room.capacity || room.bedsCount || 4));
  const checkIn = params.checkInDate || room.checkInDate || hotel.checkInDate;
  const checkOut = params.checkOutDate || room.checkOutDate || hotel.checkOutDate;

  const occupants = allActivePilgrims.filter((p) => {
    if (!isPilgrimActiveForOps(p) || p.id === pilgrim.id) return false;
    const pRoom = getPilgrimRoomForLocation(p, hotel.location);
    if (pRoom !== targetRoomNum) return false;
    // Check hotel name match if specified on pilgrim
    if (hotel.location === 'مكة المكرمة' && p.hotelMakkahName && p.hotelMakkahName !== hotel.hotelName) {
      return false;
    }
    if (hotel.location === 'المدينة المنورة' && p.hotelMadinahName && p.hotelMadinahName !== hotel.hotelName) {
      return false;
    }
    // Check date overlap
    return doDateRangesOverlap(
      checkIn,
      checkOut,
      p.roomCheckInDate || hotel.checkInDate,
      p.roomCheckOutDate || hotel.checkOutDate
    );
  });

  if (occupants.length >= effectiveCapacity) {
    return {
      valid: false,
      code: 'ROOM_CAPACITY_EXCEEDED',
      message: `تجاوز سعة الغرفة (${targetRoomNum}) في ${hotel.hotelName}: الغرفة ممتلئة (${occupants.length}/${effectiveCapacity} أسرّة) خلال نفس الفترة (${checkIn || 'الموسم'} - ${checkOut || 'نهاية الموسم'}).`,
    };
  }

  return { valid: true };
}

// ============================================================================
// 4. Group Capacity & Transfer Validation
// ============================================================================

export function validateGroupTransfer(params: {
  pilgrim: Pilgrim;
  targetGroup: OperationalGroup;
  allActivePilgrims: Pilgrim[];
  hasPermission: boolean;
}): OperationsConflictResult {
  if (!params.hasPermission) {
    return {
      valid: false,
      code: 'PERMISSION_DENIED',
      message: 'ليس لديك صلاحية نقل الحجاج بين المجموعات.',
    };
  }
  const currentMembers = params.allActivePilgrims.filter(
    (p) =>
      isPilgrimActiveForOps(p) &&
      p.id !== params.pilgrim.id &&
      (String(p.groupNumber || '').trim() === params.targetGroup.groupNumber.trim() ||
        String(p.groupName || '').trim() === params.targetGroup.name.trim())
  );

  if (params.targetGroup.capacity > 0 && currentMembers.length >= params.targetGroup.capacity) {
    return {
      valid: false,
      code: 'GROUP_CAPACITY_EXCEEDED',
      message: `المجموعة «${params.targetGroup.name}» (${params.targetGroup.groupNumber}) وصلت لطاقتها الاستيعابية القصوى (${params.targetGroup.capacity}).`,
    };
  }

  return { valid: true };
}

// ============================================================================
// 5. Previous -> New Value Audit Diff Helper
// ============================================================================

export function diffPilgrimLogisticsChanges(
  previous: Partial<Pilgrim>,
  nextPatch: Partial<Pilgrim>
): Array<{ field: string; label: string; previousValue: string; newValue: string }> {
  const fieldLabels: Array<[keyof Pilgrim, string]> = [
    ['groupNumber', 'رقم المجموعة'],
    ['groupName', 'اسم المجموعة'],
    ['assignedSupervisorName', 'المشرف المسؤول'],
    ['busNumber', 'رقم الحافلة'],
    ['busSeat', 'مقعد الحافلة'],
    ['flightNumberOutbound', 'رحلة الطيران (ذهاب)'],
    ['flightNumberReturn', 'رحلة الطيران (عودة)'],
    ['flightTicketNumber', 'رقم التذكرة (PNR)'],
    ['flightSeatNumber', 'مقعد الطائرة'],
    ['roomNumberMakkah', 'غرفة مكة المكرمة'],
    ['roomNumberMadinah', 'غرفة المدينة المنورة'],
    ['roomNumberMina', 'تسكين منى'],
  ];

  const changes: Array<{ field: string; label: string; previousValue: string; newValue: string }> = [];
  for (const [key, label] of fieldLabels) {
    if (!(key in nextPatch)) continue;
    const prevVal = String((previous as any)[key] || '').trim() || 'غير مخصص';
    const nextVal = String((nextPatch as any)[key] || '').trim() || 'غير مخصص';
    if (prevVal !== nextVal) {
      changes.push({ field: String(key), label, previousValue: prevVal, newValue: nextVal });
    }
  }
  return changes;
}

// ============================================================================
// 6. Bulk Excel Import Validator (Pre-Save Preview & Error/Duplicate Guard)
// ============================================================================

export interface RawBulkImportRow {
  identifier: string;
  groupNumber?: string;
  busNumber?: string;
  busSeat?: string;
  flightNumber?: string;
  flightTicketNumber?: string;
  flightSeatNumber?: string;
  roomNumberMakkah?: string;
  roomNumberMadinah?: string;
  roomNumberMina?: string;
}

export function validateBulkOperationsRows(params: {
  rawRows: RawBulkImportRow[];
  pilgrims: Pilgrim[];
  buses: OperationalBus[];
  hotels: OperationalHotel[];
  groups: OperationalGroup[];
}): BulkImportValidationSummary {
  const activePilgrims = params.pilgrims.filter((p) => isPilgrimActiveForOps(p));
  const busCapacityMap = new Map<string, number>();
  for (const b of params.buses) {
    busCapacityMap.set(b.busNumber.trim(), b.capacity || 49);
  }

  const roomCapacityMap = new Map<string, number>();
  for (const h of params.hotels) {
    for (const r of h.rooms || []) {
      roomCapacityMap.set(`${h.location}::${r.roomNumber.trim()}`, r.capacity || r.bedsCount || 4);
    }
  }

  const groupCapacityMap = new Map<string, number>();
  for (const g of params.groups) {
    groupCapacityMap.set(g.groupNumber.trim(), g.capacity || 0);
  }

  // Track simulated allocations to catch intra-file duplicates AND live conflicts
  const seenPilgrimIds = new Set<string>();
  const simulatedBusSeats = new Map<string, string>(); // "bus::seat" -> pilgrimId
  const simulatedBusCounts = new Map<string, Set<string>>();
  const simulatedFlightSeats = new Map<string, string>(); // "flight::seat" -> pilgrimId
  const simulatedRoomCounts = new Map<string, Set<string>>(); // "loc::room" -> Set<pilgrimId>

  for (const p of activePilgrims) {
    const b = String(p.busNumber || '').trim();
    const s = String(p.busSeat || '').trim();
    if (b) {
      if (!simulatedBusCounts.has(b)) simulatedBusCounts.set(b, new Set());
      simulatedBusCounts.get(b)!.add(p.id);
      if (s) simulatedBusSeats.set(`${b}::${s.toLowerCase()}`, p.id);
    }
    const f = String(p.flightNumberOutbound || '').trim();
    const fs = String(p.flightSeatNumber || '').trim();
    if (f && fs) {
      simulatedFlightSeats.set(`${f.toLowerCase()}::${fs.toLowerCase()}`, p.id);
    }
    const rM = String(p.roomNumberMakkah || p.roomNumber || '').trim();
    if (rM) {
      const k = `مكة المكرمة::${rM}`;
      if (!simulatedRoomCounts.has(k)) simulatedRoomCounts.set(k, new Set());
      simulatedRoomCounts.get(k)!.add(p.id);
    }
    const rMd = String(p.roomNumberMadinah || '').trim();
    if (rMd) {
      const k = `المدينة المنورة::${rMd}`;
      if (!simulatedRoomCounts.has(k)) simulatedRoomCounts.set(k, new Set());
      simulatedRoomCounts.get(k)!.add(p.id);
    }
  }

  const previews: BulkImportRowPreview[] = [];

  params.rawRows.forEach((raw, idx) => {
    const errors: string[] = [];
    const warnings: string[] = [];
    const ident = String(raw.identifier || '').trim();

    if (!ident) {
      errors.push('رقم الهوية أو رقم الملف مفقود.');
    }

    const matched = ident
      ? activePilgrims.find(
          (p) =>
            String(p.nationalId || '').trim() === ident ||
            resolvePilgrimFileNumber(p).toLowerCase() === ident.toLowerCase() ||
            String(p.registrationReference || '').trim().toLowerCase() === ident.toLowerCase()
        )
      : undefined;

    if (ident && !matched) {
      errors.push(`لم يتم العثور على حاج نشط مطابق للمعرف (${ident}).`);
    }

    if (matched) {
      if (seenPilgrimIds.has(matched.id)) {
        errors.push(`تكرار نفس الحاج «${resolvePilgrimFullName(matched)}» أكثر من مرة في الملف.`);
      } else {
        seenPilgrimIds.add(matched.id);
      }

      // Check bus & seat
      const nextBus = String(raw.busNumber || '').trim();
      const nextSeat = String(raw.busSeat || '').trim();
      if (nextBus || nextSeat) {
        if (isAirPackageOrPilgrim(matched, null)) {
          errors.push('الحاج مسجل في باقة طيران ولا يمكن تسكينه في حافلة.');
        } else {
          const cap = busCapacityMap.get(nextBus) || 49;
          if (nextSeat) {
            const seatNum = parseInt(nextSeat.replace(/[^\d]/g, ''), 10);
            if (!Number.isNaN(seatNum) && (seatNum < 1 || seatNum > cap)) {
              errors.push(`المقعد (${nextSeat}) خارج سعة الحافلة (${cap}).`);
            }
          }
          if (nextBus && nextSeat) {
            const key = `${nextBus}::${nextSeat.toLowerCase()}`;
            const currentHolder = simulatedBusSeats.get(key);
            if (currentHolder && currentHolder !== matched.id) {
              errors.push(`تعارض مقعد: المقعد (${nextSeat}) في (${nextBus}) محجوز مسبقاً.`);
            } else {
              simulatedBusSeats.set(key, matched.id);
            }
          }
          if (nextBus) {
            if (!simulatedBusCounts.has(nextBus)) simulatedBusCounts.set(nextBus, new Set());
            const set = simulatedBusCounts.get(nextBus)!;
            if (!set.has(matched.id) && set.size >= cap) {
              errors.push(`تجاوز سعة الحافلة (${nextBus}) القصوى (${cap}).`);
            } else {
              set.add(matched.id);
            }
          }
        }
      }

      // Check flight seat conflict
      const nextFlight = String(raw.flightNumber || '').trim();
      const nextFlightSeat = String(raw.flightSeatNumber || '').trim();
      if (nextFlight && nextFlightSeat) {
        const fKey = `${nextFlight.toLowerCase()}::${nextFlightSeat.toLowerCase()}`;
        const holder = simulatedFlightSeats.get(fKey);
        if (holder && holder !== matched.id) {
          errors.push(`تعارض مقعد طيران: (${nextFlightSeat}) على الرحلة (${nextFlight}) مكرر.`);
        } else {
          simulatedFlightSeats.set(fKey, matched.id);
        }
      }

      // Check room capacities if rooms exist in hotel inventory
      const checkRoom = (loc: HousingLocationCity, roomVal?: string) => {
        const cleanRoom = String(roomVal || '').trim();
        if (!cleanRoom) return;
        const rk = `${loc}::${cleanRoom}`;
        const cap = roomCapacityMap.get(rk);
        if (cap) {
          if (!simulatedRoomCounts.has(rk)) simulatedRoomCounts.set(rk, new Set());
          const set = simulatedRoomCounts.get(rk)!;
          if (!set.has(matched.id) && set.size >= cap) {
            errors.push(`تجاوز سعة غرفة ${loc} (${cleanRoom}): الحد الأقصى ${cap}.`);
          } else {
            set.add(matched.id);
          }
        }
      };
      checkRoom('مكة المكرمة', raw.roomNumberMakkah);
      checkRoom('المدينة المنورة', raw.roomNumberMadinah);

      if (raw.groupNumber && !groupCapacityMap.has(raw.groupNumber.trim())) {
        warnings.push(`المجموعة (${raw.groupNumber.trim()}) غير مسجلة مسبقاً وسيتم حفظ رمزها على ملف الحاج.`);
      }
    }

    previews.push({
      rowIndex: idx + 2, // Excel row number (header = 1)
      identifier: ident,
      matchedPilgrimId: matched?.id,
      matchedPilgrimName: matched ? resolvePilgrimFullName(matched) : undefined,
      groupNumber: raw.groupNumber?.trim() || undefined,
      busNumber: raw.busNumber?.trim() || undefined,
      busSeat: raw.busSeat?.trim() || undefined,
      flightNumber: raw.flightNumber?.trim() || undefined,
      flightTicketNumber: raw.flightTicketNumber?.trim() || undefined,
      flightSeatNumber: raw.flightSeatNumber?.trim() || undefined,
      roomNumberMakkah: raw.roomNumberMakkah?.trim() || undefined,
      roomNumberMadinah: raw.roomNumberMadinah?.trim() || undefined,
      roomNumberMina: raw.roomNumberMina?.trim() || undefined,
      status: errors.length === 0 ? 'valid' : 'error',
      errors,
      warnings,
    });
  });

  const validRows = previews.filter((r) => r.status === 'valid').length;
  return {
    totalRows: previews.length,
    validRows,
    errorRows: previews.length - validRows,
    rows: previews,
  };
}
