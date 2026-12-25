import { describe, expect, it } from 'vitest';
import { calculate, cdRows, inPackOrder, defaultDeptSplit, reconciliation, routeIndex, salesChannelKey, segmentAdjust, segmentChannel, segmentHead, mtChannelRole, deptSalesTotals, channelFixed, withSalesPacks, balancePacks, keepCategoryTotals, somRows, startNewTarget, type Org } from '../../src/web/cycle/compute';
import { packIndex, parseOz8, parseAop, parseChannelGrid, parseNewTargetByPack, parsePrevTargets, parseSales, sheetMonth } from '../../src/web/cycle/parsers';

const idx = packIndex(['CSD_CANS150', 'CSD_PET2250', 'AquafinA_330', 'LIT_PET500']);

describe('parsers', () => {
  it('8oz rates: 8oz ÷ cases per pack, rows of one pack added, unknown packs listed', () => {
    const idx = packIndex(['CSD_CANS330', 'PMIX']);
    const r = parseOz8([[null], ['Year', 'Sales Target Category', 'Total Invoiced Cases', 'Total Invoiced 8oz'],
      [2025, 'CSD_CANS330', 100, 139.49], [2026, 'CSD CANS330', 100, 139.49], [2026, 'PMIX', 10, 200], [2026, 'NOPE_1', 5, 5], [null, null, null, null]], idx);
    expect(r.error).toBeNull();
    expect(r.rates.CSD_CANS330).toBeCloseTo(1.3949, 4);
    expect(r.rates.PMIX).toBe(20);
    expect(r.unknown).toEqual(['NOPE_1']);
    expect(parseOz8([['a', 'b']], idx).error).toMatch(/header/);
  });
  it('New Target by pack: shifted header, other months ignored, names matched loosely', () => {
    const r = parseNewTargetByPack([
      ['New target Oct'],
      ['Period', 'Sales Target Category', 'Cases'],
      ['202610', 'csd cans150', 1000.4],
      ['202609', 'CSD_CANS150', 5],
      ['202610', 'Total CSD', 1000],
      ['202610', 'UNKNOWN_X', 3],
    ], '2026-10', idx);
    expect(r.byPack).toEqual({ CSD_CANS150: 1000 });
    expect(r.checks.map((c) => c.level)).toEqual(['info', 'warning', 'info']);
  });

  it('channel grid: subtotal rows and Total columns ignored, ABC kept', () => {
    const r = parseChannelGrid([
      ['', 'Amir', 'Agwa', '', 'Shehadeh'],
      ['Pack', 'TT DMM', 'TT Outer', 'Total TT', 'MT', 'New Target', 'ABC'],
      ['CSD_CANS150', 300, 200, 500, 150, 650, 650],
      ['Total CANS', 300, 200, 500, 150, 650, 650],
    ], ['TT DMM', 'TT Outer', 'MT', 'HoReCa'], idx);
    expect(r.byChannel).toEqual({ 'TT DMM': { CSD_CANS150: 300 }, 'TT Outer': { CSD_CANS150: 200 }, MT: { CSD_CANS150: 150 } });
    expect(r.abc).toEqual({ CSD_CANS150: 650 });
    expect(r.checks.some((c) => /HoReCa/.test(c.text))).toBe(true);
    expect(sheetMonth({ sheet: 'Oct-26', data: [] })).toBe('2026-10');
  });

  it('sales: wide layout with mixed month headers, and the long layout', () => {
    const wide = parseSales([
      ['Route Code', 'Product Category', 'Sales Target Category', '2026-07', 202608, 'Sep-26'],
      ['R1', 'CSD', 'CSD_CANS150', 10, 20, 30],
      ['R1', 'CSD', 'CSD_CANS150', 1, 1, 1],
    ], idx, new Set(['R1']));
    expect(wide.data).toEqual({ '2026-07': { R1: { CSD_CANS150: 11 } }, '2026-08': { R1: { CSD_CANS150: 21 } }, '2026-09': { R1: { CSD_CANS150: 31 } } });
    const long = parseSales([['Route Code', 'Sales Target Category', 'Period', 'Cases'], ['R2', 'AquafinA_330', 202609, 7]], idx);
    expect(long.layout).toBe('long');
    expect(long.data).toEqual({ '2026-09': { R2: { AquafinA_330: 7 } } });
  });

  it('AOP from every AOP sheet, previous targets with salesman', () => {
    const aop = parseAop([{ sheet: 'AOP 2026', data: [['Period', 'Sales Target Category', 'AOP Cases', 'NR/Case'], [202610, 'CSD_CANS150', 100, 2.5]] }, { sheet: 'Notes', data: [] }], idx);
    expect(aop.byMonth).toEqual({ '2026-10': { CSD_CANS150: { cases: 100, nr: 2.5 } } });
    const prev = parsePrevTargets([['Period', 'Delivery System', 'Route Code', 'Salesman ID', 'Sales Target Category', 'Cases'], [202609, 'TT DMM', 'R1', 'S1', 'CSD_CANS150', 9]], idx);
    expect(prev.data['2026-09']).toEqual({ R1: { CSD_CANS150: 9 } });
    expect(prev.extra['2026-09']!.R1).toEqual({ salesmanId: 'S1', deliverySystem: 'TT DMM' });
  });
});

const org: Org = {
  depts: [
    { id: 1, code: 'TT', name: 'TT', sort: 0, channels: [{ channel: 'TT DMM', grp: 'TT' }] },
    { id: 2, code: 'MT', name: 'MT', sort: 1, channels: [{ channel: 'MT', grp: 'MT' }, { channel: 'MT SSV', grp: 'MT' }] },
  ],
  nodes: [
    { id: 10, deptId: 1, parentId: null, name: 'TT Head', managerUserId: null, managerName: null },
    { id: 11, deptId: 1, parentId: 10, name: 'Mgr', managerUserId: null, managerName: null },
    { id: 12, deptId: 1, parentId: 10, name: 'Empty team', managerUserId: null, managerName: null },
    { id: 20, deptId: 2, parentId: null, name: 'MT Head', managerUserId: null, managerName: null },
  ],
  leaves: [
    { id: 1, deptId: 1, nodeId: 11, routeCode: 'R1', deliverySystem: 'TT DMM', label: 'R1' },
    { id: 2, deptId: 1, nodeId: 11, routeCode: 'R2', deliverySystem: 'TT DMM', label: 'R2' },
    { id: 3, deptId: 2, nodeId: 20, routeCode: 'M1', deliverySystem: 'MT', label: 'M1' },
    { id: 4, deptId: 2, nodeId: 20, routeCode: 'M2', deliverySystem: 'MT SSV', label: 'M2' },
  ],
  packs: [
    { code: 'CSD_CANS150', grp: 'CSD', active: true, sort: 1 },
    { code: 'AquafinA_330', grp: 'Water', active: true, sort: 2 },
  ],
};
const sales = {
  '2026-07': { R1: { CSD_CANS150: 30 }, M1: { CSD_CANS150: 60 } },
  '2026-08': { R1: { CSD_CANS150: 30 }, R2: { CSD_CANS150: 30 }, M1: { CSD_CANS150: 60 } },
  '2026-09': { R1: { CSD_CANS150: 50 }, R2: { CSD_CANS150: 10 }, M1: { CSD_CANS150: 40 }, M2: { AquafinA_330: 10 } },
};

describe('cycle compute', () => {
  it('maps routes to channels by delivery system', () => {
    expect(routeIndex(org).get('M2')).toEqual({ deptId: 2, nodeId: 20, channel: 'MT SSV' });
  });

  it('sales views: "Presell- MT" goes to the MT channel; a delivery system naming no channel stays unassigned', () => {
    const o: Org = { ...org, leaves: [...org.leaves,
      { id: 5, deptId: 2, nodeId: 20, routeCode: 'M3', deliverySystem: 'Presell- MT', label: 'M3' },
      { id: 6, deptId: 2, nodeId: 20, routeCode: 'M4', deliverySystem: 'Presell - MT SSV', label: 'M4' },
      { id: 7, deptId: 2, nodeId: 20, routeCode: 'M5', deliverySystem: 'Wholesale', label: 'M5' }] };
    const key = salesChannelKey(o);
    expect(key('M3')).toBe('2\u0000MT');
    expect(key('M4')).toBe('2\u0000MT SSV');
    expect(key('M1')).toBe('2\u0000MT');
    expect(key('M5')?.startsWith('2\u0000')).toBe(true);
    expect(key('M5')).not.toMatch(/MT/);
    expect(key('nope')).toBeNull();
  });

  it('starting New Target: first source found wins', () => {
    const cats = new Map([['CSD_CANS150', 'CSD' as const], ['AquafinA_330', 'Water' as const]]);
    const base = { newTarget: null, fyTarget: {}, aop: {}, deptChannel: {}, prevTargets: {}, sales };
    expect(startNewTarget('2026-10', { ...base, newTarget: { mode: 'pack', byPack: { CSD_CANS150: 7 } } }, cats)).toEqual({ nt: { CSD_CANS150: 7 }, source: 'uploaded' });
    expect(startNewTarget('2026-10', { ...base, fyTarget: { '2026-10': { CSD_CANS150: 8 } } }, cats).source).toBe('fy_target');
    const aop = startNewTarget('2026-10', { ...base, aop: { '2026-10': { CSD_CANS150: { cases: 100, nr: null } }, '2026-09': { CSD_CANS150: { cases: 50, nr: null } } }, prevTargets: { '2026-09': { R1: { CSD_CANS150: 60 } } } }, cats);
    expect(aop).toEqual({ nt: { CSD_CANS150: 120 }, source: 'aop_ratio' });
    expect(startNewTarget('2026-10', { ...base, prevTargets: { '2026-09': { R1: { CSD_CANS150: 60 } } } }, cats).source).toBe('pago_target');
    // average of the company total over Jul-Sep: (90 + 120 + 100) / 3
    expect(startNewTarget('2026-10', base, cats).nt.CSD_CANS150).toBe(103);
  });

  it('default department split adds up to the New Target per pack, then channels', () => {
    const r = defaultDeptSplit({
      period: '2026-10', nt: { CSD_CANS150: 1000, AquafinA_330: 50 }, org, sales, avgMonths: ['2026-07', '2026-08', '2026-09'],
      deptChannel: { '2026-09': { MT: { AquafinA_330: 1 }, 'MT SSV': { AquafinA_330: 3 } } },
    });
    const sum = (p: string) => Object.values(r.dm).reduce((s, ch) => s + Object.values(ch).reduce((a, g) => a + (g[p] ?? 0), 0), 0);
    expect(sum('CSD_CANS150')).toBe(1000);
    expect(sum('AquafinA_330')).toBe(50);
    expect(r.basis.CSD_CANS150).toBe('pack_sales');
    // Water: only MT has sales (M2, PAGO) -> all to MT, channels by PAGO channel target 1:3 (tie to the larger)
    expect(r.dm['2']).toMatchObject({ MT: { AquafinA_330: 12 }, 'MT SSV': { AquafinA_330: 38 } });
  });

  it('a channel with no previous target in a category gets a share (by its sales, else as in its other categories)', () => {
    const base = { period: '2026-10', nt: { AquafinA_330: 50 }, org, sales, avgMonths: ['2026-07', '2026-08', '2026-09'], deptChannel: { '2026-09': { MT: { AquafinA_330: 4 }, 'MT SSV': { CSD_CANS150: 3 } } } };
    // No Water target for MT SSV, no channel sales: the channels' shares of all their previous targets (4:3, as in CSD).
    expect(defaultDeptSplit(base).dm['2']).toMatchObject({ MT: { AquafinA_330: 29 }, 'MT SSV': { AquafinA_330: 21 } });
    // MT SSV sold Water in PAGO (assigned people): the Water cases split by the channels' PAGO sales.
    const r = defaultDeptSplit({ ...base, chanSales: { '2\u0000MT': { AquafinA_330: 30 }, '2\u0000MT SSV': { AquafinA_330: 20 } } });
    expect(r.dm['2']).toMatchObject({ MT: { AquafinA_330: 30 }, 'MT SSV': { AquafinA_330: 20 } });
  });

  it('customer segments split the MT Head: Modern Trade -> MT, Self Service -> MT SSV, Wholesale -> MT Bulk', () => {
    const o: Org = { ...org, depts: [org.depts[0]!, { ...org.depts[1]!, channels: [...org.depts[1]!.channels, { channel: 'MT Bulk', grp: 'MT' }] }] };
    const routes = { R1: { CSD_CANS150: 9 }, M1: { CSD_CANS150: 10 }, V9: { CSD_CANS150: 7 }, X1: { CSD_CANS150: 4 } };
    const seg = {
      R1: { 'Food Service': { CSD_CANS150: 9 } },
      M1: { 'Modern Trade': { CSD_CANS150: 6 }, 'Self Service': { CSD_CANS150: 4 } },
      V9: { Wholesale: { CSD_CANS150: 7 } },
      X1: { Groceries: { CSD_CANS150: 4 } },
    };
    const adj = segmentAdjust(o, routes, seg)!;
    // M1 leaves its MT key and splits by segment; V9 (no hierarchy, Wholesale) is MT Bulk; TT and X1 (not an MT segment) stay out.
    expect(adj).toEqual({ '2\u0000MT': { CSD_CANS150: -10 + 6 }, '2\u0000MT SSV': { CSD_CANS150: 4 }, '2\u0000MT Bulk': { CSD_CANS150: 7 } });
    expect(segmentAdjust(org, routes, seg)).toBeNull();
    // The Admin merges Wholesale into MT and counts Groceries as MT Bulk.
    const adj2 = segmentAdjust({ ...o, segMap: { Wholesale: 'MT', Groceries: 'MT Bulk' } }, routes, seg)!;
    expect(adj2).toEqual({ '2\u0000MT': { CSD_CANS150: -10 + 6 + 7 }, '2\u0000MT SSV': { CSD_CANS150: 4 }, '2\u0000MT Bulk': { CSD_CANS150: 4 } });
  });

  it('the MT Head is found whatever the order of its channel names (SSV MT, Bulk MT)', () => {
    const o: Org = { ...org, depts: [org.depts[0]!, { ...org.depts[1]!, channels: [{ channel: 'MT', grp: 'MT' }, { channel: 'SSV MT', grp: 'MT' }, { channel: 'Bulk MT', grp: 'MT' }] }] };
    expect(mtChannelRole('SSV MT')).toBe('MT SSV');
    expect(mtChannelRole('Modern Trade Wholesale')).toBe('MT Bulk');
    expect(mtChannelRole('TT')).toBeNull();
    const sh = segmentHead(o)!;
    expect([sh.id, sh.chan('MT SSV'), sh.chan('MT Bulk')]).toEqual([2, 'SSV MT', 'Bulk MT']);
    const adj = segmentAdjust(o, { M1: { CSD_CANS150: 10 } }, { M1: { 'Self Service in Modern Trade': { CSD_CANS150: 4 }, 'Modern Trade Wholesale': { CSD_CANS150: 6 } } })!;
    expect(adj['2\u0000SSV MT']).toEqual({ CSD_CANS150: 4 });
    expect(adj['2\u0000Bulk MT']).toEqual({ CSD_CANS150: 6 });
  });

  it('the MT Head splits between its channels by the segment sales contribution, not previous targets', () => {
    const r = defaultDeptSplit({
      period: '2026-10', nt: { AquafinA_330: 50 }, org, sales, avgMonths: ['2026-07', '2026-08', '2026-09'],
      deptChannel: { '2026-09': { MT: { AquafinA_330: 4 }, 'MT SSV': { AquafinA_330: 1 } } },
      segContrib: { '2\u0000MT': { AquafinA_330: 20 }, '2\u0000MT SSV': { AquafinA_330: 30 } },
    });
    expect(r.dm['2']).toMatchObject({ MT: { AquafinA_330: 20 }, 'MT SSV': { AquafinA_330: 30 } });
  });

  it('the Admin calculator keeps the channel targets: each manager under the Head gets their channels first', () => {
    const o: Org = {
      depts: [{ id: 2, code: 'MT', name: 'MT', sort: 0, channels: [{ channel: 'MT', grp: 'MT' }, { channel: 'MT SSV', grp: 'MT' }, { channel: 'MT Bulk', grp: 'MT' }] }],
      nodes: [
        { id: 20, deptId: 2, parentId: null, name: 'Head', managerUserId: null, managerName: null },
        { id: 21, deptId: 2, parentId: 20, name: 'Walid', managerUserId: null, managerName: null },
        { id: 22, deptId: 2, parentId: 20, name: 'Virtual', managerUserId: null, managerName: null },
      ],
      leaves: [
        { id: 1, deptId: 2, nodeId: 21, routeCode: 'W1', deliverySystem: 'Presell- MT', label: 'W1' },
        { id: 2, deptId: 2, nodeId: 22, routeCode: 'V1', deliverySystem: 'Presell- MT', label: 'V1' },
      ],
      packs: [{ code: 'CSD_CANS150', grp: 'CSD', active: true, sort: 1 }],
    };
    // By sales Virtual would get 1/3 (300 of 900); by channel it gets MT Bulk (210) and Walid MT + MT SSV (385).
    const sales = { '2026-09': { W1: { CSD_CANS150: 600 }, V1: { CSD_CANS150: 300 } } };
    const extra = { '2026-09': { W1: { seg: { 'Modern Trade': { CSD_CANS150: 500 }, 'Self Service': { CSD_CANS150: 100 } } }, V1: { seg: { Wholesale: { CSD_CANS150: 300 } } } } };
    const channelTarget = { '2': { MT: { CSD_CANS150: 300 }, 'MT SSV': { CSD_CANS150: 85 }, 'MT Bulk': { CSD_CANS150: 210 } } };
    const fx = channelFixed({ org: o, dept: { '2': { CSD_CANS150: 595 } }, channelTarget, sales, extra, months: ['2026-09'] });
    expect(fx).toEqual({ 'n:21': { CSD_CANS150: 385 }, 'n:22': { CSD_CANS150: 210 } });
    const r = calculate({ org: o, dept: { '2': { CSD_CANS150: 595 } }, sales, avgMonths: ['2026-09'], routeTargets: {}, fixed: fx, period: '2026-10' });
    expect(r.depts[0]!.routes).toEqual({ W1: { CSD_CANS150: 385 }, V1: { CSD_CANS150: 210 } });
  });

  it('department sales totals: Total MT takes the MT, MT SSV and MT Bulk segments (Key Account ratio)', () => {
    const o: Org = { ...org, depts: [org.depts[0]!, { ...org.depts[1]!, channels: [...org.depts[1]!.channels, { channel: 'MT Bulk', grp: 'MT' }] }] };
    const routes = { R1: { CSD_CANS150: 9 }, M1: { CSD_CANS150: 10 }, V9: { CSD_CANS150: 7 }, X1: { CSD_CANS150: 4 } };
    const extra = { M1: { seg: { 'Modern Trade': { CSD_CANS150: 6 }, 'Self Service': { CSD_CANS150: 4 } } }, V9: { seg: { Wholesale: { CSD_CANS150: 7 } } } };
    const t = deptSalesTotals(o, routes, extra);
    // MT: M1 (10) + V9 (7, Wholesale with no hierarchy -> MT Bulk); TT: R1 (9).
    expect(t.get(2)).toBe(17);
    expect(t.get(1)).toBe(9);
  });

  it('sales file: the Customer Segment column is kept by route', () => {
    const r = parseSales([
      ['Product Category', 'HOD Name', 'Route Code', 'Customer Segment', 'Sales Target Category', '2025-12'],
      ['CSD', 'A', 'M1', 'Modern Trade', 'CSD_CANS150', 6],
      ['CSD', 'A', 'M1', 'Self Service', 'CSD_CANS150', 4],
    ], idx);
    expect(r.data['2025-12']).toEqual({ M1: { CSD_CANS150: 10 } });
    expect(r.seg?.['2025-12']).toEqual({ M1: { 'Modern Trade': { CSD_CANS150: 6 }, 'Self Service': { CSD_CANS150: 4 } } });
  });

  it('share of mix rows per department with channel sub-rows', () => {
    const rows = somRows({ period: '2026-10', org, sales, avgMonths: ['2026-07', '2026-08', '2026-09'], cat: 'CSD' });
    expect(rows.map((r) => r.label)).toEqual(['TT', 'MT', 'MT', 'MT SSV']);
    expect(rows[0]!.somPago).toBeCloseTo(0.6);
  });

  it('calculator cascades to routes and reconciles', () => {
    const dept = { '1': { CSD_CANS150: 101 } };
    const { depts } = calculate({ org, dept, sales, avgMonths: ['2026-07', '2026-08', '2026-09'], routeTargets: {} });
    expect(Object.values(depts[0]!.routes).reduce((s, g) => s + (g.CSD_CANS150 ?? 0), 0)).toBe(101);
    // A node with no route under it gets nothing and is never taken for a route.
    expect(Object.keys(depts[0]!.routes).sort()).toEqual(['R1', 'R2']);
    expect(reconciliation(org, dept, depts, null).ok).toBe(true);
  });

  it('CD rows carry the workbook subtotals', () => {
    const cats = new Map([['CSD_CANS150', 'CSD' as const], ['CSD_PET2250', 'CSD' as const], ['AquafinA_330', 'Water' as const], ['LIT_PET500', 'LRB-Others' as const]]);
    const labels = cdRows(['CSD_CANS150', 'CSD_PET2250', 'AquafinA_330', 'LIT_PET500'], cats).map((r) => (r.kind === 'sub' ? r.label : r.pack));
    expect(labels).toEqual(['CSD_CANS150', 'Total CANS', 'Total SSNR', 'CSD_PET2250', 'Total MSPET', 'Total CSD',
      'AquafinA_330', 'Total Water', 'LIT_PET500', 'Total LIT', 'Total LRB-Others', 'Total LRB']);
  });

  it('every pack list follows the department file: Propel under GATORADE, Rockstar under Total ROCKSTAR, PET2000+ in Total MSPET', () => {
    const packs = ['Rockstar_250', 'Propel', 'CSD_PET2000+', 'GATORADE', 'Britvic_300', 'Rockstar_185', 'CSD_PET1000', 'Sting Energy_185', 'MPLUS_NRB300', 'Pepsi Tret'];
    const cats = new Map(packs.map((p) => [p, (p.startsWith('CSD') ? 'CSD' : 'LRB-Others') as 'CSD' | 'LRB-Others']));
    const labels = cdRows(packs, cats).map((r) => (r.kind === 'sub' ? r.label : r.pack));
    expect(labels).toEqual(['CSD_PET1000', 'CSD_PET2000+', 'Total MSPET', 'Total CSD', 'GATORADE', 'Propel', 'Total Gatorade', 'MPLUS_NRB300',
      'Rockstar_185', 'Rockstar_250', 'Total ROCKSTAR', 'Sting Energy_185', 'Total Sting Energy', 'Total Energy', 'Britvic_300', 'Total Britvic',
      'Pepsi Tret', 'Total LRB-Others', 'Total LRB']);
    expect(inPackOrder(['Propel', 'Rockstar_185', 'GATORADE'], [])).toEqual(['GATORADE', 'Propel', 'Rockstar_185']);
    // The pack master's order (from the uploaded file) wins.
    expect(inPackOrder(['Propel', 'X', 'GATORADE'], ['X', 'GATORADE', 'Propel'])).toEqual(['X', 'GATORADE', 'Propel']);
  });
});

describe('file layouts', () => {
  it('a plain list of packs is not a layout to follow; a file with its Total rows is', async () => {
    const { hasLayout } = await import('../../src/shared/calc/packOrder');
    expect(hasLayout([{ p: 'A' }, { p: 'B' }, { t: 'Total LRB', of: ['A', 'B'] }])).toBe(false);
    expect(hasLayout([{ p: 'A' }, { t: 'Total CANS', of: ['A'] }, { p: 'B' }, { t: 'Total Water', of: ['B'] }])).toBe(true);
    expect(hasLayout(undefined)).toBe(false);
  });
});

describe('packs with sales and no target', () => {
  it('are kept at 0 (master packs only), targets stay', () => {
    const sales = { '2026-11': { r1: { A: 5, B: 3, X: 1 } }, '2025-12': { r2: { C: 2, D: 0 } } };
    const nt = withSalesPacks({ A: 10 }, sales, ['2026-11', '2025-12'], (p) => p !== 'X');
    expect(nt).toEqual({ A: 10, B: 0, C: 0 });
  });
  it('segments map to the MT channels', () => {
    expect(segmentChannel('Modern Trade')).toBe('MT');
    expect(segmentChannel('Hyper Market')).toBe('MT');
    expect(segmentChannel('Self Service')).toBe('MT SSV');
    expect(segmentChannel('Wholesale')).toBe('MT Bulk');
    expect(segmentChannel('Grocery')).toBeNull();
  });
  it("the Admin's segment choices win over the names: merged, moved, or left out of MT", () => {
    const segMap = { wholesale: 'MT', ' Grocery ': 'MT Bulk', 'Self Service': 'none' };
    expect(segmentChannel('Wholesale', { segMap })).toBe('MT');
    expect(segmentChannel('grocery', { segMap })).toBe('MT Bulk');
    expect(segmentChannel('Self Service', { segMap })).toBeNull();
    expect(segmentChannel('Modern Trade', { segMap })).toBe('MT');
    expect(segmentChannel('Wholesale', { segMap: {} })).toBe('MT Bulk');
  });
});

describe('balancePacks', () => {
  const cols: [string, string][] = [['1', 'TT'], ['2', 'MT'], ['2', 'MT SSV']];
  it('each pack adds up to its target and each column keeps its total', () => {
    // Columns typed: TT 600, MT 300, MT SSV 100 = 1,000 = A 700 + B 300, but the packs are off.
    const dm = { '1': { TT: { A: 500, B: 100 } }, '2': { MT: { A: 250, B: 50 }, 'MT SSV': { A: 90, B: 10 } } };
    expect(balancePacks(dm, ['A', 'B'], cols, { A: 700, B: 300 })).toBe(true);
    const row = (p: 'A' | 'B') => dm['1'].TT[p] + dm['2'].MT[p] + dm['2']['MT SSV'][p];
    expect(row('A')).toBe(700);
    expect(row('B')).toBe(300);
    expect(dm['1'].TT.A + dm['1'].TT.B).toBe(600);
    expect(dm['2'].MT.A + dm['2'].MT.B).toBe(300);
    expect(dm['2']['MT SSV'].A + dm['2']['MT SSV'].B).toBe(100);
    for (const g of [dm['1'].TT, dm['2'].MT, dm['2']['MT SSV']]) for (const v of Object.values(g)) expect(v).toBeGreaterThanOrEqual(0);
  });
  it('does nothing while the Remaining is not 0', () => {
    const dm = { '1': { TT: { A: 500 } }, '2': { MT: { A: 100 }, 'MT SSV': { A: 0 } } };
    expect(balancePacks(dm, ['A'], cols, { A: 700 })).toBe(false);
    expect(dm['1'].TT.A).toBe(500);
  });
  it('a column with no cases in a pack stays at 0 in it when the packs can balance without it', () => {
    // MT Bulk (MT SSV here) never had pack B: it keeps 0 in B, its total all in A.
    const dm = { '1': { TT: { A: 300, B: 300 } }, '2': { MT: { A: 200, B: 100 }, 'MT SSV': { A: 100, B: 0 } } };
    expect(balancePacks(dm, ['A', 'B'], cols, { A: 650, B: 350 }, [600, 300, 100])).toBe(true);
    expect(dm['2']['MT SSV'].B).toBe(0);
    expect(dm['2']['MT SSV'].A).toBe(100);
    expect(dm['1'].TT.A + dm['2'].MT.A + dm['2']['MT SSV'].A).toBe(650);
    expect(dm['1'].TT.B + dm['2'].MT.B + dm['2']['MT SSV'].B).toBe(350);
  });
  it('a pack with no cases yet takes a share where the columns need it', () => {
    const dm: Record<string, Record<string, Record<string, number>>> = { '1': { TT: { A: 400, B: 0 } }, '2': { MT: { A: 100 }, 'MT SSV': { A: 0 } } };
    expect(balancePacks(dm, ['A', 'B'], cols, { A: 300, B: 200 })).toBe(true);
    expect(dm['1']!.TT!.A! + dm['2']!.MT!.A! + (dm['2']!['MT SSV']!.A ?? 0)).toBe(300);
    expect(dm['1']!.TT!.B! + (dm['2']!.MT!.B ?? 0) + (dm['2']!['MT SSV']!.B ?? 0)).toBe(200);
    expect(dm['1']!.TT!.A! + dm['1']!.TT!.B!).toBe(400);
  });
});

describe('keepCategoryTotals', () => {
  it('a new split moves only the packs: each column keeps its category total', () => {
    const cols: [string, string][] = [['1', 'TT'], ['2', 'MT']];
    const old = { '1': { TT: { A: 600, B: 100, W: 50 } }, '2': { MT: { A: 100, B: 200, W: 50 } } }; // CSD: TT 700, MT 300
    const next = { '1': { TT: { A: 300, B: 250, W: 80 } }, '2': { MT: { A: 400, B: 50, W: 20 } } };
    const nt = { A: 700, B: 300, W: 100 };
    keepCategoryTotals(next, old, nt, cols, (p) => (p === 'W' ? 'Water' : 'CSD'), (p) => (p === 'W' ? 'Water' : 'CSD'));
    expect(next['1'].TT.A + next['1'].TT.B).toBe(700);
    expect(next['2'].MT.A + next['2'].MT.B).toBe(300);
    expect(next['1'].TT.A + next['2'].MT.A).toBe(700);
    expect(next['1'].TT.B + next['2'].MT.B).toBe(300);
    expect(next['1'].TT.W).toBe(50);
    expect(next['2'].MT.W).toBe(50);
  });

  it('a category whose totals do not add up to its target keeps each column total; the packs show the gap', () => {
    const cols: [string, string][] = [['1', 'TT'], ['2', 'MT']];
    // CSD typed: TT 900, MT 300 = 1,200 against a target of 1,000.
    const old = { '1': { TT: { A: 800, B: 100 } }, '2': { MT: { A: 100, B: 200 } } };
    const next = { '1': { TT: { A: 300, B: 250 } }, '2': { MT: { A: 400, B: 50 } } };
    const nt = { A: 700, B: 300 };
    keepCategoryTotals(next, old, nt, cols, () => 'CSD', () => 'CSD');
    expect(next['1'].TT.A + next['1'].TT.B).toBe(900);
    expect(next['2'].MT.A + next['2'].MT.B).toBe(300);
    // TT's 900 by the new split's TT weights (300 : 250).
    expect(next['1'].TT.A).toBe(491);
  });
});

describe('keepCategoryTotals twice', () => {
  it('gives the same numbers the second time (pressing the button again changes nothing)', () => {
    const cols: [string, string][] = [['1', 'TT'], ['2', 'MT'], ['2', 'MT SSV']];
    const seed = { '1': { TT: { A: 330, B: 120, C: 51 } }, '2': { MT: { A: 210, B: 95, C: 17 }, 'MT SSV': { A: 160, B: 85, C: 32 } } };
    const old = { '1': { TT: { A: 400, B: 100, C: 50 } }, '2': { MT: { A: 200, B: 100, C: 0 }, 'MT SSV': { A: 100, B: 100, C: 50 } } };
    const nt = { A: 700, B: 300, C: 100 };
    const cat = () => 'CSD';
    const sub = (p: string) => (p === 'C' ? 'PMIX' : 'SSNR');
    const once = structuredClone(seed);
    keepCategoryTotals(once, old, nt, cols, cat, sub);
    const twice = structuredClone(seed);
    keepCategoryTotals(twice, once, nt, cols, cat, sub);
    expect(twice).toEqual(once);
  });
});

describe('keepCategoryTotals from a category-level change', () => {
  it('the second press gives the same numbers when the sub categories did not add up before', () => {
    const cols: [string, string][] = [['1', 'TT'], ['2', 'MT'], ['2', 'MT SSV']];
    const seed = { '1': { TT: { A: 330, B: 120, C: 51 } }, '2': { MT: { A: 210, B: 95, C: 17 }, 'MT SSV': { A: 160, B: 85, C: 32 } } };
    // Category totals add up (1,100) but the sub categories don't (C typed off).
    const old = { '1': { TT: { A: 420, B: 100, C: 30 } }, '2': { MT: { A: 200, B: 100, C: 0 }, 'MT SSV': { A: 100, B: 100, C: 50 } } };
    const nt = { A: 700, B: 300, C: 100 };
    const cat = () => 'CSD';
    const sub = (p: string) => (p === 'C' ? 'PMIX' : 'SSNR');
    const once = structuredClone(seed);
    keepCategoryTotals(once, old, nt, cols, cat, sub);
    expect(once['1'].TT.A + once['1'].TT.B + once['1'].TT.C).toBe(550);
    const twice = structuredClone(seed);
    keepCategoryTotals(twice, once, nt, cols, cat, sub);
    expect(twice).toEqual(once);
    const thrice = structuredClone(seed);
    keepCategoryTotals(thrice, twice, nt, cols, cat, sub);
    expect(thrice).toEqual(once);
  });
});

describe('checkHierarchy', () => {
  it('flags missing, disabled, renamed and shared accounts, and lists accounts linked to nobody', async () => {
    const { checkHierarchy } = await import('../../src/web/cycle/hierarchyCheck');
    const person = (nodeId: number, name: string, position: 'head' | 'manager' | 'supervisor', userId: number | null, ws: 'ops' | 'ka' = 'ops', routes = 3) =>
      ({ position, nodeId, name, deptId: 1, dept: 'D', parent: null, userId, routes, ws });
    const acct = (id: number, name: string, status: 'active' | 'disabled' | 'norole', employeeId: string | null = 'E1') =>
      ({ id, username: `u${id}`, name, role: 'manager' as const, active: status !== 'disabled', roles: [], status, firstPw: null, lastLogin: null, position: null, employeeId, email: null });
    const people = [
      person(1, 'Ali', 'head', 1), person(2, 'Sara', 'manager', 2), person(3, 'Omar', 'supervisor', null),
      person(4, 'Mona', 'supervisor', 3), person(5, 'Mona B', 'supervisor', 3, 'ops', 0), person(6, 'KA Top', 'head', null, 'ka'),
      { position: 'cd' as const, nodeId: null, name: 'CD', deptId: null, dept: null, parent: null, userId: 9, routes: 0 },
    ];
    const accounts = [acct(1, ' ali ', 'active'), acct(2, 'Sarah', 'active', null), acct(3, 'Mona', 'disabled'), acct(4, 'Gone', 'norole'), acct(9, 'CD', 'active')];
    const r = checkHierarchy(people, accounts);
    const of = (n: number) => r.rows.find((x) => x.p.nodeId === n)!.issues;
    expect(of(1)).toEqual([]);
    expect(of(2)).toEqual(['nameDiff', 'noEmpId']);
    expect(of(3)).toEqual(['noAccount']);
    expect(of(4)).toEqual(['disabled', 'shared']);
    expect(of(5)).toEqual(['disabled', 'nameDiff', 'noRoutes', 'shared']);
    expect(of(6)).toEqual([]);
    expect(r.orphans.map((a) => a.username)).toEqual(['u4']);
    expect(r.noCd).toBe(false);
  });
});

describe('split by (PAGO + average sales) ÷ 2', () => {
  it('splits a category as in the Excel: CSD 554,964 between three supervisors', async () => {
    const { mixWeight, splitByWeights } = await import('../../src/web/cycle/split');
    const w = [{ avg: 222615, pago: 208102 }, { avg: 191799, pago: 175399 }, { avg: 233659, pago: 215206 }].map(mixWeight);
    expect(w).toEqual([215358.5, 183599, 224432.5]);
    const per = splitByWeights(554964, w, [0, 0, 0]);
    expect(per).toEqual([191720, 163446, 199798]);
    expect(per.reduce((a, b) => a + b, 0)).toBe(554964);
  });
  it('falls back to the cases now, then evenly', async () => {
    const { splitByWeights } = await import('../../src/web/cycle/split');
    expect(splitByWeights(100, [0, 0], [30, 10])).toEqual([75, 25]);
    expect(splitByWeights(10, [0, 0], [0, 0])).toEqual([5, 5]);
  });
});

describe('Admin calculate like the teams (category first, contribution)', () => {
  it('a route gets no target in a pack it never sold; the category splits by (PAGO + avg) / 2', () => {
    const o: Org = { ...org, packs: [...org.packs, { code: 'CSD_PET1000', grp: 'CSD', active: true, sort: 3 }] };
    const s = {
      '2026-07': { R1: { CSD_CANS150: 30, CSD_PET1000: 30 }, R2: { CSD_CANS150: 20 } },
      '2026-08': { R1: { CSD_CANS150: 30, CSD_PET1000: 30 }, R2: { CSD_CANS150: 20 } },
      '2026-09': { R1: { CSD_CANS150: 30, CSD_PET1000: 30 }, R2: { CSD_CANS150: 60 } },
    };
    const dept = { '1': { CSD_CANS150: 120, CSD_PET1000: 60 } };
    const months = ['2026-07', '2026-08', '2026-09'];
    const r = calculate({ org: o, dept, sales: s, avgMonths: months, routeTargets: {}, period: '2026-10' });
    const routes = r.depts[0]!.routes;
    expect(routes.R2?.CSD_PET1000 ?? 0).toBe(0);
    expect((routes.R1?.CSD_CANS150 ?? 0) + (routes.R2?.CSD_CANS150 ?? 0)).toBe(120);
    expect((routes.R1?.CSD_PET1000 ?? 0) + (routes.R2?.CSD_PET1000 ?? 0)).toBe(60);
    // CSD contribution: R1 (60 + 60) / 2 = 60, R2 (avg 33.3 + PAGO 60) / 2 = 46.7 -> 180 x 60 / 106.7 = 101.
    expect(Object.values(routes.R1 ?? {}).reduce((a, b) => a + b, 0)).toBe(101);
    // Average sales only: R1 60, R2 33.3 -> 180 x 60 / 93.3 = 116.
    const a = calculate({ org: o, dept, sales: s, avgMonths: months, routeTargets: {}, period: '2026-10', method: 'avg' });
    expect(Object.values(a.depts[0]!.routes.R1 ?? {}).reduce((x, y) => x + y, 0)).toBe(116);
  });
});

describe('uploaded split by department & channel', () => {
  it('is kept as uploaded, even for a channel with no sales of the pack', () => {
    const s = { '2026-09': { M1: { CSD_CANS150: 50 } } };
    const up = { 'TT DMM': { CSD_CANS150: 300 }, MT: { CSD_CANS150: 100 }, 'MT SSV': { CSD_CANS150: 600 } };
    const r = defaultDeptSplit({ period: '2026-10', nt: { CSD_CANS150: 1000 }, org, sales: s, avgMonths: ['2026-07', '2026-08', '2026-09'], deptChannel: {}, uploadedByChannel: up });
    expect(r.dm['2']?.['MT SSV']?.CSD_CANS150).toBe(600);
    expect(r.dm['2']?.MT?.CSD_CANS150).toBe(100);
    expect(r.dm['1']?.['TT DMM']?.CSD_CANS150).toBe(300);
  });
});

describe('Sum Sales', () => {
  // R2 has no sales in July: its average skips the month (40), its sum does not (80).
  const o: Org = { ...org, packs: [...org.packs, { code: 'CSD_PET1000', grp: 'CSD', active: true, sort: 3 }] };
  const s = {
    '2026-07': { R1: { CSD_CANS150: 60 } },
    '2026-08': { R1: { CSD_CANS150: 60 }, R2: { CSD_CANS150: 20 } },
    '2026-09': { R1: { CSD_CANS150: 60 }, R2: { CSD_CANS150: 60 } },
  };
  const months = ['2026-07', '2026-08', '2026-09'];
  it('Admin calculate: contribution = total sales of the months ÷ the parent total', () => {
    const dept = { '1': { CSD_CANS150: 180 } };
    const tot = (m: 'avg' | 'sum') => Object.values(calculate({ org: o, dept, sales: s, avgMonths: months, routeTargets: {}, period: '2026-10', method: m }).depts[0]!.routes.R1 ?? {}).reduce((a, b) => a + b, 0);
    // Sum: 180 / 260 x 180 = 124.6 -> 125; average: 60 / 100 x 180 = 108 (unchanged formula).
    expect(tot('sum')).toBe(125);
    expect(tot('avg')).toBe(108);
  });
});

describe('categoryFirstSplit', () => {
  it('splits each category between the Heads by (PAGO + Avg) ÷ 2 of the category, then balances the packs', async () => {
    const { categoryFirstSplit, defaultDeptSplit: dds } = await import('../../src/web/cycle/compute');
    const o: Org = { ...org, packs: [...org.packs, { code: 'CSD_PET1000', grp: 'CSD', active: true, sort: 3 }] };
    const s = {
      '2026-07': { R1: { CSD_CANS150: 30 }, M1: { CSD_PET1000: 10 } },
      '2026-08': { R1: { CSD_CANS150: 30 }, M1: { CSD_PET1000: 10 } },
      '2026-09': { R1: { CSD_CANS150: 30 }, M1: { CSD_PET1000: 10 } },
    };
    const nt = { CSD_CANS150: 600, CSD_PET1000: 400 };
    const r = dds({ period: '2026-10', nt, org: o, sales: s, avgMonths: ['2026-07', '2026-08', '2026-09'], deptChannel: {} });
    expect(categoryFirstSplit({ dm: r.dm, nt, org: o, sales: s, period: '2026-10', avgMonths: ['2026-07', '2026-08', '2026-09'] })).toBe(true);
    const dept = (d: string) => Object.values(r.dm[d] ?? {}).reduce((a, g) => a + (g.CSD_CANS150 ?? 0) + (g.CSD_PET1000 ?? 0), 0);
    // CSD weights: TT (30 + 30) / 2 = 30, MT (10 + 10) / 2 = 10 -> 750 / 250 of 1,000.
    expect([dept('1'), dept('2')]).toEqual([750, 250]);
    const pack = (p: string) => Object.values(r.dm).reduce((a, ch) => a + Object.values(ch).reduce((b, g) => b + (g[p] ?? 0), 0), 0);
    expect([pack('CSD_CANS150'), pack('CSD_PET1000')]).toEqual([600, 400]);
  });

  it('a channel gets no target in a pack it never sold and had no PAGO target for', async () => {
    const { categoryFirstSplit, defaultDeptSplit: dds } = await import('../../src/web/cycle/compute');
    const o: Org = { ...org, packs: [...org.packs, { code: 'CSD_PET1000', grp: 'CSD', active: true, sort: 3 }] };
    // MT sells both packs, MT SSV only the cans; MT SSV had a PAGO target in CSD (cans only).
    const s = {
      '2026-07': { R1: { CSD_CANS150: 30, CSD_PET1000: 30 }, M1: { CSD_CANS150: 20, CSD_PET1000: 20 }, M2: { CSD_CANS150: 20 } },
      '2026-08': { R1: { CSD_CANS150: 30, CSD_PET1000: 30 }, M1: { CSD_CANS150: 20, CSD_PET1000: 20 }, M2: { CSD_CANS150: 20 } },
      '2026-09': { R1: { CSD_CANS150: 30, CSD_PET1000: 30 }, M1: { CSD_CANS150: 20, CSD_PET1000: 20 }, M2: { CSD_CANS150: 20 } },
    };
    const deptChannel = { '2026-09': { MT: { CSD_CANS150: 20 }, 'MT SSV': { CSD_CANS150: 20 } } };
    const nt = { CSD_CANS150: 700, CSD_PET1000: 500 };
    const months = ['2026-07', '2026-08', '2026-09'];
    const r = dds({ period: '2026-10', nt, org: o, sales: s, avgMonths: months, deptChannel });
    expect(r.dm['2']?.['MT SSV']?.CSD_PET1000 ?? 0).toBe(0);
    expect(categoryFirstSplit({ dm: r.dm, nt, org: o, sales: s, period: '2026-10', avgMonths: months })).toBe(true);
    expect(r.dm['2']?.['MT SSV']?.CSD_PET1000 ?? 0).toBe(0);
    expect(r.dm['2']?.['MT SSV']?.CSD_CANS150 ?? 0).toBeGreaterThan(0);
    const pack = (p: string) => Object.values(r.dm).reduce((a, ch) => a + Object.values(ch).reduce((b, g) => b + (g[p] ?? 0), 0), 0);
    expect([pack('CSD_CANS150'), pack('CSD_PET1000')]).toEqual([700, 500]);
  });

  it('average sales only: PAGO is left out of the contribution', async () => {
    const { categoryFirstSplit, defaultDeptSplit: dds } = await import('../../src/web/cycle/compute');
    // TT: avg 30, PAGO (2026-09) 90; MT: avg 30, PAGO 10 -> with PAGO 60 : 20; average only 30 : 30.
    const s = { '2026-07': { R1: { CSD_CANS150: 0 }, M1: { CSD_CANS150: 50 } }, '2026-08': { R1: { CSD_CANS150: 0 }, M1: { CSD_CANS150: 30 } }, '2026-09': { R1: { CSD_CANS150: 90 }, M1: { CSD_CANS150: 10 } } };
    const nt = { CSD_CANS150: 1000 };
    const months = ['2026-07', '2026-08', '2026-09'];
    const r = dds({ period: '2026-10', nt, org, sales: s, avgMonths: months, deptChannel: {}, method: 'avg' });
    categoryFirstSplit({ dm: r.dm, nt, org, sales: s, period: '2026-10', avgMonths: months, method: 'avg' });
    const dept = (d: string) => Object.values(r.dm[d] ?? {}).reduce((a, g) => a + (g.CSD_CANS150 ?? 0), 0);
    expect([dept('1'), dept('2')]).toEqual([500, 500]);
    const r2 = dds({ period: '2026-10', nt, org, sales: s, avgMonths: months, deptChannel: {} });
    categoryFirstSplit({ dm: r2.dm, nt, org, sales: s, period: '2026-10', avgMonths: months });
    expect(Object.values(r2.dm['1'] ?? {}).reduce((a, g) => a + (g.CSD_CANS150 ?? 0), 0)).toBe(750);
  });

  it('counts the sales of the category packs with no target in the contribution, as the table shows them', async () => {
    const { categoryFirstSplit, defaultDeptSplit: dds } = await import('../../src/web/cycle/compute');
    const o: Org = { ...org, packs: [...org.packs, { code: 'CSD_PET1000', grp: 'CSD', active: true, sort: 3 }] };
    const s = { '2026-09': { R1: { CSD_CANS150: 30 }, M1: { CSD_PET1000: 10 } } };
    const nt = { CSD_CANS150: 1000 };
    const r = dds({ period: '2026-10', nt, org: o, sales: s, avgMonths: ['2026-09'], deptChannel: {} });
    categoryFirstSplit({ dm: r.dm, nt, org: o, sales: s, period: '2026-10', avgMonths: ['2026-09'] });
    const dept = (d: string) => Object.values(r.dm[d] ?? {}).reduce((a, g) => a + (g.CSD_CANS150 ?? 0), 0);
    // CSD contribution: TT (30 + 30) / 2 = 30, MT (10 + 10) / 2 = 10 (from its pack with no target).
    expect([dept('1'), dept('2')]).toEqual([750, 250]);
  });
});

describe('Download Excel of a table on screen', () => {
  it('reads numbers with thousands commas and signs as numbers, keeps the rest as text', async () => {
    const { cellValue } = await import('../../src/web/cycle/tableRows');
    expect(cellValue('1,234')).toBe(1234);
    expect(cellValue('+12')).toBe(12);
    expect(cellValue('-5,000')).toBe(-5000);
    expect(cellValue('3.5')).toBe(3.5);
    expect(cellValue('25.0%')).toBe('25.0%');
    expect(cellValue('—')).toBe('—');
    expect(cellValue('CSD_CANS150')).toBe('CSD_CANS150');
    expect(cellValue('314023')).toBe(314023);
  });
});
