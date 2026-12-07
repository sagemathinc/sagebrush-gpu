-- 0051: the DEV rehearsal harness's sign-in (harness.ts; William, Dec 6 2026; SEC's conditions, Dec 7). It exists only
-- on DEV (the Worker refuses SBGPU_HARNESS anywhere else), but the schema is the same everywhere: on PROD these stay
-- empty and unused.
-- - sessions.kind: 'harness' for a harness session (member routes only, no organization route, at most an hour, no
--   WorkOS refresh); null for every other session, as before.
-- - harness_signins: every sign-in attempt (when, the run id if given, the result), append-only; also its rate limit.
ALTER TABLE sessions ADD COLUMN kind TEXT CHECK (kind IS NULL OR kind = 'harness');
CREATE TABLE harness_signins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at_ms INTEGER NOT NULL CHECK (at_ms BETWEEN 0 AND 9007199254740991),
  run_id TEXT CHECK (run_id IS NULL OR (length(CAST(run_id AS BLOB)) BETWEEN 1 AND 64 AND instr(CAST(run_id AS BLOB), x'00') = 0 AND run_id NOT GLOB '*[^A-Za-z0-9._-]*')),
  result TEXT NOT NULL CHECK (result IN ('ok', 'refused', 'limited'))
) STRICT;
CREATE INDEX harness_signins_at ON harness_signins (at_ms);
CREATE TRIGGER harness_signins_fixed BEFORE UPDATE ON harness_signins
BEGIN
  SELECT RAISE(ABORT, 'a harness sign-in record is never changed');
END;
CREATE TRIGGER harness_signins_no_delete BEFORE DELETE ON harness_signins
BEGIN
  SELECT RAISE(ABORT, 'a harness sign-in record is never removed');
END;
-- (kept rows under 0033's rule)
CREATE TRIGGER harness_signins_id_kept BEFORE INSERT ON harness_signins
WHEN EXISTS (SELECT 1 FROM harness_signins WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (harness_signins)'); END;
CREATE TRIGGER harness_signins_id_positive AFTER INSERT ON harness_signins WHEN NEW.id <= 0
BEGIN SELECT RAISE(ABORT, 'a row''s id is positive (harness_signins)'); END;
