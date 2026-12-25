// Admin › Route targets › Final target by group: the final route targets added up per commission group
// (City, CIM, Tellsell, Managers…) and pack, as the commission file's Total sheet. The mapping of routes to
// groups is uploaded (the commission file's layout) or edited here; each month keeps the copy it was
// downloaded with, so a later change of the groups leaves that month as it was.
import { useMemo, useState } from 'preact/hooks';
import type { OrgDto } from '../../../worker/services/cycleData';
import type { Workspace } from '../../../worker/auth';
import { api } from '../../api';
import { fmtNum, useLang } from '../../i18n';
import { readSheet } from '../../excel';
import { tc } from '../../cycle/i18n';
import { useAsync } from '../../cycle/load';
import { Section, writeWorkbook } from '../../cycle/ui';
import { TableWrap } from '../../components/TableWrap';
import { cleanGroups, emptyGroups, groupNames, groupOf, groupTotals, parseGroupsSheet, type RouteGroups, type TargetRow } from '../../../shared/calc/routeGroups';

type Loaded = { groups: RouteGroups | null; month: boolean; savedAt: string | null };

const sheetName = (s: string, used: Set<string>) => {
  let n = s.replace(/[\\/?*[\]:]/g, ' ').trim().slice(0, 31) || 'Sheet';
  for (let i = 2; used.has(n.toLowerCase()); i++) n = `${n.slice(0, 28)} ${i}`;
  used.add(n.toLowerCase());
  return n;
};

export function RouteGroupsSection({ ws, period, org, rows }: { ws: Workspace; period: string; org: OrgDto; rows: (string | number)[][] }) {
  useLang();
  const data = useAsync(() => api<Loaded>('GET', `/api/admin/route-groups/${ws}/${period}`), [ws, period]);
  const [draft, setDraft] = useState<RouteGroups | null>(null);
  const [edit, setEdit] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [newRoute, setNewRoute] = useState('');
  const [newType, setNewType] = useState('');
  const target: TargetRow[] = useMemo(() => rows.map((r) => ({ route: String(r[2]), ds: String(r[1]), pack: String(r[4]), cases: Number(r[5]) || 0 })), [rows]);
  if (data.error) return <Section title={tc('rgTitle')}><div class="alert">{data.error}</div></Section>;
  if (!data.data) return <Section title={tc('rgTitle')}><p class="muted">{tc('loading')}</p></Section>;
  const saved = data.data.groups ? cleanGroups(data.data.groups) : emptyGroups();
  const m = draft ?? saved;
  const dirty = draft !== null;
  const packOrder = org.packs.map((p) => p.code);
  const res = groupTotals(m, target, packOrder);
  const names = groupNames(m);
  const dsOf = new Map(target.map((r) => [r.route, r.ds]));
  const allRoutes = [...new Set([...Object.keys(m.routes), ...target.filter((r) => r.cases).map((r) => r.route)])].sort();

  const change = (f: (x: RouteGroups) => void) => { const x = structuredClone(m); f(x); setMsg(null); setDraft(x); };
  const onFile = async (f: File | null | undefined) => {
    if (!f) return;
    setMsg(null);
    try {
      const r = parseGroupsSheet(await readSheet(f));
      if (r.error) { setMsg({ ok: false, text: r.error }); return; }
      setDraft(cleanGroups(r.groups));
      setMsg({ ok: true, text: tc('rgRead', { routes: Object.keys(r.groups.routes).length, types: r.groups.types.length }) });
    } catch (e) { setMsg({ ok: false, text: (e as Error).message }); }
  };
  const put = async (path: string, groups: RouteGroups | null) => api('PUT', path, { groups: groups ? cleanGroups(groups) : null });
  const save = async () => {
    if (!draft) return;
    setBusy(true);
    try {
      await put(`/api/admin/route-groups/${ws}`, draft);
      // This month's copy follows the mapping saved here.
      if (data.data?.month) await put(`/api/admin/route-groups/${ws}/${period}`, draft);
      setDraft(null); setEdit(false); data.reload(); setMsg({ ok: true, text: tc('rgSaved') });
    } catch (e) { setMsg({ ok: false, text: (e as Error).message }); } finally { setBusy(false); }
  };
  const useCurrent = async () => {
    setBusy(true);
    try { await put(`/api/admin/route-groups/${ws}/${period}`, null); data.reload(); setMsg({ ok: true, text: tc('rgUseCurrentDone') }); }
    catch (e) { setMsg({ ok: false, text: (e as Error).message }); } finally { setBusy(false); }
  };
  const download = async () => {
    setBusy(true);
    try {
      // The month keeps the mapping it was downloaded with.
      if (!data.data?.month && !dirty) await put(`/api/admin/route-groups/${ws}/${period}`, m);
      const used = new Set<string>();
      const head = ['PROPOSED ICM USER GROUP', 'Sales Target Category', 'SumCases'];
      const detail = target.filter((r) => r.cases).map((r) => [
        r.ds, r.route, ...m.types.map((t) => groupOf(m, r.route, t, r.pack) ?? ''), r.pack, Math.round(r.cases), m.format?.[r.route] ?? '',
      ]);
      await writeWorkbook(`final_target_by_group_${ws}_${period}.xlsx`, [
        { name: sheetName('Total', used), columns: head, rows: res.total.map((x) => [x.group, x.pack, Math.round(x.cases)]) },
        ...m.types.filter((t) => res.total.some((x) => x.type === t)).map((t) => ({ name: sheetName(t, used), columns: head, rows: res.total.filter((x) => x.type === t).map((x) => [x.group, x.pack, Math.round(x.cases)]) })),
        { name: sheetName('SalesTarget_Routes', used), columns: ['Delivery System', 'Route Code', ...m.types, 'Sales Target Category', 'Cases', 'Format'], rows: detail },
      ]);
      if (!data.data?.month && !dirty) data.reload();
    } catch (e) { setMsg({ ok: false, text: (e as Error).message }); } finally { setBusy(false); }
  };

  // Each group's total cases, by type.
  const groupSum = new Map<string, number>();
  for (const x of res.total) groupSum.set(`${x.type}\u0000${x.group}`, (groupSum.get(`${x.type}\u0000${x.group}`) ?? 0) + x.cases);
  const hasMap = m.types.length > 0 && Object.keys(m.routes).length > 0;
  return (
    <Section title={tc('rgTitle')} right={
      <div class="toolbar">
        <button type="button" class="btn primary" data-testid="rg-download" disabled={busy || !hasMap || dirty} title={dirty ? tc('rgSaveFirst') : ''} onClick={() => void download()}>{tc('rgDownload')}</button>
      </div>
    }>
      <p class="muted small">{tc('rgHelp')}</p>
      <div class="toolbar small">
        <label>{tc('rgUpload')} <input type="file" accept=".xlsx" data-testid="rg-file" onChange={(e) => { const el = e.currentTarget; void onFile(el.files?.[0]).finally(() => { el.value = ''; }); }} /></label>
        <button type="button" class="btn small" data-testid="rg-edit" onClick={() => setEdit(!edit)}>{edit ? tc('rgHideEdit') : tc('rgEdit')}</button>
        {dirty && <button type="button" class="btn primary small" data-testid="rg-save" disabled={busy} onClick={() => void save()}>{tc('save')}</button>}
        {dirty && <button type="button" class="btn small" disabled={busy} onClick={() => { setDraft(null); setMsg(null); }}>{tc('cancel')}</button>}
      </div>
      {data.data.month && !dirty && (
        <div class="banner info small" data-testid="rg-month-copy">
          {tc('rgMonthCopy', { at: (data.data.savedAt ?? '').slice(0, 10) })}{' '}
          <button type="button" class="btn small" disabled={busy} onClick={() => void useCurrent()}>{tc('rgUseCurrent')}</button>
        </div>
      )}
      {dirty && <div class="banner warn small">{tc('rgUnsaved')}</div>}
      {msg && <div class={`banner small ${msg.ok ? 'ok' : 'warn'}`} role="status">{msg.text}</div>}
      {!hasMap && <div class="banner warn small" data-testid="rg-empty">{tc('rgNone')}</div>}
      {hasMap && res.noGroup.length > 0 && <div class="banner warn small" data-testid="rg-no-group">{tc('rgNoGroup', { n: res.noGroup.length, list: res.noGroup.slice(0, 20).join(', ') })}</div>}
      {hasMap && res.noTarget.length > 0 && <div class="banner info small" data-testid="rg-no-target">{tc('rgNoTarget', { n: res.noTarget.length, list: res.noTarget.slice(0, 20).join(', ') })}</div>}
      {hasMap && (
        <TableWrap><table class="ad-table cy-table" data-testid="rg-summary">
          <thead><tr><th>{tc('rgType')}</th><th>{tc('rgGroup')}</th><th class="num">{tc('rgRoutes')}</th><th class="num">{tc('rgCases')}</th></tr></thead>
          <tbody>{m.types.flatMap((t) => (names[t] ?? []).filter((g) => groupSum.has(`${t}\u0000${g}`)).map((g, i) => (
            <tr key={`${t}|${g}`} class={i === 0 ? 'sub l1' : ''}>
              <td>{i === 0 ? t : ''}</td><td>{g}</td>
              <td class="num">{Object.values(m.routes).filter((x) => x[t] === g).length}</td>
              <td class="num">{fmtNum(Math.round(groupSum.get(`${t}\u0000${g}`) ?? 0))}</td>
            </tr>
          )))}</tbody>
        </table></TableWrap>
      )}
      {edit && (
        <>
          <h3>{tc('rgEditTitle')}</h3>
          <p class="muted small">{tc('rgEditHelp')}</p>
          {m.types.map((t) => <datalist key={t} id={`rg-dl-${t}`}>{(names[t] ?? []).map((g) => <option key={g} value={g} />)}</datalist>)}
          <div class="toolbar small">
            <input type="text" data-testid="rg-new-type" placeholder={tc('rgNewType')} aria-label={tc('rgNewType')} value={newType} onInput={(e) => setNewType(e.currentTarget.value)} />
            <button type="button" class="btn small" data-testid="rg-add-type" disabled={!newType.trim() || m.types.includes(newType.trim())} onClick={() => { change((x) => { x.types.push(newType.trim()); }); setNewType(''); }}>{tc('rgAddType')}</button>
            <input type="text" data-testid="rg-new-route" placeholder={tc('rgNewRoute')} aria-label={tc('rgNewRoute')} value={newRoute} onInput={(e) => setNewRoute(e.currentTarget.value)} />
            <button type="button" class="btn small" data-testid="rg-add-route" disabled={!newRoute.trim() || !!m.routes[newRoute.trim()]} onClick={() => { change((x) => { x.routes[newRoute.trim()] = {}; }); setNewRoute(''); }}>{tc('rgAddRoute')}</button>
          </div>
          <TableWrap class="cy-tall"><table class="ad-table cy-table" data-testid="rg-edit-table">
            <thead><tr>
              <th>{tc('rgRoute')}</th><th>{tc('rgDs')}</th>
              {m.types.map((t, i) => (
                <th key={t}>
                  <input type="text" aria-label={`${tc('rgType')} ${t}`} value={t} style={{ width: '9em' }}
                    onChange={(e) => { const nt = e.currentTarget.value.trim(); if (!nt || nt === t || m.types.includes(nt)) return; change((x) => {
                      x.types[i] = nt;
                      for (const r of Object.values(x.routes)) if (t in r) { r[nt] = r[t]!; delete r[t]; }
                      for (const r of Object.values(x.exclude ?? {})) if (t in r) { r[nt] = r[t]!; delete r[t]; }
                    }); }} />
                  <button type="button" class="btn small" style={{ color: '#b42318', background: '#fff', marginInlineStart: '4px' }} title={tc('rgDeleteType')} aria-label={`${tc('rgDeleteType')} ${t}`} onClick={() => change((x) => { x.types = x.types.filter((y) => y !== t); for (const r of Object.values(x.routes)) delete r[t]; })}>×</button>
                </th>
              ))}
              <th />
            </tr></thead>
            <tbody>{allRoutes.map((r) => (
              <tr key={r} class={m.routes[r] ? '' : 'warn-row'}>
                <td><bdi>{r}</bdi></td><td class="small">{dsOf.get(r) ?? '—'}</td>
                {m.types.map((t) => {
                  const ex = m.exclude?.[r]?.[t];
                  return (
                    <td key={t}>
                      <input type="text" list={`rg-dl-${t}`} aria-label={`${r} ${t}`} data-testid={`rg-cell-${r}-${t}`} value={m.routes[r]?.[t] ?? ''} style={{ width: '11em' }}
                        onChange={(e) => { const v = e.currentTarget.value.trim(); change((x) => { const o = (x.routes[r] ??= {}); if (v) o[t] = v; else delete o[t]; }); }} />
                      {ex?.length ? <div class="small muted" title={ex.join(', ')}>{tc('rgLeavesOut', { n: ex.length })}</div> : null}
                    </td>
                  );
                })}
                <td>{m.routes[r] && <button type="button" class="btn small" data-testid={`rg-del-${r}`} title={tc('rgDeleteRoute')} onClick={() => change((x) => { delete x.routes[r]; if (x.exclude) delete x.exclude[r]; })}>{tc('segRemove')}</button>}</td>
              </tr>
            ))}</tbody>
          </table></TableWrap>
        </>
      )}
    </Section>
  );
}
