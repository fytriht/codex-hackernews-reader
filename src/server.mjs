import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import packageInfo from '../package.json' with { type: 'json' };
import { CodexClient } from './codex.mjs';
import { ReaderConversations } from './conversations.mjs';
import { isDate, recentDates, utcDate } from './dates.mjs';
import { archiveUrl, fetchArchive, loadIssue } from './hn.mjs';
import { ReaderStore, defaultPrompt } from './store.mjs';

const { version } = packageInfo;
const ui = `ui://hn-reader/v${version.replace(/^0\./, '')}.html`;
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
  const value = fetchArchive(day).then((stories) => {
    if (stories.length) store.addIssue(stories, day);
    return stories;
  }).catch((error) => {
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
// Existing chat cards still use the resource URI from when they were created.
const savedReader = new ResourceTemplate('ui://hn-reader/v{release}.html', { list: undefined });
server.registerResource('hn-reader-saved', savedReader, { mimeType }, (uri, { release }) => {
  if (typeof release !== 'string' || !/^\d+\.\d+(?:\.\d+)?$/.test(release)) {
    throw new McpError(ErrorCode.InvalidParams, `Resource ${uri} not found`);
  }
  return readReader(uri);
});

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

appTool('get_hn_cached_issues', 'Read saved Hacker News issues', {}, () => {
  const latest = utcDate();
  const issues = recentDates(latest).flatMap((day) => {
    const stories = store.cachedIssue(day);
    return stories ? [{ latest, requestedDate: day, date: day, source: archiveUrl(day), stories }] : [];
  });
  return { latest, issues };
}, { readOnlyHint: true, openWorldHint: false });

server.registerTool('list_hn_issue', {
  title: 'Read Hacker News daily issue',
  description: 'Read the top 10 stories for a UTC date from the Hacker News archive. If the date is omitted, use today, or yesterday if today is not yet available.',
  inputSchema: { date: date.optional() },
  annotations: readOnly,
}, async ({ date }) => {
  try {
    const issue = await loadIssue(date, { loadDay });
    issue.stories = store.withReadState(issue.stories);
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

const settings = { readTool: 'settings.read', updateTool: 'settings.update' };
server.server.registerCapabilities({
  extensions: { 'openai/settings': settings },
  experimental: { 'openai/settings': settings },
});

const settingsValues = z.strictObject({ summaryModel: z.string().min(1) });
const settingsOutput = z.strictObject({ values: settingsValues });
const modelField = z.object({ type: z.literal('string'), title: z.string(), description: z.string(), enum: z.array(z.string()).nonempty() });
const localReadOnly = { readOnlyHint: true, openWorldHint: false };
server.registerTool(settings.readTool, {
  inputSchema: z.strictObject({}),
  outputSchema: settingsOutput.extend({
    schema: z.object({ type: z.literal('object'), properties: z.object({ summaryModel: modelField }) }),
    layout: z.array(z.object({
      kind: z.literal('group'), title: z.string(),
      items: z.array(z.object({ kind: z.literal('property'), property: z.literal('summaryModel') })),
    })),
  }),
  annotations: localReadOnly,
}, async () => {
  const models = new Set((await codex.listModels()).map(({ model }) => model));
  const summaryModel = store.summaryModel();
  const description = models.has(summaryModel)
    ? 'Used for new summaries, regenerations, and retries.'
    : models.size
      ? 'The current model is unavailable in Codex. Choose another model.'
      : 'No summary models are available. Check your Codex sign-in and reopen Settings.';
  models.add(summaryModel);
  return dataResult({
    schema: { type: 'object', properties: {
      summaryModel: { type: 'string', title: 'Summary model', description, enum: [...models] },
    } },
    values: { summaryModel },
    layout: [{ kind: 'group', title: 'Summaries', items: [{ kind: 'property', property: 'summaryModel' }] }],
  });
});

server.registerTool(settings.updateTool, {
  inputSchema: z.strictObject({ set: settingsValues }),
  outputSchema: settingsOutput,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}, async ({ set: { summaryModel } }) => {
  await codex.modelOptions(summaryModel);
  return dataResult({ values: { summaryModel: store.saveSummaryModel(summaryModel) } });
});

process.once('exit', () => conversations.close());
process.stdin.once('end', () => conversations.close());
server.connect(new StdioServerTransport()).catch((error) => {
  console.error(`[hn-reader] ${error.message}`);
  process.exitCode = 1;
});
