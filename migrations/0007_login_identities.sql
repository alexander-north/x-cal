-- This database contains one existing workspace. No login is implied by a
-- Calendar connection, and no issuer subject is enrolled by this migration.
CREATE TABLE xcal_users (
  id TEXT PRIMARY KEY NOT NULL CHECK (id = 'primary')
);
INSERT INTO xcal_users (id) VALUES ('primary');

CREATE TABLE login_identities (
  issuer TEXT NOT NULL CHECK (length(issuer) > 0),
  subject TEXT NOT NULL CHECK (length(subject) BETWEEN 1 AND 255),
  user_id TEXT NOT NULL REFERENCES xcal_users(id),
  role TEXT NOT NULL CHECK (role IN ('owner', 'restricted')),
  account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE,
  -- Require a fresh sign-in after re-enrollment, even within the same second.
  valid_from INTEGER NOT NULL DEFAULT (unixepoch() + 1),
  PRIMARY KEY (issuer, subject),
  CHECK ((role = 'owner' AND account_id IS NULL)
      OR (role = 'restricted' AND account_id IS NOT NULL))
);
CREATE INDEX login_identities_account ON login_identities(account_id);

CREATE TRIGGER login_identities_immutable BEFORE UPDATE ON login_identities
BEGIN
  SELECT RAISE(ABORT, 'Revoke and enroll again to change login permissions');
END;
