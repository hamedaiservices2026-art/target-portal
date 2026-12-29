import type { ComponentChildren } from 'preact';
// Commercial Director (new target process): two tabs. 1 · GM Adjustment:
// the New Target per pack (editable within the CAP %) against YAGO sales,
// PAGO sales, AOP and the uploaded target; approving it opens 2 · Target by
// department: each pack's New Target split by each department's contribution
// = (average sales of the months the CD ticks + PAGO sales) / 2, viewed as
// cases, vs PAGO or vs YAGO. The CD approves and returns it to Admin.
import { useLocation } from 'preact-iso';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { capFor } from '../../../shared/rules';
import { largestRemainder } from '../../../shared/rounding';
import { cdReconcile, cdSubmitProblems, type CdWork } from '../../../shared/calc/cd';
import { fcFactor, PagoForecast, usePagoFc, type PagoFc } from './PagoForecast';
import { CATEGORIES, type Category } from '../../../shared/calc/packs';
import { addMonths, pago as pagoOf, yago as yagoOf } from '../../../shared/calc/periods';
import type { Workspace } from '../../../worker/auth';
import type { CycleDto } from '../../../worker/services/cycle';
import type { OrgDto } from '../../../worker/services/cycleData';
import { api, ApiError } from '../../api';
import { errText, PageHead } from '../../components/AdminBits';
import { fmtNum, t, useLang } from '../../i18n';
import { useSession } from '../../session';
import {
  catMap, companyMonth, salesChannelKey, subMap, withSalesPacks, keepCategoryTotals, withCatTargets, categoryFirstSplit, defaultDeptSplit, deptPack, groupSales, NO_CHANNEL, prevTargetMonths, rescalePack, routeIndex, segmentAdjust, segmentHead, sumCat,
  type CdRow, type ChannelHist, type Grid,
} from '../../cycle/compute';
import { deptColumns, orderedDeptCols } from '../../cycle/deptOrder';
import { tc } from '../../cycle/i18n';
import { getCycle, getOrg, loadMonthData, loadRouteData, useAsync } from '../../cycle/load';
import { packIndex, parseChannelGrid, type Check, type FileRow, type RouteMonthData } from '../../cycle/parsers';
import { readSheet } from '../../excel';
import * as T from '../../cycle/templates';
import { packKey } from '../../../shared/calc/packs';
import { BenchCells, BenchHead, MethodSelect, methodNote } from './DistributeExtras';
import { CdByCategory } from './CdByCategory';
import { CdCatStep, MonthColsToggle, SalesHistory, UndoBar, UndoCtx, useMonthCols, type HistDept } from './CdCatStep';
import { CdTargetVariance } from './TargetVariance';
import { approvalLines } from '../../cycle/approval';
import { hasLayout, orderPacks } from '../../../shared/calc/packOrder';
import { defaultPeriod, rowColour, fmtGap, gapClass, MonthDrop, monthsLabel, NumCell, Section, Tabs, useMyWorkspaces, writeWorkbook, WsPeriod } from '../../cycle/ui';
import { TableWrap } from '../../components/TableWrap';

type TabId = 'cat' | 'gm' | 'dept';

type Bench = {
  sales: RouteMonthData; deptChannel: ChannelHist;
  upload: { mode: 'pack' | 'dept' | 'leaf'; byPack: Grid; byChannel?: Record<string, Grid>; layout?: FileRow[] } | null;
  yagoSales: Grid; pagoSales: Grid; aopNow: Grid; uploaded: Grid;
  /** Last month's (PAGO) target: the CD's New Target of that cycle, else the target file of that month. */
  pagoTarget: Grid;
  /** Last month's target by Head and channel (the CD's split of that cycle): dept -> channel -> pack. */
  pagoTargetDm: Record<string, Record<string, Grid>>;
  available: Set<string>;
  /** Pack order and Total rows of the uploaded file (master pack codes): the New Target by department, else the AOP by pack and department. */
  layout: FileRow[];
  /** Pack -> the Total it shows under when the file does not list it (Admin › Packs). */
  under: Record<string, string>;
  /** The factor already applied to the PAGO month's sales (the Admin's forecast closing; 1 = the file's sales). */
  fcK: number;
  /** PAGO and YAGO sales of the people the Admin assigned to a channel (MT SSV: KAMs, MT Bulk: virtual codes): month -> "dept\u0000channel" -> pack. */
  attr: Record<string, Record<string, Grid>>;
};

type Loaded = { cycle: CycleDto; org: OrgDto; bench: Bench };

const gap = (a: number, b: number | null | undefined): number | null => (b && b > 0 ? a / b - 1 : null);

function Gap({ v }: { v: number | null }) {
  return <span class={gapClass(v)}>{fmtGap(v)}</span>;
}

/** The months loaded for the CD: the target year and the year before (the month picker), PAGO and YAGO. */
function pickableMonths(period: string): string[] {
  const y = Number(period.slice(0, 4));
  // Two years back too: the approval's YTD growth of a January target compares the year before with the one before it.
  return [y - 2, y - 1, y].flatMap((yy) => Array.from({ length: 12 }, (_, i) => `${yy}-${String(i + 1).padStart(2, '0')}`)).filter((m) => m < period);
}

/**
 * The 8oz view of the CD screen (reading only): every pack number times its 8oz rate (Cycle setup › 8oz rates;
 * a pack with no rate stays in cases). Category totals typed on the category table are left out, so the
 * totals are the sum of their packs in 8oz.
 */
function to8oz(l: Loaded, work: CdWork): { l: Loaded; work: CdWork } {
  const rate = l.org.oz8 ?? {};
  const g = (x: Grid | undefined): Grid => { const o: Grid = {}; for (const [p, n] of Object.entries(x ?? {})) o[p] = n * (rate[p] ?? 1); return o; };
  const g2 = (x: Record<string, Grid> | undefined): Record<string, Grid> => Object.fromEntries(Object.entries(x ?? {}).map(([k, v]) => [k, g(v)]));
  const g3 = (x: Record<string, Record<string, Grid>> | undefined): Record<string, Record<string, Grid>> => Object.fromEntries(Object.entries(x ?? {}).map(([k, v]) => [k, g2(v)]));
  const b = l.bench;
  const bench: Bench = {
    ...b, sales: g3(b.sales), deptChannel: g3(b.deptChannel),
    upload: b.upload ? { ...b.upload, byPack: g(b.upload.byPack), byChannel: b.upload.byChannel ? g2(b.upload.byChannel) : undefined } : null,
    yagoSales: g(b.yagoSales), pagoSales: g(b.pagoSales), aopNow: g(b.aopNow), uploaded: g(b.uploaded),
    pagoTarget: g(b.pagoTarget), pagoTargetDm: g3(b.pagoTargetDm), attr: g3(b.attr),
  };
  // The target in whole 8oz cases (the sales stay exact; the tables round them).
  const r = (x: Grid): Grid => Object.fromEntries(Object.entries(x).map(([p, n]) => [p, Math.round(n)]));
  const r3 = (x: Record<string, Record<string, Grid>>) => Object.fromEntries(Object.entries(x).map(([k, v]) => [k, Object.fromEntries(Object.entries(v).map(([c, gg]) => [c, r(gg)]))]));
  const w: CdWork = { ...work, nt: r(g(work.nt)), dm: r3(g3(work.dm)), splitNt: r(g(work.splitNt)), gm: {}, colJ: {}, catT: undefined, catFix: undefined };
  return { l: { ...l, bench }, work: w };
}

/** The departments the sales history can show: each one's sales by pack (its channels and assigned people) and its split target. */
function histDepts(l: Loaded, work: CdWork): HistDept[] {
  const byChan = groupSales(l.bench.sales, salesChannelKey(l.org));
  const hasSplit = Object.keys(work.dm).length > 0;
  return orderedDeptCols(l.org.depts, NO_CHANNEL).map((d) => ({
    id: d.id, name: d.name,
    sales: (m: string) => {
      const g: Grid = {};
      for (const src of [byChan[m], l.bench.attr[m]]) for (const [k, grid] of Object.entries(src ?? {})) {
        if (!k.startsWith(`${d.id}\u0000`)) continue;
        for (const [p, n] of Object.entries(grid)) g[p] = (g[p] ?? 0) + n;
      }
      return g;
    },
    target: hasSplit ? (list: string[]) => Object.values(work.dm[d.id] ?? {}).reduce((a, g) => a + list.reduce((t, p) => t + (g[p] ?? 0), 0), 0) : undefined,
  }));
}

async function loadAll(ws: Workspace, period: string): Promise<Loaded> {
  const [cycle, org, avail] = await Promise.all([getCycle(ws, period), getOrg(ws), api<{ months: string[] }>('GET', `/api/data/${ws}/sales-months`)]);
  const available = new Set(avail.months);
  const pm = pagoOf(period);
  const ym = yagoOf(period);
  const months = [...new Set([...pickableMonths(period), pm, ym])].filter((m) => available.has(m));
  const [sales, dc, aop, nt, aopDept, place] = await Promise.all([
    loadRouteData(ws, 'sales', months),
    loadMonthData<Record<string, Grid>>(ws, 'dept_channel'),
    loadMonthData<Record<string, { cases: number; nr: number | null }>>(ws, 'aop'),
    loadMonthData<{ mode: 'pack' | 'dept' | 'leaf'; byPack: Grid; byChannel?: Record<string, Grid>; layout?: FileRow[] }>(ws, 'new_target'),
    loadMonthData<{ layout?: FileRow[] }>(ws, 'aop_dept').catch(() => ({} as Record<string, { layout?: FileRow[] }>)),
    api<{ place: Record<string, string> }>('GET', `/api/data/${ws}/pack-place`).catch(() => ({ place: {} })),
  ]);
  const prevCd = await getCycle(ws, pm).then((c) => c.cd ?? null).catch(() => null);
  const prevNt = prevCd?.nt ?? null;
  // Last month's target by Head and channel: the CD's split of that cycle, else the previous target by
  // department & channel uploaded for that month.
  // Each Head & channel on its own: one with nothing in last month's split takes the upload (by channel name,
  // else the Head's name or code), then the New Target file of that month by channel.
  const pagoTargetDm: Record<string, Record<string, Grid>> = structuredClone(prevCd?.dm ?? {});
  {
    const sq = (x: string) => x.toLowerCase().replace(/[\s_\-./]+/g, '');
    const find = (src: Record<string, Grid> | undefined, names: string[]) => {
      if (!src) return undefined;
      for (const n of names) { if (!n) continue; const k = Object.keys(src).find((x) => sq(x) === sq(n)); if (k) return src[k]; }
      return undefined;
    };
    for (const d of org.depts) {
      const chans = d.channels.length ? d.channels.map((c) => c.channel) : [NO_CHANNEL];
      for (const c of chans) {
        const have = pagoTargetDm[String(d.id)]?.[c];
        if (have && Object.values(have).some((n) => n)) continue;
        const names = c === NO_CHANNEL ? [d.name, d.code ?? ''] : chans.length === 1 ? [c, d.name, d.code ?? ''] : [c];
        const g = find(dc[pm], names) ?? find(nt[pm]?.byChannel, names);
        if (g) (pagoTargetDm[String(d.id)] ??= {})[c] = Object.fromEntries(Object.entries(g).map(([p, n]) => [p, Math.round(n)]));
      }
    }
  }
  const fromDm: Grid = {};
  for (const ch of Object.values(pagoTargetDm)) for (const g of Object.values(ch)) for (const [p, n] of Object.entries(g)) fromDm[p] = (fromDm[p] ?? 0) + n;
  const pagoTarget: Grid = prevNt && Object.keys(prevNt).length ? prevNt
    : nt[pm]?.byPack ? Object.fromEntries(Object.entries(nt[pm]!.byPack).map(([p, n]) => [p, Math.round(n)])) : fromDm;
  const aopNow = Object.fromEntries(Object.entries(aop[period] ?? {}).map(([p, v]) => [p, v.cases]));
  const upload = nt[period] ?? null;
  // The file's order: the New Target file, else the AOP by pack and department of this month, else of the latest month.
  const aopMonths = [period, ...Object.keys(aopDept).sort().reverse()];
  // A file counts only with its Total rows (a plain list of packs has no layout to follow: the next file, else the default one).
  const rawLayout = [upload?.layout, ...aopMonths.map((m) => aopDept[m]?.layout)].find(hasLayout) ?? [];
  const pidx = packIndex(org.packs.map((p) => p.code));
  const code = (n: string) => pidx.get(packKey(n)) ?? n;
  const layout = rawLayout.map((x): FileRow => ('p' in x ? { p: code(x.p) } : { t: x.t, of: [...new Set(x.of.map(code))] }));
  // The Admin's PAGO forecast (when ticked): every PAGO on these screens is the forecast closing, else the file's sales.
  const fcK = fcFactor(cycle.settings.pagoFc);
  if (fcK !== 1 && sales.data[pm]) {
    sales.data = { ...sales.data, [pm]: Object.fromEntries(Object.entries(sales.data[pm]!).map(([r, g]) => [r, Object.fromEntries(Object.entries(g).map(([p, n]) => [p, n * fcK]))])) };
  }
  // MT, MT SSV and MT Bulk sales by the sales file's customer segment (Modern Trade, Self Service, Wholesale).
  const attr: Record<string, Record<string, Grid>> = {};
  if (ws === 'ops') {
    for (const m of Object.keys(sales.data)) {
      const seg: Record<string, Record<string, Grid>> = {};
      for (const [r, x] of Object.entries(sales.extra[m] ?? {})) { const sg = (x as { seg?: Record<string, Grid> } | null)?.seg; if (sg) seg[r] = sg; }
      const adj = segmentAdjust(org, sales.data[m] ?? {}, seg, m === pm ? fcK : 1);
      if (adj) attr[m] = adj;
    }
  }
  return {
    cycle, org,
    bench: {
      sales: sales.data, deptChannel: dc, upload, fcK, attr,
      yagoSales: companyMonth(sales.data, ym), pagoSales: companyMonth(sales.data, pm), aopNow,
      uploaded: upload ? Object.fromEntries(Object.entries(upload.byPack).map(([p, n]) => [p, Math.round(n)])) : { ...(cycle.cd?.nt ?? {}) },
      available, layout, under: place.place, pagoTarget, pagoTargetDm,
    },
  };
}

/**
 * Table rows in the order of the uploaded file (its packs and Total rows); packs
 * missing from the file go with their group. Without a file: the default layout (the department file).
 */
function fileOrderRows(layout: FileRow[], packs: string[], cats: Map<string, Category>, under: Record<string, string> = {}): { rows: CdRow[]; file: boolean } {
  const lines = approvalLines(layout, packs, (p) => cats.get(p) ?? 'LRB-Others', under);
  const has = new Set(packs);
  const rows = lines.flatMap((x): CdRow[] => (x.pack
    ? (has.has(x.pack) ? [{ kind: 'pack', pack: x.pack }] : [])
    // The AOP file names the CSD total after its sheet ("Total ABC"): it is the CSD total.
    : [{ kind: 'sub', label: /^total\s+abc$/i.test(x.label.trim()) ? 'Total CSD' : x.label.trim(), packs: [...new Set(x.of)], level: 2 }]));
  return { rows, file: true };
}

/**
 * Packs sold in the PAGO, YAGO or average-sales months with no target are listed with 0 (also in a target sent before
 * this rule): every table shows them and their sales. A split already made keeps them at 0 too.
 */
/** Packs with PAGO, YAGO or AOP: "Hide zero packs" keeps them even with no target. */
function refPacks(l: Loaded): Set<string> {
  const out = new Set<string>();
  for (const g of [l.bench.aopNow, l.bench.yagoSales, l.bench.pagoSales]) for (const [p, n] of Object.entries(g)) if (n) out.add(p);
  return out;
}

function withSold(cd: CdWork | null, l: Loaded): CdWork | null {
  if (!cd) return cd;
  const p = l.cycle.period;
  // Every month loaded (PAGO, YAGO and the average-sales months): a pack sold in any of them is listed.
  const ms = [...new Set([pagoOf(p), yagoOf(p), ...Object.keys(l.bench.sales)])];
  const cats = catMap(l.org);
  const nt = withSalesPacks(cd.nt, l.bench.sales, ms, (x) => cats.has(x));
  // A pack with an AOP this month is listed too, with no target.
  for (const [x, n] of Object.entries(l.bench.aopNow)) if (n && !(x in nt) && cats.has(x)) nt[x] = 0;
  const added = Object.keys(nt).filter((x) => !(x in cd.nt));
  if (!added.length) return cd;
  const split = Object.keys(cd.splitNt).length > 0;
  return { ...cd, nt, splitNt: split ? { ...cd.splitNt, ...Object.fromEntries(added.map((x) => [x, 0])) } : cd.splitNt };
}

/** The months the CD's split averages: the CD's own pick, else the cycle's. */
const cdMonths = (work: CdWork, l: Loaded) => (work.avgMonths?.length ? work.avgMonths : l.cycle.settings.avgMonths);

// ---------- vs YAGO / vs PAGO: sales by month per Head, and each Head's share ----------

function HeadSales({ work, l, cols, byChan, refMonth }: {
  work: CdWork; l: Loaded; cols: { id: string; name: string; chans: string[] }[]; byChan: Record<string, Record<string, Grid>>; refMonth: string;
}) {
  useLang();
  const cats = catMap(l.org);
  const period = l.cycle.period;
  // YAGO and the six months before the target month (PAGO included), where sales are loaded.
  const months = [...new Set([yagoOf(period), ...[-6, -5, -4, -3, -2, -1].map((k) => addMonths(period, k))])].filter((m) => byChan[m]).sort();
  const headSales = (m: string, d: { id: string; chans: string[] }): Grid => {
    const g: Grid = {};
    for (const c of d.chans) for (const [p, n] of Object.entries(byChan[m]?.[`${d.id}\u0000${c}`] ?? {})) g[p] = (g[p] ?? 0) + n;
    return g;
  };
  const headTarget = (d: { id: string }): Grid => {
    const g: Grid = {};
    for (const ch of Object.values(work.dm[d.id] ?? {})) for (const [p, n] of Object.entries(ch)) g[p] = (g[p] ?? 0) + n;
    return g;
  };
  const tot = (g: Grid) => Object.values(g).reduce((a, b) => a + b, 0);
  const pct = (a: number, b: number) => (b > 0 ? `${((a / b) * 100).toFixed(1)}%` : '—');
  const byMonth = months.map((m) => ({ m, heads: cols.map((d) => tot(headSales(m, d))) }));
  const ref = cols.map((d) => headSales(refMonth, d));
  const tgt = cols.map((d) => headTarget(d));
  const groups: { label: string; of: (g: Grid) => number }[] = [
    ...CATEGORIES.map((c) => ({ label: c as string, of: (g: Grid) => sumCat(g, cats, c) })),
    { label: 'Total', of: tot },
  ];
  return (
    <Section title={tc('hsalesTitle')}>
      <p class="small muted">{tc('hsalesHelp', { m: refMonth })}</p>
      <TableWrap><table class="ad-table cy-table" data-testid="head-sales-month">
        <thead><tr><th>{tc('monthWord')}</th>{cols.map((d) => <th key={d.id} class="num">{d.name}</th>)}<th class="num">{tc('total')}</th></tr></thead>
        <tbody>{byMonth.map((r) => {
          const all = r.heads.reduce((a, b) => a + b, 0);
          return (
            <tr key={r.m} class={r.m === refMonth ? 'sub l2' : ''}>
              <td>{r.m}{r.m === yagoOf(period) ? ' (YAGO)' : r.m === pagoOf(period) ? ' (PAGO)' : ''}</td>
              {r.heads.map((v, i) => <td key={cols[i]!.id} class="num">{fmtNum(Math.round(v))}<div class="small muted">{pct(v, all)}</div></td>)}
              <td class="num"><b>{fmtNum(Math.round(all))}</b></td>
            </tr>
          );
        })}</tbody>
      </table></TableWrap>
      <h3>{tc('hsalesByCat', { m: refMonth })}</h3>
      <TableWrap><table class="ad-table cy-table" data-testid="head-sales-cat">
        <thead>
          <tr><th rowSpan={2}>{tc('head')}</th>{groups.map((g) => <th key={g.label} colSpan={4} class="grp">{g.label}</th>)}</tr>
          <tr>{groups.map((g) => [
            <th key={`${g.label}s`} class="num">{tc('hsalesSales')}</th>, <th key={`${g.label}sp`} class="num">%</th>,
            <th key={`${g.label}t`} class="num">{tc('newTarget')}</th>, <th key={`${g.label}tp`} class="num">%</th>,
          ])}</tr>
        </thead>
        <tbody>
          {cols.map((d, i) => (
            <tr key={d.id}>
              <td>{d.name}</td>
              {groups.map((g) => {
                const sAll = ref.reduce((a, x) => a + g.of(x), 0);
                const tAll = tgt.reduce((a, x) => a + g.of(x), 0);
                return [
                  <td key={`${g.label}s`} class="num">{fmtNum(Math.round(g.of(ref[i]!)))}</td>, <td key={`${g.label}sp`} class="num muted">{pct(g.of(ref[i]!), sAll)}</td>,
                  <td key={`${g.label}t`} class="num">{fmtNum(g.of(tgt[i]!))}</td>, <td key={`${g.label}tp`} class="num"><b>{pct(g.of(tgt[i]!), tAll)}</b></td>,
                ];
              })}
            </tr>
          ))}
          <tr class="sub l1">
            <td>{tc('total')}</td>
            {groups.map((g) => [
              <td key={`${g.label}s`} class="num">{fmtNum(Math.round(ref.reduce((a, x) => a + g.of(x), 0)))}</td>, <td key={`${g.label}sp`} class="num">100%</td>,
              <td key={`${g.label}t`} class="num">{fmtNum(tgt.reduce((a, x) => a + g.of(x), 0))}</td>, <td key={`${g.label}tp`} class="num">100%</td>,
            ])}
          </tr>
        </tbody>
      </table></TableWrap>
    </Section>
  );
}

// ---------- Tab 1 · GM Adjustment ----------

/** Packs whose New Target moved more than the CAP % from the uploaded target. */
export function overCap(work: CdWork, uploaded: Grid, capPct: number | null): string[] {
  if (capPct === null) return [];
  return Object.keys(work.nt).filter((p) => Math.abs((work.nt[p] ?? 0) - (uploaded[p] ?? 0)) > capFor(uploaded[p] ?? 0, capPct));
}

/** The default split by department & channel for the packs given, with the CD's months. */
type How = 'sales' | 'uploaded' | 'prev';

function splitFor(work: CdWork, l: Loaded, nt: Grid, how: How, months = cdMonths(work, l)) {
  return defaultDeptSplit({
    period: l.cycle.period, nt, org: l.org, sales: l.bench.sales, avgMonths: months, deptChannel: l.bench.deptChannel,
    uploadedByChannel: how === 'uploaded' && l.bench.upload?.mode === 'dept' ? l.bench.upload.byChannel ?? null : null,
    byPrevTarget: how === 'prev',
    chanSales: pagoChanSales(l),
    method: work.method,
    segContrib: segContrib(l, months, work.method),
  });
}

/**
 * The Head with MT, MT SSV and MT Bulk: each channel's sales contribution by pack from the sales file's
 * customer segment, with the CD's method ((average of the months + PAGO) ÷ 2, or the average only).
 * Undefined when no month has segment data.
 */
function segContrib(l: Loaded, months: string[], method: CdWork['method']): Record<string, Grid> | undefined {
  const sh = segmentHead(l.org);
  const pm = pagoOf(l.cycle.period);
  if (!sh || ![...months, pm].some((m) => l.bench.attr[m])) return undefined;
  const byChan = groupSales(l.bench.sales, salesChannelKey(l.org));
  const of = (m: string, k: string, p: string) => (byChan[m]?.[k]?.[p] ?? 0) + (l.bench.attr[m]?.[k]?.[p] ?? 0);
  const out: Record<string, Grid> = {};
  for (const d of l.org.depts.filter((x) => x.id === sh.id)) for (const c of d.channels) {
    const k = `${d.id}\u0000${c.channel}`;
    const packs = new Set([...months, pm].flatMap((m) => [...Object.keys(byChan[m]?.[k] ?? {}), ...Object.keys(l.bench.attr[m]?.[k] ?? {})]));
    const g: Grid = {};
    for (const p of packs) {
      const avg = months.length ? months.reduce((s, m) => s + of(m, k, p), 0) / months.length : 0;
      const v = method === 'avg' || method === 'sum' || !months.length ? (months.length ? avg : of(pm, k, p)) : (avg + of(pm, k, p)) / 2;
      if (v > 0) g[p] = v;
    }
    out[k] = g;
  }
  return out;
}

/** PAGO sales by Head and channel: the routes' sales plus the people assigned to a channel (MT SSV, MT Bulk). */
function pagoChanSales(l: Loaded): Record<string, Grid> {
  const pm = pagoOf(l.cycle.period);
  const out = structuredClone(groupSales(l.bench.sales, salesChannelKey(l.org))[pm] ?? {});
  for (const [k, g] of Object.entries(l.bench.attr[pm] ?? {})) {
    const t = (out[k] ??= {});
    for (const [p, n] of Object.entries(g)) t[p] = (t[p] ?? 0) + n;
  }
  return out;
}

/** Previous department targets uploaded for the months of the split: they lead the default split. */
const hasPrev = (work: CdWork, l: Loaded) => prevTargetMonths(l.bench.deptChannel, cdMonths(work, l)).length > 0;
// The default split: by the average sales of the months picked (the CD can still choose the previous targets).
const defaultHow = (_work: CdWork, l: Loaded): How => (l.bench.upload?.mode === 'dept' ? 'uploaded' : 'sales');

type PagoSrc = NonNullable<CdWork['pagoSrc']>;
/** Where PAGO comes from on the comparison columns: as picked, else the sales, else last month's target. */
const pagoSrcOf = (work: CdWork, l: Loaded): PagoSrc => work.pagoSrc
  ?? (Object.keys(l.bench.pagoSales).length ? 'sales' : Object.keys(l.bench.pagoTarget).length ? 'target' : 'sales');
/** The PAGO of the comparison columns: the sales, the forecast closing (k = its factor), or last month's target. */
function pagoGrid(work: CdWork, l: Loaded, k: number): Grid {
  const src = pagoSrcOf(work, l);
  if (src === 'target') return l.bench.pagoTarget;
  if (src === 'fc' && k !== 1) return Object.fromEntries(Object.entries(l.bench.pagoSales).map(([p, n]) => [p, n * k]));
  return l.bench.pagoSales;
}
function PagoSrcPick({ work, l, edit, setWork, fc, setFc }: { work: CdWork; l: Loaded; edit: boolean; setWork: (w: CdWork) => void; fc: PagoFc; setFc: (v: PagoFc) => void }) {
  useLang();
  const src = pagoSrcOf(work, l);
  const pm = pagoOf(l.cycle.period);
  const noSales = Object.keys(l.bench.pagoSales).length === 0;
  return (
    <div class="toolbar small cd-pago-src" data-testid="pago-src">
      <b>{tc('pagoSrcTitle', { m: pm })}</b>
      <select value={src} disabled={!edit} aria-label={tc('pagoSrcTitle', { m: pm })} data-testid="pago-src-pick" onChange={(e) => setWork({ ...work, pagoSrc: e.currentTarget.value as PagoSrc })}>
        <option value="sales">{tc('pagoSrcSales')}</option>
        <option value="fc">{tc('pagoSrcFc')}</option>
        <option value="target" disabled={Object.keys(l.bench.pagoTarget).length === 0}>{tc('pagoSrcTarget')}</option>
      </select>
      {src === 'fc' && <PagoForecast ws="ops" period={l.cycle.period} fc={fc} onChange={setFc} />}
      {src !== 'target' && noSales && <span class="warn-text" data-testid="pago-src-none">{tc('pagoSrcNoSales')}</span>}
    </div>
  );
}

function GmTab({ work, edit, l, setWork, onApproved, pago, top }: { work: CdWork; edit: boolean; l: Loaded; setWork: (w: CdWork) => void; onApproved: () => void; pago: Grid; top?: ComponentChildren }) {
  useLang();
  const cats = catMap(l.org);
  const { bench } = l;
  const packs = Object.keys(work.nt);
  const { rows, file } = fileOrderRows(bench.layout, packs, cats, bench.under);
  const sum = (g: Grid, list: string[]) => list.reduce((s, p) => s + (g[p] ?? 0), 0);
  const editable = edit && !work.ntOk;
  const [byMo, flipMo] = useMonthCols();
  const [hideZero, setHideZero] = useState(true);
  const refs = useMemo(() => refPacks(l), [l]);
  // Each pack's (and Total row's) share of its category total (typed in step 1, else its packs).
  const catTot = (c: string) => work.catFix?.[c] ?? packs.reduce((a, p) => a + ((cats.get(p) ?? 'LRB-Others') === c ? work.nt[p] ?? 0 : 0), 0);
  const shareOf = (list: string[], v: number) => {
    const cs = new Set(list.map((p) => cats.get(p) ?? 'LRB-Others'));
    if (cs.size !== 1) return null;
    const of = catTot([...cs][0]!);
    return of > 0 ? `${(v / of * 100).toFixed(1)}%` : null;
  };
  // The CAP % is not applied to the Commercial Director.
  const cap = null;
  const over = new Set(overCap(work, bench.uploaded, cap));

  function approve() {
    if (over.size) return;
    const stale = Object.keys(work.dm).length === 0 || packs.some((p) => work.splitNt[p] !== work.nt[p]);
    if (!stale) { setWork({ ...work, ntOk: true, catFix: undefined }); onApproved(); return; }
    const dm = structuredClone(work.dm);
    if (Object.keys(dm).length === 0) {
      const r = splitFor(work, l, work.nt, defaultHow(work, l));
      setWork({ ...work, ntOk: true, dm: r.dm, basis: r.basis, splitNt: { ...work.nt }, catFix: undefined, catT: undefined });
      onApproved();
      return;
    }
    // Only the packs whose New Target changed are rescaled; new packs get the default split.
    const fresh = packs.filter((p) => !(p in work.splitNt));
    for (const p of packs) if (p in work.splitNt && work.splitNt[p] !== work.nt[p]) rescalePack(dm, p, work.nt[p]!);
    const basis = { ...work.basis };
    if (fresh.length) {
      const r = splitFor(work, l, Object.fromEntries(fresh.map((p) => [p, work.nt[p]!])), defaultHow(work, l));
      for (const [d, ch] of Object.entries(r.dm)) for (const [c, g] of Object.entries(ch)) Object.assign((dm[d] ??= {})[c] ??= {}, g);
      Object.assign(basis, r.basis);
    }
    // The approved New Target is the target from here: the step 1 totals and each Head's old category totals give way.
    setWork({ ...work, ntOk: true, dm, basis, splitNt: { ...work.nt }, catFix: undefined, catT: undefined });
    onApproved();
  }

  // Back to the uploaded target (the file Admin sent): the New Target is reopened, and approving it again redoes the split of the packs that changed.
  const fromFile = Object.keys(bench.uploaded).length > 0;
  const differs = [...new Set([...packs, ...Object.keys(bench.uploaded)])].some((p) => (work.nt[p] ?? 0) !== (bench.uploaded[p] ?? 0));
  const resetBtn = fromFile && (
    <button type="button" class="btn" data-testid="reset-to-uploaded" disabled={!differs} title={tc('resetUploadedHelp')}
      onClick={() => setWork({ ...work, ntOk: false, nt: Object.fromEntries([...new Set([...packs, ...Object.keys(bench.uploaded)])].map((p) => [p, bench.uploaded[p] ?? 0])) })}>{tc('resetUploaded')}</button>
  );
  const cards = cdDashboard(work, l);
  return (
    <>
      <div class="cy-cards cy-mini-cards">
        {cards.map((c) => (
          <section key={c.label} class="card cy-card">
            <h3>{c.label}</h3>
            <p class="big">{fmtNum(c.nt)}</p>
            <dl>
              <dt>{tc('vsYago')}</dt><dd><Gap v={c.vsYago} /></dd>
              <dt>{tc('vsPago')}</dt><dd><Gap v={c.vsPago} /></dd>
              <dt>{tc('vsAop')}</dt><dd><Gap v={c.vsAop} /></dd>
            </dl>
          </section>
        ))}
      </div>
      <Section title={tc('gmTitle', { period: l.cycle.period })} right={(
        <div class="toolbar cd-step-bar" data-testid="gm-bar">
          {top}
          <MonthColsToggle on={byMo} set={flipMo} testid="gm-month-cols" />
          <label class="small" title={tc('hideZero')}><input type="checkbox" data-testid="gm-hide-zero" checked={hideZero} onChange={(e) => setHideZero(e.currentTarget.checked)} /> {tc('hideZero')}</label>
          <UndoBar />
          {edit && resetBtn}
          {edit && (work.ntOk
            ? <button type="button" class="btn" onClick={() => setWork({ ...work, ntOk: false })}>{tc('reopenNt')}</button>
            : <button type="button" class="btn primary" data-testid="approve-nt" disabled={over.size > 0} onClick={approve}>{tc('approveNt')}</button>)}
        </div>
      )}>
        <p class="muted small cd-step-note">{work.ntOk ? tc('ntApproved') : tc('ntHelp')}{cap !== null && <> {tc('capRule', { n: cap })}</>}</p>
        {(() => {
          // The category totals typed in step 1: the cases still to give (or over) after a change of a pack here.
          const off = CATEGORIES.flatMap((c) => {
            const f = work.catFix?.[c];
            if (f === undefined) return [];
            const now = packs.reduce((a, p) => a + ((cats.get(p) ?? 'LRB-Others') === c ? work.nt[p] ?? 0 : 0), 0);
            return now !== f ? [{ c, left: f - now }] : [];
          });
          return off.length > 0 && <div class="banner warn small" data-testid="gm-left">{off.map((x) => (
            <div key={x.c}><b>{x.c === 'CSD' ? tc('catTotalCsd') : x.c === 'LRB-Others' ? tc('catLrbOthers') : x.c}:</b> {tc(x.left > 0 ? 'catLeft' : 'catOver', { n: fmtNum(Math.abs(x.left)) })}</div>
          ))}</div>;
        })()}
        {byMo && <SalesHistory period={l.cycle.period} sales={bench.sales} available={bench.available} testid="gm-hist" depts={histDepts(l, work)} target={(list) => sum(work.nt, list)}
          rows={rows.filter((r) => !hideZero || r.kind === 'sub' || (work.nt[r.pack] ?? 0) !== 0 || refs.has(r.pack)).map((r) => (r.kind === 'sub'
            ? { key: r.label, label: r.label, list: r.packs, cls: `sub l${r.level}` } : { key: r.pack, label: <bdi>{r.pack}</bdi>, list: [r.pack], cls: '' }))} />}
        {over.size > 0 && <div class="banner bad" role="alert">{tc('overCapPacks', { n: over.size, cap: cap ?? 0, list: [...over].slice(0, 8).join(', ') })}</div>}
        <TableWrap class="cy-tall"><table class="ad-table cy-table" data-testid="gm-table">
          <thead><tr>
            <th>{tc('pack')}</th><th class="num">{tc('newTarget')}</th><th class="num" title={tc('cdShareOfHelp')}>{tc('cdShareOf')}</th>
            <th class="num bench">{tc('yagoSales')}<div class="small muted">{tc('salesOf', { m: yagoOf(l.cycle.period) })}</div></th><th class="num">{tc('targetVsYago')}</th>
            <th class="num bench">{tc('pagoSales')}<div class="small muted">{tc('salesOf', { m: pagoOf(l.cycle.period) })}</div></th><th class="num">{tc('targetVsPago')}</th>
            <th class="num bench">AOP<div class="small muted">AOP {l.cycle.period}</div></th><th class="num">{tc('targetVsAop')}</th>
            <th class="num">{tc('uploadedCol')}</th>
          </tr></thead>
          <tbody>{rows.filter((r) => !hideZero || r.kind === 'sub' || (work.nt[r.pack] ?? 0) !== 0 || refs.has(r.pack)).map((r) => {
            if (r.kind === 'sub') {
              const nt = sum(work.nt, r.packs);
              return (
                <tr key={r.label} class={`sub l${r.level}${file ? ' cd-file' : ''}`} style={file ? rowColour(r.label) : undefined}>
                  <td>{r.label}</td><td class="num">{fmtNum(nt)}</td><td class="num small">{shareOf(r.packs, nt) ?? '—'}</td>
                  <td class="num">{fmtNum(Math.round(sum(bench.yagoSales, r.packs)))}</td><td class="num"><Gap v={gap(nt, sum(bench.yagoSales, r.packs))} /></td>
                  <td class="num">{fmtNum(Math.round(sum(pago, r.packs)))}</td><td class="num"><Gap v={gap(nt, sum(pago, r.packs))} /></td>
                  <td class="num">{fmtNum(sum(bench.aopNow, r.packs))}</td><td class="num"><Gap v={gap(nt, sum(bench.aopNow, r.packs))} /></td>
                  <td class="num">{fmtNum(sum(bench.uploaded, r.packs))}</td>
                </tr>
              );
            }
            const p = r.pack;
            const nt = work.nt[p] ?? 0;
            return (
              <tr key={p} class={`${over.has(p) ? 'bad' : ''}${file ? ' cd-file' : ''}`} style={file ? rowColour(p) : undefined}>
                <td><bdi>{p}</bdi></td>
                <td class="num">{editable
                  ? <NumCell value={nt} invalid={over.has(p)} label={`${tc('newTarget')} ${p}`} onChange={(n) => setWork({ ...work, nt: { ...work.nt, [p]: n } })} />
                  : fmtNum(nt)}</td>
                <td class="num small" data-testid={`gm-share-${p}`}>{shareOf([p], nt) ?? '—'}</td>
                <td class="num">{fmtNum(Math.round(bench.yagoSales[p] ?? 0))}</td><td class="num"><Gap v={gap(nt, bench.yagoSales[p])} /></td>
                <td class="num">{fmtNum(Math.round(pago[p] ?? 0))}</td><td class="num"><Gap v={gap(nt, pago[p])} /></td>
                <td class="num">{fmtNum(bench.aopNow[p] ?? 0)}</td><td class="num"><Gap v={gap(nt, bench.aopNow[p])} /></td>
                <td class="num muted">{fmtNum(bench.uploaded[p] ?? 0)}</td>
              </tr>
            );
          })}</tbody>
        </table></TableWrap>
      </Section>
    </>
  );
}

// ---------- Tab 2 · Target by department ----------

type View = 'cases' | 'pago' | 'yago';

function DeptTab({ work, saved, edit, l, setWork, onSave, actions, pagoK = 1 }: { work: CdWork; saved: CdWork; edit: boolean; l: Loaded; setWork: (w: CdWork) => void; onSave?: (w: CdWork) => Promise<boolean>; actions?: ComponentChildren; pagoK?: number }) {
  useLang();
  const [view, setView] = useState<View>('cases');
  // vs PAGO / vs YAGO: the difference in % (default), or the PAGO / YAGO sales themselves.
  const [asPct, setAsPct] = useState(true);
  const [hideZero, setHideZero] = useState(true);
  const refs = useMemo(() => refPacks(l), [l]);
  // Target by department: categories folded to their total row.
  const [folded, setFolded] = useState<Set<string>>(new Set());
  // The table by department's own "Show average sales, YAGO and PAGO" (off until ticked).
  const [showB, setShowB] = useState(() => { try { return localStorage.getItem('cd-dept-bench') === '1'; } catch { return false; } });
  // Avg sales, PAGO and YAGO as their own columns (as in the category table), with the tick box.
  const benchCols = showB && view === 'cases';
  const toggleB = (on: boolean) => { setShowB(on); try { localStorage.setItem('cd-dept-bench', on ? '1' : '0'); } catch { /* ignore */ } };
  const [byCat, setByCat] = useState(() => !!work.catT);
  // Edit New Target: off keeps the New Target locked on this step; on opens it for any pack or category.
  const [ntOpen, setNtOpen] = useState(false);
  const [byMo, flipMo] = useMonthCols();
  const [upChecks, setUpChecks] = useState<Check[] | null>(null);
  const [sh, setSh] = useState<{ p: string; from: string; to: string; n: string }>({ p: '', from: '', to: '', n: '' });
  // A target sent already split by department: the CD may still choose to distribute it by sales.
  const [useCalc, setUseCalc] = useState(() => l.bench.upload?.mode !== 'dept' || (Object.keys(work.basis).length > 0 && !Object.values(work.basis).some((b) => b.startsWith('uploaded'))));
  const { org, bench, cycle } = l;
  const cats = catMap(org);
  const pm = pagoOf(cycle.period);
  const ym = yagoOf(cycle.period);
  const idx = routeIndex(org);
  const byChan = useMemo(() => groupSales(bench.sales, salesChannelKey(org)), [bench.sales]);
  // The by-department cells also count the assigned people (MT SSV, MT Bulk); the Head and Target columns stay the file's sales.
  const byChanDept = useMemo(() => {
    const g = structuredClone(byChan);
    for (const [m, keys] of Object.entries(bench.attr)) for (const [k, grid] of Object.entries(keys)) {
      const t = ((g[m] ??= {})[k] ??= {});
      for (const [p, n] of Object.entries(grid)) t[p] = (t[p] ?? 0) + n;
    }
    return g;
  }, [byChan, bench.attr]);
  const salesPacks = useMemo(() => [...new Set(Object.values(bench.sales).flatMap((rs) => Object.values(rs).flatMap((g) => Object.keys(g))))], [bench.sales]);
  const companyByMonth = useMemo(() => Object.fromEntries(Object.keys(bench.sales).map((m) => [m, companyMonth(bench.sales, m)])), [bench.sales]);
  if (!work.ntOk) return <p class="card muted">{tc('splitNeedsNt')}</p>;
  const months = cdMonths(work, l);
  const packMonths = work.packMonths?.length ? work.packMonths : months;

  // Departments and channels in the order of the department target file (TT, MT, HoReCa, WS…).
  const cols = orderedDeptCols(org.depts, NO_CHANNEL);
  // Columns as in the department target file: TT DMM, TT Outer, Total TT, MT, MT SSV, MT Bulk, Total MT, HoReCa, WS.
  const { flat, heads } = deptColumns(cols, (name) => tc('totalOf', { name }));
  const packs = Object.keys(work.nt);
  const hasSplit = Object.keys(work.dm).length > 0;
  // The file's order, Total rows and colours (the New Target or the AOP by pack and department file).
  const layout = bench.layout;
  const baseRows = fileOrderRows(layout, packs, cats, bench.under).rows;
  // A row's category: a pack's, or a total row's when all its packs are of one category.
  const catOfRow = (r: CdRow): string | null => {
    if (r.kind === 'pack') return cats.get(r.pack) ?? 'LRB-Others';
    const cs = new Set(r.packs.map((p) => cats.get(p) ?? 'LRB-Others'));
    return cs.size === 1 ? [...cs][0]! : null;
  };
  // The category's own total row (its packs = every pack of the category in the table): it stays when folded.
  const catTotal = new Map<string, string>();
  for (const c of new Set(baseRows.flatMap((r) => (r.kind === 'pack' ? [catOfRow(r)!] : [])))) {
    const all = baseRows.filter((r) => r.kind === 'pack' && catOfRow(r) === c).map((r) => (r.kind === 'pack' ? r.pack : ''));
    const tot = baseRows.filter((r): r is Extract<CdRow, { kind: 'sub' }> => r.kind === 'sub' && catOfRow(r) === c)
      // The widest such row, the last one on a tie ("Total CSD" after "Total CANS" when CANS is all there is).
      .filter((r) => all.every((p) => r.packs.includes(p))).reduce<Extract<CdRow, { kind: 'sub' }> | undefined>((b, r) => (!b || r.packs.length >= b.packs.length ? r : b), undefined);
    if (tot) catTotal.set(c, tot.label);
  }
  const isCatTotal = (r: CdRow) => r.kind === 'sub' && catTotal.get(catOfRow(r) ?? '') === r.label;
  const rows = baseRows.filter((r) => !hideZero || r.kind === 'sub' || (work.nt[r.pack] ?? 0) !== 0 || refs.has(r.pack))
    .filter((r) => { const c = catOfRow(r); return !c || !folded.has(c) || !catTotal.has(c) || isCatTotal(r); });
  // By category, then by pack: the CD types each pack's New Target in the table by department; each category's packs
  // must add up to the category total set in the category table (each Head's typed totals, else its packs now).
  const ntEdit = edit && ntOpen && byCat && view === 'cases' && !!onSave;
  // Directly by pack: the CD types a pack's New Target and it is spread over the departments by their cases now
  // (else by the split by sales of the months picked), so the pack's Remaining stays 0.
  const ntDirect = edit && ntOpen && !byCat && view === 'cases';
  function setPackNt(p: string, n: number) {
    const v = Math.max(0, Math.round(n));
    const keys = cols.flatMap((d) => d.chans.map((c) => ({ key: `${d.id}\u0000${c}`, d: d.id, c })));
    // The pack's new target goes to the Heads by their sales contribution of the pack (else as split now).
    const sp = splitFor(work, l, { [p]: v }, 'sales', byCat ? packMonths : cdMonths(work, l)).dm;
    let w = keys.map((k) => Math.max(0, sp[k.d]?.[k.c]?.[p] ?? 0));
    if (!w.some((x) => x > 0)) w = keys.map((k) => Math.max(0, work.dm[k.d]?.[k.c]?.[p] ?? 0));
    if (!w.some((x) => x > 0)) w = keys.map(() => 1);
    const per = largestRemainder(keys.map((k, i) => ({ key: k.key, value: w[i]! })), v);
    const dm = structuredClone(work.dm);
    for (const k of keys) ((dm[k.d] ??= {})[k.c] ??= {})[p] = per[k.key] ?? 0;
    setWork({ ...work, nt: { ...work.nt, [p]: v }, dm });
  }
  // Each cell's sales contribution (Avg, PAGO, YAGO) beside its number, with "Show average sales, YAGO and PAGO".
  const cellBench = (d: { id: string; chans: string[] }, c: string, p: string) => (d.chans.length > 1 ? chanBench(p, d.id, c) : headBench(p, d));
  const benchOf = (d: { id: string; chans: string[] }, c: string, list: string[]) => list.reduce((b, p) => { const x = cellBench(d, c, p); return { avg: b.avg + x.avg, pago: b.pago + x.pago, yago: b.yago + x.yago }; }, { avg: 0, pago: 0, yago: 0 });
  const allBench = (list: string[]) => cols.reduce((b, d) => d.chans.reduce((b2, c) => { const x = benchOf(d, c, list); return { avg: b2.avg + x.avg, pago: b2.pago + x.pago, yago: b2.yago + x.yago }; }, b), { avg: 0, pago: 0, yago: 0 });
  // A category's total row: each cell against the category total typed in Distribute by category.
  const catGapOf = (r: CdRow, d: string, c: string, now: number) => {
    if (!isCatTotal(r)) return null;
    const want = work.catT?.[d]?.[c]?.[catOfRow(r) as Category];
    if (want === undefined || want === now) return null;
    const left = want - now;
    return <div class="small warn-text" data-testid={`dept-cat-gap-${catOfRow(r)}-${d}-${c}`} title={tc('catGapHelp')}>{tc(left > 0 ? 'catLeft' : 'catOver', { n: fmtNum(Math.abs(left)) })}</div>;
  };
  const deptCols = cols.flatMap((d) => d.chans.map((c): [string, string] => [d.id, c]));
  const catRef = (c: Category) => {
    const list = Object.keys(work.nt).filter((p) => (cats.get(p) ?? 'LRB-Others') === c);
    return deptCols.reduce((sum, [d, ch]) => sum + (work.catT?.[d]?.[ch]?.[c] ?? list.reduce((a, p) => a + (work.dm[d]?.[ch]?.[p] ?? 0), 0)), 0);
  };
  const catNt = (c: Category) => Object.entries(work.nt).reduce((a, [p, n]) => a + ((cats.get(p) ?? 'LRB-Others') === c ? n : 0), 0);
  const ntChecks = CATEGORIES.filter((c) => Object.keys(work.nt).some((p) => (cats.get(p) ?? 'LRB-Others') === c)).map((c) => ({ c, want: catRef(c), now: catNt(c) }));
  const ntOff = ntChecks.filter((x) => x.want !== x.now);
  const toggleCat = (c: string) => setFolded((f) => { const n = new Set(f); if (n.has(c)) n.delete(c); else n.add(c); return n; });
  const subOf = subMap(org.packs);
  // A Head's sales: its channels, plus its routes whose delivery system matches none of them.
  const chansOf = (h: { chans: string[] }) => (h.chans.includes(NO_CHANNEL) ? h.chans : [...h.chans, NO_CHANNEL]);
  const avgOf = (h: { id: string; chans: string[] }, p: string, ms: string[]) => (ms.length ? ms.reduce((s, m) => s + chansOf(h).reduce((t, c) => t + (byChan[m]?.[`${h.id}\u0000${c}`]?.[p] ?? 0), 0), 0) / ms.length : 0);
  // PAGO as picked in step 1: the sales, the forecast closing (x pagoK), or last month's target split by Head.
  const pSrc = pagoSrcOf(work, l);
  const pk = pSrc === 'fc' ? pagoK : 1;
  const prevT = (d: string, c: string, p: string) => bench.pagoTargetDm[d]?.[c]?.[p] ?? 0;
  const headPago = (h: { id: string; chans: string[] }, p: string) => (pSrc === 'target' ? chansOf(h).reduce((s, c) => s + prevT(h.id, c, p), 0) : avgOf(h, p, [pm]) * pk);
  const headBench = (p: string, h: { id: string; chans: string[] }) => ({ avg: avgOf(h, p, months), pago: headPago(h, p), yago: avgOf(h, p, [ym]) });
  // One channel of a Head (MT, MT SSV, MT Bulk): its routes plus the people the Admin assigned to it.
  const chanAvg = (d: string, c: string, p: string, ms: string[]) => (ms.length ? ms.reduce((s, m) => s + (byChanDept[m]?.[`${d}\u0000${c}`]?.[p] ?? 0), 0) / ms.length : 0);
  const chanBench = (p: string, d: string, c: string) => ({ avg: chanAvg(d, c, p, months), pago: pSrc === 'target' ? prevT(d, c, p) : chanAvg(d, c, p, [pm]) * pk, yago: chanAvg(d, c, p, [ym]) });
  // The Target column: every route's sales, as on the Target by pack tab (routes closed since then count too).
  const pagoAll = pagoGrid(work, l, pagoK);
  const companyBench = (p: string) => ({
    avg: months.length ? months.reduce((s, m) => s + (companyByMonth[m]?.[p] ?? 0), 0) / months.length : 0,
    pago: pagoAll[p] ?? 0, yago: bench.yagoSales[p] ?? 0,
  });
  const cell = (d: string, c: string, list: string[]) => list.reduce((s, p) => s + (work.dm[d]?.[c]?.[p] ?? 0), 0);
  const salesOf = (m: string, d: string, c: string, list: string[]) => list.reduce((s, p) => s + (byChanDept[m]?.[`${d}\u0000${c}`]?.[p] ?? 0), 0);
  const bench2 = (d: string, c: string, list: string[]) => (view !== 'pago' ? salesOf(ym, d, c, list)
    : pSrc === 'target' ? list.reduce((s, p) => s + prevT(d, c, p), 0) : salesOf(pm, d, c, list) * pk);
  const show = (v: number, d: string, c: string, list: string[]) => {
    if (view === 'cases') return fmtNum(v);
    const b = bench2(d, c, list);
    if (!asPct) return <span title={`${tc('target')} ${fmtNum(v)}`}>{fmtNum(Math.round(b))}</span>;
    return <span title={`${fmtNum(v)} / ${fmtNum(Math.round(b))}`}><Gap v={gap(v, b)} /></span>;
  };
  const deptBench = (d: { id: string; chans: string[] }, list: string[]) => d.chans.reduce((s, c) => s + bench2(d.id, c, list), 0);

  /**
   * The CD changes any cell freely: only that cell changes. The pack's New Target (and the category table's
   * totals) stay; the Remaining column shows what is left to give (New Target - all cells).
   */
  function setCell(d: string, c: string, p: string, n: number) {
    const dm = structuredClone(work.dm);
    ((dm[d] ??= {})[c] ??= {})[p] = Math.max(0, Math.round(n));
    setWork({ ...work, dm });
  }
  // Shift cases of a pack from one department & channel to another: the pack's total stays.
  const cellKeys = flat.flatMap((x) => (x.kind === 'cell' ? [{ id: `${x.d.id}|${x.c}`, d: x.d.id, c: x.c, label: x.c === NO_CHANNEL ? x.d.name : x.d.chans.length > 1 ? `${x.d.name} › ${x.c}` : x.c }] : []));
  const shFrom = cellKeys.find((k) => k.id === sh.from);
  const shTo = cellKeys.find((k) => k.id === sh.to);
  const shN = Math.round(Number(sh.n.replace(/,/g, '')));
  const shHave = shFrom && sh.p ? work.dm[shFrom.d]?.[shFrom.c]?.[sh.p] ?? 0 : 0;
  const shOk = !!sh.p && !!shFrom && !!shTo && shFrom.id !== shTo.id && Number.isFinite(shN) && shN > 0 && shN <= shHave;
  function shift() {
    if (!shOk) return;
    const dm = structuredClone(work.dm);
    ((dm[shFrom!.d] ??= {})[shFrom!.c] ??= {})[sh.p] = shHave - shN;
    ((dm[shTo!.d] ??= {})[shTo!.c] ??= {})[sh.p] = (dm[shTo!.d]![shTo!.c]![sh.p] ?? 0) + shN;
    setWork({ ...work, dm });
    setSh({ ...sh, n: '' });
  }
  /**
   * The CD's own file of the target by pack and department (the New Target by department template): it
   * becomes the split as it is, and each pack's New Target (so the category table) becomes the file's total.
   */
  async function uploadSplit(file: File) {
    setUpChecks(null);
    try {
      const channels = org.depts.flatMap((d) => d.channels.map((c) => c.channel));
      const groups = Object.fromEntries(org.depts.flatMap((d) => d.channels.map((c) => [c.channel, c.grp])));
      const r = parseChannelGrid(await readSheet(file), channels, packIndex(org.packs.map((p) => p.code)), groups);
      if (r.checks.some((c) => c.level === 'error')) { setUpChecks(r.checks); return; }
      const dm: CdWork['dm'] = {};
      const nt: Grid = Object.fromEntries(Object.keys(work.nt).map((p) => [p, 0]));
      for (const d of org.depts) for (const c of d.channels) for (const [p, n] of Object.entries(r.byChannel[c.channel] ?? {})) {
        const v = Math.max(0, Math.round(n));
        ((dm[String(d.id)] ??= {})[c.channel] ??= {})[p] = v;
        nt[p] = (nt[p] ?? 0) + v;
      }
      const basis = Object.fromEntries(Object.keys(nt).map((p) => [p, 'uploaded_cd']));
      setWork({ ...work, dm, nt, splitNt: { ...nt }, basis });
      const total = Object.values(nt).reduce((a, b) => a + b, 0);
      setUpChecks([...r.checks, { level: 'info', text: tc('cdUploadDone', { n: Object.values(nt).filter((v) => v > 0).length, total: fmtNum(total) }) }]);
    } catch (x) {
      setUpChecks([{ level: 'error', text: errText(x) }]);
    }
  }
  /** Above the category table: the whole target split again (the category table changes too). */
  function splitWhole(how: How) {
    const r = splitFor(work, l, work.nt, how);
    // By category, then by pack: the Heads' category totals by (PAGO + average sales) ÷ 2 first.
    if (how === 'sales' && byCat) categoryFirstSplit({ dm: r.dm, nt: work.nt, org: l.org, sales: l.bench.sales, period: l.cycle.period, avgMonths: cdMonths(work, l), method: work.method });
    // The whole target again: the category totals typed are replaced by what the split gives.
    setWork({ ...work, dm: r.dm, basis: r.basis, splitNt: { ...work.nt }, catT: undefined });
  }
  /** The packs split again, each Head & channel keeping its category totals (the ones typed on the category table as typed). */
  /**
   * A category whose Heads were given totals that differ from its Target (Remaining not 0): its Target becomes
   * what the Heads were given, spread over its packs by their share of the average sales of the months picked.
   */
  function catTargetsFromHeads(w: CdWork): CdWork {
    if (!byCat || !w.catT) return w;
    const nt = { ...w.nt };
    let moved = false;
    for (const c of CATEGORIES) {
      const list = Object.keys(nt).filter((p) => (cats.get(p) ?? 'LRB-Others') === c);
      if (!list.length) continue;
      const typed = Object.values(w.catT).some((ch) => Object.values(ch).some((g) => g[c] !== undefined));
      if (!typed) continue;
      // Each Head's (channel's) category total typed, else its packs now.
      const heads = Object.entries(w.dm).reduce((a, [d, ch]) => a + Object.entries(ch).reduce((b, [cc, g]) => b + (w.catT?.[d]?.[cc]?.[c] ?? list.reduce((x, p) => x + (g[p] ?? 0), 0)), 0), 0);
      const tgt = list.reduce((s, p) => s + (nt[p] ?? 0), 0);
      if (heads === tgt) continue;
      const avg = list.map((p) => Math.max(0, companyBench(p).avg));
      const cur = list.map((p) => Math.max(0, nt[p] ?? 0));
      const wt = avg.some((x) => x > 0) ? avg : cur.some((x) => x > 0) ? cur : list.map(() => 1);
      const per = largestRemainder(list.map((p, i) => ({ key: p, value: wt[i]! })), Math.max(0, Math.round(heads)));
      for (const p of list) nt[p] = per[p] ?? 0;
      moved = true;
    }
    return moved ? { ...w, nt, splitNt: { ...nt } } : w;
  }
  function headCatTotals(w: CdWork): NonNullable<CdWork['catT']> {
    const out: NonNullable<CdWork['catT']> = {};
    for (const [d, ch] of Object.entries(w.dm)) for (const [c, g] of Object.entries(ch)) for (const [p, v] of Object.entries(g)) {
      const cat = cats.get(p) ?? 'LRB-Others';
      const o = ((out[d] ??= {})[c] ??= {});
      o[cat] = (o[cat] ?? 0) + (v ?? 0);
    }
    return out;
  }
  function splitWork(how: How, from: CdWork = work): CdWork {
    const work = from;
    // By category: each Head's category totals into packs by the months picked for the split by pack.
    const r = splitFor(work, l, work.nt, how, byCat ? packMonths : cdMonths(work, l));
    // The category table stays: each Head & channel keeps its category (sub category) totals; only the packs move.
    const old = withCatTargets(work.dm, work.catT, (p) => cats.get(p) ?? 'LRB-Others', Object.keys(work.nt));
    if (how !== 'uploaded' && byCat) keepCategoryTotals(r.dm, old, work.nt, cols.flatMap((d) => d.chans.map((c): [string, string] => [d.id, c])), (p) => cats.get(p) ?? 'LRB-Others', subOf);
    return { ...work, dm: r.dm, basis: r.basis, splitNt: { ...work.nt }, ...(byCat ? {} : { catT: undefined }) };
  }
  function split(how: How) { setWork(splitWork(how)); }
  /** Save and split by pack: the packs by sales contribution within the category totals, then saved. */
  function saveSplit() {
    // An uploaded split (Admin's target by pack & department, or the CD's own upload) with no category total
    // typed is saved as uploaded: it is not split again by sales.
    const uploaded = Object.keys(work.nt).length > 0 && Object.keys(work.nt).every((p) => (work.basis?.[p] ?? '').startsWith('uploaded'));
    // Heads' category totals typed beyond the Target: the Target follows them (packs by sales contribution) first.
    const split = uploaded && !work.catT ? work : splitWork('sales', catTargetsFromHeads(work));
    // Each Head's (channel's) category totals as split: they stay, so a change of a pack in the table by pack
    // shows on the category's total row how many cases that Head still needs to reach its total.
    const next = byCat ? { ...split, catT: headCatTotals(split) } : split;
    setWork(next);
    void onSave?.(next);
  }
  /** Back to the starting split for one pack (by the average sales, or the uploaded split it came from). */
  function resetPack(p: string) {
    // A pack in the saved target: back to its saved target and split.
    if (p in saved.nt && Object.values(saved.dm).some((ch) => Object.values(ch).some((g) => p in g))) {
      const dm = structuredClone(work.dm);
      for (const d of Object.keys(dm)) for (const c of Object.keys(dm[d]!)) delete dm[d]![c]![p];
      for (const [d, ch] of Object.entries(saved.dm)) for (const [c, g] of Object.entries(ch)) if (p in g) ((dm[d] ??= {})[c] ??= {})[p] = g[p]!;
      const v = saved.nt[p] ?? 0;
      return setWork({ ...work, dm, nt: { ...work.nt, [p]: v }, splitNt: { ...work.splitNt, [p]: v } });
    }
    const b = work.basis[p] ?? '';
    const how: How = b.startsWith('uploaded') ? 'uploaded' : b === 'prev_target' ? 'prev' : 'sales';
    const r = splitFor(work, l, { [p]: work.nt[p] ?? 0 }, how);
    const dm = structuredClone(work.dm);
    for (const d of Object.keys(dm)) for (const c of Object.keys(dm[d]!)) delete dm[d]![c]![p];
    for (const [d, ch] of Object.entries(r.dm)) for (const [c, g] of Object.entries(ch)) if (p in g) ((dm[d] ??= {})[c] ??= {})[p] = g[p]!;
    setWork({ ...work, dm, basis: { ...work.basis, ...r.basis } });
  }
  /** Months for the split by pack: each Head & channel keeps its category totals, only the packs move. */
  function setPackMonths(m: string[]) {
    const next = { ...work, packMonths: m };
    if (!m.length) return setWork(next);
    const r = splitFor(work, l, work.nt, 'sales', m);
    const old = withCatTargets(work.dm, work.catT, (p) => cats.get(p) ?? 'LRB-Others', Object.keys(work.nt));
    keepCategoryTotals(r.dm, old, work.nt, cols.flatMap((d) => d.chans.map((c): [string, string] => [d.id, c])), (p) => cats.get(p) ?? 'LRB-Others', subOf);
    setWork({ ...next, dm: r.dm, basis: r.basis, catT: headCatTotals({ ...work, dm: old }) });
  }
  function setMonths(m: string[]) {
    // New months: the split by sales is made again with them.
    const next = { ...work, avgMonths: m };
    if (!m.length) return setWork(next);
    if (byCat) {
      // By category: each category keeps its total; its packs (CAN, SSNR, MSPET…) by their share of the sales of
      // the new months (every pack of the category with sales), then each pack to the Heads by their sales share.
      const avg = (p: string) => m.reduce((a, mo) => a + Math.max(0, companyByMonth[mo]?.[p] ?? 0), 0) / m.length;
      const sold = [...new Set(m.flatMap((mo) => Object.keys(companyByMonth[mo] ?? {})))];
      const nt: Grid = { ...work.nt };
      for (const c of CATEGORIES) {
        const list = [...new Set([...Object.keys(nt), ...sold])].filter((p) => (cats.get(p) ?? 'LRB-Others') === c && ((nt[p] ?? 0) > 0 || avg(p) > 0));
        const tgt = work.catFix?.[c] ?? list.reduce((a, p) => a + Math.round(nt[p] ?? 0), 0);
        const w = list.map(avg);
        if (!tgt || !w.some((x) => x > 0)) continue;
        const per = largestRemainder(list.map((p, i) => ({ key: p, value: w[i]! })), tgt);
        for (const p of list) nt[p] = per[p] ?? 0;
      }
      const r = splitFor(next, l, nt, 'sales');
      return setWork({ ...next, nt, splitNt: { ...nt }, dm: r.dm, basis: r.basis, catT: {} });
    }
    const r = splitFor(next, l, work.nt, 'sales');
    keepCategoryTotals(r.dm, work.dm, work.nt, cols.flatMap((d) => d.chans.map((c): [string, string] => [d.id, c])), (p) => cats.get(p) ?? 'LRB-Others', subOf);
    setWork({ ...next, dm: r.dm, basis: r.basis, splitNt: { ...work.nt } });
  }
  const badPacks = packs.filter((p) => org.depts.reduce((s, d) => s + deptPack(work.dm, String(d.id), p), 0) !== work.nt[p]);
  const uploadedSplit = bench.upload?.mode === 'dept';
  const calcOn = !uploadedSplit || useCalc;
  const fromUpload = Object.values(work.basis).some((b) => b.startsWith('uploaded'));
  const fromPrev = Object.values(work.basis).some((b) => b === 'prev_target');
  const prevOk = hasPrev(work, l);

  const seg = segmentHead(org);
  // The months of the average whose sales file has no Customer Segment column.
  const segMiss = seg ? [...new Set([...months, pm])].filter((m) => bench.sales[m] && !bench.attr[m]) : [];
  return (
    <>
      {uploadedSplit && (
        <div class="cd-choice" role="radiogroup" aria-label={tc('cdHowTitle')} data-testid="cd-choice">
          <b class="cd-choice-q">{tc('cdHowTitle')}</b>
          <div class="cd-choice-opts">
            <label class={`cd-opt${!useCalc ? ' on' : ''}`}><input type="radio" name="cd-how" checked={!useCalc} disabled={!edit} data-testid="cd-how-uploaded"
              onChange={() => { setUseCalc(false); split('uploaded'); }} /> <span>{tc('cdHowUploaded')}</span></label>
            <label class={`cd-opt${useCalc ? ' on' : ''}`}><input type="radio" name="cd-how" checked={useCalc} disabled={!edit} data-testid="cd-how-calc"
              onChange={() => { setUseCalc(true); split('sales'); }} /> <span>{tc('cdHowCalc')}</span></label>
          </div>
          {!useCalc && <p class="small muted">{tc('cdUploadedHelp')}</p>}
        </div>
      )}
      {/* Every setting of the split in one box; how it is worked out opens from its one-line summary. */}
      {(calcOn || hasSplit) && (
        <div class="card ds-box cd-dept-box" data-testid="cd-dept-box">
          <div class="toolbar">
            {calcOn && <MonthDrop period={cycle.period} months={months} available={bench.available} disabled={!edit} onChange={setMonths} title={tc('avgBasedOn')} />}
            {hasSplit && (
              <>
                <b class="small">{tc('cdDistHow')}</b>
                <div class="seg" role="radiogroup" aria-label={tc('cdDistHow')} data-testid="cd-dist-how">
                  <label class={`tab${byCat ? ' on' : ''}`}><input type="radio" name="cd-dist" checked={byCat} onChange={() => setByCat(true)} data-testid="cd-dist-cat" />{tc('cdDistCat')}</label>
                  <label class={`tab${byCat ? '' : ' on'}`}><input type="radio" name="cd-dist" checked={!byCat} onChange={() => setByCat(false)} data-testid="cd-dist-pack" />{tc('cdDistPack')}</label>
                </div>
                <MonthColsToggle on={byMo} set={flipMo} testid="dept-month-cols" />
              </>
            )}
            {hasSplit && edit && (
              <>
                <label class="small" title={tc('ntOpenHelp')}><input type="checkbox" data-testid="cd-nt-open" checked={ntOpen} onChange={(e) => setNtOpen(e.currentTarget.checked)} /> {tc('ntOpen')}</label>
                <span class="toolbar cd-upload-split" data-testid="cd-upload-split">
                  <b class="small">{tc('cdUploadTitle')}</b>
                  <label class="btn" title={tc('cdUploadHelp')}>{tc('cdUploadPick')}<input type="file" accept=".xlsx" class="visually-hidden" data-testid="cd-upload-file" onChange={(e) => { const f = e.currentTarget.files?.[0]; e.currentTarget.value = ''; if (f) void uploadSplit(f); }} /></label>
                  <button type="button" class="btn link" onClick={() => void T.newTargetByDept(org as never, cycle.period)}>{tc('downloadTemplate')}</button>
                </span>
              </>
            )}
          </div>
          {hasSplit && edit && upChecks && <div class="small" data-testid="cd-upload-checks">{upChecks.map((c, i) => <div key={i} class={c.level === 'error' ? 'bad-text' : c.level === 'warning' ? 'warn-text' : 'ok-text'}>{c.text}</div>)}</div>}
          {calcOn && segMiss.length > 0 && seg && <div class="banner warn small" data-testid="cd-seg-missing"><b>{tc('cdSegMissing', { months: monthsLabel(segMiss), ssv: seg.chan('MT SSV'), bulk: seg.chan('MT Bulk') })}</b></div>}
          <details class="small muted cd-how-note" data-testid="split-how">
            <summary>{calcOn && (fromUpload ? tc('splitHowUploaded') : fromPrev ? tc('splitHowPrev', { months: monthsLabel(prevTargetMonths(bench.deptChannel, months)) }) : tc('splitHowSales', { months: monthsLabel(months), pago: pm }))} <b>{tc('howItWorks')}</b></summary>
            {calcOn && <p class="cy-formula" data-testid="split-formula"><b>{tc('formulaWord')}</b> {fromUpload ? tc('formulaUploaded') : fromPrev
              ? tc('formulaPrev', { months: monthsLabel(prevTargetMonths(bench.deptChannel, months)) })
              : tc('formulaSales', { months: monthsLabel(months) })}</p>}
            {calcOn && seg && <p data-testid="cd-seg-note">{tc('cdSegNote', { ssv: seg.chan('MT SSV'), bulk: seg.chan('MT Bulk'), mt: seg.chan('MT') })}</p>}
            {hasSplit && edit && <p><b>{tc('ntOpen')}:</b> {tc('ntOpenHelp')}</p>}
            {hasSplit && edit && <p><b>{tc('cdUploadTitle')}</b> {tc('cdUploadHelp')}</p>}
          </details>
        </div>
      )}
      {hasSplit && byMo && <SalesHistory period={cycle.period} sales={bench.sales} available={bench.available} testid="dept-hist" depts={histDepts(l, work)} target={(list) => list.reduce((a, p) => a + (work.nt[p] ?? 0), 0)}
        rows={rows.map((r) => (r.kind === 'sub' ? { key: r.label, label: r.label, list: r.packs, cls: `sub l${r.level}` } : { key: r.pack, label: <bdi>{r.pack}</bdi>, list: [r.pack], cls: '' }))} />}
      {hasSplit && byCat && <CdByCategory salesSplit={(nt) => splitFor(work, l, nt, 'sales').dm} saved={saved} uploaded={bench.uploaded} work={work} heads={cols} cats={cats} subOf={subOf} bench={headBench} company={companyBench} salesPacks={salesPacks} chanBench={chanBench} editable={edit} targetEditable={edit && ntOpen} setWork={setWork} onSaveSplit={edit && calcOn && onSave ? saveSplit : undefined} splitBar={edit && calcOn ? (
        <div class="toolbar cd-split-bar" data-testid="split-bar-cat">
          <b class="small">{tc('splitAllTitle')}</b>
          {prevOk && <button type="button" class="btn" data-testid="split-prev-cat" onClick={() => splitWhole('prev')}>{tc('splitByPrev')}</button>}
          <button type="button" class="btn split-sales" data-testid="split-avg-cat" onClick={() => splitWhole('sales')}>{tc('splitAll')}</button>
          <MethodSelect value={work.method ?? 'mix'} onChange={(m) => setWork({ ...work, method: m })} id="cat" />
          <span class="muted small" data-testid="split-note">{tc(methodNote(work.method))}</span>
        </div>
      ) : undefined} />}
      <Section title={tc('deptTitle', { period: cycle.period })} right={
        <div class="toolbar">
          {edit && calcOn && prevOk && <button type="button" class={`btn${fromPrev ? ' primary' : ''}`} aria-pressed={fromPrev} data-testid="split-prev" onClick={() => split('prev')}>{tc('splitByPrev')}</button>}
          {edit && calcOn && <button type="button" class="btn split-sales" aria-pressed={!fromPrev && !fromUpload} data-testid="split-all" onClick={() => split('sales')}>{tc('splitAll')}</button>}
          {edit && calcOn && <MethodSelect value={work.method ?? 'mix'} onChange={(m) => setWork({ ...work, method: m })} id="dept" />}
          {edit && calcOn && <span class="muted small" data-testid="split-note">{tc(methodNote(work.method))}</span>}
          {edit && uploadedSplit && !useCalc && <button type="button" class="btn" data-testid="split-uploaded" title={tc('backToUploadedHelp')} onClick={() => split('uploaded')}>{tc('backToUploaded')}</button>}
          <label class="small"><input type="checkbox" checked={hideZero} onChange={(e) => setHideZero(e.currentTarget.checked)} /> {tc('hideZero')}</label>
          {hasSplit && catTotal.size > 0 && <>
            <button type="button" class="btn link" data-testid="dept-expand-all" onClick={() => setFolded(new Set())}>{t('dsExpandAll')}</button>
            <button type="button" class="btn link" data-testid="dept-collapse-all" onClick={() => setFolded(new Set(catTotal.keys()))}>{t('dsCollapseAll')}</button>
          </>}
          <Tabs<View> value={view} onChange={setView} items={[{ id: 'cases', label: tc('viewSplit') }, { id: 'pago', label: tc('vsPagoSales') }, { id: 'yago', label: tc('vsYagoSales') }]} />
          {view !== 'cases' && (
            <span class="toolbar" role="radiogroup" aria-label={tc('showAs')} data-testid="cd-view-as" style={{ gap: '6px' }}>
              <label class="small"><input type="radio" name="cd-view-as" checked={asPct} data-testid="cd-view-pct" onChange={() => setAsPct(true)} /> {tc('showAsPct')}</label>
              <label class="small"><input type="radio" name="cd-view-as" checked={!asPct} data-testid="cd-view-abs" onChange={() => setAsPct(false)} /> {tc('showAsSales', { what: view === 'pago' ? 'PAGO' : 'YAGO' })}</label>
            </span>
          )}
        </div>
      }>
        {!hasSplit && <p class="muted">{tc('noSplitYet')}</p>}
        {hasSplit && view === 'pago' && !Object.keys(work.nt).some((p) => cols.some((d) => d.chans.some((c) => bench2(d.id, c, [p]) !== 0))) && (
          <div class="banner warn small" data-testid="dept-no-pago">{tc(pSrc === 'target' ? 'noPagoTarget' : 'noPagoSales', { m: pm })}</div>
        )}
        {hasSplit && badPacks.length > 0 && <div class="banner warn">{tc('packsNotAdding', { n: badPacks.length })}</div>}
        {hasSplit && edit && (
          <div class="toolbar cd-pack-shift" data-testid="cd-pack-shift">
            <b class="small">{tc('shiftTitle')}</b>
            <select value={sh.p} aria-label={tc('pack')} data-testid="shift-pack" onChange={(e) => setSh({ ...sh, p: e.currentTarget.value })}>
              <option value="">{tc('pack')}…</option>
              {baseRows.flatMap((r) => (r.kind === 'pack' ? [<option key={r.pack} value={r.pack}>{r.pack}</option>] : []))}
            </select>
            <select value={sh.from} aria-label={tc('shiftFrom')} data-testid="shift-from" onChange={(e) => setSh({ ...sh, from: e.currentTarget.value })}>
              <option value="">{tc('shiftFrom')}…</option>
              {cellKeys.map((k) => <option key={k.id} value={k.id}>{k.label}{sh.p ? ` (${fmtNum(work.dm[k.d]?.[k.c]?.[sh.p] ?? 0)})` : ''}</option>)}
            </select>
            <span>→</span>
            <select value={sh.to} aria-label={tc('shiftTo')} data-testid="shift-to" onChange={(e) => setSh({ ...sh, to: e.currentTarget.value })}>
              <option value="">{tc('shiftTo')}…</option>
              {cellKeys.map((k) => <option key={k.id} value={k.id}>{k.label}{sh.p ? ` (${fmtNum(work.dm[k.d]?.[k.c]?.[sh.p] ?? 0)})` : ''}</option>)}
            </select>
            <input type="text" inputMode="numeric" style={{ width: '7em' }} value={sh.n} placeholder={tc('shiftCases')} aria-label={tc('shiftCases')} data-testid="shift-n" onInput={(e) => setSh({ ...sh, n: e.currentTarget.value })} />
            <button type="button" class="btn primary" data-testid="shift-apply" disabled={!shOk} onClick={shift}>{tc('shiftApply')}</button>
            {sh.p && shFrom && sh.n.trim() !== '' && shN > shHave && <span class="small bad-text">{tc('shiftTooMany', { n: fmtNum(shHave) })}</span>}
            <span class="muted small">{tc('shiftHelp')}</span>
          </div>
        )}
        {hasSplit && ntEdit && (
          <div class={`banner ${ntOff.length ? 'warn' : 'info'} small cd-nt-checks`} data-testid="cd-nt-checks">
            <span>{tc('cdNtEditHelp')}</span>
            <ul>{ntChecks.map((x) => (
              <li key={x.c} class={x.want === x.now ? 'ok-text' : 'bad-text'} data-testid={`cd-nt-check-${x.c}`}>
                {tc('cdNtCheck', { c: x.c, now: fmtNum(x.now), want: fmtNum(x.want), d: `${x.now - x.want > 0 ? '+' : ''}${fmtNum(x.now - x.want)}` })}
              </li>
            ))}</ul>
            <button type="button" class="btn primary" data-testid="cd-nt-save-split" disabled={ntOff.length > 0} title={ntOff.length ? tc('cdNtLocked') : tc('cdNtSaveHelp')} onClick={saveSplit}>{tc('catSaveSplit')}</button>
            {ntOff.length > 0 && <span class="small">{tc('cdNtLocked')}</span>}
          </div>
        )}
        {hasSplit && (
          <div class="toolbar cd-dept-bench-bar">
            {byCat && <><b class="small">{tc('packMonthsTitle')}</b><MonthDrop testid="pack-month-picker" period={cycle.period} months={packMonths} available={bench.available} disabled={!edit} onChange={setPackMonths} title={tc('packMonthsTitle')} /></>}
            <label class="small"><input type="checkbox" data-testid="cd-dept-bench" checked={showB} disabled={view !== 'cases'} onChange={(e) => toggleB(e.currentTarget.checked)} />{' '}{tc('showBench')}</label>
            {ntDirect && <span class="small muted" data-testid="cd-nt-direct-help">{tc('cdNtDirectHelp')}</span>}
            <UndoBar />
            <span class="spacer" />
            {actions}
          </div>
        )}
        {hasSplit && (
          <><TableWrap class="cy-tall"><table class={`ad-table cy-table cy-grid-table${benchCols ? ' cd-bench-cols' : ''}`} data-testid="dept-table">
            <thead>
              <tr><th rowSpan={2}>{tc('pack')}</th><th rowSpan={2} class="num cd-nt-col">{tc('newTarget')}</th>
                {benchCols && <th colSpan={3} class="grp">{tc('cdAllSales')}</th>}

                {heads.map((h) => (h.kind === 'dept'
                  ? <th key={`h${h.d.id}`} colSpan={h.span * (benchCols ? 4 : 1)} class="grp">{h.d.name}</th>
                  : <th key={`t${h.label}`} rowSpan={2} class="num tot cd-tot-col">{h.label}</th>))}
                <th rowSpan={2} class="num">ABC</th><th rowSpan={2} class="num" title={tc('cdRemainingHelp')}>{tc('cdRemaining')}</th>
                {edit && <th rowSpan={2}><span class="visually-hidden">{tc('resetRow')}</span></th>}
              </tr>
              <tr>{benchCols && <BenchHead team />}{flat.filter((x) => x.kind === 'cell').map((x) => x.kind === 'cell' && [<th key={`${x.d.id}${x.c}`} class="num">{x.c === NO_CHANNEL ? x.d.name : x.c}</th>, benchCols ? <BenchHead key={`b${x.d.id}${x.c}`} /> : null])}</tr>
            </thead>
            <tbody>{rows.map((r) => {
              const list = r.kind === 'sub' ? r.packs : [r.pack];
              const abc = cols.reduce((s, d) => s + d.chans.reduce((a, c) => a + cell(d.id, c, list), 0), 0);
              const nt = list.reduce((s, p) => s + (work.nt[p] ?? 0), 0);
              const off = r.kind === 'pack' && abc !== nt;
              const abcBench = cols.reduce((s, d) => s + deptBench(d, list), 0);
              const all = benchCols ? allBench(list) : null;
              return (
                <tr key={r.kind === 'sub' ? r.label : r.pack} class={`${r.kind === 'sub' ? `sub l${r.level}` : off ? 'bad' : ''} cd-file`} style={rowColour(r.kind === 'sub' ? r.label : r.pack)}>
                  <td>{isCatTotal(r) ? (() => { const c = catOfRow(r)!; const open = !folded.has(c); return (
                    <button type="button" class="btn link cat-tog" aria-expanded={open} data-testid={`dept-fold-${c}`} onClick={() => toggleCat(c)}>
                      <span aria-hidden="true">{open ? '▾' : '▸'}</span> <bdi>{r.kind === 'sub' ? r.label : ''}</bdi>
                    </button>); })() : <bdi>{r.kind === 'sub' ? r.label : r.pack}</bdi>}</td>
                  <td class="num cd-nt-col">{r.kind === 'pack' && ntEdit
                    ? <NumCell value={nt} label={`${r.pack} ${tc('newTarget')}`} onChange={(n) => setWork({ ...work, nt: { ...work.nt, [r.pack]: Math.max(0, Math.round(n)) } })} />
                    : r.kind === 'pack' && ntDirect
                      ? <NumCell value={nt} label={`${r.pack} ${tc('newTarget')}`} onChange={(n) => setPackNt(r.pack, n)} />
                      : <b>{fmtNum(nt)}</b>}
                    {(() => {
                      // The row's share of its category total (Total CSD typed in Distribute by category, else its packs).
                      const c = catOfRow(r);
                      if (!c || !byCat) return null;
                      const of = work.catFix?.[c] ?? catNt(c as Category);
                      if (isCatTotal(r)) {
                        const left = (work.catFix?.[c] ?? nt) - nt;
                        return left !== 0 && <div class="small warn-text" data-testid={`dept-left-${c}`}>{tc(left > 0 ? 'catLeft' : 'catOver', { n: fmtNum(Math.abs(left)) })}</div>;
                      }
                      return of > 0 && <div class="small muted" data-testid={`dept-share-${r.kind === 'pack' ? r.pack : r.label}`} title={tc('cdShareOfHelp')}>{(nt / of * 100).toFixed(1)}%</div>;
                    })()}
                    {view !== 'cases' && <div class="small muted" data-testid={r.kind === 'pack' ? `dept-ref-${r.pack}` : undefined}>{view === 'pago' ? 'PAGO' : 'YAGO'} {fmtNum(Math.round(abcBench))}</div>}
                    {isCatTotal(r) && ntEdit && (() => { const g = nt - catRef(catOfRow(r) as Category); return g !== 0 && <div class="small warn-text" data-testid={`dept-cat-gap-${catOfRow(r)}-nt`}>{tc('catGap', { n: `${g > 0 ? '+' : ''}${fmtNum(g)}` })}</div>; })()}</td>
                  {benchCols && all && <BenchCells v={nt} b={all} team />}

                  {flat.map((x) => (x.kind === 'cell' ? [
                    <td key={`${x.d.id}${x.c}`} class="num">
                      {r.kind === 'pack' && edit && view === 'cases'
                        ? <NumCell value={cell(x.d.id, x.c, list)} label={`${r.pack} ${x.c}`} onChange={(n) => setCell(x.d.id, x.c, r.pack, n)} />
                        : show(cell(x.d.id, x.c, list), x.d.id, x.c, list)}
                      {catGapOf(r, x.d.id, x.c, cell(x.d.id, x.c, list))}
                    </td>,
                    benchCols ? <BenchCells key={`b${x.d.id}${x.c}`} v={cell(x.d.id, x.c, list)} b={benchOf(x.d, x.c, list)} /> : null,
                  ] : (
                    <td key={`t${x.label}`} class="num tot">{(() => {
                      const v = x.cells.reduce((s2, k) => s2 + cell(k.d, k.c, list), 0);
                      const b = x.cells.reduce((s2, k) => s2 + bench2(k.d, k.c, list), 0);
                      return view === 'cases' ? fmtNum(v) : asPct ? <Gap v={gap(v, b)} /> : fmtNum(Math.round(b));
                    })()}</td>
                  )))}
                  <td class="num tot">{view === 'cases' ? fmtNum(abc) : asPct ? <Gap v={gap(abc, abcBench)} /> : fmtNum(Math.round(abcBench))}</td>
                  <td class={`num cd-rem${nt - abc ? ' bad' : ''}`} data-testid={r.kind === 'pack' ? `pack-rem-${r.pack}` : undefined}><b>{nt - abc > 0 ? '+' : ''}{fmtNum(nt - abc)}</b></td>
                  {edit && <td>{r.kind === 'pack' && <button type="button" class="btn link" data-testid={`reset-${r.pack}`} title={tc('resetRowHelp')} onClick={() => resetPack(r.pack)}>{tc('resetRow')}</button>}</td>}
                </tr>
              );
            })}</tbody>
          </table></TableWrap></>
        )}
        <p class="small muted">{view === 'cases' ? tc('deptFoot') : tc('deptFootGap', { m: view === 'pago' ? pm : ym })}</p>
      </Section>
      {view !== 'cases' && hasSplit && <HeadSales work={work} l={l} cols={cols} byChan={byChan} refMonth={view === 'pago' ? pm : ym} />}
    </>
  );
}

// ---------- the summary cards (category vs YAGO / PAGO sales / AOP) ----------

export function cdDashboard(work: CdWork, l: Loaded) {
  const cats = catMap(l.org);
  // Sales and AOP count every pack of the group, also packs with no target this month.
  const all = [...new Set([...Object.keys(work.nt), ...Object.keys(l.bench.yagoSales), ...Object.keys(l.bench.pagoSales), ...Object.keys(l.bench.aopNow)])];
  const groups: { label: string; packs: string[] }[] = [
    ...CATEGORIES.map((c) => ({ label: c, packs: all.filter((p) => (cats.get(p) ?? 'LRB-Others') === c) })),
    { label: 'Total LRB', packs: all },
  ];
  const sum = (g: Grid, list: string[]) => list.reduce((s, p) => s + (g[p] ?? 0), 0);
  return groups.map((g) => {
    const nt = sum(work.nt, g.packs);
    const yago = sum(l.bench.yagoSales, g.packs), pago = sum(pagoGrid(work, l, 1), g.packs), aop = sum(l.bench.aopNow, g.packs);
    return { label: g.label, nt, yago, pago, aop, vsYago: gap(nt, yago), vsPago: gap(nt, pago), vsAop: gap(nt, aop) };
  });
}

// ---------- the whole CD workbook ----------

async function downloadWorkbook(work: CdWork, l: Loaded) {
  const { org, bench, cycle } = l;
  const cats = catMap(org);
  const catOf = (p: string) => cats.get(p) ?? 'LRB-Others';
  // Sales by channel of a month: the routes' sales, plus the people assigned to a channel (MT SSV, MT Bulk).
  const byChan = groupSales(bench.sales, salesChannelKey(org));
  const chanOf = (m: string) => {
    const out = structuredClone(byChan[m] ?? {});
    for (const [k, g] of Object.entries(bench.attr[m] ?? {})) {
      const t = (out[k] ??= {});
      for (const [p, n] of Object.entries(g)) t[p] = (t[p] ?? 0) + n;
    }
    return out;
  };
  const yChan = chanOf(yagoOf(cycle.period));
  const pChan = chanOf(pagoOf(cycle.period));
  const round = (g: Grid | undefined) => Object.fromEntries(Object.entries(g ?? {}).map(([p, n]) => [p, Math.round(n)]));
  const deptCols = orderedDeptCols(org.depts, NO_CHANNEL);
  const headsOf = <T,>(f: (d: string, c: string) => T) => deptCols.map((d) => {
    const dept = org.depts.find((x) => String(x.id) === d.id);
    return { name: dept?.code || dept?.name || d.id, chans: d.chans.map((c) => ({ label: c === NO_CHANNEL ? dept?.name ?? c : c, ...f(d.id, c) })) };
  });
  const key = (d: string, c: string) => `${d}\u0000${c}`;
  const { gmSheet, managerSheets, mixSheet, summarySheet, PRINT_FEATURE } = await import('../../cycle/approval');
  const sheets = [
    // As the approval template's first sheet: target vs YAGO, PAGO and PLAN with the Total rows and the pack mix.
    gmSheet({ period: cycle.period, layout: bench.layout, under: bench.under, catOf, target: work.nt, yago: bench.yagoSales, pago: bench.pagoSales, plan: bench.aopNow, heads: [] }),
    // By Manager: the target by Head and channel, vs the YAGO sales of each channel.
    ...managerSheets({
      period: cycle.period, target: work.nt, layout: bench.layout, under: bench.under, catOf,
      heads: headsOf((d, c) => ({ g: work.dm[d]?.[c] ?? {} })),
      yagoHeads: headsOf((d, c) => ({ g: round(yChan[key(d, c)]) })),
    }),
    // As the Mix sheet: per category, the share of each channel in the PAGO sales and in the target.
    mixSheet(cycle.period, headsOf((d, c) => ({ target: work.dm[d]?.[c] ?? {}, pago: pChan[key(d, c)] ?? {}, yago: yChan[key(d, c)] ?? {} })), catOf, CATEGORIES),
    summarySheet(cycle.period, cdDashboard(work, l).map((c) => ({ label: c.label, nt: c.nt, yago: c.yago, pago: c.pago, aop: c.aop }))),
  ];
  await writeWorkbook(`cd_${cycle.ws}_${cycle.period}.xlsx`, [], { pre: sheets, features: [PRINT_FEATURE] });
}

// ---------- the approval workbook for signing ----------

/** The approval workbook of the CD's final target (Template For Approval layout). */
export async function downloadApprovalOf(work0: CdWork, lIn: Loaded, fc?: PagoFc | null, unit: 'cases' | '8oz' = 'cases'): Promise<string | null> {
  // In 8oz: every pack number times its 8oz rate (Cycle setup › 8oz rates), as the CD screen's 8oz view.
  const oz = unit === '8oz' ? to8oz(lIn, work0) : null;
  const work = oz?.work ?? work0;
  const l0 = oz?.l ?? lIn;
  const sfx = oz ? '_8oz' : '';
  // PAGO forecast closing: the PAGO month's actual sales grow by sales by day x remaining days.
  // The screens' data may carry the Admin's forecast already: scale only by what is left.
  // PAGO as the CD picked it: the sales as uploaded, the forecast closing, or last month's target.
  const src = pagoSrcOf(work, l0);
  const k = work.pagoSrc === 'sales' || src === 'target' ? 1 : fcFactor(fc) / (l0.bench.fcK || 1);
  const pmo = pagoOf(l0.cycle.period);
  const scale = (g: Grid) => Object.fromEntries(Object.entries(g).map(([p, n]) => [p, n * k]));
  const l1: Loaded = k === 1 ? l0 : {
    ...l0,
    bench: {
      ...l0.bench,
      pagoSales: scale(l0.bench.pagoSales),
      sales: { ...l0.bench.sales, ...(l0.bench.sales[pmo] ? { [pmo]: Object.fromEntries(Object.entries(l0.bench.sales[pmo]!).map(([r, g]) => [r, scale(g)])) } : {}) },
    },
  };
  const l: Loaded = src !== 'target' ? l1 : { ...l1, bench: { ...l1.bench, pagoSales: l1.bench.pagoTarget } };
  const { org, bench, cycle } = l;
  // The target is the New Target as saved (step 2, or as changed in step 3); the split follows it.
  const final0 = cdReconcile(work);
  const final = { ...final0, nt: Object.keys(work.nt).length ? work.nt : final0.nt };
  // By Manager follows the target by pack (step 2): a pack whose department split no longer adds up to it (the
  // split was made before the last change) is spread again by the split's shares.
  const cols = orderedDeptCols(org.depts, NO_CHANNEL);
  const shown = new Set(cols.flatMap((d) => d.chans.map((c) => `${d.id}\u0000${c}`)));
  const dmT: Record<string, Record<string, Grid>> = {};
  for (const d of cols) for (const c of d.chans) ((dmT[d.id] ??= {})[c] = { ...(final.dm[d.id]?.[c] ?? {}) });
  const stale: string[] = [];
  const allPacks = new Set([...Object.keys(final.nt), ...cols.flatMap((d) => d.chans.flatMap((c) => Object.keys(dmT[d.id]![c]!)))]);
  for (const p of allPacks) {
    const want = final.nt[p] ?? 0;
    let got = 0;
    for (const d of cols) for (const c of d.chans) got += dmT[d.id]![c]![p] ?? 0;
    if (Math.abs(got - want) < 0.5) continue;
    stale.push(p);
    if (got > 0) {
      // Whole cases that add up to the target exactly.
      const keys = cols.flatMap((d) => d.chans.filter((c) => (dmT[d.id]![c]![p] ?? 0) > 0).map((c) => ({ key: `${d.id}\u0000${c}`, d: d.id, c })));
      const per = largestRemainder(keys.map((k) => ({ key: k.key, value: (dmT[k.d]![k.c]![p]! * Math.max(0, Math.round(want))) / got })), Math.max(0, Math.round(want)));
      for (const k of keys) dmT[k.d]![k.c]![p] = per[k.key] ?? 0;
    }
  }
  const hidden = Object.entries(final.dm).flatMap(([d, ch]) => Object.entries(ch).filter(([c, g]) => !shown.has(`${d}\u0000${c}`) && Object.values(g).some((n) => n)).map(([c]) => org.depts.find((x) => String(x.id) === d)?.name ?? c));
  const layout = bench.layout;
  const cats = catMap(org);
  // The admin's own template (Cycle setup): filled with the numbers, everything else kept as it is.
  const tpl = await api<{ name: string; data: string | null }>('GET', `/api/data/${cycle.ws}/approval-template`).catch(() => null);
  if (tpl?.data) {
    const { fillApprovalTemplate } = await import('../../cycle/approvalTemplate');
    const pidx = packIndex(org.packs.map((p) => p.code));
    const idx = routeIndex(org);
    const byChan = groupSales(bench.sales, salesChannelKey(org));
    // YAGO only: the people the Admin assigned to a channel (MT SSV, MT Bulk) count in it (once, see loadAll).
    const ymo = yagoOf(cycle.period);
    for (const [k, g] of Object.entries(l0.bench.attr[ymo] ?? {})) {
      const t = ((byChan[ymo] ??= {})[k] ??= {});
      for (const [p, n] of Object.entries(g)) t[p] = (t[p] ?? 0) + n;
    }
    // Last month's target as PAGO: each Head & channel's split of that cycle.
    if (src === 'target') byChan[pmo] = Object.fromEntries(Object.entries(bench.pagoTargetDm).flatMap(([d, ch]) => Object.entries(ch).map(([c, g]) => [`${d}\u0000${c}`, g])));
    const salesOf = (key: string) => Object.fromEntries(Object.entries(byChan).map(([m, k]) => [m, k[key] ?? {}]));
    const r = fillApprovalTemplate(Uint8Array.from(atob(tpl.data), (ch) => ch.charCodeAt(0)), {
      period: cycle.period, target: final.nt, yago: bench.yagoSales, pago: bench.pagoSales, plan: bench.aopNow,
      channels: cols.flatMap((d) => {
        const dept = org.depts.find((x) => String(x.id) === d.id);
        return d.chans.map((c) => ({
          label: c === NO_CHANNEL ? dept?.name ?? c : c, g: dmT[d.id]?.[c] ?? {},
          // A Head with one channel: the Mix sheet may name the Head instead of the channel.
          alias: d.chans.length === 1 ? [dept?.name ?? '', dept?.code ?? ''] : [],
          sales: salesOf(`${d.id}\u0000${c}`),
        }));
      }),
      catOf: (p) => cats.get(p) ?? 'LRB-Others',
      codeOf: (n) => pidx.get(packKey(n)) ?? null,
    });
    const ext = r.macro ? 'xlsm' : 'xlsx';
    const blob = new Blob([r.data as Uint8Array<ArrayBuffer>], { type: ext === 'xlsm' ? 'application/vnd.ms-excel.sheet.macroEnabled.12' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Target_For_Approval_${cycle.period}${sfx}.${ext}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    const notes = [
      r.missing.length ? tc('tplMissing', { packs: r.missing.join(', ') }) : '',
      r.unknown.length ? tc('tplUnknown', { packs: r.unknown.join(', ') }) : '',
      r.unmatched.length ? tc('tplUnmatched', { names: r.unmatched.join(', ') }) : '',
      tc(Math.abs(r.check.first - r.check.target) < 1 && (r.check.byMgr === null || Math.abs(r.check.byMgr - r.check.target) < 1) ? 'tplTotalsOk' : 'tplTotalsOff', {
        target: fmtNum(Math.round(r.check.target)), first: fmtNum(Math.round(r.check.first)), bm: r.check.byMgr === null ? '-' : fmtNum(Math.round(r.check.byMgr)),
      }),
      stale.length ? tc('tplStale', { n: String(stale.length) }) : '',
      hidden.length ? tc('tplHidden', { names: [...new Set(hidden)].join(', ') }) : '',
      r.added.length ? tc('tplAdded', { packs: r.added.join(', ') }) : '',
      r.removed.length ? tc('tplRemoved', { packs: r.removed.join(', ') }) : '',
      r.noColumn.length ? tc('tplNoColumn', { names: r.noColumn.join(', ') }) : '',
      r.bmMissing.length ? tc('tplBmMissing', { packs: r.bmMissing.join(', ') }) : '',
    ].filter(Boolean);
    return notes.length ? notes.join(' ') : null;
  }
  const { downloadApproval } = await import('../../cycle/approval');
  // The company name and logo the admin set (Cycle setup).
  const b = await api<{ company: string; logo: string | null; logoW: number; logoH: number }>('GET', `/api/data/${cycle.ws}/approval-brand`).catch(() => null);
  const logo = b?.logo && b.logoW && b.logoH ? {
    data: Uint8Array.from(atob(b.logo.slice(b.logo.indexOf(',') + 1)), (ch) => ch.charCodeAt(0)),
    type: (b.logo.startsWith('data:image/png') ? 'image/png' : 'image/jpeg') as 'image/png' | 'image/jpeg',
    width: b.logoW, height: b.logoH,
  } : null;
  await downloadApproval({
    brand: { company: b?.company ?? '', logo },
    period: cycle.period, layout, under: bench.under, catOf: (p) => cats.get(p) ?? 'LRB-Others',
    target: final.nt, yago: bench.yagoSales, pago: bench.pagoSales, plan: bench.aopNow,
    heads: orderedDeptCols(org.depts, NO_CHANNEL).map((d) => ({
      // "Total TT", "Total MT": the Head's code, as in the template.
      name: org.depts.find((x) => String(x.id) === d.id)?.code || d.name,
      chans: d.chans.map((c) => ({ label: c === NO_CHANNEL ? org.depts.find((x) => String(x.id) === d.id)?.name ?? c : c, g: dmT[d.id]?.[c] ?? {} })),
    })),
  }, `Target_For_Approval_${cycle.period}${sfx}.xlsx`);
  return null;
}

/** For the Admin: loads what the CD screen loads, then the approval workbook. */
export async function downloadApprovalFor(ws: Workspace, period: string, fc?: PagoFc | null, unit: 'cases' | '8oz' = 'cases'): Promise<string | null> {
  const l = await loadAll(ws, period);
  if (!l.cycle.cd) throw new Error('No target from the Commercial Director yet.');
  if (unit === '8oz' && !Object.keys(l.org.oz8 ?? {}).length) throw new Error(tc('oz8NoRates'));
  return downloadApprovalOf(l.cycle.cd, l, fc, unit);
}

/** The approval download: a button that asks Cases or 8oz (8oz needs the rates of Cycle setup › 8oz rates). */
export function ApprovalDownloadBtn({ testid, primary, can8oz, onPick }: { testid: string; primary?: boolean; can8oz: boolean; onPick: (unit: 'cases' | '8oz') => void }) {
  useLang();
  const [open, setOpen] = useState(false);
  return (
    <span class="cy-dl-pick" style={{ display: 'inline-flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
      <button type="button" class={`btn${primary ? ' primary' : ''}`} data-testid={testid} aria-expanded={open} onClick={() => setOpen(!open)}>{tc('approvalDownload')} {open ? '▸' : '▾'}</button>
      {open && (
        <span role="menu" style={{ display: 'inline-flex', gap: '6px', alignItems: 'center', whiteSpace: 'nowrap' }}>
          <span class="small">{tc('dlUnitAsk')}</span>
          <button type="button" class="btn small" role="menuitem" data-testid={`${testid}-cases`} onClick={() => { setOpen(false); onPick('cases'); }}>{tc('unitCases')}</button>
          <button type="button" class="btn small" role="menuitem" data-testid={`${testid}-8oz`} disabled={!can8oz} title={can8oz ? '' : tc('oz8NoRates')} onClick={() => { setOpen(false); onPick('8oz'); }}>{tc('unit8oz')}</button>
        </span>
      )}
    </span>
  );
}

// ---------- page ----------

export function CdPage({ ws: wsParam, period: periodParam }: { ws?: string; period?: string }) {
  useLang();
  const { route } = useLocation();
  const { user } = useSession();
  const allowed = useMyWorkspaces();
  // Key Accounts have no Commercial Director step: the CD screen is for Operation only.
  void wsParam;
  void allowed;
  const ws: Workspace = 'ops';
  const period = periodParam && /^\d{4}-\d{2}$/.test(periodParam) ? periodParam : defaultPeriod();
  const [tab, setTab] = useState<TabId>('cat');
  const [startFrom, setStartFrom] = useState<'empty' | 'aop' | 'uploaded'>('empty');
  const loaded = useAsync(() => loadAll(ws, period), [ws, period]);
  const [work, setWorkState] = useState<CdWork | null>(null);
  /** The target as last saved: what Reset goes back to. */
  const [saved, setSaved] = useState<CdWork | null>(null);
  const [dirty, setDirty] = useState(false);
  const [version, setVersion] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [comment, setComment] = useState('');
  const [fc, setFc] = usePagoFc(ws, period, loaded.data?.cycle.settings.pagoFc);
  const l = loaded.data;
  const isCd = !!user?.cd?.includes(ws);

  // Take the server copy whenever a fresh load arrives (and nothing is being edited).
  useEffect(() => {
    if (!l || dirty) return;
    // A shift between departments: the New Target per pack stays approved, the CD works on the split by department.
    const shifting = !!l.cycle.shift && l.cycle.cdStatus === 'with_cd';
    const w = withSold(shifting && l.cycle.cd ? { ...l.cycle.cd, ntOk: true } : l.cycle.cd, l);
    setWorkState(w);
    setPast([]);
    setFuture([]);
    setSaved(w);
    setVersion(l.cycle.version);
    if (shifting) setTab('dept');
  }, [l]);
  // Undo / redo of every change on the CD screen (since the page was opened).
  const [past, setPast] = useState<CdWork[]>([]);
  const [future, setFuture] = useState<CdWork[]>([]);
  const setWork = (w: CdWork) => {
    if (work) { setPast((h) => [...h.slice(-49), work]); setFuture([]); }
    setWorkState(w); setDirty(true); setMsg(null);
  };
  function undo() {
    const prev = past[past.length - 1];
    if (!prev || !work) return;
    setPast(past.slice(0, -1)); setFuture([work, ...future]);
    setWorkState(prev); setDirty(true); setMsg(null);
  }
  function redo() {
    const next = future[0];
    if (!next || !work) return;
    setFuture(future.slice(1)); setPast([...past, work]);
    setWorkState(next); setDirty(true); setMsg(null);
  }
  const edit0 = isCd && l?.cycle.cdStatus === 'with_cd';
  // Cases or 8oz (reading only), kept in this browser.
  const [oz, setOzState] = useState(() => { try { return localStorage.getItem('cd-unit') === '8oz'; } catch { return false; } });
  const setOz = (v: boolean) => { setOzState(v); try { localStorage.setItem('cd-unit', v ? '8oz' : 'cases'); } catch { /* ignore */ } };
  const hasOz = Object.keys(l?.org.oz8 ?? {}).length > 0;
  const edit = edit0;
  const cats = l ? new Map([...catMap(l.org)].map(([k, v]) => [k, v as string])) : new Map<string, string>();
  const problems = work && l ? [
    // The pack totals stay as set: every pack must add up to its New Target (Remaining 0) before submitting.
    ...cdSubmitProblems({ ...work, colJ: {}, gm: {} }, cats, l.org.depts.map((d) => String(d.id))),
  ] : [];

  async function save(w0?: CdWork): Promise<boolean> {
    const w = w0 ?? work;
    if (!w || version === null) return false;
    if (w0) setWorkState(w0);
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ version: number }>('PUT', `/api/cycle/${ws}/${period}/cd`, { version, cd: w });
      setVersion(r.version);
      setDirty(false);
      setSaved(w);
      setMsg(tc('saved'));
      return true;
    } catch (x) {
      setErr(x instanceof ApiError && x.status === 409 ? tc('staleCd') : errText(x));
      return false;
    } finally {
      setBusy(false);
    }
  }
  async function submit() {
    if (!work) return;
    // The split by department is final: column J is not used in the new process.
    if (Object.keys(work.colJ).length || Object.keys(work.gm).length) {
      const next = { ...work, colJ: {}, gm: {} };
      setWorkState(next);
      setDirty(true);
      setBusy(true);
      try {
        const r = await api<{ version: number }>('PUT', `/api/cycle/${ws}/${period}/cd`, { version, cd: next });
        setVersion(r.version);
        setDirty(false);
      } catch (x) {
        setErr(errText(x));
        setBusy(false);
        return;
      } finally {
        setBusy(false);
      }
      return void submitNow();
    }
    if (dirty && !(await save())) return;
    return void submitNow();
  }
  async function submitNow() {
    setBusy(true);
    try {
      await api('POST', `/api/cycle/${ws}/${period}/cd/submit`, {});
      setMsg(tc('cdSubmitted'));
      loaded.reload();
    } catch (x) {
      setErr(errText(x));
    } finally {
      setBusy(false);
    }
  }
  /** The CD opens the month's target (Admin has not sent it): empty (every pack at 0), from the AOP, or from the uploaded target. */
  async function startTarget() {
    if (!l) return;
    const b = l.bench;
    const sold = [...new Set(Object.values(b.sales).flatMap((rs) => Object.values(rs).flatMap((g) => Object.keys(g))))];
    const packs = [...new Set([...sold, ...Object.keys(b.aopNow), ...Object.keys(b.uploaded)])];
    const src = startFrom === 'aop' ? b.aopNow : startFrom === 'uploaded' ? b.uploaded : {};
    const nt = Object.fromEntries(packs.map((p) => [p, Math.max(0, Math.round(src[p] ?? 0))]));
    setBusy(true);
    setErr(null);
    try {
      await api('POST', `/api/cycle/${ws}/${period}/cd/start`, { nt });
      setDirty(false);
      setTab('cat');
      setMsg(tc('cdStarted'));
      loaded.reload();
    } catch (x) {
      setErr(errText(x));
    } finally {
      setBusy(false);
    }
  }
  async function giveBack() {
    if (!comment.trim()) return;
    if (dirty && !(await save())) return;
    setBusy(true);
    try {
      await api('POST', `/api/cycle/${ws}/${period}/cd/return`, { comment });
      setComment('');
      setMsg(tc('cdReturnedMsg'));
      loaded.reload();
    } catch (x) {
      setErr(errText(x));
    } finally {
      setBusy(false);
    }
  }

  const monthPick = <WsPeriod ws={ws} period={period} allowed={[]} onChange={(w, p) => { setDirty(false); route(`/cd/${w}/${p}`); }} />;
  return (
    <section class="cycle" data-testid="cd-page">
      <PageHead title={tc('cdTitle')} intro={tc('cdIntro')} />
      {!(l && work) && monthPick}
      {loaded.error && <div class="alert" role="alert">{loaded.error}</div>}
      {!l && !loaded.error && <p class="muted">{tc('loading')}</p>}
      {l && !work && !l.cycle.heads.some((h) => h.sentAt) && !isCd && <p class="card muted">{tc('cdNothingYet')}</p>}
      {l && isCd && l.cycle.cdStatus === 'draft' && !l.cycle.heads.some((h) => h.sentAt) && (
        <Section title={tc('cdStartTitle')}>
          <p class="muted small">{tc('cdStartHelp')}</p>
          <div class="toolbar" role="radiogroup" aria-label={tc('cdStartTitle')} data-testid="cd-start">
            <label class="small"><input type="radio" name="cd-start" checked={startFrom === 'empty'} onChange={() => setStartFrom('empty')} data-testid="cd-start-empty" /> {tc('cdStartEmpty')}</label>
            <label class="small"><input type="radio" name="cd-start" checked={startFrom === 'aop'} disabled={!Object.keys(l.bench.aopNow).length} onChange={() => setStartFrom('aop')} data-testid="cd-start-aop" /> {tc('cdStartAop')}</label>
            {Object.keys(l.bench.uploaded).length > 0 && <label class="small"><input type="radio" name="cd-start" checked={startFrom === 'uploaded'} onChange={() => setStartFrom('uploaded')} data-testid="cd-start-uploaded" /> {tc('cdStartUploaded')}</label>}
            <button type="button" class="btn primary" disabled={busy} data-testid="cd-start-btn" onClick={() => void startTarget()}>{tc('cdStartBtn')}</button>
          </div>
          {err && !work && <div class="alert" role="alert">{err}</div>}
        </Section>
      )}
      {l && !work && l.cycle.heads.some((h) => h.sentAt) && <CdTargetVariance ws={ws} period={period} org={l.org} direct />}
      {l && work && (
        <>
          {/* Month, status, actions, steps and unit in one box, so the table starts high on the page. */}
          <div class="card ds-box cd-box" data-testid="cd-box">
            <div class="cy-status-row">
              {monthPick}
              <span title={tc('cdStatus')}><b data-testid="cd-status">{tc(`cd_${l.cycle.cdStatus}` as 'cd_draft')}</b></span>
              {dirty && <span class="pill warn">{tc('unsaved')}</span>}
              <span class="spacer" />
              <button type="button" class="btn" onClick={() => void downloadWorkbook(work, l).catch((x) => setErr(errText(x)))}>{tc('downloadExcel')}</button>
              <ApprovalDownloadBtn testid="approval-download" can8oz={hasOz} onPick={(u) => void downloadApprovalOf(work, l, fc, u).then((m) => { if (m) setErr(m); }).catch((x) => setErr(errText(x)))} />
              {edit && <button type="button" class="btn" data-testid="cd-undo" disabled={busy || !past.length} title={tc('undo')} aria-label={tc('undo')} onClick={undo}>↶</button>}
              {edit && <button type="button" class="btn" data-testid="cd-redo" disabled={busy || !future.length} title={tc('redo')} aria-label={tc('redo')} onClick={redo}>↷</button>}
              {edit && <button type="button" class="btn" disabled={busy || !dirty} onClick={() => void save()}>{tc('save')}</button>}
              {edit && <button type="button" class="btn primary" disabled={busy || problems.length > 0} title={problems.join('; ')} onClick={() => void submit()}>{tc('approveReturnAdmin')}</button>}
            </div>
            <div class="toolbar" data-testid="cd-flow">
              <Tabs<TabId> value={tab} onChange={(t) => { if (t === 'dept' && !work.ntOk) return; setTab(t); }} items={[
                { id: 'cat', label: `1 · ${tc('tabCat')}` },
                { id: 'gm', label: <>2 · {tc('tabGm')} <span class={`pill ${work.ntOk ? 'ok' : 'warn'}`}>{work.ntOk ? tc('approvedWord') : tc('toApprove')}</span></> },
                { id: 'dept', label: <>3 · {tc('tabDept')}{work.ntOk ? '' : ' 🔒'} <span class={`pill ${work.ntOk && Object.keys(work.dm).length && problems.length === 0 ? 'ok' : ''}`}>{!work.ntOk ? tc('notYet') : problems.length === 0 ? tc('doneWord') : tc('inProgressWord')}</span></> },
              ]} />
              <span class="spacer" />
              <b class="small">{tc('unitShow')}</b>
              <div class="seg" role="radiogroup" aria-label={tc('unitShow')} data-testid="cd-unit">
                <label class={`tab${oz && hasOz ? '' : ' on'}`}><input type="radio" name="cd-unit" data-testid="cd-unit-cases" checked={!oz || !hasOz} onChange={() => setOz(false)} />{tc('unitCases')}</label>
                <label class={`tab${oz && hasOz ? ' on' : ''}`} title={hasOz ? '' : tc('oz8NoRates')}><input type="radio" name="cd-unit" data-testid="cd-unit-8oz" disabled={!hasOz} checked={oz && hasOz} onChange={() => setOz(true)} />{tc('unit8oz')}</label>
              </div>
              {!hasOz && <span class="muted small">{tc('oz8NoRates')}</span>}
            </div>
            {edit && problems.length > 0 && <p class="small muted" data-testid="submit-reason">{tc('cannotSubmit')}: {problems.join('; ')}</p>}
          </div>
          {msg && <div class="banner ok" role="status">{msg}</div>}
          {l.cycle.cdStatus === 'submitted' && (
            <div class="banner ok cy-approval" data-testid="approval-banner">
              <b>{tc('approvalReady')}</b> {tc('approvalReadyHelp')}{' '}
              <PagoForecast ws={ws} period={period} fc={fc} onChange={setFc} />
              <ApprovalDownloadBtn testid="approval-download-banner" primary can8oz={hasOz} onPick={(u) => void downloadApprovalOf(work, l, fc, u).then((m) => { if (m) setErr(m); }).catch((x) => setErr(errText(x)))} />
            </div>
          )}
          {err && <div class="alert" role="alert">{err}</div>}
          {l.cycle.shift && l.cycle.cdStatus === 'with_cd' && <div class="banner warn" data-testid="cd-shift">{tc('cdShiftBanner')}</div>}
          {oz && hasOz && <div class="banner info small" data-testid="cd-8oz-banner">{tc('oz8View')}</div>}
          {(() => {
          const v8 = oz && hasOz ? to8oz(l, work) : null;
          const vl = v8?.l ?? l;
          const vw = v8?.work ?? work;
          const vEdit = edit && !v8;
          const vSet = v8 ? () => { /* reading only */ } : setWork;
          return (
          <UndoCtx.Provider value={vEdit ? { undo, redo, canUndo: !busy && past.length > 0, canRedo: !busy && future.length > 0 } : null}>
          {tab === 'cat' && (() => {
            const orgCats = catMap(l.org);
            const subOf = subMap(l.org.packs);
            return <CdCatStep work={vw} edit={vEdit} depts={histDepts(vl, vw)} period={period} months={cdMonths(vw, vl)} available={vl.bench.available} sales={vl.bench.sales}
              catOf={(p) => orgCats.get(p) ?? 'LRB-Others'} subOf={subOf} yago={vl.bench.yagoSales} pago={pagoGrid(vw, vl, fcFactor(fc) / l.bench.fcK)} aop={vl.bench.aopNow} uploaded={vl.bench.uploaded}
              setWork={vSet} top={<PagoSrcPick work={work} l={l} edit={vEdit} setWork={setWork} fc={fc} setFc={setFc} />} nextBusy={busy}
              onNext={() => { if (vEdit && dirty) void save().then((ok) => { if (ok) setTab('gm'); }); else setTab('gm'); }} />;
          })()}
          {tab === 'gm' && <GmTab work={vw} edit={vEdit} l={vl} setWork={vSet} onApproved={() => setTab('dept')} pago={pagoGrid(vw, vl, fcFactor(fc) / l.bench.fcK)}
            top={<PagoSrcPick work={work} l={l} edit={vEdit} setWork={setWork} fc={fc} setFc={setFc} />} />}
          {tab === 'dept' && <DeptTab pagoK={fcFactor(fc) / l.bench.fcK} work={vw} saved={v8 ? vw : saved ?? work} edit={vEdit} l={vl} setWork={vSet} onSave={v8 ? undefined : (w) => save(w)} actions={vEdit && (
            <div class="toolbar cd-top-actions" data-testid="cd-table-actions">
              {dirty && <span class="pill warn">{tc('unsaved')}</span>}
              <button type="button" class="btn" data-testid="cd-reopen-nt" title={tc('reopenNtHelp')} onClick={() => { setWork({ ...work, ntOk: false }); setTab('gm'); }}>{tc('reopenNt')}</button>
              <button type="button" class="btn" data-testid="cd-table-save" disabled={busy || !dirty} onClick={() => void save()}>{tc('save')}</button>
              <button type="button" class="btn primary" data-testid="cd-table-submit" disabled={busy || problems.length > 0} title={problems.join('; ')} onClick={() => void submit()}>{tc('approveReturnAdmin')}</button>
            </div>
          )} />}
          </UndoCtx.Provider>
          );
          })()}
          {edit && (
            <Section title={tc('returnToAdmin')}>
              <textarea rows={3} value={comment} aria-label={tc('comment')} placeholder={tc('returnHelp')} onInput={(e) => setComment(e.currentTarget.value)} />
              <div class="actions"><button type="button" class="btn danger" disabled={busy || !comment.trim()} onClick={() => void giveBack()}>{tc('returnToAdmin')}</button></div>
            </Section>
          )}
          {l.cycle.cdStatus === 'submitted' && <CdTargetVariance ws={ws} period={period} org={l.org} direct={false} />}
          <p class="small muted">{tc('periodsNote', { pago: pagoOf(period), yago: yagoOf(period), from: addMonths(period, -3) })}</p>
        </>
      )}
    </section>
  );
}
