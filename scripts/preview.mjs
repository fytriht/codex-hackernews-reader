import { createServer } from 'node:http';
import { buildReader } from './build-reader.mjs';

const host = '127.0.0.1';
const port = 5173;
const url = `http://${host}:${port}/`;
const page = (await buildReader({ conditions: ['reader-preview'] }))
  .replace('</title>', ' · UI preview</title>\n  <link rel="icon" href="data:,">');

const server = createServer((request, response) => {
  const path = request.url.split('?', 1)[0];
  if (path !== '/' && path !== '/reader.html') {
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
});
