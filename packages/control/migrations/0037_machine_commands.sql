-- The commands control sends a machine's agent (saving, control's side, design r1; SEC DESIGN CLEAR
-- with D1-D7): a "save" ("Save now") or a "stop-after-save", for one machine incarnation, delivered in
-- the heartbeat's answer until the agent closes it through save-status. At most one open per op per
-- incarnation (concurrent requests can't both open one). A command is delivered and closed once each;
-- nothing else about it ever changes, and it's never removed (a kept table under 0033's rule).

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
  snapshot_id TEXT CHECK (snapshot_id IS NULL OR (length(snapshot_id) = 24 AND snapshot_id GLOB 'snp_*')),
  CHECK ((done_ms IS NULL) = (outcome IS NULL)),
  CHECK (outcome IS NOT NULL OR (error IS NULL AND snapshot_id IS NULL)),
  CHECK (outcome IS NOT 'done' OR (snapshot_id IS NOT NULL AND error IS NULL)),
  CHECK (outcome IS NOT 'failed' OR (error IS NOT NULL AND snapshot_id IS NULL))
) STRICT;

CREATE UNIQUE INDEX machine_commands_open ON machine_commands (machine_id, incarnation, op) WHERE done_ms IS NULL;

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

-- 0033's guards, as kept-rows.ts generates them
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
