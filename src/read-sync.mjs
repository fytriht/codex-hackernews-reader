import { createHash, randomUUID } from 'node:crypto';
import timers from 'node:timers/promises';
import { accountKeyPrefix, isChatgptAccountId, isStoryId, maxChanges } from './read-sync-protocol.mjs';
import { effectiveSummaryPrompt, isSummaryPrompt, isSystemPrompt } from './summary-prompt.mjs';

export const cloudSyncSignIn = 'Cloud sync requires a ChatGPT workspace ID. Sign in to an up-to-date version of Codex with your ChatGPT account.';

const samePrompt = (a, b) => a?.pending === b?.pending && a?.value === b?.value;
const syncError = 'Could not sync with the cloud. Your changes are saved on this device.';

export class ReaderReadSync {
  constructor(store, codex, endpoint, request = fetch) {
    this.store = store;
    this.codex = codex;
    this.endpoint = endpoint;
    this.request = request;
    this.controllers = new Map();
    this.uploads = new Map();
  }

  async account() {
    this.accountRequest ??= this.resolveAccount().finally(() => { this.accountRequest = null; });
    return this.accountRequest;
  }

  async resolveAccount() {
    const chatgptAccountId = await this.codex.readChatgptAccountId().catch(() => null);
    return isChatgptAccountId(chatgptAccountId)
      ? { chatgptAccountId, key: createHash('sha256').update(accountKeyPrefix + chatgptAccountId).digest('hex') }
      : { chatgptAccountId: null, key: '' };
  }

  snapshot({ key }, ids, error = '') {
    const enabled = Boolean(this.store.readSyncAccount(key)?.enabled);
    const states = this.store.withReadState(ids.map((id) => ({ id })), key);
    return { states, error: enabled ? error : '' };
  }

  setEnabled(account, enabled) {
    const saved = this.store.saveReadSync(account.key, enabled);
    if (!enabled) {
      this.controllers.get(account.key)?.abort();
      this.uploads.delete(account.key);
    }
    return saved;
  }

  async exchange(account, ids, sent, prompts, signal) {
    const response = await this.request(this.endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chatgptAccountId: account.chatgptAccountId,
        queryIds: ids,
        changes: sent.map(({ id, read, import_only }) => ({ id, read: Boolean(read), importOnly: Boolean(import_only) })),
        ...prompts,
      }),
      signal,
    });
    if (!response.ok) throw new Error('Could not sync with the cloud.');
    const { states, summaryPrompt, systemPrompt } = await response.json();
    const expected = new Set([...ids, ...sent.map(({ id }) => id)]);
    if (!Array.isArray(states) || states.length !== expected.size || states.some((state) => (
      !state || !isStoryId(state.id) || typeof state.read !== 'boolean' || !expected.delete(state.id)
    )) || (summaryPrompt != null && !isSummaryPrompt(summaryPrompt)) || (systemPrompt != null && !isSystemPrompt(systemPrompt))) {
      throw new Error('Invalid cloud sync response.');
    }
    return { states, summaryPrompt, systemPrompt };
  }

  // Native settings reads must never write locally or upload pending changes.
  async readPrompts(account, { summary = true, system = true } = {}) {
    let summaryPrompt;
    let systemPrompt;
    const profile = this.store.readSyncAccount(account.key);
    if (profile?.enabled) {
      const localSummary = summary ? this.store.promptRecord(account.key) : undefined;
      const localSystem = system ? this.store.systemPromptRecord(account.key) : undefined;
      const fetchSummary = summary && (!localSummary?.pending || localSummary.import_only);
      const fetchSystem = system && !localSystem?.pending;
      if (fetchSummary || fetchSystem) {
        try {
          const prompts = {
            ...(fetchSummary && { summaryPrompt: null }),
            ...(fetchSystem && { systemPrompt: null }),
          };
          const remote = await this.exchange(account, [], [], prompts, AbortSignal.timeout(3_000));
          const current = await this.account();
          const active = this.store.readSyncAccount(account.key);
          if (current.key === account.key && active?.generation === profile.generation) {
            if (fetchSummary && samePrompt(this.store.promptRecord(account.key), localSummary)) summaryPrompt = remote.summaryPrompt;
            if (fetchSystem && samePrompt(this.store.systemPromptRecord(account.key), localSystem)) systemPrompt = remote.systemPrompt;
          }
        } catch { /* Use the saved prompts offline. */ }
      }
    }
    return {
      ...(summary && { summaryPrompt: effectiveSummaryPrompt(summaryPrompt ?? this.store.prompt(account.key)) }),
      ...(system && { systemPrompt: systemPrompt ?? this.store.systemPrompt(account.key) }),
    };
  }

  async readPrompt(account) {
    return (await this.readPrompts(account, { system: false })).summaryPrompt;
  }

  hasPending(key) {
    return Boolean(this.store.pendingReads(key, 1).length || this.store.promptRecord(key)?.pending ||
      this.store.systemPromptRecord(key)?.pending);
  }

  queueUpload(account) {
    const profile = this.store.readSyncAccount(account.key);
    if (!profile?.enabled || !this.hasPending(account.key)) return false;
    const previous = this.uploads.get(account.key);
    const { generation } = profile;
    const sameGeneration = previous?.generation === generation;
    if (sameGeneration && previous.queued) return true;

    // Start immediately when idle. Edits during a request share the next upload.
    const upload = { queued: true, generation };
    upload.result = Promise.resolve(sameGeneration ? previous.result : undefined).then(() => {
      upload.queued = false;
      return this.syncWithRetry([], { account, generation, pendingOnly: true });
    }).catch(() => ({ error: syncError }));
    this.uploads.set(account.key, upload);
    return true;
  }

  async waitForUpload() {
    const account = await this.account();
    const upload = this.uploads.get(account.key);
    if (upload && this.store.readSyncAccount(account.key)?.generation === upload.generation) return upload.result;
    return { error: '' };
  }

  async syncWithRetry(ids, { account, generation, pendingOnly = false } = {}) {
    let current = await this.account();
    account ??= current;
    generation ??= this.store.readSyncAccount(account.key)?.generation;
    let failed = false;
    for (;;) {
      const profile = this.store.readSyncAccount(account.key);
      if (account.key !== current.key || !profile?.enabled || profile.generation !== generation ||
          (pendingOnly && !this.hasPending(account.key))) return this.snapshot(current, ids);
      const result = await this.sync(ids, account);
      if (result.busy) {
        // Another Reader or settings window owns the SQLite lease.
        await timers.setTimeout(1_000);
      } else if (result.error && !failed) {
        failed = true;
        await timers.setTimeout(2_000);
      } else if (result.more && !result.error) {
        failed = false;
      } else {
        return result;
      }
      current = await this.account();
    }
  }

  async sync(ids, account) {
    account ??= await this.account();
    const profile = this.store.readSyncAccount(account.key);
    if (!profile?.enabled) return this.snapshot(account, ids);
    const lease = randomUUID();
    if (!this.store.claimReadSync(account.key, profile.generation, lease)) return { busy: true };
    const controller = new AbortController();
    this.controllers.set(account.key, controller);
    try {
      this.store.importPrompt(account.key);
      const queued = this.store.pendingReads(account.key, maxChanges + 1);
      const sent = queued.slice(0, maxChanges);
      const sentPrompt = this.store.promptRecord(account.key);
      const sentSystemPrompt = this.store.systemPromptRecord(account.key);
      const prompts = {
        summaryPrompt: sentPrompt?.pending ? { value: sentPrompt.value, importOnly: Boolean(sentPrompt.import_only) } : null,
        systemPrompt: sentSystemPrompt?.pending ? { value: sentSystemPrompt.value } : null,
      };
      const { states, summaryPrompt, systemPrompt } = await this.exchange(account, ids, sent, prompts,
        AbortSignal.any([controller.signal, AbortSignal.timeout(6_000)]));
      const current = await this.account();
      if (current.key !== account.key) return this.snapshot(current, ids);
      const accepted = this.store.acceptReadSync(account.key, profile.generation, lease, sent, states, {
        sentPrompt, cloudPrompt: summaryPrompt, sentSystemPrompt, cloudSystemPrompt: systemPrompt,
      });
      const missingPrompt = (sentPrompt?.pending && summaryPrompt === undefined) || (sentSystemPrompt?.pending && systemPrompt == null);
      const error = accepted && missingPrompt ? 'Could not sync all prompts. Your changes are saved on this device.' : '';
      return { ...this.snapshot(current, ids, error), more: accepted && queued.length > maxChanges };
    } catch {
      const current = await this.account();
      const error = current.key === account.key ? syncError : '';
      return this.snapshot(current, ids, error);
    } finally {
      if (this.controllers.get(account.key) === controller) this.controllers.delete(account.key);
      this.store.releaseReadSync(account.key, lease);
    }
  }
}
