// The approval workbook from the admin's own template (Cycle setup): the
// template's file is kept as it is (logo, title box, colours, Total rows, Pack
// Mix, signature line, macros) and only the numbers are written: on the first
// sheet TARGET, YAGO, PAGO and PLAN of each pack row, on "By Manager" the
// target of each pack per channel. The month replaces the template's month
// (sheet name, title, the date cell). Formulas stay and Excel recalculates them
// on open. Pure module (no DOM): the caller saves the bytes.
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import type { Grid } from './compute';

export type TemplateInput = {
  period: string;
  target: Grid; yago: Grid; pago: Grid; plan: Grid;
  /**
   * Channel column label -> target by pack (the "By Manager" sheet). `alias`:
   * other names of the channel (its Head's name and code, for the Mix sheet);
   * `sales`: the channel's sales by month and pack (YAGO sheet, Mix sheet).
   */
  channels: { label: string; g: Grid; alias?: string[]; sales?: Record<string, Grid> }[];
  /** Category of a pack code (CSD, Water, LRB-Others): the Mix sheet is CSD. */
  catOf?: (code: string) => string;
  /** A row's pack name -> pack code (null: not a pack of the master). */
  codeOf: (name: string) => string | null;
};

export type TemplateResult = {
  data: Uint8Array;
  /** Packs with a target that the template has no row for. */
  missing: string[];
  /** Rows of the template whose name is not a known pack (their numbers are cleared). */
  unknown: string[];
  /** Department rows of the Mix sheet that match no channel (their numbers are cleared). */
  unmatched: string[];
  /** Channels with a target that have no column on By Manager (their target is not in its totals). */
  noColumn: string[];
  /** Packs with a channel target that have no row on By Manager. */
  bmMissing: string[];
  /** Packs the template had no row for: a row was added for them. */
  added: string[];
  /** The target's total, and what the first sheet and By Manager add up to (By Manager: null when it has no packs). */
  check: { target: number; first: number; byMgr: number | null };
  /** Rows taken out of the template: their packs have no target. */
  removed: string[];
  /** The template is a macro-enabled workbook (.xlsm). */
  macro: boolean;
};

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const MONTH_RE = new RegExp(`\\b(${MONTHS.join('|')})(\\s+)(\\d{4})(\\s+Target)`, 'gi');

const unesc = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
const squash = (s: string) => s.toLowerCase().replace(/[\s_\-./–]+/g, '');

/** Column letters -> 0-based index. */
function colIndex(col: string): number {
  let n = 0;
  for (const ch of col) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

type Cell = { col: string; row: number; attrs: string; inner: string | null };

function parseCells(rowInner: string): Cell[] {
  const out: Cell[] = [];
  const re = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
  for (let m = re.exec(rowInner); m; m = re.exec(rowInner)) {
    const ref = /\br="([A-Z]+)(\d+)"/.exec(m[1]!);
    if (!ref) continue;
    out.push({ col: ref[1]!, row: Number(ref[2]), attrs: m[1]!, inner: m[2] ?? null });
  }
  return out;
}

const writeCell = (c: Cell) => (c.inner === null || c.inner === '' ? `<c${c.attrs}/>` : `<c${c.attrs}>${c.inner}</c>`);

/** The text of a cell (shared string, inline string or value). */
function cellText(c: Cell | undefined, shared: string[]): string {
  if (!c || !c.inner) return '';
  const t = /\bt="(\w+)"/.exec(c.attrs)?.[1];
  if (t === 's') { const v = /<v>([^<]*)<\/v>/.exec(c.inner)?.[1]; return v === undefined ? '' : shared[Number(v)] ?? ''; }
  if (t === 'inlineStr') return unesc([...c.inner.matchAll(/<t[^>]*>([^<]*)<\/t>/g)].map((x) => x[1]).join(''));
  const v = /<v>([^<]*)<\/v>/.exec(c.inner)?.[1];
  return v === undefined ? '' : unesc(v);
}

type Sheet = { rows: { r: number; open: string; cells: Cell[] }[]; before: string; after: string };

function parseSheet(xml: string): Sheet {
  const a = xml.indexOf('<sheetData');
  const b = xml.indexOf('</sheetData>');
  if (a < 0 || b < 0) {
    // An empty sheet: <sheetData/>.
    const s = xml.indexOf('<sheetData/>');
    return { rows: [], before: s < 0 ? xml : `${xml.slice(0, s)}<sheetData>`, after: s < 0 ? '' : `</sheetData>${xml.slice(s + 12)}` };
  }
  const openEnd = xml.indexOf('>', a) + 1;
  const body = xml.slice(openEnd, b);
  const rows: Sheet['rows'] = [];
  const re = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
  for (let m = re.exec(body); m; m = re.exec(body)) {
    const r = Number(/\br="(\d+)"/.exec(m[1]!)?.[1] ?? 0);
    rows.push({ r, open: m[1]!, cells: parseCells(m[2] ?? '') });
  }
  return { rows, before: xml.slice(0, openEnd), after: xml.slice(b) };
}

const writeSheet = (s: Sheet) => s.before + s.rows.map((x) => (x.cells.length ? `<row${x.open}>${x.cells.map(writeCell).join('')}</row>` : `<row${x.open}/>`)).join('') + s.after;

/** Sets a cell to a number (null: empty), keeping its style; adds the cell when the row has none. */
function setNumber(row: Sheet['rows'][number], col: string, v: number | null) {
  let c = row.cells.find((x) => x.col === col);
  if (!c) {
    if (v === null) return;
    c = { col, row: row.r, attrs: ` r="${col}${row.r}"`, inner: null };
    const at = row.cells.findIndex((x) => colIndex(x.col) > colIndex(col));
    if (at < 0) row.cells.push(c); else row.cells.splice(at, 0, c);
  }
  c.attrs = c.attrs.replace(/\s+t="[^"]*"/, '');
  c.inner = v === null || !Number.isFinite(v) ? null : `<v>${v}</v>`;
}

/** Formula cells lose their saved result, so nothing old shows before Excel recalculates. */
function dropResults(s: Sheet) {
  for (const row of s.rows) {
    for (const c of row.cells) {
      if (c.inner && /<f[\s>/]/.test(c.inner)) {
        c.inner = c.inner.replace(/<v>[\s\S]*?<\/v>/, '');
        c.attrs = c.attrs.replace(/\s+t="(str|e|b|n)"/, '');
      }
    }
  }
}

/** The header row (a cell "Pack") and its columns by name. */
function header(s: Sheet, shared: string[]): { at: number; pack: string; cols: Map<string, string> } | null {
  for (let i = 0; i < s.rows.length; i++) {
    const cells = s.rows[i]!.cells;
    const p = cells.find((c) => norm(cellText(c, shared)) === 'pack');
    if (!p) continue;
    const cols = new Map<string, string>();
    for (const c of cells) if (c !== p) { const t = norm(cellText(c, shared)); if (t && !cols.has(t)) cols.set(t, c.col); }
    return { at: i, pack: p.col, cols };
  }
  return null;
}



/** A cell reference outside function names (LOG10 is not a cell). */
const REF_RE = /(?<![A-Za-z0-9_.])(\$?)([A-Z]{1,3})(\$?)(\d+)(?![\d(A-Za-z_])/g;

/**
 * Shared formulas written out in full on each cell, so a cell can be changed
 * or copied without breaking the cells that share its formula.
 */
function unshare(s: Sheet) {
  const masters = new Map<string, { f: string; col: number; row: number }>();
  for (const row of s.rows) for (const c of row.cells) {
    const m = /<f\b([^>]*)>([\s\S]*?)<\/f>/.exec(c.inner ?? '');
    if (m && /\bt="shared"/.test(m[1]!) && m[2]) masters.set(/\bsi="(\d+)"/.exec(m[1]!)?.[1] ?? '', { f: unesc(m[2]), col: colIndex(c.col), row: c.row });
  }
  const colName = (i: number) => { let n = i + 1; let out = ''; while (n > 0) { const r = (n - 1) % 26; out = String.fromCharCode(65 + r) + out; n = Math.floor((n - 1) / 26); } return out; };
  for (const row of s.rows) for (const c of row.cells) {
    const m = /<f\b([^>]*?)(?:\/>|>([\s\S]*?)<\/f>)/.exec(c.inner ?? '');
    if (!m || !/\bt="shared"/.test(m[1]!)) continue;
    const ms = masters.get(/\bsi="(\d+)"/.exec(m[1]!)?.[1] ?? '');
    if (!ms) continue;
    const dr = c.row - ms.row;
    const dc = colIndex(c.col) - ms.col;
    const f = ms.f.replace(REF_RE, (_x, d1: string, col: string, d2: string, r: string) =>
      `${d1}${d1 ? col : colName(colIndex(col) + dc)}${d2}${d2 ? r : Number(r) + dr}`);
    c.inner = c.inner!.replace(m[0], `<f>${esc(f)}</f>`);
  }
}

/** Whether a cell holds a formula. */
const hasFormula = (c: Cell | undefined) => !!c?.inner && /<f[\s>/]/.test(c.inner);
const formulaOf = (c: Cell | undefined) => (c?.inner ? unesc(/<f[^>]*>([\s\S]*?)<\/f>/.exec(c.inner)?.[1] ?? '') : '');
const isEmpty = (c: Cell | undefined) => !c || !c.inner || (!/<v>/.test(c.inner) && !hasFormula(c) && !/<is>/.test(c.inner));

/** Sets a cell to a formula (no saved result), keeping its style; adds the cell when the row has none. */
function setFormula(row: Sheet['rows'][number], col: string, f: string) {
  let c = row.cells.find((x) => x.col === col);
  if (!c) {
    c = { col, row: row.r, attrs: ` r="${col}${row.r}"`, inner: null };
    const at = row.cells.findIndex((x) => colIndex(x.col) > colIndex(col));
    if (at < 0) row.cells.push(c); else row.cells.splice(at, 0, c);
  }
  c.attrs = c.attrs.replace(/\s+t="[^"]*"/, '');
  c.inner = `<f>${esc(f)}</f>`;
}

/**
 * A formula of one sheet rewritten for another sheet of the same layout:
 * each reference goes to the row with the same name and the column with the
 * same header (the cell's own column follows the cell). Null when a reference
 * has no match, refers to another sheet, or there is no reference at all.
 */
function translate(f: string, rowTo: (r: number) => number | null, colTo: (c: string) => string | null): string | null {
  if (/!/.test(f) || !/[A-Z]{1,3}\$?\d/.test(f)) return null;
  let ok = true;
  const out = f.replace(REF_RE, (_m, d1: string, c: string, d2: string, r: string) => {
    const nc = colTo(c);
    const nr = rowTo(Number(r));
    if (!nc || nr === null) { ok = false; return _m; }
    return `${d1}${nc}${d2}${nr}`;
  });
  return ok ? out : null;
}

const isTotal = (name: string) => /^(total|grand total|sub ?total)\b/i.test(name.trim());

function readShared(xml: string | undefined): string[] {
  if (!xml) return [];
  return [...xml.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => unesc([...m[1]!.matchAll(/<t[^>]*>([^<]*)<\/t>/g)].map((x) => x[1]).join('')));
}

type Head = { at: number; pack: string; cols: Map<string, string> };

/**
 * The totals of a by-channel sheet (By Manager, YAGO sales) rebuilt so every
 * sheet adds up the same way, whatever the template held (typed numbers, old
 * formulas, empty cells):
 * - a pack row: "Total TT" = its channels, "ABC" = the totals + the other channels;
 * - a total row ("Total CANS", "Total CSD"...): the formula of the same row of
 *   the first sheet's target column, applied to each column.
 * Rows after the last total row (notes, signatures) are left alone.
 */
function rebuildTotals(s: Sheet, h: Head, shared: string[], channels: Set<string>, first: { sheet: Sheet; h: Head } | null, codesOf: (name: string) => string[]) {
  const head = s.rows[h.at]!;
  const ordered = head.cells.filter((c) => colIndex(c.col) > colIndex(h.pack)).sort((a, b) => colIndex(a.col) - colIndex(b.col));
  type Col = { col: string; kind: 'chan' | 'total' | 'grand'; members: string[] };
  const cols: Col[] = [];
  let open: string[] = [];
  for (const c of ordered) {
    const name = norm(cellText(c, shared));
    if (!name) continue;
    if (name === 'abc' || name === 'grand total' || name === 'total') {
      const inTotals = new Set(cols.filter((x) => x.kind === 'total').flatMap((x) => x.members));
      cols.push({ col: c.col, kind: 'grand', members: cols.filter((x) => x.kind === 'total' || (x.kind === 'chan' && !inTotals.has(x.col))).map((x) => x.col) });
      break;
    }
    if (cols.some((x) => norm(cellText(head.cells.find((y) => y.col === x.col), shared)) === name)) break; // a second block (growth %)
    if (/^total\b/.test(name)) { cols.push({ col: c.col, kind: 'total', members: open }); open = []; continue; }
    if (channels.has(squash(name))) { cols.push({ col: c.col, kind: 'chan', members: [] }); open.push(c.col); continue; }
    break;
  }
  if (!cols.some((x) => x.kind !== 'chan')) return;
  const nameOf = (sh: Sheet, hh: Head, row: Sheet['rows'][number]) => norm(cellText(row.cells.find((c) => c.col === hh.pack), shared));
  const body = s.rows.slice(h.at + 1);
  let last = -1;
  body.forEach((row, i) => { if (isTotal(nameOf(s, h, row))) last = i; });
  // Rows by name, and by pack (a row "CSD_SSPET500" here is "CSD_SSPET500/400" on the first sheet).
  const myRows = new Map<string, number>();
  const byCode = new Map<string, number>();
  const codeKey = (n: string) => (isTotal(n) ? '' : codesOf(n).sort().join('|'));
  for (const row of body.slice(0, last + 1)) {
    const n = nameOf(s, h, row);
    if (n && !myRows.has(n)) myRows.set(n, row.r);
    const k = n ? codeKey(cellText(row.cells.find((c) => c.col === h.pack), shared).trim()) : '';
    if (k && !byCode.has(k)) byCode.set(k, row.r);
  }
  const fcol = first ? (first.h.cols.get('new target') ?? first.h.cols.get('target')) : undefined;
  for (const row of body.slice(0, last + 1)) {
    const name = nameOf(s, h, row);
    if (!name) continue;
    if (!isTotal(name)) {
      for (const c of cols) if (c.kind !== 'chan' && c.members.length) setFormula(row, c.col, c.members.map((m) => `${m}${row.r}`).join('+'));
      continue;
    }
    if (!first || !fcol) continue;
    const srow = first.sheet.rows.slice(first.h.at + 1).find((r) => nameOf(first.sheet, first.h, r) === name);
    const f = formulaOf(srow?.cells.find((c) => c.col === fcol));
    if (!f) continue;
    const rowTo = (r: number) => {
      const sr = first.sheet.rows.find((x) => x.r === r);
      const n = sr ? nameOf(first.sheet, first.h, sr) : '';
      if (!n) return null;
      const k = myRows.get(n) ?? byCode.get(codeKey(cellText(sr!.cells.find((c) => c.col === first.h.pack), shared).trim()));
      return k ?? null;
    };
    for (const c of cols) {
      const t = translate(f, rowTo, (x) => (x === fcol ? c.col : null));
      if (t) setFormula(row, c.col, t);
    }
  }
}


/** A cell or range reference, with its sheet when it names one. */
const XREF = /(?<![A-Za-z0-9_.$'"])((?:'(?:[^']|'')+'|[A-Za-z_][\w.]*)!)?(\$?)([A-Z]{1,3})(\$?)(\d+)(?::(\$?)([A-Z]{1,3})(\$?)(\d+))?(?![\d(A-Za-z_!])/g;
const sheetOf = (pre: string | undefined, here: string) => (pre ? pre.slice(0, -1).replace(/^'|'$/g, '').replace(/''/g, "'") : here).toLowerCase();

/**
 * A formula after a row was put in after row `at` of sheet `target`: rows below move down one; a range that
 * ends on row `at` takes the new row in too; in a total row, a lone reference to row `at` adds the new row.
 */
function shiftFormula(f: string, here: string, target: string, at: number, inTotal: boolean): string {
  return f.replace(XREF, (m, pre: string | undefined, d1: string, c1: string, d2: string, r1: string, d3?: string, c2?: string, d4?: string, r2?: string) => {
    if (sheetOf(pre, here) !== target.toLowerCase()) return m;
    const p = pre ?? '';
    const a = Number(r1);
    if (r2 === undefined) {
      if (a > at) return `${p}${d1}${c1}${d2}${a + 1}`;
      if (a === at && inTotal) return `SUM(${p}${d1}${c1}${d2}${at}:${d1}${c1}${d2}${at + 1})`;
      return m;
    }
    const b = Number(r2);
    return `${p}${d1}${c1}${d2}${a > at ? a + 1 : a}:${d3}${c2}${d4}${b >= at ? b + 1 : b}`;
  });
}

/** Cell ranges of an attribute (sqref, ref) after the new row: `grow` lets a range ending on `at` take it in. */
const shiftRanges = (refs: string, at: number, grow: boolean) => refs.replace(/(\$?[A-Z]{1,3}\$?)(\d+)(?::(\$?[A-Z]{1,3}\$?)(\d+))?/g, (_m, c1: string, r1: string, c2?: string, r2?: string) => {
  const a = Number(r1);
  if (r2 === undefined) return `${c1}${a > at ? a + 1 : a}`;
  const b = Number(r2);
  return `${c1}${a > at ? a + 1 : a}:${c2}${b > at || (grow && b === at) ? b + 1 : b}`;
});


/** A formula after row `at` of sheet `target` was taken out: rows below move up; a range loses the row; a lone
 * reference to it drops out of a sum (elsewhere it reads 0). */
function dropRowFormula(f: string, here: string, target: string, at: number): string {
  const GONE = '\u0001';
  let out = f.replace(XREF, (m, pre: string | undefined, d1: string, c1: string, d2: string, r1: string, d3?: string, c2?: string, d4?: string, r2?: string) => {
    if (sheetOf(pre, here) !== target.toLowerCase()) return m;
    const p = pre ?? '';
    const a = Number(r1);
    if (r2 === undefined) return a === at ? GONE : a > at ? `${p}${d1}${c1}${d2}${a - 1}` : m;
    const b = Number(r2);
    if (a === at && b === at) return GONE;
    return `${p}${d1}${c1}${d2}${a > at ? a - 1 : a}:${d3}${c2}${d4}${b >= at ? b - 1 : b}`;
  });
  if (!out.includes(GONE)) return out;
  out = out.replace(/\s*,\s*\u0001/g, '').replace(/\u0001\s*,\s*/g, '').replace(/\s*\+\s*\u0001/g, '').replace(/\u0001\s*\+\s*/g, '');
  return out.replace(/SUM\(\s*\u0001\s*\)/g, '0').replace(/\u0001/g, '0');
}

/** Cell ranges of an attribute after row `at` was taken out; '' when nothing is left. `whole`: a range on the row alone goes. */
const dropRowRanges = (refs: string, at: number, whole = false) => refs.split(/\s+/).map((x) => {
  const m = /^(\$?[A-Z]{1,3}\$?)(\d+)(?::(\$?[A-Z]{1,3}\$?)(\d+))?$/.exec(x);
  if (!m) return x;
  const a = Number(m[2]);
  const b = m[4] === undefined ? a : Number(m[4]);
  if (a === at && b === at) return '';
  if (whole && a <= at && b >= at && m[4] !== undefined && a === b - 1) return '';
  const na = a > at ? a - 1 : a;
  return m[4] === undefined ? `${m[1]}${na}` : `${m[1]}${na}:${m[3]}${b >= at ? b - 1 : b}`;
}).filter(Boolean).join(' ');

/** The template's file with the month's numbers. */
export function fillApprovalTemplate(file: Uint8Array, inp: TemplateInput): TemplateResult {
  const zip = unzipSync(file);
  const text = (p: string) => (zip[p] ? strFromU8(zip[p]!) : undefined);
  const put = (p: string, s: string) => { zip[p] = strToU8(s); };
  const shared = readShared(text('xl/sharedStrings.xml'));
  const month = MONTHS[Number(inp.period.slice(5)) - 1] ?? inp.period;
  const year = inp.period.slice(0, 4);

  // The sheets in workbook order, with their files.
  let wb = text('xl/workbook.xml') ?? '';
  const rels = text('xl/_rels/workbook.xml.rels') ?? '';
  const target = new Map([...rels.matchAll(/<Relationship\b[^>]*>/g)].map((m) => [/\bId="([^"]+)"/.exec(m[0])?.[1] ?? '', /\bTarget="([^"]+)"/.exec(m[0])?.[1] ?? '']));
  const sheets = [...wb.matchAll(/<sheet\b[^>]*>/g)].map((m) => {
    const t = target.get(/\br:id="([^"]+)"/.exec(m[0])?.[1] ?? '') ?? '';
    return { tag: m[0], name: unesc(/\bname="([^"]*)"/.exec(m[0])?.[1] ?? ''), path: t.startsWith('/') ? t.slice(1) : `xl/${t}` };
  });
  if (!sheets.length) throw new Error('The approval template has no sheets.');
  const first = sheets[0]!;
  const byMgr = sheets.find((s) => /by\s*manager/i.test(s.name)) ?? sheets[1];

  const used = new Set<string>();
  const noColumn: string[] = [];
  const bmMissing: string[] = [];
  const unknown: string[] = [];
  // A row's packs: the pack itself, or both packs of a combined row ("CSD_SSPET500/400" = CSD_SSPET500 + CSD_SSPET400).
  const codesOf = (name: string): string[] => {
    const one = inp.codeOf(name);
    if (one) return [one];
    const m = /^(.*?)(\d+)((?:\s*[/+]\s*\d+)+)$/.exec(name.trim());
    if (!m) return [];
    // The packs of the row that exist (a size no longer sold is simply not there).
    const list = [m[2]!, ...m[3]!.split(/[/+]/).map((x) => x.trim()).filter(Boolean)].map((n) => inp.codeOf(`${m[1]}${n}`)).filter(Boolean) as string[];
    return [...new Set(list)];
  };
  const chanKeys = new Set(inp.channels.flatMap((c) => [c.label, ...(c.alias ?? [])]).map(squash).filter(Boolean));
  const firstSrc = () => { const src = parseSheet(text(first.path) ?? ''); unshare(src); const hh = header(src, shared); return hh ? { sheet: src, h: hh } : null; };
  const sumOf = (g: Grid, codes: string[]) => (codes.some((c) => g[c] !== undefined) ? Math.round(codes.reduce((t, c) => t + (g[c] ?? 0), 0) * 100) / 100 : null);


  // ----- the pack rows of each sheet by pack follow the target: a row whose packs have no target goes, a pack with a
  // target and no row gets one (after the nearest pack of its category, so the totals that hold that row hold it),
  // and a row left with one pack of the target ("AquafinA_NRB_330/250") is named after that pack -----
  const added: string[] = [];
  // What each sheet adds up to (every pack once), to check against the target.
  const check = { target: Object.values(inp.target).reduce((t, n) => t + n, 0), first: 0, byMgr: null as number | null };
  const firstSeen = new Set<string>();
  const bmSeen = new Set<string>();
  const removed: string[] = [];
  const sheetRels = (path: string) => `${path.replace(/[^/]+$/, '')}_rels/${path.split('/').pop()}.rels`;
  /** Puts in a copy of row `at` below it (`add`), or takes row `at` out, on sheet `sh`: every reference follows. */
  const moveRows = (sh: (typeof sheets)[number], packCol: string, at: number, add: boolean, name?: string) => {
    for (const o of sheets) {
      const xo = text(o.path);
      if (!xo) continue;
      const so = parseSheet(xo);
      unshare(so);
      const mine = o === sh;
      const fx = (f: string, total: boolean) => (add ? shiftFormula(f, o.name, sh.name, at, total) : dropRowFormula(f, o.name, sh.name, at));
      for (const row of so.rows) {
        if (mine && !add && row.r === at) continue;
        const total = mine && isTotal(cellText(row.cells.find((c) => c.col === packCol), shared));
        for (const c of row.cells) {
          if (c.inner && /<f[\s>]/.test(c.inner)) c.inner = c.inner.replace(/(<f\b[^>]*>)([\s\S]*?)(<\/f>)/, (_m, x: string, f: string, z: string) => x + esc(fx(unesc(f), total)) + z);
        }
      }
      if (mine) {
        const i = so.rows.findIndex((x) => x.r === at);
        if (!add && i >= 0) so.rows.splice(i, 1);
        for (const row of so.rows) {
          if (row.r <= at) continue;
          row.r += add ? 1 : -1;
          row.open = row.open.replace(/\br="\d+"/, `r="${row.r}"`);
          for (const c of row.cells) { c.row = row.r; c.attrs = c.attrs.replace(/\br="([A-Z]+)\d+"/, `r="$1${row.r}"`); }
        }
        if (add && i >= 0) {
          const src = so.rows[i]!;
          const nr = at + 1;
          const cells: Cell[] = src.cells.map((c) => {
            const attrs = c.attrs.replace(/\br="([A-Z]+)\d+"/, `r="$1${nr}"`).replace(/\s+t="[^"]*"/, '');
            if (c.col === packCol) return { col: c.col, row: nr, attrs: `${attrs} t="inlineStr"`, inner: `<is><t>${esc(name ?? '')}</t></is>` };
            if (c.inner && /<f[\s>]/.test(c.inner)) {
              const f = formulaOf(c).replace(REF_RE, (m0, d1: string, col: string, d2: string, r: string) => (Number(r) === at && !d2 ? `${d1}${col}${d2}${nr}` : m0));
              return { col: c.col, row: nr, attrs, inner: `<f>${esc(f)}</f>` };
            }
            return { col: c.col, row: nr, attrs, inner: null };
          });
          so.rows.splice(i + 1, 0, { r: nr, open: src.open.replace(/\br="\d+"/, `r="${nr}"`), cells });
        }
        const rg = (r: string, grow: boolean) => (add ? shiftRanges(r, at, grow) : dropRowRanges(r, at));
        so.before = so.before.replace(/(<dimension\b[^>]*\bref=")([^"]*)(")/, (_m, x: string, r: string, z: string) => x + (rg(r, true) || 'A1') + z);
        so.after = so.after
          .replace(/<mergeCell\b[^>]*\bref="([^"]*)"[^>]*\/>/g, (m0, r: string) => { const n = add ? shiftRanges(r, at, false) : dropRowRanges(r, at, true); return n ? m0.replace(r, n) : ''; })
          .replace(/(<(?:conditionalFormatting|dataValidation|hyperlink|selection)\b[^>]*\b(?:sqref|ref)=")([^"]*)(")/g, (_m, x: string, r: string, z: string) => x + (rg(r, true) || 'A1') + z)
          .replace(/(<formula>)([\s\S]*?)(<\/formula>)/g, (_m, x: string, f: string, z: string) => x + esc(fx(unesc(f), false)) + z);
        // Pictures and text boxes below the row move with it.
        const dr = /Target="([^"]*drawing\d+\.xml)"/.exec(text(sheetRels(sh.path)) ?? '')?.[1];
        const dp = dr ? `xl/drawings/${dr.split('/').pop()}` : '';
        if (dp && text(dp)) put(dp, text(dp)!.replace(/(<xdr:row>)(\d+)(<\/xdr:row>)/g, (_m, x: string, n: string, z: string) => x + (Number(n) >= at ? Number(n) + (add ? 1 : -1) : Number(n)) + z));
      }
      put(o.path, writeSheet(so));
    }
    wb = wb.replace(/(<definedName\b[^>]*>)([^<]*)(<\/definedName>)/g, (_m, x: string, f: string, z: string) =>
      x + esc(add ? shiftFormula(unesc(f), '\u0000', sh.name, at, false) : dropRowFormula(unesc(f), '\u0000', sh.name, at)) + z);
  };
  if (inp.catOf) {
    const want = new Set<string>();
    for (const [p, n] of Object.entries(inp.target)) if (n) want.add(p);
    for (const c of inp.channels) for (const [p, n] of Object.entries(c.g)) if (n) want.add(p);
    // A pack with YAGO, PAGO or AOP and no target keeps its row too, so those totals are the screen's.
    for (const g of [inp.yago, inp.pago, inp.plan]) for (const [p, n] of Object.entries(g)) if (Math.round(n)) want.add(p);
    for (const sh of sheets) {
      const x0 = text(sh.path);
      if (!x0) continue;
      const h0 = header(parseSheet(x0), shared);
      if (!h0) continue;
      const packRows = () => {
        const sx = parseSheet(text(sh.path)!);
        const out: { r: number; name: string; codes: string[]; row: Sheet['rows'][number] }[] = [];
        for (const row of sx.rows.slice(h0.at + 1)) {
          const name = cellText(row.cells.find((c) => c.col === h0.pack), shared).trim();
          if (!name || isTotal(name)) continue;
          if (/^(som|pack mix)$/i.test(name)) break;
          out.push({ r: row.r, name, codes: codesOf(name), row });
        }
        return { sx, out };
      };
      if (!packRows().out.some((x) => x.codes.length)) continue;
      // A merged pack's old row (STING_240 next to CSD_CANS240, which it is now) goes: one row per pack.
      {
        const out = packRows().out.filter((x) => x.codes.length === 1);
        const byCode = new Map<string, typeof out>();
        for (const x of out) byCode.set(x.codes[0]!, [...(byCode.get(x.codes[0]!) ?? []), x]);
        const drop: number[] = [];
        for (const [code, list] of byCode) {
          if (list.length < 2) continue;
          const own = list.find((x) => squash(x.name) === squash(code)) ?? list[0]!;
          for (const x of list) if (x !== own) drop.push(x.r);
        }
        for (const r of drop.sort((a, b) => b - a)) {
          const x = out.find((y) => y.r === r)!;
          moveRows(sh, h0.pack, r, false);
          if (!removed.includes(x.name)) removed.push(x.name);
        }
      }
      // Rows with no pack of the target go (bottom up); a row left with one pack takes its name.
      for (const x of packRows().out.reverse()) {
        const keep = x.codes.filter((c) => want.has(c));
        if (keep.length || (!x.codes.length && !/[_\d]/.test(x.name))) continue;
        moveRows(sh, h0.pack, x.r, false);
        if (!removed.includes(x.name)) removed.push(x.name);
      }
      {
        const { sx, out } = packRows();
        let renamed = false;
        for (const x of out) {
          const keep = x.codes.filter((c) => want.has(c));
          if (keep.length !== 1 || x.codes.length === 1) continue;
          const c = x.row.cells.find((y) => y.col === h0.pack)!;
          c.attrs = `${c.attrs.replace(/\s+t="[^"]*"/, '')} t="inlineStr"`;
          c.inner = `<is><t>${esc(keep[0]!)}</t></is>`;
          renamed = true;
        }
        if (renamed) put(sh.path, writeSheet(sx));
      }
      const have = new Set(packRows().out.flatMap((x) => x.codes));
      for (const p of [...want].filter((x) => !have.has(x)).sort().reverse()) {
        const rows = packRows().out.filter((x) => x.codes.length);
        const cat = inp.catOf(p);
        const same = rows.filter((x) => x.codes.some((c) => inp.catOf!(c) === cat));
        if (!same.length) continue;
        const common = (a: string, b: string) => { let i = 0; while (i < a.length && i < b.length && a[i]!.toLowerCase() === b[i]!.toLowerCase()) i++; return i; };
        let best = same[same.length - 1]!;
        let score = 0;
        for (const x of same) { const sc = Math.max(...x.codes.map((c) => common(c, p))); if (sc >= score) { score = sc; best = x; } }
        moveRows(sh, h0.pack, best.r, true, p);
        if (!added.includes(p)) added.push(p);
      }
    }
  }


  /**
   * The category totals ("Total CSD", "Total Water", "Total LRB-Others") and the grand total (the last total row) of
   * the first sheet (and of By Manager and YAGO), and brand totals ("Total LIT"), add every pack row of their packs once, whatever ranges the template held, so each total is
   * the target. Only a plain sum (SUM of cells and ranges, or cells added up) is rewritten.
   */
  const fixTotals = (s: Sheet, h: Head) => {
    const packRows: { r: number; codes: string[] }[] = [];
    const totals: { row: Sheet['rows'][number]; name: string }[] = [];
    for (const row of s.rows.slice(h.at + 1)) {
      const name = cellText(row.cells.find((c) => c.col === h.pack), shared).trim();
      if (!name) continue;
      if (/^(som|pack mix)$/i.test(name)) break;
      if (isTotal(name)) totals.push({ row, name });
      else packRows.push({ r: row.r, codes: codesOf(name) });
    }
    if (!totals.length) return;
    const cats = new Set(packRows.flatMap((x) => x.codes.map((c) => squash(inp.catOf!(c)))));
    const rowsFor = (keep: (code: string) => boolean) => {
      const seen = new Set<string>();
      const out: number[] = [];
      for (const x of packRows) {
        const mine = x.codes.filter(keep);
        if (!mine.length || mine.every((c) => seen.has(c))) continue;
        mine.forEach((c) => seen.add(c));
        out.push(x.r);
      }
      return out;
    };
    const ranges = (rs: number[], col: string) => {
      const parts: string[] = [];
      for (let i = 0; i < rs.length;) {
        let j = i;
        while (j + 1 < rs.length && rs[j + 1] === rs[j]! + 1) j++;
        parts.push(i === j ? `${col}${rs[i]}` : `${col}${rs[i]}:${col}${rs[j]}`);
        i = j + 1;
      }
      return `SUM(${parts.join(',')})`;
    };
    const plain = (f: string) => /^\s*SUM\(\s*\$?[A-Z]{1,3}\$?\d+(?::\$?[A-Z]{1,3}\$?\d+)?(?:\s*,\s*\$?[A-Z]{1,3}\$?\d+(?::\$?[A-Z]{1,3}\$?\d+)?)*\s*\)\s*$/i.test(f)
      || /^\s*\$?[A-Z]{1,3}\$?\d+(?:\s*\+\s*\$?[A-Z]{1,3}\$?\d+)+\s*$/.test(f);
    const last = totals[totals.length - 1]!;
    for (const t of totals) {
      const cat = squash(t.name.replace(/^total\s*/i, ''));
      const isCat = cats.has(cat);
      // A brand total ("Total LIT", "Total ROCKSTAR"): the packs named after the brand.
      const brand = (c: string) => squash(c).startsWith(cat);
      const isBrand = !isCat && t !== last && cat.length >= 3 && packRows.some((x) => x.codes.some(brand));
      if (!isCat && !isBrand && (t !== last || cats.size < 2)) continue;
      const rs = rowsFor(isCat ? (c) => squash(inp.catOf!(c)) === cat : isBrand ? brand : () => true);
      if (!rs.length) continue;
      for (const c of t.row.cells) {
        if (!hasFormula(c) || !plain(formulaOf(c))) continue;
        setFormula(t.row, c.col, ranges(rs, c.col));
      }
    }
  };

  // ----- sheet 1: TARGET, YAGO, PAGO, PLAN per pack -----
  const s1x = text(first.path);
  if (s1x) {
    const s = parseSheet(s1x);
    unshare(s);
    const h = header(s, shared);
    if (h) {
      const col = (names: string[]) => names.map((n) => h.cols.get(n)).find(Boolean) ?? null;
      const cols: [string | null, Grid][] = [[col(['target', 'new target']), inp.target], [col(['yago', 'yago sales']), inp.yago],
        [col(['pago', 'pago sales']), inp.pago], [col(['plan', 'aop', 'aop plan']), inp.plan]];
      for (const row of s.rows.slice(h.at + 1)) {
        const name = cellText(row.cells.find((c) => c.col === h.pack), shared).trim();
        if (!name || isTotal(name)) continue;
        if (/^(som|pack mix)$/i.test(name)) break; // the Pack Mix table below the packs
        const codes = codesOf(name);
        if (!codes.length) unknown.push(name);
        codes.forEach((c) => used.add(c));
        for (const [c, g] of cols) if (c) setNumber(row, c, codes.length ? sumOf(g, codes) : null);
        if (codes.some((c) => !firstSeen.has(c))) { codes.forEach((c) => firstSeen.add(c)); check.first += sumOf(inp.target, codes) ?? 0; }
      }
      if (inp.catOf) fixTotals(s, h);
    }
    dropResults(s);
    put(first.path, writeSheet(s));
  }

  // ----- By Manager: target per pack and channel; the month in the date cell -----
  const s2x = byMgr && byMgr !== first ? text(byMgr.path) : undefined;
  if (byMgr && s2x) {
    const s = parseSheet(s2x);
    unshare(s);
    const h = header(s, shared);
    if (h) {
      // Each channel's column: its own name, else its Head's name or code (a Head with one channel). Two channels
      // that land on one column add up there.
      const findCol = (n: string) => [...h.cols.entries()].find(([x]) => squash(x) === squash(n))?.[1] ?? null;
      const colGrids = new Map<string, Grid[]>();
      for (const c of inp.channels) {
        const col = [c.label, ...(c.alias ?? [])].map((n) => (n ? findCol(n) : null)).find(Boolean) ?? null;
        if (col) (colGrids.get(col) ?? colGrids.set(col, []).get(col)!).push(c.g);
        else if (Object.values(c.g).some((n) => n)) noColumn.push(c.label);
      }
      // The template's channel columns (left of "ABC" / "Grand Total", not a "Total ..." column). A column that is no
      // channel of the portal is set to 0, so last month's typed numbers don't stay in the totals.
      const heads = [...h.cols.entries()].map(([n, col]) => ({ n, col })).sort((a, b) => colIndex(a.col) - colIndex(b.col));
      const grandAt = heads.findIndex((x) => x.n === 'abc' || x.n === 'grand total' || x.n === 'total');
      const chanCols = grandAt < 0 ? [...colGrids.keys()]
        : heads.slice(0, grandAt).filter((x) => colIndex(x.col) > colIndex(h.pack) && !/^total\b/.test(x.n)).map((x) => x.col);
      const bmKeys = new Set([...chanKeys, ...heads.filter((x) => chanCols.includes(x.col)).map((x) => squash(x.n))]);
      const bmUsed = new Set<string>();
      for (const row of s.rows.slice(h.at + 1)) {
        const name = cellText(row.cells.find((c) => c.col === h.pack), shared).trim();
        if (!name || isTotal(name)) continue;
        if (/^(som|pack mix)$/i.test(name)) break;
        const codes = codesOf(name);
        codes.forEach((c) => bmUsed.add(c));
        const counted = codes.some((c) => !bmSeen.has(c));
        codes.forEach((c) => bmSeen.add(c));
        if (counted) check.byMgr ??= 0;
        for (const col of chanCols) {
          const gs = colGrids.get(col) ?? [];
          const v = codes.length ? gs.reduce((t, g) => t + (sumOf(g, codes) ?? 0), 0) : null;
          setNumber(row, col, v);
          if (counted && v) check.byMgr = (check.byMgr ?? 0) + v;
        }
      }
      for (const c of inp.channels) for (const [p, n] of Object.entries(c.g)) if (n && !bmUsed.has(p) && !bmMissing.includes(p)) bmMissing.push(p);
      rebuildTotals(s, h, shared, bmKeys, firstSrc(), codesOf);
      if (inp.catOf) fixTotals(s, h);
      // The month cell above the header (a date).
      const serial = Math.round(Date.UTC(Number(year), Number(inp.period.slice(5)) - 1, 1) / 864e5) + 25569;
      for (const row of s.rows.slice(0, h.at)) {
        for (const c of row.cells) {
          const v = Number(/<v>([^<]*)<\/v>/.exec(c.inner ?? '')?.[1]);
          if (!/\bt="/.test(c.attrs) && !/<f[\s>/]/.test(c.inner ?? '') && v > 30000 && v < 80000) c.inner = `<v>${serial}</v>`;
        }
      }
    }
    dropResults(s);
    put(byMgr.path, writeSheet(s));
  }


  // ----- YAGO sales by channel (a sheet named "YAGO ...", same layout as By Manager) -----
  const yagoMonth = `${Number(year) - 1}-${inp.period.slice(5)}`;
  const yagoSheet = sheets.find((x) => x !== first && x !== byMgr && /yago/i.test(x.name));
  const ysx = yagoSheet ? text(yagoSheet.path) : undefined;
  if (yagoSheet && ysx) {
    const s = parseSheet(ysx);
    unshare(s);
    const h = header(s, shared);
    // Where the totals' formulas come from: By Manager (same columns), else the first sheet's target column.
    const sources = [byMgr && byMgr !== first ? byMgr : null, first].filter(Boolean).map((x) => {
      const src = parseSheet(text(x!.path) ?? '');
      unshare(src);
      return { sheet: src, h: header(src, shared), isFirst: x === first };
    }).filter((x) => x.h);
    if (h) {
      const nameOfRow = (sh: Sheet, hh: { pack: string }, row: Sheet['rows'][number]) => norm(cellText(row.cells.find((c) => c.col === hh.pack), shared));
      // A YAGO sheet with the CSD packs only: the rows of By Manager after its last row found here (Water, LRB-Others and their
      // totals) are added at the bottom, so every pack of By Manager has YAGO sales and a "vs YAGO" %.
      const bm = sources.find((x) => !x.isFirst);
      if (bm?.h) {
        const have = new Set(s.rows.slice(h.at + 1).map((row) => nameOfRow(s, h, row)).filter(Boolean));
        const bmRows = bm.sheet.rows.slice(bm.h.at + 1).map((row) => ({ row, n: nameOfRow(bm.sheet, bm.h!, row), raw: cellText(row.cells.find((c) => c.col === bm.h!.pack), shared).trim() })).filter((x) => x.n);
        let lastHit = -1;
        bmRows.forEach((x, i) => { if (have.has(x.n)) lastHit = i; });
        const tail = lastHit >= 0 ? bmRows.slice(lastHit + 1).filter((x) => !/^(som|pack mix)$/i.test(x.n)) : [];
        const stop = tail.findIndex((x) => /^(som|pack mix)$/i.test(x.n));
        const add = stop >= 0 ? tail.slice(0, stop) : tail;
        if (add.length) {
          const data = s.rows.slice(h.at + 1).filter((row) => nameOfRow(s, h, row));
          const packStyle = [...data].reverse().find((row) => !isTotal(nameOfRow(s, h, row)));
          const totalStyle = [...data].reverse().find((row) => isTotal(nameOfRow(s, h, row)));
          const cols = [h.pack, ...h.cols.values()].sort((a, b) => colIndex(a) - colIndex(b));
          let r = Math.max(...s.rows.map((x) => x.r));
          for (const x of add) {
            r += 1;
            const like = (isTotal(x.n) ? totalStyle : packStyle) ?? packStyle ?? totalStyle;
            const styleOf = (col: string) => / s="\d+"/.exec(like?.cells.find((c) => c.col === col)?.attrs ?? '')?.[0] ?? '';
            const open = ` r="${r}"${/ ht="[^"]*"/.exec(like?.open ?? '')?.[0] ?? ''}${/ customHeight="[^"]*"/.exec(like?.open ?? '')?.[0] ?? ''}`;
            const cells: Cell[] = cols.map((col) => (col === h.pack
              ? { col, row: r, attrs: ` r="${col}${r}"${styleOf(col)} t="inlineStr"`, inner: `<is><t>${esc(x.raw)}</t></is>` }
              : { col, row: r, attrs: ` r="${col}${r}"${styleOf(col)}`, inner: null }));
            s.rows.push({ r, open, cells });
          }
          s.before = s.before.replace(/(<dimension\b[^>]*\bref="[A-Z]+\d+:[A-Z]+)(\d+)(")/, (_m, a: string, _n: string, z: string) => `${a}${r}${z}`);
        }
      }
      const myRows = new Map<string, number>();
      for (const row of s.rows.slice(h.at + 1)) { const n = nameOfRow(s, h, row); if (n && !myRows.has(n)) myRows.set(n, row.r); }
      const chanCol = new Map<string, { g: Record<string, Grid> | undefined }>();
      for (const c of inp.channels) {
        const k = squash(c.label);
        const hit = [...h.cols.entries()].find(([n]) => squash(n) === k);
        if (hit) chanCol.set(hit[1], { g: c.sales });
      }
      for (const row of s.rows.slice(h.at + 1)) {
        const name = cellText(row.cells.find((c) => c.col === h.pack), shared).trim();
        if (!name) continue;
        const total = isTotal(name);
        const codes = total ? [] : codesOf(name);
        for (const [hn, col] of h.cols) {
          const cell = row.cells.find((c) => c.col === col);
          const ch = chanCol.get(col);
          if (ch && !total) { if (!hasFormula(cell)) setNumber(row, col, codes.length ? sumOf(ch.g?.[yagoMonth] ?? {}, codes) ?? 0 : null); continue; }
          if (!isEmpty(cell)) continue;
          // A total row or a total column: the formula of the same cell of By Manager (or of the first sheet).
          for (const src of sources) {
            const sh = src.h!;
            const srow = src.sheet.rows.slice(sh.at + 1).find((r) => nameOfRow(src.sheet, sh, r) === norm(name));
            if (!srow) continue;
            const scol = src.isFirst ? (sh.cols.get('new target') ?? sh.cols.get('target')) : sh.cols.get(hn);
            if (!scol) continue;
            const f = formulaOf(srow.cells.find((c) => c.col === scol));
            if (!f) continue;
            const rowTo = (r: number) => {
              const sr = src.sheet.rows.find((x) => x.r === r);
              const n = sr ? nameOfRow(src.sheet, sh, sr) : '';
              return n ? myRows.get(n) ?? null : null;
            };
            const colTo = (c: string) => {
              if (c === scol) return col;
              if (src.isFirst) return null;
              const hname = [...sh.cols.entries()].find(([, v]) => v === c)?.[0];
              return hname ? h.cols.get(hname) ?? null : null;
            };
            const t = translate(f, rowTo, colTo);
            if (t) { setFormula(row, col, t); break; }
          }
        }
      }
    }
    if (h) { rebuildTotals(s, h, shared, chanKeys, firstSrc(), codesOf); if (inp.catOf) fixTotals(s, h); }
    dropResults(s);
    put(yagoSheet.path, writeSheet(s));

    // By Manager's "vs YAGO" %: each formula that points at the YAGO sheet (or at #REF!) reads the YAGO row of the same pack
    // and the column with the same header as the target cell it divides.
    const bmx = h && byMgr && byMgr !== first ? text(byMgr.path) : undefined;
    if (h && bmx) {
      const b = parseSheet(bmx);
      unshare(b);
      const bh = header(b, shared);
      if (bh) {
        const yRow = new Map<string, number>();
        for (const row of s.rows.slice(h.at + 1)) { const n = norm(cellText(row.cells.find((c) => c.col === h.pack), shared)); if (n && !yRow.has(n)) yRow.set(n, row.r); }
        const headOf = new Map([...bh.cols.entries()].map(([n, c]) => [c, n]));
        const q = yagoSheet.name.replace(/'/g, "''");
        const ref = new RegExp(`(?:'${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'|${/^[A-Za-z_][\w.]*$/.test(yagoSheet.name) ? yagoSheet.name : '\\u0000'})!(?:#REF!|\\$?[A-Z]{1,3}\\$?\\d+)`, 'g');
        for (const row of b.rows.slice(bh.at + 1)) {
          const n = norm(cellText(row.cells.find((c) => c.col === bh.pack), shared));
          const yr = n ? yRow.get(n) : undefined;
          if (!yr) continue;
          for (const c of row.cells) {
            const f = formulaOf(c);
            if (!f || !ref.test(f)) { ref.lastIndex = 0; continue; }
            ref.lastIndex = 0;
            // The column divided: the first plain reference of the formula (G28 in G28/'YAGO'!G27-1).
            const num = /(?<![A-Za-z0-9_.!'])\$?([A-Z]{1,3})\$?\d+/.exec(f.replace(ref, ''))?.[1];
            const ycol = num ? h.cols.get(headOf.get(num) ?? '') : undefined;
            if (!ycol) continue;
            setFormula(row, c.col, f.replace(ref, `'${q}'!${ycol}${yr}`));
          }
        }
        dropResults(b);
        put(byMgr!.path, writeSheet(b));
      }
    }
  }

  // ----- Mix: CSD share of market (SOM %), PAGO, YAGO and target by department -----
  const unmatched: string[] = [];
  const mixSheet = sheets.find((x) => x !== first && /\bmix\b/i.test(x.name));
  const msx = mixSheet ? text(mixSheet.path) : undefined;
  if (mixSheet && msx && inp.catOf) {
    const catOf = inp.catOf;
    const s = parseSheet(msx);
    unshare(s);
    const mo = Number(inp.period.slice(5));
    const y = Number(year);
    const ym = (yy: number, m: number) => `${yy}-${String(m).padStart(2, '0')}`;
    const range = (yy: number, from: number, to: number) => Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => ym(yy, from + i));
    const back = (k: number) => { const d = new Date(Date.UTC(y, mo - 1 - k, 1)); return ym(d.getUTCFullYear(), d.getUTCMonth() + 1); };
    const pagoM = back(1);
    // YTD: January to the PAGO month of its year (a January target: the whole year before, "YTD Dec").
    const pY = Number(pagoM.slice(0, 4)), pMo = Number(pagoM.slice(5));
    const months = {
      fy: range(y - 1, 1, 12),
      ytd: range(pY, 1, pMo),
      ytdLy: range(pY - 1, 1, pMo),
      m3: [back(3), back(2), back(1)],
    };
    const csdOf = (g: Grid | undefined) => Object.entries(g ?? {}).reduce((t, [p, n]) => t + (catOf(p) === 'CSD' ? n : 0), 0);
    const salesOf = (c: (typeof inp.channels)[number], ms: string[]) => ms.reduce((t, m) => t + csdOf(c.sales?.[m]), 0);
    const all = (ms: string[]) => inp.channels.reduce((t, c) => t + salesOf(c, ms), 0);
    const share = (v: number, tot: number) => (tot > 0 ? v / tot : null);
    const r6 = (v: number | null) => (v === null ? null : Math.round(v * 1e6) / 1e6);
    const keys = (c: (typeof inp.channels)[number]) => [c.label, ...(c.alias ?? [])].map(squash).filter(Boolean);
    const match = (name: string) => {
      const k = squash(name);
      const k2 = squash(name.split(/\s+-\s+/)[0] ?? '');
      return inp.channels.find((c) => keys(c).includes(k)) ?? inp.channels.find((c) => keys(c).includes(k2)) ?? null;
    };
    // The category totals under "CSD Target", "WATER Target", ... (the cell below).
    for (let i = 0; i < s.rows.length; i++) {
      for (const c of s.rows[i]!.cells) {
        const m = /^(csd|water|lrb-others|lrb others)\s+target$/i.exec(cellText(c, shared).trim());
        if (!m) continue;
        const cat = m[1]!.toLowerCase().startsWith('csd') ? 'CSD' : m[1]!.toLowerCase().startsWith('water') ? 'Water' : 'LRB-Others';
        const below = s.rows.find((r) => r.r === s.rows[i]!.r + 1);
        const v = Object.entries(inp.target).reduce((t, [p, n]) => t + (catOf(p) === cat ? n : 0), 0);
        if (below && !hasFormula(below.cells.find((x) => x.col === c.col))) setNumber(below, c.col, Math.round(v));
      }
    }
    // The department table: the header row with "DEPARTMENT", rows down to "Grand Total".
    const hi = s.rows.findIndex((r) => r.cells.some((c) => norm(cellText(c, shared)) === 'department') && r.cells.length > 2);
    if (hi >= 0) {
      const hrow = s.rows[hi]!;
      const dcol = hrow.cells.find((c) => norm(cellText(c, shared)) === 'department')!.col;
      const colsBy = hrow.cells.filter((c) => c.col !== dcol).map((c) => ({ col: c.col, name: norm(cellText(c, shared)) }));
      type DRow = { row: Sheet['rows'][number]; name: string; ch: (typeof inp.channels)[number] | null; valueCells: typeof colsBy };
      const drows: DRow[] = [];
      for (const row of s.rows.slice(hi + 1)) {
        const name = cellText(row.cells.find((c) => c.col === dcol), shared).trim();
        if (!name) break;
        if (/^grand total$/i.test(name)) break;
        const valueCells = colsBy.filter((x) => !hasFormula(row.cells.find((c) => c.col === x.col)));
        // A total row: its name, or more formulas than numbers.
        if (isTotal(name) || valueCells.length * 2 < colsBy.length) continue;
        drows.push({ row, name, ch: match(name), valueCells });
      }
      // A row left over pairs with the one channel left over that starts with the same word ("MT WS" = "MT Bulk").
      const used = new Set(drows.map((d) => d.ch).filter(Boolean));
      for (const d of drows.filter((x) => !x.ch)) {
        const w = squash(d.name.split(/\s+/)[0] ?? '');
        const free = inp.channels.filter((c) => !used.has(c) && squash(c.label.split(/\s+/)[0] ?? '') === w);
        if (free.length === 1) { d.ch = free[0]!; used.add(free[0]!); }
      }
      for (const { row, name, ch, valueCells } of drows) {
        if (!ch) { unmatched.push(name); for (const x of valueCells) setNumber(row, x.col, null); continue; }
        for (const x of valueCells) {
          const n = x.name;
          let v: number | null | undefined;
          if (/^fy\s*\d{4}/.test(n)) v = r6(share(salesOf(ch, months.fy), all(months.fy)));
          else if (/^ytd sales$/.test(n)) v = r6(share(salesOf(ch, months.ytd), all(months.ytd)));
          else if (/^3\s*months?/.test(n)) v = r6(share(salesOf(ch, months.m3), all(months.m3)));
          else if (/^pago sales$/.test(n)) v = Math.round(salesOf(ch, [pagoM]) * 100) / 100;
          else if (/^yago sales$/.test(n)) v = Math.round(salesOf(ch, [yagoMonth]) * 100) / 100;
          else if (/target$/.test(n)) v = Math.round(csdOf(ch.g));
          else if (/^ytd.*growth/.test(n)) { const a = salesOf(ch, months.ytd); const b = salesOf(ch, months.ytdLy); v = b > 0 ? r6(a / b - 1) : null; }
          if (v !== undefined) setNumber(row, x.col, v);
        }
      }
    }
    dropResults(s);
    put(mixSheet.path, writeSheet(s));
  }

  // ----- the month: titles (text boxes, shared strings) and the first sheet's name -----
  const short = (i: number) => MONTHS[(i + 12) % 12]!.slice(0, 3);
  const mIdx = Number(inp.period.slice(5)) - 1;
  const caseLike = (like: string, v: string) => (like === like.toUpperCase() ? v.toUpperCase() : v);
  // Mix headers: "DEC SOM", "DEC Target", "YTD Nov Growth %", "FY 2025 Sales".
  const MON = '(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)';
  const reheader = (t: string) => t
    .replace(new RegExp(`^${MON}(\\s+(?:SOM|Target))$`, 'i'), (_m, mo: string, rest: string) => caseLike(mo, short(mIdx)) + rest)
    .replace(new RegExp(`^(YTD\\s+)${MON}(\\s+Growth\\s*%)$`, 'i'), (_m, a: string, mo: string, z: string) => a + caseLike(mo, short(mIdx - 1)) + z)
    .replace(/^(FY\s+)\d{4}(\s+Sales)$/i, (_m, a: string, z: string) => `${a}${Number(year) - 1}${z}`);
  const retitle = (s: string) => s.replace(MONTH_RE, (_m, _mo, sp: string, _y, rest: string) => `${month}${sp}${year}${rest}`)
    .replace(/(<t(?:\s[^>]*)?>)([^<]*)(<\/t>)/g, (m, a: string, t: string, z: string) => { const r = reheader(unesc(t)); return r === unesc(t) ? m : a + esc(r) + z; });
  for (const p of Object.keys(zip)) {
    if (/^xl\/drawings\/drawing\d+\.xml$/.test(p) || p === 'xl/sharedStrings.xml') put(p, retitle(text(p)!));
  }
  if (MONTHS.some((m) => m.toLowerCase() === first.name.trim().toLowerCase()) && !sheets.some((x) => x !== first && x.name.toLowerCase() === month.toLowerCase())) {
    const old = first.name;
    wb = wb.replace(first.tag, first.tag.replace(/\bname="[^"]*"/, `name="${esc(month)}"`));
    // Print area and other names that point at the sheet.
    wb = wb.replace(/(<definedName\b[^>]*>)([^<]*)(<\/definedName>)/g, (_m, a: string, body: string, z: string) =>
      a + body.split(`'${esc(old)}'!`).join(`'${esc(month)}'!`).split(`${esc(old)}!`).join(`${esc(month)}!`) + z);
  }
  // Excel works out every formula when the file opens; the old calculation chain goes.
  wb = /<calcPr\b[^>]*\/>/.test(wb)
    ? wb.replace(/<calcPr\b([^>]*?)\/>/, (_m, a: string) => `<calcPr${a.replace(/\s+fullCalcOnLoad="[^"]*"/, '')} fullCalcOnLoad="1"/>`)
    : wb.replace('</workbook>', '<calcPr fullCalcOnLoad="1"/></workbook>');
  put('xl/workbook.xml', wb);
  if (zip['xl/calcChain.xml']) {
    delete zip['xl/calcChain.xml'];
    put('xl/_rels/workbook.xml.rels', rels.replace(/<Relationship\b[^>]*calcChain[^>]*\/>/, ''));
    const ct = text('[Content_Types].xml');
    if (ct) put('[Content_Types].xml', ct.replace(/<Override\b[^>]*calcChain[^>]*\/>/, ''));
  }

  const missing = Object.keys(inp.target).filter((p) => (inp.target[p] ?? 0) !== 0 && !used.has(p));
  const macro = /macroEnabled/i.test(text('[Content_Types].xml') ?? '');
  return { data: zipSync(zip, { level: 6 }), missing, unknown, unmatched, noColumn, bmMissing, added: added.sort(), removed: removed.sort(), check, macro };
}
