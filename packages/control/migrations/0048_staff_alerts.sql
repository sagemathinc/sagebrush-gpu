-- 0048: control's alerts, kept where staff can read them (the coordinator's ruling on #276, Dec 4 2026: a held final
-- save must be seen within minutes, without Cloudflare access).
-- - staff_alerts: one row per "control: alert: ..." line, as ids only: its kind, the machine and incarnation, the
--   member, and a hold's end. Never the line's free text (which may carry an error message or an amount). Read by a
--   project's staff (their projects' machines) or by the alerts-reader token (GET /v1/staff/alerts). Not a kept
--   record: old rows may be pruned.
-- - alerts_feed_polls: the reader token's fixed one-minute windows and their request counts (its rate limit).
CREATE TABLE staff_alerts (
  -- (AUTOINCREMENT: a pruned id is never reused, so a reader's cursor never skips a newer alert)
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at_ms INTEGER NOT NULL CHECK (at_ms BETWEEN 0 AND 9007199254740991),
  kind TEXT NOT NULL CHECK (kind IN ('hold', 'hold-ended', 'agent-silent', 'heartbeat-lost', 'other')),
  machine_id TEXT CHECK (machine_id IS NULL OR (length(machine_id) = 24 AND machine_id GLOB 'mch_*')),
  incarnation INTEGER CHECK (incarnation IS NULL OR incarnation BETWEEN 0 AND 9007199254740991),
  member_id TEXT CHECK (member_id IS NULL OR (length(member_id) = 24 AND member_id GLOB 'mbr_*')),
  until_ms INTEGER CHECK (until_ms IS NULL OR until_ms BETWEEN 0 AND 9007199254740991),
  CHECK (until_ms IS NULL OR kind = 'hold')
) STRICT;
CREATE INDEX staff_alerts_machine ON staff_alerts (machine_id, id);
CREATE TRIGGER staff_alerts_fixed BEFORE UPDATE ON staff_alerts
BEGIN SELECT RAISE(ABORT, 'an alert is never changed'); END;
CREATE TABLE alerts_feed_polls (
  window_ms INTEGER PRIMARY KEY CHECK (window_ms BETWEEN 0 AND 9007199254740991 AND window_ms % 60000 = 0),
  n INTEGER NOT NULL CHECK (n BETWEEN 1 AND 1000000)
) STRICT;
