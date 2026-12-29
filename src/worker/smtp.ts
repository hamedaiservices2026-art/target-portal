// A small SMTP client on Cloudflare's TCP sockets: signs in to one mailbox and
// sends a list of messages over one connection. The connection is always
// encrypted (port 465 from the start, other ports by STARTTLS) before the
// password is sent. Workers cannot use port 25.
import { connect } from 'cloudflare:sockets';
import type { MailMsg } from './email';

export type SmtpServer = { host: string; port: number; address: string; password: string };
/** `null` = sent, else a short reason: connect, tls, auth, timeout, address or the server's reply code. */
export type SmtpOutcome = string | null;
export type SmtpSocket = Pick<Socket, 'readable' | 'writable' | 'opened' | 'close' | 'startTls'>;
export type SmtpConnect = (address: SocketAddress, options: SocketOptions) => SmtpSocket;

const SENDER_NAME = 'Target Management';
/** The whole conversation stops here: background work of a request is cut after 30 seconds. */
const DEADLINE_MS = 25_000;
const ADDRESS_RE = /^[\x21-\x7e]+@[A-Za-z0-9.-]+$/;

class SmtpError extends Error {}

const b64 = (bytes: Uint8Array): string => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const utf8 = (s: string) => new TextEncoder().encode(s);
const lines76 = (s: string) => (s.match(/.{1,76}/g) ?? ['']).join('\r\n');

/** A header value as RFC 2047 words (each at most 75 characters, never cutting a character in two). */
export function headerText(value: string): string {
  const clean = value.replace(/[\r\n]+/g, ' ');
  if (/^[\x20-\x7e]*$/.test(clean) && clean.length < 60 && !clean.includes('=?')) return clean;
  const words: string[] = [];
  let part = '';
  for (const ch of clean) {
    if (utf8(part + ch).length > 45) { words.push(part); part = ''; }
    part += ch;
  }
  if (part) words.push(part);
  return words.map((w) => `=?UTF-8?B?${b64(utf8(w))}?=`).join('\r\n ');
}

/** The message as sent: plain text and HTML, both base64 (so no line can start with a dot or be too long). */
export function mimeMessage(from: string, msg: MailMsg, now: Date, id: string): string {
  const mark = `=_${id}`;
  const part = (type: string, body: string) =>
    [`--${mark}`, `Content-Type: ${type}; charset=utf-8`, 'Content-Transfer-Encoding: base64', '', lines76(b64(utf8(body)))].join('\r\n');
  return [
    `From: "${SENDER_NAME}" <${from}>`,
    `To: <${msg.to}>`,
    `Subject: ${headerText(msg.subject)}`,
    `Date: ${now.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${id}@${from.split('@')[1]}>`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${mark}"`,
    '',
    part('text/plain', msg.text),
    part('text/html', msg.html),
    `--${mark}--`,
  ].join('\r\n');
}

/** Reads replies and writes commands on one socket. */
class Wire {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private writer: WritableStreamDefaultWriter<Uint8Array>;
  private text = '';
  private decoder = new TextDecoder();
  constructor(socket: SmtpSocket) {
    this.reader = (socket.readable as ReadableStream<Uint8Array>).getReader();
    this.writer = (socket.writable as WritableStream<Uint8Array>).getWriter();
  }
  /** One reply, which can span lines: "250-..." continues, "250 ..." ends it. */
  async reply(): Promise<{ code: number; lines: string[] }> {
    const lines: string[] = [];
    for (;;) {
      const at = this.text.indexOf('\n');
      if (at < 0) {
        const { value, done } = await this.reader.read();
        if (done) throw new SmtpError('connect');
        this.text += this.decoder.decode(value, { stream: true });
        if (this.text.length > 64_000) throw new SmtpError('connect');
        continue;
      }
      const line = this.text.slice(0, at).replace(/\r$/, '');
      this.text = this.text.slice(at + 1);
      lines.push(line.slice(4));
      if (!/^\d{3}-/.test(line)) return { code: Number(line.slice(0, 3)) || 0, lines };
    }
  }
  async send(text: string): Promise<void> { await this.writer.write(utf8(`${text}\r\n`)); }
  async command(text: string): Promise<{ code: number; lines: string[] }> { await this.send(text); return this.reply(); }
  /** Lets go of the streams so the socket can be upgraded. Anything received before encryption is dropped. */
  release(): void { this.reader.releaseLock(); this.writer.releaseLock(); }
}

const ok = (r: { code: number }, ...codes: number[]) => {
  if (!codes.includes(r.code)) throw new SmtpError(String(r.code || 'connect'));
};

async function converse(server: SmtpServer, msgs: MailMsg[], out: SmtpOutcome[], open: SmtpConnect, hold: (s: SmtpSocket) => void): Promise<void> {
  const domain = server.address.split('@')[1]!;
  const direct = server.port === 465;
  let socket = open({ hostname: server.host, port: server.port }, { secureTransport: direct ? 'on' : 'starttls', allowHalfOpen: false });
  hold(socket);
  try { await socket.opened; } catch { throw new SmtpError('connect'); }
  let wire = new Wire(socket);
  ok(await wire.reply(), 220);
  let hello = await wire.command(`EHLO ${domain}`);
  ok(hello, 250);
  if (!direct) {
    if (!hello.lines.some((l) => /^STARTTLS\b/i.test(l))) throw new SmtpError('tls');
    if ((await wire.command('STARTTLS')).code !== 220) throw new SmtpError('tls');
    wire.release();
    socket = socket.startTls();
    hold(socket);
    try { await socket.opened; } catch { throw new SmtpError('tls'); }
    wire = new Wire(socket);
    hello = await wire.command(`EHLO ${domain}`);
    ok(hello, 250);
  }
  const methods = hello.lines.find((l) => /^AUTH[ =]/i.test(l))?.toUpperCase() ?? '';
  let auth: { code: number };
  if (/\bLOGIN\b/.test(methods) && !/\bPLAIN\b/.test(methods)) {
    ok(await wire.command('AUTH LOGIN'), 334);
    ok(await wire.command(b64(utf8(server.address))), 334);
    auth = await wire.command(b64(utf8(server.password)));
  } else {
    auth = await wire.command(`AUTH PLAIN ${b64(utf8(`\0${server.address}\0${server.password}`))}`);
  }
  if (auth.code !== 235) throw new SmtpError(auth.code >= 500 ? 'auth' : String(auth.code || 'connect'));

  for (const [i, msg] of msgs.entries()) {
    if (!ADDRESS_RE.test(msg.to) || /[<>]/.test(msg.to)) { out[i] = 'address'; continue; }
    const from = await wire.command(`MAIL FROM:<${server.address}>`);
    const rcpt = from.code === 250 ? await wire.command(`RCPT TO:<${msg.to}>`) : from;
    const data = rcpt.code === 250 || rcpt.code === 251 ? await wire.command('DATA') : rcpt;
    if (data.code !== 354) {
      out[i] = String(data.code || 'connect');
      await wire.command('RSET');
      continue;
    }
    const done = await wire.command(`${mimeMessage(server.address, msg, new Date(), crypto.randomUUID())}\r\n.`);
    out[i] = done.code === 250 ? null : String(done.code || 'connect');
  }
  await wire.send('QUIT');
}

/** Sends the messages one after the other over one connection. Never throws: one outcome per message, in order. */
export async function sendSmtp(server: SmtpServer, msgs: MailMsg[], open: SmtpConnect = connect as unknown as SmtpConnect, deadlineMs = DEADLINE_MS): Promise<SmtpOutcome[]> {
  const out: SmtpOutcome[] = msgs.map(() => 'pending');
  let socket: SmtpSocket | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let why = 'connect';
  try {
    await Promise.race([
      converse(server, msgs, out, open, (s) => { socket = s; }),
      new Promise<never>((_, no) => { timer = setTimeout(() => no(new SmtpError('timeout')), deadlineMs); }),
    ]);
  } catch (e) {
    if (e instanceof SmtpError) why = e.message;
  } finally {
    clearTimeout(timer);
    // Not awaited: closing can wait on a server that does not answer.
    try { void (socket as SmtpSocket | null)?.close().catch(() => {}); } catch { /* already closed */ }
  }
  return out.map((x) => (x === 'pending' ? why : x));
}
