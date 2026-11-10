import { randomUUID } from 'node:crypto';

const isAnswer = (item) => item.type === 'agentMessage' && item.phase !== 'commentary';

export class ReaderConversations {
  constructor(store, codex) {
    this.store = store;
    this.codex = codex;
    this.owner = randomUUID();
    this.tasks = new Map();
    this.restores = new Map();
  }

  open(id) {
    const run = this.store.open(id, this.owner);
    if (run) this.work(run, () => this.generate(run));
    else this.refresh(id);
    return this.snapshot(id);
  }

  send(id, prompt, requestId) {
    const run = this.store.followUp(id, prompt, this.owner, requestId);
    if (run) this.work(run, () => this.generate(run));
    return this.snapshot(id);
  }

  retry(id, failedId, requestId) {
    const run = this.store.retry(id, failedId, this.owner, requestId);
    if (run) this.work(run, () => this.generate(run));
    return this.snapshot(id);
  }

  read(id, cursor) {
    this.recoverExpired(id);
    return this.snapshot(id, cursor);
  }

  snapshot(id, cursor) {
    return { ...this.store.conversation(id, cursor), checking: this.restores.has(id) };
  }

  work(run, fn) {
    const lease = setInterval(() => this.store.renew(run), 5_000);
    const task = Promise.resolve().then(fn).catch((error) => {
      this.store.finish(run, 'failed', error.message);
    }).finally(() => {
      clearInterval(lease);
      this.tasks.delete(run.story_id);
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
    const story = this.store.story(id);
    const runs = this.store.runs(id);
    const latest = runs.at(-1);
    if (!story.thread_id || !runs.some((run) => run.turn_id) || latest?.status === 'running' || this.restores.has(id)) return;
    const task = this.codex.history(story.thread_id).then((history) => {
      const turns = new Map(history.map((turn) => [turn.id, turn]));
      for (const run of runs) {
        const turn = turns.get(run.turn_id);
        if (run.status === 'completed' && turn?.status === 'completed') this.restoreItems(run.id, turn.items);
      }
      if (this.store.latestRun(id)?.id === latest.id) this.store.setThreadError(id, null);
    }).catch((error) => {
      if (this.store.latestRun(id)?.id === latest.id) this.store.setThreadError(id, `Could not load this Codex session. ${error.message}`);
    }).finally(() => this.restores.delete(id));
    this.restores.set(id, task);
  }

  restoreItems(runId, items = []) {
    for (const item of items) {
      if (isAnswer(item)) this.store.record(runId, item.id, 'final', item.text);
    }
  }

  async recover(run) {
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
        this.store.finish(run, turn.status, turn.error?.message ?? null);
        return;
      }
    }
    this.store.finish(run, 'interrupted', 'The response was interrupted. You can retry in this session.');
  }

  async generate(run) {
    const story = this.store.story(run.story_id);
    let threadId = story.thread_id;
    if (!threadId) {
      threadId = await this.codex.newThread(story.title);
      this.store.attachThread(run, threadId);
    } else {
      try {
        await this.codex.resume(threadId);
        this.store.setThreadError(story.id, null);
      } catch (error) {
        const message = `Could not resume this Codex session. ${error.message}`;
        this.store.setThreadError(story.id, message);
        throw new Error(message);
      }
    }

    const commentary = new Set();
    let rejectedModel = false;
    const turn = await this.codex.run(threadId, run, (method, params) => {
      if (!this.store.owns(run)) throw new Error('This response is being recovered.');
      const item = params.item;
      if (method === 'turn/started') this.store.bindTurn(run, params.turn.id);
      if (method === 'model/rerouted' && params.fromModel !== params.toModel) rejectedModel = true;
      if (rejectedModel) return;
      if (method === 'item/started' && item.type === 'agentMessage' && item.phase === 'commentary') commentary.add(item.id);
      if (method === 'item/agentMessage/delta' && !commentary.has(params.itemId)) {
        this.store.record(run.id, params.itemId, 'delta', params.delta);
      }
      if (method === 'item/completed' && item.type === 'agentMessage') {
        if (isAnswer(item)) this.store.record(run.id, item.id, 'final', item.text);
        else if (!commentary.has(item.id)) this.store.record(run.id, item.id, 'remove', '');
      }
    });

    if (rejectedModel || turn.rerouted) {
      this.store.clearOutput(run.id);
      this.store.finish(run, 'failed', 'Codex could not keep GPT‑6.1 Terra Fast. The response was stopped.');
      return;
    }
    this.store.bindTurn(run, turn.id);
    this.restoreItems(run.id, turn.items);
    this.store.finish(run, turn.status, turn.error?.message ?? null);
  }
}
