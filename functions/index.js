/**
 * Firebase Cloud Functions for Masar Tamayoz (Phase 1 Revised - No SMS/OTP Release)
 * - Authenticated & Role-Verified Cloudinary Signed Uploads
 * - Server-Authoritative Phone + Password Registration & Atomic Phone Uniqueness (phoneIndex)
 * - Rate-Limited Phone + Password Login & Safe Progressive Legacy Migration
 * - Disabled SMS/OTP Password Reset (extensible hook for future OTP release)
 * - Custom Claims RBAC Synchronization
 * - Server-Authoritative Parent-Child Linking, User Management, Receipts, Wallets & Payouts
 */

const { onRequest, onCall, HttpsError } = require("firebase-functions/v2/https");
const { onDocumentWritten } = require("firebase-functions/v2/firestore");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");
const {
  isAdminToken,
  extractClientIp,
  authorizeAndSignCloudinary,
} = require("./securityHelpers");
const {
  VALID_ROLES,
  verifyEmailPasswordWithIdentityToolkit,
  createAuthService,
} = require("./authService");
const { syncContentEntitlementsServer } = require("./entitlementsSync");
const {
  syncVideoCatalogEntryServer,
  rebuildVideoCatalogServer,
} = require("./videoCatalogSync");

if (!admin.apps.length) {
  admin.initializeApp();
}

const { FieldValue: ModularFieldValue } = require("firebase-admin/firestore");
const db = admin.firestore();
const FieldValue = ModularFieldValue || admin.firestore.FieldValue;

// Define Cloudinary API Secret stored in Firebase Secret Manager
const cloudinaryApiSecret = defineSecret("CLOUDINARY_API_SECRET");

function getPlanExpiryDate(planId) {
  const now = new Date();
  const currentYear = now.getFullYear();
  switch (planId) {
    case "august_review":
      return new Date(currentYear, 7, 31, 23, 59, 59);
    case "trimester1":
      return new Date(currentYear, 11, 22, 23, 59, 59);
    case "trimester2": {
      const d = new Date(currentYear, 2, 22, 23, 59, 59);
      return d < now ? new Date(currentYear + 1, 2, 22, 23, 59, 59) : d;
    }
    case "trimester3":
    case "full_year": {
      const d = new Date(currentYear, 5, 15, 23, 59, 59);
      return d < now ? new Date(currentYear + 1, 5, 15, 23, 59, 59) : d;
    }
    case "recordings_yearly": {
      const d = new Date();
      d.setFullYear(d.getFullYear() + 1);
      return d;
    }
    case "monthly":
    default: {
      const d = new Date();
      d.setDate(d.getDate() + 30);
      return d;
    }
  }
}

async function verifyBearerTokenFromRequest(req) {
  const authHeader = req.headers.authorization || req.headers.Authorization || "";
  const match = String(authHeader).match(/^Bearer\s+(.+)$/i);
  if (!match) {
    throw new Error("Missing Bearer token");
  }
  return admin.auth().verifyIdToken(match[1].trim(), true);
}

const authService = createAuthService({
  authAdmin: admin.auth(),
  db,
  FieldValue,
  verifyEmailPasswordFn: verifyEmailPasswordWithIdentityToolkit,
  createError: (code, message) => new HttpsError(code, message),
});

// ============================================================================
// 1. Hardened Cloudinary Signing Endpoints
// ============================================================================

exports.getCloudinaryUploadSignature = onCall(
  { secrets: [cloudinaryApiSecret], cors: true },
  async (request) => {
    if (!request.auth || !request.auth.token) {
      throw new HttpsError("unauthenticated", "يجب تسجيل الدخول أولاً لطلب توقيع الرفع");
    }

    const { public_id } = request.data || {};
    const secret = cloudinaryApiSecret.value() || process.env.CLOUDINARY_API_SECRET;
    const apiKey = process.env.CLOUDINARY_API_KEY || "133245976525348";
    const cloudName =
      process.env.CLOUDINARY_CLOUD_NAME || process.env.VITE_CLOUDINARY_CLOUD_NAME || "dv5xhvkr3";

    if (!secret) {
      throw new HttpsError("failed-precondition", "CLOUDINARY_API_SECRET غير مهيأ في الخادم");
    }

    const result = authorizeAndSignCloudinary({
      publicId: public_id,
      decodedToken: request.auth.token,
      secret,
      apiKey,
      cloudName,
    });

    if (!result.ok) {
      throw new HttpsError(result.code, result.error);
    }

    return result.data;
  }
);

exports.signCloudinaryUpload = onRequest(
  { secrets: [cloudinaryApiSecret], cors: true },
  async (req, res) => {
    if (req.method !== "POST") {
      res.status(405).json({ error: "Method Not Allowed" });
      return;
    }

    let decodedToken;
    try {
      decodedToken = await verifyBearerTokenFromRequest(req);
    } catch {
      res.status(401).json({ error: "Unauthorized: Invalid or missing Firebase ID token" });
      return;
    }

    try {
      const { public_id } = req.body || {};
      const secret = cloudinaryApiSecret.value() || process.env.CLOUDINARY_API_SECRET;
      const apiKey = process.env.CLOUDINARY_API_KEY || "133245976525348";
      const cloudName =
        process.env.CLOUDINARY_CLOUD_NAME || process.env.VITE_CLOUDINARY_CLOUD_NAME || "dv5xhvkr3";

      if (!secret) {
        res.status(500).json({ error: "CLOUDINARY_API_SECRET is not configured" });
        return;
      }

      const result = authorizeAndSignCloudinary({
        publicId: public_id,
        decodedToken,
        secret,
        apiKey,
        cloudName,
      });

      if (!result.ok) {
        res.status(result.status).json({ error: result.error });
        return;
      }

      res.status(200).json(result.data);
    } catch (err) {
      console.error("Cloud Function Error:", err);
      res.status(500).json({ error: err.message || "Internal error" });
    }
  }
);

// ============================================================================
// 2. Phone + Password Registration, Login & Safe Legacy Bridge (No OTP/SMS)
// ============================================================================

exports.registerWithPhoneAndPassword = onCall({ cors: true }, async (request) => {
  return authService.registerWithPhoneAndPassword(request.data || {}, {
    clientIp: extractClientIp(request),
  });
});

exports.claimPhoneAndCompleteGoogleProfile = onCall({ cors: true }, async (request) => {
  if (!request.auth || !request.auth.uid) {
    throw new HttpsError("unauthenticated", "يجب تسجيل الدخول أولاً");
  }
  return authService.claimPhoneAndCompleteGoogleProfile(request.auth.uid, request.data || {});
});

exports.phonePasswordLogin = onCall({ cors: true }, async (request) => {
  const { phone, countryDialCode, password } = request.data || {};
  return authService.performPhonePasswordLogin({
    phone,
    countryDialCode,
    password,
    clientIp: extractClientIp(request),
    skipAccountMutations: true,
  });
});

exports.phonePasswordLoginHttp = onRequest({ cors: true }, async (req, res) => {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method Not Allowed" });
    return;
  }
  try {
    const { phone, countryDialCode, password } = req.body || {};
    const result = await authService.performPhonePasswordLogin({
      phone,
      countryDialCode,
      password,
      clientIp: extractClientIp(req),
    });
    res.status(200).json(result);
  } catch (err) {
    const status =
      err.code === "unauthenticated"
        ? 401
        : err.code === "resource-exhausted"
          ? 429
          : 400;
    res.status(status).json({ error: err.message || "Authentication failed" });
  }
});

exports.upgradeLegacyPassword = onCall({ cors: true }, async (request) => {
  if (!request.auth || !request.auth.uid) {
    throw new HttpsError("unauthenticated", "يجب تسجيل الدخول أولاً");
  }
  return authService.upgradeLegacyPassword(request.auth.uid, request.data || {});
});

// SMS OTP password reset is intentionally disabled in the current release.
// Kept returning an explicit rejection so no phone-only reset can bypass password auth.
exports.completePhonePasswordReset = onCall({ cors: true }, async () => {
  throw new HttpsError(
    "failed-precondition",
    "تم إيقاف التحقق عبر رسائل SMS مؤقتاً في هذا الإصدار؛ لا يمكن إعادة تعيين كلمة المرور برقم الهاتف وحده."
  );
});

exports.syncMyAuthClaims = onCall({ cors: true }, async (request) => {
  if (!request.auth || !request.auth.uid) {
    throw new HttpsError("unauthenticated", "يجب تسجيل الدخول أولاً");
  }
  const role = await authService.syncClaims(request.auth.uid);
  return { role, admin: role === "admin" };
});

// ============================================================================
// 3. Server-Authoritative Parent-Child Operations
// ============================================================================

async function syncFamilySubscriptionsAdmin(primaryUserId, explicitParentId) {
  const familyIds = new Set([primaryUserId]);
  if (explicitParentId) familyIds.add(explicitParentId);
  const queue = Array.from(familyIds);
  const visited = new Set();

  while (queue.length > 0) {
    const currentId = queue.shift();
    if (visited.has(currentId)) continue;
    visited.add(currentId);

    const [childrenSnap, parentsSnap] = await Promise.all([
      db.collection("parentChildren").where("parentId", "==", currentId).get(),
      db.collection("parentChildren").where("childId", "==", currentId).get(),
    ]);

    childrenSnap.forEach((d) => {
      const cId = d.data().childId;
      if (cId && !visited.has(cId)) {
        familyIds.add(cId);
        queue.push(cId);
      }
    });
    parentsSnap.forEach((d) => {
      const pId = d.data().parentId;
      if (pId && !visited.has(pId)) {
        familyIds.add(pId);
        queue.push(pId);
      }
    });
  }
  return familyIds;
}

exports.linkChildAccount = onCall({ cors: true }, async (request) => {
  if (!request.auth || !request.auth.uid) {
    throw new HttpsError("unauthenticated", "يجب تسجيل الدخول أولاً");
  }

  const parentUid = request.auth.uid;
  const parentDoc = await db.collection("users").doc(parentUid).get();
  const isParentCaller =
    isAdminToken(request.auth.token) ||
    request.auth.token.role === "parent" ||
    (parentDoc.exists && parentDoc.data().userType === "parent");

  if (!isParentCaller) {
    throw new HttpsError("permission-denied", "هذه العملية مخصصة لحسابات الأولياء فقط");
  }

  const { identifier } = request.data || {};
  const trimmed = typeof identifier === "string" ? identifier.trim() : "";
  if (!trimmed || trimmed.length > 200) {
    throw new HttpsError("invalid-argument", "يرجى إدخال معرف التلميذ أو بريده الإلكتروني");
  }

  let studentSnap = await db.collection("users").doc(trimmed).get();
  if (!studentSnap.exists) {
    const qEmail = await db
      .collection("users")
      .where("email", "==", trimmed)
      .where("userType", "==", "student")
      .limit(1)
      .get();
    if (!qEmail.empty) {
      studentSnap = qEmail.docs[0];
    }
  }

  if (!studentSnap.exists) {
    throw new HttpsError("not-found", "رقم التلميذ أو البريد غير صحيح أو ليس لحساب تلميذ");
  }

  const studentData = studentSnap.data() || {};
  if (studentData.userType !== "student") {
    throw new HttpsError("failed-precondition", "هذا الحساب ليس لحساب تلميذ");
  }

  const studentId = studentSnap.id;
  const linkId = `${parentUid}_${studentId}`;
  const linkRef = db.collection("parentChildren").doc(linkId);
  const existingLink = await linkRef.get();
  if (existingLink.exists) {
    throw new HttpsError("already-exists", "هذا التلميذ مرتبط بك بالفعل");
  }

  await linkRef.set({
    parentId: parentUid,
    childId: studentId,
    createdAt: FieldValue.serverTimestamp(),
  });

  // Sync active subscription across linked family members
  const parentData = parentDoc.exists ? parentDoc.data() || {} : {};
  const parentActive = parentData.subscriptionStatus === "active";
  const childActive = studentData.subscriptionStatus === "active";
  if (parentActive || childActive) {
    const activeData = parentActive ? parentData : studentData;
    const planId = activeData.plan || activeData.planId || "monthly";
    const planName = activeData.currentPlan || "اشتراك";
    const expiry =
      activeData.subscriptionExpiry || new Date(Date.now() + 30 * 86400000).toISOString();
    const familyIds = await syncFamilySubscriptionsAdmin(parentUid, parentUid);

    const batch = db.batch();
    for (const memberId of familyIds) {
      batch.update(db.collection("users").doc(memberId), {
        subscriptionStatus: "active",
        currentPlan: planName,
        plan: planId,
        planId,
        lastPaymentDate: FieldValue.serverTimestamp(),
        subscriptionExpiry: expiry,
      });
      batch.set(
        db.collection("wallets").doc(memberId),
        {
          activeSubscription: {
            planName,
            planId,
            activatedAt: FieldValue.serverTimestamp(),
            price: String(activeData.price || "0"),
          },
          lastUpdated: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    }
    await batch.commit();
  }

  return { success: true, childId: studentId };
});

exports.createChildAccount = onCall({ cors: true }, async (request) => {
  if (!request.auth || !request.auth.uid) {
    throw new HttpsError("unauthenticated", "يجب تسجيل الدخول أولاً");
  }

  const parentUid = request.auth.uid;
  const parentDoc = await db.collection("users").doc(parentUid).get();
  const isParentCaller =
    isAdminToken(request.auth.token) ||
    request.auth.token.role === "parent" ||
    (parentDoc.exists && parentDoc.data().userType === "parent");

  if (!isParentCaller) {
    throw new HttpsError("permission-denied", "هذه العملية مخصصة لحسابات الأولياء فقط");
  }

  return authService.createChildAccount(parentUid, request.data || {});
});

// ============================================================================
// 4. Server-Authoritative Admin Operations
// ============================================================================

function assertAdmin(request) {
  if (!request.auth || !request.auth.token) {
    throw new HttpsError("unauthenticated", "يجب تسجيل الدخول أولاً");
  }
  if (!isAdminToken(request.auth.token)) {
    throw new HttpsError("permission-denied", "ممنوع: هذه العملية تتطلب صلاحية مدير النظام");
  }
}

exports.adminCreateUser = onCall({ cors: true }, async (request) => {
  assertAdmin(request);
  return authService.adminCreateUser(request.data || {});
});

exports.adminUpdateUserPhone = onCall({ cors: true }, async (request) => {
  assertAdmin(request);
  return authService.adminUpdateUserPhone(request.data || {});
});

exports.adminSetUserRole = onCall({ cors: true }, async (request) => {
  assertAdmin(request);

  const { targetUid, newRole } = request.data || {};
  if (!targetUid || !VALID_ROLES.has(newRole)) {
    throw new HttpsError("invalid-argument", "معرف المستخدم والدور مطلوبان");
  }

  const uidStr = String(targetUid);
  const authUser = await admin.auth().getUser(uidStr);
  const existingClaims = authUser.customClaims || {};

  await admin.auth().setCustomUserClaims(uidStr, {
    ...existingClaims,
    role: newRole,
    admin: newRole === "admin",
  });
  await db.collection("users").doc(uidStr).update({
    userType: newRole,
    updatedAt: FieldValue.serverTimestamp(),
  });

  return { success: true, role: newRole };
});

exports.adminProcessReceipt = onCall({ cors: true }, async (request) => {
  assertAdmin(request);

  const { receiptId, action, rejectionReason } = request.data || {};
  if (!receiptId || !["approve", "reject"].includes(action)) {
    throw new HttpsError("invalid-argument", "معرف الوصل والإجراء مطلوبان");
  }

  const receiptRef = db.collection("receipts").doc(String(receiptId));
  const receiptSnap = await receiptRef.get();
  if (!receiptSnap.exists) {
    throw new HttpsError("not-found", "الوصل غير موجود");
  }

  const receipt = receiptSnap.data() || {};
  if (action === "reject") {
    await receiptRef.update({
      status: "rejected",
      rejectionReason: rejectionReason || "الوصل غير واضح أو المعلومات غير متطابقة",
      rejectedAt: FieldValue.serverTimestamp(),
    });
    return { success: true, status: "rejected" };
  }

  const planName = receipt.planName || receipt.plan || "اشتراك";
  const planPrice = String(receipt.price || receipt.amount || "0");
  const planId = receipt.planId || receipt.plan || "general";
  const expiryDateStr = getPlanExpiryDate(planId).toISOString();

  await receiptRef.update({
    status: "approved",
    approvedAt: FieldValue.serverTimestamp(),
  });

  const familyIds = await syncFamilySubscriptionsAdmin(receipt.userId, receipt.parentId);
  const batch = db.batch();
  for (const memberId of familyIds) {
    batch.update(db.collection("users").doc(memberId), {
      subscriptionStatus: "active",
      currentPlan: planName,
      plan: planId,
      planId,
      lastPaymentDate: FieldValue.serverTimestamp(),
      subscriptionExpiry: expiryDateStr,
    });
    batch.set(
      db.collection("wallets").doc(memberId),
      {
        activeSubscription: {
          planName,
          planId,
          activatedAt: FieldValue.serverTimestamp(),
          price: planPrice,
          ...(receipt.paymentMethod ? { paymentMethod: receipt.paymentMethod } : {}),
        },
        lastUpdated: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  }
  await batch.commit();

  return { success: true, status: "approved", activatedCount: familyIds.size };
});

exports.adminCompleteTeacherSession = onCall({ cors: true }, async (request) => {
  assertAdmin(request);

  const { sessionId } = request.data || {};
  if (!sessionId) {
    throw new HttpsError("invalid-argument", "معرف الحصة مطلوب");
  }

  const sessionRef = db.collection("teacherSessions").doc(String(sessionId));

  await db.runTransaction(async (tx) => {
    const sessionSnap = await tx.get(sessionRef);
    if (!sessionSnap.exists) {
      throw new HttpsError("not-found", "الحصة غير موجودة");
    }
    const session = sessionSnap.data() || {};
    if (session.status === "completed") {
      throw new HttpsError("failed-precondition", "تم إنهاء هذه الحصة واحتساب أرباحها مسبقاً");
    }

    const teacherId = typeof session.teacherId === "string" ? session.teacherId.trim() : "";
    const isFree = Boolean(session.isFree);
    if (!teacherId && !isFree) {
      throw new HttpsError(
        "failed-precondition",
        "لا يوجد معرف مدرس مرتبط بهذه الحصة؛ يرجى تعيين المدرس أولاً"
      );
    }

    let walletRef = null;
    let walletData = {};
    if (teacherId) {
      walletRef = db.collection("wallets").doc(teacherId);
      const walletSnap = await tx.get(walletRef);
      walletData = walletSnap.exists ? walletSnap.data() || {} : {};
    }

    tx.update(sessionRef, {
      status: "completed",
      completedAt: FieldValue.serverTimestamp(),
    });

    if (walletRef) {
      const currentBalance = parseFloat(walletData.balance || "0") || 0;
      const earnedTotal = parseFloat(walletData.earnedTotal || "0") || 0;
      const earningAmount = isFree ? 0 : 30;

      tx.set(
        walletRef,
        {
          balance: String(currentBalance + earningAmount),
          earnedTotal: String(earnedTotal + earningAmount),
          lastUpdated: FieldValue.serverTimestamp(),
          transactions: [
            ...(Array.isArray(walletData.transactions) ? walletData.transactions : []),
            {
              type: "earnings",
              amount: earningAmount,
              description: isFree
                ? `مقابل حصة مجانية (بدون معلوم): ${session.title || session.chapter || ""}`
                : `مقابل حصة مباشرة: ${session.title || session.chapter || ""}`,
              date: new Date().toISOString(),
            },
          ],
        },
        { merge: true }
      );
    }
  });

  return { success: true };
});

exports.adminProcessPayout = onCall({ cors: true }, async (request) => {
  assertAdmin(request);

  const { requestId } = request.data || {};
  if (!requestId) {
    throw new HttpsError("invalid-argument", "معرف طلب السحب مطلوب");
  }

  const reqRef = db.collection("payoutRequests").doc(String(requestId));

  await db.runTransaction(async (tx) => {
    const reqSnap = await tx.get(reqRef);
    if (!reqSnap.exists) {
      throw new HttpsError("not-found", "طلب السحب غير موجود");
    }
    const payout = reqSnap.data() || {};
    if (payout.status !== "pending") {
      throw new HttpsError("failed-precondition", "تمت معالجة هذا الطلب مسبقاً");
    }

    const walletRef = db.collection("wallets").doc(payout.teacherId);
    const walletSnap = await tx.get(walletRef);
    const walletData = walletSnap.exists ? walletSnap.data() || {} : {};

    const currentBalance = parseFloat(walletData.balance || "0") || 0;
    const currentPaid = parseFloat(walletData.paid || "0") || 0;
    const amount = parseFloat(payout.amount || "0") || 0;

    if (amount <= 0 || currentBalance < amount) {
      throw new HttpsError("failed-precondition", "الرصيد غير كافٍ في محفظة المدرس");
    }

    tx.set(
      walletRef,
      {
        balance: String(currentBalance - amount),
        paid: String(currentPaid + amount),
        lastUpdated: FieldValue.serverTimestamp(),
        transactions: [
          ...(Array.isArray(walletData.transactions) ? walletData.transactions : []),
          {
            type: "payout",
            amount,
            description: `سحب مستحقات (طلب ID: ${requestId})`,
            date: new Date().toISOString(),
          },
        ],
      },
      { merge: true }
    );

    tx.update(reqRef, {
      status: "paid",
      paidAt: FieldValue.serverTimestamp(),
    });

    const msgRef = db.collection("messages").doc();
    tx.set(msgRef, {
      recipientId: payout.teacherId,
      title: "تم تحويل مستحقاتك ✅",
      content: `تمت معالجة طلب سحب الأرباح الخاص بك بنجاح بمبلغ ${amount} د.ت. شكراً لجهودك!`,
      type: "success",
      isRead: false,
      createdAt: FieldValue.serverTimestamp(),
    });
  });

  return { success: true };
});

// ============================================================================
// 5. Server-Authoritative Content Entitlements Synchronization
// ============================================================================

async function runEntitlementsRebuild() {
  return syncContentEntitlementsServer(db, { maxAttempts: 3, baseDelayMs: 150 });
}

exports.adminSyncContentEntitlements = onCall({ cors: true }, async (request) => {
  assertAdmin(request);
  return runEntitlementsRebuild();
});

exports.onContentAccessRuleWritten = onDocumentWritten(
  { document: "contentAccessRules/{ruleId}", retry: true },
  async () => runEntitlementsRebuild()
);

exports.onFreeOfferRuleWritten = onDocumentWritten(
  { document: "freeOfferRules/{ruleId}", retry: true },
  async () => runEntitlementsRebuild()
);

exports.onParentChildWritten = onDocumentWritten(
  { document: "parentChildren/{linkId}", retry: true },
  async () => runEntitlementsRebuild()
);

exports.onGroupWritten = onDocumentWritten(
  { document: "groups/{groupId}", retry: true },
  async () => runEntitlementsRebuild()
);

exports.onUserEntitlementScopeChanged = onDocumentWritten(
  { document: "users/{userId}", retry: true },
  async (event) => {
    const before = event.data?.before?.data() || null;
    const after = event.data?.after?.data() || null;
    const changed =
      !before ||
      !after ||
      before.level !== after.level ||
      before.group !== after.group ||
      before.subscriptionStatus !== after.subscriptionStatus ||
      before.userType !== after.userType;
    if (!changed) return null;
    return runEntitlementsRebuild();
  }
);

exports.adminSyncVideoCatalog = onCall({ cors: true }, async (request) => {
  assertAdmin(request);
  return rebuildVideoCatalogServer(db, FieldValue);
});

exports.onVideoCatalogSync = onDocumentWritten(
  { document: "videos/{videoId}", retry: true },
  async (event) => {
    const videoId = event.params?.videoId;
    const afterData = event.data?.after?.exists ? event.data.after.data() : null;
    return syncVideoCatalogEntryServer(db, videoId, afterData, FieldValue);
  }
);


