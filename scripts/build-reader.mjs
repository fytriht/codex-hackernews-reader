import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';

export async function buildApp(name, { conditions } = {}) {
  const reader = name === 'reader';
  const [html, css, icon, app] = await Promise.all([
    readFile(new URL(reader ? '../src/ui/index.html' : `../src/ui/${name}.html`, import.meta.url), 'utf8'),
    readFile(new URL(`../src/ui/${name}.css`, import.meta.url), 'utf8'),
    reader ? readFile(new URL('../plugin/assets/hn.svg', import.meta.url), 'utf8') : '',
    build({ entryPoints: [`src/ui/${name}.mjs`], bundle: true, minify: true, format: 'iife', platform: 'browser', write: false, conditions }),
  ]);

  return html
    .replace('<!-- app styles -->', () => `<style>${css}</style>`)
    .replace('<!-- reader icon -->', () => icon.trim())
    .replace('<!-- app script -->', () => `<script>${app.outputFiles[0].text.replace(/<\/script/gi, '<\\/script')}</script>`);
}
