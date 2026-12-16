import { useState } from 'react';
import masarLogo from '@/src/assets/masar-logo.png';
import { cn } from '@/src/lib/utils';

interface BrandLogoProps {
  className?: string;
  imgClassName?: string;
  alt?: string;
  onDarkSurface?: boolean;
}

/**
 * Official Masar Tamayoz logo wrapper using the bundled cropped brand asset.
 * Preserves aspect ratio (object-contain) and guarantees high contrast on dark surfaces
 * without hiding the container into a blank white box if loading ever fails.
 */
export default function BrandLogo({
  className,
  imgClassName,
  alt = 'أكاديمية مسار التميز',
  onDarkSurface = true,
}: BrandLogoProps) {
  const [failed, setFailed] = useState(false);

  return (
    <div
      className={cn(
        'flex items-center justify-center overflow-hidden shrink-0',
        onDarkSurface
          ? 'bg-white/95 ring-1 ring-white/25 shadow-sm'
          : 'bg-white ring-1 ring-gray-100',
        className
      )}
    >
      {!failed ? (
        <img
          src={masarLogo}
          alt={alt}
          loading="eager"
          decoding="async"
          className={cn('h-full w-full object-contain select-none', imgClassName)}
          onError={() => setFailed(true)}
        />
      ) : (
        <span className="text-xs font-black text-blue-brand select-none">م ت</span>
      )}
    </div>
  );
}
