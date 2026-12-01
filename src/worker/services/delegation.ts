// Assign Target: a Head or Manager lets one or more members of their team (the people with an account under
// them in the hierarchy) distribute the target for them. The delegates open, save and submit the delegator's
// nodes as the delegator could; the delegator keeps doing it too, and can take it back at any time.
import type { SessionUser } from '../auth';
import { all } from '../db';
import { auditStatement } from './audit';
import { bad, forbidden, writeBatch, type Obj } from './masters';
import { notifySql } from './notify';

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
