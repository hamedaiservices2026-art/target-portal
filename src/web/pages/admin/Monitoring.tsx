// Admin: who signed in and who failed to, the errors that happened, and who is alerted about them.
import { useEffect, useState } from 'preact/hooks';
import type { ErrorsDto, SigninResult, SigninRow } from '../../../worker/services/monitor';
import { api } from '../../api';
import { errText, Field, LoadError, PageHead, useResource } from '../../components/AdminBits';
import { TableWrap } from '../../components/TableWrap';
import { fmtDateTime } from '../../format';
import { fmtNum, t, useLang, type TextKey } from '../../i18n';
import { deviceOf } from '../../device';

const RESULT: Record<SigninResult, { label: TextKey; tone: 'ok' | 'warn' | 'bad' }> = {
  ok: { label: 'moOk', tone: 'ok' },
  wrong_password: { label: 'moWrongPassword', tone: 'warn' },
  unknown_user: { label: 'moUnknownUser', tone: 'warn' },
  disabled: { label: 'moDisabled', tone: 'warn' },
  locked: { label: 'moLocked', tone: 'bad' },
};
const SOURCE: Record<string, TextKey> = { server: 'moSrcServer', browser: 'moSrcBrowser', email: 'moSrcEmail', job: 'moSrcJob' };

function Alerts({ data, onSaved }: { data: ErrorsDto; onSaved: () => void }) {
  useLang();
  const [text, setText] = useState(data.emails.join(', '));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  async function act(work: () => Promise<unknown>, done: TextKey) {
    setBusy(true);
    setMsg(null);
    try {
      await work();
      setMsg({ ok: true, text: t(done) });
      onSaved();
    } catch (x) {
      setMsg({ ok: false, text: errText(x) });
    } finally {
      setBusy(false);
    }
  }
  const emails = text.split(/[\s,;]+/).filter(Boolean);
  const changed = emails.join() !== data.emails.join();
  return (
    <div class="card ad-form" data-testid="mo-alerts">
      <p>{t('moAlertsBell')}</p>
      <Field id="mo-emails" label={t('moEmails')} hint={t('moEmailsHint')}>
        <input id="mo-emails" type="text" dir="ltr" value={text} onInput={(e) => setText(e.currentTarget.value)} />
      </Field>
      {!data.mailReady && <p class="muted small" data-testid="mo-no-mail">{t('moNoMail')}</p>}
      <div class="actions">
        <button type="button" class="btn primary" disabled={busy || !changed} data-testid="mo-save"
          onClick={() => void act(() => api('PUT', '/api/admin/error-alerts', { emails }), 'moSaved')}>{t('moSave')}</button>
        <button type="button" class="btn" disabled={busy || changed} data-testid="mo-test"
          onClick={() => void act(() => api('POST', '/api/admin/error-alerts/test'), 'moTestSent')}>{t('moTest')}</button>
        {msg && <span class={msg.ok ? 'muted small' : 'alert'} role={msg.ok ? 'status' : 'alert'}>{msg.text}</span>}
      </div>
    </div>
  );
}

function Errors() {
  const [lang] = useLang();
  const { data, error, reload } = useResource<ErrorsDto>('/api/admin/errors');
  const [err, setErr] = useState<string | null>(null);
  async function fixed(id: number) {
    setErr(null);
    try {
      await api('POST', `/api/admin/errors/${id}/fixed`);
      reload();
    } catch (x) {
      setErr(errText(x));
    }
  }
  return (
    <section>
      <h2>{t('moErrors')}</h2>
      {error && <LoadError message={error} onRetry={reload} />}
      {err && <div class="alert" role="alert">{err}</div>}
      {!data && !error && <p class="muted">{t('loading')}</p>}
      {data && (
        <>
          <Alerts data={data} onSaved={reload} />
          <TableWrap>
            <table class="ad-table" data-testid="mo-errors">
              <thead><tr>
                <th class="s">{t('moLast')}</th><th class="s">{t('moWhere')}</th><th class="s">{t('moError')}</th>
                <th class="num">{t('moTimes')}</th><th class="s">{t('moLastUser')}</th><th class="s">{t('moStatus')}</th>
              </tr></thead>
              <tbody>
                {data.rows.length === 0 && <tr><td class="empty" colSpan={6}>{t('moNoErrors')}</td></tr>}
                {data.rows.map((r) => (
                  <tr key={r.id} data-testid="mo-error-row">
                    <td class="s">{fmtDateTime(r.lastAt, lang)}<div class="muted small">{t('moFirst')} {fmtDateTime(r.firstAt, lang)}</div></td>
                    <td class="s">{SOURCE[r.source] ? t(SOURCE[r.source]!) : r.source}{r.source !== 'email' && <div class="small"><code dir="ltr">{r.place}</code></div>}</td>
                    <td class="s"><bdi dir="ltr">{r.message}</bdi></td>
                    <td class="num">{fmtNum(r.count)}</td>
                    <td class="s">{r.userName ? <bdi>{r.userName}</bdi> : '—'}</td>
                    <td class="s">{r.fixedAt
                      ? <span class="status ok">{t('moFixed')}</span>
                      : <button type="button" class="btn" onClick={() => void fixed(r.id)}>{t('moMarkFixed')}</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableWrap>
        </>
      )}
    </section>
  );
}

function Signins() {
  const [lang] = useLang();
  const [failed, setFailed] = useState(false);
  const [user, setUser] = useState('');
  const [rows, setRows] = useState<SigninRow[] | null>(null);
  const [next, setNext] = useState<number | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0);

  async function load(before: number | null, live: () => boolean = () => true) {
    setBusy(true);
    setErr(null);
    try {
      const q = new URLSearchParams();
      if (failed) q.set('failed', '1');
      if (user.trim()) q.set('user', user.trim());
      if (before !== null) q.set('before', String(before));
      const page = await api<{ rows: SigninRow[]; nextBefore: number | null }>('GET', `/api/admin/signins?${q}`);
      if (!live()) return;
      setRows((old) => (before === null ? page.rows : [...(old ?? []), ...page.rows]));
      setNext(page.nextBefore);
    } catch (x) {
      if (live()) setErr(errText(x));
    } finally {
      if (live()) setBusy(false);
    }
  }
  useEffect(() => {
    let alive = true;
    const id = setTimeout(() => void load(null, () => alive), user ? 300 : 0);
    return () => { alive = false; clearTimeout(id); };
  }, [failed, user, tick]);

  return (
    <section style={{ marginBlockStart: '28px' }}>
      <h2>{t('moSignins')}</h2>
      <p class="muted small">{t('moSigninsNote')}</p>
      <div class="toolbar">
        <label><input type="checkbox" checked={failed} data-testid="mo-failed" onChange={(e) => setFailed(e.currentTarget.checked)} /> {t('moFailedOnly')}</label>
        <input type="search" placeholder={t('moSearch')} aria-label={t('moSearch')} value={user} onInput={(e) => setUser(e.currentTarget.value)} style={{ flex: 1, maxWidth: '320px' }} />
        <button type="button" class="btn" disabled={busy} onClick={() => setTick((n) => n + 1)}>{t('moRefresh')}</button>
      </div>
      {err && <LoadError message={err} onRetry={() => setTick((n) => n + 1)} />}
      {!rows && !err && <p class="muted">{t('loading')}</p>}
      {rows && (
        <TableWrap>
          <table class="ad-table" data-testid="mo-signins">
            <thead><tr>
              <th class="s">{t('hiWhen')}</th><th class="s">{t('username')}</th><th class="s">{t('moName')}</th>
              <th class="s">{t('moResult')}</th><th class="s">{t('moIp')}</th><th class="s">{t('moDevice')}</th>
            </tr></thead>
            <tbody>
              {rows.length === 0 && <tr><td class="empty" colSpan={6}>{t('moNoSignins')}</td></tr>}
              {rows.map((r) => (
                <tr key={r.id} data-testid="mo-signin-row">
                  <td class="s">{fmtDateTime(r.at, lang)}</td>
                  <td class="s"><code dir="ltr">{r.username}</code></td>
                  <td class="s">{r.name ? <bdi>{r.name}</bdi> : '—'}</td>
                  <td class="s"><span class={`status ${RESULT[r.result].tone}`}>{t(RESULT[r.result].label)}</span></td>
                  <td class="s"><bdi dir="ltr">{[r.ip, r.country].filter(Boolean).join(' · ') || '—'}</bdi></td>
                  <td class="s" title={r.agent ?? undefined}><bdi dir="ltr">{deviceOf(r.agent)}</bdi></td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableWrap>
      )}
      {rows && next !== null && (
        <div class="actions"><button type="button" class="btn" disabled={busy} onClick={() => void load(next)}>{t('hiLoadMore')}</button></div>
      )}
    </section>
  );
}

export function Monitoring() {
  useLang();
  return (
    <section data-testid="admin-monitoring">
      <PageHead title={t('navMonitoring')} intro={t('moIntro')} />
      <Errors />
      <Signins />
    </section>
  );
}
