import { useState, useEffect } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { auth } from '@/src/lib/firebase';
import { onAuthStateChanged, User } from 'firebase/auth';
import { signOutSession } from '@/src/lib/mobileAuthBridge';
import { Menu, X, User as UserIcon, LogOut, LayoutDashboard, BookOpen, UserCircle, LogIn, UserPlus } from 'lucide-react';
import { cn } from '@/src/lib/utils';
import BrandLogo from '@/src/components/common/BrandLogo';
import WhatsAppButton from '@/src/components/common/WhatsAppButton';

export default function Navbar() {
  const [user, setUser] = useState<User | null>(null);
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const [isDropdownOpen, setIsDropdownOpen] = useState(false);
  const location = useLocation();
  const navigate = useNavigate();

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      setUser(user);
    });
    return () => unsubscribe();
  }, []);

  const handleLogout = async () => {
    try {
      await signOutSession();
    } catch (err) {
      console.warn('Navbar sign out warning:', err);
    } finally {
      setIsDropdownOpen(false);
      setIsMenuOpen(false);
      setUser(null);
      navigate('/', { replace: true });
    }
  };

  const navLinks = [
    { name: 'الرئيسية', href: '/' },
    { name: 'دروسنا', href: '/courses' },
    { name: 'العروض والمستويات', href: '/pricing' },
    { name: 'من نحن', href: '/about' },
    { name: 'تواصل معنا', href: '/contact' },
  ];

  return (
    <header className="sticky top-0 z-[900] bg-gradient-to-r from-blue-dark via-blue-mid to-blue-brand pt-[calc(0.75rem+var(--masar-safe-top))] pb-3 sm:pt-[calc(0.875rem+var(--masar-safe-top))] sm:pb-3.5 shadow-2xl">
      <div className="container mx-auto px-3 sm:px-5">
        <div className="flex items-center justify-between gap-2 sm:gap-4">
          <Link to="/" className="flex items-center gap-2 sm:gap-3 shrink-0 min-w-0">
            <BrandLogo className="h-[42px] w-[46px] sm:h-[50px] sm:w-[55px] rounded-xl p-1" />
            <div className="logo-text min-w-0">
              <h1 className="text-[0.94rem] min-[400px]:text-[1.05rem] sm:text-[1.2rem] font-black text-white leading-tight whitespace-nowrap">أكاديمية مسار التميز</h1>
              <span className="block text-[0.66rem] sm:text-[0.75rem] font-normal text-gold-light whitespace-nowrap">التعليم عن بعد في تونس</span>
            </div>
          </Link>

          <nav className="hidden items-center gap-1 xl:gap-1.5 lg:flex">
            {navLinks.map((link) => (
              <Link
                key={link.name}
                to={link.href}
                className={cn(
                  "rounded-lg px-2.5 xl:px-3.5 py-1.75 text-[0.86rem] xl:text-[0.9rem] font-medium text-white/85 transition-all hover:bg-white/10 hover:text-white whitespace-nowrap shrink-0",
                  location.pathname === link.href && "bg-white/10 font-bold text-white text-gold-light"
                )}
              >
                {link.name}
              </Link>
            ))}
          </nav>

          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            <WhatsAppButton variant="header" />

            {!user ? (
              <>
                <div className="hidden items-center gap-2 sm:flex">
                  <Link to="/auth" className="rounded-lg border-[1.5px] border-white/40 px-3.5 xl:px-5 py-2 font-Tajawal text-[0.86rem] xl:text-[0.9rem] font-semibold text-white transition-all hover:border-white hover:bg-white/10 whitespace-nowrap shrink-0">
                    تسجيل الدخول
                  </Link>
                  <Link to="/auth#register" className="rounded-lg bg-gold-brand px-3.5 xl:px-5 py-2 font-Tajawal text-[0.86rem] xl:text-[0.9rem] font-bold text-blue-dark transition-all hover:bg-gold-light hover:-translate-y-0.5 whitespace-nowrap shrink-0">
                    إنشاء حساب
                  </Link>
                </div>
                {/* Visible Mobile Login Button */}
                <Link 
                  to="/auth" 
                  className="flex h-9 items-center gap-1 rounded-xl bg-gold-brand px-2.5 min-[400px]:px-3 text-[0.75rem] min-[400px]:text-[0.8rem] font-black text-blue-dark shadow-md active:scale-95 transition-all whitespace-nowrap shrink-0 sm:hidden"
                >
                  <LogIn size={14} className="shrink-0" />
                  <span>دخول الحساب</span>
                </Link>
              </>
            ) : (
              <div className="relative">
                <button 
                  onClick={() => setIsDropdownOpen(!isDropdownOpen)}
                  className="flex h-10 w-10 items-center justify-center overflow-hidden rounded-full border-2 border-white/30 bg-gold-brand font-extrabold text-blue-dark transition-all"
                >
                  {user.photoURL ? (
                    <img src={user.photoURL} alt="avatar" className="h-full w-full object-cover" />
                  ) : (
                    (user.displayName || user.email || '?').charAt(0).toUpperCase()
                  )}
                </button>
                
                {isDropdownOpen && (
                  <div className="absolute left-0 mt-3 min-w-[220px] overflow-hidden rounded-[24px] border border-gray-100 bg-white shadow-2xl animate-in fade-in zoom-in duration-200">
                    <div className="bg-gray-50/50 p-4 border-b border-gray-100">
                      <p className="text-[0.6rem] font-black text-gray-400 uppercase tracking-widest mb-1">حسابي</p>
                      <p className="text-sm font-black text-blue-dark truncate">{user.displayName || user.email}</p>
                    </div>
                    <div className="p-2">
                      <Link to="/dashboard" onClick={() => setIsDropdownOpen(false)} className="flex items-center gap-3 px-4 py-2.5 text-[0.88rem] font-bold text-gray-700 transition-colors hover:bg-blue-50 hover:text-blue-dark rounded-xl">
                        <LayoutDashboard className="h-4 w-4 text-blue-light" />
                        لوحة التحكم
                      </Link>
                      <Link to="/courses" onClick={() => setIsDropdownOpen(false)} className="flex items-center gap-3 px-4 py-2.5 text-[0.88rem] font-bold text-gray-700 transition-colors hover:bg-blue-50 hover:text-blue-dark rounded-xl">
                        <BookOpen className="h-4 w-4 text-blue-light" />
                        دروسي
                      </Link>
                      <Link to="/profile" onClick={() => setIsDropdownOpen(false)} className="flex items-center gap-3 px-4 py-2.5 text-[0.88rem] font-bold text-gray-700 transition-colors hover:bg-blue-50 hover:text-blue-dark rounded-xl">
                        <UserCircle className="h-4 w-4 text-blue-light" />
                        ملفي الشخصي
                      </Link>
                    </div>
                    <div className="p-2 border-t border-gray-50">
                      <button 
                        onClick={handleLogout}
                        className="flex w-full items-center gap-3 px-4 py-2.5 text-[0.88rem] font-bold text-red-500 transition-colors hover:bg-red-50 rounded-xl"
                      >
                        <LogOut className="h-4 w-4" />
                        تسجيل الخروج
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
            
            <button 
              onClick={() => setIsMenuOpen(!isMenuOpen)}
              className="flex h-9 w-9 sm:h-10 sm:w-10 items-center justify-center rounded-lg text-white hover:bg-white/10 lg:hidden shrink-0"
              aria-label={isMenuOpen ? 'إغلاق القائمة' : 'فتح القائمة'}
            >
              {isMenuOpen ? <X size={22} /> : <Menu size={22} />}
            </button>
          </div>
        </div>
      </div>

      {/* Mobile Nav */}
      {isMenuOpen && (
        <div className="fixed inset-x-0 bottom-0 top-[calc(66px+var(--masar-safe-top))] z-[800] bg-blue-dark px-6 py-6 pb-[calc(3rem+var(--masar-safe-bottom))] animate-in slide-in-from-right duration-300 lg:hidden flex flex-col justify-between overflow-y-auto">
          <div className="space-y-1">
            {navLinks.map((link) => (
              <Link 
                key={link.name} 
                to={link.href} 
                onClick={() => setIsMenuOpen(false)}
                className="block border-b border-white/10 py-3.5 text-[1.05rem] font-bold text-white/90 hover:text-gold-light"
              >
                {link.name}
              </Link>
            ))}
          </div>

          <div className="pt-6 pb-6 border-t border-white/15 space-y-3">
            <WhatsAppButton
              variant="full"
              className="w-full justify-center"
              onClick={() => setIsMenuOpen(false)}
            />
            {!user ? (
              <div className="rounded-2xl bg-gradient-to-br from-white/10 to-white/5 p-4 border border-white/20 space-y-3">
                <div>
                  <p className="text-xs text-gold-brand font-black">🎓 استغل المنصة وشارك في العروض</p>
                  <p className="text-xs text-white/80 font-medium leading-relaxed mt-1">
                    قم بتسجيل الدخول أو بإنشاء حسابك للوصول للدروس والاشتراك في العروض المتاحة.
                  </p>
                </div>
                <div className="grid grid-cols-2 gap-2 pt-1">
                  <Link 
                    to="/auth" 
                    onClick={() => setIsMenuOpen(false)}
                    className="flex items-center justify-center gap-1.5 rounded-xl bg-white/15 border border-white/30 py-3 text-xs font-black text-white hover:bg-white/25 active:scale-95 transition-all"
                  >
                    <LogIn size={15} />
                    تسجيل الدخول
                  </Link>
                  <Link 
                    to="/auth#register" 
                    onClick={() => setIsMenuOpen(false)}
                    className="flex items-center justify-center gap-1.5 rounded-xl bg-gold-brand py-3 text-xs font-black text-blue-dark hover:bg-gold-light active:scale-95 transition-all shadow-md"
                  >
                    <UserPlus size={15} />
                    إنشاء حساب
                  </Link>
                </div>
              </div>
            ) : (
              <div className="rounded-2xl bg-white/10 p-4 border border-white/15 space-y-3">
                <p className="text-xs text-gold-brand font-black">مرحباً بك، {user.displayName || user.email}</p>
                <div className="grid grid-cols-2 gap-2">
                  <Link 
                    to="/dashboard" 
                    onClick={() => setIsMenuOpen(false)}
                    className="flex items-center justify-center gap-1.5 rounded-xl bg-gold-brand py-3 text-xs font-black text-blue-dark"
                  >
                    <LayoutDashboard size={15} />
                    لوحة التحكم
                  </Link>
                  <button 
                    onClick={() => { handleLogout(); setIsMenuOpen(false); }}
                    className="flex items-center justify-center gap-1.5 rounded-xl bg-red-500/20 text-red-300 border border-red-500/30 py-3 text-xs font-black"
                  >
                    <LogOut size={15} />
                    خروج
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </header>
  );
}
