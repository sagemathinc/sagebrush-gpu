-- 0052: the record of a start admitted on a cached listing (start-route.ts; coordinator, Dec 7 2026, on the #502 follow-up).
-- A start lists fresh; only when that call fails does it fall back to the last listing that succeeded within
-- LISTING_TTL_MS, whose rate may be up to that old. Each such start is one row here (its machine and incarnation, the
-- listing's time, when it was admitted, and the rate it was admitted at), so a charge at a stale rate can be found and
-- reconciled. Append-only, with the kept-row guards. No existing row changes; no money moves.
CREATE TABLE cached_starts (
  machine_id TEXT NOT NULL REFERENCES machines (id),
  incarnation INTEGER NOT NULL CHECK (incarnation BETWEEN 1 AND 9007199254740991),
  listed_at_ms INTEGER NOT NULL CHECK (listed_at_ms BETWEEN 0 AND 9007199254740991),
  admitted_ms INTEGER NOT NULL CHECK (admitted_ms BETWEEN 0 AND 9007199254740991),
  provider_cost_per_hour INTEGER NOT NULL CHECK (provider_cost_per_hour BETWEEN 0 AND 9007199254740991),
  margin_bps INTEGER NOT NULL CHECK (margin_bps BETWEEN 0 AND 1000000),
  PRIMARY KEY (machine_id, incarnation),
  CHECK (listed_at_ms <= admitted_ms)
) STRICT;
CREATE TRIGGER cached_starts_fixed BEFORE UPDATE ON cached_starts
BEGIN
  SELECT RAISE(ABORT, 'a cached-start record is never changed');
END;
CREATE TRIGGER cached_starts_no_delete BEFORE DELETE ON cached_starts
BEGIN
  SELECT RAISE(ABORT, 'a cached-start record is never removed');
END;
-- (kept rows under 0033's rule)
CREATE TRIGGER cached_starts_machine_id_incarnation_kept BEFORE INSERT ON cached_starts
WHEN EXISTS (SELECT 1 FROM cached_starts WHERE machine_id = NEW.machine_id AND incarnation = NEW.incarnation)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (cached_starts_machine_id_incarnation: machine_id, incarnation)'); END;
CREATE TRIGGER cached_starts_rowid_kept BEFORE INSERT ON cached_starts
WHEN EXISTS (SELECT 1 FROM cached_starts WHERE rowid = NEW.rowid)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (cached_starts)'); END;
CREATE TRIGGER cached_starts_rowid_positive AFTER INSERT ON cached_starts WHEN NEW.rowid <= 0
BEGIN SELECT RAISE(ABORT, 'a row''s id is positive (cached_starts)'); END;
