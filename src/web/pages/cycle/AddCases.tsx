// Admin › Send to Heads: change the cases of a department already with its team. Each pack shows the target
// the Head has now; the Admin types the new number. The difference is shared over the department's routes by
// their current target of the pack (taking away never takes a route below zero); everyone's work is kept.
import { useEffect, useState } from 'preact/hooks';
import type { Workspace } from '../../../worker/auth';
import type { OrgDto } from '../../../worker/services/cycleData';
import { api } from '../../api';
import { errText } from '../../components/AdminBits';
import { tc } from '../../cycle/i18n';
import { fmtNum, useLang } from '../../i18n';

const signed = (n: number) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${fmtNum(Math.abs(n))}`;

export function AddCases({ ws, period, deptId, name, org, onDone, onClose }: {
  ws: Workspace; period: string; deptId: number; name: string; org: OrgDto; onDone: (msg: string) => void; onClose: () => void;
}) {
  useLang();
  const [now, setNow] = useState<Record<string, number> | null>(null);
  const [vals, setVals] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);

  useEffect(() => {
    api<{ packs: Record<string, number> }>('GET', `/api/admin/cycle/${ws}/${period}/heads/${deptId}/pack-cases`)
      .then((r) => setNow(r.packs)).catch((x) => { setErr(errText(x)); setNow({}); });
  }, [ws, period, deptId]);

  const cur = now ?? {};
  const packs = org.packs.filter((p) => p.active || (cur[p.code] ?? 0) > 0);
  const extra = Object.keys(cur).filter((k) => !packs.some((p) => p.code === k)).map((code) => ({ code }));
  const rows = [...packs.map((p) => ({ code: p.code })), ...extra];
  const delta: Record<string, number> = {};
  let bad = false;
  for (const [p, v] of Object.entries(vals)) {
    if (v.trim() === '') continue;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) { bad = true; continue; }
    const d = n - (cur[p] ?? 0);
    if (d) delta[p] = d;
  }
  const up = Object.values(delta).filter((d) => d > 0).reduce((a, b) => a + b, 0);
  const down = -Object.values(delta).filter((d) => d < 0).reduce((a, b) => a + b, 0);
  const totalNow = Object.values(cur).reduce((a, b) => a + b, 0);
  const net = up - down;

  async function save() {
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ added: number; routes: number }>('POST', `/api/admin/cycle/${ws}/${period}/heads/${deptId}/add-cases`, { add: delta });
      onDone(tc('acDone2', { n: signed(r.added), name, r: fmtNum(r.routes) }));
    } catch (x) {
      setErr(errText(x));
      setConfirm(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div class="card ac-card" data-testid="add-cases">
      <h3>{tc('acTitle2', { name })}</h3>
      <p class="small muted">{tc('acHelp2', { name })}</p>
      {now === null ? <p class="small muted">…</p> : (
        <div class="ac-grid">
          {rows.map((p) => {
            const c = cur[p.code] ?? 0;
            const v = vals[p.code];
            const d = delta[p.code] ?? 0;
            return (
              <label key={p.code} class="small">
                <span><bdi>{p.code}</bdi></span>
                <input type="number" min={0} step={1} inputMode="numeric" data-testid="ac-input" data-pack={p.code} aria-label={`${tc('acNew')} ${p.code}`}
                  value={v ?? String(c)} class={d ? 'ac-changed' : undefined}
                  onInput={(e) => { setConfirm(false); setVals({ ...vals, [p.code]: e.currentTarget.value }); }} />
                <span class="ac-diff">{tc('acSent', { n: fmtNum(c) })}{d ? <> · <b class={d > 0 ? 'up' : 'down'} data-testid="ac-diff">{signed(d)}</b></> : null}</span>
              </label>
            );
          })}
        </div>
      )}
      {err && <div class="alert" role="alert">{err}</div>}
      <div class="actions">
        <span class="small" data-testid="ac-total">{tc('acTotal2', { now: fmtNum(totalNow), next: fmtNum(totalNow + net), d: signed(net) })}</span>
        <span class="spacer" />
        <button type="button" class="btn" onClick={onClose}>{tc('cancel')}</button>
        {!confirm
          ? <button type="button" class="btn primary" data-testid="ac-add" disabled={busy || bad || (!up && !down)} onClick={() => setConfirm(true)}>{tc('acApply')}</button>
          : <button type="button" class="btn primary" data-testid="ac-confirm" disabled={busy} onClick={() => void save()}>{tc('acConfirm2', { up: fmtNum(up), down: fmtNum(down), name })}</button>}
      </div>
    </div>
  );
}
