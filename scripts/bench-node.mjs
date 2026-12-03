// Overhead of @tasalio/node, report-only: `pnpm --filter @tasalio/node build && node --expose-gc scripts/bench-node.mjs`.
// Each measurement runs in a fresh process; ingest is an in-process stub that answers 202 at once.
import { spawnSync } from 'node:child_process';
import http from 'node:http';

const [mode] = process.argv.slice(2);
const sdk = () => import('../packages/node/dist/index.js');
const ok = async () => new Response('{}', { status: 202 });
const options = { key: 'tsl_sk_bench', host: 'https://ingest.bench', processHandlers: false, contextLines: 0 };
const gc = () => (globalThis.gc?.(), globalThis.gc?.());

async function latency(withSdk) {
  if (withSdk) (await sdk()).init({ ...options, transport: ok });
  const server = http.createServer((_req, res) => res.end('ok')).listen(0);
  await new Promise((r) => server.once('listening', r));
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const get = () => new Promise((r) => http.get({ port: server.address().port, agent }, (res) => res.resume().on('end', r)));
  for (let i = 0; i < 2000; i++) await get();
  const times = [];
  for (let i = 0; i < 20000; i++) {
    const t = process.hrtime.bigint();
    await get();
    times.push(Number(process.hrtime.bigint() - t) / 1000);
  }
  times.sort((a, b) => a - b);
  server.close();
  agent.destroy();
  return { p50: times[times.length >> 1], p99: times[Math.floor(times.length * 0.99)] };
}

async function queue() {
  const { init, track } = await sdk();
  gc();
  const before = process.memoryUsage().heapUsed;
  init({ ...options, transport: () => new Promise(() => {}), flushAt: 1e9 });
  for (let i = 0; i < 1500; i++) track('checkout', { cart: 'x'.repeat(900), i }, { userId: `u${i}` });
  gc();
  const full = process.memoryUsage().heapUsed - before;
  for (let i = 0; i < 40; i++) track('upload', { blob: 'x'.repeat(1_000_000) }, { userId: 'u' });
  gc();
  return { atCountCap: full, atByteCap: process.memoryUsage().heapUsed - before };
}

async function send() {
  const { init, track, flush } = await sdk();
  init({ ...options, transport: ok, flushAt: 1e9 });
  const start = process.cpuUsage();
  for (let n = 0; n < 100; n++) {
    for (let i = 0; i < 100; i++) track('checkout', { cart: 'x'.repeat(900), i }, { userId: `u${i}` });
    await flush();
  }
  const used = process.cpuUsage(start);
  return { perRecordUs: (used.user + used.system) / 10_000 };
}

if (mode) {
  const out = mode === 'bare' ? await latency(false) : mode === 'sdk' ? await latency(true) : mode === 'queue' ? await queue() : await send();
  process.stdout.write(JSON.stringify(out));
  process.exit(0);
}

const run = (m) => JSON.parse(spawnSync(process.execPath, ['--expose-gc', import.meta.filename, m], { encoding: 'utf8' }).stdout);
const bare = run('bare');
const withSdk = run('sdk');
const q = run('queue');
const s = run('send');
const us = (n) => `${n.toFixed(0)} µs`;
const mb = (n) => `${(n / 1024 / 1024).toFixed(1)} MB`;
console.log(`Node ${process.version}, ${process.platform}/${process.arch}`);
console.log(`request latency, p50: ${us(bare.p50)} without, ${us(withSdk.p50)} with (+${us(withSdk.p50 - bare.p50)})`);
console.log(`request latency, p99: ${us(bare.p99)} without, ${us(withSdk.p99)} with (+${us(withSdk.p99 - bare.p99)})`);
console.log(`queue at its cap: ${mb(q.atCountCap)} for 1,000 records of 1 KB, ${mb(q.atByteCap)} at the 16 MiB byte cap`);
console.log(`send path CPU: ${s.perRecordUs.toFixed(1)} µs per record (serialise, gzip, send)`);
