// Assign Target: a Head of Department or Manager lets one or more members of
// their team distribute the target for them. The people they pick see the
// teams on their Home page and can open, save and submit them; the Head or
// Manager keeps doing it too and can take it back at any time.
import { useEffect, useState } from 'preact/hooks';
import type { DelegationDto } from '../../../worker/services/delegation';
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
  const data = useAsync(() => api<DelegationDto>('GET', '/api/my/delegation'), []);
  const [pick, setPick] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [q, setQ] = useState('');
  const d = data.data;
  useEffect(() => { if (d) setPick(new Set(d.assigned.map((a) => a.id))); }, [d]);
  const since = new Map((d?.assigned ?? []).map((a) => [a.id, a.since]));
  const changed = !!d && (pick.size !== d.assigned.length || d.assigned.some((a) => !pick.has(a.id)));
  const toggle = (id: number) => setPick((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  async function save() {
    setBusy(true);
    setMsg(null);
    try {
      await api<DelegationDto>('PUT', '/api/my/delegation', { userIds: [...pick] });
      setMsg({ ok: true, text: tc('asgSaved') });
      data.reload();
    } catch (e) {
      setMsg({ ok: false, text: errText(e) });
    } finally {
      setBusy(false);
    }
  }

  const team = (d?.team ?? []).filter((m) => !q || `${m.name} ${m.username} ${m.dept}`.toLowerCase().includes(q.toLowerCase()));
  return (
    <div data-testid="assign-page">
      <PageHead title={tc('asgTitle')} intro={tc('asgIntro')} />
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
          <h2>{tc('asgTeamTitle')}</h2>
          <p class="muted">{tc('asgTeamHelp')}</p>
          <div class="row" style="gap:.5rem;align-items:center;flex-wrap:wrap;margin-bottom:.5rem">
            <input type="search" placeholder={tc('asgSearch')} value={q} onInput={(e) => setQ((e.target as HTMLInputElement).value)} data-testid="asg-search" />
            <span class="muted" data-testid="asg-count">{tc('asgChosen')}: {pick.size}</span>
            <span class="spacer" />
            <button class="btn" type="button" disabled={busy || pick.size === 0} onClick={() => setPick(new Set())} data-testid="asg-clear">{tc('asgClear')}</button>
            <button class="btn primary" type="button" disabled={busy || !changed} onClick={save} data-testid="asg-save">{tc('asgSave')}</button>
          </div>
          {msg && <p class={msg.ok ? 'ok' : 'error'} role="status" data-testid="asg-msg">{msg.text}</p>}
          {d.team.length === 0 ? <p class="muted" data-testid="asg-empty">{tc('asgNoTeam')}</p> : (
            <TableWrap>
              <table class="cy-table" data-testid="asg-table">
                <thead><tr><th>{tc('asgAssign')}</th><th>{tc('asgName')}</th><th>{tc('asgPosition')}</th><th>{tc('asgDept')}</th><th>{tc('asgSince')}</th></tr></thead>
                <tbody>
                  {team.map((m) => (
                    <tr key={m.id} data-testid="asg-row">
                      <td><input type="checkbox" checked={pick.has(m.id)} onChange={() => toggle(m.id)} aria-label={m.name} data-testid={`asg-pick-${m.username}`} /></td>
                      <td><b>{m.name}</b> <span class="muted">{m.username}</span></td>
                      <td>{tc(POS[m.position] as never)}</td>
                      <td><bdi>{m.dept}</bdi></td>
                      <td>{since.has(m.id) ? fmtDateTime(since.get(m.id)!, lang) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableWrap>
          )}
        </div>
      )}
      {d && !d.canAssign && d.actingFor.length === 0 && <p class="muted" data-testid="asg-none">{tc('asgNotLead')}</p>}
    </div>
  );
}
