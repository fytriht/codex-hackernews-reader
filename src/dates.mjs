const dayMs = 86_400_000;
const minuteMs = 60_000;
const hourMs = 60 * minuteMs;
const relativeTime = new Intl.RelativeTimeFormat('en-US');
const summaryDate = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'Asia/Shanghai' });
const summaryTime = new Intl.DateTimeFormat('en-US', { timeStyle: 'short', hourCycle: 'h23', timeZone: 'Asia/Shanghai' });

export function formatSummaryTime(startedAt, now = Date.now()) {
  const elapsed = Math.max(0, now - startedAt);
  if (elapsed >= 12 * hourMs) {
    return { label: `on ${summaryDate.format(startedAt)} at ${summaryTime.format(startedAt)}`, nextUpdateIn: null };
  }
  const inMinutes = elapsed < hourMs;
  const unitMs = inMinutes ? minuteMs : hourMs;
  const count = Math.floor(elapsed / unitMs);
  const label = count === 0 ? 'just now' : relativeTime.format(-count, inMinutes ? 'minute' : 'hour');
  return { label, nextUpdateIn: startedAt + (count + 1) * unitMs - now };
}

export function utcDate(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

export function moveDate(date, days) {
  return utcDate(new Date(Date.parse(date) + days * dayMs));
}

export function isDate(date) {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date)) && moveDate(date, 0) === date;
}

export function recentDates(today) {
  return Array.from({ length: 8 }, (_, days) => moveDate(today, -days));
}

export function displayDate(date) {
  return date.slice(5).replace('-', '/');
}

export function displayRange(date) {
  return `${displayDate(date)} 08:00 – ${displayDate(moveDate(date, 1))} 08:00 (UTC+8)`;
}
