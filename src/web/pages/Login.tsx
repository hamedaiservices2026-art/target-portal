import { useLocation } from 'preact-iso';
import { useEffect, useState } from 'preact/hooks';
import { api, ApiError } from '../api';
import { asLook, BACKGROUND_TAGLINE, LookArt, type LookBg } from '../components/LoginBackdrop';
import { LangToggle } from '../components/LangToggle';
import { portalLogo, t, useLang, type TextKey } from '../i18n';
import { login } from '../session';

/** Only same-site paths are followed after login. */
export function safeNext(raw: string | undefined): string {
  return raw && raw.startsWith('/') && !raw.startsWith('//') && !raw.startsWith('/login') ? raw : '/';
}

function errorKey(e: unknown): TextKey {
  if (e instanceof ApiError) {
    if (e.status === 401) return 'errInvalidCredentials';
    if (e.status === 429) return 'errTooManyAttempts';
    return 'errGeneric';
  }
  return 'errNetwork';
}

export function Login() {
  useLang(); // re-render (labels, the error message) when the language changes
  const { query, route } = useLocation();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  // Kept as a key, not text, so the message follows the language toggle.
  const [error, setError] = useState<TextKey | null>(null);
  // The background the admin picked (Settings > Sign-in page); null until it loads.
  const [bg, setBg] = useState<LookBg | null>(null);
  useEffect(() => {
    api<{ background: number | string }>('GET', '/api/login-look')
      .then((r) => setBg(asLook(r.background)))
      .catch(() => setBg(1));
  }, []);

  async function onSubmit(e: Event) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await login(username.trim(), password);
      route(safeNext(query.next), true);
    } catch (err) {
      setError(errorKey(err));
      setBusy(false);
    }
  }

  return (
    <div class="login-page">
      {bg && <LookArt bg={bg} />}
      <div class="login-brand">
        {portalLogo() && <span class="login-badge"><img src={portalLogo()!} alt="" /></span>}
        <span class="login-name">{t('appName')}</span>
      </div>
      {typeof bg === 'number' && <p class={`login-tag login-tag-${bg}`}>{t(BACKGROUND_TAGLINE[bg])}</p>}
      <div class="login-wrap">
      <div class="login-top">
        <LangToggle />
      </div>
      <form class="card login-card" onSubmit={onSubmit} noValidate>
        <h1>{t('loginTitle')}</h1>
        <p class="muted">{t('loginIntro')}</p>
        <label for="username">{t('loginName')}</label>
        <input
          id="username" name="username" type="text" autocomplete="username" autocapitalize="none" spellcheck={false}
          required value={username} onInput={(e) => setUsername((e.target as HTMLInputElement).value)}
        />
        <label for="password">{t('password')}</label>
        <input
          id="password" name="password" type="password" autocomplete="current-password"
          required value={password} onInput={(e) => setPassword((e.target as HTMLInputElement).value)}
        />
        {error && <div class="alert" role="alert" data-testid="login-error">{t(error)}</div>}
        <button type="submit" class="btn primary" disabled={busy || !username || !password}>
          {busy ? t('signingIn') : t('signIn')}
        </button>
      </form>
      </div>
    </div>
  );
}
