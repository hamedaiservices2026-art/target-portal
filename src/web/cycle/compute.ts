// Browser side of the cycle calculations (handover sections 5-6): the
// starting New Target, the CD's default department split, share of mix, and
// the cascade to routes. Pure functions over the data the cycle screens load;
// the rules themselves are in src/shared/calc.
import type { OrgDto } from '../../worker/services/cycleData';
import { averageSales } from '../../shared/calc/averages';
import { cascade, reconcile, type CascadeNode, type CascadeResult } from '../../shared/calc/cascade';
import { brandFamily, canonSub as canonSubOf, categoryByName, cdSubtotals, packKey, subCategoryByName, type Category, CATEGORIES } from '../../shared/calc/packs';
import { approvalLines, orderPacks } from '../../shared/calc/packOrder';
import { addMonths, pago as pagoOf, yago as yagoOf, type Month } from '../../shared/calc/periods';
import { channelSplit, departmentSplit, splitByWeights } from '../../shared/calc/splits';
import type { RouteMonthData } from './parsers';
import { largestRemainder } from '../../shared/rounding';

export type Org = OrgDto;
export type ChannelHist = Record<Month, Record<string, Record<string, number>>>;
export type Grid = Record<string, number>;

export const NO_CHANNEL = '_';

/** Pack -> category from the pack master. */
export function catMap(org: Org): Map<string, Category> {
  return new Map(org.packs.map((p) => [p.code, p.grp as Category]));
}

/** Pack -> sub category (SSNR, MSPET, PMIX, Water, LIT, LRB_Other): the pack master's, else by name. */
export { canonSub } from '../../shared/calc/packs';
export function subMap(packs: { code: string; grp: string; sub?: string | null }[]): (pack: string) => string {
  const m = new Map(packs.map((p) => [p.code, p.sub ? canonSubOf(p.sub) : subCategoryByName(p.code, p.grp as Category)]));
  return (pack) => m.get(pack) ?? subCategoryByName(pack);
}

/** Company sales of one month by pack. */
export function companyMonth(sales: RouteMonthData, m: Month): Grid {
  const out: Grid = {};
  for (const g of Object.values(sales[m] ?? {})) for (const [p, n] of Object.entries(g)) add(out, p, n);
  return out;
}

/**
 * Every pack sold in the months given (company sales) is kept in the target with 0 when it has no target,
 * so the tables list it and no sales go missing. Only packs of the pack master (known) are added.
 */
export function withSalesPacks(nt: Grid, sales: RouteMonthData, months: Month[], known: (p: string) => boolean): Grid {
  const out = { ...nt };
  for (const m of months) for (const [p, n] of Object.entries(companyMonth(sales, m))) if (n && !(p in out) && known(p)) out[p] = 0;
  return out;
}

export type RouteInfo = { deptId: number; nodeId: number; channel: string };

/**
 * Route -> department, node and channel. The channel is the department's
 * channel whose name matches the route's delivery system; a Head with one
 * channel puts every route in it; otherwise the unassigned remainder '_'.
 */
export function routeIndex(org: Org): Map<string, RouteInfo> {
  const chans = new Map(org.depts.map((d) => [d.id, d.channels.map((c) => c.channel)]));
  const out = new Map<string, RouteInfo>();
  for (const l of org.leaves) {
    const list = chans.get(l.deptId) ?? [];
    const match = list.find((c) => c.toLowerCase() === l.deliverySystem.trim().toLowerCase());
    out.set(l.routeCode, { deptId: l.deptId, nodeId: l.nodeId, channel: match ?? (list.length === 1 ? list[0]! : NO_CHANNEL) });
  }
  return out;
}

/**
 * Route -> "dept\u0000channel" for sales views. Like routeIndex, but a route whose
 * delivery system names none of its department's channels exactly ("Presell- MT"
 * in a department with MT, MT SSV and MT Bulk) goes to the channel whose words
 * all appear in it (MT). Routes that still match none keep NO_CHANNEL.
 */
export function salesChannelKey(org: Org): (route: string) => string | null {
  const idx = routeIndex(org);
  const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const chans = new Map(org.depts.map((d) => [d.id, d.channels.map((c) => ({ c: c.channel, w: words(c.channel) }))]));
  const ds = new Map(org.leaves.map((l) => [l.routeCode, l.deliverySystem]));
  return (route) => {
    const i = idx.get(route);
    if (!i) return null;
    if (i.channel !== NO_CHANNEL) return `${i.deptId}\u0000${i.channel}`;
    const have = new Set(words(ds.get(route) ?? ''));
    const fit = (chans.get(i.deptId) ?? []).filter((x) => x.w.length > 0 && x.w.every((w) => have.has(w))).sort((a, b) => b.w.length - a.w.length)[0];
    return `${i.deptId}\u0000${fit ? fit.c : NO_CHANNEL}`;
  };
}

export function channelsOf(org: Org, deptId: number): string[] {
  const d = org.depts.find((x) => x.id === deptId);
  return d && d.channels.length ? d.channels.map((c) => c.channel) : [NO_CHANNEL];
}

const add = (g: Grid, k: string, n: number) => { g[k] = (g[k] ?? 0) + n; };

/** month -> key -> pack -> cases, summing the routes of each key (department, channel, node...). */
export function groupSales(sales: RouteMonthData, keyOf: (route: string) => string | null): Record<Month, Record<string, Grid>> {
  const out: Record<Month, Record<string, Grid>> = {};
  for (const [m, routes] of Object.entries(sales)) {
    const mo = (out[m] = {} as Record<string, Grid>);
    for (const [r, g] of Object.entries(routes)) {
      const k = keyOf(r);
      if (k === null) continue;
      const t = (mo[k] ??= {});
      for (const [p, n] of Object.entries(g)) add(t, p, n);
    }
  }
  return out;
}

/** Average over months of one key and pack, skipping months with no value (Excel AVERAGE). */
/** Total sales of the months (Sum Sales). */
export function sumOf(byMonth: Record<Month, Record<string, Grid>>, key: string, pack: string, months: Month[]): number {
  let t = 0;
  for (const m of new Set(months)) { const v = byMonth[m]?.[key]?.[pack]; if (v !== undefined && Number.isFinite(v)) t += v; }
  return t;
}

export function avgOf(byMonth: Record<Month, Record<string, Grid>>, key: string, pack: string, months: Month[]): number {
  const series: Record<Month, number | undefined> = {};
  for (const m of months) {
    const g = byMonth[m]?.[key];
    if (g && pack in g) series[m] = g[pack];
  }
  return averageSales(series, months).avg;
}

export function sumCat(g: Grid | undefined, cats: Map<string, Category>, cat: Category): number {
  if (!g) return 0;
  let s = 0;
  for (const [p, n] of Object.entries(g)) if (cats.get(p) === cat) s += n;
  return s;
}

export function total(g: Grid | undefined): number {
  return g ? Object.values(g).reduce((a, b) => a + b, 0) : 0;
}

// ---------- starting New Target (section 5, Tab 1) ----------

export type NtSource = 'uploaded' | 'fy_target' | 'aop_ratio' | 'pago_target' | 'avg_sales' | 'none';

export type NtSources = {
  newTarget: { mode: 'pack' | 'dept'; byPack: Grid; byChannel?: Record<string, Grid> } | null;
  fyTarget: Record<Month, Grid>;
  aop: Record<Month, Record<string, { cases: number; nr: number | null }>>;
  deptChannel: ChannelHist;
  prevTargets: RouteMonthData;
  sales: RouteMonthData;
};

function sumChannels(h: Record<string, Grid> | undefined): Grid {
  const out: Grid = {};
  for (const g of Object.values(h ?? {})) for (const [p, n] of Object.entries(g)) add(out, p, n);
  return out;
}

function sumRoutes(h: Record<string, Grid> | undefined): Grid {
  return sumChannels(h);
}

/** The target of a past month for the company: department & channel file, else the previous route targets. */
export function companyTarget(src: Pick<NtSources, 'deptChannel' | 'prevTargets' | 'fyTarget'>, m: Month): Grid {
  if (src.deptChannel[m] && Object.keys(src.deptChannel[m]!).length) return sumChannels(src.deptChannel[m]);
  if (src.prevTargets[m]) return sumRoutes(src.prevTargets[m]);
  return { ...(src.fyTarget[m] ?? {}) };
}

/**
 * Starting value of New Target, first source found wins (section 5):
 * 1 uploaded new target for the month; 2 full-year Target for the month;
 * 3 AOP for the month x (last month's target / last month's AOP) per category;
 * 4 PAGO target; 5 average sales of the last 3 months.
 */
export function startNewTarget(period: Month, src: NtSources, cats: Map<string, Category>): { nt: Grid; source: NtSource } {
  const round = (g: Grid) => Object.fromEntries(Object.entries(g).map(([k, v]) => [k, Math.max(0, Math.round(v))]));
  if (src.newTarget && Object.keys(src.newTarget.byPack).length) return { nt: round(src.newTarget.byPack), source: 'uploaded' };
  if (src.fyTarget[period] && Object.keys(src.fyTarget[period]!).length) return { nt: round(src.fyTarget[period]!), source: 'fy_target' };
  const prev = pagoOf(period);
  const aopNow = src.aop[period];
  const aopPrev = src.aop[prev];
  const tPrev = companyTarget(src, prev);
  if (aopNow && aopPrev && Object.keys(tPrev).length) {
    const ratio: Partial<Record<Category, number>> = {};
    for (const c of CATEGORIES) {
      const a = Object.entries(aopPrev).reduce((s, [p, v]) => s + (cats.get(p) === c ? v.cases : 0), 0);
      const tg = sumCat(tPrev, cats, c);
      ratio[c] = a > 0 ? tg / a : 1;
    }
    const nt: Grid = {};
    for (const [p, v] of Object.entries(aopNow)) nt[p] = v.cases * (ratio[cats.get(p) ?? 'LRB-Others'] ?? 1);
    return { nt: round(nt), source: 'aop_ratio' };
  }
  if (Object.keys(tPrev).length) return { nt: round(tPrev), source: 'pago_target' };
  const months = [addMonths(period, -3), addMonths(period, -2), addMonths(period, -1)];
  const company = groupSales(src.sales, () => 'all');
  const packs = new Set(months.flatMap((m) => Object.keys(company[m]?.all ?? {})));
  const nt: Grid = {};
  for (const p of packs) nt[p] = avgOf(company, 'all', p, months);
  return { nt: round(nt), source: Object.keys(nt).length ? 'avg_sales' : 'none' };
}

// ---------- CD Tab 2: default department & channel split ----------

export type DeptSplitResult = { dm: Record<string, Record<string, Grid>>; basis: Record<string, string> };

/**
 * Step A (pack -> departments by (3-month avg + PAGO sales) / 2 with
 * fallbacks) and step B (department -> channels by the PAGO department &
 * channel target), or the admin's "by pack & department" upload when there
 * is one (rescaled when the CD changed the pack's New Target).
 */
export function defaultDeptSplit(args: {
  period: Month; nt: Grid; org: Org; sales: RouteMonthData; avgMonths: Month[]; deptChannel: ChannelHist; uploadedByChannel?: Record<string, Grid> | null;
  /** Split by the average previous department & channel targets of the months (when uploaded), before the sales. */
  byPrevTarget?: boolean;
  /**
   * PAGO sales by Head and channel (key "deptId\u0000channel", with the people assigned to a channel).
   * A channel with no previous target in a category but with sales of it (MT SSV, MT Bulk in Water)
   * makes the Head's cases of that category split by these sales.
   */
  chanSales?: Record<string, Grid>;
  /** Sales contribution: (average sales + PAGO) ÷ 2 (default), or the average sales only (PAGO left out). */
  method?: 'mix' | 'avg' | 'sum';
  /**
   * The sales contribution of the Head with MT, MT SSV and MT Bulk by channel (key "deptId\u0000channel"),
   * read from the sales file's customer segment, with the same method as the split. When given, that Head's
   * cases split between its channels by it (the pack's sales, else the category's), not by previous targets.
   */
  segContrib?: Record<string, Grid>;
}): DeptSplitResult {
  const { period, nt, org, sales, avgMonths, deptChannel } = args;
  const prevMonths = args.byPrevTarget ? prevTargetMonths(deptChannel, avgMonths) : [];
  const prevChan = (c: string, p: string) => (prevMonths.length ? prevMonths.reduce((s2, m) => s2 + (deptChannel[m]?.[c]?.[p] ?? 0), 0) / prevMonths.length : 0);
  const cats = catMap(org);
  const idx = routeIndex(org);
  const depts = org.depts.map((d) => String(d.id));
  const pm = pagoOf(period);
  const byDept = groupSales(sales, (r) => { const i = idx.get(r); return i ? String(i.deptId) : null; });
  const chanToDept = new Map<string, string>();
  for (const d of org.depts) for (const c of d.channels) chanToDept.set(c.channel, String(d.id));
  const pagoHist = deptChannel[pm] ?? {};
  const pagoDeptTarget: Record<string, Grid> = {};
  for (const [ch, g] of Object.entries(pagoHist)) {
    const d = chanToDept.get(ch);
    if (!d) continue;
    const t = (pagoDeptTarget[d] ??= {});
    for (const [p, n] of Object.entries(g)) add(t, p, n);
  }
  const uploaded = args.uploadedByChannel ?? null;
  const upDept: Record<string, Grid> = {};
  if (uploaded) {
    for (const [ch, g] of Object.entries(uploaded)) {
      const d = chanToDept.get(ch);
      if (!d) continue;
      const t = (upDept[d] ??= {});
      for (const [p, n] of Object.entries(g)) add(t, p, n);
    }
  }
  const dm: DeptSplitResult['dm'] = Object.fromEntries(depts.map((d) => [d, {}]));
  const basis: Record<string, string> = {};
  const cs = (d: string, c: string) => args.chanSales?.[`${d}\u0000${c}`];
  /**
   * A Head's channel with no history in the category (MT SSV, MT Bulk in Water): the Head's cases of the
   * category split by the channels' sales of it when every channel sells it, else by the channels' shares
   * of the whole history (as in CSD). Null when every channel has history in the category.
   */
  const bySales = (d: string, chans: string[], pack: string, cat: Category, histCat: (c: string) => number, histAll: (c: string) => number): Record<string, number> | null => {
    if (chans.length < 2 || chans[0] === NO_CHANNEL) return null;
    if (!chans.some((c) => histCat(c) <= 0 && histAll(c) > 0) && !chans.some((c) => histCat(c) <= 0 && sumCat(cs(d, c), cats, cat) > 0)) return null;
    if (chans.every((c) => sumCat(cs(d, c), cats, cat) > 0)) {
      const pw = Object.fromEntries(chans.map((c) => [c, cs(d, c)?.[pack] ?? 0]));
      return chans.every((c) => (pw[c] ?? 0) > 0) ? pw : Object.fromEntries(chans.map((c) => [c, sumCat(cs(d, c), cats, cat)]));
    }
    const aw = Object.fromEntries(chans.map((c) => [c, histAll(c)]));
    return Object.values(aw).some((v) => v > 0) ? aw : null;
  };
  // The segmented Head's channels: their sales contribution of the pack, else of the category.
  const segW = (d: string, chans: string[], pack: string, cat: Category): Record<string, number> | null => {
    if (!args.segContrib || chans.length < 2) return null;
    const g = (c: string) => args.segContrib![`${d}\u0000${c}`];
    if (!chans.some((c) => g(c) !== undefined)) return null;
    const pw = Object.fromEntries(chans.map((c) => [c, Math.max(0, g(c)?.[pack] ?? 0)]));
    if (Object.values(pw).some((v) => v > 0)) return pw;
    const cw = Object.fromEntries(chans.map((c) => [c, Math.max(0, sumCat(g(c), cats, cat))]));
    return Object.values(cw).some((v) => v > 0) ? cw : null;
  };
  const prevCat = (c: string, cat: Category) => (prevMonths.length ? prevMonths.reduce((s2, m) => s2 + sumCat(deptChannel[m]?.[c], cats, cat), 0) / prevMonths.length : 0);
  const prevAll = (c: string) => (prevMonths.length ? prevMonths.reduce((s2, m) => s2 + total(deptChannel[m]?.[c]), 0) / prevMonths.length : 0);
  for (const [pack, target] of Object.entries(nt)) {
    const cat = cats.get(pack) ?? 'LRB-Others';
    const w = (f: (d: string) => number) => Object.fromEntries(depts.map((d) => [d, f(d)]));
    // The previous targets by department & channel (average of the months picked) set the shares.
    if (prevMonths.length) {
      const chansOf = (d: string) => channelsOf(org, Number(d));
      const dw = w((d) => chansOf(d).reduce((s2, c) => s2 + prevChan(c, pack), 0));
      if (depts.some((d) => (dw[d] ?? 0) > 0)) {
        const alloc = splitByWeights(target, depts, dw);
        for (const d of depts) {
          const chans = chansOf(d);
          const amount = alloc[d] ?? 0;
          const cw = bySales(d, chans, pack, cat, (c) => prevCat(c, cat), prevAll) ?? Object.fromEntries(chans.map((c) => [c, prevChan(c, pack)]));
          const byChan = chans[0] === NO_CHANNEL ? { [NO_CHANNEL]: amount }
            : chans.some((c) => (cw[c] ?? 0) > 0) ? splitByWeights(amount, chans, cw) : { [chans[0]!]: amount };
          for (const [c, n] of Object.entries(byChan)) (dm[d]![c] ??= {})[pack] = n;
        }
        basis[pack] = 'prev_target';
        continue;
      }
    }
    // Sum Sales: the total of the months for both parts, so (sum + sum) ÷ 2 = the sum.
    const base = args.method === 'sum' ? sumOf : avgOf;
    const catAvg = (d: string) => {
      let s = 0;
      for (const p of Object.keys(nt)) if (cats.get(p) === cat) s += base(byDept, d, p, avgMonths);
      return s;
    };
    const split = departmentSplit({
      newTarget: target, depts,
      packAvg3: w((d) => base(byDept, d, pack, avgMonths)),
      // Average sales only: PAGO counts as the average, so (avg + avg) ÷ 2 = the average (the same with Sum Sales).
      packPago: args.method === 'avg' || args.method === 'sum' ? w((d) => base(byDept, d, pack, avgMonths)) : w((d) => byDept[pm]?.[d]?.[pack] ?? 0),
      catAvg3: w(catAvg),
      catPago: args.method === 'avg' || args.method === 'sum' ? w(catAvg) : w((d) => sumCat(byDept[pm]?.[d], cats, cat)),
      pagoTarget: w((d) => pagoDeptTarget[d]?.[pack] ?? 0),
      uploaded: uploaded && Object.keys(upDept).length ? w((d) => upDept[d]?.[pack] ?? 0) : undefined,
    });
    basis[pack] = split.basis;
    for (const d of depts) {
      const chans = channelsOf(org, Number(d));
      const amount = split.alloc[d] ?? 0;
      let alloc: Grid;
      const upW = split.basis.startsWith('uploaded') ? bySales(d, chans, pack, cat, (c) => sumCat(uploaded?.[c], cats, cat), (c) => total(uploaded?.[c])) : null;
      const histW = segW(d, chans, pack, cat) ?? bySales(d, chans, pack, cat, (c) => sumCat(pagoHist[c], cats, cat), (c) => total(pagoHist[c]));
      if (split.basis.startsWith('uploaded') && chans[0] !== NO_CHANNEL) {
        alloc = splitByWeights(amount, chans, upW ?? Object.fromEntries(chans.map((c) => [c, uploaded?.[c]?.[pack] ?? 0])));
      } else if (chans[0] === NO_CHANNEL) {
        alloc = { [NO_CHANNEL]: amount };
      } else if (amount > 0 && histW) {
        alloc = splitByWeights(amount, chans, histW);
      } else {
        alloc = channelSplit({
          total: amount, channels: chans,
          packPago: Object.fromEntries(chans.map((c) => [c, pagoHist[c]?.[pack] ?? 0])),
          catPago: Object.fromEntries(chans.map((c) => [c, sumCat(pagoHist[c], cats, cat)])),
          allPago: Object.fromEntries(chans.map((c) => [c, total(pagoHist[c])])),
        }).alloc;
      }
      for (const [c, n] of Object.entries(alloc)) (dm[d]![c] ??= {})[pack] = n;
    }
  }
  onlySoldChannels(dm, args, pagoHist, (p) => (basis[p] ?? '').startsWith('uploaded'));
  return { dm, basis };
}

/**
 * A Head's cases of a pack stay with the channels that sold the pack (the months picked or PAGO) or had a
 * PAGO target for it: a channel with neither gets 0 and its cases go to the Head's other channels (by their
 * cases, else by their sales and PAGO target of the pack). Nothing changes when no channel of the Head qualifies.
 */
function onlySoldChannels(dm: Record<string, Record<string, Grid>>, args: { period: Month; org: Org; sales: RouteMonthData; avgMonths: Month[]; chanSales?: Record<string, Grid>; segContrib?: Record<string, Grid> }, pagoHist: Record<string, Grid>, keep: (p: string) => boolean): void {
  const byChan = groupSales(args.sales, salesChannelKey(args.org));
  const months = [...new Set([...args.avgMonths, pagoOf(args.period)])];
  const sold = (d: string, c: string, p: string) => {
    const k = `${d}\u0000${c}`;
    return months.reduce((s, m) => s + Math.max(0, byChan[m]?.[k]?.[p] ?? 0), 0) + Math.max(0, args.chanSales?.[k]?.[p] ?? 0) + Math.max(0, args.segContrib?.[k]?.[p] ?? 0) + Math.max(0, pagoHist[c]?.[p] ?? 0);
  };
  for (const [d, chans] of Object.entries(dm)) {
    const names = Object.keys(chans);
    if (names.length < 2) continue;
    const packs = new Set(names.flatMap((c) => Object.keys(chans[c] ?? {})));
    for (const p of packs) {
      // An uploaded split by department & channel is kept as uploaded.
      if (keep(p)) continue;
      const ok = names.filter((c) => sold(d, c, p) > 0);
      if (!ok.length || ok.length === names.length) continue;
      const moved = names.filter((c) => !ok.includes(c)).reduce((s, c) => s + Math.max(0, chans[c]?.[p] ?? 0), 0);
      if (moved <= 0) continue;
      const total = names.reduce((s, c) => s + Math.max(0, chans[c]?.[p] ?? 0), 0);
      const cur = Object.fromEntries(ok.map((c) => [c, Math.max(0, chans[c]?.[p] ?? 0)]));
      const w = ok.some((c) => (cur[c] ?? 0) > 0) ? cur : Object.fromEntries(ok.map((c) => [c, sold(d, c, p)]));
      const per = splitByWeights(total, ok, w);
      for (const c of names) if (chans[c]?.[p] !== undefined || ok.includes(c)) (chans[c] ??= {})[p] = ok.includes(c) ? per[c] ?? 0 : 0;
    }
  }
}

/** The months of the list that have previous department & channel targets uploaded. */
export function prevTargetMonths(deptChannel: ChannelHist, months: Month[]): Month[] {
  return months.filter((m) => deptChannel[m] && Object.keys(deptChannel[m]!).length > 0);
}

/** Department total of a pack across its channels. */
export function deptPack(dm: Record<string, Record<string, Grid>>, d: string, p: string): number {
  return Object.values(dm[d] ?? {}).reduce((s, g) => s + (g[p] ?? 0), 0);
}

/** "Reset to the share-of-mix split" and the CD rescale: one pack's New Target changed -> rescale its split. */
export function rescalePack(dm: Record<string, Record<string, Grid>>, pack: string, newTotal: number): void {
  const cells: { key: string; d: string; c: string; v: number }[] = [];
  for (const [d, chans] of Object.entries(dm)) for (const [c, g] of Object.entries(chans)) cells.push({ key: `${d}\u0000${c}`, d, c, v: g[pack] ?? 0 });
  if (cells.length === 0) return;
  const out = splitByWeights(newTotal, cells.map((x) => x.key), Object.fromEntries(cells.map((x) => [x.key, x.v])));
  for (const x of cells) dm[x.d]![x.c]![pack] = out[x.key]!;
}

/**
 * The packs of a row (category, sub category or all) balanced in place: each pack adds up to its target and
 * each column (Head & channel) keeps its total over the packs, the cells in proportion to the cases they have
 * (iterative proportional fitting, then whole cases). Only when the columns add up to the targets (Remaining
 * 0); returns false (and changes nothing) otherwise. With `want`: the columns are brought to those totals.
 */
export function balancePacks(dm: Record<string, Record<string, Grid>>, packs: string[], cols: [string, string][], nt: Grid, want?: number[]): boolean {
  const rowT = packs.map((p) => Math.max(0, Math.round(nt[p] ?? 0)));
  // The column totals to keep: given (another split's), else the cells' own.
  const colT = want ?? cols.map(([d, c]) => packs.reduce((s, p) => s + Math.max(0, Math.round(dm[d]?.[c]?.[p] ?? 0)), 0));
  const T = rowT.reduce((a, b) => a + b, 0);
  if (T !== colT.reduce((a, b) => a + b, 0) || !cols.length) return false;
  if (!want && packs.every((p, i) => cols.reduce((s, [d, c]) => s + Math.round(dm[d]?.[c]?.[p] ?? 0), 0) === rowT[i])) return true;
  // The current cases: a cell with no cases stays at 0 (a Head or channel gets no target in a pack it has
  // none of) when the packs and columns can still be balanced that way; else a small share everywhere both
  // a pack and a column have cases (so a fit always exists).
  const fit = (eps: boolean): [number[][], number] => {
    const m = packs.map((p, i) => cols.map(([d, c], j) => Math.max(0, dm[d]?.[c]?.[p] ?? 0) + (eps && T ? (1e-3 * rowT[i]! * colT[j]!) / T : 0)));
    let off = 0;
    for (let it = 0; it < 2000; it++) {
      off = 0;
      m.forEach((r, i) => { const s = r.reduce((a, b) => a + b, 0); if (s > 0) for (let j = 0; j < r.length; j++) r[j]! *= rowT[i]! / s; else r.fill(0); });
      for (let j = 0; j < cols.length; j++) {
        const s = m.reduce((a, r) => a + r[j]!, 0);
        off += Math.abs(s - colT[j]!);
        if (s > 0) for (const r of m) r[j]! *= colT[j]! / s;
      }
      if (off < 1e-6) break;
    }
    // Rows too (the column step was last).
    rowT.forEach((t, i) => { off += Math.abs(m[i]!.reduce((a, b) => a + b, 0) - t); });
    return [m, off];
  };
  let [m, off] = fit(false);
  if (off > 0.5) [m] = fit(true);
  // Whole cases: each pack to its target, then units moved inside a pack from a column over its total to one under.
  const out = m.map((r, i) => { const x = largestRemainder(r.map((v, j) => ({ key: String(j), value: Math.max(0, v) })), rowT[i]!); return r.map((_v, j) => x[String(j)] ?? 0); });
  const gap = () => cols.map((_c, j) => out.reduce((a, r) => a + r[j]!, 0) - colT[j]!);
  for (let guard = 0; guard < 100000; guard++) {
    const g = gap();
    const over = g.findIndex((x) => x > 0);
    if (over < 0) break;
    const under = g.findIndex((x) => x < 0);
    // The pack with the most cases in the column over (the move is smallest relative to it).
    let best = -1;
    for (let i = 0; i < out.length; i++) if (out[i]![over]! > 0 && (best < 0 || m[i]![under]! - out[i]![under]! > m[best]![under]! - out[best]![under]!)) best = i;
    if (best < 0) break;
    const k = Math.min(g[over]!, -g[under]!, out[best]![over]!);
    out[best]![over]! -= k;
    out[best]![under]! += k;
  }
  packs.forEach((p, i) => cols.forEach(([d, c], j) => { const v = out[i]![j]!; if (v || dm[d]?.[c]?.[p] !== undefined) ((dm[d] ??= {})[c] ??= {})[p] = v; }));
  return true;
}

/**
 * A new split (by previous targets or by sales) that keeps the category table: per sub category (else per
 * category) each Head & channel keeps its total of `old`, the packs are spread as in `next` and each adds up
 * to its target. Groups whose totals don't add up to their targets take `next` as it is.
 */
/**
 * The split with the category totals typed on the CD's category table: each Head & channel's packs of a
 * category resized to the total typed (by their cases now). Used as the totals a new pack split keeps.
 */
export function withCatTargets(dm: Record<string, Record<string, Grid>>, catT: Record<string, Record<string, Record<string, number>>> | undefined, catOf: (p: string) => string, packs: string[]): Record<string, Record<string, Grid>> {
  if (!catT) return dm;
  const out = structuredClone(dm);
  for (const [d, chans] of Object.entries(catT)) for (const [c, byCat] of Object.entries(chans)) for (const [cat, n] of Object.entries(byCat)) {
    const list = packs.filter((p) => catOf(p) === cat);
    if (!list.length) continue;
    const g = ((out[d] ??= {})[c] ??= {});
    const cur = list.map((p) => Math.max(0, g[p] ?? 0));
    const w = cur.some((x) => x > 0) ? cur : list.map(() => 1);
    const per = largestRemainder(list.map((p, i) => ({ key: p, value: w[i]! })), Math.max(0, Math.round(n)));
    for (const p of list) g[p] = per[p] ?? 0;
  }
  return out;
}

export function keepCategoryTotals(next: Record<string, Record<string, Grid>>, old: Record<string, Record<string, Grid>>, nt: Grid, cols: [string, string][], catOf: (p: string) => string, subOf: (p: string) => string): void {
  if (!Object.keys(old).length) return;
  const tot = (list: string[]) => cols.map(([d, c]) => list.reduce((s, p) => s + Math.max(0, Math.round(old[d]?.[c]?.[p] ?? 0)), 0));
  const ok = (list: string[]) => tot(list).reduce((a, b) => a + b, 0) === list.reduce((s, p) => s + Math.max(0, Math.round(nt[p] ?? 0)), 0);
  const byCat = new Map<string, string[]>();
  for (const p of Object.keys(nt)) { const c = catOf(p); byCat.set(c, [...(byCat.get(c) ?? []), p]); }
  for (const list of byCat.values()) {
    const subs = new Map<string, string[]>();
    for (const p of list) { const s = subOf(p); subs.set(s, [...(subs.get(s) ?? []), p]); }
    const parts = [...subs.values()];
    const seed = structuredClone(next);
    // By sub category, from the split as given (seed) to the totals wanted: the same every time for the same totals.
    const bySub = (from: Record<string, Record<string, Grid>>) => {
      const want = new Map(parts.map((g) => [g, cols.map(([d, c]) => g.reduce((s, p) => s + Math.max(0, Math.round(from[d]?.[c]?.[p] ?? 0)), 0))]));
      for (const g of parts) {
        const t = structuredClone(seed);
        if (!balancePacks(t, g, cols, nt, want.get(g)!)) continue;
        for (const [d, c] of cols) for (const p of g) ((next[d] ??= {})[c] ??= {})[p] = t[d]?.[c]?.[p] ?? 0;
      }
    };
    if (parts.every(ok)) { bySub(old); continue; }
    if (!ok(list)) {
      // The category totals don't add up to the category's target (a total typed above or below it): each Head &
      // channel still keeps its category total as it is, its packs by the new split; the packs then show what
      // is left (Remaining) instead of the category totals changing.
      const want = tot(list);
      cols.forEach(([d, c], i) => {
        const w = list.map((p) => Math.max(0, seed[d]?.[c]?.[p] ?? 0));
        const w2 = w.some((x) => x > 0) ? w : list.map((p) => Math.max(0, old[d]?.[c]?.[p] ?? 0));
        const w3 = w2.some((x) => x > 0) ? w2 : list.map((p) => Math.max(0, nt[p] ?? 0));
        if (!w3.some((x) => x > 0)) return;
        const per = largestRemainder(list.map((p, k) => ({ key: p, value: w3[k]! })), want[i]!);
        for (const p of list) ((next[d] ??= {})[c] ??= {})[p] = per[p] ?? 0;
      });
      continue;
    }
    // The sub categories don't add up on their own: the category first, then its sub categories as that left them
    // (so a second press, which finds them adding up, gives the same numbers).
    const t = structuredClone(seed);
    if (!balancePacks(t, list, cols, nt, tot(list))) continue;
    bySub(t);
  }
}

// ---------- CD Tab 3: share of mix ----------

export type SomRow = {
  dept: string; channel: string | null; label: string;
  somFy: number | null; somYtd: number | null; som3: number | null; somPago: number | null; somYago: number | null; somRec: number | null;
  casesPago: number; casesYago: number;
};

function share(part: number, whole: number): number | null {
  return whole > 0 ? part / whole : null;
}

/**
 * Share of mix per department (with channel sub-rows) for one category: full
 * year last year, YTD, 3-month average, PAGO, YAGO and the recommended SOM =
 * (3-month avg + PAGO) / 2; cases PAGO / YAGO (sales).
 */
export function somRows(args: { period: Month; org: Org; sales: RouteMonthData; avgMonths: Month[]; cat: Category }): SomRow[] {
  const { period, org, sales, avgMonths, cat } = args;
  const cats = catMap(org);
  const idx = routeIndex(org);
  const year = Number(period.slice(0, 4));
  const fyMonths = Array.from({ length: 12 }, (_, i) => `${year - 1}-${String(i + 1).padStart(2, '0')}`);
  const ytdMonths = Array.from({ length: Number(period.slice(5)) - 1 }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}`);
  const pm = pagoOf(period);
  const ym = yagoOf(period);
  const keyDept = (r: string) => { const i = idx.get(r); return i ? String(i.deptId) : null; };
  const keyChan = (r: string) => { const i = idx.get(r); return i ? `${i.deptId}\u0000${i.channel}` : null; };
  const byDept = groupSales(sales, keyDept);
  const byChan = groupSales(sales, keyChan);
  const sumOver = (by: Record<Month, Record<string, Grid>>, k: string, months: Month[]) => months.reduce((s, m) => s + sumCat(by[m]?.[k], cats, cat), 0);
  const avgCat = (by: Record<Month, Record<string, Grid>>, k: string) => {
    const have = avgMonths.filter((m) => by[m]?.[k] !== undefined);
    return have.length ? have.reduce((s, m) => s + sumCat(by[m]?.[k], cats, cat), 0) / have.length : 0;
  };
  const allKeys = org.depts.map((d) => String(d.id));
  const totals = {
    fy: allKeys.reduce((s, k) => s + sumOver(byDept, k, fyMonths), 0),
    ytd: allKeys.reduce((s, k) => s + sumOver(byDept, k, ytdMonths), 0),
    a3: allKeys.reduce((s, k) => s + avgCat(byDept, k), 0),
    pago: allKeys.reduce((s, k) => s + sumOver(byDept, k, [pm]), 0),
    yago: allKeys.reduce((s, k) => s + sumOver(byDept, k, [ym]), 0),
  };
  const row = (by: Record<Month, Record<string, Grid>>, k: string, dept: string, channel: string | null, label: string): SomRow => {
    const a3 = share(avgCat(by, k), totals.a3);
    const pg = share(sumOver(by, k, [pm]), totals.pago);
    return {
      dept, channel, label,
      somFy: share(sumOver(by, k, fyMonths), totals.fy), somYtd: share(sumOver(by, k, ytdMonths), totals.ytd),
      som3: a3, somPago: pg, somYago: share(sumOver(by, k, [ym]), totals.yago),
      somRec: a3 === null && pg === null ? null : ((a3 ?? 0) + (pg ?? 0)) / 2,
      casesPago: sumOver(by, k, [pm]), casesYago: sumOver(by, k, [ym]),
    };
  };
  const out: SomRow[] = [];
  for (const d of org.depts) {
    out.push(row(byDept, String(d.id), String(d.id), null, d.name));
    if (d.channels.length > 1) for (const c of d.channels) out.push(row(byChan, `${d.id}\u0000${c.channel}`, String(d.id), c.channel, c.channel));
  }
  return out;
}

// ---------- CD workbook rows (GM Adjustment, Target by department) ----------

export type CdRow = { kind: 'pack'; pack: string } | { kind: 'sub'; label: string; packs: string[]; level: 1 | 2 };

/**
 * Pack rows with the CD workbook subtotals: CANS -> SSNR -> MSPET -> CSD,
 * Water, LRB-Others by brand family, then Total LRB.
 */
/** Packs in the order of the department file (the default layout). */
export const sortPacksLikeFile = (list: string[], cats?: Map<string, Category>) => orderPacks(list, (p) => cats?.get(p) ?? categoryByName(p));

/** The packs given in the pack master's order (the order of the uploaded file); packs it doesn't have follow in the file's default order. */
export function inPackOrder(list: Iterable<string>, master: readonly string[]): string[] {
  const at = new Map(master.map((p, i) => [p, i]));
  const rest = sortPacksLikeFile([...new Set(list)].filter((p) => !at.has(p)));
  const rank = new Map(rest.map((p, i) => [p, master.length + i]));
  return [...new Set(list)].sort((a, b) => (at.get(a) ?? rank.get(a)!) - (at.get(b) ?? rank.get(b)!));
}

/** Pack rows and the Total rows of the department file (the default layout); packs it doesn't list go with their group. */
export function cdRows(packs: string[], cats: Map<string, Category>): CdRow[] {
  const have = new Set(packs);
  return approvalLines([], [...have], (p) => cats.get(p) ?? 'LRB-Others').flatMap((x): CdRow[] => (x.pack
    ? (have.has(x.pack) ? [{ kind: 'pack', pack: x.pack }] : [])
    : [{ kind: 'sub', label: x.label, packs: [...new Set(x.of)], level: /^total\s+(csd|water|lrb-others|lrb)\s*$/i.test(x.label) ? 1 : 2 }]));
}

// ---------- Admin › Target calculator (section 6, step D) ----------

export type DeptCalc = { deptId: number; result: CascadeResult; routes: Record<string, Grid> };

/** Route -> pack -> average sales of the months given (Excel AVERAGE: months with no value skipped). */
export function routeAverages(sales: RouteMonthData, months: Month[], routes?: Iterable<string>): Map<string, Grid> {
  const byRoute = groupSales(sales, (r) => r);
  const out = new Map<string, Grid>();
  const list = routes ? [...routes] : [...new Set(months.flatMap((m) => Object.keys(byRoute[m] ?? {})))];
  for (const r of list) {
    const packs = new Set(months.flatMap((m) => Object.keys(byRoute[m]?.[r] ?? {})));
    const g: Grid = {};
    for (const p of packs) g[p] = avgOf(byRoute, r, p, months);
    out.set(r, g);
  }
  return out;
}

/** The live tree of one department as cascade nodes (routes are leaves). */
export function deptTree(org: Org, deptId: number): CascadeNode | null {
  const nodes = org.nodes.filter((n) => n.deptId === deptId);
  const root = nodes.find((n) => n.parentId === null);
  if (!root) return null;
  const kids = new Map<number, number[]>();
  for (const n of nodes) if (n.parentId !== null) {
    if (!kids.has(n.parentId)) kids.set(n.parentId, []);
    kids.get(n.parentId)!.push(n.id);
  }
  const leaves = new Map<number, string[]>();
  for (const l of org.leaves.filter((x) => x.deptId === deptId)) {
    if (!leaves.has(l.nodeId)) leaves.set(l.nodeId, []);
    leaves.get(l.nodeId)!.push(l.routeCode);
  }
  // A node with no route under it is left out: it could not hold a target (and is not a route).
  const build = (id: number): CascadeNode | null => {
    const children = [
      ...(kids.get(id) ?? []).map(build).filter((n): n is CascadeNode => n !== null),
      ...(leaves.get(id) ?? []).map((r) => ({ id: `r:${r}`, children: [] })),
    ];
    return children.length ? { id: `n:${id}`, children } : null;
  };
  return build(root.id);
}

/**
 * Cascades each department's target down to its routes by the average sales
 * of the selected months; fallbacks: the route's category sales, then the
 * uploaded route target of the pack, then equal per route.
 */
export function calculate(args: {
  org: Org; dept: Record<string, Grid>; sales: RouteMonthData; avgMonths: Month[]; routeTargets: Record<string, Grid>;
  /** Admin edits: cascade node id ('n:<node id>' or 'r:<route>') -> pack -> cases. */
  fixed?: Record<string, Grid>;
  /** Key Accounts: the uploaded target per KAE, used as the weights instead of sales. */
  uploadedLeaf?: Record<string, Grid> | null;
  /** The month calculated: with it, the split is by category first with the contribution (method) as the teams do. */
  period?: Month;
  /** Contribution: (PAGO + average sales) ÷ 2 (default), or the average sales only. */
  method?: 'mix' | 'avg' | 'sum';
}): { depts: DeptCalc[]; problems: string[]; routeAvg: Map<string, Grid> } {
  const { org, dept, sales, avgMonths, routeTargets, fixed, uploadedLeaf } = args;
  const cats = catMap(org);
  const routes = new Set(org.leaves.map((l) => l.routeCode));
  const routeAvg = routeAverages(sales, avgMonths, routes);
  const routeCatAvg = new Map<string, Record<string, number>>();
  for (const r of routes) {
    const g = routeAvg.get(r) ?? {};
    const c: Record<string, number> = {};
    for (const [p, n] of Object.entries(g)) c[cats.get(p) ?? 'LRB-Others'] = (c[cats.get(p) ?? 'LRB-Others'] ?? 0) + n;
    routeCatAvg.set(r, c);
  }
  const problems: string[] = [];
  const depts: DeptCalc[] = [];
  for (const [d, target] of Object.entries(dept)) {
    const root = deptTree(org, Number(d));
    const name = org.depts.find((x) => String(x.id) === d)?.name ?? d;
    if (!root) { problems.push(`${name}: no routes under the Head; it keeps its current target.`); continue; }
    const inp = {
      root, packs: Object.keys(target), target,
      packAvg: uploadedLeaf ? (id: string, p: string) => uploadedLeaf[id.slice(2)]?.[p] ?? 0 : (id: string, p: string) => routeAvg.get(id.slice(2))?.[p] ?? 0,
      fixed: fixed ? (id: string, p: string) => fixed[id]?.[p] : undefined,
      categoryAvg: (id: string, p: string) => routeCatAvg.get(id.slice(2))?.[cats.get(p) ?? 'LRB-Others'] ?? 0,
      routeTarget: (id: string, p: string) => routeTargets[id.slice(2)]?.[p] ?? 0,
    };
    // As the Heads and Managers split: by category first (contribution of the category), then by pack, a
    // route getting no target in a pack it never sold when the packs can balance without it.
    const result = uploadedLeaf || !args.period ? cascade(inp) : cascadeCatFirst({
      ...inp,
      catOf: (p) => cats.get(p) ?? 'LRB-Others',
      weight: (id, p) => {
        const r = id.slice(2);
        const avg = routeAvg.get(r)?.[p] ?? 0;
        if (args.method === 'sum') return Math.max(0, avgMonths.reduce((t, m) => t + (sales[m]?.[r]?.[p] ?? 0), 0));
        return args.method === 'avg' ? Math.max(0, avg) : Math.max(0, (avg + Math.max(0, sales[pagoOf(args.period!)]?.[r]?.[p] ?? 0)) / 2);
      },
      allPacks: [...new Set([...Object.keys(target), ...[...routeAvg.values()].flatMap((g) => Object.keys(g)), ...Object.values(sales[pagoOf(args.period)] ?? {}).flatMap((g) => Object.keys(g))])],
    });
    const out: Record<string, Grid> = {};
    for (const [id, g] of Object.entries(result.routes)) {
      if (!id.startsWith('r:')) continue;
      const clean: Grid = {};
      for (const [p, n] of Object.entries(g)) if (n > 0) clean[p] = n;
      out[id.slice(2)] = clean;
    }
    if (Object.keys(out).length === 0) problems.push(`${name}: no routes under the Head.`);
    depts.push({ deptId: Number(d), result, routes: out });
  }
  return { depts, problems, routeAvg };
}

/**
 * The Admin's calculation, the way the Heads and Managers split ("Split by Sales Contribution %"): at each
 * level, each category's cases between the children by their contribution in the category (all its packs
 * with sales), then each pack balanced inside those totals, seeded by the children's contribution in the
 * pack (fallbacks: category sales, route target, equal). A child with no contribution in a pack gets none of
 * it when the packs can balance without it. Packs with an Admin edit at a level are split pack by pack.
 */
export function cascadeCatFirst(inp: Parameters<typeof cascade>[0] & { catOf: (p: string) => string; weight: (routeId: string, p: string) => number; allPacks: string[] }): CascadeResult {
  const result: CascadeResult = {
    routes: {}, nodes: {},
    basisCount: { pack_sales: 0, category_sales: 0, route_target: 0, equal: 0 },
    fallbackPacks: { category_sales: [], route_target: [], equal: [] },
    issues: [],
  };
  const routesOf = new Map<string, string[]>();
  const collect = (n: CascadeNode): string[] => {
    const rs = n.children.length ? n.children.flatMap(collect) : [n.id];
    routesOf.set(n.id, rs);
    return rs;
  };
  collect(inp.root);
  const fb = new Map<string, Set<string>>();
  const note = (b: Exclude<keyof CascadeResult['basisCount'], 'pack_sales'>, p: string) => { if (!fb.has(b)) fb.set(b, new Set()); fb.get(b)!.add(p); };
  const sumW = (rs: string[], f: (r: string, p: string) => number, p: string) => rs.reduce((a, r) => a + Math.max(0, f(r, p) || 0), 0);
  const walk = (n: CascadeNode, amounts: Grid): void => {
    if (!n.children.length) { result.routes[n.id] = { ...amounts }; return; }
    result.nodes[n.id] = { ...amounts };
    const kids = n.children;
    const kr = kids.map((c) => routesOf.get(c.id)!);
    const out: Grid[] = kids.map(() => ({}));
    /** One pack between the children, with the cascade's fallbacks (and the Admin's edits). */
    const perPack = (p: string, amount: number): number[] => {
      let w = kr.map((rs) => sumW(rs, inp.weight, p));
      let basis: keyof CascadeResult['basisCount'] = 'pack_sales';
      if (!w.some((x) => x > 0)) { basis = 'category_sales'; w = kr.map((rs) => sumW(rs, inp.categoryAvg, p)); }
      if (!w.some((x) => x > 0)) { basis = 'route_target'; w = kr.map((rs) => sumW(rs, inp.routeTarget, p)); }
      if (!w.some((x) => x > 0)) { basis = 'equal'; w = kr.map((rs) => rs.length); }
      if (amount > 0) { result.basisCount[basis] += 1; if (basis !== 'pack_sales') note(basis, p); }
      const fx = inp.fixed ? kids.map((c) => { const v = inp.fixed!(c.id, p); return v !== undefined && Number.isInteger(v) && v >= 0 ? v : undefined; }) : [];
      if (fx.some((v) => v !== undefined)) {
        let rest = amount - fx.reduce<number>((a, v) => a + (v ?? 0), 0);
        if (rest < 0) { result.issues.push({ node: n.id, pack: p, kind: 'over', cases: -rest }); rest = 0; }
        const free = kids.map((_c, i) => i).filter((i) => fx[i] === undefined);
        if (!free.length && rest > 0) result.issues.push({ node: n.id, pack: p, kind: 'short', cases: rest });
        const any = free.some((i) => w[i]! > 0);
        const sp = free.length ? largestRemainder(free.map((i) => ({ key: String(i), value: any ? w[i]! : kr[i]!.length })), rest) : {};
        return kids.map((_c, i) => fx[i] ?? sp[String(i)] ?? 0);
      }
      const sp = largestRemainder(kids.map((_c, i) => ({ key: String(i), value: w[i]! })), amount);
      return kids.map((_c, i) => sp[String(i)] ?? 0);
    };
    const edited = (p: string) => !!inp.fixed && kids.some((c) => inp.fixed!(c.id, p) !== undefined);
    const packs = Object.keys(amounts);
    for (const c of [...new Set(packs.map(inp.catOf))]) {
      const list = packs.filter((p) => inp.catOf(p) === c && !edited(p) && (amounts[p] ?? 0) > 0);
      for (const p of packs.filter((q) => inp.catOf(q) === c && !list.includes(q))) perPack(p, amounts[p] ?? 0).forEach((v, i) => { out[i]![p] = v; });
      if (!list.length) continue;
      const seed = list.map((p) => perPack(p, amounts[p] ?? 0));
      if (kids.length > 1) {
        const all = inp.allPacks.filter((p) => inp.catOf(p) === c);
        const cw = kr.map((rs) => all.reduce((a, p) => a + sumW(rs, inp.weight, p), 0));
        const catTotal = list.reduce((a, p) => a + (amounts[p] ?? 0), 0);
        if (cw.some((x) => x > 0)) {
          const per = largestRemainder(kids.map((_k, i) => ({ key: String(i), value: cw[i]! })), catTotal);
          const dm: Record<string, Record<string, Grid>> = Object.fromEntries(kids.map((_k, i) => [String(i), { x: Object.fromEntries(list.map((p, j) => [p, seed[j]![i]!])) }]));
          const cols: [string, string][] = kids.map((_k, i) => [String(i), 'x']);
          if (balancePacks(dm, list, cols, Object.fromEntries(list.map((p) => [p, amounts[p] ?? 0])), kids.map((_k, i) => per[String(i)] ?? 0))) {
            list.forEach((p, j) => kids.forEach((_k, i) => { seed[j]![i] = dm[String(i)]!.x![p] ?? 0; }));
          }
        }
      }
      list.forEach((p, j) => kids.forEach((_k, i) => { out[i]![p] = seed[j]![i]!; }));
    }
    kids.forEach((k, i) => walk(k, out[i]!));
  };
  walk(inp.root, Object.fromEntries(inp.packs.map((p) => [p, inp.target[p] ?? 0])));
  for (const [b, set] of fb) result.fallbackPacks[b as keyof CascadeResult['fallbackPacks']].push(...set);
  return result;
}

/** Reconciliation lines per department and category (section 6). */
export function reconciliation(org: Org, dept: Record<string, Grid>, calc: DeptCalc[], abc: Grid | null) {
  const cats = catMap(org);
  const lines: { dept: string; category: string; target: number; calculated: number }[] = [];
  for (const c of calc) {
    const target = dept[String(c.deptId)] ?? {};
    const name = org.depts.find((x) => x.id === c.deptId)?.name ?? String(c.deptId);
    for (const cat of CATEGORIES) {
      let calcSum = 0;
      for (const g of Object.values(c.routes)) calcSum += sumCat(g, cats, cat);
      lines.push({ dept: name, category: cat, target: sumCat(target, cats, cat), calculated: calcSum });
    }
  }
  return reconcile(lines, abc ? total(abc) : null);
}

// ---------- customer segments (sales file "Customer Segment" column) ----------

/** Segment -> channel of the Head that has them (MT): Modern Trade (super, hyper) -> MT, Self Service -> MT SSV, Wholesale -> MT Bulk. */
const SEGMENT_CHANNEL: [RegExp, string][] = [[/wholesale|bulk/i, 'MT Bulk'], [/self\s*-?\s*service|\bssv\b/i, 'MT SSV'], [/modern|super|hyper/i, 'MT']];

/** The MT channel a customer segment counts in (MT, MT SSV or MT Bulk), or null for a segment of no MT channel. */
export const SEGMENT_ROLES = ['MT', 'MT SSV', 'MT Bulk'] as const;
/** The rule by name alone (Modern Trade -> MT, Self Service -> MT SSV, Wholesale -> MT Bulk), or null. */
export const defaultSegmentChannel = (segment: string): string | null => SEGMENT_CHANNEL.find(([re]) => re.test(segment))?.[1] ?? null;
/**
 * The MT channel a customer segment counts in (MT, MT SSV or MT Bulk), or null for a segment of no MT channel:
 * as the Admin set it in Cycle setup › MT sales by customer segment ('none' = no MT channel), else by its name.
 */
export const segmentChannel = (segment: string, org?: Pick<Org, 'segMap'> | null): string | null => {
  const map = org?.segMap;
  if (map) {
    const k = segment.trim().toLowerCase();
    const hit = Object.entries(map).find(([x]) => x.trim().toLowerCase() === k);
    if (hit) return (SEGMENT_ROLES as readonly string[]).includes(hit[1]) ? hit[1] : null;
  }
  return defaultSegmentChannel(segment);
};

/**
 * The sales of the Head with the MT, MT SSV and MT Bulk channels split by the customer segment of each
 * row (one month): what to add to the sales by Head & channel (keys "deptId\u0000channel"; the Head's
 * route sales move out of the channel they were counted in). Routes in no hierarchy whose segments are all
 * MT segments count too. Null when there is no such Head or no segment data.
 */
/**
 * The MT channel (MT, MT SSV or MT Bulk) a Head's channel name stands for, whatever its spelling or word
 * order ("SSV MT", "MT - Self Service", "Bulk MT", "Modern Trade"), or null.
 */
export function mtChannelRole(name: string): string | null {
  const n = name.trim();
  if (/wholesale|bulk/i.test(n)) return 'MT Bulk';
  if (/self\s*-?\s*service|\bssv\b/i.test(n)) return 'MT SSV';
  if (/\bmt\b|modern/i.test(n)) return 'MT';
  return null;
}

/** The Head with a channel for each of MT, MT SSV and MT Bulk, and its channel name for each, or null. */
export function segmentHead(org: Org): { id: number; chan: (role: string) => string } | null {
  for (const d of org.depts) {
    const by = new Map<string, string>();
    for (const c of d.channels) { const r = mtChannelRole(c.channel); if (r && !by.has(r)) by.set(r, c.channel); }
    if (SEGMENT_CHANNEL.every(([, c]) => by.has(c))) return { id: d.id, chan: (role) => by.get(role)! };
  }
  return null;
}

export function segmentAdjust(org: Org, routes: Record<string, Grid>, seg: Record<string, Record<string, Grid>>, scale = 1): Record<string, Grid> | null {
  if (!Object.keys(seg).length) return null;
  const sh = segmentHead(org);
  if (!sh) return null;
  const head = { id: sh.id };
  const chanName = sh.chan;
  const chanOf = (segment: string) => { const role = segmentChannel(segment, org); return role ? chanName(role) : null; };
  const main = chanName('MT');
  const idx = routeIndex(org);
  const keyOf = salesChannelKey(org);
  const out: Record<string, Grid> = {};
  const put = (key: string, g: Grid, k: number) => { const t = (out[key] ??= {}); for (const [p, n] of Object.entries(g)) t[p] = (t[p] ?? 0) + n * k; };
  for (const [r, g] of Object.entries(routes)) {
    const at = idx.get(r);
    const s = seg[r];
    if (at ? at.deptId !== head.id : !s || !Object.keys(s).every((x) => chanOf(x) !== null)) continue;
    if (at) { const k = keyOf(r); if (k) put(k, g, -1); }
    if (!s) { put(`${head.id}\u0000${main}`, g, 1); continue; }
    for (const [x, sg] of Object.entries(s)) put(`${head.id}\u0000${chanOf(x) ?? main}`, sg, scale);
  }
  return out;
}

/**
 * The CD's split "by category, then by pack": each category's target between the Heads by
 * (PAGO + average sales of the months) ÷ 2 of the category, each Head's channels keeping their share of
 * the category in the split given, then the packs balanced within those totals (seeded by the split given,
 * which is by pack with the same formula). The split given (dm) is changed in place; false when a category
 * could not be balanced (it keeps the split given).
 */
export function categoryFirstSplit(args: {
  dm: Record<string, Record<string, Grid>>; nt: Grid; org: Org; sales: RouteMonthData; period: Month; avgMonths: Month[];
  /** Average sales only: PAGO left out of the contribution. */
  method?: 'mix' | 'avg' | 'sum';
}): boolean {
  const { dm, nt, org, sales, period, avgMonths } = args;
  const cats = catMap(org);
  const idx = routeIndex(org);
  const pm = pagoOf(period);
  const byDept = groupSales(sales, (r) => { const i = idx.get(r); return i ? String(i.deptId) : null; });
  const depts = Object.keys(dm);
  const cols: [string, string][] = depts.flatMap((d) => Object.keys(dm[d] ?? {}).map((c): [string, string] => [d, c]));
  let ok = true;
  for (const c of CATEGORIES) {
    const list = Object.keys(nt).filter((p) => (cats.get(p) ?? 'LRB-Others') === c && (nt[p] ?? 0) > 0);
    if (!list.length) continue;
    const target = list.reduce((s, p) => s + Math.round(nt[p] ?? 0), 0);
    // The contribution counts every pack of the category with sales (no target too), as the table shows it.
    const all = [...new Set([...list, ...Object.values(byDept).flatMap((m) => Object.values(m).flatMap((g) => Object.keys(g)))])]
      .filter((p) => (cats.get(p) ?? 'LRB-Others') === c);
    const w = Object.fromEntries(depts.map((d) => [d,
      Math.max(0, args.method === 'sum' ? all.reduce((s, p) => s + sumOf(byDept, d, p, avgMonths), 0)
        : args.method === 'avg' ? all.reduce((s, p) => s + avgOf(byDept, d, p, avgMonths), 0)
        : (all.reduce((s, p) => s + avgOf(byDept, d, p, avgMonths), 0) + all.reduce((s, p) => s + (byDept[pm]?.[d]?.[p] ?? 0), 0)) / 2)]));
    if (!depts.some((d) => (w[d] ?? 0) > 0)) continue;
    const perDept = splitByWeights(target, depts, w);
    const want: number[] = [];
    for (const d of depts) {
      const chans = Object.keys(dm[d] ?? {});
      const cw = Object.fromEntries(chans.map((ch) => [ch, list.reduce((s, p) => s + (dm[d]?.[ch]?.[p] ?? 0), 0)]));
      const any = chans.some((ch) => (cw[ch] ?? 0) > 0);
      const per = chans.length === 1 ? { [chans[0]!]: perDept[d] ?? 0 } : splitByWeights(perDept[d] ?? 0, chans, any ? cw : Object.fromEntries(chans.map((ch) => [ch, 1])));
      for (const ch of chans) want.push(per[ch] ?? 0);
    }
    if (!balancePacks(dm, list, cols, nt, want)) ok = false;
  }
  return ok;
}

/**
 * Total sales of each department in one month (deptId -> cases), as the CD counts them: the routes of the
 * department, with the MT, MT SSV and MT Bulk channels taken from the customer segments (Total MT).
 */
export function deptSalesTotals(org: Org, routes: Record<string, Grid>, extra: Record<string, unknown> | undefined): Map<number, number> {
  const idx = routeIndex(org);
  const out = new Map<number, number>();
  const add = (d: number, n: number) => out.set(d, (out.get(d) ?? 0) + n);
  for (const [r, g] of Object.entries(routes)) { const i = idx.get(r); if (i) add(i.deptId, total(g)); }
  const seg: Record<string, Record<string, Grid>> = {};
  for (const [r, x] of Object.entries(extra ?? {})) { const sg = (x as { seg?: Record<string, Grid> } | null)?.seg; if (sg) seg[r] = sg; }
  for (const [k, g] of Object.entries(segmentAdjust(org, routes, seg) ?? {})) add(Number(k.split('\u0000')[0]), total(g));
  return out;
}

/**
 * The Admin calculator keeps the channel targets of a department with channels (MT, MT SSV, MT Bulk): each
 * member right under the Head (a Manager, or a route) first gets the target of the channel(s) they sell in,
 * per pack, instead of a share of the department total by sales. A member's channels are their sales by
 * the sales file's customer segment (Modern Trade -> MT, Self Service -> MT SSV, Wholesale -> MT Bulk), else
 * by their routes' channel. A channel nobody sells in is shared by total sales. The result is the calculator's
 * fixed amounts ('n:<node id>' / 'r:<route>' -> pack -> cases); below each member the split goes on as usual.
 */
export function channelFixed(args: {
  org: Org; dept: Record<string, Grid>; channelTarget: Record<string, Record<string, Grid>>;
  sales: RouteMonthData; extra: Record<string, Record<string, unknown>>; months: Month[];
}): Record<string, Grid> {
  const { org, dept, channelTarget, sales, extra, months } = args;
  const out: Record<string, Grid> = {};
  const keyOf = salesChannelKey(org);
  for (const [d, chans] of Object.entries(channelTarget)) {
    const dd = org.depts.find((x) => String(x.id) === d);
    if (!dd || dd.channels.length < 2 || !dept[d]) continue;
    const root = deptTree(org, Number(d));
    if (!root || root.children.length < 2) continue;
    const kids = root.children;
    const routesOf = (n: CascadeNode): string[] => (n.children.length ? n.children.flatMap(routesOf) : [n.id.slice(2)]);
    const kr = kids.map(routesOf);
    const isSeg = segmentHead(org)?.id === dd.id;
    const chanName = new Map(dd.channels.map((c) => [((isSeg ? mtChannelRole(c.channel) : null) ?? c.channel.trim()).toLowerCase(), c.channel]));
    // Sales of each member by channel over the months.
    const w = kids.map(() => new Map<string, number>());
    kr.forEach((rs, i) => {
      for (const m of months) for (const r of rs) {
        const g = sales[m]?.[r];
        if (!g) continue;
        const seg = (extra[m]?.[r] as { seg?: Record<string, Grid> } | null | undefined)?.seg;
        const own = keyOf(r)?.split('\u0000')[1] ?? NO_CHANNEL;
        if (seg && Object.keys(seg).length) {
          for (const [s, sg] of Object.entries(seg)) {
            const c = chanName.get((segmentChannel(s, org) ?? '').toLowerCase()) ?? own;
            w[i]!.set(c, (w[i]!.get(c) ?? 0) + total(sg));
          }
        } else w[i]!.set(own, (w[i]!.get(own) ?? 0) + total(g));
      }
    });
    const allW = w.map((x) => [...x.values()].reduce((a, b) => a + b, 0));
    // Each member's share of each pack: the channel targets by their sales of the channel.
    const share: Grid[] = kids.map(() => ({}));
    for (const [c, g] of Object.entries(chans)) {
      let cw = w.map((x) => x.get(c) ?? 0);
      if (!cw.some((x) => x > 0)) cw = allW;
      if (!cw.some((x) => x > 0)) cw = kr.map((rs) => rs.length);
      const sum = cw.reduce((a, b) => a + b, 0);
      for (const [p, n] of Object.entries(g)) kids.forEach((_k, i) => { share[i]![p] = (share[i]![p] ?? 0) + (n * cw[i]!) / sum; });
    }
    // Whole cases adding up to the department's target of each pack.
    for (const [p, n] of Object.entries(dept[d]!)) {
      const a = share.map((s) => s[p] ?? 0);
      if (!a.some((x) => x > 0)) continue;
      const sp = largestRemainder(kids.map((_k, i) => ({ key: String(i), value: a[i]! })), Math.max(0, Math.round(n)));
      kids.forEach((k, i) => { (out[k.id] ??= {})[p] = sp[String(i)] ?? 0; });
    }
  }
  return out;
}

/**
 * A Dep's target (SMALL FORMAT) shared by its Heads' channels as their sales contribution: of the pack, else of
 * the pack's category, else of all their sales, else equally. Whole cases; each pack keeps the Dep's number.
 */
export function splitDepBySales(byDep: Record<string, Grid>, groups: { dep: string; chans: string[] }[], salesOf: (chan: string) => Grid, catOf: (p: string) => string,
  bySub: Record<string, Record<string, Grid>> = {}): Record<string, Grid> {
  const out: Record<string, Grid> = {};
  const k = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  for (const { dep, chans } of groups) {
    for (const c of chans) out[c] ??= {};
    // The file's own channel columns (LARGE FORMAT: MT, SSV), when every one of them is a channel of the Dep: as written.
    const subs = Object.entries(bySub[dep] ?? {});
    const own = subs.map(([name, g]) => [chans.find((c) => k(c) === k(name)), g] as const);
    if (subs.length && own.every(([c]) => c)) {
      for (const [c, g] of own) for (const [p, n] of Object.entries(g)) out[c!]![p] = (out[c!]![p] ?? 0) + n;
      continue;
    }
    const g = byDep[dep];
    if (!g || !chans.length) continue;
    const s = chans.map((c) => salesOf(c));
    const catSum = (x: Grid, cat: string) => Object.entries(x).reduce((a, [p, n]) => a + (catOf(p) === cat ? Math.max(0, n) : 0), 0);
    const all = s.map((x) => Object.values(x).reduce((a, n) => a + Math.max(0, n), 0));
    for (const [p, n] of Object.entries(g)) {
      if (!n) continue;
      let w = s.map((x) => Math.max(0, x[p] ?? 0));
      if (!w.some((v) => v > 0)) w = s.map((x) => catSum(x, catOf(p)));
      if (!w.some((v) => v > 0)) w = all;
      if (!w.some((v) => v > 0)) w = chans.map(() => 1);
      const target = Math.round(n);
      const parts = largestRemainder(chans.map((c, i) => ({ key: c, value: w[i]! })), Math.max(0, target));
      for (const c of chans) if (parts[c]) out[c]![p] = parts[c]!;
    }
  }
  return out;
}
