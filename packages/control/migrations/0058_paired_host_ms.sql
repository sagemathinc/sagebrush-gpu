-- The paired host id's own time: machine_pairings.paired_host_ms is the paired_ms at which paired_host_fingerprint was
-- taken (0057). The view shows a host id only when it equals the row's paired_ms, so an id an older Worker never saw (it
-- wrote a new code and its paired without touching 0057's column, during deploy skew) is never shown as the new host's:
-- the card falls back to the hosts list (Codex on #885). One nullable column; no row changes; no money, nothing launches
-- from it. A row paired before this migration shows no host id until its machine pairs again.
ALTER TABLE machine_pairings ADD COLUMN paired_host_ms INTEGER CHECK (paired_host_ms IS NULL OR paired_host_ms BETWEEN 0 AND 9007199254740991);
