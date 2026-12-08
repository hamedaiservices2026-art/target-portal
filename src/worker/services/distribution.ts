// Distribution: the manager workspace, drafts, opening turns and the top-down
// submit (spec sections 6-8).
//
// D1 budget (docs/decisions.md): a request reads the department's month_nodes
// and the leaves it needs with ONE db.batch() of SELECTs, works in memory, and
// writes with ONE atomic db.batch(): the leaf grids go out as set-based
// `UPDATE ... FROM json_each(?)` statements (at most LEAF_UPDATE_CHUNK leaves
// each), the child turns as one statement, the audit rows as two. Nothing is
// one statement per leaf or per child.
//
// Concurrency: every write in a submit/draft/open batch is guarded by the
// node's version and status as read, so a racing request makes the whole batch
// a no-op; the node's own UPDATE reports whether it applied (else 409 stale).
// A submit also guards on every child month_node it rewrites being exactly as
// read (version and status), and each child row is written only if it still
// is: a racing reopen (which bumps every descendant's version) or a racing
// tree move (which bumps the nodes on its paths) can never be clobbered.
//
// CPU (~10 ms per request on the free plan): the in-memory work lives in
// plan.ts on pack-indexed vectors. SQLite turns each leaf's values_json into a
// compact number array on read and rebuilds the object on write, so the Worker
// never parses or builds the 42-key objects. Leaves are loaded for the node's
// subtree only (a supervisor never touches the whole department).
import { categoryBaseline, checkAll, checkCategories, type RuleOptions } from '../../shared/rules';
import { levelOf, parseRules, personCaps, type RulesSettings } from './rulesSettings';
import { ancestors } from '../../shared/tree';
import type { ChildKey, Grid, NodeStatus } from '../../shared/types';
import type { SessionUser } from '../auth';
import { all, batch, one, type Bindable } from '../db';
import type { Env } from '../index';
import { ApiError, bad, capPctFrom, forbidden, int, notFound, type Obj } from './masters';
import {
  buildTree, childGrids, childKeys, compactLeaves, gridOf, leafPayload, NoRoutesError, planSubmit, preorder, subtreeTotals, vecOf,
  type MonthPack, type NodeRow, type RawLeaf, type Tree,
} from './plan';

/** Leaves per UPDATE statement (one bound JSON parameter, well under D1's value size limit). */
export const LEAF_UPDATE_CHUNK = 500;
const MAX_VALUE = 1_000_000_000;

export type { MonthPack } from './plan';

export interface Workspace {
  month: { id: number; period: string; deadline: string | null };
  node: { id: number; name: string; status: NodeStatus; deptCode: string; deptId: number; level: 'head' | 'manager' | 'supervisor'; workspace: 'ops' | 'ka' };
  /** The cap % of this node's level (rule 3, and rule 2 for people without an exception). */
  capPct: number;
  /** Rules 2 and 3 on/off and each team member's own cap % (null = the level cap). */
  rules: { rule2: boolean; rule3: boolean; personCapPct: (number | null)[]; capOn?: boolean; base?: 'own' | 'group'; minCases?: number; freeTotal?: boolean };
  packs: MonthPack[];
  totals: Grid;
  children: { key: ChildKey; label: string; sub: string; starts: Grid; values: Grid }[];
  /** The category totals typed per person on the category table (null: none, the packs decide). */
  cats: Record<string, Record<string, number>> | null;
  /** The split by pack of the last "Save and split by pack": later shifts are measured from it (null: from the starts). */
  split: Record<string, Grid> | null;
  version: number;
  editable: boolean;
  /** Root node, when the Admin lets Heads distribute for the whole team: the Head's choice. */
  team?: { mode: 'team' | 'managers'; mine: boolean };
  /** The Head distributes this split for the team (whole-team mode). */
  byHead?: boolean;
  /** Key Account: where the target the Admin sent for this person's routes came from, by pack. */
  kaParts?: { ops: Grid; ratio: Grid; uplift: Grid; tt: Grid; ttMonths?: string[] };
  /** Key Account: the TT cases in each team member's target by pack, and the TT months averaged. */
  kaTt?: { months: string[]; byChild: Record<string, Grid> };
}

export type BranchNode = { nodeId: number; parentId: number | null; name: string; manager: string; status: NodeStatus; totals: Grid };

export type TaskDto = {
  monthId: number; period: string; nodeId: number; nodeName: string; deptCode: string; status: NodeStatus; deadline: string | null;
  /** Assign Target: the manager this task is done for (null: the user's own). */
  forName?: string | null;
  /** The node has a team of nodes below it: it reviews and approves their targets. */
  team?: number;
  /** 'approved' once the team's targets are approved. */
  review?: string | null;
};

export type SubmitResult = { version: number; status: 'submitted'; deptComplete: boolean };

export const conflict = (detail: string) => new ApiError(409, { error: 'conflict', detail });
export const stale = () => new ApiError(409, { error: 'stale' });

// Email hooks live in ../email (they never throw and run after the commit).
export { notifyTurnOpened, notifyDeptComplete } from '../email';
import { notifyTurnOpened, notifyDeptComplete } from '../email';

// ---------- loading ----------

export interface Dept extends Tree {
  month: { id: number; period: string; deadline: string | null };
  deptId: number;
  deptCode: string;
  /** The department's workspace: a Key Account manager's split uses the KAM threshold. */
  ws?: string;
  capPct: number;
  rules: RulesSettings;
  packs: MonthPack[];
  /** The Admin lets Heads distribute for the whole team in this cycle. */
  headTeam?: boolean;
}

/** Depth of a node in the month tree (root = 0). */
function depthOf(d: Tree, nodeId: number): number {
  let depth = 0;
  let cur = d.nodes.get(nodeId)?.parent_id ?? null;
  while (cur !== null && depth < 64) {
    depth += 1;
    cur = d.nodes.get(cur)?.parent_id ?? null;
  }
  return depth;
}

/** The handover rule options for `nodeId`'s split: its level's cap and each child's exception. */
export function ruleContext(d: Dept, nodeId: number, labels: string[]): { capPct: number; level: 'head' | 'manager' | 'supervisor'; opts: RuleOptions; personCapPct: (number | null)[] } {
  const level = levelOf(depthOf(d, nodeId));
  const caps = personCaps(d.rules, labels);
  // The person splitting (a Head or manager named in the exceptions) has their own cap for the whole split.
  const own = personCaps(d.rules, [d.nodes.get(nodeId)?.name ?? ''])[0];
  const on = d.rules.enabled;
  return {
    capPct: own ?? (level === 'manager' && d.ws === 'ka' ? d.rules.caps.kam ?? d.rules.caps.manager : d.rules.caps[level]),
    level,
    opts: {
      rule2: on && d.rules.rule2, rule3: on && d.rules.rule3, personCapPct: caps, personBase: d.rules.base,
      minCases: (level === 'manager' && d.ws === 'ka' ? d.rules.minCases.kam ?? d.rules.minCases.manager : d.rules.minCases[level]) ?? 0,
      // Key Account Head: raises or lowers the target as they like (any total, no threshold).
      ...(d.ws === 'ka' && d.nodes.get(nodeId)?.parent_id === null ? { freeTotal: true, rule2: false, rule3: false } : {}),
    },
    personCapPct: caps.map((c) => c ?? null),
  };
}

/** Labels used to match cap exceptions: a child node's name, a child route's code. */
function childLabels(d: Tree, keys: ChildKey[]): string[] {
  const leafById = new Map(d.leaves.map((l) => [l.leaf_id, l]));
  return keys.map((k) => {
    const id = Number(k.slice(2));
    return k.startsWith('n:') ? (d.nodes.get(id)?.name ?? '') : (leafById.get(id)?.route_code ?? '');
  });
}

type LeafScope = 'none' | 'direct' | 'subtree';

/**
 * A pack code can be put in a quoted JSON path (`$."code"`) unless it holds a
 * double quote or a backslash (SQLite paths have no escapes). Leaves of a
 * month with such a code are read as stored objects instead (slower, rare).
 */
const pathSafe = (code: string): boolean => !code.includes('"') && !code.includes('\\');

/** Leaves per aggregated row of the compact read (keeps each row far below D1's 2 MB value limit). */
const LEAF_READ_CHUNK = 500;

function leafQuery(db: D1Database, monthId: number, nodeId: number, scope: 'direct' | 'subtree', compact: boolean): D1PreparedStatement {
  const where = scope === 'direct' ? `l.month_id = ? AND l.node_id = ?` : `l.month_id = ? AND l.node_id IN (SELECT id FROM sub)`;
  const sub = scope === 'direct' ? '' :
    `sub(id) AS (SELECT ? UNION SELECT mn.node_id FROM month_nodes mn JOIN sub ON mn.parent_id = sub.id WHERE mn.month_id = ?),`;
  const subArgs = scope === 'direct' ? [] : [nodeId, monthId];
  const whereArgs = scope === 'direct' ? [monthId, nodeId] : [monthId];
  if (!compact) {
    return db.prepare(
      `WITH RECURSIVE ${sub} x AS (SELECT 1)
       SELECT l.leaf_id, l.node_id, l.route_code, l.salesman_id, l.values_json FROM month_leaves l
       WHERE ${where} ORDER BY l.route_code, l.leaf_id`,
    ).bind(...subArgs, ...whereArgs);
  }
  // Compact: rows of `[[leaf_id, node_id, route_code, salesman_id, [v0, v1, ...]], ...]`,
  // up to LEAF_READ_CHUNK leaves each, values in snapshot pack order (missing
  // pack -> 0), built by SQLite from months.packs_json, so the Worker parses a
  // few compact strings instead of 2,000 objects. The path of an unsafe code is
  // NULL so the query cannot fail (the caller then re-reads values_json).
  return db.prepare(
    `WITH RECURSIVE ${sub}
     p(i, path) AS MATERIALIZED (
       SELECT key, CASE WHEN instr(json_extract(value, '$.code'), '"') > 0 OR instr(json_extract(value, '$.code'), char(92)) > 0
                        THEN NULL ELSE '$."' || json_extract(value, '$.code') || '"' END
       FROM json_each((SELECT packs_json FROM months WHERE id = ?))),
     r AS (
       SELECT l.leaf_id, l.node_id, l.route_code, l.salesman_id,
              (SELECT json_group_array(COALESCE(json_extract(l.values_json, p.path), 0) ORDER BY p.i) FROM p) AS v,
              (ROW_NUMBER() OVER (ORDER BY l.route_code, l.leaf_id) - 1) / ${LEAF_READ_CHUNK} AS chunk
       FROM month_leaves l WHERE ${where})
     SELECT json_group_array(json_array(leaf_id, node_id, route_code, salesman_id, json(v)) ORDER BY route_code, leaf_id) AS rows
     FROM r GROUP BY chunk ORDER BY chunk`,
  ).bind(...subArgs, monthId, ...whereArgs);
}

/**
 * One batch of SELECTs: the month/department header, every month_node of the
 * department, and the leaves in `scope` of `nodeId` (none, its direct leaves,
 * or its whole subtree via a recursive CTE on idx_month_nodes_parent).
 */
export async function loadDept(db: D1Database, monthId: number, nodeId: number, scope: LeafScope): Promise<{ d: Dept; node: NodeRow }> {
  const deptOf = `(SELECT dept_id FROM month_nodes WHERE month_id = ? AND node_id = ?)`;
  const stmts: D1PreparedStatement[] = [
    db.prepare(
      `SELECT m.id, m.period, m.deadline, m.packs_json, n.dept_id, d.code AS dept_code, d.workspace AS ws,
              (SELECT value FROM settings WHERE key = 'cap_pct') AS cap_pct,
              (SELECT value FROM settings WHERE key = 'rules_json') AS rules_json,
              (SELECT json_extract(c.settings_json, '$.headTeam') FROM cycles c WHERE c.ws = d.workspace AND c.period = m.period) AS head_team
       FROM month_nodes n JOIN months m ON m.id = n.month_id JOIN departments d ON d.id = n.dept_id
       WHERE n.month_id = ? AND n.node_id = ?`,
    ).bind(monthId, nodeId),
    db.prepare(
      `SELECT mn.node_id, mn.parent_id, mn.name, mn.manager_user_id, u.name AS manager_name, mn.status, mn.held_status,
              mn.baseline_json, mn.draft_json, mn.cats_json, mn.split_json, mn.team_mode, mn.version
       FROM month_nodes mn LEFT JOIN users u ON u.id = mn.manager_user_id
       WHERE mn.month_id = ? AND mn.dept_id = ${deptOf}
       ORDER BY mn.name, mn.node_id`,
    ).bind(monthId, monthId, nodeId),
  ];
  if (scope !== 'none') stmts.push(leafQuery(db, monthId, nodeId, scope, true));
  const [head, nodesRes, leavesRes] = await batch(db, stmts);
  const h = head!.results[0] as
    | { id: number; period: string; deadline: string | null; packs_json: string; dept_id: number; dept_code: string; ws: string | null; cap_pct: string | null; rules_json: string | null; head_team: number | null }
    | undefined;
  if (!h) throw notFound();

  const packs = JSON.parse(h.packs_json) as MonthPack[];
  const codes = packs.map((p) => p.code);
  let leafRows: RawLeaf[] = [];
  if (scope !== 'none') {
    leafRows = codes.every(pathSafe)
      ? compactLeaves((leavesRes!.results as { rows: string }[]).map((r) => r.rows))
      : (await leafQuery(db, monthId, nodeId, scope, false).all<RawLeaf>()).results;
  }
  const tree = buildTree(codes, nodesRes!.results as NodeRow[], leafRows);
  const d: Dept = {
    ...tree,
    month: { id: h.id, period: h.period, deadline: h.deadline },
    deptId: h.dept_id,
    deptCode: h.dept_code,
    ws: h.ws ?? 'ops',
    capPct: capPctFrom(h.cap_pct),
    rules: parseRules(h.rules_json, capPctFrom(h.cap_pct)),
    packs,
    headTeam: h.head_team === 1,
  };
  return { d, node: d.nodes.get(nodeId)! };
}

/** The grid for a child key of a stored baseline/draft, restricted to the snapshot packs (missing -> 0). */
const pick = (g: Grid | undefined, codes: string[]): Grid => Object.fromEntries(codes.map((c) => [c, g?.[c] ?? 0]));

const sameGrid = (a: Grid, b: Grid, codes: string[]): boolean => codes.every((c) => (a[c] ?? 0) === (b[c] ?? 0));

const parseGrids = (json: string | null): Record<ChildKey, Grid> | null =>
  json === null ? null : (JSON.parse(json) as Record<ChildKey, Grid>);

/** The user manages the node, or acts for its manager (Assign Target). */
export function actsAs(user: Pick<SessionUser, 'id' | 'actFor'>, managerId: number | null | undefined): boolean {
  return managerId != null && (managerId === user.id || (user.actFor ?? []).includes(managerId));
}

/** The department's root node (the Head). */
export function rootOf(d: Tree): NodeRow | undefined {
  for (const n of d.nodes.values()) if (n.parent_id === null) return n;
  return undefined;
}

/** The Head distributes for the whole team (the Admin allows it and the Head chose it): the user is that Head. */
export function teamHead(d: Dept, user: Pick<SessionUser, 'id' | 'actFor'>): boolean {
  const r = rootOf(d);
  return !!d.headTeam && r?.team_mode === 'team' && actsAs(user, r.manager_user_id);
}

/** The user may change the node's split: its manager (or who acts for them), or the Head in whole-team mode. */
export function canEdit(d: Dept, user: Pick<SessionUser, 'id' | 'actFor'>, nodeId: number): boolean {
  return actsAs(user, d.nodes.get(nodeId)?.manager_user_id) || teamHead(d, user);
}

export function canView(d: Dept, user: SessionUser, nodeId: number): boolean {
  if (user.role === 'admin') return true;
  if (actsAs(user, d.nodes.get(nodeId)?.manager_user_id)) return true;
  const list = [...d.nodes.values()].map((n) => ({ id: n.node_id, parent_id: n.parent_id }));
  return ancestors(list, nodeId).some((a) => actsAs(user, d.nodes.get(a)?.manager_user_id));
}

// ---------- guarded write statements ----------

/** `EXISTS(...)` true while the node still has the version and status that were read. */
export type Guard = { sql: string; args: Bindable[] };
export function guard(monthId: number, nodeId: number, version: number, status: string): Guard {
  return {
    sql: `EXISTS (SELECT 1 FROM month_nodes g WHERE g.month_id = ? AND g.node_id = ? AND g.version = ? AND g.status = ?)`,
    args: [monthId, nodeId, version, status],
  };
}

export function auditIf(
  db: D1Database, g: Guard, userId: number | null, action: string, monthId: number, nodeId: number, detail: unknown, at: string,
): D1PreparedStatement {
  return db.prepare(
    `INSERT INTO audit(at, user_id, action, month_id, node_id, detail_json) SELECT ?, ?, ?, ?, ?, ? WHERE ${g.sql}`,
  ).bind(at, userId, action, monthId, nodeId, detail === undefined ? null : JSON.stringify(detail), ...g.args);
}

/** One 'node.open' audit row per node id, one statement. */
function auditOpensIf(db: D1Database, g: Guard, userId: number | null, monthId: number, nodeIds: number[], detail: unknown, at: string): D1PreparedStatement {
  return db.prepare(
    `INSERT INTO audit(at, user_id, action, month_id, node_id, detail_json)
     SELECT ?, ?, 'node.open', ?, value, ? FROM json_each(?) WHERE ${g.sql}`,
  ).bind(at, userId, monthId, JSON.stringify(detail), JSON.stringify(nodeIds), ...g.args);
}

// The json_each rows are MATERIALIZED so SQLite scans them once and looks each
// target row up by primary key. Without it the planner scans the table and
// re-reads json_each per row (quadratic: ~3 s for 500 leaves).

/** Opens the turns of several nodes in one statement: each gets its own baseline. */
function openTurnsIf(db: D1Database, g: Guard, monthId: number, items: { id: number; b: Record<ChildKey, Grid> }[], at: string): D1PreparedStatement {
  return db.prepare(
    `WITH j(id, b) AS MATERIALIZED (SELECT json_extract(value, '$.id'), json_extract(value, '$.b') FROM json_each(?))
     UPDATE month_nodes
        SET status = 'in_progress', held_status = NULL, baseline_json = j.b, draft_json = NULL, cats_json = NULL, split_json = NULL,
            opened_at = ?, version = month_nodes.version + 1
       FROM j
      WHERE month_nodes.month_id = ? AND month_nodes.node_id = j.id AND ${g.sql}`,
  ).bind(JSON.stringify(items), at, monthId, ...g.args);
}

/** Both guards must hold. */
const both = (a: Guard, b: Guard): Guard => ({ sql: `(${a.sql} AND ${b.sql})`, args: [...a.args, ...b.args] });

/**
 * True while every listed month_node still has the version and status that
 * were read (`[[nodeId, version, status], ...]`). Always true for an empty list.
 */
function nodesAsRead(monthId: number, rows: NodeSet[]): Guard {
  return {
    sql: `NOT EXISTS (SELECT 1 FROM json_each(?) c LEFT JOIN month_nodes x
                        ON x.month_id = ? AND x.node_id = json_extract(c.value, '$[0]')
                      WHERE x.node_id IS NULL OR x.version IS NOT json_extract(c.value, '$[1]')
                         OR x.status IS NOT json_extract(c.value, '$[2]'))`,
    args: [JSON.stringify(rows.map((r) => [r.id, r.v, r.s])), monthId],
  };
}

/**
 * The new state of one month_node, written by setNodesIf. `v`/`s` are the
 * version and status as read (the row is written only if it still has them).
 *   open:  status in_progress, baseline `b`, draft cleared, opened now (a fresh turn);
 *   keep:  status `ns` (the held status restored), baseline/draft/times kept;
 *   clear: status waiting, baseline/draft/times cleared.
 * Every mode clears held_status and bumps the version.
 */
export type NodeSet = { id: number; v: number; s: string; mode: 'open' | 'keep' | 'clear'; ns: string; b: Record<ChildKey, Grid> | null };

/** Writes NodeSets in one statement; each row only if it is still as read, and only while `g` holds. */
export function setNodesIf(db: D1Database, g: Guard, monthId: number, rows: NodeSet[], at: string): D1PreparedStatement {
  return db.prepare(
    `WITH j(id, v, s, mode, ns, b) AS MATERIALIZED (
       SELECT json_extract(value, '$.id'), json_extract(value, '$.v'), json_extract(value, '$.s'),
              json_extract(value, '$.mode'), json_extract(value, '$.ns'), json_extract(value, '$.b') FROM json_each(?))
     UPDATE month_nodes
        SET status = j.ns, held_status = NULL,
            baseline_json = CASE j.mode WHEN 'keep' THEN month_nodes.baseline_json ELSE j.b END,
            draft_json = CASE j.mode WHEN 'keep' THEN month_nodes.draft_json ELSE NULL END,
            cats_json = CASE j.mode WHEN 'keep' THEN month_nodes.cats_json ELSE NULL END,
            split_json = CASE j.mode WHEN 'keep' THEN month_nodes.split_json ELSE NULL END,
            opened_at = CASE j.mode WHEN 'open' THEN ? WHEN 'clear' THEN NULL ELSE month_nodes.opened_at END,
            submitted_at = CASE j.mode WHEN 'keep' THEN month_nodes.submitted_at ELSE NULL END,
            version = month_nodes.version + 1
       FROM j
      WHERE month_nodes.month_id = ? AND month_nodes.node_id = j.id
        AND month_nodes.version = j.v AND month_nodes.status = j.s AND ${g.sql}`,
  ).bind(JSON.stringify(rows), at, monthId, ...g.args);
}

/**
 * What resubmitting a parent does to a held child (one that was sent back to
 * waiting by a reopen above it), given its new baseline:
 *   totals unchanged -> every node of its subtree gets its held status back
 *     with its work intact;
 *   totals changed -> its subtree's held status, baseline and draft are
 *     cleared (all waiting) and the child gets a fresh turn on `baseline`.
 */
export function heldChildPlan(d: Tree, childId: number, totalsChanged: boolean, baseline: Record<ChildKey, Grid>): NodeSet[] {
  const ids = preorder(d, childId);
  return ids.map((id) => {
    const n = d.nodes.get(id)!;
    const base = { id, v: n.version, s: n.status };
    if (!totalsChanged) return { ...base, mode: 'keep' as const, ns: n.held_status ?? n.status, b: null };
    if (id === childId) return { ...base, mode: 'open' as const, ns: 'in_progress', b: baseline };
    return { ...base, mode: 'clear' as const, ns: 'waiting', b: null };
  });
}

/**
 * Rewrites the grids of up to LEAF_UPDATE_CHUNK leaves in one statement. The
 * payload is compact rows (`[[leafId, v0, v1, ...], ...]`, see plan.ts);
 * SQLite builds each values_json object from a row and the snapshot pack codes.
 */
function updateLeavesIf(db: D1Database, g: Guard, monthId: number, codes: string[], payload: string): D1PreparedStatement {
  return db.prepare(
    `WITH c(i, code) AS MATERIALIZED (SELECT key, value FROM json_each(?)),
          j(id, v) AS MATERIALIZED (SELECT json_extract(value, '$[0]'), value FROM json_each(?))
     UPDATE month_leaves
        SET values_json = (SELECT json_group_object(c.code, json_extract(j.v, '$[' || (c.i + 1) || ']') ORDER BY c.i) FROM c)
       FROM j
      WHERE month_leaves.month_id = ? AND month_leaves.leaf_id = j.id AND ${g.sql}`,
  ).bind(JSON.stringify(codes), payload, monthId, ...g.args);
}

// ---------- reads ----------

export async function childTotals(db: D1Database, monthId: number, nodeId: number): Promise<Record<ChildKey, Grid>> {
  const { d } = await loadDept(db, monthId, nodeId, 'subtree');
  return childGrids(d, nodeId, subtreeTotals(d, nodeId));
}

/**
 * Key Account: the KAE name of each leaf (a KAE ID), by leaf id: the name typed for the leaf in the
 * hierarchy, else the KAE node it is under.
 */
export async function kaeNames(db: D1Database, d: Tree, leafIds: number[]): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  if (!leafIds.length) return out;
  const rows = await all<{ id: number; label: string; route_code: string }>(db,
    `SELECT id, label, route_code FROM leaves WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify(leafIds));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const nodeOf = new Map(d.leaves.map((l) => [l.leaf_id, l.node_id]));
  for (const id of leafIds) {
    const r = byId.get(id);
    const name = r && r.label.trim() && r.label !== r.route_code ? r.label : d.nodes.get(nodeOf.get(id) ?? -1)?.name ?? '';
    out.set(id, name);
  }
  return out;
}

export async function getWorkspace(db: D1Database, user: SessionUser, monthId: number, nodeId: number): Promise<Workspace> {
  const { d, node } = await loadDept(db, monthId, nodeId, 'subtree');
  if (!canView(d, user, nodeId)) throw forbidden();
  // Key Account: a KAE ID shows the KAE name (no salesman ID).
  const kae = d.ws === 'ka' ? await kaeNames(db, d, (d.leavesByNode.get(nodeId) ?? []).map((l) => l.leaf_id)) : null;
  const totals = subtreeTotals(d, nodeId);
  const starts = parseGrids(node.baseline_json) ?? childGrids(d, nodeId, totals);
  const values = parseGrids(node.draft_json) ?? starts;
  const ownLeaves = new Map((d.leavesByNode.get(nodeId) ?? []).map((l) => [l.leaf_id, l]));
  const children = childKeys(d, nodeId).map((key) => {
    const id = Number(key.slice(2));
    let label: string;
    let sub: string;
    if (key.startsWith('n:')) {
      const n = d.nodes.get(id)!;
      label = n.name;
      sub = n.manager_name ?? '';
    } else {
      const l = ownLeaves.get(id)!;
      label = l.route_code;
      sub = kae ? kae.get(id) ?? '' : l.salesman_id ?? '';
    }
    return { key, label, sub, starts: pick(starts[key], d.codes), values: pick(values[key], d.codes) };
  });
  const rc = ruleContext(d, nodeId, childLabels(d, children.map((c) => c.key)));
  const wsRow = await one<{ workspace: string | null }>(db, `SELECT workspace FROM departments WHERE id = ?`, d.deptId);
  const kaParts = wsRow?.workspace === 'ka' ? await kaPartsOf(db, d, nodeId) : null;
  const kaTt = wsRow?.workspace === 'ka' ? await kaTtByChild(db, d, nodeId) : null;
  return {
    month: d.month,
    node: { id: nodeId, name: node.name, status: node.status, deptCode: d.deptCode, deptId: d.deptId, level: rc.level, workspace: wsRow?.workspace === 'ka' ? 'ka' : 'ops' },
    capPct: rc.capPct,
    rules: { rule2: rc.opts.rule2 ?? true, rule3: rc.opts.rule3 ?? true, personCapPct: rc.personCapPct, capOn: d.rules.enabled, base: d.rules.base, minCases: rc.opts.minCases ?? 0, ...(rc.opts.freeTotal ? { freeTotal: true } : {}) },
    packs: d.packs,
    totals: gridOf(totals.get(nodeId)!, d.codes),
    children,
    cats: parseCats(node.cats_json ?? null),
    split: parseSplit(node.split_json ?? null, children.map((c) => c.key), d.codes),
    version: node.version,
    editable: canEdit(d, user, nodeId) && node.status === 'in_progress',
    // The Head's choice (root node, when the Admin allows it); byHead: the Head fills this split for the team.
    ...(node.parent_id === null && d.headTeam ? { team: { mode: node.team_mode === 'team' ? 'team' as const : 'managers' as const, mine: actsAs(user, node.manager_user_id) } } : {}),
    ...(node.parent_id !== null && d.headTeam && rootOf(d)?.team_mode === 'team' && !teamHead(d, user) ? { byHead: true } : {}),
    ...(kaParts ? { kaParts } : {}),
    ...(kaTt ? { kaTt } : {}),
  };
}

/**
 * Key Account: the parts of the Admin's target (saved with the calculation: per route and pack
 * [from Operation, added by the ratio, added by the uplift, added from the TT sales]) summed over the routes under the node.
 */
async function kaPartsOf(db: D1Database, d: Dept, nodeId: number): Promise<{ ops: Grid; ratio: Grid; uplift: Grid; tt: Grid; ttMonths?: string[] } | null> {
  const row = await one<{ n: string | null }>(db, `SELECT calc_notes AS n FROM cycles WHERE ws = 'ka' AND period = ?`, d.month.period);
  let parts: Record<string, Record<string, number[]>> | null = null;
  let ttMonths: string[] = [];
  try {
    const n = row?.n ? (JSON.parse(row.n) as { parts?: Record<string, Record<string, number[]>>; ttMonths?: unknown }) : null;
    parts = n?.parts ?? null;
    if (Array.isArray(n?.ttMonths)) ttMonths = n.ttMonths.filter((m): m is string => typeof m === 'string' && /^\d{4}-\d{2}$/.test(m));
  } catch { parts = null; }
  if (!parts || typeof parts !== 'object') return null;
  // The TT the Head picked replaces the Admin's.
  const head = await headTtOf(db, d);
  if (head) ttMonths = head.months;
  const ids = [nodeId];
  for (let i = 0; i < ids.length && i < 5000; i++) ids.push(...(d.childNodes.get(ids[i]!) ?? []));
  const out = { ops: {} as Grid, ratio: {} as Grid, uplift: {} as Grid, tt: {} as Grid };
  let any = false;
  for (const id of ids) {
    for (const l of d.leavesByNode.get(id) ?? []) {
      const g = parts[l.route_code];
      if (!g || typeof g !== 'object') continue;
      for (const [p, v] of Object.entries(g)) {
        if (!Array.isArray(v)) continue;
        any = true;
        out.ops[p] = (out.ops[p] ?? 0) + (Number(v[0]) || 0);
        out.ratio[p] = (out.ratio[p] ?? 0) + (Number(v[1]) || 0);
        out.uplift[p] = (out.uplift[p] ?? 0) + (Number(v[2]) || 0);
        if (!head && v[3]) out.tt[p] = (out.tt[p] ?? 0) + (Number(v[3]) || 0);
      }
      if (head) for (const [p, n] of Object.entries(head.byRoute[l.route_code] ?? {})) { any = true; out.tt[p] = (out.tt[p] ?? 0) + Math.round(n); }
    }
  }
  return any ? { ...out, ...(ttMonths.length ? { ttMonths } : {}) } : null;
}

/** The TT months the Key Account Head picked and the cases they add per route (null: the Admin's stay). */
async function headTtOf(db: D1Database, d: Dept): Promise<{ months: string[]; byRoute: Record<string, Grid> } | null> {
  const r = await one<{ j: string | null }>(db, `SELECT head_tt_json AS j FROM head_approvals WHERE period = ? AND dept_id = ?`, d.month.period, d.deptId);
  try {
    const v = r?.j ? (JSON.parse(r.j) as { months?: unknown; byRoute?: unknown }) : null;
    if (!v || !Array.isArray(v.months) || !v.byRoute || typeof v.byRoute !== 'object') return null;
    return { months: v.months.filter((m): m is string => typeof m === 'string'), byRoute: v.byRoute as Record<string, Grid> };
  } catch { return null; }
}

/** Key Account: the TT cases in each team member's target, by pack (the Head's TT months, else the Admin's). */
async function kaTtByChild(db: D1Database, d: Dept, nodeId: number): Promise<{ months: string[]; byChild: Record<string, Grid> } | null> {
  let src = await headTtOf(db, d);
  if (!src) {
    const row = await one<{ n: string | null }>(db, `SELECT calc_notes AS n FROM cycles WHERE ws = 'ka' AND period = ?`, d.month.period);
    try {
      const n = row?.n ? (JSON.parse(row.n) as { parts?: Record<string, Record<string, unknown>>; ttMonths?: unknown }) : null;
      const byRoute: Record<string, Grid> = {};
      for (const [r, g] of Object.entries(n?.parts ?? {})) if (g && typeof g === 'object') for (const [p, v] of Object.entries(g)) if (Array.isArray(v) && Number(v[3])) (byRoute[r] ??= {})[p] = Number(v[3]);
      const months = Array.isArray(n?.ttMonths) ? n.ttMonths.filter((m): m is string => typeof m === 'string') : [];
      src = Object.keys(byRoute).length || months.length ? { months, byRoute } : null;
    } catch { src = null; }
  }
  if (!src) return null;
  const sumLeaves = (ids: number[]) => {
    const g: Grid = {};
    for (const id of ids) for (const l of d.leavesByNode.get(id) ?? []) for (const [p, n] of Object.entries(src!.byRoute[l.route_code] ?? {})) g[p] = (g[p] ?? 0) + Math.round(n);
    return g;
  };
  const byChild: Record<string, Grid> = {};
  for (const id of d.childNodes.get(nodeId) ?? []) {
    const ids = [id];
    for (let i = 0; i < ids.length && i < 5000; i++) ids.push(...(d.childNodes.get(ids[i]!) ?? []));
    byChild[`n:${id}`] = sumLeaves(ids);
  }
  for (const l of d.leavesByNode.get(nodeId) ?? []) {
    const g: Grid = {};
    for (const [p, n] of Object.entries(src.byRoute[l.route_code] ?? {})) g[p] = Math.round(n);
    byChild[`l:${l.leaf_id}`] = g;
  }
  return { months: src.months, byChild };
}

export async function getBranch(db: D1Database, user: SessionUser, monthId: number, nodeId: number): Promise<BranchNode[]> {
  const { d } = await loadDept(db, monthId, nodeId, 'subtree');
  if (!canView(d, user, nodeId)) throw forbidden();
  const totals = subtreeTotals(d, nodeId);
  return preorder(d, nodeId).map((id) => {
    const n = d.nodes.get(id)!;
    return { nodeId: id, parentId: n.parent_id, name: n.name, manager: n.manager_name ?? '', status: n.status, totals: gridOf(totals.get(id)!, d.codes) };
  });
}

/** Month nodes the user manages, all months, newest month first (idx_month_nodes_manager). */
export async function myTasks(db: D1Database, userId: number): Promise<TaskDto[]> {
  // The user's own nodes, and the nodes of the people who assigned their target distribution to them.
  const rows = await all<TaskDto>(
    db,
    `SELECT mn.month_id AS monthId, m.period, mn.node_id AS nodeId, mn.name AS nodeName, d.code AS deptCode,
            mn.status, m.deadline, CASE WHEN mn.manager_user_id = ? THEN NULL ELSE COALESCE(u.name, mn.name) END AS forName,
            EXISTS (SELECT 1 FROM month_nodes k WHERE k.month_id = mn.month_id AND k.parent_id = mn.node_id) AS team, mn.review_status AS review
     FROM month_nodes mn JOIN months m ON m.id = mn.month_id JOIN departments d ON d.id = mn.dept_id
     LEFT JOIN users u ON u.id = mn.manager_user_id
     WHERE mn.manager_user_id = ?
        OR mn.manager_user_id IN (SELECT g.from_user_id FROM delegations g JOIN users f ON f.id = g.from_user_id AND f.active = 1 WHERE g.to_user_id = ?)
        OR (mn.parent_id IS NOT NULL AND EXISTS (
              SELECT 1 FROM month_nodes r JOIN cycles c ON c.ws = d.workspace AND c.period = m.period
               WHERE r.month_id = mn.month_id AND r.dept_id = mn.dept_id AND r.parent_id IS NULL AND r.team_mode = 'team'
                 AND r.manager_user_id = ? AND json_extract(c.settings_json, '$.headTeam') = 1))
     ORDER BY m.period DESC, d.code, mn.name, mn.node_id`, userId, userId, userId, userId);
  return rows.map(({ forName, team, review, ...r }) => ({ ...r, ...(forName ? { forName } : {}), ...(team ? { team: 1 } : {}), ...(review ? { review } : {}) }));
}

// ---------- open a turn ----------

/**
 * Opens `nodeId`'s turn: baseline = its child totals now, draft cleared,
 * status in_progress, opened_at, version+1, audit 'node.open', then the
 * "turn opened" notification. Idempotent: an in-progress node with no draft
 * is left as it is (Ruling R16: dept start can be re-run safely).
 */
export async function openTurn(db: D1Database, env: Env, monthId: number, nodeId: number, actorId: number | null = null): Promise<void> {
  const { d, node } = await loadDept(db, monthId, nodeId, 'subtree');
  if (node.status === 'in_progress' && node.draft_json === null) return;
  const baseline = childGrids(d, nodeId, subtreeTotals(d, nodeId));
  const now = new Date().toISOString();
  const g = guard(monthId, nodeId, node.version, node.status);
  const res = await batch(db, [
    // The audit row goes first: the guard still sees the version that was read.
    auditIf(db, g, actorId, 'node.open', monthId, nodeId, { version: node.version + 1 }, now),
    openTurnsIf(db, g, monthId, [{ id: nodeId, b: baseline }], now),
  ]);
  if ((res[1]!.meta.changes ?? 0) !== 1) throw stale();
  await notifyTurnOpened(env, monthId, [nodeId]);
}

// ---------- drafts ----------

function version(v: unknown): number {
  const n = int(v, 'version');
  if (n < 0) throw bad('version must be an integer of at least 0');
  return n;
}

/** Exactly the node's children, each with exactly the snapshot packs, whole cases >= 0. */
function parseValues(raw: unknown, keys: ChildKey[], codes: string[]): Record<ChildKey, Grid> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad('values must be an object of child key to grid');
  const obj = raw as Obj;
  const want = new Set<string>(keys);
  const got = Object.keys(obj);
  for (const k of got) if (!want.has(k)) throw bad(`values has a key that is not a team member of this node: ${k}`);
  if (got.length !== keys.length) throw bad('values must have a grid for every team member of this node');
  const packSet = new Set(codes);
  const out: Record<ChildKey, Grid> = {};
  for (const k of keys) {
    const g = obj[k];
    if (!g || typeof g !== 'object' || Array.isArray(g)) throw bad(`values for ${k} must be an object of pack code to cases`);
    const grid = g as Obj;
    for (const c of Object.keys(grid)) if (!packSet.has(c)) throw bad(`values for ${k} have a pack that is not in this month: ${c}`);
    const clean: Grid = {};
    for (const c of codes) {
      const n = grid[c];
      if (n === undefined) throw bad(`values for ${k} are missing pack ${c}`);
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > MAX_VALUE) {
        throw bad(`values for ${k}, pack ${c} must be a whole number of at least 0`);
      }
      clean[c] = n;
    }
    out[k] = clean;
  }
  return out;
}

/** Category totals per person: {childKey: {category: whole cases}}. */
export type CatTargets = Record<string, Record<string, number>>;

function parseCats(json: string | null): CatTargets | null {
  if (!json) return null;
  try { const v = JSON.parse(json) as unknown; return v && typeof v === 'object' ? v as CatTargets : null; } catch { return null; }
}

/** The split saved with "Save and split by pack", when it covers every child and pack. */
function parseSplit(json: string | null, keys: string[], codes: string[]): Record<string, Grid> | null {
  const g = parseCats(json);
  if (!g) return null;
  for (const k of keys) for (const c of codes) { const n = g[k]?.[c]; if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) return null; }
  return g;
}

/** The category totals sent with a draft (null clears them): known people, whole cases of at least 0. */
function cleanCats(raw: unknown, keys: string[]): CatTargets | null {
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad('cats must be an object');
  const known = new Set(keys);
  const out: CatTargets = {};
  for (const [k, g] of Object.entries(raw as Record<string, unknown>)) {
    if (!known.has(k)) throw bad(`cats: unknown child ${k}`);
    if (!g || typeof g !== 'object' || Array.isArray(g)) throw bad(`cats for ${k} must be an object`);
    const clean: Record<string, number> = {};
    for (const [c, n] of Object.entries(g as Record<string, unknown>)) {
      if (c.length > 60) throw bad('cats: category name too long');
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > MAX_VALUE) throw bad(`cats for ${k}, ${c} must be a whole number of at least 0`);
      clean[c] = n;
    }
    out[k] = clean;
  }
  return out;
}

/** Saves the manager's draft. Not rule-checked (the screen shows the rules); version-checked. */
export async function saveDraft(db: D1Database, actorId: number, monthId: number, nodeId: number, body: Obj, actFor: number[] = []): Promise<{ version: number }> {
  const expected = version(body.version);
  const { d, node } = await loadDept(db, monthId, nodeId, 'direct');
  if (!canEdit(d, { id: actorId, actFor }, nodeId)) throw forbidden();
  if (node.status !== 'in_progress') throw conflict('not_in_progress');
  const values = parseValues(body.values, childKeys(d, nodeId), d.codes);
  const cats = body.cats === undefined ? undefined : cleanCats(body.cats, childKeys(d, nodeId));
  const split = body.split === undefined ? undefined : body.split === null ? null : parseValues(body.split, childKeys(d, nodeId), d.codes);
  if (node.version !== expected) throw stale();

  const now = new Date().toISOString();
  const g = guard(monthId, nodeId, expected, 'in_progress');
  const res = await batch(db, [
    auditIf(db, g, actorId, 'node.draft', monthId, nodeId, { version: expected + 1 }, now),
    db.prepare(
      `UPDATE month_nodes SET draft_json = ?, cats_json = CASE WHEN ? THEN ? ELSE cats_json END,
              split_json = CASE WHEN ? THEN ? ELSE split_json END, version = version + 1
       WHERE month_id = ? AND node_id = ? AND version = ? AND status = 'in_progress'`,
    ).bind(JSON.stringify(values), cats === undefined ? 0 : 1, cats ? JSON.stringify(cats) : null,
      split === undefined ? 0 : 1, split ? JSON.stringify(split) : null, monthId, nodeId, expected),
  ]);
  if ((res[1]!.meta.changes ?? 0) !== 1) throw stale();
  return { version: expected + 1 };
}

// ---------- submit ----------

/**
 * Submits `nodeId`'s distribution and opens its child nodes' turns.
 * `source`: 'draft' submits draft ?? baseline; 'baseline' submits the starting
 * numbers unchanged (admin push forward, Task 12).
 * `asManager`: the actor must be the node's manager (the manager route sets it;
 * the admin push does not). `expectedVersion`: optimistic lock (409 stale).
 *
 * Checks, in order: manager -> in_progress -> parent submitted -> version ->
 * cap rules on every snapshot pack (400 rules_failed with byPack). Then the new
 * leaf grids are computed in memory; before anything is written the
 * per-pack total over every leaf of the subtree (the only leaves written, so
 * the department total) must be unchanged, else it throws (500).
 */
export async function submitNode(
  db: D1Database, env: Env, monthId: number, nodeId: number, actorId: number, source: 'draft' | 'baseline',
  opts: { expectedVersion?: number; asManager?: boolean; actFor?: number[] } = {},
): Promise<SubmitResult> {
  return (await submitWith(db, env, monthId, nodeId, actorId, source, opts)).result;
}

/**
 * The submit behind submitNode and the admin push. `source: 'auto'` (push)
 * submits the draft when it passes the rules (and can be applied), else the
 * baseline; `used` says which. `audit` adds an extra audit row in the same
 * batch (the push's 'node.push').
 */
export async function submitWith(
  db: D1Database, env: Env, monthId: number, nodeId: number, actorId: number, source: 'draft' | 'baseline' | 'auto',
  opts: { expectedVersion?: number; asManager?: boolean; actFor?: number[]; audit?: (used: 'draft' | 'baseline') => { action: string; detail: unknown } } = {},
): Promise<{ result: SubmitResult; used: 'draft' | 'baseline' }> {
  const { d, node } = await loadDept(db, monthId, nodeId, 'subtree');
  if (opts.asManager && !canEdit(d, { id: actorId, actFor: opts.actFor }, nodeId)) throw forbidden();
  if (node.status !== 'in_progress') throw conflict('not_in_progress');
  if (node.parent_id !== null && d.nodes.get(node.parent_id)?.status !== 'submitted') throw conflict('parent_not_submitted');
  if (opts.expectedVersion !== undefined && opts.expectedVersion !== node.version) throw stale();
  // A supervisor submits only once every route of theirs has a salesman ID (the admin push is not held back).
  // Supervisors only (not the Head's approval), Operation only (Key Account routes are accounts).
  if (opts.asManager && node.parent_id !== null) {
    const missing = (d.leavesByNode.get(nodeId) ?? []).filter((l) => !l.salesman_id?.trim()).map((l) => l.route_code);
    const isOps = missing.length > 0 && (await one<{ w: string | null }>(db, `SELECT workspace AS w FROM departments WHERE id = ?`, d.deptId))?.w !== 'ka';
    if (missing.length && isOps) throw new ApiError(400, { error: 'salesman_missing', detail: `Add the salesman ID of route(s) ${missing.slice(0, 20).join(', ')} before submitting.`, issues: missing });
  }

  const { codes } = d;
  const totals = subtreeTotals(d, nodeId);
  const keys = childKeys(d, nodeId);
  const starts = parseGrids(node.baseline_json) ?? childGrids(d, nodeId, totals);
  const startList = keys.map((k) => pick(starts[k], codes));
  const total = gridOf(totals.get(nodeId)!, codes);
  const draft = parseGrids(node.draft_json);

  // New leaf vectors and the invariants (child totals = submitted values,
  // per-pack total of the subtree unchanged, whole cases >= 0), all in memory
  // before anything is written. The subtree's leaves are every leaf loaded and
  // the only leaves written, so its total unchanged means the department's is.
  const rc = ruleContext(d, nodeId, childLabels(d, keys));
  const attempt = (values: Record<ChildKey, Grid>) => {
    const valueList = keys.map((k) => pick(values[k], codes));
    // Category totals set on purpose are not moves: each person is measured from their start resized to
    // the category totals typed (else their packs now), as the screen shows it.
    const grp = new Map(d.packs.map((p) => [p.code, p.grp]));
    const typed = parseCats(node.cats_json ?? null);
    const typedOf = (i: number, c: string) => typed?.[keys[i]!]?.[c];
    const catOf = (p: string) => grp.get(p) ?? 'LRB-Others';
    // 1. The category table: each person's category totals against their starts (the threshold applies).
    const cat = checkCategories(total, startList, valueList, codes, catOf, typedOf, rc.capPct, rc.opts);
    // 2. The table by pack: from the last "Save and split by pack" (the split itself is not counted), else
    //    from the starts resized to the category totals typed.
    const split = parseSplit(node.split_json ?? null, keys, codes);
    const base = split ? keys.map((k) => pick(split[k], codes)) : categoryBaseline(startList, valueList, codes, catOf, typedOf);
    const check = checkAll(total, base, valueList, codes, rc.capPct, rc.opts);
    if (!check.ok || !cat.ok) {
      const byPack = { ...check.byPack, ...Object.fromEntries(Object.entries(cat.byCat).map(([c, v]) => [`category ${c}`, v])) };
      throw new ApiError(400, { error: 'rules_failed', detail: 'some packs or categories do not pass the rules', byPack });
    }
    try {
      return { valueList, plan: planSubmit(d, nodeId, keys, valueList.map((g) => vecOf(g, codes)), totals, !!rc.opts.freeTotal) };
    } catch (e) {
      if (e instanceof NoRoutesError) throw new ApiError(400, { error: 'no_routes', detail: e.message, node: e.nodeName });
      throw e;
    }
  };
  let used: 'draft' | 'baseline' = source === 'draft' && draft !== null ? 'draft' : 'baseline';
  let chosen: ReturnType<typeof attempt>;
  if (source === 'auto' && draft !== null) {
    try {
      chosen = attempt(draft);
      used = 'draft';
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 400) throw e;
      chosen = attempt(starts);
    }
  } else {
    chosen = attempt(source === 'draft' ? (draft ?? starts) : starts);
  }
  const { valueList, plan: { next, newTotals } } = chosen;

  // The child month_nodes: a child that is not held gets a fresh turn; a
  // held child (reopen path) gets its subtree restored when its totals did not
  // change, else cleared and a fresh turn on its rescaled starts.
  const childIds = d.childNodes.get(nodeId) ?? [];
  const nodeSets: NodeSet[] = [];
  const opened: number[] = [];
  for (const id of childIds) {
    const c = d.nodes.get(id)!;
    const b = childGrids(d, id, newTotals, next);
    if (c.held_status === null) {
      nodeSets.push({ id, v: c.version, s: c.status, mode: 'open', ns: 'in_progress', b });
      opened.push(id);
      continue;
    }
    const before = totals.get(id)!;
    const after = newTotals.get(id)!;
    const totalsChanged = codes.some((_c, p) => before[p] !== after[p]);
    nodeSets.push(...heldChildPlan(d, id, totalsChanged, b));
    if (totalsChanged) opened.push(id);
  }

  // ---- write: ONE atomic batch ----
  // Until the node's own UPDATE, every statement is guarded by the node's
  // version and status AND every child row it rewrites being as read; the
  // child rows are written after it, each only if still as read, and only
  // once this node is submitted at the new version.
  const now = new Date().toISOString();
  const g = guard(monthId, nodeId, node.version, 'in_progress');
  const childrenAsRead = nodesAsRead(monthId, nodeSets);
  const gc = both(g, childrenAsRead);
  const stmts: D1PreparedStatement[] = [];
  const changedLeaves = [...next.values()];
  for (let i = 0; i < changedLeaves.length; i += LEAF_UPDATE_CHUNK) {
    stmts.push(updateLeavesIf(db, gc, monthId, codes, leafPayload(changedLeaves.slice(i, i + LEAF_UPDATE_CHUNK))));
  }
  if (opened.length) stmts.push(auditOpensIf(db, gc, actorId, monthId, opened, { parentId: nodeId }, now));
  const changedChildren = keys.filter((_k, i) => !sameGrid(startList[i]!, valueList[i]!, codes));
  stmts.push(auditIf(db, gc, actorId, 'node.submit', monthId, nodeId, { changedChildren }, now));
  if (opts.audit) {
    const a = opts.audit(used);
    stmts.push(auditIf(db, gc, actorId, a.action, monthId, nodeId, a.detail, now));
  }
  const submittedValues = Object.fromEntries(keys.map((k, i) => [k, valueList[i]!]));
  const nodeIdx = stmts.push(db.prepare(
    `UPDATE month_nodes SET status = 'submitted', submitted_at = ?, draft_json = ?, version = version + 1
     WHERE month_id = ? AND node_id = ? AND version = ? AND status = 'in_progress' AND ${childrenAsRead.sql}`,
  ).bind(now, JSON.stringify(submittedValues), monthId, nodeId, node.version, ...childrenAsRead.args)) - 1;
  if (nodeSets.length) {
    stmts.push(setNodesIf(db, guard(monthId, nodeId, node.version + 1, 'submitted'), monthId, nodeSets, now));
  }
  // Evaluated inside the same transaction, after this node is submitted, so
  // concurrent sibling submits cannot both miss completing the department.
  const deptIdx = stmts.push(db.prepare(
    `UPDATE month_depts SET state = 'complete'
     WHERE month_id = ? AND dept_id = ? AND state = 'running'
       AND NOT EXISTS (SELECT 1 FROM month_nodes WHERE month_id = ? AND dept_id = ? AND status IN ('waiting', 'in_progress'))`,
  ).bind(monthId, d.deptId, monthId, d.deptId)) - 1;

  const res = await batch(db, stmts);
  if ((res[nodeIdx]!.meta.changes ?? 0) !== 1) throw stale();
  const deptComplete = (res[deptIdx]!.meta.changes ?? 0) === 1;
  if (opened.length) await notifyTurnOpened(env, monthId, opened);
  if (deptComplete) await notifyDeptComplete(env, monthId, d.deptId);
  return { result: { version: node.version + 1, status: 'submitted', deptComplete }, used };
}

// ---------- the Head distributes for the whole team ----------

/**
 * The Head's choice, when the Admin allows it in the cycle: 'team' (the Head fills every Manager's and
 * Supervisor's split too, as on the Assign Target screens) or 'managers' (the Head splits to the Managers only).
 */
export async function setTeamMode(db: D1Database, user: SessionUser, monthId: number, nodeId: number, body: Obj): Promise<{ mode: 'team' | 'managers' }> {
  const mode = body.mode;
  if (mode !== 'team' && mode !== 'managers') throw bad('mode must be team or managers');
  const { d, node } = await loadDept(db, monthId, nodeId, 'none');
  if (node.parent_id !== null) throw bad('only the Head chooses this');
  if (!actsAs(user, node.manager_user_id) && user.role !== 'admin') throw forbidden();
  if (!d.headTeam) throw conflict('the Admin has not allowed the Head to distribute for the whole team');
  const now = new Date().toISOString();
  await batch(db, [
    db.prepare(`UPDATE month_nodes SET team_mode = ? WHERE month_id = ? AND node_id = ?`).bind(mode === 'team' ? 'team' : null, monthId, nodeId),
    db.prepare(`INSERT INTO audit(at, user_id, action, month_id, node_id, detail_json) VALUES (?, ?, 'node.team_mode', ?, ?, ?)`)
      .bind(now, user.id, monthId, nodeId, JSON.stringify({ mode })),
  ]);
  return { mode };
}

// ---------- the variance report of a team ----------

/**
 * The Admin's variance report for one person's team: what Admin sent each route of the node's subtree
 * against the target after the split, with what each manager handed down. Only the routes and people
 * under the node; the node's own line (its managers above) is kept for the path.
 */
export async function teamVariance(db: D1Database, user: SessionUser, monthId: number, nodeId: number): Promise<{
  ws: 'ops' | 'ka'; period: string;
  org: { depts: { id: number; code: string; name: string; sort: number; channels: never[] }[]; nodes: { id: number; deptId: number; parentId: number | null; name: string; managerUserId: null; managerName: string | null }[]; leaves: { id: number; deptId: number; nodeId: number; routeCode: string; deliverySystem: string; label: string }[]; packs: { code: string; grp: string; active: boolean; sort: number }[] };
  calc: Record<string, Record<string, Grid>>; final: Record<string, Grid>; base: Record<string, Record<string, Grid>>; rules: RulesSettings;
}> {
  const { d } = await loadDept(db, monthId, nodeId, 'subtree');
  if (!canView(d, user, nodeId)) throw forbidden();
  const ws = d.ws === 'ka' ? 'ka' : 'ops';
  const sub = preorder(d, nodeId);
  const up: number[] = [];
  for (let q = d.nodes.get(nodeId)?.parent_id ?? null; q !== null && up.length < 64; q = d.nodes.get(q)?.parent_id ?? null) up.push(q);
  const keep = [...up.reverse(), ...sub];
  const inSub = new Set(sub);
  const leaves = d.leaves.filter((l) => inSub.has(l.node_id));
  const routes = new Set(leaves.map((l) => l.route_code));
  const [deptRow, labels, cyc] = await Promise.all([
    one<{ name: string }>(db, `SELECT name FROM departments WHERE id = ?`, d.deptId),
    all<{ id: number; label: string | null; ds: string | null }>(db, `SELECT id, label, delivery_system AS ds FROM leaves WHERE dept_id = ?`, d.deptId),
    one<{ calc_json: string | null }>(db, `SELECT calc_json FROM cycles WHERE ws = ? AND period = ?`, ws, d.month.period),
  ]);
  const labelOf = new Map(labels.map((l) => [l.id, l]));
  let calcAll: Record<string, Record<string, Grid>> = {};
  try { calcAll = cyc?.calc_json ? JSON.parse(cyc.calc_json) as Record<string, Record<string, Grid>> : {}; } catch { calcAll = {}; }
  const sent: Record<string, Grid> = {};
  for (const [r, g] of Object.entries(calcAll[String(d.deptId)] ?? {})) if (routes.has(r)) sent[r] = g;
  const final: Record<string, Grid> = {};
  for (const l of leaves) {
    const t = (final[l.route_code] ??= {});
    d.codes.forEach((p, i) => { const v = l.v[i] ?? 0; if (v) t[p] = (t[p] ?? 0) + v; });
  }
  const base: Record<string, Record<string, Grid>> = {};
  for (const id of keep) {
    const raw = d.nodes.get(id)?.baseline_json;
    if (!raw) continue;
    try {
      const g = JSON.parse(raw) as Record<string, Grid>;
      // Above the node: only the line down to it.
      if (!inSub.has(id)) {
        const next = keep[keep.indexOf(id) + 1];
        if (next !== undefined && g[`n:${next}`]) base[String(id)] = { [`n:${next}`]: g[`n:${next}`]! };
      } else base[String(id)] = g;
    } catch { /* left out */ }
  }
  return {
    ws, period: d.month.period,
    org: {
      depts: [{ id: d.deptId, code: d.deptCode, name: deptRow?.name ?? d.deptCode, sort: 0, channels: [] }],
      nodes: keep.map((id) => { const n = d.nodes.get(id)!; return { id, deptId: d.deptId, parentId: n.parent_id, name: n.name, managerUserId: null, managerName: n.manager_name }; }),
      leaves: leaves.map((l) => ({ id: l.leaf_id, deptId: d.deptId, nodeId: l.node_id, routeCode: l.route_code, deliverySystem: labelOf.get(l.leaf_id)?.ds ?? '', label: labelOf.get(l.leaf_id)?.label ?? l.route_code })),
      packs: d.packs.map((p) => ({ code: p.code, grp: p.grp, active: true, sort: p.sort })),
    },
    calc: { [String(d.deptId)]: sent }, final, base, rules: d.rules,
  };
}
