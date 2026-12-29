// Settings > Sign-ins & errors: the sign-in log, the error log, and the alerts to the administrators.
//
// Logging must never break the request it describes: the record* functions never throw.
import type { Context } from 'hono';
import type { AppEnv } from '../auth';
import { all, batch, one, run } from '../db';
import { dispatch, mailReady, sendMailBatch } from '../email';
import { errorAlert, type Lang } from '../emailTemplates';
import type { Env } from '../index';
import { auditStatement } from './audit';
import { bad, notFound, type Obj } from './masters';
import { ADMINS, notifySql } from './notify';

export const LOG_KEEP_DAYS = 180;
/** The same error alerts again after this long, not on every repeat. */
const REALERT_MS = 24 * 3600_000;
/** At most this many alerts an hour, so a bad day does not flood the bell or the mailbox. */
export const MAX_ALERTS_PER_HOUR = 10;
const PAGE_LINK = '/admin/monitoring';
const EMAILS_KEY = 'error_alert_emails_json';
const MAX_ALERT_EMAILS = 10;

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// ---------- sign-ins ----------

export type SigninResult = 'ok' | 'wrong_password' | 'unknown_user' | 'disabled' | 'locked';

export async function recordSignin(c: Context<AppEnv>, username: string, result: SigninResult): Promise<void> {
  try {
    const country = (c.req.raw as Request & { cf?: { country?: unknown } }).cf?.country;
    // One statement whether or not the account exists, so the time taken does not tell which.
    await run(c.env.DB,
      `INSERT INTO signin_log(at, username, user_id, result, ip, country, agent)
       SELECT ?, CASE WHEN k.id IS NULL THEN ? ELSE ? END, k.id, ?, ?, ?, ?
         FROM (SELECT (SELECT id FROM users WHERE username = ?) AS id) k`,
      new Date().toISOString(), `${username.slice(0, 3)}***`, username, result,
      c.req.header('cf-connecting-ip') ?? null, typeof country === 'string' ? country : null,
      cut(c.req.header('user-agent') ?? '', 300) || null, username);
  } catch (e) {
    console.error('sign-in log', e);
  }
}

export type SigninRow = {
  id: number; at: string; username: string; name: string | null; result: SigninResult;
  ip: string | null; country: string | null; agent: string | null;
};

function posInt(raw: string | undefined, field: string): number | null {
  if (raw === undefined || raw === '') return null;
  if (!/^[1-9][0-9]{0,14}$/.test(raw)) throw bad(`${field} must be a positive integer`);
  return Number(raw);
}

export async function listSignins(
  db: D1Database, q: { failed?: string; user?: string; before?: string; limit?: string },
): Promise<{ rows: SigninRow[]; nextBefore: number | null }> {
  const before = posInt(q.before, 'before');
  const limit = Math.min(posInt(q.limit, 'limit') ?? 50, 200);
  const user = (q.user ?? '').trim().toLowerCase().slice(0, 100);
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (q.failed === '1') where.push(`s.result <> 'ok'`);
  if (user) { where.push(`(instr(lower(s.username), ?) > 0 OR instr(lower(u.name), ?) > 0)`); args.push(user, user); }
  if (before !== null) { where.push('s.id < ?'); args.push(before); }
  const rows = await all<SigninRow>(db,
    `SELECT s.id, s.at, s.username, u.name, s.result, s.ip, s.country, s.agent
       FROM signin_log s LEFT JOIN users u ON u.id = s.user_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY s.id DESC LIMIT ?`, ...args, limit + 1);
  const page = rows.slice(0, limit);
  return { rows: page, nextBefore: rows.length > limit ? page[page.length - 1]!.id : null };
}

// ---------- errors ----------

export type ErrorSource = 'server' | 'browser' | 'email' | 'job';

/** "/m/12/n/7?x=1" -> "/m/:id/n/:id": the same error on another month is the same error. */
export const placeOf = (path: string) => cut(path.split(/[?#]/)[0]!.replace(/\/\d+(-\d+)?(?=\/|$)/g, '/:id'), 200);

/**
 * Counts the error, and alerts the administrators when it is new, came back after "fixed", or was last
 * alerted over a day ago. Never throws.
 */
export async function recordError(
  env: Env, e: { source: ErrorSource; place: string; error: unknown; userId?: number | null },
): Promise<void> {
  try {
    const db = env.DB;
    const message = cut((e.error instanceof Error ? e.error.message : String(e.error)).replace(/\s+/g, ' ').trim() || 'Unknown error', 300);
    const fingerprint = `${e.source}|${e.place}|${message.replace(/\d+/g, '#')}`;
    const now = new Date();
    const nowIso = now.toISOString();
    const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
    const [, claimed] = await batch(db, [
      db.prepare(
        `INSERT INTO error_log(fingerprint, source, place, message, first_at, last_at, user_id) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(fingerprint) DO UPDATE SET count = count + 1, last_at = excluded.last_at, message = excluded.message,
           user_id = excluded.user_id, alerted_at = CASE WHEN fixed_at IS NULL THEN alerted_at END, fixed_at = NULL`,
      ).bind(fingerprint, e.source, e.place, message, nowIso, nowIso, e.userId ?? null),
      // Claimed in SQL, so the same error from many people at once alerts once.
      db.prepare(
        `UPDATE error_log SET alerted_at = ? WHERE fingerprint = ? AND (alerted_at IS NULL OR alerted_at <= ?)
            AND (SELECT COUNT(*) FROM error_log WHERE alerted_at > ?) < ?`,
      ).bind(nowIso, fingerprint, ago(REALERT_MS), ago(3600_000), MAX_ALERTS_PER_HOUR),
    ]);
    if (claimed?.meta.changes === 1) await alertAdmins(env, e.source, e.place, message, nowIso);
  } catch (x) {
    console.error('error log', x);
  }
}

async function alertAdmins(env: Env, source: ErrorSource | 'test', place: string, message: string, at: string): Promise<void> {
  const short = cut(message, 120);
  await notifySql(env.DB, ADMINS, [], 'error_alert', source === 'test'
    ? { en: 'Test alert: error alerts are working.', ar: 'تنبيه تجريبي: تنبيهات الأخطاء تعمل.' }
    : { en: `Error in the portal (${place}): ${short}`, ar: `خطأ في البوابة (${place}): ${short}` }, PAGE_LINK).run();
  // An email that failed is not reported by email.
  if (source === 'email') return;
  const to = await alertEmails(env.DB);
  if (!to.length || !(await mailReady(env))) return;
  const base = env.APP_URL?.replace(/\/+$/, '');
  const portal = base ? new URL(base).host : 'Target Management';
  const langs = await all<{ email: string; lang: Lang }>(env.DB,
    `SELECT lower(email) AS email, lang FROM users WHERE active = 1 AND lower(email) IN (SELECT value FROM json_each(?))`, JSON.stringify(to));
  const langOf = new Map(langs.map((r) => [r.email, r.lang]));
  await dispatch(env, sendMailBatch(env, to.map((addr) => ({
    to: addr,
    ...errorAlert({ portal, place, message, at, test: source === 'test', lang: langOf.get(addr) ?? 'en', link: base ? `${base}${PAGE_LINK}` : null }),
  }))));
}

export type ErrorRow = {
  id: number; source: ErrorSource; place: string; message: string; count: number;
  firstAt: string; lastAt: string; userName: string | null; fixedAt: string | null;
};
export type ErrorsDto = { rows: ErrorRow[]; open: number; emails: string[]; mailReady: boolean };

export async function listErrors(env: Env): Promise<ErrorsDto> {
  const [rows, open, emails, ready] = await Promise.all([
    all<ErrorRow>(env.DB,
      `SELECT e.id, e.source, e.place, e.message, e.count, e.first_at AS firstAt, e.last_at AS lastAt, u.name AS userName, e.fixed_at AS fixedAt
         FROM error_log e LEFT JOIN users u ON u.id = e.user_id
        ORDER BY (e.fixed_at IS NOT NULL), e.last_at DESC LIMIT 200`),
    one<{ n: number }>(env.DB, `SELECT COUNT(*) AS n FROM error_log WHERE fixed_at IS NULL`),
    alertEmails(env.DB),
    mailReady(env),
  ]);
  return { rows, open: open?.n ?? 0, emails, mailReady: ready };
}

export async function markErrorFixed(db: D1Database, actorId: number, id: number): Promise<{ ok: true }> {
  const r = await one<{ place: string; message: string }>(db, `SELECT place, message FROM error_log WHERE id = ?`, id);
  if (!r) throw notFound();
  await batch(db, [
    db.prepare(`UPDATE error_log SET fixed_at = ? WHERE id = ?`).bind(new Date().toISOString(), id),
    auditStatement(db, actorId, 'error.fixed', {}, r),
  ]);
  return { ok: true };
}

async function alertEmails(db: D1Database): Promise<string[]> {
  const r = await one<{ value: string }>(db, `SELECT value FROM settings WHERE key = ?`, EMAILS_KEY);
  if (!r) return [];
  try {
    const v = JSON.parse(r.value) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** The addresses that get error alerts by email. An empty list: the bell only. */
export async function setAlertEmails(db: D1Database, actorId: number, body: Obj): Promise<{ emails: string[] }> {
  if (!Array.isArray(body.emails) || !body.emails.every((x) => typeof x === 'string')) throw bad('emails must be a list of addresses');
  const emails = [...new Set((body.emails as string[]).map((x) => x.trim().toLowerCase()).filter(Boolean))];
  if (emails.length > MAX_ALERT_EMAILS) throw bad(`at most ${MAX_ALERT_EMAILS} addresses`);
  const wrong = emails.find((x) => x.length > 254 || !/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/.test(x));
  if (wrong) throw bad(`not an email address: ${cut(wrong, 100)}`);
  await batch(db, [
    db.prepare(`INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(EMAILS_KEY, JSON.stringify(emails)),
    auditStatement(db, actorId, 'error_alerts.emails', {}, { emails }),
  ]);
  return { emails };
}

/** "Send a test alert": the same bell and email as a real error, and nothing left in the error list. */
export async function sendTestAlert(env: Env): Promise<{ ok: true }> {
  await alertAdmins(env, 'test', PAGE_LINK, 'This is a test.', new Date().toISOString());
  return { ok: true };
}

/** Daily job: removes log rows older than LOG_KEEP_DAYS. */
export async function pruneLogs(db: D1Database, now: Date): Promise<void> {
  const before = new Date(now.getTime() - LOG_KEEP_DAYS * 24 * 3600_000).toISOString();
  await batch(db, [
    db.prepare(`DELETE FROM signin_log WHERE at < ?`).bind(before),
    db.prepare(`DELETE FROM error_log WHERE last_at < ?`).bind(before),
  ]);
}
