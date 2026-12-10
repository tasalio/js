// What @tasalio/node costs a server: `pnpm --filter @tasalio/node build && node --expose-gc scripts/bench-node.mjs`.
// Each measurement runs in a fresh process; ingest is an in-process stub that answers 202 at once.
// With `--base <file>` (see bench-lib.mjs) it gates a pull request against its base branch.
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { report, root } from './bench-lib.mjs';

const mode = process.argv[2]?.startsWith('--') ? undefined : process.argv[2];
const sdk = () => import(pathToFileURL(join(root, 'packages/node/dist/index.js')).href);
const ok = async () => new Response('{}', { status: 202 });
const options = { key: 'tsl_sk_bench', host: 'https://ingest.bench', processHandlers: false, contextLines: 0 };
const gc = () => (globalThis.gc?.(), globalThis.gc?.());

// The load comes over a raw socket: through node:http the SDK would also trace the bench's own outgoing request.
async function latency(withSdk) {
  if (withSdk) (await sdk()).init({ ...options, transport: ok });
  const server = http.createServer((_req, res) => res.end('ok')).listen(0);
  await new Promise((r) => server.once('listening', r));
  const socket = net.connect(server.address().port, '127.0.0.1');
  await new Promise((r) => socket.once('connect', r));
  let answered;
  socket.on('data', (d) => d.includes('ok') && answered());
  const get = () => new Promise((r) => ((answered = r), socket.write('GET /orders/1 HTTP/1.1\r\nHost: bench\r\nUser-Agent: bench\r\n\r\n')));
  for (let i = 0; i < 2000; i++) await get();
  const times = [];
  for (let i = 0; i < 20000; i++) {
    const t = process.hrtime.bigint();
    await get();
    times.push(Number(process.hrtime.bigint() - t) / 1000);
  }
  times.sort((a, b) => a - b);
  socket.destroy();
  server.close();
  return { p50: times[times.length >> 1], p99: times[Math.floor(times.length * 0.99)] };
}

async function queue() {
  const { init, track } = await sdk();
  gc();
  const before = process.memoryUsage().heapUsed;
  init({ ...options, transport: () => new Promise(() => {}), flushAt: 1e9 });
  for (let i = 0; i < 1000; i++) track('checkout', { cart: 'x'.repeat(900), i }, { userId: `u${i}` });
  gc();
  const full = process.memoryUsage().heapUsed - before;
  for (let i = 0; i < 40; i++) track('upload', { blob: 'x'.repeat(1_000_000) }, { userId: 'u' });
  gc();
  return { atCountCap: full, atByteCap: process.memoryUsage().heapUsed - before };
}

async function send() {
  const { init, track, flush } = await sdk();
  let requests = 0;
  init({ ...options, transport: async () => (requests++, new Response('{}', { status: 202 })), flushAt: 1e9 });
  for (let i = 0; i < 1000; i++) track('checkout', { i }, { userId: `u${i}` });
  await flush();
  const per1000 = requests;
  // Sending alone: what `track` costs has its own row.
  let cpu = 0;
  for (let n = 0; n < 100; n++) {
    for (let i = 0; i < 100; i++) track('checkout', { cart: 'x'.repeat(900), i }, { userId: `u${i}` });
    const start = process.cpuUsage();
    await flush();
    const used = process.cpuUsage(start);
    cpu += used.user + used.system;
  }
  return { perRecordUs: cpu / 10_000, per1000 };
}

async function calls() {
  const { init, track, captureException } = await sdk();
  init({ ...options, transport: () => new Promise(() => {}), flushAt: 1e9, maxErrorsPerMinute: 1e9 });
  const per = (n, fn) => {
    for (let i = 0; i < n; i++) fn(i);
    gc();
    const heap = process.memoryUsage().heapUsed;
    const t = process.hrtime.bigint();
    for (let i = 0; i < n; i++) fn(i);
    return { us: Number(process.hrtime.bigint() - t) / 1000 / n, bytes: Math.max(0, process.memoryUsage().heapUsed - heap) / n };
  };
  const t = per(4000, (i) => track('bench', { i, plan: 'pro', path: '/a/b' }, { userId: 'u1' }));
  const same = new Error('bench');
  return { track: t.us, trackBytes: t.bytes, error: per(500, (i) => captureException(new Error(`bench ${i}`))).us, deduplicated: per(2000, () => captureException(same)).us };
}

if (mode) {
  const out = await { bare: () => latency(false), sdk: () => latency(true), queue, send, calls }[mode]();
  process.stdout.write(JSON.stringify(out));
  process.exit(0);
}

const run = (m) => JSON.parse(spawnSync(process.execPath, ['--expose-gc', import.meta.filename, m, '--root', root], { encoding: 'utf8' }).stdout);
const bare = run('bare');
const withSdk = run('sdk');
const q = run('queue');
const s = run('send');
const c = run('calls');
console.log(`Node ${process.version}, ${process.platform}/${process.arch}`);
report([
  ['track()', 'track_us', c.track, 'µs', 'timing', 10],
  ['track(), retained on the heap per call', 'track_bytes', c.trackBytes, 'B', 'heap', 4096],
  ['captureException(), the first of its kind', 'error_us', c.error, 'µs', 'timing', 100],
  ['captureException(), deduplicated', 'error_dedup_us', c.deduplicated, 'µs', 'timing', 5],
  ['middleware per request, p50', 'request_p50_us', Math.max(0, withSdk.p50 - bare.p50), 'µs', 'timing', 20],
  ['middleware per request, p99', 'request_p99_us', Math.max(0, withSdk.p99 - bare.p99), 'µs', 'timing', 100],
  ['send path CPU (serialise, gzip, send), per record', 'send_us', s.perRecordUs, 'µs', 'timing', 5],
  ['queue at 1,000 records of 1 KiB', 'queue_bytes', q.atCountCap, 'B', 'counter', 2 * 1024 * 1024],
  ['queue at the 16 MiB byte cap', 'queue_cap_bytes', q.atByteCap, 'B', 'counter'],
  ['requests for 1,000 events', 'requests', s.per1000, '', 'counter'],
]);
