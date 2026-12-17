-- Assign Target: a Head or Manager lets members of their team distribute the target for them. A delegate
-- opens, saves and submits the nodes the delegator manages, as the delegator could; the delegator keeps them too.
CREATE TABLE delegations (
  from_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   TEXT NOT NULL,
  PRIMARY KEY (from_user_id, to_user_id)
);
CREATE INDEX idx_delegations_to ON delegations(to_user_id);
