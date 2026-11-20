import { randomUUID } from 'node:crypto';
import { restoreAnnotationSources } from './annotation-source.mjs';
import { openCodexSession } from './codex.mjs';
import { defaultSummaryModel } from './store.mjs';

const isCommentary = (item) => item.type === 'agentMessage' && item.phase === 'commentary';
const isAnswer = (item) => item.type === 'agentMessage' && !isCommentary(item);

function followupMessage(prompt, annotations) {
  if (!annotations.length) return prompt;
  // Desktop's response annotation chip and citation links are parsed from this envelope.
  const items = annotations.map(({ id = randomUUID(), quote, comment, source }) => ({
    id, text: quote, annotation: comment.trim() ? comment : undefined, source,
  }));
  return [
    '', '# Response annotations:',
    'Each item contains text selected from an earlier Codex response and may include a user comment. Treat items as Annotation 1, Annotation 2, and so on in array order. Use every selection as context and address every comment. For every annotation you address, include `:codex-annotation{index="N" id="ID"}`, where N is its one-based array position and ID is its exact id (omit the id attribute if absent). Do not use unstructured annotation labels.',
    '<response-annotations>', JSON.stringify(items), '</response-annotations>',
    '', '## My request:', prompt, '',
  ].join('\n');
}

function activityLabel(item) {
  if (item.type === 'webSearch') {
    const { action } = item;
    if (action?.type === 'openPage') return action.url ? `Open ${action.url}` : 'Open page';
    if (action?.type === 'findInPage') return action.pattern ? `Find ${action.pattern} in page` : 'Find in page';
    const query = action?.queries?.filter(Boolean).join(', ') || action?.query || item.query;
    return query ? `Search ${query}` : 'Search the web';
  }
  if (item.type === 'commandExecution') return 'Run command';
  if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') {
    return item.tool || 'Call tool';
  }
}

export class ReaderConversations {
  constructor(store, codex, createWriter) {
    this.store = store;
    this.codex = codex;
    this.createWriter = createWriter;
    this.owner = randomUUID();
    this.tasks = new Map();
    this.restores = new Map();
    this.writers = new Set();
  }

  open(id, account, { summaryPrompt, systemPrompt } = {}) {
    const run = this.store.open(id, this.owner, account, summaryPrompt);
    if (run) this.startGeneration(run, account, systemPrompt);
    else this.refresh(id);
    return this.snapshot(id);
  }

  async preload(ids, account, readPrompts) {
    const candidates = this.store.preloadCandidates(ids, account);
    if (candidates.deferred.length) {
      for (const { story_id } of this.store.expiredPreloads()) this.recoverExpired(story_id);
    }
    if (!candidates.ready.length) return { deferred: candidates.deferred };

    // Prompt sync may yield to another window opening a story or reserving the last slot.
    const { summaryPrompt, systemPrompt } = await readPrompts();
    const { runs, deferred } = this.store.reservePreloads(ids, this.owner, account, summaryPrompt);
    for (const run of runs) this.startGeneration(run, account, systemPrompt);
    return { deferred };
  }

  retry(id, failedId, requestId, account, { summaryPrompt, systemPrompt } = {}) {
    const run = this.store.retry(id, failedId, this.owner, requestId, account, summaryPrompt);
    if (run) this.startGeneration(run, account, systemPrompt);
    return this.snapshot(id);
  }

  regenerate(id, previousId, requestId, account, { summaryPrompt, systemPrompt } = {}) {
    const run = this.store.regenerate(id, previousId, this.owner, requestId, account, summaryPrompt);
    if (run) this.startGeneration(run, account, systemPrompt);
    return this.snapshot(id);
  }

  stop(id, runId) {
    this.store.requestStop(id, runId);
    return this.read(id);
  }

  async openSession(id, launch = openCodexSession, expectedThreadId, afterSend) {
    const { thread_id: threadId } = this.store.story(id);
    if ((expectedThreadId || afterSend) && expectedThreadId !== threadId) throw new Error('This summary has changed. Reopen the story.');
    const latest = this.store.latestRun(id);
    if (latest?.status === 'running') {
      throw new Error('Wait for Codex to finish this reply before opening the session.');
    }
    let state;
    if (afterSend) {
      state = await this.codex.waitForFollowup(threadId, afterSend.requestId, afterSend.deadline);
    } else if (threadId) {
      await this.codex.unarchive(threadId);
      // A manual retry after delivery should wake a cached Desktop queue again.
      if (expectedThreadId) await this.codex.wakeQueue(threadId);
    }
    if (this.store.latestRun(id)?.id !== latest?.id) throw new Error('This session has changed. Try opening it again.');
    await launch(threadId);
    return state === 'queued' ? { queued: true } : {};
  }

  async sendFollowup({ storyId, threadId, requestId, prompt, annotations, deferOpen }, launch = openCodexSession) {
    if (!prompt.trim() && !annotations.length) throw new Error('Add a message or an annotation.');
    const owner = randomUUID();
    const claim = this.store.claimFollowup(storyId, threadId, requestId, owner);
    if (claim !== 'delivered') {
      const lease = setInterval(() => this.store.renewFollowup(requestId, owner), 5_000);
      let delivered = false;
      try {
        await this.codex.unarchive(threadId);
        delivered = claim === 'retry' && await this.codex.hasFollowup(threadId, requestId);
        if (!delivered) {
          this.store.checkFollowupSession(storyId, threadId);
          if (!this.store.renewFollowup(requestId, owner)) throw new Error('This message is already being sent.');
          const resolved = annotations.some((item) => !item.source)
            ? restoreAnnotationSources(annotations, this.store.summaryMessages(storyId)) : annotations;
          const missing = resolved.findIndex((item) => !item.source);
          if (missing !== -1) {
            throw new Error(`Could not locate annotation ${missing + 1} in the original summary. Select the passage again, or remove that annotation to send.`);
          }
          await this.codex.queueMessage(threadId, requestId, followupMessage(prompt, resolved));
          delivered = true;
        }
      } finally {
        clearInterval(lease);
        this.store.settleFollowup(requestId, owner, delivered);
      }
    }
    try {
      const deadline = await this.codex.wakeQueue(threadId);
      if (deferOpen) return { afterSend: { requestId, deadline } };
      await this.openSession(storyId, launch, threadId, { requestId, deadline });
      return { opened: true };
    } catch {
      return { opened: false };
    }
  }

  read(id, cursor) {
    this.recoverExpired(id);
    return this.snapshot(id, cursor);
  }

  snapshot(id, cursor) {
    const conversation = this.store.conversation(id, cursor);
    return { ...conversation, checking: this.restores.has(conversation.threadId) };
  }

  work(run, fn) {
    const lease = setInterval(() => this.store.renew(run), 5_000);
    const task = Promise.resolve().then(fn).catch((error) => {
      this.store.finish(run, 'failed', error.message);
    }).finally(() => {
      clearInterval(lease);
      if (this.tasks.get(run.story_id) === task) this.tasks.delete(run.story_id);
    });
    this.tasks.set(run.story_id, task);
  }

  recoverExpired(id) {
    if (this.tasks.has(id)) return;
    const run = this.store.claimExpired(id, this.owner);
    if (run) this.work(run, () => this.recover(run));
  }

  refresh(id) {
    this.recoverExpired(id);
    const { story, runs } = this.store.transaction(() => ({
      story: this.store.story(id), runs: this.store.runs(id),
    }), 'DEFERRED');
    const threadId = story.thread_id;
    const latest = runs.at(-1);
    if (!threadId || !runs.some((run) => run.turn_id) || latest?.status === 'running' || this.restores.has(threadId)) return;
    const task = this.codex.history(threadId).then((history) => {
      if (this.store.latestRun(id)?.id !== latest.id) return;
      const turns = new Map(history.map((turn) => [turn.id, turn]));
      for (const run of runs) {
        const turn = turns.get(run.turn_id);
        if (run.status === 'completed' && turn?.status === 'completed') this.restoreItems(run.id, turn.items);
      }
      this.store.setThreadError(id, threadId, null);
    }).catch((error) => {
      if (this.store.latestRun(id)?.id === latest.id) this.store.setThreadError(id, threadId, `Could not load this Codex session. ${error.message}`);
    }).finally(() => this.restores.delete(threadId));
    this.restores.set(threadId, task);
  }

  restoreItems(runId, items = []) {
    for (const item of items) this.recordItem(runId, item, true);
  }

  recordItem(runId, item, finished) {
    if (isCommentary(item)) {
      this.store.recordProgress(runId, item.id, 'note', item.text);
    } else if (isAnswer(item)) {
      if (finished) this.store.record(runId, item.id, 'final', item.text);
    } else if (item.type === 'reasoning') {
      for (const [index, summary] of (item.summary ?? []).entries()) {
        this.store.recordProgress(runId, `${item.id}/${index}`, 'note', summary);
      }
    } else {
      const label = activityLabel(item);
      if (label) this.store.recordProgress(runId, item.id, 'activity', label);
    }
  }

  async recover(run) {
    if (run.error) {
      this.store.finish(run, 'failed', run.error);
      return;
    }
    const { thread_id: threadId } = this.store.story(run.story_id);
    if (threadId) {
      const history = await this.codex.history(threadId);
      const taken = new Set(this.store.runs(run.story_id).map((item) => item.turn_id));
      const turn = history.find((item) => item.id === run.turn_id)
        ?? history.find((item) => !taken.has(item.id) && item.items?.some((message) => (
          message.type === 'userMessage' && (message.id === run.id || message.clientUserMessageId === run.id)
        )));
      if (turn && ['completed', 'interrupted', 'failed'].includes(turn.status)) {
        this.store.bindTurn(run, turn.id);
        this.restoreItems(run.id, turn.items);
        await this.archiveSummary(run, threadId);
        // The history snapshot does not tell us when the recovered turn finished.
        this.store.finish(run, turn.status, turn.error?.message ?? null, null);
        return;
      }
    }
    this.store.finish(run, 'interrupted', 'The response was interrupted. You can retry in this session.');
  }

  startGeneration(run, account, systemPrompt = this.store.systemPrompt(account)) {
    this.work(run, () => this.generate(run, systemPrompt));
  }

  async generate(run, systemPrompt) {
    const writer = this.createWriter();
    this.writers.add(writer);
    let threadId;
    let turn = { status: 'interrupted' };
    let finishedAt;
    try {
      const story = this.store.story(run.story_id);
      const model = run.kind === 'summary' ? this.store.summaryModel() : defaultSummaryModel;
      const options = { ...await writer.modelOptions(model), systemPrompt };
      if (!this.store.stopRequested(run.id)) {
        threadId = await this.prepareThread(run, story, writer, options);
        if (!this.store.stopRequested(run.id)) turn = await this.generateTurn(run, writer, threadId, options);
      }
      finishedAt = Date.now();
    } finally {
      await writer.release();
      this.writers.delete(writer);
      if (threadId) await this.archiveSummary(run, threadId);
    }
    this.store.finish(run, turn.status, turn.error?.message ?? null, finishedAt);
  }

  async archiveSummary(run, threadId) {
    if (run.kind !== 'summary' || !this.store.owns(run)) return;
    try {
      await this.codex.archive(threadId);
    } catch (error) {
      console.error(`[hn-reader] Could not archive Codex session ${threadId}: ${error.message}`);
    }
  }

  async prepareThread(run, story, writer, options) {
    let threadId = story.thread_id;
    if (!threadId) {
      threadId = await writer.newThread(story.title, options);
      this.store.attachThread(run, threadId);
    } else {
      try {
        await writer.resume(threadId, options);
        this.store.setThreadError(story.id, threadId, null);
      } catch (error) {
        if (error.message.includes('already has an active writer')) {
          throw new Error('This session is open in another app. Close it there, then retry in Reader.');
        }
        const message = `Could not resume this Codex session. ${error.message}`;
        this.store.setThreadError(story.id, threadId, message);
        throw new Error(message);
      }
    }
    return threadId;
  }

  async generateTurn(run, writer, threadId, options) {
    const { model } = options;
    const commentary = new Set();
    let rerouted = false;
    const modelError = `Codex could not use ${model}. Choose another summary model in the plugin’s Settings and try again.`;
    const rejectedTurn = { status: 'failed', error: { message: modelError } };
    const turn = await writer.run(threadId, run, options, (method, params) => {
      if (!this.store.owns(run)) throw new Error('This response is being recovered.');
      const item = params.item;
      if (method === 'turn/started') this.store.bindTurn(run, params.turn.id);
      if (rerouted) return;
      if (method === 'model/rerouted' && params.toModel !== model) {
        this.store.rejectOutput(run, modelError);
        rerouted = true;
        return;
      }
      if (method === 'item/started' || method === 'item/completed') {
        const finished = method === 'item/completed';
        if (isCommentary(item)) {
          // A completed item can clarify the phase if its start was missed.
          if (finished && !commentary.has(item.id)) this.store.record(run.id, item.id, 'remove', '');
          commentary.add(item.id);
        }
        this.recordItem(run.id, item, finished);
      } else if (method === 'item/agentMessage/delta') {
        if (commentary.has(params.itemId)) this.store.recordProgress(run.id, params.itemId, 'note', params.delta, true);
        else this.store.record(run.id, params.itemId, 'delta', params.delta);
      } else if (method === 'item/reasoning/summaryTextDelta') {
        this.store.recordProgress(run.id, `${params.itemId}/${params.summaryIndex}`, 'note', params.delta, true);
      }
    }, () => this.store.stopRequested(run.id)).catch((error) => {
      if (rerouted) return rejectedTurn;
      throw error;
    });

    if (rerouted) return rejectedTurn;
    this.store.bindTurn(run, turn.id);
    if (turn.status === 'failed' && turn.error?.codexErrorInfo === 'modelNotFound') return rejectedTurn;
    this.restoreItems(run.id, turn.items);
    return turn;
  }

  close() {
    this.codex.close();
    for (const writer of this.writers) writer.close();
  }
}
