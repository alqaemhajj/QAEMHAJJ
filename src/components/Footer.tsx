import React, { useState } from 'react';
import { Phone, Mail, MapPin, Share2, ShieldCheck } from 'lucide-react';
import { CampaignSettings } from '../types';
import { getActiveSocialLinks, SocialPlatformIcon } from './common/SocialMediaConfig';
import { SharePortalModal } from './common/SharePortalModal';

interface FooterProps {
  setCurrentView: (v: string) => void;
  onSelectAbout?: () => void;
  campaignSettings: CampaignSettings;
}

export const Footer: React.FC<FooterProps> = ({
  setCurrentView,
  onSelectAbout,
  campaignSettings,
}) => {
  const [showShareModal, setShowShareModal] = useState(false);
  const activeSocialLinks = getActiveSocialLinks(campaignSettings.socialAccounts);
  const brandName = campaignSettings.siteTexts?.brandName || 'قافلة القائم';
  const brandSubtitle = campaignSettings.siteTexts?.brandSubtitle || 'للحج والعمرة والزيارة';

  const handleAboutClick = () => {
    if (onSelectAbout) {
      onSelectAbout();
    } else {
      setCurrentView('home');
      window.setTimeout(() => {
        document.getElementById('about-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 100);
    }
  };

  return (
    <>
      <footer className="bg-white dark:bg-[#080D1A] text-slate-600 dark:text-slate-300 border-t border-slate-200 dark:border-slate-800/90 pt-14 pb-8 text-right transition-colors duration-200">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-8 lg:gap-10 pb-10 border-b border-slate-200/80 dark:border-slate-800/80">
            {/* Column 1: About Campaign & Social Media Icons */}
            <div className="lg:col-span-4 space-y-4">
              <div className="flex items-center gap-3">
                <div className="w-11 h-11 bg-white rounded-xl p-1.5 shadow-2xs flex items-center justify-center border border-slate-200 dark:border-amber-500/40 shrink-0">
                  <img
                    src="/assets/aistudio/Screenshot_20261107_174409_com_instagram_android_InstagramMainActivity_441b738d.png"
                    alt={`شعار ${brandName}`}
                    className="w-full h-full object-contain"
                  />
                </div>
                <div>
                  <h3 className="text-slate-900 dark:text-white font-black text-base leading-snug">
                    {brandName}
                  </h3>
                  <p className="text-xs text-[#B45309] dark:text-amber-400 font-bold">
                    {brandSubtitle}
                  </p>
                </div>
              </div>

              <p className="text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
                نرافق ضيوف الرحمن في رحلة الإيمان والخشوع بخدمات متكاملة وكادر إداري وديني متمرس، لتأدية مناسك الحج والعمرة بيسر وطمأنينة منذ التسجيل وحتى العودة.
              </p>

              <div className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 font-semibold">
                <ShieldCheck className="w-4 h-4 text-[#D97706] dark:text-amber-400 shrink-0" />
                <span>خدمة مرخصة ومنظمة لموسم حج 1448هـ</span>
              </div>

              {/* Social Media Icons */}
              <div className="pt-1 flex flex-wrap items-center gap-2" aria-label="وسائل التواصل الاجتماعي">
                {activeSocialLinks.map((item) => (
                  <a
                    key={item.key}
                    href={item.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={item.tooltip}
                    aria-label={item.tooltip}
                    className="w-9 h-9 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-amber-400 hover:bg-[#D97706] dark:hover:bg-amber-500 hover:text-white dark:hover:text-slate-950 hover:border-transparent flex items-center justify-center transition-all duration-200"
                  >
                    <SocialPlatformIcon platform={item.key} className="w-4 h-4" />
                  </a>
                ))}

                <button
                  type="button"
                  onClick={() => setShowShareModal(true)}
                  title="مشاركة رابط البوابة"
                  aria-label="مشاركة رابط البوابة"
                  className="h-9 px-3 rounded-xl bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-200 hover:border-amber-500 hover:text-[#B45309] dark:hover:text-amber-400 flex items-center gap-1.5 text-xs font-bold transition-colors cursor-pointer"
                >
                  <Share2 className="w-3.5 h-3.5" />
                  <span>مشاركة البوابة</span>
                </button>
              </div>
            </div>

            {/* Column 2: Quick Links */}
            <div className="lg:col-span-3 space-y-4">
              <h4 className="text-slate-900 dark:text-white font-black text-sm tracking-wide">
                روابط سريعة
              </h4>
              <ul className="space-y-2.5 text-sm font-medium">
                <li>
                  <button
                    type="button"
                    onClick={() => setCurrentView('home')}
                    className="text-slate-600 dark:text-slate-300 hover:text-[#B45309] dark:hover:text-amber-400 transition-colors cursor-pointer"
                  >
                    الرئيسية
                  </button>
                </li>
                <li>
                  <button
                    type="button"
                    onClick={() => setCurrentView('packages')}
                    className="text-slate-600 dark:text-slate-300 hover:text-[#B45309] dark:hover:text-amber-400 transition-colors cursor-pointer"
                  >
                    الباقات والرحلات
                  </button>
                </li>
                <li>
                  <button
                    type="button"
                    onClick={() => setCurrentView('guide')}
                    className="text-slate-600 dark:text-slate-300 hover:text-[#B45309] dark:hover:text-amber-400 transition-colors cursor-pointer"
                  >
                    مناسك الحج
                  </button>
                </li>
                <li>
                  <button
                    type="button"
                    onClick={handleAboutClick}
                    className="text-slate-600 dark:text-slate-300 hover:text-[#B45309] dark:hover:text-amber-400 transition-colors cursor-pointer"
                  >
                    من نحن
                  </button>
                </li>
                <li>
                  <button
                    type="button"
                    onClick={() => setCurrentView('contact')}
                    className="text-slate-600 dark:text-slate-300 hover:text-[#B45309] dark:hover:text-amber-400 transition-colors cursor-pointer"
                  >
                    تواصل معنا
                  </button>
                </li>
              </ul>
            </div>

            {/* Column 3: Pilgrim Electronic Services */}
            <div className="lg:col-span-2 space-y-4">
              <h4 className="text-slate-900 dark:text-white font-black text-sm tracking-wide">
                بوابة الحاج
              </h4>
              <ul className="space-y-2.5 text-sm font-medium">
                <li>
                  <button
                    type="button"
                    onClick={() => setCurrentView('register')}
                    className="text-slate-600 dark:text-slate-300 hover:text-[#B45309] dark:hover:text-amber-400 transition-colors cursor-pointer"
                  >
                    التسجيل الموسمي
                  </button>
                </li>
                <li>
                  <button
                    type="button"
                    onClick={() => setCurrentView('portal')}
                    className="text-slate-600 dark:text-slate-300 hover:text-[#B45309] dark:hover:text-amber-400 transition-colors cursor-pointer"
                  >
                    الاستعلام عن الطلب
                  </button>
                </li>
                <li>
                  <button
                    type="button"
                    onClick={() => setCurrentView('ai-advisor')}
                    className="text-slate-600 dark:text-slate-300 hover:text-[#B45309] dark:hover:text-amber-400 transition-colors cursor-pointer"
                  >
                    مرشد القائم الذكي
                  </button>
                </li>
                <li>
                  <button
                    type="button"
                    onClick={() => setCurrentView('admin')}
                    className="text-slate-600 dark:text-slate-300 hover:text-[#B45309] dark:hover:text-amber-400 transition-colors cursor-pointer"
                  >
                    دخول الإدارة
                  </button>
                </li>
              </ul>
            </div>

            {/* Column 4: Contact Information */}
            <div className="lg:col-span-3 space-y-4">
              <h4 className="text-slate-900 dark:text-white font-black text-sm tracking-wide">
                معلومات الاتصال
              </h4>
              <ul className="space-y-3 text-sm">
                <li className="flex items-start gap-2.5">
                  <Phone className="w-4 h-4 text-[#D97706] dark:text-amber-400 shrink-0 mt-1" />
                  <div>
                    <span className="text-xs text-slate-500 dark:text-slate-400 block">الهاتف</span>
                    <a
                      href={`tel:${campaignSettings.phone}`}
                      className="text-slate-900 dark:text-slate-100 hover:text-[#B45309] dark:hover:text-amber-400 transition-colors font-bold tabular-nums inline-block"
                      dir="ltr"
                    >
                      {campaignSettings.phone}
                    </a>
                  </div>
                </li>

                <li className="flex items-start gap-2.5">
                  <Mail className="w-4 h-4 text-[#D97706] dark:text-amber-400 shrink-0 mt-1" />
                  <div className="min-w-0">
                    <span className="text-xs text-slate-500 dark:text-slate-400 block">البريد الإلكتروني</span>
                    <a
                      href={`mailto:${campaignSettings.email}`}
                      className="text-slate-900 dark:text-slate-100 hover:text-[#B45309] dark:hover:text-amber-400 transition-colors font-semibold break-all inline-block"
                      dir="ltr"
                    >
                      {campaignSettings.email}
                    </a>
                  </div>
                </li>

                <li className="flex items-start gap-2.5">
                  <MapPin className="w-4 h-4 text-[#D97706] dark:text-amber-400 shrink-0 mt-1" />
                  <div>
                    <span className="text-xs text-slate-500 dark:text-slate-400 block">العنوان</span>
                    <span className="text-slate-700 dark:text-slate-300 leading-relaxed">
                      {campaignSettings.address}
                    </span>
                  </div>
                </li>
              </ul>
            </div>
          </div>

          {/* Bottom Copyright Row */}
          <div className="pt-6 flex flex-col sm:flex-row items-center justify-between gap-3 text-xs text-slate-500 dark:text-slate-400">
            <p className="font-medium text-center sm:text-right">
              © {new Date().getFullYear()} {brandName} للحج والعمرة. جميع الحقوق محفوظة.
            </p>
            <p className="font-medium text-center sm:text-left">
              خدمة ضيوف الرحمن شرف وأمانة
            </p>
          </div>
        </div>
      </footer>

      <SharePortalModal
        isOpen={showShareModal}
        onClose={() => setShowShareModal(false)}
        campaignSettings={campaignSettings}
      />
    </>
  );
};
