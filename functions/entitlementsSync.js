/**
 * Server-authoritative Content Entitlements Synchronization Service.
 *
 * Source of Truth:
 *   - `contentAccessRules`, `freeOfferRules`, `parentChildren`, `groups`, and `users`
 * Derived Materialized Cache (`contentEntitlements/{grantId}`):
 *   - `shared_grants`: global (`anyToLevel`), student-level (`byStudentLevel`), and group (`byGroup`) windows
 *   - `user_${uid}`: direct user grants (`levels`), verified parent-child inherited free grants (`childSharedGrants`),
 *     and verified parent subscribed-child scopes (`childSubscribedLevels`, `childSubscribedGroupByLevel`)
 *   - `_sync_meta`: server sync diagnostics (readable only by Admin; no privileges ever derived from it)
 *
 * Fail-closed guarantees:
 *   - Never grants fallback access when reading or rebuilding fails.
 *   - Preserves existing `contentEntitlements` documents if read/build throws before commit.
 *   - Retries transient write failures with bounded exponential backoff.
 */

function mergeWindow(existing, next) {
  if (!existing) return next;
  return {
    startMs: Math.min(existing.startMs, next.startMs),
    endMs: Math.max(existing.endMs, next.endMs),
  };
}

function mergeChildGrant(existing, next) {
  if (!existing) return next;
  const startMs = Math.min(existing.startMs, next.startMs);
  const endMs = Math.max(existing.endMs, next.endMs);
  // Deterministic winner for childId: prefer longer endMs, then lexicographically smaller childId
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

function toMsRange(startDate, endDate) {
  if (!startDate || !endDate) return null;
  const startMs = new Date(startDate).getTime();
  const endMs = new Date(endDate).getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
    return null;
  }
  return { startMs, endMs };
}

function buildEntitlementDocsFromRules(params = {}) {
  const {
    contentAccessRules = [],
    freeOfferRules = [],
    parentChildren = [],
    groups = [],
    users = [],
  } = params;

  const nowIso = new Date().toISOString();
  const sharedGrants = {
    anyToLevel: {},
    byStudentLevel: {},
    byGroup: {},
    updatedAt: nowIso,
  };

  const userById = new Map();
  for (const u of users) {
    const uid = u?.uid || u?.id;
    if (uid) {
      userById.set(String(uid), u);
    }
  }

  const parentToChildren = new Map();
  const childToParents = new Map();
  for (const link of parentChildren) {
    if (link?.parentId && link?.childId) {
      const pId = String(link.parentId);
      const cId = String(link.childId);
      const pSet = parentToChildren.get(pId) || new Set();
      pSet.add(cId);
      parentToChildren.set(pId, pSet);

      const cSet = childToParents.get(cId) || new Set();
      cSet.add(pId);
      childToParents.set(cId, cSet);
    }
  }

  const userGrants = new Map();
  const ensureUserDoc = (uid) => {
    const existing = userGrants.get(uid);
    if (existing) return existing;
    const fresh = {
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

  const grantDirectUser = (uid, targetLevel, range) => {
    if (!uid) return;
    const cleanLevel = String(targetLevel || "all");
    const doc = ensureUserDoc(String(uid));
    doc.levels[cleanLevel] = mergeWindow(doc.levels[cleanLevel], range);
  };

  const grantChildToParents = (childId, targetLevel, range, scope = {}) => {
    const parents = childToParents.get(String(childId));
    if (!parents) return;
    const cleanLevel = String(targetLevel || "all");
    for (const parentId of parents) {
      const doc = ensureUserDoc(parentId);
      doc.childSharedGrants[cleanLevel] = mergeChildGrant(doc.childSharedGrants[cleanLevel], {
        startMs: range.startMs,
        endMs: range.endMs,
        childId: String(childId),
        ...(scope.reqChildLevel ? { reqChildLevel: String(scope.reqChildLevel) } : {}),
        ...(scope.reqChildGroup ? { reqChildGroup: String(scope.reqChildGroup) } : {}),
      });
    }
  };

  const grantUserAndVerifiedParents = (uid, targetLevel, range) => {
    const cleanUid = String(uid || "");
    if (!cleanUid) return;
    grantDirectUser(cleanUid, targetLevel, range);
    // If UID is a child, parents inherit cleanly with explicit childId attribution
    grantChildToParents(cleanUid, targetLevel, range);
    // If UID is a parent, linked children also inherit direct window
    for (const childId of parentToChildren.get(cleanUid) || []) {
      grantDirectUser(childId, targetLevel, range);
    }
  };

  // 1. Process contentAccessRules
  for (const rule of contentAccessRules) {
    if (!rule?.isActive) continue;
    const range = toMsRange(rule.startDate, rule.endDate);
    if (!range) continue;

    const targetLvl = String(rule.targetLevel || "all");
    if (rule.type === "level_free") {
      const studentLvl = String(rule.level || "all");
      if (studentLvl === "all") {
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
    } else if (rule.type === "user_free" || rule.type === "parent_free") {
      const ids = Array.isArray(rule.userIds) ? rule.userIds : [];
      for (const uid of ids) {
        grantUserAndVerifiedParents(String(uid), targetLvl, range);
      }
    }
  }

  // 2. Process freeOfferRules
  for (const offer of freeOfferRules) {
    if (!offer?.isActive) continue;
    const range = toMsRange(offer.startDate, offer.endDate);
    if (!range) continue;

    const targetLvl = String(offer.targetLevel || "all");
    if (offer.targetType === "level") {
      const studentLvl = String(offer.level || "all");
      if (studentLvl === "all") {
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
    } else if (offer.targetType === "student") {
      for (const uid of offer.studentIds || []) {
        grantUserAndVerifiedParents(String(uid), targetLvl, range);
      }
    } else if (offer.targetType === "parent") {
      for (const uid of offer.parentIds || []) {
        grantUserAndVerifiedParents(String(uid), targetLvl, range);
      }
    } else if (offer.targetType === "group") {
      const grpKeys = new Set();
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

  // 3. Project shared level/group grants + active subscriptions from each verified child onto their verified parent(s)
  for (const [parentId, childIds] of parentToChildren.entries()) {
    const sortedChildIds = Array.from(childIds).sort();
    for (const childId of sortedChildIds) {
      const childDoc = userById.get(childId);
      if (!childDoc) continue;
      const childLevel = String(childDoc.level || "").trim();
      const childGroup = String(childDoc.group || "").trim();

      if (childDoc.subscriptionStatus === "active" && childLevel) {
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

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function syncContentEntitlementsServer(db, options = {}) {
  const maxAttempts = Number.isInteger(options.maxAttempts) && options.maxAttempts > 0 ? options.maxAttempts : 3;
  const baseDelayMs = typeof options.baseDelayMs === "number" ? options.baseDelayMs : 150;
  const sleepFn = options.sleepFn || defaultSleep;

  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const [rulesSnap, offersSnap, linksSnap, groupsSnap, usersSnap, existingSnap] = await Promise.all([
        db.collection("contentAccessRules").get(),
        db.collection("freeOfferRules").get(),
        db.collection("parentChildren").get(),
        db.collection("groups").get(),
        db.collection("users").get(),
        db.collection("contentEntitlements").get(),
      ]);

      const { sharedGrants, userGrants } = buildEntitlementDocsFromRules({
        contentAccessRules: rulesSnap.docs.map((d) => ({ id: d.id, ...d.data() })),
        freeOfferRules: offersSnap.docs.map((d) => ({ id: d.id, ...d.data() })),
        parentChildren: linksSnap.docs.map((d) => ({ id: d.id, ...d.data() })),
        groups: groupsSnap.docs.map((d) => ({ id: d.id, ...d.data() })),
        users: usersSnap.docs.map((d) => ({ id: d.id, ...d.data() })),
      });

      const ops = [
        { type: "set", ref: db.collection("contentEntitlements").doc("shared_grants"), data: sharedGrants },
      ];
      const desiredIds = new Set(["shared_grants", "_sync_meta"]);

      for (const [uid, payload] of userGrants.entries()) {
        const docId = `user_${uid}`;
        desiredIds.add(docId);
        ops.push({ type: "set", ref: db.collection("contentEntitlements").doc(docId), data: payload });
      }

      for (const existingDoc of existingSnap.docs) {
        if (existingDoc.id.startsWith("user_") && !desiredIds.has(existingDoc.id)) {
          ops.push({ type: "delete", ref: db.collection("contentEntitlements").doc(existingDoc.id) });
        }
      }

      ops.push({
        type: "set",
        ref: db.collection("contentEntitlements").doc("_sync_meta"),
        data: {
          status: "synced",
          lastSuccessAt: new Date().toISOString(),
          userGrantCount: userGrants.size,
          attemptsUsed: attempt,
        },
      });

      if (typeof db.batch === "function") {
        const CHUNK = 400;
        for (let i = 0; i < ops.length; i += CHUNK) {
          const batch = db.batch();
          for (const op of ops.slice(i, i + CHUNK)) {
            if (op.type === "set") batch.set(op.ref, op.data);
            else if (op.type === "delete") batch.delete(op.ref);
          }
          await batch.commit();
        }
      } else {
        for (const op of ops) {
          if (op.type === "set") await op.ref.set(op.data);
          else if (op.type === "delete") await op.ref.delete();
        }
      }

      return { ok: true, attempts: attempt, userGrantCount: userGrants.size };
    } catch (err) {
      lastError = err;
      if (attempt < maxAttempts) {
        await sleepFn(baseDelayMs * Math.pow(2, attempt - 1));
      }
    }
  }

  // Fail closed: do NOT alter existing active grants or grant fallback permissions; surface error clearly.
  try {
    await db.collection("contentEntitlements").doc("_sync_meta").set(
      {
        status: "error",
        lastError: String(lastError?.message || lastError || "Sync failed"),
        lastErrorAt: new Date().toISOString(),
      },
      { merge: true }
    );
  } catch {
    // Non-fatal if metadata recording also fails
  }

  throw lastError;
}

module.exports = {
  buildEntitlementDocsFromRules,
  syncContentEntitlementsServer,
};
