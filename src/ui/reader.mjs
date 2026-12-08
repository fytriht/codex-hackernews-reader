import { createApp } from '#reader-host';
import { readerMarkdown } from '../annotation-source.mjs';
import DOMPurify from 'dompurify';
import remend from 'remend';
import { createSmoothStream, createSourceSync } from 'smooth-stream-text';
import { displayDate, formatSummaryTime, moveDate, recentDates, utcDate } from '../dates.mjs';
import { nextUnreadStories, StoryPreloader } from '../preload.mjs';
import { maxQueryIds } from '../read-sync-protocol.mjs';
import { onReaderReturn } from './reader-presence.mjs';
import { mountTooltips } from './tooltip.mjs';
import { mountFollowupComposer } from './followup.mjs';

const app = createApp();
const preloader = new StoryPreloader((storyIds) => call('preload_hn_stories', { storyIds }));
const setTooltip = mountTooltips(document.body);
const el = (id) => document.getElementById(id);
const listPane = el('issue-scroll');
const detail = el('detail');
const narrow = window.matchMedia('(max-width: 640px)');
const timelineFeed = el('timeline-feed');
const timelineEditions = new Map();
const editionDate = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
const messages = el('messages');
const replyParts = new WeakMap();
const composer = mountFollowupComposer({ detail, messages, call, replyParts, setTooltip });
const storyToolbar = el('story-toolbar');
const storyTitle = el('story-title');
const storyControls = el('story-controls');
const storyActions = el('story-actions');
const storyActionsToggle = el('toggle-story-actions');
const summaryStarted = el('summary-started');
const summaryStartedAt = el('summary-started-at');
const sessionAction = el('session-action');
const sessionButton = el('open-session');
const summaryAction = el('summary-action');
const readButton = el('mark-read-state');
const viewButtons = { all: el('show-all'), unread: el('show-unread'), today: el('show-today') };
const bulkReadDescriptions = {
  all: 'Applies to all loaded archive stories.',
  unread: 'Applies to all loaded unread archive stories.',
  today: 'Applies to all of today’s stories.',
};
const bulkReadButton = el('mark-all-read');
const undoReadButton = el('undo-mark-all-read');
const storyActionsPreference = 'hn-reader.story-actions-enabled';
let storyActionsEnabled = true;
let storyActionsPopupOpen = false;
try {
  storyActionsEnabled = localStorage.getItem(storyActionsPreference) !== 'false';
} catch {
  // The reader still works when the host blocks local storage.
}
const issues = new Map();
const issueErrors = new Set();
const issueRequests = new Map();
const readStates = new Map();
let readRevision = 0;
let syncStatusRevision = 0;
let preloadReady = false;
let today = utcDate();
const views = {
  all: { scrollTop: 0, detailOpen: false },
  unread: { scrollTop: 0, detailOpen: false },
  today: { scrollTop: 0, detailOpen: false },
};
const openedInUnread = new Set();
let mode = 'unread';
let readBatch;
let undoReadBatch;
let bulkFeedbackTimer;
let view;
let pollTimer;
let visibleSummaryStart;
let summaryTimeTimer;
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

function matchesUnreadFilter(id) {
  return !isRead(id) || openedInUnread.has(id);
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
  button.querySelector('.status-dot').classList.toggle('unread-dot', unread);
  button.setAttribute('aria-description', unread ? 'Unread' : 'Read');
}

function commentCount(count) {
  return `${count} ${count === 1 ? 'comment' : 'comments'}`;
}

function liveKey(day = today) {
  return `live:${day}`;
}

function archiveDates() {
  return recentDates(today).slice(1);
}

function editionsForView(source) {
  const dates = source === 'today' ? [undefined] : archiveDates();
  return dates.map((date) => {
    const key = date ?? liveKey();
    const issue = issues.get(key);
    if (issue?.date === (date ?? today)) return { date, stories: issue.stories };
    return { date, stories: issue || issueErrors.has(key) ? [] : undefined };
  });
}

function unreadStoryIds(source) {
  const stories = editionsForView(source).flatMap(({ stories }) => stories ?? []);
  return [...new Set(stories.map(({ id }) => id).filter((id) => !isRead(id)))];
}

function updatePreloadWindow() {
  const ids = !preloadReady || mode === 'today' || document.hidden || readBatch ? [] : nextUnreadStories(editionsForView(mode), view, isRead);
  preloader.setWindow(ids);
}

function rememberIssue(key, issue, revision) {
  issues.set(key, issue);
  for (const story of issue.stories) rememberRead(story.id, story.read, revision);
}

async function loadCachedIssues() {
  const revision = ++readRevision;
  try {
    const { latest, issues: saved, cloudSyncEnabled } = await call('get_hn_cached_issues', {}, { timeout: 3_000 });
    preloadReady = cloudSyncEnabled === false;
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
  });
  issueRequests.set(key, request);
  renderFeeds();
  return request;
}

function prefetchDates({ refreshCached = false } = {}) {
  const queue = archiveDates().filter((date) => refreshCached || !issues.has(date));
  async function fetchNext() {
    while (queue.length) await loadDate(queue.shift());
  }
  return Promise.all([fetchNext(), fetchNext()]);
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
      button.append(info, statusDot());
      button.addEventListener('click', () => openStory(row.story, date));
      row.append(button);
    }
    rows.delete(story.id);
    row.story = story;
    row.querySelector('.row-title').textContent = story.title;
    row.querySelector('.row-meta').textContent = `${story.site} · ${commentCount(story.comments)}`;
    if (storyList.children[index] !== row) storyList.insertBefore(row, storyList.children[index] ?? null);
  }
  for (const row of rows.values()) row.remove();
}

function issueBody(container, date) {
  const status = node('div', 'issue-state');
  const message = node('p', '');
  message.setAttribute('role', 'status');
  const action = node('button', '');
  action.type = 'button';
  action.addEventListener('click', () => {
    const issue = issues.get(liveKey());
    if (!date && !issueErrors.has(liveKey()) && issue && issue.date !== issue.requestedDate) {
      openTimelineDate(issue.date);
    } else {
      loadDate(date);
    }
  });
  const stories = node('ol', 'stories');
  status.append(message, action);
  container.append(status, stories);
  return { status, message, action, stories, date };
}

function renderIssueBody(body, issue, error, fallback) {
  const displayed = fallback ? undefined : issue;
  const hasStories = Boolean(displayed?.stories.length);
  body.status.hidden = !error && hasStories;
  const message = fallback ? 'The live issue is not available yet.'
    : issue ? 'No stories for this issue.' : 'Loading the Hacker News issue…';
  const errorMessage = hasStories ? 'Could not refresh. Showing saved stories.' : 'Could not load the Hacker News issue. Try again.';
  setText(body.message, error ? errorMessage : message);
  body.action.hidden = !error && !fallback;
  if (!body.action.hidden) setText(body.action, error ? 'Retry' : `Open ${displayDate(fallback)} in All`);
  if (body.displayed !== displayed) {
    renderStories(body.stories, displayed, body.date);
    body.displayed = displayed;
  }
}

function addTimelineEdition(date) {
  const section = node('section', 'edition');
  const heading = node('h2', 'edition-heading');
  const label = node('time', 'edition-date', editionDate.format(new Date(date)));
  label.dateTime = date;
  heading.tabIndex = -1;
  heading.append(label);
  section.append(heading);
  const edition = { section, heading, body: issueBody(section, date) };
  timelineEditions.set(date, edition);
  return edition;
}

function renderTimeline() {
  const unreadOnly = mode === 'unread';
  const dates = archiveDates();
  for (const [date, edition] of timelineEditions) {
    if (dates.includes(date)) continue;
    edition.section.remove();
    timelineEditions.delete(date);
  }
  let hasGroups = false;
  for (const [index, date] of dates.entries()) {
    const issue = issues.get(date);
    const error = issueErrors.has(date);
    const matches = issue?.stories.some(({ id }) => matchesUnreadFilter(id));
    const edition = timelineEditions.get(date) ?? addTimelineEdition(date);
    if (timelineFeed.children[index] !== edition.section) {
      timelineFeed.insertBefore(edition.section, timelineFeed.children[index] ?? null);
    }
    edition.section.hidden = unreadOnly && !error && matches === false;
    if (!edition.section.hidden) hasGroups = true;
    renderIssueBody(edition.body, issue, error);
  }
  return hasGroups;
}

const todayBody = issueBody(el('today-issue'));
function renderFeeds() {
  const key = liveKey();
  const issue = issues.get(key);
  const error = issueErrors.has(key);
  const fallback = issue && issue.requestedDate !== issue.date ? issue.date : undefined;
  const hasGroups = renderTimeline();
  renderIssueBody(todayBody, issue, error, fallback);
  el('today-live-note').hidden = !todayBody.displayed;
  timelineFeed.hidden = mode === 'today' || !hasGroups;
  el('today-feed').hidden = mode !== 'today';
  el('unread-empty').hidden = mode !== 'unread' || hasGroups;
  updateRows();
  renderReadingControls();
  updatePreloadWindow();
}

function updateRows() {
  const timelineMode = mode === 'unread' ? 'unread' : 'all';
  for (const [body, name] of [
    [todayBody, 'today'],
    ...[...timelineEditions.values()].map(({ body }) => [body, timelineMode]),
  ]) {
    const { current } = views[name];
    for (const button of body.stories.querySelectorAll('.story')) {
      const id = Number(button.dataset.storyId);
      button.parentElement.hidden = name === 'unread' && !matchesUnreadFilter(id);
      button.setAttribute('aria-pressed', String(current?.story.id === id && current.date === body.date));
      updateDot(button, !isRead(id));
    }
  }
  if (view) renderReadButton(view);
}

function setStoryAction(button, label, icon) {
  setText(button.querySelector('span'), label);
  button.querySelector('use').setAttribute('href', `#icon-${icon}`);
}

function renderReadButton(current) {
  const markAsRead = current.opened && !isRead(current.story.id);
  setStoryAction(readButton, markAsRead ? 'Mark as read' : 'Mark as unread', markAsRead ? 'read' : 'unread');
  readButton.disabled = !current.opened || Boolean(current.readPending || readBatch);
}

async function changeRead(current, read) {
  if (!current.opened || current.readPending || readBatch || isRead(current.story.id) === read) return;
  current.readPending = true;
  renderReadButton(current);
  text('read-status', '');
  try {
    const result = await call('set_hn_story_read', { storyId: current.story.id, read });
    rememberRead(current.story.id, result.read);
    forgetBulkUndo(current.story.id);
    renderFeeds();
    observeUpload(result);
  } catch (error) {
    if (current === view) text('read-status', error.message);
  } finally {
    current.readPending = false;
    if (current === view) renderReadButton(current);
  }
}

function renderReadingControls() {
  for (const [name, button] of Object.entries(viewButtons)) {
    button.setAttribute('aria-pressed', String(name === mode));
  }
  bulkReadButton.setAttribute('aria-description', bulkReadDescriptions[mode]);
  bulkReadButton.disabled = Boolean(readBatch) || unreadStoryIds(mode).length === 0;
  undoReadButton.hidden = !undoReadBatch?.ids.size;
  undoReadButton.disabled = Boolean(readBatch);
}

function showBulkFeedback(message) {
  clearTimeout(bulkFeedbackTimer);
  el('bulk-read-feedback').hidden = !message;
  text('bulk-read-status', message);
}

function dismissBulkFeedback() {
  const hadFocus = document.activeElement === undoReadButton;
  undoReadBatch = undefined;
  showBulkFeedback('');
  renderReadingControls();
  if (hadFocus) {
    const target = bulkReadButton.disabled ? viewButtons[mode] : bulkReadButton;
    target.focus({ preventScroll: true });
  }
}

function forgetBulkUndo(id) {
  readBatch?.touched.add(id);
  if (!undoReadBatch?.ids.delete(id) || undoReadBatch.ids.size) return;
  undoReadBatch = undefined;
  if (!readBatch) showBulkFeedback('');
}

async function changeReadBatch(ids, read, source) {
  if (readBatch || !ids.length) return;
  const trigger = read ? bulkReadButton : undoReadButton;
  const hadFocus = document.activeElement === trigger;
  const batch = { touched: new Set() };
  readBatch = batch;
  updatePreloadWindow();
  renderReadingControls();
  if (view) renderReadButton(view);
  try {
    const result = await call('set_hn_stories_read', { storyIds: ids, read });
    const { changedIds } = result;
    observeUpload(result);
    const revision = ++readRevision;
    for (const id of ids) rememberRead(id, read, revision);
    const undoIds = read ? changedIds.filter((id) => !batch.touched.has(id)) : [];
    undoReadBatch = undoIds.length ? { mode: source, ids: new Set(undoIds) } : undefined;
    if (read && source === 'unread') {
      for (const id of openedInUnread) if (isRead(id)) openedInUnread.delete(id);
    }
    const count = `${changedIds.length} ${changedIds.length === 1 ? 'story' : 'stories'}`;
    const action = read ? 'marked as read' : 'restored to unread';
    showBulkFeedback(`${count} ${action} · ${viewButtons[source].textContent}`);
    bulkFeedbackTimer = setTimeout(dismissBulkFeedback, 5_000);
  } catch (error) {
    showBulkFeedback(error.message);
  } finally {
    readBatch = undefined;
    renderFeeds();
    if (hadFocus && (document.activeElement === document.body || document.activeElement === trigger)) {
      const target = !undoReadButton.hidden ? undoReadButton
        : bulkReadButton.disabled ? viewButtons[mode] : bulkReadButton;
      if (target.getClientRects().length) target.focus({ preventScroll: true });
    }
  }
}

function setStoryActionsEnabled(enabled) {
  storyActionsEnabled = enabled;
  try {
    localStorage.setItem(storyActionsPreference, String(enabled));
  } catch {
    // Keep the preference for the current page.
  }
}

function canDockStoryActions() {
  return getComputedStyle(storyControls).getPropertyValue('--story-actions-docked').trim() === '1';
}

function renderStoryActions() {
  const available = Boolean(view && (!narrow.matches || views[mode].detailOpen));
  const docked = available && canDockStoryActions();
  if (!available || docked) storyActionsPopupOpen = false;
  const open = available && (docked ? storyActionsEnabled : storyActionsPopupOpen);
  storyActions.hidden = !open;
  storyToolbar.hidden = !available;
  storyActionsToggle.setAttribute('aria-expanded', String(open));
  setTooltip(storyActionsToggle, open ? 'Hide story actions' : 'Show story actions');
  renderSummaryTime();
}

function closeStoryActionsPopup(restoreFocus = false) {
  if (!storyActionsPopupOpen) return;
  storyActionsPopupOpen = false;
  renderStoryActions();
  if (restoreFocus) storyActionsToggle.focus({ preventScroll: true });
}

function renderStoryTitleTooltip() {
  const truncated = storyTitle.scrollWidth > storyTitle.clientWidth;
  storyTitle.tabIndex = truncated ? 0 : -1;
  setTooltip(storyTitle, truncated ? storyTitle.textContent : '');
}

function showStory(current) {
  storyActionsPopupOpen = false;
  clearTimeout(pollTimer);
  if (view) {
    for (const { parts } of view.rendered.values()) {
      for (const part of parts.values()) part.stream?.flush();
    }
    view.messageNodes = [...messages.childNodes];
  }
  messages.replaceChildren(...(current?.messageNodes ?? []));
  view = current;
  el('workspace').toggleAttribute('data-detail-open', views[mode].detailOpen && Boolean(current));
  el('welcome').hidden = Boolean(current);
  el('story-pane').hidden = !current;
  setText(storyTitle, current?.story.title ?? '');
  renderStoryActions();
  renderStoryTitleTooltip();
  if (!current) {
    composer.update(undefined);
    return;
  }

  current.messageNodes = undefined;
  const { story } = current;
  text('read-status', '');
  el('original').href = story.url;
  el('original').hidden = story.url === story.discussionUrl;
  el('discussion').href = story.discussionUrl;
  renderConversation(current, true);
  detail.scrollTop = current.scrollTop ?? 0;
  schedulePoll(current, current.opened);
}

function selectedStoryButton() {
  const feed = mode === 'today' ? el('today-feed') : timelineFeed;
  return feed.querySelector('.story[aria-pressed="true"]');
}

function returnToList() {
  composer.dismiss();
  view.scrollTop = detail.scrollTop;
  const state = views[mode];
  state.detailOpen = false;
  el('workspace').removeAttribute('data-detail-open');
  renderStoryActions();
  listPane.scrollTop = state.scrollTop;
}

function showMode(next) {
  if (mode === next) {
    if (narrow.matches && views[mode].detailOpen) returnToList();
    selectedStoryButton()?.scrollIntoView({ block: 'center', container: 'nearest' });
    return;
  }
  const previous = views[mode];
  if (!narrow.matches || !previous.detailOpen) previous.scrollTop = listPane.scrollTop;
  if (view && (!narrow.matches || previous.detailOpen)) view.scrollTop = detail.scrollTop;
  mode = next;
  if (mode === 'unread') openedInUnread.clear();
  if (!undoReadBatch && !readBatch) showBulkFeedback('');
  const state = views[mode];
  if (narrow.matches) state.detailOpen = false;
  showStory(state.current);
  renderFeeds();
  listPane.scrollTop = state.scrollTop;
}

function openTimelineDate(date) {
  views.all.detailOpen = false;
  showMode('all');
  const edition = timelineEditions.get(date);
  edition?.heading.focus({ preventScroll: true });
  edition?.section.scrollIntoView({ block: 'start' });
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
      current.parts.set(key, { runId: event.runId, itemId: event.itemId, text: previous + event.text, final: event.kind === 'final' });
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
  renderConversation(current, reset);
}

function renderMarkdown(body, markdown) {
  const fragment = DOMPurify.sanitize(readerMarkdown.render(markdown), {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: ['a', 'p', 'br', 'strong', 'em', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'table', 'thead', 'tbody', 'tr', 'th', 'td'],
    ALLOWED_ATTR: ['href'],
    FORBID_ATTR: ['data-tooltip'],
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

function updateSummaryTimeLabel() {
  const { label, nextUpdateIn } = formatSummaryTime(visibleSummaryStart);
  setText(summaryStartedAt, label);
  if (nextUpdateIn !== null) summaryTimeTimer = setTimeout(updateSummaryTimeLabel, nextUpdateIn);
}

function renderSummaryTime() {
  const startedAt = document.hidden || storyActions.hidden ? undefined
    : view?.turns.findLast((turn) => turn.kind === 'summary')?.startedAt;
  if (startedAt === visibleSummaryStart) return;
  clearTimeout(summaryTimeTimer);
  visibleSummaryStart = startedAt;
  summaryStarted.hidden = !Number.isFinite(startedAt);
  if (summaryStarted.hidden) return;
  summaryStartedAt.dateTime = new Date(startedAt).toISOString();
  updateSummaryTimeLabel();
}

function renderConversation(current, revealExisting = false) {
  if (current !== view) return;
  composer.update(current);
  renderSummaryTime();
  const renderKey = JSON.stringify([current.cursor, current.turns, current.progress, current.checking]);
  if (current.renderKey !== renderKey) {
    current.renderKey = renderKey;
    renderMessages(current, revealExisting);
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
  const generating = running && latest.kind === 'summary';
  const stopping = generating && (latest.stopRequested || current.pending === 'stop_hn_summary');
  summaryAction.hidden = !latest;
  setStoryAction(summaryAction, stopping ? 'Stopping…' : generating ? 'Stop generation' : 'Regenerate summary',
    generating ? 'stop' : 'regenerate');
  summaryAction.disabled = !latest || Boolean(stopping || current.pending || current.openingSession ||
    (!generating && (running || current.connectionError)));
  summaryAction.setAttribute('aria-description', generating ? 'Stops the current summary' : 'Starts a new Codex session');
  setTooltip(sessionAction, sessionUnavailable);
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

function renderMessages(current, revealExisting) {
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
        part = { body: node('div', 'reply-body'), messageId: output.itemId, markdown: '' };
        replyParts.set(part.body, part);
        rendered.reply.append(part.body);
        rendered.parts.set(key, part);
      }
      renderReplyPart(rendered, part, output.text, done, animate);
      if (revealExisting) part.stream?.flush();
    }
    const hasVisibleAnswer = [...rendered.parts.values()].some((part) => part.markdown.trim());
    const hasPendingAnswer = turn.status === 'completed' && [...(parts?.values() ?? [])].some(({ text }) => text.trim());
    renderActivity(rendered.activity, turn, progress.get(turn.id) ?? [], {
      hasAnswer: hasVisibleAnswer,
      hasPendingAnswer,
      checking: current.checking && turn === latest,
    });
    rendered.reply.hidden = !hasVisibleAnswer;
    const stoppedByUser = turn.status === 'interrupted' && turn.stopRequested;
    rendered.notice.hidden = stoppedByUser || !isFailed(turn);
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
      observeUpload(result);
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
  if (!undoReadBatch && !readBatch) showBulkFeedback('');
  forgetBulkUndo(story.id);
  const state = views[mode];
  if (mode === 'unread' && !isRead(story.id)) openedInUnread.add(story.id);
  if (!state.detailOpen && narrow.matches) state.scrollTop = listPane.scrollTop;
  state.detailOpen = true;
  if (view?.story.id === story.id) {
    view.date = date;
    el('workspace').setAttribute('data-detail-open', '');
    renderStoryActions();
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

for (const [name, button] of Object.entries(viewButtons)) {
  button.addEventListener('click', () => showMode(name));
}
el('show-all-stories').addEventListener('click', () => {
  showMode('all');
  viewButtons.all.focus({ preventScroll: true });
});
bulkReadButton.addEventListener('click', () => {
  changeReadBatch(unreadStoryIds(mode), true, mode);
});
undoReadButton.addEventListener('click', () => {
  if (undoReadBatch) changeReadBatch([...undoReadBatch.ids], false, undoReadBatch.mode);
});
el('back-to-stories').addEventListener('click', () => {
  if (!view) return;
  returnToList();
  const edition = timelineEditions.get(view.date);
  const target = [selectedStoryButton(), edition?.heading, el('show-all-stories')].find((element) => element?.getClientRects().length)
    ?? viewButtons[mode];
  target.focus({ preventScroll: true });
});
storyActionsToggle.addEventListener('click', () => {
  if (canDockStoryActions()) {
    setStoryActionsEnabled(!storyActionsEnabled);
    renderStoryActions();
  } else if (storyActionsPopupOpen) {
    closeStoryActionsPopup(true);
  } else {
    if (!storyActionsEnabled) setStoryActionsEnabled(true);
    storyActionsPopupOpen = true;
    renderStoryActions();
    storyActions.querySelector('button:not(:disabled), a[href]:not([hidden])')?.focus({ preventScroll: true });
  }
});
storyActions.addEventListener('click', (event) => {
  const action = event.target.closest('.story-action:not(:disabled)');
  if (action && action !== summaryAction) closeStoryActionsPopup(true);
}, { capture: true });
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || event.isComposing || !storyActionsPopupOpen) return;
  event.preventDefault();
  event.stopPropagation();
  closeStoryActionsPopup(true);
});
for (const type of ['pointerdown', 'focusin']) {
  document.addEventListener(type, (event) => {
    if (!storyActionsToggle.contains(event.target) && !storyActions.contains(event.target)) closeStoryActionsPopup();
  });
}
new ResizeObserver(() => {
  const focusInActions = storyActions.contains(document.activeElement);
  renderStoryActions();
  if (focusInActions && storyActions.hidden && !storyToolbar.hidden) {
    storyActionsToggle.focus({ preventScroll: true });
  }
}).observe(detail);
new ResizeObserver(renderStoryTitleTooltip).observe(storyTitle);
el('retry-connection').addEventListener('click', () => {
  if (!view || view.pending) return;
  if (view.opened) updateConversation(view, 'get_hn_conversation', { refresh: true });
  else updateConversation(view, 'open_hn_story');
});
readButton.addEventListener('click', () => { if (view) changeRead(view, !isRead(view.story.id)); });
summaryAction.addEventListener('click', () => {
  const latest = view?.turns.at(-1);
  if (!latest || summaryAction.disabled) return;
  if (latest.status === 'running') updateConversation(view, 'stop_hn_summary', { runId: latest.id });
  else updateConversation(view, 'regenerate_hn_summary', { previousId: latest.id, requestId: crypto.randomUUID() });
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

function showSyncStatus(revision, error) {
  if (revision !== syncStatusRevision) return;
  const status = el('cloud-sync-status');
  setText(status, error);
  status.hidden = !error;
}

async function observeUpload({ syncPending }) {
  if (!syncPending) return;
  const revision = ++syncStatusRevision;
  try {
    const result = await call('wait_hn_read_upload', {});
    showSyncStatus(revision, result.error);
  } catch {
    // A disconnected UI does not cancel the upload queued on the MCP server.
  }
}

async function syncReadState() {
  preloadReady = false;
  updatePreloadWindow();
  const ids = new Set(Object.values(views).map(({ current }) => current?.story.id).filter(Boolean));
  for (const key of [liveKey(), ...archiveDates()]) {
    for (const { id } of issues.get(key)?.stories ?? []) ids.add(id);
  }
  const revision = ++readRevision;
  const statusRevision = ++syncStatusRevision;
  try {
    const result = await call('sync_hn_read_state', { storyIds: [...ids].slice(0, maxQueryIds) });
    for (const { id, read } of result.states) rememberRead(id, read, revision);
    renderFeeds();
    showSyncStatus(statusRevision, result.error);
  } catch {
    // Reader can still display locally saved status when the MCP call fails.
  } finally {
    preloadReady = true;
    updatePreloadWindow();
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
  await loadCachedIssues();
  el('reader-status').hidden = true;
  const initialIssues = Promise.all([loadDate(null), prefetchDates({ refreshCached: true })]);
  setInterval(refreshLive, 60_000);
  document.addEventListener('visibilitychange', updatePreloadWindow);
  document.addEventListener('visibilitychange', renderSummaryTime);
  scheduleRollover();
  await initialIssues;
  onReaderReturn(document, window, syncReadState);
}).catch(() => text('reader-status', 'Could not connect. Reopen Hacker News Reader from the Codex sidebar.'));
