// Assign Target: a Head, Manager or Supervisor picks a position of their team ("Assign target") and a
// person ("Assign target to") and saves: that person receives the position's target on their Home page.
// A position held by its own person: both can distribute it (the person keeps access). An empty position
// (someone left): the person covers it until it is taken back. Assignments can be taken back at any time.
import { useState } from 'preact/hooks';
import type { AssignDto } from '../../../worker/services/delegation';
import { api } from '../../api';
import { errText, PageHead } from '../../components/AdminBits';
import { TableWrap } from '../../components/TableWrap';
import { fmtDateTime } from '../../format';
import { useLang } from '../../i18n';
import { tc } from '../../cycle/i18n';
import { useAsync } from '../../cycle/load';

const POS: Record<string, string> = { head: 'asgHead', manager: 'asgManager', supervisor: 'asgSupervisor' };

export function AssignTarget() {
  const [lang] = useLang();
  const data = useAsync(() => api<AssignDto>('GET', '/api/my/assign'), []);
  const [nodeId, setNodeId] = useState('');
  const [toId, setToId] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const d = data.data;

  async function call(path: string, body: unknown, ok: string) {
    setBusy(true);
    setMsg(null);
    try {
      await api<AssignDto>('POST', path, body);
      setMsg({ ok: true, text: ok });
      setNodeId('');
      setToId('');
      data.reload();
    } catch (e) {
      setMsg({ ok: false, text: errText(e) });
    } finally {
      setBusy(false);
    }
  }

  const label = (p: AssignDto['positions'][number]) =>
    `${p.name}${p.person && p.covered ? ` (${tc('asgCoveredBy')} ${p.person})` : !p.person ? ` (${tc('asgVacant')})` : ''} · ${tc(POS[p.level] as never)} · ${p.dept}`;
  return (
    <div data-testid="assign-page">
      <PageHead title={tc('asgTitle')} intro={tc('asgIntro2')} />
      {data.error && <p class="error" role="alert">{data.error}</p>}
      {d && d.actingFor.length > 0 && (
        <div class="card" data-testid="asg-acting">
          <h2>{tc('asgActingTitle')}</h2>
          <p class="muted">{tc('asgActingHelp')}</p>
          <ul>
            {d.actingFor.map((a) => <li key={a.id} data-testid="asg-acting-row"><b>{a.name}</b> <span class="muted">({tc('asgSince')} {fmtDateTime(a.since, lang)})</span></li>)}
          </ul>
        </div>
      )}
      {d && d.canAssign && (
        <div class="card">
          <TableWrap>
            <table class="cy-table" data-testid="asg-form">
              <thead><tr><th>{tc('asgFrom')}</th><th>{tc('asgTo')}</th><th /></tr></thead>
              <tbody><tr>
                <td>
                  <select value={nodeId} onChange={(e) => setNodeId(e.currentTarget.value)} aria-label={tc('asgFrom')} data-testid="asg-from" style={{ minWidth: '260px' }}>
                    <option value="">{tc('asgPick')}</option>
                    {d.positions.map((p) => <option key={p.nodeId} value={String(p.nodeId)}>{label(p)}</option>)}
                  </select>
                </td>
                <td>
                  <select value={toId} onChange={(e) => setToId(e.currentTarget.value)} aria-label={tc('asgTo')} data-testid="asg-to" style={{ minWidth: '220px' }}>
                    <option value="">{tc('asgPick')}</option>
                    {d.people.map((p) => <option key={p.id} value={String(p.id)}>{p.name}</option>)}
                  </select>
                </td>
                <td>
                  <button class="btn primary" type="button" disabled={busy || !nodeId || !toId} data-testid="asg-save"
                    onClick={() => void call('/api/my/assign', { nodeId: Number(nodeId), toUserId: Number(toId) }, tc('asgSaved2'))}>{tc('asgSave')}</button>
                </td>
              </tr></tbody>
            </table>
          </TableWrap>
          <p class="muted small">{tc('asgFormHelp')}</p>
          {msg && <p class={msg.ok ? 'ok' : 'error'} role="status" data-testid="asg-msg">{msg.text}</p>}
          <h2>{tc('asgNowTitle')}</h2>
          {d.assigned.length === 0 ? <p class="muted" data-testid="asg-empty">{tc('asgNone')}</p> : (
            <TableWrap>
              <table class="cy-table" data-testid="asg-table">
                <thead><tr><th>{tc('asgFrom')}</th><th>{tc('asgTo')}</th><th>{tc('asgSince')}</th><th /></tr></thead>
                <tbody>{d.assigned.map((a) => (
                  <tr key={`${a.kind}${a.fromUserId ?? a.nodeId}-${a.toUserId}`} data-testid="asg-row">
                    <td><b>{a.from}</b>{a.kind === 'position' && <span class="muted small"> ({tc('asgPositionWord')})</span>}</td>
                    <td>{a.to}</td>
                    <td>{a.since ? fmtDateTime(a.since, lang) : '—'}</td>
                    <td><button class="btn" type="button" disabled={busy} data-testid="asg-remove"
                      onClick={() => void call('/api/my/assign/remove', a.kind === 'position' ? { nodeId: a.nodeId } : { fromUserId: a.fromUserId, toUserId: a.toUserId }, tc('asgRemoved'))}>{tc('asgTakeBack')}</button></td>
                  </tr>
                ))}</tbody>
              </table>
            </TableWrap>
          )}
        </div>
      )}
      {d && !d.canAssign && d.actingFor.length === 0 && <p class="muted" data-testid="asg-none">{tc('asgNotLead')}</p>}
    </div>
  );
}
