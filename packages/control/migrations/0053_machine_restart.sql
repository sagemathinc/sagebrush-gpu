-- A stopped machine started again (restartMachine, POST /v1/machines/:id/start): incarnation n+1 on a fresh offer, in
-- one guarded UPDATE of its row (start.ts). The coordinator's ruling (Dec 7 2026): this migration is exactly the
-- trigger relaxation and machines.started_ms.
--
-- 1. What admission pins on a machine (its admitted rate, its provider and data center, its area keys) and its
--    incarnation change only together, on a restart: OLD.state = 'stopped', NEW.state = 'starting' and
--    NEW.incarnation = OLD.incarnation + 1. Never otherwise. (The rate was fixed for the machine's life (0019/0032);
--    the area keys could change through any final state (0017/0032), which no code used; provider, data center and
--    incarnation had no guard.) Every child table is keyed per incarnation, so incarnation n's rows, tokens and rate
--    stay as they were.
-- 2. machines.started_ms: when the current incarnation was admitted, so the stale-start cleanup times a restarted
--    machine from its restart, not from its creation. Existing rows: their creation, which is when their one
--    incarnation was admitted.

DROP TRIGGER machines_admitted_rate_fixed;
DROP TRIGGER machines_area_keys_pinned;

CREATE TRIGGER machines_restart_pinned BEFORE UPDATE OF admitted_cost_per_hour, admitted_margin_bps, provider, data_center, member_area_key, team_area_key, incarnation ON machines
WHEN (NEW.admitted_cost_per_hour IS NOT OLD.admitted_cost_per_hour OR NEW.admitted_margin_bps IS NOT OLD.admitted_margin_bps
      OR NEW.provider IS NOT OLD.provider OR NEW.data_center IS NOT OLD.data_center
      OR NEW.member_area_key IS NOT OLD.member_area_key OR NEW.team_area_key IS NOT OLD.team_area_key
      OR NEW.incarnation IS NOT OLD.incarnation)
  AND NOT (OLD.state = 'stopped' AND NEW.state = 'starting' AND NEW.incarnation = OLD.incarnation + 1)
BEGIN
  SELECT RAISE(ABORT, 'a machine''s admission and incarnation change only on a restart from stopped');
END;

ALTER TABLE machines ADD COLUMN started_ms INTEGER CHECK (started_ms IS NULL OR started_ms BETWEEN 0 AND 9007199254740991);
UPDATE machines SET started_ms = created_ms;
