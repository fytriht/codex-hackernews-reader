import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import worker from '../cloud-sync/worker.mjs';
import { ReaderReadSync } from '../src/read-sync.mjs';
import { ReaderStore } from '../src/store.mjs';
import { defaultPrompt, defaultSystemPrompt } from '../src/summary-prompt.mjs';

const story = { id: 42, title: 'Story', url: 'https://example.com/', discussionUrl: 'https://news.ycombinator.com/item?id=42' };
const endpoint = 'https://reader.example/v1/read-state/sync';
const testAccountId = '3f9d8a1e-2b7c-4012-9345-4a5b6c7d8e9f';

function setup(t, request) {
  const dir = mkdtempSync(join(tmpdir(), 'hn-read-sync-'));
  const store = new ReaderStore(join(dir, 'reader.sqlite3'));
  t.after(() => {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.addIssue([story]);
  const codex = { chatgptAccountId: testAccountId, async readChatgptAccountId() { return this.chatgptAccountId; } };
  const sync = new ReaderReadSync(store, codex, endpoint, request);
  return { store, sync, codex };
}

function cloud() {
  const reads = new Map();
  let calls = 0;
  return {
    get calls() { return calls; },
    request: async (url, { body }) => {
      assert.equal(url, endpoint);
      calls++;
      const { chatgptAccountId, queryIds, changes, summaryPrompt, systemPrompt, ...extra } = JSON.parse(body);
      assert.equal(chatgptAccountId, testAccountId);
      assert.equal(summaryPrompt, null);
      assert.equal(systemPrompt, null);
      assert.deepEqual(extra, {});
      const ids = new Set(queryIds);
      for (const { id, read, importOnly } of changes) {
        const key = `${chatgptAccountId}:${id}`;
        if (!importOnly || !reads.has(key)) reads.set(key, read);
        ids.add(id);
      }
      return Response.json({ states: [...ids].map((id) => ({ id, read: reads.get(`${chatgptAccountId}:${id}`) ?? false })) });
    },
  };
}

test('two devices sync in both directions, import only once and preserve a cloud unread', async (t) => {
  const remote = cloud();
  const a = setup(t, remote.request);
  const b = setup(t, remote.request);
  const account = await a.sync.account();
  b.store.setRead(story.id, true);
  assert.deepEqual((await b.sync.sync([story.id])).states, [{ id: story.id, read: true }]);
  assert.equal(remote.calls, 0);

  a.sync.setEnabled(account, true);
  a.store.open(story.id, 'summary-worker', account.key);
  assert.deepEqual((await a.sync.sync([story.id])).states, [{ id: story.id, read: true }]);
  a.store.setRead(story.id, false, account.key);
  await a.sync.sync([story.id]);
  b.sync.setEnabled(await b.sync.account(), true);
  assert.deepEqual((await b.sync.sync([story.id])).states, [{ id: story.id, read: false }]);
  b.store.setRead(story.id, true, account.key);
  await b.sync.sync([story.id]);
  assert.deepEqual((await a.sync.sync([story.id])).states, [{ id: story.id, read: true }]);

  b.sync.setEnabled(account, false);
  b.store.setRead(story.id, false, account.key);
  const calls = remote.calls;
  assert.deepEqual((await b.sync.sync([story.id])).states, [{ id: story.id, read: false }]);
  assert.equal(remote.calls, calls);
  b.sync.setEnabled(account, true);
  await b.sync.sync([story.id]);
  assert.deepEqual((await a.sync.sync([story.id])).states, [{ id: story.id, read: false }]);

  b.codex.chatgptAccountId = testAccountId.toUpperCase();
  const other = await b.sync.account();
  assert.notEqual(other.key, account.key);
  b.sync.setEnabled(other, true);
  assert.deepEqual(b.store.pendingReads(other.key, 10), []);
});

test('bulk read changes are atomic, sync normally and can restore just the changed stories', async (t) => {
  const remote = cloud();
  const a = setup(t, remote.request);
  const b = setup(t, remote.request);
  const alreadyRead = { ...story, id: 43 };
  const ids = [story.id, alreadyRead.id];
  const account = await a.sync.account();
  for (const device of [a, b]) {
    device.store.addIssue([alreadyRead]);
    device.sync.setEnabled(account, true);
  }
  a.store.setRead(alreadyRead.id, true, account.key);
  assert.throws(() => a.store.setReads([story.id, 44], true, account.key), /no longer in the list/);
  assert.equal(a.store.withReadState([story], account.key)[0].read, false);

  const { changedIds } = a.store.setReads([...ids, story.id], true, account.key);
  assert.deepEqual(changedIds, [story.id]);
  assert.deepEqual(a.store.setReads(ids, true, account.key).changedIds, []);
  await a.sync.sync(ids);
  assert.deepEqual((await b.sync.sync(ids)).states, ids.map((id) => ({ id, read: true })));

  a.store.setReads(changedIds, false, account.key);
  await a.sync.sync(ids);
  assert.deepEqual((await b.sync.sync(ids)).states, [
    { id: story.id, read: false }, { id: alreadyRead.id, read: true },
  ]);
});

function workerRequest(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  for (const file of ['0001_read_state.sql', '0002_summary_prompts.sql', '0003_system_prompts.sql']) {
    db.exec(readFileSync(new URL(`../cloud-sync/migrations/${file}`, import.meta.url), 'utf8'));
  }
  const all = (sql, params) => ({ results: db.prepare(sql).all(...params) });
  const env = {
    DB: {
      prepare: (sql) => ({ bind: (...params) => ({ all: () => all(sql, params) }) }),
      batch(statements) {
        db.exec('BEGIN');
        try {
          const results = statements.map((statement) => statement.all());
          db.exec('COMMIT');
          return results;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
    },
    READ_SYNC_HMAC_KEY: 'test-sync-key',
    SOURCE_LIMIT: { limit: () => ({ success: true }) },
    ACCOUNT_LIMIT: { limit: () => ({ success: true }) },
  };
  return (url, init) => worker.fetch(new Request(url, init), env);
}

test('the Worker requires a workspace ID', async (t) => {
  const request = workerRequest(t);
  const oldClient = await request(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId: testAccountId, queryIds: [story.id], changes: [] }),
  });
  assert.equal(oldClient.status, 400);
});

test('legacy prompt imports without replacing a cloud template, and resets sync to the same account', async (t) => {
  const request = workerRequest(t);
  const a = setup(t, request);
  const b = setup(t, request);
  const account = await a.sync.account();
  const setLegacy = (store, value) => store.db.prepare("INSERT INTO settings VALUES ('summary_prompt', ?)").run(value);
  const migrated = 'Summarize {article_url} and {discussion_url} in English.';
  const stale = 'Read {帖子链接} and {评论链接} in Spanish.';
  setLegacy(a.store, migrated);
  setLegacy(b.store, stale);
  assert.equal(a.store.prompt(account.key), migrated);
  a.sync.setEnabled(account, true);
  assert.equal((await a.sync.sync([story.id])).error, '');
  assert.equal(a.store.promptRecord(account.key).pending, null);

  assert.equal(await b.sync.readPrompt(account), stale);
  b.sync.setEnabled(account, true);
  assert.equal(await b.sync.readPrompt(account), migrated);
  assert.equal(b.store.promptRecord(account.key), undefined, 'settings reads do not mutate SQLite');
  await b.sync.sync([]);
  assert.equal(b.store.prompt(account.key), migrated);
  const template = await b.sync.readPrompt(account);
  assert.equal(b.store.open(story.id, 'worker', account.key, template).prompt,
    `Summarize ${story.url} and ${story.discussionUrl} in English.`);

  b.store.savePrompt(null, account.key);
  await b.sync.sync([]);
  assert.equal(await a.sync.readPrompt(account), defaultPrompt);
  assert.equal(a.store.prompt(account.key), migrated, 'read-only lookup does not replace the offline cache');
  await a.sync.sync([]);
  assert.equal(a.store.prompt(account.key), defaultPrompt);

  b.codex.chatgptAccountId = '3f9d8a1e-2b7c-4012-9345-4a5b6c7d8e90';
  const other = await b.sync.account();
  b.sync.setEnabled(other, true);
  await b.sync.sync([]);
  assert.equal(b.store.prompt(other.key), defaultPrompt);
  assert.equal(b.store.promptRecord(other.key).pending, null);
});

test('offline edits survive and a response cannot replace a newer local prompt', async (t) => {
  const request = workerRequest(t);
  const a = setup(t, request);
  const b = setup(t, request);
  const account = await a.sync.account();
  const sent = 'Summarize {article_url} and {discussion_url}.';
  const newer = 'Compare {article_url} with {discussion_url}.';
  a.sync.setEnabled(account, true);
  b.sync.setEnabled(account, true);
  a.store.savePrompt(sent, account.key);
  a.sync.request = async () => { throw new Error('Offline'); };
  assert.match((await a.sync.sync([])).error, /saved on this device/);
  assert.equal(await a.sync.readPrompt(account), sent);
  assert.equal(await b.sync.readPrompt(account), defaultPrompt);
  a.sync.request = async (...args) => {
    const result = await request(...args);
    a.store.savePrompt(newer, account.key);
    return result;
  };
  await a.sync.sync([]);
  assert.equal(a.store.prompt(account.key), newer);
  assert.equal(await b.sync.readPrompt(account), sent);
  a.sync.request = request;
  assert.equal((await a.sync.sync([])).error, '');
  assert.equal(await b.sync.readPrompt(account), newer);
});

test('system and summary prompts sync independently, while an old default resolves to the new template', async (t) => {
  const request = workerRequest(t);
  const a = setup(t, request);
  const b = setup(t, request);
  const account = await a.sync.account();
  const legacy = '请阅读 {article_url} 和 {discussion_url}，用简体中文总结原文与 Hacker News 讨论。区分原文结论和评论者观点，附上关键来源链接，并说明哪些来源无法读取。提到 Hacker News 时使用全称。';
  const sendLegacy = (fields) => request(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chatgptAccountId: testAccountId, queryIds: [], changes: [], ...fields }),
  }).then((response) => response.json());
  assert.deepEqual(await sendLegacy({ summaryPrompt: { value: legacy, importOnly: false } }), { states: [], summaryPrompt: legacy });

  a.sync.setEnabled(account, true);
  b.sync.setEnabled(account, true);
  a.store.saveSystemPrompt('Read public sources.', account.key);
  await a.sync.sync([]);
  assert.deepEqual(await b.sync.readPrompts(account), { systemPrompt: 'Read public sources.', summaryPrompt: defaultPrompt });
  assert.equal(b.store.systemPromptRecord(account.key), undefined, 'opening the editor does not write to SQLite');
  await b.sync.sync([]);
  assert.equal(b.store.promptRecord(account.key).value, legacy);
  assert.equal(b.store.prompt(account.key), defaultPrompt);

  a.store.saveSystemPrompt('Read public sources and cite them.', account.key);
  await a.sync.sync([]);
  b.sync.setEnabled(account, false);
  assert.equal((await b.sync.readPrompts(account)).systemPrompt, 'Read public sources.');
  b.sync.setEnabled(account, true);
  assert.equal((await b.sync.readPrompts(account)).systemPrompt, 'Read public sources and cite them.');
  assert.deepEqual(await sendLegacy({ summaryPrompt: null }), { states: [], summaryPrompt: legacy });

  b.codex.chatgptAccountId = testAccountId.toUpperCase();
  const other = await b.sync.account();
  b.sync.setEnabled(other, true);
  assert.equal((await b.sync.readPrompts(other)).systemPrompt, defaultSystemPrompt);
});

test('an offline system prompt survives a legacy Worker and a newer edit survives an in-flight write', async (t) => {
  const request = workerRequest(t);
  const a = setup(t, request);
  const b = setup(t, request);
  const account = await a.sync.account();
  a.sync.setEnabled(account, true);
  b.sync.setEnabled(account, true);
  a.store.saveSystemPrompt('Read primary sources.', account.key);
  a.sync.request = async () => { throw new Error('offline'); };
  assert.match((await a.sync.sync([])).error, /saved on this device/);
  assert.equal((await a.sync.readPrompts(account)).systemPrompt, 'Read primary sources.');
  a.sync.request = async () => Response.json({ states: [], summaryPrompt: null });
  assert.match((await a.sync.sync([])).error, /Could not sync all prompts/);
  assert.ok(a.store.systemPromptRecord(account.key).pending);

  a.sync.request = async (...args) => {
    const result = await request(...args);
    a.store.saveSystemPrompt('Read the latest primary sources.', account.key);
    return result;
  };
  await a.sync.sync([]);
  assert.equal(a.store.systemPrompt(account.key), 'Read the latest primary sources.');
  assert.equal((await b.sync.readPrompts(account)).systemPrompt, 'Read primary sources.');
  a.sync.request = request;
  assert.equal((await a.sync.sync([])).error, '');
  assert.equal(a.store.systemPromptRecord(account.key).pending, null);
  assert.equal((await b.sync.readPrompts(account)).systemPrompt, 'Read the latest primary sources.');
});

test('offline changes survive errors and a response does not acknowledge newer edits', async (t) => {
  const remote = cloud();
  const reader = setup(t, remote.request);
  const { sync, store } = reader;
  const account = await sync.account();
  sync.setEnabled(account, true);
  store.setRead(story.id, true, account.key);
  sync.request = () => Promise.reject(new Error('offline'));
  assert.match((await sync.sync([story.id])).error, /saved on this device/);
  assert.equal(store.pendingReads(account.key, 10).length, 1);

  sync.request = async (...args) => {
    const result = await remote.request(...args);
    store.setRead(story.id, false, account.key);
    return result;
  };
  assert.deepEqual((await sync.sync([story.id])).states, [{ id: story.id, read: false }]);
  assert.equal(store.pendingReads(account.key, 10)[0].read, 0);
  sync.request = remote.request;
  await sync.sync([story.id]);
  assert.deepEqual(store.pendingReads(account.key, 10), []);
});

test('switching accounts while a response is in flight keeps the old queue and hides old data', async (t) => {
  const remote = cloud();
  const { sync, store, codex } = setup(t, remote.request);
  const account = await sync.account();
  sync.setEnabled(account, true);
  store.setRead(story.id, true, account.key);
  sync.request = async (...args) => {
    const response = await remote.request(...args);
    codex.chatgptAccountId = '3f9d8a1e-2b7c-4012-9345-4a5b6c7d8e90';
    return response;
  };
  assert.deepEqual((await sync.sync([story.id])).states, [{ id: story.id, read: false }]);
  assert.equal(store.pendingReads(account.key, 10)[0].read, 1);
});

test('a Codex runtime without a workspace ID keeps read state local', async (t) => {
  const remote = cloud();
  const { sync, store, codex } = setup(t, remote.request);
  codex.chatgptAccountId = undefined;
  const account = await sync.account();
  assert.deepEqual(account, { chatgptAccountId: null, key: '' });
  store.setRead(story.id, true, account.key);
  assert.deepEqual((await sync.sync([story.id])).states, [{ id: story.id, read: true }]);
  assert.equal(remote.calls, 0);
});

function syncClock(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  return async (ms) => {
    t.mock.timers.tick(ms);
    await new Promise(setImmediate);
  };
}

test('each saved read state or prompt starts an upload immediately when idle', async (t) => {
  const tick = syncClock(t);
  const requests = [];
  const { store, sync } = setup(t, async (_, { body }) => {
    const data = JSON.parse(body);
    requests.push(data);
    return Response.json({
      states: data.changes.map(({ id, read }) => ({ id, read })),
      summaryPrompt: data.summaryPrompt?.value ?? null, systemPrompt: data.systemPrompt?.value ?? null,
    });
  });
  const account = await sync.account();
  sync.setEnabled(account, true);
  assert.equal(sync.queueUpload(account), false);
  store.setRead(story.id, true, account.key);
  assert.equal(sync.queueUpload(account), true);
  await tick(0);
  assert.deepEqual(requests[0].changes, [{ id: story.id, read: true, importOnly: false }]);
  assert.equal((await sync.waitForUpload()).error, '');

  store.savePrompt(defaultPrompt, account.key);
  sync.queueUpload(account);
  await tick(0);
  assert.equal(requests[1].summaryPrompt.value, defaultPrompt);
  assert.equal((await sync.waitForUpload()).error, '');

  store.saveSystemPrompt('Read the article.', account.key);
  sync.queueUpload(account);
  await tick(0);
  assert.equal(requests[2].systemPrompt.value, 'Read the article.');
  assert.equal((await sync.waitForUpload()).error, '');
  assert.equal(sync.queueUpload(account), false);
  await tick(600_000);
  assert.equal(requests.length, 3);
});

test('one failure recovers silently, two failures leave edits for the next sync', async (t) => {
  const tick = syncClock(t);
  const remote = cloud();
  let failures = 2;
  let attempts = 0;
  const { store, sync } = setup(t, (...args) => {
    attempts++;
    if (failures-- > 0) throw new Error('offline');
    return remote.request(...args);
  });
  const account = await sync.account();
  sync.setEnabled(account, true);
  store.setRead(story.id, true, account.key);
  sync.queueUpload(account);
  let status;
  const upload = sync.waitForUpload().then((result) => { status = result.error; });
  await tick(0);
  assert.equal(attempts, 1);
  assert.equal(status, undefined);
  await tick(2_000);
  await upload;
  assert.match(status, /saved on this device/);
  assert.equal(store.pendingReads(account.key, 1).length, 1);
  await tick(600_000);
  assert.equal(attempts, 2);

  failures = 1;
  const pull = sync.syncWithRetry([story.id]);
  await tick(0);
  await tick(2_000);
  assert.equal((await pull).error, '');
  assert.equal(attempts, 4);
  assert.equal(store.pendingReads(account.key, 1).length, 0);
});

test('an active pull can acknowledge an edit before its upload, and a workspace switch preserves pending edits', async (t) => {
  const tick = syncClock(t);
  const remote = cloud();
  const { store, sync, codex } = setup(t, remote.request);
  const account = await sync.account();
  sync.setEnabled(account, true);
  store.setRead(story.id, true, account.key);
  const pull = sync.syncWithRetry([story.id]);
  sync.queueUpload(account);
  await pull;
  await tick(1_000); // The pull held the SQLite lease.
  assert.equal((await sync.waitForUpload()).error, '');
  assert.equal(remote.calls, 1);
  store.setRead(story.id, false, account.key);
  sync.queueUpload(account);
  codex.chatgptAccountId = 'another-workspace';
  await tick(0);
  assert.equal(remote.calls, 1);
  assert.equal(store.pendingReads(account.key, 1).length, 1);
});

test('edits during an upload send the latest state as soon as the in-flight request finishes', async (t) => {
  const tick = syncClock(t);
  const remote = cloud();
  const firstResponse = Promise.withResolvers();
  const { store, sync } = setup(t, async (...args) => {
    const response = await remote.request(...args);
    if (remote.calls === 1) await firstResponse.promise;
    return response;
  });
  const account = await sync.account();
  sync.setEnabled(account, true);
  store.setRead(story.id, true, account.key);
  sync.queueUpload(account);
  await tick(0);
  store.setRead(story.id, false, account.key);
  sync.queueUpload(account);
  store.addIssue([{ ...story, id: 43 }]);
  store.setRead(43, true, account.key);
  sync.queueUpload(account);
  await tick(0);
  assert.equal(remote.calls, 1);
  firstResponse.resolve();
  await tick(0);
  assert.equal(remote.calls, 2);
  assert.equal((await sync.waitForUpload()).error, '');
  assert.deepEqual(store.pendingReads(account.key, 1), []);
  assert.deepEqual((await sync.sync([story.id, 43])).states, [{ id: story.id, read: false }, { id: 43, read: true }]);
});
