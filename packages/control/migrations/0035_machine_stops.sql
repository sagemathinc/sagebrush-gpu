-- Who asked a machine's incarnation to stop, when a person did (the machine routes, design r2;
-- SEC and LIMITS clear): the member who owns it, or staff (assistant and above, on any machine
-- in the project). The launch record keeps why it ends (terminate_reason member-stop); this keeps
-- by whom, so a staff stop reads as the manager's. Written in the stop's own batch, with the mark,
-- at most once per incarnation, and never changed.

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
