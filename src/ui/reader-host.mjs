import { App } from '@modelcontextprotocol/ext-apps';
import packageInfo from '../../package.json' with { type: 'json' };

export function createApp(options) {
  return new App({ name: 'Hacker News Reader', version: packageInfo.version }, {}, options);
}
