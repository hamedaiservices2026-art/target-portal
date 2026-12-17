-- Key Accounts: the sales of Key Account customers recorded under another Operation
-- department (TT), by month, KAM and pack: a new kind of month data (table rebuilt, data kept).
CREATE TABLE data_months_new (
  ws          TEXT NOT NULL CHECK (ws IN ('ops', 'ka')),
  kind        TEXT NOT NULL CHECK (kind IN ('new_target', 'aop', 'fy_target', 'dept_channel', 'aop_dept', 'target_upload', 'ka_tt_sales')),
  month       TEXT NOT NULL,
  values_json TEXT NOT NULL,
  uploaded_by INTEGER REFERENCES users(id),
  uploaded_at TEXT NOT NULL,
  PRIMARY KEY (ws, kind, month)
) WITHOUT ROWID;
INSERT INTO data_months_new (ws, kind, month, values_json, uploaded_by, uploaded_at)
  SELECT ws, kind, month, values_json, uploaded_by, uploaded_at FROM data_months;
DROP TABLE data_months;
ALTER TABLE data_months_new RENAME TO data_months;
