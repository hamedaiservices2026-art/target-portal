// Manager API: workspace, draft, submit, branch and "my tasks". Any signed-in
// user (requireUser, NOT the admin guard); who may see or change a node is
// decided per node in services/distribution.ts.
import { Hono } from 'hono';
import { requireUser, type AppEnv } from '../auth';
import { getBranch, teamVariance, getWorkspace, myTasks, saveDraft, setTeamMode, submitNode } from '../services/distribution';
import { bad, int, parseId } from '../services/masters';
import { approveOnRootSubmit } from '../services/cycle';
import { getAssign, getDelegation, removeAssign, setAssign, setDelegation } from '../services/delegation';
import { approveTeam, branchRoutes, getReview, notifyIfReady, returnMember } from '../services/review';
import { h, p, type Ctx } from './handler';
import { teamReport, teamSales } from '../services/teamReport';

const work = new Hono<AppEnv>();
work.use('/api/months/*', requireUser);
work.use('/api/my/*', requireUser);

const ids = (c: Ctx) => [parseId(p(c, 'mid')), parseId(p(c, 'nid'))] as const;

work.get('/api/my/delegation', h(async (c, db) => c.json(await getDelegation(db, c.var.user))));
work.put('/api/my/delegation', h(async (c, db, _me, body) => c.json(await setDelegation(db, c.var.user, await body()))));
work.get('/api/my/assign', h(async (c, db) => c.json(await getAssign(db, c.var.user))));
work.post('/api/my/assign', h(async (c, db, _me, body) => c.json(await setAssign(db, c.var.user, await body()))));
work.post('/api/my/assign/remove', h(async (c, db, _me, body) => c.json(await removeAssign(db, c.var.user, await body()))));
work.get('/api/my/report/:ws/sales', h(async (c, db) => c.json(await teamSales(db, c.var.user, p(c, 'ws') === 'ka' ? 'ka' : 'ops', c.req.query('months')))));
work.get('/api/my/report/:ws/:period', h(async (c, db) => c.json(await teamReport(db, c.var.user, p(c, 'ws') === 'ka' ? 'ka' : 'ops', p(c, 'period')))));
work.get('/api/my/tasks', h(async (c, db, me) => c.json(await myTasks(db, me))));

work.get('/api/months/:mid/nodes/:nid', h(async (c, db) =>
  c.json(await getWorkspace(db, c.var.user, ...ids(c)))));
work.get('/api/months/:mid/nodes/:nid/variance', h(async (c, db) => c.json(await teamVariance(db, c.var.user, ...ids(c)))));
work.get('/api/months/:mid/nodes/:nid/branch', h(async (c, db) =>
  c.json(await getBranch(db, c.var.user, ...ids(c)))));
work.put('/api/months/:mid/nodes/:nid/draft', h(async (c, db, me, body) =>
  c.json(await saveDraft(db, me, ...ids(c), await body(), c.var.user.actFor))));
work.post('/api/months/:mid/nodes/:nid/submit', h(async (c, db, me, body) => {
  const [mid, nid] = ids(c);
  const expectedVersion = int((await body()).version, 'version');
  if (expectedVersion < 0) throw bad('version must be an integer of at least 0');
  const out = await submitNode(db, c.env, mid, nid, me, 'draft', { expectedVersion, asManager: true, actFor: c.var.user.actFor });
  await approveOnRootSubmit(db, c.var.user, mid, nid);
  await notifyIfReady(db, mid, nid).catch(() => undefined);
  return c.json(out);
}));

work.put('/api/months/:mid/nodes/:nid/team-mode', h(async (c, db, _me, body) => c.json(await setTeamMode(db, c.var.user, ...ids(c), await body()))));
work.get('/api/months/:mid/nodes/:nid/review', h(async (c, db) => c.json(await getReview(db, c.var.user, ...ids(c)))));
work.get('/api/months/:mid/nodes/:nid/routes', h(async (c, db) => c.json(await branchRoutes(db, c.var.user, ...ids(c)))));
work.post('/api/months/:mid/nodes/:nid/approve', h(async (c, db) => c.json(await approveTeam(db, c.var.user, ...ids(c)))));
work.post('/api/months/:mid/nodes/:nid/return/:cid', h(async (c, db) =>
  c.json(await returnMember(db, c.env, c.var.user, ...ids(c), parseId(p(c, 'cid'))))));

export default work;
