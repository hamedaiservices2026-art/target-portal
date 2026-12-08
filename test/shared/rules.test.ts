import { describe, expect, it } from 'vitest';
import { capFor, categoryBaseline, checkAll, checkCategories, checkPack, parseCaseInput } from '../../src/shared/rules';

describe('capFor', () => {
  it('is floor(capPct * total / 100)', () => {
    expect(capFor(1000, 5)).toBe(50);
    expect(capFor(950, 5)).toBe(47);
    expect(capFor(19, 5)).toBe(0);
    expect(capFor(20, 5)).toBe(1);
  });

  it('is exact at boundaries where naive float math drifts', () => {
    expect(capFor(0, 5)).toBe(0);
    expect(capFor(100, 5)).toBe(5);
    expect(capFor(27500, 5)).toBe(1375);
    expect(capFor(1000, 2.5)).toBe(25);
    expect(capFor(40, 2.5)).toBe(1);
    expect(capFor(1000, 0)).toBe(0);
    expect(capFor(1000, 100)).toBe(1000);
    // 0.07 * 100 = 7.000000000000001 in floats
    expect(capFor(100, 0.07)).toBe(0);
    expect(capFor(10000, 0.07)).toBe(7);
  });
});

describe('checkPack', () => {
  it('accepts moves within the cap, in either direction', () => {
    expect(checkPack(1000, [700, 300], [650, 350], 5).status).toBe('ok');
    expect(checkPack(1000, [700, 300], [750, 250], 5).status).toBe('ok');
    expect(checkPack(1000, [700, 300], [650, 350], 5).ok).toBe(true);
  });

  it('accepts exactly-at-cap and unchanged packs', () => {
    expect(checkPack(1000, [700, 300], [700, 300], 5)).toMatchObject({ ok: true, status: 'ok', moved: 0, cap: 50 });
    expect(checkPack(1000, [700, 300], [650, 350], 5)).toMatchObject({ moved: 50, cap: 50, diff: 0, sum: 1000, total: 1000 });
  });

  it('flags a move one case beyond the cap', () => {
    const r = checkPack(1000, [700, 300], [649, 351], 5);
    expect(r.status).toBe('moved_too_much');
    expect(r.ok).toBe(false);
    expect(r.moved).toBe(51);
  });

  it('flags total movement above the cap even when each child is within it', () => {
    expect(checkPack(1000, [250, 250, 250, 250], [200, 200, 300, 300], 5)).toMatchObject({
      status: 'moved_too_much',
      moved: 100,
      cap: 50,
    });
  });

  it('flags uneven moves whose total exceeds the cap', () => {
    const r = checkPack(1000, [500, 250, 250], [440, 310, 250], 5);
    expect(r).toMatchObject({ status: 'moved_too_much', moved: 60, cap: 50, diff: 0 });
    expect(checkPack(1000, [500, 250, 250], [450, 275, 275], 5).status).toBe('ok');
  });

  it('reports short when the sum is below the total, and still reports moved and cap', () => {
    expect(checkPack(27500, [5015, 8234, 6278, 7973], [4815, 8234, 6278, 7973], 5)).toMatchObject({
      ok: false,
      status: 'short',
      diff: -200,
      sum: 27300,
      total: 27500,
      moved: 0,
      cap: 1375,
    });
  });

  it('reports over when the sum is above the total, and still reports moved and cap', () => {
    expect(checkPack(1000, [700, 300], [760, 300], 5)).toMatchObject({
      ok: false,
      status: 'over',
      diff: 60,
      moved: 60,
      cap: 50,
    });
  });

  it('prefers over/short to moved_too_much when both apply', () => {
    expect(checkPack(1000, [700, 300], [900, 300], 5).status).toBe('over');
    expect(checkPack(1000, [700, 300], [500, 300], 5).status).toBe('short');
  });

  it('handles a zero total', () => {
    expect(checkPack(0, [0, 0], [0, 0], 5).ok).toBe(true);
    expect(checkPack(0, [0, 0], [1, 0], 5).status).toBe('over');
    expect(checkPack(0, [0, 0], [1, 0], 5)).toMatchObject({ diff: 1, moved: 1, cap: 0 });
  });

  it('with a zero cap, any change fails (even a swap that keeps the sum)', () => {
    expect(checkPack(19, [10, 9], [10, 9], 5).status).toBe('ok');
    expect(checkPack(19, [10, 9], [9, 10], 5).status).toBe('moved_too_much');
  });

  describe('invalid input fails closed (never throws, never ok, no NaN in output)', () => {
    const expectInvalid = (r: ReturnType<typeof checkPack>) => {
      expect(r.status).toBe('invalid');
      expect(r.ok).toBe(false);
      for (const n of [r.total, r.sum, r.diff, r.moved, r.cap]) expect(Number.isFinite(n)).toBe(true);
    };

    it('NaN value', () => expectInvalid(checkPack(1000, [700, 300], [Number.NaN, 300], 5)));
    it('NaN start', () => expectInvalid(checkPack(1000, [Number.NaN, 300], [700, 300], 5)));
    it('NaN total', () => expectInvalid(checkPack(Number.NaN, [700, 300], [700, 300], 5)));
    it('Infinity value', () => expectInvalid(checkPack(1000, [700, 300], [Infinity, 300], 5)));
    it('negative value', () => expectInvalid(checkPack(1000, [700, 300], [-100, 1100], 5)));
    it('negative total', () => expectInvalid(checkPack(-5, [0], [0], 5)));
    it('fractional value', () => expectInvalid(checkPack(1000, [700, 300], [700.5, 299.5], 5)));
    it('fractional start', () => expectInvalid(checkPack(1000, [700.5, 299.5], [700, 300], 5)));
    it('fractional total', () => expectInvalid(checkPack(1000.5, [700, 300], [700, 300], 5)));
    it('mismatched lengths', () => expectInvalid(checkPack(10, [5, 5], [10], 5)));
    it('NaN or negative capPct', () => {
      expectInvalid(checkPack(1000, [700, 300], [700, 300], Number.NaN));
      expectInvalid(checkPack(1000, [700, 300], [700, 300], -5));
    });

    it('invalid takes precedence over over/short', () => {
      expect(checkPack(1000, [700, 300], [900.5, 300], 5).status).toBe('invalid');
      expect(checkPack(1000, [700, 300], [-1, 300], 5).status).toBe('invalid');
    });
  });
});

describe('checkAll', () => {
  const packs = ['P1', 'P2'];
  const totals = { P1: 1000, P2: 100 };
  const starts = [
    { P1: 700, P2: 60 },
    { P1: 300, P2: 40 },
  ];

  it('is ok when every pack passes', () => {
    const r = checkAll(totals, starts, [{ P1: 650, P2: 62 }, { P1: 350, P2: 38 }], packs, 5);
    expect(r.ok).toBe(true);
    expect(r.byPack.P1?.status).toBe('ok');
    expect(r.byPack.P2?.status).toBe('ok');
  });

  it('is not ok when any pack fails, and reports each pack separately', () => {
    const r = checkAll(totals, starts, [{ P1: 650, P2: 70 }, { P1: 350, P2: 30 }], packs, 5);
    expect(r.ok).toBe(false);
    expect(r.byPack.P1?.status).toBe('ok');
    expect(r.byPack.P2).toMatchObject({ status: 'moved_too_much', moved: 10, cap: 5 });
  });

  it('treats missing pack entries as 0', () => {
    const r = checkAll({ P1: 10 }, [{ P1: 10 }, {}], [{ P1: 10 }, {}], ['P1', 'P2'], 5);
    expect(r.ok).toBe(true);
    expect(r.byPack.P2).toMatchObject({ total: 0, sum: 0, status: 'ok' });
  });

  it('is not ok when a pack has invalid input (NaN)', () => {
    const r = checkAll(totals, starts, [{ P1: Number.NaN, P2: 60 }, { P1: 350, P2: 40 }], packs, 5);
    expect(r.ok).toBe(false);
    expect(r.byPack.P1?.status).toBe('invalid');
    expect(r.byPack.P2?.status).toBe('ok');
  });

  it('is ok for an empty pack list', () => {
    expect(checkAll({}, [], [], [], 5)).toEqual({ ok: true, byPack: {} });
  });
});

describe('parseCaseInput', () => {
  it('parses plain and thousands-separated digits with surrounding spaces', () => {
    expect(parseCaseInput(' 1,200 ')).toBe(1200);
    expect(parseCaseInput('0')).toBe(0);
    expect(parseCaseInput('350')).toBe(350);
    expect(parseCaseInput('1,234,567')).toBe(1234567);
    expect(parseCaseInput(' 42\t')).toBe(42);
  });

  it('parses Arabic-Indic and Persian digits', () => {
    expect(parseCaseInput('٣٥٠')).toBe(350);
    expect(parseCaseInput('۱۲۰۰')).toBe(1200);
    expect(parseCaseInput('٠')).toBe(0);
    expect(parseCaseInput('١,٢٠٠')).toBe(1200);
    expect(parseCaseInput('1٢3')).toBe(123);
  });

  it('ignores invisible bidi marks around the number', () => {
    expect(parseCaseInput('‏٣٥٠‎')).toBe(350);
  });

  it('returns null for empty, decimals, negatives and other text', () => {
    for (const bad of ['', '   ', '12.5', '-3', '+3', 'abc', '12a', '1 200', '1,2', '12,00', ',100', '100,', '1,,000', '٣.٥', '-٣', '1e3', '0x10']) {
      expect(parseCaseInput(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it('returns null beyond the safe integer range', () => {
    expect(parseCaseInput('9007199254740993')).toBeNull();
  });
});

describe('threshold on each person\'s own target', () => {
  it('lets a person move at most the threshold % of their own starting value', () => {
    // 700/300, 5%: 700 may move 35, 300 may move 15.
    expect(checkPack(1000, [700, 300], [685, 315], 5, { personBase: 'own' }).status).toBe('ok');
    expect(checkPack(1000, [700, 300], [684, 316], 5, { personBase: 'own' }).status).toBe('person_over_cap');
    expect(checkPack(1000, [700, 300], [650, 350], 5, { personBase: 'own' }).caps).toEqual([35, 15]);
    // The team base (default) still allows 50 either way.
    expect(checkPack(1000, [700, 300], [650, 350], 5).status).toBe('ok');
  });
});

describe('categoryBaseline', () => {
  const cat = (p: string) => (p.startsWith('C') ? 'CSD' : 'Water');
  const packs = ['C1', 'C2', 'W1'];
  it('resizes each start to the category totals, so a category change alone moves nothing', () => {
    const starts = [{ C1: 600, C2: 400, W1: 100 }, { C1: 300, C2: 700, W1: 100 }];
    // Person 0 gives 500 CSD cases to person 1, each in their own starting pack mix: nothing moved.
    const values = [{ C1: 300, C2: 200, W1: 100 }, { C1: 450, C2: 1050, W1: 100 }];
    const base = categoryBaseline(starts, values, packs, cat, (i, c) => (c === 'CSD' ? [500, 1500][i] : undefined));
    expect(base).toEqual(values);
    // Without totals set, the starts as they are.
    expect(categoryBaseline(starts, values, packs, cat)).toEqual(starts);
    const totals = { C1: 750, C2: 1250, W1: 200 };
    expect(checkAll(totals, base, values, packs, 5).ok).toBe(true);
    expect(checkAll(totals, starts, values, packs, 5).ok).toBe(false);
  });
  it('measures from the totals typed: a shift of a pack between people still counts', () => {
    const starts = [{ C1: 600, C2: 400, W1: 100 }, { C1: 300, C2: 700, W1: 100 }];
    const typed = (i: number, c: string) => (c === 'CSD' ? [500, 1500][i] : undefined);
    // The packs as split to the totals typed, then 200 C1 cases shifted from person 1 to person 0.
    const values = [{ C1: 500, C2: 200, W1: 100 }, { C1: 250, C2: 1050, W1: 100 }];
    const base = categoryBaseline(starts, values, packs, cat, typed);
    expect(base).toEqual([{ C1: 300, C2: 200, W1: 100 }, { C1: 450, C2: 1050, W1: 100 }]);
    expect(checkAll({ C1: 750, C2: 1250, W1: 200 }, base, values, packs, 5).byPack.C1!.moved).toBe(200);
  });
  it('keeps whole cases; a category with no start is measured from now', () => {
    const base = categoryBaseline([{ C1: 1, C2: 2, W1: 0 }], [{ C1: 5, C2: 5, W1: 7 }], packs, cat, (_i, c) => (c === 'CSD' ? 10 : 7));
    expect(base[0]!.C1! + base[0]!.C2!).toBe(10);
    expect(Number.isInteger(base[0]!.C1)).toBe(true);
    expect(base[0]!.W1).toBe(7);
  });
});

describe('checkCategories', () => {
  const cat = (p: string) => (p.startsWith('C') ? 'CSD' : 'Water');
  const packs = ['C1', 'C2', 'W1'];
  const totals = { C1: 1000, C2: 1000, W1: 200 };
  const starts = [{ C1: 500, C2: 500, W1: 100 }, { C1: 500, C2: 500, W1: 100 }];
  it('applies the threshold to the category totals typed, against the starting category totals', () => {
    // 5% of the CSD target (2,000) = 100: moving 100 CSD cases between people is fine, 300 is not.
    const ok = checkCategories(totals, starts, starts, packs, cat, (i, c) => (c === 'CSD' ? [1100, 900][i] : undefined), 5);
    expect(ok.ok).toBe(true);
    expect(ok.byCat.CSD).toMatchObject({ moved: 100, cap: 100 });
    expect(ok.byCat.Water).toBeUndefined();
    const bad = checkCategories(totals, starts, starts, packs, cat, (i, c) => (c === 'CSD' ? [1300, 700][i] : undefined), 5);
    expect(bad.ok).toBe(false);
  });
  it('checks nothing when no category total was typed', () => {
    expect(checkCategories(totals, starts, starts, packs, cat, () => undefined, 5)).toEqual({ ok: true, byCat: {} });
  });
});

describe('small-quantity exception (minCases)', () => {
  it('lets a person move up to the minimum cases even when the % allows less', () => {
    // 100 cases at 5% = 5 cases; moving all 100 from one person to another fails without the exception.
    expect(checkPack(100, [100, 0], [0, 100], 5, { personBase: 'own' }).ok).toBe(false);
    const c = checkPack(100, [100, 0], [0, 100], 5, { personBase: 'own', minCases: 100 });
    expect(c.ok).toBe(true);
    expect(c.cap).toBe(100);
    expect(c.caps).toEqual([100, 100]);
    // Over the minimum still fails.
    expect(checkPack(300, [200, 100], [50, 250], 5, { personBase: 'own', minCases: 100 }).ok).toBe(false);
  });
  it('keeps the % when it is bigger than the minimum', () => {
    const c = checkPack(20000, [10000, 10000], [9000, 11000], 5, { minCases: 100 });
    expect(c.cap).toBe(1000);
    expect(c.ok).toBe(true);
  });
});

describe('freeTotal (Key Account Head)', () => {
  it('over / short is shown but passes; the threshold rules still fail', () => {
    const over = checkPack(1000, [600, 400], [620, 400], 5, { freeTotal: true });
    expect([over.ok, over.status, over.diff]).toEqual([true, 'over', 20]);
    const short = checkPack(1000, [600, 400], [600, 390], 5, { freeTotal: true });
    expect([short.ok, short.status]).toEqual([true, 'short']);
    expect(checkPack(1000, [600, 400], [700, 400], 5, { freeTotal: true }).status).toBe('moved_too_much');
    expect(checkPack(1000, [600, 400], [620, 400], 5).ok).toBe(false);
  });
});
