import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rejectionMode } from '../src/index';

// Scripts run in their own Node process against the built package, as an app would.
const pkg = join(import.meta.dirname, '..');
const dir = mkdtempSync(join(tmpdir(), 'tsl-process-'));
let ingest: http.Server;
let host = '';
const got: string[] = [];

beforeAll(async () => {
  ingest = http.createServer((req, res) => {
    req.resume().on('end', () => {
      got.push(req.url ?? '');
      if (req.url?.startsWith('/slow')) return;
      res.writeHead(req.url?.startsWith('/busy') ? 503 : 202).end('{}');
    });
  });
  await new Promise<void>((r) => ingest.listen(0, '127.0.0.1', r));
  host = `http://127.0.0.1:${(ingest.address() as AddressInfo).port}`;
});
afterAll(() => {
  ingest.closeAllConnections();
  ingest.close();
});

let n = 0;
function run(body: string, o: { sdk?: boolean; args?: string[]; env?: Record<string, string>; host?: string; options?: string; conditions?: string } = {}) {
  const file = join(dir, `s${n++}.mjs`);
  const init = o.sdk === false ? '' : `sdk.init({ key: 'tsl_sk_test', host: ${JSON.stringify(o.host ?? host)}, contextLines: 0, ${o.options ?? ''} });`;
  writeFileSync(file, `import * as sdk from '@tasalio/node';\n${init}\n${body}\n`);
  const args = [...(o.conditions ? [`--conditions=${o.conditions}`] : []), ...(o.args ?? []), file];
  return new Promise<{ code: number | null; out: string; ms: number }>((resolve) => {
    const started = Date.now();
    let out = '';
    const child = spawn(process.execPath, args, { cwd: dir, env: { ...process.env, NODE_OPTIONS: '', ...o.env } });
    child.stdout.on('data', (b) => (out += b));
    child.stderr.on('data', (b) => (out += b));
    child.on('exit', (code) => resolve({ code, out, ms: Date.now() - started }));
  });
}

// Scripts find the package as an app's node_modules would hold it.
beforeAll(() => {
  mkdirSync(join(dir, 'node_modules/@tasalio'), { recursive: true });
  symlinkSync(pkg, join(dir, 'node_modules/@tasalio/node'), 'junction');
  symlinkSync(join(pkg, 'node_modules/hono'), join(dir, 'node_modules/hono'), 'junction');
});

describe('unhandled rejections', () => {
  it('reads the mode from the flag, then NODE_OPTIONS', () => {
    expect(rejectionMode([], '')).toBe('throw');
    expect(rejectionMode(['--unhandled-rejections=warn'], '')).toBe('warn');
    expect(rejectionMode([], '--max-old-space-size=100 --unhandled-rejections=none')).toBe('none');
  });

  const modes = ['', 'throw', 'strict', 'warn', 'none', 'warn-with-error-code'];
  for (const mode of modes)
    for (const listener of [false, true])
      it(`${mode || 'default'} mode${listener ? ', with an app listener' : ''}: the process ends as plain Node's does`, async () => {
        const body = `${listener ? "process.on('unhandledRejection', () => console.log('app listener'));" : ''}
Promise.reject(new Error('boom'));
setTimeout(() => console.log('still alive'), 1500);`;
        const args = mode ? [`--unhandled-rejections=${mode}`] : [];
        const [plain, ours] = await Promise.all([run(body, { sdk: false, args }), run(body, { args })]);
        expect(ours.code).toBe(plain.code);
        for (const line of ['still alive', 'app listener', ...(mode.startsWith('warn') ? ['UnhandledPromiseRejectionWarning'] : [])]) expect(ours.out.includes(line), line).toBe(plain.out.includes(line));
      });

  it('with node:domain loaded, an uncaught exception still ends the process, as it would without us', async () => {
    const body = `import 'node:domain';
setTimeout(() => { throw new Error('boom'); }, 10);
setTimeout(() => console.log('still alive'), 1500);`;
    const [plain, ours] = await Promise.all([run(body, { sdk: false }), run(body)]);
    expect([ours.code, ours.out.includes('still alive')]).toEqual([plain.code, false]);
  });

  it('an app uncaughtException listener keeps the process alive, as it would without us', async () => {
    const body = `process.on('uncaughtException', (e) => console.log('app saw', e.message));
Promise.reject(new Error('boom'));
setTimeout(() => console.log('still alive'), 1500);`;
    const [plain, ours] = await Promise.all([run(body, { sdk: false }), run(body)]);
    expect([ours.code, ours.out.includes('app saw boom'), ours.out.includes('still alive')]).toEqual([plain.code, true, true]);
  });

  it('a crash is reported before the process dies', async () => {
    got.length = 0;
    const r = await run(`setTimeout(() => { throw new Error('crash') }, 10);`);
    expect(r.code).toBe(1);
    expect(got).toContain('/v1/errors');
  });
});

it('a worker thread crash still reaches the parent as an error, with the same exit code', async () => {
  const worker = (sdk: boolean) => {
    const file = join(dir, `w${sdk}.mjs`);
    writeFileSync(file, `import * as sdk from '@tasalio/node';\n${sdk ? `sdk.init({ key: 'tsl_sk_test', host: '${host}' });` : ''}\nthrow new Error('in worker');\n`);
    return `import { Worker } from 'node:worker_threads';
const w = new Worker(${JSON.stringify(file)});
w.on('error', (e) => console.log('parent saw', e.message));
w.on('exit', (code) => console.log('worker exit', code));`;
  };
  const [plain, ours] = await Promise.all([run(worker(false), { sdk: false }), run(worker(true), { sdk: false })]);
  expect(plain.out).toContain('parent saw in worker');
  expect(ours.out).toContain('parent saw in worker');
  expect(ours.out.match(/worker exit \d+/)?.[0]).toBe(plain.out.match(/worker exit \d+/)?.[0]);
});

// Windows has no POSIX signals: process.kill ends the process outright and SIGINT comes only from a console Ctrl+C, so no handler sees a signal sent from outside.
describe.skipIf(process.platform === 'win32')('signals (spec section 16.3)', () => {
  const body = (extra = '') => `${extra}\nsdk.track('queued', {}, { userId: 'u1' });\nprocess.kill(process.pid, 'SIGINT');\nsetTimeout(() => console.log('still alive'), 1500);`;

  it('SIGINT flushes the queue, then ends the process as it would have without us', async () => {
    got.length = 0;
    const [plain, ours] = await Promise.all([run(body(), { sdk: false }), run(body())]);
    expect([ours.code, ours.out.includes('still alive')]).toEqual([plain.code, false]);
    expect(got).toContain('/v1/batch');
  });

  it('with a listener of the app\'s own the queue is flushed and the app decides', async () => {
    got.length = 0;
    const r = await run(body(`process.on('SIGINT', () => console.log('app handles it'));`));
    expect([r.code, r.out.includes('app handles it'), r.out.includes('still alive')]).toEqual([0, true, true]);
    expect(got).toContain('/v1/batch');
  });

  it('handleSignals: false installs nothing: the signal ends the process with the queue unsent', async () => {
    got.length = 0;
    const r = await run(body(), { options: 'handleSignals: false' });
    expect(r.out).not.toContain('still alive');
    expect(got).not.toContain('/v1/batch');
  });
});

describe('an awaited close() at the end of an ESM script', () => {
  for (const [name, at] of [
    ['refused', 'http://127.0.0.1:9'],
    ['answering 503', '/busy'],
    ['never answering', '/slow'],
  ])
    it(`exits 0 within the shutdown budget when ingest is ${name}`, async () => {
      const r = await run(`sdk.captureException(new Error('x')); sdk.logger.info('l'); console.log('closed', await sdk.close()); console.log('done');`, {
        host: at.startsWith('/') ? host + at : at,
        options: 'shutdownTimeoutMs: 1500',
      });
      expect(r.code).toBe(0);
      expect(r.out).toContain('closed false');
      expect(r.out).toContain('done');
      expect(r.ms).toBeLessThan(5000);
    });
});

it('records unsent at exit wait in a file of their own process, and the next start sends and removes it', async () => {
  const file = join(dir, 'spool', 'queue');
  const first = await run(`sdk.track('a', {}, { userId: 'u1' }); process.exit(0);`, { host: 'http://127.0.0.1:9', options: `spool: ${JSON.stringify(file)}` });
  expect(first.code).toBe(0);
  const left = readdirSync(join(dir, 'spool'));
  expect(left).toEqual([expect.stringMatching(/^queue\.\d+$/)]);
  got.length = 0;
  const second = await run(`await sdk.flush();`, { options: `spool: ${JSON.stringify(file)}` });
  expect(second.code).toBe(0);
  expect(got).toContain('/v1/batch');
  expect(readdirSync(join(dir, 'spool'))).toEqual([]);
});

it('on Workers the package resolves to the edge build, and the Hono middleware starts it from the env binding, reading config and flushing through waitUntil', async () => {
  got.length = 0;
  const r = await run(
    `import { Hono } from 'hono';
import { tasalio } from '@tasalio/node/hono';
const later = [];
const app = new Hono().use(tasalio()).get('/boom/:id', () => { throw new Error('edge boom') });
app.onError((e, c) => c.text('failed', 500));
const res = await app.fetch(new Request('https://w.example/boom/1'), { TASALIO_KEY: 'tsl_sk_test', TASALIO_HOST: '${host}' }, { waitUntil: (p) => later.push(p), passThroughOnException() {} });
await res.text();
await Promise.all(later);
console.log(res.status, later.length, typeof sdk.wrapHandler, sdk.getClient()?.lib);`,
    { sdk: false, conditions: 'workerd' },
  );
  expect(r.out.trim()).toBe('500 2 undefined tasalio-node');
  expect(got).toEqual(expect.arrayContaining(['/v1/errors', '/v1/traces']));
}, 20_000);
