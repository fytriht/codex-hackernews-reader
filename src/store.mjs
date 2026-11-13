import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const defaultPrompt = '请阅读 {article_url} 和 {discussion_url}，用简体中文总结原文与 Hacker News 讨论。区分原文结论和评论者观点，附上关键来源链接，并说明哪些来源无法读取。提到 Hacker News 时使用全称。';
export const defaultSummaryModel = 'gpt-6.1-terra';
const previousDefaults = new Set([
  '请阅读 {article_url} 和 {discussion_url}，用简体中文总结原文与 HN 讨论。区分原文结论和评论者观点，附上关键来源链接，并说明哪些来源无法读取。',
  'Read {article_url} and {discussion_url}. Summarize the article and the HN discussion in Simplified Chinese. Distinguish the article’s conclusions from commenters’ opinions, link to key sources, and note which sources you could not read.',
  '请阅读 {帖子链接} 和 {评论链接}，用简体中文总结原文与 HN 讨论。区分原文结论和评论者观点，附上关键来源链接，并说明哪些来源无法读取。',
]);
const articleTokens = ['{article_url}', '{帖子链接}'];
const discussionTokens = ['{discussion_url}', '{评论链接}'];

const leaseMs = 30_000;

export class ReaderStore {
  constructor(file) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS stories (
        id INTEGER PRIMARY KEY, title TEXT NOT NULL, url TEXT NOT NULL, discussion_url TEXT NOT NULL,
        read_at INTEGER, thread_id TEXT UNIQUE, thread_error TEXT
      );
      CREATE TABLE IF NOT EXISTS archive_issues (
        date TEXT PRIMARY KEY, stories_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, story_id INTEGER NOT NULL REFERENCES stories(id),
        kind TEXT NOT NULL, prompt TEXT NOT NULL, status TEXT NOT NULL,
        owner TEXT, lease_until INTEGER, turn_id TEXT, error TEXT
      );
      CREATE INDEX IF NOT EXISTS runs_by_story ON runs(story_id);
      CREATE UNIQUE INDEX IF NOT EXISTS one_active_run ON runs(story_id) WHERE status = 'running';
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES runs(id),
        item_id TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_by_run ON events(run_id, item_id);
      CREATE TABLE IF NOT EXISTS run_progress (
        seq INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id),
        item_id TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
        UNIQUE(run_id, item_id)
      );
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    this.transaction(() => {
      const columns = this.db.prepare('PRAGMA table_info(runs)').all();
      if (!columns.some(({ name }) => name === 'started_at')) this.db.exec('ALTER TABLE runs ADD COLUMN started_at INTEGER');
      if (!columns.some(({ name }) => name === 'duration_ms')) this.db.exec('ALTER TABLE runs ADD COLUMN duration_ms INTEGER');
      if (!columns.some(({ name }) => name === 'starts_session')) this.db.exec('ALTER TABLE runs ADD COLUMN starts_session INTEGER NOT NULL DEFAULT 0');
    });
  }

  transaction(fn, mode = 'IMMEDIATE') {
    this.db.exec(`BEGIN ${mode}`);
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  addIssue(stories, date) {
    const upsert = this.db.prepare(`INSERT INTO stories (id, title, url, discussion_url) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET title = excluded.title, url = excluded.url, discussion_url = excluded.discussion_url
      RETURNING read_at`);
    return this.transaction(() => {
      const rows = stories.map((story) => ({
        ...story, read: upsert.get(story.id, story.title, story.url, story.discussionUrl).read_at !== null,
      }));
      if (date && stories.length) {
        this.db.prepare(`INSERT INTO archive_issues (date, stories_json) VALUES (?, ?)
          ON CONFLICT(date) DO UPDATE SET stories_json = excluded.stories_json`).run(date, JSON.stringify(stories));
      }
      return rows;
    });
  }

  withReadState(stories) {
    const lookup = this.db.prepare('SELECT read_at FROM stories WHERE id = ?');
    return stories.map((story) => ({ ...story, read: lookup.get(story.id)?.read_at != null }));
  }

  cachedIssue(date) {
    const row = this.db.prepare('SELECT stories_json FROM archive_issues WHERE date = ?').get(date);
    return row ? this.withReadState(JSON.parse(row.stories_json)) : undefined;
  }

  story(id) {
    const row = this.db.prepare('SELECT * FROM stories WHERE id = ?').get(id);
    if (!row) throw new Error('This story is no longer in the list. Refresh the issue.');
    return row;
  }

  setRead(id, read) {
    const result = this.db.prepare('UPDATE stories SET read_at = ? WHERE id = ?').run(read ? Date.now() : null, id);
    if (!result.changes) throw new Error('This story is no longer in the list. Refresh the issue.');
    return { read };
  }

  prompt() {
    const saved = this.db.prepare("SELECT value FROM settings WHERE key = 'summary_prompt'").get()?.value;
    return !saved || previousDefaults.has(saved) ? defaultPrompt : saved;
  }

  savePrompt(value) {
    const prompt = value ?? defaultPrompt;
    if (!articleTokens.some((token) => prompt.includes(token)) || !discussionTokens.some((token) => prompt.includes(token))) {
      throw new Error('Include both {article_url} and {discussion_url}.');
    }
    this.db.prepare("INSERT INTO settings VALUES ('summary_prompt', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(prompt);
    return prompt;
  }

  summaryModel() {
    return this.db.prepare("SELECT value FROM settings WHERE key = 'summary_model'").get()?.value ?? defaultSummaryModel;
  }

  saveSummaryModel(model) {
    this.db.prepare("INSERT INTO settings VALUES ('summary_model', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(model);
    return model;
  }

  latestRun(id) {
    return this.db.prepare('SELECT * FROM runs WHERE story_id = ? ORDER BY rowid DESC LIMIT 1').get(id);
  }

  sessionStartRow(id) {
    // Older runs remain stored, but only runs from the current session are shown in Reader.
    return this.db.prepare('SELECT COALESCE(MAX(rowid), 0) AS start FROM runs WHERE story_id = ? AND starts_session = 1').get(id).start;
  }

  runs(id, start = this.sessionStartRow(id)) {
    return this.db.prepare('SELECT * FROM runs WHERE story_id = ? AND rowid >= ? ORDER BY rowid').all(id, start);
  }

  insertRun(id, kind, prompt, owner, requestId = randomUUID(), startsSession = false) {
    const startedAt = Date.now();
    this.db.prepare(`INSERT INTO runs (id, story_id, kind, prompt, status, owner, lease_until, started_at, starts_session)
      VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?)`).run(requestId, id, kind, prompt, owner, startedAt + leaseMs, startedAt, Number(startsSession));
    return this.latestRun(id);
  }

  open(id, owner) {
    return this.transaction(() => {
      const story = this.story(id);
      this.db.prepare('UPDATE stories SET read_at = COALESCE(read_at, ?) WHERE id = ?').run(Date.now(), id);
      if (this.latestRun(id)) return null;
      const prompt = this.prompt().replace(/\{(?:article_url|discussion_url|帖子链接|评论链接)\}/g, (variable) => (
        articleTokens.includes(variable) ? story.url : story.discussion_url
      ));
      return this.insertRun(id, 'summary', prompt, owner);
    });
  }

  retry(id, failedId, owner, requestId) {
    return this.transaction(() => {
      if (this.db.prepare('SELECT id FROM runs WHERE id = ? AND story_id = ?').get(requestId, id)) return null;
      const failed = this.latestRun(id);
      if (failed?.id !== failedId || !['failed', 'interrupted'].includes(failed.status)) {
        throw new Error('This response has changed. Reload the session.');
      }
      return this.insertRun(id, failed.kind, failed.prompt, owner, requestId);
    });
  }

  regenerate(id, previousId, owner, requestId) {
    return this.transaction(() => {
      if (this.db.prepare('SELECT id FROM runs WHERE id = ? AND story_id = ?').get(requestId, id)) return null;
      const latest = this.latestRun(id);
      if (latest?.status === 'running') throw new Error('Wait for Codex to finish before regenerating the summary.');
      const summary = this.runs(id).find((run) => run.kind === 'summary');
      if (!summary || latest.id !== previousId) throw new Error('This summary has changed. Reload the summary.');
      this.db.prepare('UPDATE stories SET thread_id = NULL, thread_error = NULL WHERE id = ?').run(id);
      return this.insertRun(id, 'summary', summary.prompt, owner, requestId, true);
    });
  }

  attachThread(run, threadId) {
    return this.transaction(() => {
      if (!this.owns(run)) throw new Error('This response is being recovered. Reload the session.');
      const result = this.db.prepare('UPDATE stories SET thread_id = ? WHERE id = ? AND thread_id IS NULL').run(threadId, run.story_id);
      if (!result.changes) throw new Error('This story already has a session.');
    });
  }

  setThreadError(id, threadId, message) {
    this.db.prepare('UPDATE stories SET thread_error = ? WHERE id = ? AND thread_id = ?').run(message, id, threadId);
  }

  owns(run) {
    return Boolean(this.db.prepare("SELECT 1 FROM runs WHERE id = ? AND owner = ? AND status = 'running'").get(run.id, run.owner));
  }

  renew(run) {
    this.db.prepare("UPDATE runs SET lease_until = ? WHERE id = ? AND owner = ? AND status = 'running'")
      .run(Date.now() + leaseMs, run.id, run.owner);
  }

  claimExpired(id, owner) {
    return this.db.prepare(`UPDATE runs SET owner = ?, lease_until = ?
      WHERE story_id = ? AND status = 'running' AND lease_until < ? RETURNING *`)
      .get(owner, Date.now() + leaseMs, id, Date.now());
  }

  bindTurn(run, turnId) {
    this.db.prepare('UPDATE runs SET turn_id = ? WHERE id = ? AND owner = ?').run(turnId, run.id, run.owner);
  }

  record(runId, itemId, kind, text) {
    if (!text && kind === 'delta') return;
    if (kind === 'delta') {
      this.db.prepare("INSERT INTO events (run_id, item_id, kind, text) VALUES (?, ?, 'delta', ?)").run(runId, itemId, text);
      return;
    }
    this.transaction(() => {
      const final = this.db.prepare("SELECT text FROM events WHERE run_id = ? AND item_id = ? AND kind = 'final'").get(runId, itemId);
      if (final?.text === text) return;
      this.db.prepare('DELETE FROM events WHERE run_id = ? AND item_id = ?').run(runId, itemId);
      this.db.prepare('INSERT INTO events (run_id, item_id, kind, text) VALUES (?, ?, ?, ?)').run(runId, itemId, kind, text);
    });
  }

  rejectOutput(run, error) {
    this.transaction(() => {
      if (!this.owns(run)) throw new Error('This response is being recovered.');
      this.db.prepare('UPDATE runs SET error = ? WHERE id = ?').run(error, run.id);
      const items = this.db.prepare('SELECT DISTINCT item_id FROM events WHERE run_id = ?').all(run.id);
      this.db.prepare('DELETE FROM events WHERE run_id = ?').run(run.id);
      const remove = this.db.prepare("INSERT INTO events (run_id, item_id, kind, text) VALUES (?, ?, 'remove', '')");
      for (const { item_id } of items) remove.run(run.id, item_id);
      this.db.prepare('DELETE FROM run_progress WHERE run_id = ?').run(run.id);
    });
  }

  recordProgress(runId, itemId, kind, text, append = false) {
    if (!text) return;
    this.db.prepare(`INSERT INTO run_progress (run_id, item_id, kind, text) VALUES (?, ?, ?, ?)
      ON CONFLICT(run_id, item_id) DO UPDATE SET text = CASE WHEN ? THEN run_progress.text || excluded.text ELSE excluded.text END`)
      .run(runId, itemId, kind, text, Number(append));
  }

  finish(run, status, error = null, finishedAt = Date.now()) {
    this.db.prepare(`UPDATE runs SET status = ?, error = ?, owner = NULL, lease_until = NULL,
      duration_ms = MAX(0, ? - started_at) WHERE id = ? AND owner = ? AND status = 'running'`)
      .run(status, error, finishedAt, run.id, run.owner);
  }

  conversation(id, after = 0) {
    return this.transaction(() => {
      const story = this.story(id);
      const start = this.sessionStartRow(id);
      const turns = this.db.prepare(`SELECT id, kind, prompt, status, error, duration_ms AS durationMs,
        CASE WHEN status = 'completed' THEN started_at + duration_ms END AS completedAt FROM runs
        WHERE story_id = ? AND rowid >= ? ORDER BY rowid`).all(id, start);
      const events = this.db.prepare(`SELECT seq, run_id AS runId, item_id AS itemId, events.kind, text FROM events
        JOIN runs ON events.run_id = runs.id WHERE runs.story_id = ? AND runs.rowid >= ? AND seq > ? ORDER BY seq`).all(id, start, after);
      const progress = this.db.prepare(`SELECT run_id AS runId, item_id AS itemId, run_progress.kind, text FROM run_progress
        JOIN runs ON run_progress.run_id = runs.id WHERE runs.story_id = ? AND runs.rowid >= ? ORDER BY seq`).all(id, start);
      return { threadId: story.thread_id, error: story.thread_error, turns, events, progress, cursor: events.at(-1)?.seq ?? after };
    }, 'DEFERRED');
  }
}
