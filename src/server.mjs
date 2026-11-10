import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { CodexClient, modelLabel } from './codex.mjs';
import { ReaderConversations } from './conversations.mjs';
import { isDate } from './dates.mjs';
import { fetchArchive, loadIssue } from './hn.mjs';
import { ReaderStore, defaultPrompt } from './store.mjs';

const version = '0.2.0';
const ui = 'ui://hn-reader/v2.html';
const mimeType = 'text/html;profile=mcp-app';
const server = new McpServer({ name: 'hn-reader', version });
const dataDir = process.env.HN_DATA_DIR || join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'codex-hn-reader');
const store = new ReaderStore(join(dataDir, 'reader.sqlite3'));
const codex = new CodexClient(dataDir);
const conversations = new ReaderConversations(store, codex);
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

server.registerResource('hn-reader', ui, { mimeType }, async () => ({
  contents: [{ uri: ui, mimeType, text: await readFile(join(__dirname, 'reader.html'), 'utf8') }],
}));

server.registerTool('open_hn_reader', {
  title: 'HN 阅读器',
  description: '打开 Hacker News 按日榜单阅读器。',
  inputSchema: {},
  annotations: readOnly,
  _meta: {
    ui: { resourceUri: ui },
    'openai/ui': { entrypoints: [{ type: 'global' }, { type: 'thread' }] },
  },
}, async () => dataResult({}, '已打开 HN 阅读器。'));

server.registerTool('list_hn_issue', {
  title: '读取 HN 每日榜单',
  description: '读取 HN Past 指定 UTC 日期的前 10 条。默认当天，当天暂无数据时读取前一天。',
  inputSchema: { date: date.optional() },
  annotations: readOnly,
}, async ({ date }) => {
  try {
    const issue = await loadIssue(date, { loadDay });
    issue.stories = store.addIssue(issue.stories);
    return dataResult(issue, JSON.stringify(issue));
  } catch (error) {
    console.error(`[hn-reader] HN archive: ${error.message}`);
    return { isError: true, content: [{ type: 'text', text: '暂时无法读取 HN 榜单，请重试。' }] };
  }
});

const generate = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
appTool('open_hn_story', '打开帖子会话', { storyId }, ({ storyId }) => conversations.open(storyId), generate);
appTool('send_hn_followup', '继续帖子会话', {
  storyId, requestId, text: z.string().trim().min(1).max(8_000),
}, ({ storyId, requestId, text }) => conversations.send(storyId, text, requestId), generate);
appTool('retry_hn_turn', '在原会话重试', { storyId, requestId, failedId: requestId },
  ({ storyId, requestId, failedId }) => conversations.retry(storyId, failedId, requestId), generate);
appTool('get_hn_conversation', '读取会话和增量', { storyId, after: z.number().int().nonnegative().optional() },
  ({ storyId, after }) => conversations.read(storyId, after));
appTool('get_hn_reader_settings', '读取阅读器设置', {}, () => ({ prompt: store.prompt(), defaultPrompt, modelLabel }));
appTool('set_hn_summary_prompt', '保存总结 Prompt', { prompt: z.string().trim().min(1).max(6_000).nullable() },
  ({ prompt }) => ({ prompt: store.savePrompt(prompt) }), { readOnlyHint: false, destructiveHint: false });

process.once('exit', () => codex.close());
process.stdin.once('end', () => codex.close());
server.connect(new StdioServerTransport()).catch((error) => {
  console.error(`[hn-reader] ${error.message}`);
  process.exitCode = 1;
});
