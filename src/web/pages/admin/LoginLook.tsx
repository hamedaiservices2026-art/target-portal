// Admin › Settings › Sign-in page: pick the background every user sees on the sign-in
// page: one of the 5 built-in designs or an image the admin uploaded (which can be deleted).
import { useEffect, useState } from 'preact/hooks';
import { api, ApiError } from '../../api';
import { LoadError, PageHead, useResource } from '../../components/AdminBits';
import { asLook, BACKGROUND_IDS, BACKGROUND_NAME, BACKGROUND_TAGLINE, LookArt, type LookBg } from '../../components/LoginBackdrop';
import { fmtDateTime } from '../../format';
import { portalLogo, setPortalName, t, tf, useLang } from '../../i18n';

type Img = { id: string; name: string; uploadedAt: string };
const MAX_W = 1920;
const MAX_CHARS = 1_350_000;

/** Shrinks a photo to at most 1920 px wide, as JPEG, so it loads fast for everyone. */
function shrink(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const scale = Math.min(1, MAX_W / img.naturalWidth);
      const c = document.createElement('canvas');
      c.width = Math.round(img.naturalWidth * scale);
      c.height = Math.round(img.naturalHeight * scale);
      const g = c.getContext('2d');
      if (!g) { reject(new Error('canvas')); return; }
      g.fillStyle = '#004B93';
      g.fillRect(0, 0, c.width, c.height);
      g.drawImage(img, 0, 0, c.width, c.height);
      for (const q of [0.85, 0.75, 0.6, 0.45]) {
        const data = c.toDataURL('image/jpeg', q);
        if (data.length <= MAX_CHARS) { resolve(data); return; }
      }
      reject(new Error('too_large'));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('type')); };
    img.src = url;
  });
}

/** The portal's name in both languages (kept in the database, so a change applies to everyone at once). */
function PortalNameCard() {
  useLang();
  const res = useResource<{ en: string; ar: string }>('/api/portal-name');
  const [en, setEn] = useState<string | null>(null);
  const [ar, setAr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const vEn = en ?? res.data?.en ?? '';
  const vAr = ar ?? res.data?.ar ?? '';
  async function save(e: Event) {
    e.preventDefault();
    setBusy(true); setMsg(null);
    try {
      const n = await api<{ en: string; ar: string }>('PUT', '/api/admin/portal-name', { en: vEn, ar: vAr });
      setPortalName(n);
      setMsg({ ok: true, text: t('pnSaved') });
    } catch (x) {
      setMsg({ ok: false, text: x instanceof ApiError && x.body.detail ? x.body.detail : t('errGeneric') });
    } finally {
      setBusy(false);
    }
  }
  return (
    <form class="card pn-card" data-testid="portal-name" onSubmit={save}>
      <h3>{t('pnTitle')}</h3>
      <p class="muted small">{t('pnHelp')}</p>
      <div class="pn-row">
        <label>{t('pnEn')}<input data-testid="pn-en" maxLength={60} value={vEn} placeholder={t('appName')} onInput={(e) => setEn(e.currentTarget.value)} /></label>
        <label>{t('pnAr')}<input data-testid="pn-ar" dir="rtl" maxLength={60} value={vAr} onInput={(e) => setAr(e.currentTarget.value)} /></label>
        <button type="submit" class="btn primary" data-testid="pn-save" disabled={busy || !res.data}>{t('pnSave')}</button>
      </div>
      {msg && <p class={msg.ok ? 'ok-text' : 'alert'} role="status">{msg.text}</p>}
    </form>
  );
}

/** Shrinks a logo to at most 160 px high, as PNG (transparency kept). */
function shrinkLogo(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const scale = Math.min(1, 160 / img.naturalHeight, 640 / img.naturalWidth);
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(img.naturalWidth * scale));
      c.height = Math.max(1, Math.round(img.naturalHeight * scale));
      const g = c.getContext('2d');
      if (!g) { reject(new Error('canvas')); return; }
      g.drawImage(img, 0, 0, c.width, c.height);
      const data = c.toDataURL('image/png');
      if (data.length > 390_000) { reject(new Error('too_large')); return; }
      resolve(data);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('type')); };
    img.src = url;
  });
}

/** The logo next to the portal's name (top bar and sign-in page): upload or remove. Kept in the database. */
function PortalLogoCard() {
  useLang();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [, bump] = useState(0);
  async function send(data: string | null) {
    setBusy(true); setMsg(null);
    try {
      const n = await api<{ en: string; ar: string; logo: string | null }>('PUT', '/api/admin/portal-logo', { data });
      setPortalName(n);
      bump((x) => x + 1);
      setMsg({ ok: true, text: data ? t('plSaved') : t('plRemoved') });
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error && e.message === 'type' ? t('loginImgType') : e instanceof Error && e.message === 'too_large' ? t('plTooLarge') : e instanceof ApiError && e.body.detail ? e.body.detail : t('errGeneric') });
    } finally {
      setBusy(false);
    }
  }
  const upload = (file: File | undefined) => {
    if (!file) return;
    void (async () => {
      try {
        if (!/^image\//.test(file.type)) throw new Error('type');
        await send(await shrinkLogo(file));
      } catch (e) {
        setMsg({ ok: false, text: e instanceof Error && e.message === 'type' ? t('loginImgType') : t('plTooLarge') });
      }
    })();
  };
  const logo = portalLogo();
  return (
    <div class="card pn-card" data-testid="portal-logo-card">
      <h3>{t('plTitle')}</h3>
      <p class="muted small">{t('plHelp')}</p>
      <div class="pn-row">
        {logo ? <img src={logo} alt="" class="pl-preview" data-testid="pl-preview" /> : <span class="muted small">{t('plNone')}</span>}
        <label class="btn">{t('plUpload')}<input type="file" accept="image/png,image/jpeg,image/webp" data-testid="pl-file" class="visually-hidden" disabled={busy} onChange={(e) => { upload(e.currentTarget.files?.[0]); e.currentTarget.value = ''; }} /></label>
        {logo && <button type="button" class="btn danger" data-testid="pl-remove" disabled={busy} onClick={() => void send(null)}>{t('plRemove')}</button>}
      </div>
      {msg && <p class={msg.ok ? 'ok-text' : 'alert'} role="status">{msg.text}</p>}
    </div>
  );
}

export function LoginLook() {
  const [lang] = useLang();
  const [armDel, setArmDel] = useState<string | null>(null);
  const res = useResource<{ background: number | string }>('/api/login-look');
  const imgs = useResource<{ images: Img[] }>('/api/admin/login-images');
  const [pick, setPick] = useState<LookBg | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => { if (res.data) setPick(asLook(res.data.background)); }, [res.data]);
  const current = res.data ? asLook(res.data.background) : null;
  const images = imgs.data?.images ?? [];

  async function run(fn: () => Promise<void>, ok: string) {
    setBusy(true); setMsg(null);
    try {
      await fn();
      setMsg({ ok: true, text: ok });
    } catch (e) {
      const text = e instanceof Error && e.message === 'type' ? t('loginImgType')
        : e instanceof Error && e.message === 'too_large' ? t('loginImgTooLarge')
        : e instanceof ApiError ? (e.status === 400 && e.body.detail ? e.body.detail : t('errGeneric'))
        : t('errNetwork');
      setMsg({ ok: false, text });
    } finally {
      setBusy(false);
    }
  }

  const save = () => run(async () => {
    if (pick === null) return;
    res.setData(await api<{ background: number | string }>('PUT', '/api/admin/login-look', { background: pick }));
  }, t('loginLookSaved'));

  const upload = (file: File | undefined) => {
    if (!file) return;
    void run(async () => {
      if (!/^image\//.test(file.type)) throw new Error('type');
      const data = await shrink(file);
      const r = await api<{ image: Img }>('POST', '/api/admin/login-images', { name: file.name.replace(/\.[^.]+$/, ''), data });
      imgs.setData({ images: [...images, r.image] });
      setPick(r.image.id);
    }, t('loginImgAdded'));
  };

  const remove = (im: Img) => {
    setArmDel(null);
    void run(async () => {
      const look = await api<{ background: number | string }>('DELETE', `/api/admin/login-images/${encodeURIComponent(im.id)}`, {});
      imgs.setData({ images: images.filter((x) => x.id !== im.id) });
      res.setData(look);
      if (pick === im.id) setPick(asLook(look.background));
    }, t('loginImgDeleted'));
  };

  const option = (id: LookBg, title: string, sub: string, extra?: preact.ComponentChildren) => (
    <div class={`ll-option${pick === id ? ' on' : ''}`} key={String(id)}>
      <button type="button" role="radio" aria-checked={pick === id} class="ll-pick" data-testid={`ll-option-${id}`} onClick={() => { setPick(id); setMsg(null); }}>
        <span class="ll-thumb"><LookArt bg={id} class="ll-art" /></span>
        <span class="ll-name">{title}{current === id && <span class="role">{t('loginLookCurrent')}</span>}</span>
        <span class="muted small">{sub}</span>
      </button>
      {extra}
    </div>
  );

  return (
    <section data-testid="login-look">
      <PageHead title={t('navLoginLook')} intro={t('loginLookIntro')} />
      <PortalNameCard />
      <PortalLogoCard />
      {(res.error || imgs.error) && <LoadError message={(res.error ?? imgs.error)!} onRetry={() => { res.reload(); imgs.reload(); }} />}
      {pick !== null && (
        <>
          <div class="ll-actions">
            <button type="button" class="btn primary" data-testid="ll-save" disabled={busy || pick === current} onClick={() => void save()}>{t('loginLookSave')}</button>
            <label class={`btn${busy || images.length >= 10 ? ' disabled' : ''}`} data-testid="ll-upload-label">
              {t('loginImgUpload')}
              <input type="file" accept="image/png,image/jpeg,image/webp" hidden disabled={busy || images.length >= 10} data-testid="ll-upload"
                onChange={(e) => { upload(e.currentTarget.files?.[0]); e.currentTarget.value = ''; }} />
            </label>
            <span class="muted small">{t('loginImgHelp')}</span>
            {msg && <span class={msg.ok ? 'ok-text' : 'alert'} role="status">{msg.text}</span>}
          </div>
          <div class="ll-grid" role="radiogroup" aria-label={t('navLoginLook')}>
            {BACKGROUND_IDS.map((id) => option(id, `${id}. ${t(BACKGROUND_NAME[id])}`, t(BACKGROUND_TAGLINE[id])))}
            {images.map((im) => option(im.id, im.name, tf('loginImgUploaded', { when: fmtDateTime(im.uploadedAt, lang) }),
              armDel === im.id
                ? <button type="button" class="btn link danger ll-del" data-testid={`ll-confirm-delete-${im.id}`} disabled={busy} onClick={() => remove(im)}>{t('loginImgConfirmDelete')}</button>
                : <button type="button" class="btn link danger ll-del" data-testid={`ll-delete-${im.id}`} disabled={busy} onClick={() => setArmDel(im.id)}>{t('loginImgDelete')}</button>))}
          </div>
        </>
      )}
    </section>
  );
}
