// Key Account: where the target the Admin sent comes from, by pack, for the routes under this KAM or KAE:
// the Operation target shared to them, the cases added by the Key Account ratio, and the cases added by
// the uplift (the KAE sold above their previous target).
import type { Workspace } from '../../../worker/services/distribution';
import { TableWrap } from '../../components/TableWrap';
import { fmtNum, useLang } from '../../i18n';
import { tc } from '../../cycle/i18n';

type Grid = Record<string, number>;
const sum = (g: Grid, ps: string[]) => ps.reduce((a, p) => a + (g[p] ?? 0), 0);
const signed = (n: number) => (n > 0 ? `+${fmtNum(n)}` : n < 0 ? `−${fmtNum(-n)}` : '0');

export function KaSource({ ws }: { ws: Workspace }) {
  useLang();
  const k = ws.kaParts;
  if (!k) return null;
  const has = (p: string) => (k.ops[p] ?? 0) || (k.ratio[p] ?? 0) || (k.uplift[p] ?? 0);
  const packs = ws.packs.filter((p) => has(p.code));
  const cats = [...new Set(packs.map((p) => p.grp))];
  const row = (label: string, ps: string[], cls?: string, key?: string) => {
    const o = sum(k.ops, ps); const r = sum(k.ratio, ps); const u = sum(k.uplift, ps);
    const tot = o + r + u;
    return (
      <tr key={key ?? label} class={cls} data-testid={cls ? undefined : 'ks-row'}>
        <td class="s">{cls ? <b>{label}</b> : <bdi>{label}</bdi>}</td>
        <td class="num">{fmtNum(o)}</td>
        <td class="num">{signed(r)}</td>
        <td class="num">{signed(u)}</td>
        <td class="num"><b>{fmtNum(tot)}</b></td>
        <td class="num">{o > 0 ? `${((tot / o - 1) * 100).toFixed(1)}%` : '—'}</td>
      </tr>
    );
  };
  const all = packs.map((p) => p.code);
  return (
    <details class="card ks-card" open data-testid="ka-source">
      <summary><b>{tc('ksTitle')}</b> <span class="muted small">{tc('ksSummary', { o: fmtNum(sum(k.ops, all)), a: signed(sum(k.ratio, all) + sum(k.uplift, all)) })}</span></summary>
      <p class="muted small">{tc('ksHelp')}</p>
      <TableWrap class="cy-fit"><table class="cy-table">
        <thead><tr>
          <th class="s">{tc('ksPack')}</th><th class="num">{tc('ksOps')}</th><th class="num">{tc('ksRatio')}</th>
          <th class="num">{tc('ksUplift')}</th><th class="num">{tc('ksTarget')}</th><th class="num">{tc('ksPct')}</th>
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
