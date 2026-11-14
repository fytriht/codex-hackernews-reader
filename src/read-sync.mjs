import { createHash, randomUUID } from 'node:crypto';
import { isStoryId, isUserId, maxChanges } from './read-sync-protocol.mjs';

export const cloudSyncSignIn = 'Cloud sync requires a ChatGPT user ID. Sign in to an up-to-date version of Codex with your ChatGPT account.';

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
    const userId = await this.codex.accountUserId().catch(() => null);
    return isUserId(userId)
      ? { userId, key: createHash('sha256').update(userId).digest('hex') }
      : { userId: null, key: '' };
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

  async sync(ids) {
    const account = await this.account();
    const profile = this.store.readSyncAccount(account.key);
    if (!profile?.enabled) return this.snapshot(account, ids);
    const lease = randomUUID();
    if (!this.store.claimReadSync(account.key, profile.generation, lease)) return { busy: true };
    const controller = new AbortController();
    this.controllers.set(account.key, controller);
    try {
      const queued = this.store.pendingReads(account.key, maxChanges + 1);
      const sent = queued.slice(0, maxChanges);
      if (!ids.length && !sent.length) return this.snapshot(account, ids);
      const response = await this.request(this.endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId: account.userId,
          queryIds: ids,
          changes: sent.map(({ id, read, import_only }) => ({ id, read: Boolean(read), importOnly: Boolean(import_only) })),
        }),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6_000)]),
      });
      if (!response.ok) throw new Error('Could not sync read status.');
      const { states } = await response.json();
      const expected = new Set([...ids, ...sent.map(({ id }) => id)]);
      if (!Array.isArray(states) || states.length !== expected.size || states.some((state) => (
        !state || !isStoryId(state.id) || typeof state.read !== 'boolean' || !expected.delete(state.id)
      ))) throw new Error('Invalid cloud sync response.');
      const current = await this.account();
      if (current.key !== account.key) return this.snapshot(current, ids);
      const accepted = this.store.acceptReadSync(account.key, profile.generation, lease, sent, states);
      return { ...this.snapshot(current, ids), more: accepted && queued.length > maxChanges };
    } catch {
      const current = await this.account();
      const error = current.key === account.key ? 'Could not sync read status. Your changes are saved on this device.' : '';
      return this.snapshot(current, ids, error);
    } finally {
      if (this.controllers.get(account.key) === controller) this.controllers.delete(account.key);
      this.store.releaseReadSync(account.key, lease);
    }
  }
}
