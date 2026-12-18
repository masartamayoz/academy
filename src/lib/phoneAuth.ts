import {
  Auth,
  EmailAuthProvider,
  User,
  UserCredential,
  reauthenticateWithCredential,
  signInWithCustomToken,
  signInWithEmailAndPassword,
  updatePassword,
} from 'firebase/auth';
import {
  Firestore,
  collection,
  getDocs,
  limit,
  query,
  where,
} from 'firebase/firestore';
import { Functions, httpsCallable } from 'firebase/functions';
import {
  PHONE_AUTH_CAPABILITIES,
  buildClientPhoneVariants,
  buildPhoneAuthEmailCandidates,
  isInternalAuthEmailAddress,
  normalizePhoneClient,
} from './phoneUtils';

export function isCloudFunctionUnavailableError(err: unknown): boolean {
  const fnCode = String((err as { code?: unknown })?.code || '').toLowerCase();
  const fnMsg = String((err as { message?: unknown })?.message || '').toLowerCase();
  return (
    fnCode === 'functions/internal' ||
    fnCode === 'functions/unavailable' ||
    fnCode === 'functions/not-found' ||
    fnCode === 'functions/unimplemented' ||
    fnMsg === 'internal' ||
    fnMsg.includes('failed to fetch') ||
    fnMsg.includes('network')
  );
}

export type PhoneLoginStrategy =
  | 'express_api'
  | 'cloud_function'
  | 'firestore_phone_lookup'
  | 'direct_phone_auth';

export interface PhonePasswordLoginResult {
  user: User;
  strategy: PhoneLoginStrategy;
  requiresPasswordUpgrade: boolean;
}

export interface FutureOtpAuthHooks {
  verifyPhoneOtp?: (phone: string, code: string) => Promise<void>;
  resetPasswordWithPhoneOtp?: (phone: string, code: string, newPassword: string) => Promise<void>;
}

const CREDENTIAL_RETRYABLE_CODES = new Set([
  'auth/user-not-found',
  'auth/wrong-password',
  'auth/invalid-credential',
  'auth/invalid-login-credentials',
  'auth/invalid-email',
]);

function createCodedAuthError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

function isCapacitorNativeRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  const cap = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
  return Boolean(cap?.isNativePlatform?.()) || window.location.protocol === 'capacitor:';
}

export function resolvePhoneLoginEndpoint(
  apiBaseUrl?: string,
  useExpressPhoneAuthFlag?: string
): string | null {
  const expressOptIn =
    String(useExpressPhoneAuthFlag ?? import.meta.env?.VITE_USE_EXPRESS_PHONE_AUTH ?? '').trim() === 'true';
  if (!expressOptIn) {
    return null;
  }
  const cleanBase = String(apiBaseUrl ?? import.meta.env?.VITE_API_BASE_URL ?? '').trim();
  if (cleanBase) {
    return `${cleanBase.replace(/\/+$/, '')}/api/auth/phone-login`;
  }
  if (isCapacitorNativeRuntime()) {
    return null;
  }
  return '/api/auth/phone-login';
}

function buildLegacyInternalPasswordCandidates(params: {
  userPassword: string;
  emails: string[];
  canonicalPhone: string;
  countryDialCode: string;
}): string[] {
  const { userPassword, emails, canonicalPhone, countryDialCode } = params;
  const candidates = new Set<string>();

  if (userPassword.length >= 6) {
    candidates.add(userPassword);
  }

  const phoneKey = canonicalPhone.replace(/[^\d]/g, '');
  const dialDigits = String(countryDialCode || '+216').replace(/[^\d]/g, '') || '216';
  const localDigits =
    phoneKey.startsWith(dialDigits) && phoneKey.length > dialDigits.length
      ? phoneKey.slice(dialDigits.length)
      : '';

  for (const em of emails) {
    const lower = em.trim().toLowerCase();
    if (lower.endsWith('@phone.masartamayoz.com')) {
      const prefixDigits = lower.split('@')[0].replace(/[^\d]/g, '');
      if (prefixDigits) {
        candidates.add(`phone_auth_${prefixDigits}_secure_pwd_2026`);
      }
    }
  }

  if (localDigits) {
    candidates.add(`phone_auth_${localDigits}_secure_pwd_2026`);
  }
  if (phoneKey) {
    candidates.add(`phone_auth_${phoneKey}_secure_pwd_2026`);
  }

  return Array.from(candidates);
}

/**
 * Pure candidate-attempt runner (injectable for unit tests) that tries each
 * derived phone auth email via signInWithEmailAndPassword and stops early on
 * rate-limit, network, or disabled-account errors.
 */
export async function attemptDirectPhoneAuthCandidates(params: {
  candidates: string[];
  password: string;
  signInEmailFn: (email: string, password: string) => Promise<UserCredential>;
}): Promise<UserCredential | null> {
  const { candidates, password, signInEmailFn } = params;

  for (const candidateEmail of candidates) {
    try {
      return await signInEmailFn(candidateEmail, password);
    } catch (err: unknown) {
      const code = String((err as { code?: unknown })?.code || '').toLowerCase();
      if (CREDENTIAL_RETRYABLE_CODES.has(code)) {
        continue;
      }
      throw err;
    }
  }

  return null;
}

export interface MatchedPhoneUserRecord {
  email?: unknown;
  password?: unknown;
  phone?: unknown;
}

/**
 * Queries Firestore `users` by normalized phone variants (compatible with
 * Auth_43c354f5.tsx and published Firestore rules) and signs into Firebase Auth
 * for personal-email accounts, legacy @phone.masartamayoz.com accounts, and
 * duplicate-phone records.
 */
export async function attemptFirestorePhoneUsersLookup(params: {
  phone: string;
  countryDialCode: string;
  canonicalPhone: string;
  password: string;
  fetchMatchingUsersFn: (variants: string[]) => Promise<MatchedPhoneUserRecord[]>;
  signInEmailFn: (email: string, password: string) => Promise<UserCredential>;
}): Promise<{
  credential: UserCredential | null;
  foundAnyAccount: boolean;
  foundPersonalEmailAccount: boolean;
  foundAccountNeedingServerLookup: boolean;
  permissionDenied: boolean;
}> {
  const {
    phone,
    countryDialCode,
    canonicalPhone,
    password,
    fetchMatchingUsersFn,
    signInEmailFn,
  } = params;

  const variants = buildClientPhoneVariants(phone, countryDialCode);
  if (variants.length === 0) {
    return {
      credential: null,
      foundAnyAccount: false,
      foundPersonalEmailAccount: false,
      foundAccountNeedingServerLookup: false,
      permissionDenied: false,
    };
  }

  let matchedDocs: MatchedPhoneUserRecord[] = [];
  try {
    matchedDocs = await fetchMatchingUsersFn(variants);
  } catch (err: unknown) {
    const code = String((err as { code?: unknown })?.code || '').toLowerCase();
    const msg = String((err as { message?: unknown })?.message || '').toLowerCase();
    if (
      code.includes('permission-denied') ||
      msg.includes('missing or insufficient permissions')
    ) {
      return {
        credential: null,
        foundAnyAccount: false,
        foundPersonalEmailAccount: false,
        foundAccountNeedingServerLookup: false,
        permissionDenied: true,
      };
    }
    throw err;
  }

  if (matchedDocs.length === 0) {
    return {
      credential: null,
      foundAnyAccount: false,
      foundPersonalEmailAccount: false,
      foundAccountNeedingServerLookup: false,
      permissionDenied: false,
    };
  }

  const derivedEmails = buildPhoneAuthEmailCandidates(phone, countryDialCode);
  let foundPersonalEmailAccount = false;
  let foundAccountNeedingServerLookup = false;

  for (const userData of matchedDocs) {
    const retrievedEmail =
      typeof userData.email === 'string' ? userData.email.trim() : '';
    if (retrievedEmail && !isInternalAuthEmailAddress(retrievedEmail)) {
      foundPersonalEmailAccount = true;
    }

    const storedPassword =
      typeof userData.password === 'string' && userData.password.length > 0
        ? userData.password
        : null;

    if (storedPassword !== null) {
      if (storedPassword !== password) {
        continue;
      }

      const emailCandidates = Array.from(
        new Set([retrievedEmail, ...derivedEmails].filter(Boolean))
      );
      const passwordCandidates = buildLegacyInternalPasswordCandidates({
        userPassword: password,
        emails: emailCandidates,
        canonicalPhone,
        countryDialCode,
      });

      for (const emailCand of emailCandidates) {
        for (const pwdCand of passwordCandidates) {
          try {
            const cred = await signInEmailFn(emailCand, pwdCand);
            return {
              credential: cred,
              foundAnyAccount: true,
              foundPersonalEmailAccount,
              foundAccountNeedingServerLookup: false,
              permissionDenied: false,
            };
          } catch (err: unknown) {
            const code = String((err as { code?: unknown })?.code || '').toLowerCase();
            if (CREDENTIAL_RETRYABLE_CODES.has(code)) {
              continue;
            }
            throw err;
          }
        }
      }
      foundAccountNeedingServerLookup = true;
      continue;
    }

    if (retrievedEmail) {
      const isLegacySynthetic = retrievedEmail
        .toLowerCase()
        .endsWith('@phone.masartamayoz.com');
      if (isLegacySynthetic && password.startsWith('phone_auth_')) {
        continue;
      }

      try {
        const cred = await signInEmailFn(retrievedEmail, password);
        return {
          credential: cred,
          foundAnyAccount: true,
          foundPersonalEmailAccount,
          foundAccountNeedingServerLookup: false,
          permissionDenied: false,
        };
      } catch (err: unknown) {
        const code = String((err as { code?: unknown })?.code || '').toLowerCase();
        if (!CREDENTIAL_RETRYABLE_CODES.has(code)) {
          throw err;
        }
      }
    } else {
      foundAccountNeedingServerLookup = true;
    }
  }

  return {
    credential: null,
    foundAnyAccount: true,
    foundPersonalEmailAccount,
    foundAccountNeedingServerLookup,
    permissionDenied: false,
  };
}

/**
 * Orchestrates phone + password authentication:
 * 1. When VITE_USE_CLOUD_FUNCTIONS === 'true', prefers `phonePasswordLogin`.
 * 2. Resolves phone -> account in Firestore `users` (matching Auth_43c354f5.tsx and
 *    published rules) for personal-email and legacy @phone.masartamayoz.com accounts.
 * 3. Falls back to direct Auth candidate emails and `phonePasswordLogin` when available.
 */
export async function authenticateWithPhoneAndPassword(params: {
  auth: Auth;
  db?: Firestore;
  functions: Functions;
  phone: string;
  countryDialCode: string;
  password: string;
  useCloudFunctionsFlag?: string;
  useExpressPhoneAuthFlag?: string;
  apiBaseUrl?: string;
  fetchFn?: typeof fetch;
  signInWithEmailAndPasswordFn?: (email: string, password: string) => Promise<UserCredential>;
  signInWithCustomTokenFn?: (token: string) => Promise<UserCredential>;
  onRequiresPasswordUpgrade?: () => void;
}): Promise<PhonePasswordLoginResult> {
  if (!PHONE_AUTH_CAPABILITIES.passwordLoginEnabled) {
    throw createCodedAuthError(
      'phone-auth/disabled',
      'تسجيل الدخول برقم الهاتف غير مفعّل حالياً.'
    );
  }

  const {
    auth,
    db,
    functions,
    phone,
    countryDialCode,
    password,
    useCloudFunctionsFlag = import.meta.env?.VITE_USE_CLOUD_FUNCTIONS,
    useExpressPhoneAuthFlag = import.meta.env?.VITE_USE_EXPRESS_PHONE_AUTH,
    apiBaseUrl,
    fetchFn = globalThis.fetch,
    signInWithEmailAndPasswordFn = (email: string, pwd: string) =>
      signInWithEmailAndPassword(auth, email, pwd),
    signInWithCustomTokenFn = (token: string) => signInWithCustomToken(auth, token),
    onRequiresPasswordUpgrade,
  } = params;

  const canonicalPhone = normalizePhoneClient(phone, countryDialCode);
  if (!canonicalPhone) {
    throw createCodedAuthError(
      'phone-auth/invalid-phone',
      'يرجى إدخال رقم هاتف صحيح.'
    );
  }

  const candidates = buildPhoneAuthEmailCandidates(phone, countryDialCode);
  const preferCloudFunctions = String(useCloudFunctionsFlag ?? '').trim() === 'true';
  const cloudFunctionsDisabled = !preferCloudFunctions;
  let cloudFunctionAttempted = false;
  let cloudFunctionUnavailable = false;
  let expressEndpointAttempted = false;
  let expressEndpointUnavailable = false;
  let expressServerFailure = false;

  const tryExpressEndpoint = async (): Promise<PhonePasswordLoginResult | null> => {
    const endpoint = resolvePhoneLoginEndpoint(apiBaseUrl, useExpressPhoneAuthFlag);
    if (!endpoint) {
      expressEndpointUnavailable = true;
      return null;
    }
    expressEndpointAttempted = true;

    try {
      const response = await fetchFn(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone,
          countryDialCode,
          password,
        }),
      });

      const contentType = String(response.headers.get('content-type') || '').toLowerCase();
      if (!contentType.includes('application/json')) {
        expressEndpointUnavailable = true;
        return null;
      }

      const payload = (await response.json().catch(() => null)) as {
        customToken?: string;
        requiresPasswordUpgrade?: boolean;
        error?: string;
        code?: string;
      } | null;

      if (!payload) {
        expressEndpointUnavailable = true;
        return null;
      }

      if (response.status === 401 || payload.code === 'unauthenticated') {
        throw createCodedAuthError(
          'phone-auth/invalid-credentials',
          payload.error || 'رقم الهاتف أو كلمة المرور غير صحيحة'
        );
      }

      if (response.status === 429 || payload.code === 'resource-exhausted') {
        throw createCodedAuthError(
          'functions/resource-exhausted',
          payload.error || 'تم تجاوز الحد المسموح من المحاولات.'
        );
      }

      if (response.status === 400 || payload.code === 'invalid-argument') {
        throw createCodedAuthError(
          'functions/invalid-argument',
          payload.error || 'يرجى التحقق من صحة البيانات المدخلة.'
        );
      }

      if (response.status === 403 || payload.code === 'permission-denied') {
        throw createCodedAuthError(
          'functions/permission-denied',
          payload.error || 'ليس لديك صلاحية تنفيذ هذه العملية.'
        );
      }

      if (
        response.status === 502 ||
        response.status === 503 ||
        response.status === 504 ||
        payload.code === 'server/firebase-admin-unavailable' ||
        payload.code === 'unavailable'
      ) {
        expressEndpointUnavailable = true;
        expressServerFailure = true;
        return null;
      }

      if (response.status === 500 || payload.code === 'internal') {
        throw createCodedAuthError(
          'functions/internal',
          payload.error || 'حدث خطأ داخلي في الخادم.'
        );
      }

      if (!response.ok) {
        if (response.status >= 500) {
          throw createCodedAuthError(
            'functions/internal',
            payload.error || 'حدث خطأ داخلي في الخادم.'
          );
        }
        expressEndpointUnavailable = true;
        return null;
      }

      if (!payload.customToken) {
        throw createCodedAuthError(
          'phone-auth/invalid-credentials',
          'رقم الهاتف أو كلمة المرور غير صحيحة'
        );
      }

      const requiresPasswordUpgrade = Boolean(payload.requiresPasswordUpgrade);
      if (requiresPasswordUpgrade && onRequiresPasswordUpgrade) {
        onRequiresPasswordUpgrade();
      }

      const cred = await signInWithCustomTokenFn(payload.customToken);
      return {
        user: cred.user,
        strategy: 'express_api',
        requiresPasswordUpgrade,
      };
    } catch (err: unknown) {
      const errCode = String((err as { code?: unknown })?.code || '');
      if (
        errCode === 'phone-auth/invalid-credentials' ||
        errCode === 'functions/resource-exhausted' ||
        errCode === 'functions/invalid-argument' ||
        errCode === 'functions/permission-denied' ||
        errCode === 'functions/internal' ||
        errCode.startsWith('auth/')
      ) {
        throw err;
      }
      expressEndpointUnavailable = true;
      expressServerFailure = true;
      return null;
    }
  };

  const tryCloudFunction = async (): Promise<PhonePasswordLoginResult | null> => {
    cloudFunctionAttempted = true;
    try {
      const phoneLoginFn = httpsCallable<
        { phone: string; countryDialCode: string; password: string },
        {
          customToken: string;
          migrated?: boolean;
          requiresPasswordUpgrade?: boolean;
          role?: string;
        }
      >(functions, 'phonePasswordLogin');

      const result = await phoneLoginFn({
        phone,
        countryDialCode,
        password,
      });

      if (!result.data?.customToken) {
        throw createCodedAuthError(
          'phone-auth/invalid-credentials',
          'رقم الهاتف أو كلمة المرور غير صحيحة'
        );
      }

      const requiresPasswordUpgrade = Boolean(result.data.requiresPasswordUpgrade);
      if (requiresPasswordUpgrade && onRequiresPasswordUpgrade) {
        onRequiresPasswordUpgrade();
      }

      const cred = await signInWithCustomToken(auth, result.data.customToken);
      return {
        user: cred.user,
        strategy: 'cloud_function',
        requiresPasswordUpgrade,
      };
    } catch (fnErr: unknown) {
      if (isCloudFunctionUnavailableError(fnErr)) {
        cloudFunctionUnavailable = true;
        return null;
      }
      throw fnErr;
    }
  };

  const tryDirectAuth = async (): Promise<PhonePasswordLoginResult | null> => {
    const cred = await attemptDirectPhoneAuthCandidates({
      candidates,
      password,
      signInEmailFn: signInWithEmailAndPasswordFn,
    });
    if (!cred) return null;
    return {
      user: cred.user,
      strategy: 'direct_phone_auth',
      requiresPasswordUpgrade: false,
    };
  };

  if (preferCloudFunctions) {
    const cfResult = await tryCloudFunction();
    if (cfResult) return cfResult;
  }

  let firestoreLookupState: {
    foundAnyAccount: boolean;
    foundPersonalEmailAccount: boolean;
    foundAccountNeedingServerLookup: boolean;
    permissionDenied: boolean;
  } = {
    foundAnyAccount: false,
    foundPersonalEmailAccount: false,
    foundAccountNeedingServerLookup: false,
    permissionDenied: false,
  };

  if (db) {
    const lookupRes = await attemptFirestorePhoneUsersLookup({
      phone,
      countryDialCode,
      canonicalPhone,
      password,
      fetchMatchingUsersFn: async (variants) => {
        const usersQuery = query(
          collection(db, 'users'),
          where('phone', 'in', variants),
          limit(5)
        );
        const snap = await getDocs(usersQuery);
        return snap.docs.map((d) => (d.data() || {}) as MatchedPhoneUserRecord);
      },
      signInEmailFn: signInWithEmailAndPasswordFn,
    });

    firestoreLookupState = {
      foundAnyAccount: lookupRes.foundAnyAccount,
      foundPersonalEmailAccount: lookupRes.foundPersonalEmailAccount,
      foundAccountNeedingServerLookup: lookupRes.foundAccountNeedingServerLookup,
      permissionDenied: lookupRes.permissionDenied,
    };

    if (lookupRes.credential) {
      return {
        user: lookupRes.credential.user,
        strategy: 'firestore_phone_lookup',
        requiresPasswordUpgrade: false,
      };
    }
  }

  const directResult = await tryDirectAuth();
  if (directResult) return directResult;

  // Prefer Express /api/auth/phone-login (works on Firebase Spark without Blaze/Cloud Functions)
  // when Firestore lookup was denied, db wasn't supplied, or the matched user doc needs server lookup
  const needsServerAuth =
    firestoreLookupState.permissionDenied ||
    !db ||
    firestoreLookupState.foundAccountNeedingServerLookup;

  if (needsServerAuth && !expressEndpointAttempted) {
    const expressResult = await tryExpressEndpoint();
    if (expressResult) return expressResult;
  }

  // Optional fallback to Cloud Function if Express endpoint is unavailable and Cloud Functions are not disabled
  if (needsServerAuth && !cloudFunctionsDisabled && !cloudFunctionAttempted) {
    const cfResult = await tryCloudFunction();
    if (cfResult) return cfResult;
  }

  if (
    (firestoreLookupState.permissionDenied || expressServerFailure) &&
    expressEndpointUnavailable &&
    (cloudFunctionUnavailable || cloudFunctionsDisabled)
  ) {
    throw createCodedAuthError(
      'phone-auth/server-unavailable',
      'تعذّر تسجيل الدخول برقم الهاتف لهذا الحساب حالياً. إذا كان حسابك مرتبطاً ببريد إلكتروني، يرجى تسجيل الدخول بالبريد الإلكتروني أو بحساب Google.'
    );
  }

  throw createCodedAuthError(
    'phone-auth/invalid-credentials',
    'رقم الهاتف أو كلمة المرور غير صحيحة'
  );
}

export function validatePasswordChangeInputs(params: {
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
  userPhone?: string;
}): string | null {
  const { currentPassword, newPassword, confirmPassword, userPhone = '' } = params;

  if (!currentPassword) {
    return 'يرجى إدخال كلمة المرور الحالية.';
  }
  if (!newPassword) {
    return 'يرجى إدخال كلمة المرور الجديدة.';
  }
  if (newPassword.length < 6) {
    return 'كلمة المرور الجديدة يجب أن تكون 6 أحرف على الأقل.';
  }
  if (newPassword.length > 128) {
    return 'كلمة المرور الجديدة طويلة جداً.';
  }
  if (/^(.)\1+$/.test(newPassword)) {
    return 'كلمة المرور الجديدة ضعيفة جداً، يرجى اختيار كلمة مرور أقوى.';
  }
  if (newPassword !== confirmPassword) {
    return 'كلمتا المرور الجديدتان غير متطابقتين.';
  }
  if (newPassword === currentPassword) {
    return 'يجب أن تكون كلمة المرور الجديدة مختلفة عن كلمة المرور الحالية.';
  }

  const canonical = normalizePhoneClient(userPhone, '+216');
  const phoneDigits = canonical ? canonical.replace(/[^\d]/g, '') : userPhone.replace(/[^\d]/g, '');
  const localDigits =
    phoneDigits.startsWith('216') && phoneDigits.length === 11 ? phoneDigits.slice(3) : '';
  if ((phoneDigits && newPassword === phoneDigits) || (localDigits && newPassword === localDigits)) {
    return 'لا يمكن استخدام رقم الهاتف ككلمة مرور.';
  }

  return null;
}

export async function reauthenticateAndChangePassword(params: {
  user: User;
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
  legacyFirestorePassword?: string | null;
  userPhone?: string;
  reauthWithPasswordFn?: (email: string, password: string) => Promise<unknown>;
  updatePasswordFn?: (newPassword: string) => Promise<void>;
  cleanupLegacyPasswordFieldFn?: () => Promise<void>;
}): Promise<{ cleanedLegacyPasswordField: boolean }> {
  const {
    user,
    currentPassword,
    newPassword,
    confirmPassword,
    legacyFirestorePassword = null,
    userPhone = '',
    reauthWithPasswordFn = (email, pwd) =>
      reauthenticateWithCredential(user, EmailAuthProvider.credential(email, pwd)),
    updatePasswordFn = (pwd) => updatePassword(user, pwd),
    cleanupLegacyPasswordFieldFn,
  } = params;

  const validationError = validatePasswordChangeInputs({
    currentPassword,
    newPassword,
    confirmPassword,
    userPhone,
  });
  if (validationError) {
    throw createCodedAuthError('password-change/invalid-input', validationError);
  }

  const email = typeof user.email === 'string' ? user.email.trim() : '';
  if (!email) {
    throw createCodedAuthError(
      'password-change/unsupported',
      'لا يدعم هذا الحساب تغيير كلمة المرور محلياً.'
    );
  }

  let reauthenticated = false;
  let lastReauthErr: unknown = null;

  try {
    await reauthWithPasswordFn(email, currentPassword);
    reauthenticated = true;
  } catch (err: unknown) {
    lastReauthErr = err;
    const code = String((err as { code?: unknown })?.code || '').toLowerCase();
    const isLegacySyntheticEmail = email.toLowerCase().endsWith('@phone.masartamayoz.com');
    const hasMatchingLegacyFirestorePwd =
      typeof legacyFirestorePassword === 'string' &&
      legacyFirestorePassword.length > 0 &&
      legacyFirestorePassword === currentPassword;

    if (
      CREDENTIAL_RETRYABLE_CODES.has(code) &&
      isLegacySyntheticEmail &&
      hasMatchingLegacyFirestorePwd
    ) {
      const canonicalPhone = normalizePhoneClient(userPhone, '+216');
      const legacyAuthCandidates = buildLegacyInternalPasswordCandidates({
        userPassword: currentPassword,
        emails: [email],
        canonicalPhone,
        countryDialCode: '+216',
      }).filter((cand) => cand !== currentPassword);

      for (const legacyPwd of legacyAuthCandidates) {
        try {
          await reauthWithPasswordFn(email, legacyPwd);
          reauthenticated = true;
          break;
        } catch (legacyErr: unknown) {
          lastReauthErr = legacyErr;
          const legacyCode = String(
            (legacyErr as { code?: unknown })?.code || ''
          ).toLowerCase();
          if (!CREDENTIAL_RETRYABLE_CODES.has(legacyCode)) {
            throw legacyErr;
          }
        }
      }
    } else if (!CREDENTIAL_RETRYABLE_CODES.has(code)) {
      throw err;
    }
  }

  if (!reauthenticated) {
    if (lastReauthErr) {
      throw lastReauthErr;
    }
    throw createCodedAuthError(
      'auth/wrong-password',
      'كلمة المرور الحالية غير صحيحة.'
    );
  }

  await updatePasswordFn(newPassword);

  let cleanedLegacyPasswordField = false;
  if (
    typeof legacyFirestorePassword === 'string' &&
    legacyFirestorePassword.length > 0 &&
    typeof cleanupLegacyPasswordFieldFn === 'function'
  ) {
    try {
      await cleanupLegacyPasswordFieldFn();
      cleanedLegacyPasswordField = true;
    } catch {
      // Non-fatal if locked-down rules restrict client removal of legacy password field
    }
  }

  return { cleanedLegacyPasswordField };
}

export interface AccountConflictUserRecord {
  id?: string;
  uid?: string;
  email?: unknown;
  phone?: unknown;
  phoneKey?: unknown;
}

export interface AccountConflictResult {
  emailExists: boolean;
  phoneExists: boolean;
  errorMessage: string | null;
}

export function buildAccountConflictErrorMessage(
  emailExists: boolean,
  phoneExists: boolean
): string | null {
  if (emailExists && phoneExists) {
    return 'البريد الإلكتروني ورقم الهاتف مسجّلان مسبقاً لحساب آخر. يجب استعمال بريد إلكتروني ورقم هاتف واحد لكل حساب، يرجى تسجيل الدخول أو استخدام بيانات أخرى.';
  }
  if (phoneExists) {
    return 'رقم الهاتف مسجّل مسبقاً لحساب آخر. يجب استعمال رقم هاتف واحد لكل حساب، يرجى تسجيل الدخول أو استخدام رقم هاتف آخر.';
  }
  if (emailExists) {
    return 'البريد الإلكتروني مسجّل مسبقاً لحساب آخر. يجب استعمال بريد إلكتروني واحد لكل حساب، يرجى تسجيل الدخول أو استخدام بريد إلكتروني آخر.';
  }
  return null;
}

/**
 * Checks whether an email address and/or phone number is already associated with
 * another account in memory or Firestore `users` (bounded with `limit(5)` to stay
 * compliant with Spark-tier security rules).
 */
export async function findAccountUniquenessConflicts(params: {
  db?: Firestore | null;
  email?: string;
  phone?: string;
  countryDialCode?: string;
  excludeUid?: string;
  inMemoryUsers?: AccountConflictUserRecord[];
  fetchIdsByEmailFn?: (emailVariants: string[]) => Promise<string[]>;
  fetchIdsByPhoneFn?: (phoneVariants: string[]) => Promise<string[]>;
}): Promise<AccountConflictResult> {
  const {
    db = null,
    email = '',
    phone = '',
    countryDialCode = '+216',
    excludeUid = '',
    inMemoryUsers = [],
    fetchIdsByEmailFn,
    fetchIdsByPhoneFn,
  } = params;

  const trimmedEmail = String(email || '').trim();
  const emailLower = trimmedEmail.toLowerCase();
  const shouldCheckEmail = Boolean(trimmedEmail && !isInternalAuthEmailAddress(trimmedEmail));
  const emailVariants = shouldCheckEmail
    ? Array.from(new Set([trimmedEmail, emailLower]))
    : [];

  const rawPhone = String(phone || '').trim();
  const canonicalPhone = rawPhone ? normalizePhoneClient(rawPhone, countryDialCode) : '';
  const phoneVariants = rawPhone ? buildClientPhoneVariants(rawPhone, countryDialCode) : [];
  const phoneDigits = canonicalPhone
    ? canonicalPhone.replace(/[^\d]/g, '')
    : rawPhone.replace(/[^\d]/g, '');

  let emailExists = false;
  let phoneExists = false;

  for (const u of inMemoryUsers) {
    const docId = String(u.id || u.uid || '');
    if (excludeUid && docId === excludeUid) continue;

    if (shouldCheckEmail && !emailExists) {
      const uEmail = typeof u.email === 'string' ? u.email.trim().toLowerCase() : '';
      if (uEmail && uEmail === emailLower) {
        emailExists = true;
      }
    }

    if (rawPhone && !phoneExists) {
      const uPhoneRaw = typeof u.phone === 'string' ? u.phone.trim() : '';
      const uPhoneCanonical = uPhoneRaw ? normalizePhoneClient(uPhoneRaw, countryDialCode) : '';
      const uPhoneKey =
        typeof u.phoneKey === 'string' && u.phoneKey.trim()
          ? u.phoneKey.trim()
          : uPhoneCanonical.replace(/[^\d]/g, '');

      if (
        (canonicalPhone && uPhoneCanonical === canonicalPhone) ||
        (phoneDigits && uPhoneKey && uPhoneKey === phoneDigits) ||
        (uPhoneRaw && phoneVariants.includes(uPhoneRaw))
      ) {
        phoneExists = true;
      }
    }

    if ((!shouldCheckEmail || emailExists) && (!rawPhone || phoneExists)) {
      break;
    }
  }

  const runEmailLookup = async (): Promise<boolean> => {
    if (!shouldCheckEmail || emailExists) return emailExists;
    const lookupFn =
      fetchIdsByEmailFn ||
      (db
        ? async (variants: string[]) => {
            const snap = await getDocs(
              query(collection(db, 'users'), where('email', 'in', variants), limit(5))
            );
            return snap.docs.map((d) => d.id);
          }
        : null);
    if (!lookupFn) return false;
    try {
      const ids = await lookupFn(emailVariants);
      return ids.some((id) => !excludeUid || id !== excludeUid);
    } catch (err: unknown) {
      const code = String((err as { code?: unknown })?.code || '').toLowerCase();
      const msg = String((err as { message?: unknown })?.message || '').toLowerCase();
      if (
        code.includes('permission-denied') ||
        msg.includes('missing or insufficient permissions')
      ) {
        return false;
      }
      throw err;
    }
  };

  const runPhoneLookup = async (): Promise<boolean> => {
    if (phoneVariants.length === 0 || phoneExists) return phoneExists;
    const lookupFn =
      fetchIdsByPhoneFn ||
      (db
        ? async (variants: string[]) => {
            const snap = await getDocs(
              query(collection(db, 'users'), where('phone', 'in', variants), limit(5))
            );
            return snap.docs.map((d) => d.id);
          }
        : null);
    if (!lookupFn) return false;
    try {
      const ids = await lookupFn(phoneVariants);
      return ids.some((id) => !excludeUid || id !== excludeUid);
    } catch (err: unknown) {
      const code = String((err as { code?: unknown })?.code || '').toLowerCase();
      const msg = String((err as { message?: unknown })?.message || '').toLowerCase();
      if (
        code.includes('permission-denied') ||
        msg.includes('missing or insufficient permissions')
      ) {
        return false;
      }
      throw err;
    }
  };

  const [emailMatched, phoneMatched] = await Promise.all([
    runEmailLookup(),
    runPhoneLookup(),
  ]);

  emailExists = emailMatched;
  phoneExists = phoneMatched;

  return {
    emailExists,
    phoneExists,
    errorMessage: buildAccountConflictErrorMessage(emailExists, phoneExists),
  };
}


