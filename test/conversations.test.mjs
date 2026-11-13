import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CodexClient, effort, model, openCodexSession, serviceTier } from '../src/codex.mjs';
import { ReaderConversations } from '../src/conversations.mjs';
import { ReaderStore, defaultPrompt } from '../src/store.mjs';

const story = { id: 42, title: 'Example HN story', url: 'https://example.com/story', discussionUrl: 'https://news.ycombinator.com/item?id=42' };
const requestId = 'd9b0a4d4-1408-4abe-94dd-b2ea92af5302';

function setup(t) {
  const store = new ReaderStore(':memory:');
  t.after(() => store.db.close());
  store.addIssue([story]);
  return store;
}

test('cached issues survive reopening and use current read state', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'hn-reader-issues-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'test.sqlite3');
  const date = '2026-11-12';
  const rankedStory = { ...story, rank: 2, comments: 11 };
  const first = new ReaderStore(file);
  try {
    first.addIssue([rankedStory], date);
    first.setRead(story.id, true);
  } finally {
    first.db.close();
  }

  const reopened = new ReaderStore(file);
  try {
    assert.deepEqual(reopened.cachedIssue(date), [{ ...rankedStory, read: true }]);
    assert.equal(reopened.cachedIssue('2026-11-11'), undefined);
    reopened.addIssue([], date);
    assert.deepEqual(reopened.cachedIssue(date), [{ ...rankedStory, read: true }]);
    reopened.addIssue([{ ...rankedStory, rank: 1, comments: 20 }], date);
    assert.deepEqual(reopened.cachedIssue(date), [{ ...rankedStory, rank: 1, comments: 20, read: true }]);
  } finally {
    reopened.db.close();
  }
});

test('read state is shared across dates and persistent, as are Prompt settings and the first-open reservation', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'hn-reader-test-'));
  const file = join(directory, 'test.sqlite3');
  const first = new ReaderStore(file);
  const other = new ReaderStore(file);
  t.after(() => { first.db.close(); other.db.close(); rmSync(directory, { recursive: true, force: true }); });
  assert.equal(first.addIssue([story])[0].read, false);
  assert.equal(first.prompt(), defaultPrompt);
  assert.throws(() => first.savePrompt('Read {article_url}'), /Include both/);
  first.savePrompt('看 {帖子链接}；讨论见 {评论链接}。');
  const run = first.open(story.id, 'one');
  assert.equal(run.prompt, `看 ${story.url}；讨论见 ${story.discussionUrl}。`);
  assert.equal(other.open(story.id, 'two'), null);
  assert.equal(other.addIssue([{ ...story, rank: 4 }])[0].read, true);
  first.attachThread(run, 'thread-42');
  assert.deepEqual(first.setRead(story.id, false), { read: false });
  assert.equal(other.addIssue([{ ...story, rank: 5 }])[0].read, false);
  assert.equal(other.story(story.id).thread_id, 'thread-42');
  assert.equal(other.open(story.id, 'two'), null);
  assert.equal(first.addIssue([story])[0].read, true);
  assert.equal(other.savePrompt(null), defaultPrompt);
  assert.equal(first.latestRun(story.id).prompt, run.prompt);
  const newStory = { ...story, id: 43 };
  other.addIssue([newStory]);
  const next = other.open(newStory.id, 'two');
  assert.ok(next.prompt.includes(story.url) && next.prompt.includes(story.discussionUrl));
  assert.match(next.prompt, /^请阅读 .*，用简体中文总结/);
});

test('opening a story twice starts one summary, which streams deltas and reconciles the final text', async (t) => {
  const store = setup(t);
  const started = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const codex = {
    newThread: async () => 'thread-42',
    release: async () => {},
    async run(id, run, onEvent) {
      started.push([id, run.kind, run.prompt]);
      onEvent('turn/started', { turn: { id: `turn-${run.kind}` } });
      const note = { id: 'note', type: 'agentMessage', phase: 'commentary' };
      const web = { id: 'web', type: 'mcpToolCall', tool: 'search_service.web_run' };
      const search = { id: 'search', type: 'webSearch', query: '', action: null };
      onEvent('item/started', { item: note });
      onEvent('item/agentMessage/delta', { itemId: note.id, delta: '正在读取' });
      onEvent('item/agentMessage/delta', { itemId: note.id, delta: '两处来源' });
      onEvent('item/started', { item: search });
      onEvent('item/completed', { item: { ...search, action: { type: 'search', query: 'original article' } } });
      onEvent('item/started', { item: { ...search, id: 'discussion-search', query: 'Hacker News discussion' } });
      onEvent('item/started', { item: web });
      onEvent('item/reasoning/textDelta', { itemId: 'reasoning', delta: 'raw reasoning' });
      onEvent('item/reasoning/summaryTextDelta', { itemId: 'reasoning', summaryIndex: 0, delta: '核对来源' });
      onEvent('item/agentMessage/delta', { itemId: 'message', delta: '部分输出' });
      await gate;
      onEvent('item/completed', { item: { ...note, text: '正在读取两处来源。' } });
      onEvent('item/completed', { item: web });
      return { id: `turn-${run.kind}`, status: 'completed', items: [{ id: 'message', type: 'agentMessage', text: '最终文本' }] };
    },
  };
  const reader = new ReaderConversations(store, codex, () => codex);
  reader.open(story.id);
  reader.open(story.id);
  await new Promise(setImmediate);
  const partial = reader.read(story.id, 0);
  assert.deepEqual(partial.events.map(({ kind, text }) => [kind, text]), [['delta', '部分输出']]);
  assert.deepEqual(partial.progress.map(({ kind, text }) => [kind, text]), [
    ['note', '正在读取两处来源'], ['activity', 'Search original article'], ['activity', 'Search Hacker News discussion'],
    ['activity', 'search_service.web_run'], ['note', '核对来源'],
  ]);
  release();
  await reader.tasks.get(story.id);
  const final = reader.read(story.id, partial.cursor);
  assert.deepEqual(final.events.map(({ kind, text }) => [kind, text]), [['final', '最终文本']]);
  assert.deepEqual(final.progress.map(({ text }) => text), [
    '正在读取两处来源。', 'Search original article', 'Search Hacker News discussion', 'search_service.web_run', '核对来源',
  ]);
  assert.deepEqual(started.map(([id, kind]) => [id, kind]), [['thread-42', 'summary']]);
});

test('an expired run restores a completed turn instead of generating another one', async (t) => {
  const store = setup(t);
  const run = store.open(story.id, 'stopped-process');
  store.attachThread(run, 'thread-42');
  store.bindTurn(run, 'summary-42');
  store.db.prepare('UPDATE runs SET lease_until = 0').run();
  const reader = new ReaderConversations(store, {
    history: async () => [{ id: 'summary-42', status: 'completed', items: [
      { id: 'reasoning', type: 'reasoning', summary: ['核对来源'], content: ['raw reasoning'] },
      { id: 'answer', type: 'agentMessage', text: '已完成' },
    ] }],
  });
  reader.read(story.id, 0);
  await reader.tasks.get(story.id);
  const restored = reader.read(story.id, 0);
  assert.equal(restored.threadId, 'thread-42');
  assert.equal(restored.turns[0].status, 'completed');
  assert.equal(restored.turns[0].completedAt, null);
  assert.equal(restored.events[0].text, '已完成');
  assert.deepEqual(restored.progress.map(({ text }) => text), ['核对来源']);
});

test('interrupted summaries can retry, but a missing bound thread is never replaced', async (t) => {
  const store = setup(t);
  const run = store.open(story.id, 'stopped-process');
  store.attachThread(run, 'missing-thread');
  store.finish(run, 'interrupted');
  const reader = new ReaderConversations(store, {}, () => ({
    resume: async () => { throw new Error('Thread not found'); },
    release: async () => {},
  }));
  reader.retry(story.id, run.id, requestId);
  await reader.tasks.get(story.id);
  const result = reader.read(story.id);
  assert.equal(result.threadId, 'missing-thread');
  assert.equal(result.turns.at(-1).status, 'failed');
  assert.match(result.error, /Could not resume/);
});

test('regenerating resends the original prompt in a new session and hides the previous output', async (t) => {
  const store = setup(t);
  const previous = store.open(story.id, 'previous-process');
  store.attachThread(previous, 'old-thread');
  store.bindTurn(previous, 'old-turn');
  store.record(previous.id, 'answer', 'final', '旧摘要');
  store.recordProgress(previous.id, 'search', 'activity', 'Old search');
  store.finish(previous, 'completed');
  store.savePrompt('Summarize {article_url} and {discussion_url} again.');
  store.setRead(story.id, false);
  const original = store.conversation(story.id);
  const history = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const sent = [];
  const reader = new ReaderConversations(store, { history: () => history.promise }, () => ({
    newThread: async () => 'new-thread',
    release: async () => {},
    async run(threadId, run) {
      sent.push([threadId, run.prompt]);
      await answer.promise;
      return { id: 'new-turn', status: 'completed', items: [{ id: 'answer', type: 'agentMessage', text: '新摘要' }] };
    },
  }));
  t.after(() => { history.resolve([]); answer.resolve(); });
  reader.refresh(story.id);
  const restoring = reader.restores.get('old-thread');

  const pending = reader.regenerate(story.id, previous.id, requestId);
  assert.equal(pending.threadId, null);
  assert.equal(pending.checking, false);
  assert.deepEqual(pending.turns.map(({ id, status }) => [id, status]), [[requestId, 'running']]);
  assert.deepEqual(pending.events, []);
  assert.deepEqual(pending.progress, []);
  reader.regenerate(story.id, previous.id, requestId);
  assert.throws(() => reader.regenerate(story.id, previous.id, 'duplicate'), /Wait for Codex/);

  history.reject(new Error('Old session is unavailable'));
  answer.resolve();
  await Promise.all([reader.tasks.get(story.id), restoring]);
  const result = reader.read(story.id, original.cursor);
  assert.deepEqual(sent, [['new-thread', previous.prompt]]);
  assert.deepEqual(result.events.map(({ text }) => text), ['新摘要']);
  assert.equal(result.turns[0].status, 'completed');
  assert.equal(result.error, null);
  assert.equal(store.story(story.id).read_at, null);
  assert.throws(() => reader.regenerate(story.id, previous.id, 'stale'), /summary has changed/);
  await reader.openSession(story.id, async (threadId) => assert.equal(threadId, 'new-thread'));
});

test('the original Desktop session opens only after the writer releases it', async (t) => {
  const store = setup(t);
  const finishedAt = Date.parse('2026-11-12T06:32:00Z');
  let now = finishedAt - 1_000;
  t.mock.method(Date, 'now', () => now);
  const writerStopped = Promise.withResolvers();
  const releasing = Promise.withResolvers();
  t.after(() => writerStopped.resolve());
  const reader = new ReaderConversations(store, {}, () => ({
    newThread: async () => requestId,
    run: async () => {
      now = finishedAt;
      return { id: 'turn-42', status: 'completed', items: [] };
    },
    release: () => {
      releasing.resolve();
      return writerStopped.promise;
    },
  }));
  reader.open(story.id);
  await releasing.promise;
  const launch = async (threadId) => assert.equal(threadId, requestId);
  await assert.rejects(reader.openSession(story.id, launch), /Wait for Codex to finish/);
  assert.equal(reader.read(story.id).turns[0].completedAt, null);
  now += 3_000;
  writerStopped.resolve();
  await reader.tasks.get(story.id);
  assert.equal(reader.read(story.id).turns[0].completedAt, finishedAt);
  await reader.openSession(story.id, launch);
});

test('the model check requires both Fast and Medium for Terra', async () => {
  const client = new CodexClient('.');
  client.connect = async () => {};
  client.request = async () => ({ data: [{ model, serviceTiers: [] }] });
  await assert.rejects(client.checkModel(), /Terra Fast/);
  const terra = { model, serviceTiers: [{ id: serviceTier }], supportedReasoningEfforts: [{ reasoningEffort: 'high' }] };
  client.request = async () => ({ data: [terra] });
  await assert.rejects(client.checkModel(), /Medium reasoning/);
  terra.supportedReasoningEfforts.push({ reasoningEffort: effort });
  await client.checkModel();
});

test('the desktop launcher targets a bound Codex thread and rejects missing or malformed IDs', async () => {
  const launch = async (file, args) => {
    assert.equal(file, '/usr/bin/open');
    assert.deepEqual(args, ['-b', 'com.openai.codex', `codex://threads/${requestId}`]);
  };
  await openCodexSession(requestId, launch);
  await assert.rejects(openCodexSession(null, launch), /does not have a Codex session/);
  await assert.rejects(openCodexSession('new?prompt=untrusted', launch), /does not have a Codex session/);
  await assert.rejects(openCodexSession(requestId, async () => { throw new Error('Launch failed'); }), /Could not open/);
});
