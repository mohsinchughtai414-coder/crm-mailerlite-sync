# CRM ↔ MailerLite sync (starter)

A starting point for keeping a membership CRM and MailerLite in step. It runs as a Cloudflare Worker with a
D1 database, and is built so a bad run can't do damage: nothing is written until you switch writes on.

**Built for:** Ready Membership (Preside Data API) ↔ MailerLite. The CRM side lives in one file,
`src/connectors/crm.js`. Using a different CRM means replacing that file with one that has the same functions;
the sync rules, safety gates and MailerLite side stay as they are. See `docs/CRM_ADAPTER.md` for the methods needed. This is a worked example of safe two-way sync, not a ready-made multi-CRM tool.

**Status:** beta (`1.0.0-beta.18`). Read the code and run it in dry run before trusting it with real data.

## What has been tried live
Tried against a real Ready Membership CRM: reading and searching contacts, updating names, creating contacts.
Documented in the CRM API reference but **not tried live**: marketing list signups and the suppression ("no emails") list. Treat those as untested.

## What it does
- A new MailerLite signup creates the matching CRM contact (once, even if MailerLite sends several webhooks).
- Name and email changes are synced, comparing each side to the last agreed value.
- Unsubscribes can be mirrored, or sent to a review list (`UNSUBSCRIBE_POLICY`).
- If both sides change, or anything is uncertain (e.g. a CRM error after a create), nothing is overwritten.
  It is recorded in `/review` for a person to decide. A failed create is looked up by email, never blindly retried.

## Safe by default
`DRY_RUN=true` and every `ALLOW_*` flag is `false`. In that state the Worker reads both systems and records
what it *would* do, but writes nothing. Turn writes on one flag at a time (see `docs/DEPLOYMENT.md`).

## Layout
```
src/
  index.js                  routes + cron entry
  config.js                 env flags and write gates (all off by default)
  connectors/mailerlite.js  MailerLite API
  connectors/crm.js         CRM API (replace this to support another CRM)
  engine/decide.js          pure decision rules (what should happen)
  engine/executor.js        guarded writes: gate → ledger claim → write → read back → audit
  engine/sync.js            signups, name/email sync, consent, the cron cycle
  persistence/db.js         all D1 queries
migrations/                 D1 table for review items (base tables: see tests/schema-base.sql)
tests/                      simulated tests with synthetic data (node --test)
dist/worker.js              single file you can paste into the Cloudflare dashboard
docs/DEPLOYMENT.md          step-by-step deployment
```

## Setup in short
1. `npm install`, then `npm test` (no network needed).
2. Create a D1 database, run the SQL in `tests/schema-base.sql` and `migrations/002_review_items.sql`.
3. Put your D1 id in `wrangler.toml`. Set secrets: `CRM_API_KEY`, `ML_API_KEY`,
   `ADMIN_TOKEN` (protects `/status` and `/review`; the older name `TEST_ACCESS_TOKEN` also works), `MAILERLITE_WEBHOOK_SECRET`.
4. Set `CRM_API_BASE_URL` to your CRM API address (the older `RM_STAGING_BASE` also works) and `CRM_API_KEY` for the key (older: `RM_STAGING_KEY`).
5. Deploy and follow `docs/DEPLOYMENT.md`.

## Commands
```
npm test          # simulated tests, no network
npm run build     # makes dist/worker.js
npm run check     # wrangler build check without deploying
```

## How a change flows
1. MailerLite webhook → signature checked → stored in `incoming_events` (duplicates ignored) → 200 straight away.
2. Cron (every 10 min) or `POST /run` processes the inbox, polls the CRM if supported, and re-checks the
   least recently checked linked pairs.
3. Every write goes through `guardedWrite`: blocked unless its gate is on; claimed once in
   `sync_operations`; read back after writing; anything uncertain goes to `review_items` instead of retrying.
4. Change detection compares each side with the last agreed value in `field_snapshots` (hashes only, so no
   names or emails are stored in D1). Both sides changed = a row in `conflicts`, nothing is overwritten.

## Licence
MIT. See `LICENSE`.
