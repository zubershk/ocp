import { lazy, Suspense } from 'react';
import { isDesktopApp } from './lib/desktop';
import { BrowserRouter, Routes, Route, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { AnimatePresence, motion } from 'framer-motion';
import Navbar from './components/layout/Navbar';
import Footer from './components/layout/Footer';
import AdminSubNav from './components/layout/AdminSubNav';

import { useRealtime } from './context/RealtimeContext';
import { RealtimeProvider } from './context/RealtimeProvider';
import AdminPalette from './components/admin/AdminPalette';
import { useState, useEffect } from 'react';
import { ErrorBoundary } from './components/ErrorBoundary';
import Landing from './pages/Landing';
import Home from './pages/Home';
import Menu from './pages/Menu';
import Product from './pages/Product';
import Cart from './pages/Cart';
import Checkout from './pages/Checkout';
import Order from './pages/Order';
import Register from './pages/Register';
import About from './pages/About';
import TokenAction from './pages/TokenAction';
import Offers from './pages/Offers';
import Locations from './pages/Locations';
import FAQ from './pages/FAQ';
import Reviews from './pages/Reviews';
import Contact from './pages/Contact';
import PublicPage from './pages/PublicPage';
import Privacy from './pages/Privacy';
import Terms from './pages/Terms';
import Login from './pages/Login';
import Account from './pages/Account';
import { CartProvider } from './context/CartProvider';
import { ToastProvider } from './context/ToastProvider';
import { AuthProvider } from './context/AuthProvider';
import { RestaurantProvider } from './context/RestaurantProvider';
import { SiteSettingsProvider } from './context/SiteSettingsProvider';
import { CrustProvider } from './context/CrustProvider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { LanguageProvider } from './context/i18n/LanguageProvider';

const Admin = lazy(() => import('./pages/Admin'));
const AdminCatalog = lazy(() => import('./pages/AdminCatalog'));
const AdminInventory = lazy(() => import('./pages/AdminInventory'));
const AdminLiveChat = lazy(() => import('./pages/AdminLiveChat'));
const AdminSettings = lazy(() => import('./pages/AdminSettings'));
const AdminAnalytics = lazy(() => import('./pages/AdminAnalytics'));
const AdminTeam = lazy(() => import('./pages/AdminTeam'));
const AdminAudit = lazy(() => import('./pages/AdminAudit'));
const AdminBrand = lazy(() => import('./pages/AdminBrand'));
const AdminHomepage = lazy(() => import('./pages/AdminHomepage'));
const AdminFooter = lazy(() => import('./pages/AdminFooter'));
const AdminPages = lazy(() => import('./pages/AdminPages'));
const AdminOffers = lazy(() => import('./pages/AdminOffers'));
const AdminBanners = lazy(() => import('./pages/AdminBanners'));
const AdminFamilyPacks = lazy(() => import('./pages/AdminFamilyPacks'));
const AdminReviews = lazy(() => import('./pages/AdminReviews'));
const AdminBotWorkflows = lazy(() => import('./pages/AdminBotWorkflows'));
const AdminBusinessConfig = lazy(() => import('./pages/AdminBusinessConfig'));
const AdminPosConfig = lazy(() => import('./pages/AdminPosConfig'));
const AdminPrinter = lazy(() => import('./pages/AdminPrinter'));
const AdminPrinterTemplate = lazy(() => import('./pages/AdminPrinterTemplate'));
const AdminTables = lazy(() => import('./pages/AdminTables'));
const AdminPaymentMethods = lazy(() => import('./pages/AdminPaymentMethods'));
const AdminCombos = lazy(() => import('./pages/AdminCombos'));
const AdminCoupons = lazy(() => import('./pages/AdminCoupons'));
const AdminOrders = lazy(() => import('./pages/AdminOrders'));
const AdminOrderDetail = lazy(() => import('./pages/AdminOrderDetail'));
const AdminReports = lazy(() => import('./pages/AdminReports'));
const CustomerManagement = lazy(() => import('./pages/CustomerManagement'));
const CustomerDetail = lazy(() => import('./pages/CustomerDetail'));
const POS = lazy(() => import('./pages/POS'));
const Kds = lazy(() => import('./pages/Kds'));
// Desktop-only: web builds never fetch this module (guarded below).
const DesktopOnboardingGate = lazy(() => import('./components/desktop/DesktopOnboardingGate'));

const queryClient = new QueryClient({
  defaultOptions: { queries: { refetchOnWindowFocus: false, retry: 1 } },
});

function PageShell({ children, className = '' }: { children: React.ReactNode; className?: string }) {
  return (
    <AnimatePresence mode="popLayout">
      <motion.div
        key={className || 'default'}
        // Opacity only: a `transform` here (even translateY(0)) would make
        // this element the containing block for `position: fixed`
        // descendants, sending modals and mobile menus off-screen.
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.25, ease: 'easeOut' }}
        className={className}
      >
        {children}
      </motion.div>
    </AnimatePresence>
  );
}

function AdminPageShell({ children }: { children: React.ReactNode }) {
  return (
    <RealtimeProvider>
      <div className="page-enter min-h-screen bg-background lg:flex lg:items-stretch">
        <a href="#admin-main" className="sr-only focus:not-sr-only focus:absolute focus:z-[60] focus:px-4 focus:py-2 focus:bg-zinc-900 focus:text-white focus:rounded-xl focus:m-2">
          Skip to content
        </a>
        <AdminSubNav />
        <main id="admin-main" className="flex-1 min-w-0">
          <ConnBanner />
          {children}
        </main>
      </div>
      <AdminPalette />
    </RealtimeProvider>
  );
}

function ConnBanner() {
  const { live, reconnect } = useRealtime();
  // Adjust state during render (React's documented pattern) instead of from
  // an effect: remember that we were live at least once.
  const [wasLive, setWasLive] = useState(false);
  if (live && !wasLive) setWasLive(true);
  if (live || !wasLive) return null;
  return (
    <div className="bg-amber-100 border-b border-amber-200 text-amber-900 text-xs px-4 py-2 flex items-center justify-center gap-2" role="alert">
      <span>Live updates paused — reconnecting…</span>
      <button onClick={reconnect} className="font-bold underline">Retry now</button>
    </div>
  );
}

function Layout({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen flex flex-col bg-[#fefcf8]">
      <Navbar />
      <main className="flex-1">{children}</main>
      <Footer />
    </div>
  );
}

function AdminSuspense({ children }: { children: React.ReactNode }) {
  return (
    <Suspense fallback={
      <div className="min-h-screen bg-stone-50 flex items-center justify-center">
        <div className="text-center">
          <div className="w-12 h-12 mx-auto rounded-2xl bg-zinc-900 flex items-center justify-center animate-pulse">
            <div className="w-6 h-6 rounded-lg bg-white/20" />
          </div>
          <p className="text-sm text-zinc-500 mt-3 font-medium">Loading…</p>
        </div>
      </div>
    }>
      {children}
    </Suspense>
  );
}

function ScrollToTop() {
  const { pathname } = useLocation();
  useEffect(() => {
    window.scrollTo(0, 0);
    // Route-aware native window title for desktop app.
    const el = (window as unknown as { electron?: { setWindowTitle?: (title: string) => void } }).electron;
    if (el?.setWindowTitle) {
      const title = pathname.startsWith('/pos') ? 'OCP — POS'
        : pathname.startsWith('/admin') ? 'OCP — Admin'
        : pathname.startsWith('/r') ? 'OCP — Storefront'
        : 'OCP';
      el.setWindowTitle(title);
    }
  }, [pathname]);
  return null;
}

function AppRoutes() {
  const location = useLocation();
  const navigate = useNavigate();
  const isDesktop = isDesktopApp();

  // Desktop-only: handle navigate-to IPC from the native menu (#6).
  useEffect(() => {
    if (!isDesktop) return;
    const el = (window as unknown as { electron?: { onNavigate?: (cb: (route: string) => void) => () => void } }).electron;
    if (!el?.onNavigate) return;
    const unsub = el.onNavigate((route) => navigate(route));
    return () => unsub();
  }, [isDesktop, navigate]);

  return (
    <>
    <ScrollToTop />
    {isDesktop && (
      <Suspense fallback={null}>
        <DesktopOnboardingGate />
      </Suspense>
    )}
    <Routes location={location} key={location.pathname}>
      {/* Desktop app: redirect landing page to admin panel */}
      <Route path="/" element={isDesktop ? <Navigate to="/admin" replace /> : <PageShell><Landing /></PageShell>} />
      <Route path="/verify-email" element={<PageShell><TokenAction mode="verify-email" /></PageShell>} />
      <Route path="/reset-password" element={<PageShell><TokenAction mode="reset-password" /></PageShell>} />
      <Route path="/r" element={<PageShell><Layout><Home /></Layout></PageShell>} />
      <Route path="/r/menu" element={<PageShell><Layout><Menu /></Layout></PageShell>} />
      <Route path="/r/menu/item/:id" element={<PageShell><Layout><Product /></Layout></PageShell>} />
      <Route path="/r/cart" element={<PageShell><Layout><Cart /></Layout></PageShell>} />
      <Route path="/r/checkout" element={<PageShell><Layout><Checkout /></Layout></PageShell>} />
      <Route path="/r/order/:id" element={<PageShell><Layout><Order /></Layout></PageShell>} />
      <Route path="/r/offers" element={<PageShell><Layout><Offers /></Layout></PageShell>} />
      <Route path="/r/locations" element={<PageShell><Layout><Locations /></Layout></PageShell>} />
      <Route path="/r/about" element={<PageShell><Layout><About /></Layout></PageShell>} />
      <Route path="/r/faq" element={<PageShell><Layout><FAQ /></Layout></PageShell>} />
      <Route path="/r/reviews" element={<PageShell><Layout><Reviews /></Layout></PageShell>} />
      <Route path="/r/contact" element={<PageShell><Layout><Contact /></Layout></PageShell>} />
      <Route path="/r/privacy" element={<PageShell><Layout><Privacy /></Layout></PageShell>} />
      <Route path="/r/terms" element={<PageShell><Layout><Terms /></Layout></PageShell>} />
      <Route path="/page/:slug" element={<PageShell><Layout><PublicPage /></Layout></PageShell>} />
      <Route path="/r/login" element={<PageShell><Layout><Login /></Layout></PageShell>} />
      <Route path="/r/register" element={<PageShell><Layout><Register /></Layout></PageShell>} />
      <Route path="/r/verify-email" element={<PageShell><TokenAction mode="verify-email" /></PageShell>} />
      <Route path="/r/reset-password" element={<PageShell><TokenAction mode="reset-password" /></PageShell>} />
      <Route path="/r/account" element={<PageShell><Layout><Account /></Layout></PageShell>} />
      {/* Redirect /r/admin to /admin since /r/admin matches slug route */}
      <Route path="/r/admin" element={<Navigate to="/admin" replace />} />
      {/* Tenant-slug local fallback for open-source multi-tenant: /r/:slug/* */}
      <Route path="/r/:restaurantSlug" element={<PageShell><Layout><Home /></Layout></PageShell>} />
      <Route path="/r/:restaurantSlug/menu" element={<PageShell><Layout><Menu /></Layout></PageShell>} />
      <Route path="/r/:restaurantSlug/menu/item/:id" element={<PageShell><Layout><Product /></Layout></PageShell>} />
      <Route path="/r/:restaurantSlug/cart" element={<PageShell><Layout><Cart /></Layout></PageShell>} />
      <Route path="/r/:restaurantSlug/checkout" element={<PageShell><Layout><Checkout /></Layout></PageShell>} />
      <Route path="/r/:restaurantSlug/order/:id" element={<PageShell><Layout><Order /></Layout></PageShell>} />
      <Route path="/r/:restaurantSlug/offers" element={<PageShell><Layout><Offers /></Layout></PageShell>} />
      <Route path="/r/:restaurantSlug/locations" element={<PageShell><Layout><Locations /></Layout></PageShell>} />
      <Route path="/r/:restaurantSlug/about" element={<PageShell><Layout><About /></Layout></PageShell>} />
      <Route path="/r/:restaurantSlug/faq" element={<PageShell><Layout><FAQ /></Layout></PageShell>} />
      <Route path="/r/:restaurantSlug/reviews" element={<PageShell><Layout><Reviews /></Layout></PageShell>} />
      <Route path="/r/:restaurantSlug/contact" element={<PageShell><Layout><Contact /></Layout></PageShell>} />
      <Route path="/r/:restaurantSlug/privacy" element={<PageShell><Layout><Privacy /></Layout></PageShell>} />
      <Route path="/r/:restaurantSlug/terms" element={<PageShell><Layout><Terms /></Layout></PageShell>} />
      <Route path="/r/:restaurantSlug/login" element={<PageShell><Layout><Login /></Layout></PageShell>} />
      <Route path="/r/:restaurantSlug/verify-email" element={<PageShell><TokenAction mode="verify-email" /></PageShell>} />
      <Route path="/r/:restaurantSlug/reset-password" element={<PageShell><TokenAction mode="reset-password" /></PageShell>} />
      <Route path="/r/:restaurantSlug/account" element={<PageShell><Layout><Account /></Layout></PageShell>} />
      <Route path="/admin" element={<AdminSuspense><AdminPageShell><Admin /></AdminPageShell></AdminSuspense>} />
      <Route path="/admin/login" element={<Navigate to="/admin" replace />} />
      <Route path="/admin/audit" element={<Navigate to="/admin/logs" replace />} />
      <Route path="/admin/printer-template" element={<Navigate to="/admin/printer/template" replace />} />
      <Route path="/admin/locations" element={<Navigate to="/admin/settings" replace />} />
      <Route path="/admin/contact" element={<Navigate to="/admin/footer" replace />} />
      <Route path="/admin/catalog" element={<AdminSuspense><AdminPageShell><AdminCatalog /></AdminPageShell></AdminSuspense>} />
      <Route path="/admin/inventory" element={<AdminSuspense><AdminPageShell><AdminInventory /></AdminPageShell></AdminSuspense>} />
      <Route path="/admin/chats" element={<AdminSuspense><AdminPageShell><AdminLiveChat /></AdminPageShell></AdminSuspense>} />
      <Route path="/admin/settings" element={<AdminSuspense><AdminPageShell><AdminSettings /></AdminPageShell></AdminSuspense>} />
      <Route path="/admin/analytics" element={<AdminSuspense><AdminPageShell><AdminAnalytics /></AdminPageShell></AdminSuspense>} />
      <Route path="/admin/team" element={<AdminSuspense><AdminPageShell><AdminTeam /></AdminPageShell></AdminSuspense>} />
      <Route path="/admin/logs" element={<AdminSuspense><AdminPageShell><AdminAudit /></AdminPageShell></AdminSuspense>} />
      <Route path="/admin/brand" element={<AdminSuspense><AdminPageShell><AdminBrand /></AdminPageShell></AdminSuspense>} />
      <Route path="/admin/homepage" element={<AdminSuspense><AdminPageShell><AdminHomepage /></AdminPageShell></AdminSuspense>} />
      <Route path="/admin/footer" element={<AdminSuspense><AdminPageShell><AdminFooter /></AdminPageShell></AdminSuspense>} />
      <Route path="/admin/pages" element={<AdminSuspense><AdminPageShell><AdminPages /></AdminPageShell></AdminSuspense>} />
      <Route path="/admin/offers" element={<AdminSuspense><AdminPageShell><AdminOffers /></AdminPageShell></AdminSuspense>} />
      <Route path="/admin/banners" element={<AdminSuspense><AdminPageShell><AdminBanners /></AdminPageShell></AdminSuspense>} />
      <Route path="/admin/family-packs" element={<AdminSuspense><AdminPageShell><AdminFamilyPacks /></AdminPageShell></AdminSuspense>} />
      <Route path="/admin/reviews" element={<AdminSuspense><AdminPageShell><AdminReviews /></AdminPageShell></AdminSuspense>} />
      <Route path="/admin/bot-workflows" element={<AdminSuspense><AdminPageShell><AdminBotWorkflows /></AdminPageShell></AdminSuspense>} />
      <Route path="/admin/business-config" element={<AdminSuspense><AdminPageShell><AdminBusinessConfig /></AdminPageShell></AdminSuspense>} />
      <Route path="/admin/pos-config" element={<AdminSuspense><AdminPageShell><AdminPosConfig /></AdminPageShell></AdminSuspense>} />
      <Route path="/admin/printer" element={<AdminSuspense><AdminPageShell><AdminPrinter /></AdminPageShell></AdminSuspense>} />
      <Route path="/admin/printer/template" element={<AdminSuspense><AdminPageShell><AdminPrinterTemplate /></AdminPageShell></AdminSuspense>} />
      <Route path="/admin/tables" element={<AdminSuspense><AdminPageShell><AdminTables /></AdminPageShell></AdminSuspense>} />
      <Route path="/admin/payment-methods" element={<AdminSuspense><AdminPageShell><AdminPaymentMethods /></AdminPageShell></AdminSuspense>} />
      <Route path="/admin/combos" element={<AdminSuspense><AdminPageShell><AdminCombos /></AdminPageShell></AdminSuspense>} />
      <Route path="/admin/coupons" element={<AdminSuspense><AdminPageShell><AdminCoupons /></AdminPageShell></AdminSuspense>} />
      <Route path="/admin/orders" element={<AdminSuspense><AdminPageShell><AdminOrders /></AdminPageShell></AdminSuspense>} />
      <Route path="/admin/orders/:id" element={<AdminSuspense><AdminPageShell><AdminOrderDetail /></AdminPageShell></AdminSuspense>} />
      <Route path="/admin/customers" element={<AdminSuspense><AdminPageShell><CustomerManagement /></AdminPageShell></AdminSuspense>} />
      <Route path="/admin/customers/:id" element={<AdminSuspense><AdminPageShell><CustomerDetail /></AdminPageShell></AdminSuspense>} />
      <Route path="/pos" element={<AdminSuspense><RealtimeProvider><div><ConnBanner /><POS /></div></RealtimeProvider></AdminSuspense>} />
      <Route path="/pos/kds" element={<AdminSuspense><RealtimeProvider><div><ConnBanner /><Kds /></div></RealtimeProvider></AdminSuspense>} />
      <Route path="/admin/reports" element={<AdminSuspense><AdminPageShell><AdminReports /></AdminPageShell></AdminSuspense>} />
      <Route path="/admin/*" element={<AdminSuspense><AdminPageShell><div className="p-6 text-center text-sm text-zinc-500">Admin page not found. <a href="/admin" className="text-orange-600 underline">Back to dashboard</a>.</div></AdminPageShell></AdminSuspense>} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
    </>
  );
}

export default function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <AuthProvider>
          <CartProvider>
          <CrustProvider>
          <ToastProvider>
          <RestaurantProvider>
          <SiteSettingsProvider>
          <LanguageProvider>
            <ErrorBoundary>
              <AppRoutes />
            </ErrorBoundary>
            </LanguageProvider>
              </SiteSettingsProvider>
              </RestaurantProvider>
            </ToastProvider>
            </CrustProvider>
          </CartProvider>
        </AuthProvider>
      </BrowserRouter>
    </QueryClientProvider>
  );
}
