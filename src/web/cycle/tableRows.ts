// A table on screen as spreadsheet rows (pure DOM reading, no Preact): used by "Download Excel".

/** "1,234" / "-5" / "+12" → a number; anything else (text, "25.0%", "—") stays text. */
export function cellValue(text: string): string | number {
  const t = text.trim();
  if (/^[+-]?\d{1,3}(,\d{3})*(\.\d+)?$|^[+-]?\d+(\.\d+)?$/.test(t)) return Number(t.replace(/[,+]/g, ''));
  return t;
}

/** The text of a cell: an input's or select's value, else the visible text (hidden labels and buttons left out). */
function cellText(c: HTMLTableCellElement): string {
  const field = c.querySelector('input:not([type=checkbox]):not([type=radio]), select');
  if (field instanceof HTMLSelectElement) return field.selectedOptions[0]?.text ?? '';
  if (field instanceof HTMLInputElement) return field.value;
  const copy = c.cloneNode(true) as HTMLElement;
  copy.querySelectorAll('.visually-hidden, button, svg').forEach((n) => n.remove());
  return (copy.textContent ?? '').replace(/\s+/g, ' ').trim();
}

/** Header rows (not the filter row), then the body and footer rows that are shown. Cells spanning columns are followed by blanks. */
export function tableRows(table: HTMLTableElement): (string | number)[][] {
  const out: (string | number)[][] = [];
  for (const tr of Array.from(table.rows)) {
    if (tr.classList.contains('h2') || tr.hidden || tr.style.display === 'none') continue;
    const row: (string | number)[] = [];
    for (const c of Array.from(tr.cells)) {
      row.push(tr.parentElement?.tagName === 'THEAD' ? cellText(c) : cellValue(cellText(c)));
      for (let k = 1; k < c.colSpan; k++) row.push('');
    }
    if (row.some((v) => v !== '')) out.push(row);
  }
  return out;
}
