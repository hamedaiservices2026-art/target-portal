import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { findDatabaseId, parseDatabaseList, patchDatabaseId } from '../../scripts/deploy-ci.mjs';

const ZERO = '00000000-0000-0000-0000-000000000000';
const REAL = '11111111-2222-3333-4444-555555555555';

describe('patchDatabaseId', () => {
  it('replaces the zero UUID of the target-portal binding and keeps other keys', () => {
    const text = readFileSync('wrangler.jsonc', 'utf8');
    const before = JSON.parse(text.replace(/^\s*\/\/.*$/gm, ''));
    const out = patchDatabaseId(text, REAL);
    const after = JSON.parse(out);
    expect(after.d1_databases[0].database_id).toBe(REAL);
    expect(out).not.toContain(ZERO);
    after.d1_databases[0].database_id = ZERO;
    expect(after).toEqual(before);
  });

  it('only touches the binding named target-portal', () => {
    const text = JSON.stringify({
      name: 'x',
      d1_databases: [
        { binding: 'OTHER', database_name: 'other', database_id: 'keep-me' },
        { binding: 'DB', database_name: 'target-portal', database_id: ZERO },
      ],
    });
    const after = JSON.parse(patchDatabaseId(text, REAL));
    expect(after.d1_databases[0].database_id).toBe('keep-me');
    expect(after.d1_databases[1].database_id).toBe(REAL);
  });

  it('accepts JSONC comments and trailing commas, including // inside strings', () => {
    const text = `{
      // comment
      "name": "a//b", /* block */
      "d1_databases": [
        { "binding": "DB", "database_name": "target-portal", "database_id": "${ZERO}", },
      ],
    }`;
    const after = JSON.parse(patchDatabaseId(text, REAL));
    expect(after.name).toBe('a//b');
    expect(after.d1_databases[0].database_id).toBe(REAL);
  });

  it('throws when there is no target-portal binding', () => {
    const text = JSON.stringify({ d1_databases: [{ binding: 'DB', database_name: 'other', database_id: ZERO }] });
    expect(() => patchDatabaseId(text, REAL)).toThrow(/target-portal/);
    expect(() => patchDatabaseId('{}', REAL)).toThrow(/target-portal/);
  });
});

describe('parseDatabaseList / findDatabaseId', () => {
  const json = JSON.stringify([{ uuid: REAL, name: 'target-portal' }, { uuid: 'x', name: 'other' }]);

  it('parses plain JSON and JSON preceded by a banner', () => {
    expect(findDatabaseId(parseDatabaseList(json))).toBe(REAL);
    expect(findDatabaseId(parseDatabaseList(` ⛅️ wrangler 4.151.2 [x]\n${json}\n`))).toBe(REAL);
  });

  it('returns undefined / empty on unusable output', () => {
    expect(findDatabaseId(parseDatabaseList('not json'))).toBeUndefined();
    expect(findDatabaseId(parseDatabaseList('[]'))).toBeUndefined();
  });
});

describe('portal copies', () => {
  it('reads the copies and writes a config with their Worker and database', async () => {
    const { parseCopies, copyConfig } = await import('../../scripts/deploy-ci.mjs');
    expect(parseCopies('')).toEqual([]);
    expect(parseCopies('[{"worker":"copy-a","db":"copy-a-db","name":" A  Portal "}]')).toEqual([{ worker: 'copy-a', db: 'copy-a-db', name: 'A Portal' }]);
    expect(() => parseCopies('[{"worker":"target-portal","db":"x-db"}]')).toThrow();
    expect(() => parseCopies('{"worker":"a"}')).toThrow();
    const cfg = JSON.parse(copyConfig('{"name":"target-portal","d1_databases":[{"binding":"DB","database_name":"target-portal","database_id":"0","migrations_dir":"migrations"}]}', 'copy-a', 'copy-a-db', 'id-1'));
    expect(cfg.name).toBe('copy-a');
    expect(cfg.d1_databases[0]).toEqual({ binding: 'DB', database_name: 'copy-a-db', database_id: 'id-1', migrations_dir: 'migrations' });
    expect(cfg.routes).toBeUndefined();
    expect(JSON.parse(copyConfig('{"name":"x","d1_databases":[{"database_name":"target-portal"}]}', 'copy-a', 'd', 'i', 'a.example.com')).routes).toEqual([{ pattern: 'a.example.com', custom_domain: true }]);
    expect(parseCopies('[{"worker":"copy-a","db":"copy-a-db","domain":"a.example.com"}]')[0]!.domain).toBe('a.example.com');
    expect(parseCopies('[{"worker":"copy-a","db":"copy-a-db","domain":"bad domain"}]')[0]!.domain).toBeUndefined();
  });
});

describe('long exported rows', () => {
  it('split into an INSERT and UPDATEs under the D1 statement limit', async () => {
    const { splitLongInserts } = await import('../../scripts/deploy-ci.mjs');
    const big = "a;b'c".repeat(10000);
    const out = splitLongInserts(`INSERT INTO "t" ("k","v") VALUES('x','${big.replace(/'/g, "''")}');\nINSERT INTO "t" ("k","v") VALUES('y','s');\n`, 1000, 300);
    const st = out.trim().split(';\n');
    expect(Math.max(...st.map((x) => x.length))).toBeLessThan(1000);
    expect(st[0]).toMatch(/^INSERT INTO "t" \("k","v"\) VALUES\('x','/);
    expect(st[1]).toMatch(/^UPDATE "t" SET "v" = "v" \|\| '.*' WHERE "k" IS 'x'$/s);
    expect(st.at(-1)).toBe(`INSERT INTO "t" ("k","v") VALUES('y','s');`);
  });
});
