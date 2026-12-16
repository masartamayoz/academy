function sanitizeSafeThumbnailUrlServer(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 500 || !/^https:\/\//i.test(trimmed)) return '';
  if (/(youtube\.com|youtu\.be|ytimg\.com|youtube-nocookie\.com)/i.test(trimmed)) {
    return '';
  }
  return trimmed;
}

function buildVideoCatalogPayloadServer(videoData, FieldValue) {
  const hasVideo = Boolean(
    (Array.isArray(videoData.videoUrls) &&
      videoData.videoUrls.some((u) => typeof u === 'string' && u.trim().length > 0)) ||
      (typeof videoData.videoUrl === 'string' && videoData.videoUrl.trim().length > 0)
  );
  const hasPdf = Boolean(
    (typeof videoData.pdfText === 'string' && videoData.pdfText.trim().length > 0) ||
      (typeof videoData.pdfUrl === 'string' && videoData.pdfUrl.trim().length > 0)
  );
  const hasSolution = Boolean(
    typeof videoData.pdfSolution === 'string' && videoData.pdfSolution.trim().length > 0
  );

  const payload = {
    title: String(videoData.title || '').slice(0, 300),
    level: String(videoData.level || '').slice(0, 20),
    type: String(videoData.type || 'lesson').slice(0, 50),
    category: String(videoData.category || 'general').slice(0, 50),
    chapter: String(videoData.chapter || 'الرياضيات').slice(0, 150),
    order: typeof videoData.order === 'number' && Number.isFinite(videoData.order) ? videoData.order : 1,
    isFree: Boolean(videoData.isFree),
    hasVideo,
    hasPdf,
    hasSolution,
    createdAt: videoData.createdAt || FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
  };

  const safeThumb = sanitizeSafeThumbnailUrlServer(videoData.thumbnailUrl);
  if (safeThumb) {
    payload.thumbnailUrl = safeThumb;
  }

  if (typeof videoData.term === 'string' && videoData.term.trim()) {
    payload.term = videoData.term.trim().slice(0, 20);
  }
  if (typeof videoData.trimester === 'string' && videoData.trimester.trim()) {
    payload.trimester = videoData.trimester.trim().slice(0, 20);
  }
  if (typeof videoData.modelNumber === 'string' && videoData.modelNumber.trim()) {
    payload.modelNumber = videoData.modelNumber.trim().slice(0, 20);
  }
  if (Array.isArray(videoData.topics)) {
    payload.topics = videoData.topics
      .filter((t) => typeof t === 'string' && t.trim().length > 0)
      .slice(0, 30)
      .map((t) => t.trim().slice(0, 120));
  }

  return payload;
}

async function syncVideoCatalogEntryServer(db, videoId, videoData, FieldValue) {
  if (!videoId) return;
  const ref = db.collection('videoCatalog').doc(String(videoId));
  if (!videoData || !videoData.level || !videoData.type) {
    await ref.delete();
    return;
  }
  const payload = buildVideoCatalogPayloadServer(videoData, FieldValue);
  await ref.set(payload, { merge: false });
}

async function rebuildVideoCatalogServer(db, FieldValue) {
  const [videosSnap, catalogSnap] = await Promise.all([
    db.collection('videos').get(),
    db.collection('videoCatalog').get(),
  ]);

  const seenIds = new Set();
  const ops = [];

  for (const docSnap of videosSnap.docs) {
    const data = docSnap.data() || {};
    if (!data.level || !data.type) continue;
    seenIds.add(docSnap.id);
    ops.push({
      type: 'set',
      id: docSnap.id,
      payload: buildVideoCatalogPayloadServer(data, FieldValue),
    });
  }

  for (const catSnap of catalogSnap.docs) {
    if (!seenIds.has(catSnap.id)) {
      ops.push({ type: 'delete', id: catSnap.id });
    }
  }

  for (let i = 0; i < ops.length; i += 400) {
    const batch = db.batch();
    const chunk = ops.slice(i, i + 400);
    for (const op of chunk) {
      const ref = db.collection('videoCatalog').doc(op.id);
      if (op.type === 'set') {
        batch.set(ref, op.payload, { merge: false });
      } else {
        batch.delete(ref);
      }
    }
    await batch.commit();
  }

  return { ok: true, syncedCount: seenIds.size };
}

module.exports = {
  buildVideoCatalogPayloadServer,
  syncVideoCatalogEntryServer,
  rebuildVideoCatalogServer,
};
