// Admin › Cycle setup › MT sales by customer segment: the sales file's
// "Customer Segment" column splits the sales of the Head with the MT, MT SSV and
// MT Bulk channels (Modern Trade -> MT, Self Service -> MT SSV, Wholesale ->
// MT Bulk; Total MT = the three). Every screen and download with sales or
// targets of these channels uses it. This panel shows the rule and the latest
// month's cases per segment, to check against the sales file.
import type { OrgDto } from '../../../worker/services/cycleData';
import { api } from '../../api';
import { fmtNum, useLang } from '../../i18n';
import { segmentChannel, type Grid } from '../../cycle/compute';
import { tc } from '../../cycle/i18n';
import { loadRouteData, useAsync } from '../../cycle/load';
import { Section } from '../../cycle/ui';
import { TableWrap } from '../../components/TableWrap';

const RULES: [string, string][] = [['Modern Trade (Super / Hyper)', 'MT'], ['Self Service', 'MT SSV'], ['Wholesale', 'MT Bulk']];
const total = (g: Grid | undefined) => Object.values(g ?? {}).reduce((s, n) => s + n, 0);

export function SalesAttrForm() {
  useLang();
  const data = useAsync(async () => {
    const [org, months] = await Promise.all([
      api<OrgDto>('GET', '/api/data/ops/org'),
      api<{ months: string[] }>('GET', '/api/data/ops/sales-months'),
    ]);
    const month = [...months.months].sort().pop() ?? null;
    const sales = month ? await loadRouteData('ops', 'sales', [month]) : null;
    return { org, month, sales };
  }, []);
  if (data.error) return <Section title={tc('segTitle')}><div class="alert">{data.error}</div></Section>;
  if (!data.data) return <Section title={tc('segTitle')}><p class="muted">{tc('loading')}</p></Section>;
  const { org, month, sales } = data.data;
  const head = org.depts.find((d) => RULES.every(([, c]) => d.channels.some((x) => x.channel.trim().toLowerCase() === c.toLowerCase())));
  // The latest month: the Head's cases by channel after the split (as segmentAdjust), and the segments found.
  const byChan = new Map<string, number>();
  const found = new Map<string, number>();
  let has = false;
  if (head && month && sales) {
    const routes = new Set(org.leaves.filter((l) => l.deptId === head.id).map((l) => l.routeCode));
    const mapped = new Set(org.leaves.map((l) => l.routeCode));
    const put = (c: string, n: number) => byChan.set(c.toLowerCase(), (byChan.get(c.toLowerCase()) ?? 0) + n);
    for (const [r, g] of Object.entries(sales.data[month] ?? {})) {
      const sg = (sales.extra[month]?.[r] as { seg?: Record<string, Grid> } | null | undefined)?.seg;
      if (sg) has = true;
      const mine = routes.has(r) || (!mapped.has(r) && !!sg && Object.keys(sg).every((x) => segmentChannel(x) !== null));
      if (!mine) continue;
      if (!sg) { put('MT', total(g)); continue; }
      for (const [x, v] of Object.entries(sg)) { put(segmentChannel(x) ?? 'MT', total(v)); found.set(x, (found.get(x) ?? 0) + total(v)); }
    }
  }
  const cases = (c: string) => byChan.get(c.toLowerCase()) ?? 0;
  return (
    <Section title={tc('segTitle')}>
      <p class="muted small">{tc('segHelp')}</p>
      {!head && <div class="banner warn small">{tc('segNoHead')}</div>}
      {head && !has && <div class="banner warn small">{tc('segNoData')}</div>}
      <TableWrap><table class="ad-table cy-table" data-testid="segment-rules">
        <thead><tr><th>{tc('segSegment')}</th><th>{tc('segChannel')}</th>{has && <th class="num">{tc('segCases', { m: month ?? '' })}</th>}</tr></thead>
        <tbody>
          {RULES.map(([s, c]) => <tr key={c}><td>{s}</td><td>{head ? `${head.name} › ${c}` : c}</td>{has && <td class="num">{fmtNum(Math.round(cases(c)))}</td>}</tr>)}
          <tr class="sub l1"><td><strong>{tc('segTotal')}</strong></td><td>{tc('segTotalHelp')}</td>{has && <td class="num"><strong>{fmtNum(Math.round(RULES.reduce((s, [, c]) => s + cases(c), 0)))}</strong></td>}</tr>
        </tbody>
      </table></TableWrap>
      {has && found.size > 0 && (
        <p class="muted small" data-testid="segment-found">{tc('segFound')}{' '}
          {[...found].sort((a, b) => b[1] - a[1]).map(([x, n]) => `${x} → ${segmentChannel(x) ?? 'MT'} (${fmtNum(Math.round(n))})`).join(' · ')}
        </p>
      )}
    </Section>
  );
}
