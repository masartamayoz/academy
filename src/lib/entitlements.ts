import {
  collection,
  doc,
  Firestore,
  getDocs,
  writeBatch,
} from 'firebase/firestore';

export interface TimeWindowGrant {
  startMs: number;
  endMs: number;
}

export interface ChildScopedGrant extends TimeWindowGrant {
  childId: string;
  reqChildLevel?: string;
  reqChildGroup?: string;
}

export interface SharedEntitlementsDoc {
  anyToLevel: Record<string, TimeWindowGrant>;
  byStudentLevel: Record<string, Record<string, TimeWindowGrant>>;
  byGroup: Record<string, Record<string, TimeWindowGrant>>;
  updatedAt: string;
}

export interface UserEntitlementsDoc {
  uid: string;
  levels: Record<string, TimeWindowGrant>;
  childSharedGrants: Record<string, ChildScopedGrant>;
  childSubscribedLevels: Record<string, string>;
  childSubscribedGroupByLevel: Record<string, string>;
  updatedAt: string;
}

function mergeWindow(
  existing: TimeWindowGrant | undefined,
  next: TimeWindowGrant
): TimeWindowGrant {
  if (!existing) return next;
  return {
    startMs: Math.min(existing.startMs, next.startMs),
    endMs: Math.max(existing.endMs, next.endMs),
  };
}

function mergeChildGrant(
  existing: ChildScopedGrant | undefined,
  next: ChildScopedGrant
): ChildScopedGrant {
  if (!existing) return next;
  const startMs = Math.min(existing.startMs, next.startMs);
  const endMs = Math.max(existing.endMs, next.endMs);
  const keepNext =
    next.endMs > existing.endMs ||
    (next.endMs === existing.endMs && String(next.childId) < String(existing.childId));
  const chosen = keepNext ? next : existing;
  return {
    startMs,
    endMs,
    childId: chosen.childId,
    ...(chosen.reqChildLevel ? { reqChildLevel: chosen.reqChildLevel } : {}),
    ...(chosen.reqChildGroup ? { reqChildGroup: chosen.reqChildGroup } : {}),
  };
}

function toMsRange(startDate?: string, endDate?: string): TimeWindowGrant | null {
  if (!startDate || !endDate) return null;
  const startMs = new Date(startDate).getTime();
  const endMs = new Date(endDate).getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return null;
  }
  return { startMs, endMs };
}

export function buildEntitlementDocsFromRules(params: {
  contentAccessRules?: Array<Record<string, any>>;
  freeOfferRules?: Array<Record<string, any>>;
  parentChildren?: Array<Record<string, any>>;
  groups?: Array<Record<string, any>>;
  users?: Array<Record<string, any>>;
}): {
  sharedGrants: SharedEntitlementsDoc;
  userGrants: Map<string, UserEntitlementsDoc>;
} {
  const {
    contentAccessRules = [],
    freeOfferRules = [],
    parentChildren = [],
    groups = [],
    users = [],
  } = params;

  const nowIso = new Date().toISOString();
  const sharedGrants: SharedEntitlementsDoc = {
    anyToLevel: {},
    byStudentLevel: {},
    byGroup: {},
    updatedAt: nowIso,
  };

  const userById = new Map<string, Record<string, any>>();
  for (const u of users) {
    const uid = u?.uid || u?.id;
    if (uid) {
      userById.set(String(uid), u);
    }
  }

  const userGrants = new Map<string, UserEntitlementsDoc>();
  const ensureUserDoc = (uid: string): UserEntitlementsDoc => {
    const existing = userGrants.get(uid);
    if (existing) return existing;
    const fresh: UserEntitlementsDoc = {
      uid,
      levels: {},
      childSharedGrants: {},
      childSubscribedLevels: {},
      childSubscribedGroupByLevel: {},
      updatedAt: nowIso,
    };
    userGrants.set(uid, fresh);
    return fresh;
  };

  const parentToChildren = new Map<string, Set<string>>();
  const childToParents = new Map<string, Set<string>>();
  for (const link of parentChildren) {
    if (link?.parentId && link?.childId) {
      const pId = String(link.parentId);
      const cId = String(link.childId);
      const pSet = parentToChildren.get(pId) || new Set<string>();
      pSet.add(cId);
      parentToChildren.set(pId, pSet);

      const cSet = childToParents.get(cId) || new Set<string>();
      cSet.add(pId);
      childToParents.set(cId, cSet);
    }
  }

  const grantDirectUser = (uid: string, targetLevel: string, range: TimeWindowGrant) => {
    if (!uid) return;
    const cleanLevel = targetLevel || 'all';
    const current = ensureUserDoc(uid);
    current.levels[cleanLevel] = mergeWindow(current.levels[cleanLevel], range);
  };

  const grantChildToParents = (
    childId: string,
    targetLevel: string,
    range: TimeWindowGrant,
    scope: { reqChildLevel?: string; reqChildGroup?: string } = {}
  ) => {
    const parents = childToParents.get(childId);
    if (!parents) return;
    const cleanLevel = targetLevel || 'all';
    for (const parentId of parents) {
      const parentDoc = ensureUserDoc(parentId);
      parentDoc.childSharedGrants[cleanLevel] = mergeChildGrant(
        parentDoc.childSharedGrants[cleanLevel],
        {
          startMs: range.startMs,
          endMs: range.endMs,
          childId,
          ...(scope.reqChildLevel ? { reqChildLevel: scope.reqChildLevel } : {}),
          ...(scope.reqChildGroup ? { reqChildGroup: scope.reqChildGroup } : {}),
        }
      );
    }
  };

  const grantUserAndFamily = (uid: string, targetLevel: string, range: TimeWindowGrant) => {
    if (!uid) return;
    grantDirectUser(uid, targetLevel, range);
    grantChildToParents(uid, targetLevel, range);
    for (const childId of parentToChildren.get(uid) || []) {
      grantDirectUser(childId, targetLevel, range);
    }
  };

  for (const rule of contentAccessRules) {
    if (!rule?.isActive) continue;
    const range = toMsRange(rule.startDate, rule.endDate);
    if (!range) continue;

    const targetLvl = String(rule.targetLevel || 'all');
    if (rule.type === 'level_free') {
      const studentLvl = String(rule.level || 'all');
      if (studentLvl === 'all') {
        sharedGrants.anyToLevel[targetLvl] = mergeWindow(sharedGrants.anyToLevel[targetLvl], range);
      } else {
        if (!sharedGrants.byStudentLevel[studentLvl]) {
          sharedGrants.byStudentLevel[studentLvl] = {};
        }
        sharedGrants.byStudentLevel[studentLvl][targetLvl] = mergeWindow(
          sharedGrants.byStudentLevel[studentLvl][targetLvl],
          range
        );
      }
    } else if (rule.type === 'user_free' || rule.type === 'parent_free') {
      const ids = Array.isArray(rule.userIds) ? rule.userIds : [];
      for (const uid of ids) {
        grantUserAndFamily(String(uid), targetLvl, range);
      }
    }
  }

  for (const offer of freeOfferRules) {
    if (!offer?.isActive) continue;
    const range = toMsRange(offer.startDate, offer.endDate);
    if (!range) continue;

    const targetLvl = String(offer.targetLevel || 'all');
    if (offer.targetType === 'level') {
      const studentLvl = String(offer.level || 'all');
      if (studentLvl === 'all') {
        sharedGrants.anyToLevel[targetLvl] = mergeWindow(sharedGrants.anyToLevel[targetLvl], range);
      } else {
        if (!sharedGrants.byStudentLevel[studentLvl]) {
          sharedGrants.byStudentLevel[studentLvl] = {};
        }
        sharedGrants.byStudentLevel[studentLvl][targetLvl] = mergeWindow(
          sharedGrants.byStudentLevel[studentLvl][targetLvl],
          range
        );
      }
    } else if (offer.targetType === 'student') {
      for (const uid of offer.studentIds || []) {
        grantUserAndFamily(String(uid), targetLvl, range);
      }
    } else if (offer.targetType === 'parent') {
      for (const uid of offer.parentIds || []) {
        grantUserAndFamily(String(uid), targetLvl, range);
      }
    } else if (offer.targetType === 'group') {
      const grpKeys = new Set<string>();
      if (offer.groupName) grpKeys.add(String(offer.groupName));
      if (offer.groupId) {
        grpKeys.add(String(offer.groupId));
        const matched = groups.find(
          (g) => g.id === offer.groupId || g.name === offer.groupId
        );
        if (matched?.name) grpKeys.add(String(matched.name));
      }
      for (const grpKey of grpKeys) {
        if (!sharedGrants.byGroup[grpKey]) {
          sharedGrants.byGroup[grpKey] = {};
        }
        sharedGrants.byGroup[grpKey][targetLvl] = mergeWindow(
          sharedGrants.byGroup[grpKey][targetLvl],
          range
        );
      }
    }
  }

  for (const [parentId, childIds] of parentToChildren.entries()) {
    const sortedChildIds = Array.from(childIds).sort();
    for (const childId of sortedChildIds) {
      const childDoc = userById.get(childId);
      if (!childDoc) continue;
      const childLevel = String(childDoc.level || '').trim();
      const childGroup = String(childDoc.group || '').trim();

      if (childDoc.subscriptionStatus === 'active' && childLevel) {
        const parentDoc = ensureUserDoc(parentId);
        if (!parentDoc.childSubscribedLevels[childLevel]) {
          parentDoc.childSubscribedLevels[childLevel] = childId;
        }
        if (childGroup && !parentDoc.childSubscribedGroupByLevel[`${childLevel}__${childGroup}`]) {
          parentDoc.childSubscribedGroupByLevel[`${childLevel}__${childGroup}`] = childId;
        }
      }

      if (childLevel && sharedGrants.byStudentLevel[childLevel]) {
        for (const [targetLvl, range] of Object.entries(sharedGrants.byStudentLevel[childLevel])) {
          grantChildToParents(childId, targetLvl, range, { reqChildLevel: childLevel });
        }
      }

      if (childGroup && sharedGrants.byGroup[childGroup]) {
        for (const [targetLvl, range] of Object.entries(sharedGrants.byGroup[childGroup])) {
          grantChildToParents(childId, targetLvl, range, { reqChildGroup: childGroup });
        }
      }
    }
  }

  return { sharedGrants, userGrants };
}

export async function syncContentEntitlements(
  db: Firestore,
  params: {
    contentAccessRules: Array<Record<string, any>>;
    freeOfferRules: Array<Record<string, any>>;
    parentChildren: Array<Record<string, any>>;
    groups: Array<Record<string, any>>;
    users?: Array<Record<string, any>>;
  }
): Promise<void> {
  const { sharedGrants, userGrants } = buildEntitlementDocsFromRules(params);
  const existingSnap = await getDocs(collection(db, 'contentEntitlements'));

  const ops: Array<{ type: 'set' | 'delete'; id: string; data?: any }> = [
    { type: 'set', id: 'shared_grants', data: sharedGrants },
  ];
  const desiredDocIds = new Set<string>(['shared_grants', '_sync_meta']);

  for (const [uid, payload] of userGrants.entries()) {
    const docId = `user_${uid}`;
    desiredDocIds.add(docId);
    ops.push({ type: 'set', id: docId, data: payload });
  }

  for (const existingDoc of existingSnap.docs) {
    if (existingDoc.id.startsWith('user_') && !desiredDocIds.has(existingDoc.id)) {
      ops.push({ type: 'delete', id: existingDoc.id });
    }
  }

  const CHUNK = 400;
  for (let i = 0; i < ops.length; i += CHUNK) {
    const batch = writeBatch(db);
    for (const op of ops.slice(i, i + CHUNK)) {
      const ref = doc(db, 'contentEntitlements', op.id);
      if (op.type === 'set') batch.set(ref, op.data);
      else batch.delete(ref);
    }
    await batch.commit();
  }
}

export async function syncContentEntitlementsWithRetry(
  syncFn: () => Promise<void>,
  options?: { maxAttempts?: number; baseDelayMs?: number; sleepFn?: (ms: number) => Promise<void> }
): Promise<{ ok: true; attempts: number }> {
  const maxAttempts = options?.maxAttempts && options.maxAttempts > 0 ? options.maxAttempts : 3;
  const baseDelayMs = typeof options?.baseDelayMs === 'number' ? options.baseDelayMs : 200;
  const sleepFn = options?.sleepFn || ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  let lastError: unknown = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await syncFn();
      return { ok: true, attempts: attempt };
    } catch (err) {
      lastError = err;
      if (attempt < maxAttempts) {
        await sleepFn(baseDelayMs * Math.pow(2, attempt - 1));
      }
    }
  }
  throw lastError;
}
