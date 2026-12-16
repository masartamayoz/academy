import crypto from 'crypto';

export const FIREBASE_PROJECT_ID = 'masartamayoz';
const GOOGLE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

export const ADMIN_UIDS = new Set(['XaJrcf366oPDaeqJkAFtWSiyuJ03']);
export const ADMIN_EMAILS = new Set([
  'academy.masartamayoz@gmail.com',
  'masartamayoz@gmail.com',
  'centrekhawarizmi2020@gmail.com',
]);

export interface VerifiedFirebaseUser {
  uid: string;
  email?: string;
  email_verified: boolean;
  role?: string;
  admin?: boolean;
  [key: string]: unknown;
}

interface CertCache {
  certs: Record<string, string>;
  expiresAt: number;
}

let certCache: CertCache | null = null;

export function setCertCacheForTesting(certs: Record<string, string> | null, ttlMs = 60_000) {
  certCache = certs ? { certs, expiresAt: Date.now() + ttlMs } : null;
}

async function fetchGooglePublicCerts(): Promise<Record<string, string>> {
  if (certCache && Date.now() < certCache.expiresAt) {
    return certCache.certs;
  }

  const response = await fetch(GOOGLE_CERTS_URL);
  if (!response.ok) {
    throw new Error(`Failed to fetch Google public certificates (${response.status})`);
  }

  const certs = (await response.json()) as Record<string, string>;
  const cacheControl = response.headers.get('cache-control') || '';
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const maxAgeMs = maxAgeMatch ? Number(maxAgeMatch[1]) * 1000 : 3600_000;

  certCache = {
    certs,
    expiresAt: Date.now() + maxAgeMs,
  };
  return certs;
}

function decodeJwtPart<T>(segment: string): T {
  const json = Buffer.from(segment, 'base64url').toString('utf8');
  return JSON.parse(json) as T;
}

export async function verifyFirebaseIdToken(
  idToken: string,
  projectId: string = FIREBASE_PROJECT_ID
): Promise<VerifiedFirebaseUser> {
  if (!idToken || typeof idToken !== 'string') {
    throw new Error('Missing Firebase ID token');
  }

  const parts = idToken.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed JWT');
  }

  const [headerB64, payloadB64, signatureB64] = parts;
  const header = decodeJwtPart<{ alg?: string; kid?: string }>(headerB64);
  const payload = decodeJwtPart<Record<string, unknown>>(payloadB64);

  if (header.alg !== 'RS256' || !header.kid) {
    throw new Error('Invalid JWT algorithm or missing key ID');
  }

  const certs = await fetchGooglePublicCerts();
  const certPem = certs[header.kid];
  if (!certPem) {
    throw new Error('Unknown signing certificate key ID');
  }

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();

  const isSignatureValid = verifier.verify(certPem, signatureB64, 'base64url');
  if (!isSignatureValid) {
    throw new Error('Invalid Firebase ID token signature');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const exp = Number(payload.exp || 0);
  const iat = Number(payload.iat || 0);
  const authTime = Number(payload.auth_time || 0);

  if (exp <= nowSec) {
    throw new Error('Firebase ID token has expired');
  }
  if (iat > nowSec + 300 || authTime > nowSec + 300) {
    throw new Error('Firebase ID token issued in the future');
  }
  if (payload.aud !== projectId) {
    throw new Error('Firebase ID token audience mismatch');
  }
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) {
    throw new Error('Firebase ID token issuer mismatch');
  }
  if (typeof payload.sub !== 'string' || payload.sub.length === 0 || payload.sub.length > 128) {
    throw new Error('Firebase ID token missing valid subject');
  }

  return {
    ...payload,
    uid: payload.sub,
    email: typeof payload.email === 'string' ? payload.email : undefined,
    email_verified: payload.email_verified === true,
    role: typeof payload.role === 'string' ? payload.role : undefined,
    admin: payload.admin === true,
  };
}

export function isAdminToken(decoded: VerifiedFirebaseUser): boolean {
  const emailLower = (decoded.email || '').trim().toLowerCase();
  return (
    decoded.role === 'admin' ||
    decoded.admin === true ||
    ADMIN_UIDS.has(decoded.uid) ||
    (decoded.email_verified === true && ADMIN_EMAILS.has(emailLower))
  );
}

const LESSON_PUBLIC_ID_REGEX = /^lesson_[a-zA-Z0-9_-]{1,120}_(exam|correction|thumb)$/;
const RECEIPT_PUBLIC_ID_REGEX = /^receipt_([a-zA-Z0-9_-]{1,128})_[0-9]{10,16}$/;

export interface CloudinarySignParams {
  signature: string;
  timestamp: number;
  apiKey: string;
  cloudName: string;
  publicId: string;
  overwrite: boolean;
  invalidate: boolean;
  resourceType: 'image' | 'auto';
}

export function authorizeAndSignCloudinaryUpload(params: {
  publicId: string;
  decodedToken: VerifiedFirebaseUser;
  apiSecret: string;
  apiKey: string;
  cloudName: string;
  nowSec?: number;
}): { ok: true; data: CloudinarySignParams } | { ok: false; status: number; error: string } {
  const { publicId, decodedToken, apiSecret, apiKey, cloudName } = params;

  if (!publicId || typeof publicId !== 'string') {
    return { ok: false, status: 400, error: 'public_id is required and must be a string' };
  }

  const trimmedId = publicId.trim();
  const isLesson = LESSON_PUBLIC_ID_REGEX.test(trimmedId);
  const receiptMatch = trimmedId.match(RECEIPT_PUBLIC_ID_REGEX);

  if (!isLesson && !receiptMatch) {
    return {
      ok: false,
      status: 400,
      error: 'Invalid public_id format. Signing is restricted to authorized lesson or receipt patterns.',
    };
  }

  if (isLesson) {
    if (!isAdminToken(decodedToken)) {
      return {
        ok: false,
        status: 403,
        error: 'Forbidden: Only verified administrators can sign lesson PDF uploads or overwrites.',
      };
    }

    const timestamp = params.nowSec ?? Math.floor(Date.now() / 1000);
    const strToSign = `invalidate=true&overwrite=true&public_id=${trimmedId}&timestamp=${timestamp}${apiSecret}`;
    const signature = crypto.createHash('sha1').update(strToSign).digest('hex');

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
        resourceType: 'image',
      },
    };
  }

  // Receipt upload: strictly scoped to caller UID and overwrite=false
  const ownerUid = receiptMatch![1];
  if (ownerUid !== decodedToken.uid && !isAdminToken(decodedToken)) {
    return {
      ok: false,
      status: 403,
      error: 'Forbidden: Cannot sign receipt upload for another user.',
    };
  }

  const timestamp = params.nowSec ?? Math.floor(Date.now() / 1000);
  const strToSign = `invalidate=false&overwrite=false&public_id=${trimmedId}&timestamp=${timestamp}${apiSecret}`;
  const signature = crypto.createHash('sha1').update(strToSign).digest('hex');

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
      resourceType: 'image',
    },
  };
}
