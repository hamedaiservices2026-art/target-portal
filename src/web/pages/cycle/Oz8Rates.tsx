// Admin › Cycle setup › 8oz rates: each pack's 8oz cases per case (8oz ÷ cases), read from a sales file with
// a cases and an 8oz column. The CD screen uses them to show its tables in 8oz (reading only).
import { useState } from 'preact/hooks';
import type { OrgDto } from '../../../worker/services/cycleData';
import { api } from '../../api';
import { useLang } from '../../i18n';
import { readSheet } from '../../excel';
import { packIndex, parseOz8 } from '../../cycle/parsers';
import { tc } from '../../cycle/i18n';
import { useAsync } from '../../cycle/load';
import { Section } from '../../cycle/ui';
import { TableWrap } from '../../components/TableWrap';

const fmtRate = (n: number | undefined) => (n === undefined ? '—' : n.toFixed(4));

export function Oz8RatesForm() {
  useLang();
  const data = useAsync(() => api<OrgDto>('GET', '/api/data/ops/org'), []);
  const [draft, setDraft] = useState<{ rates: Record<string, number>; unknown: string[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  if (data.error) return <Section title={tc('oz8Title')}><div class="alert">{data.error}</div></Section>;
  if (!data.data) return <Section title={tc('oz8Title')}><p class="muted">{tc('loading')}</p></Section>;
  const org = data.data;
  const saved = org.oz8 ?? {};
  const shown = draft?.rates ?? saved;
  const packs = org.packs.filter((p) => p.active).map((p) => p.code);
  const missing = packs.filter((p) => shown[p] === undefined);
  const onFile = async (f: File | null | undefined) => {
    if (!f) return;
    setMsg(null);
    try {
      const r = parseOz8(await readSheet(f), packIndex(org.packs.map((p) => p.code)));
      if (r.error) { setDraft(null); setMsg({ ok: false, text: r.error }); return; }
      setDraft({ rates: r.rates, unknown: r.unknown });
    } catch (e) { setMsg({ ok: false, text: (e as Error).message }); }
  };
  const save = async () => {
    if (!draft) return;
    setBusy(true);
    try {
      const r = await api<{ oz8: Record<string, number> }>('PUT', '/api/admin/oz8', { rates: draft.rates });
      org.oz8 = r.oz8; setDraft(null); setMsg({ ok: true, text: tc('oz8Saved', { n: Object.keys(r.oz8).length }) });
    } catch (e) { setMsg({ ok: false, text: (e as Error).message }); } finally { setBusy(false); }
  };
  const rows = [...new Set([...packs, ...Object.keys(shown)])].filter((p) => shown[p] !== undefined || saved[p] !== undefined);
  return (
    <Section title={tc('oz8Title')}>
      <p class="muted small">{tc('oz8Help')}</p>
      <label class="small">{tc('oz8Upload')}{' '}
        <input type="file" accept=".xlsx" data-testid="oz8-file" onChange={(e) => { const el = e.currentTarget; void onFile(el.files?.[0]).finally(() => { el.value = ''; }); }} />
      </label>
      {draft && (
        <div class="banner info small" data-testid="oz8-preview">
          {tc('oz8Preview', { n: Object.keys(draft.rates).length })}
          {draft.unknown.length > 0 && <div>{tc('oz8Unknown', { list: draft.unknown.slice(0, 15).join(', ') })}</div>}
          <div class="toolbar">
            <button type="button" class="btn primary" data-testid="oz8-save" disabled={busy} onClick={() => void save()}>{tc('save')}</button>
            <button type="button" class="btn" disabled={busy} onClick={() => setDraft(null)}>{tc('cancel')}</button>
          </div>
        </div>
      )}
      {msg && <div class={`banner small ${msg.ok ? 'ok' : 'warn'}`} role="status">{msg.text}</div>}
      {missing.length > 0 && rows.length > 0 && <div class="banner warn small" data-testid="oz8-missing">{tc('oz8Missing', { list: missing.slice(0, 20).join(', ') })}</div>}
      {rows.length > 0 && (
        <TableWrap><table class="ad-table cy-table" data-testid="oz8-table">
          <thead><tr><th>{tc('pack')}</th>{draft && <th class="num">{tc('oz8Old')}</th>}<th class="num">{draft ? tc('oz8New') : tc('oz8Rate')}</th></tr></thead>
          <tbody>{rows.map((p) => (
            <tr key={p}><td><bdi>{p}</bdi></td>{draft && <td class="num">{fmtRate(saved[p])}</td>}<td class="num">{fmtRate(shown[p])}</td></tr>
          ))}</tbody>
        </table></TableWrap>
      )}
    </Section>
  );
}
