-- The agent host (the agent-host launch contract, @sbgpu/api host.ts): each user's own fleet and SSH public keys,
-- and each machine incarnation's pairing. Settings and state, not records: a row is replaced when its owner
-- changes it. Holds no money; nothing launches or charges from it.

-- A user's own fleet, the one their pods pair with (PUT /v1/me/fleet); no row: none.
CREATE TABLE user_fleets (
  user_id TEXT PRIMARY KEY REFERENCES users (id),
  fingerprint TEXT NOT NULL CHECK (length(fingerprint) BETWEEN 1 AND 128 AND length(fingerprint) = length(CAST(fingerprint AS BLOB)) AND fingerprint NOT GLOB '*[^!-~]*'),
  service_origin TEXT NOT NULL CHECK (length(service_origin) BETWEEN 9 AND 256 AND length(service_origin) = length(CAST(service_origin AS BLOB))
    AND substr(service_origin, 1, 8) = 'https://'),
  updated_ms INTEGER NOT NULL CHECK (updated_ms BETWEEN 0 AND 9007199254740991)
) STRICT;

-- A user's SSH public keys for their machines' authorized_keys (PUT /v1/me/ssh-keys): a JSON array of at most 16
-- one-line keys, checked by the route; no row: none.
CREATE TABLE user_ssh_keys (
  user_id TEXT PRIMARY KEY REFERENCES users (id),
  keys_json TEXT NOT NULL CHECK (json_valid(keys_json) AND json_type(keys_json) = 'array' AND json_array_length(keys_json) <= 16),
  updated_ms INTEGER NOT NULL CHECK (updated_ms BETWEEN 0 AND 9007199254740991)
) STRICT;

-- A machine incarnation's pairing with its member's fleet (POST /v1/agent/pairing): the code the host shows
-- until the member approves (with its expiry), then paired. One row per incarnation.
CREATE TABLE machine_pairings (
  machine_id TEXT NOT NULL REFERENCES machines (id),
  incarnation INTEGER NOT NULL CHECK (incarnation BETWEEN 1 AND 9007199254740991),
  -- (XXXX-XXXX, each X an uppercase letter or a digit: in patterns D1 can evaluate. length() and GLOB stop at a NUL, so
  -- each checked text's length in characters must also be its length in bytes: no NUL, nothing past it, all ASCII)
  code TEXT CHECK (code IS NULL OR (length(code) = 9 AND length(CAST(code AS BLOB)) = 9 AND substr(code, 5, 1) = '-' AND instr(substr(code, 1, 4) || substr(code, 6), '-') = 0
    AND code NOT GLOB '*[^A-Z0-9-]*')),
  host_fingerprint TEXT CHECK (host_fingerprint IS NULL OR (length(host_fingerprint) BETWEEN 1 AND 128
    AND length(host_fingerprint) = length(CAST(host_fingerprint AS BLOB)) AND host_fingerprint NOT GLOB '*[^!-~]*')),
  expires_ms INTEGER CHECK (expires_ms IS NULL OR expires_ms BETWEEN 0 AND 9007199254740991),
  paired_ms INTEGER CHECK (paired_ms IS NULL OR paired_ms BETWEEN 0 AND 9007199254740991),
  updated_ms INTEGER NOT NULL CHECK (updated_ms BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY (machine_id, incarnation),
  -- (a code, its fingerprint and expiry together, or none; paired clears the code)
  CHECK ((code IS NULL) = (expires_ms IS NULL) AND (code IS NULL) = (host_fingerprint IS NULL)),
  CHECK (paired_ms IS NULL OR code IS NULL)
) STRICT;
