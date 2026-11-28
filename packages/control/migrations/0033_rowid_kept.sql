-- Kept rows can't be replaced through SQLite's own row identity (the Codex P2 on #125, for every kept table).
-- A kept table refuses DELETE (a BEFORE DELETE abort). But a raw INSERT OR REPLACE (or REPLACE, or an upsert)
-- naming an existing row's rowid deletes that row by conflict resolution, and that delete fires no trigger, so a
-- kept row could be swapped for another without meeting any declared key. So, for each kept table whose rowid
-- is implicit (not an INTEGER PRIMARY KEY):
-- - <table>_rowid_kept (BEFORE INSERT): an insert whose rowid a kept row has is refused. An insert that lets
--   SQLite choose sees NEW.rowid as -1 here, which no kept row has;
-- - <table>_rowid_positive (AFTER INSERT, where NEW.rowid is the real one): a row's rowid is positive, so no row
--   at -1 can exist to meet (and so refuse) every ordinary insert after it (SEC's N1 on #125).
-- credential_events' rowid is its INTEGER PRIMARY KEY (id): an insert naming an existing id is refused. (An
-- insert that lets SQLite choose sees NEW.id as NULL.) The other kept tables with an INTEGER PRIMARY KEY guard it
-- already. Nothing else changes, and no row is touched: only triggers are added.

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
