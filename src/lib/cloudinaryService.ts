/**
 * Cloudinary Signed Upload Service (Phase 1 Hardened)
 * - Always authenticates requests using Firebase ID Token
 * - Supports both Web (/api/cloudinary/sign or Cloud Function) and Capacitor Android WebView (Cloud Function / VITE_API_BASE_URL)
 * - Keeps CLOUDINARY_API_SECRET strictly on the backend / Firebase Secret Manager
 */
import { httpsCallable } from 'firebase/functions';
import { auth, functions } from './firebase';
import { isUnsignedReceiptFallbackEnabled } from './cloudinaryPolicy';
export { isUnsignedReceiptFallbackEnabled };

export interface CloudinarySignedUploadResult {
  secure_url: string;
  public_id: string;
  overwritten: boolean;
  version: number;
}

function isCapacitorNativeRuntime(): boolean {
  if (typeof window === 'undefined') return false;
  const cap = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
  return Boolean(cap?.isNativePlatform?.()) || window.location.protocol === 'capacitor:';
}

function resolveSigningEndpoint(): string {
  const explicitSignUrl = import.meta.env.VITE_CLOUDINARY_SIGN_URL;
  if (explicitSignUrl) return explicitSignUrl;

  const apiBaseUrl = import.meta.env.VITE_API_BASE_URL;
  if (apiBaseUrl) {
    return `${String(apiBaseUrl).replace(/\/+$/, '')}/api/cloudinary/sign`;
  }

  return '/api/cloudinary/sign';
}

/**
 * Format public_id according to strict specification:
 * exam -> lesson_${lessonId}_exam
 * correction -> lesson_${lessonId}_correction
 * thumb -> lesson_${lessonId}_thumb
 */
export function buildLessonPublicId(
  lessonId: string | number,
  docType: 'exam' | 'correction' | 'thumb'
): string {
  const cleanId = String(lessonId).trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  return `lesson_${cleanId}_${docType}`;
}

interface SignaturePayload {
  signature: string;
  timestamp: number;
  apiKey: string;
  cloudName: string;
  publicId: string;
  overwrite: boolean;
  invalidate: boolean;
}

function isCloudFunctionUnavailableError(err: unknown): boolean {
  const fnCode = String((err as { code?: unknown })?.code || '').toLowerCase();
  const fnMsg = String((err as { message?: unknown })?.message || '').toLowerCase();
  return (
    fnCode === 'functions/internal' ||
    fnCode === 'functions/unavailable' ||
    fnCode === 'functions/not-found' ||
    fnCode === 'functions/unimplemented' ||
    fnMsg === 'internal' ||
    fnMsg.includes('failed to fetch') ||
    fnMsg.includes('network')
  );
}

function createCodedError(message: string, code: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

async function callCloudinarySignatureFunction(
  publicId: string,
  missingServerSecret = false
): Promise<SignaturePayload> {
  try {
    const callable = httpsCallable<{ public_id: string }, SignaturePayload>(
      functions,
      'getCloudinaryUploadSignature'
    );
    const result = await callable({ public_id: publicId });
    return result.data;
  } catch (fnErr: any) {
    if (isCloudFunctionUnavailableError(fnErr)) {
      if (missingServerSecret) {
        throw createCodedError(
          'تعذّر توقيع رفع الملف لأن مفتاح Cloudinary (CLOUDINARY_API_SECRET) غير مهيأ في إعدادات الخادم.',
          'server/missing-cloudinary-secret'
        );
      }
      throw createCodedError(
        'خدمة توقيع رفع الملفات غير متاحة حالياً على الخادم. يرجى المحاولة لاحقاً.',
        'functions/unavailable'
      );
    }
    throw fnErr;
  }
}

async function requestCloudinarySignature(publicId: string): Promise<SignaturePayload> {
  const currentUser = auth.currentUser;
  if (!currentUser) {
    throw new Error('يجب تسجيل الدخول أولاً لطلب توقيع الرفع');
  }

  const idToken = await currentUser.getIdToken();
  const preferCloudFunction =
    isCapacitorNativeRuntime() || import.meta.env.VITE_USE_CLOUD_FUNCTIONS === 'true';

  // On Capacitor Android (https://localhost), relative /api/cloudinary/sign cannot reach Express;
  // use Firebase Callable Cloud Function unless an explicit remote VITE_API_BASE_URL / VITE_CLOUDINARY_SIGN_URL is configured.
  if (preferCloudFunction && !import.meta.env.VITE_CLOUDINARY_SIGN_URL && !import.meta.env.VITE_API_BASE_URL) {
    return callCloudinarySignatureFunction(publicId, false);
  }

  const endpoint = resolveSigningEndpoint();
  try {
    const signResponse = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({ public_id: publicId }),
    });

    if (!signResponse.ok) {
      const errorData = await signResponse.json().catch(() => ({}));
      const serverCode = String(errorData.code || '');
      const isMissingSecret =
        serverCode === 'server/missing-cloudinary-secret' ||
        String(errorData.error || '').includes('CLOUDINARY_API_SECRET');

      if (
        endpoint.startsWith('/') &&
        (signResponse.status === 404 || signResponse.status === 405 || isMissingSecret)
      ) {
        return callCloudinarySignatureFunction(publicId, isMissingSecret);
      }

      const httpErr = new Error(
        errorData.error || `فشل طلب توقيع الرفع (${signResponse.status})`
      ) as Error & { status?: number };
      httpErr.status = signResponse.status;
      throw httpErr;
    }

    return (await signResponse.json()) as SignaturePayload;
  } catch (err: any) {
    // Only fall back to Cloud Function if /api route itself was unreachable (network error), never for HTTP 400/401/403 responses
    const status = typeof err?.status === 'number' ? err.status : 0;
    const isHandledError =
      err?.code === 'server/missing-cloudinary-secret' ||
      err?.code === 'functions/unavailable';
    if (!isHandledError && status === 0 && endpoint.startsWith('/')) {
      return callCloudinarySignatureFunction(publicId, false);
    }
    throw err;
  }
}

/**
 * Uploads a lesson PDF to Cloudinary using admin-authorized signed upload
 * - resource_type is strictly 'image' to preserve /image/upload/
 * - overwrite: true, invalidate: true (verified server-side for Admins only)
 */
export async function uploadLessonPdfSigned(
  file: File,
  lessonId: string | number,
  docType: 'exam' | 'correction'
): Promise<CloudinarySignedUploadResult> {
  const publicId = buildLessonPublicId(lessonId, docType);
  const signData = await requestCloudinarySignature(publicId);
  const { signature, timestamp, apiKey, cloudName, overwrite, invalidate } = signData;

  if (!signature || !timestamp || !apiKey || !cloudName) {
    throw new Error('بيانات التوقيع المستلمة من الخادم غير مكتملة');
  }

  const formData = new FormData();
  formData.append('file', file);
  formData.append('api_key', String(apiKey));
  formData.append('timestamp', String(timestamp));
  formData.append('public_id', publicId);
  formData.append('overwrite', overwrite ? 'true' : 'false');
  formData.append('invalidate', invalidate ? 'true' : 'false');
  formData.append('signature', signature);

  const uploadUrl = `https://api.cloudinary.com/v1_1/${cloudName}/image/upload`;
  const uploadResponse = await fetch(uploadUrl, {
    method: 'POST',
    body: formData,
  });

  const uploadResult = await uploadResponse.json();

  if (!uploadResponse.ok || !uploadResult.secure_url) {
    throw new Error(uploadResult.error?.message || 'فشل رفع الملف إلى Cloudinary');
  }

  return {
    secure_url: uploadResult.secure_url,
    public_id: uploadResult.public_id,
    overwritten: Boolean(uploadResult.overwritten),
    version: uploadResult.version,
  };
}

/**
 * Uploads a custom lesson thumbnail image file OR mirrors a remote thumbnail URL to Cloudinary
 * using an admin-authorized signed upload with public_id `lesson_${lessonId}_thumb`.
 */
export async function uploadLessonThumbnailSigned(
  source: File | string,
  lessonId: string | number
): Promise<CloudinarySignedUploadResult> {
  const publicId = buildLessonPublicId(lessonId, 'thumb');
  const signData = await requestCloudinarySignature(publicId);
  const { signature, timestamp, apiKey, cloudName, overwrite, invalidate } = signData;

  if (!signature || !timestamp || !apiKey || !cloudName) {
    throw new Error('بيانات التوقيع المستلمة من الخادم غير مكتملة');
  }

  const formData = new FormData();
  formData.append('file', source);
  formData.append('api_key', String(apiKey));
  formData.append('timestamp', String(timestamp));
  formData.append('public_id', publicId);
  formData.append('overwrite', overwrite ? 'true' : 'false');
  formData.append('invalidate', invalidate ? 'true' : 'false');
  formData.append('signature', signature);

  const uploadUrl = `https://api.cloudinary.com/v1_1/${cloudName}/image/upload`;
  const uploadResponse = await fetch(uploadUrl, {
    method: 'POST',
    body: formData,
  });

  const uploadResult = await uploadResponse.json();
  if (!uploadResponse.ok || !uploadResult.secure_url) {
    throw new Error(uploadResult.error?.message || 'فشل رفع الصورة المصغّرة إلى Cloudinary');
  }

  return {
    secure_url: uploadResult.secure_url,
    public_id: uploadResult.public_id,
    overwritten: Boolean(uploadResult.overwritten),
    version: uploadResult.version,
  };
}

export async function mirrorYouTubeThumbnailToCloudinary(
  videoSourceUrl: string,
  lessonId: string | number
): Promise<CloudinarySignedUploadResult | null> {
  const match = String(videoSourceUrl || '').match(/(?:v=|youtu\.be\/|embed\/)([a-zA-Z0-9_-]{11})/);
  const ytId = match ? match[1] : null;
  if (!ytId) return null;

  const variants = [`https://img.youtube.com/vi/${ytId}/hqdefault.jpg`, `https://img.youtube.com/vi/${ytId}/mqdefault.jpg`];
  let lastError: unknown = null;

  for (const candidateUrl of variants) {
    try {
      return await uploadLessonThumbnailSigned(candidateUrl, lessonId);
    } catch (err: any) {
      lastError = err;
      const msg = String(err?.message || '').toLowerCase();
      const code = String(err?.code || '').toLowerCase();
      if (
        code.includes('missing-cloudinary-secret') ||
        code.includes('functions/unavailable') ||
        code.includes('permission-denied') ||
        msg.includes('401') ||
        msg.includes('403')
      ) {
        throw err;
      }
    }
  }

  if (lastError) {
    throw lastError;
  }
  return null;
}

/**
 * Uploads a payment receipt scoped to the authenticated user's UID with overwrite=false.
 * Requires server-side signed authorization by default; unsigned fallback is disabled in production
 * and can only be opted into in local development when explicitly flagged via VITE_ALLOW_UNSIGNED_RECEIPT_FALLBACK=true.
 */

export async function uploadReceiptImage(file: File): Promise<string> {
  const uid = auth.currentUser?.uid;
  if (!uid) {
    throw new Error('يجب تسجيل الدخول أولاً لرفع الوصل');
  }

  const safeUid = uid.replace(/[^a-zA-Z0-9_-]/g, '');
  const publicId = `receipt_${safeUid}_${Date.now()}`;

  try {
    const signData = await requestCloudinarySignature(publicId);
    const formData = new FormData();
    formData.append('file', file);
    formData.append('api_key', String(signData.apiKey));
    formData.append('timestamp', String(signData.timestamp));
    formData.append('public_id', publicId);
    formData.append('overwrite', 'false');
    formData.append('invalidate', 'false');
    formData.append('signature', signData.signature);

    const res = await fetch(`https://api.cloudinary.com/v1_1/${signData.cloudName}/image/upload`, {
      method: 'POST',
      body: formData,
    });
    const data = await res.json();
    if (res.ok && data.secure_url) {
      return data.secure_url;
    }
    throw new Error(data.error?.message || 'Signed receipt upload failed');
  } catch (err: any) {
    const msg = String(err?.message || '').toLowerCase();
    const code = String(err?.code || '').toLowerCase();
    const isAuthOrValidationError =
      code.includes('unauthenticated') ||
      code.includes('permission-denied') ||
      code.includes('invalid-argument') ||
      msg.includes('401') ||
      msg.includes('403') ||
      msg.includes('unauthorized') ||
      msg.includes('forbidden');

    if (isAuthOrValidationError || !isUnsignedReceiptFallbackEnabled()) {
      const rawMsg = String(err?.message || '').trim();
      const friendlyMessage =
        !rawMsg || rawMsg.toLowerCase() === 'internal'
          ? 'تعذّر الحصول على توقيع رفع الوصل من الخادم. يرجى التحقق من تهيئة الخادم ثم المحاولة لاحقاً.'
          : rawMsg;
      throw new Error(friendlyMessage);
    }

    // Explicit local-dev opt-in only when backend signing secret is intentionally omitted
    const cloudName = import.meta.env.VITE_CLOUDINARY_CLOUD_NAME || 'dv5xhvkr3';
    const uploadPreset = import.meta.env.VITE_CLOUDINARY_UPLOAD_PRESET || 'masartamayoz-content';
    const formData = new FormData();
    formData.append('file', file);
    formData.append('upload_preset', uploadPreset);
    formData.append('public_id', publicId);

    const response = await fetch(`https://api.cloudinary.com/v1_1/${cloudName}/auto/upload`, {
      method: 'POST',
      body: formData,
    });
    const data = await response.json();
    if (!response.ok || !data.secure_url) {
      throw new Error(data.error?.message || 'فشل رفع الملف');
    }
    return data.secure_url;
  }
}
