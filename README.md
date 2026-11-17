# Hacker News Reader for Codex

Catch up on the top Hacker News stories in Codex Desktop. This unofficial plugin summarizes articles and their Hacker News discussions and lets you ask follow-up questions in the same Codex chat.

![Hacker News Reader in Codex Desktop with the daily archive, a discussion summary, and the story menu](docs/hn-reader-screenshot.png)

## Read Hacker News in Codex

- **Catch up on Hacker News.** Open **All** for the top 10 stories from each of the last seven daily editions, **Today** for the live top 20, or **Unread** for unread stories from the archive.
- **Get the gist.** Select a story to see a summary of the article and its Hacker News discussion as it’s generated. Open the original article or discussion from the story menu.
- **Ask follow-up questions.** Reader archives a summary's Codex chat after generation. On macOS, choose **Open Codex session** from the story menu to restore the chat and continue it in Codex.

## Install

You’ll need Codex Desktop, the `codex` CLI on your PATH, and Node.js 22.13 or later. To generate summaries, sign in to Codex with an account that can use your selected model.

```sh
git clone https://github.com/fytriht/codex-hackernews-reader.git
cd codex-hackernews-reader
npm ci
npm run setup
```

Open **Hacker News Reader** from the Codex sidebar.

## Customize your reading experience

- **Change the summary language or format.** Summaries default to Simplified Chinese. In the plugin’s **Settings → Summaries**, choose **Edit summary prompt** to customize them or **Summary model** to pick a model.
- **Sync across computers.** Enable **Cloud sync** in the plugin’s **Settings → Reading** on each computer and use the same ChatGPT workspace in Codex. Read status and the summary prompt are shared within the workspace.
