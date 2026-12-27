-- Settings > Sign-ins & errors. Old rows are removed by the daily job (services/monitor.ts).

-- One row per sign-in attempt. `username` is what was typed; when no such account exists only its first
-- letters are kept (people sometimes type their password in the username box). Never the password.
CREATE TABLE signin_log (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  at       TEXT NOT NULL,   -- ISO-8601 UTC
  username TEXT NOT NULL,
  user_id  INTEGER,         -- no foreign key: the row stays when the account goes
  result   TEXT NOT NULL CHECK (result IN ('ok','wrong_password','unknown_user','disabled','locked')),
  ip       TEXT,
  country  TEXT,
  agent    TEXT
);
CREATE INDEX idx_signin_log_at ON signin_log(at);

-- One row per different error; the same error again adds to `count`.
CREATE TABLE error_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  fingerprint TEXT NOT NULL UNIQUE,
  source      TEXT NOT NULL CHECK (source IN ('server','browser','email','job')),
  place       TEXT NOT NULL,   -- request or page, ids replaced by ":id"
  message     TEXT NOT NULL,
  count       INTEGER NOT NULL DEFAULT 1,
  first_at    TEXT NOT NULL,
  last_at     TEXT NOT NULL,
  user_id     INTEGER,         -- who met it last
  alerted_at  TEXT,            -- last alert sent for it
  fixed_at    TEXT             -- an admin marked it fixed; it opens again if it comes back
);
CREATE INDEX idx_error_log_last ON error_log(last_at);
