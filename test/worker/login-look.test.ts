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
  await run(env.DB, `DELETE FROM settings WHERE key = 'login_look_json'`);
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
});
