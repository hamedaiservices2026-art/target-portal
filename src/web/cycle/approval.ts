// The target approval workbook for signing (the "Template For Approval"
// layout): sheet 1, named after the month, has each pack's TARGET vs YAGO,
// PAGO and PLAN with the file's Total rows, the pack mix and the signature
// line; sheet 2, "By Manager", has the target by pack and channel with a
// total per Head and the grand total (ABC). Totals and % are Excel formulas.
import { approvalLines, type PackLine } from '../../shared/calc/packOrder';
export { approvalLines };
import type { FileRow } from './parsers';
import type { Grid } from './compute';

type Cell = Record<string, unknown> | null;

export type ApprovalInput = {
  period: string;
  /** Packs and Total rows in the file's order. */
  layout: FileRow[];
  /** Pack -> category, for packs missing from the layout. */
  catOf: (p: string) => string;
  target: Grid; yago: Grid; pago: Grid; plan: Grid;
  /** Heads with their channels (in order) and the target per channel and pack. */
  heads: { name: string; chans: { label: string; g: Grid }[] }[];
  /** Pack -> the Total it shows under when the file does not list it (Admin › Packs). */
  under?: Record<string, string>;
  /** The company name and logo at the top of the first sheet (set by the admin). */
  brand?: { company: string; logo: { data: ArrayBuffer | Uint8Array; type: 'image/png' | 'image/jpeg'; width: number; height: number } | null };
};

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const BLUE = '#0000FF';
/** Growth %: green above 0, red with a minus below (on every row, also the coloured Total rows). */
const GROWTH = '0.0%;-0.0%;0.0%';
type RowStyle = { bg?: string; fg?: string; bold?: boolean; strong?: boolean };
/** Row fills and fonts of the approval template (by row name). */
const STYLES: Record<string, RowStyle> = {
  'total cans': { bg: '#D9E1F2', bold: true }, 'total ssnr': { bg: '#D9E1F2', bold: true }, 'total mspet': { bg: '#D9E1F2', bold: true },
  'total mspet 2.0/2.2/2.25': { bg: '#D0CECE' }, 'total big mspet': { bg: '#D0CECE' },
  'total csd': { bg: '#00B050', bold: true, strong: true }, 'total water': { bg: '#00B0F0', bold: true, strong: true },
  'total lit': { bg: '#FFFF00', bold: true, strong: true }, gatorade: { bg: '#FBE5D6' }, 'total gatorade': { bg: '#FBE5D6' },
  mplus_nrb300: { bg: '#E2EFDA' }, 'total rockstar': { bg: '#000000', fg: '#FFC000', bold: true, strong: true },
  'total sting energy': { bg: '#C00000', fg: '#FFFFFF', bold: true }, 'total energy': { bg: '#000000', fg: '#FFFFFF', bold: true },
  'total britvic': { bg: '#BDD7EE', bold: true, strong: true }, 'total lrb-others': { bg: '#FFC000', bold: true },
  'total lrb': { bg: BLUE, fg: '#FFFFFF', bold: true, strong: true },
};
const styleOf = (label: string): RowStyle => STYLES[label.trim().toLowerCase().replace(/\s+/g, ' ')] ?? {};

/** Excel column letters (0 = A). */
export function colName(i: number): string {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/** "C7:C9,C12" for the rows given (sorted, runs joined). */
export function refList(col: string, rows: number[]): string {
  const r = [...new Set(rows)].sort((a, b) => a - b);
  const out: string[] = [];
  for (let i = 0; i < r.length; i++) {
    let j = i;
    while (j + 1 < r.length && r[j + 1] === r[j]! + 1) j++;
    out.push(i === j ? `${col}${r[i]}` : `${col}${r[i]}:${col}${r[j]}`);
    i = j;
  }
  return out.join(',');
}

type Line = PackLine;

const n = (v: number | undefined) => (v ? v : null);

/** Growth % font colours readable on the row's fill: green above 0, red below. */
function growthColours(bg?: string): [string, string] {
  const b = (bg ?? '').toUpperCase();
  if (!b || b === '#FFFFFF') return ['#00B050', '#C00000'];
  if (['#0000FF', '#000000', '#C00000', '#0070C0'].includes(b)) return ['#92FF92', '#FFB3B3'];
  if (b === '#00B050') return ['#003300', '#C00000'];
  return ['#007A33', '#C00000'];
}

/** Green/red rules for the growth % cells: rows (with their fill) in the columns given (1-based). */
function growthCF(rows: { r: number; bg?: string }[], columns: number[]) {
  const runs: { a: number; b: number; c: [string, string] }[] = [];
  for (const { r, bg } of [...rows].sort((x, y) => x.r - y.r)) {
    const c = growthColours(bg);
    const t = runs[runs.length - 1];
    if (t && t.b === r - 1 && t.c[0] === c[0] && t.c[1] === c[1]) t.b = r; else runs.push({ a: r, b: r, c });
  }
  return columns.flatMap((column) => runs.flatMap(({ a, b, c }) => [
    { cellRange: { from: { row: a, column }, to: { row: b, column } }, condition: { operator: '>', value: 0 }, style: { textColor: c[0] } },
    { cellRange: { from: { row: a, column }, to: { row: b, column } }, condition: { operator: '<', value: 0 }, style: { textColor: c[1] } },
  ]));
}

export async function downloadApproval(inp: ApprovalInput, file: string): Promise<void> {
  const { default: write } = await import('write-excel-file/browser');
  await (write as unknown as (d: unknown, o: unknown) => { toFile: (f: string) => Promise<void> })(approvalSheets(inp), { features: [PRINT_FEATURE] }).toFile(file);
}

/** The worksheet's child elements in the order the file format requires. */
const SHEET_ORDER = ['sheetPr', 'dimension', 'sheetViews', 'sheetFormatPr', 'cols', 'sheetData', 'sheetCalcPr', 'sheetProtection', 'protectedRanges', 'scenarios',
  'autoFilter', 'sortState', 'dataConsolidate', 'customSheetViews', 'mergeCells', 'phoneticPr', 'conditionalFormatting', 'dataValidations', 'hyperlinks',
  'printOptions', 'pageMargins', 'pageSetup', 'headerFooter', 'rowBreaks', 'colBreaks', 'customProperties', 'cellWatches', 'ignoredErrors', 'smartTags',
  'drawing', 'legacyDrawing', 'legacyDrawingHF', 'picture', 'oleObjects', 'controls', 'webPublishItems', 'tableParts', 'extLst'];

/** Split the worksheet's top-level child elements (sheetData can be large: plain scanning). */
function topChildren(inner: string): string[] {
  const out: string[] = [];
  const re = /<(\/?)([A-Za-z][\w:]*)[^>]*?(\/?)>/g;
  let depth = 0;
  let start = -1;
  for (let m = re.exec(inner); m; m = re.exec(inner)) {
    const [tag, close, , self] = m;
    if (depth === 0 && !close) start = m.index;
    if (close) depth--; else if (!self) depth++;
    if (depth === 0 && start >= 0) { out.push(inner.slice(start, m.index + tag.length)); start = -1; }
  }
  return out;
}

/**
 * Add elements to a worksheet and put every top-level element in the order the
 * file format requires (Excel blanks a sheet whose elements are out of order).
 * An added element replaces one of the same name.
 */
export function orderSheetXml(xml: string, add: string[]): string {
  const open = xml.match(/<worksheet\b[^>]*>/);
  const end = xml.lastIndexOf('</worksheet>');
  if (!open || end < 0) return xml;
  const head = xml.slice(0, open.index! + open[0].length);
  const name = (el: string) => /^<([\w:]+)/.exec(el)?.[1] ?? '';
  const added = new Set(add.map(name));
  const kids = topChildren(xml.slice(head.length, end)).filter((k) => !added.has(name(k))).concat(add);
  const rank = (el: string) => { const i = SHEET_ORDER.indexOf(name(el)); return i < 0 ? SHEET_ORDER.length : i; };
  const sorted = kids.map((k, i) => ({ k, i })).sort((a, b) => rank(a.k) - rank(b.k) || a.i - b.i).map((x) => x.k);
  return head + sorted.join('') + xml.slice(end);
}

/** Print setup as in the template: one page (fit to page), A4, centred, the template's margins. */
export const PRINT_FEATURE = {
  files: {
    transform: {
      // Totals and % are formulas without stored results: Excel works them out on opening.
      'xl/workbook.xml': {
        transform(xml: string) {
          return xml.replace(/<calcPr\b[^>]*\/>/, '<calcPr calcId="191029" fullCalcOnLoad="1"/>');
        },
      },
      'xl/worksheets/sheet{id}.xml': {
        transform(xml: string, options: { print?: { orientation: 'portrait' | 'landscape' } }) {
          if (!options.print) return xml;
          const add = [
            '<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>',
            '<printOptions horizontalCentered="1"/>',
            '<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>',
            `<pageSetup paperSize="9" orientation="${options.print.orientation}" fitToWidth="1" fitToHeight="1"/>`,
          ];
          return orderSheetXml(xml, add);
        },
      },
    },
  },
};

/** The logo where the template has it: column C, rows 1 to 4, about 64 pixels high. */
function logoImages(inp: ApprovalInput): { images?: unknown[] } {
  const l = inp.brand?.logo;
  if (!l || !l.width || !l.height) return {};
  const h = 64;
  const w = Math.round((l.width / l.height) * h);
  return { images: [{ content: l.data, contentType: l.type, width: w, height: h, dpi: 96, anchor: { row: 1, column: 3 }, offsetX: Math.max(0, 115 - w), offsetY: 15, title: 'Logo' }] };
}

/** The packs and Total rows in the file's order (the CSD total named "Total CSD"). */
function linesOf(inp: Pick<ApprovalInput, 'target' | 'layout' | 'catOf' | 'under'>, also: Grid[] = []): Line[] {
  // Packs with a target, and packs with sales (YAGO, PAGO) even with no target this month: every case counts.
  const sold = new Set(also.flatMap((g) => Object.entries(g).filter(([, n]) => Math.round(n) !== 0).map(([p]) => p)));
  const packs = [...new Set([...Object.keys(inp.target), ...sold])].filter((p) => (inp.target[p] ?? 0) !== 0 || sold.has(p) || inp.layout.some((r) => 'p' in r && r.p === p));
  // The AOP file calls the CSD total "Total ABC"; the template calls it "Total CSD".
  // The CSD total of the file may be named after the sheet ("Total ABC", "Total TT DMM"): the template calls it "Total CSD".
  const csdSet = new Set(packs.filter((p) => inp.catOf(p) === 'CSD'));
  const isCsdTotal = (l: Line) => !l.pack && (/^total\s+(abc|csd)$/i.test(l.label.trim()) || (csdSet.size > 0 && [...csdSet].every((p) => l.of.includes(p)) && l.of.every((p) => csdSet.has(p) || !packs.includes(p))));
  const lines = approvalLines(inp.layout, packs, inp.catOf, inp.under).map((l) => (isCsdTotal(l) ? { ...l, label: 'Total CSD' } : l));
  return lines;
}

type MgrCol = { label: string; g?: Grid; sumOf?: number[]; total?: boolean };
const BASE = { fontFamily: 'Calibri', fontSize: 11, alignVertical: 'center' };
const borderOf = (c: number, last: number, st: RowStyle, isHead = false) => ({
  leftBorderStyle: c === 1 ? 'medium' : 'hair', rightBorderStyle: c === last ? 'medium' : 'hair',
  topBorderStyle: isHead || st.strong ? 'medium' : 'hair', bottomBorderStyle: st.strong ? 'medium' : 'hair',
});

/**
 * The "By Manager" sheet: the target by pack and channel, a total per Head with
 * several channels and the grand total (ABC). With `vs`, a "vs YAGO" block on
 * the right (two columns apart, as in the template) divides each cell by the
 * same cell of the `vs` sheet (the same layout with the YAGO sales).
 */
function managerSheet(period: string, lines: Line[], heads: ApprovalInput['heads'], opts: { vs?: { sheet: string; title: string }; title?: string } = {}) {
  const cols: MgrCol[] = [];
  const grand: number[] = [];
  for (const h of heads) {
    const first = cols.length;
    for (const c of h.chans) cols.push({ label: c.label, g: c.g });
    if (h.chans.length > 1) {
      cols.push({ label: `Total ${h.name}`, sumOf: Array.from({ length: h.chans.length }, (_, k) => first + k), total: true });
      grand.push(cols.length - 1);
    } else if (h.chans.length === 1) grand.push(first);
  }
  cols.push({ label: 'ABC', sumOf: grand, total: true });
  const last = cols.length + 1; // column index of ABC (B = 1)
  const base2 = { ...BASE, fontSize: 10 };
  const head2 = (value: string, c: number, from = 1, to = last) => ({
    ...base2, value, fontWeight: 'bold', textColor: '#FFFFFF', backgroundColor: BLUE, align: c === from ? 'left' : 'center', wrap: c !== from, ...borderOf(c - from + 1, to - from + 1, {}, true),
  });
  const top2 = 5;
  const row2 = new Map<string, number>();
  lines.forEach((l, i) => { if (l.pack) row2.set(l.pack, top2 + i); });
  // The vs YAGO block: columns last+3 .. last+2+cols.length (no Pack column).
  const vs0 = last + 3;
  const vsLast = vs0 + cols.length - 1;
  const banner = (value: unknown, span: number, extra: Record<string, unknown> = {}) => ({ ...base2, fontSize: 11, value, fontWeight: 'bold', backgroundColor: '#FFFF00', align: 'center', borderStyle: 'medium', columnSpan: span, ...extra });
  const date = { value: new Date(Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5)) - 1, 1)), type: Date, format: 'mmm-yy' };
  const titleRow: Cell[] = [null, opts.title ? banner(opts.title, last) : banner(date.value, last, { type: date.type, format: date.format }), ...Array.from({ length: last - 1 }, () => null)];
  const headRow: Cell[] = [null, { ...head2('Pack', 1), fontSize: 10 }, ...cols.map((c, i) => head2(c.label, i + 2))];
  if (opts.vs) {
    titleRow.push(null, null, banner(opts.vs.title, cols.length), ...Array.from({ length: cols.length - 1 }, () => null));
    headRow.push(null, null, ...cols.map((c, i) => head2(c.label, vs0 + i, vs0, vsLast)));
  }
  const s2: Cell[][] = [[], [], titleRow, headRow];
  const q = (name: string) => `'${name.replace(/'/g, "''")}'`;
  lines.forEach((l, i) => {
    const r = top2 + i;
    const st = styleOf(l.label);
    const look = { ...base2, ...(st.bg ? { backgroundColor: st.bg } : {}), ...(st.fg ? { textColor: st.fg } : {}), ...(st.bold ? { fontWeight: 'bold' } : {}) };
    const row: Cell[] = [null, { ...look, ...borderOf(1, last, st), align: 'left', value: l.label },
      ...cols.map((c, k) => {
        const col = colName(k + 2);
        const cell = { ...look, ...borderOf(k + 2, last, st), align: 'right', format: '#,##0' };
        if (c.sumOf) return { ...cell, type: 'Formula', value: `SUM(${c.sumOf.map((j) => `${colName(j + 2)}${r}`).join(',')})` };
        if (!l.pack) return { ...cell, type: 'Formula', value: `SUM(${refList(col, l.of.map((p) => row2.get(p)!).filter(Boolean))})` };
        return { ...cell, type: Number, value: n(c.g?.[l.pack]) };
      })];
    if (opts.vs) {
      const vs = opts.vs;
      row.push(null, null, ...cols.map((_, k) => {
        const col = colName(k + 2);
        return { ...look, ...borderOf(k + 1, cols.length, st), align: 'right', format: GROWTH, type: 'Formula', value: `IFERROR(${col}${r}/${q(vs.sheet)}!${col}${r}-1,0)` };
      }));
    }
    s2.push(row);
  });
  // Green above 0, dark red below, on the rows without a fill (a filled Total row keeps its own font colour).
  const conditionalFormatting = opts.vs ? growthCF(lines.map((l, i) => ({ r: top2 + i, bg: styleOf(l.label).bg })), Array.from({ length: cols.length }, (_, k) => vs0 + k + 1)) : undefined;
  const widths = [{ width: 1.5 }, { width: 22.5 }, ...cols.map((c) => ({ width: c.total ? 11.5 : 10.3 })), ...(opts.vs ? [{ width: 3 }, { width: 3 }, ...cols.map(() => ({ width: 9.5 }))] : [])];
  return { data: s2, cols, widths, conditionalFormatting };
}

/**
 * The CD's workbook "By Manager" (as in the approval template): the target by
 * Head and channel with a "vs YAGO" block, and a "YAGO Sales" sheet in the
 * same layout that the % divide by.
 */
export function managerSheets(inp: Pick<ApprovalInput, 'period' | 'target' | 'layout' | 'catOf' | 'under' | 'heads'> & { yagoHeads: ApprovalInput['heads'] }): unknown[] {
  const lines = linesOf(inp, [...inp.heads, ...inp.yagoHeads].flatMap((h) => h.chans.map((c) => c.g)));
  const ym = `${Number(inp.period.slice(0, 4)) - 1}-${inp.period.slice(5)}`;
  const mon = (MONTHS[Number(inp.period.slice(5)) - 1] ?? '').slice(0, 3);
  const t = managerSheet(inp.period, lines, inp.heads, { vs: { sheet: 'YAGO Sales', title: 'vs YAGO' } });
  const y = managerSheet(ym, lines, inp.yagoHeads, { title: `YAGO Sales ${mon}-${ym.slice(2, 4)}` });
  const sheet = (name: string, m: typeof t) => ({ sheet: name, data: m.data, print: { orientation: 'landscape' }, showGridLines: false, stickyRowsCount: 4, stickyColumnsCount: 2, columns: m.widths, ...cf(m.conditionalFormatting ?? []) });
  return [sheet('By Manager', t), sheet('YAGO Sales', y)];
}

/** The two sheets for write-excel-file. */
export function approvalSheets(inp: ApprovalInput): unknown[] {
  const lines = linesOf(inp, [inp.yago, inp.pago, inp.plan]);
  const month = MONTHS[Number(inp.period.slice(5)) - 1] ?? inp.period;

  // ----- sheet 1: target vs YAGO, PAGO and PLAN -----
  const top = 7; // the first pack row (row 6 is the header)
  const rowOf = new Map<string, number>();
  lines.forEach((l, i) => { if (l.pack) rowOf.set(l.pack, top + i); });
  const base = { fontFamily: 'Calibri', fontSize: 11, alignVertical: 'center' };
  const border = (c: number, last: number, st: RowStyle, isHead = false) => ({
    leftBorderStyle: c === 1 ? 'medium' : 'hair', rightBorderStyle: c === last ? 'medium' : 'hair',
    topBorderStyle: isHead || st.strong ? 'medium' : 'hair', bottomBorderStyle: st.strong ? 'medium' : 'hair',
  });
  const head = (value: string, c: number, last: number) => ({
    ...base, value, fontWeight: 'bold', textColor: '#FFFFFF', backgroundColor: BLUE, align: c === 1 ? 'left' : 'center', wrap: c !== 1, ...border(c, last, {}, true),
  });
  // Title as in the template: the company name (blue) and "<Month> <year> Target", right of the logo.
  const title = (value: string, color: string) => ({ ...base, value, fontSize: 20, fontWeight: 'bold', textColor: color, align: 'center', columnSpan: 4, rowSpan: 2 });
  const company = inp.brand?.company ?? '';
  const s1: Cell[][] = [
    company ? [null, null, null, title(company, '#0070C0'), null, null, null] : [], [],
    [null, null, null, title(`${month} ${inp.period.slice(0, 4)} Target`, '#000000'), null, null, null], [],
    [{ ...base, value: '' }], [null,
    ...['Pack', 'TARGET', 'YAGO ', 'TARGET vs YAGO', 'PAGO ', 'TARGET vs PAGO', 'PLAN', 'TARGET vs PLAN'].map((h, i) => head(h, i + 1, 8))]];
  const sum = (col: string, l: Line) => `SUM(${refList(col, l.of.map((p) => rowOf.get(p)!).filter(Boolean))})`;
  lines.forEach((l, i) => {
    const r = top + i;
    const st = l.pack ? styleOf(l.label) : styleOf(l.label);
    const look = { ...base, ...(st.bg ? { backgroundColor: st.bg } : {}), ...(st.fg ? { textColor: st.fg } : {}), ...(st.bold ? { fontWeight: 'bold' } : {}) };
    const num = (c: number, col: string, src: Grid) => ({
      ...look, ...border(c, 8, st), align: 'right', format: '#,##0',
      ...(l.pack ? { type: Number, value: n(src[l.pack]) } : { type: 'Formula', value: sum(col, l) }),
    });
    const pct = (c: number, a: string, b: string) => ({ ...look, ...border(c, 8, st), align: 'right', format: GROWTH, type: 'Formula', value: `IFERROR(${a}${r}/${b}${r}-1,0)` });
    s1.push([null, { ...look, ...border(1, 8, st), align: 'left', value: l.label },
      num(2, 'C', inp.target), num(3, 'D', inp.yago), pct(4, 'C', 'D'), num(5, 'F', inp.pago), pct(6, 'C', 'F'), num(7, 'H', inp.plan), pct(8, 'C', 'H')]);
  });
  // Pack mix: shares of the CSD total.
  const rowByLabel = (re: RegExp) => { const i = lines.findIndex((l) => re.test(l.label.trim())); return i < 0 ? null : top + i; };
  const csd = rowByLabel(/^total\s+csd$/i);
  const mix = ([['CANs', rowByLabel(/^total\s+cans$/i)], ['NRB', rowByLabel(/^csd_nrb/i)], ['SSNR', rowByLabel(/^total\s+ssnr$/i)], ['MSPET', rowByLabel(/^total\s+mspet$/i)]] as [string, number | null][])
    .filter(([, r]) => r !== null) as [string, number][];
  s1.push([]);
  if (csd && mix.length) {
    s1.push([null, null, { ...base, value: 'PACK MIX', fontWeight: 'bold', backgroundColor: '#00B0F0', align: 'center', borderStyle: 'medium', columnSpan: 4 }, null, null, null]);
    s1.push([null, ...['SOM', 'Target', 'YAGO', 'PAGO', 'PLAN'].map((h, i) => head(h, i + 1, 5))]);
    mix.forEach(([label, r], k) => {
      const st: RowStyle = {};
      const b = (c: number) => ({ ...border(c, 5, st), bottomBorderStyle: k === mix.length - 1 ? 'medium' : 'hair' });
      s1.push([null, { ...base, ...b(1), align: 'left', value: label },
        ...(['C', 'D', 'F', 'H'] as const).map((col, i) => ({ ...base, ...b(i + 2), align: 'right', format: '0.0%', type: 'Formula', value: `IFERROR(${col}${r}/${col}${csd},0)` }))]);
    });
    for (let k = 0; k < 11; k++) s1.push([]);
  } else {
    for (let k = 0; k < 2; k++) s1.push([]);
  }
  s1.push([null, { ...base, fontWeight: 'bold', value: ' BM _________________________ CD _________________________ FD ________________________ GM _________________________' }]);

  // ----- sheet 2: by Head and channel -----
  const { data: s2, cols } = managerSheet(inp.period, lines, inp.heads);

  return [
    { sheet: month, data: s1, print: { orientation: 'portrait' }, ...logoImages(inp), conditionalFormatting: growthCF(lines.map((l, i) => ({ r: top + i, bg: styleOf(l.label).bg })), [5, 7, 9]), showGridLines: false, stickyRowsCount: 6, stickyColumnsCount: 2, columns: [{ width: 9 }, { width: 27.5 }, ...Array.from({ length: 7 }, () => ({ width: 15.7 }))] },
    { sheet: 'By Manager', data: s2, print: { orientation: 'landscape' }, showGridLines: false, stickyRowsCount: 4, stickyColumnsCount: 2, columns: [{ width: 1.5 }, { width: 22.5 }, ...cols.map((c) => ({ width: c.total ? 11.5 : 10.3 }))] },
  ];
}

/** write-excel-file fails on an empty list of conditional formats. */
const cf = (list: unknown[]) => (list.length ? { conditionalFormatting: list } : {});

/**
 * The CD workbook's Summary: one row per category and the Total LRB, in the
 * columns and colours of the approval template's first sheet.
 */
export function summarySheet(period: string, rows: { label: string; nt: number; yago: number; pago: number; aop: number }[]): unknown {
  const month = MONTHS[Number(period.slice(5)) - 1] ?? period;
  const last = 8;
  const head = (value: string, c: number) => ({ ...BASE, value, fontWeight: 'bold', textColor: '#FFFFFF', backgroundColor: BLUE, align: c === 1 ? 'left' : 'center', wrap: c !== 1, ...borderOf(c, last, {}, true) });
  const top = 4;
  const data: Cell[][] = [[], [null, { ...BASE, value: `${month} ${period.slice(0, 4)} Target - Summary`, fontSize: 16, fontWeight: 'bold', columnSpan: last }], [null,
    ...['Category', 'TARGET', 'YAGO ', 'TARGET vs YAGO', 'PAGO ', 'TARGET vs PAGO', 'PLAN', 'TARGET vs PLAN'].map((h, i) => head(h, i + 1))]];
  const marks: { r: number; bg?: string }[] = [];
  rows.forEach((x, i) => {
    const r = top + i;
    const st: RowStyle = { ...styleOf(/^total/i.test(x.label) ? x.label : `Total ${x.label}`), strong: true };
    marks.push({ r, bg: st.bg });
    const look = { ...BASE, ...(st.bg ? { backgroundColor: st.bg } : {}), ...(st.fg ? { textColor: st.fg } : {}), fontWeight: 'bold' };
    const num = (c: number, v: number) => ({ ...look, ...borderOf(c, last, st), align: 'right', format: '#,##0', type: Number, value: Math.round(v) });
    const pct = (c: number, b: string) => ({ ...look, ...borderOf(c, last, st), align: 'right', format: GROWTH, type: 'Formula', value: `IFERROR(C${r}/${b}${r}-1,0)` });
    data.push([null, { ...look, ...borderOf(1, last, st), align: 'left', value: x.label }, num(2, x.nt), num(3, x.yago), pct(4, 'D'), num(5, x.pago), pct(6, 'F'), num(7, x.aop), pct(8, 'H')]);
  });
  return { sheet: 'Summary', data, print: { orientation: 'portrait' }, showGridLines: false, columns: [{ width: 2 }, { width: 22 }, ...Array.from({ length: 7 }, () => ({ width: 15.7 }))], ...cf(growthCF(marks, [5, 7, 9])) };
}

export type MixHead = { name: string; chans: { label: string; target: Grid; pago: Grid; yago: Grid }[] };

/**
 * The CD workbook's By department, as the Mix sheet of the approval template:
 * one table per category (and the Total LRB) with a row per channel, a total
 * per Head with several channels and the Grand Total; the shares (SOM) of the
 * PAGO sales and of the target, the sales, the target and the growth.
 */
export function mixSheet(period: string, heads: MixHead[], catOf: (p: string) => string, cats: readonly string[]): unknown {
  const mon = (MONTHS[Number(period.slice(5)) - 1] ?? '').slice(0, 3).toUpperCase();
  const cols = ['DEPARTMENT', 'PAGO SOM', `${mon} SOM`, 'PAGO Sales', 'YAGO Sales', `${mon} Target`, 'vs. YAGO', 'vs. PAGO'];
  const last = cols.length;
  const yellow = new Set([3, 6]);
  const head = (value: string, c: number) => ({ ...BASE, value, fontWeight: 'bold', textColor: yellow.has(c) ? '#000000' : '#FFFFFF', backgroundColor: yellow.has(c) ? '#FFFF00' : '#0070C0', align: c === 1 ? 'left' : 'center', wrap: c !== 1, ...borderOf(c, last, {}, true) });
  const sumOf = (g: Grid, cat: string | null) => Object.entries(g).reduce((s, [p, v]) => s + (cat === null || catOf(p) === cat ? v : 0), 0);
  const data: Cell[][] = [];
  const marks: { r: number; bg?: string }[] = [];
  for (const cat of [...cats, null]) {
    const name = cat ?? 'Total LRB';
    data.push([null, { ...BASE, value: `${name} Target`, fontWeight: 'bold', backgroundColor: '#FFFF00', ...borderOf(1, 1, {}, true), bottomBorderStyle: 'hair' }]);
    data.push([null, { ...BASE, type: Number, value: Math.round(heads.reduce((s, h) => s + h.chans.reduce((t, c) => t + sumOf(c.target, cat), 0), 0)), format: '#,##0', fontWeight: 'bold', ...borderOf(1, 1, { strong: true }) }]);
    data.push([]);
    data.push([null, ...cols.map((h, i) => head(h, i + 1))]);
    const first = data.length + 1; // Excel row of the first channel
    // The rows: channels, a Head total after a Head with several channels; the Grand Total adds the Heads.
    type R = { label: string; vals?: [number, number, number]; of?: number[]; total?: boolean };
    const rows: R[] = [];
    const grand: number[] = [];
    for (const h of heads) {
      const a = rows.length;
      for (const c of h.chans) rows.push({ label: c.label, vals: [sumOf(c.pago, cat), sumOf(c.yago, cat), sumOf(c.target, cat)] });
      if (h.chans.length > 1) { rows.push({ label: `Total ${h.name}`, of: Array.from({ length: h.chans.length }, (_, k) => first + a + k), total: true }); grand.push(first + rows.length - 1); }
      else if (h.chans.length === 1) grand.push(first + a);
    }
    rows.push({ label: 'Grand Total', of: grand, total: true });
    const gt = first + rows.length - 1;
    rows.forEach((x, i) => {
      const r = first + i;
      const isGrand = i === rows.length - 1;
      const st: RowStyle = isGrand ? { bg: '#0070C0', fg: '#FFFFFF', bold: true, strong: true } : x.total ? { bg: '#D9E1F2', bold: true } : {};
      marks.push({ r, bg: st.bg });
      const look = { ...BASE, ...(st.bg ? { backgroundColor: st.bg } : {}), ...(st.fg ? { textColor: st.fg } : {}), ...(st.bold ? { fontWeight: 'bold' } : {}) };
      const cell = (c: number, f: Record<string, unknown>) => ({ ...look, ...borderOf(c, last, st), align: 'right', ...f });
      const val = (c: number, col: string, k: 0 | 1 | 2) => cell(c, { format: '#,##0', ...(x.vals ? { type: Number, value: Math.round(x.vals[k]) || null } : { type: 'Formula', value: `SUM(${x.of!.map((j) => `${col}${j}`).join(',')})` }) });
      const pct = (c: number, f: string, format = '0.0%') => cell(c, { format, type: 'Formula', value: `IFERROR(${f},0)` });
      data.push([null, { ...look, ...borderOf(1, last, st), align: 'left', value: x.label },
        pct(2, `E${r}/E$${gt}`), pct(3, `G${r}/G$${gt}`), val(4, 'E', 0), val(5, 'F', 1), val(6, 'G', 2), pct(7, `G${r}/F${r}-1`, GROWTH), pct(8, `G${r}/E${r}-1`, GROWTH)]);
    });
    data.push([], []);
  }
  return { sheet: 'By department', data, print: { orientation: 'portrait' }, showGridLines: false, columns: [{ width: 2 }, { width: 24 }, ...Array.from({ length: last - 1 }, () => ({ width: 13.5 }))], ...cf(growthCF(marks, [8, 9])) };
}

/** The approval template's first sheet for the CD workbook (named "GM Adjustment"). */
export function gmSheet(inp: ApprovalInput): unknown {
  const [s1] = approvalSheets(inp) as Record<string, unknown>[];
  return { ...s1, sheet: 'GM Adjustment' };
}
