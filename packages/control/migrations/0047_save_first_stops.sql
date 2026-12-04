-- 0047: every stop saves first (William's rulings, Dec 3 2026: "stop" means save and delete; a fixed time limit or a
-- budget stop that shuts down without saving is "very very bad").
-- - machine_stops.reason: why control stopped the machine itself, when it did: 'max-session' (its time limit) or
--   'hard-stop' (its allocation's money). NULL for a person's stop (the member's, or staff's: by_staff). The stop
--   goes through the same save-first path as a member's; this keeps why, so the view says so after the save, and the
--   launch's terminate_reason is taken from it when the save ends. Written with the stop row, never changed (the
--   row is kept and fixed: 0038's triggers).
-- - launches.heartbeat_lost_ms: when control first found the launch's agent silent past its heartbeat due time. The
--   pod isn't ended then: it's kept (billed) for a grace, in case it comes back; a heartbeat clears this. Only at
--   the grace's end is the launch marked to end (heartbeat-lost).
ALTER TABLE machine_stops ADD COLUMN reason TEXT
  CHECK (reason IS NULL OR reason IN ('max-session', 'hard-stop'));
ALTER TABLE launches ADD COLUMN heartbeat_lost_ms INTEGER
  CHECK (heartbeat_lost_ms IS NULL OR (typeof(heartbeat_lost_ms) = 'integer' AND heartbeat_lost_ms BETWEEN 0 AND 9007199254740991));
