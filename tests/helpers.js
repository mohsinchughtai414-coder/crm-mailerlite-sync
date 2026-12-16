// Test doubles. All data is synthetic (example.test addresses).
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createStore as realCreateStore } from '../src/persistence/db.js';
export const HASH_KEY = 'test-hash-key';
const createStore = (db) => realCreateStore(db, { hashKey: HASH_KEY });

export function fakeD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('./schema-v0.12.0.sql', import.meta.url), 'utf8')); // existing live tables
  db.exec(readFileSync(new URL('../migrations/002_review_items.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/002_review_items.sql', import.meta.url), 'utf8')); // run twice: must be repeatable
  return {
    raw: db,
    prepare(sql) {
      const st = db.prepare(sql);
      let args = [];
      const api = {
        bind(...a) { args = a; return api; },
        async first() { return st.get(...args) ?? null; },
        async all() { return { results: st.all(...args) }; },
        async run() { const r = st.run(...args); return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }; },
      };
      return api;
    },
  };
}

export function fakeMl(initial = []) {
  const subs = new Map(initial.map((s) => [s.id, { groupIds: [], status: 'active', ...s }]));
  let next = 9000;
  const writes = [];
  return {
    subs, writes,
    async getSubscriber(idOrEmail) {
      const s = subs.get(String(idOrEmail)) || [...subs.values()].find((x) => x.email === String(idOrEmail).toLowerCase());
      return s ? structuredClone(s) : null;
    },
    async upsertSubscriber({ email, firstName, lastName, groupIds }) {
      writes.push('upsert');
      let s = [...subs.values()].find((x) => x.email === email);
      const created = !s;
      if (!s) { s = { id: String(next++), email, status: 'active', groupIds: [] }; subs.set(s.id, s); }
      Object.assign(s, { firstName, lastName, groupIds: [...new Set([...s.groupIds, ...groupIds])] });
      return { created, subscriber: structuredClone(s) };
    },
    async updateNames(id, n) { writes.push('names'); Object.assign(subs.get(id), n); return structuredClone(subs.get(id)); },
    async updateEmail(id, email) { writes.push('email'); subs.get(id).email = email; return structuredClone(subs.get(id)); },
    async unsubscribe(id) { writes.push('unsubscribe'); subs.get(id).status = 'unsubscribed'; return structuredClone(subs.get(id)); },
    async assignGroup(id, g) { writes.push('group'); subs.get(id).groupIds.push(g); return true; },
    async unassignGroup(id, g) { writes.push('ungroup'); const s = subs.get(id); s.groupIds = s.groupIds.filter((x) => x !== g); return true; },
    async listGroups() { return [{ id: '1', name: 'Newsletter' }]; },
  };
}

export function fakeCrm(initial = [], { submissions = {}, suppressions = [], activity = {}, failCreate = null, polling = true } = {}) {
  const contacts = new Map(initial.map((c) => [c.id, { marketingConsent: null, suppressed: false, ...c }]));
  let next = 500;
  const writes = [];
  const calls = { signups: 0 };
  return {
    contacts, writes, suppressions, calls,
    supports: { polling },
    async getContact(id) { const c = contacts.get(String(id)); return c ? structuredClone(c) : null; },
    async findByEmail(email) { return [...contacts.values()].filter((c) => c.email === email).map((c) => structuredClone(c)); },
    async createContact({ email, firstName, lastName }) {
      writes.push('create');
      if (failCreate) throw failCreate;
      const c = { id: String(next++), email, firstName, lastName, marketingConsent: null, suppressed: false };
      contacts.set(c.id, c); return structuredClone(c);
    },
    async updateNames(id, n) { writes.push('names'); Object.assign(contacts.get(id), n); return { after: structuredClone(contacts.get(id)), unexpectedChanged: [] }; },
    async listMarketingLists() { return [{ id: 'L1', label: 'Daily Focus' }]; },
    async listSignupSubmissions(listId, since, size, page = 1) { calls.signups += 1; const all = submissions[listId] || []; return all.slice((page - 1) * size, page * size); },
    async listListActivity(type, since, size, page = 1) { const all = type ? (activity[type] || []) : Object.entries(activity).flatMap(([t, rows]) => rows.map((r) => ({ type: t, ...r }))); return all.slice((page - 1) * size, page * size); },
    async listSuppressionsSince(since, size, page = 1) { return suppressions.slice((page - 1) * size, page * size); },
    async addSuppression(email, contactId) {
      writes.push('suppress');
      const c = contacts.get(contactId); if (c) { c.suppressed = true; c.marketingConsent = false; }
      return true;
    },
  };
}

export const T1 = 'automation.test1@example.test';
export const T2 = 'automation.test2@example.test';

export function env(over = {}) {
  return { ENVIRONMENT: 'staging', SYNC_MODE: 'test', DRY_RUN: 'true', ALLOW_EXTERNAL_WRITES: 'false', ALLOW_CRM_WRITES: 'false', ALLOW_MAILERLITE_WRITES: 'false', TEST_EMAIL_ALLOWLIST: `${T1},${T2}`, ...over };
}
export const LIVE_WRITES = { DRY_RUN: 'false', ALLOW_EXTERNAL_WRITES: 'true', ALLOW_CRM_WRITES: 'true', ALLOW_MAILERLITE_WRITES: 'true', ALLOW_CRM_CONTACT_CREATION: 'true' };

export function makeCtx(envOver, { ml, crm, d1 } = {}) {
  return { d1: d1 || fakeD1(), ml: ml || fakeMl(), crm: crm || fakeCrm(), envOver };
}
export { createStore };
