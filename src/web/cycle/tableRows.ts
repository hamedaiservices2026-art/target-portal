// A table on screen as a spreadsheet (DOM reading, no Preact): used by "Download Excel". Each cell keeps
// what the screen shows: its text or typed number, background and text colours, bold, alignment and
// merged cells; numbers get a thousands separator.

/** "1,234" / "-5" / "+12" → a number; anything else (text, "25.0%", "—") stays text. */
export function cellValue(text: string): string | number {
  const t = text.trim();
  if (/^[+-]?\d{1,3}(,\d{3})*(\.\d+)?$|^[+-]?\d+(\.\d+)?$/.test(t)) return Number(t.replace(/[,+]/g, ''));
  return t;
}

/** "rgb(11, 78, 162)" → "#0b4ea2"; transparent → null. */
export function cssHex(c: string): string | null {
  const m = /rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)(?:[\s,/]+([\d.]+%?))?/.exec(c);
  if (!m) return null;
  if (m[4] !== undefined && parseFloat(m[4]) === 0) return null;
  return `#${[m[1], m[2], m[3]].map((x) => Number(x).toString(16).padStart(2, '0')).join('')}`;
}

/** The text of a cell: an input's or select's value, else the visible text (hidden labels and buttons left out). */
function cellText(c: HTMLTableCellElement, body = false): string {
  const field = c.querySelector('input:not([type=checkbox]):not([type=radio]), select');
  if (field instanceof HTMLSelectElement) return field.selectedOptions[0]?.text ?? '';
  if (field instanceof HTMLInputElement) return field.value;
  // A body cell: its value only, without the notes under it (start, % vs sales, variance, packs shown).
  if (body) {
    const copy = c.cloneNode(true) as HTMLElement;
    copy.querySelectorAll('.gsub, .small, [data-testid^="hint-"], [data-testid^="cat-gap-"]').forEach((n) => n.remove());
    const v = cellText(copy as HTMLTableCellElement);
    if (v) return v;
  }
  const copy = c.cloneNode(true) as HTMLElement;
  // Action buttons (Reset…) and hidden labels are left out; a group's open/close button keeps its name.
  copy.querySelectorAll('.visually-hidden, svg, button:not([aria-expanded]):not(.grp-toggle)').forEach((n) => n.remove());
  // Lines on separate rows in the cell (a sub title, a note) are kept apart by a space.
  copy.querySelectorAll('div, br, .sub, .who, small').forEach((n) => n.before(' '));
  return (copy.textContent ?? '').replace(/[▸▾▼▶◀]/g, '').replace(/\s+/g, ' ').trim();
}

/** The colour behind a cell: its own, else its row's, section's or table's. */
function bgOf(c: HTMLElement, table: HTMLElement): string | null {
  for (let el: HTMLElement | null = c; el; el = el.parentElement) {
    const h = cssHex(getComputedStyle(el).backgroundColor);
    if (h) return h;
    if (el === table) break;
  }
  return null;
}

export type XCell = {
  value: string | number; type?: StringConstructor | NumberConstructor; format?: string; fontWeight?: 'bold';
  textColor?: string; backgroundColor?: string; align?: 'left' | 'center' | 'right'; columnSpan?: number; rowSpan?: number;
  borderColor?: string; borderStyle?: string; wrap?: boolean;
} | null;

/** Header rows (not the filter row), then the rows shown, as styled cells; plus column widths and header count. */
export function tableSheet(table: HTMLTableElement): { data: XCell[][]; columns: { width: number }[]; heads: number } {
  const data: XCell[][] = [];
  const taken: boolean[][] = [];
  let heads = 0;
  for (const tr of Array.from(table.rows)) {
    if (tr.classList.contains('h2') || tr.hidden || getComputedStyle(tr).display === 'none') continue;
    const head = tr.parentElement?.tagName === 'THEAD';
    const r = data.length;
    const row: XCell[] = (data[r] = []);
    taken[r] ??= [];
    let col = 0;
    for (const c of Array.from(tr.cells)) {
      while (taken[r]![col]) col++;
      const text = cellText(c, !head);
      const cs = getComputedStyle(c);
      const value = head ? text : cellValue(text);
      const num = typeof value === 'number';
      const al = cs.textAlign;
      const cell: NonNullable<XCell> = {
        value, ...(num ? { type: Number, format: Number.isInteger(value) ? '#,##0' : '#,##0.0#' } : { type: String }),
        ...(Number(cs.fontWeight) >= 600 ? { fontWeight: 'bold' as const } : {}),
        align: al === 'center' ? 'center' : al === 'right' || (al === 'end' && cs.direction !== 'rtl') || (al === 'start' && cs.direction === 'rtl') ? 'right' : num ? 'right' : 'left',
        borderColor: '#d0d5dc', borderStyle: 'thin', ...(head ? { wrap: true } : {}),
      };
      const bg = bgOf(c, table);
      if (bg && bg !== '#ffffff') cell.backgroundColor = bg;
      const fg = cssHex(cs.color);
      if (fg && fg !== '#000000') cell.textColor = fg;
      const cs1 = Math.max(1, c.colSpan), rs1 = Math.max(1, c.rowSpan);
      if (cs1 > 1) cell.columnSpan = cs1;
      if (rs1 > 1) cell.rowSpan = rs1;
      for (let dr = 0; dr < rs1; dr++) for (let dc = 0; dc < cs1; dc++) {
        (taken[r + dr] ??= [])[col + dc] = true;
        if (dr || dc) ((data[r + dr] ??= [])[col + dc] = null);
      }
      row[col] = cell;
      col += cs1;
    }
    if (head) heads = data.length;
  }
  const width = Math.max(0, ...data.map((r) => r.length));
  const rows = data.map((r) => Array.from({ length: width }, (_x, i) => r[i] ?? null));
  // Drop body rows with nothing in them.
  const kept = rows.filter((r, i) => i < heads || r.some((c) => c && c.value !== ''));
  const columns = Array.from({ length: width }, (_x, i) => ({
    width: Math.min(40, Math.max(8, ...kept.map((r) => {
      const c = r[i];
      if (!c || (c.columnSpan ?? 1) > 1) return 0;
      return typeof c.value === 'number' ? c.value.toLocaleString('en-US').length + 2 : Math.min(30, String(c.value).length + 2);
    }))),
  }));
  return { data: kept, columns, heads };
}
