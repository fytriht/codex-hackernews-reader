import { App } from '@modelcontextprotocol/ext-apps';
import DOMPurify from 'dompurify';
import { marked } from 'marked';
import { displayDate, displayRange, moveDate, recentDates, utcDate } from '../dates.mjs';

const app = new App({ name: 'HN 阅读器', version: '0.2.0' });
const el = (id) => document.getElementById(id);
const dates = el('dates');
const storyList = el('stories');
const messages = el('messages');
const question = el('question');
const issues = new Map();
const issueErrors = new Set();
const issueRequests = new Map();
const readIds = new Set();
const drafts = new Map();
const pendingQuestions = new Map();
let today = utcDate();
let selectedDate = null;
let view;
let pollTimer;

function node(tag, className, content) {
  const element = document.createElement(tag);
  element.className = className;
  if (content !== undefined) element.textContent = content;
  return element;
}

function text(id, value) {
  if (el(id).textContent !== value) el(id).textContent = value;
}

async function call(name, args = {}) {
  const result = await app.callServerTool({ name, arguments: args });
  if (result.isError || !result.structuredContent) {
    throw new Error(result.content?.find((item) => item.type === 'text')?.text ?? '请求未完成，请重试。');
  }
  return result.structuredContent;
}

function renderDates() {
  const previous = new Map([...dates.children].map((button) => [button.dataset.date, button]));
  const buttons = recentDates(today).map((date, index) => {
    const key = index ? date : '';
    const button = previous.get(key) ?? node('button', 'date-tab');
    button.type = 'button';
    button.dataset.date = key;
    button.setAttribute('aria-pressed', String((selectedDate ?? '') === key));
    const issue = issues.get(date);
    const unread = issue?.stories.filter((story) => !readIds.has(story.id)).length;
    const state = issueErrors.has(date) ? '读取失败' : unread === undefined ? '—' : unread ? `${unread} 未读` : '已读';
    button.replaceChildren(node('span', 'date-label', index ? displayDate(date) : '今日实时'), node('span', 'date-status', state));
    return button;
  });
  if (buttons.some((button, index) => dates.children[index] !== button)) dates.replaceChildren(...buttons);
}

function loadDate(date, { silent = false } = {}) {
  const day = date ?? today;
  if (issueRequests.has(day)) return issueRequests.get(day);
  issueErrors.delete(day);
  const request = call('list_hn_issue', date ? { date } : {}).then((issue) => {
    if (!date && issue.latest !== today) {
      today = issue.latest;
      prefetchDates();
    }
    issues.set(issue.requestedDate, issue);
    for (const story of issue.stories) if (story.read) readIds.add(story.id);
  }).catch(() => issueErrors.add(day)).finally(() => {
    issueRequests.delete(day);
    renderDates();
    if ((selectedDate ?? today) === day || (!date && !selectedDate)) renderIssue();
  });
  issueRequests.set(day, request);
  if (!silent && (selectedDate ?? today) === day) renderIssue();
  return request;
}

function prefetchDates() {
  const queue = recentDates(today).slice(1).filter((date) => !issues.has(date));
  async function fetchNext() {
    while (queue.length) await loadDate(queue.shift(), { silent: true });
  }
  fetchNext();
  fetchNext();
}

function renderIssue() {
  const date = selectedDate ?? today;
  const issue = issues.get(date);
  const error = issueErrors.has(date);
  el('issue-heading').hidden = !issue;
  el('issue-state').hidden = !error && Boolean(issue?.stories.length);
  el('retry-issue').hidden = !error;
  text('issue-message', error ? '暂时无法读取 HN 榜单，请重试。' : issue ? '本期暂无榜单。' : '正在读取 HN 榜单…');
  el('notice').hidden = !issue || issue.requestedDate === issue.date;
  if (issue) {
    text('feed-label', `${displayDate(issue.date)} · Top ${issue.stories.length}`);
    text('feed-range', displayRange(issue.date));
    text('notice', `今日暂无榜单，正在显示 ${displayDate(issue.date)}。`);
    el('feed-source').href = issue.source;
  }
  storyList.replaceChildren(...(issue?.stories ?? []).map((story) => {
    const row = node('li', '');
    const button = node('button', 'story');
    button.type = 'button';
    button.dataset.storyId = story.id;
    const info = node('span', 'row-content');
    info.append(node('span', 'row-title', story.title), node('span', 'row-meta', `${story.site} · ${story.comments} 条评论`));
    button.append(node('span', 'rank', story.rank), info, node('span', 'read-state'));
    button.addEventListener('click', () => openStory(story));
    row.append(button);
    return row;
  }));
  updateRows();
}

function updateRows() {
  for (const button of storyList.querySelectorAll('.story')) {
    const id = Number(button.dataset.storyId);
    button.setAttribute('aria-pressed', String(view?.story.id === id));
    const read = readIds.has(id);
    button.classList.toggle('unread', !read);
    button.querySelector('.read-state').textContent = read ? '已读' : '未读';
  }
}

function showDate(date) {
  if (selectedDate !== date) {
    selectedDate = date;
    clearTimeout(pollTimer);
    view = undefined;
    el('welcome').hidden = false;
    el('detail').hidden = true;
  }
  renderDates();
  renderIssue();
  if (!date || !issues.has(date) || issueErrors.has(date)) loadDate(date);
}

function applyConversation(current, data, reset = false) {
  if (reset) {
    current.parts.clear();
    current.cursor = 0;
  }
  for (const event of data.events) {
    if (event.seq <= current.cursor) continue;
    const key = `${event.runId}/${event.itemId}`;
    if (event.kind === 'remove') current.parts.delete(key);
    else {
      const previous = event.kind === 'delta' ? current.parts.get(key)?.text ?? '' : '';
      current.parts.set(key, { runId: event.runId, text: previous + event.text, final: event.kind === 'final' });
    }
  }
  current.cursor = data.cursor;
  current.turns = data.turns;
  current.error = data.error;
  current.checking = data.checking;
  renderConversation(current);
}

function replyBody(part) {
  const body = node('div', part.final ? 'reply-body' : 'reply-body streaming');
  if (!part.final) {
    body.textContent = part.text;
    return body;
  }
  const fragment = DOMPurify.sanitize(marked.parse(part.text), {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: ['a', 'p', 'br', 'strong', 'em', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'table', 'thead', 'tbody', 'tr', 'th', 'td'],
    ALLOWED_ATTR: ['href'],
  });
  for (const link of fragment.querySelectorAll('a')) {
    if (!/^https?:\/\//i.test(link.getAttribute('href') ?? '')) link.removeAttribute('href');
    else { link.target = '_blank'; link.rel = 'noopener noreferrer'; }
  }
  body.append(fragment);
  return body;
}

function renderConversation(current) {
  if (current !== view) return;
  const renderKey = JSON.stringify([current.cursor, current.turns]);
  if (current.renderKey !== renderKey) {
    current.renderKey = renderKey;
    renderMessages(current);
  }
  const latest = current.turns.at(-1);
  const running = latest?.status === 'running';
  const status = current.connectionError || current.error || (current.pending || current.checking ? '正在连接会话…' : running ? 'Codex 正在生成…' : '');
  text('conversation-status', status);
  el('retry-turn').hidden = current.pending || !['failed', 'interrupted'].includes(latest?.status);
  el('retry-connection').hidden = !current.connectionError && !current.error;
  question.disabled = current.pending || current.checking || Boolean(current.error || current.connectionError) || latest?.status !== 'completed';
  el('send').disabled = question.disabled || !question.value.trim();
}

function renderMessages(current) {
  const pinned = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 48;
  const outputs = new Map();
  for (const part of current.parts.values()) {
    if (!outputs.has(part.runId)) outputs.set(part.runId, []);
    outputs.get(part.runId).push(part);
  }
  messages.replaceChildren(...current.turns.map((turn) => {
    const section = node('section', 'turn');
    const input = turn.kind === 'summary' ? '总结这篇帖子' : turn.prompt;
    section.append(node('p', 'user-message', input));
    const parts = outputs.get(turn.id);
    if (parts?.length) {
      const reply = node('div', 'assistant-message');
      reply.append(node('p', 'message-label', turn.kind === 'summary' ? 'Codex 总结' : 'Codex'));
      for (const part of parts) reply.append(replyBody(part));
      section.append(reply);
    }
    if (['failed', 'interrupted'].includes(turn.status)) section.append(node('p', 'turn-error', turn.error || '这次回复已中断。'));
    return section;
  }));
  if (pinned) messages.scrollTop = messages.scrollHeight;
}

function schedulePoll(current) {
  if (current !== view) return;
  clearTimeout(pollTimer);
  if (current.turns.at(-1)?.status !== 'running' && !current.checking) return;
  pollTimer = setTimeout(async () => {
    if (current !== view) return;
    try {
      const data = await call('get_hn_conversation', { storyId: current.story.id, after: current.cursor });
      if (current !== view) return;
      current.connectionError = '';
      applyConversation(current, data);
      schedulePoll(current);
    } catch (error) {
      current.connectionError = error.message;
      renderConversation(current);
    }
  }, 300);
}

async function updateConversation(current, tool, args = {}) {
  clearTimeout(pollTimer);
  current.pending = true;
  current.connectionError = '';
  renderConversation(current);
  try {
    const result = await call(tool, { storyId: current.story.id, ...args });
    const sent = pendingQuestions.get(current.story.id);
    if (sent && result.turns.some(({ id }) => id === sent.id)) {
      pendingQuestions.delete(current.story.id);
      if (drafts.get(current.story.id)?.trim() === sent.text) drafts.delete(current.story.id);
      if (current === view && question.value.trim() === sent.text) question.value = '';
    }
    if (tool === 'open_hn_story') {
      readIds.add(current.story.id);
      updateRows();
      renderDates();
    }
    if (current !== view) return;
    applyConversation(current, result, true);
  } catch (error) {
    current.connectionError = error.message;
  } finally {
    current.pending = false;
    renderConversation(current);
    schedulePoll(current);
  }
}

function openStory(story) {
  if (view?.story.id === story.id) return;
  view = { story, cursor: 0, turns: [], parts: new Map() };
  el('welcome').hidden = true;
  el('detail').hidden = false;
  messages.replaceChildren();
  text('story-title', story.title);
  text('story-meta', `${story.site} · ${story.comments} 条评论`);
  el('original').href = story.url;
  el('original').hidden = story.url === story.discussionUrl;
  el('discussion').href = story.discussionUrl;
  question.value = drafts.get(story.id) ?? '';
  updateRows();
  updateConversation(view, 'open_hn_story');
  if (window.matchMedia('(max-width: 640px)').matches) el('detail').scrollIntoView({ block: 'start' });
}

function sendQuestion() {
  const value = question.value.trim();
  if (!view || !value || el('send').disabled) return;
  drafts.set(view.story.id, value);
  const pending = pendingQuestions.get(view.story.id);
  const requestId = pending?.text === value ? pending.id : crypto.randomUUID();
  pendingQuestions.set(view.story.id, { id: requestId, text: value });
  updateConversation(view, 'send_hn_followup', { requestId, text: value });
}

dates.addEventListener('click', (event) => {
  const button = event.target.closest('[data-date]');
  if (button) showDate(button.dataset.date || null);
});
el('retry-issue').addEventListener('click', () => loadDate(selectedDate));
el('retry-connection').addEventListener('click', () => { if (view && !view.pending) updateConversation(view, 'open_hn_story'); });
el('retry-turn').addEventListener('click', () => {
  if (view && !view.pending) updateConversation(view, 'retry_hn_turn', { failedId: view.turns.at(-1).id, requestId: crypto.randomUUID() });
});
el('send').addEventListener('click', sendQuestion);
question.addEventListener('input', () => {
  if (!view) return;
  drafts.set(view.story.id, question.value);
  el('send').disabled = question.disabled || !question.value.trim();
});
question.addEventListener('keydown', (event) => {
  if (!event.isComposing && event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
    event.preventDefault();
    sendQuestion();
  }
});

const settings = el('settings');
const prompt = el('prompt');
function busySettings(busy) {
  el('save-prompt').disabled = busy;
  el('reset-prompt').disabled = busy;
}
el('open-settings').addEventListener('click', async () => {
  settings.hidden = !settings.hidden;
  el('open-settings').setAttribute('aria-expanded', String(!settings.hidden));
  if (settings.hidden) return;
  busySettings(true);
  text('settings-status', '正在读取…');
  try {
    prompt.value = (await call('get_hn_reader_settings')).prompt;
    text('settings-status', '');
    if (!settings.hidden) prompt.focus();
  } catch (error) { text('settings-status', error.message); }
  finally { busySettings(false); }
});
async function savePrompt(value) {
  busySettings(true);
  try {
    prompt.value = (await call('set_hn_summary_prompt', { prompt: value })).prompt;
    text('settings-status', value === null ? '已恢复默认模板。' : '已保存。');
  } catch (error) { text('settings-status', error.message); }
  finally { busySettings(false); }
}
el('save-prompt').addEventListener('click', () => savePrompt(prompt.value));
el('reset-prompt').addEventListener('click', () => savePrompt(null));

document.querySelector('main').addEventListener('click', async (event) => {
  const link = event.target.closest('a[href]');
  if (!link || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  try { if (!(await app.openLink({ url: link.href })).isError) return; } catch { /* Use the browser as fallback. */ }
  window.open(link.href, '_blank', 'noopener,noreferrer');
});

function setTheme({ theme } = {}) {
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
}

function refreshLive() {
  const current = utcDate();
  if (current !== today) {
    today = current;
    if (selectedDate && !recentDates(today).includes(selectedDate)) showDate(null);
    renderDates();
    prefetchDates();
  }
  loadDate(null, { silent: true });
}

function scheduleRollover() {
  const delay = Date.parse(moveDate(utcDate(), 1)) - Date.now() + 50;
  setTimeout(() => {
    refreshLive();
    scheduleRollover();
  }, delay);
}

app.onhostcontextchanged = setTheme;
app.connect().then(() => {
  setTheme(app.getHostContext());
  el('open-settings').disabled = false;
  renderDates();
  loadDate(null);
  prefetchDates();
  setInterval(refreshLive, 60_000);
  scheduleRollover();
}).catch(() => text('issue-message', '无法连接插件宿主，请从 Codex 侧栏重新打开 HN 阅读器。'));
