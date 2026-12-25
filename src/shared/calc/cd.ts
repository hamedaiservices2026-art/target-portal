/** Commercial Director submit check and final fit (handover section 5, step C). */
import { fitAndRound } from './fit';
import { largestRemainder } from '../rounding';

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
  /** Months for the split of each Head's category totals into packs (default: avgMonths). */
  packMonths?: string[];
  /**
   * The category totals typed on the category table: dept -> channel -> category -> cases. They stay as typed
   * when packs change in the table by pack (the difference shows as a variance) and the pack split keeps them.
   */
  catT?: Record<string, Record<string, Record<string, number>>>;
  /**
   * A category total typed on the category table (e.g. Total CSD): it stays as typed when a sub row (CAN, SSNR…)
   * is changed by hand, and the table shows the cases left to reach it.
   */
  catFix?: Record<string, number>;
  /** PAGO on the comparison columns: the sales (default), the forecast closing, or last month's target. */
  pagoSrc?: 'sales' | 'fc' | 'target';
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


/**
 * Cases the Admin added to (or took from) a department after the CD's split (Change cases): the CD's work
 * follows the department target, so the company New Target, the Admin's check and the approval template
 * count them. Each department's change of a pack goes over its channels by their cases of the pack (else
 * their whole cases, else the first channel). The work is returned unchanged when it already matches.
 */
export function cdFollowDept(work: CdWork, dept: Record<string, Record<string, number>> | null): CdWork {
  if (!dept || Object.keys(work.dm ?? {}).length === 0) return work;
  if (usesColJ(work)) {
    // Older cycles (column J): the department target is a fit, so only the company New Target follows it.
    const sums: Record<string, number> = Object.fromEntries(Object.keys(work.nt).map((p) => [p, 0]));
    for (const g of Object.values(dept)) for (const [p, n] of Object.entries(g ?? {})) sums[p] = (sums[p] ?? 0) + n;
    if (Object.keys(sums).every((p) => sums[p] === (work.nt[p] ?? 0))) return work;
    return { ...work, nt: sums, splitNt: { ...sums } };
  }
  let dm: CdWork['dm'] | null = null;
  for (const [d, want] of Object.entries(dept)) {
    const chans = work.dm[d] ?? {};
    const names = Object.keys(chans);
    const packs = new Set([...Object.keys(want ?? {}), ...names.flatMap((c) => Object.keys(chans[c] ?? {}))]);
    for (const p of packs) {
      const have = names.reduce((s, c) => s + (chans[c]?.[p] ?? 0), 0);
      const delta = Math.round((want?.[p] ?? 0) - have);
      if (!delta) continue;
      dm ??= JSON.parse(JSON.stringify(work.dm)) as CdWork['dm'];
      const g = (dm[d] ??= {});
      const list = names.length ? names : ['_'];
      const byPack = list.map((c) => Math.max(0, g[c]?.[p] ?? 0));
      const tots = list.map((c) => Object.values(g[c] ?? {}).reduce((a, b) => a + Math.max(0, b), 0));
      const w = delta < 0 || byPack.some((x) => x > 0) ? byPack : tots.some((x) => x > 0) ? tots : list.map((_c, i) => (i === 0 ? 1 : 0));
      const n = delta < 0 ? Math.min(-delta, byPack.reduce((a, b) => a + b, 0)) : delta;
      if (n <= 0) continue;
      const share = w.some((x) => x > 0) ? largestRemainder(list.map((c, i) => ({ key: c, value: w[i]! })), n) : { [list[0]!]: n };
      for (const c of list) {
        const x = share[c] ?? 0;
        if (!x) continue;
        const t = (g[c] ??= {});
        t[p] = Math.max(0, (t[p] ?? 0) + (delta < 0 ? -x : x));
      }
    }
  }
  if (!dm) return work;
  const nt: Record<string, number> = Object.fromEntries(Object.keys(work.nt).map((p) => [p, 0]));
  for (const ch of Object.values(dm)) for (const g of Object.values(ch)) for (const [p, n] of Object.entries(g)) nt[p] = (nt[p] ?? 0) + n;
  return { ...work, dm, nt, splitNt: { ...nt } };
}
