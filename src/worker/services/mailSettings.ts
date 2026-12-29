// Admin › Cycle setup › Emails: turn the target emails on or off, see whether
// the mail service is set up, and load each person's email address.
import { all, batch, one } from '../db';
import { confirmTargetMails, copyEmails, mailReady, saveCopyEmails, sendTargetMails, TARGET_MAIL_GROUP } from '../email';
import type { Env } from '../index';
import { mailServerDto, type MailServerDto } from './mailServer';
import { auditStatement } from './audit';
import { bad, type Obj } from './masters';

export type MailStatus = { on: boolean; configured: boolean; appUrl: boolean; withEmail: number; accounts: number; server: MailServerDto; copy: string[] };

export async function mailStatus(db: D1Database, env: Env): Promise<MailStatus> {
  const [r, n, configured, server, copy] = await Promise.all([
    one<{ value: string }>(db, `SELECT value FROM settings WHERE key = 'mail_on'`),
    one<{ a: number; e: number }>(db, `SELECT COUNT(*) AS a, SUM(CASE WHEN email IS NOT NULL AND email <> '' THEN 1 ELSE 0 END) AS e FROM users WHERE deleted_at IS NULL AND active = 1`),
    mailReady(env),
    mailServerDto(db),
    copyEmails(db),
  ]);
  return { on: r?.value !== '0', configured, server, copy, appUrl: !!env.APP_URL, withEmail: n?.e ?? 0, accounts: n?.a ?? 0 };
}

export async function setMailOn(db: D1Database, actorId: number, body: Obj): Promise<{ on: boolean }> {
  if (typeof body.on !== 'boolean') throw bad('on must be true or false');
  await batch(db, [
    db.prepare(`INSERT INTO settings(key, value) VALUES ('mail_on', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(body.on ? '1' : '0'),
    auditStatement(db, actorId, 'mail.on', {}, { on: body.on }),
  ]);
  return { on: body.on };
}

/** body: {monthId, nodeIds}: emails their target to these people now. */
export async function mailTargets(db: D1Database, env: Env, actorId: number, body: Obj) {
  const monthId = body.monthId;
  const ids = Array.isArray(body.nodeIds) ? body.nodeIds : [];
  if (typeof monthId !== 'number' || !Number.isInteger(monthId)) throw bad('monthId must be a number');
  if (!ids.length || ids.length > TARGET_MAIL_GROUP || !ids.every((x) => typeof x === 'number' && Number.isInteger(x))) throw bad(`nodeIds: 1 to ${TARGET_MAIL_GROUP} numbers`);
  if (!(await mailReady(env))) throw bad('mail_none');
  const at = new Date().toISOString();
  const results = await sendTargetMails(env, monthId, ids as number[]);
  const sent = results.filter((r) => r.sent).length;
  await auditStatement(db, actorId, 'mail.targets', { monthId }, { sent, failed: results.length - sent }).run();
  return { results, at };
}

/** body: {monthId, nodeIds, since}: the confirmation to the admins' addresses once every group was sent. */
export async function confirmTargets(env: Env, body: Obj): Promise<{ to: number }> {
  const { monthId, nodeIds, since } = body;
  if (typeof monthId !== 'number' || !Number.isInteger(monthId)) throw bad('monthId must be a number');
  if (!Array.isArray(nodeIds) || !nodeIds.length || nodeIds.length > 5000 || !nodeIds.every((x) => typeof x === 'number' && Number.isInteger(x))) throw bad('nodeIds must be a list of numbers');
  if (typeof since !== 'string' || !/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(since)) throw bad('since must be a time');
  return { to: await confirmTargetMails(env, monthId, nodeIds as number[], since) };
}

const MAX_COPY = 10;
/** body: {emails}: the addresses that get a confirmation each time targets are emailed; empty: none. */
export async function setCopyEmails(db: D1Database, actorId: number, body: Obj): Promise<{ emails: string[] }> {
  if (!Array.isArray(body.emails) || !body.emails.every((x) => typeof x === 'string')) throw bad('emails must be a list of addresses');
  const emails = [...new Set((body.emails as string[]).map((x) => x.trim().toLowerCase()).filter(Boolean))];
  if (emails.length > MAX_COPY) throw bad(`at most ${MAX_COPY} addresses`);
  const wrong = emails.find((x) => x.length > 254 || !/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(x));
  if (wrong) throw bad(`not an email address: ${wrong.slice(0, 100)}`);
  await batch(db, [saveCopyEmails(db, emails), auditStatement(db, actorId, 'mail.copy', {}, { emails })]);
  return { emails };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * The users import (Admin › Users, and Cycle setup › Emails). body.rows: [{username?, id?, name?, email?, empId?}],
 * matched to an account by username, else employee ID, else name. body.mode:
 * - 'add' (default): keep what an account has; only empty emails / employee IDs are filled;
 * - 'replace': the file's values win where the file has one;
 * - 'reset': every email is cleared first, then the file's emails (and employee IDs) are loaded.
 */
export async function setUserEmails(db: D1Database, actorId: number, body: Obj): Promise<{ matched: number; kept: number; notFound: string[]; invalid: string[] }> {
  const rows = Array.isArray(body.rows) ? body.rows : [];
  if (rows.length > 5000) throw bad('at most 5000 rows');
  const mode = body.mode === 'replace' || body.mode === 'reset' ? body.mode : 'add';
  const users = await all<{ id: number; username: string; name: string; employee_id: string | null; email: string | null }>(db, `SELECT id, username, name, employee_id, email FROM users WHERE deleted_at IS NULL`);
  const norm = (x: string) => x.trim().toLowerCase().replace(/\s+/g, ' ');
  const byUser = new Map(users.map((u) => [u.username.trim().toLowerCase(), u]));
  const byEmp = new Map(users.filter((u) => u.employee_id).map((u) => [u.employee_id!.trim(), u]));
  const byName = new Map(users.map((u) => [norm(u.name), u]));
  const takenIds = new Map(users.filter((u) => u.employee_id).map((u) => [u.employee_id!.trim(), u.id]));
  const setMail = new Map<number, string>();
  const setEmp = new Map<number, string>();
  const notFound: string[] = [];
  const invalid: string[] = [];
  let kept = 0;
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');
  for (const raw of rows) {
    const o = raw as Obj;
    const email = str(o.email);
    const empId = str(o.empId);
    const username = str(o.username);
    const idv = str(o.id);
    const name = str(o.name);
    const who = username || idv || name || email;
    if (!email && !empId) continue;
    if (email && (!EMAIL_RE.test(email) || email.length > 254)) { invalid.push(who); continue; }
    const u = (username && byUser.get(username.toLowerCase())) || (idv && byEmp.get(idv)) || (empId && byEmp.get(empId)) || (name && byName.get(norm(name))) || null;
    if (!u) { notFound.push(who); continue; }
    if (email) {
      if (mode === 'add' && u.email) kept++;
      else { setMail.set(u.id, email); }
    }
    if (empId && empId !== (u.employee_id ?? '').trim()) {
      const owner = takenIds.get(empId);
      if (owner !== undefined && owner !== u.id) invalid.push(`${who} (ID ${empId})`);
      else if (mode === 'add' && u.employee_id) kept++;
      else { setEmp.set(u.id, empId); takenIds.set(empId, u.id); }
    }
  }
  const stmts: D1PreparedStatement[] = [];
  if (mode === 'reset') stmts.push(db.prepare(`UPDATE users SET email = NULL WHERE deleted_at IS NULL`));
  // One statement per field, whatever the number of users (a request may run only a few dozen statements).
  const each = (col: 'email' | 'employee_id', m: Map<number, string>) => {
    if (!m.size) return;
    const j = JSON.stringify(Object.fromEntries(m));
    stmts.push(db.prepare(`UPDATE users SET ${col} = (SELECT value FROM json_each(?1) WHERE CAST(key AS INTEGER) = users.id)
      WHERE id IN (SELECT CAST(key AS INTEGER) FROM json_each(?1))`).bind(j));
  };
  each('email', setMail);
  each('employee_id', setEmp);
  const matched = new Set([...setMail.keys(), ...setEmp.keys()]).size;
  stmts.push(auditStatement(db, actorId, 'users.emails', {}, { matched, mode }));
  await batch(db, stmts);
  return { matched, kept, notFound: notFound.slice(0, 50), invalid: invalid.slice(0, 50) };
}
