import React, { useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  Download,
  Loader2,
  Printer,
  QrCode,
  ShieldCheck,
  Plane,
  Bus,
  Users,
  Sparkles,
} from 'lucide-react';
import type { Pilgrim } from '../../types';
import {
  resolvePilgrimFileNumber,
  resolvePilgrimFullName,
  resolvePilgrimSeasonYear,
} from '../../utils/pilgrimJourneyEngine';
import {
  buildOpaquePilgrimQrToken,
  resolvePilgrimTransportMode,
} from '../../utils/pilgrimPortalEngine';

interface PilgrimDigitalCardProps {
  pilgrim: Pilgrim;
  compact?: boolean;
}

export const PilgrimDigitalCard: React.FC<PilgrimDigitalCardProps> = ({
  pilgrim,
  compact = false,
}) => {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [exportingPdf, setExportingPdf] = useState(false);
  const [exportNote, setExportNote] = useState<string | null>(null);

  const fullName = useMemo(() => resolvePilgrimFullName(pilgrim), [pilgrim]);
  const fileNumber = useMemo(() => resolvePilgrimFileNumber(pilgrim), [pilgrim]);
  const seasonYear = useMemo(() => resolvePilgrimSeasonYear(pilgrim), [pilgrim]);
  const transportMode = useMemo(() => resolvePilgrimTransportMode(pilgrim), [pilgrim]);
  const qrToken = useMemo(() => buildOpaquePilgrimQrToken(pilgrim), [pilgrim]);

  useEffect(() => {
    let active = true;
    QRCode.toDataURL(qrToken.qrPayload, {
      width: 240,
      margin: 1,
      errorCorrectionLevel: 'M',
      color: {
        dark: '#071429',
        light: '#FFFFFF',
      },
    })
      .then((url) => {
        if (active) setQrDataUrl(url);
      })
      .catch(() => {
        if (active) setQrDataUrl('');
      });
    return () => {
      active = false;
    };
  }, [qrToken.qrPayload]);

  const handlePrintCard = () => {
    window.print();
  };

  const handleSavePdf = async () => {
    if (!cardRef.current || exportingPdf) return;
    setExportingPdf(true);
    setExportNote(null);
    try {
      const [{ toPng }, { jsPDF }] = await Promise.all([
        import('html-to-image'),
        import('jspdf'),
      ]);
      const dataUrl = await toPng(cardRef.current, {
        cacheBust: true,
        pixelRatio: 2.5,
        backgroundColor: '#071429',
      });
      const pdf = new jsPDF({
        orientation: 'landscape',
        unit: 'mm',
        format: [148, 105], // Crisp A6 landscape ID card
      });
      pdf.addImage(dataUrl, 'PNG', 6, 8, 136, 88);
      pdf.save(`AlQaem-Pilgrim-Card-${fileNumber}.pdf`);
      setExportNote('تم حفظ بطاقة الحاج الإلكترونية بصيغة PDF بنجاح.');
    } catch {
      setExportNote('تعذر تصدير PDF مباشرة؛ يمكنك استخدام زر الطباعة وحفظها كـ PDF.');
    } finally {
      setExportingPdf(false);
      setTimeout(() => setExportNote(null), 5000);
    }
  };

  const groupLabel =
    [pilgrim.groupNumber, pilgrim.groupName].filter(Boolean).join(' — ') ||
    'قيد التوزيع';

  return (
    <section
      aria-label="بطاقة الحاج الإلكترونية"
      className="space-y-4 text-right"
      dir="rtl"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-base sm:text-lg font-black text-slate-900 dark:text-white flex items-center gap-2">
            <QrCode className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0" />
            <span>بطاقة الحاج الإلكترونية المعتمدة</span>
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            بطاقة تعريف رقمية برمز تحقق مشفّر وآمن خالٍ من البيانات الشخصية الحساسة
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 print:hidden">
          <button
            type="button"
            onClick={handleSavePdf}
            disabled={exportingPdf}
            className="min-h-[44px] px-4 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-black text-xs flex items-center justify-center gap-2 shadow-sm transition cursor-pointer disabled:opacity-60"
          >
            {exportingPdf ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Download className="w-4 h-4" />
            )}
            <span>{exportingPdf ? 'جاري إنشاء PDF...' : 'حفظ البطاقة PDF'}</span>
          </button>

          <button
            type="button"
            onClick={handlePrintCard}
            className="min-h-[44px] px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 dark:bg-slate-800 dark:hover:bg-slate-700 text-white font-bold text-xs flex items-center justify-center gap-2 border border-slate-700 transition cursor-pointer"
          >
            <Printer className="w-4 h-4 text-amber-400" />
            <span>طباعة البطاقة</span>
          </button>
        </div>
      </div>

      {exportNote && (
        <div className="text-xs font-bold text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-500/15 border border-emerald-200 dark:border-emerald-500/30 rounded-xl px-4 py-2.5">
          {exportNote}
        </div>
      )}

      {/* Printable / Exportable Luxury Navy & Gold Pilgrim Electronic Card */}
      <div
        ref={cardRef}
        className={`relative overflow-hidden rounded-3xl bg-gradient-to-br from-[#071429] via-[#0B1F3A] to-[#061021] text-white border-2 border-amber-400/50 shadow-xl ${
          compact ? 'p-5 sm:p-6' : 'p-6 sm:p-8'
        }`}
      >
        {/* Subtle Gold Architectural Accents */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -top-20 -left-20 w-56 h-56 rounded-full bg-amber-400/10 blur-3xl"
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -bottom-24 -right-16 w-64 h-64 rounded-full bg-sky-400/10 blur-3xl"
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute top-0 inset-x-0 h-1 bg-gradient-to-l from-amber-500 via-amber-300 to-amber-500"
        />

        {/* Top Card Header */}
        <div className="relative flex items-start justify-between gap-4 border-b border-amber-400/20 pb-4 mb-5">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-2xl bg-amber-400/15 border border-amber-400/40 flex items-center justify-center shrink-0">
              <Sparkles className="w-5 h-5 text-amber-300" />
            </div>
            <div>
              <p className="text-[11px] font-bold tracking-wide text-amber-300">
                قافلة القائم للحج والعمرة
              </p>
              <h4 className="text-sm sm:text-base font-black text-white leading-tight">
                بطاقة تعريف الحاج الإلكترونية
              </h4>
            </div>
          </div>

          <div className="text-left">
            <span className="text-[10px] text-slate-300 block font-bold">موسم الحج</span>
            <span className="text-sm font-black text-amber-300 font-mono tabular-nums">
              {seasonYear}هـ
            </span>
          </div>
        </div>

        {/* Main Card Body: Info + Secure Opaque QR */}
        <div className="relative grid grid-cols-1 md:grid-cols-12 gap-5 items-center">
          <div className="md:col-span-8 space-y-4">
            <div>
              <span className="text-[11px] font-bold text-amber-200/80 block mb-1">
                اسم الحاج الكامل
              </span>
              <p className="text-xl sm:text-2xl font-black text-white leading-snug">
                {fullName}
              </p>
              {pilgrim.englishFullName && (
                <p
                  className="text-xs font-mono text-slate-300/90 uppercase tracking-wide mt-0.5"
                  dir="ltr"
                >
                  {pilgrim.englishFullName}
                </p>
              )}
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              <div className="bg-white/5 border border-white/10 rounded-2xl p-3">
                <span className="text-[10px] text-slate-300 font-bold block mb-1">
                  رقم ملف الحاج
                </span>
                <strong
                  className="text-xs sm:text-sm font-black text-amber-300 font-mono tabular-nums block truncate"
                  dir="ltr"
                >
                  {fileNumber}
                </strong>
              </div>

              <div className="bg-white/5 border border-white/10 rounded-2xl p-3">
                <span className="text-[10px] text-slate-300 font-bold flex items-center gap-1 mb-1">
                  <Users className="w-3 h-3 text-amber-300" />
                  <span>رقم المجموعة</span>
                </span>
                <strong className="text-xs sm:text-sm font-black text-white block truncate">
                  {groupLabel}
                </strong>
              </div>

              <div className="col-span-2 sm:col-span-1 bg-white/5 border border-white/10 rounded-2xl p-3">
                <span className="text-[10px] text-slate-300 font-bold flex items-center gap-1 mb-1">
                  {transportMode === 'طائرة' ? (
                    <Plane className="w-3 h-3 text-amber-300" />
                  ) : (
                    <Bus className="w-3 h-3 text-amber-300" />
                  )}
                  <span>نوع الباقة</span>
                </span>
                <strong className="text-xs sm:text-sm font-black text-white block truncate">
                  {pilgrim.selectedPackage || 'الباقة المعتمدة'}
                </strong>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-white/10 text-[11px] text-slate-300">
              <span className="flex items-center gap-1.5 font-bold text-emerald-300">
                <ShieldCheck className="w-4 h-4 shrink-0" />
                <span>تحقق آمن بدون بيانات حساسة داخل رمز QR</span>
              </span>
              <span className="font-mono tabular-nums text-amber-200/90" dir="ltr">
                {qrToken.verificationCode}
              </span>
            </div>
          </div>

          {/* Opaque Verification QR Code */}
          <div className="md:col-span-4 flex flex-col items-center justify-center">
            <div className="bg-white p-3 rounded-2xl border-2 border-amber-300/80 shadow-lg">
              {qrDataUrl ? (
                <img
                  src={qrDataUrl}
                  alt={`رمز التحقق الإلكتروني لملف الحاج ${fileNumber}`}
                  className="w-32 h-32 sm:w-36 sm:h-36 object-contain"
                />
              ) : (
                <div className="w-32 h-32 sm:w-36 sm:h-36 flex items-center justify-center bg-slate-100 rounded-xl text-slate-500">
                  <QrCode className="w-10 h-10" />
                </div>
              )}
            </div>
            <span className="text-[10px] font-bold text-amber-200/90 mt-2 text-center">
              امسح الرمز للتحقق الرسمي من ملف الحاج
            </span>
          </div>
        </div>
      </div>
    </section>
  );
};
