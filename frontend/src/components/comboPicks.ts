export interface ComboPick {
  name: string;
  size?: string;
  quantity: number;
}

/** Normalises the two shapes the API uses for a combo breakdown. */
export function toComboPicks(
  raw: { name?: string; size?: string; quantity?: number }[] | undefined | null,
): ComboPick[] {
  if (!raw) return [];
  return raw
    .filter((p) => (p.quantity ?? 0) > 0)
    .map((p) => ({ name: p.name ?? '', size: p.size ?? '', quantity: p.quantity ?? 0 }));
}
