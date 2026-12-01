/** Commercial Director submit check and final fit (handover section 5, step C). */
import { fitAndRound } from './fit';

export type PackCat = Map<string, string>;

/** The CD work saved with the cycle. */
export type CdWork = {
  /** New Target per pack (GM Adjustment). */
  nt: Record<string, number>;
  /** New Target approved (required before the split). */
  ntOk: boolean;
  /** Target by department: dept -> channel -> pack -> cases. */
  dm: Record<string, Record<string, Record<string, number>>>;
  /** The New Target the split was made from (stale when it differs). */
  splitNt: Record<string, number>;
  /** How each pack's default split was weighted. */
  basis: Record<string, string>;
  /** Column I overrides: dept -> category -> cases. */
  gm: Record<string, Record<string, number>>;
  /** Column J (final department total): dept -> category -> cases. Empty = the split itself is final. */
  colJ: Record<string, Record<string, number>>;
  /** Months the Commercial Director picked for the average sales (default: the cycle's months). */
  avgMonths?: string[];
  /**
   * The category totals typed on the category table: dept -> channel -> category -> cases. They stay as typed
   * when packs change in the table by pack (the difference shows as a variance) and the pack split keeps them.
   */
  catT?: Record<string, Record<string, Record<string, number>>>;
  /** Sales contribution: (average sales + PAGO) ÷ 2 (default), or the average sales only. */
  method?: 'mix' | 'avg' | 'sum';
};

/** Column J is in use when any department has a value in it (older cycles). */
function usesColJ(work: CdWork): boolean {
  return Object.values(work.colJ ?? {}).some((g) => Object.keys(g ?? {}).length > 0);
}

/**
 * The CD may change the split freely: once the New Target is approved and a
 * split exists, each pack's New Target is the sum of its department cells.
 */
export function cdReconcile(work: CdWork): CdWork {
  if (!work.ntOk || usesColJ(work) || Object.keys(work.dm).length === 0) return work;
  const nt: Record<string, number> = {};
  for (const p of Object.keys(work.nt)) nt[p] = 0;
  for (const ch of Object.values(work.dm)) for (const g of Object.values(ch)) for (const [p, n] of Object.entries(g)) nt[p] = (nt[p] ?? 0) + n;
  return { ...work, nt, splitNt: { ...nt } };
}

/**
 * Submit check (section 5): New Target approved; split exists and is not
 * stale; every pack of Tab 2 adds up to its New Target; column J per category
 * = the category's New Target (only when column J is used). Returns the reasons it fails (empty = ok).
 */
export function cdSubmitProblems(work: CdWork, cats: PackCat, depts: string[]): string[] {
  const out: string[] = [];
  if (!work.ntOk) out.push('the New Target is not approved');
  const packs = Object.keys(work.nt);
  const unknown = packs.filter((p) => !cats.has(p));
  if (unknown.length) out.push(`packs not in the pack master: ${unknown.slice(0, 10).join(', ')}`);
  if (Object.keys(work.dm).length === 0) out.push('there is no split by department');
  else if (packs.some((p) => (work.splitNt[p] ?? 0) !== work.nt[p]) || Object.keys(work.splitNt).some((p) => !(p in work.nt))) {
    out.push('the split is stale: the New Target changed after it was made');
  }
  let badPacks = 0;
  for (const p of packs) {
    let s = 0;
    for (const d of Object.keys(work.dm)) for (const ch of Object.values(work.dm[d]!)) s += ch[p] ?? 0;
    if (s !== work.nt[p]) badPacks++;
  }
  if (badPacks) out.push(`${badPacks} packs in Target by department don't add up`);
  if (!usesColJ(work)) return out;
  for (const cat of new Set(packs.map((p) => cats.get(p)).filter((c): c is string => !!c))) {
    const want = packs.filter((p) => cats.get(p) === cat).reduce((s, p) => s + work.nt[p]!, 0);
    const got = depts.reduce((s, d) => s + (work.colJ[d]?.[cat] ?? 0), 0);
    if (want !== got) out.push(`column J of ${cat} adds up to ${got}, not the New Target ${want}`);
  }
  return out;
}

/**
 * The final department x pack target: per category, rows = New Target per
 * pack and columns = column J per department, fitted from Tab 2 by iterative
 * proportional fitting (80 iterations) and rounded to whole cases.
 */
export function cdFinal(work: CdWork, cats: PackCat, depts: string[]): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = Object.fromEntries(depts.map((d) => [d, {}]));
  const packs = Object.keys(work.nt);
  if (!usesColJ(work)) {
    // The department split by pack is final: each department gets the sum of its channels.
    for (const d of depts) for (const p of packs) out[d]![p] = Object.values(work.dm[d] ?? {}).reduce((s, ch) => s + (ch[p] ?? 0), 0);
    return out;
  }
  for (const cat of new Set(packs.map((p) => cats.get(p)!))) {
    const rows = packs.filter((p) => cats.get(p) === cat).sort();
    const seed = rows.map((p) => depts.map((d) => Object.values(work.dm[d] ?? {}).reduce((s, ch) => s + (ch[p] ?? 0), 0)));
    const fitted = fitAndRound(seed, rows.map((p) => work.nt[p]!), depts.map((d) => work.colJ[d]?.[cat] ?? 0));
    rows.forEach((p, i) => depts.forEach((d, j) => { out[d]![p] = fitted[i]![j]!; }));
  }
  return out;
}

