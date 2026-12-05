import type { Pilgrim } from '../types';
import type {
  AllocationLockRecord,
  BulkImportCellError,
  BulkImportRowPreview,
  BulkImportValidationSummary,
  FlightPassengerAssignment,
  GroupTransferLog,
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

export function buildBusPoolLockId(busNumber: string): string {
  return `bus_pool_${sanitizeLockSegment(busNumber)}`;
}

export function buildFlightSeatLockId(flightId: string, seatNumber: string): string {
  return `flight_${sanitizeLockSegment(flightId)}_seat_${sanitizeLockSegment(seatNumber)}`;
}

export function buildFlightTicketLockId(flightId: string, ticketNumber: string): string {
  return `flight_${sanitizeLockSegment(flightId)}_ticket_${sanitizeLockSegment(ticketNumber)}`;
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

export function buildGroupPoolLockId(groupNumber: string): string {
  return `group_pool_${sanitizeLockSegment(groupNumber)}`;
}

/**
 * Strict real calendar YYYY-MM-DD validator (rejects 2026-02-30, 2026-13-01, malformed text).
 */
export function isValidIsoDate(raw?: string): boolean {
  const clean = String(raw || '').trim();
  if (!clean) return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(clean);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

export function validateDateRangeOrder(
  checkIn?: string,
  checkOut?: string
): { valid: boolean; reason?: string } {
  const cleanIn = String(checkIn || '').trim();
  const cleanOut = String(checkOut || '').trim();
  if (!cleanIn && !cleanOut) return { valid: true };
  if (cleanIn && !isValidIsoDate(cleanIn)) {
    return { valid: false, reason: `تاريخ الدخول (${cleanIn}) غير صالح؛ الصيغة المطلوبة YYYY-MM-DD.` };
  }
  if (cleanOut && !isValidIsoDate(cleanOut)) {
    return { valid: false, reason: `تاريخ الخروج (${cleanOut}) غير صالح؛ الصيغة المطلوبة YYYY-MM-DD.` };
  }
  if (cleanIn && cleanOut && Date.parse(cleanOut) <= Date.parse(cleanIn)) {
    return {
      valid: false,
      reason: `تاريخ الخروج (${cleanOut}) يجب أن يكون بعد تاريخ الدخول (${cleanIn}).`,
    };
  }
  return { valid: true };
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
// 0. Operations RBAC Policy (Unified across all 5 Official Roles)
// ============================================================================

export type OperationsStaffAction =
  | 'view'
  | 'create'
  | 'edit'
  | 'delete'
  | 'assign_transport_housing'
  | 'transfer_group'
  | 'bulk_import'
  | 'print_export';

export function evaluateOperationsRolePermission(
  role: string | undefined,
  action: OperationsStaffAction
): boolean {
  const cleanRole = String(role || '').trim();
  if (!cleanRole) return false;
  if (cleanRole === 'الإدارة العامة' || cleanRole === 'مدير عام (Master Admin)') {
    return true;
  }
  if (cleanRole === 'الإشراف المكتبي' || cleanRole === 'مشرف إداري') {
    return action !== 'delete';
  }
  if (
    cleanRole === 'الإشراف المالي' ||
    cleanRole === 'محاسب القافلة' ||
    cleanRole === 'الإشراف الثقافي' ||
    cleanRole === 'الإشراف الديني' ||
    cleanRole === 'مشرف إرشاد وديني'
  ) {
    return action === 'view';
  }
  return false;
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

  if (!isPilgrimActiveForOps(pilgrim)) {
    return {
      valid: false,
      code: 'PILGRIM_INACTIVE',
      message: 'لا يمكن تخصيص مقعد لحاج ملغى أو مرفوض أو محذوف.',
    };
  }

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
  if (!isPilgrimActiveForOps(pilgrim)) {
    return {
      valid: false,
      code: 'PILGRIM_INACTIVE',
      message: 'لا يمكن ربط حاج غير نشط برحلة طيران.',
    };
  }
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
// 3. Housing Room Capacity, Gender & Date-Overlap Conflict Prevention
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

export function getPilgrimRoomStayForLocation(
  pilgrim: Partial<Pilgrim>,
  location: HousingLocationCity
): { checkInDate?: string; checkOutDate?: string } {
  const p = pilgrim as any;
  if (location === 'مكة المكرمة') {
    return {
      checkInDate: p.roomCheckInDateMakkah || pilgrim.roomCheckInDate,
      checkOutDate: p.roomCheckOutDateMakkah || pilgrim.roomCheckOutDate,
    };
  }
  if (location === 'المدينة المنورة') {
    return {
      checkInDate: p.roomCheckInDateMadinah || pilgrim.roomCheckInDate,
      checkOutDate: p.roomCheckOutDateMadinah || pilgrim.roomCheckOutDate,
    };
  }
  return {
    checkInDate: p.roomCheckInDateMina || pilgrim.roomCheckInDate,
    checkOutDate: p.roomCheckOutDateMina || pilgrim.roomCheckOutDate,
  };
}

export function validateRoomStayHoldersOverlap(params: {
  holderPilgrimIds: string[];
  holderStays?: Record<string, { checkInDate?: string; checkOutDate?: string }>;
  candidatePilgrimId: string;
  checkInDate?: string;
  checkOutDate?: string;
  capacity: number;
  roomLabel: string;
}): OperationsConflictResult {
  const otherHolders = (params.holderPilgrimIds || []).filter(
    (id) => id !== params.candidatePilgrimId
  );
  const overlapping = otherHolders.filter((id) => {
    const stay = params.holderStays?.[id];
    return doDateRangesOverlap(
      params.checkInDate,
      params.checkOutDate,
      stay?.checkInDate,
      stay?.checkOutDate
    );
  });

  if (overlapping.length >= params.capacity) {
    return {
      valid: false,
      code: 'ROOM_CAPACITY_EXCEEDED',
      message: `تعارض متزامن: الغرفة (${params.roomLabel}) وصلت للسعة القصوى (${params.capacity} أسرّة) خلال نفس فترة الإقامة.`,
    };
  }
  return { valid: true };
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
  if (!isPilgrimActiveForOps(pilgrim)) {
    return {
      valid: false,
      code: 'PILGRIM_INACTIVE',
      message: 'لا يمكن تسكين حاج غير نشط.',
    };
  }

  const targetRoomNum = String(room.roomNumber || '').trim();
  const effectiveCapacity = Math.max(1, Number(room.capacity || room.bedsCount || 4));
  const checkIn = params.checkInDate || room.checkInDate || hotel.checkInDate;
  const checkOut = params.checkOutDate || room.checkOutDate || hotel.checkOutDate;

  // Date validity check
  const dateCheck = validateDateRangeOrder(checkIn, checkOut);
  if (!dateCheck.valid) {
    return {
      valid: false,
      code: 'INVALID_DATE_RANGE',
      message: dateCheck.reason,
    };
  }

  // Gender policy check
  if (
    (room.genderPolicy === 'ذكر' && pilgrim.gender === 'أنثى') ||
    (room.genderPolicy === 'أنثى' && pilgrim.gender === 'ذكر')
  ) {
    return {
      valid: false,
      code: 'GENDER_MISMATCH',
      message: `لا يمكن تسكين الحاج (${pilgrim.gender}) في غرفة (${targetRoomNum}) مخصصة لفئة (${room.genderPolicy}).`,
    };
  }

  const occupants = allActivePilgrims.filter((p) => {
    if (!isPilgrimActiveForOps(p) || p.id === pilgrim.id) return false;
    const pRoom = getPilgrimRoomForLocation(p, hotel.location);
    if (pRoom !== targetRoomNum) return false;
    if (hotel.location === 'مكة المكرمة' && p.hotelMakkahName && p.hotelMakkahName !== hotel.hotelName) {
      return false;
    }
    if (hotel.location === 'المدينة المنورة' && p.hotelMadinahName && p.hotelMadinahName !== hotel.hotelName) {
      return false;
    }
    const stay = getPilgrimRoomStayForLocation(p, hotel.location);
    return doDateRangesOverlap(
      checkIn,
      checkOut,
      stay.checkInDate || hotel.checkInDate,
      stay.checkOutDate || hotel.checkOutDate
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
// 4. Group Capacity, Compatibility & Transfer Validation
// ============================================================================

export function validateGroupTransfer(params: {
  pilgrim: Pilgrim;
  targetGroup: OperationalGroup;
  allActivePilgrims: Pilgrim[];
  hasPermission: boolean;
  strictPackageCompatibility?: boolean;
}): OperationsConflictResult {
  if (!params.hasPermission) {
    return {
      valid: false,
      code: 'PERMISSION_DENIED',
      message: 'ليس لديك صلاحية نقل الحجاج بين المجموعات.',
    };
  }
  if (!isPilgrimActiveForOps(params.pilgrim)) {
    return {
      valid: false,
      code: 'PILGRIM_INACTIVE',
      message: 'لا يمكن نقل حاج غير نشط بين المجموعات.',
    };
  }

  // Cross-department transport compatibility check when group is tied specifically to air or bus package
  if (params.strictPackageCompatibility) {
    const pkgTitle = String(params.targetGroup.packageTitle || '');
    const groupIsAirOnly = pkgTitle.includes('طيران') || pkgTitle.includes('طائرة');
    const groupIsBusOnly = pkgTitle.includes('باص') || pkgTitle.includes('حافلة');
    const pilgrimIsAir = isAirPackageOrPilgrim(params.pilgrim, null);
    if (groupIsAirOnly && !pilgrimIsAir && (params.pilgrim.busNumber || params.pilgrim.busSeat)) {
      return {
        valid: false,
        code: 'PACKAGE_COMPATIBILITY_MISMATCH',
        message: `لا يمكن نقل الحاج المخصص له حافلة (${params.pilgrim.busNumber}) إلى مجموعة طيران (${params.targetGroup.name}) قبل إخلاء مقعد الحافلة ومواءمة وسيلة النقل.`,
      };
    }
    if (groupIsBusOnly && pilgrimIsAir && (params.pilgrim.flightNumberOutbound || params.pilgrim.flightSeatNumber)) {
      return {
        valid: false,
        code: 'PACKAGE_COMPATIBILITY_MISMATCH',
        message: `لا يمكن نقل الحاج المرتبط برحلة طيران (${params.pilgrim.flightNumberOutbound}) إلى مجموعة حافلات (${params.targetGroup.name}) قبل فك ارتباط الرحلة الجوية.`,
      };
    }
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
    ['roomCheckInDate', 'تاريخ الدخول'],
    ['roomCheckOutDate', 'تاريخ الخروج'],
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
// 6. Bulk Excel Import Validator (Row + Column + Reason, All 6 Scenarios)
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
  checkInDate?: string;
  checkOutDate?: string;
  departureDate?: string;
}

export function validateBulkOperationsRows(params: {
  rawRows: RawBulkImportRow[];
  pilgrims: Pilgrim[];
  buses: OperationalBus[];
  hotels: OperationalHotel[];
  groups: OperationalGroup[];
  flights?: OperationalFlight[];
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
  const simulatedFlightTickets = new Map<string, string>(); // "flight::ticket" -> pilgrimId
  const simulatedRoomCounts = new Map<string, Set<string>>(); // "loc::room" -> Set<pilgrimId>
  const simulatedGroupCounts = new Map<string, Set<string>>(); // groupNumber -> Set<pilgrimId>

  for (const p of activePilgrims) {
    const grp = String(p.groupNumber || '').trim();
    if (grp) {
      if (!simulatedGroupCounts.has(grp)) simulatedGroupCounts.set(grp, new Set());
      simulatedGroupCounts.get(grp)!.add(p.id);
    }
    const b = String(p.busNumber || '').trim();
    const s = String(p.busSeat || '').trim();
    if (b) {
      if (!simulatedBusCounts.has(b)) simulatedBusCounts.set(b, new Set());
      simulatedBusCounts.get(b)!.add(p.id);
      if (s) simulatedBusSeats.set(`${b}::${s.toLowerCase()}`, p.id);
    }
    const f = String(p.flightNumberOutbound || '').trim();
    const fs = String(p.flightSeatNumber || '').trim();
    const ft = String(p.flightTicketNumber || '').trim();
    if (f && fs) {
      simulatedFlightSeats.set(`${f.toLowerCase()}::${fs.toLowerCase()}`, p.id);
    }
    if (f && ft) {
      simulatedFlightTickets.set(`${f.toLowerCase()}::${ft.toLowerCase()}`, p.id);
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
    const rMn = String(p.roomNumberMina || '').trim();
    if (rMn) {
      const k = `منى::${rMn}`;
      if (!simulatedRoomCounts.has(k)) simulatedRoomCounts.set(k, new Set());
      simulatedRoomCounts.get(k)!.add(p.id);
    }
  }

  for (const fl of params.flights || []) {
    const fNum = String(fl.flightNumber || '').trim().toLowerCase();
    for (const pax of Object.values(fl.passengers || {})) {
      if (pax.seatNumber) {
        simulatedFlightSeats.set(`${fNum}::${pax.seatNumber.trim().toLowerCase()}`, pax.pilgrimId);
      }
      if (pax.ticketNumber) {
        simulatedFlightTickets.set(`${fNum}::${pax.ticketNumber.trim().toLowerCase()}`, pax.pilgrimId);
      }
    }
  }

  const previews: BulkImportRowPreview[] = [];

  params.rawRows.forEach((raw, idx) => {
    const rowIndex = idx + 2; // Excel row number (header = 1)
    const errors: string[] = [];
    const cellErrors: BulkImportCellError[] = [];
    const warnings: string[] = [];

    const addCellError = (column: string, columnLabel: string, reason: string) => {
      cellErrors.push({ rowIndex, column, columnLabel, reason });
      errors.push(`[${columnLabel}] ${reason}`);
    };

    const ident = String(raw.identifier || '').trim();
    const hasAnyAllocationValue = Boolean(
      String(raw.groupNumber || '').trim() ||
        String(raw.busNumber || '').trim() ||
        String(raw.busSeat || '').trim() ||
        String(raw.flightNumber || '').trim() ||
        String(raw.flightTicketNumber || '').trim() ||
        String(raw.flightSeatNumber || '').trim() ||
        String(raw.roomNumberMakkah || '').trim() ||
        String(raw.roomNumberMadinah || '').trim() ||
        String(raw.roomNumberMina || '').trim() ||
        String(raw.checkInDate || '').trim() ||
        String(raw.checkOutDate || '').trim()
    );

    if (!ident) {
      addCellError('identifier', 'رقم الهوية أو الملف', 'رقم الهوية أو رقم الملف مفقود.');
    }
    if (!hasAnyAllocationValue) {
      addCellError('allocation', 'بيانات التوزيع', 'الصف لا يحتوي على أي حقل تشغيلي للتحديث.');
    }

    // Validate optional dates regardless of match
    const checkIn = String(raw.checkInDate || '').trim();
    const checkOut = String(raw.checkOutDate || '').trim();
    const depDate = String(raw.departureDate || '').trim();
    if (checkIn && !isValidIsoDate(checkIn)) {
      addCellError('checkInDate', 'تاريخ الدخول', `تاريخ غير صالح (${checkIn})؛ الصيغة الصحيحة YYYY-MM-DD.`);
    }
    if (checkOut && !isValidIsoDate(checkOut)) {
      addCellError('checkOutDate', 'تاريخ الخروج', `تاريخ غير صالح (${checkOut})؛ الصيغة الصحيحة YYYY-MM-DD.`);
    }
    if (checkIn && checkOut && isValidIsoDate(checkIn) && isValidIsoDate(checkOut)) {
      if (Date.parse(checkOut) <= Date.parse(checkIn)) {
        addCellError(
          'checkOutDate',
          'تاريخ الخروج',
          `تاريخ الخروج (${checkOut}) يجب أن يكون بعد تاريخ الدخول (${checkIn}).`
        );
      }
    }
    if (depDate && !isValidIsoDate(depDate)) {
      addCellError('departureDate', 'تاريخ السفر', `تاريخ السفر غير صالح (${depDate})؛ الصيغة YYYY-MM-DD.`);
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
      addCellError(
        'identifier',
        'رقم الهوية أو الملف',
        `لم يتم العثور على حاج نشط مطابق للمعرف (${ident}).`
      );
    }

    if (matched) {
      if (seenPilgrimIds.has(matched.id)) {
        addCellError(
          'identifier',
          'رقم الهوية أو الملف',
          `تكرار نفس الحاج «${resolvePilgrimFullName(matched)}» أكثر من مرة في الملف.`
        );
      } else {
        seenPilgrimIds.add(matched.id);
      }

      // Check bus & seat
      const nextBus = String(raw.busNumber || '').trim();
      const nextSeat = String(raw.busSeat || '').trim();
      if (nextBus || nextSeat) {
        if (isAirPackageOrPilgrim(matched, null)) {
          addCellError(
            'busNumber',
            'رقم الحافلة',
            'الحاج مسجل في باقة طيران ولا يمكن تسكينه في حافلة.'
          );
        } else {
          if (nextSeat && !nextBus && !matched.busNumber) {
            addCellError('busNumber', 'رقم الحافلة', 'تم تحديد رقم المقعد دون تحديد رقم الحافلة.');
          }
          const effectiveBus = nextBus || String(matched.busNumber || '').trim();
          const cap = busCapacityMap.get(effectiveBus) || 49;
          if (nextSeat) {
            const seatNum = parseInt(nextSeat.replace(/[^\d]/g, ''), 10);
            if (!Number.isNaN(seatNum) && (seatNum < 1 || seatNum > cap)) {
              addCellError(
                'busSeat',
                'رقم المقعد',
                `المقعد (${nextSeat}) خارج سعة الحافلة (${cap}).`
              );
            }
          }
          if (effectiveBus && nextSeat) {
            const key = `${effectiveBus}::${nextSeat.toLowerCase()}`;
            const currentHolder = simulatedBusSeats.get(key);
            if (currentHolder && currentHolder !== matched.id) {
              addCellError(
                'busSeat',
                'رقم المقعد',
                `تعارض مقعد: المقعد (${nextSeat}) في (${effectiveBus}) محجوز مسبقاً.`
              );
            } else {
              simulatedBusSeats.set(key, matched.id);
            }
          }
          if (effectiveBus) {
            if (!simulatedBusCounts.has(effectiveBus)) simulatedBusCounts.set(effectiveBus, new Set());
            const set = simulatedBusCounts.get(effectiveBus)!;
            if (!set.has(matched.id) && set.size >= cap) {
              addCellError(
                'busNumber',
                'رقم الحافلة',
                `تجاوز سعة الحافلة (${effectiveBus}) القصوى (${cap}).`
              );
            } else {
              set.add(matched.id);
            }
          }
        }
      }

      // Check flight seat & ticket conflict
      const nextFlight = String(raw.flightNumber || '').trim();
      const nextFlightSeat = String(raw.flightSeatNumber || '').trim();
      const nextFlightTicket = String(raw.flightTicketNumber || '').trim();
      if (nextFlight && nextFlightSeat) {
        const fKey = `${nextFlight.toLowerCase()}::${nextFlightSeat.toLowerCase()}`;
        const holder = simulatedFlightSeats.get(fKey);
        if (holder && holder !== matched.id) {
          addCellError(
            'flightSeatNumber',
            'مقعد الطائرة',
            `تعارض مقعد طيران: (${nextFlightSeat}) على الرحلة (${nextFlight}) مكرر.`
          );
        } else {
          simulatedFlightSeats.set(fKey, matched.id);
        }
      }
      if (nextFlight && nextFlightTicket) {
        const tKey = `${nextFlight.toLowerCase()}::${nextFlightTicket.toLowerCase()}`;
        const holder = simulatedFlightTickets.get(tKey);
        if (holder && holder !== matched.id) {
          addCellError(
            'flightTicketNumber',
            'رقم التذكرة',
            `تكرار رقم التذكرة (${nextFlightTicket}) على الرحلة (${nextFlight}).`
          );
        } else {
          simulatedFlightTickets.set(tKey, matched.id);
        }
      }

      // Check room capacities across Makkah, Madinah, and Mina
      const checkRoom = (
        loc: HousingLocationCity,
        colKey: string,
        colLabel: string,
        roomVal?: string
      ) => {
        const cleanRoom = String(roomVal || '').trim();
        if (!cleanRoom) return;
        const rk = `${loc}::${cleanRoom}`;
        const cap = roomCapacityMap.get(rk);
        if (cap) {
          if (!simulatedRoomCounts.has(rk)) simulatedRoomCounts.set(rk, new Set());
          const set = simulatedRoomCounts.get(rk)!;
          if (!set.has(matched.id) && set.size >= cap) {
            addCellError(
              colKey,
              colLabel,
              `تجاوز سعة غرفة ${loc} (${cleanRoom}): الحد الأقصى ${cap}.`
            );
          } else {
            set.add(matched.id);
          }
        }
      };
      checkRoom('مكة المكرمة', 'roomNumberMakkah', 'غرفة مكة', raw.roomNumberMakkah);
      checkRoom('المدينة المنورة', 'roomNumberMadinah', 'غرفة المدينة', raw.roomNumberMadinah);
      checkRoom('منى', 'roomNumberMina', 'تسكين منى', raw.roomNumberMina);

      // Check group capacity
      const nextGroup = String(raw.groupNumber || '').trim();
      if (nextGroup) {
        const gCap = groupCapacityMap.get(nextGroup);
        if (gCap === undefined) {
          warnings.push(
            `المجموعة (${nextGroup}) غير مسجلة مسبقاً وسيتم حفظ رمزها على ملف الحاج.`
          );
        } else if (gCap > 0) {
          if (!simulatedGroupCounts.has(nextGroup)) simulatedGroupCounts.set(nextGroup, new Set());
          const gSet = simulatedGroupCounts.get(nextGroup)!;
          if (!gSet.has(matched.id) && gSet.size >= gCap) {
            addCellError(
              'groupNumber',
              'رقم المجموعة',
              `تجاوز السعة الاستيعابية للمجموعة (${nextGroup}): الحد الأقصى ${gCap}.`
            );
          } else {
            gSet.add(matched.id);
          }
        }
      }
    }

    previews.push({
      rowIndex,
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
      checkInDate: checkIn || undefined,
      checkOutDate: checkOut || undefined,
      departureDate: depDate || undefined,
      status: errors.length === 0 ? 'valid' : 'error',
      errors,
      cellErrors,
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

// ============================================================================
// 7. Transactional Concurrency-Safe Core Operations (Shared by Firestore & Tests)
// ============================================================================

export interface AtomicTxHandle {
  get<T = any>(collectionName: string, docId: string): Promise<T | null>;
  set(collectionName: string, docId: string, data: any): void;
  update(collectionName: string, docId: string, patch: Record<string, any>): void;
  delete(collectionName: string, docId: string): void;
}

export interface AtomicTxDriver {
  runTransaction<T>(fn: (tx: AtomicTxHandle) => Promise<T>): Promise<T>;
}

const TRANSIENT_TX_PATTERNS = ['aborted', 'unavailable', 'deadline-exceeded', 'contention', 'TX_RETRY'];

export async function runWithTransientRetry<T>(
  operation: () => Promise<T>,
  maxRetries = 3,
  baseDelayMs = 20
): Promise<{ result: T; attempts: number }> {
  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      const result = await operation();
      return { result, attempts: attempt };
    } catch (err: any) {
      const code = String(err?.code || err?.message || '').toLowerCase();
      const isTransient = TRANSIENT_TX_PATTERNS.some((p) => code.includes(p.toLowerCase()));
      if (!isTransient || attempt > maxRetries) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, baseDelayMs * attempt));
    }
  }
}

export async function executeAtomicBusSeatAssignment(
  driver: AtomicTxDriver,
  params: {
    pilgrimId: string;
    bus: OperationalBus | null;
    targetBusNumber: string;
    targetSeatNumber: string;
    actorName: string;
    expectedOpsVersion?: number;
    defaultCapacity?: number;
    nowIso?: string;
  }
): Promise<{ ok: boolean; error?: string; code?: string; patch?: Partial<Pilgrim>; previousPilgrim?: Pilgrim; attempts?: number }> {
  const cleanBus = String(params.targetBusNumber || '').trim();
  const cleanSeat = String(params.targetSeatNumber || '').trim();
  const capacity = params.bus?.capacity && params.bus.capacity > 0 ? params.bus.capacity : params.defaultCapacity || 49;
  const nowIso = params.nowIso || new Date().toISOString();

  try {
    const { result, attempts } = await runWithTransientRetry(() =>
      driver.runTransaction(async (tx) => {
        const livePilgrim = await tx.get<Pilgrim>('pilgrims', params.pilgrimId);
        if (!livePilgrim) {
          throw Object.assign(new Error('لم يتم العثور على سجل الحاج في قاعدة البيانات.'), {
            opsCode: 'PILGRIM_NOT_FOUND',
          });
        }
        if (!isPilgrimActiveForOps(livePilgrim)) {
          throw Object.assign(new Error('لا يمكن تخصيص مقعد لحاج ملغى أو مرفوض أو محذوف.'), {
            opsCode: 'PILGRIM_INACTIVE',
          });
        }
        const liveVersion = Number((livePilgrim as any).opsVersion || 0);
        if (
          params.expectedOpsVersion !== undefined &&
          liveVersion !== params.expectedOpsVersion
        ) {
          throw Object.assign(
            new Error('تعارض تعديل متزامن: تم تحديث بيانات هذا الحاج من مشرف آخر للتو. يرجى التحديث وإعادة المحاولة.'),
            { opsCode: 'CONCURRENT_EDIT_CONFLICT' }
          );
        }

        if ((cleanBus || cleanSeat) && isAirPackageOrPilgrim(livePilgrim, null)) {
          throw Object.assign(
            new Error(
              `الحاج «${resolvePilgrimFullName(livePilgrim)}» مسجل على رحلات الطيران ولا يمكن تخصيص مقعد حافلة له.`
            ),
            { opsCode: 'AIR_PILGRIM_ON_BUS' }
          );
        }

        if (cleanSeat) {
          const numericSeat = parseInt(cleanSeat.replace(/[^\d]/g, ''), 10);
          if (!Number.isNaN(numericSeat) && (numericSeat < 1 || numericSeat > capacity)) {
            throw Object.assign(
              new Error(`رقم المقعد (${numericSeat}) خارج نطاق سعة الحافلة (1 إلى ${capacity}).`),
              { opsCode: 'SEAT_OUT_OF_RANGE' }
            );
          }
        }

        const prevBus = String(livePilgrim.busNumber || '').trim();
        const prevSeat = String(livePilgrim.busSeat || '').trim();

        // Read ALL needed locks BEFORE writing (Firestore transaction requirement!)
        const newSeatLockId = cleanBus && cleanSeat ? buildBusSeatLockId(cleanBus, cleanSeat) : null;
        const newPoolLockId = cleanBus ? buildBusPoolLockId(cleanBus) : null;
        const oldSeatLockId =
          prevBus && prevSeat && (prevBus !== cleanBus || prevSeat !== cleanSeat)
            ? buildBusSeatLockId(prevBus, prevSeat)
            : null;
        const oldPoolLockId = prevBus && prevBus !== cleanBus ? buildBusPoolLockId(prevBus) : null;

        const [newSeatLock, newPoolLock, oldSeatLock, oldPoolLock] = await Promise.all([
          newSeatLockId ? tx.get<AllocationLockRecord>('allocation_locks', newSeatLockId) : Promise.resolve(null),
          newPoolLockId ? tx.get<AllocationLockRecord>('allocation_locks', newPoolLockId) : Promise.resolve(null),
          oldSeatLockId ? tx.get<AllocationLockRecord>('allocation_locks', oldSeatLockId) : Promise.resolve(null),
          oldPoolLockId ? tx.get<AllocationLockRecord>('allocation_locks', oldPoolLockId) : Promise.resolve(null),
        ]);

        // Verify seat exclusivity atomically
        if (newSeatLock && (newSeatLock.holderPilgrimIds || []).some((id) => id !== livePilgrim.id)) {
          throw Object.assign(
            new Error(
              `تعارض متزامن: تم حجز المقعد (${cleanSeat}) في (${cleanBus}) للتو لحاج آخر. يرجى اختيار مقعد بديل.`
            ),
            { opsCode: 'SEAT_TAKEN' }
          );
        }

        // Verify bus total capacity atomically
        if (newPoolLockId) {
          const poolHolders = new Set(newPoolLock?.holderPilgrimIds || []);
          if (!poolHolders.has(livePilgrim.id) && poolHolders.size >= capacity) {
            throw Object.assign(
              new Error(`تعارض متزامن: الحافلة (${cleanBus}) وصلت إلى طاقتها القصوى (${capacity} مقعداً).`),
              { opsCode: 'BUS_CAPACITY_EXCEEDED' }
            );
          }
          poolHolders.add(livePilgrim.id);
          tx.set('allocation_locks', newPoolLockId, {
            id: newPoolLockId,
            resourceType: 'bus_pool',
            resourceKey: cleanBus,
            holderPilgrimIds: Array.from(poolHolders),
            capacity,
            updatedAt: nowIso,
            updatedBy: params.actorName,
          } satisfies AllocationLockRecord);
        }

        // Acquire new seat lock
        if (newSeatLockId) {
          tx.set('allocation_locks', newSeatLockId, {
            id: newSeatLockId,
            resourceType: 'bus_seat',
            resourceKey: `${cleanBus}::${cleanSeat}`,
            holderPilgrimIds: [livePilgrim.id],
            capacity: 1,
            updatedAt: nowIso,
            updatedBy: params.actorName,
          } satisfies AllocationLockRecord);
        }

        // Release old seat lock if moved
        if (oldSeatLockId && oldSeatLock) {
          const remaining = (oldSeatLock.holderPilgrimIds || []).filter((id) => id !== livePilgrim.id);
          if (remaining.length === 0) {
            tx.delete('allocation_locks', oldSeatLockId);
          } else {
            tx.set('allocation_locks', oldSeatLockId, {
              ...oldSeatLock,
              holderPilgrimIds: remaining,
              updatedAt: nowIso,
            });
          }
        }

        // Release old bus pool slot if moved to another bus or cleared
        if (oldPoolLockId && oldPoolLock) {
          const remaining = (oldPoolLock.holderPilgrimIds || []).filter((id) => id !== livePilgrim.id);
          if (remaining.length === 0) {
            tx.delete('allocation_locks', oldPoolLockId);
          } else {
            tx.set('allocation_locks', oldPoolLockId, {
              ...oldPoolLock,
              holderPilgrimIds: remaining,
              updatedAt: nowIso,
            });
          }
        }

        const patch: Partial<Pilgrim> = {
          busId: cleanBus ? params.bus?.id || '' : '',
          busNumber: cleanBus,
          busSeat: cleanSeat,
          busAssemblyPoint: cleanBus ? params.bus?.assemblyPoint || '' : '',
          busDepartureTime: cleanBus ? params.bus?.departureDateTime || '' : '',
          busDriverName: cleanBus ? params.bus?.driverName || '' : '',
          busDriverPhone: cleanBus ? params.bus?.driverPhone || '' : '',
        };

        tx.update('pilgrims', livePilgrim.id, {
          ...patch,
          opsVersion: liveVersion + 1,
          updatedAtIso: nowIso,
        });

        return { patch, previousPilgrim: livePilgrim };
      })
    );

    return { ok: true, ...result, attempts };
  } catch (err: any) {
    return {
      ok: false,
      code: err?.opsCode,
      error: err?.message || 'تعذر حفظ تخصيص المقعد بسبب تعارض متزامن.',
    };
  }
}

export async function executeAtomicFlightAssignment(
  driver: AtomicTxDriver,
  params: {
    flight: OperationalFlight;
    pilgrimId: string;
    ticketNumber: string;
    seatNumber: string;
    baggageAllowance?: string;
    notes?: string;
    actorName: string;
    expectedOpsVersion?: number;
    nowIso?: string;
  }
): Promise<{
  ok: boolean;
  error?: string;
  code?: string;
  updatedFlight?: OperationalFlight;
  patch?: Partial<Pilgrim>;
  previousPilgrim?: Pilgrim;
  attempts?: number;
}> {
  const cleanTicket = String(params.ticketNumber || '').trim().toUpperCase();
  const cleanSeat = String(params.seatNumber || '').trim().toUpperCase();
  const nowIso = params.nowIso || new Date().toISOString();

  try {
    const { result, attempts } = await runWithTransientRetry(() =>
      driver.runTransaction(async (tx) => {
        const livePilgrim = await tx.get<Pilgrim>('pilgrims', params.pilgrimId);
        if (!livePilgrim) {
          throw Object.assign(new Error('لم يتم العثور على سجل الحاج.'), { opsCode: 'PILGRIM_NOT_FOUND' });
        }
        if (!isPilgrimActiveForOps(livePilgrim)) {
          throw Object.assign(new Error('لا يمكن ربط حاج غير نشط برحلة طيران.'), {
            opsCode: 'PILGRIM_INACTIVE',
          });
        }
        const liveVersion = Number((livePilgrim as any).opsVersion || 0);
        if (params.expectedOpsVersion !== undefined && liveVersion !== params.expectedOpsVersion) {
          throw Object.assign(
            new Error('تعارض تعديل متزامن على سجل الحاج؛ يرجى إعادة المحاولة.'),
            { opsCode: 'CONCURRENT_EDIT_CONFLICT' }
          );
        }

        const prevFlightId = String(livePilgrim.flightId || '').trim();
        const prevSeat = String(livePilgrim.flightSeatNumber || '').trim().toUpperCase();
        const prevTicket = String(livePilgrim.flightTicketNumber || '').trim().toUpperCase();

        const targetFlightSnap = await tx.get<OperationalFlight>('operational_flights', params.flight.id);
        const liveFlight = targetFlightSnap || params.flight;
        const prevFlight =
          prevFlightId && prevFlightId !== params.flight.id
            ? await tx.get<OperationalFlight>('operational_flights', prevFlightId)
            : null;

        const newSeatLockId = cleanSeat ? buildFlightSeatLockId(params.flight.id, cleanSeat) : null;
        const newTicketLockId = cleanTicket ? buildFlightTicketLockId(params.flight.id, cleanTicket) : null;
        const oldSeatLockId =
          prevFlightId && prevSeat && (prevFlightId !== params.flight.id || prevSeat !== cleanSeat)
            ? buildFlightSeatLockId(prevFlightId, prevSeat)
            : null;
        const oldTicketLockId =
          prevFlightId && prevTicket && (prevFlightId !== params.flight.id || prevTicket !== cleanTicket)
            ? buildFlightTicketLockId(prevFlightId, prevTicket)
            : null;

        const [newSeatLock, newTicketLock, oldSeatLock, oldTicketLock] = await Promise.all([
          newSeatLockId ? tx.get<AllocationLockRecord>('allocation_locks', newSeatLockId) : Promise.resolve(null),
          newTicketLockId ? tx.get<AllocationLockRecord>('allocation_locks', newTicketLockId) : Promise.resolve(null),
          oldSeatLockId ? tx.get<AllocationLockRecord>('allocation_locks', oldSeatLockId) : Promise.resolve(null),
          oldTicketLockId ? tx.get<AllocationLockRecord>('allocation_locks', oldTicketLockId) : Promise.resolve(null),
        ]);

        const liveValidation = validateFlightAssignment({
          flight: liveFlight,
          pilgrim: livePilgrim,
          ticketNumber: cleanTicket,
          seatNumber: cleanSeat,
        });
        if (!liveValidation.valid) {
          throw Object.assign(new Error(liveValidation.message), { opsCode: liveValidation.code });
        }

        if (newSeatLock && (newSeatLock.holderPilgrimIds || []).some((id) => id !== livePilgrim.id)) {
          throw Object.assign(
            new Error(`تعارض متزامن: المقعد (${cleanSeat}) على الرحلة (${liveFlight.flightNumber}) محجوز مسبقاً.`),
            { opsCode: 'FLIGHT_SEAT_TAKEN' }
          );
        }
        if (newTicketLock && (newTicketLock.holderPilgrimIds || []).some((id) => id !== livePilgrim.id)) {
          throw Object.assign(
            new Error(`تعارض متزامن: رقم التذكرة (${cleanTicket}) مستخدم مسبقاً على الرحلة (${liveFlight.flightNumber}).`),
            { opsCode: 'FLIGHT_TICKET_DUPLICATE' }
          );
        }

        // Write locks
        if (newSeatLockId) {
          tx.set('allocation_locks', newSeatLockId, {
            id: newSeatLockId,
            resourceType: 'flight_seat',
            resourceKey: `${params.flight.id}::${cleanSeat}`,
            holderPilgrimIds: [livePilgrim.id],
            capacity: 1,
            updatedAt: nowIso,
            updatedBy: params.actorName,
          } satisfies AllocationLockRecord);
        }
        if (newTicketLockId) {
          tx.set('allocation_locks', newTicketLockId, {
            id: newTicketLockId,
            resourceType: 'flight_ticket',
            resourceKey: `${params.flight.id}::${cleanTicket}`,
            holderPilgrimIds: [livePilgrim.id],
            capacity: 1,
            updatedAt: nowIso,
            updatedBy: params.actorName,
          } satisfies AllocationLockRecord);
        }

        // Clean up old flight seat/ticket locks & remove orphaned passenger from previous flight!
        if (oldSeatLockId && oldSeatLock) {
          const rem = (oldSeatLock.holderPilgrimIds || []).filter((id) => id !== livePilgrim.id);
          if (rem.length === 0) tx.delete('allocation_locks', oldSeatLockId);
          else tx.set('allocation_locks', oldSeatLockId, { ...oldSeatLock, holderPilgrimIds: rem, updatedAt: nowIso });
        }
        if (oldTicketLockId && oldTicketLock) {
          const rem = (oldTicketLock.holderPilgrimIds || []).filter((id) => id !== livePilgrim.id);
          if (rem.length === 0) tx.delete('allocation_locks', oldTicketLockId);
          else tx.set('allocation_locks', oldTicketLockId, { ...oldTicketLock, holderPilgrimIds: rem, updatedAt: nowIso });
        }
        if (prevFlight && prevFlight.passengers && prevFlight.passengers[livePilgrim.id]) {
          const cleanedPrevPassengers = { ...prevFlight.passengers };
          delete cleanedPrevPassengers[livePilgrim.id];
          tx.set('operational_flights', prevFlight.id, {
            ...prevFlight,
            passengers: cleanedPrevPassengers,
            updatedAt: nowIso,
          });
        }

        const assignment: FlightPassengerAssignment = {
          pilgrimId: livePilgrim.id,
          pilgrimName: resolvePilgrimFullName(livePilgrim),
          nationalId: livePilgrim.nationalId,
          ticketNumber: cleanTicket,
          seatNumber: cleanSeat,
          baggageAllowance: params.baggageAllowance?.trim() || liveFlight.defaultBaggage,
          notes: params.notes?.trim() || '',
          assignedAt: nowIso,
          assignedBy: params.actorName,
        };

        const finalFlight: OperationalFlight = {
          ...liveFlight,
          passengers: {
            ...(liveFlight.passengers || {}),
            [livePilgrim.id]: assignment,
          },
          updatedAt: nowIso,
        };

        const patch: Partial<Pilgrim> = {
          flightId: liveFlight.id,
          flightAirline: liveFlight.airline,
          flightNumberOutbound: liveFlight.flightNumber,
          flightNumberReturn: liveFlight.returnFlightNumber || livePilgrim.flightNumberReturn || '',
          flightTicketNumber: cleanTicket,
          flightSeatNumber: cleanSeat,
          flightBaggage: assignment.baggageAllowance,
          flightDepartureDate: liveFlight.departureDate,
          flightDepartureTime: liveFlight.departureTime,
          flightDepartureAirport: liveFlight.departureAirport,
          flightArrivalAirport: liveFlight.arrivalAirport,
        };

        tx.set('operational_flights', liveFlight.id, finalFlight);
        tx.update('pilgrims', livePilgrim.id, {
          ...patch,
          opsVersion: liveVersion + 1,
          updatedAtIso: nowIso,
        });

        return { updatedFlight: finalFlight, patch, previousPilgrim: livePilgrim };
      })
    );

    return { ok: true, ...result, attempts };
  } catch (err: any) {
    return {
      ok: false,
      code: err?.opsCode,
      error: err?.message || 'تعذر حفظ تخصيص رحلة الطيران.',
    };
  }
}

export async function executeAtomicRoomAssignment(
  driver: AtomicTxDriver,
  params: {
    pilgrimId: string;
    hotel: OperationalHotel;
    room: OperationalRoom;
    checkInDate?: string;
    checkOutDate?: string;
    actorName: string;
    expectedOpsVersion?: number;
    nowIso?: string;
  }
): Promise<{
  ok: boolean;
  error?: string;
  code?: string;
  patch?: Partial<Pilgrim>;
  previousPilgrim?: Pilgrim;
  attempts?: number;
}> {
  const nowIso = params.nowIso || new Date().toISOString();
  const capacity = Math.max(1, Number(params.room.capacity || params.room.bedsCount || 4));
  const checkIn = String(params.checkInDate || params.room.checkInDate || params.hotel.checkInDate || '').trim();
  const checkOut = String(params.checkOutDate || params.room.checkOutDate || params.hotel.checkOutDate || '').trim();

  const dateCheck = validateDateRangeOrder(checkIn, checkOut);
  if (!dateCheck.valid) {
    return { ok: false, code: 'INVALID_DATE_RANGE', error: dateCheck.reason };
  }

  try {
    const { result, attempts } = await runWithTransientRetry(() =>
      driver.runTransaction(async (tx) => {
        const livePilgrim = await tx.get<Pilgrim>('pilgrims', params.pilgrimId);
        if (!livePilgrim) {
          throw Object.assign(new Error('لم يتم العثور على سجل الحاج.'), { opsCode: 'PILGRIM_NOT_FOUND' });
        }
        if (!isPilgrimActiveForOps(livePilgrim)) {
          throw Object.assign(new Error('لا يمكن تسكين حاج غير نشط.'), { opsCode: 'PILGRIM_INACTIVE' });
        }
        const liveVersion = Number((livePilgrim as any).opsVersion || 0);
        if (params.expectedOpsVersion !== undefined && liveVersion !== params.expectedOpsVersion) {
          throw Object.assign(
            new Error('تعارض تعديل متزامن على سجل الحاج؛ يرجى إعادة المحاولة.'),
            { opsCode: 'CONCURRENT_EDIT_CONFLICT' }
          );
        }
        if (
          (params.room.genderPolicy === 'ذكر' && livePilgrim.gender === 'أنثى') ||
          (params.room.genderPolicy === 'أنثى' && livePilgrim.gender === 'ذكر')
        ) {
          throw Object.assign(
            new Error(
              `لا يمكن تسكين الحاج (${livePilgrim.gender}) في غرفة (${params.room.roomNumber}) مخصصة لفئة (${params.room.genderPolicy}).`
            ),
            { opsCode: 'GENDER_MISMATCH' }
          );
        }

        const newLockId = buildRoomLockId(params.hotel.location, params.hotel.id, params.room.roomNumber);
        const locLockKeyField =
          params.hotel.location === 'مكة المكرمة'
            ? 'roomLockIdMakkah'
            : params.hotel.location === 'المدينة المنورة'
            ? 'roomLockIdMadinah'
            : 'roomLockIdMina';
        const prevLockId = String((livePilgrim as any)[locLockKeyField] || '').trim();
        const shouldReleasePrev = Boolean(prevLockId && prevLockId !== newLockId);

        const [newLockSnap, prevLockSnap] = await Promise.all([
          tx.get<AllocationLockRecord>('allocation_locks', newLockId),
          shouldReleasePrev ? tx.get<AllocationLockRecord>('allocation_locks', prevLockId) : Promise.resolve(null),
        ]);

        const currentHolders = newLockSnap?.holderPilgrimIds || [];
        const currentStays = { ...(newLockSnap?.holderStays || {}) };

        // Enforce date-overlap capacity strictly INSIDE the transaction!
        const overlapCheck = validateRoomStayHoldersOverlap({
          holderPilgrimIds: currentHolders,
          holderStays: currentStays,
          candidatePilgrimId: livePilgrim.id,
          checkInDate: checkIn || undefined,
          checkOutDate: checkOut || undefined,
          capacity,
          roomLabel: `${params.room.roomNumber} - ${params.hotel.hotelName}`,
        });
        if (!overlapCheck.valid) {
          throw Object.assign(new Error(overlapCheck.message), { opsCode: overlapCheck.code });
        }

        const uniqueHolders = Array.from(new Set([...currentHolders, livePilgrim.id]));
        currentStays[livePilgrim.id] = {
          checkInDate: checkIn || undefined,
          checkOutDate: checkOut || undefined,
        };

        tx.set('allocation_locks', newLockId, {
          id: newLockId,
          resourceType: 'hotel_room',
          resourceKey: `${params.hotel.id}::${params.room.roomNumber}`,
          holderPilgrimIds: uniqueHolders,
          holderStays: currentStays,
          capacity,
          updatedAt: nowIso,
          updatedBy: params.actorName,
        } satisfies AllocationLockRecord);

        // Release previous room lock at the same city/location (ZERO orphaned lock holders!)
        if (shouldReleasePrev && prevLockSnap) {
          const remaining = (prevLockSnap.holderPilgrimIds || []).filter((id) => id !== livePilgrim.id);
          const remainingStays = { ...(prevLockSnap.holderStays || {}) };
          delete remainingStays[livePilgrim.id];
          if (remaining.length === 0) {
            tx.delete('allocation_locks', prevLockId);
          } else {
            tx.set('allocation_locks', prevLockId, {
              ...prevLockSnap,
              holderPilgrimIds: remaining,
              holderStays: remainingStays,
              updatedAt: nowIso,
            });
          }
        }

        const patch: Partial<Pilgrim> & Record<string, any> =
          params.hotel.location === 'مكة المكرمة'
            ? {
                roomNumberMakkah: params.room.roomNumber,
                roomNumber: params.room.roomNumber,
                hotelMakkahName: params.hotel.hotelName,
                hotelMakkahFloor: params.room.floor,
                roomCheckInDate: checkIn,
                roomCheckOutDate: checkOut,
                roomCheckInDateMakkah: checkIn,
                roomCheckOutDateMakkah: checkOut,
                roomLockIdMakkah: newLockId,
              }
            : params.hotel.location === 'المدينة المنورة'
            ? {
                roomNumberMadinah: params.room.roomNumber,
                hotelMadinahName: params.hotel.hotelName,
                hotelMadinahFloor: params.room.floor,
                roomCheckInDate: livePilgrim.roomCheckInDate || checkIn,
                roomCheckOutDate: livePilgrim.roomCheckOutDate || checkOut,
                roomCheckInDateMadinah: checkIn,
                roomCheckOutDateMadinah: checkOut,
                roomLockIdMadinah: newLockId,
              }
            : {
                roomNumberMina: params.room.roomNumber,
                roomCheckInDate: livePilgrim.roomCheckInDate || checkIn,
                roomCheckOutDate: livePilgrim.roomCheckOutDate || checkOut,
                roomCheckInDateMina: checkIn,
                roomCheckOutDateMina: checkOut,
                roomLockIdMina: newLockId,
              };

        tx.update('pilgrims', livePilgrim.id, {
          ...patch,
          opsVersion: liveVersion + 1,
          updatedAtIso: nowIso,
        });

        return { patch, previousPilgrim: livePilgrim };
      })
    );

    return { ok: true, ...result, attempts };
  } catch (err: any) {
    return {
      ok: false,
      code: err?.opsCode,
      error: err?.message || 'تعذر حفظ التسكين بسبب تعارض السعة أو التواريخ.',
    };
  }
}

export async function executeAtomicGroupTransfer(
  driver: AtomicTxDriver,
  params: {
    pilgrimId: string;
    targetGroupId: string;
    targetGroupFallback?: OperationalGroup;
    reason: string;
    actorName: string;
    hasPermission: boolean;
    strictPackageCompatibility?: boolean;
    expectedOpsVersion?: number;
    nowIso?: string;
  }
): Promise<{
  ok: boolean;
  error?: string;
  code?: string;
  patch?: Partial<Pilgrim>;
  previousPilgrim?: Pilgrim;
  updatedGroup?: OperationalGroup;
  attempts?: number;
}> {
  if (!params.hasPermission) {
    return { ok: false, code: 'PERMISSION_DENIED', error: 'ليس لديك صلاحية نقل الحجاج بين المجموعات.' };
  }
  const cleanReason = String(params.reason || '').trim();
  if (!cleanReason) {
    return { ok: false, error: 'يجب إدخال سبب النقل لتوثيق العملية.' };
  }
  const nowIso = params.nowIso || new Date().toISOString();

  try {
    const { result, attempts } = await runWithTransientRetry(() =>
      driver.runTransaction(async (tx) => {
        const [livePilgrim, liveTargetGroupSnap] = await Promise.all([
          tx.get<Pilgrim>('pilgrims', params.pilgrimId),
          tx.get<OperationalGroup>('operational_groups', params.targetGroupId),
        ]);
        if (!livePilgrim) {
          throw Object.assign(new Error('لم يتم العثور على سجل الحاج.'), { opsCode: 'PILGRIM_NOT_FOUND' });
        }
        const liveTargetGroup = liveTargetGroupSnap || params.targetGroupFallback;
        if (!liveTargetGroup) {
          throw Object.assign(new Error('المجموعة المستهدفة غير موجودة.'), { opsCode: 'GROUP_NOT_FOUND' });
        }
        const liveVersion = Number((livePilgrim as any).opsVersion || 0);
        if (params.expectedOpsVersion !== undefined && liveVersion !== params.expectedOpsVersion) {
          throw Object.assign(
            new Error('تعارض تعديل متزامن: تم تعديل أو نقل هذا الحاج من مشرف آخر للتو.'),
            { opsCode: 'CONCURRENT_EDIT_CONFLICT' }
          );
        }

        const compat = validateGroupTransfer({
          pilgrim: livePilgrim,
          targetGroup: liveTargetGroup,
          allActivePilgrims: [],
          hasPermission: params.hasPermission,
          strictPackageCompatibility: params.strictPackageCompatibility,
        });
        if (!compat.valid) {
          throw Object.assign(new Error(compat.message), { opsCode: compat.code });
        }

        const prevGroupNumber = String(livePilgrim.groupNumber || '').trim();
        const targetGroupNumber = String(liveTargetGroup.groupNumber || '').trim();
        const targetPoolId = buildGroupPoolLockId(targetGroupNumber);
        const prevPoolId =
          prevGroupNumber && prevGroupNumber !== targetGroupNumber
            ? buildGroupPoolLockId(prevGroupNumber)
            : null;

        const [targetPool, prevPool] = await Promise.all([
          tx.get<AllocationLockRecord>('allocation_locks', targetPoolId),
          prevPoolId ? tx.get<AllocationLockRecord>('allocation_locks', prevPoolId) : Promise.resolve(null),
        ]);

        const targetHolders = new Set(targetPool?.holderPilgrimIds || []);
        if (
          liveTargetGroup.capacity > 0 &&
          !targetHolders.has(livePilgrim.id) &&
          targetHolders.size >= liveTargetGroup.capacity
        ) {
          throw Object.assign(
            new Error(
              `تعارض متزامن: المجموعة «${liveTargetGroup.name}» (${targetGroupNumber}) وصلت لطاقتها القصوى (${liveTargetGroup.capacity}).`
            ),
            { opsCode: 'GROUP_CAPACITY_EXCEEDED' }
          );
        }
        targetHolders.add(livePilgrim.id);

        tx.set('allocation_locks', targetPoolId, {
          id: targetPoolId,
          resourceType: 'group_pool',
          resourceKey: targetGroupNumber,
          holderPilgrimIds: Array.from(targetHolders),
          capacity: liveTargetGroup.capacity || 0,
          updatedAt: nowIso,
          updatedBy: params.actorName,
        } satisfies AllocationLockRecord);

        if (prevPoolId && prevPool) {
          const rem = (prevPool.holderPilgrimIds || []).filter((id) => id !== livePilgrim.id);
          if (rem.length === 0) tx.delete('allocation_locks', prevPoolId);
          else tx.set('allocation_locks', prevPoolId, { ...prevPool, holderPilgrimIds: rem, updatedAt: nowIso });
        }

        const patch: Partial<Pilgrim> = {
          groupNumber: targetGroupNumber,
          groupName: liveTargetGroup.name,
          assignedSupervisorId: liveTargetGroup.supervisorId || livePilgrim.assignedSupervisorId,
          assignedSupervisorName: liveTargetGroup.supervisorName || livePilgrim.assignedSupervisorName,
        };

        const transferEntry: GroupTransferLog = {
          id: `gtr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`,
          pilgrimId: livePilgrim.id,
          pilgrimName: resolvePilgrimFullName(livePilgrim),
          fromGroupNumber: prevGroupNumber || 'بدون مجموعة',
          toGroupNumber: targetGroupNumber,
          reason: cleanReason.slice(0, 500),
          approvedBy: params.actorName,
          transferredAt: nowIso,
        };

        const updatedGroup: OperationalGroup = {
          ...liveTargetGroup,
          transferLogs: [transferEntry, ...(liveTargetGroup.transferLogs || [])].slice(0, 100),
          updatedAt: nowIso,
        };

        tx.update('pilgrims', livePilgrim.id, {
          ...patch,
          opsVersion: liveVersion + 1,
          updatedAtIso: nowIso,
        });
        tx.set('operational_groups', liveTargetGroup.id, updatedGroup);

        return { patch, previousPilgrim: livePilgrim, updatedGroup };
      })
    );

    return { ok: true, ...result, attempts };
  } catch (err: any) {
    return {
      ok: false,
      code: err?.opsCode,
      error: err?.message || 'تعذر إتمام نقل الحاج بين المجموعات.',
    };
  }
}
