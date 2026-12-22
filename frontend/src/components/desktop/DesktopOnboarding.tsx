import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Store, MapPin, Phone, Wallet, Printer, CheckCircle2, ArrowRight, ArrowLeft,
  ChefHat, ShieldCheck, AlertCircle, MessageCircle,
} from 'lucide-react';
import { adminFetch } from '../../services/api';
import { DEFAULT_POS_CONFIG, type POSConfig } from '../../config/posDefaults';

/**
 * Desktop-only first-run setup wizard.
 * Kept in its own module so web builds never load or execute it (it is only
 * imported via React.lazy inside the desktop gate).
 */

const STEPS = [
  { id: 'welcome', label: 'Welcome' },
  { id: 'business_info', label: 'Business' },
  { id: 'money', label: 'Money' },
  { id: 'register', label: 'Register' },
  { id: 'printer', label: 'Printer' },
  { id: 'whatsapp', label: 'WhatsApp' },
  { id: 'done', label: 'Done' },
] as const;

interface FormState {
  name: string;
  phone: string;
  address: string;
  map_url: string;
  support_phone: string;
  prefix: string;
  tax_label: string;
  openingHours: string;
  paymentMethods: string;
}

const DEFAULT_FORM: FormState = {
  name: '',
  phone: '',
  address: '',
  map_url: '',
  support_phone: '',
  prefix: 'OCP',
  tax_label: 'Taxes included',
  openingHours: '11:00 AM – 11:00 PM',
  paymentMethods: 'Cash, UPI',
};

type PrinterCfg = {
  printer_type: string;
  printer_port: string;
  printer_port_num: number;
  paper_width: 58 | 80;
  auto_print: boolean;
};

const DEFAULT_PRINTER: PrinterCfg = {
  printer_type: 'browser',
  printer_port: '',
  printer_port_num: 9100,
  paper_width: 80,
  auto_print: true,
};

// Desktop has no USB/serial gateway binary by default; only these types make sense.
const PRINTER_TYPES = [
  { value: 'browser', label: 'Browser print dialog', hint: 'Uses this computer’s default printer' },
  { value: 'web', label: 'Web / network printer', hint: 'Prints to a printer on your network' },
  { value: 'none', label: 'No printer', hint: 'You can set this up later in Settings' },
] as const;

const inputCls =
  'mt-1.5 w-full px-3.5 py-2.5 rounded-xl border border-zinc-500 bg-white text-sm ' +
  'focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-brand-500 focus:border-brand-600 transition-all';
const btnPrimary =
  'inline-flex items-center gap-2 px-6 py-2.5 rounded-xl bg-brand-600 text-white text-sm font-semibold ' +
  'hover:bg-brand-700 transition disabled:opacity-50 min-h-[44px]';
const btnSecondary =
  'inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl text-sm font-medium text-zinc-600 ' +
  'hover:bg-zinc-100 transition min-h-[44px]';

export default function DesktopOnboarding({ onComplete, initialStepId }: { onComplete: () => void; initialStepId?: string }) {
  const navigate = useNavigate();
  // Resume where the server says the owner left off (if valid). The server's
  // default current_step is 'business_info' even with no row, so only steps
  // after it signal real saved progress - otherwise a fresh install would
  // skip the welcome screen.
  const [step, setStep] = useState(() => {
    const i = STEPS.findIndex((s) => s.id === initialStepId);
    return i > 1 ? i : 0;
  });
  const [form, setForm] = useState<FormState>(DEFAULT_FORM);
  const [pos, setPos] = useState<POSConfig>(DEFAULT_POS_CONFIG);
  const [printer, setPrinter] = useState<PrinterCfg>(DEFAULT_PRINTER);
  const [currency, setCurrency] = useState('INR');
  // Kept raw so re-running setup never clobbers a configured delivery area.
  const [deliveryArea, setDeliveryArea] = useState('[]');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // Which prefill sources loaded: finish() must not overwrite settings it
  // never managed to read (e.g. after a network error).
  const prefillOkRef = useRef({ config: true, pos: true, printer: true });
  // Serialize progress saves so rapid Continue clicks can't regress the step.
  const stepSaveChain = useRef<Promise<unknown>>(Promise.resolve());

  // Pre-fill from existing config so "re-run setup" is painless. Never blocks.
  useEffect(() => {
    let cancelled = false;
    Promise.all([
      adminFetch<Record<string, unknown>>('/admin/config').catch(() => null),
      adminFetch<{ pos_config?: POSConfig }>('/admin/pos/config').catch(() => null),
      adminFetch<{ printer_config?: PrinterCfg }>('/admin/printer/config').catch(() => null),
      adminFetch<{ currency?: { code?: string } }>('/api/config').catch(() => null),
    ]).then(([cfg, p, pr, pub]) => {
      if (cancelled) return;
      prefillOkRef.current = { config: Boolean(cfg), pos: Boolean(p), printer: Boolean(pr) };
      if (cfg) {
        // jsonb fields arrive as JSON strings; preserve what we don't edit.
        const asObject = (v: unknown): Record<string, unknown> | null => {
          if (typeof v === 'string') { try { return JSON.parse(v); } catch { return null; } }
          return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
        };
        const oh = asObject(cfg.opening_hours);
        const pi = asObject(cfg.payment_info);
        const methods = Array.isArray(pi?.methods) ? (pi!.methods as string[]) : null;
        setForm((f) => ({
          ...f,
          name: String(cfg.name ?? ''),
          phone: String(cfg.phone ?? ''),
          address: String(cfg.address ?? ''),
          map_url: String(cfg.map_url ?? ''),
          support_phone: String(cfg.support_phone ?? ''),
          openingHours: typeof oh?.hours === 'string' ? oh.hours : f.openingHours,
          paymentMethods: methods ? methods.join(', ') : f.paymentMethods,
        }));
        const da = cfg.delivery_area;
        setDeliveryArea(typeof da === 'string' ? da : JSON.stringify(da ?? []));
      }
      if (p?.pos_config) {
        // Merge with defaults: a partial/older stored config must not crash
        // the wizard when it reads nested fields.
        setPos({
          ...DEFAULT_POS_CONFIG,
          ...p.pos_config,
          charges: { ...DEFAULT_POS_CONFIG.charges, ...(p.pos_config.charges ?? {}) },
        });
      }
      if (pr?.printer_config) setPrinter({ ...DEFAULT_PRINTER, ...pr.printer_config });
      const code = pub?.currency?.code;
      if (code) setCurrency(code);
      setLoaded(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) =>
    setForm((f) => ({ ...f, [key]: value }));

  const next = () => {
    setError(null);
    setNotice(null);
    if (step === 1 && !form.name.trim()) {
      setError('Restaurant name is required');
      return;
    }
    const nextIdx = Math.min(STEPS.length - 1, step + 1);
    // Persist progress so quitting mid-wizard resumes here next launch.
    // Serialized: a slow earlier save must not overwrite a later step.
    stepSaveChain.current = stepSaveChain.current.then(() =>
      adminFetch('/admin/onboarding', {
        method: 'PUT',
        body: JSON.stringify({ current_step: STEPS[nextIdx].id, is_complete: false }),
      }).catch(() => undefined)
    );
    setStep(nextIdx);
  };
  const prev = () => {
    setError(null);
    setStep((s) => Math.max(0, s - 1));
  };

  const printTestReceipt = async () => {
    setNotice(null);
    const el = (window as unknown as { electron?: { printReceipt?: (html: string, opts?: { silent?: boolean; printBackground?: boolean }) => Promise<{ ok: boolean; error?: string }> } }).electron;
    if (!el?.printReceipt) {
      setNotice('Test printing is only available in the desktop app.');
      return;
    }
    const width = printer.paper_width;
    const html = `<div style="font-family:'Courier New',monospace;font-size:12px;width:${width}mm;margin:0 auto;padding:2mm;">
      <div style="text-align:center;font-weight:bold;font-size:14px;">OCP TEST RECEIPT</div>
      <div style="border-top:1px dashed #000;margin:4px 0;"></div>
      <div>Date: ${new Date().toLocaleString()}</div>
      <div>Paper: ${width}mm</div>
      <div>Printer: ${printer.printer_type}</div>
      <div style="border-top:1px dashed #000;margin:4px 0;"></div>
      <div style="text-align:center;">If you can read this, printing works.</div>
    </div>`;
    try {
      const r = await el.printReceipt(html, { silent: true, printBackground: true });
      setNotice(r.ok ? 'Test receipt sent to the printer.' : (r.error || 'Print failed.'));
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'Print failed.');
    }
  };

  const finish = async () => {
    if (saving) return;
    // Resuming past step 1 must not bypass the required-name check.
    if (!form.name.trim()) { setStep(1); setError('Restaurant name is required'); return; }
    setSaving(true);
    setError(null);
    try {
      // jsonb fields MUST be JSON strings (the old wizard sent plain text).
      // Skip any PUT whose prefill failed - writing defaults would wipe real
      // settings we never read.
      if (prefillOkRef.current.config) {
        await adminFetch('/admin/config', {
          method: 'PUT',
          body: JSON.stringify({
            name: form.name,
            phone: form.phone,
            address: form.address,
            map_url: form.map_url,
            support_phone: form.support_phone || form.phone,
            opening_hours: JSON.stringify({ hours: form.openingHours }),
            delivery_area: deliveryArea,
            payment_info: JSON.stringify({
              methods: form.paymentMethods.split(',').map((s) => s.trim()).filter(Boolean),
            }),
          }),
        });
      }
      await adminFetch('/admin/business-config', {
        method: 'PUT',
        body: JSON.stringify({ order_prefix: form.prefix, tax_label: form.tax_label }),
      });
      if (prefillOkRef.current.pos) {
        await adminFetch('/admin/pos/config', {
          method: 'PUT',
          body: JSON.stringify(pos),
        });
      }
      if (prefillOkRef.current.printer) {
        await adminFetch('/admin/printer/config', {
          method: 'PUT',
          body: JSON.stringify(printer),
        });
      }
      // Server-authoritative flag. Only the safe boolean + step string —
      // completed_steps []string is not coerced by the SQLite layer.
      await adminFetch('/admin/onboarding', {
        method: 'PUT',
        body: JSON.stringify({
          current_step: 'done',
          is_complete: true,
          data: JSON.stringify({ completed_at: new Date().toISOString() }),
        }),
      });
      onComplete();
      navigate('/pos');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save setup — please retry.');
      setSaving(false);
    }
  };

  const body = () => {
    switch (step) {
      case 0:
        return (
          <div className="text-center">
            <div className="w-16 h-16 rounded-2xl bg-brand-50 border border-brand-100 flex items-center justify-center mx-auto mb-6">
              <Store size={28} className="text-brand-600" />
            </div>
            <h1 className="font-heading font-extrabold text-3xl text-zinc-900">Welcome to OCP</h1>
            <p className="text-zinc-600 mt-3 max-w-sm mx-auto">
              Set up this till in about a minute. Everything you enter stays on this computer.
            </p>
            <div className="mt-8 space-y-3 text-left max-w-sm mx-auto">
              {['Your restaurant name and receipt details', 'How your register takes orders', 'How receipts print'].map((item) => (
                <div key={item} className="flex items-center gap-3 text-sm text-zinc-700">
                  <CheckCircle2 size={16} className="text-emerald-600 shrink-0" /> {item}
                </div>
              ))}
            </div>
          </div>
        );
      case 1:
        return (
          <div>
            <div className="flex items-center gap-3 mb-1">
              <Store size={20} className="text-brand-600" />
              <h2 className="font-heading font-bold text-2xl text-zinc-900">Business details</h2>
            </div>
            <p className="text-sm text-zinc-600">These appear on receipts and order confirmations.</p>
            <div className="mt-6 space-y-4">
              <div>
                <label htmlFor="ob-name" className="block text-sm font-medium text-zinc-700">Restaurant name *</label>
                <input id="ob-name" value={form.name} onChange={(e) => set('name', e.target.value)} placeholder="Your restaurant" className={inputCls} />
              </div>
              <div>
                <label htmlFor="ob-phone" className="block text-sm font-medium text-zinc-700">Phone</label>
                <input id="ob-phone" type="tel" value={form.phone} onChange={(e) => set('phone', e.target.value)} placeholder="Contact number" className={inputCls} />
              </div>
              <div>
                <label htmlFor="ob-addr" className="block text-sm font-medium text-zinc-700">Address</label>
                <input id="ob-addr" value={form.address} onChange={(e) => set('address', e.target.value)} placeholder="Shop address" className={inputCls} />
              </div>
              <div>
                <label htmlFor="ob-map" className="block text-sm font-medium text-zinc-700">Map link (optional)</label>
                <input id="ob-map" value={form.map_url} onChange={(e) => set('map_url', e.target.value)} placeholder="https://…" className={inputCls} />
              </div>
            </div>
          </div>
        );
      case 2:
        return (
          <div>
            <div className="flex items-center gap-3 mb-1">
              <Wallet size={20} className="text-brand-600" />
              <h2 className="font-heading font-bold text-2xl text-zinc-900">Money & receipts</h2>
            </div>
            <p className="text-sm text-zinc-600">Set the order prefix and tax line shown on receipts.</p>
            <div className="mt-6 space-y-4">
              <div className="rounded-xl border border-zinc-500 bg-zinc-50 p-4 flex items-center justify-between">
                <span className="text-sm font-medium text-zinc-700">Currency</span>
                <span className="font-bold text-zinc-900">{currency} (read-only)</span>
              </div>
              <div>
                <label htmlFor="ob-prefix" className="block text-sm font-medium text-zinc-700">Order number prefix</label>
                <input id="ob-prefix" value={form.prefix} onChange={(e) => set('prefix', e.target.value)} className={inputCls} />
              </div>
              <div>
                <label htmlFor="ob-tax" className="block text-sm font-medium text-zinc-700">Tax label</label>
                <input id="ob-tax" value={form.tax_label} onChange={(e) => set('tax_label', e.target.value)} className={inputCls} />
              </div>
              <div>
                <label htmlFor="ob-hours" className="block text-sm font-medium text-zinc-700">Opening hours</label>
                <input id="ob-hours" value={form.openingHours} onChange={(e) => set('openingHours', e.target.value)} placeholder="11:00 AM – 11:00 PM" className={inputCls} />
              </div>
              <div>
                <label htmlFor="ob-pay" className="block text-sm font-medium text-zinc-700">Payment methods (comma separated)</label>
                <input id="ob-pay" value={form.paymentMethods} onChange={(e) => set('paymentMethods', e.target.value)} placeholder="Cash, UPI" className={inputCls} />
              </div>
            </div>
          </div>
        );
      case 3:
        return (
          <div>
            <div className="flex items-center gap-3 mb-1">
              <ChefHat size={20} className="text-brand-600" />
              <h2 className="font-heading font-bold text-2xl text-zinc-900">Your register</h2>
            </div>
            <p className="text-sm text-zinc-600">Which order types do you use? You can change these later in POS Config.</p>
            <div className="mt-6 space-y-2">
              {(pos.order_types ?? []).map((ot, i) => (
                <label key={ot.key} className="flex items-center justify-between rounded-xl border border-zinc-500 p-3 cursor-pointer">
                  <span className="text-sm font-medium text-zinc-800">{ot.label}</span>
                  <input
                    type="checkbox"
                    checked={ot.active}
                    onChange={(e) => {
                      const nextTypes = [...pos.order_types];
                      nextTypes[i] = { ...ot, active: e.target.checked };
                      setPos({ ...pos, order_types: nextTypes });
                    }}
                    className="h-5 w-5 accent-brand-600"
                  />
                </label>
              ))}
            </div>
            <div className="mt-4 grid grid-cols-2 gap-3">
              <div>
                <label htmlFor="ob-container" className="block text-sm font-medium text-zinc-700">Container charge default</label>
                <input id="ob-container" type="number" min={0} value={pos.charges.container_default}
                  onChange={(e) => setPos({ ...pos, charges: { ...pos.charges, container_default: Number(e.target.value) || 0 } })}
                  className={inputCls} />
              </div>
              <div>
                <label htmlFor="ob-width2" className="block text-sm font-medium text-zinc-700">Bill width</label>
                <div className="mt-1.5 text-sm text-zinc-600 py-2.5">Set in the printer step →</div>
              </div>
            </div>
          </div>
        );
      case 4:
        return (
          <div>
            <div className="flex items-center gap-3 mb-1">
              <Printer size={20} className="text-brand-600" />
              <h2 className="font-heading font-bold text-2xl text-zinc-900">Printing</h2>
            </div>
            <p className="text-sm text-zinc-600">Desktop prints silently through this computer — no browser popups.</p>
            <div className="mt-6 space-y-4">
              <div>
                <span className="block text-sm font-medium text-zinc-700 mb-2">Printer type</span>
                <div className="space-y-2">
                  {PRINTER_TYPES.map((t) => (
                    <label key={t.value} className={`flex items-center gap-3 rounded-xl border p-3 cursor-pointer ${printer.printer_type === t.value ? 'border-brand-600 bg-brand-50' : 'border-zinc-500 bg-white'}`}>
                      <input type="radio" name="printer_type" checked={printer.printer_type === t.value}
                        onChange={() => setPrinter({ ...printer, printer_type: t.value })} className="h-4 w-4 accent-brand-600" />
                      <span>
                        <span className="block text-sm font-semibold text-zinc-800">{t.label}</span>
                        <span className="block text-xs text-zinc-600">{t.hint}</span>
                      </span>
                    </label>
                  ))}
                </div>
              </div>
              <div>
                <span className="block text-sm font-medium text-zinc-700 mb-2">Paper width</span>
                <div className="flex gap-3">
                  {([58, 80] as const).map((w) => (
                    <button key={w} type="button" onClick={() => setPrinter({ ...printer, paper_width: w })}
                      aria-pressed={printer.paper_width === w}
                      className={`px-5 py-2.5 rounded-xl border-2 text-sm font-semibold min-h-[44px] ${printer.paper_width === w ? 'border-brand-600 bg-brand-600 text-white' : 'border-zinc-500 bg-white text-zinc-700'}`}>
                      {w} mm
                    </button>
                  ))}
                </div>
              </div>
              <label className="flex items-center gap-3 rounded-xl border border-zinc-500 p-3 cursor-pointer">
                <input type="checkbox" checked={printer.auto_print}
                  onChange={(e) => setPrinter({ ...printer, auto_print: e.target.checked })} className="h-5 w-5 accent-brand-600" />
                <span className="text-sm font-medium text-zinc-800">Print receipts automatically</span>
              </label>
              <button type="button" onClick={printTestReceipt} className={btnSecondary}>
                <Printer size={14} /> Print test receipt
              </button>
            </div>
          </div>
        );
      case 5:
        return (
          <div>
            <div className="flex items-center gap-3 mb-1">
              <MessageCircle size={20} className="text-brand-600" />
              <h2 className="font-heading font-bold text-2xl text-zinc-900">WhatsApp (optional)</h2>
            </div>
            <p className="text-sm text-zinc-600">
              Connect a WhatsApp number to take orders and send updates from WhatsApp.
              You can skip this now and connect later from the WhatsApp manager.
            </p>
            <div className="mt-6 space-y-3">
              <button
                type="button"
                className={btnPrimary}
                onClick={() => {
                  const el = (window as unknown as { electron?: { openExternal?: (url: string) => void } }).electron;
                  if (el?.openExternal) el.openExternal('http://localhost:8080');
                  else window.open('http://localhost:8080', '_blank');
                }}
              >
                <MessageCircle size={16} /> Open WhatsApp manager
              </button>
              <p className="text-xs text-zinc-500">Scan the QR code in the manager to pair your number. If the WhatsApp gateway is running, it opens at localhost:8080.</p>
            </div>
          </div>
        );
      case 6:
        return (
          <div className="text-center">
            <div className="w-16 h-16 rounded-2xl bg-emerald-50 border border-emerald-100 flex items-center justify-center mx-auto mb-6">
              <CheckCircle2 size={28} className="text-emerald-600" />
            </div>
            <h1 className="font-heading font-extrabold text-3xl text-zinc-900">You’re all set</h1>
            <p className="text-zinc-600 mt-3 max-w-sm mx-auto">A demo menu is already loaded. Start taking orders at the till.</p>
            <div className="mt-6 space-y-2 text-left max-w-sm mx-auto text-sm text-zinc-700">
              <div className="rounded-xl border border-zinc-500 p-3 flex items-center gap-2"><Store size={16} className="text-brand-600" /> {form.name || 'Your restaurant'}</div>
              {form.phone && <div className="rounded-xl border border-zinc-500 p-3 flex items-center gap-2"><Phone size={16} className="text-brand-600" /> {form.phone}</div>}
              <div className="rounded-xl border border-zinc-500 p-3 flex items-center gap-2"><MapPin size={16} className="text-brand-600" /> {printer.paper_width} mm receipts · {PRINTER_TYPES.find((t) => t.value === printer.printer_type)?.label}</div>
            </div>
            <button type="button" onClick={finish} disabled={saving} className={`${btnPrimary} mt-8`}>
              <ShieldCheck size={16} /> {saving ? 'Saving…' : 'Start selling'}
              {!saving && <ArrowRight size={16} />}
            </button>
          </div>
        );
    }
  };

  return (
    <div className="fixed inset-0 z-[100] bg-white overflow-y-auto" role="dialog" aria-modal="true" aria-label="Desktop first-run setup">
      <div className="min-h-screen flex flex-col">
        <div className="border-b border-zinc-200 bg-white sticky top-0 z-10">
          <div className="max-w-2xl mx-auto px-5 py-4 flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-xl bg-brand-600 flex items-center justify-center text-white font-bold text-sm">O</div>
              <span className="font-heading font-bold text-zinc-900">OCP Setup</span>
            </div>
            <span className="text-xs text-zinc-600">Step {step + 1} of {STEPS.length}</span>
          </div>
          <div className="h-0.5 bg-zinc-100">
            <div className="h-full bg-brand-600 transition-all duration-500" style={{ width: `${((step + 1) / STEPS.length) * 100}%` }} />
          </div>
        </div>

        <div className="flex-1 flex items-center justify-center px-5 py-12">
          <div className="w-full max-w-lg">
            {error && (
              <div role="alert" className="mb-5 rounded-xl border border-red-300 bg-red-50 p-3 text-sm text-red-800 flex items-start gap-2">
                <AlertCircle size={16} className="mt-0.5 shrink-0" />
                <span>{error}</span>
              </div>
            )}
            {notice && (
              <div role="status" className="mb-5 rounded-xl border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-800 flex items-start gap-2">
                <CheckCircle2 size={16} className="mt-0.5 shrink-0" />
                <span>{notice}</span>
              </div>
            )}
            {!loaded && step > 0 ? (
              <div className="text-center text-sm text-zinc-600">Loading existing settings…</div>
            ) : body()}
          </div>
        </div>

        {step < STEPS.length - 1 && (
          <div className="border-t border-zinc-200 bg-white sticky bottom-0">
            <div className="max-w-2xl mx-auto px-5 py-4 flex items-center justify-between">
              {step > 0 ? (
                <button type="button" onClick={prev} className={btnSecondary}><ArrowLeft size={14} /> Back</button>
              ) : (
                <span />
              )}
              <button type="button" onClick={next} className={btnPrimary}>
                {step === 0 ? 'Get Started' : 'Continue'} <ArrowRight size={14} />
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
