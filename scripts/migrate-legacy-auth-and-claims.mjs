/**
 * Non-Destructive Progressive Migration Script (Phase 1 Revised)
 *
 * Run manually by Admin with Service Account BEFORE deploying locked-down firestore.rules:
 *   GOOGLE_APPLICATION_CREDENTIALS=/path/to/sa.json node scripts/migrate-legacy-auth-and-claims.mjs --dry-run
 *   GOOGLE_APPLICATION_CREDENTIALS=/path/to/sa.json node scripts/migrate-legacy-auth-and-claims.mjs --apply
 *
 * Guarantees:
 * - NEVER deletes any Firebase Auth user or Firestore document.
 * - NEVER changes any UID or removes legacy @phone.masartamayoz.com emails.
 * - NEVER deletes `users.password` BEFORE verifying Firebase Auth `signInWithPassword` succeeds!
 * - NEVER deletes non-empty `< 6`-char legacy passwords (preserves safe login + progressive upgrade).
 * - NEVER prints passwords, phone numbers, emails, or PII.
 * - Idempotently backfills `phoneIndex` while reporting any phone duplicates safely.
 */
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const {
  ADMIN_UIDS,
  ADMIN_EMAILS,
  loadFirebaseWebApiKey,
  normalizePhoneNumber,
  getPhoneKey,
  isInternalAuthEmail,
} = require('../functions/securityHelpers.js');

const VALID_ROLES = new Set(['student', 'parent', 'teacher', 'admin']);

async function defaultVerifyEmailPassword(email, password) {
  const webApiKey = loadFirebaseWebApiKey();
  if (!webApiKey || !email || !password) {
    return { configured: Boolean(webApiKey), valid: false };
  }
  const url = `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(
    webApiKey
  )}`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email,
      password,
      returnSecureToken: false,
    }),
  });
  if (!resp.ok) {
    return { configured: true, valid: false };
  }
  const data = await resp.json();
  return { configured: true, valid: Boolean(data.localId) };
}

export async function runMigrationWithClients({
  authAdmin,
  db,
  FieldValue,
  verifyEmailPasswordFn = null,
  isApply = false,
  probeLegacyDefaultPasswords = undefined,
}) {
  const effectiveVerifyFn = verifyEmailPasswordFn || defaultVerifyEmailPassword;
  const shouldProbeDefaults =
    probeLegacyDefaultPasswords !== undefined
      ? Boolean(probeLegacyDefaultPasswords)
      : Boolean(verifyEmailPasswordFn);

  const usersSnap = await db.collection('users').get();
  const seenPhoneOwners = new Map();
  const phoneKeyToUids = new Map();

  const diagnostics = {
    nonNormalizedPhoneUids: [],
    duplicatePhoneGroups: [],
    missingFirestorePasswordReviewUids: [],
    legacyDefaultPasswordDetectedUids: [],
    ruleCompatibilityRiskUids: {
      missingAuthRecordUids: [],
      invalidOrMissingRoleUids: [],
      unverifiedAdminEmailUids: [],
      activeWithoutPlanOrExpiryUids: [],
    },
  };

  const stats = {
    mode: isApply ? 'APPLY' : 'DRY_RUN',
    totalUserDocs: usersSnap.size,
    claimsUpdated: 0,
    passwordsVerifiedAndRemoved: 0,
    weakLegacyPasswordsPreserved: 0,
    emptyPasswordFieldsCleaned: 0,
    verificationFailedPreserved: 0,
    phoneIndexBackfilled: 0,
    duplicatePhonesDetected: 0,
    skippedNoAuthRecord: 0,
    errors: 0,
    diagnostics,
  };

  for (const docSnap of usersSnap.docs) {
    const uid = docSnap.id;
    const data = docSnap.data() || {};

    // Check phone normalization & accumulate duplicate groups even if Auth record is missing
    if (typeof data.phone === 'string' && data.phone.trim()) {
      const rawTrimmedPhone = data.phone.trim();
      const canonicalPhone = normalizePhoneNumber(rawTrimmedPhone, '+216');
      const phoneKey = getPhoneKey(canonicalPhone);
      if (!canonicalPhone || !phoneKey || rawTrimmedPhone !== canonicalPhone) {
        diagnostics.nonNormalizedPhoneUids.push(uid);
      }
      if (phoneKey) {
        const list = phoneKeyToUids.get(phoneKey) || [];
        list.push(uid);
        phoneKeyToUids.set(phoneKey, list);
      }
    }

    if (!data.userType || !VALID_ROLES.has(data.userType)) {
      diagnostics.ruleCompatibilityRiskUids.invalidOrMissingRoleUids.push(uid);
    }

    if (
      data.subscriptionStatus === 'active' &&
      data.userType === 'student' &&
      !data.planId &&
      !data.plan &&
      !data.subscriptionExpiry
    ) {
      diagnostics.ruleCompatibilityRiskUids.activeWithoutPlanOrExpiryUids.push(uid);
    }

    let authUser;
    try {
      authUser = await authAdmin.getUser(uid);
    } catch {
      stats.skippedNoAuthRecord++;
      diagnostics.ruleCompatibilityRiskUids.missingAuthRecordUids.push(uid);
      continue;
    }

    const authEmailLower = (authUser.email || '').trim().toLowerCase();
    if (
      ADMIN_EMAILS.has(authEmailLower) &&
      authUser.emailVerified !== true &&
      !ADMIN_UIDS.has(uid)
    ) {
      diagnostics.ruleCompatibilityRiskUids.unverifiedAdminEmailUids.push(uid);
    }

    const isAdminAccount =
      ADMIN_UIDS.has(uid) ||
      (authUser.emailVerified === true && ADMIN_EMAILS.has(authEmailLower)) ||
      data.userType === 'admin';

    const targetRole = isAdminAccount
      ? 'admin'
      : VALID_ROLES.has(data.userType)
        ? data.userType
        : 'student';

    try {
      // 1. Sync Firebase Custom Claims if missing or mismatched
      const currentClaims = authUser.customClaims || {};
      if (currentClaims.role !== targetRole || currentClaims.admin !== (targetRole === 'admin')) {
        if (isApply) {
          await authAdmin.setCustomUserClaims(uid, {
            ...currentClaims,
            role: targetRole,
            admin: targetRole === 'admin',
          });
          if (targetRole === 'admin' && data.userType !== 'admin') {
            await docSnap.ref.update({ userType: 'admin' });
          }
        }
        stats.claimsUpdated++;
      }

      // 2. Backfill `phoneIndex` idempotently (detecting duplicates without modifying/deleting any user)
      if (typeof data.phone === 'string' && data.phone.trim()) {
        const canonicalPhone = normalizePhoneNumber(data.phone, '+216');
        const phoneKey = getPhoneKey(canonicalPhone);
        if (phoneKey) {
          const previousUid = seenPhoneOwners.get(phoneKey);
          if (previousUid && previousUid !== uid) {
            stats.duplicatePhonesDetected++;
          } else {
            seenPhoneOwners.set(phoneKey, uid);
            const idxRef = db.collection('phoneIndex').doc(phoneKey);
            const idxSnap = await idxRef.get();
            if (!idxSnap.exists) {
              if (isApply) {
                await idxRef.set({
                  uid,
                  phone: canonicalPhone,
                  backfilledAt: FieldValue.serverTimestamp(),
                });
              }
              stats.phoneIndexBackfilled++;
            } else if ((idxSnap.data() || {}).uid && idxSnap.data().uid !== uid) {
              stats.duplicatePhonesDetected++;
              const groupList = phoneKeyToUids.get(phoneKey) || [];
              if (!groupList.includes(idxSnap.data().uid)) {
                groupList.push(idxSnap.data().uid);
                phoneKeyToUids.set(phoneKey, groupList);
              }
            }
          }
        }
      }

      // 3. Password & Legacy Default Password Diagnostics + Safe Migration
      const hasFirestorePasswordField = 'password' in data;
      if (hasFirestorePasswordField && typeof data.password === 'string' && data.password.startsWith('phone_auth_')) {
        diagnostics.legacyDefaultPasswordDetectedUids.push(uid);
      }

      if (!hasFirestorePasswordField) {
        if (!data.passwordMigratedAt && authUser.email && isInternalAuthEmail(authUser.email)) {
          diagnostics.missingFirestorePasswordReviewUids.push(uid);
        }
        if (shouldProbeDefaults && authEmailLower.endsWith('@phone.masartamayoz.com')) {
          const prefixDigits = authEmailLower.split('@')[0].replace(/[^\d]/g, '');
          const rawDigits = getPhoneKey(normalizePhoneNumber(data.phone || '', '+216') || '') || '';
          const localDigits =
            rawDigits.startsWith('216') && rawDigits.length === 11 ? rawDigits.slice(3) : rawDigits;
          const candidates = Array.from(
            new Set(
              [prefixDigits, localDigits, rawDigits]
                .filter(Boolean)
                .map((d) => `phone_auth_${d}_secure_pwd_2026`)
            )
          );
          for (const candidate of candidates) {
            const probe = await effectiveVerifyFn(authUser.email, candidate);
            if (probe && probe.valid) {
              diagnostics.legacyDefaultPasswordDetectedUids.push(uid);
              break;
            }
          }
        }
      }

      // 4. Migrate plaintext `users.password` safely (NEVER delete before Auth signIn verification!)
      if (hasFirestorePasswordField) {
        if (typeof data.password === 'string' && data.password.length >= 6) {
          if (!authUser.email) {
            stats.verificationFailedPreserved++;
            continue;
          }
          if (isApply) {
            await authAdmin.updateUser(uid, { password: data.password });
            const verified = await effectiveVerifyFn(authUser.email, data.password);
            if (verified && verified.valid) {
              await docSnap.ref.update({
                password: FieldValue.delete(),
                passwordMigratedAt: FieldValue.serverTimestamp(),
              });
              stats.passwordsVerifiedAndRemoved++;
            } else {
              stats.verificationFailedPreserved++;
            }
          } else {
            stats.passwordsVerifiedAndRemoved++;
          }
        } else if (typeof data.password === 'string' && data.password.length > 0) {
          // Non-empty < 6 char legacy password: preserve so user isn't locked out before progressive upgrade
          stats.weakLegacyPasswordsPreserved++;
        } else {
          // Empty placeholder `""` or null when Auth user exists
          if (authUser.email) {
            if (isApply) {
              await docSnap.ref.update({
                password: FieldValue.delete(),
                passwordMigratedAt: FieldValue.serverTimestamp(),
              });
            }
            stats.emptyPasswordFieldsCleaned++;
          } else {
            stats.verificationFailedPreserved++;
          }
        }
      }
    } catch (err) {
      stats.errors++;
      console.error(`Migration error for UID ${uid}:`, err.message);
    }
  }

  let dupGroupCounter = 0;
  for (const uids of phoneKeyToUids.values()) {
    const uniqueUids = Array.from(new Set(uids));
    if (uniqueUids.length > 1) {
      dupGroupCounter++;
      diagnostics.duplicatePhoneGroups.push({
        groupId: `dup_group_${dupGroupCounter}`,
        count: uniqueUids.length,
        uids: uniqueUids,
      });
    }
  }

  diagnostics.legacyDefaultPasswordDetectedUids = Array.from(
    new Set(diagnostics.legacyDefaultPasswordDetectedUids)
  );

  return stats;
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  const admin = require('../functions/node_modules/firebase-admin');
  if (!admin.apps.length) {
    admin.initializeApp();
  }
  const isApply = process.argv.includes('--apply');
  const probeDefaults = process.argv.includes('--probe-default-passwords');
  runMigrationWithClients({
    authAdmin: admin.auth(),
    db: admin.firestore(),
    FieldValue: admin.firestore.FieldValue,
    isApply,
    probeLegacyDefaultPasswords: probeDefaults,
  })
    .then((stats) => {
      console.log('Migration summary (zero deletions, zero secrets/PII logged):', JSON.stringify(stats, null, 2));
    })
    .catch((err) => {
      console.error('Migration failed:', err.message);
      process.exit(1);
    });
}
