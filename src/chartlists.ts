// Per-chart indicator lists. Saves from before charts had their own lists kept
// one list that every chart showed; on first load each chart keeps a copy of it
// (with its own keys, so editing or removing one touches only that chart).

interface Keyed {
  key: string;
}

/** Lists by slot: the active slot keeps the original objects, others get copies. */
export function splitIndicators<T extends Keyed>(shared: T[], slots: number, active: number, newKey: () => string): T[][] {
  return Array.from({ length: Math.max(1, slots) }, (_, slot) =>
    slot === active ? shared : shared.map((ind) => ({ ...structuredClone(ind), key: newKey() })),
  );
}
