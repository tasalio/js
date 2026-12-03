// Overhead of @tasalio/browser, report-only: `pnpm --filter @tasalio/browser build && node scripts/bench-browser.mjs`.
// Headless Chromium loads the script-tag build; ingest is a stub transport that answers 202 at once.
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';

const sdk = readFileSync(new URL('../packages/browser/dist/tasalio.min.js', import.meta.url), 'utf8');
const browser = await chromium.launch();
const page = await browser.newPage();
await page.setContent('<!doctype html><title>bench</title>');

const out = await page.evaluate(async (code) => {
  const big = { list: Array.from({ length: 2000 }, (_, i) => ({ i, name: `item ${i}`, tags: ['a', 'b'] })) };
  const quiet = console.log;
  console.log = function () {};
  const per = (n, fn) => {
    const t = performance.now();
    for (let i = 0; i < n; i++) fn(i);
    return ((performance.now() - t) / n) * 1000;
  };
  const consoleBefore = per(500, () => console.log('state', big));
  new Function(code)();
  const T = window.Tasalio;
  let sent = 0;
  const transport = async (_url, init) => ((sent += init.body?.length ?? init.body?.byteLength ?? 0), new Response('{}', { status: 202 }));
  const c = T.init({ key: 'tsl_pk_bench', host: 'https://ingest.bench', transport, filterBots: false, flushIntervalMs: 3_600_000, flushAt: 10_000 });
  await c.ready;
  // The client allows bursts of 100 events and 100 errors, so each is timed over 100 calls.
  const track = per(100, (i) => T.track('bench', { i, plan: 'pro', path: '/a/b' }));
  const error = per(100, (i) => T.captureException(new Error(`bench ${i}`)));
  const consoleAfter = per(500, () => console.log('state', big));
  console.log = quiet;
  let t = performance.now();
  await T.flush();
  const send = ((performance.now() - t) / 200) * 1000;
  const d = c.d;
  for (let i = 0; i < 2000; i++) d.push('event', JSON.stringify({ name: 'pad', p: 'x'.repeat(1000) }));
  return { track, error, console: consoleAfter - consoleBefore, send, queue: d.bytes, records: d.size };
}, sdk);
await browser.close();

const us = (n) => `${n.toFixed(1)} µs`;
console.log(`track()                      ${us(out.track)} per call`);
console.log(`captureException()           ${us(out.error)} per call`);
console.log(`console.log with a 2,000-item object  +${us(out.console)} per call`);
console.log(`send path (serialise, gzip, send)   ${us(out.send)} per record`);
console.log(`queue at its cap             ${(out.queue / 1024).toFixed(0)} KB in ${out.records} records`);
