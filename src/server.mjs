import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { CodexClient } from './codex.mjs';
import { ReaderConversations } from './conversations.mjs';
import { isDate } from './dates.mjs';
import { fetchArchive, loadIssue } from './hn.mjs';
import { ReaderStore, defaultPrompt } from './store.mjs';

const version = '0.2.18';
const ui = 'ui://hn-reader/v2.18.html';
const mimeType = 'text/html;profile=mcp-app';
const icon = readFileSync(join(__dirname, '../assets/hn.svg')).toString('base64');
const server = new McpServer({
  name: 'hn-reader', version,
  icons: [{ src: `data:image/svg+xml;base64,${icon}`, mimeType: 'image/svg+xml', sizes: ['any'] }],
});
const dataDir = process.env.HN_DATA_DIR || join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'codex-hn-reader');
const store = new ReaderStore(join(dataDir, 'reader.sqlite3'));
const codex = new CodexClient(dataDir);
const conversations = new ReaderConversations(store, codex, () => new CodexClient(dataDir));
const readOnly = { readOnlyHint: true, openWorldHint: true };
const date = z.string().refine(isDate, 'Expected a calendar date in YYYY-MM-DD format');
const storyId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const requestId = z.string().uuid();
const dayCache = new Map();

function loadDay(day) {
  const entry = dayCache.get(day);
  if (entry && entry.until > Date.now()) return entry.value;
  const value = fetchArchive(day).catch((error) => {
    if (dayCache.get(day)?.value === value) dayCache.delete(day);
    throw error;
  });
  if (dayCache.size >= 100) dayCache.delete(dayCache.keys().next().value);
  dayCache.set(day, { value, until: Date.now() + 50_000 });
  return value;
}

function dataResult(data, text) {
  return { content: text ? [{ type: 'text', text }] : [], structuredContent: data };
}

function appTool(name, title, inputSchema, handler, annotations = readOnly) {
  server.registerTool(name, { title, inputSchema, annotations, _meta: { ui: { visibility: ['app'] } } }, async (args) => {
    try {
      return dataResult(await handler(args));
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: error.message }] };
    }
  });
}

async function readReader(uri) {
  return { contents: [{ uri: uri.href, mimeType, text: await readFile(join(__dirname, 'reader.html'), 'utf8') }] };
}
server.registerResource('hn-reader', ui, { mimeType }, readReader);
// Existing chat cards may still request earlier resource URIs.
server.registerResource('hn-reader-v2.5', 'ui://hn-reader/v2.5.html', { mimeType }, readReader);
server.registerResource('hn-reader-v2.6', 'ui://hn-reader/v2.6.html', { mimeType }, readReader);
server.registerResource('hn-reader-v2.7', 'ui://hn-reader/v2.7.html', { mimeType }, readReader);
server.registerResource('hn-reader-v2.8', 'ui://hn-reader/v2.8.html', { mimeType }, readReader);
server.registerResource('hn-reader-v2.9', 'ui://hn-reader/v2.9.html', { mimeType }, readReader);
server.registerResource('hn-reader-v2.10', 'ui://hn-reader/v2.10.html', { mimeType }, readReader);
server.registerResource('hn-reader-v2.11', 'ui://hn-reader/v2.11.html', { mimeType }, readReader);
server.registerResource('hn-reader-v2.12', 'ui://hn-reader/v2.12.html', { mimeType }, readReader);
server.registerResource('hn-reader-v2.13', 'ui://hn-reader/v2.13.html', { mimeType }, readReader);
server.registerResource('hn-reader-v2.14', 'ui://hn-reader/v2.14.html', { mimeType }, readReader);
server.registerResource('hn-reader-v2.15', 'ui://hn-reader/v2.15.html', { mimeType }, readReader);
server.registerResource('hn-reader-v2.16', 'ui://hn-reader/v2.16.html', { mimeType }, readReader);
server.registerResource('hn-reader-v2.17', 'ui://hn-reader/v2.17.html', { mimeType }, readReader);

server.registerTool('open_hn_reader', {
  title: 'Hacker News Reader',
  description: 'Open the Hacker News daily reader.',
  inputSchema: {},
  annotations: readOnly,
  _meta: {
    ui: { resourceUri: ui },
    'openai/ui': { entrypoints: [{ type: 'global' }, { type: 'thread' }] },
  },
}, async () => dataResult({}, 'Opened Hacker News Reader.'));

server.registerTool('list_hn_issue', {
  title: 'Read Hacker News daily issue',
  description: 'Read the top 10 stories for a UTC date from the Hacker News archive. If the date is omitted, use today, or yesterday if today is not yet available.',
  inputSchema: { date: date.optional() },
  annotations: readOnly,
}, async ({ date }) => {
  try {
    const issue = await loadIssue(date, { loadDay });
    issue.stories = store.addIssue(issue.stories);
    return dataResult(issue, JSON.stringify(issue));
  } catch (error) {
    console.error(`[hn-reader] Hacker News archive: ${error.message}`);
    return { isError: true, content: [{ type: 'text', text: 'Could not load the Hacker News issue. Try again.' }] };
  }
});

const generate = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
appTool('open_hn_story', 'Open story conversation', { storyId }, ({ storyId }) => conversations.open(storyId), generate);
appTool('set_hn_story_read', 'Set story read state', { storyId, read: z.boolean() },
  ({ storyId, read }) => store.setRead(storyId, read), { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
appTool('open_hn_session', 'Open Codex session', { storyId }, async ({ storyId }) => {
  await conversations.openSession(storyId);
  return {};
}, { readOnlyHint: true, openWorldHint: false });
appTool('retry_hn_turn', 'Retry in the same session', { storyId, requestId, failedId: requestId },
  ({ storyId, requestId, failedId }) => conversations.retry(storyId, failedId, requestId), generate);
appTool('regenerate_hn_summary', 'Regenerate summary in a new session', { storyId, requestId, previousId: requestId },
  ({ storyId, requestId, previousId }) => conversations.regenerate(storyId, previousId, requestId), generate);
appTool('get_hn_conversation', 'Read conversation and updates', {
  storyId, after: z.number().int().nonnegative().optional(), refresh: z.boolean().optional(),
}, ({ storyId, after, refresh }) => {
  if (refresh) conversations.refresh(storyId);
  return conversations.read(storyId, after);
});
appTool('get_hn_reader_settings', 'Read reader settings', {}, () => ({ prompt: store.prompt(), defaultPrompt }));
appTool('set_hn_summary_prompt', 'Save summary prompt', { prompt: z.string().trim().min(1).max(6_000).nullable() },
  ({ prompt }) => ({ prompt: store.savePrompt(prompt) }), { readOnlyHint: false, destructiveHint: false });

process.once('exit', () => conversations.close());
process.stdin.once('end', () => conversations.close());
server.connect(new StdioServerTransport()).catch((error) => {
  console.error(`[hn-reader] ${error.message}`);
  process.exitCode = 1;
});
