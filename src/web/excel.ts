// Spreadsheet helpers shared by the admin screens (route mapping now, forecast upload later).
// Both libraries are the browser builds; they are loaded on first use so the main bundle stays small.

/** Reads one sheet (the first when no name is given) as rows of cells. Throws if the file is not a readable .xlsx. */
export async function readSheet(file: File, sheetName?: string): Promise<unknown[][]> {
  const { readSheet: read } = await import('read-excel-file/browser');
  const rows = sheetName === undefined ? await read(file) : await read(file, sheetName);
  return rows as unknown[][];
}

/** Every sheet of the workbook, in order, with its name. Throws if the file is not a readable .xlsx. */
export async function readSheets(file: File): Promise<{ sheet: string; data: unknown[][] }[]> {
  const { default: readAll } = await import('read-excel-file/browser');
  return (await readAll(file)) as { sheet: string; data: unknown[][] }[];
}

export type CellKind = 'string' | 'number';

/** Turns rows into write-excel-file cells. With `kinds`, each column is written as that type
 * (codes such as route "0314" stay text with their leading zero; cases stay numbers). */
export function toCells(rows: (string | number)[][], kinds?: CellKind[]): { value: string | number; type?: StringConstructor | NumberConstructor }[][] {
  return rows.map((r) => r.map((v, i) => {
    const kind = kinds?.[i];
    if (kind === 'string') return { value: String(v), type: String };
    if (kind === 'number') return { value: typeof v === 'number' ? v : Number(v), type: Number };
    return { value: v };
  }));
}

/** Builds an .xlsx with a bold header row and downloads it. `kinds` fixes the cell type per column. */
export async function writeXlsx(fileName: string, columns: string[], rows: (string | number)[][], kinds?: CellKind[]): Promise<void> {
  const { default: write } = await import('write-excel-file/browser');
  const header = columns.map((value) => ({ value, fontWeight: 'bold' as const }));
  await write([header, ...toCells(rows, kinds)] as never).toFile(fileName);
}

/** Header colours as on screen: navy for the main columns, light blue for Share, light amber for the sales columns. */
const HEAD_STYLE = {
  main: { backgroundColor: '#0b4ea2', textColor: '#ffffff' },
  share: { backgroundColor: '#d6e4f7', textColor: '#0b4ea2' },
  bench: { backgroundColor: '#fdf3e1', textColor: '#7a4a00' },
} as const;
export type HeadKind = keyof typeof HEAD_STYLE;

/**
 * Builds an .xlsx with several sheets and downloads it: the header row in the screen's colours (by `kinds`),
 * numbers with a thousands separator, rows in `bold` (e.g. totals) in bold on light blue, borders, frozen header.
 */
export async function writeXlsxSheets(fileName: string, sheets: { name: string; columns: string[]; kinds?: HeadKind[]; rows: (string | number)[][]; bold?: (row: (string | number)[]) => boolean }[]): Promise<void> {
  const { default: write } = await import('write-excel-file/browser');
  const border = { borderColor: '#d0d5dc', borderStyle: 'thin' };
  const data = sheets.map((s) => ({
    sheet: s.name.slice(0, 31), stickyRowsCount: 1,
    columns: s.columns.map((c, i) => ({ width: Math.min(40, Math.max(10, c.length + 2, ...s.rows.map((r) => String(r[i] ?? '').length + 3))) })),
    data: [
      s.columns.map((value, i) => ({ value, fontWeight: 'bold' as const, wrap: true, align: i === 0 ? 'left' : 'center', ...HEAD_STYLE[s.kinds?.[i] ?? 'main'], ...border })),
      ...s.rows.map((r) => {
        const b = s.bold?.(r) ?? false;
        return r.map((v) => ({
          value: v, ...(typeof v === 'number' ? { type: Number, format: Number.isInteger(v) ? '#,##0' : '#,##0.0' } : { type: String }),
          ...(b ? { fontWeight: 'bold' as const, backgroundColor: '#e9eef6' } : {}), ...border,
        }));
      }),
    ],
  }));
  await write(data as never).toFile(fileName);
}

/** One styled sheet (cells as write-excel-file takes them) into an .xlsx, downloaded. */
export async function writeXlsxStyled(fileName: string, sheet: { data: unknown[][]; columns: { width: number }[]; heads: number }): Promise<void> {
  const { default: write } = await import('write-excel-file/browser');
  await write(sheet.data as never, { columns: sheet.columns, stickyRowsCount: sheet.heads } as never).toFile(fileName);
}
