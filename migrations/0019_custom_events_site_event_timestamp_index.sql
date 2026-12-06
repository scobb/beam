-- Migration: 0019_custom_events_site_event_timestamp_index
-- Event-goal queries filter on site_id + event_name + a timestamp window. With
-- only (site_id, timestamp) they read every event in the window and filtered by
-- name: 26,831 rows read to return 11 in prod (2026-12-06), ~10M rows/day.
--
-- (site_id, event_name, timestamp) serves those seeks and every query the old
-- (site_id, event_name) index served (it is a prefix), so it replaces it rather
-- than adding a third index to write on every event insert.

CREATE INDEX IF NOT EXISTS idx_custom_events_site_event_timestamp ON custom_events(site_id, event_name, timestamp);
DROP INDEX IF EXISTS idx_custom_events_site_name;
