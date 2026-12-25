-- CSD_PET2000+ is named CSD_PET2000: the cases are added into CSD_PET2000. Uploads read "CSD_PET2000+" as
-- CSD_PET2000 (PACK_ALIASES); the JSON already stored (cycles, months, grids, AOP) is renamed once by
-- packMerge (merge_pet2000_v1).
INSERT INTO packs (code, grp, active, sort, sub)
SELECT 'CSD_PET2000', COALESCE((SELECT grp FROM packs WHERE code = 'CSD_PET2000+'), 'CSD'), 1,
       COALESCE((SELECT sort FROM packs WHERE code = 'CSD_PET2000+'), 0), COALESCE((SELECT sub FROM packs WHERE code = 'CSD_PET2000+'), 'MSPET')
WHERE NOT EXISTS (SELECT 1 FROM packs WHERE upper(replace(replace(code, '_', ''), ' ', '')) = 'CSDPET2000')
  AND EXISTS (SELECT 1 FROM packs WHERE code = 'CSD_PET2000+');

UPDATE packs SET active = 1,
  sub = COALESCE(sub, (SELECT p.sub FROM packs p WHERE p.code = 'CSD_PET2000+'), 'MSPET')
WHERE code = 'CSD_PET2000' AND EXISTS (SELECT 1 FROM packs WHERE code = 'CSD_PET2000+');

UPDATE packs SET active = 0 WHERE code = 'CSD_PET2000+';

-- Route sales and route targets already stored: CSD_PET2000+ is added into CSD_PET2000.
UPDATE data_routes
SET values_json = json_remove(
  json_set(values_json, '$.CSD_PET2000',
    COALESCE(json_extract(values_json, '$.CSD_PET2000'), 0) + COALESCE(json_extract(values_json, '$."CSD_PET2000+"'), 0)),
  '$."CSD_PET2000+"')
WHERE json_type(values_json, '$."CSD_PET2000+"') IN ('integer', 'real');
