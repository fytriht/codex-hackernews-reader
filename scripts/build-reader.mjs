import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';

export async function buildApp(name, { conditions } = {}) {
  const reader = name === 'reader';
  const [html, css, app] = await Promise.all([
    readFile(new URL(reader ? '../src/ui/index.html' : `../src/ui/${name}.html`, import.meta.url), 'utf8'),
    readFile(new URL(`../src/ui/${name}.css`, import.meta.url), 'utf8'),
    build({ entryPoints: [`src/ui/${name}.mjs`], bundle: true, minify: true, format: 'iife', platform: 'browser', write: false, conditions }),
  ]);

  return html
    .replace('<!-- app styles -->', () => `<style>${css}</style>`)
    .replace('<!-- app script -->', () => `<script>${app.outputFiles[0].text.replace(/<\/script/gi, '<\\/script')}</script>`);
}
