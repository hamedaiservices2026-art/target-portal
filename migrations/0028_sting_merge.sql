-- STING_250_SSPET is STING_250 and STING_240 is CSD_CANS240: the old packs leave the pack master (inactive), the
-- packs they are merged into stay active. Uploads read the old names as the new packs (PACK_ALIASES); the data
-- already stored (route sales and targets, cycles, months, grids, AOP) is merged once by packMerge
-- (merge_sting250_v1, merge_sting240_v1).
INSERT INTO packs (code, grp, active, sort, sub)
SELECT 'STING_250', COALESCE((SELECT grp FROM packs WHERE code = 'STING_250_SSPET'), 'CSD'), 1,
       COALESCE((SELECT sort FROM packs WHERE code = 'STING_250_SSPET'), 0), (SELECT sub FROM packs WHERE code = 'STING_250_SSPET')
WHERE NOT EXISTS (SELECT 1 FROM packs WHERE code = 'STING_250') AND EXISTS (SELECT 1 FROM packs WHERE code = 'STING_250_SSPET');

INSERT INTO packs (code, grp, active, sort, sub)
SELECT 'CSD_CANS240', 'CSD', 1, COALESCE((SELECT sort FROM packs WHERE code = 'STING_240'), 0), (SELECT sub FROM packs WHERE code = 'STING_240')
WHERE NOT EXISTS (SELECT 1 FROM packs WHERE code = 'CSD_CANS240') AND EXISTS (SELECT 1 FROM packs WHERE code = 'STING_240');

UPDATE packs SET active = 1 WHERE code IN ('STING_250', 'CSD_CANS240')
  AND EXISTS (SELECT 1 FROM packs WHERE code IN ('STING_250_SSPET', 'STING_240'));
UPDATE packs SET active = 0 WHERE code IN ('STING_250_SSPET', 'STING_240');
