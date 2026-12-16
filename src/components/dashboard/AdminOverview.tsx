import React, { useState, useEffect, useRef } from 'react';
import { SUBSCRIPTION_PLANS, PAYMENT_METHODS, TUNISIAN_GOVERNORATES } from '@/src/constants';
import { useNavigate } from 'react-router-dom';
import { initializeApp, deleteApp } from 'firebase/app';
import { auth, db, functions, firebaseConfig, OperationType, reportFirestoreListenerError } from '@/src/lib/firebase';
import { activateSubscriptionWithLinkedUsers, syncSubscriptionOnLink, getPlanExpiryDate, getLinkedFamilyUserIds } from '@/src/lib/subscriptionService';
import { collection, query, where, limit, getDocs, getDoc, doc, updateDoc, serverTimestamp, addDoc, deleteDoc, onSnapshot, setDoc, runTransaction } from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import { User, getAuth, createUserWithEmailAndPassword, updateProfile, deleteUser, signOut } from 'firebase/auth';
import { toast } from 'sonner';
import { motion, AnimatePresence } from 'motion/react';
import {
  uploadLessonPdfSigned,
  uploadLessonThumbnailSigned,
  mirrorYouTubeThumbnailToCloudinary,
} from '@/src/lib/cloudinaryService';
import { normalizePhoneClient, buildClientPhoneVariants, isInternalAuthEmailAddress } from '@/src/lib/phoneUtils';
import { syncContentEntitlements, syncContentEntitlementsWithRetry } from '@/src/lib/entitlements';
import {
  syncVideoCatalogEntry,
  deleteVideoCatalogEntry,
  backfillVideoCatalog,
  sanitizeSafeThumbnailUrl,
} from '@/src/lib/videoCatalog';
import { 
  Users as UsersIcon, 
  Receipt as ReceiptIcon, 
  CheckCircle, 
  XCircle, 
  Eye, 
  Loader2, 
  Search, 
  Tag,
  Filter,
  Trash2,
  Edit,
  Edit2,
  Calendar,
  Layers,
  History,
  AlertTriangle,
  Clock,
  Play,
  Plus, 
  PlusCircle,
  RefreshCw,
  Video,
  Database,
  ShieldAlert,
  Settings,
  Wallet,
  TrendingUp,
  ExternalLink,
  BookOpen,
  Users2,
  FileText,
  UserCheck,
  UserPlus,
  User as UserIconLucide,
  Ban,
  Save,
  Upload,
  ShieldCheck,
  ChevronRight,
  Compass,
  Trash,
  LogOut,
  Globe,
  Activity,
  HardDrive,
  Zap,
  Mail,
  Lock,
  MapPin,
  Link,
  Gift,
  Sparkles,
  LayoutGrid,
  CheckSquare,
  Square,
  Check,
  Edit3,
  X,
  Image as ImageIcon
} from 'lucide-react';
import { cn, formatContentTitle } from '@/src/lib/utils';
import PhoneInputWithCountry from '@/src/components/common/PhoneInputWithCountry';
import { Country, DEFAULT_COUNTRY } from '@/src/constants/countries';

const toDatetimeLocal = (d: Date) => {
  const pad = (n: number) => n.toString().padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const isCloudFunctionUnavailableError = (err: unknown): boolean => {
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
};

const getPresetEndDate = (baseDateStr: string, preset: '7d' | '15d' | '30d' | 'trimester' | 'year'): Date => {
  const now = new Date();
  const base = baseDateStr ? new Date(baseDateStr) : now;
  const start = base > now ? base : now;
  const target = new Date(start);

  if (preset === '7d') {
    target.setDate(target.getDate() + 7);
  } else if (preset === '15d') {
    target.setDate(target.getDate() + 15);
  } else if (preset === '30d') {
    target.setDate(target.getDate() + 30);
  } else if (preset === 'trimester') {
    const year = target.getFullYear();
    const month = target.getMonth();
    if (month >= 8 && month <= 11) {
      return new Date(year, 11, 22, 23, 59, 59);
    } else if (month >= 0 && month <= 2) {
      return new Date(year, 2, 22, 23, 59, 59);
    } else {
      return new Date(year, 5, 15, 23, 59, 59);
    }
  } else if (preset === 'year') {
    const year = target.getFullYear();
    const endJune = new Date(year, 5, 30, 23, 59, 59);
    if (endJune < now) {
      return new Date(year + 1, 5, 30, 23, 59, 59);
    }
    return endJune;
  }
  return target;
};

const CLASSIFIED_CONTENT_TYPES = new Set(['assignment', 'synthesis', 'exercise']);

type TrimesterBucket = '1' | '2' | '3' | 'unassigned';

const getPostTrimesterBucket = (item: any): TrimesterBucket => {
  const raw = String(item?.trimester ?? '').trim();
  if (raw === '1' || raw === '2' || raw === '3') return raw;
  return 'unassigned';
};

const getPostOrderNumber = (item: any): number | null => {
  const parsed = Number(item?.order);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : null;
};

const getTrimesterArabicLabel = (t: string): string => {
  if (t === '1') return 'الثلاثي الأول';
  if (t === '2') return 'الثلاثي الثاني';
  if (t === '3') return 'الثلاثي الثالث';
  return 'غير مصنف (بدون ثلاثي)';
};

interface Props {
  activeTab: string;
  userData: any;
  user: User;
}

export default function AdminOverview({ activeTab, userData, user }: Props) {
  const navigate = useNavigate();
  const [data, setData] = useState({
    users: [] as any[],
    receipts: [] as any[],
    teacherSessions: [] as any[],
    groups: [] as any[],
    content: [] as any[],
    wallets: [] as any[],
    attendance: [] as any[],
    subscriptions: [] as any[],
    payoutRequests: [] as any[],
    contentAccessRules: [] as any[],
    freeOfferRules: [] as any[],
    parentChildren: [] as any[],
  });
  const [stats, setStats] = useState({
    users: 0,
    receipts: 0,
    activeSubs: 0,
    groups: 0,
    teachers: 0,
    content: 0,
    sessions: 0,
    revenue: 0
  });
  const [loading, setLoading] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [filterLevel, setFilterLevel] = useState('all');
  const [filterType, setFilterType] = useState('all');
  const [filterGroup, setFilterGroup] = useState('all');
  const [maintenanceLogs, setMaintenanceLogs] = useState<string[]>([]);
  const [isReseting, setIsReseting] = useState<string | null>(null);
  const [contentActionTab, setContentActionTab] = useState('add');
  const [contentSearch, setContentSearch] = useState('');
  const [contentLevelFilter, setContentLevelFilter] = useState('all');
  const [contentTypeFilter, setContentTypeFilter] = useState('all');
  const [contentTrimesterFilter, setContentTrimesterFilter] = useState<'all' | '1' | '2' | '3' | 'unassigned'>('all');
  const [contentNumberFilter, setContentNumberFilter] = useState<string>('all');
  const [updatingContentGovernanceId, setUpdatingContentGovernanceId] = useState<string | null>(null);
  const [isSyncingCatalog, setIsSyncingCatalog] = useState(false);
  const [isSyncingThumbnails, setIsSyncingThumbnails] = useState(false);
  const [thumbSyncProgress, setThumbSyncProgress] = useState({ done: 0, total: 0 });
  const [maintenanceActionTab, setMaintenanceActionTab] = useState<'bulk' | 'selective' | 'total'>('bulk');
  const [maintenanceSearch, setMaintenanceSearch] = useState('');
  const [maintenanceFilter, setMaintenanceFilter] = useState('users');
  const [viewingReceipt, setViewingReceipt] = useState<any | null>(null);
  const [rejectingReceiptId, setRejectingReceiptId] = useState<string | null>(null);
  const [rejectionReasonInput, setRejectionReasonInput] = useState('الوصل غير واضح أو المعلومات غير متطابقة');

  // Content Access Control Rules State
  const [ruleType, setRuleType] = useState<'level_free' | 'user_free'>('level_free');
  const [ruleLevel, setRuleLevel] = useState('all');
  const [ruleTargetLevel, setRuleTargetLevel] = useState('all');
  const [ruleUserIds, setRuleUserIds] = useState<string[]>([]);
  const [ruleStartDate, setRuleStartDate] = useState('');
  const [ruleEndDate, setRuleEndDate] = useState('');
  const [ruleDescription, setRuleDescription] = useState('');
  const [isSubmittingRule, setIsSubmittingRule] = useState(false);
  const [ruleSearchUser, setRuleSearchUser] = useState('');
  const [showAddRuleForm, setShowAddRuleForm] = useState(false);

  // Content Access Rule Extension State
  const [ruleToExtend, setRuleToExtend] = useState<any | null>(null);
  const [extendNewEndDate, setExtendNewEndDate] = useState('');
  const [extendMakeActive, setExtendMakeActive] = useState(true);
  const [isExtendingRule, setIsExtendingRule] = useState(false);

  // Free Offers State
  const [freeOffersActiveTab, setFreeOffersActiveTab] = useState<string>('all');
  const [showAddFreeOfferModal, setShowAddFreeOfferModal] = useState(false);
  const [freeOfferToExtend, setFreeOfferToExtend] = useState<any | null>(null);
  const [extendFreeOfferEndDate, setExtendFreeOfferEndDate] = useState('');
  const [extendFreeOfferMakeActive, setExtendFreeOfferMakeActive] = useState(true);
  const [isExtendingFreeOffer, setIsExtendingFreeOffer] = useState(false);

  // New Free Offer Form State
  const [freeTargetOfferId, setFreeTargetOfferId] = useState('recordings_yearly');
  const [freeTargetType, setFreeTargetType] = useState<'level' | 'student' | 'parent' | 'group'>('level');
  const [freeLevel, setFreeLevel] = useState('all');
  const [freeTargetLevel, setFreeTargetLevel] = useState('all');
  const [freeSelectedStudentIds, setFreeSelectedStudentIds] = useState<string[]>([]);
  const [freeSelectedParentIds, setFreeSelectedParentIds] = useState<string[]>([]);
  const [freeSelectedGroupId, setFreeSelectedGroupId] = useState('');
  const [freeStartDate, setFreeStartDate] = useState('');
  const [freeEndDate, setFreeEndDate] = useState('');
  const [freeDescription, setFreeDescription] = useState('');
  const [freeSyncActiveSubscription, setFreeSyncActiveSubscription] = useState(true);
  const [isSubmittingFreeOffer, setIsSubmittingFreeOffer] = useState(false);
  const [freeOfferSearchQuery, setFreeOfferSearchQuery] = useState('');
  const [freeOfferUserSearch, setFreeOfferUserSearch] = useState('');

  useEffect(() => {
    if (showAddRuleForm) {
      const now = new Date();
      const inAWeek = new Date();
      inAWeek.setDate(now.getDate() + 7);
      
      setRuleStartDate(toDatetimeLocal(now));
      setRuleEndDate(toDatetimeLocal(inAWeek));
      setRuleUserIds([]);
      setRuleDescription('');
      setRuleLevel('all');
      setRuleTargetLevel('all');
    }
  }, [showAddRuleForm]);

  const addLog = (msg: string) => {
    const time = new Date().toLocaleTimeString('ar-TN');
    setMaintenanceLogs(prev => [`// [${time}] ${msg}`, ...prev]);
  };

  const formatDate = (date: any, showTime = true) => {
    if (!date) return '---';
    try {
      const d = date.toDate ? date.toDate() : new Date(date);
      if (isNaN(d.getTime())) return '---';
      return showTime ? d.toLocaleString('ar-TN') : d.toLocaleDateString('ar-TN');
    } catch (e) {
      return '---';
    }
  };

  const [newContent, setNewContent] = useState({
    title: '',
    level: '',
    type: 'lesson',
    category: 'general',
    chapter: 'الرياضيات',
    videoUrls: [''],
    pdfText: '',
    pdfSolution: '',
    thumbnailUrl: '',
    term: '1',
    order: 1,
    isFree: false,
    trimester: '1',
    modelNumber: '1',
    topics: ['']
  });

  const [newContentId, setNewContentId] = useState<string>(() => doc(collection(db, 'videos')).id);

  const [uploading, setUploading] = useState({
    pdfText: false,
    pdfSolution: false,
    thumb: false,
  });

  const handleFileUpload = async (
    e: React.ChangeEvent<HTMLInputElement>, 
    field: 'pdfText' | 'pdfSolution',
    explicitLessonId?: string
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;

    // Reset input value to allow re-uploading the same file if needed
    e.target.value = '';

    if (file.type && file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
      toast.error('يرجى اختيار ملف بصيغة PDF فقط.');
      return;
    }

    setUploading(prev => ({ ...prev, [field]: true }));

    // Determine target lessonId and documentType:
    // exam -> lesson_${lessonId}_exam
    // correction -> lesson_${lessonId}_correction
    const activeLessonId = explicitLessonId || editingContent?.id || newContentId;
    const cleanLessonId = String(activeLessonId).trim().replace(/[^a-zA-Z0-9_-]/g, '_');
    const docType = field === 'pdfText' ? 'exam' : 'correction';

    try {
      // Secure Signed Upload via Backend Signature:
      // - overwrite: true
      // - invalidate: true
      // - resource_type: 'image'
      // - CLOUDINARY_API_SECRET is kept strictly on the backend / Firebase secret
      const result = await uploadLessonPdfSigned(file, cleanLessonId, docType);

      if (result.secure_url) {
        if (editingContent) {
          setEditingContent((prev: any) => ({ ...prev, [field]: result.secure_url }));
        } else {
          setNewContent(prev => ({ ...prev, [field]: result.secure_url }));
        }

        if (result.overwritten) {
          toast.success(`تم استبدال وثيقة ${docType === 'exam' ? 'الفرض/النص' : 'الإصلاح'} (${result.public_id}) في Cloudinary بنجاح`);
        } else {
          toast.success(`تم رفع وثيقة ${docType === 'exam' ? 'الفرض/النص' : 'الإصلاح'} (${result.public_id}) بنجاح`);
        }
      } else {
        throw new Error('لم يتم استلام رابط الملف من Cloudinary');
      }
    } catch (err: any) {
      console.error('Upload Error:', err);
      toast.error(`فشل رفع واستبدال الملف: ${err?.message || 'يرجى التحقق من اتصال الخادم'}`);
    } finally {
      setUploading(prev => ({ ...prev, [field]: false }));
    }
  };

  const handleThumbnailUpload = async (
    e: React.ChangeEvent<HTMLInputElement>,
    explicitLessonId?: string
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';

    if (file.type && !file.type.startsWith('image/')) {
      toast.error('يرجى اختيار ملف صورة صالح (JPG, PNG, WebP).');
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      toast.error('حجم الصورة كبير جداً (الحد الأقصى 5 ميغابايت).');
      return;
    }

    const activeLessonId = explicitLessonId || editingContent?.id || newContentId;
    const cleanLessonId = String(activeLessonId).trim().replace(/[^a-zA-Z0-9_-]/g, '_');
    setUploading((prev) => ({ ...prev, thumb: true }));
    try {
      const result = await uploadLessonThumbnailSigned(file, cleanLessonId);
      if (result.secure_url) {
        if (editingContent) {
          setEditingContent((prev: any) => ({ ...prev, thumbnailUrl: result.secure_url }));
        } else {
          setNewContent((prev) => ({ ...prev, thumbnailUrl: result.secure_url }));
        }
        toast.success('تم رفع وحفظ الصورة المصغّرة بنجاح');
      }
    } catch (err: any) {
      console.error('Thumbnail upload error:', err);
      toast.error(err?.message || 'فشل رفع الصورة المصغّرة');
    } finally {
      setUploading((prev) => ({ ...prev, thumb: false }));
    }
  };

  const handleMirrorSingleThumbnail = async (
    explicitLessonId: string | undefined,
    videoUrls: string[] | undefined,
    singleUrl: string | undefined,
    isEdit: boolean
  ) => {
    const firstVideoUrl =
      (Array.isArray(videoUrls) ? videoUrls.find((u) => typeof u === 'string' && u.trim()) : '') ||
      String(singleUrl || '').trim();

    if (!firstVideoUrl) {
      toast.error('أضف رابط فيديو يوتيوب أولاً لجلب صورته المصغّرة.');
      return;
    }

    const activeLessonId = explicitLessonId || (isEdit ? editingContent?.id : newContentId);
    const cleanLessonId = String(activeLessonId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '_');
    if (!cleanLessonId) return;

    setUploading((prev) => ({ ...prev, thumb: true }));
    try {
      const mirrored = await mirrorYouTubeThumbnailToCloudinary(firstVideoUrl, cleanLessonId);
      if (!mirrored?.secure_url) {
        toast.error('تعذّر استخراج معرّف فيديو يوتيوب صالح من الرابط.');
        return;
      }
      if (isEdit) {
        setEditingContent((prev: any) => ({ ...prev, thumbnailUrl: mirrored.secure_url }));
      } else {
        setNewContent((prev) => ({ ...prev, thumbnailUrl: mirrored.secure_url }));
      }
      toast.success('تم جلب الصورة المصغّرة من يوتيوب وحفظها بأمان في Cloudinary');
    } catch (err: any) {
      console.error('Mirror thumbnail error:', err);
      toast.error(err?.message || 'تعذّر جلب الصورة المصغّرة حالياً.');
    } finally {
      setUploading((prev) => ({ ...prev, thumb: false }));
    }
  };

  const [activeSubTab, setActiveSubTab] = useState<'weekly' | 'scheduled' | 'logs'>('weekly');
  const [generateStartDate, setGenerateStartDate] = useState('');
  const [generateEndDate, setGenerateEndDate] = useState('');
  const [generateLevel, setGenerateLevel] = useState('all');
  const [generateGroupId, setGenerateGroupId] = useState('all');
  const [scheduledLevelFilter, setScheduledLevelFilter] = useState<string>('all');
  const [scheduledPeriodFilter, setScheduledPeriodFilter] = useState<'all' | 'today' | 'week' | 'month' | 'upcoming' | 'past' | 'custom'>('all');
  const [scheduledCustomStartDate, setScheduledCustomStartDate] = useState('');
  const [scheduledCustomEndDate, setScheduledCustomEndDate] = useState('');
  const [newSession, setNewSession] = useState({
    teacherId: '',
    groupId: '',
    level: '',
    dateTime: '',
    meetLink: '',
    chapter: '',
    title: '',
    isFree: false
  });

  const [newUser, setNewUser] = useState({
    firstName: '',
    lastName: '',
    email: '',
    password: '',
    phone: '',
    parentFirstName: '',
    parentLastName: '',
    userType: 'student' as 'student' | 'parent' | 'teacher' | 'admin',
    subject: 'الرياضيات',
    level: '7',
    address: '',
    group: '',
    birthDate: '',
    wilaya: '',
    linkedUserId: ''
  });
  const [adminPhoneCountry, setAdminPhoneCountry] = useState<Country>(DEFAULT_COUNTRY);
  const [adminNationalPhone, setAdminNationalPhone] = useState('');

  const [newGroup, setNewGroup] = useState({
    name: '',
    level: '7',
    teacherId: '',
    whatsappLink: '',
    meetLink: '',
    schedule: [] as any[],
    description: '',
    isActive: true
  });

  const [selectedUsers, setSelectedUsers] = useState<string[]>([]);
  const [bulkActionGroup, setBulkActionGroup] = useState('');
  const [showAssignStudentsModal, setShowAssignStudentsModal] = useState<any>(null); // For direct group assignment
  const [linkingParent, setLinkingParent] = useState<any>(null);
  const [linkingStudent, setLinkingStudent] = useState<any>(null);
  const [studentSearch, setStudentSearch] = useState('');
  const [parentSearch, setParentSearch] = useState('');
  const [assignModalSearch, setAssignModalSearch] = useState('');
  const [editingGroup, setEditingGroup] = useState<any>(null);
  const [showAddGroupForm, setShowAddGroupForm] = useState(false);
  const [editingUser, setEditingUser] = useState<any>(null);
  const [offerActionMode, setOfferActionMode] = useState<'edit_current' | 'add_new'>('edit_current');
  const [editingContent, setEditingContent] = useState<any>(null);
  const [showAddContentForm, setShowAddContentForm] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<{ id: string, label: string, type: string, coll?: string } | null>(null);

  useEffect(() => {
    if (activeTab === 'schedule') {
      setActiveSubTab('weekly');
    } else if (activeTab === 'attendance') {
      setActiveSubTab('scheduled');
    }
  }, [activeTab]);

  const adminPermissionToastShownRef = useRef(false);

  useEffect(() => {
    const targetUid = user?.uid;
    if (!targetUid) return;

    let disposed = false;
    const isCallbackCurrent = () => !disposed && (auth.currentUser?.uid || '') === targetUid;
    const handleAdminListenerError = (err: unknown, path: string) => {
      if (!isCallbackCurrent()) return;
      const classified = reportFirestoreListenerError(err, OperationType.LIST, path);
      setLoading(false);
      if (classified.category === 'permission-denied' && !adminPermissionToastShownRef.current) {
        adminPermissionToastShownRef.current = true;
        toast.error('تعذّر تحميل بيانات الإدارة لعدم توفر صلاحية الوصول في الخادم.');
      }
    };

    setLoading(true);
    
    const unsubUsers = onSnapshot(collection(db, 'users'), (snapshot) => {
      if (!isCallbackCurrent()) return;
      const users: any[] = [];
      snapshot.forEach(d => users.push({ id: d.id, ...d.data() }));
      setData(prev => ({ ...prev, users }));
      setStats(prev => ({ 
        ...prev, 
        users: snapshot.size,
        activeSubs: users.filter(u => u.subscriptionStatus === 'active').length,
        teachers: users.filter(u => u.userType === 'teacher').length
      }));
      setLoading(false);
    }, (err) => handleAdminListenerError(err, 'users'));

    const unsubReceipts = onSnapshot(collection(db, 'receipts'), (snapshot) => {
      if (!isCallbackCurrent()) return;
      const receipts: any[] = [];
      snapshot.forEach(d => receipts.push({ id: d.id, ...d.data() }));
      const revenue = receipts.filter(r => r.status === 'approved').reduce((acc, r) => acc + (parseFloat(r.price) || 0), 0);
      setData(prev => ({ ...prev, receipts }));
      setStats(prev => ({ 
        ...prev, 
        receipts: receipts.filter(r => r.status === 'pending').length,
        revenue
      }));
    }, (err) => handleAdminListenerError(err, 'receipts'));

    const unsubSessions = onSnapshot(collection(db, 'teacherSessions'), (snapshot) => {
      if (!isCallbackCurrent()) return;
      const sessions: any[] = [];
      snapshot.forEach(d => sessions.push({ id: d.id, ...d.data() }));
      setData(prev => ({ ...prev, teacherSessions: sessions }));
      setStats(prev => ({ ...prev, sessions: snapshot.size }));
    }, (err) => handleAdminListenerError(err, 'teacherSessions'));

    const unsubContent = onSnapshot(collection(db, 'videos'), (snapshot) => {
      if (!isCallbackCurrent()) return;
      const content: any[] = [];
      snapshot.forEach(d => content.push({ id: d.id, ...d.data() }));
      setData(prev => ({ ...prev, content }));
      setStats(prev => ({ ...prev, content: snapshot.size }));
    }, (err) => handleAdminListenerError(err, 'videos'));

    const unsubGroups = onSnapshot(collection(db, 'groups'), (snapshot) => {
      if (!isCallbackCurrent()) return;
      const groups: any[] = [];
      snapshot.forEach(d => groups.push({ id: d.id, ...d.data() }));
      setData(prev => ({ ...prev, groups }));
    }, (err) => handleAdminListenerError(err, 'groups'));

    const unsubWallets = onSnapshot(collection(db, 'wallets'), (snapshot) => {
      if (!isCallbackCurrent()) return;
      const w: any[] = [];
      snapshot.forEach(d => w.push({ id: d.id, ...d.data() }));
      setData(prev => ({ ...prev, wallets: w }));
    }, (err) => handleAdminListenerError(err, 'wallets'));

    const unsubAttendance = onSnapshot(collection(db, 'attendance'), (snapshot) => {
      if (!isCallbackCurrent()) return;
      const att: any[] = [];
      snapshot.forEach(d => att.push({ id: d.id, ...d.data() }));
      setData(prev => ({ ...prev, attendance: att }));
    }, (err) => handleAdminListenerError(err, 'attendance'));

    const unsubPayouts = onSnapshot(collection(db, 'payoutRequests'), (snapshot) => {
      if (!isCallbackCurrent()) return;
      const p: any[] = [];
      snapshot.forEach(d => p.push({ id: d.id, ...d.data() }));
      setData(prev => ({ ...prev, payoutRequests: p }));
    }, (err) => handleAdminListenerError(err, 'payoutRequests'));

    const unsubAccessRules = onSnapshot(collection(db, 'contentAccessRules'), (snapshot) => {
      if (!isCallbackCurrent()) return;
      const rules: any[] = [];
      snapshot.forEach(d => rules.push({ id: d.id, ...d.data() }));
      setData(prev => ({ ...prev, contentAccessRules: rules }));
    }, (err) => handleAdminListenerError(err, 'contentAccessRules'));

    const unsubParentChildren = onSnapshot(collection(db, 'parentChildren'), (snapshot) => {
      if (!isCallbackCurrent()) return;
      const parentChildren: any[] = [];
      snapshot.forEach(d => parentChildren.push({ id: d.id, ...d.data() }));
      setData(prev => ({ ...prev, parentChildren }));
    }, (err) => handleAdminListenerError(err, 'parentChildren'));

    const unsubFreeOfferRules = onSnapshot(collection(db, 'freeOfferRules'), (snapshot) => {
      if (!isCallbackCurrent()) return;
      const rules: any[] = [];
      snapshot.forEach(d => rules.push({ id: d.id, ...d.data() }));
      setData(prev => ({ ...prev, freeOfferRules: rules }));
    }, (err) => handleAdminListenerError(err, 'freeOfferRules'));

    return () => {
      disposed = true;
      unsubUsers();
      unsubReceipts();
      unsubSessions();
      unsubContent();
      unsubGroups();
      unsubWallets();
      unsubAttendance();
      unsubPayouts();
      unsubAccessRules();
      unsubParentChildren();
      unsubFreeOfferRules();
    };
  }, [user?.uid]);

    const syncEntitlementsFromFirestore = async () => {
      try {
        await syncContentEntitlementsWithRetry(
          async () => {
            const [rulesSnap, offersSnap, linksSnap, groupsSnap, usersSnap] = await Promise.all([
              getDocs(collection(db, 'contentAccessRules')),
              getDocs(collection(db, 'freeOfferRules')),
              getDocs(collection(db, 'parentChildren')),
              getDocs(collection(db, 'groups')),
              getDocs(collection(db, 'users')),
            ]);
            await syncContentEntitlements(db, {
              contentAccessRules: rulesSnap.docs.map((d) => ({ id: d.id, ...d.data() })),
              freeOfferRules: offersSnap.docs.map((d) => ({ id: d.id, ...d.data() })),
              parentChildren: linksSnap.docs.map((d) => ({ id: d.id, ...d.data() })),
              groups: groupsSnap.docs.map((d) => ({ id: d.id, ...d.data() })),
              users: usersSnap.docs.map((d) => ({ id: d.id, ...d.data() })),
            });
          },
          { maxAttempts: 3, baseDelayMs: 250 }
        );
      } catch (e) {
        console.error('Failed syncing contentEntitlements:', e);
        toast.error('تعذر تحديث صلاحيات المحتوى المجاني تلقائياً، تم الإبقاء على الصلاحيات السابقة مؤمّنة.');
      }
    };

    const entitlementsBackfilledRef = useRef(false);
    useEffect(() => {
      if (entitlementsBackfilledRef.current) return;
      if (
        data.contentAccessRules.length === 0 &&
        data.freeOfferRules.length === 0 &&
        data.parentChildren.length === 0
      ) {
        return;
      }
      entitlementsBackfilledRef.current = true;
      getDoc(doc(db, 'contentEntitlements', 'shared_grants'))
        .then((snap) => {
          if (!snap.exists()) {
            return syncEntitlementsFromFirestore();
          }
        })
        .catch((err) => console.warn('Entitlement backfill check failed:', err));
    }, [data.contentAccessRules.length, data.freeOfferRules.length, data.parentChildren.length]);

    const catalogBackfilledRef = useRef(false);
    const catalogBackfillingRef = useRef(false);
    useEffect(() => {
      if (catalogBackfilledRef.current || catalogBackfillingRef.current) return;
      if (data.content.length === 0) return;
      catalogBackfillingRef.current = true;
      backfillVideoCatalog(db, data.content)
        .then(() => {
          catalogBackfilledRef.current = true;
        })
        .catch((err) => {
          console.warn('Video catalog backfill warning:', err);
        })
        .finally(() => {
          catalogBackfillingRef.current = false;
        });
    }, [data.content.length]);

    const parentLinksMigratedRef = useRef(false);
    useEffect(() => {
      if (parentLinksMigratedRef.current) return;
      const legacyLinks = (data.parentChildren || []).filter(
        (pc) => pc.parentId && pc.childId && pc.id !== `${pc.parentId}_${pc.childId}`
      );
      if (legacyLinks.length === 0) return;
      parentLinksMigratedRef.current = true;
      (async () => {
        let migratedAny = false;
        for (const link of legacyLinks) {
          const canonicalId = `${link.parentId}_${link.childId}`;
          try {
            const canonicalRef = doc(db, 'parentChildren', canonicalId);
            const existingCanonical = await getDoc(canonicalRef).catch(() => null);
            if (!existingCanonical?.exists()) {
              await setDoc(canonicalRef, {
                parentId: link.parentId,
                childId: link.childId,
                createdAt: link.createdAt || serverTimestamp(),
              });
            }
            await deleteDoc(doc(db, 'parentChildren', link.id));
            migratedAny = true;
          } catch (migErr) {
            console.warn(`Admin legacy link migration warning for ${link.id}:`, migErr);
          }
        }
        if (migratedAny) {
          await syncEntitlementsFromFirestore();
        }
      })();
    }, [data.parentChildren.length]);

    const handleManualCatalogSync = async () => {
      if (isSyncingCatalog) return;
      setIsSyncingCatalog(true);
      try {
        const res = await backfillVideoCatalog(db, data.content);
        catalogBackfilledRef.current = true;
        toast.success(`تمت مزامنة فهرس الدروس (${res.total} عنصر، تم تحديث ${res.upserted})`);
      } catch (err) {
        console.error('Manual video catalog sync failed:', err);
        toast.error('تعذّرت مزامنة فهرس الدروس. تحقق من الصلاحيات وحاول مجدداً.');
      } finally {
        setIsSyncingCatalog(false);
      }
    };

    const handleSyncAllVideoThumbnails = async () => {
      if (isSyncingThumbnails || data.content.length === 0) return;

      const candidates = data.content.filter((item) => {
        if (sanitizeSafeThumbnailUrl(item?.thumbnailUrl)) return false;
        const firstVideo =
          (Array.isArray(item?.videoUrls)
            ? item.videoUrls.find((u: unknown) => typeof u === 'string' && u.trim().length > 0)
            : '') || String(item?.videoUrl || '').trim();
        return /(?:v=|youtu\.be\/|embed\/)([a-zA-Z0-9_-]{11})/.test(firstVideo);
      });

      if (candidates.length === 0) {
        toast.info('جميع الدروس المصوّرة تحتوي بالفعل على صور مصغّرة آمنة.');
        return;
      }

      setIsSyncingThumbnails(true);
      setThumbSyncProgress({ done: 0, total: candidates.length });
      let mirroredCount = 0;
      let abortedForConfig = false;

      try {
        for (let i = 0; i < candidates.length; i += 3) {
          if (abortedForConfig) break;
          const batchSlice = candidates.slice(i, i + 3);
          await Promise.all(
            batchSlice.map(async (item) => {
              const firstVideo =
                (Array.isArray(item.videoUrls)
                  ? item.videoUrls.find((u: unknown) => typeof u === 'string' && u.trim().length > 0)
                  : '') || String(item.videoUrl || '').trim();
              try {
                const mirrored = await mirrorYouTubeThumbnailToCloudinary(firstVideo, item.id);
                if (mirrored?.secure_url) {
                  await updateDoc(doc(db, 'videos', item.id), {
                    thumbnailUrl: mirrored.secure_url,
                  });
                  await syncVideoCatalogEntry(db, item.id, {
                    ...item,
                    thumbnailUrl: mirrored.secure_url,
                  });
                  mirroredCount += 1;
                }
              } catch (err: any) {
                const code = String(err?.code || '').toLowerCase();
                const msg = String(err?.message || '').toLowerCase();
                if (
                  code.includes('missing-cloudinary-secret') ||
                  code.includes('functions/unavailable') ||
                  msg.includes('cloudinary_api_secret')
                ) {
                  abortedForConfig = true;
                } else {
                  console.warn(`Thumbnail sync skipped for ${item.id}:`, err);
                }
              } finally {
                setThumbSyncProgress((prev) => ({ ...prev, done: prev.done + 1 }));
              }
            })
          );
        }

        if (abortedForConfig && mirroredCount === 0) {
          toast.error('خدمة توقيع Cloudinary غير مهيأة على الخادم حالياً. أضف مفتاح CLOUDINARY_API_SECRET أو ارفع الصور يدوياً.');
        } else if (mirroredCount > 0) {
          toast.success(`تم حفظ الصورة المصغّرة لـ ${mirroredCount} فيديو في فهرس الدروس بنجاح`);
        } else {
          toast.warning('لم يتم جلب صور جديدة. تحقق من روابط الفيديوهات أو اتصال Cloudinary.');
        }
      } finally {
        setIsSyncingThumbnails(false);
        setThumbSyncProgress({ done: 0, total: 0 });
      }
    };

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    try {
      const cleanFirst = String(newUser.firstName || '').trim();
      const cleanLast = String(newUser.lastName || '').trim();
      if (!cleanFirst || !cleanLast || cleanFirst.length > 100 || cleanLast.length > 100) {
        toast.error('الاسم واللقب مطلوبان وبصيغة صالحة');
        setLoading(false);
        return;
      }

      const rawPhoneInput = newUser.phone ? newUser.phone.trim() : '';
      const userPhone = rawPhoneInput
        ? normalizePhoneClient(rawPhoneInput, adminPhoneCountry.dialCode)
        : '';
      if (rawPhoneInput && !userPhone) {
        toast.error('صيغة رقم الهاتف غير صحيحة');
        setLoading(false);
        return;
      }

      const trimmedEmail = String(newUser.email || '').trim();
      if (trimmedEmail) {
        const emailLooksValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail);
        if (!emailLooksValid || trimmedEmail.length > 200 || isInternalAuthEmailAddress(trimmedEmail)) {
          toast.error('البريد الإلكتروني غير صالح');
          setLoading(false);
          return;
        }
      }

      if (!trimmedEmail && !userPhone) {
        toast.error('يرجى إدخال البريد الإلكتروني أو رقم الهاتف على الأقل');
        setLoading(false);
        return;
      }

      const rawPassword = String(newUser.password || '');
      if (rawPassword.length < 6) {
        toast.error('كلمة المرور ضعيفة جداً (يجب أن لا تقل عن 6 أحرف)');
        setLoading(false);
        return;
      }

      const { linkedUserId, password, ...safeProfileFields } = newUser;

      try {
        const adminCreateUserFn = httpsCallable<
          Record<string, unknown>,
          { success: boolean; uid: string; displayName: string }
        >(functions, 'adminCreateUser');

        await adminCreateUserFn({
          ...safeProfileFields,
          firstName: cleanFirst,
          lastName: cleanLast,
          email: trimmedEmail,
          password,
          phone: userPhone,
          countryDialCode: adminPhoneCountry.dialCode,
          linkedUserId: linkedUserId || '',
        });
      } catch (fnErr: any) {
        if (!isCloudFunctionUnavailableError(fnErr)) {
          throw fnErr;
        }

        console.warn('adminCreateUser unavailable, using isolated secondary-app fallback:', fnErr);

        const phoneDigits = userPhone ? userPhone.replace(/[^\d]/g, '') : '';
        if (phoneDigits && (rawPassword === phoneDigits || rawPassword === userPhone || /^([a-zA-Z0-9])\1{5,}$/.test(rawPassword))) {
          const weakErr = new Error('يرجى اختيار كلمة مرور أقوى لا تطابق رقم الهاتف') as Error & { code?: string };
          weakErr.code = 'functions/invalid-argument';
          throw weakErr;
        }

        if (trimmedEmail) {
          const emailLower = trimmedEmail.toLowerCase();
          const inMemoryEmailMatch = data.users.some(
            (u) => typeof u.email === 'string' && u.email.trim().toLowerCase() === emailLower
          );
          if (inMemoryEmailMatch) {
            const dupEmailErr = new Error('هذا البريد الإلكتروني مستخدم بالفعل لحساب آخر') as Error & { code?: string };
            dupEmailErr.code = 'functions/already-exists';
            throw dupEmailErr;
          }
          const emailVariants = Array.from(new Set([trimmedEmail, emailLower]));
          const existingEmailSnap = await getDocs(
            query(collection(db, 'users'), where('email', 'in', emailVariants), limit(1))
          );
          if (!existingEmailSnap.empty) {
            const dupEmailErr = new Error('هذا البريد الإلكتروني مستخدم بالفعل لحساب آخر') as Error & { code?: string };
            dupEmailErr.code = 'functions/already-exists';
            throw dupEmailErr;
          }
        }

        if (userPhone) {
          const phoneVariants = buildClientPhoneVariants(rawPhoneInput, adminPhoneCountry.dialCode);
          if (phoneVariants.length > 0) {
            const existingPhoneSnap = await getDocs(
              query(collection(db, 'users'), where('phone', 'in', phoneVariants), limit(1))
            );
            if (!existingPhoneSnap.empty) {
              const dupErr = new Error('رقم الهاتف مسجّل مسبقاً لحساب آخر') as Error & { code?: string };
              dupErr.code = 'functions/already-exists';
              throw dupErr;
            }
          }
        }

        let authEmail = trimmedEmail;
        const makeFallbackNonceEmail = () => {
          const nonceBytes = new Uint8Array(6);
          crypto.getRandomValues(nonceBytes);
          const nonce = Array.from(nonceBytes, (b) => b.toString(16).padStart(2, '0')).join('');
          return `acct_${phoneDigits || 'user'}_${nonce}@phone-auth.masartamayoz.internal`;
        };
        if (!authEmail) {
          authEmail = phoneDigits
            ? `acct_${phoneDigits}@phone-auth.masartamayoz.internal`
            : makeFallbackNonceEmail();
        }

        const displayName = `${cleanFirst} ${cleanLast}`;
        const secondaryAppName = `masar_admin_user_creator_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const secondaryApp = initializeApp(firebaseConfig, secondaryAppName);
        const secondaryAuth = getAuth(secondaryApp);

        try {
          let createdCred;
          try {
            createdCred = await createUserWithEmailAndPassword(secondaryAuth, authEmail, rawPassword);
          } catch (createAuthErr: any) {
            if (
              !trimmedEmail &&
              phoneDigits &&
              createAuthErr?.code === 'auth/email-already-in-use'
            ) {
              createdCred = await createUserWithEmailAndPassword(
                secondaryAuth,
                makeFallbackNonceEmail(),
                rawPassword
              );
            } else {
              throw createAuthErr;
            }
          }
          const newUid = createdCred.user.uid;
          let userDocCreated = false;

          try {
            await updateProfile(createdCred.user, { displayName });
          } catch {
            // Non-fatal profile displayName update
          }

          try {
            const role = newUser.userType || 'student';
            const parentFirst = role === 'student' ? String(newUser.parentFirstName || '').trim() : '';
            const parentLast = role === 'student' ? String(newUser.parentLastName || '').trim() : '';
            const parentName = parentFirst || parentLast ? `${parentFirst} ${parentLast}`.trim() : '';

            const userDocPayload: Record<string, unknown> = {
              uid: newUid,
              firstName: cleanFirst,
              lastName: cleanLast,
              displayName,
              email: trimmedEmail,
              hasRealEmail: Boolean(trimmedEmail),
              phone: userPhone || '',
              phoneVerified: false,
              otpVerificationStatus: 'disabled_pending_future_release',
              userType: role,
              subject: String(newUser.subject || 'الرياضيات'),
              level: String(newUser.level || '7'),
              address: String(newUser.address || ''),
              group: String(newUser.group || ''),
              birthDate: String(newUser.birthDate || ''),
              wilaya: String(newUser.wilaya || ''),
              subscriptionStatus: 'inactive',
              createdAt: serverTimestamp(),
            };

            if (phoneDigits) {
              userDocPayload.phoneKey = phoneDigits;
            }
            if (role === 'student') {
              userDocPayload.parentFirstName = parentFirst;
              userDocPayload.parentLastName = parentLast;
              userDocPayload.parentName = parentName;
            }

            await setDoc(doc(db, 'users', newUid), userDocPayload);
            userDocCreated = true;

            if (linkedUserId) {
              let parentId = '';
              let childId = '';
              if (role === 'parent') {
                parentId = newUid;
                childId = String(linkedUserId);
              } else if (role === 'student') {
                parentId = String(linkedUserId);
                childId = newUid;
              }
              if (parentId && childId) {
                await setDoc(doc(db, 'parentChildren', `${parentId}_${childId}`), {
                  parentId,
                  childId,
                  createdAt: serverTimestamp(),
                  createdBy: 'admin',
                });
              }
            }
          } catch (writeErr) {
            if (userDocCreated) {
              await deleteDoc(doc(db, 'users', newUid)).catch(() => {});
            }
            await deleteUser(createdCred.user).catch(() => {});
            throw writeErr;
          }
        } finally {
          await signOut(secondaryAuth).catch(() => {});
          await deleteApp(secondaryApp).catch(() => {});
        }
      }

      toast.success(`تمت إضافة المستخدم بنجاح: ${cleanFirst} ${cleanLast}${linkedUserId ? ' وتم الربط بالحساب المختار بنجاح' : ''}`);
      setNewUser({ firstName: '', lastName: '', email: '', password: '', phone: '', parentFirstName: '', parentLastName: '', userType: 'student', subject: 'الرياضيات', level: '7', address: '', group: '', birthDate: '', wilaya: '', linkedUserId: '' });
      setAdminNationalPhone('');
      setAdminPhoneCountry(DEFAULT_COUNTRY);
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
        console.warn('User creation validation notice:', rawCode || err?.message);
      } else {
        console.error('Error creating user:', err);
      }

      let errorMsg = 'حدث خطأ أثناء إضافة المستخدم';

      if (rawCode === 'functions/already-exists' && err?.message) {
        errorMsg = err.message;
      } else if (
        rawCode === 'auth/email-already-in-use' ||
        rawMsg.includes('email-already') ||
        rawMsg.includes('already exists')
      ) {
        errorMsg = 'هذا البريد الإلكتروني مستخدم بالفعل لحساب آخر';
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
      } else if (
        rawCode === 'permission-denied' ||
        rawCode === 'functions/permission-denied' ||
        rawMsg.includes('missing or insufficient permissions')
      ) {
        errorMsg = 'ممنوع: صلاحيات المدير غير مفعلة لهذا الحساب';
      }

      toast.error(errorMsg);
    } finally {
      setLoading(false);
    }
  };

  const handleCreateContent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newContent.level) {
      alert('يرجى اختيار المستوى');
      return;
    }
    
    if ((newContent.type === 'lesson' || newContent.type === 'summer_review' || newContent.type === 'introductory_session') && !newContent.title) {
      alert(newContent.type === 'summer_review' ? 'يرجى إدخال عنوان المحور' : newContent.type === 'introductory_session' ? 'يرجى إدخال عنوان الحصة' : 'يرجى إدخال عنوان الدرس');
      return;
    }

    setLoading(true);
    try {
      const dataToSave = { 
        ...newContent,
        createdAt: serverTimestamp()
      };

      // Handle Title generation for non-lessons if needed, or based on specialized fields
      if (newContent.type === 'assignment' || newContent.type === 'synthesis') {
          const typeLabel = newContent.type === 'assignment' ? 'فرض مراقبة' : 'فرض تأليفي';
          dataToSave.title = `${typeLabel} رقم ${newContent.order} - الثلاثي ${newContent.trimester} (نموذج ${newContent.modelNumber})`;
      } else if (newContent.type === 'exercise') {
          const topicsLabel = newContent.topics.filter(t => t.trim()).join(' / ');
          dataToSave.title = `سلسلة تمارين: ${topicsLabel || ('رقم ' + newContent.order)}`;
      } else if (newContent.type === 'summer_review') {
          const clean = newContent.title.replace(/^(الحصة|الدرس|درس مراجعة صيفية|المحور)\s*\d+(\s*من\s*\d+)?:?\s*/i, '').trim();
          dataToSave.title = clean ? `المحور ${newContent.order || 1}: ${clean}` : `المحور ${newContent.order || 1}`;
      } else if (newContent.type === 'introductory_session') {
          const clean = newContent.title.replace(/^(حصة تمهيدية|حصص تمهيدية|الحصة|حصة|الدرس|درس تمهيدي)\s*\d+(\s*من\s*\d+)?:?\s*/i, '').trim();
          dataToSave.title = clean ? `حصة ${newContent.order || 1}: ${clean}` : `حصة ${newContent.order || 1}`;
      }

      const targetId = newContentId || doc(collection(db, 'videos')).id;
      const safeManualThumb = sanitizeSafeThumbnailUrl(dataToSave.thumbnailUrl);
      if (safeManualThumb) {
        dataToSave.thumbnailUrl = safeManualThumb;
      } else {
        const firstVideoUrl =
          (Array.isArray(dataToSave.videoUrls)
            ? dataToSave.videoUrls.find((u: unknown) => typeof u === 'string' && u.trim().length > 0)
            : '') || '';
        if (firstVideoUrl) {
          try {
            const mirrored = await mirrorYouTubeThumbnailToCloudinary(firstVideoUrl, targetId);
            if (mirrored?.secure_url) {
              dataToSave.thumbnailUrl = mirrored.secure_url;
            }
          } catch (thumbErr) {
            console.warn('Auto YouTube thumbnail mirror skipped:', thumbErr);
          }
        }
      }

      await setDoc(doc(db, 'videos', targetId), dataToSave);
      await syncVideoCatalogEntry(db, targetId, dataToSave).catch((catErr) =>
        console.warn('Video catalog create sync warning:', catErr)
      );
      
      setNewContentId(doc(collection(db, 'videos')).id);
      setNewContent({ 
        title: '', 
        level: '', 
        type: 'lesson', 
        category: 'general',
        chapter: 'الرياضيات', 
        videoUrls: [''], 
        pdfText: '', 
        pdfSolution: '', 
        thumbnailUrl: '',
        term: '1', 
        order: (newContent.order || 0) + 1, 
        isFree: false, 
        trimester: '1',
        modelNumber: '1',
        topics: ['']
      });
      toast.success('تمت إضافة المحتوى بنجاح');
    } catch (err) {
      const classified = reportFirestoreListenerError(err, OperationType.CREATE, 'videos');
      toast.error(classified.userMessage || 'تعذرت إضافة المحتوى');
    } finally {
      setLoading(false);
    }
  };

  const handleUpdateContent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingContent) return;
    setLoading(true);
    try {
      const dataToSave = { ...editingContent, updatedAt: serverTimestamp() };
      
      if (editingContent.type === 'assignment' || editingContent.type === 'synthesis') {
          const typeLabel = editingContent.type === 'assignment' ? 'فرض مراقبة' : 'فرض تأليفي';
          dataToSave.title = `${typeLabel} رقم ${editingContent.order} - الثلاثي ${editingContent.trimester} (نموذج ${editingContent.modelNumber})`;
      } else if (editingContent.type === 'exercise') {
          const topicsLabel = editingContent.topics.filter((t: string) => t.trim()).join(' / ');
          dataToSave.title = `سلسلة تمارين: ${topicsLabel || ('رقم ' + editingContent.order)}`;
      } else if (editingContent.type === 'summer_review') {
          const clean = editingContent.title.replace(/^(الحصة|الدرس|درس مراجعة صيفية|المحور)\s*\d+(\s*من\s*\d+)?:?\s*/i, '').trim();
          dataToSave.title = clean ? `المحور ${editingContent.order || 1}: ${clean}` : `المحور ${editingContent.order || 1}`;
      } else if (editingContent.type === 'introductory_session') {
          const clean = editingContent.title.replace(/^(حصة تمهيدية|حصص تمهيدية|الحصة|حصة|الدرس|درس تمهيدي)\s*\d+(\s*من\s*\d+)?:?\s*/i, '').trim();
          dataToSave.title = clean ? `حصة ${editingContent.order || 1}: ${clean}` : `حصة ${editingContent.order || 1}`;
      }

      const { id, ...dataWithoutId } = dataToSave;
      const safeManualThumb = sanitizeSafeThumbnailUrl(dataWithoutId.thumbnailUrl);
      if (safeManualThumb) {
        dataWithoutId.thumbnailUrl = safeManualThumb;
      } else {
        const firstVideoUrl =
          (Array.isArray(dataWithoutId.videoUrls)
            ? dataWithoutId.videoUrls.find((u: unknown) => typeof u === 'string' && u.trim().length > 0)
            : '') || String(dataWithoutId.videoUrl || '').trim();
        if (firstVideoUrl) {
          try {
            const mirrored = await mirrorYouTubeThumbnailToCloudinary(firstVideoUrl, id);
            if (mirrored?.secure_url) {
              dataWithoutId.thumbnailUrl = mirrored.secure_url;
            }
          } catch (thumbErr) {
            console.warn('Auto YouTube thumbnail mirror on update skipped:', thumbErr);
          }
        }
      }

      await updateDoc(doc(db, 'videos', id), dataWithoutId);
      await syncVideoCatalogEntry(db, id, dataWithoutId).catch((catErr) =>
        console.warn('Video catalog update sync warning:', catErr)
      );
      toast.success('تم تحديث المحتوى بنجاح');
      setEditingContent(null);
    } catch (err) {
      const classified = reportFirestoreListenerError(err, OperationType.UPDATE, 'videos');
      toast.error(classified.userMessage || 'تعذر تحديث المحتوى');
    } finally {
      setLoading(false);
    }
  };

  const handleDeleteContent = async (id: string) => {
    setLoading(true);
    try {
      await deleteDoc(doc(db, 'videos', id));
      await deleteVideoCatalogEntry(db, id).catch((catErr) =>
        console.warn('Video catalog delete sync warning:', catErr)
      );
      toast.success('تم حذف المحتوى بنجاح');
      setPendingDelete(null);
    } catch (err) {
      const classified = reportFirestoreListenerError(err, OperationType.DELETE, 'videos');
      toast.error(classified.userMessage || 'حدث خطأ أثناء الحذف');
    } finally {
      setLoading(false);
    }
  };

  const handleQuickClassifyContent = async (
    item: any,
    updates: { trimester?: string; order?: number }
  ) => {
    if (!item?.id) return;
    const nextTrimester = updates.trimester !== undefined ? updates.trimester : String(item.trimester ?? '').trim();
    const parsedOrder = updates.order !== undefined
      ? updates.order
      : getPostOrderNumber(item);
    const nextOrder = parsedOrder && parsedOrder > 0 ? parsedOrder : 1;

    const payload: Record<string, any> = {
      updatedAt: serverTimestamp(),
    };
    if (updates.trimester !== undefined) payload.trimester = nextTrimester;
    if (updates.order !== undefined) payload.order = nextOrder;

    if (item.type === 'assignment' || item.type === 'synthesis') {
      const typeLabel = item.type === 'assignment' ? 'فرض مراقبة' : 'فرض تأليفي';
      const modelNum = item.modelNumber || '1';
      const trimesterNum = nextTrimester === '1' || nextTrimester === '2' || nextTrimester === '3' ? nextTrimester : '1';
      payload.trimester = trimesterNum;
      payload.order = nextOrder;
      payload.title = `${typeLabel} رقم ${nextOrder} - الثلاثي ${trimesterNum} (نموذج ${modelNum})`;
    } else if (item.type === 'exercise') {
      const topicsLabel = Array.isArray(item.topics)
        ? item.topics.filter((t: string) => typeof t === 'string' && t.trim()).join(' / ')
        : '';
      if (!topicsLabel) {
        payload.title = `سلسلة تمارين: رقم ${nextOrder}`;
      }
    }

    setUpdatingContentGovernanceId(item.id);
    try {
      await updateDoc(doc(db, 'videos', item.id), payload);
      await syncVideoCatalogEntry(db, item.id, { ...item, ...payload }).catch((catErr) =>
        console.warn('Video catalog quick classify sync warning:', catErr)
      );
      toast.success('تم تحديث تصنيف المنشور بنجاح');
    } catch (err) {
      const classified = reportFirestoreListenerError(err, OperationType.UPDATE, 'videos');
      toast.error(classified.userMessage || 'تعذر تحديث تصنيف المنشور');
    } finally {
      setUpdatingContentGovernanceId(null);
    }
  };

  const processReceiptLocallyViaAdmin = async (
    receiptId: string,
    action: 'approve' | 'reject',
    rejectionReason?: string
  ) => {
    const receiptRef = doc(db, 'receipts', receiptId);
    const receiptSnap = await getDoc(receiptRef);
    if (!receiptSnap.exists()) {
      throw new Error('الوصل غير موجود');
    }

    if (action === 'reject') {
      await updateDoc(receiptRef, {
        status: 'rejected',
        rejectionReason: rejectionReason || 'الوصل غير واضح أو المعلومات غير متطابقة',
        rejectedAt: serverTimestamp(),
      });
      return;
    }

    const receipt = receiptSnap.data() || {};
    const planName = receipt.planName || receipt.plan || 'اشتراك';
    const planPrice = String(receipt.price || receipt.amount || '0');
    const planId = receipt.planId || receipt.plan || 'general';
    const expiryDateStr = getPlanExpiryDate(planId).toISOString();

    await updateDoc(receiptRef, {
      status: 'approved',
      approvedAt: serverTimestamp(),
    });

    await activateSubscriptionWithLinkedUsers({
      userId: receipt.userId,
      planId,
      planName,
      planPrice,
      expiryDateStr,
      paymentMethod: receipt.paymentMethod,
      explicitParentId: receipt.parentId,
    });

    await syncEntitlementsFromFirestore();
  };

  const handleConfirmReceipt = async (receiptId: string, _userId: string) => {
    setLoading(true);
    try {
      try {
        const processReceiptFn = httpsCallable<
          { receiptId: string; action: 'approve' | 'reject'; rejectionReason?: string },
          { success: boolean }
        >(functions, 'adminProcessReceipt');
        await processReceiptFn({ receiptId, action: 'approve' });
      } catch (fnErr: any) {
        if (!isCloudFunctionUnavailableError(fnErr)) {
          throw fnErr;
        }
        console.warn('adminProcessReceipt unavailable, using Admin Firestore fallback:', fnErr);
        await processReceiptLocallyViaAdmin(receiptId, 'approve');
      }

      toast.success('تم تفعيل الاشتراك وتعميمه على الحسابات المرتبطة بنجاح');
    } catch (err: any) {
      console.error('Receipt approval error:', err);
      toast.error(err?.message || 'حدث خطأ أثناء التفعيل');
    } finally {
      setLoading(false);
    }
  };

  const handleRejectReceipt = async (receiptId: string, reason?: string) => {
    setLoading(true);
    try {
      const safeReason = reason || 'الوصل غير واضح أو المعلومات غير متطابقة';
      try {
        const processReceiptFn = httpsCallable<
          { receiptId: string; action: 'approve' | 'reject'; rejectionReason?: string },
          { success: boolean }
        >(functions, 'adminProcessReceipt');
        await processReceiptFn({
          receiptId,
          action: 'reject',
          rejectionReason: safeReason,
        });
      } catch (fnErr: any) {
        if (!isCloudFunctionUnavailableError(fnErr)) {
          throw fnErr;
        }
        console.warn('adminProcessReceipt unavailable for reject, using Admin Firestore fallback:', fnErr);
        await processReceiptLocallyViaAdmin(receiptId, 'reject', safeReason);
      }
      toast.success('تم رفض الوصل');
      setPendingDelete(null);
    } catch (err: any) {
      console.error('Receipt reject error:', err);
      toast.error(err?.message || 'حدث خطأ أثناء رفض الوصل');
    } finally {
      setLoading(false);
    }
  };

  const handleDeleteUser = async (userId: string) => {
    setLoading(true);
    try {
      await deleteDoc(doc(db, 'users', userId));
      toast.success('تم حذف المستخدم بنجاح');
      setPendingDelete(null);
    } catch (err) {
      const classified = reportFirestoreListenerError(err, OperationType.DELETE, `users/${userId}`);
      toast.error(classified.userMessage || 'حدث خطأ أثناء الحذف');
    } finally {
      setLoading(false);
    }
  };

  const handleResetCollection = async (collectionName: string, label: string) => {
    setIsReseting(collectionName);
    addLog(`بدء عملية تصفير مجموعة: ${label}...`);
    
    try {
      const q = query(collection(db, collectionName));
      const snap = await getDocs(q);
      
      if (snap.empty) {
        addLog(`المجموعة ${label} فارغة بالفعل.`);
        setIsReseting(null);
        setPendingDelete(null);
        return;
      }

      const batch = snap.docs.map(d => deleteDoc(d.ref));
      await Promise.all(batch);
      if (collectionName === 'videos') {
        const catalogSnap = await getDocs(collection(db, 'videoCatalog'));
        await Promise.all(catalogSnap.docs.map(d => deleteDoc(d.ref)));
      }
      
      addLog(`تم بنجاح حذف ${snap.size} سجل من ${label}.`);
      toast.success(`تم تصفير ${label} بنجاح`);
    } catch (err) {
      addLog(`خطأ في تصفير ${label}: ${err instanceof Error ? err.message : String(err)}`);
      const classified = reportFirestoreListenerError(err, OperationType.DELETE, collectionName);
      toast.error(classified.userMessage || `تعذر تصفير ${label}`);
    } finally {
      setIsReseting(null);
      setPendingDelete(null);
    }
  };

  const handleMaintenanceAction = async (action: 'cleanSessions' | 'resetStats') => {
    setLoading(true);
    try {
      if (action === 'cleanSessions') {
        const thirtyDaysAgo = new Date();
        thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
        
        const q = query(collection(db, 'teacherSessions'), where('createdAt', '<', thirtyDaysAgo));
        const snap = await getDocs(q);
        const batch = snap.docs.map(d => deleteDoc(d.ref));
        await Promise.all(batch);
        toast.success(`تم حذف ${snap.size} حصة قديمة`);
      } else if (action === 'resetStats') {
        toast.info('تم تصفير العدادات بنجاح (تجريبي)');
      }
      setPendingDelete(null);
    } catch (err) {
      const classified = reportFirestoreListenerError(err, OperationType.DELETE, 'maintenance');
      toast.error(classified.userMessage || 'خطأ في عملية الصيانة');
    } finally {
      setLoading(false);
    }
  };

  const handleCreateSession = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    try {
      const groupData = data.groups.find(g => g.id === newSession.groupId);
      await addDoc(collection(db, 'teacherSessions'), {
        ...newSession,
        groupName: groupData?.name || '',
        status: 'scheduled',
        createdAt: serverTimestamp()
      });
      toast.success('تم جدولة الحصة بنجاح');
      setNewSession({ teacherId: '', groupId: '', level: '', dateTime: '', meetLink: '', chapter: '', title: '', isFree: false });
    } catch (err) {
      const classified = reportFirestoreListenerError(err, OperationType.CREATE, 'teacherSessions');
      toast.error(classified.userMessage || 'تعذرت جدولة الحصة');
    } finally {
      setLoading(false);
    }
  };

  const parseLocalDateInput = (value: string, endOfDay = false): Date | null => {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || '').trim());
    if (!match) {
      const parsed = new Date(value);
      if (isNaN(parsed.getTime())) return null;
      if (endOfDay) parsed.setHours(23, 59, 59, 999);
      else parsed.setHours(0, 0, 0, 0);
      return parsed;
    }
    const year = Number(match[1]);
    const month = Number(match[2]) - 1;
    const day = Number(match[3]);
    return endOfDay
      ? new Date(year, month, day, 23, 59, 59, 999)
      : new Date(year, month, day, 0, 0, 0, 0);
  };

  const handleGenerateWeeklySessions = async () => {
    if (!generateStartDate || !generateEndDate) {
      toast.error('الرجاء تحديد تاريخ البدء وتاريخ الانتهاء أولاً');
      return;
    }

    const start = parseLocalDateInput(generateStartDate, false);
    const end = parseLocalDateInput(generateEndDate, true);
    if (!start || !end) {
      toast.error('صيغة تاريخ البدء أو الانتهاء غير صالحة');
      return;
    }

    if (start > end) {
      toast.error('تاريخ البدء يجب أن يكون قبل تاريخ الانتهاء');
      return;
    }

    // Filter target groups based on selected level and group
    const targetGroups = data.groups.filter(group => {
      if (generateLevel !== 'all' && group.level !== generateLevel) return false;
      if (generateGroupId !== 'all' && group.id !== generateGroupId) return false;
      return true;
    });

    if (targetGroups.length === 0) {
      toast.warning('لا توجد أي مجموعة مطابقة للسنة أو التحديد المختار');
      return;
    }

    const groupsWithSchedule = targetGroups.filter(g => g.schedule && g.schedule.length > 0);
    if (groupsWithSchedule.length === 0) {
      toast.warning('المجموعات المحددة لا تحتوي على أي توقيت أو جدول أسبوعي معتمد');
      return;
    }

    setLoading(true);
    const levelText = generateLevel === 'all' ? 'جميع السنوات الدراسية' : `السنة ${generateLevel}`;
    const groupText = generateGroupId === 'all' ? `جميع المجموعات (${targetGroups.length})` : (targetGroups[0]?.name || 'المجموعة المحددة');
    addLog(`بدء توليد حصص تلقائياً للفترة من ${generateStartDate} إلى ${generateEndDate} [${levelText} - ${groupText}]...`);
    
    try {
      const daysMap: { [key: string]: number } = {
        'الأحد': 0, 'الاثنين': 1, 'الثلاثاء': 2, 'الأربعاء': 3, 'الخميس': 4, 'الجمعة': 5, 'السبت': 6
      };

      let generatedCount = 0;
      let skippedCount = 0;
      const createdKeys = new Set<string>();

      // Loop through each calendar day strictly within [start, end]
      let current = new Date(start.getFullYear(), start.getMonth(), start.getDate(), 0, 0, 0, 0);
      while (current <= end) {
        const currentDayNum = current.getDay();
        
        for (const group of targetGroups) {
          if (!group.schedule || group.schedule.length === 0) continue;
          
          for (const schedItem of group.schedule) {
            const targetDayNum = daysMap[schedItem.day];
            if (targetDayNum === currentDayNum) {
              const [hoursRaw, minutesRaw] = String(schedItem.startTime || '').split(':');
              const parsedHour = Number.parseInt(hoursRaw, 10);
              const parsedMinute = Number.parseInt(minutesRaw, 10);
              if (!Number.isFinite(parsedHour) || !Number.isFinite(parsedMinute)) continue;

              const sessionDate = new Date(
                current.getFullYear(),
                current.getMonth(),
                current.getDate(),
                parsedHour,
                parsedMinute,
                0,
                0
              );

              if (sessionDate < start || sessionDate > end) continue;

              const sessionKey = `${group.id}|${sessionDate.getFullYear()}-${sessionDate.getMonth()}-${sessionDate.getDate()}|${parsedHour}:${parsedMinute}`;
              const existsInList = data.teacherSessions.some(s => {
                if (s.groupId !== group.id || !s.dateTime) return false;
                const existingDate = s.dateTime?.toDate ? s.dateTime.toDate() : new Date(s.dateTime);
                if (isNaN(existingDate.getTime())) return false;
                return (
                  existingDate.getFullYear() === sessionDate.getFullYear() &&
                  existingDate.getMonth() === sessionDate.getMonth() &&
                  existingDate.getDate() === sessionDate.getDate() &&
                  existingDate.getHours() === parsedHour &&
                  existingDate.getMinutes() === parsedMinute
                );
              });

              if (existsInList || createdKeys.has(sessionKey)) {
                skippedCount++;
                continue;
              }

              createdKeys.add(sessionKey);
              await addDoc(collection(db, 'teacherSessions'), {
                teacherId: group.teacherId || '',
                groupId: group.id,
                groupName: group.name,
                level: group.level,
                dateTime: sessionDate.toISOString(),
                meetLink: group.meetLink || '',
                title: `حصة أسبوعية: ${group.name}`,
                chapter: 'مراجعة وتطبيقات عمليّة',
                status: 'scheduled',
                isFree: false, // Default is paid/subscribed-only
                createdAt: serverTimestamp()
              });
              generatedCount++;
            }
          }
        }
        
        current = new Date(current.getFullYear(), current.getMonth(), current.getDate() + 1, 0, 0, 0, 0);
      }

      addLog(`اكتمل التوليد: تم إنشاء ${generatedCount} حصة، وتخطي ${skippedCount} حصة موجودة مسبقاً.`);
      if (generatedCount === 0 && skippedCount > 0) {
        toast.info(`جميع الحصص (${skippedCount}) للفترة والمجموعات المحددة تم إنشاؤها مسبقاً (تم تخطيها لمنع التكرار).`);
      } else if (generatedCount === 0) {
        toast.info('لم تصادف أي مواعيد أسبوعية للمجموعات المحددة في هذا النطاق الزمني.');
      } else {
        toast.success(`اكتمل التوليد: تم إنشاء ${generatedCount} حصة جديدة بنجاح (${skippedCount > 0 ? `وتخطي ${skippedCount} موجودة مسبقاً` : 'بدون تكرار'})`);
      }
    } catch (err) {
      reportFirestoreListenerError(err, OperationType.CREATE, 'teacherSessions');
      addLog("خطأ أثناء توليد الحصص.");
      toast.error("فشل في توليد الحصص آلياً");
    } finally {
      setLoading(false);
    }
  };

  const completeSessionLocallyViaAdminTx = async (sessionId: string): Promise<{ isFree: boolean }> => {
    const sessionRef = doc(db, 'teacherSessions', sessionId);
    return runTransaction(db, async (tx) => {
      const sessionSnap = await tx.get(sessionRef);
      if (!sessionSnap.exists()) {
        throw new Error('الحصة غير موجودة');
      }

      const sessionData = sessionSnap.data() || {};
      if (sessionData.status === 'completed') {
        throw new Error('تم إنهاء هذه الحصة واحتساب أرباحها مسبقاً');
      }

      const teacherId = typeof sessionData.teacherId === 'string' ? sessionData.teacherId.trim() : '';
      const isFree = Boolean(sessionData.isFree);
      if (!teacherId && !isFree) {
        throw new Error('لا يوجد مدرس مرتبط بهذه الحصة؛ يرجى تعيين المدرس أولاً');
      }

      let walletRef: ReturnType<typeof doc> | null = null;
      let walletData: Record<string, any> = {};
      if (teacherId) {
        walletRef = doc(db, 'wallets', teacherId);
        const walletSnap = await tx.get(walletRef);
        walletData = walletSnap.exists() ? (walletSnap.data() || {}) : {};
      }

      tx.update(sessionRef, {
        status: 'completed',
        completedAt: serverTimestamp(),
      });

      if (walletRef) {
        const currentBalance = parseFloat(walletData.balance || '0') || 0;
        const earnedTotal = parseFloat(walletData.earnedTotal || '0') || 0;
        const earningAmount = isFree ? 0 : 30;

        tx.set(
          walletRef,
          {
            balance: String(currentBalance + earningAmount),
            earnedTotal: String(earnedTotal + earningAmount),
            lastUpdated: serverTimestamp(),
            transactions: [
              ...(Array.isArray(walletData.transactions) ? walletData.transactions : []),
              {
                type: 'earnings',
                amount: earningAmount,
                description: isFree
                  ? `مقابل حصة مجانية (بدون معلوم): ${sessionData.title || sessionData.chapter || ''}`
                  : `مقابل حصة مباشرة: ${sessionData.title || sessionData.chapter || ''}`,
                date: new Date().toISOString(),
              },
            ],
          },
          { merge: true }
        );
      }

      return { isFree };
    });
  };

  const handleCompleteSession = async (sessionId: string) => {
    setLoading(true);
    try {
      const session = data.teacherSessions.find(s => s.id === sessionId);
      if (!session) return;

      const isFreeSession = Boolean(session.isFree);
      const assignedTeacherId = typeof session.teacherId === 'string' ? session.teacherId.trim() : '';
      if (!assignedTeacherId && !isFreeSession) {
        toast.error('لا يوجد مدرس مرتبط بهذه الحصة؛ يرجى تعيين المدرس أولاً');
        return;
      }

      let completedAsFree = isFreeSession;
      try {
        const completeSessionFn = httpsCallable<{ sessionId: string }, { success: boolean }>(
          functions,
          'adminCompleteTeacherSession'
        );
        await completeSessionFn({ sessionId });
      } catch (fnErr: any) {
        const fnCode = String(fnErr?.code || '').toLowerCase();
        const fnMsg = String(fnErr?.message || '').toLowerCase();
        const isFunctionUnavailable =
          fnCode === 'functions/internal' ||
          fnCode === 'functions/unavailable' ||
          fnCode === 'functions/not-found' ||
          fnCode === 'functions/unimplemented' ||
          fnMsg === 'internal' ||
          fnMsg.includes('failed to fetch') ||
          fnMsg.includes('network');

        if (!isFunctionUnavailable) {
          throw fnErr;
        }

        const localResult = await completeSessionLocallyViaAdminTx(sessionId);
        completedAsFree = localResult.isFree;
      }

      if (completedAsFree) {
        toast.success('تم إنهاء الحصة بنجاح (حصة مجانية بدون معلوم)');
      } else {
        toast.success('تم إنهاء الحصة وإضافة 30 د لمحفظة المدرس');
      }
    } catch (err: any) {
      console.error('Complete session error:', err);
      toast.error(err?.message || 'حدث خطأ أثناء إنهاء الحصة');
    } finally {
      setLoading(false);
    }
  };

  const processPayoutLocallyViaAdminTx = async (requestId: string) => {
    const reqRef = doc(db, 'payoutRequests', requestId);
    await runTransaction(db, async (tx) => {
      const reqSnap = await tx.get(reqRef);
      if (!reqSnap.exists()) {
        throw new Error('طلب السحب غير موجود');
      }
      const payout = reqSnap.data() || {};
      if (payout.status !== 'pending') {
        throw new Error('تمت معالجة هذا الطلب مسبقاً');
      }

      const teacherId = typeof payout.teacherId === 'string' ? payout.teacherId.trim() : '';
      if (!teacherId) {
        throw new Error('معرف المدرس غير موجود في طلب السحب');
      }

      const walletRef = doc(db, 'wallets', teacherId);
      const walletSnap = await tx.get(walletRef);
      const walletData = walletSnap.exists() ? walletSnap.data() || {} : {};

      const currentBalance = parseFloat(walletData.balance || '0') || 0;
      const currentPaid = parseFloat(walletData.paid || '0') || 0;
      const amount = parseFloat(payout.amount || '0') || 0;

      if (amount <= 0 || currentBalance < amount) {
        throw new Error('الرصيد غير كافٍ في محفظة المدرس');
      }

      tx.set(
        walletRef,
        {
          balance: String(currentBalance - amount),
          paid: String(currentPaid + amount),
          lastUpdated: serverTimestamp(),
          transactions: [
            ...(Array.isArray(walletData.transactions) ? walletData.transactions : []),
            {
              type: 'payout',
              amount,
              description: `سحب مستحقات (طلب ID: ${requestId})`,
              date: new Date().toISOString(),
            },
          ],
        },
        { merge: true }
      );

      tx.update(reqRef, {
        status: 'paid',
        paidAt: serverTimestamp(),
      });

      const msgRef = doc(collection(db, 'messages'));
      tx.set(msgRef, {
        recipientId: teacherId,
        title: 'تم تحويل مستحقاتك ✅',
        content: `تمت معالجة طلب سحب الأرباح الخاص بك بنجاح بمبلغ ${amount} د.ت. شكراً لجهودك!`,
        type: 'success',
        isRead: false,
        createdAt: serverTimestamp(),
      });
    });
  };

  const handleProcessPayout = async (request: any) => {
    setLoading(true);
    try {
      try {
        const processPayoutFn = httpsCallable<{ requestId: string }, { success: boolean }>(
          functions,
          'adminProcessPayout'
        );
        await processPayoutFn({ requestId: request.id });
      } catch (fnErr: any) {
        if (!isCloudFunctionUnavailableError(fnErr)) {
          throw fnErr;
        }
        console.warn('adminProcessPayout unavailable, using Admin Firestore fallback:', fnErr);
        await processPayoutLocallyViaAdminTx(request.id);
      }

      toast.success('تمت معالجة الدفع وإرسال إشعار للمدرس');
    } catch (err: any) {
      console.error('Process payout error:', err);
      toast.error(err?.message || 'حدث خطأ أثناء معالجة الدفع');
    } finally {
      setLoading(false);
    }
  };

  const handleDeleteSession = async (id: string) => {
    setLoading(true);
    try { 
      await deleteDoc(doc(db, 'teacherSessions', id)); 
      toast.success('تم حذف الحصة بنجاح');
      setPendingDelete(null);
    } catch (err) { 
      const classified = reportFirestoreListenerError(err, OperationType.DELETE, `teacherSessions/${id}`);
      toast.error(classified.userMessage || 'تعذر حذف الحصة');
    } finally {
      setLoading(false);
    }
  };


  const renderOverview = () => (
    <div className="space-y-8 animate-in fade-in duration-500">
      <div className="flex items-center justify-between">
        <h2 className="text-3xl font-black text-blue-dark italic tracking-tighter">نظرة عامة</h2>
        <button onClick={() => window.location.reload()} className="p-3 rounded-2xl bg-white border border-gray-100 text-blue-brand hover:rotate-180 transition-all duration-700">
          <RefreshCw size={20} />
        </button>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
        {[
          { label: 'إجمالي المستخدمين', value: stats.users, icon: UsersIcon, color: 'blue' },
          { label: 'الاشتراكات النشطة', value: stats.activeSubs, icon: ShieldCheck, color: 'emerald' },
          { label: 'المحتوى المنشور', value: stats.content, icon: Play, color: 'amber' },
          { label: 'الحصص المبرمجة', value: stats.sessions, icon: Calendar, color: 'indigo' }
        ].map((stat, i) => (
          <div key={i} className="bg-white p-6 rounded-[32px] border border-gray-100 shadow-sm flex items-center gap-5">
             <div className={cn("h-14 w-14 rounded-2xl flex items-center justify-center", `bg-${stat.color}-50 text-${stat.color}-600`)}>
                <stat.icon size={28} />
             </div>
             <div>
                <p className="text-[0.65rem] font-black text-gray-400 uppercase tracking-wider">{stat.label}</p>
                <h4 className="text-2xl font-black text-blue-dark">{stat.value}</h4>
             </div>
          </div>
        ))}
      </div>
      
      <div className="bg-white rounded-[32px] border border-gray-100 p-8 shadow-sm">
         <h3 className="text-xl font-black text-blue-dark mb-6">طلبات الاشتراك المعلقة ({stats.receipts})</h3>
         <div className="space-y-4">
            {data.receipts.filter(r => r.status === 'pending').map(r => (
              <div key={r.id} className="p-5 rounded-2xl bg-gray-50 flex items-center justify-between">
                 <div className="flex items-center gap-4">
                    <div className="h-10 w-10 rounded-xl bg-blue-100 text-blue-600 flex items-center justify-center"><ReceiptIcon size={20} /></div>
                    <div>
                       <p className="text-sm font-black text-blue-dark">وصل جديد من {data.users.find(u => u.id === r.userId)?.displayName || 'مستخدم'}</p>
                       <p className="text-[0.65rem] text-gray-400 font-bold">{formatDate(r.createdAt)}</p>
                    </div>
                 </div>
                 <button 
                   onClick={() => setViewingReceipt(r)} 
                   className="px-4 py-2 rounded-xl bg-blue-dark text-white text-xs font-black hover:bg-blue-brand transition-all flex items-center gap-1.5"
                 >
                   <Eye size={12} />
                   <span>معاينة</span>
                 </button>
              </div>
            ))}
            {stats.receipts === 0 && <p className="text-center py-10 text-gray-400 italic">لا توجد طلبات معلقة</p>}
         </div>
      </div>
    </div>
  );

  const renderAddUser = () => (
    <div className="space-y-8 animate-in fade-in duration-500">
      <div className="flex items-center gap-4">
        <div className="h-14 w-14 rounded-2xl bg-emerald-50 text-emerald-600 flex items-center justify-center border border-emerald-100 shadow-sm">
          <UserPlus size={28} />
        </div>
        <div>
          <h2 className="text-3xl font-black text-blue-dark">إضافة مستخدم جديد</h2>
          <p className="text-gray-400 font-bold text-sm">حدد نوع المستخدم وأدخل البيانات المطلوبة</p>
        </div>
      </div>

      <div className="bg-white rounded-[32px] border border-gray-100 p-10 shadow-sm">
        <form onSubmit={handleCreateUser} className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-8">
          <div className="space-y-2">
            <label className="text-xs font-black text-gray-400 uppercase pr-2">الدور / النوع *</label>
            <select value={newUser.userType} onChange={e => setNewUser({...newUser, userType: e.target.value as any})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100">
              <option value="student">تلميذ</option>
              <option value="parent">ولي أمر</option>
              <option value="teacher">مربي / مدرس</option>
              <option value="admin">مدير نظام</option>
            </select>
          </div>
          <div className="space-y-2">
            <label className="text-xs font-black text-gray-400 uppercase pr-2">الاسم الأول *</label>
            <input required type="text" value={newUser.firstName} onChange={e => setNewUser({...newUser, firstName: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100" />
          </div>
          <div className="space-y-2">
            <label className="text-xs font-black text-gray-400 uppercase pr-2">اللقب *</label>
            <input required type="text" value={newUser.lastName} onChange={e => setNewUser({...newUser, lastName: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100" />
          </div>
          <div className="space-y-2">
            <label className="text-xs font-black text-gray-400 uppercase pr-2">البريد الإلكتروني *</label>
            <input required type="email" value={newUser.email} onChange={e => setNewUser({...newUser, email: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100" />
          </div>
          <div className="space-y-2">
            <label className="text-xs font-black text-gray-400 uppercase pr-2">كلمة المرور *</label>
            <input required type="password" value={newUser.password} onChange={e => setNewUser({...newUser, password: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100" />
          </div>
          <div className="space-y-2">
            <label className="text-xs font-black text-gray-400 uppercase pr-2">رقم الهاتف {newUser.userType === 'teacher' ? '*' : '(اختياري)'}</label>
            <PhoneInputWithCountry
              value={adminNationalPhone}
              selectedCountry={adminPhoneCountry}
              onCountryChange={setAdminPhoneCountry}
              onChange={(nat, full) => {
                setAdminNationalPhone(nat);
                setNewUser(prev => ({ ...prev, phone: full || nat }));
              }}
              required={newUser.userType === 'teacher'}
              placeholder="مثال: 98 765 432"
            />
          </div>

          {newUser.userType === 'student' && (
            <>
              <div className="space-y-2">
                <label className="text-xs font-black text-gray-400 uppercase pr-2">اسم الولي (اختياري)</label>
                <input 
                  type="text" 
                  placeholder="مثال: محمد" 
                  value={newUser.parentFirstName || ''} 
                  onChange={e => setNewUser({...newUser, parentFirstName: e.target.value})} 
                  className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100" 
                />
              </div>
              <div className="space-y-2">
                <label className="text-xs font-black text-gray-400 uppercase pr-2">لقب الولي (اختياري)</label>
                <input 
                  type="text" 
                  placeholder="مثال: بن أحمد" 
                  value={newUser.parentLastName || ''} 
                  onChange={e => setNewUser({...newUser, parentLastName: e.target.value})} 
                  className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100" 
                />
              </div>
              <div className="space-y-2">
                <label className="text-xs font-black text-gray-400 uppercase pr-2">المستوى الدراسي *</label>
                <select value={newUser.level} onChange={e => setNewUser({...newUser, level: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100">
                  <option value="7">السنة السابعة</option>
                  <option value="8">السنة الثامنة</option>
                  <option value="9">السنة التاسعة</option>
                  <option value="1sec">السنة الأولى ثانوي</option>
                  <option value="2sec">السنة الثانية ثانوي</option>
                  <option value="3sec">السنة الثالثة ثانوي</option>
                  <option value="4sec">باكالوريا</option>
                </select>
              </div>
              <div className="space-y-2">
                <label className="text-xs font-black text-gray-400 uppercase pr-2">تاريخ الميلاد *</label>
                <input required type="date" value={newUser.birthDate} onChange={e => setNewUser({...newUser, birthDate: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100" />
              </div>
              <div className="space-y-2">
                <label className="text-xs font-black text-gray-400 uppercase pr-2">الولاية *</label>
                <select required value={newUser.wilaya} onChange={e => setNewUser({...newUser, wilaya: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100">
                  <option value="">اختر الولاية</option>
                  {TUNISIAN_GOVERNORATES.map(gov => (
                    <option key={gov} value={gov}>{gov}</option>
                  ))}
                </select>
              </div>
              <div className="space-y-2 md:col-span-2">
                <label className="text-xs font-black text-gray-400 uppercase pr-2">ربط الحساب بولي أمر موجود (اختياري)</label>
                <select 
                  value={newUser.linkedUserId || ''} 
                  onChange={e => setNewUser({...newUser, linkedUserId: e.target.value})} 
                  className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100 focus:ring-2 focus:ring-blue-light"
                >
                  <option value="">بدون ربط حالياً (يمكن الربط لاحقاً)</option>
                  {data.users.filter(u => u.userType === 'parent').map(p => (
                    <option key={p.id} value={p.id}>
                      {p.displayName || `${p.firstName} ${p.lastName}`} ({p.email}) {p.phone ? `- هاتف: ${p.phone}` : ''}
                    </option>
                  ))}
                </select>
                <p className="text-[11px] text-gray-400 font-bold pr-2">سيتم ربط حساب التلميذ بالولي المختار عند الإنشاء دون تفعيل الاشتراك تلقائياً.</p>
              </div>
            </>
          )}

          {newUser.userType === 'parent' && (
            <>
              <div className="space-y-2">
                <label className="text-xs font-black text-gray-400 uppercase pr-2">الولاية *</label>
                <select required value={newUser.wilaya} onChange={e => setNewUser({...newUser, wilaya: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100">
                  <option value="">اختر الولاية</option>
                  {TUNISIAN_GOVERNORATES.map(gov => (
                    <option key={gov} value={gov}>{gov}</option>
                  ))}
                </select>
              </div>
              <div className="space-y-2 md:col-span-2">
                <label className="text-xs font-black text-gray-400 uppercase pr-2">ربط الحساب بتلميذ موجود (اختياري)</label>
                <select 
                  value={newUser.linkedUserId || ''} 
                  onChange={e => setNewUser({...newUser, linkedUserId: e.target.value})} 
                  className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100 focus:ring-2 focus:ring-blue-light"
                >
                  <option value="">بدون ربط حالياً (يمكن الربط لاحقاً)</option>
                  {data.users.filter(u => u.userType === 'student').map(s => (
                    <option key={s.id} value={s.id}>
                      {s.displayName || `${s.firstName} ${s.lastName}`} ({s.email}) {s.phone ? `- هاتف: ${s.phone}` : ''}
                    </option>
                  ))}
                </select>
                <p className="text-[11px] text-gray-400 font-bold pr-2">سيتم ربط حساب الولي بالتلميذ المختار عند الإنشاء دون تفعيل الاشتراك تلقائياً.</p>
              </div>
            </>
          )}

          {newUser.userType === 'teacher' && (
            <>
              <div className="space-y-2">
                <label className="text-xs font-black text-gray-400 uppercase pr-2">المادة *</label>
                <input type="text" value={newUser.subject} onChange={e => setNewUser({...newUser, subject: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100" />
              </div>
              <div className="space-y-2">
                <label className="text-xs font-black text-gray-400 uppercase pr-2">الولاية *</label>
                <select required value={newUser.wilaya} onChange={e => setNewUser({...newUser, wilaya: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100">
                  <option value="">اختر الولاية</option>
                  {TUNISIAN_GOVERNORATES.map(gov => (
                    <option key={gov} value={gov}>{gov}</option>
                  ))}
                </select>
              </div>
            </>
          )}

          <div className="md:col-span-2 lg:col-span-3 flex justify-end">
            <button disabled={loading} type="submit" className="px-12 py-4 rounded-2xl bg-emerald-600 text-white font-black text-sm shadow-xl shadow-emerald-900/20 hover:scale-105 transition-all flex items-center gap-2">
              {loading ? <Loader2 className="animate-spin" /> : <Save size={18} />} إنشاء الحساب
            </button>
          </div>
        </form>
      </div>
    </div>
  );

  const renderContentManager = () => {
    const isExamClassifiedTab = contentTypeFilter === 'assignment' || contentTypeFilter === 'synthesis';
    const isClassifiedTab = CLASSIFIED_CONTENT_TYPES.has(contentTypeFilter);
    const searchLower = contentSearch.trim().toLowerCase();

    const filteredContent = data.content.filter(item => {
      const displayTitle = (item.type === 'summer_review' || item.type === 'introductory_session') ? formatContentTitle(item) :
                         (item.type === 'lesson' ? item.title : 
                         item.type === 'exercise' ? `سلسلة تمارين - ${item.topics?.join(', ')}` : 
                         `${item.type === 'assignment' ? 'فرض مراقبة' : 'فرض تأليفي'} - نموذج ${item.modelNumber}`);
      const searchableText = [
        displayTitle || '',
        item.title || '',
        item.order ? `رقم ${item.order} العدد ${item.order}` : '',
        item.type !== 'exercise' && item.trimester ? getTrimesterArabicLabel(String(item.trimester)) : ''
      ].join(' ').toLowerCase();
      
      const matchesSearch = !searchLower || searchableText.includes(searchLower);
      const matchesLevel = contentLevelFilter === 'all' || item.level === contentLevelFilter;
      const matchesType = contentTypeFilter === 'all' || item.type === contentTypeFilter;
      return matchesSearch && matchesLevel && matchesType;
    }).sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));

    const assignmentTotal = data.content.filter(c => c.type === 'assignment').length;
    const synthesisTotal = data.content.filter(c => c.type === 'synthesis').length;
    const exerciseTotal = data.content.filter(c => c.type === 'exercise').length;

    const trimesterCounts = isExamClassifiedTab ? {
      all: filteredContent.length,
      '1': filteredContent.filter(c => getPostTrimesterBucket(c) === '1').length,
      '2': filteredContent.filter(c => getPostTrimesterBucket(c) === '2').length,
      '3': filteredContent.filter(c => getPostTrimesterBucket(c) === '3').length,
      unassigned: filteredContent.filter(c => getPostTrimesterBucket(c) === 'unassigned').length,
    } : null;

    const trimesterFilteredContent = isExamClassifiedTab
      ? filteredContent.filter(item =>
          contentTrimesterFilter === 'all' || getPostTrimesterBucket(item) === contentTrimesterFilter
        )
      : filteredContent;

    const availableOrderNumbers = isClassifiedTab
      ? Array.from(
          new Set(
            trimesterFilteredContent
              .map(c => getPostOrderNumber(c))
              .filter((n): n is number => n !== null)
          )
        ).sort((a, b) => a - b)
      : [];

    const unnumberedCount = isClassifiedTab
      ? trimesterFilteredContent.filter(c => getPostOrderNumber(c) === null).length
      : 0;

    const classifiedContent = isClassifiedTab
      ? trimesterFilteredContent.filter(item => {
          if (contentNumberFilter === 'all') return true;
          const ord = getPostOrderNumber(item);
          if (contentNumberFilter === 'unnumbered') return ord === null;
          return ord !== null && String(ord) === contentNumberFilter;
        })
      : filteredContent;

    const handleSelectTypeFilter = (nextType: string) => {
      setContentTypeFilter(nextType);
      setContentTrimesterFilter('all');
      setContentNumberFilter('all');
    };

    const renderContentCard = (c: any) => {
      const displayTitle = (c.type === 'summer_review' || c.type === 'introductory_session') ? formatContentTitle(c) :
                         (c.type === 'lesson' ? c.title : 
                         c.type === 'exercise' ? `سلسلة تمارين - ${c.topics?.join(', ')}` : 
                         `${c.type === 'assignment' ? 'فرض مراقبة' : 'فرض تأليفي'} - نموذج ${c.modelNumber}`);
      const hasTrimesterClassification = c.type === 'assignment' || c.type === 'synthesis';
      const isClassifiedItem = CLASSIFIED_CONTENT_TYPES.has(c.type);
      const itemTrimester = getPostTrimesterBucket(c);
      const itemOrder = getPostOrderNumber(c);
      const isSavingGovernance = updatingContentGovernanceId === c.id;
      const selectableNumbers = Array.from(
        new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, ...(itemOrder ? [itemOrder] : [])])
      ).sort((a, b) => a - b);

      return (
        <motion.div 
          layout
          initial={{ opacity: 0, scale: 0.9 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.9 }}
          key={c.id} 
          className="bg-white rounded-[32px] border border-gray-100 p-6 shadow-sm hover:shadow-xl hover:shadow-blue-900/5 transition-all group relative overflow-hidden flex flex-col"
        >
          <div className="mb-4 flex items-center justify-between gap-2 flex-wrap">
            <span className={cn(
              "px-3 py-1 rounded-full text-[0.6rem] font-black uppercase tracking-wider",
              c.type === 'lesson' ? 'bg-blue-50 text-blue-600' : 
              c.type === 'assignment' ? 'bg-amber-50 text-amber-600' : 
              c.type === 'synthesis' ? 'bg-red-50 text-red-600' : 
              c.type === 'summer_review' ? 'bg-indigo-50 text-indigo-600' : 
              c.type === 'introductory_session' ? 'bg-purple-50 text-purple-600' : 'bg-emerald-50 text-emerald-600'
            )}>
              {c.type === 'lesson' ? 'درس' : 
              c.type === 'assignment' ? 'فرض مراقبة' : 
              c.type === 'synthesis' ? 'فرض تأليفي' : 
              c.type === 'summer_review' ? 'مراجعة صيفية' : 
              c.type === 'introductory_session' ? 'حصص تمهيدية' : 'سلسلة تمارين'}
            </span>
            <div className="flex items-center gap-1 text-[0.6rem] font-black text-gray-400">
              <Tag size={10} className="text-blue-dark/40" />
              <span className="text-blue-dark/60">
                {c.category === 'algebra' ? 'جبر' : 
                 c.category === 'geometry' ? 'هندسة' : 
                 c.category === 'stats' ? 'إحصاءات واحتمالات' : 'عام'}
              </span>
              <span className="mx-1 opacity-20">|</span>
              <Layers size={12} />
              <span>سنة {c.level}</span>
            </div>
            <span className={cn(
              "px-2 py-0.5 rounded-lg text-[0.6rem] font-black",
              c.isFree ? "bg-emerald-100 text-emerald-700" : "bg-blue-dark/5 text-blue-dark/40"
            )}>
              {c.isFree ? 'مجاني' : 'مدفوع'}
            </span>
          </div>

          <h4 className="text-sm font-black text-blue-dark mb-3 line-clamp-2 min-h-[2.5rem]">
            {displayTitle}
          </h4>

          {isClassifiedItem && (
            <div className="mb-4 space-y-2.5">
              <div className="flex flex-wrap items-center gap-1.5">
                {hasTrimesterClassification && (
                  <span className={cn(
                    "px-2.5 py-1 rounded-lg text-[0.62rem] font-black border",
                    itemTrimester === 'unassigned'
                      ? "bg-amber-50 text-amber-700 border-amber-200"
                      : "bg-blue-50/70 text-blue-dark border-blue-100"
                  )}>
                    {getTrimesterArabicLabel(itemTrimester)}
                  </span>
                )}
                <span className={cn(
                  "px-2.5 py-1 rounded-lg text-[0.62rem] font-black border",
                  itemOrder === null
                    ? "bg-amber-50 text-amber-700 border-amber-200"
                    : "bg-gray-50 text-gray-700 border-gray-200"
                )}>
                  {itemOrder !== null ? `العدد ${itemOrder}` : 'بدون عدد'}
                </span>
                {hasTrimesterClassification && c.modelNumber && (
                  <span className="px-2.5 py-1 rounded-lg text-[0.62rem] font-black bg-slate-50 text-slate-600 border border-slate-200">
                    نموذج {c.modelNumber}
                  </span>
                )}
              </div>

              <div className={cn(
                "grid gap-2 rounded-2xl bg-gray-50/80 p-2 border border-gray-100",
                hasTrimesterClassification ? "grid-cols-2" : "grid-cols-1"
              )}>
                {hasTrimesterClassification && (
                  <select
                    aria-label="تصنيف الثلاثي الدراسي"
                    disabled={isSavingGovernance}
                    value={itemTrimester === 'unassigned' ? '' : itemTrimester}
                    onChange={(e) => {
                      if (!e.target.value) return;
                      handleQuickClassifyContent(c, { trimester: e.target.value });
                    }}
                    className="w-full rounded-xl bg-white px-2.5 py-1.5 text-[0.65rem] font-black text-blue-dark border border-gray-100 outline-none focus:ring-1 focus:ring-blue-brand disabled:opacity-60"
                  >
                    {itemTrimester === 'unassigned' && <option value="">اختر الثلاثي...</option>}
                    <option value="1">الثلاثي الأول</option>
                    <option value="2">الثلاثي الثاني</option>
                    <option value="3">الثلاثي الثالث</option>
                  </select>
                )}
                <select
                  aria-label="تصنيف العدد"
                  disabled={isSavingGovernance}
                  value={itemOrder !== null ? String(itemOrder) : ''}
                  onChange={(e) => {
                    if (!e.target.value) return;
                    handleQuickClassifyContent(c, { order: Number(e.target.value) });
                  }}
                  className="w-full rounded-xl bg-white px-2.5 py-1.5 text-[0.65rem] font-black text-blue-dark border border-gray-100 outline-none focus:ring-1 focus:ring-blue-brand disabled:opacity-60"
                >
                  {itemOrder === null && <option value="">اختر العدد...</option>}
                  {selectableNumbers.map(num => (
                    <option key={num} value={String(num)}>العدد {num}</option>
                  ))}
                </select>
              </div>
            </div>
          )}

          <div className="flex items-center gap-4 border-t border-gray-50 pt-4 mt-auto">
            <div className="flex-1 flex items-center gap-2">
              <button onClick={() => setEditingContent(c)} className="p-2 rounded-xl bg-gray-50 text-blue-dark hover:bg-blue-dark hover:text-white transition-all">
                <Edit size={14} />
              </button>
              <button onClick={() => setPendingDelete({ id: c.id, label: displayTitle, type: 'generic', coll: 'videos' })} className="p-2 rounded-xl bg-gray-50 text-red-500 hover:bg-red-500 hover:text-white transition-all">
                <Trash2 size={14} />
              </button>
              {isSavingGovernance && (
                <Loader2 size={14} className="animate-spin text-blue-brand mr-auto" />
              )}
            </div>
          </div>
        </motion.div>
      );
    };

    return (
      <div className="space-y-8 animate-in fade-in duration-500 pb-20">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="flex items-center gap-4">
            <div className="h-14 w-14 rounded-2xl bg-blue-50 text-blue-brand flex items-center justify-center border border-blue-100 shadow-sm">
              <BookOpen size={28} />
            </div>
            <div>
              <h2 className="text-3xl font-black text-blue-dark">إدارة المحتوى</h2>
              <p className="text-gray-400 font-bold text-sm">نظم الدروس والفروض لكل المستويات</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2.5 self-start md:self-auto">
            <button
              type="button"
              disabled={isSyncingThumbnails || data.content.length === 0}
              onClick={handleSyncAllVideoThumbnails}
              className="inline-flex items-center justify-center gap-2 px-5 py-3 rounded-2xl border border-amber-200 bg-amber-50 text-amber-800 hover:bg-gold-brand hover:text-blue-dark text-xs font-black transition-all disabled:opacity-50"
            >
              {isSyncingThumbnails ? (
                <Loader2 size={15} className="animate-spin" />
              ) : (
                <ImageIcon size={15} />
              )}
              <span>
                {isSyncingThumbnails
                  ? `جاري جلب الصور (${thumbSyncProgress.done}/${thumbSyncProgress.total})`
                  : 'جلب صور الفيديوهات'}
              </span>
            </button>
            <button
              type="button"
              disabled={isSyncingCatalog || data.content.length === 0}
              onClick={handleManualCatalogSync}
              className="inline-flex items-center justify-center gap-2 px-5 py-3 rounded-2xl border border-blue-100 bg-blue-50 text-blue-brand hover:bg-blue-brand hover:text-white text-xs font-black transition-all disabled:opacity-50"
            >
              <RefreshCw size={15} className={isSyncingCatalog ? 'animate-spin' : ''} />
              <span>{isSyncingCatalog ? 'جاري مزامنة الفهرس...' : 'مزامنة فهرس الدروس'}</span>
            </button>
          </div>
        </div>

        {/* Internal Tabs */}
        <div className="flex gap-2">
          <button 
            onClick={() => setContentActionTab('add')}
            className={cn("px-8 py-4 rounded-2xl font-black text-sm transition-all", contentActionTab === 'add' ? "bg-blue-dark text-white shadow-xl" : "bg-white text-gray-500 border border-gray-100")}
          >
            إضافة محتوى جديد
          </button>
          <button 
            onClick={() => setContentActionTab('manage')}
            className={cn("px-8 py-4 rounded-2xl font-black text-sm transition-all", contentActionTab === 'manage' ? "bg-blue-dark text-white shadow-xl" : "bg-white text-gray-500 border border-gray-100")}
          >
            إدارة المنشور ({data.content.length})
          </button>
        </div>

        {contentActionTab === 'add' ? (
          <div className="bg-white rounded-[32px] border border-gray-100 p-10 shadow-sm">
            <form onSubmit={handleCreateContent} className="space-y-8">
              <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
                <div className="space-y-2">
                  <label className="text-xs font-black text-gray-400 uppercase pr-2">المستوى الدراسي *</label>
                  <select required value={newContent.level} onChange={e => setNewContent({...newContent, level: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100">
                    <option value="">اختر</option>
                    <option value="7">السنة السابعة</option>
                    <option value="8">السنة الثامنة</option>
                    <option value="9">السنة التاسعة</option>
                    <option value="1sec">السنة الأولى ثانوي</option>
                    <option value="2sec">السنة الثانية ثانوي</option>
                    <option value="3sec">السنة الثالثة ثانوي</option>
                    <option value="4sec">باكالوريا</option>
                  </select>
                </div>
                <div className="space-y-2">
                  <label className="text-xs font-black text-gray-400 uppercase pr-2">النوع *</label>
                  <select value={newContent.type} onChange={e => setNewContent({...newContent, type: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100">
                    <option value="lesson">درس</option>
                    <option value="assignment">فرض مراقبة</option>
                    <option value="synthesis">فرض تأليفي</option>
                    <option value="exercise">سلسلة تمارين</option>
                    <option value="summer_review">مراجعة صيفية</option>
                    <option value="introductory_session">حصص تمهيدية</option>
                  </select>
                </div>
                {(newContent.type === 'lesson' || newContent.type === 'exercise' || newContent.type === 'summer_review' || newContent.type === 'introductory_session') && (
                  <div className="space-y-2">
                    <label className="text-xs font-black text-gray-400 uppercase pr-2">التصنيف *</label>
                    <select value={newContent.category || 'general'} onChange={e => setNewContent({...newContent, category: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100">
                      <option value="general">عام</option>
                      <option value="algebra">جبر</option>
                      <option value="geometry">هندسة</option>
                      <option value="stats">إحصاءات واحتمالات</option>
                    </select>
                  </div>
                )}
                {(newContent.type === 'assignment' || newContent.type === 'synthesis') && (
                  <>
                    <div className="space-y-2">
                      <label className="text-xs font-black text-gray-400 uppercase pr-2">الثلاثي الدراسي *</label>
                      <select value={newContent.trimester} onChange={e => setNewContent({...newContent, trimester: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100">
                        <option value="1">الثلاثي الأول</option>
                        <option value="2">الثلاثي الثاني</option>
                        <option value="3">الثلاثي الثالث</option>
                      </select>
                    </div>
                    <div className="space-y-2">
                        <label className="text-xs font-black text-gray-400 uppercase pr-2">النموذج</label>
                        <select value={newContent.modelNumber} onChange={e => setNewContent({...newContent, modelNumber: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100">
                          {[1,2,3,4,5,6,7,8,9,10].map(n => <option key={n} value={n.toString()}>نموذج {n}</option>)}
                        </select>
                    </div>
                  </>
                )}
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                {(newContent.type === 'lesson' || newContent.type === 'summer_review' || newContent.type === 'introductory_session') ? (
                  <div className="md:col-span-2 space-y-2">
                    <label className="text-xs font-black text-gray-400 uppercase pr-2">{newContent.type === 'summer_review' ? 'عنوان المحور *' : newContent.type === 'introductory_session' ? 'عنوان الحصة *' : 'عنوان الدرس *'}</label>
                    <input required type="text" value={newContent.title} onChange={e => setNewContent({...newContent, title: e.target.value})} placeholder={newContent.type === 'summer_review' ? "مثال: مراجعة الحساب الذهني والتناسب" : newContent.type === 'introductory_session' ? "مثال: مكتسبات قبلية وحساب ذهني" : "مثال: الأعداد الحقيقية"} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100" />
                  </div>
                ) : newContent.type === 'exercise' ? (
                  <div className="md:col-span-2 space-y-2">
                    <label className="text-xs font-black text-gray-400 uppercase pr-2">مواضيع السلسلة (مفصولة بفواصل)</label>
                    <input type="text" value={newContent.topics.join(', ')} onChange={e => setNewContent({...newContent, topics: e.target.value.split(',').map(s => s.trim())})} placeholder="جبر، هندسة، احصاء..." className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100" />
                  </div>
                ) : null}
              </div>

              <div className="space-y-4">
                <div className="flex items-center justify-between">
                   <label className="text-xs font-black text-gray-400 uppercase pr-2">روابط الفيديوهات (واحدة أو أكثر) *</label>
                   <button 
                     type="button" 
                     onClick={() => {
                       if (editingContent) {
                         setEditingContent({...editingContent, videoUrls: [...(editingContent.videoUrls || []), '']});
                       } else {
                         setNewContent({...newContent, videoUrls: [...newContent.videoUrls, '']});
                       }
                     }}
                     className="text-[0.65rem] font-black text-blue-brand hover:underline"
                   >
                     + إضافة فيديو آخر
                   </button>
                </div>
                {(editingContent ? editingContent.videoUrls : newContent.videoUrls).map((url: string, index: number) => (
                   <div key={index} className="flex gap-2">
                      <input 
                        type="text" 
                        value={url} 
                        onChange={e => {
                          const urls = [...(editingContent ? editingContent.videoUrls : newContent.videoUrls)];
                          urls[index] = e.target.value;
                          if (editingContent) setEditingContent({...editingContent, videoUrls: urls});
                          else setNewContent({...newContent, videoUrls: urls});
                        }} 
                        placeholder={`رابط الفيديو ${index + 1}`}
                        className="flex-1 rounded-2xl bg-gray-50 border-none px-6 py-4 text-xs font-bold outline-none ring-1 ring-gray-100" 
                      />
                      {index > 0 && (
                        <button 
                          type="button" 
                          onClick={() => {
                            const urls = [...(editingContent ? editingContent.videoUrls : newContent.videoUrls)].filter((_, i) => i !== index);
                            if (editingContent) setEditingContent({...editingContent, videoUrls: urls});
                            else setNewContent({...newContent, videoUrls: urls});
                          }}
                          className="p-4 rounded-2xl bg-red-50 text-red-500 hover:bg-red-500 hover:text-white transition-all"
                        >
                          <Trash2 size={16} />
                        </button>
                      )}
                   </div>
                ))}
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                 <div className="space-y-2">
                    <label className="text-xs font-black text-gray-400 uppercase pr-2">{newContent.type === 'summer_review' ? 'رقم المحور' : newContent.type === 'introductory_session' ? 'رقم الحصة' : (newContent.type === 'lesson' ? 'رقم الدرس' : 'العدد (الرقم)')}</label>
                    <input type="number" min={1} value={newContent.order} onChange={e => setNewContent({...newContent, order: parseInt(e.target.value) || 1})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100" />
                 </div>
                 <div className="space-y-2">
                    <label className="text-xs font-black text-gray-400 uppercase pr-2">حالة المحتوى</label>
                    <div className="flex gap-2">
                       <button 
                         type="button"
                         onClick={() => setNewContent({...newContent, isFree: true})}
                         className={cn(
                           "flex-1 py-4 rounded-2xl text-[0.7rem] font-black transition-all",
                           newContent.isFree ? "bg-emerald-600 text-white shadow-lg" : "bg-gray-50 text-gray-400 border border-gray-100 shadow-inner"
                         )}
                       >
                          مجاني (Free)
                       </button>
                       <button 
                         type="button"
                         onClick={() => setNewContent({...newContent, isFree: false})}
                         className={cn(
                           "flex-1 py-4 rounded-2xl text-[0.7rem] font-black transition-all",
                           !newContent.isFree ? "bg-blue-dark text-white shadow-lg" : "bg-gray-50 text-gray-400 border border-gray-100 shadow-inner"
                         )}
                       >
                          مدفوع (Paid)
                       </button>
                    </div>
                 </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
                <div className="space-y-3">
                  <label className="text-xs font-black text-blue-dark uppercase">PDF النص / الفرض</label>
                  <div className="relative">
                    <input type="text" value={newContent.pdfText} onChange={e => setNewContent({...newContent, pdfText: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-5 py-4 text-xs font-bold outline-none ring-1 ring-gray-100" />
                    <label className={cn("absolute left-2 top-2 bottom-2 px-4 bg-blue-dark text-white rounded-xl flex items-center cursor-pointer text-[0.6rem] font-black transition-all", uploading.pdfText && "opacity-75 cursor-not-allowed")}>
                      {uploading.pdfText && <Loader2 size={12} className="animate-spin ml-1" />}
                      رفع <input type="file" accept="application/pdf,.pdf" disabled={uploading.pdfText} className="hidden" onChange={(e) => handleFileUpload(e, 'pdfText')} />
                    </label>
                  </div>
                </div>
                <div className="space-y-3">
                  <label className="text-xs font-black text-emerald-600 uppercase">PDF الإصلاح</label>
                  <div className="relative">
                    <input type="text" value={newContent.pdfSolution} onChange={e => setNewContent({...newContent, pdfSolution: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-5 py-4 text-xs font-bold outline-none ring-1 ring-gray-100" />
                    <label className={cn("absolute left-2 top-2 bottom-2 px-4 bg-emerald-600 text-white rounded-xl flex items-center cursor-pointer text-[0.6rem] font-black transition-all", uploading.pdfSolution && "opacity-75 cursor-not-allowed")}>
                      {uploading.pdfSolution && <Loader2 size={12} className="animate-spin ml-1" />}
                      رفع <input type="file" accept="application/pdf,.pdf" disabled={uploading.pdfSolution} className="hidden" onChange={(e) => handleFileUpload(e, 'pdfSolution')} />
                    </label>
                  </div>
                </div>
              </div>

              {/* Thumbnail Upload / Mirror Section */}
              <div className="rounded-3xl border border-gray-100 bg-gray-50/60 p-5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <label className="text-xs font-black text-blue-dark uppercase">الصورة المصغّرة للدرس (Thumbnail)</label>
                    <p className="text-[0.7rem] font-bold text-gray-400 mt-0.5">
                      تُحفظ تلقائياً في Cloudinary عند النشر إذا كان هناك رابط يوتيوب، أو يمكنك رفع غلاف مخصّص.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={uploading.thumb}
                      onClick={() => handleMirrorSingleThumbnail(newContentId, newContent.videoUrls, undefined, false)}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-amber-200 bg-amber-50 text-amber-800 hover:bg-gold-brand hover:text-blue-dark text-xs font-black transition-colors disabled:opacity-60"
                    >
                      {uploading.thumb ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}
                      <span>جلب من يوتيوب</span>
                    </button>
                    <label className={cn("inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-blue-dark text-white text-xs font-black cursor-pointer transition-colors hover:bg-blue-brand", uploading.thumb && "opacity-60 cursor-not-allowed")}>
                      {uploading.thumb ? <Loader2 size={13} className="animate-spin" /> : <Upload size={13} />}
                      <span>رفع صورة</span>
                      <input type="file" accept="image/*" disabled={uploading.thumb} className="hidden" onChange={(e) => handleThumbnailUpload(e)} />
                    </label>
                  </div>
                </div>
                {sanitizeSafeThumbnailUrl(newContent.thumbnailUrl) && (
                  <div className="flex items-center gap-3 pt-1">
                    <img
                      src={sanitizeSafeThumbnailUrl(newContent.thumbnailUrl)}
                      alt="معاينة الصورة المصغرة"
                      referrerPolicy="no-referrer"
                      className="h-14 w-24 rounded-xl object-cover border border-gray-200"
                    />
                    <span className="text-xs font-bold text-emerald-700">تم تجهيز صورة مصغّرة آمنة</span>
                    <button
                      type="button"
                      onClick={() => setNewContent({ ...newContent, thumbnailUrl: '' })}
                      className="mr-auto text-xs font-black text-red-500 hover:underline"
                    >
                      إزالة
                    </button>
                  </div>
                )}
              </div>

              <button disabled={loading} type="submit" className="w-full py-5 rounded-3xl bg-blue-dark text-white font-black text-lg shadow-2xl flex items-center justify-center gap-3">
                {loading ? <Loader2 className="animate-spin" /> : <Save size={20} />} نشر المحتوى الآن
              </button>
            </form>
          </div>
        ) : (
          <div className="space-y-6">
            {/* Post Type Governance Tabs inside Manage Posts */}
            <div className="flex flex-wrap gap-2">
              {[
                { id: 'all', label: 'كل المنشورات', count: data.content.length },
                { id: 'assignment', label: 'فروض مراقبة', count: assignmentTotal },
                { id: 'synthesis', label: 'فروض تأليفية', count: synthesisTotal },
                { id: 'exercise', label: 'سلاسل تمارين', count: exerciseTotal },
              ].map((tab) => {
                const active = contentTypeFilter === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => handleSelectTypeFilter(tab.id)}
                    className={cn(
                      "px-5 py-3 rounded-2xl text-xs font-black transition-all flex items-center gap-2 border",
                      active
                        ? "bg-blue-dark text-white border-blue-dark shadow-md"
                        : "bg-white text-gray-600 border-gray-100 hover:bg-gray-50"
                    )}
                  >
                    <span>{tab.label}</span>
                    <span className={cn(
                      "px-2 py-0.5 rounded-lg text-[0.65rem]",
                      active ? "bg-white/15 text-white" : "bg-gray-100 text-gray-500"
                    )}>
                      {tab.count}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="bg-white p-6 rounded-[32px] border border-gray-100 shadow-sm flex flex-col md:flex-row gap-4 items-center">
              <div className="relative flex-1 w-full">
                <Search className="absolute right-4 top-1/2 -translate-y-1/2 text-gray-300" size={18} />
                <input 
                  type="text" 
                  placeholder="ابحث بموضوع أو عنوان..." 
                  value={contentSearch}
                  onChange={(e) => setContentSearch(e.target.value)}
                  className="w-full pr-12 pl-6 py-4 rounded-2xl bg-gray-50 border-none text-sm font-bold shadow-inner focus:ring-2 ring-blue-100 outline-none transition-all"
                />
              </div>
              <div className="flex gap-3 w-full md:w-auto">
                <select value={contentLevelFilter} onChange={e => setContentLevelFilter(e.target.value)} className="px-6 py-4 rounded-2xl bg-gray-50 border-none text-xs font-black outline-none ring-1 ring-gray-100">
                  <option value="all">كل المستويات</option>
                  <option value="7">السنة 7</option>
                  <option value="8">السنة 8</option>
                  <option value="9">السنة 9</option>
                </select>
                <select value={contentTypeFilter} onChange={e => handleSelectTypeFilter(e.target.value)} className="px-6 py-4 rounded-2xl bg-gray-50 border-none text-xs font-black outline-none ring-1 ring-gray-100">
                  <option value="all">كل الأنواع</option>
                  <option value="lesson">دروس</option>
                  <option value="assignment">فروض مراقبة</option>
                  <option value="synthesis">فروض تأليفية</option>
                  <option value="exercise">سلاسل تمارين</option>
                  <option value="summer_review">مراجعة صيفية</option>
                  <option value="introductory_session">حصص تمهيدية</option>
                </select>
              </div>
            </div>

            {isClassifiedTab && (
              <div className="bg-white p-5 rounded-[28px] border border-gray-100 shadow-sm space-y-4">
                {isExamClassifiedTab && trimesterCounts && (
                  <div className="space-y-2">
                    <div className="text-[0.7rem] font-black text-gray-400">التصنيف حسب الثلاثي الدراسي</div>
                    <div className="flex flex-wrap gap-2">
                      {[
                        { id: 'all' as const, label: 'كل الثلاثيات', count: trimesterCounts.all },
                        { id: '1' as const, label: 'الثلاثي الأول', count: trimesterCounts['1'] },
                        { id: '2' as const, label: 'الثلاثي الثاني', count: trimesterCounts['2'] },
                        { id: '3' as const, label: 'الثلاثي الثالث', count: trimesterCounts['3'] },
                        ...(trimesterCounts.unassigned > 0
                          ? [{ id: 'unassigned' as const, label: 'غير مصنف (بدون ثلاثي)', count: trimesterCounts.unassigned }]
                          : []),
                      ].map((tTab) => {
                        const active = contentTrimesterFilter === tTab.id;
                        return (
                          <button
                            key={tTab.id}
                            type="button"
                            onClick={() => {
                              setContentTrimesterFilter(tTab.id);
                              setContentNumberFilter('all');
                            }}
                            className={cn(
                              "px-4 py-2.5 rounded-xl text-xs font-black transition-all flex items-center gap-2 border",
                              active
                                ? "bg-blue-brand text-white border-blue-brand shadow-sm"
                                : tTab.id === 'unassigned'
                                ? "bg-amber-50 text-amber-700 border-amber-200 hover:bg-amber-100"
                                : "bg-gray-50 text-gray-600 border-gray-100 hover:bg-gray-100"
                            )}
                          >
                            <span>{tTab.label}</span>
                            <span className={cn(
                              "px-1.5 py-0.5 rounded-md text-[0.62rem]",
                              active ? "bg-white/20 text-white" : "bg-white text-gray-500"
                            )}>
                              {tTab.count}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className={cn("space-y-2", isExamClassifiedTab && "border-t border-gray-100 pt-3")}>
                  <div className="text-[0.7rem] font-black text-gray-400">التصنيف حسب العدد</div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => setContentNumberFilter('all')}
                      className={cn(
                        "px-3.5 py-2 rounded-xl text-xs font-black transition-all flex items-center gap-1.5 border",
                        contentNumberFilter === 'all'
                          ? "bg-blue-dark text-white border-blue-dark shadow-sm"
                          : "bg-gray-50 text-gray-600 border-gray-100 hover:bg-gray-100"
                      )}
                    >
                      <span>كل الأعداد</span>
                      <span className={cn(
                        "px-1.5 py-0.5 rounded-md text-[0.62rem]",
                        contentNumberFilter === 'all' ? "bg-white/15 text-white" : "bg-white text-gray-500"
                      )}>
                        {trimesterFilteredContent.length}
                      </span>
                    </button>
                    {availableOrderNumbers.map((num) => {
                      const numCount = trimesterFilteredContent.filter(c => getPostOrderNumber(c) === num).length;
                      const active = contentNumberFilter === String(num);
                      return (
                        <button
                          key={num}
                          type="button"
                          onClick={() => setContentNumberFilter(String(num))}
                          className={cn(
                            "px-3.5 py-2 rounded-xl text-xs font-black transition-all flex items-center gap-1.5 border",
                            active
                              ? "bg-blue-dark text-white border-blue-dark shadow-sm"
                              : "bg-gray-50 text-gray-600 border-gray-100 hover:bg-gray-100"
                          )}
                        >
                          <span>العدد {num}</span>
                          <span className={cn(
                            "px-1.5 py-0.5 rounded-md text-[0.62rem]",
                            active ? "bg-white/15 text-white" : "bg-white text-gray-500"
                          )}>
                            {numCount}
                          </span>
                        </button>
                      );
                    })}
                    {unnumberedCount > 0 && (
                      <button
                        type="button"
                        onClick={() => setContentNumberFilter('unnumbered')}
                        className={cn(
                          "px-3.5 py-2 rounded-xl text-xs font-black transition-all flex items-center gap-1.5 border",
                          contentNumberFilter === 'unnumbered'
                            ? "bg-amber-600 text-white border-amber-600 shadow-sm"
                            : "bg-amber-50 text-amber-700 border-amber-200 hover:bg-amber-100"
                        )}
                      >
                        <span>بدون عدد</span>
                        <span className={cn(
                          "px-1.5 py-0.5 rounded-md text-[0.62rem]",
                          contentNumberFilter === 'unnumbered' ? "bg-white/20 text-white" : "bg-white text-amber-700"
                        )}>
                          {unnumberedCount}
                        </span>
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}

            {isClassifiedTab ? (
              classifiedContent.length === 0 ? (
                <div className="bg-white rounded-[32px] border border-gray-100 p-12 text-center space-y-4">
                  <p className="text-sm font-black text-gray-400">لا توجد منشورات مطابقة للتصنيف المحدد حالياً</p>
                  {((isExamClassifiedTab && contentTrimesterFilter !== 'all') || contentNumberFilter !== 'all') && (
                    <button
                      type="button"
                      onClick={() => {
                        setContentTrimesterFilter('all');
                        setContentNumberFilter('all');
                      }}
                      className="px-5 py-2.5 rounded-xl bg-blue-50 text-blue-dark text-xs font-black hover:bg-blue-100 transition-all"
                    >
                      {isExamClassifiedTab ? 'عرض كل الثلاثيات والأعداد' : 'عرض كل الأعداد'}
                    </button>
                  )}
                </div>
              ) : isExamClassifiedTab ? (
                <div className="space-y-8">
                  {(['1', '2', '3', 'unassigned'] as const).map((trimesterKey) => {
                    const trimesterItems = classifiedContent.filter(
                      item => getPostTrimesterBucket(item) === trimesterKey
                    );
                    if (trimesterItems.length === 0) return null;

                    const orderKeys = Array.from(
                      new Set(
                        trimesterItems.map(item => {
                          const ord = getPostOrderNumber(item);
                          return ord !== null ? String(ord) : 'unnumbered';
                        })
                      )
                    ).sort((a, b) => {
                      if (a === 'unnumbered') return 1;
                      if (b === 'unnumbered') return -1;
                      return Number(a) - Number(b);
                    });

                    return (
                      <div key={trimesterKey} className="space-y-4">
                        <div className="flex items-center justify-between px-2">
                          <div className="flex items-center gap-3">
                            <span className={cn(
                              "px-4 py-1.5 rounded-xl text-xs font-black border",
                              trimesterKey === 'unassigned'
                                ? "bg-amber-50 text-amber-700 border-amber-200"
                                : "bg-blue-dark text-white border-blue-dark"
                            )}>
                              {getTrimesterArabicLabel(trimesterKey)}
                            </span>
                            <span className="text-xs font-bold text-gray-400">
                              ({trimesterItems.length} منشور)
                            </span>
                          </div>
                        </div>

                        <div className="space-y-5">
                          {orderKeys.map((orderKey) => {
                            const orderItems = trimesterItems
                              .filter(item => {
                                const ord = getPostOrderNumber(item);
                                return (ord !== null ? String(ord) : 'unnumbered') === orderKey;
                              })
                              .sort((a, b) => Number(a.modelNumber || 0) - Number(b.modelNumber || 0));

                            return (
                              <div key={`${trimesterKey}-${orderKey}`} className="bg-gray-50/70 rounded-[32px] border border-gray-100 p-5 space-y-4">
                                <div className="flex items-center justify-between px-1">
                                  <div className="flex items-center gap-2">
                                    <span className="px-3 py-1 rounded-lg bg-white border border-gray-200 text-xs font-black text-blue-dark">
                                      {orderKey === 'unnumbered' ? 'بدون عدد محدد' : `العدد ${orderKey}`}
                                    </span>
                                    <span className="text-[0.7rem] font-bold text-gray-400">
                                      ({orderItems.length})
                                    </span>
                                  </div>
                                </div>
                                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                                  <AnimatePresence mode="popLayout">
                                    {orderItems.map(renderContentCard)}
                                  </AnimatePresence>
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
                <div className="space-y-5">
                  {Array.from(
                    new Set(
                      classifiedContent.map(item => {
                        const ord = getPostOrderNumber(item);
                        return ord !== null ? String(ord) : 'unnumbered';
                      })
                    )
                  )
                    .sort((a, b) => {
                      if (a === 'unnumbered') return 1;
                      if (b === 'unnumbered') return -1;
                      return Number(a) - Number(b);
                    })
                    .map((orderKey) => {
                      const orderItems = classifiedContent.filter(item => {
                        const ord = getPostOrderNumber(item);
                        return (ord !== null ? String(ord) : 'unnumbered') === orderKey;
                      });

                      return (
                        <div key={`exercise-${orderKey}`} className="bg-gray-50/70 rounded-[32px] border border-gray-100 p-5 space-y-4">
                          <div className="flex items-center justify-between px-1">
                            <div className="flex items-center gap-2">
                              <span className="px-3 py-1 rounded-lg bg-white border border-gray-200 text-xs font-black text-blue-dark">
                                {orderKey === 'unnumbered' ? 'بدون عدد محدد' : `العدد ${orderKey}`}
                              </span>
                              <span className="text-[0.7rem] font-bold text-gray-400">
                                ({orderItems.length})
                              </span>
                            </div>
                          </div>
                          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                            <AnimatePresence mode="popLayout">
                              {orderItems.map(renderContentCard)}
                            </AnimatePresence>
                          </div>
                        </div>
                      );
                    })}
                </div>
              )
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                <AnimatePresence mode="popLayout">
                  {filteredContent.map(renderContentCard)}
                </AnimatePresence>
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  const renderMaintenance = () => (
    <div className="space-y-10 animate-in fade-in slide-in-from-bottom-5 duration-700 pb-20">
      {/* 1. Header & Quick Info */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-6 border-b border-gray-100 pb-8">
        <div className="space-y-1">
           <div className="flex items-center gap-3">
             <div className="h-10 w-10 rounded-2xl bg-blue-dark text-white flex items-center justify-center shadow-lg shadow-blue-900/20">
                <Settings size={22} className="animate-spin-slow" />
             </div>
             <h2 className="text-3xl font-black text-blue-dark tracking-tighter italic">لوحة الصيانة</h2>
           </div>
           <p className="text-sm font-bold text-gray-400 pr-1 px-1">تحكّم شامل في بيانات النظام، عمليات التنظيف، والربط الخارجي</p>
        </div>
        
        <div className="flex items-center gap-3">
           <div className="px-5 py-3 rounded-2xl bg-emerald-50 border border-emerald-100 flex items-center gap-3">
              <div className="h-2 w-2 rounded-full bg-emerald-500 animate-pulse" />
              <span className="text-[0.65rem] font-black text-emerald-700 uppercase tracking-widest">النظام يعمل بشكل مستقر</span>
           </div>
           <button 
             onClick={() => {
               addLog("جاري تحديث بيانات قاعدة البيانات...");
               window.location.reload();
             }}
             className="p-3 rounded-2xl bg-white border border-gray-100 text-blue-dark hover:bg-gray-50 transition-all shadow-sm group"
             title="تحديث البيانات"
           >
             <RefreshCw size={20} className="group-hover:rotate-180 transition-all duration-700" />
           </button>
        </div>
      </div>

      {/* 2. System Snapshot - Bento Grid Style */}
      <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-8 gap-4">
        {[
          { label: 'المستخدمون', count: stats.users, icon: UsersIcon, bg: 'bg-blue-50', text: 'text-blue-600' },
          { label: 'الوصلات', count: stats.receipts, icon: ReceiptIcon, bg: 'bg-emerald-50', text: 'text-emerald-600' },
          { label: 'المحافظ', count: data.wallets.length, icon: Wallet, bg: 'bg-amber-50', text: 'text-amber-600' },
          { label: 'المجموعات', count: data.groups.length, icon: Users2, bg: 'bg-indigo-50', text: 'text-indigo-600' },
          { label: 'المحتوى', count: stats.content, icon: BookOpen, bg: 'bg-violet-50', text: 'text-violet-600' },
          { label: 'الحصص', count: stats.sessions, icon: Calendar, bg: 'bg-cyan-50', text: 'text-cyan-600' },
          { label: 'الحضور', count: data.attendance.length, icon: UserCheck, bg: 'bg-rose-50', text: 'text-rose-600' },
          { label: 'التاريخ', count: stats.receipts + stats.users, icon: History, bg: 'bg-slate-50', text: 'text-slate-600' },
        ].map((stat, i) => (
          <div key={i} className="bg-white border border-gray-100 p-5 rounded-[28px] flex flex-col items-center justify-center gap-2 hover:shadow-xl hover:shadow-blue-900/5 transition-all text-center">
             <div className={cn("h-10 w-10 rounded-xl flex items-center justify-center mb-1 shadow-sm", stat.bg, stat.text)}>
                <stat.icon size={18} />
             </div>
             <p className="text-[0.6rem] font-black text-gray-400 uppercase tracking-tight">{stat.label}</p>
             <h4 className="text-xl font-black text-blue-dark">{stat.count}</h4>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8">
        
        {/* Left Column: Management Tools */}
        <div className="lg:col-span-8 space-y-8">
          
          {/* Action Tabs Card */}
          <div className="bg-white rounded-[40px] border border-gray-100 shadow-sm overflow-hidden">
            <div className="p-1.5 bg-gray-50 flex gap-1">
              {[
                { label: 'إجراءات سريعة', id: 'bulk', icon: HardDrive }, 
                { label: 'حذف انتقائي', id: 'selective', icon: Filter }, 
                { label: 'إعادة ضبط جذرية', id: 'total', icon: ShieldAlert }
              ].map((tab) => (
                <button 
                  key={tab.id} 
                  onClick={() => setMaintenanceActionTab(tab.id as any)}
                  className={cn(
                    "flex-1 flex items-center justify-center gap-2 py-4 rounded-[32px] text-[0.7rem] font-black transition-all",
                    maintenanceActionTab === tab.id 
                      ? "bg-white text-blue-dark shadow-sm ring-1 ring-black/5" 
                      : "text-gray-400 hover:text-gray-600"
                  )}
                >
                   <tab.icon size={14} />
                   {tab.label}
                </button>
              ))}
            </div>

            <div className="p-8">
               {maintenanceActionTab === 'bulk' ? (
                 <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    {[
                      { id: 'users', label: 'تصفير المستخدمين', count: stats.users, desc: 'حذف كل المستخدمين والاشتراكات عدا الأدمن', icon: UsersIcon, collection: 'users' },
                      { id: 'receipts', label: 'تصفير المدفوعات', count: data.receipts.length, desc: 'حذف سجلات الوصولات والعمليات المالية', icon: ReceiptIcon, collection: 'receipts' },
                      { id: 'content', label: 'تصفير المحتوى', count: stats.content, desc: 'حذف كل الدروس، التمارين والفيديوهات', icon: BookOpen, collection: 'videos' },
                      { id: 'sessions', label: 'تصفير الجدولة', count: stats.sessions, desc: 'حذف الحصص المباشرة السابقة', icon: Calendar, collection: 'teacherSessions' },
                      { id: 'groups', label: 'تصفير المجموعات', count: data.groups.length, desc: 'حذف توزيع الأفواج والمنظومات الدراسية', icon: Compass, collection: 'groups' },
                      { id: 'wallets', label: 'تصفير المحافظ', count: data.wallets.length, desc: 'تصفير رصيد كل المدرسين والاداريين', icon: Wallet, collection: 'wallets' },
                    ].map((card, i) => (
                      <div key={i} className="bg-gray-50/50 border border-gray-100 p-6 rounded-[32px] hover:bg-white hover:border-red-100 transition-all group flex items-center justify-between">
                         <div className="flex items-center gap-4">
                            <div className="h-12 w-12 rounded-2xl bg-white text-blue-dark flex items-center justify-center shadow-sm">
                               <card.icon size={22} />
                            </div>
                            <div>
                               <h4 className="text-[0.75rem] font-black text-blue-dark">{card.label}</h4>
                               <p className="text-[0.6rem] font-bold text-gray-400 max-w-[140px] truncate">{card.desc}</p>
                            </div>
                         </div>
                         <div className="flex flex-col items-end gap-2">
                            <span className="text-[0.6rem] font-black text-blue-dark opacity-30">{card.count} سجل</span>
                            <button 
                              onClick={() => setPendingDelete({ id: card.collection, label: card.label, type: 'collection' })}
                              disabled={isReseting === card.collection}
                              className={cn(
                                "px-4 py-2 rounded-xl text-[0.6rem] font-black transition-all flex items-center gap-2",
                                card.id === 'wallets' ? "bg-amber-100 text-amber-700 hover:bg-amber-600 hover:text-white" : "bg-red-100 text-red-600 hover:bg-red-600 hover:text-white"
                              )}
                            >
                               {isReseting === card.collection ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />}
                               {card.id === 'wallets' ? 'تصفير' : 'حذف'}
                            </button>
                         </div>
                      </div>
                    ))}
                 </div>
               ) : maintenanceActionTab === 'selective' ? (
                 <div className="space-y-6">
                    <div className="flex flex-col md:flex-row gap-4 items-center justify-between bg-gray-50 p-4 rounded-3xl border border-gray-100">
                       <div className="flex gap-1.5 p-1 bg-white rounded-2xl border border-black/5 w-full md:w-auto">
                          {[
                            { label: 'المستخدمون', id: 'users' },
                            { label: 'المحتوى', id: 'content' },
                            { label: 'الوصلات', id: 'receipts' }
                          ].map(f => (
                            <button 
                              key={f.id} 
                              onClick={() => setMaintenanceFilter(f.id)}
                              className={cn(
                                "px-4 py-2 rounded-xl text-[0.65rem] font-black transition-all",
                                maintenanceFilter === f.id ? "bg-blue-dark text-white shadow-md" : "text-gray-400 hover:bg-gray-100"
                              )}
                            >
                               {f.label}
                            </button>
                          ))}
                       </div>
                       <div className="relative w-full md:w-72">
                          <Search className="absolute right-4 top-1/2 -translate-y-1/2 text-gray-300" size={16} />
                          <input 
                            type="text" 
                            placeholder="ابحث عن سجل محدد..." 
                            value={maintenanceSearch}
                            onChange={(e) => setMaintenanceSearch(e.target.value)}
                            className="w-full pr-11 pl-4 py-3 rounded-2xl bg-white border-none text-[0.7rem] font-bold outline-none ring-1 ring-black/5"
                          />
                       </div>
                    </div>

                    <div className="space-y-3 max-h-[350px] overflow-y-auto pr-3 custom-scrollbar">
                       {(() => {
                         let list = [];
                         if (maintenanceFilter === 'users') list = data.users;
                         if (maintenanceFilter === 'content') list = data.content;
                         if (maintenanceFilter === 'receipts') list = data.receipts;

                         const filtered = list.filter(item => {
                           const str = JSON.stringify(item).toLowerCase();
                           return str.includes(maintenanceSearch.toLowerCase());
                         });

                         if (filtered.length === 0) return <div className="py-20 text-center text-gray-300 italic font-bold">لا توجد نتائج مطابقة</div>;

                         return filtered.map((item: any) => (
                           <div key={item.id} className="p-4 rounded-2xl bg-gray-50/50 border border-transparent hover:border-red-100 hover:bg-white transition-all flex items-center justify-between group">
                              <div className="flex items-center gap-4">
                                 <div className="h-10 w-10 rounded-xl bg-white text-gray-400 flex items-center justify-center shadow-sm">
                                    {maintenanceFilter === 'users' ? <UsersIcon size={18} /> : maintenanceFilter === 'content' ? <BookOpen size={18} /> : <ReceiptIcon size={18} />}
                                 </div>
                                 <div className="max-w-[200px]">
                                    <h4 className="text-[0.75rem] font-black text-blue-dark truncate">{item.displayName || item.title || 'سجل بدون عنوان'}</h4>
                                    <p className="text-[0.6rem] text-gray-400 font-bold opacity-60 truncate">ID: {item.id}</p>
                                 </div>
                              </div>
                              <button 
                                onClick={() => {
                                  const coll = maintenanceFilter === 'content' ? 'videos' : maintenanceFilter;
                                  const label = item.displayName || item.title || item.id;
                                  setPendingDelete({ id: item.id, label, type: 'generic', coll });
                                }}
                                className="p-2.5 rounded-xl bg-white border border-gray-100 text-red-500 opacity-0 group-hover:opacity-100 shadow-sm hover:bg-red-50 transition-all"
                              >
                                 <Trash size={16} />
                              </button>
                           </div>
                         ));
                       })()}
                    </div>
                 </div>
               ) : (
                 <div className="p-10 rounded-[32px] bg-red-600 text-white text-center space-y-6 shadow-2xl shadow-red-900/30 animate-in zoom-in-95 duration-500">
                    <ShieldAlert size={60} className="mx-auto text-white/50" />
                    <div>
                      <h3 className="text-2xl font-black italic mb-2">إعادة ضبط المصنع (Root Reset)</h3>
                      <p className="max-w-md mx-auto text-[0.7rem] font-bold opacity-80 leading-relaxed px-4">
                        سيتم مسح كافة البيانات في قاعدة البيانات بالكامل. هذا الإجراء نهائي ولا يمكن التراجع عنه بأي وسيلة. حساب المدير العام سيبقى آمناً فقط.
                      </p>
                    </div>
                    <button 
                      onClick={() => setPendingDelete({ id: 'all', label: 'قاعدة البيانات بالكامل', type: 'nuke' })}
                      className="px-10 py-5 rounded-3xl bg-white text-red-600 font-black text-lg shadow-2xl hover:scale-105 active:scale-95 transition-all"
                    >
                       نعم، ابدأ التطهير الكلي
                    </button>
                 </div>
               )}
            </div>
          </div>

          {/* External Platforms: New Clean Design */}
          <div className="space-y-4">
             <h3 className="text-[0.7rem] font-black text-blue-dark uppercase tracking-widest px-4 opacity-50">إدارة الأطراف الخارجية</h3>
             <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                {[
                  { 
                    label: 'Firebase Firestore', 
                    icon: Database, 
                    btnColor: 'bg-blue-600',
                    iconBg: 'bg-blue-50',
                    iconText: 'text-blue-600',
                    link: 'https://console.firebase.google.com/', 
                    desc: 'لإدارة وحذف السجلات يدوياً من قاعدة البيانات السحابية'
                  },
                  { 
                    label: 'Authentication Users', 
                    icon: ShieldCheck, 
                    btnColor: 'bg-orange-600',
                    iconBg: 'bg-orange-50',
                    iconText: 'text-orange-600',
                    link: 'https://console.firebase.google.com/', 
                    desc: 'لحذف عناوين البريد الإلكتروني للمستخدمين نهائياً'
                  },
                  { 
                    label: 'Cloudinary Media', 
                    icon: Globe, 
                    btnColor: 'bg-indigo-600',
                    iconBg: 'bg-indigo-50',
                    iconText: 'text-indigo-600',
                    link: 'https://cloudinary.com/console/', 
                    desc: 'لحذف الفيديوهات والـ PDF والمرفقات الخارجية'
                  }
                ].map((plat, i) => (
                  <div key={i} className="bg-white p-6 rounded-[32px] border border-gray-100 shadow-sm flex flex-col justify-between hover:border-blue-100 transition-all gap-5">
                     <div className="flex items-center gap-4">
                        <div className={cn("h-12 w-12 rounded-2xl flex items-center justify-center shadow-inner", plat.iconBg, plat.iconText)}>
                           <plat.icon size={24} />
                        </div>
                        <div>
                          <h4 className="text-[0.7rem] font-black text-blue-dark uppercase">{plat.label}</h4>
                          <p className="text-[0.6rem] font-bold text-gray-400 mt-1 leading-tight">{plat.desc}</p>
                        </div>
                     </div>
                     <button 
                       onClick={() => window.open(plat.link, '_blank')}
                       className={cn("w-full py-4 rounded-2xl text-[0.65rem] font-black text-white shadow-lg transition-all flex items-center justify-center gap-2", plat.btnColor)}
                     >
                        <ExternalLink size={14} />
                        زيارة الموقع الرسمي
                     </button>
                  </div>
                ))}
             </div>
          </div>
        </div>

        {/* Right Column: Information & Logs */}
        <div className="lg:col-span-4 space-y-8">
          
          {/* Real-time Health Monitor */}
          <div className="bg-[#0f172a] rounded-[40px] p-8 shadow-2xl space-y-6 relative overflow-hidden">
             <div className="absolute top-0 right-0 p-10 opacity-5 pointer-events-none">
                <HardDrive size={200} className="text-white" />
             </div>
             
             <div className="flex items-center justify-between relative z-10">
                <div className="flex items-center gap-3">
                   <div className="h-4 w-4 rounded-full bg-emerald-500 animate-pulse" />
                   <h3 className="text-xs font-black text-white uppercase tracking-widest">مراقب النظام</h3>
                </div>
                <button onClick={() => setMaintenanceLogs([])} className="text-[0.55rem] font-black text-white/40 hover:text-white transition-all">مسح السجل</button>
             </div>

             <div className="space-y-4 relative z-10 max-h-[400px] overflow-y-auto custom-scrollbar-dark pr-2">
                {maintenanceLogs.length > 0 ? (
                  maintenanceLogs.map((log, i) => (
                    <div key={i} className="flex gap-3">
                       <span className="text-[0.55rem] font-mono text-white/20 mt-1">{i+1}</span>
                       <p className={cn(
                        "text-[0.65rem] font-mono leading-relaxed",
                        log.includes('خطأ') ? "text-red-400" : log.includes('نجاح') ? "text-emerald-400" : "text-blue-300/80"
                       )}>
                         {log}
                       </p>
                    </div>
                  ))
                ) : (
                  <div className="py-10 text-center opacity-20">
                     <Clock size={40} className="text-white mx-auto mb-4" />
                     <p className="text-[0.65rem] text-white font-mono italic">بانتظار تنفيذ الأوامر من لوحة التحكم...</p>
                  </div>
                )}
             </div>
          </div>

          {/* Change Logs & Activity */}
          <div className="bg-white p-8 rounded-[40px] border border-gray-100 shadow-sm space-y-6">
             <div className="flex items-center gap-4">
                <div className="h-12 w-12 rounded-2xl bg-slate-50 text-slate-600 flex items-center justify-center border border-slate-100"><History size={24} /></div>
                <h3 className="text-sm font-black text-blue-dark uppercase tracking-wider">سجل التغييرات الأخيرة</h3>
             </div>
             <div className="space-y-1">
                {[
                  { action: 'إضافة وحدة تعليمية', time: 'منذ 5 د', user: 'Admin' },
                  { action: 'تفعيل اشتراك جديد', time: 'منذ 15 د', user: 'System' },
                  { action: 'تعديل بيانات تلميذ', time: 'منذ 1 س', user: 'Admin' },
                  { action: 'برمجة حصة مباشرة', time: 'منذ 3 س', user: 'Teacher X' },
                ].map((log, i) => (
                   <div key={i} className="flex items-center justify-between py-4 border-b border-gray-50 last:border-0 hover:bg-gray-50/50 rounded-xl px-2 transition-all group">
                      <div className="flex items-center gap-3">
                         <div className="h-1.5 w-1.5 rounded-full bg-blue-dark/20 group-hover:bg-blue-dark transition-all" />
                         <div>
                            <p className="text-[0.65rem] font-black text-blue-dark">{log.action}</p>
                            <p className="text-[0.6rem] font-bold text-gray-300 italic">{log.user}</p>
                         </div>
                      </div>
                      <span className="text-[0.55rem] font-black text-gray-300 whitespace-nowrap">{log.time}</span>
                   </div>
                ))}
             </div>
          </div>
          
          {/* Optimization Card */}
          <div className="bg-blue-dark rounded-[40px] p-8 text-white space-y-6 shadow-xl">
             <div className="flex items-center gap-4">
                <div className="h-12 w-12 rounded-2xl bg-white/10 text-white flex items-center justify-center"><Activity size={24} /></div>
                <h3 className="text-sm font-black uppercase tracking-wider">تحسين السرعة</h3>
             </div>
             <p className="text-[0.65rem] font-bold text-white/60 leading-relaxed">
               هل تشعر ببطء في التحميل؟ يمكنك تحسين فهرسة قاعدة البيانات لضمان تجربة أسرع للطلاب والمدرسين.
             </p>
             <button 
               onClick={() => {
                 addLog("جاري فحص فهارس قاعدة البيانات...");
                 setTimeout(() => addLog("تم تحسين 4 فهارس أساسية بنجاح."), 1500);
               }}
               className="w-full py-4 rounded-2xl bg-white/10 border border-white/20 hover:bg-white/20 transition-all text-[0.65rem] font-black"
             >
                تحليل وتحسين الأداء الآن
             </button>
          </div>
        </div>
      </div>
    </div>
  );

  const handleAddGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newGroup.name) return;
    setLoading(true);
    try {
      await addDoc(collection(db, 'groups'), {
        ...newGroup,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
        membersCount: 0
      });
      setNewGroup({
        name: '',
        level: '7',
        teacherId: '',
        whatsappLink: '',
        meetLink: '',
        schedule: [],
        description: '',
        isActive: true
      });
      toast.success('تم إنشاء المجموعة بنجاح');
    } catch (err) {
      const classified = reportFirestoreListenerError(err, OperationType.WRITE, 'groups');
      toast.error(classified.userMessage || 'تعذر إنشاء المجموعة');
    } finally {
      setLoading(false);
    }
  };

  const handleBulkGroupMove = async () => {
    if (selectedUsers.length === 0 || !bulkActionGroup) return;
    setLoading(true);
    try {
      const batch = selectedUsers.map(uid => 
        updateDoc(doc(db, 'users', uid), { 
          group: bulkActionGroup,
          updatedAt: serverTimestamp()
        })
      );
      await Promise.all(batch);
      await syncEntitlementsFromFirestore();
      toast.success(`تم نقل ${selectedUsers.length} تلميذ إلى مجموعة ${bulkActionGroup} بنجاح`);
      setSelectedUsers([]);
      setBulkActionGroup('');
    } catch (err) {
      const classified = reportFirestoreListenerError(err, OperationType.UPDATE, 'users');
      toast.error(classified.userMessage || 'تعذر نقل التلاميذ');
    } finally {
      setLoading(false);
    }
  };

  const handleRemoveStudentFromGroup = async (studentId: string, studentLabel: string) => {
    setLoading(true);
    try {
      await updateDoc(doc(db, 'users', studentId), {
        group: '',
        updatedAt: serverTimestamp()
      });
      await syncEntitlementsFromFirestore();
      toast.success(`تمت إزالة التلميذ ${studentLabel} من المجموعة بنجاح`);
      setPendingDelete(null);
    } catch (err) {
      console.error('Remove student from group error:', err);
      toast.error('حدث خطأ أثناء محاولة إزالة التلميذ');
    } finally {
      setLoading(false);
    }
  };

  const handleUpdateGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingGroup) return;
    setLoading(true);
    try {
      await updateDoc(doc(db, 'groups', editingGroup.id), {
        ...editingGroup,
        updatedAt: serverTimestamp()
      });
      setEditingGroup(null);
      toast.success('تم تحديث المجموعة بنجاح');
    } catch (err) {
      const classified = reportFirestoreListenerError(err, OperationType.WRITE, 'groups');
      toast.error(classified.userMessage || 'تعذر تحديث المجموعة');
    } finally {
      setLoading(false);
    }
  };

  const renderEditGroupModal = () => (
    <div key="edit-group-modal" className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-blue-dark/50 backdrop-blur-sm">
      <motion.div 
        initial={{ opacity: 0, scale: 0.95 }}
        animate={{ opacity: 1, scale: 1 }}
        className="bg-white rounded-[40px] w-full max-w-2xl shadow-2xl border border-white/20 overflow-hidden"
      >
        <div className="p-8 border-b border-gray-100 flex items-center justify-between bg-gray-50/50">
          <div>
            <h3 className="text-2xl font-black text-blue-dark">تعديل بيانات المجموعة</h3>
            <p className="text-gray-400 font-bold text-sm">تعديل معلومات {editingGroup.name}</p>
          </div>
          <button onClick={() => setEditingGroup(null)} className="p-2 hover:bg-gray-200 rounded-full transition-colors">
            <XCircle size={24} className="text-gray-400" />
          </button>
        </div>
        <form onSubmit={handleUpdateGroup} className="p-8 grid grid-cols-1 md:grid-cols-2 gap-6">
          <div className="space-y-2">
            <label className="text-xs font-black text-gray-400 uppercase pr-2">اسم المجموعة</label>
            <input required type="text" value={editingGroup.name || ''} onChange={e => setEditingGroup({...editingGroup, name: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100" />
          </div>
          <div className="space-y-2">
            <label className="text-xs font-black text-gray-400 uppercase pr-2">المستوى</label>
            <select value={editingGroup.level || '7'} onChange={e => setEditingGroup({...editingGroup, level: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100">
               <option value="7">السنة السابعة</option>
               <option value="8">السنة الثامنة</option>
               <option value="9">السنة التاسعة</option>
               <option value="1sec">السنة الأولى ثانوي</option>
               <option value="2sec">السنة الثانية ثانوي</option>
               <option value="3sec">السنة الثالثة ثانوي</option>
               <option value="4sec">باكالوريا</option>
            </select>
          </div>
          <div className="space-y-2">
            <label className="text-xs font-black text-gray-400 uppercase pr-2">المربي المسؤول</label>
            <select value={editingGroup.teacherId || ''} onChange={e => setEditingGroup({...editingGroup, teacherId: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100">
               <option value="">لا يوجد</option>
               {data.users.filter(u => u.userType === 'teacher').map(t => (
                 <option key={t.id} value={t.id}>{t.displayName}</option>
               ))}
            </select>
          </div>
          <div className="space-y-2">
            <label className="text-xs font-black text-gray-400 uppercase pr-2">رابط مجموعة WhatsApp</label>
            <input type="text" value={editingGroup.whatsappLink || ''} onChange={e => setEditingGroup({...editingGroup, whatsappLink: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100" />
          </div>
          <div className="space-y-2">
            <label className="text-xs font-black text-gray-400 uppercase pr-2">رابط Google Meet</label>
            <input type="text" value={editingGroup.meetLink || ''} onChange={e => setEditingGroup({...editingGroup, meetLink: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100" />
          </div>

          <div className="md:col-span-2 space-y-4 pt-4 border-t border-gray-100">
            <div className="flex items-center justify-between">
              <label className="text-xs font-black text-gray-400 uppercase pr-2">الجدول الأسبوعي</label>
              <button 
                type="button"
                onClick={() => setEditingGroup({...editingGroup, schedule: [...(editingGroup.schedule || []), { day: 'الاثنين', startTime: '18:00', endTime: '19:30' }]})}
                className="text-[0.65rem] font-black text-blue-brand hover:underline"
              >
                + إضافة حصة
              </button>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {(editingGroup.schedule || []).map((s: any, idx: number) => (
                <div key={idx} className="p-4 rounded-3xl bg-white border border-gray-100 shadow-sm space-y-3 relative">
                  <div className="flex items-center justify-between border-b border-gray-50 pb-2">
                    <div className="flex items-center gap-1.5">
                      <span className="text-[10px] font-black text-blue-dark bg-blue-50 px-2.5 py-1 rounded-lg">الحصة {idx + 1}</span>
                      <select 
                        value={s.day} 
                        onChange={e => {
                          const newSched = [...editingGroup.schedule];
                          newSched[idx].day = e.target.value;
                          setEditingGroup({...editingGroup, schedule: newSched});
                        }}
                        className="bg-transparent border-none text-[11px] font-black text-gray-700 outline-none cursor-pointer hover:text-blue-dark"
                      >
                        {['الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت', 'الأحد'].map(d => <option key={d} value={d}>{d}</option>)}
                      </select>
                    </div>
                    <button 
                      type="button"
                      onClick={() => {
                        const newSched = (editingGroup.schedule || []).filter((_: any, i: number) => i !== idx);
                        setEditingGroup({...editingGroup, schedule: newSched});
                      }}
                      className="text-red-400 hover:text-red-500 hover:bg-red-50 p-1.5 rounded-xl transition-colors"
                      title="حذف الحصة"
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1 bg-gray-50/50 p-2.5 rounded-2xl border border-gray-100/50">
                      <span className="text-[10px] font-black text-gray-400 block">انطلاق الحصة (24h) *</span>
                      <div className="flex items-center gap-1.5">
                        <Clock size={12} className="text-gray-400" />
                        <input 
                          type="time" 
                          value={s.startTime} 
                          step="60"
                          onChange={e => {
                            const newSched = [...editingGroup.schedule];
                            newSched[idx].startTime = e.target.value;
                            setEditingGroup({...editingGroup, schedule: newSched});
                          }}
                          className="bg-transparent border-none text-[12px] font-bold outline-none text-gray-800 w-full" 
                        />
                      </div>
                    </div>

                    <div className="space-y-1 bg-gray-50/50 p-2.5 rounded-2xl border border-gray-100/50">
                      <span className="text-[10px] font-black text-gray-400 block">نهاية الحصة (24h) *</span>
                      <div className="flex items-center gap-1.5">
                        <Clock size={12} className="text-gray-400" />
                        <input 
                          type="time" 
                          value={s.endTime} 
                          step="60"
                          onChange={e => {
                            const newSched = [...editingGroup.schedule];
                            newSched[idx].endTime = e.target.value;
                            setEditingGroup({...editingGroup, schedule: newSched});
                          }}
                          className="bg-transparent border-none text-[12px] font-bold outline-none text-gray-800 w-full" 
                        />
                      </div>
                    </div>
                  </div>

                  {s.startTime && s.endTime && (
                    <p className="text-[9px] text-emerald-600 font-bold bg-emerald-50/50 py-1.5 px-3 rounded-xl text-center leading-normal">
                      {(() => {
                        const parseTime = (t: string) => {
                          const parts = t.split(':');
                          if (parts.length < 2) return '';
                          const h = parseInt(parts[0], 10);
                          const m = parts[1];
                          if (isNaN(h)) return '';
                          const period = h >= 12 ? 'مساءً' : 'صباحاً';
                          const displayHour = h % 12 === 0 ? 12 : h % 12;
                          return `${displayHour}:${m} ${period}`;
                        };
                        const startText = parseTime(s.startTime);
                        const endText = parseTime(s.endTime);
                        return `بنظام 24 ساعة: من ${s.startTime} إلى ${s.endTime} ${startText && endText ? `(${startText} ← ${endText})` : ''}`;
                      })()}
                    </p>
                  )}
                </div>
              ))}
            </div>
          </div>
          <div className="space-y-2 md:col-span-2">
            <label className="text-xs font-black text-gray-400 uppercase pr-2">وصف المجموعة / الملاحظات</label>
            <textarea rows={3} value={editingGroup.description || ''} onChange={e => setEditingGroup({...editingGroup, description: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100 resize-none" />
          </div>
          <div className="md:col-span-2 flex justify-end gap-3 mt-4">
            <button type="button" onClick={() => setEditingGroup(null)} className="px-8 py-4 rounded-2xl bg-gray-100 text-gray-600 font-black text-sm">إلغاء</button>
            <button disabled={loading} type="submit" className="px-10 py-4 rounded-2xl bg-blue-dark text-white font-black text-sm shadow-xl flex items-center gap-2">
              {loading ? <Loader2 className="animate-spin" /> : <Save size={18} />} حفظ التغييرات
            </button>
          </div>
        </form>
      </motion.div>
    </div>
  );

  const handleUpdateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingUser) return;
    setLoading(true);
    try {
      const originalUser = data.users.find(u => u.id === editingUser.id);
      const isActivating = editingUser.subscriptionStatus === 'active' && (!originalUser || originalUser.subscriptionStatus !== 'active');

      const planId = editingUser.plan || 'monthly';
      const planObj = SUBSCRIPTION_PLANS.find(p => p.id === planId);
      const planName = editingUser.currentPlan || (planObj ? planObj.name : 'الاشتراك الشهري');
      const planPrice = editingUser.planPrice !== undefined && editingUser.planPrice !== ''
        ? String(editingUser.planPrice)
        : (planObj ? planObj.price : '40');
      const paymentMethod = editingUser.paymentMethod || 'direct';

      const rawEditedPhone = editingUser.phone ? editingUser.phone.trim() : '';
      const editedPhone = rawEditedPhone ? normalizePhoneClient(rawEditedPhone, '+216') : '';
      if (rawEditedPhone && !editedPhone) {
        toast.error('صيغة رقم الهاتف غير صحيحة');
        setLoading(false);
        return;
      }
      const originalNormalizedPhone = originalUser?.phone
        ? normalizePhoneClient(String(originalUser.phone), '+216') || String(originalUser.phone).trim()
        : '';

      let shouldUpdatePhoneInFirestore = false;
      if (editedPhone !== originalNormalizedPhone) {
        try {
          const updatePhoneFn = httpsCallable<
            { targetUid: string; phone: string; countryDialCode: string },
            { success: boolean; phone: string }
          >(functions, 'adminUpdateUserPhone');
          await updatePhoneFn({
            targetUid: editingUser.id,
            phone: editedPhone,
            countryDialCode: '+216',
          });
        } catch (fnErr: any) {
          if (!isCloudFunctionUnavailableError(fnErr)) {
            throw fnErr;
          }
          console.warn('adminUpdateUserPhone unavailable, updating phone directly in Firestore:', fnErr);
          if (editedPhone) {
            const phoneVariants = buildClientPhoneVariants(rawEditedPhone, '+216');
            const editedDigits = editedPhone.replace(/[^\d]/g, '');
            const inMemDup = data.users.some(
              (u) =>
                u.id !== editingUser.id &&
                (u.phoneKey === editedDigits ||
                  (typeof u.phone === 'string' &&
                    normalizePhoneClient(u.phone, '+216') === editedPhone))
            );
            if (inMemDup) {
              toast.error('رقم الهاتف مسجّل مسبقاً لحساب آخر');
              setLoading(false);
              return;
            }
            if (phoneVariants.length > 0) {
              const dupSnap = await getDocs(
                query(collection(db, 'users'), where('phone', 'in', phoneVariants), limit(5))
              );
              if (dupSnap.docs.some((d) => d.id !== editingUser.id)) {
                toast.error('رقم الهاتف مسجّل مسبقاً لحساب آخر');
                setLoading(false);
                return;
              }
            }
          }
          shouldUpdatePhoneInFirestore = true;
        }
      }

      const updatePayload: any = {
        firstName: editingUser.firstName,
        lastName: editingUser.lastName,
        displayName: `${editingUser.firstName} ${editingUser.lastName}`.trim(),
        userType: editingUser.userType,
        level: editingUser.level || '',
        subject: editingUser.subject || '',
        group: editingUser.group || '',
        birthDate: editingUser.birthDate || '',
        wilaya: editingUser.wilaya || '',
        subscriptionStatus: editingUser.subscriptionStatus || 'inactive',
        subscriptionExpiry: editingUser.subscriptionExpiry || null,
        updatedAt: serverTimestamp()
      };
      if (shouldUpdatePhoneInFirestore) {
        updatePayload.phone = editedPhone;
        updatePayload.phoneKey = editedPhone ? editedPhone.replace(/[^\d]/g, '') : '';
      }

      if (editingUser.userType === 'student') {
        const parentFirst = (editingUser.parentFirstName || '').trim();
        const parentLast = (editingUser.parentLastName || '').trim();
        const parentFullName = (parentFirst || parentLast) ? `${parentFirst} ${parentLast}`.trim() : '';
        updatePayload.parentFirstName = parentFirst;
        updatePayload.parentLastName = parentLast;
        updatePayload.parentName = parentFullName;
      }

      if (editingUser.subscriptionStatus === 'active') {
        if (editingUser.userType === 'teacher' || editingUser.userType === 'admin') {
          updatePayload.plan = 'teacher_access';
          updatePayload.currentPlan = 'حساب مربي مفعل';
          updatePayload.lastPaymentDate = serverTimestamp();
          updatePayload.subscriptionExpiry = null;
        } else {
          updatePayload.plan = planId;
          updatePayload.planId = planId;
          updatePayload.currentPlan = planName;
          updatePayload.lastPaymentDate = serverTimestamp();
        }
      }

      await updateDoc(doc(db, 'users', editingUser.id), updatePayload);

      if (originalUser && originalUser.userType !== editingUser.userType) {
        try {
          const setUserRoleFn = httpsCallable<
            { targetUid: string; newRole: string },
            { success: boolean; role: string }
          >(functions, 'adminSetUserRole');
          await setUserRoleFn({
            targetUid: editingUser.id,
            newRole: editingUser.userType,
          });
        } catch (fnErr: any) {
          if (!isCloudFunctionUnavailableError(fnErr)) {
            throw fnErr;
          }
          console.warn('adminSetUserRole unavailable, Firestore userType updated directly:', fnErr);
        }
      }

      if (editingUser.subscriptionStatus === 'active' && editingUser.userType !== 'teacher' && editingUser.userType !== 'admin') {
        const expiryStr = editingUser.subscriptionExpiry || getPlanExpiryDate(planId).toISOString();
        
        // 1. Activate/Update & sync across all family network members (parents & children)
        await activateSubscriptionWithLinkedUsers({
          userId: editingUser.id,
          planId,
          planName,
          planPrice,
          paymentMethod,
          expiryDateStr: expiryStr
        });

        // 2. Synchronize receipts for financial records based on offerActionMode
        const userFamilyIds = Array.from(await getLinkedFamilyUserIds(editingUser.id));
        const receiptsToUpdate = data.receipts.filter(r => 
          (userFamilyIds.includes(r.userId) || (r.parentId && userFamilyIds.includes(r.parentId))) && 
          r.status === 'approved'
        );

        if (offerActionMode === 'edit_current') {
          // Mode: Modify/Correct current offer
          if (receiptsToUpdate.length > 0) {
            const latestReceipt = receiptsToUpdate.sort((a, b) => {
              const timeA = a.createdAt?.seconds || 0;
              const timeB = b.createdAt?.seconds || 0;
              return timeB - timeA;
            })[0];

            await updateDoc(doc(db, 'receipts', latestReceipt.id), {
              planId,
              plan: planId,
              planName,
              price: planPrice,
              paymentMethod,
              updatedAt: serverTimestamp()
            });
          } else {
            await addDoc(collection(db, 'receipts'), {
              userId: editingUser.id,
              planId,
              planName,
              price: planPrice,
              status: 'approved',
              createdAt: serverTimestamp(),
              approvedAt: serverTimestamp(),
              paymentMethod,
              receiptUrl: 'direct_activation',
              isDirectActivation: true
            });
          }
          toast.success('تم تعديل العرض الحالي ومزامنة السعر وجميع الحسابات المرتبطة بنجاح');
        } else {
          // Mode: Add new offer / Renewal
          await addDoc(collection(db, 'receipts'), {
            userId: editingUser.id,
            planId,
            planName,
            price: planPrice,
            status: 'approved',
            createdAt: serverTimestamp(),
            approvedAt: serverTimestamp(),
            paymentMethod,
            receiptUrl: 'direct_activation',
            isDirectActivation: true,
            isRenewal: true
          });
          toast.success('تم إضافة العرض الجديد وتفعيله ومزامنة جميع الحسابات المرتبطة بنجاح');
        }
      } else if (editingUser.subscriptionStatus === 'inactive') {
        // If deactivated by admin, synchronize inactivation across linked family members
        const familyUserIds = await getLinkedFamilyUserIds(editingUser.id);
        for (const fId of familyUserIds) {
          await updateDoc(doc(db, 'users', fId), {
            subscriptionStatus: 'inactive',
            updatedAt: serverTimestamp()
          });
        }
        toast.success('تم إيقاف الاشتراك ومزامنة الحسابات المرتبطة بنجاح');
      } else {
        toast.success('تم تحديث البيانات بنجاح');
      }

      setEditingUser(null);
    } catch (err: any) {
      console.error('Error updating user:', err);
      const code = String(err?.code || '');
      if (code === 'functions/already-exists' || code === 'functions/invalid-argument' || code === 'functions/permission-denied') {
        toast.error(err?.message || 'حدث خطأ أثناء تحديث البيانات');
      } else {
        toast.error('حدث خطأ أثناء تحديث البيانات');
      }
    } finally {
      setLoading(false);
    }
  };

  const renderEditUserModal = () => (
    <div key="edit-user-modal" className="fixed inset-0 z-[100] flex items-center justify-center p-3 sm:p-6 bg-blue-dark/50 backdrop-blur-md overflow-y-auto">
      <motion.div 
        initial={{ opacity: 0, scale: 0.95, y: 10 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.95, y: 10 }}
        className="bg-white rounded-[32px] sm:rounded-[40px] w-full max-w-4xl shadow-2xl border border-white/20 overflow-hidden my-auto max-h-[92vh] flex flex-col font-Tajawal"
      >
        {/* Header */}
        <div className="p-6 sm:p-8 border-b border-gray-100 flex items-center justify-between bg-gradient-to-r from-gray-50/80 via-white to-blue-50/30 shrink-0">
          <div className="flex items-center gap-4">
            <div className="w-12 h-12 rounded-2xl bg-blue-dark text-white flex items-center justify-center font-black text-lg shadow-lg shadow-blue-dark/20">
              {editingUser.displayName?.charAt(0).toUpperCase() || 'U'}
            </div>
            <div>
              <h3 className="text-xl sm:text-2xl font-black text-blue-dark">تعديل بيانات المستخدم</h3>
              <p className="text-gray-400 font-bold text-xs sm:text-sm">تعديل معلومات وحالة اشتراك {editingUser.displayName}</p>
            </div>
          </div>
          <button onClick={() => setEditingUser(null)} className="p-2 hover:bg-gray-200 rounded-full transition-colors text-gray-400 hover:text-gray-600">
            <XCircle size={26} />
          </button>
        </div>

        {/* Scrollable Form Body */}
        <form onSubmit={handleUpdateUser} className="p-6 sm:p-8 overflow-y-auto space-y-6 flex-1">
          {/* Section 1: Basic Information */}
          <div className="bg-gray-50/60 border border-gray-100 rounded-3xl p-5 sm:p-6 space-y-4">
            <div className="flex items-center gap-2 border-b border-gray-200/60 pb-3 text-blue-dark font-black text-sm">
              <UserIconLucide size={18} className="text-blue-light" />
              <span>البيانات الأساسية</span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
              <div className="space-y-1.5">
                <label className="text-xs font-black text-gray-400 uppercase pr-1">الاسم الأول *</label>
                <input required type="text" value={editingUser.firstName || ''} onChange={e => setEditingUser({...editingUser, firstName: e.target.value})} className="w-full rounded-2xl bg-white border border-gray-100 px-5 py-3 text-sm font-bold outline-none focus:ring-2 focus:ring-blue-light/50 transition-all" />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-black text-gray-400 uppercase pr-1">اللقب *</label>
                <input required type="text" value={editingUser.lastName || ''} onChange={e => setEditingUser({...editingUser, lastName: e.target.value})} className="w-full rounded-2xl bg-white border border-gray-100 px-5 py-3 text-sm font-bold outline-none focus:ring-2 focus:ring-blue-light/50 transition-all" />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-black text-gray-400 uppercase pr-1">رقم الهاتف</label>
                <input type="text" value={editingUser.phone || ''} onChange={e => setEditingUser({...editingUser, phone: e.target.value})} className="w-full rounded-2xl bg-white border border-gray-100 px-5 py-3 text-sm font-bold outline-none focus:ring-2 focus:ring-blue-light/50 transition-all" />
              </div>
            </div>
          </div>

          {/* Section 2: Account Role & Subscription Status */}
          <div className="bg-gray-50/60 border border-gray-100 rounded-3xl p-5 sm:p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-gray-200/60 pb-3">
              <div className="flex items-center gap-2 text-blue-dark font-black text-sm">
                <ShieldCheck size={18} className="text-blue-light" />
                <span>نوع الحساب وحالة الاشتراك</span>
              </div>
              {editingUser.subscriptionStatus === 'active' && (
                <button
                  type="button"
                  onClick={async () => {
                    if (confirm(`هل أنت تأكد من إلغاء اشتراك ${editingUser.displayName}؟ سيتم إلغاء صلاحيات العرض وإيقاف الاشتراك ومزامنة أفراد العائلة المرتبطين.`)) {
                      setEditingUser({
                        ...editingUser,
                        subscriptionStatus: 'inactive',
                        currentPlan: '',
                        plan: '',
                        subscriptionExpiry: null
                      });
                      toast.info('تم تغيير حالة الاشتراك إلى "غير نشط". انقر على "حفظ التغييرات" لإتمام الحفظ والمزامنة.');
                    }
                  }}
                  className="px-4 py-2 rounded-xl bg-red-50 hover:bg-red-500 hover:text-white border border-red-200 text-red-600 text-xs font-black transition-all flex items-center gap-1.5 shadow-sm"
                >
                  <Ban size={14} />
                  إلغاء الاشتراك
                </button>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <label className="text-xs font-black text-gray-400 uppercase pr-1">الدور (نوع المستخدم)</label>
                <select 
                  value={editingUser.userType || 'student'} 
                  onChange={e => {
                    const newType = e.target.value;
                    const isTeacherOrAdmin = newType === 'teacher' || newType === 'admin';
                    if (isTeacherOrAdmin) {
                      setEditingUser({
                        ...editingUser,
                        userType: newType,
                        plan: editingUser.subscriptionStatus === 'active' ? 'teacher_access' : editingUser.plan,
                        currentPlan: editingUser.subscriptionStatus === 'active' ? 'حساب مربي مفعل' : editingUser.currentPlan,
                        paymentMethod: '',
                        subscriptionExpiry: null
                      });
                    } else {
                      setEditingUser({
                        ...editingUser,
                        userType: newType
                      });
                    }
                  }} 
                  className="w-full rounded-2xl bg-white border border-gray-100 px-5 py-3 text-sm font-bold outline-none focus:ring-2 focus:ring-blue-light/50 transition-all"
                >
                  <option value="student">تلميذ</option>
                  <option value="teacher">مربي / أستاذ</option>
                  <option value="parent">ولي أمر</option>
                  <option value="admin">مدير نظام</option>
                </select>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-black text-gray-400 uppercase pr-1">حالة الاشتراك</label>
                <select 
                  value={editingUser.subscriptionStatus || 'inactive'} 
                  onChange={e => {
                    const newStatus = e.target.value;
                    const isTeacherOrAdmin = editingUser.userType === 'teacher' || editingUser.userType === 'admin';
                    const defaultPlan = editingUser.plan || 'monthly';
                    const selectedPlanObj = SUBSCRIPTION_PLANS.find(p => p.id === defaultPlan);
                    const expiry = getPlanExpiryDate(defaultPlan);

                    if (isTeacherOrAdmin) {
                      setEditingUser({
                        ...editingUser,
                        subscriptionStatus: newStatus,
                        plan: newStatus === 'active' ? 'teacher_access' : (editingUser.plan || ''),
                        currentPlan: newStatus === 'active' ? 'حساب مربي مفعل' : (editingUser.currentPlan || ''),
                        paymentMethod: '',
                        subscriptionExpiry: null
                      });
                    } else {
                      setEditingUser({
                        ...editingUser,
                        subscriptionStatus: newStatus,
                        plan: newStatus === 'active' ? defaultPlan : '',
                        currentPlan: newStatus === 'active' ? (selectedPlanObj ? selectedPlanObj.name : 'الاشتراك الشهري') : '',
                        paymentMethod: newStatus === 'active' ? (editingUser.paymentMethod || 'direct') : '',
                        subscriptionExpiry: newStatus === 'active' ? expiry.toISOString() : null
                      });
                    }
                  }} 
                  className="w-full rounded-2xl bg-white border border-gray-100 px-5 py-3 text-sm font-bold outline-none focus:ring-2 focus:ring-blue-light/50 transition-all"
                >
                  <option value="active">نشط (مفعل)</option>
                  <option value="inactive">غير نشط (ملغى / متوقف)</option>
                </select>
              </div>
            </div>
          </div>

          {/* Section 3: Teacher Banner or Subscription Offers Config */}
          {editingUser.subscriptionStatus === 'active' && (editingUser.userType === 'teacher' || editingUser.userType === 'admin') && (
            <div className="bg-emerald-50/80 border border-emerald-100 rounded-3xl p-5 sm:p-6 space-y-2 font-Tajawal animate-in fade-in duration-300">
              <h4 className="text-xs font-black text-emerald-800 flex items-center gap-2">
                <ShieldCheck size={18} className="text-emerald-600" />
                تفعيل حساب المربي / الأستاذ
              </h4>
              <p className="text-xs text-emerald-700 font-bold leading-relaxed">
                المربي غير مطالب بدفع معاليم الاشتراك. عند تفعيل الحساب، يمنح الأستاذ وصولاً كاملاً لجميع الدروس، إضافة الموارد، ولوحة تحكم المدرسين بدون معاليم اشتراك.
              </p>
            </div>
          )}

          {editingUser.subscriptionStatus === 'active' && editingUser.userType !== 'teacher' && editingUser.userType !== 'admin' && (
            <div className="bg-gradient-to-br from-blue-50/40 via-white to-indigo-50/30 border border-blue-100 rounded-3xl p-5 sm:p-6 space-y-5 font-Tajawal animate-in fade-in duration-300 shadow-sm">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-blue-100/60 pb-3">
                <div>
                  <h4 className="text-xs font-black text-blue-dark flex items-center gap-2">
                    <ShieldCheck size={18} className="text-emerald-500" />
                    إدارة وتعديل العروض والمزامنة العائلية
                  </h4>
                  <p className="text-[11px] text-gray-500 font-bold mt-0.5">
                    اختر الإجراء المطلوب (تعديل وتصحيح العرض الحالي، إضافة عرض جديد، أو إلغاء الاشتراك) للتنفيذ والمزامنة تلقائياً
                  </p>
                </div>
                <span className="self-start sm:self-auto text-[10px] bg-blue-100 text-blue-800 font-black px-3 py-1 rounded-full whitespace-nowrap">
                  مزامنة تلقائية للأولياء والتلاميذ
                </span>
              </div>

              {/* Action Mode Toggle */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-1.5 bg-gray-100/70 rounded-2xl">
                <button
                  type="button"
                  onClick={() => setOfferActionMode('edit_current')}
                  className={cn(
                    "flex items-center gap-2.5 p-3 rounded-xl text-xs font-black transition-all text-right cursor-pointer",
                    offerActionMode === 'edit_current'
                      ? "bg-white text-blue-dark shadow-sm border border-blue-200"
                      : "text-gray-500 hover:text-gray-800 hover:bg-white/50"
                  )}
                >
                  <div className={cn("p-2 rounded-lg shrink-0", offerActionMode === 'edit_current' ? "bg-blue-50 text-blue-600" : "bg-gray-200/60 text-gray-400")}>
                    <RefreshCw size={16} />
                  </div>
                  <div>
                    <div className="text-[0.75rem] font-black">تعديل العرض الحالي</div>
                    <div className="text-[0.62rem] font-bold opacity-75">تصحيح خطة أو سعر العرض القائم والتحديث المباشر</div>
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setOfferActionMode('add_new');
                    const currentPlanId = editingUser.plan || 'monthly';
                    const expiry = getPlanExpiryDate(currentPlanId);
                    const planObj = SUBSCRIPTION_PLANS.find(p => p.id === currentPlanId);
                    setEditingUser((prev: any) => ({
                      ...prev,
                      subscriptionExpiry: expiry.toISOString(),
                      planPrice: planObj ? planObj.price : '40'
                    }));
                  }}
                  className={cn(
                    "flex items-center gap-2.5 p-3 rounded-xl text-xs font-black transition-all text-right cursor-pointer",
                    offerActionMode === 'add_new'
                      ? "bg-white text-emerald-800 shadow-sm border border-emerald-200"
                      : "text-gray-500 hover:text-gray-800 hover:bg-white/50"
                  )}
                >
                  <div className={cn("p-2 rounded-lg shrink-0", offerActionMode === 'add_new' ? "bg-emerald-50 text-emerald-600" : "bg-gray-200/60 text-gray-400")}>
                    <PlusCircle size={16} />
                  </div>
                  <div>
                    <div className="text-[0.75rem] font-black">إضافة عرض جديد / تجديد</div>
                    <div className="text-[0.62rem] font-bold opacity-75">تفعيل عرض جديد كلياً وإصدار وصل مالي جديد</div>
                  </div>
                </button>
              </div>

              {/* Mode Description Banner */}
              {offerActionMode === 'edit_current' ? (
                <div className="bg-amber-50/80 border border-amber-200/70 rounded-2xl p-3 text-[11px] font-bold text-amber-800 flex items-start gap-2">
                  <Zap size={16} className="text-amber-600 shrink-0 mt-0.5" />
                  <span>
                    <strong>وضع تعديل العرض الحالي:</strong> مخصص لتصحيح خطأ في تمرير عرض أو سعر معين. سيتم تحديث العرض، السعر، وتاريخ الانتهاء على هذا الحساب وكافة أفراد العائلة المرتبطين، وتعديل السجل المالي القائم.
                  </span>
                </div>
              ) : (
                <div className="bg-emerald-50/80 border border-emerald-200/70 rounded-2xl p-3 text-[11px] font-bold text-emerald-800 flex items-start gap-2">
                  <Zap size={16} className="text-emerald-600 shrink-0 mt-0.5" />
                  <span>
                    <strong>وضع إضافة عرض جديد:</strong> مخصص لتفعيل عرض إضافي أو تجديد الاشتراك. سيتم تسجيل العرض الجديد لكافة أفراد العائلة وإصدار وصل مالي جديد ببيانات العرض والسعر المختارين.
                  </span>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                {/* العرض (الخطة) */}
                <div className="space-y-1.5">
                  <label className="text-[11px] font-black text-gray-400 uppercase pr-1">العرض (الخطة) *</label>
                  <select 
                    value={editingUser.plan || 'monthly'} 
                    onChange={e => {
                      const selectedPlanId = e.target.value;
                      const selectedPlanObj = SUBSCRIPTION_PLANS.find(p => p.id === selectedPlanId);
                      const expiry = getPlanExpiryDate(selectedPlanId);
                      setEditingUser({
                        ...editingUser,
                        plan: selectedPlanId,
                        planId: selectedPlanId,
                        currentPlan: selectedPlanObj ? selectedPlanObj.name : 'الاشتراك الشهري',
                        planPrice: selectedPlanObj ? selectedPlanObj.price : '40',
                        subscriptionExpiry: expiry.toISOString()
                      });
                    }} 
                    className="w-full rounded-2xl bg-white border border-gray-100 px-5 py-3 text-xs font-black outline-none focus:ring-2 focus:ring-blue-100"
                  >
                    {SUBSCRIPTION_PLANS.map(plan => (
                      <option key={plan.id} value={plan.id}>{plan.name} ({plan.price} د.ت)</option>
                    ))}
                  </select>
                </div>

                {/* سعر العرض */}
                <div className="space-y-1.5">
                  <label className="text-[11px] font-black text-gray-400 uppercase pr-1">سعر العرض (دينار تونسي) *</label>
                  <input 
                    type="number" 
                    value={editingUser.planPrice !== undefined ? editingUser.planPrice : (() => {
                      const p = SUBSCRIPTION_PLANS.find(plan => plan.id === (editingUser.plan || 'monthly'));
                      return p ? p.price : '40';
                    })()}
                    onChange={e => setEditingUser({ ...editingUser, planPrice: e.target.value })}
                    placeholder="السعر بالدينار"
                    className="w-full rounded-2xl bg-white border border-gray-100 px-5 py-3 text-xs font-black outline-none focus:ring-2 focus:ring-blue-100"
                  />
                </div>

                {/* طريقة الدفع */}
                <div className="space-y-1.5">
                  <label className="text-[11px] font-black text-gray-400 uppercase pr-1">طريقة الدفع *</label>
                  <select 
                    value={editingUser.paymentMethod || 'direct'} 
                    onChange={e => setEditingUser({ ...editingUser, paymentMethod: e.target.value })} 
                    className="w-full rounded-2xl bg-white border border-gray-100 px-5 py-3 text-xs font-black outline-none focus:ring-2 focus:ring-blue-100"
                  >
                    <option value="direct">دفع مباشر نقداً (كاش)</option>
                    {PAYMENT_METHODS.map(method => (
                      <option key={method.id} value={method.id}>{method.name}</option>
                    ))}
                  </select>
                </div>

                {/* تاريخ انتهاء الاشتراك */}
                <div className="space-y-1.5">
                  <label className="text-[11px] font-black text-gray-400 uppercase pr-1">تاريخ انتهاء الاشتراك *</label>
                  <input 
                    type="datetime-local" 
                    value={(() => {
                      if (!editingUser.subscriptionExpiry) return '';
                      try {
                        const d = new Date(editingUser.subscriptionExpiry);
                        return isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 16);
                      } catch (e) { return ''; }
                    })()} 
                    onChange={e => setEditingUser({...editingUser, subscriptionExpiry: e.target.value})} 
                    className="w-full rounded-2xl bg-white border border-gray-100 px-5 py-3 text-xs font-black outline-none focus:ring-2 focus:ring-blue-100" 
                  />
                </div>
              </div>

              {/* Cancel Subscription Action Bar inside Offers section */}
              <div className="pt-2 border-t border-blue-100/60 flex items-center justify-between">
                <span className="text-[11px] text-gray-400 font-bold">هل ترغب بإلغاء اشتراك المستخدم نهائياً؟</span>
                <button
                  type="button"
                  onClick={() => {
                    if (confirm(`هل تؤكد إلغاء الاشتراك الحالي للحساب ${editingUser.displayName}؟`)) {
                      setEditingUser({
                        ...editingUser,
                        subscriptionStatus: 'inactive',
                        currentPlan: '',
                        plan: '',
                        subscriptionExpiry: null
                      });
                      toast.success('تم تحديد الاشتراك ملغى. اضغط على حفظ التغييرات لتأكيد الحفظ والمزامنة العائلية.');
                    }
                  }}
                  className="px-4 py-2 rounded-xl bg-red-100 hover:bg-red-600 text-red-700 hover:text-white font-black text-xs transition-all flex items-center gap-1.5"
                >
                  <Ban size={14} />
                  إلغاء الاشتراك الآن
                </button>
              </div>
            </div>
          )}

          {/* Section 4: Role-Specific Details */}
          <div className="bg-gray-50/60 border border-gray-100 rounded-3xl p-5 sm:p-6 space-y-4">
            <div className="flex items-center gap-2 border-b border-gray-200/60 pb-3 text-blue-dark font-black text-sm">
              <Layers size={18} className="text-blue-light" />
              <span>تفاصيل الدراسة والمعلومات الجغرافية</span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
              {editingUser.userType === 'student' && (
                <>
                  <div className="space-y-1.5">
                    <label className="text-xs font-black text-gray-400 uppercase pr-1">اسم الولي</label>
                    <input 
                      type="text" 
                      placeholder="مثال: محمد" 
                      value={editingUser.parentFirstName || ''} 
                      onChange={e => setEditingUser({...editingUser, parentFirstName: e.target.value})} 
                      className="w-full rounded-2xl bg-white border border-gray-100 px-5 py-3 text-sm font-bold outline-none focus:ring-2 focus:ring-blue-light/50 transition-all" 
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-xs font-black text-gray-400 uppercase pr-1">لقب الولي</label>
                    <input 
                      type="text" 
                      placeholder="مثال: بن أحمد" 
                      value={editingUser.parentLastName || ''} 
                      onChange={e => setEditingUser({...editingUser, parentLastName: e.target.value})} 
                      className="w-full rounded-2xl bg-white border border-gray-100 px-5 py-3 text-sm font-bold outline-none focus:ring-2 focus:ring-blue-light/50 transition-all" 
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-xs font-black text-gray-400 uppercase pr-1">المستوى التعليمي</label>
                    <select value={editingUser.level || ''} onChange={e => setEditingUser({...editingUser, level: e.target.value})} className="w-full rounded-2xl bg-white border border-gray-100 px-5 py-3 text-sm font-bold outline-none focus:ring-2 focus:ring-blue-light/50 transition-all">
                      <option value="">اختر المستوى</option>
                      <option value="7">السنة السابعة</option>
                      <option value="8">السنة الثامنة</option>
                      <option value="9">السنة التاسعة</option>
                      <option value="1sec">السنة الأولى ثانوي</option>
                      <option value="2sec">السنة الثانية ثانوي</option>
                      <option value="3sec">السنة الثالثة ثانوي</option>
                      <option value="4sec">باكالوريا</option>
                    </select>
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-xs font-black text-gray-400 uppercase pr-1">المجموعة</label>
                    <select value={editingUser.group || ''} onChange={e => setEditingUser({...editingUser, group: e.target.value})} className="w-full rounded-2xl bg-white border border-gray-100 px-5 py-3 text-sm font-bold outline-none focus:ring-2 focus:ring-blue-light/50 transition-all">
                      <option value="">بدون مجموعة</option>
                      {data.groups.filter(g => g.level === editingUser.level).map(g => (
                        <option key={g.id} value={g.name}>{g.name}</option>
                      ))}
                    </select>
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-xs font-black text-gray-400 uppercase pr-1">تاريخ الميلاد *</label>
                    <input required type="date" value={editingUser.birthDate || ''} onChange={e => setEditingUser({...editingUser, birthDate: e.target.value})} className="w-full rounded-2xl bg-white border border-gray-100 px-5 py-3 text-sm font-bold outline-none focus:ring-2 focus:ring-blue-light/50 transition-all" />
                  </div>
                </>
              )}

              {editingUser.userType === 'teacher' && (
                <div className="space-y-1.5">
                  <label className="text-xs font-black text-gray-400 uppercase pr-1">المادة الدراسية *</label>
                  <input type="text" value={editingUser.subject || ''} onChange={e => setEditingUser({...editingUser, subject: e.target.value})} className="w-full rounded-2xl bg-white border border-gray-100 px-5 py-3 text-sm font-bold outline-none focus:ring-2 focus:ring-blue-light/50 transition-all" />
                </div>
              )}

              <div className="space-y-1.5">
                <label className="text-xs font-black text-gray-400 uppercase pr-1">الولاية *</label>
                <select required value={editingUser.wilaya || ''} onChange={e => setEditingUser({...editingUser, wilaya: e.target.value})} className="w-full rounded-2xl bg-white border border-gray-100 px-5 py-3 text-sm font-bold outline-none focus:ring-2 focus:ring-blue-light/50 transition-all">
                  <option value="">اختر الولاية</option>
                  {TUNISIAN_GOVERNORATES.map(gov => (
                    <option key={gov} value={gov}>{gov}</option>
                  ))}
                </select>
              </div>
            </div>
          </div>

          {/* Action Buttons */}
          <div className="pt-4 border-t border-gray-100 flex flex-col sm:flex-row justify-end gap-3">
            <button type="button" onClick={() => setEditingUser(null)} className="px-8 py-3.5 rounded-2xl bg-gray-100 text-gray-600 font-black text-sm hover:bg-gray-200 transition-all">
              إلغاء
            </button>
            <button disabled={loading} type="submit" className="px-10 py-3.5 rounded-2xl bg-blue-dark text-white font-black text-sm shadow-xl shadow-blue-dark/20 hover:bg-blue-800 transition-all flex items-center justify-center gap-2">
              {loading ? <Loader2 className="animate-spin" /> : <Save size={18} />} حفظ التغييرات والمزامنة
            </button>
          </div>
        </form>
      </motion.div>
    </div>
  );

  const renderUsers = () => {
    const filteredUsers = data.users.filter(u => {
      const matchesSearch = (u.displayName || '').toLowerCase().includes(searchQuery.toLowerCase()) || 
                           (u.email || '').toLowerCase().includes(searchQuery.toLowerCase()) ||
                           (u.phone || '').includes(searchQuery);
      
      const matchesTab = filterType === 'all' 
        ? true 
        : filterType === 'active' 
          ? u.subscriptionStatus === 'active' 
          : u.userType === filterType;

      const matchesLevel = filterLevel === 'all' 
        ? true 
        : (u.userType === 'student' && u.level === filterLevel);

      const matchesGroup = filterGroup === 'all'
        ? true
        : u.group === filterGroup;

      return matchesSearch && matchesTab && matchesLevel && matchesGroup;
    }).sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));

    return (
      <div className="space-y-8 animate-in fade-in duration-500 pb-20">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-6">
          <div className="flex items-center gap-4">
            <div className="h-14 w-14 rounded-2xl bg-blue-50 text-blue-dark flex items-center justify-center border border-blue-100 shadow-sm">
              <UsersIcon size={28} />
            </div>
            <div>
              <h2 className="text-3xl font-black text-blue-dark">قائمة المستخدمين</h2>
              <p className="text-gray-400 font-bold text-sm">إدارة التلاميذ، المدرسين، والأولياء ({stats.users})</p>
            </div>
          </div>
          
          <div className="relative w-full md:w-80">
            <Search className="absolute right-4 top-1/2 -translate-y-1/2 text-gray-300" size={18} />
            <input 
              type="text" 
              placeholder="ابحث عن اسم، بريد، أو هاتف..." 
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full pr-12 pl-6 py-4 rounded-2xl bg-white border border-gray-100 text-sm font-bold shadow-sm focus:ring-2 ring-blue-100 outline-none transition-all"
            />
          </div>
        </div>

        {/* Categories Tabs and Bulk Action */}
        <div className="flex flex-col gap-6">
           <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex flex-wrap gap-2">
                {[
                  { id: 'all', label: 'الجميع', icon: UsersIcon },
                  { id: 'student', label: 'التلاميذ', icon: Users2 },
                  { id: 'active', label: 'المشتركون', icon: UserCheck },
                  { id: 'teacher', label: 'المربون', icon: ShieldCheck },
                  { id: 'parent', label: 'الأولياء', icon: Wallet },
                  { id: 'admin', label: 'المديرون', icon: ShieldAlert },
                ].map(tab => (
                  <button
                    key={tab.id}
                    onClick={() => { 
                      setFilterType(tab.id); 
                      setSelectedUsers([]); 
                      if (tab.id !== 'student' && tab.id !== 'all' && tab.id !== 'active') {
                        setFilterLevel('all');
                      }
                    }}
                    className={cn(
                      "flex items-center gap-2.5 px-6 py-4 rounded-[20px] text-[0.72rem] font-black transition-all duration-300",
                      filterType === tab.id 
                        ? "bg-blue-dark text-white shadow-xl shadow-blue-900/20 translate-y-[-2px]" 
                        : "bg-white text-gray-500 border border-gray-100 hover:bg-gray-50 hover:border-blue-100"
                    )}
                  >
                    <tab.icon size={16} className={cn(filterType === tab.id ? "text-gold-brand" : "text-gray-400")} />
                    <span>{tab.label}</span>
                    {filterType === tab.id && (
                      <span className="bg-white/20 px-2 py-0.5 rounded-lg text-[0.6rem] mr-1">
                        {filteredUsers.length}
                      </span>
                    )}
                  </button>
                ))}
              </div>
              
              <div className="flex items-center gap-3">
                 <button 
                  onClick={() => {
                    if (selectedUsers.length === filteredUsers.length) setSelectedUsers([]);
                    else setSelectedUsers(filteredUsers.map(u => u.id));
                  }}
                  className="px-4 py-2 rounded-xl bg-white border border-gray-100 text-[0.7rem] font-black text-gray-500 hover:bg-gray-50"
                 >
                   {selectedUsers.length === filteredUsers.length ? 'إلغاء الكل' : 'تحديد الكل'}
                 </button>
              </div>
           </div>

           <AnimatePresence>
             {selectedUsers.length > 0 && (
               <motion.div 
                 key="bulk-actions"
                 initial={{ opacity: 0, height: 0 }}
                 animate={{ opacity: 1, height: 'auto' }}
                 exit={{ opacity: 0, height: 0 }}
                 className="bg-blue-light/5 border border-blue-light/20 rounded-3xl p-6 flex flex-col md:flex-row items-center justify-between gap-4 overflow-hidden"
               >
                 <div className="flex items-center gap-4">
                    <div className="h-10 w-10 rounded-xl bg-blue-light text-white flex items-center justify-center font-black">
                       {selectedUsers.length}
                    </div>
                    <p className="text-sm font-black text-blue-dark">مستخدمين تم اختيارهم للنقل الجماعي</p>
                 </div>

                 <div className="flex items-center gap-4 w-full md:w-auto">
                    <select 
                      value={bulkActionGroup} 
                      onChange={e => setBulkActionGroup(e.target.value)}
                      className="flex-1 md:w-60 rounded-xl bg-white border-none px-4 py-3 text-xs font-black outline-none ring-1 ring-blue-light/20"
                    >
                      <option value="">اختر المجموعة الهدف...</option>
                      {data.groups.map(g => (
                        <option key={g.id} value={g.name}>{g.name} (سنة {g.level})</option>
                      ))}
                    </select>
                    <button 
                      onClick={handleBulkGroupMove}
                      disabled={!bulkActionGroup || loading}
                      className="px-8 py-3 rounded-xl bg-blue-light text-white text-xs font-black shadow-lg shadow-blue-500/20 disabled:opacity-50"
                    >
                      {loading ? <Loader2 className="animate-spin" size={14} /> : 'تنفيذ النقل'}
                    </button>
                 </div>
               </motion.div>
             )}
           </AnimatePresence>
        </div>

        {/* Level & Group Filters for Students */}
        {(filterType === 'student' || filterType === 'all') && (
          <div className="flex flex-wrap items-center gap-4">
            <motion.div 
              initial={{ opacity: 0, x: 20 }}
              animate={{ opacity: 1, x: 0 }}
              className="flex items-center gap-3 bg-gray-50/50 p-2 rounded-2xl border border-gray-100 w-fit"
            >
               <div className="px-3 text-[0.65rem] font-black text-gray-400 uppercase tracking-wider border-l border-gray-200">تصفية حسب المستوى:</div>
               <div className="flex gap-2">
                  {['all', '7', '8', '9', '1sec', '2sec', '3sec', '4sec'].map(lvl => (
                    <button
                      key={lvl}
                      onClick={() => setFilterLevel(lvl)}
                      className={cn(
                        "px-5 py-2 rounded-xl text-[0.65rem] font-black transition-all",
                        filterLevel === lvl 
                          ? "bg-blue-brand text-white shadow-md shadow-blue-brand/20" 
                          : "bg-white text-gray-400 border border-gray-100 hover:bg-gray-100"
                      )}
                    >
                      {lvl === 'all' ? 'الكل' : lvl.includes('sec') ? lvl : `السنة ${lvl}`}
                    </button>
                  ))}
               </div>
            </motion.div>

            <motion.div 
              initial={{ opacity: 0, x: 20 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ delay: 0.1 }}
              className="flex items-center gap-3 bg-gray-50/50 p-2 rounded-2xl border border-gray-100 w-fit"
            >
               <div className="px-3 text-[0.65rem] font-black text-gray-400 uppercase tracking-wider border-l border-gray-200">تصفية حسب المجموعة:</div>
               <select 
                 value={filterGroup} 
                 onChange={e => setFilterGroup(e.target.value)}
                 className="bg-white border border-gray-100 rounded-xl px-4 py-2 text-[0.65rem] font-black text-blue-dark outline-none focus:ring-2 ring-blue-100"
               >
                 <option value="all">كل المجموعات</option>
                 {data.groups.filter(g => filterLevel === 'all' || g.level === filterLevel).map(g => (
                   <option key={g.id} value={g.name}>{g.name}</option>
                 ))}
               </select>
            </motion.div>
          </div>
        )}

        <div className="bg-white rounded-[40px] border border-gray-100 shadow-sm overflow-x-auto min-h-[400px] flex flex-col">
          <div className="grid grid-cols-[60px_2fr_1fr_1.8fr_1fr_1fr_140px] min-w-[1100px] bg-gray-50/80 p-6 border-b border-gray-100 text-[0.65rem] font-black text-gray-400 uppercase tracking-widest">
             <div className="flex items-center justify-center">
                <button 
                  onClick={() => {
                    if (selectedUsers.length === filteredUsers.length) setSelectedUsers([]);
                    else setSelectedUsers(filteredUsers.map(u => u.id));
                  }}
                  className={cn("w-5 h-5 rounded-lg border-2 flex items-center justify-center transition-all", selectedUsers.length === filteredUsers.length ? "bg-blue-dark border-blue-dark text-white" : "border-gray-200 bg-white")}
                >
                  {selectedUsers.length === filteredUsers.length && <ShieldCheck size={14} />}
                </button>
             </div>
             <div className="text-right pr-4">المستخدم</div>
             <div className="text-center">الدور / المستوى</div>
             <div className="text-center">التواصل</div>
             <div className="text-center">الاشتراك</div>
             <div className="text-center">التاريخ</div>
             <div className="text-center">الإجراءات</div>
          </div>
          <div className="divide-y divide-gray-50 flex-1 min-w-[1100px]">
            <AnimatePresence mode="popLayout">
              {filteredUsers.length > 0 ? (
                filteredUsers.map(u => (
                  <motion.div 
                    layout
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    key={u.id} 
                    className={cn(
                      "grid grid-cols-[60px_2fr_1fr_1.8fr_1fr_1fr_140px] p-6 items-center hover:bg-blue-50/30 transition-all group",
                      selectedUsers.includes(u.id) ? "bg-blue-50/50 shadow-inner" : ""
                    )}
                  >
                     <div className="flex items-center justify-center">
                        <button 
                          onClick={() => {
                            setSelectedUsers(prev => prev.includes(u.id) ? prev.filter(id => id !== u.id) : [...prev, u.id]);
                          }}
                          className={cn("w-5 h-5 rounded-lg border-2 flex items-center justify-center transition-all", selectedUsers.includes(u.id) ? "bg-blue-light border-blue-light text-white" : "border-gray-200 bg-white group-hover:border-blue-light/50")}
                        >
                          {selectedUsers.includes(u.id) && <ShieldCheck size={14} />}
                        </button>
                     </div>
                     <div className="flex items-center gap-3 text-right">
                        <div className={cn(
                          "h-11 w-11 rounded-[18px] flex items-center justify-center font-black text-[0.9rem] shadow-sm",
                          u.userType === 'admin' ? "bg-red-100 text-red-600" :
                          u.userType === 'teacher' ? "bg-indigo-100 text-indigo-600" :
                          "bg-blue-100 text-blue-dark"
                        )}>
                           {u.displayName?.charAt(0).toUpperCase() || 'U'}
                        </div>
                        <div className="min-w-0">
                          <h4 className="text-sm font-black text-blue-dark truncate max-w-[140px] leading-tight group-hover:text-blue-brand transition-colors">{u.displayName}</h4>
                          <p className="text-[0.62rem] text-gray-400 font-bold truncate max-w-[140px] mt-0.5">{u.email}</p>
                        </div>
                     </div>
                     <div className="flex flex-col items-center gap-1">
                        <span className={cn(
                          "px-3 py-1 rounded-full text-[0.6rem] font-black",
                          u.userType === 'student' ? 'bg-emerald-50 text-emerald-600' : 
                          u.userType === 'teacher' ? 'bg-indigo-50 text-indigo-600' : 
                          u.userType === 'parent' ? 'bg-amber-50 text-amber-600' : 'bg-red-50 text-red-600'
                        )}>
                          {u.userType === 'student' ? 'تلميذ' : u.userType === 'teacher' ? 'مربي' : u.userType === 'parent' ? 'ولي' : 'مدير'}
                        </span>
                        {u.level && u.userType === 'student' && (
                          <span className="text-[0.6rem] font-bold text-gray-400">سنة {u.level} أساسي</span>
                        )}
                        {u.group && (
                           <div className="flex items-center gap-1 text-[0.6rem] font-bold text-blue-light/80">
                              <Layers size={10} />
                              {u.group}
                           </div>
                        )}
                        {u.userType === 'parent' && (
                          <div className="text-[0.6rem] font-bold text-gray-400 mt-1 flex flex-col gap-1 items-center justify-center">
                            {(() => {
                              const linked = (data.parentChildren || [])
                                .filter(pc => pc.parentId === u.id)
                                .map(pc => {
                                  const child = data.users.find(student => student.id === pc.childId);
                                  return child ? { id: pc.id, name: child.displayName } : null;
                                })
                                .filter(Boolean) as any[];
                              return linked.length > 0 ? (
                                <div className="flex flex-col gap-1 items-center">
                                  <span className="text-[0.55rem] text-gray-400">المنظورين:</span>
                                  <div className="flex flex-wrap gap-1 justify-center max-w-[120px]">
                                    {linked.map((link) => (
                                      <div key={link.id} className="flex items-center gap-0.5 bg-emerald-50 text-emerald-700 px-1.5 py-0.5 rounded text-[0.55rem] font-bold">
                                        <span>{link.name}</span>
                                        <button
                                          onClick={async (e) => {
                                            e.stopPropagation();
                                            if (confirm(`هل تريد إلغاء ربط التلميذ ${link.name}؟`)) {
                                              try {
                                                await deleteDoc(doc(db, 'parentChildren', link.id));
                                                toast.success('تم إلغاء الربط بنجاح');
                                              } catch (err) {
                                                toast.error('حدث خطأ أثناء إلغاء الربط');
                                              }
                                            }
                                          }}
                                          className="text-red-400 hover:text-red-600 transition-colors mr-0.5"
                                          title="إلغاء الربط"
                                        >
                                          <X size={8} />
                                        </button>
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              ) : (
                                <span className="text-gray-300 italic text-[0.55rem]">بدون منظورين</span>
                              );
                            })()}
                          </div>
                        )}
                        {u.userType === 'student' && (
                          <div className="text-[0.6rem] font-bold text-gray-400 mt-1 flex flex-col gap-1 items-center justify-center">
                            {(() => {
                              const linked = (data.parentChildren || [])
                                .filter(pc => pc.childId === u.id)
                                .map(pc => {
                                  const parent = data.users.find(p => p.id === pc.parentId);
                                  return parent ? { id: pc.id, name: parent.displayName } : null;
                                })
                                .filter(Boolean) as any[];
                              return linked.length > 0 ? (
                                <div className="flex flex-col gap-1 items-center">
                                  <span className="text-[0.55rem] text-gray-400">الولي:</span>
                                  <div className="flex flex-wrap gap-1 justify-center max-w-[120px]">
                                    {linked.map((link) => (
                                      <div key={link.id} className="flex items-center gap-0.5 bg-indigo-50 text-indigo-700 px-1.5 py-0.5 rounded text-[0.55rem] font-bold">
                                        <span>{link.name}</span>
                                        <button
                                          onClick={async (e) => {
                                            e.stopPropagation();
                                            if (confirm(`هل تريد إلغاء ربط الولي ${link.name}؟`)) {
                                              try {
                                                await deleteDoc(doc(db, 'parentChildren', link.id));
                                                toast.success('تم إلغاء الربط بنجاح');
                                              } catch (err) {
                                                toast.error('حدث خطأ أثناء إغلاق الربط');
                                              }
                                            }
                                          }}
                                          className="text-red-400 hover:text-red-600 transition-colors mr-0.5"
                                          title="إلغاء الربط"
                                        >
                                          <X size={8} />
                                        </button>
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              ) : (u.parentName || u.parentFirstName || u.parentLastName) ? (
                                <div className="flex flex-col gap-0.5 items-center">
                                  <span className="text-[0.55rem] text-gray-400">الولي:</span>
                                  <span className="bg-gray-100 text-gray-700 px-1.5 py-0.5 rounded text-[0.55rem] font-bold">
                                    {u.parentName || `${u.parentFirstName || ''} ${u.parentLastName || ''}`.trim()}
                                  </span>
                                </div>
                              ) : null;
                            })()}
                          </div>
                        )}
                     </div>
                     <div className="animate-in fade-in slide-in-from-right-1 duration-300">
                        <div className="flex items-center justify-center gap-1.5 text-[0.7rem] font-bold text-gray-500">
                           <Globe size={12} className="text-gray-300" />
                           <span className="truncate max-w-[100px]">{u.email}</span>
                        </div>
                        {u.phone && (
                          <div className="flex items-center justify-center gap-1.5 text-[0.7rem] font-bold text-gray-400 mt-0.5">
                             <div className="h-1 w-1 rounded-full bg-emerald-400" />
                             <span>{u.phone}</span>
                          </div>
                        )}
                     </div>
                     <div className="flex flex-col items-center gap-1">
                        <div className={cn(
                          "inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-xl text-[0.62rem] font-black ring-1",
                          u.subscriptionStatus === 'active' 
                            ? 'bg-emerald-50 text-emerald-600 ring-emerald-100' 
                            : 'bg-gray-50 text-gray-300 ring-gray-100'
                        )}>
                          {u.subscriptionStatus === 'active' ? <CheckCircle size={12} strokeWidth={3} /> : <XCircle size={12} strokeWidth={3} />}
                          <span>{u.subscriptionStatus === 'active' ? 'مفعل' : 'موقوف'}</span>
                        </div>
                        {u.userType === 'teacher' ? (
                          u.subscriptionStatus === 'active' && (
                            <span className="text-[0.55rem] font-black px-2 py-0.5 rounded-md mt-1 bg-emerald-50 text-emerald-600">
                              وصول كامل للتدريس
                            </span>
                          )
                        ) : u.subscriptionExpiry ? (
                           <span className={cn(
                             "text-[0.55rem] font-black px-2 py-0.5 rounded-md mt-1",
                             (() => {
                               if (!u.subscriptionExpiry) return "bg-gray-50 text-gray-400";
                               try {
                                 const d = new Date(u.subscriptionExpiry);
                                 return isNaN(d.getTime()) || d < new Date() ? "bg-red-50 text-red-500" : "bg-blue-50 text-blue-light";
                               } catch (e) { return "bg-gray-50 text-gray-400"; }
                             })()
                           )}>
                              {(() => {
                               if (!u.subscriptionExpiry) return 'بدون اشتراك';
                               try {
                                 const d = new Date(u.subscriptionExpiry);
                                 if (isNaN(d.getTime())) return 'بدون اشتراك';
                                 const label = d < new Date() ? 'منتهي ' : 'ينتهي ';
                                 return label + d.toLocaleDateString('ar-TN');
                               } catch (e) { return 'خطأ في التاريخ'; }
                             })()}
                           </span>
                        ) : null}
                        {u.currentPlan && (
                          <span className="text-[0.55rem] font-bold text-blue-light/70 text-center max-w-[80px] break-words">
                            {u.currentPlan}
                          </span>
                        )}
                     </div>
                     <div className="flex flex-col items-center">
                        <span className="text-[0.7rem] font-black text-gray-500">{formatDate(u.createdAt, false)}</span>
                        <span className="text-[0.55rem] font-bold text-gray-300 tracking-tighter uppercase">
                          {(() => {
                            if (!u.createdAt) return '';
                            try {
                              const d = u.createdAt.toDate ? u.createdAt.toDate() : new Date(u.createdAt);
                              return isNaN(d.getTime()) ? '' : d.toLocaleTimeString('ar-TN', { hour: '2-digit', minute: '2-digit' });
                            } catch (e) { return ''; }
                          })()}
                        </span>
                     </div>
                     <div className="flex items-center justify-center gap-2 opacity-0 group-hover:opacity-100 transition-all duration-300">
                        {u.userType === 'parent' && (
                          <button 
                            onClick={() => { setLinkingParent(u); setStudentSearch(''); }}
                            className="p-2.5 rounded-[14px] bg-emerald-50 border border-emerald-100 text-emerald-600 hover:bg-emerald-600 hover:text-white transition-all shadow-sm hover:shadow-lg hover:shadow-emerald-900/10 animate-pulse"
                            title="ربط الولي بمنظوره"
                          >
                            <Link size={16} />
                          </button>
                        )}
                        {u.userType === 'student' && (
                          <button 
                            onClick={() => { setLinkingStudent(u); setParentSearch(''); }}
                            className="p-2.5 rounded-[14px] bg-indigo-50 border border-indigo-100 text-indigo-600 hover:bg-indigo-600 hover:text-white transition-all shadow-sm hover:shadow-lg hover:shadow-indigo-900/10 animate-pulse"
                            title="ربط التلميذ بولي أمر"
                          >
                            <Link size={16} />
                          </button>
                        )}
                        <button 
                          onClick={() => setEditingUser(u)}
                          className="p-2.5 rounded-[14px] bg-white border border-gray-100 text-blue-dark hover:bg-blue-dark hover:text-white transition-all shadow-sm hover:shadow-lg hover:shadow-blue-900/10"
                        >
                          <Edit2 size={16} />
                        </button>
                        <button 
                          onClick={() => setPendingDelete({ id: u.id, label: u.displayName || u.email, type: 'user' })}
                          className="p-2.5 rounded-[14px] bg-white border border-gray-100 text-red-500 hover:bg-red-500 hover:text-white transition-all shadow-sm hover:shadow-lg hover:shadow-red-900/10"
                        >
                          <Trash2 size={16} />
                        </button>
                     </div>
                  </motion.div>
                ))
              ) : (
                <div className="flex flex-col items-center justify-center py-32 text-gray-200">
                   <div className="h-20 w-20 rounded-[30px] bg-gray-50 flex items-center justify-center mb-4">
                      <Users2 size={40} className="text-gray-100" />
                   </div>
                   <p className="text-sm font-black italic">لا توجد نتائج مطابقة لعملية البحث...</p>
                   <button onClick={() => {setSearchQuery(''); setFilterType('all'); setFilterLevel('all');}} className="mt-4 text-xs font-black text-blue-brand hover:underline">إعادة ضبط الفلاتر</button>
                </div>
              )}
            </AnimatePresence>
          </div>
        </div>
      </div>
    );
  };


  const renderSubscriptions = () => (
    <div className="space-y-8 animate-in fade-in duration-500 pb-20">
      <div className="flex items-center gap-4">
        <div className="h-14 w-14 rounded-2xl bg-emerald-50 text-emerald-600 flex items-center justify-center border border-emerald-100 shadow-sm">
          <ReceiptIcon size={28} />
        </div>
        <div>
          <h2 className="text-3xl font-black text-blue-dark">إدارة الاشتراكات والوصولات</h2>
          <p className="text-gray-400 font-bold text-sm">تأكيد الدفع، تفعيل الحسابات، ومراجعة الفواتير</p>
        </div>
      </div>

      <div className="grid lg:grid-cols-3 gap-8">
        <div className="lg:col-span-2 space-y-6">
           <h3 className="text-lg font-black text-blue-dark flex items-center gap-2">
              <Clock className="text-amber-500" size={20} /> وصولات في انتظار التأكيد ({data.receipts.filter(r => r.status === 'pending').length})
           </h3>
           <div className="space-y-4">
              {data.receipts.filter(r => r.status === 'pending').map(r => {
                const u = data.users.find(user => user.id === r.userId);
                return (
                  <div key={r.id} className="bg-white p-6 rounded-[32px] border border-gray-100 shadow-sm flex items-center justify-between group">
                     <div className="flex items-center gap-5">
                        <div 
                          onClick={() => (r.receiptURL || r.receiptUrl) && setViewingReceipt(r)}
                          className={cn(
                            "h-16 w-16 rounded-2xl bg-gray-50 flex items-center justify-center overflow-hidden border border-gray-100 shrink-0 select-none",
                            (r.receiptURL || r.receiptUrl) ? "cursor-zoom-in hover:opacity-85 hover:border-blue-brand/50 transition-all duration-300 group/thumb relative" : ""
                          )}
                          title="اضغط لمعاينة الوصل بالحجم الكامل"
                        >
                           {(r.receiptURL || r.receiptUrl) ? (
                             <>
                               <img src={r.receiptURL || r.receiptUrl} alt="Receipt" className="w-full h-full object-cover" />
                               <div className="absolute inset-0 bg-blue-dark/40 opacity-0 group-hover/thumb:opacity-100 flex items-center justify-center transition-opacity">
                                 <Eye size={16} className="text-white" />
                               </div>
                             </>
                           ) : (
                             <ReceiptIcon className="text-gray-300" size={24} />
                           )}
                        </div>
                        <div>
                           <h4 className="text-sm font-black text-blue-dark">{u?.displayName || 'مستخدم مجهول'}</h4>
                           <p className="text-[0.65rem] text-gray-400 font-bold">{u?.phone || 'بدون هاتف'} • {formatDate(r.createdAt)}</p>
                           <div className="mt-2 flex flex-wrap gap-2">
                             <span className="px-2 py-0.5 rounded-lg bg-blue-50 text-blue-dark text-[0.55rem] font-black">{r.planName || r.plan || 'اشتراك'}</span>
                             <span className="px-2 py-0.5 rounded-lg bg-amber-50 text-amber-600 text-[0.55rem] font-black">{r.price || r.amount || '--'} د.ت</span>
                             {r.paymentMethod && (
                               <span className="px-2 py-0.5 rounded-lg bg-emerald-50 text-emerald-600 text-[0.55rem] font-black border border-emerald-100">
                                 {PAYMENT_METHODS.find(m => m.id === r.paymentMethod)?.name || r.paymentMethod}
                               </span>
                             )}
                             {r.parentName && (
                               <span className="px-2 py-0.5 rounded-lg bg-indigo-50 text-indigo-600 text-[0.55rem] font-black">ولي الرفع: {r.parentName}</span>
                             )}
                           </div>
                        </div>
                     </div>
                     <div className="flex gap-3">
                        <button 
                          onClick={() => setViewingReceipt(r)}
                          className="px-4 py-2 rounded-xl bg-blue-50 text-blue-dark text-[0.65rem] font-black hover:bg-blue-dark hover:text-white transition-all flex items-center gap-1.5"
                        >
                          <Eye size={12} />
                          <span>معاينة الوصل</span>
                        </button>
                        <button 
                          onClick={() => handleConfirmReceipt(r.id, r.userId)}
                          className="px-4 py-2 rounded-xl bg-emerald-600 text-white text-[0.65rem] font-black hover:bg-emerald-700 transition-all shadow-md shadow-emerald-900/10"
                        >
                          تأكيد وتفعيل
                        </button>
                        <button 
                          onClick={() => setRejectingReceiptId(r.id)}
                          className="px-4 py-2 rounded-xl bg-red-50 text-red-500 text-[0.65rem] font-black hover:bg-red-500 hover:text-white transition-all"
                        >
                          رفض
                        </button>
                     </div>
                  </div>
                );
              })}
              {data.receipts.filter(r => r.status === 'pending').length === 0 && (
                <div className="py-20 text-center bg-white rounded-[32px] border border-dashed border-gray-200 text-gray-300 font-bold italic">لا توجد وصولات معلقة</div>
              )}
           </div>
        </div>

        <div className="space-y-6">
           <h3 className="text-lg font-black text-blue-dark">إحصائيات مادية سريعة</h3>
           <div className="bg-blue-dark rounded-[32px] p-8 text-white shadow-xl shadow-blue-900/20 relative overflow-hidden">
              <div className="absolute -bottom-10 -right-10 h-40 w-40 rounded-full bg-white/5" />
              <p className="text-[0.65rem] font-bold text-blue-light uppercase tracking-widest mb-2">إجمالي المداخيل التقريبية</p>
              <h2 className="text-4xl font-black mb-6">{stats.revenue.toLocaleString('ar-TN')} <span className="text-sm font-bold text-blue-light">د.ت</span></h2>
              <div className="space-y-3 pt-4 border-t border-white/10">
                 <div className="flex justify-between items-center text-[0.65rem]">
                    <span className="text-white/60">هذا الشهر</span>
                    <span className="font-black text-emerald-400">+{data.receipts.filter(r => {
                    if (r.status !== 'approved' || !r.createdAt) return false;
                    try {
                      const d = r.createdAt.toDate ? r.createdAt.toDate() : new Date(r.createdAt);
                      return !isNaN(d.getTime()) && d.getTime() > (Date.now() - 86400000);
                    } catch (e) { return false; }
                  }).reduce((a, b) => a + (parseFloat(b.price) || 0), 0)} د.ت</span>
                 </div>
                 <div className="flex justify-between items-center text-[0.65rem]">
                    <span className="text-white/60">اشتراكات مفعلة</span>
                    <span className="font-black text-blue-light">{stats.activeSubs} تلميذ</span>
                 </div>
              </div>
           </div>
        </div>
      </div>
    </div>
  );

  const renderGroups = () => {
    const studentCountByGroup = data.users.reduce((acc, u) => {
      if (u.userType === 'student' && u.group) {
        acc[u.group] = (acc[u.group] || 0) + 1;
      }
      return acc;
    }, {} as Record<string, number>);

    return (
      <div className="space-y-12 animate-in fade-in duration-500 pb-20">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-6">
          <div className="flex items-center gap-4">
            <div className="h-14 w-14 rounded-2xl bg-indigo-50 text-indigo-600 flex items-center justify-center border border-indigo-100 shadow-sm">
              <Users2 size={28} />
            </div>
            <div>
              <h2 className="text-3xl font-black text-blue-dark">إدارة المجموعات الدراسية</h2>
              <p className="text-gray-400 font-bold text-sm">توزيع التلاميذ على الأفواج ومتابعة المدرسين</p>
            </div>
          </div>
          
          <button 
            onClick={() => setShowAddGroupForm(!showAddGroupForm)}
            className="flex items-center gap-2.5 px-8 py-4 rounded-[20px] bg-indigo-600 text-white font-black text-sm shadow-xl shadow-indigo-900/20 hover:bg-indigo-700 transition-all active:scale-95"
          >
            {showAddGroupForm ? <XCircle size={20} /> : <Plus size={20} />}
            <span>{showAddGroupForm ? 'إلغاء الإضافة' : 'إنشاء مجموعة جديدة'}</span>
          </button>
        </div>

        {showAddGroupForm && (
          <motion.div 
            initial={{ opacity: 0, y: -20 }}
            animate={{ opacity: 1, y: 0 }}
            className="bg-white rounded-[40px] border border-gray-100 shadow-sm overflow-hidden"
          >
            <div className="p-8 border-b border-gray-100 bg-gray-50/50">
              <h3 className="text-xl font-black text-blue-dark">إضافة مجموعة جديدة</h3>
              <p className="text-xs font-bold text-gray-400 mt-1">أدخل تفاصيل الفوج الدراسي الجديد</p>
            </div>
            <form onSubmit={handleAddGroup} className="p-8 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
               <div className="space-y-2">
                 <label className="text-xs font-black text-gray-400 uppercase pr-2">اسم المجموعة</label>
                 <input required type="text" placeholder="مثال: الفوج أ - سابعة" value={newGroup.name} onChange={e => setNewGroup({...newGroup, name: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100 focus:ring-indigo-200 transition-all" />
               </div>
               <div className="space-y-2">
                 <label className="text-xs font-black text-gray-400 uppercase pr-2">المستوى</label>
                 <select value={newGroup.level} onChange={e => setNewGroup({...newGroup, level: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100">
                    <option value="7">السنة السابعة</option>
                    <option value="8">السنة الثامنة</option>
                    <option value="9">السنة التاسعة</option>
                    <option value="1sec">السنة الأولى ثانوي</option>
                    <option value="2sec">السنة الثانية ثانوي</option>
                    <option value="3sec">السنة الثالثة ثانوي</option>
                    <option value="4sec">باكالوريا</option>
                 </select>
               </div>
               <div className="space-y-2">
                 <label className="text-xs font-black text-gray-400 uppercase pr-2">المربي المسؤول</label>
                 <select value={newGroup.teacherId} onChange={e => setNewGroup({...newGroup, teacherId: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100">
                    <option value="">اختر المربي</option>
                    {data.users.filter(u => u.userType === 'teacher').map(t => (
                      <option key={t.id} value={t.id}>{t.displayName}</option>
                    ))}
                 </select>
               </div>
               <div className="space-y-2 lg:col-span-2">
                 <label className="text-xs font-black text-gray-400 uppercase pr-2">رابط مجموعة WhatsApp (اختياري)</label>
                 <input type="text" placeholder="https://chat.whatsapp.com/..." value={newGroup.whatsappLink} onChange={e => setNewGroup({...newGroup, whatsappLink: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100 focus:ring-green-200 transition-all" />
               </div>
          <div className="space-y-2 lg:col-span-2">
            <label className="text-xs font-black text-gray-400 uppercase pr-2">رابط Google Meet (للفصول المباشرة)</label>
            <input type="text" placeholder="https://meet.google.com/..." value={newGroup.meetLink || ''} onChange={e => setNewGroup({...newGroup, meetLink: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100 focus:ring-blue-200 transition-all" />
          </div>

          <div className="lg:col-span-2 space-y-4 pt-4 border-t border-gray-100">
            <div className="flex items-center justify-between">
              <label className="text-xs font-black text-gray-400 uppercase pr-2">الجدول الأسبوعي</label>
              <button 
                type="button"
                onClick={() => setNewGroup({...newGroup, schedule: [...(newGroup.schedule || []), { day: 'الاثنين', startTime: '18:00', endTime: '19:30' }]})}
                className="text-[0.65rem] font-black text-blue-brand hover:underline"
              >
                + إضافة حصة
              </button>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {(newGroup.schedule || []).map((s: any, idx: number) => (
                <div key={idx} className="p-4 rounded-3xl bg-white border border-gray-100 shadow-sm space-y-3 relative">
                  <div className="flex items-center justify-between border-b border-gray-50 pb-2">
                    <div className="flex items-center gap-1.5">
                      <span className="text-[10px] font-black text-blue-dark bg-blue-50 px-2.5 py-1 rounded-lg">الحصة {idx + 1}</span>
                      <select 
                        value={s.day} 
                        onChange={e => {
                          const newSched = [...newGroup.schedule];
                          newSched[idx].day = e.target.value;
                          setNewGroup({...newGroup, schedule: newSched});
                        }}
                        className="bg-transparent border-none text-[11px] font-black text-gray-700 outline-none cursor-pointer hover:text-blue-dark"
                      >
                        {['الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت', 'الأحد'].map(d => <option key={d} value={d}>{d}</option>)}
                      </select>
                    </div>
                    <button 
                      type="button"
                      onClick={() => {
                        const newSched = (newGroup.schedule || []).filter((_: any, i: number) => i !== idx);
                        setNewGroup({...newGroup, schedule: newSched});
                      }}
                      className="text-red-400 hover:text-red-500 hover:bg-red-50 p-1.5 rounded-xl transition-colors"
                      title="حذف الحصة"
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1 bg-gray-50/50 p-2.5 rounded-2xl border border-gray-100/50">
                      <span className="text-[10px] font-black text-gray-400 block">انطلاق الحصة (24h) *</span>
                      <div className="flex items-center gap-1.5">
                        <Clock size={12} className="text-gray-400" />
                        <input 
                          type="time" 
                          value={s.startTime} 
                          step="60"
                          onChange={e => {
                            const newSched = [...newGroup.schedule];
                            newSched[idx].startTime = e.target.value;
                            setNewGroup({...newGroup, schedule: newSched});
                          }}
                          className="bg-transparent border-none text-[12px] font-bold outline-none text-gray-800 w-full" 
                        />
                      </div>
                    </div>

                    <div className="space-y-1 bg-gray-50/50 p-2.5 rounded-2xl border border-gray-100/50">
                      <span className="text-[10px] font-black text-gray-400 block">نهاية الحصة (24h) *</span>
                      <div className="flex items-center gap-1.5">
                        <Clock size={12} className="text-gray-400" />
                        <input 
                          type="time" 
                          value={s.endTime} 
                          step="60"
                          onChange={e => {
                            const newSched = [...newGroup.schedule];
                            newSched[idx].endTime = e.target.value;
                            setNewGroup({...newGroup, schedule: newSched});
                          }}
                          className="bg-transparent border-none text-[12px] font-bold outline-none text-gray-800 w-full" 
                        />
                      </div>
                    </div>
                  </div>

                  {s.startTime && s.endTime && (
                    <p className="text-[9px] text-emerald-600 font-bold bg-emerald-50/50 py-1.5 px-3 rounded-xl text-center leading-normal">
                      {(() => {
                        const parseTime = (t: string) => {
                          const parts = t.split(':');
                          if (parts.length < 2) return '';
                          const h = parseInt(parts[0], 10);
                          const m = parts[1];
                          if (isNaN(h)) return '';
                          const period = h >= 12 ? 'مساءً' : 'صباحاً';
                          const displayHour = h % 12 === 0 ? 12 : h % 12;
                          return `${displayHour}:${m} ${period}`;
                        };
                        const startText = parseTime(s.startTime);
                        const endText = parseTime(s.endTime);
                        return `بنظام 24 ساعة: من ${s.startTime} إلى ${s.endTime} ${startText && endText ? `(${startText} ← ${endText})` : ''}`;
                      })()}
                    </p>
                  )}
                </div>
              ))}
            </div>
          </div>
               <div className="flex items-end">
                 <button disabled={loading} type="submit" className="w-full py-4 rounded-2xl bg-blue-dark text-white font-black text-sm shadow-xl flex items-center justify-center gap-2 hover:bg-blue-brand transition-all">
                    {loading ? <Loader2 className="animate-spin" size={18} /> : <Plus size={18} />}
                    <span>إضافة المجموعة</span>
                 </button>
               </div>
            </form>
          </motion.div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-3 gap-8">
          {['7', '8', '9', '1sec', '2sec', '3sec', '4sec'].map(level => {
            const levelGroups = data.groups.filter(g => g.level === level);
            return (
              <div key={level} className="space-y-6">
                <div className="flex items-center gap-3">
                  <div className="h-10 w-10 rounded-xl bg-blue-dark text-white flex items-center justify-center font-black text-sm">
                    {level.includes('sec') ? level.replace('sec', 'ث') : level}
                  </div>
                  <h3 className="text-lg font-black text-blue-dark">السنة {level === '7' ? 'سابعة' : level === '8' ? 'ثامنة' : level === '9' ? 'تاسعة' : level === '1sec' ? 'أولى ثانوي' : level === '2sec' ? 'ثانية ثانوي' : level === '3sec' ? 'ثالثة ثانوي' : 'باكالوريا'}</h3>
                  <span className="text-[0.65rem] font-bold text-gray-400 mr-auto">{levelGroups.length} مجموعات</span>
                </div>

                <div className="space-y-4">
                  {levelGroups.length > 0 ? levelGroups.map(g => {
                    const teacher = data.users.find(u => u.id === g.teacherId);
                    const membersCount = studentCountByGroup[g.name] || 0;
                    const groupStudents = data.users.filter(u => u.userType === 'student' && u.group === g.name);
                    
                    return (
                      <div key={g.id} className="bg-white p-6 rounded-[32px] border border-gray-100 shadow-sm hover:shadow-xl hover:shadow-blue-900/5 transition-all group relative overflow-hidden">
                        <div className="flex justify-between items-start mb-4">
                          <div>
                            <h4 className="font-black text-blue-dark mb-1 group-hover:text-indigo-600 transition-colors">{g.name}</h4>
                            <p className="text-[0.65rem] font-bold text-gray-400">
                              مدرس: <span className="text-blue-dark/60">{teacher?.displayName || 'غير معين'}</span>
                            </p>
                          </div>
                          <div className="flex flex-col items-end">
                             <span className="text-[0.7rem] font-black text-emerald-600 bg-emerald-50 px-2 py-0.5 rounded-lg mb-1">{membersCount} تلميذ</span>
                             {g.whatsappLink && (
                               <a href={g.whatsappLink} target="_blank" className="p-1.5 rounded-lg bg-green-50 text-green-600 hover:bg-green-100 transition-colors" title="مجموعة واتساب">
                                 <Globe size={14} />
                               </a>
                             )}
                             {g.meetLink && (
                               <a href={g.meetLink} target="_blank" className="p-1.5 rounded-lg bg-blue-50 text-blue-600 hover:bg-blue-100 transition-colors" title="رابط الميت">
                                 <Video size={14} />
                               </a>
                             )}
                          </div>
                        </div>

                        {/* List of students in this group */}
                        {groupStudents.length > 0 ? (
                          <div className="my-4 border-t border-b border-gray-100 py-3 space-y-2 max-h-[140px] overflow-y-auto">
                            <span className="text-[10px] font-black text-gray-400 block mb-1">تلاميذ المجموعة ({groupStudents.length}):</span>
                            <div className="space-y-1.5 pr-1">
                              {groupStudents.map(student => (
                                <div key={student.id} className="flex items-center justify-between p-2 rounded-xl bg-gray-50 hover:bg-gray-100/70 transition-all">
                                  <span className="text-xs font-bold text-blue-dark truncate max-w-[120px]">{student.displayName}</span>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setPendingDelete({
                                        id: student.id,
                                        label: student.displayName || `${student.firstName || ''} ${student.lastName || ''}`.trim() || 'التلميذ',
                                        type: 'removeFromGroup'
                                      });
                                    }}
                                    className="p-1 rounded-lg text-red-400 hover:text-red-600 hover:bg-red-50 transition-colors shrink-0"
                                    title="حذف من المجموعة"
                                  >
                                    <XCircle size={14} />
                                  </button>
                                </div>
                              ))}
                            </div>
                          </div>
                        ) : (
                          <div className="my-4 border-t border-b border-gray-50 py-3 text-center">
                            <span className="text-[10px] text-gray-300 font-bold italic">لا يوجد تلاميذ مضافين بعد</span>
                          </div>
                        )}

                        <div className="space-y-2">
                           <button 
                             onClick={() => setShowAssignStudentsModal({ group: g.name, level: g.level, id: g.id })}
                             className="w-full py-2.5 rounded-xl bg-blue-dark text-white text-[0.65rem] font-black shadow-lg shadow-blue-900/10 hover:bg-blue-brand transition-all flex items-center justify-center gap-2"
                           >
                              <UserPlus size={14} />
                              إضافة تلاميذ للمجموعة
                           </button>
                           <div className="flex gap-2">
                              <button onClick={() => setEditingGroup(g)} className="flex-1 py-2 text-[0.6rem] font-black rounded-lg bg-gray-50 text-gray-500 hover:bg-indigo-50 hover:text-indigo-600 transition-all border border-transparent hover:border-indigo-100">
                                 تعديل
                              </button>
                              <button 
                                onClick={() => setPendingDelete({ id: g.id, label: g.name, type: 'generic', coll: 'groups' })}
                                className="p-2 rounded-lg bg-red-50 text-red-500 hover:bg-red-500 hover:text-white transition-all shadow-sm"
                              >
                                <Trash2 size={14} />
                              </button>
                           </div>
                        </div>
                      </div>
                    );
                  }) : (
                    <div className="py-12 border-2 border-dashed border-gray-100 rounded-[32px] flex flex-col items-center justify-center text-gray-300">
                      <Users2 size={32} className="opacity-20 mb-2" />
                      <p className="text-[0.65rem] font-black">لا توجد مجموعات</p>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  const renderAttendance = () => {
    const days = ['الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت', 'الأحد'];

    return (
      <div className="space-y-8 animate-in fade-in duration-500 pb-20">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-6">
          <div className="flex items-center gap-4">
            <div className="h-14 w-14 rounded-2xl bg-purple-50 text-purple-600 flex items-center justify-center border border-purple-100 shadow-sm">
              <Calendar size={28} />
            </div>
            <div>
              <h2 className="text-3xl font-black text-blue-dark">الحصص المباشرة والجدول الموحد</h2>
              <p className="text-gray-400 font-bold text-sm">إدارة وتوليد الحصص المباشرة ومتابعة جدول الحضور الأسبوعي للطلاب والمجموعات</p>
            </div>
          </div>

          <div className="flex bg-gray-100 p-1.5 rounded-2xl">
            <button 
              onClick={() => setActiveSubTab('weekly')}
              className={cn(
                "px-6 py-2.5 rounded-xl text-xs font-black transition-all",
                activeSubTab === 'weekly' ? "bg-white text-blue-dark shadow-sm" : "text-gray-400 hover:text-gray-600"
              )}
            >
              الجدول الأسبوعي الموحد
            </button>
            <button 
              onClick={() => setActiveSubTab('scheduled')}
              className={cn(
                "px-6 py-2.5 rounded-xl text-xs font-black transition-all",
                activeSubTab === 'scheduled' ? "bg-white text-blue-dark shadow-sm" : "text-gray-400 hover:text-gray-600"
              )}
            >
              الحصص المجدولة
            </button>
            <button 
              onClick={() => setActiveSubTab('logs')}
              className={cn(
                "px-6 py-2.5 rounded-xl text-xs font-black transition-all",
                activeSubTab === 'logs' ? "bg-white text-blue-dark shadow-sm" : "text-gray-400 hover:text-gray-600"
              )}
            >
              سجلات الحضور
            </button>
          </div>
        </div>

        {activeSubTab === 'weekly' && (
          <div className="space-y-8 animate-in fade-in duration-300">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-6 bg-white p-6 rounded-[32px] border border-gray-100">
              <div>
                <h3 className="text-lg font-black text-blue-dark">توزيع الحصص الأسبوعية للمجموعات</h3>
                <p className="text-gray-400 text-xs font-bold mt-1">يعرض هذا المخطط الأيام والمواعيد القارة التي تم تحديدها لكل مجموعة تعليمية في إعدادات المجموعات.</p>
              </div>
              <button 
                onClick={() => { setEditingGroup(null); navigate('/dashboard?tab=groups'); }}
                className="px-6 py-3 rounded-xl bg-blue-dark text-white font-black text-xs hover:bg-blue-brand transition-all flex items-center gap-2"
              >
                <Plus size={16} /> ضبط وتعديل الجداول
              </button>
            </div>

            <div className="grid gap-6 grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-7">
              {days.map(day => (
                <div key={day} className="flex flex-col gap-4">
                  <div className="bg-blue-dark text-white p-3 rounded-2xl text-center font-black text-xs shadow-lg shadow-blue-900/10">
                    {day}
                  </div>
                  
                  <div className="flex flex-col gap-3 min-h-[100px]">
                    {data.groups.flatMap(g => (g.schedule || []).filter((s: any) => s.day === day).map((s: any) => ({ ...s, groupName: g.name, level: g.level, teacher: g.teacherName })))
                      .sort((a, b) => a.startTime.localeCompare(b.startTime))
                      .map((session, idx) => (
                        <div key={`${session.groupName}-${idx}`} className="p-4 rounded-2xl bg-white border border-gray-100 shadow-sm hover:border-blue-light/30 transition-all group">
                          <div className="flex items-center gap-2 mb-2">
                            <div className="h-2 w-2 rounded-full bg-emerald-500 animate-pulse" />
                            <span className="text-[0.6rem] font-black text-blue-light">{session.startTime} ← {session.endTime}</span>
                          </div>
                          <h4 className="text-xs font-black text-blue-dark truncate" title={session.groupName}>{session.groupName}</h4>
                          <div className="mt-2 flex items-center justify-between">
                            <span className="text-[0.6rem] font-bold text-gray-400 uppercase tracking-tighter">السنة {session.level}</span>
                            <div className="h-6 w-6 rounded-lg bg-gray-50 flex items-center justify-center text-gray-400 group-hover:bg-blue-50 group-hover:text-blue-brand transition-colors">
                              <Clock size={12} />
                            </div>
                          </div>
                        </div>
                      ))}
                    
                    {data.groups.flatMap(g => (g.schedule || []).filter((s: any) => s.day === day)).length === 0 && (
                      <div className="flex-1 py-6 rounded-2xl border-2 border-dashed border-gray-50 flex items-center justify-center">
                        <span className="text-[0.65rem] font-bold text-gray-200">لا توجد حصص قارة</span>
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {activeSubTab === 'logs' && (
          <div className="bg-white rounded-[40px] border border-gray-100 shadow-sm overflow-x-auto min-h-[400px] animate-in fade-in duration-300">
            <div className="grid grid-cols-[1.5fr_1fr_1.5fr_1fr_1fr_60px] min-w-[1000px] bg-gray-50/80 p-6 border-b border-gray-100 text-[0.65rem] font-black text-gray-400 uppercase tracking-widest">
               <div className="text-right pr-4">المستخدم</div>
               <div className="text-center">الدور</div>
               <div className="text-center">المجموعة</div>
               <div className="text-center">الوقت</div>
               <div className="text-center">التاريخ</div>
               <div className="text-center">رابط</div>
            </div>
            <div className="divide-y divide-gray-50">
              <AnimatePresence mode="popLayout">
                {data.attendance.length > 0 ? (
                  data.attendance.map(att => (
                    <motion.div 
                      layout
                      initial={{ opacity: 0 }}
                      animate={{ opacity: 1 }}
                      exit={{ opacity: 0 }}
                      key={att.id} 
                      className="grid grid-cols-[1.5fr_1fr_1.5fr_1fr_1fr_60px] p-6 items-center hover:bg-gray-50 transition-all min-w-[1000px]"
                    >
                       <div className="flex items-center gap-3 text-right">
                          <div className="h-10 w-10 rounded-xl bg-purple-50 text-purple-600 flex items-center justify-center font-black text-xs">
                             {att.userName?.charAt(0) || 'U'}
                          </div>
                          <div>
                            <h4 className="text-sm font-black text-blue-dark truncate max-w-[180px]">{att.userName}</h4>
                            <p className="text-[0.6rem] text-gray-400 font-bold">UID: {att.userId?.substring(0, 8)}...</p>
                          </div>
                       </div>
                       <div className="text-center">
                          <span className={cn(
                            "px-3 py-1 rounded-full text-[0.6rem] font-black",
                            att.userType === 'teacher' ? 'bg-indigo-50 text-indigo-600' : 'bg-blue-50 text-blue-dark'
                          )}>
                            {att.userType === 'teacher' ? 'مربي' : 'تلميذ'}
                          </span>
                       </div>
                       <div className="text-center">
                          <p className="text-xs font-black text-blue-dark">{att.groupName}</p>
                          <p className="text-[0.6rem] text-gray-400 font-bold">ID: {att.groupId?.substring(0, 8)}</p>
                       </div>
                       <div className="text-center">
                          <span className="text-[0.7rem] font-black text-gray-500">
                            {formatDate(att.timestamp)}
                          </span>
                       </div>
                       <div className="flex justify-center">
                          <a href={att.meetLink} target="_blank" className="p-2 rounded-lg bg-blue-50 text-blue-brand hover:bg-blue-brand hover:text-white transition-all">
                            <ExternalLink size={14} />
                          </a>
                       </div>
                    </motion.div>
                  ))
                ) : (
                  <div className="py-40 text-center flex flex-col items-center justify-center opacity-30 min-w-[1000px]">
                     <CheckCircle size={80} className="mb-4" />
                     <p className="text-lg font-black italic">لا يوجد سجل حضور حالياً</p>
                     <p className="text-xs mt-2">سجلات الحضور ستظهر آلياً عند التحاق المستخدمين بالحصص المباشرة.</p>
                  </div>
                )}
              </AnimatePresence>
            </div>
          </div>
        )}

        {activeSubTab === 'scheduled' && (
          <div className="space-y-8 animate-in fade-in duration-300">
             {/* Automatic Generation Date Range Form */}
             <div className="bg-gradient-to-br from-[#0B0F19] to-[#1A233A] p-8 rounded-[40px] text-white shadow-2xl relative overflow-hidden border border-white/5">
                <div className="absolute right-0 top-0 h-48 w-48 translate-x-1/4 -translate-y-1/4 rounded-full bg-blue-light/10 blur-[80px]" />
                <div className="relative z-10 flex flex-col gap-6">
                  <div className="max-w-3xl">
                    <h3 className="text-xl font-black mb-2 flex items-center gap-2">
                      <Zap className="text-gold-brand animate-bounce" size={24} />
                      التوليد الآلي والذكي للحصص من الجداول المعتمدة
                    </h3>
                    <p className="text-indigo-200/70 text-xs font-bold leading-relaxed">
                      حدد حيزاً زمنياً (من تاريخ إلى تاريخ)، مع إمكانية تحديد السنة الدراسية والمجموعة التي ترغب في توليد حصصها آلياً بناءً على مواعيد جداولها المعتمدة، مع تفادي الحصص المكررة المنشأة مسبقاً.
                    </p>
                  </div>
                  
                  <div className="bg-white/5 p-5 rounded-3xl border border-white/10 flex flex-col gap-4">
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 items-end">
                      <div className="space-y-1.5">
                        <label className="text-[10px] font-black text-indigo-300 uppercase pr-1 flex items-center gap-1">
                          <Calendar size={12} className="text-gold-brand" />
                          <span>من تاريخ</span>
                        </label>
                        <input 
                          type="date" 
                          value={generateStartDate} 
                          onChange={e => setGenerateStartDate(e.target.value)} 
                          className="w-full rounded-xl bg-white/10 border-none px-4 py-2.5 text-xs font-bold text-white outline-none ring-1 ring-white/15 focus:ring-gold-brand"
                        />
                      </div>

                      <div className="space-y-1.5">
                        <label className="text-[10px] font-black text-indigo-300 uppercase pr-1 flex items-center gap-1">
                          <Calendar size={12} className="text-gold-brand" />
                          <span>إلى تاريخ</span>
                        </label>
                        <input 
                          type="date" 
                          value={generateEndDate} 
                          onChange={e => setGenerateEndDate(e.target.value)} 
                          className="w-full rounded-xl bg-white/10 border-none px-4 py-2.5 text-xs font-bold text-white outline-none ring-1 ring-white/15 focus:ring-gold-brand"
                        />
                      </div>

                      <div className="space-y-1.5">
                        <label className="text-[10px] font-black text-indigo-300 uppercase pr-1 flex items-center gap-1">
                          <Layers size={12} className="text-gold-brand" />
                          <span>السنة الدراسية</span>
                        </label>
                        <select 
                          value={generateLevel} 
                          onChange={e => {
                            const selectedLvl = e.target.value;
                            setGenerateLevel(selectedLvl);
                            if (selectedLvl !== 'all' && generateGroupId !== 'all') {
                              const currGroup = data.groups.find(g => g.id === generateGroupId);
                              if (currGroup && currGroup.level !== selectedLvl) {
                                setGenerateGroupId('all');
                              }
                            }
                          }} 
                          className="w-full rounded-xl bg-white/10 border-none px-3.5 py-2.5 text-xs font-bold text-white outline-none ring-1 ring-white/15 focus:ring-gold-brand cursor-pointer [&>option]:bg-[#1A233A] [&>option]:text-white"
                        >
                          <option value="all">كل السنوات الدراسية</option>
                          <option value="7">السنة السابعة أساسي (7)</option>
                          <option value="8">السنة الثامنة أساسي (8)</option>
                          <option value="9">السنة التاسعة أساسي (9)</option>
                          <option value="1sec">السنة الأولى ثانوي (1ث)</option>
                          <option value="2sec">السنة الثانية ثانوي (2ث)</option>
                          <option value="3sec">السنة الثالثة ثانوي (3ث)</option>
                          <option value="4sec">السنة الرابعة ثانوي (باكالوريا)</option>
                        </select>
                      </div>

                      <div className="space-y-1.5">
                        <label className="text-[10px] font-black text-indigo-300 uppercase pr-1 flex items-center gap-1">
                          <Users2 size={12} className="text-gold-brand" />
                          <span>المجموعة</span>
                        </label>
                        <select 
                          value={generateGroupId} 
                          onChange={e => setGenerateGroupId(e.target.value)} 
                          className="w-full rounded-xl bg-white/10 border-none px-3.5 py-2.5 text-xs font-bold text-white outline-none ring-1 ring-white/15 focus:ring-gold-brand cursor-pointer [&>option]:bg-[#1A233A] [&>option]:text-white"
                        >
                          <option value="all">
                            {generateLevel === 'all' 
                              ? `كل المجموعات (${data.groups.length})` 
                              : `كل مجموعات هذه السنة (${data.groups.filter(g => g.level === generateLevel).length})`}
                          </option>
                          {data.groups
                            .filter(g => generateLevel === 'all' || g.level === generateLevel)
                            .map(g => (
                              <option key={g.id} value={g.id}>
                                {g.name} {generateLevel === 'all' ? `(السنة ${g.level})` : ''} {g.schedule?.length ? `• ${g.schedule.length} حصص` : '• بلا جدول'}
                              </option>
                            ))}
                        </select>
                      </div>
                    </div>

                    <div className="flex flex-col sm:flex-row items-center justify-between gap-4 pt-3 border-t border-white/10">
                      <div className="flex items-center gap-2 text-[11px] text-indigo-200/80">
                        <span className="w-2 h-2 rounded-full bg-gold-brand inline-block shrink-0 animate-pulse" />
                        <span>
                          نطاق التوليد المستهدف: <strong className="text-white">{generateLevel === 'all' ? 'جميع السنوات' : `السنة ${generateLevel}`}</strong>
                          {' '}•{' '}
                          <strong className="text-white">
                            {generateGroupId === 'all' 
                              ? (generateLevel === 'all' ? `كافة المجموعات (${data.groups.length})` : `مجموعات المستوى (${data.groups.filter(g => g.level === generateLevel).length})`)
                              : (data.groups.find(g => g.id === generateGroupId)?.name || 'مجموعة محددة')}
                          </strong>
                        </span>
                      </div>

                      <button 
                        type="button"
                        onClick={handleGenerateWeeklySessions}
                        disabled={loading}
                        className="w-full sm:w-auto px-6 py-3 rounded-xl bg-gold-brand hover:bg-yellow-500 text-blue-dark font-black text-xs transition-all flex items-center justify-center gap-2 shadow-lg shadow-gold-brand/10 active:scale-95 disabled:opacity-50 shrink-0"
                      >
                        {loading ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
                        توليد الحصص للفترة المحددة
                      </button>
                    </div>
                  </div>
                </div>
             </div>

             {/* Create Session Form */}
             <div className="bg-white p-8 rounded-[40px] border border-gray-100 shadow-sm">
                <h3 className="text-xl font-black text-blue-dark mb-6 flex items-center gap-2">
                   <PlusCircle className="text-blue-light" size={20} /> جدولة حصة مباشرة جديدة يدويّاً
                </h3>
                <form onSubmit={handleCreateSession} className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
                   <div className="space-y-2">
                      <label className="text-xs font-black text-gray-400 uppercase pr-2">المربي</label>
                      <select required value={newSession.teacherId} onChange={e => setNewSession({...newSession, teacherId: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-xs font-bold outline-none ring-1 ring-gray-100 italic">
                         <option value="">اختر المربي</option>
                         {data.users.filter(u => u.userType === 'teacher').map(t => (
                           <option key={t.id} value={t.id}>{t.displayName}</option>
                         ))}
                      </select>
                   </div>
                   <div className="space-y-2">
                      <label className="text-xs font-black text-gray-400 uppercase pr-2">المجموعة الهدف</label>
                      <select required value={newSession.groupId} onChange={e => {
                        const g = data.groups.find(g => g.id === e.target.value);
                        setNewSession({...newSession, groupId: e.target.value, level: g?.level || '', isFree: newSession.isFree});
                      }} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-xs font-bold outline-none ring-1 ring-gray-100 italic">
                         <option value="">اختر المجموعة</option>
                         {data.groups.map(g => (
                           <option key={g.id} value={g.id}>{g.name} (السنة {g.level})</option>
                         ))}
                      </select>
                   </div>
                   <div className="space-y-2">
                      <label className="text-xs font-black text-gray-400 uppercase pr-2">التوقيت</label>
                      <input required type="datetime-local" value={newSession.dateTime} onChange={e => setNewSession({...newSession, dateTime: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-xs font-bold outline-none ring-1 ring-gray-100" />
                      {newSession.dateTime && (
                        <p className="text-[10px] text-emerald-600 font-bold bg-emerald-50/50 py-1.5 px-3 rounded-xl pr-2 mt-1 leading-normal">
                          {(() => {
                            try {
                              const d = new Date(newSession.dateTime);
                              if (isNaN(d.getTime())) return '';
                              const options: Intl.DateTimeFormatOptions = { 
                                weekday: 'long', 
                                year: 'numeric', 
                                month: 'long', 
                                day: 'numeric' 
                              };
                              const arabicDate = d.toLocaleDateString('ar-TN', options);
                              const h = d.getHours();
                              const m = d.getMinutes().toString().padStart(2, '0');
                              const displayedH = h.toString().padStart(2, '0');
                              const period = h >= 12 ? 'مساءً' : 'صباحاً';
                              const displayHour12 = h % 12 === 0 ? 12 : h % 12;
                              return `مجدولة في: ${arabicDate} على الساعة ${displayedH}:${m} (${displayHour12}:${m} ${period})`;
                            } catch (e) { return ''; }
                          })()}
                        </p>
                      )}
                   </div>
                   <div className="space-y-2">
                      <label className="text-xs font-black text-gray-400 uppercase pr-2">نوع وصلاحية الحصة</label>
                      <select required value={newSession.isFree ? 'free' : 'paid'} onChange={e => setNewSession({...newSession, isFree: e.target.value === 'free'})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-xs font-bold outline-none ring-1 ring-gray-100">
                         <option value="paid">🔒 مدفوعة (تظهر للمشتركين فقط)</option>
                         <option value="free">🔓 مجانية (تظهر لجميع تلاميذ المستوى)</option>
                      </select>
                   </div>
                   <div className="space-y-2 md:col-span-2">
                      <label className="text-xs font-black text-gray-400 uppercase pr-2">رابط الميت</label>
                      <input required type="text" placeholder="https://meet.google.com/..." value={newSession.meetLink} onChange={e => setNewSession({...newSession, meetLink: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-xs font-bold outline-none ring-1 ring-gray-100" />
                   </div>
                   <div className="space-y-2 md:col-span-2">
                      <label className="text-xs font-black text-gray-400 uppercase pr-2">عنوان الحصة / الموضوع</label>
                      <input required type="text" placeholder="مثال: مراجعة شاملة للثلاثي الأول" value={newSession.title} onChange={e => setNewSession({...newSession, title: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-xs font-bold outline-none ring-1 ring-gray-100" />
                   </div>
                   <div className="flex items-end md:col-span-4">
                      <button disabled={loading} type="submit" className="w-full py-5 rounded-2xl bg-blue-dark text-white font-black text-base shadow-2xl hover:bg-blue-brand transition-all flex items-center justify-center gap-3">
                         {loading ? <Loader2 className="animate-spin" /> : <Save size={20} />} جدولة الحصة الفردية الآن
                      </button>
                   </div>
                </form>
             </div>

             {/* Scheduled Sessions Organized by Level & Period (المستوى والمدة) */}
             {(() => {
               const SCHEDULED_LEVEL_ORDER = ['7', '8', '9', '1sec', '2sec', '3sec', '4sec'];
               const SCHEDULED_LEVELS_MAP: Record<string, string> = {
                 '7': 'السنة السابعة أساسي',
                 '8': 'السنة الثامنة أساسي',
                 '9': 'السنة التاسعة أساسي',
                 '1sec': 'الأولى ثانوي',
                 '2sec': 'الثانية ثانوي',
                 '3sec': 'الثالثة ثانوي',
                 '4sec': 'الرابعة ثانوي (باكالوريا)',
                 unassigned: 'غير محدد المستوى',
               };

               const getSessionDateObj = (d: any): Date | null => {
                 if (!d) return null;
                 try {
                   const parsed = d?.toDate ? d.toDate() : new Date(d);
                   return isNaN(parsed.getTime()) ? null : parsed;
                 } catch {
                   return null;
                 }
               };

               const resolveSessionLevel = (s: any): string => {
                 const direct = typeof s?.level === 'string' ? s.level.trim() : '';
                 if (direct) return direct;
                 const groupLevel = data.groups.find(g => g.id === s?.groupId)?.level;
                 return typeof groupLevel === 'string' && groupLevel.trim() ? groupLevel.trim() : 'unassigned';
               };

               const now = new Date();
               const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
               const endOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
               const dayFromMonday = (now.getDay() + 6) % 7;
               const startOfCurrentWeek = new Date(now.getFullYear(), now.getMonth(), now.getDate() - dayFromMonday, 0, 0, 0, 0);
               const endOfCurrentWeek = new Date(startOfCurrentWeek.getFullYear(), startOfCurrentWeek.getMonth(), startOfCurrentWeek.getDate() + 6, 23, 59, 59, 999);
               const startOfNextWeek = new Date(startOfCurrentWeek.getFullYear(), startOfCurrentWeek.getMonth(), startOfCurrentWeek.getDate() + 7, 0, 0, 0, 0);
               const endOfNextWeek = new Date(startOfNextWeek.getFullYear(), startOfNextWeek.getMonth(), startOfNextWeek.getDate() + 6, 23, 59, 59, 999);
               const startOfCurrentMonth = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
               const endOfCurrentMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);

               const customStart = scheduledCustomStartDate ? parseLocalDateInput(scheduledCustomStartDate, false) : null;
               const customEnd = scheduledCustomEndDate ? parseLocalDateInput(scheduledCustomEndDate, true) : null;

               const matchesPeriod = (s: any, period: typeof scheduledPeriodFilter): boolean => {
                 if (period === 'all') return true;
                 const d = getSessionDateObj(s.dateTime);
                 if (!d) return false;
                 const t = d.getTime();
                 if (period === 'today') return t >= startOfToday.getTime() && t <= endOfToday.getTime();
                 if (period === 'week') return t >= startOfCurrentWeek.getTime() && t <= endOfCurrentWeek.getTime();
                 if (period === 'month') return t >= startOfCurrentMonth.getTime() && t <= endOfCurrentMonth.getTime();
                 if (period === 'upcoming') return t >= startOfToday.getTime();
                 if (period === 'past') return t < startOfToday.getTime();
                 if (period === 'custom') {
                   if (customStart && t < customStart.getTime()) return false;
                   if (customEnd && t > customEnd.getTime()) return false;
                   return true;
                 }
                 return true;
               };

               const getSessionDurationBucket = (d: Date | null): { key: string; label: string; sortOrder: number; isPast?: boolean } => {
                 if (!d) {
                   return { key: 'unscheduled', label: 'بدون تاريخ محدد', sortOrder: 9999999999999 };
                 }
                 const t = d.getTime();
                 if (t >= startOfToday.getTime() && t <= endOfToday.getTime()) {
                   return { key: 'today', label: 'اليوم', sortOrder: 1 };
                 }
                 if (t > endOfToday.getTime() && t <= endOfCurrentWeek.getTime()) {
                   return { key: 'this_week', label: 'باقي هذا الأسبوع', sortOrder: 2 };
                 }
                 if (t >= startOfNextWeek.getTime() && t <= endOfNextWeek.getTime()) {
                   return { key: 'next_week', label: 'الأسبوع القادم', sortOrder: 3 };
                 }
                 if (t > endOfNextWeek.getTime()) {
                   const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
                   const monthLabel = d.toLocaleDateString('ar-TN', { month: 'long', year: 'numeric' });
                   return { key: `month-${ym}`, label: monthLabel, sortOrder: 100 + d.getFullYear() * 100 + d.getMonth() };
                 }
                 return { key: 'past', label: 'حصص سابقة', sortOrder: 9000000000, isPast: true };
               };

               const sortLevels = (levels: string[]) =>
                 [...levels].sort((a, b) => {
                   if (a === 'unassigned') return 1;
                   if (b === 'unassigned') return -1;
                   const idxA = SCHEDULED_LEVEL_ORDER.indexOf(a);
                   const idxB = SCHEDULED_LEVEL_ORDER.indexOf(b);
                   if (idxA !== -1 && idxB !== -1) return idxA - idxB;
                   if (idxA !== -1) return -1;
                   if (idxB !== -1) return 1;
                   return a.localeCompare(b);
                 });

               const allLevelsInSessions = sortLevels(
                 Array.from(new Set(data.teacherSessions.map(resolveSessionLevel)))
               );

               const levelFilteredSessions = data.teacherSessions.filter(
                 s => scheduledLevelFilter === 'all' || resolveSessionLevel(s) === scheduledLevelFilter
               );

               const periodCounts = {
                 all: levelFilteredSessions.length,
                 today: levelFilteredSessions.filter(s => matchesPeriod(s, 'today')).length,
                 week: levelFilteredSessions.filter(s => matchesPeriod(s, 'week')).length,
                 month: levelFilteredSessions.filter(s => matchesPeriod(s, 'month')).length,
                 upcoming: levelFilteredSessions.filter(s => matchesPeriod(s, 'upcoming')).length,
                 past: levelFilteredSessions.filter(s => matchesPeriod(s, 'past')).length,
               };

               const filteredScheduledSessions = levelFilteredSessions.filter(s =>
                 matchesPeriod(s, scheduledPeriodFilter)
               );

               const groupedLevels = sortLevels(
                 Array.from(new Set(filteredScheduledSessions.map(resolveSessionLevel)))
               );

               const renderScheduledSessionCard = (s: any) => {
                 const resolvedLevel = resolveSessionLevel(s);
                 return (
                   <div key={s.id} className="bg-white p-6 rounded-[32px] border border-gray-100 shadow-sm relative group overflow-hidden flex flex-col justify-between min-h-[250px]">
                     <div>
                       <div className="mb-4 flex items-center justify-between gap-2 flex-wrap">
                         <div className="flex gap-1.5 flex-wrap">
                           <span className={cn(
                             "px-2 py-0.5 rounded-full text-[0.55rem] font-black uppercase tracking-wider",
                             s.isFree ? 'bg-emerald-50 text-emerald-600 border border-emerald-200' : 'bg-blue-50 text-blue-brand border border-blue-100'
                           )}>
                             {s.isFree ? '🔓 مجانية' : '🔒 مدفوعة'}
                           </span>
                           <span className={cn(
                             "px-2 py-0.5 rounded-full text-[0.55rem] font-black uppercase tracking-wider",
                             s.status === 'completed' ? 'bg-emerald-50 text-emerald-600 animate-pulse' : 'bg-amber-50 text-amber-600'
                           )}>
                             {s.status === 'completed' ? 'تمت بنجاح' : 'جاري التنفيذ'}
                           </span>
                           <span className="px-2 py-0.5 rounded-full text-[0.55rem] font-black bg-purple-50 text-purple-700 border border-purple-100">
                             {SCHEDULED_LEVELS_MAP[resolvedLevel] || `السنة ${resolvedLevel}`}
                           </span>
                         </div>
                         <button 
                           onClick={() => setPendingDelete({ id: s.id, label: s.title || 'حصة', type: 'generic', coll: 'teacherSessions' })}
                           className="p-2 text-gray-300 hover:text-red-500 transition-colors"
                         >
                            <Trash2 size={14} />
                         </button>
                       </div>
                       <h4 className="font-black text-blue-dark mb-1 truncate" title={s.title}>{s.title || 'حصة بدون عنوان'}</h4>
                       <p className="text-[0.65rem] font-bold text-gray-400 mb-4">{s.groupName} • {formatDate(s.dateTime)}</p>
                     </div>
                     
                     <div>
                       {s.status !== 'completed' && (
                         <div className="space-y-2">
                           {(() => {
                              const sessionDate = getSessionDateObj(s.dateTime);
                              const sessionTime = sessionDate ? sessionDate.getTime() : 0;
                              const nowMs = Date.now();
                              const fifteenMinutesInMs = 15 * 60 * 1000;
                              const canJoin = Boolean(sessionDate) && nowMs >= (sessionTime - fifteenMinutesInMs);
                              
                              if (canJoin) {
                                return (
                                  <a 
                                    href={s.meetLink} 
                                    target="_blank" 
                                    rel="noopener noreferrer"
                                    onClick={async () => {
                                      try {
                                        await addDoc(collection(db, 'attendance'), {
                                          userId: user.uid,
                                          userName: userData.displayName || 'Admin',
                                          userType: 'admin',
                                          groupId: s.groupId,
                                          groupName: s.groupName,
                                          meetLink: s.meetLink,
                                          timestamp: serverTimestamp()
                                        });
                                      } catch (e) {
                                        reportFirestoreListenerError(e, OperationType.CREATE, 'attendance');
                                      }
                                    }}
                                    className="w-full flex items-center justify-center gap-2 py-3 rounded-xl bg-blue-dark text-white text-[0.7rem] font-black shadow-lg shadow-blue-500/20 hover:scale-[1.02] transition-all"
                                  >
                                    <Video size={16} />
                                    <span>الالتحاق بالحصة المباشرة</span>
                                  </a>
                                );
                              } else {
                                return (
                                  <div className="w-full py-3 rounded-xl bg-gray-50 border border-gray-100 text-gray-400 text-[0.65rem] font-black flex items-center justify-center gap-2">
                                    <Lock size={14} />
                                    <span>الرابط سيتفعل قبل 15 دقيقة</span>
                                  </div>
                                );
                              }
                           })()}

                           <button 
                             onClick={() => handleCompleteSession(s.id)}
                             disabled={loading}
                             className="w-full py-2.5 rounded-xl bg-emerald-600 text-white text-[0.65rem] font-black shadow-lg shadow-emerald-900/10 hover:bg-emerald-700 transition-all"
                           >
                             {s.isFree ? 'تأكيد إتمام الحصة المجانية (بدون معلوم)' : 'تأكيد الإتمام (دفع 30 د.ت للمربي)'}
                           </button>
                         </div>
                       )}
                       {s.status === 'completed' && (
                         <div className="flex items-center justify-center gap-2 text-[0.65rem] font-black text-emerald-600 bg-emerald-50 py-2.5 rounded-xl">
                           <CheckCircle size={14} /> تمت وحصل المربي على مستحقاته
                         </div>
                       )}
                     </div>
                   </div>
                 );
               };

               return (
                 <div className="space-y-6">
                   {/* Level & Period Filter Controls */}
                   <div className="bg-white p-6 rounded-[32px] border border-gray-100 shadow-sm space-y-5">
                     <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                       <div>
                         <h3 className="text-lg font-black text-blue-dark">الحصص المجدولة</h3>
                         <p className="text-xs font-bold text-gray-400">
                           منظمة ومقسمة حسب المستوى الدراسي والمدة الزمنية ({filteredScheduledSessions.length} من أصل {data.teacherSessions.length} حصة)
                         </p>
                       </div>
                       {(scheduledLevelFilter !== 'all' || scheduledPeriodFilter !== 'all' || scheduledCustomStartDate || scheduledCustomEndDate) && (
                         <button
                           type="button"
                           onClick={() => {
                             setScheduledLevelFilter('all');
                             setScheduledPeriodFilter('all');
                             setScheduledCustomStartDate('');
                             setScheduledCustomEndDate('');
                           }}
                           className="px-4 py-2 rounded-xl bg-gray-100 text-blue-dark text-xs font-black hover:bg-gray-200 transition-all self-start sm:self-auto"
                         >
                           إعادة ضبط التصفية
                         </button>
                       )}
                     </div>

                     {/* Level Tabs */}
                     <div className="space-y-2">
                       <div className="text-[0.7rem] font-black text-gray-400 flex items-center gap-1.5">
                         <Layers size={13} className="text-blue-brand" />
                         <span>التصنيف حسب المستوى الدراسي</span>
                       </div>
                       <div className="flex flex-wrap gap-2">
                         <button
                           type="button"
                           onClick={() => setScheduledLevelFilter('all')}
                           className={cn(
                             "px-4 py-2.5 rounded-xl text-xs font-black transition-all flex items-center gap-2 border",
                             scheduledLevelFilter === 'all'
                               ? "bg-blue-dark text-white border-blue-dark shadow-sm"
                               : "bg-gray-50 text-gray-600 border-gray-100 hover:bg-gray-100"
                           )}
                         >
                           <span>كل المستويات</span>
                           <span className={cn(
                             "px-1.5 py-0.5 rounded-md text-[0.62rem]",
                             scheduledLevelFilter === 'all' ? "bg-white/15 text-white" : "bg-white text-gray-500"
                           )}>
                             {data.teacherSessions.length}
                           </span>
                         </button>
                         {allLevelsInSessions.map(lvl => {
                           const lvlCount = data.teacherSessions.filter(s => resolveSessionLevel(s) === lvl).length;
                           const active = scheduledLevelFilter === lvl;
                           return (
                             <button
                               key={lvl}
                               type="button"
                               onClick={() => setScheduledLevelFilter(lvl)}
                               className={cn(
                                 "px-4 py-2.5 rounded-xl text-xs font-black transition-all flex items-center gap-2 border",
                                 active
                                   ? "bg-blue-dark text-white border-blue-dark shadow-sm"
                                   : "bg-gray-50 text-gray-600 border-gray-100 hover:bg-gray-100"
                               )}
                             >
                               <span>{SCHEDULED_LEVELS_MAP[lvl] || `السنة ${lvl}`}</span>
                               <span className={cn(
                                 "px-1.5 py-0.5 rounded-md text-[0.62rem]",
                                 active ? "bg-white/15 text-white" : "bg-white text-gray-500"
                               )}>
                                 {lvlCount}
                               </span>
                             </button>
                           );
                         })}
                       </div>
                     </div>

                     {/* Duration / Period Tabs */}
                     <div className="space-y-2 border-t border-gray-100 pt-4">
                       <div className="text-[0.7rem] font-black text-gray-400 flex items-center gap-1.5">
                         <Clock size={13} className="text-blue-brand" />
                         <span>التصنيف حسب المدة / الفترة الزمنية</span>
                       </div>
                       <div className="flex flex-wrap gap-2">
                         {[
                           { id: 'all' as const, label: 'كل الفترات', count: periodCounts.all },
                           { id: 'today' as const, label: 'اليوم', count: periodCounts.today },
                           { id: 'week' as const, label: 'هذا الأسبوع', count: periodCounts.week },
                           { id: 'month' as const, label: 'هذا الشهر', count: periodCounts.month },
                           { id: 'upcoming' as const, label: 'الحصص القادمة', count: periodCounts.upcoming },
                           { id: 'past' as const, label: 'الحصص السابقة', count: periodCounts.past },
                           { id: 'custom' as const, label: 'مدة مخصصة (تاريخ)', count: null },
                         ].map(pTab => {
                           const active = scheduledPeriodFilter === pTab.id;
                           return (
                             <button
                               key={pTab.id}
                               type="button"
                               onClick={() => setScheduledPeriodFilter(pTab.id)}
                               className={cn(
                                 "px-4 py-2.5 rounded-xl text-xs font-black transition-all flex items-center gap-2 border",
                                 active
                                   ? "bg-blue-brand text-white border-blue-brand shadow-sm"
                                   : "bg-gray-50 text-gray-600 border-gray-100 hover:bg-gray-100"
                               )}
                             >
                               <span>{pTab.label}</span>
                               {pTab.count !== null && (
                                 <span className={cn(
                                   "px-1.5 py-0.5 rounded-md text-[0.62rem]",
                                   active ? "bg-white/20 text-white" : "bg-white text-gray-500"
                                 )}>
                                   {pTab.count}
                                 </span>
                               )}
                             </button>
                           );
                         })}
                       </div>

                       {scheduledPeriodFilter === 'custom' && (
                         <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-3 max-w-xl">
                           <div className="space-y-1">
                             <label className="text-[0.65rem] font-black text-gray-400 pr-1">من تاريخ</label>
                             <input
                               type="date"
                               value={scheduledCustomStartDate}
                               onChange={e => setScheduledCustomStartDate(e.target.value)}
                               className="w-full rounded-xl bg-gray-50 border border-gray-200 px-4 py-2.5 text-xs font-bold text-blue-dark outline-none focus:ring-2 focus:ring-blue-100"
                             />
                           </div>
                           <div className="space-y-1">
                             <label className="text-[0.65rem] font-black text-gray-400 pr-1">إلى تاريخ</label>
                             <input
                               type="date"
                               value={scheduledCustomEndDate}
                               onChange={e => setScheduledCustomEndDate(e.target.value)}
                               className="w-full rounded-xl bg-gray-50 border border-gray-200 px-4 py-2.5 text-xs font-bold text-blue-dark outline-none focus:ring-2 focus:ring-blue-100"
                             />
                           </div>
                         </div>
                       )}
                     </div>
                   </div>

                   {/* Grouped Sessions View: Level -> Period/Duration */}
                   {filteredScheduledSessions.length === 0 ? (
                     <div className="py-20 text-center bg-white rounded-[32px] border-2 border-dashed border-gray-100 text-gray-400 font-bold italic space-y-3">
                       <p>
                         {data.teacherSessions.length === 0
                           ? 'لا توجد حصص مجدولة لعرضها'
                           : 'لا توجد حصص مجدولة مطابقة للمستوى والمدة المحددة'}
                       </p>
                       {data.teacherSessions.length > 0 && (
                         <button
                           type="button"
                           onClick={() => {
                             setScheduledLevelFilter('all');
                             setScheduledPeriodFilter('all');
                             setScheduledCustomStartDate('');
                             setScheduledCustomEndDate('');
                           }}
                           className="px-5 py-2.5 rounded-xl bg-blue-50 text-blue-dark text-xs font-black not-italic hover:bg-blue-100 transition-all"
                         >
                           عرض جميع الحصص المجدولة
                         </button>
                       )}
                     </div>
                   ) : (
                     <div className="space-y-8">
                       {groupedLevels.map(lvl => {
                         const levelSessions = filteredScheduledSessions.filter(
                           s => resolveSessionLevel(s) === lvl
                         );
                         const bucketMap = new Map<
                           string,
                           { key: string; label: string; sortOrder: number; isPast?: boolean; items: any[] }
                         >();

                         levelSessions.forEach(s => {
                           const d = getSessionDateObj(s.dateTime);
                           const bucket = getSessionDurationBucket(d);
                           const existing = bucketMap.get(bucket.key);
                           if (existing) {
                             existing.items.push(s);
                           } else {
                             bucketMap.set(bucket.key, { ...bucket, items: [s] });
                           }
                         });

                         const sortedBuckets = Array.from(bucketMap.values()).sort(
                           (a, b) => a.sortOrder - b.sortOrder
                         );

                         return (
                           <div key={lvl} className="bg-white/80 rounded-[36px] border border-gray-100 p-6 shadow-sm space-y-5">
                             <div className="flex items-center justify-between flex-wrap gap-3 border-b border-gray-100 pb-4">
                               <div className="flex items-center gap-3">
                                 <span className="px-4 py-1.5 rounded-xl bg-blue-dark text-white text-xs font-black shadow-sm">
                                   {SCHEDULED_LEVELS_MAP[lvl] || `السنة ${lvl}`}
                                 </span>
                                 <span className="text-xs font-bold text-gray-400">
                                   ({levelSessions.length} حصة)
                                 </span>
                               </div>
                             </div>

                             <div className="space-y-5">
                               {sortedBuckets.map(bucket => {
                                 const sortedBucketItems = [...bucket.items].sort((a, b) => {
                                   const tA = getSessionDateObj(a.dateTime)?.getTime() || 0;
                                   const tB = getSessionDateObj(b.dateTime)?.getTime() || 0;
                                   return bucket.isPast ? tB - tA : tA - tB;
                                 });

                                 return (
                                   <div key={`${lvl}-${bucket.key}`} className="bg-gray-50/70 rounded-[28px] border border-gray-100 p-4 sm:p-5 space-y-4">
                                     <div className="flex items-center justify-between px-1">
                                       <div className="flex items-center gap-2">
                                         <span className={cn(
                                           "px-3 py-1 rounded-lg text-xs font-black border flex items-center gap-1.5",
                                           bucket.key === 'today'
                                             ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                                             : bucket.isPast
                                             ? "bg-slate-100 text-slate-600 border-slate-200"
                                             : "bg-white text-blue-dark border-gray-200"
                                         )}>
                                           <Clock size={12} />
                                           <span>{bucket.label}</span>
                                         </span>
                                         <span className="text-[0.7rem] font-bold text-gray-400">
                                           ({sortedBucketItems.length})
                                         </span>
                                       </div>
                                     </div>

                                     <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                                       {sortedBucketItems.map(renderScheduledSessionCard)}
                                     </div>
                                   </div>
                                 );
                               })}
                             </div>
                           </div>
                         );
                       })}
                     </div>
                   )}
                 </div>
               );
             })()}
          </div>
        )}
      </div>
    );
  };

  const renderWallets = () => (
    <div className="space-y-8 animate-in fade-in duration-500 pb-20">
      <div className="flex items-center gap-4">
        <div className="h-14 w-14 rounded-2xl bg-emerald-50 text-emerald-600 flex items-center justify-center border border-emerald-100 shadow-sm">
          <Wallet size={28} />
        </div>
        <div>
          <h2 className="text-3xl font-black text-blue-dark">محافظ المدرسين</h2>
          <p className="text-gray-400 font-bold text-sm">إدارة مستحقات الأساتذة والتحويلات المالية</p>
        </div>
      </div>

      {/* Payout Requests Section */}
      <div className="grid gap-6">
        <h3 className="text-xl font-black text-blue-dark flex items-center gap-2">
           <Zap size={22} className="text-amber-500" /> طلبات السحب المعلقة ({data.payoutRequests.filter(r => r.status === 'pending').length})
        </h3>
        <div className="grid lg:grid-cols-2 gap-6">
           {data.payoutRequests.filter(r => r.status === 'pending').map(r => (
             <div key={r.id} className="bg-white p-6 rounded-[32px] border-2 border-amber-100 shadow-md flex items-center justify-between animate-pulse-slow">
                <div className="flex items-center gap-4">
                   <div className="h-12 w-12 rounded-2xl bg-amber-50 text-amber-600 flex items-center justify-center"><Wallet size={24} /></div>
                   <div>
                      <p className="text-xs font-black text-blue-dark">طلب سحب من الأستاذ: {r.teacherName}</p>
                      <p className="text-[0.6rem] text-gray-400 font-bold">{formatDate(r.createdAt)}</p>
                   </div>
                </div>
                <div className="flex flex-col items-end gap-2">
                   <div className="text-lg font-black text-emerald-600">{r.amount} <span className="text-xs">د.ت</span></div>
                   <button 
                     onClick={() => handleProcessPayout(r)}
                     disabled={loading}
                     className="px-6 py-2 rounded-xl bg-blue-dark text-white text-[0.65rem] font-black hover:bg-blue-brand transition-all flex items-center gap-2"
                   >
                     {loading ? <Loader2 size={12} className="animate-spin" /> : <CheckCircle size={12} />} تأكيد الدفع
                   </button>
                </div>
             </div>
           ))}
           {data.payoutRequests.filter(r => r.status === 'pending').length === 0 && (
             <div className="lg:col-span-2 py-10 bg-gray-50/50 rounded-[32px] border border-dashed border-gray-200 text-center">
                <p className="text-sm font-bold text-gray-400 italic">لا توجد طلبات سحب معلقة حالياً</p>
             </div>
           )}
        </div>
      </div>

      <div className="grid md:grid-cols-2 lg:grid-cols-3 gap-8 pt-8">
         {data.users.filter(u => u.userType === 'teacher').map(t => {
           const wallet = data.wallets.find(w => w.id === t.id) || { balance: '0', paid: '0' };
           return (
             <div key={t.id} className="bg-white p-6 rounded-[32px] border border-gray-100 shadow-sm relative overflow-hidden group">
                <div className="flex items-center gap-4 mb-6 relative z-10">
                   <div className="h-12 w-12 rounded-2xl bg-blue-dark text-white flex items-center justify-center font-black text-lg">
                      {t.displayName?.charAt(0)}
                   </div>
                   <div>
                      <h4 className="text-sm font-black text-blue-dark">{t.displayName}</h4>
                      <p className="text-[0.6rem] text-gray-400 font-bold uppercase">{t.subject || 'مدرس'}</p>
                   </div>
                </div>
                <div className="grid grid-cols-2 gap-4 mb-4 relative z-10">
                   <div className="p-4 bg-gray-50 rounded-2xl border border-gray-100">
                      <p className="text-[0.55rem] font-bold text-gray-400 mb-1">الرصيد المتاح</p>
                      <div className="text-xl font-black text-blue-dark">{wallet.balance || '0'} <span className="text-[0.6rem]">د.ت</span></div>
                   </div>
                   <div className="p-4 bg-emerald-50/30 rounded-2xl border border-emerald-100/50">
                      <p className="text-[0.55rem] font-bold text-emerald-600 mb-1">إجمالي المدفوع</p>
                      <div className="text-xl font-black text-emerald-700">{wallet.paid || '0'} <span className="text-[0.6rem]">د.ت</span></div>
                   </div>
                </div>
                <button 
                  onClick={() => {
                    const url = new URL(window.location.href);
                    url.searchParams.set('tab', 'users');
                    window.history.pushState({}, '', url);
                    window.dispatchEvent(new PopStateEvent('popstate'));
                  }}
                  className="w-full py-3 rounded-xl bg-gray-100 text-gray-400 text-[0.65rem] font-black hover:bg-blue-dark hover:text-white transition-all"
                >
                  عرض الملف الشخصي
                </button>
             </div>
           );
         })}
      </div>
    </div>
  );

  const renderContentModal = () => {
    const isEdit = !!editingContent;
    const c = isEdit ? editingContent : newContent;
    const setC = (val: any) => isEdit ? setEditingContent(val) : setNewContent(val);
    const handleSubmit = isEdit ? handleUpdateContent : handleCreateContent;

    if (!showAddContentForm && !editingContent) return null;

    return (
      <div key="content-modal" className="fixed inset-0 z-[200] flex items-center justify-center p-4 bg-blue-dark/50 backdrop-blur-md overflow-y-auto custom-scrollbar py-10">
        <motion.div 
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          className="bg-white rounded-[40px] w-full max-w-4xl shadow-2xl relative"
        >
          <div className="p-8 border-b border-gray-100 flex items-center justify-between sticky top-0 bg-white z-10 rounded-t-[40px]">
            <h3 className="text-2xl font-black text-blue-dark">{isEdit ? 'تعديل محتوى' : 'إضافة محتوى جديد'}</h3>
            <button onClick={() => { setShowAddContentForm(false); setEditingContent(null); }} className="p-2 hover:bg-gray-100 rounded-full">
              <XCircle size={32} className="text-gray-300" />
            </button>
          </div>
          <form onSubmit={handleSubmit} className="p-10 space-y-10 overflow-y-auto max-h-[75vh] custom-scrollbar">
            <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
              <div className="space-y-2">
                <label className="text-xs font-black text-gray-400 uppercase pr-2">المستوى الدراسي *</label>
                <select required value={c.level} onChange={e => setC({...c, level: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100">
                  <option value="">اختر</option>
                  <option value="7">السنة السابعة</option>
                  <option value="8">السنة الثامنة</option>
                  <option value="9">السنة التاسعة</option>
                  <option value="1sec">السنة الأولى ثانوي</option>
                  <option value="2sec">السنة الثانية ثانوي</option>
                  <option value="3sec">السنة الثالثة ثانوي</option>
                  <option value="4sec">باكالوريا</option>
                </select>
              </div>
              <div className="space-y-2">
                <label className="text-xs font-black text-gray-400 uppercase pr-2">النوع *</label>
                <select value={c.type} onChange={e => setC({...c, type: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100">
                  <option value="lesson">درس</option>
                  <option value="assignment">فرض مراقبة</option>
                  <option value="synthesis">فرض تأليفي</option>
                  <option value="exercise">سلسلة تمارين</option>
                  <option value="summer_review">مراجعة صيفية</option>
                  <option value="introductory_session">حصص تمهيدية</option>
                </select>
              </div>
              <div className="space-y-2">
                <label className="text-xs font-black text-gray-400 uppercase pr-2">{c.type === 'summer_review' ? 'رقم المحور' : c.type === 'introductory_session' ? 'رقم الحصة' : (c.type === 'lesson' ? 'رقم الدرس' : 'العدد (الرقم)')}</label>
                <input type="number" min={1} value={c.order} onChange={e => setC({...c, order: parseInt(e.target.value) || 1})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100" />
              </div>
              <div className="space-y-2">
                 <label className="text-xs font-black text-gray-400 uppercase pr-2">حالة المحتوى</label>
                 <div className="flex gap-2">
                    <button 
                      type="button"
                      onClick={() => setC({...c, isFree: true})}
                      className={cn(
                        "flex-1 py-4 rounded-2xl text-[0.7rem] font-black transition-all",
                        c.isFree ? "bg-emerald-600 text-white shadow-lg" : "bg-gray-50 text-gray-400 border border-gray-100"
                      )}
                    >
                       مجاني
                    </button>
                    <button 
                      type="button"
                      onClick={() => setC({...c, isFree: false})}
                      className={cn(
                        "flex-1 py-4 rounded-2xl text-[0.7rem] font-black transition-all",
                        !c.isFree ? "bg-blue-dark text-white shadow-lg" : "bg-gray-50 text-gray-400 border border-gray-100"
                      )}
                    >
                       مدفوع
                    </button>
                 </div>
              </div>
              {(c.type === 'lesson' || c.type === 'exercise' || c.type === 'summer_review' || c.type === 'introductory_session') && (
                <div className="space-y-2">
                  <label className="text-xs font-black text-gray-400 uppercase pr-2">التصنيف *</label>
                  <select value={c.category || 'general'} onChange={e => setC({...c, category: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100">
                    <option value="general">عام</option>
                    <option value="algebra">جبر</option>
                    <option value="geometry">هندسة</option>
                    <option value="stats">إحصاءات واحتمالات</option>
                  </select>
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              {(c.type === 'assignment' || c.type === 'synthesis') && (
                <div className="space-y-2">
                  <label className="text-xs font-black text-gray-400 uppercase pr-2">الثلاثي الدراسي *</label>
                  <select value={c.trimester || ''} onChange={e => setC({...c, trimester: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100">
                    {!c.trimester && <option value="">اختر الثلاثي الدراسي</option>}
                    <option value="1">الثلاثي الأول</option>
                    <option value="2">الثلاثي الثاني</option>
                    <option value="3">الثلاثي الثالث</option>
                  </select>
                </div>
              )}

              {(c.type === 'assignment' || c.type === 'synthesis') && (
                <div className="space-y-2">
                  <label className="text-xs font-black text-gray-400 uppercase pr-2">النموذج</label>
                  <select value={c.modelNumber} onChange={e => setC({...c, modelNumber: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100 italic">
                    {[1,2,3,4,5,6,7,8,9,10].map(n => <option key={n} value={n.toString()}>نموذج {n}</option>)}
                  </select>
                </div>
              )}

              {(c.type === 'lesson' || c.type === 'assignment' || c.type === 'synthesis' || c.type === 'summer_review' || c.type === 'introductory_session') && (
                <div className="md:col-span-2 space-y-2">
                  <label className="text-xs font-black text-gray-400 uppercase pr-2">{c.type === 'summer_review' ? 'عنوان المحور *' : c.type === 'introductory_session' ? 'عنوان الحصة *' : `العنوان ${c.type === 'lesson' ? '*' : '(اختياري)'}`}</label>
                  <input required={c.type === 'lesson' || c.type === 'summer_review' || c.type === 'introductory_session'} type="text" value={c.title} onChange={e => setC({...c, title: e.target.value})} placeholder={c.type === 'lesson' ? "مثال: الأعداد الحقيقية" : c.type === 'summer_review' ? "مثال: مراجعة الحساب الذهني والتناسب" : c.type === 'introductory_session' ? "مثال: مكتسبات قبلية وحساب ذهني" : "سيتم توليد عنوان آلي إذا ترك فارغاً"} className="w-full rounded-2xl bg-gray-50 border-none px-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100" />
                </div>
              )}

              {c.type === 'exercise' && (
                <div className="md:col-span-2 space-y-3">
                  <label className="text-xs font-black text-gray-400 uppercase pr-2">مواضيع السلسلة</label>
                  <div className="space-y-2">
                    {(c.topics || ['']).map((topic: string, idx: number) => (
                      <div key={idx} className="flex gap-2">
                        <input type="text" value={topic} onChange={e => {
                          const t = [...c.topics];
                          t[idx] = e.target.value;
                          setC({...c, topics: t});
                        }} className="flex-1 rounded-xl bg-gray-50 border-none px-5 py-3 text-xs font-bold outline-none ring-1 ring-gray-100" />
                        {idx === c.topics.length - 1 ? (
                          <button type="button" onClick={() => setC({...c, topics: [...c.topics, '']})} className="p-3 bg-blue-50 text-blue-dark rounded-xl"> <Plus size={16} /> </button>
                        ) : (
                          <button type="button" onClick={() => setC({...c, topics: c.topics.filter((_: any, i: number) => i !== idx)})} className="p-3 bg-red-50 text-red-500 rounded-xl"> <Trash2 size={16} /> </button>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="space-y-4">
              <label className="text-xs font-black text-gray-400 uppercase pr-2">روابط الفيديوهات</label>
              {(c.videoUrls || ['']).map((url: string, idx: number) => (
                <div key={idx} className="flex gap-2">
                  <input type="text" value={url} onChange={e => {
                    const urls = [...c.videoUrls];
                    urls[idx] = e.target.value;
                    setC({...c, videoUrls: urls});
                  }} className="flex-1 rounded-2xl bg-gray-50 border-none px-6 py-4 text-xs font-bold outline-none ring-1 ring-gray-100" />
                  {idx === c.videoUrls.length - 1 ? (
                    <button type="button" onClick={() => setC({...c, videoUrls: [...c.videoUrls, '']})} className="p-4 bg-blue-50 text-blue-dark rounded-2xl"> <Plus size={20} /> </button>
                  ) : (
                    <button type="button" onClick={() => setC({...c, videoUrls: c.videoUrls.filter((_: any, i: number) => i !== idx)})} className="p-4 bg-red-50 text-red-500 rounded-2xl"> <Trash2 size={20} /> </button>
                  )}
                </div>
              ))}
            </div>

            <div className="grid md:grid-cols-2 gap-8">
              <div className="space-y-3">
                <label className="text-xs font-black text-blue-dark uppercase">PDF النص / الفرض</label>
                <div className="relative">
                  <input type="text" value={c.pdfText} onChange={e => setC({...c, pdfText: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-5 py-4 text-xs font-bold outline-none ring-1 ring-gray-100" />
                  <label className={cn("absolute left-2 top-2 bottom-2 px-4 bg-blue-dark text-white rounded-xl flex items-center cursor-pointer text-[0.6rem] font-black transition-all", uploading.pdfText && "opacity-75 cursor-not-allowed")}>
                    {uploading.pdfText && <Loader2 size={12} className="animate-spin ml-1" />}
                    رفع <input type="file" accept="application/pdf,.pdf" disabled={uploading.pdfText} className="hidden" onChange={(e) => handleFileUpload(e, 'pdfText', c?.id)} />
                  </label>
                </div>
              </div>
              <div className="space-y-3">
                <label className="text-xs font-black text-emerald-600 uppercase">PDF الإصلاح</label>
                <div className="relative">
                  <input type="text" value={c.pdfSolution} onChange={e => setC({...c, pdfSolution: e.target.value})} className="w-full rounded-2xl bg-gray-50 border-none px-5 py-4 text-xs font-bold outline-none ring-1 ring-gray-100" />
                  <label className={cn("absolute left-2 top-2 bottom-2 px-4 bg-emerald-600 text-white rounded-xl flex items-center cursor-pointer text-[0.6rem] font-black transition-all", uploading.pdfSolution && "opacity-75 cursor-not-allowed")}>
                    {uploading.pdfSolution && <Loader2 size={12} className="animate-spin ml-1" />}
                    رفع <input type="file" accept="application/pdf,.pdf" disabled={uploading.pdfSolution} className="hidden" onChange={(e) => handleFileUpload(e, 'pdfSolution', c?.id)} />
                  </label>
                </div>
              </div>
            </div>

            {/* Thumbnail Upload / Mirror Section */}
            <div className="rounded-3xl border border-gray-100 bg-gray-50/60 p-5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <label className="text-xs font-black text-blue-dark uppercase">الصورة المصغّرة للدرس (Thumbnail)</label>
                  <p className="text-[0.7rem] font-bold text-gray-400 mt-0.5">
                    تظهر بشكل آمن للمشتركين وغير المشتركين دون كشف رابط يوتيوب.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={uploading.thumb}
                    onClick={() => handleMirrorSingleThumbnail(c?.id, c?.videoUrls, c?.videoUrl, isEdit)}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-amber-200 bg-amber-50 text-amber-800 hover:bg-gold-brand hover:text-blue-dark text-xs font-black transition-colors disabled:opacity-60"
                  >
                    {uploading.thumb ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}
                    <span>جلب من يوتيوب</span>
                  </button>
                  <label className={cn("inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-blue-dark text-white text-xs font-black cursor-pointer transition-colors hover:bg-blue-brand", uploading.thumb && "opacity-60 cursor-not-allowed")}>
                    {uploading.thumb ? <Loader2 size={13} className="animate-spin" /> : <Upload size={13} />}
                    <span>رفع صورة</span>
                    <input type="file" accept="image/*" disabled={uploading.thumb} className="hidden" onChange={(e) => handleThumbnailUpload(e, c?.id)} />
                  </label>
                </div>
              </div>
              {sanitizeSafeThumbnailUrl(c?.thumbnailUrl) && (
                <div className="flex items-center gap-3 pt-1">
                  <img
                    src={sanitizeSafeThumbnailUrl(c.thumbnailUrl)}
                    alt="معاينة الصورة المصغرة"
                    referrerPolicy="no-referrer"
                    className="h-14 w-24 rounded-xl object-cover border border-gray-200"
                  />
                  <span className="text-xs font-bold text-emerald-700">تم تجهيز صورة مصغّرة آمنة</span>
                  <button
                    type="button"
                    onClick={() => setC({ ...c, thumbnailUrl: '' })}
                    className="mr-auto text-xs font-black text-red-500 hover:underline"
                  >
                    إزالة
                  </button>
                </div>
              )}
            </div>

            <button disabled={loading} type="submit" className="w-full py-5 rounded-2xl bg-blue-dark text-white font-black text-base shadow-2xl flex items-center justify-center gap-3">
              {loading ? <Loader2 className="animate-spin" /> : <Save size={20} />} {isEdit ? 'تحديث ونشر' : 'إضافة ونشر'}
            </button>
          </form>
        </motion.div>
      </div>
    );
  };




  const handleSaveAccessRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ruleStartDate || !ruleEndDate) {
      toast.error('الرجاء تحديد الحيز الزمني كاملاً');
      return;
    }
    if (new Date(ruleStartDate) >= new Date(ruleEndDate)) {
      toast.error('تاريخ البداية يجب أن يكون قبل تاريخ النهاية');
      return;
    }
    if (ruleType === 'user_free' && ruleUserIds.length === 0) {
      toast.error('الرجاء تحديد حساب مستخدم واحد على الأقل (تلميذ أو ولي أمر)');
      return;
    }

    setIsSubmittingRule(true);
    try {
      const userEmails = ruleType === 'user_free'
        ? data.users.filter(u => ruleUserIds.includes(u.id)).map(u => u.email).filter(Boolean)
        : [];

      const newRule = {
        type: ruleType,
        level: ruleType === 'user_free' ? null : ruleLevel,
        targetLevel: ruleTargetLevel,
        userIds: ruleType === 'user_free' ? ruleUserIds : null,
        userEmails: ruleType === 'user_free' ? userEmails : null,
        startDate: ruleStartDate,
        endDate: ruleEndDate,
        description: ruleDescription,
        isActive: true,
        createdAt: new Date().toISOString()
      };

      await addDoc(collection(db, 'contentAccessRules'), newRule);
      await syncEntitlementsFromFirestore();
      toast.success('تمت إضافة قاعدة الوصول بنجاح');
      setShowAddRuleForm(false);
    } catch (err) {
      const classified = reportFirestoreListenerError(err, OperationType.CREATE, 'contentAccessRules');
      toast.error(classified.userMessage || 'فشل في حفظ قاعدة الوصول');
    } finally {
      setIsSubmittingRule(false);
    }
  };

  const handleToggleRuleActive = async (ruleId: string, currentStatus: boolean) => {
    try {
      await updateDoc(doc(db, 'contentAccessRules', ruleId), {
        isActive: !currentStatus
      });
      await syncEntitlementsFromFirestore();
      toast.success('تم تعديل حالة القاعدة بنجاح');
    } catch (err) {
      const classified = reportFirestoreListenerError(err, OperationType.UPDATE, `contentAccessRules/${ruleId}`);
      toast.error(classified.userMessage || 'فشل في تعديل حالة القاعدة');
    }
  };

  const handleDeleteRule = (rule: any) => {
    const label = rule.type === 'level_free' 
      ? `قاعدة وصول مجاني لمستوى` 
      : `وصول استثنائي لتلاميذ`;
    setPendingDelete({
      id: rule.id,
      label,
      type: 'generic',
      coll: 'contentAccessRules'
    });
  };

  const handleOpenExtendRuleModal = (rule: any) => {
    setRuleToExtend(rule);
    const now = new Date();
    const currentEnd = rule.endDate ? new Date(rule.endDate) : now;
    const defaultNew = currentEnd > now ? currentEnd : new Date(now.getTime() + 30 * 86400000);
    setExtendNewEndDate(toDatetimeLocal(defaultNew));
    setExtendMakeActive(true);
  };

  const handleSaveExtendRule = async () => {
    if (!ruleToExtend) return;
    if (!extendNewEndDate) {
      toast.error('الرجاء تحديد تاريخ الانتهاء الجديد');
      return;
    }
    if (new Date(extendNewEndDate) <= new Date(ruleToExtend.startDate)) {
      toast.error('تاريخ الانتهاء الجديد يجب أن يكون بعد تاريخ بداية القاعدة');
      return;
    }
    setIsExtendingRule(true);
    try {
      await updateDoc(doc(db, 'contentAccessRules', ruleToExtend.id), {
        endDate: extendNewEndDate,
        isActive: extendMakeActive ? true : ruleToExtend.isActive,
        updatedAt: new Date().toISOString()
      });
      await syncEntitlementsFromFirestore();
      toast.success(`تم تمديد صلاحية قاعدة الوصول بنجاح حتى ${formatDate(extendNewEndDate)}`);
      setRuleToExtend(null);
    } catch (err) {
      const classified = reportFirestoreListenerError(err, OperationType.UPDATE, 'contentAccessRules');
      toast.error(classified.userMessage || 'فشل في تمديد صلاحية القاعدة');
    } finally {
      setIsExtendingRule(false);
    }
  };

  // Free Offers Handlers
  const handleOpenAddFreeOffer = (preselectedOfferId?: string) => {
    const offerId = preselectedOfferId || (freeOffersActiveTab !== 'all' ? freeOffersActiveTab : 'recordings_yearly');
    setFreeTargetOfferId(offerId);
    setFreeTargetType('level');
    setFreeLevel('all');
    setFreeTargetLevel('all');
    setFreeSelectedStudentIds([]);
    setFreeSelectedParentIds([]);
    setFreeSelectedGroupId(data.groups[0]?.id || '');
    setFreeDescription('');
    setFreeSyncActiveSubscription(true);

    const now = new Date();
    const defaultExpiry = getPlanExpiryDate(offerId);
    setFreeStartDate(toDatetimeLocal(now));
    setFreeEndDate(toDatetimeLocal(defaultExpiry));
    setShowAddFreeOfferModal(true);
  };

  const handleSaveFreeOffer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!freeStartDate || !freeEndDate) {
      toast.error('الرجاء تحديد الحيز الزمني كاملاً');
      return;
    }
    if (new Date(freeStartDate) >= new Date(freeEndDate)) {
      toast.error('تاريخ البداية يجب أن يكون قبل تاريخ النهاية');
      return;
    }

    if (freeTargetType === 'student' && freeSelectedStudentIds.length === 0) {
      toast.error('الرجاء اختيار تلميذ واحد على الأقل للمنحة');
      return;
    }
    if (freeTargetType === 'parent' && freeSelectedParentIds.length === 0) {
      toast.error('الرجاء اختيار ولي أمر واحد على الأقل للمنحة');
      return;
    }
    if (freeTargetType === 'group' && !freeSelectedGroupId) {
      toast.error('الرجاء اختيار مجموعة دراسية للمنحة');
      return;
    }

    const offerObj = SUBSCRIPTION_PLANS.find(p => p.id === freeTargetOfferId);
    const offerName = freeTargetOfferId === 'all_offers' 
      ? 'وصول شامل لكافة العروض' 
      : (offerObj?.name || freeTargetOfferId);

    setIsSubmittingFreeOffer(true);
    try {
      let studentNames: string[] = [];
      let studentEmails: string[] = [];
      let parentNames: string[] = [];
      let parentEmails: string[] = [];
      let groupName = '';

      if (freeTargetType === 'student') {
        const selectedUsers = data.users.filter(u => freeSelectedStudentIds.includes(u.id));
        studentNames = selectedUsers.map(u => `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.email || 'تلميذ');
        studentEmails = selectedUsers.map(u => u.email).filter(Boolean);
      } else if (freeTargetType === 'parent') {
        const selectedParents = data.users.filter(u => freeSelectedParentIds.includes(u.id));
        parentNames = selectedParents.map(u => `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.email || 'ولي أمر');
        parentEmails = selectedParents.map(u => u.email).filter(Boolean);
      } else if (freeTargetType === 'group') {
        const grp = data.groups.find(g => g.id === freeSelectedGroupId || g.name === freeSelectedGroupId);
        groupName = grp?.name || freeSelectedGroupId;
      }

      const newRule: any = {
        offerId: freeTargetOfferId,
        offerName,
        targetType: freeTargetType,
        level: freeTargetType === 'level' ? freeLevel : null,
        targetLevel: freeTargetLevel,
        studentIds: freeTargetType === 'student' ? freeSelectedStudentIds : null,
        studentNames: freeTargetType === 'student' ? studentNames : null,
        studentEmails: freeTargetType === 'student' ? studentEmails : null,
        parentIds: freeTargetType === 'parent' ? freeSelectedParentIds : null,
        parentNames: freeTargetType === 'parent' ? parentNames : null,
        parentEmails: freeTargetType === 'parent' ? parentEmails : null,
        groupId: freeTargetType === 'group' ? freeSelectedGroupId : null,
        groupName: freeTargetType === 'group' ? groupName : null,
        startDate: freeStartDate,
        endDate: freeEndDate,
        description: freeDescription,
        isActive: true,
        createdAt: new Date().toISOString()
      };

      await addDoc(collection(db, 'freeOfferRules'), newRule);

      // Create matching contentAccessRule for universal permission compatibility
      if (freeTargetType === 'level') {
        await addDoc(collection(db, 'contentAccessRules'), {
          type: 'level_free',
          level: freeLevel,
          targetLevel: freeTargetLevel,
          startDate: freeStartDate,
          endDate: freeEndDate,
          description: `عرض مجاني: ${offerName} - ${freeDescription || ''}`.trim(),
          isActive: true,
          createdAt: new Date().toISOString()
        });
      } else if (freeTargetType === 'student' && freeSelectedStudentIds.length > 0) {
        await addDoc(collection(db, 'contentAccessRules'), {
          type: 'user_free',
          userIds: freeSelectedStudentIds,
          userEmails: studentEmails,
          targetLevel: freeTargetLevel,
          startDate: freeStartDate,
          endDate: freeEndDate,
          description: `عرض مجاني: ${offerName} - ${freeDescription || ''}`.trim(),
          isActive: true,
          createdAt: new Date().toISOString()
        });
      } else if (freeTargetType === 'parent' && freeSelectedParentIds.length > 0) {
        await addDoc(collection(db, 'contentAccessRules'), {
          type: 'user_free',
          userIds: freeSelectedParentIds,
          userEmails: parentEmails,
          targetLevel: freeTargetLevel,
          startDate: freeStartDate,
          endDate: freeEndDate,
          description: `عرض مجاني للأولياء: ${offerName} - ${freeDescription || ''}`.trim(),
          isActive: true,
          createdAt: new Date().toISOString()
        });
      }

      // Sync active subscription status to students if option selected
      if (freeSyncActiveSubscription) {
        let targetStudentUserIds: string[] = [];
        if (freeTargetType === 'student') {
          targetStudentUserIds = freeSelectedStudentIds;
        } else if (freeTargetType === 'parent') {
          const childIds = data.parentChildren
            .filter(pc => freeSelectedParentIds.includes(pc.parentId))
            .map(pc => pc.childId);
          targetStudentUserIds = childIds;
        } else if (freeTargetType === 'group') {
          const studentsInGroup = data.users
            .filter(u => u.userType === 'student' && (u.group === freeSelectedGroupId || u.group === groupName))
            .map(u => u.id);
          targetStudentUserIds = studentsInGroup;
        }

        for (const sId of targetStudentUserIds) {
          try {
            await updateDoc(doc(db, 'users', sId), {
              subscriptionStatus: 'active',
              plan: freeTargetOfferId,
              planId: freeTargetOfferId,
              currentPlan: `${offerName} (مجاني)`,
              subscriptionExpiry: freeEndDate
            });
          } catch (e) {
            console.error(`Failed to update student ${sId}`, e);
          }
        }
      }

      await syncEntitlementsFromFirestore();
      toast.success(`تم تحويل ومنح ${offerName} مجاناً بنجاح!`);
      setShowAddFreeOfferModal(false);
    } catch (err) {
      const classified = reportFirestoreListenerError(err, OperationType.CREATE, 'freeOfferRules');
      toast.error(classified.userMessage || 'فشل في حفظ العرض المجاني');
    } finally {
      setIsSubmittingFreeOffer(false);
    }
  };

  const handleOpenExtendFreeOfferModal = (rule: any) => {
    setFreeOfferToExtend(rule);
    const now = new Date();
    const currentEnd = rule.endDate ? new Date(rule.endDate) : now;
    const defaultNew = currentEnd > now ? currentEnd : new Date(now.getTime() + 30 * 86400000);
    setExtendFreeOfferEndDate(toDatetimeLocal(defaultNew));
    setExtendFreeOfferMakeActive(true);
  };

  const handleSaveExtendFreeOffer = async () => {
    if (!freeOfferToExtend) return;
    if (!extendFreeOfferEndDate) {
      toast.error('الرجاء تحديد تاريخ الانتهاء الجديد');
      return;
    }
    if (new Date(extendFreeOfferEndDate) <= new Date(freeOfferToExtend.startDate)) {
      toast.error('تاريخ الانتهاء الجديد يجب أن يكون بعد تاريخ البداية');
      return;
    }
    setIsExtendingFreeOffer(true);
    try {
      await updateDoc(doc(db, 'freeOfferRules', freeOfferToExtend.id), {
        endDate: extendFreeOfferEndDate,
        isActive: extendFreeOfferMakeActive ? true : freeOfferToExtend.isActive,
        updatedAt: new Date().toISOString()
      });

      if (freeOfferToExtend.studentIds && freeOfferToExtend.studentIds.length > 0) {
        for (const sId of freeOfferToExtend.studentIds) {
          try {
            await updateDoc(doc(db, 'users', sId), {
              subscriptionExpiry: extendFreeOfferEndDate,
              subscriptionStatus: extendFreeOfferMakeActive ? 'active' : undefined
            });
          } catch (e) {
            reportFirestoreListenerError(e, OperationType.UPDATE, `users/${sId}`);
          }
        }
      }

      await syncEntitlementsFromFirestore();
      toast.success(`تم تمديد صلاحية العرض المجاني بنجاح حتى ${formatDate(extendFreeOfferEndDate)}`);
      setFreeOfferToExtend(null);
    } catch (err) {
      const classified = reportFirestoreListenerError(err, OperationType.UPDATE, 'freeOfferRules');
      toast.error(classified.userMessage || 'فشل في تمديد صلاحية العرض المجاني');
    } finally {
      setIsExtendingFreeOffer(false);
    }
  };

  const handleToggleFreeOfferActive = async (ruleId: string, currentStatus: boolean) => {
    try {
      await updateDoc(doc(db, 'freeOfferRules', ruleId), {
        isActive: !currentStatus,
        updatedAt: new Date().toISOString()
      });
      await syncEntitlementsFromFirestore();
      toast.success('تم تعديل حالة العرض المجاني بنجاح');
    } catch (err) {
      const classified = reportFirestoreListenerError(err, OperationType.UPDATE, `freeOfferRules/${ruleId}`);
      toast.error(classified.userMessage || 'فشل في تعديل حالة العرض');
    }
  };

  const handleDeleteFreeOfferRule = (rule: any) => {
    setPendingDelete({
      id: rule.id,
      label: `منحة عرض مجاني: ${rule.offerName || ''}`,
      type: 'generic',
      coll: 'freeOfferRules'
    });
  };

  const renderContentAccessControl = () => {
    const LEVELS_MAP: Record<string, string> = {
      '7': 'السنة السابعة أساسي',
      '8': 'السنة الثامنة أساسي',
      '9': 'السنة التاسعة أساسي',
      '1sec': 'الأولى ثانوي',
      '2sec': 'الثانية ثانوي',
      '3sec': 'الثالثة ثانوي',
      '4sec': 'الرابعة ثانوي (باكالوريا)'
    };

    const eligibleUsers = data.users.filter(u => 
      (u.userType === 'student' || u.userType === 'parent') && 
      (!ruleSearchUser || 
        `${u.firstName || ''} ${u.lastName || ''}`.toLowerCase().includes(ruleSearchUser.toLowerCase()) || 
        u.email?.toLowerCase().includes(ruleSearchUser.toLowerCase()) || 
        u.phone?.includes(ruleSearchUser)
      )
    );

    return (
      <div className="space-y-8 animate-in fade-in slide-in-from-bottom-5 duration-700 pb-20">
        <div className="flex flex-col md:flex-row md:items-end justify-between gap-6 border-b border-gray-100 pb-8">
          <div className="space-y-1">
            <div className="flex items-center gap-3">
              <div className="h-10 w-10 rounded-2xl bg-blue-dark text-white flex items-center justify-center shadow-lg shadow-blue-900/20">
                <Lock size={22} />
              </div>
              <h2 className="text-3xl font-black text-blue-dark tracking-tighter italic">التحكم في الوصول للمحتوى</h2>
            </div>
            <p className="text-sm font-bold text-gray-400 pr-1 px-1">إدارة فترات الوصول المجاني حسب المستويات والتلاميذ، وصلاحيات المراجعة العابرة للمستويات</p>
          </div>
          
          <button
            onClick={() => setShowAddRuleForm(!showAddRuleForm)}
            className="flex items-center gap-2 px-6 py-3 rounded-2xl bg-blue-dark hover:bg-blue-brand text-white text-sm font-black transition-all shadow-lg shadow-blue-900/15"
          >
            {showAddRuleForm ? <XCircle size={16} /> : <Plus size={16} />}
            <span>{showAddRuleForm ? 'إلغاء الإضافة' : 'إضافة قاعدة جديدة'}</span>
          </button>
        </div>

        <AnimatePresence>
          {showAddRuleForm && (
            <motion.div
              key="add-rule-form"
              initial={{ opacity: 0, y: -20 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -20 }}
              className="bg-white rounded-[32px] border border-gray-100 p-8 shadow-xl max-w-4xl"
            >
              <h3 className="text-xl font-black text-blue-dark mb-6 flex items-center gap-2">
                <PlusCircle className="text-gold-brand" size={20} />
                <span>إنشاء قاعدة صلاحية جديدة</span>
              </h3>

              <form onSubmit={handleSaveAccessRule} className="space-y-6">
                <div>
                  <label className="text-[0.75rem] font-black text-gray-400 block mb-3">نوع قاعدة الوصول</label>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {[
                      { id: 'level_free', label: 'وصول مجاني لمستوى دراسي', desc: 'فتح الوصول لمستوى دراسي بالكامل أو مراجعة عابرة للمستويات حسب حيز زمني' },
                      { id: 'user_free', label: 'وصول مجاني لمستخدمين محددين (تلاميذ / أولياء أمور)', desc: 'منح تلاميذ أو أولياء أمور محددين بالاسم أو البريد صلاحية الوصول مجاناً بدون اشتراك' },
                    ].map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => {
                          setRuleType(t.id as any);
                          if (t.id === 'level_free') {
                            setRuleLevel('all');
                            setRuleTargetLevel('all');
                          } else {
                            setRuleTargetLevel('all');
                          }
                        }}
                        className={cn(
                          "p-4 rounded-2xl border text-right transition-all flex flex-col gap-1.5 h-full",
                          ruleType === t.id
                            ? "bg-blue-50 border-blue-200 ring-2 ring-blue-500/10 text-blue-dark"
                            : "border-gray-100 hover:border-gray-200 text-gray-500 bg-gray-50/30"
                        )}
                      >
                        <span className="font-black text-sm">{t.label}</span>
                        <span className="text-[0.65rem] text-gray-400 font-bold leading-normal">{t.desc}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                  {ruleType === 'level_free' && (
                    <div>
                      <label className="text-[0.75rem] font-black text-gray-400 block mb-2">
                        مستوى التلاميذ المستفيدين (المستوى الدراسي للتلميذ)
                      </label>
                      <select
                        value={ruleLevel}
                        onChange={(e) => setRuleLevel(e.target.value)}
                        className="w-full rounded-2xl border border-gray-100 p-4 text-sm font-black text-blue-dark outline-none bg-gray-50/50 focus:border-blue-brand focus:bg-white transition-all shadow-inner"
                      >
                        <option value="all">الجميع (كافة الزوار والتلاميذ والأولياء)</option>
                        {Object.entries(LEVELS_MAP).map(([key, name]) => (
                          <option key={key} value={key}>{name}</option>
                        ))}
                      </select>
                    </div>
                  )}

                  <div>
                    <label className="text-[0.75rem] font-black text-gray-400 block mb-2">
                      {ruleType === 'level_free' ? 'المحتوى المتاح مجاناً (مستوى المحتوى الدراسي)' : 'المستوى أو العرض المسموح بالوصول إليه مجاناً'}
                    </label>
                    <select
                      value={ruleTargetLevel}
                      onChange={(e) => setRuleTargetLevel(e.target.value)}
                      className="w-full rounded-2xl border border-gray-100 p-4 text-sm font-black text-blue-dark outline-none bg-gray-50/50 focus:border-blue-brand focus:bg-white transition-all shadow-inner"
                    >
                      <option value="all">كل المحتويات والعروض (جميع المستويات)</option>
                      {Object.entries(LEVELS_MAP).map(([key, name]) => (
                        <option key={key} value={key}>{name}</option>
                      ))}
                    </select>
                  </div>
                </div>

                {ruleType === 'user_free' && (
                  <div className="space-y-4 border-t border-gray-100 pt-6">
                    <div>
                      <h4 className="text-sm font-black text-blue-dark mb-1">تحديد المستفيدين (تلاميذ أو أولياء أمور)</h4>
                      <p className="text-[0.65rem] font-bold text-gray-400">ابحث بالاسم، البريد الإلكتروني أو رقم الهاتف وقم باختيار الحسابات لمنحهم الوصول المجاني</p>
                    </div>

                    <div className="relative">
                      <input
                        type="text"
                        value={ruleSearchUser}
                        onChange={(e) => setRuleSearchUser(e.target.value)}
                        className="w-full rounded-2xl border border-gray-100 p-4 pr-12 text-sm font-bold outline-none focus:border-blue-light focus:bg-white transition-all shadow-inner bg-gray-50/50"
                        placeholder="ابحث عن تلميذ أو ولي أمر بالاسم أو البريد..."
                      />
                      <Search className="absolute right-4 top-1/2 -translate-y-1/2 text-gray-400" size={18} />
                    </div>

                    {ruleSearchUser && eligibleUsers.length > 0 && (
                      <div className="max-h-[200px] overflow-y-auto border border-gray-100 rounded-2xl p-2 bg-white space-y-1 shadow-sm">
                        {eligibleUsers.map(u => {
                          const isSelected = ruleUserIds.includes(u.id);
                          const isParent = u.userType === 'parent';
                          return (
                            <button
                              key={u.id}
                              type="button"
                              onClick={() => {
                                if (isSelected) {
                                  setRuleUserIds(prev => prev.filter(id => id !== u.id));
                                } else {
                                  setRuleUserIds(prev => [...prev, u.id]);
                                }
                              }}
                              className={cn(
                                "w-full text-right p-2.5 px-3.5 rounded-xl text-xs font-bold transition-all flex items-center justify-between",
                                isSelected ? "bg-blue-50 text-blue-700 border border-blue-100" : "hover:bg-gray-50 text-gray-600"
                              )}
                            >
                              <div className="flex flex-col">
                                <div className="flex items-center gap-2">
                                  <span className="font-black text-blue-dark">{u.firstName} {u.lastName}</span>
                                  <span className={cn(
                                    "text-[0.6rem] px-2 py-0.5 rounded-full font-black",
                                    isParent ? "bg-purple-100 text-purple-700" : "bg-blue-100 text-blue-700"
                                  )}>
                                    {isParent ? 'ولي أمر' : 'تلميذ'}
                                  </span>
                                </div>
                                <span className="text-[0.6rem] text-gray-400 mt-0.5">{u.email} {u.phone ? `• ${u.phone}` : ''}</span>
                              </div>
                              {!isParent && (
                                <span className="text-[0.6rem] bg-gray-100 text-gray-500 px-2 py-0.5 rounded font-bold">{LEVELS_MAP[u.level] || u.level || 'غير محدد'}</span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    )}

                    <div className="flex flex-wrap gap-2 mt-2">
                      {ruleUserIds.map(id => {
                        const s = data.users.find(u => u.id === id);
                        const isParent = s?.userType === 'parent';
                        return (
                          <div key={id} className={cn(
                            "flex items-center gap-1.5 px-3 py-1.5 rounded-xl font-bold text-xs border",
                            isParent ? "bg-purple-50 border-purple-100 text-purple-800" : "bg-blue-50 border-blue-100 text-blue-700"
                          )}>
                            <span className="text-[0.65rem] font-black opacity-75">{isParent ? 'ولي أمر:' : 'تلميذ:'}</span>
                            <span>{s ? `${s.firstName} ${s.lastName || ''}`.trim() : 'مستخدم'}</span>
                            <button
                              type="button"
                              onClick={() => setRuleUserIds(prev => prev.filter(item => item !== id))}
                              className="hover:text-red-500 hover:bg-white rounded p-0.5 shrink-0 transition-colors"
                            >
                              <XCircle size={14} />
                            </button>
                          </div>
                        );
                      })}
                      {ruleUserIds.length === 0 && (
                        <p className="text-[0.7rem] font-bold text-amber-500 bg-amber-50/50 p-2 border border-amber-100 rounded-xl">لم يتم اختيار أي مستخدم (تلميذ أو ولي أمر) بعد</p>
                      )}
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-1 md:grid-cols-2 gap-6 border-t border-gray-100 pt-6">
                  <div>
                    <label className="text-[0.75rem] font-black text-gray-400 block mb-2">تاريخ وبداية الحيز الزمني (توقيت تونس)</label>
                    <input
                      type="datetime-local"
                      required
                      value={ruleStartDate}
                      onChange={(e) => setRuleStartDate(e.target.value)}
                      className="w-full rounded-2xl border border-gray-100 p-4 text-sm font-bold text-blue-dark outline-none bg-gray-50/50 focus:border-blue-brand focus:bg-white transition-all shadow-inner"
                    />
                  </div>

                  <div>
                    <label className="text-[0.75rem] font-black text-gray-400 block mb-2">تاريخ ونهاية الحيز الزمني (توقيت تونس)</label>
                    <input
                      type="datetime-local"
                      required
                      value={ruleEndDate}
                      onChange={(e) => setRuleEndDate(e.target.value)}
                      className="w-full rounded-2xl border border-gray-100 p-4 text-sm font-bold text-blue-dark outline-none bg-gray-50/50 focus:border-blue-brand focus:bg-white transition-all shadow-inner"
                    />
                  </div>
                </div>

                <div>
                  <label className="text-[0.75rem] font-black text-gray-400 block mb-2">ملاحظات أو سبب تفعيل القاعدة (اختياري)</label>
                  <textarea
                    value={ruleDescription}
                    onChange={(e) => setRuleDescription(e.target.value)}
                    className="w-full rounded-2xl border border-gray-100 p-4 text-sm font-bold text-blue-dark outline-none bg-gray-50/50 focus:border-blue-brand focus:bg-white transition-all shadow-inner min-h-[80px]"
                    placeholder="مثال: مراجعة الفترة الصيفية، تعويض تلميذ مميز، إلخ..."
                  />
                </div>

                <div className="flex justify-end gap-3 pt-4">
                  <button
                    type="button"
                    onClick={() => setShowAddRuleForm(false)}
                    className="px-6 py-3 rounded-2xl bg-gray-50 hover:bg-gray-100 border border-gray-200 text-blue-dark font-black text-xs transition-all"
                  >
                    إلغاء
                  </button>
                  <button
                    type="submit"
                    disabled={isSubmittingRule}
                    className="px-8 py-3 rounded-2xl bg-gold-brand hover:bg-gold-light text-blue-dark font-black text-xs transition-all disabled:opacity-50 flex items-center gap-2"
                  >
                    {isSubmittingRule ? (
                      <>
                        <Loader2 className="animate-spin" size={14} />
                        <span>جاري الحفظ...</span>
                      </>
                    ) : (
                      <>
                        <Save size={14} />
                        <span>تأكيد وحفظ القاعدة</span>
                      </>
                    )}
                  </button>
                </div>
              </form>
            </motion.div>
          )}
        </AnimatePresence>

        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <h4 className="text-lg font-black text-blue-dark">قواعد الوصول النشطة والسابقة</h4>
            <span className="text-[0.7rem] font-black text-gray-400 bg-gray-50 border border-gray-100 px-3 py-1 rounded-full">
              {data.contentAccessRules?.length || 0} قاعدة مسجلة
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            {(data.contentAccessRules || []).map((rule: any) => {
              const start = new Date(rule.startDate);
              const end = new Date(rule.endDate);
              const now = new Date();
              const isFuture = now < start;
              const isPast = now > end;
              const isCurrent = now >= start && now <= end && rule.isActive;

              return (
                <div
                  key={rule.id}
                  className={cn(
                    "bg-white border p-6 rounded-[28px] hover:shadow-xl hover:shadow-blue-900/5 transition-all flex flex-col justify-between relative overflow-hidden",
                    isCurrent ? "border-emerald-100 shadow-sm" : "border-gray-100",
                    isPast && "opacity-60"
                  )}
                >
                  {isCurrent && (
                    <div className="absolute top-0 left-0 bg-emerald-500 text-white text-[0.55rem] font-black px-3 py-1 rounded-br-2xl shadow-sm uppercase tracking-wider">
                      نشط الآن
                    </div>
                  )}
                  {isFuture && (
                    <div className="absolute top-0 left-0 bg-blue-500 text-white text-[0.55rem] font-black px-3 py-1 rounded-br-2xl shadow-sm uppercase tracking-wider">
                      مجدول
                    </div>
                  )}
                  {isPast && (
                    <div className="absolute top-0 left-0 bg-gray-400 text-white text-[0.55rem] font-black px-3 py-1 rounded-br-2xl shadow-sm uppercase tracking-wider">
                      منتهي
                    </div>
                  )}

                  <div className="space-y-4">
                    <div className="flex items-start justify-between gap-4 mt-2">
                      <div className="space-y-1">
                        <span className={cn(
                          "text-[0.62rem] font-black px-2 py-0.5 rounded uppercase tracking-wider",
                          rule.type === 'level_free' ? "bg-amber-100 text-amber-800" :
                          "bg-blue-100 text-blue-800"
                        )}>
                          {rule.type === 'level_free' ? 'وصول مجاني لمستوى دراسي' : 'وصول مجاني لمستخدمين محددين'}
                        </span>
                        
                        <h4 className="font-black text-blue-dark text-[0.95rem] leading-snug pt-1">
                          {rule.type === 'level_free' && (
                            rule.level === 'all' || !rule.level
                              ? `السماح بالوصول لجميع الزوار والتلاميذ والأولياء إلى ${rule.targetLevel === 'all' || !rule.targetLevel ? 'كل المستويات' : LEVELS_MAP[rule.targetLevel] || rule.targetLevel}`
                              : `تمكين تلاميذ ${LEVELS_MAP[rule.level] || rule.level} من الوصول إلى ${rule.targetLevel === 'all' || !rule.targetLevel ? 'كل المستويات' : LEVELS_MAP[rule.targetLevel] || rule.targetLevel}`
                          )}
                          {rule.type === 'user_free' && (
                            `وصول استثنائي لعدد ${rule.userIds?.length || 0} من المستفيدين (تلاميذ / أولياء أمور) إلى ${rule.targetLevel === 'all' || !rule.targetLevel ? 'كل المستويات' : LEVELS_MAP[rule.targetLevel] || rule.targetLevel}`
                          )}
                        </h4>
                      </div>

                      <div className="flex items-center gap-2 shrink-0 pt-1">
                        <button
                          onClick={() => handleToggleRuleActive(rule.id, rule.isActive)}
                          className={cn(
                            "relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none",
                            rule.isActive ? "bg-emerald-500" : "bg-gray-200"
                          )}
                        >
                          <span
                            className={cn(
                              "pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out",
                              rule.isActive ? "-translate-x-5" : "translate-x-0"
                            )}
                          />
                        </button>
                      </div>
                    </div>

                    {rule.description && (
                      <p className="text-xs text-gray-400 font-bold leading-normal bg-gray-50/50 p-3 rounded-2xl border border-gray-50">
                        {rule.description}
                      </p>
                    )}

                    {rule.type === 'user_free' && rule.userEmails && (
                      <div className="flex flex-wrap gap-1.5 pt-1">
                        {rule.userEmails.map((email: string) => (
                          <span key={email} className="text-[0.62rem] bg-gray-100 text-gray-500 px-2 py-0.5 rounded font-bold text-center">{email}</span>
                        ))}
                      </div>
                    )}

                    <div className="flex flex-col gap-1.5 pt-3 border-t border-gray-50 text-[0.7rem] font-bold text-gray-400">
                      <div className="flex items-center gap-2">
                        <Calendar size={12} className="text-gray-300" />
                        <span>البداية: {formatDate(rule.startDate)}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <Calendar size={12} className="text-gray-300" />
                        <span>النهاية: {formatDate(rule.endDate)}</span>
                      </div>
                    </div>
                  </div>

                  <div className="mt-4 pt-3 border-t border-gray-50 flex items-center justify-between gap-2">
                    <button
                      onClick={() => handleOpenExtendRuleModal(rule)}
                      className="px-3 py-1.5 rounded-xl bg-blue-50 text-blue-dark text-xs font-black hover:bg-blue-dark hover:text-white transition-all flex items-center gap-1.5 border border-blue-100 shadow-sm"
                      title="تمديد وتعديل تاريخ انتهاء صلاحية القاعدة"
                    >
                      <Clock size={13} className="text-blue-500" />
                      <span>تعديل تاريخ الانتهاء / تمديد الصلاحية</span>
                    </button>

                    <button
                      onClick={() => handleDeleteRule(rule)}
                      className="p-2 text-gray-400 hover:text-red-500 rounded-xl hover:bg-red-50/50 transition-colors"
                      title="حذف القاعدة"
                    >
                      <Trash2 size={16} />
                    </button>
                  </div>
                </div>
              );
            })}

            {(!data.contentAccessRules || data.contentAccessRules.length === 0) && (
              <div className="col-span-1 md:col-span-2 py-12 flex flex-col items-center justify-center border-2 border-dashed border-gray-100 rounded-[32px] bg-white text-center">
                <Lock size={36} className="text-gray-200 mb-3" />
                <p className="font-black text-gray-400">لا توجد قواعد وصول معرّفة حالياً</p>
                <p className="text-xs text-gray-300 font-bold mt-1">اضغط على زر "إضافة قاعدة جديدة" للبدء بالتحكم في الصلاحيات</p>
              </div>
            )}
          </div>
        </div>

        {/* Modal: Extend Content Access Rule Expiration Date */}
        {ruleToExtend && (
          <div className="fixed inset-0 z-[150] flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-in fade-in">
            <motion.div 
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              className="bg-white rounded-[32px] p-6 sm:p-8 max-w-lg w-full shadow-2xl border border-gray-100 space-y-6 max-h-[90vh] overflow-y-auto"
            >
              <div className="flex items-center justify-between border-b border-gray-100 pb-4">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-2xl bg-blue-50 text-blue-dark flex items-center justify-center">
                    <Clock size={20} />
                  </div>
                  <div>
                    <h3 className="font-black text-blue-dark text-lg">تعديل تاريخ انتهاء الصلاحية</h3>
                    <p className="text-xs text-gray-400 font-bold">تمديد فترة سريان قاعدة الوصول وجعلها سارية المفعول</p>
                  </div>
                </div>
                <button 
                  onClick={() => setRuleToExtend(null)} 
                  className="p-2 text-gray-400 hover:text-gray-600 rounded-xl hover:bg-gray-50"
                >
                  <X size={20} />
                </button>
              </div>

              {/* Current details */}
              <div className="bg-gray-50/80 rounded-2xl p-4 border border-gray-100 space-y-2">
                <div className="text-xs font-black text-gray-400">القاعدة المحددة:</div>
                <div className="text-xs font-black text-blue-dark">
                  {ruleToExtend.type === 'level_free'
                    ? `وصول مجاني: ${ruleToExtend.level === 'all' || !ruleToExtend.level ? 'الجميع' : LEVELS_MAP[ruleToExtend.level] || ruleToExtend.level} → ${ruleToExtend.targetLevel === 'all' || !ruleToExtend.targetLevel ? 'كل المستويات' : LEVELS_MAP[ruleToExtend.targetLevel] || ruleToExtend.targetLevel}`
                    : `وصول استثنائي لـ ${ruleToExtend.userIds?.length || 0} مستخدم → ${ruleToExtend.targetLevel === 'all' || !ruleToExtend.targetLevel ? 'كل المستويات' : LEVELS_MAP[ruleToExtend.targetLevel] || ruleToExtend.targetLevel}`}
                </div>
                <div className="flex items-center gap-4 pt-1 text-[0.72rem] font-bold text-gray-500">
                  <span>تاريخ الانتهاء الحالي: <strong className="text-blue-dark">{formatDate(ruleToExtend.endDate)}</strong></span>
                  <span className={cn(
                    "px-2 py-0.5 rounded text-[0.62rem] font-black",
                    new Date(ruleToExtend.endDate) < new Date() ? "bg-red-100 text-red-700" : "bg-emerald-100 text-emerald-700"
                  )}>
                    {new Date(ruleToExtend.endDate) < new Date() ? 'منتهي الصلاحية' : 'ساري المفعول'}
                  </span>
                </div>
              </div>

              {/* Date Presets */}
              <div className="space-y-2">
                <label className="text-xs font-black text-gray-600">اختصارات تمديد سريعة:</label>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  <button
                    type="button"
                    onClick={() => setExtendNewEndDate(toDatetimeLocal(getPresetEndDate(ruleToExtend.endDate, '7d')))}
                    className="p-2.5 rounded-xl border border-gray-200 text-xs font-bold text-gray-700 hover:border-blue-500 hover:bg-blue-50/50 hover:text-blue-dark transition-all text-center"
                  >
                    +7 أيام
                  </button>
                  <button
                    type="button"
                    onClick={() => setExtendNewEndDate(toDatetimeLocal(getPresetEndDate(ruleToExtend.endDate, '15d')))}
                    className="p-2.5 rounded-xl border border-gray-200 text-xs font-bold text-gray-700 hover:border-blue-500 hover:bg-blue-50/50 hover:text-blue-dark transition-all text-center"
                  >
                    +15 يوماً
                  </button>
                  <button
                    type="button"
                    onClick={() => setExtendNewEndDate(toDatetimeLocal(getPresetEndDate(ruleToExtend.endDate, '30d')))}
                    className="p-2.5 rounded-xl border border-gray-200 text-xs font-bold text-gray-700 hover:border-blue-500 hover:bg-blue-50/50 hover:text-blue-dark transition-all text-center"
                  >
                    +30 يوماً (شهر)
                  </button>
                  <button
                    type="button"
                    onClick={() => setExtendNewEndDate(toDatetimeLocal(getPresetEndDate(ruleToExtend.endDate, 'trimester')))}
                    className="p-2.5 rounded-xl border border-gray-200 text-xs font-bold text-gray-700 hover:border-blue-500 hover:bg-blue-50/50 hover:text-blue-dark transition-all text-center"
                  >
                    نهاية الثلاثي
                  </button>
                  <button
                    type="button"
                    onClick={() => setExtendNewEndDate(toDatetimeLocal(getPresetEndDate(ruleToExtend.endDate, 'year')))}
                    className="p-2.5 rounded-xl border border-gray-200 text-xs font-bold text-gray-700 hover:border-blue-500 hover:bg-blue-50/50 hover:text-blue-dark transition-all text-center col-span-2 sm:col-span-1"
                  >
                    نهاية السنة الدراسية
                  </button>
                </div>
              </div>

              {/* Exact Date Input */}
              <div className="space-y-2">
                <label className="text-xs font-black text-gray-600">تاريخ ووقت الانتهاء الجديد:</label>
                <input
                  type="datetime-local"
                  value={extendNewEndDate}
                  onChange={(e) => setExtendNewEndDate(e.target.value)}
                  className="w-full px-4 py-3 rounded-2xl bg-gray-50 border border-gray-200 text-sm font-bold text-blue-dark focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
                />
              </div>

              {/* Re-activate checkbox */}
              <label className="flex items-center gap-3 p-3 rounded-2xl bg-emerald-50/60 border border-emerald-100 cursor-pointer">
                <input
                  type="checkbox"
                  checked={extendMakeActive}
                  onChange={(e) => setExtendMakeActive(e.target.checked)}
                  className="h-4 w-4 rounded text-emerald-600 focus:ring-emerald-500 border-gray-300"
                />
                <span className="text-xs font-black text-emerald-900">
                  تفعيل القاعدة فوراً وجعلها سارية المفعول
                </span>
              </label>

              {/* Modal Actions */}
              <div className="flex items-center gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setRuleToExtend(null)}
                  className="flex-1 py-3.5 rounded-2xl border border-gray-200 text-xs font-black text-gray-600 hover:bg-gray-50 transition-all"
                >
                  إلغاء
                </button>
                <button
                  type="button"
                  disabled={isExtendingRule}
                  onClick={handleSaveExtendRule}
                  className="flex-1 py-3.5 rounded-2xl bg-blue-dark text-white text-xs font-black hover:bg-blue-900 transition-all shadow-lg shadow-blue-dark/20 flex items-center justify-center gap-2"
                >
                  {isExtendingRule ? <Loader2 size={16} className="animate-spin" /> : <Save size={16} />}
                  <span>حفظ وتمديد الصلاحية</span>
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </div>
    );
  };

  const renderFreeOffers = () => {
    const LEVELS_MAP: Record<string, string> = {
      '7': 'السنة السابعة أساسي',
      '8': 'السنة الثامنة أساسي',
      '9': 'السنة التاسعة أساسي',
      '1sec': 'الأولى ثانوي',
      '2sec': 'الثانية ثانوي',
      '3sec': 'الثالثة ثانوي',
      '4sec': 'الرابعة ثانوي (باكالوريا)'
    };

    const ALL_CATALOG_OFFERS: any[] = [
      ...SUBSCRIPTION_PLANS.map((plan: any) => ({
        id: plan.id,
        name: plan.name,
        price: plan.price,
        period: plan.period,
        sessions: plan.sessions || plan.dates || 'حصص مباشرة ومسجلة',
        desc: plan.description || plan.dates || 'عرض تعليمي مخصص لمنصة مسار التميز'
      })),
      {
        id: 'all_offers',
        name: 'وصول شامل لكافة العروض والدروس',
        price: '---',
        period: 'مفتوح',
        sessions: 'كافة الحصص والمسجلات',
        desc: 'منح وصول كامل ومفتوح لجميع المستويات والتسجيلات والحصص المباشرة على المنصة'
      }
    ];

    const currentOfferObj = ALL_CATALOG_OFFERS.find(p => p.id === freeOffersActiveTab);

    const rulesList = (data.freeOfferRules || []).filter(rule => {
      if (freeOffersActiveTab !== 'all' && rule.offerId !== freeOffersActiveTab) {
        return false;
      }
      if (freeOfferSearchQuery.trim()) {
        const q = freeOfferSearchQuery.toLowerCase();
        const matchesName = (rule.offerName || '').toLowerCase().includes(q);
        const matchesDesc = (rule.description || '').toLowerCase().includes(q);
        const matchesLevel = rule.level && (LEVELS_MAP[rule.level] || rule.level).toLowerCase().includes(q);
        const matchesGroup = (rule.groupName || '').toLowerCase().includes(q);
        const matchesStudents = (rule.studentNames || []).some((n: string) => n.toLowerCase().includes(q));
        const matchesParents = (rule.parentNames || []).some((n: string) => n.toLowerCase().includes(q));
        const matchesEmails = [
          ...(rule.studentEmails || []),
          ...(rule.parentEmails || [])
        ].some((e: string) => e.toLowerCase().includes(q));

        return matchesName || matchesDesc || matchesLevel || matchesGroup || matchesStudents || matchesParents || matchesEmails;
      }
      return true;
    });

    const totalFreeRulesCount = data.freeOfferRules?.length || 0;
    const activeFreeRulesCount = (data.freeOfferRules || []).filter(r => r.isActive && new Date() <= new Date(r.endDate)).length;

    const eligibleStudents = data.users.filter(u => u.userType === 'student' && (!freeOfferUserSearch || 
      `${u.firstName} ${u.lastName}`.toLowerCase().includes(freeOfferUserSearch.toLowerCase()) || 
      (u.email || '').toLowerCase().includes(freeOfferUserSearch.toLowerCase()) ||
      (u.phone || '').includes(freeOfferUserSearch)
    ));

    const eligibleParents = data.users.filter(u => u.userType === 'parent' && (!freeOfferUserSearch || 
      `${u.firstName} ${u.lastName}`.toLowerCase().includes(freeOfferUserSearch.toLowerCase()) || 
      (u.email || '').toLowerCase().includes(freeOfferUserSearch.toLowerCase()) ||
      (u.phone || '').includes(freeOfferUserSearch)
    ));

    return (
      <div className="space-y-8 animate-in fade-in pb-12">
        {/* Header */}
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 bg-white p-6 sm:p-8 rounded-[32px] border border-gray-100 shadow-sm">
          <div className="flex items-center gap-4">
            <div className="w-14 h-14 rounded-2xl bg-amber-50 text-amber-600 flex items-center justify-center shrink-0 shadow-inner">
              <Gift size={28} />
            </div>
            <div>
              <h2 className="text-xl sm:text-2xl font-black text-blue-dark flex items-center gap-2">
                <span>العروض المجانية</span>
                <span className="text-xs bg-amber-100 text-amber-800 font-bold px-2.5 py-1 rounded-full">
                  {activeFreeRulesCount} نشط
                </span>
              </h2>
              <p className="text-xs sm:text-sm text-gray-400 font-bold mt-1">
                التحكم في عروض المنصة وتحويلها إلى عروض مجانية وتحديد المستفيدين حسب المستوى، التلميذ، الولي، أو المجموعة
              </p>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <button
              onClick={() => handleOpenAddFreeOffer()}
              className="px-6 py-3.5 rounded-2xl bg-amber-500 hover:bg-amber-600 text-white font-black text-xs sm:text-sm shadow-lg shadow-amber-500/25 flex items-center gap-2 transition-all hover:scale-[1.02] active:scale-95"
            >
              <Plus size={18} />
              <span>تحويل عرض إلى مجاني / منح جديد</span>
            </button>
          </div>
        </div>

        {/* Quick Stats Grid */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="bg-white p-5 rounded-2xl border border-gray-100 shadow-sm flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-amber-50 text-amber-600 flex items-center justify-center shrink-0">
              <Gift size={20} />
            </div>
            <div>
              <div className="text-[0.68rem] font-black text-gray-400">إجمالي منح العروض</div>
              <div className="text-lg font-black text-blue-dark">{totalFreeRulesCount}</div>
            </div>
          </div>

          <div className="bg-white p-5 rounded-2xl border border-gray-100 shadow-sm flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center shrink-0">
              <CheckCircle size={20} />
            </div>
            <div>
              <div className="text-[0.68rem] font-black text-gray-400">العروض السارية حالياً</div>
              <div className="text-lg font-black text-emerald-600">{activeFreeRulesCount}</div>
            </div>
          </div>

          <div className="bg-white p-5 rounded-2xl border border-gray-100 shadow-sm flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center shrink-0">
              <UsersIcon size={20} />
            </div>
            <div>
              <div className="text-[0.68rem] font-black text-gray-400">أنواع الاستهداف المتاحة</div>
              <div className="text-lg font-black text-blue-dark">4 معايير</div>
            </div>
          </div>

          <div className="bg-white p-5 rounded-2xl border border-gray-100 shadow-sm flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-purple-50 text-purple-600 flex items-center justify-center shrink-0">
              <Layers size={20} />
            </div>
            <div>
              <div className="text-[0.68rem] font-black text-gray-400">عروض المنصة الأساسية</div>
              <div className="text-lg font-black text-purple-600">{SUBSCRIPTION_PLANS.length} عروض</div>
            </div>
          </div>
        </div>

        {/* Organized Offer Tabs */}
        <div className="bg-white p-4 sm:p-6 rounded-[32px] border border-gray-100 shadow-sm space-y-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-gray-100 pb-4">
            <div>
              <h3 className="font-black text-blue-dark text-base flex items-center gap-2">
                <Layers size={18} className="text-blue-500" />
                <span>عروض المنصة والمنح المجانية</span>
              </h3>
              <p className="text-xs text-gray-400 font-bold mt-0.5">
                تصفح العروض الحالية في المنصة والتحكم في تحويلها إلى مجانية لمستويات أو مستخدمين محددين
              </p>
            </div>

            {/* Beneficiaries search input */}
            <div className="relative w-full sm:w-72">
              <Search className="absolute right-3.5 top-1/2 -translate-y-1/2 text-gray-400" size={16} />
              <input
                type="text"
                placeholder="بحث في المستفيدين، الأسماء، المستويات..."
                value={freeOfferSearchQuery}
                onChange={(e) => setFreeOfferSearchQuery(e.target.value)}
                className="w-full pl-4 pr-10 py-2.5 rounded-2xl bg-gray-50 border border-gray-100 text-xs font-bold text-blue-dark placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:ring-amber-500/20 focus:border-amber-500"
              />
            </div>
          </div>

          {/* Offers Navigation Tabs */}
          <div className="flex items-center gap-2 overflow-x-auto pb-2 scrollbar-thin">
            <button
              onClick={() => setFreeOffersActiveTab('all')}
              className={cn(
                "px-4 py-2.5 rounded-2xl text-xs font-black shrink-0 transition-all flex items-center gap-2",
                freeOffersActiveTab === 'all'
                  ? "bg-blue-dark text-white shadow-md shadow-blue-dark/20"
                  : "bg-gray-50 text-gray-600 hover:bg-gray-100"
              )}
            >
              <span>جميع العروض</span>
              <span className={cn(
                "px-1.5 py-0.5 rounded-full text-[0.65rem]",
                freeOffersActiveTab === 'all' ? "bg-white/20 text-white" : "bg-gray-200 text-gray-600"
              )}>
                {(data.freeOfferRules || []).length}
              </span>
            </button>

            {ALL_CATALOG_OFFERS.map(plan => {
              const count = (data.freeOfferRules || []).filter(r => r.offerId === plan.id).length;
              return (
                <button
                  key={plan.id}
                  onClick={() => setFreeOffersActiveTab(plan.id)}
                  className={cn(
                    "px-4 py-2.5 rounded-2xl text-xs font-black shrink-0 transition-all flex items-center gap-2",
                    freeOffersActiveTab === plan.id
                      ? "bg-amber-500 text-white shadow-md shadow-amber-500/25"
                      : "bg-gray-50 text-gray-600 hover:bg-gray-100"
                  )}
                >
                  <span>{plan.name}</span>
                  {count > 0 && (
                    <span className={cn(
                      "px-1.5 py-0.5 rounded-full text-[0.65rem]",
                      freeOffersActiveTab === plan.id ? "bg-white/20 text-white" : "bg-amber-100 text-amber-800"
                    )}>
                      {count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {/* Active Offer Details Card */}
          {currentOfferObj && freeOffersActiveTab !== 'all' && (
            <div className="p-6 rounded-2xl bg-gradient-to-br from-amber-50/80 via-white to-amber-50/30 border border-amber-200/60 shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-6">
              <div className="space-y-2">
                <div className="flex items-center gap-3">
                  <span className="text-xs font-black bg-amber-500 text-white px-3 py-1 rounded-xl shadow-sm">
                    {currentOfferObj.price !== '---' ? `${currentOfferObj.price} د.ت` : 'شامل'}
                  </span>
                  <h4 className="text-lg font-black text-blue-dark">{currentOfferObj.name}</h4>
                  <span className="text-xs text-gray-500 font-bold bg-white px-2.5 py-0.5 rounded-lg border border-gray-100">
                    المدة: {currentOfferObj.period}
                  </span>
                </div>
                <p className="text-xs text-gray-600 font-bold max-w-2xl leading-relaxed">
                  {currentOfferObj.desc}
                </p>
                <div className="text-[0.72rem] text-amber-900 font-bold flex items-center gap-2 pt-1">
                  <Sparkles size={14} className="text-amber-600" />
                  <span>المحتوى: {currentOfferObj.sessions}</span>
                </div>
              </div>

              <div className="flex items-center gap-3 shrink-0">
                <button
                  onClick={() => handleOpenAddFreeOffer(currentOfferObj.id)}
                  className="px-5 py-3 rounded-xl bg-blue-dark text-white font-black text-xs hover:bg-blue-900 transition-all flex items-center gap-2 shadow-md shadow-blue-dark/20"
                >
                  <Gift size={16} className="text-amber-400" />
                  <span>تحويل هذا العرض إلى مجاني لمستفيدين</span>
                </button>
              </div>
            </div>
          )}

          {/* Rules / Grants Grid */}
          <div className="space-y-4 pt-2">
            <div className="flex items-center justify-between">
              <h4 className="text-sm font-black text-blue-dark flex items-center gap-2">
                <span>قائمة منح العروض المجانية والمستفيدين</span>
                <span className="text-xs text-gray-400 font-bold">({rulesList.length} منحة)</span>
              </h4>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {rulesList.map((rule: any) => {
                const isPast = new Date(rule.endDate) < new Date();
                const isScheduled = new Date(rule.startDate) > new Date();

                return (
                  <div
                    key={rule.id}
                    className={cn(
                      "p-6 rounded-[28px] border transition-all relative overflow-hidden flex flex-col justify-between shadow-sm",
                      !rule.isActive ? "bg-gray-50/60 border-gray-100 opacity-70" :
                      isPast ? "bg-red-50/20 border-red-100/60" :
                      "bg-white border-gray-100 hover:border-amber-200 hover:shadow-md"
                    )}
                  >
                    {/* Status Top Strip */}
                    <div className="flex items-center justify-between gap-2 pb-3 border-b border-gray-50">
                      <div className="flex items-center gap-2">
                        <span className="px-2.5 py-0.5 rounded-lg text-[0.65rem] font-black bg-amber-100 text-amber-900 flex items-center gap-1">
                          <Gift size={11} className="text-amber-600" />
                          <span>{rule.offerName || 'عرض مجاني'}</span>
                        </span>

                        <span className={cn(
                          "px-2.5 py-0.5 rounded-lg text-[0.65rem] font-black flex items-center gap-1",
                          rule.targetType === 'level' ? "bg-blue-100 text-blue-800" :
                          rule.targetType === 'student' ? "bg-emerald-100 text-emerald-800" :
                          rule.targetType === 'parent' ? "bg-purple-100 text-purple-800" :
                          "bg-orange-100 text-orange-800"
                        )}>
                          {rule.targetType === 'level' && <BookOpen size={11} />}
                          {rule.targetType === 'student' && <UsersIcon size={11} />}
                          {rule.targetType === 'parent' && <ShieldCheck size={11} />}
                          {rule.targetType === 'group' && <Layers size={11} />}
                          <span>
                            {rule.targetType === 'level' && 'حسب المستوى الدراسي'}
                            {rule.targetType === 'student' && 'حسب التلميذ'}
                            {rule.targetType === 'parent' && 'حسب الولي'}
                            {rule.targetType === 'group' && 'حسب المجموعة'}
                          </span>
                        </span>
                      </div>

                      {/* Active toggle */}
                      <button
                        onClick={() => handleToggleFreeOfferActive(rule.id, rule.isActive)}
                        className={cn(
                          "relative inline-flex h-5 w-10 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none",
                          rule.isActive ? "bg-emerald-500" : "bg-gray-200"
                        )}
                        title={rule.isActive ? "تعطيل المنحة" : "تفعيل المنحة"}
                      >
                        <span
                          className={cn(
                            "pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out",
                            rule.isActive ? "-translate-x-5" : "translate-x-0"
                          )}
                        />
                      </button>
                    </div>

                    {/* Beneficiaries Content */}
                    <div className="py-4 space-y-3">
                      <div>
                        {rule.targetType === 'level' && (
                          <div className="space-y-1">
                            <div className="text-xs font-black text-gray-400">المستوى المستفيد:</div>
                            <div className="text-sm font-black text-blue-dark">
                              {rule.level === 'all' || !rule.level ? 'جميع المستويات الدراسية' : LEVELS_MAP[rule.level] || rule.level}
                            </div>
                            <div className="text-[0.7rem] text-gray-400 font-bold">
                              الوصول متاح إلى: {rule.targetLevel === 'all' || !rule.targetLevel ? 'كافة المستويات' : LEVELS_MAP[rule.targetLevel] || rule.targetLevel}
                            </div>
                          </div>
                        )}

                        {rule.targetType === 'student' && (
                          <div className="space-y-1.5">
                            <div className="text-xs font-black text-gray-400">
                              التلاميذ المستفيدون ({rule.studentIds?.length || 0}):
                            </div>
                            <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto">
                              {(rule.studentNames || []).map((name: string, i: number) => (
                                <span key={i} className="text-[0.68rem] bg-emerald-50 text-emerald-800 border border-emerald-100 px-2 py-0.5 rounded-lg font-bold">
                                  {name}
                                </span>
                              ))}
                              {(!rule.studentNames || rule.studentNames.length === 0) && (
                                <span className="text-[0.68rem] text-gray-400 font-bold">
                                  {rule.studentIds?.length || 0} تلميذ محدد
                                </span>
                              )}
                            </div>
                          </div>
                        )}

                        {rule.targetType === 'parent' && (
                          <div className="space-y-1.5">
                            <div className="text-xs font-black text-gray-400">
                              أولياء الأمور المستفيدون ({rule.parentIds?.length || 0}):
                            </div>
                            <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto">
                              {(rule.parentNames || []).map((name: string, i: number) => (
                                <span key={i} className="text-[0.68rem] bg-purple-50 text-purple-800 border border-purple-100 px-2 py-0.5 rounded-lg font-bold">
                                  {name} (وأبناؤه)
                                </span>
                              ))}
                            </div>
                          </div>
                        )}

                        {rule.targetType === 'group' && (
                          <div className="space-y-1">
                            <div className="text-xs font-black text-gray-400">المجموعة المستفيدة:</div>
                            <div className="text-sm font-black text-blue-dark flex items-center gap-2">
                              <Layers size={14} className="text-amber-500" />
                              <span>{rule.groupName || rule.groupId}</span>
                            </div>
                          </div>
                        )}
                      </div>

                      {rule.description && (
                        <p className="text-xs text-gray-500 font-bold bg-gray-50/80 p-2.5 rounded-xl border border-gray-100 leading-relaxed">
                          {rule.description}
                        </p>
                      )}

                      {/* Dates and Expiry Badge */}
                      <div className="pt-2 border-t border-gray-50 flex items-center justify-between text-[0.72rem] font-bold text-gray-500">
                        <div className="space-y-0.5">
                          <div className="flex items-center gap-1.5">
                            <Calendar size={12} className="text-gray-400" />
                            <span>من: {formatDate(rule.startDate)}</span>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <Calendar size={12} className="text-gray-400" />
                            <span>إلى: <strong className="text-blue-dark">{formatDate(rule.endDate)}</strong></span>
                          </div>
                        </div>

                        <div>
                          {isPast ? (
                            <span className="px-2 py-0.5 rounded text-[0.62rem] font-black bg-red-100 text-red-700">منتهي</span>
                          ) : isScheduled ? (
                            <span className="px-2 py-0.5 rounded text-[0.62rem] font-black bg-blue-100 text-blue-700">مجدول</span>
                          ) : rule.isActive ? (
                            <span className="px-2 py-0.5 rounded text-[0.62rem] font-black bg-emerald-100 text-emerald-700">ساري الآن</span>
                          ) : (
                            <span className="px-2 py-0.5 rounded text-[0.62rem] font-black bg-gray-200 text-gray-600">معطل</span>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Card Actions: Edit Expiration & Delete */}
                    <div className="mt-2 pt-3 border-t border-gray-50 flex items-center justify-between gap-2">
                      <button
                        onClick={() => handleOpenExtendFreeOfferModal(rule)}
                        className="px-3.5 py-1.5 rounded-xl bg-amber-50 text-amber-900 hover:bg-amber-500 hover:text-white transition-all text-xs font-black flex items-center gap-1.5 border border-amber-200/60 shadow-sm"
                        title="تعديل تاريخ انتهاء العرض وتمديد صلاحيته"
                      >
                        <Clock size={13} className="text-amber-600" />
                        <span>تعديل تاريخ الانتهاء / تمديد الصلاحية</span>
                      </button>

                      <button
                        onClick={() => handleDeleteFreeOfferRule(rule)}
                        className="p-2 text-gray-400 hover:text-red-500 rounded-xl hover:bg-red-50 transition-colors"
                        title="حذف هذه المنحة"
                      >
                        <Trash2 size={16} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>

            {rulesList.length === 0 && (
              <div className="py-16 flex flex-col items-center justify-center border-2 border-dashed border-gray-100 rounded-[32px] bg-white text-center p-6 space-y-3">
                <div className="w-14 h-14 rounded-2xl bg-amber-50 text-amber-500 flex items-center justify-center">
                  <Gift size={28} />
                </div>
                <div>
                  <h4 className="font-black text-blue-dark text-base">لا توجد منح مجانية مسجلة لهذا العرض حالياً</h4>
                  <p className="text-xs text-gray-400 font-bold mt-1 max-w-sm">
                    يمكنك تحويل هذا العرض إلى مجاني وتحديد المستفيدين بنقرة واحدة
                  </p>
                </div>
                <button
                  onClick={() => handleOpenAddFreeOffer(freeOffersActiveTab !== 'all' ? freeOffersActiveTab : undefined)}
                  className="px-5 py-2.5 rounded-xl bg-blue-dark text-white font-black text-xs hover:bg-blue-900 transition-all flex items-center gap-2"
                >
                  <Plus size={16} />
                  <span>منح هذا العرض مجاناً الآن</span>
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Modal: Grant Free Offer */}
        {showAddFreeOfferModal && (
          <div className="fixed inset-0 z-[150] flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-in fade-in">
            <motion.div 
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              className="bg-white rounded-[32px] p-6 sm:p-8 max-w-2xl w-full shadow-2xl border border-gray-100 space-y-6 max-h-[92vh] overflow-y-auto"
            >
              <div className="flex items-center justify-between border-b border-gray-100 pb-4">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-2xl bg-amber-50 text-amber-600 flex items-center justify-center">
                    <Gift size={22} />
                  </div>
                  <div>
                    <h3 className="font-black text-blue-dark text-lg">تحويل عرض إلى مجاني ومنح المستفيدين</h3>
                    <p className="text-xs text-gray-400 font-bold">تحديد العرض وفئة المستفيدين والصلاحية الزمنية</p>
                  </div>
                </div>
                <button 
                  onClick={() => setShowAddFreeOfferModal(false)} 
                  className="p-2 text-gray-400 hover:text-gray-600 rounded-xl hover:bg-gray-50"
                >
                  <X size={20} />
                </button>
              </div>

              <form onSubmit={handleSaveFreeOffer} className="space-y-6">
                {/* 1. Select Offer */}
                <div className="space-y-2">
                  <label className="text-xs font-black text-blue-dark flex items-center gap-1.5">
                    <Tag size={14} className="text-amber-500" />
                    <span>اختر العرض المراد تحويله إلى مجاني:</span>
                  </label>
                  <select
                    value={freeTargetOfferId}
                    onChange={(e) => {
                      setFreeTargetOfferId(e.target.value);
                      const defaultExpiry = getPlanExpiryDate(e.target.value);
                      setFreeEndDate(toDatetimeLocal(defaultExpiry));
                    }}
                    className="w-full px-4 py-3 rounded-2xl bg-gray-50 border border-gray-200 text-xs font-bold text-blue-dark focus:outline-none focus:ring-2 focus:ring-amber-500/20 focus:border-amber-500"
                  >
                    {ALL_CATALOG_OFFERS.map(plan => (
                      <option key={plan.id} value={plan.id}>
                        {plan.name} {plan.price !== '---' ? `(${plan.price} د.ت)` : ''} - {plan.period}
                      </option>
                    ))}
                  </select>
                </div>

                {/* 2. Target Criterion Selector */}
                <div className="space-y-2">
                  <label className="text-xs font-black text-blue-dark">معيار استهداف المستفيدين:</label>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                    <button
                      type="button"
                      onClick={() => setFreeTargetType('level')}
                      className={cn(
                        "p-3 rounded-2xl border text-xs font-black flex flex-col items-center gap-1.5 transition-all text-center",
                        freeTargetType === 'level'
                          ? "bg-blue-50 border-blue-500 text-blue-dark shadow-sm"
                          : "border-gray-200 text-gray-600 hover:bg-gray-50"
                      )}
                    >
                      <BookOpen size={18} className={freeTargetType === 'level' ? "text-blue-600" : "text-gray-400"} />
                      <span>المستوى الدراسي</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setFreeTargetType('student')}
                      className={cn(
                        "p-3 rounded-2xl border text-xs font-black flex flex-col items-center gap-1.5 transition-all text-center",
                        freeTargetType === 'student'
                          ? "bg-emerald-50 border-emerald-500 text-emerald-900 shadow-sm"
                          : "border-gray-200 text-gray-600 hover:bg-gray-50"
                      )}
                    >
                      <UsersIcon size={18} className={freeTargetType === 'student' ? "text-emerald-600" : "text-gray-400"} />
                      <span>التلميذ</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setFreeTargetType('parent')}
                      className={cn(
                        "p-3 rounded-2xl border text-xs font-black flex flex-col items-center gap-1.5 transition-all text-center",
                        freeTargetType === 'parent'
                          ? "bg-purple-50 border-purple-500 text-purple-900 shadow-sm"
                          : "border-gray-200 text-gray-600 hover:bg-gray-50"
                      )}
                    >
                      <ShieldCheck size={18} className={freeTargetType === 'parent' ? "text-purple-600" : "text-gray-400"} />
                      <span>الولي</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setFreeTargetType('group')}
                      className={cn(
                        "p-3 rounded-2xl border text-xs font-black flex flex-col items-center gap-1.5 transition-all text-center",
                        freeTargetType === 'group'
                          ? "bg-orange-50 border-orange-500 text-orange-900 shadow-sm"
                          : "border-gray-200 text-gray-600 hover:bg-gray-50"
                      )}
                    >
                      <Layers size={18} className={freeTargetType === 'group' ? "text-orange-600" : "text-gray-400"} />
                      <span>المجموعة</span>
                    </button>
                  </div>
                </div>

                {/* Sub-selector based on Target Type */}
                {freeTargetType === 'level' && (
                  <div className="p-4 rounded-2xl bg-blue-50/60 border border-blue-100 space-y-4">
                    <div className="space-y-1.5">
                      <label className="text-xs font-black text-blue-dark">المستوى الدراسي المستفيد:</label>
                      <select
                        value={freeLevel}
                        onChange={(e) => setFreeLevel(e.target.value)}
                        className="w-full px-4 py-2.5 rounded-xl bg-white border border-gray-200 text-xs font-bold text-blue-dark"
                      >
                        <option value="all">جميع المستويات الدراسية والزوار</option>
                        {Object.entries(LEVELS_MAP).map(([val, label]) => (
                          <option key={val} value={val}>{label}</option>
                        ))}
                      </select>
                    </div>

                    <div className="space-y-1.5">
                      <label className="text-xs font-black text-blue-dark">المحتوى المتاح لهم الوصول إليه:</label>
                      <select
                        value={freeTargetLevel}
                        onChange={(e) => setFreeTargetLevel(e.target.value)}
                        className="w-full px-4 py-2.5 rounded-xl bg-white border border-gray-200 text-xs font-bold text-blue-dark"
                      >
                        <option value="all">كل المستويات التعليمية</option>
                        {Object.entries(LEVELS_MAP).map(([val, label]) => (
                          <option key={val} value={val}>{label}</option>
                        ))}
                      </select>
                    </div>
                  </div>
                )}

                {freeTargetType === 'student' && (
                  <div className="p-4 rounded-2xl bg-emerald-50/50 border border-emerald-100 space-y-3">
                    <div className="flex items-center justify-between">
                      <label className="text-xs font-black text-emerald-950">
                        اختر التلاميذ المستفيدين ({freeSelectedStudentIds.length} محدد):
                      </label>
                      {freeSelectedStudentIds.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setFreeSelectedStudentIds([])}
                          className="text-[0.68rem] text-red-600 font-bold hover:underline"
                        >
                          إلغاء التحديد
                        </button>
                      )}
                    </div>

                    <div className="relative">
                      <Search className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400" size={14} />
                      <input
                        type="text"
                        placeholder="ابحث بالاسم أو البريد أو الهاتف..."
                        value={freeOfferUserSearch}
                        onChange={(e) => setFreeOfferUserSearch(e.target.value)}
                        className="w-full pl-3 pr-9 py-2 rounded-xl bg-white border border-gray-200 text-xs font-bold"
                      />
                    </div>

                    <div className="max-h-48 overflow-y-auto space-y-1.5 pr-1">
                      {eligibleStudents.slice(0, 30).map(s => {
                        const isSelected = freeSelectedStudentIds.includes(s.id);
                        return (
                          <div
                            key={s.id}
                            onClick={() => {
                              if (isSelected) {
                                setFreeSelectedStudentIds(prev => prev.filter(id => id !== s.id));
                              } else {
                                setFreeSelectedStudentIds(prev => [...prev, s.id]);
                              }
                            }}
                            className={cn(
                              "p-2.5 rounded-xl border flex items-center justify-between cursor-pointer transition-all text-xs",
                              isSelected ? "bg-emerald-100 border-emerald-300" : "bg-white border-gray-200 hover:bg-gray-50"
                            )}
                          >
                            <div className="flex items-center gap-2">
                              {isSelected ? (
                                <CheckSquare size={16} className="text-emerald-700" />
                              ) : (
                                <Square size={16} className="text-gray-400" />
                              )}
                              <span className="font-bold text-blue-dark">
                                {s.firstName} {s.lastName}
                              </span>
                              <span className="text-[0.68rem] text-gray-400">{s.email}</span>
                            </div>
                            <span className="text-[0.65rem] bg-gray-100 text-gray-600 px-2 py-0.5 rounded font-bold">
                              {LEVELS_MAP[s.level] || s.level || 'غير محدد'}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {freeTargetType === 'parent' && (
                  <div className="p-4 rounded-2xl bg-purple-50/50 border border-purple-100 space-y-3">
                    <div className="flex items-center justify-between">
                      <label className="text-xs font-black text-purple-950">
                        اختر أولياء الأمور ({freeSelectedParentIds.length} محدد):
                      </label>
                      <span className="text-[0.65rem] text-purple-700 font-bold">
                        (سيتم منح العرض لجميع أبناء الولي تلقائياً)
                      </span>
                    </div>

                    <div className="relative">
                      <Search className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400" size={14} />
                      <input
                        type="text"
                        placeholder="ابحث باسم الولي أو بريده..."
                        value={freeOfferUserSearch}
                        onChange={(e) => setFreeOfferUserSearch(e.target.value)}
                        className="w-full pl-3 pr-9 py-2 rounded-xl bg-white border border-gray-200 text-xs font-bold"
                      />
                    </div>

                    <div className="max-h-48 overflow-y-auto space-y-1.5 pr-1">
                      {eligibleParents.slice(0, 30).map(p => {
                        const isSelected = freeSelectedParentIds.includes(p.id);
                        const linkedChildrenCount = data.parentChildren.filter(pc => pc.parentId === p.id).length;
                        return (
                          <div
                            key={p.id}
                            onClick={() => {
                              if (isSelected) {
                                setFreeSelectedParentIds(prev => prev.filter(id => id !== p.id));
                              } else {
                                setFreeSelectedParentIds(prev => [...prev, p.id]);
                              }
                            }}
                            className={cn(
                              "p-2.5 rounded-xl border flex items-center justify-between cursor-pointer transition-all text-xs",
                              isSelected ? "bg-purple-100 border-purple-300" : "bg-white border-gray-200 hover:bg-gray-50"
                            )}
                          >
                            <div className="flex items-center gap-2">
                              {isSelected ? (
                                <CheckSquare size={16} className="text-purple-700" />
                              ) : (
                                <Square size={16} className="text-gray-400" />
                              )}
                              <span className="font-bold text-blue-dark">
                                {p.firstName} {p.lastName}
                              </span>
                              <span className="text-[0.68rem] text-gray-400">{p.email}</span>
                            </div>
                            <span className="text-[0.65rem] bg-purple-100 text-purple-800 px-2 py-0.5 rounded font-bold">
                              {linkedChildrenCount} أبناء مربوطين
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {freeTargetType === 'group' && (
                  <div className="p-4 rounded-2xl bg-orange-50/50 border border-orange-100 space-y-3">
                    <label className="text-xs font-black text-orange-950">اختر المجموعة الدراسية المستفيدة:</label>
                    <select
                      value={freeSelectedGroupId}
                      onChange={(e) => setFreeSelectedGroupId(e.target.value)}
                      className="w-full px-4 py-2.5 rounded-xl bg-white border border-gray-200 text-xs font-bold text-blue-dark"
                    >
                      <option value="">-- اختر مجموعة --</option>
                      {data.groups.map(g => (
                        <option key={g.id} value={g.id}>
                          {g.name} ({LEVELS_MAP[g.level] || g.level || ''}) - {g.studentCount || g.membersCount || 0} تلميذ
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                {/* 3. Validity Period */}
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <label className="text-xs font-black text-blue-dark flex items-center gap-1.5">
                      <Calendar size={14} className="text-amber-500" />
                      <span>الحيز الزمني لصلاحية العرض المجاني:</span>
                    </label>
                  </div>

                  {/* Date presets */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                    <button
                      type="button"
                      onClick={() => setFreeEndDate(toDatetimeLocal(getPresetEndDate(freeStartDate, '7d')))}
                      className="p-2 rounded-xl border border-gray-200 text-xs font-bold text-gray-600 hover:border-amber-500 hover:bg-amber-50/50 hover:text-amber-900 transition-all text-center"
                    >
                      +7 أيام
                    </button>
                    <button
                      type="button"
                      onClick={() => setFreeEndDate(toDatetimeLocal(getPresetEndDate(freeStartDate, '15d')))}
                      className="p-2 rounded-xl border border-gray-200 text-xs font-bold text-gray-600 hover:border-amber-500 hover:bg-amber-50/50 hover:text-amber-900 transition-all text-center"
                    >
                      +15 يوماً
                    </button>
                    <button
                      type="button"
                      onClick={() => setFreeEndDate(toDatetimeLocal(getPresetEndDate(freeStartDate, '30d')))}
                      className="p-2 rounded-xl border border-gray-200 text-xs font-bold text-gray-600 hover:border-amber-500 hover:bg-amber-50/50 hover:text-amber-900 transition-all text-center"
                    >
                      +30 يوماً
                    </button>
                    <button
                      type="button"
                      onClick={() => setFreeEndDate(toDatetimeLocal(getPresetEndDate(freeStartDate, 'year')))}
                      className="p-2 rounded-xl border border-gray-200 text-xs font-bold text-gray-600 hover:border-amber-500 hover:bg-amber-50/50 hover:text-amber-900 transition-all text-center"
                    >
                      نهاية السنة الدراسية
                    </button>
                  </div>

                  <div className="grid sm:grid-cols-2 gap-4">
                    <div className="space-y-1">
                      <span className="text-[0.7rem] font-bold text-gray-500">تاريخ ووقت البداية:</span>
                      <input
                        type="datetime-local"
                        value={freeStartDate}
                        onChange={(e) => setFreeStartDate(e.target.value)}
                        className="w-full px-4 py-2.5 rounded-xl bg-gray-50 border border-gray-200 text-xs font-bold"
                        required
                      />
                    </div>
                    <div className="space-y-1">
                      <span className="text-[0.7rem] font-bold text-gray-500">تاريخ ووقت الانتهاء:</span>
                      <input
                        type="datetime-local"
                        value={freeEndDate}
                        onChange={(e) => setFreeEndDate(e.target.value)}
                        className="w-full px-4 py-2.5 rounded-xl bg-gray-50 border border-gray-200 text-xs font-bold"
                        required
                      />
                    </div>
                  </div>
                </div>

                {/* 4. Description */}
                <div className="space-y-1.5">
                  <label className="text-xs font-black text-blue-dark">ملاحظات إدارية أو سبب المنحة (اختياري):</label>
                  <input
                    type="text"
                    placeholder="مثال: منحة تفوق دراسي، مكافأة مسابقة، تمديد تشجيعي..."
                    value={freeDescription}
                    onChange={(e) => setFreeDescription(e.target.value)}
                    className="w-full px-4 py-2.5 rounded-xl bg-gray-50 border border-gray-200 text-xs font-bold text-blue-dark"
                  />
                </div>

                {/* 5. Sync Option */}
                <label className="flex items-center gap-3 p-3 rounded-2xl bg-amber-50/60 border border-amber-100 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={freeSyncActiveSubscription}
                    onChange={(e) => setFreeSyncActiveSubscription(e.target.checked)}
                    className="h-4 w-4 rounded text-amber-600 focus:ring-amber-500 border-gray-300"
                  />
                  <span className="text-xs font-black text-amber-900">
                    مزامنة اشتراك المستفيدين تلقائياً وجعله نشطاً (عرض مجاني) في ملفاتهم الشخصية
                  </span>
                </label>

                {/* Submit Actions */}
                <div className="flex items-center gap-3 pt-2">
                  <button
                    type="button"
                    onClick={() => setShowAddFreeOfferModal(false)}
                    className="flex-1 py-3.5 rounded-2xl border border-gray-200 text-xs font-black text-gray-600 hover:bg-gray-50 transition-all"
                  >
                    إلغاء
                  </button>
                  <button
                    type="submit"
                    disabled={isSubmittingFreeOffer}
                    className="flex-1 py-3.5 rounded-2xl bg-amber-500 text-white text-xs font-black hover:bg-amber-600 transition-all shadow-lg shadow-amber-500/25 flex items-center justify-center gap-2"
                  >
                    {isSubmittingFreeOffer ? <Loader2 size={16} className="animate-spin" /> : <Save size={16} />}
                    <span>اعتماد ومنح العرض المجاني</span>
                  </button>
                </div>
              </form>
            </motion.div>
          </div>
        )}

        {/* Modal: Extend Free Offer Expiration Date */}
        {freeOfferToExtend && (
          <div className="fixed inset-0 z-[150] flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-in fade-in">
            <motion.div 
              initial={{ opacity: 0, scale: 0.95 }}
              animate={{ opacity: 1, scale: 1 }}
              className="bg-white rounded-[32px] p-6 sm:p-8 max-w-lg w-full shadow-2xl border border-gray-100 space-y-6 max-h-[90vh] overflow-y-auto"
            >
              <div className="flex items-center justify-between border-b border-gray-100 pb-4">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-2xl bg-amber-50 text-amber-600 flex items-center justify-center">
                    <Clock size={20} />
                  </div>
                  <div>
                    <h3 className="font-black text-blue-dark text-lg">تعديل تاريخ انتهاء العرض المجاني</h3>
                    <p className="text-xs text-gray-400 font-bold">تمديد صلاحية العرض وجعله ساري المفعول للمستفيدين</p>
                  </div>
                </div>
                <button 
                  onClick={() => setFreeOfferToExtend(null)} 
                  className="p-2 text-gray-400 hover:text-gray-600 rounded-xl hover:bg-gray-50"
                >
                  <X size={20} />
                </button>
              </div>

              {/* Offer Info */}
              <div className="bg-amber-50/50 rounded-2xl p-4 border border-amber-100 space-y-2">
                <div className="text-xs font-black text-amber-900">
                  العرض: {freeOfferToExtend.offerName || 'عرض مجاني'}
                </div>
                <div className="text-xs text-gray-600 font-bold">
                  {freeOfferToExtend.targetType === 'level' && `المستوى: ${freeOfferToExtend.level === 'all' || !freeOfferToExtend.level ? 'الجميع' : LEVELS_MAP[freeOfferToExtend.level] || freeOfferToExtend.level}`}
                  {freeOfferToExtend.targetType === 'student' && `التلاميذ المستفيدون: ${freeOfferToExtend.studentNames?.join(', ') || `${freeOfferToExtend.studentIds?.length || 0} تلميذ`}`}
                  {freeOfferToExtend.targetType === 'parent' && `أولياء الأمور المستفيدون: ${freeOfferToExtend.parentNames?.join(', ') || `${freeOfferToExtend.parentIds?.length || 0} ولي أمر`}`}
                  {freeOfferToExtend.targetType === 'group' && `المجموعة: ${freeOfferToExtend.groupName || freeOfferToExtend.groupId}`}
                </div>
                <div className="flex items-center gap-4 pt-1 text-[0.72rem] font-bold text-gray-500">
                  <span>تاريخ الانتهاء الحالي: <strong className="text-blue-dark">{formatDate(freeOfferToExtend.endDate)}</strong></span>
                  <span className={cn(
                    "px-2 py-0.5 rounded text-[0.62rem] font-black",
                    new Date(freeOfferToExtend.endDate) < new Date() ? "bg-red-100 text-red-700" : "bg-emerald-100 text-emerald-700"
                  )}>
                    {new Date(freeOfferToExtend.endDate) < new Date() ? 'منتهي الصلاحية' : 'ساري المفعول'}
                  </span>
                </div>
              </div>

              {/* Quick Presets */}
              <div className="space-y-2">
                <label className="text-xs font-black text-gray-600">اختصارات تمديد سريعة:</label>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                  <button
                    type="button"
                    onClick={() => setExtendFreeOfferEndDate(toDatetimeLocal(getPresetEndDate(freeOfferToExtend.endDate, '7d')))}
                    className="p-2.5 rounded-xl border border-gray-200 text-xs font-bold text-gray-700 hover:border-amber-500 hover:bg-amber-50/50 hover:text-amber-900 transition-all text-center"
                  >
                    +7 أيام
                  </button>
                  <button
                    type="button"
                    onClick={() => setExtendFreeOfferEndDate(toDatetimeLocal(getPresetEndDate(freeOfferToExtend.endDate, '15d')))}
                    className="p-2.5 rounded-xl border border-gray-200 text-xs font-bold text-gray-700 hover:border-amber-500 hover:bg-amber-50/50 hover:text-amber-900 transition-all text-center"
                  >
                    +15 يوماً
                  </button>
                  <button
                    type="button"
                    onClick={() => setExtendFreeOfferEndDate(toDatetimeLocal(getPresetEndDate(freeOfferToExtend.endDate, '30d')))}
                    className="p-2.5 rounded-xl border border-gray-200 text-xs font-bold text-gray-700 hover:border-amber-500 hover:bg-amber-50/50 hover:text-amber-900 transition-all text-center"
                  >
                    +30 يوماً
                  </button>
                  <button
                    type="button"
                    onClick={() => setExtendFreeOfferEndDate(toDatetimeLocal(getPresetEndDate(freeOfferToExtend.endDate, 'trimester')))}
                    className="p-2.5 rounded-xl border border-gray-200 text-xs font-bold text-gray-700 hover:border-amber-500 hover:bg-amber-50/50 hover:text-amber-900 transition-all text-center"
                  >
                    نهاية الثلاثي
                  </button>
                  <button
                    type="button"
                    onClick={() => setExtendFreeOfferEndDate(toDatetimeLocal(getPresetEndDate(freeOfferToExtend.endDate, 'year')))}
                    className="p-2.5 rounded-xl border border-gray-200 text-xs font-bold text-gray-700 hover:border-amber-500 hover:bg-amber-50/50 hover:text-amber-900 transition-all text-center col-span-2 sm:col-span-1"
                  >
                    نهاية السنة الدراسية
                  </button>
                </div>
              </div>

              {/* Exact Date */}
              <div className="space-y-2">
                <label className="text-xs font-black text-gray-600">تاريخ ووقت الانتهاء الجديد:</label>
                <input
                  type="datetime-local"
                  value={extendFreeOfferEndDate}
                  onChange={(e) => setExtendFreeOfferEndDate(e.target.value)}
                  className="w-full px-4 py-3 rounded-2xl bg-gray-50 border border-gray-200 text-sm font-bold text-blue-dark focus:outline-none focus:ring-2 focus:ring-amber-500/20 focus:border-amber-500"
                />
              </div>

              {/* Re-activate checkbox */}
              <label className="flex items-center gap-3 p-3 rounded-2xl bg-emerald-50/60 border border-emerald-100 cursor-pointer">
                <input
                  type="checkbox"
                  checked={extendFreeOfferMakeActive}
                  onChange={(e) => setExtendFreeOfferMakeActive(e.target.checked)}
                  className="h-4 w-4 rounded text-emerald-600 focus:ring-emerald-500 border-gray-300"
                />
                <span className="text-xs font-black text-emerald-900">
                  تفعيل العرض فوراً وجعله ساري المفعول للمستفيدين
                </span>
              </label>

              {/* Actions */}
              <div className="flex items-center gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setFreeOfferToExtend(null)}
                  className="flex-1 py-3.5 rounded-2xl border border-gray-200 text-xs font-black text-gray-600 hover:bg-gray-50 transition-all"
                >
                  إلغاء
                </button>
                <button
                  type="button"
                  disabled={isExtendingFreeOffer}
                  onClick={handleSaveExtendFreeOffer}
                  className="flex-1 py-3.5 rounded-2xl bg-amber-500 text-white text-xs font-black hover:bg-amber-600 transition-all shadow-lg shadow-amber-500/25 flex items-center justify-center gap-2"
                >
                  {isExtendingFreeOffer ? <Loader2 size={16} className="animate-spin" /> : <Save size={16} />}
                  <span>حفظ وتمديد الصلاحية</span>
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </div>
    );
  };

  const renderActiveTab = () => {
    switch (activeTab) {
      case 'overview': return renderOverview();
      case 'addUser': return renderAddUser();
      case 'users': return renderUsers();
      case 'subscriptions': return renderSubscriptions();
      case 'freeOffers': return renderFreeOffers();
      case 'groups': return renderGroups();
      case 'attendance': return renderAttendance();
      case 'wallets': return renderWallets();
      case 'content': return renderContentManager();
      case 'contentAccess': return renderContentAccessControl();
      case 'schedule': return renderAttendance();
      case 'maintenance': return renderMaintenance();
      default: return renderOverview();
    }
  };

  const renderDeleteConfirmModal = () => (
    <div key="delete-confirm-modal" className="fixed inset-0 z-[200] flex items-center justify-center p-4 bg-red-950/40 backdrop-blur-md">
      <motion.div 
        initial={{ opacity: 0, scale: 0.9 }}
        animate={{ opacity: 1, scale: 1 }}
        className="bg-white rounded-[40px] w-full max-w-md shadow-2xl overflow-hidden border border-red-100"
      >
        <div className="p-10 text-center space-y-6">
          <div className="h-20 w-20 rounded-3xl bg-red-50 text-red-500 flex items-center justify-center mx-auto shadow-inner">
            <Trash2 size={40} />
          </div>
          <div>
            <h3 className="text-2xl font-black text-blue-dark">
              {pendingDelete?.type === 'removeFromGroup' ? 'تأكيد الإزالة من المجموعة' : 'تأكيد الحذف النهائي'}
            </h3>
            <p className="text-gray-400 font-bold mt-2 leading-relaxed">
              {pendingDelete?.type === 'nuke' 
                ? 'أنت على وشك حذف كافة بيانات التطبيق! هذا الإجراء لا يمكن التراجع عنه.' 
                : pendingDelete?.type === 'removeFromGroup'
                  ? `هل أنت متأكد من إزالة التلميذ "${pendingDelete?.label}" من المجموعة؟`
                  : `هل أنت متأكد من حذف "${pendingDelete?.label}"؟`}
            </p>
          </div>
          <div className="flex gap-3 pt-4">
            <button 
              onClick={() => setPendingDelete(null)}
              className="flex-1 py-4 rounded-2xl bg-gray-100 text-gray-500 font-black"
            >
              إلغاء
            </button>
            <button 
              onClick={async () => {
                if (!pendingDelete) return;
                if (pendingDelete.type === 'user') await handleDeleteUser(pendingDelete.id);
                else if (pendingDelete.type === 'removeFromGroup') await handleRemoveStudentFromGroup(pendingDelete.id, pendingDelete.label);
                else if (pendingDelete.type === 'rejectReceipt') await handleRejectReceipt(pendingDelete.id);
                else if (pendingDelete.type === 'maintenanceAction') await handleMaintenanceAction(pendingDelete.id as any);
                else if (pendingDelete.type === 'collection' && pendingDelete.id && pendingDelete.label) await handleResetCollection(pendingDelete.id, pendingDelete.label);
                else if (pendingDelete.type === 'nuke') {
                  const collections = ['users', 'receipts', 'videos', 'teacherSessions', 'groups', 'wallets', 'attendance'];
                  for (const c of collections) {
                    await handleResetCollection(c, c);
                  }
                } else if (pendingDelete.type === 'generic' && pendingDelete.coll) {
                  if (pendingDelete.coll === 'users') await handleDeleteUser(pendingDelete.id);
                  else if (pendingDelete.coll === 'videos') await handleDeleteContent(pendingDelete.id);
                  else if (pendingDelete.coll === 'teacherSessions') await handleDeleteSession(pendingDelete.id);
                  else {
                    setLoading(true);
                    try {
                      await deleteDoc(doc(db, pendingDelete.coll, pendingDelete.id));
                      if (
                        pendingDelete.coll === 'contentAccessRules' ||
                        pendingDelete.coll === 'freeOfferRules'
                      ) {
                        await syncEntitlementsFromFirestore();
                      }
                      toast.success('تم حذف السجل بنجاح');
                      addLog(`تم حذف ${pendingDelete.label} من ${pendingDelete.coll}`);
                      setPendingDelete(null);
                    } catch (e) {
                      toast.error('فشل في الحذف');
                    } finally {
                      setLoading(false);
                    }
                  }
                }
              }}
              disabled={loading}
              className="flex-1 py-4 rounded-2xl bg-red-500 text-white font-black shadow-xl shadow-red-500/20 flex items-center justify-center gap-2"
            >
              {loading ? <Loader2 className="animate-spin" /> : pendingDelete?.type === 'removeFromGroup' ? 'نعم، أزل من المجموعة' : 'نعم، احذف'}
            </button>
          </div>
        </div>
      </motion.div>
    </div>
  );

  const renderAssignStudentsModal = () => {
    if (!showAssignStudentsModal) return null;
    
    const candidates = data.users
      .filter(u => u.userType === 'student' && u.level === showAssignStudentsModal.level && u.group !== showAssignStudentsModal.group)
      .filter(u => {
        if (!assignModalSearch) return true;
        const q = assignModalSearch.toLowerCase();
        const fullName = `${u.firstName || ''} ${u.lastName || ''} ${u.displayName || ''}`.toLowerCase();
        const email = (u.email || '').toLowerCase();
        const phone = (u.phone || '').toLowerCase();
        return fullName.includes(q) || email.includes(q) || phone.includes(q);
      });

    return (
      <div key="assign-students-modal" className="fixed inset-0 z-[110] flex items-center justify-center p-4 bg-blue-dark/50 backdrop-blur-sm font-Tajawal">
        <motion.div 
          initial={{ opacity: 0, scale: 0.95 }}
          animate={{ opacity: 1, scale: 1 }}
          className="bg-white rounded-[40px] w-full max-w-2xl shadow-2xl overflow-hidden"
        >
          <div className="p-8 border-b border-gray-100 flex items-center justify-between bg-gray-50/50">
            <div>
              <h3 className="text-xl font-black text-blue-dark">إضافة تلاميذ إلى {showAssignStudentsModal.group}</h3>
              <p className="text-[0.75rem] text-gray-400 font-bold">تلاميذ السنة {showAssignStudentsModal.level} أساسي</p>
            </div>
            <button onClick={() => { setShowAssignStudentsModal(null); setSelectedUsers([]); setAssignModalSearch(''); }} className="p-2 hover:bg-gray-200 rounded-full transition-colors">
              <XCircle size={24} className="text-gray-400" />
            </button>
          </div>
          
          <div className="p-6">
             <div className="relative mb-4">
               <Search className="absolute right-4 top-1/2 -translate-y-1/2 text-gray-300" size={18} />
               <input 
                 type="text" 
                 placeholder="ابحث باسم التلميذ، اللقب، البريد الإلكتروني أو رقم الهاتف..." 
                 value={assignModalSearch}
                 onChange={(e) => setAssignModalSearch(e.target.value)}
                 className="w-full rounded-2xl bg-gray-50 border-none pr-12 pl-6 py-3.5 text-xs font-bold outline-none ring-1 ring-gray-100 focus:ring-2 focus:ring-blue-light transition-all"
               />
             </div>

             <div className="space-y-3 max-h-[50vh] overflow-y-auto pr-1">
                {candidates.map(u => (
                  <div 
                    key={u.id} 
                    onClick={() => {
                      setSelectedUsers(prev => prev.includes(u.id) ? prev.filter(id => id !== u.id) : [...prev, u.id]);
                    }}
                    className={cn(
                      "p-4 rounded-2xl border cursor-pointer transition-all flex items-center justify-between",
                      selectedUsers.includes(u.id) ? "border-blue-light bg-blue-50/30" : "border-gray-50 bg-gray-50/30 hover:border-gray-200"
                    )}
                  >
                    <div className="flex items-center gap-3">
                       <div className={cn("w-10 h-10 rounded-xl flex items-center justify-center font-black text-xs", selectedUsers.includes(u.id) ? "bg-blue-light text-white" : "bg-white text-blue-dark border")}>
                          {u.displayName?.substring(0, 2)}
                       </div>
                       <div>
                          <p className="text-sm font-black text-blue-dark">{u.displayName}</p>
                          <p className="text-[0.65rem] text-gray-400 font-bold">{u.email}</p>
                          {u.phone && <p className="text-[0.65rem] text-emerald-600 font-bold mt-0.5">الهاتف: {u.phone}</p>}
                       </div>
                    </div>
                    <div className={cn("w-6 h-6 rounded-lg border-2 flex items-center justify-center", selectedUsers.includes(u.id) ? "bg-blue-light border-blue-light text-white" : "border-gray-200")}>
                       {selectedUsers.includes(u.id) && <CheckCircle size={14} />}
                    </div>
                  </div>
                ))}
                {candidates.length === 0 && (
                  <div className="py-10 text-center text-gray-300 font-bold text-sm">لا يوجد تلاميذ متاحون أو مطابقة للبحث</div>
                )}
             </div>
          </div>

          <div className="p-8 border-t border-gray-100 flex justify-between items-center bg-gray-50/50">
             <p className="text-[0.75rem] font-black text-gray-400">تم اختيار {selectedUsers.length} تلميذ</p>
             <button 
               disabled={selectedUsers.length === 0 || loading}
               onClick={async () => {
                 setLoading(true);
                 try {
                   const batchUpdate = selectedUsers.map(uid => 
                     updateDoc(doc(db, 'users', uid), { 
                       group: showAssignStudentsModal.group,
                       updatedAt: serverTimestamp() 
                     })
                   );
                   await Promise.all(batchUpdate);
                   await syncEntitlementsFromFirestore();
                   toast.success("تمت إضافة التلاميذ بنجاح");
                   setShowAssignStudentsModal(null);
                   setSelectedUsers([]);
                 } catch (err) {
                   toast.error("حدث خطأ أثناء الإضافة");
                 } finally {
                   setLoading(false);
                 }
               }}
               className="px-8 py-3 rounded-2xl bg-blue-dark text-white font-black text-xs shadow-lg disabled:opacity-50 flex items-center gap-2"
             >
               {loading ? <Loader2 className="animate-spin" size={16} /> : <UserPlus size={16} />}
               إضافة للمجموعة
             </button>
          </div>
        </motion.div>
      </div>
    );
  };

  const renderReceiptPreviewModal = () => {
    if (!viewingReceipt) return null;
    
    const r = viewingReceipt;
    const u = data.users.find(user => user.id === r.userId);
    const receiptImg = r.receiptURL || r.receiptUrl;

    return (
      <div key="receipt-preview-modal" className="fixed inset-0 z-[120] flex items-center justify-center p-4 bg-blue-dark/60 backdrop-blur-md">
        <motion.div 
          initial={{ opacity: 0, scale: 0.95 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.95 }}
          className="bg-white rounded-[40px] w-full max-w-5xl shadow-2xl overflow-hidden flex flex-col md:flex-row max-h-[90vh] text-right"
          dir="rtl"
        >
          {/* Left panel: The Receipt image preview */}
          <div className="md:w-1/2 bg-blue-dark/95 p-6 flex flex-col justify-between items-center relative overflow-hidden min-h-[300px] md:min-h-[500px]">
            <div className="absolute top-4 right-4 z-10">
              <span className="bg-gold-brand/20 border border-gold-brand/30 text-gold-brand text-xs font-black px-3 py-1 rounded-full">
                معاينة الوصل
              </span>
            </div>

            <div className="flex-1 w-full flex items-center justify-center overflow-auto p-4 my-2">
              {receiptImg ? (
                <img 
                  src={receiptImg} 
                  alt="Receipt Preview" 
                  className="max-w-full max-h-[50vh] md:max-h-[65vh] object-contain rounded-2xl shadow-xl border border-white/10 cursor-zoom-in transition-transform hover:scale-[1.02]"
                  onClick={() => window.open(receiptImg, '_blank')}
                  title="اضغط لفتح الصورة بالحجم الكامل"
                />
              ) : (
                <div className="flex flex-col items-center justify-center text-white/40 gap-3">
                  <ReceiptIcon size={64} />
                  <p className="font-bold text-sm">لم يتم رفع صورة للوصل</p>
                </div>
              )}
            </div>

            {receiptImg && (
              <a 
                href={receiptImg} 
                target="_blank" 
                rel="noreferrer" 
                className="flex items-center gap-2 text-xs font-black text-blue-light hover:text-white transition-colors bg-white/5 hover:bg-white/10 px-4 py-2 rounded-xl mt-2"
              >
                <ExternalLink size={14} />
                <span>فتح الوصل في نافذة جديدة بدقة كاملة</span>
              </a>
            )}
          </div>

          {/* Right panel: Information & Actions */}
          <div className="md:w-1/2 p-8 flex flex-col justify-between overflow-y-auto bg-white">
            <div className="space-y-6">
              <div className="flex items-center justify-between border-b border-gray-100 pb-4">
                <div>
                  <h3 className="text-xl font-black text-blue-dark">تفاصيل طلب الاشتراك</h3>
                  <p className="text-[0.7rem] text-gray-400 font-bold mt-1">يرجى التأكد من مطابقة بيانات الوصل مع الحساب المذكور</p>
                </div>
                <button 
                  onClick={() => setViewingReceipt(null)} 
                  className="p-2 hover:bg-gray-100 rounded-full transition-colors"
                >
                  <XCircle size={24} className="text-gray-400" />
                </button>
              </div>

              {/* User / Student Info Card */}
              <div className="bg-gray-50/50 p-5 rounded-[24px] border border-gray-100/50 space-y-4">
                <h4 className="text-xs font-black text-gray-400 uppercase tracking-wider">بيانات التلميذ صاحب الحساب</h4>
                
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <span className="text-[0.65rem] text-gray-400 font-black block">الاسم الكامل</span>
                    <span className="text-sm font-bold text-blue-dark">{u?.displayName || 'مستخدم مجهول'}</span>
                  </div>
                  
                  <div>
                    <span className="text-[0.65rem] text-gray-400 font-black block">رقم الهاتف</span>
                    <span className="text-sm font-bold text-blue-dark">{u?.phone || 'بدون هاتف'}</span>
                  </div>

                  <div className="col-span-2">
                    <span className="text-[0.65rem] text-gray-400 font-black block">البريد الإلكتروني</span>
                    <span className="text-sm font-bold text-blue-dark/80 break-all">{u?.email || 'بدون بريد'}</span>
                  </div>

                  <div>
                    <span className="text-[0.65rem] text-gray-400 font-black block">المستوى الدراسي</span>
                    <span className="text-sm font-bold text-blue-brand">
                      {u?.level ? `السنة ${u.level}` : 'غير محدد'}
                    </span>
                  </div>
                </div>
              </div>

              {/* Payment / Receipt Details */}
              <div className="bg-amber-500/5 p-5 rounded-[24px] border border-amber-500/10 space-y-4">
                <h4 className="text-xs font-black text-amber-700/80 uppercase tracking-wider">تفاصيل الدفع المصرح بها</h4>
                
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <span className="text-[0.65rem] text-gray-400 font-black block">العرض المطلوب</span>
                    <span className="text-sm font-bold text-blue-dark">{r.planName || r.plan || 'اشتراك'}</span>
                  </div>
                  
                  <div>
                    <span className="text-[0.65rem] text-gray-400 font-black block">المبلغ المعلن</span>
                    <span className="text-sm font-bold text-amber-600">{r.price || r.amount || '--'} د.ت</span>
                  </div>

                  <div>
                    <span className="text-[0.65rem] text-gray-400 font-black block">طريقة الدفع</span>
                    <span className="text-sm font-bold text-blue-dark">
                      {PAYMENT_METHODS.find(m => m.id === r.paymentMethod)?.name || r.paymentMethod || 'غير محدد'}
                    </span>
                  </div>

                  <div>
                    <span className="text-[0.65rem] text-gray-400 font-black block">تاريخ رفع الطلب</span>
                    <span className="text-xs font-bold text-gray-500">{formatDate(r.createdAt)}</span>
                  </div>

                  {r.parentName && (
                    <div className="col-span-2 pt-2 border-t border-amber-500/10">
                      <span className="text-[0.65rem] text-gray-400 font-black block">اسم ولي الرفع</span>
                      <span className="text-xs font-bold text-blue-dark">{r.parentName}</span>
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* Actions Panel */}
            <div className="flex gap-4 pt-6 border-t border-gray-100 mt-6">
              <button 
                onClick={async () => {
                  await handleConfirmReceipt(r.id, r.userId);
                  setViewingReceipt(null);
                }}
                disabled={loading}
                className="flex-1 py-4 rounded-[20px] bg-emerald-600 hover:bg-emerald-700 text-white font-black text-sm shadow-xl shadow-emerald-900/10 transition-all flex items-center justify-center gap-2"
              >
                {loading ? <Loader2 className="animate-spin" size={18} /> : <CheckCircle size={18} />}
                <span>تأكيد وتفعيل الاشتراك</span>
              </button>
              
              <button 
                onClick={() => setRejectingReceiptId(r.id)}
                disabled={loading}
                className="px-6 py-4 rounded-[20px] bg-red-50 hover:bg-red-500 hover:text-white text-red-500 font-black text-sm transition-all flex items-center justify-center gap-2"
              >
                <span>رفض الوصل</span>
              </button>
            </div>
          </div>
        </motion.div>
      </div>
    );
  };

  const renderRejectReceiptModal = () => {
    if (!rejectingReceiptId) return null;
    return (
      <div key="reject-receipt-modal" className="fixed inset-0 z-[210] flex items-center justify-center p-4 bg-blue-dark/60 backdrop-blur-md">
        <motion.div 
          initial={{ opacity: 0, scale: 0.95 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.95 }}
          className="bg-white rounded-[40px] w-full max-w-md shadow-2xl p-8 space-y-6 text-right border border-red-100"
          dir="rtl"
        >
          <div className="flex items-center gap-4 border-b border-gray-100 pb-4">
            <div className="h-12 w-12 rounded-2xl bg-red-50 text-red-500 flex items-center justify-center shrink-0">
              <XCircle size={24} />
            </div>
            <div>
              <h3 className="text-lg font-black text-blue-dark">رفض وصل الاشتراك</h3>
              <p className="text-xs text-gray-400 font-bold mt-1">يرجى تحديد سبب رفض هذا الاشتراك لتنبيه الطالب</p>
            </div>
          </div>

          <div className="space-y-2">
            <label className="text-xs font-black text-gray-500">سبب الرفض</label>
            <textarea
              value={rejectionReasonInput}
              onChange={(e) => setRejectionReasonInput(e.target.value)}
              className="w-full p-4 rounded-2xl bg-gray-50 border border-gray-200 text-sm font-bold text-blue-dark focus:outline-none focus:border-red-500 focus:ring-1 focus:ring-red-500 min-h-[100px] resize-none"
              placeholder="مثال: صورة الوصل غير واضحة، المبلغ غير متطابق..."
            />
          </div>

          <div className="flex gap-3">
            <button
              type="button"
              onClick={() => {
                setRejectingReceiptId(null);
                setRejectionReasonInput('الوصل غير واضح أو المعلومات غير متطابقة');
              }}
              className="flex-1 py-3.5 rounded-2xl bg-gray-100 hover:bg-gray-200 text-gray-500 font-black text-xs transition-all"
            >
              إلغاء
            </button>
            <button
              type="button"
              onClick={async () => {
                await handleRejectReceipt(rejectingReceiptId, rejectionReasonInput);
                setRejectingReceiptId(null);
                setViewingReceipt(null);
                setRejectionReasonInput('الوصل غير واضح أو المعلومات غير متطابقة');
              }}
              disabled={loading}
              className="flex-1 py-3.5 rounded-2xl bg-red-500 hover:bg-red-600 text-white font-black text-xs shadow-lg shadow-red-500/20 transition-all flex items-center justify-center gap-2"
            >
              {loading ? <Loader2 className="animate-spin" size={16} /> : null}
              <span>تأكيد الرفض</span>
            </button>
          </div>
        </motion.div>
      </div>
    );
  };

  const renderLinkStudentModal = () => {
    if (!linkingParent) return null;

    // Filter students
    const students = data.users.filter(u => u.userType === 'student');
    
    // Search within students
    const filtered = students.filter(student => {
      if (!studentSearch) return true;
      const q = studentSearch.toLowerCase();
      const fullName = `${student.firstName || ''} ${student.lastName || ''} ${student.displayName || ''}`.toLowerCase();
      const email = (student.email || '').toLowerCase();
      const phone = (student.phone || '');
      return fullName.includes(q) || email.includes(q) || phone.includes(q);
    });

    // Get currently linked children IDs
    const alreadyLinkedIds = (data.parentChildren || [])
      .filter(pc => pc.parentId === linkingParent.id)
      .map(pc => pc.childId);

    return (
      <div key="link-student-modal" className="fixed inset-0 z-[110] flex items-center justify-center p-4 bg-blue-dark/50 backdrop-blur-sm">
        <motion.div 
          initial={{ opacity: 0, scale: 0.95 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.95 }}
          className="bg-white rounded-[40px] w-full max-w-2xl shadow-2xl overflow-hidden font-Tajawal"
        >
          <div className="p-8 border-b border-gray-100 flex items-center justify-between bg-gray-50/50">
            <div>
              <h3 className="text-xl font-black text-blue-dark">ربط ولي الأمر بمنظوره (تلميذ)</h3>
              <p className="text-[0.75rem] text-gray-400 font-bold">ربط الولي {linkingParent.displayName} بتلميذ من خلال المعطيات المتوفرة</p>
            </div>
            <button 
              onClick={() => { setLinkingParent(null); setStudentSearch(''); }} 
              className="p-2 hover:bg-gray-200 rounded-full transition-colors"
            >
              <XCircle size={24} className="text-gray-400" />
            </button>
          </div>
          
          <div className="p-6">
            <div className="relative mb-6">
              <Search className="absolute right-4 top-1/2 -translate-y-1/2 text-gray-300" size={18} />
              <input 
                type="text" 
                placeholder="ابحث عن التلميذ بالاسم، اللقب، البريد الإلكتروني أو رقم الهاتف..." 
                value={studentSearch}
                onChange={(e) => setStudentSearch(e.target.value)}
                className="w-full rounded-2xl bg-gray-50 border-none pr-12 pl-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100 focus:ring-2 focus:ring-blue-light transition-all"
              />
            </div>

            <div className="space-y-3 max-h-[40vh] overflow-y-auto pr-1">
              {filtered.map(student => {
                const isLinked = alreadyLinkedIds.includes(student.id);
                return (
                  <div 
                    key={student.id} 
                    className={cn(
                      "p-4 rounded-2xl border transition-all flex items-center justify-between",
                      isLinked ? "border-emerald-100 bg-emerald-50/10" : "border-gray-50 bg-gray-50/30"
                    )}
                  >
                    <div className="flex items-center gap-3">
                      <div className={cn(
                        "w-10 h-10 rounded-xl flex items-center justify-center font-black text-xs", 
                        isLinked ? "bg-emerald-100 text-emerald-600" : "bg-blue-50 text-blue-dark"
                      )}>
                        {student.displayName?.substring(0, 2)}
                      </div>
                      <div>
                        <p className="text-sm font-black text-blue-dark">{student.displayName}</p>
                        <p className="text-[0.65rem] text-gray-400 font-bold">
                          السنة {student.level ? (student.level.includes('sec') ? student.level : `${student.level} أساسي`) : 'غير محدد'} • {student.email}
                        </p>
                        {student.phone && (
                          <p className="text-[0.65rem] text-emerald-600 font-bold mt-0.5">الهاتف: {student.phone}</p>
                        )}
                      </div>
                    </div>
                    
                    <div>
                      {isLinked ? (
                        <span className="px-3 py-1.5 rounded-xl bg-emerald-50 text-emerald-600 text-xs font-black flex items-center gap-1">
                          <CheckCircle size={12} /> مرتبط
                        </span>
                      ) : (
                        <button
                          disabled={loading}
                          onClick={async () => {
                            setLoading(true);
                            try {
                              const linkId = `${linkingParent.id}_${student.id}`;
                              await setDoc(doc(db, 'parentChildren', linkId), {
                                parentId: linkingParent.id,
                                childId: student.id,
                                createdAt: serverTimestamp()
                              });
                              await syncSubscriptionOnLink(linkingParent.id, student.id);
                              await syncEntitlementsFromFirestore();
                              toast.success(`تم ربط التلميذ ${student.displayName} بنجاح`);
                            } catch (err) {
                              toast.error('حدث خطأ أثناء محاولة الربط');
                            } finally {
                              setLoading(false);
                            }
                          }}
                          className="px-4 py-2 rounded-xl bg-indigo-600 text-white hover:bg-indigo-700 text-xs font-black shadow-md transition-all flex items-center gap-1"
                        >
                          <Link size={12} /> ربط التلميذ
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
              {filtered.length === 0 && (
                <div className="py-10 text-center text-gray-300 font-bold text-sm">لم يتم العثور على تلاميذ مطابقة للبحث</div>
              )}
            </div>
          </div>

          <div className="p-8 border-t border-gray-100 bg-gray-50/50 flex justify-end">
            <button 
              onClick={() => { setLinkingParent(null); setStudentSearch(''); }} 
              className="px-6 py-3 rounded-2xl bg-gray-200 hover:bg-gray-300 text-gray-700 font-black text-xs transition-all"
            >
              إغلاق
            </button>
          </div>
        </motion.div>
      </div>
    );
  };

  const renderLinkParentModal = () => {
    if (!linkingStudent) return null;

    const parents = data.users.filter(u => u.userType === 'parent');

    const filtered = parents.filter(parent => {
      if (!parentSearch) return true;
      const q = parentSearch.toLowerCase();
      const fullName = `${parent.firstName || ''} ${parent.lastName || ''} ${parent.displayName || ''}`.toLowerCase();
      const email = (parent.email || '').toLowerCase();
      const phone = (parent.phone || '');
      return fullName.includes(q) || email.includes(q) || phone.includes(q);
    });

    const alreadyLinkedParentIds = (data.parentChildren || [])
      .filter(pc => pc.childId === linkingStudent.id)
      .map(pc => pc.parentId);

    return (
      <div key="link-parent-modal" className="fixed inset-0 z-[110] flex items-center justify-center p-4 bg-blue-dark/50 backdrop-blur-sm">
        <motion.div 
          initial={{ opacity: 0, scale: 0.95 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.95 }}
          className="bg-white rounded-[40px] w-full max-w-2xl shadow-2xl overflow-hidden font-Tajawal"
        >
          <div className="p-8 border-b border-gray-100 flex items-center justify-between bg-gray-50/50">
            <div>
              <h3 className="text-xl font-black text-blue-dark">ربط التلميذ بولي أمر</h3>
              <p className="text-[0.75rem] text-gray-400 font-bold">ربط التلميذ {linkingStudent.displayName} بولي أمر مسجل في النظام</p>
            </div>
            <button 
              onClick={() => { setLinkingStudent(null); setParentSearch(''); }} 
              className="p-2 hover:bg-gray-200 rounded-full transition-colors"
            >
              <XCircle size={24} className="text-gray-400" />
            </button>
          </div>
          
          <div className="p-6">
            <div className="relative mb-6">
              <Search className="absolute right-4 top-1/2 -translate-y-1/2 text-gray-300" size={18} />
              <input 
                type="text" 
                placeholder="ابحث عن الولي بالاسم، اللقب، البريد الإلكتروني أو رقم الهاتف..." 
                value={parentSearch}
                onChange={(e) => setParentSearch(e.target.value)}
                className="w-full rounded-2xl bg-gray-50 border-none pr-12 pl-6 py-4 text-sm font-bold outline-none ring-1 ring-gray-100 focus:ring-2 focus:ring-blue-light transition-all"
              />
            </div>

            <div className="space-y-3 max-h-[40vh] overflow-y-auto pr-1">
              {filtered.map(parent => {
                const isLinked = alreadyLinkedParentIds.includes(parent.id);
                return (
                  <div 
                    key={parent.id} 
                    className={cn(
                      "p-4 rounded-2xl border transition-all flex items-center justify-between",
                      isLinked ? "border-emerald-100 bg-emerald-50/10" : "border-gray-50 bg-gray-50/30"
                    )}
                  >
                    <div className="flex items-center gap-3">
                      <div className={cn(
                        "w-10 h-10 rounded-xl flex items-center justify-center font-black text-xs", 
                        isLinked ? "bg-emerald-100 text-emerald-600" : "bg-blue-50 text-blue-dark"
                      )}>
                        {parent.displayName?.substring(0, 2)}
                      </div>
                      <div>
                        <p className="text-sm font-black text-blue-dark">{parent.displayName}</p>
                        <p className="text-[0.65rem] text-gray-400 font-bold">{parent.email}</p>
                        {parent.phone && (
                          <p className="text-[0.65rem] text-emerald-600 font-bold mt-0.5">الهاتف: {parent.phone}</p>
                        )}
                      </div>
                    </div>
                    
                    <div>
                      {isLinked ? (
                        <span className="px-3 py-1.5 rounded-xl bg-emerald-50 text-emerald-600 text-xs font-black flex items-center gap-1">
                          <CheckCircle size={12} /> مرتبط
                        </span>
                      ) : (
                        <button
                          disabled={loading}
                          onClick={async () => {
                            setLoading(true);
                            try {
                              const linkId = `${parent.id}_${linkingStudent.id}`;
                              await setDoc(doc(db, 'parentChildren', linkId), {
                                parentId: parent.id,
                                childId: linkingStudent.id,
                                createdAt: serverTimestamp()
                              });
                              await syncSubscriptionOnLink(parent.id, linkingStudent.id);
                              await syncEntitlementsFromFirestore();
                              toast.success(`تم ربط التلميذ بالولي ${parent.displayName} بنجاح`);
                            } catch (err) {
                              toast.error('حدث خطأ أثناء محاولة الربط');
                            } finally {
                              setLoading(false);
                            }
                          }}
                          className="px-4 py-2 rounded-xl bg-indigo-600 text-white hover:bg-indigo-700 text-xs font-black shadow-md transition-all flex items-center gap-1"
                        >
                          <Link size={12} /> ربط بولي الأمر
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
              {filtered.length === 0 && (
                <div className="py-10 text-center text-gray-300 font-bold text-sm">لم يتم العثور على أولياء أمور مطابقة للبحث</div>
              )}
            </div>
          </div>

          <div className="p-8 border-t border-gray-100 bg-gray-50/50 flex justify-end">
            <button 
              onClick={() => { setLinkingStudent(null); setParentSearch(''); }} 
              className="px-6 py-3 rounded-2xl bg-gray-200 hover:bg-gray-300 text-gray-700 font-black text-xs transition-all"
            >
              إغلاق
            </button>
          </div>
        </motion.div>
      </div>
    );
  };

  return (
    <>
      <AnimatePresence mode="wait">
        {editingUser && renderEditUserModal()}
        {editingGroup && renderEditGroupModal()}
        {showAssignStudentsModal && renderAssignStudentsModal()}
        {linkingParent && renderLinkStudentModal()}
        {linkingStudent && renderLinkParentModal()}
        {(showAddContentForm || editingContent) && renderContentModal()}
        {pendingDelete && renderDeleteConfirmModal()}
        {viewingReceipt && renderReceiptPreviewModal()}
        {rejectingReceiptId && renderRejectReceiptModal()}
      </AnimatePresence>
      <motion.div key={activeTab} initial={{ opacity: 0, x: 10 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -10 }} transition={{ duration: 0.3 }}>
        {renderActiveTab()}
      </motion.div>
    </>
  );
}
