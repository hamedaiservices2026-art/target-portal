// Admin › Hierarchy: the whole sales hierarchy in one upload (the layout of
// Hierarchy.xlsx: Channel Head, Sales Manager, Sales Supervisor, Route Code).
// Every Channel Head is a department; a preview shows, per Head, what will be
// added or moved and the rolled-up counts before anything is saved. Small
// changes (one or two routes, a new supervisor) stay on the tree below.
import { useState } from 'preact/hooks';
import type { DepartmentDto } from '../../../worker/services/masters';
import type { LeafDto, NodeDto } from '../../../worker/services/hierarchy';
import type { SyncMode, SyncPlan } from '../../../worker/services/hierarchySync';
import { api } from '../../api';
import { ConfirmButton, errText, TreeChangeBanner, type TreeChange } from '../../components/AdminBits';
import { readSheet, writeXlsx } from '../../excel';
import { fmtPeriod } from '../../format';
import { fmtNum, useLang } from '../../i18n';
import { tc } from '../../cycle/i18n';
import { HIERARCHY_COLUMNS, KA_HIERARCHY_COLUMNS, parseHierarchySheet, type HierarchyRow as Row } from '../../cycle/hierarchyFile';
import { TableWrap } from '../../components/TableWrap';

type State =
  | { kind: 'idle' }
  | { kind: 'busy' }
  | { kind: 'error'; message: string }
  // The file is read: the admin says what to do with it.
  | { kind: 'ask'; file: string; rows: Row[]; ka: boolean }
  | { kind: 'preview'; file: string; rows: Row[]; plan: SyncPlan; depts: Record<string, number | 'new'>; ka: boolean; mode: SyncMode }
  | { kind: 'done'; file: string; plan: SyncPlan; change: TreeChange | null };

export function HierarchyUpload({ depts, ws, onApplied }: { depts: DepartmentDto[]; ws: 'ops' | 'ka'; onApplied: () => void }) {
  const [lang] = useLang();
  const [st, setSt] = useState<State>({ kind: 'idle' });
  const [delMsg, setDelMsg] = useState<string | null>(null);
  async function deleteAll() {
    setDelMsg(null);
    try {
      const r = await api<{ heads: number }>('POST', '/api/admin/hierarchy/delete-all', { workspace: ws });
      setDelMsg(tc('hsDeletedAll', { n: r.heads }));
      setSt({ kind: 'idle' });
      onApplied();
    } catch (x) {
      setSt({ kind: 'error', message: errText(x) });
    }
  }

  async function template() {
    // The current hierarchy, so the file is a full copy to edit (or the columns only when empty).
    const [{ nodes }, { leaves }] = await Promise.all([
      api<{ nodes: (NodeDto & { dept_id?: number })[] }>('GET', '/api/admin/nodes'),
      api<{ leaves: LeafDto[] }>('GET', '/api/admin/leaves'),
    ]);
    const mine = new Set(depts.map((d) => d.id));
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const rows = leaves.filter((l) => mine.has(l.dept_id)).map((l) => {
      const path: string[] = [];
      for (let n = byId.get(l.node_id); n; n = n.parent_id === null ? undefined : byId.get(n.parent_id)) path.unshift(n.name);
      const [head = '', manager = '', supervisor = ''] = path.length > 3 ? [path[0]!, path[1]!, path[path.length - 1]!] : path;
      return [head, manager, supervisor, l.route_code, l.delivery_system];
    }).sort((a, b) => a.join('|').localeCompare(b.join('|')));
    if (ws === 'ka') {
      await writeXlsx('key_account_hierarchy.xlsx', [...KA_HIERARCHY_COLUMNS],
        rows.length ? rows.map(([mdm, kam, kae, id]) => [mdm!, '', kam!, '', kae || kam!, id!]) : [['MDM name', '41232', 'KAM name', '41455', 'KAE name', '41461']],
        ['string', 'string', 'string', 'string', 'string', 'string']);
      return;
    }
    await writeXlsx('sales_hierarchy.xlsx', [...HIERARCHY_COLUMNS], rows.length ? rows : [['Head name', 'Manager name', 'Supervisor name', '314037', '']],
      ['string', 'string', 'string', 'string', 'string']);
  }

  async function preview(rows: Row[], file: string, chosen: Record<string, number | 'new'>, ka: boolean, mode: SyncMode) {
    setSt({ kind: 'busy' });
    try {
      let plan = await api<SyncPlan>('POST', '/api/admin/hierarchy/sync/preview', { rows, depts: chosen, workspace: ws, mode });
      const picked = { ...chosen };
      for (const h of plan.heads) if (h.deptId !== null && picked[h.head] === undefined) picked[h.head] = h.deptId;
      // Key Account file: an MDM with no department yet becomes a new Key Account department.
      if (ka && plan.heads.some((h) => h.deptId === null && picked[h.head] === undefined)) {
        for (const h of plan.heads) if (h.deptId === null && picked[h.head] === undefined) picked[h.head] = 'new';
        plan = await api<SyncPlan>('POST', '/api/admin/hierarchy/sync/preview', { rows, depts: picked, workspace: ws, mode });
      }
      setSt({ kind: 'preview', file, rows, plan, depts: picked, ka, mode });
    } catch (x) {
      setSt({ kind: 'error', message: errText(x) });
    }
  }

  async function onFile(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const f = input.files?.[0];
    input.value = '';
    if (!f) return;
    setSt({ kind: 'busy' });
    let sheet: unknown[][];
    try {
      sheet = await readSheet(f);
    } catch {
      return setSt({ kind: 'error', message: tc('hsUnreadable') });
    }
    const parsed = parseHierarchySheet(sheet);
    if (parsed.error) return setSt({ kind: 'error', message: parsed.error === 'no_header' ? tc('hsNoHeader') : tc('hsEmpty') });
        // A Key Account file on the Operation tab (or the other way round) goes to the right tab.
    if (parsed.ka !== (ws === 'ka')) return setSt({ kind: 'error', message: ws === 'ka' ? tc('hsNotKaFile') : tc('hsKaOnOps') });
    setSt({ kind: 'ask', file: f.name, rows: parsed.rows, ka: ws === 'ka' });
  }

  async function apply() {
    if (st.kind !== 'preview') return;
    setSt({ kind: 'busy' });
    try {
      const out = await api<SyncPlan & { treeChange: TreeChange | null }>('POST', '/api/admin/hierarchy/sync/apply', { rows: st.rows, depts: st.depts, workspace: ws, mode: st.mode, ...(st.mode === 'replace' ? { confirmLoss: true } : {}) });
      setSt({ kind: 'done', file: st.file, plan: out, change: out.treeChange });
      onApplied();
    } catch (x) {
      setSt({ kind: 'error', message: errText(x) });
    }
  }

  const plan = st.kind === 'preview' || st.kind === 'done' ? st.plan : null;
  const lost = (plan?.removed ?? []).filter((r) => r.sent.length > 0);
  const sum = (k: 'newNodes' | 'movedNodes' | 'newRoutes' | 'movedRoutes') => (plan ? plan.heads.reduce((s, h) => s + h[k], 0) : 0);

  return (
    <div class="card ad-card" data-testid="hierarchy-upload">
      <h2>{ws === 'ka' ? tc('hsTitleKa') : tc('hsTitle')}</h2>
      <p class="small">{ws === 'ka' ? tc('hsIntroKa') : tc('hsIntro')}</p>
      {ws === 'ka'
        ? <p class="small muted">{tc('hsColumns')} {KA_HIERARCHY_COLUMNS.map((c, i) => <><b>{c}</b>{i < KA_HIERARCHY_COLUMNS.length - 1 ? ', ' : '.'}</>)}</p>
        : <p class="small muted">{tc('hsColumns')} {HIERARCHY_COLUMNS.map((c, i) => <><b>{c}</b>{i < HIERARCHY_COLUMNS.length - 1 ? ', ' : '. '}</>)}{tc('hsColumnsHelp')}</p>}
      <div class="actions">
        <button type="button" class="btn" onClick={() => void template().catch((x) => setSt({ kind: 'error', message: errText(x) }))}>{ws === 'ka' ? tc('hsKaTemplate') : tc('hsTemplate')}</button>
        <span class="filepick">
          <input id={`hier-file-${ws}`} type="file" class="visually-hidden" data-testid="hier-file" onChange={onFile}
            accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" disabled={st.kind === 'busy'} />
          <label for={`hier-file-${ws}`} class={`btn primary${st.kind === 'busy' ? ' disabled' : ''}`}>{tc('hsChoose')}</label>
        </span>
        <ConfirmButton label={tc('hsDeleteAll')} question={tc(ws === 'ka' ? 'hsDeleteAllQKa' : 'hsDeleteAllQ')} yesLabel={tc('hsDeleteAll')} testId="hier-delete-all" onConfirm={deleteAll} />
      </div>
      {delMsg && <div class="banner ok" role="status">{delMsg}</div>}
      {st.kind === 'busy' && <p class="muted" role="status">{tc('loading')}</p>}
      {st.kind === 'error' && <div class="alert" role="alert" data-testid="hier-error">{st.message}</div>}
      {st.kind === 'done' && (
        <>
          <div class="banner ok" role="status" data-testid="hier-done">
            <b>{st.file}</b>: {tc('hsDone', { nodes: fmtNum(sum('newNodes')), routes: fmtNum(sum('newRoutes')) })}
          </div>
          <TreeChangeBanner change={st.change} />
        </>
      )}
      {(st.kind === 'ask' || st.kind === 'preview') && (
        <fieldset class="hier-modes" data-testid="hier-modes">
          <legend><b>{tc('hsAsk', { file: st.file })}</b></legend>
          {(['add', 'update', 'replace'] as const).map((m) => {
            const on = st.kind === 'preview' && st.mode === m;
            return (
              <label key={m} class={`cd-opt${on ? ' on' : ''}`}>
                <input type="radio" name={`hier-mode-${ws}`} data-testid={`hier-mode-${m}`} checked={on}
                  onChange={() => void preview(st.rows, st.file, st.kind === 'preview' ? st.depts : {}, st.ka, m)} />
                <span>{tc(`hsMode_${m}`)}<br /><span class="muted small">{tc(`hsModeHelp_${m}`)}</span></span>
              </label>
            );
          })}
          {st.kind === 'ask' && <div class="actions"><button type="button" class="btn" onClick={() => setSt({ kind: 'idle' })}>{tc('cancel')}</button></div>}
        </fieldset>
      )}
      {plan && (
        <>
          {st.kind === 'preview' && <p class="small"><b>{st.file}</b>: {tc('hsRead', { n: fmtNum(plan.rows), heads: plan.heads.length })}</p>}
          {st.kind === 'preview' && st.ka && <p class="banner info small" data-testid="hier-ka">{tc('hsKaFile')}</p>}
          {st.kind === 'preview' && plan.replacing && (
            <p class="banner warn small" data-testid="hier-replacing">
              {tc('hsReplacing', { nodes: fmtNum(plan.replacing.nodes), routes: fmtNum(plan.replacing.routes) })}
              {(plan.removed?.length ?? 0) > 0 && <> {tc('hsRemovedHeads', { list: plan.removed!.map((r) => r.name).join(', ') })}</>}
            </p>
          )}
          {st.kind === 'preview' && lost.length > 0 && <p class="alert" role="alert" data-testid="hier-lost">{tc('hsLost', { list: lost.map((r) => `${r.name} (${r.sent.map((p) => fmtPeriod(p, lang)).join(', ')})`).join(', ') })}</p>}
          {st.kind === 'preview' && !!plan.stay && <p class="banner info small" data-testid="hier-stay">{tc('hsStay', { n: fmtNum(plan.stay) })}</p>}
          {plan.sent.length > 0 && sum('newRoutes') > 0 && st.kind === 'preview' && (
            <p class="banner info small" data-testid="hier-sent">{tc('hsSent', { list: plan.sent.map((x) => `${x.name} (${fmtPeriod(x.period, lang)})`).join(', ') })}</p>
          )}
          <TableWrap><table class="ad-table cy-table" data-testid="hier-plan">
            <thead><tr>
              <th>{tc('lvHead')}</th><th>{tc('hsDepartment')}</th>
              <th class="num">{tc('hsManagers')}</th><th class="num">{tc('hsSupervisors')}</th><th class="num">{tc('hsRoutes')}</th>
              <th class="num">{tc('hsNewNodes')}</th><th class="num">{tc('hsMovedNodes')}</th><th class="num">{tc('hsNewRoutes')}</th><th class="num">{tc('hsMovedRoutes')}</th>
              <th class="num">{tc('hsNotInFile')}</th>
            </tr></thead>
            <tbody>{plan.heads.map((h) => (
              <tr key={h.head}>
                <td>{h.head}</td>
                <td>
                  {st.kind === 'preview' ? (
                    <select aria-label={`${tc('hsDepartment')} ${h.head}`} value={st.depts[h.head] ?? ''}
                      onChange={(e) => { const v = e.currentTarget.value; const next = { ...st.depts }; if (v === 'new') next[h.head] = 'new'; else if (v) next[h.head] = Number(v); else delete next[h.head]; void preview(st.rows, st.file, next, st.ka, st.mode); }}>
                      <option value="">{tc('hsPickDept')}</option>
                      <option value="new">{tc('hsNewDept', { name: h.head })}</option>
                      {depts.map((d) => <option key={d.id} value={d.id}>{`${d.code} — ${d.name}`}</option>)}
                    </select>
                  ) : depts.find((d) => d.id === h.deptId)?.code ?? '—'}
                </td>
                <td class="num">{fmtNum(h.managers)}</td><td class="num">{fmtNum(h.supervisors)}</td><td class="num">{fmtNum(h.routes)}</td>
                <td class="num">{fmtNum(h.newNodes)}</td><td class="num">{fmtNum(h.movedNodes)}</td><td class="num">{fmtNum(h.newRoutes)}</td><td class="num">{fmtNum(h.movedRoutes)}</td>
                <td class="num">{h.notInFile ? <span class="status warn">{fmtNum(h.notInFile)}</span> : '0'}</td>
              </tr>
            ))}</tbody>
            <tfoot><tr class="sub l1">
              <td>{tc('total')}</td><td />
              <td class="num">{fmtNum(plan.heads.reduce((s, h) => s + h.managers, 0))}</td>
              <td class="num">{fmtNum(plan.heads.reduce((s, h) => s + h.supervisors, 0))}</td>
              <td class="num">{fmtNum(plan.heads.reduce((s, h) => s + h.routes, 0))}</td>
              <td class="num">{fmtNum(sum('newNodes'))}</td><td class="num">{fmtNum(sum('movedNodes'))}</td>
              <td class="num">{fmtNum(sum('newRoutes'))}</td><td class="num">{fmtNum(sum('movedRoutes'))}</td>
              <td class="num">{fmtNum(plan.heads.reduce((s, h) => s + h.notInFile, 0))}</td>
            </tr></tfoot>
          </table></TableWrap>
          {plan.heads.some((h) => h.notInFile > 0) && <p class="small muted">{tc('hsNotInFileHelp')}</p>}
          {plan.problems.length > 0 && (
            <div class="alert" role="alert" data-testid="hier-problems">
              <p><b>{tc('hsProblems', { n: plan.problems.length })}</b></p>
              <ul>{plan.problems.slice(0, 50).map((p, i) => <li key={i}>{p.line ? `${tc('hsLine', { n: p.line })}: ` : ''}{p.detail}</li>)}</ul>
            </div>
          )}
          {st.kind === 'preview' && (
            <div class="actions">
              {st.mode === 'replace'
                ? <ConfirmButton label={tc('hsApply')} question={tc('hsReplaceQ', { nodes: fmtNum(plan.replacing?.nodes ?? 0), routes: fmtNum(plan.replacing?.routes ?? 0), heads: plan.removed?.length ?? 0 })}
                  yesLabel={tc('hsReplaceYes')} testId="hier-apply" disabled={plan.problems.length > 0} onConfirm={() => void apply()} />
                : <button type="button" class="btn primary" data-testid="hier-apply" disabled={plan.problems.length > 0} onClick={() => void apply()}>{tc('hsApply')}</button>}
              <button type="button" class="btn" onClick={() => setSt({ kind: 'idle' })}>{tc('cancel')}</button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
