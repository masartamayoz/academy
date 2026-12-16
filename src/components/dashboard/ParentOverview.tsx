import React, { useState, useEffect, useRef } from 'react';
import { initializeApp, deleteApp } from 'firebase/app';
import { auth, db, firebaseConfig, functions, OperationType, reportFirestoreListenerError } from '@/src/lib/firebase';
import { uploadReceiptImage } from '@/src/lib/cloudinaryService';
import { buildClientPhoneVariants, normalizePhoneClient } from '@/src/lib/phoneUtils';
import { isCloudFunctionUnavailableError } from '@/src/lib/phoneAuth';
import { collection, query, where, getDocs, doc, getDoc, addDoc, setDoc, deleteDoc, serverTimestamp, onSnapshot, limit, initializeFirestore } from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import { User, getAuth, createUserWithEmailAndPassword, updateProfile, deleteUser, signOut } from 'firebase/auth';
import { 
  Users, 
  History, 
  Loader2, 
  Calendar,
  Wallet,
  Bell,
  Trash2,
  AlertCircle,
  Video,
  Search,
  TrendingUp,
  ArrowRight,
  ShieldCheck,
  CheckCircle2,
  Clock,
  Lock,
  ExternalLink,
  Plus,
  Receipt,
  Upload,
  Image as ImageIcon,
  Rocket,
  LayoutDashboard,
  CreditCard,
  Copy,
  Share2,
  X,
  Info,
  BookOpen,
  FileText,
  Play,
  Download,
  Award,
  Sun,
  File,
  GraduationCap,
  Sparkles,
  ChevronDown,
  Check
} from 'lucide-react';
import { cn, formatContentTitle } from '@/src/lib/utils';
import { Link, useSearchParams } from 'react-router-dom';
import { motion, AnimatePresence } from 'motion/react';
import { toast } from 'sonner';
import CountdownTimer from '../common/CountdownTimer';
import LessonMiniature from '../common/LessonMiniature';
import LockedLessonModal from '../common/LockedLessonModal';
import { useContentAccess } from '@/src/lib/accessControl';
import { mergeCatalogWithFreeVideos, normalizeLevelCode } from '@/src/lib/videoCatalog';

import { SUBSCRIPTION_PLANS, PAYMENT_METHODS, TUNISIAN_GOVERNORATES } from '@/src/constants';

interface Props {
  activeTab: string;
  userData: any;
  user: User;
}

export default function ParentOverview({ activeTab, userData, user }: Props) {
  const [searchParams, setSearchParams] = useSearchParams();
  const [children, setChildren] = useState<any[]>([]);
  const [attendanceData, setAttendanceData] = useState<Record<string, any[]>>({});
  const [childSchedules, setChildSchedules] = useState<Record<string, any>>({});
  const [childSessions, setChildSessions] = useState<Record<string, any[]>>({});
  const [myReceipts, setMyReceipts] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [showLinkModal, setShowLinkModal] = useState(false);
  const [childIdInput, setChildIdInput] = useState('');
  const [linking, setLinking] = useState(false);
  const [linkError, setLinkError] = useState('');
  const [walletData, setWalletData] = useState<any>(null);
  const [receiptFile, setReceiptFile] = useState('');
  const [uploadingReceipt, setUploadingReceipt] = useState(false);
  const [selectedChildForReceipt, setSelectedChildForReceipt] = useState('');
  const [selectedPlanForSub, setSelectedPlanForSub] = useState<any>(null);
  const [selectedMethod, setSelectedMethod] = useState<string>('');
  const [showCreateChildModal, setShowCreateChildModal] = useState(false);
  const [newChild, setNewChild] = useState({
    firstName: '',
    lastName: '',
    email: '',
    password: '',
    phone: '',
    userType: 'student' as const,
    subject: 'الرياضيات',
    level: '7',
    address: '',
    group: '',
    birthDate: '',
    wilaya: ''
  });
  const [createdChildCredentials, setCreatedChildCredentials] = useState<{
    displayName: string;
    email: string;
    phone: string;
    password: string;
  } | null>(null);
  const [selectedChildForDetails, setSelectedChildForDetails] = useState<any>(null);
  const [detailsModalTab, setDetailsModalTab] = useState<'info' | 'attendance' | 'schedule'>('info');

  // Lessons tab states
  const [selectedChildIdForLessons, setSelectedChildIdForLessons] = useState<string>('');
  const [selectedLevelForLessons, setSelectedLevelForLessons] = useState<string>('7');
  const [lessonsType, setLessonsType] = useState<string>('lesson');
  const [lessonsContent, setLessonsContent] = useState<any[]>([]);
  const [lessonsLoading, setLessonsLoading] = useState<boolean>(false);
  const [lessonsSearchTerm, setLessonsSearchTerm] = useState<string>('');
  const [selectedSubjectForLessons, setSelectedSubjectForLessons] = useState<string>('all');
  const [isChildDropdownOpen, setIsChildDropdownOpen] = useState<boolean>(false);
  const [lockedPromptItem, setLockedPromptItem] = useState<any | null>(null);
  const childSelectorRef = useRef<HTMLDivElement>(null);
  const [lessonsViewerItem, setLessonsViewerItem] = useState<any | null>(null);
  const [lessonsActiveRes, setLessonsActiveRes] = useState<{type: 'video' | 'pdf', url: string, name: string} | null>(null);

  // Default the child ID and level when children are loaded
  useEffect(() => {
    if (children.length > 0 && !selectedChildIdForLessons) {
      setSelectedChildIdForLessons(children[0].childId);
      if (children[0].childData?.level) {
        setSelectedLevelForLessons(children[0].childData.level);
      }
    }
  }, [children, selectedChildIdForLessons]);

  // Compute active child based on chosen ID
  const activeLessonsChild = children.find(c => c.childId === selectedChildIdForLessons) || (children.length > 0 ? children[0] : null);

  // Sync level whenever active child changes
  useEffect(() => {
    if (activeLessonsChild?.childData?.level) {
      setSelectedLevelForLessons(activeLessonsChild.childData.level);
    }
  }, [selectedChildIdForLessons, activeLessonsChild]);

  // Reset subject filter when child, level, or category changes
  useEffect(() => {
    setSelectedSubjectForLessons('all');
  }, [selectedChildIdForLessons, selectedLevelForLessons, lessonsType]);

  // Close unified child selector on outside click or Escape
  useEffect(() => {
    if (!isChildDropdownOpen) return;
    const handleOutsideClick = (event: MouseEvent) => {
      if (childSelectorRef.current && !childSelectorRef.current.contains(event.target as Node)) {
        setIsChildDropdownOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setIsChildDropdownOpen(false);
    };
    document.addEventListener('mousedown', handleOutsideClick);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isChildDropdownOpen]);

  // Memoize childUserObj for useContentAccess (preserving child's actual level so another level never appears subscribed)
  const childUserObj = React.useMemo(() => {
    const parentUid = user?.uid || userData?.uid || userData?.id;
    const parentEmail = user?.email || userData?.email;

    if (!activeLessonsChild) {
      return {
        level: '',
        uid: parentUid || 'parent_preview',
        id: parentUid || 'parent_preview',
        email: parentEmail || '',
        userType: 'parent',
        parentId: parentUid,
        parentEmail: parentEmail
      };
    }
    return {
      ...activeLessonsChild.childData,
      level: activeLessonsChild.childData?.level || '',
      uid: activeLessonsChild.childId,
      id: activeLessonsChild.childId,
      parentId: parentUid,
      parentEmail: parentEmail
    };
  }, [activeLessonsChild, user, userData]);

  const { isLevelAccessible, hasAccess, hasEntitlementGrant, entitlementsVersion, rules, freeOffers } = useContentAccess(childUserObj);

  // Helper function to extract YouTube ID
  const extractYTId = (url: string) => {
    const m = (url || '').match(/(?:v=|youtu\.be\/|embed\/)([a-zA-Z0-9_-]{11})/);
    return m ? m[1] : null;
  };

  // Fetch lessons for selected level (scoped to free content unless subscribed child matches targetLevel or granted free access)
  useEffect(() => {
    if (activeTab !== 'lessons') return;

    let isMounted = true;
    const loadChildLessons = async () => {
      setLessonsLoading(true);
      try {
        const rawLevel = selectedLevelForLessons || activeLessonsChild?.childData?.level || '7';
        const targetLevel = normalizeLevelCode(rawLevel) || '7';
        const role = userData?.userType || 'parent';
        const hasSubscribedChildForLevel = children.some(
          (c) =>
            c.childData?.subscriptionStatus === 'active' &&
            normalizeLevelCode(c.childData?.level || '') === String(targetLevel)
        );
        const hasServerVideoAccess =
          role === 'admin' ||
          role === 'teacher' ||
          hasSubscribedChildForLevel ||
          hasEntitlementGrant(String(targetLevel));

        let docs: any[] = [];
        const fetchCatalogAndFreeFallback = async () => {
          const [catalogSnap, freeSnap] = await Promise.all([
            getDocs(
              query(
                collection(db, 'videoCatalog'),
                where('level', '==', String(targetLevel))
              )
            ).catch((catErr) => {
              console.warn('Parent videoCatalog query warning:', catErr);
              return null;
            }),
            getDocs(
              query(
                collection(db, 'videos'),
                where('level', '==', String(targetLevel)),
                where('type', '==', lessonsType),
                where('isFree', '==', true)
              )
            ),
          ]);
          const catalogDocs = catalogSnap
            ? catalogSnap.docs.map((d) => ({ id: d.id, ...d.data() }))
            : [];
          const freeDocs = freeSnap.docs.map((d) => ({ id: d.id, ...d.data() }));
          return mergeCatalogWithFreeVideos(catalogDocs, freeDocs, lessonsType);
        };

        if (hasServerVideoAccess) {
          try {
            const snap = await getDocs(
              query(
                collection(db, 'videos'),
                where('level', '==', String(targetLevel)),
                where('type', '==', lessonsType)
              )
            );
            docs = snap.docs.map(d => ({ id: d.id, ...d.data() }));
            docs.sort((a: any, b: any) => {
              if (a.order !== undefined && b.order !== undefined && a.order !== b.order) {
                return a.order - b.order;
              }
              const timeA = a.createdAt?.toMillis?.() || a.createdAt || 0;
              const timeB = b.createdAt?.toMillis?.() || b.createdAt || 0;
              return timeB - timeA;
            });
          } catch (videoErr: any) {
            const errCode = String(videoErr?.code || '').toLowerCase();
            if (errCode.includes('permission-denied') || String(videoErr?.message || '').toLowerCase().includes('permission')) {
              console.warn('Parent full videos query fallback to catalog:', videoErr);
              docs = await fetchCatalogAndFreeFallback();
            } else {
              throw videoErr;
            }
          }
        } else {
          docs = await fetchCatalogAndFreeFallback();
        }

        if (isMounted) {
          setLessonsContent(docs);
        }
      } catch (err) {
        console.error('Error loading lessons:', err);
        if (isMounted) setLessonsContent([]);
      } finally {
        if (isMounted) setLessonsLoading(false);
      }
    };

    loadChildLessons();
    return () => {
      isMounted = false;
    };
  }, [selectedLevelForLessons, lessonsType, activeTab, children, userData?.userType, rules, freeOffers, entitlementsVersion]);

  // Handle active resource update for video/PDF player
  useEffect(() => {
    if (lessonsViewerItem) {
      const vUrls = lessonsViewerItem.videoUrls || (lessonsViewerItem.videoUrl ? [lessonsViewerItem.videoUrl] : []);
      if (vUrls.length > 0 && vUrls[0]) {
        setLessonsActiveRes({ type: 'video', url: vUrls[0], name: 'شرح الفيديو' });
      } else if (lessonsViewerItem.pdfText) {
        setLessonsActiveRes({ type: 'pdf', url: lessonsViewerItem.pdfText, name: 'الوثيقة التعليمية' });
      } else if (lessonsViewerItem.pdfSolution) {
        setLessonsActiveRes({ type: 'pdf', url: lessonsViewerItem.pdfSolution, name: 'الإصلاح النموذجي' });
      }
    } else {
      setLessonsActiveRes(null);
    }
  }, [lessonsViewerItem]);

  useEffect(() => {
    const targetUid = user?.uid;
    if (!targetUid) return;

    let disposed = false;
    const isCallbackCurrent = () => !disposed && (auth.currentUser?.uid || '') === targetUid;

    // 1. Snapshot for parent's wallet
    const unsubWallet = onSnapshot(doc(db, 'wallets', targetUid), (snap) => {
      if (!isCallbackCurrent()) return;
      if (snap.exists()) setWalletData(snap.data());
    }, (err) => {
      if (!isCallbackCurrent()) return;
      reportFirestoreListenerError(err, OperationType.GET, `wallets/${targetUid}`);
    });

    // 2. Snapshot for parentChildren links
    const unsubChildren = onSnapshot(query(collection(db, 'parentChildren'), where('parentId', '==', targetUid)), async (snap) => {
      if (!isCallbackCurrent()) return;
      setLoading(true);
      const list = [];
      const att: Record<string, any[]> = {};
      const schedules: Record<string, any> = {};
      const sessions: Record<string, any[]> = {};

      // Deduplicate by childId (preferring canonical ${parentId}_${childId} doc IDs) and self-heal legacy auto-ID links
      const canonicalIdsPresent = new Set(snap.docs.map((docItem) => docItem.id));
      const dedupedLinks = new Map<string, { linkDocId: string; link: Record<string, any> }>();

      for (const d of snap.docs) {
        const link = d.data() as Record<string, any>;
        const cId = String(link?.childId || '').trim();
        if (!cId) continue;
        const canonicalId = `${targetUid}_${cId}`;
        const existingEntry = dedupedLinks.get(cId);
        if (!existingEntry || d.id === canonicalId) {
          dedupedLinks.set(cId, { linkDocId: d.id, link });
        }
      }

      for (const [childId, entry] of dedupedLinks.entries()) {
        if (!isCallbackCurrent()) return;
        const { linkDocId, link } = entry;
        const canonicalId = `${targetUid}_${childId}`;
        let activeLinkId = linkDocId;

        if (linkDocId !== canonicalId && link.parentId === targetUid) {
          try {
            if (!canonicalIdsPresent.has(canonicalId)) {
              const canonicalRef = doc(db, 'parentChildren', canonicalId);
              const existingCanonical = await getDoc(canonicalRef).catch(() => null);
              if (!isCallbackCurrent()) return;
              if (!existingCanonical?.exists()) {
                await setDoc(canonicalRef, {
                  parentId: targetUid,
                  childId,
                  migratedFromLinkId: linkDocId,
                  createdAt: link.createdAt || serverTimestamp(),
                });
              }
            }
            activeLinkId = canonicalId;
            await deleteDoc(doc(db, 'parentChildren', linkDocId)).catch((delErr) =>
              console.warn(`Could not remove legacy link ${linkDocId}:`, delErr)
            );
          } catch (migErr) {
            console.warn(`Could not canonicalize link ${linkDocId} for child ${childId}:`, migErr);
          }
        }

        if (!isCallbackCurrent()) return;

        try {
          const cSnap = await getDoc(doc(db, 'users', childId));
          if (!isCallbackCurrent()) return;
          if (cSnap.exists()) {
            const childData = cSnap.data();
            list.push({ linkId: activeLinkId, ...link, childId, childData });

            const isChildSub = childData.subscriptionStatus === 'active';

            if (isChildSub) {
              // Fetch attendance
              try {
                const attQ = query(
                  collection(db, 'attendance'), 
                  where('userId', '==', childId),
                  limit(50)
                );
                const attSnap = await getDocs(attQ);
                if (!isCallbackCurrent()) return;
                att[childId] = attSnap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
              } catch (err) {
                console.warn(`Failed to fetch attendance for ${childId}:`, err);
              }

              // Fetch group/schedule
              if (childData.group) {
                try {
                  const gQuery = query(collection(db, 'groups'), where('name', '==', childData.group));
                  const gSnap = await getDocs(gQuery);
                  if (!isCallbackCurrent()) return;
                  if (!gSnap.empty) {
                    const gInfo = { id: gSnap.docs[0].id, ...gSnap.docs[0].data() };
                    schedules[childId] = gInfo;

                    if (childData.level) {
                      const sQuery = query(
                        collection(db, 'teacherSessions'),
                        where('level', '==', String(childData.level)),
                        where('groupName', '==', String(childData.group)),
                        where('status', 'in', ['scheduled', 'completed'])
                      );
                      const sSnap = await getDocs(sQuery);
                      if (!isCallbackCurrent()) return;
                      sessions[childId] = sSnap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
                    }
                  }
                } catch (err) {
                  console.warn(`Failed to fetch schedule for ${childId}:`, err);
                }
              }
            }
          }
        } catch (err) {
          console.warn(`Unable to sync profile for child ${childId}:`, err);
        }
      }

      if (!isCallbackCurrent()) return;
      setChildren(list);
      setAttendanceData(att);
      setChildSchedules(schedules);
      setChildSessions(sessions);
      setLoading(false);
    }, (err) => {
      if (!isCallbackCurrent()) return;
      reportFirestoreListenerError(err, OperationType.LIST, 'parentChildren');
      setLoading(false);
    });

    // 3. Snapshot for parent's uploaded receipts
    const unsubReceipts = onSnapshot(query(collection(db, 'receipts'), where('parentId', '==', targetUid)), (snap) => {
      if (!isCallbackCurrent()) return;
      setMyReceipts(snap.docs.map(doc => ({ id: doc.id, ...doc.data() })).sort((a: any, b: any) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0)));
    }, (err) => {
      if (!isCallbackCurrent()) return;
      reportFirestoreListenerError(err, OperationType.LIST, 'receipts');
    });

    const planId = searchParams.get('planId');
    if (planId) {
      const plan = SUBSCRIPTION_PLANS.find(p => p.id === planId);
      if (plan) setSelectedPlanForSub(plan);
    }

    return () => {
      disposed = true;
      unsubWallet();
      unsubChildren();
      unsubReceipts();
    };
  }, [searchParams, user?.uid]);

  // Removed old loadWallet and loadChildren logic as it's now handled in the useEffect above

  const handleFileUploadReceipt = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const inputEl = e.target;
    const file = inputEl.files?.[0];
    if (!file) return;

    if (!file.type.startsWith('image/')) {
      toast.error('يرجى اختيار صورة صالحة لوصل الدفع');
      inputEl.value = '';
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      toast.error('حجم الصورة كبير جداً (الحد الأقصى 10 ميغابايت)');
      inputEl.value = '';
      return;
    }

    setUploadingReceipt(true);
    try {
      const secureUrl = await uploadReceiptImage(file);
      setReceiptFile(secureUrl);
      toast.success('تم رفع الصورة بنجاح');
    } catch (err: any) {
      console.warn('Receipt upload warning:', err);
      toast.error(err?.message || 'فشل رفع الملف');
    } finally {
      inputEl.value = '';
      setUploadingReceipt(false);
    }
  };

  const handleUploadReceipt = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!receiptFile || !selectedChildForReceipt) {
      toast.error('يرجى اختيار التلميذ ورفع صورة الوصل');
      return;
    }

    setUploadingReceipt(true);
    try {
      const child = children.find(c => c.childId === selectedChildForReceipt);
      await addDoc(collection(db, 'receipts'), {
        userId: selectedChildForReceipt,
        parentId: user.uid,
        userName: child?.childData?.displayName || 'تلميذ',
        userEmail: child?.childData?.email || '',
        parentName: userData?.displayName || user.displayName,
        receiptURL: receiptFile,
        planName: selectedPlanForSub?.name || 'اشتراك (عبر الولي)',
        planId: selectedPlanForSub?.id || 'general',
        price: selectedPlanForSub?.price || '0',
        paymentMethod: selectedMethod,
        status: 'pending',
        createdAt: serverTimestamp()
      });
      
      toast.success('تم إرسال الوصل للمراجعة');
      setReceiptFile('');
      setSelectedChildForReceipt('');
      setSelectedPlanForSub(null);
      setSelectedMethod('');
    } catch (err) {
      const classified = reportFirestoreListenerError(err, OperationType.CREATE, 'receipts');
      toast.error(classified.userMessage || 'حدث خطأ أثناء إرسال الوصل');
    } finally {
      setUploadingReceipt(false);
    }
  };


  const handleLinkChild = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!childIdInput.trim()) return;

    setLinking(true);
    setLinkError('');
    try {
      const linkChild = httpsCallable<{ identifier: string }, { success: boolean; childId: string }>(
        functions,
        'linkChildAccount'
      );
      await linkChild({ identifier: childIdInput.trim() });

      toast.success('تم ربط الحساب بنجاح');
      setChildIdInput('');
      setShowLinkModal(false);
    } catch (err: any) {
      console.error('Linking Error:', err);
      const code = err?.code || '';
      if (code === 'functions/permission-denied') {
        setLinkError('فشل الربط بسبب نقص الصلاحيات. يرجى التأكد من أن حسابك مصنف كـ "ولي أمر".');
      } else if (
        code === 'functions/not-found' ||
        code === 'functions/already-exists' ||
        code === 'functions/failed-precondition' ||
        code === 'functions/invalid-argument'
      ) {
        setLinkError(err.message || 'تعذر ربط حساب التلميذ');
      } else {
        setLinkError('حدث خطأ أثناء محاولة الربط - ' + (err.message || 'خطأ مجهول'));
      }
    } finally {
      setLinking(false);
    }
  };

  const handleUnlink = async (linkId: string) => {
    if (!confirm('هل أنت متأكد من إلغاء متابعة هذا التلميذ؟')) return;
    try {
      await deleteDoc(doc(db, 'parentChildren', linkId));
      // loadChildren(); - no longer needed with onSnapshot
    } catch (err) {
      const classified = reportFirestoreListenerError(err, OperationType.DELETE, `parentChildren/${linkId}`);
      toast.error(classified.userMessage || 'تعذّر إلغاء ربط الحساب حالياً');
    }
  };

  const handleCreateChild = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    try {
      if (!newChild.firstName.trim() || !newChild.lastName.trim() || !newChild.email.trim() || !newChild.password.trim() || !newChild.birthDate || !newChild.wilaya) {
        toast.error('يرجى ملء جميع الحقول الإجبارية');
        setLoading(false);
        return;
      }

      if (newChild.password.length < 6) {
        toast.error('كلمة المرور ضعيفة جداً (يجب أن لا تقل عن 6 أحرف)');
        setLoading(false);
        return;
      }

      const rawPhone = newChild.phone ? newChild.phone.trim() : '';
      const userPhone = rawPhone ? normalizePhoneClient(rawPhone, '+216') : '';
      if (rawPhone && !userPhone) {
        toast.error('صيغة رقم الهاتف غير صحيحة');
        setLoading(false);
        return;
      }

      const cleanFirst = newChild.firstName.trim();
      const cleanLast = newChild.lastName.trim();
      const cleanEmail = newChild.email.trim();
      const cleanWilaya = newChild.wilaya.trim();
      const displayName = `${cleanFirst} ${cleanLast}`;

      try {
        const createChildFn = httpsCallable<
          Record<string, unknown>,
          { success: boolean; uid: string; displayName: string }
        >(functions, 'createChildAccount');

        await createChildFn({
          firstName: cleanFirst,
          lastName: cleanLast,
          email: cleanEmail,
          password: newChild.password,
          phone: userPhone,
          countryDialCode: '+216',
          level: newChild.level,
          birthDate: newChild.birthDate,
          wilaya: cleanWilaya,
          subject: newChild.subject,
          address: newChild.address,
          group: newChild.group,
        });
      } catch (fnErr: any) {
        if (!isCloudFunctionUnavailableError(fnErr)) {
          throw fnErr;
        }

        console.warn('createChildAccount unavailable, using isolated secondary-app fallback:', fnErr);

        if (userPhone) {
          try {
            const phoneVariants = buildClientPhoneVariants(rawPhone, '+216');
            if (phoneVariants.length > 0) {
              const existingPhoneSnap = await getDocs(
                query(collection(db, 'users'), where('phone', 'in', phoneVariants), limit(1))
              );
              if (!existingPhoneSnap.empty) {
                const dupErr = new Error('رقم الهاتف مستخدم بالفعل لحساب آخر') as Error & { code?: string };
                dupErr.code = 'functions/already-exists';
                throw dupErr;
              }
            }
          } catch (phoneCheckErr: any) {
            if (phoneCheckErr?.code === 'functions/already-exists') {
              throw phoneCheckErr;
            }
            // Non-fatal if users list query is restricted by strict rules
          }
        }

        const secondaryAppName = `masar_child_creator_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const secondaryApp = initializeApp(firebaseConfig, secondaryAppName);
        const secondaryAuth = getAuth(secondaryApp);
        const firestoreDbId = firebaseConfig.firestoreDatabaseId || '(default)';
        const secondaryDb = initializeFirestore(
          secondaryApp,
          { experimentalAutoDetectLongPolling: true },
          firestoreDbId
        );

        try {
          const childCred = await createUserWithEmailAndPassword(secondaryAuth, cleanEmail, newChild.password);
          const childUid = childCred.user.uid;
          let userDocCreated = false;

          try {
            await updateProfile(childCred.user, { displayName });
          } catch {
            // Non-fatal profile displayName update
          }

          const parentNameParts = String(userData?.displayName || user.displayName || '')
            .trim()
            .split(/\s+/)
            .filter(Boolean);
          const parentFirst =
            (typeof userData?.firstName === 'string' && userData.firstName.trim()) ||
            parentNameParts[0] ||
            '';
          const parentLast =
            (typeof userData?.lastName === 'string' && userData.lastName.trim()) ||
            parentNameParts.slice(1).join(' ') ||
            '';
          const parentFull =
            (typeof userData?.displayName === 'string' && userData.displayName.trim()) ||
            user.displayName ||
            `${parentFirst} ${parentLast}`.trim();

          try {
            await setDoc(doc(secondaryDb, 'users', childUid), {
              uid: childUid,
              firstName: cleanFirst,
              lastName: cleanLast,
              displayName,
              email: cleanEmail,
              phone: userPhone,
              parentFirstName: parentFirst,
              parentLastName: parentLast,
              parentName: parentFull,
              userType: 'student',
              level: String(newChild.level || '7'),
              birthDate: String(newChild.birthDate || ''),
              wilaya: cleanWilaya,
              registrationCompleted: true,
              subscriptionStatus: 'inactive',
              createdAt: serverTimestamp(),
            });
            userDocCreated = true;

            await setDoc(doc(db, 'parentChildren', `${user.uid}_${childUid}`), {
              parentId: user.uid,
              childId: childUid,
              createdAt: serverTimestamp(),
            });
          } catch (writeErr) {
            if (userDocCreated) {
              await deleteDoc(doc(secondaryDb, 'users', childUid)).catch(() => {});
            }
            await deleteUser(childCred.user).catch(() => {});
            throw writeErr;
          }
        } finally {
          await signOut(secondaryAuth).catch(() => {});
          await deleteApp(secondaryApp).catch(() => {});
        }
      }

      toast.success(`تم إنشاء حساب الابن وربطه بنجاح: ${displayName}`);

      setCreatedChildCredentials({
        displayName: displayName,
        email: cleanEmail,
        phone: userPhone,
        password: newChild.password
      });

      setNewChild({
        firstName: '',
        lastName: '',
        email: '',
        password: '',
        phone: '',
        userType: 'student',
        subject: 'الرياضيات',
        level: '7',
        address: '',
        group: '',
        birthDate: '',
        wilaya: ''
      });
      setShowCreateChildModal(false);
    } catch (err: any) {
      const rawCode = String(err?.code || '').toLowerCase();
      const rawMsg = String(err?.message || '').toLowerCase();
      const isExpectedValidationErr =
        rawCode === 'functions/already-exists' ||
        rawCode === 'auth/email-already-in-use' ||
        rawCode === 'auth/weak-password' ||
        rawCode === 'functions/invalid-argument' ||
        rawCode === 'auth/invalid-email' ||
        rawMsg.includes('email-already') ||
        rawMsg.includes('already exists') ||
        rawMsg.includes('invalid-email');

      if (isExpectedValidationErr) {
        console.warn('Child creation validation notice:', rawCode || err?.message);
      } else {
        console.error('Error creating child user:', err);
      }
      let errorMsg = 'حدث خطأ أثناء إضافة حساب الابن';

      if (rawCode === 'functions/already-exists' && err?.message) {
        errorMsg = err.message;
      } else if (
        rawCode === 'auth/email-already-in-use' ||
        rawMsg.includes('email-already') ||
        rawMsg.includes('already exists')
      ) {
        errorMsg = 'هذا البريد الإلكتروني أو رقم الهاتف مستخدم بالفعل';
      } else if (
        rawCode === 'auth/weak-password' ||
        rawMsg.includes('password') ||
        rawCode === 'functions/invalid-argument'
      ) {
        errorMsg =
          rawCode === 'auth/weak-password'
            ? 'كلمة المرور ضعيفة جداً (يجب أن لا تقل عن 6 أحرف)'
            : err?.message || 'كلمة المرور ضعيفة جداً (يجب أن لا تقل عن 6 أحرف)';
      } else if (rawCode === 'auth/invalid-email' || rawMsg.includes('invalid-email')) {
        errorMsg = 'البريد الإلكتروني غير صالح';
      } else if (rawCode.includes('permission-denied') || rawMsg.includes('permission')) {
        errorMsg = 'تعذّر ربط حساب الابن بسبب صلاحيات قاعدة البيانات بينما خدمة الخادم غير متاحة.';
      }

      toast.error(errorMsg);
    } finally {
      setLoading(false);
    }
  };

  const getLevelLabel = (lvl: string) => {
    const labels: Record<string, string> = {
      '7': 'سابعة أساسي',
      '8': 'ثامنة أساسي',
      '9': 'تاسعة أساسي',
      '1sec': '1 ثانوي',
      '2sec': '2 ثانوي',
      '3sec': '3 ثانوي',
      '4sec': 'باكالوريا'
    };
    return labels[lvl] || lvl;
  };

  const renderChildren = () => (
    <div className="space-y-8 animate-in fade-in slide-in-from-bottom-4 duration-500">
      <div className="rounded-[32px] border border-gray-100 bg-white p-8 shadow-sm">
        <div className="mb-10 flex flex-col md:flex-row md:items-center justify-between gap-6">
            <div className="flex items-center gap-4">
              <div className="h-12 w-12 rounded-2xl bg-blue-50 flex items-center justify-center text-blue-brand">
                <Users size={24} />
              </div>
              <div>
                <h3 className="text-2xl font-black text-blue-dark">منظوري المتابعون</h3>
                <p className="text-gray-400 text-sm font-bold">تابع تقدم أبنائك الدراسي في لحظة.</p>
              </div>
            </div>
            <div className="flex gap-4">
              <button 
                onClick={() => {}} 
                disabled={loading}
                className="flex items-center justify-center p-3 rounded-2xl border border-gray-100 text-gray-400 hover:text-blue-dark hover:bg-gray-50 transition-all active:scale-95 disabled:opacity-50"
                title="تحديث البيانات"
              >
                <Clock size={20} className={loading ? "animate-spin" : ""} />
              </button>
              <button 
                onClick={() => setShowLinkModal(true)}
                className="flex items-center justify-center gap-2 rounded-2xl bg-blue-dark px-6 py-3 text-sm font-black text-white hover:bg-[#0A0D14] shadow-xl shadow-blue-900/10 transition-all active:scale-95"
              >
                <Plus size={18} />
                ربط تلميذ جديد
              </button>
              <button 
                onClick={() => setShowCreateChildModal(true)}
                className="flex items-center justify-center gap-2 rounded-2xl bg-emerald-600 px-6 py-3 text-sm font-black text-white hover:bg-emerald-700 shadow-xl shadow-emerald-900/10 transition-all active:scale-95"
              >
                <Plus size={18} />
                إنشاء حساب جديد لابني
              </button>
            </div>
        </div>
        
        {loading ? (
            <div className="py-24 text-center">
              <Loader2 className="mx-auto h-12 w-12 animate-spin text-gray-100" />
              <p className="mt-4 text-gray-300 font-bold italic">جاري تحميل البيانات...</p>
            </div>
        ) : children.length > 0 ? (
          <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
            {children.map(c => (
              <div key={c.linkId} className="group relative rounded-[32px] border border-gray-50 bg-gray-50/30 p-8 transition-all hover:bg-white hover:border-blue-light/10 hover:shadow-2xl hover:shadow-blue-900/5">
                  <div className="flex items-center gap-5 mb-8">
                    <div className="flex h-16 w-16 items-center justify-center rounded-[22px] bg-white shadow-xl shadow-blue-900/5 border border-gray-100 text-blue-brand font-black text-2xl group-hover:scale-110 transition-transform text-center uppercase">
                      {c.childData?.displayName?.charAt(0) || '?'}
                    </div>
                    <div className="min-w-0">
                      <h4 className="font-black text-blue-dark text-lg truncate">{c.childData?.displayName || 'تلميذ مجهول'}</h4>
                      <div className="flex items-center gap-2 mt-1">
                        <span className="text-[0.7rem] bg-gray-100 px-2.5 py-0.5 rounded-full text-gray-500 font-black">{getLevelLabel(c.childData?.level)}</span>
                        <div className={cn(
                          "h-2 w-2 rounded-full",
                          c.childData?.subscriptionStatus === 'active' ? "bg-emerald-500" : "bg-amber-500"
                        )} />
                        <span className={cn(
                          "text-[0.7rem] font-bold",
                          c.childData?.subscriptionStatus === 'active' ? "text-emerald-500" : "text-amber-500"
                        )}>{c.childData?.subscriptionStatus === 'active' ? 'مشترك' : 'غير مشترك'}</span>
                      </div>
                    </div>
                  </div>
                  
                  {c.childData?.subscriptionStatus === 'active' && c.childData?.subscriptionExpiry && (
                    <div className="mt-4 p-5 rounded-[22px] bg-white border border-gray-100 shadow-sm relative overflow-hidden group/timer">
                      <div className="absolute right-0 top-0 h-full w-1.5 bg-gold-brand/30" />
                      <CountdownTimer expiryDate={c.childData.subscriptionExpiry} />
                    </div>
                  )}
                  
                  <div className="space-y-4 pt-6 border-t border-gray-100/50">
                    <div className="flex items-center justify-between">
                       <span className="text-xs font-bold text-gray-400">الحضور (آخر 30 يوم)</span>
                       <span className="text-xs font-black text-blue-dark">{attendanceData[c.childId]?.length || 0} حصص</span>
                    </div>
                    <div className="h-1.5 w-full bg-gray-100 rounded-full overflow-hidden">
                       <div className="h-full bg-blue-brand transition-all duration-1000" style={{ width: `${Math.min((attendanceData[c.childId]?.length || 0) * 10, 100)}%` }} />
                    </div>
                  </div>

                  <div className="mt-8 flex gap-3">
                    <button 
                      onClick={() => {
                        const childId = c.childId;
                        const childName = c.childData?.displayName || c.childData?.firstName || 'التلميذ';
                        setSelectedChildForReceipt(childId);
                        toast.info(`تم اختيار ${childName} للاشتراك. سنتوجه للمحفظة.`);
                        setSearchParams({ tab: 'wallet' });
                      }}
                      className="flex-1 rounded-2xl bg-[#0A0D14] py-3 text-[0.8rem] font-black text-white hover:bg-blue-dark transition-all flex items-center justify-center gap-2"
                    >
                      <Rocket size={14} />
                      اشترك الآن
                    </button>
                    <button 
                      onClick={() => setSelectedChildForDetails(c)} 
                      className="flex-1 rounded-2xl bg-white border border-gray-100 py-3 text-[0.8rem] font-black text-gray-600 hover:border-blue-light hover:text-blue-light transition-all"
                    >
                      التفاصيل
                    </button>
                  </div>
                  
                  <div className="absolute top-4 left-4 flex gap-2 opacity-0 group-hover:opacity-100 transition-opacity">
                    <button 
                      onClick={() => handleUnlink(c.linkId)}
                      className="h-8 w-8 rounded-full border border-red-50 bg-white shadow-sm flex items-center justify-center text-red-500 hover:bg-red-50 transition-colors"
                    >
                       <Trash2 size={14} />
                    </button>
                     <div className="h-8 w-8 rounded-full border border-gray-50 flex items-center justify-center text-gray-200">
                        <ArrowRight size={14} className="ltr:rotate-0 rtl:rotate-180" />
                     </div>
                  </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="py-24 text-center text-gray-400 border-2 border-dashed border-gray-50 rounded-[40px]">
            <Users size={64} className="mx-auto mb-6 opacity-5" />
            <h3 className="text-xl font-extrabold text-gray-600">اربط حساب الأبناء الآن</h3>
            <p className="mt-2 text-sm max-w-sm mx-auto">لم تضف أي تلميذ بعد لمتابعته. قم بربط حساب الأبناء لمتابعة مسارهم التعليمي، حصصهم، ونتائجهم.</p>
            <div className="mt-10 flex flex-wrap justify-center gap-4">
              <button 
                onClick={() => setShowLinkModal(true)}
                className="inline-flex items-center gap-2 rounded-2xl border-2 border-blue-light px-8 py-3 text-sm font-black text-blue-light hover:bg-blue-light hover:text-white transition-all"
              >
                 <Plus size={18} />
                 ابدأ ربط حساب قائم
              </button>
              <button 
                onClick={() => setShowCreateChildModal(true)}
                className="inline-flex items-center gap-2 rounded-2xl bg-emerald-600 px-8 py-3.5 text-sm font-black text-white hover:bg-emerald-700 shadow-xl shadow-emerald-900/10 transition-all active:scale-95"
              >
                 <Plus size={18} />
                 إنشاء حساب جديد للابن
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );

  return (
    <>
      {activeTab === 'overview' ? (
        <div className="space-y-10 animate-in fade-in slide-in-from-bottom-4 duration-500">
           {/* Welcome Dashboard Banner */}
           <div className="relative overflow-hidden rounded-[40px] bg-gradient-to-br from-[#0A0D14] to-blue-dark p-6 sm:p-10 text-white shadow-2xl">
              <div className="absolute right-0 top-0 h-64 w-64 translate-x-1/3 -translate-y-1/3 rounded-full bg-blue-light/10 blur-[100px]" />
              <div className="absolute left-0 bottom-0 h-48 w-48 -translate-x-1/4 translate-y-1/4 rounded-full bg-gold-brand/5 blur-[80px]" />
              
              <div className="relative z-10 flex flex-col md:flex-row items-center justify-between gap-6 md:gap-8 text-center md:text-right">
                 <div>
                    <h1 className="text-2xl sm:text-3xl font-black mb-2 text-white">لوحة تحكم الولي 👨‍👩‍👧‍👦</h1>
                    <p className="text-blue-light/80 font-bold max-w-md text-sm sm:text-base">أهلاً بك أستاذ {userData?.displayName?.split(' ')[0]}، تابع مسار تفوق أطفالك في مكان واحد.</p>
                 </div>
                 <div className="flex gap-4">
                    <div className="bg-white/5 backdrop-blur-md border border-white/10 px-6 py-4 rounded-[24px] text-center">
                       <p className="text-2xl font-black text-gold-brand">{children.length}</p>
                       <p className="text-[0.6rem] font-bold text-white/40 uppercase tracking-widest mt-1">تلاميذ متابعون</p>
                    </div>
                    <div className="bg-white/5 backdrop-blur-md border border-white/10 px-6 py-4 rounded-[24px] text-center">
                       <p className="text-2xl font-black text-emerald-400">0</p>
                       <p className="text-[0.6rem] font-bold text-white/40 uppercase tracking-widest mt-1">تنبيهات نشطة</p>
                    </div>
                 </div>
              </div>
           </div>

           {renderChildren()}
           
           <div className="grid gap-8 lg:grid-cols-3">
              <div className="lg:col-span-2 rounded-[32px] border border-gray-100 bg-white p-8 shadow-sm">
                 <h3 className="text-lg font-black text-blue-dark mb-8 flex items-center gap-3">
                   <div className="h-10 w-10 rounded-xl bg-amber-50 flex items-center justify-center text-amber-600">
                     <History size={20} />
                   </div>
                   آخر النشاطات
                 </h3>
                 <div className="flex flex-col items-center justify-center py-16 text-center text-gray-300">
                    <History size={40} className="mb-4 opacity-5" />
                    <p className="text-sm italic font-medium">لا توجد أي نشاطات مسجلة حالياً</p>
                 </div>
              </div>
              
              <div className="space-y-6">
                 <div className="rounded-[32px] bg-[#0A0D14] p-8 text-white relative overflow-hidden group">
                    <div className="absolute -right-4 -bottom-4 opacity-20 transition-transform group-hover:scale-110 duration-500">
                       <ShieldCheck size={100} />
                    </div>
                    <h4 className="text-lg font-black mb-2 relative z-10">حماية وتفوق</h4>
                    <p className="text-xs font-medium text-white/60 mb-6 leading-relaxed relative z-10">نحن نضمن بيئة تعليمية آمنة ومحفزة تضمن تفوق أبنائكم بإشراف أفضل الأساتذة.</p>
                    <Link to="/contact" className="inline-flex items-center gap-2 text-xs font-black text-blue-light hover:text-white transition-all relative z-10">
                       تواصل مع الدعم التربوي
                       <ArrowRight size={14} className="ltr:rotate-0 rtl:rotate-180" />
                    </Link>
                 </div>

                 <div className="rounded-[32px] border border-gray-100 bg-white p-8 shadow-sm">
                    <h4 className="text-sm font-black text-blue-dark mb-4 flex items-center gap-2">
                       <Bell size={16} className="text-red-500" />
                       تنبيهات هامة
                    </h4>
                    <div className="space-y-4">
                       <div className="p-4 rounded-2xl bg-blue-50/50 border border-blue-50">
                          <p className="text-[0.7rem] font-bold text-blue-dark leading-relaxed">يرجى التأكد من ربط حسابات أبنائك بشكل صحيح للبدء في تلقي التقارير.</p>
                       </div>
                       <button className="w-full text-center py-2 text-[0.65rem] font-black text-gray-400 group hover:text-blue-brand transition-all flex items-center justify-center gap-1">
                          مشاهدة جميع التنبيهات
                          <ArrowRight size={12} className="group-hover:translate-x-1 transition-transform" />
                       </button>
                    </div>
                 </div>
              </div>
           </div>
        </div>
      ) : activeTab === 'wallet' ? (
        <div className="rounded-[32px] border border-gray-100 bg-white p-10 shadow-sm animate-in fade-in slide-in-from-bottom-4 duration-500">
           <div className="mb-8 flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="h-10 w-10 rounded-xl bg-blue-50 flex items-center justify-center text-blue-brand">
                  <Wallet size={22} />
                </div>
                <h3 className="text-xl font-black text-blue-dark">المحفظة والاشتراكات</h3>
              </div>
           </div>

           <div className="grid gap-8 lg:grid-cols-3">
              <div className="lg:col-span-1 space-y-6">
                 <div className="bg-[#0A0D14] p-8 rounded-[28px] text-white shadow-2xl relative overflow-hidden group">
                   <p className="text-[0.65rem] font-black text-blue-light/60 uppercase tracking-widest mb-1">رصيد الولي</p>
                   <div className="flex items-baseline gap-2">
                     <p className="text-4xl font-black text-white">{walletData?.balance || '0.000'}</p>
                     <p className="text-lg font-bold text-white/50">د.ت</p>
                   </div>
                 </div>

                 <div className="rounded-2xl border border-gray-100 p-6 bg-gray-50/50">
                    <h4 className="text-sm font-black text-blue-dark mb-4">حالة اشتراك الأبناء</h4>
                    <div className="space-y-4">
                       {children.map(c => (
                         <div key={c.childId} className="flex items-center justify-between">
                            <span className="text-xs font-bold text-gray-600">{c.childData.displayName}</span>
                            <div className="flex items-center gap-2">
                               <div className={cn(
                                 "h-2 w-2 rounded-full",
                                 c.childData.subscriptionStatus === 'active' ? "bg-emerald-500" : "bg-amber-500"
                               )} />
                               <span className="text-[0.65rem] font-black">
                                 {c.childData.subscriptionStatus === 'active' ? 'نشط' : 'غير نشط'}
                               </span>
                            </div>
                         </div>
                       ))}
                    </div>
                 </div>
              </div>

              <div className="lg:col-span-2 space-y-8">
                 {/* Plan Selection */}
                 <div className="bg-white rounded-3xl border border-gray-100 p-8 shadow-sm">
                    <h4 className="text-lg font-black text-blue-dark mb-6 flex items-center gap-2">
                       <span className="flex h-8 w-8 items-center justify-center rounded-full bg-blue-dark text-white text-xs font-black">2</span>
                       اختر العرض المناسب للمنظور
                    </h4>
                    <div className="grid gap-4 sm:grid-cols-2">
                       {SUBSCRIPTION_PLANS.map(p => (
                         <button
                           key={p.id}
                           onClick={() => setSelectedPlanForSub(p)}
                           className={cn(
                             "p-4 rounded-2xl border-2 text-right transition-all flex items-center justify-between group",
                             selectedPlanForSub?.id === p.id ? "border-blue-brand bg-blue-50/50" : "border-gray-50 hover:border-gray-200"
                           )}
                         >
                            <div className="flex items-center gap-3">
                               <div className={cn(
                                 "h-10 w-10 rounded-xl flex items-center justify-center",
                                 selectedPlanForSub?.id === p.id ? "bg-blue-brand text-white" : "bg-gray-50 text-gray-400"
                               )}>
                                  <p.icon size={20} />
                               </div>
                               <div className="flex flex-col">
                                  <p className="text-xs font-black text-blue-dark">{p.name}</p>
                                  <p className="text-[0.65rem] text-gray-500 font-bold">{p.price} د.ت • {p.period}</p>
                                  {p.description && <p className="text-[0.62rem] text-blue-light/70 mt-1 max-w-[180px] leading-tight text-right">{p.description}</p>}
                               </div>
                            </div>
                            {selectedPlanForSub?.id === p.id && <CheckCircle2 size={18} className="text-blue-brand" />}
                         </button>
                       ))}
                    </div>
                 </div>

                 {/* Payment Method & Upload */}
                 {selectedPlanForSub && (
                    <div className="bg-white rounded-3xl border border-gray-100 p-8 shadow-sm bg-gray-50/20">
                       <h4 className="text-lg font-black text-blue-dark mb-2 flex items-center gap-2">
                          <CreditCard className="text-blue-light" size={20} /> دفع الاشتراك
                       </h4>
                       <p className="text-xs text-gray-500 mb-6">يرجى اختيار وسيلة الدفع المناسبة ورفع صورة الوصل.</p>

                       <div className="grid gap-4 mb-8 sm:grid-cols-3">
                          {PAYMENT_METHODS.map(m => (
                            <button
                              key={m.id}
                              onClick={() => setSelectedMethod(m.id)}
                              className={cn(
                                "p-5 rounded-2xl border text-right transition-all group relative overflow-hidden flex flex-col justify-between h-full min-h-[110px] bg-white",
                                selectedMethod === m.id ? "border-blue-brand bg-blue-50/10 ring-2 ring-blue-brand/20" : "border-gray-100"
                              )}
                            >
                               <div className="relative z-10 flex items-center justify-between">
                                  <div>
                                     <p className="text-xs font-black text-blue-dark">{m.name}</p>
                                     <p className="text-[0.65rem] text-gray-400 font-bold mt-1">{m.bankName}</p>
                                  </div>
                                  {selectedMethod === m.id && <CheckCircle2 size={20} className="text-blue-brand" />}
                               </div>
                            </button>
                          ))}
                       </div>

                       {/* Selected Payment Method Detail Card */}
                        {selectedMethod && (
                          <div className="mb-8 p-6 rounded-2xl bg-white border border-gray-100 text-right animate-in fade-in slide-in-from-top-2">
                            {selectedMethod === 'bank' && (
                              <div className="space-y-3">
                                <div className="flex items-center justify-between">
                                  <span className="text-xs font-black text-emerald-600 bg-emerald-50 px-3 py-1 rounded-full">{PAYMENT_METHODS[0].bankName}</span>
                                  <span className="text-[0.68rem] text-gray-400 font-bold">يرجى تحويل المبلغ للحساب التالي:</span>
                                </div>
                                <div className="bg-gray-50 p-4 rounded-xl border border-gray-100 flex items-center justify-between gap-4">
                                  <span className="font-mono text-sm font-black tracking-wider text-blue-dark select-all">{PAYMENT_METHODS[0].accountNumber}</span>
                                  <button 
                                    type="button"
                                    onClick={() => {
                                      navigator.clipboard.writeText(PAYMENT_METHODS[0].accountNumber || '');
                                      toast.success('تم نسخ رقم الحساب البنكي بنجاح');
                                    }}
                                    className="text-[0.68rem] bg-white border border-gray-200 hover:bg-gray-100 font-black text-blue-dark px-3 py-2 rounded-lg flex items-center gap-1.5 transition-all"
                                  >
                                    نسخ الحساب
                                  </button>
                                </div>
                              </div>
                            )}

                            {selectedMethod === 'ccp' && (
                              <div className="space-y-3">
                                <div className="flex items-center justify-between">
                                  <span className="text-xs font-black text-amber-600 bg-amber-50 px-3 py-1 rounded-full">{PAYMENT_METHODS[1].bankName}</span>
                                  <span className="text-[0.68rem] text-gray-400 font-bold">يرجى تحويل المبلغ للحساب التالي:</span>
                                </div>
                                <div className="bg-gray-50 p-4 rounded-xl border border-gray-100 flex items-center justify-between gap-4">
                                  <span className="font-mono text-sm font-black tracking-wider text-blue-dark select-all">{PAYMENT_METHODS[1].accountNumber}</span>
                                  <button 
                                    type="button"
                                    onClick={() => {
                                      navigator.clipboard.writeText(PAYMENT_METHODS[1].accountNumber || '');
                                      toast.success('تم نسخ رقم الحساب البريدي بنجاح');
                                    }}
                                    className="text-[0.68rem] bg-white border border-gray-200 hover:bg-gray-100 font-black text-blue-dark px-3 py-2 rounded-lg flex items-center gap-1.5 transition-all"
                                  >
                                    نسخ الحساب
                                  </button>
                                </div>
                              </div>
                            )}

                            {selectedMethod === 'd17' && (
                              <div className="space-y-4">
                                <div className="flex items-center justify-between">
                                  <span className="text-xs font-black text-red-600 bg-red-50/50 px-3 py-1 rounded-full">{PAYMENT_METHODS[2].bankName}</span>
                                  <span className="text-[0.68rem] text-gray-400 font-bold">يمكنك الدفع عبر التطبيق مباشرة:</span>
                                </div>
                                <div className="bg-gray-50 p-4 rounded-xl border border-gray-100 flex items-center justify-between gap-4">
                                  <div className="flex flex-col text-right">
                                    <span className="text-[0.62rem] text-gray-400 font-bold">رقم الهاتف المربوط</span>
                                    <span className="font-mono text-sm font-black tracking-widest text-blue-dark select-all">{PAYMENT_METHODS[2].phone}</span>
                                  </div>
                                  <button 
                                    type="button"
                                    onClick={() => {
                                      navigator.clipboard.writeText(PAYMENT_METHODS[2].phone || '');
                                      toast.success('تم نسخ رقم هاتف D17 بنجاح');
                                    }}
                                    className="text-[0.68rem] bg-white border border-gray-200 hover:bg-gray-100 font-black text-blue-dark px-3 py-2 rounded-lg flex items-center gap-1.5 transition-all"
                                  >
                                    نسخ الرقم
                                  </button>
                                </div>

                                {PAYMENT_METHODS[2].qrCode && (
                                  <div className="flex flex-col items-center justify-center p-3 bg-gray-50 rounded-xl border border-gray-100 space-y-2 mt-2">
                                    <p className="text-[0.65rem] font-bold text-gray-500">امسح رمز الـ QR Code من تطبيق D17 لإتمام الدفع بسرعة:</p>
                                    <div className="relative group p-2 border-2 border-gray-100 bg-white rounded-2xl shadow-sm transition-all hover:border-blue-light/50">
                                      <img 
                                        src={PAYMENT_METHODS[2].qrCode} 
                                        alt="D17 QR Code" 
                                        className="w-48 h-48 object-contain rounded-lg"
                                      />
                                      <div className="absolute inset-2 border border-blue-brand/20 rounded-md pointer-events-none group-hover:border-blue-brand/40 transition-all" />
                                    </div>
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        )}

                        <form onSubmit={handleUploadReceipt} className="space-y-4">
                          <div className="space-y-2">
                             <label className="text-[0.65rem] font-black text-gray-400 uppercase pr-2">منظوري المراد دفع اشتراكه</label>
                              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                                 {children.map(c => (
                                   <button
                                     key={c.childId}
                                     type="button"
                                     onClick={() => setSelectedChildForReceipt(c.childId)}
                                     className={cn(
                                       "p-2.5 rounded-xl border-2 text-[0.7rem] font-black transition-all flex flex-col items-center gap-1.5 relative",
                                       selectedChildForReceipt === c.childId 
                                         ? "border-blue-brand bg-blue-50 text-blue-dark shadow-sm" 
                                         : "border-gray-50 bg-white text-gray-500 hover:border-gray-200"
                                     )}
                                   >
                                     <div className={cn(
                                       "h-8 w-8 rounded-lg flex items-center justify-center font-black text-sm",
                                       selectedChildForReceipt === c.childId ? "bg-blue-brand text-white" : "bg-gray-100 text-blue-brand"
                                     )}>
                                       {c.childData?.displayName?.charAt(0) || '؟'}
                                     </div>
                                     <span className="truncate w-full text-center">{c.childData?.displayName || 'تلميذ'}</span>
                                   </button>
                                 ))}
                              </div>
                          </div>

                          <div className="relative group">
                             <div className="flex items-center gap-3 p-4 rounded-2xl border-2 border-dashed border-gray-200 hover:border-blue-light/50 transition-all cursor-pointer bg-white">
                                <div className="h-10 w-10 rounded-xl bg-blue-50 flex items-center justify-center text-blue-brand">
                                   <ImageIcon size={20} />
                                </div>
                                <input 
                                  type="text" 
                                  placeholder="رابط صورة الوصل" 
                                  value={receiptFile}
                                  onChange={(e) => setReceiptFile(e.target.value)}
                                  className="flex-1 bg-transparent border-none outline-none text-xs font-bold text-blue-dark"
                                />
                                <button 
                                  type="button" 
                                  onClick={() => document.getElementById('parent-receipt-upload')?.click()}
                                  className="text-xs bg-blue-50 px-3 py-2 rounded-xl text-blue-brand hover:bg-blue-100 transition-all font-bold"
                                >
                                  {uploadingReceipt ? <Loader2 size={12} className="animate-spin" /> : 'رفع'}
                                </button>
                                <input 
                                  id="parent-receipt-upload"
                                  type="file" 
                                  className="hidden" 
                                  accept="image/*"
                                  onChange={handleFileUploadReceipt}
                                />
                             </div>
                          </div>

                          <button 
                            type="submit"
                            disabled={uploadingReceipt || !receiptFile || !selectedChildForReceipt || !selectedMethod}
                            className="w-full py-4 rounded-2xl bg-blue-brand text-white font-black text-sm shadow-xl shadow-blue-900/10 hover:bg-blue-dark transition-all disabled:opacity-50 flex items-center justify-center gap-2"
                          >
                             {uploadingReceipt ? <Loader2 size={18} className="animate-spin" /> : <Receipt size={18} />}
                             تأكيد الدفع للمراجعة
                          </button>
                       </form>
                    </div>
                 )}
              </div>
           </div>
        </div>
      ) : activeTab === 'absences' || activeTab === 'schedule' ? (
        <div className="space-y-8 animate-in fade-in slide-in-from-bottom-4 duration-500">
          <div className="rounded-[40px] border border-gray-100 bg-white p-10 shadow-sm">
            <div className="flex items-center gap-4 mb-10">
              <div className={cn(
                "h-14 w-14 rounded-2xl flex items-center justify-center border shadow-sm",
                activeTab === 'absences' ? "bg-red-50 text-red-500 border-red-100" : "bg-blue-50 text-blue-500 border-blue-100"
              )}>
                 {activeTab === 'absences' ? <AlertCircle size={32} /> : <Calendar size={32} />}
              </div>
              <div>
                <h3 className="text-3xl font-black text-blue-dark">
                  {activeTab === 'absences' ? 'سجل الحضور والمتابعة' : 'الجداول الأسبوعية للأبناء'}
                </h3>
                <p className="text-gray-400 font-bold text-sm">
                  {activeTab === 'absences' 
                    ? 'اطلع على سجل حضور أبنائك للحصص المباشرة.'
                    : 'يمكنك هنا تصفح الجداول الدراسية لكل واحد من أبنائك.'}
                </p>
              </div>
            </div>

            {activeTab === 'absences' ? (
              <div className="overflow-x-auto rounded-3xl border border-gray-100 pb-2">
                <table className="w-full text-right min-w-[600px]">
                  <thead className="bg-gray-50 border-b border-gray-100">
                    <tr>
                      <th className="px-6 py-4 text-xs font-black text-gray-500 uppercase">التلميذ</th>
                      <th className="px-6 py-4 text-xs font-black text-gray-500 uppercase">المجموعة</th>
                      <th className="px-6 py-4 text-xs font-black text-gray-500 uppercase">التاريخ والوقت</th>
                      <th className="px-6 py-4 text-xs font-black text-gray-500 uppercase">الحالة</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-50">
                    {Object.values(attendanceData).flat().sort((a: any, b: any) => (b.timestamp?.toMillis?.() || 0) - (a.timestamp?.toMillis?.() || 0)).length > 0 ? (
                      Object.values(attendanceData).flat().sort((a: any, b: any) => (b.timestamp?.toMillis?.() || 0) - (a.timestamp?.toMillis?.() || 0)).map((record: any) => (
                        <tr key={record.id} className="hover:bg-gray-50/50 transition-colors">
                          <td className="px-6 py-5">
                            <span className="text-sm font-black text-blue-dark">{record.userName}</span>
                          </td>
                          <td className="px-6 py-5">
                            <span className="text-xs font-bold text-gray-500">{record.groupName}</span>
                          </td>
                          <td className="px-6 py-5">
                            <div className="flex flex-col">
                              <span className="text-xs font-black text-blue-dark">
                                {record.timestamp?.toDate().toLocaleDateString('ar-TN')}
                              </span>
                              <span className="text-[0.65rem] font-bold text-gray-400">
                                {record.timestamp?.toDate().toLocaleTimeString('ar-TN', { hour: '2-digit', minute: '2-digit' })}
                              </span>
                            </div>
                          </td>
                          <td className="px-6 py-5">
                            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-50 text-emerald-600 text-[0.68rem] font-black">
                              <CheckCircle2 size={12} />
                              حاضر
                            </span>
                          </td>
                        </tr>
                      ))
                    ) : (
                      <tr>
                        <td colSpan={4} className="px-6 py-20 text-center text-gray-300 italic font-bold">
                          لا توجد سجلات حضور حالياً
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="space-y-12">
                {children.map(child => {
                  const scheduleMap = childSchedules[child.childId];
                  const childSessionsList = childSessions[child.childId] || [];
                  
                  return (
                    <div key={child.childId} className="space-y-6">
                      <div className="flex items-center justify-between border-b border-gray-100 pb-4">
                        <div className="flex items-center gap-3">
                          <div className="h-8 w-8 rounded-full bg-blue-dark flex items-center justify-center text-white text-[0.65rem] font-black">
                            {child.childData?.displayName?.charAt(0) || '؟'}
                          </div>
                          <h4 className="font-extrabold text-blue-dark">جدول التلميذ: {child.childData?.displayName}</h4>
                        </div>
                        {child.childData?.subscriptionStatus !== 'active' && (
                          <span className="flex items-center gap-1 text-[0.65rem] font-black text-amber-600 bg-amber-50 px-3 py-1 rounded-full border border-amber-100">
                             مقفل - اشتراك غير نشط
                          </span>
                        )}
                      </div>

                      {child.childData?.subscriptionStatus !== 'active' ? (
                        <div className="p-12 text-center bg-gray-50/50 rounded-[32px] border-2 border-dashed border-gray-100">
                          <div className="h-14 w-14 rounded-full bg-amber-50 flex items-center justify-center text-amber-500 mx-auto mb-4">
                            <Lock size={24} />
                          </div>
                          <p className="text-sm font-black text-blue-dark">محتوى مقفل 🔒</p>
                          <p className="text-[0.7rem] text-gray-400 font-bold mt-1 max-w-xs mx-auto leading-relaxed">
                            يتطلب الوصول إلى جدول الحصص المباشرة وسجل الحضور تفعيل اشتراك التلميذ أولاً.
                          </p>
                          <button 
                            onClick={() => {
                              setSelectedChildForReceipt(child.childId);
                              setSearchParams({ tab: 'wallet' });
                            }}
                            className="mt-6 text-xs font-black text-blue-brand hover:underline flex items-center gap-1 mx-auto"
                          >
                            تفعيل الاشتراك الآن
                            <ArrowRight size={14} className="ltr:rotate-0 rtl:rotate-180" />
                          </button>
                        </div>
                      ) : (
                        <div className="grid gap-6 md:grid-cols-2">
                          {/* Weekly Schedule */}
                          <div className="space-y-4">
                            <p className="text-[0.65rem] font-black text-gray-400 uppercase tracking-[0.1em] px-2 flex items-center gap-2">
                              <Clock size={12} /> الجدول الأسبوعي الأساسي
                            </p>
                            {scheduleMap?.schedule && scheduleMap.schedule.length > 0 ? (
                              <div className="grid gap-3">
                                {scheduleMap.schedule.map((s: any, idx: number) => (
                                  <div key={idx} className="flex items-center justify-between p-4 rounded-2xl bg-gray-50 border border-gray-100/50">
                                    <span className="text-[0.7rem] font-black text-blue-dark bg-white px-3 py-1 rounded-lg border border-gray-100 shadow-sm">{s.day}</span>
                                    <div className="flex items-center gap-2">
                                       <span className="text-[0.7rem] font-bold text-gray-500">{s.startTime}</span>
                                       <span className="text-gray-300">←</span>
                                       <span className="text-[0.7rem] font-bold text-gray-500">{s.endTime}</span>
                                    </div>
                                  </div>
                                ))}
                              </div>
                            ) : (
                              <div className="p-8 text-center bg-gray-50/50 rounded-2xl border border-dashed border-gray-200 text-xs text-gray-400 italic">
                                 لا يوجد جدول أسبوعي محدد لهذه المجموعة
                              </div>
                            )}
                          </div>

                          {/* Recent/Upcoming Live Sessions */}
                          <div className="space-y-4">
                            <p className="text-[0.65rem] font-black text-gray-400 uppercase tracking-[0.1em] px-2 flex items-center gap-2">
                              <Video size={12} /> الحصص المباشرة والروابط
                            </p>
                            <div className="space-y-3">
                              {childSessionsList.length > 0 ? (
                                childSessionsList
                                  .sort((a, b) => new Date(b.dateTime).getTime() - new Date(a.dateTime).getTime())
                                  .slice(0, 3) // Only last 3/upcoming for the parent view
                                  .map((s: any) => (
                                  <div key={s.id} className="p-4 rounded-2xl bg-white border border-gray-100 shadow-sm relative overflow-hidden group">
                                    <div className="flex items-center justify-between mb-2">
                                       <span className={cn(
                                         "text-[0.6rem] font-black px-2 py-0.5 rounded-full uppercase",
                                         s.status === 'completed' ? "bg-emerald-50 text-emerald-600" : "bg-blue-50 text-blue-brand"
                                       )}>
                                         {s.status === 'completed' ? 'مكتملة' : 'قادمة'}
                                       </span>
                                       <span className="text-[0.6rem] text-gray-400 font-bold">
                                         {new Date(s.dateTime).toLocaleDateString('ar-TN')}
                                       </span>
                                    </div>
                                    <h5 className="text-xs font-black text-blue-dark truncate">{s.title || 'حصة مباشرة'}</h5>
                                    <div className="mt-4 flex items-center justify-between">
                                       <span className="text-[0.65rem] font-bold text-gray-400">{new Date(s.dateTime).toLocaleTimeString('ar-TN', { hour: '2-digit', minute: '2-digit' })}</span>
                                       {s.status === 'scheduled' && s.meetLink && (() => {
                                         const sessionTime = new Date(s.dateTime).getTime();
                                         const now = Date.now();
                                         const fifteenMinutesInMs = 15 * 60 * 1000;
                                         const canJoin = now >= (sessionTime - fifteenMinutesInMs);
                                         
                                         if (!canJoin) {
                                           return (
                                             <span className="text-[0.55rem] font-bold text-amber-600 flex items-center gap-1">
                                               <Lock size={10} /> الرابط يفتح قريباً
                                             </span>
                                           );
                                         }
                                         
                                         return (
                                           <a 
                                             href={s.meetLink} 
                                             target="_blank" 
                                             className="text-[0.65rem] font-black text-blue-light hover:underline flex items-center gap-1"
                                           >
                                             <ExternalLink size={10} /> رابط الحصة
                                           </a>
                                         );
                                       })()}
                                    </div>
                                  </div>
                                ))
                              ) : (
                                <div className="p-8 text-center bg-gray-50/50 rounded-2xl border border-dashed border-gray-200 text-xs text-gray-400 italic">
                                  لا توجد حصص مباشرة مسجلة حالياً
                                </div>
                              )}
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      ) : activeTab === 'lessons' ? (
        <div
          dir="rtl"
          className="w-full max-w-full overflow-x-hidden space-y-6 animate-in fade-in slide-in-from-bottom-4 duration-300 text-right font-Tajawal"
        >
          {/* Smooth Top Header & Unified Child Selector */}
          <div className="flex flex-col gap-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="min-w-0">
                <h2 className="text-2xl sm:text-3xl font-black text-blue-dark tracking-tight">
                  دروس أبنائي
                </h2>
                <p className="text-sm font-medium text-gray-500 mt-1">
                  تابع الدروس والتمارين التعليمية الخاصة بأبنائك بنفس تجربة المنصة الموحدة.
                </p>
              </div>

              {activeLessonsChild && activeLessonsChild.childData?.subscriptionStatus !== 'active' && (
                <button
                  type="button"
                  onClick={() => {
                    setSelectedChildForReceipt(activeLessonsChild.childId);
                    setSearchParams({ tab: 'wallet' });
                  }}
                  className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-gold-brand hover:bg-gold-light text-blue-dark text-xs font-black transition-colors shadow-sm whitespace-nowrap shrink-0 self-start sm:self-auto"
                >
                  <Rocket size={15} />
                  <span>تفعيل اشتراك {activeLessonsChild.childData?.firstName || 'الابن'}</span>
                </button>
              )}
            </div>

            {children.length > 0 && activeLessonsChild ? (
              <div className="relative" ref={childSelectorRef}>
                <button
                  type="button"
                  aria-expanded={isChildDropdownOpen}
                  aria-label="اختيار الابن لعرض دروسه"
                  onClick={() => setIsChildDropdownOpen(prev => !prev)}
                  className="w-full rounded-2xl border border-gray-200 bg-white px-4 py-3.5 sm:px-5 sm:py-4 shadow-sm hover:border-blue-brand/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-brand transition-colors flex items-center justify-between gap-4 text-right"
                >
                  <div className="flex items-center gap-3.5 min-w-0 flex-1">
                    <div className="h-11 w-11 rounded-xl bg-blue-dark text-gold-brand flex items-center justify-center font-black text-base shrink-0">
                      {activeLessonsChild.childData?.displayName?.trim()?.charAt(0) || 'ت'}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
                        <span className="text-sm sm:text-base font-black text-blue-dark truncate">
                          {activeLessonsChild.childData?.displayName || 'تلميذ'}
                        </span>
                        <span className="text-gray-300" aria-hidden="true">·</span>
                        <span className={cn(
                          "inline-flex items-center gap-1 text-xs font-bold",
                          activeLessonsChild.childData?.subscriptionStatus === 'active'
                            ? "text-emerald-700"
                            : "text-amber-700"
                        )}>
                          {activeLessonsChild.childData?.subscriptionStatus === 'active' ? (
                            <CheckCircle2 size={13} className="shrink-0" />
                          ) : (
                            <Lock size={13} className="shrink-0" />
                          )}
                          <span>
                            {activeLessonsChild.childData?.subscriptionStatus === 'active'
                              ? 'اشتراك نشط'
                              : 'غير مشترك'}
                          </span>
                        </span>
                      </div>
                      <p className="text-xs font-bold text-gray-500 mt-0.5 truncate">
                        {getLevelLabel(activeLessonsChild.childData?.level || selectedLevelForLessons)}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0 text-xs font-bold text-gray-400">
                    {children.length > 1 && (
                      <span className="hidden sm:inline whitespace-nowrap">تبديل الابن</span>
                    )}
                    <ChevronDown
                      size={18}
                      className={cn(
                        "text-gray-400 transition-transform duration-200",
                        isChildDropdownOpen && "rotate-180 text-blue-dark"
                      )}
                    />
                  </div>
                </button>

                {isChildDropdownOpen && (
                  <div
                    role="listbox"
                    aria-label="قائمة الأبناء"
                    className="absolute z-30 mt-2 w-full rounded-2xl border border-gray-200 bg-white p-2 shadow-xl shadow-blue-900/10 space-y-1"
                  >
                    {children.map((child) => {
                      const isSelected = child.childId === activeLessonsChild.childId;
                      const isSubActive = child.childData?.subscriptionStatus === 'active';
                      return (
                        <button
                          key={child.childId}
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          onClick={() => {
                            setSelectedChildIdForLessons(child.childId);
                            if (child.childData?.level) {
                              setSelectedLevelForLessons(child.childData.level);
                            }
                            setSelectedSubjectForLessons('all');
                            setIsChildDropdownOpen(false);
                          }}
                          className={cn(
                            "w-full rounded-xl px-3.5 py-3 flex items-center justify-between gap-3 text-right transition-colors",
                            isSelected
                              ? "bg-blue-dark text-white"
                              : "hover:bg-gray-50 text-blue-dark"
                          )}
                        >
                          <div className="flex items-center gap-3 min-w-0 flex-1">
                            <div className={cn(
                              "h-9 w-9 rounded-lg flex items-center justify-center font-black text-sm shrink-0",
                              isSelected
                                ? "bg-white/15 text-gold-brand"
                                : "bg-gray-100 text-blue-dark"
                            )}>
                              {child.childData?.displayName?.trim()?.charAt(0) || 'ت'}
                            </div>
                            <div className="min-w-0 flex-1">
                              <p className="text-sm font-black truncate">
                                {child.childData?.displayName || 'تلميذ'}
                              </p>
                              <p className={cn(
                                "text-xs font-medium mt-0.5 truncate",
                                isSelected ? "text-white/75" : "text-gray-500"
                              )}>
                                {getLevelLabel(child.childData?.level)} · {isSubActive ? 'اشتراك نشط' : 'غير مشترك'}
                              </p>
                            </div>
                          </div>
                          {isSelected && <Check size={16} className="text-gold-brand shrink-0" />}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : (
              <div className="rounded-2xl border border-gray-200 bg-white p-5 shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-4">
                <div className="flex items-start sm:items-center gap-3.5 min-w-0">
                  <div className="h-11 w-11 rounded-xl bg-blue-dark text-gold-brand flex items-center justify-center shrink-0">
                    <GraduationCap size={22} />
                  </div>
                  <div className="min-w-0">
                    <h3 className="text-sm sm:text-base font-black text-blue-dark">
                      لم يتم ربط حساب ابن بعد
                    </h3>
                    <p className="text-xs font-medium text-gray-500 mt-0.5 leading-relaxed">
                      يمكنك استعراض المحتوى المجاني حالياً أو ربط حساب ابنك لعرض مستواه واشتراكاته.
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2.5 shrink-0">
                  <select
                    aria-label="المستوى للمعاينة"
                    value={selectedLevelForLessons}
                    onChange={(e) => setSelectedLevelForLessons(e.target.value)}
                    className="rounded-xl border border-gray-200 bg-gray-50 px-3.5 py-2.5 text-xs font-bold text-blue-dark outline-none focus:border-blue-brand"
                  >
                    <option value="7">السابعة أساسي</option>
                    <option value="8">الثامنة أساسي</option>
                    <option value="9">التاسعة أساسي</option>
                    <option value="1sec">الأولى ثانوي</option>
                    <option value="2sec">الثانية ثانوي</option>
                    <option value="3sec">الثالثة ثانوي</option>
                    <option value="4sec">باكالوريا</option>
                  </select>
                  <button
                    type="button"
                    onClick={() => setShowLinkModal(true)}
                    className="px-4 py-2.5 rounded-xl bg-blue-dark hover:bg-[#0A0D14] text-white text-xs font-black transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
                  >
                    <Users size={14} />
                    <span>ربط حساب ابن</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowCreateChildModal(true)}
                    className="px-4 py-2.5 rounded-xl border border-gray-200 bg-white hover:bg-gray-50 text-blue-dark text-xs font-black transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
                  >
                    <Plus size={14} />
                    <span>حساب جديد</span>
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Unified Courses.tsx Presentation Shell */}
          {(() => {
            const availableSubjects: string[] = Array.from(
              new Set<string>(
                lessonsContent
                  .map((item) => String(item.chapter || 'الرياضيات').trim())
                  .filter(Boolean)
              )
            );

            const normalizedSearch = lessonsSearchTerm.trim().toLowerCase();
            const filteredLessons = lessonsContent.filter((item) => {
              const subjectName = String(item.chapter || 'الرياضيات').trim();
              const matchesSubject =
                selectedSubjectForLessons === 'all' || subjectName === selectedSubjectForLessons;
              if (!matchesSubject) return false;
              if (!normalizedSearch) return true;
              const titleText = formatContentTitle(item).toLowerCase();
              return (
                titleText.includes(normalizedSearch) ||
                String(item.title || '').toLowerCase().includes(normalizedSearch) ||
                subjectName.toLowerCase().includes(normalizedSearch)
              );
            });

            const educationalCategories = [
              { id: 'lesson', label: 'الدروس المشروحة', icon: BookOpen },
              { id: 'exercise', label: 'سلاسل التمارين', icon: FileText },
              { id: 'summer_review', label: 'مراجعة صيفية', icon: Sun },
              { id: 'introductory_session', label: 'حصص تمهيدية', icon: Sparkles },
            ];

            const examCategories = [
              { id: 'assignment', label: 'فروض المراقبة', icon: FileText },
              { id: 'synthesis', label: 'الفروض التأليفية', icon: Award },
            ];

            const allCategories = [...educationalCategories, ...examCategories];

            const curriculumSections = [
              { id: 'algebra', label: 'الجبر / ALGÈBRE' },
              { id: 'geometry', label: 'الهندسة / GÉOMÉTRIE' },
              { id: 'stats', label: 'إحصاءات واحتمالات / STATISTIQUES' },
              { id: 'general', label: 'عام / GÉNÉRAL' },
            ];

            const getContentTypeLabel = (itemType: string) => {
              switch (itemType) {
                case 'lesson':
                  return 'درس فيديو';
                case 'summer_review':
                  return 'مراجعة صيفية';
                case 'introductory_session':
                  return 'حصة تمهيدية';
                case 'exercise':
                  return 'سلسلة تمارين';
                default:
                  return 'نموذج فرض';
              }
            };

            return (
              <div className="flex flex-col lg:flex-row rounded-[28px] border border-gray-100 bg-gray-50/50 overflow-hidden shadow-sm min-h-[620px]">
                {/* Unified Desktop Sidebar matching Courses.tsx */}
                <aside className="w-[290px] border-l border-gray-100 bg-white hidden lg:flex flex-col shrink-0">
                  <div className="p-6 border-b border-gray-50 bg-gradient-to-br from-blue-dark to-blue-mid text-white space-y-2">
                    <span className="text-[0.68rem] font-black tracking-wide text-white/60 block">
                      المستوى الدراسي الحالي
                    </span>
                    <div className="rounded-2xl bg-white/10 border border-white/10 px-4 py-3">
                      <p className="text-sm font-black text-gold-brand truncate">
                        {getLevelLabel(selectedLevelForLessons)}
                      </p>
                      <p className="text-xs font-medium text-white/75 mt-1 truncate">
                        {activeLessonsChild
                          ? `${activeLessonsChild.childData?.displayName || 'تلميذ'} · ${activeLessonsChild.childData?.subscriptionStatus === 'active' ? 'اشتراك نشط' : 'غير مشترك'}`
                          : 'وضع المعاينة المجانية'}
                      </p>
                    </div>
                  </div>

                  <div className="flex-1 overflow-y-auto p-5 space-y-6">
                    <div className="space-y-1.5">
                      <p className="px-3 text-[0.68rem] font-black tracking-wider text-gray-400 mb-2">
                        المحتوى التعليمي
                      </p>
                      {educationalCategories.map((cat) => {
                        const Icon = cat.icon;
                        const active = lessonsType === cat.id;
                        return (
                          <button
                            key={cat.id}
                            type="button"
                            onClick={() => setLessonsType(cat.id)}
                            className={cn(
                              "w-full flex items-center gap-3.5 p-3 rounded-xl transition-colors whitespace-nowrap shrink-0",
                              active
                                ? "bg-blue-light text-white shadow-md shadow-blue-500/10"
                                : "text-gray-500 hover:bg-gray-50 hover:text-blue-dark"
                            )}
                          >
                            <Icon size={18} className={cn("shrink-0", active ? "text-white" : "text-gray-400")} />
                            <span className="text-[0.92rem] font-bold truncate">{cat.label}</span>
                          </button>
                        );
                      })}
                    </div>

                    <div className="space-y-1.5">
                      <p className="px-3 text-[0.68rem] font-black tracking-wider text-gray-400 mb-2">
                        الفروض والاختبارات
                      </p>
                      {examCategories.map((cat) => {
                        const Icon = cat.icon;
                        const active = lessonsType === cat.id;
                        return (
                          <button
                            key={cat.id}
                            type="button"
                            onClick={() => setLessonsType(cat.id)}
                            className={cn(
                              "w-full flex items-center gap-3.5 p-3 rounded-xl transition-colors whitespace-nowrap shrink-0",
                              active
                                ? "bg-blue-light text-white shadow-md shadow-blue-500/10"
                                : "text-gray-500 hover:bg-gray-50 hover:text-blue-dark"
                            )}
                          >
                            <Icon size={18} className={cn("shrink-0", active ? "text-white" : "text-gray-400")} />
                            <span className="text-[0.92rem] font-bold truncate">{cat.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="p-5 border-t border-gray-50 bg-gray-50/30">
                    <div className="rounded-2xl bg-blue-dark p-4 text-white">
                      <p className="text-[0.68rem] font-bold text-blue-light mb-1">متابعة الولي</p>
                      <p className="text-xs font-medium text-white/75 leading-relaxed mb-3">
                        {activeLessonsChild && activeLessonsChild.childData?.subscriptionStatus !== 'active'
                          ? `فعّل اشتراك ${activeLessonsChild.childData?.firstName || 'الابن'} لفتح جميع الدروس والتمارين.`
                          : 'يمكنك متابعة حضور الأبناء وجداول الحصص المباشرة من لوحة التحكم.'}
                      </p>
                      <button
                        type="button"
                        onClick={() => {
                          if (activeLessonsChild && activeLessonsChild.childData?.subscriptionStatus !== 'active') {
                            setSelectedChildForReceipt(activeLessonsChild.childId);
                            setSearchParams({ tab: 'wallet' });
                          } else {
                            setSearchParams({ tab: 'children' });
                          }
                        }}
                        className="w-full py-2 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-black transition-colors whitespace-nowrap shrink-0"
                      >
                        {activeLessonsChild && activeLessonsChild.childData?.subscriptionStatus !== 'active'
                          ? 'تفعيل الاشتراك الآن'
                          : 'إدارة حسابات الأبناء'}
                      </button>
                    </div>
                  </div>
                </aside>

                {/* Main Content Area matching Courses.tsx */}
                <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
                  {/* Search & Filter Header */}
                  <div className="flex flex-wrap items-center justify-between gap-3 border-b border-gray-100 bg-white p-4 sm:p-5 sm:px-7 shadow-sm relative z-10">
                    <div className="relative flex-1 min-w-[220px] max-w-xl">
                      <input
                        type="text"
                        value={lessonsSearchTerm}
                        onChange={(e) => setLessonsSearchTerm(e.target.value)}
                        className="w-full rounded-[20px] border border-gray-100 bg-gray-50/50 p-3.5 pr-12 pl-10 text-sm font-bold text-blue-dark outline-none focus:border-blue-light focus:bg-white transition-all shadow-inner"
                        placeholder="ابحث عن درس، محور، أو تمرين..."
                      />
                      <Search
                        className="absolute right-4 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none"
                        size={18}
                      />
                      {lessonsSearchTerm && (
                        <button
                          type="button"
                          aria-label="مسح البحث"
                          onClick={() => setLessonsSearchTerm('')}
                          className="absolute left-3.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-blue-dark p-1"
                        >
                          <X size={15} />
                        </button>
                      )}
                    </div>

                    <div className="flex items-center gap-3 shrink-0">
                      {availableSubjects.length > 1 && (
                        <select
                          aria-label="تصفية حسب المادة أو المحور"
                          value={selectedSubjectForLessons}
                          onChange={(e) => setSelectedSubjectForLessons(e.target.value)}
                          className="rounded-xl border border-gray-200 bg-white px-3.5 py-2.5 text-xs font-black text-blue-dark outline-none focus:border-blue-brand cursor-pointer"
                        >
                          <option value="all">كل المواد والمحاور</option>
                          {availableSubjects.map((subjectName) => (
                            <option key={subjectName} value={subjectName}>
                              {subjectName}
                            </option>
                          ))}
                        </select>
                      )}

                      <span className="text-xs font-black text-gray-500 tabular-nums whitespace-nowrap">
                        {filteredLessons.length} عنصر متوفر
                      </span>
                    </div>
                  </div>

                  {/* Mobile Category Tabs (matching Courses.tsx lg:hidden bar) */}
                  <div
                    className="lg:hidden flex items-center justify-start gap-2 overflow-x-auto px-4 py-3 bg-white border-b border-gray-100 shrink-0"
                    style={{ scrollbarWidth: 'none', msOverflowStyle: 'none' }}
                  >
                    <div className="flex gap-2 min-w-max">
                      {allCategories.map((subItem) => {
                        const Icon = subItem.icon;
                        const active = lessonsType === subItem.id;
                        return (
                          <button
                            key={subItem.id}
                            type="button"
                            onClick={() => setLessonsType(subItem.id)}
                            className={cn(
                              "flex items-center gap-2 px-4 py-2.5 rounded-2xl text-[0.78rem] font-bold transition-colors border whitespace-nowrap shrink-0",
                              active
                                ? "bg-blue-dark text-white border-blue-dark shadow-sm"
                                : "bg-gray-50/60 text-gray-500 border-gray-100 hover:bg-gray-100/70 hover:text-blue-dark"
                            )}
                          >
                            <Icon size={14} className={active ? "text-gold-brand" : "text-gray-400"} />
                            <span>{subItem.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Grouped Lessons List matching Courses.tsx */}
                  <div className="flex-1 overflow-y-auto p-4 sm:p-6 md:p-8">
                    {lessonsLoading ? (
                      <div className="flex min-h-[380px] items-center justify-center">
                        <div className="text-center">
                          <Loader2 className="mx-auto animate-spin text-blue-light" size={44} />
                          <p className="mt-4 text-xs font-black text-gray-400">
                            جاري تحميل المحتوى...
                          </p>
                        </div>
                      </div>
                    ) : filteredLessons.length > 0 ? (
                      <div className="space-y-12 pb-8">
                        {curriculumSections.map((cat) => {
                          const catItems = filteredLessons.filter((item) => {
                            const itemCat = item.category || 'general';
                            return itemCat === cat.id;
                          });

                          if (catItems.length === 0) return null;

                          return (
                            <div key={cat.id} className="space-y-6">
                              <div className="flex items-center gap-4 sm:gap-6">
                                <div className="h-px flex-1 bg-gradient-to-l from-transparent via-gray-200 to-gray-200" />
                                <div className="flex flex-col items-center shrink-0">
                                  <h3 className="text-base sm:text-xl font-black text-blue-dark tracking-tight text-center">
                                    {cat.label}
                                  </h3>
                                  <div className="h-1 w-8 bg-gold-brand mt-1 rounded-full" />
                                </div>
                                <div className="h-px flex-1 bg-gradient-to-r from-transparent via-gray-200 to-gray-200" />
                              </div>

                              <div className="flex flex-col gap-4">
                                {catItems.map((item, idx) => {
                                  const childHasAccess = hasAccess(item.level, item.isFree);
                                  const subjectLabel = String(item.chapter || 'الرياضيات').trim();

                                  const handleOpenLesson = () => {
                                    if (childHasAccess) {
                                      setLessonsViewerItem(item);
                                    } else {
                                      setLockedPromptItem(item);
                                    }
                                  };

                                  return (
                                    <div
                                      key={item.id}
                                      className="group relative flex flex-col md:flex-row items-center gap-5 p-4 rounded-[28px] border border-gray-100 bg-white transition-all duration-300 hover:shadow-[0_15px_40px_rgba(0,0,0,0.06)] hover:-translate-y-0.5 min-w-0"
                                    >
                                      {/* Thumbnail */}
                                      <button
                                        type="button"
                                        onClick={handleOpenLesson}
                                        aria-label={childHasAccess ? `فتح ${formatContentTitle(item)}` : `محتوى مقفل: ${formatContentTitle(item)}`}
                                        className="relative w-full md:w-[180px] rounded-[20px] cursor-pointer overflow-hidden shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-brand"
                                      >
                                        <LessonMiniature
                                          item={item}
                                          isLocked={!childHasAccess}
                                          variant="row"
                                          showTypeBadge={false}
                                        />
                                      </button>

                                      {/* Content Info & Action */}
                                      <div className="flex-1 min-w-0 flex flex-col md:flex-row items-center gap-5 w-full">
                                        {/* Order Box */}
                                        <div className="flex flex-col items-center justify-center h-12 w-12 rounded-2xl bg-gray-50 border border-gray-100 text-blue-dark shrink-0">
                                          <span className="text-[0.6rem] font-black text-gray-400 leading-none mb-1">
                                            {item.type === 'summer_review'
                                              ? 'المحور'
                                              : item.type === 'introductory_session'
                                                ? 'الحصة'
                                                : 'الرقم'}
                                          </span>
                                          <span className="text-sm font-black leading-none tabular-nums">
                                            {item.order || idx + 1}
                                          </span>
                                        </div>

                                        <div className="flex-1 text-center md:text-right min-w-0 w-full">
                                          <div className="flex flex-wrap items-center justify-center md:justify-start gap-2 mb-1.5 text-[0.7rem]">
                                            <span className="font-black text-blue-light">
                                              {subjectLabel}
                                            </span>
                                            <span className="text-gray-300" aria-hidden="true">·</span>
                                            <span className="font-bold text-gray-400">
                                              {getContentTypeLabel(item.type)}
                                            </span>
                                          </div>
                                          <h4 className="text-[0.95rem] font-black text-blue-dark truncate leading-tight tracking-tight group-hover:text-blue-brand transition-colors">
                                            {formatContentTitle(item)}
                                          </h4>
                                        </div>

                                        <div className="shrink-0 w-full md:w-auto">
                                          <button
                                            type="button"
                                            onClick={handleOpenLesson}
                                            className={cn(
                                              "w-full md:w-[140px] flex items-center justify-center gap-2 rounded-[18px] py-3.5 text-[0.8rem] font-black transition-all duration-200 whitespace-nowrap shrink-0",
                                              childHasAccess
                                                ? "bg-blue-dark text-white hover:bg-blue-brand shadow-lg hover:shadow-blue-900/20"
                                                : "bg-amber-50/80 text-blue-dark border border-amber-200/80 hover:bg-gold-brand hover:border-gold-brand"
                                            )}
                                          >
                                            {childHasAccess ? (
                                              <>
                                                <Play size={12} fill="currentColor" />
                                                <span>شاهد الآن</span>
                                              </>
                                            ) : (
                                              <>
                                                <Lock size={12} className="text-amber-600" />
                                                <span>محتوى مقفل</span>
                                              </>
                                            )}
                                          </button>
                                        </div>
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <div className="flex min-h-[380px] items-center justify-center flex-col text-center px-4">
                        <div className="h-20 w-20 rounded-full bg-white border border-gray-100 flex items-center justify-center mb-5 shadow-sm">
                          <BookOpen size={36} strokeWidth={1.2} className="text-gray-300" />
                        </div>
                        <p className="font-black text-lg text-blue-dark/60">
                          لم نجد محتوى يطابق بحثك
                        </p>
                        <p className="text-sm font-medium text-gray-400 mt-1.5">
                          جرّب البحث بكلمات أخرى أو اختيار قسم آخر لمحتوى {getLevelLabel(selectedLevelForLessons)}
                        </p>
                        {(lessonsSearchTerm || selectedSubjectForLessons !== 'all' || lessonsType !== 'lesson') && (
                          <button
                            type="button"
                            onClick={() => {
                              setLessonsSearchTerm('');
                              setSelectedSubjectForLessons('all');
                              setLessonsType('lesson');
                            }}
                            className="mt-5 px-6 py-2.5 rounded-xl bg-blue-dark text-white text-xs font-black hover:bg-blue-brand transition-colors whitespace-nowrap shrink-0"
                          >
                            إعادة ضبط البحث
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            );
          })()}
        </div>
      ) : activeTab === 'children' ? (
        <div className="space-y-8 animate-in fade-in slide-in-from-bottom-4 duration-500">
           {renderChildren()}
        </div>
      ) : null}

      <AnimatePresence>
        {showLinkModal && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center p-4">
            <motion.div 
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => !linking && setShowLinkModal(false)}
              className="absolute inset-0 bg-blue-dark/40 backdrop-blur-sm" 
            />
            <motion.div 
              initial={{ opacity: 0, scale: 0.9, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.9, y: 20 }}
              className="relative w-full max-w-[480px] rounded-[32px] bg-white p-10 shadow-2xl overflow-hidden shadow-blue-900/20"
            >
              <div className="absolute top-0 right-0 p-8 opacity-[0.03] -mr-10 -mt-10">
                 <Plus size={160} />
              </div>
              <h3 className="mb-2 text-2xl font-black text-blue-dark">ربط تلميذ جديد</h3>
              <p className="mb-8 text-gray-400 text-sm font-bold">أدخل "رمز التلميذ" المتاح في صفحة الملف الشخصي لدى ابنك.</p>
              
              <form onSubmit={handleLinkChild} className="space-y-6">
                <div className="space-y-2">
                  <label className="text-[0.65rem] font-black text-gray-400 uppercase pr-2">رمز التلميذ (Student Code)</label>
                  <div className="relative">
                    <input 
                      required
                      value={childIdInput}
                      onChange={e => setChildIdInput(e.target.value)}
                      placeholder="أدخل الرمز هنا..."
                      className="w-full rounded-2xl border-none bg-gray-50 px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100 focus:ring-2 focus:ring-blue-light transition-all shadow-inner"
                    />
                    <Search className="absolute left-6 top-1/2 -translate-y-1/2 text-gray-300" size={18} />
                  </div>
                </div>

                {linkError && (
                  <p className="text-xs font-black text-red-500 bg-red-50 p-3 rounded-xl border border-red-100 flex items-center gap-2">
                    <AlertCircle size={14} />
                    {linkError}
                  </p>
                )}

                <div className="flex gap-4 pt-4">
                  <button 
                    type="button"
                    disabled={linking}
                    onClick={() => setShowLinkModal(false)}
                    className="flex-1 rounded-2xl border border-gray-100 py-4 text-sm font-black text-gray-400 hover:bg-gray-50 transition-all disabled:opacity-50"
                  >
                    إلغاء
                  </button>
                  <button 
                    disabled={linking || !childIdInput}
                    className="flex-[2] rounded-2xl bg-blue-light py-4 text-sm font-black text-white hover:bg-blue-brand shadow-xl shadow-blue-500/20 transition-all disabled:opacity-50 flex items-center justify-center gap-2"
                  >
                    {linking ? <Loader2 size={18} className="animate-spin" /> : <Plus size={18} />}
                    ربط الحساب
                  </button>
                </div>
              </form>
            </motion.div>
          </div>
        )}

        {showCreateChildModal && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 overflow-y-auto">
            <motion.div 
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => !loading && setShowCreateChildModal(false)}
              className="absolute inset-0 bg-blue-dark/40 backdrop-blur-sm" 
            />
            <motion.div 
              initial={{ opacity: 0, scale: 0.9, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.9, y: 20 }}
              className="relative w-full max-w-[680px] rounded-[32px] bg-white p-8 md:p-10 shadow-2xl overflow-y-auto max-h-[90vh] shadow-blue-900/20 text-right"
            >
              <h3 className="mb-2 text-2xl font-black text-blue-dark">إنشاء حساب جديد لابني</h3>
              <p className="mb-8 text-gray-400 text-sm font-bold">يرجى ملء البيانات التالية لإنشاء حساب تلميذ جديد وربطه بحسابك تلقائياً.</p>
              
              <form onSubmit={handleCreateChild} className="space-y-6">
                <div className="grid gap-6 md:grid-cols-2">
                  <div className="space-y-2">
                    <label className="text-[0.65rem] font-black text-gray-400 uppercase pr-2">الاسم الأول *</label>
                    <input 
                      required 
                      type="text" 
                      value={newChild.firstName} 
                      onChange={e => setNewChild({...newChild, firstName: e.target.value})} 
                      className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100 focus:ring-2 focus:ring-blue-light transition-all" 
                    />
                  </div>
                  <div className="space-y-2">
                    <label className="text-[0.65rem] font-black text-gray-400 uppercase pr-2">اللقب *</label>
                    <input 
                      required 
                      type="text" 
                      value={newChild.lastName} 
                      onChange={e => setNewChild({...newChild, lastName: e.target.value})} 
                      className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100 focus:ring-2 focus:ring-blue-light transition-all" 
                    />
                  </div>
                  <div className="space-y-2">
                    <label className="text-[0.65rem] font-black text-gray-400 uppercase pr-2">البريد الإلكتروني *</label>
                    <input 
                      required 
                      type="email" 
                      value={newChild.email} 
                      onChange={e => setNewChild({...newChild, email: e.target.value})} 
                      className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100 focus:ring-2 focus:ring-blue-light transition-all" 
                    />
                  </div>
                  <div className="space-y-2">
                    <label className="text-[0.65rem] font-black text-gray-400 uppercase pr-2">كلمة المرور *</label>
                    <input 
                      required 
                      type="password" 
                      value={newChild.password} 
                      onChange={e => setNewChild({...newChild, password: e.target.value})} 
                      className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100 focus:ring-2 focus:ring-blue-light transition-all" 
                    />
                  </div>
                  <div className="space-y-2">
                    <label className="text-[0.65rem] font-black text-gray-400 uppercase pr-2">رقم الهاتف (اختياري)</label>
                    <input 
                      type="tel" 
                      placeholder="مثال: 98765432" 
                      value={newChild.phone} 
                      onChange={e => setNewChild({...newChild, phone: e.target.value})} 
                      className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100 focus:ring-2 focus:ring-blue-light transition-all" 
                    />
                  </div>
                  <div className="space-y-2">
                    <label className="text-[0.65rem] font-black text-gray-400 uppercase pr-2">المستوى الدراسي *</label>
                    <select 
                      value={newChild.level} 
                      onChange={e => setNewChild({...newChild, level: e.target.value})} 
                      className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100 focus:ring-2 focus:ring-blue-light transition-all"
                    >
                      <option value="7">السنة السابعة أساسي</option>
                      <option value="8">السنة الثامنة أساسي</option>
                      <option value="9">السنة التاسعة أساسي</option>
                      <option value="1sec">السنة الأولى ثانوي</option>
                      <option value="2sec">السنة الثانية ثانوي</option>
                      <option value="3sec">السنة الثالثة ثانوي</option>
                      <option value="4sec">باكالوريا</option>
                    </select>
                  </div>
                  <div className="space-y-2">
                    <label className="text-[0.65rem] font-black text-gray-400 uppercase pr-2">تاريخ الميلاد *</label>
                    <input 
                      required 
                      type="date" 
                      value={newChild.birthDate} 
                      onChange={e => setNewChild({...newChild, birthDate: e.target.value})} 
                      className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100 focus:ring-2 focus:ring-blue-light transition-all" 
                    />
                  </div>
                  <div className="space-y-2">
                    <label className="text-[0.65rem] font-black text-gray-400 uppercase pr-2">الولاية *</label>
                    <select 
                      required 
                      value={newChild.wilaya} 
                      onChange={e => setNewChild({...newChild, wilaya: e.target.value})} 
                      className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100 focus:ring-2 focus:ring-blue-light transition-all"
                    >
                      <option value="">اختر الولاية</option>
                      {TUNISIAN_GOVERNORATES.map(gov => (
                        <option key={gov} value={gov}>{gov}</option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="flex gap-4 pt-4">
                  <button 
                    type="button"
                    disabled={loading}
                    onClick={() => setShowCreateChildModal(false)}
                    className="flex-1 rounded-2xl border border-gray-100 py-4 text-sm font-black text-gray-400 hover:bg-gray-50 transition-all disabled:opacity-50"
                  >
                    إلغاء
                  </button>
                  <button 
                    disabled={loading}
                    className="flex-[2] rounded-2xl bg-emerald-600 py-4 text-sm font-black text-white hover:bg-emerald-700 shadow-xl shadow-emerald-500/20 transition-all disabled:opacity-50 flex items-center justify-center gap-2"
                  >
                    {loading ? <Loader2 size={18} className="animate-spin" /> : <Plus size={18} />}
                    إنشاء الحساب
                  </button>
                </div>
              </form>
            </motion.div>
          </div>
        )}

        {createdChildCredentials && (
          <div className="fixed inset-0 z-[110] flex items-center justify-center p-4">
            <motion.div 
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setCreatedChildCredentials(null)}
              className="absolute inset-0 bg-blue-dark/55 backdrop-blur-sm" 
            />
            <motion.div 
              initial={{ opacity: 0, scale: 0.9, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.9, y: 20 }}
              className="relative w-full max-w-[480px] rounded-[32px] bg-white p-10 shadow-2xl overflow-hidden shadow-blue-900/20 text-right"
            >
              <div className="h-14 w-14 rounded-2xl bg-emerald-50 flex items-center justify-center text-emerald-600 mb-6">
                <CheckCircle2 size={32} />
              </div>
              <h3 className="mb-2 text-2xl font-black text-blue-dark">تم إنشاء الحساب بنجاح! 🎉</h3>
              <p className="mb-6 text-gray-400 text-sm font-bold">تم إنشاء حساب ابنك وربطه بملفك الشخصي تلقائياً. هذه هي معطيات تسجيل الدخول الخاصة به:</p>
              
              <div className="bg-gray-50 p-6 rounded-2xl border border-gray-100 space-y-4 text-right mb-6">
                <div>
                  <span className="text-[0.65rem] text-gray-400 font-bold block mb-1">الاسم واللقب</span>
                  <span className="text-sm font-black text-blue-dark">{createdChildCredentials.displayName}</span>
                </div>
                <div>
                  <span className="text-[0.65rem] text-gray-400 font-bold block mb-1">البريد الإلكتروني (أو رقم الهاتف)</span>
                  <span className="text-sm font-mono font-black text-blue-dark select-all">{createdChildCredentials.email}</span>
                </div>
                {createdChildCredentials.phone && (
                  <div>
                    <span className="text-[0.65rem] text-gray-400 font-bold block mb-1">رقم الهاتف</span>
                    <span className="text-sm font-mono font-black text-blue-dark select-all">{createdChildCredentials.phone}</span>
                  </div>
                )}
                <div>
                  <span className="text-[0.65rem] text-gray-400 font-bold block mb-1">كلمة المرور</span>
                  <span className="text-sm font-mono font-black text-blue-dark select-all">{createdChildCredentials.password}</span>
                </div>
              </div>

              <div className="flex gap-4">
                <button 
                  type="button"
                  onClick={() => {
                    const text = `حساب الابن في منصة مسار التميز:\nالاسم: ${createdChildCredentials.displayName}\nالبريد الإلكتروني: ${createdChildCredentials.email}\nكلمة المرور: ${createdChildCredentials.password}`;
                    navigator.clipboard.writeText(text);
                    toast.success('تم نسخ بيانات الدخول إلى الحافظة');
                  }}
                  className="flex-1 rounded-2xl bg-blue-dark py-4 text-sm font-black text-white hover:bg-[#0A0D14] transition-all flex items-center justify-center gap-2"
                >
                  <Copy size={16} />
                  نسخ البيانات
                </button>
                <button 
                  type="button"
                  onClick={() => {
                    const text = `حساب الابن في منصة مسار التميز:\nالاسم: ${createdChildCredentials.displayName}\nالبريد الإلكتروني: ${createdChildCredentials.email}\nكلمة المرور: ${createdChildCredentials.password}`;
                    if (navigator.share) {
                      navigator.share({
                        title: 'بيانات حساب الابن',
                        text: text,
                      }).catch(console.error);
                    } else {
                      navigator.clipboard.writeText(text);
                      toast.success('تم نسخ البيانات لعدم دعم ميزة المشاركة في هذا المتصفح');
                    }
                  }}
                  className="flex-1 rounded-2xl border border-gray-100 py-4 text-sm font-black text-gray-600 hover:bg-gray-50 transition-all flex items-center justify-center gap-2"
                >
                  <Share2 size={16} />
                  مشاركة البيانات
                </button>
              </div>

              <button 
                type="button"
                onClick={() => setCreatedChildCredentials(null)}
                className="w-full mt-4 py-3 rounded-2xl bg-gray-50 text-gray-500 hover:bg-gray-100 text-xs font-black transition-all"
              >
                إغلاق
              </button>
            </motion.div>
          </div>
        )}

        {selectedChildForDetails && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 overflow-y-auto">
            <motion.div 
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setSelectedChildForDetails(null)}
              className="absolute inset-0 bg-blue-dark/50 backdrop-blur-sm" 
            />
            <motion.div 
              initial={{ opacity: 0, scale: 0.95, y: 15 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 15 }}
              className="relative w-full max-w-[700px] rounded-[32px] bg-white p-8 shadow-2xl overflow-y-auto max-h-[92vh] shadow-blue-900/20 text-right font-Tajawal"
            >
              {/* Close Button */}
              <button 
                onClick={() => setSelectedChildForDetails(null)}
                className="absolute top-6 left-6 h-10 w-10 rounded-full bg-gray-50 flex items-center justify-center text-gray-400 hover:text-blue-dark hover:bg-gray-100 transition-all"
              >
                <X size={18} />
              </button>

              {/* Student Header Info */}
              <div className="flex items-center gap-5 pb-6 border-b border-gray-100 mb-6">
                <div className="flex h-16 w-16 items-center justify-center rounded-[22px] bg-blue-50 text-blue-brand font-black text-2xl uppercase shadow-sm">
                  {selectedChildForDetails.childData?.displayName?.charAt(0) || '?'}
                </div>
                <div className="min-w-0">
                  <h3 className="text-2xl font-black text-blue-dark">{selectedChildForDetails.childData?.displayName || 'تلميذ مجهول'}</h3>
                  <div className="flex flex-wrap items-center gap-2 mt-1">
                    <span className="text-[0.7rem] bg-gray-100 px-2.5 py-0.5 rounded-full text-gray-500 font-black">
                      {getLevelLabel(selectedChildForDetails.childData?.level)}
                    </span>
                    <div className={cn(
                      "h-2 w-2 rounded-full",
                      selectedChildForDetails.childData?.subscriptionStatus === 'active' ? "bg-emerald-500" : "bg-amber-500"
                    )} />
                    <span className={cn(
                      "text-[0.7rem] font-bold",
                      selectedChildForDetails.childData?.subscriptionStatus === 'active' ? "text-emerald-500" : "text-amber-500"
                    )}>
                      {selectedChildForDetails.childData?.subscriptionStatus === 'active' ? 'مشترك' : 'غير مشترك'}
                    </span>
                  </div>
                </div>
              </div>

              {/* Tabs inside Modal */}
              <div className="flex border-b border-gray-100 mb-6">
                <button
                  type="button"
                  onClick={() => setDetailsModalTab('info')}
                  className={cn(
                    "flex-1 pb-3 text-sm font-black transition-all border-b-2 text-center",
                    detailsModalTab === 'info' ? "border-blue-brand text-blue-brand" : "border-transparent text-gray-400 hover:text-gray-600"
                  )}
                >
                  البيانات والاشتراك
                </button>
                <button
                  type="button"
                  onClick={() => setDetailsModalTab('attendance')}
                  className={cn(
                    "flex-1 pb-3 text-sm font-black transition-all border-b-2 text-center",
                    detailsModalTab === 'attendance' ? "border-blue-brand text-blue-brand" : "border-transparent text-gray-400 hover:text-gray-600"
                  )}
                >
                  الحضور والغياب
                </button>
                <button
                  type="button"
                  onClick={() => setDetailsModalTab('schedule')}
                  className={cn(
                    "flex-1 pb-3 text-sm font-black transition-all border-b-2 text-center",
                    detailsModalTab === 'schedule' ? "border-blue-brand text-blue-brand" : "border-transparent text-gray-400 hover:text-gray-600"
                  )}
                >
                  الجدول والحصص
                </button>
              </div>

              {/* Tab 1: Info & Subscription */}
              {detailsModalTab === 'info' && (
                <div className="space-y-6">
                  <div className="grid gap-6 md:grid-cols-2">
                    <div className="bg-gray-50/50 p-4 rounded-2xl border border-gray-100/50">
                      <span className="text-[0.65rem] text-gray-400 font-bold block mb-1">البريد الإلكتروني</span>
                      <span className="text-sm font-bold text-blue-dark">{selectedChildForDetails.childData?.email || 'لا يوجد'}</span>
                    </div>
                    <div className="bg-gray-50/50 p-4 rounded-2xl border border-gray-100/50 font-mono">
                      <span className="text-[0.65rem] text-gray-400 font-bold block mb-1 font-Tajawal">رقم الهاتف</span>
                      <span className="text-sm font-bold text-blue-dark">{selectedChildForDetails.childData?.phone || 'لا يوجد'}</span>
                    </div>
                    <div className="bg-gray-50/50 p-4 rounded-2xl border border-gray-100/50">
                      <span className="text-[0.65rem] text-gray-400 font-bold block mb-1">الولاية</span>
                      <span className="text-sm font-bold text-blue-dark">{selectedChildForDetails.childData?.wilaya || 'لا يوجد'}</span>
                    </div>
                    <div className="bg-gray-50/50 p-4 rounded-2xl border border-gray-100/50 font-mono">
                      <span className="text-[0.65rem] text-gray-400 font-bold block mb-1 font-Tajawal">تاريخ الميلاد</span>
                      <span className="text-sm font-bold text-blue-dark">{selectedChildForDetails.childData?.birthDate || 'لا يوجد'}</span>
                    </div>
                  </div>

                  {/* Student Code copy block */}
                  <div className="p-5 rounded-2xl border border-gray-100 bg-gray-50/50 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                    <div>
                      <span className="text-[0.65rem] text-gray-400 font-bold block mb-1">رمز التلميذ (Student Code)</span>
                      <span className="text-xs font-mono font-black text-blue-dark">{selectedChildForDetails.childId}</span>
                    </div>
                    <button 
                      type="button"
                      onClick={() => {
                        navigator.clipboard.writeText(selectedChildForDetails.childId);
                        toast.success('تم نسخ رمز التلميذ بنجاح');
                      }}
                      className="self-end sm:self-center inline-flex items-center gap-2 text-xs font-black text-blue-brand hover:underline"
                    >
                      <Copy size={14} />
                      نسخ الرمز
                    </button>
                  </div>

                  {/* Subscription Status Block */}
                  <div className="p-6 rounded-3xl border border-gray-100 bg-white shadow-sm space-y-4">
                    <h4 className="text-sm font-black text-blue-dark flex items-center gap-2">
                      <Info size={16} className="text-blue-light" /> حالة الاشتراك
                    </h4>
                    {selectedChildForDetails.childData?.subscriptionStatus === 'active' ? (
                      <div className="space-y-4">
                        <div className="flex items-center gap-3 text-emerald-600 bg-emerald-50 border border-emerald-100 p-4 rounded-2xl">
                          <CheckCircle2 size={20} />
                          <div className="text-right">
                            <p className="text-xs font-black">الاشتراك نشط ومفعّل</p>
                            <p className="text-[0.68rem] font-bold opacity-90 mt-0.5 font-mono">
                              تاريخ انتهاء الصلاحية: {selectedChildForDetails.childData.subscriptionExpiry ? new Date(selectedChildForDetails.childData.subscriptionExpiry).toLocaleDateString('ar-TN') : 'غير محدد'}
                            </p>
                          </div>
                        </div>
                        {selectedChildForDetails.childData.subscriptionExpiry && (
                          <div className="p-5 rounded-2xl bg-gray-50 border border-gray-100 relative overflow-hidden">
                            <div className="absolute right-0 top-0 h-full w-1 bg-gold-brand" />
                            <CountdownTimer expiryDate={selectedChildForDetails.childData.subscriptionExpiry} />
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="space-y-4">
                        <div className="flex items-start gap-3 text-amber-600 bg-amber-50 border border-amber-100 p-4 rounded-2xl">
                          <AlertCircle size={20} className="shrink-0 mt-0.5" />
                          <div className="text-right">
                            <p className="text-xs font-black">الاشتراك غير مفعّل</p>
                            <p className="text-[0.68rem] font-bold opacity-90 mt-1 leading-relaxed">
                              الاشتراك غير مفعّل حالياً لهذا التلميذ. يرجى تفعيل الاشتراك لتتمكن من متابعة الدروس المباشرة، التقارير الأسبوعية، وجداول الحضور.
                            </p>
                          </div>
                        </div>
                        <button 
                          type="button"
                          onClick={() => {
                            setSelectedChildForReceipt(selectedChildForDetails.childId);
                            setSelectedChildForDetails(null);
                            setSearchParams({ tab: 'wallet' });
                          }}
                          className="w-full py-4 rounded-2xl bg-[#0A0D14] hover:bg-blue-dark text-white text-xs font-black transition-all flex items-center justify-center gap-2 shadow-lg"
                        >
                          <Rocket size={16} />
                          اشترك للتلميذ الآن
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Tab 2: Attendance */}
              {detailsModalTab === 'attendance' && (
                <div className="space-y-6">
                  {selectedChildForDetails.childData?.subscriptionStatus !== 'active' ? (
                    <div className="p-10 text-center bg-gray-50 rounded-2xl border border-dashed border-gray-200">
                      <Lock size={32} className="text-amber-500 mx-auto mb-3" />
                      <p className="text-sm font-black text-blue-dark">المحتوى مقفل 🔒</p>
                      <p className="text-[0.7rem] text-gray-400 font-bold mt-1 max-w-xs mx-auto leading-relaxed">
                        سجل الحضور والمتابعة متاح فقط للتلاميذ المشتركين بشكل نشط.
                      </p>
                    </div>
                  ) : (
                    <div className="space-y-4">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-black text-gray-400">إجمالي الحضور والنشاط</span>
                        <span className="text-xs font-black text-blue-brand bg-blue-50 px-3 py-1 rounded-full">
                          {(attendanceData[selectedChildForDetails.childId] || []).length} حصص
                        </span>
                      </div>
                      <div className="overflow-x-auto rounded-2xl border border-gray-100 max-h-[300px]">
                        <table className="w-full text-right">
                          <thead className="bg-gray-50 border-b border-gray-100 sticky top-0">
                            <tr>
                              <th className="px-4 py-3 text-[0.7rem] font-black text-gray-500 uppercase">المجموعة</th>
                              <th className="px-4 py-3 text-[0.7rem] font-black text-gray-500 uppercase">التاريخ والوقت</th>
                              <th className="px-4 py-3 text-[0.7rem] font-black text-gray-500 uppercase">الحالة</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-gray-50">
                            {(attendanceData[selectedChildForDetails.childId] || []).length > 0 ? (
                              (attendanceData[selectedChildForDetails.childId] || [])
                                .sort((a: any, b: any) => (b.timestamp?.toMillis?.() || 0) - (a.timestamp?.toMillis?.() || 0))
                                .map((record: any) => (
                                  <tr key={record.id} className="hover:bg-gray-50/30 transition-colors">
                                    <td className="px-4 py-4">
                                      <span className="text-xs font-black text-blue-dark">{record.groupName}</span>
                                    </td>
                                    <td className="px-4 py-4">
                                      <div className="flex flex-col font-mono">
                                        <span className="text-xs font-black text-blue-dark font-Tajawal">
                                          {record.timestamp?.toDate().toLocaleDateString('ar-TN')}
                                        </span>
                                        <span className="text-[0.62rem] font-bold text-gray-400">
                                          {record.timestamp?.toDate().toLocaleTimeString('ar-TN', { hour: '2-digit', minute: '2-digit' })}
                                        </span>
                                      </div>
                                    </td>
                                    <td className="px-4 py-4">
                                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-600 text-[0.62rem] font-black">
                                        <CheckCircle2 size={10} />
                                        حاضر
                                      </span>
                                    </td>
                                  </tr>
                                ))
                            ) : (
                              <tr>
                                <td colSpan={3} className="px-4 py-16 text-center text-gray-300 italic font-bold text-xs">
                                  لا توجد أي سجلات حضور مسجلة لهذا التلميذ حتى الآن.
                                </td>
                              </tr>
                            )}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Tab 3: Schedule & Lessons */}
              {detailsModalTab === 'schedule' && (
                <div className="space-y-6">
                  {selectedChildForDetails.childData?.subscriptionStatus !== 'active' ? (
                    <div className="p-10 text-center bg-gray-50 rounded-2xl border border-dashed border-gray-200">
                      <Lock size={32} className="text-amber-500 mx-auto mb-3" />
                      <p className="text-sm font-black text-blue-dark">المحتوى مقفل 🔒</p>
                      <p className="text-[0.7rem] text-gray-400 font-bold mt-1 max-w-xs mx-auto leading-relaxed">
                        جدول الحصص الأسبوعي متاح فقط للتلاميذ المشتركين بشكل نشط.
                      </p>
                    </div>
                  ) : (
                    <div className="grid gap-6 md:grid-cols-2">
                      {/* Weekly Schedule */}
                      <div className="space-y-4">
                        <p className="text-[0.68rem] font-black text-gray-400 uppercase tracking-wider flex items-center gap-2">
                          <Clock size={14} /> الجدول الأسبوعي الأساسي
                        </p>
                        {childSchedules[selectedChildForDetails.childId]?.schedule && childSchedules[selectedChildForDetails.childId].schedule.length > 0 ? (
                          <div className="grid gap-2.5 max-h-[250px] overflow-y-auto pr-1">
                            {childSchedules[selectedChildForDetails.childId].schedule.map((s: any, idx: number) => (
                              <div key={idx} className="flex items-center justify-between p-3.5 rounded-xl bg-gray-50 border border-gray-100/50">
                                <span className="text-[0.68rem] font-black text-blue-dark bg-white px-2.5 py-0.5 rounded-lg border border-gray-100 shadow-sm">{s.day}</span>
                                <div className="flex items-center gap-1.5 text-[0.68rem] font-bold text-gray-500 font-mono">
                                  <span>{s.startTime}</span>
                                  <span>←</span>
                                  <span>{s.endTime}</span>
                                </div>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <div className="p-6 text-center bg-gray-50 rounded-2xl border border-gray-100 text-[0.65rem] text-gray-400 italic">
                            لم يتم تعيين جدول أسبوعي للمجموعة حالياً
                          </div>
                        )}
                      </div>

                      {/* Live Sessions */}
                      <div className="space-y-4">
                        <p className="text-[0.68rem] font-black text-gray-400 uppercase tracking-wider flex items-center gap-2">
                          <Video size={14} /> الحصص والدروس الأخيرة
                        </p>
                        {childSessions[selectedChildForDetails.childId] && childSessions[selectedChildForDetails.childId].length > 0 ? (
                          <div className="grid gap-2.5 max-h-[250px] overflow-y-auto pr-1">
                            {childSessions[selectedChildForDetails.childId].map((session: any) => (
                              <div key={session.id} className="p-3.5 rounded-xl bg-gray-50 border border-gray-100/50 space-y-2">
                                <div className="flex items-center justify-between">
                                  <span className="text-[0.68rem] font-black text-blue-dark truncate max-w-[130px]">{session.title}</span>
                                  <span className={cn(
                                    "px-2 py-0.5 rounded text-[0.58rem] font-black shrink-0",
                                    session.status === 'completed' ? "bg-emerald-50 text-emerald-600" : "bg-blue-50 text-blue-600"
                                  )}>
                                    {session.status === 'completed' ? 'مكتملة' : 'مجدولة'}
                                  </span>
                                </div>
                                <div className="flex justify-between items-center text-[0.6rem] text-gray-400 font-bold font-mono">
                                  <span className="font-Tajawal">{session.subject}</span>
                                  <span>{session.startTime ? new Date(session.startTime).toLocaleDateString('ar-TN') : ''}</span>
                                </div>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <div className="p-6 text-center bg-gray-50 rounded-2xl border border-gray-100 text-[0.65rem] text-gray-400 italic font-Tajawal">
                            لا توجد حصص مباشرة مسجلة حالياً
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Close Bottom Button */}
              <button 
                type="button"
                onClick={() => setSelectedChildForDetails(null)}
                className="w-full mt-8 py-3.5 rounded-2xl bg-gray-50 hover:bg-gray-100 text-gray-500 hover:text-gray-700 text-xs font-black transition-all text-center"
              >
                إغلاق
              </button>
            </motion.div>
          </div>
        )}

        {lessonsViewerItem && (
          <div className="fixed inset-0 z-[2000] flex items-center justify-center bg-black/95 backdrop-blur-3xl animate-in fade-in duration-300">
             <div className="relative w-full h-full flex flex-col lg:flex-row overflow-hidden">
                {/* Main Stage (Player/PDF) */}
                <div className="flex-1 h-full flex flex-col bg-black">
                   {/* Top Controls Overlay */}
                   <div className="absolute top-0 left-0 right-0 z-50 flex items-center justify-between p-6 px-10 bg-gradient-to-b from-black/80 to-transparent">
                      <div className="flex items-center gap-4">
                         <button onClick={() => setLessonsViewerItem(null)} className="h-10 w-10 rounded-xl bg-white/10 text-white flex items-center justify-center hover:bg-white/20 transition-all border border-white/25">
                            <X size={20} />
                         </button>
                         <div className="text-right">
                            <h3 className="font-black text-white text-base leading-none">{lessonsViewerItem.title}</h3>
                            <div className="flex items-center gap-2.5 mt-1.5 justify-start">
                               <span className="text-[0.6rem] font-black text-gold-light uppercase tracking-widest bg-gold-brand/10 px-1.5 py-0.5 rounded border border-gold-brand/20">
                                 {getLevelLabel(lessonsViewerItem.level)}
                               </span>
                               <span className="text-[0.6rem] text-white/40 font-bold">{lessonsViewerItem.chapter}</span>
                            </div>
                         </div>
                      </div>

                      <div className="flex items-center gap-3">
                         {lessonsActiveRes?.type === 'pdf' && (
                            <>
                              <a 
                                href={lessonsActiveRes.url} 
                                target="_blank" 
                                rel="noopener noreferrer" 
                                className="hidden sm:flex items-center gap-2 px-4 py-2.5 rounded-xl bg-white/10 hover:bg-white text-white hover:text-blue-dark font-black text-xs transition-all border border-white/15"
                              >
                                 <ExternalLink size={14} />
                                 <span>فتح في نافذة مستقلة</span>
                              </a>
                              <a 
                                href={lessonsActiveRes.url} 
                                download
                                className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-gold-brand hover:bg-gold-light text-blue-dark font-black text-xs transition-all shadow-md shadow-gold-500/10"
                              >
                                 <Download size={14} />
                                 <span>تحميل الوثيقة</span>
                              </a>
                            </>
                         )}
                      </div>
                   </div>

                   {/* Content Frame */}
                   <div className="flex-1 flex items-center justify-center relative pt-20 lg:pt-0">
                      {lessonsActiveRes?.type === 'video' ? (
                         <div className="w-full h-full">
                            <iframe 
                              className="w-full h-full border-none" 
                              src={`https://www.youtube.com/embed/${extractYTId(lessonsActiveRes.url)}?rel=0&autoplay=1&modestbranding=1`} 
                              allowFullScreen 
                              allow="autoplay"
                            />
                         </div>
                      ) : lessonsActiveRes?.type === 'pdf' ? (
                         <div className="w-full h-full bg-[#1a1a1a] flex flex-col">
                            <div className="flex-1 relative">
                               <iframe 
                                 className="w-full h-full border-none" 
                                 src={`https://docs.google.com/viewer?url=${encodeURIComponent(lessonsActiveRes.url)}&embedded=true`} 
                                 title={lessonsActiveRes.name}
                               />
                            </div>
                         </div>
                      ) : (
                         <div className="text-white/20 flex flex-col items-center gap-3">
                            <Loader2 className="animate-spin" size={36} />
                            <p className="font-black text-xs uppercase tracking-widest">جاري التجهيز...</p>
                         </div>
                      )}
                   </div>
                </div>

                {/* Resource Sidebar */}
                <aside className="w-full lg:w-[350px] h-full bg-blue-dark border-r border-white/5 flex flex-col shadow-2xl relative z-40 text-right">
                   <div className="p-6 border-b border-white/5 bg-white/5">
                      <p className="text-[0.6rem] font-black text-blue-light uppercase tracking-wider mb-2">قائمة المحتويات</p>
                      <h4 className="text-white font-black text-base">مصادر الدرس المتاحة</h4>
                   </div>

                   <div className="flex-1 overflow-y-auto p-5 space-y-3">
                      {(lessonsViewerItem.videoUrls || (lessonsViewerItem.videoUrl ? [lessonsViewerItem.videoUrl] : [])).map((url: string, idx: number) => url && (
                         <button 
                            key={`lessons-vid-${idx}`}
                            onClick={() => setLessonsActiveRes({ type: 'video', url, name: idx === 0 ? 'شرح الفيديو' : `فيديو ${idx + 1}` })}
                            className={cn(
                              "w-full p-4 rounded-2xl flex items-center gap-3 text-right border transition-all",
                              lessonsActiveRes?.url === url 
                                ? "bg-white/10 border-white/20 text-white" 
                                : "bg-white/5 border-transparent text-white/60 hover:bg-white/10 hover:text-white"
                            )}
                         >
                            <Video size={18} className="shrink-0" />
                            <div className="min-w-0 flex-1">
                              <p className="text-xs font-black truncate">{idx === 0 ? "شرح بالفيديو" : `فيديو إضافي ${idx + 1}`}</p>
                              <p className="text-[0.62rem] opacity-60 font-bold mt-0.5">الحل المفصل والمنهجية</p>
                            </div>
                         </button>
                      ))}

                      {lessonsViewerItem.pdfText && (
                         <button 
                            onClick={() => setLessonsActiveRes({ type: 'pdf', url: lessonsViewerItem.pdfText, name: 'الوثيقة التعليمية' })}
                            className={cn(
                              "w-full p-4 rounded-2xl flex items-center gap-3 text-right border transition-all",
                              lessonsActiveRes?.url === lessonsViewerItem.pdfText 
                                ? "bg-white/10 border-white/20 text-white" 
                                : "bg-white/5 border-transparent text-white/60 hover:bg-white/10 hover:text-white"
                            )}
                         >
                            <FileText size={18} className="shrink-0" />
                            <div className="min-w-0 flex-1">
                              <p className="text-xs font-black truncate">{lessonsViewerItem.type === 'lesson' ? "ملخص الدرس" : lessonsViewerItem.type === 'summer_review' ? "ملخص المحور" : lessonsViewerItem.type === 'introductory_session' ? "ملخص الحصة" : "نص التمرين / الفرض"}</p>
                              <p className="text-[0.62rem] opacity-60 font-bold mt-0.5">وثيقة بصيغة PDF</p>
                            </div>
                         </button>
                      )}

                      {lessonsViewerItem.pdfSolution && (
                         <button 
                            onClick={() => setLessonsActiveRes({ type: 'pdf', url: lessonsViewerItem.pdfSolution, name: 'الإصلاح النموذجي' })}
                            className={cn(
                              "w-full p-4 rounded-2xl flex items-center gap-3 text-right border transition-all",
                              lessonsActiveRes?.url === lessonsViewerItem.pdfSolution 
                                ? "bg-white/10 border-white/20 text-white" 
                                : "bg-white/5 border-transparent text-white/60 hover:bg-white/10 hover:text-white"
                            )}
                         >
                            <Award size={18} className="shrink-0" />
                            <div className="min-w-0 flex-1">
                              <p className="text-xs font-black truncate">الإصلاح النموذجي</p>
                              <p className="text-[0.62rem] opacity-60 font-bold mt-0.5">النتائج والتعليلات</p>
                            </div>
                         </button>
                      )}

                      {lessonsViewerItem.pdfUrl && !lessonsViewerItem.pdfText && (
                         <button 
                            onClick={() => setLessonsActiveRes({ type: 'pdf', url: lessonsViewerItem.pdfUrl, name: 'الوثيقة التعليمية' })}
                            className={cn(
                              "w-full p-4 rounded-2xl flex items-center gap-3 text-right border transition-all",
                              lessonsActiveRes?.url === lessonsViewerItem.pdfUrl 
                                ? "bg-white/10 border-white/20 text-white" 
                                : "bg-white/5 border-transparent text-white/60 hover:bg-white/10 hover:text-white"
                            )}
                         >
                            <FileText size={18} className="shrink-0" />
                            <div className="min-w-0 flex-1">
                              <p className="text-xs font-black truncate">الوثيقة التعليمية</p>
                              <p className="text-[0.62rem] opacity-60 font-bold mt-0.5">قواعد هامة وملخصات</p>
                            </div>
                         </button>
                      )}
                   </div>

                   <div className="p-6 border-t border-white/5 bg-white/5 flex items-center justify-between text-white/50 text-[0.65rem]">
                     <span>أكاديمية مسار التميز</span>
                     <button onClick={() => setLessonsViewerItem(null)} className="text-white hover:underline font-black">إغلاق</button>
                   </div>
                </aside>
             </div>
          </div>
        )}
      </AnimatePresence>

      <LockedLessonModal
        item={lockedPromptItem}
        onClose={() => setLockedPromptItem(null)}
        userRole="parent"
        childName={activeLessonsChild?.childData?.displayName}
        levelLabel={getLevelLabel(lockedPromptItem?.level || activeLessonsChild?.childData?.level || selectedLevelForLessons)}
        ctaLabel={
          activeLessonsChild
            ? undefined
            : 'ربط حساب ابن وتفعيل الاشتراك'
        }
        onSubscribe={() => {
          if (activeLessonsChild?.childId) {
            setSelectedChildForReceipt(activeLessonsChild.childId);
            setSearchParams({ tab: 'wallet' });
          } else {
            setSearchParams({ tab: 'children' });
          }
        }}
      />
    </>
  );
}
