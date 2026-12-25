// Admin only (signed in as Admin, or working as someone with Act as): fill a person's target table from an
// Excel file. The template has a Pack column and one column per person under them (today's numbers);
// the file's numbers replace the table's for the packs and people it names, then the Admin saves the draft.
import { useState } from 'preact/hooks';
import { packKey } from '../../../shared/calc/packs';
import type { Workspace } from '../../../worker/services/distribution';
import type { PackInfo } from '../../components/DistributionTable';
import { readSheet, writeXlsx } from '../../excel';
import { fmtNum, useLang } from '../../i18n';
import { tc } from '../../cycle/i18n';

const squash = (x: unknown) => String(x ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

export function AdminImport({ ws, codes, info, onApply }: {
  ws: Workspace; codes: string[]; info: (p: string) => PackInfo; onApply: (next: Record<string, string[]>) => void;
}) {
  useLang();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const kids = ws.children;
  const labels = kids.map((c) => (kids.filter((x) => x.label === c.label).length > 1 && c.sub ? `${c.label} ${c.sub}` : c.label));

  function template() {
    const rows = codes.map((p) => [p, ...info(p).nums.map((n) => (Number.isFinite(n) ? n : 0))]);
    void writeXlsx(`Import_${ws.node.name.replace(/[^\p{L}\p{N}]+/gu, '_')}.xlsx`, ['Pack', ...labels], rows, ['string', ...labels.map(() => 'number' as const)]);
  }

  async function read(file: File | undefined) {
    if (!file) return;
    setMsg(null);
    try {
      const rows = await readSheet(file);
      const h = rows.findIndex((r) => Array.isArray(r) && r.some((x) => squash(x) === 'pack'));
      if (h < 0) { setMsg({ ok: false, text: tc('aiNoHeader') }); return; }
      const head = rows[h]!;
      const pCol = head.findIndex((x) => squash(x) === 'pack');
      const col = kids.map((c, i) => head.findIndex((x, j) => j !== pCol && [labels[i], c.label, c.key, `${c.label} ${c.sub}`].some((k) => squash(k) === squash(x))));
      if (!col.some((j) => j >= 0)) { setMsg({ ok: false, text: tc('aiNoPeople') }); return; }
      const byKey = new Map(codes.map((p) => [packKey(p), p]));
      const next: Record<string, string[]> = {};
      const unknown: string[] = [];
      for (const r of rows.slice(h + 1)) {
        if (!Array.isArray(r)) continue;
        const name = String(r[pCol] ?? '').trim();
        if (!name || /^total/i.test(name)) continue;
        const p = byKey.get(packKey(name));
        if (!p) { unknown.push(name); continue; }
        const cur = info(p).nums;
        next[p] = kids.map((_c, i) => {
          const j = col[i]!;
          const v = j >= 0 ? Number(r[j]) : NaN;
          return fmtNum(Number.isFinite(v) && v >= 0 ? Math.round(v) : (Number.isFinite(cur[i]!) ? cur[i]! : 0));
        });
      }
      if (!Object.keys(next).length) { setMsg({ ok: false, text: tc('aiNoPacks') }); return; }
      onApply(next);
      const missing = kids.filter((_c, i) => col[i]! < 0).map((_c, i) => labels[i]);
      setMsg({ ok: true, text: tc('aiDone', { p: Object.keys(next).length, n: col.filter((j) => j >= 0).length })
        + (unknown.length ? ` ${tc('aiUnknown', { list: unknown.slice(0, 8).join(', ') })}` : '')
        + (missing.length ? ` ${tc('aiMissing', { list: missing.slice(0, 8).join(', ') })}` : '') });
    } catch {
      setMsg({ ok: false, text: tc('aiBadFile') });
    }
  }

  return (
    <span class="ai-tools" data-testid="admin-import">
      <button type="button" class="btn link" data-testid="ai-template" title={tc('aiHelp')} onClick={template}>⤓ {tc('aiTemplate')}</button>
      <label class="btn" title={tc('aiHelp')}>
        ⤒ {tc('aiImport')}
        <input type="file" accept=".xlsx" hidden data-testid="ai-file" onChange={(e) => { void read(e.currentTarget.files?.[0]); e.currentTarget.value = ''; }} />
      </label>
      {msg && <span class={msg.ok ? 'ok-text small' : 'alert small'} role="status" data-testid="ai-msg">{msg.text}</span>}
    </span>
  );
}
