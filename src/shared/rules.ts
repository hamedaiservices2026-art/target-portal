/**
 * Redistribution rules (the 5% cap) and case-input parsing. Pure module:
 * shared by the browser and the Worker.
 *
 * A pack passes when
 *   sum(values) = total
 *   every |value_i - start_i| <= cap
 *   sum(max(0, value_i - start_i)) <= cap
 * where cap = floor(capPct * total / 100).
 */
import type { Grid, PackCode } from './types';
import { largestRemainder } from './rounding';

/** Cap in whole cases: floor(capPct * total / 100), guarded against float error. */
export function capFor(total: number, capPct: number): number {
  return Math.floor((capPct * 100 * total + 1e-6) / 10000);
}

/**
 * `invalid`: an input is not usable (total, a start or a value is not a finite
 * whole number >= 0, capPct is not a finite number >= 0, or starts/values differ
 * in length). It takes precedence over over/short and is never ok.
 */
export type PackStatus = 'ok' | 'over' | 'short' | 'person_over_cap' | 'moved_too_much' | 'invalid';

/**
 * Handover rules: rule 2 (one person's change <= their cap) and rule 3 (total
 * moved <= the level cap) can each be switched off; a named person may have
 * their own cap % (`personCapPct[i]`, undefined = the level cap).
 */
export interface RuleOptions {
  rule2?: boolean;
  rule3?: boolean;
  personCapPct?: readonly (number | undefined)[];
  /**
   * Rule 2 base: 'group' (default) = the threshold % of the pack total being
   * split; 'own' = the threshold % of each person's own starting value.
   */
  personBase?: 'group' | 'own';
  /**
   * Small-quantity exception: whatever the %, a person may always move up to this many cases of a pack,
   * and the team as many in total (the cap is the bigger of the two). 0 / undefined = off.
   */
  minCases?: number;
  /**
   * Key Account Head: the team's total of a pack may differ from the target received (over or short is
   * shown, not a failure). The other rules still apply.
   */
  freeTotal?: boolean;
}

export interface PackCheck {
  ok: boolean;
  status: PackStatus;
  total: number;
  sum: number;
  /** sum - total: positive when over, negative when short. */
  diff: number;
  /** sum of the increases over the starting values. Reported even when sum != total. */
  moved: number;
  cap: number;
  /** Per person: the most their value may move under rule 2. */
  caps: number[];
}

function isWholeCases(n: number): boolean {
  return Number.isFinite(n) && Number.isInteger(n) && n >= 0;
}

/** Numbers reported to the UI are always finite: anything not computable shows as 0. */
function finiteOrZero(n: number | undefined): number {
  return n !== undefined && Number.isFinite(n) ? n : 0;
}

/**
 * Never throws (the UI calls it while users type); unusable input yields
 * status 'invalid' with ok:false and finite numeric fields.
 */
export function checkPack(total: number, starts: number[], values: number[], capPct: number, opts: RuleOptions = {}): PackCheck {
  const valid =
    starts.length === values.length &&
    isWholeCases(total) &&
    starts.every(isWholeCases) &&
    values.every(isWholeCases) &&
    Number.isFinite(capPct) &&
    capPct >= 0;

  const safeTotal = finiteOrZero(total);
  const minCases = opts.minCases !== undefined && Number.isFinite(opts.minCases) && opts.minCases > 0 ? Math.floor(opts.minCases) : 0;
  const cap = Math.max(minCases, valid ? capFor(total, capPct) : finiteOrZero(Number.isFinite(capPct) && capPct >= 0 ? capFor(safeTotal, capPct) : 0));
  const rule2 = opts.rule2 ?? true;
  const rule3 = opts.rule3 ?? true;
  let sum = 0;
  let moved = 0;
  let personOver = false;
  const caps: number[] = [];
  const own = opts.personBase === 'own';
  for (let i = 0; i < values.length; i++) {
    const v = finiteOrZero(values[i]);
    const delta = v - finiteOrZero(starts[i]);
    sum += v;
    if (delta > 0) moved += delta;
    const pp = opts.personCapPct?.[i];
    const pct = pp !== undefined && Number.isFinite(pp) && pp >= 0 ? pp : Number.isFinite(capPct) && capPct >= 0 ? capPct : 0;
    const personCap = Math.max(minCases, own ? capFor(finiteOrZero(starts[i]), pct) : pp !== undefined && Number.isFinite(pp) && pp >= 0 ? capFor(safeTotal, pp) : cap);
    caps.push(personCap);
    if (Math.abs(delta) > personCap) personOver = true;
  }
  const diff = sum - safeTotal;
  const ruled: PackStatus = rule3 && moved > cap ? 'moved_too_much' : rule2 && personOver ? 'person_over_cap' : 'ok';
  const off: PackStatus | null = diff > 0 ? 'over' : diff < 0 ? 'short' : null;
  const status: PackStatus = !valid ? 'invalid' : opts.freeTotal ? (ruled !== 'ok' ? ruled : off ?? 'ok') : off ?? ruled;
  // Free total: over / short is shown but passes.
  const ok = status === 'ok' || (!!opts.freeTotal && (status === 'over' || status === 'short'));
  return { ok, status, total: safeTotal, sum, diff, moved, cap, caps };
}

export function checkAll(
  totals: Grid,
  starts: Grid[],
  values: Grid[],
  packs: PackCode[],
  capPct: number,
  opts: RuleOptions = {},
): { ok: boolean; byPack: Record<PackCode, PackCheck> } {
  const byPack: Record<PackCode, PackCheck> = {};
  let ok = true;
  for (const pack of packs) {
    const check = checkPack(
      totals[pack] ?? 0,
      starts.map((g) => g[pack] ?? 0),
      values.map((g) => g[pack] ?? 0),
      capPct,
      opts,
    );
    byPack[pack] = check;
    if (!check.ok) ok = false;
  }
  return { ok, byPack };
}

const ARABIC_INDIC_ZERO = 0x0660; // ٠-٩
const EXTENDED_ARABIC_INDIC_ZERO = 0x06f0; // ۰-۹

function toWesternDigits(s: string): string {
  return s.replace(/[٠-٩۰-۹]/g, (ch) => {
    const code = ch.charCodeAt(0);
    return String(code >= EXTENDED_ARABIC_INDIC_ZERO ? code - EXTENDED_ARABIC_INDIC_ZERO : code - ARABIC_INDIC_ZERO);
  });
}

/**
 * Parses a whole-case count typed or pasted by a user. Accepts Western,
 * Arabic-Indic and Persian digits, optional `,` thousands separators (groups
 * of three) and surrounding whitespace. Anything else (empty, decimals,
 * negatives, text) returns null.
 */
export function parseCaseInput(raw: string): number | null {
  // Bidi marks (LRM, RLM, ALM) often ride along with Arabic text; strip them, then trim whitespace.
  const s = toWesternDigits(raw.replace(/[‎‏؜]/g, '').trim());
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(s)) return null;
  const n = Number(s.replace(/,/g, ''));
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * The starting split each person is measured against (the moved cases and the threshold): in a category
 * with a total set on the category table, the person's starting cases resized to that total (whole cases,
 * largest remainder); elsewhere their starting cases. So a category total set on purpose is not counted as
 * cases moved; a shift of a pack between people, or a change of the pack mix, is. A person who started
 * with nothing in a category that has a total set is measured from what they have now.
 */
export function categoryBaseline(
  starts: Grid[], values: Grid[], packs: PackCode[], catOf: (p: PackCode) => string,
  typed: (person: number, category: string) => number | undefined = () => undefined,
): Grid[] {
  const byCat = new Map<string, PackCode[]>();
  for (const p of packs) { const c = catOf(p); byCat.set(c, [...(byCat.get(c) ?? []), p]); }
  const whole = (n: number | undefined) => { const v = Math.round(Number(n)); return Number.isFinite(v) && v > 0 ? v : 0; };
  return starts.map((st, i) => {
    const out: Grid = { ...st };
    const val = values[i] ?? {};
    for (const [c, list] of byCat) {
      const t = typed(i, c);
      if (t === undefined) continue;
      const s = list.reduce((a, p) => a + whole(st[p]), 0);
      const v = whole(t);
      if (s === v) continue;
      if (s === 0) { for (const p of list) out[p] = whole(val[p]); continue; }
      const per = largestRemainder(list.map((p) => ({ key: p, value: whole(st[p]) })), v);
      for (const p of list) out[p] = per[p] ?? 0;
    }
    return out;
  });
}

/**
 * The threshold on the category table: per category with totals set, each person's category total
 * (typed, else their packs) against their starting category total, with the same rules as a pack
 * (the category's target, its cap). Keyed by category.
 */
export function checkCategories(
  totals: Grid, starts: Grid[], values: Grid[], packs: PackCode[], catOf: (p: PackCode) => string,
  typed: (person: number, category: string) => number | undefined, capPct: number, opts: RuleOptions = {},
): { ok: boolean; byCat: Record<string, PackCheck> } {
  const cats = [...new Set(packs.map(catOf))].filter((c) => starts.some((_s, i) => typed(i, c) !== undefined));
  const sum = (g: Grid, c: string) => packs.filter((p) => catOf(p) === c).reduce((a, p) => a + (Number.isFinite(g[p]) ? g[p]! : 0), 0);
  const catTotals: Grid = Object.fromEntries(cats.map((c) => [c, sum(totals, c)]));
  const st = starts.map((g) => Object.fromEntries(cats.map((c) => [c, sum(g, c)])));
  const val = values.map((g, i) => Object.fromEntries(cats.map((c) => [c, typed(i, c) ?? sum(g, c)])));
  const r = checkAll(catTotals, st, val, cats, capPct, opts);
  return { ok: r.ok, byCat: r.byPack };
}
