import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ReaderConversations } from '../src/conversations.mjs';
import { nextUnreadStories, StoryPreloader } from '../src/preload.mjs';
import { ReaderStore } from '../src/store.mjs';

const prompts = { summaryPrompt: 'Read {article_url} and {discussion_url}.', systemPrompt: 'Read both sources.' };
const stories = Array.from({ length: 7 }, (_, index) => ({
  id: index + 1, title: `Story ${index + 1}`, url: `https://example.com/${index + 1}`,
  discussionUrl: `https://news.ycombinator.com/item?id=${index + 1}`,
}));

test('look ahead from the selected row in display order, across editions and read-state changes', () => {
  const editions = [
    { date: 'day-2', stories: [stories[0], stories[1]] },
    { date: 'day-1', stories: [stories[1], stories[2], stories[0], stories[3]] },
  ];
  const read = new Set();
  const next = (current) => nextUnreadStories(editions, current, (id) => read.has(id));
  assert.deepEqual(next(), [1, 2]);
  assert.deepEqual(next({ date: 'day-2', story: stories[0] }), [2, 3]);
  assert.deepEqual(next({ date: 'day-1', story: stories[1] }), [3, 1]);
  assert.deepEqual(next({ date: 'day-1', story: stories[3] }), []);
  read.add(1).add(2);
  assert.deepEqual(next(), [3, 4]);
  read.add(3).add(4);
  assert.deepEqual(next(), []);
  read.clear();
  editions[0].stories = undefined;
  assert.deepEqual(next(), []);
  assert.deepEqual(next({ date: 'day-1', story: stories[2] }), [1, 4]);
  editions[0].stories = [];
  assert.deepEqual(next(), [2, 3]);
});

test('only the latest visible window retries, and a prepared window stays still', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = [];
  const preloader = new StoryPreloader((ids) => {
    const reply = Promise.withResolvers();
    requests.push({ ids, reply });
    return reply.promise;
  });
  const tick = async (ms) => {
    t.mock.timers.tick(ms);
    await Promise.resolve();
  };
  preloader.setWindow([1, 2]);
  await tick(0);
  preloader.setWindow([2, 3]);
  preloader.setWindow([5, 6]);
  requests[0].reply.resolve({ deferred: [2] });
  await Promise.resolve();
  await tick(0);
  assert.deepEqual(requests.map(({ ids }) => ids), [[1, 2], [5, 6]]);

  requests[1].reply.resolve({ deferred: [6] });
  await tick(0);
  preloader.setWindow([]); // Hidden or all marked read.
  await tick(60_000);
  assert.equal(requests.length, 2);
  preloader.setWindow([5, 6]);
  await tick(0);
  requests[2].reply.resolve({ deferred: [6] });
  await tick(0);
  await tick(2_000);
  assert.deepEqual(requests[3].ids, [6]);
  requests[3].reply.resolve({ deferred: [] });
  await tick(0);
  preloader.setWindow([5, 6]);
  await tick(60_000);
  assert.equal(requests.length, 4);
});

test('opening partial and completed preloads reuses the saved text, settings and threads', async (t) => {
  const store = new ReaderStore(':memory:');
  t.after(() => store.db.close());
  store.addIssue(stories);
  store.saveReadSync('account', true);
  store.saveSummaryModel('selected-model');
  const finish = [Promise.withResolvers(), Promise.withResolvers()];
  const started = [];
  const archived = [];
  const codex = { archive: async (id) => archived.push(id), history: async () => [] };
  const reader = new ReaderConversations(store, codex, () => ({
    modelOptions: async (model) => ({ model }),
    newThread: async (title, options) => {
      assert.deepEqual(options, { model: 'selected-model', systemPrompt: prompts.systemPrompt });
      return title;
    },
    async run(threadId, run, options, event) {
      started.push(run.story_id);
      assert.equal(run.prompt, `Read https://example.com/${run.story_id} and https://news.ycombinator.com/item?id=${run.story_id}.`);
      event('item/agentMessage/delta', { itemId: 'reply', delta: 'Already generated' });
      await finish[run.story_id - 1].promise;
      return { id: threadId, status: 'completed', items: [{ id: 'reply', type: 'agentMessage', text: 'Already generated and finished.' }] };
    },
    release: async () => {},
  }));
  assert.deepEqual(await reader.preload([1, 2], 'account', async () => prompts), { deferred: [] });
  await new Promise(setImmediate);
  assert.deepEqual(started, [1, 2]);
  assert.deepEqual(store.pendingReads('account', 10), []);
  assert.ok(store.withReadState(stories, 'account').every(({ read }) => !read));

  const partial = reader.open(1, 'account');
  assert.equal(partial.turns[0].status, 'running');
  assert.equal(partial.events[0].text, 'Already generated');
  const tasks = [...reader.tasks.values()];
  finish.forEach(({ resolve }) => resolve());
  await Promise.all(tasks);
  const rest = reader.read(1, partial.cursor);
  assert.equal(rest.events[0].text, 'Already generated and finished.');
  assert.equal(rest.threadId, partial.threadId);
  assert.equal(rest.turns[0].id, partial.turns[0].id);
  assert.deepEqual(store.pendingReads('account', 10).map(({ id }) => id), [1]);
  const complete = reader.open(2, 'account');
  assert.equal(complete.turns[0].status, 'completed');
  assert.equal(complete.events[0].text, 'Already generated and finished.');
  assert.deepEqual(archived.sort(), ['Story 1', 'Story 2']);
  assert.deepEqual(started, [1, 2]);
  await Promise.all(reader.restores.values());
});

test('two SQLite connections share the cap, promote opens, and recheck after prompt sync', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'hn-preloads-'));
  const path = join(directory, 'reader.sqlite3');
  const first = new ReaderStore(path);
  const second = new ReaderStore(path);
  t.after(() => { first.db.close(); second.db.close(); rmSync(directory, { recursive: true, force: true }); });
  first.addIssue(stories);
  const reader = new ReaderConversations(first, {});
  const sync = Promise.withResolvers();
  const waiting = reader.preload([1, 2], 'account', () => sync.promise);
  const { runs } = second.reservePreloads([1, 3], 'other', 'account');
  sync.resolve(prompts);
  assert.deepEqual(await waiting, { deferred: [2] });
  assert.equal(first.runs(1).length, 1);
  assert.equal(first.open(4, 'owner', 'account').background, 0); // A foreground miss bypasses the cap.
  assert.equal(first.open(1, 'owner', 'account'), null);
  assert.equal(first.latestRun(1).id, runs[0].id);
  const next = second.reservePreloads([2, 5], 'other', 'account');
  assert.deepEqual(next.runs.map((run) => run.story_id), [2]);
  assert.deepEqual(next.deferred, [5]);
  second.finish(next.runs[0], 'failed', 'Unavailable');
  const syncing = Promise.withResolvers();
  const stale = reader.preload([5, 6], 'account', () => syncing.promise);
  second.setReads([5, 6], true, 'account');
  syncing.resolve(prompts);
  assert.deepEqual(await stale, { deferred: [] });
  assert.equal(first.latestRun(5), undefined);
  assert.equal(first.latestRun(6), undefined);
  await reader.preload([2, 2], 'account', () => assert.fail('failed preloads require an explicit retry'));
  assert.equal(reader.open(2, 'account').turns[0].error, 'Unavailable');
  assert.ok(second.retry(2, next.runs[0].id, 'other', 'manual-retry', 'account'));
});

test('an abandoned background reservation is recovered before its slot is reused', async (t) => {
  const store = new ReaderStore(':memory:');
  t.after(() => store.db.close());
  store.addIssue(stories);
  const { runs } = store.reservePreloads([1, 2], 'old-owner');
  store.db.prepare('UPDATE runs SET lease_until = 0 WHERE id = ?').run(runs[0].id);
  const reader = new ReaderConversations(store, {});
  assert.deepEqual(await reader.preload([3], '', () => assert.fail('no slots yet')), { deferred: [3] });
  await Promise.all(reader.tasks.values());
  assert.equal(store.latestRun(1).status, 'interrupted');
  assert.equal(store.runs(1).length, 1);
  assert.equal(store.reservePreloads([3], 'new-owner').runs.length, 1);
});
