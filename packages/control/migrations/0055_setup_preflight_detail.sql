-- 0055: a failed preflight names which check failed (William's ruling, Dec 7 2026: a pod runs the provider's default
-- image, and what our own image used to guarantee is checked in code at boot). machine_setup.detail, which 0049 kept
-- for install_failed only, also takes one word from the preflight's closed list with error = 'preflight': no_gpu (no
-- NVIDIA device), driver (no driver listing a GPU), python (older than the agent needs), torch (torch without CUDA)
-- and tools (a tool the install needs is missing). Words only, never free text, as before; and never a word with no
-- error at all (0049's pair check let error NULL through).
-- SQLite can't change a CHECK in place, so the table is rebuilt with its rows, and its trigger made again as 0049 had
-- it. Nothing else refers to machine_setup. No row changes value; nothing is charged or launched from it.
CREATE TABLE machine_setup_new (
  machine_id TEXT NOT NULL REFERENCES machines (id),
  incarnation INTEGER NOT NULL CHECK (incarnation BETWEEN 0 AND 9007199254740991),
  state TEXT NOT NULL CHECK (state IN ('installing', 'done', 'failed')),
  step TEXT CHECK (step IS NULL OR step IN ('preflight', 'fetch_node', 'fetch_agent', 'fetch_engine', 'install')),
  error TEXT CHECK (error IS NULL OR error IN ('no_space', 'preflight', 'fetch_failed', 'hash_mismatch', 'install_failed', 'deadline')),
  detail TEXT CHECK (detail IS NULL OR detail IN ('usage', 'not_regular', 'untrusted_path', 'hash_mismatch', 'unsafe_member', 'extract_failed',
    'not_a_bundle', 'engine_pin', 'node_broken', 'io', 'no_gpu', 'driver', 'python', 'torch', 'tools')),
  uptime_s INTEGER NOT NULL CHECK (uptime_s BETWEEN 0 AND 10000000),
  since_ms INTEGER NOT NULL CHECK (since_ms BETWEEN 0 AND 9007199254740991),
  updated_ms INTEGER NOT NULL CHECK (updated_ms BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY (machine_id, incarnation),
  CHECK (step IS NOT NULL OR error = 'deadline'),
  CHECK ((state = 'failed') = (error IS NOT NULL)),
  -- (COALESCE: with error NULL a bare comparison is NULL, and a CHECK passes NULL; 0049's own pair check had that gap)
  CHECK (detail IS NULL
    OR (COALESCE(error, '') = 'install_failed' AND detail IN ('usage', 'not_regular', 'untrusted_path', 'hash_mismatch', 'unsafe_member', 'extract_failed', 'not_a_bundle', 'engine_pin', 'node_broken', 'io'))
    OR (COALESCE(error, '') = 'preflight' AND detail IN ('no_gpu', 'driver', 'python', 'torch', 'tools')))
);
-- (a detail with no error, which 0049's pair check let through, is dropped in the copy: the new CHECK refuses it, and
-- no word means anything without its error)
INSERT INTO machine_setup_new (machine_id, incarnation, state, step, error, detail, uptime_s, since_ms, updated_ms)
  SELECT machine_id, incarnation, state, step, error, CASE WHEN error IS NULL THEN NULL ELSE detail END, uptime_s, since_ms, updated_ms FROM machine_setup;
DROP TABLE machine_setup;
ALTER TABLE machine_setup_new RENAME TO machine_setup;
-- (only forward: a final row is never changed, nor its identity; 0049's trigger, made again on the rebuilt table)
CREATE TRIGGER machine_setup_forward BEFORE UPDATE ON machine_setup
WHEN OLD.state IN ('done', 'failed') OR NEW.machine_id IS NOT OLD.machine_id OR NEW.incarnation IS NOT OLD.incarnation OR NEW.since_ms IS NOT OLD.since_ms
BEGIN
  SELECT RAISE(ABORT, 'a machine''s setup only moves forward');
END;
