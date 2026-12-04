-- 0045 (first 0040): where a container pod's own sshd is published (the provider's mapping of 22/tcp), recorded by control at
-- first running so the machine read shows the student's ssh line without calling the provider. Both columns are set
-- together or neither (control writes them in one statement); a host is a DNS name or an IP literal, as an ssh line
-- can carry it; a port is a TCP port. ssh_at_ms is the control time of the reading recorded: an older reading committing
-- after a newer one never replaces it.
ALTER TABLE launches ADD COLUMN ssh_host TEXT
  CHECK (ssh_host IS NULL OR (length(CAST(ssh_host AS BLOB)) BETWEEN 1 AND 253 AND length(ssh_host) = length(CAST(ssh_host AS BLOB)) AND ssh_host NOT GLOB '*[^A-Za-z0-9.:-]*' AND substr(ssh_host, 1, 1) <> '-'));
ALTER TABLE launches ADD COLUMN ssh_port INTEGER
  CHECK (ssh_port IS NULL OR (typeof(ssh_port) = 'integer' AND ssh_port BETWEEN 1 AND 65535));
ALTER TABLE launches ADD COLUMN ssh_at_ms INTEGER
  CHECK (ssh_at_ms IS NULL OR (typeof(ssh_at_ms) = 'integer' AND ssh_at_ms BETWEEN 0 AND 9007199254740991));
