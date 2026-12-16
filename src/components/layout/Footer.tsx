import { Link } from 'react-router-dom';
import { Facebook, Youtube, Send, Twitter, Instagram, Mail } from 'lucide-react';
import BrandLogo from '@/src/components/common/BrandLogo';
import WhatsAppButton, { WhatsAppIcon } from '@/src/components/common/WhatsAppButton';
import { ACADEMY_CONTACT, buildWhatsAppUrl } from '@/src/constants/contact';

export default function Footer() {
  const whatsappUrl = buildWhatsAppUrl();

  return (
    <footer className="bg-blue-dark text-white/70 pt-14 pb-[calc(5.5rem+var(--masar-safe-bottom))] sm:py-16">
      <div className="container mx-auto px-5">
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-10 mb-12">
          <div className="footer-brand">
            <div className="flex items-center gap-3 mb-4">
              <BrandLogo className="h-11 w-12 rounded-xl p-1" />
              <div className="logo-text text-white">
                <h1 className="text-[1rem] font-bold">أكاديمية مسار التميز</h1>
              </div>
            </div>
            <p className="text-[0.88rem] leading-[1.8] mt-3.5 max-w-[280px]">
              منصة تعليمية تونسية متخصصة في تعليم الرياضيات للمرحلة الإعدادية. نحو تعليم متميز لمستقبل مشرق.
            </p>
          </div>

          <div className="footer-col">
            <h4 className="text-[0.95rem] font-bold text-white mb-4">روابط سريعة</h4>
            <ul className="flex flex-col gap-2">
              <li><Link to="/#about" className="hover:text-gold-light transition-colors text-[0.88rem]">عن المنصة</Link></li>
              <li><Link to="/#levels" className="hover:text-gold-light transition-colors text-[0.88rem]">المستويات</Link></li>
              <li><Link to="/#pricing" className="hover:text-gold-light transition-colors text-[0.88rem]">العروض</Link></li>
              <li><Link to="/courses" className="hover:text-gold-light transition-colors text-[0.88rem]">الدروس</Link></li>
            </ul>
          </div>

          <div className="footer-col">
            <h4 className="text-[0.95rem] font-bold text-white mb-4">الدعم</h4>
            <ul className="flex flex-col gap-2">
              <li><Link to="/contact" className="hover:text-gold-light transition-colors text-[0.88rem]">تواصل معنا</Link></li>
              <li><Link to="/faq" className="hover:text-gold-light transition-colors text-[0.88rem]">الأسئلة الشائعة</Link></li>
              <li><Link to="/terms" className="hover:text-gold-light transition-colors text-[0.88rem]">سياسة الاستخدام</Link></li>
              <li><Link to="/privacy" className="hover:text-gold-light transition-colors text-[0.88rem]">سياسة الخصوصية</Link></li>
            </ul>
          </div>

          <div className="footer-col">
            <h4 className="text-[0.95rem] font-bold text-white mb-4">تواصل معنا</h4>
            <div className="flex flex-col gap-2">
              <a href="https://www.facebook.com/masartamayoz" target="_blank" rel="noreferrer" className="flex items-center gap-2 text-[0.88rem] hover:text-gold-light transition-colors">
                <Facebook size={16} /> فيسبوك
              </a>
              <a href="https://www.youtube.com/@masartamayoz" target="_blank" rel="noreferrer" className="flex items-center gap-2 text-[0.88rem] hover:text-gold-light transition-colors">
                <Youtube size={16} /> يوتيوب
              </a>
              <a href="https://t.me/masartamayoz" target="_blank" rel="noreferrer" className="flex items-center gap-2 text-[0.88rem] hover:text-gold-light transition-colors">
                <Send size={16} /> تيليغرام
              </a>
              <a href={`mailto:${ACADEMY_CONTACT.email}`} className="flex items-center gap-2 text-[0.88rem] hover:text-gold-light transition-colors">
                <Mail size={16} /> البريد الإلكتروني
              </a>
              <div className="pt-2">
                <WhatsAppButton variant="full" className="w-full sm:w-auto justify-center" />
              </div>
            </div>
          </div>
        </div>

        <div className="pt-6 border-t border-white/10 flex flex-col md:flex-row justify-between items-center gap-3.5 text-[0.85rem]">
          <span>© 2026 أكاديمية مسار التميز. جميع الحقوق محفوظة.</span>
          <div className="flex gap-2.5">
            <a href={whatsappUrl} target="_blank" rel="noopener noreferrer" aria-label="واتساب" className="w-9 h-9 rounded-lg bg-[#16a34a]/80 flex items-center justify-center text-white hover:bg-[#22c55e] transition-all">
              <WhatsAppIcon className="h-[18px] w-[18px]" />
            </a>
            <a href="https://www.facebook.com/masartamayoz" target="_blank" rel="noreferrer" className="w-9 h-9 rounded-lg bg-white/10 flex items-center justify-center text-white/70 hover:bg-gold-brand hover:text-blue-dark transition-all">
              <Facebook size={18} />
            </a>
            <a href="https://www.youtube.com/@masartamayoz" target="_blank" rel="noreferrer" className="w-9 h-9 rounded-lg bg-white/10 flex items-center justify-center text-white/70 hover:bg-gold-brand hover:text-blue-dark transition-all">
              <Youtube size={18} />
            </a>
            <a href="https://t.me/masartamayoz" target="_blank" rel="noreferrer" className="w-9 h-9 rounded-lg bg-white/10 flex items-center justify-center text-white/70 hover:bg-gold-brand hover:text-blue-dark transition-all">
              <Send size={18} />
            </a>
            <a href="https://twitter.com/masartamayoz" target="_blank" rel="noreferrer" className="w-9 h-9 rounded-lg bg-white/10 flex items-center justify-center text-white/70 hover:bg-gold-brand hover:text-blue-dark transition-all">
              <Twitter size={18} />
            </a>
          </div>
        </div>
      </div>
    </footer>
  );
}
