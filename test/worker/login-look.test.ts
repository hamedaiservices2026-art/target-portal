import { env, SELF } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { hashPassword } from '../../src/worker/auth';
import { run } from '../../src/worker/db';

async function addUser(username: string, role: 'admin' | 'manager'): Promise<void> {
  const { hash, salt } = await hashPassword('pass-12345');
  await run(env.DB, `INSERT INTO users(username, name, pw_hash, pw_salt, role, lang, active) VALUES (?, ?, ?, ?, ?, 'en', 1)`, username, username, hash, salt, role);
}

async function sid(username: string): Promise<string> {
  const res = await SELF.fetch('http://x/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password: 'pass-12345' }),
  });
  expect(res.status).toBe(200);
  return /(?:^|,\s*)sid=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')![1]!;
}

const put = (s: string, body: unknown) => SELF.fetch('http://x/api/admin/login-look', {
  method: 'PUT', headers: { 'content-type': 'application/json', cookie: `sid=${s}` }, body: JSON.stringify(body),
});
const look = async () => (await SELF.fetch('http://x/api/login-look')).json();

beforeEach(async () => {
  for (const t of ['audit', 'sessions', 'login_failures', 'users']) await run(env.DB, `DELETE FROM ${t}`);
  await run(env.DB, `DELETE FROM settings WHERE key = 'login_look_json' OR key LIKE 'login_image:%'`);
  await addUser('adm', 'admin');
  await addUser('mgr', 'manager');
});

describe('sign-in page background', () => {
  it('is public and defaults to background 1', async () => {
    expect(await look()).toEqual({ background: 1 });
  });

  it('the admin changes it for everyone, and it is audited', async () => {
    const res = await put(await sid('adm'), { background: 4 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ background: 4 });
    expect(await look()).toEqual({ background: 4 }); // no cookie: what every user sees
    const audit = await env.DB.prepare(`SELECT COUNT(*) AS n FROM audit WHERE action = 'login_look.set'`).first<{ n: number }>();
    expect(audit?.n).toBe(1);
  });

  it('refuses a background that does not exist', async () => {
    const s = await sid('adm');
    for (const background of [0, 6, '2', null]) expect((await put(s, { background })).status).toBe(400);
    expect(await look()).toEqual({ background: 1 });
  });

  it('only the admin can change it', async () => {
    expect((await put(await sid('mgr'), { background: 2 })).status).toBe(403);
    expect((await SELF.fetch('http://x/api/admin/login-look', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{"background":2}' })).status).toBe(401);
    expect(await look()).toEqual({ background: 1 });
  });

  it('the admin uploads an image, uses it, and deleting it goes back to design 1', async () => {
    const s = await sid('adm');
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const post = (body: unknown, who = s) => SELF.fetch('http://x/api/admin/login-images', {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: `sid=${who}` }, body: JSON.stringify(body),
    });
    expect((await post({ name: 'x', data: 'data:text/html;base64,PGgxPg==' })).status).toBe(400);
    expect((await post({ name: 'x', data: `data:image/png;base64,${png}` }, await sid('mgr'))).status).toBe(403);
    const added = await post({ name: 'Team photo', data: `data:image/png;base64,${png}` });
    expect(added.status).toBe(201);
    const { image } = (await added.json()) as { image: { id: string; name: string } };
    expect(image.name).toBe('Team photo');

    const list = await (await SELF.fetch('http://x/api/admin/login-images', { headers: { cookie: `sid=${s}` } })).json();
    expect(list).toEqual({ images: [expect.objectContaining({ id: image.id, name: 'Team photo' })] });

    const file = await SELF.fetch(`http://x/api/login-image/${image.id}`); // public
    expect(file.status).toBe(200);
    expect(file.headers.get('content-type')).toBe('image/png');
    expect(new Uint8Array(await file.arrayBuffer()).slice(1, 4)).toEqual(new Uint8Array([80, 78, 71])); // "PNG"

    expect((await put(s, { background: image.id })).status).toBe(200);
    expect(await look()).toEqual({ background: image.id });

    const del = await SELF.fetch(`http://x/api/admin/login-images/${image.id}`, { method: 'DELETE', headers: { 'content-type': 'application/json', cookie: `sid=${s}` }, body: '{}' });
    expect(del.status).toBe(200);
    expect(await look()).toEqual({ background: 1 });
    expect((await SELF.fetch(`http://x/api/login-image/${image.id}`)).status).toBe(404);
    expect((await put(s, { background: image.id })).status).toBe(400);
  });
});

describe('portal name', () => {
  const putName = (s: string, body: unknown) => SELF.fetch('http://x/api/admin/portal-name', {
    method: 'PUT', headers: { 'content-type': 'application/json', cookie: `sid=${s}` }, body: JSON.stringify(body),
  });
  const name = async () => (await SELF.fetch('http://x/api/portal-name')).json();

  it('is public, set by the admin only, trimmed, and empty goes back to the built-in name', async () => {
    await run(env.DB, `DELETE FROM settings WHERE key = 'portal_name_json'`);
    expect(await name()).toEqual({ en: '', ar: '', logo: null });
    expect((await putName(await sid('mgr'), { en: 'X' })).status).toBe(403);
    expect((await putName(await sid('adm'), { en: 'x'.repeat(61) })).status).toBe(400);
    const res = await putName(await sid('adm'), { en: '  QA   Portal ', ar: 'بوابة' });
    expect(res.status).toBe(200);
    expect(await name()).toEqual({ en: 'QA Portal', ar: 'بوابة', logo: null });
    await putName(await sid('adm'), { en: '', ar: '' });
    expect(await name()).toEqual({ en: '', ar: '', logo: null });
  });

  it('the logo: uploaded by the admin, public, kept when the name changes, removed again', async () => {
    const putLogo = (s: string, body: unknown) => SELF.fetch('http://x/api/admin/portal-logo', {
      method: 'PUT', headers: { 'content-type': 'application/json', cookie: `sid=${s}` }, body: JSON.stringify(body),
    });
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    expect((await putLogo(await sid('mgr'), { data: png })).status).toBe(403);
    expect((await putLogo(await sid('adm'), { data: 'data:text/html;base64,AAAA' })).status).toBe(400);
    const r = await (await putLogo(await sid('adm'), { data: png })).json() as { logo: string };
    expect(r.logo).toMatch(/^[a-z0-9]{6,24}$/);
    const img = await SELF.fetch(`http://x/api/portal-logo/${r.logo}`);
    expect([img.status, img.headers.get('content-type')]).toEqual([200, 'image/png']);
    await img.arrayBuffer();
    await putName(await sid('adm'), { en: 'QA', ar: '' });
    expect(((await name()) as { logo: string }).logo).toBe(r.logo);
    expect(await (await putLogo(await sid('adm'), { data: null })).json()).toEqual({ en: 'QA', ar: '', logo: null });
    const gone = await SELF.fetch(`http://x/api/portal-logo/${r.logo}`);
    expect(gone.status).toBe(404);
    await gone.arrayBuffer();
  });
});
