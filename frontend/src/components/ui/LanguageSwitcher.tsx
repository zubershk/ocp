import { useTranslation } from '../../context/i18n/useTranslation';
import { useState } from 'react';
import { ChevronDown } from 'lucide-react';

interface LanguageSwitcherProps {
  className?: string;
}

export function LanguageSwitcher({ className = '' }: LanguageSwitcherProps) {
  const { language, setLanguage } = useTranslation();
  const [open, setOpen] = useState(false);

  const toggleOpen = () => setOpen((prev) => !prev);

  return (
    <div className={`inline-flex items-center gap-1.5 px-2 py-1.5 rounded-xl border border-zinc-500 bg-white text-sm focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-brand-500 transition-all cursor-pointer ${className}`} onClick={toggleOpen}>
      <span>{language === 'en' ? '🇺🇸' : language === 'hi' ? '🇮🇳' : '🇮🇳'}</span>
      <span className="text-sm font-medium">{language === 'en' ? 'English' : language === 'hi' ? 'हिन्दी' : 'தமிழ்'}</span>
      <ChevronDown size={14} className="ml-1 shrink-0" />
      <div className="absolute -top-4 left-0 mt-2 w-40 rounded-xl border border-zinc-200 bg-white shadow-lg py-2 opacity-0 translate-y-2 pointer-events-none transition-all" style={{ opacity: open ? 1 : 0, transform: open ? 'translateY(0)' : 'translateY(10px)' }}>
        {[
          { code: 'en', name: 'English', flag: '🇺🇸' },
          { code: 'hi', name: 'हिन्दी', flag: '🇮🇳' },
          { code: 'ta', name: 'தமிழ்', flag: '🇮🇳' },
        ].map((lang) => (
          <button
            key={lang.code}
            onClick={(e) => {
              e.stopPropagation();
              setLanguage(lang.code as 'en' | 'hi' | 'ta');
              setOpen(false);
            }}
            className={`w-full flex items-center gap-2 px-3 py-2 text-sm ${language === lang.code ? 'bg-brand-50 text-brand-700 font-medium' : 'text-zinc-600 hover:bg-zinc-50'}`}
          >
            <span>{lang.flag}</span>
            <span>{lang.name}</span>
            {language === lang.code && <span className="ml-auto text-xs font-bold text-brand-500">✓</span>}
          </button>
        ))}
      </div>
    </div>
  );
}

export default LanguageSwitcher;