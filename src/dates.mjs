const dayMs = 86_400_000;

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
