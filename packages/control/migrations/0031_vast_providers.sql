-- Vast becomes a provider control knows: 'vast' is admitted wherever a provider is checked (a
-- machine, its accruals, an availability observation, a container launch, an organization's
-- provider key and its events, and the orphan sweep's attempts). Vast runs container mode only, so
-- a VM launch still refuses it. Nothing else changes: every CHECK, index and trigger is as before.
--
-- SQLite can't change a CHECK in place, so each table is rebuilt: its rows held aside in a plain
-- table, the table dropped and created again under its own name with the wider CHECK, the rows put
-- back column by column, its indexes recreated. Every trigger that names a rebuilt table (on any
-- table) is dropped first and recreated last, from its exact text, so no trigger fires on the rows
-- put back and none names a table that is mid-rebuild.
--
-- Foreign keys into machines and launches (accruals, ledger entries, heartbeats, boot tokens, gate
-- reports, rates, cleanup ids) are checked at the end of this migration's transaction, not at the
-- drop: D1 runs a migration in one transaction, and the deferral holds to its end. A violation the
-- drop counts is cleared when its parent row is put back into the table of that name (which is why
-- the table is created again under its own name, never renamed into place). No foreign key
-- here cascades, so dropping a table deletes no child row. (Deferral isn't switched off at the
-- end: that would clear outstanding violations instead of failing on them.)
PRAGMA defer_foreign_keys = true;

-- 37 triggers that name a rebuilt table are dropped first and recreated last.
DROP TRIGGER machine_accruals_ordered;
DROP TRIGGER machine_accruals_close_once;
DROP TRIGGER machine_accruals_no_delete;
DROP TRIGGER ledger_compute_pinned_rate;
DROP TRIGGER machines_billing_mode_move;
DROP TRIGGER machine_accruals_byok_margin;
DROP TRIGGER launches_heartbeat_due_later;
DROP TRIGGER launches_mode_fixed;
DROP TRIGGER launches_identity_fixed;
DROP TRIGGER launches_provider_fixed;
DROP TRIGGER launches_intent_fixed;
DROP TRIGGER launches_provider_id_fixed;
DROP TRIGGER launches_active_facts_fixed;
DROP TRIGGER launches_account_at_intent;
DROP TRIGGER launches_credential_fixed;
DROP TRIGGER launches_first_running_earlier;
DROP TRIGGER launches_max_end_fixed;
DROP TRIGGER launch_rates_for_intent;
DROP TRIGGER launches_container_rated;
DROP TRIGGER machine_accruals_launch_rate;
DROP TRIGGER launch_cleanup_open_launch;
DROP TRIGGER launches_cleanup_first;
DROP TRIGGER provider_credentials_byok_only;
DROP TRIGGER provider_credentials_identity_fixed;
DROP TRIGGER provider_credentials_version_step;
DROP TRIGGER provider_credentials_same_version_same_key;
DROP TRIGGER provider_credentials_fresh_nonce;
DROP TRIGGER credential_events_no_update;
DROP TRIGGER credential_events_no_delete;
DROP TRIGGER machines_area_keys_pinned;
DROP TRIGGER machines_live_keys_insert;
DROP TRIGGER machines_live_keys_update;
DROP TRIGGER machines_admitted_rate_fixed;
DROP TRIGGER launch_rates_admitted;
DROP TRIGGER launches_admitted_provider;
DROP TRIGGER launches_admitted_starting;
DROP TRIGGER allocations_keep_encumbered;

-- machines: 1 provider CHECK(s) now admit 'vast'
CREATE TABLE machines__0031 AS SELECT "id", "project_id", "allocation_id", "member_id", "provider", "provider_machine_id", "gpu_type", "gpu_count", "data_center", "state", "incarnation", "billed_through_ms", "save_estimate_seconds", "created_ms", "member_area_key", "team_area_key", "admitted_cost_per_hour", "admitted_margin_bps" FROM machines;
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
  created_ms INTEGER NOT NULL CHECK (created_ms BETWEEN 0 AND 9007199254740991), member_area_key TEXT CHECK (member_area_key IS NULL OR length(CAST(member_area_key AS BLOB)) = 51 AND member_area_key GLOB 'm:prj_[0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z]:mbr_[0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z]'), team_area_key TEXT CHECK (team_area_key IS NULL OR length(CAST(team_area_key AS BLOB)) = 52 AND team_area_key GLOB 't:prj_[0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z]:team_[0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z][0-9a-hjkmnp-tv-z]' AND (team_area_key IS NULL OR member_area_key IS NOT NULL)), admitted_cost_per_hour INTEGER
  CHECK (admitted_cost_per_hour IS NULL OR admitted_cost_per_hour BETWEEN 0 AND 1000000000), admitted_margin_bps INTEGER
  CHECK (admitted_margin_bps IS NULL OR admitted_margin_bps BETWEEN 0 AND 1000000)
  CHECK ((admitted_margin_bps IS NULL) = (admitted_cost_per_hour IS NULL)),
  -- the allocation must be one of the machine's own project
  FOREIGN KEY (allocation_id, project_id) REFERENCES allocations (id, project_id),
  UNIQUE (id, project_id, allocation_id)
) STRICT;
INSERT INTO machines ("id", "project_id", "allocation_id", "member_id", "provider", "provider_machine_id", "gpu_type", "gpu_count", "data_center", "state", "incarnation", "billed_through_ms", "save_estimate_seconds", "created_ms", "member_area_key", "team_area_key", "admitted_cost_per_hour", "admitted_margin_bps") SELECT "id", "project_id", "allocation_id", "member_id", "provider", "provider_machine_id", "gpu_type", "gpu_count", "data_center", "state", "incarnation", "billed_through_ms", "save_estimate_seconds", "created_ms", "member_area_key", "team_area_key", "admitted_cost_per_hour", "admitted_margin_bps" FROM machines__0031;
DROP TABLE machines__0031;
CREATE INDEX machines_writers_member_area ON machines (member_area_key) WHERE member_area_key IS NOT NULL AND state IN ('starting', 'running', 'saving', 'stopping');
CREATE INDEX machines_writers_team_area ON machines (team_area_key) WHERE team_area_key IS NOT NULL AND state IN ('starting', 'running', 'saving', 'stopping');
CREATE INDEX machines_live_keyless ON machines (project_id) WHERE member_area_key IS NULL AND state IN ('starting', 'running', 'saving', 'stopping');
CREATE INDEX machines_starting ON machines (allocation_id) WHERE state = 'starting';

-- machine_accruals: 1 provider CHECK(s) now admit 'vast'
CREATE TABLE machine_accruals__0031 AS SELECT "machine_id", "incarnation", "provider", "provider_cost_per_hour", "margin_bps", "start_ms", "end_ms" FROM machine_accruals;
DROP TABLE machine_accruals;
CREATE TABLE machine_accruals (
  machine_id TEXT NOT NULL REFERENCES machines (id),
  incarnation INTEGER NOT NULL CHECK (incarnation BETWEEN 0 AND 9007199254740991),
  provider TEXT NOT NULL CHECK (provider IN ('runpod', 'vast', 'shadeform', 'hyperstack', 'nebius')),
  provider_cost_per_hour INTEGER NOT NULL CHECK (provider_cost_per_hour BETWEEN 0 AND 9007199254740991),
  margin_bps INTEGER NOT NULL CHECK (margin_bps BETWEEN 0 AND 1000000),
  start_ms INTEGER NOT NULL CHECK (start_ms BETWEEN 0 AND 9007199254740991),
  end_ms INTEGER CHECK (end_ms IS NULL OR (end_ms BETWEEN 0 AND 9007199254740991 AND end_ms >= start_ms)),
  PRIMARY KEY (machine_id, incarnation)
) STRICT;
INSERT INTO machine_accruals ("machine_id", "incarnation", "provider", "provider_cost_per_hour", "margin_bps", "start_ms", "end_ms") SELECT "machine_id", "incarnation", "provider", "provider_cost_per_hour", "margin_bps", "start_ms", "end_ms" FROM machine_accruals__0031;
DROP TABLE machine_accruals__0031;
CREATE UNIQUE INDEX machine_accruals_one_open ON machine_accruals (machine_id) WHERE end_ms IS NULL;
CREATE INDEX machine_accruals_open ON machine_accruals (machine_id) WHERE end_ms IS NULL;

-- availability_observations: 1 provider CHECK(s) now admit 'vast'
CREATE TABLE availability_observations__0031 AS SELECT "id", "provider", "gpu_type", "gpu_count", "data_center", "country", "observed_ms", "source", "outcome", "quoted_cost_per_hour", "ready_ms" FROM availability_observations;
DROP TABLE availability_observations;
CREATE TABLE availability_observations (
  id INTEGER PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('runpod', 'vast', 'shadeform', 'hyperstack', 'nebius')),
  gpu_type TEXT NOT NULL CHECK (length(gpu_type) BETWEEN 1 AND 32 AND gpu_type NOT GLOB '*[^A-Za-z0-9-]*'),
  gpu_count INTEGER NOT NULL CHECK (gpu_count BETWEEN 1 AND 16),
  data_center TEXT NOT NULL CHECK (length(data_center) BETWEEN 1 AND 64 AND data_center NOT GLOB '*[^A-Za-z0-9._-]*'),
  country TEXT CHECK (country IS NULL OR country GLOB '[A-Z][A-Z]'),
  observed_ms INTEGER NOT NULL CHECK (observed_ms BETWEEN 0 AND 9007199254740991),
  source TEXT NOT NULL CHECK (source IN ('listing', 'launch')),
  outcome TEXT NOT NULL CHECK (
    (source = 'listing' AND outcome IN ('high', 'medium', 'low', 'none', 'unknown'))
    OR (source = 'launch' AND outcome IN ('launched', 'no_capacity', 'refused', 'error'))
  ),
  quoted_cost_per_hour INTEGER CHECK (quoted_cost_per_hour IS NULL OR quoted_cost_per_hour BETWEEN 0 AND 1000000000),
  ready_ms INTEGER CHECK (
    ready_ms IS NULL OR (source = 'launch' AND outcome = 'launched' AND ready_ms BETWEEN 0 AND 86400000)
  )
) STRICT;
INSERT INTO availability_observations ("id", "provider", "gpu_type", "gpu_count", "data_center", "country", "observed_ms", "source", "outcome", "quoted_cost_per_hour", "ready_ms") SELECT "id", "provider", "gpu_type", "gpu_count", "data_center", "country", "observed_ms", "source", "outcome", "quoted_cost_per_hour", "ready_ms" FROM availability_observations__0031;
DROP TABLE availability_observations__0031;
CREATE INDEX availability_by_time ON availability_observations (observed_ms, id);

-- launches: 1 provider CHECK(s) now admit 'vast'
CREATE TABLE launches__0031 AS SELECT "machine_id", "incarnation", "mode", "provider", "provider_machine_id", "nonce_sha256", "boot_script_sha256", "agent_sha256", "ipv4", "first_active_ms", "announce_ms", "first_running_ms", "max_end_ms", "credential_kind", "account_kind", "account_org_id", "outcome", "terminate_reason", "watchdog_version", "next_ms", "heartbeat_due_ms", "terminated_ms", "created_ms" FROM launches;
DROP TABLE launches;
CREATE TABLE launches (
  machine_id TEXT NOT NULL REFERENCES machines (id),
  incarnation INTEGER NOT NULL CHECK (incarnation BETWEEN 0 AND 9007199254740991),
  mode TEXT NOT NULL CHECK (mode IN ('vm', 'container')),
  -- a VM's provider, or a container's
  provider TEXT NOT NULL CHECK ((mode = 'vm' AND provider IN ('hyperstack', 'shadeform', 'nebius')) OR (mode = 'container' AND provider IN ('runpod', 'vast'))),
  -- the provider's id for the machine: null until the create has returned it
  provider_machine_id TEXT CHECK (provider_machine_id IS NULL OR (length(CAST(provider_machine_id AS BLOB)) BETWEEN 1 AND 64 AND length(provider_machine_id) = length(CAST(provider_machine_id AS BLOB)))),
  -- VM only: the launch nonce's and the exact boot script's SHA-256 (lowercase hex); the nonce itself is never stored
  nonce_sha256 TEXT CHECK (nonce_sha256 IS NULL OR (length(CAST(nonce_sha256 AS BLOB)) = 64 AND instr(nonce_sha256, char(0)) = 0 AND nonce_sha256 NOT GLOB '*[^0-9a-f]*')),
  boot_script_sha256 TEXT CHECK (boot_script_sha256 IS NULL OR (length(CAST(boot_script_sha256 AS BLOB)) = 64 AND instr(boot_script_sha256, char(0)) = 0 AND boot_script_sha256 NOT GLOB '*[^0-9a-f]*')),
  -- the agent's SHA-256 (lowercase hex) this launch pins: enroll refuses any other
  agent_sha256 TEXT NOT NULL CHECK (length(CAST(agent_sha256 AS BLOB)) = 64 AND instr(agent_sha256, char(0)) = 0 AND agent_sha256 NOT GLOB '*[^0-9a-f]*'),
  -- VM only: the ACTIVE facts, the VM's exclusive public IPv4 (canonical dotted form) and when it
  -- was first seen ACTIVE; both null until then, and always together
  ipv4 TEXT CHECK (ipv4 IS NULL OR (length(CAST(ipv4 AS BLOB)) BETWEEN 7 AND 15 AND length(ipv4) = length(CAST(ipv4 AS BLOB)))),
  first_active_ms INTEGER CHECK (first_active_ms IS NULL OR first_active_ms BETWEEN 0 AND 9007199254740991),
  announce_ms INTEGER CHECK (announce_ms IS NULL OR announce_ms BETWEEN 0 AND 9007199254740991),
  -- container only: when control first saw the pod running (the token's window starts here);
  -- the hard lifetime, set at enroll; whose credential the row is bound to
  first_running_ms INTEGER CHECK (first_running_ms IS NULL OR first_running_ms BETWEEN 0 AND 9007199254740991),
  max_end_ms INTEGER CHECK (max_end_ms IS NULL OR max_end_ms BETWEEN 0 AND 9007199254740991),
  credential_kind TEXT CHECK (credential_kind IS NULL OR credential_kind IN ('ours', 'org')),
  -- whose provider account the launch is in, pinned at the intent and never derived later
  -- from ownership (a machine or its project may move): ours ('platform'), or an
  -- organization's own key ('org', with that organization). A container's follows its
  -- credential kind; a VM's is ours under today's contract
  account_kind TEXT NOT NULL CHECK (account_kind IN ('platform', 'org')),
  account_org_id TEXT REFERENCES orgs (id),
  outcome TEXT NOT NULL CHECK (outcome IN ('creating', 'launched', 'issued', 'enrolled', 'terminate', 'terminated')),
  terminate_reason TEXT CHECK (terminate_reason IS NULL OR terminate_reason IN (
    'second-announce', 'provider-facts', 'provider-unavailable', 'deadline', 'issue-failed', 'watchdog-deadline', 'token-expired',
    'create-failed', 'create-deadline', 'second-enroll', 'gate-failed', 'sign-failed', 'heartbeat-lost',
    'connect-deadline', 'abort', 'eradication-failed', 'member-stop', 'idle-stop', 'max-session', 'hard-stop', 'duplicate-name', 'pod-exited')),
  -- the watchdog's per-row claim: a version every claim increments (so a claim never
  -- writes the value it read)
  watchdog_version INTEGER NOT NULL DEFAULT 0 CHECK (watchdog_version BETWEEN 0 AND 9007199254740991),
  -- when the watchdog should next attempt the row, its one scheduling key. Null exactly when
  -- the launch is final (enrolled, or terminated).
  next_ms INTEGER CHECK (next_ms IS NULL OR next_ms BETWEEN 0 AND 9007199254740991),
  -- (as in 0013) when the heartbeat watchdog should next look at an enrolled launch: 120 s after
  -- the latest liveness, only ever moving later; kept when the launch ends
  heartbeat_due_ms INTEGER CHECK (heartbeat_due_ms IS NULL OR heartbeat_due_ms BETWEEN 0 AND 9007199254740991),
  terminated_ms INTEGER CHECK (terminated_ms IS NULL OR terminated_ms BETWEEN 0 AND 9007199254740991),
  created_ms INTEGER NOT NULL CHECK (created_ms BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY (machine_id, incarnation),
  -- (the keys boot tokens refer to: the launch with its mode, and with its provider id)
  UNIQUE (machine_id, incarnation, mode),
  UNIQUE (machine_id, incarnation, mode, provider_machine_id),
  -- the mode's own columns, and never the other mode's
  CHECK (mode <> 'vm' OR (nonce_sha256 IS NOT NULL AND boot_script_sha256 IS NOT NULL AND first_running_ms IS NULL AND max_end_ms IS NULL AND credential_kind IS NULL)),
  CHECK (mode <> 'container' OR (nonce_sha256 IS NULL AND boot_script_sha256 IS NULL AND ipv4 IS NULL AND first_active_ms IS NULL AND announce_ms IS NULL AND credential_kind IS NOT NULL)),
  -- the VM state matrix: creating has no ACTIVE facts (its id is optional); launched, issued
  -- and enrolled have the id and both ACTIVE facts; terminate and terminated may lack them
  -- (a failure before ACTIVE)
  CHECK (outcome <> 'creating' OR (ipv4 IS NULL AND first_active_ms IS NULL)),
  CHECK (mode <> 'vm' OR outcome NOT IN ('launched', 'issued', 'enrolled') OR (provider_machine_id IS NOT NULL AND ipv4 IS NOT NULL AND first_active_ms IS NOT NULL)),
  CHECK ((ipv4 IS NULL) = (first_active_ms IS NULL)),
  CHECK (mode <> 'vm' OR outcome NOT IN ('issued', 'enrolled') OR announce_ms IS NOT NULL),
  -- the container states: never launched; creating has not been seen running; issued and
  -- enrolled have the id and first running; enrolled has its lifetime; first running and the
  -- lifetime come after the intent
  CHECK (mode <> 'container' OR outcome <> 'launched'),
  CHECK (mode <> 'container' OR outcome <> 'creating' OR first_running_ms IS NULL),
  CHECK (mode <> 'container' OR outcome NOT IN ('issued', 'enrolled') OR (provider_machine_id IS NOT NULL AND first_running_ms IS NOT NULL)),
  CHECK (mode <> 'container' OR outcome IN ('enrolled', 'terminate', 'terminated') OR max_end_ms IS NULL),
  CHECK (mode <> 'container' OR outcome <> 'enrolled' OR max_end_ms IS NOT NULL),
  CHECK (first_running_ms IS NULL OR first_running_ms >= created_ms),
  CHECK (max_end_ms IS NULL OR max_end_ms > created_ms),
  -- (as in 0009) a reason exactly when terminating; terminated with its time; next_ms null
  -- exactly when final
  CHECK ((outcome IN ('terminate', 'terminated')) = (terminate_reason IS NOT NULL)),
  CHECK ((outcome = 'terminated') = (terminated_ms IS NOT NULL)),
  CHECK ((outcome IN ('enrolled', 'terminated')) = (next_ms IS NULL)),
  CHECK (outcome <> 'enrolled' OR heartbeat_due_ms IS NOT NULL),
  CHECK ((account_kind = 'org') = (account_org_id IS NOT NULL)),
  CHECK (mode <> 'container' OR (credential_kind = 'org') = (account_kind = 'org')),
  CHECK (mode <> 'vm' OR account_kind = 'platform')
) STRICT;
INSERT INTO launches ("machine_id", "incarnation", "mode", "provider", "provider_machine_id", "nonce_sha256", "boot_script_sha256", "agent_sha256", "ipv4", "first_active_ms", "announce_ms", "first_running_ms", "max_end_ms", "credential_kind", "account_kind", "account_org_id", "outcome", "terminate_reason", "watchdog_version", "next_ms", "heartbeat_due_ms", "terminated_ms", "created_ms") SELECT "machine_id", "incarnation", "mode", "provider", "provider_machine_id", "nonce_sha256", "boot_script_sha256", "agent_sha256", "ipv4", "first_active_ms", "announce_ms", "first_running_ms", "max_end_ms", "credential_kind", "account_kind", "account_org_id", "outcome", "terminate_reason", "watchdog_version", "next_ms", "heartbeat_due_ms", "terminated_ms", "created_ms" FROM launches__0031;
DROP TABLE launches__0031;
CREATE INDEX launches_next ON launches (next_ms, watchdog_version, machine_id, incarnation) WHERE next_ms IS NOT NULL;
CREATE UNIQUE INDEX launches_provider_id ON launches (provider, provider_machine_id) WHERE provider_machine_id IS NOT NULL;
CREATE INDEX launches_heartbeat_due ON launches (heartbeat_due_ms, machine_id, incarnation) WHERE outcome = 'enrolled';
CREATE INDEX launches_container_lifetime ON launches (max_end_ms, machine_id, incarnation) WHERE outcome = 'enrolled' AND mode = 'container';

-- provider_credentials: 1 provider CHECK(s) now admit 'vast'
CREATE TABLE provider_credentials__0031 AS SELECT "id", "org_id", "provider", "version", "sealed", "nonce", "kek_version", "fingerprint", "status", "last_checked_ms", "set_by", "set_ms" FROM provider_credentials;
DROP TABLE provider_credentials;
CREATE TABLE provider_credentials (
  -- 'crd_' and 20 lowercase base-32 characters
  id TEXT PRIMARY KEY CHECK (length(CAST(id AS BLOB)) = 24 AND length(id) = 24 AND substr(id, 1, 4) = 'crd_' AND substr(id, 5) NOT GLOB '*[^0-9abcdefghjkmnpqrstvwxyz]*'),
  org_id TEXT NOT NULL REFERENCES orgs (id),
  provider TEXT NOT NULL CHECK (provider IN ('runpod', 'vast', 'shadeform', 'hyperstack', 'nebius')),
  -- 1 at the set; up by exactly 1 at each replace
  version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
  -- base64 of the ciphertext and its 16-byte tag: a key is 1 to 4096 bytes, so 17 to 4112
  -- bytes, 24 to 5484 characters
  sealed TEXT NOT NULL CHECK (length(CAST(sealed AS BLOB)) BETWEEN 24 AND 5484 AND length(sealed) = length(CAST(sealed AS BLOB)) AND sealed NOT GLOB '*[^A-Za-z0-9+/=]*'),
  -- base64 of the 96-bit nonce
  nonce TEXT NOT NULL CHECK (length(CAST(nonce AS BLOB)) = 16 AND length(nonce) = 16 AND nonce NOT GLOB '*[^A-Za-z0-9+/]*'),
  -- the KEK's version (CREDENTIAL_KEKS's entry it was sealed under)
  kek_version TEXT NOT NULL CHECK (length(CAST(kek_version AS BLOB)) BETWEEN 1 AND 16 AND length(kek_version) = length(CAST(kek_version AS BLOB)) AND kek_version NOT GLOB '*[^A-Za-z0-9_-]*'),
  -- 16 lowercase hex characters
  fingerprint TEXT NOT NULL CHECK (length(CAST(fingerprint AS BLOB)) = 16 AND length(fingerprint) = 16 AND fingerprint NOT GLOB '*[^0-9a-f]*'),
  status TEXT NOT NULL CHECK (status IN ('unchecked', 'ok', 'rejected', 'revoked', 'error')),
  -- when a check last recorded the status: null exactly while unchecked
  last_checked_ms INTEGER CHECK (last_checked_ms IS NULL OR last_checked_ms BETWEEN 0 AND 9007199254740991),
  -- the owner who set this version, and when
  set_by TEXT NOT NULL REFERENCES users (id),
  set_ms INTEGER NOT NULL CHECK (set_ms BETWEEN 0 AND 9007199254740991),
  UNIQUE (org_id, provider),
  CHECK ((status = 'unchecked') = (last_checked_ms IS NULL))
) STRICT;
INSERT INTO provider_credentials ("id", "org_id", "provider", "version", "sealed", "nonce", "kek_version", "fingerprint", "status", "last_checked_ms", "set_by", "set_ms") SELECT "id", "org_id", "provider", "version", "sealed", "nonce", "kek_version", "fingerprint", "status", "last_checked_ms", "set_by", "set_ms" FROM provider_credentials__0031;
DROP TABLE provider_credentials__0031;

-- credential_events: 1 provider CHECK(s) now admit 'vast'
CREATE TABLE credential_events__0031 AS SELECT "id", "org_id", "provider", "credential_id", "credential_version", "kind", "fingerprint", "status", "actor", "at_ms" FROM credential_events;
DROP TABLE credential_events;
CREATE TABLE credential_events (
  id INTEGER PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs (id),
  provider TEXT NOT NULL CHECK (provider IN ('runpod', 'vast', 'shadeform', 'hyperstack', 'nebius')),
  -- the credential row's id and version the event is about (the row may since be gone)
  credential_id TEXT NOT NULL CHECK (length(CAST(credential_id AS BLOB)) = 24 AND length(credential_id) = 24 AND substr(credential_id, 1, 4) = 'crd_' AND substr(credential_id, 5) NOT GLOB '*[^0-9abcdefghjkmnpqrstvwxyz]*'),
  credential_version INTEGER NOT NULL CHECK (credential_version BETWEEN 1 AND 9007199254740991),
  kind TEXT NOT NULL CHECK (kind IN ('set', 'replace', 'remove', 'check')),
  fingerprint TEXT NOT NULL CHECK (length(CAST(fingerprint AS BLOB)) = 16 AND length(fingerprint) = 16 AND fingerprint NOT GLOB '*[^0-9a-f]*'),
  -- a check's result; null for every other kind
  status TEXT CHECK (status IS NULL OR status IN ('ok', 'rejected', 'revoked', 'error')),
  -- the owner who acted; null only for a check (the scheduled one)
  actor TEXT REFERENCES users (id),
  at_ms INTEGER NOT NULL CHECK (at_ms BETWEEN 0 AND 9007199254740991),
  CHECK ((kind = 'check') = (status IS NOT NULL)),
  CHECK (kind = 'check' OR actor IS NOT NULL),
  CHECK (kind <> 'set' OR credential_version = 1),
  CHECK (kind <> 'replace' OR credential_version > 1)
) STRICT;
INSERT INTO credential_events ("id", "org_id", "provider", "credential_id", "credential_version", "kind", "fingerprint", "status", "actor", "at_ms") SELECT "id", "org_id", "provider", "credential_id", "credential_version", "kind", "fingerprint", "status", "actor", "at_ms" FROM credential_events__0031;
DROP TABLE credential_events__0031;
CREATE INDEX credential_events_by_org ON credential_events (org_id, provider, at_ms);

-- sweep_attempts: 1 provider CHECK(s) now admit 'vast'
CREATE TABLE sweep_attempts__0031 AS SELECT "provider", "provider_machine_id", "attempts", "last_ms" FROM sweep_attempts;
DROP TABLE sweep_attempts;
CREATE TABLE sweep_attempts (
  -- (each container provider's orphan sweep; a provider is admitted with its own migration)
  provider TEXT NOT NULL CHECK (provider IN ('runpod', 'vast')),
  provider_machine_id TEXT NOT NULL
    -- (control's rule for a provider's machine id, container.ts PROVIDER_ID: 1 to 64 printable ASCII)
    CHECK (length(provider_machine_id) BETWEEN 1 AND 64 AND provider_machine_id NOT GLOB '*[^!-~]*'),
  attempts INTEGER NOT NULL CHECK (attempts BETWEEN 1 AND 1000000),
  last_ms INTEGER NOT NULL CHECK (last_ms BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY (provider, provider_machine_id)
) STRICT;
INSERT INTO sweep_attempts ("provider", "provider_machine_id", "attempts", "last_ms") SELECT "provider", "provider_machine_id", "attempts", "last_ms" FROM sweep_attempts__0031;
DROP TABLE sweep_attempts__0031;

-- the triggers, recreated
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
CREATE TRIGGER machine_accruals_no_delete BEFORE DELETE ON machine_accruals
BEGIN
  SELECT RAISE(ABORT, 'accrual intervals are kept');
END;
CREATE TRIGGER ledger_compute_pinned_rate BEFORE INSERT ON ledger_entries
WHEN NEW.kind = 'compute' AND NOT EXISTS (
  SELECT 1 FROM (
    SELECT a.provider, a.provider_cost_per_hour, a.margin_bps FROM machine_accruals a
    WHERE a.machine_id = NEW.machine_id
      AND a.start_ms < NEW.period_start_ms + 60000
      AND (a.end_ms IS NULL OR a.end_ms > NEW.period_start_ms)
    ORDER BY a.start_ms LIMIT 1
  ) p
  WHERE p.provider = NEW.provider AND p.provider_cost_per_hour = NEW.provider_cost_per_hour AND p.margin_bps = NEW.margin_bps
)
BEGIN
  SELECT RAISE(ABORT, 'a compute entry must carry its minute''s pinned provider, rate and margin');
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
CREATE TRIGGER launches_heartbeat_due_later BEFORE UPDATE OF heartbeat_due_ms ON launches
WHEN OLD.heartbeat_due_ms IS NOT NULL AND (NEW.heartbeat_due_ms IS NULL OR NEW.heartbeat_due_ms < OLD.heartbeat_due_ms)
BEGIN SELECT RAISE(ABORT, 'a heartbeat due time only moves later'); END;
CREATE TRIGGER launches_mode_fixed BEFORE UPDATE OF mode ON launches
WHEN NEW.mode IS NOT OLD.mode
BEGIN
  SELECT RAISE(ABORT, 'a launch''s mode is fixed');
END;
CREATE TRIGGER launches_identity_fixed BEFORE UPDATE OF machine_id, incarnation ON launches
WHEN NEW.machine_id IS NOT OLD.machine_id OR NEW.incarnation IS NOT OLD.incarnation
BEGIN
  SELECT RAISE(ABORT, 'a launch''s identity is fixed');
END;
CREATE TRIGGER launches_provider_fixed BEFORE UPDATE OF provider ON launches
WHEN NEW.provider IS NOT OLD.provider
BEGIN
  SELECT RAISE(ABORT, 'a launch''s provider is fixed');
END;
CREATE TRIGGER launches_intent_fixed BEFORE UPDATE OF created_ms, agent_sha256, nonce_sha256, boot_script_sha256, account_kind, account_org_id ON launches
WHEN NEW.created_ms IS NOT OLD.created_ms
  OR NEW.account_kind IS NOT OLD.account_kind
  OR NEW.account_org_id IS NOT OLD.account_org_id
  OR NEW.agent_sha256 IS NOT OLD.agent_sha256
  OR NEW.nonce_sha256 IS NOT OLD.nonce_sha256
  OR NEW.boot_script_sha256 IS NOT OLD.boot_script_sha256
BEGIN
  SELECT RAISE(ABORT, 'a launch''s intent is fixed');
END;
CREATE TRIGGER launches_provider_id_fixed BEFORE UPDATE OF provider_machine_id ON launches
WHEN OLD.provider_machine_id IS NOT NULL AND NEW.provider_machine_id IS NOT OLD.provider_machine_id
BEGIN
  SELECT RAISE(ABORT, 'a launch''s provider id is fixed');
END;
CREATE TRIGGER launches_active_facts_fixed BEFORE UPDATE OF ipv4, first_active_ms ON launches
WHEN (OLD.ipv4 IS NOT NULL AND NEW.ipv4 IS NOT OLD.ipv4)
  OR (OLD.first_active_ms IS NOT NULL AND NEW.first_active_ms IS NOT OLD.first_active_ms)
  OR (((OLD.ipv4 IS NULL AND NEW.ipv4 IS NOT NULL) OR (OLD.first_active_ms IS NULL AND NEW.first_active_ms IS NOT NULL))
      AND NOT (OLD.outcome = 'creating' AND NEW.outcome = 'launched'))
BEGIN
  SELECT RAISE(ABORT, 'a launch''s ACTIVE facts are fixed');
END;
CREATE TRIGGER launches_account_at_intent BEFORE INSERT ON launches
WHEN NEW.account_org_id IS NOT NULL AND NEW.account_org_id IS NOT (
  SELECT p.org_id FROM machines m JOIN projects p ON p.id = m.project_id WHERE m.id = NEW.machine_id
)
BEGIN
  SELECT RAISE(ABORT, 'a launch''s account is its machine''s organization at the intent');
END;
CREATE TRIGGER launches_credential_fixed BEFORE UPDATE OF credential_kind ON launches
WHEN NEW.credential_kind IS NOT OLD.credential_kind
BEGIN
  SELECT RAISE(ABORT, 'a launch''s credential kind is fixed');
END;
CREATE TRIGGER launches_first_running_earlier BEFORE UPDATE OF first_running_ms ON launches
WHEN OLD.first_running_ms IS NOT NULL AND (NEW.first_running_ms IS NULL OR NEW.first_running_ms > OLD.first_running_ms)
BEGIN
  SELECT RAISE(ABORT, 'first running only moves earlier');
END;
CREATE TRIGGER launches_max_end_fixed BEFORE UPDATE OF max_end_ms ON launches
WHEN OLD.max_end_ms IS NOT NULL AND NEW.max_end_ms IS NOT OLD.max_end_ms
BEGIN
  SELECT RAISE(ABORT, 'a launch''s lifetime is fixed');
END;
CREATE TRIGGER launch_rates_for_intent BEFORE INSERT ON launch_rates
WHEN NOT EXISTS (
  SELECT 1 FROM launches l
  WHERE l.machine_id = NEW.machine_id AND l.incarnation = NEW.incarnation AND l.outcome = 'creating'
)
BEGIN
  SELECT RAISE(ABORT, 'a rate belongs to a creating launch');
END;
CREATE TRIGGER launches_container_rated BEFORE UPDATE OF provider_machine_id, outcome ON launches
WHEN NEW.mode = 'container'
  AND (NEW.provider_machine_id IS NOT OLD.provider_machine_id OR NEW.outcome IS NOT OLD.outcome)
  AND NOT EXISTS (SELECT 1 FROM launch_rates r WHERE r.machine_id = NEW.machine_id AND r.incarnation = NEW.incarnation)
BEGIN
  SELECT RAISE(ABORT, 'a container launch moves only with its rate');
END;
CREATE TRIGGER machine_accruals_launch_rate BEFORE INSERT ON machine_accruals
WHEN (
    EXISTS (SELECT 1 FROM launch_rates r WHERE r.machine_id = NEW.machine_id AND r.incarnation = NEW.incarnation)
    OR EXISTS (SELECT 1 FROM launches l WHERE l.machine_id = NEW.machine_id AND l.incarnation = NEW.incarnation AND l.mode = 'container')
  )
  AND NOT EXISTS (
    SELECT 1 FROM launches l JOIN launch_rates r ON r.machine_id = l.machine_id AND r.incarnation = l.incarnation
    WHERE l.machine_id = NEW.machine_id AND l.incarnation = NEW.incarnation
      AND l.provider = NEW.provider
      AND r.provider_cost_per_hour = NEW.provider_cost_per_hour AND r.margin_bps = NEW.margin_bps
      AND (l.mode <> 'container' OR l.created_ms = NEW.start_ms)
  )
BEGIN
  SELECT RAISE(ABORT, 'a launch accrues exactly at its rate (a container from its intent)');
END;
CREATE TRIGGER launch_cleanup_open_launch BEFORE INSERT ON launch_cleanup
WHEN NOT EXISTS (
  SELECT 1 FROM launches l
  WHERE l.machine_id = NEW.machine_id AND l.incarnation = NEW.incarnation AND l.mode = 'container' AND l.outcome <> 'terminated'
)
BEGIN
  SELECT RAISE(ABORT, 'cleanup belongs to a container launch not yet terminated');
END;
CREATE TRIGGER launches_cleanup_first BEFORE UPDATE OF outcome ON launches
WHEN NEW.outcome = 'terminated' AND OLD.outcome <> 'terminated'
  AND EXISTS (SELECT 1 FROM launch_cleanup c WHERE c.machine_id = NEW.machine_id AND c.incarnation = NEW.incarnation)
BEGIN
  SELECT RAISE(ABORT, 'a launch with pods left to end is not terminated');
END;
CREATE TRIGGER provider_credentials_byok_only BEFORE INSERT ON provider_credentials
WHEN (SELECT billing_mode FROM orgs WHERE id = NEW.org_id) IS NOT 'byok'
BEGIN
  SELECT RAISE(ABORT, 'only a byok organization holds a provider key');
END;
CREATE TRIGGER provider_credentials_identity_fixed BEFORE UPDATE OF id, org_id, provider ON provider_credentials
WHEN NEW.id IS NOT OLD.id OR NEW.org_id IS NOT OLD.org_id OR NEW.provider IS NOT OLD.provider
BEGIN
  SELECT RAISE(ABORT, 'a provider key''s id, organization and provider are fixed');
END;
CREATE TRIGGER provider_credentials_version_step BEFORE UPDATE OF version ON provider_credentials
WHEN NEW.version IS NOT OLD.version AND NEW.version IS NOT OLD.version + 1
BEGIN
  SELECT RAISE(ABORT, 'a provider key''s version only moves up by 1');
END;
CREATE TRIGGER provider_credentials_same_version_same_key BEFORE UPDATE ON provider_credentials
WHEN NEW.version = OLD.version
  AND (NEW.fingerprint IS NOT OLD.fingerprint OR NEW.set_by IS NOT OLD.set_by OR NEW.set_ms IS NOT OLD.set_ms)
BEGIN
  SELECT RAISE(ABORT, 'the same version of a provider key keeps its fingerprint and setter');
END;
CREATE TRIGGER provider_credentials_fresh_nonce BEFORE UPDATE OF sealed, nonce ON provider_credentials
WHEN NEW.sealed IS NOT OLD.sealed AND NEW.nonce IS OLD.nonce
BEGIN
  SELECT RAISE(ABORT, 'a new seal has a new nonce');
END;
CREATE TRIGGER credential_events_no_update BEFORE UPDATE ON credential_events
BEGIN
  SELECT RAISE(ABORT, 'credential events are never changed');
END;
CREATE TRIGGER credential_events_no_delete BEFORE DELETE ON credential_events
BEGIN
  SELECT RAISE(ABORT, 'credential events are never deleted');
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
