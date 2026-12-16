import { useState } from 'react';
import { useLocation } from 'react-router-dom';
import { X } from 'lucide-react';
import { ACADEMY_CONTACT, buildWhatsAppUrl } from '@/src/constants/contact';
import { WhatsAppIcon } from '@/src/components/common/WhatsAppButton';
import { cn } from '@/src/lib/utils';

const PROMPT_DISMISSED_KEY = 'masar_floating_contact_prompt_dismissed';

export function MessengerIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      className={cn('shrink-0', className)}
    >
      <path d="M12 2C6.36 2 2 6.13 2 11.7c0 2.91 1.19 5.44 3.14 7.17.16.13.26.35.27.57l.05 1.78c.04.57.61.94 1.13.71l1.98-.87c.17-.08.36-.1.55-.06.91.25 1.87.38 2.88.38 5.64 0 10-4.13 10-9.7S17.64 2 12 2zm6 7.46-2.93 4.67a1.5 1.5 0 0 1-2.17.3l-2.33-1.75a.6.6 0 0 0-.72 0l-3.15 2.39c-.42.32-.97-.18-.69-.63l2.93-4.67a1.5 1.5 0 0 1 2.17-.3l2.33 1.75a.6.6 0 0 0 .72 0l3.15-2.39c.42-.32.97.18.69.63z" />
    </svg>
  );
}

export default function FloatingContactDock() {
  const location = useLocation();
  const [isPromptDismissed, setIsPromptDismissed] = useState<boolean>(() => {
    try {
      return typeof window !== 'undefined' && window.sessionStorage.getItem(PROMPT_DISMISSED_KEY) === '1';
    } catch {
      return false;
    }
  });

  const handleDismissPrompt = () => {
    setIsPromptDismissed(true);
    try {
      window.sessionStorage.setItem(PROMPT_DISMISSED_KEY, '1');
    } catch {
      // Ignore storage errors in restricted environments
    }
  };

  const whatsappUrl = buildWhatsAppUrl();
  const messengerUrl = ACADEMY_CONTACT.messenger.url;

  const isAppShellRoute =
    location.pathname.startsWith('/dashboard') ||
    location.pathname.startsWith('/courses') ||
    location.pathname.startsWith('/profile');
  const isHomeRoute = location.pathname === '/';

  const bottomOffsetClass = isAppShellRoute
    ? 'bottom-[calc(5.25rem+var(--masar-safe-bottom))] lg:bottom-6'
    : isHomeRoute
      ? 'bottom-[calc(5.25rem+var(--masar-safe-bottom))] sm:bottom-6'
      : 'bottom-[calc(1.25rem+var(--masar-safe-bottom))] sm:bottom-6';

  return (
    <aside
      dir="ltr"
      aria-label="التواصل السريع عبر واتساب ومسنجر"
      className={cn(
        'fixed left-3 sm:left-6 z-[860] flex items-end gap-2 sm:gap-3 pointer-events-none font-Tajawal max-w-[calc(100vw-1.5rem)]',
        bottomOffsetClass
      )}
    >
      {/* Floating Icon Stack (anchored cleanly to bottom-left corner) */}
      <div className="pointer-events-auto flex flex-col items-center gap-2 sm:gap-2.5 shrink-0">
        <a
          href={messengerUrl}
          target="_blank"
          rel="noopener noreferrer"
          aria-label="تواصل معنا عبر مسنجر"
          title="تواصل معنا عبر مسنجر"
          className="group relative flex h-11 w-11 sm:h-[50px] sm:w-[50px] items-center justify-center rounded-2xl bg-gradient-to-br from-[#00B2FF] via-[#006AFF] to-[#0052CC] text-white shadow-[0_10px_26px_-6px_rgba(0,106,255,0.48)] ring-1 ring-white/30 transition-transform duration-200 hover:-translate-y-0.5 hover:scale-105 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold-light"
        >
          <MessengerIcon className="h-[22px] w-[22px] sm:h-6 sm:w-6" />
          <span
            dir="rtl"
            className="pointer-events-none absolute left-full ml-3 top-1/2 -translate-y-1/2 whitespace-nowrap rounded-xl bg-[#070e17] px-3 py-1.5 text-xs font-bold text-white opacity-0 shadow-lg transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100"
          >
            تواصل عبر مسنجر
          </span>
        </a>

        <a
          href={whatsappUrl}
          target="_blank"
          rel="noopener noreferrer"
          aria-label="تواصل معنا عبر واتساب"
          title="تواصل معنا عبر واتساب"
          className="group relative flex h-11 w-11 sm:h-[50px] sm:w-[50px] items-center justify-center rounded-2xl bg-gradient-to-br from-[#22c55e] to-[#15803d] text-white shadow-[0_10px_26px_-6px_rgba(21,128,61,0.52)] ring-1 ring-white/30 transition-transform duration-200 hover:-translate-y-0.5 hover:scale-105 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold-light"
        >
          <WhatsAppIcon className="h-[22px] w-[22px] sm:h-6 sm:w-6" />
          <span
            dir="rtl"
            className="pointer-events-none absolute left-full ml-3 top-1/2 -translate-y-1/2 whitespace-nowrap rounded-xl bg-[#070e17] px-3 py-1.5 text-xs font-bold text-white opacity-0 shadow-lg transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100"
          >
            تواصل عبر واتساب
          </span>
        </a>
      </div>

      {/* Attractive Unobtrusive Invitation Prompt */}
      {!isPromptDismissed && (
        <div
          dir="rtl"
          className="pointer-events-auto flex flex-col gap-1.5 sm:gap-2 w-[212px] sm:w-[264px] rounded-2xl bg-white/95 backdrop-blur-md p-2.5 sm:p-3.5 shadow-[0_14px_38px_-12px_rgba(7,14,23,0.24)] border border-slate-200/90 text-right"
        >
          <div className="flex items-start justify-between gap-1.5">
            <p className="text-[0.74rem] sm:text-[0.82rem] font-extrabold text-[#070e17] leading-snug">
              هل لديك استفسار حول الدروس أو العروض؟
            </p>
            <button
              type="button"
              onClick={handleDismissPrompt}
              aria-label="إخفاء رسالة الدعوة للتواصل"
              className="shrink-0 rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-brand"
            >
              <X size={13} />
            </button>
          </div>
          <p className="text-[0.68rem] sm:text-[0.74rem] font-medium text-slate-600 leading-relaxed">
            تواصل معنا الآن مباشرة وسنردّ عليك فوراً:
          </p>
          <div className="flex items-center gap-1.5 sm:gap-2 pt-0.5">
            <a
              href={whatsappUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="flex-1 inline-flex items-center justify-center gap-1 rounded-xl bg-[#16a34a] px-2.5 py-1.5 text-[0.7rem] sm:text-[0.74rem] font-bold text-white hover:bg-[#15803d] transition-colors whitespace-nowrap shrink-0 no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold-light"
            >
              <WhatsAppIcon className="h-3.5 w-3.5" />
              <span>واتساب</span>
            </a>
            <a
              href={messengerUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="flex-1 inline-flex items-center justify-center gap-1 rounded-xl bg-[#006AFF] px-2.5 py-1.5 text-[0.7rem] sm:text-[0.74rem] font-bold text-white hover:bg-[#0052CC] transition-colors whitespace-nowrap shrink-0 no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold-light"
            >
              <MessengerIcon className="h-3.5 w-3.5" />
              <span>مسنجر</span>
            </a>
          </div>
        </div>
      )}
    </aside>
  );
}
