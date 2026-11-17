import { load } from 'cheerio/slim';
import { isDate, moveDate, utcDate } from './dates.mjs';

const base = 'https://news.ycombinator.com';
const absent = /^We don't have that data yet\.?$/i;
const archiveStoryLimit = 10;
const todayStoryLimit = 20;

export const itemUrl = (id) => `${base}/item?id=${id}`;
export const archiveUrl = (date) => `${base}/front?day=${date}`;

export function issueStoryLimit(date, latest) {
  return date === latest ? todayStoryLimit : archiveStoryLimit;
}

function clean(text) {
  return text.replace(/\s+/g, ' ').trim();
}

function webUrl(value) {
  if (!value) return null;
  try {
    const url = new URL(value, base);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

export function parseArchive(html, limit = archiveStoryLimit) {
  const $ = load(html);
  if (absent.test(clean($.root().text()))) return [];

  const stories = [];
  $('tr.athing[id]').each((_, row) => {
    const post = $(row);
    const link = post.find('.titleline > a').first();
    const id = Number(post.attr('id'));
    const title = clean(link.text());
    if (!Number.isSafeInteger(id) || id < 1 || !title) return;
    const url = webUrl(link.attr('href'));
    const meta = post.next().find('.subline');
    const comments = clean(meta.find('a').last().text()).match(/^(\d+)\s+comments?$/);
    const rank = Number.parseInt(post.find('.rank').text(), 10);
    stories.push({
      id, title, rank: Number.isFinite(rank) ? rank : stories.length + 1,
      url: url?.href ?? itemUrl(id), site: url?.hostname ?? 'news.ycombinator.com',
      discussionUrl: itemUrl(id), comments: Number(comments?.[1] ?? 0),
    });
  });

  if (!stories.length) throw new Error('The Hacker News archive returned an unrecognized page');
  return stories.slice(0, limit);
}

export async function loadIssue(date, { latest = utcDate(), loadDay } = {}) {
  const requestedDate = date ?? latest;
  if (!isDate(requestedDate) || requestedDate > latest) throw new Error('Invalid Hacker News issue date');

  let displayedDate = requestedDate;
  let stories = await loadDay(displayedDate, issueStoryLimit(displayedDate, latest));
  if (!stories.length && requestedDate === latest) {
    displayedDate = moveDate(requestedDate, -1);
    stories = await loadDay(displayedDate, issueStoryLimit(displayedDate, latest));
  }

  return { latest, requestedDate, date: displayedDate, source: archiveUrl(displayedDate), stories };
}

export async function fetchArchive(date, limit) {
  const response = await fetch(archiveUrl(date), {
    signal: AbortSignal.timeout(12_000), redirect: 'error',
    headers: { Accept: 'text/html, text/plain;q=0.9', 'User-Agent': 'HN-Reader/0.2' },
  });
  if (!response.ok || !/^text\/(?:html|plain)(?:;|$)/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel();
    throw new Error(`Unexpected Hacker News response (${response.status})`);
  }
  return parseArchive(await response.text(), limit);
}
