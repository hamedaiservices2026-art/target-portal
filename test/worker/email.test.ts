import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { all, run } from '../../src/worker/db';
import { notifyDeptComplete, notifyTurnOpened, queueMail, sendDeadlineReminders, sendMail, targetTable } from '../../src/worker/email';
import { departmentComplete, turnOpened } from '../../src/worker/emailTemplates';
import type { Env } from '../../src/worker/index';

const msg = { to: 'a@example.com', subject: 'S', text: 't', html: '<p>t</p>' };
const cfg = (extra: Partial<Env> = {}): Env => ({ ...env, BREVO_API_KEY: 'k', MAIL_FROM: 'from@gmail.com', APP_URL: 'https://app.test', ...extra });
const logRows = () => all<{ to_addr: string; subject: string; result: string }>(env.DB, `SELECT to_addr, subject, result FROM email_log ORDER BY id`);

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  for (const t of ['email_log', 'month_nodes', 'month_depts', 'months', 'nodes', 'departments', 'users']) await run(env.DB, `DELETE FROM ${t}`);
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 201 }));
});
afterEach(() => vi.restoreAllMocks());

async function seed(deadline: string, statuses: string[]) {
  await run(env.DB, `INSERT INTO departments(id, code, name) VALUES (1, 'D', 'Dept')`);
  await run(env.DB, `INSERT INTO months(id, period, deadline, packs_json, created_at) VALUES (1, '2026-11', ?, '[]', 'x')`, deadline);
  await run(env.DB, `INSERT INTO users(id, username, name, email, pw_hash, pw_salt, role, lang) VALUES (1, 'adm', 'Admin', 'adm@e.com', 'h', 's', 'admin', 'en')`);
  await run(env.DB, `INSERT INTO users(id, username, name, email, pw_hash, pw_salt, role, lang) VALUES (2, 'noem', 'NoEmail', NULL, 'h', 's', 'manager', 'en')`);
  for (const [i, st] of statuses.entries()) {
    const id = i + 10;
    await run(env.DB, `INSERT INTO users(id, username, name, email, pw_hash, pw_salt, role, lang) VALUES (?, ?, ?, ?, 'h', 's', 'manager', 'ar')`, id, `m${id}`, `Mgr${id}`, `m${id}@e.com`);
    await run(env.DB, `INSERT INTO month_nodes(month_id, node_id, dept_id, name, manager_user_id, status) VALUES (1, ?, 1, ?, ?, ?)`, id, `Node${id}`, id, st);
  }
}

describe('sendMail', () => {
  it('without a key only logs', async () => {
    expect(await sendMail({ ...env } as Env, msg)).toBe('logged');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await logRows()).toEqual([{ to_addr: 'a@example.com', subject: 'S', result: 'logged' }]);
  });

  it('posts to Brevo and reports sent', async () => {
    expect(await sendMail(cfg(), msg)).toBe('sent');
    const [url, init] = fetchSpy.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe('https://api.brevo.com/v3/smtp/email');
    expect((init.headers as Record<string, string>)['api-key']).toBe('k');
    expect(JSON.parse(init.body as string)).toMatchObject({
      sender: { email: 'from@gmail.com', name: 'Target Management' }, to: [{ email: 'a@example.com' }], replyTo: { email: 'from@gmail.com' },
      subject: 'S', htmlContent: '<p>t</p>', textContent: 't',
    });
    expect((await logRows())[0]!.result).toBe('sent');
  });

  it('Microsoft 365 set up: signs in once, then sends from the company mailbox through Graph', async () => {
    fetchSpy.mockImplementation(async (u: unknown) => (String(u).includes('login.microsoftonline.com')
      ? new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 })
      : new Response(null, { status: 202 })));
    const ms = cfg({ BREVO_API_KEY: undefined, MS_TENANT_ID: 'ten', MS_CLIENT_ID: 'cli', MS_CLIENT_SECRET: 'sec', MAIL_FROM: 'targets@company.test' });
    expect(await sendMail(ms, msg)).toBe('sent');
    expect(await sendMail(ms, { ...msg, to: 'b@example.com' })).toBe('sent');
    const urls = (fetchSpy.mock.calls as unknown[][]).map((c) => String(c[0]));
    expect(urls.filter((u: string) => u.includes('login.microsoftonline.com/ten/'))).toHaveLength(1);
    const send = (fetchSpy.mock.calls as unknown[][]).find((c) => String(c[0]) === 'https://graph.microsoft.com/v1.0/users/targets%40company.test/sendMail')!;
    expect((send[1] as RequestInit).headers).toMatchObject({ authorization: 'Bearer tok' });
    expect(JSON.parse((send[1] as RequestInit).body as string)).toMatchObject({ message: { subject: 'S', body: { contentType: 'HTML', content: '<p>t</p>' }, toRecipients: [{ emailAddress: { address: 'a@example.com' } }] } });
    expect((await logRows()).map((r) => r.result)).toEqual(['sent', 'sent']);
  });

  it('Microsoft 365 sign-in refused: failed with the reason, never throws', async () => {
    fetchSpy.mockResolvedValue(new Response('no', { status: 401 }));
    expect(await sendMail(cfg({ MS_TENANT_ID: 'other', MS_CLIENT_ID: 'x', MS_CLIENT_SECRET: 'y' }), msg)).toBe('failed');
    expect((await logRows())[0]!.result).toBe('failed:token:401');
  });

  it('a 500 is failed and does not throw', async () => {
    fetchSpy.mockResolvedValue(new Response('no', { status: 500 }));
    expect(await sendMail(cfg(), msg)).toBe('failed');
    expect((await logRows())[0]!.result).toBe('failed:500');
  });

  it('a network error is failed; queueMail never throws', async () => {
    fetchSpy.mockRejectedValue(new Error('down'));
    await expect(queueMail(cfg(), msg)).resolves.toBeUndefined();
    expect((await logRows())[0]!.result).toBe('failed:error');
  });

  it('a timeout is logged as failed:timeout, without secrets', async () => {
    fetchSpy.mockRejectedValue(new DOMException('t', 'TimeoutError'));
    await sendMail(cfg(), msg);
    expect((await logRows())[0]!.result).toBe('failed:timeout');
  });
});

describe('templates', () => {
  it('is in English only and escapes values', () => {
    const m = turnOpened({ name: '<b>x</b>', period: '2026-11', nodeName: 'N&M', deadline: '2026-11-20', link: 'https://a/m/1/n/2' });
    expect(m.subject).toBe('November 2026 target: N&M');
    expect(m.html).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(m.html).toContain('N&amp;M');
    expect(m.text).toContain('https://a/m/1/n/2');
    expect(m.subject + m.text + m.html).not.toMatch(/[\u0600-\u06ff]/);
    expect(turnOpened({ name: 'x', period: 'p', nodeName: 'n', deadline: null, link: null }).text).not.toContain('http');
    expect(departmentComplete({ period: 'p', deptName: 'd', link: null }).subject).toContain('d');
  });
});

describe('hooks', () => {
  it('turn opened emails the manager with a link; skips managers without email', async () => {
    await seed('2026-11-20', ['in_progress']);
    await run(env.DB, `INSERT INTO month_nodes(month_id, node_id, dept_id, name, manager_user_id, status) VALUES (1, 99, 1, 'NoMail', 2, 'in_progress')`);
    await notifyTurnOpened(cfg(), 1, [10, 99]);
    const rows = await logRows();
    expect(rows.map((r) => r.to_addr)).toEqual(['m10@e.com']);
    const body = JSON.parse((fetchSpy.mock.calls[0]![1] as RequestInit).body as string);
    expect(body.textContent).toContain('https://app.test/m/1/n/10');
  });

  it('the admin addresses get one confirmation when a manager submits: who was emailed, who has no email, and the numbers', async () => {
    await seed('2026-11-20', ['submitted', 'in_progress']);
    await run(env.DB, `INSERT INTO month_nodes(month_id, node_id, dept_id, name, manager_user_id, status) VALUES (1, 99, 1, 'NoMail', 2, 'in_progress')`);
    await run(env.DB, `UPDATE month_nodes SET parent_id = 10, baseline_json = '{"l:1":{"A":7},"l:2":{"A":3}}' WHERE node_id IN (11, 99)`);
    await run(env.DB, `INSERT INTO settings(key, value) VALUES ('mail_copy_json', '["x@e.com","y@e.com"]') ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
    await notifyTurnOpened(cfg(), 1, [11, 99]);
    await run(env.DB, `DELETE FROM settings WHERE key = 'mail_copy_json'`);
    const rows = await logRows();
    expect(rows.map((r) => r.to_addr)).toEqual(['m11@e.com', 'x@e.com', 'y@e.com']);
    expect(rows[1]!.subject).toBe('November 2026 targets emailed: 1 of 2, after Node10 (Mgr10) submitted');
    const body = JSON.parse((fetchSpy.mock.calls[1]![1] as RequestInit).body as string);
    expect(body.textContent).toContain('Mgr11 | Node11 | m11@e.com | 10 | Sent');
    expect(body.textContent).toContain('NoEmail | NoMail |  | 10 | NOT sent: no email address');
    expect(body.textContent).toContain('Total: 20 cases (Node11: 10, NoMail: 10)');
  });

  it('department complete goes to active admins with an email', async () => {
    await seed('2026-11-20', []);
    await notifyDeptComplete(cfg(), 1, 1);
    expect((await logRows()).map((r) => r.to_addr)).toEqual(['adm@e.com']);
  });

  it('a failing database never throws', async () => {
    await expect(notifyTurnOpened({ ...env, DB: undefined as never } as Env, 1, [1])).resolves.toBeUndefined();
  });
});

describe('fan-out', () => {
  async function seedMany(n: number) {
    await seed('2026-11-20', []);
    for (let i = 0; i < n; i++) {
      const id = 100 + i;
      await run(env.DB, `INSERT INTO users(id, username, name, email, pw_hash, pw_salt, role) VALUES (?, ?, ?, ?, 'h', 's', 'manager')`, id, `u${id}`, `U${id}`, `u${id}@e.com`);
      await run(env.DB, `INSERT INTO month_nodes(month_id, node_id, dept_id, name, manager_user_id, status) VALUES (1, ?, 1, ?, ?, 'in_progress')`, id, `N${id}`, id);
    }
    return Array.from({ length: n }, (_, i) => 100 + i);
  }

  it('sends concurrently and writes one email_log INSERT', async () => {
    const ids = await seedMany(5);
    let inFlight = 0; let peak = 0;
    fetchSpy.mockImplementation(async () => {
      peak = Math.max(peak, ++inFlight);
      await new Promise((r) => setTimeout(r, 20));
      inFlight--;
      return new Response('{}', { status: 201 });
    });
    const inserts: string[] = [];
    const db = new Proxy(env.DB, { get: (t, k) => k === 'prepare'
      ? (sql: string) => { if (/INSERT INTO email_log/.test(sql)) inserts.push(sql); return t.prepare(sql); }
      : (t as any)[k].bind?.(t) ?? (t as any)[k] });
    await notifyTurnOpened(cfg({ DB: db as D1Database }), 1, ids);
    expect(peak).toBe(5);
    expect(inserts).toHaveLength(1);
    expect(await logRows()).toHaveLength(5);
  });

  it('with defer the call returns before a slow fetch resolves', async () => {
    const ids = await seedMany(2);
    const releases: (() => void)[] = [];
    fetchSpy.mockImplementation(() => new Promise((r) => { releases.push(() => r(new Response('{}', { status: 201 }))); }));
    const pending: Promise<unknown>[] = [];
    await notifyTurnOpened(cfg({ defer: (p) => { pending.push(p); } }), 1, ids);
    expect(await logRows()).toHaveLength(0);
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
    releases.forEach((r) => r());
    await Promise.all(pending);
    await vi.waitFor(async () => expect(await logRows()).toHaveLength(2));
  });
});

describe('sendDeadlineReminders', () => {
  // 2026-11-19T22:00Z = 2026-11-20 01:00 Riyadh, so tomorrow is 2026-11-21.
  const now = new Date('2026-11-19T22:00:00Z');

  it('emails only in_progress managers, only when the deadline is tomorrow in Riyadh', async () => {
    await seed('2026-11-21', ['in_progress', 'submitted', 'waiting']);
    expect(await sendDeadlineReminders(env.DB, cfg(), now)).toBe(1);
    expect((await logRows()).map((r) => r.to_addr)).toEqual(['m10@e.com']);
  });

  it('sends nothing on other days', async () => {
    await seed('2026-11-21', ['in_progress']);
    expect(await sendDeadlineReminders(env.DB, cfg(), new Date('2026-11-19T20:00:00Z'))).toBe(0);
    expect(await sendDeadlineReminders(env.DB, cfg(), new Date('2026-11-21T05:00:00Z'))).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('target table in the turn email', () => {
  it('has a row per pack under its category and a column per route, with totals', () => {
    const ctx = {
      packs: [{ code: 'A', grp: 'CSD' }, { code: 'B', grp: 'CSD' }, { code: 'W', grp: 'Water' }, { code: 'Z', grp: 'Water' }],
      child: new Map([['1|l:1', { label: 'R10', sub: '5001' }], ['1|l:2', { label: 'R2', sub: '' }]]),
    };
    const t = targetTable(JSON.stringify({ 'l:1': { A: 10, W: 5 }, 'l:2': { A: 2, B: 1, NEW: 4 } }), ctx, 1)!;
    expect(t.by).toBe('route');
    expect(t.cols.map((c) => c.label)).toEqual(['R2', 'R10']);
    expect(t.rows.map((r) => [r.label, r.total, ...r.cells])).toEqual([
      ['CSD total', 13, 3, 10], ['A', 12, 2, 10], ['B', 1, 1, 0], ['Water total', 5, 0, 5], ['W', 5, 0, 5], ['LRB-Others total', 4, 4, 0], ['NEW', 4, 4, 0], ['Total', 22, 7, 15],
    ]);
    const m = turnOpened({ name: 'N', period: '2026-12', nodeName: 'Sup A', deadline: '2026-12-05', link: 'https://x/m/1/n/2', table: t });
    expect(m.text).toContain('Total: 22 cases (R2: 7, R10: 15)');
    expect(m.text).toContain('by pack and by route');
    expect(m.text).toContain('Deadline to finalize: 2026-12-05');
    expect(m.html).toContain('href="https://x/m/1/n/2"');
    expect(targetTable(null, ctx, 1)).toBeNull();
  });
});
