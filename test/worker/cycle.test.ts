import { env, SELF } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { hashPassword } from '../../src/worker/auth';
import { all, one, run } from '../../src/worker/db';
import { cdFinal, cdSubmitProblems, type CdWork } from '../../src/worker/services/cycle';

type Json = Record<string, any>;

async function addUser(username: string, role: 'admin' | 'manager' = 'manager'): Promise<number> {
  const { hash, salt } = await hashPassword('password-123');
  return (await run(env.DB, `INSERT INTO users(username, name, pw_hash, pw_salt, role) VALUES (?, ?, ?, ?, ?)`,
    username, `Name ${username}`, hash, salt, role)).lastRowId;
}

async function login(username: string): Promise<string> {
  const res = await SELF.fetch('http://x/api/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password: 'password-123' }),
  });
  expect(res.status).toBe(200);
  return /(?:^|,\s*)sid=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')![1]!;
}

function api(method: string, path: string, cookie: string, body?: unknown): Promise<Response> {
  return SELF.fetch(`http://x/api${path}`, {
    method, headers: { 'content-type': 'application/json', cookie: `sid=${cookie}` }, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  });
}
const json = async (res: Response): Promise<Json> => (await res.json()) as Json;

const P = '2026-10';

describe('target cycle (handover flow)', () => {
  let admin: string;
  let cd: string;
  let head: string;
  let other: string;
  let tt: number;
  let mt: number;
  let headId: number;

  beforeEach(async () => {
    for (const t of ['notifications', 'head_approvals', 'cycles', 'data_months', 'data_routes', 'user_roles', 'dept_channels', 'audit',
      'month_leaves', 'month_files', 'month_nodes', 'month_depts', 'months', 'leaves', 'nodes', 'departments', 'packs', 'sessions', 'login_failures', 'users']) {
      await run(env.DB, `DELETE FROM ${t}`);
    }
    await addUser('admin', 'admin');
    const cdId = await addUser('cd');
    headId = await addUser('head');
    await addUser('other');
    await run(env.DB, `INSERT INTO user_roles(user_id, role, workspace) VALUES (?, 'cd', 'ops')`, cdId);
    await run(env.DB, `INSERT INTO packs(code, grp, active, sort) VALUES ('CSD_CANS150', 'CSD', 1, 1), ('AquafinA_330', 'Water', 1, 2)`);
    tt = (await run(env.DB, `INSERT INTO departments(code, name, workspace) VALUES ('TT', 'TT', 'ops')`)).lastRowId;
    mt = (await run(env.DB, `INSERT INTO departments(code, name, workspace) VALUES ('MT', 'MT', 'ops')`)).lastRowId;
    const root = (await run(env.DB, `INSERT INTO nodes(dept_id, parent_id, name, manager_user_id) VALUES (?, NULL, 'TT Head', ?)`, tt, headId)).lastRowId;
    await run(env.DB, `INSERT INTO leaves(dept_id, delivery_system, route_code, node_id, label) VALUES (?, 'TT DMM', 'R1', ?, 'R1'), (?, 'TT DMM', 'R2', ?, 'R2')`, tt, root, tt, root);
    const mroot = (await run(env.DB, `INSERT INTO nodes(dept_id, parent_id, name) VALUES (?, NULL, 'MT Head')`, mt)).lastRowId;
    await run(env.DB, `INSERT INTO leaves(dept_id, delivery_system, route_code, node_id, label) VALUES (?, 'MT', 'M1', ?, 'M1')`, mt, mroot);
    admin = await login('admin');
    cd = await login('cd');
    head = await login('head');
    other = await login('other');
  });

  it('stores data, runs the CD step, calculates, sends and approves', async () => {
    // Step 5: sales by month.
    let r = await api('POST', '/admin/data/ops/routes', admin, {
      kind: 'sales', rows: [
        { month: '2026-09', routeCode: 'R1', values: { CSD_CANS150: 60, AquafinA_330: 10 } },
        { month: '2026-09', routeCode: 'R2', values: { CSD_CANS150: 40 } },
        { month: '2026-09', routeCode: 'M1', values: { CSD_CANS150: 100, AquafinA_330: 30 } },
      ],
    });
    expect(r.status).toBe(200);
    r = await api('GET', '/data/ops/routes?kind=sales&month=2026-09', cd);
    expect((await json(r)).length).toBe(3);
    expect((await api('GET', '/data/ops/routes?kind=sales&month=2026-09', other)).status).toBe(403);

    // Step 1 and send to the CD.
    expect((await api('PUT', `/admin/cycle/ops/${P}/settings`, admin, { cdStep: true })).status).toBe(200);
    expect((await api('POST', `/admin/cycle/ops/${P}/cd/send`, admin, { nt: { CSD_CANS150: 1000, AquafinA_330: 101 } })).status).toBe(200);
    const notes = await json(await api('GET', '/my/notifications', cd));
    expect(notes.unread).toBe(1);

    // CD: approve, split, set column J, submit.
    let cyc = await json(await api('GET', `/cycle/ops/${P}`, cd));
    expect(cyc.cdStatus).toBe('with_cd');
    const work: CdWork = {
      nt: { CSD_CANS150: 1000, AquafinA_330: 101 }, ntOk: true, splitNt: { CSD_CANS150: 1000, AquafinA_330: 101 }, basis: {},
      dm: { [tt]: { 'TT DMM': { CSD_CANS150: 500, AquafinA_330: 25 } }, [mt]: { MT: { CSD_CANS150: 500, AquafinA_330: 76 } } },
      gm: {}, colJ: { [tt]: { CSD: 520, Water: 25 }, [mt]: { CSD: 480, Water: 76 } },
    };
    expect((await api('PUT', `/cycle/ops/${P}/cd`, admin, { cd: work, version: cyc.version })).status).toBe(403);
    r = await api('PUT', `/cycle/ops/${P}/cd`, cd, { cd: work, version: cyc.version });
    expect(r.status).toBe(200);
    r = await api('POST', `/cycle/ops/${P}/cd/submit`, cd);
    expect(r.status).toBe(200);
    const dept = (await json(r)).dept;
    expect(dept[tt]).toEqual({ CSD_CANS150: 520, AquafinA_330: 25 });
    expect(dept[mt]).toEqual({ CSD_CANS150: 480, AquafinA_330: 76 });

    // Admin: apply a calculation that is over the department target -> refused
    // (under is allowed: Admin's edits may leave cases unassigned); then a right one.
    r = await api('PUT', `/admin/cycle/ops/${P}/calc`, admin, { calc: { [tt]: { R1: { CSD_CANS150: 330, AquafinA_330: 25 }, R2: { CSD_CANS150: 200 } } } });
    expect(r.status).toBe(400);
    r = await api('PUT', `/admin/cycle/ops/${P}/calc`, admin, { calc: { [tt]: { R1: { CSD_CANS150: 312, AquafinA_330: 25 }, R2: { CSD_CANS150: 208 } } } });
    expect(r.status).toBe(200);

    // Send to the Head: opens the month and loads the routes.
    r = await api('POST', `/admin/cycle/ops/${P}/heads/${tt}/send`, admin);
    expect(r.status).toBe(200);
    const monthId = (await json(r)).monthId;
    const leaves = await all<{ route_code: string; values_json: string }>(env.DB, `SELECT route_code, values_json FROM month_leaves WHERE month_id = ? AND dept_id = ? ORDER BY route_code`, monthId, tt);
    expect(leaves.map((l) => [l.route_code, JSON.parse(l.values_json)])).toEqual([
      ['R1', { CSD_CANS150: 312, AquafinA_330: 25 }], ['R2', { CSD_CANS150: 208, AquafinA_330: 0 }],
    ]);
    const approvals = await json(await api('GET', '/my/approvals', head));
    expect(approvals.approvals[0]).toMatchObject({ status: 'pending', sentTotal: 545 });
    // Admin and the CD see each route's target after the split (here as sent), with the threshold settings; nobody else.
    const fr = await json(await api('GET', `/cycle/ops/${P}/final-routes`, cd));
    expect(fr.final).toEqual({ R1: { CSD_CANS150: 312, AquafinA_330: 25 }, R2: { CSD_CANS150: 208, AquafinA_330: 0 } });
    expect(fr.rules.caps.head).toBeTypeOf('number');
    expect(typeof fr.base).toBe('object');
    expect((await api('GET', `/cycle/ops/${P}/final-routes`, admin)).status).toBe(200);
    expect((await api('GET', `/cycle/ops/${P}/final-routes`, other)).status).toBe(403);


    // Only the Head approves; approval starts the department.
    expect((await api('POST', `/cycle/ops/${P}/heads/${tt}/approve`, other)).status).toBe(403);
    // Sending opens the Head's distribution turn at once (review and distribute before approving).
    const st0 = await one<{ state: string }>(env.DB, `SELECT state FROM month_depts WHERE month_id = ? AND dept_id = ?`, monthId, tt);
    expect(st0!.state).toBe('running');
    expect((await api('POST', `/cycle/ops/${P}/heads/${tt}/approve`, head)).status).toBe(200);
    const st = await one<{ state: string }>(env.DB, `SELECT state FROM month_depts WHERE month_id = ? AND dept_id = ?`, monthId, tt);
    expect(['running', 'complete']).toContain(st!.state);
    cyc = await json(await api('GET', `/cycle/ops/${P}`, admin));
    expect(cyc.heads.find((x: Json) => x.deptId === tt).status).toBe('approved');
    // Admin adds cases to the department already sent: shared over the routes by their target of the pack,
    // added to the Head's starting split, Admin's calculation, the department target and what was sent.
    expect((await api('POST', `/admin/cycle/ops/${P}/heads/${tt}/add-cases`, head, { add: { CSD_CANS150: 10 } })).status).toBe(403);
    expect((await api('POST', `/admin/cycle/ops/${P}/heads/${mt}/add-cases`, admin, { add: { CSD_CANS150: 10 } })).status).toBe(409);
    expect((await api('POST', `/admin/cycle/ops/${P}/heads/${tt}/add-cases`, admin, { add: { CSD_CANS150: 1.5 } })).status).toBe(400);
    await run(env.DB, `INSERT OR IGNORE INTO dept_channels(dept_id, channel, grp, sort) VALUES (?, 'TT DMM', 'TT', 1), (?, 'TT Outer', 'TT', 2)`, tt, tt);
    const ntBefore = await one<{ values_json: string }>(env.DB, `SELECT values_json FROM data_months WHERE ws = 'ops' AND kind = 'new_target' AND month = ?`, P);
    await run(env.DB, `INSERT OR REPLACE INTO data_months(ws, kind, month, values_json, uploaded_at) VALUES ('ops', 'new_target', ?, ?, 'x')`, P,
      JSON.stringify({ mode: 'dept', byPack: { CSD_CANS150: 400 }, byChannel: { 'TT DMM': { CSD_CANS150: 300 }, 'TT Outer': { CSD_CANS150: 100 } } }));
    const ac = await api('POST', `/admin/cycle/ops/${P}/heads/${tt}/add-cases`, admin, { add: { CSD_CANS150: 10, AquafinA_330: 3 } });
    expect(ac.status).toBe(200);
    expect(await json(ac)).toEqual({ added: 13, routes: 2 });
    const after = await all<{ route_code: string; values_json: string }>(env.DB, `SELECT route_code, values_json FROM month_leaves WHERE month_id = ? AND dept_id = ? ORDER BY route_code`, monthId, tt);
    expect(after.map((l) => [l.route_code, JSON.parse(l.values_json)])).toEqual([
      ['R1', { CSD_CANS150: 318, AquafinA_330: 28 }], ['R2', { CSD_CANS150: 212, AquafinA_330: 0 }],
    ]);
    const rootRow = await one<{ baseline_json: string }>(env.DB, `SELECT baseline_json FROM month_nodes WHERE month_id = ? AND parent_id IS NULL AND dept_id = ?`, monthId, tt);
    const bl = JSON.parse(rootRow!.baseline_json) as Record<string, Record<string, number>>;
    expect(Object.values(bl).reduce((a, g) => a + (g.CSD_CANS150 ?? 0), 0)).toBe(530);
    const calcAfter = JSON.parse((await one<{ calc_json: string }>(env.DB, `SELECT calc_json FROM cycles WHERE ws = 'ops' AND period = ?`, P))!.calc_json);
    expect(calcAfter[tt]).toEqual({ R1: { CSD_CANS150: 318, AquafinA_330: 28 }, R2: { CSD_CANS150: 212 } });
    const ha = await one<{ sent_total: number; sent_json: string }>(env.DB, `SELECT sent_total, sent_json FROM head_approvals WHERE period = ? AND dept_id = ?`, P, tt);
    expect(ha!.sent_total).toBe(558);
    const sj = JSON.parse(ha!.sent_json) as Record<string, number>;
    expect(sj.CSD).toBe(530);
    expect(sj.Water).toBe(28);
    // The uploaded file table grows by the same cases, over the department's channels.
    const ntAfter = JSON.parse((await one<{ values_json: string }>(env.DB, `SELECT values_json FROM data_months WHERE ws = 'ops' AND kind = 'new_target' AND month = ?`, P))!.values_json);
    expect(ntAfter.byChannel).toEqual({ 'TT DMM': { CSD_CANS150: 308, AquafinA_330: 2 }, 'TT Outer': { CSD_CANS150: 102, AquafinA_330: 1 } });
    expect(ntAfter.byPack).toEqual({ CSD_CANS150: 410, AquafinA_330: 3 });
    // The CD's work follows: the company New Target and the split by channel count the added cases.
    const cdAfter = JSON.parse((await one<{ cd_json: string | null }>(env.DB, `SELECT cd_json FROM cycles WHERE ws = 'ops' AND period = ?`, P))!.cd_json ?? 'null');
    const deptAfter = JSON.parse((await one<{ dept_json: string }>(env.DB, `SELECT dept_json FROM cycles WHERE ws = 'ops' AND period = ?`, P))!.dept_json) as Record<string, Record<string, number>>;
    {
      const sumPack = (p: string) => Object.values(deptAfter).reduce((a, g) => a + (g[p] ?? 0), 0);
      expect(cdAfter.nt.CSD_CANS150).toBe(sumPack('CSD_CANS150'));
      expect(cdAfter.nt.AquafinA_330 ?? 0).toBe(sumPack('AquafinA_330'));
    }
    // The panel reads each pack's current target; minus takes cases away (never below zero).
    expect(await json(await api('GET', `/admin/cycle/ops/${P}/heads/${tt}/pack-cases`, admin))).toEqual({ packs: { CSD_CANS150: 530, AquafinA_330: 28 } });
    expect((await api('GET', `/admin/cycle/ops/${P}/heads/${tt}/pack-cases`, head)).status).toBe(403);
    expect((await api('POST', `/admin/cycle/ops/${P}/heads/${tt}/add-cases`, admin, { add: { AquafinA_330: -29 } })).status).toBe(400);
    const down = await api('POST', `/admin/cycle/ops/${P}/heads/${tt}/add-cases`, admin, { add: { CSD_CANS150: -30 } });
    expect(await json(down)).toEqual({ added: -30, routes: 2 });
    const after2 = await all<{ route_code: string; values_json: string }>(env.DB, `SELECT route_code, values_json FROM month_leaves WHERE month_id = ? AND dept_id = ? ORDER BY route_code`, monthId, tt);
    expect(after2.map((l) => [l.route_code, JSON.parse(l.values_json).CSD_CANS150])).toEqual([['R1', 300], ['R2', 200]]);
    expect((await one<{ sent_total: number }>(env.DB, `SELECT sent_total FROM head_approvals WHERE period = ? AND dept_id = ?`, P, tt))!.sent_total).toBe(528);
    const ntDown = JSON.parse((await one<{ values_json: string }>(env.DB, `SELECT values_json FROM data_months WHERE ws = 'ops' AND kind = 'new_target' AND month = ?`, P))!.values_json);
    expect(ntDown.byChannel['TT DMM'].CSD_CANS150 + ntDown.byChannel['TT Outer'].CSD_CANS150).toBe(380);
    expect(ntDown.byPack.CSD_CANS150).toBe(380);
    if (ntBefore) await run(env.DB, `UPDATE data_months SET values_json = ? WHERE ws = 'ops' AND kind = 'new_target' AND month = ?`, ntBefore.values_json, P);
    else await run(env.DB, `DELETE FROM data_months WHERE ws = 'ops' AND kind = 'new_target' AND month = ?`, P);

    // Restart sends the channel back to draft.
    expect((await api('POST', `/admin/cycle/ops/${P}/heads/${tt}/restart`, admin)).status).toBe(200);
    const st2 = await one<{ state: string }>(env.DB, `SELECT state FROM month_depts WHERE month_id = ? AND dept_id = ?`, monthId, tt);
    expect(st2!.state).toBe('loading');
  }, 30_000);

  it('a Head can return the target with a comment', async () => {
    await api('PUT', `/admin/cycle/ops/${P}/settings`, admin, { cdStep: false });
    // Operation always goes to the CD: the CD step stays on.
    expect((await json(await api('GET', `/cycle/ops/${P}`, admin))).settings.cdStep).toBe(true);
    await run(env.DB, `UPDATE cycles SET cd_status = 'submitted', dept_json = ? WHERE ws = 'ops' AND period = ?`, JSON.stringify({ [tt]: { CSD_CANS150: 10 } }), P);
    expect((await api('PUT', `/admin/cycle/ops/${P}/calc`, admin, { calc: { [tt]: { R1: { CSD_CANS150: 10 } } } })).status).toBe(200);
    expect((await api('POST', `/admin/cycle/ops/${P}/heads/${tt}/send`, admin)).status).toBe(200);
    expect((await api('POST', `/cycle/ops/${P}/heads/${tt}/return`, head, {})).status).toBe(400);
    expect((await api('POST', `/cycle/ops/${P}/heads/${tt}/return`, head, { comment: 'too high' })).status).toBe(200);
    const h = await one<{ status: string; comment: string }>(env.DB, `SELECT status, comment FROM head_approvals WHERE dept_id = ?`, tt);
    expect(h).toEqual({ status: 'returned', comment: 'too high' });
    // Re-send after a return is allowed.
    expect((await api('POST', `/admin/cycle/ops/${P}/heads/${tt}/send`, admin)).status).toBe(200);
  });

  it('after the send, the CD can shift cases between departments and Admin re-sends the changed Heads', async () => {
    await api('PUT', `/admin/cycle/ops/${P}/settings`, admin, { cdStep: true });
    const work: CdWork = {
      nt: { CSD_CANS150: 100 }, ntOk: true, splitNt: { CSD_CANS150: 100 }, basis: {},
      dm: { [tt]: { 'TT DMM': { CSD_CANS150: 60 } }, [mt]: { MT: { CSD_CANS150: 40 } } }, gm: {}, colJ: { [tt]: { CSD: 60 }, [mt]: { CSD: 40 } },
    };
    await run(env.DB, `UPDATE cycles SET cd_status = 'submitted', cd_json = ?, dept_json = ? WHERE ws = 'ops' AND period = ?`,
      JSON.stringify(work), JSON.stringify({ [tt]: { CSD_CANS150: 60 }, [mt]: { CSD_CANS150: 40 } }), P);
    expect((await api('PUT', `/admin/cycle/ops/${P}/calc`, admin, { calc: { [tt]: { R1: { CSD_CANS150: 45 }, R2: { CSD_CANS150: 15 } } } })).status).toBe(200);
    expect((await api('POST', `/admin/cycle/ops/${P}/heads/${tt}/send`, admin)).status).toBe(200);
    // Plain recall is refused once a Head has it; the shift is allowed.
    expect((await api('POST', `/admin/cycle/ops/${P}/cd/recall`, admin)).status).toBe(409);
    expect((await api('POST', `/admin/cycle/ops/${P}/cd/shift`, admin)).status).toBe(200);
    let cyc = await json(await api('GET', `/cycle/ops/${P}`, cd));
    expect([cyc.cdStatus, !!cyc.shift]).toEqual(['with_cd', true]);
    // The CD moves 20 cases from MT to TT and submits.
    const moved = { ...work, dm: { [tt]: { 'TT DMM': { CSD_CANS150: 80 } }, [mt]: { MT: { CSD_CANS150: 20 } } }, colJ: { [tt]: { CSD: 80 }, [mt]: { CSD: 20 } } };
    expect((await api('PUT', `/cycle/ops/${P}/cd`, cd, { cd: moved, version: cyc.version })).status).toBe(200);
    expect((await api('POST', `/cycle/ops/${P}/cd/submit`, cd)).status).toBe(200);
    const r = await json(await api('POST', `/admin/cycle/ops/${P}/shift/send`, admin));
    expect(r.resent).toEqual(['TT']);
    const leaves = await all<{ route_code: string; values_json: string }>(env.DB, `SELECT route_code, values_json FROM month_leaves WHERE dept_id = ? ORDER BY route_code`, tt);
    expect(leaves.map((l) => JSON.parse(l.values_json).CSD_CANS150)).toEqual([60, 20]);
    cyc = await json(await api('GET', `/cycle/ops/${P}`, admin));
    expect([cyc.shift, cyc.heads.find((x: Json) => x.deptId === tt).status]).toEqual([null, 'pending']);
  });

  it('sending an Operation Head also sends the linked Key Account department', async () => {
    await api('PUT', `/admin/cycle/ops/${P}/settings`, admin, {});
    await run(env.DB, `UPDATE cycles SET cd_status = 'submitted', dept_json = ? WHERE ws = 'ops' AND period = ?`, JSON.stringify({ [tt]: { CSD_CANS150: 10 } }), P);
    expect((await api('PUT', `/admin/cycle/ops/${P}/calc`, admin, { calc: { [tt]: { R1: { CSD_CANS150: 10 } } } })).status).toBe(200);
    const ka = (await run(env.DB, `INSERT INTO departments(code, name, workspace) VALUES ('KA_TT', 'KA TT', 'ka')`)).lastRowId;
    const kroot = (await run(env.DB, `INSERT INTO nodes(dept_id, parent_id, name) VALUES (?, NULL, 'KA Head')`, ka)).lastRowId;
    await run(env.DB, `INSERT INTO leaves(dept_id, delivery_system, route_code, node_id, label) VALUES (?, 'KA', 'K1', ?, 'K1')`, ka, kroot);
    expect((await api('PUT', `/admin/ka-links/${ka}`, admin, { opsDeptId: tt })).status).toBe(200);
    await api('PUT', `/admin/cycle/ka/${P}/settings`, admin, {});
    await run(env.DB, `UPDATE cycles SET dept_json = ? WHERE ws = 'ka' AND period = ?`, JSON.stringify({ [ka]: { CSD_CANS150: 7 } }), P);
    expect((await api('PUT', `/admin/cycle/ka/${P}/calc`, admin, { calc: { [ka]: { K1: { CSD_CANS150: 7 } } } })).status).toBe(200);
    const r = await json(await api('POST', `/admin/cycle/ops/${P}/heads/${tt}/send`, admin));
    expect(r.ka).toEqual([{ deptId: ka, name: 'KA TT', sent: true }]);
    const hs = await all<{ dept_id: number; status: string }>(env.DB, `SELECT dept_id, status FROM head_approvals ORDER BY dept_id`);
    expect(hs).toEqual([{ dept_id: tt, status: 'pending' }, { dept_id: ka, status: 'pending' }]);
    // The Operation Head is the Key Account Head: both targets wait for the same person.
    const ap = await json(await api('GET', '/my/approvals', head));
    expect(ap.approvals.length).toBe(2);
  });

  it('the Head raises or lowers the Key Account target sent, never below the Operation target', async () => {
    await api('PUT', `/admin/cycle/ops/${P}/settings`, admin, {});
    await run(env.DB, `UPDATE cycles SET cd_status = 'submitted', dept_json = ? WHERE ws = 'ops' AND period = ?`, JSON.stringify({ [tt]: { CSD_CANS150: 10 } }), P);
    expect((await api('PUT', `/admin/cycle/ops/${P}/calc`, admin, { calc: { [tt]: { R1: { CSD_CANS150: 10 } } } })).status).toBe(200);
    const ka = (await run(env.DB, `INSERT INTO departments(code, name, workspace) VALUES ('KA_TT', 'KA TT', 'ka')`)).lastRowId;
    const kroot = (await run(env.DB, `INSERT INTO nodes(dept_id, parent_id, name) VALUES (?, NULL, 'KA Head')`, ka)).lastRowId;
    await run(env.DB, `INSERT INTO leaves(dept_id, delivery_system, route_code, node_id, label) VALUES (?, 'KA', 'K1', ?, 'K1')`, ka, kroot);
    expect((await api('PUT', `/admin/ka-links/${ka}`, admin, { opsDeptId: tt })).status).toBe(200);
    // The calculator's choices are saved with the cycle.
    expect((await api('PUT', `/admin/cycle/ka/${P}/settings`, admin, { kaRatio: { [ka]: 107 }, kaMethod: 'sum' })).status).toBe(200);
    const kc = await json(await api('GET', `/cycle/ka/${P}`, admin));
    expect([kc.settings.kaRatio, kc.settings.kaMethod]).toEqual([{ [ka]: 107 }, 'sum']);
    await run(env.DB, `UPDATE cycles SET dept_json = ? WHERE ws = 'ka' AND period = ?`, JSON.stringify({ [ka]: { CSD_CANS150: 20 } }), P);
    expect((await api('PUT', `/admin/cycle/ka/${P}/calc`, admin, { calc: { [ka]: { K1: { CSD_CANS150: 20 } } } })).status).toBe(200);
    expect((await api('POST', `/admin/cycle/ops/${P}/heads/${tt}/send`, admin)).status).toBe(200);
    const up = (pct: number, who = head) => api('POST', `/cycle/ka/${P}/heads/${ka}/uplift`, who, { pct });
    const k1 = async () => JSON.parse((await one<{ v: string }>(env.DB, `SELECT values_json AS v FROM month_leaves WHERE dept_id = ?`, ka))!.v).CSD_CANS150;
    // Below the Operation target (10): refused.
    const low = await up(-60);
    expect(low.status).toBe(400);
    expect((await json(low)).detail).toMatch(/cannot be less than the Operation target/);
    expect(await k1()).toBe(20);
    expect((await up(10, other)).status).toBe(403);
    expect(await json(await up(10))).toEqual({ pct: 10, total: 22, floor: 10 });
    expect(await k1()).toBe(22);
    // Always from the target as sent: -50 % is 10 (the floor itself), 0 % goes back to 20.
    expect((await json(await up(-50))).total).toBe(10);
    const ap = (await json(await api('GET', '/my/approvals', head))).approvals.find((x: Json) => x.ws === 'ka');
    expect([ap.sentTotal, ap.headPct, ap.headTotal, ap.opsTotal]).toEqual([20, -50, 10, 10]);
    await up(0);
    expect(await k1()).toBe(20);
  });

  it('the Key Account Head picks the TT months: their average is added per KAM, replacing the Admin\'s TT', async () => {
    await api('PUT', `/admin/cycle/ops/${P}/settings`, admin, {});
    await run(env.DB, `UPDATE cycles SET cd_status = 'submitted', dept_json = ? WHERE ws = 'ops' AND period = ?`, JSON.stringify({ [tt]: { CSD_CANS150: 10 } }), P);
    expect((await api('PUT', `/admin/cycle/ops/${P}/calc`, admin, { calc: { [tt]: { R1: { CSD_CANS150: 10 } } } })).status).toBe(200);
    const ka = (await run(env.DB, `INSERT INTO departments(code, name, workspace) VALUES ('KA_TT', 'KA TT', 'ka')`)).lastRowId;
    const kroot = (await run(env.DB, `INSERT INTO nodes(dept_id, parent_id, name) VALUES (?, NULL, 'KA Head')`, ka)).lastRowId;
    const kam = (await run(env.DB, `INSERT INTO nodes(dept_id, parent_id, name) VALUES (?, ?, 'Kam One')`, ka, kroot)).lastRowId;
    await run(env.DB, `INSERT INTO leaves(dept_id, delivery_system, route_code, node_id, label) VALUES (?, 'KA', 'K1', ?, 'K1')`, ka, kam);
    expect((await api('PUT', `/admin/ka-links/${ka}`, admin, { opsDeptId: tt })).status).toBe(200);
    await api('PUT', `/admin/cycle/ka/${P}/settings`, admin, {});
    await run(env.DB, `UPDATE cycles SET dept_json = ? WHERE ws = 'ka' AND period = ?`, JSON.stringify({ [ka]: { CSD_CANS150: 20 } }), P);
    // The Admin's calculation: 10 from Operation + 10 from TT.
    expect((await api('PUT', `/admin/cycle/ka/${P}/calc`, admin, { calc: { [ka]: { K1: { CSD_CANS150: 20 } } }, notes: { ttMonths: ['2026-09'], parts: { K1: { CSD_CANS150: [10, 0, 0, 10] } } } })).status).toBe(200);
    for (const [m, n] of [['2026-09', 10], ['2026-10', 30]] as const) {
      expect((await api('POST', '/admin/data/ka/months', admin, { kind: 'ka_tt_sales', month: m, values: { byKam: { 'n:kamone': { id: null, name: 'Kam One', packs: { CSD_CANS150: n } } } } })).status).toBe(200);
    }
    expect((await api('POST', `/admin/cycle/ops/${P}/heads/${tt}/send`, admin)).status).toBe(200);
    const k1 = async () => JSON.parse((await one<{ v: string }>(env.DB, `SELECT values_json AS v FROM month_leaves WHERE dept_id = ?`, ka))!.v).CSD_CANS150;
    expect(await k1()).toBe(20);
    // The Head sees the TT months on offer, the Admin's months, and what other months would give.
    const info = await json(await api('GET', `/cycle/ka/${P}/heads/${ka}/tt`, head));
    expect([info.available, info.months, info.picked, info.kams, info.total, info.floor]).toEqual([['2026-09', '2026-10'], ['2026-09'], false, [{ name: 'Kam One', total: 10 }], 20, 10]);
    const both = await json(await api('GET', `/cycle/ka/${P}/heads/${ka}/tt?months=2026-09,2026-10&pct=10`, head));
    expect([both.total, both.tt]).toEqual([31, 20]);
    expect((await api('POST', `/cycle/ka/${P}/heads/${ka}/tt`, other, { months: ['2026-10'] })).status).toBe(403);
    expect(await json(await api('POST', `/cycle/ka/${P}/heads/${ka}/tt`, head, { months: ['2026-10'] }))).toEqual({ total: 40, floor: 10, tt: 30 });
    expect(await k1()).toBe(40);
    // The % moves the part from Operation only; the TT stays.
    expect((await json(await api('POST', `/cycle/ka/${P}/heads/${ka}/uplift`, head, { pct: 10 }))).total).toBe(41);
    expect(await k1()).toBe(41);
    // The Distribute screen shows each KAM's TT, and where the target comes from uses the Head's months.
    const month = (await one<{ id: number }>(env.DB, `SELECT id FROM months WHERE period = ?`, P))!.id;
    const ws = await json(await api('GET', `/months/${month}/nodes/${kroot}`, head));
    expect(ws.kaTt).toEqual({ months: ['2026-10'], byChild: { [`n:${kam}`]: { CSD_CANS150: 30 } } });
    expect([ws.kaParts.tt, ws.kaParts.ttMonths]).toEqual([{ CSD_CANS150: 30 }, ['2026-10']]);
  });

  it('a Key Account department made after the month opened is sent; approving Operation also approves it and the KAM gets the turn', async () => {
    await api('PUT', `/admin/cycle/ops/${P}/settings`, admin, {});
    await run(env.DB, `UPDATE cycles SET cd_status = 'submitted', dept_json = ? WHERE ws = 'ops' AND period = ?`, JSON.stringify({ [tt]: { CSD_CANS150: 10 }, [mt]: { CSD_CANS150: 5 } }), P);
    expect((await api('PUT', `/admin/cycle/ops/${P}/calc`, admin, { calc: { [tt]: { R1: { CSD_CANS150: 10 } } } })).status).toBe(200);
    // The month opens with the first send (MT has no Head account: refused with the reason).
    expect((await api('PUT', `/admin/cycle/ops/${P}/calc`, admin, { calc: { [mt]: { M1: { CSD_CANS150: 5 } } } })).status).toBe(200);
    expect((await json(await api('POST', `/admin/cycle/ops/${P}/heads/${mt}/send`, admin))).detail).toMatch(/MT Head has no account/);
    expect(await one(env.DB, `SELECT COUNT(*) AS n FROM months`)).toEqual({ n: 1 });
    // A Key Account department uploaded after the month opened, ending at the KAM (routes under the KAM).
    await addUser('kam1');
    await run(env.DB, `UPDATE users SET name = 'Kam One' WHERE username = 'kam1'`);
    const ka = (await run(env.DB, `INSERT INTO departments(code, name, workspace) VALUES ('KA_TT', 'KA TT', 'ka')`)).lastRowId;
    const kroot = (await run(env.DB, `INSERT INTO nodes(dept_id, parent_id, name) VALUES (?, NULL, 'KA Head')`, ka)).lastRowId;
    const kam = (await run(env.DB, `INSERT INTO nodes(dept_id, parent_id, name) VALUES (?, ?, 'Kam One')`, ka, kroot)).lastRowId;
    await run(env.DB, `INSERT INTO leaves(dept_id, delivery_system, route_code, node_id, label) VALUES (?, 'KA', 'K1', ?, 'Kae One')`, ka, kam);
    await run(env.DB, `UPDATE departments SET ops_dept_id = ? WHERE id = ?`, tt, ka);
    await api('PUT', `/admin/cycle/ka/${P}/settings`, admin, {});
    await run(env.DB, `UPDATE cycles SET dept_json = ? WHERE ws = 'ka' AND period = ?`, JSON.stringify({ [ka]: { CSD_CANS150: 7 } }), P);
    expect((await api('PUT', `/admin/cycle/ka/${P}/calc`, admin, { calc: { [ka]: { K1: { CSD_CANS150: 7 } } } })).status).toBe(200);
    const r = await json(await api('POST', `/admin/cycle/ops/${P}/heads/${tt}/send`, admin));
    expect(r.ka).toEqual([{ deptId: ka, name: 'KA TT', sent: true }]);
    // The KA Head is the Operation Head; the KAM got the account of the same name.
    expect(await one(env.DB, `SELECT manager_user_id AS u FROM nodes WHERE id = ?`, kroot)).toEqual({ u: headId });
    const ap = await json(await api('POST', `/cycle/ops/${P}/heads/${tt}/approve`, head));
    expect(ap.ka).toEqual([{ deptId: ka, name: 'KA TT', approved: true }]);
    const kamNode = await one<{ status: string; u: number | null }>(env.DB, `SELECT status, manager_user_id AS u FROM month_nodes WHERE node_id = ?`, kam);
    expect(kamNode?.status).toBe('in_progress');
    expect(kamNode?.u).not.toBeNull();
  });

  it('every AOP option goes to the CD; data can be cleared before an upload', async () => {
    await api('PUT', `/admin/cycle/ops/${P}/settings`, admin, { ntMode: 'aop', aopBy: 'dept' });
    expect((await json(await api('GET', `/cycle/ops/${P}`, admin))).settings.cdStep).toBe(true);
    await api('PUT', `/admin/cycle/ops/${P}/settings`, admin, { aopBy: 'pack' });
    expect((await json(await api('GET', `/cycle/ops/${P}`, admin))).settings.cdStep).toBe(true);
    for (const m of ['2027-01', '2027-02']) {
      expect((await api('POST', '/admin/data/ops/months', admin, { kind: 'aop_dept', month: m, values: { MT: { CSD_CANS150: 5 } } })).status).toBe(200);
    }
    expect(await json(await api('POST', '/admin/data/ops/clear-all', admin, { table: 'months', kind: 'aop_dept' }))).toEqual({ removed: 2 });
    expect(await json(await api('GET', '/data/ops/months?kind=aop_dept', admin))).toEqual({});
    expect((await api('POST', '/admin/data/ops/clear-all', other, { table: 'months', kind: 'aop_dept' })).status).toBe(403);
  });

  it('a target uploaded by department skips the Commercial Director', async () => {
    await api('PUT', `/admin/cycle/ops/${P}/settings`, admin, { ntMode: 'dept' });
    const cyc = await json(await api('GET', `/cycle/ops/${P}`, admin));
    expect(cyc.settings.cdStep).toBe(false);
    expect((await api('PUT', `/admin/cycle/ops/${P}/dept-target`, admin, { dept: { [tt]: { CSD_CANS150: 10 } } })).status).toBe(200);
    expect((await api('PUT', `/admin/cycle/ops/${P}/calc`, admin, { calc: { [tt]: { R1: { CSD_CANS150: 10 } } } })).status).toBe(200);
    expect((await api('POST', `/admin/cycle/ops/${P}/heads/${tt}/send`, admin)).status).toBe(200);
    await api('PUT', `/admin/cycle/ops/${P}/settings`, admin, { ntMode: 'pack' });
    expect((await json(await api('GET', `/cycle/ops/${P}`, admin))).settings.cdStep).toBe(true);
  });

  it('a pack turned on after the month was opened is added to the month when sending', async () => {
    await api('PUT', `/admin/cycle/ops/${P}/settings`, admin, {});
    await run(env.DB, `UPDATE cycles SET cd_status = 'submitted', dept_json = ? WHERE ws = 'ops' AND period = ?`, JSON.stringify({ [tt]: { CSD_CANS150: 10, LIT_CANS320: 4, NOPE: 1 } }), P);
    expect((await api('PUT', `/admin/cycle/ops/${P}/calc`, admin, { calc: { [tt]: { R1: { CSD_CANS150: 10 } } } })).status).toBe(200);
    expect((await api('POST', `/admin/cycle/ops/${P}/heads/${tt}/send`, admin)).status).toBe(200);
    expect((await api('POST', `/admin/cycle/ops/${P}/heads/${tt}/restart`, admin)).status).toBe(200);
    await run(env.DB, `INSERT INTO packs(code, grp, active) VALUES ('LIT_CANS320', 'LRB-Others', 1)`);
    expect((await api('PUT', `/admin/cycle/ops/${P}/calc`, admin, { calc: { [tt]: { R1: { CSD_CANS150: 10, LIT_CANS320: 4 } } } })).status).toBe(200);
    const r = await api('POST', `/admin/cycle/ops/${P}/heads/${tt}/send`, admin);
    expect(r.status, await r.clone().text()).toBe(200);
    const m = await one<{ packs_json: string }>(env.DB, `SELECT packs_json FROM months WHERE period = ?`, P);
    expect(m!.packs_json).toContain('LIT_CANS320');
    // A pack that is not in the pack list at all is named in the error.
    expect((await api('POST', `/admin/cycle/ops/${P}/heads/${tt}/restart`, admin)).status).toBe(200);
    expect((await api('PUT', `/admin/cycle/ops/${P}/calc`, admin, { calc: { [tt]: { R1: { NOPE: 1 } } } })).status).toBe(200);
    expect((await json(await api('POST', `/admin/cycle/ops/${P}/heads/${tt}/send`, admin))).detail).toMatch(/NOPE is not in the pack list/);
  });

  it('Admin "Act as": works as the user, marks changes with the admin, and goes back', async () => {
    expect((await api('POST', `/admin/act-as/${headId}`, other)).status).toBe(403);
    const adminId = (await one<{ id: number }>(env.DB, `SELECT id FROM users WHERE username = 'admin'`))!.id;
    expect((await api('POST', `/admin/act-as/${adminId}`, admin)).status).toBe(400);
    expect((await api('POST', `/admin/act-as/${headId}`, admin)).status).toBe(200);
    const me = (await json(await api('GET', '/me', admin))).user;
    expect(me.id).toBe(headId);
    expect(me.actingBy.name).toBe('Name admin');
    // While acting: the user's pages work, the admin pages do not.
    expect((await api('GET', '/my/approvals', admin)).status).toBe(200);
    expect((await api('GET', '/admin/rules', admin)).status).toBe(403);
    // A change made while acting is marked with the admin's name.
    await run(env.DB, `INSERT INTO audit(at, user_id, action, detail_json) VALUES (?, ?, 'probe', '{}')`, new Date(Date.now() + 5000).toISOString(), headId);
    expect((await api('POST', '/my/notifications/read', admin, {})).status).toBe(200);
    const probe = await one<{ detail_json: string }>(env.DB, `SELECT detail_json FROM audit WHERE action = 'probe'`);
    expect(JSON.parse(probe!.detail_json).actedBy).toBe('Name admin');
    expect((await api('POST', '/act-as/stop', admin, {})).status).toBe(200);
    expect((await json(await api('GET', '/me', admin))).user.id).toBe(adminId);
    const acts = await all<{ action: string; user_id: number }>(env.DB, `SELECT action, user_id FROM audit WHERE action LIKE 'user.act_as%' ORDER BY id`);
    expect(acts).toEqual([{ action: 'user.act_as', user_id: adminId }, { action: 'user.act_as_end', user_id: adminId }]);
  });

  it('rules settings are admin only and validated', async () => {
    expect((await api('GET', '/admin/rules', other)).status).toBe(403);
    const r = await api('PUT', '/admin/rules', admin, { caps: { head: 3, manager: 4, supervisor: 5 }, rule2: true, rule3: false, exceptions: [{ name: 'R1', pct: 10 }] });
    expect(r.status).toBe(200);
    expect((await json(await api('GET', '/admin/rules', admin))).caps.head).toBe(3);
    // Small-quantity exception per level: saved, and checked.
    expect((await api('PUT', '/admin/rules', admin, { caps: { head: 3, manager: 4, supervisor: 5 }, rule2: true, rule3: true, exceptions: [], minCases: { head: 0, manager: 50, supervisor: -1 } })).status).toBe(400);
    expect((await api('PUT', '/admin/rules', admin, { caps: { head: 3, manager: 4, supervisor: 5 }, rule2: true, rule3: true, exceptions: [], minCases: { head: 0, manager: 50, supervisor: 100 } })).status).toBe(200);
    expect((await json(await api('GET', '/admin/rules', admin))).minCases).toMatchObject({ head: 0, manager: 50, supervisor: 100 });
  });

  it('first login with a new account must change the password', async () => {
    await run(env.DB, `UPDATE users SET must_change_pw = 1 WHERE username = 'other'`);
    expect((await api('GET', '/my/tasks', other)).status).toBe(403);
    expect((await json(await api('GET', '/me', other))).user.mustChangePw).toBe(true);
    expect((await api('POST', '/me/password', other, { password: 'a-new-password' })).status).toBe(200);
    expect((await api('GET', '/my/tasks', other)).status).toBe(200);
  });
});

describe('add cases: the stale guard', () => {
  it('a guard that does not hold stops the whole batch', async () => {
    await run(env.DB, `DELETE FROM audit`);
    const err = await env.DB.batch([
      env.DB.prepare(`INSERT INTO audit(at, user_id, action, detail_json) VALUES ('x', NULL, 'probe', '{}')`),
      env.DB.prepare(`SELECT CASE WHEN 1 = 0 THEN 1 ELSE abs(-9223372036854775807 - 1) END`),
    ]).then(() => null, (e: Error) => e);
    expect(String(err?.message)).toContain('overflow');
    expect((await all(env.DB, `SELECT 1 FROM audit WHERE action = 'probe'`)).length).toBe(0);
  });
});

describe('CD submit check and final fit', () => {
  const cats = new Map([['A', 'CSD'], ['B', 'CSD'], ['W', 'Water']]);
  const base: CdWork = {
    nt: { A: 100, B: 50, W: 30 }, ntOk: true, splitNt: { A: 100, B: 50, W: 30 }, basis: {}, gm: {},
    dm: { '1': { _: { A: 60, B: 20, W: 10 } }, '2': { _: { A: 40, B: 30, W: 20 } } },
    colJ: { '1': { CSD: 90, Water: 12 }, '2': { CSD: 60, Water: 18 } },
  };
  it('passes when everything adds up, and lists the reasons otherwise', () => {
    expect(cdSubmitProblems(base, cats, ['1', '2'])).toEqual([]);
    const bad = { ...base, ntOk: false, nt: { ...base.nt, A: 101 }, colJ: { '1': { CSD: 90, Water: 12 }, '2': { CSD: 61, Water: 18 } } };
    const p = cdSubmitProblems(bad, cats, ['1', '2']);
    expect(p.join('|')).toMatch(/not approved/);
    expect(p.join('|')).toMatch(/stale/);
    expect(p.join('|')).toMatch(/1 packs in Target by department/);
  });
  it('rows = New Target per pack, columns = column J', () => {
    const f = cdFinal(base, cats, ['1', '2']);
    expect(f['1']!.A! + f['2']!.A!).toBe(100);
    expect(f['1']!.A! + f['1']!.B!).toBe(90);
    expect(f['1']!.W).toBe(12);
  });
});
