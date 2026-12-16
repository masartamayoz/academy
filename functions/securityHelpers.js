const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const FIREBASE_PROJECT_ID = "masartamayoz";
const DEFAULT_FIREBASE_WEB_API_KEY = "AIzaSyAF_ktwHXPw6gDkoolCI77XeB_NGHTmAFA";

const ADMIN_UIDS = new Set(["XaJrcf366oPDaeqJkAFtWSiyuJ03"]);
const ADMIN_EMAILS = new Set([
  "academy.masartamayoz@gmail.com",
  "masartamayoz@gmail.com",
  "centrekhawarizmi2020@gmail.com",
]);

const LESSON_PUBLIC_ID_REGEX = /^lesson_[a-zA-Z0-9_-]{1,120}_(exam|correction|thumb)$/;
const RECEIPT_PUBLIC_ID_REGEX = /^receipt_([a-zA-Z0-9_-]{1,128})_[0-9]{10,16}$/;

function loadFirebaseWebApiKey() {
  if (process.env.FIREBASE_WEB_API_KEY && process.env.FIREBASE_WEB_API_KEY.trim()) {
    return process.env.FIREBASE_WEB_API_KEY.trim();
  }
  const candidatePaths = [
    path.resolve(__dirname, "firebase-applet-config.json"),
    path.resolve(__dirname, "..", "firebase-applet-config.json"),
  ];
  for (const cfgPath of candidatePaths) {
    try {
      if (fs.existsSync(cfgPath)) {
        const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
        if (parsed && typeof parsed.apiKey === "string" && parsed.apiKey.trim()) {
          return parsed.apiKey.trim();
        }
      }
    } catch {
      // ignore invalid config read
    }
  }
  return DEFAULT_FIREBASE_WEB_API_KEY;
}

function isAdminToken(decodedToken) {
  if (!decodedToken || typeof decodedToken !== "object") return false;
  const uid = decodedToken.uid || decodedToken.sub || "";
  const emailLower =
    typeof decodedToken.email === "string"
      ? decodedToken.email.trim().toLowerCase()
      : "";
  return (
    decodedToken.role === "admin" ||
    decodedToken.admin === true ||
    ADMIN_UIDS.has(uid) ||
    (decodedToken.email_verified === true && ADMIN_EMAILS.has(emailLower))
  );
}

/**
 * Normalizes any phone input to canonical international E.164 format (e.g. "+21698346706").
 * Defaults 8-digit numbers to Tunisia (+216) when countryDialCode is "+216".
 * Returns null when the input cannot form a valid 8..15 digit phone number.
 */
function normalizePhoneNumber(rawPhone, countryDialCode = "+216") {
  const input = String(rawPhone || "")
    .replace(/[\u200e\u200f\u202a-\u202e\s().-]/g, "")
    .trim();
  if (!input) return null;

  let cleaned = input.replace(/[^\d+]/g, "");
  if (cleaned.startsWith("00")) {
    cleaned = `+${cleaned.slice(2)}`;
  }

  const dialDigits = String(countryDialCode || "+216").replace(/[^\d]/g, "") || "216";

  if (cleaned.startsWith("+")) {
    const digits = cleaned.slice(1).replace(/[^\d]/g, "");
    if (digits.length < 8 || digits.length > 15) return null;
    return `+${digits}`;
  }

  const onlyDigits = cleaned.replace(/[^\d]/g, "");
  if (onlyDigits.length < 8 || onlyDigits.length > 15) {
    return null;
  }

  // Already contains the dial code without '+' (e.g. 21698346706)
  if (onlyDigits.startsWith(dialDigits) && onlyDigits.length >= dialDigits.length + 7) {
    return `+${onlyDigits}`;
  }

  // Default Tunisia 8-digit local number or selected country local number
  if (onlyDigits.length === 8 && dialDigits === "216") {
    return `+216${onlyDigits}`;
  }

  const combined = `${dialDigits}${onlyDigits}`;
  if (combined.length < 8 || combined.length > 15) {
    return null;
  }
  return `+${combined}`;
}

function getPhoneKey(normalizedPhone) {
  if (!normalizedPhone || typeof normalizedPhone !== "string") return null;
  const digits = normalizedPhone.replace(/[^\d]/g, "");
  if (digits.length < 8 || digits.length > 15) return null;
  return digits;
}

function buildPhoneVariants(rawPhone, countryDialCode = "+216") {
  const input = String(rawPhone || "").trim();
  const cleanDigits = input.replace(/[^\d]/g, "");
  if (cleanDigits.length < 6) return [];

  const canonical = normalizePhoneNumber(input, countryDialCode);
  const dialDigits = String(countryDialCode || "+216").replace(/[^\d]/g, "") || "216";
  const dial = `+${dialDigits}`;

  const variants = new Set();
  if (canonical) {
    const canonicalDigits = canonical.slice(1);
    variants.add(canonical);
    variants.add(canonicalDigits);
    variants.add(`00${canonicalDigits}`);
    if (canonicalDigits.startsWith(dialDigits)) {
      const local = canonicalDigits.slice(dialDigits.length);
      if (local.length >= 6) {
        variants.add(local);
      }
    }
    if (canonicalDigits.startsWith("216") && canonicalDigits.length === 11) {
      const local = canonicalDigits.slice(3);
      variants.add(local);
      // Common legacy spaced/dashed Tunisian formats (XX XXX XXX, XX-XXX-XXX, XX-XXX XXX)
      variants.add(`${local.slice(0, 2)} ${local.slice(2, 5)} ${local.slice(5)}`);
      variants.add(`${local.slice(0, 2)}-${local.slice(2, 5)}-${local.slice(5)}`);
      variants.add(`${local.slice(0, 2)}-${local.slice(2, 5)} ${local.slice(5)}`);
    }
  }

  const legacyFormatted = input.startsWith("+") ? `+${cleanDigits}` : `${dial}${cleanDigits}`;
  variants.add(legacyFormatted);
  variants.add(legacyFormatted.replace(/^\+/, ""));
  variants.add(cleanDigits);

  return Array.from(variants).slice(0, 10);
}

/**
 * Generates a unique, non-predictable internal Firebase Auth email identifier
 * for users registering solely with Phone + Password (when OTP/SMS is deferred).
 * Never exposed to the user UI and never conflicts with legacy @phone.masartamayoz.com emails.
 */
function buildInternalAuthEmail(normalizedPhone) {
  const digits = getPhoneKey(normalizedPhone) || "user";
  const nonce = crypto.randomBytes(6).toString("hex");
  return `acct_${digits}_${nonce}@phone-auth.masartamayoz.internal`;
}

function isInternalAuthEmail(email) {
  if (typeof email !== "string") return false;
  const lower = email.trim().toLowerCase();
  return (
    lower.endsWith("@phone-auth.masartamayoz.internal") ||
    lower.endsWith("@phone.masartamayoz.com")
  );
}

function validatePasswordStrength(password, normalizedPhone = "") {
  if (typeof password !== "string") {
    return { ok: false, error: "كلمة المرور مطلوبة" };
  }
  if (password.length < 6) {
    return { ok: false, error: "كلمة المرور يجب أن تكون 6 أحرف على الأقل" };
  }
  if (password.length > 128) {
    return { ok: false, error: "كلمة المرور طويلة جداً" };
  }
  if (/^(.)\1+$/.test(password)) {
    return { ok: false, error: "كلمة المرور ضعيفة جداً، يرجى اختيار كلمة مرور أقوى" };
  }

  const phoneDigits = getPhoneKey(normalizedPhone) || "";
  const localDigits =
    phoneDigits.startsWith("216") && phoneDigits.length === 11 ? phoneDigits.slice(3) : "";
  if (
    (phoneDigits && password === phoneDigits) ||
    (localDigits && password === localDigits) ||
    password.startsWith("phone_auth_")
  ) {
    return { ok: false, error: "لا يمكن استخدام رقم الهاتف أو كلمة افتراضية ككلمة مرور" };
  }

  return { ok: true };
}

function safeComparePasswords(candidate, stored) {
  if (typeof candidate !== "string" || typeof stored !== "string") return false;
  if (!candidate || !stored) return false;
  const hashA = crypto.createHash("sha256").update(candidate).digest();
  const hashB = crypto.createHash("sha256").update(stored).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Pure sliding-window + lockout evaluator for brute-force protection.
 */
function evaluateRateLimitState(record, nowMs = Date.now(), options = {}) {
  const maxAttempts = options.maxAttempts ?? 5;
  const windowMs = options.windowMs ?? 15 * 60 * 1000;
  const lockoutMs = options.lockoutMs ?? 15 * 60 * 1000;

  const existing = record && typeof record === "object" ? record : {};
  const lockedUntilMs = Number(existing.lockedUntilMs || 0);

  if (lockedUntilMs > nowMs) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((lockedUntilMs - nowMs) / 1000)),
      nextState: existing,
    };
  }

  const windowStartMs = Number(existing.windowStartMs || 0);
  const inSameWindow = windowStartMs > 0 && nowMs - windowStartMs < windowMs;
  const currentCount = inSameWindow ? Number(existing.attemptCount || 0) : 0;

  return {
    allowed: true,
    retryAfterSec: 0,
    currentCount,
    windowStartMs: inSameWindow ? windowStartMs : nowMs,
    maxAttempts,
    lockoutMs,
  };
}

function recordFailedAttemptState(record, nowMs = Date.now(), options = {}) {
  const evaluation = evaluateRateLimitState(record, nowMs, options);
  if (!evaluation.allowed) {
    return {
      locked: true,
      retryAfterSec: evaluation.retryAfterSec,
      nextRecord: evaluation.nextState,
    };
  }

  const nextCount = evaluation.currentCount + 1;
  const shouldLock = nextCount >= evaluation.maxAttempts;
  const lockedUntilMs = shouldLock ? nowMs + evaluation.lockoutMs : 0;

  return {
    locked: shouldLock,
    retryAfterSec: shouldLock ? Math.ceil(evaluation.lockoutMs / 1000) : 0,
    nextRecord: {
      attemptCount: nextCount,
      windowStartMs: evaluation.windowStartMs,
      lockedUntilMs,
      lastAttemptAtMs: nowMs,
    },
  };
}

function extractClientIp(reqOrRequest) {
  if (!reqOrRequest || typeof reqOrRequest !== "object") {
    return "unknown";
  }
  const req =
    reqOrRequest.rawRequest && typeof reqOrRequest.rawRequest === "object"
      ? reqOrRequest.rawRequest
      : reqOrRequest;
  const headers = req.headers || {};
  const forwarded = headers["x-forwarded-for"] || headers["X-Forwarded-For"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim().replace(/^::ffff:/i, "");
  }
  const realIp = headers["x-real-ip"] || headers["X-Real-IP"];
  if (typeof realIp === "string" && realIp.trim()) {
    return realIp.trim().replace(/^::ffff:/i, "");
  }
  const direct = req.ip || req.socket?.remoteAddress || req.connection?.remoteAddress || "unknown";
  return String(direct).trim().replace(/^::ffff:/i, "") || "unknown";
}

function hashClientIp(rawIp, salt) {
  const normalizedIp = String(rawIp || "unknown")
    .trim()
    .replace(/^::ffff:/i, "")
    .toLowerCase() || "unknown";
  const pepper =
    salt || process.env.RATE_LIMIT_SALT || `${FIREBASE_PROJECT_ID}_rate_limit_pepper_v1`;
  return crypto
    .createHmac("sha256", String(pepper))
    .update(normalizedIp)
    .digest("hex")
    .slice(0, 24);
}

function authorizeAndSignCloudinary({
  publicId,
  decodedToken,
  secret,
  apiKey,
  cloudName,
  nowSec,
}) {
  if (!publicId || typeof publicId !== "string") {
    return {
      ok: false,
      code: "invalid-argument",
      status: 400,
      error: "المعرف (public_id) مطلوب ويجب أن يكون نصاً صالحاً",
    };
  }

  const trimmedId = publicId.trim();
  const isLesson = LESSON_PUBLIC_ID_REGEX.test(trimmedId);
  const receiptMatch = trimmedId.match(RECEIPT_PUBLIC_ID_REGEX);

  if (!isLesson && !receiptMatch) {
    return {
      ok: false,
      code: "invalid-argument",
      status: 400,
      error: "صيغة public_id غير مصرح بها",
    };
  }

  const uid = decodedToken?.uid || decodedToken?.sub || "";

  if (isLesson) {
    if (!isAdminToken(decodedToken)) {
      return {
        ok: false,
        code: "permission-denied",
        status: 403,
        error: "ممنوع: التوقيع على ملفات الدروس مقتصر على الإدارة فقط",
      };
    }

    const timestamp = nowSec ?? Math.round(Date.now() / 1000);
    const strToSign = `invalidate=true&overwrite=true&public_id=${trimmedId}&timestamp=${timestamp}${secret}`;
    const signature = crypto.createHash("sha1").update(strToSign).digest("hex");

    return {
      ok: true,
      data: {
        signature,
        timestamp,
        apiKey,
        cloudName,
        publicId: trimmedId,
        overwrite: true,
        invalidate: true,
        resourceType: "image",
      },
    };
  }

  const ownerUid = receiptMatch[1];
  if (ownerUid !== uid && !isAdminToken(decodedToken)) {
    return {
      ok: false,
      code: "permission-denied",
      status: 403,
      error: "ممنوع: لا يمكنك طلب توقيع لوصل يخص مستخدماً آخر",
    };
  }

  const timestamp = nowSec ?? Math.round(Date.now() / 1000);
  const strToSign = `invalidate=false&overwrite=false&public_id=${trimmedId}&timestamp=${timestamp}${secret}`;
  const signature = crypto.createHash("sha1").update(strToSign).digest("hex");

  return {
    ok: true,
    data: {
      signature,
      timestamp,
      apiKey,
      cloudName,
      publicId: trimmedId,
      overwrite: false,
      invalidate: false,
      resourceType: "image",
    },
  };
}

module.exports = {
  FIREBASE_PROJECT_ID,
  DEFAULT_FIREBASE_WEB_API_KEY,
  ADMIN_UIDS,
  ADMIN_EMAILS,
  loadFirebaseWebApiKey,
  isAdminToken,
  normalizePhoneNumber,
  getPhoneKey,
  buildPhoneVariants,
  buildInternalAuthEmail,
  isInternalAuthEmail,
  validatePasswordStrength,
  safeComparePasswords,
  evaluateRateLimitState,
  recordFailedAttemptState,
  extractClientIp,
  hashClientIp,
  authorizeAndSignCloudinary,
};
