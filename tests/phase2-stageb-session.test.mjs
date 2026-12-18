import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  SESSION_PENDING_GOOGLE_KEY,
  SESSION_STORAGE_USER_PREFIX,
  clearOtherUserCaches,
  clearSessionStorageCaches,
  executeGoogleSignInWithBridge,
  getNativeFirebaseAuthPlugin,
  isCapacitorNativePlatform,
  isNativeGoogleSignInHookReady,
  isOfflineBrowserError,
  readCachedUserProfile,
  registerNativeGoogleAuthHandler,
  signOutSession,
  writeCachedUserProfile,
} from '../src/lib/mobileAuthBridge.ts';
import { resolveDeepLinkPath } from '../android-integration/src/deepLinkUtils.ts';
import { ACADEMY_CONTACT, buildWhatsAppUrl } from '../src/constants/contact.ts';

function createMockStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    key(index) {
      return Array.from(map.keys())[index] ?? null;
    },
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
    clear() {
      map.clear();
    },
    dump() {
      return Object.fromEntries(map.entries());
    },
  };
}

test('clearSessionStorageCaches clears ONLY masar_user_data_* and pendingGoogleUser without touching general app settings', () => {
  const storage = createMockStorage({
    masar_user_data_uid123: '{"firstName":"أحمد"}',
    masar_user_data_uid456: '{"firstName":"سلمى"}',
    pendingGoogleUser: '{"uid":"g1"}',
    app_theme_preference: 'dark',
    masar_onboarding_seen: 'true',
    selected_locale: 'ar-TN',
  });

  const removed = clearSessionStorageCaches(storage);
  assert.deepEqual(
    removed.sort(),
    ['masar_user_data_uid123', 'masar_user_data_uid456', 'pendingGoogleUser'].sort()
  );

  assert.deepEqual(storage.dump(), {
    app_theme_preference: 'dark',
    masar_onboarding_seen: 'true',
    selected_locale: 'ar-TN',
  });
});

test('clearOtherUserCaches prevents previous user data from leaking after account switch', () => {
  const storage = createMockStorage({
    masar_user_data_oldUser: '{"firstName":"الحساب القديم","userType":"parent"}',
    masar_user_data_newUser: '{"firstName":"الحساب الجديد","userType":"student"}',
    pendingGoogleUser: '{"uid":"pending"}',
    app_setting_keep: '1',
  });

  const removed = clearOtherUserCaches('newUser', storage);
  assert.deepEqual(removed, ['masar_user_data_oldUser']);
  assert.equal(storage.getItem('masar_user_data_oldUser'), null);
  assert.equal(
    storage.getItem('masar_user_data_newUser'),
    '{"firstName":"الحساب الجديد","userType":"student"}'
  );
  assert.equal(storage.getItem('app_setting_keep'), '1');
});

test('readCachedUserProfile / writeCachedUserProfile preserve UID-scoped profile offline safely', () => {
  const prevWindow = globalThis.window;
  const mockStorage = createMockStorage();
  globalThis.window = { localStorage: mockStorage, location: { protocol: 'https:' } };

  try {
    writeCachedUserProfile('u-100', { firstName: 'مريم', userType: 'student', level: '4sec' });
    const loaded = readCachedUserProfile('u-100');
    assert.deepEqual(loaded, { firstName: 'مريم', userType: 'student', level: '4sec' });
    assert.equal(readCachedUserProfile('u-other'), null);
  } finally {
    globalThis.window = prevWindow;
  }
});

test('signOutSession clears session caches and calls both Firebase JS signOut and Capacitor native signOut when native', async () => {
  const prevWindow = globalThis.window;
  const mockStorage = createMockStorage({
    [`${SESSION_STORAGE_USER_PREFIX}uid1`]: '{"firstName":"علي"}',
    [SESSION_PENDING_GOOGLE_KEY]: '{"uid":"g1"}',
    app_general_flag: 'keep-me',
  });

  let nativeSignOutCalls = 0;
  globalThis.window = {
    localStorage: mockStorage,
    location: { protocol: 'https:' },
    Capacitor: {
      isNativePlatform: () => true,
      Plugins: {
        FirebaseAuthentication: {
          signOut: async () => {
            nativeSignOutCalls += 1;
          },
        },
      },
    },
  };

  let jsSignOutCalls = 0;
  const fakeAuth = {
    async signOut() {
      jsSignOutCalls += 1;
    },
  };

  try {
    assert.equal(isCapacitorNativePlatform(), true);
    assert.ok(getNativeFirebaseAuthPlugin());

    // Note: firebase/auth signOut(auth) delegates to auth.signOut() in modular SDK
    await signOutSession(fakeAuth);
    assert.equal(jsSignOutCalls, 1);
    assert.equal(nativeSignOutCalls, 1);
    assert.equal(mockStorage.getItem(`${SESSION_STORAGE_USER_PREFIX}uid1`), null);
    assert.equal(mockStorage.getItem(SESSION_PENDING_GOOGLE_KEY), null);
    assert.equal(mockStorage.getItem('app_general_flag'), 'keep-me');
  } finally {
    globalThis.window = prevWindow;
  }
});

test('signOutSession remains non-blocking if native FirebaseAuthentication.signOut rejects (e.g., before Stage C google-services.json)', async () => {
  const prevWindow = globalThis.window;
  const mockStorage = createMockStorage({
    [`${SESSION_STORAGE_USER_PREFIX}uid2`]: '{"firstName":"نور"}',
    app_keep: 'yes',
  });

  globalThis.window = {
    localStorage: mockStorage,
    location: { protocol: 'https:' },
    Capacitor: {
      isNativePlatform: () => true,
      Plugins: {
        FirebaseAuthentication: {
          signOut: async () => {
            throw new Error('Default FirebaseApp is not initialized');
          },
        },
      },
    },
  };

  let jsSignOutCalls = 0;
  const fakeAuth = {
    async signOut() {
      jsSignOutCalls += 1;
    },
  };

  try {
    await signOutSession(fakeAuth);
    assert.equal(jsSignOutCalls, 1);
    assert.equal(mockStorage.getItem(`${SESSION_STORAGE_USER_PREFIX}uid2`), null);
    assert.equal(mockStorage.getItem('app_keep'), 'yes');
  } finally {
    globalThis.window = prevWindow;
  }
});

test('executeGoogleSignInWithBridge keeps Web signInWithPopup untouched and supports Stage C native hook', async () => {
  const prevWindow = globalThis.window;
  globalThis.window = {
    localStorage: createMockStorage(),
    location: { protocol: 'https:' },
  };

  try {
    assert.equal(isCapacitorNativePlatform(), false);
    assert.equal(isNativeGoogleSignInHookReady(), false);

    let webCalls = 0;
    const webRes = await executeGoogleSignInWithBridge(async () => {
      webCalls += 1;
      return { user: { uid: 'web-u1' } };
    });
    assert.equal(webCalls, 1);
    assert.equal(webRes.user.uid, 'web-u1');

    // Simulate Stage C registration on native runtime
    globalThis.window.Capacitor = {
      isNativePlatform: () => true,
      Plugins: {
        FirebaseAuthentication: {
          signInWithGoogle: async () => ({
            user: { uid: 'native-u1' },
            credential: { idToken: 'mock-id-token' },
          }),
        },
      },
    };
    registerNativeGoogleAuthHandler(async (plugin) => {
      const res = await plugin.signInWithGoogle();
      return { user: { uid: res.user.uid } };
    });

    assert.equal(isNativeGoogleSignInHookReady(), true);
    const nativeRes = await executeGoogleSignInWithBridge(async () => {
      throw new Error('Web popup should not run when Stage C handler is active on native');
    });
    assert.equal(nativeRes.user.uid, 'native-u1');
  } finally {
    registerNativeGoogleAuthHandler(null);
    globalThis.window = prevWindow;
  }
});

test('resolveDeepLinkPath handles custom_url_scheme and https links and rejects unsafe schemes', () => {
  assert.equal(
    resolveDeepLinkPath('com.masartamayoz.academy://dashboard?tab=wallet'),
    '/dashboard?tab=wallet'
  );
  assert.equal(
    resolveDeepLinkPath('com.masartamayoz.academy:///courses?level=7'),
    '/courses?level=7'
  );
  assert.equal(
    resolveDeepLinkPath('com.masartamayoz.academy://auth#register'),
    '/auth#register'
  );
  assert.equal(resolveDeepLinkPath('com.masartamayoz.academy://'), '/');
  assert.equal(
    resolveDeepLinkPath('https://masartamayoz.com/courses?level=9'),
    '/courses?level=9'
  );
  assert.equal(
    resolveDeepLinkPath('https://masartamayoz.web.app/profile#security'),
    '/profile#security'
  );
  assert.equal(resolveDeepLinkPath('javascript:alert(1)'), null);
  assert.equal(resolveDeepLinkPath('not a url'), null);
});

test('isOfflineBrowserError identifies Firestore/Auth offline errors', () => {
  assert.equal(isOfflineBrowserError({ code: 'unavailable', message: 'client is offline' }), true);
  assert.equal(isOfflineBrowserError({ code: 'auth/network-request-failed' }), true);
  assert.equal(isOfflineBrowserError({ code: 'permission-denied', message: 'Denied' }), false);
});

test('Phase 2 Stage B static audit: persistence, unified logout, Router redirect, Network & zero @capacitor/* imports in src/', () => {
  const root = process.cwd();
  const firebaseSrc = fs.readFileSync(path.join(root, 'src/lib/firebase.ts'), 'utf8');
  const sidebarSrc = fs.readFileSync(path.join(root, 'src/components/layout/Sidebar.tsx'), 'utf8');
  const navbarSrc = fs.readFileSync(path.join(root, 'src/components/layout/Navbar.tsx'), 'utf8');
  const authSrc = fs.readFileSync(path.join(root, 'src/pages/Auth.tsx'), 'utf8');
  const appMobileSrc = fs.readFileSync(path.join(root, 'android-integration/src/AppMobile.tsx'), 'utf8');

  assert.ok(firebaseSrc.includes('indexedDBLocalPersistence'));
  assert.ok(firebaseSrc.includes('browserLocalPersistence'));

  assert.ok(sidebarSrc.includes('signOutSession'));
  assert.ok(navbarSrc.includes('signOutSession'));
  assert.ok(navbarSrc.includes('useNavigate'));
  assert.equal(navbarSrc.includes('window.location.href'), false);
  assert.ok(authSrc.includes('signOutSession'));
  assert.ok(authSrc.includes('executeGoogleSignInWithBridge'));

  assert.ok(appMobileSrc.includes('@capacitor/network'));
  assert.ok(appMobileSrc.includes('resolveDeepLinkPath'));
  assert.equal(appMobileSrc.includes("split('.com')"), false);
});

test('Official WhatsApp config uses 21698346706 and encodes the prefilled Academy inquiry message', () => {
  assert.equal(ACADEMY_CONTACT.whatsapp.localNumber, '98346706');
  assert.equal(ACADEMY_CONTACT.whatsapp.countryCode, '216');
  assert.equal(ACADEMY_CONTACT.whatsapp.waNumber, '21698346706');
  assert.equal(ACADEMY_CONTACT.whatsapp.baseUrl, 'https://wa.me/21698346706');
  assert.equal(
    ACADEMY_CONTACT.whatsapp.defaultMessage,
    'السلام عليكم، أريد الاستفسار عن عروض أكاديمية مسار التميز والاشتراك في الدروس.'
  );

  const generated = buildWhatsAppUrl();
  assert.ok(generated.startsWith('https://wa.me/21698346706?text='));
  const parsed = new URL(generated);
  assert.equal(parsed.origin, 'https://wa.me');
  assert.equal(parsed.pathname, '/21698346706');
  assert.equal(parsed.searchParams.get('text'), ACADEMY_CONTACT.whatsapp.defaultMessage);
});

test('Android Safe Area, StatusBar, SystemBars, and WhatsApp UI placement audit', () => {
  const root = process.cwd();
  const androidHtml = fs.readFileSync(path.join(root, 'android-integration/index.html'), 'utf8');
  const capConfig = fs.readFileSync(path.join(root, 'android-integration/capacitor.config.ts'), 'utf8');
  const appMobileSrc = fs.readFileSync(path.join(root, 'android-integration/src/AppMobile.tsx'), 'utf8');
  const stylesXml = fs.readFileSync(
    path.join(root, 'android-integration/android/app/src/main/res/values/styles.xml'),
    'utf8'
  );
  const webCss = fs.readFileSync(path.join(root, 'src/index.css'), 'utf8');
  const mobileCss = fs.readFileSync(path.join(root, 'android-integration/src/index.css'), 'utf8');
  const navbarSrc = fs.readFileSync(path.join(root, 'src/components/layout/Navbar.tsx'), 'utf8');
  const mobileBarSrc = fs.readFileSync(path.join(root, 'src/components/home/MobileStickyBar.tsx'), 'utf8');
  const footerSrc = fs.readFileSync(path.join(root, 'src/components/layout/Footer.tsx'), 'utf8');
  const sidebarSrc = fs.readFileSync(path.join(root, 'src/components/layout/Sidebar.tsx'), 'utf8');
  const contactSrc = fs.readFileSync(path.join(root, 'src/pages/Contact.tsx'), 'utf8');
  const appShellSrc = fs.readFileSync(path.join(root, 'src/components/layout/AppShell.tsx'), 'utf8');

  assert.equal(androidHtml.includes('viewport-fit=cover'), false);
  assert.ok(androidHtml.includes('viewport-fit=auto'));
  assert.ok(capConfig.includes('overlaysWebView: false'));
  assert.ok(capConfig.includes('SystemBars:'));
  assert.ok(appMobileSrc.includes('setOverlaysWebView({ overlay: false })'));
  assert.ok(appMobileSrc.includes('masar-native-android'));
  assert.ok(stylesXml.includes('<item name="android:windowBackground">#070e17</item>'));
  assert.ok(stylesXml.includes('<item name="android:navigationBarColor">#070e17</item>'));

  for (const css of [webCss, mobileCss]) {
    assert.ok(css.includes('--masar-safe-top: 0px;'));
    assert.ok(css.includes('--masar-safe-bottom: 0px;'));
    assert.ok(css.includes('html.masar-native-android'));
    assert.ok(css.includes('env(safe-area-inset-bottom, 0px)'));
  }

  assert.equal(navbarSrc.includes('WhatsAppButton'), false);
  assert.ok(navbarSrc.includes('var(--masar-safe-top)'));
  assert.equal(mobileBarSrc.includes('WhatsAppButton'), false);
  assert.ok(mobileBarSrc.includes('var(--masar-safe-bottom)'));
  assert.ok(footerSrc.includes('WhatsAppButton'));
  assert.ok(footerSrc.includes('var(--masar-safe-bottom)'));
  assert.ok(sidebarSrc.includes('buildWhatsAppUrl'));
  assert.ok(contactSrc.includes('buildWhatsAppUrl'));
  assert.ok(appShellSrc.includes('var(--masar-safe-bottom)'));
});

test('FloatingContactDock provides floating WhatsApp and Messenger icons with inviting text and official Messenger link', () => {
  assert.equal(ACADEMY_CONTACT.messenger.url, 'https://m.me/akadymyt.msar.altmyz');

  const root = process.cwd();
  const dockSrc = fs.readFileSync(
    path.join(root, 'src/components/common/FloatingContactDock.tsx'),
    'utf8'
  );
  const appSrc = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
  const mainSrc = fs.readFileSync(path.join(root, 'src/main.tsx'), 'utf8');
  const mobileSrc = fs.readFileSync(path.join(root, 'android-integration/src/AppMobile.tsx'), 'utf8');

  assert.ok(appSrc.includes('<FloatingContactDock />'));
  assert.ok(mainSrc.includes('<FloatingContactDock />'));
  assert.ok(mobileSrc.includes('<FloatingContactDock />'));
  assert.ok(dockSrc.includes('buildWhatsAppUrl()'));
  assert.ok(dockSrc.includes('ACADEMY_CONTACT.messenger.url'));
  assert.ok(dockSrc.includes('تواصل معنا عبر واتساب'));
  assert.ok(dockSrc.includes('تواصل معنا عبر مسنجر'));
  assert.ok(dockSrc.includes('var(--masar-safe-bottom)'));
});

