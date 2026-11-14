import { App } from '@modelcontextprotocol/ext-apps';

export function createApp(options) {
  return new App({ name: 'Hacker News Reader', version: '0.2.17' }, {}, options);
}
