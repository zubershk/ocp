// Build a SELF-CONTAINED printable document. The print window has no access
// to the app's stylesheets, so emit a full document with embedded print CSS.
// Only the `.print-receipt` markup is included (no buttons/inputs/controls).

const PRINT_CSS = `
  @page { margin: 8mm; }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: #fff; color: #000; }
  body { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; line-height: 1.45; }
  .print-receipt { width: 100%; max-width: 80mm; margin: 0 auto; padding: 8px; }
  .print-receipt, .print-receipt * { border-color: #000 !important; color: #000 !important; background: transparent !important; box-shadow: none !important; }
  .print-receipt img { max-width: 100%; }
  button, input, select, textarea, [role="button"], .no-print { display: none !important; }
  @media print { .no-print { display: none !important; } }
`;

export function extractReceiptHtml(root: ParentNode | null | undefined): string {
  if (!root) return '';
  // Prefer the printable receipt; fall back to a body, then to the given root.
  const el =
    root.querySelector('.print-receipt') ??
    (typeof (root as Document).body !== 'undefined' ? (root as Document).body : null) ??
    (root instanceof Element ? root : null);
  if (!el) return '';
  // Strip interactive controls from a clone; never send raw form fields.
  const clone = el.cloneNode(true) as HTMLElement;
  clone.querySelectorAll('button, input, select, textarea, [role="button"]').forEach((n) => n.remove());
  return clone.outerHTML;
}

export function wrapPrintDocument(innerHtml: string, title = 'Receipt'): string {
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    '<title>' + escapeHtml(title) + '</title>' +
    '<style>' + PRINT_CSS + '</style></head><body>' +
    innerHtml +
    '</body></html>'
  );
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] ?? c));
}
