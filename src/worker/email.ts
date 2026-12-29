import type { Env } from './index';
import { all, insertJson } from './db';
import { loadMailServer } from './services/mailServer';
import { recordError } from './services/monitor';
import { sendSmtp, type SmtpOutcome, type SmtpServer } from './smtp';
import { departmentComplete, deadlineReminder, targetsSent, turnOpened, type SentRow, type TargetTable } from './emailTemplates';

export type MailMsg = { to: string; subject: string; text: string; html: string };
export type MailResult = 'sent' | 'logged' | 'failed';

/** Messages in one go. */
const MAX_PER_RUN = 30;
/** Messages in one piece of work: a mailbox takes many over a few connections; the web services take one request each. */
const MAX_SMTP_PER_JOB = 300;

type Delivery = { to: string; subject: string; result: MailResult; logged: string };

async function logAll(env: Env, ds: Delivery[]): Promise<void> {
  if (!ds.length) return;
  try {
    const at = new Date().toISOString();
    await insertJson(env.DB, 'email_log', ['at', 'to_addr', 'subject', 'result'],
      ds.map((d) => ({ at, to_addr: d.to, subject: d.subject, result: d.logged })));
  } catch { /* logging must never break a request */ }
  // An email that could not be sent goes to the error list (one entry per reason, not per email).
  for (const why of new Set(ds.filter((d) => d.result === 'failed').map((d) => d.logged))) {
    await recordError(env, { source: 'email', place: 'Email', error: `Email could not be sent (${why})` });
  }
}

/** Microsoft 365 (Graph) is set up: the app's tenant, client and secret, and the mailbox it sends from. */
export const graphReady = (env: Env) => !!(env.MS_TENANT_ID && env.MS_CLIENT_ID && env.MS_CLIENT_SECRET && env.MAIL_FROM);
/** Any mail service is set up (the mailbox typed by an admin first, then Microsoft 365, then Brevo). */
export async function mailReady(env: Env): Promise<boolean> {
  return graphReady(env) || !!(env.BREVO_API_KEY && env.MAIL_FROM) || (await mailServer(env)) !== null;
}
async function mailServer(env: Env): Promise<SmtpServer | null> {
  try { return await loadMailServer(env); } catch { return null; }
}

export type SmtpSend = (server: SmtpServer, msgs: MailMsg[]) => Promise<SmtpOutcome[]>;
/** Connections at a time when there are many messages. */
const SMTP_LANES = 3;

/** Sends from the mailbox typed in Cycle setup, over a few connections side by side. */
async function deliverSmtp(server: SmtpServer, msgs: MailMsg[], send: SmtpSend): Promise<Delivery[]> {
  const lanes = Math.min(SMTP_LANES, Math.ceil(msgs.length / 4));
  const outcomes: SmtpOutcome[] = msgs.map(() => 'password');
  if (server.password) {
    await Promise.all(Array.from({ length: lanes }, async (_x, lane) => {
      const mine = msgs.map((_m, i) => i).filter((i) => i % lanes === lane);
      const res = await send(server, mine.map((i) => msgs[i]!));
      mine.forEach((i, k) => { outcomes[i] = res[k] === undefined ? 'connect' : res[k]; });
    }));
  }
  return msgs.map((m, i) => {
    const why = outcomes[i] ?? null;
    return why === null
      ? { to: m.to, subject: m.subject, result: 'sent', logged: 'sent' }
      : { to: m.to, subject: m.subject, result: 'failed', logged: `failed:smtp:${why}` };
  });
}

async function deliverAll(env: Env, msgs: MailMsg[], send: SmtpSend): Promise<Delivery[]> {
  if (!msgs.length) return [];
  const server = await mailServer(env);
  if (server) return deliverSmtp(server, msgs, send);
  const settled = await Promise.allSettled(msgs.map((m) => deliver(env, m)));
  return settled.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
}

// The Graph access token, kept while it is valid (about an hour) so each email does not sign in again.
let graphToken: { key: string; token: string; until: number } | null = null;
async function graphAccess(env: Env): Promise<string> {
  const key = `${env.MS_TENANT_ID}|${env.MS_CLIENT_ID}`;
  if (graphToken && graphToken.key === key && graphToken.until > Date.now() + 60_000) return graphToken.token;
  const res = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(env.MS_TENANT_ID!)}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env.MS_CLIENT_ID!, client_secret: env.MS_CLIENT_SECRET!, scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' }).toString(),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`token:${res.status}`);
  const j = await res.json() as { access_token?: string; expires_in?: number };
  if (!j.access_token) throw new Error('token:none');
  graphToken = { key, token: j.access_token, until: Date.now() + (j.expires_in ?? 3600) * 1000 };
  return j.access_token;
}

/** Sends from the company mailbox (MAIL_FROM) through Microsoft Graph. */
async function deliverGraph(env: Env, msg: MailMsg, base: { to: string; subject: string }): Promise<Delivery> {
  try {
    let token: string;
    try { token = await graphAccess(env); } catch (e) { return { ...base, result: 'failed', logged: `failed:${e instanceof Error && e.message.startsWith('token') ? e.message : 'token'}` }; }
    const res = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(env.MAIL_FROM!)}/sendMail`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        message: { subject: msg.subject, body: { contentType: 'HTML', content: msg.html }, toRecipients: [{ emailAddress: { address: msg.to } }] },
        saveToSentItems: false,
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 401) graphToken = null;
    return res.status >= 200 && res.status < 300
      ? { ...base, result: 'sent', logged: 'sent' }
      : { ...base, result: 'failed', logged: `failed:${res.status}` };
  } catch (e) {
    const timeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
    return { ...base, result: 'failed', logged: timeout ? 'failed:timeout' : 'failed:error' };
  }
}

/** One delivery attempt; never throws and never touches the database. */
async function deliver(env: Env, msg: MailMsg): Promise<Delivery> {
  const base = { to: msg.to, subject: msg.subject };
  if (graphReady(env)) return deliverGraph(env, msg, base);
  if (!(env.BREVO_API_KEY && env.MAIL_FROM)) return { ...base, result: 'logged', logged: 'logged' };
  try {
    const res = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': env.BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        sender: { email: env.MAIL_FROM, name: 'Target Management' },
        to: [{ email: msg.to }],
        replyTo: { email: env.MAIL_FROM },
        subject: msg.subject,
        htmlContent: msg.html,
        textContent: msg.text,
      }),
      signal: AbortSignal.timeout(5000),
    });
    return res.status >= 200 && res.status < 300
      ? { ...base, result: 'sent', logged: 'sent' }
      : { ...base, result: 'failed', logged: `failed:${res.status}` };
  } catch (e) {
    const timeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
    return { ...base, result: 'failed', logged: timeout ? 'failed:timeout' : 'failed:error' };
  }
}

/** Sends through the mail service that is set up, else only logs. Always writes email_log; never throws. */
export async function sendMail(env: Env, msg: MailMsg, send: SmtpSend = sendSmtp): Promise<MailResult> {
  const ds = await deliverAll(env, [msg], send);
  await logAll(env, ds);
  return ds[0]?.result ?? 'failed';
}

/** Awaits sendMail; never throws. */
export async function queueMail(env: Env, msg: MailMsg): Promise<void> {
  try { await sendMail(env, msg); } catch { /* never fail the caller */ }
}

/** Sends all messages concurrently, then writes one multi-row email_log INSERT. Never throws. */
export async function sendMailBatch(env: Env, msgs: MailMsg[], send: SmtpSend = sendSmtp): Promise<void> {
  try {
    await logAll(env, await deliverAll(env, msgs, send));
  } catch { /* never fail the caller */ }
}

/** A long list, one group after the other. */
async function sendInGroups(env: Env, msgs: MailMsg[]): Promise<Delivery[]> {
  const done: Delivery[] = [];
  const max = (await mailServer(env)) ? MAX_SMTP_PER_JOB : MAX_PER_RUN;
  for (let i = 0; i < Math.min(msgs.length, max); i += MAX_PER_RUN) {
    const ds = await deliverAll(env, msgs.slice(i, Math.min(i + MAX_PER_RUN, max)), sendSmtp);
    await logAll(env, ds);
    done.push(...ds);
  }
  return done;
}

/**
 * Notifications are fire-and-forget after the commit: with a deferrer
 * (waitUntil) the response does not wait for email; without one (tests,
 * cron) the work is awaited.
 */
export async function dispatch(env: Env, work: Promise<unknown>): Promise<void> {
  const safe = work.catch(() => {});
  if (env.defer) env.defer(safe);
  else await safe;
}

function link(env: Env, monthId: number, nodeId: number): string | null {
  const base = env.APP_URL?.replace(/\/+$/, '');
  return base ? `${base}/m/${monthId}/n/${nodeId}` : null;
}

type NodeRow = { name: string; email: string; status: string; period: string; deadline: string | null; node_id: number; month_id: number; node_name: string; baseline: string | null };

/** The starting split; once submitted, the split the person submitted. */
const SPLIT_NOW = `CASE WHEN mn.status = 'submitted' THEN COALESCE(mn.draft_json, mn.baseline_json) ELSE mn.baseline_json END`;

const NODE_SELECT = `SELECT u.name, u.email, mn.status, m.period, m.deadline, mn.node_id, mn.month_id, mn.name AS node_name, ${SPLIT_NOW} AS baseline
  FROM month_nodes mn JOIN months m ON m.id = mn.month_id JOIN users u ON u.id = mn.manager_user_id
  WHERE u.active = 1 AND u.email IS NOT NULL AND u.email <> ''`;

type Grids = Record<string, Record<string, number>>;
function gridsOf(baseline: string | null): Grids {
  try { return (baseline ? JSON.parse(baseline) as Grids | null : null) ?? {}; } catch { return {}; }
}
const num = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) ? n : 0);
const totalOf = (baseline: string | null) => Math.round(Object.values(gridsOf(baseline)).reduce((a, g) => a + Object.values(g ?? {}).reduce((x, n) => x + num(n), 0), 0));

const CATS = ['CSD', 'Water', 'LRB-Others'];
type Child = { label: string; sub: string };
/** What the tables need: the packs in their order, and the name of every person and route below the nodes. */
export type MailCtx = { packs: { code: string; grp: string }[]; child: Map<string, Child> };

/** The node's target: one row per pack under its category, one column per route (Supervisor) or person right below. */
export function targetTable(baseline: string | null, ctx: MailCtx, monthId: number): TargetTable | null {
  const grids = gridsOf(baseline);
  const cols = Object.keys(grids).map((key) => ({ key, ...(ctx.child.get(`${monthId}|${key}`) ?? { label: key.slice(2), sub: '' }) }))
    .sort((a, b) => a.label.localeCompare(b.label, 'en', { numeric: true }));
  if (!cols.length) return null;
  const known = new Set(ctx.packs.map((p) => p.code));
  const extra = [...new Set(cols.flatMap((c) => Object.keys(grids[c.key] ?? {})))].filter((c) => !known.has(c)).map((code) => ({ code, grp: 'LRB-Others' }));
  const row = (label: string, group: boolean, codes: string[]) => {
    const cells = cols.map((c) => Math.round(codes.reduce((a, p) => a + num(grids[c.key]?.[p]), 0)));
    return { label, group, total: Math.round(cols.reduce((a, c) => a + codes.reduce((x, p) => x + num(grids[c.key]?.[p]), 0), 0)), cells };
  };
  const packList = [...ctx.packs, ...extra];
  const rows = CATS.flatMap((cat) => {
    const codes = packList.filter((p) => p.grp === cat).map((p) => p.code);
    const packs = codes.map((p) => row(p, false, [p])).filter((x) => x.total || x.cells.some(Boolean));
    return packs.length ? [row(`${cat} total`, true, codes), ...packs] : [];
  });
  if (!rows.length) return null;
  rows.push(row('Total', true, packList.map((p) => p.code)));
  const kinds = new Set(cols.map((c) => c.key[0]));
  return { by: kinds.size > 1 ? 'person and route' : kinds.has('l') ? 'route' : 'person', cols: cols.map(({ label, sub }) => ({ label, sub })), rows };
}

/** The admin can turn the target emails off (Admin › Cycle setup). */
export async function mailOn(db: D1Database): Promise<boolean> {
  try {
    const r = await db.prepare(`SELECT value FROM settings WHERE key = 'mail_on'`).first<{ value: string }>();
    return r?.value !== '0';
  } catch {
    return true;
  }
}

async function mailCtx(db: D1Database, rows: NodeRow[]): Promise<MailCtx> {
  const byMonth = new Map<number, number[]>();
  for (const r of rows) byMonth.set(r.month_id, [...(byMonth.get(r.month_id) ?? []), r.node_id]);
  const child = new Map<string, Child>();
  const [packs] = await Promise.all([
    all<{ code: string; grp: string }>(db, `SELECT code, grp FROM packs ORDER BY sort, code`),
    ...[...byMonth].map(async ([monthId, ids]) => {
      const js = JSON.stringify(ids);
      // A Key Account route is an account: its name instead of the salesman ID.
      const found = await all<{ key: string; label: string; sub: string | null }>(db,
        `SELECT 'n:' || c.node_id AS key, c.name AS label, u.name AS sub FROM month_nodes c LEFT JOIN users u ON u.id = c.manager_user_id
           WHERE c.month_id = ?1 AND c.parent_id IN (SELECT value FROM json_each(?2))
         UNION ALL
         SELECT 'l:' || l.leaf_id, l.route_code, CASE WHEN d.workspace = 'ka' THEN NULLIF(x.label, l.route_code) ELSE l.salesman_id END
           FROM month_leaves l JOIN departments d ON d.id = l.dept_id LEFT JOIN leaves x ON x.id = l.leaf_id
           WHERE l.month_id = ?1 AND l.node_id IN (SELECT value FROM json_each(?2))`, monthId, js);
      for (const c of found) child.set(`${monthId}|${c.key}`, { label: c.label, sub: c.sub && c.sub !== c.label ? c.sub : '' });
    }),
  ]);
  return { packs, child };
}

function nodeMail(env: Env, r: NodeRow, tpl: typeof turnOpened, ctx: MailCtx) {
  return { to: r.email, ...tpl({
    name: r.name, period: r.period, nodeName: r.node_name, deadline: r.deadline, link: link(env, r.month_id, r.node_id),
    submitted: r.status === 'submitted', table: targetTable(r.baseline, ctx, r.month_id),
  }) };
}

/** After the turns of `nodeIds` opened (D1 batch already committed). Never throws. */
export function notifyTurnOpened(env: Env, monthId: number, nodeIds: number[]): Promise<void> {
  return dispatch(env, turnOpenedWork(env, monthId, nodeIds));
}

const COPY_KEY = 'mail_copy_json';
/** The addresses that get a confirmation each time targets are emailed (Admin › Cycle setup). */
export async function copyEmails(db: D1Database): Promise<string[]> {
  try {
    const r = await db.prepare(`SELECT value FROM settings WHERE key = ?`).bind(COPY_KEY).first<{ value: string }>();
    const v = JSON.parse(r?.value ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}
export const saveCopyEmails = (db: D1Database, emails: string[]) =>
  db.prepare(`INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(COPY_KEY, JSON.stringify(emails));

/** More columns than this do not fit an email: the confirmation then has the list only. */
const MAX_TABLE_PEOPLE = 20;

/** The confirmation to the admins' addresses, after the targets of `rows` were emailed. Returns how many it was sent to. */
async function confirmToAdmins(env: Env, rows: NodeRow[], statusOf: (r: NodeRow) => SentRow['status'], from: string | null, send: SmtpSend = sendSmtp): Promise<number> {
  if (!rows.length) return 0;
  const to = await copyEmails(env.DB);
  if (!to.length || !(await mailReady(env))) return 0;
  const first = rows[0]!;
  let table: TargetTable | null = null;
  if (from !== null && rows.length <= MAX_TABLE_PEOPLE) {
    // One column per person who received a target: the sum of their own split.
    const grids: Grids = {};
    const child = new Map<string, Child>();
    for (const r of rows) {
      const g: Record<string, number> = {};
      for (const part of Object.values(gridsOf(r.baseline))) for (const [p, n] of Object.entries(part ?? {})) g[p] = (g[p] ?? 0) + num(n);
      grids[`n:${r.node_id}`] = g;
      child.set(`${first.month_id}|n:${r.node_id}`, { label: r.node_name, sub: r.name === r.node_name ? '' : r.name });
    }
    const packs = await all<{ code: string; grp: string }>(env.DB, `SELECT code, grp FROM packs ORDER BY sort, code`);
    table = targetTable(JSON.stringify(grids), { packs, child }, first.month_id);
  }
  const base = env.APP_URL?.replace(/\/+$/, '');
  const mail = targetsSent({
    period: first.period, from, table, link: base ? `${base}/m/${first.month_id}` : null,
    rows: rows.map((r) => ({ name: r.name, nodeName: r.node_name, email: r.email || null, total: totalOf(r.baseline), status: statusOf(r) })),
  });
  const ds = await deliverAll(env, to.map((addr) => ({ to: addr, ...mail })), send);
  await logAll(env, ds);
  return ds.filter((d) => d.result === 'sent').length;
}

/** Who opened these turns, for the confirmation: the person above who submitted, or the start of the cycle. */
async function openedBy(db: D1Database, monthId: number, nodeId: number): Promise<string> {
  const r = await db.prepare(
    `SELECT p.name AS node, u.name AS person, p.status, d.name AS dept FROM month_nodes c JOIN departments d ON d.id = c.dept_id
       LEFT JOIN month_nodes p ON p.month_id = c.month_id AND p.node_id = c.parent_id LEFT JOIN users u ON u.id = p.manager_user_id
     WHERE c.month_id = ? AND c.node_id = ?`,
  ).bind(monthId, nodeId).first<{ node: string | null; person: string | null; status: string | null; dept: string }>();
  if (!r?.node) return `after ${r?.dept ?? 'the department'} started`;
  return `after ${r.person && r.person !== r.node ? `${r.node} (${r.person})` : r.node} submitted`;
}

async function turnOpenedWork(env: Env, monthId: number, nodeIds: number[]): Promise<void> {
  try {
    // In-app notification (the reliable signal; email may be filtered).
    await env.DB.prepare(
      `INSERT INTO notifications(user_id, at, kind, text, link)
       SELECT mn.manager_user_id, ?, 'turn_opened',
              json_object('en', 'Your turn to split the ' || m.period || ' target of ' || mn.name || ' is open.',
                          'ar', 'حان دورك لتوزيع هدف ' || m.period || ' لـ ' || mn.name || '.'),
              '/m/' || mn.month_id || '/n/' || mn.node_id
       FROM month_nodes mn JOIN months m ON m.id = mn.month_id
       WHERE mn.month_id = ? AND mn.node_id IN (SELECT value FROM json_each(?)) AND mn.manager_user_id IS NOT NULL`,
    ).bind(new Date().toISOString(), monthId, JSON.stringify(nodeIds)).run();
  } catch { /* notifications must not fail the request */ }
  try {
    if (!nodeIds.length || !(await mailOn(env.DB))) return;
    const rows = await all<NodeRow>(env.DB,
      `SELECT COALESCE(u.name, 'No person assigned') AS name, COALESCE(u.email, '') AS email, mn.status, m.period, m.deadline, mn.node_id, mn.month_id, mn.name AS node_name, ${SPLIT_NOW} AS baseline
       FROM month_nodes mn JOIN months m ON m.id = mn.month_id LEFT JOIN users u ON u.id = mn.manager_user_id AND u.active = 1
       WHERE mn.month_id = ? AND mn.node_id IN (SELECT value FROM json_each(?)) ORDER BY mn.name`, monthId, JSON.stringify(nodeIds));
    const withMail = rows.filter((r) => r.email);
    const ctx = await mailCtx(env.DB, withMail);
    const ds = await sendInGroups(env, withMail.map((r) => nodeMail(env, r, turnOpened, ctx)));
    const sent = new Set(withMail.filter((_r, i) => ds[i]?.result === 'sent').map((r) => r.node_id));
    if (rows.length) await confirmToAdmins(env, rows, (r) => (!r.email ? 'no_email' : sent.has(r.node_id) ? 'sent' : 'failed'), await openedBy(env.DB, monthId, rows[0]!.node_id));
  } catch { /* email must not fail the request */ }
}

/** After a department became complete: all active admins with an email. Never throws. */
export function notifyDeptComplete(env: Env, monthId: number, deptId: number): Promise<void> {
  return dispatch(env, deptCompleteWork(env, monthId, deptId));
}

async function deptCompleteWork(env: Env, monthId: number, deptId: number): Promise<void> {
  try {
    // "Final": the Head and the admins are notified in the app.
    await env.DB.prepare(
      `INSERT INTO notifications(user_id, at, kind, text, link)
       SELECT u.id, ?, 'final',
              json_object('en', 'The ' || m.period || ' target of ' || d.name || ' is final.',
                          'ar', 'أصبح هدف ' || m.period || ' لـ ' || d.name || ' نهائياً.'), NULL
       FROM users u, months m, departments d
       WHERE m.id = ? AND d.id = ? AND u.active = 1
         AND (u.role = 'admin' OR u.id = (SELECT manager_user_id FROM nodes WHERE dept_id = d.id AND parent_id IS NULL))`,
    ).bind(new Date().toISOString(), monthId, deptId).run();
  } catch { /* notifications must not fail the request */ }
  try {
    const rows = await all<{ email: string; period: string; dept_name: string }>(env.DB,
      `SELECT u.email, m.period, d.name AS dept_name FROM users u, months m, departments d
       WHERE m.id = ? AND d.id = ? AND u.role = 'admin' AND u.active = 1 AND u.email IS NOT NULL AND u.email <> ''
       LIMIT ${MAX_PER_RUN}`, monthId, deptId);
    const base = env.APP_URL?.replace(/\/+$/, '');
    await sendMailBatch(env, rows.map((r) => ({ to: r.email, ...departmentComplete({
      period: r.period, deptName: r.dept_name, link: base ? `${base}/m/${monthId}` : null,
    }) })));
  } catch { /* email must not fail the request */ }
}

/** Cron: remind managers of in_progress nodes whose month deadline is tomorrow in Asia/Riyadh (UTC+3, no DST). */
export async function sendDeadlineReminders(db: D1Database, env: Env, now: Date): Promise<number> {
  try {
    if (!(await mailOn(db))) return 0;
    const tomorrow = new Date(now.getTime() + (3 + 24) * 3600_000).toISOString().slice(0, 10);
    const rows = await all<NodeRow>(db,
      `${NODE_SELECT} AND mn.status = 'in_progress' AND m.deadline = ? LIMIT ${MAX_SMTP_PER_JOB}`, tomorrow);
    const ctx = await mailCtx(db, rows);
    await sendInGroups(env, rows.map((r) => nodeMail(env, r, deadlineReminder, ctx)));
    return rows.length;
  } catch (e) {
    await recordError(env, { source: 'job', place: 'Deadline reminders', error: e });
    return 0;
  }
}

// ---------- "Send the targets to everyone" (Admin › Cycle setup) ----------

export type TargetMailRow = { nodeId: number; name: string; nodeName: string; email: string | null; total: number; sentAt: string | null };
export type TargetMailList = { months: { id: number; period: string }[]; monthId: number | null; rows: TargetMailRow[] };
/** People emailed by one request; the page sends the list in groups of this size. */
export const TARGET_MAIL_GROUP = 10;

/** Everyone who has their target of the month: their turn opened, whether or not they submitted since. */
const HAS_TARGET = `u.active = 1 AND u.deleted_at IS NULL AND mn.status IN ('in_progress', 'submitted') AND mn.baseline_json IS NOT NULL`;
const TARGET_SELECT = `SELECT u.name, COALESCE(u.email, '') AS email, mn.status, m.period, m.deadline, mn.node_id, mn.month_id, mn.name AS node_name, ${SPLIT_NOW} AS baseline
  FROM month_nodes mn JOIN months m ON m.id = mn.month_id JOIN users u ON u.id = mn.manager_user_id
  WHERE ${HAS_TARGET} AND mn.month_id = ?`;

const subjectOf = (r: NodeRow) => turnOpened({ name: r.name, period: r.period, nodeName: r.node_name, deadline: null, link: null }).subject;

/** The list to check before sending: each person, their total and when their target was last emailed. */
export async function targetMailList(env: Env, wanted: number | null): Promise<TargetMailList> {
  const months = await all<{ id: number; period: string }>(env.DB,
    `SELECT m.id, m.period FROM months m WHERE EXISTS (SELECT 1 FROM month_nodes mn JOIN users u ON u.id = mn.manager_user_id WHERE mn.month_id = m.id AND ${HAS_TARGET})
     ORDER BY m.period DESC LIMIT 24`);
  const monthId = months.find((m) => m.id === wanted)?.id ?? months[0]?.id ?? null;
  if (monthId === null) return { months, monthId, rows: [] };
  const rows = await all<NodeRow>(env.DB, `${TARGET_SELECT} ORDER BY mn.dept_id, mn.name`, monthId);
  const mails = rows.map((r) => ({ r, subject: subjectOf(r) }));
  const sent = await all<{ to_addr: string; subject: string; at: string }>(env.DB,
    `SELECT to_addr, subject, MAX(at) AS at FROM email_log WHERE result = 'sent' AND subject IN (SELECT value FROM json_each(?)) GROUP BY to_addr, subject`,
    JSON.stringify([...new Set(mails.map((x) => x.subject))]));
  const when = new Map(sent.map((x) => [`${x.to_addr}\n${x.subject}`, x.at]));
  return {
    months, monthId,
    rows: mails.map(({ r, subject }) => ({
      nodeId: r.node_id, name: r.name, nodeName: r.node_name, email: r.email || null, total: totalOf(r.baseline), sentAt: when.get(`${r.email}\n${subject}`) ?? null,
    })).filter((r) => r.total > 0),
  };
}

/** Emails their target to these people now (at most TARGET_MAIL_GROUP) and says how each one went. */
export async function sendTargetMails(env: Env, monthId: number, nodeIds: number[], send: SmtpSend = sendSmtp): Promise<{ nodeId: number; sent: boolean; reason: string | null }[]> {
  const rows = await all<NodeRow>(env.DB,
    `${TARGET_SELECT} AND u.email IS NOT NULL AND u.email <> '' AND mn.node_id IN (SELECT value FROM json_each(?))`, monthId, JSON.stringify(nodeIds));
  const ready = rows.filter((r) => totalOf(r.baseline) > 0);
  const ctx = await mailCtx(env.DB, ready);
  const ds = await deliverAll(env, ready.map((r) => nodeMail(env, r, turnOpened, ctx)), send);
  await logAll(env, ds);
  return ready.map((r, i) => ({ nodeId: r.node_id, sent: ds[i]?.result === 'sent', reason: ds[i]?.result === 'sent' ? null : (ds[i]?.logged ?? 'failed').replace(/^failed:(smtp:)?/, '') }));
}

/** After "Send to everyone": one confirmation for all its groups. `since`: when it started; people without an email are listed too. */
export async function confirmTargetMails(env: Env, monthId: number, nodeIds: number[], since: string, send: SmtpSend = sendSmtp): Promise<number> {
  if (!(await copyEmails(env.DB)).length) return 0;
  const rows = (await all<NodeRow>(env.DB,
    `${TARGET_SELECT} AND (u.email IS NULL OR u.email = '' OR mn.node_id IN (SELECT value FROM json_each(?))) ORDER BY mn.dept_id, mn.name`, monthId, JSON.stringify(nodeIds)))
    .filter((r) => totalOf(r.baseline) > 0);
  const log = await all<{ to_addr: string; subject: string }>(env.DB, `SELECT DISTINCT to_addr, subject FROM email_log WHERE result = 'sent' AND at >= ?`, since);
  const sent = new Set(log.map((x) => `${x.to_addr}\n${x.subject}`));
  return confirmToAdmins(env, rows, (r) => (!r.email ? 'no_email' : sent.has(`${r.email}\n${subjectOf(r)}`) ? 'sent' : 'failed'), null, send);
}
