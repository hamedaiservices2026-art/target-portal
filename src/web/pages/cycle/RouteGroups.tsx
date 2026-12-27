// Admin › Route targets › Final target by group: the final route targets added up per commission group
// (City, CIM, Tellsell, Managers…) and pack, as the commission file's Total sheet. The mapping of routes to
// groups is uploaded (the commission file's layout) or edited here; each month keeps the copy it was
// downloaded with, so a later change of the groups leaves that month as it was.
import { useMemo, useState } from 'preact/hooks';
import type { OrgDto } from '../../../worker/services/cycleData';
import type { Workspace } from '../../../worker/auth';
import { api } from '../../api';
import { fmtNum, useLang } from '../../i18n';
import { readSheets } from '../../excel';
import { tc } from '../../cycle/i18n';
import { useAsync } from '../../cycle/load';
import { Section, writeWorkbook } from '../../cycle/ui';
import { TableWrap } from '../../components/TableWrap';
import { applyHeaders, cleanGroups, deleteRoute, parseHeadersBook, emptyGroups, groupNames, groupOf, groupTotals, parseGroupsBook, renameRoute, type RouteGroups, type TargetRow } from '../../../shared/calc/routeGroups';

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
  const [view, setView] = useState<'group' | 'route'>('group');
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [bulkType, setBulkType] = useState('');
  const [bulkGroup, setBulkGroup] = useState('');
  const [find, setFind] = useState('');
  const [pinned, setPinned] = useState<string[]>([]);
  const [focus, setFocus] = useState('');
  // What was just saved, until the page reads it back (an upload right after Save then builds on it).
  const [justSaved, setJustSaved] = useState<{ g: RouteGroups; from: unknown } | null>(null);
  const target: TargetRow[] = useMemo(() => rows.map((r) => ({ route: String(r[2]), ds: String(r[1]), pack: String(r[4]), cases: Number(r[5]) || 0 })), [rows]);
  if (data.error) return <Section title={tc('rgTitle')}><div class="alert">{data.error}</div></Section>;
  if (!data.data) return <Section title={tc('rgTitle')}><p class="muted">{tc('loading')}</p></Section>;
  const saved = justSaved && justSaved.from === data.data ? justSaved.g : data.data.groups ? cleanGroups(data.data.groups) : emptyGroups();
  const m = draft ?? saved;
  const dirty = draft !== null;
  const packOrder = org.packs.map((p) => p.code);
  const res = groupTotals(m, target, packOrder);
  const names = groupNames(m);
  const dsOf = new Map(target.map((r) => [r.route, r.ds]));
  for (const [r, d] of Object.entries(m.ds ?? {})) dsOf.set(r, d);
  const allRoutes = [...new Set([...Object.keys(m.routes), ...target.filter((r) => r.cases).map((r) => r.route)])].sort();

  const change = (f: (x: RouteGroups) => void) => { const x = structuredClone(m); f(x); setMsg(null); setDraft(x); };
  const onFile = async (f: File | null | undefined) => {
    if (!f) return;
    setMsg(null);
    try {
      const sheets = await readSheets(f);
      const r = parseGroupsBook(sheets);
      const h = parseHeadersBook(sheets);
      if (r.error) {
        // A headers list only (headers in a row, their groups under them): the routes keep their groups.
        if (!h) { setMsg({ ok: false, text: r.error }); return; }
        const x = cleanGroups(applyHeaders(m, h));
        setDraft(x);
        setMsg({ ok: true, text: tc('rgHeadersRead', { types: h.types.length, groups: Object.values(h.lists).reduce((a, l) => a + l.length, 0), list: h.types.join(', ') }) });
        return;
      }
      // The file replaces the routes' groups (a portal's own, e.g. ABP's cities); its columns go under the
      // headers list (the file's own, else the one kept here).
      const keep = m.lists && Object.keys(m.lists).length ? { types: m.types, lists: m.lists } : null;
      const hl = h ?? keep;
      const x = cleanGroups(hl ? applyHeaders(r.groups, hl) : r.groups);
      setDraft(x);
      setMsg({ ok: true, text: tc('rgRead', { routes: Object.keys(x.routes).length, types: x.types.length, sheet: r.sheet, list: x.types.join(', ') }) });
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
      setJustSaved({ g: cleanGroups(draft), from: data.data }); setDraft(null); setEdit(false); data.reload(); setMsg({ ok: true, text: tc('rgSaved') });
    } catch (e) { setMsg({ ok: false, text: (e as Error).message }); } finally { setBusy(false); }
  };
  const useCurrent = async () => {
    setBusy(true);
    try { await put(`/api/admin/route-groups/${ws}/${period}`, null); data.reload(); setMsg({ ok: true, text: tc('rgUseCurrentDone') }); }
    catch (e) { setMsg({ ok: false, text: (e as Error).message }); } finally { setBusy(false); }
  };
  // The upload's layout, filled with this month's routes and the current groups (one row per route).
  const downloadTemplate = async () => {
    const types = m.types.length ? m.types : ['City', 'Tellsell'];
    const dsBy = new Map(target.map((r) => [r.route, r.ds]));
    const all = [...new Set([...target.map((r) => r.route), ...Object.keys(m.routes)])].sort();
    await writeWorkbook(`groups_template_${ws}.xlsx`, [{
      name: 'SalesTarget_Groups',
      columns: ['Delivery System', 'Route Code', 'Format', ...types],
      rows: all.map((r) => [m.ds?.[r] ?? dsBy.get(r) ?? '', r, m.format?.[r] ?? '', ...types.map((t) => m.routes[r]?.[t] ?? '')]),
    }, headersSheet()]);
  };
  // The headers list as the commission file lays it out: the headers in a row, each one's groups under it.
  const headersSheet = () => {
    const cols = m.types.length ? m.types : ['City', 'Tellsell'];
    const depth = Math.max(0, ...cols.map((t) => (names[t] ?? []).length));
    return { name: 'Headers', columns: cols, rows: Array.from({ length: depth }, (_, i) => cols.map((t) => names[t]?.[i] ?? '')) };
  };
  const download = async () => {
    setBusy(true);
    try {
      // The month keeps the mapping it was downloaded with.
      if (!data.data?.month && !dirty) await put(`/api/admin/route-groups/${ws}/${period}`, m);
      const used = new Set<string>();
      const head = ['PROPOSED ICM USER GROUP', 'Sales Target Category', 'SumCases'];
      const detail = target.filter((r) => r.cases).map((r) => [
        m.ds?.[r.route] ?? r.ds, r.route, ...m.types.map((t) => groupOf(m, r.route, t, r.pack) ?? ''), r.pack, Math.round(r.cases), m.format?.[r.route] ?? '',
      ]);
      await writeWorkbook(`final_target_by_group_${ws}_${period}.xlsx`, [
        { name: sheetName('Total', used), columns: head, rows: res.total.map((x) => [x.group, x.pack, Math.round(x.cases)]) },
        ...m.types.filter((t) => res.total.some((x) => x.type === t)).map((t) => ({ name: sheetName(t, used), columns: head, rows: res.total.filter((x) => x.type === t).map((x) => [x.group, x.pack, Math.round(x.cases)]) })),
        { name: sheetName(m.sheet || 'SalesTarget_Routes', used), columns: ['Delivery System', 'Route Code', ...m.types, 'Sales Target Category', 'Cases', 'Format'], rows: detail },
        { ...headersSheet(), name: sheetName('Headers', used) },
      ]);
      if (!data.data?.month && !dirty) data.reload();
    } catch (e) { setMsg({ ok: false, text: (e as Error).message }); } finally { setBusy(false); }
  };

  // Each group's total cases, by type.
  const groupSum = new Map<string, number>();
  for (const x of res.total) groupSum.set(`${x.type}\u0000${x.group}`, (groupSum.get(`${x.type}\u0000${x.group}`) ?? 0) + x.cases);
  const hasMap = m.types.length > 0 && Object.keys(m.routes).length > 0;
  // Routes with a target and no group (new this month); a route stays listed while its groups are being picked.
  // Headers no route is in yet (a header just added or uploaded): their routes and groups are still to assign.
  const emptyHeaders = Object.keys(m.routes).length ? m.types.filter((t) => !Object.values(m.routes).some((o) => o[t])) : [];
  const newRoutes = [...new Set([...(dirty ? pinned : []), ...res.noGroup])].filter((r) => allRoutes.includes(r)).sort();
  return (
    <Section title={tc('rgTitle')} right={
      <div class="toolbar">
        <button type="button" class="btn primary" data-testid="rg-download" disabled={busy || !hasMap} title={dirty ? tc('rgDlDraft') : ''} onClick={() => void download()}>{tc('rgDownload')}</button>
      </div>
    }>
      <p class="muted small">{tc('rgHelp')}</p>
      <details class="banner info small" open={!hasMap} data-testid="rg-how">
        <summary><b>{tc('rgHowTitle')}</b></summary>
        <ol style={{ margin: '6px 0 0', paddingInlineStart: '1.4em' }}>
          <li>{tc('rgHow1')} {tc('rgHow1b')}</li><li>{tc('rgHow2')}</li><li>{tc('rgHow3')}</li><li>{tc('rgHow4')}</li><li>{tc('rgHow5')}</li>
        </ol>
      </details>
      <div class="toolbar small">
        <label>{tc('rgUpload')} <input type="file" accept=".xlsx" data-testid="rg-file" onChange={(e) => { const el = e.currentTarget; void onFile(el.files?.[0]).finally(() => { el.value = ''; }); }} /></label>
        <button type="button" class="btn small" data-testid="rg-template" title={tc('rgTemplateHelp')} onClick={() => void downloadTemplate()}>⬇ {tc('rgTemplate')}</button>
        <button type="button" class="btn small primary" data-testid="rg-download-2" disabled={busy || !hasMap} onClick={() => void download()}>⬇ {tc('rgDownload')} ({period})</button>
        {!hasMap && <span class="muted">{tc('rgDlNeedFile')}</span>}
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
      {emptyHeaders.length > 0 && (
        <div class="banner warn small" data-testid="rg-new-headers">
          <b>{tc('rgEmptyHeaders', { n: emptyHeaders.length })}</b> {tc('rgEmptyHeadersHelp')}{' '}
          {emptyHeaders.map((t) => (
            <button key={t} type="button" class="btn small" style={{ margin: '2px' }} data-testid={`rg-go-${t}`}
              onClick={() => { setEdit(true); setView('group'); setFocus(t); }}>{tc('rgAssignHeader', { type: t })}</button>
          ))}
        </div>
      )}
      {m.types.length > 0 && newRoutes.length > 0 && (
        <div class="banner warn small" data-testid="rg-no-group">
          <b>{tc('rgNewRoutes', { n: newRoutes.length })}</b> {tc('rgNewRoutesHelp')}
          <TableWrap><table class="ad-table cy-table" data-testid="rg-new-routes" style={{ marginTop: '6px' }}>
            <thead><tr><th>{tc('rgRoute')}</th><th>{tc('rgDs')}</th><th class="num">{tc('rgCases')}</th>{m.types.map((t) => <th key={t}>{t}</th>)}</tr></thead>
            <tbody>{newRoutes.map((r) => (
              <tr key={r}>
                <td><bdi>{r}</bdi></td><td class="small">{dsOf.get(r) ?? ''}</td>
                <td class="num">{fmtNum(Math.round(target.filter((x) => x.route === r).reduce((a, x) => a + x.cases, 0)))}</td>
                {m.types.map((t) => (
                  <td key={t}><GroupCell value={m.routes[r]?.[t] ?? ''} options={names[t] ?? []} label={`${r} ${t}`} testid={`rg-new-${r}-${t}`}
                    onSet={(v) => { if (!pinned.includes(r)) setPinned([...pinned, r]); change((x) => { const o = (x.routes[r] ??= {}); if (v) o[t] = v; else delete o[t]; }); }} /></td>
                ))}
              </tr>
            ))}</tbody>
          </table></TableWrap>
        </div>
      )}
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
        <div class="toolbar small" role="tablist">
          <button type="button" role="tab" aria-selected={view === 'group'} class={`btn small${view === 'group' ? ' primary' : ''}`} data-testid="rg-view-group" onClick={() => setView('group')}>{tc('rgViewGroup')}</button>
          <button type="button" role="tab" aria-selected={view === 'route'} class={`btn small${view === 'route' ? ' primary' : ''}`} data-testid="rg-view-route" onClick={() => setView('route')}>{tc('rgViewRoute')}</button>
        </div>
      )}
      {edit && view === 'group' && <ByGroupEditor key={focus} focus={focus} m={m} routes={allRoutes} dsOf={dsOf} change={change} />}
      {edit && view === 'route' && (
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
          {(() => {
            const bt = m.types.includes(bulkType) ? bulkType : (m.types[0] ?? '');
            const shown = allRoutes.filter((r) => !find.trim() || `${r} ${dsOf.get(r) ?? ''} ${Object.values(m.routes[r] ?? {}).join(' ')}`.toLowerCase().includes(find.trim().toLowerCase()));
            const picked = [...sel].filter((r) => allRoutes.includes(r));
            return (
              <>
                <div class="toolbar small" data-testid="rg-bulk">
                  <input type="search" placeholder={tc('rgSearch')} aria-label={tc('rgSearch')} data-testid="rg-route-search" value={find} onInput={(e) => setFind(e.currentTarget.value)} />
                  <b>{tc('rgSelected', { n: picked.length })}</b>
                  <label>{tc('rgType')} <select data-testid="rg-bulk-type" value={bt} onChange={(e) => setBulkType(e.currentTarget.value)}>{m.types.map((t) => <option key={t} value={t}>{t}</option>)}</select></label>
                  <input type="text" list={`rg-dl-${bt}`} placeholder={tc('rgGroup')} aria-label={tc('rgGroup')} data-testid="rg-bulk-group" value={bulkGroup} onInput={(e) => setBulkGroup(e.currentTarget.value)} style={{ width: '11em' }} />
                  <button type="button" class="btn small primary" data-testid="rg-bulk-set" disabled={!picked.length || !bt || !bulkGroup.trim()} onClick={() => change((x) => { for (const r of picked) (x.routes[r] ??= {})[bt] = bulkGroup.trim(); })}>{tc('rgBulkSet')}</button>
                  <button type="button" class="btn small" data-testid="rg-bulk-clear" disabled={!picked.length || !bt} onClick={() => change((x) => { for (const r of picked) if (x.routes[r]) delete x.routes[r][bt]; })}>{tc('rgBulkNone')}</button>
                  <button type="button" class="btn small" style={{ color: '#b42318' }} data-testid="rg-bulk-delete" disabled={!picked.some((r) => m.routes[r])} onClick={() => { change((x) => { let y = x; for (const r of picked) y = deleteRoute(y, r); Object.assign(x, y); }); setSel(new Set()); }}>🗑 {tc('rgBulkDelete')}</button>
                </div>
          <TableWrap class="cy-tall"><table class="ad-table cy-table" data-testid="rg-edit-table">
            <thead><tr>
              <th><input type="checkbox" aria-label={tc('rgSelectAll')} data-testid="rg-sel-all" checked={shown.length > 0 && shown.every((r) => sel.has(r))}
                onChange={(e) => { const on = e.currentTarget.checked; const n = new Set(sel); for (const r of shown) { if (on) n.add(r); else n.delete(r); } setSel(n); }} /></th>
              <th /><th>{tc('rgRoute')}</th><th>{tc('rgDs')}</th><th>{tc('rgFormat')}</th>
              {m.types.map((t, i) => (
                <th key={t}>
                  <input type="text" aria-label={`${tc('rgType')} ${t}`} value={t} style={{ width: '9em' }}
                    onChange={(e) => { const nt = e.currentTarget.value.trim(); if (!nt || nt === t || m.types.includes(nt)) return; change((x) => {
                      x.types[i] = nt;
                      for (const r of Object.values(x.routes)) if (t in r) { r[nt] = r[t]!; delete r[t]; }
                      for (const r of Object.values(x.exclude ?? {})) if (t in r) { r[nt] = r[t]!; delete r[t]; }
                      if (x.lists && t in x.lists) { x.lists[nt] = x.lists[t]!; delete x.lists[t]; }
                    }); }} />
                  <button type="button" class="btn small" style={{ color: '#b42318', background: '#fff', marginInlineStart: '4px' }} title={tc('rgDeleteType')} aria-label={`${tc('rgDeleteType')} ${t}`} onClick={() => change((x) => { x.types = x.types.filter((y) => y !== t); for (const r of Object.values(x.routes)) delete r[t]; if (x.lists) delete x.lists[t]; })}>×</button>
                </th>
              ))}
              <th />
            </tr></thead>
            <tbody>{shown.map((r) => (
              <tr key={r} class={m.routes[r] ? '' : 'warn-row'}>
                <td><input type="checkbox" aria-label={`${tc('rgSelect')} ${r}`} data-testid={`rg-sel-${r}`} checked={sel.has(r)} onChange={(e) => { const n = new Set(sel); if (e.currentTarget.checked) n.add(r); else n.delete(r); setSel(n); }} /></td>
                <td><button type="button" class="btn small" style={{ color: '#b42318' }} data-testid={`rg-del-${r}`} title={tc('rgDeleteRoute')} aria-label={`${tc('rgDeleteRoute')} ${r}`} disabled={!m.routes[r]} onClick={() => change((x) => { Object.assign(x, deleteRoute(x, r)); })}>🗑</button></td>
                <td><input type="text" aria-label={`${tc('rgRoute')} ${r}`} data-testid={`rg-route-${r}`} value={r} style={{ width: '7em' }}
                  onChange={(e) => { const v = e.currentTarget.value.trim(); if (!v || v === r) return; if (m.routes[v]) { e.currentTarget.value = r; return; } change((x) => { if (!x.routes[r]) x.routes[r] = {}; Object.assign(x, renameRoute(x, r, v)); }); }} /></td>
                <td><input type="text" aria-label={`${tc('rgDs')} ${r}`} value={m.ds?.[r] ?? dsOf.get(r) ?? ''} style={{ width: '9em' }}
                  onChange={(e) => { const v = e.currentTarget.value.trim(); change((x) => { x.routes[r] ??= {}; x.ds ??= {}; if (v) x.ds[r] = v; else delete x.ds[r]; }); }} /></td>
                <td><input type="text" aria-label={`${tc('rgFormat')} ${r}`} value={m.format?.[r] ?? ''} style={{ width: '7em' }}
                  onChange={(e) => { const v = e.currentTarget.value.trim(); change((x) => { x.routes[r] ??= {}; x.format ??= {}; if (v) x.format[r] = v; else delete x.format[r]; }); }} /></td>
                {m.types.map((t) => {
                  const ex = m.exclude?.[r]?.[t];
                  return (
                    <td key={t}>
                      <GroupCell value={m.routes[r]?.[t] ?? ''} options={names[t] ?? []} label={`${r} ${t}`} testid={`rg-cell-${r}-${t}`}
                        onSet={(v) => change((x) => { const o = (x.routes[r] ??= {}); if (v) o[t] = v; else delete o[t]; })} />
                      {ex?.length ? <div class="small muted" title={ex.join(', ')}>{tc('rgLeavesOut', { n: ex.length })}</div> : null}
                    </td>
                  );
                })}
                <td />
              </tr>
            ))}</tbody>
          </table></TableWrap>
              </>
            );
          })()}
        </>
      )}
    </Section>
  );
}

/** A route's group of one type: pick an existing group, none, or type a new one. */
function GroupCell({ value, options, label, testid, onSet }: { value: string; options: string[]; label: string; testid: string; onSet: (v: string) => void }) {
  const [typing, setTyping] = useState(false);
  const opts = value && !options.includes(value) ? [value, ...options] : options;
  if (typing) {
    return <input type="text" autoFocus aria-label={label} data-testid={`${testid}-new`} placeholder={tc('rgNewGroup')} style={{ width: '11em' }}
      onKeyDown={(e) => { if (e.key === 'Escape') setTyping(false); if (e.key === 'Enter') e.currentTarget.blur(); }}
      onBlur={(e) => { const v = e.currentTarget.value.trim(); if (v) onSet(v); setTyping(false); }} />;
  }
  return (
    <select aria-label={label} data-testid={testid} value={value} style={{ width: '11em' }}
      onChange={(e) => { const v = e.currentTarget.value; if (v === '\u0000new') setTyping(true); else onSet(v); }}>
      <option value="">—</option>
      {opts.map((g) => <option key={g} value={g}>{g}</option>)}
      <option value={'\u0000new'}>{tc('rgNewGroupOpt')}</option>
    </select>
  );
}

/**
 * The groups of one type, one at a time: rename or delete the group, see its routes (× takes one out), and tick
 * routes in the list (search, delivery system, only routes with no group yet) to put them in the group.
 */
function ByGroupEditor({ m, routes, dsOf, change, focus }: {
  focus?: string; m: RouteGroups; routes: string[]; dsOf: Map<string, string>; change: (f: (x: RouteGroups) => void) => void;
}) {
  useLang();
  const [type, setType] = useState(focus && m.types.includes(focus) ? focus : m.types[0] ?? '');
  const [group, setGroup] = useState('');
  const [newGroup, setNewGroup] = useState('');
  const [newType, setNewType] = useState('');
  const [q, setQ] = useState('');
  const [ds, setDs] = useState('');
  const [onlyFree, setOnlyFree] = useState(true);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const t = m.types.includes(type) ? type : m.types[0] ?? '';
  const names = groupNames(m)[t] ?? [];
  const g = names.includes(group) ? group : names[0] ?? '';
  const inGroup = routes.filter((r) => m.routes[r]?.[t] === g);
  const dss = [...new Set(routes.map((r) => dsOf.get(r) ?? '').filter(Boolean))].sort();
  const shown = routes.filter((r) => m.routes[r]?.[t] !== g
    && (!onlyFree || !m.routes[r]?.[t])
    && (!ds || dsOf.get(r) === ds)
    && (!q.trim() || r.toLowerCase().includes(q.trim().toLowerCase()) || (m.routes[r]?.[t] ?? '').toLowerCase().includes(q.trim().toLowerCase())));
  const assign = (list: string[], to: string | null) => change((x) => {
    for (const r of list) { const o = (x.routes[r] ??= {}); if (to) o[t] = to; else delete o[t]; }
  });
  const dropGroup = (x0: string) => change((x) => {
    for (const o of Object.values(x.routes)) if (o[t] === x0) delete o[t];
    if (x.lists?.[t]) x.lists[t] = x.lists[t]!.filter((y) => y !== x0);
  });
  const flip = (r: string) => { const n = new Set(picked); if (n.has(r)) n.delete(r); else n.add(r); setPicked(n); };
  return (
    <div class="rg-by-group" data-testid="rg-by-group">
      <div class="toolbar small" role="tablist" aria-label={tc('rgType')}>
        <b>{tc('rgType')}:</b>
        {m.types.map((x) => <button key={x} type="button" role="tab" aria-selected={x === t} class={`btn small${x === t ? ' primary' : ''}`} data-testid={`rg-type-${x}`} onClick={() => { setType(x); setGroup(''); setPicked(new Set()); }}>{x}</button>)}
        {t && <button type="button" class="btn small" style={{ color: '#b42318' }} data-testid="rg-bg-del-type" title={tc('rgDeleteType')} onClick={() => { change((x) => { x.types = x.types.filter((y) => y !== t); for (const r of Object.values(x.routes)) delete r[t]; if (x.lists) delete x.lists[t]; }); setType(''); }}>🗑 {t}</button>}
        <input type="text" placeholder={tc('rgNewType')} aria-label={tc('rgNewType')} data-testid="rg-bg-new-type" value={newType} onInput={(e) => setNewType(e.currentTarget.value)} style={{ width: '10em' }} />
        <button type="button" class="btn small" data-testid="rg-bg-add-type" disabled={!newType.trim() || m.types.includes(newType.trim())} onClick={() => { const n = newType.trim(); change((x) => { x.types.push(n); (x.lists ??= {})[n] = []; }); setType(n); setNewType(''); }}>{tc('rgAddType')}</button>
      </div>
      {!t ? <p class="muted small">{tc('rgNoTypes')}</p> : (
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(12em, 18em) 1fr', gap: '12px', alignItems: 'start' }}>
          <div class="card" style={{ padding: '8px' }}>
            <b class="small">{tc('rgGroupsOf', { type: t })}</b>
            <ul style={{ listStyle: 'none', padding: 0, margin: '6px 0' }}>
              {names.map((x) => (
                <li key={x} style={{ display: 'flex', gap: '4px', marginBottom: '4px' }}>
                  <button type="button" class={`btn small${x === g ? ' primary' : ''}`} style={{ flex: 1, textAlign: 'start' }} data-testid={`rg-group-${x}`} onClick={() => { setGroup(x); setPicked(new Set()); }}>
                    {x} <span class="muted">({routes.filter((r) => m.routes[r]?.[t] === x).length})</span>
                  </button>
                  <button type="button" class="btn small" style={{ color: '#b42318' }} title={tc('rgDeleteGroupHelp')} aria-label={`${tc('rgDeleteGroup')} ${x}`} data-testid={`rg-del-group-${x}`}
                    onClick={() => { dropGroup(x); if (x === g) setGroup(''); }}>🗑</button>
                </li>
              ))}
            </ul>
            <div class="toolbar small">
              <input type="text" placeholder={tc('rgNewGroup')} aria-label={tc('rgNewGroup')} data-testid="rg-new-group" value={newGroup} onInput={(e) => setNewGroup(e.currentTarget.value)} style={{ width: '100%' }} />
              <button type="button" class="btn small" data-testid="rg-add-group" disabled={!newGroup.trim() || names.includes(newGroup.trim())}
                onClick={() => { const n = newGroup.trim(); change((x) => { x.lists ??= {}; x.lists[t] = [...(x.lists[t] ?? names), n]; }); setGroup(n); setNewGroup(''); setOnlyFree(true); }}>{tc('rgAddGroup')}</button>
            </div>
          </div>
          {g && (
            <div class="card" style={{ padding: '8px' }}>
              <div class="toolbar small">
                <label>{tc('rgGroupName')} <input type="text" data-testid="rg-group-name" key={`${t}|${g}`} defaultValue={g} style={{ width: '14em' }}
                  onChange={(e) => { const n = e.currentTarget.value.trim(); if (!n || n === g || names.includes(n)) return;
                    change((x) => { for (const o of Object.values(x.routes)) if (o[t] === g) o[t] = n; x.lists ??= {}; x.lists[t] = (x.lists[t] ?? names).map((y) => (y === g ? n : y)); });
                    setGroup(n); }} /></label>
                <button type="button" class="btn small" data-testid="rg-delete-group" title={tc('rgDeleteGroupHelp')}
                  onClick={() => { dropGroup(g); setGroup(''); }}>{tc('rgDeleteGroup')}</button>
              </div>
              <p class="small"><b>{tc('rgInGroup', { n: inGroup.length })}</b></p>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }} data-testid="rg-group-routes">
                {inGroup.length === 0 && <span class="muted small">{tc('rgGroupEmpty')}</span>}
                {inGroup.map((r) => (
                  <span key={r} class="pill" style={{ display: 'inline-flex', gap: '4px', alignItems: 'center' }}>
                    <bdi>{r}</bdi><span class="muted small">{dsOf.get(r) ?? ''}</span>
                    <button type="button" class="btn small" style={{ padding: '0 6px' }} aria-label={`${tc('rgTakeOut')} ${r}`} data-testid={`rg-out-${r}`} onClick={() => assign([r], null)}>×</button>
                  </span>
                ))}
              </div>
              <h4 style={{ margin: '12px 0 4px' }}>{tc('rgAddRoutesTo', { group: g })}</h4>
              <div class="toolbar small">
                <input type="search" placeholder={tc('rgSearch')} aria-label={tc('rgSearch')} data-testid="rg-search" value={q} onInput={(e) => setQ(e.currentTarget.value)} />
                <select aria-label={tc('rgDs')} value={ds} onChange={(e) => setDs(e.currentTarget.value)}>
                  <option value="">{tc('rgAllDs')}</option>
                  {dss.map((x) => <option key={x} value={x}>{x}</option>)}
                </select>
                <label><input type="checkbox" data-testid="rg-only-free" checked={onlyFree} onChange={(e) => setOnlyFree(e.currentTarget.checked)} /> {tc('rgOnlyFree', { type: t })}</label>
                <button type="button" class="btn small" onClick={() => setPicked(new Set(shown))}>{tc('rgSelectShown', { n: shown.length })}</button>
                <button type="button" class="btn small" disabled={!picked.size} onClick={() => setPicked(new Set())}>{tc('rgClear')}</button>
                <button type="button" class="btn primary small" data-testid="rg-assign" disabled={!picked.size} onClick={() => { assign([...picked], g); setPicked(new Set()); }}>{tc('rgAssign', { n: picked.size, group: g })}</button>
              </div>
              <div style={{ maxHeight: '18em', overflow: 'auto', border: '1px solid #e4e7ec', borderRadius: '6px', padding: '4px' }} data-testid="rg-pick-list">
                {shown.length === 0 && <span class="muted small">{tc('rgNothingShown')}</span>}
                {shown.map((r) => (
                  <label key={r} style={{ display: 'flex', gap: '8px', padding: '2px 4px' }}>
                    <input type="checkbox" data-testid={`rg-pick-${r}`} checked={picked.has(r)} onChange={() => flip(r)} />
                    <bdi style={{ minWidth: '6em' }}>{r}</bdi><span class="muted small" style={{ minWidth: '9em' }}>{dsOf.get(r) ?? ''}</span>
                    <span class="small">{m.routes[r]?.[t] ? tc('rgNowIn', { group: m.routes[r]![t]! }) : ''}</span>
                  </label>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
