import React, { useEffect, useRef, useState } from 'react';
import { Routes, Route, useNavigate, useLocation } from 'react-router-dom';
import { App as CapacitorApp } from '@capacitor/app';
import { Network } from '@capacitor/network';
import { StatusBar, Style } from '@capacitor/status-bar';
import { Capacitor, type PluginListenerHandle } from '@capacitor/core';
import { toast } from 'sonner';
import { resolveDeepLinkPath } from './deepLinkUtils';

// Reusing shared pages from the original project without copying!
import Home from '@shared/pages/Home';
import Auth from '@shared/pages/Auth';
import Dashboard from '@shared/pages/Dashboard';
import Courses from '@shared/pages/Courses';
import Profile from '@shared/pages/Profile';
import About from '@shared/pages/About';
import Contact from '@shared/pages/Contact';
import Pricing from '@shared/pages/Pricing';
import AppShell from '@shared/components/layout/AppShell';
import FloatingContactDock from '@shared/components/common/FloatingContactDock';

export default function AppMobile() {
  const navigate = useNavigate();
  const location = useLocation();
  const pathnameRef = useRef(location.pathname);
  const wasOfflineRef = useRef(false);
  const [isOnline, setIsOnline] = useState(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );

  useEffect(() => {
    pathnameRef.current = location.pathname;
  }, [location.pathname]);

  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;

    document.documentElement.classList.add('masar-native-android');

    // Prevent StatusBar / SystemBars from overlaying WebView content and enforce Academy Navy style
    StatusBar.setOverlaysWebView({ overlay: false }).catch(() => {});
    StatusBar.setStyle({ style: Style.Dark }).catch(() => {});
    StatusBar.setBackgroundColor({ color: '#070e17' }).catch(() => {});

    const capPlugins = (
      window as unknown as {
        Capacitor?: {
          Plugins?: {
            SystemBars?: {
              setStyle?: (opts: { style: string; bar?: string }) => Promise<void>;
            };
          };
        };
      }
    ).Capacitor?.Plugins;
    capPlugins?.SystemBars?.setStyle?.({ style: 'DARK' }).catch(() => {});

    let isDisposed = false;
    let backPressCount = 0;
    let backTimer: ReturnType<typeof setTimeout> | null = null;
    const handles: Promise<PluginListenerHandle>[] = [];

    // Monitor initial network status and transitions via @capacitor/network
    Network.getStatus()
      .then((status) => {
        if (isDisposed) return;
        setIsOnline(status.connected);
        wasOfflineRef.current = !status.connected;
      })
      .catch(() => {});

    handles.push(
      Network.addListener('networkStatusChange', (status) => {
        if (isDisposed) return;
        setIsOnline(status.connected);
        window.dispatchEvent(
          new CustomEvent('masar:network-status', { detail: status })
        );

        if (!status.connected) {
          wasOfflineRef.current = true;
        } else if (wasOfflineRef.current) {
          wasOfflineRef.current = false;
          window.dispatchEvent(new Event('masar:network-online'));
          toast.success('تمت استعادة الاتصال بالإنترنت');
        }
      })
    );

    // Hardware Back Button listener (stable across route transitions)
    handles.push(
      CapacitorApp.addListener('backButton', ({ canGoBack }) => {
        const currentPath = pathnameRef.current;
        if (currentPath === '/' || currentPath === '/dashboard') {
          backPressCount += 1;
          if (backPressCount === 1) {
            toast.info('اضغط مرة أخرى للخروج من التطبيق');
            if (backTimer) clearTimeout(backTimer);
            backTimer = setTimeout(() => {
              backPressCount = 0;
            }, 2000);
          } else if (backPressCount >= 2) {
            CapacitorApp.exitApp();
          }
        } else if (canGoBack) {
          navigate(-1);
        } else {
          navigate('/dashboard');
        }
      })
    );

    // Deep Links listener supporting both https:// and custom_url_scheme (com.masartamayoz.academy://)
    handles.push(
      CapacitorApp.addListener('appUrlOpen', (event) => {
        const routePath = resolveDeepLinkPath(event.url);
        if (routePath) {
          navigate(routePath);
        }
      })
    );

    return () => {
      isDisposed = true;
      document.documentElement.classList.remove('masar-native-android');
      if (backTimer) clearTimeout(backTimer);
      handles.forEach((hPromise) => {
        hPromise.then((handle) => handle.remove()).catch(() => {});
      });
    };
  }, [navigate]);

  return (
    <div className="min-h-screen bg-[#f9fafb] text-gray-900 flex flex-col font-sans">
      {!isOnline && (
        <div
          dir="rtl"
          role="status"
          className="sticky top-0 z-[1000] bg-amber-500 text-blue-dark px-4 py-2 text-center text-xs font-black shadow-md"
        >
          لا يوجد اتصال بالإنترنت — يتم عرض الجلسة المحفوظة مؤقتاً وسيتم التحديث تلقائياً عند عودة الاتصال
        </div>
      )}
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/auth" element={<Auth />} />
        <Route element={<AppShell />}>
          <Route path="/dashboard" element={<Dashboard />} />
          <Route path="/courses" element={<Courses />} />
          <Route path="/profile" element={<Profile />} />
        </Route>
        <Route path="/about" element={<About />} />
        <Route path="/contact" element={<Contact />} />
        <Route path="/pricing" element={<Pricing />} />
      </Routes>
      <FloatingContactDock />
    </div>
  );
}
