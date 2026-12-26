import { Link, NavLink, useNavigate } from 'react-router-dom';
import { ShoppingCart, Menu, X, Pizza, User, ChevronRight, Search } from 'lucide-react';
import { createPortal } from 'react-dom';
import { useCart } from '../../context/CartContext';
import { useAuth } from '../../context/AuthContext';
import { useRestaurantName } from '../../context/RestaurantContext';
import { useBrand } from '../../context/SiteSettingsContext';
import { LanguageSwitcher } from '../../components/ui/LanguageSwitcher';
import { useState, useEffect, useRef } from 'react';

const navItems = [
  { label: 'Home', to: '/r/' },
  { label: 'Menu', to: '/r/menu' },
  { label: 'Offers', to: '/r/offers' },
  { label: 'About', to: '/r/about' },
  { label: 'Contact', to: '/r/contact' },
];

export default function Navbar() {
  const { count } = useCart();
  const { customer } = useAuth();
  const restaurantName = useRestaurantName();
  const brand = useBrand();
  const [open, setOpen] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const prevCountRef = useRef(count);
  const [badgePulse, setBadgePulse] = useState(false);
  const [query, setQuery] = useState('');
  const navigate = useNavigate();

  // Search hands the query to the menu page, which prefilters and shows
  // results. Keeping it a real form means it works with Enter on mobile
  // (where there is no room for a desktop-style dropdown).
  const submitSearch = (e: React.FormEvent) => {
    e.preventDefault();
    const q = query.trim();
    if (!q) return;
    navigate(`/r/menu?q=${encodeURIComponent(q)}`);
    setQuery('');
    setOpen(false);
  };

  useEffect(() => {
    if (count > prevCountRef.current) {
      setBadgePulse(true);
      const t = setTimeout(() => setBadgePulse(false), 400);
      prevCountRef.current = count;
      return () => clearTimeout(t);
    }
    prevCountRef.current = count;
  }, [count]);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 10);
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  useEffect(() => {
    if (open) {
      document.body.style.overflow = 'hidden';
    } else {
      document.body.style.overflow = '';
    }
    return () => { document.body.style.overflow = ''; };
  }, [open]);

  return (
    <>
      <header
        className={`
          sticky top-0 z-50 transition-all duration-300
          ${scrolled
            ? 'bg-white/90 backdrop-blur-xl shadow-sm border-b border-stone-100/50'
            : 'bg-white border-b border-stone-100'
          }
        `}
      >
        <div className="container-page">
          <div className="flex items-center justify-between h-16">
            {/* Logo */}
            <Link to="/" className="flex items-center gap-2.5 shrink-0 group">
              {brand.logoUrl ? (
                <img
                  src={brand.logoUrl}
                  alt={restaurantName}
                  className="h-9 w-auto object-contain rounded-xl"
                />
              ) : (
                <div className="w-9 h-9 rounded-xl flex items-center justify-center text-white group-hover:shadow-md transition-shadow duration-300" style={{ backgroundColor: brand.primaryColor }}>
                  <Pizza size={18} />
                </div>
              )}
              <div className="hidden sm:block">
                <span className="font-heading font-bold text-lg tracking-tight text-zinc-900">
                  {restaurantName.split(' ').slice(0, -1).join(' ') || restaurantName}
                </span>
                <span className="font-heading font-bold text-lg tracking-tight" style={{ color: brand.primaryColor }}>
                  {restaurantName.split(' ').length > 1 ? ` ${restaurantName.split(' ').slice(-1)}` : ''}
                </span>
              </div>
            </Link>

            {/* Search bar (Zomato style) */}
            <form onSubmit={submitSearch} className="hidden md:flex flex-1 min-w-0 max-w-md mx-4" role="search">
              <div className="relative flex items-center w-full bg-stone-100 rounded-full overflow-hidden">
                <div className="pl-4">
                  <Search size={16} className="text-zinc-400" />
                </div>
                <input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search for a dish..."
                  aria-label="Search the menu"
                  className="flex-1 min-w-0 py-2.5 px-3 text-sm text-zinc-900 placeholder:text-zinc-400 bg-transparent outline-none"
                />
                {query.trim() && (
                  <button
                    type="submit"
                    className="mr-1.5 px-3 py-1.5 rounded-full bg-brand-600 text-white text-xs font-semibold shrink-0"
                  >
                    Search
                  </button>
                )}
              </div>
            </form>

            {/* Desktop nav */}
            <nav className="hidden lg:flex items-center gap-1">
              {navItems.map((n) => (
                <NavLink
                  key={n.to}
                  to={n.to}
                  end
                  className={({ isActive }) =>
                    `relative px-3 py-2 rounded-full text-sm font-medium transition-all duration-200 ${
                      isActive
                        ? 'bg-brand-50 text-brand-600'
                        : 'text-zinc-600 hover:text-zinc-900 hover:bg-stone-100'
                    }`
                  }
                >
                  {n.label}
                </NavLink>
              ))}
            </nav>

            {/* Right side */}
            <div className="flex items-center gap-2">
              {/* Account */}
              <Link
                to={customer ? '/r/account' : '/r/login'}
                className={`
                  hidden sm:inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-sm font-medium
                  transition-all duration-200
                  ${customer
                    ? 'bg-zinc-900 text-white hover:bg-zinc-800 shadow-sm'
                    : 'text-zinc-600 border border-zinc-500 hover:text-zinc-900 hover:bg-stone-50'
                  }
                `}
                style={!customer ? { borderColor: undefined } : undefined}
              >
                <User size={14} />
                {customer ? (customer.name ? customer.name.split(' ')[0] : 'Account') : 'Login'}
              </Link>

              {/* Cart */}
              <Link
                to="/r/cart"
                className="relative p-2.5 rounded-xl hover:bg-stone-50 transition-colors duration-200 group"
                aria-label={`Cart with ${count} items`}
              >
                <ShoppingCart size={19} className="text-zinc-600 group-hover:text-brand-600 transition-colors" />
                {count > 0 && (
                  <span className={`absolute -top-0.5 -right-0.5 bg-brand-600 text-white text-[10px] min-w-[18px] h-[18px] rounded-full flex items-center justify-center font-bold shadow-sm ${badgePulse ? 'badge-pulse' : 'animate-scale-in'}`}>
                    {count > 99 ? '99+' : count}
                  </span>
                )}
              </Link>

              {/* Language switcher */}
              <LanguageSwitcher className="hidden sm:flex" />

              {/* CTA */}
              <Link
                to="/r/menu"
                className="inline-flex items-center gap-1 ml-1 px-3 py-2 sm:px-5 sm:py-2.5 rounded-full text-white text-xs sm:text-sm font-semibold hover:opacity-90 transition-all duration-200 shadow-[0_4px_6px_-1px_rgba(0,0,0,0.1),0_2px_4px_-2px_rgba(0,0,0,0.1)] active:scale-[0.98]"
                style={{ backgroundColor: brand.primaryColor }}
              >
                Order Now
                <ChevronRight size={14} />
              </Link>

              {/* Mobile menu toggle */}
              <button
                onClick={() => setOpen(!open)}
                className="lg:hidden p-2.5 rounded-xl hover:bg-stone-50 transition-colors touch-target"
                aria-label="Toggle menu"
              >
                {open ? <X size={20} /> : <Menu size={20} />}
              </button>
            </div>
          </div>
        </div>
      </header>

      {/* Mobile slide-in overlay. Rendered into <body> so the panel is
          always sized to the viewport, never to a transformed ancestor. */}
      {open &&
        createPortal(
          <div className="fixed inset-0 z-50 lg:hidden">
            {/* Backdrop */}
            <div
              className="absolute inset-0 bg-black/20 backdrop-blur-sm animate-fade-in"
              onClick={() => setOpen(false)}
            />

          {/* Panel */}
          <div className="absolute right-0 top-0 h-full w-80 max-w-[85vw] bg-white shadow-2xl animate-slide-in-right">
            <div className="flex flex-col h-full">
              {/* Header */}
              <div className="flex items-center justify-between px-5 py-4 border-b border-stone-100">
                <span className="font-heading font-bold text-lg">Menu</span>
                <button
                  onClick={() => setOpen(false)}
                  className="p-2 rounded-xl hover:bg-stone-50 transition-colors"
                  aria-label="Close menu"
                >
                  <X size={20} />
                </button>
              </div>

              {/* Search — the desktop bar is hidden on mobile */}
              <form onSubmit={submitSearch} className="px-4 pt-4" role="search">
                <div className="relative flex items-center bg-stone-100 rounded-full overflow-hidden">
                  <div className="pl-3.5">
                    <Search size={16} className="text-zinc-400" />
                  </div>
                  <input
                    type="search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Search for a dish..."
                    aria-label="Search the menu"
                    className="flex-1 min-w-0 py-3 px-3 text-sm text-zinc-900 placeholder:text-zinc-400 bg-transparent outline-none"
                  />
                  {query.trim() && (
                    <button
                      type="submit"
                      className="mr-1.5 px-3 py-2 rounded-full bg-brand-600 text-white text-xs font-semibold shrink-0"
                    >
                      Go
                    </button>
                  )}
                </div>
              </form>

              {/* Nav links */}
              <nav className="flex-1 py-4 px-3 space-y-1 overflow-y-auto overscroll-contain">
                {navItems.map((n) => (
                  <NavLink
                    key={n.to}
                    to={n.to}
                    end
                    onClick={() => setOpen(false)}
                    className={({ isActive }) =>
                      `flex items-center gap-3 px-4 py-3 rounded-xl text-sm font-medium transition-all duration-200 ${
                        isActive
                          ? 'bg-brand-50/60'
                          : 'text-zinc-700 hover:bg-stone-50'
                      }`
                    }
                    style={({ isActive }) => isActive ? { color: brand.primaryColor } : undefined}
                  >
                    {n.label}
                    <ChevronRight size={14} className="ml-auto text-zinc-300" />
                  </NavLink>
                ))}

                <div className="divider my-3" />

                <Link
                  to="/r/cart"
                  onClick={() => setOpen(false)}
                  className="flex items-center gap-3 px-4 py-3 rounded-xl text-sm font-medium text-zinc-700 hover:bg-stone-50 transition-all"
                >
                  <ShoppingCart size={16} />
                  Cart
                  {count > 0 && (
                    <span className="ml-auto bg-brand-600 text-white text-[10px] min-w-[18px] h-[18px] rounded-full flex items-center justify-center font-bold">
                      {count}
                    </span>
                  )}
                </Link>

                <Link
                  to={customer ? '/r/account' : '/r/login'}
                  onClick={() => setOpen(false)}
                  className="flex items-center gap-3 px-4 py-3 rounded-xl text-sm font-medium text-zinc-700 hover:bg-stone-50 transition-all"
                >
                  <User size={16} />
                  {customer ? `Hi, ${customer.name || customer.phone}` : 'Login / Sign up'}
                </Link>
              </nav>

              {/* CTA at bottom */}
              <div className="p-4 border-t border-stone-100 safe-bottom">
                <Link
                  to="/r/menu"
                  onClick={() => setOpen(false)}
                  className="flex items-center justify-center gap-2 w-full py-3.5 rounded-xl text-white font-semibold hover:opacity-90 transition-all duration-200 shadow-sm touch-target"
                  style={{ backgroundColor: brand.primaryColor }}
                >
                  Order Now
                  <ChevronRight size={16} />
                </Link>
              </div>
            </div>
          </div>
          </div>,
          document.body,
        )}
    </>
  );
}
