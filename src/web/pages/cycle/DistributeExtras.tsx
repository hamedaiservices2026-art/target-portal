// Extras on the distribution screen (new target process): step 1 "By
// category" (categories open to their sub categories), the "Show average
// sales, YAGO and PAGO" benchmarks per team member, and the supervisor's
// salesman corrections.
import { createContext } from 'preact';
import { useContext, useMemo, useState } from 'preact/hooks';
import { largestRemainder } from '../../../shared/rounding';
import { CATEGORIES, type Category } from '../../../shared/calc';
import { subCategoryByName, subsOf } from '../../../shared/calc/packs';
import { addMonths } from '../../../shared/calc/periods';
import type { CatTargets, Workspace } from '../../../worker/services/distribution';
import { api } from '../../api';
import { errText } from '../../components/AdminBits';
import type { PackInfo } from '../../components/DistributionTable';
import { fmtNum, t, useLang } from '../../i18n';
import type { PackCheck } from '../../../shared/rules';
import { tc } from '../../cycle/i18n';
import { useAsync } from '../../cycle/load';
import { fmtGap, gapClass, MonthPicker, NumCell } from '../../cycle/ui';
import { balancePacks, keepCategoryTotals, type Grid } from '../../cycle/compute';
import { mixWeight, splitByWeights } from '../../cycle/split';
import { writeXlsxSheets, type HeadKind } from '../../excel';
import { TableWrap } from '../../components/TableWrap';

type PackMeta = Record<string, { grp: string; sub: string | null; comm?: string | null }>;
type Bench = { avg: number; pago: number; yago: number; prev?: number; sum?: number; tt?: number };
/** Key Account: a 4th benchmark column, the TT average sales in each member's target. */
export const BenchTt = createContext(false);
type BenchRow = [string, string, number | null, number | null, number | null, (number | null)?, (number | null)?];
/** A member's sales benchmark for a pack (or undefined when the benchmarks are off). */
export type BenchFn = (pack: string, i: number) => Bench | undefined;

const ZERO: Bench = { avg: 0, pago: 0, yago: 0 };
const fin = (x: number | undefined) => (x !== undefined && Number.isFinite(x) ? x : 0);

/** Category of each pack and its sub category (SSNR / MSPET / PMIX / Water / LIT / LRB_Other). */
function usePackMeta(ws: Workspace) {
  const meta = useAsync(() => api<PackMeta>('GET', '/api/data/packs-sub'), []);
  return useMemo(() => {
    const cat = new Map<string, Category>(ws.packs.map((p) => [p.code, p.grp as Category]));
    const sub = (p: string) => meta.data?.[p]?.sub || subCategoryByName(p, cat.get(p) ?? 'LRB-Others');
    return { cat, sub };
  }, [ws, meta.data]);
}

/**
 * The sales benchmarks behind "Show average sales, YAGO and PAGO": the months
 * picked (default: the 3 months before the period), loaded only while on.
 */
export function useBench(ws: Workspace | null, mid: string, nid: string) {
  const period = ws?.month.period ?? '';
  const [on, setOn] = useState(true);
  const [picked, setMonths] = useState<string[] | null>(null);
  const months = picked ?? (period ? [addMonths(period, -3), addMonths(period, -2), addMonths(period, -1)] : []);
  const wsName = ws?.node.workspace ?? '';
  const avail = useAsync(on && wsName ? () => api<{ months: string[] }>('GET', `/api/data/${wsName}/sales-months`) : null, [on, wsName]);
  const data = useAsync(on && months.length ? () => api<BenchRow[]>('GET', `/api/months/${mid}/nodes/${nid}/benchmarks?months=${months.join(',')}`) : null, [on, mid, nid, months.join(',')]);
  const fn = useMemo<BenchFn | undefined>(() => {
    if (!on || !data.data || !ws) return undefined;
    const idx = new Map<string, number>(ws.children.map((c, i) => [c.key, i]));
    const m = new Map<string, Bench>();
    for (const [child, p, avg, pago, yago, prev, sum] of data.data) {
      const i = idx.get(child);
      if (i !== undefined) m.set(`${p}|${i}`, { avg: avg ?? 0, pago: pago ?? 0, yago: yago ?? 0, prev: prev ?? 0, sum: sum ?? 0 });
    }
    const tt = ws.kaTt?.byChild;
    if (!tt) return (p, i) => m.get(`${p}|${i}`) ?? ZERO;
    const keys = ws.children.map((c) => c.key);
    return (p, i) => ({ ...(m.get(`${p}|${i}`) ?? ZERO), tt: tt[keys[i] ?? '']?.[p] ?? 0 });
  }, [on, data.data, ws]);
  return { on, setOn, months, setMonths, available: avail.data ? new Set(avail.data.months) : null, error: data.error, fn };
}

export type BenchState = ReturnType<typeof useBench>;

/** The checkbox and the month picker. */
export function BenchControls({ ws, b }: { ws: Workspace; b: BenchState }) {
  useLang();
  return (
    <div class="cy-bench-controls" data-testid="benchmarks">
      <label class="small">
        <input type="checkbox" checked={b.on} onChange={(e) => b.setOn(e.currentTarget.checked)} />{' '}{tc('showBench')}
      </label>
      {b.on && <MonthPicker period={ws.month.period} months={b.months} onChange={b.setMonths} available={b.available} title={tc('benchTitle')} />}
      {b.on && !b.months.length && <p class="small muted">{tc('pickMonths')}</p>}
      {b.error && <div class="alert">{b.error}</div>}
    </div>
  );
}

export function sumBench(list: (Bench | undefined)[]): Bench {
  const t: Bench = { avg: 0, pago: 0, yago: 0, sum: 0 };
  for (const b of list) if (b) { t.avg += b.avg; t.pago += b.pago; t.yago += b.yago; t.sum = (t.sum ?? 0) + (b.sum ?? 0); if (b.tt !== undefined) t.tt = (t.tt ?? 0) + b.tt; }
  return t;
}

/** The three benchmark column headers (after the target, and after each team member). */
export function BenchHead({ team }: { team?: boolean }) {
  useLang();
  const tt = useContext(BenchTt);
  return (
    <>
      <th scope="col" class={`bench${team ? '' : ' pb'}`}>{tc('avgSales')}</th>
      <th scope="col" class={`bench${team ? '' : ' pb'}`}>PAGO</th>
      <th scope="col" class={`bench${team ? '' : ' pb'}`}>YAGO</th>
      {tt && <th scope="col" class={`bench tt${team ? '' : ' pb'}`} data-testid="bench-tt-head">{tc('benchTt')}</th>}
    </>
  );
}

/** Avg sales, PAGO and YAGO as three cells, each with the gap of the number against it. */
export function BenchCells({ v, b, team }: { v: number; b: Bench; team?: boolean }) {
  const cell = (x: number, k: string) => {
    const g = x > 0 ? v / x - 1 : null;
    return (
      <td key={k} class={`num bench${team ? '' : ' pb'}`}>
        {fmtNum(Math.round(x))}
        {x > 0 && <span class={`gsub ${gapClass(g)}`}>{fmtGap(g)}</span>}
      </td>
    );
  };
  const tt = useContext(BenchTt);
  return <>{cell(b.avg, 'a')}{cell(b.pago, 'p')}{cell(b.yago, 'y')}{tt && <td key="t" class={`num bench tt${team ? '' : ' pb'}`}>{fmtNum(Math.round(b.tt ?? 0))}</td>}</>;
}

/** "Avg · PAGO · YAGO" under a number, each with the gap of the target against it. */
export function BenchLine({ v, b }: { v: number; b: Bench }) {
  const gap = (x: number) => (x > 0 ? v / x - 1 : null);
  const part = (label: string, x: number) => {
    const g = gap(x);
    return <span title={`${label} ${fmtNum(Math.round(x))}`}>{label} {fmtNum(Math.round(x))} <span class={gapClass(g)}>{fmtGap(g)}</span></span>;
  };
  return <span class="cy-bench">{part(tc('avgSel'), b.avg)}{part('PAGO', b.pago)}{part('YAGO', b.yago)}</span>;
}

/** The team's cells as the CD's split shape (one "department" m, a "channel" per person): for balancePacks. */
const memberCols = (n: number): [string, string][] => Array.from({ length: n }, (_x, i): [string, string] => ['m', String(i)]);
function toMatrix(packs: string[], n: number, v: (p: string, i: number) => number): Record<string, Record<string, Grid>> {
  const m: Record<string, Grid> = {};
  for (let i = 0; i < n; i++) m[String(i)] = Object.fromEntries(packs.map((p) => [p, v(p, i)]));
  return { m };
}

/**
 * Each pack's target split over the team by the people's average sales (or previous targets) of the months
 * ticked; a pack nobody sold: by their share of its category, else by the starting split, else evenly. The
 * same numbers every time for the same months (it never looks at the cells as they are now).
 */
/** The split kinds: average sales, previous targets, or (PAGO + average sales) ÷ 2. */
export type SplitKind = 'avg' | 'prev' | 'mix' | 'sum';
/**
 * Sales contribution. Average Sales: (average sales + PAGO) ÷ 2 ('mix'), or the average sales only ('avg').
 * Sum Sales ('sum'): the total sales of the months ticked (PAGO not added).
 */
export type SplitMethod = 'mix' | 'avg' | 'sum';
/** A person's sales contribution weight by the method. */
export const methodWeight = (m: SplitMethod | undefined, b: Bench | undefined): number =>
  (m === 'avg' ? Math.max(0, b?.avg ?? 0) : m === 'sum' ? Math.max(0, b?.sum ?? 0) : mixWeight(b));
/** The split kind of a method (the sales button). */
export const methodKind = (m: SplitMethod | undefined): SplitKind => m ?? 'mix';
/** The note under the split: the formula used. */
export const methodNote = (m: SplitMethod | undefined) => (m === 'avg' ? 'splitAvgNote' : m === 'sum' ? 'splitSumNote' : 'splitAllNote') as 'splitAllNote';
/** The method's dropdowns, beside the split button: Average Sales / Sum Sales, then (Average) with or without PAGO. */
export function MethodSelect({ value, onChange, id }: { value: SplitMethod; onChange: (m: SplitMethod) => void; id: string }) {
  useLang();
  const [lastAvg, setLastAvg] = useState<SplitMethod>(value === 'sum' ? 'mix' : value);
  return (
    <>
      <select value={value === 'sum' ? 'sum' : 'avg'} aria-label={tc('splitBasisAvg')} data-testid={`split-basis-${id}`} title={tc('splitBasisHelp')}
        onChange={(e) => { if (e.currentTarget.value === 'sum') { if (value !== 'sum') setLastAvg(value); onChange('sum'); } else onChange(lastAvg); }}>
        <option value="avg">{tc('splitBasisAvg')}</option>
        <option value="sum">{tc('splitBasisSum')}</option>
      </select>
      {value !== 'sum' && (
        <select value={value} aria-label={tc('splitMethod')} data-testid={`split-method-${id}`} title={tc('splitMethodHelp')} onChange={(e) => { setLastAvg(e.currentTarget.value as SplitMethod); onChange(e.currentTarget.value as SplitMethod); }}>
          <option value="mix">{tc('splitMethodMix')}</option>
          <option value="avg">{tc('splitMethodAvg')}</option>
        </select>
      )}
    </>
  );
}
/** A person's weight in a pack for a split kind. */
export function splitWeight(kind: SplitKind, b: Bench | undefined): number {
  if (!b) return 0;
  return kind === 'mix' ? mixWeight(b) : Math.max(0, (kind === 'sum' ? b.sum : b[kind]) ?? 0);
}

function teamSplit(kind: SplitKind, packs: string[], ws: Workspace, bench: BenchFn, totals: Record<string, number>, cat: Map<string, Category>): Record<string, Record<string, Grid>> {
  const people = ws.children;
  const w = (p: string, i: number) => splitWeight(kind, bench(p, i));
  const catW = (p: string, i: number) => packs.filter((x) => cat.get(x) === cat.get(p)).reduce((s, x) => s + w(x, i), 0);
  const next = toMatrix(packs, people.length, () => 0);
  for (const p of packs) {
    const ws1 = people.map((_c, i) => w(p, i));
    const ws2 = ws1.some((x) => x > 0) ? ws1 : people.map((_c, i) => catW(p, i));
    const ws3 = ws2.some((x) => x > 0) ? ws2 : people.map((c) => Math.max(0, c.starts[p] ?? 0));
    const ws4 = ws3.some((x) => x > 0) ? ws3 : people.map(() => 1);
    const per = largestRemainder(ws4.map((v, i) => ({ key: String(i), value: v })), Math.max(0, Math.round(totals[p] ?? 0)));
    people.forEach((_c, i) => { next.m![String(i)]![p] = per[String(i)] ?? 0; });
  }
  return next;
}

type SplitCtx = {
  ws: Workspace; packs: string[]; info: (p: string) => PackInfo; totals: Record<string, number>; bench: BenchFn;
  cat: Map<string, Category>; sub: (p: string) => string; cats: CatTargets;
  /** Every pack on the screen (with no target too): their sales count in a category's contribution. */
  allPacks?: string[];
  method?: SplitMethod;
};
/**
 * The numbers of a split by average sales (or previous targets) of the packs with a target: keep = the
 * packs only, each person keeping their category totals (the ones typed, when they add up); else the
 * whole target again, with the new category totals it makes (kept from then on as if typed).
 */
export function splitNumbers(kind: SplitKind, keep: boolean, x: SplitCtx): { values: Record<string, number[]>; cats?: CatTargets } {
  const { ws, packs, info, totals, bench, cat, sub, cats } = x;
  const people = ws.children;
  const next = teamSplit(kind, packs, ws, bench, totals, cat);
  if (keep) {
    const old = toMatrix(packs, people.length, (p, i) => fin(info(p).nums[i]));
    // A category with totals typed: each person gets the total typed (the packs by average sales), when
    // the totals typed add up to the category's target; else the packs as they are.
    const cols = memberCols(people.length);
    for (const c of new Set(packs.map((p) => cat.get(p) ?? 'LRB-Others'))) {
      if (!people.some((pc) => cats[pc.key]?.[c] !== undefined)) continue;
      const list = packs.filter((p) => (cat.get(p) ?? 'LRB-Others') === c);
      const want = people.map((pc, i) => cats[pc.key]?.[c] ?? list.reduce((a, p) => a + fin(info(p).nums[i]), 0));
      const t = structuredClone(next);
      if (!balancePacks(t, list, cols, totals, want)) continue;
      for (const [d, k] of cols) for (const p of list) old[d]![k]![p] = t[d]![k]![p] ?? 0;
    }
    keepCategoryTotals(next, old, Object.fromEntries(packs.map((p) => [p, totals[p] ?? 0])), cols, (p) => cat.get(p) ?? 'LRB-Others', sub);
  }
  const values = Object.fromEntries(packs.map((p) => [p, people.map((_c, i) => next.m![String(i)]![p] ?? 0)]));
  if (keep) return { values };
  return {
    values,
    cats: Object.fromEntries(people.map((pc, i) => {
      const g: Record<string, number> = {};
      for (const p of packs) { const c = cat.get(p) ?? 'LRB-Others'; g[c] = (g[c] ?? 0) + (values[p]![i] ?? 0); }
      return [pc.key, g];
    })),
  };
}

/**
 * By category first, then by pack, with (PAGO + average sales) ÷ 2: each category between the people by
 * their weight in it (a category with totals typed in `cats` keeps them), then each person's packs within
 * their category total. Returns the numbers and the category totals they make.
 */
export function catFirstNumbers(x: SplitCtx): { values: Record<string, number[]>; cats: CatTargets } {
  const { ws, packs, info, totals, bench, cat, cats } = x;
  const people = ws.children;
  const packSum = (who: number, c: Category) => packs.filter((p) => (cat.get(p) ?? 'LRB-Others') === c).reduce((a, p) => a + fin(info(p).nums[who]), 0);
  const next: CatTargets = Object.fromEntries(people.map((c) => [c.key, { ...(cats[c.key] ?? {}) }]));
  for (const c of CATEGORIES) {
    const list = packs.filter((p) => (cat.get(p) ?? 'LRB-Others') === c);
    if (!list.length || people.some((pc) => cats[pc.key]?.[c] !== undefined)) continue;
    // Each person's contribution in the category: (PAGO + average sales) ÷ 2 of all its packs, the packs
    // with sales but no target too (the same sums as the category table shows).
    const all = (x.allPacks ?? packs).filter((p) => (cat.get(p) ?? 'LRB-Others') === c);
    const w = people.map((_p, i) => methodWeight(x.method, sumBench(all.map((p) => bench(p, i)))));
    const per = splitByWeights(list.reduce((a, p) => a + Math.round(totals[p] ?? 0), 0), w, people.map((_p, i) => packSum(i, c)));
    people.forEach((pc, i) => { next[pc.key]![c] = per[i] ?? 0; });
  }
  const r = splitNumbers(methodKind(x.method), true, { ...x, cats: next });
  return { values: r.values, cats: next };
}

/** How many cells a split changes against the numbers on screen. */
export function changedCells(values: Record<string, number[]>, info: (p: string) => PackInfo): number {
  return Object.entries(values).reduce((n, [p, v]) => n + v.filter((x, i) => x !== fin(info(p).nums[i])).length, 0);
}

/**
 * Split by average sales or by previous targets (the ticked months), as on the CD screen. Above the category
 * table: everything is split again. Above the table by pack (keep): only the packs move, each person keeps
 * their category (sub category) totals. Each pack adds up to its locked target.
 */
export function SplitBar({ ws, codes, info, totals, editable, onApply, bench, keep, direct, cats = {}, onCats, onSplit, onSaveSplit, saving, method = 'mix', onMethod }: {
  method?: SplitMethod; onMethod?: (m: SplitMethod) => void;
  ws: Workspace; codes: string[]; info: (p: string) => PackInfo; totals: Record<string, number>;
  editable: boolean; onApply: (next: Record<string, string[]>) => void; bench?: BenchFn; keep?: boolean;
  /** "Directly by pack": each pack between the people by the formula, no category totals kept. */
  direct?: boolean;
  /** The category totals typed: the packs-only split splits them; the whole split replaces them. */
  cats?: CatTargets; onCats?: (next: CatTargets) => void;
  /** The split made: later shifts between people are measured from it (the threshold). */
  onSplit?: (values: Record<string, number[]>) => void;
  /** Directly by pack: "Save and split by pack" here (the category table is hidden). */
  onSaveSplit?: (values: Record<string, number[]> | null, cats?: CatTargets) => void; saving?: boolean;
}) {
  useLang();
  const { cat, sub } = usePackMeta(ws);
  const [msg, setMsg] = useState<{ bad: boolean; text: string } | null>(null);
  const people = ws.children;
  if (!editable || people.length < 2) return null;
  const packs = codes.filter((p) => (totals[p] ?? 0) > 0);
  const hasPrev = !!bench && packs.some((p) => people.some((_c, i) => (bench(p, i)?.prev ?? 0) > 0));
  function numbers(kind: SplitKind): { values: Record<string, number[]>; cats?: CatTargets } {
    const ctx = { ws, packs, info, totals, bench: bench!, cat, sub, cats, method };
    if (kind === 'mix') kind = methodKind(method);
    // Directly by pack: every pack by the formula, the category totals are what it gives (not kept).
    if (direct) return { values: splitNumbers(kind, false, ctx).values, cats: {} };
    // The whole target again, by category first, then by pack (the totals typed are replaced).
    if (!keep && kind !== 'prev') return catFirstNumbers({ ...ctx, cats: {}, allPacks: codes });
    return splitNumbers(kind, !!keep, ctx);
  }
  function run(kind: SplitKind, save?: boolean) {
    if (!bench) return;
    try {
      const r = numbers(kind);
      const n = changedCells(r.values, info);
      if (save) onSaveSplit?.(r.values, r.cats);
      else {
        onApply(Object.fromEntries(packs.map((p) => [p, r.values[p]!.map(fmtNum)])));
        if (r.cats) onCats?.(r.cats);
        onSplit?.(r.values);
      }
      setMsg({ bad: false, text: n ? tc('splitChanged', { n: fmtNum(n) }) : tc('splitSame') });
    } catch (e) {
      setMsg({ bad: true, text: tc('splitFailed', { e: e instanceof Error ? e.message : String(e) }) });
    }
  }
  const id = direct ? 'direct' : keep ? 'packs' : 'cat';
  return (
    <div class="toolbar cd-split-bar" data-testid={`split-bar-${id}`}>
      <b class="small">{tc(direct ? 'splitDirectTitle' : keep ? 'splitPacksTitle' : 'splitAllTitle')}</b>
      <button type="button" class="btn" disabled={!bench || !hasPrev} title={hasPrev ? undefined : tc('splitNoPrev')} data-testid={`split-prev-${id}`} onClick={() => run('prev')}>{tc('splitByPrev')}</button>
      <button type="button" class="btn split-sales" disabled={!bench} data-testid={`split-avg-${id}`} onClick={() => run('mix')}>{tc('splitAll')}</button>
      {onMethod && <MethodSelect value={method} onChange={onMethod} id={id} />}
      <span class="muted small" data-testid="split-note">{tc(methodNote(method))}</span>
      {!bench && <span class="muted small">{tc('splitNeedsBench')}</span>}
      {msg && <span class={`small ${msg.bad ? 'bad-text' : 'ok-text'}`} role="status" data-testid={`split-msg-${id}`}>{msg.text}</span>}
    </div>
  );
}

/** Shift cases of one pack from one team member to another: the pack's total stays. */
export function ShiftBar({ ws, codes, info, editable, onApply }: {
  ws: Workspace; codes: string[]; info: (p: string) => PackInfo; editable: boolean; onApply: (next: Record<string, string[]>) => void;
}) {
  useLang();
  const [sh, setSh] = useState<{ p: string; from: string; to: string; n: string }>({ p: '', from: '', to: '', n: '' });
  const people = ws.children;
  if (!editable || people.length < 2) return null;
  const from = sh.from === '' ? -1 : Number(sh.from);
  const to = sh.to === '' ? -1 : Number(sh.to);
  const n = Math.round(Number(sh.n.replace(/,/g, '')));
  const have = sh.p && from >= 0 ? fin(info(sh.p).nums[from]) : 0;
  const ok = !!sh.p && from >= 0 && to >= 0 && from !== to && Number.isFinite(n) && n > 0 && n <= have;
  const opt = (c: typeof people[number], i: number) => <option key={c.key} value={String(i)}>{c.label}{c.sub ? ` · ${c.sub}` : ''}{sh.p ? ` (${fmtNum(fin(info(sh.p).nums[i]))})` : ''}</option>;
  return (
    <div class="toolbar cd-pack-shift" data-testid="pack-shift">
      <b class="small">{tc('shiftTitle')}</b>
      <select value={sh.p} aria-label={tc('pack')} data-testid="shift-pack" onChange={(e) => setSh({ ...sh, p: e.currentTarget.value })}>
        <option value="">{tc('pack')}…</option>
        {codes.map((p) => <option key={p} value={p}>{p}</option>)}
      </select>
      <select value={sh.from} aria-label={tc('shiftFrom')} data-testid="shift-from" onChange={(e) => setSh({ ...sh, from: e.currentTarget.value })}>
        <option value="">{tc('shiftFrom')}…</option>{people.map(opt)}
      </select>
      <span>→</span>
      <select value={sh.to} aria-label={tc('shiftTo')} data-testid="shift-to" onChange={(e) => setSh({ ...sh, to: e.currentTarget.value })}>
        <option value="">{tc('shiftTo')}…</option>{people.map(opt)}
      </select>
      <input type="text" inputMode="numeric" style={{ width: '7em' }} value={sh.n} placeholder={tc('shiftCases')} aria-label={tc('shiftCases')} data-testid="shift-n" onInput={(e) => setSh({ ...sh, n: e.currentTarget.value })} />
      <button type="button" class="btn primary" data-testid="shift-apply" disabled={!ok} onClick={() => {
        onApply({ [sh.p]: info(sh.p).nums.map((x, i) => fmtNum(i === from ? fin(x) - n : i === to ? fin(x) + n : fin(x))) });
        setSh({ ...sh, n: '' });
      }}>{tc('shiftApply')}</button>
      {sh.p && from >= 0 && sh.n.trim() !== '' && n > have && <span class="small bad-text">{tc('shiftTooMany', { n: fmtNum(have) })}</span>}
      <span class="muted small">{tc('shiftHelpTeam')}</span>
    </div>
  );
}

/**
 * Step 1 of the distribution: by category. Each category opens to its sub
 * categories; type a new total for one person and the packs of that row are
 * rebalanced across the team (the pack totals stay locked).
 */
export function ByCategory({ ws, codes, info, totals, editable, onApply, bench, onSaveSplit, saving, cats = {}, onCats, catCheck, onReset, method = 'mix' }: {
  ws: Workspace; codes: string[]; info: (p: string) => PackInfo; totals: Record<string, number>;
  editable: boolean; onApply: (next: Record<string, string[]>) => void; bench?: BenchFn;
  /** Saves the draft: the category totals typed, split by pack over the team. */
  onSaveSplit?: (values: Record<string, number[]> | null, cats?: CatTargets) => void; saving?: boolean;
  /** The threshold on the category table: each category row with totals set (moved against its cap). */
  catCheck?: (c: Category) => PackCheck | undefined;
  /** Back to the numbers last saved, or to the starting target. */
  onReset?: (to: 'saved' | 'start') => void;
  method?: SplitMethod;
  /** The category totals typed per person (child key → category → cases): they stay as typed when packs change. */
  cats?: CatTargets; onCats?: (next: CatTargets) => void;
}) {
  useLang();
  const { cat, sub } = usePackMeta(ws);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [msg, setMsg] = useState<string | null>(null);
  const people = ws.children;
  if (people.length === 0) return null;
  // Packs with a target, and packs with no target but with sales (their sales count in the benchmarks).
  const sold = (p: string) => !!bench && people.some((_c, i) => { const b = bench(p, i); return !!b && (b.avg !== 0 || b.pago !== 0 || b.yago !== 0); });
  const inCat = (c: Category) => codes.filter((p) => (cat.get(p) ?? 'LRB-Others') === c && ((totals[p] ?? 0) > 0 || sold(p)));

  /** A person's cases in a category by pack, and the total typed for it (else the packs). */
  const packSum = (who: number, c: Category) => codes.filter((p) => (cat.get(p) ?? 'LRB-Others') === c).reduce((a, p) => a + fin(info(p).nums[who]), 0);
  const typed = (who: number, c: Category) => cats[people[who]!.key]?.[c];
  const catTotal = (who: number, c: Category) => typed(who, c) ?? packSum(who, c);

  /**
   * A new total for one person on a row: only that person's cells change (spread over the row's packs by
   * their current cases); the others stay. The Remaining column shows what is left to give, and the
   * threshold (cap) checks of each pack still apply.
   */
  function change(packs: string[], who: number, n: number, rowCat?: Category) {
    // The total typed is kept on the category table: a later change in the table by pack shows a variance
    // against it instead of changing it. A sub category row moves its category's total by the same amount.
    const c0 = rowCat ?? (cat.get(packs[0]!) ?? 'LRB-Others');
    const me = people[who]!.key;
    const before = packs.reduce((a, p) => a + fin(info(p).nums[who]), 0);
    const catNow = catTotal(who, c0);
    const nextCats: CatTargets = { ...cats, [me]: { ...(cats[me] ?? {}), [c0]: rowCat ? n : Math.max(0, catNow + (n - before)) } };
    onCats?.(nextCats);
    // Only packs with a target take a share (a pack with no target stays 0).
    if (packs.some((p) => (totals[p] ?? 0) > 0)) packs = packs.filter((p) => (totals[p] ?? 0) > 0);
    setErr(null);
    // The person's new total over the row's packs by their average sales of the months ticked, else their
    // current cases, else the pack targets.
    const avg = packs.map((p) => methodWeight(method, bench?.(p, who)));
    const cur = packs.map((p) => fin(info(p).nums[who]));
    const tw = packs.map((p) => totals[p] ?? 0);
    const w = avg.some((x) => x > 0) ? avg : cur.some((x) => x > 0) ? cur : tw.some((x) => x > 0) ? tw : packs.map(() => 1);
    const per = largestRemainder(packs.map((p, i) => ({ key: p, value: w[i]! })), Math.max(0, Math.round(n)));
    const next = Object.fromEntries(packs.map((p) => [p, info(p).nums.map((x, i) => (i === who ? per[p] ?? 0 : fin(x)))]));
    // Once the row adds up to its Target (Remaining 0): the packs are balanced so each pack keeps its target
    // (no Remaining in the table by pack) and every person keeps the total typed.
    const cols = memberCols(people.length);
    const m = toMatrix(packs, people.length, (p, i) => next[p]![i]!);
    // What each person should have on the row: for a category row the totals typed (the others' too), else the packs.
    const want = cols.map(([, c], i) => (rowCat && i !== who && nextCats[people[i]!.key]?.[rowCat] !== undefined
      ? nextCats[people[i]!.key]![rowCat]! : packs.reduce((s, p) => s + (m.m![c]![p] ?? 0), 0)));
    let out: Record<string, number[]> = Object.fromEntries(packs.map((p) => [p, next[p]!]));
    if (want.reduce((a, b) => a + b, 0) === packs.reduce((s, p) => s + Math.round(totals[p] ?? 0), 0)) {
      // The row adds up (Remaining 0): its packs by the team's average sales, each person keeping the total typed,
      // then the whole category as "Split by average sales" (packs only) does it, so that button changes nothing.
      const catList = codes.filter((p) => ((totals[p] ?? 0) > 0 || packs.includes(p)) && (cat.get(p) ?? 'LRB-Others') === (cat.get(packs[0]!) ?? 'LRB-Others'));
      const seed = bench ? teamSplit(methodKind(method), catList, ws, bench, totals, cat) : toMatrix(catList, people.length, (p, i) => (packs.includes(p) ? next[p]![i]! : fin(info(p).nums[i])));
      const row = structuredClone(seed);
      if (balancePacks(row, packs, cols, totals, want)) {
        const now = toMatrix(catList, people.length, (p, i) => (packs.includes(p) ? row.m![String(i)]![p] ?? 0 : fin(info(p).nums[i])));
        const fin2 = structuredClone(seed);
        keepCategoryTotals(fin2, now, Object.fromEntries(catList.map((p) => [p, totals[p] ?? 0])), cols, (p) => cat.get(p) ?? 'LRB-Others', sub);
        out = Object.fromEntries(catList.map((p) => [p, people.map((_c, i) => fin2.m![String(i)]![p] ?? 0)]));
      }
    }
    onApply(Object.fromEntries(Object.entries(out).map(([p, v]) => [p, v.map(fmtNum)])));
  }

  /**
   * Save and split by pack, by (PAGO + average sales) ÷ 2: first each category between the people (a
   * category with totals typed keeps them), then each person's packs within their category total.
   */
  function saveSplit() {
    if (!bench) return onSaveSplit?.(null);
    setErr(null);
    setMsg(null);
    try {
      const r = catFirstNumbers({ ws, packs: codes.filter((p) => (totals[p] ?? 0) > 0), info, totals, bench, cat, sub, cats, allPacks: codes, method });
      const n = changedCells(r.values, info);
      onSaveSplit?.(r.values, r.cats);
      setMsg(n ? tc('splitChanged', { n: fmtNum(n) }) : tc('splitSame'));
    } catch (e) {
      setErr(tc('splitFailed', { e: e instanceof Error ? e.message : String(e) }));
    }
  }

  const row = (key: string, label: preact.ComponentChild, packs: string[], cls: string, rowCat?: Category) => {
    const canEdit = editable;
    const tgt = packs.reduce((s, p) => s + (totals[p] ?? 0), 0);
    // A category row: each person's total typed (else their packs); a sub category row: the packs.
    const val = (i: number) => (rowCat ? catTotal(i, rowCat) : packs.reduce((s, p) => s + fin(info(p).nums[i]), 0));
    const rem = tgt - people.reduce((s, _c, i) => s + val(i), 0);
    const ck = rowCat ? catCheck?.(rowCat) : undefined;
    return (
      <tr key={key} class={cls}>
        <td>{label}</td>
        <td class="num">{fmtNum(tgt)}</td>
        <td class={`num cd-rem${rem ? ' bad' : ''}`} data-testid={`cat-rem-${key}`}><b>{rem > 0 ? '+' : ''}{fmtNum(rem)}</b></td>
        <td class="num" data-testid={`cat-moved-${key}`}>{ck ? <span class={`moved${ck.moved > ck.cap ? ' bad' : ''}`}>{`${fmtNum(ck.moved)} / ${fmtNum(ck.cap)}`}</span> : <span class="muted">—</span>}</td>
        {bench && <BenchCells v={tgt} b={sumBench(packs.flatMap((p) => people.map((_c, i) => bench(p, i))))} team />}
        {people.map((c, i) => {
          const v = val(i);
          // The table by pack against the total typed: what is still to add (+) or take off (-) in the packs.
          const gap = rowCat ? v - packSum(i, rowCat) : 0;
          return [
            <td key={c.key} class="num">
              {canEdit ? <NumCell value={v} label={`${key} ${c.label}`} onChange={(n) => change(packs, i, n, rowCat)} /> : fmtNum(v)}
              {gap !== 0 && <div class="small warn-text" data-testid={`cat-gap-${key}-${i}`} title={tc('catGapHelp')}>{tc('catGap', { n: `${gap > 0 ? '+' : ''}${fmtNum(gap)}` })}</div>}
            </td>,
            <td key={`s${c.key}`} class="num small" data-testid={`cat-share-${key}-${i}`}>{tgt > 0 ? `${(v / tgt * 100).toFixed(1)}%` : '—'}</td>,
            bench ? <BenchCells key={`b${c.key}`} v={v} b={sumBench(packs.map((p) => bench(p, i)))} /> : null,
          ];
        })}
      </tr>
    );
  };

  return (
    <section class="card cy-extra" data-testid="by-category">
      <div class="cy-section-head">
        <h2><span class="n">1</span> {tc('distByCategory')}</h2>
        <span class="muted small">{tc('distByCategoryHelp')}</span>
        {editable && onSaveSplit && (
          <span class="toolbar" style={{ gap: '6px' }}>
            <button type="button" class="btn primary" data-testid="cat-save-split" disabled={saving} title={tc('catSaveSplitHelp')} onClick={saveSplit}>{tc('catSaveSplit')}</button>
          </span>
        )}
        {editable && onReset && <button type="button" class="btn" data-testid="reset-saved" disabled={saving} title={tc('resetSavedHelp')} onClick={() => onReset('saved')}>{tc('resetSaved')}</button>}
        {editable && onReset && <button type="button" class="btn danger" data-testid="reset-start" disabled={saving} title={tc('resetStartHelp')} onClick={() => onReset('start')}>{tc('resetStart')}</button>}
      </div>
      {err && <div class="alert" role="alert">{err}</div>}
      {msg && <div class="small ok-text" role="status" data-testid="cat-split-msg">{msg}</div>}
      <TableWrap><table class="ad-table cy-table">
        <thead><tr><th>{tc('category')}</th><th class="num">{tc('target')}</th><th class="num" title={tc('cdRemainingHelp')}>{tc('cdRemaining')}</th><th class="num" title={tc('catMovedHelp')}>{t('dsColMoved')}</th>{bench && <BenchHead team />}{people.map((c) => [<th key={c.key} class="num"><bdi>{c.label}</bdi>{c.sub && <div class="muted small">{c.sub}</div>}</th>, <th key={`s${c.key}`} class="num share" title={tc('shareHelp')}>{tc('shareCol')}</th>, bench ? <BenchHead key={`b${c.key}`} /> : null])}</tr></thead>
        <tbody>{CATEGORIES.flatMap((c) => {
          const packs = inCat(c);
          if (!packs.length) return [];
          const subs = subsOf(c, packs, sub);
          const expandable = subs.length > 1 || (subs.length === 1 && subs[0] !== c);
          const isOpen = open.has(c);
          const label = expandable
            ? <button type="button" class="btn link" aria-expanded={isOpen} onClick={() => { const n = new Set(open); if (isOpen) n.delete(c); else n.add(c); setOpen(n); }}>{isOpen ? '▾' : '▸'} {c}</button>
            : c;
          return [
            row(c, label, packs, 'sub l1', c),
            ...(isOpen ? subs.map((s) => row(`${c}/${s}`, <span style={{ paddingInlineStart: '18px' }}>{s}</span>, packs.filter((p) => sub(p) === s), '')) : []),
          ];
        })}</tbody>
      </table></TableWrap>
    </section>
  );
}

/** Supervisor: assign the salesman ID of each route under them for this month (goes into the final target export). */
export function SalesmanPanel({ ws, mid, onChanged }: { ws: Workspace; mid: string; onChanged: () => void }) {
  useLang();
  const routes = ws.children.filter((c) => c.key.startsWith('l:'));
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  if (!routes.length) return null;
  const changed = routes.filter((c) => edits[c.key] !== undefined && edits[c.key]!.trim() !== (c.sub ?? ''));
  const missing = routes.filter((c) => !(edits[c.key] ?? c.sub ?? '').trim()).length;
  async function saveAll() {
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      for (const c of changed) await api('PUT', `/api/months/${mid}/leaves/${c.key.slice(2)}/salesman`, { salesmanId: edits[c.key] ?? '' });
      setMsg(tc('salesmanSaved'));
      setEdits({});
      onChanged();
    } catch (x) {
      setErr(errText(x));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section class="card cy-extra" data-testid="salesmen">
      <div class="cy-section-head">
        <h2>{tc('salesmenTitle')}</h2>
        <span class="muted small">{tc('salesmenHelp')}</span>
      </div>
      {missing > 0 && <p class="banner warn small">{tc('salesmenMissing', { n: missing })}</p>}
      {msg && <div class="banner ok" role="status">{msg}</div>}
      {err && <div class="alert" role="alert">{err}</div>}
      <TableWrap class="cy-fit"><table class="ad-table cy-table">
        <thead><tr><th>{tc('route')}</th><th>{tc('salesman')}</th></tr></thead>
        <tbody>{routes.map((c) => (
          <tr key={c.key}>
            <td><bdi>{c.label}</bdi></td>
            <td><input class="cy-repid" value={edits[c.key] ?? c.sub ?? ''} placeholder={tc('salesmanPh')} aria-label={`${tc('salesman')} ${c.label}`} onInput={(e) => setEdits({ ...edits, [c.key]: e.currentTarget.value })} /></td>
          </tr>
        ))}</tbody>
      </table></TableWrap>
      <div class="actions">
        <button type="button" class="btn primary" data-testid="salesmen-save" disabled={busy || !changed.length} onClick={() => void saveAll()}>{tc('salesmenSave', { n: changed.length })}</button>
      </div>
    </section>
  );
}

/**
 * Download Excel: the category table (category and sub category rows) and the table by pack, each person
 * with their cases, share % and the sales benchmarks (average sales of the months ticked, PAGO, YAGO).
 */
export function DownloadTables({ ws, codes, info, totals, bench, cats = {} }: {
  ws: Workspace; codes: string[]; info: (p: string) => PackInfo; totals: Record<string, number>; bench?: BenchFn; cats?: CatTargets;
}) {
  useLang();
  const { cat, sub } = usePackMeta(ws);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const people = ws.children;
  const r1 = (x: number) => Math.round(x * 10) / 10;
  const personCols = (name: string) => [name, `${name} · ${tc('shareCol')} %`, ...(bench ? [`${name} · ${tc('avgSales')}`, `${name} · PAGO`, `${name} · YAGO`] : [])];
  const head = (first: string[]) => [...first, tc('target'), ...(bench ? [tc('avgSales'), 'PAGO', 'YAGO'] : []), ...people.flatMap((c) => personCols(c.sub ? `${c.label} (${c.sub})` : c.label))];
  // The header colours as on screen: navy, Share light blue, the sales columns light amber.
  const kinds = (n: number): HeadKind[] => [...Array<HeadKind>(n + 1).fill('main'), ...(bench ? Array<HeadKind>(3).fill('bench') : []),
    ...people.flatMap((): HeadKind[] => ['main', 'share', ...(bench ? Array<HeadKind>(3).fill('bench') : [])])];
  const isBold = (r: (string | number)[]) => r[0] === tc('total') || r[1] === '';
  const benchCells = (b: Bench) => (bench ? [Math.round(b.avg), Math.round(b.pago), Math.round(b.yago)] : []);
  const line = (first: string[], packs: string[], val: (i: number) => number) => {
    const tgt = packs.reduce((a, p) => a + (totals[p] ?? 0), 0);
    return [...first, tgt, ...benchCells(sumBench(packs.flatMap((p) => people.map((_c, i) => bench?.(p, i))))),
      ...people.flatMap((_c, i) => { const v = val(i); return [v, tgt > 0 ? r1(v / tgt * 100) : 0, ...benchCells(sumBench(packs.map((p) => bench?.(p, i))))]; })];
  };
  async function download() {
    setBusy(true);
    setErr(null);
    try {
      const sum = (packs: string[], i: number) => packs.reduce((a, p) => a + fin(info(p).nums[i]), 0);
      const catRows: (string | number)[][] = [];
      const packRows: (string | number)[][] = [];
      for (const c of CATEGORIES) {
        const packs = codes.filter((p) => (cat.get(p) ?? 'LRB-Others') === c && ((totals[p] ?? 0) > 0 || people.some((_c, i) => fin(info(p).nums[i]) !== 0)));
        if (!packs.length) continue;
        catRows.push(line([c, ''], packs, (i) => cats[people[i]!.key]?.[c] ?? sum(packs, i)));
        const subs = subsOf(c, packs, sub);
        if (subs.length > 1 || (subs.length === 1 && subs[0] !== c)) {
          for (const s of subs) { const list = packs.filter((p) => sub(p) === s); catRows.push(line([c, s], list, (i) => sum(list, i))); }
        }
        for (const p of packs) packRows.push(line([c, sub(p), p], [p], (i) => fin(info(p).nums[i])));
      }
      catRows.push(line([tc('total'), ''], codes, (i) => sum(codes, i)));
      packRows.push(line([tc('total'), '', ''], codes, (i) => sum(codes, i)));
      const name = `${ws.month.period}_${ws.node.name}`.replace(/[^\p{L}\p{N}_-]+/gu, '_');
      await writeXlsxSheets(`target_${name}.xlsx`, [
        { name: tc('distByCategory'), columns: head([tc('category'), tc('subCategory')]), kinds: kinds(2), rows: catRows, bold: isBold },
        { name: tc('distByPack'), columns: head([tc('category'), tc('subCategory'), tc('pack')]), kinds: kinds(3), rows: packRows, bold: (r) => r[0] === tc('total') },
      ]);
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <span class="toolbar" style={{ gap: '6px' }}>
      <button type="button" class="btn" data-testid="dist-download" disabled={busy} title={tc('distDownloadHelp')} onClick={() => void download()}>{tc('distDownload')}</button>
      {err && <span class="small bad-text" role="alert">{err}</span>}
    </span>
  );
}

/**
 * "Target Based on Commission Category": the target and each team member's cases added up by the
 * commission category of the packs (Admin › Packs, "OIC Target Based Category"). Read only: the
 * numbers are the ones of the table by pack.
 */
export function CommissionView({ ws, codes, info, totals }: {
  ws: Workspace; codes: string[]; info: (p: string) => PackInfo; totals: Record<string, number>;
}) {
  useLang();
  const meta = useAsync(() => api<PackMeta>('GET', '/api/data/packs-sub'), []);
  const [open, setOpen] = useState(false);
  const people = ws.children;
  const none = tc('commNone');
  const rows = useMemo(() => {
    const by = new Map<string, string[]>();
    for (const p of codes) {
      if (!(totals[p] ?? 0) && !info(p).nums.some((n) => fin(n))) continue;
      const c = meta.data?.[p]?.comm || none;
      if (!by.has(c)) by.set(c, []);
      by.get(c)!.push(p);
    }
    return [...by.entries()].sort((a, b) => (a[0] === none ? 1 : b[0] === none ? -1 : 0));
  }, [codes, info, totals, meta.data, none]);
  const sumT = (ps: string[]) => ps.reduce((a, p) => a + (totals[p] ?? 0), 0);
  const sumM = (ps: string[], i: number) => ps.reduce((a, p) => a + fin(info(p).nums[i]), 0);
  const all = rows.flatMap(([, ps]) => ps);
  return (
    <>
      <div class="toolbar">
        <button type="button" class={`btn${open ? ' primary' : ''}`} aria-pressed={open} data-testid="comm-toggle" onClick={() => setOpen(!open)}>{tc('commTitle')}</button>
        {open && <span class="muted small">{tc('commHelp')}</span>}
      </div>
      {open && (
        <TableWrap>
          <table class="cy-table" data-testid="comm-table">
            <thead><tr><th>{tc('commCol')}</th><th class="num">{tc('commPacks')}</th><th class="num">{t('dsColTarget')}</th>{people.map((c) => <th key={c.key} class="num">{c.label}</th>)}</tr></thead>
            <tbody>
              {rows.map(([c, ps]) => (
                <tr key={c} data-testid="comm-row"><td><b>{c}</b></td><td class="num small muted" title={ps.join(', ')}>{ps.length}</td><td class="num"><b>{fmtNum(sumT(ps))}</b></td>
                  {people.map((p, i) => <td key={p.key} class="num">{fmtNum(sumM(ps, i))}</td>)}</tr>
              ))}
              <tr class="sub l1"><td><b>{tc('totalLrb')}</b></td><td class="num small muted">{all.length}</td><td class="num"><b>{fmtNum(sumT(all))}</b></td>
                {people.map((p, i) => <td key={p.key} class="num"><b>{fmtNum(sumM(all, i))}</b></td>)}</tr>
            </tbody>
          </table>
        </TableWrap>
      )}
    </>
  );
}
