// Commercial Director · step 1 · Target by category: the CD types the target of each category (Total CSD, CAN,
// SSNR, MSPET, PMIX, Water, LRB Others, LIT…) against YAGO, PAGO and AOP. Each total is spread over its packs by
// their share of the average sales of the months picked; a sub row changed by hand keeps its category total as
// typed, and the cases left to reach it show under it. Save moves on to step 2 (Target by pack).
import { createContext, type ComponentChildren } from 'preact';
import { useContext, useMemo, useState } from 'preact/hooks';
import { largestRemainder } from '../../../shared/rounding';
import type { CdWork } from '../../../shared/calc/cd';
import { CATEGORIES, isCans, subsOf, type Category } from '../../../shared/calc/packs';
import { pago as pagoOf, yago as yagoOf } from '../../../shared/calc/periods';
import { fmtNum, useLang } from '../../i18n';
import { companyMonth, type Grid } from '../../cycle/compute';
import { tc } from '../../cycle/i18n';
import type { RouteMonthData } from '../../cycle/parsers';
import { fmtGap, gapClass, MonthDrop, MonthPicker, NumCell, Section } from '../../cycle/ui';
import { TableWrap } from '../../components/TableWrap';

/** Undo / redo of the CD screen, shown above each table (the CD page provides it). */
export type UndoApi = { undo: () => void; redo: () => void; canUndo: boolean; canRedo: boolean };
export const UndoCtx = createContext<UndoApi | null>(null);
export function UndoBar() {
  const u = useContext(UndoCtx);
  if (!u) return null;
  return (
    <div class="toolbar cd-undo-bar" data-testid="tbl-undo-bar">
      <button type="button" class="btn small" data-testid="tbl-undo" disabled={!u.canUndo} title={tc('undo')} onClick={u.undo}>↶ {tc('undo')}</button>
      <button type="button" class="btn small" data-testid="tbl-redo" disabled={!u.canRedo} title={tc('redo')} onClick={u.redo}>↷ {tc('redo')}</button>
    </div>
  );
}

/** "Show sales by month": a column of company sales for each month picked (one switch for every CD table). */
export function useMonthCols(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(() => { try { return localStorage.getItem('cd-month-cols') === '1'; } catch { return false; } });
  return [on, (v: boolean) => { setOn(v); try { localStorage.setItem('cd-month-cols', v ? '1' : '0'); } catch { /* ignore */ } }];
}
export type HistRow = { key: string; label: ComponentChildren; list: string[]; cls: string };
/**
 * Sales history by month: its own table and its own months (kept in this browser), apart from the months the
 * target is split by, so looking at the history never changes the target.
 */
/** A department the sales history can show on its own: its sales of a month by pack, and its target when split. */
export type HistDept = { id: string; name: string; sales: (m: string) => Grid; target?: (list: string[]) => number };
export function SalesHistory({ period, sales, available, rows, target, testid, depts }: {
  period: string; sales: RouteMonthData; available: Set<string>; rows: HistRow[]; target: (list: string[]) => number; testid: string; depts?: HistDept[];
}) {
  useLang();
  const key = `cd-hist-months:${period}`;
  const [months, setMonthsState] = useState<string[]>(() => {
    try { const v = JSON.parse(localStorage.getItem(key) ?? 'null') as string[] | null; if (Array.isArray(v)) return v; } catch { /* ignore */ }
    return [...available].filter((m) => m < period).sort().slice(-3);
  });
  const setMonths = (m: string[]) => { setMonthsState(m); try { localStorage.setItem(key, JSON.stringify(m)); } catch { /* ignore */ } };
  const ms = [...months].sort();
  // Whose sales: the whole company, or one department (kept in this browser).
  const [deptId, setDeptState] = useState<string>(() => { try { return localStorage.getItem('cd-hist-dept') ?? ''; } catch { return ''; } });
  const setDept = (v: string) => { setDeptState(v); try { localStorage.setItem('cd-hist-dept', v); } catch { /* ignore */ } };
  const dept = depts?.find((d) => d.id === deptId) ?? null;
  const byMonth = useMemo(() => Object.fromEntries(ms.map((m) => [m, dept ? dept.sales(m) : companyMonth(sales, m)])), [ms.join(), sales, dept]);
  const of = (m: string, list: string[]) => list.reduce((a, p) => a + (byMonth[m]?.[p] ?? 0), 0);
  const tgt = dept ? dept.target : target;
  return (
    <section class="card cy-section" data-testid={testid}>
      <div class="cy-section-head"><h2>{tc('histTitle')}</h2><span class="muted small">{tc('histHelp')}</span></div>
      <MonthPicker testid={`${testid}-months`} period={period} months={months} available={available} onChange={setMonths} title={tc('histMonths')} />
      {depts && depts.length > 0 && (
        <label class="small">{tc('histDept')}{' '}
          <select data-testid={`${testid}-dept`} value={dept ? dept.id : ''} onChange={(e) => setDept(e.currentTarget.value)}>
            <option value="">{tc('histAllDepts')}</option>
            {depts.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
        </label>
      )}
      <TableWrap class="cy-tall"><table class="ad-table cy-table" data-testid={`${testid}-table`}>
        <thead><tr><th /><th class="num">{tc('newTarget')}</th>{ms.map((m) => <th key={m} class="num bench">{tc('salesOf', { m })}</th>)}<th class="num bench">{tc('avgSales')}</th></tr></thead>
        <tbody>{rows.map((r) => (
          <tr key={r.key} class={r.cls}>
            <td>{r.label}</td><td class="num">{tgt ? fmtNum(Math.round(tgt(r.list))) : '—'}</td>
            {ms.map((m) => <td key={m} class="num">{fmtNum(Math.round(of(m, r.list)))}</td>)}
            <td class="num">{fmtNum(Math.round(ms.length ? ms.reduce((a, m) => a + of(m, r.list), 0) / ms.length : 0))}</td>
          </tr>
        ))}</tbody>
      </table></TableWrap>
    </section>
  );
}

export function MonthColsToggle({ on, set, testid }: { on: boolean; set: (v: boolean) => void; testid: string }) {
  useLang();
  return <label class="small cy-bench-toggle"><input type="checkbox" data-testid={testid} checked={on} onChange={(e) => set(e.currentTarget.checked)} /> {tc('showMonthSales')}</label>;
}

const gap = (a: number, b: number): number | null => (b > 0 ? a / b - 1 : null);
const Gap = ({ v }: { v: number | null }) => <span class={gapClass(v)}>{fmtGap(v)}</span>;

export function CdCatStep({ work, edit, depts, period, months, available, sales, catOf, subOf, yago, pago, aop, uploaded, setWork, top, onNext, nextBusy }: {
  depts?: HistDept[];
  work: CdWork; edit: boolean; period: string; months: string[]; available: Set<string>; sales: RouteMonthData;
  catOf: (p: string) => Category; subOf: (p: string) => string;
  yago: Grid; pago: Grid; aop: Grid; uploaded: Grid;
  setWork: (w: CdWork) => void; top?: ComponentChildren; onNext: () => void; nextBusy?: boolean;
}) {
  useLang();
  const editable = edit && !work.ntOk;
  const byMonth = useMemo(() => Object.fromEntries(Object.keys(sales).map((m) => [m, companyMonth(sales, m)])), [sales]);
  const avgIn = (ms: string[]) => (p: string) => (ms.length ? ms.reduce((s, m) => s + Math.max(0, byMonth[m]?.[p] ?? 0), 0) / ms.length : 0);
  const avg = avgIn(months);
  const sold = useMemo(() => [...new Set(Object.values(byMonth).flatMap((g) => Object.keys(g)))], [byMonth]);
  // Every pack with a target, sales, AOP or an uploaded target.
  const all = [...new Set([...Object.keys(work.nt), ...sold, ...Object.keys(aop), ...Object.keys(uploaded)])];
  const inCat = (c: Category) => all.filter((p) => catOf(p) === c);
  const sum = (g: Grid, list: string[]) => list.reduce((s, p) => s + (g[p] ?? 0), 0);
  const catSum = (c: string, nt: Grid = work.nt) => sum(nt, inCat(c as Category));
  const fixOf = (c: string) => work.catFix?.[c];
  const catTgt = (c: string) => fixOf(c) ?? catSum(c);
  const grand = CATEGORIES.reduce((s, c) => s + catTgt(c), 0);

  /** A total over these packs: by their average sales of the months picked (else their target now, else evenly). */
  function spread(nt: Grid, list: string[], n: number, w0: (p: string) => number): void {
    const a = list.map(w0);
    const cur = list.map((p) => Math.max(0, nt[p] ?? 0));
    const w = a.some((x) => x > 0) ? a : cur.some((x) => x > 0) ? cur : list.map(() => 1);
    const per = largestRemainder(list.map((p, i) => ({ key: p, value: w[i]! })), Math.max(0, Math.round(n)));
    for (const p of list) { const v = per[p] ?? 0; if (v || p in nt) nt[p] = v; }
  }
  function setRow(key: string, list: string[], n: number) {
    const nt = { ...work.nt };
    spread(nt, list, n, avg);
    const fix = { ...(work.catFix ?? {}) };
    const c = key.split('/')[0]!;
    // The category typed: its total stays as typed. A sub row first: its category keeps the total it had.
    if (!key.includes('/')) fix[c] = Math.max(0, Math.round(n));
    else fix[c] ??= catSum(c);
    setWork({ ...work, nt, catFix: fix });
  }
  // New months: every category keeps its total and is spread again over its packs (CAN, SSNR, MSPET…) by the
  // new months' sales, so the sub rows and their shares follow the months picked.
  function setMonths(m: string[]) {
    const next: CdWork = { ...work, avgMonths: m };
    if (!editable || !m.length) return setWork(next);
    const nt = { ...work.nt };
    for (const c of CATEGORIES) { const t = catTgt(c); if (t > 0) spread(nt, inCat(c), t, avgIn(m)); }
    setWork({ ...next, nt });
  }
  const [byMo, flipMo] = useMonthCols();
  // Start over: every pack empty, from the AOP or from the uploaded target; the split and approval are undone.
  const [from, setFrom] = useState<'empty' | 'aop' | 'uploaded'>('aop');
  function startOver() {
    const src = from === 'aop' ? aop : from === 'uploaded' ? uploaded : {};
    const nt: Grid = Object.fromEntries(all.map((p) => [p, Math.max(0, Math.round(src[p] ?? 0))]));
    setWork({ ...work, nt, ntOk: false, dm: {}, splitNt: {}, basis: {}, catFix: undefined, catT: undefined });
  }

  const row = (key: string, label: ComponentChildren, list: string[], cls: string) => {
    const s = sum(work.nt, list);
    const c = key.split('/')[0]!;
    const isCat = !key.includes('/') && key !== 'all';
    const fixed = isCat ? fixOf(c) : key === 'all' && CATEGORIES.some((x) => fixOf(x) !== undefined) ? grand : undefined;
    const tgt = fixed ?? s;
    const left = fixed === undefined ? 0 : fixed - s;
    const of = key === 'all' ? tgt : isCat ? grand : catTgt(c);
    const y = sum(yago, list), pg = sum(pago, list), ao = sum(aop, list);
    return (
      <tr key={key} class={cls}>
        <td>{label}</td>
        <td class="num">{editable && key !== 'all'
          ? <NumCell value={tgt} sameFires label={`${key} ${tc('newTarget')}`} onChange={(n) => setRow(key, list, n)} />
          : <b>{fmtNum(tgt)}</b>}
          {left !== 0 && <div class="small warn-text" data-testid={`step-left-${key}`} title={tc('catLeftHelp')}>{tc(left > 0 ? 'catLeft' : 'catOver', { n: fmtNum(Math.abs(left)) })}</div>}</td>
        <td class="num small" data-testid={`step-of-${key}`}>{of > 0 ? `${((key.includes('/') ? s : tgt) / of * 100).toFixed(1)}%` : '—'}</td>
        <td class="num">{fmtNum(Math.round(list.reduce((a, p) => a + avg(p), 0)))}</td>
        <td class="num">{fmtNum(Math.round(y))}</td><td class="num"><Gap v={gap(tgt, y)} /></td>
        <td class="num">{fmtNum(Math.round(pg))}</td><td class="num"><Gap v={gap(tgt, pg)} /></td>
        <td class="num">{fmtNum(Math.round(ao))}</td><td class="num"><Gap v={gap(tgt, ao)} /></td>
        <td class="num muted">{fmtNum(Math.round(sum(uploaded, list)))}</td>
      </tr>
    );
  };

  const defs: HistRow[] = CATEGORIES.flatMap((c): HistRow[] => {
    const list = inCat(c);
    if (!list.length) return [];
    const subs = subsOf(c, list, subOf);
    const expandable = subs.length > 1 || (subs.length === 1 && subs[0] !== c);
    const label = c === 'CSD' ? tc('catTotalCsd') : c === 'LRB-Others' ? tc('catLrbOthers') : c;
    const cans = c === 'CSD' ? list.filter((p) => subOf(p) === 'SSNR' && isCans(p)) : [];
    const ind = (t: string) => <span style={{ paddingInlineStart: '18px' }}>{t}</span>;
    return [
      { key: c, label: <b>{label}</b>, list, cls: 'sub l1' },
      ...(expandable ? subs.flatMap((x): HistRow[] => [
        ...(x === 'SSNR' && cans.length ? [{ key: `${c}/CAN`, label: ind('CAN'), list: cans, cls: '' }] : []),
        { key: `${c}/${x}`, label: ind(x === 'LRB_Other' ? tc('catLrbRemaining') : x), list: list.filter((p) => subOf(p) === x), cls: '' },
      ]) : []),
    ];
  });
  if (all.length) defs.push({ key: 'all', label: <b>{tc('total')}</b>, list: all, cls: 'sub l1 cd-cat-total' });
  const body = defs.map((d) => row(d.key, d.label, d.list, d.cls));

  return (
    <Section title={tc('stepCatTitle', { period })} right={(
      <div class="toolbar cd-step-bar">
        <MonthDrop period={period} months={months} available={available} disabled={!editable} onChange={setMonths} title={tc('avgBasedOn')} />
        {top}
        <MonthColsToggle on={byMo} set={flipMo} testid="step-month-cols" />
        {edit && <div class="toolbar small" data-testid="step-start-over">
          <select value={from} aria-label={tc('startOver')} data-testid="step-start-from" onChange={(e) => setFrom(e.currentTarget.value as 'empty' | 'aop' | 'uploaded')}>
            <option value="empty">{tc('cdStartEmpty')}</option>
            <option value="aop" disabled={!Object.keys(aop).length}>{tc('cdStartAop')}</option>
            <option value="uploaded" disabled={!Object.keys(uploaded).length}>{tc('cdStartUploaded')}</option>
          </select>
          <button type="button" class="btn" data-testid="step-start-btn" title={tc('startOverHelp')} onClick={startOver}>{tc('startOver')}</button>
        </div>}
        <UndoBar />
      </div>
    )}>
      <p class="muted small cd-step-note">{work.ntOk ? tc('ntApproved') : tc('stepCatHelp')}</p>
      {byMo && <SalesHistory period={period} sales={sales} available={available} rows={defs} depts={depts} testid="step-hist"
        target={(list) => { const d = defs.find((x) => x.list === list); const c = d?.key.split('/')[0] ?? ''; return d && !d.key.includes('/') && d.key !== 'all' ? catTgt(c) : sum(work.nt, list); }} />}
      <TableWrap><table class="ad-table cy-table" data-testid="step-cat-table">
        <thead><tr>
          <th>{tc('category')}</th><th class="num">{tc('newTarget')}</th><th class="num" title={tc('cdShareOfHelp')}>{tc('cdShareOf')}</th>
          <th class="num bench">{tc('avgSales')}</th>
          <th class="num bench">{tc('yagoSales')}<div class="small muted">{tc('salesOf', { m: yagoOf(period) })}</div></th><th class="num">{tc('targetVsYago')}</th>
          <th class="num bench">{tc('pagoSales')}<div class="small muted">{tc('salesOf', { m: pagoOf(period) })}</div></th><th class="num">{tc('targetVsPago')}</th>
          <th class="num bench">AOP<div class="small muted">AOP {period}</div></th><th class="num">{tc('targetVsAop')}</th>
          <th class="num">{tc('uploadedCol')}</th>
        </tr></thead>
        <tbody>
          {body}
        </tbody>
      </table></TableWrap>
      <div class="toolbar" style={{ marginTop: '8px' }}>
        <button type="button" class="btn primary" data-testid="step-cat-next" disabled={nextBusy} onClick={onNext}>{editable ? tc('stepCatNext') : tc('stepCatGo')}</button>
      </div>
    </Section>
  );
}
