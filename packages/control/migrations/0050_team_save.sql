-- 0050: the team folder's save (layout C, William's (a), Dec 5 2026: ~/team has one writer at a time, through
-- control's lease; everyone else reads it). Each team has its own repository under teams/<project>/<team>/, kept
-- whole by an indefinite R2 lock (SEC's T1 and Q-A): nothing there is ever overwritten or deleted by a pod.
-- - teams.repo_key_id: the repository's key id (64 hex), written once when control creates the repository; the host
--   opens with exactly that key (so extra keys/ files are never tried). Null until then: no repository, no lease.
-- - team_leases: the team's current writer, at most one per team. Taken at enroll; released when the holder's launch
--   ends (never at a first lost heartbeat), broken by a manager, or expired at until_ms (the holder launch's own
--   session bound). The row goes when released; the history is team_lease_events.
-- - team_lease_events: every take, release, expiry and break (who broke it), append-only.
-- - team_snapshots: the snapshot each good team save of the lease holder made, append-only. A restore uses the
--   latest row only, never a listing of the repository.
-- - team_mints: every team credential minted (as storage_mints for a member's own prefix), append-only.
-- - storage_locks: the deploy's check, per bucket, that the lock rule on teams/ is in place. team-save is minted only while
--   it says so; the deploy writes it after verifying the rule with the bucket-admin token.

-- (launches.team_save: whether the launch's release saves the team folder (SBGPU_TEAM_SAVE, fixed at the intent, as
-- setup_required); the ~/team link, its exclude and the team save all turn on together with it)
ALTER TABLE launches ADD COLUMN team_save INTEGER NOT NULL DEFAULT 0 CHECK (team_save IN (0, 1));
-- (launches.team_id: the team the launch's machine writes or reads, fixed at its enroll, so its grants, its lease and its
-- view always name one team; a member who moves teams or leaves gets no fresh team grant from it; Codex 4 and 5 on #449)
ALTER TABLE launches ADD COLUMN team_id TEXT REFERENCES teams (id);
ALTER TABLE teams ADD COLUMN repo_key_id TEXT CHECK (repo_key_id IS NULL OR (length(CAST(repo_key_id AS BLOB)) = 64 AND instr(CAST(repo_key_id AS BLOB), x'00') = 0 AND repo_key_id NOT GLOB '*[^0-9a-f]*'));
CREATE TRIGGER teams_repo_key_once BEFORE UPDATE OF repo_key_id ON teams
WHEN OLD.repo_key_id IS NOT NULL AND NEW.repo_key_id IS NOT OLD.repo_key_id
BEGIN
  SELECT RAISE(ABORT, 'a team''s repository key is written once');
END;

CREATE TABLE team_leases (
  team_id TEXT PRIMARY KEY REFERENCES teams (id),
  machine_id TEXT NOT NULL REFERENCES machines (id),
  incarnation INTEGER NOT NULL CHECK (incarnation BETWEEN 1 AND 9007199254740991),
  since_ms INTEGER NOT NULL CHECK (since_ms BETWEEN 0 AND 9007199254740991),
  until_ms INTEGER NOT NULL CHECK (until_ms BETWEEN 0 AND 9007199254740991),
  CHECK (until_ms > since_ms)
) STRICT;
CREATE INDEX team_leases_machine ON team_leases (machine_id, incarnation);
CREATE INDEX team_leases_until ON team_leases (until_ms);
CREATE TRIGGER team_leases_fixed BEFORE UPDATE ON team_leases
BEGIN
  SELECT RAISE(ABORT, 'a team lease is never changed (released and taken again)');
END;

CREATE TABLE team_lease_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id TEXT NOT NULL REFERENCES teams (id),
  at_ms INTEGER NOT NULL CHECK (at_ms BETWEEN 0 AND 9007199254740991),
  kind TEXT NOT NULL CHECK (kind IN ('taken', 'released', 'expired', 'broken')),
  machine_id TEXT NOT NULL REFERENCES machines (id),
  incarnation INTEGER NOT NULL CHECK (incarnation BETWEEN 1 AND 9007199254740991),
  -- (who broke it: the breaking manager's user id (the session's); only for a break)
  by_id TEXT CHECK (by_id IS NULL OR length(by_id) BETWEEN 1 AND 64),
  CHECK ((kind = 'broken') = (by_id IS NOT NULL))
) STRICT;
CREATE INDEX team_lease_events_machine ON team_lease_events (machine_id, incarnation, kind);
CREATE TRIGGER team_lease_events_fixed BEFORE UPDATE ON team_lease_events
BEGIN
  SELECT RAISE(ABORT, 'a team lease event is never changed');
END;
CREATE TRIGGER team_lease_events_no_delete BEFORE DELETE ON team_lease_events
BEGIN
  SELECT RAISE(ABORT, 'a team lease event is never removed');
END;

CREATE TABLE team_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id TEXT NOT NULL REFERENCES teams (id),
  snapshot_id TEXT NOT NULL CHECK (length(CAST(snapshot_id AS BLOB)) = 64 AND instr(CAST(snapshot_id AS BLOB), x'00') = 0 AND snapshot_id NOT GLOB '*[^0-9a-f]*'),
  machine_id TEXT NOT NULL REFERENCES machines (id),
  incarnation INTEGER NOT NULL CHECK (incarnation BETWEEN 1 AND 9007199254740991),
  at_ms INTEGER NOT NULL CHECK (at_ms BETWEEN 0 AND 9007199254740991)
) STRICT;
CREATE INDEX team_snapshots_latest ON team_snapshots (team_id, id);
CREATE TRIGGER team_snapshots_fixed BEFORE UPDATE ON team_snapshots
BEGIN
  SELECT RAISE(ABORT, 'a team snapshot record is never changed');
END;
CREATE TRIGGER team_snapshots_no_delete BEFORE DELETE ON team_snapshots
BEGIN
  SELECT RAISE(ABORT, 'a team snapshot record is never removed');
END;

CREATE TABLE team_mints (
  team_id TEXT NOT NULL REFERENCES teams (id),
  machine_id TEXT NOT NULL REFERENCES machines (id),
  incarnation INTEGER NOT NULL CHECK (incarnation BETWEEN 1 AND 9007199254740991),
  purpose TEXT NOT NULL CHECK (purpose IN ('team-restore', 'team-save')),
  access_key_id TEXT NOT NULL CHECK (length(access_key_id) BETWEEN 1 AND 128),
  minted_ms INTEGER NOT NULL CHECK (minted_ms BETWEEN 0 AND 9007199254740991),
  expires_ms INTEGER NOT NULL CHECK (expires_ms BETWEEN 0 AND 9007199254740991),
  CHECK (expires_ms > minted_ms AND expires_ms - minted_ms <= 3600000)
) STRICT;
CREATE INDEX team_mints_machine ON team_mints (machine_id, incarnation, purpose, minted_ms);
CREATE TRIGGER team_mints_fixed BEFORE UPDATE ON team_mints
BEGIN
  SELECT RAISE(ABORT, 'a team mint record is never changed');
END;
CREATE TRIGGER team_mints_no_delete BEFORE DELETE ON team_mints
BEGIN
  SELECT RAISE(ABORT, 'a team mint record is never removed');
END;

-- (per bucket: a check of one bucket never counts for another configured against the same database; Codex final 3 on #449)
CREATE TABLE storage_locks (
  prefix TEXT NOT NULL CHECK (prefix IN ('teams/')),
  bucket TEXT NOT NULL CHECK (length(CAST(bucket AS BLOB)) BETWEEN 3 AND 63 AND bucket NOT GLOB '*[^a-z0-9-]*'),
  checked_ms INTEGER NOT NULL CHECK (checked_ms BETWEEN 0 AND 9007199254740991),
  rule_ok INTEGER NOT NULL CHECK (rule_ok IN (0, 1)),
  PRIMARY KEY (prefix, bucket)
) STRICT;

-- (kept rows under 0033's rule: an insert never replaces one, and keys stay positive)
CREATE TRIGGER team_lease_events_id_kept BEFORE INSERT ON team_lease_events
WHEN EXISTS (SELECT 1 FROM team_lease_events WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (team_lease_events)'); END;
CREATE TRIGGER team_lease_events_id_positive AFTER INSERT ON team_lease_events WHEN NEW.id <= 0
BEGIN SELECT RAISE(ABORT, 'a row''s id is positive (team_lease_events)'); END;
CREATE TRIGGER team_snapshots_id_kept BEFORE INSERT ON team_snapshots
WHEN EXISTS (SELECT 1 FROM team_snapshots WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (team_snapshots)'); END;
CREATE TRIGGER team_snapshots_id_positive AFTER INSERT ON team_snapshots WHEN NEW.id <= 0
BEGIN SELECT RAISE(ABORT, 'a row''s id is positive (team_snapshots)'); END;
CREATE TRIGGER team_mints_rowid_kept BEFORE INSERT ON team_mints
WHEN EXISTS (SELECT 1 FROM team_mints WHERE rowid = NEW.rowid)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (team_mints)'); END;
CREATE TRIGGER team_mints_rowid_positive AFTER INSERT ON team_mints WHEN NEW.rowid <= 0
BEGIN SELECT RAISE(ABORT, 'a row''s rowid is positive (team_mints)'); END;

-- machine_heartbeats: the team folder's state as the agent last reported it (its heartbeat's optional `team`: restoring,
-- restored, restore_failed or save_failed), for the view.
ALTER TABLE machine_heartbeats ADD COLUMN team_state TEXT CHECK (team_state IS NULL OR team_state IN ('restoring', 'restored', 'restore_failed', 'save_failed'));
-- team_rescues: the machine incarnations whose stop copied unsaved team edits into the home (`rescued: true` in a
-- heartbeat), for the view. Its own table, append-only, so a report older than the stored one (which never replaces it)
-- still records the rescue (Codex final 4 on #449).
CREATE TABLE team_rescues (
  machine_id TEXT NOT NULL REFERENCES machines (id),
  incarnation INTEGER NOT NULL CHECK (incarnation BETWEEN 1 AND 9007199254740991),
  at_ms INTEGER NOT NULL CHECK (at_ms BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY (machine_id, incarnation)
) STRICT;
CREATE TRIGGER team_rescues_fixed BEFORE UPDATE ON team_rescues
BEGIN
  SELECT RAISE(ABORT, 'a team rescue record is never changed');
END;
CREATE TRIGGER team_rescues_no_delete BEFORE DELETE ON team_rescues
BEGIN
  SELECT RAISE(ABORT, 'a team rescue record is never removed');
END;
CREATE TRIGGER team_rescues_machine_id_incarnation_kept BEFORE INSERT ON team_rescues
WHEN EXISTS (SELECT 1 FROM team_rescues WHERE machine_id = NEW.machine_id AND incarnation = NEW.incarnation)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (team_rescues_machine_id_incarnation: machine_id, incarnation)'); END;
CREATE TRIGGER team_rescues_rowid_kept BEFORE INSERT ON team_rescues
WHEN EXISTS (SELECT 1 FROM team_rescues WHERE rowid = NEW.rowid)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (team_rescues)'); END;
CREATE TRIGGER team_rescues_rowid_positive AFTER INSERT ON team_rescues WHEN NEW.rowid <= 0
BEGIN SELECT RAISE(ABORT, 'a row''s rowid is positive (team_rescues)'); END;
