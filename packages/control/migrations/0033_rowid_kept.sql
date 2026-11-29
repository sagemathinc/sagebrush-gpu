-- Kept rows can't be replaced through a conflict (the Codex P2 on #125, and SEC's H1 and H2 on #143). A kept table
-- refuses DELETE (a BEFORE DELETE abort), but a delete made by conflict resolution fires no trigger: INSERT OR
-- REPLACE (or REPLACE, or an upsert) meeting a kept row's rowid or a unique key deletes that row, and so does an
-- UPDATE OR REPLACE that moves a row onto another's rowid or key. So, for each kept table:
-- - its rowid on insert. When implicit: <table>_rowid_kept (BEFORE INSERT) refuses an insert whose rowid a kept row
--   has (an insert that lets SQLite choose sees NEW.rowid as -1 here, which no kept row has), and
--   <table>_rowid_positive (AFTER INSERT, where NEW.rowid is the real one) keeps rowids positive, so no row sits at
--   -1 to meet every ordinary insert after it (SEC's N1 on #125). credential_events' rowid is its INTEGER PRIMARY
--   KEY: an insert naming an existing id is refused. An auto insert sees NEW.id as -1 here too, AUTOINCREMENT or
--   not, so every kept table whose rowid is its INTEGER PRIMARY KEY also gets <table>_key_positive (AFTER INSERT):
--   no row sits at a key <= 0 for an auto insert to meet (Codex P2 on #143);
-- - each unique key on insert: <key>_kept refuses an insert meeting a kept row's key (a partial key only where the
--   index holds: the index's WHERE on both rows), except the keys whose older reviewed triggers already refuse
--   them (allocations, balance_entries, stripe_customers, stripe_events: their writers' replays rely on those);
-- - unless the table refuses every update: <key>_moved refuses an update giving a row another kept row's key, and
--   <table>_rowid_fixed refuses an update changing a row's rowid.
-- The key and update guards are exactly the text testing/kept-rows.ts generates from the schema, and its rule
-- checks every kept table has them. Each message names its key, as the UNIQUE error it pre-empts did (teams.ts
-- maps teams_live_name, members.ts members_project_id_email). Nothing else changes: only triggers are added.

CREATE TRIGGER allocations_rowid_kept BEFORE INSERT ON allocations
WHEN EXISTS (SELECT 1 FROM allocations WHERE rowid = NEW.rowid)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (allocations)'); END;
CREATE TRIGGER allocations_rowid_positive AFTER INSERT ON allocations WHEN NEW.rowid <= 0
BEGIN SELECT RAISE(ABORT, 'a row''s rowid is positive (allocations)'); END;

CREATE TRIGGER area_restores_rowid_kept BEFORE INSERT ON area_restores
WHEN EXISTS (SELECT 1 FROM area_restores WHERE rowid = NEW.rowid)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (area_restores)'); END;
CREATE TRIGGER area_restores_rowid_positive AFTER INSERT ON area_restores WHEN NEW.rowid <= 0
BEGIN SELECT RAISE(ABORT, 'a row''s rowid is positive (area_restores)'); END;

CREATE TRIGGER credential_check_quota_rowid_kept BEFORE INSERT ON credential_check_quota
WHEN EXISTS (SELECT 1 FROM credential_check_quota WHERE rowid = NEW.rowid)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (credential_check_quota)'); END;
CREATE TRIGGER credential_check_quota_rowid_positive AFTER INSERT ON credential_check_quota WHEN NEW.rowid <= 0
BEGIN SELECT RAISE(ABORT, 'a row''s rowid is positive (credential_check_quota)'); END;

CREATE TRIGGER launch_rates_rowid_kept BEFORE INSERT ON launch_rates
WHEN EXISTS (SELECT 1 FROM launch_rates WHERE rowid = NEW.rowid)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (launch_rates)'); END;
CREATE TRIGGER launch_rates_rowid_positive AFTER INSERT ON launch_rates WHEN NEW.rowid <= 0
BEGIN SELECT RAISE(ABORT, 'a row''s rowid is positive (launch_rates)'); END;

CREATE TRIGGER ledger_entries_rowid_kept BEFORE INSERT ON ledger_entries
WHEN EXISTS (SELECT 1 FROM ledger_entries WHERE rowid = NEW.rowid)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (ledger_entries)'); END;
CREATE TRIGGER ledger_entries_rowid_positive AFTER INSERT ON ledger_entries WHEN NEW.rowid <= 0
BEGIN SELECT RAISE(ABORT, 'a row''s rowid is positive (ledger_entries)'); END;

CREATE TRIGGER machine_accruals_rowid_kept BEFORE INSERT ON machine_accruals
WHEN EXISTS (SELECT 1 FROM machine_accruals WHERE rowid = NEW.rowid)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (machine_accruals)'); END;
CREATE TRIGGER machine_accruals_rowid_positive AFTER INSERT ON machine_accruals WHEN NEW.rowid <= 0
BEGIN SELECT RAISE(ABORT, 'a row''s rowid is positive (machine_accruals)'); END;

CREATE TRIGGER members_rowid_kept BEFORE INSERT ON members
WHEN EXISTS (SELECT 1 FROM members WHERE rowid = NEW.rowid)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (members)'); END;
CREATE TRIGGER members_rowid_positive AFTER INSERT ON members WHEN NEW.rowid <= 0
BEGIN SELECT RAISE(ABORT, 'a row''s rowid is positive (members)'); END;

CREATE TRIGGER teams_rowid_kept BEFORE INSERT ON teams
WHEN EXISTS (SELECT 1 FROM teams WHERE rowid = NEW.rowid)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (teams)'); END;
CREATE TRIGGER teams_rowid_positive AFTER INSERT ON teams WHEN NEW.rowid <= 0
BEGIN SELECT RAISE(ABORT, 'a row''s rowid is positive (teams)'); END;

CREATE TRIGGER stripe_customers_rowid_kept BEFORE INSERT ON stripe_customers
WHEN EXISTS (SELECT 1 FROM stripe_customers WHERE rowid = NEW.rowid)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (stripe_customers)'); END;
CREATE TRIGGER stripe_customers_rowid_positive AFTER INSERT ON stripe_customers WHEN NEW.rowid <= 0
BEGIN SELECT RAISE(ABORT, 'a row''s rowid is positive (stripe_customers)'); END;

CREATE TRIGGER stripe_events_rowid_kept BEFORE INSERT ON stripe_events
WHEN EXISTS (SELECT 1 FROM stripe_events WHERE rowid = NEW.rowid)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (stripe_events)'); END;
CREATE TRIGGER stripe_events_rowid_positive AFTER INSERT ON stripe_events WHEN NEW.rowid <= 0
BEGIN SELECT RAISE(ABORT, 'a row''s rowid is positive (stripe_events)'); END;

CREATE TRIGGER credit_events_rowid_kept BEFORE INSERT ON credit_events
WHEN EXISTS (SELECT 1 FROM credit_events WHERE rowid = NEW.rowid)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (credit_events)'); END;
CREATE TRIGGER credit_events_rowid_positive AFTER INSERT ON credit_events WHEN NEW.rowid <= 0
BEGIN SELECT RAISE(ABORT, 'a row''s rowid is positive (credit_events)'); END;

CREATE TRIGGER credential_events_id_kept BEFORE INSERT ON credential_events
WHEN NEW.id IS NOT NULL AND EXISTS (SELECT 1 FROM credential_events WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (credential_events)'); END;

-- The kept tables whose rowid is their INTEGER PRIMARY KEY: the key stays positive.
CREATE TRIGGER account_freezes_key_positive AFTER INSERT ON account_freezes WHEN NEW.seq <= 0
BEGIN SELECT RAISE(ABORT, 'a row''s key is positive (account_freezes)'); END;
CREATE TRIGGER balance_entries_key_positive AFTER INSERT ON balance_entries WHEN NEW.seq <= 0
BEGIN SELECT RAISE(ABORT, 'a row''s key is positive (balance_entries)'); END;
CREATE TRIGGER credential_events_key_positive AFTER INSERT ON credential_events WHEN NEW.id <= 0
BEGIN SELECT RAISE(ABORT, 'a row''s key is positive (credential_events)'); END;
CREATE TRIGGER gpu_plan_fetches_key_positive AFTER INSERT ON gpu_plan_fetches WHEN NEW.seq <= 0
BEGIN SELECT RAISE(ABORT, 'a row''s key is positive (gpu_plan_fetches)'); END;
CREATE TRIGGER gpu_plans_key_positive AFTER INSERT ON gpu_plans WHEN NEW.seq <= 0
BEGIN SELECT RAISE(ABORT, 'a row''s key is positive (gpu_plans)'); END;

-- The unique keys, on insert and on update (generated: testing/kept-rows.ts, keyGuards).

-- allocations
CREATE TRIGGER allocations_id_moved BEFORE UPDATE ON allocations
WHEN EXISTS (SELECT 1 FROM allocations WHERE id = NEW.id AND rowid <> OLD.rowid)
BEGIN SELECT RAISE(ABORT, 'an update never meets another kept row (allocations_id: id)'); END;
CREATE TRIGGER allocations_id_project_id_moved BEFORE UPDATE ON allocations
WHEN EXISTS (SELECT 1 FROM allocations WHERE id = NEW.id AND project_id = NEW.project_id AND rowid <> OLD.rowid)
BEGIN SELECT RAISE(ABORT, 'an update never meets another kept row (allocations_id_project_id: id, project_id)'); END;
CREATE TRIGGER allocations_project_id_holder_kind_holder_id_moved BEFORE UPDATE ON allocations
WHEN EXISTS (SELECT 1 FROM allocations WHERE project_id = NEW.project_id AND holder_kind = NEW.holder_kind AND holder_id = NEW.holder_id AND rowid <> OLD.rowid)
BEGIN SELECT RAISE(ABORT, 'an update never meets another kept row (allocations_project_id_holder_kind_holder_id: project_id, holder_kind, holder_id)'); END;
CREATE TRIGGER allocations_rowid_fixed BEFORE UPDATE ON allocations WHEN NEW.rowid IS NOT OLD.rowid
BEGIN SELECT RAISE(ABORT, 'a row''s rowid never changes (allocations)'); END;

-- area_restores
CREATE TRIGGER area_restores_live_kept BEFORE INSERT ON area_restores
WHEN (NEW.state = 'claimed') AND EXISTS (SELECT 1 FROM area_restores WHERE area_key = NEW.area_key AND (state = 'claimed'))
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (area_restores_live: area_key)'); END;
CREATE TRIGGER area_restores_live_moved BEFORE UPDATE ON area_restores
WHEN (NEW.state = 'claimed') AND EXISTS (SELECT 1 FROM area_restores WHERE area_key = NEW.area_key AND (state = 'claimed') AND rowid <> OLD.rowid)
BEGIN SELECT RAISE(ABORT, 'an update never meets another kept row (area_restores_live: area_key)'); END;
CREATE TRIGGER area_restores_jti_kept BEFORE INSERT ON area_restores
WHEN EXISTS (SELECT 1 FROM area_restores WHERE jti = NEW.jti)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (area_restores_jti: jti)'); END;
CREATE TRIGGER area_restores_jti_moved BEFORE UPDATE ON area_restores
WHEN EXISTS (SELECT 1 FROM area_restores WHERE jti = NEW.jti AND rowid <> OLD.rowid)
BEGIN SELECT RAISE(ABORT, 'an update never meets another kept row (area_restores_jti: jti)'); END;
CREATE TRIGGER area_restores_op_id_kept BEFORE INSERT ON area_restores
WHEN EXISTS (SELECT 1 FROM area_restores WHERE op_id = NEW.op_id)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (area_restores_op_id: op_id)'); END;
CREATE TRIGGER area_restores_op_id_moved BEFORE UPDATE ON area_restores
WHEN EXISTS (SELECT 1 FROM area_restores WHERE op_id = NEW.op_id AND rowid <> OLD.rowid)
BEGIN SELECT RAISE(ABORT, 'an update never meets another kept row (area_restores_op_id: op_id)'); END;
CREATE TRIGGER area_restores_rowid_fixed BEFORE UPDATE ON area_restores WHEN NEW.rowid IS NOT OLD.rowid
BEGIN SELECT RAISE(ABORT, 'a row''s rowid never changes (area_restores)'); END;

-- credential_check_quota
CREATE TRIGGER credential_check_quota_org_id_window_start_ms_kept BEFORE INSERT ON credential_check_quota
WHEN EXISTS (SELECT 1 FROM credential_check_quota WHERE org_id = NEW.org_id AND window_start_ms = NEW.window_start_ms)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (credential_check_quota_org_id_window_start_ms: org_id, window_start_ms)'); END;
CREATE TRIGGER credential_check_quota_org_id_window_start_ms_moved BEFORE UPDATE ON credential_check_quota
WHEN EXISTS (SELECT 1 FROM credential_check_quota WHERE org_id = NEW.org_id AND window_start_ms = NEW.window_start_ms AND rowid <> OLD.rowid)
BEGIN SELECT RAISE(ABORT, 'an update never meets another kept row (credential_check_quota_org_id_window_start_ms: org_id, window_start_ms)'); END;
CREATE TRIGGER credential_check_quota_rowid_fixed BEFORE UPDATE ON credential_check_quota WHEN NEW.rowid IS NOT OLD.rowid
BEGIN SELECT RAISE(ABORT, 'a row''s rowid never changes (credential_check_quota)'); END;

-- credit_events
CREATE TRIGGER credit_events_id_kept BEFORE INSERT ON credit_events
WHEN EXISTS (SELECT 1 FROM credit_events WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (credit_events_id: id)'); END;

-- launch_rates
CREATE TRIGGER launch_rates_machine_id_incarnation_kept BEFORE INSERT ON launch_rates
WHEN EXISTS (SELECT 1 FROM launch_rates WHERE machine_id = NEW.machine_id AND incarnation = NEW.incarnation)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (launch_rates_machine_id_incarnation: machine_id, incarnation)'); END;

-- ledger_entries
CREATE TRIGGER ledger_entries_id_kept BEFORE INSERT ON ledger_entries
WHEN EXISTS (SELECT 1 FROM ledger_entries WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (ledger_entries_id: id)'); END;
CREATE TRIGGER ledger_compute_minute_kept BEFORE INSERT ON ledger_entries
WHEN (NEW.kind = 'compute') AND EXISTS (SELECT 1 FROM ledger_entries WHERE machine_id = NEW.machine_id AND period_start_ms = NEW.period_start_ms AND (kind = 'compute'))
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (ledger_compute_minute: machine_id, period_start_ms)'); END;

-- machine_accruals
CREATE TRIGGER machine_accruals_one_open_kept BEFORE INSERT ON machine_accruals
WHEN (NEW.end_ms IS NULL) AND EXISTS (SELECT 1 FROM machine_accruals WHERE machine_id = NEW.machine_id AND (end_ms IS NULL))
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (machine_accruals_one_open: machine_id)'); END;
CREATE TRIGGER machine_accruals_one_open_moved BEFORE UPDATE ON machine_accruals
WHEN (NEW.end_ms IS NULL) AND EXISTS (SELECT 1 FROM machine_accruals WHERE machine_id = NEW.machine_id AND (end_ms IS NULL) AND rowid <> OLD.rowid)
BEGIN SELECT RAISE(ABORT, 'an update never meets another kept row (machine_accruals_one_open: machine_id)'); END;
CREATE TRIGGER machine_accruals_machine_id_incarnation_kept BEFORE INSERT ON machine_accruals
WHEN EXISTS (SELECT 1 FROM machine_accruals WHERE machine_id = NEW.machine_id AND incarnation = NEW.incarnation)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (machine_accruals_machine_id_incarnation: machine_id, incarnation)'); END;
CREATE TRIGGER machine_accruals_machine_id_incarnation_moved BEFORE UPDATE ON machine_accruals
WHEN EXISTS (SELECT 1 FROM machine_accruals WHERE machine_id = NEW.machine_id AND incarnation = NEW.incarnation AND rowid <> OLD.rowid)
BEGIN SELECT RAISE(ABORT, 'an update never meets another kept row (machine_accruals_machine_id_incarnation: machine_id, incarnation)'); END;
CREATE TRIGGER machine_accruals_rowid_fixed BEFORE UPDATE ON machine_accruals WHEN NEW.rowid IS NOT OLD.rowid
BEGIN SELECT RAISE(ABORT, 'a row''s rowid never changes (machine_accruals)'); END;

-- members
CREATE TRIGGER members_id_kept BEFORE INSERT ON members
WHEN EXISTS (SELECT 1 FROM members WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (members_id: id)'); END;
CREATE TRIGGER members_id_moved BEFORE UPDATE ON members
WHEN EXISTS (SELECT 1 FROM members WHERE id = NEW.id AND rowid <> OLD.rowid)
BEGIN SELECT RAISE(ABORT, 'an update never meets another kept row (members_id: id)'); END;
CREATE TRIGGER members_project_id_email_kept BEFORE INSERT ON members
WHEN EXISTS (SELECT 1 FROM members WHERE project_id = NEW.project_id AND email = NEW.email)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (members_project_id_email: project_id, email)'); END;
CREATE TRIGGER members_project_id_email_moved BEFORE UPDATE ON members
WHEN EXISTS (SELECT 1 FROM members WHERE project_id = NEW.project_id AND email = NEW.email AND rowid <> OLD.rowid)
BEGIN SELECT RAISE(ABORT, 'an update never meets another kept row (members_project_id_email: project_id, email)'); END;
CREATE TRIGGER members_rowid_fixed BEFORE UPDATE ON members WHEN NEW.rowid IS NOT OLD.rowid
BEGIN SELECT RAISE(ABORT, 'a row''s rowid never changes (members)'); END;

-- teams
CREATE TRIGGER teams_id_kept BEFORE INSERT ON teams
WHEN EXISTS (SELECT 1 FROM teams WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (teams_id: id)'); END;
CREATE TRIGGER teams_id_moved BEFORE UPDATE ON teams
WHEN EXISTS (SELECT 1 FROM teams WHERE id = NEW.id AND rowid <> OLD.rowid)
BEGIN SELECT RAISE(ABORT, 'an update never meets another kept row (teams_id: id)'); END;
CREATE TRIGGER teams_id_project_id_kept BEFORE INSERT ON teams
WHEN EXISTS (SELECT 1 FROM teams WHERE id = NEW.id AND project_id = NEW.project_id)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (teams_id_project_id: id, project_id)'); END;
CREATE TRIGGER teams_id_project_id_moved BEFORE UPDATE ON teams
WHEN EXISTS (SELECT 1 FROM teams WHERE id = NEW.id AND project_id = NEW.project_id AND rowid <> OLD.rowid)
BEGIN SELECT RAISE(ABORT, 'an update never meets another kept row (teams_id_project_id: id, project_id)'); END;
CREATE TRIGGER teams_live_name_kept BEFORE INSERT ON teams
WHEN (NEW.deleted_ms IS NULL) AND EXISTS (SELECT 1 FROM teams WHERE project_id = NEW.project_id AND lower(name) = lower(NEW.name) AND (deleted_ms IS NULL))
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (teams_live_name: project_id, lower(name))'); END;
CREATE TRIGGER teams_live_name_moved BEFORE UPDATE ON teams
WHEN (NEW.deleted_ms IS NULL) AND EXISTS (SELECT 1 FROM teams WHERE project_id = NEW.project_id AND lower(name) = lower(NEW.name) AND (deleted_ms IS NULL) AND rowid <> OLD.rowid)
BEGIN SELECT RAISE(ABORT, 'an update never meets another kept row (teams_live_name: project_id, lower(name))'); END;
CREATE TRIGGER teams_rowid_fixed BEFORE UPDATE ON teams WHEN NEW.rowid IS NOT OLD.rowid
BEGIN SELECT RAISE(ABORT, 'a row''s rowid never changes (teams)'); END;
