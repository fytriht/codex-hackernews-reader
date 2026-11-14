import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ReaderReadSync } from '../src/read-sync.mjs';
import { ReaderStore } from '../src/store.mjs';

const story = { id: 42, title: 'Story', url: 'https://example.com/', discussionUrl: 'https://news.ycombinator.com/item?id=42' };
const endpoint = 'https://reader.example/v1/read-state/sync';
const testUserId = 'user-Reader';

function setup(t, request) {
  const dir = mkdtempSync(join(tmpdir(), 'hn-read-sync-'));
  const store = new ReaderStore(join(dir, 'reader.sqlite3'));
  t.after(() => {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.addIssue([story]);
  const codex = { userId: testUserId, async accountUserId() { return this.userId; } };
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
      const { userId, queryIds, changes, ...extra } = JSON.parse(body);
      assert.equal(userId, testUserId);
      assert.deepEqual(extra, {});
      const ids = new Set(queryIds);
      for (const { id, read, importOnly } of changes) {
        const key = `${userId}:${id}`;
        if (!importOnly || !reads.has(key)) reads.set(key, read);
        ids.add(id);
      }
      return Response.json({ states: [...ids].map((id) => ({ id, read: reads.get(`${userId}:${id}`) ?? false })) });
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

  b.codex.userId = 'user-reader';
  const other = await b.sync.account();
  assert.notEqual(other.key, account.key);
  b.sync.setEnabled(other, true);
  assert.deepEqual(b.store.pendingReads(other.key, 10), []);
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
    codex.userId = 'user-Other';
    return response;
  };
  assert.deepEqual((await sync.sync([story.id])).states, [{ id: story.id, read: false }]);
  assert.equal(store.pendingReads(account.key, 10)[0].read, 1);
});

test('a Codex runtime without a user ID keeps read state local', async (t) => {
  const remote = cloud();
  const { sync, store, codex } = setup(t, remote.request);
  codex.userId = undefined;
  const account = await sync.account();
  assert.deepEqual(account, { userId: null, key: '' });
  store.setRead(story.id, true, account.key);
  assert.deepEqual((await sync.sync([story.id])).states, [{ id: story.id, read: true }]);
  assert.equal(remote.calls, 0);
});
