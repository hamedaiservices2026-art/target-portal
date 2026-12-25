-- Key Account: the Head's own uplift on the target the Admin sent (% on every pack and KAE), and the total after it.
ALTER TABLE head_approvals ADD COLUMN head_pct REAL;
ALTER TABLE head_approvals ADD COLUMN head_total INTEGER;
