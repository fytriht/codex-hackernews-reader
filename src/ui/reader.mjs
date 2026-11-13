import { app } from '#reader-host';
import { cjkFriendly } from '@mdit/plugin-cjk-friendly';
import DOMPurify from 'dompurify';
import MarkdownIt from 'markdown-it';
import remend from 'remend';
import { createSmoothStream, createSourceSync } from 'smooth-stream-text';
import { displayDate, displayRange, moveDate, recentDates, utcDate } from '../dates.mjs';
import { maxQueryIds } from '../read-sync-protocol.mjs';

const replyMarkdown = new MarkdownIt({ html: true, linkify: true }).use(cjkFriendly);
const el = (id) => document.getElementById(id);
const listPane = el('issue-pane');
const detail = el('detail');
const narrow = window.matchMedia('(max-width: 640px)');
const archiveList = el('archive-issues');
const archiveEditions = new Map();
const weekday = new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: 'UTC' });
const summaryDate = new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeZone: 'Asia/Shanghai' });
const summaryTime = new Intl.DateTimeFormat('en-US', { timeStyle: 'short', hourCycle: 'h23', timeZone: 'Asia/Shanghai' });
const messages = el('messages');
const storyTitle = el('story-title');
const storyControls = el('story-controls');
const storyActions = el('story-actions');
const storyActionsToggle = el('toggle-story-actions');
const summaryGenerated = el('summary-generated');
const summaryGeneratedAt = el('summary-generated-at');
const sessionAction = el('session-action');
const sessionButton = el('open-session');
const regenerateButton = el('regenerate-summary');
const readButton = el('mark-read-state');
const issues = new Map();
const issueErrors = new Set();
const issueRequests = new Map();
const readStates = new Map();
let readRevision = 0;
let readSyncTimer;
let readSyncRunning = false;
let readSyncRequested = false;
let today = utcDate();
const feeds = {
  archive: { scrollTop: 0, detailOpen: false },
  today: { scrollTop: 0, detailOpen: false },
};
let feed = 'archive';
let view;
let pollTimer;
const replyPacing = {
  targetLatencyMs: 300,
  idleGraceMs: 400,
  maxCharsPerSecond: 240,
  maxLatencyMs: 8_000,
  boundary(source, end) {
    // Let Remend preview the content, but keep bare Markdown delimiters off screen.
    const marker = source[end - 1];
    if (marker && '*_`~'.includes(marker)) {
      while (source[end - 1] === marker) end--;
    }
    return end;
  },
};

function node(tag, className, content) {
  const element = document.createElement(tag);
  element.className = className;
  if (content !== undefined) element.textContent = content;
  return element;
}

function setText(element, value) {
  if (element.textContent !== value) element.textContent = value;
}

function text(id, value) {
  setText(el(id), value);
}

async function call(name, args = {}, options) {
  const result = await app.callServerTool({ name, arguments: args }, options);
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

function commentCount(count) {
  return `${count} ${count === 1 ? 'comment' : 'comments'}`;
}

function liveKey(day = today) {
  return `live:${day}`;
}

function rememberIssue(key, issue, revision) {
  issues.set(key, issue);
  for (const story of issue.stories) rememberRead(story.id, story.read, revision);
}

async function loadCachedIssues() {
  const revision = ++readRevision;
  try {
    const { latest, issues: saved } = await call('get_hn_cached_issues', {}, { timeout: 3_000 });
    if (latest > today) today = latest;
    for (const issue of saved) {
      const key = issue.date === today ? liveKey() : issue.date;
      rememberIssue(key, issue, revision);
    }
  } catch {
    // The reader can still start from the network if the local cache is unavailable.
  }
}

function loadDate(date) {
  const key = date ?? liveKey();
  if (issueRequests.has(key)) return issueRequests.get(key);
  issueErrors.delete(key);
  const revision = ++readRevision;
  const request = call('list_hn_issue', date ? { date } : {}).then((issue) => {
    if (!date && issue.latest > today) {
      today = issue.latest;
      prefetchDates();
    }
    const resultKey = date ?? liveKey(issue.requestedDate);
    if (!date && (issue.requestedDate !== today || (key !== resultKey && (issues.has(resultKey) || issueRequests.has(resultKey))))) return;
    const previous = issues.get(resultKey);
    // An unpublished or empty response must not replace a saved list for this day.
    if (previous?.date === issue.requestedDate && previous.stories.length &&
        (issue.date !== issue.requestedDate || !issue.stories.length)) {
      issueErrors.add(resultKey);
      return;
    }
    rememberIssue(resultKey, issue, revision);
  }).catch(() => issueErrors.add(key)).finally(() => {
    issueRequests.delete(key);
    renderFeeds();
    scheduleReadSync();
  });
  issueRequests.set(key, request);
  renderFeeds();
  return request;
}

function prefetchDates({ refreshCached = false } = {}) {
  const queue = recentDates(today).slice(1).filter((date) => refreshCached || !issues.has(date));
  async function fetchNext() {
    while (queue.length) await loadDate(queue.shift());
  }
  fetchNext();
  fetchNext();
}

function renderStories(storyList, issue, date) {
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
      button.addEventListener('click', () => openStory(row.story, date));
      row.append(button);
    }
    rows.delete(story.id);
    row.story = story;
    row.querySelector('.rank').textContent = story.rank;
    row.querySelector('.row-title').textContent = story.title;
    row.querySelector('.row-meta').textContent = `${story.site} · ${commentCount(story.comments)}`;
    if (storyList.children[index] !== row) storyList.insertBefore(row, storyList.children[index] ?? null);
  }
  for (const row of rows.values()) row.remove();
}

function issueBody(container, date) {
  const range = node('p', 'edition-range muted');
  const status = node('div', 'issue-state');
  const message = node('p', '');
  message.setAttribute('role', 'status');
  const action = node('button', '');
  action.type = 'button';
  action.addEventListener('click', () => {
    const issue = issues.get(liveKey());
    if (!date && !issueErrors.has(liveKey()) && issue && issue.date !== issue.requestedDate) {
      openArchiveDate(issue.date);
    } else {
      loadDate(date);
    }
  });
  const stories = node('ol', 'stories');
  status.append(message, action);
  container.append(range, status, stories);
  return { range, status, message, action, stories, date };
}

function renderIssueBody(body, issue, error, fallback) {
  const displayed = fallback ? undefined : issue;
  const hasStories = Boolean(displayed?.stories.length);
  body.range.hidden = !displayed;
  if (displayed) setText(body.range, displayRange(displayed.date) + (body.date ? '' : ' · Updates every minute'));
  body.status.hidden = !error && hasStories;
  const message = fallback ? 'The live issue is not available yet.'
    : issue ? 'No stories for this issue.' : 'Loading the Hacker News issue…';
  const errorMessage = hasStories ? 'Could not refresh. Showing saved stories.' : 'Could not load the Hacker News issue. Try again.';
  setText(body.message, error ? errorMessage : message);
  body.action.hidden = !error && !fallback;
  if (!body.action.hidden) setText(body.action, error ? 'Retry' : `Open ${displayDate(fallback)} in Archive`);
  if (body.displayed !== displayed) {
    renderStories(body.stories, displayed, body.date);
    body.displayed = displayed;
  }
}

function addArchiveEdition(date) {
  const section = node('section', 'edition');
  const heading = node('h2', 'edition-heading');
  const toggle = node('button', 'edition-toggle');
  const label = node('span', 'edition-label');
  const status = node('span', '');
  const indicator = node('span', 'edition-status');
  const chevron = node('span', 'edition-chevron');
  const container = node('div', '');
  toggle.type = 'button';
  container.id = `edition-${date}`;
  toggle.setAttribute('aria-controls', container.id);
  chevron.setAttribute('aria-hidden', 'true');
  label.append(node('span', 'edition-date', displayDate(date)), node('span', 'muted', weekday.format(new Date(date))));
  indicator.append(status, statusDot());
  toggle.append(chevron, label, indicator);
  heading.append(toggle);
  section.append(heading, container);
  const edition = { section, toggle, status, container, body: issueBody(container, date) };
  toggle.addEventListener('click', () => {
    // A stacked heading has moved away from the start of its open issue.
    if (!container.hidden && Math.abs(heading.getBoundingClientRect().bottom - container.getBoundingClientRect().top) > 0.5) {
      scrollToEdition(edition.body);
      return;
    }
    edition.manual = container.hidden;
    renderArchive();
    if (edition.manual) revealEdition(edition);
  });
  archiveEditions.set(date, edition);
  return edition;
}

function renderArchive() {
  const dates = recentDates(today).slice(1);
  const unreadByDate = dates.map((date) => issues.get(date)?.stories.some((story) => !isRead(story.id)));
  const allRead = unreadByDate.every((unread) => unread === false);
  archiveList.style.setProperty('--edition-count', dates.length);
  for (const [date, edition] of archiveEditions) {
    if (dates.includes(date)) continue;
    edition.section.remove();
    archiveEditions.delete(date);
  }
  for (const [index, date] of dates.entries()) {
    const edition = archiveEditions.get(date) ?? addArchiveEdition(date);
    if (archiveList.children[index] !== edition.section) {
      archiveList.insertBefore(edition.section, archiveList.children[index] ?? null);
    }
    edition.section.style.setProperty('--edition-index', index);
    const issue = issues.get(date);
    const error = issueErrors.has(date);
    const unread = unreadByDate[index];
    // Keep the issue being read open even when its last unread story was just opened.
    const open = edition.manual ?? (unread || feeds.archive.current?.date === date || (allRead && index === 0));
    edition.toggle.setAttribute('aria-expanded', String(open));
    edition.container.hidden = !open;
    setText(edition.status, issue ? '' : error ? 'Unavailable' : 'Loading…');
    updateDot(edition.toggle, unread);
    renderIssueBody(edition.body, issue, error);
  }
}

function scrollToEdition(body) {
  (body.range.hidden ? body.status : body.range).scrollIntoView({ block: 'start' });
}

function revealEdition({ body }) {
  const first = body.stories.querySelector('.story') ?? body.status;
  const { top, bottom } = first.getBoundingClientRect();
  const { top: listTop, bottom: listBottom } = listPane.getBoundingClientRect();
  const { scrollMarginBlockStart, scrollMarginBlockEnd } = getComputedStyle(first);
  if (top >= listTop + parseFloat(scrollMarginBlockStart) && bottom <= listBottom - parseFloat(scrollMarginBlockEnd)) return;
  scrollToEdition(body);
}

const todayBody = issueBody(el('today-issue'));
function renderFeeds() {
  renderArchive();
  const key = liveKey();
  const issue = issues.get(key);
  renderIssueBody(todayBody, issue, issueErrors.has(key), issue && issue.requestedDate !== issue.date ? issue.date : undefined);
  updateRows();
}

function updateRows() {
  for (const [body, current] of [
    [todayBody, feeds.today.current],
    ...[...archiveEditions.values()].map(({ body }) => [body, feeds.archive.current]),
  ]) {
    for (const button of body.stories.querySelectorAll('.story')) {
      const id = Number(button.dataset.storyId);
      button.setAttribute('aria-pressed', String(current?.story.id === id && current.date === body.date));
      updateDot(button, !isRead(id));
    }
  }
  if (view) renderReadButton(view);
}

function renderReadButton(current) {
  setText(readButton, current.opened && !isRead(current.story.id) ? 'Mark as read' : 'Mark as unread');
  readButton.disabled = !current.opened || Boolean(current.readPending);
}

async function changeRead(current, read) {
  if (!current.opened || current.readPending || isRead(current.story.id) === read) return;
  current.readPending = true;
  renderReadButton(current);
  text('read-status', '');
  try {
    const result = await call('set_hn_story_read', { storyId: current.story.id, read });
    rememberRead(current.story.id, result.read);
    renderFeeds();
    scheduleReadSync();
  } catch (error) {
    if (current === view) text('read-status', error.message);
  } finally {
    current.readPending = false;
    if (current === view) renderReadButton(current);
  }
}

function closeStoryActions(restoreFocus = false) {
  if (storyActionsToggle.getAttribute('aria-expanded') !== 'true') return;
  storyActionsToggle.setAttribute('aria-expanded', 'false');
  if (restoreFocus) storyActionsToggle.focus({ preventScroll: true });
}

function showStory(current) {
  closeStoryActions();
  clearTimeout(pollTimer);
  if (view) {
    for (const { parts } of view.rendered.values()) {
      for (const part of parts.values()) part.stream?.flush();
    }
    view.messageNodes = [...messages.childNodes];
  }
  messages.replaceChildren(...(current?.messageNodes ?? []));
  view = current;
  el('workspace').toggleAttribute('data-detail-open', feeds[feed].detailOpen && Boolean(current));
  el('welcome').hidden = Boolean(current);
  detail.hidden = !current;
  if (!current) return;

  current.messageNodes = undefined;
  const { story } = current;
  setText(storyTitle, story.title);
  text('story-meta', `${story.site} · ${commentCount(story.comments)}`);
  text('read-status', '');
  el('original').href = story.url;
  el('original').hidden = story.url === story.discussionUrl;
  el('discussion').href = story.discussionUrl;
  renderConversation(current);
  detail.scrollTop = current.scrollTop ?? 0;
  schedulePoll(current, current.opened);
}

function showFeed(next) {
  if (feed === next) return;
  if (!narrow.matches || !feeds[feed].detailOpen) feeds[feed].scrollTop = listPane.scrollTop;
  if (view && (!narrow.matches || feeds[feed].detailOpen)) view.scrollTop = detail.scrollTop;
  feed = next;
  for (const name of Object.keys(feeds)) {
    el(`${name}-feed`).hidden = name !== feed;
    el(`show-${name}`).setAttribute('aria-pressed', String(name === feed));
  }
  const state = feeds[feed];
  showStory(state.current);
  listPane.scrollTop = state.scrollTop;
}

function openArchiveDate(date) {
  const edition = archiveEditions.get(date);
  if (edition) edition.manual = true;
  feeds.archive.detailOpen = false;
  renderArchive();
  showFeed('archive');
  if (edition) {
    edition.toggle.focus({ preventScroll: true });
    revealEdition(edition);
  }
}

function applyConversation(current, data, reset = false) {
  if (reset || current.turns[0]?.id !== data.turns[0]?.id) current.parts.clear();
  if (reset) current.cursor = 0;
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
  current.threadId = data.threadId;
  current.turns = data.turns;
  const latest = data.turns.at(-1);
  if (latest?.status === 'running') current.activeRunId = latest.id;
  current.progress = data.progress ?? [];
  current.error = data.error;
  current.checking = data.checking;
  renderConversation(current);
}

function renderMarkdown(body, markdown) {
  const fragment = DOMPurify.sanitize(replyMarkdown.render(markdown), {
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

function setPartMarkdown(part, markdown) {
  if (part.markdown === markdown) return;
  renderMarkdown(part.body, markdown);
  part.markdown = markdown;
}

function renderReplyPart(rendered, part, markdown, done, animate) {
  if (animate && !part.stream) {
    part.stream = createSmoothStream(replyPacing);
    part.sync = createSourceSync(part.stream);
    part.stream.subscribe(({ text, phase }) => {
      setPartMarkdown(part, phase === 'done' ? text : remend(text, { linkMode: 'text-only' }));
      if (rendered.reply.hidden && part.markdown.trim()) {
        rendered.activity.row.hidden = true;
        rendered.reply.hidden = false;
      }
      if (phase === 'done') {
        part.stream.destroy();
        part.stream = undefined;
        part.sync = undefined;
      }
    });
    // A new reply may arrive as a single final event between polls.
    part.sync.apply(markdown, false);
  }
  if (!part.stream) {
    setPartMarkdown(part, markdown);
    return;
  }
  const { cursor, phase } = part.stream.getState();
  if (done && phase === 'streaming') {
    // Give a large final batch enough time to drain before the library's deadline.
    const drainMs = (markdown.length - cursor) * 1_000 / replyPacing.maxCharsPerSecond;
    part.stream.setOptions({ settleMs: Math.max(400, drainMs) });
  }
  part.sync.apply(markdown, done);
}

function renderSummaryTime(current) {
  const { id, completedAt } = current.turns.findLast((turn) => turn.kind === 'summary') ?? {};
  const hasTimestamp = Number.isFinite(completedAt) &&
    [...current.parts.values()].some((part) => part.runId === id && part.text.trim());
  summaryGenerated.hidden = !hasTimestamp;
  if (!hasTimestamp) return;
  const date = new Date(completedAt);
  const iso = date.toISOString();
  if (summaryGeneratedAt.dateTime === iso) return;
  summaryGeneratedAt.dateTime = iso;
  setText(summaryGeneratedAt, `${summaryDate.format(date)} at ${summaryTime.format(date)}`);
}

function renderConversation(current) {
  if (current !== view) return;
  renderSummaryTime(current);
  const renderKey = JSON.stringify([current.cursor, current.turns, current.progress, current.checking]);
  if (current.renderKey !== renderKey) {
    current.renderKey = renderKey;
    renderMessages(current);
  }
  const latest = current.turns.at(-1);
  const rendered = current.rendered.get(latest?.id);
  const running = latest?.status === 'running';
  const error = current.connectionError || (!isFailed(latest) && current.error) || '';
  text('conversation-status', error);
  el('conversation-notice').hidden = !error;
  el('retry-connection').disabled = Boolean(current.pending);
  if (rendered) rendered.retry.disabled = Boolean(current.pending || current.openingSession || current.connectionError);

  text('summary-status', !error && current.pending === 'regenerate_hn_summary' && !running ? 'Starting a new Codex session…'
    : !error && !latest && current.pending ? 'Opening story…' : '');
  const sessionUnavailable = current.openingSession ? 'Opening Codex session…'
    : current.pending ? 'Preparing the Codex session…'
      : running ? 'Available when Codex finishes the reply.'
        : !current.threadId ? 'No Codex session is available for this story.' : '';
  sessionButton.disabled = Boolean(sessionUnavailable);
  regenerateButton.disabled = !latest || Boolean(running || current.pending || current.openingSession || current.connectionError);
  sessionAction.title = sessionUnavailable;
  if (sessionUnavailable) sessionButton.setAttribute('aria-description', sessionUnavailable);
  else sessionButton.removeAttribute('aria-description');
  renderReadButton(current);
}

function isFailed(turn) {
  return turn?.status === 'failed' || turn?.status === 'interrupted';
}

function createActivity() {
  const row = node('div', 'turn-activity');
  const status = node('p', 'activity-status');
  status.setAttribute('role', 'status');
  const list = node('ol', 'progress-list');
  list.setAttribute('role', 'list');
  list.setAttribute('aria-label', 'Codex activity');
  list.setAttribute('aria-live', 'polite');
  row.append(status, list);
  return { row, status, list };
}

function renderActivity({ row, status, list }, turn, entries, { hasAnswer, hasPendingAnswer, checking }) {
  const waitingForAnswer = turn.status === 'running' || hasPendingAnswer;
  const showTrace = !hasAnswer && waitingForAnswer && entries.length > 0;
  let label = '';
  if (!hasAnswer && !showTrace && !isFailed(turn)) {
    if (waitingForAnswer) label = 'Thinking…';
    else if (checking) label = 'Loading saved summary…';
    else if (turn.status === 'completed') label = 'No response was returned.';
  }
  row.hidden = !label && !showTrace;
  status.hidden = !label;
  setText(status, label);
  list.hidden = !showTrace;
  if (!showTrace) return;

  const follow = list.scrollHeight - list.clientHeight - list.scrollTop < 2;
  for (const [index, { kind, text }] of entries.entries()) {
    const item = list.children[index];
    if (!item) list.append(node('li', kind, text));
    else {
      item.className = kind;
      setText(item, text);
    }
  }
  while (list.children.length > entries.length) list.lastElementChild.remove();
  if (follow) list.scrollTop = list.scrollHeight;
}

function renderMessages(current) {
  const outputs = new Map();
  for (const [key, part] of current.parts) {
    if (!outputs.has(part.runId)) outputs.set(part.runId, new Map());
    outputs.get(part.runId).set(key, part);
  }
  const progress = new Map();
  for (const entry of current.progress ?? []) {
    if (!entry.text.trim()) continue;
    if (!progress.has(entry.runId)) progress.set(entry.runId, []);
    progress.get(entry.runId).push(entry);
  }
  const latest = current.turns.at(-1);
  // A retry supersedes its failed attempt in the reading view.
  const turns = current.turns.filter((turn) => turn === latest || !isFailed(turn));
  for (const turn of turns) {
    let rendered = current.rendered.get(turn.id);
    if (!rendered) {
      const section = node('section', 'turn');
      const summary = turn.kind === 'summary';
      const reply = node('div', 'assistant-message');
      const notice = node('div', 'notice');
      const error = node('p', '');
      error.setAttribute('role', 'status');
      const retry = node('button', '', summary ? 'Retry summary' : 'Retry reply');
      retry.type = 'button';
      retry.addEventListener('click', () => {
        if (current !== view || current.pending || current.turns.at(-1)?.id !== turn.id) return;
        updateConversation(current, 'retry_hn_turn', { failedId: turn.id, requestId: crypto.randomUUID() });
      });
      notice.append(error, retry);
      if (!summary) {
        section.classList.add('followup');
        section.append(node('h3', 'followup-heading', turn.prompt));
      }
      const activity = createActivity();
      section.append(activity.row, notice, reply);
      messages.append(section);
      rendered = { section, reply, notice, error, retry, parts: new Map(), activity };
      current.rendered.set(turn.id, rendered);
    }
    const parts = outputs.get(turn.id);
    for (const [key, part] of rendered.parts) {
      if (parts?.has(key)) continue;
      part.stream?.destroy();
      part.body.remove();
      rendered.parts.delete(key);
    }
    for (const [key, output] of parts ?? []) {
      let part = rendered.parts.get(key);
      const done = turn.status !== 'running' || output.final;
      const animate = !done || (!part && current.activeRunId === turn.id && !isFailed(turn));
      if (!part) {
        part = { body: node('div', 'reply-body'), markdown: '' };
        rendered.reply.append(part.body);
        rendered.parts.set(key, part);
      }
      renderReplyPart(rendered, part, output.text, done, animate);
    }
    const hasVisibleAnswer = [...rendered.parts.values()].some((part) => part.markdown.trim());
    const hasPendingAnswer = turn.status === 'completed' && [...(parts?.values() ?? [])].some(({ text }) => text.trim());
    renderActivity(rendered.activity, turn, progress.get(turn.id) ?? [], {
      hasAnswer: hasVisibleAnswer,
      hasPendingAnswer,
      checking: current.checking && turn === latest,
    });
    rendered.reply.hidden = !hasVisibleAnswer;
    rendered.notice.hidden = !isFailed(turn);
    if (!rendered.notice.hidden) setText(rendered.error, turn.error || 'This response was interrupted.');
  }
  const turnIds = new Set(turns.map(({ id }) => id));
  for (const [id, rendered] of current.rendered) {
    if (turnIds.has(id)) continue;
    for (const part of rendered.parts.values()) part.stream?.destroy();
    rendered.section.remove();
    current.rendered.delete(id);
  }
}

function schedulePoll(current, catchUp = false) {
  if (current !== view) return;
  clearTimeout(pollTimer);
  if (current.pending || current.polling || (!catchUp && current.turns.at(-1)?.status !== 'running' && !current.checking)) return;
  pollTimer = setTimeout(async () => {
    if (current !== view) return;
    current.polling = true;
    const revision = current.syncRevision;
    try {
      const data = await call('get_hn_conversation', { storyId: current.story.id, after: current.cursor });
      if (current.syncRevision === revision) {
        current.connectionError = '';
        applyConversation(current, data);
      }
    } catch (error) {
      if (current.syncRevision === revision) {
        current.connectionError = error.message;
        renderConversation(current);
      }
    } finally {
      current.polling = false;
      if (!current.connectionError) schedulePoll(current);
    }
  }, 300);
}

async function updateConversation(current, tool, args = {}) {
  clearTimeout(pollTimer);
  current.pending = tool;
  current.syncRevision = (current.syncRevision ?? 0) + 1;
  current.connectionError = '';
  renderConversation(current);
  try {
    const result = await call(tool, { storyId: current.story.id, ...args });
    if (tool === 'open_hn_story' && !current.opened) {
      current.opened = true;
      rememberRead(current.story.id, true);
      renderFeeds();
      scheduleReadSync();
    }
    applyConversation(current, result, true);
  } catch (error) {
    current.connectionError = error.message;
  } finally {
    current.pending = false;
    renderConversation(current);
    schedulePoll(current);
  }
}

function openStory(story, date) {
  const state = feeds[feed];
  if (!state.detailOpen && narrow.matches) state.scrollTop = listPane.scrollTop;
  state.detailOpen = true;
  if (view?.story.id === story.id) {
    view.date = date;
    el('workspace').setAttribute('data-detail-open', '');
    renderFeeds();
    if (narrow.matches) {
      detail.scrollTop = view.scrollTop ?? 0;
      (detail.scrollTop ? detail : storyTitle).focus({ preventScroll: true });
    }
    changeRead(view, true);
    return;
  }
  state.current = { story, date, cursor: 0, turns: [], parts: new Map(), rendered: new Map() };
  showStory(state.current);
  renderFeeds();
  updateConversation(view, 'open_hn_story');
  if (narrow.matches) storyTitle.focus({ preventScroll: true });
}

el('show-archive').addEventListener('click', () => showFeed('archive'));
el('show-today').addEventListener('click', () => showFeed('today'));
el('back-to-stories').addEventListener('click', () => {
  if (!view) return;
  closeStoryActions();
  view.scrollTop = detail.scrollTop;
  feeds[feed].detailOpen = false;
  el('workspace').removeAttribute('data-detail-open');
  listPane.scrollTop = feeds[feed].scrollTop;
  const edition = archiveEditions.get(view.date);
  const body = feed === 'archive' ? edition?.body : todayBody;
  const selected = !edition?.container.hidden && body?.stories.querySelector('.story[aria-pressed="true"]');
  (selected || edition?.toggle || el(`show-${feed}`)).focus({ preventScroll: true });
});
storyActionsToggle.addEventListener('click', () => {
  if (storyActionsToggle.getAttribute('aria-expanded') === 'true') closeStoryActions(true);
  else {
    storyActionsToggle.setAttribute('aria-expanded', 'true');
    storyActionsToggle.focus({ preventScroll: true });
  }
});
storyActions.addEventListener('click', (event) => {
  if (event.target.closest('.story-action:not(:disabled)')) closeStoryActions(true);
}, { capture: true });
storyControls.addEventListener('focusout', (event) => {
  if (event.relatedTarget && !storyControls.contains(event.relatedTarget)) closeStoryActions();
});
storyControls.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || event.isComposing || storyActionsToggle.getAttribute('aria-expanded') !== 'true') return;
  event.preventDefault();
  event.stopPropagation();
  closeStoryActions(true);
});
document.addEventListener('pointerdown', (event) => {
  if (!storyControls.contains(event.target)) closeStoryActions();
});
new ResizeObserver(() => {
  if (!storyActionsToggle.getClientRects().length) closeStoryActions();
}).observe(detail);
el('retry-connection').addEventListener('click', () => {
  if (!view || view.pending) return;
  if (view.opened) updateConversation(view, 'get_hn_conversation', { refresh: true });
  else updateConversation(view, 'open_hn_story');
});
readButton.addEventListener('click', () => { if (view) changeRead(view, !isRead(view.story.id)); });
regenerateButton.addEventListener('click', () => {
  if (!view || regenerateButton.disabled) return;
  updateConversation(view, 'regenerate_hn_summary', { previousId: view.turns.at(-1).id, requestId: crypto.randomUUID() });
});
sessionButton.addEventListener('click', async () => {
  const current = view;
  if (!current?.threadId || sessionButton.disabled) return;
  current.openingSession = true;
  renderConversation(current);
  try {
    await call('open_hn_session', { storyId: current.story.id });
  } catch {
    // The launch result does not affect the story view.
  } finally {
    current.openingSession = false;
    renderConversation(current);
  }
});

const settings = el('settings');
const settingsButton = el('open-settings');
const prompt = el('prompt');
let settingsBusy = false;
let promptLoaded = false;

function busySettings(busy) {
  settingsBusy = busy;
  prompt.readOnly = busy || !promptLoaded;
  el('save-prompt').disabled = prompt.readOnly;
  el('reset-prompt').disabled = busy;
}

function closeSettings(restoreFocus = true) {
  settings.hidden = true;
  settingsButton.setAttribute('aria-expanded', 'false');
  if (restoreFocus) settingsButton.focus({ preventScroll: true });
}

settingsButton.addEventListener('click', async () => {
  if (!settings.hidden) {
    closeSettings();
    return;
  }
  settings.hidden = false;
  settingsButton.setAttribute('aria-expanded', 'true');
  prompt.focus({ preventScroll: true });
  if (settingsBusy) return;

  promptLoaded = false;
  prompt.value = '';
  busySettings(true);
  text('settings-status', 'Loading…');
  try {
    prompt.value = (await call('get_hn_reader_settings')).prompt;
    promptLoaded = true;
    text('settings-status', '');
  } catch (error) { text('settings-status', error.message); }
  finally { busySettings(false); }
});

el('close-settings').addEventListener('click', () => closeSettings());
document.addEventListener('pointerdown', (event) => {
  if (!settings.hidden && !settings.contains(event.target) && !settingsButton.contains(event.target)) {
    closeSettings(false);
  }
});
document.addEventListener('keydown', (event) => {
  if (settings.hidden || event.key !== 'Escape' || event.isComposing) return;
  event.preventDefault();
  event.stopPropagation();
  closeSettings();
});

async function savePrompt(value) {
  if (settingsBusy || (value !== null && !promptLoaded)) return;
  busySettings(true);
  text('settings-status', value === null ? 'Restoring…' : 'Saving…');
  try {
    prompt.value = (await call('set_hn_summary_prompt', { prompt: value })).prompt;
    promptLoaded = true;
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
  if (current > today) {
    today = current;
    prefetchDates();
  }
  loadDate(null);
}

function scheduleReadSync() {
  if (document.hidden) return;
  if (readSyncRunning) {
    readSyncRequested = true;
    return;
  }
  clearTimeout(readSyncTimer);
  readSyncTimer = setTimeout(syncReadState, 100);
}

async function syncReadState() {
  if (document.hidden) return;
  readSyncRunning = true;
  const ids = new Set([view?.story.id, feeds.archive.current?.story.id, feeds.today.current?.story.id].filter(Boolean));
  for (const key of [liveKey(), ...recentDates(today).slice(1)]) {
    for (const { id } of issues.get(key)?.stories ?? []) ids.add(id);
  }
  const revision = ++readRevision;
  const status = el('cloud-sync-status');
  let more = false;
  try {
    const result = await call('sync_hn_read_state', { storyIds: [...ids].slice(0, maxQueryIds) }, { timeout: 18_000 });
    if (result.busy) return;
    for (const { id, read } of result.states) rememberRead(id, read, revision);
    renderFeeds();
    setText(status, result.error);
    status.hidden = !result.error;
    more = result.more;
  } catch {
    // Reader can still display locally saved status when the MCP call fails.
  } finally {
    readSyncRunning = false;
    const requested = readSyncRequested;
    readSyncRequested = false;
    if (more || requested) scheduleReadSync();
  }
}

function scheduleRollover() {
  const delay = Date.parse(moveDate(utcDate(), 1)) - Date.now() + 50;
  setTimeout(() => {
    refreshLive();
    scheduleRollover();
  }, delay);
}

app.onhostcontextchanged = setTheme;
app.connect().then(async () => {
  setTheme(app.getHostContext());
  settingsButton.disabled = false;
  await loadCachedIssues();
  el('reader-status').hidden = true;
  loadDate(null);
  prefetchDates({ refreshCached: true });
  setInterval(refreshLive, 60_000);
  scheduleReadSync();
  setInterval(scheduleReadSync, 30_000);
  window.addEventListener('focus', scheduleReadSync);
  document.addEventListener('visibilitychange', scheduleReadSync);
  scheduleRollover();
}).catch(() => text('reader-status', 'Could not connect. Reopen Hacker News Reader from the Codex sidebar.'));
