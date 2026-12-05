-- Migration: 0017_add_custom_events_visitor_columns
-- Store browser and screen width on custom events so event goals can use the
-- same visitor key as pageviews (date|country|browser|screen_width). Rows
-- written before this migration keep NULL browser and fall back to the
-- legacy date|country|referrer key in EVENT_VISITOR_KEY_SQL.

ALTER TABLE custom_events ADD COLUMN browser TEXT;
ALTER TABLE custom_events ADD COLUMN screen_width INTEGER;
