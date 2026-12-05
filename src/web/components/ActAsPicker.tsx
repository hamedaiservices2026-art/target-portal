import { useEffect, useState } from 'preact/hooks';
import { useLocation } from 'preact-iso';
import { api } from '../api';
import { loadSession } from '../session';
import { tc } from '../cycle/i18n';

type Acc = { id: number; username: string; name: string; role: string; active: boolean };

/** Admin top-bar drop list: pick any active user and open the portal as that user. */
export function ActAsPicker() {
  const { route } = useLocation();
  const [list, setList] = useState<Acc[] | null>(null);
  const [err, setErr] = useState('');

  useEffect(() => {
    api<{ accounts: Acc[] }>('GET', '/api/admin/accounts')
      .then((r) => setList(r.accounts.filter((a) => a.active && a.role !== 'admin').sort((a, b) => a.name.localeCompare(b.name))))
      .catch(() => setList([]));
  }, []);

  async function pick(v: string) {
    if (!v) return;
    setErr('');
    try {
      await api('POST', `/api/admin/act-as/${v}`, {});
      await loadSession();
      route('/');
    } catch {
      setErr(tc('actAsFail'));
    }
  }

  if (!list?.length) return null;
  return (
    <label class="act-as-pick" title={err || tc('actAsHelp')}>
      <span>{tc('actAs')}</span>
      <select data-testid="act-as-pick" value="" onChange={(e) => void pick((e.target as HTMLSelectElement).value)}>
        <option value="">{tc('actAsPick')}</option>
        {list.map((a) => <option key={a.id} value={String(a.id)}>{a.name} ({a.username})</option>)}
      </select>
    </label>
  );
}
