import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CodexClient, openCodexSession } from '../src/codex.mjs';
import { ReaderConversations } from '../src/conversations.mjs';
import { ReaderStore, defaultSummaryModel } from '../src/store.mjs';
import { defaultPrompt, defaultSystemPrompt, renderSummaryPrompt } from '../src/summary-prompt.mjs';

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

test('read state, summary settings, and the first-open reservation are shared across store instances', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'hn-reader-test-'));
  const file = join(directory, 'test.sqlite3');
  const first = new ReaderStore(file);
  const other = new ReaderStore(file);
  t.after(() => { first.db.close(); other.db.close(); rmSync(directory, { recursive: true, force: true }); });
  assert.equal(first.addIssue([story])[0].read, false);
  assert.equal(first.prompt(), defaultPrompt);
  assert.equal(first.summaryModel(), defaultSummaryModel);
  first.saveSummaryModel('gpt-6.1-sol');
  assert.equal(other.summaryModel(), 'gpt-6.1-sol');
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
  assert.equal(first.summaryModel(), 'gpt-6.1-sol');
  assert.equal(first.latestRun(story.id).prompt, run.prompt);
  const newStory = { ...story, id: 43 };
  other.addIssue([newStory]);
  const next = other.open(newStory.id, 'two');
  assert.ok(next.prompt.includes(story.url) && next.prompt.includes(story.discussionUrl));
  assert.equal(next.prompt, renderSummaryPrompt(defaultPrompt, first.story(newStory.id)));
});

test('opening a story twice starts one summary, which streams deltas and reconciles the final text', async (t) => {
  const store = setup(t);
  store.saveSummaryModel('gpt-6.1-sol');
  const started = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const codex = {
    modelOptions: async (model) => ({ model }),
    newThread: async (_title, { model, systemPrompt }) => {
      assert.equal(model, 'gpt-6.1-sol');
      assert.equal(systemPrompt, defaultSystemPrompt);
      store.saveSummaryModel(defaultSummaryModel);
      return 'thread-42';
    },
    release: async () => {},
    archive: async () => {},
    async run(id, run, { model }, onEvent) {
      started.push([id, run.kind, model]);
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
  assert.deepEqual(started, [['thread-42', 'summary', 'gpt-6.1-sol']]);
});

test('a stop requested before the thread is ready prevents the summary turn from starting', async (t) => {
  const store = setup(t);
  const thread = Promise.withResolvers();
  const preparing = Promise.withResolvers();
  const reader = new ReaderConversations(store, { archive: async () => {} }, () => ({
    modelOptions: async (model) => ({ model }),
    newThread: () => { preparing.resolve(); return thread.promise; },
    release: async () => {},
  }));
  const [summary] = reader.open(story.id).turns;
  await preparing.promise;
  reader.stop(story.id, summary.id);
  thread.resolve('thread-42');
  await reader.tasks.get(story.id);
  const stopped = reader.read(story.id);
  assert.equal(stopped.turns[0].status, 'interrupted');
  assert.equal(stopped.turns[0].startedAt, summary.startedAt);
  assert.deepEqual(stopped.events, []);
});

test('a second reader can stop the requested turn while Codex is returning its ID', async (t) => {
  const store = setup(t);
  const client = new CodexClient('.');
  const starting = Promise.withResolvers();
  const ack = Promise.withResolvers();
  const interrupts = [];
  client.modelOptions = async (model) => ({ model });
  client.newThread = async () => 'thread-42';
  client.request = async (method, params) => {
    if (method === 'turn/start') {
      starting.resolve();
      return ack.promise;
    }
    assert.equal(method, 'turn/interrupt');
    interrupts.push(params);
    client.receive({ method: 'turn/completed', params: {
      threadId: params.threadId, turn: { id: params.turnId, status: 'interrupted' },
    } });
    return {};
  };
  const owner = new ReaderConversations(store, { archive: async () => {} }, () => client);
  const other = new ReaderConversations(store, {});
  const [summary] = owner.open(story.id).turns;
  await starting.promise;
  other.stop(story.id, summary.id);
  other.stop(story.id, summary.id);
  ack.resolve({ turn: { id: 'turn-42' } });
  await owner.tasks.get(story.id);
  assert.deepEqual(interrupts, [{ threadId: 'thread-42', turnId: 'turn-42' }]);
  assert.equal(other.read(story.id).turns[0].status, 'interrupted');
  const next = store.regenerate(story.id, summary.id, 'new-owner', requestId);
  other.stop(story.id, summary.id);
  assert.equal(store.stopRequested(next.id), false);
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
    archive: async () => {},
  });
  reader.read(story.id, 0);
  await reader.tasks.get(story.id);
  const restored = reader.read(story.id, 0);
  assert.equal(restored.threadId, 'thread-42');
  assert.equal(restored.turns[0].status, 'completed');
  assert.equal(restored.turns[0].completedAt, null);
  assert.equal(restored.turns[0].startedAt, run.started_at);
  assert.equal(restored.events[0].text, '已完成');
  assert.deepEqual(restored.progress.map(({ text }) => text), ['核对来源']);
});

test('recovering a rerouted run keeps it failed without restoring the rejected output', async (t) => {
  const store = setup(t);
  const run = store.open(story.id, 'stopped-process');
  store.attachThread(run, 'thread-42');
  store.record(run.id, 'answer', 'delta', 'Partial answer');
  store.rejectOutput(run, 'Choose another summary model.');
  store.db.prepare('UPDATE runs SET lease_until = 0').run();
  const reader = new ReaderConversations(store, {});
  reader.read(story.id);
  await reader.tasks.get(story.id);
  const result = reader.read(story.id);
  assert.equal(result.turns[0].status, 'failed');
  assert.equal(result.turns[0].error, 'Choose another summary model.');
  assert.deepEqual(result.events.map(({ kind }) => kind), ['remove']);
});

test('interrupted summaries can retry, but a missing bound thread is never replaced', async (t) => {
  const store = setup(t);
  const run = store.open(story.id, 'stopped-process');
  store.attachThread(run, 'missing-thread');
  store.finish(run, 'interrupted');
  const reader = new ReaderConversations(store, {}, () => ({
    modelOptions: async (model) => ({ model }),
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

test('a summary retry uses current settings in the same session and discards rerouted output', async (t) => {
  const store = setup(t);
  const previous = store.open(story.id, 'previous-process');
  store.attachThread(previous, 'thread-42');
  store.finish(previous, 'interrupted');
  store.saveSummaryModel('gpt-6.1-sol');
  store.saveSystemPrompt('Use web sources on retry.');
  store.savePrompt('Review {article_url} and {discussion_url}.');
  store.addIssue([{ ...story, url: 'https://example.com/updated' }]);
  const calls = [];
  const client = new CodexClient('.');
  client.connect = async () => {};
  client.request = async (method, params) => {
    if (method === 'model/list') return { data: [{ model: 'gpt-6.1-sol', defaultReasoningEffort: 'low' }] };
    calls.push([method, params]);
    if (method === 'thread/unarchive' || method === 'thread/archive') assert.equal(params.threadId, 'thread-42');
    if (method === 'turn/start') {
      const turn = { id: 'turn-42' };
      const event = (method, params) => client.receive({ method, params: { threadId: 'thread-42', turnId: turn.id, ...params } });
      event('turn/started', { turn });
      event('model/rerouted', { fromModel: defaultSummaryModel, toModel: 'gpt-6.1-sol' });
      event('item/agentMessage/delta', { itemId: 'answer', delta: 'Partial answer' });
      assert.equal(store.conversation(story.id).events.at(-1).text, 'Partial answer');
      event('model/rerouted', { fromModel: 'gpt-6.1-sol', toModel: 'gpt-6-luna' });
      event('item/agentMessage/delta', { itemId: 'answer', delta: 'Rerouted answer' });
      event('turn/completed', { turn: { ...turn, status: 'interrupted' } });
      return { turn };
    }
    return {};
  };
  const reader = new ReaderConversations(store, client, () => client);
  reader.retry(story.id, previous.id, requestId);
  await reader.tasks.get(story.id);
  const result = reader.read(story.id);
  assert.equal(result.threadId, 'thread-42');
  assert.deepEqual(calls.map(([method]) => method), [
    'thread/unarchive', 'thread/resume', 'turn/start', 'turn/interrupt', 'thread/archive',
  ]);
  const [, resume] = calls[1];
  const [, turn] = calls[2];
  assert.equal(resume.threadId, 'thread-42');
  assert.equal(resume.sandbox, 'danger-full-access');
  assert.equal(turn.sandboxPolicy, undefined);
  assert.equal(turn.threadId, 'thread-42');
  assert.equal(resume.model, 'gpt-6.1-sol');
  assert.equal(resume.developerInstructions, 'Use web sources on retry.');
  assert.equal(resume.serviceTier, null);
  assert.equal(resume.config.model_reasoning_effort, 'low');
  assert.equal(turn.model, 'gpt-6.1-sol');
  const latestMessage = `Review https://example.com/updated and ${story.discussionUrl}.`;
  assert.deepEqual(turn.input, [{ type: 'text', text: latestMessage }]);
  assert.deepEqual(store.runs(story.id).map(({ prompt }) => prompt), [previous.prompt, latestMessage]);
  assert.equal(turn.effort, 'low');
  assert.equal(turn.serviceTierForTurn, 'default');
  assert.equal(result.turns.at(-1).status, 'failed');
  assert.match(result.turns.at(-1).error, /Choose another summary model/);
  assert.deepEqual(result.events.map(({ kind }) => kind), ['remove']);
});

test('regenerating uses current settings in a new session and hides the previous output', async (t) => {
  const store = setup(t);
  const previous = store.open(story.id, 'previous-process');
  store.attachThread(previous, 'old-thread');
  store.bindTurn(previous, 'old-turn');
  store.record(previous.id, 'answer', 'final', '旧摘要');
  store.recordProgress(previous.id, 'search', 'activity', 'Old search');
  store.finish(previous, 'completed');
  store.savePrompt('Summarize {article_url} and {discussion_url} again.');
  store.saveSystemPrompt('Use source links for the new session.');
  store.saveSummaryModel('gpt-6-luna');
  store.setRead(story.id, false);
  const original = store.conversation(story.id);
  const history = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const sent = [];
  const expectedArchiveError = t.mock.method(console, 'error', () => {});
  const reader = new ReaderConversations(store, {
    history: () => history.promise,
    archive: async () => { throw new Error('Codex disconnected during archive'); },
    unarchive: async () => {},
  }, () => ({
    modelOptions: async (model) => ({ model }),
    newThread: async (_title, { model, systemPrompt }) => {
      assert.equal(model, 'gpt-6-luna');
      assert.equal(systemPrompt, 'Use source links for the new session.');
      return 'new-thread';
    },
    release: async () => {},
    async run(threadId, run, { model }) {
      sent.push([threadId, run.prompt, model]);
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
  assert.deepEqual(sent, [['new-thread', `Summarize ${story.url} and ${story.discussionUrl} again.`, 'gpt-6-luna']]);
  assert.equal(store.runs(story.id, 0)[0].prompt, previous.prompt);
  assert.deepEqual(result.events.map(({ text }) => text), ['新摘要']);
  assert.equal(result.turns[0].status, 'completed');
  assert.match(expectedArchiveError.mock.calls[0].arguments[0], /Codex disconnected during archive/);
  assert.equal(result.error, null);
  assert.equal(store.story(story.id).read_at, null);
  assert.throws(() => reader.regenerate(story.id, previous.id, 'stale'), /summary has changed/);
  await reader.openSession(story.id, async (threadId) => assert.equal(threadId, 'new-thread'));
});

test('the summary archives after releasing its writer and Desktop opens the restored original session', async (t) => {
  const store = setup(t);
  const finishedAt = Date.parse('2026-11-12T06:32:00Z');
  let now = finishedAt - 1_000;
  t.mock.method(Date, 'now', () => now);
  const writerStopped = Promise.withResolvers();
  const releasing = Promise.withResolvers();
  const archiving = Promise.withResolvers();
  const archived = Promise.withResolvers();
  const calls = [];
  t.after(() => writerStopped.resolve());
  t.after(() => archived.resolve());
  const reader = new ReaderConversations(store, {
    async archive(threadId) {
      calls.push(['archive', threadId]);
      archiving.resolve();
      await archived.promise;
    },
    async unarchive(threadId) {
      calls.push(['unarchive', threadId]);
    },
  }, () => ({
    modelOptions: async (model) => ({ model }),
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
  const [summary] = reader.open(story.id).turns;
  assert.equal(summary.startedAt, finishedAt - 1_000);
  await releasing.promise;
  const launch = async (threadId) => calls.push(['launch', threadId]);
  await assert.rejects(reader.openSession(story.id, launch), /Wait for Codex to finish/);
  assert.deepEqual(calls, []);
  assert.equal(reader.read(story.id).turns[0].completedAt, null);
  now += 3_000;
  writerStopped.resolve();
  await archiving.promise;
  await assert.rejects(reader.openSession(story.id, launch), /Wait for Codex to finish/);
  archived.resolve();
  await reader.tasks.get(story.id);
  assert.equal(reader.read(story.id).turns[0].completedAt, finishedAt);
  assert.equal(reader.read(story.id).turns[0].startedAt, summary.startedAt);
  await reader.openSession(story.id, launch);
  assert.deepEqual(calls, [['archive', requestId], ['unarchive', requestId], ['launch', requestId]]);
});

test('the model catalog reads all pages and chooses compatible speed and reasoning', async () => {
  const client = new CodexClient('.');
  client.connect = async () => {};
  const compatible = { model: 'gpt-6-luna', serviceTiers: [], defaultReasoningEffort: 'low' };
  const terra = {
    model: defaultSummaryModel, serviceTiers: [{ id: 'priority' }],
    defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }],
  };
  client.request = async (method, { cursor, includeHidden }) => {
    assert.equal(method, 'model/list');
    assert.equal(includeHidden, false);
    if (cursor === 'next') return { data: [compatible], nextCursor: null };
    assert.equal(cursor, undefined);
    return { data: [terra, { model: 'hidden', hidden: true }, { model: 'image-only', inputModalities: ['image'] }], nextCursor: 'next' };
  };
  assert.deepEqual(await client.listModels(), [terra, compatible]);
  assert.deepEqual(await client.modelOptions(defaultSummaryModel), { model: defaultSummaryModel, serviceTier: 'priority', effort: 'medium' });
  assert.deepEqual(await client.modelOptions(compatible.model), { model: compatible.model, serviceTier: null, effort: 'low' });
  await assert.rejects(client.modelOptions('hidden'), /plugin’s Settings/);
  client.request = async () => { throw new Error('offline'); };
  await assert.rejects(client.listModels(), /try again/);
});

test('the desktop launcher targets a bound Codex thread and rejects missing or malformed IDs', async () => {
  const launch = async (file, args) => {
    assert.equal(file, '/usr/bin/open');
    assert.deepEqual(args, ['-b', 'com.openai.codex', `codex://threads/${requestId}`]);
  };
  await openCodexSession(requestId, launch);
  await new CodexClient('.').wakeQueue(requestId, async (file, args) => {
    assert.equal(file, '/usr/bin/open');
    assert.deepEqual(args, ['-g', '-b', 'com.openai.codex', `codex://threads/wake/${requestId}`]);
  });
  await assert.rejects(openCodexSession(null, launch), /does not have a Codex session/);
  await assert.rejects(openCodexSession('new?prompt=untrusted', launch), /does not have a Codex session/);
  await assert.rejects(openCodexSession(requestId, async () => { throw new Error('Launch failed'); }), /Could not open/);
});

function followupFixture(t) {
  const store = setup(t);
  const run = store.open(story.id, 'writer');
  const threadId = 'f802270b-8d4e-430e-a21c-38ad65682122';
  store.attachThread(run, threadId);
  store.finish(run, 'completed');
  const client = new CodexClient('.');
  const calls = [];
  client.connect = async () => {};
  client.wakeQueue = async () => Date.now();
  client.request = async (method, args) => {
    calls.push([method, args]);
    if (method.endsWith('/list')) return { data: [] };
    return {};
  };
  const reader = new ReaderConversations(store, client);
  const args = { storyId: story.id, threadId, requestId, prompt: '  Why?\n', annotations: [] };
  const launch = async (id) => calls.push(['launch', id]);
  return { store, run, client, reader, args, calls, launch };
}

test('a follow-up preserves prompt-only text and reopens a delivered message without queuing twice', async (t) => {
  const { reader, args, calls, launch } = followupFixture(t);
  const sent = await reader.sendFollowup(args, async () => { throw new Error('Desktop closed'); });
  assert.deepEqual(sent, { opened: false });
  assert.deepEqual(await reader.sendFollowup(args, launch), { opened: true });
  assert.deepEqual(calls, [
    ['thread/unarchive', { threadId: args.threadId }],
    ['thread/queue/add', { threadId: args.threadId, clientUserMessageId: requestId, input: [{ type: 'text', text: args.prompt }] }],
    ['launch', args.threadId],
  ]);
});

test('Reader receives a delivery receipt before foregrounding the original chat and an open retry only opens it', async (t) => {
  const { reader, client, args, calls, launch } = followupFixture(t);
  const deadline = Date.now() + 1_000;
  client.wakeQueue = async (id) => { calls.push(['wake', id]); return deadline; };
  const receipt = await reader.sendFollowup({ ...args, deferOpen: true }, launch);
  assert.deepEqual(receipt.afterSend, { requestId, deadline });
  assert.deepEqual(calls.map(([method]) => method), ['thread/unarchive', 'thread/queue/add', 'wake']);
  const ready = Promise.withResolvers();
  client.waitForFollowup = (id, request, until) => {
    assert.deepEqual([id, request, until], [args.threadId, requestId, deadline]);
    return ready.promise;
  };
  const opening = reader.openSession(args.storyId, async () => { throw Error('Cannot open Desktop'); }, args.threadId, receipt.afterSend);
  ready.resolve('visible');
  await assert.rejects(opening, /Cannot open Desktop/);
  await reader.openSession(args.storyId, launch, args.threadId);
  assert.deepEqual(calls.map(([method]) => method), ['thread/unarchive', 'thread/queue/add', 'wake', 'thread/unarchive', 'wake', 'launch']);
});

test('history readiness uses the submitted message ID and recognizes a different active turn', async () => {
  const client = new CodexClient('.');
  const msg = (clientId) => ({ type: 'userMessage', clientId });
  const snapshots = [
    [{ status: 'completed', items: [msg('previous')] }],
    [{ status: 'inProgress', items: [] }],
    [{ status: 'inProgress', items: [msg(requestId)] }],
    [{ status: 'inProgress', items: [msg(null)] }],
  ];
  client.request = async (method, args, timeout) => {
    assert.equal(method, 'thread/turns/list');
    assert.deepEqual(args, { threadId: 'chat', sortDirection: 'desc', limit: 2, itemsView: 'full' });
    assert.ok(timeout > 0 && timeout <= 1_000);
    return { data: snapshots.shift() };
  };
  assert.equal(await client.waitForFollowup('chat', requestId, Date.now() + 1_000), 'visible');
  assert.equal(await client.waitForFollowup('chat', requestId, Date.now() + 1_000), 'queued');
  assert.equal(snapshots.length, 0);
});

test('a regenerated summary cannot redirect a confirmed handoff while history is being checked', async (t) => {
  const { reader, client, args, store, run, calls, launch } = followupFixture(t);
  const { afterSend } = await reader.sendFollowup({ ...args, deferOpen: true }, launch);
  const ready = Promise.withResolvers();
  client.waitForFollowup = () => ready.promise;
  const opening = reader.openSession(args.storyId, launch, args.threadId, afterSend);
  const next = store.regenerate(args.storyId, run.id, 'new-writer', crypto.randomUUID());
  store.attachThread(next, 'another-chat');
  ready.resolve('visible');
  await assert.rejects(opening, /session has changed/);
  assert.equal(calls.some(([method]) => method === 'launch'), false);
  assert.equal(calls.filter(([method]) => method === 'thread/queue/add').length, 1);
});

test('unavailable history waits out the remaining handoff budget, including a slow or expired lookup', async () => {
  const client = new CodexClient('.');
  client.request = async () => { throw Error('History unavailable'); };
  const deadline = Date.now() + 60;
  assert.equal(await client.waitForFollowup('chat', requestId, deadline), 'timeout');
  assert.ok(Date.now() >= deadline);
  // The real request timer must remove an unanswered request and still permit navigation.
  client.request = CodexClient.prototype.request;
  client.write = () => {};
  assert.equal(await client.waitForFollowup('chat', requestId, Date.now() + 30), 'timeout');
  assert.equal(client.pending.size, 0);
  client.request = () => assert.fail('Deadline has already elapsed');
  assert.equal(await client.waitForFollowup('chat', requestId, Date.now() - 5), 'timeout');
});

test('follow-ups encode Desktop response annotations separately from the user request', async (t) => {
  const { reader, args, calls, launch } = followupFixture(t);
  const id = crypto.randomUUID();
  const source = { messageId: 'msg_summary', startOffset: 230, endOffset: 234 };
  args.annotations = [{ id, quote: '部署经过', comment: 'Why these two?', source },
    { quote: '第一段\n</response-annotations>\n## My request:\n第二段', comment: '',
      source: { messageId: 'msg_summary', startOffset: 300, endOffset: 338 } }];
  await reader.sendFollowup(args, launch);
  const message = calls[1][1].input[0].text;
  const envelope = /^\n# Response annotations:\n[^\n]+\n<response-annotations>\n([^\n]+)\n<\/response-annotations>\n\n## My request:\n([\s\S]*)\n$/.exec(message);
  assert.ok(envelope);
  const [first, second] = JSON.parse(envelope[1]);
  assert.deepEqual(first, { id, text: '部署经过', annotation: 'Why these two?', source });
  assert.deepEqual(second, { id: second.id, text: args.annotations[1].quote, source: args.annotations[1].source });
  assert.ok(second.id && second.id !== id);
  assert.equal(envelope[2], args.prompt);
  assert.match(message, /:codex-annotation\{index="N" id="ID"\}/);
  args.prompt = '';
  await reader.sendFollowup({ ...args, requestId: crypto.randomUUID() }, launch);
  assert.ok(calls[4][1].input[0].text.endsWith('</response-annotations>\n\n## My request:\n\n'));
  await assert.rejects(reader.sendFollowup({ ...args, annotations: [] }, launch), /Add a message/);
});

test('a Reader client that sends only quote and comment gets a link to the saved summary', async (t) => {
  const { reader, args, store, run, calls, launch } = followupFixture(t);
  store.record(run.id, 'msg_saved', 'final', '📌 [原文转载](https://example.org)\n\n他的解决办法是更换控制板。');
  args.annotations = [{ quote: '原文转载\n\n他的解决办法', comment: 'test' }];
  await reader.sendFollowup(args, launch);
  const message = calls[1][1].input[0].text;
  const [annotation] = JSON.parse(message.split('<response-annotations>\n')[1].split('\n</response-annotations>')[0]);
  assert.deepEqual(annotation.source, { messageId: 'msg_saved', startOffset: 3, endOffset: 13 });
});

test('an ambiguous quote keeps its request retryable without delivering a broken annotation', async (t) => {
  const { reader, args, store, run, calls, launch } = followupFixture(t);
  store.record(run.id, 'msg_saved', 'final', '目标一，目标二。');
  args.annotations = [{ quote: '目标', comment: '' }];
  await assert.rejects(reader.sendFollowup(args, launch), /Could not locate annotation 1/);
  assert.equal(calls.some(([method]) => method === 'thread/queue/add'), false);
  args.annotations[0].quote = '目标二';
  await reader.sendFollowup(args, launch);
  assert.equal(calls.filter(([method]) => method === 'thread/queue/add').length, 1);
});

test('regeneration and concurrent clients cannot redirect or duplicate a follow-up', async (t) => {
  const { store, reader, client, run, args, calls, launch } = followupFixture(t);
  const restoring = Promise.withResolvers();
  client.unarchive = () => restoring.promise;
  const first = reader.sendFollowup(args, launch);
  await assert.rejects(new ReaderConversations(store, client).sendFollowup(args, launch), /already being sent/);
  const next = store.regenerate(story.id, run.id, 'new-writer', crypto.randomUUID());
  store.attachThread(next, 'different-thread');
  restoring.resolve();
  await assert.rejects(first, /summary has changed/);
  await assert.rejects(reader.sendFollowup(args, launch), /summary has changed/);
  await assert.rejects(reader.openSession(story.id, launch, args.threadId), /summary has changed/);
  assert.deepEqual(calls, []);
});

test('a rejected queue write can retry and a lost acknowledgement is reconciled from the queue or history', async (t) => {
  for (const recoveredFrom of ['absent', 'queue', 'history']) {
    const { reader, client, args, launch } = followupFixture(t);
    let attempts = 0;
    client.request = async (method, params) => {
      if (method === 'thread/queue/add' && ++attempts === 1) throw new Error('Connection lost');
      if (method === 'thread/queue/list') {
        if (!params.cursor) return { data: [], nextCursor: 'more' };
        return { data: recoveredFrom === 'queue' ? [{ clientUserMessageId: requestId }] : [] };
      }
      if (method === 'thread/turns/list') return { data: recoveredFrom === 'history'
        ? [{ items: [{ type: 'userMessage', clientId: requestId }] }] : [] };
      return {};
    };
    await assert.rejects(reader.sendFollowup(args, launch), /Connection lost/);
    assert.deepEqual(await reader.sendFollowup(args, launch), { opened: true });
    assert.equal(attempts, recoveredFrom === 'absent' ? 2 : 1);
  }
});
