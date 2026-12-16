import { User } from 'firebase/auth';
import { httpsCallable } from 'firebase/functions';
import { auth, functions } from './firebase';

export type AppRole = 'student' | 'parent' | 'teacher' | 'admin';

export const TRUSTED_ADMIN_UIDS = new Set(['XaJrcf366oPDaeqJkAFtWSiyuJ03']);
export const TRUSTED_ADMIN_EMAILS = new Set([
  'academy.masartamayoz@gmail.com',
  'masartamayoz@gmail.com',
  'centrekhawarizmi2020@gmail.com',
]);

export function isBootstrappedAdminUser(authUser: User | null | undefined): boolean {
  if (!authUser) return false;
  if (TRUSTED_ADMIN_UIDS.has(authUser.uid)) return true;
  const emailLower = (authUser.email || '').trim().toLowerCase();
  return Boolean(authUser.emailVerified && TRUSTED_ADMIN_EMAILS.has(emailLower));
}

/**
 * Resolves the authoritative user role by inspecting Firebase Auth Custom Claims first,
 * then verified bootstrap admins, then read-protected Firestore userType.
 * Never promotes a user in Firestore from the client.
 */
export async function resolveUserRole(
  authUser: User | null | undefined,
  userData?: { userType?: string } | null
): Promise<AppRole> {
  if (!authUser) return 'student';

  try {
    const tokenResult = await authUser.getIdTokenResult();
    const claimRole = tokenResult.claims?.role;
    if (tokenResult.claims?.admin === true || claimRole === 'admin') {
      return 'admin';
    }
    if (claimRole === 'teacher' || claimRole === 'parent' || claimRole === 'student') {
      return claimRole;
    }
  } catch (err) {
    console.warn('Could not read ID token claims:', err);
  }

  if (isBootstrappedAdminUser(authUser)) {
    return 'admin';
  }

  const docRole = userData?.userType;
  if (docRole === 'admin' || docRole === 'teacher' || docRole === 'parent' || docRole === 'student') {
    return docRole;
  }

  return 'student';
}

const inFlightClaimsSync = new Map<string, Promise<void>>();

/**
 * Best-effort server-side Custom Claims synchronization for logged-in users.
 * Refreshes the ID token if claims were updated so Firestore rules see them immediately.
 */
export function syncCustomClaimsSilently(authUser: User | null | undefined): Promise<void> {
  const targetUid = authUser?.uid;
  if (!authUser || !targetUid) return Promise.resolve();
  if (auth.currentUser?.uid !== targetUid) return Promise.resolve();

  const existing = inFlightClaimsSync.get(targetUid);
  if (existing) {
    return existing;
  }

  let settled = false;
  let syncPromise: Promise<void> | null = null;
  syncPromise = (async () => {
    try {
      if (auth.currentUser?.uid !== targetUid) return;
      const tokenResult = await authUser.getIdTokenResult();
      if (auth.currentUser?.uid !== targetUid) return;
      if (tokenResult.claims?.role) {
        return;
      }
      const syncFn = httpsCallable(functions, 'syncMyAuthClaims');
      await syncFn();
      if (auth.currentUser?.uid !== targetUid) return;
      await authUser.getIdToken(true);
    } catch {
      // Non-blocking if Cloud Functions are not deployed yet in dev environment
    } finally {
      settled = true;
      if (syncPromise && inFlightClaimsSync.get(targetUid) === syncPromise) {
        inFlightClaimsSync.delete(targetUid);
      }
    }
  })();

  if (!settled) {
    inFlightClaimsSync.set(targetUid, syncPromise);
  }
  return syncPromise;
}
