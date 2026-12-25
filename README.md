# Hacker News Reader for Codex

Catch up on the top Hacker News stories in Codex Desktop. This unofficial plugin summarizes articles and their Hacker News discussions and lets you ask follow-up questions in the same Codex chat.

![Hacker News Reader in Codex Desktop with the daily archive, a discussion summary, and the story menu](docs/hn-reader-screenshot.png)

## Read Hacker News in Codex

- **Catch up on Hacker News.** Open **All** for the top 10 stories from each of the last seven daily editions, **Today** for the live top 20, or **Unread** for unread stories from the archive. Click the active view again to scroll back to your selected story.
- **Get the gist.** Select a story to see a summary of the article and its Hacker News discussion as it’s generated. In the story menu, you can stop generation, regenerate the summary, or open the original article or discussion.
- **Read ahead.** In **All** and **Unread**, Reader prepares summaries for the first two unread stories, then the next two below the story you select. Background summaries use your Codex allowance and leave stories unread. In **Today**, opening a story loads its saved summary or starts generating one.
- **Ask follow-up questions.** Type a question in **Ask Codex** at the bottom of a story. Use **Shift+Enter** for a new line. On macOS, press **Enter** or click the send arrow to continue in the summary’s original Codex chat. You can also choose **Open Codex session** from the story menu.
- **Quote a passage.** Select summary text and choose **Add to chat**. Add an optional comment, then press **Enter** or click the checkmark to save. Click the numbered marker in the summary to edit or delete the annotation. Press **Esc** to cancel an edit.
- **Return to a quote.** Click the annotation count in **Ask Codex** to jump to the passage and open its editor. If you’ve selected several passages, choose one from the list. Click the **×** beside the count to remove them all. After sending, click an annotation reference in the Codex reply to revisit the passage.

## Install

You’ll need Codex Desktop, the `codex` CLI on your PATH, and Node.js 22.13 or later. To generate summaries, sign in to Codex with an account that can use your selected model.

Reader generates summaries with full local access. Commands it runs, including during background summaries, can read and write files accessible to your account.

```sh
git clone https://github.com/fytriht/codex-hackernews-reader.git
cd codex-hackernews-reader
npm ci
npm run setup
```

Open **Hacker News Reader** from the Codex sidebar.

## Customize your reading experience

- **Customize summaries.** In **Settings → Summaries**, choose **Summary model**, **Edit system prompt** to change how Reader retrieves sources, or **Edit summary prompt** to change the summary’s language and format. Reader uses the current settings when it generates a summary, including retries.
- **Sync across computers.** Enable **Cloud sync** in **Settings → Reading** on each computer and use the same ChatGPT workspace in Codex. Reader saves read status and prompt edits on your device and starts uploading them immediately. Open Reader on your other computer, or return after five minutes away, to pick up those changes.
