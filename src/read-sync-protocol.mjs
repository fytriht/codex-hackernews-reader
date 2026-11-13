export const readSyncPath = '/v1/read-state/sync';
export const maxQueryIds = 100;
export const maxChanges = 100;

export function normalizeEmail(value) {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email) ? email : null;
}

export function isStoryId(value) {
  return Number.isSafeInteger(value) && value > 0;
}
