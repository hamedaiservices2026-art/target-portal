import type { Env } from './index';
import { all, insertJson } from './db';
import { loadMailServer } from './services/mailServer';
import { recordError } from './services/monitor';
import { sendSmtp, type SmtpOutcome, type SmtpServer } from './smtp';
import { departmentComplete, deadlineReminder, turnOpened, type Lang } from './emailTemplates';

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
async function sendInGroups(env: Env, msgs: MailMsg[]): Promise<void> {
  const max = (await mailServer(env)) ? MAX_SMTP_PER_JOB : MAX_PER_RUN;
  for (let i = 0; i < Math.min(msgs.length, max); i += MAX_PER_RUN) await sendMailBatch(env, msgs.slice(i, Math.min(i + MAX_PER_RUN, max)));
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

type NodeRow = { name: string; email: string; lang: Lang; period: string; deadline: string | null; node_id: number; month_id: number; node_name: string; baseline: string | null };

const NODE_SELECT = `SELECT u.name, u.email, u.lang, m.period, m.deadline, mn.node_id, mn.month_id, mn.name AS node_name, mn.baseline_json AS baseline
  FROM month_nodes mn JOIN months m ON m.id = mn.month_id JOIN users u ON u.id = mn.manager_user_id
  WHERE u.active = 1 AND u.email IS NOT NULL AND u.email <> ''`;

/** The node's target by category (CSD, Water, LRB-Others) and in total, from its starting split. */
export function targetSummary(baseline: string | null, grpOf: Map<string, string>): { label: string; cases: number }[] {
  if (!baseline) return [];
  let grids: Record<string, Record<string, number>>;
  try { grids = JSON.parse(baseline) as Record<string, Record<string, number>>; } catch { return []; }
  const by = new Map<string, number>();
  let total = 0;
  for (const g of Object.values(grids ?? {})) {
    for (const [p, n] of Object.entries(g ?? {})) {
      if (typeof n !== 'number' || !Number.isFinite(n)) continue;
      const c = grpOf.get(p) ?? 'LRB-Others';
      by.set(c, (by.get(c) ?? 0) + n);
      total += n;
    }
  }
  if (!total) return [];
  return [...['CSD', 'Water', 'LRB-Others'].filter((c) => by.has(c)).map((c) => ({ label: c, cases: Math.round(by.get(c)!) })), { label: 'Total', cases: Math.round(total) }];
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

async function packGroups(db: D1Database): Promise<Map<string, string>> {
  const rows = await all<{ code: string; grp: string }>(db, `SELECT code, grp FROM packs`);
  return new Map(rows.map((r) => [r.code, r.grp]));
}

function nodeMail(env: Env, r: NodeRow, tpl: typeof turnOpened, grpOf: Map<string, string>) {
  return { to: r.email, ...tpl({
    name: r.name, period: r.period, nodeName: r.node_name, deadline: r.deadline, lang: r.lang, link: link(env, r.month_id, r.node_id),
    summary: targetSummary(r.baseline, grpOf),
  }) };
}

/** After the turns of `nodeIds` opened (D1 batch already committed). Never throws. */
export function notifyTurnOpened(env: Env, monthId: number, nodeIds: number[]): Promise<void> {
  return dispatch(env, turnOpenedWork(env, monthId, nodeIds));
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
      `${NODE_SELECT} AND mn.month_id = ? AND mn.node_id IN (SELECT value FROM json_each(?))`, monthId, JSON.stringify(nodeIds));
    const grpOf = await packGroups(env.DB);
    await sendInGroups(env, rows.map((r) => nodeMail(env, r, turnOpened, grpOf)));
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
    const rows = await all<{ email: string; lang: Lang; period: string; dept_name: string }>(env.DB,
      `SELECT u.email, u.lang, m.period, d.name AS dept_name FROM users u, months m, departments d
       WHERE m.id = ? AND d.id = ? AND u.role = 'admin' AND u.active = 1 AND u.email IS NOT NULL AND u.email <> ''
       LIMIT ${MAX_PER_RUN}`, monthId, deptId);
    const base = env.APP_URL?.replace(/\/+$/, '');
    await sendMailBatch(env, rows.map((r) => ({ to: r.email, ...departmentComplete({
      period: r.period, deptName: r.dept_name, lang: r.lang, link: base ? `${base}/m/${monthId}` : null,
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
    const grpOf = await packGroups(db);
    await sendInGroups(env, rows.map((r) => nodeMail(env, r, deadlineReminder, grpOf)));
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
const TARGET_SELECT = `SELECT u.name, COALESCE(u.email, '') AS email, u.lang, m.period, m.deadline, mn.node_id, mn.month_id, mn.name AS node_name, mn.baseline_json AS baseline
  FROM month_nodes mn JOIN months m ON m.id = mn.month_id JOIN users u ON u.id = mn.manager_user_id
  WHERE ${HAS_TARGET} AND mn.month_id = ?`;
const totalOf = (r: NodeRow, grpOf: Map<string, string>) => targetSummary(r.baseline, grpOf).at(-1)?.cases ?? 0;

/** The list to check before sending: each person, their total and when their target was last emailed. */
export async function targetMailList(env: Env, wanted: number | null): Promise<TargetMailList> {
  const months = await all<{ id: number; period: string }>(env.DB,
    `SELECT m.id, m.period FROM months m WHERE EXISTS (SELECT 1 FROM month_nodes mn JOIN users u ON u.id = mn.manager_user_id WHERE mn.month_id = m.id AND ${HAS_TARGET})
     ORDER BY m.period DESC LIMIT 24`);
  const monthId = months.find((m) => m.id === wanted)?.id ?? months[0]?.id ?? null;
  if (monthId === null) return { months, monthId, rows: [] };
  const [rows, grpOf] = await Promise.all([all<NodeRow>(env.DB, `${TARGET_SELECT} ORDER BY mn.dept_id, mn.name`, monthId), packGroups(env.DB)]);
  const mails = rows.map((r) => ({ r, subject: nodeMail(env, r, turnOpened, grpOf).subject }));
  const sent = await all<{ to_addr: string; subject: string; at: string }>(env.DB,
    `SELECT to_addr, subject, MAX(at) AS at FROM email_log WHERE result = 'sent' AND subject IN (SELECT value FROM json_each(?)) GROUP BY to_addr, subject`,
    JSON.stringify([...new Set(mails.map((x) => x.subject))]));
  const when = new Map(sent.map((x) => [`${x.to_addr}\n${x.subject}`, x.at]));
  return {
    months, monthId,
    rows: mails.map(({ r, subject }) => ({
      nodeId: r.node_id, name: r.name, nodeName: r.node_name, email: r.email || null, total: totalOf(r, grpOf), sentAt: when.get(`${r.email}\n${subject}`) ?? null,
    })).filter((r) => r.total > 0),
  };
}

/** Emails their target to these people now (at most TARGET_MAIL_GROUP) and says how each one went. */
export async function sendTargetMails(env: Env, monthId: number, nodeIds: number[], send: SmtpSend = sendSmtp): Promise<{ nodeId: number; sent: boolean; reason: string | null }[]> {
  const [rows, grpOf] = await Promise.all([
    all<NodeRow>(env.DB, `${TARGET_SELECT} AND u.email IS NOT NULL AND u.email <> '' AND mn.node_id IN (SELECT value FROM json_each(?))`, monthId, JSON.stringify(nodeIds)),
    packGroups(env.DB),
  ]);
  const ready = rows.filter((r) => totalOf(r, grpOf) > 0);
  const ds = await deliverAll(env, ready.map((r) => nodeMail(env, r, turnOpened, grpOf)), send);
  await logAll(env, ds);
  return ready.map((r, i) => ({ nodeId: r.node_id, sent: ds[i]?.result === 'sent', reason: ds[i]?.result === 'sent' ? null : (ds[i]?.logged ?? 'failed').replace(/^failed:(smtp:)?/, '') }));
}
