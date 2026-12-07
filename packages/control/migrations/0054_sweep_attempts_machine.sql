-- Which machine each orphan the sweep is still trying to end belongs to (Codex final round on #476 at 796de50; the
-- coordinator's ruling: fixed in #476). The sweep parses a pod's machine from its name (sweep.ts), and now records it
-- with the attempt. deleteMachine refuses while an attempt row names the machine: the sweep forgets a row only once a
-- run read the provider's list whole without that pod (or its launch keeps it), so until the provider has the pod gone,
-- the machine stays visible, however long the sweep's back-off grows.
--
-- Scheduling and visibility only, as 0030's table: no money, nothing launches or charges from it. Rows from before this
-- migration have no machine (NULL) and block nothing; the sweep's next attempt on such a pod writes it.
ALTER TABLE sweep_attempts ADD COLUMN machine_id TEXT CHECK (machine_id IS NULL OR (length(machine_id) = 24 AND machine_id GLOB 'mch_*'));
CREATE INDEX sweep_attempts_machine ON sweep_attempts (machine_id) WHERE machine_id IS NOT NULL;
