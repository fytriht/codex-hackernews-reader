# Hacker News Reader for Codex

An unofficial Codex Desktop plugin for browsing the daily Hacker News top 10. Open a story to get a streaming summary of the article and its discussion, then continue in the same Codex chat to ask follow-up questions.

![Hacker News Reader in Codex Desktop, showing archived stories alongside a story and discussion summary](docs/hn-reader-screenshot.png)

## Install

You'll need Codex Desktop, the `codex` CLI on your PATH, and Node.js 22.13 or later. Live summaries require a signed-in Codex account with access to the selected summary model.

Clone this repository and run these commands from its root:

```sh
npm ci
npm run build
codex plugin marketplace add .
codex plugin add hn-reader@hn-reader-local
```

Open **Hacker News Reader** from the Codex sidebar.

## Read and follow up

- Use **Today** for the live top 10 or **Archive** for the latest seven daily editions. The reader remembers which stories you've opened.
- Select a story to summarize its article and discussion. Summaries are in Simplified Chinese by default. Edit **Summary prompt** in settings to change the language or focus for new summaries. Keep `{article_url}` and `{discussion_url}` in the prompt.
- In the **Hacker News Reader** plugin details, open **Settings** and choose **Summary model**. The default is GPT-6.1 Terra. The choice applies to first-time summaries, regenerations, and retries. Each summary keeps the model it started with.
- On macOS, select **Open Codex session** after the summary finishes to ask follow-up questions in the same chat.

## Sync read status

Open **Cloud sync** in the plugin's **Settings** on each computer and use the same ChatGPT account in Codex. The switch is off by default. The Reader checks for changes when it opens or regains focus and every 30 seconds while visible. Local changes made offline sync when the connection returns.

Cloud sync requires a Codex version that returns your ChatGPT user ID. It sends that ID, story IDs, and read or unread status to Cloudflare. Anyone who knows your user ID can read or change the synced status.

If you used the previous version of cloud sync, turn it on again on each device to start a fresh sync profile. On first enable, local reads under the current profile are imported where cloud records are missing.

## Development

See the [technical documentation](docs/technical.md) for the browser preview, cloud sync implementation, and deployment.
