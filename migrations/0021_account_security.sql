-- Migration: 0021_account_security

-- Copied into each session token at login and raised on password reset, so
-- sessions from before the reset stop working. The default of 0 matches tokens
-- issued before this column existed, which keeps those sessions signed in.
ALTER TABLE users ADD COLUMN session_version INTEGER NOT NULL DEFAULT 0;

-- Email lookups ignore letter case (src/lib/accountEmail.ts). Not UNIQUE:
-- older accounts may differ only by case, and the migration would then fail.
CREATE INDEX IF NOT EXISTS idx_users_email_lower ON users(LOWER(email));
