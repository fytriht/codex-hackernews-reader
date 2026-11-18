import { mkdir, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { buildApp } from './build-reader.mjs';

const dist = new URL('../plugin/dist/', import.meta.url);
await mkdir(dist, { recursive: true });

await Promise.all(['reader', 'prompt-editor', 'system-prompt-editor'].map(async (name) => {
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
