import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';
import { compareField, decideNameSync, decideMlSignup, decideCrmSignup, decideEmailSync } from '../src/engine/decide.js';
import { handleMlEvent, handleCrmSignup, handleCrmListActivity, handleCrmConsentActivity, handleCrmSuppression, reconcilePair, runCycle } from '../src/engine/sync.js';
import { verifyMailerLiteSignature, parseMailerLiteWebhook } from '../src/connectors/mailerlite.js';
import { handleFetch } from '../src/index.js';
import { fakeD1, fakeMl, fakeCrm, env, LIVE_WRITES, T1, T2, createStore, HASH_KEY } from './helpers.js';
import { createHmac } from 'node:crypto';

const ctxFor = (e, ml, crm, d1 = fakeD1()) => ({ cfg: loadConfig(e), store: createStore(d1), ml, crm, report: [], d1 });

// ---------- config ----------
test('all writes are off by default, even with no env at all', () => {
  const c = loadConfig({});
  assert.equal(c.dryRun, true);
  assert.deepEqual(Object.values(c.writes), [false, false, false, false]);
});
test('DRY_RUN=true overrides every allow flag', () => {
  const c = loadConfig({ ...LIVE_WRITES, DRY_RUN: 'true', ALLOW_EMAIL_SYNC: 'true' });
  assert.deepEqual(Object.values(c.writes), [false, false, false, false]);
});
test('master switch ALLOW_EXTERNAL_WRITES=false blocks per-system flags', () => {
  const c = loadConfig({ ...LIVE_WRITES, ALLOW_EXTERNAL_WRITES: 'false' });
  assert.equal(c.writes.crm, false); assert.equal(c.writes.mailerlite, false);
});
test('invalid UNSUBSCRIBE_POLICY is rejected', () => assert.throws(() => loadConfig({ UNSUBSCRIBE_POLICY: 'delete' })));

// ---------- pure decisions ----------
test('three-way compare', () => {
  assert.equal(compareField('A', 'A', 'A').change, 'none');
  assert.equal(compareField('A', 'B', 'A').change, 'to_ml');
  assert.equal(compareField('A', 'A', 'B').change, 'to_crm');
  assert.equal(compareField('A', 'B', 'C').change, 'conflict');
  assert.equal(compareField('A', 'B', 'B').change, 'rebase');
  assert.equal(compareField('A', ' A ', 'A').change, 'none', 'whitespace is not a change');
});
test('name sync: different fields changed on each side updates both', () => {
  const d = decideNameSync({ mapping: { base_first: 'Auto', base_last: 'Test' }, crm: { firstName: 'Auto2', lastName: 'Test' }, ml: { firstName: 'Auto', lastName: 'Test2' } });
  assert.equal(d.action, 'update_both'); assert.equal(d.firstName, 'Auto2'); assert.equal(d.lastName, 'Test2');
});
test('ML signup decisions', () => {
  const cfg = loadConfig(env());
  const sub = { id: '1', email: T1, status: 'active', groupIds: [], firstName: 'Auto', lastName: 'Test' };
  assert.equal(decideMlSignup({ sub, crmMatches: [], cfg }).action, 'create_crm_contact');
  assert.equal(decideMlSignup({ sub: { ...sub, firstName: '', lastName: '' }, crmMatches: [], cfg }).reason, 'ml_signup_missing_name');
  assert.equal(decideMlSignup({ sub: { ...sub, lastName: ' ' }, crmMatches: [], cfg }).reason, 'ml_signup_missing_name');
  assert.equal(decideMlSignup({ sub: { ...sub, firstName: '' }, crmMatches: [{ id: 'c1', email: T1 }], cfg }).action, 'link_existing', 'no name is fine when linking');
  assert.equal(decideMlSignup({ sub, crmMatches: [{ id: 'c1', email: T1 }], cfg }).action, 'link_existing');
  assert.equal(decideMlSignup({ sub, crmMatches: [{ id: 'c1', email: T1 }, { id: 'c2', email: T1 }], cfg }).action, 'review');
  assert.equal(decideMlSignup({ sub: { ...sub, status: 'unconfirmed' }, crmMatches: [], cfg }).action, 'skip');
  assert.equal(decideMlSignup({ sub: { ...sub, email: 'real.person@example.test' }, crmMatches: [], cfg }).reason, 'out_of_scope');
  const gcfg = loadConfig(env({ ML_SIGNUP_GROUP_IDS: '77' }));
  assert.equal(decideMlSignup({ sub, crmMatches: [], cfg: gcfg }).reason, 'not_in_signup_group');
});
test('CRM signup needs explicit consent and a mapped list', () => {
  const cfg = loadConfig(env({ LIST_GROUP_MAP: '{"L1":"G1"}' }));
  const c = { id: 'c1', email: T1, firstName: 'A', lastName: 'B', marketingConsent: true };
  assert.equal(decideCrmSignup({ contact: { ...c, marketingConsent: null }, listIds: ['L1'], cfg }).reason, 'consent_unknown');
  assert.equal(decideCrmSignup({ contact: { ...c, marketingConsent: false }, listIds: ['L1'], cfg }).reason, 'no_marketing_consent');
  assert.equal(decideCrmSignup({ contact: c, listIds: ['L9'], cfg }).reason, 'no_mapped_list');
  assert.equal(decideCrmSignup({ contact: c, listIds: ['L1'], cfg }).action, 'create_ml_subscriber');
  assert.equal(decideCrmSignup({ contact: c, listIds: ['L1'], mlSub: { id: 's', status: 'unsubscribed' }, cfg }).action, 'review', 'never resubscribes');
  assert.equal(decideCrmSignup({ contact: c, listIds: ['L1'], mlSub: { id: 's', status: 'active', groupIds: ['G1'] }, cfg }).action, 'link_only');
});
test('email: ML->CRM change always goes to review', () => {
  const cfg = loadConfig(env());
  const d = decideEmailSync({ mapping: { base_email: T1 }, crm: { email: T1 }, ml: { id: 's', email: T2 }, cfg });
  assert.equal(d.reason, 'email_changed_in_mailerlite');
});
test('email: CRM->ML blocked if the new address already belongs to another subscriber', () => {
  const cfg = loadConfig(env());
  const d = decideEmailSync({ mapping: { base_email: T1 }, crm: { email: T2 }, ml: { id: 's', email: T1, status: 'active' }, cfg, mlOwnerOfNewEmail: { id: 'other' } });
  assert.equal(d.reason, 'new_email_already_in_mailerlite');
});

// ---------- webhook helpers ----------
test('signature: valid accepted, tampered rejected', async () => {
  const body = JSON.stringify({ event: 'subscriber.created', id: '1', email: T1 });
  const sig = createHmac('sha256', 'shh').update(body).digest('hex');
  assert.equal(await verifyMailerLiteSignature(body, sig, 'shh'), true);
  assert.equal(await verifyMailerLiteSignature(body + ' ', sig, 'shh'), false);
  assert.equal(await verifyMailerLiteSignature(body, sig, ''), false);
});
test('parses flat, nested and batched webhook shapes', () => {
  assert.equal(parseMailerLiteWebhook({ event: 'subscriber.created', id: 1, email: T1, fields: {} })[0].type, 'subscriber.created');
  assert.equal(parseMailerLiteWebhook({ type: 'subscriber.added_to_group', subscriber: { id: 1, email: T1 }, group: { id: 5 } })[0].group.id, '5');
  assert.equal(parseMailerLiteWebhook({ events: [{ type: 'subscriber.updated', subscriber: { id: 1, email: T1 } }, { type: 'x' }], total: 2 }).length, 1);
});

// ---------- engine with fakes ----------
test('dry run: new ML signup plans a CRM create but writes nothing', async () => {
  const ml = fakeMl([{ id: 's1', email: T1, firstName: 'Automation', lastName: 'New' }]);
  const crm = fakeCrm();
  const ctx = ctxFor(env(), ml, crm);
  const r = await handleMlEvent(ctx, { type: 'subscriber.created', subscriber: { id: 's1', email: T1 } });
  assert.equal(r.outcome, 'planned'); assert.equal(crm.writes.length, 0);
  assert.equal(ctx.d1.raw.prepare('SELECT COUNT(*) n FROM contact_mappings').get().n, 0);
});
test('creation needs its own flag: CRM writes on but creation off = planned only', async () => {
  const ml = fakeMl([{ id: 's1', email: T1, firstName: 'A', lastName: 'B' }]);
  const crm = fakeCrm();
  const ctx = ctxFor(env({ ...LIVE_WRITES, ALLOW_CRM_CONTACT_CREATION: 'false' }), ml, crm);
  assert.equal((await handleMlEvent(ctx, { type: 'subscriber.created', subscriber: { id: 's1' } })).outcome, 'planned');
  assert.equal(crm.writes.length, 0);
});
test('live: new ML signup creates one CRM contact, verifies it, maps it; replay does not duplicate', async () => {
  const ml = fakeMl([{ id: 's1', email: T1, firstName: 'Automation', lastName: 'New' }]);
  const crm = fakeCrm();
  const d1 = fakeD1();
  const r1 = await handleMlEvent(ctxFor(env(LIVE_WRITES), ml, crm, d1), { type: 'subscriber.created', subscriber: { id: 's1' } });
  assert.equal(r1.outcome, 'created');
  const r2 = await handleMlEvent(ctxFor(env(LIVE_WRITES), ml, crm, d1), { type: 'subscriber.created', subscriber: { id: 's1' } });
  assert.notEqual(r2.outcome, 'created');
  assert.equal(crm.writes.filter((w) => w === 'create').length, 1);
});
test('ledger blocks a second create even if the mapping was lost', async () => {
  const ml = fakeMl([{ id: 's1', email: T1, firstName: 'A', lastName: 'B' }]);
  const crm = fakeCrm();
  const d1 = fakeD1();
  await handleMlEvent(ctxFor(env(LIVE_WRITES), ml, crm, d1), { type: 'subscriber.created', subscriber: { id: 's1' } });
  d1.raw.exec('DELETE FROM field_snapshots; DELETE FROM sync_operations WHERE 0; DELETE FROM contact_mappings');
  crm.contacts.clear(); // simulate CRM search not finding it yet
  await handleMlEvent(ctxFor(env(LIVE_WRITES), ml, crm, d1), { type: 'subscriber.created', subscriber: { id: 's1' } });
  assert.equal(crm.writes.filter((w) => w === 'create').length, 1);
});
test('uncertain CRM create (timeout/5xx) goes to review and is never retried automatically', async () => {
  const ml = fakeMl([{ id: 's1', email: T1, firstName: 'A', lastName: 'B' }]);
  const err = Object.assign(new Error('timeout'), { uncertain: true });
  const crm = fakeCrm([], { failCreate: err });
  const d1 = fakeD1();
  const r = await handleMlEvent(ctxFor(env(LIVE_WRITES), ml, crm, d1), { type: 'subscriber.created', subscriber: { id: 's1' } });
  assert.equal(r.outcome, 'not_created');
  await handleMlEvent(ctxFor(env(LIVE_WRITES), ml, crm, d1), { type: 'subscriber.created', subscriber: { id: 's1' } });
  assert.equal(crm.writes.length, 1);
  assert.equal(d1.raw.prepare("SELECT reason_code r FROM review_items").get().r, 'uncertain_write');
});
test('existing CRM contact is linked, not duplicated', async () => {
  const ml = fakeMl([{ id: 's1', email: T1, firstName: 'Automation', lastName: 'Test' }]);
  const crm = fakeCrm([{ id: 'c1', email: T1, firstName: 'Automation', lastName: 'Test' }]);
  const ctx = ctxFor(env(LIVE_WRITES), ml, crm);
  assert.equal((await handleMlEvent(ctx, { type: 'subscriber.created', subscriber: { id: 's1' } })).outcome, 'linked');
  assert.equal(crm.writes.length, 0);
});
test('name sync CRM -> ML with readback, then base updated so it does not repeat', async () => {
  const ml = fakeMl([{ id: 's1', email: T1, firstName: 'Automation', lastName: 'Test' }]);
  const crm = fakeCrm([{ id: 'c1', email: T1, firstName: 'Automation Updated', lastName: 'Test' }]);
  const ctx = ctxFor(env(LIVE_WRITES), ml, crm);
  await ctx.store.createMapping({ crmId: 'c1', mlId: 's1', email: T1, first: 'Automation', last: 'Test' });
  await reconcilePair(ctx, await ctx.store.mappingByCrm('c1'));
  assert.equal(ml.subs.get('s1').firstName, 'Automation Updated');
  const r2 = await reconcilePair(ctx, await ctx.store.mappingByCrm('c1'));
  assert.ok(r2.actions.includes('names_none'));
  assert.equal(ml.writes.length, 1);
});
test('name sync ML -> CRM', async () => {
  const ml = fakeMl([{ id: 's1', email: T1, firstName: 'Automation', lastName: 'Changed' }]);
  const crm = fakeCrm([{ id: 'c1', email: T1, firstName: 'Automation', lastName: 'Test' }]);
  const ctx = ctxFor(env(LIVE_WRITES), ml, crm);
  await ctx.store.createMapping({ crmId: 'c1', mlId: 's1', email: T1, first: 'Automation', last: 'Test' });
  await reconcilePair(ctx, await ctx.store.mappingByCrm('c1'));
  assert.equal(crm.contacts.get('c1').lastName, 'Changed');
});
test('conflicting edits on both sides are not overwritten', async () => {
  const ml = fakeMl([{ id: 's1', email: T1, firstName: 'ML Edit', lastName: 'Test' }]);
  const crm = fakeCrm([{ id: 'c1', email: T1, firstName: 'CRM Edit', lastName: 'Test' }]);
  const ctx = ctxFor(env({ ...LIVE_WRITES, NAME_CONFLICT_RULE: 'review' }), ml, crm);
  await ctx.store.createMapping({ crmId: 'c1', mlId: 's1', email: T1, first: 'Automation', last: 'Test' });
  await reconcilePair(ctx, await ctx.store.mappingByCrm('c1'));
  assert.equal(ml.writes.length + crm.writes.length, 0);
  assert.equal(ctx.d1.raw.prepare("SELECT reason_code r FROM conflicts WHERE field_key = 'first_name'").get().r, 'changed_on_both_sides');
});
test('email CRM -> ML only with ALLOW_EMAIL_SYNC', async () => {
  const mk = () => [fakeMl([{ id: 's1', email: T1, firstName: 'A', lastName: 'B' }]), fakeCrm([{ id: 'c1', email: T2, firstName: 'A', lastName: 'B' }])];
  let [ml, crm] = mk();
  let ctx = ctxFor(env(LIVE_WRITES), ml, crm);
  await ctx.store.createMapping({ crmId: 'c1', mlId: 's1', email: T1, first: 'A', last: 'B' });
  await reconcilePair(ctx, await ctx.store.mappingByCrm('c1'));
  assert.equal(ml.subs.get('s1').email, T1);
  [ml, crm] = mk();
  ctx = ctxFor(env({ ...LIVE_WRITES, ALLOW_EMAIL_SYNC: 'true' }), ml, crm);
  await ctx.store.createMapping({ crmId: 'c1', mlId: 's1', email: T1, first: 'A', last: 'B' });
  await reconcilePair(ctx, await ctx.store.mappingByCrm('c1'));
  assert.equal(ml.subs.get('s1').email, T2);
});
test('out-of-scope (non-test) emails are never touched in test mode', async () => {
  const ml = fakeMl([{ id: 's9', email: 'someone@example.test', firstName: 'A', lastName: 'B' }]);
  const crm = fakeCrm();
  const ctx = ctxFor(env(LIVE_WRITES), ml, crm);
  assert.equal((await handleMlEvent(ctx, { type: 'subscriber.created', subscriber: { id: 's9' } })).reason, 'out_of_scope');
});

// ---------- HTTP layer ----------
test('webhook: bad signature 401, good signature queued once and processed by cycle', async () => {
  const ml = fakeMl([{ id: 's1', email: T1, firstName: 'A', lastName: 'B' }]);
  const crm = fakeCrm();
  const d1 = fakeD1();
  const e = env({ MAILERLITE_WEBHOOK_SECRET: 'shh', TEST_ACCESS_TOKEN: 'tok' });
  const deps = { store: createStore(d1), ml, crm };
  const body = JSON.stringify({ event: 'subscriber.created', id: 's1', email: T1, updated_at: '2026-12-09 10:00:00' });
  const req = (sig) => new Request('https://w.example/webhooks/mailerlite', { method: 'POST', body, headers: { Signature: sig } });
  assert.equal((await handleFetch(req('bad'), e, null, deps)).status, 401);
  const sig = createHmac('sha256', 'shh').update(body).digest('hex');
  assert.equal((await (await handleFetch(req(sig), e, null, deps)).json()).accepted, 1);
  assert.equal((await (await handleFetch(req(sig), e, null, deps)).json()).accepted, 0, 'duplicate delivery ignored');
  const run = await handleFetch(new Request('https://w.example/run', { method: 'POST', headers: { Authorization: 'Bearer tok' } }), e, null, deps);
  const out = await run.json();
  assert.equal(out.summary.inbox, 1); assert.equal(out.dry_run, true);
});
test('admin routes need the bearer token; health does not leak secrets', async () => {
  const e = env({ TEST_ACCESS_TOKEN: 'tok', MAILERLITE_API_KEY: 'secret-key' });
  const deps = { store: createStore(fakeD1()), ml: fakeMl(), crm: fakeCrm() };
  assert.equal((await handleFetch(new Request('https://w.example/status'), e, null, deps)).status, 401);
  const h = await (await handleFetch(new Request('https://w.example/health'), e, null, deps)).text();
  assert.ok(!h.includes('secret-key'));
});
test('runCycle survives a failing event and retries it later', async () => {
  const d1 = fakeD1();
  const store = createStore(d1);
  await store.enqueue({ key: 'ml-webhook:k1', source: 'mailerlite', type: 'subscriber.created', recordId: 's1' });
  const ml = fakeMl(); ml.getSubscriber = async () => { throw new Error('boom'); };
  const ctx = { cfg: loadConfig(env()), store, ml, crm: fakeCrm(), report: [] };
  const s = await runCycle(ctx);
  assert.equal(s.errors, 1);
  assert.equal(d1.raw.prepare("SELECT status FROM incoming_events").get().status, 'retryable');
});

// ---------- pre-existing data ----------
test('pre-existing mapping with matching snapshot hashes is picked up, not duplicated', async () => {
  const d1 = fakeD1();
  const { fieldHash } = await import('../src/persistence/db.js');
  d1.raw.exec(`INSERT INTO contact_mappings (crm_contact_id, mailerlite_subscriber_id) VALUES ('c1','s1')`);
  for (const [f, v] of [['first_name', 'Automation'], ['last_name', 'Test'], ['email', T1]]) {
    const h = await fieldHash(HASH_KEY, f, v);
    d1.raw.prepare(`INSERT INTO field_snapshots (mapping_id, field_key, crm_value_hash, mailerlite_value_hash, confirmed_value_hash) VALUES (1,?,?,?,?)`).run(f, h, h, h);
  }
  const ml = fakeMl([{ id: 's1', email: T1, firstName: 'Automation', lastName: 'Test' }]);
  const crm = fakeCrm([{ id: 'c1', email: T1, firstName: 'Automation Updated', lastName: 'Test' }]);
  const ctx = ctxFor(env(LIVE_WRITES), ml, crm, d1);
  const r = await handleMlEvent(ctx, { type: 'subscriber.updated', subscriber: { id: 's1' } });
  assert.ok(r.actions.includes('names_update_ml'));
  assert.equal(ml.subs.get('s1').firstName, 'Automation Updated');
  assert.equal(d1.raw.prepare('SELECT COUNT(*) n FROM contact_mappings').get().n, 1);
  assert.equal(d1.raw.prepare('SELECT version FROM contact_mappings').get().version, 1);
  assert.equal(d1.raw.prepare("SELECT status FROM sync_operations").get().status, 'succeeded');
});
test('mapping with no snapshot and different names raises a conflict instead of guessing', async () => {
  const d1 = fakeD1();
  d1.raw.exec(`INSERT INTO contact_mappings (crm_contact_id, mailerlite_subscriber_id) VALUES ('c1','s1')`);
  const ml = fakeMl([{ id: 's1', email: T1, firstName: 'A', lastName: 'Test' }]);
  const crm = fakeCrm([{ id: 'c1', email: T1, firstName: 'B', lastName: 'Test' }]);
  const ctx = ctxFor(env({ ...LIVE_WRITES, NAME_CONFLICT_RULE: 'review' }), ml, crm, d1);
  await reconcilePair(ctx, await ctx.store.mappingByCrm('c1'));
  assert.equal(ml.writes.length + crm.writes.length, 0);
  assert.equal(d1.raw.prepare("SELECT reason_code r FROM conflicts").get().r, 'no_agreed_value');
});
test('linking an existing CRM contact whose name differs does not pick a winner', async () => {
  const ml = fakeMl([{ id: 's1', email: T1, firstName: 'ML', lastName: 'Test' }]);
  const crm = fakeCrm([{ id: 'c1', email: T1, firstName: 'CRM', lastName: 'Test' }]);
  const ctx = ctxFor(env({ ...LIVE_WRITES, NAME_CONFLICT_RULE: 'review' }), ml, crm);
  await handleMlEvent(ctx, { type: 'subscriber.created', subscriber: { id: 's1' } });
  await reconcilePair(ctx, await ctx.store.mappingByCrm('c1'));
  assert.equal(ml.writes.length + crm.writes.length, 0);
  assert.equal(ctx.d1.raw.prepare("SELECT field_key FROM conflicts").get().field_key, 'first_name');
});
test('audit log never stores emails or names', async () => {
  const ml = fakeMl([{ id: 's1', email: T1, firstName: 'Automation', lastName: 'Secretname' }]);
  const ctx = ctxFor(env(LIVE_WRITES), ml, fakeCrm());
  await handleMlEvent(ctx, { type: 'subscriber.created', subscriber: { id: 's1' } });
  const dump = JSON.stringify(ctx.d1.raw.prepare('SELECT * FROM audit_log').all()) + JSON.stringify(ctx.d1.raw.prepare('SELECT * FROM field_snapshots').all());
  assert.ok(!dump.includes(T1) && !dump.includes('Secretname'));
});
test('each cycle is recorded in sync_runs', async () => {
  const ctx = ctxFor(env(), fakeMl(), fakeCrm());
  await runCycle(ctx, 'cron');
  assert.equal(ctx.d1.raw.prepare('SELECT status FROM sync_runs').get().status, 'succeeded');
});

// ---------- unsubscribes ----------
const sub1 = (o = {}) => fakeMl([{ id: 's1', email: T1, firstName: 'A', lastName: 'B', ...o }]);
const crm1 = (o = {}) => fakeCrm([{ id: 'c1', email: T1, firstName: 'A', lastName: 'B', ...o }]);

test('ML unsubscribe, policy review: review item, CRM untouched', async () => {
  const ml = sub1({ status: 'unsubscribed' }); const crm = crm1();
  const ctx = ctxFor(env(LIVE_WRITES), ml, crm);
  assert.equal((await handleMlEvent(ctx, { type: 'subscriber.unsubscribed', subscriber: { id: 's1' } })).outcome, 'review');
  assert.equal(crm.writes.length, 0);
});
test('ML unsubscribe, policy mirror: CRM suppression added once and verified', async () => {
  const ml = sub1({ status: 'unsubscribed' }); const crm = crm1();
  const d1 = fakeD1();
  const e = env({ ...LIVE_WRITES, UNSUBSCRIBE_POLICY: 'mirror' });
  assert.equal((await handleMlEvent(ctxFor(e, ml, crm, d1), { type: 'subscriber.unsubscribed', subscriber: { id: 's1' } })).outcome, 'suppressed');
  assert.equal(crm.contacts.get('c1').suppressed, true);
  await handleMlEvent(ctxFor(e, ml, crm, d1), { type: 'subscriber.unsubscribed', subscriber: { id: 's1' } });
  assert.equal(crm.writes.filter((w) => w === 'suppress').length, 1);
});
test('ML unsubscribe, mirror, dry run: planned only', async () => {
  const ml = sub1({ status: 'unsubscribed' }); const crm = crm1();
  const ctx = ctxFor(env({ UNSUBSCRIBE_POLICY: 'mirror' }), ml, crm);
  assert.equal((await handleMlEvent(ctx, { type: 'subscriber.unsubscribed', subscriber: { id: 's1' } })).outcome, 'planned');
  assert.equal(crm.writes.length, 0);
});
test('ML bounce is never mirrored to the CRM', async () => {
  const ml = sub1({ status: 'bounced' }); const crm = crm1();
  const ctx = ctxFor(env({ ...LIVE_WRITES, UNSUBSCRIBE_POLICY: 'mirror' }), ml, crm);
  await handleMlEvent(ctx, { type: 'subscriber.bounced', subscriber: { id: 's1' } });
  assert.equal(crm.writes.length, 0);
});
test('CRM suppression, policy mirror: MailerLite unsubscribed; review policy: review only', async () => {
  let ml = sub1();
  let ctx = ctxFor(env({ ...LIVE_WRITES, UNSUBSCRIBE_POLICY: 'mirror' }), ml, crm1());
  assert.equal((await handleCrmSuppression(ctx, { id: 'x1', email: T1, type: 'optout', contactId: 'c1' })).outcome, 'unsubscribed');
  assert.equal(ml.subs.get('s1').status, 'unsubscribed');
  ml = sub1();
  ctx = ctxFor(env(LIVE_WRITES), ml, crm1());
  assert.equal((await handleCrmSuppression(ctx, { id: 'x1', email: T1, type: 'optout', contactId: 'c1' })).outcome, 'review');
  assert.equal(ml.subs.get('s1').status, 'active');
});
test('CRM hard bounce suppression does not unsubscribe in MailerLite', async () => {
  const ml = sub1();
  const ctx = ctxFor(env({ ...LIVE_WRITES, UNSUBSCRIBE_POLICY: 'mirror' }), ml, crm1());
  assert.equal((await handleCrmSuppression(ctx, { id: 'x1', email: T1, type: 'hardbounce' })).reason, 'type_hardbounce');
});
test('CRM "no emails" on a linked contact unsubscribes in MailerLite when policy is mirror', async () => {
  const ml = sub1(); const crm = crm1({ marketingConsent: false });
  const ctx = ctxFor(env({ ...LIVE_WRITES, UNSUBSCRIBE_POLICY: 'mirror' }), ml, crm);
  await ctx.store.createMapping({ crmId: 'c1', mlId: 's1', email: T1, first: 'A', last: 'B' });
  await reconcilePair(ctx, await ctx.store.mappingByCrm('c1'), { crmChanged: true });
  assert.equal(ml.subs.get('s1').status, 'unsubscribed');
});
test('an OLD CRM "no emails" found on a routine check never unsubscribes someone who signed up in MailerLite: review instead', async () => {
  const ml = sub1(); const crm = crm1({ marketingConsent: false });
  const ctx = ctxFor(env({ ...LIVE_WRITES, UNSUBSCRIBE_POLICY: 'mirror', CRM_NO_EMAIL_RULE: 'newest' }), ml, crm);
  await ctx.store.createMapping({ crmId: 'c1', mlId: 's1', email: T1, first: 'A', last: 'B' });
  await reconcilePair(ctx, await ctx.store.mappingByCrm('c1'));
  assert.equal(ml.subs.get('s1').status, 'active');
  assert.equal((await ctx.store.openReviews()).review_items[0].reason_code, 'crm_no_email_but_mailerlite_subscribed');
});
test('a name-only edit in the CRM does not act on an old "no emails"', async () => {
  const ml = sub1(); const crm = crm1({ marketingConsent: false });
  const ctx = ctxFor(env({ ...LIVE_WRITES, UNSUBSCRIBE_POLICY: 'mirror', CRM_NO_EMAIL_RULE: 'newest' }), ml, crm);
  await ctx.store.createMapping({ crmId: 'c1', mlId: 's1', email: T1, first: 'A', last: 'B' });
  await handleCrmConsentActivity(ctx, { id: 'a1', type: 'editPersonalDetails', contactId: 'c1' });
  assert.equal(ml.subs.get('s1').status, 'active');
  await handleCrmConsentActivity(ctx, { id: 'a2', type: 'AdminEditContactPreferences', contactId: 'c1' });
  assert.equal(ml.subs.get('s1').status, 'unsubscribed');
});

// ---------- CRM list signups ----------
const MAP = { LIST_GROUP_MAP: '{"L1":"G1"}' };
const signup = (o = {}) => ({ id: 'sub1', listId: 'L1', contactId: 'c9', email: T2, firstName: 'New', lastName: 'Person', verified: true, spam: false, createdAt: '2026-12-09 10:00:00', ...o });

test('CRM list signup creates MailerLite subscriber in the mapped group and links them', async () => {
  const ml = fakeMl(); const crm = fakeCrm([{ id: 'c9', email: T2, firstName: 'New', lastName: 'Person' }]);
  const ctx = ctxFor(env({ ...LIVE_WRITES, ...MAP }), ml, crm);
  assert.equal((await handleCrmSignup(ctx, signup())).outcome, 'created');
  const s = [...ml.subs.values()][0];
  assert.deepEqual(s.groupIds, ['G1']);
  assert.ok(await ctx.store.mappingByCrm('c9'));
});
test('CRM list signup for existing active subscriber only adds the group', async () => {
  const ml = fakeMl([{ id: 's2', email: T2, firstName: 'New', lastName: 'Person' }]);
  const ctx = ctxFor(env({ ...LIVE_WRITES, ...MAP }), ml, fakeCrm());
  assert.equal((await handleCrmSignup(ctx, signup({ contactId: null }))).outcome, 'grouped');
  assert.deepEqual(ml.subs.get('s2').groupIds, ['G1']);
  assert.deepEqual(ml.writes, ['group']);
});
test('CRM list signup never resubscribes an unsubscribed MailerLite person', async () => {
  const ml = fakeMl([{ id: 's2', email: T2, status: 'unsubscribed' }]);
  const ctx = ctxFor(env({ ...LIVE_WRITES, ...MAP }), ml, fakeCrm());
  assert.equal((await handleCrmSignup(ctx, signup({ contactId: null }))).outcome, 'review');
  assert.equal(ml.writes.length, 0);
});
test('CRM list signup skipped if unverified, spam, unmapped list, or contact said no emails', async () => {
  const e = env({ ...LIVE_WRITES, ...MAP });
  assert.equal((await handleCrmSignup(ctxFor(e, fakeMl(), fakeCrm()), signup({ verified: false }))).reason, 'not_verified');
  assert.equal((await handleCrmSignup(ctxFor(e, fakeMl(), fakeCrm()), signup({ spam: true }))).reason, 'marked_as_spam');
  assert.equal((await handleCrmSignup(ctxFor(e, fakeMl(), fakeCrm()), signup({ listId: 'L9' }))).reason, 'no_mapped_list');
  const crm = fakeCrm([{ id: 'c9', email: T2, firstName: 'N', lastName: 'P', marketingConsent: false }]);
  assert.equal((await handleCrmSignup(ctxFor(e, fakeMl(), crm), signup())).reason, 'no_marketing_consent');
});
test('cron polls mapped lists, handles each signup once, and moves the checkpoint forward', async () => {
  const ml = fakeMl(); const crm = fakeCrm([], { submissions: { L1: [signup({ contactId: null })] } });
  const d1 = fakeD1();
  const e = env({ ...LIVE_WRITES, ...MAP });
  const s1 = await runCycle(ctxFor(e, ml, crm, d1));
  assert.equal(s1.crm_polled, 1); assert.equal(s1.errors, 0);
  const s2 = await runCycle(ctxFor(e, ml, crm, d1));
  assert.equal(s2.crm_polled, 0);
  assert.equal(ml.writes.filter((w) => w === 'upsert').length, 1);
  assert.equal(d1.raw.prepare("SELECT cursor_value v FROM sync_checkpoints WHERE source = 'crm_signups:L1'").get().v, '2026-12-09 10:00:00');
});
test('polling is skipped entirely when CRM_POLL_ENABLED is off', async () => {
  const crm = fakeCrm([], { polling: false, submissions: { L1: [signup()] } });
  await runCycle(ctxFor(env({ ...LIVE_WRITES, ...MAP }), fakeMl(), crm));
  assert.equal(crm.calls.signups, 0);
});
test('more signups than one page are all handled over several cycles', async () => {
  const many = Array.from({ length: 60 }, (_, i) => signup({ id: `s${i}`, contactId: null, email: i % 2 ? T1 : T2, createdAt: `2026-12-09 10:${String(i).padStart(2, '0')}:00` }));
  const ml = fakeMl(); const crm = fakeCrm([], { submissions: { L1: many } });
  const d1 = fakeD1();
  const e = env({ ...LIVE_WRITES, ...MAP, MAX_EVENTS_PER_RUN: '25' });
  let total = 0;
  for (let i = 0; i < 4; i++) total += (await runCycle(ctxFor(e, ml, crm, d1))).crm_polled;
  assert.equal(total, 60);
});
test('/status shows recent webhook events with their result, without emails', async () => {
  const d1 = fakeD1();
  const store = createStore(d1);
  await store.enqueue({ key: 'ml-webhook:k9', source: 'mailerlite', type: 'subscriber.created', recordId: 's9' });
  const ev = await store.eventByKey('ml-webhook:k9');
  await store.finishEvent(ev.id, 'skipped', 'out_of_scope');
  const res = await handleFetch(new Request('https://w.example/status', { headers: { Authorization: 'Bearer tok' } }), env({ TEST_ACCESS_TOKEN: 'tok' }), null, { store, ml: fakeMl(), crm: fakeCrm() });
  const body = await res.json();
  assert.equal(body.recent_events[0].result, 'out_of_scope');
  assert.equal(body.recent_events[0].event_type, 'subscriber.created');
});

// ---------- CRM profile list ticks (Activity log) ----------
const tick = (o = {}) => ({ id: 'a1', type: 'userAddToMarketingList', listId: 'l1', contactId: 'c9', createdAt: '2026-12-09 13:50:16', ...o });
test('a list tick on the CRM profile adds the person to the mapped MailerLite group (list id case ignored)', async () => {
  const ml = fakeMl(); const crm = fakeCrm([{ id: 'c9', email: T2, firstName: 'New', lastName: 'Person' }]);
  const ctx = ctxFor(env({ ...LIVE_WRITES, ...MAP }), ml, crm);
  assert.equal((await handleCrmListActivity(ctx, tick())).outcome, 'created');
  assert.deepEqual([...ml.subs.values()][0].groupIds, ['G1']);
});
test('list tick: out-of-scope person, unmapped list, missing contact, or "no emails" contact are skipped', async () => {
  const e = env({ ...LIVE_WRITES, ...MAP });
  const other = fakeCrm([{ id: 'c9', email: 'someone@else.test', firstName: 'A', lastName: 'B' }]);
  assert.equal((await handleCrmListActivity(ctxFor(e, fakeMl(), other), tick())).reason, 'out_of_scope');
  assert.equal((await handleCrmListActivity(ctxFor(e, fakeMl(), fakeCrm()), tick({ listId: 'L9' }))).reason, 'no_mapped_list');
  assert.equal((await handleCrmListActivity(ctxFor(e, fakeMl(), fakeCrm()), tick())).reason, 'contact_not_found');
  const no = fakeCrm([{ id: 'c9', email: T2, firstName: 'N', lastName: 'P', marketingConsent: false }]);
  const ml = fakeMl();
  assert.equal((await handleCrmListActivity(ctxFor(e, ml, no), tick())).reason, 'no_marketing_consent');
  assert.equal(ml.writes.length, 0);
});
test('list untick takes the person out of that MailerLite group only, once', async () => {
  const ml = fakeMl([{ id: 's2', email: T2, groupIds: ['G1', 'G7'] }]); const crm = fakeCrm([{ id: 'c9', email: T2, firstName: 'N', lastName: 'P' }]);
  const ctx = ctxFor(env({ ...LIVE_WRITES, ...MAP }), ml, crm);
  assert.equal((await handleCrmListActivity(ctx, tick({ type: 'userRemoveFromMarketingList' }))).outcome, 'removed_from_group');
  assert.deepEqual(ml.subs.get('s2').groupIds, ['G7']);
  assert.equal(ml.subs.get('s2').status, 'active');
  assert.equal((await handleCrmListActivity(ctx, tick({ type: 'userRemoveFromMarketingList' }))).reason, 'not_in_group');
  assert.deepEqual(ml.writes, ['ungroup']);
});
test('list untick is only planned in dry run', async () => {
  const ml = fakeMl([{ id: 's2', email: T2, groupIds: ['G1'] }]); const crm = fakeCrm([{ id: 'c9', email: T2, firstName: 'N', lastName: 'P' }]);
  const ctx = ctxFor(env({ ...MAP }), ml, crm);
  assert.equal((await handleCrmListActivity(ctx, tick({ type: 'userRemoveFromMarketingList' }))).outcome, 'planned');
  assert.equal(ml.writes.length, 0);
});
test('cron reads list ticks once, ignores unmapped lists without recording them', async () => {
  const ml = fakeMl(); const crm = fakeCrm([{ id: 'c9', email: T2, firstName: 'N', lastName: 'P' }], { activity: { userAddToMarketingList: [tick(), tick({ id: 'a2', listId: 'OTHER' })] } });
  const d1 = fakeD1(); const e = env({ ...LIVE_WRITES, ...MAP });
  const s1 = await runCycle(ctxFor(e, ml, crm, d1));
  assert.equal(s1.crm_polled, 1); assert.equal(s1.errors, 0);
  const s2 = await runCycle(ctxFor(e, ml, crm, d1));
  assert.equal(s2.crm_polled, 0);
  assert.equal(ml.writes.filter((w) => w === 'upsert').length, 1);
  assert.equal(d1.raw.prepare("SELECT COUNT(*) n FROM incoming_events WHERE dedupe_key LIKE 'crm-activity:%'").get().n, 1);
});

// ---------- CRM preference changes (Allow email = No) ----------
const MIRROR = { UNSUBSCRIBE_POLICY: 'mirror' };
test('staff set Allow email = No in the CRM: MailerLite subscriber is unsubscribed (mirror)', async () => {
  const ml = fakeMl([{ id: 's2', email: T2 }]); const crm = fakeCrm([{ id: 'c9', email: T2, firstName: 'N', lastName: 'P', marketingConsent: false }]);
  const ctx = ctxFor(env({ ...LIVE_WRITES, ...MIRROR }), ml, crm);
  assert.equal((await handleCrmConsentActivity(ctx, { id: 'a1', type: 'adminEditContact', contactId: 'c9' })).outcome, 'unsubscribed');
  assert.equal(ml.subs.get('s2').status, 'unsubscribed');
});
test('preference change that still allows email does nothing; review policy only flags', async () => {
  const ml = fakeMl([{ id: 's2', email: T2 }]);
  const ok = fakeCrm([{ id: 'c9', email: T2, firstName: 'N', lastName: 'P' }]);
  assert.equal((await handleCrmConsentActivity(ctxFor(env({ ...LIVE_WRITES, ...MIRROR }), ml, ok), { id: 'a1', contactId: 'c9' })).reason, 'still_allows_email');
  const no = fakeCrm([{ id: 'c9', email: T2, firstName: 'N', lastName: 'P', marketingConsent: false }]);
  assert.equal((await handleCrmConsentActivity(ctxFor(env({ ...LIVE_WRITES }), ml, no), { id: 'a1', contactId: 'c9' })).outcome, 'review');
  assert.equal(ml.writes.length, 0);
});
test('cron picks up a preference change from the activity log once', async () => {
  const ml = fakeMl([{ id: 's2', email: T2 }]); const crm = fakeCrm([{ id: 'c9', email: T2, firstName: 'N', lastName: 'P', marketingConsent: false }],
    { activity: { adminEditContact: [{ id: 'a5', type: 'adminEditContact', listId: null, contactId: 'c9', createdAt: '2026-12-09 14:25:00' }] } });
  const d1 = fakeD1(); const e = env({ ...LIVE_WRITES, ...MIRROR });
  assert.equal((await runCycle(ctxFor(e, ml, crm, d1))).crm_polled, 1);
  assert.equal((await runCycle(ctxFor(e, ml, crm, d1))).crm_polled, 0);
  assert.equal(ml.subs.get('s2').status, 'unsubscribed');
  assert.equal(ml.writes.filter((w) => w === 'unsubscribe').length, 1);
});

// ---------- Cloudflare call limit ----------
test('when the per-run call budget is nearly used, the run stops cleanly and leaves work for next time', async () => {
  const d1 = fakeD1(); const ml = fakeMl([{ id: 's1', email: T1 }]);
  const crm = fakeCrm([], { activity: { userAddToMarketingList: [tick()] } });
  const ctx = { ...ctxFor(env({ ...LIVE_WRITES, ...MAP }), ml, crm, d1), meter: { used: 40, limit: 45 } };
  await ctx.store.enqueue({ key: 'ml-webhook:x', source: 'mailerlite', type: 'subscriber.updated', recordId: 's1' });
  const s = await runCycle(ctx);
  assert.equal(s.errors, 0); assert.equal(s.inbox, 0); assert.equal(s.crm_polled, 0);
  assert.equal((await ctx.store.pending(10)).length, 1);
  assert.equal(d1.raw.prepare("SELECT COUNT(*) n FROM sync_checkpoints WHERE source = 'crm_activity'").get().n, 0);
});
test('an activity already handled under the old beta.5-8 key is not handled again', async () => {
  const d1 = fakeD1(); const ml = fakeMl();
  const crm = fakeCrm([{ id: 'c9', email: T2, firstName: 'N', lastName: 'P' }], { activity: { userAddToMarketingList: [tick()] } });
  const ctx = ctxFor(env({ ...LIVE_WRITES, ...MAP }), ml, crm, d1);
  await ctx.store.enqueue({ key: 'crm-list-activity:a1', source: 'crm', type: 'crm_list_activity', recordId: 'a1' });
  await runCycle(ctx);
  assert.equal(ml.writes.length, 0);
});
test('audit log never stores a name in place of an id', async () => {
  const d1 = fakeD1(); const store = createStore(d1);
  await store.audit({ action: 'x', outcome: 'error', crmId: 'Some Person', mlId: 'Another Name' });
  assert.equal(d1.raw.prepare('SELECT entity_ref r FROM audit_log ORDER BY id DESC LIMIT 1').get().r, null);
});

// ---------- Email address changes ----------
test('CRM email change on a linked person (seen in the activity log) updates the MailerLite email once', async () => {
  const d1 = fakeD1(); const ml = fakeMl([{ id: 's2', email: T1, firstName: 'N', lastName: 'P' }]);
  const crm = fakeCrm([{ id: 'c9', email: T1, firstName: 'N', lastName: 'P' }],
    { activity: { editPersonalDetails: [{ id: 'a7', listId: null, contactId: 'c9', createdAt: '2026-12-09 15:00:00' }] } });
  const e = env({ ...LIVE_WRITES, ALLOW_EMAIL_SYNC: 'true' });
  const ctx = ctxFor(e, ml, crm, d1);
  await ctx.store.createMapping({ crmId: 'c9', mlId: 's2', email: T1, first: 'n', last: 'p' });
  crm.contacts.get('c9').email = T2; // changed in the CRM
  await runCycle(ctx);
  assert.equal(ml.subs.get('s2').email, T2);
  await runCycle(ctxFor(e, ml, crm, d1));
  assert.equal(ml.writes.filter((w) => w === 'email').length, 1);
});
test('a paused link (old test CRM) is never reconciled', async () => {
  const ml = fakeMl([{ id: 's2', email: T1 }]); const crm = fakeCrm();
  const r = await reconcilePair(ctxFor(env({ ...LIVE_WRITES }), ml, crm), { id: 1, crm_id: 'old', ml_id: 's2', status: 'paused', snap: {} });
  assert.equal(r.reason, 'mapping_paused');
  assert.equal(ml.writes.length, 0);
});

test('name conflict: CRM name wins when the rule is on', () => {
  const mapping = { base_first: null, base_last: null };
  const crm = { firstName: 'Jonathan', lastName: 'Smith' };
  const ml = { firstName: 'Jon', lastName: 'Smith' };
  assert.equal(decideNameSync({ mapping, crm, ml }).action, 'conflict', 'off by default in the decision');
  const d = decideNameSync({ mapping, crm, ml, crmWins: true });
  assert.equal(d.action, 'update_ml'); assert.equal(d.firstName, 'Jonathan'); assert.equal(d.lastName, 'Smith');
  const blank = decideNameSync({ mapping: { base_first: 'Old', base_last: 'Smith' }, crm: { firstName: '', lastName: 'Smith' }, ml, crmWins: true });
  assert.equal(blank.action, 'conflict', 'a blank CRM name never wipes MailerLite');
});
test('default rule: linked contact with a different name gets the CRM name in MailerLite', async () => {
  const ml = fakeMl([{ id: 's1', email: T1, firstName: 'ML', lastName: 'Test' }]);
  const crm = fakeCrm([{ id: 'c1', email: T1, firstName: 'CRM', lastName: 'Test' }]);
  const ctx = ctxFor(env(LIVE_WRITES), ml, crm);
  await handleMlEvent(ctx, { type: 'subscriber.created', subscriber: { id: 's1' } });
  await reconcilePair(ctx, await ctx.store.mappingByCrm('c1'));
  assert.equal(crm.writes.length, 0, 'CRM is never changed by the rule');
  assert.equal((await ml.getSubscriber('s1')).firstName, 'CRM');
  assert.equal(ctx.d1.raw.prepare("SELECT COUNT(*) n FROM conflicts").get().n, 0);
  await reconcilePair(ctx, await ctx.store.mappingByCrm('c1'));
  assert.equal(ml.writes.length, 1, 'second check finds nothing to do');
});
test('sorted-out items clear themselves; missing CRM contact stops being re-checked', async () => {
  const d1 = fakeD1();
  d1.raw.exec(`INSERT INTO contact_mappings (crm_contact_id, mailerlite_subscriber_id) VALUES ('c1','s1')`);
  d1.raw.exec(`INSERT INTO conflicts (mapping_id, field_key, reason_code) VALUES (1,'first_name','no_agreed_value')`);
  const ml = fakeMl([{ id: 's1', email: T1, firstName: 'A', lastName: 'Test' }]);
  const crm = fakeCrm([{ id: 'c1', email: T1, firstName: 'A', lastName: 'Test' }]);
  const ctx = ctxFor(env(LIVE_WRITES), ml, crm, d1);
  await ctx.store.addReview({ reason: 'crm_no_email_but_mailerlite_subscribed', mappingId: 1, crmId: 'c1', mlId: 's1' });
  await reconcilePair(ctx, await ctx.store.mappingByCrm('c1'));
  assert.equal(d1.raw.prepare("SELECT COUNT(*) n FROM conflicts WHERE status='open'").get().n, 0);
  assert.equal(d1.raw.prepare("SELECT COUNT(*) n FROM review_items WHERE status='open'").get().n, 0);

  const d2 = fakeD1();
  d2.raw.exec(`INSERT INTO contact_mappings (crm_contact_id, mailerlite_subscriber_id) VALUES ('gone','s1')`);
  const ctx2 = ctxFor(env(LIVE_WRITES), ml, fakeCrm(), d2);
  await reconcilePair(ctx2, await ctx2.store.mappingByCrm('gone'));
  assert.equal(d2.raw.prepare("SELECT status FROM contact_mappings").get().status, 'review');
  const again = await reconcilePair(ctx2, await ctx2.store.mappingByCrm('gone'));
  assert.equal(again.reason, 'mapping_review');
});
test('default rule: CRM "no emails" always wins, even over a newer MailerLite signup', async () => {
  const ml = sub1(); const crm = crm1({ marketingConsent: false });
  const ctx = ctxFor(env({ ...LIVE_WRITES, UNSUBSCRIBE_POLICY: 'mirror' }), ml, crm);
  await ctx.store.createMapping({ crmId: 'c1', mlId: 's1', email: T1, first: 'A', last: 'B' });
  await ctx.store.addReview({ reason: 'crm_no_email_but_mailerlite_subscribed', mappingId: 1, crmId: 'c1', mlId: 's1' });
  await reconcilePair(ctx, await ctx.store.mappingByCrm('c1'));
  assert.equal(ml.subs.get('s1').status, 'unsubscribed');
  assert.equal((await ctx.store.openReviews()).review_items.length, 0, 'old review item clears itself');
});
test('someone re-subscribed after an unsubscribe can be unsubscribed again (not blocked as a duplicate)', async () => {
  const ml = sub1(); const crm = crm1({ marketingConsent: false });
  const ctx = ctxFor(env({ ...LIVE_WRITES, UNSUBSCRIBE_POLICY: 'mirror' }), ml, crm);
  await ctx.store.createMapping({ crmId: 'c1', mlId: 's1', email: T1, first: 'A', last: 'B' });
  ml.subs.get('s1').subscribedAt = '2026-12-09 13:00:00';
  await reconcilePair(ctx, await ctx.store.mappingByCrm('c1'));
  assert.equal(ml.subs.get('s1').status, 'unsubscribed');
  Object.assign(ml.subs.get('s1'), { status: 'active', subscribedAt: '2026-12-09 15:00:00' }); // staff re-add
  await reconcilePair(ctx, await ctx.store.mappingByCrm('c1'));
  assert.equal(ml.subs.get('s1').status, 'unsubscribed');
});

// ---------- beta.18: duplicate CRM contacts ----------
const pause = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const uncertain500 = () => Object.assign(new Error('crm 500'), { uncertain: true, provider: 'crm', status: 500 });

test('three webhooks for one signup handled at the same time create only one CRM contact', async () => {
  const ml = fakeMl([{ id: '101', email: T1, firstName: 'A', lastName: 'B' }]);
  const crm = fakeCrm();
  const create = crm.createContact;
  crm.createContact = async (c) => { await pause(20); return create(c); }; // slow CRM, so the three overlap
  const d1 = fakeD1();
  await Promise.all(['subscriber.updated', 'subscriber.added_to_group', 'subscriber.created'].map((type) =>
    handleMlEvent(ctxFor(env(LIVE_WRITES), ml, crm, d1), { type, subscriber: { id: '101' } })));
  assert.equal(crm.writes.filter((w) => w === 'create').length, 1);
  assert.equal(crm.contacts.size, 1);
  assert.equal(d1.raw.prepare('SELECT COUNT(*) n FROM contact_mappings').get().n, 1);
});

test('ledger: an operation already in progress cannot be claimed by a second run', async () => {
  const store = createStore(fakeD1());
  assert.equal(await store.claim('k1', 'crm_create_contact', { target: 'crm' }), 'claimed');
  assert.equal(await store.claim('k1', 'crm_create_contact', { target: 'crm' }), 'in_progress');
});

test('ledger: a run that died mid-write is flagged for review, never repeated', async () => {
  const ml = fakeMl([{ id: '101', email: T1, firstName: 'A', lastName: 'B' }]);
  const crm = fakeCrm();
  const d1 = fakeD1();
  crm.createContact = () => new Promise(() => {}); // never returns
  handleMlEvent(ctxFor(env(LIVE_WRITES), ml, crm, d1), { type: 'subscriber.created', subscriber: { id: '101' } });
  await pause(30);
  d1.raw.exec("UPDATE sync_operations SET updated_at = '2020-01-01T00:00:00.000Z'");
  let creates = 0;
  crm.createContact = async () => { creates += 1; };
  await handleMlEvent(ctxFor(env(LIVE_WRITES), ml, crm, d1), { type: 'subscriber.updated', subscriber: { id: '101' } });
  assert.equal(creates, 0);
  assert.equal(d1.raw.prepare('SELECT status s FROM sync_operations').get().s, 'review');
  assert.equal(d1.raw.prepare('SELECT reason_code r FROM review_items').get().r, 'uncertain_write');
});

test('CRM says 500 but did create the contact: it is looked up by email and linked, not created again', async () => {
  const ml = fakeMl([{ id: '101', email: T1, firstName: 'A', lastName: 'B' }]);
  const crm = fakeCrm();
  const create = crm.createContact;
  crm.createContact = async (c) => { await create(c); throw uncertain500(); };
  const d1 = fakeD1();
  const r = await handleMlEvent(ctxFor(env(LIVE_WRITES), ml, crm, d1), { type: 'subscriber.created', subscriber: { id: '101' } });
  assert.equal(r.outcome, 'created');
  assert.equal(crm.contacts.size, 1);
  assert.equal(d1.raw.prepare('SELECT COUNT(*) n FROM contact_mappings').get().n, 1);
  assert.equal(d1.raw.prepare('SELECT COUNT(*) n FROM review_items').get().n, 0);
});

test('CRM says 500 and the lookup finds nothing, several, or fails: review, no second create, no link', async () => {
  const twin = (id) => ({ id, email: T1, firstName: 'A', lastName: 'B' });
  for (const after of [async () => [], async () => [twin('c1'), twin('c2')], async () => { throw new Error('crm down'); }]) {
    const ml = fakeMl([{ id: '101', email: T1, firstName: 'A', lastName: 'B' }]);
    const crm = fakeCrm();
    let creates = 0;
    crm.createContact = async () => { creates += 1; crm.findByEmail = after; throw uncertain500(); };
    const d1 = fakeD1();
    const r = await handleMlEvent(ctxFor(env(LIVE_WRITES), ml, crm, d1), { type: 'subscriber.created', subscriber: { id: '101' } });
    assert.equal(r.outcome, 'not_created');
    crm.findByEmail = async () => [];
    await handleMlEvent(ctxFor(env(LIVE_WRITES), ml, crm, d1), { type: 'subscriber.updated', subscriber: { id: '101' } });
    assert.equal(creates, 1);
    assert.equal(d1.raw.prepare('SELECT COUNT(*) n FROM contact_mappings').get().n, 0);
    assert.equal(d1.raw.prepare('SELECT reason_code r FROM review_items').get().r, 'uncertain_write');
  }
});

test('creation off leaves CRM updates on', () => {
  const w = loadConfig(env({ ...LIVE_WRITES, ALLOW_CRM_CONTACT_CREATION: 'false' })).writes;
  assert.equal(w.crm, true); assert.equal(w.crmCreate, false);
});
test('ADMIN_TOKEN works as an alias for TEST_ACCESS_TOKEN; the old name wins if both are set', async () => {
  const deps = { store: createStore(fakeD1()), ml: fakeMl(), crm: fakeCrm() };
  const get = (e, tok) => handleFetch(new Request('https://w.example/status', { headers: { Authorization: 'Bearer ' + tok } }), e, null, deps);
  assert.equal((await get(env({ ADMIN_TOKEN: 'new' }), 'new')).status, 200);
  assert.equal((await get(env({ ADMIN_TOKEN: 'new' }), 'wrong')).status, 401);
  assert.equal((await get(env({ TEST_ACCESS_TOKEN: 'old', ADMIN_TOKEN: 'new' }), 'old')).status, 200);
  assert.equal((await get(env({ TEST_ACCESS_TOKEN: 'old', ADMIN_TOKEN: 'new' }), 'new')).status, 401);
});
