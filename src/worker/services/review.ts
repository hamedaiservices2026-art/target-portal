// Approval chain after the top-down distribution (bottom-up):
//   Supervisor submits the split to the routes -> the Manager reviews the team and approves it (or returns a
//   member for changes) -> the Head reviews the Managers' approved teams and approves -> Admin receives the
//   department and completes the cycle.
// A node "reviews" when it has child nodes. It can approve once it and every node below it are submitted and
// every child that reviews is approved. Approvals below a reopened node are cleared (flow.ts reopenNode).
import type { SessionUser } from '../auth';
import { all, batch, one } from '../db';
import type { Env } from '../index';
import { auditStatement } from './audit';
import { actsAs, conflict, kaeNames, loadDept, canView, teamHead } from './distribution';
import { reopenNode } from './flow';
import { forbidden, notFound } from './masters';
import { ADMINS, notifySql } from './notify';

export type ReviewState = 'none' | 'waiting' | 'ready' | 'approved';
type RNode = { id: number; parent: number | null; name: string; status: string; mgr: number | null; review: string | null; at: string | null; by: string | null };

export type ReviewNode = { nodeId: number; state: ReviewState; reviewedAt: string | null; reviewedBy: string | null };
export type ReviewDto = {
  /** Per node of the branch. */
  nodes: ReviewNode[];
  /** The node asked for: the user may approve it now / return each child listed. */
  canApprove: boolean;
  canReturn: number[];
  dept: { approvedAt: string | null; closedAt: string | null; closedBy: string | null };
};

async function deptNodes(db: D1Database, monthId: number, deptId: number): Promise<RNode[]> {
  return all<RNode>(db,
    `SELECT mn.node_id AS id, mn.parent_id AS parent, mn.name, mn.status, mn.manager_user_id AS mgr, mn.review_status AS review,
            mn.reviewed_at AS at, u.name AS by
     FROM month_nodes mn LEFT JOIN users u ON u.id = mn.reviewed_by WHERE mn.month_id = ? AND mn.dept_id = ?`, monthId, deptId);
}

/** Review state of every node (see the header). */
export function reviewStates(nodes: RNode[]): Map<number, ReviewState> {
  const kids = new Map<number, RNode[]>();
  for (const n of nodes) if (n.parent !== null) kids.set(n.parent, [...(kids.get(n.parent) ?? []), n]);
  const memo = new Map<number, ReviewState>();
  const allSubmitted = (n: RNode): boolean => n.status === 'submitted' && (kids.get(n.id) ?? []).every(allSubmitted);
  const state = (n: RNode): ReviewState => {
    const hit = memo.get(n.id);
    if (hit) return hit;
    const k = kids.get(n.id) ?? [];
    let s: ReviewState;
    if (!k.length) s = 'none';
    else if (n.review === 'approved') s = 'approved';
    else s = allSubmitted(n) && k.every((c) => { const cs = state(c); return cs === 'none' || cs === 'approved'; }) ? 'ready' : 'waiting';
    memo.set(n.id, s);
    return s;
  };
  for (const n of nodes) state(n);
  return memo;
}

async function deptOf(db: D1Database, monthId: number, nodeId: number): Promise<number> {
  const r = await one<{ dept_id: number }>(db, `SELECT dept_id FROM month_nodes WHERE month_id = ? AND node_id = ?`, monthId, nodeId);
  if (!r) throw notFound();
  return r.dept_id;
}

export async function getReview(db: D1Database, user: SessionUser, monthId: number, nodeId: number): Promise<ReviewDto> {
  const { d } = await loadDept(db, monthId, nodeId, 'none');
  if (!canView(d, user, nodeId)) throw forbidden();
  const nodes = await deptNodes(db, monthId, d.deptId);
  const st = reviewStates(nodes);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const sub = new Set<number>();
  const walk = (id: number) => { sub.add(id); for (const n of nodes) if (n.parent === id) walk(n.id); };
  walk(nodeId);
  const me = byId.get(nodeId)!;
  const head = teamHead(d, user);
  const mine = actsAs(user, me.mgr) || head;
  // Whole-team mode: the Head approves the whole department at once, once every target is submitted.
  const allIn = nodes.every((n) => n.status === 'submitted');
  const dept = await one<{ approvedAt: string | null; closedAt: string | null; closedBy: string | null }>(db,
    `SELECT md.approved_at AS approvedAt, md.closed_at AS closedAt, u.name AS closedBy FROM month_depts md LEFT JOIN users u ON u.id = md.closed_by
     WHERE md.month_id = ? AND md.dept_id = ?`, monthId, d.deptId);
  return {
    nodes: nodes.filter((n) => sub.has(n.id)).map((n) => ({ nodeId: n.id, state: st.get(n.id)!, reviewedAt: n.at, reviewedBy: n.by })),
    canApprove: mine && (st.get(nodeId) === 'ready' || (head && me.parent === null && st.get(nodeId) !== 'approved' && allIn)),
    canReturn: mine && st.get(nodeId) !== 'approved' && me.status === 'submitted'
      ? nodes.filter((n) => n.parent === nodeId && n.status === 'submitted').map((n) => n.id) : [],
    dept: dept ?? { approvedAt: null, closedAt: null, closedBy: null },
  };
}

/** Tells the next reviewer up when their team is ready (after a submit or an approval below). */
export async function notifyIfReady(db: D1Database, monthId: number, nodeId: number): Promise<void> {
  const deptId = await deptOf(db, monthId, nodeId);
  const nodes = await deptNodes(db, monthId, deptId);
  const st = reviewStates(nodes);
  const n = nodes.find((x) => x.id === nodeId);
  const up = n?.parent != null ? nodes.find((x) => x.id === n.parent) : undefined;
  if (!up || st.get(up.id) !== 'ready' || up.mgr === null) return;
  await batch(db, [notifySql(db, "?", [up.mgr], 'review_ready', {
    en: `${up.name}: every target of your team is submitted. Review and approve it.`,
    ar: `${up.name}: تم إرسال جميع أهداف فريقك. راجعها واعتمدها.`,
  }, `/m/${monthId}/n/${up.id}/branch`)]);
}

/** The Manager / Head approves their team. The Head's approval sends the department to Admin. */
export async function approveTeam(db: D1Database, user: SessionUser, monthId: number, nodeId: number): Promise<ReviewDto> {
  const deptId = await deptOf(db, monthId, nodeId);
  const nodes = await deptNodes(db, monthId, deptId);
  const n = nodes.find((x) => x.id === nodeId)!;
  const { d } = await loadDept(db, monthId, nodeId, 'none');
  const head = teamHead(d, user);
  if (!actsAs(user, n.mgr) && !head) throw forbidden();
  const st = reviewStates(nodes).get(nodeId);
  if (st === 'approved') throw conflict('already_approved');
  const root = n.parent === null;
  // Whole-team mode: the Head filled every split, so approving the department approves every team in it.
  const whole = head && root && nodes.every((x) => x.status === 'submitted');
  if (st !== 'ready' && !whole) throw conflict('team_not_ready');
  const now = new Date().toISOString();
  const hasKids = new Set(nodes.map((x) => x.parent).filter((x): x is number => x !== null));
  const below = whole ? nodes.filter((x) => x.id !== nodeId && hasKids.has(x.id) && x.review !== 'approved').map((x) => x.id) : [];
  const period = (await one<{ period: string }>(db, `SELECT period FROM months WHERE id = ?`, monthId))?.period ?? '';
  const res = await batch(db, [
    db.prepare(`UPDATE month_nodes SET review_status = 'approved', reviewed_at = ?, reviewed_by = ? WHERE month_id = ? AND node_id = ? AND review_status IS NULL AND status = 'submitted'`)
      .bind(now, user.id, monthId, nodeId),
    auditStatement(db, user.id, 'node.approve', { monthId, nodeId }, { root, ...(below.length ? { wholeTeam: below } : {}) }),
    ...(below.length ? [db.prepare(`UPDATE month_nodes SET review_status = 'approved', reviewed_at = ?, reviewed_by = ?
       WHERE month_id = ? AND node_id IN (SELECT value FROM json_each(?)) AND review_status IS NULL`).bind(now, user.id, monthId, JSON.stringify(below))] : []),
    ...(root ? [
      db.prepare(`UPDATE month_depts SET approved_at = ? WHERE month_id = ? AND dept_id = ?`).bind(now, monthId, deptId),
      notifySql(db, ADMINS, [], 'review_done', {
        en: `${period} · ${n.name}: the Head approved the department's targets. Review them and complete the cycle.`,
        ar: `${period} · ${n.name}: اعتمد رئيس القسم أهداف القسم. راجعها وأكمل الدورة.`,
      }, `/admin/months/${monthId}`),
    ] : []),
  ]);
  if ((res[0]!.meta.changes ?? 0) !== 1) throw conflict('stale');
  if (!root) await notifyIfReady(db, monthId, nodeId);
  return getReview(db, user, monthId, nodeId);
}

/** The reviewer returns one member's targets for changes: that node opens again (reopen, the rest kept). */
export async function returnMember(db: D1Database, env: Env, user: SessionUser, monthId: number, nodeId: number, childId: number): Promise<ReviewDto> {
  const deptId = await deptOf(db, monthId, nodeId);
  const nodes = await deptNodes(db, monthId, deptId);
  const n = nodes.find((x) => x.id === nodeId)!;
  const c = nodes.find((x) => x.id === childId);
  const { d } = await loadDept(db, monthId, nodeId, 'none');
  if (!actsAs(user, n.mgr) && !teamHead(d, user)) throw forbidden();
  if (!c || c.parent !== nodeId) throw notFound();
  if (n.review === 'approved') throw conflict('already_approved');
  await reopenNode(db, env, user.id, monthId, childId);
  if (c.mgr !== null) {
    await batch(db, [notifySql(db, '?', [c.mgr], 'review_returned', {
      en: `${n.name} returned the targets of ${c.name} for changes. Update and submit them again.`,
      ar: `أعاد ${n.name} أهداف ${c.name} للتعديل. حدّثها وأرسلها مرة أخرى.`,
    }, `/m/${monthId}/n/${childId}`)]);
  }
  return getReview(db, user, monthId, nodeId);
}

/** Admin completes the department's cycle once the Head approved it. */
export async function closeDept(db: D1Database, actorId: number, monthId: number, deptId: number): Promise<{ closedAt: string }> {
  const row = await one<{ approved_at: string | null; closed_at: string | null }>(db, `SELECT approved_at, closed_at FROM month_depts WHERE month_id = ? AND dept_id = ?`, monthId, deptId);
  if (!row) throw notFound();
  if (!row.approved_at) throw conflict('not_approved');
  if (row.closed_at) return { closedAt: row.closed_at };
  const now = new Date().toISOString();
  await batch(db, [
    db.prepare(`UPDATE month_depts SET closed_at = ?, closed_by = ? WHERE month_id = ? AND dept_id = ? AND closed_at IS NULL`).bind(now, actorId, monthId, deptId),
    auditStatement(db, actorId, 'dept.close', { monthId }, { deptId }),
  ]);
  return { closedAt: now };
}

/** Routes of the branch with their targets (by route view). */
export async function branchRoutes(db: D1Database, user: SessionUser, monthId: number, nodeId: number): Promise<{ codes: string[]; ka?: boolean; routes: { nodeId: number; route: string; salesman: string | null; values: number[] }[] }> {
  const { d } = await loadDept(db, monthId, nodeId, 'subtree');
  if (!canView(d, user, nodeId)) throw forbidden();
  // Key Account: the KAE name instead of a salesman ID.
  const kae = d.ws === 'ka' ? await kaeNames(db, d, d.leaves.map((l) => l.leaf_id)) : null;
  return { codes: d.codes, ka: !!kae, routes: d.leaves.map((l) => ({ nodeId: l.node_id, route: l.route_code, salesman: kae ? kae.get(l.leaf_id) ?? null : l.salesman_id, values: [...l.v] })) };
}
