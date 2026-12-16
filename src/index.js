// CRM <-> MailerLite sync Worker. Entry point.
//
// Routes
//   GET  /health                   no auth, returns version and gate status only
//   POST /webhooks/mailerlite      MailerLite webhook (HMAC signature required)
//   GET  /status                   Bearer ADMIN_TOKEN (or TEST_ACCESS_TOKEN): counts, gates, recent audit
//   GET  /review                   Bearer: open review items
//   POST /review/{id}/resolve      Bearer: mark a review item resolved
//   POST /conflicts/{id}/resolve   Bearer: mark a field conflict resolved
//   POST /test/ml-event            Bearer: process one MailerLite subscriber now (respects dry run)
//   POST /run                      Bearer: run one sync cycle now (same as cron)
//   GET  /groups                   Bearer: list MailerLite groups (to build LIST_GROUP_MAP)
//   GET  /crm/lists                Bearer: list CRM email lists (to build LIST_GROUP_MAP)
//   GET  /crm/list-activity        Bearer: read-only check of how list ticks show up for TEST emails only
// Cron: runs one sync cycle.

import { loadConfig } from './config.js';
import { createStore } from './persistence/db.js';
import { createMailerLite, verifyMailerLiteSignature, parseMailerLiteWebhook } from './connectors/mailerlite.js';
import { createCrm } from './connectors/crm.js';
import { runCycle, handleMlEvent } from './engine/sync.js';
import { sha256Hex } from './engine/normalise.js';

const json = (body, status = 200) => new Response(JSON.stringify(body, null, 2), { status, headers: { 'Content-Type': 'application/json' } });

export function buildContext(env, deps = {}) {
  const cfg = loadConfig(env);
  // Counts every outside call in this run, so we stay under Cloudflare's per-run limit.
  const meter = { used: 0, limit: Number(env.MAX_SUBREQUESTS || 45) };
  const fetchImpl = (url, init) => {
    if (meter.used >= meter.limit) throw Object.assign(new Error('subrequest budget used up'), { budget: true });
    meter.used += 1;
    return fetch(url, init);
  };
  return {
    cfg, meter,
    store: deps.store || createStore(env.DB, { hashKey: env.SNAPSHOT_HASH_KEY || env.TEST_ACCESS_TOKEN || env.ADMIN_TOKEN }),
    ml: deps.ml || createMailerLite(env, { fetchImpl }),
    crm: deps.crm || createCrm(env, { fetchImpl }),
    report: [],
  };
}

async function authorised(request, env) {
  const expected = env.TEST_ACCESS_TOKEN || env.ADMIN_TOKEN; // ADMIN_TOKEN is the clearer name; the old name wins if both are set
  const header = request.headers.get('Authorization') || '';
  if (!expected || !header.startsWith('Bearer ')) return false;
  const [a, b] = await Promise.all([sha256Hex(header.slice(7)), sha256Hex(expected)]);
  return a === b;
}

function gates(cfg) {
  return { environment: cfg.environment, sync_mode: cfg.syncMode, dry_run: cfg.dryRun, writes: cfg.writes, unsubscribe_policy: cfg.unsubscribePolicy };
}

export async function handleFetch(request, env, execCtx, deps) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  let ctx;
  try { ctx = buildContext(env, deps); } catch (err) { return json({ error: 'configuration_error', message: err.message }, 500); }

  if (request.method === 'GET' && (path === '/' || path === '/health')) {
    return json({ version: ctx.cfg.version, ...gates(ctx.cfg) });
  }

  if (request.method === 'POST' && path === '/webhooks/mailerlite') {
    const raw = await request.text();
    const ok = await verifyMailerLiteSignature(raw, request.headers.get('Signature'), env.MAILERLITE_WEBHOOK_SECRET);
    if (!ok) return json({ error: 'invalid_signature' }, 401);
    let payload;
    try { payload = JSON.parse(raw); } catch { return json({ accepted: 0, note: 'unparseable' }); }
    const events = parseMailerLiteWebhook(payload);
    let accepted = 0;
    for (const ev of events) {
      const key = await sha256Hex([ev.type, ev.subscriber.id, ev.subscriber.updatedAt || '', ev.group?.id || ''].join('|'));
      if (await ctx.store.enqueue({ key: `ml-webhook:${key}`, source: 'mailerlite', type: ev.type, recordId: ev.subscriber.id })) accepted += 1;
    }
    // Process in the background so MailerLite gets a fast 200 (it expects < 3 s).
    if (accepted && execCtx?.waitUntil) execCtx.waitUntil(runCycle({ ...ctx, cfg: { ...ctx.cfg, maxEventsPerRun: Math.min(5, ctx.cfg.maxEventsPerRun) } }, 'webhook').catch(() => {}));
    // Always 200 for a valid signature: a non-2xx makes MailerLite resend and creates duplicates.
    return json({ accepted, received: events.length });
  }

  if (!(await authorised(request, env))) return json({ error: 'unauthorised' }, 401);

  if (request.method === 'GET' && path === '/status') {
    return json({ version: ctx.cfg.version, ...gates(ctx.cfg), counts: await ctx.store.counts(), crm_supports: ctx.crm.supports, recent_events: await ctx.store.recentEvents(10), recent_audit: await ctx.store.recentAudit(10) });
  }
  if (request.method === 'GET' && path === '/review') return json({ items: await ctx.store.openReviews() });
  const m = path.match(/^\/(review|conflicts)\/(\d+)\/resolve$/);
  if (request.method === 'POST' && m) {
    await (m[1] === 'review' ? ctx.store.resolveReview(m[2]) : ctx.store.resolveConflict(m[2]));
    return json({ resolved: m[1], id: Number(m[2]) });
  }
  if (request.method === 'POST' && path === '/run') {
    const summary = await runCycle(ctx, 'manual');
    return json({ version: ctx.cfg.version, dry_run: ctx.cfg.dryRun, summary, actions: ctx.report });
  }
  if (request.method === 'POST' && path === '/test/ml-event') {
    // Dry-run helper: process one MailerLite subscriber by id as if a webhook arrived.
    const body = await request.json().catch(() => ({}));
    if (!body.subscriber_id || !body.type) return json({ error: 'subscriber_id and type are required' }, 400);
    const r = await handleMlEvent(ctx, { type: body.type, subscriber: { id: String(body.subscriber_id), email: body.email || null } });
    return json({ dry_run: ctx.cfg.dryRun, result: r, actions: ctx.report });
  }
  if (request.method === 'GET' && path === '/groups') return json({ groups: await ctx.ml.listGroups() });
  if (request.method === 'GET' && path === '/crm/list-activity') return json(await probeListActivity(ctx, ctx.cfg, url.searchParams.get('all') === '1'));
  if (request.method === 'GET' && path === '/crm/lists') return json({ lists: await ctx.crm.listMarketingLists() });

  return json({ error: 'not_found' }, 404);
}

export default {
  fetch: (request, env, execCtx) => handleFetch(request, env, execCtx).catch((err) => json({ error: 'internal_error', message: err.message }, 500)),
  async scheduled(event, env, execCtx) {
    const ctx = buildContext(env);
    execCtx.waitUntil(runCycle(ctx, 'cron'));
  },
};

// Read-only diagnostic. Shows list-related CRM activity from the last day, but ONLY records that mention
// a contact whose email is on TEST_EMAIL_ALLOWLIST. Everyone else is counted, never shown.
const LIST_ACTIVITY_TYPES = ['userAddToMarketingList', 'userAddToMarketingListByEmailWidget', 'userAddToMarketingListByEmbeddedForm',
  'autoAddToMarketingList', 'userRemoveFromMarketingList', 'autoRemoveFromMarketingList', 'editContactPreferences'];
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
  // Shape only: never shows other people's values. A value is shown only if it is a list id.
  const shape = (r) => Object.fromEntries(Object.entries(r).map(([k, v]) => {
    if (v === null || v === undefined || v === '') return [k, 'empty'];
    const t = String(v);
    if (listIds.has(t.toLowerCase())) return [k, `list_id:${t}`];
    if (k === 'type') return [k, t];
    if ((k === 'created_by' || k === 'lastupdated_by') && /^(system|api)$/i.test(t)) return [k, t];
    if (['activity_date', 'datecreated', 'datemodified'].includes(k)) return [k, t];
    if (uuid.test(t)) return [k, 'a_uuid'];
    if (t.split(',').every((x) => uuid.test(x.trim()))) return [k, `uuid_list(${t.split(',').length})`];
    if (/@/.test(t)) return [k, `has_email(len ${t.length})`];
    return [k, `text(len ${t.length})`];
  }));
  const out = { test_contacts_found: needles.length - cfg.testEmails.length, contacts: [], types: {} };
  for (const email of cfg.testEmails) for (const c of await ctx.crm.findByEmail(email)) {
    out.contacts.push({ id: c.id, allow_email: c.raw?.contact_allow_email ?? null, in_suppression_list: c.raw?.in_suppression_list ?? null, consent_seen_by_script: c.marketingConsent });
  }
  if (all) {
    // Every activity type in the last 3 hours, but only records about the test contacts are shown.
    const rows = await ctx.crm.listActivity(null, 'now-3h', 500);
    const mine = rows.filter((r) => { const j = JSON.stringify(r).toLowerCase(); return needles.some((n) => j.includes(n)); });
    out.all_types_last_3h = { total: rows.length, test_matches: mine.map(shape) };
    return out;
  }
  for (const type of LIST_ACTIVITY_TYPES) {
    try {
      const rows = await ctx.crm.listActivity(type, 'now-1d');
      const mine = rows.filter((r) => { const j = JSON.stringify(r).toLowerCase(); return needles.some((n) => j.includes(n)); });
      out.types[type] = { total_last_day: rows.length, test_matches: mine.map(shape), newest: rows.length ? rows.map((r) => r.activity_date).sort().at(-1) : null, example_shape: rows.length ? shape(rows[rows.length - 1]) : null };
    } catch (e) { out.types[type] = { error: e.message, status: e.status ?? null }; }
  }
  return out;
}
