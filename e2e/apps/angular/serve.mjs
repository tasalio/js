import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';

const root = new URL('./dist/browser/', import.meta.url).pathname;
const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };
createServer(async (req, res) => {
  const path = req.url.split('?')[0];
  const file = extname(path) ? join(root, path) : join(root, 'index.html');
  const body = await readFile(file).catch(() => null);
  res.writeHead(body ? 200 : 404, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream' }).end(body);
}).listen(Number(process.env.PORT), () => console.log('listening'));
