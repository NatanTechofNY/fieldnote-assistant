# Fieldnote on Cloudflare

This adapter keeps SQLite authoritative. It has a separate entry point from the Node server. Railway can keep running during a rehearsal.

## Isolation

| Feature | Preview | Private stage | Live after cutover |
| --- | --- | --- | --- |
| Host | Password-protected workers.dev | No public route or preview URL | assistant.ynatan.com |
| Data | Sample records and a separate R2 bucket | Verified snapshot and private files | Final synchronized copy |
| Background work | Simulated, wakes briefly after activity | Disabled | One Durable Object alarm |
| Provider access | Disabled, fixed fixtures only | Disabled during normal staging | Original integrations |

Cloudflare Workers Builds reads the production configuration from `wrangler.jsonc`. A bare `wrangler deploy` targets production. Use `npm run deploy:preview` for a rehearsal. The `wrangler.preview.jsonc` configuration uses a separate preview script, Durable Object namespace, asset directory and R2 bucket. Never set the preview script's stage to production.

**The private and live configurations target the same Worker.** Use `wrangler.private.jsonc` only for the initial, unrouted import. Deploying it over a live service would stop the scheduler and remove the custom domain. Only `wrangler.jsonc` binds `assistant.ynatan.com`. Production requires the verified Durable Object named by the existing `FIELDNOTE_IMPORT_ID` secret. Changing that secret selects a different database.

## Preview and testing

Use Node 22 and `npm ci`. The preview build must come from a clean worktree without production environment files or exported Vite settings. Keep the two preview secrets in a mode-600 JSON file outside the worktree. Generate independent values for `APP_ADMIN_PASSWORD` and `SETTINGS_ENCRYPTION_KEY`. Store the same preview password on its own in a private file for the smoke script. Local Wrangler reads these two values from ignored `.dev.vars`.

1. Run `npm run lint`, `npm run typecheck`, `npm test`, `npm run test:cloudflare` and `npm run build:cloudflare`.
2. For local testing run `npm run dev:cloudflare -- --port 8792`. Set `FIELDNOTE_PREVIEW_PASSWORD_FILE` to the preview password file and run `node cloudflare/smoke.mjs` in another terminal.
3. Ensure the preview R2 bucket exists. Run `npx wrangler deploy --config wrangler.preview.jsonc --secrets-file "$PREVIEW_SECRETS"` using the preview configuration. Run `node cloudflare/smoke.mjs --remote` to exercise the fixed workers.dev host.
4. Review the dashboard and secondary pages on desktop and mobile. The smoke test makes and removes sample items, leaves test chat history and revoked page records, and posts no messages to providers.

All asset requests go through the application gate. Form sessions are stored in SQL. The preview disables provider connections and outbound fetch. Its internal checks require normal authentication. The provider check temporarily uses fictional settings and rolls back its transaction. The picture check writes, reads and removes a fixed sample in private storage.

## Private rehearsal

These steps are for initial provisioning. For a running deployment, skip to [Live releases](#live-releases). Use a new mode-700 directory outside any repository for every snapshot. Never log settings or request bodies. Keep the original encryption key. Its value is necessary to decrypt existing integration credentials.

For this service, `cloudflare/transfer/transfer.cjs` wraps the capture, upload and report steps. Run it from the private directory. Confirm the linked project first. The capture reads the production `fieldnote-assistant` service and uses its original database and attachment paths. The upload targets only the private stage bucket.

```sh
REPO="$PWD"
PRIVATE_DIR="$(mktemp -d)"
export FIELDNOTE_RAILWAY_DIRECTORY="/absolute/path/to/linked/railway/checkout"
(cd "$PRIVATE_DIR" && node "$REPO/cloudflare/transfer/transfer.cjs" capture)
node cloudflare/package-snapshot.mjs "$PRIVATE_DIR"
node cloudflare/private-build.mjs "$PRIVATE_DIR/secrets.json"
(cd "$PRIVATE_DIR" && node "$REPO/cloudflare/transfer/transfer.cjs" upload)
```

After deploying the unrouted Worker and invoking the private import, use `(cd "$PRIVATE_DIR" && node "$REPO/cloudflare/transfer/transfer.cjs" report)`. The checks below explain the transfer and allow a manual review.

1. Use the SQLite online backup API on Railway. Copying the main database file may omit pending WAL transactions. Run integrity and foreign-key checks. Copy the backup to `source/snapshot.db` and each original attachment to `source/<file_name>`. Check every length and SHA-256 hash. Preserve any unreferenced files separately until reconciled.
2. Create a mode-600 `bindings.json` in the private directory with the service's app variables and a fresh random 32-character lowercase hex `FIELDNOTE_IMPORT_ID`. Omit Railway infrastructure variables and `PORT`. Keep authentication mandatory. Set the eventual Cloudflare origin with `PUBLIC_BASE_URL` in the private Wrangler configuration. Do not change callback addresses during rehearsal.
3. Run `node cloudflare/package-snapshot.mjs "$PRIVATE_DIR"`. This validates the backup and produces an import manifest and a secret file with a manifest checksum. Run `node cloudflare/private-build.mjs "$PRIVATE_DIR/secrets.json"`. Only the four named client variables are supplied to Vite. Keep the private bundle out of preview deployments.
4. Upload each referenced file to the private bucket using the corresponding manifest key and upload the manifest to `migration/<import id>/data.json`. Keep public bucket access disabled. Deploy `npx wrangler deploy --config wrangler.private.jsonc --secrets-file "$PRIVATE_DIR/secrets.json"`.
5. Send one `POST /import` to the named `PrivateImport` entry point via a private service binding from the same account. It can only load the pinned snapshot in the staged environment. Read `migration/<import id>/result.json` privately. Check the success flag, table count, row count, picture count, number of encrypted settings and application variable count.
6. The import explicitly preserves SQLite row IDs, column values and pending jobs. It verifies every table with an ordered readback digest, checks foreign keys, decrypts integration settings, and verifies every R2 file. A failed SQL transaction rolls back. Use a fresh import ID for an updated snapshot. Remove the temporary manifest and local secret copies after verification.

The Worker uses a SQL staging queue for new pictures. It writes to private, versioned R2 keys. Failed transfers stay readable from SQL until a later alarm succeeds. A delete revokes access immediately and queues physical deletion. Never enable two production alarm loops.

## Cutover and rollback

- Verify browser access, scoped group chat, private and shared pages, agent responses, media conversion, file retrieval, scheduled reminders and provider delivery. Keep callbacks on Railway during testing. Use a designated test recipient for any authorized outbound test.
- Before the final backup, prepare a maintenance window or an ordered inbound buffer. Drain writes, pause the old reminder and outbound jobs, and keep the Railway service available. Check for in-flight sends before replaying anything. Never run a stale imported queue.
- Repeat the snapshot and import with a new ID. Compare row counts, digests, settings, file hashes and the message and job high-water marks. Keep the two databases isolated.
- After verification, deploy the live configuration described below. On first activation, the Worker updates the connected Sendblue and Twilio callback bases in a single transaction, preserving credentials and callback secrets. Confirm HTTPS and authenticated health. Register the Sendblue receive, line-assigned and line-blocked callbacks and Twilio's inbound SMS POST on the new origin. Retain existing callback paths and tokens. Test a real inbound message and verify one event, one reply and a delivery receipt. Point desktop clients to the new origin.
- For a code-only rollback, keep the live database and use a compatible production release. The private import build is unsafe for this purpose.

## Live releases

Use Cloudflare Workers Builds with the repository root, production branch `main`, build command `npm run build:live` and deploy command `npm run deploy:live`. In the Builds section, check both the Production and Previews Base tabs. Turn off **Builds for Preview branches** even when preview URLs are disabled. GitHub CI typechecks and tests the adapter on pull requests without uploading a preview or using production credentials. The build runs lint, both app and Worker type checks, all test suites, the client build and a dry run against `wrangler.jsonc`. Use a dedicated build token with Workers Scripts edit on the target account and Workers Routes edit limited to `ynatan.com`. Check the token and branch settings before enabling production builds. Keep application credentials out of build variables.

The Worker reads four client values at runtime from `VITE_ALGOLIA_APPLICATION_ID`, `VITE_ALGOLIA_SEARCH_API_KEY`, `VITE_ALGOLIA_AGENT_ID` and `VITE_ALGOLIA_TODO_INDEX`. It supplies them as escaped JSON in the authenticated HTML. Use a search-only key in the client. Keep backend secrets in the Worker and preserve `FIELDNOTE_IMPORT_ID` and `SETTINGS_ENCRYPTION_KEY`. A routine release does not require a new capture or import.

For a manual release, start from a clean checkout on Node 22 with no local environment overrides.

```sh
npm ci
npm run build:live
npm run deploy:live
```

Check sign-in, search, private files and provider callbacks. The same-account `PrivateImport` binding accepts `POST /state` to check activation, the next alarm, the age of the last tick in seconds and the counts recorded at import. These counts describe the snapshot. They stay fixed as live data changes. Production rejects `POST /import`. Neither operation is available on the public URL.

## Retiring Railway and recovering data

Before deleting the old service, disconnect its Git source, verify production and the new webhook registrations, confirm the relay queue is empty and verify an encrypted copy of the SQLite backup, attachments and settings. Old links stop working when the service is removed. Use the Cloudflare origin for all clients and signed callbacks.

During the transition Railway runs `node /data/fieldnote-standby-v1.cjs` from the persistent volume, using a copy of [standby.cjs](../cloudflare/transfer/standby.cjs). Keep the original volume, encryption key, app settings and compatible Node image. The process reads the original integration settings at startup and leaves the application database and scheduler idle.

- With no marker it serves maintenance responses and queues authenticated callbacks in `/data/fieldnote-relay-v1.sqlite`. Protect this volume as sensitive data.
- When `/data/fieldnote-forward-v1` contains `https://assistant.ynatan.com`, it proxies old links and drains callbacks in order. The unauthenticated Railway health check reports `standby` and `forwarding`. Check the row count in `relay` independently. The current release accepts only Twilio signatures for the configured callback URL. Drain delayed legacy callbacks on the migration release before retiring it.
- The original database is a point-in-time backup. A return to Railway is manual. Pause new writes, buffer callbacks and stop the Cloudflare alarm before restoring service. Reconcile all new or changed records, deletions, files, scheduled work, queued events and delivery receipts. Verify credentials, callback bases, file hashes and pending sends. Only then restore the original Node startup command, switch provider endpoints and client routing, and drain the remaining buffer with deduplication. Keep one writer and one scheduler active.
