export const readSyncPath = '/v1/read-state/sync';
export const maxQueryIds = 100;
export const maxChanges = 100;
export const accountKeyPrefix = 'chatgptAccountId:';

export function isChatgptAccountId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 255 && !/[^A-Za-z0-9_-]/u.test(value);
}

export function isStoryId(value) {
  return Number.isSafeInteger(value) && value > 0;
}
