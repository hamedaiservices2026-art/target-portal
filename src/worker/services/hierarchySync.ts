// The whole sales hierarchy from one file (Hierarchy.xlsx: Channel Head,
// Sales Manager, Sales Supervisor, Route Code). Each Channel Head is one
// department (the department's top node); managers go under it, supervisors
// under their manager and routes under their supervisor. The admin chooses
// what the file does (SyncMode): add new only, update and add, or start over.
//
// A preview (`apply: false`) returns the plan and every problem. Applying
// re-checks and refuses while any problem remains; the writes then go through
// the same services as the manual edits (createNode / updateNode /
// bulkMapLeaves), so audits and open-month updates behave the same.
import type { Workspace } from '../auth';
import { all, one } from '../db';
import { bulkMapLeaves, createNode, updateNode } from './hierarchy';
import { ApiError, bad, createDepartment, writeBatch, type Obj } from './masters';
import { auditStatement } from './audit';
import { conflict } from './distribution';
import type { TreeChangeResult } from './flow';

export const SYNC_MAX_ROWS = 20000;
const NAME_MAX = 200;

export type SyncRow = { head: string; manager: string; supervisor: string; route: string; ds: string | null; line: number; label?: string | null; dep?: string | null };
export type SyncProblem = { line: number | null; detail: string };
export type SyncHead = {
  head: string;
  deptId: number | null;
  /** How the department was found: the file, a name match, or not at all. */
  match: 'given' | 'root' | 'dept' | 'new' | 'none';
  managers: number;
  supervisors: number;
  routes: number;
  /** Routes of this department in the portal that the file does not list. */
  notInFile: number;
  newNodes: number;
  movedNodes: number;
  newRoutes: number;
  movedRoutes: number;
};
export type SyncPlan = {
  heads: SyncHead[]; problems: SyncProblem[]; rows: number;
  /** Start over: the workspace's Heads that are not in the file (deleted on apply); `sent`: the months whose target they already have. */
  removed?: { deptId: number; name: string; sent: string[] }[];
  /** Start over: how many people and routes are taken out because the file does not have them. */
  replacing?: { nodes: number; routes: number };
  /** Add new only: people and routes that the file puts somewhere else; they stay where they are. */
  stay?: number;
  /** Heads of the file whose target of a month is already sent and not final: new routes are not in it. */
  sent: { name: string; period: string }[];
};

/**
 * What the file does to what is already there:
 * - 'add': only new people and routes are added, nothing moves;
 * - 'update' (default): new ones are added, and existing ones move to where the file has them;
 * - 'replace' (start over): like update, and whatever is not in the file is taken out.
 */
export type SyncMode = 'add' | 'update' | 'replace';
const modeOf = (body: Obj): SyncMode => {
  if (body.replace === true || body.mode === 'replace') return 'replace';
  if (body.mode === undefined || body.mode === 'update') return 'update';
  if (body.mode === 'add') return 'add';
  throw bad('mode must be add, update or replace');
};
/** Start over: what goes, and where the people and routes that stay but lose their parent wait until the file places them. */
type Prune = { nodes: number[]; leaves: number[]; nodesUp: { id: number; to: number }[]; leavesUp: { id: number; to: number }[]; roots: { id: number; name: string }[] };

const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');

function parseRows(raw: unknown): { rows: SyncRow[]; problems: SyncProblem[] } {
  if (!Array.isArray(raw) || raw.length === 0) throw bad('rows must be a non-empty array');
  if (raw.length > SYNC_MAX_ROWS) throw bad(`rows must have at most ${SYNC_MAX_ROWS} entries`);
  const rows: SyncRow[] = [];
  const problems: SyncProblem[] = [];
  const seen = new Map<string, number>();
  raw.forEach((r: unknown, i: number) => {
    const line = i + 2;
    if (!r || typeof r !== 'object' || Array.isArray(r)) return void problems.push({ line, detail: 'row must be an object' });
    const o = r as Obj;
    const row: SyncRow = { head: str(o.head), manager: str(o.manager), supervisor: str(o.supervisor), route: str(o.route), ds: str(o.ds) || null, line, dep: str(o.dep).slice(0, 60) || null };
    const miss = (['head', 'route'] as const).filter((k) => !row[k]);
    if (miss.length) return void problems.push({ line, detail: `${miss.map((k) => (k === 'head' ? 'Channel Head' : 'Route Code')).join(' and ')} missing` });
    if ([row.head, row.manager, row.supervisor, row.route].some((x) => x.length > NAME_MAX)) return void problems.push({ line, detail: `names must be at most ${NAME_MAX} characters` });
    const first = seen.get(row.route);
    if (first !== undefined) return void problems.push({ line, detail: `route ${row.route} is also on line ${first}` });
    seen.set(row.route, line);
    rows.push(row);
  });
  return { rows, problems };
}

type NodeRow = { id: number; dept_id: number; parent_id: number | null; name: string };
type LeafRow = { id: number; dept_id: number; delivery_system: string; route_code: string; node_id: number };
type DeptRow = { id: number; code: string; name: string };

/** The node path of a row inside its department: [manager?, supervisor?] without repeats of the head. */
function pathOf(r: SyncRow): string[] {
  const out: string[] = [];
  for (const n of [r.manager, r.supervisor]) {
    if (!n) continue;
    if (norm(n) === norm(r.head) || out.some((x) => norm(x) === norm(n))) continue;
    out.push(n);
  }
  return out;
}

async function plan(db: D1Database, body: Obj): Promise<{ plan: SyncPlan; rows: SyncRow[]; deptOf: Map<string, number>; nodes: NodeRow[]; leaves: LeafRow[]; channels: Map<number, string>; prune: Prune | null }> {
  const mode = modeOf(body);
  const parsed = parseRows(body.rows);
  const problems = parsed.problems;
  // Key Account ends at the KAM: the KAE is the name on the route (KAE ID), not a person with a team.
  const rows = body.workspace === 'ka' ? parsed.rows.map((r) => ({ ...r, label: r.supervisor || null, supervisor: '' })) : parsed.rows;
  const given = (body.depts && typeof body.depts === 'object' && !Array.isArray(body.depts) ? body.depts : {}) as Obj;
  // One workspace at a time: an Operation file never matches Key Account departments, and the other way round.
  const ws = body.workspace === 'ka' ? 'ka' : 'ops';
  let [depts, nodes, leaves, chans, sentRows] = await Promise.all([
    all<DeptRow>(db, `SELECT id, code, name FROM departments WHERE workspace = ? ORDER BY id`, ws),
    all<NodeRow>(db, `SELECT n.id, n.dept_id, n.parent_id, n.name FROM nodes n JOIN departments d ON d.id = n.dept_id WHERE d.workspace = ?`, ws),
    all<LeafRow>(db, `SELECT l.id, l.dept_id, l.delivery_system, l.route_code, l.node_id FROM leaves l JOIN departments d ON d.id = l.dept_id WHERE d.workspace = ?`, ws),
    all<{ dept_id: number; channel: string }>(db, `SELECT dept_id, channel FROM dept_channels ORDER BY dept_id, sort, channel`),
    all<{ dept_id: number; period: string; state: string }>(db,
      `SELECT md.dept_id, m.period, md.state FROM month_depts md JOIN months m ON m.id = md.month_id JOIN departments d ON d.id = md.dept_id
       WHERE d.workspace = ? AND md.state IN ('running', 'complete') ORDER BY m.period`, ws),
  ]);
  const channels = new Map<number, string>();
  for (const c of chans) if (!channels.has(c.dept_id)) channels.set(c.dept_id, c.channel);
  const deptIds = new Set(depts.map((d) => d.id));
  const rootOf = new Map(nodes.filter((n) => n.parent_id === null).map((n) => [n.dept_id, n]));
  const replace = mode === 'replace';

  // Channel Head -> department.
  const heads = [...new Map(rows.map((r) => [norm(r.head), r.head])).values()];
  const deptOf = new Map<string, number>();
  const out: SyncHead[] = [];
  for (const head of heads) {
    let deptId: number | null = null;
    let match: SyncHead['match'] = 'none';
    const g = given[head];
    if (typeof g === 'number' && deptIds.has(g)) { deptId = g; match = 'given'; }
    else if (g === 'new') match = 'new';
    else if (g !== undefined && g !== null && g !== '') problems.push({ line: null, detail: `department ${String(g)} for ${head} does not exist` });
    if (deptId === null && match !== 'new') {
      const byRoot = [...rootOf.values()].find((n) => norm(n.name) === norm(head));
      if (byRoot) { deptId = byRoot.dept_id; match = 'root'; }
    }
    if (deptId === null && match !== 'new') {
      const byDept = depts.find((d) => norm(d.name) === norm(head) || norm(d.code) === norm(head));
      if (byDept) { deptId = byDept.id; match = 'dept'; }
    }
    if (deptId === null && match !== 'new') problems.push({ line: null, detail: `pick the department of ${head}` });
    else if (deptId !== null) deptOf.set(norm(head), deptId);
    out.push({ head, deptId, match, managers: 0, supervisors: 0, routes: 0, notInFile: 0, newNodes: 0, movedNodes: 0, newRoutes: 0, movedRoutes: 0 });
  }
  const twice = new Map<number, string[]>();
  for (const h of out) if (h.deptId !== null) twice.set(h.deptId, [...(twice.get(h.deptId) ?? []), h.head]);
  for (const [, hs] of twice) if (hs.length > 1) problems.push({ line: null, detail: `${hs.join(' and ')} point to the same department` });

  // Start over: the names and routes the file has keep their place in the portal (and their id, so accounts and a
  // target that is already sent stay linked to them); the rest is taken out first.
  const removed = replace ? depts.filter((d) => !out.some((h) => h.deptId === d.id))
    .map((d) => ({ deptId: d.id, name: d.name, sent: sentRows.filter((x) => x.dept_id === d.id).map((x) => x.period) })) : undefined;
  let prune: Prune | null = null;
  let replacing: SyncPlan['replacing'];
  if (replace) {
    const headOf = new Map(out.filter((h) => h.deptId !== null).map((h) => [h.deptId!, h.head]));
    const names = new Map<number, Set<string>>();
    const routes = new Map<string, { deptId: number; ds: string | null }>();
    for (const row of rows) {
      const deptId = deptOf.get(norm(row.head));
      if (deptId === undefined) continue;
      routes.set(row.route, { deptId, ds: row.ds });
      const set = names.get(deptId) ?? names.set(deptId, new Set()).get(deptId)!;
      for (const n of pathOf(row)) set.add(norm(n));
    }
    const taken = new Set<string>();
    const stays = new Set(nodes.filter((n) => {
      if (!headOf.has(n.dept_id)) return false;
      if (n.parent_id === null) return true;
      const key = `${n.dept_id}|${norm(n.name)}`;
      if (!names.get(n.dept_id)?.has(norm(n.name)) || taken.has(key)) return false;
      taken.add(key);
      return true;
    }).map((n) => n.id));
    const before = { nodes, leaves };
    const leafStays = (l: LeafRow) => {
      const w = routes.get(l.route_code);
      return w?.deptId === l.dept_id && (!w.ds || w.ds === l.delivery_system);
    };
    const topId = (deptId: number) => rootOf.get(deptId)!.id;
    nodes = nodes.filter((n) => stays.has(n.id)).map((n) => ({
      ...n,
      name: n.parent_id === null ? headOf.get(n.dept_id)! : n.name,
      parent_id: n.parent_id === null || stays.has(n.parent_id) ? n.parent_id : topId(n.dept_id),
    }));
    leaves = leaves.filter(leafStays).map((l) => ({ ...l, node_id: stays.has(l.node_id) ? l.node_id : topId(l.dept_id) }));
    const oldNode = new Map(before.nodes.map((n) => [n.id, n]));
    const oldLeaf = new Map(before.leaves.map((l) => [l.id, l]));
    const keptLeaves = new Set(leaves.map((l) => l.id));
    // The people and routes of the Heads that are deleted go with their Head.
    prune = {
      nodes: before.nodes.filter((n) => headOf.has(n.dept_id) && !stays.has(n.id)).map((n) => n.id),
      leaves: before.leaves.filter((l) => headOf.has(l.dept_id) && !keptLeaves.has(l.id)).map((l) => l.id),
      nodesUp: nodes.filter((n) => n.parent_id !== null && oldNode.get(n.id)!.parent_id !== n.parent_id).map((n) => ({ id: n.id, to: n.parent_id! })),
      leavesUp: leaves.filter((l) => oldLeaf.get(l.id)!.node_id !== l.node_id).map((l) => ({ id: l.id, to: l.node_id })),
      roots: nodes.filter((n) => n.parent_id === null && oldNode.get(n.id)!.name !== n.name).map((n) => ({ id: n.id, name: n.name })),
    };
    rootOf.clear();
    for (const n of nodes) if (n.parent_id === null) rootOf.set(n.dept_id, n);
    replacing = { nodes: before.nodes.length - nodes.length, routes: before.leaves.length - leaves.length };
  }
  let stay = 0;

  // Per department: the wanted parent of every node, then the routes.
  const leafByRoute = new Map(leaves.map((l) => [l.route_code, l]));
  for (const h of out) {
    if (h.deptId === null) {
      if (h.match !== 'new') continue;
      // A new department: everything in the file is new; routes already mapped elsewhere cannot move in.
      const mine = rows.filter((r) => norm(r.head) === norm(h.head));
      const names = new Set<string>();
      for (const r of mine) pathOf(r).forEach((n, i) => names.add(`${i}|${norm(n)}`));
      h.managers = [...names].filter((n) => n.startsWith('0|')).length;
      h.supervisors = names.size - h.managers;
      h.newNodes = 1 + names.size;
      h.routes = mine.length;
      for (const r of mine) {
        if (leafByRoute.has(r.route) && mode === 'add') stay++;
        else if (leafByRoute.has(r.route)) problems.push({ line: r.line, detail: `route ${r.route} belongs to another department; move or delete it there first` });
        else h.newRoutes++;
      }
      continue;
    }
    const mine = rows.filter((r) => norm(r.head) === norm(h.head));
    const existing = new Map(nodes.filter((n) => n.dept_id === h.deptId).map((n) => [norm(n.name), n]));
    const root = rootOf.get(h.deptId);
    if (root && norm(root.name) !== norm(h.head) && existing.has(norm(h.head))) {
      problems.push({ line: null, detail: `${h.head} is already a node below the top of its department; rename or move it first` });
    }
    if (!root) h.newNodes++;
    const parentOf = new Map<string, { parent: string; line: number }>(); // node -> wanted parent ('' = head)
    for (const r of mine) {
      const p = pathOf(r);
      p.forEach((n, i) => {
        const parent = i === 0 ? '' : norm(p[i - 1]!);
        const cur = parentOf.get(norm(n));
        if (cur && cur.parent !== parent) problems.push({ line: r.line, detail: `${n} is under two different parents (also on line ${cur.line})` });
        else if (!cur) parentOf.set(norm(n), { parent, line: r.line });
      });
    }
    h.managers = [...parentOf.values()].filter((v) => v.parent === '').length;
    h.supervisors = parentOf.size - h.managers;
    for (const [n, { parent }] of parentOf) {
      const ex = existing.get(n);
      if (!ex) { h.newNodes++; continue; }
      if (ex.parent_id === null) { problems.push({ line: null, detail: `${ex.name} is the top node of the department; it cannot also be a manager or supervisor` }); continue; }
      const wantParent = parent === '' ? root?.id : existing.get(parent)?.id;
      if (wantParent === undefined || ex.parent_id !== wantParent) { if (mode === 'add') stay++; else h.movedNodes++; }
    }
    const inFile = new Set<string>();
    for (const r of mine) {
      inFile.add(r.route);
      const l = leafByRoute.get(r.route);
      if (!l) { h.newRoutes++; continue; }
      if (l.dept_id !== h.deptId) {
        if (mode === 'add') { stay++; continue; }
        problems.push({ line: r.line, detail: `route ${r.route} belongs to another department; move or delete it there first` });
        continue;
      }
      const p = pathOf(r);
      const want = p.length ? existing.get(norm(p[p.length - 1]!))?.id : root?.id;
      if (want === undefined || l.node_id !== want) { if (mode === 'add') stay++; else h.movedRoutes++; }
    }
    h.routes = inFile.size;
    h.notInFile = leaves.filter((l) => l.dept_id === h.deptId && !inFile.has(l.route_code)).length;
  }
  const sent = out.flatMap((h) => sentRows.filter((x) => x.dept_id === h.deptId && x.state === 'running').map((x) => ({ name: h.head, period: x.period })));
  return {
    plan: { heads: out, problems, rows: rows.length, sent, ...(replace ? { removed, replacing } : {}), ...(mode === 'add' ? { stay } : {}) },
    rows, deptOf, nodes, leaves, channels, prune,
  };
}

export async function previewHierarchySync(db: D1Database, body: Obj): Promise<SyncPlan> {
  return (await plan(db, body)).plan;
}

export async function applyHierarchySync(
  db: D1Database, actorId: number, body: Obj,
): Promise<SyncPlan & { treeChange: TreeChangeResult | null }> {
  let p = await plan(db, body);
  if (p.plan.problems.length) {
    throw new ApiError(400, { error: 'invalid_request', detail: `${p.plan.problems.length} problem(s); nothing was saved: ${p.plan.problems.slice(0, 5).map((x) => x.detail).join('; ')}` });
  }
  const mode = modeOf(body);
  if (mode === 'replace') {
    // A Head that is not in the file is deleted with the months it has: only after a clear yes.
    const lost = (p.plan.removed ?? []).filter((x) => x.sent.length);
    if (lost.length && body.confirmLoss !== true) throw conflict(`these Heads are not in the file and already have a target: ${lost.map((x) => x.name).join(', ')}`);
    // Pin every matched Head to its department.
    const pinned = { ...((body.depts ?? {}) as Obj) };
    for (const h of p.plan.heads) if (h.deptId !== null) pinned[h.head] = h.deptId;
    for (const x of p.plan.removed ?? []) await deleteHead(db, actorId, x.deptId);
    await pruneTrees(db, actorId, body.workspace === 'ka' ? 'ka' : 'ops', p.prune!);
    // From here on it is an update: what is left is in the file.
    body = { ...body, depts: pinned, replace: false, mode: 'update' };
    p = await plan(db, body);
  }
  // New departments first (named after the Channel Head, with a free code), then plan again with their ids.
  const news = p.plan.heads.filter((h) => h.match === 'new');
  if (news.length) {
    const depts = { ...((body.depts ?? {}) as Obj) };
    const codes = new Set((await all<{ code: string }>(db, `SELECT code FROM departments`)).map((d) => d.code));
    for (const h of news) {
      const base = h.head.split(/\s+/).map((w) => w[0] ?? '').join('').toUpperCase().replace(/[^A-Z0-9]/g, '') || 'DEPT';
      let code = base;
      for (let i = 2; codes.has(code); i++) code = `${base}${i}`;
      codes.add(code);
      const made = await createDepartment(db, actorId, { code, name: h.head });
      // A Key Account file (MDM, KAM, KAE) makes Key Account departments.
      if (body.workspace === 'ka') await db.prepare(`UPDATE departments SET workspace = 'ka' WHERE id = ?`).bind(made.id).run();
      depts[h.head] = made.id;
    }
    body = { ...body, depts };
    p = await plan(db, body);
  }
  if (p.plan.problems.length) {
    throw new ApiError(400, { error: 'invalid_request', detail: `${p.plan.problems.length} problem(s); nothing was saved: ${p.plan.problems.slice(0, 5).map((x) => x.detail).join('; ')}` });
  }
  // The file's Dep column: Heads that share a department (SMALL FORMAT with four Heads) get it as their channel
  // group, so the CD screens show them side by side with a "Total SMALL FORMAT". A Head with no channel gets one,
  // named after the Head.
  for (const h of p.plan.heads) {
    const dep = p.rows.find((r) => norm(r.head) === norm(h.head) && r.dep)?.dep;
    if (!dep || !h.deptId) continue;
    const has = await one<{ n: number }>(db, `SELECT COUNT(*) AS n FROM dept_channels WHERE dept_id = ?`, h.deptId);
    if (has && has.n > 0) await db.prepare(`UPDATE dept_channels SET grp = ? WHERE dept_id = ?`).bind(dep, h.deptId).run();
    else {
      let name = h.head;
      for (let i = 2; await one(db, `SELECT 1 AS x FROM dept_channels WHERE channel = ?`, name); i++) name = `${h.head} ${i}`;
      await db.prepare(`INSERT INTO dept_channels(dept_id, channel, grp, sort) VALUES (?, ?, ?, 0)`).bind(h.deptId, name, dep).run();
    }
  }
  const changes: TreeChangeResult[] = [];
  const keep = (t: TreeChangeResult | null) => { if (t) changes.push(t); };
  for (const h of p.plan.heads) {
    const deptId = h.deptId!;
    const mine = p.rows.filter((r) => norm(r.head) === norm(h.head));
    const byName = new Map(p.nodes.filter((n) => n.dept_id === deptId).map((n) => [norm(n.name), n.id]));
    // 1. The top node carries the Channel Head's name.
    let root = p.nodes.find((n) => n.dept_id === deptId && n.parent_id === null);
    if (!root) {
      const made = await createNode(db, actorId, { deptId, parentId: null, name: h.head });
      root = { ...made, dept_id: deptId };
    } else if (root.name !== h.head && mode !== 'add') {
      await updateNode(db, actorId, root.id, { name: h.head });
    }
    byName.set(norm(h.head), root.id);
    // 2. Managers, then supervisors (a path is at most two deep).
    for (const depth of [0, 1]) {
      const done = new Set<string>();
      for (const r of mine) {
        const path = pathOf(r);
        const n = path[depth];
        if (!n || done.has(norm(n))) continue;
        done.add(norm(n));
        const parentId = depth === 0 ? root.id : byName.get(norm(path[0]!))!;
        const id = byName.get(norm(n));
        if (id === undefined) {
          const made = await createNode(db, actorId, { deptId, parentId, name: n });
          byName.set(norm(n), made.id);
        } else {
          const cur = p.nodes.find((x) => x.id === id);
          if (cur && cur.parent_id !== parentId && mode !== 'add') keep((await updateNode(db, actorId, id, { parentId })).treeChange);
        }
      }
    }
    // 3. Routes: one bulk mapping per department (new routes get the department's first channel).
    const leafOf = new Map(p.leaves.filter((l) => l.dept_id === deptId).map((l) => [l.route_code, l]));
    const fallbackDs = p.channels.get(deptId) ?? h.head;
    // bulkMapLeaves matches nodes by their exact name: read them back once.
    const nameOf = new Map((await all<{ id: number; name: string }>(db, `SELECT id, name FROM nodes WHERE dept_id = ?`, deptId)).map((n) => [n.id, n.name]));
    const known = new Set(p.leaves.map((l) => l.route_code));
    const rows = mine.filter((r) => mode !== 'add' || !known.has(r.route)).map((r) => {
      const path = pathOf(r);
      const target = path.length ? path[path.length - 1]! : h.head;
      return {
        deliverySystem: leafOf.get(r.route)?.delivery_system ?? r.ds ?? fallbackDs,
        routeCode: r.route,
        nodeName: nameOf.get(byName.get(norm(target))!) ?? target,
        ...(r.label ? { label: r.label } : {}),
      };
    });
    if (!rows.length) continue;
    keep((await bulkMapLeaves(db, actorId, { deptId, rows })).treeChange);
  }
  const fresh = await previewHierarchySync(db, body);
  const merged: TreeChangeResult | null = changes.length
    ? {
      appliedMonths: [...new Set(changes.flatMap((c) => c.appliedMonths))],
      skippedMonths: [...new Set(changes.flatMap((c) => c.skippedMonths))],
      ...(changes.some((c) => c.error) ? { error: changes.map((c) => c.error).filter(Boolean).join('; ') } : {}),
    }
    : null;
  return { ...fresh, treeChange: merged };
}

// ---------- delete a Head, clear a workspace ----------

/**
 * Deletes one Head of Department with its people, routes, channels and its
 * rows in the months and the target cycle. Key Account departments linked to
 * it lose the link.
 */
export async function deleteHead(db: D1Database, actorId: number, deptId: number): Promise<void> {
  const d = await one<{ id: number; name: string; workspace: Workspace }>(db, `SELECT id, name, workspace FROM departments WHERE id = ?`, deptId);
  if (!d) throw new ApiError(404, { error: 'not_found' });
  await writeBatch(db, [
    db.prepare(`DELETE FROM month_leaves WHERE dept_id = ?`).bind(deptId),
    db.prepare(`DELETE FROM month_nodes WHERE dept_id = ?`).bind(deptId),
    db.prepare(`DELETE FROM month_files WHERE dept_id = ?`).bind(deptId),
    db.prepare(`DELETE FROM month_depts WHERE dept_id = ?`).bind(deptId),
    db.prepare(`DELETE FROM head_approvals WHERE dept_id = ?`).bind(deptId),
    db.prepare(`DELETE FROM leaves WHERE dept_id = ?`).bind(deptId),
    db.prepare(`DELETE FROM nodes WHERE dept_id = ?`).bind(deptId),
    db.prepare(`DELETE FROM dept_channels WHERE dept_id = ?`).bind(deptId),
    db.prepare(`UPDATE departments SET ops_dept_id = NULL WHERE ops_dept_id = ?`).bind(deptId),
    db.prepare(`DELETE FROM departments WHERE id = ?`).bind(deptId),
    auditStatement(db, actorId, 'dept.delete', {}, { deptId, name: d.name, workspace: d.workspace }),
  ], 'conflict');
}

/** Start over: takes out the people and routes that are not in the file. The Heads (departments) and their channels stay. */
async function pruneTrees(db: D1Database, actorId: number, ws: Workspace, x: Prune): Promise<void> {
  const up = (table: 'nodes' | 'leaves', col: 'parent_id' | 'node_id', rows: { id: number; to: number }[]) => db.prepare(
    `UPDATE ${table} SET ${col} = j.t FROM (SELECT json_extract(value, '$.id') AS i, json_extract(value, '$.to') AS t FROM json_each(?)) j WHERE ${table}.id = j.i`,
  ).bind(JSON.stringify(rows));
  await writeBatch(db, [
    up('nodes', 'parent_id', x.nodesUp),
    up('leaves', 'node_id', x.leavesUp),
    db.prepare(`DELETE FROM leaves WHERE id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(x.leaves)),
    db.prepare(`DELETE FROM nodes WHERE id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(x.nodes)),
    db.prepare(`UPDATE nodes SET name = j.n FROM (SELECT json_extract(value, '$.id') AS i, json_extract(value, '$.name') AS n FROM json_each(?)) j WHERE nodes.id = j.i`)
      .bind(JSON.stringify(x.roots)),
    auditStatement(db, actorId, 'hierarchy.clear', {}, { ws, nodes: x.nodes.length, routes: x.leaves.length }),
  ], 'conflict');
}

/** Deletes a whole workspace hierarchy: every Head with its people and routes. */
export async function deleteHierarchy(db: D1Database, actorId: number, body: Obj): Promise<{ heads: number }> {
  const ws = body.workspace;
  if (ws !== 'ops' && ws !== 'ka') throw bad('workspace must be ops or ka');
  const depts = await all<{ id: number }>(db, `SELECT id FROM departments WHERE workspace = ?`, ws);
  for (const d of depts) await deleteHead(db, actorId, d.id);
  return { heads: depts.length };
}

// ---------- people by position (Admin › Users) ----------

export type Position = 'cd' | 'head' | 'manager' | 'supervisor';
export type PersonDto = {
  position: Position;
  /** The node (null for a Commercial Director, who is a role on a user). */
  nodeId: number | null;
  name: string;
  deptId: number | null;
  dept: string | null;
  /** The node it reports to. */
  parent: string | null;
  userId: number | null;
  routes: number;
  workspaces?: string[];
  /** The department's workspace (Operation or Key Account). */
  ws?: 'ops' | 'ka';
};

/** Every node of the hierarchy as a position (top = Channel Head, then Sales Manager, then Sales Supervisor), plus the CDs. */
export async function listPeople(db: D1Database): Promise<PersonDto[]> {
  const [nodes, depts, leaves, cds] = await Promise.all([
    all<NodeRow & { manager_user_id: number | null }>(db, `SELECT id, dept_id, parent_id, name, manager_user_id FROM nodes`),
    all<DeptRow & { workspace: 'ops' | 'ka' }>(db, `SELECT id, code, name, workspace FROM departments`),
    all<{ node_id: number }>(db, `SELECT node_id FROM leaves`),
    all<{ user_id: number; name: string; workspace: string }>(db,
      `SELECT r.user_id, u.name, r.workspace FROM user_roles r JOIN users u ON u.id = r.user_id WHERE r.role = 'cd' ORDER BY u.name, r.workspace`),
  ]);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const deptName = new Map(depts.map((d) => [d.id, d.code]));
  const deptWs = new Map(depts.map((d) => [d.id, d.workspace]));
  const routes = new Map<number, number>();
  for (const l of leaves) for (let n = byId.get(l.node_id); n; n = n.parent_id === null ? undefined : byId.get(n.parent_id)) routes.set(n.id, (routes.get(n.id) ?? 0) + 1);
  const depth = (n: NodeRow) => { let d = 0; for (let p = n.parent_id; p !== null; p = byId.get(p)?.parent_id ?? null) d++; return d; };
  const out: PersonDto[] = [];
  const cdUsers = new Map<number, { name: string; ws: string[] }>();
  for (const c of cds) cdUsers.set(c.user_id, { name: c.name, ws: [...(cdUsers.get(c.user_id)?.ws ?? []), c.workspace] });
  for (const [id, c] of cdUsers) out.push({ position: 'cd', nodeId: null, name: c.name, deptId: null, dept: null, parent: null, userId: id, routes: 0, workspaces: c.ws });
  for (const n of nodes) {
    const d = depth(n);
    out.push({
      position: d === 0 ? 'head' : d === 1 ? 'manager' : 'supervisor',
      nodeId: n.id, name: n.name, deptId: n.dept_id, dept: deptName.get(n.dept_id) ?? null,
      parent: n.parent_id === null ? null : byId.get(n.parent_id)?.name ?? null,
      userId: n.manager_user_id, routes: routes.get(n.id) ?? 0, ws: deptWs.get(n.dept_id) ?? 'ops',
    });
  }
  const order: Record<Position, number> = { cd: 0, head: 1, manager: 2, supervisor: 3 };
  return out.sort((a, b) => order[a.position] - order[b.position] || (a.dept ?? '').localeCompare(b.dept ?? '') || a.name.localeCompare(b.name));
}

// ---------- clean-up: a Key Account file that landed in Operation ----------

export type KaCleanup = {
  leaves: { id: number; route: string; node: string; dept: string }[];
  nodes: { id: number; name: string; dept: string }[];
  /** Names of the file found in Operation but kept: they still hold Operation routes or people. */
  kept: string[];
};

/**
 * The KAMs, KAEs and KAE routes of a Key Account hierarchy file that were
 * added to Operation departments (before the Hierarchy screen had one upload
 * per workspace). Preview with `apply: false`; `apply: true` removes them.
 * Only non-top nodes named in the file are touched, and a node is kept when it
 * still has Operation routes or people under it.
 */
export async function removeKaFromOps(db: D1Database, actorId: number, body: Obj): Promise<KaCleanup & { applied: boolean }> {
  let names: Set<string>;
  let routes: Set<string>;
  if (body.fromKa === true) {
    // The Key Account hierarchy already on the Key Account tab: its people (below the Head) and its routes.
    const [kn, kl] = await Promise.all([
      all<{ name: string }>(db, `SELECT n.name FROM nodes n JOIN departments d ON d.id = n.dept_id WHERE d.workspace = 'ka' AND n.parent_id IS NOT NULL`),
      all<{ route_code: string }>(db, `SELECT l.route_code FROM leaves l JOIN departments d ON d.id = l.dept_id WHERE d.workspace = 'ka'`),
    ]);
    if (!kn.length && !kl.length) throw bad('the Key Account hierarchy is empty: upload it on the Key Account tab first');
    names = new Set(kn.map((n) => norm(n.name)));
    routes = new Set(kl.map((l) => l.route_code));
  } else {
    const { rows } = parseRows(body.rows);
    if (!rows.length) throw bad('rows must list the Key Account hierarchy');
    names = new Set(rows.flatMap((r) => [r.manager, r.supervisor]).filter(Boolean).map(norm));
    routes = new Set(rows.map((r) => r.route).filter(Boolean));
  }
  const [depts, nodes, leaves] = await Promise.all([
    all<DeptRow>(db, `SELECT id, code, name FROM departments WHERE workspace = 'ops'`),
    all<NodeRow>(db, `SELECT n.id, n.dept_id, n.parent_id, n.name FROM nodes n JOIN departments d ON d.id = n.dept_id WHERE d.workspace = 'ops'`),
    all<LeafRow & { label: string }>(db, `SELECT l.id, l.dept_id, l.delivery_system, l.route_code, l.node_id, l.label FROM leaves l JOIN departments d ON d.id = l.dept_id WHERE d.workspace = 'ops'`),
  ]);
  const deptName = new Map(depts.map((d) => [d.id, d.name]));
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const named = nodes.filter((n) => n.parent_id !== null && names.has(norm(n.name)));
  const namedIds = new Set(named.map((n) => n.id));
  const goLeaves = leaves.filter((l) => routes.has(l.route_code) && namedIds.has(l.node_id));
  const goLeafIds = new Set(goLeaves.map((l) => l.id));
  // Keep a node that still has other routes or children that stay.
  const go = new Set(namedIds);
  for (let changed = true; changed;) {
    changed = false;
    for (const id of [...go]) {
      const busy = leaves.some((l) => l.node_id === id && !goLeafIds.has(l.id)) || nodes.some((c) => c.parent_id === id && !go.has(c.id));
      if (busy) { go.delete(id); changed = true; }
    }
  }
  const out: KaCleanup = {
    leaves: goLeaves.map((l) => ({ id: l.id, route: l.route_code, node: nodeById.get(l.node_id)?.name ?? '', dept: deptName.get(l.dept_id) ?? '' })),
    nodes: named.filter((n) => go.has(n.id)).map((n) => ({ id: n.id, name: n.name, dept: deptName.get(n.dept_id) ?? '' })),
    kept: [...new Set(named.filter((n) => !go.has(n.id)).map((n) => n.name))],
  };
  if (body.apply !== true || (!out.leaves.length && !out.nodes.length)) return { ...out, applied: false };
  const leafIds = JSON.stringify(out.leaves.map((l) => l.id));
  const nodeIds = JSON.stringify(out.nodes.map((n) => n.id));
  await writeBatch(db, [
    db.prepare(`DELETE FROM month_leaves WHERE leaf_id IN (SELECT value FROM json_each(?))`).bind(leafIds),
    db.prepare(`DELETE FROM leaves WHERE id IN (SELECT value FROM json_each(?))`).bind(leafIds),
    db.prepare(`DELETE FROM month_nodes WHERE node_id IN (SELECT value FROM json_each(?))`).bind(nodeIds),
    db.prepare(`DELETE FROM nodes WHERE id IN (SELECT value FROM json_each(?))`).bind(nodeIds),
    auditStatement(db, actorId, 'hierarchy.remove_ka_from_ops', {}, { leaves: out.leaves, nodes: out.nodes }),
  ], 'conflict');
  return { ...out, applied: true };
}
