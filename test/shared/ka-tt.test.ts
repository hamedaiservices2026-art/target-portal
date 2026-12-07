import { describe, expect, it } from 'vitest';
import type { Org } from '../../src/web/cycle/compute';
import { packIndex, parseKamTtSales } from '../../src/web/cycle/parsers';
import { kamNodes, matchKam, ttAddByRoute } from '../../src/web/cycle/kaTt';

const idx = packIndex(['CSD_CANS150', 'AquafinA_330']);

// MDM > KAM (KAM A, employee 900; KAM B, no ID) > KAE routes.
const org: Org = {
  depts: [{ id: 1, code: 'KA', name: 'KA MT', sort: 0, channels: [{ channel: 'MT', grp: 'MT' }] }],
  nodes: [
    { id: 1, deptId: 1, parentId: null, name: 'MDM', managerUserId: null, managerName: null },
    { id: 2, deptId: 1, parentId: 1, name: 'KAM A', managerUserId: 5, managerName: 'Ali Kam', managerEmpId: '900' },
    { id: 3, deptId: 1, parentId: 1, name: 'KAM B', managerUserId: null, managerName: null },
    { id: 4, deptId: 1, parentId: 2, name: 'KAE 1', managerUserId: null, managerName: null },
    { id: 5, deptId: 1, parentId: 2, name: 'KAE 2', managerUserId: null, managerName: null },
  ],
  leaves: [
    { id: 1, deptId: 1, nodeId: 4, routeCode: 'E1', deliverySystem: 'MT', label: 'E1' },
    { id: 2, deptId: 1, nodeId: 5, routeCode: 'E2', deliverySystem: 'MT', label: 'E2' },
    { id: 3, deptId: 1, nodeId: 3, routeCode: 'E3', deliverySystem: 'MT', label: 'E3' },
  ],
  packs: [{ code: 'CSD_CANS150', grp: 'CSD', active: true, sort: 1 }, { code: 'AquafinA_330', grp: 'Water', active: true, sort: 2 }],
};

describe('Key Account TT sales', () => {
  it('reads Year Month, KAM ID, KAM Name, pack and cases', () => {
    const r = parseKamTtSales([
      ['Year Month', 'KAM ID', 'KAM Name', 'Sales Target Category', 'Cases'],
      ['2026-08', '900', 'Ali Kam', 'CSD_CANS150', 100],
      ['2026-08', '900', 'Ali Kam', 'CSD_CANS150', 20],
      ['2026-09', '', 'KAM B', 'AquafinA_330', 40],
      ['2026-09', '', '', 'AquafinA_330', 7],
    ], idx);
    expect(r.byMonth['2026-08']!.byKam['id:900']).toEqual({ id: '900', name: 'Ali Kam', packs: { CSD_CANS150: 120 } });
    expect(r.byMonth['2026-09']!.byKam['n:kamb']!.packs).toEqual({ AquafinA_330: 40 });
    expect(r.checks.some((c) => c.level === 'warning')).toBe(true);
  });

  it('finds the KAM by employee ID, else by name', () => {
    const kams = kamNodes(org);
    expect(kams.map((k) => [k.name, k.routes])).toEqual([['KAM A', ['E1', 'E2']], ['KAM B', ['E3']]]);
    expect(matchKam(kams, '900', 'whoever')?.nodeId).toBe(2);
    expect(matchKam(kams, null, 'ali kam')?.nodeId).toBe(2);
    expect(matchKam(kams, null, 'KAM-B')?.nodeId).toBe(3);
    expect(matchKam(kams, '1', 'Nobody')).toBeNull();
  });

  it('adds each KAM\'s average to its KAEs by their sales of the pack, keeping the total', () => {
    const tt = {
      '2026-08': { byKam: { 'id:900': { id: '900', name: 'Ali Kam', packs: { CSD_CANS150: 100 } }, 'n:x': { id: null, name: 'Nobody', packs: { CSD_CANS150: 5 } } } },
      '2026-09': { byKam: { 'id:900': { id: '900', name: 'Ali Kam', packs: { CSD_CANS150: 200, AquafinA_330: 10 } } } },
    };
    const sales: Record<string, Record<string, number>> = { E1: { CSD_CANS150: 30 }, E2: { CSD_CANS150: 10, AquafinA_330: 0 }, E3: {} };
    const r = ttAddByRoute(org, tt, ['2026-08', '2026-09'], (x) => sales[x] ?? {});
    // CSD: (100 + 200) / 2 = 150, 3:1 by CSD sales. Water: 10 / 2 = 5, no Water sales, so by total sales 30:10.
    expect(r.byRoute).toEqual({ E1: { CSD_CANS150: 113, AquafinA_330: 4 }, E2: { CSD_CANS150: 37, AquafinA_330: 1 } });
    expect(r.unmatched.map((k) => k.name)).toEqual(['Nobody']);
    expect(ttAddByRoute(org, tt, [], () => ({})).byRoute).toEqual({});
  });

  it('a KAE named in the file gets their own TT cases; the rest of the KAM is shared', () => {
    const r0 = parseKamTtSales([
      ['Year Month', 'HOD Name', 'KAM Name', 'KAM ID', 'KAE Name', 'KAE ID', 'Sales Target Category', 'Total Invoiced Cases'],
      ['2026-10', 'H', 'Ali Kam', '900', 'K2', 'E2', 'CSD_CANS150', 60],
      ['2026-10', 'H', 'Ali Kam', '900', 'X', 'NOT_HERE', 'CSD_CANS150', 40],
    ], idx);
    expect(r0.byMonth['2026-10']!.byKam['id:900']!.byKae).toEqual({ E2: { CSD_CANS150: 60 }, NOT_HERE: { CSD_CANS150: 40 } });
    const r = ttAddByRoute(org, r0.byMonth, ['2026-10'], (x) => (x === 'E1' ? { CSD_CANS150: 10 } : { CSD_CANS150: 30 }));
    // E2 gets its own 60; the 40 of a KAE not under the KAM is shared 10:30.
    expect(r.byRoute).toEqual({ E2: { CSD_CANS150: 90 }, E1: { CSD_CANS150: 10 } });
  });
});
