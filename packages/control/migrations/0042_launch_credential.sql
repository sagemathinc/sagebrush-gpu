-- The organization key a launch was made with (BYOK, row 4: the per-launch provider). A launch on an organization's
-- own key (credential_kind 'org', 0014) records which of that organization's provider_credentials rows it used, and
-- that row's version at the intent, so every later call about the launch (observe, terminate, the watchdog, hard
-- stop, the sweep) acts on the account that created its pod, whatever the organization's key is later:
-- - credential_id and credential_version are set exactly when credential_kind is 'org', both or neither;
-- - at the intent, the row named is that organization's key for the launch's provider, at that version, checked
--   ('ok'): never another organization's, another provider's, or a key a check refused;
-- - both are fixed once written. A key is never replaced while a launch pinned to it hasn't ended (the credential
--   route refuses: machinesRunning), so a live launch's calls open exactly the key it was made with, at that version.
--   The pinned key removed (break-glass: the owner's choice, warned that its running machines are left unreachable)
--   leaves the launch with none (gone); found at another version (a fault) it is unavailable, with an alert. Never
--   another key, never ours.
-- Nothing launches on an organization's key before this: admission refused byok until now, so no row needs both.

ALTER TABLE launches ADD COLUMN credential_id TEXT
  CHECK (credential_id IS NULL OR (length(CAST(credential_id AS BLOB)) = 24 AND length(credential_id) = 24 AND substr(credential_id, 1, 4) = 'crd_'
    AND substr(credential_id, 5) NOT GLOB '*[^0-9abcdefghjkmnpqrstvwxyz]*'));
ALTER TABLE launches ADD COLUMN credential_version INTEGER
  CHECK (credential_version IS NULL OR credential_version BETWEEN 1 AND 9007199254740991);

CREATE TRIGGER launches_credential_pinned BEFORE INSERT ON launches
WHEN (NEW.credential_kind IS 'org') <> (NEW.credential_id IS NOT NULL) OR (NEW.credential_id IS NULL) <> (NEW.credential_version IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'a launch on an organization''s key names that key and its version, and no other launch names one');
END;

CREATE TRIGGER launches_credential_own BEFORE INSERT ON launches
WHEN NEW.credential_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM provider_credentials c
  WHERE c.id = NEW.credential_id AND c.org_id IS NEW.account_org_id AND c.provider = NEW.provider AND c.version = NEW.credential_version AND c.status = 'ok')
BEGIN
  SELECT RAISE(ABORT, 'a launch''s key is its organization''s checked key for its provider, at that version');
END;

CREATE TRIGGER launches_credential_pin_fixed BEFORE UPDATE OF credential_id, credential_version ON launches
WHEN NEW.credential_id IS NOT OLD.credential_id OR NEW.credential_version IS NOT OLD.credential_version
BEGIN
  SELECT RAISE(ABORT, 'a launch''s key is fixed');
END;
