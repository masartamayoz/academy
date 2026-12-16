import React, { useEffect, useState } from 'react';
import { BookOpen, FileText, Lock, Play, PlayCircle, Sparkles, Sun, Award, Video } from 'lucide-react';
import { cn, formatContentTitle } from '@/src/lib/utils';
import { sanitizeSafeThumbnailUrl } from '@/src/lib/videoCatalog';

import algebraThumb from '@/src/assets/images/miniature_algebra_1797194851650.jpg';
import geometryThumb from '@/src/assets/images/miniature_geometry_1797194854074.jpg';
import statsThumb from '@/src/assets/images/miniature_stats_1797194854582.jpg';
import examsThumb from '@/src/assets/images/miniature_exams_1797194853553.jpg';

export function extractYouTubeVideoId(url?: string | null): string | null {
  const m = String(url || '').match(/(?:v=|youtu\.be\/|embed\/)([a-zA-Z0-9_-]{11})/);
  return m ? m[1] : null;
}

export function getContentTypeArabicLabel(itemType?: string): string {
  switch (itemType) {
    case 'lesson':
      return 'درس فيديو';
    case 'summer_review':
      return 'مراجعة صيفية';
    case 'introductory_session':
      return 'حصة تمهيدية';
    case 'exercise':
      return 'سلسلة تمارين';
    case 'assignment':
      return 'فرض مراقبة';
    case 'synthesis':
      return 'فرض تأليفي';
    default:
      return 'محتوى تعليمي';
  }
}

export function getEditorialMiniatureSrc(item: { category?: string; type?: string } | null | undefined): string {
  const category = String(item?.category || 'general').toLowerCase();
  const type = String(item?.type || 'lesson').toLowerCase();

  if (category === 'geometry') return geometryThumb;
  if (category === 'stats') return statsThumb;
  if (type === 'assignment' || type === 'synthesis' || type === 'exercise') return examsThumb;
  if (category === 'algebra') return algebraThumb;
  return examsThumb;
}

interface LessonMiniatureProps {
  item: any;
  isLocked: boolean;
  variant?: 'row' | 'card';
  showStatusBadge?: boolean;
  showTypeBadge?: boolean;
  showHoverPrompt?: boolean;
  className?: string;
}

export default function LessonMiniature({
  item,
  isLocked,
  variant = 'row',
  showStatusBadge = true,
  showTypeBadge = true,
  showHoverPrompt = true,
  className,
}: LessonMiniatureProps) {
  const [primaryFailed, setPrimaryFailed] = useState(false);
  const [editorialFailed, setEditorialFailed] = useState(false);

  const safeStoredThumb = sanitizeSafeThumbnailUrl(item?.thumbnailUrl);

  // Defense-in-depth: never extract or render YouTube video IDs on locked items
  const ytId = !isLocked
    ? extractYouTubeVideoId(item?.videoUrls?.[0] || item?.videoUrl)
    : null;

  useEffect(() => {
    setPrimaryFailed(false);
    setEditorialFailed(false);
  }, [item?.id, item?.thumbnailUrl, isLocked, ytId]);

  const titleText = formatContentTitle(item || {});
  const typeLabel = getContentTypeArabicLabel(item?.type);
  const editorialSrc = getEditorialMiniatureSrc(item);
  const unlockedYtSrc = ytId
    ? `https://img.youtube.com/vi/${ytId}/${variant === 'card' ? 'mqdefault' : 'hqdefault'}.jpg`
    : '';
  const primaryRemoteSrc = safeStoredThumb || unlockedYtSrc;
  const usingPrimaryRemote = Boolean(primaryRemoteSrc && !primaryFailed);
  const imgSrc = usingPrimaryRemote ? primaryRemoteSrc : editorialSrc;

  const isExamOrExercise =
    item?.type === 'exercise' || item?.type === 'assignment' || item?.type === 'synthesis';

  const TypeIcon =
    item?.type === 'summer_review'
      ? Sun
      : item?.type === 'introductory_session'
        ? Sparkles
        : item?.type === 'synthesis'
          ? Award
          : item?.hasVideo
            ? Video
            : isExamOrExercise
              ? FileText
              : BookOpen;

  return (
    <div
      className={cn(
        'relative overflow-hidden bg-[#0A0D14] select-none',
        variant === 'card' ? 'aspect-video rounded-xl' : 'aspect-[16/10] rounded-[20px]',
        className
      )}
    >
      {!editorialFailed ? (
        <img
          src={imgSrc}
          alt={titleText}
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => {
            if (usingPrimaryRemote) {
              setPrimaryFailed(true);
            } else {
              setEditorialFailed(true);
            }
          }}
          className={cn(
            'h-full w-full object-cover transition-transform duration-300 ease-out will-change-transform group-hover:scale-105',
            isLocked ? 'opacity-90 brightness-90 saturate-95' : 'opacity-90 group-hover:opacity-100'
          )}
        />
      ) : (
        <div
          className="flex h-full w-full flex-col items-center justify-center gap-2 bg-gradient-to-br from-[#0F172A] via-[#172554] to-[#0A0D14] text-gold-brand/80"
          aria-hidden="true"
        >
          <TypeIcon size={28} strokeWidth={1.6} />
          <span className="text-[0.65rem] font-black tracking-wide text-white/70">{typeLabel}</span>
        </div>
      )}

      {/* Subtle top-to-bottom dark gradient scrim for accessible badge contrast */}
      <div
        className={cn(
          'pointer-events-none absolute inset-0 transition-opacity duration-200',
          isLocked
            ? 'bg-gradient-to-t from-[#0A0D14]/85 via-[#0A0D14]/35 to-[#0A0D14]/20'
            : 'bg-gradient-to-t from-black/65 via-black/15 to-transparent opacity-80 group-hover:opacity-60'
        )}
      />

      {/* Free or Locked indicator badge */}
      {showStatusBadge && item?.isFree && (
        <span
          className={cn(
            'absolute top-2.5 right-2.5 z-10 rounded-lg px-2 py-0.5 font-black shadow-md',
            variant === 'card'
              ? 'bg-emerald-500 text-white text-[0.62rem]'
              : 'bg-gold-brand text-blue-dark text-[0.62rem]'
          )}
        >
          مجاني
        </span>
      )}

      {showStatusBadge && isLocked && !item?.isFree && (
        <span className="absolute top-2.5 left-2.5 z-10 inline-flex items-center gap-1 rounded-lg border border-white/15 bg-[#0A0D14]/80 px-2 py-0.5 text-[0.62rem] font-black text-gold-brand backdrop-blur-sm shadow-md">
          <Lock size={10} />
          <span>مقفل</span>
        </span>
      )}

      {/* Type label tag at bottom-right when requested */}
      {showTypeBadge && (
        <span className="absolute bottom-2.5 right-2.5 z-10 inline-flex items-center gap-1 rounded-md border border-white/10 bg-[#0A0D14]/75 px-2 py-0.5 text-[0.65rem] font-bold text-white/95 backdrop-blur-sm">
          <TypeIcon size={11} className="text-gold-brand shrink-0" />
          <span>{typeLabel}</span>
        </span>
      )}

      {/* Center Action Medallion: Play for unlocked, Engaging Gold Lock for locked */}
      {!isLocked ? (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center opacity-0 transition-all duration-200 group-hover:opacity-100">
          <div className="flex h-11 w-11 items-center justify-center rounded-full bg-white text-blue-dark shadow-xl transition-transform duration-200 scale-90 group-hover:scale-100">
            {ytId || item?.hasVideo ? (
              <Play fill="currentColor" size={16} className="mr-0.5" />
            ) : (
              <PlayCircle size={18} />
            )}
          </div>
        </div>
      ) : (
        <div className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-1.5 px-2">
          <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-gold-brand/45 bg-[#0A0D14]/75 text-gold-brand shadow-xl backdrop-blur-sm transition-all duration-200 group-hover:scale-110 group-hover:border-gold-brand group-hover:bg-gold-brand group-hover:text-blue-dark">
            <Lock size={18} strokeWidth={2.2} />
          </div>
          {showHoverPrompt && (
            <span className="rounded-md bg-[#0A0D14]/80 px-2 py-0.5 text-[0.62rem] font-black text-white/95 opacity-0 transition-opacity duration-200 group-hover:opacity-100">
              اضغط لفتح الدرس
            </span>
          )}
        </div>
      )}
    </div>
  );
}
