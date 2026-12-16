-- v1.0.0 migration. Additive and safe to run more than once.
-- Uses the existing v0.12.0 tables (contact_mappings, field_snapshots, incoming_events,
-- sync_operations, sync_checkpoints, conflicts, sync_runs, audit_log) and adds ONE new table
-- for review items that don't fit `conflicts` (which only covers name/email/company fields).
-- No existing table or row is changed.

CREATE TABLE IF NOT EXISTS review_items (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  reason_code  TEXT NOT NULL,
  mapping_id   INTEGER,
  crm_contact_id TEXT,
  mailerlite_subscriber_id TEXT,
  detail       TEXT,
  status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  dedupe_key   TEXT NOT NULL UNIQUE,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  resolved_at  TEXT,
  FOREIGN KEY (mapping_id) REFERENCES contact_mappings(id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_review_items_status ON review_items(status, id);
CREATE INDEX IF NOT EXISTS idx_incoming_events_status ON incoming_events(status, id);
CREATE INDEX IF NOT EXISTS idx_contact_mappings_updated ON contact_mappings(updated_at);
