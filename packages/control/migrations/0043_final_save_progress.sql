-- The final save's progress and its hold (the final-save reserve ruling, Dec 3; SEC's (a) and its conditions).
-- - save_progress: per machine incarnation saving before its stop, a baseline of the bytes its agent reported
--   uploaded (bytes_done) and when it was taken (window_ms), and when control last saw them grow by at least a
--   megabyte over that baseline within a minute of it (moved_ms; control's own clock). A report a minute or more after
--   the baseline without that growth takes a new baseline. While they keep growing, the stop's deadline extends,
--   never past the stop plus an hour. Bytes that go backwards or don't change never move it, and a report after the
--   effective deadline is never written (heartbeat.ts). Scheduling only: holds no money.
-- - save_holds: a FIRST final save (no completed save of the machine on record) that didn't finish by its deadline
--   keeps the pod running for at most 24 hours, so the student's files aren't lost: written once per incarnation by
--   the deadline job, never changed or removed (a kept record). A retried save that completes, a skip, or the
--   24 hours end it, as any stop ends. Billed as any saving machine is, at its pinned rate.

CREATE TABLE save_progress (
  machine_id TEXT NOT NULL REFERENCES machines (id),
  incarnation INTEGER NOT NULL CHECK (incarnation BETWEEN 0 AND 9007199254740991),
  bytes_done INTEGER NOT NULL CHECK (bytes_done BETWEEN 0 AND 9007199254740991),
  moved_ms INTEGER NOT NULL CHECK (moved_ms BETWEEN 0 AND 9007199254740991),
  window_ms INTEGER NOT NULL CHECK (window_ms BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY (machine_id, incarnation)
) STRICT;

-- (bytes only grow, and the times they last moved and were last taken only move forward)
CREATE TRIGGER save_progress_forward BEFORE UPDATE ON save_progress
WHEN NEW.bytes_done < OLD.bytes_done OR NEW.moved_ms < OLD.moved_ms OR NEW.window_ms < OLD.window_ms OR NEW.machine_id IS NOT OLD.machine_id OR NEW.incarnation IS NOT OLD.incarnation
BEGIN
  SELECT RAISE(ABORT, 'a save''s progress only moves forward');
END;

CREATE TABLE save_holds (
  machine_id TEXT NOT NULL REFERENCES machines (id),
  incarnation INTEGER NOT NULL CHECK (incarnation BETWEEN 0 AND 9007199254740991),
  since_ms INTEGER NOT NULL CHECK (since_ms BETWEEN 0 AND 9007199254740991),
  -- at most a day after it began
  until_ms INTEGER NOT NULL CHECK (until_ms > since_ms AND until_ms - since_ms <= 86400000),
  PRIMARY KEY (machine_id, incarnation)
) STRICT;

CREATE TRIGGER save_holds_fixed BEFORE UPDATE ON save_holds
BEGIN
  SELECT RAISE(ABORT, 'a save hold is never changed');
END;
CREATE TRIGGER save_holds_no_delete BEFORE DELETE ON save_holds
BEGIN
  SELECT RAISE(ABORT, 'a save hold is never removed');
END;
-- A kept record (0033's rule): never replaced through a conflict (its rowid or its key).
CREATE TRIGGER save_holds_rowid_kept BEFORE INSERT ON save_holds
WHEN EXISTS (SELECT 1 FROM save_holds WHERE rowid = NEW.rowid)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (save_holds)'); END;
CREATE TRIGGER save_holds_rowid_positive AFTER INSERT ON save_holds WHEN NEW.rowid <= 0
BEGIN SELECT RAISE(ABORT, 'a row''s rowid is positive (save_holds)'); END;
CREATE TRIGGER save_holds_machine_id_incarnation_kept BEFORE INSERT ON save_holds
WHEN EXISTS (SELECT 1 FROM save_holds WHERE machine_id = NEW.machine_id AND incarnation = NEW.incarnation)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (save_holds_machine_id_incarnation: machine_id, incarnation)'); END;
