// Admin and the CD: the target Admin sent (uploaded) against the target after the Heads, managers and
// supervisors split it, per department, Head, manager, supervisor or route, in total or by category,
// pack or commission category, with the threshold of the level that split it.
import { Fragment } from 'preact';
import { useMemo, useState } from 'preact/hooks';
import { capFor } from '../../../shared/rules';
import type { Workspace } from '../../../worker/auth';
import type { OrgDto } from '../../../worker/services/cycleData';
import type { RulesSettings } from '../../../worker/services/rulesSettings';
import { api } from '../../api';
import { catMap, type Grid } from '../../cycle/compute';
import { tc } from '../../cycle/i18n';
import { useAsync } from '../../cycle/load';
import { Section, Tabs, writeWorkbook } from '../../cycle/ui';
import { TableWrap } from '../../components/TableWrap';
import { fmtNum, useLang } from '../../i18n';

type Lvl = 'dept' | 'head' | 'manager' | 'supervisor' | 'route';
type By = 'total' | 'cat' | 'pack' | 'comm';
type Show = 'all' | 'diff' | 'over';
type Cmp = 'admin' | 'parent';
type Final = { final: Record<string, Grid>; base?: Record<string, Record<string, Grid>>; rules: RulesSettings };

/** `ent`: the row's person or route; `parentId`/`child`: where its manager's hand-down is kept (the parent's baseline). */
type Row = { key: string; ent: string; name: string; under: string; group: string; sent: number; final: number; cap: number | null; min?: number; parentId?: number; child?: string };

/** Loads the route targets the users set and shows the variance against `calc` (dept -> route -> pack, as Admin sent it). */
export function TargetVariance({ ws, period, org, calc, start = 'head', pre, only }: {
  ws: Workspace; period: string; org: OrgDto; calc: Record<string, Record<string, Grid>>; start?: Lvl;
  /** The team's own report (Head, manager, supervisor): the targets after the split loaded already, and the levels shown. */
  pre?: Final; only?: Lvl[];
}) {
  useLang();
  const data = useAsync(async () => {
    const [f, subs] = await Promise.all([
      pre ? Promise.resolve(pre) : api<Final>('GET', `/api/cycle/${ws}/${period}/final-routes`),
      api<Record<string, { comm: string | null }>>('GET', '/api/data/packs-sub').catch(() => ({} as Record<string, { comm: string | null }>)),
    ]);
    return { ...f, subs };
  }, [ws, period, pre]);
  const [lvl, setLvl] = useState<Lvl>(start);
  const [by, setBy] = useState<By>('total');
  const [show, setShow] = useState<Show>('all');
  const [cmp, setCmp] = useState<Cmp>('admin');

  if (data.error) return <Section title={tc('tvTitle')}><div class="alert">{data.error}</div></Section>;
  if (!data.data) return <Section title={tc('tvTitle')}><p class="muted">{tc('loading')}</p></Section>;
  const { final, rules, subs } = data.data;
  const base = data.data.base ?? {};

  const byId = new Map(org.nodes.map((n) => [n.id, n]));
  const depthOf = (id: number) => { let d = 0; for (let q = byId.get(id)?.parentId ?? null; q !== null; q = byId.get(q)?.parentId ?? null) d++; return d; };
  const pathOf = (id: number) => { const out: { id: number; name: string }[] = []; for (let n = byId.get(id); n; n = n.parentId === null ? undefined : byId.get(n.parentId)) out.unshift({ id: n.id, name: n.name }); return out; };
  const deptName = new Map(org.depts.map((d) => [d.id, d.name]));
  const cats = catMap(org);
  const groupOf = (p: string): string => by === 'total' ? tc('total')
    : by === 'pack' ? p
    : by === 'cat' ? (cats.get(p) ?? tc('other'))
    : (subs[p]?.comm || tc('commNone'));

  // The cap of the level that split a row: a manager is split by the Head, a supervisor by the manager above, a route by its node.
  const ex = new Map(rules.exceptions.map((e) => [e.name.trim().toLowerCase(), e.pct]));
  const capOfSplitter = (depth: number) => depth === 0 ? rules.caps.head : depth === 1 ? (ws === 'ka' ? rules.caps.kam ?? rules.caps.manager : rules.caps.manager) : rules.caps.supervisor;
  // The small-quantity exception of the level that split it: up to this many cases may always move.
  const minOf = (depth: number | null): number => {
    const m = rules.minCases;
    if (!m || !rules.enabled || depth === null) return 0;
    return (depth === 0 ? m.head : depth === 1 ? (ws === 'ka' ? m.kam ?? m.manager : m.manager) : m.supervisor) ?? 0;
  };
  const capFor0 = (name: string, splitterDepth: number | null): number | null => {
    if (!rules.enabled || splitterDepth === null) return null;
    return ex.get(name.trim().toLowerCase()) ?? capOfSplitter(splitterDepth);
  };

  // Each route counts only under the department it belongs to now.
  const deptOfRoute = new Map(org.leaves.map((x) => [x.routeCode, x.deptId]));
  const sentOf = new Map<string, Grid>();
  for (const [d, routes] of Object.entries(calc)) for (const [r, g] of Object.entries(routes)) if (String(deptOfRoute.get(r)) === d) sentOf.set(r, g);

  const acc = new Map<string, Row>();
  const add = (key: string, info: Omit<Row, 'sent' | 'final' | 'group' | 'key' | 'ent'>, group: string, s: number, f: number) => {
    const k = `${key}|${group}`;
    const r = acc.get(k) ?? { key: k, ent: key, group, sent: 0, final: 0, ...info };
    r.sent += s;
    r.final += f;
    acc.set(k, r);
  };
  for (const leaf of org.leaves) {
    const sent = sentOf.get(leaf.routeCode);
    const fin = final[leaf.routeCode];
    if (!sent && !fin) continue;
    const path = pathOf(leaf.nodeId);
    const packs = new Set([...Object.keys(sent ?? {}), ...Object.keys(fin ?? {})]);
    for (const p of packs) {
      const s = sent?.[p] ?? 0;
      // A route not sent to its Head yet keeps what Admin sent.
      const f = fin ? (fin[p] ?? 0) : s;
      if (!s && !f) continue;
      const g = groupOf(p);
      if (lvl === 'dept') add(`d${leaf.deptId}`, { name: deptName.get(leaf.deptId) ?? String(leaf.deptId), under: '', cap: null }, g, s, f);
      else if (lvl === 'route') {
        const name = leaf.label && leaf.label !== leaf.routeCode ? `${leaf.routeCode} · ${leaf.label}` : leaf.routeCode;
        add(`r${leaf.id}`, { name, under: path.map((x) => x.name).join(' › '), cap: capFor0(leaf.routeCode, path.length ? depthOf(leaf.nodeId) : null), min: minOf(path.length ? depthOf(leaf.nodeId) : null), parentId: leaf.nodeId, child: `l:${leaf.id}` }, g, s, f);
      } else {
        // Routes with no one at this level (e.g. a team with no supervisors) count in one row under the person they sit under,
        // so every level adds up to the same total.
        const want = lvl === 'head' ? 0 : lvl === 'manager' ? 1 : 2;
        if (path.length && path.length <= want) {
          const last = path[path.length - 1]!;
          add(`x${last.id}`, { name: tc('tvDirect', { name: last.name }), under: path.map((x) => x.name).join(' › '), cap: capFor0(last.name, path.length - 1), min: minOf(path.length - 1) }, g, s, f);
        }
        path.forEach((n, i) => {
          const at: Lvl = i === 0 ? 'head' : i === 1 ? 'manager' : 'supervisor';
          if (at !== lvl) return;
          add(`n${n.id}`, { name: n.name, under: path.slice(0, i).map((x) => x.name).join(' › '), cap: capFor0(n.name, i === 0 ? null : i - 1), min: minOf(i === 0 ? null : i - 1), ...(i > 0 ? { parentId: path[i - 1]!.id, child: `n:${n.id}` } : {}) }, g, s, f);
        });
      }
    }
  }
  // Compared with what the manager handed down: the row's target when its manager's turn opened (before the manager split it).
  // A row whose manager has not opened their turn yet is unchanged; a Head or department keeps what Admin sent.
  if (cmp === 'parent') {
    const ents = new Map<string, Row[]>();
    for (const r of acc.values()) { const l = ents.get(r.ent) ?? []; l.push(r); ents.set(r.ent, l); }
    for (const rows of ents.values()) {
      const r0 = rows[0]!;
      if (r0.parentId === undefined || !r0.child) continue;
      const g = base[String(r0.parentId)]?.[r0.child];
      for (const r of rows) r.sent = g ? 0 : r.final;
      if (!g) continue;
      for (const [p, v] of Object.entries(g)) {
        const grp = groupOf(p);
        const k = `${r0.ent}|${grp}`;
        const r = acc.get(k) ?? { ...r0, key: k, group: grp, sent: 0, final: 0 };
        r.sent += v;
        acc.set(k, r);
      }
    }
  }
  const allowed = (r: Row) => (r.cap === null ? null : Math.max(r.min ?? 0, capFor(Math.round(Math.abs(r.sent)), r.cap)));
  const over = (r: Row) => { const a = allowed(r); return a === null ? 0 : Math.max(0, Math.abs(Math.round(r.final - r.sent)) - a); };
  const groupOrder = (g: string) => (g === tc('commNone') || g === tc('other') ? 1 : 0);
  let list = [...acc.values()].sort((a, b) => a.under.localeCompare(b.under) || a.name.localeCompare(b.name) || groupOrder(a.group) - groupOrder(b.group) || a.group.localeCompare(b.group));
  if (show === 'diff') list = list.filter((r) => Math.round(r.final - r.sent) !== 0);
  if (show === 'over') list = list.filter((r) => over(r) > 0);
  const tot = list.reduce((a, r) => ({ sent: a.sent + r.sent, final: a.final + r.final }), { sent: 0, final: 0 });
  const pct = (a: number, b: number) => (a ? `${(((b - a) / a) * 100).toFixed(1)}%` : '—');
  const label: Record<Lvl, string> = { dept: tc('tvDept'), head: tc('lvHead'), manager: ws === 'ka' ? 'KAM' : tc('lvManager'), supervisor: tc('lvSupervisor'), route: ws === 'ka' ? 'KAE' : tc('route') };
  const levels: Lvl[] = (ws === 'ka' ? ['dept', 'head', 'manager', 'route'] as Lvl[] : ['dept', 'head', 'manager', 'supervisor', 'route'] as Lvl[]).filter((x) => !only || only.includes(x));
  const byLabel: Record<By, string> = { total: tc('total'), cat: tc('category'), pack: tc('pack'), comm: tc('pkComm') };
  const status = (r: Row) => {
    const a = allowed(r);
    if (a === null) return { text: '—', cls: '' };
    const o = over(r);
    return o > 0 ? { text: tc('tvOver', { n: fmtNum(o), p: r.sent ? `${((o / Math.abs(r.sent)) * 100).toFixed(1)}%` : '—' }), cls: 'bad' } : { text: tc('tvWithin'), cls: 'ok' };
  };
  const shown = list.slice(0, 1000);
  const sentLabel = cmp === 'admin' ? tc('sent') : tc('tvFromManager');
  // A subtotal after each team (rows with the same "Under"), when all rows are shown in total.
  const subtotals = show === 'all' && by === 'total' && lvl !== 'dept' && lvl !== 'head';
  const subOf = (under: string) => list.filter((r) => r.under === under).reduce((a, r) => ({ sent: a.sent + r.sent, final: a.final + r.final }), { sent: 0, final: 0 });

  function download() {
    const cols = [label[lvl], tc('fsUnder'), ...(by === 'total' ? [] : [byLabel[by]]), sentLabel, tc('tvAfter'), tc('diff'), '%', tc('tvCap'), tc('tvAllowed'), tc('tvStatus')];
    void writeWorkbook(`target_variance_${lvl}_${by}_${ws}_${period}.xlsx`, [{
      name: 'Variance',
      columns: cols,
      rows: list.map((r) => [r.name, r.under, ...(by === 'total' ? [] : [r.group]), Math.round(r.sent), Math.round(r.final), Math.round(r.final - r.sent), pct(r.sent, r.final), r.cap === null ? '' : `${r.cap}%`, allowed(r) ?? '', status(r).text]),
    }]);
  }

  return (
    <Section title={tc('tvTitle')} right={
      <div class="toolbar">
        <Tabs<Lvl> value={lvl} onChange={setLvl} items={levels.map((x) => ({ id: x, label: label[x] }))} />
      </div>
    }>
      <p class="small muted">{tc('tvHelp')}</p>
      <div class="toolbar small">
        <label>{tc('dashBy')}{' '}
          <select data-testid="tv-by" value={by} onChange={(e) => setBy(e.currentTarget.value as By)}>
            {(['total', 'cat', 'pack', 'comm'] as By[]).map((b) => <option key={b} value={b}>{byLabel[b]}</option>)}
          </select>
        </label>
        <label>{tc('tvCmp')}{' '}
          <select data-testid="tv-cmp" value={cmp} onChange={(e) => setCmp(e.currentTarget.value as Cmp)}>
            <option value="admin">{tc('tvCmpAdmin')}</option>
            <option value="parent">{tc('tvCmpParent')}</option>
          </select>
        </label>
        <label>{tc('tvShow')}{' '}
          <select data-testid="tv-show" value={show} onChange={(e) => setShow(e.currentTarget.value as Show)}>
            <option value="all">{tc('tvShowAll')}</option>
            <option value="diff">{tc('tvShowDiff')}</option>
            <option value="over">{tc('tvShowOver')}</option>
          </select>
        </label>
        <span class="spacer" />
        <button type="button" class="btn" data-testid="tv-download" onClick={download}>{tc('tvDownloadAll')}</button>
      </div>
      <TableWrap class="cy-tall"><table class="ad-table cy-table tv-table" data-testid="tv-table">
        <thead><tr>
          <th>{label[lvl]}</th>{lvl !== 'dept' && <th>{tc('fsUnder')}</th>}{by !== 'total' && <th>{byLabel[by]}</th>}
          <th class="num">{sentLabel}</th><th class="num">{tc('tvAfter')}</th><th class="num">{tc('diff')}</th><th class="num">%</th>
          <th class="num">{tc('tvCap')}</th><th class="num">{tc('tvAllowed')}</th><th>{tc('tvStatus')}</th>
        </tr></thead>
        <tbody>
          {shown.length === 0 && <tr><td class="empty" colSpan={10}>{tc('noVariance')}</td></tr>}
          {shown.map((r, i) => {
            const d = Math.round(r.final - r.sent);
            const st = status(r);
            const lastOfTeam = subtotals && (i === shown.length - 1 || shown[i + 1]!.under !== r.under);
            const sub = lastOfTeam ? subOf(r.under) : null;
            return (
              <Fragment key={r.key}>
              <tr data-testid="tv-row" class={st.cls === 'bad' ? 'bad' : ''}>
                <td><bdi>{r.name}</bdi></td>{lvl !== 'dept' && <td class="muted">{r.under}</td>}{by !== 'total' && <td><bdi>{r.group}</bdi></td>}
                <td class="num">{fmtNum(Math.round(r.sent))}</td><td class="num">{fmtNum(Math.round(r.final))}</td>
                <td class={`num${d ? ' warn' : ''}`}>{fmtNum(d)}</td><td class="num">{pct(r.sent, r.final)}</td>
                <td class="num">{r.cap === null ? '—' : `${r.cap}%`}</td><td class="num">{allowed(r) === null ? '—' : `±${fmtNum(allowed(r)!)}`}</td>
                <td data-testid="tv-status">{st.text}</td>
              </tr>
              {sub && (
                <tr class="sub l2" data-testid="tv-subtotal">
                  <td>{tc('tvSubtotal')}</td><td class="muted">{r.under}</td>
                  <td class="num">{fmtNum(Math.round(sub.sent))}</td><td class="num">{fmtNum(Math.round(sub.final))}</td>
                  <td class="num">{fmtNum(Math.round(sub.final - sub.sent))}</td><td class="num">{pct(sub.sent, sub.final)}</td><td /><td /><td />
                </tr>
              )}
              </Fragment>
            );
          })}
        </tbody>
        <tfoot><tr class="sub l1">
          <td>{tc('total')}</td>{lvl !== 'dept' && <td />}{by !== 'total' && <td />}
          <td class="num">{fmtNum(Math.round(tot.sent))}</td><td class="num">{fmtNum(Math.round(tot.final))}</td>
          <td class="num">{fmtNum(Math.round(tot.final - tot.sent))}</td><td class="num">{pct(tot.sent, tot.final)}</td><td /><td /><td />
        </tr></tfoot>
      </table></TableWrap>
      {list.length > shown.length && <p class="small muted">{tc('tvMore', { n: fmtNum(shown.length), all: fmtNum(list.length) })}</p>}
    </Section>
  );
}

/** The CD's view of a month: what Admin sent (loaded here) and how it changed after the split, by department first. */
export function CdTargetVariance({ ws, period, org, direct }: { ws: Workspace; period: string; org: OrgDto; direct: boolean }) {
  useLang();
  const calc = useAsync(() => api<Record<string, Record<string, Grid>>>('GET', `/api/cycle/${ws}/${period}/calc`), [ws, period]);
  if (calc.error) return <div class="alert">{calc.error}</div>;
  if (!calc.data) return <p class="muted">{tc('loading')}</p>;
  if (!Object.keys(calc.data).length) return null;
  return (
    <div data-testid="cd-target-view">
      {direct && <p class="banner small" data-testid="cd-sent-direct">{tc('cdSentDirect')}</p>}
      <TargetVariance ws={ws} period={period} org={org} calc={calc.data} start="dept" />
    </div>
  );
}

/** A Head's, manager's or supervisor's own variance report: the same as Admin's, for their team only. */
export function TeamVariance({ monthId, nodeId }: { monthId: number; nodeId: number }) {
  useLang();
  const v = useAsync(() => api<{ ws: Workspace; period: string; org: OrgDto; calc: Record<string, Record<string, Grid>> } & Final>('GET', `/api/months/${monthId}/nodes/${nodeId}/variance`), [monthId, nodeId]);
  const pre = useMemo(() => (v.data ? { final: v.data.final, base: v.data.base, rules: v.data.rules } : null), [v.data]);
  if (v.error || !v.data || !pre) return null;
  const { ws, period, org, calc } = v.data;
  const byId = new Map(org.nodes.map((n) => [n.id, n]));
  let depth = 0;
  for (let q = byId.get(nodeId)?.parentId ?? null; q !== null && depth < 64; q = byId.get(q)?.parentId ?? null) depth++;
  const all: Lvl[] = ws === 'ka' ? ['head', 'manager', 'route'] : ['head', 'manager', 'supervisor', 'route'];
  const mine: Lvl = depth === 0 ? 'head' : depth === 1 ? 'manager' : ws === 'ka' ? 'route' : 'supervisor';
  const only = all.slice(all.indexOf(mine));
  // The level just below; a team of routes only opens on the routes.
  const start: Lvl = org.nodes.some((n) => n.parentId === nodeId) ? only[1] ?? mine : 'route';
  return (
    <div data-testid="team-variance">
      <TargetVariance key={`${monthId}-${nodeId}`} ws={ws} period={period} org={org} calc={calc} pre={pre} only={only} start={start} />
    </div>
  );
}
