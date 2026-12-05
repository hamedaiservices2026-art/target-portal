// Admin › Settings › Sign-in page: pick the background every user sees on the sign-in page.
import { useEffect, useState } from 'preact/hooks';
import { api, ApiError } from '../../api';
import { LoadError, PageHead, useResource } from '../../components/AdminBits';
import { asBackground, BACKGROUND_IDS, BACKGROUND_NAME, BACKGROUND_TAGLINE, LoginBackdrop, type BackgroundId } from '../../components/LoginBackdrop';
import { t, useLang } from '../../i18n';

export function LoginLook() {
  useLang();
  const res = useResource<{ background: number }>('/api/login-look');
  const [pick, setPick] = useState<BackgroundId | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => { if (res.data) setPick(asBackground(res.data.background)); }, [res.data]);
  const current = res.data ? asBackground(res.data.background) : null;

  async function save() {
    if (!pick) return;
    setBusy(true); setMsg(null);
    try {
      res.setData(await api<{ background: number }>('PUT', '/api/admin/login-look', { background: pick }));
      setMsg({ ok: true, text: t('loginLookSaved') });
    } catch (e) {
      setMsg({ ok: false, text: e instanceof ApiError ? t('errGeneric') : t('errNetwork') });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section data-testid="login-look">
      <PageHead title={t('navLoginLook')} intro={t('loginLookIntro')} />
      {res.error && <LoadError message={res.error} onRetry={res.reload} />}
      {pick && (
        <>
          <div class="ll-grid" role="radiogroup" aria-label={t('navLoginLook')}>
            {BACKGROUND_IDS.map((id) => (
              <button
                key={id} type="button" role="radio" aria-checked={pick === id}
                class={`ll-option${pick === id ? ' on' : ''}`} data-testid={`ll-option-${id}`} onClick={() => { setPick(id); setMsg(null); }}
              >
                <span class="ll-thumb"><LoginBackdrop id={id} class="ll-art" /></span>
                <span class="ll-name">{id}. {t(BACKGROUND_NAME[id])}{current === id && <span class="role">{t('loginLookCurrent')}</span>}</span>
                <span class="muted small">{t(BACKGROUND_TAGLINE[id])}</span>
              </button>
            ))}
          </div>
          <div class="ll-actions">
            <button type="button" class="btn primary" data-testid="ll-save" disabled={busy || pick === current} onClick={() => void save()}>{t('loginLookSave')}</button>
            {msg && <span class={msg.ok ? 'ok-text' : 'alert'} role="status">{msg.text}</span>}
          </div>
        </>
      )}
    </section>
  );
}
