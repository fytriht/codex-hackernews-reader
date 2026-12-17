import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';

async function mathStyles() {
  const dist = new URL('.', import.meta.resolve('katex'));
  const css = await readFile(new URL('katex.min.css', dist), 'utf8');
  // The reader is a single HTML resource. Modern webviews only need WOFF2.
  const fonts = /url\((fonts\/[^)]+\.woff2)\)[^;}]+/g;
  const urls = new Map(await Promise.all([...css.matchAll(fonts)].map(async ([, path]) => {
    const data = await readFile(new URL(path, dist), 'base64');
    return [path, `url(data:font/woff2;base64,${data}) format("woff2")`];
  })));
  return css.replace(fonts, (_, path) => urls.get(path));
}

export async function buildApp(name, { conditions } = {}) {
  const reader = name === 'reader';
  const systemPrompt = name === 'system-prompt-editor';
  const asset = systemPrompt ? 'prompt-editor' : name;
  const [html, css, icon, app, math] = await Promise.all([
    readFile(new URL(reader ? '../src/ui/index.html' : `../src/ui/${asset}.html`, import.meta.url), 'utf8'),
    readFile(new URL(`../src/ui/${asset}.css`, import.meta.url), 'utf8'),
    reader ? readFile(new URL('../plugin/assets/hn.svg', import.meta.url), 'utf8') : '',
    build({ entryPoints: [`src/ui/${asset}.mjs`], bundle: true, minify: true, format: 'iife', platform: 'browser', write: false, conditions }),
    reader ? mathStyles() : '',
  ]);

  return (systemPrompt ? html.replace('data-prompt-kind="summary"', 'data-prompt-kind="system"') : html)
    .replace('<!-- app styles -->', () => `<style>${math}${css}</style>`)
    .replace('<!-- hn icon -->', () => icon.trim())
    .replace('<!-- app script -->', () => `<script>${app.outputFiles[0].text.replace(/<\/script/gi, '<\\/script')}</script>`);
}
