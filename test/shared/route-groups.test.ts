import { describe, expect, it } from 'vitest';
import { cleanGroups, groupTotals, parseGroupsBook, parseGroupsSheet } from '../../src/shared/calc/routeGroups';

describe('commission groups', () => {
  const sheet = [
    ['Delivery System', 'Route Code', 'City', 'Tellsell', 'Planners', 'Sales Target Category', 'Cases', 'Format'],
    ['TT', 101, 'C1', 'T1', null, 'A', 10, 'Small'],
    ['TT', 101, 'C1', null, null, 'B', 5, 'Small'],
    ['MT', 102, 'C1', '  ', 'P1', 'A', 3, 'Large'],
    ['MT', 102, 'C1', null, 'P1', 'B', 0, 'Large'],
  ];
  it('reads one row per route and pack: group types, groups, packs a route leaves out, format', () => {
    const { groups, error } = parseGroupsSheet(sheet);
    expect(error).toBeNull();
    expect(groups.types).toEqual(['City', 'Tellsell', 'Planners']);
    expect(groups.routes).toEqual({ 101: { City: 'C1', Tellsell: 'T1' }, 102: { City: 'C1', Planners: 'P1' } });
    expect(groups.exclude).toEqual({ 101: { Tellsell: ['B'] } });
    expect(groups.format).toEqual({ 101: 'Small', 102: 'Large' });
  });
  it('adds the final route targets up per group and pack (only cases), and lists the routes off the groups', () => {
    const { groups } = parseGroupsSheet(sheet);
    const r = groupTotals(groups, [
      { route: '101', ds: 'TT', pack: 'A', cases: 10 }, { route: '101', ds: 'TT', pack: 'B', cases: 5 },
      { route: '102', ds: 'MT', pack: 'A', cases: 3 }, { route: '102', ds: 'MT', pack: 'B', cases: 0 },
      { route: '999', ds: 'TT', pack: 'A', cases: 4 },
    ], ['B', 'A']);
    expect(r.total).toEqual([
      { type: 'City', group: 'C1', pack: 'B', cases: 5 }, { type: 'City', group: 'C1', pack: 'A', cases: 13 },
      { type: 'Tellsell', group: 'T1', pack: 'A', cases: 10 },
      { type: 'Planners', group: 'P1', pack: 'A', cases: 3 },
    ]);
    expect(r.noGroup).toEqual(['999']);
    expect(r.noTarget).toEqual([]);
  });
  it('a workbook: the sheet with the routes and their groups, whatever its place (other sheets skipped)', () => {
    const r = parseGroupsBook([
      { sheet: 'Total', data: [['PROPOSED ICM USER GROUP', 'Sales Target Category', 'SumCases'], ['C1', 'A', 13]] },
      { sheet: 'List', data: [['Route Code', 'Column1'], [101, null]] },
      { sheet: 'Routes', data: sheet },
    ]);
    expect(r.error).toBeNull();
    expect(r.sheet).toBe('Routes');
    expect(r.groups.types).toEqual(['City', 'Tellsell', 'Planners']);
  });
  it('cleans for saving: a deleted type leaves no group behind', () => {
    const { groups } = parseGroupsSheet(sheet);
    expect(cleanGroups({ ...groups, types: ['City'] }).routes).toEqual({ 101: { City: 'C1' }, 102: { City: 'C1' } });
    expect(parseGroupsSheet([['a', 'b']]).error).toMatch(/Route Code/);
  });
});
