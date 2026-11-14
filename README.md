# Hacker News Reader for Codex

An unofficial Codex Desktop plugin for browsing the daily Hacker News top 10. Open a story to get a streaming summary of the article and its discussion, then continue in the same Codex chat to ask follow-up questions.

![Hacker News Reader in Codex Desktop, showing archived stories alongside a story and discussion summary](docs/hn-reader-screenshot.png)

## Install

You'll need Codex Desktop, the `codex` CLI on your PATH, and Node.js 22.13 or later. Live summaries require a signed-in Codex account with access to the selected summary model.

Clone this repository and run these commands from its root:

```sh
npm ci
npm run setup
```

Open **Hacker News Reader** from the Codex sidebar.

## Read and follow up

- Use **Today** for the live top 10 or **Archive** for the latest seven daily editions. The reader remembers which stories you've opened.
- Select a story to summarize its article and discussion. Summaries are in Simplified Chinese by default. To customize new summaries, open the **Hacker News Reader** plugin details and choose **Settings → Summaries → Edit summary prompt**. Keep `{article_url}` and `{discussion_url}` in the template. To reset, choose **Restore default** and then **Save prompt**.
- In the **Hacker News Reader** plugin details, open **Settings** and choose **Summary model**. The default is GPT-6.1 Terra. The choice applies to first-time summaries, regenerations, and retries. Each summary keeps the model it started with.
- On macOS, select **Open Codex session** after the summary finishes to ask follow-up questions in the same chat.

## Sync read status and the summary prompt

Open **Cloud sync** in the plugin's **Settings** on each computer and select the same ChatGPT workspace in Codex. The switch is off by default. The Reader checks for changes when it opens or regains focus and every 30 seconds while visible. Local changes made offline sync when the connection returns.

Cloud sync requires a Codex version that returns your ChatGPT workspace ID. It sends that ID, story IDs, read or unread status, and the summary prompt to Cloudflare. Members with sync enabled in the same workspace share this data. Anyone who knows the workspace ID can read or change the synced data, so keep private information out of the template.

After upgrading from user-based sync, turn on cloud sync again. Workspace sync starts with a fresh profile. On first sync, local reads in the current profile and any eligible template from the old Reader settings panel fill in missing cloud values. If a prompt already exists in the cloud, the Reader uses that version.

## Development

Run `npm run bump` to increment the patch version in `package.json`, `package-lock.json`, and the plugin manifest. Run `npm run setup` to build and install the current version locally.

See the [technical documentation](docs/technical.md) for the browser preview, cloud sync implementation, and deployment.
