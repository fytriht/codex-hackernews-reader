# Hacker News Reader for Codex

An unofficial Codex Desktop plugin for browsing the daily Hacker News top 10. Open a story to get a streaming summary of the article and its discussion, then continue in the same Codex chat to ask follow-up questions.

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
- In the **Hacker News Reader** plugin details, open **Settings** and choose **Summary model**. The default is GPT-6.1 Terra. The choice applies to first-time summaries, regenerations, and retries. Each summary keeps the model it started with. The reader uses Fast and Medium when the selected model supports them, otherwise it uses standard speed and the model's default reasoning effort as needed.
- On macOS, select **Open Codex session** after the summary finishes to ask follow-up questions in the same chat.

## Preview in a browser

After `npm ci`, run `npm run dev` and open [localhost:5173](http://127.0.0.1:5173/). The preview uses sample stories and summaries and requires no Codex login.
