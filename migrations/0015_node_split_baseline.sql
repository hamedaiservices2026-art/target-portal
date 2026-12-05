-- The split by pack made by "Save and split by pack" ({childKey: {pack: cases}}): the shifts made after it
-- are measured from it (the threshold); cleared with the draft.
ALTER TABLE month_nodes ADD COLUMN split_json TEXT;
