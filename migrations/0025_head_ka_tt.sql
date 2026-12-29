-- Key Account Head: the TT months the Head picked, and the TT cases they add per route and pack
-- ({ months, byRoute }); null: the TT the Admin added in the calculator stays.
ALTER TABLE head_approvals ADD COLUMN head_tt_json TEXT;
