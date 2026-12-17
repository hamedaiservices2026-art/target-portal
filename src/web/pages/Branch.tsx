// Read-only branch: the node's whole subtree as an indented tree, with each
// node's status, manager and per-group totals. A name opens that node's
// workspace (read-only for ancestors, decided by the server).
import { useEffect, useMemo, useState } from 'preact/hooks';
import type { PackGroup } from '../../shared/types';
import type { BranchNode, Workspace } from '../../worker/services/distribution';
import { api, ApiError } from '../api';
import { StatusPill } from '../components/StatusPill';
import { fmtDateTime, fmtPeriod } from '../format';
import { fmtNum, t, useLang, type TextKey } from '../i18n';
import { TableWrap } from '../components/TableWrap';
import { tc } from '../cycle/i18n';
import type { ReviewDto, ReviewState } from '../../worker/services/review';

type Routes = { codes: string[]; routes: { nodeId: number; route: string; salesman: string | null; values: number[] }[] };
type View = 'tree' | 'sup' | 'route';
const REVIEW_LABEL: Record<ReviewState, string> = { none: '', waiting: 'rvStateWaiting', ready: 'rvStateReady', approved: 'rvApproved' };

const GROUPS: { grp: PackGroup; label: TextKey; id: string }[] = [
  { grp: 'CSD', label: 'dsTabCSD', id: 'csd' },
  { grp: 'Water', label: 'dsTabWater', id: 'water' },
  { grp: 'LRB-Others', label: 'dsTabLRB', id: 'lrb' },
];

type Row = { node: BranchNode; depth: number; sums: Record<PackGroup, number>; total: number };

/** Preorder rows with depth, built from parentId (the subtree root is the node asked for). */
function buildRows(nodes: BranchNode[], groupOf: (code: string) => PackGroup): Row[] {
  const kids = new Map<number | null, BranchNode[]>();
  const ids = new Set(nodes.map((n) => n.nodeId));
  for (const n of nodes) {
    const key = n.parentId !== null && ids.has(n.parentId) ? n.parentId : null;
    kids.set(key, [...(kids.get(key) ?? []), n]);
  }
  const rows: Row[] = [];
  const walk = (parent: number | null, depth: number) => {
    for (const node of kids.get(parent) ?? []) {
      const sums: Record<PackGroup, number> = { CSD: 0, Water: 0, 'LRB-Others': 0 };
      for (const [code, n] of Object.entries(node.totals)) sums[groupOf(code)] += n;
      rows.push({ node, depth, sums, total: sums.CSD + sums.Water + sums['LRB-Others'] });
      walk(node.nodeId, depth + 1);
    }
  };
  walk(null, 0);
  return rows;
}

export function Branch({ mid = '', nid = '' }: { mid?: string; nid?: string }) {
  const [lang] = useLang();
  const [data, setData] = useState<{ nodes: BranchNode[]; ws: Workspace } | null>(null);
  const [err, setErr] = useState<TextKey | null>(null);
  const [review, setReview] = useState<ReviewDto | null>(null);
  const [view, setView] = useState<View>('tree');
  const [routes, setRoutes] = useState<Routes | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const load = () => {
    setErr(null);
    Promise.all([
      api<BranchNode[]>('GET', `/api/months/${mid}/nodes/${nid}/branch`),
      api<Workspace>('GET', `/api/months/${mid}/nodes/${nid}`), // for the pack -> group mapping and the month
    ]).then(([nodes, ws]) => setData({ nodes, ws })).catch((e) => {
      if (e instanceof ApiError && e.status === 401) return;
      setErr(e instanceof ApiError && (e.status === 403 || e.status === 404) ? 'dsNoAccess' : 'branchLoadError');
    });
    api<ReviewDto>('GET', `/api/months/${mid}/nodes/${nid}/review`).then(setReview).catch(() => setReview(null));
    setRoutes(null);
  };
  useEffect(() => {
    setData(null);
    load();
  }, [mid, nid]);
  useEffect(() => {
    if (view === 'route' && !routes) api<Routes>('GET', `/api/months/${mid}/nodes/${nid}/routes`).then(setRoutes).catch(() => setErr('branchLoadError'));
  }, [view, routes, mid, nid]);

  async function act(path: string, ok: string) {
    setBusy(true);
    setMsg(null);
    try {
      setReview(await api<ReviewDto>('POST', `/api/months/${mid}/nodes/${nid}/${path}`));
      setMsg({ ok: true, text: ok });
      load();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof ApiError && typeof e.body.detail === 'string' ? `${tc('rvFailed')} (${e.body.detail})` : tc('rvFailed') });
    } finally {
      setBusy(false);
    }
  }

  const rows = useMemo(() => {
    if (!data) return [];
    const grp = new Map(data.ws.packs.map((p) => [p.code, p.grp as PackGroup]));
    return buildRows(data.nodes, (code) => grp.get(code) ?? 'LRB-Others');
  }, [data]);

  if (err) {
    return (
      <section class="card">
        <h1>{t('branchTitle')}</h1>
        <div class="alert" role="alert">{t(err)}</div>
        <p><button type="button" class="btn" onClick={load}>{t('dsRetry')}</button></p>
      </section>
    );
  }
  if (!data) {
    return (
      <section class="card">
        <h1>{t('branchTitle')}</h1>
        <p class="muted">{t('loading')}</p>
      </section>
    );
  }

  const { ws } = data;
  // Key Account: MDM -> KAM -> KAE -> KAE ID (the lowest team level is the KAE, or the KAM when there is no KAE level).
  const ka = data.ws.node.workspace === 'ka';
  const depthOf = (id: number): number => { const n = data.nodes.find((x) => x.nodeId === id); return n?.parentId == null ? 0 : 1 + depthOf(n.parentId); };
  const lowName = data.nodes.some((n) => !data.nodes.some((c) => c.parentId === n.nodeId) && depthOf(n.nodeId) + ({ head: 0, manager: 1, supervisor: 2 } as const)[data.ws.node.level] >= 2) ? 'KAE' : 'KAM';
  return (
    <section class="branch">
      <div class="ds-head">
        <div>
          <p class="crumbs muted">{fmtPeriod(ws.month.period, lang)} › {ws.node.deptCode} › {ws.node.name}</p>
          <h1>{t('branchTitle')}</h1>
        </div>
        <a class="btn" href={`/m/${mid}/n/${nid}`}>{t('backToDistribution')}</a>
      </div>
      {review && review.nodes.some((n) => n.state !== 'none') && (
        <div class="card" data-testid="review-panel">
          <h2>{tc('rvTitle')}</h2>
          {(() => {
            const me = review.nodes.find((n) => n.nodeId === Number(nid));
            return me && me.state !== 'none' && (
              <p data-testid="review-state">
                <b>{tc(REVIEW_LABEL[me.state] as never)}</b>
                {me.state === 'approved' && me.reviewedBy && <span class="muted"> · {me.reviewedBy} · {fmtDateTime(me.reviewedAt, lang)}</span>}
                {me.state === 'waiting' && <span class="muted"> · {tc('rvWaitingHelp')}</span>}
              </p>
            );
          })()}
          {review.dept.approvedAt && <p class="small" data-testid="review-dept">{review.dept.closedAt ? tc('rvClosed', { at: fmtDateTime(review.dept.closedAt, lang) }) : tc('rvHeadApproved', { at: fmtDateTime(review.dept.approvedAt, lang) })}</p>}
          {review.canApprove && (
            <div class="toolbar">
              <span class="muted small">{tc('rvApproveHelp')}</span>
              <button type="button" class="btn primary" data-testid="review-approve" disabled={busy} onClick={() => void act('approve', tc('rvApprovedNow'))}>{tc('rvApprove')}</button>
            </div>
          )}
          {msg && <p class={msg.ok ? 'ok' : 'error'} role="status" data-testid="review-msg">{msg.text}</p>}
        </div>
      )}
      <div class="toolbar" role="radiogroup" aria-label={tc('rvView')} data-testid="branch-view" style={{ margin: '8px 0' }}>
        <b class="small">{tc('rvView')}:</b>
        {(['tree', 'sup', 'route'] as View[]).map((v) => (
          <label class="small" key={v}><input type="radio" name="branch-view" checked={view === v} data-testid={`branch-view-${v}`} onChange={() => setView(v)} /> {v === 'tree' ? tc('rvViewTree') : ka ? `${tc('rvBy')} ${v === 'sup' ? lowName : 'KAE ID'}` : tc(v === 'sup' ? 'rvViewSup' : 'rvViewRoute')}</label>
        ))}
      </div>
      {view === 'sup' && (() => {
        const codes = data.ws.packs.map((p) => p.code);
        const sups = data.nodes.filter((n) => !data.nodes.some((c) => c.parentId === n.nodeId));
        const names = new Map(data.nodes.map((n) => [n.nodeId, n.name]));
        return (
          <TableWrap class="card">
            <table class="ad-table" data-testid="branch-sup-table">
              <thead><tr><th>{ka ? lowName : tc('rvSupervisor')}</th><th>{tc('rvUnder')}</th>{codes.map((c) => <th key={c} class="num">{c}</th>)}<th class="num">{t('branchTotal')}</th></tr></thead>
              <tbody>
                {sups.map((n) => (
                  <tr key={n.nodeId} data-testid="sup-row">
                    <td><b>{n.name}</b>{n.manager && <span class="muted"> · {n.manager}</span>}</td>
                    <td>{n.parentId != null ? names.get(n.parentId) ?? '' : ''}</td>
                    {codes.map((c) => <td key={c} class="num">{fmtNum(n.totals[c] ?? 0)}</td>)}
                    <td class="num"><b>{fmtNum(codes.reduce((a, c) => a + (n.totals[c] ?? 0), 0))}</b></td>
                  </tr>
                ))}
                <tr style={{ fontWeight: 700 }}><td>{tc('total')}</td><td />{codes.map((c) => <td key={c} class="num">{fmtNum(sups.reduce((a, n) => a + (n.totals[c] ?? 0), 0))}</td>)}<td class="num">{fmtNum(sups.reduce((a, n) => a + codes.reduce((b, c) => b + (n.totals[c] ?? 0), 0), 0))}</td></tr>
              </tbody>
            </table>
          </TableWrap>
        );
      })()}
      {view === 'route' && !routes && <p class="muted">{t('loading')}</p>}
      {view === 'route' && routes && (() => {
        const names = new Map(data.nodes.map((n) => [n.nodeId, n.name]));
        const sum = (i: number) => routes.routes.reduce((a, r) => a + (r.values[i] ?? 0), 0);
        return (
          <TableWrap class="card">
            <table class="ad-table" data-testid="branch-route-table">
              <thead><tr><th>{ka ? 'KAE ID' : tc('rvRoute')}</th><th>{ka ? 'KAE name' : tc('rvSalesman')}</th><th>{ka ? lowName : tc('rvSupervisor')}</th>{routes.codes.map((c) => <th key={c} class="num">{c}</th>)}<th class="num">{t('branchTotal')}</th></tr></thead>
              <tbody>
                {routes.routes.map((r) => (
                  <tr key={r.route} data-testid="route-row">
                    <td><bdi>{r.route}</bdi></td><td>{r.salesman ?? ''}</td><td>{names.get(r.nodeId) ?? ''}</td>
                    {r.values.map((v, i) => <td key={i} class="num">{fmtNum(v)}</td>)}
                    <td class="num"><b>{fmtNum(r.values.reduce((a, b) => a + b, 0))}</b></td>
                  </tr>
                ))}
                <tr style={{ fontWeight: 700 }}><td>{tc('total')}</td><td /><td />{routes.codes.map((c, i) => <td key={c} class="num">{fmtNum(sum(i))}</td>)}<td class="num">{fmtNum(routes.codes.reduce((a, _c, i) => a + sum(i), 0))}</td></tr>
              </tbody>
            </table>
          </TableWrap>
        );
      })()}
      {view === 'tree' && <TableWrap class="card">
        <table class="branch-table" data-testid="branch-table">
          <thead>
            <tr>
              <th scope="col">{t('node')}</th>
              <th scope="col">{t('dsColStatus')}</th>
              {review && <th scope="col">{tc('rvColApproval')}</th>}
              {review && review.canReturn.length > 0 && <th scope="col" />}
              {GROUPS.map((g) => <th scope="col" class="num">{t(g.label)}</th>)}
              <th scope="col" class="num">{t('branchTotal')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ node, depth, sums, total }) => (
              <tr key={node.nodeId} data-testid={`branch-row-${node.nodeId}`}>
                <th scope="row" class="branch-name" style={{ paddingInlineStart: `${12 + depth * 22}px` }}>
                  <a href={`/m/${mid}/n/${node.nodeId}`}>{node.name}</a>
                  {node.manager && <span class="muted"> · {node.manager}</span>}
                </th>
                <td><StatusPill status={node.status} testId="branch-status" /></td>
                {review && (() => { const r = review.nodes.find((x) => x.nodeId === node.nodeId); return <td data-testid="branch-review">{r && r.state !== 'none' ? tc(REVIEW_LABEL[r.state] as never) : ''}</td>; })()}
                {review && review.canReturn.length > 0 && <td>{review.canReturn.includes(node.nodeId) && <button type="button" class="btn" data-testid={`review-return-${node.nodeId}`} disabled={busy} title={tc('rvReturnHelp')} onClick={() => void act(`return/${node.nodeId}`, tc('rvReturnedNow', { name: node.name }))}>{tc('rvReturn')}</button>}</td>}
                {GROUPS.map((g) => <td class="num" data-testid={`branch-${g.id}`}>{fmtNum(sums[g.grp])}</td>)}
                <td class="num"><b data-testid="branch-total">{fmtNum(total)}</b></td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableWrap>}
    </section>
  );
}
