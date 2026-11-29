-- The area-key and snapshot-id CHECKs on machines and area_restores, written so D1 can evaluate them. Each was
-- one GLOB over the whole value (364 to 732 bytes); D1 refuses a LIKE or GLOB pattern over 50 bytes ("LIKE or
-- GLOB pattern too complex"), so on D1 no machine could be stored with its area keys and no restore claimed.
-- Each is now its fixed parts compared exactly (substr) and each 20-character id checked against the id
-- alphabet on its own (NOT GLOB '*[^0-9a-hjkmnp-tv-z]*', 21 bytes), after the same byte length check: the
-- same values are accepted. Nothing else changes: every other CHECK, index and trigger is as before.
--
-- Each table is rebuilt as 0031 rebuilds one: its rows held aside in a plain table, the table dropped and
-- created again under its own name with the new CHECKs, the rows put back column by column, its indexes
-- recreated. Every trigger that names a rebuilt table (on any table) is dropped first and recreated last,
-- from its exact text. Foreign keys are checked at the end of this migration's transaction: a violation the
-- drop counts is cleared when its parent row is put back into the table of that name. No foreign key here
-- cascades. (Deferral isn't switched off at the end: that would clear outstanding violations instead of
-- failing on them.)
PRAGMA defer_foreign_keys = true;

-- 19 triggers that name a rebuilt table are dropped first and recreated last.
DROP TRIGGER area_restores_claim_first;
DROP TRIGGER area_restores_state_one_way;
DROP TRIGGER area_restores_identity_fixed;
DROP TRIGGER area_restores_head_once;
DROP TRIGGER area_restores_token_once;
DROP TRIGGER area_restores_kept;
DROP TRIGGER machine_accruals_ordered;
DROP TRIGGER machine_accruals_close_once;
DROP TRIGGER machines_billing_mode_move;
DROP TRIGGER machine_accruals_byok_margin;
DROP TRIGGER launches_account_at_intent;
DROP TRIGGER machines_area_keys_pinned;
DROP TRIGGER machines_live_keys_insert;
DROP TRIGGER machines_live_keys_update;
DROP TRIGGER machines_admitted_rate_fixed;
DROP TRIGGER launch_rates_admitted;
DROP TRIGGER launches_admitted_provider;
DROP TRIGGER launches_admitted_starting;
DROP TRIGGER allocations_keep_encumbered;

-- area_restores: 4 CHECK pattern(s) rewritten
CREATE TABLE area_restores__0032 AS SELECT "op_id", "area_key", "actor_member_id", "target_snapshot_id", "expected_head", "jti", "state", "token_exp_ms", "lease_ms", "created_ms" FROM area_restores;
DROP TABLE area_restores;
CREATE TABLE area_restores (
  -- the operation (16 random bytes, base64url), carried in the restore manifest as `op`
  op_id TEXT PRIMARY KEY CHECK (length(CAST(op_id AS BLOB)) = 22 AND instr(op_id, char(0)) = 0 AND op_id NOT GLOB '*[^A-Za-z0-9_-]*'),
  area_key TEXT NOT NULL CHECK ((length(CAST(area_key AS BLOB)) = 51 AND instr(CAST(area_key AS BLOB), x'00') = 0 AND substr(area_key, 1, 6) = 'm:prj_' AND substr(area_key, 7, 20) NOT GLOB '*[^0-9a-hjkmnp-tv-z]*' AND substr(area_key, 27, 5) = ':mbr_' AND substr(area_key, 32, 20) NOT GLOB '*[^0-9a-hjkmnp-tv-z]*') OR (length(CAST(area_key AS BLOB)) = 52 AND instr(CAST(area_key AS BLOB), x'00') = 0 AND substr(area_key, 1, 6) = 't:prj_' AND substr(area_key, 7, 20) NOT GLOB '*[^0-9a-hjkmnp-tv-z]*' AND substr(area_key, 27, 6) = ':team_' AND substr(area_key, 33, 20) NOT GLOB '*[^0-9a-hjkmnp-tv-z]*')),
  actor_member_id TEXT NOT NULL REFERENCES members (id),
  target_snapshot_id TEXT NOT NULL CHECK (length(CAST(target_snapshot_id AS BLOB)) = 24 AND instr(CAST(target_snapshot_id AS BLOB), x'00') = 0 AND substr(target_snapshot_id, 1, 4) = 'snp_' AND substr(target_snapshot_id, 5, 20) NOT GLOB '*[^0-9a-hjkmnp-tv-z]*'),
  -- HEAD as read after the claim (4.3); null until then
  expected_head TEXT CHECK (expected_head IS NULL OR length(CAST(expected_head AS BLOB)) = 24 AND instr(CAST(expected_head AS BLOB), x'00') = 0 AND substr(expected_head, 1, 4) = 'snp_' AND substr(expected_head, 5, 20) NOT GLOB '*[^0-9a-hjkmnp-tv-z]*'),
  -- the restore token's id (the gateway's op marker is keyed by it): one token per operation
  jti TEXT NOT NULL UNIQUE CHECK (length(CAST(jti AS BLOB)) = 22 AND instr(jti, char(0)) = 0 AND jti NOT GLOB '*[^A-Za-z0-9_-]*'),
  state TEXT NOT NULL CHECK (state IN ('claimed', 'done', 'failed', 'expired')),
  -- the token's exp, ms; null until it is minted, which needs expected_head
  token_exp_ms INTEGER CHECK (token_exp_ms IS NULL OR token_exp_ms BETWEEN 0 AND 9007199254740991),
  lease_ms INTEGER NOT NULL CHECK (lease_ms = 120000),
  created_ms INTEGER NOT NULL CHECK (created_ms BETWEEN 0 AND 9007199254740991),
  CHECK (token_exp_ms IS NULL OR expected_head IS NOT NULL),
  -- exp after the claim, and exp + the 30 s skew within the lease (N2)
  CHECK (token_exp_ms IS NULL OR (token_exp_ms > created_ms AND token_exp_ms + 30000 <= created_ms + lease_ms))
) STRICT;
INSERT INTO area_restores ("op_id", "area_key", "actor_member_id", "target_snapshot_id", "expected_head", "jti", "state", "token_exp_ms", "lease_ms", "created_ms") SELECT "op_id", "area_key", "actor_member_id", "target_snapshot_id", "expected_head", "jti", "state", "token_exp_ms", "lease_ms", "created_ms" FROM area_restores__0032;
DROP TABLE area_restores__0032;
CREATE UNIQUE INDEX area_restores_live ON area_restores (area_key) WHERE state = 'claimed';

-- machines: 2 CHECK pattern(s) rewritten
CREATE TABLE machines__0032 AS SELECT "id", "project_id", "allocation_id", "member_id", "provider", "provider_machine_id", "gpu_type", "gpu_count", "data_center", "state", "incarnation", "billed_through_ms", "save_estimate_seconds", "created_ms", "member_area_key", "team_area_key", "admitted_cost_per_hour", "admitted_margin_bps" FROM machines;
DROP TABLE machines;
CREATE TABLE machines (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects (id),
  allocation_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('runpod', 'vast', 'shadeform', 'hyperstack', 'nebius')),
  provider_machine_id TEXT,
  gpu_type TEXT NOT NULL,
  gpu_count INTEGER NOT NULL CHECK (gpu_count BETWEEN 1 AND 64),
  data_center TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('starting', 'running', 'saving', 'stopping', 'stopped', 'failed', 'deleted')),
  incarnation INTEGER NOT NULL DEFAULT 0 CHECK (incarnation BETWEEN 0 AND 9007199254740991),
  -- the end of the last billed minute: a minute boundary; set with the first interval
  billed_through_ms INTEGER CHECK (billed_through_ms IS NULL OR (billed_through_ms BETWEEN 0 AND 9007199254740991 AND billed_through_ms % 60000 = 0)),
  -- the agent's estimate of the final save, in seconds (untrusted; capped by its producer)
  save_estimate_seconds INTEGER NOT NULL DEFAULT 0 CHECK (save_estimate_seconds BETWEEN 0 AND 86400),
  created_ms INTEGER NOT NULL CHECK (created_ms BETWEEN 0 AND 9007199254740991), member_area_key TEXT CHECK (member_area_key IS NULL OR length(CAST(member_area_key AS BLOB)) = 51 AND instr(CAST(member_area_key AS BLOB), x'00') = 0 AND substr(member_area_key, 1, 6) = 'm:prj_' AND substr(member_area_key, 7, 20) NOT GLOB '*[^0-9a-hjkmnp-tv-z]*' AND substr(member_area_key, 27, 5) = ':mbr_' AND substr(member_area_key, 32, 20) NOT GLOB '*[^0-9a-hjkmnp-tv-z]*'), team_area_key TEXT CHECK (team_area_key IS NULL OR length(CAST(team_area_key AS BLOB)) = 52 AND instr(CAST(team_area_key AS BLOB), x'00') = 0 AND substr(team_area_key, 1, 6) = 't:prj_' AND substr(team_area_key, 7, 20) NOT GLOB '*[^0-9a-hjkmnp-tv-z]*' AND substr(team_area_key, 27, 6) = ':team_' AND substr(team_area_key, 33, 20) NOT GLOB '*[^0-9a-hjkmnp-tv-z]*' AND (team_area_key IS NULL OR member_area_key IS NOT NULL)), admitted_cost_per_hour INTEGER
  CHECK (admitted_cost_per_hour IS NULL OR admitted_cost_per_hour BETWEEN 0 AND 1000000000), admitted_margin_bps INTEGER
  CHECK (admitted_margin_bps IS NULL OR admitted_margin_bps BETWEEN 0 AND 1000000)
  CHECK ((admitted_margin_bps IS NULL) = (admitted_cost_per_hour IS NULL)),
  -- the allocation must be one of the machine's own project
  FOREIGN KEY (allocation_id, project_id) REFERENCES allocations (id, project_id),
  UNIQUE (id, project_id, allocation_id)
) STRICT;
INSERT INTO machines ("id", "project_id", "allocation_id", "member_id", "provider", "provider_machine_id", "gpu_type", "gpu_count", "data_center", "state", "incarnation", "billed_through_ms", "save_estimate_seconds", "created_ms", "member_area_key", "team_area_key", "admitted_cost_per_hour", "admitted_margin_bps") SELECT "id", "project_id", "allocation_id", "member_id", "provider", "provider_machine_id", "gpu_type", "gpu_count", "data_center", "state", "incarnation", "billed_through_ms", "save_estimate_seconds", "created_ms", "member_area_key", "team_area_key", "admitted_cost_per_hour", "admitted_margin_bps" FROM machines__0032;
DROP TABLE machines__0032;
CREATE INDEX machines_writers_member_area ON machines (member_area_key) WHERE member_area_key IS NOT NULL AND state IN ('starting', 'running', 'saving', 'stopping');
CREATE INDEX machines_writers_team_area ON machines (team_area_key) WHERE team_area_key IS NOT NULL AND state IN ('starting', 'running', 'saving', 'stopping');
CREATE INDEX machines_live_keyless ON machines (project_id) WHERE member_area_key IS NULL AND state IN ('starting', 'running', 'saving', 'stopping');
CREATE INDEX machines_starting ON machines (allocation_id) WHERE state = 'starting';

-- the triggers, recreated
CREATE TRIGGER area_restores_claim_first BEFORE INSERT ON area_restores
WHEN NEW.state <> 'claimed' OR NEW.expected_head IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'a restore starts as a bare claim');
END;
CREATE TRIGGER area_restores_state_one_way BEFORE UPDATE OF state ON area_restores
WHEN NEW.state IS NOT OLD.state AND NOT (OLD.state = 'claimed' AND NEW.state IN ('done', 'failed', 'expired'))
BEGIN
  SELECT RAISE(ABORT, 'a restore claim only ends, once');
END;
CREATE TRIGGER area_restores_identity_fixed BEFORE UPDATE OF op_id, area_key, actor_member_id, target_snapshot_id, jti, lease_ms, created_ms ON area_restores
WHEN NEW.op_id IS NOT OLD.op_id
  OR NEW.area_key IS NOT OLD.area_key
  OR NEW.actor_member_id IS NOT OLD.actor_member_id
  OR NEW.target_snapshot_id IS NOT OLD.target_snapshot_id
  OR NEW.jti IS NOT OLD.jti
  OR NEW.lease_ms IS NOT OLD.lease_ms
  OR NEW.created_ms IS NOT OLD.created_ms
BEGIN
  SELECT RAISE(ABORT, 'a restore''s identity is fixed');
END;
CREATE TRIGGER area_restores_head_once BEFORE UPDATE OF expected_head ON area_restores
WHEN NEW.expected_head IS NOT OLD.expected_head AND (OLD.expected_head IS NOT NULL OR OLD.state <> 'claimed')
BEGIN
  SELECT RAISE(ABORT, 'a restore''s expected head is set once, while claimed');
END;
CREATE TRIGGER area_restores_token_once BEFORE UPDATE OF token_exp_ms ON area_restores
WHEN NEW.token_exp_ms IS NOT OLD.token_exp_ms AND (OLD.token_exp_ms IS NOT NULL OR OLD.state <> 'claimed')
BEGIN
  SELECT RAISE(ABORT, 'a restore''s token is minted once, while claimed');
END;
CREATE TRIGGER area_restores_kept BEFORE DELETE ON area_restores
BEGIN
  SELECT RAISE(ABORT, 'restore records are kept');
END;
CREATE TRIGGER machine_accruals_ordered BEFORE INSERT ON machine_accruals
WHEN EXISTS (
  SELECT 1 FROM machine_accruals a
  WHERE a.machine_id = NEW.machine_id AND (a.end_ms IS NULL OR a.end_ms > NEW.start_ms OR a.incarnation >= NEW.incarnation)
) OR NEW.start_ms < (SELECT billed_through_ms FROM machines WHERE id = NEW.machine_id)
BEGIN
  SELECT RAISE(ABORT, 'accrual intervals must be ordered, disjoint and unbilled');
END;
CREATE TRIGGER machine_accruals_close_once BEFORE UPDATE ON machine_accruals
WHEN OLD.end_ms IS NOT NULL OR NEW.end_ms IS NULL
  OR NEW.machine_id <> OLD.machine_id OR NEW.incarnation <> OLD.incarnation OR NEW.start_ms <> OLD.start_ms
  OR NEW.provider <> OLD.provider OR NEW.provider_cost_per_hour <> OLD.provider_cost_per_hour OR NEW.margin_bps <> OLD.margin_bps
  OR NEW.end_ms < (SELECT billed_through_ms FROM machines WHERE id = NEW.machine_id)
BEGIN
  SELECT RAISE(ABORT, 'an accrual interval can only be closed, once, after its billed minutes');
END;
CREATE TRIGGER machines_billing_mode_move BEFORE UPDATE OF project_id ON machines
WHEN NEW.project_id IS NOT OLD.project_id
  AND (SELECT o.billing_mode FROM projects p JOIN orgs o ON o.id = p.org_id WHERE p.id = NEW.project_id)
    IS NOT (SELECT o.billing_mode FROM projects p JOIN orgs o ON o.id = p.org_id WHERE p.id = OLD.project_id)
BEGIN
  SELECT RAISE(ABORT, 'a machine moves only between projects of the same billing mode');
END;
CREATE TRIGGER machine_accruals_byok_margin BEFORE INSERT ON machine_accruals
WHEN NEW.margin_bps <> 0 AND (
  SELECT o.billing_mode FROM machines m JOIN projects p ON p.id = m.project_id JOIN orgs o ON o.id = p.org_id
  WHERE m.id = NEW.machine_id
) IS NOT 'resold'
BEGIN
  SELECT RAISE(ABORT, 'only a resold organization''s machines accrue a margin');
END;
CREATE TRIGGER launches_account_at_intent BEFORE INSERT ON launches
WHEN NEW.account_org_id IS NOT NULL AND NEW.account_org_id IS NOT (
  SELECT p.org_id FROM machines m JOIN projects p ON p.id = m.project_id WHERE m.id = NEW.machine_id
)
BEGIN
  SELECT RAISE(ABORT, 'a launch''s account is its machine''s organization at the intent');
END;
CREATE TRIGGER machines_area_keys_pinned BEFORE UPDATE OF member_area_key, team_area_key ON machines
WHEN (NEW.member_area_key IS NOT OLD.member_area_key OR NEW.team_area_key IS NOT OLD.team_area_key)
  AND OLD.state NOT IN ('stopped', 'failed', 'deleted')
BEGIN
  SELECT RAISE(ABORT, 'a machine''s area keys change only through a final state');
END;
CREATE TRIGGER machines_live_keys_insert BEFORE INSERT ON machines
WHEN NEW.state IN ('starting', 'running', 'saving', 'stopping') AND NEW.member_area_key IS NULL
BEGIN
  SELECT RAISE(ABORT, 'a machine becomes live only with its area keys pinned');
END;
CREATE TRIGGER machines_live_keys_update BEFORE UPDATE OF state ON machines
WHEN NEW.state IN ('starting', 'running', 'saving', 'stopping') AND OLD.state NOT IN ('starting', 'running', 'saving', 'stopping') AND NEW.member_area_key IS NULL
BEGIN
  SELECT RAISE(ABORT, 'a machine becomes live only with its area keys pinned');
END;
CREATE TRIGGER machines_admitted_rate_fixed BEFORE UPDATE OF admitted_cost_per_hour, admitted_margin_bps ON machines
WHEN NEW.admitted_cost_per_hour IS NOT OLD.admitted_cost_per_hour OR NEW.admitted_margin_bps IS NOT OLD.admitted_margin_bps
BEGIN
  SELECT RAISE(ABORT, 'a machine''s admitted rate is fixed');
END;
CREATE TRIGGER launch_rates_admitted BEFORE INSERT ON launch_rates
WHEN EXISTS (
  SELECT 1 FROM machines m WHERE m.id = NEW.machine_id AND m.admitted_cost_per_hour IS NOT NULL
    AND (m.admitted_cost_per_hour IS NOT NEW.provider_cost_per_hour OR m.admitted_margin_bps IS NOT NEW.margin_bps)
)
BEGIN
  SELECT RAISE(ABORT, 'a launch''s rate is its machine''s admitted rate');
END;
CREATE TRIGGER launches_admitted_provider BEFORE INSERT ON launches
WHEN EXISTS (SELECT 1 FROM machines m WHERE m.id = NEW.machine_id AND m.admitted_cost_per_hour IS NOT NULL AND m.provider IS NOT NEW.provider)
BEGIN
  SELECT RAISE(ABORT, 'a launch''s provider is its machine''s admitted provider');
END;
CREATE TRIGGER launches_admitted_starting BEFORE INSERT ON launches
WHEN EXISTS (SELECT 1 FROM machines m WHERE m.id = NEW.machine_id AND m.admitted_cost_per_hour IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM machines m WHERE m.id = NEW.machine_id AND m.state = 'starting' AND m.incarnation = NEW.incarnation)
BEGIN
  SELECT RAISE(ABORT, 'a launch is recorded only while its machine is starting at that incarnation');
END;
CREATE TRIGGER allocations_keep_encumbered BEFORE UPDATE OF amount ON allocations
WHEN NEW.amount < OLD.amount AND (
  EXISTS (SELECT 1 FROM machines m WHERE m.allocation_id = OLD.id AND m.state IN ('starting', 'running', 'saving', 'stopping'))
  OR EXISTS (SELECT 1 FROM machine_accruals a JOIN machines m ON m.id = a.machine_id
             WHERE m.allocation_id = OLD.id AND m.billed_through_ms IS NOT NULL AND (a.end_ms IS NULL OR a.end_ms > m.billed_through_ms)))
BEGIN
  SELECT RAISE(ABORT, 'committed: the allocation has machines or unbilled time; stop them before lowering it');
END;
