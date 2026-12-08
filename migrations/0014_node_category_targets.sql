-- The category totals a Head, Manager or Supervisor typed per person on the category table
-- ({childKey: {category: cases}}): kept as typed while the packs are edited; cleared with the draft.
ALTER TABLE month_nodes ADD COLUMN cats_json TEXT;
