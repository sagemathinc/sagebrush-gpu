-- 0049: the host install at boot (William's ruling, Dec 4 2026: a pod starts from the provider's stock image and
-- installs the agent host at boot, by the same path as a user's own machine). The enrolled agent installs it before
-- the member's home is restored, and reports how it goes in its heartbeat (`setup`). Until it's done the machine
-- isn't ready ("installing"); a failed install fails the start ("setupFailed").
-- - machine_setup: one row per incarnation whose agent reported an install. state moves only forward: installing ->
--   done | failed, and done and failed are final. step is the install's step from a closed list; error (only when
--   failed) the agent's word from a closed list, or 'deadline' (control's own: still installing SETUP_DEADLINE_MS
--   after enroll); detail (only with install_failed) the installer's own word. uptime_s is the agent's uptime at the
--   report that last moved the row, so a delayed older report never moves it back. Words only, never free text.
CREATE TABLE machine_setup (
  machine_id TEXT NOT NULL REFERENCES machines (id),
  incarnation INTEGER NOT NULL CHECK (incarnation BETWEEN 0 AND 9007199254740991),
  state TEXT NOT NULL CHECK (state IN ('installing', 'done', 'failed')),
  step TEXT NOT NULL CHECK (step IN ('preflight', 'fetch_node', 'fetch_agent', 'fetch_engine', 'install')),
  error TEXT CHECK (error IS NULL OR error IN ('no_space', 'preflight', 'fetch_failed', 'hash_mismatch', 'install_failed', 'deadline')),
  detail TEXT CHECK (detail IS NULL OR detail IN ('usage', 'not_regular', 'untrusted_path', 'hash_mismatch', 'unsafe_member', 'extract_failed',
    'not_a_bundle', 'engine_pin', 'node_broken', 'io')),
  uptime_s INTEGER NOT NULL CHECK (uptime_s BETWEEN 0 AND 10000000),
  since_ms INTEGER NOT NULL CHECK (since_ms BETWEEN 0 AND 9007199254740991),
  updated_ms INTEGER NOT NULL CHECK (updated_ms BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY (machine_id, incarnation),
  CHECK ((state = 'failed') = (error IS NOT NULL)),
  CHECK (detail IS NULL OR error = 'install_failed'),
  CHECK (updated_ms >= since_ms)
);
-- (only forward: a final row is never changed, and nothing goes back to installing)
CREATE TRIGGER machine_setup_forward BEFORE UPDATE ON machine_setup
WHEN OLD.state <> 'installing' OR NEW.machine_id IS NOT OLD.machine_id OR NEW.incarnation IS NOT OLD.incarnation OR NEW.since_ms IS NOT OLD.since_ms
BEGIN
  SELECT RAISE(ABORT, 'a machine''s setup only moves forward');
END;
