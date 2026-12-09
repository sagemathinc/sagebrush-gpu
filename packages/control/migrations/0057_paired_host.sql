-- The paired host's id: when the agent reports its host paired, the host key the code was shown with is kept as the
-- machine's paired host (machine_pairings.paired_host_fingerprint), so the member's card can link to that one host on
-- the hosts page. The code and its fingerprint are still cleared at paired (0041's checks are unchanged); this column
-- holds only the fingerprint, in 0041's host_fingerprint shape, and only while paired (a new code clears it). One
-- nullable column; no row changes; no money, nothing launches from it.
ALTER TABLE machine_pairings ADD COLUMN paired_host_fingerprint TEXT CHECK (paired_host_fingerprint IS NULL OR (length(paired_host_fingerprint) BETWEEN 1 AND 128
  AND length(paired_host_fingerprint) = length(CAST(paired_host_fingerprint AS BLOB)) AND paired_host_fingerprint NOT GLOB '*[^!-~]*'));
