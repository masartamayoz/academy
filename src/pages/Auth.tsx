import React, { useState, useEffect, useRef } from 'react';
import { useNavigate, useLocation, Link } from 'react-router-dom';
import { auth, db, functions } from '@/src/lib/firebase';
import {
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signInWithPopup,
  GoogleAuthProvider,
  sendPasswordResetEmail,
  onAuthStateChanged,
  signInWithCustomToken,
  updateProfile,
  deleteUser,
} from 'firebase/auth';
import { doc, getDoc, getDocFromServer, setDoc, serverTimestamp } from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import { isBootstrappedAdminUser, syncCustomClaimsSilently } from '@/src/lib/authRole';
import { isInternalAuthEmailAddress, normalizePhoneClient } from '@/src/lib/phoneUtils';
import {
  authenticateWithPhoneAndPassword,
  findAccountUniquenessConflicts,
  isCloudFunctionUnavailableError,
} from '@/src/lib/phoneAuth';
import {
  clearOtherUserCaches,
  clearPendingGoogleUser,
  executeGoogleSignInWithBridge,
  isOfflineBrowserError,
  readCachedUserProfile,
  SESSION_PENDING_GOOGLE_KEY,
  signOutSession,
} from '@/src/lib/mobileAuthBridge';
import {
  Video,
  FileText,
  ShieldCheck,
  ShieldAlert,
  ArrowRight,
  LogIn,
  UserPlus,
  Eye,
  EyeOff,
  Loader2,
  GraduationCap,
  Users2,
  XCircle,
  CheckCircle2,
  KeyRound,
  PhoneCall,
} from 'lucide-react';
import { motion } from 'motion/react';
import { cn } from '@/src/lib/utils';
import BrandLogo from '@/src/components/common/BrandLogo';
import { TUNISIAN_GOVERNORATES } from '@/src/constants';
import PhoneInputWithCountry from '@/src/components/common/PhoneInputWithCountry';
import { Country, DEFAULT_COUNTRY } from '@/src/constants/countries';

const AUTH_INPUT_SURFACE =
  'w-full rounded-xl border-1.5 border-gray-200 bg-gray-50 p-2.5 text-[0.9rem] font-medium text-slate-900 placeholder:text-slate-400 placeholder:font-normal caret-blue-brand selection:bg-blue-light/20 selection:text-blue-dark outline-none transition-colors focus:border-blue-light focus:bg-white focus:ring-4 focus:ring-blue-500/10';

function validateClientPassword(pwd: string, canonicalPhone: string): string | null {
  if (pwd.length < 6) {
    return 'كلمة المرور يجب أن تكون 6 أحرف على الأقل.';
  }
  if (pwd.length > 128) {
    return 'كلمة المرور طويلة جداً.';
  }
  if (/^(.)\1+$/.test(pwd)) {
    return 'كلمة المرور ضعيفة جداً، يرجى اختيار كلمة مرور أقوى.';
  }
  const phoneDigits = canonicalPhone.replace(/[^\d]/g, '');
  const localDigits =
    phoneDigits.startsWith('216') && phoneDigits.length === 11 ? phoneDigits.slice(3) : '';
  if ((phoneDigits && pwd === phoneDigits) || (localDigits && pwd === localDigits)) {
    return 'لا يمكن استخدام رقم الهاتف ككلمة مرور.';
  }
  return null;
}

type AuthMode = 'login' | 'register';
type UserRole = 'student' | 'parent';

export default function Auth() {
  const navigate = useNavigate();
  const location = useLocation();
  const [mode, setMode] = useState<AuthMode>('login');
  const [loginCredential, setLoginCredential] = useState('');
  const [loginCountry, setLoginCountry] = useState<Country>(DEFAULT_COUNTRY);
  const [selectedCountry, setSelectedCountry] = useState<Country>(DEFAULT_COUNTRY);
  const [nationalPhone, setNationalPhone] = useState('');
  const [parentFirstName, setParentFirstName] = useState('');
  const [parentLastName, setParentLastName] = useState('');
  const [isForgotMode, setIsForgotMode] = useState(false);
  const [forgotEmail, setForgotEmail] = useState('');
  const [forgotSuccess, setForgotSuccess] = useState('');
  const [role, setRole] = useState<UserRole>('student');
  const [level, setLevel] = useState('7');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  // Google pending registration states
  const [isGooglePending, setIsGooglePending] = useState(false);
  const [googleUserEmail, setGoogleUserEmail] = useState('');
  const [googleUserPhoto, setGoogleUserPhoto] = useState('');

  // Form Fields
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [phone, setPhone] = useState('');
  const [birthDate, setBirthDate] = useState('');
  const [wilaya, setWilaya] = useState('');

  // Legacy short-password upgrade prompt (progressive transition without OTP)
  const [legacyUpgradeMode, setLegacyUpgradeMode] = useState(false);
  const [newLegacyPassword, setNewLegacyPassword] = useState('');
  const registrationInFlightRef = useRef(false);

  const isPhoneNumberInput = (input: string) => {
    const numericOnly = input.replace(/[^\d]/g, '');
    return !input.includes('@') && numericOnly.length >= 8;
  };

  const switchAuthMode = (newMode: AuthMode) => {
    setIsGooglePending(false);
    setLegacyUpgradeMode(false);
    setMode(newMode);
    setSelectedCountry(DEFAULT_COUNTRY);
    setLoginCountry(DEFAULT_COUNTRY);
    setLoginCredential('');
    setNationalPhone('');
    setPhone('');
    setParentFirstName('');
    setParentLastName('');
    setError('');
  };

  const handleCancelGoogleCompletion = async () => {
    try {
      await signOutSession(auth);
    } catch (e) {
      console.warn('Sign out error:', e);
    }
    setIsGooglePending(false);
    setGoogleUserEmail('');
    setGoogleUserPhoto('');
    setEmail('');
    setFirstName('');
    setLastName('');
    setNationalPhone('');
    setPhone('');
    setParentFirstName('');
    setParentLastName('');
    setError('');
    setMode('login');
  };

  useEffect(() => {
    if (location.hash === '#register') {
      setMode('register');
    } else {
      setMode('login');
    }
    setSelectedCountry(DEFAULT_COUNTRY);
    setLoginCountry(DEFAULT_COUNTRY);
    setLoginCredential('');
    setNationalPhone('');
    setPhone('');
    setParentFirstName('');
    setParentLastName('');

    let disposed = false;

    const resolveAuthenticatedUser = async (authUser: import('firebase/auth').User) => {
      if (disposed || legacyUpgradeMode || registrationInFlightRef.current) return;
      clearOtherUserCaches(authUser.uid);

      const isAdminEmail = isBootstrappedAdminUser(authUser);
      const cachedProfile = readCachedUserProfile(authUser.uid);

      try {
        const userDocRef = doc(db, 'users', authUser.uid);
        let snap = await getDoc(userDocRef);

        if (Boolean(snap.metadata?.fromCache) && !snap.exists() && navigator.onLine !== false) {
          try {
            snap = await getDocFromServer(userDocRef);
          } catch (serverErr) {
            if (isOfflineBrowserError(serverErr)) {
              if ((cachedProfile?.userType || isAdminEmail) && !disposed) {
                clearPendingGoogleUser();
                setIsGooglePending(false);
                navigate('/dashboard');
              }
              return;
            }
            throw serverErr;
          }
        }

        const snapExists = snap.exists();
        const isFromCacheOnly = Boolean(snap.metadata?.fromCache);

        if (snapExists && (snap.data()?.userType || isAdminEmail)) {
          await syncCustomClaimsSilently(authUser);
          clearPendingGoogleUser();
          if (!disposed) {
            setIsGooglePending(false);
            navigate('/dashboard');
          }
        } else if (isFromCacheOnly || navigator.onLine === false) {
          if ((cachedProfile?.userType || isAdminEmail) && !disposed) {
            clearPendingGoogleUser();
            setIsGooglePending(false);
            navigate('/dashboard');
          }
        } else if (!disposed) {
          // Authenticated (e.g. via Google) without completed Firestore profile
          setIsGooglePending(true);
          setGoogleUserEmail(authUser.email || '');
          setGoogleUserPhoto(authUser.photoURL || '');
          setEmail(authUser.email || '');
          const parts = (authUser.displayName || '').trim().split(' ');
          if (parts[0]) setFirstName((prev) => prev || parts[0]);
          if (parts.length > 1) setLastName((prev) => prev || parts.slice(1).join(' '));
          setSelectedCountry(DEFAULT_COUNTRY);
          setMode('register');
          localStorage.setItem(
            SESSION_PENDING_GOOGLE_KEY,
            JSON.stringify({
              uid: authUser.uid,
              email: authUser.email,
              displayName: authUser.displayName,
              photoURL: authUser.photoURL,
              parts,
            })
          );
        }
      } catch (e) {
        console.warn('Error checking user status on load:', e);
        if ((cachedProfile?.userType || isAdminEmail) && !disposed) {
          clearPendingGoogleUser();
          setIsGooglePending(false);
          navigate('/dashboard');
        }
      }
    };

    const handleReconnect = () => {
      if (auth.currentUser) {
        void resolveAuthenticatedUser(auth.currentUser);
      }
    };

    window.addEventListener('online', handleReconnect);
    window.addEventListener('masar:network-online', handleReconnect);

    const unsubscribe = onAuthStateChanged(auth, async (authUser) => {
      if (legacyUpgradeMode || registrationInFlightRef.current) return;

      if (authUser) {
        await resolveAuthenticatedUser(authUser);
      } else {
        const pending = localStorage.getItem(SESSION_PENDING_GOOGLE_KEY);
        if (pending) {
          try {
            const data = JSON.parse(pending);
            setIsGooglePending(true);
            setGoogleUserEmail(data.email || '');
            setGoogleUserPhoto(data.photoURL || '');
            setEmail(data.email || '');
            if (data.parts?.[0]) setFirstName(data.parts[0]);
            if (data.parts?.length > 1) setLastName(data.parts.slice(1).join(' '));
            setMode('register');
            setSelectedCountry(DEFAULT_COUNTRY);
          } catch {
            clearPendingGoogleUser();
            setIsGooglePending(false);
          }
        } else {
          setIsGooglePending(false);
        }
      }
    });

    return () => {
      disposed = true;
      window.removeEventListener('online', handleReconnect);
      window.removeEventListener('masar:network-online', handleReconnect);
      unsubscribe();
    };
  }, [location.hash, navigate, legacyUpgradeMode]);

  const mapCallableOrAuthError = (err: any) => {
    const code = String(err?.code || '');
    const msg = String(err?.message || '');

    if (code === 'phone-auth/invalid-credentials') {
      return 'رقم الهاتف أو كلمة المرور غير صحيحة. إذا كان حسابك مرتبطاً ببريد إلكتروني شخصي، يمكنك الدخول به مباشرة.';
    }
    if (code === 'phone-auth/server-unavailable') {
      return 'تعذّر تسجيل الدخول برقم الهاتف لهذا الحساب حالياً. إذا كان حسابك مرتبطاً ببريد إلكتروني، يرجى تسجيل الدخول بالبريد الإلكتروني أو بحساب Google، أو التحقق من صحة رقم الهاتف وكلمة المرور.';
    }
    if (code === 'phone-auth/invalid-phone' || code === 'phone-auth/disabled') {
      return msg || 'يرجى التحقق من رقم الهاتف المدخل.';
    }
    if (code === 'auth/user-disabled') {
      return 'تم تعطيل هذا الحساب. يرجى التواصل مع إدارة الأكاديمية.';
    }
    if (isCloudFunctionUnavailableError(err)) {
      return 'تعذّر إتمام الطلب في الخادم حالياً. يرجى المحاولة مرة أخرى.';
    }
    if (code.includes('resource-exhausted')) {
      return msg || 'تم تجاوز عدد المحاولات المسموح به. يرجى المحاولة لاحقاً.';
    }
    if (code.includes('already-exists')) {
      return msg || 'رقم الهاتف أو البريد الإلكتروني مسجّل مسبقاً في المنصة.';
    }
    if (code.includes('unauthenticated')) {
      return 'رقم الهاتف أو كلمة المرور غير صحيحة';
    }
    if (code.includes('invalid-argument')) {
      return msg || 'يرجى التحقق من صحة البيانات المدخلة.';
    }
    if (code.includes('permission-denied')) {
      return 'تعذّر حفظ بيانات الحساب بسبب قيود صلاحيات قاعدة البيانات الحالية. يرجى التواصل مع الإدارة.';
    }

    switch (code) {
      case 'auth/invalid-login-credentials':
      case 'auth/invalid-credential':
        return 'البريد أو كلمة المرور غير صحيحة';
      case 'auth/user-not-found':
        return 'لا يوجد حساب بهذا البريد';
      case 'auth/wrong-password':
        return 'كلمة المرور غير صحيحة';
      case 'auth/email-already-in-use':
        return 'هذا البريد الإلكتروني مسجّل مسبقاً لحساب آخر. يجب استعمال بريد إلكتروني واحد لكل حساب، يرجى تسجيل الدخول أو استخدام بريد إلكتروني آخر.';
      case 'auth/weak-password':
        return 'كلمة المرور ضعيفة — 6 أحرف على الأقل';
      case 'auth/invalid-email':
        return 'صيغة البريد غير صحيحة';
      case 'auth/network-request-failed':
        return `فشل الاتصال بخوادم Firebase (${navigator.onLine ? 'المتصفح متصل بالإنترنت' : 'لا يوجد اتصال'}). يرجى المحاولة لاحقاً.`;
      case 'auth/unauthorized-domain':
        return `النطاق ${window.location.hostname} غير مصرح به في Firebase.`;
      case 'auth/too-many-requests':
        return 'محاولات كثيرة خاطئة — يرجى المحاولة لاحقاً';
      case 'auth/popup-blocked':
        return 'تم حظر النافذة المنبثقة — يرجى السماح بالنوافذ المنبثقة للموقع';
      default:
        return msg && !msg.toLowerCase().includes('internal')
          ? msg
          : `حدث خطأ غير متوقع (${code || 'unknown'}) — حاول مرة أخرى`;
    }
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError('');
    try {
      const credential = loginCredential.trim();
      if (!credential) {
        setError('يرجى إدخال رقم الهاتف أو البريد الإلكتروني');
        setLoading(false);
        return;
      }
      if (!password) {
        setError('يرجى إدخال كلمة المرور');
        setLoading(false);
        return;
      }

      const isEmailInput =
        credential.includes('@') || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(credential);

      if (isEmailInput) {
        const cred = await signInWithEmailAndPassword(auth, credential, password);
        clearOtherUserCaches(cred.user.uid);
        await syncCustomClaimsSilently(cred.user);
        clearPendingGoogleUser();
        navigate('/dashboard');
      } else {
        const cleanDigits = credential.replace(/[^\d]/g, '');
        if (cleanDigits.length < 8) {
          setError('يرجى إدخال رقم هاتف صحيح (8 أرقام على الأقل) أو بريد إلكتروني');
          setLoading(false);
          return;
        }

        const result = await authenticateWithPhoneAndPassword({
          auth,
          db,
          functions,
          phone: credential,
          countryDialCode: loginCountry.dialCode,
          password,
          onRequiresPasswordUpgrade: () => setLegacyUpgradeMode(true),
        });

        clearOtherUserCaches(result.user.uid);
        await syncCustomClaimsSilently(result.user);
        clearPendingGoogleUser();

        if (!result.requiresPasswordUpgrade) {
          navigate('/dashboard');
        }
      }
    } catch (err: any) {
      const errCode = String(err?.code || '').toLowerCase();
      const isExpectedAuthRejection =
        errCode === 'phone-auth/invalid-credentials' ||
        errCode === 'phone-auth/invalid-phone' ||
        errCode === 'phone-auth/server-unavailable' ||
        errCode === 'auth/invalid-credential' ||
        errCode === 'auth/invalid-login-credentials' ||
        errCode === 'auth/wrong-password' ||
        errCode === 'auth/user-not-found' ||
        errCode === 'auth/too-many-requests';
      if (isExpectedAuthRejection) {
        console.warn('Login rejected:', errCode || err?.message);
      } else {
        console.error('Login Error:', err);
      }
      setError(mapCallableOrAuthError(err));
    } finally {
      setLoading(false);
    }
  };

  const handleUpgradeLegacyPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newLegacyPassword || newLegacyPassword.length < 6) {
      setError('كلمة المرور الجديدة يجب أن تكون 6 أحرف على الأقل');
      return;
    }
    setLoading(true);
    setError('');
    try {
      const upgradeFn = httpsCallable<
        { currentPassword: string; newPassword: string },
        { success: boolean }
      >(functions, 'upgradeLegacyPassword');
      await upgradeFn({
        currentPassword: password,
        newPassword: newLegacyPassword,
      });
      setLegacyUpgradeMode(false);
      navigate('/dashboard');
    } catch (err: any) {
      setError(mapCallableOrAuthError(err));
    } finally {
      setLoading(false);
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading || registrationInFlightRef.current) return;
    const pending = isGooglePending || !!auth.currentUser;

    const cleanFirst = firstName.trim();
    const cleanLast = lastName.trim();
    const cleanWilaya = wilaya.trim();

    if (!cleanFirst || !cleanLast || !nationalPhone || (!password && !pending)) {
      setError('يرجى إكمال الاسم واللقب ورقم الهاتف وكلمة المرور');
      return;
    }

    if (cleanFirst.length > 100 || cleanLast.length > 100) {
      setError('الاسم واللقب يجب أن لا يتجاوزا 100 حرف.');
      return;
    }

    const trimmedOptionalEmail = email.trim();
    if (trimmedOptionalEmail) {
      if (isPhoneNumberInput(trimmedOptionalEmail)) {
        setError('يرجى كتابة البريد الإلكتروني فقط في خانة البريد (أو تركها فارغة).');
        return;
      }
      const emailLooksValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedOptionalEmail);
      if (
        !emailLooksValid ||
        trimmedOptionalEmail.length > 200 ||
        isInternalAuthEmailAddress(trimmedOptionalEmail)
      ) {
        setError('صيغة البريد الإلكتروني غير صالحة.');
        return;
      }
    }

    const cleanDigits = nationalPhone.replace(/[^\d]/g, '');
    if (cleanDigits.length < 8) {
      setError('يرجى إدخال رقم هاتف صحيح (8 أرقام على الأقل).');
      return;
    }

    const formattedPhone = phone.startsWith('+')
      ? phone
      : `${selectedCountry.dialCode}${cleanDigits}`;
    const canonicalPhone = normalizePhoneClient(formattedPhone, selectedCountry.dialCode);
    if (!canonicalPhone) {
      setError('يرجى إدخال رقم هاتف صحيح.');
      return;
    }

    if (!pending) {
      const pwdErr = validateClientPassword(password, canonicalPhone);
      if (pwdErr) {
        setError(pwdErr);
        return;
      }
    }

    if (role === 'student') {
      if (!level || !birthDate || !cleanWilaya) {
        setError('يرجى تحديد المستوى الدراسي وتاريخ الميلاد والولاية.');
        return;
      }
    } else if (!cleanWilaya) {
      setError('يرجى اختيار الولاية.');
      return;
    }

    setLoading(true);
    setError('');
    registrationInFlightRef.current = true;
    try {
      const safeRole: UserRole = role === 'parent' ? 'parent' : 'student';
      const parentFirst = safeRole === 'student' ? parentFirstName.trim() : '';
      const parentLast = safeRole === 'student' ? parentLastName.trim() : '';
      const parentFullName =
        parentFirst || parentLast ? `${parentFirst} ${parentLast}`.trim() : '';
      const displayName = `${cleanFirst} ${cleanLast}`;

      if (pending && auth.currentUser) {
        const currentAuthUser = auth.currentUser;
        try {
          const completeGoogleFn = httpsCallable<Record<string, unknown>, { success: boolean }>(
            functions,
            'claimPhoneAndCompleteGoogleProfile'
          );
          await completeGoogleFn({
            firstName: cleanFirst,
            lastName: cleanLast,
            phone: canonicalPhone,
            countryDialCode: selectedCountry.dialCode,
            userType: safeRole,
            level: safeRole === 'student' ? level : '',
            birthDate: safeRole === 'student' ? birthDate : '',
            wilaya: cleanWilaya,
            parentFirstName: parentFirst,
            parentLastName: parentLast,
          });
        } catch (fnErr: any) {
          if (!isCloudFunctionUnavailableError(fnErr)) {
            throw fnErr;
          }
          console.warn('claimPhoneAndCompleteGoogleProfile unavailable, using Firestore fallback:', fnErr);
          const userDocRef = doc(db, 'users', currentAuthUser.uid);
          const existingSnap = await getDoc(userDocRef);
          if (existingSnap.exists() && !existingSnap.data()?.userType) {
            setError(
              'تعذّر إكمال هذا الحساب دون خدمة الخادم السحابية. يرجى التواصل مع الإدارة.'
            );
            return;
          }
          const resolvedEmail = (currentAuthUser.email || trimmedOptionalEmail || '').trim();
          if (!resolvedEmail || resolvedEmail.length < 3 || resolvedEmail.length > 200) {
            setError('تعذّر التحقق من البريد الإلكتروني المرتبط بحساب Google.');
            return;
          }
          if (!existingSnap.exists()) {
            const conflicts = await findAccountUniquenessConflicts({
              db,
              phone: canonicalPhone,
              countryDialCode: selectedCountry.dialCode,
              email: resolvedEmail,
              excludeUid: currentAuthUser.uid,
            });
            if (conflicts.errorMessage) {
              setError(conflicts.errorMessage);
              return;
            }
            await currentAuthUser.getIdToken(true);
            await setDoc(userDocRef, {
              uid: currentAuthUser.uid,
              firstName: cleanFirst,
              lastName: cleanLast,
              displayName,
              email: resolvedEmail,
              phone: canonicalPhone,
              parentFirstName: parentFirst,
              parentLastName: parentLast,
              parentName: parentFullName,
              userType: safeRole,
              level: safeRole === 'student' ? String(level) : '',
              birthDate: safeRole === 'student' ? String(birthDate) : '',
              wilaya: cleanWilaya,
              registrationCompleted: true,
              subscriptionStatus: 'inactive',
              createdAt: serverTimestamp(),
            });
          }
        }
        clearOtherUserCaches(currentAuthUser.uid);
        await currentAuthUser.getIdToken(true);
        clearPendingGoogleUser();
        setIsGooglePending(false);
        navigate('/dashboard');
        return;
      }

      // Pure Phone + Password registration via Cloud Function, with compliant Email+Password Firestore fallback
      try {
        const registerFn = httpsCallable<
          Record<string, unknown>,
          { customToken: string; uid: string; role: string }
        >(functions, 'registerWithPhoneAndPassword');

        const result = await registerFn({
          firstName: cleanFirst,
          lastName: cleanLast,
          phone: canonicalPhone,
          countryDialCode: selectedCountry.dialCode,
          password,
          email: trimmedOptionalEmail,
          userType: safeRole,
          level: safeRole === 'student' ? level : '',
          birthDate: safeRole === 'student' ? birthDate : '',
          wilaya: cleanWilaya,
          parentFirstName: parentFirst,
          parentLastName: parentLast,
        });

        if (!result.data?.customToken) {
          setError('تعذّر إتمام التسجيل حالياً. يرجى المحاولة لاحقاً.');
          return;
        }

        const cred = await signInWithCustomToken(auth, result.data.customToken);
        clearOtherUserCaches(cred.user.uid);
        await syncCustomClaimsSilently(cred.user);
        clearPendingGoogleUser();
        setIsGooglePending(false);
        navigate('/dashboard');
        return;
      } catch (fnErr: any) {
        if (!isCloudFunctionUnavailableError(fnErr)) {
          throw fnErr;
        }

        console.warn('registerWithPhoneAndPassword unavailable, using direct Firebase Auth fallback:', fnErr);
        const conflicts = await findAccountUniquenessConflicts({
          db,
          phone: canonicalPhone,
          countryDialCode: selectedCountry.dialCode,
          email: trimmedOptionalEmail,
        });
        if (conflicts.errorMessage) {
          setError(conflicts.errorMessage);
          return;
        }

        const phoneDigits = canonicalPhone.replace(/[^\d]/g, '');
        const resolvedAuthEmail =
          trimmedOptionalEmail || `acct_${phoneDigits}@phone-auth.masartamayoz.internal`;

        let cred;
        try {
          cred = await createUserWithEmailAndPassword(auth, resolvedAuthEmail, password);
        } catch (authCreateErr: any) {
          if (String(authCreateErr?.code || '').toLowerCase() === 'auth/email-already-in-use') {
            setError(
              !trimmedOptionalEmail
                ? 'رقم الهاتف مسجّل مسبقاً لحساب آخر. يجب استعمال رقم هاتف واحد لكل حساب، يرجى تسجيل الدخول أو استخدام رقم هاتف آخر.'
                : 'البريد الإلكتروني مسجّل مسبقاً لحساب آخر. يجب استعمال بريد إلكتروني واحد لكل حساب، يرجى تسجيل الدخول أو استخدام بريد إلكتروني آخر.'
            );
            return;
          }
          throw authCreateErr;
        }

        try {
          try {
            await updateProfile(cred.user, { displayName });
          } catch {
            // Non-fatal profile displayName update
          }

          await cred.user.getIdToken(true);
          await setDoc(doc(db, 'users', cred.user.uid), {
            uid: cred.user.uid,
            firstName: cleanFirst,
            lastName: cleanLast,
            displayName,
            email: resolvedAuthEmail,
            phone: canonicalPhone,
            parentFirstName: parentFirst,
            parentLastName: parentLast,
            parentName: parentFullName,
            userType: safeRole,
            level: safeRole === 'student' ? String(level) : '',
            birthDate: safeRole === 'student' ? String(birthDate) : '',
            wilaya: cleanWilaya,
            registrationCompleted: true,
            subscriptionStatus: 'inactive',
            createdAt: serverTimestamp(),
          });
        } catch (profileErr) {
          try {
            await deleteUser(cred.user);
          } catch {
            // Ignore orphan rollback error
          }
          throw profileErr;
        }

        clearOtherUserCaches(cred.user.uid);
        await syncCustomClaimsSilently(cred.user);
        clearPendingGoogleUser();
        setIsGooglePending(false);
        navigate('/dashboard');
      }
    } catch (err: any) {
      const regCode = String(err?.code || '').toLowerCase();
      if (
        regCode.includes('permission-denied') ||
        regCode === 'auth/email-already-in-use' ||
        regCode === 'auth/weak-password' ||
        regCode.includes('already-exists')
      ) {
        console.warn('Register rejected:', regCode || err?.message);
      } else {
        console.error('Register error:', err);
      }
      setError(mapCallableOrAuthError(err));
    } finally {
      registrationInFlightRef.current = false;
      setLoading(false);
    }
  };

  const handleGoogle = async () => {
    try {
      setLoading(true);
      setError('');
      const { user } = await executeGoogleSignInWithBridge(() => {
        const provider = new GoogleAuthProvider();
        return signInWithPopup(auth, provider);
      });
      clearOtherUserCaches(user.uid);
      const snap = await getDoc(doc(db, 'users', user.uid));
      const isAdminEmail = isBootstrappedAdminUser(user);

      if (snap.exists() && (snap.data()?.userType || isAdminEmail)) {
        await syncCustomClaimsSilently(user);
        clearPendingGoogleUser();
        setIsGooglePending(false);
        navigate('/dashboard');
        return;
      }

      const parts = (user.displayName || '').trim().split(' ');
      const first = parts[0] || '';
      const last = parts.slice(1).join(' ') || '';

      localStorage.setItem(
        SESSION_PENDING_GOOGLE_KEY,
        JSON.stringify({
          uid: user.uid,
          email: user.email,
          displayName: user.displayName,
          photoURL: user.photoURL,
          parts,
        })
      );

      setIsGooglePending(true);
      setGoogleUserEmail(user.email || '');
      setGoogleUserPhoto(user.photoURL || '');
      setEmail(user.email || '');
      if (first) setFirstName(first);
      if (last) setLastName(last);
      setSelectedCountry(DEFAULT_COUNTRY);
      setMode('register');
      setError('');
    } catch (err: any) {
      if (err.code !== 'auth/popup-closed-by-user') {
        setError(mapCallableOrAuthError(err));
      }
    } finally {
      setLoading(false);
    }
  };

  const handleForgot = () => {
    setIsForgotMode(true);
    setForgotEmail('');
    setForgotSuccess('');
    setError('');
  };

  const handleForgotWithEmail = async (e: React.FormEvent) => {
    e.preventDefault();
    setForgotSuccess('');
    if (!forgotEmail) {
      setError('يرجى إدخال البريد الإلكتروني أولاً لاسترجاع كلمة المرور');
      return;
    }
    if (isPhoneNumberInput(forgotEmail)) {
      setError(
        'استعادة كلمة المرور برقم الهاتف عبر SMS غير مفعّلة حالياً. أدخل البريد الإلكتروني المرتبط بحسابك أو تواصل مع الإدارة.'
      );
      return;
    }
    if (isInternalAuthEmailAddress(forgotEmail)) {
      setError(
        'هذا البريد داخلي خاص بالنظام ولا يستقبل رسائل استعادة كلمة المرور. يرجى إدخال بريدك الإلكتروني الشخصي الحقيقي أو التواصل مع إدارة الأكاديمية.'
      );
      return;
    }
    setError('');
    setLoading(true);
    try {
      await sendPasswordResetEmail(auth, forgotEmail.trim());
      setForgotSuccess('تم إرسال رابط إعادة تعيين كلمة المرور إلى بريدك الإلكتروني.');
    } catch (err: any) {
      setError(mapCallableOrAuthError(err));
    } finally {
      setLoading(false);
    }
  };

  const handleFieldFocus = (e: React.FocusEvent<HTMLFormElement>) => {
    const target = e.target as HTMLElement | null;
    if (!target || !['INPUT', 'SELECT', 'TEXTAREA'].includes(target.tagName)) return;
    window.setTimeout(() => {
      target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }, 180);
  };

  return (
    <div className="flex min-h-[100dvh] grid-cols-1 overflow-x-hidden overflow-y-auto pt-[var(--masar-safe-top)] pb-[var(--masar-safe-bottom)] lg:grid lg:grid-cols-2" dir="rtl">
      {/* Left Decoration */}
      <div className="hidden flex-col items-center justify-center bg-gradient-to-br from-blue-dark via-blue-mid to-blue-brand p-12 text-center lg:flex relative overflow-hidden">
        <div className="absolute inset-0 z-0 opacity-5">
          <div className="absolute inset-0 bg-[url('https://www.transparenttextures.com/patterns/cubes.png')]" />
        </div>

        <div className="relative z-10">
          <Link to="/" className="mb-12 flex items-center justify-center gap-3.5 no-underline">
            <BrandLogo className="h-14 w-[62px] rounded-2xl p-1.5 shadow-lg" />
            <div>
              <h1 className="text-xl font-black text-white leading-none">أكاديمية مسار التميز</h1>
              <span className="mt-1 block text-[0.72rem] font-medium text-gold-light">
                التعليم عن بعد في تونس
              </span>
            </div>
          </Link>

          <div className="auth-hero max-w-[340px] mx-auto">
            <h2 className="mb-4 text-3xl font-black text-white leading-tight">
              منصتك لتعلم <span className="text-gold-brand">الرياضيات</span> بشكل احترافي
            </h2>
            <p className="mb-8 text-[0.92rem] leading-relaxed text-white/65">
              دروس مسجّلة، حصص مباشرة، وفروض محلولة لكل المستويات الإعدادية والثانوية.
            </p>

            <div className="flex flex-col gap-3 text-right">
              {[
                { icon: Video, color: 'text-gold-brand bg-gold-brand/15', text: 'دروس فيديو لكل المقررات' },
                { icon: Users2, color: 'text-emerald-400 bg-emerald-400/15', text: 'حصص مباشرة أسبوعية' },
                { icon: FileText, color: 'text-blue-400 bg-blue-400/15', text: 'فروض وسلاسل تمارين محلولة' },
                { icon: ShieldCheck, color: 'text-purple-400 bg-purple-400/15', text: 'متابعة الولي لمنظوره' },
              ].map((f, i) => (
                <div key={i} className="flex items-center gap-3 rounded-xl bg-white/6 p-3">
                  <div
                    className={cn(
                      'flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-lg',
                      f.color
                    )}
                  >
                    <f.icon size={18} />
                  </div>
                  <p className="text-[0.85rem] font-medium text-white/80">{f.text}</p>
                </div>
              ))}
            </div>
          </div>
          <div className="mt-20 text-[0.78rem] text-white/30">© 2026 أكاديمية مسار التميز</div>
        </div>
      </div>

      {/* Right Form */}
      <div className="flex flex-1 items-center justify-center bg-white text-slate-900 p-6 pb-[calc(3rem+var(--masar-safe-bottom))] sm:p-12 lg:ltr:border-l lg:rtl:border-r border-gray-100">
        <div className="w-full max-w-[420px]">
          <div className="mb-6 flex items-center justify-between gap-3">
            <Link
              to="/"
              className="inline-flex items-center gap-2 text-[0.83rem] font-semibold text-gray-600 transition-colors hover:text-blue-light"
            >
              <ArrowRight size={16} />
              العودة للرئيسية
            </Link>
            <Link to="/" className="flex items-center gap-2 lg:hidden no-underline">
              <BrandLogo className="h-10 w-11 rounded-xl p-1 border border-gray-200" onDarkSurface={false} />
            </Link>
          </div>

          {legacyUpgradeMode ? (
            <header className="mb-4">
              <h2 className="text-2xl font-black text-blue-dark">تحديث كلمة المرور 🔐</h2>
              <p className="mt-1 text-[0.88rem] text-gray-600">
                لحماية حسابك، يرجى اختيار كلمة مرور جديدة لا تقل عن 6 أحرف لإتمام الترقية الأمنية.
              </p>
            </header>
          ) : isForgotMode ? (
            <header className="mb-4">
              <h2 className="text-2xl font-black text-blue-dark">استرجاع كلمة المرور 🔑</h2>
              <p className="text-[0.88rem] text-gray-600">
                أدخل بريدك الإلكتروني المسجّل لإرسال رابط إعادة التعيين.
              </p>
            </header>
          ) : isGooglePending ? (
            <header className="mb-6 space-y-3">
              <div className="inline-flex items-center gap-2 rounded-full bg-emerald-50 border border-emerald-200/80 px-3.5 py-1 text-xs font-bold text-emerald-700">
                <span className="flex h-2 w-2 rounded-full bg-emerald-500 animate-pulse" />
                تم التحقق من حساب Google
              </div>
              <div>
                <h2 className="text-2xl font-black text-blue-dark leading-tight">
                  🎉 تم تسجيل الدخول بحساب Google بنجاح!
                </h2>
                <p className="mt-1 text-[0.88rem] font-semibold text-blue-light">
                  خطوة أخيرة لإكمال تسجيلك في منصة مسار التميز
                </p>
              </div>

              <div className="flex items-center justify-between rounded-xl bg-gray-50 border border-gray-200 p-2.5 px-3">
                <div className="flex items-center gap-2.5 overflow-hidden">
                  <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-white shadow-xs border border-gray-100 overflow-hidden">
                    {googleUserPhoto ? (
                      <img src={googleUserPhoto} alt="Google" className="h-full w-full object-cover" />
                    ) : (
                      <span className="text-xs font-black text-blue-brand">G</span>
                    )}
                  </div>
                  <div className="truncate text-right">
                    <p className="truncate text-[0.82rem] font-bold text-gray-800 font-sans" dir="ltr">
                      {googleUserEmail || email}
                    </p>
                    <span className="text-[0.7rem] text-emerald-600 font-medium">
                      حساب Google مرتبط ✓
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={handleCancelGoogleCompletion}
                  className="shrink-0 text-[0.75rem] font-bold text-gray-500 hover:text-red-500 transition-colors px-2 py-1"
                >
                  تغيير الحساب
                </button>
              </div>
            </header>
          ) : (
            <>
              <header className="mb-2">
                <h2 className="text-2xl font-black text-blue-dark">
                  {mode === 'login' ? 'مرحباً بك 👋' : 'إنشاء حساب جديد'}
                </h2>
                <p className="text-[0.88rem] text-gray-600">
                  {mode === 'login'
                    ? 'سجّل دخولك برقم الهاتف وكلمة المرور للوصول إلى دروسك'
                    : 'أنشئ حسابك مباشرة برقم الهاتف وكلمة المرور دون رمز SMS'}
                </p>
              </header>

              <div className="mb-6 mt-6 flex gap-1 rounded-xl bg-gray-100 p-1">
                <button
                  type="button"
                  onClick={() => switchAuthMode('login')}
                  className={cn(
                    'flex-1 rounded-[9px] py-2 text-[0.88rem] font-bold transition-all',
                    mode === 'login'
                      ? 'bg-white text-blue-light shadow-sm'
                      : 'text-gray-500 hover:text-gray-800'
                  )}
                >
                  تسجيل الدخول
                </button>
                <button
                  type="button"
                  onClick={() => switchAuthMode('register')}
                  className={cn(
                    'flex-1 rounded-[9px] py-2 text-[0.88rem] font-bold transition-all',
                    mode === 'register'
                      ? 'bg-white text-blue-light shadow-sm'
                      : 'text-gray-500 hover:text-gray-800'
                  )}
                >
                  إنشاء حساب
                </button>
              </div>
            </>
          )}

          {error && (
            <motion.div
              initial={{ opacity: 0, y: -10 }}
              animate={{ opacity: 1, y: 0 }}
              className="mb-6 rounded-2xl bg-red-50 border border-red-100 p-4 text-[0.88rem] font-bold text-red-600 shadow-sm"
            >
              <div className="flex items-start justify-between">
                <div className="flex items-start gap-3">
                  <ShieldAlert size={20} className="shrink-0 mt-0.5" />
                  <span className="leading-tight">{error}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setError('')}
                  className="p-1 hover:bg-red-100 rounded-lg transition-colors"
                >
                  <XCircle size={16} />
                </button>
              </div>
            </motion.div>
          )}

          {legacyUpgradeMode ? (
            <form onSubmit={handleUpgradeLegacyPassword} onFocusCapture={handleFieldFocus} className="space-y-4 font-Tajawal">
              <div className="form-group">
                <label className="mb-1.5 block text-[0.83rem] font-bold text-gray-700">
                  كلمة المرور الجديدة (6 أحرف على الأقل)
                </label>
                <div className="relative">
                  <input
                    type={showPassword ? 'text' : 'password'}
                    value={newLegacyPassword}
                    onChange={(e) => setNewLegacyPassword(e.target.value)}
                    className={cn(AUTH_INPUT_SURFACE, 'ltr:pl-12 rtl:pr-12')}
                    placeholder="أدخل كلمة مرور قوية جديدة"
                    required
                    minLength={6}
                  />
                  <button
                    type="button"
                    aria-label={showPassword ? 'إخفاء كلمة المرور' : 'إظهار كلمة المرور'}
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute top-1/2 -translate-y-1/2 ltr:left-2 rtl:right-2 flex h-9 w-9 items-center justify-center rounded-lg text-slate-500 hover:bg-gray-200/60 hover:text-blue-brand transition-colors"
                  >
                    {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                  </button>
                </div>
              </div>

              <button
                type="submit"
                disabled={loading}
                className="flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 py-3.5 text-base font-bold text-white transition-all hover:bg-emerald-700 disabled:opacity-60"
              >
                {loading ? <Loader2 className="animate-spin" size={20} /> : <KeyRound size={20} />}
                حفظ كلمة المرور والمتابعة
              </button>

              <button
                type="button"
                onClick={() => {
                  setLegacyUpgradeMode(false);
                  navigate('/dashboard');
                }}
                className="w-full text-center text-xs font-bold text-gray-500 hover:text-blue-dark py-1"
              >
                المتابعة إلى لوحة التحكم الآن والتحديث لاحقاً
              </button>
            </form>
          ) : isForgotMode ? (
            <form onSubmit={handleForgotWithEmail} onFocusCapture={handleFieldFocus} className="space-y-4 font-Tajawal">
              {forgotSuccess && (
                <div className="rounded-xl bg-emerald-50 border border-emerald-200 p-3.5 text-sm font-bold text-emerald-700">
                  {forgotSuccess}
                </div>
              )}

              <div className="form-group">
                <label className="mb-1.5 block text-[0.83rem] font-bold text-gray-700">
                  البريد الإلكتروني المرتبط بالحساب
                </label>
                <input
                  type="email"
                  value={forgotEmail}
                  onChange={(e) => setForgotEmail(e.target.value)}
                  dir="ltr"
                  className={cn(AUTH_INPUT_SURFACE, 'text-left font-sans')}
                  placeholder="example@gmail.com"
                  required
                />
              </div>

              <div className="rounded-xl border border-amber-200 bg-amber-50/80 p-3.5 text-xs font-medium leading-relaxed text-amber-900">
                <div className="flex items-center gap-1.5 font-bold mb-1">
                  <PhoneCall size={14} />
                  <span>هل سجّلت برقم الهاتف فقط دون بريد إلكتروني؟</span>
                </div>
                تم إيقاف رسائل التحقق القصيرة SMS مؤقتاً في هذا الإصدار؛ لحماية حسابك يرجى التواصل مع إدارة الأكاديمية لإعادة تعيين كلمة المرور بعد التحقق من هويتك.
              </div>

              <button
                type="submit"
                disabled={loading}
                className="flex w-full items-center justify-center gap-2 rounded-xl bg-blue-light py-3.5 text-base font-bold text-white transition-all hover:bg-blue-brand hover:-translate-y-0.5 disabled:opacity-60"
              >
                {loading ? <Loader2 className="animate-spin" size={20} /> : <LogIn size={20} />}
                إرسال رابط الاسترجاع للبريد
              </button>

              <div className="text-center mt-4">
                <button
                  type="button"
                  onClick={() => {
                    setIsForgotMode(false);
                    setError('');
                    setForgotSuccess('');
                  }}
                  className="text-[0.82rem] font-bold text-blue-light hover:underline"
                >
                  العودة لتسجيل الدخول
                </button>
              </div>
            </form>
          ) : isGooglePending ? (
            <form onSubmit={handleRegister} onFocusCapture={handleFieldFocus} className="space-y-4 font-Tajawal">
              <div>
                <div className="mb-2 flex items-center justify-between">
                  <label className="text-[0.85rem] font-black text-gray-800">
                    الخطوة 1: نوع الحساب <span className="text-red-500">*</span>
                  </label>
                  <span className="text-[0.72rem] font-bold text-blue-light">مطلوب للاستمرار</span>
                </div>
                <div className="grid grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    onClick={() => setRole('student')}
                    className={cn(
                      'flex flex-col items-center rounded-xl border-2 p-3 transition-all text-center',
                      role === 'student'
                        ? 'border-blue-light bg-blue-light/10 text-blue-dark shadow-sm'
                        : 'border-gray-200 bg-gray-50 text-gray-500 hover:border-gray-300'
                    )}
                  >
                    <GraduationCap
                      size={24}
                      className={cn('mb-1', role === 'student' ? 'text-blue-light' : 'text-gray-400')}
                    />
                    <span className="text-[0.85rem] font-bold">تلميذ</span>
                    <span className="text-[0.68rem] opacity-75">متابعة الدروس والتمارين</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setRole('parent')}
                    className={cn(
                      'flex flex-col items-center rounded-xl border-2 p-3 transition-all text-center',
                      role === 'parent'
                        ? 'border-blue-light bg-blue-light/10 text-blue-dark shadow-sm'
                        : 'border-gray-200 bg-gray-50 text-gray-500 hover:border-gray-300'
                    )}
                  >
                    <Users2
                      size={24}
                      className={cn('mb-1', role === 'parent' ? 'text-blue-light' : 'text-gray-400')}
                    />
                    <span className="text-[0.85rem] font-bold">ولي أمر</span>
                    <span className="text-[0.68rem] opacity-75">متابعة نتائج الأبناء</span>
                  </button>
                </div>
              </div>

              <div className="pt-2 border-t border-gray-100 space-y-3.5">
                <label className="block text-[0.85rem] font-black text-gray-800">
                  الخطوة 2: إكمال البيانات {role === 'student' ? '(بيانات التلميذ)' : '(بيانات الولي)'}{' '}
                  <span className="text-red-500">*</span>
                </label>

                <div className="grid grid-cols-2 gap-3">
                  <div className="form-group">
                    <label className="mb-1.5 block text-[0.83rem] font-bold text-gray-700">الاسم</label>
                    <input
                      type="text"
                      value={firstName}
                      onChange={(e) => setFirstName(e.target.value)}
                      className={AUTH_INPUT_SURFACE}
                      placeholder="الاسم"
                      required
                    />
                  </div>
                  <div className="form-group">
                    <label className="mb-1.5 block text-[0.83rem] font-bold text-gray-700">اللقب</label>
                    <input
                      type="text"
                      value={lastName}
                      onChange={(e) => setLastName(e.target.value)}
                      className={AUTH_INPUT_SURFACE}
                      placeholder="اللقب"
                      required
                    />
                  </div>
                </div>

                <div className="form-group">
                  <label className="mb-1.5 block text-[0.83rem] font-bold text-gray-700">
                    رقم الهاتف <span className="text-red-500">*</span>
                  </label>
                  <PhoneInputWithCountry
                    value={nationalPhone}
                    selectedCountry={selectedCountry}
                    onCountryChange={setSelectedCountry}
                    onChange={(nat, full) => {
                      setNationalPhone(nat);
                      setPhone(full);
                    }}
                    required
                  />
                </div>

                {role === 'student' && (
                  <div className="space-y-3.5">
                    <div className="rounded-2xl border border-blue-100/80 bg-blue-50/40 p-3.5 space-y-2.5">
                      <div className="flex items-center justify-between">
                        <label className="text-xs font-black text-blue-dark flex items-center gap-1.5">
                          <Users2 size={15} className="text-blue-light" />
                          بيانات الولي (اختياري)
                        </label>
                        <span className="text-[10px] text-gray-400 font-bold">يمكن إضافته لاحقاً</span>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        <div>
                          <label className="mb-1 block text-[0.78rem] font-bold text-gray-600">اسم الولي</label>
                          <input
                            type="text"
                            value={parentFirstName}
                            onChange={(e) => setParentFirstName(e.target.value)}
                            className="w-full rounded-xl border border-gray-200 bg-white p-2 text-[0.85rem] font-medium text-slate-900 placeholder:text-slate-400 caret-blue-brand selection:bg-blue-light/20 selection:text-blue-dark outline-none focus:border-blue-light focus:ring-2 focus:ring-blue-100 text-right"
                            placeholder="مثال: محمد"
                          />
                        </div>
                        <div>
                          <label className="mb-1 block text-[0.78rem] font-bold text-gray-600">لقب الولي</label>
                          <input
                            type="text"
                            value={parentLastName}
                            onChange={(e) => setParentLastName(e.target.value)}
                            className="w-full rounded-xl border border-gray-200 bg-white p-2 text-[0.85rem] font-medium text-slate-900 placeholder:text-slate-400 caret-blue-brand selection:bg-blue-light/20 selection:text-blue-dark outline-none focus:border-blue-light focus:ring-2 focus:ring-blue-100 text-right"
                            placeholder="مثال: بن أحمد"
                          />
                        </div>
                      </div>
                    </div>

                    <div>
                      <label className="mb-2 block text-[0.83rem] font-bold text-gray-700">
                        المستوى الدراسي <span className="text-red-500">*</span>
                      </label>
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                        {['7', '8', '9'].map((lvl) => (
                          <button
                            key={lvl}
                            type="button"
                            onClick={() => setLevel(lvl)}
                            className={cn(
                              'rounded-xl border-1.5 py-2.5 text-[0.85rem] font-bold transition-all',
                              level === lvl
                                ? 'border-blue-light bg-blue-light/8 text-blue-light shadow-sm'
                                : 'border-gray-200 bg-gray-50 text-gray-500 hover:border-gray-300'
                            )}
                          >
                            السنة {lvl}
                          </button>
                        ))}
                        {[
                          { id: '1sec', label: '1 ثانوي' },
                          { id: '2sec', label: '2 ثانوي' },
                          { id: '3sec', label: '3 ثانوي' },
                          { id: '4sec', label: 'باكالوريا' },
                        ].map((lvl) => (
                          <button
                            key={lvl.id}
                            type="button"
                            onClick={() => setLevel(lvl.id)}
                            className={cn(
                              'rounded-xl border-1.5 py-2.5 text-[0.8rem] font-bold transition-all',
                              level === lvl.id
                                ? 'border-blue-light bg-blue-light/8 text-blue-light shadow-sm'
                                : 'border-gray-200 bg-gray-50 text-gray-500 hover:border-gray-300'
                            )}
                          >
                            {lvl.label}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-3">
                      <div className="form-group">
                        <label className="mb-1.5 block text-[0.83rem] font-bold text-gray-700">
                          تاريخ الميلاد <span className="text-red-500">*</span>
                        </label>
                        <input
                          type="date"
                          required
                          value={birthDate}
                          onChange={(e) => setBirthDate(e.target.value)}
                          className={AUTH_INPUT_SURFACE}
                        />
                      </div>
                      <div className="form-group">
                        <label className="mb-1.5 block text-[0.83rem] font-bold text-gray-700">
                          الولاية <span className="text-red-500">*</span>
                        </label>
                        <select
                          required
                          value={wilaya}
                          onChange={(e) => setWilaya(e.target.value)}
                          className={AUTH_INPUT_SURFACE}
                        >
                          <option value="">اختر الولاية</option>
                          {TUNISIAN_GOVERNORATES.map((gov) => (
                            <option key={gov} value={gov}>
                              {gov}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                  </div>
                )}

                {role === 'parent' && (
                  <div className="form-group">
                    <label className="mb-1.5 block text-[0.83rem] font-bold text-gray-700">
                      الولاية <span className="text-red-500">*</span>
                    </label>
                    <select
                      required
                      value={wilaya}
                      onChange={(e) => setWilaya(e.target.value)}
                      className={AUTH_INPUT_SURFACE}
                    >
                      <option value="">اختر الولاية</option>
                      {TUNISIAN_GOVERNORATES.map((gov) => (
                        <option key={gov} value={gov}>
                          {gov}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>

              <button
                type="submit"
                disabled={loading}
                className="mt-2 flex w-full items-center justify-center gap-2 rounded-xl bg-blue-light py-3.5 text-base font-bold text-white transition-all hover:bg-blue-brand hover:-translate-y-0.5 disabled:opacity-60 shadow-md shadow-blue-500/20"
              >
                {loading ? <Loader2 className="animate-spin" size={20} /> : <CheckCircle2 size={20} />}
                إكمال التسجيل والمتابعة
              </button>

              <div className="text-center pt-2">
                <button
                  type="button"
                  onClick={handleCancelGoogleCompletion}
                  className="text-[0.82rem] font-bold text-gray-500 hover:text-red-500 transition-colors"
                >
                  إلغاء أو استخدام حساب آخر
                </button>
              </div>
            </form>
          ) : (
            <form onSubmit={mode === 'login' ? handleLogin : handleRegister} onFocusCapture={handleFieldFocus} className="space-y-4 font-Tajawal">
              {mode === 'register' && (
                <div className="grid grid-cols-2 gap-3">
                  <div className="form-group">
                    <label className="mb-1.5 block text-[0.83rem] font-bold text-gray-700">
                      الاسم <span className="text-red-500">*</span>
                    </label>
                    <input
                      type="text"
                      value={firstName}
                      onChange={(e) => setFirstName(e.target.value)}
                      className={AUTH_INPUT_SURFACE}
                      placeholder="محمد"
                      required
                    />
                  </div>
                  <div className="form-group">
                    <label className="mb-1.5 block text-[0.83rem] font-bold text-gray-700">
                      اللقب <span className="text-red-500">*</span>
                    </label>
                    <input
                      type="text"
                      value={lastName}
                      onChange={(e) => setLastName(e.target.value)}
                      className={AUTH_INPUT_SURFACE}
                      placeholder="بن علي"
                      required
                    />
                  </div>
                </div>
              )}

              {mode === 'login' ? (
                <div className="form-group space-y-1.5">
                  <label className="block text-[0.83rem] font-bold text-gray-700">
                    رقم الهاتف أو البريد الإلكتروني
                  </label>
                  <PhoneInputWithCountry
                    value={loginCredential}
                    selectedCountry={loginCountry}
                    onCountryChange={setLoginCountry}
                    onChange={(credential) => {
                      setLoginCredential(credential);
                    }}
                    allowEmail={true}
                    placeholder="20 123 456 أو example@gmail.com"
                    required
                  />
                </div>
              ) : (
                <>
                  <div className="form-group">
                    <label className="mb-1.5 block text-[0.83rem] font-bold text-gray-700">
                      رقم الهاتف <span className="text-red-500">*</span>
                    </label>
                    <PhoneInputWithCountry
                      value={nationalPhone}
                      selectedCountry={selectedCountry}
                      onCountryChange={setSelectedCountry}
                      onChange={(nat, full) => {
                        setNationalPhone(nat);
                        setPhone(full);
                      }}
                      required
                    />
                  </div>

                  <div className="form-group">
                    <label className="mb-1.5 block text-[0.83rem] font-bold text-gray-700">
                      البريد الإلكتروني <span className="text-xs font-medium text-gray-400">(اختياري)</span>
                    </label>
                    <input
                      type="email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      dir="ltr"
                      className={cn(AUTH_INPUT_SURFACE, 'text-left font-sans')}
                      placeholder="example@gmail.com (اختياري لاستعادة كلمة المرور)"
                    />
                  </div>
                </>
              )}

              {mode === 'register' && (
                <>
                  <label className="mb-2.5 block text-[0.83rem] font-bold text-gray-700">نوع الحساب</label>
                  <div className="mb-4 grid grid-cols-2 gap-2.5">
                    <button
                      type="button"
                      onClick={() => setRole('student')}
                      className={cn(
                        'flex flex-col items-center rounded-xl border-1.5 p-3 transition-all',
                        role === 'student'
                          ? 'border-blue-light bg-blue-light/5 text-blue-light'
                          : 'border-gray-200 bg-gray-50 text-gray-500'
                      )}
                    >
                      <GraduationCap size={20} className="mb-1" />
                      <span className="text-[0.8rem] font-bold">تلميذ</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setRole('parent')}
                      className={cn(
                        'flex flex-col items-center rounded-xl border-1.5 p-3 transition-all',
                        role === 'parent'
                          ? 'border-blue-light bg-blue-light/5 text-blue-light'
                          : 'border-gray-200 bg-gray-50 text-gray-500'
                      )}
                    >
                      <Users2 size={20} className="mb-1" />
                      <span className="text-[0.8rem] font-bold">ولي أمر</span>
                    </button>
                  </div>

                  {role === 'student' && (
                    <div className="space-y-4">
                      <div className="rounded-2xl border border-blue-100/80 bg-blue-50/40 p-3.5 space-y-2.5">
                        <div className="flex items-center justify-between">
                          <label className="text-xs font-black text-blue-dark flex items-center gap-1.5">
                            <Users2 size={15} className="text-blue-light" />
                            بيانات الولي (اختياري)
                          </label>
                          <span className="text-[10px] text-gray-400 font-bold">يمكن إضافته لاحقاً</span>
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                          <div>
                            <label className="mb-1 block text-[0.78rem] font-bold text-gray-600">اسم الولي</label>
                            <input
                              type="text"
                              value={parentFirstName}
                              onChange={(e) => setParentFirstName(e.target.value)}
                              className="w-full rounded-xl border border-gray-200 bg-white p-2 text-[0.85rem] font-medium text-slate-900 placeholder:text-slate-400 caret-blue-brand selection:bg-blue-light/20 selection:text-blue-dark outline-none focus:border-blue-light focus:ring-2 focus:ring-blue-100 text-right"
                              placeholder="مثال: محمد"
                            />
                          </div>
                          <div>
                            <label className="mb-1 block text-[0.78rem] font-bold text-gray-600">لقب الولي</label>
                            <input
                              type="text"
                              value={parentLastName}
                              onChange={(e) => setParentLastName(e.target.value)}
                              className="w-full rounded-xl border border-gray-200 bg-white p-2 text-[0.85rem] font-medium text-slate-900 placeholder:text-slate-400 caret-blue-brand selection:bg-blue-light/20 selection:text-blue-dark outline-none focus:border-blue-light focus:ring-2 focus:ring-blue-100 text-right"
                              placeholder="مثال: بن أحمد"
                            />
                          </div>
                        </div>
                      </div>

                      <div>
                        <label className="mb-2.5 block text-[0.83rem] font-bold text-gray-700">المستوى الدراسي</label>
                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                          {['7', '8', '9'].map((lvl) => (
                            <button
                              key={lvl}
                              type="button"
                              onClick={() => setLevel(lvl)}
                              className={cn(
                                'rounded-xl border-1.5 py-2.5 text-[0.85rem] font-bold transition-all',
                                level === lvl
                                  ? 'border-blue-light bg-blue-light/8 text-blue-light shadow-sm'
                                  : 'border-gray-200 bg-gray-50 text-gray-500 hover:border-gray-300'
                              )}
                            >
                              السنة {lvl}
                            </button>
                          ))}
                          {[
                            { id: '1sec', label: '1 ثانوي' },
                            { id: '2sec', label: '2 ثانوي' },
                            { id: '3sec', label: '3 ثانوي' },
                            { id: '4sec', label: 'باكالوريا' },
                          ].map((lvl) => (
                            <button
                              key={lvl.id}
                              type="button"
                              onClick={() => setLevel(lvl.id)}
                              className={cn(
                                'rounded-xl border-1.5 py-2.5 text-[0.8rem] font-bold transition-all',
                                level === lvl.id
                                  ? 'border-blue-light bg-blue-light/8 text-blue-light shadow-sm'
                                  : 'border-gray-200 bg-gray-50 text-gray-500 hover:border-gray-300'
                              )}
                            >
                              {lvl.label}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="grid grid-cols-2 gap-3">
                        <div className="form-group">
                          <label className="mb-1.5 block text-[0.83rem] font-bold text-gray-700">تاريخ الميلاد</label>
                          <input
                            type="date"
                            required
                            value={birthDate}
                            onChange={(e) => setBirthDate(e.target.value)}
                            className={AUTH_INPUT_SURFACE}
                          />
                        </div>
                        <div className="form-group">
                          <label className="mb-1.5 block text-[0.83rem] font-bold text-gray-700">الولاية</label>
                          <select
                            required
                            value={wilaya}
                            onChange={(e) => setWilaya(e.target.value)}
                            className={AUTH_INPUT_SURFACE}
                          >
                            <option value="">اختر الولاية</option>
                            {TUNISIAN_GOVERNORATES.map((gov) => (
                              <option key={gov} value={gov}>
                                {gov}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>
                    </div>
                  )}

                  {role === 'parent' && (
                    <div className="form-group">
                      <label className="mb-1.5 block text-[0.83rem] font-bold text-gray-700">الولاية</label>
                      <select
                        required
                        value={wilaya}
                        onChange={(e) => setWilaya(e.target.value)}
                        className={AUTH_INPUT_SURFACE}
                      >
                        <option value="">اختر الولاية</option>
                        {TUNISIAN_GOVERNORATES.map((gov) => (
                          <option key={gov} value={gov}>
                            {gov}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </>
              )}

              <div className="form-group">
                <label className="mb-1.5 block text-[0.83rem] font-bold text-gray-700">
                  كلمة المرور {mode === 'register' && <span className="text-red-500">*</span>}
                </label>
                <div className="relative">
                  <input
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    dir="ltr"
                    className={cn(AUTH_INPUT_SURFACE, 'ltr:pl-12 rtl:pr-12 text-left font-sans')}
                    placeholder={mode === 'login' ? '••••••••' : '6 أحرف على الأقل'}
                    required
                  />
                  <button
                    type="button"
                    aria-label={showPassword ? 'إخفاء كلمة المرور' : 'إظهار كلمة المرور'}
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute top-1/2 -translate-y-1/2 ltr:left-2 rtl:right-2 flex h-9 w-9 items-center justify-center rounded-lg text-slate-500 hover:bg-gray-200/60 hover:text-blue-brand transition-colors"
                  >
                    {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                  </button>
                </div>
              </div>

              {mode === 'login' && (
                <div className="text-left ltr:text-left rtl:text-right">
                  <button
                    type="button"
                    onClick={handleForgot}
                    className="text-[0.82rem] font-bold text-blue-light hover:underline"
                  >
                    نسيت كلمة المرور؟
                  </button>
                </div>
              )}

              <button
                type="submit"
                disabled={loading}
                className="flex w-full items-center justify-center gap-2 rounded-xl bg-blue-light py-3.5 text-base font-bold text-white transition-all hover:bg-blue-brand hover:-translate-y-0.5 disabled:opacity-60"
              >
                {loading ? (
                  <Loader2 className="animate-spin" size={20} />
                ) : mode === 'login' ? (
                  <LogIn size={20} />
                ) : (
                  <UserPlus size={20} />
                )}
                {mode === 'login' ? 'تسجيل الدخول' : 'إنشاء الحساب'}
              </button>
            </form>
          )}

          {!isForgotMode && !isGooglePending && !legacyUpgradeMode && (
            <>
              <div className="my-6 flex items-center gap-3 text-[0.82rem] text-gray-400 before:h-px before:flex-1 before:bg-gray-200 after:h-px after:flex-1 after:bg-gray-200">
                أو
              </div>

              <button
                type="button"
                onClick={handleGoogle}
                className="flex w-full items-center justify-center gap-2.5 rounded-xl border-1.5 border-gray-200 bg-white py-3 font-semibold text-gray-800 transition-all hover:border-blue-light hover:bg-gray-50"
              >
                <svg width="20" height="20" viewBox="0 0 48 48">
                  <path
                    fill="#EA4335"
                    d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
                  />
                  <path
                    fill="#4285F4"
                    d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
                  />
                  <path
                    fill="#FBBC05"
                    d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
                  />
                  <path
                    fill="#34A853"
                    d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.18 1.48-4.97 2.31-8.16 2.31-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
                  />
                </svg>
                المتابعة بـ Google
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
