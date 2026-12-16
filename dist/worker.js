// ../../../../../../../../crm-mailerlite-sync/src/config.js
var VERSION = "1.0.0-beta.18";
function flag(value, fallback = false) {
  if (value === void 0 || value === null || value === "") return fallback;
  return String(value).trim().toLowerCase() === "true";
}
function list(value) {
  if (!value) return [];
  const v = String(value).trim();
  if (v.startsWith("[")) {
    const arr = JSON.parse(v);
    if (!Array.isArray(arr)) throw new Error("Allowlist must be a JSON array");
    return arr.map((x) => String(x).trim()).filter(Boolean);
  }
  return v.split(",").map((s) => s.trim()).filter(Boolean);
}
function json(value, fallback) {
  if (!value) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error("Invalid JSON in configuration value");
  }
}
function loadConfig(env = {}) {
  const dryRun = flag(env.DRY_RUN, true);
  const external = flag(env.ALLOW_EXTERNAL_WRITES);
  const cfg = {
    version: VERSION,
    environment: env.ENVIRONMENT || "staging",
    syncMode: env.SYNC_MODE || "test",
    // 'test' = only allow-listed emails; 'live' = everyone eligible
    dryRun,
    writes: {
      crm: !dryRun && external && flag(env.ALLOW_CRM_WRITES),
      mailerlite: !dryRun && external && flag(env.ALLOW_MAILERLITE_WRITES),
      crmCreate: !dryRun && external && flag(env.ALLOW_CRM_WRITES) && flag(env.ALLOW_CRM_CONTACT_CREATION),
      emailSync: !dryRun && external && flag(env.ALLOW_EMAIL_SYNC)
    },
    // In test mode only these emails (lower-case) are ever processed.
    listActivityTypes: list(env.CRM_LIST_ACTIVITY_TYPES || "userAddToMarketingList,userAddToMarketingListByEmbeddedForm"),
    listActivityRemoveTypes: list(env.CRM_LIST_REMOVE_TYPES || "userRemoveFromMarketingList"),
    consentActivityTypes: list(env.CRM_CONSENT_ACTIVITY_TYPES || "editContactPreferences,AdminEditContactPreferences,adminEditContact,AdminEditContact,editPersonalDetails,editPersonalDetailsExistingUser,contactEditedByCollegue,manualEmailUnsubscribe,manualUnsubscribeFromAllEmails,emailUnsubscribe,emailClientListUnsubscribe,emailMarkAsSpam"),
    testEmails: list(env.TEST_EMAIL_ALLOWLIST).map((e) => e.toLowerCase()),
    // {"<crm marketinglist id>": "<mailerlite group id>"}. Get CRM ids from GET /crm/lists.
    listGroupMap: json(env.LIST_GROUP_MAP, {}),
    // MailerLite group a new ML signup must be in to be created in the CRM. Empty = any group / no group.
    signupGroupIds: list(env.ML_SIGNUP_GROUP_IDS),
    // Unsubscribes: 'review' (default) records them for a person to action.
    // 'mirror' = unsubscribing in one system unsubscribes in the other (CRM suppression list <-> MailerLite).
    unsubscribePolicy: env.UNSUBSCRIBE_POLICY || "review",
    // Names that differ in both systems: 'crm' (default, agreed with the client) = CRM name wins; 'review' = a person decides.
    // CRM 'no emails' vs a newer MailerLite signup: 'crm' (default, agreed 2026-12-09) = CRM always wins and they are unsubscribed;
    // 'newest' = an old CRM 'no emails' only goes to review.
    crmNoEmailRule: env.CRM_NO_EMAIL_RULE || "crm",
    nameConflictRule: env.NAME_CONFLICT_RULE || "crm",
    maxEventsPerRun: Number(env.MAX_EVENTS_PER_RUN || 25)
  };
  if (!["review", "mirror"].includes(cfg.unsubscribePolicy)) {
    throw new Error("UNSUBSCRIBE_POLICY must be review or mirror");
  }
  if (!["test", "live"].includes(cfg.syncMode)) throw new Error("SYNC_MODE must be test or live");
  return cfg;
}
function emailInScope(cfg, email) {
  if (!email) return false;
  if (cfg.syncMode === "live") return true;
  return cfg.testEmails.includes(String(email).trim().toLowerCase());
}

// ../../../../../../../../crm-mailerlite-sync/src/engine/normalise.js
function normEmail(email) {
  if (typeof email !== "string") return null;
  const e = email.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : null;
}
function normName(value) {
  if (value === void 0 || value === null) return "";
  return String(value).replace(/\s+/g, " ").trim();
}
async function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  const buf = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function stableJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  return "{" + Object.keys(value).sort().map((k) => JSON.stringify(k) + ":" + stableJson(value[k])).join(",") + "}";
}
function nowIso() {
  return (/* @__PURE__ */ new Date()).toISOString();
}

// ../../../../../../../../crm-mailerlite-sync/src/persistence/db.js
var FIELDS = ["first_name", "last_name", "email"];
var STALE_CLAIM_MS = 15 * 60 * 1e3;
var OP_ACTION = { create: "create", link: "link" };
async function fieldHash(key, field, value) {
  const v = field === "email" ? normEmail(value) || "" : normName(value);
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", k, enc.encode(JSON.stringify(["crm-mailerlite-name-snapshot-v11", field, v])));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function createStore(db, { hashKey } = {}) {
  if (!db) throw new Error("D1 binding DB is missing");
  if (!hashKey) throw new Error("snapshot hash key missing (SNAPSHOT_HASH_KEY or TEST_ACCESS_TOKEN)");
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
      if (values[f] === void 0) continue;
      const h = await hash(f, values[f]);
      await run(
        `INSERT INTO field_snapshots (mapping_id, field_key, crm_value_hash, mailerlite_value_hash, confirmed_value_hash, updated_at)
                 VALUES (?,?,?,?,?,?)
                 ON CONFLICT(mapping_id, field_key) DO UPDATE SET crm_value_hash = excluded.crm_value_hash,
                   mailerlite_value_hash = excluded.mailerlite_value_hash, confirmed_value_hash = excluded.confirmed_value_hash, updated_at = excluded.updated_at`,
        mappingId,
        f,
        h,
        h,
        h,
        nowIso()
      );
    }
  }
  return {
    hash,
    // --- mappings (contact_mappings + field_snapshots) ---
    mappingByCrm: (id) => mappingWhere("crm_contact_id", id),
    mappingByMl: (id) => mappingWhere("mailerlite_subscriber_id", id),
    async createMapping({ crmId: crmId2, mlId, email, first, last }) {
      const r = await run(`INSERT OR IGNORE INTO contact_mappings (crm_contact_id, mailerlite_subscriber_id, status) VALUES (?,?, 'active')`, String(crmId2), String(mlId));
      if (changes(r) !== 1) return false;
      const row = await one(`SELECT id FROM contact_mappings WHERE crm_contact_id = ?`, String(crmId2));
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
      const status = outcome === "review" ? "review" : "processed";
      await run(
        `UPDATE incoming_events SET status = ?, attempts = attempts + 1, last_error_class = ?, processed_at = ? WHERE id = ?`,
        status,
        reason ? String(reason).slice(0, 100) : null,
        nowIso(),
        id
      );
    },
    async retryEvent(id, errorClass) {
      await run(
        `UPDATE incoming_events SET attempts = attempts + 1, last_error_class = ?, status = CASE WHEN attempts + 1 >= 5 THEN 'review' ELSE 'retryable' END WHERE id = ?`,
        String(errorClass).slice(0, 100),
        id
      );
    },
    // --- write ledger (sync_operations) ---
    // Returns 'claimed' ONLY if this run owns the write now. Otherwise:
    //   'in_progress' another run is doing this write at this moment (webhooks arrive several at a time),
    //   'stale'       a run died mid-write: the write may have landed, so it is moved to review, not repeated,
    //   or the finished status (succeeded / review / retryable).
    async claim(opKey, kind, { target, mappingId = null } = {}) {
      const action = OP_ACTION[kind.split("_").pop()] || (kind.includes("create") ? "create" : "update");
      const r = await run(
        `INSERT OR IGNORE INTO sync_operations (operation_key, mapping_id, target, action, status, attempts) VALUES (?,?,?,?, 'claimed', 1)`,
        opKey,
        mappingId,
        target,
        action
      );
      if (changes(r) === 1) return "claimed";
      const r2 = await run(`UPDATE sync_operations SET status = 'claimed', attempts = attempts + 1, updated_at = ? WHERE operation_key = ? AND status = 'retryable' AND attempts < 5`, nowIso(), opKey);
      if (changes(r2) === 1) return "claimed";
      const cutoff = new Date(Date.now() - STALE_CLAIM_MS).toISOString();
      const r3 = await run(`UPDATE sync_operations SET status = 'review', last_error_class = 'interrupted', updated_at = ? WHERE operation_key = ? AND status = 'claimed' AND updated_at < ?`, nowIso(), opKey, cutoff);
      if (changes(r3) === 1) return "stale";
      const status = (await one(`SELECT status FROM sync_operations WHERE operation_key = ?`, opKey))?.status || "unknown";
      return status === "claimed" ? "in_progress" : status;
    },
    async setOp(opKey, state, errorClass) {
      const status = { done: "succeeded", failed: "retryable", review: "review" }[state];
      await run(
        `UPDATE sync_operations SET status = ?, last_error_class = COALESCE(?, last_error_class), updated_at = ? WHERE operation_key = ?`,
        status,
        errorClass ? String(errorClass).slice(0, 100) : null,
        nowIso(),
        opKey
      );
    },
    // --- review (conflicts for field clashes, review_items for everything else) ---
    async addConflict(mappingId, field, reason) {
      const open = await one(`SELECT id FROM conflicts WHERE mapping_id = ? AND field_key = ? AND status = 'open'`, mappingId, field);
      if (!open) await run(`INSERT INTO conflicts (mapping_id, field_key, reason_code) VALUES (?,?,?)`, mappingId, field, reason);
    },
    async addReview({ reason, mappingId = null, crmId: crmId2 = null, mlId = null, detail = null }) {
      const dedupe = await sha256Hex([reason, mappingId, crmId2, mlId, JSON.stringify(detail)].join("|"));
      await run(
        `INSERT OR IGNORE INTO review_items (reason_code, mapping_id, crm_contact_id, mailerlite_subscriber_id, detail, dedupe_key) VALUES (?,?,?,?,?,?)`,
        reason,
        mappingId,
        crmId2,
        mlId,
        detail ? JSON.stringify(detail) : null,
        dedupe
      );
    },
    async openReviews(limit = 100) {
      return {
        review_items: await all(`SELECT id, reason_code, mapping_id, crm_contact_id, mailerlite_subscriber_id, detail, created_at FROM review_items WHERE status = 'open' ORDER BY id DESC LIMIT ?`, limit),
        conflicts: await all(`SELECT id, mapping_id, field_key, reason_code, detected_at FROM conflicts WHERE status = 'open' ORDER BY id DESC LIMIT ?`, limit)
      };
    },
    setMappingStatus: (id, status) => run(`UPDATE contact_mappings SET status = ?, updated_at = ? WHERE id = ?`, status, nowIso(), Number(id)),
    // Auto-clear items that have sorted themselves out, so staff only see what still needs them.
    resolveReviewsFor: (mappingId, reason) => run(`UPDATE review_items SET status = 'resolved', resolved_at = ? WHERE mapping_id = ? AND reason_code = ? AND status = 'open'`, nowIso(), Number(mappingId), reason),
    resolveConflictsFor: (mappingId) => run(`UPDATE conflicts SET status = 'resolved', resolved_at = ? WHERE mapping_id = ? AND status = 'open'`, nowIso(), Number(mappingId)),
    resolveReview: (id) => run(`UPDATE review_items SET status = 'resolved', resolved_at = ? WHERE id = ?`, nowIso(), Number(id)),
    resolveConflict: (id) => run(`UPDATE conflicts SET status = 'resolved', resolved_at = ? WHERE id = ?`, nowIso(), Number(id)),
    // --- audit (audit_log: no names or emails) ---
    async audit({ action, outcome, crmId: crmId2 = null, mlId = null, dryRun = true, reason = null }) {
      if (crmId2 && !/^[0-9A-Fa-f-]{32,36}$/.test(String(crmId2))) crmId2 = null;
      if (mlId && !/^[0-9]{1,30}$/.test(String(mlId))) mlId = null;
      const entityType = crmId2 ? "crm_contact" : mlId ? "mailerlite_subscriber" : "system";
      const ref = crmId2 && mlId ? `${crmId2}|${mlId}` : crmId2 || mlId || null;
      const out = dryRun && outcome === "done" ? "planned" : outcome;
      await run(
        `INSERT INTO audit_log (action, entity_type, entity_ref, outcome, reason_code) VALUES (?,?,?,?,?)`,
        action,
        entityType,
        ref ? String(ref) : null,
        out,
        reason ? String(reason).slice(0, 200) : dryRun ? "dry_run" : null
      );
    },
    // IDs, types and outcomes only: no names or emails.
    recentEvents: (limit = 10) => all(`SELECT id, source, event_type, source_record_id, status, last_error_class AS result, received_at, processed_at FROM incoming_events ORDER BY id DESC LIMIT ?`, limit),
    recentAudit: (limit = 50) => all(`SELECT * FROM audit_log ORDER BY id DESC LIMIT ?`, limit),
    // --- runs and checkpoints ---
    async startRun(source) {
      const r = await run(`INSERT INTO sync_runs (source) VALUES (?)`, source);
      return r?.meta?.last_row_id ?? null;
    },
    async finishRun(id, s) {
      if (!id) return;
      const status = s.errors === 0 ? "succeeded" : s.done > 0 ? "partial" : "failed";
      await run(
        `UPDATE sync_runs SET status = ?, finished_at = ?, events_seen = ?, operations_succeeded = ?, operations_failed = ? WHERE id = ?`,
        status,
        nowIso(),
        s.inbox + s.crm_polled + s.reconciled,
        s.done,
        s.errors,
        id
      );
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
        open_review_items: await q(`SELECT COUNT(*) n FROM review_items WHERE status = 'open'`)
      };
    }
  };
}

// ../../../../../../../../crm-mailerlite-sync/src/http/fetchJson.js
var ApiError = class extends Error {
  constructor(message, { status = 0, body = null, uncertain = false, provider = "" } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
    this.uncertain = uncertain;
    this.provider = provider;
  }
};
var sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function fetchJson(url, { method = "GET", headers = {}, body, provider = "", timeoutMs = 1e4, maxRetries = 2, fetchImpl = fetch } = {}) {
  const isRead = method === "GET";
  let attempt = 0;
  for (; ; ) {
    attempt += 1;
    let res;
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        res = await fetchImpl(url, { method, headers, body: body === void 0 ? void 0 : JSON.stringify(body), signal: ctrl.signal });
      } finally {
        clearTimeout(t);
      }
    } catch (err) {
      if (err?.budget) throw new ApiError(`${provider} call budget used up`, { provider, status: "budget", uncertain: false });
      if (isRead && attempt <= maxRetries) {
        await sleep(300 * attempt);
        continue;
      }
      throw new ApiError(`${provider} ${method} network error`, { provider, uncertain: !isRead });
    }
    if (res.status === 429 && attempt <= maxRetries) {
      const wait = Math.min(Number(res.headers.get("Retry-After") || 2), 10) * 1e3;
      await sleep(wait);
      continue;
    }
    if (res.status >= 500 && isRead && attempt <= maxRetries) {
      await sleep(300 * attempt);
      continue;
    }
    let data = null;
    const text = await res.text();
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { raw: text.slice(0, 500) };
      }
    }
    if (!res.ok) {
      throw new ApiError(`${provider} ${method} failed with ${res.status}`, {
        status: res.status,
        body: data,
        provider,
        uncertain: !isRead && (res.status >= 500 || res.status === 408)
      });
    }
    return { status: res.status, data, headers: res.headers };
  }
}

// ../../../../../../../../crm-mailerlite-sync/src/connectors/mailerlite.js
var BASE = "https://connect.mailerlite.com/api";
function createMailerLite(env, { fetchImpl = fetch } = {}) {
  const token = String(env.ML_API_KEY || env.MAILERLITE_API_KEY || "").trim();
  const headers = (idemKey) => {
    const h = { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" };
    if (idemKey) h["Idempotency-Key"] = idemKey;
    return h;
  };
  const call = (path, opts = {}) => {
    if (!token) throw new ApiError("ml_key_missing", { provider: "mailerlite" });
    return fetchJson(BASE + path, { ...opts, headers: headers(opts.idempotencyKey), provider: "mailerlite", fetchImpl });
  };
  return {
    name: "mailerlite",
    async getSubscriber(idOrEmail) {
      try {
        const r = await call(`/subscribers/${encodeURIComponent(idOrEmail)}`);
        return toSubscriber(r.data?.data);
      } catch (e) {
        if (e.status === 404) return null;
        throw e;
      }
    },
    // Creates a subscriber or updates an existing one by email. Never resubscribes.
    async upsertSubscriber({ email, firstName, lastName, groupIds = [] }, idempotencyKey) {
      const body = { email, fields: { name: firstName ?? "", last_name: lastName ?? "" } };
      if (groupIds.length) body.groups = groupIds.map(String);
      const r = await call("/subscribers", { method: "POST", body, idempotencyKey });
      return { created: r.status === 201, subscriber: toSubscriber(r.data?.data) };
    },
    async updateNames(id, { firstName, lastName }, idempotencyKey) {
      const r = await call(`/subscribers/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: { fields: { name: firstName ?? "", last_name: lastName ?? "" } },
        idempotencyKey
      });
      return toSubscriber(r.data?.data);
    },
    async updateEmail(id, newEmail, idempotencyKey) {
      const r = await call(`/subscribers/${encodeURIComponent(id)}`, { method: "PUT", body: { email: newEmail }, idempotencyKey });
      return toSubscriber(r.data?.data);
    },
    // Mark unsubscribed. Only used when UNSUBSCRIBE_POLICY=mirror.
    async unsubscribe(id, idempotencyKey) {
      const r = await call(`/subscribers/${encodeURIComponent(id)}`, { method: "PUT", body: { status: "unsubscribed" }, idempotencyKey });
      return toSubscriber(r.data?.data);
    },
    async assignGroup(subscriberId, groupId, idempotencyKey) {
      await call(`/subscribers/${encodeURIComponent(subscriberId)}/groups/${encodeURIComponent(groupId)}`, { method: "POST", idempotencyKey });
      return true;
    },
    // Take a subscriber out of one group (they stay subscribed to everything else). 204 on success.
    async unassignGroup(subscriberId, groupId) {
      await call(`/subscribers/${encodeURIComponent(subscriberId)}/groups/${encodeURIComponent(groupId)}`, { method: "DELETE" });
      return true;
    },
    async listGroups() {
      const r = await call("/groups?limit=1000");
      return (r.data?.data || []).map((g) => ({ id: String(g.id), name: g.name }));
    }
  };
}
function toSubscriber(raw) {
  if (!raw) return null;
  return {
    id: String(raw.id),
    email: raw.email ? String(raw.email).toLowerCase() : null,
    status: raw.status || null,
    firstName: raw.fields?.name ?? "",
    lastName: raw.fields?.last_name ?? "",
    groupIds: Array.isArray(raw.groups) ? raw.groups.map((g) => String(g.id)) : null,
    subscribedAt: raw.subscribed_at || null,
    updatedAt: raw.updated_at || null
  };
}
async function verifyMailerLiteSignature(rawBody, signature, secret) {
  if (!secret || !signature) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody)));
  const expected = [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
  const given = String(signature).trim().toLowerCase();
  if (given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}
function parseMailerLiteWebhook(payload) {
  const items = Array.isArray(payload?.events) ? payload.events : [payload];
  const out = [];
  for (const it of items) {
    if (!it || typeof it !== "object") continue;
    const type = it.type || it.event;
    const sub = it.subscriber || (it.email ? it : null);
    if (!type || !sub) continue;
    out.push({ type, subscriber: toSubscriber(sub), group: it.group ? { id: String(it.group.id), name: it.group.name } : null });
  }
  return out;
}

// ../../../../../../../../crm-mailerlite-sync/src/connectors/crm.js
var CRM_GENERATED = ["first_name", "last_name", "datemodified", "lastupdated_by", "display_name"];
var UUIDISH = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-?[0-9a-f]{12}$/i;
function crmId(v) {
  const t = v == null ? "" : String(v).trim();
  return UUIDISH.test(t) ? t : null;
}
function toContact(raw) {
  if (!raw || typeof raw !== "object" || !raw.id) return null;
  return {
    id: String(raw.id),
    email: raw.primary_email_address ? String(raw.primary_email_address).trim().toLowerCase() : null,
    firstName: raw.first_name ?? "",
    lastName: raw.last_name ?? "",
    // false if the contact has said no to email or is on the suppression list; otherwise unknown.
    marketingConsent: raw.contact_allow_email === false || raw.in_suppression_list === true ? false : null,
    suppressed: raw.in_suppression_list === true,
    raw
  };
}
function crmBase(env) {
  const base = String(env.RM_STAGING_BASE || env.CRM_API_BASE_URL || "").trim().replace(/\/+$/, "");
  if (!/^https:\/\/[^/]+\/api\/data\/v1$/.test(base)) throw new ApiError("crm_base_invalid", { provider: "crm" });
  return base;
}
function createCrm(env, { fetchImpl = fetch } = {}) {
  const key = String(env.RM_STAGING_KEY || env.CRM_API_KEY || "").trim();
  const flag2 = (n) => String(env[n] || "").trim().toLowerCase() === "true";
  const call = (path, opts = {}) => {
    if (!key) throw new ApiError("crm_key_missing", { provider: "crm" });
    return fetchJson(crmBase(env) + path, {
      ...opts,
      provider: "crm",
      fetchImpl,
      headers: { Authorization: `Basic ${btoa(key + ":")}`, Accept: "application/json", "Content-Type": "application/json" }
    });
  };
  const getRaw = async (id) => {
    try {
      return (await call(`/entity/contact/${encodeURIComponent(id)}/`)).data;
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  };
  const api = {
    name: "crm",
    supports: { polling: flag2("CRM_POLL_ENABLED") },
    async getContact(id) {
      return toContact(await getRaw(id));
    },
    async findByEmail(email) {
      const e = String(email || "").trim().toLowerCase();
      if (!e) return [];
      const r = await call(`/entity/contact/?filter.primary_email_address=${encodeURIComponent(e)}`);
      if (!Array.isArray(r.data)) throw new ApiError("crm_unexpected_search_response", { provider: "crm" });
      return r.data.map(toContact).filter((c) => c && c.email === e);
    },
    // Updates ONLY first_name and last_name, then reads back and lists any other field that changed.
    async updateNames(id, { firstName, lastName }) {
      const before = await getRaw(id);
      if (!before) throw new ApiError("crm_contact_missing", { provider: "crm", status: 404 });
      await call(`/entity/contact/${encodeURIComponent(id)}/`, { method: "PUT", body: { first_name: firstName, last_name: lastName } });
      const after = await getRaw(id);
      return { after: toContact(after), unexpectedChanged: changedFields(strip(before), strip(after)) };
    },
    // Documented batch insert. Body shape (array of records) follows the extension's docs; the response
    // may be the record(s) or empty depending on CRM settings, so we fall back to an email search.
    async createContact({ email, firstName, lastName }) {
      const r = await call("/entity/contact/", { method: "POST", body: [{ first_name: firstName, last_name: lastName, primary_email_address: email }] });
      const rec = Array.isArray(r.data) ? r.data[0] : r.data;
      const id = typeof rec === "string" ? rec : rec?.id;
      try {
        if (id) return await api.getContact(id);
        const found = await api.findByEmail(email);
        if (found.length === 1) return found[0];
      } catch (e) {
        throw new ApiError("crm_create_readback_failed", { provider: "crm", status: e.status, uncertain: true });
      }
      throw new ApiError("crm_create_result_unknown", { provider: "crm", uncertain: true });
    },
    async listMarketingLists() {
      const r = await call("/entity/marketinglist/?fields=id,label&pageSize=100");
      return (Array.isArray(r.data) ? r.data : []).map((l) => ({ id: String(l.id), label: l.label }));
    },
    // Signups to one CRM email list since a time. Oldest first is not guaranteed, so callers dedupe by id.
    async listSignupSubmissions(listId, sinceIso, limit, page = 1) {
      const qs = `filter.crm_marketing_list=${encodeURIComponent(listId)}&filter.datecreated.min=${encodeURIComponent(sinceIso)}&pageSize=${Number(limit) || 25}&page=${Number(page) || 1}`;
      const r = await call(`/entity/crm_email_signup_form_submission/?${qs}`);
      if (!Array.isArray(r.data)) throw new ApiError("crm_unexpected_list_response", { provider: "crm" });
      return r.data.map((x) => ({
        id: String(x.id),
        listId: x.crm_marketing_list ? String(x.crm_marketing_list) : String(listId),
        contactId: crmId(x.crm_contact),
        email: x.email_address ? String(x.email_address).trim().toLowerCase() : null,
        firstName: x.first_name ?? "",
        lastName: x.last_name ?? "",
        verified: x.verified === true,
        spam: x.marked_as_spam === true,
        createdAt: x.datecreated ?? null
      }));
    },
    async listSuppressionsSince(sinceIso, limit, page = 1) {
      const r = await call(`/entity/crm_email_suppression/?filter.datecreated.min=${encodeURIComponent(sinceIso)}&pageSize=${Number(limit) || 25}&page=${Number(page) || 1}`);
      if (!Array.isArray(r.data)) throw new ApiError("crm_unexpected_list_response", { provider: "crm" });
      return r.data.map((x) => ({ id: String(x.id), email: x.email_address ? String(x.email_address).trim().toLowerCase() : null, type: x.type, contactId: crmId(x.crm_contact), createdAt: x.datecreated ?? null }));
    },
    // Read-only: recent Activity records of one type (used to find how list ticks are recorded).
    async listActivity(type, sinceIso, limit = 100) {
      const t = type ? `filter.type=${encodeURIComponent(type)}&` : "";
      const r = await call(`/entity/activity/?${t}filter.activity_date.min=${encodeURIComponent(sinceIso)}&pageSize=${Number(limit) || 100}`);
      if (!Array.isArray(r.data)) throw new ApiError("crm_unexpected_list_response", { provider: "crm" });
      return r.data;
    },
    // List ticks made by people themselves (member zone profile, embedded forms). The Activity log stores
    // the list id in `reference` and the contact id in `participants_list`. Read-only.
    async listListActivity(type, sinceIso, limit, page = 1) {
      const fields = "id,type,reference,participants_list,activity_date";
      const r = await call(`/entity/activity/?filter.type=${encodeURIComponent(type)}&filter.activity_date.min=${encodeURIComponent(sinceIso)}&fields=${fields}&pageSize=${Number(limit) || 50}&page=${Number(page) || 1}`);
      if (!Array.isArray(r.data)) throw new ApiError("crm_unexpected_list_response", { provider: "crm" });
      const uuid = /^[0-9a-f-]{32,36}$/i;
      const out = [];
      for (const x of r.data) {
        const people = String(x.participants_list || "").split(",").map((v) => v.trim()).filter((v) => uuid.test(v));
        const base = { id: String(x.id), type: x.type, listId: x.reference ? String(x.reference) : null, createdAt: x.activity_date ?? null };
        if (!people.length) out.push({ ...base, contactId: null });
        for (const cid of people) out.push({ ...base, id: people.length > 1 ? `${base.id}:${cid}` : base.id, contactId: cid });
      }
      return out;
    },
    // Put an email on the CRM suppression list ("no emails"), type optout.
    async addSuppression(email, contactId) {
      const rec = { email_address: email, type: "optout" };
      if (contactId) rec.crm_contact = contactId;
      await call("/entity/crm_email_suppression/", { method: "POST", body: [rec] });
      return true;
    }
  };
  return api;
}
function strip(raw) {
  const copy = structuredClone(raw || {});
  for (const k of CRM_GENERATED) delete copy[k];
  return copy;
}
function changedFields(a, b) {
  const keys = /* @__PURE__ */ new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
}

// ../../../../../../../../crm-mailerlite-sync/src/engine/decide.js
var BLOCKED_ML = /* @__PURE__ */ new Set(["unsubscribed", "bounced", "junk"]);
function decideMlSignup({ sub, mapping, crmMatches, cfg }) {
  const email = normEmail(sub?.email);
  if (!email) return { action: "skip", reason: "invalid_email" };
  if (!emailInScope(cfg, email)) return { action: "skip", reason: "out_of_scope" };
  if (mapping) return { action: "already_linked", crmId: mapping.crm_id };
  if (sub.status !== "active") return { action: "skip", reason: `subscriber_${sub.status || "unknown"}` };
  if (cfg.signupGroupIds.length) {
    if (!Array.isArray(sub.groupIds)) return { action: "needs_groups" };
    if (!sub.groupIds.some((g) => cfg.signupGroupIds.includes(g))) return { action: "skip", reason: "not_in_signup_group" };
  }
  const matches = (crmMatches || []).filter((c) => normEmail(c.email) === email);
  if (matches.length > 1) return { action: "review", reason: "multiple_crm_matches", crmIds: matches.map((c) => c.id) };
  if (matches.length === 1) return { action: "link_existing", crmId: matches[0].id };
  const firstName = normName(sub.firstName);
  const lastName = normName(sub.lastName);
  if (!firstName || !lastName) return { action: "review", reason: "ml_signup_missing_name" };
  return { action: "create_crm_contact", email, firstName, lastName };
}
function decideCrmSignup({ contact, listIds, mlSub, cfg }) {
  const email = normEmail(contact?.email);
  if (!email) return { action: "skip", reason: "invalid_email" };
  if (!emailInScope(cfg, email)) return { action: "skip", reason: "out_of_scope" };
  if (contact.marketingConsent !== true) {
    return { action: "skip", reason: contact.marketingConsent === false ? "no_marketing_consent" : "consent_unknown" };
  }
  const groupIds = [...new Set((listIds || []).map((l) => cfg.listGroupMap[String(l)]).filter(Boolean).map(String))];
  if (!groupIds.length) return { action: "skip", reason: "no_mapped_list" };
  if (mlSub && BLOCKED_ML.has(mlSub.status)) return { action: "review", reason: `mailerlite_${mlSub.status}`, mlId: mlSub.id };
  if (!mlSub) return { action: "create_ml_subscriber", email, firstName: normName(contact.firstName), lastName: normName(contact.lastName), groupIds };
  const missing = Array.isArray(mlSub.groupIds) ? groupIds.filter((g) => !mlSub.groupIds.includes(g)) : groupIds;
  return missing.length ? { action: "assign_groups", mlId: mlSub.id, groupIds: missing } : { action: "link_only", mlId: mlSub.id };
}
function compareField(base, crmVal, mlVal, norm = normName) {
  const b = norm(base), c = norm(crmVal), m = norm(mlVal);
  if (c === m) return c === b ? { change: "none" } : { change: "rebase", value: c };
  if (c !== b && m === b) return { change: "to_ml", value: c };
  if (m !== b && c === b) return { change: "to_crm", value: m };
  return { change: "conflict", crm: c, ml: m, base: b };
}
function decideNameSync({ mapping, crm, ml, crmWins = false }) {
  let first = compareField(mapping.base_first, crm.firstName, ml.firstName);
  let last = compareField(mapping.base_last, crm.lastName, ml.lastName);
  if (crmWins) {
    if (first.change === "conflict" && normName(crm.firstName)) first = { change: "to_ml", value: normName(crm.firstName) };
    if (last.change === "conflict" && normName(crm.lastName)) last = { change: "to_ml", value: normName(crm.lastName) };
  }
  const conflicts = [];
  if (first.change === "conflict") conflicts.push({ field: "first_name", ...first });
  if (last.change === "conflict") conflicts.push({ field: "last_name", ...last });
  if (conflicts.length) return { action: "conflict", conflicts };
  const toMl = first.change === "to_ml" || last.change === "to_ml";
  const toCrm = first.change === "to_crm" || last.change === "to_crm";
  const target = {
    firstName: "value" in first ? first.value : normName(crm.firstName),
    lastName: "value" in last ? last.value : normName(crm.lastName)
  };
  if (toMl && toCrm) return { action: "update_both", ...target };
  if (toMl) return { action: "update_ml", ...target };
  if (toCrm) return { action: "update_crm", ...target };
  if (first.change === "rebase" || last.change === "rebase") return { action: "rebase", ...target };
  return { action: "none" };
}
function decideEmailSync({ mapping, crm, ml, cfg, mlOwnerOfNewEmail }) {
  const r = compareField(mapping.base_email, crm.email, ml.email, (v) => normEmail(v) || "");
  if (r.change === "none") return { action: "none" };
  if (r.change === "rebase") return { action: "rebase", email: r.value };
  if (r.change === "conflict") return { action: "review", reason: "email_conflict" };
  if (r.change === "to_crm") return { action: "review", reason: "email_changed_in_mailerlite" };
  if (!emailInScope(cfg, r.value) || !emailInScope(cfg, ml.email)) return { action: "skip", reason: "out_of_scope" };
  if (mlOwnerOfNewEmail && mlOwnerOfNewEmail.id !== ml.id) return { action: "review", reason: "new_email_already_in_mailerlite" };
  if (BLOCKED_ML.has(ml.status)) return { action: "review", reason: `mailerlite_${ml.status}` };
  return { action: "update_ml_email", email: r.value };
}
function decideConsent({ source, crm, ml, cfg, event }) {
  const mirror = cfg.unsubscribePolicy === "mirror";
  if (source === "mailerlite") {
    const optedOut = ml && (ml.status === "unsubscribed" || event === "subscriber.spam_reported");
    if (!optedOut) return ml && BLOCKED_ML.has(ml.status) ? { action: "review", reason: `mailerlite_${ml.status}` } : { action: "none" };
    if (!crm) return { action: "none", reason: "no_crm_contact" };
    if (crm.suppressed) return { action: "none", reason: "already_suppressed" };
    return mirror ? { action: "suppress_crm", crmId: crm.id } : { action: "review", reason: "mailerlite_unsubscribed" };
  }
  if (source === "crm" && crm?.marketingConsent === false && ml && !BLOCKED_ML.has(ml.status)) {
    return mirror ? { action: "unsubscribe_ml", mlId: ml.id } : { action: "review", reason: "crm_consent_withdrawn" };
  }
  return { action: "none" };
}

// ../../../../../../../../crm-mailerlite-sync/src/engine/executor.js
async function guardedWrite(ctx, { kind, gate, keyParts, ids = {}, mappingId = null, perform, recover, verify }) {
  const { cfg, store } = ctx;
  const target = gate.startsWith("crm") ? "crm" : "mailerlite";
  const allowed = cfg.writes[gate] === true;
  if (!allowed) {
    await store.audit({ action: kind, outcome: "planned", ...ids, dryRun: true, reason: cfg.dryRun ? "dry_run" : `gate_${gate}_off` });
    ctx.report?.push({ kind, outcome: "planned", ...ids });
    return { performed: false, planned: true };
  }
  const opKey = await sha256Hex(kind + "|" + stableJson(keyParts));
  const claim = await store.claim(opKey, kind, { target, mappingId });
  if (claim !== "claimed") {
    if (claim === "stale") await store.addReview({ reason: "uncertain_write", mappingId, crmId: ids.crmId ?? null, mlId: ids.mlId ?? null, detail: { kind } });
    await store.audit({ action: kind, outcome: `skipped_${claim}`, ...ids, dryRun: false });
    ctx.report?.push({ kind, outcome: `duplicate_${claim}`, ...ids });
    return { performed: false, duplicate: claim };
  }
  let result;
  try {
    result = await perform(opKey);
  } catch (err) {
    if (err?.uncertain && recover) {
      try {
        result = await recover();
      } catch {
        result = null;
      }
      if (result) await store.audit({ action: kind, outcome: "recovered", ...ids, dryRun: false, reason: errClass(err) });
    }
    if (result) {
    } else if (err?.uncertain) {
      await store.setOp(opKey, "review", "uncertain");
      await store.addReview({ reason: "uncertain_write", mappingId, crmId: ids.crmId ?? null, mlId: ids.mlId ?? null, detail: { kind } });
      await store.audit({ action: kind, outcome: "uncertain", ...ids, dryRun: false, reason: errClass(err) });
      ctx.report?.push({ kind, outcome: "uncertain", ...ids });
      return { performed: false, uncertain: true };
    } else {
      await store.setOp(opKey, "failed", errClass(err));
      await store.audit({ action: kind, outcome: "failed", ...ids, dryRun: false, reason: errClass(err) });
      ctx.report?.push({ kind, outcome: "failed", ...ids });
      throw err;
    }
  }
  let verified = true;
  if (verify) {
    try {
      verified = await verify(result);
    } catch {
      verified = false;
    }
  }
  if (!verified) {
    await store.setOp(opKey, "review", "readback_mismatch");
    await store.addReview({ reason: "verification_failed", mappingId, crmId: ids.crmId ?? null, mlId: ids.mlId ?? null, detail: { kind } });
    await store.audit({ action: kind, outcome: "unverified", ...ids, dryRun: false });
    ctx.report?.push({ kind, outcome: "unverified", ...ids });
    return { performed: true, verified: false, result };
  }
  await store.setOp(opKey, "done");
  await store.audit({ action: kind, outcome: "done", ...ids, dryRun: false });
  ctx.report?.push({ kind, outcome: "done", ...ids });
  return { performed: true, verified: true, result };
}
function errClass(err) {
  return `${err?.provider || "error"}_${err?.status || (err?.uncertain ? "uncertain" : "exception")}`;
}

// ../../../../../../../../crm-mailerlite-sync/src/engine/sync.js
var sameNames = (a, b) => normName(a.firstName) === normName(b.firstName) && normName(a.lastName) === normName(b.lastName);
async function handleMlEvent(ctx, { type, subscriber }) {
  const { store, ml, crm } = ctx;
  if (!subscriber?.id) return { outcome: "skipped", reason: "no_subscriber" };
  if (subscriber.email && !emailInScope(ctx.cfg, subscriber.email)) return { outcome: "skipped", reason: "out_of_scope" };
  const sub = await ml.getSubscriber(subscriber.id);
  if (!sub) return { outcome: "skipped", reason: "subscriber_not_found" };
  if (!emailInScope(ctx.cfg, sub.email)) return { outcome: "skipped", reason: "out_of_scope" };
  const mapping = await store.mappingByMl(sub.id);
  if (type === "subscriber.unsubscribed" || type === "subscriber.bounced" || type === "subscriber.spam_reported") {
    return mlOptOut(ctx, sub, mapping, type);
  }
  if (mapping) return reconcilePair(ctx, mapping, { ml: sub });
  if (type === "subscriber.deleted") return { outcome: "skipped", reason: "deleted_unmapped" };
  const crmMatches = await crm.findByEmail(sub.email);
  let d = decideMlSignup({ sub, mapping: null, crmMatches, cfg: ctx.cfg });
  if (d.action === "needs_groups") {
    d = decideMlSignup({ sub: { ...sub, groupIds: sub.groupIds || [] }, mapping: null, crmMatches, cfg: ctx.cfg });
  }
  switch (d.action) {
    case "skip":
      await store.audit({ action: "ml_signup", outcome: `skip_${d.reason}`, mlId: sub.id, dryRun: ctx.cfg.dryRun });
      return { outcome: "skipped", reason: d.reason };
    case "review":
      await store.addReview({ reason: d.reason, mlId: sub.id });
      return { outcome: "review", reason: d.reason };
    case "link_existing": {
      const contact = await crm.getContact(d.crmId);
      if (!ctx.cfg.dryRun) {
        const agree = contact && sameNames(contact, sub);
        await store.createMapping({ crmId: d.crmId, mlId: sub.id, email: normEmail(sub.email), first: agree ? normName(contact.firstName) : void 0, last: agree ? normName(contact.lastName) : void 0 });
      }
      await store.audit({ action: "link_existing", outcome: ctx.cfg.dryRun ? "planned" : "done", crmId: d.crmId, mlId: sub.id, dryRun: ctx.cfg.dryRun });
      return { outcome: "linked", crmId: d.crmId };
    }
    case "create_crm_contact": {
      const w = await guardedWrite(ctx, {
        kind: "crm_create_contact",
        gate: "crmCreate",
        keyParts: { email: d.email },
        ids: { mlId: sub.id },
        perform: () => crm.createContact({ email: d.email, firstName: d.firstName, lastName: d.lastName }),
        // After a 500/timeout: link the contact if the CRM did create it. None or several = a person decides.
        recover: async () => {
          const found = await crm.findByEmail(d.email);
          return found.length === 1 ? found[0] : null;
        },
        verify: async (created) => {
          if (!created?.id) return false;
          const back = await crm.getContact(created.id);
          return !!back && normEmail(back.email) === d.email && sameNames(back, d);
        }
      });
      if (w.performed && w.verified) {
        await store.createMapping({ crmId: w.result.id, mlId: sub.id, email: d.email, first: d.firstName, last: d.lastName });
        return { outcome: "created", crmId: w.result.id };
      }
      return { outcome: w.planned ? "planned" : "not_created" };
    }
    default:
      return { outcome: "skipped", reason: d.action };
  }
}
async function mlOptOut(ctx, sub, mapping, event) {
  const { store, crm, cfg } = ctx;
  let contact = mapping ? await crm.getContact(mapping.crm_id) : null;
  if (!contact) {
    const matches = await crm.findByEmail(sub.email);
    if (matches.length > 1) {
      await store.addReview({ reason: "unsubscribe_multiple_crm_matches", mlId: sub.id, detail: { event } });
      return { outcome: "review", reason: "multiple_crm_matches" };
    }
    contact = matches[0] || null;
  }
  const d = decideConsent({ source: "mailerlite", ml: sub, crm: contact, cfg, event });
  const ids = { crmId: contact?.id ?? null, mlId: sub.id };
  if (d.action === "review") {
    await store.addReview({ reason: d.reason, mappingId: mapping?.id ?? null, ...ids, detail: { event } });
    await store.audit({ action: "consent_change", outcome: "review", ...ids, dryRun: cfg.dryRun, reason: d.reason });
    return { outcome: "review", reason: d.reason };
  }
  if (d.action === "suppress_crm") {
    const w = await guardedWrite(ctx, {
      kind: "crm_add_suppression",
      gate: "crm",
      keyParts: { crmId: contact.id, mlId: sub.id },
      ids,
      mappingId: mapping?.id ?? null,
      perform: () => crm.addSuppression(normEmail(contact.email), contact.id),
      verify: async () => (await crm.getContact(contact.id))?.suppressed === true
    });
    return { outcome: w.planned ? "planned" : w.performed ? "suppressed" : "not_suppressed" };
  }
  await store.audit({ action: "consent_change", outcome: `skip_${d.reason || "none"}`, ...ids, dryRun: cfg.dryRun });
  return { outcome: "skipped", reason: d.reason || "none" };
}
async function handleCrmListActivity(ctx, a) {
  const { store, crm, cfg } = ctx;
  const listKey = a.listId && Object.keys(cfg.listGroupMap).find((k) => k.toLowerCase() === String(a.listId).toLowerCase());
  if (!listKey) return { outcome: "skipped", reason: "no_mapped_list" };
  if (!a.contactId) return { outcome: "skipped", reason: "no_contact" };
  const contact = await crm.getContact(a.contactId);
  if (!contact) return { outcome: "skipped", reason: "contact_not_found" };
  if (!emailInScope(cfg, normEmail(contact.email))) return { outcome: "skipped", reason: "out_of_scope" };
  if (cfg.listActivityRemoveTypes.includes(a.type)) {
    const groupId = String(cfg.listGroupMap[listKey]);
    const mlSub = await ctx.ml.getSubscriber(normEmail(contact.email));
    if (!mlSub) return { outcome: "skipped", reason: "not_in_mailerlite" };
    if (!(mlSub.groupIds || []).map(String).includes(groupId)) return { outcome: "skipped", reason: "not_in_group" };
    const w = await guardedWrite(ctx, {
      kind: "ml_unassign_group",
      gate: "mailerlite",
      keyParts: { mlId: mlSub.id, g: groupId, a: a.id },
      ids: { crmId: contact.id, mlId: mlSub.id },
      perform: () => ctx.ml.unassignGroup(mlSub.id, groupId),
      verify: async () => !((await ctx.ml.getSubscriber(mlSub.id))?.groupIds || []).map(String).includes(groupId)
    });
    return { outcome: w.planned ? "planned" : w.performed ? "removed_from_group" : "not_removed" };
  }
  return handleCrmSignup(ctx, { id: a.id, listId: listKey, contactId: contact.id, email: contact.email, firstName: contact.firstName, lastName: contact.lastName, verified: true, spam: false });
}
var EMAIL_PREF_TYPES = /* @__PURE__ */ new Set(["editContactPreferences", "AdminEditContactPreferences", "manualEmailUnsubscribe", "manualUnsubscribeFromAllEmails", "emailUnsubscribe", "emailClientListUnsubscribe", "emailMarkAsSpam"]);
async function handleCrmConsentActivity(ctx, a) {
  const { store, ml, crm, cfg } = ctx;
  if (!a.contactId) return { outcome: "skipped", reason: "no_contact" };
  const contact = await crm.getContact(a.contactId);
  if (!contact) return { outcome: "skipped", reason: "contact_not_found" };
  const email = normEmail(contact.email);
  const mapping = await store.mappingByCrm(contact.id);
  if (mapping && mapping.status === "active") {
    const mlNow = await ml.getSubscriber(mapping.ml_id);
    if (mlNow && (emailInScope(cfg, email) || emailInScope(cfg, mlNow.email))) {
      await reconcilePair(ctx, mapping, { crm: contact, ml: mlNow, crmChanged: EMAIL_PREF_TYPES.has(a.type) });
      return { outcome: "reconciled" };
    }
  }
  if (!email || !emailInScope(cfg, email)) return { outcome: "skipped", reason: "out_of_scope" };
  if (contact.marketingConsent !== false) return { outcome: "skipped", reason: "still_allows_email" };
  const mlSub = await ml.getSubscriber(email);
  if (!mlSub) return { outcome: "skipped", reason: "not_in_mailerlite" };
  const d = decideConsent({ source: "crm", crm: contact, ml: mlSub, cfg });
  const ids = { crmId: contact.id, mlId: mlSub.id };
  if (d.action === "review") {
    await store.addReview({ reason: d.reason, ...ids });
    return { outcome: "review", reason: d.reason };
  }
  if (d.action !== "unsubscribe_ml") return { outcome: "skipped", reason: "already_unsubscribed" };
  const w = await guardedWrite(ctx, {
    kind: "ml_unsubscribe",
    gate: "mailerlite",
    keyParts: { mlId: mlSub.id, at: mlSub.updatedAt || mlSub.subscribedAt || null },
    ids,
    perform: (key) => ml.unsubscribe(mlSub.id, key),
    verify: async () => (await ml.getSubscriber(mlSub.id))?.status === "unsubscribed"
  });
  return { outcome: w.planned ? "planned" : w.performed ? "unsubscribed" : "not_unsubscribed" };
}
async function handleCrmSignup(ctx, s) {
  const { store, ml, crm, cfg } = ctx;
  const email = normEmail(s.email);
  if (!email) return { outcome: "skipped", reason: "invalid_email" };
  if (!emailInScope(cfg, email)) return { outcome: "skipped", reason: "out_of_scope" };
  if (s.spam) return { outcome: "skipped", reason: "marked_as_spam" };
  if (!s.verified) return { outcome: "skipped", reason: "not_verified" };
  let contact = s.contactId ? await crm.getContact(s.contactId) : null;
  if (!contact && !s.contactId) {
    const found = await crm.findByEmail(email);
    if (found.length === 1) contact = found[0];
  }
  const signupContact = {
    id: contact?.id ?? s.contactId,
    email,
    firstName: contact?.firstName ?? s.firstName,
    lastName: contact?.lastName ?? s.lastName,
    marketingConsent: contact?.marketingConsent === false ? false : true
  };
  const mlSub = await ml.getSubscriber(email);
  const d = decideCrmSignup({ contact: signupContact, listIds: [s.listId], mlSub, cfg });
  const ids = { crmId: signupContact.id ?? null, mlId: mlSub?.id ?? null };
  const canMap = !!signupContact.id;
  switch (d.action) {
    case "skip":
      await store.audit({ action: "crm_signup", outcome: `skip_${d.reason}`, ...ids, dryRun: cfg.dryRun });
      return { outcome: "skipped", reason: d.reason };
    case "review":
      await store.addReview({ reason: d.reason, ...ids, detail: { list: s.listId } });
      return { outcome: "review", reason: d.reason };
    case "create_ml_subscriber": {
      const w = await guardedWrite(ctx, {
        kind: "ml_create_subscriber",
        gate: "mailerlite",
        keyParts: { email: await sha256Hex(email), groups: d.groupIds },
        ids,
        perform: (key) => ml.upsertSubscriber({ email, firstName: d.firstName, lastName: d.lastName, groupIds: d.groupIds }, key),
        verify: async (r) => {
          const back = await ml.getSubscriber(r.subscriber?.id || email);
          return !!back && back.email === email && d.groupIds.every((g) => (back.groupIds || []).includes(g));
        }
      });
      if (w.performed && w.verified && canMap && !await store.mappingByCrm(signupContact.id)) {
        await store.createMapping({ crmId: signupContact.id, mlId: w.result.subscriber.id, email, first: d.firstName, last: d.lastName });
      }
      return { outcome: w.planned ? "planned" : w.performed ? "created" : "not_created" };
    }
    case "assign_groups":
    case "link_only": {
      for (const g of d.groupIds || []) {
        await guardedWrite(ctx, {
          kind: "ml_assign_group",
          gate: "mailerlite",
          keyParts: { mlId: d.mlId, g },
          ids,
          perform: (key) => ml.assignGroup(d.mlId, g, key),
          verify: async () => ((await ml.getSubscriber(d.mlId))?.groupIds || []).includes(g)
        });
      }
      if (!cfg.dryRun && canMap && !await store.mappingByCrm(signupContact.id) && !await store.mappingByMl(d.mlId)) {
        const agree = sameNames(signupContact, mlSub);
        await store.createMapping({ crmId: signupContact.id, mlId: d.mlId, email, first: agree ? normName(signupContact.firstName) : void 0, last: agree ? normName(signupContact.lastName) : void 0 });
      }
      return { outcome: d.action === "link_only" ? "already_in_group" : "grouped", mlId: d.mlId };
    }
    default:
      return { outcome: "skipped", reason: d.action };
  }
}
async function handleCrmSuppression(ctx, sup) {
  const { store, ml, cfg } = ctx;
  const email = normEmail(sup.email);
  if (!email || !emailInScope(cfg, email)) return { outcome: "skipped", reason: "out_of_scope" };
  if (!["optout", "manual", "spamcomplaint"].includes(sup.type)) return { outcome: "skipped", reason: `type_${sup.type}` };
  const mlSub = await ml.getSubscriber(email);
  if (!mlSub) return { outcome: "skipped", reason: "not_in_mailerlite" };
  const d = decideConsent({ source: "crm", crm: { id: sup.contactId, marketingConsent: false }, ml: mlSub, cfg });
  const ids = { crmId: sup.contactId, mlId: mlSub.id };
  if (d.action === "review") {
    await store.addReview({ reason: d.reason, ...ids });
    return { outcome: "review", reason: d.reason };
  }
  if (d.action === "unsubscribe_ml") {
    const w = await guardedWrite(ctx, {
      kind: "ml_unsubscribe",
      gate: "mailerlite",
      keyParts: { mlId: mlSub.id, at: mlSub.updatedAt || mlSub.subscribedAt || null },
      ids,
      perform: (key) => ml.unsubscribe(mlSub.id, key),
      verify: async () => (await ml.getSubscriber(mlSub.id))?.status === "unsubscribed"
    });
    return { outcome: w.planned ? "planned" : w.performed ? "unsubscribed" : "not_unsubscribed" };
  }
  return { outcome: "skipped", reason: "already_unsubscribed" };
}
var UNKNOWN = "\0unknown-base";
async function resolveBase(store, field, hash, crmVal, mlVal) {
  if (!hash) return UNKNOWN;
  if (await store.hash(field, crmVal) === hash) return crmVal;
  if (await store.hash(field, mlVal) === hash) return mlVal;
  return UNKNOWN;
}
async function reconcilePair(ctx, mapping, prefetched = {}) {
  const { store, ml, crm, cfg } = ctx;
  if (mapping.status && mapping.status !== "active") return { outcome: "skipped", reason: `mapping_${mapping.status}` };
  const crmC = prefetched.crm || await crm.getContact(mapping.crm_id);
  const mlS = prefetched.ml || await ml.getSubscriber(mapping.ml_id);
  if (!crmC || !mlS) {
    await store.addReview({ reason: !crmC ? "crm_contact_missing" : "ml_subscriber_missing", mappingId: mapping.id, crmId: mapping.crm_id, mlId: mapping.ml_id });
    if (!cfg.dryRun) await store.setMappingStatus(mapping.id, "review");
    return { outcome: "review", reason: "missing_record" };
  }
  if (!emailInScope(cfg, crmC.email) && !emailInScope(cfg, mlS.email)) return { outcome: "skipped", reason: "out_of_scope" };
  const base = {
    base_first: await resolveBase(store, "first_name", mapping.snap?.first_name, crmC.firstName, mlS.firstName),
    base_last: await resolveBase(store, "last_name", mapping.snap?.last_name, crmC.lastName, mlS.lastName),
    base_email: await resolveBase(store, "email", mapping.snap?.email, crmC.email, mlS.email)
  };
  const m = { ...mapping, ...base };
  const ids = { crmId: crmC.id, mlId: mlS.id };
  const result = { outcome: "checked", actions: [] };
  let c = decideConsent({ source: "crm", crm: crmC, ml: mlS, cfg });
  if (c.action === "unsubscribe_ml" && !prefetched.crmChanged && cfg.crmNoEmailRule !== "crm") c = { action: "review", reason: "crm_no_email_but_mailerlite_subscribed" };
  if (c.action !== "review" && !cfg.dryRun) await store.resolveReviewsFor(m.id, "crm_no_email_but_mailerlite_subscribed");
  if (c.action === "review") {
    await store.addReview({ reason: c.reason, mappingId: m.id, ...ids });
    result.actions.push("consent_review");
  } else if (c.action === "unsubscribe_ml") {
    await guardedWrite(ctx, {
      kind: "ml_unsubscribe",
      gate: "mailerlite",
      keyParts: { mlId: mlS.id, at: mlS.updatedAt || mlS.subscribedAt || null },
      ids,
      mappingId: m.id,
      perform: (key) => ml.unsubscribe(mlS.id, key),
      verify: async () => (await ml.getSubscriber(mlS.id))?.status === "unsubscribed"
    });
    result.actions.push("ml_unsubscribe");
  }
  const n = decideNameSync({ mapping: m, crm: crmC, ml: mlS, crmWins: cfg.nameConflictRule === "crm" });
  result.actions.push(`names_${n.action}`);
  if (n.action === "conflict") {
    for (const x of n.conflicts) await store.addConflict(m.id, x.field, mapping.snap?.[x.field] ? "changed_on_both_sides" : "no_agreed_value");
    await store.audit({ action: "name_sync", outcome: "conflict", ...ids, dryRun: cfg.dryRun });
  } else if (n.action !== "none") {
    const target = { firstName: n.firstName, lastName: n.lastName };
    let okMl = true, okCrm = true;
    if (n.action === "update_ml" || n.action === "update_both") {
      const w = await guardedWrite(ctx, {
        kind: "ml_update_names",
        gate: "mailerlite",
        keyParts: { mlId: mlS.id, v: m.version, ...target },
        ids,
        mappingId: m.id,
        perform: (key) => ml.updateNames(mlS.id, target, key),
        verify: async () => sameNames(await ml.getSubscriber(mlS.id) || {}, target)
      });
      okMl = w.performed && w.verified;
    }
    if (n.action === "update_crm" || n.action === "update_both") {
      const w = await guardedWrite(ctx, {
        kind: "crm_update_names",
        gate: "crm",
        keyParts: { crmId: crmC.id, v: m.version, ...target },
        ids,
        mappingId: m.id,
        perform: () => crm.updateNames(crmC.id, target),
        // Names must match AND no other CRM field may have changed (same check as v0.12.0).
        verify: async (r) => r.unexpectedChanged.length === 0 && sameNames(r.after || {}, target)
      });
      okCrm = w.performed && w.verified;
    }
    if (n.action === "rebase" && !cfg.dryRun || okMl && okCrm && n.action !== "rebase") {
      await store.updateBase(m.id, { first: n.firstName, last: n.lastName });
      if (!cfg.dryRun) await store.resolveConflictsFor(m.id);
    }
  } else if (!cfg.dryRun) {
    await store.resolveConflictsFor(m.id);
  }
  if (cfg.writes.emailSync || cfg.dryRun) {
    const crmEmail = normEmail(crmC.email);
    const owner = crmEmail && crmEmail !== mlS.email ? await ml.getSubscriber(crmEmail) : null;
    const e = decideEmailSync({ mapping: m, crm: crmC, ml: mlS, cfg, mlOwnerOfNewEmail: owner });
    result.actions.push(`email_${e.action}`);
    if (e.action === "review") {
      await store.addReview({ reason: e.reason, mappingId: m.id, ...ids });
    } else if (e.action === "rebase" && !cfg.dryRun) {
      await store.updateBase(m.id, { email: e.email });
    } else if (e.action === "update_ml_email") {
      const w = await guardedWrite(ctx, {
        kind: "ml_update_email",
        gate: "emailSync",
        keyParts: { mlId: mlS.id, to: await sha256Hex(e.email) },
        ids,
        mappingId: m.id,
        perform: (key) => ml.updateEmail(mlS.id, e.email, key),
        verify: async () => (await ml.getSubscriber(mlS.id))?.email === e.email
      });
      if (w.performed && w.verified) await store.updateBase(m.id, { email: e.email });
    }
  }
  if (!cfg.dryRun) await store.touchMapping(m.id);
  return result;
}
async function runCycle(ctx, source = "cron") {
  const { store, crm, cfg } = ctx;
  const summary = { inbox: 0, crm_polled: 0, reconciled: 0, done: 0, errors: 0 };
  const runId = await store.startRun(source);
  let budget = cfg.maxEventsPerRun;
  const room = (n) => !ctx.meter || ctx.meter.limit - ctx.meter.used >= n;
  const errClass2 = (err) => `${err?.provider || err?.name || "error"}_${err?.status || "exception"}`;
  for (const ev of await store.pending(budget)) {
    if (!room(10)) break;
    budget -= 1;
    try {
      const r = await handleMlEvent(ctx, { type: ev.event_type, subscriber: { id: ev.source_record_id } });
      await store.finishEvent(ev.id, r.outcome, r.reason || null);
      summary.inbox += 1;
      summary.done += 1;
    } catch (err) {
      summary.errors += 1;
      await store.retryEvent(ev.id, errClass2(err));
      await store.audit({ action: "inbox_event", outcome: "error", mlId: ev.source_record_id, dryRun: cfg.dryRun, reason: errClass2(err) });
    }
  }
  if (crm.supports.polling && budget > 0) {
    const pollFeed = async (checkpoint, fetchPage, keyOf, handle, size = 50) => {
      const since = await store.getState(checkpoint) || "now-1d";
      let failed = false, reachedEnd = false, newest = null;
      try {
        for (let pageNo = 1; pageNo <= 10 && !failed; pageNo++) {
          if (!room(12)) {
            failed = true;
            break;
          }
          const items = await fetchPage(since, size, pageNo);
          for (const it of items) {
            if (it.createdAt && (!newest || it.createdAt > newest)) newest = it.createdAt;
            if (it.skip) continue;
            const key = keyOf(it);
            if (await store.eventByKey(key)) continue;
            if (budget <= 0 || !room(10)) {
              failed = true;
              break;
            }
            await store.enqueue({ key, source: "crm", type: checkpoint.split(":")[0], recordId: it.id });
            budget -= 1;
            const ev = await store.eventByKey(key);
            try {
              const r = await handle(it);
              await store.finishEvent(ev.id, r.outcome, r.reason || null);
              summary.crm_polled += 1;
              summary.done += 1;
            } catch (err) {
              failed = true;
              summary.errors += 1;
              await store.deleteEventIfNew(ev.id);
              await store.audit({ action: checkpoint.split(":")[0], outcome: "error", crmId: it.contactId ?? null, dryRun: cfg.dryRun, reason: errClass2(err) });
              break;
            }
          }
          if (items.length < size) {
            reachedEnd = true;
            break;
          }
        }
        if (!failed && reachedEnd && newest) await store.setState(checkpoint, newest);
      } catch (err) {
        summary.errors += 1;
        await store.audit({ action: checkpoint.split(":")[0], outcome: "error", dryRun: cfg.dryRun, reason: errClass2(err) });
      }
    };
    for (const listId of Object.keys(cfg.listGroupMap)) {
      await pollFeed(`crm_signups:${listId}`, (since, n, p) => crm.listSignupSubmissions(listId, since, n, p), (it) => `crm-signup:${it.id}`, (it) => handleCrmSignup(ctx, it));
    }
    const mapped = new Set(Object.keys(cfg.listGroupMap).map((x) => x.toLowerCase()));
    const listTypes = /* @__PURE__ */ new Set([...cfg.listActivityTypes, ...cfg.listActivityRemoveTypes]);
    const consentTypes = new Set(cfg.consentActivityTypes);
    const kindOf = (r) => {
      if (listTypes.has(r.type)) return r.listId && mapped.has(r.listId.toLowerCase()) ? "list" : null;
      if (consentTypes.has(r.type)) return "consent";
      return null;
    };
    await pollFeed(
      "crm_activity",
      async (since, n, p) => (await crm.listListActivity(null, since, n, p)).map((r) => {
        const kind = kindOf(r);
        return kind ? { ...r, kind } : { ...r, skip: true };
      }),
      (it) => `crm-activity:${it.id}`,
      async (it) => {
        if (await store.eventByKey(`crm-${it.kind === "list" ? "list" : "consent"}-activity:${it.id}`)) return { outcome: "skipped", reason: "already_handled" };
        return it.kind === "list" ? handleCrmListActivity(ctx, it) : handleCrmConsentActivity(ctx, it);
      },
      200
    );
    await pollFeed("crm_suppressions", (since, n, p) => crm.listSuppressionsSince(since, n, p), (it) => `crm-suppression:${it.id}`, (it) => handleCrmSuppression(ctx, it));
  }
  if (budget > 0) {
    for (const mp of await store.dueMappings(Math.min(budget, 10))) {
      if (!room(8)) break;
      try {
        await reconcilePair(ctx, mp);
        summary.reconciled += 1;
        summary.done += 1;
      } catch (err) {
        summary.errors += 1;
        await store.audit({ action: "reconcile", outcome: "error", crmId: mp.crm_id, mlId: mp.ml_id, dryRun: cfg.dryRun, reason: errClass2(err) });
      }
    }
  }
  await store.finishRun(runId, summary);
  return summary;
}

// ../../../../../../../../crm-mailerlite-sync/src/index.js
var json2 = (body, status = 200) => new Response(JSON.stringify(body, null, 2), { status, headers: { "Content-Type": "application/json" } });
function buildContext(env, deps = {}) {
  const cfg = loadConfig(env);
  const meter = { used: 0, limit: Number(env.MAX_SUBREQUESTS || 45) };
  const fetchImpl = (url, init) => {
    if (meter.used >= meter.limit) throw Object.assign(new Error("subrequest budget used up"), { budget: true });
    meter.used += 1;
    return fetch(url, init);
  };
  return {
    cfg,
    meter,
    store: deps.store || createStore(env.DB, { hashKey: env.SNAPSHOT_HASH_KEY || env.TEST_ACCESS_TOKEN }),
    ml: deps.ml || createMailerLite(env, { fetchImpl }),
    crm: deps.crm || createCrm(env, { fetchImpl }),
    report: []
  };
}
async function authorised(request, env) {
  const expected = env.TEST_ACCESS_TOKEN;
  const header = request.headers.get("Authorization") || "";
  if (!expected || !header.startsWith("Bearer ")) return false;
  const [a, b] = await Promise.all([sha256Hex(header.slice(7)), sha256Hex(expected)]);
  return a === b;
}
function gates(cfg) {
  return { environment: cfg.environment, sync_mode: cfg.syncMode, dry_run: cfg.dryRun, writes: cfg.writes, unsubscribe_policy: cfg.unsubscribePolicy };
}
async function handleFetch(request, env, execCtx, deps) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  let ctx;
  try {
    ctx = buildContext(env, deps);
  } catch (err) {
    return json2({ error: "configuration_error", message: err.message }, 500);
  }
  if (request.method === "GET" && (path === "/" || path === "/health")) {
    return json2({ version: ctx.cfg.version, ...gates(ctx.cfg) });
  }
  if (request.method === "POST" && path === "/webhooks/mailerlite") {
    const raw = await request.text();
    const ok = await verifyMailerLiteSignature(raw, request.headers.get("Signature"), env.MAILERLITE_WEBHOOK_SECRET);
    if (!ok) return json2({ error: "invalid_signature" }, 401);
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      return json2({ accepted: 0, note: "unparseable" });
    }
    const events = parseMailerLiteWebhook(payload);
    let accepted = 0;
    for (const ev of events) {
      const key = await sha256Hex([ev.type, ev.subscriber.id, ev.subscriber.updatedAt || "", ev.group?.id || ""].join("|"));
      if (await ctx.store.enqueue({ key: `ml-webhook:${key}`, source: "mailerlite", type: ev.type, recordId: ev.subscriber.id })) accepted += 1;
    }
    if (accepted && execCtx?.waitUntil) execCtx.waitUntil(runCycle({ ...ctx, cfg: { ...ctx.cfg, maxEventsPerRun: Math.min(5, ctx.cfg.maxEventsPerRun) } }, "webhook").catch(() => {
    }));
    return json2({ accepted, received: events.length });
  }
  if (!await authorised(request, env)) return json2({ error: "unauthorised" }, 401);
  if (request.method === "GET" && path === "/status") {
    return json2({ version: ctx.cfg.version, ...gates(ctx.cfg), counts: await ctx.store.counts(), crm_supports: ctx.crm.supports, recent_events: await ctx.store.recentEvents(10), recent_audit: await ctx.store.recentAudit(10) });
  }
  if (request.method === "GET" && path === "/review") return json2({ items: await ctx.store.openReviews() });
  const m = path.match(/^\/(review|conflicts)\/(\d+)\/resolve$/);
  if (request.method === "POST" && m) {
    await (m[1] === "review" ? ctx.store.resolveReview(m[2]) : ctx.store.resolveConflict(m[2]));
    return json2({ resolved: m[1], id: Number(m[2]) });
  }
  if (request.method === "POST" && path === "/run") {
    const summary = await runCycle(ctx, "manual");
    return json2({ version: ctx.cfg.version, dry_run: ctx.cfg.dryRun, summary, actions: ctx.report });
  }
  if (request.method === "POST" && path === "/test/ml-event") {
    const body = await request.json().catch(() => ({}));
    if (!body.subscriber_id || !body.type) return json2({ error: "subscriber_id and type are required" }, 400);
    const r = await handleMlEvent(ctx, { type: body.type, subscriber: { id: String(body.subscriber_id), email: body.email || null } });
    return json2({ dry_run: ctx.cfg.dryRun, result: r, actions: ctx.report });
  }
  if (request.method === "GET" && path === "/groups") return json2({ groups: await ctx.ml.listGroups() });
  if (request.method === "GET" && path === "/crm/list-activity") return json2(await probeListActivity(ctx, ctx.cfg, url.searchParams.get("all") === "1"));
  if (request.method === "GET" && path === "/crm/lists") return json2({ lists: await ctx.crm.listMarketingLists() });
  return json2({ error: "not_found" }, 404);
}
var index_default = {
  fetch: (request, env, execCtx) => handleFetch(request, env, execCtx).catch((err) => json2({ error: "internal_error", message: err.message }, 500)),
  async scheduled(event, env, execCtx) {
    const ctx = buildContext(env);
    execCtx.waitUntil(runCycle(ctx, "cron"));
  }
};
var LIST_ACTIVITY_TYPES = [
  "userAddToMarketingList",
  "userAddToMarketingListByEmailWidget",
  "userAddToMarketingListByEmbeddedForm",
  "autoAddToMarketingList",
  "userRemoveFromMarketingList",
  "autoRemoveFromMarketingList",
  "editContactPreferences"
];
async function probeListActivity(ctx, cfg, all = false) {
  const needles = [];
  for (const email of cfg.testEmails) {
    needles.push(email);
    for (const c of await ctx.crm.findByEmail(email)) {
      needles.push(c.id.toLowerCase());
      const full = `${c.firstName} ${c.lastName}`.trim().toLowerCase();
      if (full.length > 3) needles.push(full);
    }
  }
  const listIds = new Set((await ctx.crm.listMarketingLists()).map((l) => String(l.id).toLowerCase()));
  const uuid = /^[0-9a-f-]{32,36}$/i;
  const shape = (r) => Object.fromEntries(Object.entries(r).map(([k, v]) => {
    if (v === null || v === void 0 || v === "") return [k, "empty"];
    const t = String(v);
    if (listIds.has(t.toLowerCase())) return [k, `list_id:${t}`];
    if (k === "type") return [k, t];
    if ((k === "created_by" || k === "lastupdated_by") && /^(system|api)$/i.test(t)) return [k, t];
    if (["activity_date", "datecreated", "datemodified"].includes(k)) return [k, t];
    if (uuid.test(t)) return [k, "a_uuid"];
    if (t.split(",").every((x) => uuid.test(x.trim()))) return [k, `uuid_list(${t.split(",").length})`];
    if (/@/.test(t)) return [k, `has_email(len ${t.length})`];
    return [k, `text(len ${t.length})`];
  }));
  const out = { test_contacts_found: needles.length - cfg.testEmails.length, contacts: [], types: {} };
  for (const email of cfg.testEmails) for (const c of await ctx.crm.findByEmail(email)) {
    out.contacts.push({ id: c.id, allow_email: c.raw?.contact_allow_email ?? null, in_suppression_list: c.raw?.in_suppression_list ?? null, consent_seen_by_script: c.marketingConsent });
  }
  if (all) {
    const rows = await ctx.crm.listActivity(null, "now-3h", 500);
    const mine = rows.filter((r) => {
      const j = JSON.stringify(r).toLowerCase();
      return needles.some((n) => j.includes(n));
    });
    out.all_types_last_3h = { total: rows.length, test_matches: mine.map(shape) };
    return out;
  }
  for (const type of LIST_ACTIVITY_TYPES) {
    try {
      const rows = await ctx.crm.listActivity(type, "now-1d");
      const mine = rows.filter((r) => {
        const j = JSON.stringify(r).toLowerCase();
        return needles.some((n) => j.includes(n));
      });
      out.types[type] = { total_last_day: rows.length, test_matches: mine.map(shape), newest: rows.length ? rows.map((r) => r.activity_date).sort().at(-1) : null, example_shape: rows.length ? shape(rows[rows.length - 1]) : null };
    } catch (e) {
      out.types[type] = { error: e.message, status: e.status ?? null };
    }
  }
  return out;
}
export {
  buildContext,
  index_default as default,
  handleFetch
};
