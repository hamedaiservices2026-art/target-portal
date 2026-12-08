-- Admin "Act as": the session of an administrator works as another user until as_until.
ALTER TABLE sessions ADD COLUMN as_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE sessions ADD COLUMN as_until TEXT;
