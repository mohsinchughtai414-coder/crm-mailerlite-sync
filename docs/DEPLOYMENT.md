# Deployment guide (staging, dry run)

This deploys v1.0.0-beta.1 in **dry run**. Nothing is written to Ready Membership or MailerLite.
Keep your v0.12.0 code as a backup before you start.

## 1. D1 database (once)
Cloudflare → Storage & Databases → D1 → `crm-mailerlite-sync-db` → Console.
Paste and run all of `migrations/002_review_items.sql`. It adds one new table (`review_items`) and three
indexes. Your existing tables and rows (contact_mappings, field_snapshots, incoming_events, sync_operations,
conflicts, audit_log and the rest) are used as they are and not changed. Safe to run twice.

Check: `SELECT * FROM review_items;` returns an empty table.

(Ignore `migrations/002_sync_engine.sql` if you see it. It was an earlier draft and is now empty.)

## 2. Worker code
Copy all of `dist/worker.js` → Workers & Pages → `crm-mailerlite-sync` → Edit code → replace everything → Deploy.

(If you prefer the command line: `npm install`, then `npx wrangler deploy` after putting your D1 id into `wrangler.toml`.)

## 3. Variables (Settings → Variables and Secrets)
Keep everything you already have. v0.12.0 names are reused (`RM_STAGING_BASE`, `RM_STAGING_KEY`,
`ML_API_KEY`, `TEST_ACCESS_TOKEN`, `TEST_EMAIL_ALLOWLIST`). `TEST_CRM_ID_ALLOWLIST`, `TEST_ML_ID_ALLOWLIST`
and `ML_BASE` are no longer used and can stay.

Add these plain variables (all safe defaults):
```
ALLOW_CRM_CONTACT_CREATION=false
ALLOW_EMAIL_SYNC=false
CRM_POLL_ENABLED=false          # true = read CRM list signups and "no emails" every cycle
UNSUBSCRIBE_POLICY=review       # mirror = unsubscribe in one system unsubscribes in the other
LIST_GROUP_MAP={}               # {"<CRM list id>":"<MailerLite group id>","<CRM list id>":"<MailerLite group id>"}
ML_SIGNUP_GROUP_IDS=
MAX_EVENTS_PER_RUN=25
```
Check these are still:
```
ENVIRONMENT=staging
SYNC_MODE=test
DRY_RUN=true
ALLOW_EXTERNAL_WRITES=false
ALLOW_CRM_WRITES=false
ALLOW_MAILERLITE_WRITES=false
```
`TEST_EMAIL_ALLOWLIST` can stay as your JSON list (`["...@example.com"]`). Add a second synthetic
`@example.com` address to it for the contact-creation test.

New secret: `MAILERLITE_WEBHOOK_SECRET` (step 5).

Don't change `TEST_ACCESS_TOKEN`. Your existing name snapshots are keyed with it. If you ever must,
the pairs fall back to "no agreed value" and differences go to review rather than being overwritten.

## 4. Cron trigger
Settings → Triggers → Cron Triggers → Add → `*/10 * * * *` (every 10 minutes).

## 5. MailerLite webhook
MailerLite → Integrations → API → Webhooks → Create:
- URL: `https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev/webhooks/mailerlite`
- Events: `subscriber.created`, `subscriber.updated`, `subscriber.unsubscribed`, `subscriber.added_to_group`
- Copy the **secret** MailerLite shows → save as the Worker secret `MAILERLITE_WEBHOOK_SECRET`.

## 6. Turning writes on (only after the live checklist passes)
Change one flag at a time, in this order, and re-run the matching checklist section after each:
1. `DRY_RUN=false`, `ALLOW_EXTERNAL_WRITES=true` (still nothing writes: per-system flags are off)
   - Any time: `CRM_POLL_ENABLED=true` (reads CRM list signups and suppressions; checklist 7)
2. `ALLOW_MAILERLITE_WRITES=true`
3. `ALLOW_CRM_WRITES=true`
4. `ALLOW_CRM_CONTACT_CREATION=true`
5. `ALLOW_EMAIL_SYNC=true` (optional)
6. Only with your CRM owner's approval: `SYNC_MODE=live`

## Rollback
- Instant stop: set `DRY_RUN=true`. The Worker goes back to read-only on the next request.
- Full rollback: Deployments → pick the v0.12.0 deployment → Rollback. The new `sync_*` tables can stay; v0.12.0 ignores them.

## Switching to the live CRM (test mode kept on)

Do these in order. Keep `SYNC_MODE=test` until every live test passes.

1. Get the live CRM API address (ends in `/api/data/v1`) and a live API key from your CRM provider. Never paste the key in chat.
2. Cloudflare Variables: `DRY_RUN=true`. `TEST_EMAIL_ALLOWLIST` = `["<your own test inbox>"]` only (remove the `@example.com` emails). Deploy.
3. D1 console, retire the test-CRM links and reset the CRM read position:
   `UPDATE contact_mappings SET status = 'paused' WHERE status = 'active';`
   `DELETE FROM sync_checkpoints WHERE source LIKE 'crm_%';`
4. Cloudflare: edit `RM_STAGING_BASE` to the live address and `RM_STAGING_KEY` (secret) to the live key. Set `ENVIRONMENT=production`. Deploy.
5. `GET /health` and `GET /crm/lists` → note the live ids for Daily Focus and Chamber Events (they differ from the test CRM).
6. Update `LIST_GROUP_MAP` with the live list ids. Deploy.
7. Sign up your own test inbox on the WordPress Daily Focus form, confirm the email, then `POST /run` → expect `ml_create_subscriber` (or similar) `planned`.
8. `DRY_RUN=false`, `POST /run` → subscriber appears in MailerLite group Daily Focus. `POST /run` again → nothing new.
