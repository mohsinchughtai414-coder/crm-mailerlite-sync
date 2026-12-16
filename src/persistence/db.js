// All D1 access. Uses the base tables plus `review_items`.
// No plain-text names or emails are stored: field_snapshots keeps SHA-256 hashes only.
import { nowIso, sha256Hex, normName, normEmail } from '../engine/normalise.js';

const FIELDS = ['first_name', 'last_name', 'email'];
// A claim older than this belongs to a run that died mid-write (a run lasts seconds, not minutes).
const STALE_CLAIM_MS = 15 * 60 * 1000;
const OP_ACTION = { create: 'create', link: 'link' }; // everything else is an 'update'

// Snapshot hash, kept stable so existing field_snapshots rows keep matching:
// HMAC-SHA256(key, JSON.stringify(["crm-mailerlite-name-snapshot-v11", field, value])), hex.
// The original version used TEST_ACCESS_TOKEN as the key. SNAPSHOT_HASH_KEY can replace it later, but changing the
// key makes every existing snapshot "unknown" (safe: matching names are re-recorded, differences become conflicts).
export async function fieldHash(key, field, value) {
  const v = field === 'email' ? (normEmail(value) || '') : normName(value);
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', k, enc.encode(JSON.stringify(['crm-mailerlite-name-snapshot-v11', field, v])));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function createStore(db, { hashKey } = {}) {
  if (!db) throw new Error('D1 binding DB is missing');
  if (!hashKey) throw new Error('snapshot hash key missing (SNAPSHOT_HASH_KEY, TEST_ACCESS_TOKEN or ADMIN_TOKEN)');
  const hash = (field, value) => fieldHash(hashKey, field, value);
  const one = (sql, ...a) => db.prepare(sql).bind(...a).first();
  const all = async (sql, ...a) => (await db.prepare(sql).bind(...a).all()).results || [];
  const run = (sql, ...a) => db.prepare(sql).bind(...a).run();
  const changes = (r) => r?.meta?.changes ?? 0;

  async function withSnapshots(row) {
    if (!row) return null;
    const snaps = await all(`SELECT field_key, confirmed_value_hash FROM field_snapshots WHERE mapping_id = ?`, row.id);
    const snap = {};
    for (const s of snaps) snap[s.field_key] = s.confirmed_value_hash;
    return { id: row.id, crm_id: row.crm_contact_id, ml_id: row.mailerlite_subscriber_id, status: row.status, version: row.version, snap };
  }
  const mappingWhere = async (col, val) => withSnapshots(await one(`SELECT * FROM contact_mappings WHERE ${col} = ?`, String(val)));

  async function writeSnapshots(mappingId, values) {
    for (const f of FIELDS) {
      if (values[f] === undefined) continue;
      const h = await hash(f, values[f]);
      await run(`INSERT INTO field_snapshots (mapping_id, field_key, crm_value_hash, mailerlite_value_hash, confirmed_value_hash, updated_at)
                 VALUES (?,?,?,?,?,?)
                 ON CONFLICT(mapping_id, field_key) DO UPDATE SET crm_value_hash = excluded.crm_value_hash,
                   mailerlite_value_hash = excluded.mailerlite_value_hash, confirmed_value_hash = excluded.confirmed_value_hash, updated_at = excluded.updated_at`,
        mappingId, f, h, h, h, nowIso());
    }
  }

  return {
    hash,
    // --- mappings (contact_mappings + field_snapshots) ---
    mappingByCrm: (id) => mappingWhere('crm_contact_id', id),
    mappingByMl: (id) => mappingWhere('mailerlite_subscriber_id', id),
    async createMapping({ crmId, mlId, email, first, last }) {
      const r = await run(`INSERT OR IGNORE INTO contact_mappings (crm_contact_id, mailerlite_subscriber_id, status) VALUES (?,?, 'active')`, String(crmId), String(mlId));
      if (changes(r) !== 1) return false;
      const row = await one(`SELECT id FROM contact_mappings WHERE crm_contact_id = ?`, String(crmId));
      // Fields passed as undefined get no snapshot: the first reconcile then treats them as unknown
      // and raises a conflict if the two systems disagree, instead of guessing a winner.
      await writeSnapshots(row.id, { first_name: first, last_name: last, email });
      return true;
    },
    // Record the values both systems now agree on.
    async updateBase(mappingId, { first, last, email }) {
      await writeSnapshots(mappingId, { first_name: first, last_name: last, email });
      await run(`UPDATE contact_mappings SET version = version + 1, updated_at = ? WHERE id = ?`, nowIso(), mappingId);
    },
    touchMapping: (mappingId) => run(`UPDATE contact_mappings SET updated_at = ? WHERE id = ?`, nowIso(), mappingId),
    async dueMappings(limit) {
      const rows = await all(`SELECT * FROM contact_mappings WHERE status = 'active' AND crm_contact_id IS NOT NULL AND mailerlite_subscriber_id IS NOT NULL ORDER BY updated_at ASC LIMIT ?`, limit);
      return Promise.all(rows.map(withSnapshots));
    },

    // --- inbox (incoming_events) ---
    async enqueue({ key, source, type, recordId }) {
      const r = await run(`INSERT OR IGNORE INTO incoming_events (dedupe_key, source, source_record_id, event_type) VALUES (?,?,?,?)`, key, source, recordId, type);
      return changes(r) === 1;
    },
    eventByKey: (key) => one(`SELECT * FROM incoming_events WHERE dedupe_key = ?`, key),
    // Used when handling failed: removes the claim so the record is retried on the next poll.
    deleteEventIfNew: (id) => run(`DELETE FROM incoming_events WHERE id = ? AND status = 'received' AND id NOT IN (SELECT event_id FROM sync_operations WHERE event_id IS NOT NULL)`, id),
    pending: (limit) => all(`SELECT * FROM incoming_events WHERE source = 'mailerlite' AND status IN ('received','retryable') AND attempts < 5 ORDER BY id ASC LIMIT ?`, limit),
    async finishEvent(id, outcome, reason) {
      const status = outcome === 'review' ? 'review' : 'processed';
      await run(`UPDATE incoming_events SET status = ?, attempts = attempts + 1, last_error_class = ?, processed_at = ? WHERE id = ?`,
        status, reason ? String(reason).slice(0, 100) : null, nowIso(), id);
    },
    async retryEvent(id, errorClass) {
      await run(`UPDATE incoming_events SET attempts = attempts + 1, last_error_class = ?, status = CASE WHEN attempts + 1 >= 5 THEN 'review' ELSE 'retryable' END WHERE id = ?`,
        String(errorClass).slice(0, 100), id);
    },

    // --- write ledger (sync_operations) ---
    // Returns 'claimed' ONLY if this run owns the write now. Otherwise:
    //   'in_progress' another run is doing this write at this moment (webhooks arrive several at a time),
    //   'stale'       a run died mid-write: the write may have landed, so it is moved to review, not repeated,
    //   or the finished status (succeeded / review / retryable).
    async claim(opKey, kind, { target, mappingId = null } = {}) {
      const action = OP_ACTION[kind.split('_').pop()] || (kind.includes('create') ? 'create' : 'update');
      const r = await run(`INSERT OR IGNORE INTO sync_operations (operation_key, mapping_id, target, action, status, attempts) VALUES (?,?,?,?, 'claimed', 1)`,
        opKey, mappingId, target, action);
      if (changes(r) === 1) return 'claimed';
      const r2 = await run(`UPDATE sync_operations SET status = 'claimed', attempts = attempts + 1, updated_at = ? WHERE operation_key = ? AND status = 'retryable' AND attempts < 5`, nowIso(), opKey);
      if (changes(r2) === 1) return 'claimed';
      const cutoff = new Date(Date.now() - STALE_CLAIM_MS).toISOString();
      const r3 = await run(`UPDATE sync_operations SET status = 'review', last_error_class = 'interrupted', updated_at = ? WHERE operation_key = ? AND status = 'claimed' AND updated_at < ?`, nowIso(), opKey, cutoff);
      if (changes(r3) === 1) return 'stale';
      const status = (await one(`SELECT status FROM sync_operations WHERE operation_key = ?`, opKey))?.status || 'unknown';
      return status === 'claimed' ? 'in_progress' : status;
    },
    async setOp(opKey, state, errorClass) {
      const status = { done: 'succeeded', failed: 'retryable', review: 'review' }[state];
      await run(`UPDATE sync_operations SET status = ?, last_error_class = COALESCE(?, last_error_class), updated_at = ? WHERE operation_key = ?`,
        status, errorClass ? String(errorClass).slice(0, 100) : null, nowIso(), opKey);
    },

    // --- review (conflicts for field clashes, review_items for everything else) ---
    async addConflict(mappingId, field, reason) {
      const open = await one(`SELECT id FROM conflicts WHERE mapping_id = ? AND field_key = ? AND status = 'open'`, mappingId, field);
      if (!open) await run(`INSERT INTO conflicts (mapping_id, field_key, reason_code) VALUES (?,?,?)`, mappingId, field, reason);
    },
    async addReview({ reason, mappingId = null, crmId = null, mlId = null, detail = null }) {
      const dedupe = await sha256Hex([reason, mappingId, crmId, mlId, JSON.stringify(detail)].join('|'));
      await run(`INSERT OR IGNORE INTO review_items (reason_code, mapping_id, crm_contact_id, mailerlite_subscriber_id, detail, dedupe_key) VALUES (?,?,?,?,?,?)`,
        reason, mappingId, crmId, mlId, detail ? JSON.stringify(detail) : null, dedupe);
    },
    async openReviews(limit = 100) {
      return {
        review_items: await all(`SELECT id, reason_code, mapping_id, crm_contact_id, mailerlite_subscriber_id, detail, created_at FROM review_items WHERE status = 'open' ORDER BY id DESC LIMIT ?`, limit),
        conflicts: await all(`SELECT id, mapping_id, field_key, reason_code, detected_at FROM conflicts WHERE status = 'open' ORDER BY id DESC LIMIT ?`, limit),
      };
    },
    setMappingStatus: (id, status) => run(`UPDATE contact_mappings SET status = ?, updated_at = ? WHERE id = ?`, status, nowIso(), Number(id)),
    // Auto-clear items that have sorted themselves out, so staff only see what still needs them.
    resolveReviewsFor: (mappingId, reason) => run(`UPDATE review_items SET status = 'resolved', resolved_at = ? WHERE mapping_id = ? AND reason_code = ? AND status = 'open'`, nowIso(), Number(mappingId), reason),
    resolveConflictsFor: (mappingId) => run(`UPDATE conflicts SET status = 'resolved', resolved_at = ? WHERE mapping_id = ? AND status = 'open'`, nowIso(), Number(mappingId)),
    resolveReview: (id) => run(`UPDATE review_items SET status = 'resolved', resolved_at = ? WHERE id = ?`, nowIso(), Number(id)),
    resolveConflict: (id) => run(`UPDATE conflicts SET status = 'resolved', resolved_at = ? WHERE id = ?`, nowIso(), Number(id)),

    // --- audit (audit_log: no names or emails) ---
    async audit({ action, outcome, crmId = null, mlId = null, dryRun = true, reason = null }) {
      // Only ids ever go in the log: anything that doesn't look like an id (e.g. a name) is dropped.
      if (crmId && !/^[0-9A-Fa-f-]{32,36}$/.test(String(crmId))) crmId = null;
      if (mlId && !/^[0-9]{1,30}$/.test(String(mlId))) mlId = null;
      const entityType = crmId ? 'crm_contact' : mlId ? 'mailerlite_subscriber' : 'system';
      const ref = crmId && mlId ? `${crmId}|${mlId}` : crmId || mlId || null;
      const out = dryRun && outcome === 'done' ? 'planned' : outcome;
      await run(`INSERT INTO audit_log (action, entity_type, entity_ref, outcome, reason_code) VALUES (?,?,?,?,?)`,
        action, entityType, ref ? String(ref) : null, out, reason ? String(reason).slice(0, 200) : (dryRun ? 'dry_run' : null));
    },
    // IDs, types and outcomes only: no names or emails.
    recentEvents: (limit = 10) => all(`SELECT id, source, event_type, source_record_id, status, last_error_class AS result, received_at, processed_at FROM incoming_events ORDER BY id DESC LIMIT ?`, limit),
    recentAudit: (limit = 50) => all(`SELECT * FROM audit_log ORDER BY id DESC LIMIT ?`, limit),

    // --- runs and checkpoints ---
    async startRun(source) { const r = await run(`INSERT INTO sync_runs (source) VALUES (?)`, source); return r?.meta?.last_row_id ?? null; },
    async finishRun(id, s) {
      if (!id) return;
      const status = s.errors === 0 ? 'succeeded' : s.done > 0 ? 'partial' : 'failed';
      await run(`UPDATE sync_runs SET status = ?, finished_at = ?, events_seen = ?, operations_succeeded = ?, operations_failed = ? WHERE id = ?`,
        status, nowIso(), s.inbox + s.crm_polled + s.reconciled, s.done, s.errors, id);
    },
    getState: async (key) => (await one(`SELECT cursor_value FROM sync_checkpoints WHERE source = ?`, key))?.cursor_value ?? null,
    setState: (key, value) => run(`INSERT INTO sync_checkpoints (source, cursor_value, updated_at) VALUES (?,?,?) ON CONFLICT(source) DO UPDATE SET cursor_value = excluded.cursor_value, updated_at = excluded.updated_at`, key, String(value), nowIso()),

    async counts() {
      const q = async (sql) => (await one(sql))?.n ?? 0;
      return {
        mappings: await q(`SELECT COUNT(*) n FROM contact_mappings`),
        events_waiting: await q(`SELECT COUNT(*) n FROM incoming_events WHERE status IN ('received','retryable')`),
        events_review: await q(`SELECT COUNT(*) n FROM incoming_events WHERE status = 'review'`),
        operations_review: await q(`SELECT COUNT(*) n FROM sync_operations WHERE status = 'review'`),
        open_conflicts: await q(`SELECT COUNT(*) n FROM conflicts WHERE status = 'open'`),
        open_review_items: await q(`SELECT COUNT(*) n FROM review_items WHERE status = 'open'`),
      };
    },
  };
}
