-- Approval chain after the distribution: once a team's targets are all submitted, the Manager approves them
-- (or returns a member's), then the Head; the Head's approval sends the department to Admin, who completes it.
ALTER TABLE month_nodes ADD COLUMN review_status TEXT;   -- NULL | 'approved'
ALTER TABLE month_nodes ADD COLUMN reviewed_at TEXT;
ALTER TABLE month_nodes ADD COLUMN reviewed_by INTEGER;
ALTER TABLE month_depts ADD COLUMN approved_at TEXT;     -- the Head approved the whole department
ALTER TABLE month_depts ADD COLUMN closed_at TEXT;       -- Admin completed the cycle of the department
ALTER TABLE month_depts ADD COLUMN closed_by INTEGER;
