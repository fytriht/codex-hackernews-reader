import { moveDate, utcDate } from '../src/dates.mjs';
import { followupOpenDeadline, waitToOpenFollowup } from '../src/followup-timing.mjs';
import { preloadLimit } from '../src/preload.mjs';
import { defaultPrompt, defaultSystemPrompt, isSummaryPrompt, isSystemPrompt } from '../src/summary-prompt.mjs';

const unreadDate = moveDate(utcDate(), -3);
const sampleStories = [
  ["Blender's UI and Runtime: Much Faster Than GPUI", 'github.com', 293],
  ['Libghostty 1.0', 'mitchellh.com', 207],
  ['Need for Speed Underground 2 online in the browser', 'nfsu2.xyz', 292],
  ['Asahi Linux Progress Linux 7.3', 'asahilinux.org', 419],
  ['Apple’s grey list: Words and phrases your iPhone won’t help you spell', 'theguardian.com', 367],
  ["Claude Code's Don't Ask Again exposes passwords in 1,122 public GitHub files", 'apiiro.com', 426],
  ['Every Mac comes with an undocumented family member classifier', '8rank.ai', 468],
  ['Show HN: Coldframe', 'github.com', 70],
  ['The end of Microsoft Research’s AI Frontiers group', 'hunch.net', 310],
  ['Building small tools for the web', 'example.com', 18],
];
const extraTodayStories = [
  ['A field guide to local-first software', 'example.com', 46],
  ['How a mechanical clock keeps time', 'example.com', 31],
  ['Show HN: A tiny notebook for the terminal', 'example.com', 52],
  ['Restoring a paper map from 1890', 'example.com', 13],
  ['What happens when a filesystem runs out of space?', 'example.com', 87],
  ['An illustrated introduction to color spaces', 'example.com', 25],
  ['A simpler way to search personal notes', 'example.com', 19],
  ['The history of the first pocket calculator', 'example.com', 34],
  ['Rendering a city map with standard browser APIs', 'example.com', 22],
  ['Making software easier to maintain', 'example.com', 63],
];
const todayStories = [...sampleStories, ...extraTodayStories];
const summary = [
  '**BUI 的目标是把 Blender 的界面体验做成可独立使用的库。**项目强调多语言支持和性能，讨论主要集中在基准测试、许可证和无障碍支持。',
  '## 项目原文',
  '[BUI 的 README](https://github.com/) 介绍了如何将 Blender 的控件绘制、交互规则和外观提取为独立 UI 库。项目通过小型 C 运行时处理控件树、布局、输入和绘制。',
  '## Hacker News 评论者的观点',
  '- **性能比较需要看测试范围。** 评论者指出，性能数据只覆盖特定界面工作和渲染场景。\n- **GPL 许可证影响采用。** 采用前需要结合许可证和具体使用场景判断。\n- **无障碍与兼容性引起担忧。** 评论者关注屏幕阅读器支持和现有应用迁移成本。',
].join('\n\n');
const reads = new Map();
const summaryRuns = new Map();
const previewDurationMs = 5_000;
let sequence = 1;
let summaryPrompt = defaultPrompt;
let systemPrompt = defaultSystemPrompt;
const issueBase = (date) => Date.parse(date) / 86_400_000 * 100;
const unreadBase = issueBase(unreadDate);

function isRead(id) {
  const todayBase = issueBase(utcDate());
  if (id > todayBase && id <= todayBase + 3) return reads.get(id) ?? false;
  return reads.get(id) ?? (id <= unreadBase + 4 || id > unreadBase + sampleStories.length);
}

function listIssue(date = utcDate()) {
  const latest = utcDate();
  const base = issueBase(date);
  const samples = date === latest ? todayStories : sampleStories;
  const stories = samples.map(([title, site, comments], index) => {
    const rank = index + 1;
    const id = base + rank;
    return {
      id, title, site, comments, rank,
      url: `https://${site}/`,
      discussionUrl: `https://news.ycombinator.com/item?id=${id}`,
      read: isRead(id),
    };
  });
  return { date, requestedDate: date, latest, stories };
}

function startSummary(storyId, id = crypto.randomUUID(), threadId = `preview-${storyId}-${id}`) {
  const rank = storyId % 100;
  const [title, site, comments] = todayStories[rank - 1];
  const sample = rank === 1 ? summary : [
    `## 原文\n《${title}》来自 [${site}](https://${site}/)。`,
    `## Hacker News 讨论\n这篇帖子有 ${comments} 条评论。`,
    '*这是本地预览的示例摘要。*',
  ].join('\n\n');
  const previous = summaryRuns.get(storyId);
  const text = previous && previous.threadId !== threadId ? `这是在新会话中重新生成的预览摘要。\n\n${sample}` : previous?.text ?? sample;
  const run = { id, threadId, seq: sequence, startedAt: Date.now(), text, background: false };
  sequence += text.length + 2;
  summaryRuns.set(storyId, run);
  return run;
}

function conversation(storyId, after = 0) {
  const { id, threadId, seq, startedAt, stoppedAt, text } = summaryRuns.get(storyId);
  const end = startedAt + previewDurationMs;
  const now = stoppedAt ?? Date.now();
  const status = stoppedAt ? 'interrupted' : now < end ? 'running' : 'completed';
  const completed = status === 'completed';
  const written = completed ? text.length : Math.floor((now - startedAt) * text.length / previewDurationMs);
  const eventSeq = seq + written + Number(completed);
  const chunk = completed ? text : text.slice(Math.max(0, after - seq), written);
  const events = chunk && eventSeq > after
    ? [{ seq: eventSeq, kind: completed ? 'final' : 'delta', runId: id, itemId: 'message', text: chunk }] : [];
  return {
    cursor: events.at(-1)?.seq ?? after,
    threadId,
    turns: [{
      id, kind: 'summary', status, startedAt, stopRequested: Boolean(stoppedAt), completedAt: completed ? end : null,
    }],
    events,
  };
}

const tools = {
  get_hn_cached_issues: () => ({ latest: utcDate(), issues: [] }),
  list_hn_issue: ({ date }) => listIssue(date),
  preload_hn_stories({ storyIds }) {
    let active = [...summaryRuns.values()].filter((run) => run.background && !run.stoppedAt && Date.now() < run.startedAt + previewDurationMs).length;
    const deferred = [];
    for (const id of new Set(storyIds)) {
      if (isRead(id) || summaryRuns.has(id)) continue;
      if (active >= preloadLimit) deferred.push(id);
      else {
        startSummary(id).background = true;
        active++;
      }
    }
    return { deferred };
  },
  open_hn_story({ storyId }) {
    reads.set(storyId, true);
    const run = summaryRuns.get(storyId) ?? startSummary(storyId);
    run.background = false;
    return conversation(storyId);
  },
  get_hn_conversation: ({ storyId, after }) => conversation(storyId, after),
  regenerate_hn_summary({ storyId, previousId, requestId }) {
    const latest = conversation(storyId).turns[0];
    if (latest.id === requestId) return conversation(storyId);
    if (latest.status === 'running' || latest.id !== previousId) throw new Error('This summary has changed. Reload the summary.');
    startSummary(storyId, requestId);
    return conversation(storyId);
  },
  stop_hn_summary({ storyId, runId }) {
    const latest = conversation(storyId).turns[0];
    if (latest.id === runId && latest.status === 'running') summaryRuns.get(storyId).stoppedAt = Date.now();
    return conversation(storyId);
  },
  retry_hn_turn({ storyId, failedId, requestId }) {
    const latest = conversation(storyId).turns[0];
    if (latest.id === requestId) return conversation(storyId);
    if (latest.id !== failedId || latest.status !== 'interrupted') throw new Error('This response has changed. Reload the session.');
    startSummary(storyId, requestId, summaryRuns.get(storyId).threadId);
    return conversation(storyId);
  },
  set_hn_story_read({ storyId, read }) {
    reads.set(storyId, read);
    return { read };
  },
  set_hn_stories_read({ storyIds, read }) {
    const changedIds = [...new Set(storyIds)].filter((id) => isRead(id) !== read);
    for (const id of changedIds) reads.set(id, read);
    return { changedIds };
  },
  sync_hn_read_state: () => ({ states: [], error: '' }),
  get_hn_summary_prompt: () => ({ prompt: summaryPrompt }),
  save_hn_summary_prompt({ prompt }) {
    if (!isSummaryPrompt(prompt)) throw new Error('Include both {article_url} and {discussion_url}.');
    summaryPrompt = prompt;
    return { prompt: summaryPrompt };
  },
  get_hn_system_prompt: () => ({ prompt: systemPrompt }),
  save_hn_system_prompt({ prompt }) {
    if (!isSystemPrompt(prompt)) throw new Error('Enter a system prompt.');
    systemPrompt = prompt;
    return { prompt: systemPrompt };
  },
  async open_hn_session({ afterSend }) {
    if (afterSend) {
      await waitToOpenFollowup(afterSend.deadline);
      return { notice: 'Preview only. Use the desktop plugin to send to Codex.' };
    }
    throw new Error('Codex sessions are available from the desktop plugin.');
  },
  async send_hn_followup({ storyId, threadId, requestId, deferOpen }) {
    const session = conversation(storyId);
    if (session.threadId !== threadId || session.turns[0].status !== 'completed') {
      throw new Error('Available when Codex finishes the summary.');
    }
    const deadline = followupOpenDeadline();
    if (deferOpen) return { afterSend: { requestId, deadline } };
    await waitToOpenFollowup(deadline);
    return { opened: true, notice: 'Preview only. Use the desktop plugin to send to Codex.' };
  },
};

const app = {
  async connect() {},
  getHostContext() {
    const theme = new URLSearchParams(location.search).get('theme') === 'dark' ? 'dark' : 'light';
    return { theme };
  },
  async callServerTool({ name, arguments: args = {} }) {
    try {
      if (!Object.hasOwn(tools, name)) throw new Error(`Unsupported preview tool: ${name}`);
      return { content: [], structuredContent: await tools[name](args) };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: error.message }] };
    }
  },
  async openLink() {
    return { isError: true };
  },
};

export const createApp = () => app;
