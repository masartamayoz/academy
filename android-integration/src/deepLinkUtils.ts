const CUSTOM_ANDROID_SCHEME = 'com.masartamayoz.academy:';

/**
 * Extracts a safe internal React Router path (pathname + search + hash) from either:
 * - HTTPS/HTTP URLs (e.g. https://masartamayoz.com/courses?level=7 -> /courses?level=7)
 * - Custom Android URL scheme (e.g. com.masartamayoz.academy://dashboard?tab=wallet -> /dashboard?tab=wallet)
 *
 * Returns `null` for unsupported protocols (e.g. `javascript:`) or malformed URLs.
 */
export function resolveDeepLinkPath(rawUrl: string): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed);

    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      const normalizedPath = `/${(parsed.pathname || '/').replace(/^\/+/, '')}`;
      return `${normalizedPath}${parsed.search}${parsed.hash}`;
    }

    if (parsed.protocol === CUSTOM_ANDROID_SCHEME) {
      const hostPart = parsed.host ? parsed.host.replace(/^\/+|\/+$/g, '') : '';
      const pathPart = parsed.pathname ? parsed.pathname.replace(/^\/+/, '') : '';
      const combined = [hostPart, pathPart].filter(Boolean).join('/');
      const normalizedPath = combined ? `/${combined}` : '/';
      return `${normalizedPath}${parsed.search}${parsed.hash}`;
    }

    return null;
  } catch {
    return null;
  }
}
