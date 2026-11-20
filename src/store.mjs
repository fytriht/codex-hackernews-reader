import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { preloadLimit } from './preload.mjs';
import { defaultPrompt, defaultSystemPrompt, effectiveSummaryPrompt, isSummaryPrompt, isSystemPrompt, renderSummaryPrompt } from './summary-prompt.mjs';

export const defaultSummaryModel = 'gpt-6.1-terra';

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
      CREATE TABLE IF NOT EXISTS followup_requests (
        id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, delivered INTEGER NOT NULL DEFAULT 0,
        owner TEXT, lease_until INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS read_sync_accounts (
        account TEXT PRIMARY KEY, enabled INTEGER NOT NULL, generation TEXT NOT NULL,
        lease TEXT, lease_until INTEGER
      );
      CREATE TABLE IF NOT EXISTS account_reads (
        account TEXT NOT NULL, story_id INTEGER NOT NULL, read INTEGER NOT NULL,
        pending TEXT, import_only INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (account, story_id)
      );
      CREATE INDEX IF NOT EXISTS pending_account_reads ON account_reads(account, story_id) WHERE pending IS NOT NULL;
      CREATE TABLE IF NOT EXISTS account_prompts (
        account TEXT PRIMARY KEY, value TEXT NOT NULL, pending TEXT, import_only INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS account_system_prompts (
        account TEXT PRIMARY KEY, value TEXT NOT NULL, pending TEXT
      );
    `);
    this.transaction(() => {
      const columns = this.db.prepare('PRAGMA table_info(runs)').all();
      if (!columns.some(({ name }) => name === 'started_at')) this.db.exec('ALTER TABLE runs ADD COLUMN started_at INTEGER');
      if (!columns.some(({ name }) => name === 'duration_ms')) this.db.exec('ALTER TABLE runs ADD COLUMN duration_ms INTEGER');
      if (!columns.some(({ name }) => name === 'starts_session')) this.db.exec('ALTER TABLE runs ADD COLUMN starts_session INTEGER NOT NULL DEFAULT 0');
      if (!columns.some(({ name }) => name === 'stop_requested')) this.db.exec('ALTER TABLE runs ADD COLUMN stop_requested INTEGER NOT NULL DEFAULT 0');
      if (!columns.some(({ name }) => name === 'background')) this.db.exec('ALTER TABLE runs ADD COLUMN background INTEGER NOT NULL DEFAULT 0');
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

  withReadState(stories, account = '') {
    const lookup = this.db.prepare(`SELECT CASE
      WHEN scoped.read IS NOT NULL THEN scoped.read
      WHEN ? = '' OR NOT EXISTS (SELECT 1 FROM settings WHERE key = 'legacy_read_imported')
        THEN stories.read_at IS NOT NULL
      ELSE 0 END AS read
      FROM stories LEFT JOIN account_reads scoped ON scoped.story_id = stories.id AND scoped.account = ?
      WHERE stories.id = ?`);
    return stories.map((story) => ({ ...story, read: Boolean(lookup.get(account, account, story.id)?.read) }));
  }

  cachedIssue(date, account) {
    const row = this.db.prepare('SELECT stories_json FROM archive_issues WHERE date = ?').get(date);
    return row ? this.withReadState(JSON.parse(row.stories_json), account) : undefined;
  }

  story(id) {
    const row = this.db.prepare('SELECT * FROM stories WHERE id = ?').get(id);
    if (!row) throw new Error('This story is no longer in the list. Refresh the issue.');
    return row;
  }

  setRead(id, read, account = '') {
    this.story(id);
    this.writeRead(id, read, account);
    return { read };
  }

  setReads(ids, read, account = '') {
    return this.transaction(() => {
      const stories = [...new Set(ids)].map((id) => this.story(id));
      const changedIds = [];
      for (const state of this.withReadState(stories, account)) {
        if (state.read === read) continue;
        this.writeRead(state.id, read, account);
        changedIds.push(state.id);
      }
      return { changedIds };
    });
  }

  writeRead(id, read, account) {
    if (!account) {
      this.db.prepare('UPDATE stories SET read_at = ? WHERE id = ?').run(read ? Date.now() : null, id);
      return;
    }
    // A local token lets an upload acknowledge only the value it actually sent.
    this.db.prepare(`INSERT INTO account_reads (account, story_id, read, pending)
      VALUES (?, ?, ?, CASE WHEN EXISTS (SELECT 1 FROM read_sync_accounts WHERE account = ?) THEN ? END)
      ON CONFLICT(account, story_id) DO UPDATE SET
        read = excluded.read, pending = excluded.pending, import_only = 0`)
      .run(account, id, Number(read), account, randomUUID());
  }

  readSyncAccount(account) {
    return this.db.prepare('SELECT * FROM read_sync_accounts WHERE account = ?').get(account);
  }

  saveReadSync(account, enabled) {
    return this.transaction(() => {
      const previous = this.readSyncAccount(account);
      if (Boolean(previous?.enabled) === enabled) return enabled;
      this.db.prepare(`INSERT INTO read_sync_accounts (account, enabled, generation) VALUES (?, ?, ?)
        ON CONFLICT(account) DO UPDATE SET enabled = excluded.enabled, generation = excluded.generation`)
        .run(account, Number(enabled), randomUUID());
      if (!previous) {
        const token = randomUUID();
        const claimed = this.db.prepare("INSERT OR IGNORE INTO settings VALUES ('legacy_read_imported', ?)").run(account);
        if (claimed.changes) {
          this.db.prepare(`INSERT OR IGNORE INTO account_reads (account, story_id, read)
            SELECT ?, id, 1 FROM stories WHERE read_at IS NOT NULL`).run(account);
        }
        this.db.prepare(`UPDATE account_reads SET pending = ?, import_only = 1
          WHERE account = ? AND read = 1`).run(token, account);
      }
      return enabled;
    });
  }

  claimReadSync(account, generation, lease) {
    const now = Date.now();
    return Boolean(this.db.prepare(`UPDATE read_sync_accounts SET lease = ?, lease_until = ?
      WHERE account = ? AND enabled = 1 AND generation = ? AND (lease_until IS NULL OR lease_until < ?)`)
      .run(lease, now + 20_000, account, generation, now).changes);
  }

  releaseReadSync(account, lease) {
    this.db.prepare(`UPDATE read_sync_accounts SET lease = NULL, lease_until = NULL
      WHERE account = ? AND lease = ?`).run(account, lease);
  }

  pendingReads(account, limit) {
    return this.db.prepare(`SELECT story_id AS id, read, pending, import_only FROM account_reads
      WHERE account = ? AND pending IS NOT NULL ORDER BY story_id LIMIT ?`).all(account, limit);
  }

  acceptReadSync(account, generation, lease, sent, states, { sentPrompt, cloudPrompt, sentSystemPrompt, cloudSystemPrompt }) {
    return this.transaction(() => {
      const profile = this.readSyncAccount(account);
      if (!profile?.enabled || profile.generation !== generation || profile.lease !== lease) return false;
      const clear = this.db.prepare(`UPDATE account_reads SET pending = NULL, import_only = 0
        WHERE account = ? AND story_id = ? AND pending = ?`);
      for (const { id, pending } of sent) clear.run(account, id, pending);
      const save = this.db.prepare(`INSERT INTO account_reads (account, story_id, read) VALUES (?, ?, ?)
        ON CONFLICT(account, story_id) DO UPDATE SET read = excluded.read
        WHERE account_reads.pending IS NULL`);
      for (const { id, read } of states) save.run(account, id, Number(read));
      if (cloudPrompt !== undefined) {
        if (sentPrompt?.pending) {
          this.db.prepare('UPDATE account_prompts SET pending = NULL, import_only = 0 WHERE account = ? AND pending = ?')
            .run(account, sentPrompt.pending);
        }
        this.db.prepare(`INSERT INTO account_prompts (account, value) VALUES (?, ?)
          ON CONFLICT(account) DO UPDATE SET value = excluded.value WHERE account_prompts.pending IS NULL`)
          .run(account, cloudPrompt ?? defaultPrompt);
      }
      if (cloudSystemPrompt !== undefined) {
        if (sentSystemPrompt?.pending && cloudSystemPrompt !== null) {
          this.db.prepare('UPDATE account_system_prompts SET pending = NULL WHERE account = ? AND pending = ?')
            .run(account, sentSystemPrompt.pending);
        }
        this.db.prepare(`INSERT INTO account_system_prompts (account, value) VALUES (?, ?)
          ON CONFLICT(account) DO UPDATE SET value = excluded.value WHERE account_system_prompts.pending IS NULL`)
          .run(account, cloudSystemPrompt ?? defaultSystemPrompt);
      }
      return true;
    });
  }

  promptRecord(account) {
    return this.db.prepare('SELECT value, pending, import_only FROM account_prompts WHERE account = ?').get(account);
  }

  legacyPrompt() {
    const saved = this.db.prepare("SELECT value FROM settings WHERE key = 'summary_prompt'").get()?.value;
    return effectiveSummaryPrompt(saved);
  }

  prompt(account = '') {
    const saved = this.promptRecord(account);
    if (saved) return effectiveSummaryPrompt(saved.value);
    const claimed = this.db.prepare("SELECT 1 FROM settings WHERE key = 'legacy_prompt_imported'").get();
    return claimed ? defaultPrompt : this.legacyPrompt();
  }

  importPrompt(account) {
    this.transaction(() => {
      const legacy = this.legacyPrompt();
      if (legacy === defaultPrompt) return;
      const claimed = this.db.prepare("INSERT OR IGNORE INTO settings VALUES ('legacy_prompt_imported', ?)").run(account);
      if (claimed.changes) {
        this.db.prepare('INSERT OR IGNORE INTO account_prompts (account, value, pending, import_only) VALUES (?, ?, ?, 1)')
          .run(account, legacy, randomUUID());
      }
    });
  }

  savePrompt(value, account = '') {
    const prompt = value ?? defaultPrompt;
    if (!isSummaryPrompt(prompt)) {
      throw new Error('Include both {article_url} and {discussion_url}.');
    }
    this.transaction(() => {
      if (account) {
        this.db.prepare("INSERT OR IGNORE INTO settings VALUES ('legacy_prompt_imported', ?)").run(account);
      }
      this.db.prepare(`INSERT INTO account_prompts (account, value, pending) VALUES (?, ?, ?)
        ON CONFLICT(account) DO UPDATE SET value = excluded.value, pending = excluded.pending, import_only = 0`)
        .run(account, prompt, account ? randomUUID() : null);
    });
    return prompt;
  }

  systemPromptRecord(account) {
    return this.db.prepare('SELECT value, pending FROM account_system_prompts WHERE account = ?').get(account);
  }

  systemPrompt(account = '') {
    return this.systemPromptRecord(account)?.value ?? defaultSystemPrompt;
  }

  saveSystemPrompt(value, account = '') {
    if (!isSystemPrompt(value)) throw new Error('Enter a system prompt of at most 6,000 characters.');
    const prompt = value.trim();
    this.db.prepare(`INSERT INTO account_system_prompts (account, value, pending) VALUES (?, ?, ?)
      ON CONFLICT(account) DO UPDATE SET value = excluded.value, pending = excluded.pending`)
      .run(account, prompt, account ? randomUUID() : null);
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

  checkFollowupSession(storyId, threadId) {
    if (this.story(storyId).thread_id !== threadId) throw new Error('This summary has changed. Reopen the story.');
    const runs = this.runs(storyId);
    if (runs.at(-1)?.status === 'running' || !runs.some((run) => run.kind === 'summary' && run.status === 'completed')) {
      throw new Error('Available when Codex finishes the summary.');
    }
  }

  claimFollowup(storyId, threadId, requestId, owner) {
    return this.transaction(() => {
      this.checkFollowupSession(storyId, threadId);
      const previous = this.db.prepare('SELECT * FROM followup_requests WHERE id = ?').get(requestId);
      if (previous && previous.thread_id !== threadId) throw new Error('This message belongs to another session.');
      if (previous?.delivered) return 'delivered';
      if (previous?.lease_until > Date.now()) throw new Error('This message is already being sent.');
      this.db.prepare(`INSERT INTO followup_requests (id, thread_id, owner, lease_until) VALUES (?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, lease_until = excluded.lease_until`)
        .run(requestId, threadId, owner, Date.now() + leaseMs);
      return previous ? 'retry' : 'new';
    });
  }

  renewFollowup(requestId, owner) {
    return this.db.prepare('UPDATE followup_requests SET lease_until = ? WHERE id = ? AND owner = ?')
      .run(Date.now() + leaseMs, requestId, owner).changes > 0;
  }

  settleFollowup(requestId, owner, delivered) {
    this.db.prepare('UPDATE followup_requests SET delivered = ?, owner = NULL, lease_until = 0 WHERE id = ? AND owner = ?')
      .run(Number(delivered), requestId, owner);
  }

  sessionStartRow(id) {
    // Older runs remain stored, but only runs from the current session are shown in Reader.
    return this.db.prepare('SELECT COALESCE(MAX(rowid), 0) AS start FROM runs WHERE story_id = ? AND starts_session = 1').get(id).start;
  }

  runs(id, start = this.sessionStartRow(id)) {
    return this.db.prepare('SELECT * FROM runs WHERE story_id = ? AND rowid >= ? ORDER BY rowid').all(id, start);
  }

  summaryMessages(id) {
    return this.db.prepare(`SELECT events.item_id AS messageId, events.text AS markdown
      FROM events JOIN runs ON runs.id = events.run_id
      WHERE runs.story_id = ? AND runs.rowid >= ? AND runs.kind = 'summary'
        AND runs.status = 'completed' AND events.kind = 'final' ORDER BY events.seq`)
      .all(id, this.sessionStartRow(id));
  }

  insertRun(id, kind, prompt, owner, { requestId = randomUUID(), startsSession = false, background = false } = {}) {
    const startedAt = Date.now();
    this.db.prepare(`INSERT INTO runs (id, story_id, kind, prompt, status, owner, lease_until, started_at, starts_session, background)
      VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)`).run(requestId, id, kind, prompt, owner, startedAt + leaseMs, startedAt, Number(startsSession), Number(background));
    return this.latestRun(id);
  }

  firstSummary(story, owner, account, template, background = false) {
    const prompt = renderSummaryPrompt(template ?? this.prompt(account), story);
    return this.insertRun(story.id, 'summary', prompt, owner, { background });
  }

  preloadCandidates(ids, account) {
    const stories = [...new Set(ids)].map((id) => this.story(id));
    const candidates = this.withReadState(stories, account).filter(({ id, read }) => !read && !this.latestRun(id));
    const { count } = this.db.prepare("SELECT COUNT(*) AS count FROM runs WHERE status = 'running' AND background = 1").get();
    const slots = Math.max(0, preloadLimit - count);
    return { ready: candidates.slice(0, slots), deferred: candidates.slice(slots).map(({ id }) => id) };
  }

  reservePreloads(ids, owner, account, template) {
    return this.transaction(() => {
      const { ready, deferred } = this.preloadCandidates(ids, account);
      const runs = ready.map((story) => this.firstSummary(story, owner, account, template, true));
      return { runs, deferred };
    });
  }

  expiredPreloads() {
    return this.db.prepare("SELECT story_id FROM runs WHERE status = 'running' AND background = 1 AND lease_until < ?").all(Date.now());
  }

  open(id, owner, account = '', template) {
    return this.transaction(() => {
      const story = this.story(id);
      if (!this.withReadState([story], account)[0].read) this.writeRead(id, true, account);
      const existing = this.latestRun(id);
      if (existing) {
        if (existing.background && existing.status === 'running') {
          this.db.prepare('UPDATE runs SET background = 0 WHERE id = ?').run(existing.id);
        }
        return null;
      }
      return this.firstSummary(story, owner, account, template);
    });
  }

  retry(id, failedId, owner, requestId, account = '', template) {
    return this.transaction(() => {
      if (this.db.prepare('SELECT id FROM runs WHERE id = ? AND story_id = ?').get(requestId, id)) return null;
      const failed = this.latestRun(id);
      if (failed?.id !== failedId || !['failed', 'interrupted'].includes(failed.status)) {
        throw new Error('This response has changed. Reload the session.');
      }
      const prompt = failed.kind === 'summary'
        ? renderSummaryPrompt(template ?? this.prompt(account), this.story(id))
        : failed.prompt;
      return this.insertRun(id, failed.kind, prompt, owner, { requestId });
    });
  }

  regenerate(id, previousId, owner, requestId, account = '', template) {
    return this.transaction(() => {
      if (this.db.prepare('SELECT id FROM runs WHERE id = ? AND story_id = ?').get(requestId, id)) return null;
      const latest = this.latestRun(id);
      if (latest?.status === 'running') throw new Error('Wait for Codex to finish before regenerating the summary.');
      const summary = this.runs(id).find((run) => run.kind === 'summary');
      if (!summary || latest.id !== previousId) throw new Error('This summary has changed. Reload the summary.');
      const prompt = renderSummaryPrompt(template ?? this.prompt(account), this.story(id));
      this.db.prepare('UPDATE stories SET thread_id = NULL, thread_error = NULL WHERE id = ?').run(id);
      return this.insertRun(id, 'summary', prompt, owner, { requestId, startsSession: true });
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

  requestStop(storyId, runId) {
    this.db.prepare(`UPDATE runs SET stop_requested = 1
      WHERE story_id = ? AND id = ? AND kind = 'summary' AND status = 'running'`).run(storyId, runId);
  }

  stopRequested(runId) {
    return Boolean(this.db.prepare('SELECT stop_requested FROM runs WHERE id = ?').get(runId)?.stop_requested);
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
      const turns = this.db.prepare(`SELECT id, kind, prompt, status, error, started_at AS startedAt,
        stop_requested AS stopRequested, duration_ms AS durationMs,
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
