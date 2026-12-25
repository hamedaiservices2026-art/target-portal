-- LIT_CANS310 (which already holds LIT_CANS320, see 0007) is named LIT_CANS320: the cases stay as they
-- are, under the new name. Uploads read LIT_CANS310 and "LIT_CANS310+320" as LIT_CANS320 (PACK_ALIASES);
-- the JSON already stored (cycles, months, grids) is renamed once by packMerge (merge_lit320_v1).
INSERT INTO packs (code, grp, active, sort, sub)
SELECT 'LIT_CANS320', 'LRB-Others', 1,
       COALESCE((SELECT sort FROM packs WHERE code = 'LIT_CANS310'), 0), 'LIT'
WHERE NOT EXISTS (SELECT 1 FROM packs WHERE upper(replace(replace(code, '_', ''), ' ', '')) = 'LITCANS320')
  AND EXISTS (SELECT 1 FROM packs WHERE code = 'LIT_CANS310');

UPDATE packs SET active = 1,
  sort = COALESCE((SELECT p.sort FROM packs p WHERE p.code = 'LIT_CANS310'), sort),
  sub = COALESCE((SELECT p.sub FROM packs p WHERE p.code = 'LIT_CANS310'), sub, 'LIT')
WHERE code = 'LIT_CANS320' AND EXISTS (SELECT 1 FROM packs WHERE code = 'LIT_CANS310');

UPDATE packs SET active = 0 WHERE code = 'LIT_CANS310';

-- Route sales and previous route targets already stored: LIT_CANS310 is added into LIT_CANS320.
UPDATE data_routes
SET values_json = json_remove(
  json_set(values_json, '$.LIT_CANS320',
    COALESCE(json_extract(values_json, '$.LIT_CANS320'), 0) + COALESCE(json_extract(values_json, '$.LIT_CANS310'), 0)),
  '$.LIT_CANS310')
WHERE json_type(values_json, '$.LIT_CANS310') IN ('integer', 'real');
