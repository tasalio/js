// Helpers for the e2e apps: start processes, read what the mock ingest received, assert.
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';

export { assert };
export const INGEST = process.env.INGEST ?? 'http://localhost:4399';
/** A person's browser: a server sends no span for a headless one (spec section 10). */
export const VISITOR = { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36' };

/** A port nothing listens on: other test runs may share this machine. */
export const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

const children = [];
process.on('exit', () => children.forEach((c) => c.kill('SIGKILL')));

/** Starts a command and resolves once its output matches `ready`. */
export function start(cmd, args, { cwd, env = {}, ready = /listening|ready|started|Local:/i, timeout = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env: { ...process.env, NO_COLOR: '1', ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    children.push(child);
    let out = '';
    const timer = setTimeout(() => reject(new Error(`${cmd} ${args.join(' ')} did not start:\n${out.slice(-3000)}`)), timeout);
    const on = (d) => {
      out += d;
      if (ready.test(out)) {
        clearTimeout(timer);
        resolve(child);
      }
    };
    child.stdout.on('data', on);
    child.stderr.on('data', on);
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (!ready.test(out)) reject(new Error(`${cmd} exited ${code}:\n${out.slice(-3000)}`));
    });
    child.output = () => out;
  });
}

export const stop = (child) => {
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    child.kill('SIGTERM');
  }
};

export const run = (cmd, args, opts) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: 'inherit', ...opts, env: { ...process.env, ...opts?.env } });
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} ${args.join(' ')} exited ${code}`))));
  });

export const requests = async () => (await fetch(`${INGEST}/__requests`)).json();
export const reset = () => fetch(`${INGEST}/__reset`, { method: 'POST' });

/** The records of every request to `path`: events, identify entries, errors, log records or spans. */
export async function items(path) {
  const all = (await requests()).filter((r) => r.path === path);
  return all.flatMap((r) => {
    const b = r.body;
    if (path === '/v1/batch') return [...(b.batch ?? []), ...(b.identify ?? [])];
    if (path === '/v1/errors') return b.errors ?? [];
    if (path === '/v1/logs') return b.resourceLogs.flatMap((x) => x.scopeLogs.flatMap((s) => s.logRecords.map((l) => ({ ...l, attrs: flat(l.attributes), resource: flat(x.resource.attributes) }))));
    if (path === '/v1/traces') return b.resourceSpans.flatMap((x) => x.scopeSpans.flatMap((s) => s.spans.map((l) => ({ ...l, attrs: flat(l.attributes), resource: flat(x.resource.attributes) }))));
    if (path === '/v1/replay') return [JSON.parse(String(b).split('\n')[0])];
    return [r];
  });
}
const flat = (a = []) => Object.fromEntries(a.map(({ key, value }) => [key, Object.values(value)[0]]));

/** Polls until `fn` returns something truthy. */
export async function until(fn, what, ms = 15_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\nreceived: ${JSON.stringify((await requests()).map((r) => [r.path, r.body]), null, 0).slice(0, 4000)}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

export const find = (path, pred, what) => until(async () => (await items(path)).find(pred), what);
