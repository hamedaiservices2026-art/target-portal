// Reports for a Head, Manager or Supervisor: the same dashboard as Admin and the CD, limited to the
// user's own team (the nodes they manage or act for, and everyone under them). The target of a route
// is the one of the month (as distributed so far), else the one Admin sent (calc).
import type { SessionUser, Workspace } from '../auth';
import { all, one } from '../db';
import { readOrg, type OrgDto } from './cycleData';
import { bad } from './masters';

type Grid = Record<string, number>;
export type TeamReportDto = {
  org: OrgDto;
  /** Department -> the team's total target per pack. */
  dept: Record<string, Grid>;
  /** Department -> route -> target per pack. */
  routes: Record<string, Record<string, Grid>>;
  /** The level of the user's top node: 0 Head, 1 Manager, 2+ Supervisor; null when there is no team. */
  top: number | null;
  months: string[];
};

const parse = (s: string | null | undefined): Grid => { try { return s ? JSON.parse(s) as Grid : {}; } catch { return {}; } };

async function scope(db: D1Database, user: SessionUser, ws: Workspace): Promise<{ org: OrgDto; mine: Set<number>; top: number | null }> {
  const org = await readOrg(db, ws);
  const acting = new Set([user.id, ...(user.actFor ?? [])]);
  const byId = new Map(org.nodes.map((n) => [n.id, n]));
  const depth = (id: number) => { let d = 0; for (let q = byId.get(id)?.parentId ?? null; q !== null; q = byId.get(q)?.parentId ?? null) d++; return d; };
  const kids = new Map<number, number[]>();
  for (const n of org.nodes) if (n.parentId !== null) { if (!kids.has(n.parentId)) kids.set(n.parentId, []); kids.get(n.parentId)!.push(n.id); }
  const roots = org.nodes.filter((n) => n.managerUserId !== null && acting.has(n.managerUserId));
  const mine = new Set<number>();
  const walk = (id: number) => { if (mine.has(id)) return; mine.add(id); for (const k of kids.get(id) ?? []) walk(k); };
  for (const r of roots) walk(r.id);
  // Their nodes and everyone under them, with the nodes above (names only) so each level is known.
  const keep = new Set(mine);
  for (const id of mine) for (let q = byId.get(id)?.parentId ?? null; q !== null; q = byId.get(q)?.parentId ?? null) keep.add(q);
  const leaves = org.leaves.filter((l) => mine.has(l.nodeId));
  const deptIds = new Set(leaves.map((l) => l.deptId));
  return {
    org: { depts: org.depts.filter((d) => deptIds.has(d.id)), nodes: org.nodes.filter((n) => keep.has(n.id)), leaves, packs: org.packs },
    mine,
    top: roots.length ? Math.min(...roots.map((r) => depth(r.id))) : null,
  };
}

export async function teamReport(db: D1Database, user: SessionUser, ws: Workspace, period: string): Promise<TeamReportDto> {
  if (!/^\d{4}-\d{2}$/.test(period)) throw bad('period must be YYYY-MM');
  const { org, top } = await scope(db, user, ws);
  const routes: Record<string, Record<string, Grid>> = {};
  const dept: Record<string, Grid> = {};
  const months = (await all<{ month: string }>(db, `SELECT DISTINCT month FROM data_routes WHERE ws = ? AND kind = 'sales' ORDER BY month`, ws)).map((r) => r.month);
  if (!org.leaves.length) return { org, dept, routes, top, months };
  const m = await one<{ id: number }>(db, `SELECT id FROM months WHERE period = ?`, period);
  const live = new Map<number, Grid>();
  if (m) for (const r of await all<{ leaf_id: number; values_json: string }>(db, `SELECT leaf_id, values_json FROM month_leaves WHERE month_id = ?`, m.id)) live.set(r.leaf_id, parse(r.values_json));
  const calc = parse((await one<{ j: string | null }>(db, `SELECT calc_json AS j FROM cycles WHERE ws = ? AND period = ?`, ws, period))?.j) as unknown as Record<string, Record<string, Grid>>;
  for (const l of org.leaves) {
    const g = live.get(l.id) ?? calc[String(l.deptId)]?.[l.routeCode];
    if (!g) continue;
    const d = String(l.deptId);
    (routes[d] ??= {})[l.routeCode] = g;
    const t = (dept[d] ??= {});
    for (const [p, v] of Object.entries(g)) t[p] = (t[p] ?? 0) + v;
  }
  return { org, dept, routes, top, months };
}

/** Route sales of the months asked, for the user's own routes only. */
export async function teamSales(db: D1Database, user: SessionUser, ws: Workspace, monthsRaw: string | undefined): Promise<Record<string, Record<string, Grid>>> {
  const months = (monthsRaw ?? '').split(',').filter((x) => /^\d{4}-\d{2}$/.test(x)).slice(0, 24);
  const { org } = await scope(db, user, ws);
  const mineRoutes = new Set(org.leaves.map((l) => l.routeCode));
  const out: Record<string, Record<string, Grid>> = {};
  if (!months.length || !mineRoutes.size) return out;
  for (const r of await all<{ month: string; route_code: string; values_json: string }>(db,
    `SELECT month, route_code, values_json FROM data_routes WHERE ws = ? AND kind = 'sales' AND month IN (SELECT value FROM json_each(?))`, ws, JSON.stringify(months))) {
    if (!mineRoutes.has(r.route_code)) continue;
    (out[r.month] ??= {})[r.route_code] = parse(r.values_json);
  }
  return out;
}
