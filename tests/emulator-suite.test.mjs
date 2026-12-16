import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { initializeApp, deleteApp } from 'firebase/app';
import {
  getAuth,
  connectAuthEmulator,
  signInWithCustomToken,
  signOut,
  getIdTokenResult,
} from 'firebase/auth';
import {
  getFirestore as getClientFirestore,
  connectFirestoreEmulator,
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  addDoc,
  collection,
  query,
  where,
  limit,
  serverTimestamp,
} from 'firebase/firestore';
import {
  getFunctions,
  connectFunctionsEmulator,
  httpsCallable,
} from 'firebase/functions';

const require = createRequire(import.meta.url);
const admin = require('../functions/node_modules/firebase-admin');
const { syncContentEntitlementsServer } = require('../functions/entitlementsSync.js');

// ============================================================================
// Stage B: Hard Local-Only Isolation Assertions (Fail Closed Before Running)
// ============================================================================
const EXPECTED_PROJECT_ID = 'masartamayoz-local-test';
const AUTH_EMULATOR_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '';
const FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '';
const ACTIVE_PROJECT = process.env.GCLOUD_PROJECT || process.env.FIREBASE_PROJECT_ID || '';

assert.equal(
  ACTIVE_PROJECT,
  EXPECTED_PROJECT_ID,
  `Expected isolated projectId "${EXPECTED_PROJECT_ID}", got "${ACTIVE_PROJECT}"`
);
assert.match(
  AUTH_EMULATOR_HOST,
  /^(127\.0\.0\.1|localhost):9099$/,
  `FIREBASE_AUTH_EMULATOR_HOST must point to local emulator (:9099), got "${AUTH_EMULATOR_HOST}"`
);
assert.match(
  FIRESTORE_EMULATOR_HOST,
  /^(127\.0\.0\.1|localhost):8080$/,
  `FIRESTORE_EMULATOR_HOST must point to local emulator (:8080), got "${FIRESTORE_EMULATOR_HOST}"`
);
assert.ok(
  !fs.existsSync(path.resolve(process.cwd(), '.firebaserc')),
  '.firebaserc must NOT exist during local isolated emulator testing'
);

if (!admin.apps.length) {
  admin.initializeApp({ projectId: EXPECTED_PROJECT_ID });
}
const adminAuth = admin.auth();
const adminDb = admin.firestore();
const AdminFieldValue = admin.firestore.FieldValue;

const clientApp = initializeApp(
  {
    projectId: EXPECTED_PROJECT_ID,
    apiKey: 'emulator-dummy-api-key',
    authDomain: 'localhost',
  },
  'masartamayoz-emulator-client'
);
const clientAuth = getAuth(clientApp);
connectAuthEmulator(clientAuth, `http://${AUTH_EMULATOR_HOST}`, { disableWarnings: true });
const clientDb = getClientFirestore(clientApp);
connectFirestoreEmulator(clientDb, '127.0.0.1', 8080);
const clientFunctions = getFunctions(clientApp, 'us-central1');
connectFunctionsEmulator(clientFunctions, '127.0.0.1', 5001);

const rulesText = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
const testEnv = await initializeTestEnvironment({
  projectId: EXPECTED_PROJECT_ID,
  firestore: {
    rules: rulesText,
    host: '127.0.0.1',
    port: 8080,
  },
});

async function clearAuthEmulator() {
  const resp = await fetch(
    `http://${AUTH_EMULATOR_HOST}/emulator/v1/projects/${EXPECTED_PROJECT_ID}/accounts`,
    { method: 'DELETE' }
  );
  assert.ok(resp.ok, `Failed to clear Auth Emulator accounts: ${resp.status}`);
}

async function listAuthEmulatorUsersCount() {
  const res = await adminAuth.listUsers(500);
  return res.users.length;
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForCondition(fn, { timeoutMs = 10000, intervalMs = 150, label = 'condition' } = {}) {
  const start = Date.now();
  let lastErr = null;
  while (Date.now() - start < timeoutMs) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`
  );
}

async function waitForTriggersIdle(quietMs = 900, timeoutMs = 12000) {
  const start = Date.now();
  let lastVal = null;
  let stableSince = Date.now();
  while (Date.now() - start < timeoutMs) {
    const s = await adminDb.collection('contentEntitlements').doc('_sync_meta').get();
    const cur = s.exists ? s.data()?.lastSuccessAt || null : null;
    if (cur !== lastVal) {
      lastVal = cur;
      stableSince = Date.now();
    } else if (cur && Date.now() - stableSince >= quietMs) {
      return cur;
    }
    await sleep(150);
  }
  return lastVal;
}

async function resetEmulators() {
  try {
    await signOut(clientAuth);
  } catch {
    // ignore
  }
  await testEnv.clearFirestore();
  await clearAuthEmulator();
  // Give any in-flight local trigger a short window before next suite seeds
  await sleep(150);
}

async function signInAsUserWithClaims(uid, email, claims) {
  try {
    await adminAuth.createUser({ uid, email, emailVerified: Boolean(claims?.email_verified) });
  } catch (err) {
    if (err?.code !== 'auth/uid-already-exists') throw err;
  }
  if (claims && (claims.role || typeof claims.admin === 'boolean')) {
    await adminAuth.setCustomUserClaims(uid, claims);
  }
  const token = await adminAuth.createCustomToken(uid, claims || {});
  await signInWithCustomToken(clientAuth, token);
  return uid;
}

test.after(async () => {
  try {
    await signOut(clientAuth);
  } catch {
    // ignore
  }
  await testEnv.cleanup();
  await deleteApp(clientApp);
});

// ============================================================================
// Suite 0: Isolation & Local Configuration Verification
// ============================================================================
test('0. Emulator Isolation Guardrails (Zero Production Connection)', async () => {
  const secretLocal = fs.readFileSync(
    path.resolve(process.cwd(), 'functions/.secret.local'),
    'utf8'
  );
  assert.match(secretLocal, /CLOUDINARY_API_SECRET=emulator_dummy_cloudinary_secret/);
  assert.equal(process.env.GCLOUD_PROJECT, 'masartamayoz-local-test');
  assert.equal(process.env.FIREBASE_AUTH_EMULATOR_HOST, '127.0.0.1:9099');
  assert.equal(process.env.FIRESTORE_EMULATOR_HOST, '127.0.0.1:8080');
});

// ============================================================================
// Suite 1: Authentication & Cloud Functions Callable Flows (Auth + Functions + Firestore)
// ============================================================================
test('1.1 registerWithPhoneAndPassword & phonePasswordLogin: Student & Parent registration, Claims, Role Escalation block, Duplicate Phone block (Zero Orphan Auth)', async () => {
  await resetEmulators();

  const registerFn = httpsCallable(clientFunctions, 'registerWithPhoneAndPassword');
  const loginFn = httpsCallable(clientFunctions, 'phonePasswordLogin');

  // A. Register Student
  const studentReg = await registerFn({
    firstName: 'أحمد',
    lastName: 'التونسي',
    phone: '21 111 222',
    countryDialCode: '+216',
    password: 'Student#Pass1',
    userType: 'student',
    level: '7',
    birthDate: '2012-05-10',
    wilaya: 'تونس',
  });
  assert.equal(studentReg.data.role, 'student');
  assert.ok(studentReg.data.customToken);
  const studentUid = studentReg.data.uid;

  // Exchange customToken on Auth Emulator and check claims
  await signInWithCustomToken(clientAuth, studentReg.data.customToken);
  const studentTokenRes = await getIdTokenResult(clientAuth.currentUser, true);
  assert.equal(studentTokenRes.claims.role, 'student');
  assert.equal(studentTokenRes.claims.admin, false);

  // Verify Firestore user doc has NO plaintext password & phoneIndex exists
  const sDoc = await adminDb.collection('users').doc(studentUid).get();
  assert.equal(sDoc.exists, true);
  assert.equal('password' in sDoc.data(), false);
  assert.equal(sDoc.data().phone, '+21621111222');
  const sIdx = await adminDb.collection('phoneIndex').doc('21621111222').get();
  assert.equal(sIdx.exists, true);
  assert.equal(sIdx.data().uid, studentUid);

  await signOut(clientAuth);

  // B. Register Parent
  const parentReg = await registerFn({
    firstName: 'خالد',
    lastName: 'الولي',
    phone: '22-333-444',
    countryDialCode: '+216',
    password: 'Parent#Pass1',
    userType: 'parent',
    wilaya: 'صفاقس',
  });
  assert.equal(parentReg.data.role, 'parent');

  const countBeforeBadAttempts = await listAuthEmulatorUsersCount();
  assert.equal(countBeforeBadAttempts, 2);

  // C. Reject Role Escalation (admin & teacher)
  await assert.rejects(
    () =>
      registerFn({
        firstName: 'مهاجم',
        lastName: 'إداري',
        phone: '29999888',
        countryDialCode: '+216',
        password: 'Hacker#Pass1',
        userType: 'admin',
        wilaya: 'تونس',
      }),
    (err) => err?.code === 'functions/permission-denied'
  );

  await assert.rejects(
    () =>
      registerFn({
        firstName: 'مهاجم',
        lastName: 'أستاذ',
        phone: '29999777',
        countryDialCode: '+216',
        password: 'Hacker#Pass1',
        userType: 'teacher',
        wilaya: 'تونس',
      }),
    (err) => err?.code === 'functions/permission-denied'
  );

  // D. Reject Duplicate Phone across formats (no orphan Auth account)
  await assert.rejects(
    () =>
      registerFn({
        firstName: 'مكرر',
        lastName: 'الرقم',
        phone: '00216 21-111-222',
        countryDialCode: '+216',
        password: 'Duplicate#Pass1',
        userType: 'student',
        level: '8',
        birthDate: '2011-02-02',
        wilaya: 'أريانة',
      }),
    (err) => err?.code === 'functions/already-exists'
  );

  const countAfterBadAttempts = await listAuthEmulatorUsersCount();
  assert.equal(countAfterBadAttempts, 2, 'Zero orphan Auth users must remain after rejections');

  // E. Standard Phone Login with different phone formatting
  const loginRes = await loginFn({
    phone: '21-111 222',
    countryDialCode: '+216',
    password: 'Student#Pass1',
  });
  assert.equal(loginRes.data.migrated, false);
  assert.equal(loginRes.data.requiresPasswordUpgrade, false);
  assert.equal(loginRes.data.role, 'student');
  await signInWithCustomToken(clientAuth, loginRes.data.customToken);
  assert.equal(clientAuth.currentUser.uid, studentUid);
});

test('1.2 Legacy Login & Progressive Migration via Local Auth Emulator Identity Toolkit (No Production Call)', async () => {
  await resetEmulators();

  const loginFn = httpsCallable(clientFunctions, 'phonePasswordLogin');
  const upgradeFn = httpsCallable(clientFunctions, 'upgradeLegacyPassword');

  // Legacy Account 1: @phone.masartamayoz.com email, strong >=6 password stored in Firestore, dashed phone, missing phoneIndex
  const legacyStrongUid = 'legacy_strong_uid';
  await adminAuth.createUser({
    uid: legacyStrongUid,
    email: '20304506@phone.masartamayoz.com',
    password: 'phone_auth_legacy_internal_pwd',
    displayName: 'تلميذ قديم قوي',
  });
  await adminDb.collection('users').doc(legacyStrongUid).set({
    uid: legacyStrongUid,
    firstName: 'تلميذ',
    lastName: 'قديم',
    displayName: 'تلميذ قديم',
    email: '20304506@phone.masartamayoz.com',
    phone: '20-304 506',
    password: 'LegacyStrong#99',
    userType: 'student',
    level: '7',
    subscriptionStatus: 'inactive',
  });

  // First login triggers silent migration to Auth Emulator and deletes Firestore password
  const migLogin = await loginFn({
    phone: '+216 20 304 506',
    countryDialCode: '+216',
    password: 'LegacyStrong#99',
  });
  assert.equal(migLogin.data.migrated, true);
  assert.equal(migLogin.data.requiresPasswordUpgrade, false);
  assert.equal(migLogin.data.role, 'student');

  const migratedDoc = await adminDb.collection('users').doc(legacyStrongUid).get();
  assert.equal('password' in migratedDoc.data(), false, 'Plaintext password must be deleted after migration');
  assert.ok(migratedDoc.data().passwordMigratedAt);
  const backfilledIdx = await adminDb.collection('phoneIndex').doc('21620304506').get();
  assert.equal(backfilledIdx.exists, true);
  assert.equal(backfilledIdx.data().uid, legacyStrongUid);

  // Second login verifies against Auth Emulator Identity Toolkit (`http://127.0.0.1:9099/...`)
  const postMigLogin = await loginFn({
    phone: '20 304 506',
    countryDialCode: '+216',
    password: 'LegacyStrong#99',
  });
  assert.equal(postMigLogin.data.migrated, false);
  assert.equal(postMigLogin.data.requiresPasswordUpgrade, false);

  // Legacy Account 2: Weak <6 password ("1234"), dashed phone "98-765 432" -> prompts upgradeLegacyPassword
  const legacyWeakUid = 'legacy_weak_uid';
  await adminAuth.createUser({
    uid: legacyWeakUid,
    email: '98765432@phone.masartamayoz.com',
    password: 'phone_auth_old_weak',
    displayName: 'تلميذ قديم ضعيف',
  });
  await adminDb.collection('users').doc(legacyWeakUid).set({
    uid: legacyWeakUid,
    firstName: 'تلميذ',
    lastName: 'ضعيف',
    displayName: 'تلميذ ضعيف',
    email: '98765432@phone.masartamayoz.com',
    phone: '98-765 432',
    password: '1234',
    userType: 'student',
    level: '8',
    subscriptionStatus: 'inactive',
  });

  const weakLogin = await loginFn({
    phone: '98765432',
    countryDialCode: '+216',
    password: '1234',
  });
  assert.equal(weakLogin.data.requiresPasswordUpgrade, true);
  assert.equal(weakLogin.data.migrated, false);

  await signInWithCustomToken(clientAuth, weakLogin.data.customToken);
  const upgRes = await upgradeFn({
    currentPassword: '1234',
    newPassword: 'Upgraded#Pass98',
  });
  assert.equal(upgRes.data.success, true);

  const weakDocAfter = await adminDb.collection('users').doc(legacyWeakUid).get();
  assert.equal('password' in weakDocAfter.data(), false);
  await signOut(clientAuth);

  // Verify upgraded password works via Auth Emulator Identity Toolkit
  const afterUpgLogin = await loginFn({
    phone: '98-765 432',
    countryDialCode: '+216',
    password: 'Upgraded#Pass98',
  });
  assert.equal(afterUpgLogin.data.requiresPasswordUpgrade, false);
});

test('1.3 Legacy Duplicate Phones Safety, Brute-Force Rate Limiting & Protected Endpoints', async () => {
  await resetEmulators();

  const loginFn = httpsCallable(clientFunctions, 'phonePasswordLogin');
  const registerFn = httpsCallable(clientFunctions, 'registerWithPhoneAndPassword');
  const resetFn = httpsCallable(clientFunctions, 'completePhonePasswordReset');
  const adminSyncFn = httpsCallable(clientFunctions, 'adminSyncContentEntitlements');

  // Seed two legacy accounts sharing normalized phone without phoneIndex
  await adminAuth.createUser({ uid: 'dup_1', email: 'dup1@example.com', password: 'First#Password1' });
  await adminDb.collection('users').doc('dup_1').set({
    uid: 'dup_1',
    firstName: 'أول',
    lastName: 'مكرر',
    email: 'dup1@example.com',
    phone: '25-111 222',
    userType: 'student',
    level: '7',
    subscriptionStatus: 'inactive',
  });
  await adminAuth.createUser({ uid: 'dup_2', email: 'dup2@example.com', password: 'Second#Password2' });
  await adminDb.collection('users').doc('dup_2').set({
    uid: 'dup_2',
    firstName: 'ثاني',
    lastName: 'مكرر',
    email: 'dup2@example.com',
    phone: '+216 25 111 222',
    userType: 'parent',
    subscriptionStatus: 'inactive',
  });

  const res1 = await loginFn({ phone: '25111222', countryDialCode: '+216', password: 'First#Password1' });
  assert.equal(res1.data.role, 'student');
  const res2 = await loginFn({ phone: '25 111 222', countryDialCode: '+216', password: 'Second#Password2' });
  assert.equal(res2.data.role, 'parent');

  // Verify phoneIndex was NOT overwritten to pick one duplicate over the other
  const dupIdx = await adminDb.collection('phoneIndex').doc('21625111222').get();
  assert.equal(dupIdx.exists, false, 'phoneIndex must not hijack duplicate legacy accounts');

  // Brute force rate limit test on separate registered account
  const targetReg = await registerFn({
    firstName: 'مستخدم',
    lastName: 'محمي',
    phone: '26666777',
    countryDialCode: '+216',
    password: 'Protected#Pass1',
    userType: 'student',
    level: '7',
    birthDate: '2012-01-01',
    wilaya: 'تونس',
  });
  const targetUid = targetReg.data.uid;

  for (let i = 1; i <= 4; i++) {
    await assert.rejects(
      () => loginFn({ phone: '26666777', countryDialCode: '+216', password: `WrongPass#${i}` }),
      (err) => err?.code === 'functions/unauthenticated'
    );
  }
  // 5th failure locks the bucket and throws resource-exhausted
  await assert.rejects(
    () => loginFn({ phone: '26666777', countryDialCode: '+216', password: 'WrongPass#5' }),
    (err) => err?.code === 'functions/resource-exhausted'
  );
  // Even correct password is blocked while locked
  await assert.rejects(
    () => loginFn({ phone: '26666777', countryDialCode: '+216', password: 'Protected#Pass1' }),
    (err) => err?.code === 'functions/resource-exhausted'
  );
  // phoneIndex remained intact
  const protectedIdx = await adminDb.collection('phoneIndex').doc('21626666777').get();
  assert.equal(protectedIdx.data().uid, targetUid);

  // Disabled OTP reset throws failed-precondition
  await assert.rejects(
    () => resetFn({ phone: '26666777' }),
    (err) => err?.code === 'functions/failed-precondition'
  );

  // Protected admin callable rejects unauthenticated and student callers
  await signOut(clientAuth);
  await assert.rejects(() => adminSyncFn(), (err) => err?.code === 'functions/unauthenticated');
  await signInWithCustomToken(clientAuth, targetReg.data.customToken);
  await assert.rejects(() => adminSyncFn(), (err) => err?.code === 'functions/permission-denied');
});

// ============================================================================
// Suite 2: Firestore Security Rules Engine Across All 15 Collections & Roles
// ============================================================================
test('2.1 Firestore Security Rules Matrix Across Roles & Collections', async () => {
  await resetEmulators();

  const nowMs = Date.now();
  const activeStart = nowMs - 60_000;
  const activeEnd = nowMs + 86_400_000;

  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'users', 'student_sub_7a'), {
      uid: 'student_sub_7a',
      firstName: 'تلميذ',
      lastName: 'مشترك',
      email: 's7a@example.com',
      phone: '+21621000001',
      userType: 'student',
      level: '7',
      group: 'فوج أ',
      subscriptionStatus: 'active',
    });
    await setDoc(doc(db, 'users', 'student_unsub_7'), {
      uid: 'student_unsub_7',
      firstName: 'تلميذ',
      lastName: 'غير مشترك',
      email: 'su7@example.com',
      phone: '+21621000002',
      userType: 'student',
      level: '7',
      group: '',
      subscriptionStatus: 'inactive',
    });
    await setDoc(doc(db, 'users', 'student_sub_8'), {
      uid: 'student_sub_8',
      firstName: 'تلميذ',
      lastName: 'ثامنة',
      email: 's8@example.com',
      phone: '+21621000003',
      userType: 'student',
      level: '8',
      group: 'فوج ب',
      subscriptionStatus: 'active',
    });
    await setDoc(doc(db, 'users', 'parent_1'), {
      uid: 'parent_1',
      firstName: 'ولي',
      lastName: 'أول',
      email: 'p1@example.com',
      phone: '+21621000004',
      userType: 'parent',
      subscriptionStatus: 'active',
    });
    await setDoc(doc(db, 'users', 'fake_admin'), {
      uid: 'fake_admin',
      firstName: 'مزيف',
      lastName: 'أدمن',
      email: 'fake@example.com',
      userType: 'admin',
      subscriptionStatus: 'inactive',
    });
    await setDoc(doc(db, 'users', 'teacher_1'), {
      uid: 'teacher_1',
      firstName: 'أستاذ',
      lastName: 'أول',
      email: 't1@example.com',
      userType: 'teacher',
      subscriptionStatus: 'inactive',
    });
    await setDoc(doc(db, 'parentChildren', 'parent_1_student_sub_7a'), {
      parentId: 'parent_1',
      childId: 'student_sub_7a',
    });
    await setDoc(doc(db, 'wallets', 'student_sub_7a'), { balance: '0', activeSubscription: { planId: 'monthly' } });
    await setDoc(doc(db, 'wallets', 'teacher_1'), { balance: '120', earnedTotal: '120' });
    await setDoc(doc(db, 'groups', 'grp_7a'), { name: 'فوج أ', level: '7', teacherId: 'teacher_1' });
    await setDoc(doc(db, 'groups', 'grp_7b'), { name: 'فوج ب', level: '7', teacherId: 'teacher_2' });
    await setDoc(doc(db, 'attendance', 'att_s7a'), {
      userId: 'student_sub_7a',
      userType: 'student',
      groupId: 'grp_7a',
    });
    await setDoc(doc(db, 'videos', 'vid_7_paid'), {
      title: 'درس مدفوع 7',
      level: '7',
      type: 'course',
      isFree: false,
    });
    await setDoc(doc(db, 'videos', 'vid_7_free'), {
      title: 'درس مجاني 7',
      level: '7',
      type: 'course',
      isFree: true,
    });
    await setDoc(doc(db, 'videos', 'vid_8_paid'), {
      title: 'درس مدفوع 8',
      level: '8',
      type: 'course',
      isFree: false,
    });
    await setDoc(doc(db, 'teacherSessions', 'sess_7a_paid'), {
      teacherId: 'teacher_1',
      level: '7',
      groupName: 'فوج أ',
      status: 'scheduled',
      isFree: false,
    });
    await setDoc(doc(db, 'teacherSessions', 'sess_7b_paid'), {
      teacherId: 'teacher_2',
      level: '7',
      groupName: 'فوج ب',
      status: 'scheduled',
      isFree: false,
    });
    await setDoc(doc(db, 'teacherSessions', 'sess_7_free'), {
      teacherId: 'teacher_1',
      level: '7',
      groupName: '',
      status: 'scheduled',
      isFree: true,
    });
    await setDoc(doc(db, 'receipts', 'rcpt_s7a'), {
      userId: 'student_sub_7a',
      receiptURL: 'https://res.cloudinary.com/demo/image/upload/v1/sample.jpg',
      planId: 'monthly',
      status: 'pending',
    });
    await setDoc(doc(db, 'payoutRequests', 'pay_t1'), {
      teacherId: 'teacher_1',
      amount: 100,
      status: 'pending',
    });
    await setDoc(doc(db, 'messages', 'msg_t1'), {
      recipientId: 'teacher_1',
      title: 'إشعار',
      content: 'تفاصيل',
      isRead: false,
    });
    await setDoc(doc(db, 'contentAccessRules', 'rule_user_only'), {
      isActive: true,
      type: 'user_free',
      userIds: ['student_unsub_7'],
      targetLevel: '8',
      startDate: new Date(activeStart).toISOString(),
      endDate: new Date(activeEnd).toISOString(),
    });
    await setDoc(doc(db, 'freeOfferRules', 'offer_group_7a'), {
      isActive: true,
      targetType: 'group',
      groupName: 'فوج أ',
      targetLevel: '9',
      startDate: new Date(activeStart).toISOString(),
      endDate: new Date(activeEnd).toISOString(),
    });
    await setDoc(doc(db, 'contentEntitlements', 'shared_grants'), {
      anyToLevel: {},
      byStudentLevel: {},
      byGroup: {},
    });
    await setDoc(doc(db, 'contentEntitlements', 'user_student_sub_7a'), {
      uid: 'student_sub_7a',
      levels: {},
      childSharedGrants: {},
      childSubscribedLevels: {},
      childSubscribedGroupByLevel: {},
    });
    await setDoc(doc(db, 'contentEntitlements', 'user_parent_1'), {
      uid: 'parent_1',
      levels: {},
      childSharedGrants: {},
      childSubscribedLevels: { '7': 'student_sub_7a' },
      childSubscribedGroupByLevel: { '7__فوج أ': 'student_sub_7a' },
    });
    await setDoc(doc(db, 'contentEntitlements', '_sync_meta'), {
      status: 'synced',
      userGrantCount: 2,
    });
    await setDoc(doc(db, 'phoneIndex', '21621000001'), { uid: 'student_sub_7a', phone: '+21621000001' });
    await setDoc(doc(db, 'authRateLimits', 'login_21621000001_abc'), { attemptCount: 1 });
    await setDoc(doc(db, 'test', 'connection'), { ok: true });
  });

  // Allow any triggers fired by seeding users/groups/offers in Suite 2.1 to finish cleanly
  await waitForCondition(
    async () => {
      const s = await adminDb.collection('contentEntitlements').doc('_sync_meta').get();
      return s.exists;
    },
    { label: 'Suite 2.1 seed triggers initialization', timeoutMs: 6000 }
  );
  await sleep(600);

  const unauthDb = testEnv.unauthenticatedContext().firestore();
  const s7aDb = testEnv.authenticatedContext('student_sub_7a', { role: 'student', admin: false }).firestore();
  const su7Db = testEnv.authenticatedContext('student_unsub_7', { role: 'student', admin: false }).firestore();
  const s8Db = testEnv.authenticatedContext('student_sub_8', { role: 'student', admin: false }).firestore();
  const parentDb = testEnv.authenticatedContext('parent_1', { role: 'parent', admin: false }).firestore();
  const teacherDb = testEnv.authenticatedContext('teacher_1', { role: 'teacher', admin: false }).firestore();
  const fakeAdminDb = testEnv.authenticatedContext('fake_admin', { role: 'student', admin: false }).firestore();
  const claimAdminDb = testEnv.authenticatedContext('admin_claimed', { role: 'admin', admin: true }).firestore();
  const emailAdminDb = testEnv
    .authenticatedContext('admin_email_uid', {
      email: 'academy.masartamayoz@gmail.com',
      email_verified: true,
    })
    .firestore();

  // 1. users
  await assertFails(getDoc(doc(unauthDb, 'users', 'student_sub_7a')));
  await assertSucceeds(getDoc(doc(s7aDb, 'users', 'student_sub_7a')));
  await assertFails(getDoc(doc(s7aDb, 'users', 'student_unsub_7')));
  await assertSucceeds(getDoc(doc(parentDb, 'users', 'student_sub_7a')));
  await assertFails(getDoc(doc(parentDb, 'users', 'student_sub_8')));
  await assertFails(getDocs(collection(s7aDb, 'users')));
  await assertFails(getDocs(collection(fakeAdminDb, 'users'))); // fake userType:'admin' denied!
  await assertSucceeds(getDocs(collection(claimAdminDb, 'users')));
  await assertSucceeds(getDocs(collection(emailAdminDb, 'users')));

  // Safe self-update allowed vs privilege/subscription escalation denied vs level change outside Jun-Aug denied
  await assertSucceeds(updateDoc(doc(s7aDb, 'users', 'student_sub_7a'), { wilaya: 'سوسة', updatedAt: serverTimestamp() }));
  await assertFails(updateDoc(doc(su7Db, 'users', 'student_unsub_7'), { subscriptionStatus: 'active' }));
  await assertFails(updateDoc(doc(su7Db, 'users', 'student_unsub_7'), { userType: 'admin' }));
  await assertFails(updateDoc(doc(su7Db, 'users', 'student_unsub_7'), { group: 'فوج أ' }));
  await assertFails(updateDoc(doc(su7Db, 'users', 'student_unsub_7'), { phone: '+21699999999' }));
  // Verify current month in system clock: if not in [6,7,8], student level change MUST fail
  const currentMonth = new Date().getUTCMonth() + 1;
  if (![6, 7, 8].includes(currentMonth)) {
    await assertFails(updateDoc(doc(s7aDb, 'users', 'student_sub_7a'), { level: '8' }));
  }

  // 2. wallets
  await assertSucceeds(getDoc(doc(s7aDb, 'wallets', 'student_sub_7a')));
  await assertSucceeds(getDoc(doc(parentDb, 'wallets', 'student_sub_7a')));
  await assertFails(getDoc(doc(s8Db, 'wallets', 'student_sub_7a')));
  await assertFails(getDocs(collection(teacherDb, 'wallets')));
  await assertFails(setDoc(doc(s7aDb, 'wallets', 'student_sub_7a'), { balance: '9999' }));
  await assertSucceeds(setDoc(doc(claimAdminDb, 'wallets', 'student_sub_7a'), { balance: '50' }, { merge: true }));

  // 3. attendance
  await assertSucceeds(getDoc(doc(s7aDb, 'attendance', 'att_s7a')));
  await assertSucceeds(getDoc(doc(parentDb, 'attendance', 'att_s7a')));
  await assertSucceeds(getDoc(doc(teacherDb, 'attendance', 'att_s7a')));
  await assertFails(getDoc(doc(s8Db, 'attendance', 'att_s7a')));
  await assertSucceeds(
    addDoc(collection(s7aDb, 'attendance'), {
      userId: 'student_sub_7a',
      userType: 'student',
      groupId: 'grp_7a',
      sessionId: 'sess_7a_paid',
      timestamp: serverTimestamp(),
    })
  );
  // Unsubscribed student can record attendance for FREE session only, NOT paid session
  await assertSucceeds(
    addDoc(collection(su7Db, 'attendance'), {
      userId: 'student_unsub_7',
      userType: 'student',
      groupId: 'grp_7a',
      sessionId: 'sess_7_free',
      timestamp: serverTimestamp(),
    })
  );
  await assertFails(
    addDoc(collection(su7Db, 'attendance'), {
      userId: 'student_unsub_7',
      userType: 'student',
      groupId: 'grp_7a',
      sessionId: 'sess_7a_paid',
      timestamp: serverTimestamp(),
    })
  );

  // 4. groups
  await assertFails(getDoc(doc(unauthDb, 'groups', 'grp_7a')));
  await assertFails(getDoc(doc(su7Db, 'groups', 'grp_7a')));
  await assertSucceeds(getDoc(doc(s7aDb, 'groups', 'grp_7a')));
  await assertFails(getDoc(doc(s7aDb, 'groups', 'grp_7b')));
  await assertSucceeds(getDoc(doc(teacherDb, 'groups', 'grp_7a')));
  await assertFails(getDoc(doc(teacherDb, 'groups', 'grp_7b')));
  await assertFails(setDoc(doc(teacherDb, 'groups', 'grp_new'), { name: 'فوج ج', teacherId: 'teacher_1' }));

  // 5. videos
  await assertFails(getDoc(doc(unauthDb, 'videos', 'vid_7_free')));
  await assertSucceeds(getDoc(doc(su7Db, 'videos', 'vid_7_free')));
  await assertFails(getDoc(doc(su7Db, 'videos', 'vid_7_paid')));
  await assertSucceeds(getDoc(doc(s7aDb, 'videos', 'vid_7_paid')));
  await assertFails(getDoc(doc(s7aDb, 'videos', 'vid_8_paid')));
  await assertSucceeds(getDoc(doc(parentDb, 'videos', 'vid_7_paid')));
  await assertFails(getDoc(doc(parentDb, 'videos', 'vid_8_paid')));
  await assertSucceeds(getDoc(doc(teacherDb, 'videos', 'vid_8_paid')));
  await assertFails(setDoc(doc(teacherDb, 'videos', 'vid_x'), { title: 't', level: '7' }));

  // 6. receipts
  await assertSucceeds(getDoc(doc(s7aDb, 'receipts', 'rcpt_s7a')));
  await assertFails(getDoc(doc(s8Db, 'receipts', 'rcpt_s7a')));
  await assertSucceeds(
    addDoc(collection(su7Db, 'receipts'), {
      userId: 'student_unsub_7',
      receiptURL: 'https://res.cloudinary.com/demo/image/upload/v1/r.jpg',
      planId: 'monthly',
      status: 'pending',
      createdAt: serverTimestamp(),
    })
  );
  await assertFails(
    addDoc(collection(su7Db, 'receipts'), {
      userId: 'student_unsub_7',
      receiptURL: 'https://res.cloudinary.com/demo/image/upload/v1/r.jpg',
      planId: 'monthly',
      status: 'approved',
      createdAt: serverTimestamp(),
    })
  );
  await assertFails(
    addDoc(collection(su7Db, 'receipts'), {
      userId: 'student_unsub_7',
      receiptURL: 'http://insecure.example.com/r.jpg',
      planId: 'monthly',
      status: 'pending',
      createdAt: serverTimestamp(),
    })
  );
  await assertSucceeds(
    addDoc(collection(parentDb, 'receipts'), {
      userId: 'student_sub_7a',
      parentId: 'parent_1',
      receiptURL: 'https://res.cloudinary.com/demo/image/upload/v1/p.jpg',
      planId: 'monthly',
      status: 'pending',
      createdAt: serverTimestamp(),
    })
  );
  await assertFails(
    addDoc(collection(parentDb, 'receipts'), {
      userId: 'student_sub_8',
      parentId: 'parent_1',
      receiptURL: 'https://res.cloudinary.com/demo/image/upload/v1/p.jpg',
      planId: 'monthly',
      status: 'pending',
      createdAt: serverTimestamp(),
    })
  );
  await assertFails(updateDoc(doc(s7aDb, 'receipts', 'rcpt_s7a'), { status: 'approved' }));

  // 7. payoutRequests
  await assertSucceeds(getDoc(doc(teacherDb, 'payoutRequests', 'pay_t1')));
  await assertSucceeds(
    addDoc(collection(teacherDb, 'payoutRequests'), {
      teacherId: 'teacher_1',
      amount: 150,
      status: 'pending',
      createdAt: serverTimestamp(),
    })
  );
  await assertFails(
    addDoc(collection(s7aDb, 'payoutRequests'), {
      teacherId: 'student_sub_7a',
      amount: 150,
      status: 'pending',
      createdAt: serverTimestamp(),
    })
  );
  await assertFails(updateDoc(doc(teacherDb, 'payoutRequests', 'pay_t1'), { status: 'paid' }));

  // 8. messages
  await assertSucceeds(getDoc(doc(teacherDb, 'messages', 'msg_t1')));
  await assertSucceeds(updateDoc(doc(teacherDb, 'messages', 'msg_t1'), { isRead: true }));
  await assertFails(updateDoc(doc(teacherDb, 'messages', 'msg_t1'), { content: 'hacked' }));
  await assertFails(getDoc(doc(s7aDb, 'messages', 'msg_t1')));

  // 9. teacherSessions
  await assertSucceeds(getDoc(doc(s7aDb, 'teacherSessions', 'sess_7a_paid')));
  await assertFails(getDoc(doc(s7aDb, 'teacherSessions', 'sess_7b_paid')));
  await assertSucceeds(getDoc(doc(su7Db, 'teacherSessions', 'sess_7_free')));
  await assertFails(getDoc(doc(su7Db, 'teacherSessions', 'sess_7a_paid')));
  await assertSucceeds(getDoc(doc(parentDb, 'teacherSessions', 'sess_7a_paid')));
  await assertFails(getDoc(doc(parentDb, 'teacherSessions', 'sess_7b_paid')));
  await assertSucceeds(
    addDoc(collection(teacherDb, 'teacherSessions'), {
      teacherId: 'teacher_1',
      status: 'scheduled',
      title: 'حصة جديدة',
    })
  );
  await assertFails(updateDoc(doc(teacherDb, 'teacherSessions', 'sess_7b_paid'), { title: 'hijack' }));

  // 10. parentChildren
  await assertSucceeds(getDoc(doc(parentDb, 'parentChildren', 'parent_1_student_sub_7a')));
  await assertFails(
    setDoc(doc(parentDb, 'parentChildren', 'parent_1_student_sub_8'), {
      parentId: 'parent_1',
      childId: 'student_sub_8',
    })
  );

  // 11. contentAccessRules & freeOfferRules
  await assertSucceeds(getDoc(doc(su7Db, 'contentAccessRules', 'rule_user_only')));
  await assertFails(getDoc(doc(s7aDb, 'contentAccessRules', 'rule_user_only')));
  await assertFails(setDoc(doc(su7Db, 'contentAccessRules', 'hack'), { isActive: true, type: 'level_free' }));
  await assertSucceeds(getDoc(doc(s7aDb, 'freeOfferRules', 'offer_group_7a')));
  await assertFails(getDoc(doc(s8Db, 'freeOfferRules', 'offer_group_7a')));

  // 12. contentEntitlements
  await assertSucceeds(getDoc(doc(s7aDb, 'contentEntitlements', 'shared_grants')));
  await assertSucceeds(getDoc(doc(s7aDb, 'contentEntitlements', 'user_student_sub_7a')));
  await assertFails(getDoc(doc(s7aDb, 'contentEntitlements', 'user_parent_1')));
  await assertFails(getDoc(doc(s7aDb, 'contentEntitlements', '_sync_meta')));
  await assertFails(getDocs(collection(s7aDb, 'contentEntitlements')));
  await assertFails(getDoc(doc(fakeAdminDb, 'contentEntitlements', '_sync_meta')));
  await assertFails(setDoc(doc(s7aDb, 'contentEntitlements', 'user_student_sub_7a'), { levels: { all: { startMs: 1, endMs: 9e15 } } }));
  await assertSucceeds(getDoc(doc(claimAdminDb, 'contentEntitlements', '_sync_meta')));
  await assertSucceeds(getDocs(collection(claimAdminDb, 'contentEntitlements')));

  // 13. phoneIndex & authRateLimits (Denied to ALL clients including Admin)
  await assertFails(getDoc(doc(claimAdminDb, 'phoneIndex', '21621000001')));
  await assertFails(setDoc(doc(claimAdminDb, 'phoneIndex', 'x'), { uid: 'x' }));
  await assertFails(getDoc(doc(claimAdminDb, 'authRateLimits', 'login_21621000001_abc')));
  await assertFails(setDoc(doc(claimAdminDb, 'authRateLimits', 'x'), { attemptCount: 0 }));

  // 14. contacts & test/connection
  await assertSucceeds(
    addDoc(collection(unauthDb, 'contacts'), {
      name: 'زائر',
      email: 'visitor@example.com',
      message: 'استفسار حول التسجيل',
      createdAt: serverTimestamp(),
    })
  );
  await assertFails(getDocs(collection(s7aDb, 'contacts')));
  await assertSucceeds(getDoc(doc(unauthDb, 'test', 'connection')));
  await assertFails(setDoc(doc(unauthDb, 'test', 'connection'), { ok: false }));
});

// ============================================================================
// Suite 3: Real Client `list` (getDocs) Queries From Courses, StudentOverview, ParentOverview
// ============================================================================
test('3. Real Client App Queries (`list` / `getDocs`) Evaluated by Firestore Rules Engine', async () => {
  await resetEmulators();

  const nowMs = Date.now();
  const windowActive = { startMs: nowMs - 60_000, endMs: nowMs + 86_400_000 };

  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'users', 'stu_sub'), {
      uid: 'stu_sub',
      userType: 'student',
      level: '7',
      group: 'فوج أ',
      subscriptionStatus: 'active',
    });
    await setDoc(doc(db, 'users', 'stu_free_entitled'), {
      uid: 'stu_free_entitled',
      userType: 'student',
      level: '7',
      group: 'فوج أ',
      subscriptionStatus: 'inactive',
    });
    await setDoc(doc(db, 'users', 'stu_unsub'), {
      uid: 'stu_unsub',
      userType: 'student',
      level: '7',
      group: '',
      subscriptionStatus: 'inactive',
    });
    await setDoc(doc(db, 'users', 'par_sub'), {
      uid: 'par_sub',
      userType: 'parent',
      subscriptionStatus: 'inactive',
    });
    await setDoc(doc(db, 'parentChildren', 'par_sub_stu_sub'), {
      parentId: 'par_sub',
      childId: 'stu_sub',
    });
    await setDoc(doc(db, 'groups', 'g7a'), { name: 'فوج أ', level: '7', teacherId: 'teacher_1' });
    await setDoc(doc(db, 'videos', 'v_7_paid'), {
      level: '7',
      type: 'course',
      isFree: false,
      title: 'درس مدفوع',
    });
    await setDoc(doc(db, 'videos', 'v_7_free'), {
      level: '7',
      type: 'course',
      isFree: true,
      title: 'درس مجاني',
    });
    await setDoc(doc(db, 'videos', 'v_8_paid'), {
      level: '8',
      type: 'course',
      isFree: false,
      title: 'درس ثامنة',
    });
    await setDoc(doc(db, 'teacherSessions', 'ts_7a'), {
      level: '7',
      groupName: 'فوج أ',
      status: 'scheduled',
      isFree: false,
      teacherId: 'teacher_1',
    });
    await setDoc(doc(db, 'teacherSessions', 'ts_7_free'), {
      level: '7',
      groupName: '',
      status: 'scheduled',
      isFree: true,
      teacherId: 'teacher_1',
    });
    await setDoc(doc(db, 'attendance', 'att_1'), {
      userId: 'stu_sub',
      userType: 'student',
      groupId: 'g7a',
    });
    await setDoc(doc(db, 'contentEntitlements', 'shared_grants'), {
      anyToLevel: {},
      byStudentLevel: {},
      byGroup: {},
    });
    await setDoc(doc(db, 'contentEntitlements', 'user_stu_free_entitled'), {
      uid: 'stu_free_entitled',
      levels: { '7': windowActive },
      childSharedGrants: {},
      childSubscribedLevels: {},
      childSubscribedGroupByLevel: {},
    });
    await setDoc(doc(db, 'contentEntitlements', 'user_par_sub'), {
      uid: 'par_sub',
      levels: {},
      childSharedGrants: {},
      childSubscribedLevels: { '7': 'stu_sub' },
      childSubscribedGroupByLevel: { '7__فوج أ': 'stu_sub' },
    });
  });

  const stuSubDb = testEnv.authenticatedContext('stu_sub', { role: 'student' }).firestore();
  const stuEntDb = testEnv.authenticatedContext('stu_free_entitled', { role: 'student' }).firestore();
  const stuUnsubDb = testEnv.authenticatedContext('stu_unsub', { role: 'student' }).firestore();
  const parSubDb = testEnv.authenticatedContext('par_sub', { role: 'parent' }).firestore();

  // Courses.tsx queries
  const subCoursesSnap = await assertSucceeds(
    getDocs(query(collection(stuSubDb, 'videos'), where('level', '==', '7'), where('type', '==', 'course')))
  );
  assert.equal(subCoursesSnap.size, 2);

  // Subscribed Level 7 student must be DENIED Level 8 videos list query
  await assertFails(
    getDocs(query(collection(stuSubDb, 'videos'), where('level', '==', '8'), where('type', '==', 'course')))
  );

  // Unsubscribed student: paid query DENIED, free query ALLOWED
  await assertFails(
    getDocs(query(collection(stuUnsubDb, 'videos'), where('level', '==', '7'), where('type', '==', 'course')))
  );
  const freeCoursesSnap = await assertSucceeds(
    getDocs(
      query(
        collection(stuUnsubDb, 'videos'),
        where('level', '==', '7'),
        where('type', '==', 'course'),
        where('isFree', '==', true)
      )
    )
  );
  assert.equal(freeCoursesSnap.size, 1);

  // Entitled unsubscribed student (via contentEntitlements) querying level 7 videos
  const entCoursesSnap = await assertSucceeds(
    getDocs(query(collection(stuEntDb, 'videos'), where('level', '==', '7'), where('type', '==', 'course')))
  );
  assert.equal(entCoursesSnap.size, 2);

  // Parent of subscribed Level 7 child querying Courses.tsx / ParentOverview.tsx lessons
  const parCoursesSnap = await assertSucceeds(
    getDocs(query(collection(parSubDb, 'videos'), where('level', '==', '7'), where('type', '==', 'course')))
  );
  assert.equal(parCoursesSnap.size, 2);
  await assertFails(
    getDocs(query(collection(parSubDb, 'videos'), where('level', '==', '8'), where('type', '==', 'course')))
  );

  // StudentOverview.tsx queries
  const stuOverviewVideos = await assertSucceeds(
    getDocs(query(collection(stuSubDb, 'videos'), where('level', '==', '7'), limit(20)))
  );
  assert.equal(stuOverviewVideos.size, 2);

  const stuFreeSessions = await assertSucceeds(
    getDocs(
      query(
        collection(stuUnsubDb, 'teacherSessions'),
        where('level', '==', '7'),
        where('isFree', '==', true),
        where('status', 'in', ['scheduled', 'completed'])
      )
    )
  );
  assert.equal(stuFreeSessions.size, 1);

  const stuGroupSessions = await assertSucceeds(
    getDocs(
      query(
        collection(stuSubDb, 'teacherSessions'),
        where('level', '==', '7'),
        where('groupName', '==', 'فوج أ'),
        where('status', 'in', ['scheduled', 'completed'])
      )
    )
  );
  assert.equal(stuGroupSessions.size, 1);

  const stuEntitledSessions = await assertSucceeds(
    getDocs(
      query(
        collection(stuEntDb, 'teacherSessions'),
        where('level', '==', '7'),
        where('status', 'in', ['scheduled', 'completed'])
      )
    )
  );
  assert.equal(stuEntitledSessions.size, 2);

  const stuGroupQuery = await assertSucceeds(
    getDocs(query(collection(stuSubDb, 'groups'), where('name', '==', 'فوج أ')))
  );
  assert.equal(stuGroupQuery.size, 1);

  // ParentOverview.tsx queries
  const parLinks = await assertSucceeds(
    getDocs(query(collection(parSubDb, 'parentChildren'), where('parentId', '==', 'par_sub')))
  );
  assert.equal(parLinks.size, 1);

  const parAtt = await assertSucceeds(
    getDocs(query(collection(parSubDb, 'attendance'), where('userId', '==', 'stu_sub'), limit(50)))
  );
  assert.equal(parAtt.size, 1);

  const parSessions = await assertSucceeds(
    getDocs(
      query(
        collection(parSubDb, 'teacherSessions'),
        where('level', '==', '7'),
        where('groupName', '==', 'فوج أ'),
        where('status', 'in', ['scheduled', 'completed'])
      )
    )
  );
  assert.equal(parSessions.size, 1);
});

// ============================================================================
// Suite 4: Multi-Child Inheritance & Free Offer Scoping (Live Triggers + Rules)
// ============================================================================
test('4. Multi-Child Free Grant Inheritance: Two Linked Children, Removing One Preserves Sibling Grant, Removing Both Revokes Access', async () => {
  await resetEmulators();

  const nowMs = Date.now();
  const futureEnd1 = new Date(nowMs + 3_600_000).toISOString();
  const futureEnd2 = new Date(nowMs + 7_200_000).toISOString();
  const pastStart = new Date(nowMs - 60_000).toISOString();

  await adminDb.collection('users').doc('parent_multi').set({
    uid: 'parent_multi',
    userType: 'parent',
    subscriptionStatus: 'inactive',
  });
  await adminDb.collection('users').doc('other_parent').set({
    uid: 'other_parent',
    userType: 'parent',
    subscriptionStatus: 'inactive',
  });
  await adminDb.collection('users').doc('child_a').set({
    uid: 'child_a',
    userType: 'student',
    level: '7',
    group: 'فوج 1',
    subscriptionStatus: 'inactive',
  });
  await adminDb.collection('users').doc('child_b').set({
    uid: 'child_b',
    userType: 'student',
    level: '7',
    group: 'فوج 2',
    subscriptionStatus: 'inactive',
  });
  await adminDb.collection('videos').doc('vid_7_target').set({
    level: '7',
    type: 'course',
    isFree: false,
    title: 'فيديو مدفوع سنة سابعة',
  });
  await adminDb.collection('parentChildren').doc('parent_multi_child_a').set({
    parentId: 'parent_multi',
    childId: 'child_a',
  });
  await adminDb.collection('parentChildren').doc('parent_multi_child_b').set({
    parentId: 'parent_multi',
    childId: 'child_b',
  });

  // Two distinct free rules giving Level 7 grant to child_a and child_b respectively
  await adminDb.collection('freeOfferRules').doc('offer_child_a').set({
    isActive: true,
    targetType: 'student',
    studentIds: ['child_a'],
    targetLevel: '7',
    startDate: pastStart,
    endDate: futureEnd1,
  });
  await adminDb.collection('freeOfferRules').doc('offer_child_b').set({
    isActive: true,
    targetType: 'student',
    studentIds: ['child_b'],
    targetLevel: '7',
    startDate: pastStart,
    endDate: futureEnd2,
  });

  // Wait for real Cloud Functions trigger to populate parent_multi's childSharedGrants['7']
  await waitForCondition(
    async () => {
      const snap = await adminDb.collection('contentEntitlements').doc('user_parent_multi').get();
      return snap.exists && Boolean(snap.data()?.childSharedGrants?.['7']?.childId);
    },
    { label: 'parent_multi multi-child entitlement build' }
  );

  const parentMultiDb = testEnv.authenticatedContext('parent_multi', { role: 'parent' }).firestore();
  const otherParentDb = testEnv.authenticatedContext('other_parent', { role: 'parent' }).firestore();

  // Parent has access; unrelated parent does NOT
  await assertSucceeds(getDoc(doc(parentMultiDb, 'videos', 'vid_7_target')));
  await assertFails(getDoc(doc(otherParentDb, 'videos', 'vid_7_target')));

  // Disable/expire Child B's offer (which was the winning longest-endMs grant) -> trigger rebuilds -> Parent STILL has access via Child A!
  const beforeUnlinkMeta = (await adminDb.collection('contentEntitlements').doc('_sync_meta').get()).data();
  await adminDb.collection('freeOfferRules').doc('offer_child_b').update({ isActive: false });

  await waitForCondition(
    async () => {
      const snap = await adminDb.collection('contentEntitlements').doc('user_parent_multi').get();
      return snap.exists && snap.data()?.childSharedGrants?.['7']?.childId === 'child_a';
    },
    { label: 'fallback to child_a grant after disabling child_b offer' }
  );
  const afterOneDisabledMeta = (await adminDb.collection('contentEntitlements').doc('_sync_meta').get()).data();
  assert.notEqual(afterOneDisabledMeta.lastSuccessAt, beforeUnlinkMeta?.lastSuccessAt);

  // Parent MUST STILL read vid_7_target through Child A
  await assertSucceeds(getDoc(doc(parentMultiDb, 'videos', 'vid_7_target')));

  // Now disable Child A's offer too -> trigger rebuilds -> Parent's access MUST be revoked
  await adminDb.collection('freeOfferRules').doc('offer_child_a').update({ isActive: false });

  await waitForCondition(
    async () => {
      const snap = await adminDb.collection('contentEntitlements').doc('user_parent_multi').get();
      return !snap.exists;
    },
    { label: 'revocation after both child grants disabled' }
  );

  await assertFails(getDoc(doc(parentMultiDb, 'videos', 'vid_7_target')));
});

// ============================================================================
// Suite 5: Live Cloud Functions Triggers, Loop Prevention, Fail-Closed Retry & Admin Sync
// ============================================================================
test('5. Live Cloud Functions Triggers (onContentAccessRuleWritten, onUserEntitlementScopeChanged), No Infinite Loop, Fail-Closed & Admin Sync', async () => {
  await resetEmulators();

  const pastStart = new Date(Date.now() - 60_000).toISOString();
  const futureEnd = new Date(Date.now() + 3_600_000).toISOString();

  await adminDb.collection('users').doc('stu_trig').set({
    uid: 'stu_trig',
    firstName: 'تلميذ',
    lastName: 'تريغر',
    userType: 'student',
    level: '7',
    group: 'فوج أ',
    subscriptionStatus: 'inactive',
  });
  await adminDb.collection('users').doc('par_trig').set({
    uid: 'par_trig',
    userType: 'parent',
    subscriptionStatus: 'inactive',
  });
  await adminDb.collection('parentChildren').doc('par_trig_stu_trig').set({
    parentId: 'par_trig',
    childId: 'stu_trig',
  });
  await adminDb.collection('videos').doc('vid_trig_7').set({
    level: '7',
    type: 'course',
    isFree: false,
  });

  // Wait for ALL queued Eventarc triggers (including clearFirestore deletes & seed writes) to drain
  await waitForTriggersIdle(1000, 12000);

  // 1. Trigger onContentAccessRuleWritten -> builds shared_grants automatically
  await adminDb.collection('contentAccessRules').doc('rule_lvl7').set({
    isActive: true,
    type: 'level_free',
    level: '7',
    targetLevel: '7',
    startDate: pastStart,
    endDate: futureEnd,
  });

  const sharedGrantSnap = await waitForCondition(
    async () => {
      const s = await adminDb.collection('contentEntitlements').doc('shared_grants').get();
      return s.exists && s.data()?.byStudentLevel?.['7']?.['7']?.endMs ? s : null;
    },
    { label: 'onContentAccessRuleWritten trigger' }
  );
  assert.ok(sharedGrantSnap.data().byStudentLevel['7']['7'].endMs > Date.now());

  const stuTrigDb = testEnv.authenticatedContext('stu_trig', { role: 'student' }).firestore();
  await assertSucceeds(getDoc(doc(stuTrigDb, 'videos', 'vid_trig_7')));

  // Wait and verify NO infinite trigger loop happens on contentEntitlements writes
  const metaAfterRule = (await adminDb.collection('contentEntitlements').doc('_sync_meta').get()).data();
  await sleep(1500);
  const metaLater = (await adminDb.collection('contentEntitlements').doc('_sync_meta').get()).data();
  assert.equal(
    metaLater.lastSuccessAt,
    metaAfterRule.lastSuccessAt,
    'Triggers must NOT loop infinitely when writing contentEntitlements/*'
  );

  // 2. Non-scope user update (firstName) must NOT trigger entitlements rebuild
  await adminDb.collection('users').doc('stu_trig').update({ firstName: 'اسم معدل' });
  await sleep(1200);
  const metaAfterNameChange = (await adminDb.collection('contentEntitlements').doc('_sync_meta').get()).data();
  assert.equal(
    metaAfterNameChange.lastSuccessAt,
    metaAfterRule.lastSuccessAt,
    'onUserEntitlementScopeChanged should skip non-scope field changes'
  );

  // 3. Scope user update (subscriptionStatus -> active) triggers rebuild and projects childSubscribedLevels onto par_trig
  await adminDb.collection('users').doc('stu_trig').update({ subscriptionStatus: 'active' });
  const parentEntSnap = await waitForCondition(
    async () => {
      const s = await adminDb.collection('contentEntitlements').doc('user_par_trig').get();
      return s.exists && s.data()?.childSubscribedLevels?.['7'] === 'stu_trig' ? s : null;
    },
    { label: 'onUserEntitlementScopeChanged subscriptionStatus rebuild' }
  );
  assert.equal(parentEntSnap.data().childSubscribedLevels['7'], 'stu_trig');

  // 4. Fail-closed verification: transient Firestore read failure preserves existing entitlements & records error in _sync_meta
  const failingDbProxy = {
    collection(name) {
      if (name === 'contentAccessRules') {
        return {
          async get() {
            throw new Error('Injected transient read outage');
          },
        };
      }
      return adminDb.collection(name);
    },
    batch: () => adminDb.batch(),
  };

  await assert.rejects(
    () => syncContentEntitlementsServer(failingDbProxy, { maxAttempts: 2, baseDelayMs: 25 }),
    /Injected transient read outage/
  );
  // Existing shared_grants & user_par_trig MUST still be preserved (fail-closed)
  const preservedShared = await adminDb.collection('contentEntitlements').doc('shared_grants').get();
  assert.ok(preservedShared.data()?.byStudentLevel?.['7']?.['7']?.endMs);
  const errMeta = (await adminDb.collection('contentEntitlements').doc('_sync_meta').get()).data();
  assert.equal(errMeta.status, 'error');
  assert.match(errMeta.lastError, /Injected transient read outage/);

  // 5. Admin callable recovery (adminSyncContentEntitlements) & local Cloudinary signer
  await signInAsUserWithClaims('admin_sync_caller', 'admin@masartamayoz.test', {
    role: 'admin',
    admin: true,
  });
  const adminSyncFn = httpsCallable(clientFunctions, 'adminSyncContentEntitlements');
  const syncRes = await adminSyncFn();
  assert.equal(syncRes.data.ok, true);
  const recoveredMeta = (await adminDb.collection('contentEntitlements').doc('_sync_meta').get()).data();
  assert.equal(recoveredMeta.status, 'synced');

  // Verify getCloudinaryUploadSignature uses local functions/.secret.local dummy secret cleanly
  const signFn = httpsCallable(clientFunctions, 'getCloudinaryUploadSignature');
  const receiptPublicId = `receipt_admin_sync_caller_${Date.now()}`;
  const sigRes = await signFn({ public_id: receiptPublicId });
  assert.ok(sigRes.data.signature);
  assert.ok(sigRes.data.timestamp);
  assert.equal(sigRes.data.publicId, receiptPublicId);

  const lessonSigRes = await signFn({ public_id: 'lesson_demo_7_exam' });
  assert.ok(lessonSigRes.data.signature);
});

