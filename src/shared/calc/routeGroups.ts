// Commission groups (Admin › Route targets › Final target by group): each route belongs, for each group type
// (City, CIM, Tellsell, Managers…), to at most one group; a route can leave some packs out of a group (Tellsell
// without Sting Energy). The final route targets add up per group and pack, as the commission file's Total sheet.
import { packKey } from './packs';

export type RouteGroups = {
  /** The group types, in column order. */
  types: string[];
  /** route -> type -> group (no entry = no group of that type). */
  routes: Record<string, Record<string, string>>;
  /** route -> type -> packs the route leaves out of that group. */
  exclude?: Record<string, Record<string, string[]>>;
  /** route -> its Format in the commission file (Large, Small, Non-Retail, Wholesale). */
  format?: Record<string, string>;
  /** route -> its Delivery System in the commission file (else the target's). */
  ds?: Record<string, string>;
  /** header -> its groups, kept even with no routes yet (the headers list). */
  lists?: Record<string, string[]>;
  /** The name of the uploaded route sheet (the download's detail sheet takes it). */
  sheet?: string;
};

export const emptyGroups = (): RouteGroups => ({ types: [], routes: {}, exclude: {}, format: {}, ds: {}, lists: {} });

const text = (c: unknown): string => (c === null || c === undefined ? '' : String(c).trim());
/** Columns of the commission file that are not group types. */
const NOT_TYPE = /^(delivery\s*system|route(\s*code)?|kae|sales\s*target\s*category|pack|cases|sumcases|amount|8\s*oz|format|salesman.*|period.*|creation\s*date.*|category|sub\s*category|column\s*\d*)$/i;

/**
 * The mapping from a sheet like the commission file: a Route Code column and one column per group type (the
 * other known columns are left out). One row per route, or one per route and pack (then a route with no group
 * of a type for some packs leaves those packs out of that group).
 */
export function parseGroupsSheet(rows: unknown[][]): { groups: RouteGroups; error: string | null } {
  const hi = rows.findIndex((r) => r.some((c) => /^route(\s*code)?$|^kae$/i.test(text(c))));
  if (hi < 0) return { groups: emptyGroups(), error: 'No header row with a Route Code column.' };
  const h = rows[hi]!.map(text);
  const rc = h.findIndex((c) => /^route(\s*code)?$|^kae$/i.test(c));
  const pk = h.findIndex((c) => /^(sales\s*target\s*category|pack)$/i.test(c));
  const fm = h.findIndex((c) => /^format$/i.test(c));
  const dc = h.findIndex((c) => /^delivery\s*system$/i.test(c));
  const format: Record<string, string> = {};
  const dsOf: Record<string, string> = {};
  const typeCols = h.map((c, i) => [c, i] as const).filter(([c, i]) => c && i !== rc && i !== pk && !NOT_TYPE.test(c));
  if (!typeCols.length) return { groups: emptyGroups(), error: 'No group columns next to the Route Code.' };
  // route -> type -> group -> packs (or '*' when the sheet has no pack column).
  const seen = new Map<string, Map<string, Map<string, Set<string>>>>();
  const packsOf = new Map<string, Set<string>>();
  for (const r of rows.slice(hi + 1)) {
    const route = text(r[rc]);
    if (!route) continue;
    const pack = pk >= 0 ? text(r[pk]) : '*';
    if (fm >= 0 && text(r[fm]) && !format[route]) format[route] = text(r[fm]);
    if (dc >= 0 && text(r[dc]) && !dsOf[route]) dsOf[route] = text(r[dc]);
    if (!packsOf.has(route)) packsOf.set(route, new Set());
    packsOf.get(route)!.add(pack);
    const byType = seen.get(route) ?? new Map<string, Map<string, Set<string>>>();
    seen.set(route, byType);
    for (const [t, i] of typeCols) {
      const g = text(r[i]);
      if (!g) continue;
      const byGroup = byType.get(t) ?? new Map<string, Set<string>>();
      byType.set(t, byGroup);
      const s = byGroup.get(g) ?? new Set<string>();
      byGroup.set(g, s);
      s.add(pack);
    }
  }
  const out: RouteGroups = { types: typeCols.map(([t]) => t), routes: {}, exclude: {}, format, ds: dsOf };
  for (const [route, byType] of seen) {
    const all = packsOf.get(route)!;
    out.routes[route] = {};
    for (const [t, byGroup] of byType) {
      // The group of most packs; the route's other packs are left out of it.
      const [g, ps] = [...byGroup].sort((a, b) => b[1].size - a[1].size)[0]!;
      out.routes[route]![t] = g;
      if (pk >= 0) {
        const left = [...all].filter((p) => !ps.has(p) && p !== '*').sort();
        if (left.length) ((out.exclude![route] ??= {})[t] = left);
      }
    }
  }
  return { groups: out, error: Object.keys(out.routes).length ? null : 'No routes found.' };
}

export type TargetRow = { route: string; ds: string; pack: string; cases: number };

/** The route's group of a type for a pack (null: none, or the pack is left out). */
export function groupOf(m: RouteGroups, route: string, type: string, pack: string): string | null {
  const g = m.routes[route]?.[type];
  if (!g) return null;
  const ex = m.exclude?.[route]?.[type];
  if (ex && ex.some((p) => packKey(p) === packKey(pack))) return null;
  return g;
}

/**
 * Each group's cases by pack (only groups and packs with cases), in the order of the types, then group, then
 * the packs' order given; and the checks: routes with a target and no group, routes of the mapping with no target.
 */
export function groupTotals(m: RouteGroups, rows: TargetRow[], packOrder: string[] = []): {
  total: { type: string; group: string; pack: string; cases: number }[];
  noGroup: string[]; noTarget: string[];
} {
  const sums = new Map<string, Map<string, { type: string; packs: Map<string, number> }>>();
  const targetRoutes = new Set<string>();
  for (const r of rows) {
    if (!r.cases) continue;
    targetRoutes.add(r.route);
    for (const t of m.types) {
      const g = groupOf(m, r.route, t, r.pack);
      if (!g) continue;
      const byGroup = sums.get(t) ?? new Map();
      sums.set(t, byGroup);
      const e = byGroup.get(g) ?? { type: t, packs: new Map<string, number>() };
      byGroup.set(g, e);
      e.packs.set(r.pack, (e.packs.get(r.pack) ?? 0) + r.cases);
    }
  }
  const rank = new Map(packOrder.map((p, i) => [p, i]));
  const byPack = (a: string, b: string) => (rank.get(a) ?? 1e9) - (rank.get(b) ?? 1e9) || a.localeCompare(b);
  const total: { type: string; group: string; pack: string; cases: number }[] = [];
  for (const t of m.types) {
    for (const [g, e] of [...(sums.get(t) ?? new Map<string, { type: string; packs: Map<string, number> }>())].sort((a, b) => a[0].localeCompare(b[0]))) {
      for (const p of [...e.packs.keys()].sort(byPack)) {
        const n = e.packs.get(p)!;
        if (Math.round(n) !== 0) total.push({ type: t, group: g, pack: p, cases: n });
      }
    }
  }
  const mapped = new Set(Object.keys(m.routes).filter((r) => Object.values(m.routes[r] ?? {}).some(Boolean)));
  return {
    total,
    noGroup: [...targetRoutes].filter((r) => !mapped.has(r)).sort(),
    noTarget: [...mapped].filter((r) => !targetRoutes.has(r)).sort(),
  };
}

/** Every group of each header: its list first (in the list's order), then any other group in use. */
export function groupNames(m: RouteGroups): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const t of m.types) {
    const list = m.lists?.[t] ?? [];
    const used = [...new Set(Object.values(m.routes).map((x) => x[t]).filter((g): g is string => !!g))].filter((g) => !list.includes(g)).sort();
    out[t] = [...list, ...used];
  }
  return out;
}

/**
 * The headers list from a sheet laid out as the headers in one row and each header's groups under it (no Route
 * Code column): the first row with two or more cells, or the row with the most cells.
 */
export function parseHeadersSheet(rows: unknown[][]): { types: string[]; lists: Record<string, string[]> } | null {
  if (rows.some((r) => r.some((c) => /^route(\s*code)?$/i.test(text(c))))) return null;
  const hi = rows.findIndex((r) => r.filter((c) => text(c)).length >= 1);
  if (hi < 0) return null;
  const h = rows[hi]!.map(text);
  const types: string[] = [];
  const lists: Record<string, string[]> = {};
  h.forEach((t, i) => {
    if (!t || lists[t]) return;
    const gs: string[] = [];
    for (const r of rows.slice(hi + 1)) { const g = text(r[i]); if (g && !gs.includes(g)) gs.push(g); }
    types.push(t); lists[t] = gs;
  });
  return types.length && Object.values(lists).some((l) => l.length) ? { types, lists } : null;
}

/** The headers list from a workbook: the sheet with the most groups (a sheet with a Route Code is not one). */
export function parseHeadersBook(sheets: { sheet: string; data: unknown[][] }[]): { types: string[]; lists: Record<string, string[]> } | null {
  let best: { types: string[]; lists: Record<string, string[]> } | null = null;
  const size = (x: { lists: Record<string, string[]> }) => Object.values(x.lists).reduce((a, l) => a + l.length, 0);
  for (const s of sheets) { const r = parseHeadersSheet(s.data); if (r && (!best || size(r) > size(best))) best = r; }
  return best;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9\u0600-\u06ff]+/g, '');

/**
 * The mapping with the headers list applied: each column of the route file goes under the header of the same
 * name, else the header whose groups it uses most, else the header whose name holds it (Managers → Managers
 * Format). The headers come first, in the list's order; a column that matches no header stays as its own header.
 */
export function applyHeaders(m: RouteGroups, h: { types: string[]; lists: Record<string, string[]> }): RouteGroups {
  const x = structuredClone(m);
  const ren = new Map<string, string>();
  const taken = new Set<string>();
  const byName = (t: string) => h.types.find((y) => norm(y) === norm(t));
  const byGroups = (t: string) => {
    const used = new Set(Object.values(x.routes).map((o) => o[t]).filter(Boolean));
    let best = ''; let n = 0;
    for (const y of h.types) { const k = (h.lists[y] ?? []).filter((g) => used.has(g)).length; if (k > n && !taken.has(y)) { best = y; n = k; } }
    return best || undefined;
  };
  const byPart = (t: string) => h.types.find((y) => !taken.has(y) && norm(t) && (norm(y).includes(norm(t)) || norm(t).includes(norm(y))));
  for (const pass of [byName, byGroups, byPart]) {
    for (const t of x.types) { if (ren.has(t)) continue; const y = pass(t); if (y && !taken.has(y)) { ren.set(t, y); taken.add(y); } }
  }
  const move = <T>(o: Record<string, T>) => { for (const [a, b] of ren) if (a !== b && a in o) { o[b] = o[a]!; delete o[a]; } };
  for (const o of Object.values(x.routes)) move(o);
  for (const o of Object.values(x.exclude ?? {})) move(o);
  const rest = x.types.filter((t) => !ren.has(t) && Object.values(x.routes).some((o) => o[t]));
  x.types = [...h.types, ...rest];
  x.lists = { ...(x.lists ?? {}) };
  for (const t of h.types) x.lists[t] = [...(h.lists[t] ?? [])];
  return x;
}

/** A mapping cleaned for saving: known types only, no empty groups or routes, exclusions of groups that exist. */
export function cleanGroups(m: RouteGroups): RouteGroups {
  const types = [...new Set(m.types.map((t) => t.trim()).filter(Boolean))];
  const routes: Record<string, Record<string, string>> = {};
  const exclude: Record<string, Record<string, string[]>> = {};
  for (const [r0, byType] of Object.entries(m.routes)) {
    const r = r0.trim();
    if (!r) continue;
    const o: Record<string, string> = {};
    for (const t of types) { const g = (byType[t] ?? '').trim(); if (g) o[t] = g; }
    routes[r] = o;
    for (const t of Object.keys(o)) { const ex = m.exclude?.[r0]?.[t]; if (ex?.length) (exclude[r] ??= {})[t] = [...ex]; }
  }
  const format: Record<string, string> = {};
  for (const [r, f] of Object.entries(m.format ?? {})) if (routes[r.trim()] && f.trim()) format[r.trim()] = f.trim();
  const ds: Record<string, string> = {};
  for (const [r, f] of Object.entries(m.ds ?? {})) if (routes[r.trim()] && f.trim()) ds[r.trim()] = f.trim();
  const lists: Record<string, string[]> = {};
  for (const t of types) { const l = [...new Set((m.lists?.[t] ?? []).map((g) => g.trim()).filter(Boolean))]; if (l.length) lists[t] = l; }
  return { types, routes, exclude, format, ds, lists, ...(m.sheet ? { sheet: m.sheet } : {}) };
}

/**
 * The mapping from a workbook: the sheet with a Route Code column and the most routes and group columns (the
 * commission file holds other sheets, such as the Total of the groups).
 */
export function parseGroupsBook(sheets: { sheet: string; data: unknown[][] }[]): { groups: RouteGroups; sheet: string; error: string | null } {
  let best: { groups: RouteGroups; sheet: string; error: string | null } | null = null;
  let firstError: string | null = null;
  for (const s of sheets) {
    const r = parseGroupsSheet(s.data);
    if (r.error) { firstError ??= r.error; continue; }
    const score = Object.keys(r.groups.routes).length * 100 + r.groups.types.length;
    const bs = best ? Object.keys(best.groups.routes).length * 100 + best.groups.types.length : -1;
    if (score > bs) best = { ...r, groups: { ...r.groups, sheet: s.sheet }, sheet: s.sheet };
  }
  return best ?? { groups: emptyGroups(), sheet: '', error: firstError ?? 'No sheet with a Route Code column.' };
}

/** The mapping with a route renamed (its groups, packs left out, format and delivery system move with it). */
export function renameRoute(m: RouteGroups, from: string, to: string): RouteGroups {
  const x = structuredClone(m);
  if (!to || to === from || x.routes[to]) return x;
  for (const k of ['routes', 'exclude', 'format', 'ds'] as const) {
    const o = x[k] as Record<string, unknown> | undefined;
    if (o && from in o) { o[to] = o[from]; delete o[from]; }
  }
  return x;
}

/** The mapping without a route. */
export function deleteRoute(m: RouteGroups, route: string): RouteGroups {
  const x = structuredClone(m);
  for (const k of ['routes', 'exclude', 'format', 'ds'] as const) { const o = x[k] as Record<string, unknown> | undefined; if (o) delete o[route]; }
  return x;
}
