// What @tasalio/browser costs a page: `pnpm --filter @tasalio/browser build && node scripts/bench-browser.mjs`.
// Headless Chromium at 4x CPU throttling loads the script-tag build; ingest is a stub transport that answers 202 at once.
// With `--base <file>` (see bench-lib.mjs) it gates a pull request against its base branch.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { report, root } from './bench-lib.mjs';

const sdk = readFileSync(join(root, 'packages/browser/dist/tasalio.min.js'), 'utf8');
const browser = await chromium.launch();
const page = await browser.newPage();
await page.setContent('<!doctype html><title>bench</title><button id="b">buy</button><input id="i"><div style="height:8000px"></div>');
const cdp = await page.context().newCDPSession(page);
await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });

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
  const transport = async (_url, init) => (requests++, (sent += init.body?.length ?? init.body?.byteLength ?? 0), new Response('{}', { status: 202 }));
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
  return { init, trackP95: calls[94], track: (calls.reduce((a, b) => a + b, 0) / calls.length) * 1000, error, console: consoleAfter - consoleBefore, send, queue, requests, interaction: Math.max(0, interaction - interactionBefore) };
}, sdk);
await browser.close();

report([
  ['init, at 4x throttling', 'init_ms', out.init, 'ms', 'timing', 5],
  ['track(), p95 at 4x throttling', 'track_p95_ms', out.trackP95, 'ms', 'timing', 0.2],
  ['track(), mean', 'track_us', out.track, 'µs', 'timing', 10],
  ['captureException(), mean', 'error_us', out.error, 'µs', 'timing', 100],
  ['added to an interaction, p95 (click, key, input, scroll)', 'interaction_ms', out.interaction, 'ms', 'timing', 2],
  ['console.log with a 2,000-item object, added', 'console_us', Math.max(0, out.console), 'µs', 'timing'],
  ['send path (serialise, gzip, send), per record', 'send_us', out.send, 'µs', 'timing', 5],
  ['queue at 1,000 records of 1 KiB', 'queue_bytes', out.queue, 'B', 'counter', 2 * 1024 * 1024],
  ['requests for 1,000 events', 'requests', out.requests, '', 'counter'],
]);
