import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';

export async function buildReader({ conditions } = {}) {
  const [html, css, icon, app] = await Promise.all([
    readFile(new URL('../src/ui/index.html', import.meta.url), 'utf8'),
    readFile(new URL('../src/ui/reader.css', import.meta.url), 'utf8'),
    readFile(new URL('../plugin/assets/hn.svg', import.meta.url), 'utf8'),
    build({ entryPoints: ['src/ui/reader.mjs'], bundle: true, minify: true, format: 'iife', platform: 'browser', write: false, conditions }),
  ]);

  return html
    .replace('<!-- reader styles -->', () => `<style>${css}</style>`)
    .replace('<!-- reader icon -->', () => icon.trim())
    .replace('<!-- reader script -->', () => `<script>${app.outputFiles[0].text.replace(/<\/script/gi, '<\\/script')}</script>`);
}
