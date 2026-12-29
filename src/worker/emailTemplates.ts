// Every email is in English only (the owner's choice, December 2026).

export type Mail = { subject: string; text: string; html: string };

export function esc(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** A target by pack (rows) and by the people or routes right below (columns). Group rows are category totals. */
export type TargetTable = { by: string; cols: { label: string; sub: string }[]; rows: { label: string; group: boolean; total: number; cells: number[] }[] };
/** A plain list with a heading; `bad` rows are marked in red. */
type List = { head: string[]; numCol: number; rows: { cells: string[]; bad: boolean }[] };
type Part = { subject: string; lines: string[]; linkLabel: string; list?: List; table?: { title: string; t: TargetTable } };

const fmt = (n: number) => Math.round(n).toLocaleString('en-US');

function tableText(t: TargetTable): string[] {
  return t.rows.map((r) => `${r.group ? '' : '  '}${r.label}: ${fmt(r.total)} cases (${t.cols.map((c, i) => `${c.label}: ${fmt(r.cells[i]!)}`).join(', ')})`);
}

/** Plain cells without a style each: a long table must stay under the size at which Gmail cuts an email. */
function tableHtml(t: TargetTable): string {
  const head = `<tr bgcolor="#0b4ea2" style="color:#fff"><th align="left">Pack</th><th>Total</th>${t.cols.map((c) => `<th>${esc(c.label)}${c.sub ? `<br><small>${esc(c.sub)}</small>` : ''}</th>`).join('')}</tr>`;
  const rows = t.rows.map((r) => `<tr align="right"${r.group ? ' bgcolor="#e8eef7" style="font-weight:bold"' : ''}><td align="left">${esc(r.label)}</td><td><b>${fmt(r.total)}</b></td>${r.cells.map((n) => `<td>${fmt(n)}</td>`).join('')}</tr>`);
  return `<div style="overflow-x:auto"><table border="1" cellspacing="0" cellpadding="5" style="border-collapse:collapse;border-color:#ccd5e3;font-size:13px;margin:0 0 14px">${head}${rows.join('')}</table></div>`;
}

function listHtml(l: List): string {
  const al = (i: number) => (i === l.numCol ? ' align="right"' : ' align="left"');
  const head = `<tr bgcolor="#0b4ea2" style="color:#fff">${l.head.map((h, i) => `<th${al(i)}>${esc(h)}</th>`).join('')}</tr>`;
  const rows = l.rows.map((r) => `<tr${r.bad ? ' style="color:#c62f2f;font-weight:bold"' : ''}>${r.cells.map((c, i) => `<td${al(i)}>${esc(c)}</td>`).join('')}</tr>`);
  return `<div style="overflow-x:auto"><table border="1" cellspacing="0" cellpadding="5" style="border-collapse:collapse;border-color:#ccd5e3;font-size:13px;margin:0 0 14px">${head}${rows.join('')}</table></div>`;
}

function compose(p: Part, link: string | null): Mail {
  const text = [
    ...p.lines,
    ...(p.list ? p.list.rows.map((r) => `  ${r.cells.join(' | ')}`) : []),
    ...(p.table ? [p.table.title, ...tableText(p.table.t)] : []),
    ...(link ? [`${p.linkLabel}: ${link}`] : []),
  ].join('\n');
  const html = `<div lang="en" style="font-family:Arial,sans-serif;font-size:14px">${p.lines.map((x) => `<p>${esc(x)}</p>`).join('')}${
    p.list ? listHtml(p.list) : ''}${
    p.table ? `<p><b>${esc(p.table.title)}</b></p>${tableHtml(p.table.t)}` : ''}${
    link ? `<p><a href="${esc(link)}" style="display:inline-block;padding:10px 18px;background:#0b4ea2;color:#fff;border-radius:6px;text-decoration:none;font-weight:bold">${esc(p.linkLabel)}</a></p>` : ''}</div>`;
  return { subject: p.subject, text, html };
}

export type TurnInfo = { name: string; period: string; nodeName: string; deadline: string | null; link: string | null; submitted?: boolean; table?: TargetTable | null };

/** "2027-01" as "January 2027". */
export function monthName(period: string): string {
  const d = new Date(`${period}-01T00:00:00Z`);
  if (!/^\d{4}-\d{2}$/.test(period) || Number.isNaN(d.getTime())) return period;
  return new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(d);
}

const tableOf = (i: TurnInfo, month: string) => (i.table ? { title: `Your target for ${month}, in cases, by pack and by ${i.table.by}`, t: i.table } : undefined);

export function turnOpened(i: TurnInfo): Mail {
  const month = monthName(i.period);
  return compose({
    subject: `${month} target: ${i.nodeName}`,
    lines: [
      `Hello ${i.name},`,
      ...(i.submitted
        ? [`This is your ${month} target: ${i.nodeName}. You already submitted it.`]
        : [`Your ${month} target is ready: ${i.nodeName}. Please review it, distribute it and submit it before the deadline.`, ...(i.deadline ? [`Deadline to finalize: ${i.deadline}`] : [])]),
    ],
    linkLabel: 'Open my target',
    table: tableOf(i, month),
  }, i.link);
}

export function deadlineReminder(i: TurnInfo): Mail {
  const month = monthName(i.period);
  return compose({
    subject: `Reminder: ${month} target due tomorrow: ${i.nodeName}`,
    lines: [`Hello ${i.name},`, `The ${month} target of ${i.nodeName} is still in progress.`, ...(i.deadline ? [`Deadline: ${i.deadline} (tomorrow)`] : [])],
    linkLabel: 'Open my target',
    table: tableOf(i, month),
  }, i.link);
}

export type SentRow = { name: string; nodeName: string; email: string | null; total: number; status: 'sent' | 'failed' | 'no_email' };
export type SentInfo = { period: string; from: string | null; rows: SentRow[]; table: TargetTable | null; link: string | null };
const SENT_LABEL = { sent: 'Sent', failed: 'NOT sent', no_email: 'NOT sent: no email address' } as const;

/** To the admins: who was emailed their target, who was not, and the numbers. `from`: who submitted; null: "Send to everyone". */
export function targetsSent(i: SentInfo): Mail {
  const month = monthName(i.period);
  const sent = i.rows.filter((r) => r.status === 'sent').length;
  return compose({
    subject: `${month} targets emailed: ${sent} of ${i.rows.length}${i.from ? `, ${i.from}` : ''}`,
    lines: [
      'Hello,',
      i.from ? `The ${month} target moved to the next level ${i.from}.` : `The ${month} targets were sent from "Send the targets to everyone".`,
      sent === i.rows.length ? `All ${sent} people below were emailed their target.` : `${sent} of ${i.rows.length} people were emailed their target. Please check the ones in red.`,
    ],
    linkLabel: 'Open the portal',
    list: {
      head: ['Name', 'Target of', 'Email', 'Target (cases)', 'Status'], numCol: 3,
      rows: i.rows.map((r) => ({ cells: [r.name, r.nodeName, r.email ?? '', fmt(r.total), SENT_LABEL[r.status]], bad: r.status !== 'sent' })),
    },
    table: i.table ? { title: `The ${month} target they received, in cases, by pack`, t: i.table } : undefined,
  }, i.link);
}

export type ErrorAlertInfo = { portal: string; place: string; message: string; at: string; test: boolean; link: string | null };

export function errorAlert(i: ErrorAlertInfo): Mail {
  // Riyadh time (UTC+3, no daylight saving).
  const at = new Date(new Date(i.at).getTime() + 3 * 3600_000).toISOString().slice(0, 16).replace('T', ' ');
  return compose({
    subject: i.test ? `Test alert (${i.portal})` : `Portal error (${i.portal})`,
    lines: i.test ? ['This is a test. Error alerts by email are working.']
      : [`An error happened in ${i.portal}.`, `Where: ${i.place}`, `Error: ${i.message}`, `Time: ${at} (Riyadh)`, 'The same error will not be sent again for 24 hours.'],
    linkLabel: 'Open the error list',
  }, i.link);
}

/** The test email of Cycle setup › Target emails. */
export function testMail(portal: string): Mail {
  return compose({ subject: `Test email (${portal})`, lines: ['This is a test. The portal can send emails from this mailbox.'], linkLabel: '' }, null);
}

export type DeptInfo = { period: string; deptName: string; link: string | null };

export function departmentComplete(i: DeptInfo): Mail {
  return compose({
    subject: `Department complete: ${i.deptName} (${i.period})`,
    lines: [`All turns in ${i.deptName} are submitted for period ${i.period}.`],
    linkLabel: 'Open',
  }, i.link);
}
