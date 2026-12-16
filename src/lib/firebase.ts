import { initializeApp } from 'firebase/app';
import {
  Auth,
  getAuth,
  initializeAuth,
  indexedDBLocalPersistence,
  connectAuthEmulator,
  setPersistence,
  browserLocalPersistence,
} from 'firebase/auth';
import {
  initializeFirestore,
  memoryLocalCache,
  persistentLocalCache,
  persistentMultipleTabManager,
  persistentSingleTabManager,
  doc,
  getDocFromServer,
  connectFirestoreEmulator,
} from 'firebase/firestore';
import { getFunctions, connectFunctionsEmulator } from 'firebase/functions';
import {
  LOCAL_EMULATOR_FIREBASE_CONFIG,
  isCapacitorNativeRuntime,
  resolveFirebaseBootstrapConfig,
  type FirebaseBootstrapOptions,
  type FirebaseClientConfig,
} from './firebaseBootstrap';

export {
  LOCAL_EMULATOR_FIREBASE_CONFIG,
  resolveFirebaseBootstrapConfig,
  type FirebaseBootstrapOptions,
  type FirebaseClientConfig,
};

const bootstrap = resolveFirebaseBootstrapConfig();
export const firebaseConfig: FirebaseClientConfig = bootstrap.config;
export const isUsingFirebaseEmulators: boolean = bootstrap.useEmulators;

const app = initializeApp(firebaseConfig);

function createFirebaseAuthInstance(): Auth {
  if (isCapacitorNativeRuntime()) {
    try {
      return initializeAuth(app, {
        persistence: indexedDBLocalPersistence,
      });
    } catch {
      return getAuth(app);
    }
  }
  const webAuth = getAuth(app);
  if (bootstrap.useEmulators && bootstrap.authEmulatorUrl) {
    connectAuthEmulator(webAuth, bootstrap.authEmulatorUrl, { disableWarnings: true });
  }
  if (typeof window !== 'undefined') {
    setPersistence(webAuth, browserLocalPersistence).catch(console.error);
  }
  return webAuth;
}

export const auth = createFirebaseAuthInstance();
export const functions = getFunctions(app);
if (
  bootstrap.useEmulators &&
  bootstrap.functionsEmulatorHost &&
  bootstrap.functionsEmulatorPort
) {
  connectFunctionsEmulator(
    functions,
    bootstrap.functionsEmulatorHost,
    bootstrap.functionsEmulatorPort
  );
}

function isEmbeddedIframe(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

function resolveFirestoreLocalCache(useEmulators = false) {
  if (useEmulators) {
    return memoryLocalCache();
  }
  if (typeof window === 'undefined') {
    return memoryLocalCache();
  }
  if (isCapacitorNativeRuntime()) {
    return persistentLocalCache({
      tabManager: persistentSingleTabManager({ forceOwnership: true }),
    });
  }
  if (isEmbeddedIframe()) {
    return memoryLocalCache();
  }
  return persistentLocalCache({
    tabManager: persistentMultipleTabManager(),
  });
}

const firestoreDatabaseId = bootstrap.useEmulators
  ? '(default)'
  : firebaseConfig.firestoreDatabaseId || '(default)';

// Use auto-detected long polling and runtime-appropriate cache to avoid iframe/proxy stream stalls
console.info(
  'Initializing Firestore for project:',
  firebaseConfig.projectId,
  bootstrap.useEmulators ? '(local emulator)' : ''
);
export const db = initializeFirestore(
  app,
  {
    experimentalAutoDetectLongPolling: true,
    localCache: resolveFirestoreLocalCache(bootstrap.useEmulators),
  },
  firestoreDatabaseId
);

if (
  bootstrap.useEmulators &&
  bootstrap.firestoreEmulatorHost &&
  bootstrap.firestoreEmulatorPort
) {
  connectFirestoreEmulator(
    db,
    bootstrap.firestoreEmulatorHost,
    bootstrap.firestoreEmulatorPort
  );
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export type FirestoreErrorCategory =
  | 'permission-denied'
  | 'unavailable'
  | 'index-required'
  | 'failed-precondition'
  | 'other';

export interface FirestoreClassifiedError {
  category: FirestoreErrorCategory;
  rawCode: string;
  normalizedCode: string;
  userMessage: string;
  technicalInfo: FirestoreErrorInfo;
}

export function buildFirestoreErrorInfo(
  error: unknown,
  operationType: OperationType,
  path: string | null
): FirestoreErrorInfo {
  const errorMessage = error instanceof Error
    ? error.message
    : typeof (error as { message?: unknown })?.message === 'string'
      ? (error as { message: string }).message
      : String(error);

  return {
    error: errorMessage,
    authInfo: {
      userId: auth.currentUser?.uid,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo: auth.currentUser?.providerData?.map(provider => ({
        providerId: provider.providerId,
      })) || [],
    },
    operationType,
    path,
  };
}

export function classifyFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): FirestoreClassifiedError {
  const technicalInfo = buildFirestoreErrorInfo(error, operationType, path);
  const rawCode = typeof (error as { code?: unknown })?.code === 'string'
    ? ((error as { code: string }).code)
    : '';
  const normalizedCode = rawCode.trim().toLowerCase().replace(/^firestore\//, '');
  const messageLower = technicalInfo.error.toLowerCase();

  let category: FirestoreErrorCategory = 'other';
  let userMessage = 'حدث خطأ غير متوقع أثناء تحميل البيانات. يمكنك المحاولة مرة أخرى.';

  if (
    normalizedCode === 'permission-denied' ||
    messageLower.includes('missing or insufficient permissions') ||
    messageLower.includes('permission_denied')
  ) {
    category = 'permission-denied';
    userMessage = 'تعذّر تحميل هذه البيانات لعدم توفر صلاحية الوصول حالياً.';
  } else if (
    normalizedCode === 'failed-precondition' &&
    (messageLower.includes('index') || messageLower.includes('requires an index'))
  ) {
    category = 'index-required';
    userMessage = 'هذا الاستعلام يتطلب فهرساً غير متوفر حالياً في قاعدة البيانات.';
  } else if (normalizedCode === 'failed-precondition') {
    category = 'failed-precondition';
    userMessage = 'تعذّر إتمام مزامنة البيانات بسبب حالة غير مكتملة في الجلسة أو المتصفح.';
  } else if (
    normalizedCode === 'unavailable' ||
    normalizedCode === 'deadline-exceeded' ||
    normalizedCode === 'cancelled' ||
    normalizedCode === 'aborted' ||
    messageLower.includes('offline') ||
    messageLower.includes('network') ||
    messageLower.includes('unavailable')
  ) {
    category = 'unavailable';
    userMessage = 'تعذّر الاتصال بقاعدة البيانات حالياً. يرجى التحقق من الإنترنت ثم المحاولة مجدداً.';
  }

  return {
    category,
    rawCode,
    normalizedCode,
    userMessage,
    technicalInfo,
  };
}

export function reportFirestoreListenerError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): FirestoreClassifiedError {
  const classified = classifyFirestoreError(error, operationType, path);
  console.warn('Firestore Listener Error: ', JSON.stringify(classified));
  return classified;
}

export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null) {
  const errInfo = buildFirestoreErrorInfo(error, operationType, path);
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

// Critical connection test mandatory for AI Studio environment
async function testConnection() {
  if (bootstrap.useEmulators || typeof window === 'undefined') return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    } else {
      console.warn('Firebase Check (Silent):', error);
    }
  }
}

if (!bootstrap.useEmulators && typeof window !== 'undefined') {
  testConnection();
}
