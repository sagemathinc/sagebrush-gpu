-- Every storage credential control mints (the storage data plane, design r2; SEC's P4): which machine
-- incarnation, for which purpose, under which access key id, and until when. With no per-credential
-- revocation, this is what bounds a leaked credential's window after the fact. Never a secret or a
-- session token: the access key id only (P3). Written in the mint's own batch, before the credential
-- is answered; append-only, never changed or removed (a kept table under 0033's rule).

CREATE TABLE storage_mints (
  machine_id TEXT NOT NULL REFERENCES machines (id),
  incarnation INTEGER NOT NULL CHECK (incarnation BETWEEN 1 AND 9007199254740991),
  purpose TEXT NOT NULL CHECK (purpose IN ('restore', 'save', 'final')),
  access_key_id TEXT NOT NULL CHECK (length(access_key_id) BETWEEN 1 AND 128),
  minted_ms INTEGER NOT NULL CHECK (minted_ms BETWEEN 0 AND 9007199254740991),
  expires_ms INTEGER NOT NULL CHECK (expires_ms BETWEEN 0 AND 9007199254740991),
  -- (at most an hour, the final save's cap)
  CHECK (expires_ms > minted_ms AND expires_ms - minted_ms <= 3600000)
) STRICT;

CREATE INDEX storage_mints_machine ON storage_mints (machine_id, incarnation, minted_ms);

CREATE TRIGGER storage_mints_fixed BEFORE UPDATE ON storage_mints
BEGIN
  SELECT RAISE(ABORT, 'a storage mint record is never changed');
END;
CREATE TRIGGER storage_mints_no_delete BEFORE DELETE ON storage_mints
BEGIN
  SELECT RAISE(ABORT, 'a storage mint record is never removed');
END;
CREATE TRIGGER storage_mints_rowid_kept BEFORE INSERT ON storage_mints
WHEN EXISTS (SELECT 1 FROM storage_mints WHERE rowid = NEW.rowid)
BEGIN SELECT RAISE(ABORT, 'a kept row is never replaced (storage_mints)'); END;
CREATE TRIGGER storage_mints_rowid_positive AFTER INSERT ON storage_mints WHEN NEW.rowid <= 0
BEGIN SELECT RAISE(ABORT, 'a row''s rowid is positive (storage_mints)'); END;
