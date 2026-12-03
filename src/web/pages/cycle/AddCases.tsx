// Admin › Send to Heads: add cases to a department already with its team. The cases are shared over the
// department's routes by their current target of each pack; everyone's work is kept.
import { useState } from 'preact/hooks';
import type { Workspace } from '../../../worker/auth';
import type { OrgDto } from '../../../worker/services/cycleData';
import { api } from '../../api';
import { errText } from '../../components/AdminBits';
import { tc } from '../../cycle/i18n';
import { fmtNum, useLang } from '../../i18n';

export function AddCases({ ws, period, deptId, name, org, onDone, onClose }: {
  ws: Workspace; period: string; deptId: number; name: string; org: OrgDto; onDone: (msg: string) => void; onClose: () => void;
}) {
  useLang();
  const [vals, setVals] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const packs = org.packs.filter((p) => p.active);
  const add = Object.fromEntries(Object.entries(vals).map(([p, v]) => [p, Math.round(Number(v))]).filter(([, v]) => Number.isFinite(v as number) && (v as number) > 0)) as Record<string, number>;
  const total = Object.values(add).reduce((a, b) => a + b, 0);
  const bad = Object.values(vals).some((v) => v.trim() !== '' && (!Number.isFinite(Number(v)) || Number(v) < 0));

  async function save() {
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ added: number; routes: number }>('POST', `/api/admin/cycle/${ws}/${period}/heads/${deptId}/add-cases`, { add });
      onDone(tc('acDone', { n: fmtNum(r.added), name, r: fmtNum(r.routes) }));
    } catch (x) {
      setErr(errText(x));
      setConfirm(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="card" data-testid="add-cases">
      <h3>{tc('acTitle', { name })}</h3>
      <p class="small muted">{tc('acHelp')}</p>
      <div class="ac-grid">
        {packs.map((p) => (
          <label key={p.code} class="small">
            <span><bdi>{p.code}</bdi></span>
            <input type="number" min={0} step={1} inputMode="numeric" data-testid="ac-input" aria-label={`${tc('acCases')} ${p.code}`} value={vals[p.code] ?? ''}
              onInput={(e) => { setConfirm(false); setVals({ ...vals, [p.code]: e.currentTarget.value }); }} />
          </label>
        ))}
      </div>
      {err && <div class="alert" role="alert">{err}</div>}
      <div class="actions">
        <span class="small">{tc('acTotal', { n: fmtNum(total) })}</span>
        <span class="spacer" />
        <button type="button" class="btn" onClick={onClose}>{tc('cancel')}</button>
        {!confirm
          ? <button type="button" class="btn primary" data-testid="ac-add" disabled={busy || bad || total === 0} onClick={() => setConfirm(true)}>{tc('acAdd')}</button>
          : <button type="button" class="btn primary" data-testid="ac-confirm" disabled={busy} onClick={() => void save()}>{tc('acConfirm', { n: fmtNum(total), name })}</button>}
      </div>
    </div>
  );
}
