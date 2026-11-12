import { mkdir, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { buildReader } from './build-reader.mjs';

const dist = new URL('../plugin/dist/', import.meta.url);
await mkdir(dist, { recursive: true });

await writeFile(new URL('reader.html', dist), await buildReader());

await build({
  entryPoints: ['src/server.mjs'],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node22',
  outfile: 'plugin/dist/server.cjs',
});
