import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { all, run } from '../../src/worker/db';
import { setUserEmails } from '../../src/worker/services/mailSettings';

// The users import writes any number of users in a few statements (a request may run only a few dozen).
beforeEach(async () => {
  await run(env.DB, `DELETE FROM audit`);
  await run(env.DB, `DELETE FROM users`);
  for (let i = 1; i <= 120; i++) {
    await run(env.DB, `INSERT INTO users(id, username, name, email, pw_hash, pw_salt, role, lang) VALUES (?, ?, ?, ?, 'h', 's', 'manager', 'en')`, i, `u${i}`, `User ${i}`, i <= 10 ? `old${i}@e.com` : null);
  }
});
const mails = async () => Object.fromEntries((await all<{ username: string; email: string | null }>(env.DB, `SELECT username, email FROM users`)).map((r) => [r.username, r.email]));
const rows = Array.from({ length: 120 }, (_, i) => ({ username: `u${i + 1}`, email: `new${i + 1}@e.com`, empId: `E${i + 1}` }));

describe('users import', () => {
  it('Update: 120 users in one go; the 10 with an email keep it', async () => {
    const r = await setUserEmails(env.DB, 1, { rows, mode: 'add' });
    expect(r.matched).toBe(120);
    expect(r.kept).toBe(10);
    const m = await mails();
    expect(m.u1).toBe('old1@e.com');
    expect(m.u11).toBe('new11@e.com');
    expect(m.u120).toBe('new120@e.com');
    expect((await all<{ n: number }>(env.DB, `SELECT COUNT(*) AS n FROM users WHERE employee_id LIKE 'E%'`))[0]!.n).toBe(120);
  });

  it('Replace overwrites; Start over clears the rest', async () => {
    await setUserEmails(env.DB, 1, { rows: rows.slice(0, 50), mode: 'replace' });
    expect((await mails()).u1).toBe('new1@e.com');
    await setUserEmails(env.DB, 1, { rows: rows.slice(0, 1), mode: 'reset' });
    const m = await mails();
    expect(m.u1).toBe('new1@e.com');
    expect(m.u2).toBeNull();
    expect(m.u11).toBeNull();
  });
});
