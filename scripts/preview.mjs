import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';

const host = '127.0.0.1';
const port = 5173;
const url = `http://${host}:${port}/`;
const [preview, reader] = await Promise.all([
  readFile(new URL('./preview.html', import.meta.url)),
  readFile(new URL('../plugin/dist/reader.html', import.meta.url)),
]);
const pages = new Map([
  ['/', preview],
  ['/reader.html', reader],
]);

const server = createServer((request, response) => {
  const page = pages.get(request.url.split('?', 1)[0]);
  if (!page) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(page);
});

server.on('error', (error) => {
  console.error(`Could not start the reader preview at ${url} (${error.message}).`);
  process.exitCode = 1;
});

server.listen(port, host, () => {
  console.log(`Hacker News Reader preview: ${url}`);
  const opener = {
    darwin: ['open'],
    linux: ['xdg-open'],
    win32: ['rundll32', 'url.dll,FileProtocolHandler'],
  }[process.platform];
  if (!process.stdout.isTTY || !opener) return;

  const [command, ...args] = opener;
  const browser = spawn(command, [...args, url], { stdio: 'ignore' });
  const printFallback = () => console.log(`Open ${url} in your browser.`);
  browser.on('error', printFallback);
  browser.on('exit', (code) => {
    if (code !== 0) printFallback();
  });
  browser.unref();
});
