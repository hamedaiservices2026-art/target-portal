// Every email carries both languages; the recipient's language comes first.

export type Lang = 'en' | 'ar';
export type Mail = { subject: string; text: string; html: string };

export function esc(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

type Part = { subject: string; lines: string[]; linkLabel: string; summary?: { title: string; rows: [string, string][] } };

const fmt = (n: number) => Math.round(n).toLocaleString('en-US');

function compose(lang: Lang, en: Part, ar: Part, link: string | null): Mail {
  const parts: [Lang, Part][] = lang === 'ar' ? [['ar', ar], ['en', en]] : [['en', en], ['ar', ar]];
  const subject = parts.map(([, p]) => p.subject).join(' | ');
  const text = parts.map(([, p]) => [
    ...p.lines,
    ...(p.summary ? [p.summary.title, ...p.summary.rows.map(([a, b]) => `  ${a}: ${b}`)] : []),
    ...(link ? [`${p.linkLabel}: ${link}`] : []),
  ].join('\n')).join('\n\n---\n\n');
  const html = parts.map(([l, p]) => {
    const table = p.summary
      ? `<p><b>${esc(p.summary.title)}</b></p><table style="border-collapse:collapse;margin:0 0 12px">${p.summary.rows.map(([a, b], i) => {
        const last = i === p.summary!.rows.length - 1;
        const st = `border:1px solid #ccc;padding:4px 10px;${last ? 'font-weight:bold;background:#f2f4f8;' : ''}`;
        return `<tr><td style="${st}">${esc(a)}</td><td style="${st}text-align:right">${esc(b)}</td></tr>`;
      }).join('')}</table>`
      : '';
    const body = p.lines.map((x) => `<p>${esc(x)}</p>`).join('') + table
      + (link ? `<p><a href="${esc(link)}" style="display:inline-block;padding:10px 18px;background:#0b4ea2;color:#fff;border-radius:6px;text-decoration:none;font-weight:bold">${esc(p.linkLabel)}</a></p>` : '');
    return l === 'ar' ? `<div dir="rtl" lang="ar">${body}</div>` : `<div lang="en">${body}</div>`;
  }).join('<hr>');
  return { subject, text, html };
}

export type TurnInfo = { name: string; period: string; nodeName: string; deadline: string | null; link: string | null; lang?: Lang; summary?: { label: string; cases: number }[] };

const AR_CAT: Record<string, string> = { Total: 'الإجمالي' };
const sum = (i: TurnInfo, title: string, ar: boolean) => (i.summary?.length
  ? { title, rows: i.summary.map((r): [string, string] => [ar ? AR_CAT[r.label] ?? r.label : r.label, `${fmt(r.cases)}${ar ? ' كرتون' : ' cases'}`]) }
  : undefined);

/** "2027-01" as "January 2027" / "يناير 2027". */
export function monthName(period: string, lang: Lang): string {
  const d = new Date(`${period}-01T00:00:00Z`);
  if (!/^\d{4}-\d{2}$/.test(period) || Number.isNaN(d.getTime())) return period;
  return new Intl.DateTimeFormat(lang === 'ar' ? 'ar-EG-u-ca-gregory-nu-latn' : 'en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(d);
}

export function turnOpened(i: TurnInfo): Mail {
  const en = monthName(i.period, 'en');
  const ar = monthName(i.period, 'ar');
  return compose(i.lang ?? 'en',
    {
      subject: `${en} target: ${i.nodeName}`,
      lines: [`Hello ${i.name},`, `Your ${en} target is ready: ${i.nodeName}. Please review it, distribute it and submit it before the deadline.`, ...(i.deadline ? [`Deadline to finalize: ${i.deadline}`] : [])],
      linkLabel: 'Open my target',
      summary: sum(i, `Your target for ${en}`, false),
    },
    {
      subject: `هدف ${ar}: ${i.nodeName}`,
      lines: [`مرحباً ${i.name}،`, `هدف ${ar} جاهز: ${i.nodeName}. يرجى مراجعته وتوزيعه وإرساله قبل الموعد النهائي.`, ...(i.deadline ? [`الموعد النهائي للاعتماد: ${i.deadline}`] : [])],
      linkLabel: 'فتح هدفي',
      summary: sum(i, `هدفك لشهر ${ar}`, true),
    }, i.link);
}

export function deadlineReminder(i: TurnInfo): Mail {
  const en = monthName(i.period, 'en');
  const ar = monthName(i.period, 'ar');
  return compose(i.lang ?? 'en',
    {
      subject: `Reminder: ${en} target due tomorrow: ${i.nodeName}`,
      lines: [`Hello ${i.name},`, `The ${en} target of ${i.nodeName} is still in progress.`, ...(i.deadline ? [`Deadline: ${i.deadline} (tomorrow)`] : [])],
      linkLabel: 'Open my target',
      summary: sum(i, `Your target for ${en}`, false),
    },
    {
      subject: `تذكير: هدف ${ar} ينتهي غداً: ${i.nodeName}`,
      lines: [`مرحباً ${i.name}،`, `هدف ${ar} لـ ${i.nodeName} لم يكتمل بعد.`, ...(i.deadline ? [`الموعد النهائي: ${i.deadline} (غداً)`] : [])],
      linkLabel: 'فتح هدفي',
      summary: sum(i, `هدفك لشهر ${ar}`, true),
    }, i.link);
}

export type ErrorAlertInfo = { portal: string; place: string; message: string; at: string; test: boolean; link: string | null; lang?: Lang };

export function errorAlert(i: ErrorAlertInfo): Mail {
  // Riyadh time (UTC+3, no daylight saving).
  const at = new Date(new Date(i.at).getTime() + 3 * 3600_000).toISOString().slice(0, 16).replace('T', ' ');
  return compose(i.lang ?? 'en',
    {
      subject: i.test ? `Test alert (${i.portal})` : `Portal error (${i.portal})`,
      lines: i.test ? ['This is a test. Error alerts by email are working.']
        : [`An error happened in ${i.portal}.`, `Where: ${i.place}`, `Error: ${i.message}`, `Time: ${at} (Riyadh)`, 'The same error will not be sent again for 24 hours.'],
      linkLabel: 'Open the error list',
    },
    {
      subject: i.test ? `تنبيه تجريبي (${i.portal})` : `خطأ في البوابة (${i.portal})`,
      lines: i.test ? ['هذه رسالة تجريبية. تنبيهات الأخطاء بالبريد تعمل.']
        : [`حدث خطأ في ${i.portal}.`, `المكان: ${i.place}`, `الخطأ: ${i.message}`, `الوقت: ${at} (الرياض)`, 'لن يُرسل الخطأ نفسه مرة أخرى خلال 24 ساعة.'],
      linkLabel: 'فتح قائمة الأخطاء',
    }, i.link);
}

/** The test email of Cycle setup › Target emails. */
export function testMail(portal: string): Mail {
  return compose('en',
    { subject: `Test email (${portal})`, lines: ['This is a test. The portal can send emails from this mailbox.'], linkLabel: '' },
    { subject: `رسالة تجريبية (${portal})`, lines: ['هذه رسالة تجريبية. يمكن للبوابة إرسال البريد من هذا الصندوق.'], linkLabel: '' }, null);
}

export type DeptInfo = { period: string; deptName: string; link: string | null; lang?: Lang };

export function departmentComplete(i: DeptInfo): Mail {
  return compose(i.lang ?? 'en',
    {
      subject: `Department complete: ${i.deptName} (${i.period})`,
      lines: [`All turns in ${i.deptName} are submitted for period ${i.period}.`],
      linkLabel: 'Open',
    },
    {
      subject: `اكتمل القسم: ${i.deptName} (${i.period})`,
      lines: [`تم تسليم جميع الأدوار في ${i.deptName} للفترة ${i.period}.`],
      linkLabel: 'فتح',
    }, i.link);
}
