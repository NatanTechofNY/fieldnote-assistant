# Fieldnote on Cloudflare

This adapter keeps SQLite authoritative. It has a separate entry point from the Node server. Railway can keep running during a rehearsal.

## Isolation

| Feature | Preview | Private stage | Live after cutover |
| --- | --- | --- | --- |
| Host | Password-protected workers.dev | No public route or preview URL | assistant.ynatan.com |
| Data | Sample records and a separate R2 bucket | Verified snapshot and private files | Final synchronized copy |
| Background work | Simulated, wakes briefly after activity | Disabled | One Durable Object alarm |
| Provider access | Disabled, fixed fixtures only | Disabled during normal staging | Original integrations |

The two Wrangler configurations have different script names, Durable Object namespaces, asset directories and R2 buckets. Neither configuration adds a DNS record. The staging configuration has no schedules. Production requires an explicit configuration change and an imported database with a verification marker. Never set the preview script's stage to production.

## Preview and testing

Use Node 22 and `npm ci`. The preview build must come from a clean worktree without production environment files or exported Vite settings. Keep the two preview secrets in a mode-600 JSON file outside the worktree. Generate independent values for `APP_ADMIN_PASSWORD` and `SETTINGS_ENCRYPTION_KEY`. Store the same preview password on its own in a private file for the smoke script. Local Wrangler reads these two values from ignored `.dev.vars`.

1. Run `npm run lint`, `npm run typecheck`, `npm test`, `npm run test:cloudflare` and `npm run build:cloudflare`.
2. For local testing run `npm run dev:cloudflare -- --port 8792`. Set `FIELDNOTE_PREVIEW_PASSWORD_FILE` to the preview password file and run `node cloudflare/smoke.mjs` in another terminal.
3. Ensure the preview R2 bucket exists. Run `npx wrangler deploy --secrets-file "$PREVIEW_SECRETS"` using the preview configuration. Run `node cloudflare/smoke.mjs --remote` to exercise the fixed workers.dev host.
4. Review the dashboard and secondary pages on desktop and mobile. The smoke test makes and removes sample items, leaves test chat history and revoked page records, and posts no messages to providers.

All asset requests go through the application gate. Form sessions are stored in SQL. The preview disables provider connections and outbound fetch. Its internal checks require normal authentication. The provider check temporarily uses fictional settings and rolls back its transaction. The picture check writes, reads and removes a fixed sample in private storage.

## Private rehearsal

Use a new mode-700 directory outside any repository for every snapshot. Never log settings or request bodies. Keep the original encryption key. Its value is necessary to decrypt existing integration credentials.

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
5. Invoke the named `PrivateImport` entry point once via a private service binding from the same account. It only accepts POST and can only load the pinned snapshot. Read `migration/<import id>/result.json` privately. Check the success flag, table count, row count, picture count, number of encrypted settings and application variable count.
6. The import explicitly preserves SQLite row IDs, column values and pending jobs. It verifies every table with an ordered readback digest, checks foreign keys, decrypts integration settings, and verifies every R2 file. A failed SQL transaction rolls back. Use a fresh import ID for an updated snapshot. Remove the temporary manifest and local secret copies after verification.

The Worker uses a SQL staging queue for new pictures. It writes to private, versioned R2 keys. Failed transfers stay readable from SQL until a later alarm succeeds. A delete revokes access immediately and queues physical deletion. Never enable two production alarm loops.

## Cutover and rollback

- Verify browser access, scoped group chat, private and shared pages, agent responses, media conversion, file retrieval, scheduled reminders and provider delivery. Keep callbacks on Railway during testing. Use a designated test recipient for any authorized outbound test.
- Before the final backup, prepare a maintenance window or an ordered inbound buffer. Drain writes, pause the old reminder and outbound jobs, and keep the Railway service available. Check for in-flight sends before replaying anything. Never run a stale imported queue.
- Repeat the snapshot and import with a new ID. Compare row counts, digests, settings, file hashes and the message and job high-water marks. Keep the two databases isolated.
- Only after verification, set the private deployment stage to `production` and add a custom-domain route for `assistant.ynatan.com`. Confirm HTTPS and authenticated health. Update both the registered provider URLs and the stored callback bases without rotating the shared secrets. Check delivery receipts, deduplication and the first alarm. Preserve old Railway links and update the desktop server URL.
- Before new writes, rollback can restore the original routing, webhooks and scheduler. After new writes, first freeze the Cloudflare writer and reconcile new records and delivery receipts back to Railway. Never blindly re-enable both senders.
