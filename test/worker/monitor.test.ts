import { env, SELF } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashPassword } from '../../src/worker/auth';
import { all, one, run } from '../../src/worker/db';
import { app, type Env } from '../../src/worker/index';
import { MAX_ALERTS_PER_HOUR, placeOf, pruneLogs, recordError } from '../../src/worker/services/monitor';

type Json = Record<string, any>;
const json = async (r: Response): Promise<Json> => (await r.json()) as Json;

async function addUser(username: string, role: 'admin' | 'manager' = 'manager', active = 1): Promise<number> {
  const { hash, salt } = await hashPassword('password-123');
  return (await run(env.DB, `INSERT INTO users(username, name, pw_hash, pw_salt, role, active) VALUES (?, ?, ?, ?, ?, ?)`,
    username, `Name ${username}`, hash, salt, role, active)).lastRowId;
}
const login = (username: string, password = 'password-123') => SELF.fetch('http://x/api/auth/login', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.7', 'user-agent': 'UA Chrome' },
  body: JSON.stringify({ username, password }),
});
const sid = async (u: string) => /sid=([^;]+)/.exec((await login(u)).headers.get('set-cookie') ?? '')![1]!;
const api = (method: string, path: string, cookie: string, body?: unknown) => SELF.fetch(`http://x/api${path}`, {
  method, headers: { 'content-type': 'application/json', cookie: `sid=${cookie}` }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
});
const bells = () => all<{ user_id: number; text: string; link: string }>(env.DB, `SELECT user_id, text, link FROM notifications WHERE kind = 'error_alert' ORDER BY id`);
const fail = (message = 'boom', e: Env = env as Env) => recordError(e, { source: 'server', place: 'GET /api/x', error: new Error(message) });

beforeEach(async () => {
  for (const t of ['signin_log', 'error_log', 'notifications', 'email_log', 'sessions', 'login_failures', 'audit', 'users']) await run(env.DB, `DELETE FROM ${t}`);
  await run(env.DB, `DELETE FROM settings WHERE key = 'error_alert_emails_json'`);
});
afterEach(() => vi.restoreAllMocks());

describe('sign-in log', () => {
  const log = () => all<Json>(env.DB, `SELECT username, user_id, result, ip, agent FROM signin_log ORDER BY id`);

  it('records each result with the address and browser, never the password', async () => {
    const id = await addUser('sup1');
    const off = await addUser('gone', 'manager', 0);
    expect((await login('SUP1 ')).status).toBe(200);
    expect((await login('sup1', 'secret-guess')).status).toBe(401);
    expect((await login('gone')).status).toBe(401);
    expect((await login('MyPassw0rd!')).status).toBe(401);
    const from = { ip: '203.0.113.7', agent: 'UA Chrome' };
    expect(await log()).toEqual([
      { username: 'sup1', user_id: id, result: 'ok', ...from },
      { username: 'sup1', user_id: id, result: 'wrong_password', ...from },
      { username: 'gone', user_id: off, result: 'disabled', ...from },
      // A password typed as the username is not kept.
      { username: 'myp***', user_id: null, result: 'unknown_user', ...from },
    ]);
    expect(JSON.stringify(await all(env.DB, `SELECT * FROM signin_log`))).not.toMatch(/secret-guess|passw0rd/i);
  });

  it('writes one row when the account locks, not one per blocked try', async () => {
    await addUser('sup1');
    for (let i = 0; i < 5; i++) await login('sup1', 'no');
    for (let i = 0; i < 4; i++) expect((await login('sup1')).status).toBe(429);
    expect((await log()).map((r) => r.result)).toEqual([...Array(5).fill('wrong_password'), 'locked']);
  });

  it('a log that cannot be written does not stop the sign-in', async () => {
    await addUser('sup1');
    await run(env.DB, `ALTER TABLE signin_log RENAME TO signin_log_x`);
    try {
      expect((await login('sup1')).status).toBe(200);
    } finally {
      await run(env.DB, `ALTER TABLE signin_log_x RENAME TO signin_log`);
    }
  });

  it('is for administrators; filters and pages', async () => {
    await addUser('admin', 'admin');
    await addUser('sup1');
    const mgr = await sid('sup1');
    for (const p of ['/admin/signins', '/admin/errors']) expect((await api('GET', p, mgr)).status).toBe(403);
    await login('sup1', 'no');
    const a = await sid('admin');
    const failed = await json(await api('GET', '/admin/signins?failed=1', a));
    expect(failed.rows).toMatchObject([{ username: 'sup1', name: 'Name sup1', result: 'wrong_password' }]);
    expect((await json(await api('GET', '/admin/signins?user=ADM', a))).rows).toHaveLength(1);
    const p1 = await json(await api('GET', '/admin/signins?limit=2', a));
    expect(p1.rows).toHaveLength(2);
    const p2 = await json(await api('GET', `/admin/signins?limit=2&before=${p1.nextBefore}`, a));
    expect(p2.rows).toHaveLength(1);
    expect(p2.nextBefore).toBeNull();
  });
});

describe('error log and alerts', () => {
  it('counts a repeated error and alerts the active admins once', async () => {
    const admin = await addUser('admin', 'admin');
    await addUser('old', 'admin', 0);
    await addUser('sup1');
    await Promise.all([fail('row 12 broke'), fail('row 77 broke')]);
    await fail('row 5 broke');
    expect(await all(env.DB, `SELECT count, message FROM error_log`)).toEqual([{ count: 3, message: 'row 5 broke' }]);
    const b = await bells();
    expect(b.map((x) => x.user_id)).toEqual([admin]);
    expect(b[0]!.link).toBe('/admin/monitoring');
    expect(JSON.parse(b[0]!.text).en).toContain('GET /api/x');
  });

  it('alerts again after a day, or when it returns after being fixed', async () => {
    await addUser('admin', 'admin');
    const a = await sid('admin');
    await fail();
    await run(env.DB, `UPDATE error_log SET alerted_at = ?`, new Date(Date.now() - 25 * 3600_000).toISOString());
    await fail();
    expect(await bells()).toHaveLength(2);
    const { rows } = await json(await api('GET', '/admin/errors', a));
    expect((await api('POST', `/admin/errors/${rows[0].id}/fixed`, a)).status).toBe(200);
    expect(await json(await api('GET', '/admin/errors', a))).toMatchObject({ open: 0, rows: [{ count: 2 }] });
    await fail();
    expect(await bells()).toHaveLength(3);
    expect((await json(await api('GET', '/admin/errors', a))).open).toBe(1);
    expect((await api('POST', '/admin/errors/99999/fixed', a)).status).toBe(404);
  });

  it('keeps recording but stops alerting past the hourly limit', async () => {
    await addUser('admin', 'admin');
    for (let i = 0; i < MAX_ALERTS_PER_HOUR + 3; i++) await fail(`error ${String.fromCharCode(97 + i)}`);
    expect(await bells()).toHaveLength(MAX_ALERTS_PER_HOUR);
    expect((await one<{ n: number }>(env.DB, `SELECT COUNT(*) AS n FROM error_log`))!.n).toBe(MAX_ALERTS_PER_HOUR + 3);
  });

  it('emails the saved addresses; a failed email reaches the list and the bell without looping', async () => {
    await addUser('admin', 'admin');
    const a = await sid('admin');
    expect((await api('PUT', '/admin/error-alerts', a, { emails: ['not-an-email'] })).status).toBe(400);
    expect(await json(await api('PUT', '/admin/error-alerts', a, { emails: [' IT@Example.com ', 'it@example.com'] }))).toEqual({ emails: ['it@example.com'] });
    const mail: Env = { ...(env as Env), BREVO_API_KEY: 'k', MAIL_FROM: 'f@example.com', APP_URL: 'https://app.test' };
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 201 }));
    await fail('first', mail);
    await fail('first', mail);
    expect(spy).toHaveBeenCalledTimes(1);
    const sent = JSON.parse((spy.mock.calls[0]![1] as RequestInit).body as string);
    expect(sent.to).toEqual([{ email: 'it@example.com' }]);
    expect(sent.htmlContent).toContain('https://app.test/admin/monitoring');
    spy.mockResolvedValue(new Response('no', { status: 500 }));
    await fail('second', mail);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(await all(env.DB, `SELECT message FROM error_log WHERE source = 'email'`)).toEqual([{ message: 'Email could not be sent (failed:500)' }]);
    expect(await bells()).toHaveLength(3);
  });

  it('records a server failure and a screen error, with who met it', async () => {
    await addUser('admin', 'admin');
    const sup = await addUser('sup1');
    const a = await sid('admin');
    const s = await sid('sup1');
    await run(env.DB, `ALTER TABLE departments RENAME TO departments_x`);
    try {
      expect((await api('GET', '/admin/departments', a)).status).toBe(500);
    } finally {
      await run(env.DB, `ALTER TABLE departments_x RENAME TO departments`);
    }
    expect((await api('POST', '/my/screen-error', s, { message: 'TypeError: x is undefined', path: '/m/12/n/7?a=1' })).status).toBe(200);
    expect((await api('POST', '/my/screen-error', s, {})).status).toBe(400);
    expect((await api('POST', '/my/screen-error', 'nobody', { message: 'x', path: '/' })).status).toBe(401);
    expect(await all(env.DB, `SELECT source, place, user_id FROM error_log ORDER BY id`)).toMatchObject([
      { source: 'server', place: 'GET /api/admin/departments' }, { source: 'browser', place: '/m/:id/n/:id', user_id: sup },
    ]);
  });

  it('records failures outside the shared handler, without the reason in the answer', async () => {
    const real = env.DB;
    const DB = new Proxy(real, { get: (o, k) => {
      if (k === 'prepare') return (q: string) => { if (q.includes('FROM sessions')) throw new Error('db gone'); return o.prepare(q); };
      const v = Reflect.get(o, k);
      return typeof v === 'function' ? v.bind(o) : v;
    } });
    const res = await app.request('/api/me', { headers: { cookie: 'sid=x' } }, { ...env, DB } as Env);
    expect(res.status).toBe(500);
    expect(await json(res)).toEqual({ error: 'server_error' });
    expect(await all(real, `SELECT place, message FROM error_log`)).toEqual([{ place: 'GET /api/me', message: 'db gone' }]);
  });

  it('the test alert rings the bell and leaves no error', async () => {
    await addUser('admin', 'admin');
    expect((await api('POST', '/admin/error-alerts/test', await sid('admin'))).status).toBe(200);
    expect(await bells()).toHaveLength(1);
    expect(await all(env.DB, `SELECT id FROM error_log`)).toHaveLength(0);
  });

  it('groups places and removes rows older than 180 days', async () => {
    expect(placeOf('/api/cycle/ops/2026-12/heads/4?x=1')).toBe('/api/cycle/ops/:id/heads/:id');
    await fail();
    await run(env.DB, `INSERT INTO signin_log(at, username, result) VALUES (?, 'a', 'ok')`, new Date().toISOString());
    await pruneLogs(env.DB, new Date(Date.now() + 179 * 86400_000));
    expect(await all(env.DB, `SELECT id FROM error_log`)).toHaveLength(1);
    await pruneLogs(env.DB, new Date(Date.now() + 181 * 86400_000));
    expect(await all(env.DB, `SELECT id FROM error_log UNION ALL SELECT id FROM signin_log`)).toHaveLength(0);
  });
});
