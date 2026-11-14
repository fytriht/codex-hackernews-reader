import { createHash, randomUUID } from 'node:crypto';
import { accountKeyPrefix, isChatgptAccountId, isStoryId, maxChanges } from './read-sync-protocol.mjs';
import { isSummaryPrompt } from './summary-prompt.mjs';

export const cloudSyncSignIn = 'Cloud sync requires a ChatGPT workspace ID. Sign in to an up-to-date version of Codex with your ChatGPT account.';

export class ReaderReadSync {
  constructor(store, codex, endpoint, request = fetch) {
    this.store = store;
    this.codex = codex;
    this.endpoint = endpoint;
    this.request = request;
    this.controllers = new Map();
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
    if (!enabled) this.controllers.get(account.key)?.abort();
    return saved;
  }

  async exchange(account, ids, sent, prompt, signal) {
    const response = await this.request(this.endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chatgptAccountId: account.chatgptAccountId,
        queryIds: ids,
        changes: sent.map(({ id, read, import_only }) => ({ id, read: Boolean(read), importOnly: Boolean(import_only) })),
        summaryPrompt: prompt?.pending ? { value: prompt.value, importOnly: Boolean(prompt.import_only) } : null,
      }),
      signal,
    });
    if (!response.ok) throw new Error('Could not sync with the cloud.');
    const { states, summaryPrompt } = await response.json();
    const expected = new Set([...ids, ...sent.map(({ id }) => id)]);
    if (!Array.isArray(states) || states.length !== expected.size || states.some((state) => (
      !state || !isStoryId(state.id) || typeof state.read !== 'boolean' || !expected.delete(state.id)
    )) || (summaryPrompt !== undefined && summaryPrompt !== null && !isSummaryPrompt(summaryPrompt))) {
      throw new Error('Invalid cloud sync response.');
    }
    return { states, summaryPrompt };
  }

  // Native settings reads must never write locally or upload pending changes.
  async readPrompt(account) {
    const profile = this.store.readSyncAccount(account.key);
    if (profile?.enabled) {
      const pending = this.store.promptRecord(account.key);
      if (!pending?.pending || pending.import_only) {
        try {
          const { summaryPrompt } = await this.exchange(account, [], [], null, AbortSignal.timeout(3_000));
          const current = await this.account();
          const local = this.store.promptRecord(account.key);
          const active = this.store.readSyncAccount(account.key);
          if (current.key === account.key && active?.generation === profile.generation &&
              local?.pending === pending?.pending && local?.value === pending?.value &&
              summaryPrompt != null) return summaryPrompt;
        } catch { /* Use the saved template offline. */ }
      }
    }
    return this.store.prompt(account.key);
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
      const prompt = this.store.promptRecord(account.key);
      const { states, summaryPrompt } = await this.exchange(account, ids, sent, prompt,
        AbortSignal.any([controller.signal, AbortSignal.timeout(6_000)]));
      const current = await this.account();
      if (current.key !== account.key) return this.snapshot(current, ids);
      const accepted = this.store.acceptReadSync(account.key, profile.generation, lease, sent, states, prompt, summaryPrompt);
      const error = accepted && prompt?.pending && summaryPrompt === undefined
        ? 'Could not sync the summary prompt. Your changes are saved on this device.' : '';
      return { ...this.snapshot(current, ids, error), more: accepted && queued.length > maxChanges };
    } catch {
      const current = await this.account();
      const error = current.key === account.key ? 'Could not sync with the cloud. Your changes are saved on this device.' : '';
      return this.snapshot(current, ids, error);
    } finally {
      if (this.controllers.get(account.key) === controller) this.controllers.delete(account.key);
      this.store.releaseReadSync(account.key, lease);
    }
  }
}
