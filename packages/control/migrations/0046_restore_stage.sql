-- The restore stage at a machine's start (G13r, Dec 3) and the backup engine's own snapshot ids (G3b), on the two
-- tables that hold an agent's save reports:
-- - machine_heartbeats.save_state also takes 'restoring' (the host restoring the member's home, with progress) and
--   'awaiting_key' (waiting for the member's device to unlock it). A failed restore is 'failed' with error
--   'restoring', as before. save_bytes_done may be reported with save_bytes_total unknown (NULL); when both are
--   there, done <= total, as before; a total never comes without its done.
-- - machine_commands.snapshot_id also takes the engine's (rustic's) snapshot id: 64 lowercase hex. Control never
--   makes snapshot ids; they come from the agent.
-- Every heartbeat value is the pod's (its user's) report: untrusted input, bounded here and in heartbeat.ts.
--
-- Each table is rebuilt as 0032 rebuilds one: its rows held aside, the table dropped and created again under its
-- own name with the new CHECKs, the rows put back column by column with their rowids (kept rows keep their identity,
-- 0033), its index recreated. The triggers on it
-- (nothing else names these tables) are dropped first and recreated last, from their exact text. Foreign keys
-- are checked at the end of the migration's transaction. (The hex check is one short pattern: D1 refuses a GLOB
-- over 50 bytes, 0032.)
PRAGMA defer_foreign_keys = true;

DROP TRIGGER machine_heartbeats_newer;
DROP TRIGGER machine_commands_once;
DROP TRIGGER machine_commands_no_delete;
DROP TRIGGER machine_commands_rowid_kept;
DROP TRIGGER machine_commands_rowid_positive;
DROP TRIGGER machine_commands_id_kept;
DROP TRIGGER machine_commands_id_moved;
DROP TRIGGER machine_commands_open_kept;
DROP TRIGGER machine_commands_open_moved;
DROP TRIGGER machine_commands_rowid_fixed;

-- machine_heartbeats: save_state and the progress CHECK
CREATE TABLE machine_heartbeats__0046 AS SELECT rowid AS "rowid__0046", "machine_id", "incarnation", "last_ms", "uptime_s", "last_terminal_input_ms", "last_jupyter_activity_ms", "gpu_util_pct", "gpu_mem_used_mib", "idle_since_ms", "save_state", "save_last_ms", "save_bytes_done", "save_bytes_total", "save_error", "save_snapshot_id", "dirty_bytes" FROM machine_heartbeats;
DROP TABLE machine_heartbeats;
CREATE TABLE machine_heartbeats (
  machine_id TEXT NOT NULL REFERENCES machines (id),
  incarnation INTEGER NOT NULL CHECK (incarnation BETWEEN 0 AND 9007199254740991),
  last_ms INTEGER NOT NULL CHECK (last_ms BETWEEN 0 AND 9007199254740991),
  uptime_s INTEGER NOT NULL CHECK (uptime_s BETWEEN 0 AND 10000000),
  last_terminal_input_ms INTEGER CHECK (last_terminal_input_ms IS NULL OR last_terminal_input_ms BETWEEN 0 AND 9007199254740991),
  last_jupyter_activity_ms INTEGER CHECK (last_jupyter_activity_ms IS NULL OR last_jupyter_activity_ms BETWEEN 0 AND 9007199254740991),
  gpu_util_pct INTEGER CHECK (gpu_util_pct IS NULL OR gpu_util_pct BETWEEN 0 AND 100),
  gpu_mem_used_mib INTEGER CHECK (gpu_mem_used_mib IS NULL OR gpu_mem_used_mib BETWEEN 0 AND 4194304),
  idle_since_ms INTEGER CHECK (idle_since_ms IS NULL OR idle_since_ms BETWEEN 0 AND 9007199254740991),
  save_state TEXT NOT NULL CHECK (save_state IN ('idle', 'saving', 'failed', 'restoring', 'awaiting_key')),
  save_last_ms INTEGER CHECK (save_last_ms IS NULL OR save_last_ms BETWEEN 0 AND 9007199254740991),
  save_bytes_done INTEGER CHECK (save_bytes_done IS NULL OR save_bytes_done BETWEEN 0 AND 9007199254740991),
  save_bytes_total INTEGER CHECK (save_bytes_total IS NULL OR save_bytes_total BETWEEN 0 AND 9007199254740991),
  save_error TEXT CHECK (save_error IS NULL OR (length(CAST(save_error AS BLOB)) BETWEEN 1 AND 200 AND instr(save_error, char(0)) = 0)),
  save_snapshot_id TEXT CHECK (save_snapshot_id IS NULL OR (length(CAST(save_snapshot_id AS BLOB)) BETWEEN 1 AND 64 AND instr(save_snapshot_id, char(0)) = 0)),
  dirty_bytes INTEGER NOT NULL CHECK (dirty_bytes BETWEEN 0 AND 9007199254740991),
  CHECK ((save_bytes_total IS NULL OR save_bytes_done IS NOT NULL) AND (save_bytes_done IS NULL OR save_bytes_total IS NULL OR save_bytes_done <= save_bytes_total)),
  PRIMARY KEY (machine_id, incarnation)
) STRICT;
INSERT INTO machine_heartbeats ("rowid", "machine_id", "incarnation", "last_ms", "uptime_s", "last_terminal_input_ms", "last_jupyter_activity_ms", "gpu_util_pct", "gpu_mem_used_mib", "idle_since_ms", "save_state", "save_last_ms", "save_bytes_done", "save_bytes_total", "save_error", "save_snapshot_id", "dirty_bytes") SELECT "rowid__0046", "machine_id", "incarnation", "last_ms", "uptime_s", "last_terminal_input_ms", "last_jupyter_activity_ms", "gpu_util_pct", "gpu_mem_used_mib", "idle_since_ms", "save_state", "save_last_ms", "save_bytes_done", "save_bytes_total", "save_error", "save_snapshot_id", "dirty_bytes" FROM machine_heartbeats__0046 ORDER BY "rowid__0046";
DROP TABLE machine_heartbeats__0046;

-- machine_commands: snapshot_id
CREATE TABLE machine_commands__0046 AS SELECT rowid AS "rowid__0046", "id", "machine_id", "incarnation", "op", "created_ms", "name", "delivered_ms", "done_ms", "outcome", "error", "snapshot_id" FROM machine_commands;
DROP TABLE machine_commands;
CREATE TABLE machine_commands (
  id TEXT PRIMARY KEY CHECK (length(id) = 24 AND id GLOB 'cmd_*'),
  machine_id TEXT NOT NULL REFERENCES machines (id),
  incarnation INTEGER NOT NULL CHECK (incarnation BETWEEN 1 AND 9007199254740991),
  op TEXT NOT NULL CHECK (op IN ('save', 'stop-after-save')),
  created_ms INTEGER NOT NULL CHECK (created_ms BETWEEN 0 AND 9007199254740991),
  -- ("Save now" may name the snapshot its save produces: kept with the command until the snapshot list reads it)
  name TEXT CHECK (name IS NULL OR (op = 'save' AND length(name) BETWEEN 1 AND 64)),
  -- (first delivered in a heartbeat's answer; delivered again until closed)
  delivered_ms INTEGER CHECK (delivered_ms IS NULL OR delivered_ms BETWEEN created_ms AND 9007199254740991),
  done_ms INTEGER CHECK (done_ms IS NULL OR done_ms BETWEEN created_ms AND 9007199254740991),
  -- the agent's answer: done with the snapshot it committed, or failed in one of the fixed words
  outcome TEXT CHECK (outcome IN ('done', 'failed')),
  error TEXT CHECK (error IN ('quota', 'credentials', 'network', 'conflict', 'too-large', 'deadline', 'unreadable', 'restoring')),
  snapshot_id TEXT CHECK (snapshot_id IS NULL OR (length(snapshot_id) = 24 AND snapshot_id GLOB 'snp_*') OR (length(CAST(snapshot_id AS BLOB)) = 64 AND snapshot_id NOT GLOB '*[^0-9a-f]*')),
  CHECK ((done_ms IS NULL) = (outcome IS NULL)),
  CHECK (outcome IS NOT NULL OR (error IS NULL AND snapshot_id IS NULL)),
  CHECK (outcome IS NOT 'done' OR (snapshot_id IS NOT NULL AND error IS NULL)),
  CHECK (outcome IS NOT 'failed' OR (error IS NOT NULL AND snapshot_id IS NULL))
) STRICT;
INSERT INTO machine_commands ("rowid", "id", "machine_id", "incarnation", "op", "created_ms", "name", "delivered_ms", "done_ms", "outcome", "error", "snapshot_id") SELECT "rowid__0046", "id", "machine_id", "incarnation", "op", "created_ms", "name", "delivered_ms", "done_ms", "outcome", "error", "snapshot_id" FROM machine_commands__0046 ORDER BY "rowid__0046";
DROP TABLE machine_commands__0046;
CREATE UNIQUE INDEX machine_commands_open ON machine_commands (machine_id, incarnation, op) WHERE done_ms IS NULL;

-- the triggers, as they were
CREATE TRIGGER machine_heartbeats_newer BEFORE UPDATE ON machine_heartbeats
WHEN NEW.last_ms <= OLD.last_ms
BEGIN SELECT RAISE(ABORT, 'a heartbeat report is only replaced by a newer one'); END;
CREATE TRIGGER machine_commands_once BEFORE UPDATE ON machine_commands
WHEN NEW.id IS NOT OLD.id OR NEW.machine_id IS NOT OLD.machine_id OR NEW.incarnation IS NOT OLD.incarnation OR NEW.op IS NOT OLD.op OR NEW.created_ms IS NOT OLD.created_ms OR NEW.name IS NOT OLD.name
  OR (NEW.delivered_ms IS NOT OLD.delivered_ms AND OLD.delivered_ms IS NOT NULL)
  OR ((NEW.done_ms IS NOT OLD.done_ms OR NEW.outcome IS NOT OLD.outcome OR NEW.error IS NOT OLD.error OR NEW.snapshot_id IS NOT OLD.snapshot_id) AND OLD.done_ms IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'a command is delivered once and closed once, and nothing else changes');
END;
CREATE TRIGGER machine_commands_no_delete BEFORE DELETE ON machine_commands
BEGIN
  SELECT RAISE(ABORT, 'a command is never removed');
END;
CREATE TRIGGER machine_commands_rowid_kept BEFORE INSERT ON machine_commands
WHEN EXISTS (SELECT 1 FROM machine_commands WHERE rowid = NEW.rowid)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (machine_commands)'); END;
CREATE TRIGGER machine_commands_rowid_positive AFTER INSERT ON machine_commands WHEN NEW.rowid <= 0
BEGIN SELECT RAISE(ABORT, 'a row''s rowid is positive (machine_commands)'); END;
CREATE TRIGGER machine_commands_id_kept BEFORE INSERT ON machine_commands
WHEN EXISTS (SELECT 1 FROM machine_commands WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (machine_commands_id: id)'); END;
CREATE TRIGGER machine_commands_id_moved BEFORE UPDATE ON machine_commands
WHEN EXISTS (SELECT 1 FROM machine_commands WHERE id = NEW.id AND rowid <> OLD.rowid)
BEGIN SELECT RAISE(ABORT, 'an update never meets another kept row (machine_commands_id: id)'); END;
CREATE TRIGGER machine_commands_open_kept BEFORE INSERT ON machine_commands
WHEN (NEW.done_ms IS NULL) AND EXISTS (SELECT 1 FROM machine_commands WHERE machine_id = NEW.machine_id AND incarnation = NEW.incarnation AND op = NEW.op AND (done_ms IS NULL))
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (machine_commands_open: machine_id, incarnation, op)'); END;
CREATE TRIGGER machine_commands_open_moved BEFORE UPDATE ON machine_commands
WHEN (NEW.done_ms IS NULL) AND EXISTS (SELECT 1 FROM machine_commands WHERE machine_id = NEW.machine_id AND incarnation = NEW.incarnation AND op = NEW.op AND (done_ms IS NULL) AND rowid <> OLD.rowid)
BEGIN SELECT RAISE(ABORT, 'an update never meets another kept row (machine_commands_open: machine_id, incarnation, op)'); END;
CREATE TRIGGER machine_commands_rowid_fixed BEFORE UPDATE ON machine_commands WHEN NEW.rowid IS NOT OLD.rowid
BEGIN SELECT RAISE(ABORT, 'a row''s rowid never changes (machine_commands)'); END;
