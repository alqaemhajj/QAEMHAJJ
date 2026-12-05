import React, { useMemo, useState } from 'react';
import type ExcelJS from 'exceljs';
import {
  AlertCircle,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  Printer,
  Upload,
} from 'lucide-react';
import type { Pilgrim } from '../../types';
import type {
  BulkImportValidationSummary,
  OperationalBus,
  OperationalFlight,
  OperationalGroup,
  OperationalHotel,
} from '../../types/operations';
import {
  isPilgrimActiveForOps,
  RawBulkImportRow,
  validateBulkOperationsRows,
} from '../../utils/operationsEngine';
import {
  isAirPackageOrPilgrim,
  resolvePilgrimFileNumber,
  resolvePilgrimFullName,
} from '../../utils/pilgrimJourneyEngine';
import { getAdminAuthHeaders } from '../../lib/adminApiClient';
import {
  resolveApiUrl,
  SERVER_API_REQUIRED_ERROR,
} from '../../lib/apiClient';

interface OperationsManifestsAndBulkProps {
  mode: 'bulk' | 'manifests';
  pilgrims: Pilgrim[];
  groups: OperationalGroup[];
  flights: OperationalFlight[];
  buses: OperationalBus[];
  hotels: OperationalHotel[];
  actorName: string;
  canManageOperations?: boolean;
  onPilgrimPatched?: (pilgrimId: string, patch: Partial<Pilgrim>) => void;
}

type ManifestType =
  | 'flight_passengers'
  | 'bus_passengers'
  | 'seats_manifest'
  | 'rooms_manifest'
  | 'groups_manifest'
  | 'unhoused_pilgrims';

export const OperationsManifestsAndBulk: React.FC<OperationsManifestsAndBulkProps> = ({
  mode,
  pilgrims,
  groups,
  flights,
  buses,
  hotels,
  actorName,
  canManageOperations = true,
  onPilgrimPatched,
}) => {
  const activePilgrims = useMemo(
    () => pilgrims.filter((p) => isPilgrimActiveForOps(p)),
    [pilgrims]
  );

  // ================= BULK EXCEL IMPORT STATE =================
  const [preview, setPreview] = useState<BulkImportValidationSummary | null>(null);
  const [lastRawRows, setLastRawRows] = useState<RawBulkImportRow[]>([]);
  const [parsing, setParsing] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [importMessage, setImportMessage] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  // ================= MANIFESTS STATE =================
  const [manifestType, setManifestType] = useState<ManifestType>('flight_passengers');
  const [selectedFilterVal, setSelectedFilterVal] = useState<string>('all');

  const handleDownloadTemplate = async () => {
    const ExcelJSMod = await import('exceljs');
    const ExcelJSRuntime = (ExcelJSMod as any).default || ExcelJSMod;
    const wb: ExcelJS.Workbook = new ExcelJSRuntime.Workbook();
    const ws = wb.addWorksheet('نموذج التحديث الجماعي', { views: [{ rightToLeft: true }] });
    ws.columns = [
      { header: 'رقم الهوية أو الملف', key: 'identifier', width: 22 },
      { header: 'رقم المجموعة', key: 'groupNumber', width: 16 },
      { header: 'رقم الحافلة', key: 'busNumber', width: 16 },
      { header: 'رقم المقعد', key: 'busSeat', width: 14 },
      { header: 'رقم الرحلة', key: 'flightNumber', width: 16 },
      { header: 'رقم التذكرة', key: 'flightTicketNumber', width: 18 },
      { header: 'مقعد الطائرة', key: 'flightSeatNumber', width: 14 },
      { header: 'غرفة مكة', key: 'roomNumberMakkah', width: 14 },
      { header: 'غرفة المدينة', key: 'roomNumberMadinah', width: 14 },
      { header: 'تسكين منى', key: 'roomNumberMina', width: 16 },
      { header: 'تاريخ الدخول', key: 'checkInDate', width: 16 },
      { header: 'تاريخ الخروج', key: 'checkOutDate', width: 16 },
    ];
    ws.getRow(1).font = { bold: true };
    if (activePilgrims[0]) {
      ws.addRow({
        identifier: activePilgrims[0].nationalId,
        groupNumber: activePilgrims[0].groupNumber || 'G-01',
        busNumber: activePilgrims[0].busNumber || 'حافلة 1',
        busSeat: activePilgrims[0].busSeat || '12',
        flightNumber: activePilgrims[0].flightNumberOutbound || '',
        flightTicketNumber: activePilgrims[0].flightTicketNumber || '',
        flightSeatNumber: activePilgrims[0].flightSeatNumber || '',
        roomNumberMakkah: activePilgrims[0].roomNumberMakkah || '301',
        roomNumberMadinah: activePilgrims[0].roomNumberMadinah || '204',
        roomNumberMina: activePilgrims[0].roomNumberMina || 'مخيم أ',
        checkInDate: activePilgrims[0].roomCheckInDate || '2027-05-10',
        checkOutDate: activePilgrims[0].roomCheckOutDate || '2027-05-20',
      });
    }
    const buf = await wb.xlsx.writeBuffer();
    const blob = new Blob([buf], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'نموذج_التوزيع_الجماعي_قافلة_القائم.xlsx';
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setParsing(true);
    setImportMessage(null);
    setPreview(null);

    try {
      const buffer = await file.arrayBuffer();
      const ExcelJSMod = await import('exceljs');
      const ExcelJSRuntime = (ExcelJSMod as any).default || ExcelJSMod;
      const wb: ExcelJS.Workbook = new ExcelJSRuntime.Workbook();
      await wb.xlsx.load(buffer);
      const ws = wb.worksheets[0];
      if (!ws) {
        setImportMessage({ type: 'error', text: 'الملف لا يحتوي على أوراق عمل صالحة.' });
        return;
      }

      const rawRows: RawBulkImportRow[] = [];
      const headerRow = ws.getRow(1);
      const colMap = new Map<string, number>();
      headerRow.eachCell((cell, colNumber) => {
        const label = String(cell.value || '').trim();
        if (label) colMap.set(label, colNumber);
      });

      const pick = (row: ExcelJS.Row, candidates: string[], fallbackIdx: number) => {
        for (const c of candidates) {
          const idx = colMap.get(c);
          if (idx) return String(row.getCell(idx).value ?? '').trim();
        }
        return String(row.getCell(fallbackIdx).value ?? '').trim();
      };

      ws.eachRow((row, rowNumber) => {
        if (rowNumber === 1) return;
        const identifier = pick(row, ['رقم الهوية أو الملف', 'رقم الهوية', 'رقم الملف', 'nationalId'], 1);
        const groupNumber = pick(row, ['رقم المجموعة', 'المجموعة', 'groupNumber'], 2);
        const busNumber = pick(row, ['رقم الحافلة', 'الحافلة', 'الباص', 'busNumber'], 3);
        const busSeat = pick(row, ['رقم المقعد', 'مقعد الحافلة', 'busSeat'], 4);
        const flightNumber = pick(row, ['رقم الرحلة', 'رحلة الذهاب', 'flightNumber'], 5);
        const flightTicketNumber = pick(row, ['رقم التذكرة', 'PNR', 'flightTicketNumber'], 6);
        const flightSeatNumber = pick(row, ['مقعد الطائرة', 'flightSeatNumber'], 7);
        const roomNumberMakkah = pick(row, ['غرفة مكة', 'غرفة مكة المكرمة', 'roomNumberMakkah'], 8);
        const roomNumberMadinah = pick(row, ['غرفة المدينة', 'غرفة المدينة المنورة', 'roomNumberMadinah'], 9);
        const roomNumberMina = pick(row, ['تسكين منى', 'مخيم منى', 'roomNumberMina'], 10);
        const checkInDate = pick(row, ['تاريخ الدخول', 'checkInDate'], 11);
        const checkOutDate = pick(row, ['تاريخ الخروج', 'checkOutDate'], 12);

        if (
          !identifier &&
          !groupNumber &&
          !busNumber &&
          !busSeat &&
          !flightNumber &&
          !roomNumberMakkah &&
          !roomNumberMadinah &&
          !roomNumberMina &&
          !checkInDate &&
          !checkOutDate
        ) {
          return;
        }
        rawRows.push({
          identifier,
          groupNumber,
          busNumber,
          busSeat,
          flightNumber,
          flightTicketNumber,
          flightSeatNumber,
          roomNumberMakkah,
          roomNumberMadinah,
          roomNumberMina,
          checkInDate,
          checkOutDate,
        });
      });

      if (rawRows.length === 0) {
        setImportMessage({ type: 'error', text: 'لم يتم العثور على صفوف بيانات في الملف.' });
        return;
      }

      const summary = validateBulkOperationsRows({
        rawRows,
        pilgrims: activePilgrims,
        buses,
        hotels,
        groups,
        flights,
      });
      setLastRawRows(rawRows);
      setPreview(summary);
    } catch {
      setImportMessage({
        type: 'error',
        text: 'تعذر قراءة ملف Excel. يرجى التأكد من أن الصيغة .xlsx مطابقة للنموذج.',
      });
    } finally {
      setParsing(false);
      e.target.value = '';
    }
  };

  const handleCommitValidRows = async () => {
    if (!canManageOperations) {
      setImportMessage({
        type: 'error',
        text: 'لا تملك صلاحية اعتماد التحديث الجماعي عبر Excel.',
      });
      return;
    }
    if (!preview) return;
    if (preview.errorRows > 0) {
      setImportMessage({
        type: 'error',
        text: 'تم إيقاف الحفظ (نظام الكل أو لا شيء): يحتوي الملف على صفوف بها أخطاء أو تعارضات. لن يتم حفظ أي صف حتى تصحيح جميع الأخطاء.',
      });
      return;
    }
    if (preview.validRows === 0) return;

    setCommitting(true);
    setImportMessage(null);

    try {
      const headers = await getAdminAuthHeaders();
      const resp = await fetch(resolveApiUrl('/api/operations/bulk-import/commit'), {
        method: 'POST',
        headers,
        body: JSON.stringify({ rows: lastRawRows, mode: 'all_or_nothing' }),
      }).catch(() => null);

      if (!resp) {
        setImportMessage({
          type: 'error',
          text: SERVER_API_REQUIRED_ERROR,
        });
        return;
      }

      const data = await resp.json().catch(() => ({}));
      if (resp.status === 401 || resp.status === 403 || resp.status === 422 || !resp.ok) {
        if (data.summary) setPreview(data.summary);
        setImportMessage({
          type: 'error',
          text: data.error || 'رفض الخادم اعتماد الملف لوجود أخطاء أو لعدم توفر الصلاحية.',
        });
        return;
      }

      if (Array.isArray(data.committedPatches)) {
        for (const item of data.committedPatches) {
          onPilgrimPatched?.(item.pilgrimId, item.patch);
        }
      }
      setImportMessage({
        type: 'success',
        text: `تم الفحص وإعادة التحقق على الخادم وحفظ التحديث الجماعي بنجاح — المقبولة: ${data.acceptedCount} | المرفوضة: ${data.rejectedCount || 0}.`,
      });
      setPreview(null);
      setLastRawRows([]);
    } catch {
      setImportMessage({ type: 'error', text: 'حدث خطأ أثناء حفظ التحديث الجماعي.' });
    } finally {
      setCommitting(false);
    }
  };

  // ================= OPERATIONAL MANIFESTS DATA BUILDER =================
  const manifestData = useMemo(() => {
    if (manifestType === 'flight_passengers') {
      const airPilgrims = activePilgrims.filter((p) => isAirPackageOrPilgrim(p, null));
      const filtered =
        selectedFilterVal === 'all'
          ? airPilgrims
          : airPilgrims.filter((p) => (p.flightNumberOutbound || 'غير محدد') === selectedFilterVal);
      return {
        title: 'كشف الركاب لكل رحلة طيران',
        filterLabel: 'تصفية حسب الرحلة',
        filterOptions: Array.from(
          new Set(airPilgrims.map((p) => (p.flightNumberOutbound || 'غير محدد').trim()))
        ),
        headers: ['رقم الملف', 'اسم الحاج', 'الهوية', 'شركة الطيران', 'رحلة الذهاب', 'رحلة العودة', 'رقم التذكرة', 'المقعد', 'الأمتعة'],
        rows: filtered.map((p) => [
          resolvePilgrimFileNumber(p),
          resolvePilgrimFullName(p),
          p.nationalId,
          p.flightAirline || '—',
          p.flightNumberOutbound || 'غير محدد',
          p.flightNumberReturn || '—',
          p.flightTicketNumber || 'غير محدد',
          p.flightSeatNumber || '—',
          p.flightBaggage || '—',
        ]),
      };
    }

    if (manifestType === 'bus_passengers') {
      const busPilgrims = activePilgrims.filter((p) => !isAirPackageOrPilgrim(p, null));
      const filtered =
        selectedFilterVal === 'all'
          ? busPilgrims
          : busPilgrims.filter((p) => (p.busNumber || 'غير مخصص') === selectedFilterVal);
      return {
        title: 'كشف الحجاج لكل حافلة',
        filterLabel: 'تصفية حسب الحافلة',
        filterOptions: Array.from(
          new Set(busPilgrims.map((p) => (p.busNumber || 'غير مخصص').trim()))
        ),
        headers: ['رقم الملف', 'اسم الحاج', 'الهوية', 'الجوال', 'الحافلة', 'رقم المقعد', 'المجموعة', 'نقطة التجمع'],
        rows: filtered.map((p) => [
          resolvePilgrimFileNumber(p),
          resolvePilgrimFullName(p),
          p.nationalId,
          p.mobile,
          p.busNumber || 'غير مخصص',
          p.busSeat || 'غير مخصص',
          p.groupNumber || p.groupName || '—',
          p.busAssemblyPoint || '—',
        ]),
      };
    }

    if (manifestType === 'seats_manifest') {
      const rows = activePilgrims
        .filter((p) => p.busSeat || p.flightSeatNumber)
        .map((p) => [
          resolvePilgrimFileNumber(p),
          resolvePilgrimFullName(p),
          isAirPackageOrPilgrim(p, null) ? 'طيران' : 'حافلة',
          isAirPackageOrPilgrim(p, null)
            ? p.flightNumberOutbound || '—'
            : p.busNumber || '—',
          isAirPackageOrPilgrim(p, null)
            ? p.flightSeatNumber || '—'
            : p.busSeat || '—',
          p.mobile,
        ]);
      return {
        title: 'كشف المقاعد المخصصة (الحافلات والطيران)',
        filterLabel: '',
        filterOptions: [],
        headers: ['رقم الملف', 'اسم الحاج', 'الوسيلة', 'الرحلة / الحافلة', 'رقم المقعد', 'الجوال'],
        rows,
      };
    }

    if (manifestType === 'rooms_manifest') {
      const housed = activePilgrims.filter(
        (p) => p.roomNumberMakkah || p.roomNumber || p.roomNumberMadinah || p.roomNumberMina
      );
      return {
        title: 'كشف الغرف والتسكين (مكة والمدينة ومنى)',
        filterLabel: '',
        filterOptions: [],
        headers: ['رقم الملف', 'اسم الحاج', 'فندق / غرفة مكة', 'فندق / غرفة المدينة', 'تسكين منى', 'تاريخ الدخول', 'تاريخ الخروج'],
        rows: housed.map((p) => [
          resolvePilgrimFileNumber(p),
          resolvePilgrimFullName(p),
          p.roomNumberMakkah || p.roomNumber
            ? `${p.hotelMakkahName ? `${p.hotelMakkahName} - ` : ''}غرفة ${p.roomNumberMakkah || p.roomNumber}`
            : 'غير مسكن',
          p.roomNumberMadinah
            ? `${p.hotelMadinahName ? `${p.hotelMadinahName} - ` : ''}غرفة ${p.roomNumberMadinah}`
            : 'غير مسكن',
          p.roomNumberMina || 'غير مسكن',
          p.roomCheckInDate || '—',
          p.roomCheckOutDate || '—',
        ]),
      };
    }

    if (manifestType === 'groups_manifest') {
      const filtered =
        selectedFilterVal === 'all'
          ? activePilgrims
          : activePilgrims.filter((p) => (p.groupNumber || 'بدون مجموعة') === selectedFilterVal);
      return {
        title: 'كشف توزيع المجموعات والمشرفين',
        filterLabel: 'تصفية حسب المجموعة',
        filterOptions: Array.from(
          new Set(activePilgrims.map((p) => (p.groupNumber || 'بدون مجموعة').trim()))
        ),
        headers: ['رقم المجموعة', 'اسم المجموعة', 'المشرف', 'رقم الملف', 'اسم الحاج', 'الباقة', 'الجوال'],
        rows: filtered.map((p) => [
          p.groupNumber || 'بدون مجموعة',
          p.groupName || '—',
          p.assignedSupervisorName || 'غير محدد',
          resolvePilgrimFileNumber(p),
          resolvePilgrimFullName(p),
          p.selectedPackage || '—',
          p.mobile,
        ]),
      };
    }

    // unhoused_pilgrims
    const unhoused = activePilgrims.filter((p) => {
      const isUmrah = (p.selectedPackage || '').includes('عمرة') || p.hajjType === 'عمرة';
      const hasMakkah = Boolean((p.roomNumberMakkah || p.roomNumber || '').trim());
      const hasMina = Boolean((p.roomNumberMina || '').trim());
      return !hasMakkah || (!isUmrah && !hasMina);
    });
    return {
      title: 'كشف الحجاج غير المسكنين',
      filterLabel: '',
      filterOptions: [],
      headers: ['رقم الملف', 'اسم الحاج', 'الهوية', 'الباقة', 'المجموعة', 'حالة مكة', 'حالة المدينة', 'حالة منى'],
      rows: unhoused.map((p) => [
        resolvePilgrimFileNumber(p),
        resolvePilgrimFullName(p),
        p.nationalId,
        p.selectedPackage || '—',
        p.groupNumber || '—',
        p.roomNumberMakkah || p.roomNumber || 'ناقص',
        p.roomNumberMadinah || 'ناقص',
        p.roomNumberMina || 'ناقص',
      ]),
    };
  }, [manifestType, selectedFilterVal, activePilgrims]);

  const handleExportManifestExcel = async () => {
    const ExcelJSMod = await import('exceljs');
    const ExcelJSRuntime = (ExcelJSMod as any).default || ExcelJSMod;
    const wb: ExcelJS.Workbook = new ExcelJSRuntime.Workbook();
    const ws = wb.addWorksheet(manifestData.title.slice(0, 30), { views: [{ rightToLeft: true }] });
    ws.addRow(manifestData.headers);
    ws.getRow(1).font = { bold: true };
    manifestData.rows.forEach((r) => ws.addRow(r));
    ws.columns.forEach((col) => {
      col.width = 20;
    });
    const buf = await wb.xlsx.writeBuffer();
    const blob = new Blob([buf], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${manifestData.title.replace(/\s+/g, '_')}_${new Date().toISOString().slice(0, 10)}.xlsx`;
    a.click();
    URL.revokeObjectURL(url);
  };

  if (mode === 'bulk') {
    return (
      <div className="space-y-5 text-right" dir="rtl">
        <div className="bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h3 className="text-base font-black text-slate-900 dark:text-white flex items-center gap-2">
                <FileSpreadsheet className="w-5 h-5 text-amber-600 dark:text-amber-400" />
                <span>التحديث الجماعي عبر Excel مع الفحص المسبق واكتشاف التعارضات</span>
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                ارفع ملف توزيع المقاعد والغرف والمجموعات لمعاينته بالكامل قبل الحفظ؛ يمنع النظام اعتماد أي صفوف مكررة أو متعارضة.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleDownloadTemplate}
                className="px-3.5 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200 flex items-center gap-1.5 cursor-pointer hover:border-amber-500"
              >
                <Download className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                <span>تحميل نموذج Excel</span>
              </button>
              <label className="px-4 py-2 rounded-xl bg-[#D97706] hover:bg-[#B45309] dark:bg-amber-500 dark:hover:bg-amber-400 text-white dark:text-slate-950 text-xs font-black flex items-center gap-1.5 cursor-pointer">
                <Upload className="w-4 h-4" />
                <span>{parsing ? 'جاري فحص الملف...' : 'رفع ملف Excel للمعاينة'}</span>
                <input
                  type="file"
                  accept=".xlsx"
                  onChange={handleFileSelected}
                  className="hidden"
                />
              </label>
            </div>
          </div>

          {importMessage && (
            <div
              className={`p-3.5 rounded-xl border text-xs font-bold ${
                importMessage.type === 'success'
                  ? 'bg-emerald-50 dark:bg-emerald-500/10 border-emerald-200 dark:border-emerald-500/30 text-emerald-800 dark:text-emerald-300'
                  : 'bg-red-50 dark:bg-red-500/10 border-red-200 dark:border-red-500/30 text-red-700 dark:text-red-300'
              }`}
            >
              {importMessage.text}
            </div>
          )}

          {preview && (
            <div className="space-y-4 pt-2">
              <div className="flex flex-wrap items-center justify-between gap-3 p-4 rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-800 text-xs">
                <div className="flex flex-wrap items-center gap-4 font-bold">
                  <span>إجمالي الصفوف: <strong className="font-mono tabular-nums">{preview.totalRows}</strong></span>
                  <span className="text-emerald-700 dark:text-emerald-400">
                    صفوف صالحة: <strong className="font-mono tabular-nums">{preview.validRows}</strong>
                  </span>
                  <span className={preview.errorRows > 0 ? 'text-red-600 dark:text-red-400' : 'text-slate-500'}>
                    أخطاء وتعارضات: <strong className="font-mono tabular-nums">{preview.errorRows}</strong>
                  </span>
                </div>

                <button
                  type="button"
                  disabled={committing || preview.errorRows > 0 || preview.validRows === 0}
                  onClick={handleCommitValidRows}
                  className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  {committing
                    ? 'جاري الاعتماد والحفظ...'
                    : preview.errorRows > 0
                    ? 'يوجد أخطاء تمنع الاعتماد'
                    : `اعتماد وحفظ ${preview.validRows} صف صالح`}
                </button>
              </div>

              <div className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-xl">
                <table className="w-full text-xs text-right">
                  <thead className="bg-slate-50 dark:bg-[#070C18] text-slate-600 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
                    <tr>
                      <th className="py-2 px-3">الصف</th>
                      <th className="py-2 px-3">الحاج المطابق</th>
                      <th className="py-2 px-3">المجموعة</th>
                      <th className="py-2 px-3">الحافلة / المقعد</th>
                      <th className="py-2 px-3">الرحلة / التذكرة / المقعد</th>
                      <th className="py-2 px-3">السكن (مكة / المدينة / منى)</th>
                      <th className="py-2 px-3">نتيجة الفحص</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                    {preview.rows.map((r) => (
                      <tr
                        key={r.rowIndex}
                        className={
                          r.status === 'error'
                            ? 'bg-red-50/60 dark:bg-red-500/10'
                            : 'hover:bg-slate-50 dark:hover:bg-slate-800/30'
                        }
                      >
                        <td className="py-2 px-3 font-mono tabular-nums">{r.rowIndex}</td>
                        <td className="py-2 px-3 font-bold text-slate-900 dark:text-white">
                          {r.matchedPilgrimName || r.identifier || '—'}
                        </td>
                        <td className="py-2 px-3">{r.groupNumber || '—'}</td>
                        <td className="py-2 px-3 font-mono tabular-nums">
                          {r.busNumber || r.busSeat ? `${r.busNumber || '—'} / ${r.busSeat || '—'}` : '—'}
                        </td>
                        <td className="py-2 px-3 font-mono tabular-nums">
                          {r.flightNumber || r.flightTicketNumber
                            ? `${r.flightNumber || '—'} · ${r.flightTicketNumber || '—'} · ${r.flightSeatNumber || '—'}`
                            : '—'}
                        </td>
                        <td className="py-2 px-3 font-mono tabular-nums">
                          {r.roomNumberMakkah || '—'} / {r.roomNumberMadinah || '—'} / {r.roomNumberMina || '—'}
                        </td>
                        <td className="py-2 px-3">
                          {r.status === 'valid' ? (
                            <span className="text-emerald-700 dark:text-emerald-400 font-bold inline-flex items-center gap-1">
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              <span>صالح للاعتماد</span>
                            </span>
                          ) : (
                            <div className="text-red-600 dark:text-red-400 font-bold space-y-0.5">
                              {r.errors.map((err, ei) => (
                                <div key={ei} className="flex items-center gap-1">
                                  <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                                  <span>{err}</span>
                                </div>
                              ))}
                            </div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  // ================= OPERATIONAL MANIFESTS VIEW =================
  return (
    <div className="space-y-4 text-right" dir="rtl">
      <div className="bg-white dark:bg-[#0D1526] border border-slate-200 dark:border-slate-800 rounded-2xl p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { id: 'flight_passengers', label: 'كشف ركاب الرحلات' },
                { id: 'bus_passengers', label: 'كشف حجاج الحافلات' },
                { id: 'seats_manifest', label: 'كشف المقاعد' },
                { id: 'rooms_manifest', label: 'كشف الغرف' },
                { id: 'groups_manifest', label: 'كشف توزيع المجموعات' },
                { id: 'unhoused_pilgrims', label: 'كشف غير المسكنين' },
              ] as Array<{ id: ManifestType; label: string }>
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  setManifestType(tab.id);
                  setSelectedFilterVal('all');
                }}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap cursor-pointer transition ${
                  manifestType === tab.id
                    ? 'bg-[#0B1221] dark:bg-amber-500 text-white dark:text-slate-950'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => window.print()}
              className="px-3.5 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200 flex items-center gap-1.5 cursor-pointer"
            >
              <Printer className="w-4 h-4 text-amber-600 dark:text-amber-400" />
              <span>طباعة الكشف</span>
            </button>
            <button
              type="button"
              onClick={handleExportManifestExcel}
              className="px-4 py-2 rounded-xl bg-[#0B1221] dark:bg-amber-500 text-white dark:text-slate-950 text-xs font-black flex items-center gap-1.5 cursor-pointer"
            >
              <Download className="w-4 h-4" />
              <span>تصدير Excel</span>
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 dark:border-slate-800 pt-3">
          <div>
            <h4 className="text-sm font-black text-slate-900 dark:text-white">
              {manifestData.title}
            </h4>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
              عدد السجلات: {manifestData.rows.length}
            </p>
          </div>

          {manifestData.filterOptions.length > 0 && (
            <select
              value={selectedFilterVal}
              onChange={(e) => setSelectedFilterVal(e.target.value)}
              className="px-3 py-1.5 text-xs font-bold rounded-xl bg-slate-50 dark:bg-[#070C18] border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white"
            >
              <option value="all">{manifestData.filterLabel}: الكل</option>
              {manifestData.filterOptions.map((opt) => (
                <option key={opt} value={opt}>
                  {opt}
                </option>
              ))}
            </select>
          )}
        </div>

        <div className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-xl">
          <table className="w-full text-xs text-right">
            <thead className="bg-slate-50 dark:bg-[#070C18] text-slate-600 dark:text-slate-400 border-b border-slate-200 dark:border-slate-800">
              <tr>
                <th className="py-2.5 px-3 font-bold">#</th>
                {manifestData.headers.map((h) => (
                  <th key={h} className="py-2.5 px-3 font-bold whitespace-nowrap">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
              {manifestData.rows.length === 0 ? (
                <tr>
                  <td colSpan={manifestData.headers.length + 1} className="py-8 text-center text-slate-500">
                    لا توجد بيانات في هذا الكشف حالياً.
                  </td>
                </tr>
              ) : (
                manifestData.rows.map((row, idx) => (
                  <tr key={idx} className="hover:bg-slate-50 dark:hover:bg-slate-800/30">
                    <td className="py-2 px-3 font-mono tabular-nums text-slate-400">{idx + 1}</td>
                    {row.map((cell, ci) => (
                      <td key={ci} className="py-2 px-3 whitespace-nowrap text-slate-800 dark:text-slate-200">
                        {cell}
                      </td>
                    ))}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
