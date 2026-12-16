import { useState, useEffect, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { auth, db } from '@/src/lib/firebase';
import { onAuthStateChanged, User } from 'firebase/auth';
import { doc, getDoc, getDocFromServer } from 'firebase/firestore';
import { AppRole, isBootstrappedAdminUser, resolveUserRole, syncCustomClaimsSilently } from '@/src/lib/authRole';
import {
  clearOtherUserCaches,
  isOfflineBrowserError,
  readCachedUserProfile,
  writeCachedUserProfile,
} from '@/src/lib/mobileAuthBridge';

// UI Components for roles
import StudentOverview from '@/src/components/dashboard/StudentOverview';
import ParentOverview from '@/src/components/dashboard/ParentOverview';
import TeacherOverview from '@/src/components/dashboard/TeacherOverview';
import AdminOverview from '@/src/components/dashboard/AdminOverview';

export default function Dashboard() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [user, setUser] = useState<User | null>(null);
  const [userData, setUserData] = useState<any>(null);
  const [role, setRole] = useState<AppRole>('student');
  const [offlineNoCache, setOfflineNoCache] = useState(false);
  const lastUidRef = useRef<string | null>(null);
  const activeTab = searchParams.get('tab') || 'overview';

  useEffect(() => {
    let disposed = false;

    const loadUserSession = async (authUser: User) => {
      if (disposed) return;

      if (lastUidRef.current && lastUidRef.current !== authUser.uid) {
        setUserData(null);
        setRole('student');
      }
      lastUidRef.current = authUser.uid;
      setUser(authUser);
      setOfflineNoCache(false);
      clearOtherUserCaches(authUser.uid);

      // Load only this UID's cached profile for immediate offline rendering
      const cachedProfile = readCachedUserProfile(authUser.uid);
      if (cachedProfile) {
        setUserData(cachedProfile);
        const cachedRole = await resolveUserRole(authUser, cachedProfile);
        if (!disposed) setRole(cachedRole);
      }

      await syncCustomClaimsSilently(authUser);

      try {
        const userDocRef = doc(db, 'users', authUser.uid);
        let snap = await getDoc(userDocRef);
        const isAdminBootstrap = isBootstrappedAdminUser(authUser);

        // If cache says missing while online, verify once directly against server before redirecting
        if (Boolean(snap.metadata?.fromCache) && !snap.exists() && navigator.onLine !== false) {
          try {
            snap = await getDocFromServer(userDocRef);
          } catch (serverErr) {
            if (isOfflineBrowserError(serverErr)) {
              if (!cachedProfile && !isAdminBootstrap && !disposed) {
                setOfflineNoCache(true);
              }
              return;
            }
            throw serverErr;
          }
        }

        const snapExists = snap.exists();
        const snapData = snap.data();
        const isFromCacheOnly = Boolean(snap.metadata?.fromCache);

        if (!snapExists && !isAdminBootstrap) {
          if (isFromCacheOnly || navigator.onLine === false) {
            if (!cachedProfile && !disposed) {
              setOfflineNoCache(true);
            }
            return;
          }
          const tokenRole = await resolveUserRole(authUser, null);
          if (tokenRole !== 'admin') {
            navigate('/auth?complete=google#register', { replace: true });
            return;
          }
        }

        if (snapExists && snapData) {
          const resolvedRole = await resolveUserRole(authUser, snapData);
          if (!disposed) {
            setUserData(snapData);
            setRole(resolvedRole);
            setOfflineNoCache(false);
          }
          writeCachedUserProfile(authUser.uid, snapData);
        } else {
          const resolvedRole = await resolveUserRole(authUser, cachedProfile);
          if (!disposed) {
            setRole(resolvedRole);
            if (!cachedProfile && resolvedRole !== 'admin') {
              setOfflineNoCache(true);
            }
          }
        }
      } catch (error) {
        console.warn('Could not load user data from Firestore (offline or slow):', error);
        if (cachedProfile) {
          const cachedRole = await resolveUserRole(authUser, cachedProfile);
          if (!disposed) {
            setUserData(cachedProfile);
            setRole(cachedRole);
          }
        } else {
          const fallbackRole = await resolveUserRole(authUser, null);
          if (!disposed) {
            setRole(fallbackRole);
            if (fallbackRole !== 'admin' && isOfflineBrowserError(error)) {
              setOfflineNoCache(true);
            }
          }
        }
      }
    };

    const handleReconnect = () => {
      const current = auth.currentUser;
      if (current) {
        void loadUserSession(current);
      }
    };

    window.addEventListener('online', handleReconnect);
    window.addEventListener('masar:network-online', handleReconnect);

    const unsubscribe = onAuthStateChanged(auth, async (authUser) => {
      if (authUser) {
        await loadUserSession(authUser);
      } else {
        lastUidRef.current = null;
        setUser(null);
        setUserData(null);
        setRole('student');
        setOfflineNoCache(false);
      }
    });

    return () => {
      disposed = true;
      window.removeEventListener('online', handleReconnect);
      window.removeEventListener('masar:network-online', handleReconnect);
      unsubscribe();
    };
  }, [navigate]);

  const renderActiveView = () => {
    if (!user) return null;
    if (!userData && role !== 'admin') {
      if (offlineNoCache) {
        return (
          <div className="mx-auto max-w-md rounded-2xl border border-amber-200 bg-amber-50 p-6 text-center font-Tajawal text-amber-900">
            <p className="text-base font-black">تعذّر تحميل بيانات حسابك بسبب انقطاع الإنترنت</p>
            <p className="mt-2 text-xs font-medium leading-relaxed">
              تبقى جلستك محفوظة بأمان. سيتم تحديث لوحة التحكم تلقائياً فور عودة الاتصال.
            </p>
            <button
              type="button"
              onClick={() => window.dispatchEvent(new Event('masar:network-online'))}
              className="mt-4 rounded-xl bg-blue-brand px-5 py-2.5 text-xs font-bold text-white"
            >
              إعادة المحاولة الآن
            </button>
          </div>
        );
      }
      return null;
    }

    const currentInfo = userData || {
      firstName: 'المشرف',
      lastName: 'العام',
      email: user.email,
      userType: 'admin',
    };

    switch (role) {
      case 'student':
        return <StudentOverview activeTab={activeTab} userData={currentInfo} user={user} />;
      case 'parent':
        return <ParentOverview activeTab={activeTab} userData={currentInfo} user={user} />;
      case 'teacher':
        return <TeacherOverview activeTab={activeTab} userData={currentInfo} user={user} />;
      case 'admin':
        return <AdminOverview activeTab={activeTab} userData={currentInfo} user={user} />;
      default:
        return <div>Role not recognized</div>;
    }
  };

  return (
    <div className="p-7 lg:p-10">{renderActiveView()}</div>
  );
}
