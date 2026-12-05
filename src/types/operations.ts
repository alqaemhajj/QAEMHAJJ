export interface GroupTransferLog {
  id: string;
  pilgrimId: string;
  pilgrimName: string;
  fromGroupNumber: string;
  toGroupNumber: string;
  reason: string;
  approvedBy: string;
  transferredAt: string;
}

export interface OperationalGroup {
  id: string;
  groupNumber: string; // e.g. G-01
  name: string;
  seasonYear: string;
  packageTitle: string;
  supervisorId?: string;
  supervisorName: string;
  capacity: number;
  notes?: string;
  transferLogs: GroupTransferLog[];
  createdAt: string;
  updatedAt: string;
}

export interface FlightPassengerAssignment {
  pilgrimId: string;
  pilgrimName: string;
  nationalId: string;
  ticketNumber: string; // PNR / Ticket #
  seatNumber: string;
  baggageAllowance?: string;
  notes?: string;
  assignedAt: string;
  assignedBy?: string;
}

export interface OperationalFlight {
  id: string;
  airline: string;
  flightNumber: string; // e.g. SV-1042
  returnFlightNumber?: string;
  direction: 'ذهاب' | 'عودة' | 'ذهاب وعودة';
  departureDate: string; // YYYY-MM-DD
  departureTime: string; // HH:mm
  departureAirport: string;
  arrivalAirport: string;
  defaultBaggage: string; // e.g. 23kg + 7kg
  notes?: string;
  seasonYear: string;
  passengers: Record<string, FlightPassengerAssignment>; // keyed by pilgrimId
  createdAt: string;
  updatedAt: string;
}

export interface OperationalBus {
  id: string;
  busNumber: string; // e.g. حافلة 1
  capacity: number; // default 49
  driverName: string;
  driverPhone: string;
  supervisorId?: string;
  supervisorName: string;
  linkedGroupNumber?: string;
  assemblyPoint: string;
  departureDateTime: string; // YYYY-MM-DDTHH:mm or formatted text
  notes?: string;
  seasonYear: string;
  createdAt: string;
  updatedAt: string;
}

export type HousingLocationCity = 'مكة المكرمة' | 'المدينة المنورة' | 'منى';

export interface OperationalRoom {
  id: string;
  roomNumber: string;
  floor: string;
  capacity: number;
  bedsCount: number;
  genderPolicy?: 'ذكر' | 'أنثى' | 'عائلي' | 'مفتوح';
  checkInDate?: string; // YYYY-MM-DD
  checkOutDate?: string; // YYYY-MM-DD
  notes?: string;
}

export interface OperationalHotel {
  id: string;
  location: HousingLocationCity;
  hotelName: string;
  buildingName: string;
  managerName: string;
  checkInDate: string; // YYYY-MM-DD
  checkOutDate: string; // YYYY-MM-DD
  seasonYear: string;
  rooms: OperationalRoom[];
  notes?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AllocationLockRecord {
  id: string; // deterministic key: bus_{busKey}_seat_{seat} | bus_pool_{busKey} | flight_{flightId}_seat_{seat} | flight_{flightId}_ticket_{ticket} | room_{location}_{hotelId}_{roomKey} | group_pool_{groupKey}
  resourceType:
    | 'bus_seat'
    | 'bus_pool'
    | 'flight_seat'
    | 'flight_ticket'
    | 'hotel_room'
    | 'group_pool';
  resourceKey: string;
  holderPilgrimIds: string[];
  holderStays?: Record<string, { checkInDate?: string; checkOutDate?: string }>;
  capacity: number;
  updatedAt: string;
  updatedBy: string;
}

export interface OperationsConflictResult {
  valid: boolean;
  code?:
    | 'SEAT_TAKEN'
    | 'BUS_CAPACITY_EXCEEDED'
    | 'SEAT_OUT_OF_RANGE'
    | 'PILGRIM_DUPLICATE_SEAT'
    | 'AIR_PILGRIM_ON_BUS'
    | 'BUS_PILGRIM_ON_FLIGHT'
    | 'FLIGHT_SEAT_TAKEN'
    | 'FLIGHT_TICKET_DUPLICATE'
    | 'ROOM_CAPACITY_EXCEEDED'
    | 'ROOM_DATE_CONFLICT'
    | 'INVALID_DATE_RANGE'
    | 'GENDER_MISMATCH'
    | 'GROUP_CAPACITY_EXCEEDED'
    | 'PACKAGE_COMPATIBILITY_MISMATCH'
    | 'CONCURRENT_EDIT_CONFLICT'
    | 'PILGRIM_INACTIVE'
    | 'PERMISSION_DENIED';
  message?: string;
}

export interface BulkImportCellError {
  rowIndex: number;
  column: string;
  columnLabel: string;
  reason: string;
}

export interface BulkImportRowPreview {
  rowIndex: number;
  identifier: string; // nationalId or fileNumber
  matchedPilgrimId?: string;
  matchedPilgrimName?: string;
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
  status: 'valid' | 'error';
  errors: string[];
  cellErrors: BulkImportCellError[];
  warnings: string[];
}

export interface BulkImportValidationSummary {
  totalRows: number;
  validRows: number;
  errorRows: number;
  rows: BulkImportRowPreview[];
}
