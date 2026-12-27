import { useState, useEffect } from 'react';
import { AlertTriangle, CloudUpload } from 'lucide-react';
import { useDesktopAutoAuth } from '../../hooks/useDesktopAutoAuth';
import {
  flushOutbox,
  pendingOps,
  type SyncOp,
} from '../../services/posSync';
import { useTranslation } from '../../context/i18n/useTranslation';

export interface OfflineQueueIndicatorProps {
  className?: string;
}

/**
 * OfflineQueueIndicator shows pending offline operations count
 * and provides a manual flush button to sync pending ops to server.
 */
export function OfflineQueueIndicator({ className = '' }: OfflineQueueIndicatorProps) {
  const { isDesktop } = useDesktopAutoAuth();
  const { t } = useTranslation();
  const [pendingOpsList, setPendingOpsList] = useState<SyncOp[]>([]);
  const [flushing, setFlushing] = useState(false);

  // Refresh pending ops periodically and on mount
  useEffect(() => {
    const refresh = () => setPendingOpsList(pendingOps());
    refresh();
    const interval = setInterval(refresh, 5000);
    return () => clearInterval(interval);
  }, []);

  const flush = async () => {
    if (flushing) return;
    setFlushing(true);
    try {
      const results = await flushOutbox();
      results.filter((r) => r.status === 'applied');
      results.filter((r) => r.status === 'rejected');
      setPendingOpsList(pendingOps());
    } catch (e) {
      console.error('Failed to flush offline queue:', e);
    } finally {
      setFlushing(false);
    }
  };

  const pendingCount = pendingOpsList.length;

  if (!isDesktop || pendingCount === 0) return null;

  return (
    <button
      onClick={flush}
      disabled={flushing}
      className={`flex items-center gap-2 px-3 py-1.5 rounded-xl border border-amber-300 bg-amber-50 text-amber-800 text-xs font-bold transition-all cursor-pointer ${className}`}
      title={t('offlineQueue.title', { count: pendingCount })}
    >
      <AlertTriangle size={16} className="text-amber-600" />
      <CloudUpload className={flushing ? 'animate-spin' : ''} size={14} />
      <span className="font-semibold">
        {t('offlineQueue.sync', { count: pendingCount })}
      </span>
      <span className="flex items-center gap-1 px-2 py-0.5 rounded-full bg-zinc-200 text-zinc-700 text-xs">
        {flushing ? t('offlineQueue.syncing') : pendingCount}
      </span>
    </button>
  );
}

export default OfflineQueueIndicator;