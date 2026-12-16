// Ready Membership CRM connector (Preside Data API). To support another CRM, replace this file.
// Source of truth: the CRM's own API reference (/api/data/v1/docs/html/), read 2026-12-09.
//
//   VERIFIED LIVE:
//     GET  /entity/contact/{id}/                                   single contact
//     GET  /entity/contact/?filter.primary_email_address={email}   search
//     PUT  /entity/contact/{id}/  {first_name, last_name}          update names
//   DOCUMENTED in this CRM's API reference, not yet tried live (each behind a flag):
//     POST /entity/contact/  [ {first_name, last_name, primary_email_address} ]  create (returns array)
//     GET  /entity/marketinglist/?fields=id,label                                email lists
//     GET  /entity/crm_email_signup_form_submission/?filter.crm_marketing_list=..&filter.datecreated.min=..
//     GET  /entity/crm_email_suppression/?filter.datecreated.min=..             "no emails" list
//     POST /entity/crm_email_suppression/  [ {email_address, type:"optout", crm_contact} ]
//   NOT AVAILABLE: contact has no datemodified filter, and list membership added by staff
//   (not through a signup form) is not exposed, so those can't be detected.
//
// Contract the engine relies on:
//   contact = { id, email, firstName, lastName, marketingConsent: true|false|null, suppressed, raw }

import { fetchJson, ApiError } from '../http/fetchJson.js';

// Fields the CRM changes by itself on every save. Ignored when checking that an update touched nothing else.
const CRM_GENERATED = ['first_name', 'last_name', 'datemodified', 'lastupdated_by', 'display_name'];

// The API sometimes returns a linked contact as its display name instead of its id. Only ids are used.
const UUIDISH = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-?[0-9a-f]{12}$/i;
export function crmId(v) { const t = v == null ? '' : String(v).trim(); return UUIDISH.test(t) ? t : null; }

export function toContact(raw) {
  if (!raw || typeof raw !== 'object' || !raw.id) return null;
  return {
    id: String(raw.id),
    email: raw.primary_email_address ? String(raw.primary_email_address).trim().toLowerCase() : null,
    firstName: raw.first_name ?? '',
    lastName: raw.last_name ?? '',
    // false if the contact has said no to email or is on the suppression list; otherwise unknown.
    marketingConsent: raw.contact_allow_email === false || raw.in_suppression_list === true ? false : null,
    suppressed: raw.in_suppression_list === true,
    raw,
  };
}

export function crmBase(env) {
  const base = String(env.RM_STAGING_BASE || env.CRM_API_BASE_URL || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\/[^/]+\/api\/data\/v1$/.test(base)) throw new ApiError('crm_base_invalid', { provider: 'crm' });
  return base;
}

export function createCrm(env, { fetchImpl = fetch } = {}) {
  const key = String(env.RM_STAGING_KEY || env.CRM_API_KEY || '').trim();
  const flag = (n) => String(env[n] || '').trim().toLowerCase() === 'true';

  const call = (path, opts = {}) => {
    if (!key) throw new ApiError('crm_key_missing', { provider: 'crm' });
    return fetchJson(crmBase(env) + path, {
      ...opts, provider: 'crm', fetchImpl,
      headers: { Authorization: `Basic ${btoa(key + ':')}`, Accept: 'application/json', 'Content-Type': 'application/json' },
    });
  };
  const getRaw = async (id) => {
    try { return (await call(`/entity/contact/${encodeURIComponent(id)}/`)).data; } catch (e) { if (e.status === 404) return null; throw e; }
  };

  const api = {
    name: 'crm',
    supports: { polling: flag('CRM_POLL_ENABLED') },

    async getContact(id) { return toContact(await getRaw(id)); },

    async findByEmail(email) {
      const e = String(email || '').trim().toLowerCase();
      if (!e) return [];
      const r = await call(`/entity/contact/?filter.primary_email_address=${encodeURIComponent(e)}`);
      if (!Array.isArray(r.data)) throw new ApiError('crm_unexpected_search_response', { provider: 'crm' });
      return r.data.map(toContact).filter((c) => c && c.email === e);
    },

    // Updates ONLY first_name and last_name, then reads back and lists any other field that changed.
    async updateNames(id, { firstName, lastName }) {
      const before = await getRaw(id);
      if (!before) throw new ApiError('crm_contact_missing', { provider: 'crm', status: 404 });
      await call(`/entity/contact/${encodeURIComponent(id)}/`, { method: 'PUT', body: { first_name: firstName, last_name: lastName } });
      const after = await getRaw(id);
      return { after: toContact(after), unexpectedChanged: changedFields(strip(before), strip(after)) };
    },

    // Documented batch insert. Body shape (array of records) follows the extension's docs; the response
    // may be the record(s) or empty depending on CRM settings, so we fall back to an email search.
    async createContact({ email, firstName, lastName }) {
      const r = await call('/entity/contact/', { method: 'POST', body: [{ first_name: firstName, last_name: lastName, primary_email_address: email }] });
      const rec = Array.isArray(r.data) ? r.data[0] : r.data;
      const id = typeof rec === 'string' ? rec : rec?.id;
      // The CRM accepted the create. If reading it back fails, the result is uncertain, never "safe to retry".
      try {
        if (id) return await api.getContact(id);
        const found = await api.findByEmail(email);
        if (found.length === 1) return found[0];
      } catch (e) {
        throw new ApiError('crm_create_readback_failed', { provider: 'crm', status: e.status, uncertain: true });
      }
      throw new ApiError('crm_create_result_unknown', { provider: 'crm', uncertain: true });
    },

    async listMarketingLists() {
      const r = await call('/entity/marketinglist/?fields=id,label&pageSize=100');
      return (Array.isArray(r.data) ? r.data : []).map((l) => ({ id: String(l.id), label: l.label }));
    },

    // Signups to one CRM email list since a time. Oldest first is not guaranteed, so callers dedupe by id.
    async listSignupSubmissions(listId, sinceIso, limit, page = 1) {
      const qs = `filter.crm_marketing_list=${encodeURIComponent(listId)}&filter.datecreated.min=${encodeURIComponent(sinceIso)}&pageSize=${Number(limit) || 25}&page=${Number(page) || 1}`;
      const r = await call(`/entity/crm_email_signup_form_submission/?${qs}`);
      if (!Array.isArray(r.data)) throw new ApiError('crm_unexpected_list_response', { provider: 'crm' });
      return r.data.map((x) => ({
        id: String(x.id),
        listId: x.crm_marketing_list ? String(x.crm_marketing_list) : String(listId),
        contactId: crmId(x.crm_contact),
        email: x.email_address ? String(x.email_address).trim().toLowerCase() : null,
        firstName: x.first_name ?? '',
        lastName: x.last_name ?? '',
        verified: x.verified === true,
        spam: x.marked_as_spam === true,
        createdAt: x.datecreated ?? null,
      }));
    },

    async listSuppressionsSince(sinceIso, limit, page = 1) {
      const r = await call(`/entity/crm_email_suppression/?filter.datecreated.min=${encodeURIComponent(sinceIso)}&pageSize=${Number(limit) || 25}&page=${Number(page) || 1}`);
      if (!Array.isArray(r.data)) throw new ApiError('crm_unexpected_list_response', { provider: 'crm' });
      return r.data.map((x) => ({ id: String(x.id), email: x.email_address ? String(x.email_address).trim().toLowerCase() : null, type: x.type, contactId: crmId(x.crm_contact), createdAt: x.datecreated ?? null }));
    },

    // Read-only: recent Activity records of one type (used to find how list ticks are recorded).
    async listActivity(type, sinceIso, limit = 100) {
      const t = type ? `filter.type=${encodeURIComponent(type)}&` : '';
      const r = await call(`/entity/activity/?${t}filter.activity_date.min=${encodeURIComponent(sinceIso)}&pageSize=${Number(limit) || 100}`);
      if (!Array.isArray(r.data)) throw new ApiError('crm_unexpected_list_response', { provider: 'crm' });
      return r.data;
    },

    // List ticks made by people themselves (member zone profile, embedded forms). The Activity log stores
    // the list id in `reference` and the contact id in `participants_list`. Read-only.
    async listListActivity(type, sinceIso, limit, page = 1) {
      const fields = 'id,type,reference,participants_list,activity_date';
      const r = await call(`/entity/activity/?filter.type=${encodeURIComponent(type)}&filter.activity_date.min=${encodeURIComponent(sinceIso)}&fields=${fields}&pageSize=${Number(limit) || 50}&page=${Number(page) || 1}`);
      if (!Array.isArray(r.data)) throw new ApiError('crm_unexpected_list_response', { provider: 'crm' });
      const uuid = /^[0-9a-f-]{32,36}$/i;
      const out = [];
      for (const x of r.data) {
        const people = String(x.participants_list || '').split(',').map((v) => v.trim()).filter((v) => uuid.test(v));
        const base = { id: String(x.id), type: x.type, listId: x.reference ? String(x.reference) : null, createdAt: x.activity_date ?? null };
        if (!people.length) out.push({ ...base, contactId: null });
        for (const cid of people) out.push({ ...base, id: people.length > 1 ? `${base.id}:${cid}` : base.id, contactId: cid });
      }
      return out;
    },

    // Put an email on the CRM suppression list ("no emails"), type optout.
    async addSuppression(email, contactId) {
      const rec = { email_address: email, type: 'optout' };
      if (contactId) rec.crm_contact = contactId;
      await call('/entity/crm_email_suppression/', { method: 'POST', body: [rec] });
      return true;
    },
  };
  return api;
}

function strip(raw) {
  const copy = structuredClone(raw || {});
  for (const k of CRM_GENERATED) delete copy[k];
  return copy;
}
export function changedFields(a, b) {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
}
