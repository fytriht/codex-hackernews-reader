import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { defaultSystemPrompt } from './summary-prompt.mjs';

const threadPermissions = {
  sandbox: 'danger-full-access',
  approvalPolicy: 'on-request',
  approvalsReviewer: 'auto_review',
};

function threadModel({ model, serviceTier, effort }) {
  return { model, serviceTier, ...(effort && { config: { model_reasoning_effort: effort } }) };
}

const handoffWaitMs = 1_000;

function hasUserMessage(turn, requestId) {
  return turn.items?.some((item) => item.type === 'userMessage' && item.clientId === requestId);
}

async function launchSession(threadId, background, run = promisify(execFile)) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(threadId ?? '')) {
    throw new Error('This story does not have a Codex session yet.');
  }
  try {
    const flags = background ? ['-g'] : [];
    const path = background ? `wake/${threadId}` : threadId;
    await run('/usr/bin/open', [...flags, '-b', 'com.openai.codex', `codex://threads/${path}`], { timeout: 10_000 });
  } catch {
    throw new Error('Could not open this session in Codex Desktop.');
  }
}

export function openCodexSession(threadId, run) {
  return launchSession(threadId, false, run);
}

export class CodexClient {
  constructor(cwd, binary = process.env.HN_CODEX_BIN || process.env.CODEX_CLI_PATH || process.env.CODEX_APP_RUNTIME_CLI_PATH || 'codex') {
    this.cwd = cwd;
    this.binary = binary;
    this.pending = new Map();
    this.active = new Map();
    this.loaded = new Set();
    this.nextId = 0;
  }

  connect() {
    this.ready ??= this.start();
    return this.ready;
  }

  async start() {
    const child = spawn(this.binary, [
      'app-server', '--enable', 'fast_mode', '--disable', 'plugins', '--disable', 'hooks',
      '--enable', 'shell_tool', '--enable', 'unified_exec', '--disable', 'request_permissions_tool',
      '-c', 'model_provider="openai"', '-c', 'web_search="live"', '-c', 'mcp_servers={}',
    ], { cwd: this.cwd, stdio: ['pipe', 'pipe', 'ignore'] });
    this.child = child;
    const disconnected = (error) => {
      if (this.child !== child) return;
      this.child = undefined;
      this.ready = undefined;
      this.loaded.clear();
      for (const request of this.pending.values()) request.reject(error);
      for (const run of this.active.values()) run.reject(error);
    };
    child.once('error', disconnected);
    child.once('close', () => disconnected(new Error('The Codex session service disconnected.')));
    child.stdin.on('error', (error) => {
      child.kill();
      disconnected(error);
    });
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      try { this.receive(JSON.parse(line)); } catch (error) { console.error(`[hn-reader] Codex event: ${error.message}`); }
    });
    try {
      await this.request('initialize', { clientInfo: { name: 'hn_reader', version: '0.2.17' }, capabilities: { experimentalApi: true } });
      this.write({ method: 'initialized' });
    } catch (error) {
      child.kill();
      throw error;
    }
  }

  write(message) {
    if (!this.child?.stdin.writable) throw new Error('The Codex session service is not connected.');
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  request(method, params, timeout = 25_000) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const finish = (callback) => (value) => {
        clearTimeout(timer);
        this.pending.delete(id);
        callback(value);
      };
      const entry = { resolve: finish(resolve), reject: finish(reject) };
      const timer = setTimeout(() => entry.reject(new Error(`The Codex request timed out (${method}).`)), timeout);
      this.pending.set(id, entry);
      try { this.write({ id, method, params }); } catch (error) { entry.reject(error); }
    });
  }

  receive(message) {
    if (message.id !== undefined) {
      if (message.method) {
        this.write({ id: message.id, error: { code: -32601, message: 'This reader does not handle interactive tool requests.' } });
      } else if (message.error) {
        this.pending.get(message.id)?.reject(new Error(message.error.message));
      } else {
        this.pending.get(message.id)?.resolve(message.result);
      }
      return;
    }
    const params = message.params;
    const run = this.active.get(params?.threadId);
    if (!run) return;
    const turnId = params.turnId ?? params.turn?.id;
    if (run.turnId && turnId && turnId !== run.turnId) return;
    try {
      if (message.method === 'turn/started') run.turnId = turnId;
      run.onEvent(message.method, params);
      if (message.method === 'model/rerouted' && params.toModel !== run.model) {
        this.interrupt(params.threadId, turnId).catch(() => {});
      }
      if (message.method === 'turn/completed') run.resolve(params.turn);
    } catch (error) {
      this.interrupt(params.threadId, turnId).catch(() => {});
      run.reject(error);
    }
  }

  async listModels() {
    const models = [];
    try {
      await this.connect();
      let cursor;
      do {
        const page = await this.request('model/list', { limit: 100, includeHidden: false, cursor });
        models.push(...page.data.filter(({ model, hidden, inputModalities }) => (
          model && !hidden && (inputModalities?.includes('text') ?? true)
        )));
        cursor = page.nextCursor;
      } while (cursor);
    } catch (error) {
      throw new Error('Could not load Codex models. Check your Codex sign-in and try again.', { cause: error });
    }
    return models;
  }

  async readChatgptAccountId() {
    await this.connect();
    const { account, workspaceRouting } = await this.request('account/read', { refreshToken: false }, 2_000);
    return account?.type === 'chatgpt' ? workspaceRouting?.chatgptAccountId ?? null : null;
  }

  async modelOptions(model) {
    const entry = (await this.listModels()).find((entry) => entry.model === model);
    if (!entry) throw new Error(`${model} is unavailable in Codex. Choose another summary model in the plugin’s Settings.`);
    return {
      model,
      serviceTier: entry.serviceTiers?.some(({ id }) => id === 'priority') ? 'priority' : null,
      effort: entry.supportedReasoningEfforts?.some(({ reasoningEffort }) => reasoningEffort === 'medium')
        ? 'medium' : entry.defaultReasoningEffort,
    };
  }

  async newThread(title, options) {
    const { thread } = await this.request('thread/start', {
      ...threadModel(options), cwd: this.cwd, ...threadPermissions,
      ephemeral: false, serviceName: 'hn_reader',
      developerInstructions: options.systemPrompt ?? defaultSystemPrompt,
    });
    this.loaded.add(thread.id);
    // Naming is useful in the native chat list, but doesn't affect the binding.
    this.request('thread/name/set', { threadId: thread.id, name: `Hacker News · ${title}` }).catch(() => {});
    return thread.id;
  }

  async resume(threadId, options) {
    await this.connect();
    if (this.loaded.has(threadId)) return;
    await this.unarchive(threadId);
    await this.request('thread/resume', {
      threadId, excludeTurns: true, ...threadModel(options), ...threadPermissions,
      developerInstructions: options.systemPrompt ?? defaultSystemPrompt,
    });
    this.loaded.add(threadId);
  }

  async archive(threadId) {
    await this.connect();
    await this.request('thread/archive', { threadId });
  }

  async unarchive(threadId) {
    await this.connect();
    try {
      await this.request('thread/unarchive', { threadId });
    } catch (error) {
      // The server takes a writer lock before looking for an archived rollout.
      if (error.message !== `no archived rollout found for thread id ${threadId}` &&
          error.message !== `thread ${threadId} already has an active writer`) throw error;
    }
  }

  async history(threadId) {
    await this.connect();
    const turns = [];
    let cursor;
    do {
      const page = await this.request('thread/turns/list', { threadId, cursor, limit: 50, itemsView: 'full' });
      turns.push(...page.data);
      cursor = page.nextCursor;
    } while (cursor);
    return turns;
  }

  queueMessage(threadId, requestId, text) {
    return this.request('thread/queue/add', {
      threadId, clientUserMessageId: requestId, input: [{ type: 'text', text }],
    });
  }

  async wakeQueue(threadId, run) {
    await launchSession(threadId, true, run);
    return Date.now() + handoffWaitMs;
  }

  async waitForFollowup(threadId, requestId, deadline) {
    // Count time spent returning the receipt to Reader against the same deadline.
    const until = Math.min(deadline, Date.now() + handoffWaitMs);
    while (Date.now() < until) {
      try {
        const { data } = await this.request('thread/turns/list', {
          threadId, sortDirection: 'desc', limit: 2, itemsView: 'full',
        }, Math.max(1, until - Date.now()));
        if (data.some((turn) => hasUserMessage(turn, requestId))) return 'visible';
        const latest = data[0];
        if (latest?.status === 'inProgress' && latest.items?.some((item) => item.type === 'userMessage')) {
          return 'queued';
        }
      } catch {
        await delay(Math.max(0, until - Date.now()));
        break;
      }
      await delay(Math.max(0, Math.min(100, until - Date.now())));
    }
    return 'timeout';
  }

  async hasFollowup(threadId, requestId) {
    let cursor;
    do {
      const page = await this.request('thread/queue/list', { threadId, cursor });
      if (page.data.some((item) => item.clientUserMessageId === requestId)) return true;
      cursor = page.nextCursor;
    } while (cursor);
    // Desktop may already have consumed the queue entry after an interrupted tool call.
    const history = await this.history(threadId);
    return history.some((turn) => hasUserMessage(turn, requestId));
  }

  async interrupt(threadId, turnId) {
    if (turnId) await this.request('turn/interrupt', { threadId, turnId });
  }

  async run(threadId, { id, prompt }, { model, effort, serviceTier }, onEvent, stopRequested = () => false) {
    if (this.active.has(threadId)) throw new Error('This session is already generating a response.');
    const active = { onEvent, model };
    const done = new Promise((resolve, reject) => Object.assign(active, { resolve, reject }));
    this.active.set(threadId, active);
    // Another Reader process can request a stop. Only the writer can interrupt this turn.
    const stopTimer = setInterval(() => {
      if (!active.turnId || !stopRequested()) return;
      clearInterval(stopTimer);
      this.interrupt(threadId, active.turnId).catch(active.reject);
    }, 300);
    const timer = setTimeout(() => {
      this.interrupt(threadId, active.turnId).catch(() => {});
      active.reject(new Error('Codex timed out. You can retry in this session.'));
    }, 600_000);
    this.request('turn/start', {
      threadId, model, effort, serviceTier, clientUserMessageId: id, input: [{ type: 'text', text: prompt }],
      ...(serviceTier === null && { serviceTierForTurn: 'default' }),
    }).then(({ turn }) => {
      if (!active.turnId) {
        active.turnId = turn.id;
        onEvent('turn/started', { threadId, turn });
      }
    }).catch((error) => { if (!active.turnId) active.reject(error); });
    try {
      return await done;
    } finally {
      clearInterval(stopTimer);
      clearTimeout(timer);
      this.active.delete(threadId);
    }
  }

  async release() {
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    // Unsubscribing leaves the writer lock held during the server's idle grace period.
    await new Promise((resolve) => {
      const terminate = setTimeout(() => child.kill(), 3_000);
      const force = setTimeout(() => child.kill('SIGKILL'), 6_000);
      child.once('close', () => {
        clearTimeout(terminate);
        clearTimeout(force);
        resolve();
      });
      child.stdin.end();
    });
  }

  close() {
    this.child?.kill();
  }
}
