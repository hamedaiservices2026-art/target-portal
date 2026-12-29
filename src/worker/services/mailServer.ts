// The mailbox (SMTP) an admin typed in Cycle setup › Target emails. Used before
// Microsoft 365 and Brevo. The password is stored encrypted with a key made
// from the portal's own secret, and no answer of the API ever contains it.
import { batch, one } from '../db';
import { sendMail } from '../email';
import { testMail } from '../emailTemplates';
import type { Env } from '../index';
import { sendSmtp, type SmtpServer } from '../smtp';
import { auditStatement } from './audit';
import { bad, type Obj } from './masters';

type Row = { host: string; port: number; address: string; password: string; app_url: string | null };
export type MailServerDto = { host: string; port: number; address: string } | null;

export const SMTP_PORTS = [465, 587, 2525];
const HOST_RE = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const ADDRESS_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9.-]+\.[A-Za-z]{2,63}$/;

const toB64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function cipherKey(secret: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new TextEncoder().encode('target-portal'), info: new TextEncoder().encode('mail-server-password') },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

async function encrypt(secret: string, text: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const out = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await cipherKey(secret), new TextEncoder().encode(text));
  return `${toB64(iv)}.${toB64(new Uint8Array(out))}`;
}

async function decrypt(secret: string, stored: string): Promise<string | null> {
  try {
    const [iv, data] = stored.split('.');
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(iv!) }, await cipherKey(secret), fromB64(data!)));
  } catch {
    return null;
  }
}

const read = (db: D1Database) => one<Row>(db, `SELECT host, port, address, password, app_url FROM mail_server WHERE id = 1`);

/** What the form shows: never the password. */
export async function mailServerDto(db: D1Database): Promise<MailServerDto> {
  const r = await read(db);
  return r && { host: r.host, port: r.port, address: r.address };
}

/** The saved mailbox ready to send from. `password` is empty when it can no longer be read (the portal's secret changed). */
export async function loadMailServer(env: Env): Promise<SmtpServer | null> {
  const r = await read(env.DB);
  if (!r) return null;
  const password = env.BOOTSTRAP_ADMIN_PASSWORD ? await decrypt(env.BOOTSTRAP_ADMIN_PASSWORD, r.password) : null;
  return { host: r.host, port: r.port, address: r.address, password: password ?? '' };
}

/** The portal's address kept with the mailbox, for work that has no request (the daily job). */
export async function savedAppUrl(db: D1Database): Promise<string | undefined> {
  try { return (await read(db))?.app_url ?? undefined; } catch { return undefined; }
}

/** body: {host, port, address, password?}. Without a password the saved one is kept, only for the same server and address. */
export async function setMailServer(db: D1Database, env: Env, actorId: number, body: Obj): Promise<MailServerDto> {
  const host = typeof body.host === 'string' ? body.host.trim().toLowerCase() : '';
  const address = typeof body.address === 'string' ? body.address.trim() : '';
  const port = Number(body.port);
  const typed = typeof body.password === 'string' ? body.password : '';
  if (!HOST_RE.test(host)) throw bad('mail_host');
  if (!SMTP_PORTS.includes(port)) throw bad('mail_port');
  if (!ADDRESS_RE.test(address) || address.length > 254) throw bad('mail_address');
  if (typed.length > 200 || /[\r\n\0]/.test(typed)) throw bad('mail_password');
  if (!env.BOOTSTRAP_ADMIN_PASSWORD) throw bad('mail_secret');
  const old = await read(db);
  let password: string;
  if (typed) password = await encrypt(env.BOOTSTRAP_ADMIN_PASSWORD, typed);
  // A saved password is never sent to another server than the one it was typed for.
  else if (old && old.host === host && old.address === address) password = old.password;
  else throw bad('mail_password');
  await batch(db, [
    db.prepare(
      `INSERT INTO mail_server(id, host, port, address, password, app_url, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET host = excluded.host, port = excluded.port, address = excluded.address, password = excluded.password,
         app_url = excluded.app_url, updated_at = excluded.updated_at`,
    ).bind(host, port, address, password, env.APP_URL ?? null, new Date().toISOString()),
    auditStatement(db, actorId, 'mail.server', {}, { host, port, address, passwordChanged: !!typed }),
  ]);
  return { host, port, address };
}

export async function removeMailServer(db: D1Database, actorId: number): Promise<null> {
  await batch(db, [
    db.prepare(`DELETE FROM mail_server WHERE id = 1`),
    auditStatement(db, actorId, 'mail.server', {}, { removed: true }),
  ]);
  return null;
}

/** Sends one test email now with the saved mailbox and says how it went. body: {to} */
export async function testMailServer(env: Env, body: Obj, send = sendSmtp): Promise<{ sent: boolean; reason: string | null }> {
  const to = typeof body.to === 'string' ? body.to.trim() : '';
  if (!ADDRESS_RE.test(to) || to.length > 254) throw bad('mail_to');
  const server = await loadMailServer(env);
  if (!server) throw bad('mail_none');
  let reason: string | null = 'password';
  await sendMail(env, { to, ...testMail(env.APP_URL ? new URL(env.APP_URL).host : 'Target Management') }, async (s, msgs) => {
    const r = s.password ? await send(s, msgs, undefined, 15_000) : ['password'];
    reason = r[0] ?? null;
    return r;
  });
  return { sent: reason === null, reason };
}
