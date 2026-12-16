import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  serverTimestamp,
  setDoc,
  writeBatch,
  type Firestore,
} from 'firebase/firestore';

export const VIDEO_CATALOG_FORBIDDEN_FIELDS = [
  'videoUrl',
  'videoUrls',
  'pdfText',
  'pdfSolution',
  'pdfUrl',
] as const;

export interface VideoCatalogDoc {
  id?: string;
  title: string;
  level: string;
  type: string;
  category: string;
  chapter: string;
  order: number;
  isFree: boolean;
  thumbnailUrl?: string;
  term?: string;
  trimester?: string;
  modelNumber?: string;
  topics?: string[];
  hasVideo: boolean;
  hasPdf: boolean;
  hasSolution: boolean;
  createdAt?: any;
  updatedAt?: any;
}

export function sanitizeSafeThumbnailUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 500 || !/^https:\/\//i.test(trimmed)) return '';
  if (/(youtube\.com|youtu\.be|ytimg\.com|youtube-nocookie\.com)/i.test(trimmed)) {
    return '';
  }
  return trimmed;
}

const LEGACY_LEVEL_MAP: Record<string, string> = {
  '7': '7',
  'سابعة أساسي': '7',
  'السابعة أساسي': '7',
  'السنة السابعة': '7',
  'السنة السابعة أساسي': '7',
  '8': '8',
  'ثامنة أساسي': '8',
  'الثامنة أساسي': '8',
  'السنة الثامنة': '8',
  'السنة الثامنة أساسي': '8',
  '9': '9',
  'تاسعة أساسي': '9',
  'التاسعة أساسي': '9',
  'السنة التاسعة': '9',
  'السنة التاسعة أساسي': '9',
  '1sec': '1sec',
  '1 ثانوي': '1sec',
  'الأولى ثانوي': '1sec',
  'السنة الأولى ثانوي': '1sec',
  '2sec': '2sec',
  '2 ثانوي': '2sec',
  'الثانية ثانوي': '2sec',
  'السنة الثانية ثانوي': '2sec',
  '3sec': '3sec',
  '3 ثانوي': '3sec',
  'الثالثة ثانوي': '3sec',
  'السنة الثالثة ثانوي': '3sec',
  '4sec': '4sec',
  'باكالوريا': '4sec',
  'الرابعة ثانوي': '4sec',
  'الرابعة ثانوي (باكالوريا)': '4sec',
};

export function normalizeLevelCode(raw: unknown): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  return LEGACY_LEVEL_MAP[trimmed] || trimmed.slice(0, 20);
}

export function buildVideoCatalogPayload(
  videoData: Record<string, any>,
  options?: { includeUpdatedAt?: boolean }
): Omit<VideoCatalogDoc, 'id'> {
  const hasVideo = Boolean(
    (Array.isArray(videoData.videoUrls) &&
      videoData.videoUrls.some((u: unknown) => typeof u === 'string' && u.trim().length > 0)) ||
      (typeof videoData.videoUrl === 'string' && videoData.videoUrl.trim().length > 0)
  );
  const hasPdf = Boolean(
    (typeof videoData.pdfText === 'string' && videoData.pdfText.trim().length > 0) ||
      (typeof videoData.pdfUrl === 'string' && videoData.pdfUrl.trim().length > 0)
  );
  const hasSolution = Boolean(
    typeof videoData.pdfSolution === 'string' && videoData.pdfSolution.trim().length > 0
  );

  const parsedOrder = Number(videoData.order);
  const normalizedOrder = Number.isFinite(parsedOrder) ? parsedOrder : 1;

  const payload: Omit<VideoCatalogDoc, 'id'> = {
    title: String(videoData.title || '').slice(0, 300),
    level: normalizeLevelCode(videoData.level).slice(0, 20),
    type: String(videoData.type || 'lesson').trim().slice(0, 50) || 'lesson',
    category: String(videoData.category || 'general').trim().slice(0, 50) || 'general',
    chapter: String(videoData.chapter || 'الرياضيات').trim().slice(0, 150) || 'الرياضيات',
    order: normalizedOrder,
    isFree: Boolean(videoData.isFree),
    hasVideo,
    hasPdf,
    hasSolution,
    createdAt: videoData.createdAt ?? serverTimestamp(),
  };

  const safeThumb = sanitizeSafeThumbnailUrl(videoData.thumbnailUrl);
  if (safeThumb) {
    payload.thumbnailUrl = safeThumb;
  }

  if (
    (typeof videoData.term === 'string' || typeof videoData.term === 'number') &&
    String(videoData.term).trim()
  ) {
    payload.term = String(videoData.term).trim().slice(0, 20);
  }
  if (
    (typeof videoData.trimester === 'string' || typeof videoData.trimester === 'number') &&
    String(videoData.trimester).trim()
  ) {
    payload.trimester = String(videoData.trimester).trim().slice(0, 20);
  }
  if (
    (typeof videoData.modelNumber === 'string' || typeof videoData.modelNumber === 'number') &&
    String(videoData.modelNumber).trim()
  ) {
    payload.modelNumber = String(videoData.modelNumber).trim().slice(0, 20);
  }
  if (Array.isArray(videoData.topics)) {
    payload.topics = videoData.topics
      .filter((t: unknown): t is string => typeof t === 'string' && t.trim().length > 0)
      .slice(0, 30)
      .map((t) => t.trim().slice(0, 120));
  }
  if (options?.includeUpdatedAt) {
    payload.updatedAt = serverTimestamp();
  }

  return payload;
}

export async function syncVideoCatalogEntry(
  db: Firestore,
  videoId: string,
  videoData: Record<string, any>
): Promise<void> {
  const normalizedLevel = normalizeLevelCode(videoData?.level);
  if (!videoId || !normalizedLevel || !videoData?.type) return;
  const payload = buildVideoCatalogPayload(videoData, { includeUpdatedAt: true });
  await setDoc(doc(db, 'videoCatalog', videoId), payload, { merge: false });
}

export async function deleteVideoCatalogEntry(db: Firestore, videoId: string): Promise<void> {
  if (!videoId) return;
  await deleteDoc(doc(db, 'videoCatalog', videoId));
}

export async function backfillVideoCatalog(
  db: Firestore,
  videosList: Array<Record<string, any>>
): Promise<{ upserted: number; deleted: number; total: number }> {
  const existingSnap = await getDocs(collection(db, 'videoCatalog'));
  const existingMap = new Map<string, Record<string, any>>();
  for (const d of existingSnap.docs) {
    existingMap.set(d.id, d.data());
  }

  const videoIds = new Set<string>();
  const ops: Array<{ type: 'set' | 'delete'; id: string; payload?: Omit<VideoCatalogDoc, 'id'> }> = [];

  for (const video of videosList) {
    const id = String(video.id || '').trim();
    const normalizedLevel = normalizeLevelCode(video.level);
    if (!id || !normalizedLevel || !video.type) continue;
    videoIds.add(id);
    const nextPayload = buildVideoCatalogPayload(video, { includeUpdatedAt: false });
    const prev = existingMap.get(id);
    const needsSync =
      !prev ||
      prev.title !== nextPayload.title ||
      prev.level !== nextPayload.level ||
      prev.type !== nextPayload.type ||
      (prev.category || 'general') !== nextPayload.category ||
      (prev.chapter || 'الرياضيات') !== nextPayload.chapter ||
      prev.order !== nextPayload.order ||
      Boolean(prev.isFree) !== nextPayload.isFree ||
      (prev.thumbnailUrl || '') !== (nextPayload.thumbnailUrl || '') ||
      Boolean(prev.hasVideo) !== nextPayload.hasVideo ||
      Boolean(prev.hasPdf) !== nextPayload.hasPdf ||
      Boolean(prev.hasSolution) !== nextPayload.hasSolution;

    if (needsSync) {
      ops.push({
        type: 'set',
        id,
        payload: buildVideoCatalogPayload(video, { includeUpdatedAt: true }),
      });
    }
  }

  for (const existingId of existingMap.keys()) {
    if (!videoIds.has(existingId)) {
      ops.push({ type: 'delete', id: existingId });
    }
  }

  let upserted = 0;
  let deleted = 0;
  for (let i = 0; i < ops.length; i += 400) {
    const chunk = ops.slice(i, i + 400);
    const batch = writeBatch(db);
    let chunkUpserts = 0;
    let chunkDeletes = 0;
    for (const op of chunk) {
      const ref = doc(db, 'videoCatalog', op.id);
      if (op.type === 'set' && op.payload) {
        batch.set(ref, op.payload, { merge: false });
        chunkUpserts += 1;
      } else if (op.type === 'delete') {
        batch.delete(ref);
        chunkDeletes += 1;
      }
    }

    try {
      await batch.commit();
      upserted += chunkUpserts;
      deleted += chunkDeletes;
    } catch (batchErr) {
      console.warn('Video catalog batch commit failed, retrying individually:', batchErr);
      for (const op of chunk) {
        const ref = doc(db, 'videoCatalog', op.id);
        try {
          if (op.type === 'set' && op.payload) {
            await setDoc(ref, op.payload, { merge: false });
            upserted += 1;
          } else if (op.type === 'delete') {
            await deleteDoc(ref);
            deleted += 1;
          }
        } catch (singleErr) {
          console.warn(`Video catalog single op failed for ${op.id}:`, singleErr);
        }
      }
    }
  }

  return { upserted, deleted, total: videoIds.size };
}

export function sortCatalogAndVideoDocs<T extends Record<string, any>>(docs: T[]): T[] {
  return [...docs].sort((a, b) => {
    if (a.order !== undefined && b.order !== undefined && a.order !== b.order) {
      return Number(a.order) - Number(b.order);
    }
    const timeA = a.createdAt?.toMillis?.() || a.createdAt || 0;
    const timeB = b.createdAt?.toMillis?.() || b.createdAt || 0;
    return timeB - timeA;
  });
}

export function mergeCatalogWithFreeVideos(
  catalogDocs: Array<Record<string, any>>,
  freeVideoDocs: Array<Record<string, any>>,
  targetType?: string
): Array<Record<string, any>> {
  const byId = new Map<string, Record<string, any>>();

  for (const item of catalogDocs) {
    if (!item?.id) continue;
    if (targetType && item.type !== targetType) continue;
    // Ensure catalog entries never accidentally leak media fields or unlock paid items
    const sanitized: Record<string, any> = { ...item };
    for (const forbidden of VIDEO_CATALOG_FORBIDDEN_FIELDS) {
      delete sanitized[forbidden];
    }
    const safeThumb = sanitizeSafeThumbnailUrl(sanitized.thumbnailUrl);
    if (safeThumb) {
      sanitized.thumbnailUrl = safeThumb;
    } else {
      delete sanitized.thumbnailUrl;
    }
    byId.set(String(item.id), sanitized);
  }

  // Free video docs contain full media URLs for unlocked playback
  for (const freeDoc of freeVideoDocs) {
    if (!freeDoc?.id) continue;
    if (targetType && freeDoc.type !== targetType) continue;
    byId.set(String(freeDoc.id), freeDoc);
  }

  return sortCatalogAndVideoDocs(Array.from(byId.values()));
}
