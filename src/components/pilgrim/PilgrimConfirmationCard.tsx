import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal, flushSync } from 'react-dom';
import QRCode from 'qrcode';
import {
  CheckCircle2,
  Clock,
  Download,
  Loader2,
  Printer,
  QrCode,
  ShieldCheck,
} from 'lucide-react';
import type { CampaignSettings, Pilgrim } from '../../types';
import type { JourneyScheduleEvent } from '../../types/pilgrimPortalExperience';
import {
  buildConfirmationCardPdfFileName,
  CONFIRMATION_CARD_PORTRAIT_SPEC,
  evaluatePilgrimConfirmationCardEligibility,
  resolvePilgrimConfirmationCardData,
  type PilgrimConfirmationCardData,
} from '../../utils/pilgrimConfirmationCard';

interface PilgrimConfirmationCardProps {
  pilgrim: Pilgrim;
  campaignSettings?: CampaignSettings;
  scheduleEvents?: JourneyScheduleEvent[];
}

type PreviewSideMode = 'front' | 'back' | 'both';

const CARD_BASE_WIDTH = CONFIRMATION_CARD_PORTRAIT_SPEC.baseWidthPx; // 600px (4in @ 150px base -> 1200px @ 300 DPI)
const CARD_BASE_HEIGHT = CONFIRMATION_CARD_PORTRAIT_SPEC.baseHeightPx; // 900px (6in @ 150px base -> 1800px @ 300 DPI)
const PRINT_SCALE_FACTOR = CONFIRMATION_CARD_PORTRAIT_SPEC.printScaleFactor; // 0.64 (384x576px = 4x6in @ 96 CSS DPI)

const CARD_FONT_FAMILY = "'Tajawal', 'Cairo', system-ui, -apple-system, Tahoma, sans-serif";

const BACK_INSTRUCTIONS: string[] = [
  'يرجى إبراز هذه البطاقة (مطبوعة أو إلكترونية) مع أصل الهوية الوطنية أو الإقامة عند نقطة التجمع والصعود.',
  'الالتزام بالحضور في نقطة التجمع قبل وقت الانطلاق المحدد بساعتين على الأقل لإتمام إجراءات التفويج واستلام البطاقات.',
  'المحافظة على البطاقة طوال مدة الرحلة، ويمكن للمشرفين والجهات المعنية التحقق من صحتها فورياً عبر مسح رمز QR.',
  'الالتزام الكامل بمواعيد التفويج والانتقال وإرشادات المشرفين والأنظمة والتعليمات الصادرة عن وزارة الحج والعمرة.',
  'في حال الحاجة لأي مساعدة أو تعديل طارئ في البيانات، يرجى التواصل الفوري مع مشرف المجموعة أو مكتب القافلة.',
];

/**
 * Subtle geometric Islamic 8-pointed star background lattice (600×900 portrait inline SVG).
 */
const IslamicGeometricPattern: React.FC<{ idSuffix: string }> = ({ idSuffix }) => {
  const patternId = `qaem-islamic-lattice-${idSuffix}`;
  return (
    <svg
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 w-full h-full"
      width={CARD_BASE_WIDTH}
      height={CARD_BASE_HEIGHT}
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        <pattern
          id={patternId}
          width="60"
          height="60"
          patternUnits="userSpaceOnUse"
        >
          <path
            d="M30 4 L37 23 L56 30 L37 37 L30 56 L23 37 L4 30 L23 23 Z"
            fill="none"
            stroke="#C7A24B"
            strokeWidth="0.7"
            strokeOpacity="0.16"
          />
          <rect
            x="16"
            y="16"
            width="28"
            height="28"
            transform="rotate(45 30 30)"
            fill="none"
            stroke="#6C9A76"
            strokeWidth="0.55"
            strokeOpacity="0.12"
          />
          <circle
            cx="30"
            cy="30"
            r="3.2"
            fill="none"
            stroke="#C7A24B"
            strokeWidth="0.6"
            strokeOpacity="0.16"
          />
        </pattern>
      </defs>
      <rect width="100%" height="100%" fill={`url(#${patternId})`} />
    </svg>
  );
};

/**
 * Corner Islamic-inspired ornamental brackets in light gold.
 */
const CornerOrnaments: React.FC = () => (
  <>
    <svg
      aria-hidden="true"
      className="pointer-events-none absolute top-[14px] right-[14px] w-7 h-7"
      viewBox="0 0 28 28"
      fill="none"
    >
      <path d="M27 1H8C4 1 1 4 1 8V27" stroke="#C7A24B" strokeWidth="1.5" />
      <path d="M24 5H11C7.5 5 5 7.5 5 11V24" stroke="#7EA886" strokeWidth="0.9" />
    </svg>
    <svg
      aria-hidden="true"
      className="pointer-events-none absolute top-[14px] left-[14px] w-7 h-7 -scale-x-100"
      viewBox="0 0 28 28"
      fill="none"
    >
      <path d="M27 1H8C4 1 1 4 1 8V27" stroke="#C7A24B" strokeWidth="1.5" />
      <path d="M24 5H11C7.5 5 5 7.5 5 11V24" stroke="#7EA886" strokeWidth="0.9" />
    </svg>
    <svg
      aria-hidden="true"
      className="pointer-events-none absolute bottom-[14px] right-[14px] w-7 h-7 -scale-y-100"
      viewBox="0 0 28 28"
      fill="none"
    >
      <path d="M27 1H8C4 1 1 4 1 8V27" stroke="#C7A24B" strokeWidth="1.5" />
      <path d="M24 5H11C7.5 5 5 7.5 5 11V24" stroke="#7EA886" strokeWidth="0.9" />
    </svg>
    <svg
      aria-hidden="true"
      className="pointer-events-none absolute bottom-[14px] left-[14px] w-7 h-7 scale-[-1]"
      viewBox="0 0 28 28"
      fill="none"
    >
      <path d="M27 1H8C4 1 1 4 1 8V27" stroke="#C7A24B" strokeWidth="1.5" />
      <path d="M24 5H11C7.5 5 5 7.5 5 11V24" stroke="#7EA886" strokeWidth="0.9" />
    </svg>
  </>
);

/**
 * Official electronic approval stamp: «معتمد من إدارة قافلة القائم»
 */
const OfficialApprovalStamp: React.FC<{ seasonYear: string }> = ({ seasonYear }) => (
  <div
    className="relative flex flex-col items-center justify-center select-none"
    style={{ transform: 'rotate(-5deg)' }}
  >
    <svg
      width="134"
      height="134"
      viewBox="0 0 130 130"
      xmlns="http://www.w3.org/2000/svg"
      aria-label="ختم إلكتروني: معتمد من إدارة قافلة القائم"
    >
      <circle
        cx="65"
        cy="65"
        r="60"
        fill="#EEF6EC"
        fillOpacity="0.9"
        stroke="#4D7E57"
        strokeWidth="2.4"
      />
      <circle
        cx="65"
        cy="65"
        r="54"
        fill="none"
        stroke="#C59D3E"
        strokeWidth="1.1"
        strokeDasharray="3 2.5"
      />
      <circle
        cx="65"
        cy="65"
        r="46"
        fill="none"
        stroke="#4D7E57"
        strokeWidth="0.9"
        strokeOpacity="0.7"
      />
      <path
        d="M65 23 L67.4 28.6 L73 31 L67.4 33.4 L65 39 L62.6 33.4 L57 31 L62.6 28.6 Z"
        fill="#C59D3E"
      />
      <text
        x="65"
        y="55"
        textAnchor="middle"
        fill="#2F5938"
        fontSize="11.5"
        fontWeight="800"
        fontFamily={CARD_FONT_FAMILY}
      >
        معتمد من إدارة
      </text>
      <text
        x="65"
        y="74"
        textAnchor="middle"
        fill="#3B2618"
        fontSize="13"
        fontWeight="800"
        fontFamily={CARD_FONT_FAMILY}
      >
        قافلة القائم
      </text>
      <line
        x1="34"
        y1="84"
        x2="96"
        y2="84"
        stroke="#C59D3E"
        strokeWidth="1"
      />
      <text
        x="65"
        y="98"
        textAnchor="middle"
        fill="#4D7E57"
        fontSize="9.5"
        fontWeight="700"
        fontFamily={CARD_FONT_FAMILY}
      >
        موسم {seasonYear}هـ · إلكتروني
      </text>
    </svg>
  </div>
);

interface CardFaceProps {
  data: PilgrimConfirmationCardData;
  qrDataUrl: string;
  logoSrc: string;
  idSuffix: string;
}

/**
 * FRONT FACE (Strict 4×6 inch Portrait — 600×900 canonical canvas)
 */
const ConfirmationCardFrontFace: React.FC<CardFaceProps> = ({
  data,
  qrDataUrl,
  logoSrc,
  idSuffix,
}) => {
  return (
    <div
      dir="rtl"
      style={{
        width: `${CARD_BASE_WIDTH}px`,
        height: `${CARD_BASE_HEIGHT}px`,
        fontFamily: CARD_FONT_FAMILY,
        backgroundColor: '#FAF6EE',
        color: '#3B2618',
      }}
      className="relative overflow-hidden box-border select-text text-right"
    >
      {/* Subtle warm cream radial glow */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0"
        style={{
          background:
            'radial-gradient(circle at 85% 10%, rgba(229, 201, 123, 0.22), transparent 48%), radial-gradient(circle at 12% 90%, rgba(169, 206, 175, 0.24), transparent 48%)',
        }}
      />

      {/* Islamic Geometric Lattice */}
      <IslamicGeometricPattern idSuffix={`front-${idSuffix}`} />

      {/* Outer & Inner Archival Double Hairline Border */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-[10px] rounded-[12px]"
        style={{ border: '2px solid #D4B464' }}
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-[16px] rounded-[8px]"
        style={{ border: '1px solid rgba(126, 168, 134, 0.55)' }}
      />
      <CornerOrnaments />

      {/* Vertical Portrait Content Container */}
      <div className="relative z-10 h-full flex flex-col justify-between px-[32px] py-[28px]">
        {/* TOP HEADER */}
        <div
          className="flex items-center justify-between gap-3 pb-[14px]"
          style={{ borderBottom: '1.5px solid rgba(212, 180, 100, 0.55)' }}
        >
          <div className="flex items-center gap-[12px] min-w-0">
            <div
              className="w-[56px] h-[56px] rounded-[12px] bg-white flex items-center justify-center p-[5px] shrink-0"
              style={{
                border: '1.5px solid #D4B464',
                boxShadow: '0 2px 6px rgba(59, 38, 24, 0.08)',
              }}
            >
              <img
                src={logoSrc}
                alt="شعار قافلة القائم"
                className="w-full h-full object-contain"
              />
            </div>
            <div className="min-w-0">
              <p
                className="text-[11.5px] font-bold leading-tight"
                style={{ color: '#4D7E57' }}
              >
                قافلة القائم للحج والعمرة والزيارة · {data.seasonYear}هـ
              </p>
              <h2
                className="text-[22px] font-extrabold leading-[1.2] mt-[3px]"
                style={{ color: '#3B2618' }}
              >
                بطاقة تأكيد رحلة الحاج
              </h2>
            </div>
          </div>

          <div className="flex flex-col items-end gap-[5px] shrink-0">
            <div
              className="inline-flex items-center gap-[5px] px-[12px] py-[4px] rounded-[8px] text-[12.5px] font-extrabold"
              style={{
                backgroundColor: '#E5F2E3',
                color: '#2C5936',
                border: '1px solid #9EC4A4',
              }}
            >
              <CheckCircle2 className="w-[14px] h-[14px]" style={{ color: '#3E7349' }} />
              <span>تم الاعتماد</span>
            </div>
            <div className="text-[11px] font-bold" style={{ color: '#6E4E37' }}>
              <span>رقم الحجز: </span>
              <span
                className="font-mono font-extrabold tabular-nums"
                style={{ color: '#3B2618' }}
                dir="ltr"
              >
                {data.bookingNumber}
              </span>
            </div>
          </div>
        </div>

        {/* PILGRIM FULL NAME ANCHOR */}
        <div
          className="pt-[14px] pb-[12px]"
          style={{ borderBottom: '1px solid rgba(212, 180, 100, 0.45)' }}
        >
          <span
            className="text-[11px] font-bold block"
            style={{ color: '#7A5B42' }}
          >
            اسم الحاج الكامل
          </span>
          <div
            className="text-[23px] font-extrabold leading-[1.3] mt-[3px] break-words"
            style={{ color: '#3B2618' }}
          >
            {data.fullName}
          </div>
        </div>

        {/* STRUCTURED 2-COLUMN METADATA GRID */}
        <div className="grid grid-cols-2 gap-x-[22px] gap-y-[11px] py-[14px]">
          <div
            className="pb-[8px]"
            style={{ borderBottom: '1px solid rgba(199, 162, 75, 0.25)' }}
          >
            <span className="text-[11px] font-bold block" style={{ color: '#7A5B42' }}>
              رقم الهوية
            </span>
            <strong
              className="text-[15.5px] font-extrabold font-mono tabular-nums block mt-[2px]"
              style={{ color: '#3B2618' }}
              dir="ltr"
            >
              {data.nationalId}
            </strong>
          </div>

          <div
            className="pb-[8px]"
            style={{ borderBottom: '1px solid rgba(199, 162, 75, 0.25)' }}
          >
            <span className="text-[11px] font-bold block" style={{ color: '#7A5B42' }}>
              رقم الحجز
            </span>
            <strong
              className="text-[15.5px] font-extrabold font-mono tabular-nums block mt-[2px]"
              style={{ color: '#3B2618' }}
              dir="ltr"
            >
              {data.bookingNumber}
            </strong>
          </div>

          <div
            className="pb-[8px]"
            style={{ borderBottom: '1px solid rgba(199, 162, 75, 0.25)' }}
          >
            <span className="text-[11px] font-bold block" style={{ color: '#7A5B42' }}>
              الجنسية
            </span>
            <strong
              className="text-[15px] font-bold block mt-[2px] break-words"
              style={{ color: '#3B2618' }}
            >
              {data.nationality}
            </strong>
          </div>

          <div
            className="pb-[8px]"
            style={{ borderBottom: '1px solid rgba(199, 162, 75, 0.25)' }}
          >
            <span className="text-[11px] font-bold block" style={{ color: '#7A5B42' }}>
              رقم الجوال
            </span>
            <strong
              className="text-[15.5px] font-extrabold font-mono tabular-nums block mt-[2px]"
              style={{ color: '#3B2618' }}
              dir="ltr"
            >
              {data.mobile}
            </strong>
          </div>

          <div
            className="pb-[8px]"
            style={{ borderBottom: '1px solid rgba(199, 162, 75, 0.25)' }}
          >
            <span className="text-[11px] font-bold block" style={{ color: '#7A5B42' }}>
              اسم الباقة
            </span>
            <strong
              className="text-[14.5px] font-extrabold block mt-[2px] leading-[1.35] break-words"
              style={{ color: '#2F5938' }}
            >
              {data.packageName}
            </strong>
          </div>

          <div
            className="pb-[8px]"
            style={{ borderBottom: '1px solid rgba(199, 162, 75, 0.25)' }}
          >
            <span className="text-[11px] font-bold block" style={{ color: '#7A5B42' }}>
              تاريخ السفر
            </span>
            <strong
              className="text-[14.5px] font-bold tabular-nums block mt-[2px] leading-[1.35] break-words"
              style={{ color: '#3B2618' }}
            >
              {data.travelDate}
            </strong>
          </div>

          <div
            className="pb-[8px]"
            style={{ borderBottom: '1px solid rgba(199, 162, 75, 0.25)' }}
          >
            <span className="text-[11px] font-bold block" style={{ color: '#7A5B42' }}>
              {data.transportFieldLabel}
            </span>
            <strong
              className="text-[14.5px] font-extrabold block mt-[2px] leading-[1.35] break-words"
              style={{ color: '#3B2618' }}
            >
              {data.transportValue}
            </strong>
          </div>

          <div
            className="pb-[8px]"
            style={{ borderBottom: '1px solid rgba(199, 162, 75, 0.25)' }}
          >
            <span className="text-[11px] font-bold block" style={{ color: '#7A5B42' }}>
              وقت الانطلاق
            </span>
            <strong
              className="text-[14.5px] font-extrabold tabular-nums block mt-[2px] leading-[1.35] break-words"
              style={{ color: '#3B2618' }}
            >
              {data.departureTime}
            </strong>
          </div>
        </div>

        {/* FULL-WIDTH ASSEMBLY POINT BOX */}
        <div
          className="px-[16px] py-[11px] rounded-[10px]"
          style={{
            backgroundColor: '#F2EBD9',
            border: '1px solid rgba(212, 180, 100, 0.55)',
          }}
        >
          <span className="text-[11px] font-bold block" style={{ color: '#6E4E37' }}>
            نقطة التجمع
          </span>
          <strong
            className="text-[14.5px] font-extrabold block mt-[2px] leading-[1.4] break-words"
            style={{ color: '#3B2618' }}
          >
            {data.assemblyPoint}
          </strong>
        </div>

        {/* QR VERIFICATION & OFFICIAL ELECTRONIC STAMP ROW */}
        <div
          className="mt-[14px] pt-[16px] flex items-center justify-around gap-[20px] flex-1"
          style={{ borderTop: '1px dashed rgba(199, 162, 75, 0.6)' }}
        >
          {/* QR Block */}
          <div className="flex flex-col items-center text-center">
            <div
              className="bg-white p-[8px] rounded-[10px]"
              style={{
                border: '1.5px solid #D4B464',
                boxShadow: '0 2px 8px rgba(59, 38, 24, 0.06)',
              }}
            >
              {qrDataUrl ? (
                <img
                  src={qrDataUrl}
                  alt={`رمز التحقق QR للحجز ${data.bookingNumber}`}
                  className="w-[130px] h-[130px] block"
                />
              ) : (
                <div className="w-[130px] h-[130px] flex items-center justify-center bg-[#FAF6EE]">
                  <QrCode className="w-10 h-10" style={{ color: '#7A5B42' }} />
                </div>
              )}
            </div>
            <span
              className="text-[11.5px] font-extrabold mt-[7px] block"
              style={{ color: '#3B2618' }}
            >
              رمز التحقق الإلكتروني
            </span>
            <span
              className="text-[10px] font-mono tabular-nums mt-[1px] block"
              style={{ color: '#7A5B42' }}
              dir="ltr"
            >
              {data.bookingNumber} · {data.verificationCode}
            </span>
          </div>

          {/* Official Electronic Stamp */}
          <OfficialApprovalStamp seasonYear={data.seasonYear} />
        </div>

        {/* BOTTOM FOOTER STRIP */}
        <div
          className="flex items-center justify-between gap-2 pt-[10px] mt-[8px] text-[10.5px] font-bold"
          style={{
            borderTop: '1px solid rgba(126, 168, 134, 0.45)',
            color: '#6E4E37',
          }}
        >
          <span>وثيقة رسمية معتمدة — يرجى مراجعة التعليمات في الوجه الخلفي</span>
          <span dir="ltr" className="font-mono tabular-nums shrink-0" style={{ color: '#4D7E57' }}>
            qaemhajj.pages.dev
          </span>
        </div>
      </div>
    </div>
  );
};

/**
 * BACK FACE (Strict 4×6 inch Portrait — 600×900 canonical canvas)
 */
const ConfirmationCardBackFace: React.FC<{
  data: PilgrimConfirmationCardData;
  logoSrc: string;
  idSuffix: string;
}> = ({ data, logoSrc, idSuffix }) => {
  return (
    <div
      dir="rtl"
      style={{
        width: `${CARD_BASE_WIDTH}px`,
        height: `${CARD_BASE_HEIGHT}px`,
        fontFamily: CARD_FONT_FAMILY,
        backgroundColor: '#FAF6EE',
        color: '#3B2618',
      }}
      className="relative overflow-hidden box-border select-text text-right"
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0"
        style={{
          background:
            'radial-gradient(circle at 18% 12%, rgba(229, 201, 123, 0.2), transparent 50%), radial-gradient(circle at 85% 88%, rgba(169, 206, 175, 0.22), transparent 50%)',
        }}
      />

      <IslamicGeometricPattern idSuffix={`back-${idSuffix}`} />

      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-[10px] rounded-[12px]"
        style={{ border: '2px solid #D4B464' }}
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-[16px] rounded-[8px]"
        style={{ border: '1px solid rgba(126, 168, 134, 0.55)' }}
      />
      <CornerOrnaments />

      <div className="relative z-10 h-full flex flex-col justify-between px-[34px] py-[30px]">
        {/* BACK HEADER */}
        <div
          className="flex items-center justify-between gap-3 pb-[16px]"
          style={{ borderBottom: '1.5px solid rgba(212, 180, 100, 0.55)' }}
        >
          <div className="flex items-center gap-[12px]">
            <div
              className="w-[50px] h-[50px] rounded-[10px] bg-white flex items-center justify-center p-[4px] shrink-0"
              style={{ border: '1.5px solid #D4B464' }}
            >
              <img
                src={logoSrc}
                alt="شعار قافلة القائم"
                className="w-full h-full object-contain"
              />
            </div>
            <div>
              <h3
                className="text-[21px] font-extrabold leading-tight"
                style={{ color: '#3B2618' }}
              >
                تعليمات مهمة لضيف الرحمن
              </h3>
              <p
                className="text-[11.5px] font-bold mt-[3px]"
                style={{ color: '#4D7E57' }}
              >
                بطاقة تأكيد رحلة الحاج — الوجه الخلفي · قافلة القائم
              </p>
            </div>
          </div>

          <div className="text-left shrink-0">
            <span className="text-[10.5px] font-bold block" style={{ color: '#7A5B42' }}>
              رقم الحجز
            </span>
            <strong
              className="text-[14.5px] font-extrabold font-mono tabular-nums"
              style={{ color: '#3B2618' }}
              dir="ltr"
            >
              {data.bookingNumber}
            </strong>
          </div>
        </div>

        {/* INSTRUCTIONS LIST */}
        <ol className="flex-1 flex flex-col justify-center gap-[18px] py-[20px] list-none m-0 p-0">
          {BACK_INSTRUCTIONS.map((text, idx) => (
            <li
              key={idx}
              className="flex items-start gap-[14px] pb-[16px] last:pb-0"
              style={{
                borderBottom:
                  idx < BACK_INSTRUCTIONS.length - 1
                    ? '1px solid rgba(199, 162, 75, 0.25)'
                    : 'none',
              }}
            >
              <span
                className="w-[28px] h-[28px] rounded-[8px] flex items-center justify-center text-[14px] font-extrabold font-mono tabular-nums shrink-0 mt-[2px]"
                style={{
                  backgroundColor: '#E5F2E3',
                  color: '#2F5938',
                  border: '1px solid #9EC4A4',
                }}
              >
                {idx + 1}
              </span>
              <p
                className="text-[15.5px] font-bold leading-[1.7] m-0"
                style={{ color: '#3B2618' }}
              >
                {text}
              </p>
            </li>
          ))}
        </ol>

        {/* CONTACT & SUPERVISOR FOOTER CARD */}
        <div
          className="rounded-[12px] p-[16px] space-y-[12px]"
          style={{
            backgroundColor: '#F2EBD9',
            border: '1px solid rgba(212, 180, 100, 0.55)',
          }}
        >
          <div className="grid grid-cols-2 gap-[14px] items-start">
            <div>
              <span className="text-[10.5px] font-bold block" style={{ color: '#7A5B42' }}>
                هاتف إدارة القافلة وخدمة الحجاج
              </span>
              <strong
                className="text-[15px] font-extrabold font-mono tabular-nums block mt-[3px]"
                style={{ color: '#3B2618' }}
                dir="ltr"
              >
                {data.campaignPhone}
              </strong>
            </div>

            <div
              className="pr-[14px]"
              style={{ borderRight: '1px solid rgba(199, 162, 75, 0.45)' }}
            >
              <span className="text-[10.5px] font-bold block" style={{ color: '#7A5B42' }}>
                المشرف / المجموعة
              </span>
              <strong
                className="text-[14px] font-extrabold block mt-[3px] leading-[1.35] break-words"
                style={{ color: '#2F5938' }}
              >
                {data.supervisorName}
              </strong>
            </div>
          </div>

          <div
            className="flex items-center justify-between pt-[10px] text-[12px] font-extrabold"
            style={{ borderTop: '1px solid rgba(199, 162, 75, 0.4)' }}
          >
            <span style={{ color: '#2F5938' }}>معتمد من إدارة قافلة القائم</span>
            <span dir="ltr" className="font-mono tabular-nums text-[11px]" style={{ color: '#6E4E37' }}>
              qaemhajj.pages.dev
            </span>
          </div>
        </div>
      </div>
    </div>
  );
};

/**
 * Responsive Portrait 4×6 scaled preview wrapper.
 * Strictly preserves 4:6 (2:3) portrait aspect ratio on all screen sizes.
 */
const ScaledPortraitPreviewFrame: React.FC<{ children: React.ReactNode; label: string }> = ({
  children,
  label,
}) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [scale, setScale] = useState(0.7);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;

    const update = () => {
      const availableWidth = el.clientWidth;
      if (availableWidth > 0) {
        // Cap preview width to a refined portrait card width (max 440px) while staying 100% responsive on phones
        const targetWidth = Math.min(availableWidth, 440);
        setScale(targetWidth / CARD_BASE_WIDTH);
      }
    };
    update();

    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(update);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);

  return (
    <div className="space-y-2.5">
      <div className="max-w-[440px] mx-auto flex items-center justify-between text-xs font-bold text-slate-600 dark:text-slate-400 px-1">
        <span>{label}</span>
        <span className="font-mono tabular-nums text-[11px]" dir="ltr">
          4 × 6 in · Portrait · 300 DPI
        </span>
      </div>
      <div ref={hostRef} className="w-full flex justify-center">
        <div
          dir="ltr"
          className="relative overflow-hidden rounded-2xl shadow-lg border border-amber-300/60 dark:border-amber-500/30 bg-[#FAF6EE]"
          style={{
            width: `${Math.round(CARD_BASE_WIDTH * scale)}px`,
            height: `${Math.round(CARD_BASE_HEIGHT * scale)}px`,
          }}
        >
          <div
            style={{
              width: `${CARD_BASE_WIDTH}px`,
              height: `${CARD_BASE_HEIGHT}px`,
              transform: `scale(${scale})`,
              transformOrigin: 'top left',
            }}
          >
            {children}
          </div>
        </div>
      </div>
    </div>
  );
};

async function loadLogoAsDataUrl(): Promise<string> {
  try {
    const response = await fetch('/logo.png', { cache: 'force-cache' });
    if (!response.ok) return '/logo.png';
    const blob = await response.blob();
    return await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onloadend = () =>
        resolve(typeof reader.result === 'string' ? reader.result : '/logo.png');
      reader.onerror = () => resolve('/logo.png');
      reader.readAsDataURL(blob);
    });
  } catch {
    return '/logo.png';
  }
}

function waitForNextFrames(count = 2): Promise<void> {
  return new Promise((resolve) => {
    const step = (remaining: number) => {
      if (remaining <= 0) {
        resolve();
        return;
      }
      window.requestAnimationFrame(() => step(remaining - 1));
    };
    step(count);
  });
}

function injectPortraitPrintPageStyle(): () => void {
  const styleId = 'qaem-print-4x6-portrait-override';
  document.getElementById(styleId)?.remove();
  const styleEl = document.createElement('style');
  styleEl.id = styleId;
  styleEl.media = 'print';
  styleEl.textContent = '@page { size: 4in 6in portrait; margin: 0; }';
  document.head.appendChild(styleEl);
  return () => {
    styleEl.remove();
  };
}

export const PilgrimConfirmationCard: React.FC<PilgrimConfirmationCardProps> = ({
  pilgrim,
  campaignSettings,
  scheduleEvents = [],
}) => {
  const eligibility = useMemo(
    () => evaluatePilgrimConfirmationCardEligibility(pilgrim),
    [pilgrim]
  );

  const cardData = useMemo(
    () => resolvePilgrimConfirmationCardData(pilgrim, campaignSettings, scheduleEvents),
    [pilgrim, campaignSettings, scheduleEvents]
  );

  const [sideMode, setSideMode] = useState<PreviewSideMode>('front');
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [logoSrc, setLogoSrc] = useState<string>('/logo.png');
  const [exportingPdf, setExportingPdf] = useState(false);
  const [mountPdfStage, setMountPdfStage] = useState(false);
  const [exportMessage, setExportMessage] = useState<string | null>(null);
  const [isPrintingIsolated, setIsPrintingIsolated] = useState(false);

  const exportFrontRef = useRef<HTMLDivElement | null>(null);
  const exportBackRef = useRef<HTMLDivElement | null>(null);
  const printCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!eligibility.isEligible) return;
    let active = true;

    QRCode.toDataURL(cardData.qrPayload, {
      width: 360,
      margin: 1,
      errorCorrectionLevel: 'M',
      color: {
        dark: '#2B1B10',
        light: '#FFFFFF',
      },
    })
      .then((url) => {
        if (active) setQrDataUrl(url);
      })
      .catch(() => {
        if (active) setQrDataUrl('');
      });

    loadLogoAsDataUrl().then((embeddedLogo) => {
      if (active) setLogoSrc(embeddedLogo);
    });

    return () => {
      active = false;
    };
  }, [eligibility.isEligible, cardData.qrPayload]);

  // Clean up any active print session on unmount
  useEffect(() => {
    return () => {
      printCleanupRef.current?.();
      printCleanupRef.current = null;
    };
  }, []);

  /**
   * Synchronously mounts the isolated 4×6 portrait print portal, injects @page 4in 6in portrait,
   * and triggers window.print() inside the same user gesture so it works reliably on mobile & desktop.
   */
  const handlePrintCard = () => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    printCleanupRef.current?.();

    const removePageStyle = injectPortraitPrintPageStyle();
    document.body.classList.add('qaem-printing-confirmation-card');
    flushSync(() => {
      setIsPrintingIsolated(true);
    });

    let cleanedUp = false;
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      window.removeEventListener('afterprint', cleanup);
      window.clearTimeout(safetyTimer);
      removePageStyle();
      document.body.classList.remove('qaem-printing-confirmation-card');
      setIsPrintingIsolated(false);
      printCleanupRef.current = null;
    };

    const safetyTimer = window.setTimeout(cleanup, 60000);
    window.addEventListener('afterprint', cleanup, { once: true });
    printCleanupRef.current = cleanup;

    window.print();
  };

  /**
   * Generates a true 300 DPI Portrait 4 × 6 inch 2-page PDF (1200 × 1800 px per face)
   * named: بطاقة_الحاج_<رقم_الحجز>.pdf — mounting the capture stage ONLY during export.
   */
  const handleDownloadPdf = async () => {
    if (exportingPdf) return;
    setExportingPdf(true);
    setExportMessage(null);

    try {
      // Mount temporary unscaled 600×900 portrait stage inside viewport clipping box (works on iOS/Android/Desktop)
      flushSync(() => {
        setMountPdfStage(true);
      });

      if (document.fonts && document.fonts.ready) {
        await document.fonts.ready.catch(() => {});
      }
      await waitForNextFrames(2);

      const frontNode = exportFrontRef.current;
      const backNode = exportBackRef.current;
      if (!frontNode || !backNode) {
        throw new Error('Capture stage not ready');
      }

      const [{ toPng }, { jsPDF }] = await Promise.all([
        import('html-to-image'),
        import('jspdf'),
      ]);

      // Exact 300 DPI capture for 4 × 6 inch portrait: 600×900 * pixelRatio 2 = 1200×1800 px
      const baseCaptureOptions = {
        cacheBust: true,
        pixelRatio: 2,
        width: CARD_BASE_WIDTH,
        height: CARD_BASE_HEIGHT,
        backgroundColor: '#FAF6EE',
      };

      const renderFacePng = async (node: HTMLElement): Promise<string> => {
        try {
          return await toPng(node, baseCaptureOptions);
        } catch {
          // Graceful fallback for mobile WebViews with restricted cross-origin font stylesheets
          return await toPng(node, { ...baseCaptureOptions, skipFonts: true });
        }
      };

      const frontDataUrl = await renderFacePng(frontNode);
      const backDataUrl = await renderFacePng(backNode);

      // Strictly Portrait: width = 4 in, height = 6 in
      const pdf = new jsPDF({
        orientation: 'portrait',
        unit: 'in',
        format: [4, 6],
        compress: true,
      });

      pdf.addImage(frontDataUrl, 'PNG', 0, 0, 4, 6, undefined, 'FAST');
      pdf.addPage([4, 6], 'portrait');
      pdf.addImage(backDataUrl, 'PNG', 0, 0, 4, 6, undefined, 'FAST');

      const fileName = buildConfirmationCardPdfFileName(cardData.bookingNumber);

      // Resilient download compatible with both Desktop & Mobile browsers
      try {
        const pdfBlob = pdf.output('blob');
        const blobUrl = URL.createObjectURL(pdfBlob);
        const link = document.createElement('a');
        link.href = blobUrl;
        link.download = fileName;
        link.rel = 'noopener';
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(blobUrl), 10000);
      } catch {
        pdf.save(fileName);
      }

      setExportMessage(
        `تم تحميل الملف «${fileName}» بالاتجاه الطولي (4×6 بوصة) ودقة 300 DPI بنجاح.`
      );
    } catch {
      setExportMessage(
        'تعذر إنشاء ملف PDF تلقائياً في هذا المتصفح؛ يمكنك الضغط على «طباعة البطاقة» واختيار الحفظ بصيغة PDF.'
      );
    } finally {
      setMountPdfStage(false);
      setExportingPdf(false);
      window.setTimeout(() => setExportMessage(null), 7000);
    }
  };

  // ============================================================================
  // LOCKED STATE: Shown cleanly when admin approval OR payment is not yet complete
  // ============================================================================
  if (!eligibility.isEligible) {
    return (
      <section
        aria-label="حالة بطاقة تأكيد رحلة الحاج"
        dir="rtl"
        className="bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-slate-800 rounded-3xl p-5 sm:p-6 space-y-4 text-right shadow-xs print:hidden"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-base sm:text-lg font-black text-slate-900 dark:text-white flex items-center gap-2">
              <ShieldCheck className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0" />
              <span>بطاقة تأكيد رحلة الحاج</span>
            </h3>
            <p className="text-xs text-slate-600 dark:text-slate-400 mt-1 leading-relaxed">
              تظهر بطاقة تأكيد الرحلة الرسمية القابلة للطباعة وتحميل PDF (مقاس 4×6 بوصة طولي) فور اعتماد طلبك من إدارة القافلة واكتمال اعتماد السداد.
            </p>
          </div>
          <span className="text-xs font-bold text-amber-700 dark:text-amber-300 shrink-0">
            {eligibility.statusLabel}
          </span>
        </div>

        {!eligibility.isExcluded && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
            <div className="flex items-center justify-between gap-3 px-4 py-3 rounded-2xl bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800">
              <span className="text-xs font-bold text-slate-700 dark:text-slate-200">
                1. اعتماد الطلب من الإدارة
              </span>
              {eligibility.isAdminApproved ? (
                <span className="inline-flex items-center gap-1 text-xs font-black text-emerald-700 dark:text-emerald-400">
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                  <span>تم الاعتماد</span>
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 text-xs font-bold text-amber-700 dark:text-amber-400">
                  <Clock className="w-4 h-4 shrink-0" />
                  <span>قيد المراجعة</span>
                </span>
              )}
            </div>

            <div className="flex items-center justify-between gap-3 px-4 py-3 rounded-2xl bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800">
              <span className="text-xs font-bold text-slate-700 dark:text-slate-200">
                2. اكتمال واعتماد السداد
              </span>
              {eligibility.isPaymentCompleted ? (
                <span className="inline-flex items-center gap-1 text-xs font-black text-emerald-700 dark:text-emerald-400">
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                  <span>مكتمل ومعتمد</span>
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 text-xs font-bold text-amber-700 dark:text-amber-400">
                  <Clock className="w-4 h-4 shrink-0" />
                  <span>بانتظار الاعتماد</span>
                </span>
              )}
            </div>
          </div>
        )}
      </section>
    );
  }

  // ============================================================================
  // APPROVED STATE («تم الاعتماد»): Official 4×6 Portrait Confirmation Card
  // ============================================================================
  return (
    <section
      aria-label="بطاقة تأكيد رحلة الحاج المعتمدة"
      dir="rtl"
      className="bg-white dark:bg-[#0B1221] border border-amber-300/70 dark:border-amber-500/30 rounded-3xl p-5 sm:p-6 space-y-5 text-right shadow-sm print:hidden"
    >
      {/* Header + Primary Actions */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2 text-xs font-bold text-emerald-700 dark:text-emerald-400">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>حالة الطلب: تم الاعتماد</span>
            <span aria-hidden="true" className="text-slate-400">·</span>
            <span className="text-slate-600 dark:text-slate-400 font-medium">
              مقاس 4 × 6 بوصة طولي (300 DPI)
            </span>
          </div>
          <h3 className="text-lg sm:text-xl font-black text-slate-900 dark:text-white">
            بطاقة تأكيد رحلة الحاج
          </h3>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={handlePrintCard}
            className="min-h-[44px] px-4 py-2.5 rounded-xl bg-[#3B2618] hover:bg-[#2B1B10] text-[#FAF6EE] font-bold text-xs flex items-center justify-center gap-2 border border-[#D4B464]/60 shadow-xs transition cursor-pointer whitespace-nowrap shrink-0"
          >
            <Printer className="w-4 h-4 text-[#E5C97B]" />
            <span>طباعة البطاقة</span>
          </button>

          <button
            type="button"
            onClick={handleDownloadPdf}
            disabled={exportingPdf}
            className="min-h-[44px] px-4 py-2.5 rounded-xl bg-[#3E6B48] hover:bg-[#2F5938] text-white font-bold text-xs flex items-center justify-center gap-2 shadow-xs transition cursor-pointer disabled:opacity-60 whitespace-nowrap shrink-0"
          >
            {exportingPdf ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Download className="w-4 h-4" />
            )}
            <span>{exportingPdf ? 'جاري التجهيز بدقة 300 DPI...' : 'تحميل PDF'}</span>
          </button>
        </div>
      </div>

      {/* Face Switcher Segmented Control */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="tablist"
          aria-label="عرض وجهي البطاقة"
          className="inline-flex items-center gap-1 p-1 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800"
        >
          {(
            [
              { id: 'front', label: 'الوجه الأمامي' },
              { id: 'back', label: 'الوجه الخلفي (التعليمات)' },
              { id: 'both', label: 'عرض الوجهين' },
            ] as const
          ).map((tab) => {
            const active = sideMode === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setSideMode(tab.id)}
                className={`min-h-[38px] px-3.5 py-1.5 rounded-lg text-xs font-bold transition whitespace-nowrap shrink-0 cursor-pointer ${
                  active
                    ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-amber-300 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <span className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">
          يشمل ملف PDF والطباعة الوجهين الأمامي والخلفي بالاتجاه الطولي 4×6 بوصة
        </span>
      </div>

      {exportMessage && (
        <div className="text-xs font-bold text-emerald-800 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-500/15 border border-emerald-200 dark:border-emerald-500/30 rounded-xl px-4 py-2.5">
          {exportMessage}
        </div>
      )}

      {/* Interactive Responsive Portrait 4×6 Card Preview */}
      <div
        className={
          sideMode === 'both'
            ? 'grid grid-cols-1 lg:grid-cols-2 gap-6 items-start'
            : 'space-y-6'
        }
      >
        {(sideMode === 'front' || sideMode === 'both') && (
          <ScaledPortraitPreviewFrame label="الوجه الأمامي — بيانات الرحلة والتحقق">
            <ConfirmationCardFrontFace
              data={cardData}
              qrDataUrl={qrDataUrl}
              logoSrc={logoSrc}
              idSuffix="preview"
            />
          </ScaledPortraitPreviewFrame>
        )}

        {(sideMode === 'back' || sideMode === 'both') && (
          <ScaledPortraitPreviewFrame label="الوجه الخلفي — تعليمات مهمة للحاج">
            <ConfirmationCardBackFace
              data={cardData}
              logoSrc={logoSrc}
              idSuffix="preview"
            />
          </ScaledPortraitPreviewFrame>
        )}
      </div>

      {/* Transient 300 DPI Portrait Capture Stage (Mounted ONLY during PDF Export — zero extra DOM at rest) */}
      {mountPdfStage && (
        <div
          aria-hidden="true"
          dir="ltr"
          style={{
            position: 'fixed',
            top: 0,
            left: 0,
            width: `${CARD_BASE_WIDTH}px`,
            height: `${CARD_BASE_HEIGHT}px`,
            opacity: 0.001,
            pointerEvents: 'none',
            zIndex: -1,
            overflow: 'hidden',
          }}
        >
          <div
            ref={exportFrontRef}
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              width: `${CARD_BASE_WIDTH}px`,
              height: `${CARD_BASE_HEIGHT}px`,
            }}
          >
            <ConfirmationCardFrontFace
              data={cardData}
              qrDataUrl={qrDataUrl}
              logoSrc={logoSrc}
              idSuffix="pdf"
            />
          </div>
          <div
            ref={exportBackRef}
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              width: `${CARD_BASE_WIDTH}px`,
              height: `${CARD_BASE_HEIGHT}px`,
            }}
          >
            <ConfirmationCardBackFace
              data={cardData}
              logoSrc={logoSrc}
              idSuffix="pdf"
            />
          </div>
        </div>
      )}

      {/* Isolated 4×6 Portrait Print Portal (Mounted ONLY while Print Dialog is Active) */}
      {isPrintingIsolated &&
        typeof document !== 'undefined' &&
        createPortal(
          <div dir="ltr" className="qaem-confirmation-print-root hidden print:block">
            <div className="qaem-confirmation-print-page">
              <div
                style={{
                  width: `${CARD_BASE_WIDTH}px`,
                  height: `${CARD_BASE_HEIGHT}px`,
                  transform: `scale(${PRINT_SCALE_FACTOR})`,
                  transformOrigin: 'top left',
                }}
              >
                <ConfirmationCardFrontFace
                  data={cardData}
                  qrDataUrl={qrDataUrl}
                  logoSrc={logoSrc}
                  idSuffix="print"
                />
              </div>
            </div>
            <div className="qaem-confirmation-print-page">
              <div
                style={{
                  width: `${CARD_BASE_WIDTH}px`,
                  height: `${CARD_BASE_HEIGHT}px`,
                  transform: `scale(${PRINT_SCALE_FACTOR})`,
                  transformOrigin: 'top left',
                }}
              >
                <ConfirmationCardBackFace
                  data={cardData}
                  logoSrc={logoSrc}
                  idSuffix="print"
                />
              </div>
            </div>
          </div>,
          document.body
        )}
    </section>
  );
};
