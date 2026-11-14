import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import packageInfo from '../package.json' with { type: 'json' };
import { buildApp } from './build-reader.mjs';

const dist = new URL('../plugin/dist/', import.meta.url);
await mkdir(dist, { recursive: true });

await Promise.all(['reader', 'prompt-editor'].map(async (name) => {
  await writeFile(new URL(`${name}.html`, dist), await buildApp(name));
}));

await build({
  entryPoints: ['src/server.mjs'],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node22',
  outfile: 'plugin/dist/server.cjs',
});

const manifestPath = new URL('../plugin/.codex-plugin/plugin.json', import.meta.url);
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
if (manifest.version !== packageInfo.version) {
  manifest.version = packageInfo.version;
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}
