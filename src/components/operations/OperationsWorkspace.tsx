import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  BedDouble,
  Building2,
  Bus,
  CheckCircle2,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  Plane,
  Plus,
  ShieldCheck,
  Users,
  X,
} from 'lucide-react';
import type { AdminUser, HajjPackage, Pilgrim } from '../../types';
import type {
  HousingLocationCity,
  OperationalBus,
  OperationalFlight,
  OperationalGroup,
  OperationalHotel,
  OperationalRoom,
} from '../../types/operations';
import {
  assignBusSeatAtomic,
  assignFlightPassengerAtomic,
  assignRoomAtomic,
  saveOperationalBus,
  saveOperationalFlight,
  saveOperationalGroup,
  saveOperationalHotel,
  subscribeToOperationalBuses,
  subscribeToOperationalFlights,
  subscribeToOperationalGroups,
  subscribeToOperationalHotels,
  transferPilgrimBetweenGroups,
} from '../../lib/operationsDb';
import {
  getPilgrimRoomForLocation,
  isPilgrimActiveForOps,
} from '../../utils/operationsEngine';
import {
  isAirPackageOrPilgrim,
  resolvePilgrimFileNumber,
  resolvePilgrimFullName,
} from '../../utils/pilgrimJourneyEngine';
import { OperationsManifestsAndBulk } from './OperationsManifestsAndBulk';

export type OperationsSectionKey =
  | 'groups'
  | 'flights'
  | 'buses'
  | 'housing'
  | 'bulk'
  | 'manifests';

interface OperationsWorkspaceProps {
  initialSection: OperationsSectionKey;
  pilgrims: Pilgrim[];
  packages: HajjPackage[];
  adminUsers: AdminUser[];
  currentAdminUser: AdminUser;
  canManageOperations: boolean;
  onOpenPilgrimJourneyFile?: (pilgrimId: string) => void;
  onPilgrimPatched?: (pilgrimId: string, patch: Partial<Pilgrim>) => void;
}

export const OperationsWorkspace: React.FC<OperationsWorkspaceProps> = ({
  initialSection,
  pilgrims,
  packages,
  adminUsers,
  currentAdminUser,
  canManageOperations,
  onOpenPilgrimJourneyFile,
  onPilgrimPatched,
}) => {
  const [section, setSection] = useState<OperationsSectionKey>(initialSection);
  const [groups, setGroups] = useState<OperationalGroup[]>([]);
  const [flights, setFlights] = useState<OperationalFlight[]>([]);
  const [buses, setBuses] = useState<OperationalBus[]>([]);
  const [hotels, setHotels] = useState<OperationalHotel[]>([]);
  const [banner, setBanner] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);

  useEffect(() => {
    const unsubG = subscribeToOperationalGroups(setGroups);
    const unsubF = subscribeToOperationalFlights(setFlights);
    const unsubB = subscribeToOperationalBuses(setBuses);
    const unsubH = subscribeToOperationalHotels(setHotels);
    return () => {
      unsubG();
      unsubF();
      unsubB();
      unsubH();
    };
  }, []);

  const actorName = currentAdminUser.fullName || currentAdminUser.username;
  const activePilgrims = useMemo(
    () => pilgrims.filter((p) => isPilgrimActiveForOps(p)),
    [pilgrims]
  );
  const busPilgrims = useMemo(
    () => activePilgrims.filter((p) => !isAirPackageOrPilgrim(p, null)),
    [activePilgrims]
  );
  const airPilgrims = useMemo(
    () => activePilgrims.filter((p) => isAirPackageOrPilgrim(p, null)),
    [activePilgrims]
  );

  const notify = (type: 'success' | 'error', text: string) => {
    setBanner({ type, text });
    window.setTimeout(() => setBanner(null), 5000);
  };

  // ==================== 1. GROUPS STATE ====================
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
  const [showNewGroupForm, setShowNewGroupForm] = useState(false);
  const [grpNumber, setGrpNumber] = useState('');
  const [grpName, setGrpName] = useState('');
  const [grpSeason, setGrpSeason] = useState('1448');
  const [grpPackage, setGrpPackage] = useState(packages[0]?.title || '');
  const [grpSupervisor, setGrpSupervisor] = useState('');
  const [grpCapacity, setGrpCapacity] = useState(45);

  // Transfer pilgrim between groups
  const [transferPilgrim, setTransferPilgrim] = useState<Pilgrim | null>(null);
  const [transferTargetGroupId, setTransferTargetGroupId] = useState('');
  const [transferReason, setTransferReason] = useState('');
  const [transferringGrp, setTransferringGrp] = useState(false);

  const selectedGroup = useMemo(
    () => groups.find((g) => g.id === selectedGroupId) || groups[0] || null,
    [groups, selectedGroupId]
  );

  const handleCreateGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!grpNumber.trim() || !grpName.trim()) return;
    const sup = adminUsers.find((u) => (u.fullName || u.username) === grpSupervisor);
    const nowIso = new Date().toISOString();
    const g: OperationalGroup = {
      id: `grp_${Date.now().toString(36)}`,
      groupNumber: grpNumber.trim(),
      name: grpName.trim(),
      seasonYear: grpSeason.trim() || '1448',
      packageTitle: grpPackage || packages[0]?.title || 'الباقة العامة',
      supervisorId: sup?.id,
      supervisorName: grpSupervisor || actorName,
      capacity: Math.max(1, Number(grpCapacity) || 45),
      transferLogs: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await saveOperationalGroup(g, actorName);
    setSelectedGroupId(g.id);
    setShowNewGroupForm(false);
    setGrpNumber('');
    setGrpName('');
    notify('success', `تم إنشاء المجموعة «${g.name}» (${g.groupNumber}) بنجاح.`);
  };

  const handleConfirmGroupTransfer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!transferPilgrim || !transferTargetGroupId) return;
    const targetGroup = groups.find((g) => g.id === transferTargetGroupId);
    if (!targetGroup) return;
    setTransferringGrp(true);
    const res = await transferPilgrimBetweenGroups({
      pilgrim: transferPilgrim,
      targetGroup,
      allActivePilgrims: activePilgrims,
      reason: transferReason,
      actorName,
      hasPermission: canManageOperations,
    });
    setTransferringGrp(false);
    if (!res.ok) {
      notify('error', res.error || 'تعذر نقل الحاج.');
      return;
    }
    if (res.patch) onPilgrimPatched?.(transferPilgrim.id, res.patch);
    setTransferPilgrim(null);
    setTransferReason('');
    notify(
      'success',
      `تم نقل «${resolvePilgrimFullName(transferPilgrim)}» إلى المجموعة ${targetGroup.groupNumber} مع تسجيل السبب في السجل.`
    );
  };

  // ==================== 2. FLIGHTS STATE ====================
  const [selectedFlightId, setSelectedFlightId] = useState<string | null>(null);
  const [showNewFlightForm, setShowNewFlightForm] = useState(false);
  const [flAirline, setFlAirline] = useState('الخطوط السعودية');
  const [flNumber, setFlNumber] = useState('');
  const [flReturnNumber, setFlReturnNumber] = useState('');
  const [flDate, setFlDate] = useState('');
  const [flTime, setFlTime] = useState('');
  const [flFrom, setFlFrom] = useState('مطار الملك فهد الدولي (DMM)');
  const [flTo, setFlTo] = useState('مطار الملك عبدالعزيز الدولي (JED)');
  const [flBaggage, setFlBaggage] = useState('23 كجم + 7 كجم يد');
  const [flNotes, setFlNotes] = useState('');

  // Assign pilgrim to selected flight
  const [flAssignPilgrimId, setFlAssignPilgrimId] = useState('');
  const [flAssignTicket, setFlAssignTicket] = useState('');
  const [flAssignSeat, setFlAssignSeat] = useState('');
  const [flAssignBaggage, setFlAssignBaggage] = useState('');

  const selectedFlight = useMemo(
    () => flights.find((f) => f.id === selectedFlightId) || flights[0] || null,
    [flights, selectedFlightId]
  );

  const handleCreateFlight = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!flNumber.trim() || !flAirline.trim()) return;
    const nowIso = new Date().toISOString();
    const fl: OperationalFlight = {
      id: `flt_${Date.now().toString(36)}`,
      airline: flAirline.trim(),
      flightNumber: flNumber.trim().toUpperCase(),
      returnFlightNumber: flReturnNumber.trim().toUpperCase() || undefined,
      direction: flReturnNumber.trim() ? 'ذهاب وعودة' : 'ذهاب',
      departureDate: flDate,
      departureTime: flTime,
      departureAirport: flFrom.trim(),
      arrivalAirport: flTo.trim(),
      defaultBaggage: flBaggage.trim(),
      notes: flNotes.trim() || undefined,
      seasonYear: '1448',
      passengers: {},
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await saveOperationalFlight(fl, actorName);
    setSelectedFlightId(fl.id);
    setShowNewFlightForm(false);
    setFlNumber('');
    setFlReturnNumber('');
    setFlNotes('');
    notify('success', `تم إنشاء الرحلة الجوية ${fl.flightNumber} بنجاح.`);
  };

  const handleAssignFlightPassenger = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedFlight || !flAssignPilgrimId) return;
    const p = activePilgrims.find((x) => x.id === flAssignPilgrimId);
    if (!p) return;
    const res = await assignFlightPassengerAtomic({
      flight: selectedFlight,
      pilgrim: p,
      ticketNumber: flAssignTicket,
      seatNumber: flAssignSeat,
      baggageAllowance: flAssignBaggage || selectedFlight.defaultBaggage,
      actorName,
    });
    if (!res.ok) {
      notify('error', res.error || 'تعارض في تخصيص رحلة الطيران.');
      return;
    }
    if (res.patch) onPilgrimPatched?.(p.id, res.patch);
    setFlAssignPilgrimId('');
    setFlAssignTicket('');
    setFlAssignSeat('');
    setFlAssignBaggage('');
    notify(
      'success',
      `تم ربط الحاج «${resolvePilgrimFullName(p)}» بالرحلة ${selectedFlight.flightNumber} وتحديث ملفه تلقائياً.`
    );
  };

  // ==================== 3. BUSES & VISUAL SEAT MAP STATE ====================
  const [selectedBusId, setSelectedBusId] = useState<string | null>(null);
  const [showNewBusForm, setShowNewBusForm] = useState(false);
  const [busNum, setBusNum] = useState('');
  const [busCap, setBusCap] = useState(49);
  const [busDriver, setBusDriver] = useState('');
  const [busDriverPhone, setBusDriverPhone] = useState('');
  const [busSupervisor, setBusSupervisor] = useState('');
  const [busLinkedGroup, setBusLinkedGroup] = useState('');
  const [busAssembly, setBusAssembly] = useState('');
  const [busDeparture, setBusDeparture] = useState('');

  // Seat map interactive assignment
  const [activeSeatModal, setActiveSeatModal] = useState<{
    seatNumber: string;
    occupants: Pilgrim[];
  } | null>(null);
  const [seatAssignPilgrimId, setSeatAssignPilgrimId] = useState('');

  const selectedBus = useMemo(
    () => buses.find((b) => b.id === selectedBusId) || buses[0] || null,
    [buses, selectedBusId]
  );

  const selectedBusSeatMap = useMemo(() => {
    const map = new Map<string, Pilgrim[]>();
    if (!selectedBus) return map;
    for (const p of busPilgrims) {
      if (String(p.busNumber || '').trim() !== selectedBus.busNumber.trim()) continue;
      const seat = String(p.busSeat || '').trim();
      if (!seat) continue;
      const list = map.get(seat) || [];
      list.push(p);
      map.set(seat, list);
    }
    return map;
  }, [selectedBus, busPilgrims]);

  const unassignedBusPilgrims = useMemo(
    () => busPilgrims.filter((p) => !String(p.busNumber || '').trim() || !String(p.busSeat || '').trim()),
    [busPilgrims]
  );

  const handleCreateBus = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!busNum.trim()) return;
    const nowIso = new Date().toISOString();
    const b: OperationalBus = {
      id: `bus_${Date.now().toString(36)}`,
      busNumber: busNum.trim(),
      capacity: Math.max(10, Math.min(70, Number(busCap) || 49)),
      driverName: busDriver.trim(),
      driverPhone: busDriverPhone.trim(),
      supervisorName: busSupervisor.trim() || actorName,
      linkedGroupNumber: busLinkedGroup.trim() || undefined,
      assemblyPoint: busAssembly.trim(),
      departureDateTime: busDeparture.trim(),
      seasonYear: '1448',
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await saveOperationalBus(b, actorName);
    setSelectedBusId(b.id);
    setShowNewBusForm(false);
    setBusNum('');
    setBusDriver('');
    setBusDriverPhone('');
    notify('success', `تم تسجيل الحافلة «${b.busNumber}» بسعة ${b.capacity} مقعداً.`);
  };

  const handleAssignSeatFromMap = async () => {
    if (!selectedBus || !activeSeatModal || !seatAssignPilgrimId) return;
    const p = busPilgrims.find((x) => x.id === seatAssignPilgrimId);
    if (!p) return;
    const res = await assignBusSeatAtomic({
      pilgrim: p,
      bus: selectedBus,
      targetBusNumber: selectedBus.busNumber,
      targetSeatNumber: activeSeatModal.seatNumber,
      allActivePilgrims: activePilgrims,
      actorName,
    });
    if (!res.ok) {
      notify('error', res.error || 'تعارض في حجز المقعد.');
      return;
    }
    if (res.patch) onPilgrimPatched?.(p.id, res.patch);
    setActiveSeatModal(null);
    setSeatAssignPilgrimId('');
    notify(
      'success',
      `تم تخصيص مقعد ${activeSeatModal.seatNumber} في ${selectedBus.busNumber} للحاج «${resolvePilgrimFullName(p)}» بشكل ذري آمن.`
    );
  };

  const handleClearBusSeat = async (pilgrim: Pilgrim) => {
    if (!selectedBus) return;
    const res = await assignBusSeatAtomic({
      pilgrim,
      bus: selectedBus,
      targetBusNumber: '',
      targetSeatNumber: '',
      allActivePilgrims: activePilgrims,
      actorName,
    });
    if (res.ok && res.patch) {
      onPilgrimPatched?.(pilgrim.id, res.patch);
      setActiveSeatModal(null);
      notify('success', `تم إخلاء المقعد من الحاج «${resolvePilgrimFullName(pilgrim)}».`);
    }
  };

  // ==================== 4. HOUSING & VISUAL ROOM GRID STATE ====================
  const [selectedHotelId, setSelectedHotelId] = useState<string | null>(null);
  const [showNewHotelForm, setShowNewHotelForm] = useState(false);
  const [htLocation, setHtLocation] = useState<HousingLocationCity>('مكة المكرمة');
  const [htName, setHtName] = useState('');
  const [htBuilding, setHtBuilding] = useState('المبنى الرئيسي');
  const [htManager, setHtManager] = useState(actorName);
  const [htCheckIn, setHtCheckIn] = useState('');
  const [htCheckOut, setHtCheckOut] = useState('');

  // Add room to selected hotel
  const [rmNumber, setRmNumber] = useState('');
  const [rmFloor, setRmFloor] = useState('الدور 1');
  const [rmCapacity, setRmCapacity] = useState(4);
  const [rmGender, setRmGender] = useState<'ذكر' | 'أنثى' | 'عائلي' | 'مفتوح'>('مفتوح');

  // Interactive Room Assignment Modal
  const [activeRoomModal, setActiveRoomModal] = useState<OperationalRoom | null>(null);
  const [roomAssignPilgrimId, setRoomAssignPilgrimId] = useState('');

  const selectedHotel = useMemo(
    () => hotels.find((h) => h.id === selectedHotelId) || hotels[0] || null,
    [hotels, selectedHotelId]
  );

  const getRoomOccupants = (hotel: OperationalHotel, roomNum: string) =>
    activePilgrims.filter((p) => getPilgrimRoomForLocation(p, hotel.location) === roomNum.trim());

  const handleCreateHotel = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!htName.trim()) return;
    const nowIso = new Date().toISOString();
    const h: OperationalHotel = {
      id: `htl_${Date.now().toString(36)}`,
      location: htLocation,
      hotelName: htName.trim(),
      buildingName: htBuilding.trim() || 'المبنى الرئيسي',
      managerName: htManager.trim() || actorName,
      checkInDate: htCheckIn,
      checkOutDate: htCheckOut,
      seasonYear: '1448',
      rooms: [],
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await saveOperationalHotel(h, actorName);
    setSelectedHotelId(h.id);
    setShowNewHotelForm(false);
    setHtName('');
    notify('success', `تمت إضافة سكن «${h.hotelName}» (${h.location}) بنجاح.`);
  };

  const handleAddRoom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedHotel || !rmNumber.trim()) return;
    if (selectedHotel.rooms.some((r) => r.roomNumber.trim() === rmNumber.trim())) {
      notify('error', `رقم الغرفة (${rmNumber.trim()}) مسجل بالفعل في هذا الفندق.`);
      return;
    }
    const nextRoom: OperationalRoom = {
      id: `rm_${Date.now().toString(36)}`,
      roomNumber: rmNumber.trim(),
      floor: rmFloor.trim() || 'الدور 1',
      capacity: Math.max(1, Number(rmCapacity) || 4),
      bedsCount: Math.max(1, Number(rmCapacity) || 4),
      genderPolicy: rmGender,
      checkInDate: selectedHotel.checkInDate,
      checkOutDate: selectedHotel.checkOutDate,
    };
    await saveOperationalHotel(
      { ...selectedHotel, rooms: [...selectedHotel.rooms, nextRoom] },
      actorName
    );
    setRmNumber('');
    notify('success', `تمت إضافة الغرفة ${nextRoom.roomNumber} (${nextRoom.floor}).`);
  };

  const handleAssignRoomToPilgrim = async () => {
    if (!selectedHotel || !activeRoomModal || !roomAssignPilgrimId) return;
    const p = activePilgrims.find((x) => x.id === roomAssignPilgrimId);
    if (!p) return;
    const res = await assignRoomAtomic({
      pilgrim: p,
      hotel: selectedHotel,
      room: activeRoomModal,
      allActivePilgrims: activePilgrims,
      actorName,
    });
    if (!res.ok) {
      notify('error', res.error || 'تعارض في التسكين.');
      return;
    }
    if (res.patch) onPilgrimPatched?.(p.id, res.patch);
    setRoomAssignPilgrimId('');
    notify(
      'success',
      `تم تسكين «${resolvePilgrimFullName(p)}» في غرفة ${activeRoomModal.roomNumber} وتحديث ملفه وصفحة الاستعلام تلقائياً.`
    );
  };

  const floorsGrouped = useMemo(() => {
    if (!selectedHotel) return [];
    const map = new Map<string, OperationalRoom[]>();
    for (const r of selectedHotel.rooms || []) {
      const fl = r.floor || 'الدور الأرضي';
      const arr = map.get(fl) || [];
      arr.push(r);
      map.set(fl, arr);
    }
    return Array.from(map.entries());
  }, [selectedHotel]);

  return (
    <div className="space-y-5 text-right" dir="rtl">
      {/* Unified Navigation Header */}
      <div className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <h2 className="text-lg font-black text-[#0B1221] dark:text-white flex items-center gap-2">
            <ShieldCheck className="w-5 h-5 text-[#D97706] dark:text-amber-400" />
            <span>منظومة النقل والسكن والمجموعات المترابطة</span>
          </h2>
          <p className="text-xs text-slate-600 dark:text-slate-400">
            منع تعارض المقاعد والغرف بشكل ذري مع مزامنة تلقائية لملف رحلة الحاج وبوابة الاستعلام وسجل القيم السابقة والجديدة.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 dark:bg-[#070C18] rounded-xl border border-slate-200 dark:border-slate-800">
          {(
            [
              { id: 'groups', label: 'المجموعات', icon: Users },
              { id: 'flights', label: 'الطيران', icon: Plane },
              { id: 'buses', label: 'الحافلات والمقاعد', icon: Bus },
              { id: 'housing', label: 'السكن والغرف', icon: Building2 },
              { id: 'bulk', label: 'استيراد Excel', icon: FileSpreadsheet },
              { id: 'manifests', label: 'كشوف التشغيل', icon: FileText },
            ] as Array<{ id: OperationsSectionKey; label: string; icon: React.ComponentType<any> }>
          ).map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setSection(item.id)}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap flex items-center gap-1.5 cursor-pointer transition ${
                  section === item.id
                    ? 'bg-[#0B1221] dark:bg-amber-500 text-white dark:text-slate-950'
                    : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                <Icon className="w-3.5 h-3.5 shrink-0" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {banner && (
        <div
          className={`px-4 py-3 rounded-xl border text-xs font-bold flex items-center justify-between gap-2 ${
            banner.type === 'success'
              ? 'bg-emerald-50 dark:bg-emerald-500/10 border-emerald-200 dark:border-emerald-500/30 text-emerald-800 dark:text-emerald-300'
              : 'bg-red-50 dark:bg-red-500/10 border-red-200 dark:border-red-500/30 text-red-700 dark:text-red-300'
          }`}
        >
          <span>{banner.text}</span>
          <button type="button" onClick={() => setBanner(null)} className="cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* ==================== SECTION 1: GROUPS MANAGEMENT ==================== */}
      {section === 'groups' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-black text-slate-900 dark:text-white">
              سجل المجموعات والأفواج ({groups.length})
            </h3>
            <button
              type="button"
              onClick={() => setShowNewGroupForm((v) => !v)}
              className="px-4 py-2 rounded-xl bg-[#D97706] hover:bg-[#B45309] dark:bg-amber-500 dark:hover:bg-amber-400 text-white dark:text-slate-950 text-xs font-black flex items-center gap-1.5 cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>إنشاء مجموعة جديدة</span>
            </button>
          </div>

          {showNewGroupForm && (
            <form
              onSubmit={handleCreateGroup}
              className="bg-white dark:bg-[#0D1526] border border-amber-400/50 rounded-2xl p-5 grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs"
            >
              <input
                type="text"
                required
                value={grpNumber}
                onChange={(e) => setGrpNumber(e.target.value)}
                placeholder="رقم المجموعة (مثال: G-01) *"
                className="px-3 py-2 rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              />
              <input
                type="text"
                required
                value={grpName}
                onChange={(e) => setGrpName(e.target.value)}
                placeholder="اسم المجموعة (مثال: فوج الأحساء الأول) *"
                className="px-3 py-2 rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              />
              <input
                type="text"
                value={grpSeason}
                onChange={(e) => setGrpSeason(e.target.value)}
                placeholder="الموسم (مثال: 1448)"
                className="px-3 py-2 rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              />
              <select
                value={grpPackage}
                onChange={(e) => setGrpPackage(e.target.value)}
                className="px-3 py-2 font-bold rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              >
                {packages.map((p) => (
                  <option key={p.id} value={p.title}>
                    {p.title}
                  </option>
                ))}
              </select>
              <select
                value={grpSupervisor}
                onChange={(e) => setGrpSupervisor(e.target.value)}
                className="px-3 py-2 font-bold rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              >
                <option value="">اختر مشرف المجموعة</option>
                {adminUsers
                  .filter((u) => u.status !== 'suspended')
                  .map((u) => (
                    <option key={u.id} value={u.fullName || u.username}>
                      {u.fullName || u.username} ({u.role})
                    </option>
                  ))}
              </select>
              <input
                type="number"
                min={1}
                max={300}
                value={grpCapacity}
                onChange={(e) => setGrpCapacity(Number(e.target.value))}
                placeholder="الطاقة الاستيعابية"
                className="px-3 py-2 font-mono rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              />
              <div className="sm:col-span-3 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowNewGroupForm(false)}
                  className="px-3 py-1.5 text-slate-600 dark:text-slate-300 font-bold cursor-pointer"
                >
                  إلغاء
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 rounded-xl bg-[#0B1221] dark:bg-amber-500 text-white dark:text-slate-950 font-black cursor-pointer"
                >
                  حفظ المجموعة
                </button>
              </div>
            </form>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
            {/* Group Cards */}
            <div className="lg:col-span-5 space-y-3">
              {groups.length === 0 ? (
                <div className="bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-800 rounded-2xl p-8 text-center text-xs text-slate-500">
                  لم يتم إنشاء مجموعات بعد. اضغط «إنشاء مجموعة جديدة» لبدء تنظيم الأفواج.
                </div>
              ) : (
                groups.map((g) => {
                  const members = activePilgrims.filter(
                    (p) =>
                      String(p.groupNumber || '').trim() === g.groupNumber.trim() ||
                      String(p.groupName || '').trim() === g.name.trim()
                  );
                  const pct = g.capacity > 0 ? Math.min(100, Math.round((members.length / g.capacity) * 100)) : 0;
                  const readyMembers = members.filter(
                    (m) => m.status === 'مكتمل الدفع' || m.status === 'مكتمل' || m.status === 'مقبول ومؤكد'
                  ).length;
                  const reqPct = members.length > 0 ? Math.round((readyMembers / members.length) * 100) : 0;

                  return (
                    <button
                      key={g.id}
                      type="button"
                      onClick={() => setSelectedGroupId(g.id)}
                      className={`w-full text-right p-4 rounded-2xl border transition cursor-pointer space-y-2.5 ${
                        selectedGroup?.id === g.id
                          ? 'bg-amber-50/70 dark:bg-amber-500/10 border-amber-500'
                          : 'bg-white dark:bg-[#0D1526] border-slate-200 dark:border-slate-800 hover:border-amber-500/50'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="font-mono tabular-nums font-black text-amber-700 dark:text-amber-400">
                          {g.groupNumber} · موسم {g.seasonYear}هـ
                        </span>
                        <span className="font-mono tabular-nums font-bold text-slate-700 dark:text-slate-300">
                          {members.length} / {g.capacity} حاج
                        </span>
                      </div>
                      <div className="text-sm font-black text-slate-900 dark:text-white">{g.name}</div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">
                        المشرف: <strong>{g.supervisorName}</strong> · الباقة: {g.packageTitle}
                      </div>
                      <div className="w-full h-1.5 bg-slate-200 dark:bg-slate-800 rounded-full overflow-hidden">
                        <div className="h-full bg-amber-500 rounded-full" style={{ width: `${pct}%` }} />
                      </div>
                      <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
                        <span>اكتمال المتطلبات والتأكيد: <strong className="font-mono tabular-nums text-emerald-700 dark:text-emerald-400">{reqPct}%</strong></span>
                        <span>الإشغال: {pct}%</span>
                      </div>
                    </button>
                  );
                })
              )}
            </div>

            {/* Selected Group Members & Transfers */}
            <div className="lg:col-span-7 bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
              {!selectedGroup ? (
                <div className="py-10 text-center text-xs text-slate-500">
                  اختر مجموعة لعرض أفرادها وإدارة النقل بين المجموعات.
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 pb-3">
                    <div>
                      <h4 className="text-sm font-black text-slate-900 dark:text-white">
                        أفراد المجموعة: {selectedGroup.name} ({selectedGroup.groupNumber})
                      </h4>
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        المشرف المسؤول: {selectedGroup.supervisorName} · الباقة: {selectedGroup.packageTitle}
                      </p>
                    </div>
                  </div>

                  {/* Quick Add Unassigned Pilgrim to this Group */}
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <select
                      onChange={async (e) => {
                        const pid = e.target.value;
                        if (!pid) return;
                        const p = activePilgrims.find((x) => x.id === pid);
                        if (!p) return;
                        const res = await transferPilgrimBetweenGroups({
                          pilgrim: p,
                          targetGroup: selectedGroup,
                          allActivePilgrims: activePilgrims,
                          reason: 'توزيع أولي على المجموعة',
                          actorName,
                          hasPermission: canManageOperations,
                        });
                        e.target.value = '';
                        if (!res.ok) notify('error', res.error || 'تعذر الإضافة');
                        else {
                          if (res.patch) onPilgrimPatched?.(p.id, res.patch);
                          notify('success', `تم ضم «${resolvePilgrimFullName(p)}» إلى ${selectedGroup.name}.`);
                        }
                      }}
                      className="flex-1 min-w-[220px] px-3 py-2 font-bold rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                      defaultValue=""
                    >
                      <option value="">+ ضم حاج غير مصنّف إلى هذه المجموعة...</option>
                      {activePilgrims
                        .filter((p) => String(p.groupNumber || '').trim() !== selectedGroup.groupNumber.trim())
                        .slice(0, 120)
                        .map((p) => (
                          <option key={p.id} value={p.id}>
                            {resolvePilgrimFullName(p)} — {p.nationalId} ({p.groupNumber || 'بدون مجموعة'})
                          </option>
                        ))}
                    </select>
                  </div>

                  <div className="divide-y divide-slate-200 dark:divide-slate-800 max-h-80 overflow-y-auto">
                    {activePilgrims
                      .filter(
                        (p) =>
                          String(p.groupNumber || '').trim() === selectedGroup.groupNumber.trim() ||
                          String(p.groupName || '').trim() === selectedGroup.name.trim()
                      )
                      .map((p) => (
                        <div key={p.id} className="py-2.5 flex items-center justify-between gap-2 text-xs">
                          <div>
                            <div className="font-bold text-slate-900 dark:text-white">
                              {resolvePilgrimFullName(p)}
                            </div>
                            <div className="text-[11px] text-slate-500 font-mono tabular-nums">
                              {resolvePilgrimFileNumber(p)} · {p.status} · {p.busNumber || p.flightNumberOutbound || 'النقل غير محدد'}
                            </div>
                          </div>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => {
                                setTransferPilgrim(p);
                                setTransferTargetGroupId(
                                  groups.find((x) => x.id !== selectedGroup.id)?.id || ''
                                );
                              }}
                              className="px-2.5 py-1 rounded-lg border border-slate-300 dark:border-slate-700 hover:border-amber-500 font-bold text-[11px] inline-flex items-center gap-1 cursor-pointer"
                            >
                              <ArrowLeftRight className="w-3 h-3 text-amber-600 dark:text-amber-400" />
                              <span>نقل لمجموعة</span>
                            </button>
                            {onOpenPilgrimJourneyFile && (
                              <button
                                type="button"
                                onClick={() => onOpenPilgrimJourneyFile(p.id)}
                                className="text-amber-700 dark:text-amber-400 cursor-pointer"
                                title="ملف رحلة الحاج"
                              >
                                <ExternalLink className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        </div>
                      ))}
                  </div>

                  {(selectedGroup.transferLogs || []).length > 0 && (
                    <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                      <div className="font-bold text-slate-700 dark:text-slate-300">سجل التنقلات المعتمد:</div>
                      {selectedGroup.transferLogs.slice(0, 5).map((log) => (
                        <div key={log.id}>
                          {log.pilgrimName}: {log.fromGroupNumber} ← {log.toGroupNumber} · السبب: {log.reason} · اعتماد: {log.approvedBy}
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ==================== SECTION 2: FLIGHTS MANAGEMENT ==================== */}
      {section === 'flights' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-black text-slate-900 dark:text-white">
              إدارة الرحلات الجوية ({flights.length}) · حجاج الطيران: {airPilgrims.length}
            </h3>
            <button
              type="button"
              onClick={() => setShowNewFlightForm((v) => !v)}
              className="px-4 py-2 rounded-xl bg-[#D97706] hover:bg-[#B45309] dark:bg-amber-500 dark:hover:bg-amber-400 text-white dark:text-slate-950 text-xs font-black flex items-center gap-1.5 cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>إضافة رحلة جوية</span>
            </button>
          </div>

          {showNewFlightForm && (
            <form
              onSubmit={handleCreateFlight}
              className="bg-white dark:bg-[#0D1526] border border-amber-400/50 rounded-2xl p-5 grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs"
            >
              <input
                type="text"
                required
                value={flAirline}
                onChange={(e) => setFlAirline(e.target.value)}
                placeholder="شركة الطيران (مثال: الخطوط السعودية) *"
                className="px-3 py-2 rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              />
              <input
                type="text"
                required
                value={flNumber}
                onChange={(e) => setFlNumber(e.target.value)}
                placeholder="رقم رحلة الذهاب (مثال: SV-1042) *"
                dir="ltr"
                className="px-3 py-2 font-mono rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              />
              <input
                type="text"
                value={flReturnNumber}
                onChange={(e) => setFlReturnNumber(e.target.value)}
                placeholder="رقم رحلة العودة (اختياري)"
                dir="ltr"
                className="px-3 py-2 font-mono rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              />
              <input
                type="date"
                value={flDate}
                onChange={(e) => setFlDate(e.target.value)}
                className="px-3 py-2 font-mono rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              />
              <input
                type="time"
                value={flTime}
                onChange={(e) => setFlTime(e.target.value)}
                className="px-3 py-2 font-mono rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              />
              <input
                type="text"
                value={flBaggage}
                onChange={(e) => setFlBaggage(e.target.value)}
                placeholder="وزن الأمتعة المسموح (مثال: 23 كجم + 7 يد)"
                className="px-3 py-2 rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              />
              <input
                type="text"
                value={flFrom}
                onChange={(e) => setFlFrom(e.target.value)}
                placeholder="مطار المغادرة"
                className="px-3 py-2 rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              />
              <input
                type="text"
                value={flTo}
                onChange={(e) => setFlTo(e.target.value)}
                placeholder="مطار الوصول"
                className="px-3 py-2 rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              />
              <input
                type="text"
                value={flNotes}
                onChange={(e) => setFlNotes(e.target.value)}
                placeholder="ملاحظات الرحلة"
                className="px-3 py-2 rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              />
              <div className="sm:col-span-3 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowNewFlightForm(false)}
                  className="px-3 py-1.5 font-bold cursor-pointer"
                >
                  إلغاء
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 rounded-xl bg-[#0B1221] dark:bg-amber-500 text-white dark:text-slate-950 font-black cursor-pointer"
                >
                  حفظ الرحلة الجوية
                </button>
              </div>
            </form>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
            <div className="lg:col-span-4 space-y-2.5">
              {flights.length === 0 ? (
                <div className="bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-800 rounded-2xl p-6 text-center text-xs text-slate-500">
                  لا توجد رحلات جوية مضافة بعد.
                </div>
              ) : (
                flights.map((f) => {
                  const paxCount = Object.keys(f.passengers || {}).length;
                  return (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => setSelectedFlightId(f.id)}
                      className={`w-full text-right p-4 rounded-2xl border transition cursor-pointer space-y-1.5 ${
                        selectedFlight?.id === f.id
                          ? 'bg-amber-50/70 dark:bg-amber-500/10 border-amber-500'
                          : 'bg-white dark:bg-[#0D1526] border-slate-200 dark:border-slate-800'
                      }`}
                    >
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-mono tabular-nums font-black text-amber-700 dark:text-amber-400">
                          {f.flightNumber}
                        </span>
                        <span className="font-mono tabular-nums font-bold">{paxCount} مسافر</span>
                      </div>
                      <div className="text-sm font-bold text-slate-900 dark:text-white">{f.airline}</div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">
                        {f.departureAirport} ← {f.arrivalAirport}
                      </div>
                      <div className="text-[11px] font-mono tabular-nums text-slate-500">
                        {f.departureDate || 'التاريخ غير محدد'} {f.departureTime || ''} · {f.defaultBaggage}
                      </div>
                    </button>
                  );
                })
              )}
            </div>

            <div className="lg:col-span-8 bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
              {!selectedFlight ? (
                <div className="py-10 text-center text-xs text-slate-500">
                  اختر رحلة لربط الحجاج وتخصيص التذاكر والمقاعد والأمتعة.
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 pb-3">
                    <div>
                      <h4 className="text-sm font-black text-slate-900 dark:text-white">
                        {selectedFlight.airline} — رحلة {selectedFlight.flightNumber}
                        {selectedFlight.returnFlightNumber ? ` / عودة ${selectedFlight.returnFlightNumber}` : ''}
                      </h4>
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        {selectedFlight.departureAirport} ← {selectedFlight.arrivalAirport} · {selectedFlight.departureDate} {selectedFlight.departureTime} · الأمتعة: {selectedFlight.defaultBaggage}
                      </p>
                    </div>
                  </div>

                  {/* Link Pilgrim with Individual Ticket & Seat */}
                  <form
                    onSubmit={handleAssignFlightPassenger}
                    className="grid grid-cols-1 sm:grid-cols-5 gap-2 text-xs p-3.5 rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-800"
                  >
                    <select
                      required
                      value={flAssignPilgrimId}
                      onChange={(e) => setFlAssignPilgrimId(e.target.value)}
                      className="sm:col-span-2 px-3 py-2 font-bold rounded-xl bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                    >
                      <option value="">اختر حاج لربطه بالرحلة...</option>
                      {activePilgrims.map((p) => (
                        <option key={p.id} value={p.id}>
                          {resolvePilgrimFullName(p)} ({p.nationalId})
                        </option>
                      ))}
                    </select>
                    <input
                      type="text"
                      required
                      value={flAssignTicket}
                      onChange={(e) => setFlAssignTicket(e.target.value)}
                      placeholder="رقم التذكرة / PNR"
                      dir="ltr"
                      className="px-3 py-2 font-mono rounded-xl bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                    />
                    <input
                      type="text"
                      value={flAssignSeat}
                      onChange={(e) => setFlAssignSeat(e.target.value)}
                      placeholder="المقعد (مثال: 14A)"
                      dir="ltr"
                      className="px-3 py-2 font-mono rounded-xl bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                    />
                    <button
                      type="submit"
                      className="px-3 py-2 rounded-xl bg-[#0B1221] dark:bg-amber-500 text-white dark:text-slate-950 font-black cursor-pointer"
                    >
                      ربط بالرحلة
                    </button>
                  </form>

                  <div className="overflow-x-auto">
                    <table className="w-full text-xs text-right">
                      <thead className="bg-slate-50 dark:bg-[#070C18] text-slate-600 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                        <tr>
                          <th className="py-2 px-3">الحاج</th>
                          <th className="py-2 px-3">رقم التذكرة (PNR)</th>
                          <th className="py-2 px-3">رقم المقعد</th>
                          <th className="py-2 px-3">الأمتعة</th>
                          <th className="py-2 px-3">ملف الحاج</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                        {Object.values(selectedFlight.passengers || {}).length === 0 ? (
                          <tr>
                            <td colSpan={5} className="py-6 text-center text-slate-500">
                              لم يتم ربط حجاج بهذه الرحلة بعد.
                            </td>
                          </tr>
                        ) : (
                          Object.values(selectedFlight.passengers || {}).map((pax) => (
                            <tr key={pax.pilgrimId}>
                              <td className="py-2 px-3 font-bold text-slate-900 dark:text-white">
                                {pax.pilgrimName}
                              </td>
                              <td className="py-2 px-3 font-mono tabular-nums">{pax.ticketNumber || '—'}</td>
                              <td className="py-2 px-3 font-mono tabular-nums font-bold text-amber-700 dark:text-amber-400">
                                {pax.seatNumber || '—'}
                              </td>
                              <td className="py-2 px-3">{pax.baggageAllowance || selectedFlight.defaultBaggage}</td>
                              <td className="py-2 px-3">
                                {onOpenPilgrimJourneyFile && (
                                  <button
                                    type="button"
                                    onClick={() => onOpenPilgrimJourneyFile(pax.pilgrimId)}
                                    className="text-amber-700 dark:text-amber-400 hover:underline font-bold cursor-pointer"
                                  >
                                    فتح الملف
                                  </button>
                                )}
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ==================== SECTION 3: BUSES & VISUAL SEAT MAP ==================== */}
      {section === 'buses' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-black text-slate-900 dark:text-white">
              سجل الحافلات والمخطط المرئي للمقاعد ({buses.length} حافلة · {unassignedBusPilgrims.length} حاج بانتظار مقعد)
            </h3>
            <button
              type="button"
              onClick={() => setShowNewBusForm((v) => !v)}
              className="px-4 py-2 rounded-xl bg-[#D97706] hover:bg-[#B45309] dark:bg-amber-500 dark:hover:bg-amber-400 text-white dark:text-slate-950 text-xs font-black flex items-center gap-1.5 cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>تسجيل حافلة جديدة</span>
            </button>
          </div>

          {showNewBusForm && (
            <form
              onSubmit={handleCreateBus}
              className="bg-white dark:bg-[#0D1526] border border-amber-400/50 rounded-2xl p-5 grid grid-cols-1 sm:grid-cols-4 gap-3 text-xs"
            >
              <input
                type="text"
                required
                value={busNum}
                onChange={(e) => setBusNum(e.target.value)}
                placeholder="رقم الحافلة (مثال: حافلة 1) *"
                className="px-3 py-2 rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              />
              <input
                type="number"
                min={10}
                max={70}
                value={busCap}
                onChange={(e) => setBusCap(Number(e.target.value))}
                placeholder="سعة الحافلة (49)"
                className="px-3 py-2 font-mono rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              />
              <input
                type="text"
                value={busDriver}
                onChange={(e) => setBusDriver(e.target.value)}
                placeholder="اسم السائق"
                className="px-3 py-2 rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              />
              <input
                type="text"
                value={busDriverPhone}
                onChange={(e) => setBusDriverPhone(e.target.value)}
                placeholder="رقم تواصل السائق"
                dir="ltr"
                className="px-3 py-2 font-mono rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              />
              <input
                type="text"
                value={busSupervisor}
                onChange={(e) => setBusSupervisor(e.target.value)}
                placeholder="مشرف الحافلة"
                className="px-3 py-2 rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              />
              <input
                type="text"
                value={busLinkedGroup}
                onChange={(e) => setBusLinkedGroup(e.target.value)}
                placeholder="رقم المجموعة المرتبطة"
                className="px-3 py-2 rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              />
              <input
                type="text"
                value={busAssembly}
                onChange={(e) => setBusAssembly(e.target.value)}
                placeholder="نقطة التجمع"
                className="px-3 py-2 rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              />
              <input
                type="datetime-local"
                value={busDeparture}
                onChange={(e) => setBusDeparture(e.target.value)}
                className="px-3 py-2 font-mono rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              />
              <div className="sm:col-span-4 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowNewBusForm(false)}
                  className="px-3 py-1.5 font-bold cursor-pointer"
                >
                  إلغاء
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 rounded-xl bg-[#0B1221] dark:bg-amber-500 text-white dark:text-slate-950 font-black cursor-pointer"
                >
                  حفظ الحافلة
                </button>
              </div>
            </form>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
            {/* Bus List */}
            <div className="lg:col-span-4 space-y-2.5">
              {buses.length === 0 ? (
                <div className="bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-800 rounded-2xl p-6 text-center text-xs text-slate-500">
                  سجّل أول حافلة لفتح المخطط التفاعلي للمقاعد.
                </div>
              ) : (
                buses.map((b) => {
                  const occ = busPilgrims.filter((p) => String(p.busNumber || '').trim() === b.busNumber.trim()).length;
                  return (
                    <button
                      key={b.id}
                      type="button"
                      onClick={() => setSelectedBusId(b.id)}
                      className={`w-full text-right p-4 rounded-2xl border transition cursor-pointer space-y-1.5 ${
                        selectedBus?.id === b.id
                          ? 'bg-amber-50/70 dark:bg-amber-500/10 border-amber-500'
                          : 'bg-white dark:bg-[#0D1526] border-slate-200 dark:border-slate-800'
                      }`}
                    >
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-black text-slate-900 dark:text-white">{b.busNumber}</span>
                        <span className="font-mono tabular-nums font-bold text-amber-700 dark:text-amber-400">
                          {occ} / {b.capacity}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">
                        السائق: {b.driverName || '—'} · {b.driverPhone || '—'}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">
                        المشرف: {b.supervisorName || '—'} · التجمع: {b.assemblyPoint || '—'}
                      </div>
                    </button>
                  );
                })
              )}
            </div>

            {/* Interactive Visual 2+2 Coach Seat Map */}
            <div className="lg:col-span-8 bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
              {!selectedBus ? (
                <div className="py-12 text-center text-xs text-slate-500">
                  اختر حافلة لعرض مخطط المقاعد المرئي.
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 pb-3">
                    <div>
                      <h4 className="text-sm font-black text-slate-900 dark:text-white">
                        المخطط المرئي لمقاعد {selectedBus.busNumber} (سعة {selectedBus.capacity} مقعداً)
                      </h4>
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        انقر على أي مقعد متاح لتخصيص حاج فوراً بحماية ذرية ضد التكرار والتعارض المتزامن.
                      </p>
                    </div>
                    <div className="flex items-center gap-3 text-[11px] font-bold">
                      <span className="text-emerald-700 dark:text-emerald-400">■ متاح</span>
                      <span className="text-amber-700 dark:text-amber-400">■ مخصص</span>
                      <span className="text-red-600 dark:text-red-400">■ تعارض</span>
                    </div>
                  </div>

                  {/* Bus Front / Driver Indicator */}
                  <div className="max-w-lg mx-auto space-y-3">
                    <div className="px-4 py-2 rounded-xl bg-slate-100 dark:bg-[#070C18] border border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs font-bold text-slate-600 dark:text-slate-300">
                      <span>مقدمة الحافلة — السائق: {selectedBus.driverName || 'غير محدد'}</span>
                      <span>الباب الأمامي</span>
                    </div>

                    {/* 2 + Aisle + 2 Seat Grid */}
                    <div className="space-y-2">
                      {Array.from({ length: Math.ceil(selectedBus.capacity / 4) }).map((_, rowIdx) => {
                        const base = rowIdx * 4 + 1;
                        const rowSeats = [base, base + 1, null, base + 2, base + 3];
                        return (
                          <div key={rowIdx} className="grid grid-cols-5 gap-2 items-center">
                            {rowSeats.map((sNum, colIdx) => {
                              if (sNum === null) {
                                return (
                                  <div
                                    key={`aisle_${rowIdx}`}
                                    className="text-center text-[10px] text-slate-400 font-mono"
                                  >
                                    ممر
                                  </div>
                                );
                              }
                              if (sNum > selectedBus.capacity) {
                                return <div key={`empty_${colIdx}`} />;
                              }
                              const seatStr = String(sNum);
                              const occupants = selectedBusSeatMap.get(seatStr) || [];
                              const isConflict = occupants.length > 1;
                              const isTaken = occupants.length === 1;

                              return (
                                <button
                                  key={seatStr}
                                  type="button"
                                  onClick={() => {
                                    setActiveSeatModal({ seatNumber: seatStr, occupants });
                                    setSeatAssignPilgrimId('');
                                  }}
                                  className={`p-2 rounded-xl border text-center transition cursor-pointer ${
                                    isConflict
                                      ? 'bg-red-50 dark:bg-red-500/20 border-red-500 text-red-700 dark:text-red-300'
                                      : isTaken
                                      ? 'bg-[#0B1221] dark:bg-amber-500/20 border-[#0B1221] dark:border-amber-500 text-white dark:text-amber-200'
                                      : 'bg-emerald-50/70 dark:bg-emerald-500/10 border-emerald-300 dark:border-emerald-500/30 text-emerald-800 dark:text-emerald-300 hover:border-amber-500'
                                  }`}
                                  title={
                                    isTaken
                                      ? `${resolvePilgrimFullName(occupants[0])}`
                                      : isConflict
                                      ? `تعارض (${occupants.length} حجاج)`
                                      : `مقعد ${seatStr} متاح`
                                  }
                                >
                                  <div className="font-mono tabular-nums text-xs font-black">
                                    {seatStr}
                                  </div>
                                  <div className="text-[10px] truncate mt-0.5">
                                    {isConflict
                                      ? `تعارض (${occupants.length})`
                                      : isTaken
                                      ? occupants[0].firstName
                                      : 'متاح'}
                                  </div>
                                </button>
                              );
                            })}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ==================== SECTION 4: HOUSING & VISUAL ROOM GRID ==================== */}
      {section === 'housing' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-black text-slate-900 dark:text-white">
              إدارة الفنادق والمباني والمخطط المرئي للغرف ({hotels.length} سكن)
            </h3>
            <button
              type="button"
              onClick={() => setShowNewHotelForm((v) => !v)}
              className="px-4 py-2 rounded-xl bg-[#D97706] hover:bg-[#B45309] dark:bg-amber-500 dark:hover:bg-amber-400 text-white dark:text-slate-950 text-xs font-black flex items-center gap-1.5 cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>إضافة فندق / مبنى سكن</span>
            </button>
          </div>

          {showNewHotelForm && (
            <form
              onSubmit={handleCreateHotel}
              className="bg-white dark:bg-[#0D1526] border border-amber-400/50 rounded-2xl p-5 grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs"
            >
              <select
                value={htLocation}
                onChange={(e) => setHtLocation(e.target.value as HousingLocationCity)}
                className="px-3 py-2 font-bold rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              >
                <option value="مكة المكرمة">مكة المكرمة</option>
                <option value="المدينة المنورة">المدينة المنورة</option>
                <option value="منى">منى (المخيمات)</option>
              </select>
              <input
                type="text"
                required
                value={htName}
                onChange={(e) => setHtName(e.target.value)}
                placeholder="اسم الفندق / المخيم *"
                className="px-3 py-2 rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              />
              <input
                type="text"
                value={htBuilding}
                onChange={(e) => setHtBuilding(e.target.value)}
                placeholder="المبنى / البرج"
                className="px-3 py-2 rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              />
              <input
                type="text"
                value={htManager}
                onChange={(e) => setHtManager(e.target.value)}
                placeholder="مسؤول السكن"
                className="px-3 py-2 rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
              />
              <div className="space-y-1">
                <label className="text-[10px] text-slate-500">تاريخ الدخول</label>
                <input
                  type="date"
                  value={htCheckIn}
                  onChange={(e) => setHtCheckIn(e.target.value)}
                  className="w-full px-3 py-2 font-mono rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[10px] text-slate-500">تاريخ الخروج</label>
                <input
                  type="date"
                  value={htCheckOut}
                  onChange={(e) => setHtCheckOut(e.target.value)}
                  className="w-full px-3 py-2 font-mono rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                />
              </div>
              <div className="sm:col-span-3 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowNewHotelForm(false)}
                  className="px-3 py-1.5 font-bold cursor-pointer"
                >
                  إلغاء
                </button>
                <button
                  type="submit"
                  className="px-5 py-2 rounded-xl bg-[#0B1221] dark:bg-amber-500 text-white dark:text-slate-950 font-black cursor-pointer"
                >
                  حفظ الفندق / المبنى
                </button>
              </div>
            </form>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
            <div className="lg:col-span-4 space-y-2.5">
              {hotels.length === 0 ? (
                <div className="bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-800 rounded-2xl p-6 text-center text-xs text-slate-500">
                  أضف أول فندق أو مخيم للبدء بتنظيم الأدوار والغرف بصرياً.
                </div>
              ) : (
                hotels.map((h) => (
                  <button
                    key={h.id}
                    type="button"
                    onClick={() => setSelectedHotelId(h.id)}
                    className={`w-full text-right p-4 rounded-2xl border transition cursor-pointer space-y-1 ${
                      selectedHotel?.id === h.id
                        ? 'bg-amber-50/70 dark:bg-amber-500/10 border-amber-500'
                        : 'bg-white dark:bg-[#0D1526] border-slate-200 dark:border-slate-800'
                    }`}
                  >
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-bold text-amber-700 dark:text-amber-400">{h.location}</span>
                      <span className="font-mono tabular-nums font-bold">{h.rooms.length} غرفة</span>
                    </div>
                    <div className="text-sm font-black text-slate-900 dark:text-white">{h.hotelName}</div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      {h.buildingName} · المسؤول: {h.managerName}
                    </div>
                    {(h.checkInDate || h.checkOutDate) && (
                      <div className="text-[11px] font-mono tabular-nums text-slate-500">
                        {h.checkInDate || '—'} ← {h.checkOutDate || '—'}
                      </div>
                    )}
                  </button>
                ))
              )}
            </div>

            <div className="lg:col-span-8 bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
              {!selectedHotel ? (
                <div className="py-12 text-center text-xs text-slate-500">
                  اختر فندقاً لعرض الأدوار والغرف وحالة الأسرّة المتاحة والمشغولة.
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 pb-3">
                    <div>
                      <h4 className="text-sm font-black text-slate-900 dark:text-white">
                        {selectedHotel.hotelName} ({selectedHotel.location}) — {selectedHotel.buildingName}
                      </h4>
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        مسؤول السكن: {selectedHotel.managerName} · الدخول: {selectedHotel.checkInDate || '—'} · الخروج: {selectedHotel.checkOutDate || '—'}
                      </p>
                    </div>
                  </div>

                  {/* Quick Add Room Form */}
                  <form
                    onSubmit={handleAddRoom}
                    className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-xs p-3 rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-800"
                  >
                    <input
                      type="text"
                      required
                      value={rmNumber}
                      onChange={(e) => setRmNumber(e.target.value)}
                      placeholder="رقم الغرفة (مثال: 305)"
                      className="px-3 py-2 font-mono rounded-xl bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                    />
                    <input
                      type="text"
                      value={rmFloor}
                      onChange={(e) => setRmFloor(e.target.value)}
                      placeholder="الدور (مثال: الدور 3)"
                      className="px-3 py-2 rounded-xl bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                    />
                    <input
                      type="number"
                      min={1}
                      max={20}
                      value={rmCapacity}
                      onChange={(e) => setRmCapacity(Number(e.target.value))}
                      placeholder="عدد الأسرّة"
                      className="px-3 py-2 font-mono rounded-xl bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                    />
                    <select
                      value={rmGender}
                      onChange={(e) => setRmGender(e.target.value as any)}
                      className="px-2.5 py-2 font-bold rounded-xl bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                    >
                      <option value="مفتوح">عام</option>
                      <option value="ذكر">رجال</option>
                      <option value="أنثى">نساء</option>
                      <option value="عائلي">عائلي</option>
                    </select>
                    <button
                      type="submit"
                      className="px-3 py-2 rounded-xl bg-[#0B1221] dark:bg-amber-500 text-white dark:text-slate-950 font-black cursor-pointer"
                    >
                      + إضافة غرفة
                    </button>
                  </form>

                  {/* Visual Floor-by-Floor Room Grid */}
                  {floorsGrouped.length === 0 ? (
                    <div className="py-8 text-center text-xs text-slate-500">
                      أضف الغرف أعلاه لعرض مخطط التسكين المرئي لكل دور.
                    </div>
                  ) : (
                    <div className="space-y-4">
                      {floorsGrouped.map(([floorName, floorRooms]) => (
                        <div key={floorName} className="space-y-2">
                          <div className="text-xs font-black text-slate-700 dark:text-slate-300">
                            {floorName} ({floorRooms.length} غرفة)
                          </div>
                          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2.5">
                            {floorRooms.map((room) => {
                              const occ = getRoomOccupants(selectedHotel, room.roomNumber);
                              const isFull = occ.length >= room.capacity;
                              const isPartial = occ.length > 0 && occ.length < room.capacity;
                              return (
                                <button
                                  key={room.id}
                                  type="button"
                                  onClick={() => {
                                    setActiveRoomModal(room);
                                    setRoomAssignPilgrimId('');
                                  }}
                                  className={`p-3 rounded-xl border text-right transition cursor-pointer space-y-1.5 ${
                                    isFull
                                      ? 'bg-[#0B1221] dark:bg-slate-800 border-[#0B1221] dark:border-amber-500/60 text-white'
                                      : isPartial
                                      ? 'bg-amber-50/70 dark:bg-amber-500/10 border-amber-400 text-slate-900 dark:text-white'
                                      : 'bg-emerald-50/60 dark:bg-emerald-500/10 border-emerald-300 dark:border-emerald-500/30 text-slate-900 dark:text-white'
                                  }`}
                                >
                                  <div className="flex items-center justify-between text-xs">
                                    <span className="font-mono tabular-nums font-black">
                                      غرفة {room.roomNumber}
                                    </span>
                                    <BedDouble className="w-3.5 h-3.5 opacity-80" />
                                  </div>
                                  <div className="text-[11px] font-mono tabular-nums font-bold">
                                    {occ.length} / {room.capacity} أسرّة
                                  </div>
                                  <div className="text-[10px] opacity-80 truncate">
                                    {isFull ? 'مكتملة' : isPartial ? 'متاح أسرّة' : 'متاحة بالكامل'} · {room.genderPolicy || 'عام'}
                                  </div>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ==================== SECTION 5 & 6: BULK EXCEL & MANIFESTS ==================== */}
      {(section === 'bulk' || section === 'manifests') && (
        <OperationsManifestsAndBulk
          mode={section}
          pilgrims={pilgrims}
          groups={groups}
          flights={flights}
          buses={buses}
          hotels={hotels}
          actorName={actorName}
          canManageOperations={canManageOperations}
          onPilgrimPatched={onPilgrimPatched}
        />
      )}

      {/* ==================== MODAL: GROUP TRANSFER ==================== */}
      {transferPilgrim && (
        <div className="fixed inset-0 z-50 bg-slate-950/70 flex items-center justify-center p-4">
          <form
            onSubmit={handleConfirmGroupTransfer}
            className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-2xl max-w-md w-full p-5 space-y-3.5 text-xs"
          >
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-2.5">
              <h4 className="text-sm font-black text-slate-900 dark:text-white">
                نقل الحاج إلى مجموعة أخرى
              </h4>
              <button type="button" onClick={() => setTransferPilgrim(null)} className="cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div>
              الحاج: <strong>{resolvePilgrimFullName(transferPilgrim)}</strong> (الحالية:{' '}
              {transferPilgrim.groupNumber || 'بدون مجموعة'})
            </div>
            <select
              required
              value={transferTargetGroupId}
              onChange={(e) => setTransferTargetGroupId(e.target.value)}
              className="w-full px-3 py-2 font-bold rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
            >
              <option value="">اختر المجموعة المستهدفة...</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.groupNumber} — {g.name} (السعة: {g.capacity})
                </option>
              ))}
            </select>
            <input
              type="text"
              required
              value={transferReason}
              onChange={(e) => setTransferReason(e.target.value)}
              placeholder="سبب النقل (إلزامي للتوثيق والاعتماد)..."
              className="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
            />
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" onClick={() => setTransferPilgrim(null)} className="px-3 py-1.5 font-bold cursor-pointer">
                إلغاء
              </button>
              <button
                type="submit"
                disabled={transferringGrp}
                className="px-4 py-2 rounded-xl bg-amber-500 text-slate-950 font-black cursor-pointer"
              >
                {transferringGrp ? 'جاري النقل...' : 'اعتماد النقل'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ==================== MODAL: VISUAL SEAT ASSIGNMENT ==================== */}
      {activeSeatModal && selectedBus && (
        <div className="fixed inset-0 z-50 bg-slate-950/70 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-2xl max-w-md w-full p-5 space-y-4 text-xs">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-2.5">
              <h4 className="text-sm font-black text-slate-900 dark:text-white">
                {selectedBus.busNumber} — مقعد رقم {activeSeatModal.seatNumber}
              </h4>
              <button type="button" onClick={() => setActiveSeatModal(null)} className="cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>

            {activeSeatModal.occupants.length > 0 ? (
              <div className="space-y-2.5">
                {activeSeatModal.occupants.length > 1 && (
                  <div className="p-2.5 rounded-xl bg-red-50 dark:bg-red-500/10 text-red-700 dark:text-red-300 font-bold flex items-center gap-1.5">
                    <AlertTriangle className="w-4 h-4 shrink-0" />
                    <span>تعارض حجز: أكثر من حاج على نفس المقعد! يرجى إخلاء أحدهم فوراً.</span>
                  </div>
                )}
                {activeSeatModal.occupants.map((occ) => (
                  <div
                    key={occ.id}
                    className="p-3 rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2"
                  >
                    <div>
                      <div className="font-bold text-slate-900 dark:text-white">
                        {resolvePilgrimFullName(occ)}
                      </div>
                      <div className="text-[11px] font-mono text-slate-500">{occ.nationalId}</div>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleClearBusSeat(occ)}
                      className="px-2.5 py-1 rounded-lg bg-red-50 dark:bg-red-500/15 text-red-700 dark:text-red-300 font-bold cursor-pointer"
                    >
                      إخلاء المقعد
                    </button>
                  </div>
                ))}
              </div>
            ) : (
              <div className="space-y-3">
                <div className="text-emerald-700 dark:text-emerald-400 font-bold flex items-center gap-1.5">
                  <CheckCircle2 className="w-4 h-4" />
                  <span>المقعد متاح للتخصيص الفوري</span>
                </div>
                <select
                  value={seatAssignPilgrimId}
                  onChange={(e) => setSeatAssignPilgrimId(e.target.value)}
                  className="w-full px-3 py-2 font-bold rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                >
                  <option value="">اختر حاج من ركاب الحافلات...</option>
                  {busPilgrims.map((p) => (
                    <option key={p.id} value={p.id}>
                      {resolvePilgrimFullName(p)} — {p.busNumber ? `${p.busNumber} مقعد ${p.busSeat || '؟'}` : 'غير مخصص'}
                    </option>
                  ))}
                </select>
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setActiveSeatModal(null)}
                    className="px-3 py-1.5 font-bold cursor-pointer"
                  >
                    إلغاء
                  </button>
                  <button
                    type="button"
                    disabled={!seatAssignPilgrimId}
                    onClick={handleAssignSeatFromMap}
                    className="px-4 py-2 rounded-xl bg-[#D97706] text-white font-black cursor-pointer disabled:opacity-40"
                  >
                    تثبيت المقعد
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ==================== MODAL: VISUAL ROOM ASSIGNMENT ==================== */}
      {activeRoomModal && selectedHotel && (
        <div className="fixed inset-0 z-50 bg-slate-950/70 flex items-center justify-center p-4">
          <div className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-2xl max-w-md w-full p-5 space-y-4 text-xs">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-2.5">
              <h4 className="text-sm font-black text-slate-900 dark:text-white">
                {selectedHotel.hotelName} — غرفة {activeRoomModal.roomNumber} ({activeRoomModal.floor})
              </h4>
              <button type="button" onClick={() => setActiveRoomModal(null)} className="cursor-pointer">
                <X className="w-4 h-4" />
              </button>
            </div>

            {(() => {
              const occupants = getRoomOccupants(selectedHotel, activeRoomModal.roomNumber);
              const canAddMore = occupants.length < activeRoomModal.capacity;
              return (
                <div className="space-y-3">
                  <div className="font-bold text-slate-700 dark:text-slate-300">
                    المسكنون حالياً ({occupants.length} / {activeRoomModal.capacity} أسرّة):
                  </div>
                  {occupants.length === 0 ? (
                    <div className="text-slate-500">الغرفة فارغة حالياً.</div>
                  ) : (
                    <div className="space-y-1.5">
                      {occupants.map((o) => (
                        <div
                          key={o.id}
                          className="p-2.5 rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-800 flex items-center justify-between"
                        >
                          <span className="font-bold text-slate-900 dark:text-white">
                            {resolvePilgrimFullName(o)}
                          </span>
                          <span className="font-mono text-[11px] text-slate-500">{o.nationalId}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  {canAddMore ? (
                    <div className="pt-2 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
                      <select
                        value={roomAssignPilgrimId}
                        onChange={(e) => setRoomAssignPilgrimId(e.target.value)}
                        className="w-full px-3 py-2 font-bold rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
                      >
                        <option value="">+ تسكين حاج في هذه الغرفة...</option>
                        {activePilgrims
                          .filter((p) => !occupants.some((o) => o.id === p.id))
                          .map((p) => (
                            <option key={p.id} value={p.id}>
                              {resolvePilgrimFullName(p)} — {getPilgrimRoomForLocation(p, selectedHotel.location) || 'غير مسكن'}
                            </option>
                          ))}
                      </select>
                      <button
                        type="button"
                        disabled={!roomAssignPilgrimId}
                        onClick={handleAssignRoomToPilgrim}
                        className="w-full py-2 rounded-xl bg-[#D97706] text-white font-black cursor-pointer disabled:opacity-40"
                      >
                        اعتماد التسكين في الغرفة
                      </button>
                    </div>
                  ) : (
                    <div className="p-2.5 rounded-xl bg-amber-50 dark:bg-amber-500/10 text-amber-800 dark:text-amber-300 font-bold">
                      الغرفة مكتملة السعة ولا يمكن إضافة المزيد من الحجاج.
                    </div>
                  )}
                </div>
              );
            })()}
          </div>
        </div>
      )}
    </div>
  );
};
