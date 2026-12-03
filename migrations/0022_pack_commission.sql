-- The commission category of each pack ("OIC Target Based Category" of the pack mapping file): the
-- Distribute tables can show the target by it.
ALTER TABLE packs ADD COLUMN comm TEXT;
