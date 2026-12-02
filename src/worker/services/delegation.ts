// Assign Target: a Head or Manager lets one or more members of their team (the people with an account under
// them in the hierarchy) distribute the target for them. The delegates open, save and submit the delegator's
// nodes as the delegator could; the delegator keeps doing it too, and can take it back at any time.
import type { SessionUser } from '../auth';
import { all } from '../db';
import { auditStatement } from './audit';
import { bad, forbidden, writeBatch, type Obj } from './masters';
import { notifySql } from './notify';
import { updateNode } from './hierarchy';

export type TeamMember = { id: number; name: string; username: string; position: string; dept: string };
export type DelegationDto = {
  /** May assign (manages a Head or Manager node). */
  canAssign: boolean;
  /** Members of the team who can be given the distribution. */
  team: TeamMember[];
  /** The members it is assigned to now (ids), with since when. */
  assigned: { id: number; since: string }[];
  /** The people who assigned theirs to this user (they act for them). */
  actingFor: { id: number; name: string; since: string }[];
};

/** Everyone with an active account managing a node under the user's nodes (any depth), not the user. */
async function teamOf(db: D1Database, userId: number): Promise<TeamMember[]> {
  return all<TeamMember>(db,
    `WITH RECURSIVE sub(id, depth) AS (
       SELECT n.id, 0 FROM nodes n WHERE n.manager_user_id = ?
       UNION SELECT c.id, sub.depth + 1 FROM nodes c JOIN sub ON c.parent_id = sub.id WHERE sub.depth < 10)
     SELECT u.id, u.name, u.username, d.code AS dept,
            CASE WHEN MIN(CASE WHEN n.parent_id IS NULL THEN 0 WHEN (SELECT p.parent_id FROM nodes p WHERE p.id = n.parent_id) IS NULL THEN 1 ELSE 2 END) = 1
                 THEN 'manager' WHEN MIN(CASE WHEN n.parent_id IS NULL THEN 0 ELSE 2 END) = 0 THEN 'head' ELSE 'supervisor' END AS position
       FROM sub JOIN nodes n ON n.id = sub.id JOIN users u ON u.id = n.manager_user_id JOIN departments d ON d.id = n.dept_id
      WHERE u.active = 1 AND u.id <> ? AND u.role <> 'admin'
      GROUP BY u.id ORDER BY position, u.name`, userId, userId);
}

export async function getDelegation(db: D1Database, user: SessionUser): Promise<DelegationDto> {
  const canAssign = !!user.lead;
  const [team, assigned, actingFor] = await Promise.all([
    canAssign ? teamOf(db, user.id) : Promise.resolve([]),
    all<{ id: number; since: string }>(db, `SELECT to_user_id AS id, created_at AS since FROM delegations WHERE from_user_id = ? ORDER BY created_at`, user.id),
    all<{ id: number; name: string; since: string }>(db,
      `SELECT u.id, u.name, g.created_at AS since FROM delegations g JOIN users u ON u.id = g.from_user_id WHERE g.to_user_id = ? AND u.active = 1 ORDER BY u.name`, user.id),
  ]);
  return { canAssign, team, assigned, actingFor };
}

/** Sets who the user's target distribution is assigned to (the full list; [] takes it back from everyone). */
export async function setDelegation(db: D1Database, user: SessionUser, body: Obj): Promise<DelegationDto> {
  if (!user.lead) throw forbidden();
  const raw = body.userIds;
  if (!Array.isArray(raw) || raw.length > 50 || raw.some((x) => !Number.isInteger(x))) throw bad('userIds must be a list of user ids');
  const want = [...new Set(raw as number[])];
  const team = new Set((await teamOf(db, user.id)).map((m) => m.id));
  const outside = want.filter((id) => !team.has(id));
  if (outside.length) throw bad('only members of your team can be assigned');
  const now = (await all<{ id: number }>(db, `SELECT to_user_id AS id FROM delegations WHERE from_user_id = ?`, user.id)).map((r) => r.id);
  const add = want.filter((id) => !now.includes(id));
  const drop = now.filter((id) => !want.includes(id));
  if (add.length || drop.length) {
    const at = new Date().toISOString();
    await writeBatch(db, [
      ...drop.map((id) => db.prepare(`DELETE FROM delegations WHERE from_user_id = ? AND to_user_id = ?`).bind(user.id, id)),
      ...add.map((id) => db.prepare(`INSERT INTO delegations(from_user_id, to_user_id, created_at) VALUES (?, ?, ?)`).bind(user.id, id, at)),
      auditStatement(db, user.id, 'delegation.set', {}, { added: add, removed: drop }),
      ...(add.length ? [notifySql(db, add.map(() => '?').join(','), add, 'delegated', {
        en: `${user.name} assigned their target distribution to you: their teams are on your Home page.`,
        ar: `أسند ${user.name} إليك توزيع الهدف الخاص به: فرقه موجودة في صفحتك الرئيسية.`,
      }, '/')] : []),
      ...(drop.length ? [notifySql(db, drop.map(() => '?').join(','), drop, 'delegated', {
        en: `${user.name} took back the target distribution they had assigned to you.`,
        ar: `استعاد ${user.name} توزيع الهدف الذي كان قد أسنده إليك.`,
      }, null)] : []),
    ], 'conflict');
  }
  return getDelegation(db, { ...user });
}

// ---------- Assign Target by position: "Assign the target of" a position -> "to" a person ----------

export type AssignPosition = { nodeId: number; name: string; dept: string; level: 'head' | 'manager' | 'supervisor'; userId: number | null; person: string | null; covered: boolean };
export type AssignPerson = { id: number; name: string };
export type AssignDto = {
  canAssign: boolean;
  /** Positions of the user's team (their own, and every one under them). */
  positions: AssignPosition[];
  /** The people the target can be assigned to: the user and the people of their team. */
  people: AssignPerson[];
  /** Assigned now: a person's target to another person (both act), or a position covered by a person. */
  assigned: { kind: 'person' | 'position'; fromUserId?: number; nodeId?: number; from: string; toUserId: number; to: string; since: string | null }[];
  actingFor: { id: number; name: string; since: string }[];
};

/** The nodes of the user's team: their own nodes and every node under them, with the account of each. */
async function teamNodes(db: D1Database, userId: number) {
  return all<{ id: number; name: string; parent_id: number | null; dept: string; depth: number; uid: number | null; uname: string | null; uactive: number | null; acting: number }>(db,
    `WITH RECURSIVE sub(id) AS (
       SELECT n.id FROM nodes n WHERE n.manager_user_id = ?
       UNION SELECT c.id FROM nodes c JOIN sub ON c.parent_id = sub.id)
     SELECT n.id, n.name, n.parent_id, n.acting, d.code AS dept, u.id AS uid, u.name AS uname, u.active AS uactive,
            CASE WHEN n.parent_id IS NULL THEN 0 WHEN (SELECT p.parent_id FROM nodes p WHERE p.id = n.parent_id) IS NULL THEN 1 ELSE 2 END AS depth
       FROM sub JOIN nodes n ON n.id = sub.id JOIN departments d ON d.id = n.dept_id LEFT JOIN users u ON u.id = n.manager_user_id
      ORDER BY d.code, depth, n.name`, userId);
}

export async function getAssign(db: D1Database, user: SessionUser): Promise<AssignDto> {
  const nodes = await teamNodes(db, user.id);
  const canAssign = nodes.length > 0;
  const lv = ['head', 'manager', 'supervisor'] as const;
  const positions: AssignPosition[] = nodes.map((n) => {
    const active = n.uid !== null && n.uactive === 1;
    return { nodeId: n.id, name: n.name, dept: n.dept, level: lv[Math.min(2, n.depth)]!, userId: active ? n.uid : null, person: active ? n.uname : null, covered: active && n.acting === 1 };
  });
  const people = new Map<number, string>([[user.id, user.name]]);
  for (const p of positions) if (p.userId !== null) people.set(p.userId, p.person!);
  const ids = [...people.keys()];
  const dels = await all<{ f: number; fn: string; t: number; tn: string; at: string }>(db,
    `SELECT g.from_user_id AS f, uf.name AS fn, g.to_user_id AS t, ut.name AS tn, g.created_at AS at FROM delegations g
       JOIN users uf ON uf.id = g.from_user_id JOIN users ut ON ut.id = g.to_user_id
      WHERE g.from_user_id IN (SELECT value FROM json_each(?)) ORDER BY g.created_at`, JSON.stringify(ids));
  const actingFor = await all<{ id: number; name: string; since: string }>(db,
    `SELECT u.id, u.name, g.created_at AS since FROM delegations g JOIN users u ON u.id = g.from_user_id WHERE g.to_user_id = ? AND u.active = 1 ORDER BY u.name`, user.id);
  return {
    canAssign,
    positions,
    people: [...people.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
    assigned: [
      ...dels.map((d) => ({ kind: 'person' as const, fromUserId: d.f, from: d.fn, toUserId: d.t, to: d.tn, since: d.at })),
      ...positions.filter((p) => p.covered).map((p) => ({ kind: 'position' as const, nodeId: p.nodeId, from: p.name, toUserId: p.userId!, to: p.person!, since: null })),
    ],
    actingFor,
  };
}

/**
 * Assigns the target of a position of the user's team to a person of the team (or the user):
 * a position held by its own person -> that person's target is assigned (both can act, as Assign Target);
 * an empty position, or one covered by someone else -> the position is covered by the person (the running
 * month follows), until the Admin or the team's lead takes it back.
 */
export async function setAssign(db: D1Database, user: SessionUser, body: Obj): Promise<AssignDto> {
  const nodeId = Number(body.nodeId);
  const toUserId = Number(body.toUserId);
  if (!Number.isInteger(nodeId) || !Number.isInteger(toUserId)) throw bad('nodeId and toUserId are needed');
  const dto = await getAssign(db, user);
  const pos = dto.positions.find((p) => p.nodeId === nodeId);
  if (!pos) throw bad('pick a position of your team');
  if (!dto.people.some((p) => p.id === toUserId)) throw bad('pick a person of your team');
  if (pos.userId !== null && !pos.covered) {
    if (pos.userId === toUserId) throw bad('this target is already with this person');
    await writeBatch(db, [
      db.prepare(`INSERT INTO delegations(from_user_id, to_user_id, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING`).bind(pos.userId, toUserId, new Date().toISOString()),
      auditStatement(db, user.id, 'delegation.set', {}, { from: pos.userId, added: [toUserId], by: user.id }),
      notifySql(db, '?', [toUserId], 'delegated', {
        en: `${user.name} assigned the target of ${pos.person} to you: it is on your Home page.`,
        ar: `أسند ${user.name} إليك هدف ${pos.person}: تجده في صفحتك الرئيسية.`,
      }, '/'),
    ], 'conflict');
  } else {
    await updateNode(db, user.id, nodeId, { managerUserId: toUserId, acting: true });
    await writeBatch(db, [notifySql(db, '?', [toUserId], 'delegated', {
      en: `${user.name} assigned the target of ${pos.name} to you: it is on your Home page.`,
      ar: `أسند ${user.name} إليك هدف ${pos.name}: تجده في صفحتك الرئيسية.`,
    }, '/')], 'conflict');
  }
  return getAssign(db, user);
}

/** Takes an assignment back: a person's (delegation), or a covered position (back to its own person, else empty). */
export async function removeAssign(db: D1Database, user: SessionUser, body: Obj): Promise<AssignDto> {
  const dto = await getAssign(db, user);
  if (body.nodeId !== undefined) {
    const pos = dto.positions.find((p) => p.nodeId === Number(body.nodeId));
    if (!pos || !pos.covered) throw bad('this position is not covered by someone else');
    // Back to empty (the Admin or the lead links the new person when they join).
    await updateNode(db, user.id, pos.nodeId, { managerUserId: null });
  } else {
    const from = Number(body.fromUserId);
    const to = Number(body.toUserId);
    if (!dto.assigned.some((a) => a.kind === 'person' && a.fromUserId === from && a.toUserId === to)) throw bad('no such assignment in your team');
    await writeBatch(db, [
      db.prepare(`DELETE FROM delegations WHERE from_user_id = ? AND to_user_id = ?`).bind(from, to),
      auditStatement(db, user.id, 'delegation.set', {}, { from, removed: [to], by: user.id }),
    ], 'conflict');
  }
  return getAssign(db, user);
}
