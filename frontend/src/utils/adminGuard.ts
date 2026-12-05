/**
 * Shared admin list-save guard.
 *
 * Admin pages that save a whole list back to the server (banners, offers,
 * combos, coupons, family packs) must never issue that PUT unless the list was
 * loaded successfully — otherwise an empty/stale list would wipe server data.
 *
 * `guardAdminSave` returns null when the list isn't ready, so callers can show
 * an EmptyState / error instead of saving. Otherwise it runs the save.
 */
export function guardAdminSave<T>(
  listReady: boolean,
  listName: string,
  save: () => T | Promise<T>,
): T | Promise<T> | null {
  if (!listReady) {
    console.warn(
      `[adminGuard] save blocked: ${listName} list not loaded — refusing PUT to avoid wiping server data`,
    );
    return null;
  }
  return save();
}

/**
 * Read-only guard: returns whether a mutation against `listName` is currently
 * allowed. Use to disable Save/Add/Delete buttons until the list loads.
 */
export function isAdminSaveAllowed(listReady: boolean): boolean {
  return Boolean(listReady);
}
