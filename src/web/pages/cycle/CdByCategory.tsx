import type { ComponentChildren } from 'preact';
// The CD's "Distribute by category" (as on the Head of Department screen):
// categories open to their sub categories, one column per Head with Avg
// sales, PAGO and YAGO. Typing a Head's (or a channel's) total for a row
// changes only that cell (over the row's packs, by their current cases); the
// Target stays and the Remaining column shows what is left to give.
import { useEffect, useRef, useState } from 'preact/hooks';
import { CATEGORIES, type Category } from '../../../shared/calc';
import { isCans, subsOf } from '../../../shared/calc/packs';
import { largestRemainder } from '../../../shared/rounding';
import type { CdWork } from '../../../shared/calc/cd';
import { errText } from '../../components/AdminBits';
import { fmtNum, useLang } from '../../i18n';
import { balancePacks, deptPack, keepCategoryTotals, rescalePack, type Grid } from '../../cycle/compute';
import { tc } from '../../cycle/i18n';
import { NumCell } from '../../cycle/ui';
import { BenchCells, BenchHead, sumBench } from './DistributeExtras';
import { TableWrap } from '../../components/TableWrap';

type Bench = { avg: number; pago: number; yago: number };
export type CdHead = { id: string; name: string; chans: string[] };
type Snap = { nt: Grid; dm: CdWork['dm'] };

/** A Head's new cases of one pack spread over its channels (in proportion to the current cases, else evenly). */
function spread(cur: Record<string, Grid>, chans: string[], p: string, v: number): Record<string, number> {
  const old = chans.map((c) => cur[c]?.[p] ?? 0);
  const any = old.some((x) => x > 0);
  const r = largestRemainder(chans.map((c, i) => ({ key: c, value: any ? old[i]! : 1 })), v);
  return Object.fromEntries(chans.map((c) => [c, r[c] ?? 0]));
}

export function CdByCategory({ monthCols = [], work, heads, cats, subOf, bench, company, salesPacks = [], chanBench, editable, targetEditable = editable, setWork, saved, uploaded, salesSplit, onSaveSplit, saving, splitBar, showBench, onShowBench }: {
  /** Save and split by pack: the packs split by sales contribution within the category totals, then saved. */
  onSaveSplit?: () => void; saving?: boolean; splitBar?: ComponentChildren;
  /** The split of some packs by the average sales of the months picked: how the packs of a row are spread. */
  salesSplit?: (nt: Grid) => CdWork['dm'];
  /** The target as last saved (what Reset goes back to). */
  saved: CdWork; uploaded: Grid; work: CdWork; heads: CdHead[]; cats: Map<string, Category>; subOf: (p: string) => string;
  bench: (p: string, head: CdHead) => Bench;
  /** The whole company's sales of a pack (every route, also routes no longer in the hierarchy): the Target column's benchmark. */
  company?: (p: string) => Bench;
  /** Every pack with sales: packs with no target this month still count in the sales columns. */
  salesPacks?: string[];
  /** One channel's sales of a pack (a Head with several channels shows each, e.g. MT, MT SSV, MT Bulk, beside its total). */
  chanBench?: (p: string, headId: string, channel: string) => Bench;
  monthCols?: { m: string; g: Record<string, number> }[];
  editable: boolean; targetEditable?: boolean; setWork: (w: CdWork) => void;
  /** "Show average sales, YAGO and PAGO", when the page keeps it (the table by pack follows it too). */
  showBench?: boolean; onShowBench?: (on: boolean) => void;
}) {
  useLang();
  const [err, setErr] = useState<string | null>(null);
  // Every category open: Total CSD, CAN, SSNR, MSPET, PMIX, Water, LRB Others, LIT, LRB Others Remaining.
  const [open, setOpen] = useState<Set<string>>(new Set(CATEGORIES));
  const [upPct, setUpPct] = useState('');
  const [upScope, setUpScope] = useState<'all' | Category>('all');
  const [ownB, setOwnB] = useState(() => { try { return localStorage.getItem('cd-cat-bench') !== '0'; } catch { return true; } });
  const showB = showBench ?? ownB;
  const toggleB = (on: boolean) => { if (onShowBench) onShowBench(on); else { setOwnB(on); try { localStorage.setItem('cd-cat-bench', on ? '1' : '0'); } catch { /* ignore */ } } };
  // What Reset goes back to: the target and split as last saved (before the first save: the split as first made).
  const [first] = useState<Snap>(() => ({ nt: { ...work.nt }, dm: structuredClone(work.dm) }));
  const base: Snap = Object.keys(saved.dm).length ? { nt: saved.nt, dm: saved.dm } : first;
  // Before the first uplift (since the last Reset uplift): what Reset uplift goes back to.
  const [preUp, setPreUp] = useState<{ snap: Snap; packs: string[] } | null>(null);
  const packs = Object.keys(work.nt).filter((p) => (work.nt[p] ?? 0) > 0 || (base.nt[p] ?? 0) > 0);
  const inCat = (c: Category) => packs.filter((p) => (cats.get(p) ?? 'LRB-Others') === c);
  // The sales columns: the row's packs plus the packs of the same group that sold but have no target now.
  const extra = salesPacks.filter((p) => !packs.includes(p));
  const withSales = (list: string[], key: string) => {
    if (key === 'all') return [...list, ...extra];
    const [c, sub] = key.split('/');
    // CAN: the can packs of SSNR.
    const inSub = (p: string) => (sub === undefined || (sub === 'CAN' ? subOf(p) === 'SSNR' && isCans(p) : subOf(p) === sub));
    return [...list, ...extra.filter((p) => (cats.get(p) ?? 'LRB-Others') === c && inSub(p))];
  };
  const val = (p: string, h: CdHead) => deptPack(work.dm, h.id, p);
  // The category totals typed (they stay when packs change in the table by pack; the difference shows as a variance).
  const catT = work.catT ?? {};
  /** The category total typed, while its packs are in the table. */
  const fixOf = (c: string): number | undefined => (inCat(c as Category).length ? work.catFix?.[c] : undefined);
  const chanSum = (h: CdHead, c: string, list: string[]) => list.reduce((s, p) => s + (work.dm[h.id]?.[c]?.[p] ?? 0), 0);
  const isCat = (key: string): key is Category => (CATEGORIES as readonly string[]).includes(key);
  /** What a Head's channel shows on a row: on a category row the total typed (else its packs); the Total row adds the categories. */
  const shown = (h: CdHead, c: string, key: string, list: string[]): number => {
    if (isCat(key)) return catT[h.id]?.[c]?.[key] ?? chanSum(h, c, list);
    if (key === 'all') return CATEGORIES.reduce((s, cat) => { const l2 = list.filter((p) => (cats.get(p) ?? 'LRB-Others') === cat); return l2.length ? s + shown(h, c, cat, l2) : s; }, 0);
    return chanSum(h, c, list);
  };
  const shownHead = (h: CdHead, key: string, list: string[]) => h.chans.reduce((s, c) => s + shown(h, c, key, list), 0);
  /** The category totals typed, without the categories of these packs (their totals follow the packs again). */
  const dropCatT = (list: string[] | null, from: CdWork['catT'] = catT): CdWork['catT'] => {
    if (!list || !from) return undefined;
    const gone = new Set(list.map((p) => cats.get(p) ?? 'LRB-Others'));
    const out: NonNullable<CdWork['catT']> = {};
    for (const [d, ch] of Object.entries(from)) for (const [c, g] of Object.entries(ch)) {
      const kept = Object.fromEntries(Object.entries(g).filter(([k]) => !gone.has(k as Category)));
      if (Object.keys(kept).length) ((out[d] ??= {})[c] = kept);
    }
    return Object.keys(out).length ? out : undefined;
  };
  // Heads with several channels: their channels show beside the Head's total (Total MT = MT + MT SSV + MT Bulk).
  const split = (h: CdHead) => !!chanBench && h.chans.length > 1;
  const headBench = (p: string, h: CdHead) => (split(h) ? sumBench(h.chans.map((c) => chanBench!(p, h.id, c))) : bench(p, h));

  /**
   * A new total for one Head (or one of its channels) on a row: only that column changes, spread over the
   * row's packs by their current cases. The Target stays as it is; the Remaining column shows what is left
   * to give (Target - all Heads), for the CD to add where it is needed.
   */
  function setCol(list: string[], h: CdHead, c: string | null, n: number, key = '') {
    setErr(null);
    const before = Object.fromEntries(h.chans.map((ch) => [ch, chanSum(h, ch, list)]));
    const cur = list.map((p) => (c === null ? val(p, h) : (work.dm[h.id]?.[c]?.[p] ?? 0)));
    const any = cur.some((x) => x > 0);
    const tw = list.map((p) => work.nt[p] ?? 0);
    const anyT = tw.some((x) => x > 0);
    const per = largestRemainder(list.map((p, i) => ({ key: p, value: any ? cur[i]! : anyT ? tw[i]! : 1 })), Math.max(0, Math.round(n)));
    const dm = structuredClone(work.dm);
    for (const p of list) {
      const v = per[p] ?? 0;
      if (c !== null) ((dm[h.id] ??= {})[c] ??= {})[p] = v;
      else for (const [ch, x] of Object.entries(spread(dm[h.id] ?? {}, h.chans, p, v))) ((dm[h.id] ??= {})[ch] ??= {})[p] = x;
    }
    // Once the row's columns add up to its Target (Remaining 0): the packs are balanced so each keeps its target
    // (no variance in the table by pack) and every column keeps the total typed.
    matchPacks(dm, list);
    // The category totals typed: a category row keeps what was typed (each channel of the column); a sub
    // category row moves its category's total typed by the same amount; the Total row sets every category.
    const next: NonNullable<CdWork['catT']> = structuredClone(catT);
    const after = (ch: string, l2: string[]) => l2.reduce((s, p) => s + (dm[h.id]?.[ch]?.[p] ?? 0), 0);
    const chans = c === null ? h.chans : [c];
    for (const ch of chans) {
      const g = ((next[h.id] ??= {})[ch] ??= {});
      if (isCat(key)) g[key] = after(ch, list);
      else if (key === 'all') for (const cat of CATEGORIES) { const l2 = list.filter((p) => (cats.get(p) ?? 'LRB-Others') === cat); if (l2.length) g[cat] = after(ch, l2); }
      else {
        const cat = cats.get(list[0]!) ?? 'LRB-Others';
        if (g[cat] !== undefined) g[cat] = Math.max(0, g[cat]! + after(ch, list) - (before[ch] ?? 0));
      }
    }
    setWork({ ...work, dm, catT: next });
  }

  /**
   * A row whose Heads add up to its Target: its packs spread by the average sales of the months picked (the
   * default split), each Head & channel keeping the row's total and each pack its target. The same numbers
   * as "Split by average sales" (packs only), so pressing it again changes nothing.
   */
  function matchPacks(dm: CdWork['dm'], list: string[]) {
    const want = cols.map(([d, c]) => list.reduce((s, p) => s + Math.max(0, Math.round(dm[d]?.[c]?.[p] ?? 0)), 0));
    if (want.reduce((a, b) => a + b, 0) !== list.reduce((s, p) => s + Math.max(0, Math.round(work.nt[p] ?? 0)), 0)) return;
    if (!salesSplit || !list.length) { balancePacks(dm, list, cols, work.nt); return; }
    const put = (from: CdWork['dm'], packs: string[]) => {
      for (const [d, c] of cols) for (const p of packs) { const v = from[d]?.[c]?.[p] ?? 0; if (v || dm[d]?.[c]?.[p] !== undefined) ((dm[d] ??= {})[c] ??= {})[p] = v; }
    };
    // The row: its packs by the average sales, each column keeping the row's total.
    const seed = salesSplit(work.nt);
    const row = structuredClone(seed);
    if (!balancePacks(row, list, cols, work.nt, want)) return;
    put(row, list);
    // Then the whole category the way "Split by average sales" (packs only) does it, so that button changes nothing.
    const catList = inCat(cats.get(list[0]!) ?? 'LRB-Others');
    const next = structuredClone(seed);
    keepCategoryTotals(next, dm, Object.fromEntries(catList.map((p) => [p, work.nt[p] ?? 0])), cols, (p) => cats.get(p) ?? 'LRB-Others', subOf);
    put(next, catList);
  }
  /** Every Head & channel cell column. */
  const cols: [string, string][] = heads.flatMap((h) => h.chans.map((c): [string, string] => [h.id, c]));
  const packOff = (p: string) => (work.nt[p] ?? 0) !== heads.reduce((t, h) => t + val(p, h), 0);
  /** Each category whose Heads add up to its Target: its packs balanced to their targets (columns kept). */
  function balanceAll() {
    setErr(null);
    const dm = structuredClone(work.dm);
    for (const c of CATEGORIES) { const list = inCat(c); if (list.some(packOff)) matchPacks(dm, list); }
    setWork({ ...work, dm });
  }
  const catRem = (list: string[]) => list.reduce((s, p) => s + (work.nt[p] ?? 0) - heads.reduce((t, h) => t + val(p, h), 0), 0);
  const fixable = CATEGORIES.some((c) => { const list = inCat(c); return list.some(packOff) && catRem(list) === 0; });
  // On opening: a category whose Heads add up to its Target has its packs matched to their targets (a split
  // typed before this rule), so the table by pack shows no variance. Later edits in the table by pack stay as typed.
  const tried = useRef('');
  useEffect(() => {
    if (!editable || !fixable) return;
    if (tried.current) return;
    tried.current = 'done';
    balanceAll();
  });

  /** A new total for a group of packs: spread over its packs (by their target), each pack keeps its split by Head and channel. */
  function setTotal(list0: string[], n: number, bySales = false, key = '') {
    setErr(null);
    setWork(spreadTotal(work, list0, n, bySales, key));
  }
  function spreadTotal(work: CdWork, list0: string[], n: number, bySales: boolean, key: string): CdWork {
    // A total typed on a row: every pack of the row with sales counts (a pack with sales and no target gets one),
    // so each pack's share is its sales over the row's whole sales, as the Avg sales column shows it.
    const list = bySales && key && company ? withSales(list0, key) : list0;
    const cur = list.map((p) => work.nt[p] ?? 0);
    const any = cur.some((x) => x > 0);
    // A total typed on the row: its packs by their average sales of the months picked (else their target now).
    const avg = bySales && company ? list.map((p) => Math.max(0, company(p).avg)) : [];
    const w = avg.some((x) => x > 0) ? avg : any ? cur : list.map(() => 1);
    const per = largestRemainder(list.map((p, i) => ({ key: p, value: w[i]! })), Math.max(0, Math.round(n)));
    const dm = structuredClone(work.dm);
    const nt = { ...work.nt };
    // A total typed on the row: each pack's new target goes to the Heads by their sales contribution of that pack.
    const done = new Set<string>();
    if (bySales && salesSplit) {
      const sp = salesSplit(Object.fromEntries(list.map((p) => [p, per[p] ?? 0])));
      for (const p of list) {
        const v = per[p] ?? 0;
        const got = heads.reduce((a, h) => a + h.chans.reduce((b, c) => b + (sp[h.id]?.[c]?.[p] ?? 0), 0), 0);
        if (got !== v) continue; // no sales of this pack: it keeps its split, resized below
        for (const h of heads) for (const c of h.chans) {
          const x = sp[h.id]?.[c]?.[p] ?? 0;
          if (x || dm[h.id]?.[c]?.[p] !== undefined) ((dm[h.id] ??= {})[c] ??= {})[p] = x;
        }
        nt[p] = v;
        done.add(p);
      }
    }
    for (const p of list) {
      const v = per[p] ?? 0;
      if (done.has(p) || v === (work.nt[p] ?? 0)) continue;
      // A pack with no split yet goes to the Heads evenly (first channel of each).
      if (!heads.some((h) => deptPack(dm, h.id, p) > 0)) heads.forEach((h) => { const c = h.chans[0]; if (c) ((dm[h.id] ??= {})[c] ??= {})[p] = 1; });
      rescalePack(dm, p, v);
      nt[p] = v;
    }
    // The category row typed (Total CSD…): its total stays as typed when a sub row is changed later.
    // A sub row (CAN, SSNR…) keeps the category total; any other change (uplift) drops it.
    const fix = { ...(work.catFix ?? {}) };
    if (isCat(key)) fix[key] = Math.max(0, Math.round(n));
    // A sub row changed first: its category keeps the total it had before.
    else if (key.includes('/')) { const c = key.split('/')[0]!; fix[c] ??= inCat(c as Category).reduce((a, p) => a + (work.nt[p] ?? 0), 0); }
    else if (!key.includes('/')) for (const p of list) delete fix[cats.get(p) ?? 'LRB-Others'];
    return { ...work, nt, splitNt: { ...nt }, dm, catT: dropCatT(list, work.catT), catFix: fix };
  }
  function uplift() {
    const pct = Number(upPct.replace(',', '.'));
    if (!Number.isFinite(pct) || pct === 0) return;
    const list = upScope === 'all' ? packs : inCat(upScope);
    const tgt = list.reduce((s, p) => s + (work.nt[p] ?? 0), 0);
    setPreUp(preUp ? { snap: preUp.snap, packs: [...new Set([...preUp.packs, ...list])] } : { snap: { nt: { ...work.nt }, dm: structuredClone(work.dm) }, packs: list });
    setTotal(list, tgt * (1 + pct / 100));
    setUpPct('');
  }
  /** The packs given back to their target and split in the snapshot. */
  function restore(list: string[], snap: Snap) {
    setErr(null);
    const dm = structuredClone(work.dm);
    const nt = { ...work.nt };
    for (const p of list) {
      for (const ch of Object.values(dm)) for (const g of Object.values(ch)) delete g[p];
      for (const [d, ch] of Object.entries(snap.dm)) for (const [c, g] of Object.entries(ch)) if (p in g) ((dm[d] ??= {})[c] ??= {})[p] = g[p]!;
      nt[p] = snap.nt[p] ?? 0;
    }
    const fix = { ...(work.catFix ?? {}) };
    for (const p of list) delete fix[cats.get(p) ?? 'LRB-Others'];
    setWork({ ...work, nt, splitNt: { ...nt }, dm, catT: dropCatT(list), catFix: fix });
  }
  /**
   * Every category back: each pack to the uploaded target (else the target last saved) and its split by Head
   * and channel back to the split last saved (before the first save: as first made), resized to that target.
   */
  function resetAll() {
    setErr(null);
    const hasUp = Object.keys(uploaded).length > 0;
    const list = [...new Set([...Object.keys(work.nt), ...Object.keys(uploaded), ...Object.keys(base.nt)])];
    const dm = structuredClone(work.dm);
    const nt = { ...work.nt };
    for (const p of list) {
      const v = Math.max(0, Math.round(hasUp ? uploaded[p] ?? 0 : base.nt[p] ?? 0));
      for (const ch of Object.values(dm)) for (const g of Object.values(ch)) delete g[p];
      for (const [d, ch] of Object.entries(base.dm)) for (const [c, g] of Object.entries(ch)) if (p in g) ((dm[d] ??= {})[c] ??= {})[p] = g[p]!;
      if (v > 0 && !heads.some((h) => deptPack(dm, h.id, p) > 0)) heads.forEach((h) => { const c = h.chans[0]; if (c) ((dm[h.id] ??= {})[c] ??= {})[p] = 1; });
      if (v !== heads.reduce((a, h) => a + deptPack(dm, h.id, p), 0)) rescalePack(dm, p, v);
      nt[p] = v;
    }
    setPreUp(null);
    // A category total typed (Total CSD…) stays: spread again over its packs by sales contribution.
    let w: CdWork = { ...work, nt, splitNt: { ...nt }, dm, catT: undefined, catFix: undefined };
    for (const c of CATEGORIES) { const f = fixOf(c); if (f !== undefined) w = spreadTotal(w, inCat(c), f, true, c); }
    setWork(w);
  }
  const offUploaded = () => (Object.keys(uploaded).length > 0 && [...new Set([...Object.keys(work.nt), ...Object.keys(uploaded)])].some((p) => (work.nt[p] ?? 0) !== Math.round(uploaded[p] ?? 0)))
    || changed([...new Set([...Object.keys(work.nt), ...Object.keys(base.nt)])]);
  function resetUplift() {
    if (!preUp) return;
    restore(preUp.packs, preUp.snap);
    setPreUp(null);
  }
  const catTouched = (list: string[]) => { const set = new Set(list.map((p) => cats.get(p) ?? 'LRB-Others')); return Object.values(catT).some((ch) => Object.values(ch).some((g) => Object.keys(g).some((k) => set.has(k as Category)))); };
  const changed = (list: string[]) => catTouched(list) || list.some((p) => (work.nt[p] ?? 0) !== (base.nt[p] ?? 0) || heads.some((h) => val(p, h) !== deptPack(base.dm, h.id, p)));

  const row = (key: string, label: preact.ComponentChild, list: string[], cls: string, reset = false) => {
    const sum = list.reduce((s, p) => s + (work.nt[p] ?? 0), 0);
    // A category total typed (Total CSD…) stays; the cases still to reach it show under it.
    const fixed = isCat(key) ? fixOf(key) : key === 'all' && CATEGORIES.some((c) => fixOf(c) !== undefined)
      ? CATEGORIES.reduce((s, c) => s + (fixOf(c) ?? inCat(c).reduce((a, p) => a + (work.nt[p] ?? 0), 0)), 0) : undefined;
    const tgt = fixed ?? sum;
    const left = fixed === undefined ? 0 : fixed - sum;
    // The row's share: a sub row (CAN, SSNR…) of its category total, a category of the whole total.
    const catTgt = (c: string) => fixOf(c) ?? inCat(c as Category).reduce((a, p) => a + (work.nt[p] ?? 0), 0);
    const of = key === 'all' ? tgt : isCat(key) ? CATEGORIES.reduce((a, c) => a + catTgt(c), 0) : catTgt(key.split('/')[0]!);
    const bl = withSales(list, key);
    // Each Head's (channel's) share of the row's target.
    const share = (v: number) => (tgt > 0 ? `${(v / tgt * 100).toFixed(1)}%` : '—');
    return (
      <tr key={key} class={cls}>
        <td>{label}</td>
        <td class="num">{targetEditable ? <NumCell value={tgt} sameFires label={`${key} ${tc('target')}`} onChange={(n) => setTotal(list, n, true, key)} /> : fmtNum(tgt)}
          {left !== 0 && <div class="small warn-text" data-testid={`cat-left-${key}`} title={tc('catLeftHelp')}>{tc(left > 0 ? 'catLeft' : 'catOver', { n: fmtNum(Math.abs(left)) })}</div>}</td>
        <td class="num small" data-testid={`cat-of-${key}`}>{of > 0 ? `${((key.includes('/') ? sum : tgt) / of * 100).toFixed(1)}%` : '—'}</td>
        {(() => { const rem = sum - heads.reduce((t, h) => t + shownHead(h, key, list), 0); return <td class={`num cd-rem${rem ? ' bad' : ''}`} data-testid={`cat-rem-${key}`}><b>{rem > 0 ? '+' : ''}{fmtNum(rem)}</b></td>; })()}
        {showB && <BenchCells v={tgt} b={company ? sumBench(bl.map(company)) : sumBench(bl.flatMap((p) => heads.map((h) => bench(p, h))))} team />}
        {monthCols.map((x) => <td key={x.m} class="num small cd-mo">{fmtNum(Math.round(bl.reduce((a, p) => a + (x.g[p] ?? 0), 0)))}</td>)}
        {heads.map((h) => {
          const v = shownHead(h, key, list);
          const gap = v - list.reduce((s, p) => s + val(p, h), 0);
          return [
            <td key={h.id} class="num">
              {editable ? <NumCell value={v} label={`${key} ${h.name}`} onChange={(n) => setCol(list, h, null, n, key)} /> : fmtNum(v)}
              {gap !== 0 && <div class="small warn-text" data-testid={`cat-gap-${key}-${h.id}`} title={tc('catGapHelp')}>{tc('catGap', { n: `${gap > 0 ? '+' : ''}${fmtNum(gap)}` })}</div>}
            </td>,
            <td key={`s${h.id}`} class="num small" data-testid={`cat-share-${key}-${h.id}`}>{share(v)}</td>,
            showB ? <BenchCells key={`b${h.id}`} v={v} b={sumBench(bl.map((p) => headBench(p, h)))} /> : null,
            ...(split(h) ? h.chans.flatMap((c) => {
              const cv = shown(h, c, key, list);
              const cg = cv - chanSum(h, c, list);
              return [
                <td key={`${h.id}-${c}`} class="num cd-chan">{editable ? <NumCell value={cv} label={`${key} ${h.name} ${c}`} onChange={(n) => setCol(list, h, c, n, key)} /> : fmtNum(cv)}
                  {cg !== 0 && <div class="small warn-text" title={tc('catGapHelp')}>{tc('catGap', { n: `${cg > 0 ? '+' : ''}${fmtNum(cg)}` })}</div>}</td>,
                <td key={`s${h.id}-${c}`} class="num small cd-chan">{share(cv)}</td>,
                showB ? <BenchCells key={`b${h.id}-${c}`} v={cv} b={sumBench(bl.map((p) => chanBench!(p, h.id, c)))} /> : null,
              ];
            }) : []),
          ];
        })}
        {editable && <td>{reset && <button type="button" class="btn link" data-testid={`cat-reset-${key}`} title={tc('catResetHelp')} disabled={!changed(list)} onClick={() => restore(list, base)}>{tc('catReset')}</button>}</td>}
      </tr>
    );
  };

  return (
    <section class="card cy-extra" data-testid="cd-by-category">
      <div class="cy-section-head">
        <h2><span class="n">1</span> {tc('distByCategory')}</h2>
        <span class="muted small">{tc('cdByCategoryHelp')}</span>
      </div>
      {splitBar}
      {work.catT && heads.some((h) => CATEGORIES.some((c) => { const l2 = inCat(c); return l2.length > 0 && shownHead(h, c, l2) !== l2.reduce((s, p) => s + val(p, h), 0); })) && (
        <p class="banner warn small" data-testid="cd-cat-gaps">{tc('cdCatGapsBanner')}</p>
      )}
      {targetEditable && (
        <div class="toolbar cy-uplift" data-testid="cd-uplift">
          <b class="small">{tc('upliftTitle')}</b>
          <select value={upScope} aria-label={tc('upliftScope')} onChange={(e) => setUpScope(e.currentTarget.value as 'all' | Category)}>
            <option value="all">{tc('upliftAll')}</option>
            {CATEGORIES.filter((c) => inCat(c).length).map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
          <input type="text" inputMode="decimal" style={{ width: '6em' }} value={upPct} placeholder="+5 / -3" aria-label={tc('upliftPct')} data-testid="uplift-pct" onInput={(e) => setUpPct(e.currentTarget.value)} />
          <span class="small">%</span>
          <button type="button" class="btn primary" data-testid="uplift-apply" disabled={!upPct.trim() || !Number.isFinite(Number(upPct.replace(',', '.')))} onClick={uplift}>{tc('upliftApply')}</button>
          <button type="button" class="btn" data-testid="uplift-reset" disabled={!preUp} title={tc('upliftResetHelp')} onClick={resetUplift}>{tc('upliftReset')}</button>
          <span class="muted small">{tc('upliftHelp')}</span>
          <button type="button" class="btn" data-testid="reset-all-cat" disabled={!offUploaded()} title={tc('resetAllCatHelp')} onClick={resetAll}>{tc('resetAllCat')}</button>
        </div>
      )}
      <label class="small cy-bench-toggle">
        <input type="checkbox" data-testid="cd-cat-bench" checked={showB} onChange={(e) => toggleB(e.currentTarget.checked)} />{' '}{tc('showBench')}
      </label>
      {showB && company && (() => {
        const all = [...packs, ...extra];
        const tot = sumBench(all.map(company));
        const mine = sumBench(all.flatMap((p) => heads.map((h) => headBench(p, h))));
        const py = Math.round(tot.pago - mine.pago), yy = Math.round(tot.yago - mine.yago);
        return (py > 0 || yy > 0) && <p class="muted small" data-testid="cd-cat-unassigned">{tc('cdUnassigned', { pago: fmtNum(Math.max(0, py)), yago: fmtNum(Math.max(0, yy)) })}</p>;
      })()}
      {packs.some(packOff) && <p class="banner warn small" data-testid="cd-rem-note">{tc('cdRemainingNote')}
        {editable && fixable && <>{' '}<button type="button" class="btn" data-testid="cd-balance-packs" title={tc('cdBalanceHelp')} onClick={balanceAll}>{tc('cdBalance')}</button></>}</p>}
      {err && <div class="alert" role="alert">{err}</div>}
      <TableWrap><table class="ad-table cy-table">
        <thead><tr><th>{tc('category')}</th><th class="num">{tc('target')}</th><th class="num" title={tc('cdShareOfHelp')}>{tc('cdShareOf')}</th><th class="num" title={tc('cdRemainingHelp')}>{tc('cdRemaining')}</th>{showB && <BenchHead team />}{monthCols.map((x) => <th key={x.m} class="num bench cd-mo">{tc('salesOf', { m: x.m })}</th>)}{heads.map((h) => [<th key={h.id} class="num"><bdi>{split(h) ? tc('totalOf', { name: h.name }) : h.name}</bdi></th>, <th key={`s${h.id}`} class="num share" title={tc('shareHelp')}>{tc('shareCol')}</th>, showB ? <BenchHead key={`b${h.id}`} /> : null,
          ...(split(h) ? h.chans.flatMap((c) => [<th key={`${h.id}-${c}`} class="num cd-chan"><bdi>{c}</bdi></th>, <th key={`s${h.id}-${c}`} class="num cd-chan share" title={tc('shareHelp')}>{tc('shareCol')}</th>, showB ? <BenchHead key={`b${h.id}-${c}`} /> : null]) : [])])}{editable && <th><span class="visually-hidden">{tc('catReset')}</span></th>}</tr></thead>
        <tbody>{CATEGORIES.flatMap((c) => {
          const list = inCat(c);
          if (!list.length) return [];
          const subs = subsOf(c, list, subOf);
          const expandable = subs.length > 1 || (subs.length === 1 && subs[0] !== c);
          const isOpen = open.has(c);
          const label = expandable
            ? <button type="button" class="btn link" aria-expanded={isOpen} onClick={() => { const n = new Set(open); if (isOpen) n.delete(c); else n.add(c); setOpen(n); }}>{isOpen ? '▾' : '▸'} {c === 'CSD' ? tc('catTotalCsd') : c === 'LRB-Others' ? tc('catLrbOthers') : c}</button>
            : c;
          const ind = (t: string) => <span style={{ paddingInlineStart: '18px' }}>{t}</span>;
          const subLabel = (x: string) => (x === 'LRB_Other' ? tc('catLrbRemaining') : x);
          // CSD: the CAN packs of SSNR get their own row before SSNR (SSNR still counts them).
          const cans = c === 'CSD' ? list.filter((p) => subOf(p) === 'SSNR' && isCans(p)) : [];
          return [
            row(c, c === 'CSD' ? <>{label === c ? tc('catTotalCsd') : label}</> : c === 'LRB-Others' && !expandable ? tc('catLrbOthers') : label, list, 'sub l1', true),
            ...(isOpen && expandable ? subs.flatMap((x) => [
              ...(x === 'SSNR' && cans.length ? [row(`${c}/CAN`, ind('CAN'), cans, '')] : []),
              row(`${c}/${x}`, ind(subLabel(x)), list.filter((p) => subOf(p) === x), ''),
            ]) : []),
          ];
        })}
        {packs.length > 0 && row('all', <b>{tc('total')}</b>, packs, 'sub l1 cd-cat-total', true)}</tbody>
      </table></TableWrap>
      {editable && onSaveSplit && (
        <div class="toolbar" style={{ marginTop: '8px' }}>
          <button type="button" class="btn primary" data-testid="cd-save-split" disabled={saving} title={tc('cdSaveSplitHelp')} onClick={onSaveSplit}>{tc('catSaveSplit')}</button>
        </div>
      )}
    </section>
  );
}
