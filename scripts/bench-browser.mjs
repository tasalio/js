// What @tasalio/browser costs a page: `pnpm --filter @tasalio/browser build && node scripts/bench-browser.mjs`.
// Headless Chromium at 4x CPU throttling loads the script-tag build; ingest is a stub transport that answers 202 at once.
// With `--base <file>` (see bench-lib.mjs) it gates a pull request against its base branch.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { report, root } from './bench-lib.mjs';

const sdk = readFileSync(join(root, 'packages/browser/dist/tasalio.min.js'), 'utf8');
const browser = await chromium.launch();
// A real origin: a blank document has no cookies or storage, and every refusal there is an exception the SDK pays for.
// Cross-origin isolated, so the page's clock ticks in 5 µs, not 100.
const open = async () => {
  const page = await browser.newPage();
  await page.route('https://bench.test/', (r) =>
    r.fulfill({ contentType: 'text/html', headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' }, body: '<!doctype html><title>bench</title><button id="b">buy</button><input id="i"><div style="height:8000px"></div>' }),
  );
  await page.goto('https://bench.test/');
  await (await page.context().newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: 4 });
  return page;
};
// `init` runs once a page, cold: the median of five fresh pages.
const inits = [];
for (let i = 0; i < 4; i++) {
  const fresh = await open();
  inits.push(
    await fresh.evaluate((code) => {
      new Function(code)();
      const t = performance.now();
      window.Tasalio.init({ key: 'tsl_pk_bench', host: 'https://ingest.bench', transport: () => new Promise(() => {}), filterBots: false });
      return performance.now() - t;
    }, sdk),
  );
  await fresh.close();
}
const page = await open();

const out = await page.evaluate(async (code) => {
  const big = { list: Array.from({ length: 2000 }, (_, i) => ({ i, name: `item ${i}`, tags: ['a', 'b'] })) };
  const quiet = console.log;
  console.log = function () {};
  const per = (n, fn) => {
    const t = performance.now();
    for (let i = 0; i < n; i++) fn(i);
    return ((performance.now() - t) / n) * 1000;
  };
  const frame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
  // The INP harness: what the listeners on one interaction cost before the browser may paint. What they put off until
  // after the paint runs between interactions, outside the measurement.
  const button = document.getElementById('b');
  const input = document.getElementById('i');
  const interactions = async () => {
    const times = [];
    for (let i = 0; i < 60; i++) {
      const t = performance.now();
      button.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true, detail: 1, clientX: i * 40, clientY: 5 }));
      input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'a' }));
      input.dispatchEvent(new Event('input', { bubbles: true }));
      window.dispatchEvent(new Event('scroll'));
      times.push(performance.now() - t);
      button.textContent = `buy ${i}`;
      await frame();
    }
    return times.sort((a, b) => a - b)[Math.floor(times.length * 0.95)];
  };
  const consoleBefore = per(500, () => console.log('state', big));
  const interactionBefore = await interactions();
  new Function(code)();
  const T = window.Tasalio;
  let t = performance.now();
  let sent = 0;
  let requests = 0;
  // The answer comes in a later task, as a network's does: building it is not the SDK's cost.
  const transport = (_url, init) => (requests++, (sent += init.body?.length ?? init.body?.byteLength ?? 0), new Promise((r) => setTimeout(() => r(new Response('{}', { status: 202 })), 0)));
  const c = T.init({ key: 'tsl_pk_bench', host: 'https://ingest.bench', transport, filterBots: false, flushIntervalMs: 3_600_000, flushAt: 10_000 });
  const init = performance.now() - t;
  await c.ready;
  await frame();
  const interaction = await interactions();
  // The client allows bursts of 100 events and 100 errors, so each is timed over 100 calls.
  const calls = [];
  for (let i = 0; i < 100; i++) {
    t = performance.now();
    T.track('bench', { i, plan: 'pro', path: '/a/b' });
    calls.push(performance.now() - t);
  }
  calls.sort((a, b) => a - b);
  const error = per(100, (i) => T.captureException(new Error(`bench ${i}`)));
  const consoleAfter = per(500, () => console.log('state', big));
  console.log = quiet;
  t = performance.now();
  const records = c.d.size;
  await T.flush();
  const send = ((performance.now() - t) / records) * 1000;
  const d = c.d;
  requests = 0;
  for (let i = 0; i < 1000; i++) d.push('event', JSON.stringify({ name: 'pad', p: 'x'.repeat(1000) }));
  const queue = d.bytes;
  await T.flush();
  return { init, trackMedian: calls[49], trackP95: calls[94], track: (calls.reduce((a, b) => a + b, 0) / calls.length) * 1000, error, console: consoleAfter - consoleBefore, send, queue, requests, interaction: Math.max(0, interaction - interactionBefore) };
}, sdk);
await browser.close();

report([
  ['init, at 4x throttling, median of 5 pages', 'init_ms', [...inits, out.init].sort((a, b) => a - b)[2], 'ms', 'timing', 10],
  ['track(), median at 4x throttling', 'track_median_ms', out.trackMedian, 'ms', 'timing', 0.2],
  ['track(), p95 at 4x throttling', 'track_p95_ms', out.trackP95, 'ms', 'timing', 0.6],
  ['track(), mean at 4x throttling', 'track_us', out.track, 'µs', 'timing'],
  ['captureException(), mean at 4x throttling', 'error_us', out.error, 'µs', 'timing'],
  ['added to an interaction, p95 (click, key, input, scroll)', 'interaction_ms', out.interaction, 'ms', 'timing', 2],
  ['console.log with a 2,000-item object, added', 'console_us', Math.max(0, out.console), 'µs', 'timing'],
  ['send path at 4x throttling (serialise, gzip, send), per record', 'send_us', out.send, 'µs', 'timing'],
  ['queue at 1,000 records of 1 KiB', 'queue_bytes', out.queue, 'B', 'counter', 2 * 1024 * 1024],
  ['requests for 1,000 events', 'requests', out.requests, '', 'counter'],
]);
