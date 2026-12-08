// The Head distributes for the whole team (when the Admin allows it in the cycle): the choice on the Head's
// screen, and the list of every team below to distribute in order (Managers, then Supervisors; KAMs, then KAEs).
import { useState } from 'preact/hooks';
import type { BranchNode, Workspace } from '../../../worker/services/distribution';
import { api } from '../../api';
import { errText } from '../../components/AdminBits';
import { StatusPill } from '../../components/StatusPill';
import { tc } from '../../cycle/i18n';
import { useAsync } from '../../cycle/load';
import { useLang } from '../../i18n';

export function TeamModeBar({ ws, mid, nid, onChanged }: { ws: Workspace; mid: string; nid: string; onChanged: () => void }) {
  useLang();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const team = ws.team;
  const on = team?.mode === 'team';
  const branch = useAsync(on ? () => api<BranchNode[]>('GET', `/api/months/${mid}/nodes/${nid}/branch`) : null, [on, mid, nid, ws.version]);
  if (!team) return null;
  const ka = ws.node.workspace === 'ka';
  async function pick(mode: 'team' | 'managers') {
    setBusy(true);
    setErr(null);
    try {
      await api('PUT', `/api/months/${mid}/nodes/${nid}/team-mode`, { mode });
      onChanged();
    } catch (x) {
      setErr(errText(x));
    } finally {
      setBusy(false);
    }
  }
  const nodes = branch.data ?? [];
  const depth = new Map<number, number>();
  for (const n of nodes) depth.set(n.nodeId, n.parentId === null ? 0 : (depth.get(n.parentId) ?? 0) + 1);
  return (
    <div class="card" data-testid="team-mode" style={{ marginBottom: '12px' }}>
      <div class="toolbar" role="radiogroup" aria-label={tc('teamModeTitle')}>
        <b class="small">{tc('teamModeTitle')}:</b>
        <label class="small"><input type="radio" name="team-mode" checked={!on} disabled={!team.mine || busy} onChange={() => void pick('managers')} data-testid="team-mode-mgrs" /> {tc(ka ? 'teamModeMgrsKa' : 'teamModeMgrs')}</label>
        <label class="small"><input type="radio" name="team-mode" checked={on} disabled={!team.mine || busy} onChange={() => void pick('team')} data-testid="team-mode-team" /> {tc(ka ? 'teamModeTeamKa' : 'teamModeTeam')}</label>
      </div>
      {on && (
        <>
          <p class="muted small">{tc('teamModeNext')}</p>
          <b class="small">{tc('teamModeList')}</b>
          <table class="ad-table" data-testid="team-mode-list">
            <tbody>{nodes.filter((n) => n.parentId !== null).map((n) => (
              <tr key={n.nodeId}>
                <td style={{ paddingInlineStart: `${(depth.get(n.nodeId) ?? 1) * 16}px` }}><b>{n.name}</b> <span class="muted small">{n.manager}</span></td>
                <td><StatusPill status={n.status} /></td>
                <td><a class="btn" href={`/m/${mid}/n/${n.nodeId}`} data-testid={`team-open-${n.nodeId}`}>{tc('teamModeOpen')}</a></td>
              </tr>
            ))}</tbody>
          </table>
        </>
      )}
      {err && <div class="alert" role="alert">{err}</div>}
    </div>
  );
}
