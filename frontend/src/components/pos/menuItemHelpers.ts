import type { PosMenuItem } from '../../services/posService';

const SIZES = ['regular', 'medium', 'large'] as const;

export function sizesOf(item: PosMenuItem): string[] {
  const bs = item.price_by_size ?? {};
  const offered = SIZES.filter((s) => typeof bs[s] === 'number' && (bs[s] as number) > 0);
  return offered.length > 0 ? [...offered] : ['regular'];
}

export function unitRupees(item: PosMenuItem, size: string): number {
  const v = (item.price_by_size ?? {})[size];
  return typeof v === 'number' && v > 0 ? v : item.price;
}

export function hasCustomize(item: PosMenuItem, crustCount: number): boolean {
  return sizesOf(item).length > 1 || (!item.no_crust && crustCount > 0);
}

/** True when no customization sheet is needed and a tap can add directly. */
export function isSimple(item: PosMenuItem): boolean {
  return sizesOf(item).length <= 1 && item.no_crust === true;
}
