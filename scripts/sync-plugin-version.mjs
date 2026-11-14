import { readFile, writeFile } from 'node:fs/promises';
import packageInfo from '../package.json' with { type: 'json' };

const manifestPath = new URL('../plugin/.codex-plugin/plugin.json', import.meta.url);
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
if (manifest.version !== packageInfo.version) {
  manifest.version = packageInfo.version;
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}
