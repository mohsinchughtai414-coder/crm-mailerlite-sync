// MailerLite connector. Endpoints from https://developers.mailerlite.com (checked 2026-12-09).
// Only documented endpoints are used:
//   GET    /api/subscribers/{id|email}
//   POST   /api/subscribers                       (upsert; 201 new, 200 existing)
//   PUT    /api/subscribers/{id}                  (update; groups omitted so memberships are untouched)
//   POST   /api/subscribers/{id}/groups/{groupId} (assign)
//   GET    /api/groups
// Rules from the docs that this file enforces:
//   - Never send `resubscribe` (only the person may resubscribe themselves).
//   - Never send `groups` on PUT (it would REPLACE all memberships).
//   - Email changes are allowed once per calendar month by MailerLite.

import { fetchJson, ApiError } from '../http/fetchJson.js';

const BASE = 'https://connect.mailerlite.com/api';

export function createMailerLite(env, { fetchImpl = fetch } = {}) {
  const token = String(env.ML_API_KEY || env.MAILERLITE_API_KEY || '').trim();
  const headers = (idemKey) => {
    const h = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' };
    if (idemKey) h['Idempotency-Key'] = idemKey;
    return h;
  };
  const call = (path, opts = {}) => {
    if (!token) throw new ApiError('ml_key_missing', { provider: 'mailerlite' });
    return fetchJson(BASE + path, { ...opts, headers: headers(opts.idempotencyKey), provider: 'mailerlite', fetchImpl });
  };

  return {
    name: 'mailerlite',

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
      const body = { email, fields: { name: firstName ?? '', last_name: lastName ?? '' } };
      if (groupIds.length) body.groups = groupIds.map(String); // additive on POST
      const r = await call('/subscribers', { method: 'POST', body, idempotencyKey });
      return { created: r.status === 201, subscriber: toSubscriber(r.data?.data) };
    },

    async updateNames(id, { firstName, lastName }, idempotencyKey) {
      const r = await call(`/subscribers/${encodeURIComponent(id)}`, {
        method: 'PUT', body: { fields: { name: firstName ?? '', last_name: lastName ?? '' } }, idempotencyKey,
      });
      return toSubscriber(r.data?.data);
    },

    async updateEmail(id, newEmail, idempotencyKey) {
      const r = await call(`/subscribers/${encodeURIComponent(id)}`, { method: 'PUT', body: { email: newEmail }, idempotencyKey });
      return toSubscriber(r.data?.data);
    },

    // Mark unsubscribed. Only used when UNSUBSCRIBE_POLICY=mirror.
    async unsubscribe(id, idempotencyKey) {
      const r = await call(`/subscribers/${encodeURIComponent(id)}`, { method: 'PUT', body: { status: 'unsubscribed' }, idempotencyKey });
      return toSubscriber(r.data?.data);
    },

    async assignGroup(subscriberId, groupId, idempotencyKey) {
      await call(`/subscribers/${encodeURIComponent(subscriberId)}/groups/${encodeURIComponent(groupId)}`, { method: 'POST', idempotencyKey });
      return true;
    },

    // Take a subscriber out of one group (they stay subscribed to everything else). 204 on success.
    async unassignGroup(subscriberId, groupId) {
      await call(`/subscribers/${encodeURIComponent(subscriberId)}/groups/${encodeURIComponent(groupId)}`, { method: 'DELETE' });
      return true;
    },

    async listGroups() {
      const r = await call('/groups?limit=1000');
      return (r.data?.data || []).map((g) => ({ id: String(g.id), name: g.name }));
    },
  };
}

export function toSubscriber(raw) {
  if (!raw) return null;
  return {
    id: String(raw.id),
    email: raw.email ? String(raw.email).toLowerCase() : null,
    status: raw.status || null,
    firstName: raw.fields?.name ?? '',
    lastName: raw.fields?.last_name ?? '',
    groupIds: Array.isArray(raw.groups) ? raw.groups.map((g) => String(g.id)) : null,
    subscribedAt: raw.subscribed_at || null,
    updatedAt: raw.updated_at || null,
  };
}

// --- Webhook helpers -------------------------------------------------------

// MailerLite signs the raw JSON body with HMAC-SHA256 using the webhook secret, header `Signature`.
export async function verifyMailerLiteSignature(rawBody, signature, secret) {
  if (!secret || !signature) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(rawBody)));
  const expected = [...mac].map((b) => b.toString(16).padStart(2, '0')).join('');
  const given = String(signature).trim().toLowerCase();
  if (given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

// Turn any documented payload shape into a flat list of { type, subscriber, group }.
//  - flat:   { event: 'subscriber.created', id, email, fields, ... }
//  - nested: { type: 'subscriber.added_to_group', subscriber: {...}, group: {...} }
//  - batch:  { events: [ ... ], total }
export function parseMailerLiteWebhook(payload) {
  const items = Array.isArray(payload?.events) ? payload.events : [payload];
  const out = [];
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    const type = it.type || it.event;
    const sub = it.subscriber || (it.email ? it : null);
    if (!type || !sub) continue;
    out.push({ type, subscriber: toSubscriber(sub), group: it.group ? { id: String(it.group.id), name: it.group.name } : null });
  }
  return out;
}
