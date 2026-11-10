import { App } from '@modelcontextprotocol/ext-apps';
import DOMPurify from 'dompurify';
import { marked } from 'marked';
import { displayDate, displayRange, moveDate, recentDates, utcDate } from '../dates.mjs';

const app = new App({ name: 'Hacker News Reader', version: '0.2.5' });
const el = (id) => document.getElementById(id);
const dates = el('dates');
const storyList = el('stories');
const messages = el('messages');
const question = el('question');
const sessionButton = el('open-session');
const readButton = el('mark-read-state');
const issues = new Map();
const issueErrors = new Set();
const issueRequests = new Map();
const readStates = new Map();
let readRevision = 0;
const drafts = new Map();
const pendingQuestions = new Map();
let today = utcDate();
let selectedDate = moveDate(today, -1);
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
    throw new Error(result.content?.find((item) => item.type === 'text')?.text ?? 'The request failed. Try again.');
  }
  return result.structuredContent;
}

function isRead(id) {
  return readStates.get(id)?.read === true;
}

function rememberRead(id, read, revision = ++readRevision) {
  if (revision >= (readStates.get(id)?.revision ?? 0)) readStates.set(id, { read, revision });
}

function statusDot() {
  const dot = node('span', 'status-dot');
  dot.setAttribute('aria-hidden', 'true');
  return dot;
}

function updateDot(button, unread) {
  button.querySelector('.status-dot').classList.toggle('unread-dot', unread === true);
  if (unread === undefined) button.removeAttribute('aria-description');
  else button.setAttribute('aria-description', unread ? 'Unread' : 'Read');
}

function renderDates() {
  const previous = new Map([...dates.querySelectorAll('.date-tab')].map((button) => [button.dataset.date, button]));
  const buttons = recentDates(today).map((date, index) => {
    const key = index ? date : '';
    let button = previous.get(key);
    if (!button) {
      button = node('button', 'date-tab');
      button.type = 'button';
      button.dataset.date = key;
      button.append(node('span', 'date-label', index ? displayDate(date) : 'Today · Live'), statusDot());
    }
    button.setAttribute('aria-pressed', String((selectedDate ?? '') === key));
    const issue = issues.get(date);
    updateDot(button, issue?.stories.some((story) => !isRead(story.id)));
    button.title = !issue && issueErrors.has(date) ? 'Issue unavailable' : '';
    return button;
  });
  const [live, ...past] = buttons;
  if (el('live-date').firstElementChild !== live) el('live-date').replaceChildren(live);
  if (past.some((button, index) => el('past-dates').children[index] !== button)) el('past-dates').replaceChildren(...past);
}

function loadDate(date, { silent = false } = {}) {
  const day = date ?? today;
  if (issueRequests.has(day)) return issueRequests.get(day);
  issueErrors.delete(day);
  const revision = ++readRevision;
  const request = call('list_hn_issue', date ? { date } : {}).then((issue) => {
    if (!date && issue.latest !== today) {
      today = issue.latest;
      prefetchDates();
    }
    issues.set(issue.requestedDate, issue);
    for (const story of issue.stories) rememberRead(story.id, story.read, revision);
  }).catch(() => issueErrors.add(day)).finally(() => {
    issueRequests.delete(day);
    renderDates();
    if ((selectedDate ?? today) === day || (!date && !selectedDate)) renderIssue();
    else updateRows();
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
  text('issue-message', error ? 'Could not load the HN issue. Try again.' : issue ? 'No stories for this issue.' : 'Loading the HN issue…');
  el('notice').hidden = !issue || issue.requestedDate === issue.date;
  if (issue) {
    text('feed-label', `${displayDate(issue.date)} · Top ${issue.stories.length}`);
    text('feed-range', displayRange(issue.date));
    text('notice', `Today's issue is not available yet. Showing ${displayDate(issue.date)}.`);
  }
  const rows = new Map([...storyList.children].map((row) => [Number(row.firstChild.dataset.storyId), row]));
  for (const [index, story] of (issue?.stories ?? []).entries()) {
    let row = rows.get(story.id);
    if (!row) {
      row = node('li', '');
      const button = node('button', 'story');
      button.type = 'button';
      button.dataset.storyId = story.id;
      const info = node('span', 'row-content');
      info.append(node('span', 'row-title'), node('span', 'row-meta'));
      button.append(node('span', 'rank'), info, statusDot());
      button.addEventListener('click', () => openStory(row.story));
      row.append(button);
    }
    rows.delete(story.id);
    row.story = story;
    const commentCount = `${story.comments} ${story.comments === 1 ? 'comment' : 'comments'}`;
    row.querySelector('.rank').textContent = story.rank;
    row.querySelector('.row-title').textContent = story.title;
    row.querySelector('.row-meta').textContent = `${story.site} · ${commentCount}`;
    if (storyList.children[index] !== row) storyList.insertBefore(row, storyList.children[index] ?? null);
  }
  for (const row of rows.values()) row.remove();
  updateRows();
}

function updateRows() {
  for (const button of storyList.querySelectorAll('.story')) {
    const id = Number(button.dataset.storyId);
    button.setAttribute('aria-pressed', String(view?.story.id === id));
    updateDot(button, !isRead(id));
  }
  if (view) renderReadButton(view);
}

function renderReadButton(current) {
  text('mark-read-state', current.opened && !isRead(current.story.id) ? 'Mark as read' : 'Mark as unread');
  readButton.disabled = !current.opened || Boolean(current.readPending);
}

async function changeRead(current, read) {
  if (!current.opened || current.readPending || isRead(current.story.id) === read) return;
  current.readPending = true;
  renderReadButton(current);
  text('story-status', '');
  try {
    const result = await call('set_hn_story_read', { storyId: current.story.id, read });
    rememberRead(current.story.id, result.read);
    updateRows();
    renderDates();
    if (current === view) text('story-status', read ? '' : 'Marked as unread.');
  } catch (error) {
    if (current === view) text('story-status', error.message);
  } finally {
    current.readPending = false;
    if (current === view) renderReadButton(current);
  }
}

function closeStory() {
  clearTimeout(pollTimer);
  view = undefined;
  el('welcome').hidden = false;
  el('detail').hidden = true;
}

function showDate(date) {
  if (selectedDate !== date) {
    selectedDate = date;
    closeStory();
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
      current.parts.set(key, { runId: event.runId, text: previous + event.text });
    }
  }
  current.cursor = data.cursor;
  current.threadId = data.threadId;
  current.turns = data.turns;
  current.progress = data.progress ?? [];
  current.error = data.error;
  current.checking = data.checking;
  renderConversation(current);
}

function renderMarkdown(body, markdown) {
  const fragment = DOMPurify.sanitize(marked.parse(markdown), {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: ['a', 'p', 'br', 'strong', 'em', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'table', 'thead', 'tbody', 'tr', 'th', 'td'],
    ALLOWED_ATTR: ['href'],
  });
  for (const link of fragment.querySelectorAll('a')) {
    if (!/^https?:\/\//i.test(link.getAttribute('href') ?? '')) link.removeAttribute('href');
    else { link.target = '_blank'; link.rel = 'noopener noreferrer'; }
  }
  // Keep unchanged blocks in place while the last paragraph grows.
  const previous = [...body.childNodes];
  const blocks = [...fragment.childNodes];
  for (const [index, block] of blocks.entries()) {
    if (!previous[index]) body.append(block);
    else if (!previous[index].isEqualNode(block)) previous[index].replaceWith(block);
  }
  for (const leftover of previous.slice(blocks.length)) leftover.remove();
}

function renderConversation(current) {
  if (current !== view) return;
  const renderKey = JSON.stringify([current.cursor, current.turns, current.progress]);
  if (current.renderKey !== renderKey) {
    current.renderKey = renderKey;
    renderMessages(current);
  }
  const latest = current.turns.at(-1);
  const running = latest?.status === 'running';
  const status = current.connectionError || current.error || (current.pending || current.checking ? 'Connecting to session…' : '');
  text('conversation-status', status);
  el('retry-turn').hidden = current.pending || current.openingSession || !['failed', 'interrupted'].includes(latest?.status);
  el('retry-connection').hidden = !current.connectionError && !current.error;
  question.disabled = current.pending || current.checking || current.openingSession || Boolean(current.error || current.connectionError) || latest?.status !== 'completed';
  el('send').disabled = question.disabled || !question.value.trim();
  sessionButton.disabled = !current.threadId || current.pending || running || current.openingSession;
  sessionButton.title = running ? 'Available after Codex finishes this reply.' : '';
  renderReadButton(current);
}

function renderProgress(activity, entries, awaitingAnswer) {
  if (!awaitingAnswer && !activity.autoCollapsed) {
    activity.panel.open = false;
    activity.autoCollapsed = true;
  }
  activity.panel.hidden = !awaitingAnswer && !entries.length;
  const label = awaitingAnswer ? 'Thinking…' : 'Activity';
  if (activity.label.textContent !== label) activity.label.textContent = label;
  const key = JSON.stringify(entries);
  if (key === activity.key) return;
  activity.key = key;
  activity.list.replaceChildren(...entries.map(({ kind, text }) => node('li', `progress-${kind}`, text)));
}

function renderMessages(current) {
  const outputs = new Map();
  for (const [key, part] of current.parts) {
    if (!outputs.has(part.runId)) outputs.set(part.runId, new Map());
    outputs.get(part.runId).set(key, part.text);
  }
  const progress = new Map();
  for (const entry of current.progress ?? []) {
    if (!progress.has(entry.runId)) progress.set(entry.runId, []);
    progress.get(entry.runId).push(entry);
  }
  for (const turn of current.turns) {
    let rendered = current.rendered.get(turn.id);
    if (!rendered) {
      const section = node('section', 'turn');
      const reply = node('div', 'assistant-message');
      const error = node('p', 'turn-error');
      const panel = node('details', 'turn-progress');
      const label = node('summary', 'progress-label');
      const list = node('ul', 'progress-list');
      panel.open = turn.status === 'running';
      panel.append(label, list);
      reply.append(node('p', 'message-label', turn.kind === 'summary' ? 'Codex summary' : 'Codex'));
      section.append(node('p', 'user-message', turn.prompt), panel, reply, error);
      messages.append(section);
      rendered = { section, reply, error, parts: new Map(), activity: { panel, label, list } };
      current.rendered.set(turn.id, rendered);
    }
    const parts = outputs.get(turn.id);
    const hasAnswer = [...(parts?.values() ?? [])].some((value) => value.trim());
    renderProgress(rendered.activity, progress.get(turn.id) ?? [], turn.status === 'running' && !hasAnswer);
    rendered.reply.hidden = !hasAnswer;
    for (const [key, part] of rendered.parts) {
      if (parts?.has(key)) continue;
      part.body.remove();
      rendered.parts.delete(key);
    }
    for (const [key, markdown] of parts ?? []) {
      let part = rendered.parts.get(key);
      if (!part) {
        part = { body: node('div', 'reply-body') };
        rendered.reply.append(part.body);
        rendered.parts.set(key, part);
      }
      if (markdown !== part.markdown) {
        renderMarkdown(part.body, markdown);
        part.markdown = markdown;
      }
    }
    rendered.error.hidden = !['failed', 'interrupted'].includes(turn.status);
    if (!rendered.error.hidden) rendered.error.textContent = turn.error || 'This response was interrupted.';
  }
  const turnIds = new Set(current.turns.map(({ id }) => id));
  for (const [id, rendered] of current.rendered) {
    if (turnIds.has(id)) continue;
    rendered.section.remove();
    current.rendered.delete(id);
  }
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
    if (tool === 'open_hn_story' && !current.opened) {
      current.opened = true;
      rememberRead(current.story.id, true);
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
  if (view?.story.id === story.id) {
    changeRead(view, true);
    return;
  }
  view = { story, cursor: 0, turns: [], parts: new Map(), rendered: new Map() };
  const detail = el('detail');
  el('welcome').hidden = true;
  detail.hidden = false;
  messages.replaceChildren();
  detail.scrollTop = 0;
  text('story-title', story.title);
  text('story-meta', story.site);
  text('story-status', '');
  el('original').href = story.url;
  el('original').hidden = story.url === story.discussionUrl;
  el('discussion').href = story.discussionUrl;
  question.value = drafts.get(story.id) ?? '';
  updateRows();
  updateConversation(view, 'open_hn_story');
  if (window.matchMedia('(max-width: 640px)').matches) detail.focus({ preventScroll: true });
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
el('back-to-stories').addEventListener('click', () => {
  const selected = storyList.querySelector('.story[aria-pressed="true"]');
  closeStory();
  updateRows();
  selected?.focus();
});
el('retry-connection').addEventListener('click', () => {
  if (!view || view.pending) return;
  if (view.opened) updateConversation(view, 'get_hn_conversation', { refresh: true });
  else updateConversation(view, 'open_hn_story');
});
el('retry-turn').addEventListener('click', () => {
  if (view && !view.pending) updateConversation(view, 'retry_hn_turn', { failedId: view.turns.at(-1).id, requestId: crypto.randomUUID() });
});
el('send').addEventListener('click', sendQuestion);
readButton.addEventListener('click', () => { if (view) changeRead(view, !isRead(view.story.id)); });
sessionButton.addEventListener('click', async () => {
  const current = view;
  if (!current?.threadId || sessionButton.disabled) return;
  current.openingSession = true;
  renderConversation(current);
  text('story-status', 'Opening Codex session…');
  try {
    await call('open_hn_session', { storyId: current.story.id });
    if (current === view) text('story-status', '');
  } catch (error) {
    if (current === view) text('story-status', error.message);
  } finally {
    current.openingSession = false;
    renderConversation(current);
  }
});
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
  text('settings-status', 'Loading…');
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
    text('settings-status', value === null ? 'Default prompt restored.' : 'Saved.');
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
    if (selectedDate && !recentDates(today).includes(selectedDate)) showDate(moveDate(today, -1));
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
  loadDate(selectedDate);
  loadDate(null, { silent: true });
  prefetchDates();
  setInterval(refreshLive, 60_000);
  scheduleRollover();
}).catch(() => text('issue-message', 'Could not connect. Reopen Hacker News Reader from the Codex sidebar.'));
