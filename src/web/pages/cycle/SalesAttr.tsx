// Admin › Cycle setup › MT sales by customer segment: the sales file's
// "Customer Segment" column splits the sales of the Head with the MT, MT SSV and
// MT Bulk channels (Modern Trade -> MT, Self Service -> MT SSV, Wholesale ->
// MT Bulk; Total MT = the three). Every screen and download with sales or
// targets of these channels uses it. This panel shows the rule and the latest
// month's cases per segment, to check against the sales file. The Admin can
// choose the channel of each segment found in the file (merge segments into one
// channel, or leave one out of MT); the choice is saved for every screen.
import { useState } from 'preact/hooks';
import type { OrgDto } from '../../../worker/services/cycleData';
import { api } from '../../api';
import { fmtNum, useLang } from '../../i18n';
import { segmentChannel, type Grid } from '../../cycle/compute';
import { tc } from '../../cycle/i18n';
import { loadRouteData, useAsync } from '../../cycle/load';
import { Section } from '../../cycle/ui';
import { TableWrap } from '../../components/TableWrap';

const ROLES = ['MT', 'MT SSV', 'MT Bulk'] as const;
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
  // The Admin's choices, not saved yet: segment -> 'MT' | 'MT SSV' | 'MT Bulk' | 'none'.
  const [draft, setDraft] = useState<Record<string, string> | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [newName, setNewName] = useState('');
  const [newRole, setNewRole] = useState<string>('MT');
  if (data.error) return <Section title={tc('segTitle')}><div class="alert">{data.error}</div></Section>;
  if (!data.data) return <Section title={tc('segTitle')}><p class="muted">{tc('loading')}</p></Section>;
  const { org, month, sales } = data.data;
  const saved = org.segMap ?? {};
  const map = draft ?? saved;
  const view = { segMap: map };
  const head = org.depts.find((d) => ROLES.every((c) => d.channels.some((x) => x.channel.trim().toLowerCase() === c.toLowerCase())));
  // The latest month: every segment of the file with its cases, and the Head's cases by channel after the split (as segmentAdjust).
  const byChan = new Map<string, number>();
  const found = new Map<string, number>();
  // Of each segment, the cases that count in MT: the MT Head's routes, and routes in no hierarchy with only MT segments.
  const inMt = new Map<string, number>();
  let has = false;
  if (month && sales) {
    const routes = head ? new Set(org.leaves.filter((l) => l.deptId === head.id).map((l) => l.routeCode)) : new Set<string>();
    const mapped = new Set(org.leaves.map((l) => l.routeCode));
    const put = (c: string, n: number) => byChan.set(c.toLowerCase(), (byChan.get(c.toLowerCase()) ?? 0) + n);
    for (const [r, g] of Object.entries(sales.data[month] ?? {})) {
      const sg = (sales.extra[month]?.[r] as { seg?: Record<string, Grid> } | null | undefined)?.seg;
      if (sg) { has = true; for (const [x, v] of Object.entries(sg)) found.set(x, (found.get(x) ?? 0) + total(v)); }
      if (!head) continue;
      const mine = routes.has(r) || (!mapped.has(r) && !!sg && Object.keys(sg).every((x) => segmentChannel(x, view) !== null));
      if (!mine) continue;
      if (!sg) { put('MT', total(g)); continue; }
      for (const [x, v] of Object.entries(sg)) { put(segmentChannel(x, view) ?? 'MT', total(v)); inMt.set(x, (inMt.get(x) ?? 0) + total(v)); }
    }
  }
  for (const k of Object.keys(map)) if (![...found.keys()].some((x) => x.trim().toLowerCase() === k.trim().toLowerCase())) found.set(k, 0);
  const segs = [...found].sort((a, b) => b[1] - a[1]);
  const roleOf = (x: string) => segmentChannel(x, view) ?? 'none';
  const setRole = (x: string, v: string) => { setMsg(null); setDraft({ ...map, [x]: v }); };
  // A rule the Admin set for this segment (else it follows the rule by name).
  const ruleKey = (x: string) => Object.keys(map).find((k) => k.trim().toLowerCase() === x.trim().toLowerCase());
  const removeRule = (x: string) => { const k = ruleKey(x); if (!k) return; const next = { ...map }; delete next[k]; setMsg(null); setDraft(next); };
  const addRule = () => {
    const name = newName.trim();
    if (!name) return;
    const k = ruleKey(name);
    const next = { ...map }; if (k) delete next[k];
    setMsg(null); setDraft({ ...next, [name]: newRole }); setNewName('');
  };
  const dirty = draft !== null && JSON.stringify(draft) !== JSON.stringify(saved);
  const cases = (c: string) => byChan.get(c.toLowerCase()) ?? 0;
  const save = async (next: Record<string, string>) => {
    setBusy(true); setMsg(null);
    try {
      const r = await api<{ segMap: Record<string, string> }>('PUT', '/api/admin/seg-map', { map: next });
      org.segMap = r.segMap; setDraft(null); setMsg({ ok: true, text: tc('segSaved') });
    } catch (e) { setMsg({ ok: false, text: (e as Error).message }); } finally { setBusy(false); }
  };
  return (
    <Section title={tc('segTitle')}>
      <p class="muted small">{tc('segHelp')}</p>
      <p class="muted small">{tc('segEditHelp')}</p>
      {!head && <div class="banner warn small">{tc('segNoHead')}</div>}
      {!has && <div class="banner warn small">{tc('segNoData')}</div>}
      {(
        <TableWrap><table class="ad-table cy-table" data-testid="segment-map">
          <thead><tr><th>{tc('segFileSegment')}</th>{has && <th class="num">{tc('segCasesAll', { m: month ?? '' })}</th>}{has && head && <th class="num">{tc('segInMt')}</th>}<th>{tc('segCountsIn')}</th><th /></tr></thead>
          <tbody>{segs.map(([x, n]) => (
            <tr key={x}>
              <td>{x}</td>{has && <td class="num">{fmtNum(Math.round(n))}</td>}{has && head && <td class="num" data-testid={`seg-inmt-${x}`}>{fmtNum(Math.round(inMt.get(x) ?? 0))}</td>}
              <td>
                <select data-testid={`seg-role-${x}`} aria-label={x} value={roleOf(x)} onChange={(e) => setRole(x, e.currentTarget.value)}>
                  {ROLES.map((c) => <option key={c} value={c}>{head ? `${head.name} › ${c}` : c}</option>)}
                  <option value="none">{tc('segNotMt')}</option>
                </select>
              </td>
              <td>{ruleKey(x) && <button type="button" class="btn small" data-testid={`seg-remove-${x}`} title={tc('segRemoveHelp')} onClick={() => removeRule(x)}>{tc('segRemove')}</button>}</td>
            </tr>
          ))}</tbody>
          <tfoot><tr>
            <td colSpan={1 + (has ? 1 : 0) + (has && head ? 1 : 0)}>
              <input type="text" data-testid="seg-new-name" placeholder={tc('segNewName')} aria-label={tc('segNewName')} value={newName} maxLength={100}
                onInput={(e) => setNewName(e.currentTarget.value)} onKeyDown={(e) => { if (e.key === 'Enter') addRule(); }} />
            </td>
            <td>
              <select data-testid="seg-new-role" aria-label={tc('segCountsIn')} value={newRole} onChange={(e) => setNewRole(e.currentTarget.value)}>
                {ROLES.map((c) => <option key={c} value={c}>{head ? `${head.name} › ${c}` : c}</option>)}
                <option value="none">{tc('segNotMt')}</option>
              </select>
            </td>
            <td><button type="button" class="btn small" data-testid="seg-add" disabled={!newName.trim()} onClick={addRule}>{tc('segAdd')}</button></td>
          </tr></tfoot>
        </table></TableWrap>
      )}
      <div class="toolbar">
        <button type="button" class="btn primary" data-testid="seg-save" disabled={busy || !dirty} onClick={() => void save(map)}>{tc('save')}</button>
        {dirty && <button type="button" class="btn" disabled={busy} onClick={() => { setDraft(null); setMsg(null); }}>{tc('cancel')}</button>}
        {Object.keys(saved).length > 0 && <button type="button" class="btn" data-testid="seg-default" disabled={busy} onClick={() => void save({})}>{tc('segDefault')}</button>}
        {msg && <span class={`small ${msg.ok ? 'ok-text' : 'bad-text'}`} role="status">{msg.text}</span>}
      </div>
      {head && (
        <TableWrap><table class="ad-table cy-table" data-testid="segment-rules">
          <thead><tr><th>{tc('segChannel')}</th><th>{tc('segSegment')}</th>{has && <th class="num">{tc('segCases', { m: month ?? '' })}</th>}</tr></thead>
          <tbody>
            {ROLES.map((c) => <tr key={c}><td>{`${head.name} › ${c}`}</td><td>{segs.filter(([x]) => roleOf(x) === c).map(([x]) => x).join(' + ') || '—'}</td>{has && <td class="num">{fmtNum(Math.round(cases(c)))}</td>}</tr>)}
            <tr class="sub l1"><td><strong>{tc('segTotal')}</strong></td><td>{tc('segTotalHelp')}</td>{has && <td class="num"><strong>{fmtNum(Math.round(ROLES.reduce((s, c) => s + cases(c), 0)))}</strong></td>}</tr>
          </tbody>
        </table></TableWrap>
      )}
    </Section>
  );
}
