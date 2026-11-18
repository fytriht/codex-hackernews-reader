import assert from 'node:assert/strict';
import test from 'node:test';
import { loadIssue, parseArchive } from '../src/hn.mjs';
import { displayRange, formatSummaryTime, recentDates, utcDate } from '../src/dates.mjs';

const latest = '2026-11-01';
const previous = '2026-10-31';
const stories = [{ id: 42 }];

test('a partial list for today is enough to display today', async () => {
  const issue = await loadIssue(undefined, { latest, loadDay: async (date) => {
    assert.equal(date, latest);
    return stories;
  } });
  assert.equal(issue.date, latest);
  assert.deepEqual(issue.stories, stories);
});

test('confirmed absence for today falls back by one calendar day', async () => {
  const visited = [];
  const issue = await loadIssue(undefined, { latest, loadDay: async (date, limit) => {
    visited.push([date, limit]);
    return date === previous ? stories : [];
  } });
  assert.deepEqual(visited, [[latest, 20], [previous, 10]]);
  assert.equal(issue.requestedDate, latest);
  assert.equal(issue.date, previous);
  assert.match(issue.source, /day=2026-10-31$/);
});

test('a failed request and a selected historical date do not trigger fallback', async () => {
  const visited = [];
  const error = new Error('network error');
  await assert.rejects(loadIssue(undefined, { latest, loadDay: async (date) => {
    visited.push(date);
    throw error;
  } }), error);
  const empty = await loadIssue(previous, { latest, loadDay: async (date) => {
    visited.push(date);
    return [];
  } });
  assert.deepEqual(visited, [latest, previous]);
  assert.equal(empty.date, previous);
});

test('the archive parser distinguishes confirmed absence from an unexpected page', () => {
  assert.deepEqual(parseArchive("We don't have that data yet."), []);
  assert.throws(() => parseArchive('<html><body>Request blocked</body></html>'), /unrecognized page/);
});

test('issues keep the HN order with 20 posts today and 10 on a past date', async () => {
  const rows = Array.from({ length: 21 }, (_, index) => `
    <tr class="athing" id="${101 + index}">
      <td><span class="rank">${index + 1}.</span></td>
      <td><span class="titleline"><a href="item?id=${101 + index}">Story ${index + 1}</a></span></td>
    </tr>
    <tr><td class="subline"><a href="item?id=${101 + index}">3 comments</a></td></tr>`);
  const html = `<table>${rows.join('')}</table>`;
  const loadDay = async (_date, limit) => parseArchive(html, limit);
  const today = await loadIssue(undefined, { latest, loadDay });
  const archive = await loadIssue(previous, { latest, loadDay });
  assert.deepEqual(today.stories.map(({ id }) => id), Array.from({ length: 20 }, (_, index) => 101 + index));
  assert.deepEqual(archive.stories, today.stories.slice(0, 10));
  assert.equal(today.stories[0].comments, 3);
});

test('the UTC archive day rolls over at 08:00 in UTC+8', () => {
  assert.equal(utcDate(new Date('2026-11-10T07:59:00+08:00')), '2026-11-09');
  assert.equal(utcDate(new Date('2026-11-10T08:00:00+08:00')), '2026-11-10');
  assert.deepEqual(recentDates('2026-11-02'), [
    '2026-11-02', '2026-11-01', '2026-10-31', '2026-10-30', '2026-10-29', '2026-10-28', '2026-10-27', '2026-10-26',
  ]);
  assert.equal(displayRange('2026-12-31'), '12/31 08:00 – 01/01 08:00 (UTC+8)');
});

test('summary time changes at elapsed minute and hour boundaries, then stays on the Shanghai start time', () => {
  const start = Date.parse('2026-11-17T16:22:40Z');
  const minute = 60_000;
  const hour = 60 * minute;
  for (const [elapsed, label, nextUpdateIn] of [
    [0, 'just now', minute],
    [minute - 1, 'just now', 1],
    [minute, '1 minute ago', minute],
    [hour - 1, '59 minutes ago', 1],
    [hour, '1 hour ago', hour],
    [3 * hour + minute, '3 hours ago', hour - minute],
    [12 * hour - 1, '11 hours ago', 1],
    [12 * hour, 'on Nov 18 at 00:22', null],
    [48 * hour, 'on Nov 18 at 00:22', null],
  ]) {
    assert.deepEqual(formatSummaryTime(start, start + elapsed), { label, nextUpdateIn });
  }
});
