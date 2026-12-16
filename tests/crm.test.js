// CRM connector tests with a fake fetch. Synthetic data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCrm } from '../src/connectors/crm.js';
import { fieldHash } from '../src/persistence/db.js';
import { loadConfig } from '../src/config.js';

const BASE = 'https://crm.example.test/api/data/v1';
const ENV = { RM_STAGING_BASE: BASE + '/', RM_STAGING_KEY: 'k' };

function fakeFetch(handler) {
  const calls = [];
  const f = async (url, opts) => {
    calls.push({ url, method: opts.method, body: opts.body ? JSON.parse(opts.body) : undefined, auth: opts.headers.Authorization });
    const [status, body] = handler(url, opts, calls.length);
    return new Response(body === undefined ? '' : JSON.stringify(body), { status });
  };
  f.calls = calls;
  return f;
}
const raw = (o = {}) => ({ id: 'c1', first_name: 'Automation', last_name: 'Test', primary_email_address: 'Automation.Test@Example.com', organisation: null, datemodified: '1', ...o });

test('GET single contact: v0.12.0 path, Basic auth, maps fields', async () => {
  const f = fakeFetch(() => [200, raw()]);
  const c = await createCrm(ENV, { fetchImpl: f }).getContact('c1');
  assert.equal(f.calls[0].url, `${BASE}/entity/contact/c1/`);
  assert.equal(f.calls[0].auth, `Basic ${btoa('k:')}`);
  assert.equal(c.email, 'automation.test@example.com');
  assert.equal(c.firstName, 'Automation');
});
test('404 returns null', async () => {
  assert.equal(await createCrm(ENV, { fetchImpl: fakeFetch(() => [404, {}]) }).getContact('x'), null);
});
test('email search uses filter.primary_email_address and drops non-exact matches', async () => {
  const f = fakeFetch(() => [200, [raw(), raw({ id: 'c2', primary_email_address: 'other@example.com' })]]);
  const r = await createCrm(ENV, { fetchImpl: f }).findByEmail(' Automation.Test@example.com ');
  assert.equal(f.calls[0].url, `${BASE}/entity/contact/?filter.primary_email_address=automation.test%40example.com`);
  assert.deepEqual(r.map((c) => c.id), ['c1']);
});
test('updateNames PUTs only the two name fields and reports unexpected changes', async () => {
  let n = 0;
  const f = fakeFetch((url, opts) => {
    if (opts.method === 'PUT') return [200, undefined];
    n += 1;
    return [200, n === 1 ? raw() : raw({ first_name: 'New', datemodified: '2', organisation: 'X' })];
  });
  const r = await createCrm(ENV, { fetchImpl: f }).updateNames('c1', { firstName: 'New', lastName: 'Test' });
  const put = f.calls.find((c) => c.method === 'PUT');
  assert.deepEqual(put.body, { first_name: 'New', last_name: 'Test' });
  assert.deepEqual(r.unexpectedChanged, ['organisation'], 'datemodified is ignored, organisation is flagged');
});
test('create POSTs an array to /entity/contact/ and falls back to email search', async () => {
  const f = fakeFetch((url, opts) => opts.method === 'POST' ? [200, undefined] : [200, [raw({ id: 'new1' })]]);
  const c = await createCrm(ENV, { fetchImpl: f }).createContact({ email: 'automation.test@example.com', firstName: 'Automation', lastName: 'Test' });
  const post = f.calls.find((x) => x.method === 'POST');
  assert.equal(post.url, `${BASE}/entity/contact/`);
  assert.ok(Array.isArray(post.body));
  assert.equal(c.id, 'new1');
});
test('create with no id and no search hit is reported as uncertain (goes to review, never retried)', async () => {
  const f = fakeFetch((url, opts) => opts.method === 'POST' ? [200, undefined] : [200, []]);
  await assert.rejects(createCrm(ENV, { fetchImpl: f }).createContact({ email: 'a@example.com', firstName: 'A', lastName: 'B' }), (e) => e.uncertain === true);
});
test('a 500 on create is uncertain; a 422 is not', async () => {
  await assert.rejects(createCrm(ENV, { fetchImpl: fakeFetch(() => [500, {}]) }).createContact({ email: 'a@example.com' }), (e) => e.uncertain === true);
  await assert.rejects(createCrm(ENV, { fetchImpl: fakeFetch(() => [422, {}]) }).createContact({ email: 'a@example.com' }), (e) => e.uncertain === false);
});
test('CRM base URL must be https .../api/data/v1', async () => {
  await assert.rejects(createCrm({ ...ENV, RM_STAGING_BASE: 'http://evil.example/api' }, { fetchImpl: fakeFetch(() => [200, raw()]) }).getContact('c1'));
});
test('polling is off unless CRM_POLL_ENABLED=true', () => {
  assert.deepEqual(createCrm(ENV).supports, { polling: false });
  assert.equal(createCrm({ ...ENV, CRM_POLL_ENABLED: 'true' }).supports.polling, true);
});
test('signup submissions use the documented filters and map fields', async () => {
  const f = fakeFetch(() => [200, [{ id: 'x1', crm_marketing_list: 'L1', crm_contact: '00000000-0000-0000-0000000000000000', email_address: 'A@Example.com', first_name: 'A', last_name: 'B', verified: true, marked_as_spam: false, datecreated: '2026-12-09 10:00:00' }]]);
  const r = await createCrm(ENV, { fetchImpl: f }).listSignupSubmissions('L1', 'now-1d', 50, 2);
  assert.equal(f.calls[0].url, `${BASE}/entity/crm_email_signup_form_submission/?filter.crm_marketing_list=L1&filter.datecreated.min=now-1d&pageSize=50&page=2`);
  assert.deepEqual(r[0], { id: 'x1', listId: 'L1', contactId: '00000000-0000-0000-0000000000000000', email: 'a@example.com', firstName: 'A', lastName: 'B', verified: true, spam: false, createdAt: '2026-12-09 10:00:00' });
});
test('suppression: list uses datecreated.min; add POSTs an array with type optout', async () => {
  const f = fakeFetch((url, opts) => opts.method === 'POST' ? [200, [{ id: 'n' }]] : [200, [{ id: 'x', email_address: 'a@example.com', type: 'optout', crm_contact: 'c1', datecreated: 'd' }]]);
  const crm = createCrm(ENV, { fetchImpl: f });
  const list = await crm.listSuppressionsSince('now-1d', 50);
  assert.match(f.calls[0].url, /crm_email_suppression\/\?filter\.datecreated\.min=now-1d/);
  assert.equal(list[0].type, 'optout');
  await crm.addSuppression('a@example.com', 'c1');
  assert.deepEqual(f.calls[1].body, [{ email_address: 'a@example.com', type: 'optout', crm_contact: 'c1' }]);
});
test('contact consent: allow-email off or suppressed = false, otherwise unknown', async () => {
  const get = (o) => createCrm(ENV, { fetchImpl: fakeFetch(() => [200, raw(o)]) }).getContact('c1');
  assert.equal((await get({ contact_allow_email: false })).marketingConsent, false);
  assert.equal((await get({ in_suppression_list: true })).suppressed, true);
  assert.equal((await get({ contact_allow_email: true })).marketingConsent, null);
});
test('marketing lists route reads id and label only', async () => {
  const f = fakeFetch(() => [200, [{ id: 'L1', label: 'Daily Focus' }]]);
  assert.deepEqual(await createCrm(ENV, { fetchImpl: f }).listMarketingLists(), [{ id: 'L1', label: 'Daily Focus' }]);
  assert.equal(f.calls[0].url, `${BASE}/entity/marketinglist/?fields=id,label&pageSize=100`);
});

// The exact v0.12.0 hashValue(), copied so we can prove existing snapshots still match.
async function v012Hash(token, field, value) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(token), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const r = await crypto.subtle.sign('HMAC', key, enc.encode(JSON.stringify(['crm-mailerlite-name-snapshot-v11', field, value])));
  return Array.from(new Uint8Array(r)).map((b) => b.toString(16).padStart(2, '0')).join('');
}
test('snapshot hashes are identical to v0.12.0 for existing name snapshots', async () => {
  for (const [f, v] of [['first_name', 'Automation'], ['last_name', 'Test'], ['first_name', 'Automation Updated']]) {
    assert.equal(await fieldHash('tok', f, v), await v012Hash('tok', f, v));
  }
});
test('v0.12.0 JSON-array allowlist format is accepted', () => {
  assert.deepEqual(loadConfig({ TEST_EMAIL_ALLOWLIST: '["Automation.Test@example.com"]' }).testEmails, ['automation.test@example.com']);
});

test('a linked contact returned as a display name is never used as an id', async () => {
  const { crmId } = await import('../src/connectors/crm.js');
  assert.equal(crmId('Some Person'), null);
  assert.equal(crmId('00000000-0000-0000-0000000000000000'), '00000000-0000-0000-0000000000000000');
  assert.equal(crmId(null), null);
});

test('create accepted but reading the new contact back fails: uncertain, so it is never created twice', async () => {
  const f = fakeFetch((url, opts) => opts.method === 'POST' ? [200, [{ id: 'new1' }]] : [400, {}]);
  await assert.rejects(createCrm(ENV, { fetchImpl: f }).createContact({ email: 'a@example.com', firstName: 'A', lastName: 'B' }), (e) => e.uncertain === true);
  const g = fakeFetch((url, opts) => opts.method === 'POST' ? [200, undefined] : [400, {}]);
  await assert.rejects(createCrm(ENV, { fetchImpl: g }).createContact({ email: 'a@example.com', firstName: 'A', lastName: 'B' }), (e) => e.uncertain === true);
});
