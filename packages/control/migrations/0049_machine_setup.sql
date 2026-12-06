-- 0049: the host install at boot (William's ruling, Dec 4 2026: a pod starts from the provider's stock image and
-- installs the agent host at boot, by the same path as a user's own machine). The enrolled agent installs it alongside
-- the restore of the member's home, and reports how it goes in its heartbeat (`setup`). On a launch that requires it,
-- the machine isn't ready ("installing") until the agent reports the install done; a failed or overdue install fails
-- the start ("setupFailed").
-- - launches.setup_required: whether the launch's agent reports its install (the release's SBGPU_SETUP_REQUIRED, fixed
--   at the intent). 0 for every launch before this, and for releases whose agent doesn't install at boot.
-- - machine_setup: one row per incarnation of such a launch once its agent reported, or its deadline passed. state
--   moves only forward: installing -> done | failed (or straight to either), and done and failed are final. step is the
--   install's last reported step from a closed list (null only when the deadline passed before any report); error (only
--   when failed) the agent's word from a closed list, or 'deadline' (control's own: not done SETUP_DEADLINE_MS after
--   enroll); detail (only with install_failed) the installer's own word. uptime_s is the agent's uptime at the report
--   that last moved the row, so a delayed older report never moves it back. Words only, never free text.
ALTER TABLE launches ADD COLUMN setup_required INTEGER NOT NULL DEFAULT 0 CHECK (setup_required IN (0, 1));
CREATE TABLE machine_setup (
  machine_id TEXT NOT NULL REFERENCES machines (id),
  incarnation INTEGER NOT NULL CHECK (incarnation BETWEEN 0 AND 9007199254740991),
  state TEXT NOT NULL CHECK (state IN ('installing', 'done', 'failed')),
  step TEXT CHECK (step IS NULL OR step IN ('preflight', 'fetch_node', 'fetch_agent', 'fetch_engine', 'install')),
  error TEXT CHECK (error IS NULL OR error IN ('no_space', 'preflight', 'fetch_failed', 'hash_mismatch', 'install_failed', 'deadline')),
  detail TEXT CHECK (detail IS NULL OR detail IN ('usage', 'not_regular', 'untrusted_path', 'hash_mismatch', 'unsafe_member', 'extract_failed',
    'not_a_bundle', 'engine_pin', 'node_broken', 'io')),
  uptime_s INTEGER NOT NULL CHECK (uptime_s BETWEEN 0 AND 10000000),
  since_ms INTEGER NOT NULL CHECK (since_ms BETWEEN 0 AND 9007199254740991),
  updated_ms INTEGER NOT NULL CHECK (updated_ms BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY (machine_id, incarnation),
  CHECK (step IS NOT NULL OR error = 'deadline'),
  CHECK ((state = 'failed') = (error IS NOT NULL)),
  CHECK (detail IS NULL OR error = 'install_failed')
);
-- (only forward: a final row is never changed, nor its identity)
CREATE TRIGGER machine_setup_forward BEFORE UPDATE ON machine_setup
WHEN OLD.state IN ('done', 'failed') OR NEW.machine_id IS NOT OLD.machine_id OR NEW.incarnation IS NOT OLD.incarnation OR NEW.since_ms IS NOT OLD.since_ms
BEGIN
  SELECT RAISE(ABORT, 'a machine''s setup only moves forward');
END;
-- machine_heartbeats: a report is kept over the stored one when it is later in the agent's uptime (its process clock,
-- one agent process per incarnation), and at equal uptime when it arrived later, so a delayed older report never
-- replaces a newer one whatever their arrival (Codex's final round on #300). The trigger states that order (was:
-- arrival only, 0013 as kept by 0046).
DROP TRIGGER machine_heartbeats_newer;
CREATE TRIGGER machine_heartbeats_newer BEFORE UPDATE ON machine_heartbeats
WHEN NEW.uptime_s < OLD.uptime_s OR (NEW.uptime_s = OLD.uptime_s AND NEW.last_ms <= OLD.last_ms)
BEGIN SELECT RAISE(ABORT, 'a heartbeat report is only replaced by a newer one'); END;
