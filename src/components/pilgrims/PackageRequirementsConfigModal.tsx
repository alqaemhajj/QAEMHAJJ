import React, { useMemo, useState } from 'react';
import { Check, Loader2, Plus, Save, SlidersHorizontal, Trash2, X } from 'lucide-react';
import type { AdminUser, HajjPackage } from '../../types';
import type {
  JourneyRequirementsConfig,
  PackageRequirementsProfile,
} from '../../types/pilgrimJourney';
import { createDefaultRequirementsConfig } from '../../utils/pilgrimJourneyEngine';
import { saveRequirementsProfileClient } from '../../lib/pilgrimJourneyClient';

interface PackageRequirementsConfigModalProps {
  config: JourneyRequirementsConfig;
  packages: HajjPackage[];
  initialProfileKey?: string;
  currentAdminUser: AdminUser | null;
  onClose: () => void;
  onSaved: (nextConfig: JourneyRequirementsConfig) => void;
}

export const PackageRequirementsConfigModal: React.FC<PackageRequirementsConfigModalProps> = ({
  config,
  packages,
  initialProfileKey,
  currentAdminUser,
  onClose,
  onSaved,
}) => {
  const defaults = useMemo(() => createDefaultRequirementsConfig(), []);

  const selectableProfiles = useMemo(() => {
    const list: Array<{ key: string; label: string; group: 'type' | 'package' }> = [
      { key: 'type:bus', label: 'الافتراضي: باقات الحج البري (حافلات)', group: 'type' },
      { key: 'type:air', label: 'الافتراضي: باقات الحج بالطيران', group: 'type' },
      { key: 'type:vip', label: 'الافتراضي: باقات VIP والمميزة', group: 'type' },
      { key: 'type:umrah', label: 'الافتراضي: باقات العمرة والزيارة', group: 'type' },
    ];
    packages.forEach((pkg) => {
      list.push({
        key: `pkg:${pkg.id}`,
        label: `باقة مخصصة: ${pkg.title}`,
        group: 'package',
      });
    });
    return list;
  }, [packages]);

  const [selectedKey, setSelectedKey] = useState<string>(
    initialProfileKey && selectableProfiles.some((p) => p.key === initialProfileKey)
      ? initialProfileKey
      : 'type:bus'
  );

  const buildProfileForKey = (key: string): PackageRequirementsProfile => {
    if (config.profiles[key]) {
      return JSON.parse(JSON.stringify(config.profiles[key]));
    }
    if (key.startsWith('pkg:')) {
      const pkgId = key.slice(4);
      const pkg = packages.find((p) => p.id === pkgId);
      const combined = `${pkg?.title || ''} ${pkg?.type || ''} ${pkg?.transport || ''}`.toLowerCase();
      const baseKey = combined.includes('عمرة')
        ? 'type:umrah'
        : combined.includes('vip') || combined.includes('مميز')
        ? 'type:vip'
        : combined.includes('طيران') || combined.includes('طائرة')
        ? 'type:air'
        : 'type:bus';
      const base = config.profiles[baseKey] || defaults.profiles[baseKey] || defaults.profiles['type:bus'];
      return {
        ...JSON.parse(JSON.stringify(base)),
        profileKey: key,
        label: pkg?.title || key,
      };
    }
    return JSON.parse(JSON.stringify(defaults.profiles[key] || defaults.profiles['type:bus']));
  };

  const [draft, setDraft] = useState<PackageRequirementsProfile>(() => buildProfileForKey(selectedKey));
  const [newDocTitle, setNewDocTitle] = useState('');
  const [newReqTitle, setNewReqTitle] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [savedToast, setSavedToast] = useState(false);

  const handleChangeProfileKey = (nextKey: string) => {
    setSelectedKey(nextKey);
    setDraft(buildProfileForKey(nextKey));
    setError('');
    setSavedToast(false);
  };

  const handleAddDoc = () => {
    const title = newDocTitle.trim();
    if (!title) return;
    const key = `custom_doc_${Date.now().toString(36)}`;
    setDraft((prev) => ({
      ...prev,
      mandatoryDocumentKeys: [...prev.mandatoryDocumentKeys, { key, title, mandatory: true }],
    }));
    setNewDocTitle('');
  };

  const handleAddReq = () => {
    const title = newReqTitle.trim();
    if (!title) return;
    const key = `custom_req_${Date.now().toString(36)}`;
    setDraft((prev) => ({
      ...prev,
      mandatoryAdminRequirements: [...prev.mandatoryAdminRequirements, { key, title, mandatory: true }],
    }));
    setNewReqTitle('');
  };

  const handleSave = async () => {
    setSaving(true);
    setError('');
    try {
      const res = await saveRequirementsProfileClient(draft, currentAdminUser);
      if (!res.ok) {
        setError(res.error || 'تعذر حفظ المتطلبات.');
      } else if (res.config) {
        setSavedToast(true);
        onSaved(res.config);
        setTimeout(() => onClose(), 650);
      }
    } catch (e: any) {
      setError(e?.message || 'حدث خطأ أثناء الحفظ.');
    } finally {
      setSaving(false);
    }
  };

  const toggles: Array<{ key: keyof PackageRequirementsProfile; label: string }> = [
    { key: 'requireBasicData', label: 'البيانات الأساسية والاتصال إلزامية' },
    { key: 'requireDocuments', label: 'المستندات والوثائق المعتمدة إلزامية' },
    { key: 'requireFinancial', label: 'المتطلبات المالية والسداد إلزامية' },
    { key: 'requireTransport', label: 'تخصيص النقل (الباص أو الطيران) إلزامي' },
    { key: 'requireHousing', label: 'بيانات السكن والتسكين إلزامية' },
    { key: 'requireHousingMakkah', label: 'إلزامية تحديد غرفة سكن مكة المكرمة' },
    { key: 'requireHousingMadinah', label: 'إلزامية تحديد غرفة سكن المدينة المنورة' },
    { key: 'requireHousingMina', label: 'إلزامية تحديد تسكين مخيم منى' },
    { key: 'requireGroupAndSupervisor', label: 'إلزامية تخصيص المجموعة والمشرف المسؤول' },
    { key: 'requireAdminRequirements', label: 'إلزامية إنجاز المتطلبات الإدارية' },
  ];

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-3 sm:p-4 overflow-y-auto"
      onClick={onClose}
    >
      <div
        className="w-full max-w-3xl bg-white dark:bg-[#0B1221] border border-slate-200 dark:border-amber-500/30 rounded-2xl shadow-2xl overflow-hidden text-right my-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-4 px-5 py-4 bg-[#0C1220] text-white border-b border-amber-500/25">
          <div className="flex items-center gap-2.5 min-w-0">
            <SlidersHorizontal className="w-5 h-5 text-[#F4C84A] shrink-0" />
            <div className="min-w-0">
              <h3 className="text-base font-bold text-white truncate">
                تخصيص المتطلبات الإلزامية حسب نوع الباقة
              </h3>
              <p className="text-xs text-slate-300 truncate">
                تُحسب نسبة اكتمال ملف رحلة الحاج تلقائياً بناءً على هذه المعايير المعتمدة
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-lg text-slate-300 hover:text-white hover:bg-slate-800 transition cursor-pointer"
            aria-label="إغلاق"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-5 space-y-6 max-h-[75dvh] overflow-y-auto">
          {/* Profile selector */}
          <div className="space-y-2">
            <label className="block text-xs font-bold text-slate-700 dark:text-slate-300">
              اختر نوع الباقة أو الباقة المحددة للتخصيص
            </label>
            <select
              value={selectedKey}
              onChange={(e) => handleChangeProfileKey(e.target.value)}
              className="w-full bg-slate-50 dark:bg-[#10192D] border border-slate-300 dark:border-slate-700 rounded-xl px-4 py-2.5 text-sm font-semibold text-slate-900 dark:text-white focus:outline-none focus:border-amber-500"
            >
              <optgroup label="القوالب الافتراضية حسب نوع الباقة">
                {selectableProfiles
                  .filter((p) => p.group === 'type')
                  .map((p) => (
                    <option key={p.key} value={p.key}>
                      {p.label}
                    </option>
                  ))}
              </optgroup>
              {selectableProfiles.some((p) => p.group === 'package') && (
                <optgroup label="تخصيص لباقة محددة">
                  {selectableProfiles
                    .filter((p) => p.group === 'package')
                    .map((p) => (
                      <option key={p.key} value={p.key}>
                        {p.label}
                      </option>
                    ))}
                </optgroup>
              )}
            </select>
          </div>

          {/* Core Pillar Toggles */}
          <div className="space-y-3">
            <h4 className="text-sm font-bold text-slate-900 dark:text-[#F4C84A]">
              الأقسام الإلزامية في حساب اكتمال الملف
            </h4>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {toggles.map((item) => {
                const checked = Boolean(draft[item.key]);
                return (
                  <label
                    key={String(item.key)}
                    className="flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-[#10192D]/70 cursor-pointer hover:border-amber-500/40 transition"
                  >
                    <span className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                      {item.label}
                    </span>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) =>
                        setDraft((prev) => ({
                          ...prev,
                          [item.key]: e.target.checked,
                        }))
                      }
                      className="w-4 h-4 accent-amber-500 rounded cursor-pointer"
                    />
                  </label>
                );
              })}
            </div>
          </div>

          {/* Mandatory Documents */}
          <div className="space-y-3 pt-2 border-t border-slate-200 dark:border-slate-800">
            <h4 className="text-sm font-bold text-slate-900 dark:text-[#F4C84A]">
              المستندات المطلوبة لهذه الباقة
            </h4>
            <div className="space-y-2">
              {draft.mandatoryDocumentKeys.map((docItem, idx) => (
                <div
                  key={docItem.key}
                  className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#10192D]"
                >
                  <span className="text-xs font-semibold text-slate-800 dark:text-slate-100">
                    {docItem.title}
                  </span>
                  <div className="flex items-center gap-3">
                    <label className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={docItem.mandatory}
                        onChange={(e) => {
                          const next = [...draft.mandatoryDocumentKeys];
                          next[idx] = { ...docItem, mandatory: e.target.checked };
                          setDraft((prev) => ({ ...prev, mandatoryDocumentKeys: next }));
                        }}
                        className="accent-amber-500"
                      />
                      <span>إلزامي</span>
                    </label>
                    {docItem.key !== 'national_id' && (
                      <button
                        type="button"
                        onClick={() =>
                          setDraft((prev) => ({
                            ...prev,
                            mandatoryDocumentKeys: prev.mandatoryDocumentKeys.filter(
                              (d) => d.key !== docItem.key
                            ),
                          }))
                        }
                        className="p-1 text-slate-400 hover:text-red-500 transition cursor-pointer"
                        title="حذف المستند من القالب"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
            <div className="flex gap-2">
              <input
                type="text"
                value={newDocTitle}
                onChange={(e) => setNewDocTitle(e.target.value)}
                placeholder="أضف مستنداً جديداً (مثلاً: شهادة اللياقة الصحية)..."
                className="flex-1 bg-slate-50 dark:bg-[#10192D] border border-slate-300 dark:border-slate-700 rounded-xl px-3.5 py-2 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-amber-500"
              />
              <button
                type="button"
                onClick={handleAddDoc}
                className="px-3.5 py-2 rounded-xl bg-slate-900 dark:bg-slate-800 text-white hover:bg-slate-800 dark:hover:bg-slate-700 text-xs font-bold flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>إضافة مستند</span>
              </button>
            </div>
          </div>

          {/* Mandatory Admin Requirements */}
          <div className="space-y-3 pt-2 border-t border-slate-200 dark:border-slate-800">
            <h4 className="text-sm font-bold text-slate-900 dark:text-[#F4C84A]">
              المتطلبات الإدارية المطلوبة لهذه الباقة
            </h4>
            <div className="space-y-2">
              {draft.mandatoryAdminRequirements.map((reqItem, idx) => (
                <div
                  key={reqItem.key}
                  className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-[#10192D]"
                >
                  <span className="text-xs font-semibold text-slate-800 dark:text-slate-100">
                    {reqItem.title}
                  </span>
                  <div className="flex items-center gap-3">
                    <label className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={reqItem.mandatory}
                        onChange={(e) => {
                          const next = [...draft.mandatoryAdminRequirements];
                          next[idx] = { ...reqItem, mandatory: e.target.checked };
                          setDraft((prev) => ({ ...prev, mandatoryAdminRequirements: next }));
                        }}
                        className="accent-amber-500"
                      />
                      <span>إلزامي</span>
                    </label>
                    <button
                      type="button"
                      onClick={() =>
                        setDraft((prev) => ({
                          ...prev,
                          mandatoryAdminRequirements: prev.mandatoryAdminRequirements.filter(
                            (r) => r.key !== reqItem.key
                          ),
                        }))
                      }
                      className="p-1 text-slate-400 hover:text-red-500 transition cursor-pointer"
                      title="حذف المتطلب من القالب"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
            <div className="flex gap-2">
              <input
                type="text"
                value={newReqTitle}
                onChange={(e) => setNewReqTitle(e.target.value)}
                placeholder="أضف متطلباً إدارياً جديداً (مثلاً: تسليم سوار التعريف)..."
                className="flex-1 bg-slate-50 dark:bg-[#10192D] border border-slate-300 dark:border-slate-700 rounded-xl px-3.5 py-2 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-amber-500"
              />
              <button
                type="button"
                onClick={handleAddReq}
                className="px-3.5 py-2 rounded-xl bg-slate-900 dark:bg-slate-800 text-white hover:bg-slate-800 dark:hover:bg-slate-700 text-xs font-bold flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>إضافة متطلب</span>
              </button>
            </div>
          </div>

          {error && (
            <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/30 text-red-600 dark:text-red-400 text-xs font-bold">
              {error}
            </div>
          )}
          {savedToast && (
            <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-600 dark:text-emerald-400 text-xs font-bold flex items-center gap-2">
              <Check className="w-4 h-4" />
              <span>تم حفظ تخصيص المتطلبات الإلزامية وتحديث مؤشرات الاكتمال بنجاح.</span>
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2.5 px-5 py-3.5 bg-slate-50 dark:bg-[#070C18] border-t border-slate-200 dark:border-slate-800">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-xl border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition cursor-pointer"
          >
            إلغاء
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={handleSave}
            className="px-5 py-2 rounded-xl bg-[#D97706] hover:bg-[#B45309] dark:bg-[#F4C84A] dark:hover:bg-amber-400 text-white dark:text-slate-950 text-xs font-black flex items-center gap-2 transition cursor-pointer disabled:opacity-50"
          >
            {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
            <span>حفظ المتطلبات المعتمدة</span>
          </button>
        </div>
      </div>
    </div>
  );
};
