-- Who asked a machine's incarnation to stop, when a person did (the machine routes, design r2;
-- SEC and LIMITS clear): the member who owns it, or staff (assistant and above, on any machine
-- in the project). The launch record keeps why it ends (terminate_reason member-stop); this keeps
-- by whom, so a staff stop reads as the manager's. Written in the stop's own batch, with the mark,
-- at most once per incarnation, and never changed or removed (a kept record).

CREATE TABLE machine_stops (
  machine_id TEXT NOT NULL REFERENCES machines (id),
  incarnation INTEGER NOT NULL CHECK (incarnation BETWEEN 0 AND 9007199254740991),
  by_staff INTEGER NOT NULL CHECK (by_staff IN (0, 1)),
  -- whether the final save was skipped on purpose (save=false: manager and above only)
  skip_save INTEGER NOT NULL CHECK (skip_save IN (0, 1)),
  at_ms INTEGER NOT NULL CHECK (at_ms BETWEEN 0 AND 9007199254740991),
  CHECK (skip_save = 0 OR by_staff = 1),
  PRIMARY KEY (machine_id, incarnation)
) STRICT;

CREATE TRIGGER machine_stops_fixed BEFORE UPDATE ON machine_stops
BEGIN
  SELECT RAISE(ABORT, 'a stop request is never changed');
END;

-- A kept record (0033's rule): never removed, and never replaced through a conflict (its rowid or its key).
CREATE TRIGGER machine_stops_no_delete BEFORE DELETE ON machine_stops
BEGIN
  SELECT RAISE(ABORT, 'a stop request is never removed');
END;
CREATE TRIGGER machine_stops_rowid_kept BEFORE INSERT ON machine_stops
WHEN EXISTS (SELECT 1 FROM machine_stops WHERE rowid = NEW.rowid)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (machine_stops)'); END;
CREATE TRIGGER machine_stops_rowid_positive AFTER INSERT ON machine_stops WHEN NEW.rowid <= 0
BEGIN SELECT RAISE(ABORT, 'a row''s rowid is positive (machine_stops)'); END;
CREATE TRIGGER machine_stops_machine_id_incarnation_kept BEFORE INSERT ON machine_stops
WHEN EXISTS (SELECT 1 FROM machine_stops WHERE machine_id = NEW.machine_id AND incarnation = NEW.incarnation)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (machine_stops_machine_id_incarnation: machine_id, incarnation)'); END;
