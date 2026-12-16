import React from 'react';
import { cn } from '@/src/lib/utils';
import { buildWhatsAppUrl } from '@/src/constants/contact';

interface WhatsAppButtonProps {
  variant?: 'header' | 'full' | 'compact';
  customMessage?: string;
  className?: string;
  onClick?: () => void;
  title?: string;
}

export function WhatsAppIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      className={cn('shrink-0', className)}
    >
      <path d="M12.04 2C6.58 2 2.13 6.45 2.13 11.91c0 1.75.46 3.45 1.32 4.95L2 22l5.25-1.38c1.45.79 3.08 1.21 4.79 1.21 5.46 0 9.91-4.45 9.91-9.91C21.95 6.45 17.5 2 12.04 2zm5.82 14.08c-.24.68-1.41 1.3-1.95 1.38-.52.08-1.18.11-1.91-.12-.44-.14-1-.33-1.72-.64-3.03-1.31-5-4.38-5.15-4.58-.15-.2-1.23-1.64-1.23-3.13 0-1.49.78-2.22 1.06-2.52.28-.3.61-.38.81-.38.2 0 .41.01.59.01.19 0 .44-.07.69.53.24.6.84 2.06.91 2.21.08.15.13.33.03.53-.1.2-.15.33-.3.5-.15.18-.32.4-.45.53-.15.15-.3.31-.13.61.18.3.78 1.29 1.68 2.09 1.15 1.03 2.12 1.35 2.42 1.5.3.15.48.13.66-.08.18-.2.75-.88.95-1.18.2-.3.4-.25.68-.15.28.1 1.77.83 2.07.98.3.15.5.23.58.35.08.13.08.73-.16 1.41z" />
    </svg>
  );
}

export default function WhatsAppButton({
  variant = 'header',
  customMessage,
  className,
  onClick,
  title = 'تواصل معنا عبر واتساب',
}: WhatsAppButtonProps) {
  const href = buildWhatsAppUrl(customMessage);

  const baseStyles =
    'inline-flex items-center justify-center font-Tajawal font-bold text-white bg-gradient-to-l from-[#15803d] via-[#16a34a] to-[#22c55e] border border-gold-light/40 shadow-md shadow-emerald-950/20 hover:brightness-110 active:scale-95 transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold-light whitespace-nowrap shrink-0 no-underline';

  if (variant === 'compact') {
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        onClick={onClick}
        aria-label="تواصل معنا عبر واتساب"
        title={title}
        className={cn(baseStyles, 'h-10 min-w-[44px] px-3 gap-1.5 rounded-xl text-xs', className)}
      >
        <WhatsAppIcon className="h-[18px] w-[18px]" />
        <span className="sr-only">تواصل معنا عبر واتساب</span>
      </a>
    );
  }

  if (variant === 'full') {
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        onClick={onClick}
        aria-label="تواصل معنا عبر واتساب"
        title={title}
        className={cn(baseStyles, 'min-h-[44px] gap-2 rounded-xl px-4 py-2.5 text-[0.88rem]', className)}
      >
        <WhatsAppIcon className="h-[19px] w-[19px]" />
        <span>تواصل معنا عبر واتساب</span>
      </a>
    );
  }

  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      onClick={onClick}
      aria-label="تواصل معنا عبر واتساب"
      title={title}
      className={cn(
        baseStyles,
        'h-9 min-w-[36px] px-2 min-[420px]:px-2.5 sm:h-10 sm:px-3.5 xl:px-4 gap-1.5 rounded-xl sm:rounded-lg text-[0.75rem] sm:text-[0.86rem]',
        className
      )}
    >
      <WhatsAppIcon className="h-[17px] w-[17px] sm:h-[18px] sm:w-[18px]" />
      <span className="hidden min-[420px]:inline xl:hidden">واتساب</span>
      <span className="hidden xl:inline">تواصل معنا عبر واتساب</span>
    </a>
  );
}
