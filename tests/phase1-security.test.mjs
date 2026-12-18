import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import express from 'express';

import {
  FIREBASE_PROJECT_ID,
  setCertCacheForTesting,
  verifyFirebaseIdToken,
  authorizeAndSignCloudinaryUpload,
} from '../server/cloudinaryAuth.ts';
import { createApiRouter } from '../server.ts';
import { runMigrationWithClients } from '../scripts/migrate-legacy-auth-and-claims.mjs';
import { recordAttendanceAndOpenMeet } from '../src/lib/attendanceService.ts';
import { buildEntitlementDocsFromRules, syncContentEntitlementsWithRetry } from '../src/lib/entitlements.ts';
import {
  normalizePhoneClient,
  isInternalAuthEmailAddress,
  buildPhoneAuthEmailCandidates,
  buildClientPhoneVariants,
  PHONE_AUTH_CAPABILITIES,
} from '../src/lib/phoneUtils.ts';
import {
  attemptDirectPhoneAuthCandidates,
  attemptFirestorePhoneUsersLookup,
  authenticateWithPhoneAndPassword,
  findAccountUniquenessConflicts,
  isCloudFunctionUnavailableError,
  reauthenticateAndChangePassword,
  resolvePhoneLoginEndpoint,
  validatePasswordChangeInputs,
} from '../src/lib/phoneAuth.ts';
import { isUnsignedReceiptFallbackEnabled } from '../src/lib/cloudinaryPolicy.ts';
import {
  buildVideoCatalogPayload,
  mergeCatalogWithFreeVideos,
  sanitizeSafeThumbnailUrl,
  VIDEO_CATALOG_FORBIDDEN_FIELDS,
} from '../src/lib/videoCatalog.ts';
import {
  LOCAL_EMULATOR_FIREBASE_CONFIG,
  resolveFirebaseBootstrapConfig,
} from '../src/lib/firebaseBootstrap.ts';

const require = createRequire(import.meta.url);
const {
  isAdminToken,
  normalizePhoneNumber,
  buildPhoneVariants,
  validatePasswordStrength,
  safeComparePasswords,
  evaluateRateLimitState,
  recordFailedAttemptState,
  authorizeAndSignCloudinary,
} = require('../functions/securityHelpers.js');
const { buildVideoCatalogPayloadServer } = require('../functions/videoCatalogSync.js');
const { createAuthService } = require('../functions/authService.js');
const {
  buildEntitlementDocsFromRules: buildServerEntitlementDocsFromRules,
  syncContentEntitlementsServer,
} = require('../functions/entitlementsSync.js');

// ============================================================================
// In-Memory Stateful Firebase Auth + Firestore + Identity Toolkit Harness
// ============================================================================
const DELETE_SENTINEL = Symbol('DELETE_FIELD');
const SERVER_TS_SENTINEL = () => new Date().toISOString();

function createInMemoryFirebaseEnv() {
  const store = {
    users: new Map(),
    phoneIndex: new Map(),
    authRateLimits: new Map(),
  };
  const authUsers = new Map(); // uid -> { uid, email, password, displayName, emailVerified, customClaims }
  let uidCounter = 1000;
  let fakeNowMs = 1_750_000_000_000;
  let forceIdentityToolkitFail = false;

  const FieldValue = {
    delete: () => DELETE_SENTINEL,
    serverTimestamp: () => SERVER_TS_SENTINEL(),
  };

  function applyPatch(targetObj, patch) {
    const out = { ...targetObj };
    for (const [k, v] of Object.entries(patch)) {
      if (v === DELETE_SENTINEL) {
        delete out[k];
      } else {
        out[k] = v;
      }
    }
    return out;
  }

  function makeDocRef(collName, id) {
    const collMap = store[collName] || (store[collName] = new Map());
    const ref = {
      id,
      async get() {
        const val = collMap.get(id);
        return {
          id,
          ref,
          exists: Boolean(val),
          data: () => (val ? structuredClone(val) : undefined),
        };
      },
      async set(data, options = {}) {
        const existing = options.merge && collMap.get(id) ? collMap.get(id) : {};
        collMap.set(id, applyPatch(existing, data));
      },
      async update(patch) {
        if (!collMap.has(id)) {
          throw new Error(`Document ${collName}/${id} does not exist`);
        }
        collMap.set(id, applyPatch(collMap.get(id), patch));
      },
      async delete() {
        collMap.delete(id);
      },
    };
    return ref;
  }

  let txQueue = Promise.resolve();

  const db = {
    collection(collName) {
      const collMap = store[collName] || (store[collName] = new Map());
      return {
        doc(id) {
          return makeDocRef(collName, id);
        },
        async get() {
          const docs = [];
          for (const [id, data] of collMap.entries()) {
            const ref = makeDocRef(collName, id);
            docs.push({ id, ref, exists: true, data: () => structuredClone(data) });
          }
          return { empty: docs.length === 0, size: docs.length, docs };
        },
        where(field, op, values) {
          return {
            limit(n) {
              return {
                async get() {
                  const docs = [];
                  for (const [id, data] of collMap.entries()) {
                    const matched =
                      op === 'in'
                        ? Array.isArray(values) && values.includes(data[field])
                        : op === '=='
                          ? data[field] === values
                          : false;
                    if (matched) {
                      const ref = makeDocRef(collName, id);
                      docs.push({ id, ref, exists: true, data: () => structuredClone(data) });
                      if (docs.length >= n) break;
                    }
                  }
                  return { empty: docs.length === 0, size: docs.length, docs };
                },
              };
            },
          };
        },
      };
    },
    batch() {
      const queued = [];
      return {
        set(ref, data, opts) {
          queued.push(() => ref.set(data, opts));
        },
        update(ref, patch) {
          queued.push(() => ref.update(patch));
        },
        delete(ref) {
          queued.push(() => ref.delete());
        },
        async commit() {
          for (const fn of queued) {
            await fn();
          }
        },
      };
    },
    async runTransaction(fn) {
      const prev = txQueue;
      let release;
      txQueue = new Promise((res) => {
        release = res;
      });
      await prev;
      try {
        const tx = {
          get: (ref) => ref.get(),
          set: (ref, data, opts) => ref.set(data, opts),
          update: (ref, data) => ref.update(data),
          delete: (ref) => ref.delete(),
        };
        return await fn(tx);
      } finally {
        release();
      }
    },
  };

  const authAdmin = {
    async createUser({ email, password, displayName }) {
      const lower = String(email || '').trim().toLowerCase();
      for (const u of authUsers.values()) {
        if (String(u.email || '').toLowerCase() === lower) {
          const err = new Error('The email address is already in use by another account.');
          err.code = 'auth/email-already-exists';
          throw err;
        }
      }
      const uid = `uid_${++uidCounter}`;
      const rec = {
        uid,
        email: String(email).trim(),
        password,
        displayName,
        emailVerified: false,
        customClaims: {},
      };
      authUsers.set(uid, rec);
      return structuredClone(rec);
    },
    async getUser(uid) {
      const rec = authUsers.get(uid);
      if (!rec) {
        const err = new Error(`No user record for ${uid}`);
        err.code = 'auth/user-not-found';
        throw err;
      }
      return structuredClone(rec);
    },
    async getUserByEmail(email) {
      const lower = String(email || '').trim().toLowerCase();
      for (const rec of authUsers.values()) {
        if (String(rec.email || '').trim().toLowerCase() === lower) {
          return structuredClone(rec);
        }
      }
      const err = new Error(`No user record for ${email}`);
      err.code = 'auth/user-not-found';
      throw err;
    },
    async updateUser(uid, patch) {
      const rec = authUsers.get(uid);
      if (!rec) throw new Error('auth/user-not-found');
      Object.assign(rec, patch);
      return structuredClone(rec);
    },
    async deleteUser(uid) {
      authUsers.delete(uid);
    },
    async setCustomUserClaims(uid, claims) {
      const rec = authUsers.get(uid);
      if (!rec) throw new Error('auth/user-not-found');
      rec.customClaims = { ...claims };
    },
    async createCustomToken(uid, claims) {
      return `custom_tok_${uid}_${claims?.role || 'student'}`;
    },
  };

  async function verifyEmailPasswordFn(email, password) {
    if (forceIdentityToolkitFail) {
      return { configured: true, valid: false };
    }
    const lower = String(email || '').trim().toLowerCase();
    for (const u of authUsers.values()) {
      if (String(u.email || '').toLowerCase() === lower && u.password === password) {
        return { configured: true, valid: true, localId: u.uid };
      }
    }
    return { configured: true, valid: false };
  }

  function createError(code, message) {
    const err = new Error(message);
    err.code = code;
    return err;
  }

  const service = createAuthService({
    authAdmin,
    db,
    FieldValue,
    verifyEmailPasswordFn,
    nowFn: () => fakeNowMs,
    createError,
  });

  return {
    store,
    authUsers,
    db,
    authAdmin,
    FieldValue,
    verifyEmailPasswordFn,
    service,
    advanceMs: (ms) => {
      fakeNowMs += ms;
    },
    setForceToolkitFail: (val) => {
      forceIdentityToolkitFail = val;
    },
  };
}

// ============================================================================
// RSA Keypair for RS256 Cloudinary Auth Tests
// ============================================================================
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

function createSignedJwt(payloadOverrides = {}, kid = 'test-kid-1', customPrivateKey = privateKey) {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid, typ: 'JWT' };
  const payload = {
    iss: `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`,
    aud: FIREBASE_PROJECT_ID,
    auth_time: nowSec - 10,
    sub: 'student-uid-123',
    user_id: 'student-uid-123',
    iat: nowSec - 10,
    exp: nowSec + 3600,
    email: 'student@example.com',
    email_verified: true,
    ...payloadOverrides,
  };
  const h = Buffer.from(JSON.stringify(header)).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${h}.${p}`);
  signer.end();
  const sig = signer.sign(customPrivateKey, 'base64url');
  return `${h}.${p}.${sig}`;
}

test('server/cloudinaryAuth: verifies valid RS256 Firebase ID Token and rejects expired/wrong-aud/tampered tokens', async () => {
  setCertCacheForTesting({ 'test-kid-1': publicKey });
  try {
    const validToken = createSignedJwt({ sub: 'user-xyz', role: 'student' });
    const decoded = await verifyFirebaseIdToken(validToken);
    assert.equal(decoded.uid, 'user-xyz');
    assert.equal(decoded.role, 'student');

    const parts = validToken.split('.');
    const tamperedPayload = Buffer.from(
      JSON.stringify({ sub: 'admin', role: 'admin', exp: Math.floor(Date.now() / 1000) + 3600 })
    ).toString('base64url');
    await assert.rejects(
      () => verifyFirebaseIdToken(`${parts[0]}.${tamperedPayload}.${parts[2]}`),
      /Invalid Firebase ID token signature/
    );

    const expired = createSignedJwt({ exp: Math.floor(Date.now() / 1000) - 60 });
    await assert.rejects(() => verifyFirebaseIdToken(expired), /expired/);

    const wrongAud = createSignedJwt({ aud: 'other-project' });
    await assert.rejects(() => verifyFirebaseIdToken(wrongAud), /audience mismatch/);

    const directRes = authorizeAndSignCloudinaryUpload({
      publicId: 'lesson_test1_exam',
      decodedToken: { uid: 'a1', email_verified: true, role: 'admin', admin: true },
      apiSecret: 'direct_sec',
      apiKey: 'k1',
      cloudName: 'c1',
      nowSec: 1700000000,
    });
    assert.equal(directRes.ok, true);
  } finally {
    setCertCacheForTesting(null);
  }
});

test('server.ts /api/cloudinary/sign: enforces auth, RBAC, and strict public_id patterns end-to-end', async () => {
  process.env.CLOUDINARY_API_SECRET = 'unit_test_cloudinary_secret_only';
  process.env.CLOUDINARY_API_KEY = '999888777';
  process.env.CLOUDINARY_CLOUD_NAME = 'test-cloud';
  setCertCacheForTesting({ 'test-kid-1': publicKey });

  const app = express();
  app.use(express.json());
  app.use(createApiRouter());

  const server = app.listen(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const unauthRes = await fetch(`${baseUrl}/api/cloudinary/sign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ public_id: 'lesson_123_exam' }),
    });
    assert.equal(unauthRes.status, 401);

    const studentToken = createSignedJwt({ sub: 'student_1', role: 'student' });
    const studentLessonRes = await fetch(`${baseUrl}/api/cloudinary/sign`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${studentToken}`,
      },
      body: JSON.stringify({ public_id: 'lesson_abc_exam' }),
    });
    assert.equal(studentLessonRes.status, 403);

    const unverifiedAdmin = createSignedJwt({
      sub: 'unverified_1',
      email: 'academy.masartamayoz@gmail.com',
      email_verified: false,
    });
    const unverifiedRes = await fetch(`${baseUrl}/api/cloudinary/sign`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${unverifiedAdmin}`,
      },
      body: JSON.stringify({ public_id: 'lesson_abc_exam' }),
    });
    assert.equal(unverifiedRes.status, 403);

    const fakeAdmin = createSignedJwt({
      sub: 'fake_1',
      email: 'admin@admin.com',
      email_verified: true,
    });
    const fakeAdminRes = await fetch(`${baseUrl}/api/cloudinary/sign`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${fakeAdmin}`,
      },
      body: JSON.stringify({ public_id: 'lesson_abc_exam' }),
    });
    assert.equal(fakeAdminRes.status, 403);

    const crossReceiptRes = await fetch(`${baseUrl}/api/cloudinary/sign`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${studentToken}`,
      },
      body: JSON.stringify({ public_id: 'receipt_victimUid99_1710000000000' }),
    });
    assert.equal(crossReceiptRes.status, 403);

    const badIdRes = await fetch(`${baseUrl}/api/cloudinary/sign`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${studentToken}`,
      },
      body: JSON.stringify({ public_id: 'arbitrary_overwrite_target' }),
    });
    assert.equal(badIdRes.status, 400);

    const adminToken = createSignedJwt({
      sub: 'admin_1',
      role: 'admin',
      admin: true,
    });
    const adminLessonRes = await fetch(`${baseUrl}/api/cloudinary/sign`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ public_id: 'lesson_math7_exam' }),
    });
    assert.equal(adminLessonRes.status, 200);
    const adminPayload = await adminLessonRes.json();
    assert.equal(adminPayload.overwrite, true);
    assert.equal(adminPayload.invalidate, true);

    const ownReceiptId = 'receipt_student_1_1710000000000';
    const ownReceiptRes = await fetch(`${baseUrl}/api/cloudinary/sign`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${studentToken}`,
      },
      body: JSON.stringify({ public_id: ownReceiptId }),
    });
    assert.equal(ownReceiptRes.status, 200);
    const receiptPayload = await ownReceiptRes.json();
    assert.equal(receiptPayload.overwrite, false);
    assert.equal(receiptPayload.invalidate, false);
  } finally {
    setCertCacheForTesting(null);
    server.close();
  }
});

test('functions/securityHelpers.js: validates admin claims, phone normalization, password rules, rate limit, and Cloudinary signing', () => {
  assert.equal(isAdminToken({ uid: 'u1', role: 'admin' }), true);
  assert.equal(isAdminToken({ uid: 'XaJrcf366oPDaeqJkAFtWSiyuJ03' }), true);
  assert.equal(
    isAdminToken({ uid: 'u2', email: 'academy.masartamayoz@gmail.com', email_verified: true }),
    true
  );
  assert.equal(
    isAdminToken({ uid: 'u2', email: 'academy.masartamayoz@gmail.com', email_verified: false }),
    false
  );
  assert.equal(
    isAdminToken({ uid: 'u3', email: 'admin@admin.com', email_verified: true }),
    false
  );

  // Canonical Phone Normalization across variants
  assert.equal(normalizePhoneNumber('98 346 706', '+216'), '+21698346706');
  assert.equal(normalizePhoneNumber('00216-98.346.706', '+216'), '+21698346706');
  assert.equal(normalizePhoneNumber('21698346706', '+216'), '+21698346706');
  assert.equal(normalizePhoneNumber('+33 6 12 34 56 78', '+216'), '+33612345678');
  assert.equal(normalizePhoneNumber('123', '+216'), null);

  const variants = buildPhoneVariants('98 346 706', '+216');
  assert.ok(variants.includes('+21698346706'));
  assert.ok(variants.includes('21698346706'));
  assert.ok(variants.includes('98346706'));
  assert.ok(variants.includes('0021698346706'));

  // Password strength rules
  assert.equal(validatePasswordStrength('12345', '+21698346706').ok, false);
  assert.equal(validatePasswordStrength('98346706', '+21698346706').ok, false);
  assert.equal(validatePasswordStrength('111111', '+21698346706').ok, false);
  assert.equal(validatePasswordStrength('phone_auth_98346706_secure_pwd_2026', '+21698346706').ok, false);
  assert.equal(validatePasswordStrength('Masar#2026!', '+21698346706').ok, true);

  assert.equal(safeComparePasswords('MySecret#123', 'MySecret#123'), true);
  assert.equal(safeComparePasswords('MySecret#123', 'WrongPass!'), false);

  // Rate limit helper check
  let rl = null;
  for (let i = 0; i < 4; i++) {
    const res = recordFailedAttemptState(rl, 1000 + i * 100, { maxAttempts: 5 });
    assert.equal(res.locked, false);
    rl = res.nextRecord;
  }
  const fifth = recordFailedAttemptState(rl, 2000, { maxAttempts: 5, lockoutMs: 60_000 });
  assert.equal(fifth.locked, true);
  assert.equal(evaluateRateLimitState(fifth.nextRecord, 5000).allowed, false);
  assert.equal(evaluateRateLimitState(fifth.nextRecord, 70_000).allowed, true);

  const denied = authorizeAndSignCloudinary({
    publicId: 'lesson_99_correction',
    decodedToken: { uid: 't1', role: 'teacher' },
    secret: 'sec',
    apiKey: 'k',
    cloudName: 'c',
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.status, 403);
});

test('Phone+Password Registration & Login (Student + Parent) works WITHOUT OTP/SMS and blocks duplicate phones & role escalation', async () => {
  const env = createInMemoryFirebaseEnv();

  // 1. Register Student purely with Phone + Password (NO email, NO SMS/OTP)
  const studentReg = await env.service.registerWithPhoneAndPassword({
    firstName: 'أحمد',
    lastName: 'التونسي',
    phone: '98 346 706',
    countryDialCode: '+216',
    password: 'StrongStudent#2026',
    userType: 'student',
    level: '9',
    birthDate: '2011-04-12',
    wilaya: 'تونس',
  });

  assert.ok(studentReg.uid);
  assert.equal(studentReg.role, 'student');
  assert.ok(studentReg.customToken.includes(studentReg.uid));

  const studentDoc = env.store.users.get(studentReg.uid);
  assert.equal(studentDoc.userType, 'student');
  assert.equal(studentDoc.subscriptionStatus, 'inactive');
  assert.equal(studentDoc.phone, '+21698346706');
  assert.equal(studentDoc.email, '');
  assert.equal(studentDoc.phoneVerified, false);
  assert.equal('password' in studentDoc, false, 'Must NEVER store plaintext password in Firestore');
  assert.equal(env.store.phoneIndex.get('21698346706')?.uid, studentReg.uid);

  const studentAuth = env.authUsers.get(studentReg.uid);
  assert.equal(studentAuth.customClaims.role, 'student');
  assert.equal(studentAuth.customClaims.admin, false);
  assert.ok(studentAuth.email.endsWith('@phone-auth.masartamayoz.internal'));

  // 2. Register Parent with Phone + Password (without OTP)
  const parentReg = await env.service.registerWithPhoneAndPassword({
    firstName: 'كريم',
    lastName: 'التونسي',
    phone: '22 555 888',
    countryDialCode: '+216',
    password: 'StrongParent#2026',
    userType: 'parent',
    wilaya: 'صفاقس',
  });
  assert.equal(parentReg.role, 'parent');
  assert.equal('password' in env.store.users.get(parentReg.uid), false);

  // 3. Login both Student & Parent via Phone + Password (different phone formatting)
  const studentLogin = await env.service.performPhonePasswordLogin({
    phone: '00216 98 346 706',
    countryDialCode: '+216',
    password: 'StrongStudent#2026',
  });
  assert.equal(studentLogin.role, 'student');
  assert.equal(studentLogin.requiresPasswordUpgrade, false);

  const parentLogin = await env.service.performPhonePasswordLogin({
    phone: '+21622555888',
    countryDialCode: '+216',
    password: 'StrongParent#2026',
  });
  assert.equal(parentLogin.role, 'parent');

  // 4. Reject duplicate phone number across ALL formats without leaking PII
  const countBeforeDup = env.authUsers.size;
  for (const dupInput of ['+21698346706', '0021698346706', '21698346706', '98346706']) {
    await assert.rejects(
      () =>
        env.service.registerWithPhoneAndPassword({
          firstName: 'محتال',
          lastName: 'مكرر',
          phone: dupInput,
          countryDialCode: '+216',
          password: 'OtherPassword#99',
          userType: 'student',
          level: '7',
          birthDate: '2012-01-01',
          wilaya: 'أريانة',
        }),
      (err) => {
        assert.equal(err.code, 'already-exists');
        assert.equal(err.message.includes(studentReg.uid), false, 'Must NOT leak UID');
        assert.equal(err.message.includes('أحمد'), false, 'Must NOT leak owner name');
        assert.equal(err.message.includes(studentAuth.email), false, 'Must NOT leak internal email');
        return true;
      }
    );
  }
  assert.equal(env.authUsers.size, countBeforeDup, 'No orphan Auth user should remain after rejected duplicate');

  // 5. Reject privilege escalation on registration (`admin` / `teacher`)
  for (const forbiddenRole of ['admin', 'teacher']) {
    await assert.rejects(
      () =>
        env.service.registerWithPhoneAndPassword({
          firstName: 'اختبار',
          lastName: 'صلاحية',
          phone: '55111222',
          countryDialCode: '+216',
          password: 'ValidPass#2026',
          userType: forbiddenRole,
          wilaya: 'تونس',
        }),
      (err) => err.code === 'permission-denied'
    );
  }
});

test('Brute-force rate limiting locks repeated failed Phone+Password attempts and resets on expiry/success', async () => {
  const env = createInMemoryFirebaseEnv();
  await env.service.registerWithPhoneAndPassword({
    firstName: 'سارة',
    lastName: 'المهذبي',
    phone: '29123456',
    countryDialCode: '+216',
    password: 'RealPassword#77',
    userType: 'student',
    level: '1sec',
    birthDate: '2010-05-05',
    wilaya: 'نابل',
  });

  // 4 failures -> unauthenticated, 5th -> resource-exhausted lockout
  for (let i = 1; i <= 4; i++) {
    await assert.rejects(
      () =>
        env.service.performPhonePasswordLogin({
          phone: '29123456',
          countryDialCode: '+216',
          password: `WrongPass_${i}`,
        }),
      (err) => err.code === 'unauthenticated'
    );
  }

  await assert.rejects(
    () =>
      env.service.performPhonePasswordLogin({
        phone: '29123456',
        countryDialCode: '+216',
        password: 'WrongPass_5',
      }),
    (err) => err.code === 'resource-exhausted'
  );

  // Even the correct password is blocked while locked out!
  await assert.rejects(
    () =>
      env.service.performPhonePasswordLogin({
        phone: '29123456',
        countryDialCode: '+216',
        password: 'RealPassword#77',
      }),
    (err) => err.code === 'resource-exhausted'
  );

  // After 16 minutes, lockout clears and valid login succeeds
  env.advanceMs(16 * 60 * 1000);
  const res = await env.service.performPhonePasswordLogin({
    phone: '29123456',
    countryDialCode: '+216',
    password: 'RealPassword#77',
  });
  assert.equal(res.role, 'student');
});

test('Legacy @phone.masartamayoz.com accounts preserve UID & work safely with Identity Toolkit verification before deleting users.password', async () => {
  const env = createInMemoryFirebaseEnv();

  // Seed legacy user: UID preserved, synthetic @phone.masartamayoz.com email, old Auth password != Firestore password
  const legacyUid = 'legacy-uid-999';
  env.authUsers.set(legacyUid, {
    uid: legacyUid,
    email: '21999888@phone.masartamayoz.com',
    password: 'phone_auth_21999888_secure_pwd_2026',
    displayName: 'يوسف القديم',
    emailVerified: false,
    customClaims: {},
  });
  env.store.users.set(legacyUid, {
    uid: legacyUid,
    firstName: 'يوسف',
    lastName: 'القديم',
    email: '21999888@phone.masartamayoz.com',
    phone: '+21621999888',
    password: 'UserRealOldPass99',
    userType: 'student',
    subscriptionStatus: 'active',
  });

  // 1. Must reject phone number with wrong password (never trust phone alone, never allow synthetic pwd)
  await assert.rejects(
    () =>
      env.service.performPhonePasswordLogin({
        phone: '21999888',
        countryDialCode: '+216',
        password: 'phone_auth_21999888_secure_pwd_2026',
      }),
    (err) => err.code === 'unauthenticated'
  );

  // 2. If Identity Toolkit verification fails during migration, users.password MUST NOT be deleted
  env.setForceToolkitFail(true);
  const unverifiedAttempt = await env.service.performPhonePasswordLogin({
    phone: '21999888',
    countryDialCode: '+216',
    password: 'UserRealOldPass99',
  });
  assert.equal(unverifiedAttempt.migrated, false);
  assert.equal('password' in env.store.users.get(legacyUid), true, 'Password field preserved when verification fails');

  // 3. When Identity Toolkit verification succeeds, migrate & delete users.password while preserving UID + email
  env.setForceToolkitFail(false);
  const migratedLogin = await env.service.performPhonePasswordLogin({
    phone: '21999888',
    countryDialCode: '+216',
    password: 'UserRealOldPass99',
  });
  assert.equal(migratedLogin.migrated, true);
  assert.ok(migratedLogin.customToken.includes(legacyUid));
  assert.equal(env.authUsers.get(legacyUid).email, '21999888@phone.masartamayoz.com');
  assert.equal('password' in env.store.users.get(legacyUid), false);
  assert.equal(env.store.phoneIndex.get('21621999888')?.uid, legacyUid);

  // 4. Subsequent login uses Path B (Firebase Auth Identity Toolkit) seamlessly
  const secondLogin = await env.service.performPhonePasswordLogin({
    phone: '21 999 888',
    countryDialCode: '+216',
    password: 'UserRealOldPass99',
  });
  assert.equal(secondLogin.migrated, false);
  assert.equal(secondLogin.role, 'student');
});

test('Legacy weak (<6 char) password preserves access via progressive upgrade without locking user out', async () => {
  const env = createInMemoryFirebaseEnv();
  const weakUid = 'legacy-weak-111';
  env.authUsers.set(weakUid, {
    uid: weakUid,
    email: '25444333@phone.masartamayoz.com',
    password: 'phone_auth_25444333_secure_pwd_2026',
    displayName: 'تلميذ قديم',
    emailVerified: false,
    customClaims: {},
  });
  env.store.users.set(weakUid, {
    uid: weakUid,
    firstName: 'تلميذ',
    lastName: 'قديم',
    email: '25444333@phone.masartamayoz.com',
    phone: '+21625444333',
    password: '1234',
    userType: 'student',
    subscriptionStatus: 'inactive',
  });

  // Login works and signals requiresPasswordUpgrade=true without deleting `users.password`
  const loginRes = await env.service.performPhonePasswordLogin({
    phone: '25444333',
    countryDialCode: '+216',
    password: '1234',
  });
  assert.equal(loginRes.requiresPasswordUpgrade, true);
  assert.equal(env.store.users.get(weakUid).password, '1234');

  // Upgrade password progressively to >= 6 chars -> verified & cleans up `users.password`
  const upgradeRes = await env.service.upgradeLegacyPassword(weakUid, {
    currentPassword: '1234',
    newPassword: 'UpgradedPassword#2026',
  });
  assert.equal(upgradeRes.success, true);
  assert.equal('password' in env.store.users.get(weakUid), false);

  const postUpgradeLogin = await env.service.performPhonePasswordLogin({
    phone: '25444333',
    countryDialCode: '+216',
    password: 'UpgradedPassword#2026',
  });
  assert.equal(postUpgradeLogin.requiresPasswordUpgrade, false);
});

test('Google onboarding atomic phone check and non-destructive migration script dry-run/apply', async () => {
  const env = createInMemoryFirebaseEnv();

  // Existing student owns +21620111222
  await env.service.registerWithPhoneAndPassword({
    firstName: 'أمين',
    lastName: 'الزواري',
    phone: '20111222',
    countryDialCode: '+216',
    password: 'UserPassword#1',
    userType: 'student',
    level: '8',
    birthDate: '2011-08-08',
    wilaya: 'سوسة',
  });

  // Google user authenticated via OAuth
  const googleUid = 'google-uid-555';
  env.authUsers.set(googleUid, {
    uid: googleUid,
    email: 'parent.google@gmail.com',
    password: null,
    displayName: 'نادية بن صالح',
    emailVerified: true,
    customClaims: {},
  });

  // Trying to claim duplicate phone rejected with zero PII
  await assert.rejects(
    () =>
      env.service.claimPhoneAndCompleteGoogleProfile(googleUid, {
        firstName: 'نادية',
        lastName: 'بن صالح',
        phone: '20 111 222',
        countryDialCode: '+216',
        userType: 'parent',
        wilaya: 'تونس',
      }),
    (err) => err.code === 'already-exists'
  );

  // Claiming unique phone succeeds
  const googleDone = await env.service.claimPhoneAndCompleteGoogleProfile(googleUid, {
    firstName: 'نادية',
    lastName: 'بن صالح',
    phone: '20 999 000',
    countryDialCode: '+216',
    userType: 'parent',
    wilaya: 'تونس',
  });
  assert.equal(googleDone.success, true);
  assert.equal(googleDone.role, 'parent');
  assert.equal(env.store.phoneIndex.get('21620999000')?.uid, googleUid);

  // Seed legacy user + weak legacy user for migration script verification
  env.authUsers.set('mig-ok', {
    uid: 'mig-ok',
    email: '27111222@phone.masartamayoz.com',
    password: 'old',
    emailVerified: false,
    customClaims: {},
  });
  env.store.users.set('mig-ok', {
    uid: 'mig-ok',
    userType: 'teacher',
    phone: '27111222',
    password: 'GoodLegacyPassword#1',
  });

  env.authUsers.set('mig-weak', {
    uid: 'mig-weak',
    email: '27333444@phone.masartamayoz.com',
    password: 'old',
    emailVerified: false,
    customClaims: {},
  });
  env.store.users.set('mig-weak', {
    uid: 'mig-weak',
    userType: 'student',
    phone: '27333444',
    password: '123',
  });

  // Dry-run must NOT mutate Firestore
  const dryStats = await runMigrationWithClients({
    authAdmin: env.authAdmin,
    db: env.db,
    FieldValue: env.FieldValue,
    verifyEmailPasswordFn: env.verifyEmailPasswordFn,
    isApply: false,
  });
  assert.equal(dryStats.mode, 'DRY_RUN');
  assert.equal(dryStats.passwordsVerifiedAndRemoved, 1);
  assert.equal(dryStats.weakLegacyPasswordsPreserved, 1);
  assert.equal('password' in env.store.users.get('mig-ok'), true);

  // Apply updates Claims, verifies Auth signIn before deleting >=6-char password, preserves <6-char password, backfills phoneIndex
  const applyStats = await runMigrationWithClients({
    authAdmin: env.authAdmin,
    db: env.db,
    FieldValue: env.FieldValue,
    verifyEmailPasswordFn: env.verifyEmailPasswordFn,
    isApply: true,
  });
  assert.equal(applyStats.mode, 'APPLY');
  assert.equal(applyStats.passwordsVerifiedAndRemoved, 1);
  assert.equal(applyStats.weakLegacyPasswordsPreserved, 1);
  assert.equal('password' in env.store.users.get('mig-ok'), false);
  assert.equal(env.store.users.get('mig-weak').password, '123');
  assert.equal(env.authUsers.get('mig-ok').customClaims.role, 'teacher');
  assert.equal(env.store.phoneIndex.get('21627111222')?.uid, 'mig-ok');
  assert.equal(env.store.phoneIndex.get('21627333444')?.uid, 'mig-weak');
});

test('firestore.rules static zero-trust, phone immutability, and server-only collection verification', () => {
  const rules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');

  let balance = 0;
  for (const ch of rules) {
    if (ch === '{') balance++;
    if (ch === '}') balance--;
    assert.ok(balance >= 0, 'Unbalanced closing brace in firestore.rules');
  }
  assert.equal(balance, 0, 'Unclosed brace in firestore.rules');

  assert.match(rules, /match \/\s*\{document=\*\*\}\s*\{\s*allow read, write: if false;/);
  assert.equal(rules.includes('admin@admin.com'), false, 'admin@admin.com must not exist in rules');
  assert.match(rules, /email_verified.*==\s*true/);

  const passwordGuards = rules.match(/!\('password' in incoming\(\)\)/g) || [];
  assert.ok(passwordGuards.length >= 2, 'Password field must be forbidden on self user create and update');

  // Verify `phone` is NOT writable in self profile updates
  const selfUpdateSection = rules.slice(
    rules.indexOf('function isValidSelfUserUpdate()'),
    rules.indexOf('function isValidAttendanceCreate()')
  );
  assert.equal(
    selfUpdateSection.includes("'phone'"),
    false,
    'Client self-update must NOT allow modifying phone without verification'
  );

  // Verify phoneIndex and authRateLimits are locked to server-only (allow read, write: if false)
  assert.match(rules, /match \/phoneIndex\/\{phoneKey\}\s*\{\s*allow read, write: if false;/);
  assert.match(rules, /match \/authRateLimits\/\{limitKey\}\s*\{\s*allow read, write: if false;/);

  for (const coll of [
    'users',
    'wallets',
    'attendance',
    'groups',
    'videos',
    'receipts',
    'payoutRequests',
    'messages',
    'teacherSessions',
    'parentChildren',
    'transactions',
    'contentAccessRules',
    'freeOfferRules',
    'contacts',
    'phoneIndex',
    'authRateLimits',
  ]) {
    assert.ok(rules.includes(`match /${coll}/`), `Missing rules for collection: ${coll}`);
  }

  assert.equal(/allow\s+read\s*:\s*if\s+true/.test(rules), false, 'Public collection read must not exist');
});

test('frontend & backup static audit: no OTP requirement, no synthetic passwords, phone readOnly in Profile, zero secrets in backups', () => {
  const srcDir = path.resolve(process.cwd(), 'src');
  const walk = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walk(full));
      else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
    }
    return out;
  };

  for (const file of walk(srcDir)) {
    const content = fs.readFileSync(file, 'utf8');
    const rel = path.relative(process.cwd(), file);
    assert.equal(content.includes('getSyntheticEmail'), false, `Synthetic email found in ${rel}`);
    assert.equal(content.includes('getSyntheticPassword'), false, `Synthetic password found in ${rel}`);
    assert.equal(content.includes('admin@admin.com'), false, `admin@admin.com found in ${rel}`);
    assert.equal(content.includes('RecaptchaVerifier'), false, `Active RecaptchaVerifier OTP found in ${rel}`);
    assert.equal(content.includes('signInWithPhoneNumber'), false, `Active SMS OTP signInWithPhoneNumber found in ${rel}`);
    assert.equal(
      /from\s+['"]@capacitor\//.test(content),
      false,
      `Static @capacitor/* import found in shared root ${rel}`
    );
  }

  // Profile.tsx must not send `phone` to updateDoc
  const profileSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/pages/Profile.tsx'), 'utf8');
  assert.equal(/updateData[\s\S]*phone\s*:/.test(profileSrc), false, 'Profile must not write phone in updateDoc');

  // Firebase Auth initialization must handle Capacitor native indexedDBLocalPersistence conditionally
  const firebaseSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/firebase.ts'), 'utf8');
  assert.ok(firebaseSrc.includes('initializeAuth') && firebaseSrc.includes('indexedDBLocalPersistence'));

  // Disabled SMS OTP reset in functions/index.js
  const fnIndexSrc = fs.readFileSync(path.resolve(process.cwd(), 'functions/index.js'), 'utf8');
  assert.ok(
    fnIndexSrc.includes('exports.completePhonePasswordReset') &&
      fnIndexSrc.includes('failed-precondition'),
    'completePhonePasswordReset must reject phone-only resets while SMS OTP is disabled'
  );

  // Backups directory must not contain .env files
  const backupsDir = path.resolve(process.cwd(), 'backups');
  if (fs.existsSync(backupsDir)) {
    const checkBackups = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) checkBackups(p);
        else assert.equal(e.name.startsWith('.env'), false, `Secret file ${p} must not exist in backups`);
      }
    };
    checkBackups(backupsDir);
  }
});

// ============================================================================
// Phase 1 Audit Remediation Tests (Multi-Level Rate Limit, Concurrency, Attendance, Entitlements, Diagnostics)
// ============================================================================

test('Multi-level rate limit prevents single-IP DoS lockout against legitimate users while blocking brute-force and storing no raw IP', async () => {
  const env = createInMemoryFirebaseEnv();
  await env.service.registerWithPhoneAndPassword(
    {
      firstName: 'ياسين',
      lastName: 'المرابط',
      phone: '50123456',
      countryDialCode: '+216',
      password: 'VictimRealPassword#2026',
      userType: 'student',
      level: '9',
      birthDate: '2011-01-15',
      wilaya: 'تونس',
    },
    { clientIp: '203.0.113.10' }
  );

  const attackerIp = '198.51.100.77';
  const victimIp = '203.0.113.10';

  // Attacker fails 4 times -> unauthenticated; 5th fails -> Attacker IP is locked out
  for (let i = 0; i < 4; i++) {
    await assert.rejects(
      () =>
        env.service.performPhonePasswordLogin({
          phone: '50123456',
          countryDialCode: '+216',
          password: `AttackerGuess_${i}`,
          clientIp: attackerIp,
        }),
      (err) => err.code === 'unauthenticated'
    );
  }
  await assert.rejects(
    () =>
      env.service.performPhonePasswordLogin({
        phone: '50123456',
        countryDialCode: '+216',
        password: 'AttackerGuess_5',
        clientIp: attackerIp,
      }),
    (err) => err.code === 'resource-exhausted'
  );

  // Even 10 extra attempts from attacker IP stay blocked and do NOT poison distributed victim budget
  await assert.rejects(
    () =>
      env.service.performPhonePasswordLogin({
        phone: '50123456',
        countryDialCode: '+216',
        password: 'AttackerGuess_6',
        clientIp: attackerIp,
      }),
    (err) => err.code === 'resource-exhausted'
  );

  // Confirm zero raw IPs are stored in authRateLimits keys or docs
  for (const [k, v] of env.store.authRateLimits.entries()) {
    assert.equal(k.includes(attackerIp), false, 'Must NEVER store raw attacker IP in doc key');
    assert.equal(JSON.stringify(v).includes(attackerIp), false, 'Must NEVER store raw IP in doc data');
  }

  // Legitimate victim logging in from another IP is NOT locked out!
  const victimLogin = await env.service.performPhonePasswordLogin({
    phone: '50123456',
    countryDialCode: '+216',
    password: 'VictimRealPassword#2026',
    clientIp: victimIp,
  });
  assert.equal(victimLogin.role, 'student');

  // Distributed brute-force across multiple IPs hitting 20 failures DOES lock phone-wide safeguard
  for (let ipIdx = 1; ipIdx <= 4; ipIdx++) {
    const botIp = `192.0.2.${ipIdx}`;
    for (let attempt = 1; attempt <= 5; attempt++) {
      await assert.rejects(
        () =>
          env.service.performPhonePasswordLogin({
            phone: '50123456',
            countryDialCode: '+216',
            password: `BotGuess_${ipIdx}_${attempt}`,
            clientIp: botIp,
          }),
        (err) => err.code === 'unauthenticated' || err.code === 'resource-exhausted'
      );
    }
  }
  await assert.rejects(
    () =>
      env.service.performPhonePasswordLogin({
        phone: '50123456',
        countryDialCode: '+216',
        password: 'VictimRealPassword#2026',
        clientIp: victimIp,
      }),
    (err) => err.code === 'resource-exhausted'
  );
});

test('Concurrency: parallel registrations and child/admin creations on the same phone allow only 1 winner without orphan Auth users', async () => {
  const env = createInMemoryFirebaseEnv();

  const regResults = await Promise.allSettled([
    env.service.registerWithPhoneAndPassword({
      firstName: 'أول',
      lastName: 'سباق',
      phone: '98 111 222',
      countryDialCode: '+216',
      password: 'RacePassword#1',
      userType: 'student',
      level: '7',
      birthDate: '2012-03-03',
      wilaya: 'تونس',
    }),
    env.service.registerWithPhoneAndPassword({
      firstName: 'ثاني',
      lastName: 'سباق',
      phone: '+21698111222',
      countryDialCode: '+216',
      password: 'RacePassword#2',
      userType: 'student',
      level: '7',
      birthDate: '2012-03-03',
      wilaya: 'تونس',
    }),
  ]);

  const regFulfilled = regResults.filter((r) => r.status === 'fulfilled');
  const regRejected = regResults.filter((r) => r.status === 'rejected');
  assert.equal(regFulfilled.length, 1);
  assert.equal(regRejected.length, 1);
  assert.equal(regRejected[0].reason.code, 'already-exists');
  assert.equal(env.authUsers.size, 1, 'Loser must NOT leave an orphan Firebase Auth user');

  // Child account concurrency
  await env.store.users.set('parent-race-1', { userType: 'parent', subscriptionStatus: 'active', planId: 'monthly' });
  const childResults = await Promise.allSettled([
    env.service.createChildAccount('parent-race-1', {
      firstName: 'ابن1',
      lastName: 'عائلة',
      phone: '22333444',
      password: 'ChildPass#2026',
    }),
    env.service.createChildAccount('parent-race-1', {
      firstName: 'ابن2',
      lastName: 'عائلة',
      phone: '0021622333444',
      password: 'ChildPass#2026',
    }),
  ]);
  assert.equal(childResults.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(childResults.filter((r) => r.status === 'rejected').length, 1);
  assert.equal(env.authUsers.size, 2);
});

test('createChildAccount, adminCreateUser & adminUpdateUserPhone: password validation, +216/216 normalization, rollback, and atomic phone swap', async () => {
  const env = createInMemoryFirebaseEnv();
  env.store.users.set('parent-1', { userType: 'parent', subscriptionStatus: 'inactive' });

  // Weak password rejected in child & admin creation
  for (const weakPwd of ['12345', '111111', '98555666', 'phone_auth_98555666_secure']) {
    await assert.rejects(
      () =>
        env.service.createChildAccount('parent-1', {
          firstName: 'تلميذ',
          lastName: 'تجربة',
          phone: '98555666',
          password: weakPwd,
        }),
      (err) => err.code === 'invalid-argument'
    );
    await assert.rejects(
      () =>
        env.service.adminCreateUser({
          firstName: 'أستاذ',
          lastName: 'تجربة',
          phone: '98555666',
          password: weakPwd,
          userType: 'teacher',
        }),
      (err) => err.code === 'invalid-argument'
    );
  }

  // Client phone normalization never double-prefixes 216
  assert.equal(normalizePhoneClient('21698346706', '+216'), '+21698346706');
  assert.equal(normalizePhoneClient('98346706', '+216'), '+21698346706');
  assert.equal(normalizePhoneClient('0021698346706', '+216'), '+21698346706');
  assert.equal(normalizePhoneClient('0612345678', '+33'), '+330612345678'.replace('+3306', '+3306'));

  // Create two users cleanly via adminCreateUser
  const u1 = await env.service.adminCreateUser({
    firstName: 'أول',
    lastName: 'مستخدم',
    phone: '21698346706',
    countryDialCode: '+216',
    password: 'StrongAdminUser#1',
    userType: 'student',
  });
  assert.equal(u1.phone, '+21698346706');
  assert.equal(env.store.phoneIndex.get('21698346706')?.uid, u1.uid);

  const u2 = await env.service.adminCreateUser({
    firstName: 'ثاني',
    lastName: 'مستخدم',
    phone: '24000111',
    countryDialCode: '+216',
    password: 'StrongAdminUser#2',
    userType: 'parent',
  });

  // Attempting to update u2 phone to u1's phone rejects and leaves u2 & u1 intact
  await assert.rejects(
    () =>
      env.service.adminUpdateUserPhone({
        targetUid: u2.uid,
        phone: '98 346 706',
        countryDialCode: '+216',
      }),
    (err) => err.code === 'already-exists'
  );
  assert.equal(env.store.phoneIndex.get('21698346706')?.uid, u1.uid);
  assert.equal(env.store.phoneIndex.get('21624000111')?.uid, u2.uid);
  assert.equal(env.store.users.get(u2.uid).phone, '+21624000111');

  // Updating u2 phone to a free number reserves new phoneIndex AND releases old phoneIndex
  const swapped = await env.service.adminUpdateUserPhone({
    targetUid: u2.uid,
    phone: '29 888 999',
    countryDialCode: '+216',
  });
  assert.equal(swapped.phone, '+21629888999');
  assert.equal(env.store.phoneIndex.has('21624000111'), false);
  assert.equal(env.store.phoneIndex.get('21629888999')?.uid, u2.uid);
  assert.equal(env.store.users.get(u2.uid).phoneKey, '21629888999');
});

test('attendanceService opens Meet link even if Firestore attendance creation fails', async () => {
  const openedUrls = [];
  const resFail = await recordAttendanceAndOpenMeet(
    {
      userId: 'free-student-1',
      userName: 'تلميذ مجاني',
      userType: 'student',
      groupId: 'free_session',
      groupName: 'حصة مجانية',
      meetLink: 'https://meet.google.com/free-live-room',
      sessionId: 'sess-free-1',
    },
    {
      persistAttendance: async () => {
        throw new Error('permission-denied');
      },
      openUrl: (url) => openedUrls.push(url),
      onPersistError: () => {},
    }
  );
  assert.equal(resFail.attendanceLogged, false);
  assert.equal(resFail.meetOpened, true);
  assert.deepEqual(openedUrls, ['https://meet.google.com/free-live-room']);

  const resOk = await recordAttendanceAndOpenMeet(
    {
      userId: 'sub-student-1',
      userName: 'تلميذ مشترك',
      userType: 'student',
      groupId: 'grp-1',
      groupName: 'مجموعة 7',
      meetLink: 'https://meet.google.com/paid-live-room',
      sessionId: 'sess-paid-1',
    },
    {
      persistAttendance: async () => ({ id: 'att-1' }),
      openUrl: (url) => openedUrls.push(url),
    }
  );
  assert.equal(resOk.attendanceLogged, true);
  assert.equal(resOk.meetOpened, true);
});

test('entitlements & firestore.rules: free offers/rules align with Rules while paid videos & sessions remain protected', () => {
  const startDate = '2026-06-01T00:00';
  const endDate = '2026-09-01T00:00';

  const { sharedGrants, userGrants } = buildEntitlementDocsFromRules({
    contentAccessRules: [
      { id: 'r1', type: 'level_free', level: '8', targetLevel: '9', startDate, endDate, isActive: true },
      { id: 'r2', type: 'user_free', userIds: ['parent-77'], targetLevel: '1sec', startDate, endDate, isActive: true },
      { id: 'r3', type: 'level_free', level: 'all', targetLevel: '7', startDate, endDate, isActive: false },
    ],
    freeOfferRules: [
      { id: 'o1', targetType: 'group', groupId: 'g1', groupName: 'فوج التميز 9', targetLevel: '9', startDate, endDate, isActive: true },
    ],
    parentChildren: [{ parentId: 'parent-77', childId: 'child-77' }],
    groups: [{ id: 'g1', name: 'فوج التميز 9' }],
  });

  assert.ok(sharedGrants.byStudentLevel['8']?.['9']);
  assert.ok(sharedGrants.byGroup['فوج التميز 9']?.['9']);
  assert.equal(sharedGrants.anyToLevel['7'], undefined, 'Inactive rule must NOT grant access');
  assert.ok(userGrants.get('parent-77')?.levels['1sec']);
  assert.ok(userGrants.get('child-77')?.levels['1sec'], 'Linked child inherits parent free grant');

  const rules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
  assert.ok(rules.includes('function isFreeLiveSession(sessionId)'));
  assert.ok(rules.includes('isFreeLiveSession(incoming().get(\'sessionId\', \'\'))'));
  assert.ok(rules.includes('hasActiveContentEntitlement(existing().get(\'level\', \'\'))'));
  assert.ok(rules.includes('match /contentEntitlements/{grantId}'));
  assert.equal(rules.includes('incoming().get(\'isFree\''), false, 'Rules must NEVER trust client isFree');

  // Verify Courses & StudentOverview align august_review with subscriptionStatus === 'active'
  const coursesSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/pages/Courses.tsx'), 'utf8');
  const studentSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/dashboard/StudentOverview.tsx'), 'utf8');
  assert.ok(coursesSrc.includes("userData.subscriptionStatus !== 'active'"));
  assert.ok(studentSrc.includes("userData.subscriptionStatus !== 'active'"));
});

test('Migration Dry Run produces non-PII UID diagnostics across all 5 legacy categories without exposing PII', async () => {
  const env = createInMemoryFirebaseEnv();

  // 1. Non-normalized phone + legacy default phone_auth_* in Auth
  env.authUsers.set('u-nonnorm', {
    uid: 'u-nonnorm',
    email: '98777666@phone.masartamayoz.com',
    password: 'phone_auth_98777666_secure_pwd_2026',
    emailVerified: false,
    customClaims: {},
  });
  env.store.users.set('u-nonnorm', {
    uid: 'u-nonnorm',
    userType: 'student',
    phone: '98 777 666',
  });

  // 2. Duplicate phone pair
  env.authUsers.set('u-dup-1', { uid: 'u-dup-1', email: 'a@gmail.com', emailVerified: true, customClaims: {} });
  env.authUsers.set('u-dup-2', { uid: 'u-dup-2', email: 'b@gmail.com', emailVerified: true, customClaims: {} });
  env.store.users.set('u-dup-1', { uid: 'u-dup-1', userType: 'student', phone: '+21622111000' });
  env.store.users.set('u-dup-2', { uid: 'u-dup-2', userType: 'parent', phone: '22111000' });

  // 3. Missing Firestore password review (internal email, no passwordMigratedAt)
  // (also uses custom non-default Auth pwd so NOT flagged as default)
  env.authUsers.set('u-missing-pwd', {
    uid: 'u-missing-pwd',
    email: '23456789@phone.masartamayoz.com',
    password: 'CustomPassword#99',
    emailVerified: false,
    customClaims: {},
  });
  env.store.users.set('u-missing-pwd', {
    uid: 'u-missing-pwd',
    userType: 'student',
    phone: '+21623456789',
  });

  // 4. Rule compatibility risks: missing auth, invalid role, unverified admin email
  env.store.users.set('u-no-auth', { uid: 'u-no-auth', userType: '' });
  env.authUsers.set('u-unverified-admin', {
    uid: 'u-unverified-admin',
    email: 'academy.masartamayoz@gmail.com',
    emailVerified: false,
    customClaims: {},
  });
  env.store.users.set('u-unverified-admin', { uid: 'u-unverified-admin', userType: 'admin' });

  const stats = await runMigrationWithClients({
    authAdmin: env.authAdmin,
    db: env.db,
    FieldValue: env.FieldValue,
    verifyEmailPasswordFn: env.verifyEmailPasswordFn,
    isApply: false,
  });

  const diag = stats.diagnostics;
  assert.ok(diag.nonNormalizedPhoneUids.includes('u-nonnorm'));
  assert.ok(diag.nonNormalizedPhoneUids.includes('u-dup-2'));
  assert.equal(diag.duplicatePhoneGroups.length, 1);
  assert.deepEqual(diag.duplicatePhoneGroups[0].uids.sort(), ['u-dup-1', 'u-dup-2']);
  assert.ok(diag.missingFirestorePasswordReviewUids.includes('u-missing-pwd'));
  assert.ok(diag.legacyDefaultPasswordDetectedUids.includes('u-nonnorm'));
  assert.equal(diag.legacyDefaultPasswordDetectedUids.includes('u-missing-pwd'), false);
  assert.ok(diag.ruleCompatibilityRiskUids.missingAuthRecordUids.includes('u-no-auth'));
  assert.ok(diag.ruleCompatibilityRiskUids.invalidOrMissingRoleUids.includes('u-no-auth'));
  assert.ok(diag.ruleCompatibilityRiskUids.unverifiedAdminEmailUids.includes('u-unverified-admin'));

  // Guarantee zero PII/secrets inside serialized diagnostics output
  const serialized = JSON.stringify(stats);
  for (const sensitive of ['98777666', '22111000', 'phone_auth_', 'academy.masartamayoz@gmail.com', 'CustomPassword']) {
    assert.equal(serialized.includes(sensitive), false, `Diagnostics leaked sensitive string: ${sensitive}`);
  }
});

test('Auth internal reset guard, Cloudinary unsigned fallback gate, adminSetUserRole claim preservation, and firestore.indexes.json completeness', () => {
  // 1. Auth forgot password guard
  assert.equal(isInternalAuthEmailAddress('21999888@phone.masartamayoz.com'), true);
  assert.equal(isInternalAuthEmailAddress('acct_21698_ab12@phone-auth.masartamayoz.internal'), true);
  assert.equal(isInternalAuthEmailAddress('parent@gmail.com'), false);

  // 2. Cloudinary unsigned fallback closed in production even if flag set
  assert.equal(
    isUnsignedReceiptFallbackEnabled({ DEV: false, VITE_ALLOW_UNSIGNED_RECEIPT_FALLBACK: 'true' }),
    false
  );
  assert.equal(
    isUnsignedReceiptFallbackEnabled({ DEV: true, VITE_ALLOW_UNSIGNED_RECEIPT_FALLBACK: undefined }),
    false
  );
  assert.equal(
    isUnsignedReceiptFallbackEnabled({ DEV: true, VITE_ALLOW_UNSIGNED_RECEIPT_FALLBACK: 'true' }),
    true
  );

  // 3. adminSetUserRole preserves custom claims
  const fnSrc = fs.readFileSync(path.resolve(process.cwd(), 'functions/index.js'), 'utf8');
  assert.ok(fnSrc.includes('...existingClaims'));

  // 4. firestore.indexes.json contains required composite indexes + preserves original 2
  const indexesJson = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'firestore.indexes.json'), 'utf8')
  );
  const colls = new Set(indexesJson.indexes.map((i) => i.collectionGroup));
  for (const requiredColl of [
    'messages',
    'payoutRequests',
    'contentAccessRules',
    'freeOfferRules',
    'videos',
    'teacherSessions',
    'users',
  ]) {
    assert.ok(colls.has(requiredColl), `Missing composite indexes for ${requiredColl}`);
  }
});

// ============================================================================
// Phase 1 Final Verification Remediation Tests
// ============================================================================

test('Task 1: Legacy dashed/spaced phones login cleanly pre- & post-migration, and duplicate legacy phones route by matching credentials', async () => {
  const env = createInMemoryFirebaseEnv();

  // Case A: Single legacy user with dashes + spaces & non-standard country spacing, NO phoneIndex yet
  const legacyDashUid = 'legacy-dash-uid';
  env.authUsers.set(legacyDashUid, {
    uid: legacyDashUid,
    email: 'custom.student@example.com',
    password: 'phone_auth_98765432_secure_pwd_2026',
    displayName: 'أمير القديم',
    emailVerified: true,
    customClaims: {},
  });
  env.store.users.set(legacyDashUid, {
    uid: legacyDashUid,
    firstName: 'أمير',
    lastName: 'القديم',
    email: 'custom.student@example.com',
    phone: '98-765 432',
    password: 'LegacyDashPassword#1',
    userType: 'student',
    level: '7',
    subscriptionStatus: 'active',
  });

  // Login using raw digits BEFORE migration / phoneIndex backfill
  const preMigRes = await env.service.performPhonePasswordLogin({
    phone: '98765432',
    countryDialCode: '+216',
    password: 'LegacyDashPassword#1',
  });
  assert.ok(preMigRes.customToken.includes(legacyDashUid));
  assert.equal(preMigRes.migrated, true);
  assert.equal(env.store.users.get(legacyDashUid).phone, '98-765 432', 'Must NEVER overwrite legacy users.phone');
  assert.equal(env.authUsers.get(legacyDashUid).email, 'custom.student@example.com', 'Must preserve original email');
  assert.equal('password' in env.store.users.get(legacyDashUid), false);
  assert.equal(env.store.phoneIndex.get('21698765432')?.uid, legacyDashUid);

  // Subsequent login POST-migration works across spaced/dashed/country formats
  for (const variant of ['+216 98-765-432', '98 765 432', '0021698765432']) {
    const postMigRes = await env.service.performPhonePasswordLogin({
      phone: variant,
      countryDialCode: '+216',
      password: 'LegacyDashPassword#1',
    });
    assert.ok(postMigRes.customToken.includes(legacyDashUid));
  }

  // Case B: Duplicate legacy phones (different spacing/prefixes) with NO phoneIndex
  const dupUidA = 'legacy-dup-A';
  const dupUidB = 'legacy-dup-B';
  env.authUsers.set(dupUidA, {
    uid: dupUidA,
    email: 'parentA@gmail.com',
    password: 'ParentAPassword#11',
    emailVerified: true,
    customClaims: {},
  });
  env.store.users.set(dupUidA, {
    uid: dupUidA,
    phone: '+216 20-304 506',
    userType: 'parent',
    subscriptionStatus: 'inactive',
  });

  env.authUsers.set(dupUidB, {
    uid: dupUidB,
    email: 'studentB@gmail.com',
    password: 'StudentBPassword#22',
    emailVerified: true,
    customClaims: {},
  });
  env.store.users.set(dupUidB, {
    uid: dupUidB,
    phone: '20 304 506',
    userType: 'student',
    level: '9',
    subscriptionStatus: 'active',
  });

  // Account A authenticates into UID A; Account B authenticates into UID B
  const loginA = await env.service.performPhonePasswordLogin({
    phone: '20304506',
    countryDialCode: '+216',
    password: 'ParentAPassword#11',
  });
  assert.ok(loginA.customToken.includes(dupUidA));
  assert.equal(loginA.role, 'parent');

  const loginB = await env.service.performPhonePasswordLogin({
    phone: '20-304-506',
    countryDialCode: '+216',
    password: 'StudentBPassword#22',
  });
  assert.ok(loginB.customToken.includes(dupUidB));
  assert.equal(loginB.role, 'student');

  // When ambiguous duplicate exists, phoneIndex MUST NOT be hijacked by one account
  assert.equal(env.store.phoneIndex.has('21620304506'), false);

  // Wrong password rejects without picking either account
  await assert.rejects(
    () =>
      env.service.performPhonePasswordLogin({
        phone: '20304506',
        countryDialCode: '+216',
        password: 'WrongPassword#999',
      }),
    (err) => err.code === 'unauthenticated'
  );
});

// Faithful evaluator of firestore.rules `/videos` and `/teacherSessions` + parent-child inheritance logic
function createStrictRulesEvaluator(store, nowMs) {
  const getDoc = (coll, id) => store[coll]?.get(id) || null;
  const existsDoc = (coll, id) => Boolean(getDoc(coll, id));
  const isParentOf = (authUid, childId) => Boolean(authUid && childId && existsDoc('parentChildren', `${authUid}_${childId}`));

  const isWindowActive = (w) =>
    Boolean(w && typeof w.startMs === 'number' && typeof w.endMs === 'number' && w.endMs > 0 && nowMs >= w.startMs && nowMs <= w.endMs);

  const hasEntitlementInMap = (m, targetLevel) =>
    Boolean(m && (isWindowActive(m.all) || (targetLevel && isWindowActive(m[targetLevel]))));

  const hasActiveContentEntitlement = (authUid, targetLevel) => {
    const me = getDoc('users', authUid) || {};
    const myLevel = me.level || '';
    const myGroup = me.group || '';
    const shared = getDoc('contentEntitlements', 'shared_grants');
    if (shared) {
      if (
        hasEntitlementInMap(shared.anyToLevel, targetLevel) ||
        (myLevel && hasEntitlementInMap(shared.byStudentLevel?.[myLevel], targetLevel)) ||
        (myGroup && hasEntitlementInMap(shared.byGroup?.[myGroup], targetLevel))
      ) {
        return true;
      }
    }

    const userEnt = getDoc('contentEntitlements', `user_${authUid}`);
    if (userEnt && hasEntitlementInMap(userEnt.levels, targetLevel)) return true;

    if (me.userType === 'parent' && userEnt?.childSharedGrants) {
      const checkChildGrant = (g) => {
        if (!isWindowActive(g) || !g?.childId || !isParentOf(authUid, g.childId)) return false;
        const child = getDoc('users', g.childId);
        if (!child) return false;
        if (g.reqChildLevel && (child.level || '') !== g.reqChildLevel) return false;
        if (g.reqChildGroup && (child.group || '') !== g.reqChildGroup) return false;
        return true;
      };
      if (checkChildGrant(userEnt.childSharedGrants.all)) return true;
      if (targetLevel && checkChildGrant(userEnt.childSharedGrants[targetLevel])) return true;
    }

    return false;
  };

  const isValidSubscribedChildEntry = (authUid, childId, targetLevel, targetGroup) => {
    if (!childId || !isParentOf(authUid, childId)) return false;
    const child = getDoc('users', childId);
    if (!child) return false;
    if (child.subscriptionStatus !== 'active') return false;
    if ((child.level || '') !== targetLevel) return false;
    if (targetGroup && (child.group || '') !== targetGroup) return false;
    return true;
  };

  const isSubscribedForLevel = (authUid, targetLevel) => {
    const me = getDoc('users', authUid);
    if (!me || !targetLevel) return false;
    if (me.userType !== 'parent') {
      return me.subscriptionStatus === 'active' && (me.level || '') === targetLevel;
    }
    const userEnt = getDoc('contentEntitlements', `user_${authUid}`);
    const childId = userEnt?.childSubscribedLevels?.[targetLevel] || '';
    return isValidSubscribedChildEntry(authUid, childId, targetLevel, '');
  };

  const isSubscribedForSession = (authUid, targetLevel, targetGroup) => {
    const me = getDoc('users', authUid);
    if (!me || !targetLevel) return false;
    if (me.userType !== 'parent') {
      return (
        me.subscriptionStatus === 'active' &&
        (me.level || '') === targetLevel &&
        (!targetGroup || (me.group || '') === targetGroup)
      );
    }
    const userEnt = getDoc('contentEntitlements', `user_${authUid}`);
    if (!targetGroup) {
      const childId = userEnt?.childSubscribedLevels?.[targetLevel] || '';
      return isValidSubscribedChildEntry(authUid, childId, targetLevel, '');
    }
    const childId = userEnt?.childSubscribedGroupByLevel?.[`${targetLevel}__${targetGroup}`] || '';
    return isValidSubscribedChildEntry(authUid, childId, targetLevel, targetGroup);
  };

  return {
    canReadVideo(authUid, role, video) {
      if (!authUid) return false;
      if (role === 'admin' || role === 'teacher') return true;
      if (video.isFree === true) return true;
      return (
        isSubscribedForLevel(authUid, video.level || '') ||
        hasActiveContentEntitlement(authUid, video.level || '')
      );
    },
    canReadSession(authUid, role, session) {
      if (!authUid) return false;
      if (role === 'admin' || (role === 'teacher' && session.teacherId === authUid)) return true;
      if (session.isFree === true) return true;
      return (
        isSubscribedForSession(authUid, session.level || '', session.groupName || '') ||
        hasActiveContentEntitlement(authUid, session.level || '')
      );
    },
  };
}

test('Task 2 & Task 3: Tightened Rules block cross-level/cross-group subscriptions, inherit parent-child free offers with live check, and align UI queries', async () => {
  const env = createInMemoryFirebaseEnv();
  const nowMs = Date.UTC(2026, 6, 15, 12, 0, 0); // 2026-07-15T12:00:00Z
  const activeStart = '2026-07-01T00:00:00Z';
  const activeEnd = '2026-08-01T00:00:00Z';
  const expiredStart = '2026-05-01T00:00:00Z';
  const expiredEnd = '2026-06-01T00:00:00Z';

  // Seed users
  await env.db.collection('users').doc('sub-7A').set({
    uid: 'sub-7A',
    userType: 'student',
    level: '7',
    group: 'فوج أ',
    subscriptionStatus: 'active',
  });
  await env.db.collection('users').doc('free-9B').set({
    uid: 'free-9B',
    userType: 'student',
    level: '9',
    group: 'فوج التميز',
    subscriptionStatus: 'inactive',
  });
  await env.db.collection('users').doc('unsub-7').set({
    uid: 'unsub-7',
    userType: 'student',
    level: '7',
    group: 'فوج أ',
    subscriptionStatus: 'inactive',
  });
  await env.db.collection('users').doc('parent-of-free9B').set({
    uid: 'parent-of-free9B',
    userType: 'parent',
    subscriptionStatus: 'inactive',
  });
  await env.db.collection('users').doc('unlinked-parent').set({
    uid: 'unlinked-parent',
    userType: 'parent',
    subscriptionStatus: 'inactive',
  });
  await env.db.collection('users').doc('other-child').set({
    uid: 'other-child',
    userType: 'student',
    level: '8',
    group: 'فوج 8',
    subscriptionStatus: 'active',
  });

  // Link only free-9B to parent-of-free9B (unlinked-parent has NO link, other-parent owns other-child)
  await env.db.collection('parentChildren').doc('parent-of-free9B_free-9B').set({
    parentId: 'parent-of-free9B',
    childId: 'free-9B',
  });
  await env.db.collection('parentChildren').doc('other-parent_other-child').set({
    parentId: 'other-parent',
    childId: 'other-child',
  });

  // Rules & Offers
  await env.db.collection('contentAccessRules').doc('r-level7-expired').set({
    id: 'r-level7-expired',
    type: 'level_free',
    level: '7',
    targetLevel: '8',
    startDate: expiredStart,
    endDate: expiredEnd,
    isActive: true,
  });
  await env.db.collection('freeOfferRules').doc('o-group9').set({
    id: 'o-group9',
    targetType: 'group',
    groupName: 'فوج التميز',
    targetLevel: '1sec',
    startDate: activeStart,
    endDate: activeEnd,
    isActive: true,
  });

  // Sync materialized entitlements using authoritative server builder
  const syncRes = await syncContentEntitlementsServer(env.db, { maxAttempts: 2, baseDelayMs: 0 });
  assert.equal(syncRes.ok, true);

  const evaluator = createStrictRulesEvaluator(env.store, nowMs);

  const paidVidLvl7 = { id: 'v7', level: '7', isFree: false };
  const paidVidLvl8 = { id: 'v8', level: '8', isFree: false };
  const paidVidLvl1sec = { id: 'v1s', level: '1sec', isFree: false };
  const freeVidLvl8 = { id: 'v8f', level: '8', isFree: true };

  const paidSess7A = { id: 's7A', level: '7', groupName: 'فوج أ', isFree: false };
  const paidSess7B = { id: 's7B', level: '7', groupName: 'فوج ب', isFree: false };
  const freeSess8 = { id: 's8f', level: '8', groupName: '', isFree: true };

  // 1. Level-7 subscriber: allowed on Level 7 paid video + Group أ paid session; BLOCKED on Level 8 paid video & Group ب paid session!
  assert.equal(evaluator.canReadVideo('sub-7A', 'student', paidVidLvl7), true);
  assert.equal(evaluator.canReadVideo('sub-7A', 'student', paidVidLvl8), false);
  assert.equal(evaluator.canReadSession('sub-7A', 'student', paidSess7A), true);
  assert.equal(evaluator.canReadSession('sub-7A', 'student', paidSess7B), false);

  // 2. Unsubscribed student: blocked from all paid content, allowed on free content
  assert.equal(evaluator.canReadVideo('unsub-7', 'student', paidVidLvl7), false);
  assert.equal(evaluator.canReadSession('unsub-7', 'student', paidSess7A), false);
  assert.equal(evaluator.canReadVideo('unsub-7', 'student', freeVidLvl8), true);
  assert.equal(evaluator.canReadSession('unsub-7', 'student', freeSess8), true);

  // 3. Free offer student + verified parent inheritance:
  // free-9B (group فوج التميز) has active free grant for 1sec -> BOTH free-9B and linked parent-of-free9B can read 1sec
  // but NEITHER can read unrelated Level 7 or Level 8 paid content!
  assert.equal(evaluator.canReadVideo('free-9B', 'student', paidVidLvl1sec), true);
  assert.equal(evaluator.canReadVideo('parent-of-free9B', 'parent', paidVidLvl1sec), true);
  assert.equal(evaluator.canReadVideo('parent-of-free9B', 'parent', paidVidLvl7), false);
  assert.equal(evaluator.canReadVideo('parent-of-free9B', 'parent', paidVidLvl8), false);

  // 4. Unlinked parent is STRICTLY blocked from child's free offer AND from any paid video/session
  assert.equal(evaluator.canReadVideo('unlinked-parent', 'parent', paidVidLvl1sec), false);
  assert.equal(evaluator.canReadVideo('unlinked-parent', 'parent', paidVidLvl8), false);

  // Even if parentChildren link is deleted after sync (stale cache edge case), live isParentOf check fails closed!
  env.store.parentChildren.delete('parent-of-free9B_free-9B');
  assert.equal(evaluator.canReadVideo('parent-of-free9B', 'parent', paidVidLvl1sec), false);

  // 5. Verify firestore.rules contains NO broad isMeSubscribed() in /videos or /teacherSessions and aligns UI queries
  const rulesText = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
  const videosSection = rulesText.slice(rulesText.indexOf('match /videos/{videoId}'), rulesText.indexOf('match /receipts/{receiptId}'));
  const sessionsSection = rulesText.slice(rulesText.indexOf('match /teacherSessions/{sessionId}'), rulesText.indexOf('match /parentChildren/{linkId}'));
  assert.equal(videosSection.includes('isMeSubscribed'), false, '/videos must NOT use broad isMeSubscribed');
  assert.equal(sessionsSection.includes('isMeSubscribed'), false, '/teacherSessions must NOT use broad isMeSubscribed');
  assert.ok(videosSection.includes('isSubscribedForLevel'));
  assert.ok(sessionsSection.includes('isSubscribedForSession'));
  assert.ok(rulesText.includes("grantId != '_sync_meta'"));

  const coursesSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/pages/Courses.tsx'), 'utf8');
  assert.ok(coursesSrc.includes('isStudentSubscribedForLevel'), 'Courses.tsx must scope student subscription to targetLevel');
  const parentSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/dashboard/ParentOverview.tsx'), 'utf8');
  assert.equal(
    parentSrc.includes('level: selectedLevelForLessons || activeLessonsChild.childData?.level'),
    false,
    'ParentOverview childUserObj must NOT spoof child level using selectedLevelForLessons'
  );
  const studentSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/dashboard/StudentOverview.tsx'), 'utf8');
  assert.ok(studentSrc.includes("where('groupName', '==', String(userData.group))"));
});

test('Task 4: contentEntitlements auto-syncs via Cloud Functions triggers, retries transient failures, and fails closed preserving prior grants', async () => {
  // 1. Verify Cloud Functions automatic triggers & Admin callable exist
  const fnIndexSrc = fs.readFileSync(path.resolve(process.cwd(), 'functions/index.js'), 'utf8');
  for (const exportName of [
    'adminSyncContentEntitlements',
    'onContentAccessRuleWritten',
    'onFreeOfferRuleWritten',
    'onParentChildWritten',
    'onGroupWritten',
    'onUserEntitlementScopeChanged',
  ]) {
    assert.ok(fnIndexSrc.includes(`exports.${exportName}`), `Missing server entitlement sync trigger/callable: ${exportName}`);
  }

  const env = createInMemoryFirebaseEnv();
  await env.db.collection('contentAccessRules').doc('r-live').set({
    id: 'r-live',
    type: 'level_free',
    level: '7',
    targetLevel: '8',
    startDate: '2026-07-01T00:00:00Z',
    endDate: '2026-08-01T00:00:00Z',
    isActive: true,
  });
  await env.db.collection('contentEntitlements').doc('user_stale-user').set({
    uid: 'stale-user',
    levels: { '9': { startMs: 1, endMs: 9999999999999 } },
  });

  // Transient failure on attempts 1 & 2, recovery on attempt 3
  let batchCommitCount = 0;
  const wrappedDb = {
    collection: (name) => env.db.collection(name),
    batch() {
      const realBatch = env.db.batch();
      return {
        set: (...a) => realBatch.set(...a),
        update: (...a) => realBatch.update(...a),
        delete: (...a) => realBatch.delete(...a),
        async commit() {
          batchCommitCount++;
          if (batchCommitCount <= 2) {
            throw new Error('TRANSIENT_FIRESTORE_ABORTED');
          }
          return realBatch.commit();
        },
      };
    },
  };

  const retrySleepLog = [];
  const recovered = await syncContentEntitlementsServer(wrappedDb, {
    maxAttempts: 3,
    baseDelayMs: 10,
    sleepFn: async (ms) => retrySleepLog.push(ms),
  });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.attempts, 3);
  assert.deepEqual(retrySleepLog, [10, 20], 'Must use bounded exponential backoff');
  assert.equal(env.store.contentEntitlements.has('user_stale-user'), false, 'Stale user grant deleted after successful rebuild');
  assert.ok(env.store.contentEntitlements.get('shared_grants')?.byStudentLevel?.['7']?.['8']);
  assert.equal(env.store.contentEntitlements.get('_sync_meta')?.status, 'synced');

  // Permanent failure must FAIL CLOSED: preserve existing shared_grants untouched, invent NO fallback grants, log _sync_meta error
  const alwaysFailingDb = {
    collection: (name) => {
      if (name === 'contentAccessRules') {
        return {
          doc: (id) => env.db.collection(name).doc(id),
          async get() {
            throw new Error('PERMANENT_BACKEND_OUTAGE');
          },
        };
      }
      return env.db.collection(name);
    },
  };

  await assert.rejects(
    () =>
      syncContentEntitlementsServer(alwaysFailingDb, {
        maxAttempts: 2,
        baseDelayMs: 5,
        sleepFn: async () => {},
      }),
    /PERMANENT_BACKEND_OUTAGE/
  );
  assert.ok(
    env.store.contentEntitlements.get('shared_grants')?.byStudentLevel?.['7']?.['8'],
    'Existing materialized grants MUST remain intact on fail-closed outage'
  );
  assert.equal(env.store.contentEntitlements.get('_sync_meta')?.status, 'error');

  // Also check client retry helper recovers and fails closed cleanly
  let clientTries = 0;
  const clientRes = await syncContentEntitlementsWithRetry(
    async () => {
      clientTries++;
      if (clientTries < 2) throw new Error('TEMP_ERR');
    },
    { maxAttempts: 3, baseDelayMs: 1, sleepFn: async () => {} }
  );
  assert.equal(clientRes.ok, true);
  assert.equal(clientRes.attempts, 2);
});

test('Phone + Password login works without Cloud Functions/SMS while keeping OTP disabled and preserving UIDs', async () => {
  // 1. Capabilities confirm password login is active while OTP remains inactive for future release
  assert.equal(PHONE_AUTH_CAPABILITIES.passwordLoginEnabled, true);
  assert.equal(PHONE_AUTH_CAPABILITIES.otpVerificationEnabled, false);
  assert.equal(PHONE_AUTH_CAPABILITIES.otpPasswordResetEnabled, false);

  // 2. Deterministic auth email candidates cover legacy & modern formats without duplicates
  const tnCandidates = buildPhoneAuthEmailCandidates('20 123 456', '+216');
  assert.deepEqual(tnCandidates, [
    '20123456@phone.masartamayoz.com',
    '21620123456@phone.masartamayoz.com',
    'acct_21620123456@phone-auth.masartamayoz.internal',
    'acct_20123456@phone-auth.masartamayoz.internal',
  ]);
  assert.deepEqual(buildPhoneAuthEmailCandidates('+216 20 123 456', '+216'), tnCandidates);
  assert.deepEqual(buildPhoneAuthEmailCandidates('0021620123456', '+216'), tnCandidates);
  assert.deepEqual(buildPhoneAuthEmailCandidates('٢٠ ١٢٣ ٤٥٦', '+216'), tnCandidates);

  const frCandidates = buildPhoneAuthEmailCandidates('0612345678', '+33');
  assert.ok(frCandidates.includes('0612345678@phone.masartamayoz.com'));
  assert.ok(frCandidates.includes('612345678@phone.masartamayoz.com'));
  assert.ok(frCandidates.includes('33612345678@phone.masartamayoz.com'));
  assert.ok(frCandidates.includes('acct_330612345678@phone-auth.masartamayoz.internal'));
  assert.ok(frCandidates.includes('acct_0612345678@phone-auth.masartamayoz.internal'));
  assert.ok(frCandidates.includes('acct_33612345678@phone-auth.masartamayoz.internal'));
  assert.ok(frCandidates.includes('acct_612345678@phone-auth.masartamayoz.internal'));

  for (const [raw, dial, expectedAccts] of [
    ['+33612345678', '+33', ['acct_33612345678@phone-auth.masartamayoz.internal', 'acct_612345678@phone-auth.masartamayoz.internal']],
    ['0551234567', '+213', ['acct_2130551234567@phone-auth.masartamayoz.internal', 'acct_213551234567@phone-auth.masartamayoz.internal', 'acct_551234567@phone-auth.masartamayoz.internal']],
    ['0612345678', '+212', ['acct_2120612345678@phone-auth.masartamayoz.internal', 'acct_212612345678@phone-auth.masartamayoz.internal', 'acct_612345678@phone-auth.masartamayoz.internal']],
    ['0501234567', '+966', ['acct_9660501234567@phone-auth.masartamayoz.internal', 'acct_966501234567@phone-auth.masartamayoz.internal', 'acct_501234567@phone-auth.masartamayoz.internal']],
    ['2025550123', '+1', ['acct_12025550123@phone-auth.masartamayoz.internal', 'acct_2025550123@phone-auth.masartamayoz.internal']],
  ]) {
    const intlCandidates = buildPhoneAuthEmailCandidates(raw, dial);
    for (const acct of expectedAccts) {
      assert.ok(intlCandidates.includes(acct), `Missing ${acct} for ${raw} (${dial})`);
    }
  }

  // 3. Direct phone login succeeds on matching existing account preserving original UID
  const attemptedEmails = [];
  const matched = await attemptDirectPhoneAuthCandidates({
    candidates: tnCandidates,
    password: 'UserPass2026!',
    signInEmailFn: async (candidateEmail) => {
      attemptedEmails.push(candidateEmail);
      if (candidateEmail === '21620123456@phone.masartamayoz.com') {
        return { user: { uid: 'existing-uid-999', email: candidateEmail } };
      }
      const err = new Error('not found');
      err.code = 'auth/user-not-found';
      throw err;
    },
  });
  assert.equal(matched?.user?.uid, 'existing-uid-999');
  assert.deepEqual(attemptedEmails, [
    '20123456@phone.masartamayoz.com',
    '21620123456@phone.masartamayoz.com',
  ]);

  // 4. Returns null cleanly when all candidates fail with credential mismatch / not-found
  const noneMatched = await attemptDirectPhoneAuthCandidates({
    candidates: tnCandidates,
    password: 'WrongPassword',
    signInEmailFn: async () => {
      const err = new Error('invalid credential');
      err.code = 'auth/invalid-credential';
      throw err;
    },
  });
  assert.equal(noneMatched, null);

  // 5. Stops immediately on rate-limit or network errors without exhausting remaining candidates
  let triesBeforeStop = 0;
  await assert.rejects(
    () =>
      attemptDirectPhoneAuthCandidates({
        candidates: tnCandidates,
        password: 'UserPass2026!',
        signInEmailFn: async () => {
          triesBeforeStop++;
          const err = new Error('too many requests');
          err.code = 'auth/too-many-requests';
          throw err;
        },
      }),
    (err) => err?.code === 'auth/too-many-requests'
  );
  assert.equal(triesBeforeStop, 1);

  // 6. Auth.tsx must no longer contain the blocking cloud-service unavailable error on phone login
  const authSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/pages/Auth.tsx'), 'utf8');
  assert.equal(
    authSrc.includes('تسجيل الدخول برقم الهاتف غير متاح حالياً لعدم توفر خدمة الخادم السحابية'),
    false
  );
  assert.equal(isCloudFunctionUnavailableError({ code: 'functions/internal' }), true);
});

test('Firestore users phone lookup resolves personal-email, legacy @phone.masartamayoz.com, spaced, and duplicate accounts', async () => {
  const variants = buildClientPhoneVariants('98 123 456', '+216');
  assert.ok(variants.includes('+21698123456'));
  assert.ok(variants.includes('21698123456'));
  assert.ok(variants.includes('0021698123456'));
  assert.ok(variants.includes('98123456'));
  assert.ok(variants.includes('98 123 456'));
  assert.ok(variants.includes('98-123-456'));
  assert.ok(variants.length <= 10);

  // 1. Account linked to personal email (Gmail) resolves via users.phone -> users.email
  const personalRes = await attemptFirestorePhoneUsersLookup({
    phone: '98123456',
    countryDialCode: '+216',
    canonicalPhone: '+21698123456',
    password: 'RealUserPass!99',
    fetchMatchingUsersFn: async () => [{ phone: '+21698123456', email: 'student.real@gmail.com' }],
    signInEmailFn: async (em, pwd) => {
      assert.equal(em, 'student.real@gmail.com');
      assert.equal(pwd, 'RealUserPass!99');
      return { user: { uid: 'uid-personal-1', email: em } };
    },
  });
  assert.equal(personalRes.credential?.user?.uid, 'uid-personal-1');
  assert.equal(personalRes.foundPersonalEmailAccount, true);

  // 2. Legacy @phone.masartamayoz.com account with Firestore password (including <6 char)
  const legacyRes = await attemptFirestorePhoneUsersLookup({
    phone: '20123456',
    countryDialCode: '+216',
    canonicalPhone: '+21620123456',
    password: '123',
    fetchMatchingUsersFn: async () => [
      { phone: '20 123 456', email: '20123456@phone.masartamayoz.com', password: '123' },
    ],
    signInEmailFn: async (em, pwd) => {
      if (em === '20123456@phone.masartamayoz.com' && pwd === 'phone_auth_20123456_secure_pwd_2026') {
        return { user: { uid: 'uid-legacy-short', email: em } };
      }
      const err = new Error('invalid');
      err.code = 'auth/invalid-credential';
      throw err;
    },
  });
  assert.equal(legacyRes.credential?.user?.uid, 'uid-legacy-short');

  // 3. Wrong password for legacy Firestore password does NOT attempt Firebase Auth
  let signInCalled = 0;
  const wrongLegacy = await attemptFirestorePhoneUsersLookup({
    phone: '20123456',
    countryDialCode: '+216',
    canonicalPhone: '+21620123456',
    password: 'wrong',
    fetchMatchingUsersFn: async () => [
      { phone: '+21620123456', email: '20123456@phone.masartamayoz.com', password: '123' },
    ],
    signInEmailFn: async () => {
      signInCalled++;
      throw new Error('should not call');
    },
  });
  assert.equal(wrongLegacy.credential, null);
  assert.equal(signInCalled, 0);

  // 4. Duplicate phone records try each matching account until credentials match
  const dupRes = await attemptFirestorePhoneUsersLookup({
    phone: '22333444',
    countryDialCode: '+216',
    canonicalPhone: '+21622333444',
    password: 'ChildPassword2026',
    fetchMatchingUsersFn: async () => [
      { phone: '+21622333444', email: 'parent@gmail.com' },
      { phone: '22333444', email: 'child@gmail.com' },
    ],
    signInEmailFn: async (em, pwd) => {
      if (em === 'child@gmail.com' && pwd === 'ChildPassword2026') {
        return { user: { uid: 'uid-dup-child', email: em } };
      }
      const err = new Error('invalid');
      err.code = 'auth/invalid-credential';
      throw err;
    },
  });
  assert.equal(dupRes.credential?.user?.uid, 'uid-dup-child');

  // 5. Permission-denied surfaces cleanly without crashing
  const deniedRes = await attemptFirestorePhoneUsersLookup({
    phone: '98123456',
    countryDialCode: '+216',
    canonicalPhone: '+21698123456',
    password: 'x',
    fetchMatchingUsersFn: async () => {
      const err = new Error('Missing or insufficient permissions.');
      err.code = 'permission-denied';
      throw err;
    },
    signInEmailFn: async () => {
      throw new Error('should not call');
    },
  });
  assert.equal(deniedRes.permissionDenied, true);
  assert.equal(deniedRes.credential, null);
});

test('Profile password change validates old + new x2 inputs and handles standard & legacy reauthentication', async () => {
  // 1. Validation guards
  assert.ok(
    validatePasswordChangeInputs({
      currentPassword: 'oldPass1',
      newPassword: 'newPass1',
      confirmPassword: 'differentPass',
    })
  );
  assert.ok(
    validatePasswordChangeInputs({
      currentPassword: 'oldPass1',
      newPassword: '12345',
      confirmPassword: '12345',
    })
  );
  assert.ok(
    validatePasswordChangeInputs({
      currentPassword: 'samePass1',
      newPassword: 'samePass1',
      confirmPassword: 'samePass1',
    })
  );
  assert.ok(
    validatePasswordChangeInputs({
      currentPassword: 'oldPass1',
      newPassword: '98123456',
      confirmPassword: '98123456',
      userPhone: '+21698123456',
    })
  );
  assert.equal(
    validatePasswordChangeInputs({
      currentPassword: 'oldPass1',
      newPassword: 'NewStrongPass#2026',
      confirmPassword: 'NewStrongPass#2026',
      userPhone: '+21698123456',
    }),
    null
  );

  // 2. Standard account reauthentication + password update
  let updatedTo = null;
  const stdRes = await reauthenticateAndChangePassword({
    user: { uid: 'u1', email: 'student@gmail.com' },
    currentPassword: 'OldPassword1',
    newPassword: 'NewStrongPass#2026',
    confirmPassword: 'NewStrongPass#2026',
    reauthWithPasswordFn: async (em, pwd) => {
      assert.equal(em, 'student@gmail.com');
      assert.equal(pwd, 'OldPassword1');
    },
    updatePasswordFn: async (pwd) => {
      updatedTo = pwd;
    },
  });
  assert.equal(updatedTo, 'NewStrongPass#2026');
  assert.equal(stdRes.cleanedLegacyPasswordField, false);

  // 3. Legacy @phone.masartamayoz.com account reauthenticates with internal Auth password & cleans users.password
  let legacyUpdatedTo = null;
  let cleanedLegacy = false;
  const legacyRes = await reauthenticateAndChangePassword({
    user: { uid: 'u2', email: '20123456@phone.masartamayoz.com' },
    currentPassword: '123',
    newPassword: 'NewStrongPass#2026',
    confirmPassword: 'NewStrongPass#2026',
    legacyFirestorePassword: '123',
    userPhone: '+21620123456',
    reauthWithPasswordFn: async (_em, pwd) => {
      if (pwd === 'phone_auth_20123456_secure_pwd_2026') {
        return {};
      }
      const err = new Error('invalid');
      err.code = 'auth/invalid-credential';
      throw err;
    },
    updatePasswordFn: async (pwd) => {
      legacyUpdatedTo = pwd;
    },
    cleanupLegacyPasswordFieldFn: async () => {
      cleanedLegacy = true;
    },
  });
  assert.equal(legacyUpdatedTo, 'NewStrongPass#2026');
  assert.equal(cleanedLegacy, true);
  assert.equal(legacyRes.cleanedLegacyPasswordField, true);

  // 4. Wrong old password rejects cleanly without updating password
  let calledUpdateOnWrongOld = false;
  await assert.rejects(
    () =>
      reauthenticateAndChangePassword({
        user: { uid: 'u1', email: 'student@gmail.com' },
        currentPassword: 'WrongOldPassword',
        newPassword: 'NewStrongPass#2026',
        confirmPassword: 'NewStrongPass#2026',
        reauthWithPasswordFn: async () => {
          const err = new Error('wrong password');
          err.code = 'auth/wrong-password';
          throw err;
        },
        updatePasswordFn: async () => {
          calledUpdateOnWrongOld = true;
        },
      }),
    (err) => err?.code === 'auth/wrong-password'
  );
  assert.equal(calledUpdateOnWrongOld, false);
});

test('Phase 1 Profile & AppShell security audit: allowlisted updates, admin role label, no alert(), zero extra queries, and safe sync listener', () => {
  const profileSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/pages/Profile.tsx'), 'utf8');
  const appShellSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/layout/AppShell.tsx'),
    'utf8'
  );

  // 1. Profile.tsx must not use browser alert(), and must resolve admin role & mask internal email
  assert.equal(/\balert\s*\(/.test(profileSrc), false, 'Profile.tsx must not use window.alert/alert()');
  assert.ok(profileSrc.includes('resolveUserRole'), 'Profile.tsx must resolve authoritative role');
  assert.ok(profileSrc.includes("admin: 'مدير'"), 'Profile.tsx must display مدير for admin');
  assert.ok(
    profileSrc.includes('isInternalAuthEmailAddress'),
    'Profile.tsx must mask internal synthetic phone-auth email'
  );

  // 2. Profile.tsx must not add extra Firestore collection queries in Phase 1
  assert.equal(profileSrc.includes("'parentChildren'"), false, 'No parentChildren query in Phase 1');
  assert.equal(profileSrc.includes("'groups'"), false, 'No groups query in Phase 1');
  assert.equal(profileSrc.includes("'wallets'"), false, 'No wallets query in Phase 1');

  // 3. Profile.tsx syncedStringFields / updateData must never write protected fields
  const updateBlockMatch = profileSrc.match(
    /const syncedStringFields[\s\S]*?await updateDoc\(doc\(db, 'users', targetUid\), updateData\);/
  );
  assert.ok(updateBlockMatch, 'Profile updateData block must exist');
  const updateBlock = updateBlockMatch[0];
  for (const forbidden of [
    'phone',
    'userType',
    'subscriptionStatus',
    'subscriptionExpiry',
    'currentPlan',
    'planId',
    'group',
    'balance',
    'email',
    'password',
  ]) {
    assert.equal(
      new RegExp(`\\b${forbidden}\\s*:|\\.${forbidden}\\s*=`).test(updateBlock),
      false,
      `Forbidden field ${forbidden} must not be written in Profile updateData`
    );
  }

  // 4. AppShell.tsx must validate UID, filter ALLOWED_PROFILE_SYNC_KEYS, lock protected keys, and clean up listener
  assert.ok(appShellSrc.includes("addEventListener('masar:profile-updated', handleProfileUpdated)"));
  assert.ok(appShellSrc.includes("removeEventListener('masar:profile-updated', handleProfileUpdated)"));
  assert.ok(appShellSrc.includes('detail.uid !== current.uid'));
  assert.ok(appShellSrc.includes('ALLOWED_PROFILE_SYNC_KEYS'));
  assert.ok(appShellSrc.includes('userType: prev.userType'));
  assert.ok(appShellSrc.includes('subscriptionStatus: prev.subscriptionStatus'));
});

test('VideoCatalog metadata-only isolation & unsubscribed locked curriculum rendering', () => {
  const sampleVideo = {
    id: 'vid-paid-1',
    title: 'الأعداد العشرية',
    level: '7',
    type: 'lesson',
    category: 'algebra',
    chapter: 'الحساب',
    order: 2,
    isFree: false,
    videoUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    videoUrls: ['https://www.youtube.com/watch?v=dQw4w9WgXcQ'],
    pdfText: 'https://res.cloudinary.com/demo/raw/upload/secret-lesson.pdf',
    pdfSolution: 'https://res.cloudinary.com/demo/raw/upload/secret-solution.pdf',
    pdfUrl: 'https://res.cloudinary.com/demo/raw/upload/secret-extra.pdf',
    createdAt: 1700000000000,
  };

  // 1. Client & server catalog builders must strip all sensitive media/PDF URLs
  const clientCatalog = buildVideoCatalogPayload(sampleVideo, { includeUpdatedAt: true });
  const serverCatalog = buildVideoCatalogPayloadServer(sampleVideo, {
    serverTimestamp: () => 'SERVER_TS',
  });

  for (const payload of [clientCatalog, serverCatalog]) {
    assert.equal(payload.title, 'الأعداد العشرية');
    assert.equal(payload.level, '7');
    assert.equal(payload.type, 'lesson');
    assert.equal(payload.isFree, false);
    assert.equal(payload.hasVideo, true);
    assert.equal(payload.hasPdf, true);
    assert.equal(payload.hasSolution, true);
    for (const forbidden of VIDEO_CATALOG_FORBIDDEN_FIELDS) {
      assert.equal(forbidden in payload, false, `${forbidden} must never appear in videoCatalog payload`);
    }
    const serialized = JSON.stringify(payload);
    assert.equal(serialized.includes('dQw4w9WgXcQ'), false, 'YouTube ID must not leak into catalog');
    assert.equal(serialized.includes('cloudinary.com'), false, 'Cloudinary PDF URL must not leak into catalog');
  }

  // 2. mergeCatalogWithFreeVideos keeps locked paid items sanitized while overlaying free playable docs
  const tamperedCatalogDoc = {
    id: 'vid-paid-1',
    ...clientCatalog,
    videoUrl: 'https://youtube.com/watch?v=LEAKED_ID',
    pdfText: 'https://secret.example/doc.pdf',
  };
  const freeCatalogDoc = {
    id: 'vid-free-1',
    title: 'درس مجاني',
    level: '7',
    type: 'lesson',
    category: 'algebra',
    chapter: 'مقدمة',
    order: 1,
    isFree: true,
    hasVideo: true,
    hasPdf: false,
    hasSolution: false,
  };
  const freeFullDoc = {
    id: 'vid-free-1',
    title: 'درس مجاني',
    level: '7',
    type: 'lesson',
    category: 'algebra',
    chapter: 'مقدمة',
    order: 1,
    isFree: true,
    videoUrl: 'https://www.youtube.com/watch?v=abcdefghijk',
    videoUrls: ['https://www.youtube.com/watch?v=abcdefghijk'],
  };

  const merged = mergeCatalogWithFreeVideos([tamperedCatalogDoc, freeCatalogDoc], [freeFullDoc], 'lesson');
  assert.equal(merged.length, 2);
  assert.equal(merged[0].id, 'vid-free-1');
  assert.equal(merged[0].videoUrl, 'https://www.youtube.com/watch?v=abcdefghijk');
  assert.equal(merged[1].id, 'vid-paid-1');
  assert.equal(merged[1].isFree, false);
  for (const forbidden of VIDEO_CATALOG_FORBIDDEN_FIELDS) {
    assert.equal(forbidden in merged[1], false, `Merged paid item must strip ${forbidden}`);
  }

  // 3. Firestore Rules must protect /videoCatalog against media leakage & non-admin writes
  const rulesSrc = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
  assert.ok(rulesSrc.includes('match /videoCatalog/{videoId}'));
  assert.ok(rulesSrc.includes('isSafeVideoCatalogDoc'));
  assert.ok(rulesSrc.includes('isValidVideoCatalogWrite'));
  const catalogMatchSlice = rulesSrc.slice(rulesSrc.indexOf('match /videoCatalog/{videoId}'));
  assert.ok(catalogMatchSlice.includes('allow create, update: if isAdmin()'));
  assert.ok(catalogMatchSlice.includes('allow delete: if isAdmin()'));

  // 4. ParentOverview, StudentOverview, and Courses must query videoCatalog + free videos when unsubscribed
  const parentSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/dashboard/ParentOverview.tsx'),
    'utf8'
  );
  const studentSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/dashboard/StudentOverview.tsx'),
    'utf8'
  );
  const coursesSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/pages/Courses.tsx'), 'utf8');

  assert.ok(parentSrc.includes("collection(db, 'videoCatalog')"));
  assert.ok(parentSrc.includes('mergeCatalogWithFreeVideos'));
  assert.ok(studentSrc.includes("collection(db, 'videoCatalog')"));
  assert.ok(studentSrc.includes('mergeCatalogWithFreeVideos'));
  assert.ok(coursesSrc.includes("collection(db, 'videoCatalog')"));
  assert.ok(coursesSrc.includes('mergeCatalogWithFreeVideos'));
  assert.ok(coursesSrc.includes('canBrowseLevel'));
  assert.equal(coursesSrc.includes('canAccess = isLevelAccessible(key)'), false);
});

test('Legacy parentChildren canonicalization rule prevents link forgery and UI falls back gracefully on permission-denied', () => {
  const rulesSrc = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
  const parentLinksSection = rulesSrc.slice(
    rulesSrc.indexOf('match /parentChildren/{linkId}'),
    rulesSrc.indexOf('match /transactions/{transactionId}')
  );

  // Rules must strictly require an existing legacy link owned by the same parent + child when non-admin creates
  assert.ok(parentLinksSection.includes('isParent()'));
  assert.ok(parentLinksSection.includes("'migratedFromLinkId'"));
  assert.ok(parentLinksSection.includes("linkId == request.auth.uid + '_' + incoming().childId"));
  assert.ok(parentLinksSection.includes('exists(/databases/$(database)/documents/parentChildren/$(incoming().migratedFromLinkId))'));
  assert.ok(parentLinksSection.includes('.data.parentId == request.auth.uid'));
  assert.ok(parentLinksSection.includes('.data.childId == incoming().childId'));
  assert.ok(parentLinksSection.includes('allow update: if isAdmin();'));

  // ParentOverview, Courses, and AdminOverview canonicalize legacy links and fall back cleanly on permission-denied
  const parentSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/dashboard/ParentOverview.tsx'),
    'utf8'
  );
  const coursesSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/pages/Courses.tsx'), 'utf8');
  const adminSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/dashboard/AdminOverview.tsx'),
    'utf8'
  );

  assert.ok(parentSrc.includes('migratedFromLinkId'));
  assert.ok(parentSrc.includes('fetchCatalogAndFreeFallback'));
  assert.ok(coursesSrc.includes('migratedFromLinkId'));
  assert.ok(coursesSrc.includes('fetchCatalogAndFreeFallback'));
  assert.ok(adminSrc.includes('parentLinksMigratedRef'));
});

test('Locked lesson miniatures protect paid YouTube IDs and open motivating subscription modal across all lesson views', () => {
  const miniatureSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/common/LessonMiniature.tsx'),
    'utf8'
  );
  const modalSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/common/LockedLessonModal.tsx'),
    'utf8'
  );
  const parentSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/dashboard/ParentOverview.tsx'),
    'utf8'
  );
  const coursesSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/pages/Courses.tsx'),
    'utf8'
  );
  const studentSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/dashboard/StudentOverview.tsx'),
    'utf8'
  );

  // 1. LessonMiniature must strictly suppress YouTube ID extraction when locked and include bespoke editorial miniatures + fallback
  assert.ok(miniatureSrc.includes('const ytId = !isLocked'));
  assert.ok(miniatureSrc.includes('miniature_algebra_'));
  assert.ok(miniatureSrc.includes('miniature_geometry_'));
  assert.ok(miniatureSrc.includes('miniature_stats_'));
  assert.ok(miniatureSrc.includes('miniature_exams_'));
  assert.ok(miniatureSrc.includes('referrerPolicy="no-referrer"'));
  assert.ok(miniatureSrc.includes('editorialFailed'));

  // 2. LockedLessonModal must implement accessible dialog semantics, persuasive copy, and subscription CTA
  assert.ok(modalSrc.includes('role="dialog"'));
  assert.ok(modalSrc.includes('aria-modal="true"'));
  assert.ok(modalSrc.includes('onSubscribe'));
  assert.ok(modalSrc.includes('getEditorialMiniatureSrc'));

  // 3. All 3 views integrate LessonMiniature and LockedLessonModal rather than plain toast errors
  for (const src of [parentSrc, coursesSrc, studentSrc]) {
    assert.ok(src.includes('<LessonMiniature'));
    assert.ok(src.includes('<LockedLessonModal'));
    assert.ok(src.includes('setLockedPromptItem'));
  }

  // Ensure Courses.tsx and StudentOverview.tsx no longer fire plain locked toast error
  assert.equal(
    coursesSrc.includes('هذا المحتوى مقفل ويتطلب اشتراكاً فعالاً للوصول إليه.'),
    false
  );
  assert.equal(
    studentSrc.includes('هذا المحتوى مقفل ويتطلب اشتراكاً فعالاً للوصول إليه.'),
    false
  );
});

test('Safe per-video Cloudinary thumbnails: sanitizes YouTube domains, enforces admin signing, and renders on locked lessons', async () => {
  // 1. sanitizeSafeThumbnailUrl allows non-YouTube HTTPS thumbnails and blocks all YouTube/ytimg/non-HTTPS variants
  const safeCloudUrl = 'https://res.cloudinary.com/masar-demo/image/upload/v1750000/lesson_vid123_thumb.jpg';
  assert.equal(sanitizeSafeThumbnailUrl(safeCloudUrl), safeCloudUrl);

  const blockedUrls = [
    'https://img.youtube.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
    'https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://youtu.be/dQw4w9WgXcQ',
    'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ',
    'http://insecure.example.com/thumb.jpg',
    'javascript:alert(1)',
    `https://res.cloudinary.com/masar/image/upload/${'a'.repeat(500)}.jpg`,
  ];
  for (const url of blockedUrls) {
    assert.equal(sanitizeSafeThumbnailUrl(url), '', `Blocked thumbnail URL must be stripped: ${url}`);
  }

  // 2. Client & server catalog builders + mergeCatalogWithFreeVideos keep safe Cloudinary thumbnailUrl while blocking YouTube URLs
  const paidWithSafeThumb = {
    id: 'vid-paid-thumb',
    title: 'المعادلات من الدرجة الأولى',
    level: '8',
    type: 'lesson',
    category: 'algebra',
    order: 3,
    isFree: false,
    videoUrl: 'https://www.youtube.com/watch?v=secretPaidId1',
    thumbnailUrl: safeCloudUrl,
  };
  const paidWithTamperedThumb = {
    ...paidWithSafeThumb,
    id: 'vid-paid-tampered',
    thumbnailUrl: 'https://i.ytimg.com/vi/secretPaidId1/hqdefault.jpg',
  };

  const clientSafe = buildVideoCatalogPayload(paidWithSafeThumb);
  const serverSafe = buildVideoCatalogPayloadServer(paidWithSafeThumb, {
    serverTimestamp: () => 'SERVER_TS',
  });
  assert.equal(clientSafe.thumbnailUrl, safeCloudUrl);
  assert.equal(serverSafe.thumbnailUrl, safeCloudUrl);
  assert.equal(JSON.stringify(clientSafe).includes('secretPaidId1'), false);
  assert.equal(JSON.stringify(serverSafe).includes('secretPaidId1'), false);

  const clientTampered = buildVideoCatalogPayload(paidWithTamperedThumb);
  const serverTampered = buildVideoCatalogPayloadServer(paidWithTamperedThumb, {
    serverTimestamp: () => 'SERVER_TS',
  });
  assert.equal('thumbnailUrl' in clientTampered, false);
  assert.equal('thumbnailUrl' in serverTampered, false);

  const merged = mergeCatalogWithFreeVideos(
    [
      { id: 'vid-paid-thumb', ...clientSafe },
      { id: 'vid-paid-tampered', ...clientSafe, thumbnailUrl: 'https://img.youtube.com/vi/LEAK/0.jpg' },
    ],
    [],
    'lesson'
  );
  assert.equal(merged[0].thumbnailUrl, safeCloudUrl);
  assert.equal(merged[1].thumbnailUrl, undefined);

  // 3. Server & Cloud Function Cloudinary signers allow admin lesson_<id>_thumb and deny students/teachers
  const adminThumbSign = authorizeAndSignCloudinaryUpload({
    publicId: 'lesson_vid123_thumb',
    decodedToken: { uid: 'admin_1', role: 'admin', admin: true },
    apiSecret: 'test-secret',
    apiKey: 'test-key',
    cloudName: 'test-cloud',
  });
  assert.equal(adminThumbSign.ok, true);
  assert.equal(adminThumbSign.data.publicId, 'lesson_vid123_thumb');
  assert.equal(adminThumbSign.data.overwrite, true);

  const studentThumbDenied = authorizeAndSignCloudinaryUpload({
    publicId: 'lesson_vid123_thumb',
    decodedToken: { uid: 'stu_1', role: 'student' },
    apiSecret: 'test-secret',
    apiKey: 'test-key',
    cloudName: 'test-cloud',
  });
  assert.equal(studentThumbDenied.ok, false);
  assert.equal(studentThumbDenied.status, 403);

  const fnAdminThumbSign = authorizeAndSignCloudinary({
    publicId: 'lesson_vid123_thumb',
    decodedToken: { uid: 'admin_1', role: 'admin' },
    secret: 'test-secret',
    apiKey: 'test-key',
    cloudName: 'test-cloud',
  });
  assert.equal(fnAdminThumbSign.ok, true);
  assert.equal(fnAdminThumbSign.data.publicId, 'lesson_vid123_thumb');
  assert.equal(fnAdminThumbSign.data.overwrite, true);

  const fnTeacherThumbDenied = authorizeAndSignCloudinary({
    publicId: 'lesson_vid123_thumb',
    decodedToken: { uid: 't_1', role: 'teacher' },
    secret: 'test-secret',
    apiKey: 'test-key',
    cloudName: 'test-cloud',
  });
  assert.equal(fnTeacherThumbDenied.ok, false);
  assert.equal(fnTeacherThumbDenied.status, 403);

  // 4. Firestore Rules & UI files integrate safe thumbnailUrl without relaxing locked YouTube guards
  const rulesSrc = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
  assert.ok(rulesSrc.includes('function isSafeThumbnailUrl(url)'));
  assert.ok(rulesSrc.includes('ytimg\\\\.com'));
  assert.ok(rulesSrc.includes("(!('thumbnailUrl' in data) || isSafeThumbnailUrl(data.thumbnailUrl))"));

  const miniatureSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/common/LessonMiniature.tsx'),
    'utf8'
  );
  const modalSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/common/LockedLessonModal.tsx'),
    'utf8'
  );
  const adminSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/dashboard/AdminOverview.tsx'),
    'utf8'
  );

  assert.ok(miniatureSrc.includes('sanitizeSafeThumbnailUrl(item?.thumbnailUrl)'));
  assert.ok(miniatureSrc.includes('const ytId = !isLocked'));
  assert.ok(modalSrc.includes('sanitizeSafeThumbnailUrl(item?.thumbnailUrl)'));
  assert.ok(adminSrc.includes('mirrorYouTubeThumbnailToCloudinary'));
  assert.ok(adminSrc.includes('uploadLessonThumbnailSigned'));
  assert.ok(adminSrc.includes('handleSyncAllVideoThumbnails'));
});

test('Profile self-update allows legacy password deletion, untouched non-string legacy level, and missing user doc creation safely', () => {
  const rulesSrc = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
  const selfCreateSection = rulesSrc.slice(
    rulesSrc.indexOf('function isValidSelfUserCreate()'),
    rulesSrc.indexOf('function isValidSelfUserUpdate()')
  );
  const selfUpdateSection = rulesSrc.slice(
    rulesSrc.indexOf('function isValidSelfUserUpdate()'),
    rulesSrc.indexOf('function isValidAttendanceCreate()')
  );

  // 1. Rules still strictly forbid retaining or writing 'password', while allowing deletion via deleteField()
  assert.ok(selfUpdateSection.includes("!('password' in incoming())"));
  assert.ok(selfUpdateSection.includes("'password'"));
  // 2. Rules only enforce level string + June-August lock when 'level' is actually modified
  assert.ok(selfUpdateSection.includes("!('level' in incoming().diff(existing()).affectedKeys())"));
  // 3. Self-create permits optional address field
  assert.ok(selfCreateSection.includes("'address'"));

  // 4. Profile.tsx cleans legacy password field before updateDoc and handles !hasUserDoc cleanly
  const profileSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/pages/Profile.tsx'), 'utf8');
  assert.ok(profileSrc.includes('if (!hasUserDoc)'));
  assert.ok(profileSrc.includes('setDoc(doc(db, \'users\', targetUid), createPayload)'));
  assert.ok(profileSrc.includes("if (userData && 'password' in userData)"));
  assert.ok(profileSrc.includes('password: deleteField()'));
});

test('Admin phone-only accounts use deterministic internal email for direct login and Auth UI handles server-unavailable gracefully', () => {
  const adminSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/dashboard/AdminOverview.tsx'),
    'utf8'
  );
  const authSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/pages/Auth.tsx'), 'utf8');
  const phoneAuthSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/phoneAuth.ts'), 'utf8');

  // 1. AdminOverview fallback creates deterministic acct_${phoneDigits}@phone-auth.masartamayoz.internal first
  assert.ok(adminSrc.includes('`acct_${phoneDigits}@phone-auth.masartamayoz.internal`'));
  assert.ok(adminSrc.includes('makeFallbackNonceEmail'));

  // 2. phone-auth/server-unavailable never logs internal Firestore/CloudFunction jargon or fires console.error in Auth.tsx
  assert.equal(phoneAuthSrc.includes('phonePasswordLogin) غير منشورة'), false);
  assert.equal(phoneAuthSrc.includes('وقواعد Firestore'), false);
  assert.ok(authSrc.includes("if (code === 'phone-auth/server-unavailable')"));
  assert.ok(authSrc.includes("errCode === 'phone-auth/server-unavailable'"));
});

test('Firestore self-create rules, listener error callbacks, and sign-out race guards prevent uncaught permission errors', () => {
  const rulesSrc = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
  const selfCreateSection = rulesSrc.slice(
    rulesSrc.indexOf('function isValidSelfUserCreate()'),
    rulesSrc.indexOf('function isValidSelfUserUpdate()')
  );
  // Both hasAll and hasOnly must allow subscriptionStatus on self user create
  assert.ok(selfCreateSection.includes("hasAll(['firstName', 'lastName', 'email', 'userType', 'subscriptionStatus'])"));
  assert.ok(selfCreateSection.includes("'subscriptionStatus', 'registrationCompleted', 'createdAt', 'uid'"));

  const teacherSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/dashboard/TeacherOverview.tsx'),
    'utf8'
  );
  const parentSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/dashboard/ParentOverview.tsx'),
    'utf8'
  );
  const adminSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/dashboard/AdminOverview.tsx'),
    'utf8'
  );
  const appShellSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/layout/AppShell.tsx'),
    'utf8'
  );
  const coursesSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/pages/Courses.tsx'),
    'utf8'
  );
  const pricingSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/pages/Pricing.tsx'),
    'utf8'
  );
  const contactSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/pages/Contact.tsx'),
    'utf8'
  );

  // None of these views should throw via handleFirestoreError inside listeners/handlers
  for (const [name, src] of [
    ['TeacherOverview', teacherSrc],
    ['ParentOverview', parentSrc],
    ['AdminOverview', adminSrc],
  ]) {
    assert.equal(src.includes('handleFirestoreError'), false, `${name} must use non-throwing reportFirestoreListenerError`);
    assert.ok(src.includes('reportFirestoreListenerError'), `${name} must import/use reportFirestoreListenerError`);
    assert.ok(src.includes('auth.currentUser?.uid'), `${name} must guard callbacks with auth.currentUser?.uid`);
  }

  // TeacherOverview must attach error callbacks to every onSnapshot subscription (all 6 listeners)
  const teacherListenerErrors = teacherSrc.match(/reportFirestoreListenerError\(/g) || [];
  assert.ok(teacherListenerErrors.length >= 8, 'TeacherOverview must handle errors across all 6 listeners and write handlers');

  // Courses & Pricing wrap user doc reads in try/catch and clear stale userData on sign-out
  assert.ok(coursesSrc.includes('reportFirestoreListenerError') && coursesSrc.includes('setUserData(null)'));
  assert.ok(pricingSrc.includes('reportFirestoreListenerError') && pricingSrc.includes('setUserData(null)'));
  assert.ok(appShellSrc.includes('reportFirestoreListenerError') && appShellSrc.includes('auth.currentUser?.uid !== authUser.uid'));

  // Contact form avoids window.alert and reports errors via reportFirestoreListenerError
  assert.equal(contactSrc.includes('window.alert('), false);
  assert.equal(contactSrc.includes('alert('), false);
  assert.ok(contactSrc.includes('reportFirestoreListenerError'));
});

test('Auth.tsx phone-only registration fallback works without Cloud Functions using deterministic internal auth email', () => {
  const authSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/pages/Auth.tsx'), 'utf8');
  assert.equal(
    authSrc.includes('التسجيل برقم الهاتف دون بريد إلكتروني غير متاح حالياً لعدم نشر خدمات الخادم'),
    false
  );
  assert.ok(authSrc.includes('acct_${phoneDigits}@phone-auth.masartamayoz.internal'));
  assert.ok(authSrc.includes('email: resolvedAuthEmail'));
});

test('server.ts POST /api/auth/phone-login enforces read-only Spark auth (skipAccountMutations) and maps error codes cleanly', async () => {
  const capturedCalls = [];
  let mode = 'success';

  const mockPhoneAuthService = {
    async performPhonePasswordLogin(params) {
      capturedCalls.push(params);
      if (mode === 'unauthenticated') {
        throw Object.assign(new Error('رقم الهاتف أو كلمة المرور غير صحيحة'), { code: 'unauthenticated' });
      }
      if (mode === 'rate_limit') {
        throw Object.assign(new Error('تم تجاوز الحد المسموح'), { code: 'resource-exhausted' });
      }
      if (mode === 'iam_denied') {
        throw Object.assign(new Error('7 PERMISSION_DENIED: iamcredentials.signBlob secret-internal-detail'), {
          code: 7,
        });
      }
      return {
        customToken: 'custom-token-uid-123',
        migrated: false,
        requiresPasswordUpgrade: true,
        role: 'student',
      };
    },
  };

  const app = express();
  app.use(express.json());
  app.use(createApiRouter({ phoneAuthService: mockPhoneAuthService }));

  const server = await new Promise((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });

  try {
    const addr = server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    // 1. Missing inputs -> 400
    const badRes = await fetch(`${baseUrl}/api/auth/phone-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '', password: '' }),
    });
    assert.equal(badRes.status, 400);
    const badJson = await badRes.json();
    assert.equal(badJson.code, 'invalid-argument');

    // 2. Success -> 200 and forces skipAccountMutations: true
    mode = 'success';
    const okRes = await fetch(`${baseUrl}/api/auth/phone-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '98765432', countryDialCode: '+216', password: 'Password123!' }),
    });
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.customToken, 'custom-token-uid-123');
    assert.equal(okJson.requiresPasswordUpgrade, true);
    assert.equal(okJson.role, 'student');
    assert.equal(capturedCalls.length, 1);
    assert.equal(capturedCalls[0].skipAccountMutations, true);
    assert.equal(capturedCalls[0].phone, '98765432');
    assert.equal(capturedCalls[0].countryDialCode, '+216');

    // 3. Invalid credentials -> 401
    mode = 'unauthenticated';
    const unauthRes = await fetch(`${baseUrl}/api/auth/phone-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '98765432', countryDialCode: '+216', password: 'wrong' }),
    });
    assert.equal(unauthRes.status, 401);
    const unauthJson = await unauthRes.json();
    assert.equal(unauthJson.code, 'unauthenticated');

    // 4. Rate limited -> 429
    mode = 'rate_limit';
    const rateRes = await fetch(`${baseUrl}/api/auth/phone-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '98765432', countryDialCode: '+216', password: 'wrong' }),
    });
    assert.equal(rateRes.status, 429);
    const rateJson = await rateRes.json();
    assert.equal(rateJson.code, 'resource-exhausted');

    // 5. Admin SDK / IAM unavailability -> 503 without leaking internal error details
    mode = 'iam_denied';
    const iamRes = await fetch(`${baseUrl}/api/auth/phone-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '98765432', countryDialCode: '+216', password: 'Password123!' }),
    });
    assert.equal(iamRes.status, 503);
    const iamText = await iamRes.text();
    const iamJson = JSON.parse(iamText);
    assert.equal(iamJson.code, 'server/firebase-admin-unavailable');
    assert.equal(iamText.includes('secret-internal-detail'), false);
    assert.equal(iamText.includes('PERMISSION_DENIED'), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('phoneAuth resolvePhoneLoginEndpoint and express_api login work against Express backend and degrade cleanly on HTML fallback', async () => {
  // Express remains strictly disabled unless VITE_USE_EXPRESS_PHONE_AUTH === 'true', even when apiBaseUrl is set
  assert.equal(resolvePhoneLoginEndpoint(''), null);
  assert.equal(resolvePhoneLoginEndpoint('https://api.masartamayoz.example/'), null);
  assert.equal(resolvePhoneLoginEndpoint('https://api.masartamayoz.example/', 'false'), null);
  assert.equal(resolvePhoneLoginEndpoint('', 'true'), '/api/auth/phone-login');
  assert.equal(
    resolvePhoneLoginEndpoint('https://api.masartamayoz.example/', 'true'),
    'https://api.masartamayoz.example/api/auth/phone-login'
  );

  const missDirectAuthFn = async () => {
    throw Object.assign(new Error('invalid-credential'), { code: 'auth/invalid-credential' });
  };

  // Default Spark mode: neither Express (even with apiBaseUrl set) nor Cloud Functions is invoked,
  // and disabled Express is NOT misclassified as phone-auth/server-unavailable
  for (const expressFlag of [undefined, 'false']) {
    let unexpectedFetchCalls = 0;
    let unexpectedCfCalls = 0;
    await assert.rejects(
      () =>
        authenticateWithPhoneAndPassword({
          auth: {},
          functions: {
            callableMissSentinel() {
              unexpectedCfCalls++;
            },
          },
          phone: '98765432',
          countryDialCode: '+216',
          password: 'wrong-password',
          useExpressPhoneAuthFlag: expressFlag,
          apiBaseUrl: 'https://api.masartamayoz.example',
          signInWithEmailAndPasswordFn: missDirectAuthFn,
          fetchFn: async () => {
            unexpectedFetchCalls++;
            throw new Error('Express endpoint must not be called when VITE_USE_EXPRESS_PHONE_AUTH is not true');
          },
        }),
      (err) => err?.code === 'phone-auth/invalid-credentials'
    );
    assert.equal(unexpectedFetchCalls, 0);
    assert.equal(unexpectedCfCalls, 0);
  }

  // Success via Express /api/auth/phone-login (without Cloud Functions or db)
  const receivedTokens = [];
  const successResult = await authenticateWithPhoneAndPassword({
    auth: {},
    functions: {},
    phone: '98765432',
    countryDialCode: '+216',
    password: 'Password123!',
    useCloudFunctionsFlag: 'false',
    useExpressPhoneAuthFlag: 'true',
    apiBaseUrl: 'http://127.0.0.1:3000',
    signInWithEmailAndPasswordFn: missDirectAuthFn,
    fetchFn: async (url) => {
      assert.equal(url, 'http://127.0.0.1:3000/api/auth/phone-login');
      return new Response(
        JSON.stringify({
          customToken: 'spark-express-token',
          migrated: false,
          requiresPasswordUpgrade: false,
          role: 'student',
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }
      );
    },
    signInWithCustomTokenFn: async (token) => {
      receivedTokens.push(token);
      return { user: { uid: 'uid-express-1' } };
    },
  });

  assert.equal(successResult.strategy, 'express_api');
  assert.equal(successResult.user.uid, 'uid-express-1');
  assert.deepEqual(receivedTokens, ['spark-express-token']);

  // 401 from Express propagates phone-auth/invalid-credentials immediately
  await assert.rejects(
    () =>
      authenticateWithPhoneAndPassword({
        auth: {},
        functions: {},
        phone: '98765432',
        countryDialCode: '+216',
        password: 'wrong-password',
        useCloudFunctionsFlag: 'false',
        useExpressPhoneAuthFlag: 'true',
        signInWithEmailAndPasswordFn: missDirectAuthFn,
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              error: 'رقم الهاتف أو كلمة المرور غير صحيحة',
              code: 'unauthenticated',
            }),
            { status: 401, headers: { 'Content-Type': 'application/json' } }
          ),
      }),
    (err) => err?.code === 'phone-auth/invalid-credentials'
  );

  // Express HTTP error classification (400, 403, 429, 500, 502, 503, 504, network failure)
  for (const [status, body, expectedCode] of [
    [400, { code: 'invalid-argument', error: 'بيانات ناقصة' }, 'functions/invalid-argument'],
    [403, { code: 'permission-denied', error: 'غير مصرح' }, 'functions/permission-denied'],
    [429, { code: 'resource-exhausted', error: 'محاولات كثيرة' }, 'functions/resource-exhausted'],
    [500, { code: 'internal', error: 'خطأ داخلي' }, 'functions/internal'],
    [502, { error: 'بوابة غير متاحة' }, 'phone-auth/server-unavailable'],
    [503, { code: 'server/firebase-admin-unavailable', error: 'الخادم غير متاح' }, 'phone-auth/server-unavailable'],
    [504, { error: 'انتهاء مهلة الخادم' }, 'phone-auth/server-unavailable'],
  ]) {
    await assert.rejects(
      () =>
        authenticateWithPhoneAndPassword({
          auth: {},
          functions: {},
          phone: '98765432',
          countryDialCode: '+216',
          password: 'Password123!',
          useCloudFunctionsFlag: 'false',
          useExpressPhoneAuthFlag: 'true',
          signInWithEmailAndPasswordFn: missDirectAuthFn,
          fetchFn: async () =>
            new Response(JSON.stringify(body), {
              status,
              headers: { 'Content-Type': 'application/json' },
            }),
        }),
      (err) => err?.code === expectedCode
    );
  }

  // Network failure on opted-in Express surfaces phone-auth/server-unavailable
  await assert.rejects(
    () =>
      authenticateWithPhoneAndPassword({
        auth: {},
        functions: {},
        phone: '98765432',
        countryDialCode: '+216',
        password: 'Password123!',
        useCloudFunctionsFlag: 'false',
        useExpressPhoneAuthFlag: 'true',
        signInWithEmailAndPasswordFn: missDirectAuthFn,
        fetchFn: async () => {
          throw new TypeError('Failed to fetch');
        },
      }),
    (err) => err?.code === 'phone-auth/server-unavailable'
  );

  // Non-JSON HTML fallback (e.g., static SPA rewrite) degrades cleanly instead of crashing JSON.parse
  await assert.rejects(
    () =>
      authenticateWithPhoneAndPassword({
        auth: {},
        functions: {},
        phone: '98765432',
        countryDialCode: '+216',
        password: 'Password123!',
        useCloudFunctionsFlag: 'false',
        useExpressPhoneAuthFlag: 'true',
        signInWithEmailAndPasswordFn: missDirectAuthFn,
        fetchFn: async () =>
          new Response('<!doctype html><html></html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          }),
      }),
    (err) => err?.code === 'phone-auth/invalid-credentials'
  );
});

test('Firebase local emulator mode resolves masartamayoz-local-test before init, blocks prod/APK, and enforces Fail-Closed order', () => {
  const prodConfigJson = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'firebase-applet-config.json'), 'utf8')
  );

  // 1. Explicit emulator mode on local dev selects masartamayoz-local-test + dummy key + (default) DB
  const emuDev = resolveFirebaseBootstrapConfig({
    flagValue: 'true',
    isDev: true,
    isNative: false,
    hostname: '127.0.0.1',
  });
  assert.equal(emuDev.useEmulators, true);
  assert.equal(emuDev.config.projectId, 'masartamayoz-local-test');
  assert.equal(emuDev.config.apiKey, 'emulator-dummy-api-key');
  assert.notEqual(emuDev.config.apiKey, prodConfigJson.apiKey);
  assert.notEqual(emuDev.config.projectId, prodConfigJson.projectId);
  assert.equal(emuDev.firestoreDatabaseId, '(default)');
  assert.equal(emuDev.authEmulatorUrl, 'http://127.0.0.1:9099');
  assert.equal(emuDev.firestoreEmulatorHost, '127.0.0.1');
  assert.equal(emuDev.firestoreEmulatorPort, 8080);
  assert.equal(emuDev.functionsEmulatorHost, '127.0.0.1');
  assert.equal(emuDev.functionsEmulatorPort, 5001);
  assert.equal(LOCAL_EMULATOR_FIREBASE_CONFIG.projectId, 'masartamayoz-local-test');

  // 2. Local Development on localhost also works when explicitly opted in
  const emuDevLocalhost = resolveFirebaseBootstrapConfig({
    flagValue: 'true',
    isDev: true,
    isNative: false,
    hostname: 'localhost',
  });
  assert.equal(emuDevLocalhost.useEmulators, true);
  assert.equal(emuDevLocalhost.config.projectId, 'masartamayoz-local-test');

  // 3. Strict Fail-Closed: requesting emulator mode MUST throw (never fall back to prod)
  // whenever !isDev || !isLoopback || isNative
  assert.throws(
    () =>
      resolveFirebaseBootstrapConfig({
        flagValue: 'true',
        isDev: false,
        isNative: false,
        hostname: 'localhost',
      }),
    /Fail-Closed/
  );
  assert.throws(
    () =>
      resolveFirebaseBootstrapConfig({
        flagValue: 'true',
        isDev: true,
        isNative: false,
        hostname: 'ais-dev.example.run.app',
      }),
    /Fail-Closed/
  );
  assert.throws(
    () =>
      resolveFirebaseBootstrapConfig({
        flagValue: 'true',
        isDev: false,
        isNative: false,
        hostname: 'academy.masartamayoz.com',
      }),
    /Fail-Closed/
  );
  assert.throws(
    () =>
      resolveFirebaseBootstrapConfig({
        flagValue: 'true',
        isDev: true,
        isNative: false,
        hostname: '',
      }),
    /Fail-Closed/
  );
  assert.throws(
    () =>
      resolveFirebaseBootstrapConfig({
        flagValue: 'true',
        isDev: true,
        isNative: true,
        hostname: 'localhost',
      }),
    /Fail-Closed/
  );

  // 4. Default mode keeps production config untouched
  const defaultProd = resolveFirebaseBootstrapConfig({
    flagValue: undefined,
    isDev: true,
    isNative: false,
    hostname: 'localhost',
  });
  assert.equal(defaultProd.useEmulators, false);
  assert.equal(defaultProd.config.projectId, prodConfigJson.projectId);

  // 5. Initialization ordering & Fail-Closed guards inside src/lib/firebase.ts
  const firebaseSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/firebase.ts'), 'utf8');
  assert.ok(
    firebaseSrc.indexOf('resolveFirebaseBootstrapConfig()') <
      firebaseSrc.indexOf('initializeApp(firebaseConfig)')
  );
  assert.ok(firebaseSrc.includes("from './firebaseBootstrap'"));
  assert.ok(
    firebaseSrc.indexOf('connectAuthEmulator(') <
      firebaseSrc.indexOf('setPersistence(')
  );
  assert.ok(
    firebaseSrc.indexOf('initializeFirestore(') <
      firebaseSrc.indexOf('connectFirestoreEmulator(')
  );
  assert.ok(
    firebaseSrc.indexOf('getFunctions(app)') <
      firebaseSrc.indexOf('connectFunctionsEmulator(')
  );
  assert.ok(firebaseSrc.includes('if (bootstrap.useEmulators || typeof window === \'undefined\') return;'));
  assert.ok(firebaseSrc.includes('if (!bootstrap.useEmulators && typeof window !== \'undefined\') {\n  testConnection();\n}'));
  const testSrc = fs.readFileSync(path.resolve(process.cwd(), 'tests/phase1-security.test.mjs'), 'utf8');
  assert.equal(
    /^\s*import\s+[^;]*?\bfrom\s+['"]\.\.\/src\/lib\/firebase\.ts['"]/m.test(testSrc),
    false
  );
  assert.ok(
    /^\s*import\s+[^;]*?\bfrom\s+['"]\.\.\/src\/lib\/firebaseBootstrap\.ts['"]/m.test(testSrc)
  );
});

test('Spark phone login query and firestore.rules /users list rule enforce bounded limit <= 5', () => {
  const phoneAuthSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/phoneAuth.ts'), 'utf8');
  const rulesSrc = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');

  assert.match(phoneAuthSrc, /where\('phone',\s*'in',\s*variants\),\s*limit\(5\)/);

  const usersRuleSlice = rulesSrc.slice(
    rulesSrc.indexOf('match /users/{userId}'),
    rulesSrc.indexOf('match /wallets/{userId}')
  );
  assert.ok(
    usersRuleSlice.includes(
      'allow list: if isAdmin() || (request.query.limit is int && request.query.limit >= 1 && request.query.limit <= 5);'
    )
  );
  assert.equal(/allow\s+(list|read)\s*:\s*if\s+true/.test(usersRuleSlice), false);
});

test('findAccountUniquenessConflicts enforces 1 unique phone and 1 unique email per account', async () => {
  // 1. Phone conflict only (via variant formatting)
  const phoneDup = await findAccountUniquenessConflicts({
    email: 'newuser@example.com',
    phone: '98 111 222',
    countryDialCode: '+216',
    fetchIdsByEmailFn: async () => [],
    fetchIdsByPhoneFn: async (variants) => {
      assert.ok(variants.includes('+21698111222'));
      return ['existing-uid-1'];
    },
  });
  assert.equal(phoneDup.phoneExists, true);
  assert.equal(phoneDup.emailExists, false);
  assert.ok(phoneDup.errorMessage?.includes('رقم الهاتف مسجّل مسبقاً'));

  // 2. Email conflict only (case-insensitive via in-memory check)
  const emailDup = await findAccountUniquenessConflicts({
    email: 'Student@Example.com',
    phone: '+21655000111',
    countryDialCode: '+216',
    inMemoryUsers: [{ id: 'u-mem-1', email: 'student@example.com', phone: '+21699111222' }],
    fetchIdsByPhoneFn: async () => [],
  });
  assert.equal(emailDup.emailExists, true);
  assert.equal(emailDup.phoneExists, false);
  assert.ok(emailDup.errorMessage?.includes('البريد الإلكتروني مسجّل مسبقاً'));

  // 3. Both email and phone duplicated
  const bothDup = await findAccountUniquenessConflicts({
    email: 'dup@example.com',
    phone: '+21622333444',
    countryDialCode: '+216',
    fetchIdsByEmailFn: async () => ['u-a'],
    fetchIdsByPhoneFn: async () => ['u-b'],
  });
  assert.equal(bothDup.emailExists, true);
  assert.equal(bothDup.phoneExists, true);
  assert.ok(bothDup.errorMessage?.includes('البريد الإلكتروني ورقم الهاتف مسجّلان مسبقاً'));

  // 4. Same excludeUid is ignored (no false self-conflict)
  const selfOk = await findAccountUniquenessConflicts({
    email: 'self@example.com',
    phone: '+21622333444',
    countryDialCode: '+216',
    excludeUid: 'self-uid',
    inMemoryUsers: [{ id: 'self-uid', email: 'self@example.com', phone: '+21622333444' }],
    fetchIdsByEmailFn: async () => ['self-uid'],
    fetchIdsByPhoneFn: async () => ['self-uid'],
  });
  assert.equal(selfOk.emailExists, false);
  assert.equal(selfOk.phoneExists, false);
  assert.equal(selfOk.errorMessage, null);

  // 5. Permission-denied fallback degrades cleanly
  const permOk = await findAccountUniquenessConflicts({
    email: 'x@example.com',
    phone: '+21622333444',
    fetchIdsByEmailFn: async () => {
      const err = new Error('Missing or insufficient permissions.');
      err.code = 'permission-denied';
      throw err;
    },
    fetchIdsByPhoneFn: async () => {
      const err = new Error('Missing or insufficient permissions.');
      err.code = 'permission-denied';
      throw err;
    },
  });
  assert.equal(permOk.errorMessage, null);

  // 6. Verify Auth, ParentOverview, and AdminOverview enforce findAccountUniquenessConflicts
  const root = process.cwd();
  const authSrc = fs.readFileSync(path.join(root, 'src/pages/Auth.tsx'), 'utf8');
  const parentSrc = fs.readFileSync(path.join(root, 'src/components/dashboard/ParentOverview.tsx'), 'utf8');
  const adminSrc = fs.readFileSync(path.join(root, 'src/components/dashboard/AdminOverview.tsx'), 'utf8');

  assert.ok(authSrc.includes('findAccountUniquenessConflicts'));
  assert.ok(parentSrc.includes('findAccountUniquenessConflicts'));
  assert.ok(adminSrc.includes('findAccountUniquenessConflicts'));
});




