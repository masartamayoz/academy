import prodFirebaseConfig from '../../firebase-applet-config.json';

export interface FirebaseClientConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket?: string;
  messagingSenderId?: string;
  appId?: string;
  firestoreDatabaseId?: string;
}

export const LOCAL_EMULATOR_FIREBASE_CONFIG: FirebaseClientConfig = {
  apiKey: 'emulator-dummy-api-key',
  authDomain: 'localhost',
  projectId: 'masartamayoz-local-test',
  storageBucket: 'masartamayoz-local-test.appspot.com',
  messagingSenderId: '000000000000',
  appId: '1:000000000000:web:emulatorlocaltest',
  firestoreDatabaseId: '(default)',
};

export function isCapacitorNativeRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  const cap = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
  return Boolean(cap?.isNativePlatform?.()) || window.location.protocol === 'capacitor:';
}

function isLocalLoopbackHostname(hostname?: string, hasExplicitHostname = false): boolean {
  if (hasExplicitHostname) {
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
  }
  if (typeof window === 'undefined') return false;
  const host = window.location.hostname;
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

export interface FirebaseBootstrapOptions {
  flagValue?: unknown;
  isNative?: boolean;
  isDev?: boolean;
  hostname?: string;
}

export function resolveFirebaseBootstrapConfig(options: FirebaseBootstrapOptions = {}) {
  const flagValue =
    'flagValue' in options
      ? options.flagValue
      : import.meta.env?.VITE_USE_FIREBASE_EMULATORS;
  const isNative =
    'isNative' in options ? Boolean(options.isNative) : isCapacitorNativeRuntime();
  const isDev =
    'isDev' in options ? Boolean(options.isDev) : Boolean(import.meta.env?.DEV);
  const isLoopback = isLocalLoopbackHostname(options.hostname, 'hostname' in options);

  const wantsEmulators = String(flagValue ?? '').trim().toLowerCase() === 'true';

  if (wantsEmulators) {
    // Strict Fail-Closed: abort initialization before initializeApp() rather than falling back to production
    if (isNative) {
      throw new Error(
        'Firebase Emulator mode (VITE_USE_FIREBASE_EMULATORS=true) is forbidden in Capacitor native builds. Aborting Firebase initialization (Fail-Closed).'
      );
    }
    if (!isDev || !isLoopback) {
      throw new Error(
        'Firebase Emulator mode (VITE_USE_FIREBASE_EMULATORS=true) requires BOTH local Development mode and a loopback host (localhost / 127.0.0.1 / [::1]). Aborting Firebase initialization (Fail-Closed).'
      );
    }

    return {
      useEmulators: true,
      config: LOCAL_EMULATOR_FIREBASE_CONFIG,
      firestoreDatabaseId: '(default)',
      authEmulatorUrl: 'http://127.0.0.1:9099',
      firestoreEmulatorHost: '127.0.0.1',
      firestoreEmulatorPort: 8080,
      functionsEmulatorHost: '127.0.0.1',
      functionsEmulatorPort: 5001,
    } as const;
  }

  return {
    useEmulators: false,
    config: prodFirebaseConfig as FirebaseClientConfig,
    firestoreDatabaseId:
      (prodFirebaseConfig as FirebaseClientConfig).firestoreDatabaseId || '(default)',
    authEmulatorUrl: null,
    firestoreEmulatorHost: null,
    firestoreEmulatorPort: null,
    functionsEmulatorHost: null,
    functionsEmulatorPort: null,
  } as const;
}
