# Hacker News Reader technical documentation

## Plugin

The local MCP server serves the Reader UI and stores reading state in SQLite. It uses Codex App Server for summaries and account lookup. For summaries, the Reader requests Fast and Medium when the selected model supports them. Otherwise it uses standard speed and the model's default reasoning effort as needed.

From the repository root, run `npm ci` and `npm run dev`, then open [localhost:5173](http://127.0.0.1:5173/). The [system prompt editor](http://127.0.0.1:5173/system-prompt-editor.html) and [summary prompt editor](http://127.0.0.1:5173/prompt-editor.html) can be previewed without a Codex login. Run `npm test` to test the local store and sync logic, and `npm run build` to package the plugin.

## Cloud sync

- The plugin exposes `cloudSyncEnabled` through `settings.read` and `settings.update`. The two prompt editors use app-only tools to read and save their respective values. The plugin reads `workspaceRouting.chatgptAccountId` from Codex App Server's `account/read` response. The switch, cached prompts, and pending changes are stored locally under the SHA-256 hash of the case-sensitive ID with the `chatgptAccountId:` prefix. Cloud sync requires a runtime that provides this field.
- Reader pulls read states and prompts once the initial editions have loaded, and again when it returns after at least five minutes away. Refreshing editions and staying open do not trigger cloud sync.
- The MCP server starts an upload as soon as it saves a read or prompt change locally. If an upload is in progress for the workspace, the next request sends the latest pending values once it finishes. A successful upload acknowledges only the version it sent. A failed exchange gets one silent retry after two seconds. After a second failure, Reader displays the warning and leaves changes queued for the next sync.
- The MCP server sends a JSON body to `POST /v1/read-state/sync` with `chatgptAccountId`, up to 100 `queryIds`, and up to 100 `changes`. Each change contains `id`, `read`, and `importOnly`. The Worker returns `states` for every queried or submitted story. For either optional prompt field, `null` fetches the saved value and omission skips the field. Send `summaryPrompt: { value, importOnly }` or `systemPrompt: { value }` to save a prompt and fetch the resulting value.
- The Worker derives the D1 account key from the workspace ID with the same prefix using HMAC-SHA-256. D1 stores the two prompts and read states under the derived key. The workspace ID and prompts are omitted from application logs. Anyone who knows the workspace ID can query or change synced data. Requests are rate-limited by source and workspace.
- Opening a prompt editor can fetch the current cloud value without uploading pending changes. Summary generation, including preloads and retries, uses the prompts saved on the device. A summary template from the old settings panel fills an empty cloud record. Explicit edits take effect in the order D1 applies them. If a write succeeds but its response is lost, a retry can overwrite a newer change from another device.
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
