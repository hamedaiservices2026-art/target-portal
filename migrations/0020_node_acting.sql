-- Assign Target: a position whose account is a person covering it (an empty position, someone left) until taken back.
ALTER TABLE nodes ADD COLUMN acting INTEGER NOT NULL DEFAULT 0;
