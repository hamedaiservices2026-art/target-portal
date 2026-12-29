-- The mailbox the portal sends its emails from (SMTP), typed by an admin in
-- Cycle setup › Target emails. One row at most. The password is encrypted
-- (services/mailServer.ts) and this table is left out of the backup download.
CREATE TABLE mail_server (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  host       TEXT NOT NULL,
  port       INTEGER NOT NULL,
  address    TEXT NOT NULL,   -- signs in with it and sends from it
  password   TEXT NOT NULL,   -- encrypted: "iv.ciphertext", base64
  app_url    TEXT,            -- the portal's address when saved, for links in emails sent by the daily job
  updated_at TEXT NOT NULL
);
