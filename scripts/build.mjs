import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';

const dist = new URL('../plugin/dist/', import.meta.url);
await mkdir(dist, { recursive: true });

const [html, css, icon, app] = await Promise.all([
  readFile(new URL('../src/ui/index.html', import.meta.url), 'utf8'),
  readFile(new URL('../src/ui/reader.css', import.meta.url), 'utf8'),
  readFile(new URL('../plugin/assets/hn.svg', import.meta.url), 'utf8'),
  build({ entryPoints: ['src/ui/reader.mjs'], bundle: true, minify: true, format: 'iife', platform: 'browser', write: false }),
]);

await writeFile(new URL('reader.html', dist), html
  .replace('<!-- reader styles -->', () => `<style>${css}</style>`)
  .replace('<!-- reader icon -->', () => icon.trim())
  .replace('<!-- reader script -->', () => `<script>${app.outputFiles[0].text.replace(/<\/script/gi, '<\\/script')}</script>`));

await build({
  entryPoints: ['src/server.mjs'],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node22',
  outfile: 'plugin/dist/server.cjs',
});
