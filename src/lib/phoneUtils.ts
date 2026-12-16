/**
 * Canonical client-side phone formatting helper aligned 1:1 with functions/securityHelpers.js.
 */
function normalizeArabicDigits(value: string): string {
  return String(value || '')
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06f0-\u06f9]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
}

export function normalizePhoneClient(rawPhone: string, countryDialCode = '+216'): string {
  const input = normalizeArabicDigits(String(rawPhone || ''))
    .replace(/[\u200e\u200f\u202a-\u202e\s().-]/g, '')
    .trim();
  if (!input) return '';

  let cleaned = input.replace(/[^\d+]/g, '');
  if (cleaned.startsWith('00')) {
    cleaned = `+${cleaned.slice(2)}`;
  }

  const dialDigits = String(countryDialCode || '+216').replace(/[^\d]/g, '') || '216';

  if (cleaned.startsWith('+')) {
    const digits = cleaned.slice(1).replace(/[^\d]/g, '');
    return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : '';
  }

  const onlyDigits = cleaned.replace(/[^\d]/g, '');
  if (onlyDigits.length < 8 || onlyDigits.length > 15) {
    return '';
  }

  // Already contains the dial code without '+' (e.g. 21698346706)
  if (onlyDigits.startsWith(dialDigits) && onlyDigits.length >= dialDigits.length + 7) {
    return `+${onlyDigits}`;
  }

  if (onlyDigits.length === 8 && dialDigits === '216') {
    return `+216${onlyDigits}`;
  }

  const combined = `${dialDigits}${onlyDigits}`;
  return combined.length >= 8 && combined.length <= 15 ? `+${combined}` : '';
}

export function isInternalAuthEmailAddress(email: string): boolean {
  const lower = String(email || '').trim().toLowerCase();
  return (
    lower.endsWith('@phone-auth.masartamayoz.internal') ||
    lower.endsWith('@phone.masartamayoz.com')
  );
}

/**
 * Capability flags for phone authentication & future OTP expansion.
 * OTP verification and SMS password reset remain disabled in the current release.
 */
export interface PhoneAuthCapabilities {
  passwordLoginEnabled: boolean;
  otpVerificationEnabled: boolean;
  otpPasswordResetEnabled: boolean;
}

export const PHONE_AUTH_CAPABILITIES: PhoneAuthCapabilities = {
  passwordLoginEnabled: true,
  otpVerificationEnabled: false,
  otpPasswordResetEnabled: false,
};

/**
 * Builds deduplicated candidate internal Auth email identifiers from a phone number
 * so existing phone+password accounts can authenticate directly via Firebase Auth
 * without requiring an SMS gateway or Cloud Functions.
 */
export function buildPhoneAuthEmailCandidates(
  rawPhone: string,
  countryDialCode = '+216'
): string[] {
  const canonicalPhone = normalizePhoneClient(rawPhone, countryDialCode);
  const phoneKey = canonicalPhone ? canonicalPhone.replace(/[^\d]/g, '') : '';
  const dialDigits = String(countryDialCode || '+216').replace(/[^\d]/g, '') || '216';
  const rawDigits = normalizeArabicDigits(String(rawPhone || '')).replace(/[^\d]/g, '');
  const rawDigitsNo00 = rawDigits.startsWith('00') ? rawDigits.slice(2) : rawDigits;

  let localDigits = '';
  if (phoneKey && phoneKey.startsWith(dialDigits) && phoneKey.length > dialDigits.length) {
    localDigits = phoneKey.slice(dialDigits.length);
  } else if (phoneKey && phoneKey.startsWith('216') && phoneKey.length === 11) {
    localDigits = phoneKey.slice(3);
  }

  const trunkStrippedLocal =
    localDigits.startsWith('0') && localDigits.length >= 9 ? localDigits.slice(1) : '';
  const trunkStrippedKey = trunkStrippedLocal ? `${dialDigits}${trunkStrippedLocal}` : '';

  const candidates = new Set<string>();

  // Legacy @phone.masartamayoz.com identifiers (local digits first, then E.164 digits)
  if (localDigits.length >= 6) {
    candidates.add(`${localDigits}@phone.masartamayoz.com`);
  }
  if (phoneKey) {
    candidates.add(`${phoneKey}@phone.masartamayoz.com`);
  }
  if (trunkStrippedLocal.length >= 6) {
    candidates.add(`${trunkStrippedLocal}@phone.masartamayoz.com`);
  }
  if (trunkStrippedKey) {
    candidates.add(`${trunkStrippedKey}@phone.masartamayoz.com`);
  }
  if (rawDigitsNo00.length >= 6) {
    candidates.add(`${rawDigitsNo00}@phone.masartamayoz.com`);
  }

  // Deterministic internal identifiers for phone-only accounts
  if (phoneKey) {
    candidates.add(`acct_${phoneKey}@phone-auth.masartamayoz.internal`);
  }
  if (localDigits.length >= 6) {
    candidates.add(`acct_${localDigits}@phone-auth.masartamayoz.internal`);
  }
  if (trunkStrippedKey) {
    candidates.add(`acct_${trunkStrippedKey}@phone-auth.masartamayoz.internal`);
  }
  if (trunkStrippedLocal.length >= 6) {
    candidates.add(`acct_${trunkStrippedLocal}@phone-auth.masartamayoz.internal`);
  }

  return Array.from(candidates).slice(0, 10);
}

/**
 * Builds up to 10 deduplicated phone string variants for Firestore `where('phone', 'in', ...)`
 * matching international, local, spaced, and dashed Tunisian/international phone formats.
 */
export function buildClientPhoneVariants(
  rawPhone: string,
  countryDialCode = '+216'
): string[] {
  const input = normalizeArabicDigits(String(rawPhone || '')).trim();
  const cleanDigits = input.replace(/[^\d]/g, '');
  if (cleanDigits.length < 6) return [];

  const canonical = normalizePhoneClient(input, countryDialCode);
  const dialDigits = String(countryDialCode || '+216').replace(/[^\d]/g, '') || '216';
  const dial = `+${dialDigits}`;

  const variants = new Set<string>();
  if (canonical) {
    const canonicalDigits = canonical.slice(1);
    variants.add(canonical);
    variants.add(canonicalDigits);
    variants.add(`00${canonicalDigits}`);
    if (canonicalDigits.startsWith(dialDigits)) {
      const local = canonicalDigits.slice(dialDigits.length);
      if (local.length >= 6) {
        variants.add(local);
        if (local.startsWith('0') && local.length >= 9) {
          const stripped = local.slice(1);
          variants.add(stripped);
          variants.add(`+${dialDigits}${stripped}`);
        }
      }
    }
    if (canonicalDigits.startsWith('216') && canonicalDigits.length === 11) {
      const local = canonicalDigits.slice(3);
      variants.add(local);
      variants.add(`${local.slice(0, 2)} ${local.slice(2, 5)} ${local.slice(5)}`);
      variants.add(`${local.slice(0, 2)}-${local.slice(2, 5)}-${local.slice(5)}`);
      variants.add(`${local.slice(0, 2)}-${local.slice(2, 5)} ${local.slice(5)}`);
      variants.add(`+216 ${local.slice(0, 2)} ${local.slice(2, 5)} ${local.slice(5)}`);
    }
  }

  const legacyFormatted = input.startsWith('+') ? `+${cleanDigits}` : `${dial}${cleanDigits}`;
  variants.add(legacyFormatted);
  variants.add(legacyFormatted.replace(/^\+/, ''));
  variants.add(cleanDigits);
  if (input) {
    variants.add(input);
  }

  return Array.from(variants).filter(Boolean).slice(0, 10);
}


