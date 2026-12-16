import React, { useEffect, useState } from 'react';
import { CheckCircle2, Lock, Sparkles, X, Zap } from 'lucide-react';
import { formatContentTitle } from '@/src/lib/utils';
import { sanitizeSafeThumbnailUrl } from '@/src/lib/videoCatalog';
import { getContentTypeArabicLabel, getEditorialMiniatureSrc } from './LessonMiniature';

interface LockedLessonModalProps {
  item: any | null;
  onClose: () => void;
  onSubscribe: () => void;
  userRole?: 'parent' | 'student' | 'teacher' | 'admin' | 'guest';
  childName?: string;
  levelLabel?: string;
  ctaLabel?: string;
}

export default function LockedLessonModal({
  item,
  onClose,
  onSubscribe,
  userRole = 'student',
  childName,
  levelLabel,
  ctaLabel,
}: LockedLessonModalProps) {
  const [thumbFailed, setThumbFailed] = useState(false);

  useEffect(() => {
    setThumbFailed(false);
  }, [item?.id, item?.thumbnailUrl]);

  useEffect(() => {
    if (!item) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [item, onClose]);

  if (!item) return null;

  const isParent = userRole === 'parent';
  const cleanChildFirstName = String(childName || '').trim().split(/\s+/)[0] || '';
  const typeLabel = getContentTypeArabicLabel(item.type);
  const subjectLabel = String(item.chapter || 'الرياضيات').trim();
  const displayTitle = formatContentTitle(item);
  const safeStoredThumb = sanitizeSafeThumbnailUrl(item?.thumbnailUrl);
  const miniatureSrc =
    safeStoredThumb && !thumbFailed ? safeStoredThumb : getEditorialMiniatureSrc(item);

  const headline = isParent
    ? cleanChildFirstName
      ? `افتح طريق التفوّق لـ ${cleanChildFirstName}`
      : 'استثمر في تفوّق أبنائك وتميّزهم'
    : 'اقترب خطوة من التفوّق في الرياضيات!';

  const description = isParent
    ? cleanChildFirstName
      ? `هذا المحتوى جزء من المسار الكامل للمنهج الرسمي. بتفعيل اشتراك ${cleanChildFirstName}، سيحصل على شروحات فيديو مبسّطة، تمارين نموذجية مع الإصلاح، ومتابعة دراسية متواصلة.`
      : 'هذا المحتوى جزء من المسار الكامل للمنهج الرسمي. بتفعيل الاشتراك لأبنائك، تفتح لهم كافة الدروس المصوّرة والتمارين مع الإصلاح المفصل خطوة بخطوة.'
    : 'هذا الدرس والموارد المرافقة له بانتظارك! فعّل اشتراكك الآن لتفتح جميع الدروس المشروحة بالفيديو، سلاسل التمارين، ونماذج الفروض مع الإصلاح النموذجي.';

  const resolvedCtaLabel =
    ctaLabel ||
    (isParent
      ? cleanChildFirstName
        ? `تفعيل اشتراك ${cleanChildFirstName} الآن`
        : 'تفعيل الاشتراك الآن'
      : userRole === 'guest'
        ? 'اكتشف خطط الاشتراك'
        : 'فعّل اشتراكك وافتح المحتوى');

  const highlights = [
    'شروحات فيديو عالية الدقة تغطي كامل المنهج الرسمي خطوة بخطوة',
    'سلاسل تمارين وفروض مراقبة وتأليفية مرفقة بالإصلاح النموذجي',
    'مرافقة مستمرة تساعد التلميذ على الفهم العميق ورفع معدّله الدراسي',
  ];

  return (
    <div
      className="fixed inset-0 z-[1500] flex items-center justify-center bg-blue-dark/70 p-4 backdrop-blur-sm animate-in fade-in duration-200"
      role="dialog"
      aria-modal="true"
      aria-labelledby="locked-lesson-modal-title"
      dir="rtl"
      onClick={onClose}
    >
      <div
        className="relative w-full max-w-lg overflow-hidden rounded-[28px] border border-gray-100 bg-white shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Engaging Miniature Visual Header */}
        <div className="relative h-48 w-full overflow-hidden bg-blue-dark">
          <img
            src={miniatureSrc}
            alt={displayTitle}
            referrerPolicy="no-referrer"
            onError={() => setThumbFailed(true)}
            className="h-full w-full object-cover opacity-85"
          />
          <div className="absolute inset-0 bg-gradient-to-t from-[#0A0D14] via-[#0A0D14]/65 to-[#0A0D14]/35" />

          <button
            type="button"
            onClick={onClose}
            aria-label="إغلاق النافذة"
            className="absolute top-4 left-4 z-10 flex h-9 w-9 items-center justify-center rounded-xl border border-white/15 bg-white/10 text-white backdrop-blur-md transition-colors hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold-brand"
          >
            <X size={18} />
          </button>

          <div className="absolute top-4 right-4 z-10 inline-flex items-center gap-1.5 rounded-xl border border-gold-brand/35 bg-[#0A0D14]/75 px-3 py-1.5 text-xs font-black text-gold-brand backdrop-blur-md">
            <Lock size={13} />
            <span>محتوى حصري للمشتركين</span>
          </div>

          <div className="absolute right-5 bottom-4 left-5 z-10 text-right">
            <div className="mb-1.5 flex flex-wrap items-center gap-2 text-xs font-bold text-gold-brand/95">
              <span>{subjectLabel}</span>
              <span className="text-white/40" aria-hidden="true">·</span>
              <span className="text-white/85">{typeLabel}</span>
              {levelLabel && (
                <>
                  <span className="text-white/40" aria-hidden="true">·</span>
                  <span className="text-white/80">{levelLabel}</span>
                </>
              )}
            </div>
            <h3
              id="locked-lesson-modal-title"
              className="line-clamp-2 text-lg sm:text-xl font-black text-white leading-snug"
            >
              {displayTitle}
            </h3>
          </div>
        </div>

        {/* Persuasive Motivation & Benefits Body */}
        <div className="p-6 sm:p-7 text-right">
          <div className="mb-3 flex items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-amber-50 text-gold-brand border border-amber-200/70">
              <Sparkles size={18} />
            </div>
            <h4 className="text-base sm:text-lg font-black text-blue-dark leading-snug">
              {headline}
            </h4>
          </div>

          <p className="text-sm font-medium leading-relaxed text-gray-600 mb-5">
            {description}
          </p>

          <div className="mb-6 space-y-2.5 rounded-2xl border border-gray-100 bg-gray-50/75 p-4">
            {highlights.map((text) => (
              <div key={text} className="flex items-start gap-2.5 text-xs font-bold text-blue-dark/90">
                <CheckCircle2 size={15} className="mt-0.5 shrink-0 text-emerald-600" />
                <span className="leading-relaxed">{text}</span>
              </div>
            ))}
          </div>

          <div className="flex flex-col-reverse sm:flex-row items-center gap-3">
            <button
              type="button"
              onClick={onClose}
              className="w-full sm:w-auto px-5 py-3.5 rounded-2xl border border-gray-200 bg-white text-xs font-black text-gray-600 transition-colors hover:bg-gray-50 hover:text-blue-dark whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-brand"
            >
              متابعة التصفح
            </button>

            <button
              type="button"
              onClick={() => {
                onClose();
                onSubscribe();
              }}
              className="w-full sm:flex-1 inline-flex items-center justify-center gap-2 rounded-2xl bg-gold-brand hover:bg-gold-light px-6 py-3.5 text-sm font-black text-blue-dark shadow-lg shadow-gold-brand/25 transition-all whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-dark"
            >
              <Zap size={16} fill="currentColor" />
              <span>{resolvedCtaLabel}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
