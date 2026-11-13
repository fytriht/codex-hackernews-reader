import { isStoryId, maxChanges, maxQueryIds, normalizeEmail, readSyncPath } from '../src/read-sync-protocol.mjs';

const maxBodyBytes = 24_000;
const encoder = new TextEncoder();

function reply(body, status = 200, headers = {}) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

async function readBody(request) {
  if (!request.body) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let body = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBodyBytes) {
        await reader.cancel();
        return undefined;
      }
      body += decoder.decode(value, { stream: true });
    }
    return JSON.parse(body + decoder.decode());
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

async function accountKey(email, secret) {
  if (!secret) throw new Error('Cloud sync key is missing.');
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(email));
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname !== readSyncPath) return reply({ error: 'Not found.' }, 404);
    if (request.method !== 'POST') return reply({ error: 'Use POST.' }, 405, { Allow: 'POST' });
    if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return reply({ error: 'Use application/json.' }, 415);
    }
    if (Number(request.headers.get('Content-Length')) > maxBodyBytes) return reply({ error: 'Request too large.' }, 413);
    try {
      const source = request.headers.get('CF-Connecting-IP') ?? 'unknown';
      if (!(await env.SOURCE_LIMIT.limit({ key: source })).success) return reply({ error: 'Too many requests.' }, 429);
      const body = await readBody(request);
      if (body === undefined) return reply({ error: 'Request too large.' }, 413);
      const email = normalizeEmail(body?.email);
      const { queryIds, changes } = body ?? {};
      if (!email || !Array.isArray(queryIds) || queryIds.length > maxQueryIds || !queryIds.every(isStoryId) ||
          !Array.isArray(changes) || changes.length > maxChanges || !changes.every((change) => (
            change && isStoryId(change.id) && typeof change.read === 'boolean' &&
            typeof change.importOnly === 'boolean' && (!change.importOnly || change.read)
          )) || new Set(changes.map(({ id }) => id)).size !== changes.length) {
        return reply({ error: 'Invalid sync request.' }, 400);
      }
      const account = await accountKey(email, env.READ_SYNC_HMAC_KEY);
      if (!(await env.ACCOUNT_LIMIT.limit({ key: account })).success) return reply({ error: 'Too many requests.' }, 429);
      const ids = [...new Set([...queryIds, ...changes.map(({ id }) => id)])];
      if (!ids.length) return reply({ states: [] });

      const write = env.DB.prepare(`INSERT INTO read_state (account, story_id, read)
        SELECT ?, json_extract(value, '$.id'), json_extract(value, '$.read') FROM json_each(?)
        WHERE true
        ON CONFLICT(account, story_id) DO UPDATE SET read = excluded.read
        WHERE excluded.story_id IN (SELECT value FROM json_each(?))`);
      const select = env.DB.prepare(`SELECT requested.value AS id, COALESCE(saved.read, 0) AS read
        FROM json_each(?) requested
        LEFT JOIN read_state saved ON saved.account = ? AND saved.story_id = requested.value`).bind(JSON.stringify(ids), account);
      const regularIds = changes.filter(({ importOnly }) => !importOnly).map(({ id }) => id);
      const results = changes.length
        ? await env.DB.batch([write.bind(account, JSON.stringify(changes), JSON.stringify(regularIds)), select])
        : [await select.all()];
      const { results: rows } = results.at(-1);
      return reply({ states: rows.map(({ id, read }) => ({ id, read: Boolean(read) })) });
    } catch {
      console.error(JSON.stringify({ event: 'read_sync_failed' }));
      return reply({ error: 'Read sync unavailable.' }, 503);
    }
  },
};
