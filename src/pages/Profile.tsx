import React, { useState, useEffect, useRef } from 'react';
import { Link } from 'react-router-dom';
import { auth, db } from '@/src/lib/firebase';
import { onAuthStateChanged, updateProfile } from 'firebase/auth';
import { deleteField, doc, getDoc, serverTimestamp, setDoc, updateDoc } from 'firebase/firestore';
import { toast } from 'sonner';
import {
  User,
  Mail,
  Smartphone,
  Save,
  Loader2,
  CheckCircle,
  AlertTriangle,
  GraduationCap,
  Shield,
  MapPin,
  Calendar,
  KeyRound,
  Lock,
  Eye,
  EyeOff,
  Copy,
  Building2,
  Home,
  Users,
  CreditCard,
  Layers,
  Clock,
} from 'lucide-react';
import { cn } from '@/src/lib/utils';
import { TUNISIAN_GOVERNORATES } from '@/src/constants';
import { reauthenticateAndChangePassword } from '@/src/lib/phoneAuth';
import { AppRole, resolveUserRole } from '@/src/lib/authRole';
import { isInternalAuthEmailAddress } from '@/src/lib/phoneUtils';
import CountdownTimer from '@/src/components/common/CountdownTimer';

const EMPTY_FORM_DATA = {
  firstName: '',
  lastName: '',
  displayName: '',
  level: '',
  birthDate: '',
  wilaya: '',
  moughataa: '',
  school: '',
  address: '',
  parentFirstName: '',
  parentLastName: '',
  subject: '',
};

const ROLE_LABELS: Record<AppRole, string> = {
  student: 'تلميذ',
  parent: 'ولي أمر',
  teacher: 'أستاذ',
  admin: 'مدير',
};

const LEVEL_LABELS: Record<string, string> = {
  '7': 'السنة السابعة أساسي',
  '8': 'السنة الثامنة أساسي',
  '9': 'السنة التاسعة أساسي',
  '1sec': 'السنة الأولى ثانوي',
  '2sec': 'السنة الثانية ثانوي',
  '3sec': 'السنة الثالثة ثانوي',
  '4sec': 'باكالوريا',
};

const ALLOWED_LEVELS = new Set(Object.keys(LEVEL_LABELS));

function splitFullName(fullName: string): { firstName: string; lastName: string } {
  const parts = String(fullName || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) {
    return { firstName: '', lastName: '' };
  }
  return {
    firstName: parts[0],
    lastName: parts.slice(1).join(' '),
  };
}

function formatDisplayDate(value: unknown, includeTime = false): string {
  if (!value) return '---';
  try {
    const raw = value as { toDate?: () => Date };
    const d = typeof raw?.toDate === 'function' ? raw.toDate() : new Date(value as string | number | Date);
    if (Number.isNaN(d.getTime())) return '---';
    if (includeTime) {
      return d.toLocaleString('ar-TN', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    }
    return d.toLocaleDateString('ar-TN', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });
  } catch {
    return '---';
  }
}

function validateProfileUpdateInputs(params: {
  role: AppRole;
  hasUserDoc: boolean;
  levelChangeAllowed: boolean;
  formData: typeof EMPTY_FORM_DATA;
}): string | null {
  const { role, hasUserDoc, levelChangeAllowed, formData } = params;

  const firstName = formData.firstName.trim();
  const lastName = formData.lastName.trim();
  const combinedName = `${firstName} ${lastName}`.trim();

  if (!firstName) {
    return 'يرجى إدخال الاسم.';
  }
  if (!lastName) {
    return 'يرجى إدخال اللقب.';
  }
  if (firstName.length > 70 || lastName.length > 70 || combinedName.length > 150) {
    return 'الاسم أو اللقب طويل جداً (الحد الأقصى 150 حرفاً إجمالاً).';
  }

  if (role === 'admin' && !hasUserDoc) {
    return null;
  }

  const wilaya = formData.wilaya.trim();
  if (wilaya && (wilaya.length > 80 || !TUNISIAN_GOVERNORATES.includes(wilaya))) {
    return 'يرجى اختيار ولاية صالحة من القائمة.';
  }

  if (formData.moughataa.trim().length > 80) {
    return 'اسم المعتمدية / المدينة طويل جداً (الحد الأقصى 80 حرفاً).';
  }

  if (formData.address.trim().length > 200) {
    return 'العنوان طويل جداً (الحد الأقصى 200 حرف).';
  }

  if (role === 'teacher') {
    const subject = formData.subject.trim();
    if (!subject) {
      return 'يرجى إدخال المادة التي تدرّسها.';
    }
    if (subject.length > 100) {
      return 'اسم المادة طويل جداً (الحد الأقصى 100 حرف).';
    }
  }

  if (role === 'student') {
    if (formData.school.trim().length > 120) {
      return 'اسم المؤسسة التربوية طويل جداً (الحد الأقصى 120 حرفاً).';
    }
    if (
      formData.parentFirstName.trim().length > 70 ||
      formData.parentLastName.trim().length > 70
    ) {
      return 'اسم أو لقب الولي طويل جداً (الحد الأقصى 70 حرفاً).';
    }

    const birthDate = formData.birthDate.trim();
    if (birthDate) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(birthDate)) {
        return 'صيغة تاريخ الميلاد غير صالحة.';
      }
      const parsed = new Date(`${birthDate}T00:00:00`);
      const today = new Date();
      const [yStr, mStr, dStr] = birthDate.split('-');
      const year = Number(yStr);
      if (
        Number.isNaN(parsed.getTime()) ||
        parsed.getFullYear() !== year ||
        parsed.getMonth() + 1 !== Number(mStr) ||
        parsed.getDate() !== Number(dStr)
      ) {
        return 'تاريخ الميلاد المدخل غير صحيح.';
      }
      if (year < 1920 || parsed > today) {
        return 'يرجى التحقق من تاريخ الميلاد (يجب أن يكون في الماضي ومنذ 1920 فأحدث).';
      }
    }

    if (levelChangeAllowed && formData.level && !ALLOWED_LEVELS.has(formData.level)) {
      return 'المستوى الدراسي المختار غير صالح.';
    }
  }

  return null;
}

export default function Profile() {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [success, setSuccess] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [userData, setUserData] = useState<any>(null);
  const [resolvedRole, setResolvedRole] = useState<AppRole>('student');
  const [hasUserDoc, setHasUserDoc] = useState(false);
  const [readonlyPhone, setReadonlyPhone] = useState('');
  const [authEmail, setAuthEmail] = useState('');
  const [authProviders, setAuthProviders] = useState({ hasPassword: false, hasGoogle: false });
  const [createdAtValue, setCreatedAtValue] = useState<unknown>(null);
  const [formData, setFormData] = useState(EMPTY_FORM_DATA);

  // Change password states
  const [hasPasswordProvider, setHasPasswordProvider] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [showCurrentPwd, setShowCurrentPwd] = useState(false);
  const [showNewPwd, setShowNewPwd] = useState(false);
  const [showConfirmPwd, setShowConfirmPwd] = useState(false);
  const [changingPassword, setChangingPassword] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [passwordSuccess, setPasswordSuccess] = useState<string | null>(null);

  const activeUidRef = useRef<string | null>(null);
  const isMountedRef = useRef(true);
  const successTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const passwordSuccessTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (successTimeoutRef.current) {
        clearTimeout(successTimeoutRef.current);
        successTimeoutRef.current = null;
      }
      if (passwordSuccessTimeoutRef.current) {
        clearTimeout(passwordSuccessTimeoutRef.current);
        passwordSuccessTimeoutRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    let requestSeq = 0;

    const unsub = onAuthStateChanged(auth, async (user) => {
      if (disposed) return;

      requestSeq += 1;
      const currentSeq = requestSeq;

      if (!user) {
        activeUidRef.current = null;
        if (successTimeoutRef.current) {
          clearTimeout(successTimeoutRef.current);
          successTimeoutRef.current = null;
        }
        if (passwordSuccessTimeoutRef.current) {
          clearTimeout(passwordSuccessTimeoutRef.current);
          passwordSuccessTimeoutRef.current = null;
        }
        setUserData(null);
        setResolvedRole('student');
        setHasUserDoc(false);
        setReadonlyPhone('');
        setAuthEmail('');
        setAuthProviders({ hasPassword: false, hasGoogle: false });
        setCreatedAtValue(null);
        setFormData(EMPTY_FORM_DATA);
        setHasPasswordProvider(false);
        setCurrentPassword('');
        setNewPassword('');
        setConfirmNewPassword('');
        setPasswordError(null);
        setPasswordSuccess(null);
        setChangingPassword(false);
        setLoadError(null);
        setSuccess(false);
        setSaving(false);
        setLoading(false);
        return;
      }

      const targetUid = user.uid;
      const passwordLinked =
        user.providerData?.some((p) => p.providerId === 'password') ?? false;
      const googleLinked =
        user.providerData?.some((p) => p.providerId === 'google.com') ?? false;
      setHasPasswordProvider(passwordLinked);
      setAuthProviders({ hasPassword: passwordLinked, hasGoogle: googleLinked });
      setAuthEmail(user.email || '');

      if (activeUidRef.current !== targetUid) {
        activeUidRef.current = targetUid;
        if (successTimeoutRef.current) {
          clearTimeout(successTimeoutRef.current);
          successTimeoutRef.current = null;
        }
        if (passwordSuccessTimeoutRef.current) {
          clearTimeout(passwordSuccessTimeoutRef.current);
          passwordSuccessTimeoutRef.current = null;
        }
        setUserData(null);
        setResolvedRole('student');
        setHasUserDoc(false);
        setReadonlyPhone('');
        const initialSplit = splitFullName(user.displayName || '');
        setFormData({
          ...EMPTY_FORM_DATA,
          firstName: initialSplit.firstName,
          lastName: initialSplit.lastName,
          displayName: user.displayName || '',
        });
        setCurrentPassword('');
        setNewPassword('');
        setConfirmNewPassword('');
        setPasswordError(null);
        setPasswordSuccess(null);
        setChangingPassword(false);
        setSuccess(false);
        setSaving(false);
      }

      setLoadError(null);
      setLoading(true);

      try {
        const snap = await getDoc(doc(db, 'users', targetUid));
        if (disposed || currentSeq !== requestSeq || auth.currentUser?.uid !== targetUid) {
          return;
        }

        const docExists = snap.exists();
        const d = docExists ? snap.data() : null;
        const role = await resolveUserRole(user, d);
        if (disposed || currentSeq !== requestSeq || auth.currentUser?.uid !== targetUid) {
          return;
        }

        setResolvedRole(role);
        setHasUserDoc(docExists);

        if (docExists && d) {
          const fallbackName = splitFullName(d.displayName || user.displayName || '');
          const firstName =
            typeof d.firstName === 'string' && d.firstName.trim()
              ? d.firstName.trim()
              : fallbackName.firstName;
          const lastName =
            typeof d.lastName === 'string' && d.lastName.trim()
              ? d.lastName.trim()
              : fallbackName.lastName;
          const displayName =
            `${firstName} ${lastName}`.trim() || d.displayName || user.displayName || '';

          const fallbackParent = splitFullName(d.parentName || '');
          const parentFirstName =
            typeof d.parentFirstName === 'string' && d.parentFirstName.trim()
              ? d.parentFirstName.trim()
              : fallbackParent.firstName;
          const parentLastName =
            typeof d.parentLastName === 'string' && d.parentLastName.trim()
              ? d.parentLastName.trim()
              : fallbackParent.lastName;

          setUserData(d);
          setReadonlyPhone(typeof d.phone === 'string' ? d.phone : '');
          setCreatedAtValue(d.createdAt || user.metadata?.creationTime || null);
          setFormData({
            firstName,
            lastName,
            displayName,
            level: d.level || '',
            birthDate: d.birthDate || '',
            wilaya: d.wilaya || '',
            moughataa: d.moughataa || '',
            school: d.school || '',
            address: d.address || '',
            parentFirstName,
            parentLastName,
            subject: d.subject || '',
          });
        } else {
          const defaultName =
            user.displayName || (role === 'admin' ? 'المشرف العام' : '');
          const split = splitFullName(defaultName);
          setUserData(null);
          setReadonlyPhone('');
          setCreatedAtValue(user.metadata?.creationTime || null);
          setFormData({
            ...EMPTY_FORM_DATA,
            firstName: split.firstName,
            lastName: split.lastName,
            displayName: defaultName,
          });
        }
      } catch (err) {
        if (disposed || currentSeq !== requestSeq || auth.currentUser?.uid !== targetUid) {
          return;
        }
        console.error('Failed to load profile:', err);
        setLoadError('تعذّر تحميل بيانات الملف الشخصي حالياً. يرجى المحاولة مرة أخرى.');
      } finally {
        if (!disposed && currentSeq === requestSeq && auth.currentUser?.uid === targetUid) {
          setLoading(false);
        }
      }
    });

    return () => {
      disposed = true;
      requestSeq += 1;
      unsub();
    };
  }, []);

  // Check if level change is allowed for student:
  // Allow if user is admin, or if current month is June (5), July (6), or August (7)
  const isLevelChangeAllowed = () => {
    if (resolvedRole === 'admin') return true;
    const now = new Date();
    const month = now.getMonth();
    return month >= 5 && month <= 7;
  };

  const levelAllowed = isLevelChangeAllowed();

  const dispatchProfileSyncEvent = (targetUid: string, fields: Record<string, string>) => {
    if (typeof window === 'undefined') return;
    window.dispatchEvent(
      new CustomEvent('masar:profile-updated', {
        detail: {
          uid: targetUid,
          fields,
        },
      })
    );
  };

  const handleUpdate = async (e: React.FormEvent) => {
    e.preventDefault();
    const currentUser = auth.currentUser;
    if (!currentUser) return;
    const targetUid = currentUser.uid;
    const levelChangeRestricted = resolvedRole === 'student' && !levelAllowed;

    const validationError = validateProfileUpdateInputs({
      role: resolvedRole,
      hasUserDoc,
      levelChangeAllowed: levelAllowed,
      formData,
    });
    if (validationError) {
      toast.error(validationError);
      return;
    }

    const cleanFirst = formData.firstName.trim();
    const cleanLast = formData.lastName.trim();
    const nextDisplayName = `${cleanFirst} ${cleanLast}`.trim();
    const cleanWilaya = formData.wilaya.trim();
    const cleanMoughataa = formData.moughataa.trim();
    const cleanAddress = formData.address.trim();
    const cleanSchool = formData.school.trim();
    const cleanParentFirst = formData.parentFirstName.trim();
    const cleanParentLast = formData.parentLastName.trim();
    const cleanParentName =
      cleanParentFirst || cleanParentLast
        ? `${cleanParentFirst} ${cleanParentLast}`.trim()
        : '';
    const cleanSubject = formData.subject.trim();
    const nextLevel = formData.level;

    setSaving(true);
    try {
      // Bootstrap Admin without a Firestore users/{uid} document: update Auth displayName & UI state only
      if (resolvedRole === 'admin' && !hasUserDoc) {
        await updateProfile(currentUser, { displayName: nextDisplayName });
        if (
          !isMountedRef.current ||
          auth.currentUser?.uid !== targetUid ||
          activeUidRef.current !== targetUid
        ) {
          return;
        }

        const adminSyncedFields = {
          firstName: cleanFirst,
          lastName: cleanLast,
          displayName: nextDisplayName,
        };
        setFormData((prev) => ({ ...prev, ...adminSyncedFields }));
        dispatchProfileSyncEvent(targetUid, adminSyncedFields);
        setSuccess(true);
        toast.success('تم تحديث الاسم الظاهر لحساب الإدارة بنجاح');
        if (successTimeoutRef.current) clearTimeout(successTimeoutRef.current);
        successTimeoutRef.current = setTimeout(() => {
          if (isMountedRef.current && activeUidRef.current === targetUid) {
            setSuccess(false);
          }
        }, 3000);
        return;
      }

      if (!hasUserDoc) {
        const authEmailClean = (currentUser.email || '').trim();
        if (
          resolvedRole === 'teacher' ||
          authEmailClean.length < 3 ||
          authEmailClean.length > 200
        ) {
          await updateProfile(currentUser, { displayName: nextDisplayName });
          if (
            !isMountedRef.current ||
            auth.currentUser?.uid !== targetUid ||
            activeUidRef.current !== targetUid
          ) {
            return;
          }
          const authSyncedFields = {
            firstName: cleanFirst,
            lastName: cleanLast,
            displayName: nextDisplayName,
          };
          setFormData((prev) => ({ ...prev, ...authSyncedFields }));
          dispatchProfileSyncEvent(targetUid, authSyncedFields);
          setSuccess(true);
          toast.success('تم تحديث الاسم الظاهر في الحساب بنجاح');
          if (successTimeoutRef.current) clearTimeout(successTimeoutRef.current);
          successTimeoutRef.current = setTimeout(() => {
            if (isMountedRef.current && activeUidRef.current === targetUid) {
              setSuccess(false);
            }
          }, 3000);
          return;
        }

        const createPayload: Record<string, unknown> = {
          uid: targetUid,
          firstName: cleanFirst,
          lastName: cleanLast,
          displayName: nextDisplayName,
          email: authEmailClean,
          userType: resolvedRole,
          subscriptionStatus: 'inactive',
          wilaya: cleanWilaya,
          moughataa: cleanMoughataa,
          address: cleanAddress,
          registrationCompleted: true,
          createdAt: serverTimestamp(),
        };
        if (resolvedRole === 'student') {
          createPayload.birthDate = formData.birthDate.trim();
          createPayload.school = cleanSchool;
          createPayload.parentFirstName = cleanParentFirst;
          createPayload.parentLastName = cleanParentLast;
          createPayload.parentName = cleanParentName;
          if (nextLevel) {
            createPayload.level = nextLevel;
          }
        }

        await setDoc(doc(db, 'users', targetUid), createPayload);
        if (
          !isMountedRef.current ||
          auth.currentUser?.uid !== targetUid ||
          activeUidRef.current !== targetUid
        ) {
          return;
        }
        setHasUserDoc(true);
        const createdSnapshotState: Record<string, string> = {
          firstName: cleanFirst,
          lastName: cleanLast,
          displayName: nextDisplayName,
          wilaya: cleanWilaya,
          moughataa: cleanMoughataa,
          address: cleanAddress,
          ...(resolvedRole === 'student'
            ? {
                birthDate: formData.birthDate.trim(),
                school: cleanSchool,
                parentFirstName: cleanParentFirst,
                parentLastName: cleanParentLast,
                parentName: cleanParentName,
                ...(nextLevel ? { level: nextLevel } : {}),
              }
            : {}),
        };
        setUserData({ ...createPayload, ...createdSnapshotState });
        setFormData((prev) => ({ ...prev, ...createdSnapshotState }));
        dispatchProfileSyncEvent(targetUid, createdSnapshotState);

        try {
          await updateProfile(currentUser, { displayName: nextDisplayName });
        } catch (authSyncErr) {
          console.warn('Auth displayName sync warning after profile create:', authSyncErr);
        }

        if (
          !isMountedRef.current ||
          auth.currentUser?.uid !== targetUid ||
          activeUidRef.current !== targetUid
        ) {
          return;
        }
        setSuccess(true);
        toast.success('تم حفظ التغييرات بنجاح');
        if (successTimeoutRef.current) clearTimeout(successTimeoutRef.current);
        successTimeoutRef.current = setTimeout(() => {
          if (isMountedRef.current && activeUidRef.current === targetUid) {
            setSuccess(false);
          }
        }, 3000);
        return;
      }

      // Strip legacy plaintext `password` field if still present on older accounts before profile update
      if (userData && 'password' in userData) {
        await updateDoc(doc(db, 'users', targetUid), {
          password: deleteField(),
          updatedAt: new Date(),
        });
        if (
          !isMountedRef.current ||
          auth.currentUser?.uid !== targetUid ||
          activeUidRef.current !== targetUid
        ) {
          return;
        }
        setUserData((prev: any) => {
          if (!prev) return prev;
          const next = { ...prev };
          delete next.password;
          return next;
        });
      }

      // Build allowlisted Firestore payload strictly matching isValidSelfUserUpdate()
      const syncedStringFields: Record<string, string> = {
        firstName: cleanFirst,
        lastName: cleanLast,
        displayName: nextDisplayName,
        wilaya: cleanWilaya,
        moughataa: cleanMoughataa,
        address: cleanAddress,
      };

      if (resolvedRole === 'student') {
        syncedStringFields.birthDate = formData.birthDate.trim();
        syncedStringFields.school = cleanSchool;
        syncedStringFields.parentFirstName = cleanParentFirst;
        syncedStringFields.parentLastName = cleanParentLast;
        syncedStringFields.parentName = cleanParentName;
        if (!levelChangeRestricted) {
          syncedStringFields.level = nextLevel;
        }
      } else if (resolvedRole === 'teacher') {
        syncedStringFields.subject = cleanSubject;
      }

      const updateData: Record<string, unknown> = {
        ...syncedStringFields,
        updatedAt: new Date(),
      };

      // Step 1: Commit Firestore first so auth & UI never diverge if rules reject the write
      await updateDoc(doc(db, 'users', targetUid), updateData);
      if (
        !isMountedRef.current ||
        auth.currentUser?.uid !== targetUid ||
        activeUidRef.current !== targetUid
      ) {
        return;
      }

      setUserData((prev: any) => (prev ? { ...prev, ...syncedStringFields } : prev));
      setFormData((prev) => ({ ...prev, ...syncedStringFields }));
      dispatchProfileSyncEvent(targetUid, syncedStringFields);

      // Step 2: Sync Auth displayName independently (non-destructive if Auth sync fails transiently)
      try {
        await updateProfile(currentUser, { displayName: nextDisplayName });
      } catch (authSyncErr) {
        console.warn('Auth displayName sync warning after Firestore save:', authSyncErr);
        if (
          isMountedRef.current &&
          auth.currentUser?.uid === targetUid &&
          activeUidRef.current === targetUid
        ) {
          toast.warning(
            'تم حفظ بياناتك في الملف الشخصي، لكن تعذّرت مزامنة الاسم في جلسة المصادقة مؤقتاً.'
          );
        }
        return;
      }

      if (
        !isMountedRef.current ||
        auth.currentUser?.uid !== targetUid ||
        activeUidRef.current !== targetUid
      ) {
        return;
      }

      setSuccess(true);
      toast.success('تم حفظ التغييرات بنجاح');
      if (successTimeoutRef.current) {
        clearTimeout(successTimeoutRef.current);
      }
      successTimeoutRef.current = setTimeout(() => {
        if (isMountedRef.current && activeUidRef.current === targetUid) {
          setSuccess(false);
        }
      }, 3000);
    } catch (err: any) {
      if (
        !isMountedRef.current ||
        auth.currentUser?.uid !== targetUid ||
        activeUidRef.current !== targetUid
      ) {
        return;
      }
      console.error('Failed to update profile:', err);
      const code = String(err?.code || '').toLowerCase();
      if (code.includes('permission-denied')) {
        if (userData && typeof userData.password === 'string' && userData.password.length > 0) {
          toast.error(
            'تعذّر التحديث لوجود حقل كلمة مرور قديم مقيّد بسياسة الأمان في الحساب. يرجى التواصل مع الإدارة.'
          );
        } else if (resolvedRole === 'student' && !levelAllowed) {
          toast.error(
            'تعذّر الحفظ بسبب قيود الصلاحية أو انتهاء الفترة المسموحة لتعديل المستوى الدراسي.'
          );
        } else {
          toast.error('ليست لديك صلاحية لتعديل أحد الحقول المرسلة.');
        }
      } else {
        toast.error('حدث خطأ أثناء حفظ التغييرات. يرجى المحاولة مرة أخرى.');
      }
    } finally {
      if (
        isMountedRef.current &&
        activeUidRef.current === targetUid &&
        auth.currentUser?.uid === targetUid
      ) {
        setSaving(false);
      }
    }
  };

  const mapPasswordChangeError = (err: unknown): string => {
    const code = String((err as { code?: unknown })?.code || '').toLowerCase();
    const msg = String((err as { message?: unknown })?.message || '');

    if (code === 'password-change/invalid-input' || code === 'password-change/unsupported') {
      return msg || 'يرجى التحقق من البيانات المدخلة.';
    }
    if (
      code === 'auth/wrong-password' ||
      code === 'auth/invalid-credential' ||
      code === 'auth/invalid-login-credentials'
    ) {
      return 'كلمة المرور الحالية غير صحيحة.';
    }
    if (code === 'auth/weak-password') {
      return 'كلمة المرور الجديدة ضعيفة، يجب أن تكون 6 أحرف على الأقل.';
    }
    if (code === 'auth/too-many-requests') {
      return 'محاولات كثيرة متتالية، يرجى المحاولة بعد قليل.';
    }
    if (code === 'auth/requires-recent-login') {
      return 'انتهت صلاحية الجلسة الحساسة، يرجى إعادة إدخال كلمة المرور الحالية أو إعادة تسجيل الدخول.';
    }
    if (code === 'auth/network-request-failed') {
      return 'تعذّر الاتصال بالخادم، يرجى التحقق من اتصالك بالإنترنت.';
    }
    return 'تعذّر تغيير كلمة المرور حالياً. يرجى المحاولة مرة أخرى.';
  };

  const handlePasswordChange = async (e: React.FormEvent) => {
    e.preventDefault();
    const currentUser = auth.currentUser;
    if (!currentUser) return;
    const targetUid = currentUser.uid;

    setPasswordError(null);
    setPasswordSuccess(null);
    setChangingPassword(true);

    try {
      const result = await reauthenticateAndChangePassword({
        user: currentUser,
        currentPassword,
        newPassword,
        confirmPassword: confirmNewPassword,
        legacyFirestorePassword:
          typeof userData?.password === 'string' ? userData.password : null,
        userPhone: readonlyPhone || userData?.phone || '',
        cleanupLegacyPasswordFieldFn: () =>
          updateDoc(doc(db, 'users', targetUid), {
            password: deleteField(),
            updatedAt: new Date(),
          }),
      });

      if (
        !isMountedRef.current ||
        auth.currentUser?.uid !== targetUid ||
        activeUidRef.current !== targetUid
      ) {
        return;
      }

      if (result.cleanedLegacyPasswordField) {
        setUserData((prev: any) => {
          if (!prev) return prev;
          const next = { ...prev };
          delete next.password;
          return next;
        });
      }

      setCurrentPassword('');
      setNewPassword('');
      setConfirmNewPassword('');
      setPasswordSuccess('تم تغيير كلمة المرور بنجاح.');
      toast.success('تم تغيير كلمة المرور بنجاح.');

      if (passwordSuccessTimeoutRef.current) {
        clearTimeout(passwordSuccessTimeoutRef.current);
      }
      passwordSuccessTimeoutRef.current = setTimeout(() => {
        if (isMountedRef.current && activeUidRef.current === targetUid) {
          setPasswordSuccess(null);
        }
      }, 4000);
    } catch (err) {
      if (
        !isMountedRef.current ||
        auth.currentUser?.uid !== targetUid ||
        activeUidRef.current !== targetUid
      ) {
        return;
      }
      setPasswordError(mapPasswordChangeError(err));
    } finally {
      if (
        isMountedRef.current &&
        activeUidRef.current === targetUid &&
        auth.currentUser?.uid === targetUid
      ) {
        setChangingPassword(false);
      }
    }
  };

  const handleCopyStudentUid = async () => {
    const uid = auth.currentUser?.uid;
    if (!uid) return;
    try {
      await navigator.clipboard.writeText(uid);
      toast.success('تم نسخ رمز التلميذ بنجاح');
    } catch {
      toast.error('تعذّر النسخ التلقائي، يرجى نسخ الرمز يدوياً');
    }
  };

  const rawEmail =
    (typeof userData?.email === 'string' && userData.email.trim()) || authEmail || '';
  const hasInternalEmail = Boolean(rawEmail && isInternalAuthEmailAddress(rawEmail));
  const emailDisplayValue = hasInternalEmail
    ? 'حساب مسجّل برقم الهاتف (دون بريد شخصي)'
    : rawEmail || 'مسجّل برقم الهاتف';
  const sidebarIdentifier = hasInternalEmail
    ? readonlyPhone || 'حساب برقم الهاتف'
    : rawEmail || readonlyPhone || 'حساب برقم الهاتف';

  const subscriptionStatus: string =
    resolvedRole === 'admin' && !hasUserDoc
      ? 'active'
      : userData?.subscriptionStatus || 'inactive';
  const planNameDisplay =
    userData?.currentPlan ||
    (userData?.planId === 'recordings_yearly' || userData?.plan === 'recordings_yearly'
      ? 'عرض التسجيلات السنوي'
      : userData?.planId || userData?.plan || '');
  const groupNameDisplay = typeof userData?.group === 'string' ? userData.group.trim() : '';

  const previewFullName =
    `${formData.firstName} ${formData.lastName}`.trim() || formData.displayName || 'مستخدم';

  return (
    <div className="max-w-4xl mx-auto p-7 lg:p-10">
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8">
        {/* Profile Sidebar Cards */}
        <aside className="lg:col-span-4 space-y-6">
          {/* Identity Summary */}
          <div className="bg-white rounded-3xl border border-gray-100 p-8 text-center shadow-xl shadow-gray-200/40">
            <div className="mx-auto mb-5 flex h-24 w-24 items-center justify-center rounded-[32px] bg-blue-50 text-blue-light border-4 border-white shadow-lg overflow-hidden font-black text-2xl">
              {previewFullName !== 'مستخدم' ? (
                previewFullName.charAt(0).toUpperCase()
              ) : (
                <User size={40} />
              )}
            </div>
            <h2 className="text-xl font-black text-blue-dark">{previewFullName}</h2>
            <p className="text-sm text-gray-400 mb-6 truncate px-2 font-Tajawal" dir="ltr">
              {sidebarIdentifier}
            </p>
            <div className="inline-flex items-center gap-2 rounded-xl bg-blue-light/10 px-4 py-2 text-[0.75rem] font-black text-blue-brand">
              <Shield size={14} />
              <span>{ROLE_LABELS[resolvedRole]}</span>
            </div>
          </div>

          {/* Read-Only Subscription & Group Card */}
          <div className="bg-white rounded-3xl border border-gray-100 p-6 shadow-xl shadow-gray-200/40 space-y-4">
            <h3 className="font-black text-[0.85rem] uppercase tracking-widest text-gray-400">
              تفاصيل الاشتراك والحساب
            </h3>

            {resolvedRole === 'admin' ? (
              <div className="flex items-center gap-3 p-4 rounded-2xl bg-blue-50 border border-blue-100">
                <Shield className="text-blue-brand shrink-0" size={20} />
                <div>
                  <p className="text-[0.65rem] font-bold text-gray-400 uppercase">الصلاحية</p>
                  <p className="text-sm font-black text-blue-dark">إدارة المنصة</p>
                </div>
              </div>
            ) : resolvedRole === 'teacher' ? (
              <div className="space-y-3">
                <div
                  className={cn(
                    'flex items-center gap-3 p-4 rounded-2xl border',
                    subscriptionStatus === 'active'
                      ? 'bg-emerald-50 border-emerald-100'
                      : 'bg-amber-50 border-amber-100'
                  )}
                >
                  <CheckCircle
                    className={
                      subscriptionStatus === 'active' ? 'text-emerald-500' : 'text-amber-500'
                    }
                    size={20}
                  />
                  <div>
                    <p className="text-[0.65rem] font-bold text-gray-400 uppercase">حالة الحساب</p>
                    <p
                      className={cn(
                        'text-sm font-black',
                        subscriptionStatus === 'active' ? 'text-emerald-700' : 'text-amber-700'
                      )}
                    >
                      {subscriptionStatus === 'active' ? 'حساب مربي مفعّل' : 'قيد المراجعة'}
                    </p>
                  </div>
                </div>
                {userData?.subject && (
                  <div className="flex items-center gap-3 p-3.5 rounded-2xl bg-gray-50 border border-gray-100">
                    <GraduationCap size={18} className="text-blue-light shrink-0" />
                    <div className="min-w-0">
                      <p className="text-[0.65rem] font-bold text-gray-400">المادة المعيّنة</p>
                      <p className="text-xs font-black text-blue-dark truncate">
                        {userData.subject}
                      </p>
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-3">
                <div
                  className={cn(
                    'flex items-center justify-between p-4 rounded-2xl border',
                    subscriptionStatus === 'active'
                      ? 'bg-emerald-50 border-emerald-100'
                      : subscriptionStatus === 'pending'
                        ? 'bg-blue-50 border-blue-100'
                        : 'bg-amber-50 border-amber-100'
                  )}
                >
                  <div className="flex items-center gap-3">
                    <CheckCircle
                      className={
                        subscriptionStatus === 'active'
                          ? 'text-emerald-500'
                          : subscriptionStatus === 'pending'
                            ? 'text-blue-light'
                            : 'text-amber-500'
                      }
                      size={20}
                    />
                    <div>
                      <p className="text-[0.65rem] font-bold text-gray-400 uppercase">الاشتراك</p>
                      <p
                        className={cn(
                          'text-sm font-black',
                          subscriptionStatus === 'active'
                            ? 'text-emerald-700'
                            : subscriptionStatus === 'pending'
                              ? 'text-blue-brand'
                              : 'text-amber-700'
                        )}
                      >
                        {subscriptionStatus === 'active'
                          ? 'مفعّل حالياً'
                          : subscriptionStatus === 'pending'
                            ? 'بانتظار التفعيل'
                            : 'غير مشترك'}
                      </p>
                    </div>
                  </div>
                </div>

                {planNameDisplay && (
                  <div className="flex items-center gap-3 p-3.5 rounded-2xl bg-gray-50 border border-gray-100">
                    <CreditCard size={18} className="text-blue-light shrink-0" />
                    <div className="min-w-0">
                      <p className="text-[0.65rem] font-bold text-gray-400">الباقة الحالية</p>
                      <p className="text-xs font-black text-blue-dark truncate">
                        {planNameDisplay}
                      </p>
                    </div>
                  </div>
                )}

                {resolvedRole === 'student' && (
                  <div className="flex items-center gap-3 p-3.5 rounded-2xl bg-gray-50 border border-gray-100">
                    <Layers size={18} className="text-blue-light shrink-0" />
                    <div className="min-w-0">
                      <p className="text-[0.65rem] font-bold text-gray-400">المجموعة المدرسية</p>
                      <p className="text-xs font-black text-blue-dark truncate">
                        {groupNameDisplay || 'غير معيّن لمجموعة بعد'}
                      </p>
                    </div>
                  </div>
                )}

                {userData?.subscriptionExpiry && (
                  <div className="p-3.5 rounded-2xl bg-gray-50 border border-gray-100 space-y-2">
                    <div className="flex items-center gap-2 text-xs font-bold text-gray-500">
                      <Clock size={15} className="text-blue-light shrink-0" />
                      <span>
                        ينتهي في:{' '}
                        <strong className="text-blue-dark">
                          {formatDisplayDate(userData.subscriptionExpiry)}
                        </strong>
                      </span>
                    </div>
                    {subscriptionStatus === 'active' && (
                      <CountdownTimer
                        expiryDate={String(userData.subscriptionExpiry)}
                        showTitle={false}
                      />
                    )}
                  </div>
                )}

                {userData?.lastPaymentDate && (
                  <p className="text-[0.7rem] font-bold text-gray-400 px-1 font-Tajawal">
                    آخر تفعيل: {formatDisplayDate(userData.lastPaymentDate)}
                  </p>
                )}

                {resolvedRole === 'parent' && (
                  <Link
                    to="/dashboard?tab=children"
                    className="flex items-center justify-center gap-2 w-full rounded-2xl border border-blue-100 bg-blue-50/50 py-2.5 px-4 text-xs font-black text-blue-brand hover:bg-blue-50 transition-colors"
                  >
                    <Users size={15} />
                    <span>إدارة ومتابعة الأبناء</span>
                  </Link>
                )}
              </div>
            )}
          </div>

          {/* Read-Only Sign-in Methods & Created At */}
          <div className="bg-white rounded-3xl border border-gray-100 p-6 shadow-xl shadow-gray-200/40 space-y-3">
            <h3 className="font-black text-[0.85rem] uppercase tracking-widest text-gray-400">
              طرق الدخول
            </h3>
            <div className="flex flex-wrap gap-2">
              {authProviders.hasPassword && (
                <span className="inline-flex items-center gap-1.5 rounded-xl bg-gray-50 border border-gray-100 px-3 py-1.5 text-xs font-bold text-blue-dark">
                  <KeyRound size={13} className="text-blue-light" />
                  <span>كلمة المرور</span>
                </span>
              )}
              {authProviders.hasGoogle && (
                <span className="inline-flex items-center gap-1.5 rounded-xl bg-gray-50 border border-gray-100 px-3 py-1.5 text-xs font-bold text-blue-dark">
                  <Shield size={13} className="text-emerald-600" />
                  <span>حساب Google</span>
                </span>
              )}
            </div>
            {Boolean(createdAtValue) && (
              <p className="text-[0.72rem] font-bold text-gray-400 pt-1 font-Tajawal">
                تاريخ الانضمام: {formatDisplayDate(createdAtValue)}
              </p>
            )}
          </div>
        </aside>

        {/* Main Forms Content */}
        <div className="lg:col-span-8 space-y-8">
          <div className="bg-white rounded-[32px] border border-gray-100 shadow-xl shadow-gray-200/40 overflow-hidden">
            <div className="bg-gradient-to-br from-blue-dark to-blue-mid p-8 text-white">
              <h3 className="text-lg font-black">المعلومات الأساسية والشخصية</h3>
              <p className="text-white/60 text-xs mt-1 font-Tajawal">
                حدّث بياناتك الشخصية بدقة؛ الحقول الحساسة محمية ولا تتغير إلا عبر الإدارة
              </p>
            </div>

            <div className="p-8">
              {loadError && (
                <div className="mb-6 flex items-center gap-3 rounded-2xl bg-red-50 p-4 text-red-700 font-bold border border-red-100">
                  <AlertTriangle size={20} className="shrink-0" />
                  <span>{loadError}</span>
                </div>
              )}

              {resolvedRole === 'admin' && !hasUserDoc && !loading && (
                <div className="mb-6 flex items-start gap-3 rounded-2xl border border-blue-100 bg-blue-50/50 p-4 text-xs font-bold text-blue-dark font-Tajawal leading-relaxed">
                  <Shield size={18} className="shrink-0 mt-0.5 text-blue-light" />
                  <span>
                    حساب الإدارة المبدئي لا يملك وثيقة بيانات في قاعدة المستخدمين؛ لذلك يقتصر التحديث هنا على الاسم الظاهر في جلسة المصادقة والشريط الجانبي دون إنشاء وثيقة أو تغيير الصلاحيات.
                  </span>
                </div>
              )}

              {success && (
                <div className="mb-6 flex items-center gap-3 rounded-2xl bg-emerald-50 p-4 text-emerald-700 font-bold border border-emerald-100 animate-in slide-in-from-top">
                  <CheckCircle size={20} /> تم حفظ التغييرات بنجاح
                </div>
              )}

              <form onSubmit={handleUpdate} className="space-y-8">
                {/* Unified First & Last Name */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                  <div className="space-y-2">
                    <label className="text-[0.7rem] font-bold text-gray-400 uppercase tracking-widest px-1">
                      الاسم
                    </label>
                    <div className="relative">
                      <input
                        value={formData.firstName}
                        onChange={(e) =>
                          setFormData((prev) => ({
                            ...prev,
                            firstName: e.target.value,
                            displayName: `${e.target.value} ${prev.lastName}`.trim(),
                          }))
                        }
                        type="text"
                        required
                        maxLength={70}
                        placeholder="الاسم الأول"
                        className="w-full rounded-2xl border border-gray-100 bg-gray-50 p-3.5 pr-10 text-[0.92rem] font-bold outline-none focus:border-blue-light focus:bg-white transition-all shadow-inner"
                      />
                      <User
                        className="absolute right-3.5 top-1/2 -translate-y-1/2 text-gray-300"
                        size={18}
                      />
                    </div>
                  </div>

                  <div className="space-y-2">
                    <label className="text-[0.7rem] font-bold text-gray-400 uppercase tracking-widest px-1">
                      اللقب
                    </label>
                    <div className="relative">
                      <input
                        value={formData.lastName}
                        onChange={(e) =>
                          setFormData((prev) => ({
                            ...prev,
                            lastName: e.target.value,
                            displayName: `${prev.firstName} ${e.target.value}`.trim(),
                          }))
                        }
                        type="text"
                        required
                        maxLength={70}
                        placeholder="اسم العائلة / اللقب"
                        className="w-full rounded-2xl border border-gray-100 bg-gray-50 p-3.5 pr-10 text-[0.92rem] font-bold outline-none focus:border-blue-light focus:bg-white transition-all shadow-inner"
                      />
                      <User
                        className="absolute right-3.5 top-1/2 -translate-y-1/2 text-gray-300"
                        size={18}
                      />
                    </div>
                  </div>
                </div>

                {/* Protected Read-Only Identifiers */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                  <div className="space-y-2">
                    <label className="text-[0.7rem] font-bold text-gray-400 uppercase tracking-widest px-1">
                      رقم الهاتف
                    </label>
                    <div className="relative">
                      <input
                        readOnly
                        disabled
                        value={readonlyPhone}
                        type="tel"
                        dir="ltr"
                        className="w-full rounded-2xl border border-gray-50 bg-gray-50 p-3.5 pr-10 text-left font-sans text-[0.92rem] font-bold text-gray-400 outline-none cursor-not-allowed shadow-inner"
                        placeholder="+216"
                      />
                      <Smartphone
                        className="absolute right-3.5 top-1/2 -translate-y-1/2 text-gray-300"
                        size={18}
                      />
                    </div>
                    <p className="text-[0.68rem] text-gray-400 font-bold px-1 font-Tajawal">
                      لا يمكن تعديل رقم الهاتف مباشرة دون مصادقة إضافية؛ يرجى مراجعة الإدارة.
                    </p>
                  </div>

                  <div className="space-y-2">
                    <label className="text-[0.7rem] font-bold text-gray-400 uppercase tracking-widest px-1">
                      البريد الإلكتروني
                    </label>
                    <div className="relative">
                      <input
                        readOnly
                        disabled
                        value={emailDisplayValue}
                        type="text"
                        className="w-full rounded-2xl border border-gray-50 bg-gray-50 p-3.5 pr-10 text-[0.92rem] font-bold text-gray-400 outline-none cursor-not-allowed shadow-inner"
                      />
                      <Mail
                        className="absolute right-3.5 top-1/2 -translate-y-1/2 text-gray-300"
                        size={18}
                      />
                    </div>
                  </div>
                </div>

                {/* Account Role (Read-Only) & Role-Specific Fields */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                  <div className="space-y-2">
                    <label className="text-[0.7rem] font-bold text-gray-400 uppercase tracking-widest px-1">
                      نوع الحساب
                    </label>
                    <div className="relative">
                      <select
                        disabled
                        value={resolvedRole}
                        className="w-full rounded-2xl border border-gray-100 bg-gray-50 p-3.5 pr-10 text-[0.92rem] font-bold outline-none transition-all shadow-inner appearance-none cursor-not-allowed text-gray-500"
                      >
                        <option value="student">تلميذ</option>
                        <option value="parent">ولي أمر</option>
                        <option value="teacher">أستاذ</option>
                        <option value="admin">مدير</option>
                      </select>
                      <Shield
                        className="absolute right-3.5 top-1/2 -translate-y-1/2 text-gray-300"
                        size={18}
                      />
                    </div>
                    {resolvedRole !== 'admin' && (
                      <p className="text-[0.7rem] text-amber-600 font-bold mt-1 font-Tajawal leading-normal">
                        ⚠️ لا يمكن تغيير نوع الحساب إلا من قبل مدير النظام.
                      </p>
                    )}
                  </div>

                  {resolvedRole === 'teacher' && (
                    <div className="space-y-2">
                      <label className="text-[0.7rem] font-bold text-gray-400 uppercase tracking-widest px-1">
                        المادة
                      </label>
                      <div className="relative">
                        <input
                          value={formData.subject}
                          onChange={(e) =>
                            setFormData((prev) => ({ ...prev, subject: e.target.value }))
                          }
                          type="text"
                          required
                          maxLength={100}
                          className="w-full rounded-2xl border border-gray-100 bg-gray-50 p-3.5 pr-10 text-[0.92rem] font-bold outline-none focus:border-blue-light focus:bg-white transition-all shadow-inner"
                          placeholder="المادة التي تدرّسها"
                        />
                        <GraduationCap
                          className="absolute right-3.5 top-1/2 -translate-y-1/2 text-gray-300"
                          size={18}
                        />
                      </div>
                    </div>
                  )}

                  {resolvedRole === 'student' && (
                    <div className="space-y-2">
                      <label className="text-[0.7rem] font-bold text-gray-400 uppercase tracking-widest px-1">
                        تاريخ الميلاد
                      </label>
                      <div className="relative">
                        <input
                          value={formData.birthDate}
                          onChange={(e) =>
                            setFormData((prev) => ({ ...prev, birthDate: e.target.value }))
                          }
                          type="date"
                          className="w-full rounded-2xl border border-gray-100 bg-gray-50 p-3.5 pr-10 text-[0.92rem] font-bold outline-none focus:border-blue-light focus:bg-white transition-all shadow-inner"
                        />
                        <Calendar
                          className="absolute right-3.5 top-1/2 -translate-y-1/2 text-gray-300"
                          size={18}
                        />
                      </div>
                    </div>
                  )}

                  {(resolvedRole !== 'admin' || hasUserDoc) && (
                    <div className="space-y-2">
                      <label className="text-[0.7rem] font-bold text-gray-400 uppercase tracking-widest px-1">
                        الولاية
                      </label>
                      <div className="relative">
                        <select
                          value={formData.wilaya}
                          onChange={(e) =>
                            setFormData((prev) => ({ ...prev, wilaya: e.target.value }))
                          }
                          className="w-full rounded-2xl border border-gray-100 bg-gray-50 p-3.5 pr-10 text-[0.92rem] font-bold outline-none focus:border-blue-light focus:bg-white transition-all shadow-inner appearance-none cursor-pointer"
                        >
                          <option value="">اختر الولاية</option>
                          {TUNISIAN_GOVERNORATES.map((gov) => (
                            <option key={gov} value={gov}>
                              {gov}
                            </option>
                          ))}
                        </select>
                        <MapPin
                          className="absolute right-3.5 top-1/2 -translate-y-1/2 text-gray-300"
                          size={18}
                        />
                      </div>
                    </div>
                  )}

                  {(resolvedRole !== 'admin' || hasUserDoc) && (
                    <div className="space-y-2">
                      <label className="text-[0.7rem] font-bold text-gray-400 uppercase tracking-widest px-1">
                        المعتمدية / المدينة
                      </label>
                      <div className="relative">
                        <input
                          value={formData.moughataa}
                          onChange={(e) =>
                            setFormData((prev) => ({ ...prev, moughataa: e.target.value }))
                          }
                          type="text"
                          maxLength={80}
                          placeholder="مثال: أريانة المدينة"
                          className="w-full rounded-2xl border border-gray-100 bg-gray-50 p-3.5 pr-10 text-[0.92rem] font-bold outline-none focus:border-blue-light focus:bg-white transition-all shadow-inner"
                        />
                        <MapPin
                          className="absolute right-3.5 top-1/2 -translate-y-1/2 text-gray-300"
                          size={18}
                        />
                      </div>
                    </div>
                  )}

                  {(resolvedRole !== 'admin' || hasUserDoc) && (
                    <div className="space-y-2">
                      <label className="text-[0.7rem] font-bold text-gray-400 uppercase tracking-widest px-1">
                        العنوان
                      </label>
                      <div className="relative">
                        <input
                          value={formData.address}
                          onChange={(e) =>
                            setFormData((prev) => ({ ...prev, address: e.target.value }))
                          }
                          type="text"
                          maxLength={200}
                          placeholder="الحي / الشارع"
                          className="w-full rounded-2xl border border-gray-100 bg-gray-50 p-3.5 pr-10 text-[0.92rem] font-bold outline-none focus:border-blue-light focus:bg-white transition-all shadow-inner"
                        />
                        <Home
                          className="absolute right-3.5 top-1/2 -translate-y-1/2 text-gray-300"
                          size={18}
                        />
                      </div>
                    </div>
                  )}

                  {resolvedRole === 'student' && (
                    <>
                      <div className="space-y-2">
                        <label className="text-[0.7rem] font-bold text-gray-400 uppercase tracking-widest px-1">
                          المؤسسة التربوية (المدرسة / المعهد)
                        </label>
                        <div className="relative">
                          <input
                            value={formData.school}
                            onChange={(e) =>
                              setFormData((prev) => ({ ...prev, school: e.target.value }))
                            }
                            type="text"
                            maxLength={120}
                            placeholder="اسم المدرسة أو المعهد"
                            className="w-full rounded-2xl border border-gray-100 bg-gray-50 p-3.5 pr-10 text-[0.92rem] font-bold outline-none focus:border-blue-light focus:bg-white transition-all shadow-inner"
                          />
                          <Building2
                            className="absolute right-3.5 top-1/2 -translate-y-1/2 text-gray-300"
                            size={18}
                          />
                        </div>
                      </div>

                      <div className="space-y-2">
                        <label className="text-[0.7rem] font-bold text-gray-400 uppercase tracking-widest px-1">
                          اسم الولي
                        </label>
                        <div className="relative">
                          <input
                            value={formData.parentFirstName}
                            onChange={(e) =>
                              setFormData((prev) => ({
                                ...prev,
                                parentFirstName: e.target.value,
                              }))
                            }
                            type="text"
                            maxLength={70}
                            placeholder="الاسم الأول للولي"
                            className="w-full rounded-2xl border border-gray-100 bg-gray-50 p-3.5 pr-10 text-[0.92rem] font-bold outline-none focus:border-blue-light focus:bg-white transition-all shadow-inner"
                          />
                          <Users
                            className="absolute right-3.5 top-1/2 -translate-y-1/2 text-gray-300"
                            size={18}
                          />
                        </div>
                      </div>

                      <div className="space-y-2">
                        <label className="text-[0.7rem] font-bold text-gray-400 uppercase tracking-widest px-1">
                          لقب الولي
                        </label>
                        <div className="relative">
                          <input
                            value={formData.parentLastName}
                            onChange={(e) =>
                              setFormData((prev) => ({
                                ...prev,
                                parentLastName: e.target.value,
                              }))
                            }
                            type="text"
                            maxLength={70}
                            placeholder="لقب الولي"
                            className="w-full rounded-2xl border border-gray-100 bg-gray-50 p-3.5 pr-10 text-[0.92rem] font-bold outline-none focus:border-blue-light focus:bg-white transition-all shadow-inner"
                          />
                          <Users
                            className="absolute right-3.5 top-1/2 -translate-y-1/2 text-gray-300"
                            size={18}
                          />
                        </div>
                      </div>

                      <div className="space-y-2 md:col-span-2">
                        <label className="text-[0.7rem] font-bold text-gray-400 uppercase tracking-widest px-1">
                          المستوى الدراسي
                        </label>
                        <div className="relative">
                          <select
                            disabled={!levelAllowed}
                            value={formData.level}
                            onChange={(e) =>
                              setFormData((prev) => ({ ...prev, level: e.target.value }))
                            }
                            className={cn(
                              'w-full rounded-2xl border border-gray-100 bg-gray-50 p-3.5 pr-10 text-[0.92rem] font-bold outline-none focus:border-blue-light focus:bg-white transition-all shadow-inner appearance-none',
                              !levelAllowed ? 'cursor-not-allowed text-gray-400' : 'cursor-pointer'
                            )}
                          >
                            {Object.entries(LEVEL_LABELS).map(([val, label]) => (
                              <option key={val} value={val}>
                                {label}
                              </option>
                            ))}
                          </select>
                          <GraduationCap
                            className="absolute right-3.5 top-1/2 -translate-y-1/2 text-gray-300"
                            size={18}
                          />
                        </div>

                        {!levelAllowed ? (
                          <div className="mt-2.5 p-3.5 bg-amber-50 border border-amber-100/60 rounded-xl text-amber-700 text-xs font-semibold leading-relaxed font-Tajawal">
                            ⚠️ لا يمكن تغيير المستوى الدراسي حالياً. التغيير متاح فقط للتلاميذ من 01 جوان إلى 31 أوت. يرجى مراجعة إدارة المنصة للتعديل الفوري.
                          </div>
                        ) : (
                          <div className="mt-2.5 p-3.5 bg-emerald-50 border border-emerald-100/65 rounded-xl text-emerald-700 text-xs font-semibold leading-relaxed font-Tajawal">
                            🔔 باب تعديل المستوى الدراسي وتحديث الاشتراكات مفتوح حالياً (من 01 جوان إلى 31 أوت). يمكنك تغيير مستواك ومتابعة تقدمك بنجاح.
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </div>

                {resolvedRole === 'student' && (
                  <div className="rounded-2xl border border-blue-50 bg-blue-50/30 p-6 flex flex-col md:flex-row items-center justify-between gap-4">
                    <div>
                      <h4 className="text-sm font-black text-blue-dark">رمز التلميذ للمتابعة</h4>
                      <p className="text-[0.75rem] text-gray-500 font-bold font-Tajawal">
                        أعطِ هذا الرمز لوليك ليتمكن من متابعة تقدمك.
                      </p>
                    </div>
                    <div className="flex items-center gap-2 bg-white px-4 py-3 rounded-xl border border-blue-100 shadow-sm font-mono max-w-full">
                      <code className="text-sm font-black text-blue-brand tracking-wider truncate">
                        {auth.currentUser?.uid}
                      </code>
                      <button
                        type="button"
                        onClick={handleCopyStudentUid}
                        aria-label="نسخ رمز التلميذ"
                        className="p-1.5 hover:bg-gray-100 rounded-lg transition-colors text-blue-light shrink-0"
                      >
                        <Copy size={15} />
                      </button>
                    </div>
                  </div>
                )}

                <div className="pt-8 border-t border-gray-50 flex justify-end">
                  <button
                    disabled={saving || loading}
                    type="submit"
                    className="group relative flex items-center gap-3 rounded-2xl bg-blue-light px-12 py-4 font-black text-white hover:bg-blue-brand transition-all shadow-xl shadow-blue-500/25 disabled:opacity-50 overflow-hidden"
                  >
                    <div className="absolute inset-0 bg-white/10 translate-y-full group-hover:translate-y-0 transition-transform duration-300" />
                    <div className="relative flex items-center gap-3">
                      {saving ? (
                        <Loader2 className="animate-spin" size={20} />
                      ) : (
                        <Save size={20} />
                      )}
                      <span>حفظ التغييرات</span>
                    </div>
                  </button>
                </div>
              </form>
            </div>
          </div>

          {/* Change Password Card */}
          <div className="bg-white rounded-[32px] border border-gray-100 shadow-xl shadow-gray-200/40 overflow-hidden">
            <div className="bg-gradient-to-br from-blue-dark to-blue-mid p-8 text-white flex items-center justify-between gap-4">
              <div>
                <h3 className="text-lg font-black">تغيير كلمة المرور</h3>
                <p className="text-white/50 text-xs mt-1 font-Tajawal">
                  أدخل كلمة المرور الحالية ثم اكتب كلمة المرور الجديدة مرتين للتأكيد
                </p>
              </div>
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-white/10 text-gold-light">
                <KeyRound size={22} />
              </div>
            </div>

            <div className="p-8">
              {!hasPasswordProvider && !loading ? (
                <div className="flex items-start gap-3 rounded-2xl border border-blue-100 bg-blue-50/50 p-4 text-sm font-semibold text-blue-dark font-Tajawal">
                  <Shield size={20} className="shrink-0 mt-0.5 text-blue-light" />
                  <span>
                    تم تسجيل دخولك عبر Google دون كلمة مرور محلية. يمكنك إدارة كلمة مرور حسابك من إعدادات Google.
                  </span>
                </div>
              ) : (
                <>
                  {passwordError && (
                    <div className="mb-6 flex items-center gap-3 rounded-2xl bg-red-50 p-4 text-red-700 font-bold border border-red-100">
                      <AlertTriangle size={20} className="shrink-0" />
                      <span>{passwordError}</span>
                    </div>
                  )}

                  {passwordSuccess && (
                    <div className="mb-6 flex items-center gap-3 rounded-2xl bg-emerald-50 p-4 text-emerald-700 font-bold border border-emerald-100">
                      <CheckCircle size={20} className="shrink-0" />
                      <span>{passwordSuccess}</span>
                    </div>
                  )}

                  <form onSubmit={handlePasswordChange} className="space-y-6">
                    <div className="space-y-2">
                      <label className="text-[0.7rem] font-bold text-gray-400 uppercase tracking-widest px-1">
                        كلمة المرور القديمة
                      </label>
                      <div className="relative">
                        <input
                          type={showCurrentPwd ? 'text' : 'password'}
                          value={currentPassword}
                          onChange={(e) => {
                            setCurrentPassword(e.target.value);
                            if (passwordError) setPasswordError(null);
                          }}
                          dir="ltr"
                          placeholder="••••••••"
                          autoComplete="current-password"
                          required
                          className="w-full rounded-2xl border border-gray-100 bg-gray-50 p-3.5 pr-10 pl-12 text-left font-sans text-[0.92rem] font-bold outline-none focus:border-blue-light focus:bg-white transition-all shadow-inner"
                        />
                        <Lock
                          className="absolute right-3.5 top-1/2 -translate-y-1/2 text-gray-300"
                          size={18}
                        />
                        <button
                          type="button"
                          aria-label={showCurrentPwd ? 'إخفاء كلمة المرور' : 'إظهار كلمة المرور'}
                          onClick={() => setShowCurrentPwd((prev) => !prev)}
                          className="absolute left-3 top-1/2 -translate-y-1/2 flex h-8 w-8 items-center justify-center rounded-lg text-gray-400 hover:bg-gray-200/60 hover:text-blue-brand transition-colors"
                        >
                          {showCurrentPwd ? <EyeOff size={18} /> : <Eye size={18} />}
                        </button>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                      <div className="space-y-2">
                        <label className="text-[0.7rem] font-bold text-gray-400 uppercase tracking-widest px-1">
                          كلمة المرور الجديدة
                        </label>
                        <div className="relative">
                          <input
                            type={showNewPwd ? 'text' : 'password'}
                            value={newPassword}
                            onChange={(e) => {
                              setNewPassword(e.target.value);
                              if (passwordError) setPasswordError(null);
                            }}
                            dir="ltr"
                            placeholder="6 أحرف على الأقل"
                            autoComplete="new-password"
                            minLength={6}
                            required
                            className="w-full rounded-2xl border border-gray-100 bg-gray-50 p-3.5 pr-10 pl-12 text-left font-sans text-[0.92rem] font-bold outline-none focus:border-blue-light focus:bg-white transition-all shadow-inner"
                          />
                          <KeyRound
                            className="absolute right-3.5 top-1/2 -translate-y-1/2 text-gray-300"
                            size={18}
                          />
                          <button
                            type="button"
                            aria-label={showNewPwd ? 'إخفاء كلمة المرور' : 'إظهار كلمة المرور'}
                            onClick={() => setShowNewPwd((prev) => !prev)}
                            className="absolute left-3 top-1/2 -translate-y-1/2 flex h-8 w-8 items-center justify-center rounded-lg text-gray-400 hover:bg-gray-200/60 hover:text-blue-brand transition-colors"
                          >
                            {showNewPwd ? <EyeOff size={18} /> : <Eye size={18} />}
                          </button>
                        </div>
                      </div>

                      <div className="space-y-2">
                        <label className="text-[0.7rem] font-bold text-gray-400 uppercase tracking-widest px-1">
                          تأكيد كلمة المرور الجديدة
                        </label>
                        <div className="relative">
                          <input
                            type={showConfirmPwd ? 'text' : 'password'}
                            value={confirmNewPassword}
                            onChange={(e) => {
                              setConfirmNewPassword(e.target.value);
                              if (passwordError) setPasswordError(null);
                            }}
                            dir="ltr"
                            placeholder="أعد كتابة كلمة المرور الجديدة"
                            autoComplete="new-password"
                            minLength={6}
                            required
                            className={cn(
                              'w-full rounded-2xl border bg-gray-50 p-3.5 pr-10 pl-12 text-left font-sans text-[0.92rem] font-bold outline-none focus:bg-white transition-all shadow-inner',
                              confirmNewPassword && confirmNewPassword !== newPassword
                                ? 'border-red-300 focus:border-red-400'
                                : 'border-gray-100 focus:border-blue-light'
                            )}
                          />
                          <KeyRound
                            className="absolute right-3.5 top-1/2 -translate-y-1/2 text-gray-300"
                            size={18}
                          />
                          <button
                            type="button"
                            aria-label={showConfirmPwd ? 'إخفاء كلمة المرور' : 'إظهار كلمة المرور'}
                            onClick={() => setShowConfirmPwd((prev) => !prev)}
                            className="absolute left-3 top-1/2 -translate-y-1/2 flex h-8 w-8 items-center justify-center rounded-lg text-gray-400 hover:bg-gray-200/60 hover:text-blue-brand transition-colors"
                          >
                            {showConfirmPwd ? <EyeOff size={18} /> : <Eye size={18} />}
                          </button>
                        </div>
                        {confirmNewPassword && confirmNewPassword !== newPassword && (
                          <p className="text-[0.7rem] font-bold text-red-500 px-1 font-Tajawal">
                            كلمتا المرور غير متطابقتين
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="pt-6 border-t border-gray-50 flex justify-end">
                      <button
                        disabled={changingPassword || loading}
                        type="submit"
                        className="group relative flex items-center gap-3 rounded-2xl bg-blue-dark px-10 py-4 font-black text-white hover:bg-blue-brand transition-all shadow-xl shadow-blue-900/15 disabled:opacity-50 overflow-hidden"
                      >
                        <div className="relative flex items-center gap-3">
                          {changingPassword ? (
                            <Loader2 className="animate-spin" size={20} />
                          ) : (
                            <KeyRound size={20} />
                          )}
                          <span>تحديث كلمة المرور</span>
                        </div>
                      </button>
                    </div>
                  </form>
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
