import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { all, one, run } from '../../src/worker/db';
import { mailReady, sendMail, sendMailBatch } from '../../src/worker/email';
import type { Env } from '../../src/worker/index';
import { loadMailServer, mailServerDto, removeMailServer, setMailServer, testMailServer } from '../../src/worker/services/mailServer';
import { headerText, mimeMessage, sendSmtp, type SmtpConnect, type SmtpServer } from '../../src/worker/smtp';

const server: SmtpServer = { host: 'mail.example.com', port: 465, address: 'targets@example.com', password: 'pass-ü' };
const msg = (to = 'a@example.com') => ({ to, subject: 'S', text: 't', html: '<p>t</p>' });

type Script = { hello?: string[]; auth?: string; rcpt?: (line: string) => string; silent?: boolean };
/** A mail server at the other end of the socket: answers each command and keeps what it was sent. */
function fake(script: Script = {}) {
  const seen: string[] = [];
  const opened: { port: number; secure: string | undefined }[] = [];
  const upgraded: boolean[] = [];
  const socketOf = (secure: boolean): ReturnType<SmtpConnect> => {
    const up = new TransformStream<Uint8Array, Uint8Array>();
    const down = new TransformStream<Uint8Array, Uint8Array>();
    const say = down.writable.getWriter();
    const put = (s: string) => say.write(new TextEncoder().encode(`${s}\r\n`)).catch(() => {});
    void (async () => {
      if (script.silent) return;
      if (!secure || !upgraded.length) void put('220 ready');
      const reader = up.readable.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let data = false;
      let login = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buf += dec.decode(value, { stream: true });
        for (let at = buf.indexOf('\r\n'); at >= 0; at = buf.indexOf('\r\n')) {
          const line = buf.slice(0, at);
          buf = buf.slice(at + 2);
          seen.push(`${secure ? '' : 'plain:'}${line}`);
          if (data) { if (line === '.') { data = false; void put('250 queued'); } continue; }
          if (login) { login--; void put(login ? '334 UGFzc3dvcmQ6' : script.auth ?? '235 ok'); continue; }
          if (line.startsWith('EHLO')) {
            const caps = script.hello ?? ['STARTTLS', 'AUTH PLAIN LOGIN'];
            void put([...caps.map((c) => `250-${c}`), '250 HELP'].join('\r\n'));
          } else if (line === 'STARTTLS') { void put('220 go'); reader.releaseLock(); return; }
          else if (line === 'AUTH LOGIN') { login = 2; void put('334 VXNlcm5hbWU6'); }
          else if (line.startsWith('AUTH PLAIN')) void put(script.auth ?? '235 ok');
          else if (line.startsWith('RCPT')) void put(script.rcpt?.(line) ?? '250 ok');
          else if (line === 'DATA') { data = true; void put('354 go'); }
          else if (line === 'QUIT') { void put('221 bye'); }
          else void put('250 ok');
        }
      }
    })().catch(() => {});
    return {
      readable: down.readable, writable: up.writable, opened: Promise.resolve({}), close: async () => {},
      startTls: () => { upgraded.push(true); return socketOf(true); },
    } as unknown as ReturnType<SmtpConnect>;
  };
  const open: SmtpConnect = (address, options) => {
    opened.push({ port: Number((address as { port: number }).port), secure: options.secureTransport });
    return socketOf(options.secureTransport === 'on');
  };
  return { open, seen, opened, upgraded };
}
const plainLogin = btoa(String.fromCharCode(...new TextEncoder().encode('\0targets@example.com\0pass-ü')));

describe('sendSmtp', () => {
  it('port 465: encrypted from the start, one sign-in for all messages', async () => {
    const f = fake();
    expect(await sendSmtp(server, [msg('a@example.com'), msg('b@example.com')], f.open)).toEqual([null, null]);
    expect(f.opened).toEqual([{ port: 465, secure: 'on' }]);
    expect(f.seen.filter((l) => l.startsWith('AUTH'))).toEqual([`AUTH PLAIN ${plainLogin}`]);
    expect(f.seen.filter((l) => l.startsWith('RCPT'))).toEqual(['RCPT TO:<a@example.com>', 'RCPT TO:<b@example.com>']);
    expect(f.seen).toContain('MAIL FROM:<targets@example.com>');
  });

  it('port 587: the password is sent only after the connection is encrypted', async () => {
    const f = fake();
    expect(await sendSmtp({ ...server, port: 587 }, [msg()], f.open)).toEqual([null]);
    expect(f.opened[0]!.secure).toBe('starttls');
    expect(f.upgraded).toHaveLength(1);
    expect(f.seen.filter((l) => l.startsWith('plain:'))).toEqual(['plain:EHLO example.com', 'plain:STARTTLS']);
    expect(f.seen).toContain(`AUTH PLAIN ${plainLogin}`);
  });

  it('port 587 without encryption on offer: stops before the password', async () => {
    const f = fake({ hello: ['AUTH PLAIN'] });
    expect(await sendSmtp({ ...server, port: 587 }, [msg()], f.open)).toEqual(['tls']);
    expect(f.seen.join()).not.toContain('AUTH');
  });

  it('a server with AUTH LOGIN only', async () => {
    const f = fake({ hello: ['AUTH LOGIN'] });
    expect(await sendSmtp(server, [msg()], f.open)).toEqual([null]);
    expect(f.seen).toContain(btoa('targets@example.com'));
  });

  it('a wrong password fails every message', async () => {
    expect(await sendSmtp(server, [msg(), msg()], fake({ auth: '535 bad' }).open)).toEqual(['auth', 'auth']);
  });

  it('a refused or odd address fails alone; the rest are sent', async () => {
    const f = fake({ rcpt: (l) => (l.includes('no@') ? '550 unknown' : '250 ok') });
    expect(await sendSmtp(server, [msg('no@example.com'), msg('x@e.com>\r\nRCPT TO:<y@e.com'), msg('b@example.com')], f.open)).toEqual(['550', 'address', null]);
    expect(f.seen.join()).not.toContain('y@e.com');
  });

  it('a silent server and a failed connection', async () => {
    expect(await sendSmtp(server, [msg()], fake({ silent: true }).open, 50)).toEqual(['timeout']);
    expect(await sendSmtp(server, [msg()], () => { throw new Error('no route'); })).toEqual(['connect']);
  });
});

describe('the message', () => {
  it('long Arabic subjects are cut into words that decode back', () => {
    const subject = 'حان دورك لتوزيع هدف نوفمبر لـ فريق المبيعات | Your turn to split the November target';
    const h = headerText(subject);
    for (const l of h.split('\r\n ')) expect(l.length).toBeLessThanOrEqual(75);
    const back = h.split('\r\n ').map((w) => new TextDecoder().decode(Uint8Array.from(atob(w.slice(10, -2)), (c) => c.charCodeAt(0)))).join('');
    expect(back).toBe(subject);
  });
  it('a line break in the subject cannot add a header', () => {
    expect(headerText('Hi\r\nBcc: x@e.com')).toBe('Hi Bcc: x@e.com');
  });
  it('text and HTML, no line over 76 characters and none starting with a dot', () => {
    const m = mimeMessage('t@example.com', { ...msg(), html: `<p>${'.é'.repeat(300)}</p>` }, new Date('2026-12-29T08:00:00Z'), 'id1');
    expect(m).toContain('Date: Tue, 29 Dec 2026 08:00:00 +0000');
    expect(m).toContain('Message-ID: <id1@example.com>');
    for (const l of m.split('\r\n')) { expect(l.length).toBeLessThanOrEqual(76); expect(l.startsWith('.')).toBe(false); }
  });
});

describe('the saved mail server', () => {
  const e: Env = { ...env, BOOTSTRAP_ADMIN_PASSWORD: 'secret-1', APP_URL: 'https://app.test' };
  const form = { host: 'Mail.Example.com', port: 465, address: 'targets@example.com', password: 'mailbox-pw' };
  beforeEach(async () => {
    for (const t of ['mail_server', 'email_log', 'audit']) await run(env.DB, `DELETE FROM ${t}`);
    await run(env.DB, `INSERT OR IGNORE INTO users(id, username, name, pw_hash, pw_salt, role) VALUES (1, 'adm', 'Admin', 'h', 's', 'admin')`);
  });

  it('stores the password encrypted, and neither the answer nor the history has it', async () => {
    expect(await mailReady(e)).toBe(false);
    expect(await setMailServer(env.DB, e, 1, form)).toEqual({ host: 'mail.example.com', port: 465, address: 'targets@example.com' });
    expect(await mailReady(e)).toBe(true);
    expect((await one<{ password: string }>(env.DB, `SELECT password FROM mail_server`))!.password).not.toContain('mailbox-pw');
    expect(JSON.stringify([await mailServerDto(env.DB), await all(env.DB, `SELECT * FROM audit`)])).not.toContain('mailbox-pw');
    expect((await loadMailServer(e))!.password).toBe('mailbox-pw');
    expect((await loadMailServer({ ...e, BOOTSTRAP_ADMIN_PASSWORD: 'other' }))!.password).toBe('');
  });

  it('keeps the saved password for the same mailbox only', async () => {
    await setMailServer(env.DB, e, 1, form);
    await setMailServer(env.DB, e, 1, { ...form, port: 587, password: '' });
    expect(await loadMailServer(e)).toMatchObject({ port: 587, password: 'mailbox-pw' });
    await expect(setMailServer(env.DB, e, 1, { ...form, host: 'mail.other.com', password: '' })).rejects.toThrow();
    await expect(setMailServer(env.DB, e, 1, { ...form, address: 'x@example.com', password: undefined })).rejects.toThrow();
  });

  it('refuses port 25, bare IPs, localhost and a portal without a secret', async () => {
    for (const x of [{ port: 25 }, { host: '10.0.0.1' }, { host: 'localhost' }, { address: 'a@b' }]) await expect(setMailServer(env.DB, e, 1, { ...form, ...x })).rejects.toThrow();
    await expect(setMailServer(env.DB, { ...e, BOOTSTRAP_ADMIN_PASSWORD: undefined }, 1, form)).rejects.toThrow();
  });

  it('is used before Brevo; every message is sent once and logged', async () => {
    await setMailServer(env.DB, e, 1, form);
    const got: string[] = [];
    const brevo = { ...e, BREVO_API_KEY: 'k', MAIL_FROM: 'f@example.com' };
    await sendMailBatch(brevo, Array.from({ length: 10 }, (_x, i) => msg(`u${i}@example.com`)), async (s, ms) => {
      expect(s.password).toBe('mailbox-pw');
      got.push(...ms.map((m) => m.to));
      return ms.map((m) => (m.to === 'u3@example.com' ? '550' : null));
    });
    expect(got.sort()).toEqual(Array.from({ length: 10 }, (_x, i) => `u${i}@example.com`));
    const log = await all<{ to_addr: string; result: string }>(env.DB, `SELECT to_addr, result FROM email_log`);
    expect(log).toHaveLength(10);
    expect(log.filter((r) => r.result !== 'sent')).toEqual([{ to_addr: 'u3@example.com', result: 'failed:smtp:550' }]);
  });

  it('the test email says why it failed; after removing the server emails are only logged', async () => {
    await expect(testMailServer(e, { to: 'me@example.com' })).rejects.toThrow();
    await setMailServer(env.DB, e, 1, form);
    expect(await testMailServer(e, { to: 'me@example.com' }, async () => ['auth'])).toEqual({ sent: false, reason: 'auth' });
    expect(await testMailServer(e, { to: 'me@example.com' }, async () => [null])).toEqual({ sent: true, reason: null });
    expect(await testMailServer({ ...e, BOOTSTRAP_ADMIN_PASSWORD: 'other' }, { to: 'me@example.com' })).toEqual({ sent: false, reason: 'password' });
    await removeMailServer(env.DB, 1);
    expect(await sendMail(e, msg())).toBe('logged');
  });
});
