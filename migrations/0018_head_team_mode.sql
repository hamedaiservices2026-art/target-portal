-- The Head may distribute for the whole team (when the Admin allows it in the cycle): set on the department's
-- root month_node. 'team': the Head fills every Manager's and Supervisor's split too. NULL: Managers only.
ALTER TABLE month_nodes ADD COLUMN team_mode TEXT;
