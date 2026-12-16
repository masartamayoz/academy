import { Auth, UserCredential, signOut } from 'firebase/auth';

export const SESSION_STORAGE_USER_PREFIX = 'masar_user_data_';
export const SESSION_PENDING_GOOGLE_KEY = 'pendingGoogleUser';

export interface NativeFirebaseAuthUser {
  uid: string;
  email?: string | null;
  displayName?: string | null;
  photoUrl?: string | null;
}

export interface NativeFirebaseAuthSignInResult {
  user: NativeFirebaseAuthUser | null;
  credential?: {
    idToken?: string;
    accessToken?: string;
    serverAuthCode?: string;
    providerId?: string;
  } | null;
}

export interface NativeFirebaseAuthPlugin {
  getCurrentUser?: () => Promise<{ user: NativeFirebaseAuthUser | null }>;
  getIdToken?: (options?: { forceRefresh?: boolean }) => Promise<{ token: string }>;
  signInWithGoogle?: (options?: { useCredentialManager?: boolean }) => Promise<NativeFirebaseAuthSignInResult>;
  signOut?: () => Promise<void>;
}

interface CapacitorGlobalLike {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
  Plugins?: {
    FirebaseAuthentication?: NativeFirebaseAuthPlugin;
  };
}

export type NativeGoogleAuthHandler = (
  plugin: NativeFirebaseAuthPlugin
) => Promise<UserCredential>;

let registeredNativeGoogleHandler: NativeGoogleAuthHandler | null = null;

function getCapacitorGlobal(): CapacitorGlobalLike | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { Capacitor?: CapacitorGlobalLike }).Capacitor;
}

/**
 * Safely detects Capacitor Native Runtime (Android / iOS) without importing
 * any `@capacitor/*` module so the Web bundle remains 100% decoupled.
 */
export function isCapacitorNativePlatform(): boolean {
  if (typeof window === 'undefined') return false;
  const cap = getCapacitorGlobal();
  return Boolean(cap?.isNativePlatform?.()) || window.location.protocol === 'capacitor:';
}

/**
 * Returns the native `@capacitor-firebase/authentication` plugin bridge when running
 * inside Capacitor Android/iOS, or `null` on Web.
 */
export function getNativeFirebaseAuthPlugin(): NativeFirebaseAuthPlugin | null {
  if (!isCapacitorNativePlatform()) return null;
  const cap = getCapacitorGlobal();
  return cap?.Plugins?.FirebaseAuthentication ?? null;
}

/**
 * Stage C readiness check: indicates whether native Google Sign-In handler & plugin
 * are both registered on this runtime.
 */
export function isNativeGoogleSignInHookReady(): boolean {
  const plugin = getNativeFirebaseAuthPlugin();
  return Boolean(registeredNativeGoogleHandler && plugin?.signInWithGoogle);
}

/**
 * Stage C extension point: allows Phase C to plug in the native Android Google Sign-In
 * implementation (exchanging native Google ID token -> Firebase `signInWithCredential`)
 * without altering Web `signInWithPopup` behavior.
 */
export function registerNativeGoogleAuthHandler(
  handler: NativeGoogleAuthHandler | null
): void {
  registeredNativeGoogleHandler = handler;
}

/**
 * Google Sign-In router hook (Stage B prepares the bridge; Stage C activates native Android flow).
 * Always preserves `webSignInFallback` (`signInWithPopup`) on Web.
 */
export async function executeGoogleSignInWithBridge(
  webSignInFallback: () => Promise<UserCredential>
): Promise<UserCredential> {
  if (isCapacitorNativePlatform() && registeredNativeGoogleHandler) {
    const nativePlugin = getNativeFirebaseAuthPlugin();
    if (nativePlugin) {
      return registeredNativeGoogleHandler(nativePlugin);
    }
  }
  return webSignInFallback();
}

/**
 * Reads cached Firestore user profile for a given UID from `localStorage`.
 */
export function readCachedUserProfile(uid: string): Record<string, any> | null {
  if (typeof window === 'undefined' || !uid) return null;
  try {
    const raw = window.localStorage.getItem(`${SESSION_STORAGE_USER_PREFIX}${uid}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Writes cached Firestore user profile scoped strictly to `uid`.
 */
export function writeCachedUserProfile(uid: string, data: Record<string, any>): void {
  if (typeof window === 'undefined' || !uid) return;
  try {
    window.localStorage.setItem(`${SESSION_STORAGE_USER_PREFIX}${uid}`, JSON.stringify(data));
  } catch {
    // Ignore storage quota errors in restricted WebViews
  }
}

/**
 * Removes `pendingGoogleUser` session draft marker.
 */
export function clearPendingGoogleUser(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(SESSION_PENDING_GOOGLE_KEY);
  } catch {
    // Ignore storage access errors
  }
}

/**
 * Clears ONLY session-scoped `localStorage` keys (`masar_user_data_*` and `pendingGoogleUser`).
 * Never calls `localStorage.clear()` and never removes general app settings or unrelated data.
 */
export function clearSessionStorageCaches(storage: Storage | undefined = typeof window !== 'undefined' ? window.localStorage : undefined): string[] {
  if (!storage) return [];
  const keysToRemove: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (!key) continue;
    if (key === SESSION_PENDING_GOOGLE_KEY || key.startsWith(SESSION_STORAGE_USER_PREFIX)) {
      keysToRemove.push(key);
    }
  }
  for (const key of keysToRemove) {
    storage.removeItem(key);
  }
  return keysToRemove;
}

/**
 * Removes cached `masar_user_data_*` entries belonging to any UID other than `activeUid`,
 * preventing stale user data from appearing when switching accounts.
 */
export function clearOtherUserCaches(
  activeUid: string,
  storage: Storage | undefined = typeof window !== 'undefined' ? window.localStorage : undefined
): string[] {
  if (!storage || !activeUid) return [];
  const activeKey = `${SESSION_STORAGE_USER_PREFIX}${activeUid}`;
  const keysToRemove: string[] = [];
  for (let i = 0; i < storage.length; i += 1) {
    const key = storage.key(i);
    if (!key) continue;
    if (key.startsWith(SESSION_STORAGE_USER_PREFIX) && key !== activeKey) {
      keysToRemove.push(key);
    }
  }
  for (const key of keysToRemove) {
    storage.removeItem(key);
  }
  return keysToRemove;
}

/**
 * Unified sign-out across Web & Capacitor Android:
 * 1. Clears session-scoped caches (`masar_user_data_*` and `pendingGoogleUser`).
 * 2. Signs out of Firebase JS SDK (`indexedDBLocalPersistence` / `browserLocalPersistence`).
 * 3. Signs out of Capacitor native FirebaseAuthentication plugin if available (non-blocking).
 */
export async function signOutSession(authInstance?: Auth): Promise<void> {
  clearSessionStorageCaches();

  const targetAuth = authInstance ?? (await import('./firebase')).auth;
  const nativePlugin = getNativeFirebaseAuthPlugin();
  let jsSignOutError: unknown = null;

  try {
    await signOut(targetAuth);
  } catch (err) {
    jsSignOutError = err;
  }

  if (nativePlugin?.signOut) {
    try {
      await nativePlugin.signOut();
    } catch (nativeErr) {
      // Non-blocking if native layer has no active session or google-services.json is pending Stage C
      console.warn('Native FirebaseAuthentication signOut skipped:', nativeErr);
    }
  }

  // Re-ensure session caches are empty after async sign-out settles
  clearSessionStorageCaches();

  if (jsSignOutError) {
    throw jsSignOutError;
  }
}

export function isOfflineBrowserError(err: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return true;
  }
  const code = String((err as { code?: unknown })?.code || '').toLowerCase();
  const msg = String((err as { message?: unknown })?.message || '').toLowerCase();
  return (
    code.includes('unavailable') ||
    code.includes('network-request-failed') ||
    msg.includes('client is offline') ||
    msg.includes('offline') ||
    msg.includes('network error')
  );
}
