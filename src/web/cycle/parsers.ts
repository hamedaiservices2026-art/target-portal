// Excel layouts of the Admin start (handover section 4). Pure functions over
// the rows read-excel-file returns; each returns its data plus the problems
// found, as ok / info / warning / error, before anything is sent.
import { PACK_ALIASES, packKey } from '../../shared/calc/packs';
import { parseMonth, type Month } from '../../shared/calc/periods';

export type CheckLevel = 'info' | 'warning' | 'error';
/** `packs`: pack codes missing from the pack master (the screen offers to add them). */
export type Check = { level: CheckLevel; text: string; packs?: string[] };

export type PackIndex = Map<string, string>;

/** Maps packKey(name) -> the pack master code (CSD_CANS150 = CSD CANS150 = csd_cans150). */
export function packIndex(codes: string[]): PackIndex {
  const idx = new Map(codes.map((c) => [packKey(c), c]));
  // Merged packs (e.g. LIT_CANS310 -> LIT_CANS320) count as the pack they were merged into.
  for (const [alias, to] of Object.entries(PACK_ALIASES)) {
    const target = idx.get(packKey(to));
    if (target) idx.set(packKey(alias), target);
  }
  return idx;
}

const squash = (s: unknown): string => (typeof s === 'string' ? s : s === null || s === undefined ? '' : String(s)).toLowerCase().replace(/[\s_\-./]+/g, '');

export function cellText(c: unknown): string {
  if (c === null || c === undefined) return '';
  if (c instanceof Date) return c.toISOString().slice(0, 10);
  return String(c).trim();
}

export function cellNumber(c: unknown): number | null {
  if (typeof c === 'number') return Number.isFinite(c) ? c : null;
  if (typeof c === 'string' && c.trim() !== '') {
    const n = Number(c.trim().replace(/,/g, ''));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * Finds the header row among the first 15 rows: the first row that has every
 * `required` header (any of its names). Returns the column of each header, or
 * null. A header found below row 1 is reported (shifted headers).
 */
export function findHeader(rows: unknown[][], spec: Record<string, string[]>, required: string[]): { row: number; col: Record<string, number> } | null {
  const lim = Math.min(rows.length, 15);
  for (let i = 0; i < lim; i++) {
    const r = rows[i];
    if (!Array.isArray(r)) continue;
    const keys = r.map(squash);
    // "Period (YYYYMM)" matches "Period": a note in brackets is ignored.
    const plain = r.map((x) => (typeof x === 'string' ? squash(x.replace(/\([^)]*\)/g, '')) : ''));
    const col: Record<string, number> = {};
    for (const [field, names] of Object.entries(spec)) {
      // Names are tried in order, so "KAE ID" wins over "KAM ID" when a file has both.
      for (const n of names) {
        const want = squash(n);
        let idx = keys.indexOf(want);
        if (idx < 0) idx = plain.indexOf(want);
        if (idx >= 0) { col[field] = idx; break; }
      }
    }
    if (required.every((f) => f in col)) return { row: i, col };
  }
  return null;
}

const PACK_NAMES = ['Sales Target Category', 'Target Category', 'Pack', 'Pack Code', 'Category'];
const ROUTE_NAMES = ['Route Code', 'Route', 'KAE ID', 'KAE', 'KAM ID', 'KAM', 'KAE / KAM ID'];

function unknownPacksCheck(unknown: Set<string>): Check[] {
  if (unknown.size === 0) return [];
  const list = [...unknown].slice(0, 15).join(', ');
  return [{ level: 'warning', text: `${unknown.size} pack(s) are not in the pack master and their rows are skipped (add them in Admin › Packs): ${list}`, packs: [...unknown] }];
}

/**
 * Unknown packs of a target file: the rows are skipped. A warning names the
 * cases left out (add the pack in Admin › Packs and upload again to keep them);
 * packs whose cases are all 0 are only noted.
 */
function unknownTargetPacks(unknown: Map<string, number>): Check[] {
  if (unknown.size === 0) return [];
  const withCases = [...unknown].filter(([, n]) => n !== 0);
  const zero = [...unknown].filter(([, n]) => n === 0).map(([k]) => k);
  const out: Check[] = [];
  if (withCases.length) {
    const cases = withCases.reduce((s, [, n]) => s + n, 0);
    out.push({ level: 'warning', text: `${withCases.length} pack(s) are not in the pack master and are skipped (${Math.round(cases).toLocaleString('en-US')} cases): ${withCases.slice(0, 15).map(([k]) => k).join(', ')}. Add them in Admin › Packs and upload again to keep them.` });
  }
  if (zero.length) out.push({ level: 'info', text: `${zero.length} pack(s) with 0 cases are not in the pack master and were left out: ${zero.slice(0, 15).join(', ')}` });
  return out;
}

function shiftedCheck(row: number): Check[] {
  return row > 0 ? [{ level: 'info', text: `The header row was found on row ${row + 1}; the rows above it are ignored.` }] : [];
}

function resolvePack(idx: PackIndex, raw: string, unknown: Set<string>): string | null {
  const code = idx.get(packKey(raw));
  if (!code) unknown.add(raw);
  return code ?? null;
}

const isSubtotal = (s: string) => /^(total|sub ?total|grand ?total)\b/i.test(s.trim());

// ---------- step 2A: New Target by pack ----------

export type NewTargetByPack = { byPack: Record<string, number>; checks: Check[] };

/**
 * Sales Target Category (or Pack), Cases; Period optional (only the target
 * month is used). A route-level target file (with Route Code) is accepted and
 * summed by pack.
 */
export function parseNewTargetByPack(rows: unknown[][], target: Month, idx: PackIndex): NewTargetByPack {
  const h = findHeader(rows, { pack: PACK_NAMES, cases: ['Cases', 'New Target', 'Target', 'Total'], period: ['Period', 'Month'], route: ROUTE_NAMES }, ['pack', 'cases']);
  if (!h) return { byPack: {}, checks: [{ level: 'error', text: 'Columns "Sales Target Category" (or "Pack") and "Cases" were not found.' }] };
  const unknown = new Map<string, number>();
  const byPack: Record<string, number> = {};
  let other = 0;
  let bad = 0;
  for (const r of rows.slice(h.row + 1)) {
    if (!Array.isArray(r)) continue;
    const name = cellText(r[h.col.pack!]);
    if (!name || isSubtotal(name)) continue;
    if (h.col.period !== undefined) {
      const m = parseMonth(r[h.col.period]);
      if (m && m !== target) { other++; continue; }
    }
    const n = cellNumber(r[h.col.cases!]);
    if (n === null || n < 0) { bad++; continue; }
    const code = idx.get(packKey(name));
    if (code) byPack[code] = (byPack[code] ?? 0) + n;
    else unknown.set(name, (unknown.get(name) ?? 0) + n);
  }
  const checks: Check[] = [...shiftedCheck(h.row), ...unknownTargetPacks(unknown)];
  if (h.col.route !== undefined) checks.push({ level: 'info', text: 'Route-level target file: the cases were summed by pack.' });
  if (other) checks.push({ level: 'info', text: `${other} row(s) of other months were ignored (only ${target} is used).` });
  if (bad) checks.push({ level: 'warning', text: `${bad} row(s) have no valid number of cases and were skipped.` });
  if (Object.keys(byPack).length === 0) checks.push({ level: 'error', text: `No New Target found for ${target}.` });
  for (const k of Object.keys(byPack)) byPack[k] = Math.round(byPack[k]!);
  return { byPack, checks };
}

// ---------- steps 2B and 7: Pack x department & channel ----------

export type ChannelGrid = { byChannel: Record<string, Record<string, number>>; abc: Record<string, number>; checks: Check[] };

/**
 * Row above the header = Head of Department names (not needed); header =
 * Pack | TT DMM | TT Outer | Total TT | MT | ... | ABC. Subtotal rows (Total
 * CANS, Total CSD...), "Total ..." columns and a "New Target" column are ignored.
 */
export function parseChannelGrid(rows: unknown[][], channels: string[], idx: PackIndex, groups?: Record<string, string>): ChannelGrid {
  const want = new Map(channels.map((c) => [squash(c), c]));
  // "Total MT" etc.: the channels of that group (Water and LRB rows are often filled only in the total).
  const groupChannels = new Map<string, string[]>();
  for (const c of channels) {
    const g = groups?.[c];
    if (!g) continue;
    const k = squash(g);
    if (!groupChannels.has(k)) groupChannels.set(k, []);
    groupChannels.get(k)!.push(c);
  }
  let hRow = -1;
  let packCol = -1;
  for (let i = 0; i < Math.min(rows.length, 15); i++) {
    const r = rows[i];
    if (!Array.isArray(r)) continue;
    const keys = r.map(squash);
    const p = keys.findIndex((k) => PACK_NAMES.some((n) => squash(n) === k));
    if (p >= 0 && keys.some((k) => want.has(k))) { hRow = i; packCol = p; break; }
  }
  if (hRow < 0) return { byChannel: {}, abc: {}, checks: [{ level: 'error', text: `No header row with "Pack" and channel columns (${channels.join(', ')}) was found.` }] };
  const header = rows[hRow]!.map(squash);
  const chCols: [number, string][] = [];
  const totalCols: [number, string[]][] = [];
  let abcCol = -1;
  header.forEach((k, i) => {
    if (want.has(k)) chCols.push([i, want.get(k)!]);
    else if (k === 'abc') abcCol = i;
    else if (k.startsWith('total') && groupChannels.has(k.slice(5))) totalCols.push([i, groupChannels.get(k.slice(5))!]);
  });
  // Older months: "Total MT" with no MT channel columns, or "MT PS" for MT. They count for the channel named
  // like them (MT) when that channel has no column of its own in the sheet.
  const present = new Set(chCols.map(([, c]) => c));
  header.forEach((k, i) => {
    if (!k || want.has(k) || k === 'abc' || chCols.some(([j]) => j === i) || totalCols.some(([j]) => j === i) || PACK_NAMES.some((n) => squash(n) === k)) return;
    const stem = k.startsWith('total') ? k.slice(5) : k;
    const match = channels.filter((c) => stem.startsWith(squash(c))).sort((a, b) => squash(b).length - squash(a).length)[0];
    if (!match || present.has(match)) return;
    if (k.startsWith('total') && channels.some((c) => squash(c) !== squash(match) && squash(c).startsWith(squash(match)) && present.has(c))) return;
    chCols.push([i, match]);
    present.add(match);
  });
  const missing = channels.filter((c) => !chCols.some(([, n]) => n === c));
  const unknown = new Map<string, number>();
  const byChannel: Record<string, Record<string, number>> = Object.fromEntries(chCols.map(([, c]) => [c, {}]));
  const abc: Record<string, number> = {};
  let fromTotals = 0;
  let abcOff = 0;
  for (const r of rows.slice(hRow + 1)) {
    if (!Array.isArray(r)) continue;
    const name = cellText(r[packCol]);
    if (!name || isSubtotal(name)) continue;
    const code = idx.get(packKey(name));
    if (!code) {
      let s = 0;
      for (const [i] of chCols) s += cellNumber(r[i]) ?? 0;
      if (abcCol >= 0) s = cellNumber(r[abcCol]) ?? s;
      unknown.set(name, (unknown.get(name) ?? 0) + s);
      continue;
    }
    let rowSum = 0;
    for (const [i, c] of chCols) {
      const n = cellNumber(r[i]);
      if (n !== null && n !== 0) {
        byChannel[c]![code] = (byChannel[c]![code] ?? 0) + Math.round(n);
        rowSum += Math.round(n);
      }
    }
    for (const [i, list] of totalCols) {
      const n = cellNumber(r[i]);
      if (n === null || Math.round(n) === 0) continue;
      const inGroup = chCols.filter(([j, c]) => list.includes(c) && (cellNumber(r[j]) ?? 0) !== 0);
      if (inGroup.length) continue;
      // The group's first channel with a column; when none of them has one (older months), its first channel.
      const first = list.find((c) => c in byChannel) ?? list[0];
      if (!first) continue;
      byChannel[first] ??= {};
      byChannel[first]![code] = (byChannel[first]![code] ?? 0) + Math.round(n);
      rowSum += Math.round(n);
      fromTotals++;
    }
    if (abcCol >= 0) {
      const n = cellNumber(r[abcCol]);
      if (n !== null) {
        abc[code] = (abc[code] ?? 0) + Math.round(n);
        if (Math.abs(Math.round(n) - rowSum) > chCols.length) abcOff++;
      }
    }
  }
  const checks: Check[] = [...shiftedCheck(hRow > 1 ? hRow - 1 : 0), ...unknownTargetPacks(unknown)];
  if (missing.length) checks.push({ level: 'warning', text: `Channel column(s) not in the file: ${missing.join(', ')} (taken as 0).` });
  if (fromTotals) checks.push({ level: 'info', text: `${fromTotals} row(s) had only a group total (for example Total MT); it was given to the group's first channel.` });
  if (abcOff) checks.push({ level: 'warning', text: `${abcOff} pack(s): the channels do not add up to the ABC column. The channel numbers are used.` });
  return { byChannel, abc, checks };
}

// ---------- New Target by pack and Dep (the hierarchy file's Deps: LARGE FORMAT, SMALL FORMAT…) ----------

export type DepGrid = { byDep: Record<string, Record<string, number>>; bySub: Record<string, Record<string, Record<string, number>>>; total: Record<string, number>; checks: Check[] };

/**
 * Packages | the month on the first row; the Deps on the next row (a Dep over several columns is written once,
 * often merged); the channel row under them (MT, SSV, TOTAL…). A Dep's value is its TOTAL column, else the sum of
 * its columns. A column under a name that is no Dep (FRANCHISE TOTAL) is the grand total, used only to check.
 * Rows with no known pack (the LRB total at the bottom, Total …) are skipped.
 */
export function parseDepGrid(rows: unknown[][], deps: string[], idx: PackIndex): DepGrid {
  const key = (s: unknown) => squash(s).replace(/[^a-z0-9]/g, '');
  // WHOLESALER in the file and WHOLESALE in the hierarchy are one Dep.
  const depOf = (s: unknown): string | null => {
    const k = key(s);
    if (!k) return null;
    return deps.find((d) => key(d) === k) ?? deps.find((d) => k.startsWith(key(d)) || key(d).startsWith(k)) ?? null;
  };
  let dRow = -1;
  for (let i = 0; i < Math.min(rows.length, 15); i++) {
    const r = rows[i];
    if (Array.isArray(r) && r.some((c) => depOf(c))) { dRow = i; break; }
  }
  if (dRow < 0) return { byDep: {}, bySub: {}, total: {}, checks: [{ level: 'error', text: `No row with the Dep names (${deps.join(', ')}) was found.` }] };
  const depRow = rows[dRow]!;
  const subRow = (Array.isArray(rows[dRow + 1]) ? rows[dRow + 1] : []) as unknown[];
  const width = Math.max(depRow.length, subRow.length);
  // The pack column: the first column with known packs under the header.
  let packCol = 0;
  for (let c = 0; c < width; c++) if (rows.slice(dRow + 2, dRow + 12).some((r) => Array.isArray(r) && idx.get(packKey(cellText(r[c]))))) { packCol = c; break; }
  // Each column's owner: the last name written on the Dep row at or before it.
  const cols = new Map<string, { tot: number | null; parts: number[] }>();
  const grand: number[] = [];
  const strange: string[] = [];
  let owner: string | null = null;
  let other = false;
  for (let c = 0; c < width; c++) {
    if (c === packCol) continue;
    const head = cellText(depRow[c]);
    if (head) { owner = depOf(head); other = !owner; if (other) strange.push(head); }
    const sub = cellText(subRow[c]);
    if (!sub && !head) continue;
    if (other || !owner) { if (/total/i.test(sub) || /total/i.test(head)) grand.push(c); continue; }
    const e = cols.get(owner) ?? { tot: null, parts: [] };
    if (/total/i.test(sub)) e.tot ??= c; else e.parts.push(c);
    cols.set(owner, e);
  }
  const byDep: Record<string, Record<string, number>> = {};
  const bySub: Record<string, Record<string, Record<string, number>>> = {};
  const total: Record<string, number> = {};
  const unknown = new Map<string, number>();
  let off = 0;
  for (const r of rows.slice(dRow + 2)) {
    if (!Array.isArray(r)) continue;
    const name = cellText(r[packCol]);
    if (!name || isSubtotal(name)) continue;
    const code = idx.get(packKey(name));
    const vals: [string, number][] = [];
    for (const [dep, e] of cols) {
      const n = e.tot !== null ? cellNumber(r[e.tot]) ?? 0 : e.parts.reduce((a, c) => a + (cellNumber(r[c]) ?? 0), 0);
      vals.push([dep, n]);
    }
    if (!code) {
      // The category total rows (LRB, CSD…) are not packs: left out quietly.
      if (!/^(lrb|csd|water|lrb.?others|all)$/i.test(name.trim())) unknown.set(name, (unknown.get(name) ?? 0) + vals.reduce((a, [, n]) => a + n, 0));
      continue;
    }
    // The channel columns of a Dep (LARGE FORMAT: MT, SSV), kept apart: a Head whose channel has that name takes it.
    for (const [dep, e] of cols) for (const c of e.parts) {
      const n = cellNumber(r[c]);
      const sub = cellText(subRow[c]);
      if (!n || !sub) continue;
      const g = ((bySub[dep] ??= {})[sub] ??= {});
      g[code] = (g[code] ?? 0) + n;
    }
    let sum = 0;
    for (const [dep, n] of vals) {
      if (!n) continue;
      (byDep[dep] ??= {})[code] = (byDep[dep]![code] ?? 0) + n;
      sum += n;
    }
    const g = grand.length ? cellNumber(r[grand[grand.length - 1]!]) : null;
    if (g !== null) { total[code] = (total[code] ?? 0) + g; if (Math.abs(g - sum) > 2) off++; }
  }
  // Whole cases, each Dep keeping its total.
  for (const d of Object.keys(byDep)) byDep[d] = roundKeepTotal(byDep[d]!);
  for (const subs of Object.values(bySub)) for (const k of Object.keys(subs)) subs[k] = roundKeepTotal(subs[k]!);
  const checks: Check[] = [...unknownTargetPacks(unknown)];
  const missing = deps.filter((d) => !cols.has(d));
  if (missing.length) checks.push({ level: 'warning', text: `Dep column(s) not in the file: ${missing.join(', ')} (taken as 0).` });
  // The last name that is no Dep is the grand total (FRANCHISE); any other is a Dep the portal does not have.
  if (strange.length > 1) checks.push({ level: 'warning', text: `Column(s) not matched to a Dep of the hierarchy and not read: ${strange.slice(0, -1).join(', ')}. Deps: ${deps.join(', ')}.` });
  if (off) checks.push({ level: 'warning', text: `${off} pack(s): the Deps do not add up to the total column. The Dep numbers are used.` });
  if (!Object.keys(byDep).length) checks.push({ level: 'error', text: 'No pack target was read.' });
  return { byDep, bySub, total, checks };
}

// ---------- step 2C (Key Accounts): New Target by pack, KAM and KAE ----------

export type NewTargetByLeaf = {
  byPack: Record<string, number>;
  /** KAE (route) code -> pack -> cases. */
  byLeaf: Record<string, Record<string, number>>;
  /** KAM name -> pack -> cases (as written in the file). */
  byKam: Record<string, Record<string, number>>;
  checks: Check[];
};

/**
 * Period (optional, only the target month is used), KAM, KAE ID, Sales Target
 * Category, Cases. Each KAE must be a KAE of the hierarchy (warning otherwise).
 */
export function parseNewTargetByLeaf(rows: unknown[][], target: Month, idx: PackIndex, knownLeaves?: Set<string>): NewTargetByLeaf {
  const h = findHeader(rows, {
    period: ['Period', 'Month'], kam: ['KAM', 'KAM Name', 'Key Account Manager', 'KAM ID'],
    leaf: ['KAE ID', 'KAE', 'KAE Code', 'Key Account Executive', 'Route Code', 'Route'], pack: PACK_NAMES, cases: ['Cases', 'New Target', 'Target'],
  }, ['leaf', 'pack', 'cases']);
  const empty = { byPack: {}, byLeaf: {}, byKam: {} };
  if (!h) return { ...empty, checks: [{ level: 'error', text: 'Columns "KAE ID", "Sales Target Category" and "Cases" were not found.' }] };
  const unknown = new Map<string, number>();
  const byPack: Record<string, number> = {};
  const byLeaf: Record<string, Record<string, number>> = {};
  const byKam: Record<string, Record<string, number>> = {};
  let other = 0;
  for (const r of rows.slice(h.row + 1)) {
    if (!Array.isArray(r)) continue;
    const leaf = cellText(r[h.col.leaf!]);
    const name = cellText(r[h.col.pack!]);
    if (!leaf || !name || isSubtotal(leaf) || isSubtotal(name)) continue;
    if (h.col.period !== undefined) {
      const m = parseMonth(r[h.col.period]);
      if (m && m !== target) { other++; continue; }
    }
    const n = cellNumber(r[h.col.cases!]);
    if (n === null || n < 0) continue;
    const code = idx.get(packKey(name));
    if (!code) { unknown.set(name, (unknown.get(name) ?? 0) + n); continue; }
    const v = Math.round(n);
    byPack[code] = (byPack[code] ?? 0) + v;
    (byLeaf[leaf] ??= {})[code] = ((byLeaf[leaf] ??= {})[code] ?? 0) + v;
    const kam = h.col.kam !== undefined ? cellText(r[h.col.kam]) : '';
    if (kam) (byKam[kam] ??= {})[code] = ((byKam[kam] ??= {})[code] ?? 0) + v;
  }
  const checks: Check[] = [...shiftedCheck(h.row), ...unknownTargetPacks(unknown)];
  if (other) checks.push({ level: 'info', text: `${other} row(s) of other months were ignored (only ${target} is used).` });
  if (knownLeaves) {
    const missing = Object.keys(byLeaf).filter((k) => !knownLeaves.has(k));
    if (missing.length) checks.push({ level: 'warning', text: `${missing.length} KAE(s) are not in the hierarchy; their cases count in the total but not in the KAE split: ${missing.slice(0, 10).join(', ')}` });
  }
  if (Object.keys(byPack).length === 0) checks.push({ level: 'error', text: `No New Target found for ${target}.` });
  checks.push({ level: 'info', text: `${Object.keys(byKam).length} KAM(s), ${Object.keys(byLeaf).length} KAE(s).` });
  return { byPack, byLeaf, byKam, checks };
}

// ---------- pack mapping: Sales Target Category -> sub category ----------

/** Sales Target Category, Pacage (sub category: SSNR, MSPET, PMIX, Water, LIT, LRB_Other). */
export function parsePackMapping(rows: unknown[][], idx: PackIndex): { map: Record<string, string>; checks: Check[] } {
  const h = findHeader(rows, { pack: ['Sales Target Category', 'Pack', 'Pack Code'], sub: ['Pacage', 'Package', 'Sub Category', 'Subcategory', 'Sub'] }, ['pack', 'sub']);
  if (!h) return { map: {}, checks: [{ level: 'error', text: 'Columns "Sales Target Category" and "Pacage" (sub category) were not found.' }] };
  const map: Record<string, string> = {};
  const unknown = new Map<string, number>();
  for (const r of rows.slice(h.row + 1)) {
    if (!Array.isArray(r)) continue;
    const name = cellText(r[h.col.pack!]);
    const sub = cellText(r[h.col.sub!]);
    if (!name || !sub) continue;
    const code = idx.get(packKey(name));
    if (!code) { unknown.set(name, 0); continue; }
    map[code] = sub.slice(0, 40);
  }
  const checks: Check[] = [...shiftedCheck(h.row)];
  if (unknown.size) checks.push({ level: 'info', text: `${unknown.size} pack(s) are not in the pack master and were left out: ${[...unknown.keys()].slice(0, 15).join(', ')}` });
  if (!Object.keys(map).length) checks.push({ level: 'error', text: 'No pack of the pack master was found in the file.' });
  else checks.push({ level: 'info', text: `${Object.keys(map).length} pack(s) mapped.` });
  return { map, checks };
}

/**
 * The pack mapping file, every sheet: the sub category ("Pacage" / "Package" on a sheet without a
 * "Package Size" column, there Package is the pack type: PET, CAN…) and the commission category
 * ("OIC Target Based Category"). Either can be missing.
 */
export function parsePackMappingSheets(sheets: { sheet: string; data: unknown[][] }[], idx: PackIndex): { map: Record<string, string>; comm: Record<string, string>; checks: Check[] } {
  const map: Record<string, string> = {};
  const comm: Record<string, string> = {};
  const unknown = new Set<string>();
  for (const s of sheets) {
    const h = findHeader(s.data, { pack: ['Sales Target Category', 'Pack', 'Pack Code'], sub: ['Pacage', 'Package', 'Sub Category', 'Subcategory', 'Sub'], size: ['Package Size'], comm: ['OIC Target Based Category', 'Target Based Category', 'Commission Category', 'OIC Category'] }, ['pack']);
    if (!h) continue;
    const useSub = h.col.sub !== undefined && h.col.size === undefined;
    for (const r of s.data.slice(h.row + 1)) {
      if (!Array.isArray(r)) continue;
      const name = cellText(r[h.col.pack!]);
      if (!name) continue;
      const code = idx.get(packKey(name));
      if (!code) { unknown.add(name); continue; }
      const sub = useSub ? cellText(r[h.col.sub!]) : '';
      if (sub) map[code] = sub.slice(0, 40);
      const c = h.col.comm !== undefined ? cellText(r[h.col.comm]) : '';
      if (c) comm[code] = c.slice(0, 60);
    }
  }
  const checks: Check[] = [];
  if (unknown.size) checks.push({ level: 'info', text: `${unknown.size} pack(s) are not in the pack master and were left out: ${[...unknown].slice(0, 15).join(', ')}` });
  if (!Object.keys(map).length && !Object.keys(comm).length) checks.push({ level: 'error', text: 'Columns "Sales Target Category" with "Pacage" (sub category) or "OIC Target Based Category" were not found.' });
  else checks.push({ level: 'info', text: `${Object.keys(map).length} pack(s) with a sub category, ${Object.keys(comm).length} with a commission category.` });
  return { map, comm, checks };
}

/** Step 7: one sheet per month; the month is in the sheet name (like "Oct-26") or in the first row. */
export function sheetMonth(sheet: { sheet: string; data: unknown[][] }): Month | null {
  const byName = parseMonth(sheet.sheet);
  if (byName) return byName;
  for (const c of sheet.data[0] ?? []) {
    const m = parseMonth(c);
    if (m) return m;
  }
  return null;
}

// ---------- steps 3 and 4: AOP and full-year target ----------

export type ByMonthPack<T> = { byMonth: Record<Month, Record<string, T>>; checks: Check[] };

/** Every sheet named like "AOP": Period (YYYYMM), Sales Target Category, AOP Cases, NR/Case. */
export function parseAop(sheets: { sheet: string; data: unknown[][] }[], idx: PackIndex): ByMonthPack<{ cases: number; nr: number | null }> {
  const use = sheets.filter((s) => /aop/i.test(s.sheet));
  const checks: Check[] = [];
  if (use.length === 0) return { byMonth: {}, checks: [{ level: 'error', text: 'No sheet named "AOP" was found.' }] };
  const unknown = new Set<string>();
  const byMonth: Record<Month, Record<string, { cases: number; nr: number | null }>> = {};
  for (const s of use) {
    const h = findHeader(s.data, { period: ['Period', 'Month'], pack: PACK_NAMES, cases: ['AOP Cases', 'AOP', 'Cases'], nr: ['NR/Case', 'NR per Case', 'NR Case', 'NR'] }, ['period', 'pack', 'cases']);
    if (!h) { checks.push({ level: 'error', text: `Sheet ${s.sheet}: columns Period, Sales Target Category and AOP Cases were not found.` }); continue; }
    for (const r of s.data.slice(h.row + 1)) {
      if (!Array.isArray(r)) continue;
      const m = parseMonth(r[h.col.period!]);
      const name = cellText(r[h.col.pack!]);
      const n = cellNumber(r[h.col.cases!]);
      if (!m || !name || n === null || isSubtotal(name)) continue;
      const code = resolvePack(idx, name, unknown);
      if (!code) continue;
      const cur = (byMonth[m] ??= {})[code];
      const nr = h.col.nr !== undefined ? cellNumber(r[h.col.nr]) : null;
      byMonth[m]![code] = { cases: (cur?.cases ?? 0) + n, nr: nr ?? cur?.nr ?? null };
    }
  }
  checks.push(...unknownPacksCheck(unknown));
  checks.push({ level: 'info', text: `${Object.keys(byMonth).length} month(s) of AOP read from ${use.length} sheet(s).` });
  return { byMonth, checks };
}

/** Every sheet named like "Target": Period (YYYYMM), Sales Target Category, Cases. */
export function parseFyTarget(sheets: { sheet: string; data: unknown[][] }[], idx: PackIndex): ByMonthPack<number> {
  const use = sheets.filter((s) => /target/i.test(s.sheet));
  const checks: Check[] = [];
  if (use.length === 0) return { byMonth: {}, checks: [{ level: 'error', text: 'No sheet named "Target" was found.' }] };
  const unknown = new Set<string>();
  const byMonth: Record<Month, Record<string, number>> = {};
  for (const s of use) {
    const h = findHeader(s.data, { period: ['Period', 'Month'], pack: PACK_NAMES, cases: ['Cases', 'Target', 'Target Cases'] }, ['period', 'pack', 'cases']);
    if (!h) { checks.push({ level: 'error', text: `Sheet ${s.sheet}: columns Period, Sales Target Category and Cases were not found.` }); continue; }
    for (const r of s.data.slice(h.row + 1)) {
      if (!Array.isArray(r)) continue;
      const m = parseMonth(r[h.col.period!]);
      const name = cellText(r[h.col.pack!]);
      const n = cellNumber(r[h.col.cases!]);
      if (!m || !name || n === null || isSubtotal(name)) continue;
      const code = resolvePack(idx, name, unknown);
      if (code) (byMonth[m] ??= {})[code] = ((byMonth[m] ??= {})[code] ?? 0) + n;
    }
  }
  checks.push(...unknownPacksCheck(unknown));
  checks.push({ level: 'info', text: `${Object.keys(byMonth).length} month(s) of target read.` });
  return { byMonth, checks };
}

// ---------- step 5: sales by month ----------

/** month -> route -> pack -> cases */
export type RouteMonthData = Record<Month, Record<string, Record<string, number>>>;

/** Sales by customer segment (when the file has a Segment column): month -> route -> segment -> pack -> cases. */
export type SegmentSales = Record<Month, Record<string, Record<string, Record<string, number>>>>;
export type SalesParse = { data: RouteMonthData; checks: Check[]; layout: 'wide' | 'long'; seg?: SegmentSales };
const SEGMENT_NAMES = ['Customer Segment', 'Segment', 'Customer Segment Name', 'Channel Segment'];
/** The Segment column of a header row, if any. */
function segmentCol(row: unknown[] | undefined): number | null {
  if (!row) return null;
  const want = new Set(SEGMENT_NAMES.map((n) => n.toLowerCase()));
  const i = row.findIndex((c) => want.has(cellText(c)?.toLowerCase() ?? ''));
  return i < 0 ? null : i;
}

/**
 * Route Code (KA: KAE / KAM ID), Product Category, Sales Target Category, then
 * one column per month (2026-09, 202609, Excel date, Sep-26, Sep 2026,
 * September 2026, 09/2026). Also accepted: the long layout (Period + Cases).
 */
export function parseSales(rows: unknown[][], idx: PackIndex, knownRoutes?: Set<string>): SalesParse {
  const unknown = new Set<string>();
  const data: RouteMonthData = {};
  const skipped: Record<Month, number> = {};
  const seg: SegmentSales = {};
  let segAt: number | null = null;
  let segRow: unknown[] = [];
  const add = (m: Month, route: string, pack: string, n: number) => {
    const g = ((data[m] ??= {})[route] ??= {});
    g[pack] = (g[pack] ?? 0) + n;
    if (segAt !== null) {
      const name = cellText(segRow[segAt]) || 'Others';
      const t = (((seg[m] ??= {})[route] ??= {})[name] ??= {});
      t[pack] = (t[pack] ?? 0) + n;
    }
  };
  const checks: Check[] = [];
  const long = findHeader(rows, { route: ROUTE_NAMES, pack: PACK_NAMES, period: ['Period', 'Year Month', 'Month'], cases: ['Cases', 'Total Invoiced Cases', 'Invoiced Cases', 'Sales', 'Sales Cases', 'Actual'] }, ['route', 'pack', 'period', 'cases']);
  let layout: 'wide' | 'long' = 'wide';
  if (long) {
    layout = 'long';
    checks.push(...shiftedCheck(long.row));
    segAt = segmentCol(rows[long.row] as unknown[]);
    for (const r of rows.slice(long.row + 1)) {
      if (!Array.isArray(r)) continue;
      segRow = r;
      const route = cellText(r[long.col.route!]);
      const name = cellText(r[long.col.pack!]);
      const m = parseMonth(r[long.col.period!]);
      const n = cellNumber(r[long.col.cases!]);
      if (!route || !name || !m || n === null) continue;
      const code = resolvePack(idx, name, unknown);
      if (code) add(m, route, code, n);
      else skipped[m] = (skipped[m] ?? 0) + n;
    }
  } else {
    const h = findHeader(rows, { route: ROUTE_NAMES, pack: PACK_NAMES }, ['route', 'pack']);
    if (!h) return { data, layout, checks: [{ level: 'error', text: 'Columns "Route Code" and "Sales Target Category" were not found.' }] };
    checks.push(...shiftedCheck(h.row));
    const monthCols: [number, Month][] = [];
    (rows[h.row] ?? []).forEach((c, i) => {
      if (i === h.col.route || i === h.col.pack) return;
      const m = parseMonth(c);
      if (m) monthCols.push([i, m]);
    });
    if (monthCols.length === 0) return { data, layout, checks: [...checks, { level: 'error', text: 'No month columns were found next to the pack column.' }] };
    segAt = segmentCol(rows[h.row] as unknown[]);
    for (const r of rows.slice(h.row + 1)) {
      if (!Array.isArray(r)) continue;
      segRow = r;
      const route = cellText(r[h.col.route!]);
      const name = cellText(r[h.col.pack!]);
      if (!route || !name || isSubtotal(route) || isSubtotal(name)) continue;
      const code = resolvePack(idx, name, unknown);
      if (!code) {
        for (const [i, m] of monthCols) { const n = cellNumber(r[i]); if (n !== null) skipped[m] = (skipped[m] ?? 0) + n; }
        continue;
      }
      for (const [i, m] of monthCols) {
        const n = cellNumber(r[i]);
        if (n !== null) add(m, route, code, n);
      }
    }
  }
  checks.push(...unknownPacksCheck(unknown).map((c) => {
    const lost = Object.entries(skipped).filter(([, n]) => n !== 0).sort(([a], [b]) => a.localeCompare(b));
    return lost.length ? { ...c, text: `${c.text}. Cases left out: ${lost.map(([m, n]) => `${m} ${Math.round(n).toLocaleString('en-US')}`).join(', ')}` } : c;
  }));
  if (knownRoutes) {
    const routes = new Set(Object.values(data).flatMap((g) => Object.keys(g)));
    const notMapped = [...routes].filter((r) => !knownRoutes.has(r));
    if (notMapped.length) checks.push({ level: 'warning', text: `${notMapped.length} route(s) are not in the hierarchy: ${notMapped.slice(0, 10).join(', ')}` });
  }
  const months = Object.keys(data).sort();
  checks.push({ level: 'info', text: `${layout === 'wide' ? 'Wide' : 'Long'} layout: ${months.length} month(s) (${months[0] ?? '-'} to ${months[months.length - 1] ?? '-'}).` });
  if (segAt !== null) {
    const names = [...new Set(Object.values(seg).flatMap((rs) => Object.values(rs).flatMap((g) => Object.keys(g))))].sort();
    checks.push({ level: 'info', text: `Customer segments: ${names.join(', ')}.` });
    return { data, checks, layout, seg };
  }
  return { data, checks, layout };
}

// ---------- step 6: previous targets (and the monthly target by route file) ----------

export type PrevTargets = {
  data: RouteMonthData;
  extra: Record<Month, Record<string, { salesmanId: string | null; deliverySystem: string | null }>>;
  checks: Check[];
};

/** Period, Delivery System, Route Code (KA: KAE / KAM), Salesman ID, Sales Target Category, Cases. */
export function parsePrevTargets(rows: unknown[][], idx: PackIndex): PrevTargets {
  const h = findHeader(rows, {
    period: ['Period', 'Year Month', 'Month'], ds: ['Delivery System', 'DS'], route: ROUTE_NAMES, salesman: ['Salesman ID', 'Salesman', 'Salesman Code'],
    pack: PACK_NAMES, cases: ['Cases', 'MD Target Cases', 'Target Cases', 'Target'],
  }, ['period', 'route', 'pack', 'cases']);
  const data: RouteMonthData = {};
  const extra: PrevTargets['extra'] = {};
  if (!h) return { data, extra, checks: [{ level: 'error', text: 'Columns Period, Route Code, Sales Target Category and Cases were not found.' }] };
  const unknown = new Set<string>();
  let blankSalesman = 0;
  for (const r of rows.slice(h.row + 1)) {
    if (!Array.isArray(r)) continue;
    const m = parseMonth(r[h.col.period!]);
    const route = cellText(r[h.col.route!]);
    const name = cellText(r[h.col.pack!]);
    const n = cellNumber(r[h.col.cases!]);
    if (!m || !route || !name || n === null) continue;
    const code = resolvePack(idx, name, unknown);
    if (!code) continue;
    const g = ((data[m] ??= {})[route] ??= {});
    g[code] = (g[code] ?? 0) + n;
    const salesman = h.col.salesman !== undefined ? cellText(r[h.col.salesman]) || null : null;
    const ds = h.col.ds !== undefined ? cellText(r[h.col.ds]) || null : null;
    const e = ((extra[m] ??= {})[route] ??= { salesmanId: null, deliverySystem: null });
    if (salesman && !e.salesmanId) e.salesmanId = salesman;
    if (ds && !e.deliverySystem) e.deliverySystem = ds;
  }
  for (const m of Object.keys(extra)) for (const e of Object.values(extra[m]!)) if (!e.salesmanId) blankSalesman++;
  const checks: Check[] = [...shiftedCheck(h.row), ...unknownPacksCheck(unknown)];
  if (blankSalesman) checks.push({ level: 'warning', text: `${blankSalesman} route-month(s) have no Salesman ID.` });
  checks.push({ level: 'info', text: `${Object.keys(data).length} month(s) of previous targets read.` });
  return { data, extra, checks };
}

import { kamKey, type KamTtMonth } from '../../shared/calc/kaTt';
export type { KamTtMonth } from '../../shared/calc/kaTt';

/** Year Month, KAM ID, KAM Name, Sales Target Category, Cases: the TT department's sales for each KAM. */
export function parseKamTtSales(rows: unknown[][], idx: PackIndex): { byMonth: Record<Month, KamTtMonth>; checks: Check[] } {
  const h = findHeader(rows, {
    period: ['Year Month', 'Period', 'Month'], kamId: ['KAM ID', 'KAM Code'], kamName: ['KAM Name', 'KAM'],
    pack: PACK_NAMES, cases: ['Cases', 'Total Invoiced Cases', 'Sales Cases', 'Sales', 'TT Sales'],
  }, ['period', 'pack', 'cases']);
  const byMonth: Record<Month, KamTtMonth> = {};
  if (!h || (h.col.kamId === undefined && h.col.kamName === undefined)) return { byMonth, checks: [{ level: 'error', text: 'Columns Year Month, KAM ID or KAM Name, Sales Target Category and Cases were not found.' }] };
  const unknown = new Set<string>();
  let noKam = 0;
  for (const r of rows.slice(h.row + 1)) {
    if (!Array.isArray(r)) continue;
    const m = parseMonth(r[h.col.period!]);
    const name = cellText(r[h.col.pack!]);
    const n = cellNumber(r[h.col.cases!]);
    if (!m || !name || n === null) continue;
    const id = h.col.kamId !== undefined ? cellText(r[h.col.kamId]) || null : null;
    const kam = h.col.kamName !== undefined ? cellText(r[h.col.kamName]) : '';
    if (!id && !kam) { noKam++; continue; }
    const code = resolvePack(idx, name, unknown);
    if (!code) continue;
    const k = kamKey(id, kam);
    const e = ((byMonth[m] ??= { byKam: {} }).byKam[k] ??= { id, name: kam, packs: {} });
    if (!e.name && kam) e.name = kam;
    e.packs[code] = (e.packs[code] ?? 0) + n;
  }
  const checks: Check[] = [...shiftedCheck(h.row), ...unknownPacksCheck(unknown)];
  if (noKam) checks.push({ level: 'warning', text: `${noKam} row(s) have no KAM ID or name and were skipped.` });
  const kams = new Set(Object.values(byMonth).flatMap((x) => Object.keys(x.byKam)));
  checks.push({ level: 'info', text: `${Object.keys(byMonth).length} month(s), ${kams.size} KAM(s) of TT sales read.` });
  return { byMonth, checks };
}

// ---------- templates ("Download template") ----------

export const TEMPLATES: Record<string, { file: string; columns: string[]; sample: (string | number)[][] }> = {
  new_target_pack: { file: 'new_target_by_pack.xlsx', columns: ['Period', 'Sales Target Category', 'Cases'], sample: [['202610', 'CSD_CANS150', 1000]] },
  new_target_dept: { file: 'new_target_by_pack_and_department.xlsx', columns: ['Pack', 'TT DMM', 'TT Outer', 'Total TT', 'MT', 'MT SSV', 'MT Bulk', 'Total MT', 'HoReCa', 'WS', 'ABC'], sample: [['CSD_CANS150', 300, 200, 500, 150, 50, 20, 220, 100, 180, 1000]] },
  aop: { file: 'aop_full_year.xlsx', columns: ['Period', 'Sales Target Category', 'AOP Cases', 'NR/Case'], sample: [['202610', 'CSD_CANS150', 1200, 25.5]] },
  fy_target: { file: 'target_full_year.xlsx', columns: ['Period', 'Sales Target Category', 'Cases'], sample: [['202610', 'CSD_CANS150', 1100]] },
  sales: { file: 'sales_by_month.xlsx', columns: ['Route Code', 'Product Category', 'Sales Target Category', '2026-07', '2026-08', '2026-09'], sample: [['R001', 'CSD', 'CSD_CANS150', 30, 35, 32]] },
  prev_target: { file: 'previous_targets.xlsx', columns: ['Period', 'Delivery System', 'Route Code', 'Salesman ID', 'Sales Target Category', 'Cases'], sample: [['202609', 'TT DMM', 'R001', 'S100', 'CSD_CANS150', 33]] },
  dept_channel: { file: 'department_channel_targets.xlsx', columns: ['Pack', 'TT DMM', 'TT Outer', 'Total TT', 'MT', 'MT SSV', 'MT Bulk', 'Total MT', 'HoReCa', 'WS', 'ABC'], sample: [['CSD_CANS150', 300, 200, 500, 150, 50, 20, 220, 100, 180, 1000]] },
};

/**
 * AOP by pack and department (one sheet per channel, e.g. "TT Damm", "MT SSV";
 * rows: Pack; columns: the months of the year, then FY). The sheet named ABC /
 * Total is the check: channels must add up to it. Values are rounded to whole cases.
 */
/** The rows of a target file in its own order: packs, and the file's Total rows with the packs each one sums. */
export type { FileRow } from '../../shared/calc/packOrder';
import type { FileRow } from '../../shared/calc/packOrder';

/**
 * The file's layout from one sheet (the ABC / total sheet): packs in order and
 * each "Total …" row with the packs it adds up, found from the numbers (the
 * nearest packs above it whose months add up to the total).
 */
export function fileLayout(data: unknown[][], idx: PackIndex): FileRow[] {
  const hRow = data.findIndex((r) => Array.isArray(r) && r.some((x) => PACK_NAMES.some((n) => squash(n) === squash(x))));
  if (hRow < 0) return [];
  const header = data[hRow]!;
  const pCol = header.findIndex((x) => PACK_NAMES.some((n) => squash(n) === squash(x)));
  const nCols = header.map((x, i) => (i !== pCol && (parseMonth(x) || /fy|total|^\s*(cases|new target|target|abc)\s*$/i.test(String(x ?? ''))) ? i : -1)).filter((i) => i >= 0);
  const rows: { name: string; code: string | null; total: boolean; v: number[] }[] = [];
  for (const r of data.slice(hRow + 1)) {
    if (!Array.isArray(r)) continue;
    const name = cellText(r[pCol]);
    if (!name) continue;
    const total = isSubtotal(name);
    rows.push({ name, total, code: total ? null : idx.get(packKey(name)) ?? null, v: nCols.map((i) => cellNumber(r[i]) ?? 0) });
  }
  const out: FileRow[] = [];
  const seen = new Set<string>();
  rows.forEach((row, t) => {
    if (!row.total) {
      // A pack missing from the pack master keeps its name, so it shows once it is added.
      const id = row.code ?? row.name;
      if (!seen.has(id)) { seen.add(id); out.push({ p: id }); }
      return;
    }
    const sum = row.v.map(() => 0);
    const of: string[] = [];
    let ok = false;
    for (let k = t - 1; k >= 0; k--) {
      const x = rows[k]!;
      if (x.total) continue;
      x.v.forEach((n, i) => { sum[i] = (sum[i] ?? 0) + n; });
      const id = x.code ?? x.name;
      if (!of.includes(id)) of.unshift(id);
      if (sum.every((n, i) => Math.abs(n - row.v[i]!) <= 1)) { ok = true; break; }
    }
    if (ok && of.length) out.push({ t: row.name, of });
  });
  return out;
}

/** Whole cases per pack whose sum keeps the column's total (largest remainder). */
function roundKeepTotal(g: Record<string, number>): Record<string, number> {
  const keys = Object.keys(g);
  const want = Math.round(keys.reduce((s, k) => s + g[k]!, 0));
  const out: Record<string, number> = {};
  for (const k of keys) out[k] = Math.floor(g[k]!);
  let left = want - keys.reduce((s, k) => s + out[k]!, 0);
  for (const k of [...keys].sort((a, b) => (g[b]! - Math.floor(g[b]!)) - (g[a]! - Math.floor(g[a]!)))) {
    if (left <= 0) break;
    out[k]! += 1;
    left--;
  }
  for (const k of keys) if (out[k] === 0) delete out[k];
  return out;
}

export function parseAopByDept(sheets: { sheet: string; data: unknown[][] }[], channels: string[], idx: PackIndex): { byMonth: Record<Month, Record<string, Record<string, number>>>; layout: FileRow[]; checks: Check[] } {
  const checks: Check[] = [];
  const consonants = (s: string) => s.slice(0, 1) + s.slice(1).replace(/[aeiou]/g, '');
  const chanOf = (name: string): string | null => {
    const k = squash(name);
    return channels.find((c) => squash(c) === k) ?? channels.find((c) => consonants(squash(c)) === consonants(k)) ?? null;
  };
  const unknown = new Set<string>();
  const byMonth: Record<Month, Record<string, Record<string, number>>> = {};
  const totalSheet: Record<Month, Record<string, number>> = {};
  const skipped: string[] = [];
  const read = (data: unknown[][]): Record<Month, Record<string, number>> | null => {
    const hRow = data.findIndex((r) => Array.isArray(r) && r.some((x) => PACK_NAMES.some((n) => squash(n) === squash(x))));
    if (hRow < 0) return null;
    const header = data[hRow]!;
    const pCol = header.findIndex((x) => PACK_NAMES.some((n) => squash(n) === squash(x)));
    const mCols: [number, Month][] = [];
    header.forEach((x, i) => { const m = i === pCol || /fy|total/i.test(String(x ?? '')) ? null : parseMonth(x); if (m) mCols.push([i, m]); });
    const out: Record<Month, Record<string, number>> = {};
    for (const r of data.slice(hRow + 1)) {
      if (!Array.isArray(r)) continue;
      const name = cellText(r[pCol]);
      if (!name || isSubtotal(name)) continue;
      const code = resolvePack(idx, name, unknown);
      if (!code) continue;
      for (const [i, m] of mCols) {
        const n = cellNumber(r[i]);
        if (n === null || n === 0) continue;
        const g = (out[m] ??= {});
        g[code] = (g[code] ?? 0) + n;
      }
    }
    return out;
  };
  let layout: FileRow[] = [];
  for (const s of sheets) {
    if (/^(abc|total|all)$/i.test(s.sheet.trim())) {
      const t = read(s.data);
      if (t) Object.assign(totalSheet, t);
      layout = fileLayout(s.data, idx);
      continue;
    }
    const ch = chanOf(s.sheet);
    if (!ch) { skipped.push(s.sheet); continue; }
    const g = read(s.data);
    if (!g) { checks.push({ level: 'error', text: `Sheet ${s.sheet}: the Pack column and the month columns were not found.` }); continue; }
    for (const [m, packs] of Object.entries(g)) {
      const dst = ((byMonth[m] ??= {})[ch] ??= {});
      for (const [p, n] of Object.entries(packs)) dst[p] = (dst[p] ?? 0) + n;
    }
  }
  // Whole cases, keeping each channel's monthly total as in the file.
  for (const chs of Object.values(byMonth)) for (const [c, g] of Object.entries(chs)) chs[c] = roundKeepTotal(g);
  if (!layout.length && sheets[0]) layout = fileLayout(sheets[0].data, idx);
  if (skipped.length) checks.push({ level: 'warning', text: `Sheet(s) not matched to a channel and not read: ${skipped.join(', ')}. Channels: ${channels.join(', ')}.` });
  const missing = channels.filter((c) => !Object.values(byMonth).some((x) => x[c]));
  if (missing.length) checks.push({ level: 'warning', text: `No sheet for channel(s): ${missing.join(', ')} (they get 0).` });
  // Check against the ABC / Total sheet.
  let off = 0;
  for (const [m, t] of Object.entries(totalSheet)) {
    for (const [p, n] of Object.entries(t)) {
      const sum = Object.values(byMonth[m] ?? {}).reduce((s2, g) => s2 + (g[p] ?? 0), 0);
      if (Math.abs(sum - n) > Math.max(2, Object.keys(byMonth[m] ?? {}).length)) off++;
    }
  }
  if (Object.keys(totalSheet).length) checks.push(off ? { level: 'warning', text: `${off} pack-month(s) where the channels do not add up to the ABC sheet.` } : { level: 'info', text: 'The channels add up to the ABC sheet.' });
  checks.push(...unknownPacksCheck(unknown));
  const months = Object.keys(byMonth).sort();
  if (!months.length) checks.push({ level: 'error', text: 'No month was read.' });
  else checks.push({ level: 'info', text: `${months.length} month(s) read (${months[0]} to ${months[months.length - 1]}), ${Object.keys(Object.assign({}, ...Object.values(byMonth))).length} channel(s).` });
  return { byMonth, layout, checks };
}

/**
 * The people's IDs in a sales file: HOD / Manager / Supervisor / KAM name with
 * the ID column next to it, and the KAE IDs of a Key Account file.
 */
export function parsePeopleIds(rows: unknown[][]): { people: { name: string; id: string }[]; kae: string[] } {
  const pairs: [string, string][] = [['HOD Name', 'HOD ID'], ['Manager Name', 'Manager ID'], ['Supervisor Name', 'Supervisor ID'], ['KAM Name', 'KAM ID']];
  const spec: Record<string, string[]> = { kae: ['KAE ID'] };
  pairs.forEach(([n, i], k) => { spec[`n${k}`] = [n]; spec[`i${k}`] = [i]; });
  let h: ReturnType<typeof findHeader> = null;
  for (let k = 0; k < pairs.length && !h; k++) h = findHeader(rows, spec, [`n${k}`, `i${k}`]);
  if (!h) h = findHeader(rows, spec, ['kae']);
  if (!h) return { people: [], kae: [] };
  const people = new Map<string, { name: string; id: string }>();
  const kae = new Set<string>();
  const idText = (v: unknown) => (typeof v === 'number' ? String(Math.round(v)) : cellText(v));
  for (const r of rows.slice(h.row + 1)) {
    if (!Array.isArray(r)) continue;
    pairs.forEach((_p, k) => {
      const nc = h!.col[`n${k}`];
      const ic = h!.col[`i${k}`];
      if (nc === undefined || ic === undefined) return;
      const name = cellText(r[nc]);
      const id = idText(r[ic]);
      if (name && id && !isSubtotal(name)) people.set(`${name.toLowerCase()}\u0000${id}`, { name, id });
    });
    if (h.col.kae !== undefined) { const k = idText(r[h.col.kae]); if (k) kae.add(k); }
  }
  return { people: [...people.values()], kae: [...kae] };
}

// ---------- target by route / KAE uploaded by the admin (MTFL and MDD files) ----------

export type RouteTargetFile = {
  /** Route (or KAE) code -> pack -> cases, every row of the target month (0s kept). */
  byLeaf: Record<string, Record<string, number>>;
  /** Route code -> salesman ID (MTFL only). */
  salesmen: Record<string, string>;
  /** Route code -> delivery system as written in the file. */
  deliverySystems: Record<string, string>;
  /** Delivery system -> Format (Small, Large, Non-Retail, Wholesale). */
  formats: Record<string, string>;
  checks: Check[];
};

/**
 * The admin's own target file: MTFL (Period, Delivery System, Route Code,
 * Salesman ID, Sales Target Category, Cases, Amount, Format) for Operation, or
 * MDD (Period, Delivery System, KAE / KAM, Sales Target Category, Cases,
 * Amount, Format) for Key Accounts. Rows of other months are ignored.
 */
export function parseRouteTarget(rows: unknown[][], target: Month, idx: PackIndex): RouteTargetFile {
  const h = findHeader(rows, {
    period: ['Period', 'Month'], ds: ['Delivery System'], leaf: ['Route Code', 'KAE / KAM', 'KAE / KAM ID', 'KAE ID', 'KAE', 'Route', 'KAM ID'],
    salesman: ['Salesman ID', 'Salesman'], pack: PACK_NAMES, cases: ['Cases'], format: ['Format'],
  }, ['leaf', 'pack', 'cases']);
  const out: RouteTargetFile = { byLeaf: {}, salesmen: {}, deliverySystems: {}, formats: {}, checks: [] };
  if (!h) return { ...out, checks: [{ level: 'error', text: 'Columns "Route Code" (or "KAE / KAM"), "Sales Target Category" and "Cases" were not found.' }] };
  const unknown = new Map<string, number>();
  let other = 0;
  let bad = 0;
  for (const r of rows.slice(h.row + 1)) {
    if (!Array.isArray(r)) continue;
    const leaf = cellText(r[h.col.leaf!]);
    const name = cellText(r[h.col.pack!]);
    if (!leaf || !name || isSubtotal(leaf) || isSubtotal(name)) continue;
    if (h.col.period !== undefined) {
      const m = parseMonth(r[h.col.period]);
      if (m && m !== target) { other++; continue; }
    }
    const raw = r[h.col.cases!];
    const n = raw === null || raw === undefined || raw === '' ? 0 : cellNumber(raw);
    if (n === null || n < 0) { bad++; continue; }
    const code = idx.get(packKey(name));
    if (!code) { unknown.set(name, (unknown.get(name) ?? 0) + n); continue; }
    const g = (out.byLeaf[leaf] ??= {});
    g[code] = (g[code] ?? 0) + Math.round(n);
    const ds = h.col.ds !== undefined ? cellText(r[h.col.ds]) : '';
    if (ds) out.deliverySystems[leaf] = ds;
    const sm = h.col.salesman !== undefined ? cellText(r[h.col.salesman]) : '';
    if (sm) out.salesmen[leaf] = sm;
    const f = h.col.format !== undefined ? cellText(r[h.col.format]) : '';
    if (ds && f) out.formats[ds] = f;
  }
  out.checks.push(...shiftedCheck(h.row), ...unknownTargetPacks(unknown));
  if (other) out.checks.push({ level: 'info', text: `${other} row(s) of other months were ignored (only ${target} is used).` });
  if (bad) out.checks.push({ level: 'warning', text: `${bad} row(s) have Cases that are not a number of 0 or more and were skipped.` });
  if (Object.keys(out.byLeaf).length === 0) out.checks.push({ level: 'error', text: `No target found for ${target}.` });
  return out;
}

/**
 * The 8oz rates file (Cycle setup › 8oz rates): a pack column (Sales Target Category / Pack), the cases and the
 * 8oz cases. Each pack's rate = its 8oz ÷ its cases (rows of one pack, e.g. several years, are added first).
 */
export function parseOz8(rows: unknown[][], idx: PackIndex): { rates: Record<string, number>; unknown: string[]; error: string | null } {
  const hi = rows.findIndex((r) => r.some((c) => /8\s*oz/i.test(cellText(c))) && r.some((c) => /case/i.test(cellText(c)) && !/8\s*oz/i.test(cellText(c))));
  if (hi < 0) return { rates: {}, unknown: [], error: 'No header row with a cases column and an 8oz column.' };
  const h = rows[hi]!.map(cellText);
  const oz = h.findIndex((c) => /8\s*oz/i.test(c));
  const cs = h.findIndex((c) => /case/i.test(c) && !/8\s*oz/i.test(c));
  let pk = h.findIndex((c) => /sales\s*target\s*category|^pack/i.test(c));
  if (pk < 0) pk = h.findIndex((c) => /category|pack/i.test(c));
  if (pk < 0) return { rates: {}, unknown: [], error: 'No pack column (Sales Target Category or Pack).' };
  const sum = new Map<string, [number, number]>();
  const unknown = new Set<string>();
  for (const r of rows.slice(hi + 1)) {
    const name = cellText(r[pk]);
    const c = Number(r[cs]); const o = Number(r[oz]);
    if (!name || !Number.isFinite(c) || !Number.isFinite(o)) continue;
    const code = idx.get(packKey(name));
    if (!code) { unknown.add(name); continue; }
    const t = sum.get(code) ?? [0, 0];
    sum.set(code, [t[0] + c, t[1] + o]);
  }
  const rates: Record<string, number> = {};
  for (const [p, [c, o]] of sum) if (c > 0 && o > 0) rates[p] = o / c;
  return { rates, unknown: [...unknown], error: Object.keys(rates).length ? null : 'No pack with cases and 8oz found.' };
}
