import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { run } from '../../src/worker/db';
import { attrSales } from '../../src/worker/services/salesAttr';
import { readOrg, readRouteGroups, saveRouteGroups, setOz8, setSegMap } from '../../src/worker/services/cycleData';

describe('YAGO sales of the people assigned to a channel (approval template only)', () => {
  it('returns the assigned KA and unmapped Operation codes of that month, nothing else', async () => {
    await run(env.DB, `INSERT INTO settings(key, value) VALUES ('sales_attr', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      JSON.stringify([{ code: 'K1', src: 'ka', deptId: 7, channel: 'MT' }, { code: 'X9', src: 'ops', deptId: 7, channel: 'MT Bulk' }]));
    await run(env.DB, `INSERT INTO data_routes(ws, kind, month, route_code, values_json) VALUES
      ('ka', 'sales', '2025-12', 'K1', '{"A":5}'), ('ka', 'sales', '2025-12', 'K2', '{"A":9}'),
      ('ops', 'sales', '2025-12', 'X9', '{"B":3}'), ('ka', 'sales', '2025-11', 'K1', '{"A":1}')`);
    expect(await attrSales(env.DB, '2025-12')).toEqual([
      { deptId: 7, channel: 'MT', src: 'ka', code: 'K1', v: { A: 5 } }, { deptId: 7, channel: 'MT Bulk', src: 'ops', code: 'X9', v: { B: 3 } },
    ]);
  });
});

describe('MT sales by customer segment: the Admin\'s channel of each segment', () => {
  it('saves the choices, reads them with the hierarchy, and refuses an unknown channel', async () => {
    await run(env.DB, `INSERT INTO users(id, username, name, pw_hash, pw_salt, role, lang) VALUES (9901, 'segadm', 'Seg Adm', 'h', 's', 'admin', 'en')`);
    await setSegMap(env.DB, 9901, { map: { Wholesale: 'MT', Groceries: 'MT Bulk', 'Self Service': 'none' } });
    expect((await readOrg(env.DB, 'ops')).segMap).toEqual({ Wholesale: 'MT', Groceries: 'MT Bulk', 'Self Service': 'none' });
    await expect(setSegMap(env.DB, 9901, { map: { Wholesale: 'TT' } })).rejects.toThrow(/must be one of/);
    await setSegMap(env.DB, 9901, { map: {} });
    expect((await readOrg(env.DB, 'ops')).segMap).toEqual({});
  });
});

describe('8oz rates', () => {
  it('saves the rates, reads them with the hierarchy, and refuses a rate that is not above 0', async () => {
    await run(env.DB, `INSERT INTO users(id, username, name, pw_hash, pw_salt, role, lang) VALUES (9902, 'ozadm', 'Oz Adm', 'h', 's', 'admin', 'en')`);
    await setOz8(env.DB, 9902, { rates: { CSD_CANS330: 1.3949, PMIX: 20 } });
    expect((await readOrg(env.DB, 'ops')).oz8).toEqual({ CSD_CANS330: 1.3949, PMIX: 20 });
    await expect(setOz8(env.DB, 9902, { rates: { CSD_CANS330: 0 } })).rejects.toThrow(/above 0/);
  });
});

describe('commission groups mapping', () => {
  it('saves the standing groups and a month copy; the month reads its copy until it is taken away', async () => {
    await run(env.DB, `INSERT INTO users(id, username, name, pw_hash, pw_salt, role, lang) VALUES (9903, 'rgadm', 'Rg Adm', 'h', 's', 'admin', 'en')`);
    const g = { types: ['City'], routes: { 101: { City: 'C1' } }, exclude: {} };
    await saveRouteGroups(env.DB, 9903, 'ops', undefined, { groups: g });
    expect((await readRouteGroups(env.DB, 'ops', '2041-01')).month).toBe(false);
    await saveRouteGroups(env.DB, 9903, 'ops', '2041-01', { groups: g });
    await saveRouteGroups(env.DB, 9903, 'ops', undefined, { groups: { ...g, routes: { 101: { City: 'C2' } } } });
    const m = await readRouteGroups(env.DB, 'ops', '2041-01');
    expect(m.month).toBe(true);
    expect((m.groups as typeof g).routes[101]!.City).toBe('C1');
    await saveRouteGroups(env.DB, 9903, 'ops', '2041-01', { groups: null });
    expect(((await readRouteGroups(env.DB, 'ops', '2041-01')).groups as typeof g).routes[101]!.City).toBe('C2');
    await expect(saveRouteGroups(env.DB, 9903, 'ops', undefined, { groups: { types: 'x' } })).rejects.toThrow(/types and routes/);
  });
});
