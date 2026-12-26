import { useContext } from 'react';
import { LanguageContext } from './LanguageContext';

// This file exists to satisfy the React Compiler "only-export-components" rule:
// context modules should export only components, and hooks should live separately.

export function useTranslation() {
  const context = useContext(LanguageContext);
  if (!context) {
    throw new Error('useTranslation must be used within a LanguageProvider');
  }
  return context;
};