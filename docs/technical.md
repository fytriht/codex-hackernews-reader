# Hacker News Reader technical documentation

## Plugin

The local MCP server serves the Reader UI and stores reading state in SQLite. It uses Codex App Server for summaries and account lookup. For summaries, the Reader requests Fast and Medium when the selected model supports them. Otherwise it uses standard speed and the model's default reasoning effort as needed.

From the repository root, run `npm ci` and `npm run dev`, then open [localhost:5173](http://127.0.0.1:5173/). The [prompt editor preview](http://127.0.0.1:5173/prompt-editor.html) uses a sample template that can be edited without a Codex login. Run `npm test` to test the local store and sync logic, and `npm run build` to package the plugin.

## Cloud sync

- The plugin exposes `cloudSyncEnabled` through `settings.read` and `settings.update`. The settings layout opens the prompt editor as an MCP App with app-only tools to read and save the template. For ChatGPT accounts, the plugin reads `workspaceRouting.chatgptAccountId` from Codex App Server's `account/read` response. The switch, cached template, and pending changes are stored locally under the SHA-256 hash of the case-sensitive ID with the `chatgptAccountId:` prefix. Cloud sync requires a runtime that provides this field.
- The Reader requests a sync at startup, when it regains focus, after a local read change, and every 30 seconds while visible. Each story has at most one pending state per account. A successful upload clears that state only if it has not changed since the request began. Failed uploads remain pending.
- The MCP server sends a JSON body to `POST /v1/read-state/sync`. It contains `chatgptAccountId`, up to 100 `queryIds`, and up to 100 `changes`. Each change contains `id`, `read`, and `importOnly`. The Worker returns `states` with an `id` and a boolean `read` for every queried or submitted story. Clients can omit `summaryPrompt` for read status only, send `null` to fetch the template, or send `{ value, importOnly }` to save it and fetch the resulting template.
- The Worker derives the D1 account key from the workspace ID with the same prefix using HMAC-SHA-256. D1 stores the derived key, its associated read states, and the workspace's summary prompt. The workspace ID and template are omitted from application logs. Anyone who knows the workspace ID can query or change synced data. Requests are rate-limited by source and workspace.
- The editor and first-time summaries can fetch the cloud template without uploading changes. A new template is queued in SQLite and sent immediately when possible, then retried by the Reader's normal sync. A template from the old settings panel fills an empty cloud record. Explicit edits overwrite the stored template in the order D1 applies them. If a write succeeds but its response is lost, a retry can overwrite a newer change from another device.
- Apply any pending D1 migrations and update the Worker and plugin together. The new sync protocol requires `chatgptAccountId`. Workspace sync starts with a fresh profile and the switch off. Prior user-based records stay under their existing keys.

## Run the sync service locally

Install the Cloudflare CLI (`cf`) and put a test value for `READ_SYNC_HMAC_KEY` in `cloud-sync/.dev.vars`. Run the following from `cloud-sync`.

```sh
npm ci
cf d1 migrations apply 00000000-0000-4000-8000-000000000001 --local --persist-to .cloudflare/state
cf dev --persist-to .cloudflare/state
```

Set `HN_READ_SYNC_ORIGIN` to the local Worker origin when launching the plugin's MCP server for testing. The local Worker uses a separate D1 database.

## Deploy the sync service

Run these commands from `cloud-sync`. The production D1 ID is configured in [cloudflare.config.ts](../cloud-sync/cloudflare.config.ts). Set `HN_READ_SYNC_D1_ID` when deploying to a different database.

```sh
cf deploy --mode production --dry-run
cf d1 migrations apply <production-database-id>
cf deploy --mode production
```

On the first deployment, pass `--secrets-file <path>` with `READ_SYNC_HMAC_KEY`. Keep that key stable across deployments so the Worker can still find existing records.
