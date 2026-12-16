/**
 * Pure policy check for receipt upload fallback behavior (Node/test-safe).
 * Unsigned fallback is strictly disabled in production builds and only permitted
 * in local development when explicitly opted in via VITE_ALLOW_UNSIGNED_RECEIPT_FALLBACK=true.
 */
export function isUnsignedReceiptFallbackEnabled(
  env?: { DEV?: boolean; VITE_ALLOW_UNSIGNED_RECEIPT_FALLBACK?: string }
): boolean {
  const resolved =
    env ??
    (typeof import.meta !== 'undefined' && (import.meta as { env?: Record<string, unknown> }).env
      ? ((import.meta as { env?: { DEV?: boolean; VITE_ALLOW_UNSIGNED_RECEIPT_FALLBACK?: string } }).env)
      : {});
  return Boolean(resolved?.DEV && resolved?.VITE_ALLOW_UNSIGNED_RECEIPT_FALLBACK === 'true');
}
