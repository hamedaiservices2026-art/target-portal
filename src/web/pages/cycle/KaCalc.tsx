// Admin › Target calculator for Key Accounts. The Key Account target is built
// on the Operation target of the linked department (MT, Non Retail) after the
// Commercial Director's split. It is shared to every KAE by their sales
// (each level's share of the level above, as in Operation), then each KAE
// goes up by 1% to 3% (the range is editable): how far the KAE sold above
// their previous target, by pack where the KAE has a target for the pack,
// else on the total. The admin sees the result by KAM and KAE (uplift %,
// cases added) and by pack, may set a KAE's % by hand, and applies it.
import { useMemo, useState } from 'preact/hooks';
import { CATEGORIES } from '../../../shared/calc/packs';
import { api } from '../../api';
import { errText } from '../../components/AdminBits';
import { fmtNum, useLang } from '../../i18n';
import { calculate, catMap, deptSalesTotals, inPackOrder, sumCat, total, type Grid } from '../../cycle/compute';
import { pago as pagoOf } from '../../../shared/calc/periods';
import { MethodSelect, methodNote, type SplitMethod } from './DistributeExtras';
import { achievement, upliftPct } from '../../cycle/kaUplift';
import { tc } from '../../cycle/i18n';
import { getOrg, loadMonthData, loadRouteData, useAsync } from '../../cycle/load';
import type { RouteMonthData } from '../../cycle/parsers';
import { fmtPct, MonthPicker, monthsLabel, NumCell, Section, Tabs } from '../../cycle/ui';
import type { Loaded } from './AdminCycle';
import { useSession } from '../../session';
import { writeTargetFile, type TargetLine } from '../../cycle/targetFiles';
import { RouteUpload, SourcePicker, type Source } from './RouteUpload';
import { TableWrap } from '../../components/TableWrap';
import { ttAddByRoute } from '../../cycle/kaTt';
import type { KamTtMonth } from '../../cycle/parsers';

type Upload = { mode: string; byPack: Grid; byLeaf?: Record<string, Grid> };

type Line = {
  key: string; dept: string; kam: string; kae: string; route: string | null; level: 'dept' | 'kam' | 'kae';
  /** base: from the MT Operation target; tt: added from the TT sales (not uplifted); target = base + uplift + tt. */
  base: Grid; target: Grid; tt: Grid; sales: Grid; prev: Grid; avg: Grid; pct: number | null;
  /** How the department's target is built: Operation + TT sales (no uplift), or ratio + uplift. */
  plan: Plan;
};
type Plan = 'tt' | 'uplift';

const sumInto = (into: Grid, g: Grid) => { for (const [p, n] of Object.entries(g)) into[p] = (into[p] ?? 0) + n; };

export function KaCalcTab({ period, l, reload, onNext }: { period: string; l: Loaded; reload: () => void; onNext?: () => void }) {
  useLang();
  const me = useSession().user;
  const { cycle, org } = l;
  const [source, setSource] = useState<Source>('system');
  const cats = catMap(org);
  const [months, setMonths] = useState<string[]>(cycle.settings.avgMonths);
  const [min, setMin] = useState(cycle.settings.uplift?.min ?? 1);
  const [max, setMax] = useState(cycle.settings.uplift?.max ?? 3);
  const [override, setOverride] = useState<Record<string, number>>({});
  /** Ratio % typed by the Admin per Key Account department (instead of KA sales ÷ Operation sales). */
  /** The ratio (Key Account sales ÷ Operation sales) is used only when ticked: else the Operation target as it is. */
  const [useRatio, setUseRatio] = useState(cycle.settings.kaUseRatio ?? false);
  /** The months of TT sales whose average is added to each KAM. */
  const [ttMonths, setTtMonths] = useState<string[]>(cycle.settings.kaTtMonths ?? []);
  /** How each department's target is built (typed by the Admin; else HoReCa: ratio + uplift, the others: Operation + TT). */
  const [planOv, setPlanOv] = useState<Record<string, Plan>>(cycle.settings.kaPlan ?? {});
  const [ratioOv, setRatioOv] = useState<Record<string, number>>(cycle.settings.kaRatio ?? {});
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [method, setMethodState] = useState<SplitMethod>(() => { if (cycle.settings.kaMethod) return cycle.settings.kaMethod; try { return (['avg', 'sum'] as const).find((x) => x === localStorage.getItem('split-method')) ?? 'mix'; } catch { return 'mix'; } });
  const setMethod = (m: SplitMethod) => { setMethodState(m); try { localStorage.setItem('split-method', m); } catch { /* ignore */ } };
  const [view, setView] = useState<'kae' | 'pack'>('kae');
  const [sel, setSel] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  /** Departments the last Apply skipped: their target is already with the Head. */
  const [keptNames, setKeptNames] = useState<string[]>([]);

  const avail = useAsync(() => api<{ months: string[] }>('GET', '/api/data/ka/sales-months'), []);
  const data = useAsync(async () => {
    const opsMode = cycle.settings.ntMode === 'ops';
    const [sales, prev, nt, opsOrg, opsSales, tt] = await Promise.all([
      // With the PAGO month: the split by contribution ((PAGO + average) ÷ 2) needs it.
      loadRouteData('ka', 'sales', [...months, pagoOf(period)]), loadRouteData('ka', 'prev_target', months), loadMonthData<Upload>('ka', 'new_target'),
      opsMode ? getOrg('ops') : Promise.resolve(null), opsMode ? loadRouteData('ops', 'sales', months) : Promise.resolve(null),
      loadMonthData<KamTtMonth>('ka', 'ka_tt_sales').catch(() => ({} as Record<string, KamTtMonth>)),
    ]);
    return { sales: sales.data, prev: prev.data, upload: nt[period] ?? null, opsOrg, opsSales, tt };
  }, [period, months.join(',')]);

  const planOf = (kaD: string): Plan => {
    if (planOv[kaD]) return planOv[kaD]!;
    const d = org.depts.find((x) => String(x.id) === kaD);
    const lk = (l.links ?? []).find((x) => String(x.kaDeptId) === kaD);
    const od = lk && data.data?.opsOrg ? data.data.opsOrg.depts.find((x) => x.id === lk.opsDeptId) : undefined;
    return [d?.name, d?.code, od?.name, od?.code].some((x) => /horeca/i.test(x ?? '')) ? 'uplift' : 'tt';
  };

  // ---------- Operation target × (Key Account sales ÷ Operation sales), per linked department ----------
  const fromOps = useMemo(() => {
    if (!data.data?.opsOrg || !data.data.opsSales) return [];
    const { opsOrg, opsSales, sales } = data.data;
    // Only the months both files have, so the two sales are comparable.
    const both = months.filter((m) => opsSales.data[m] && sales[m]);
    const opsTot = new Map<number, number>();
    for (const m of both) for (const [d, n] of deptSalesTotals(opsOrg, opsSales.data[m]!, opsSales.extra[m])) opsTot.set(d, (opsTot.get(d) ?? 0) + n);
    return (l.links ?? []).filter((lk) => lk.opsDeptId !== null).map((lk) => {
      const kaD = String(lk.kaDeptId);
      const opsTarget = l.ops?.dept?.[String(lk.opsDeptId)] ?? null;
      const opsSalesT = opsTot.get(lk.opsDeptId!) ?? 0;
      const kaSalesT = org.leaves.filter((x) => String(x.deptId) === kaD).reduce((s, x) => s + both.reduce((a, m) => a + total(sales[m]?.[x.routeCode]), 0), 0);
      const auto = opsSalesT > 0 && kaSalesT > 0 ? kaSalesT / opsSalesT : null;
      const plan = planOf(kaD);
      const ratio = plan === 'tt' && !useRatio ? 1 : ratioOv[kaD] !== undefined ? ratioOv[kaD]! / 100 : auto ?? 1;
      const opsDept = opsOrg.depts.find((x) => x.id === lk.opsDeptId);
      const headName = opsOrg.nodes.find((x) => x.deptId === lk.opsDeptId && x.parentId === null)?.name ?? '';
      return { kaD, kaName: org.depts.find((x) => String(x.id) === kaD)?.name ?? kaD, opsName: opsDept?.name ?? '', headName, opsTarget, opsSalesT, kaSalesT, auto, ratio, plan, months: both };
    });
  }, [data.data, l.links, l.ops, org, ratioOv, useRatio, planOv, months.join(',')]);

  // ---------- the starting target per Key Account department ----------
  const mode = cycle.settings.ntMode;
  const base = useMemo<Record<string, Grid> | null>(() => {
    if (!data.data) return null;
    const out: Record<string, Grid> = {};
    if (mode === 'ops') {
      // Each pack of the Operation target × the department's ratio (Key Account sales ÷ Operation sales).
      for (const f of fromOps) {
        if (!f.opsTarget) continue;
        out[f.kaD] = Object.fromEntries(Object.entries(f.opsTarget).map(([p, n]) => [p, Math.round(n * f.ratio)]));
      }
      return out;
    }
    const up = data.data.upload;
    if (!up) return out;
    if (up.mode === 'leaf' && up.byLeaf) {
      const deptOf = new Map(org.leaves.map((x) => [x.routeCode, String(x.deptId)]));
      for (const [r, g] of Object.entries(up.byLeaf)) { const d = deptOf.get(r); if (d) sumInto(out[d] ??= {}, g); }
      return out;
    }
    // By pack (or the AOP): shared to the Key Account departments by their sales of each pack.
    const depts = org.depts.map((d) => String(d.id));
    const salesOf = (d: string, p: string | null) => org.leaves.filter((x) => String(x.deptId) === d)
      .reduce((s, x) => s + months.reduce((a, m) => a + (p ? data.data!.sales[m]?.[x.routeCode]?.[p] ?? 0 : total(data.data!.sales[m]?.[x.routeCode])), 0), 0);
    for (const [p, n] of Object.entries(up.byPack)) {
      let w = depts.map((d) => salesOf(d, p));
      if (!w.some((x) => x > 0)) w = depts.map((d) => salesOf(d, null));
      if (!w.some((x) => x > 0)) w = depts.map(() => 1);
      const sum = w.reduce((a, b) => a + b, 0);
      let left = Math.round(n);
      depts.forEach((d, i) => {
        const v = i === depts.length - 1 ? left : Math.round((n * w[i]!) / sum);
        left -= v;
        (out[d] ??= {})[p] = v;
      });
    }
    return out;
  }, [data.data, mode, fromOps, org, months.join(',')]);

  // ---------- shared to the KAEs by sales, then the uplift ----------
  const calc = useMemo(() => (base && data.data && Object.keys(base).length
    // As the Operation calculator: each category first by contribution, then the packs (the method picked).
    ? calculate({ org, dept: base, sales: data.data.sales, avgMonths: months, routeTargets: {}, period, method })
    : null), [base, data.data, org, method]);

  // ---------- TT sales: each KAM's average of the TT months, shared to the KAM's KAEs by their sales ----------
  const tt = useMemo(() => {
    if (!data.data) return null;
    const sales = data.data.sales;
    const avgOf = (r: string): Grid => {
      const g: Grid = {};
      for (const m of months) for (const [p, n] of Object.entries(sales[m]?.[r] ?? {})) g[p] = (g[p] ?? 0) + n;
      return g;
    };
    // Only the departments built on Operation + TT (MT).
    const keep = new Set(org.depts.filter((d) => planOf(String(d.id)) === 'tt').map((d) => d.id));
    const sub = { ...org, depts: org.depts.filter((d) => keep.has(d.id)), nodes: org.nodes.filter((n) => keep.has(n.deptId)), leaves: org.leaves.filter((x) => keep.has(x.deptId)) };
    return ttAddByRoute(sub, data.data.tt, ttMonths, avgOf);
  }, [data.data, org, planOv, ttMonths.join(','), months.join(',')]);

  const lines = useMemo<Line[]>(() => {
    if (!calc || !data.data) return [];
    const byId = new Map(org.nodes.map((n) => [n.id, n]));
    const depthOf = (id: number) => { let d = 0; for (let p = byId.get(id)?.parentId ?? null; p !== null; p = byId.get(p)?.parentId ?? null) d++; return d; };
    const out: Line[] = [];
    for (const dc of calc.depts) {
      const d = String(dc.deptId);
      const deptName = org.depts.find((x) => x.id === dc.deptId)?.name ?? d;
      const plan = planOf(d);
      const dl: Line = { key: `d:${d}`, dept: deptName, kam: '', kae: '', route: null, level: 'dept', base: {}, target: {}, tt: {}, sales: {}, prev: {}, avg: {}, pct: null, plan };
      const kams = new Map<number, Line>();
      const kaes: Line[] = [];
      for (const leaf of org.leaves.filter((x) => x.deptId === dc.deptId)) {
        const r = leaf.routeCode;
        const share = dc.routes[r] ?? {};
        const a = achievement(r, months, data.data.sales, data.data.prev);
        // Average sales of the months picked (every month counts, a month without sales as 0).
        const avg: Grid = {};
        for (const m of months) for (const [p, n] of Object.entries(data.data.sales[m]?.[r] ?? {})) avg[p] = (avg[p] ?? 0) + n / Math.max(1, months.length);
        const target: Grid = {};
        // MT (Operation + TT): no uplift. HoReCa: the uplift.
        for (const [p, n] of Object.entries(share)) target[p] = plan === 'tt' ? Math.round(n) : Math.round(n * (1 + (override[r] ?? upliftPct(a, p, min, max)) / 100));
        const ttG = tt?.byRoute[r] ?? {};
        for (const [p, n] of Object.entries(ttG)) target[p] = (target[p] ?? 0) + n;
        // KAM = the node right under the MDM; KAE = the node under the KAM (or the KAM when the KAM is also the KAE).
        let kamNode = byId.get(leaf.nodeId);
        while (kamNode && kamNode.parentId !== null && depthOf(kamNode.id) > 1) kamNode = byId.get(kamNode.parentId);
        const kaeNode = byId.get(leaf.nodeId);
        const kamId = kamNode?.id ?? leaf.nodeId;
        const kam = kamNode?.name ?? '';
        const line: Line = { key: `r:${r}`, dept: deptName, kam, kae: kaeNode && depthOf(kaeNode.id) >= 2 ? kaeNode.name : (leaf.label && leaf.label !== r ? leaf.label : kam), route: r, level: 'kae', base: share, target, tt: ttG, sales: a.s, prev: a.t, avg, pct: plan === 'tt' ? null : override[r] ?? null, plan };
        kaes.push(line);
        if (!kams.has(kamId)) kams.set(kamId, { key: `n:${kamId}`, dept: deptName, kam, kae: '', route: null, level: 'kam', base: {}, target: {}, tt: {}, sales: {}, prev: {}, avg: {}, pct: null, plan });
        const kl = kams.get(kamId)!;
        for (const x of [kl, dl]) { sumInto(x.base, share); sumInto(x.target, target); sumInto(x.tt, ttG); sumInto(x.sales, a.s); sumInto(x.prev, a.t); sumInto(x.avg, avg); }
      }
      out.push(dl);
      for (const kl of [...kams.values()].sort((a, b) => a.kam.localeCompare(b.kam))) {
        out.push(kl);
        out.push(...kaes.filter((x) => x.kam === kl.kam).sort((a, b) => a.kae.localeCompare(b.kae)));
      }
    }
    return out;
  }, [calc, data.data, override, min, max, org, tt, planOv]);

  const picker = <SourcePicker ws="ka" value={source} onChange={(v) => { setSource(v); setMsg(null); setErr(null); }} />;
  if (source === 'upload') return <>{picker}<RouteUpload ws="ka" period={period} org={org} deptTarget={null} reload={reload} /></>;
  if (mode === 'ops' && !(l.links ?? []).some((x) => x.opsDeptId !== null && l.ops?.dept?.[String(x.opsDeptId)])) {
    return <>{picker}<p class="card muted" data-testid="ka-calc-wait">{tc('kaCalcWaitOps', { period })}</p></>;
  }
  if (mode !== 'ops' && data.data && !data.data.upload) return <>{picker}<p class="card muted">{tc('kaCalcWaitNt')}</p></>;

  /** The uplift is on the Operation part only (the TT part is added as it is). */
  const pct = (x: Line) => { const b = total(x.base); return b > 0 ? (total(x.target) - total(x.tt)) / b - 1 : null; };
  const added = (x: Line) => total(x.target) - total(x.tt) - total(x.base);
  const shown = lines.find((x) => x.key === sel) ?? lines[0] ?? null;
  /** The KAE lines under a line (itself for a KAE). */
  const kaesOf = (x: Line) => (x.level === 'kae' ? [x] : lines.filter((y) => y.level === 'kae' && y.dept === x.dept && (x.level === 'dept' || y.kam === x.kam)));
  /** Uplift % typed on a line: every KAE under it gets it ('' goes back to the calculated uplift). */
  function setUplift(x: Line, v: string) {
    const rs = kaesOf(x).map((y) => y.route!).filter(Boolean);
    setOverride((o) => { const n = { ...o }; for (const r of rs) { if (v === '') delete n[r]; else n[r] = Number(v); } return n; });
  }
  /** Key Account target typed on a line: the uplift that gives it, for every KAE under it. */
  function setTarget(x: Line, v: number) {
    const b = total(x.base);
    if (b <= 0 || !Number.isFinite(v)) return;
    setUplift(x, String(Math.round(((v - total(x.tt)) / b - 1) * 10000) / 100));
  }
  const avgTot = (x: Line) => Math.round(total(x.avg));

  /** Saves the calculator's choices (ratios typed, split basis, months, uplift range) with the cycle. */
  /** Every department's plan as used now (saved, so the next visit shows the same). */
  const planNow = () => Object.fromEntries(org.depts.map((d) => [String(d.id), planOf(String(d.id))]));
  async function saveCalc() {
    setBusy(true);
    setErr(null);
    setSavedMsg(null);
    try {
      await api('PUT', `/api/admin/cycle/ka/${period}/settings`, { kaRatio: ratioOv, kaUseRatio: useRatio, kaTtMonths: ttMonths, kaPlan: planNow(), kaMethod: method, avgMonths: months, uplift: { min, max } });
      setSavedMsg(tc('saved'));
      reload();
    } catch (x) {
      setErr(errText(x));
    } finally {
      setBusy(false);
    }
  }
  const saveBtn = (id: string) => (
    <div class="actions"><button type="button" class="btn" data-testid={`ka-save-${id}`} disabled={busy || min > max} onClick={() => void saveCalc()}>{tc('kaSaveCalc')}</button>
      {savedMsg && <span class="ok small" role="status">{savedMsg}</span>}</div>
  );

  async function apply() {
    if (!calc) return;
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const dept: Record<string, Grid> = {};
      const routes: Record<string, Record<string, Grid>> = {};
      // Where each KAE's target comes from, per pack: [from Operation, added by the ratio, added by the uplift,
      // added from the TT sales]. The KAMs and KAEs see it on their screens.
      const parts: Record<string, Record<string, number[]>> = {};
      for (const x of lines) {
        if (x.level !== 'kae' || !x.route) continue;
        const d = String(org.leaves.find((y) => y.routeCode === x.route)?.deptId ?? '');
        const ratio = mode === 'ops' ? fromOps.find((f) => f.kaD === d)?.ratio ?? null : null;
        if ((ratio && ratio > 0) || Object.keys(x.tt).length) {
          const pr: Record<string, number[]> = {};
          for (const p of new Set([...Object.keys(x.base), ...Object.keys(x.target)])) {
            const b = Math.round(x.base[p] ?? 0);
            const t2 = Math.round(x.tt[p] ?? 0);
            const tg = Math.max(0, Math.round(x.target[p] ?? 0));
            const o = ratio && ratio > 0 ? Math.round(b / ratio) : b;
            if (o || b || tg || t2) pr[p] = [o, b - o, tg - t2 - b, t2];
          }
          if (Object.keys(pr).length) parts[x.route] = pr;
        }
        const g: Grid = {};
        for (const [p, n] of Object.entries(x.target)) if (n > 0) g[p] = n;
        sumInto(dept[d] ??= {}, g);
        (routes[d] ??= {})[x.route] = g;
      }
      await api('PUT', `/api/admin/cycle/ka/${period}/settings`, { avgMonths: months, uplift: { min, max }, kaUseRatio: useRatio, kaTtMonths: ttMonths, kaPlan: planNow() });
      await api('PUT', `/api/admin/cycle/ka/${period}/dept-target`, { dept });
      const notes = { at: new Date().toISOString(), months, ttMonths, useRatio, plan: planNow(), uplift: { min, max }, override, from: mode, method,
        ratio: Object.fromEntries(fromOps.map((f) => [f.kaD, { ops: f.opsSalesT, ka: f.kaSalesT, ratio: f.ratio, typed: ratioOv[f.kaD] !== undefined }])),
        ...(Object.keys(parts).length ? { parts } : {}) };
      const out = await api<{ applied: string[]; kept: string[] }>('PUT', `/api/admin/cycle/ka/${period}/calc`, { calc: routes, notes });
      setMsg(`${tc('calcApplied', { n: out.applied.length, kept: out.kept.length })} ${tc('calcAppliedNext')}`);
      setKeptNames(out.kept.map((d) => org.depts.find((x) => String(x.id) === d)?.name ?? d));
      reload();
    } catch (x) {
      setErr(errText(x));
    } finally {
      setBusy(false);
    }
  }

  function exportIt() {
    const master = org.packs.map((p) => p.code);
    const out: TargetLine[] = lines.filter((x) => x.level === 'kae' && x.route).map((x) => ({
      ds: org.leaves.find((y) => y.routeCode === x.route)?.deliverySystem ?? '', code: x.route!, grid: x.target,
      packs: inPackOrder([...Object.keys(x.base), ...Object.keys(x.target)], master),
    }));
    void writeTargetFile('mdd', `SalesTarget_MDD_${period}.xlsx`, period, out, { preparedBy: me?.name });
  }

  const depts = lines.filter((x) => x.level === 'dept');
  const packRows = shown ? inPackOrder(Object.keys({ ...shown.base, ...shown.target }), org.packs.map((p) => p.code)) : [];

  return (
    <>
      {picker}
      <MonthPicker period={period} months={months} onChange={setMonths} available={avail.data ? new Set(avail.data.months) : null} title={tc('kaMonths')} />
      <div class="toolbar" data-testid="calc-method">
        <b class="small">{tc('kaSplitBy')}</b>
        <MethodSelect value={method} onChange={setMethod} id="ka-calc" />
        <span class="muted small">{tc(methodNote(method))}</span>
      </div>
      {fromOps.length > 0 && (
        <Section title={tc('kaFromOpsTitleNoRatio')}>
          <label class="small toolbar" data-testid="ka-use-ratio-row"><input type="checkbox" data-testid="ka-use-ratio" checked={useRatio} onChange={(e) => setUseRatio(e.currentTarget.checked)} /> <b>{tc('kaUseRatio')}</b> <span class="muted">{tc('kaUseRatioHelp')}</span></label>
          <TableWrap><table class="ad-table cy-table" data-testid="ka-from-ops">
            <thead><tr><th>{tc('kaDept')}</th><th>{tc('kaOpsDept')}</th><th>{tc('kaPlan')}</th><th class="num">{tc('kaOpsApproved')}</th><th class="num">{tc('kaOpsSales')}</th><th class="num">{tc('kaKaSales')}</th><th class="num">{tc('kaRatio')}</th><th class="num">{tc('kaNewTarget')}</th></tr></thead>
            <tbody>{fromOps.map((f) => (
              <tr key={f.kaD} data-testid="ka-from-ops-row">
                <td><b>{f.kaName}</b></td>
                <td>{f.opsName}{f.headName && <span class="muted small"> · {f.headName}</span>}</td>
                <td><select data-testid={`ka-plan-${f.kaD}`} aria-label={`${tc('kaPlan')} ${f.kaName}`} value={f.plan} onChange={(e) => { const v = e.currentTarget.value as Plan; setPlanOv((o) => ({ ...o, [f.kaD]: v })); }}>
                  <option value="tt">{tc('kaPlanTt')}</option><option value="uplift">{tc('kaPlanUplift')}</option>
                </select></td>
                <td class="num">{f.opsTarget ? fmtNum(total(f.opsTarget)) : <span class="muted small">{tc('kaOpsNotReady')}</span>}</td>
                <td class="num">{fmtNum(Math.round(f.opsSalesT))}</td>
                <td class="num">{fmtNum(Math.round(f.kaSalesT))}</td>
                <td class="num">{f.plan === 'tt' && !useRatio ? <span class="muted small" data-testid="ka-ratio-off">{tc('kaRatioOff')}</span> : <>
                  <input type="number" step="0.1" class="cy-num" style={{ width: '6em' }} aria-label={`${tc('kaRatio')} ${f.kaName}`} data-testid={`ka-ratio-${f.kaD}`}
                    key={`r${f.kaD}${f.ratio.toFixed(6)}`} defaultValue={(f.ratio * 100).toFixed(2)}
                    onChange={(e) => { const v = e.currentTarget.value.trim(); setRatioOv((o) => { const n = { ...o }; if (v === '' || !Number.isFinite(Number(v))) delete n[f.kaD]; else n[f.kaD] = Number(v); return n; }); }} /> %
                  {ratioOv[f.kaD] !== undefined && <button type="button" class="btn link small" title={tc('kaRatioReset')} onClick={() => setRatioOv((o) => { const n = { ...o }; delete n[f.kaD]; return n; })}>↺</button>}
                </>}</td>
                <td class="num tot"><b>{f.opsTarget ? fmtNum(total(base?.[f.kaD])) : '—'}</b></td>
              </tr>
            ))}</tbody>
          </table></TableWrap>
          <p class="muted small">{tc('kaFromOpsHelpNoRatio')} {tc('kaRatioMonths', { months: monthsLabel(fromOps[0]?.months ?? months) })}</p>
          {saveBtn('ratio')}
        </Section>
      )}
      {data.data && (
        <Section title={tc('kaTtTitle')}>
          {Object.keys(data.data.tt).length === 0 ? <p class="muted small" data-testid="ka-tt-none">{tc('kaTtNone')}</p> : (
            <>
              <MonthPicker period={period} months={ttMonths} onChange={setTtMonths} available={new Set(Object.keys(data.data.tt))} title={tc('kaTtMonths')} testid="ka-tt-months" />
              {tt && tt.kams.length > 0 && (
                <TableWrap><table class="ad-table cy-table" data-testid="ka-tt-kams">
                  <thead><tr><th>KAM</th><th class="num">{tc('kaTtAvg')}</th></tr></thead>
                  <tbody>{tt.kams.map((k) => <tr key={k.nodeId!}><td>{k.name}{k.id && <span class="muted small"> {k.id}</span>}</td><td class="num">{fmtNum(Math.round(total(k.avg)))}</td></tr>)}</tbody>
                  <tfoot><tr class="sub l1"><td>{tc('total')}</td><td class="num">{fmtNum(Math.round(tt.kams.reduce((a, k) => a + total(k.avg), 0)))}</td></tr></tfoot>
                </table></TableWrap>
              )}
              {tt && tt.unmatched.length > 0 && <div class="banner warn small" data-testid="ka-tt-unmatched">{tc('kaTtNoKam', { names: tt.unmatched.map((k) => k.id ? `${k.name} (${k.id})` : k.name).join(', ') })}</div>}
              <p class="muted small">{tc('kaTtHelp')}</p>
            </>
          )}
          {saveBtn('tt')}
        </Section>
      )}
      {cycle.settings.note && <div class="banner info small" data-testid="ka-note-shown"><b>{tc('kaNote')}:</b> {cycle.settings.note}</div>}
      <Section title={tc('kaUpliftTitle')}>
        <div class="toolbar">
          <label class="small">{tc('kaUpliftMin')} <input type="number" step="0.5" min={0} max={100} value={min} data-testid="uplift-min" style={{ width: '5em' }} onInput={(e) => setMin(Math.max(0, Number(e.currentTarget.value) || 0))} /> %</label>
          <label class="small">{tc('kaUpliftMax')} <input type="number" step="0.5" min={0} max={100} value={max} data-testid="uplift-max" style={{ width: '5em' }} onInput={(e) => setMax(Math.max(0, Number(e.currentTarget.value) || 0))} /> %</label>
          {Object.keys(override).length > 0 && <button type="button" class="btn" onClick={() => setOverride({})}>{tc('resetAllEdits')}</button>}
        </div>
        <p class="muted small">{tc('kaUpliftHelp', { months: monthsLabel(months) })} {tc('kaUpliftOnlyHoreca')}</p>
        {min > max && <div class="alert">{tc('kaMinMax')}</div>}
        {saveBtn('uplift')}
      </Section>
      {data.error && <div class="alert" role="alert">{data.error}</div>}
      {!data.data && <p class="muted">{tc('loading')}</p>}
      {calc && calc.problems.length > 0 && <div class="banner warn small">{calc.problems.join(' · ')}</div>}
      {depts.length > 0 && (
        <Section title={tc('kaSummaryTitle', { period })}>
          <TableWrap><table class="ad-table cy-table" data-testid="ka-dept-summary">
            <thead><tr><th>{tc('kaDept')}</th>{CATEGORIES.map((c) => <th key={c} class="num">{c}<div class="small muted">{tc('kaOpsVsKa')}</div></th>)}<th class="num">{tc('kaOpsTotal')}</th><th class="num">{tc('kaUpliftPct')}</th><th class="num">{tc('kaAdded')}</th><th class="num">{tc('kaFromTt')}</th><th class="num">{tc('kaKaTotal')}</th></tr></thead>
            <tbody>{depts.map((x) => (
              <tr key={x.key}><td><b>{x.dept}</b></td>
                {CATEGORIES.map((c) => <td key={c} class="num">{fmtNum(sumCat(x.base, cats, c))}<div class="small">{fmtNum(sumCat(x.target, cats, c))}</div></td>)}
                <td class="num">{fmtNum(total(x.base))}</td>
                <td class="num">{fmtPct(pct(x), 2)}</td><td class="num">{fmtNum(added(x))}</td><td class="num">{fmtNum(total(x.tt))}</td><td class="num tot"><b>{fmtNum(total(x.target))}</b></td></tr>
            ))}</tbody>
          </table></TableWrap>
        </Section>
      )}
      {lines.length > 0 && (
        <Section title={tc('kaByKamKae')} right={<Tabs<'kae' | 'pack'> value={view} onChange={setView} items={[{ id: 'kae', label: tc('kaViewPeople') }, { id: 'pack', label: tc('byPack') }]} />}>
          {view === 'kae' ? (
            <TableWrap class="cy-tall"><table class="ad-table cy-table" data-testid="ka-people">
              <thead><tr>
                <th>{tc('name')}</th><th>{tc('level')}</th><th class="num">{tc('kaAvgSales')}</th><th class="num">{tc('kaFromMtOps')}</th>
                <th class="num">{tc('kaUpliftPct')}</th><th class="num">{tc('kaAdded')}</th><th class="num">{tc('kaFromTt')}</th><th class="num">{tc('kaKaTarget')}</th><th><span class="visually-hidden">{tc('kaResetRow')}</span></th>
              </tr></thead>
              <tbody>{lines.map((x) => (
                <tr key={x.key} class={x.level === 'dept' ? 'sub l1' : x.level === 'kam' ? 'sub l2' : ''} data-testid={x.level === 'kae' ? 'ka-kae' : undefined}>
                  <td><span style={{ paddingInlineStart: `${x.level === 'dept' ? 0 : x.level === 'kam' ? 14 : 28}px` }}>
                    <button type="button" class="btn link" onClick={() => { setSel(x.key); setView('pack'); }}>{x.level === 'dept' ? x.dept : x.level === 'kam' ? x.kam : x.kae}</button>
                    {x.route && <span class="muted small"> {x.route}</span>}</span></td>
                  <td class="small">{x.level === 'dept' ? 'MDM' : x.level === 'kam' ? 'KAM' : 'KAE'}</td>
                  <td class="num">{fmtNum(avgTot(x))}</td>
                  <td class="num">{fmtNum(total(x.base))}</td>
                  <td class="num">{x.plan === 'tt' ? <span class="muted small" data-testid="ka-no-uplift">{tc('kaNoUplift')}</span> : 
                    <input type="number" step="0.1" class="cy-num" style={{ width: '5.5em' }} aria-label={`${tc('kaUpliftPct')} ${x.level === 'dept' ? x.dept : x.level === 'kam' ? x.kam : x.kae}`}
                      key={`u${x.key}${(pct(x) ?? 0).toFixed(4)}`} defaultValue={x.level === 'kae' && x.route && override[x.route] !== undefined ? String(override[x.route]) : (pct(x) === null ? '' : (pct(x)! * 100).toFixed(2))}
                      onChange={(e) => setUplift(x, e.currentTarget.value)} />}
                  </td>
                  <td class="num">{fmtNum(added(x))}</td>
                  <td class="num" data-testid={x.level === 'kae' ? 'ka-kae-tt' : undefined}>{fmtNum(total(x.tt))}</td>
                  <td class="num tot">{x.plan === 'tt' ? <b>{fmtNum(total(x.target))}</b> : <NumCell value={total(x.target)} label={`${tc('kaKaTarget')} ${x.level === 'dept' ? x.dept : x.level === 'kam' ? x.kam : x.kae}`} onChange={(n) => setTarget(x, n)} />}</td>
                  <td>{kaesOf(x).some((y) => y.route && override[y.route] !== undefined) && (
                    <button type="button" class="btn small" data-testid="ka-reset-row" title={tc('kaResetRowHelp')}
                      aria-label={`${tc('kaResetRow')} ${x.level === 'dept' ? x.dept : x.level === 'kam' ? x.kam : x.kae}`}
                      onClick={() => setUplift(x, '')}>↺ {tc('kaResetRow')}</button>
                  )}</td>
                </tr>
              ))}</tbody>
            </table></TableWrap>
          ) : shown && (
            <>
              <div class="toolbar">
                <label class="small">{tc('show')}{' '}
                  <select value={shown.key} onChange={(e) => setSel(e.currentTarget.value)}>
                    {lines.map((x) => <option key={x.key} value={x.key}>{x.level === 'dept' ? x.dept : x.level === 'kam' ? `  KAM ${x.kam}` : `    KAE ${x.kae} (${x.route})`}</option>)}
                  </select>
                </label>
              </div>
              <TableWrap class="cy-tall"><table class="ad-table cy-table" data-testid="ka-packs">
                <thead><tr><th>{tc('pack')}</th><th class="num">{tc('kaAvgSales')}</th><th class="num">{tc('kaFromMtOps')}</th><th class="num">{tc('kaUpliftPct')}</th><th class="num">{tc('kaAdded')}</th><th class="num">{tc('kaFromTt')}</th><th class="num">{tc('kaKaTarget')}</th></tr></thead>
                <tbody>{packRows.map((p) => {
                  const b = shown.base[p] ?? 0;
                  const t = shown.target[p] ?? 0;
                  const t2 = shown.tt[p] ?? 0;
                  return (
                    <tr key={p}><td><bdi>{p}</bdi></td><td class="num">{fmtNum(Math.round(shown.avg[p] ?? 0))}</td><td class="num">{fmtNum(b)}</td>
                      <td class="num">{fmtPct(b > 0 ? (t - t2) / b - 1 : null, 2)}</td>
                      <td class="num">{fmtNum(t - t2 - b)}</td><td class="num">{fmtNum(t2)}</td><td class="num tot"><b>{fmtNum(t)}</b></td></tr>
                  );
                })}</tbody>
                <tfoot><tr class="sub l1"><td>{tc('total')}</td><td class="num">{fmtNum(avgTot(shown))}</td><td class="num">{fmtNum(total(shown.base))}</td>
                  <td class="num">{fmtPct(pct(shown), 2)}</td><td class="num">{fmtNum(added(shown))}</td><td class="num">{fmtNum(total(shown.tt))}</td><td class="num">{fmtNum(total(shown.target))}</td></tr></tfoot>
              </table></TableWrap>
            </>
          )}
          <p class="small muted">{tc('kaPeopleHelp')}</p>
        </Section>
      )}
      {msg && <div class="banner ok" role="status" data-testid="calc-applied">{msg} <a class="btn primary" data-testid="go-ops-send" href={`/admin/cycle/ops/${period}?tab=control`}>{tc('nsKaSendFromOpsGo')}</a>{onNext ? null : null}</div>}
      {keptNames.length > 0 && <div class="banner warn" role="alert" data-testid="ka-kept">{tc('kaKeptWarn', { names: keptNames.join(', ') })} <a class="btn" href={`/admin/cycle/ka/${period}?tab=control`}>{tc('kaKeptGo')}</a></div>}
      {err && <div class="alert" role="alert">{err}</div>}
      {lines.length > 0 && (
        <div class="actions cy-end">
          <button type="button" class="btn" onClick={exportIt}>{tc('exportMdd')}</button>
          <button type="button" class="btn primary" data-testid="apply-calc" disabled={busy || min > max} onClick={() => void apply()}>{tc('applyN', { n: depts.length })}</button>
        </div>
      )}
    </>
  );
}
