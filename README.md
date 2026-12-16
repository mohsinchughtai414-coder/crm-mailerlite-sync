# CRM ↔ MailerLite sync (Ready Membership ↔ MailerLite)

General-purpose version. Configure your own CRM address, secrets and D1 database; nothing here is specific to any one organisation.

Cloudflare Worker + D1. Replaces the n8n workflows. Version `1.0.0-beta.18`.

**Safe by default.** `DRY_RUN=true` and every `ALLOW_*` flag is `false`. In that state the Worker reads both
systems and records what it *would* do, but writes nothing to either system.

## Layout
```
src/
  index.js                  routes + cron entry
  config.js                 env flags and write gates (all off by default)
  connectors/mailerlite.js  MailerLite API (documented endpoints only)
  connectors/crm.js         Ready Membership API (paths copied from the verified v0.12.0 Worker)
  engine/decide.js          pure decision rules (what should happen)
  engine/executor.js        guarded writes: gate → ledger claim → write → read back → audit
  engine/sync.js            signups, name/email sync, consent, the cron cycle
  persistence/db.js         all D1 queries
migrations/002_review_items.sql  adds review_items only; reuses the existing v0.12.0 tables
tests/                           simulated tests with synthetic data (node --test)
dist/worker.js                   single file for copy-paste into the Cloudflare dashboard
docs/                            deployment guide, live test checklist, open issues
```

## Commands
```
npm install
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
