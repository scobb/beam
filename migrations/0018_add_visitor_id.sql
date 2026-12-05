-- Migration: 0018_add_visitor_id
-- Phase 1 of salted-hash unique visitors (docs/visitor-hash-plan.md).
--
-- daily_salts holds one random salt per UTC day. Collection hashes
-- salt + site_id + IP + User-Agent into visitor_id; the IP and User-Agent are
-- never stored. Salts older than the current day are deleted on rotation and
-- by the daily cron.
--
-- visitor_id is written from this migration on but not yet read: dashboards
-- keep the date|country|browser|screen_width key until the read side flips.

CREATE TABLE IF NOT EXISTS daily_salts (
  day TEXT PRIMARY KEY,
  salt TEXT NOT NULL,
  created_at TEXT NOT NULL
);

ALTER TABLE pageviews ADD COLUMN visitor_id TEXT;
ALTER TABLE custom_events ADD COLUMN visitor_id TEXT;
