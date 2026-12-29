// Key Account: where the target the Admin sent comes from, by pack, for the routes under this KAM or KAE:
// the Operation target shared to them, the cases added by the Key Account ratio (when used), the cases added by
// the uplift (the KAE sold above their previous target), and the cases added from the TT sales.
import type { Workspace } from '../../../worker/services/distribution';
import { TableWrap } from '../../components/TableWrap';
import { fmtNum, useLang } from '../../i18n';
import { tc } from '../../cycle/i18n';
import { MonthPicker, monthsLabel } from '../../cycle/ui';

type Grid = Record<string, number>;
const sum = (g: Grid, ps: string[]) => ps.reduce((a, p) => a + (g[p] ?? 0), 0);
const signed = (n: number) => (n > 0 ? `+${fmtNum(n)}` : n < 0 ? `−${fmtNum(-n)}` : '0');

export function KaSource({ ws }: { ws: Workspace }) {
  useLang();
  const k = ws.kaParts;
  if (!k) return null;
  const ttOf = k.tt ?? {};
  const has = (p: string) => (k.ops[p] ?? 0) || (k.ratio[p] ?? 0) || (k.uplift[p] ?? 0) || (ttOf[p] ?? 0);
  const packs = ws.packs.filter((p) => has(p.code));
  const cats = [...new Set(packs.map((p) => p.grp))];
  const all0 = packs.map((p) => p.code);
  /** The ratio column only when a ratio was used; the TT column only when TT sales were added. */
  const showRatio = sum(k.ratio, all0) !== 0;
  const showTt = sum(ttOf, all0) !== 0;
  const showUplift = sum(k.uplift, all0) !== 0 || !showTt;
  const row = (label: string, ps: string[], cls?: string, key?: string) => {
    const o = sum(k.ops, ps); const r = sum(k.ratio, ps); const u = sum(k.uplift, ps); const t2 = sum(ttOf, ps);
    const tot = o + r + u + t2;
    return (
      <tr key={key ?? label} class={cls} data-testid={cls ? undefined : 'ks-row'}>
        <td class="s">{cls ? <b>{label}</b> : <bdi>{label}</bdi>}</td>
        <td class="num">{fmtNum(o)}</td>
        {showRatio && <td class="num">{signed(r)}</td>}
        {showUplift && <td class="num">{signed(u)}</td>}
        {showTt && <td class="num" data-testid={cls ? undefined : 'ks-tt'}>{signed(t2)}</td>}
        <td class="num"><b>{fmtNum(tot)}</b></td>
        <td class="num">{o > 0 ? `${((tot / o - 1) * 100).toFixed(1)}%` : '—'}</td>
      </tr>
    );
  };
  const all = packs.map((p) => p.code);
  return (
    <details class="card ks-card" open data-testid="ka-source">
      <summary><b>{tc('ksTitle')}</b> <span class="muted small">{tc('ksSummary', { o: fmtNum(sum(k.ops, all)), a: signed(sum(k.ratio, all) + sum(k.uplift, all) + sum(ttOf, all)) })}</span></summary>
      <p class="muted small">{tc('ksHelp')}</p>
      <TableWrap class="cy-fit"><table class="cy-table">
        <thead><tr>
          <th class="s">{tc('ksPack')}</th><th class="num">{tc('ksOps')}</th>{showRatio && <th class="num">{tc('ksRatio')}</th>}
          {showUplift && <th class="num">{tc('ksUplift')}</th>}{showTt && <th class="num" data-testid="ks-tt-head">{tc('kaFromTt')}{k.ttMonths?.length ? <div class="small">{tc('ksTtAvgOf', { months: monthsLabel(k.ttMonths) })}</div> : null}</th>}<th class="num">{tc('ksTarget')}</th><th class="num">{tc('ksPct')}</th>
        </tr></thead>
        <tbody>
          {cats.map((c) => {
            const ps = packs.filter((p) => p.grp === c).map((p) => p.code);
            return [...ps.map((p) => row(p, [p])), row(`${tc('total')} ${c}`, ps, 'sub', `t:${c}`)];
          })}
          {row(tc('total'), all, 'grp', 'total')}
        </tbody>
      </table></TableWrap>
    </details>
  );
}

/**
 * Key Account MT: the TT sales added to the target, as on the Admin's calculator: the months averaged (ticked,
 * read only here) and each team member's TT average (a Head: each KAM; a KAM: each KAE), by category.
 */
export function KaTtView({ ws }: { ws: Workspace }) {
  useLang();
  const tt = ws.kaTt;
  if (!tt || !tt.months.length) return null;
  const grpOf = new Map(ws.packs.map((p) => [p.code, p.grp]));
  const cats = [...new Set(ws.packs.map((p) => p.grp))];
  const catSum = (g: Grid | undefined, c: string | null) => Object.entries(g ?? {}).reduce((a, [p, n]) => a + (c === null || (grpOf.get(p) ?? 'LRB-Others') === c ? n : 0), 0);
  const rows = ws.children.map((c) => ({ key: c.key, name: c.label, sub: c.sub, g: tt.byChild[c.key] ?? {} }));
  const all: Grid = {};
  for (const r of rows) for (const [p, n] of Object.entries(r.g)) all[p] = (all[p] ?? 0) + n;
  const period = ws.month.period;
  return (
    <section class="card cy-section" data-testid="ka-tt-view">
      <div class="cy-section-head"><h2>{tc('kaTtTitle')}</h2><span class="muted small">{tc('ksTtAvgOf', { months: monthsLabel(tt.months) })}</span></div>
      <MonthPicker period={period} months={tt.months} onChange={() => undefined} available={new Set(tt.months)} title={tc('kaTtMonths')} disabled testid="ka-tt-view-months" />
      <TableWrap class="cy-fit"><table class="ad-table cy-table" data-testid="ka-tt-view-table">
        <thead><tr><th>{ws.node.level === 'head' ? 'KAM' : 'KAE'}</th>{cats.map((c) => <th key={c} class="num">{c}</th>)}<th class="num">{tc('kaTtAvg')}</th></tr></thead>
        <tbody>{rows.map((r) => (
          <tr key={r.key}><td><bdi>{r.name}</bdi>{r.sub && r.sub !== r.name && <span class="muted small"> {r.sub}</span>}</td>
            {cats.map((c) => <td key={c} class="num">{fmtNum(Math.round(catSum(r.g, c)))}</td>)}
            <td class="num"><b>{fmtNum(Math.round(catSum(r.g, null)))}</b></td></tr>
        ))}</tbody>
        <tfoot><tr class="sub l1"><td>{tc('total')}</td>{cats.map((c) => <td key={c} class="num">{fmtNum(Math.round(catSum(all, c)))}</td>)}<td class="num">{fmtNum(Math.round(catSum(all, null)))}</td></tr></tfoot>
      </table></TableWrap>
      <p class="muted small">{tc('kaTtViewHelp')}</p>
    </section>
  );
}
