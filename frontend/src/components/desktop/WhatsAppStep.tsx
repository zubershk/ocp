import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  Clock,
  Copy,
  Loader2,
  MessageCircle,
  Phone,
  QrCode,
  RefreshCw,
  Smartphone,
  Wifi,
  WifiOff,
  X,
  Zap,
} from 'lucide-react';
import { isDesktopApp } from '@/lib/desktop';

/** Typed surface of the trusted Electron preload bridge (electron/preload.cjs). */
export interface WhatsAppStatus {
  gatewayReady: boolean;
  instanceState: string;
  connected: boolean;
  paired: boolean;
  webhookUrl?: string;
}

export interface WhatsAppQr {
  qrcode: string | null;
  code?: string;
  reason?: string;
  error?: string;
  expiresAt?: number;
  passkeyStage?: string;
  passkeyCode?: string;
  passkeyOpenUrl?: string;
}

export interface WhatsAppActionResult {
  ok?: boolean;
  success?: boolean;
  error?: string;
  code?: string;
  expiresAt?: number;
}

export interface WhatsAppBridge {
  getStatus: () => Promise<WhatsAppStatus>;
  getQr: () => Promise<WhatsAppQr>;
  pair: (phoneNumber: string) => Promise<WhatsAppActionResult>;
  connect: () => Promise<WhatsAppActionResult>;
  disconnect: () => Promise<WhatsAppActionResult>;
  reconnect: () => Promise<WhatsAppActionResult>;
  logout: () => Promise<WhatsAppActionResult>;
  forceReconnect?: () => Promise<WhatsAppActionResult>;
  deleteInstance: () => Promise<WhatsAppActionResult>;
  restartGateway: () => Promise<WhatsAppActionResult>;
  onStatusChanged: (callback: (status: WhatsAppStatus) => void) => () => void;
}

declare global {
  interface Window {
    electron?: {
      isDesktop?: boolean;
      whatsapp?: WhatsAppBridge;
    };
  }
}

/** Returns the trusted WhatsApp IPC bridge when running inside Electron. */
export function useElectron(): { isElectron: boolean; whatsapp: WhatsAppBridge | null } {
  const isElectron = isDesktopApp() && typeof window !== 'undefined' && Boolean(window.electron?.whatsapp);
  return { isElectron, whatsapp: isElectron ? (window.electron?.whatsapp ?? null) : null };
}

// Local equivalents of the shared button/input style tokens (matching DesktopOnboarding).
const btnPrimary =
  'inline-flex items-center gap-2 px-6 py-2.5 rounded-xl bg-brand-600 text-white text-sm font-semibold ' +
  'hover:bg-brand-700 transition disabled:opacity-50 min-h-[44px]';
const btnSecondary =
  'inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl text-sm font-medium text-zinc-600 ' +
  'hover:bg-zinc-100 border border-zinc-200 transition disabled:opacity-50 min-h-[44px]';
const inputBase =
  'mt-1.5 w-full px-3.5 py-2.5 rounded-xl border border-zinc-500 bg-white text-sm ' +
  'focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-brand-500 focus:border-brand-600 transition-all';

interface Country {
  code: string;
  name: string;
  dialCode: string;
}

const COMMON_COUNTRIES: Country[] = [
  { code: 'US', name: 'United States', dialCode: '+1' },
  { code: 'GB', name: 'United Kingdom', dialCode: '+44' },
  { code: 'IN', name: 'India', dialCode: '+91' },
  { code: 'BR', name: 'Brazil', dialCode: '+55' },
  { code: 'DE', name: 'Germany', dialCode: '+49' },
  { code: 'FR', name: 'France', dialCode: '+33' },
  { code: 'ES', name: 'Spain', dialCode: '+34' },
  { code: 'IT', name: 'Italy', dialCode: '+39' },
  { code: 'MX', name: 'Mexico', dialCode: '+52' },
  { code: 'AE', name: 'United Arab Emirates', dialCode: '+971' },
  { code: 'SA', name: 'Saudi Arabia', dialCode: '+966' },
  { code: 'ZA', name: 'South Africa', dialCode: '+27' },
  { code: 'NG', name: 'Nigeria', dialCode: '+234' },
  { code: 'AU', name: 'Australia', dialCode: '+61' },
  { code: 'CA', name: 'Canada', dialCode: '+1' },
  { code: 'JP', name: 'Japan', dialCode: '+81' },
];

const QR_TTL_MS = 60_000;

export interface WhatsAppStepProps {
  onComplete: () => void;
  onSkip?: () => void;
}

export function WhatsAppStep({ onComplete, onSkip }: WhatsAppStepProps) {
  const { isElectron, whatsapp } = useElectron();
  const [status, setStatus] = useState<WhatsAppStatus | null>(null);
  const [qrData, setQrData] = useState<WhatsAppQr | null>(null);
  const [phoneNumber, setPhoneNumber] = useState('');
  const [selectedCountry, setSelectedCountry] = useState<Country>(COMMON_COUNTRIES[0]);
  const [showCountrySelector, setShowCountrySelector] = useState(false);
  const [loadingAction, setLoadingAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [qrExpiresAt, setQrExpiresAt] = useState<number | null>(null);
  const [qrTick, setQrTick] = useState(() => Date.now());

  const qrTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const statusUnsubscribeRef = useRef<(() => void) | null>(null);
  const completeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const messageTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const completedRef = useRef(false);
  const onCompleteRef = useRef(onComplete);
  useEffect(() => { onCompleteRef.current = onComplete; }, [onComplete]);
  const [confirmAction, setConfirmAction] = useState<'logout' | 'deleteInstance' | null>(null);

  const clearMessages = useCallback(() => {
    setError(null);
    setSuccess(null);
  }, []);

  const showError = useCallback((msg: string) => {
    if (messageTimerRef.current) clearTimeout(messageTimerRef.current);
    setSuccess(null);
    setError(msg);
    messageTimerRef.current = setTimeout(() => setError(null), 8000);
  }, []);

  const showSuccess = useCallback((msg: string) => {
    if (messageTimerRef.current) clearTimeout(messageTimerRef.current);
    setError(null);
    setSuccess(msg);
    messageTimerRef.current = setTimeout(() => setSuccess(null), 5000);
  }, []);

  const clearQrTimer = useCallback(() => {
    if (qrTimerRef.current) {
      clearInterval(qrTimerRef.current);
      qrTimerRef.current = null;
    }
  }, []);

  const startQrTimer = useCallback((expiresAt: number) => {
    clearQrTimer();
    setQrExpiresAt(expiresAt);
    const tick = () => {
      const remaining = expiresAt - Date.now();
      if (remaining <= 0) {
        clearQrTimer();
        setQrExpiresAt(0);
        setQrData((prev) => (prev ? { ...prev, qrcode: null } : prev));
        showError('QR code expired. Generate a new one to continue.');
        return;
      }
      setQrExpiresAt(expiresAt);
      setQrTick(Date.now());
    };
    tick();
    qrTimerRef.current = setInterval(tick, 1000);
  }, [clearQrTimer, showError]);

  const fetchStatus = useCallback(async () => {
    if (!whatsapp) return;
    try {
      const data = await whatsapp.getStatus();
      setStatus(data);
      if ((data.connected || data.paired) && !completedRef.current) {
        completedRef.current = true;
        showSuccess('WhatsApp connected successfully!');
        completeTimerRef.current = setTimeout(() => onCompleteRef.current(), 1500);
      }
    } catch (err) {
      console.error('Failed to fetch WhatsApp status:', err);
    }
  }, [whatsapp, showSuccess]);

  const fetchQr = useCallback(async () => {
    if (!whatsapp) return;
    clearMessages();
    setLoadingAction('qr');
    try {
      const data = await whatsapp.getQr();
      if (data?.qrcode) {
        setQrData(data);
        startQrTimer(data.expiresAt ?? Date.now() + QR_TTL_MS);
        showSuccess('QR code ready. Scan it with WhatsApp on your phone.');
      } else if (data?.code) {
        const pairingQr: WhatsAppQr = {
          qrcode: null,
          code: data.code,
          expiresAt: data.expiresAt,
        };
        setQrData(pairingQr);
        startQrTimer(data.expiresAt ?? Date.now() + QR_TTL_MS);
        showSuccess(`Pairing code: ${data.code} — enter it in WhatsApp > Linked Devices.`);
      } else if (data?.reason === 'passkey') {
        setQrData(data);
        showError('Passkey confirmation required on your phone.');
      } else {
        setQrData(null);
        showError(data?.error || 'Could not get a QR code. Make sure the gateway is running.');
      }
    } catch (err) {
      console.error('Failed to fetch QR:', err);
      setQrData(null);
      showError('Failed to get QR code. Try starting the gateway.');
    } finally {
      setLoadingAction(null);
    }
  }, [whatsapp, clearMessages, showError, showSuccess, startQrTimer]);

  const runAction = useCallback(
    async (
      name: string,
      fn: () => Promise<WhatsAppActionResult>,
      successMsg: string,
      opts?: { refreshQr?: boolean; completion?: boolean }
    ) => {
      if (!whatsapp) return;
      clearMessages();
      setLoadingAction(name);
      try {
        const result = await fn();
        const ok = result?.ok === true || result?.success === true;
        if (ok) {
          showSuccess(successMsg);
          if (opts?.refreshQr) {
            await fetchQr();
          } else {
            await fetchStatus();
          }
          if (opts?.completion && !completedRef.current) {
            completedRef.current = true;
            completeTimerRef.current = setTimeout(() => onCompleteRef.current(), 1500);
          }
        } else {
          showError(result?.error || `${name} failed. Please try again.`);
          await fetchStatus();
        }
      } catch (err) {
        console.error(`${name} failed:`, err);
        showError(err instanceof Error ? err.message : `${name} failed. Is the gateway running?`);
      } finally {
        setLoadingAction(null);
      }
    },
    [whatsapp, clearMessages, fetchQr, fetchStatus, showError, showSuccess]
  );

  const handlePair = useCallback(async () => {
    const digits = phoneNumber.replace(/\D/g, '');
    if (!digits) {
      showError('Please enter a phone number.');
      return;
    }
    const fullNumber = (selectedCountry.dialCode + digits).replace(/\D/g, '');
    if (!/^\d{8,15}$/.test(fullNumber)) {
      showError('Phone number must be 8 to 15 digits including country code.');
      return;
    }
    clearMessages();
    setLoadingAction('pair');
    try {
      const result = await whatsapp!.pair(fullNumber);
      if (result?.ok === true || result?.success === true) {
        showSuccess('Pairing request sent. Check WhatsApp on your phone.');
        if (result.code) {
          setQrData({ qrcode: null, code: result.code, expiresAt: result.expiresAt });
          startQrTimer(result.expiresAt ?? Date.now() + QR_TTL_MS);
        }
        await fetchStatus();
      } else {
        showError(result?.error || 'Pairing failed. Try again.');
      }
    } catch (err) {
      console.error('Pairing failed:', err);
      showError(err instanceof Error ? err.message : 'Pairing failed. Is the gateway running?');
    } finally {
      setLoadingAction(null);
    }
  }, [phoneNumber, selectedCountry.dialCode, whatsapp, showError, clearMessages, showSuccess, startQrTimer, fetchStatus]);

  const runConfirmedAction = useCallback(
    (name: 'logout' | 'deleteInstance', fn: () => Promise<WhatsAppActionResult>, successMsg: string, opts?: { refreshQr?: boolean }) => {
      setConfirmAction(null);
      return runAction(name, fn, successMsg, opts);
    },
    [runAction]
  );

  const copyCode = useCallback(async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      showSuccess('Pairing code copied to clipboard.');
    } catch {
      showError('Could not copy automatically — select and copy the code manually.');
    }
  }, [showError, showSuccess]);

  useEffect(() => {
    if (!isElectron || !whatsapp) return;
    fetchStatus();
    if (whatsapp.onStatusChanged) {
      statusUnsubscribeRef.current = whatsapp.onStatusChanged((next) => {
        if (!next) return;
        setStatus((prev) => ({ ...(prev ?? { gatewayReady: false, instanceState: 'unknown', connected: false, paired: false }), ...next }));
        if ((next.connected || next.paired) && !completedRef.current) {
          completedRef.current = true;
          showSuccess('WhatsApp connected successfully!');
          completeTimerRef.current = setTimeout(() => onCompleteRef.current(), 1500);
        }
      });
    }
    return () => {
      statusUnsubscribeRef.current?.();
      statusUnsubscribeRef.current = null;
      clearQrTimer();
      if (messageTimerRef.current) clearTimeout(messageTimerRef.current);
      if (completeTimerRef.current) clearTimeout(completeTimerRef.current);
    };
  }, [isElectron, whatsapp, fetchStatus, showSuccess, clearQrTimer]);

  if (!isElectron || !whatsapp) {
    return (
      <div className="rounded-2xl border border-zinc-200 bg-zinc-50 p-6 text-center">
        <div className="w-14 h-14 rounded-2xl bg-brand-50 border border-brand-100 flex items-center justify-center mx-auto mb-4">
          <MessageCircle size={24} className="text-brand-600" />
        </div>
        <h2 className="font-heading font-bold text-xl text-zinc-900">WhatsApp setup</h2>
        <p className="text-sm text-zinc-600 mt-2">
          WhatsApp pairing is available inside the OCP desktop app only. Open this setup in the desktop app to connect a number.
        </p>
        {onSkip && (
          <button type="button" onClick={onSkip} className={`${btnSecondary} mt-5`}>
            Skip for now
          </button>
        )}
      </div>
    );
  }

  const gatewayReady = status?.gatewayReady === true;
  const connected = status?.connected === true || status?.paired === true;
  const stateLabel = connected
    ? 'Connected'
    : !gatewayReady
      ? 'Gateway unavailable'
      : status?.instanceState || 'Pairing required';
  const busy = loadingAction !== null;
  const secondsLeft = qrExpiresAt ? Math.max(0, Math.floor((qrExpiresAt - qrTick) / 1000)) : 0;

  return (
    <div className="space-y-5">
      <div className="flex items-start gap-3">
        <div className="w-11 h-11 rounded-xl bg-brand-50 border border-brand-100 flex items-center justify-center shrink-0">
          <MessageCircle size={22} className="text-brand-600" />
        </div>
        <div className="flex-1 min-w-0">
          <h2 className="font-heading font-bold text-2xl text-zinc-900">Connect WhatsApp</h2>
          <p className="text-sm text-zinc-600 mt-1">
            Pair directly in this app — no browser or external manager needed.
          </p>
        </div>
      </div>

      {/* Gateway & connection status */}
      <div className="rounded-xl border border-zinc-200 bg-zinc-50 p-4 space-y-3">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-2 text-sm font-semibold text-zinc-800">
            {gatewayReady ? <Wifi size={16} className="text-emerald-600" /> : <WifiOff size={16} className="text-red-600" />}
            {gatewayReady ? 'Local gateway ready' : 'Gateway not running'}
          </div>
          <span
            className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold ${
              connected
                ? 'bg-emerald-100 text-emerald-800'
                : gatewayReady
                  ? 'bg-amber-100 text-amber-800'
                  : 'bg-red-100 text-red-800'
            }`}
          >
            {connected ? <CheckCircle2 size={13} /> : gatewayReady ? <Clock size={13} /> : <AlertCircle size={13} />}
            {stateLabel}
          </span>
        </div>
        {!gatewayReady && (
          <div className="text-xs text-red-700">
            The local WhatsApp gateway is unavailable. Start or retry it below; nothing leaves this computer.
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => runAction('connect', () => whatsapp.connect(), 'Connect request sent.')}
            className={btnPrimary}
          >
            {loadingAction === 'connect' ? <Loader2 size={14} className="animate-spin" /> : <Zap size={14} />}
            Connect
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => runAction('restartGateway', () => whatsapp.restartGateway(), 'Gateway restarted.', { refreshQr: true })}
            className={btnSecondary}
          >
            {loadingAction === 'restartGateway' ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
            Start / Retry Gateway
          </button>
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-xl border border-red-300 bg-red-50 p-3 text-sm text-red-800 flex items-start gap-2">
          <AlertCircle size={16} className="mt-0.5 shrink-0" />
          <span className="flex-1">{error}</span>
          <button type="button" aria-label="Dismiss error" onClick={() => setError(null)} className="text-red-600 hover:text-red-800">
            <X size={14} />
          </button>
        </div>
      )}
      {success && (
        <div role="status" className="rounded-xl border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-800 flex items-start gap-2">
          <CheckCircle2 size={16} className="mt-0.5 shrink-0" />
          <span>{success}</span>
        </div>
      )}

      {/* QR / pairing code */}
      <div className="rounded-xl border border-zinc-200 bg-white p-4 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-semibold text-zinc-800">
            <QrCode size={16} className="text-brand-600" /> Scan QR or use a code
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={fetchQr}
            className={btnSecondary}
          >
            {loadingAction === 'qr' ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
            Refresh QR
          </button>
        </div>

        {qrData?.qrcode ? (
          <div className="flex flex-col items-center gap-2">
            <img
              src={qrData.qrcode}
              alt="WhatsApp pairing QR code"
              className="w-52 h-52 rounded-lg border border-zinc-200 bg-white p-2"
            />
            {qrData.code && (
              <div className="flex items-center gap-2 text-sm text-zinc-800">
                <span>Code: <strong className="font-mono">{qrData.code}</strong></span>
                <button type="button" onClick={() => copyCode(qrData.code!)} className="text-brand-600 hover:text-brand-700" aria-label="Copy pairing code">
                  <Copy size={14} />
                </button>
              </div>
            )}
            {qrExpiresAt && secondsLeft > 0 && (
              <div className="flex items-center gap-1.5 text-xs text-zinc-600">
                <Clock size={12} /> Expires in {secondsLeft}s
              </div>
            )}
          </div>
        ) : qrData?.code ? (
          <div className="rounded-xl bg-zinc-50 border border-zinc-200 p-4 text-center space-y-2">
            <div className="text-xs text-zinc-600 uppercase tracking-wide">Pairing code</div>
            <div className="font-mono text-2xl font-bold tracking-widest text-zinc-900">{qrData.code}</div>
            <div className="flex items-center justify-center gap-2">
              <button type="button" onClick={() => copyCode(qrData.code!)} className={btnSecondary}>
                <Copy size={14} /> Copy code
              </button>
              {qrExpiresAt && secondsLeft > 0 && (
                <span className="flex items-center gap-1 text-xs text-zinc-600"><Clock size={12} /> {secondsLeft}s</span>
              )}
            </div>
          </div>
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={fetchQr}
            className="w-full rounded-xl border border-dashed border-zinc-300 py-8 text-sm text-zinc-600 hover:bg-zinc-50 flex flex-col items-center gap-2"
          >
            {loadingAction === 'qr' ? <Loader2 size={22} className="animate-spin text-brand-600" /> : <QrCode size={22} className="text-brand-600" />}
            {loadingAction === 'qr' ? 'Loading QR code…' : 'Generate QR code to pair'}
          </button>
        )}
      </div>

      {/* Pair by phone number */}
      <div className="rounded-xl border border-zinc-200 bg-white p-4 space-y-3">
        <div className="flex items-center gap-2 text-sm font-semibold text-zinc-800">
          <Smartphone size={16} className="text-brand-600" /> Pair with phone number
        </div>
        <div className="flex gap-2">
          <div className="relative w-36 shrink-0">
            <button
              type="button"
              onClick={() => setShowCountrySelector((v) => !v)}
              className={`${inputBase} flex items-center justify-between gap-1 text-left`}
              aria-expanded={showCountrySelector}
            >
              <span className="truncate">{selectedCountry.code} ({selectedCountry.dialCode})</span>
              <ChevronDown size={14} className="shrink-0 text-zinc-500" />
            </button>
            {showCountrySelector && (
              <div className="absolute z-20 mt-1 w-56 max-h-56 overflow-y-auto rounded-xl border border-zinc-200 bg-white shadow-lg">
                {COMMON_COUNTRIES.map((c) => (
                  <button
                    key={`${c.code}-${c.dialCode}`}
                    type="button"
                    onClick={() => { setSelectedCountry(c); setShowCountrySelector(false); }}
                    className={`w-full text-left px-3 py-2 text-sm hover:bg-zinc-50 flex items-center justify-between ${
                      selectedCountry.code === c.code && selectedCountry.dialCode === c.dialCode ? 'bg-brand-50 text-brand-700 font-semibold' : 'text-zinc-700'
                    }`}
                  >
                    <span>{c.name}</span>
                    <span className="text-zinc-500">{c.dialCode}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="flex-1">
            <label htmlFor="wa-phone" className="sr-only">Phone number</label>
            <input
              id="wa-phone"
              type="tel"
              inputMode="numeric"
              value={phoneNumber}
              onChange={(e) => setPhoneNumber(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') handlePair(); }}
              placeholder="Phone number"
              className={inputBase}
            />
          </div>
        </div>
        <button
          type="button"
          disabled={busy || !phoneNumber.trim()}
          onClick={handlePair}
          className={btnPrimary}
        >
          {loadingAction === 'pair' ? <Loader2 size={14} className="animate-spin" /> : <Phone size={14} />}
          Send pairing code
        </button>
      </div>

      {/* Instance management */}
      <div className="rounded-xl border border-zinc-200 bg-zinc-50 p-4 space-y-3">
        <div className="text-sm font-semibold text-zinc-800">Instance actions</div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => runAction('reconnect', () => whatsapp.reconnect(), 'Reconnect requested.')}
            className={btnSecondary}
          >
            {loadingAction === 'reconnect' ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
            Reconnect
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => runAction('disconnect', () => whatsapp.disconnect(), 'Disconnected from WhatsApp.')}
            className={btnSecondary}
          >
            {loadingAction === 'disconnect' ? <Loader2 size={14} className="animate-spin" /> : <WifiOff size={14} />}
            Disconnect
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => setConfirmAction('logout')}
            className={btnSecondary}
          >
            {loadingAction === 'logout' ? <Loader2 size={14} className="animate-spin" /> : <X size={14} />}
            Logout
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => setConfirmAction('deleteInstance')}
            className={btnSecondary}
          >
            {loadingAction === 'deleteInstance' ? <Loader2 size={14} className="animate-spin" /> : <AlertCircle size={14} />}
            Delete instance
          </button>
        </div>
        {confirmAction && (
          <div role="alertdialog" aria-label="Confirm instance action" className="rounded-xl border border-amber-300 bg-amber-50 p-3 space-y-2">
            <div className="text-sm text-amber-900">
              {confirmAction === 'logout'
                ? 'Log out of WhatsApp on this device? You will need to scan a QR code or enter a pairing code to reconnect.'
                : 'Delete the local WhatsApp instance? All pairing on this machine will be removed and the gateway must be restarted to recreate it.'}
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirmAction(null)}
                className={btnSecondary}
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  confirmAction === 'logout'
                    ? runConfirmedAction('logout', () => whatsapp.logout(), 'Logged out. Scan a QR to pair again.', { refreshQr: true })
                    : runConfirmedAction('deleteInstance', () => whatsapp.deleteInstance(), 'Instance deleted. Restart the gateway to recreate it.')
                }
                className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-red-600 text-white text-sm font-semibold hover:bg-red-700 transition disabled:opacity-50 min-h-[44px]"
              >
                {confirmAction === 'logout' ? 'Confirm logout' : 'Confirm delete'}
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="flex items-center justify-between gap-3 pt-1">
        {onSkip ? (
          <button type="button" onClick={onSkip} className={btnSecondary}>Skip for now</button>
        ) : (
          <span />
        )}
        <button type="button" onClick={onComplete} className={btnPrimary}>
          <CheckCircle2 size={14} /> {connected ? 'Continue' : 'Continue without WhatsApp'}
        </button>
      </div>
    </div>
  );
}

export default WhatsAppStep;
