/**
 * Authoritative Auth & Phone Uniqueness Service for Masar Tamayoz
 * Shared by Firebase Cloud Functions (functions/index.js) and automated test suite.
 */
const {
  ADMIN_UIDS,
  ADMIN_EMAILS,
  loadFirebaseWebApiKey,
  normalizePhoneNumber,
  getPhoneKey,
  buildPhoneVariants,
  buildInternalAuthEmail,
  isInternalAuthEmail,
  validatePasswordStrength,
  safeComparePasswords,
  evaluateRateLimitState,
  recordFailedAttemptState,
  hashClientIp,
} = require("./securityHelpers");

const VALID_ROLES = new Set(["student", "parent", "teacher", "admin"]);
const SELF_REG_ROLES = new Set(["student", "parent"]);

async function verifyEmailPasswordWithIdentityToolkit(email, password) {
  const emulatorHost = (process.env.FIREBASE_AUTH_EMULATOR_HOST || "").trim();
  let url;
  if (emulatorHost) {
    const cleanHost = emulatorHost.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
    url = `http://${cleanHost}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=emulator-dummy-api-key`;
  } else {
    const webApiKey = loadFirebaseWebApiKey();
    if (!webApiKey) {
      return { configured: false, valid: false };
    }
    url = `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(
      webApiKey
    )}`;
  }

  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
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
  return { configured: true, valid: Boolean(data.localId), localId: data.localId };
}

function createAuthService(deps = {}) {
  const authAdmin = deps.authAdmin;
  const firestoreDb = deps.db;
  const fv = deps.FieldValue;
  const verifyEmailPasswordFn =
    deps.verifyEmailPasswordFn || verifyEmailPasswordWithIdentityToolkit;
  const nowFn = deps.nowFn || (() => Date.now());
  const errorFactory =
    deps.createError ||
    ((code, message) => {
      const err = new Error(message);
      err.code = code;
      return err;
    });

  async function syncClaims(uid) {
    const [authUser, userDoc] = await Promise.all([
      authAdmin.getUser(uid),
      firestoreDb.collection("users").doc(uid).get(),
    ]);

    const userData = userDoc.exists ? userDoc.data() || {} : {};
    const emailLower = (authUser.email || userData.email || "").trim().toLowerCase();
    const isBootstrapAdmin =
      ADMIN_UIDS.has(uid) ||
      (authUser.emailVerified === true && ADMIN_EMAILS.has(emailLower));

    let targetRole = "student";
    if (isBootstrapAdmin || userData.userType === "admin") {
      targetRole = "admin";
    } else if (VALID_ROLES.has(userData.userType)) {
      targetRole = userData.userType;
    }

    const currentClaims = authUser.customClaims || {};
    const isAdminRole = targetRole === "admin";
    if (currentClaims.role !== targetRole || currentClaims.admin !== isAdminRole) {
      await authAdmin.setCustomUserClaims(uid, {
        ...currentClaims,
        role: targetRole,
        admin: isAdminRole,
      });
    }

    if (isAdminRole && userDoc.exists && userData.userType !== "admin") {
      await userDoc.ref.update({
        userType: "admin",
        updatedAt: fv.serverTimestamp(),
      });
    }

    return targetRole;
  }

  function getRateLimitOptions(action) {
    const isReg = action === "reg";
    return {
      pair: {
        maxAttempts: isReg ? 8 : 5,
        windowMs: 15 * 60 * 1000,
        lockoutMs: 15 * 60 * 1000,
      },
      ip: {
        maxAttempts: isReg ? 20 : 25,
        windowMs: 15 * 60 * 1000,
        lockoutMs: 15 * 60 * 1000,
      },
      phoneDist: {
        maxAttempts: isReg ? 25 : 20,
        windowMs: 30 * 60 * 1000,
        lockoutMs: 15 * 60 * 1000,
      },
    };
  }

  function buildRateBuckets(action, phoneKey, clientIp) {
    const ipHash = hashClientIp(clientIp || "unknown");
    return {
      pairKey: `${action}_${phoneKey}_${ipHash}`,
      ipKey: `ip_${action}_${ipHash}`,
      phoneDistKey: `dist_${action}_${phoneKey}`,
      ipHash,
    };
  }

  async function assertRateLimitAllowed(bucketKey, options) {
    const ref = firestoreDb.collection("authRateLimits").doc(bucketKey);
    const snap = await ref.get();
    const state = evaluateRateLimitState(snap.exists ? snap.data() : null, nowFn(), options);
    if (!state.allowed) {
      const waitMins = Math.max(1, Math.ceil(state.retryAfterSec / 60));
      throw errorFactory(
        "resource-exhausted",
        `تم تجاوز الحد المسموح من المحاولات مؤقتاً. يرجى المحاولة بعد ${waitMins} دقيقة.`
      );
    }
    return ref;
  }

  async function assertMultiLevelRateLimit(action, phoneKey, clientIp) {
    const opts = getRateLimitOptions(action);
    const buckets = buildRateBuckets(action, phoneKey, clientIp);
    await Promise.all([
      assertRateLimitAllowed(buckets.pairKey, opts.pair),
      assertRateLimitAllowed(buckets.ipKey, opts.ip),
      assertRateLimitAllowed(buckets.phoneDistKey, opts.phoneDist),
    ]);
    return buckets;
  }

  async function recordRateLimitFailure(bucketKey, options) {
    const ref = firestoreDb.collection("authRateLimits").doc(bucketKey);
    return firestoreDb.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const outcome = recordFailedAttemptState(
        snap.exists ? snap.data() : null,
        nowFn(),
        options
      );
      tx.set(ref, outcome.nextRecord, { merge: true });
      return outcome;
    });
  }

  async function recordMultiLevelFailure(action, phoneKey, clientIp) {
    const opts = getRateLimitOptions(action);
    const buckets = buildRateBuckets(action, phoneKey, clientIp);
    const [pairRes, ipRes, distRes] = await Promise.all([
      recordRateLimitFailure(buckets.pairKey, opts.pair),
      recordRateLimitFailure(buckets.ipKey, opts.ip),
      recordRateLimitFailure(buckets.phoneDistKey, opts.phoneDist),
    ]);
    const lockedRes = [pairRes, ipRes, distRes].find((r) => r.locked);
    return lockedRes || pairRes;
  }

  async function clearRateLimit(bucketKey) {
    try {
      const ref = firestoreDb.collection("authRateLimits").doc(bucketKey);
      const snap = await ref.get();
      if (snap.exists) {
        await ref.set(
          { attemptCount: 0, lockedUntilMs: 0, windowStartMs: 0, resetAtMs: nowFn() },
          { merge: true }
        );
      }
    } catch {
      // Non-fatal cleanup
    }
  }

  async function clearTargetRateLimits(action, phoneKey, clientIp) {
    const buckets = buildRateBuckets(action, phoneKey, clientIp);
    await Promise.all([
      clearRateLimit(buckets.pairKey),
      clearRateLimit(buckets.phoneDistKey),
    ]);
  }

  async function ensurePhoneNotUsedByAnotherUser(canonicalPhone, countryDialCode, excludeUid = null) {
    const phoneKey = getPhoneKey(canonicalPhone);
    if (!phoneKey) {
      throw errorFactory("invalid-argument", "يرجى إدخال رقم هاتف صحيح");
    }

    const indexRef = firestoreDb.collection("phoneIndex").doc(phoneKey);
    const indexSnap = await indexRef.get();
    if (indexSnap.exists) {
      const ownerUid = (indexSnap.data() || {}).uid;
      if (ownerUid && ownerUid !== excludeUid) {
        throw errorFactory(
          "already-exists",
          "رقم الهاتف مسجّل مسبقاً في المنصة. يرجى تسجيل الدخول أو استخدام رقم آخر."
        );
      }
    }

    const variants = buildPhoneVariants(canonicalPhone, countryDialCode);
    if (variants.length > 0) {
      const existingSnap = await firestoreDb
        .collection("users")
        .where("phone", "in", variants.slice(0, 10))
        .limit(5)
        .get();
      for (const d of existingSnap.docs) {
        if (d.id !== excludeUid) {
          throw errorFactory(
            "already-exists",
            "رقم الهاتف مسجّل مسبقاً في المنصة. يرجى تسجيل الدخول أو استخدام رقم آخر."
          );
        }
      }
    }

    return { phoneKey, indexRef };
  }

  async function registerWithPhoneAndPassword(payload = {}) {
    const {
      firstName = "",
      lastName = "",
      phone = "",
      countryDialCode = "+216",
      password = "",
      email = "",
      userType = "student",
      level = "7",
      birthDate = "",
      wilaya = "",
      moughataa = "",
      school = "",
      parentFirstName = "",
      parentLastName = "",
    } = payload;

    const cleanFirst = String(firstName).trim();
    const cleanLast = String(lastName).trim();
    const cleanWilaya = String(wilaya).trim();
    const safeRole = SELF_REG_ROLES.has(userType) ? userType : null;

    if (!safeRole) {
      throw errorFactory(
        "permission-denied",
        "نوع الحساب المسموح به للتسجيل الذاتي هو تلميذ أو ولي أمر فقط"
      );
    }
    if (!cleanFirst || !cleanLast || cleanFirst.length > 100 || cleanLast.length > 100) {
      throw errorFactory("invalid-argument", "يرجى إدخال الاسم واللقب بشكل صحيح");
    }

    const canonicalPhone = normalizePhoneNumber(phone, countryDialCode);
    if (!canonicalPhone) {
      throw errorFactory("invalid-argument", "يرجى إدخال رقم هاتف صحيح");
    }

    const pwdCheck = validatePasswordStrength(password, canonicalPhone);
    if (!pwdCheck.ok) {
      throw errorFactory("invalid-argument", pwdCheck.error);
    }

    if (safeRole === "student") {
      if (!String(level || "").trim() || !String(birthDate || "").trim() || !cleanWilaya) {
        throw errorFactory(
          "invalid-argument",
          "يرجى تحديد المستوى الدراسي وتاريخ الميلاد والولاية للتلميذ"
        );
      }
    } else if (!cleanWilaya) {
      throw errorFactory("invalid-argument", "يرجى اختيار الولاية");
    }

    const trimmedEmail = typeof email === "string" ? email.trim() : "";
    if (trimmedEmail) {
      const emailLooksValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail);
      if (!emailLooksValid || trimmedEmail.length > 200 || isInternalAuthEmail(trimmedEmail)) {
        throw errorFactory("invalid-argument", "صيغة البريد الإلكتروني غير صالحة");
      }
    }

    const clientIp = arguments[1]?.clientIp || payload.clientIp || "unknown";
    const phoneKey = getPhoneKey(canonicalPhone);
    await assertMultiLevelRateLimit("reg", phoneKey, clientIp);

    try {
      await ensurePhoneNotUsedByAnotherUser(canonicalPhone, countryDialCode);
    } catch (dupErr) {
      await recordMultiLevelFailure("reg", phoneKey, clientIp);
      throw dupErr;
    }

    const authEmail = trimmedEmail || buildInternalAuthEmail(canonicalPhone);
    const displayName = `${cleanFirst} ${cleanLast}`;

    let userRecord;
    try {
      userRecord = await authAdmin.createUser({
        email: authEmail,
        password,
        displayName,
      });
    } catch (authErr) {
      if (
        authErr &&
        (authErr.code === "auth/email-already-exists" ||
          String(authErr.message).includes("email"))
      ) {
        throw errorFactory(
          "already-exists",
          "تعذّر إنشاء الحساب: البريد الإلكتروني مستخدم مسبقاً. يرجى تسجيل الدخول."
        );
      }
      throw errorFactory("invalid-argument", authErr?.message || "تعذّر إنشاء حساب المصادقة");
    }

    try {
      await authAdmin.setCustomUserClaims(userRecord.uid, {
        role: safeRole,
        admin: false,
      });

      const parentFirst = safeRole === "student" ? String(parentFirstName || "").trim() : "";
      const parentLast = safeRole === "student" ? String(parentLastName || "").trim() : "";
      const parentFullName =
        parentFirst || parentLast ? `${parentFirst} ${parentLast}`.trim() : "";

      const indexRef = firestoreDb.collection("phoneIndex").doc(phoneKey);
      const userRef = firestoreDb.collection("users").doc(userRecord.uid);

      await firestoreDb.runTransaction(async (tx) => {
        const idxSnap = await tx.get(indexRef);
        if (idxSnap.exists && (idxSnap.data() || {}).uid !== userRecord.uid) {
          throw errorFactory(
            "already-exists",
            "رقم الهاتف مسجّل مسبقاً في المنصة. يرجى تسجيل الدخول أو استخدام رقم آخر."
          );
        }

        tx.set(indexRef, {
          uid: userRecord.uid,
          phone: canonicalPhone,
          createdAt: fv.serverTimestamp(),
        });

        tx.set(userRef, {
          uid: userRecord.uid,
          firstName: cleanFirst,
          lastName: cleanLast,
          displayName,
          email: trimmedEmail,
          hasRealEmail: Boolean(trimmedEmail),
          phone: canonicalPhone,
          phoneKey,
          phoneVerified: false,
          otpVerificationStatus: "disabled_pending_future_release",
          authMethod: trimmedEmail ? "email_and_phone_password" : "phone_password",
          parentFirstName: parentFirst,
          parentLastName: parentLast,
          parentName: parentFullName,
          userType: safeRole,
          level: safeRole === "student" ? String(level) : "",
          birthDate: safeRole === "student" ? String(birthDate) : "",
          wilaya: cleanWilaya,
          moughataa: String(moughataa || ""),
          school: String(school || ""),
          subscriptionStatus: "inactive",
          registrationCompleted: true,
          createdAt: fv.serverTimestamp(),
        });
      });

      await clearTargetRateLimits("reg", phoneKey, clientIp);
      const customToken = await authAdmin.createCustomToken(userRecord.uid, {
        role: safeRole,
        admin: false,
      });

      return {
        customToken,
        uid: userRecord.uid,
        role: safeRole,
      };
    } catch (err) {
      try {
        await authAdmin.deleteUser(userRecord.uid);
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  async function claimPhoneAndCompleteGoogleProfile(uid, payload = {}) {
    if (!uid) {
      throw errorFactory("unauthenticated", "يجب تسجيل الدخول عبر Google أولاً");
    }

    const {
      firstName = "",
      lastName = "",
      phone = "",
      countryDialCode = "+216",
      userType = "student",
      level = "7",
      birthDate = "",
      wilaya = "",
      moughataa = "",
      school = "",
      parentFirstName = "",
      parentLastName = "",
    } = payload;

    const cleanFirst = String(firstName).trim();
    const cleanLast = String(lastName).trim();
    const cleanWilaya = String(wilaya).trim();
    const safeRole = SELF_REG_ROLES.has(userType) ? userType : null;

    if (!safeRole) {
      throw errorFactory("permission-denied", "نوع الحساب المسموح به هو تلميذ أو ولي أمر فقط");
    }
    if (!cleanFirst || !cleanLast) {
      throw errorFactory("invalid-argument", "يرجى إدخال الاسم واللقب");
    }

    const canonicalPhone = normalizePhoneNumber(phone, countryDialCode);
    if (!canonicalPhone) {
      throw errorFactory("invalid-argument", "يرجى إدخال رقم هاتف صحيح");
    }

    if (safeRole === "student") {
      if (!String(level || "").trim() || !String(birthDate || "").trim() || !cleanWilaya) {
        throw errorFactory(
          "invalid-argument",
          "يرجى تحديد المستوى الدراسي وتاريخ الميلاد والولاية"
        );
      }
    } else if (!cleanWilaya) {
      throw errorFactory("invalid-argument", "يرجى اختيار الولاية");
    }

    const [authUser, existingUserSnap] = await Promise.all([
      authAdmin.getUser(uid),
      firestoreDb.collection("users").doc(uid).get(),
    ]);

    if (existingUserSnap.exists) {
      const existingData = existingUserSnap.data() || {};
      if (existingData.userType === "admin" || existingData.userType === "teacher") {
        throw errorFactory(
          "permission-denied",
          "لا يمكن تعديل دور حساب إداري أو أستاذ عبر هذه الواجهة"
        );
      }
    }

    const { phoneKey, indexRef } = await ensurePhoneNotUsedByAnotherUser(
      canonicalPhone,
      countryDialCode,
      uid
    );

    const displayName = `${cleanFirst} ${cleanLast}`;
    const parentFirst = safeRole === "student" ? String(parentFirstName || "").trim() : "";
    const parentLast = safeRole === "student" ? String(parentLastName || "").trim() : "";
    const parentFullName = parentFirst || parentLast ? `${parentFirst} ${parentLast}`.trim() : "";
    const existingSubStatus = existingUserSnap.exists
      ? (existingUserSnap.data() || {}).subscriptionStatus || "inactive"
      : "inactive";

    await firestoreDb.runTransaction(async (tx) => {
      const idxSnap = await tx.get(indexRef);
      if (idxSnap.exists && (idxSnap.data() || {}).uid !== uid) {
        throw errorFactory(
          "already-exists",
          "رقم الهاتف مسجّل مسبقاً في المنصة. يرجى استخدام رقم آخر."
        );
      }
      tx.set(indexRef, {
        uid,
        phone: canonicalPhone,
        updatedAt: fv.serverTimestamp(),
      });
      tx.set(
        firestoreDb.collection("users").doc(uid),
        {
          uid,
          firstName: cleanFirst,
          lastName: cleanLast,
          displayName,
          email: authUser.email || "",
          hasRealEmail: Boolean(authUser.email && !isInternalAuthEmail(authUser.email)),
          phone: canonicalPhone,
          phoneKey,
          phoneVerified: false,
          otpVerificationStatus: "disabled_pending_future_release",
          authMethod: "google",
          parentFirstName: parentFirst,
          parentLastName: parentLast,
          parentName: parentFullName,
          userType: safeRole,
          level: safeRole === "student" ? String(level) : "",
          birthDate: safeRole === "student" ? String(birthDate) : "",
          wilaya: cleanWilaya,
          moughataa: String(moughataa || ""),
          school: String(school || ""),
          subscriptionStatus: existingSubStatus,
          registrationCompleted: true,
          createdAt: fv.serverTimestamp(),
        },
        { merge: true }
      );
    });

    await authAdmin.updateUser(uid, { displayName });
    const finalRole = await syncClaims(uid);
    return { success: true, role: finalRole };
  }

  async function findLegacyUsersByNormalizedPhone(phoneKey, countryDialCode, seenUids) {
    const extraDocs = [];
    const addCandidateIfMatch = (docSnap, allowMissingPhone = false) => {
      if (!docSnap || !docSnap.exists || seenUids.has(docSnap.id)) return;
      const d = docSnap.data() || {};
      const raw = typeof d.phone === "string" ? d.phone.trim() : "";
      const normKey = raw ? getPhoneKey(normalizePhoneNumber(raw, countryDialCode)) : null;
      const tunisianFallbackKey =
        raw && phoneKey.startsWith("216") && phoneKey.length === 11
          ? getPhoneKey(normalizePhoneNumber(raw, "+216"))
          : null;
      const hasMissingPhoneField = d.phone === undefined || d.phone === null;
      if (
        normKey === phoneKey ||
        tunisianFallbackKey === phoneKey ||
        (allowMissingPhone && hasMissingPhoneField)
      ) {
        seenUids.add(docSnap.id);
        extraDocs.push(docSnap);
      }
    };

    // Fast O(1) Auth lookup for legacy @phone.masartamayoz.com emails if supported
    if (typeof authAdmin.getUserByEmail === "function") {
      const legacyEmails = new Set([`${phoneKey}@phone.masartamayoz.com`]);
      if (phoneKey.startsWith("216") && phoneKey.length === 11) {
        legacyEmails.add(`${phoneKey.slice(3)}@phone.masartamayoz.com`);
      }
      for (const candidateEmail of legacyEmails) {
        try {
          const rec = await authAdmin.getUserByEmail(candidateEmail);
          if (rec && rec.uid && !seenUids.has(rec.uid)) {
            const uSnap = await firestoreDb.collection("users").doc(rec.uid).get();
            addCandidateIfMatch(uSnap, true);
          }
        } catch {
          // Ignore not-found
        }
      }
    }

    // Bounded collection fallback for arbitrary legacy formatting (e.g. "98-765 432", "+216 98 765 432")
    const usersColl = firestoreDb.collection("users");
    if (typeof usersColl.get === "function") {
      const allSnap = await usersColl.get();
      for (const d of allSnap.docs) {
        addCandidateIfMatch(d, false);
      }
    }

    return extraDocs;
  }

  function resolveReadOnlyLoginRole(authUser, userData = {}) {
    const uid = authUser?.uid || "";
    const currentClaims = authUser?.customClaims || {};
    const authEmailLower =
      typeof authUser?.email === "string" ? authUser.email.trim().toLowerCase() : "";

    const isTrustedAdmin =
      currentClaims.admin === true ||
      currentClaims.role === "admin" ||
      ADMIN_UIDS.has(uid) ||
      (authUser?.emailVerified === true && ADMIN_EMAILS.has(authEmailLower));

    if (isTrustedAdmin) {
      return "admin";
    }

    if (
      currentClaims.role === "teacher" ||
      currentClaims.role === "parent" ||
      currentClaims.role === "student"
    ) {
      return currentClaims.role;
    }

    const docRole = userData?.userType;
    if (docRole === "teacher" || docRole === "parent" || docRole === "student") {
      return docRole;
    }

    return "student";
  }

  async function tryAuthenticateCandidates({
    docs,
    password,
    phoneKey,
    canonicalPhone,
    clientIp,
    indexSnap,
    onBackfillPhoneIndex,
    skipAccountMutations = false,
  }) {
    for (const userDoc of docs) {
      const uid = userDoc.id;
      const data = userDoc.data() || {};

      let authUser;
      try {
        authUser = await authAdmin.getUser(uid);
      } catch {
        continue;
      }

      const loginEmail = authUser.email || data.email;
      const hasLegacyFirestorePassword =
        typeof data.password === "string" && data.password.length > 0;

      if (hasLegacyFirestorePassword) {
        if (!safeComparePasswords(password, data.password)) {
          continue;
        }
        if (skipAccountMutations) {
          await clearTargetRateLimits("login", phoneKey, clientIp);
          const role = resolveReadOnlyLoginRole(authUser, data);
          const customToken = await authAdmin.createCustomToken(uid, {
            role,
            admin: role === "admin",
          });
          return {
            customToken,
            migrated: false,
            requiresPasswordUpgrade: false,
            role,
          };
        }
        if (password.length >= 6 && loginEmail) {
          await authAdmin.updateUser(uid, { password });
          const verified = await verifyEmailPasswordFn(loginEmail, password);
          if (verified.valid) {
            await userDoc.ref.update({
              password: fv.delete(),
              passwordMigratedAt: fv.serverTimestamp(),
            });
          }
          if (!indexSnap.exists && typeof onBackfillPhoneIndex === "function") {
            await onBackfillPhoneIndex(uid, canonicalPhone || data.phone);
          }
          await clearTargetRateLimits("login", phoneKey, clientIp);
          const role = await syncClaims(uid);
          const customToken = await authAdmin.createCustomToken(uid, {
            role,
            admin: role === "admin",
          });
          return {
            customToken,
            migrated: Boolean(verified.valid),
            requiresPasswordUpgrade: false,
            role,
          };
        }

        if (!indexSnap.exists && typeof onBackfillPhoneIndex === "function") {
          await onBackfillPhoneIndex(uid, canonicalPhone || data.phone);
        }
        await clearTargetRateLimits("login", phoneKey, clientIp);
        const role = await syncClaims(uid);
        const customToken = await authAdmin.createCustomToken(uid, {
          role,
          admin: role === "admin",
        });
        return {
          customToken,
          migrated: false,
          requiresPasswordUpgrade: true,
          role,
        };
      }

      if (loginEmail) {
        const isLegacySyntheticEmail = String(loginEmail)
          .trim()
          .toLowerCase()
          .endsWith("@phone.masartamayoz.com");
        if (isLegacySyntheticEmail && password.startsWith("phone_auth_")) {
          continue;
        }
        const check = await verifyEmailPasswordFn(loginEmail, password);
        if (check.valid) {
          if (skipAccountMutations) {
            await clearTargetRateLimits("login", phoneKey, clientIp);
            const role = resolveReadOnlyLoginRole(authUser, data);
            const customToken = await authAdmin.createCustomToken(uid, {
              role,
              admin: role === "admin",
            });
            return {
              customToken,
              migrated: false,
              requiresPasswordUpgrade: false,
              role,
            };
          }
          if ("password" in data) {
            await userDoc.ref.update({
              password: fv.delete(),
              passwordMigratedAt: fv.serverTimestamp(),
            });
          }
          if (!indexSnap.exists && typeof onBackfillPhoneIndex === "function") {
            await onBackfillPhoneIndex(uid, canonicalPhone || data.phone);
          }
          await clearTargetRateLimits("login", phoneKey, clientIp);
          const role = await syncClaims(uid);
          const customToken = await authAdmin.createCustomToken(uid, {
            role,
            admin: role === "admin",
          });
          return {
            customToken,
            migrated: false,
            requiresPasswordUpgrade: false,
            role,
          };
        }
      }
    }
    return null;
  }

  async function performPhonePasswordLogin({
    phone,
    countryDialCode = "+216",
    password,
    clientIp = "unknown",
    skipAccountMutations = false,
  }) {
    if (!phone || !password || typeof password !== "string") {
      throw errorFactory("invalid-argument", "رقم الهاتف وكلمة المرور مطلوبان");
    }

    const canonicalPhone = normalizePhoneNumber(phone, countryDialCode);
    const variants = buildPhoneVariants(phone, countryDialCode);
    if (!canonicalPhone && variants.length === 0) {
      throw errorFactory("invalid-argument", "يرجى إدخال رقم هاتف صحيح");
    }

    const phoneKey = getPhoneKey(canonicalPhone) || String(phone).replace(/[^\d]/g, "");
    await assertMultiLevelRateLimit("login", phoneKey, clientIp);

    const candidateDocs = [];
    const seenUids = new Set();
    let scannedFallback = false;

    const indexRef = firestoreDb.collection("phoneIndex").doc(phoneKey);
    const indexSnap = await indexRef.get();
    if (indexSnap.exists && (indexSnap.data() || {}).uid) {
      const idxUid = indexSnap.data().uid;
      const docSnap = await firestoreDb.collection("users").doc(idxUid).get();
      if (docSnap.exists) {
        const docData = docSnap.data() || {};
        const rawDocPhone =
          typeof docData.phone === "string" ? docData.phone.trim() : "";
        const docPhoneKey = rawDocPhone
          ? getPhoneKey(normalizePhoneNumber(rawDocPhone, countryDialCode))
          : null;
        const tunisianFallbackKey =
          rawDocPhone && phoneKey.startsWith("216") && phoneKey.length === 11
            ? getPhoneKey(normalizePhoneNumber(rawDocPhone, "+216"))
            : null;
        const phoneMatchesCurrentUser =
          Boolean(rawDocPhone) &&
          (docPhoneKey === phoneKey ||
            tunisianFallbackKey === phoneKey ||
            variants.includes(rawDocPhone));

        seenUids.add(docSnap.id);
        if (phoneMatchesCurrentUser) {
          candidateDocs.push(docSnap);
        }
      }
    }

    if (variants.length > 0) {
      const snap = await firestoreDb
        .collection("users")
        .where("phone", "in", variants.slice(0, 10))
        .limit(10)
        .get();
      for (const d of snap.docs) {
        if (!seenUids.has(d.id)) {
          seenUids.add(d.id);
          candidateDocs.push(d);
        }
      }
    }

    const backfillIfUnique = async (matchedUid, matchedPhone) => {
      if (skipAccountMutations || indexSnap.exists || seenUids.size !== 1) return;
      if (!scannedFallback) {
        scannedFallback = true;
        await findLegacyUsersByNormalizedPhone(phoneKey, countryDialCode, seenUids);
      }
      if (seenUids.size === 1) {
        await indexRef.set({
          uid: matchedUid,
          phone: matchedPhone,
          backfilledAt: fv.serverTimestamp(),
        });
      }
    };

    // Pass 1: fast indexed + normalized variants lookup
    if (candidateDocs.length > 0) {
      const fastResult = await tryAuthenticateCandidates({
        docs: candidateDocs,
        password,
        phoneKey,
        canonicalPhone,
        clientIp,
        indexSnap,
        onBackfillPhoneIndex: backfillIfUnique,
        skipAccountMutations,
      });
      if (fastResult) {
        return fastResult;
      }
    }

    // Pass 2: safe fallback for non-normalized legacy phone strings or missing phoneIndex duplicates
    scannedFallback = true;
    const fallbackDocs = await findLegacyUsersByNormalizedPhone(
      phoneKey,
      countryDialCode,
      seenUids
    );
    if (fallbackDocs.length > 0) {
      const fallbackResult = await tryAuthenticateCandidates({
        docs: fallbackDocs,
        password,
        phoneKey,
        canonicalPhone,
        clientIp,
        indexSnap,
        onBackfillPhoneIndex: backfillIfUnique,
        skipAccountMutations,
      });
      if (fallbackResult) {
        return fallbackResult;
      }
    }

    const outcome = await recordMultiLevelFailure("login", phoneKey, clientIp);
    if (outcome.locked) {
      const waitMins = Math.max(1, Math.ceil(outcome.retryAfterSec / 60));
      throw errorFactory(
        "resource-exhausted",
        `تم تجاوز الحد المسموح من المحاولات. يرجى الانتظار ${waitMins} دقيقة.`
      );
    }
    throw errorFactory("unauthenticated", "بيانات الدخول غير صحيحة");
  }

  async function upgradeLegacyPassword(uid, { currentPassword, newPassword }) {
    if (!uid) {
      throw errorFactory("unauthenticated", "يجب تسجيل الدخول أولاً");
    }
    const [authUser, userSnap] = await Promise.all([
      authAdmin.getUser(uid),
      firestoreDb.collection("users").doc(uid).get(),
    ]);
    const userData = userSnap.exists ? userSnap.data() || {} : {};
    const pwdCheck = validatePasswordStrength(newPassword, userData.phone || "");
    if (!pwdCheck.ok) {
      throw errorFactory("invalid-argument", pwdCheck.error);
    }
    if (!currentPassword || typeof currentPassword !== "string") {
      throw errorFactory("invalid-argument", "كلمة المرور الحالية مطلوبة");
    }

    let currentValid = false;
    if (typeof userData.password === "string" && userData.password.length > 0) {
      currentValid = safeComparePasswords(currentPassword, userData.password);
    }
    if (!currentValid && authUser.email) {
      const check = await verifyEmailPasswordFn(authUser.email, currentPassword);
      currentValid = Boolean(check.valid);
    }
    if (!currentValid) {
      throw errorFactory("unauthenticated", "كلمة المرور الحالية غير صحيحة");
    }

    await authAdmin.updateUser(uid, { password: newPassword });
    if (authUser.email) {
      const verifyNew = await verifyEmailPasswordFn(authUser.email, newPassword);
      if (!verifyNew.valid) {
        throw errorFactory("internal", "تعذر التحقق من كلمة المرور الجديدة بعد الحفظ");
      }
    }
    if (userSnap.exists && "password" in userData) {
      await userSnap.ref.update({
        password: fv.delete(),
        passwordMigratedAt: fv.serverTimestamp(),
        updatedAt: fv.serverTimestamp(),
      });
    }
    return { success: true };
  }

  async function createManagedUser(payload = {}, options = {}) {
    const {
      firstName = "",
      lastName = "",
      email = "",
      password = "",
      phone = "",
      countryDialCode = "+216",
      parentFirstName = "",
      parentLastName = "",
      userType = "student",
      subject = "الرياضيات",
      level = "7",
      address = "",
      group = "",
      birthDate = "",
      wilaya = "",
      linkedUserId = "",
    } = payload;

    const cleanFirst = String(firstName || "").trim();
    const cleanLast = String(lastName || "").trim();
    if (!cleanFirst || !cleanLast || cleanFirst.length > 100 || cleanLast.length > 100) {
      throw errorFactory("invalid-argument", "الاسم واللقب مطلوبان وبصيغة صالحة");
    }

    const enforcedRole = options.forceRole || userType;
    if (!VALID_ROLES.has(enforcedRole)) {
      throw errorFactory("invalid-argument", "نوع الحساب غير صالح");
    }

    const rawPhone = typeof phone === "string" ? phone.trim() : "";
    const canonicalPhone = rawPhone ? normalizePhoneNumber(rawPhone, countryDialCode) : null;
    if (rawPhone && !canonicalPhone) {
      throw errorFactory("invalid-argument", "صيغة رقم الهاتف غير صحيحة");
    }

    const pwdCheck = validatePasswordStrength(password, canonicalPhone || "");
    if (!pwdCheck.ok) {
      throw errorFactory("invalid-argument", pwdCheck.error);
    }

    const trimmedEmail = typeof email === "string" ? email.trim() : "";
    if (trimmedEmail) {
      const emailLooksValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail);
      if (!emailLooksValid || trimmedEmail.length > 200 || isInternalAuthEmail(trimmedEmail)) {
        throw errorFactory("invalid-argument", "صيغة البريد الإلكتروني غير صالحة");
      }
    }

    if (!trimmedEmail && !canonicalPhone) {
      throw errorFactory("invalid-argument", "يرجى إدخال البريد الإلكتروني أو رقم الهاتف على الأقل");
    }

    let phoneKey = null;
    if (canonicalPhone) {
      const checked = await ensurePhoneNotUsedByAnotherUser(canonicalPhone, countryDialCode);
      phoneKey = checked.phoneKey;
    }

    const authEmail = trimmedEmail || buildInternalAuthEmail(canonicalPhone);
    const displayName = `${cleanFirst} ${cleanLast}`;

    let userRecord;
    try {
      userRecord = await authAdmin.createUser({
        email: authEmail,
        password: String(password),
        displayName,
      });
    } catch (authErr) {
      if (
        authErr &&
        (authErr.code === "auth/email-already-exists" ||
          String(authErr.message).includes("email"))
      ) {
        throw errorFactory(
          "already-exists",
          "تعذّر إنشاء الحساب: البريد الإلكتروني مستخدم مسبقاً. يرجى تسجيل الدخول."
        );
      }
      throw errorFactory("invalid-argument", authErr?.message || "تعذّر إنشاء حساب المصادقة");
    }

    try {
      await authAdmin.setCustomUserClaims(userRecord.uid, {
        role: enforcedRole,
        admin: enforcedRole === "admin",
      });

      const parentFirst = enforcedRole === "student" ? String(parentFirstName || "").trim() : "";
      const parentLast = enforcedRole === "student" ? String(parentLastName || "").trim() : "";
      const parentName =
        parentFirst || parentLast ? `${parentFirst} ${parentLast}`.trim() : "";

      const userRef = firestoreDb.collection("users").doc(userRecord.uid);
      const indexRef = phoneKey ? firestoreDb.collection("phoneIndex").doc(phoneKey) : null;

      await firestoreDb.runTransaction(async (tx) => {
        if (indexRef) {
          const idxSnap = await tx.get(indexRef);
          if (idxSnap.exists && (idxSnap.data() || {}).uid !== userRecord.uid) {
            throw errorFactory(
              "already-exists",
              "رقم الهاتف مسجّل مسبقاً لحساب آخر"
            );
          }
          tx.set(indexRef, {
            uid: userRecord.uid,
            phone: canonicalPhone,
            createdAt: fv.serverTimestamp(),
          });
        }

        const userDocPayload = {
          uid: userRecord.uid,
          firstName: cleanFirst,
          lastName: cleanLast,
          displayName,
          email: trimmedEmail,
          hasRealEmail: Boolean(trimmedEmail),
          phone: canonicalPhone || "",
          phoneVerified: false,
          otpVerificationStatus: "disabled_pending_future_release",
          userType: enforcedRole,
          subject: String(subject || "الرياضيات"),
          level: String(level || "7"),
          address: String(address || ""),
          group: String(group || ""),
          birthDate: String(birthDate || ""),
          wilaya: String(wilaya || ""),
          subscriptionStatus: "inactive",
          createdAt: fv.serverTimestamp(),
        };

        if (phoneKey) {
          userDocPayload.phoneKey = phoneKey;
        }
        if (enforcedRole === "student" && !options.skipParentNameFields) {
          userDocPayload.parentFirstName = parentFirst;
          userDocPayload.parentLastName = parentLast;
          userDocPayload.parentName = parentName;
        }

        tx.set(userRef, userDocPayload);

        if (options.parentUidForLink) {
          const linkRef = firestoreDb
            .collection("parentChildren")
            .doc(`${options.parentUidForLink}_${userRecord.uid}`);
          tx.set(linkRef, {
            parentId: options.parentUidForLink,
            childId: userRecord.uid,
            createdAt: fv.serverTimestamp(),
          });
        } else if (linkedUserId) {
          let parentId = "";
          let childId = "";
          if (enforcedRole === "parent") {
            parentId = userRecord.uid;
            childId = String(linkedUserId);
          } else if (enforcedRole === "student") {
            parentId = String(linkedUserId);
            childId = userRecord.uid;
          }
          if (parentId && childId) {
            tx.set(firestoreDb.collection("parentChildren").doc(`${parentId}_${childId}`), {
              parentId,
              childId,
              createdAt: fv.serverTimestamp(),
              createdBy: "admin",
            });
          }
        }
      });

      if (options.parentDocData && options.parentDocData.subscriptionStatus === "active") {
        const parentData = options.parentDocData;
        const planId = parentData.plan || parentData.planId || "monthly";
        const planName = parentData.currentPlan || "اشتراك";
        const expiry =
          parentData.subscriptionExpiry || new Date(Date.now() + 30 * 86400000).toISOString();

        await firestoreDb.collection("users").doc(userRecord.uid).update({
          subscriptionStatus: "active",
          currentPlan: planName,
          plan: planId,
          planId,
          lastPaymentDate: fv.serverTimestamp(),
          subscriptionExpiry: expiry,
        });
      }

      return { success: true, uid: userRecord.uid, displayName, phone: canonicalPhone || "" };
    } catch (err) {
      // Rollback ONLY the newly created Firebase Auth record — never touch existing accounts
      try {
        await authAdmin.deleteUser(userRecord.uid);
      } catch {
        // Ignore rollback cleanup failure
      }
      throw err;
    }
  }

  async function createChildAccount(parentUid, payload = {}) {
    if (!parentUid) {
      throw errorFactory("unauthenticated", "يجب تسجيل الدخول أولاً");
    }
    const parentSnap = await firestoreDb.collection("users").doc(parentUid).get();
    const parentData = parentSnap.exists ? parentSnap.data() || {} : {};
    return createManagedUser(
      { ...payload, userType: "student" },
      {
        forceRole: "student",
        skipParentNameFields: true,
        parentUidForLink: parentUid,
        parentDocData: parentData,
      }
    );
  }

  async function adminCreateUser(payload = {}) {
    return createManagedUser(payload, {});
  }

  async function adminUpdateUserPhone({ targetUid, phone = "", countryDialCode = "+216" } = {}) {
    const cleanUid = String(targetUid || "").trim();
    if (!cleanUid) {
      throw errorFactory("invalid-argument", "معرف المستخدم مطلوب");
    }

    const rawPhone = typeof phone === "string" ? phone.trim() : "";
    let canonicalPhone = "";
    let newPhoneKey = "";

    if (rawPhone) {
      const normalized = normalizePhoneNumber(rawPhone, countryDialCode);
      if (!normalized) {
        throw errorFactory("invalid-argument", "صيغة رقم الهاتف غير صحيحة");
      }
      canonicalPhone = normalized;
      const checked = await ensurePhoneNotUsedByAnotherUser(canonicalPhone, countryDialCode, cleanUid);
      newPhoneKey = checked.phoneKey;
    }

    const userRef = firestoreDb.collection("users").doc(cleanUid);

    await firestoreDb.runTransaction(async (tx) => {
      const userSnap = await tx.get(userRef);
      if (!userSnap.exists) {
        throw errorFactory("not-found", "حساب المستخدم غير موجود");
      }
      const existingData = userSnap.data() || {};
      const oldNormalized = existingData.phone
        ? normalizePhoneNumber(existingData.phone, countryDialCode) || existingData.phone
        : "";
      const oldPhoneKey = existingData.phoneKey || getPhoneKey(oldNormalized) || "";

      const newIdxRef = newPhoneKey ? firestoreDb.collection("phoneIndex").doc(newPhoneKey) : null;
      const oldIdxRef =
        oldPhoneKey && oldPhoneKey !== newPhoneKey
          ? firestoreDb.collection("phoneIndex").doc(oldPhoneKey)
          : null;

      const [newIdxSnap, oldIdxSnap] = await Promise.all([
        newIdxRef ? tx.get(newIdxRef) : Promise.resolve(null),
        oldIdxRef ? tx.get(oldIdxRef) : Promise.resolve(null),
      ]);

      if (newIdxSnap && newIdxSnap.exists && (newIdxSnap.data() || {}).uid !== cleanUid) {
        throw errorFactory("already-exists", "رقم الهاتف مسجّل مسبقاً لحساب آخر");
      }

      if (newIdxRef) {
        tx.set(newIdxRef, {
          uid: cleanUid,
          phone: canonicalPhone,
          updatedAt: fv.serverTimestamp(),
        });
      }

      tx.update(userRef, {
        phone: canonicalPhone,
        phoneKey: newPhoneKey,
        updatedAt: fv.serverTimestamp(),
      });

      if (oldIdxSnap && oldIdxSnap.exists && (oldIdxSnap.data() || {}).uid === cleanUid) {
        tx.delete(oldIdxRef);
      }
    });

    return { success: true, uid: cleanUid, phone: canonicalPhone, phoneKey: newPhoneKey };
  }

  return {
    syncClaims,
    registerWithPhoneAndPassword,
    claimPhoneAndCompleteGoogleProfile,
    performPhonePasswordLogin,
    upgradeLegacyPassword,
    createChildAccount,
    adminCreateUser,
    adminUpdateUserPhone,
  };
}

module.exports = {
  VALID_ROLES,
  SELF_REG_ROLES,
  verifyEmailPasswordWithIdentityToolkit,
  createAuthService,
};
