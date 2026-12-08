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
  const label = (a: Acc) => `${a.name} (${a.username})`;
  return (
    <label class="act-as-pick" title={err || tc('actAsHelp')}>
      <span>{tc('actAs')}</span>
      <input type="search" list="act-as-users" data-testid="act-as-pick" placeholder={tc('actAsPick')} autoComplete="off"
        onInput={(e) => {
          const v = e.currentTarget.value.trim().toLowerCase();
          const hit = list.find((a) => label(a).toLowerCase() === v);
          if (hit) void pick(String(hit.id));
        }} />
      <datalist id="act-as-users">
        {list.map((a) => <option key={a.id} value={label(a)} />)}
      </datalist>
    </label>
  );
}
