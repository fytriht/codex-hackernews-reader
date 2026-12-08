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
import { preloadLimit } from './preload.mjs';
import { isDate, recentDates, utcDate } from './dates.mjs';
import { archiveUrl, fetchArchive, issueStoryLimit, loadIssue } from './hn.mjs';
import { ReaderStore } from './store.mjs';
import { ReaderReadSync, cloudSyncSignIn } from './read-sync.mjs';
import { maxQueryIds, readSyncPath } from './read-sync-protocol.mjs';
import { isSummaryPrompt, isSystemPrompt, maxPromptLength } from './summary-prompt.mjs';

const { version } = packageInfo;
const ui = `ui://hn-reader/v${version.replace(/^0\./, '')}.html`;
const promptEditorUri = `ui://hn-reader/prompt-editor-v${version.replace(/^0\./, '')}.html`;
const promptEditorTool = 'open_hn_prompt_editor';
const systemPromptEditorUri = `ui://hn-reader/system-prompt-editor-v${version.replace(/^0\./, '')}.html`;
const systemPromptEditorTool = 'open_hn_system_prompt_editor';
const mimeType = 'text/html;profile=mcp-app';
const icon = readFileSync(join(__dirname, '../assets/hn.svg')).toString('base64');
const server = new McpServer({
  name: 'hn-reader', version,
  icons: [{ src: `data:image/svg+xml;base64,${icon}`, mimeType: 'image/svg+xml', sizes: ['any'] }],
});
const dataDir = process.env.HN_DATA_DIR || join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'codex-hn-reader');
const store = new ReaderStore(join(dataDir, 'reader.sqlite3'));
const codex = new CodexClient(dataDir);
const syncOrigin = process.env.HN_READ_SYNC_ORIGIN || 'https://hn-reader.fytriht.com';
const syncEndpoint = new URL(readSyncPath, syncOrigin);
if (syncEndpoint.protocol !== 'https:' &&
    !(syncEndpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(syncEndpoint.hostname))) {
  throw new Error('The read sync endpoint must use HTTPS.');
}
const readSync = new ReaderReadSync(store, codex, syncEndpoint);
const conversations = new ReaderConversations(store, codex, () => new CodexClient(dataDir));
const readOnly = { readOnlyHint: true, openWorldHint: true };
const date = z.string().refine(isDate, 'Expected a calendar date in YYYY-MM-DD format');
const storyId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const requestId = z.string().uuid();
const dayCache = new Map();

function loadDay(day, limit) {
  const cacheKey = `${day}:${limit}`;
  const entry = dayCache.get(cacheKey);
  if (entry && entry.until > Date.now()) return entry.value;
  const value = fetchArchive(day, limit).then((stories) => {
    if (stories.length) store.addIssue(stories, day);
    return stories;
  }).catch((error) => {
    if (dayCache.get(cacheKey)?.value === value) dayCache.delete(cacheKey);
    throw error;
  });
  if (dayCache.size >= 100) dayCache.delete(dayCache.keys().next().value);
  dayCache.set(cacheKey, { value, until: Date.now() + 50_000 });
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

async function readApp(uri, file) {
  return { contents: [{ uri: uri.href, mimeType, text: await readFile(join(__dirname, file), 'utf8') }] };
}
const readReader = (uri) => readApp(uri, 'reader.html');
server.registerResource('hn-reader', ui, { mimeType }, readReader);
server.registerResource('hn-prompt-editor', promptEditorUri, { mimeType }, (uri) => readApp(uri, 'prompt-editor.html'));
server.registerResource('hn-system-prompt-editor', systemPromptEditorUri, { mimeType }, (uri) => readApp(uri, 'system-prompt-editor.html'));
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

appTool('get_hn_cached_issues', 'Read saved Hacker News issues', {}, async () => {
  const { key } = await readSync.account();
  const latest = utcDate();
  const issues = recentDates(latest).flatMap((day) => {
    const stories = store.cachedIssue(day, key)?.slice(0, issueStoryLimit(day, latest));
    return stories ? [{ latest, requestedDate: day, date: day, source: archiveUrl(day), stories }] : [];
  });
  return { latest, issues, cloudSyncEnabled: Boolean(store.readSyncAccount(key)?.enabled) };
}, { readOnlyHint: true, openWorldHint: false });

server.registerTool('list_hn_issue', {
  title: 'Read Hacker News daily issue',
  description: 'Read the top 20 stories for today or the top 10 for a past UTC date from the Hacker News archive. If the date is omitted, use today, or yesterday if today is not yet available.',
  inputSchema: { date: date.optional() },
  annotations: readOnly,
}, async ({ date }) => {
  try {
    const issue = await loadIssue(date, { loadDay });
    const { key } = await readSync.account();
    issue.stories = store.withReadState(issue.stories, key);
    return dataResult(issue, JSON.stringify(issue));
  } catch (error) {
    console.error(`[hn-reader] Hacker News archive: ${error.message}`);
    return { isError: true, content: [{ type: 'text', text: 'Could not load the Hacker News issue. Try again.' }] };
  }
});

const generate = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
appTool('preload_hn_stories', 'Prepare unread story summaries', { storyIds: z.array(storyId).min(1).max(preloadLimit) }, async ({ storyIds }) => {
  const account = await readSync.account();
  return conversations.preload(storyIds, account.key);
}, generate);
appTool('open_hn_story', 'Open story conversation', { storyId }, async ({ storyId }) => {
  const account = await readSync.account();
  const result = conversations.open(storyId, account.key);
  return { ...result, syncPending: readSync.queueUpload(account) };
}, generate);
appTool('set_hn_story_read', 'Set story read state', { storyId, read: z.boolean() },
  async ({ storyId, read }) => {
    const account = await readSync.account();
    const result = store.setRead(storyId, read, account.key);
    return { ...result, syncPending: readSync.queueUpload(account) };
  },
  { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
appTool('set_hn_stories_read', 'Set read state for multiple stories', {
  storyIds: z.array(storyId).min(1).max(maxQueryIds), read: z.boolean(),
}, async ({ storyIds, read }) => {
  const account = await readSync.account();
  const result = store.setReads(storyIds, read, account.key);
  return { ...result, syncPending: result.changedIds.length > 0 && readSync.queueUpload(account) };
},
  { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
appTool('sync_hn_read_state', 'Sync story read status', { storyIds: z.array(storyId).max(maxQueryIds) },
  ({ storyIds }) => readSync.syncWithRetry([...new Set(storyIds)]), generate);
appTool('wait_hn_read_upload', 'Wait for saved Reader changes to sync', {}, () => readSync.waitForUpload(),
  { readOnlyHint: true, openWorldHint: false });
appTool('open_hn_session', 'Open Codex session', {
  storyId, threadId: requestId.optional(), afterSend: z.object({ requestId, deadline: z.number().int() }).optional(),
}, ({ storyId, threadId, afterSend }) => conversations.openSession(storyId, undefined, threadId, afterSend),
{ readOnlyHint: false, destructiveHint: false, openWorldHint: false });
appTool('send_hn_followup', 'Send to the summary’s Codex session', {
  storyId, threadId: requestId, requestId, prompt: z.string(), deferOpen: z.boolean().optional(),
  annotations: z.array(z.object({
    id: requestId.optional(), quote: z.string().refine((value) => value.trim().length > 0), comment: z.string(),
    source: z.object({
      messageId: z.string().min(1), startOffset: z.number().int().nonnegative(), endOffset: z.number().int().positive(),
    }).refine(({ startOffset, endOffset }) => endOffset > startOffset).optional(),
  })),
}, (args) => conversations.sendFollowup(args), generate);
appTool('retry_hn_turn', 'Retry in the same session', { storyId, requestId, failedId: requestId },
  async ({ storyId, requestId, failedId }) => {
    const account = await readSync.account();
    return conversations.retry(storyId, failedId, requestId, account.key);
  }, generate);
appTool('regenerate_hn_summary', 'Regenerate summary in a new session', { storyId, requestId, previousId: requestId },
  async ({ storyId, requestId, previousId }) => {
    const account = await readSync.account();
    return conversations.regenerate(storyId, previousId, requestId, account.key);
  }, generate);
appTool('stop_hn_summary', 'Stop summary generation', { storyId, runId: requestId },
  ({ storyId, runId }) => conversations.stop(storyId, runId),
  { readOnlyHint: false, destructiveHint: false, openWorldHint: false });
appTool('get_hn_conversation', 'Read conversation and updates', {
  storyId, after: z.number().int().nonnegative().optional(), refresh: z.boolean().optional(),
}, ({ storyId, after, refresh }) => {
  if (refresh) conversations.refresh(storyId);
  return conversations.read(storyId, after);
});

for (const [title, tool, resourceUri] of [
  ['Edit system prompt', systemPromptEditorTool, systemPromptEditorUri],
  ['Edit summary prompt', promptEditorTool, promptEditorUri],
]) {
  server.registerTool(tool, {
    title,
    description: 'Open the multiline editor for this prompt.',
    inputSchema: z.strictObject({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
    _meta: { ui: { resourceUri } },
  }, async () => dataResult({}));
}

appTool('get_hn_summary_prompt', 'Read summary prompt', {}, async () => ({
  prompt: await readSync.readPrompt(await readSync.account()),
}));
appTool('save_hn_summary_prompt', 'Save summary prompt', {
  prompt: z.string().trim().max(maxPromptLength).refine(isSummaryPrompt, 'Include both {article_url} and {discussion_url}.'),
}, async ({ prompt }) => {
  const account = await readSync.account();
  store.savePrompt(prompt, account.key);
  return { prompt: store.prompt(account.key), syncPending: readSync.queueUpload(account) };
}, generate);

appTool('get_hn_system_prompt', 'Read system prompt', {}, async () => {
  const { systemPrompt } = await readSync.readPrompts(await readSync.account(), { summary: false });
  return { prompt: systemPrompt };
});
appTool('save_hn_system_prompt', 'Save system prompt', {
  prompt: z.string().trim().max(maxPromptLength).refine(isSystemPrompt, 'Enter a system prompt.'),
}, async ({ prompt }) => {
  const account = await readSync.account();
  store.saveSystemPrompt(prompt, account.key);
  return { prompt: store.systemPrompt(account.key), syncPending: readSync.queueUpload(account) };
}, generate);

const settings = { readTool: 'settings.read', updateTool: 'settings.update' };
server.server.registerCapabilities({
  extensions: { 'openai/settings': settings },
  experimental: { 'openai/settings': settings },
});

const settingsValues = z.strictObject({
  summaryModel: z.string().min(1), cloudSyncEnabled: z.boolean(),
});
const settingsOutput = z.strictObject({ values: settingsValues });
const modelField = z.object({ type: z.literal('string'), title: z.string(), description: z.string(), enum: z.array(z.string()).nonempty() });
const cloudSyncField = z.object({ type: z.literal('boolean'), title: z.string(), description: z.string() });
const cloudSyncDescription = 'Devices with Cloud sync enabled share read status and both prompts within the same ChatGPT workspace.';
const readerSettingsValues = (account) => ({
  summaryModel: store.summaryModel(),
  cloudSyncEnabled: Boolean(store.readSyncAccount(account.key)?.enabled),
});
server.registerTool(settings.readTool, {
  inputSchema: z.strictObject({}),
  outputSchema: settingsOutput.extend({
    schema: z.object({ type: z.literal('object'), properties: z.object({
      summaryModel: modelField, cloudSyncEnabled: cloudSyncField,
    }) }),
    layout: z.array(z.object({
      kind: z.literal('group'), title: z.string(),
      items: z.array(z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('property'), property: settingsValues.keyof() }),
        z.object({ kind: z.literal('tool'), tool: z.enum([systemPromptEditorTool, promptEditorTool]), description: z.string() }),
      ])),
    })),
  }),
  annotations: readOnly,
}, async () => {
  const [account, catalog] = await Promise.all([
    readSync.account(),
    codex.listModels().catch(() => []),
  ]);
  const models = new Set(catalog.map(({ model }) => model));
  const values = readerSettingsValues(account);
  const { summaryModel } = values;
  const description = models.has(summaryModel)
    ? 'Used for new summaries, regenerations, and retries.'
    : models.size
      ? 'The current model is unavailable in Codex. Choose another model.'
      : 'No summary models are available. Check your Codex sign-in and reopen Settings.';
  models.add(summaryModel);
  return dataResult({
    schema: { type: 'object', properties: {
      summaryModel: { type: 'string', title: 'Summary model', description, enum: [...models] },
      cloudSyncEnabled: { type: 'boolean', title: 'Cloud sync', description: account.chatgptAccountId ? cloudSyncDescription : cloudSyncSignIn },
    } },
    values,
    layout: [
      { kind: 'group', title: 'Summaries', items: [
        { kind: 'property', property: 'summaryModel' },
        { kind: 'tool', tool: systemPromptEditorTool, description: 'Customize how Reader reads sources.' },
        { kind: 'tool', tool: promptEditorTool, description: 'Customize the summary template.' },
      ] },
      { kind: 'group', title: 'Reading', items: [{ kind: 'property', property: 'cloudSyncEnabled' }] },
    ],
  });
});

server.registerTool(settings.updateTool, {
  inputSchema: z.strictObject({ set: settingsValues.partial().refine((set) => Object.keys(set).length > 0, 'Set at least one setting.') }),
  outputSchema: settingsOutput,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
}, async ({ set: { summaryModel, cloudSyncEnabled } }) => {
  const account = await readSync.account();
  if (cloudSyncEnabled && !account.chatgptAccountId) return { isError: true, content: [{ type: 'text', text: cloudSyncSignIn }] };
  if (summaryModel !== undefined) await codex.modelOptions(summaryModel);
  if (cloudSyncEnabled !== undefined && account.chatgptAccountId) readSync.setEnabled(account, cloudSyncEnabled);
  if (summaryModel !== undefined) store.saveSummaryModel(summaryModel);
  if (cloudSyncEnabled === true) {
    const result = await readSync.syncWithRetry([], { account });
    return dataResult({ values: readerSettingsValues(account) }, result.error);
  }
  return dataResult({ values: readerSettingsValues(account) });
});

process.once('exit', () => conversations.close());
process.stdin.once('end', () => conversations.close());
server.connect(new StdioServerTransport()).catch((error) => {
  console.error(`[hn-reader] ${error.message}`);
  process.exitCode = 1;
});
