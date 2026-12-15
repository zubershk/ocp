// Shared keyboard-chord state so the global "g then key" navigation handler
// (AdminPalette) and page-level single-key shortcuts (Admin board) never both
// fire for the same keystroke.
let pendingG = false;

export function setPendingG(value: boolean): void {
  pendingG = value;
}

export function isPendingG(): boolean {
  return pendingG;
}
