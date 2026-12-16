import { useState, useEffect, useLayoutEffect, useRef } from 'react';
import { onAuthStateChanged, User } from 'firebase/auth';
import { auth, db } from './firebase';
import { isBootstrappedAdminUser } from './authRole';
import { collection, doc, getDoc, onSnapshot, query, where } from 'firebase/firestore';
import type {
  ChildScopedGrant,
  SharedEntitlementsDoc,
  TimeWindowGrant,
  UserEntitlementsDoc,
} from './entitlements';

interface ScopedAccessState<T> {
  scope: string;
  data: T;
}

export interface ContentAccessRule {
  id: string;
  type: 'level_free' | 'user_free' | 'cross_level' | 'parent_free' | 'group_free' | 'offer_free';
  level?: string;
  targetLevel?: string;
  userIds?: string[];
  userEmails?: string[];
  startDate: string;
  endDate: string;
  description?: string;
  isActive: boolean;
  createdAt?: any;
}

export interface FreeOfferRule {
  id: string;
  offerId: string;
  offerName: string;
  targetType: 'level' | 'student' | 'parent' | 'group';
  level?: string;
  targetLevel?: string;
  studentIds?: string[];
  studentNames?: string[];
  studentEmails?: string[];
  parentIds?: string[];
  parentNames?: string[];
  parentEmails?: string[];
  groupId?: string;
  groupName?: string;
  startDate: string;
  endDate: string;
  description?: string;
  isActive: boolean;
  createdAt?: any;
}

type IdentityVerificationStatus =
  | 'idle'
  | 'loading'
  | 'verified'
  | 'awaiting-user-data'
  | 'missing'
  | 'mismatch'
  | 'error';

function doesProfileMatchAuthDoc(
  passed: { userType: string; email: string; phone: string },
  authoritative: Record<string, any>
): boolean {
  const passedRole = String(passed.userType || 'student');
  const docRole = String(authoritative.userType || 'student');
  if (passedRole !== docRole) return false;

  const passedEmail = String(passed.email || '').trim().toLowerCase();
  const docEmail = String(authoritative.email || '').trim().toLowerCase();
  if ((passedEmail || docEmail) && passedEmail !== docEmail) return false;

  const passedPhone = String(passed.phone || '').trim();
  const docPhone = String(authoritative.phone || '').trim();
  if ((passedPhone || docPhone) && passedPhone !== docPhone) return false;

  const hasVerifiedEmailMatch = Boolean(docEmail) && passedEmail === docEmail;
  const hasVerifiedPhoneMatch = Boolean(docPhone) && passedPhone === docPhone;
  return hasVerifiedEmailMatch || hasVerifiedPhoneMatch;
}

export function useContentAccess(userData: any) {
  const [authState, setAuthState] = useState<{ ready: boolean; user: User | null }>({
    ready: false,
    user: null,
  });

  useEffect(() => {
    let active = true;
    const unsub = onAuthStateChanged(
      auth,
      (nextUser) => {
        if (!active) return;
        setAuthState({ ready: true, user: nextUser });
      },
      () => {
        if (!active) return;
        setAuthState({ ready: true, user: null });
      }
    );
    return () => {
      active = false;
      unsub();
    };
  }, []);

  const authUid = authState.user?.uid || '';
  const authEmailVerified = Boolean(authState.user?.emailVerified);
  const authEmailLower = (authState.user?.email || '').trim().toLowerCase();

  const hasUserObject = Boolean(userData && typeof userData === 'object');
  const rawUid = hasUserObject && userData?.uid ? String(userData.uid) : '';
  const rawId = hasUserObject && userData?.id ? String(userData.id) : '';
  const hasConflictingIds = Boolean(rawUid && rawId && rawUid !== rawId);
  const targetUserUid = rawUid || rawId;
  const targetParentId = hasUserObject && userData?.parentId ? String(userData.parentId) : '';
  const passedRole = hasUserObject ? String(userData?.userType || 'student') : 'student';
  const isAdminUser = hasUserObject && userData?.userType === 'admin';
  const targetGroup = hasUserObject && userData?.group ? String(userData.group) : '';
  const isPreviewPlaceholder = targetUserUid === 'parent_preview';

  const hasExplicitUidOwnership =
    Boolean(authUid) &&
    Boolean(targetUserUid) &&
    !isPreviewPlaceholder &&
    !hasConflictingIds &&
    (targetUserUid === authUid || (targetParentId === authUid && !isAdminUser));

  const passedEmailLower =
    hasUserObject && userData?.email ? String(userData.email).trim().toLowerCase() : '';
  const passedPhone = hasUserObject && userData?.phone ? String(userData.phone).trim() : '';

  const hasImmediateLegacyMismatch =
    Boolean(authUid) &&
    hasUserObject &&
    !targetUserUid &&
    (Boolean(targetParentId && targetParentId !== authUid) ||
      Boolean(authEmailLower && passedEmailLower && passedEmailLower !== authEmailLower));

  const legacyVerificationKey =
    authState.ready && authUid && hasUserObject && !targetUserUid && !hasImmediateLegacyMismatch
      ? `${authUid}:${passedRole}:${passedEmailLower}:${passedPhone}`
      : '';

  const [identityProbe, setIdentityProbe] = useState<{
    authUid: string;
    key: string;
    status: IdentityVerificationStatus;
  }>({
    authUid: '',
    key: '',
    status: 'idle',
  });

  useEffect(() => {
    if (!authState.ready || !authUid) {
      setIdentityProbe({ authUid: '', key: '', status: 'idle' });
      return;
    }

    if (hasUserObject && targetUserUid) {
      setIdentityProbe({
        authUid,
        key: targetUserUid,
        status: hasExplicitUidOwnership ? 'verified' : 'mismatch',
      });
      return;
    }

    if (hasUserObject && hasImmediateLegacyMismatch) {
      setIdentityProbe({ authUid, key: '', status: 'mismatch' });
      return;
    }

    let disposed = false;
    let awaitingTimer: ReturnType<typeof setTimeout> | null = null;
    const probeKey = hasUserObject
      ? `legacy:${legacyVerificationKey}`
      : `missing-user:${authUid}`;

    setIdentityProbe({ authUid, key: probeKey, status: 'loading' });

    getDoc(doc(db, 'users', authUid))
      .then(async (snap) => {
        if (disposed) return;

        if (!hasUserObject) {
          if (!snap.exists()) {
            setIdentityProbe({ authUid, key: probeKey, status: 'missing' });
            return;
          }
          setIdentityProbe({ authUid, key: probeKey, status: 'awaiting-user-data' });
          awaitingTimer = setTimeout(() => {
            if (!disposed) {
              setIdentityProbe({ authUid, key: probeKey, status: 'error' });
            }
          }, 2500);
          return;
        }

        if (snap.exists()) {
          const authDoc = snap.data() as Record<string, any>;
          const matched = doesProfileMatchAuthDoc(
            {
              userType: passedRole,
              email: passedEmailLower,
              phone: passedPhone,
            },
            authDoc
          );
          setIdentityProbe({
            authUid,
            key: probeKey,
            status: matched ? 'verified' : 'mismatch',
          });
          return;
        }

        if (isAdminUser && authState.user) {
          try {
            const tokenRes = await authState.user.getIdTokenResult();
            if (disposed) return;
            const hasAdminClaim =
              tokenRes.claims?.role === 'admin' ||
              tokenRes.claims?.admin === true ||
              isBootstrappedAdminUser(authState.user);
            setIdentityProbe({
              authUid,
              key: probeKey,
              status: hasAdminClaim ? 'verified' : 'mismatch',
            });
            return;
          } catch {
            if (!disposed) {
              setIdentityProbe({
                authUid,
                key: probeKey,
                status: isBootstrappedAdminUser(authState.user) ? 'verified' : 'error',
              });
            }
            return;
          }
        }

        setIdentityProbe({ authUid, key: probeKey, status: 'mismatch' });
      })
      .catch(() => {
        if (!disposed) {
          setIdentityProbe({ authUid, key: probeKey, status: 'error' });
        }
      });

    return () => {
      disposed = true;
      if (awaitingTimer) {
        clearTimeout(awaitingTimer);
      }
    };
  }, [
    authState.ready,
    authState.user,
    authUid,
    hasUserObject,
    targetUserUid,
    hasExplicitUidOwnership,
    hasImmediateLegacyMismatch,
    legacyVerificationKey,
    passedRole,
    passedEmailLower,
    passedPhone,
    isAdminUser,
  ]);

  const isLegacyVerified =
    Boolean(legacyVerificationKey) &&
    identityProbe.authUid === authUid &&
    identityProbe.key === `legacy:${legacyVerificationKey}` &&
    identityProbe.status === 'verified';

  const hasIdentityMismatch =
    !hasUserObject ||
    !authState.ready ||
    !authUid ||
    isPreviewPlaceholder ||
    hasConflictingIds ||
    hasImmediateLegacyMismatch ||
    (targetUserUid ? !hasExplicitUidOwnership : !isLegacyVerified);

  const isContextReady =
    authState.ready && Boolean(authUid) && hasUserObject && !hasIdentityMismatch;

  const accessScope = isContextReady
    ? `${authUid}:${targetUserUid || 'legacy'}:${isAdminUser ? 'admin' : 'user'}:${authEmailVerified ? authEmailLower : ''}:${targetGroup}`
    : '';

  const [rulesState, setRulesState] = useState<ScopedAccessState<ContentAccessRule[]>>({
    scope: accessScope,
    data: [],
  });
  const [freeOffersState, setFreeOffersState] = useState<ScopedAccessState<FreeOfferRule[]>>({
    scope: accessScope,
    data: [],
  });
  const [sharedEntitlementsState, setSharedEntitlementsState] = useState<
    ScopedAccessState<SharedEntitlementsDoc | null>
  >({
    scope: accessScope,
    data: null,
  });
  const [userEntitlementsState, setUserEntitlementsState] = useState<
    ScopedAccessState<UserEntitlementsDoc | null>
  >({
    scope: accessScope,
    data: null,
  });
  const [entitlementsVersion, setEntitlementsVersion] = useState<number>(0);
  const [loadingState, setLoadingState] = useState<{ scope: string; loading: boolean }>({
    scope: accessScope,
    loading: Boolean(accessScope),
  });

  const activeScopeRef = useRef<string>(accessScope);
  const isUnmountedRef = useRef<boolean>(false);

  useLayoutEffect(() => {
    isUnmountedRef.current = false;
    activeScopeRef.current = accessScope;
    return () => {
      activeScopeRef.current = '';
    };
  }, [accessScope]);

  useEffect(() => {
    isUnmountedRef.current = false;
    return () => {
      isUnmountedRef.current = true;
      activeScopeRef.current = '';
    };
  }, []);

  const rules = accessScope && rulesState.scope === accessScope ? rulesState.data : [];
  const freeOffers = accessScope && freeOffersState.scope === accessScope ? freeOffersState.data : [];
  const sharedEntitlements =
    accessScope && sharedEntitlementsState.scope === accessScope ? sharedEntitlementsState.data : null;
  const userEntitlements =
    accessScope && userEntitlementsState.scope === accessScope ? userEntitlementsState.data : null;

  const expectedProbeKey = !hasUserObject
    ? `missing-user:${authUid}`
    : `legacy:${legacyVerificationKey}`;

  const isWaitingForIdentityProbe =
    authState.ready &&
    Boolean(authUid) &&
    (!hasUserObject || (!targetUserUid && !hasImmediateLegacyMismatch)) &&
    (identityProbe.authUid !== authUid ||
      identityProbe.key !== expectedProbeKey ||
      identityProbe.status === 'loading' ||
      identityProbe.status === 'awaiting-user-data');

  const loading =
    !authState.ready ||
    isWaitingForIdentityProbe ||
    (Boolean(accessScope) && (loadingState.scope !== accessScope || loadingState.loading));

  useEffect(() => {
    const targetScope = accessScope;
    const targetAuthUid = authUid;

    if (!targetScope) {
      setRulesState({ scope: '', data: [] });
      setFreeOffersState({ scope: '', data: [] });
      setSharedEntitlementsState({ scope: '', data: null });
      setUserEntitlementsState({ scope: '', data: null });
      setLoadingState({ scope: '', loading: false });
      return;
    }

    let disposed = false;
    const isCallbackCurrent = () =>
      !disposed &&
      !isUnmountedRef.current &&
      activeScopeRef.current === targetScope &&
      (auth.currentUser?.uid || '') === targetAuthUid;

    setRulesState({ scope: targetScope, data: [] });
    setFreeOffersState({ scope: targetScope, data: [] });
    setSharedEntitlementsState({ scope: targetScope, data: null });
    setUserEntitlementsState({ scope: targetScope, data: null });
    setLoadingState({ scope: targetScope, loading: true });

    const ruleBuckets = new Map<string, ContentAccessRule[]>();
    const offerBuckets = new Map<string, FreeOfferRule[]>();

    const syncRules = () => {
      if (!isCallbackCurrent()) return;
      const merged = new Map<string, ContentAccessRule>();
      for (const bucket of ruleBuckets.values()) {
        for (const item of bucket) {
          merged.set(item.id, item);
        }
      }
      const nextRules = Array.from(merged.values());
      setRulesState((prev) => (isCallbackCurrent() ? { scope: targetScope, data: nextRules } : prev));
      setEntitlementsVersion((v) => (isCallbackCurrent() ? v + 1 : v));
      setLoadingState((prev) => (isCallbackCurrent() ? { scope: targetScope, loading: false } : prev));
    };

    const syncOffers = () => {
      if (!isCallbackCurrent()) return;
      const merged = new Map<string, FreeOfferRule>();
      for (const bucket of offerBuckets.values()) {
        for (const item of bucket) {
          merged.set(item.id, item);
        }
      }
      const nextOffers = Array.from(merged.values());
      setFreeOffersState((prev) => (isCallbackCurrent() ? { scope: targetScope, data: nextOffers } : prev));
      setEntitlementsVersion((v) => (isCallbackCurrent() ? v + 1 : v));
    };

    const unsubscribers: Array<() => void> = [];

    if (isAdminUser) {
      const qRules = query(collection(db, 'contentAccessRules'), where('isActive', '==', true));
      unsubscribers.push(
        onSnapshot(
          qRules,
          (snapshot) => {
            if (!isCallbackCurrent()) return;
            ruleBuckets.set(
              'admin',
              snapshot.docs.map((d) => ({ id: d.id, ...d.data() })) as ContentAccessRule[]
            );
            syncRules();
          },
          (error) => {
            if (!isCallbackCurrent()) return;
            console.error('Error fetching content access rules:', error);
            setLoadingState((prev) => (isCallbackCurrent() ? { scope: targetScope, loading: false } : prev));
          }
        )
      );

      const qOffers = query(collection(db, 'freeOfferRules'), where('isActive', '==', true));
      unsubscribers.push(
        onSnapshot(
          qOffers,
          (snapshot) => {
            if (!isCallbackCurrent()) return;
            offerBuckets.set(
              'admin',
              snapshot.docs.map((d) => ({ id: d.id, ...d.data() })) as FreeOfferRule[]
            );
            syncOffers();
          },
          (error) => {
            if (!isCallbackCurrent()) return;
            console.error('Error fetching free offer rules:', error);
          }
        )
      );
    } else {
      // Subscribe to materialized entitlements aligned with firestore.rules (covers child grants for parents too)
      unsubscribers.push(
        onSnapshot(
          doc(db, 'contentEntitlements', 'shared_grants'),
          (snap) => {
            if (!isCallbackCurrent()) return;
            const nextDoc = snap.exists() ? (snap.data() as SharedEntitlementsDoc) : null;
            setSharedEntitlementsState((prev) =>
              isCallbackCurrent() ? { scope: targetScope, data: nextDoc } : prev
            );
            setEntitlementsVersion((v) => (isCallbackCurrent() ? v + 1 : v));
          },
          (error) => {
            if (!isCallbackCurrent()) return;
            console.warn('contentEntitlements/shared_grants listener error:', error);
          }
        )
      );

      if (targetAuthUid) {
        unsubscribers.push(
          onSnapshot(
            doc(db, 'contentEntitlements', `user_${targetAuthUid}`),
            (snap) => {
              if (!isCallbackCurrent()) return;
              const nextDoc = snap.exists() ? (snap.data() as UserEntitlementsDoc) : null;
              setUserEntitlementsState((prev) =>
                isCallbackCurrent() ? { scope: targetScope, data: nextDoc } : prev
              );
              setEntitlementsVersion((v) => (isCallbackCurrent() ? v + 1 : v));
            },
            (error) => {
              if (!isCallbackCurrent()) return;
              console.warn(`contentEntitlements/user_${targetAuthUid} listener error:`, error);
            }
          )
        );
      }

      // Scoped queries aligned with Firestore Rules so no user can enumerate others' PII/emails
      const ruleQueries: Array<[string, ReturnType<typeof query>]> = [
        [
          'level_free',
          query(
            collection(db, 'contentAccessRules'),
            where('isActive', '==', true),
            where('type', '==', 'level_free')
          ),
        ],
      ];

      if (targetAuthUid) {
        ruleQueries.push([
          'userIds',
          query(
            collection(db, 'contentAccessRules'),
            where('isActive', '==', true),
            where('userIds', 'array-contains', targetAuthUid)
          ),
        ]);
      }

      if (authEmailVerified && authEmailLower) {
        ruleQueries.push([
          'userEmails',
          query(
            collection(db, 'contentAccessRules'),
            where('isActive', '==', true),
            where('userEmails', 'array-contains', authEmailLower)
          ),
        ]);
      }

      for (const [key, q] of ruleQueries) {
        unsubscribers.push(
          onSnapshot(
            q,
            (snapshot) => {
              if (!isCallbackCurrent()) return;
              ruleBuckets.set(
                key,
                snapshot.docs.map((d) => ({
                  id: d.id,
                  ...(d.data() as Record<string, any>),
                })) as ContentAccessRule[]
              );
              syncRules();
            },
            (error) => {
              if (!isCallbackCurrent()) return;
              console.warn(`Scoped contentAccessRules (${key}) listener error:`, error);
              setLoadingState((prev) => (isCallbackCurrent() ? { scope: targetScope, loading: false } : prev));
            }
          )
        );
      }

      const offerQueries: Array<[string, ReturnType<typeof query>]> = [
        [
          'level',
          query(
            collection(db, 'freeOfferRules'),
            where('isActive', '==', true),
            where('targetType', '==', 'level')
          ),
        ],
      ];

      if (targetAuthUid) {
        offerQueries.push([
          'studentIds',
          query(
            collection(db, 'freeOfferRules'),
            where('isActive', '==', true),
            where('studentIds', 'array-contains', targetAuthUid)
          ),
        ]);
        offerQueries.push([
          'parentIds',
          query(
            collection(db, 'freeOfferRules'),
            where('isActive', '==', true),
            where('parentIds', 'array-contains', targetAuthUid)
          ),
        ]);
      }

      if (targetGroup) {
        offerQueries.push([
          'groupName',
          query(
            collection(db, 'freeOfferRules'),
            where('isActive', '==', true),
            where('groupName', '==', targetGroup)
          ),
        ]);
      }

      for (const [key, q] of offerQueries) {
        unsubscribers.push(
          onSnapshot(
            q,
            (snapshot) => {
              if (!isCallbackCurrent()) return;
              offerBuckets.set(
                key,
                snapshot.docs.map((d) => ({
                  id: d.id,
                  ...(d.data() as Record<string, any>),
                })) as FreeOfferRule[]
              );
              syncOffers();
            },
            (error) => {
              if (!isCallbackCurrent()) return;
              console.warn(`Scoped freeOfferRules (${key}) listener error:`, error);
            }
          )
        );
      }
    }

    return () => {
      disposed = true;
      for (const unsub of unsubscribers) {
        unsub();
      }
    };
  }, [accessScope, authUid, authEmailVerified, authEmailLower, isAdminUser, targetGroup]);

  const isRuleActive = (rule: { isActive: boolean; startDate: string; endDate: string }): boolean => {
    if (!rule.isActive) return false;
    const now = Date.now();
    const start = new Date(rule.startDate).getTime();
    const end = new Date(rule.endDate).getTime();
    return Number.isFinite(start) && Number.isFinite(end) && now >= start && now <= end;
  };

  const isWindowActive = (w?: TimeWindowGrant | null): boolean => {
    if (!w || typeof w.startMs !== 'number' || typeof w.endMs !== 'number' || w.endMs <= 0) {
      return false;
    }
    const now = Date.now();
    return now >= w.startMs && now <= w.endMs;
  };

  const isMapLevelGranted = (m?: Record<string, TimeWindowGrant> | null, targetLevel?: string): boolean => {
    if (!m) return false;
    if (isWindowActive(m.all)) return true;
    if (targetLevel && isWindowActive(m[targetLevel])) return true;
    return false;
  };

  const isChildGrantActiveForView = (grant?: ChildScopedGrant | null): boolean => {
    if (!isWindowActive(grant) || !grant?.childId) return false;
    const isSpecificChildView =
      Boolean(userData?.uid) &&
      Boolean(authUid) &&
      String(userData.uid) !== String(authUid) &&
      userData?.userType !== 'parent';
    if (!isSpecificChildView) {
      return true;
    }
    if (String(grant.childId) === String(userData.uid)) {
      return (
        (!grant.reqChildLevel || String(userData.level || '') === String(grant.reqChildLevel)) &&
        (!grant.reqChildGroup || String(userData.group || '') === String(grant.reqChildGroup))
      );
    }
    // Same level/group as an active shared child rule still applies cleanly to sibling views when reqChild* matches
    if (grant.reqChildLevel && String(userData.level || '') === String(grant.reqChildLevel)) return true;
    if (grant.reqChildGroup && String(userData.group || '') === String(grant.reqChildGroup)) return true;
    return false;
  };

  const doesFreeOfferMatchUser = (rule: FreeOfferRule, targetLevelCheck?: string): boolean => {
    if (!isContextReady || !isRuleActive(rule)) return false;
    const role = userData.userType || 'student';
    if (role === 'admin' || role === 'teacher') return true;

    const userId = userData.uid || userData.id || '';
    const parentId = userData.parentId || '';
    const userEmail = (userData.email || '').toLowerCase();
    const parentEmail = (userData.parentEmail || '').toLowerCase();
    const userGroup = userData.group || '';

    let matchesTarget = false;
    if (rule.targetType === 'level') {
      matchesTarget = !rule.level || rule.level === 'all' || (Boolean(userData.level) && rule.level === userData.level);
    } else if (rule.targetType === 'student') {
      const emailsLower = (rule.studentEmails || []).map(e => (e || '').toLowerCase());
      matchesTarget = Boolean((userId && rule.studentIds?.includes(userId)) || (userEmail && emailsLower.includes(userEmail)));
    } else if (rule.targetType === 'parent') {
      const emailsLower = (rule.parentEmails || []).map(e => (e || '').toLowerCase());
      matchesTarget = Boolean(
        (parentId && rule.parentIds?.includes(parentId)) ||
        (userId && rule.parentIds?.includes(userId)) ||
        (parentEmail && emailsLower.includes(parentEmail)) ||
        (userEmail && emailsLower.includes(userEmail))
      );
    } else if (rule.targetType === 'group') {
      matchesTarget = Boolean(userGroup && (rule.groupId === userGroup || rule.groupName === userGroup));
    }

    if (!matchesTarget) return false;

    if (targetLevelCheck) {
      if (rule.targetLevel && rule.targetLevel !== 'all' && rule.targetLevel !== targetLevelCheck) {
        return false;
      }
    }

    return true;
  };

  // Find user's active free offers
  const userActiveFreeOffers = isContextReady
    ? freeOffers.filter((rule) => doesFreeOfferMatchUser(rule))
    : [];

  /**
   * Checks whether an active free rule/offer (outside subscriptionStatus) unlocks paid content of `lvl`
   * consistently with Firestore Rules `contentEntitlements`.
   */
  const hasEntitlementGrant = (lvl?: string): boolean => {
    if (!isContextReady) return false;
    const role = userData.userType || 'student';
    if (role === 'admin' || role === 'teacher') return true;

    const targetCheck = lvl ? String(lvl) : userData.level ? String(userData.level) : undefined;
    if (freeOffers.some((rule) => doesFreeOfferMatchUser(rule, targetCheck))) {
      return true;
    }

    const matchesLevelFree = rules.some((rule) => {
      if (rule.type !== 'level_free' || !isRuleActive(rule)) return false;
      const matchesStudent = !rule.level || rule.level === 'all' || (Boolean(userData.level) && rule.level === userData.level);
      const matchesContent =
        !targetCheck || !rule.targetLevel || rule.targetLevel === 'all' || rule.targetLevel === targetCheck;
      return matchesStudent && matchesContent;
    });
    if (matchesLevelFree) return true;

    const userId = userData.uid || userData.id || '';
    const parentId = userData.parentId || '';
    const userEmail = (userData.email || '').toLowerCase();
    const parentEmail = (userData.parentEmail || '').toLowerCase();

    const matchesDirectRule = rules.some((rule) => {
      if (!isRuleActive(rule)) return false;
      if (rule.type !== 'user_free' && rule.type !== 'parent_free') return false;
      const ruleEmailsLower = (rule.userEmails || []).map((e) => (e || '').toLowerCase());
      const matchesUser =
        (userId && rule.userIds?.includes(userId)) ||
        (parentId && rule.userIds?.includes(parentId)) ||
        (userEmail && ruleEmailsLower.includes(userEmail)) ||
        (parentEmail && ruleEmailsLower.includes(parentEmail));
      const matchesContent =
        !targetCheck || !rule.targetLevel || rule.targetLevel === 'all' || rule.targetLevel === targetCheck;
      return Boolean(matchesUser && matchesContent);
    });
    if (matchesDirectRule) return true;

    // Check materialized contentEntitlements (matching firestore.rules hasActiveContentEntitlement)
    if (sharedEntitlements) {
      if (isMapLevelGranted(sharedEntitlements.anyToLevel, targetCheck)) return true;
      const myLvl = String(userData.level || '').trim();
      const myGrp = String(userData.group || '').trim();
      if (myLvl && isMapLevelGranted(sharedEntitlements.byStudentLevel?.[myLvl], targetCheck)) return true;
      if (myGrp && isMapLevelGranted(sharedEntitlements.byGroup?.[myGrp], targetCheck)) return true;
    }

    if (userEntitlements) {
      if (isMapLevelGranted(userEntitlements.levels, targetCheck)) return true;

      const isParentOrChildContext =
        role === 'parent' || Boolean(parentId && authUid && parentId === authUid);
      if (isParentOrChildContext && userEntitlements.childSharedGrants) {
        if (isChildGrantActiveForView(userEntitlements.childSharedGrants.all)) return true;
        if (targetCheck && isChildGrantActiveForView(userEntitlements.childSharedGrants[targetCheck])) return true;
      }
    }

    return false;
  };

  const hasSubscribedScopeForLevel = (lvl: string): boolean => {
    if (!isContextReady || !lvl) return false;
    const role = userData.userType || 'student';
    if (role !== 'parent') {
      return userData.subscriptionStatus === 'active' && String(userData.level || '') === String(lvl);
    }
    return Boolean(userEntitlements?.childSubscribedLevels?.[String(lvl)]);
  };

  /**
   * Checks whether the user can browse/select a specific level.
   */
  const isLevelAccessible = (lvl: string): boolean => {
    if (!isContextReady) return false;
    const role = userData.userType || 'student';

    // Admins and teachers can browse all levels
    if (role === 'admin' || role === 'teacher') return true;

    if (hasEntitlementGrant(lvl)) return true;
    if (hasSubscribedScopeForLevel(lvl)) return true;

    return false;
  };

  /**
   * Checks whether the user has permission to open/view content of a specific level.
   */
  const hasAccess = (itemLevel: string, isItemFree?: boolean): boolean => {
    if (!isContextReady) return false;
    const role = userData.userType || 'student';

    // Admins and teachers have absolute access
    if (role === 'admin' || role === 'teacher') return true;

    // If item itself is free, anyone can view it
    if (isItemFree) return true;

    if (hasEntitlementGrant(itemLevel)) return true;
    if (hasSubscribedScopeForLevel(itemLevel)) return true;

    return false;
  };

  return {
    rules,
    freeOffers,
    userActiveFreeOffers,
    hasStudentFreeAccess: isContextReady
      ? hasEntitlementGrant(userData?.level ? String(userData.level) : undefined)
      : false,
    entitlementsVersion,
    loading,
    isLevelAccessible,
    hasEntitlementGrant,
    hasAccess
  };
}
