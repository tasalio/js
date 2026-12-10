// TanStack Start: request and server function middleware, the client SDK, and the page's trace on the server error.
import { chromium } from 'playwright';
import { assert, find, freePort, INGEST, run, start, stop, VISITOR } from '../../lib.mjs';

const env = { INGEST, VITE_INGEST: INGEST, TASALIO_KEY: 'tsl_sk_e2e' };
await run('npx', ['vite', 'build', '--logLevel', 'warn'], { env });
const port = await freePort();
const server = await start('npx', ['vite', 'preview', '--port', String(port), '--strictPort'], { env, ready: /Local:/ });
const browser = await chromium.launch();
try {
  const page = await browser.newPage(VISITOR);
  await page.goto(`http://localhost:${port}/`);
  await page.click('#buy');
  await page.waitForSelector('#status:text("failed")');
  assert.equal((await fetch(`http://localhost:${port}/api/boom`)).status, 500);
  await page.waitForTimeout(6000);
  await page.close({ runBeforeUnload: true });

  const view = await find('/v1/batch', (e) => e.name === '$pageview', 'a $pageview');
  assert.equal(view.context?.$route ?? view.payload?.$route ?? '/', '/');
  await find('/v1/batch', (e) => e.name === 'bought' && e.device_id === view.device_id, 'the bought event');
  const started = await find('/v1/errors', (e) => e.exceptions[0].value === 'checkout started', 'the browser message');
  const fn = await find('/v1/errors', (e) => e.exceptions[0].value === 'server function failed', 'the server function error');
  assert.equal(fn.mechanism.type, 'framework');
  assert.equal(fn.trace_id, started.trace_id, 'the server function error joins the page trace');
  assert.equal(fn.device_id, view.device_id);
  await find('/v1/traces', (s) => s.traceId === started.trace_id && s.kind === 2, 'the SERVER span on the page trace');
  await find('/v1/logs', (l) => l.body.stringValue === 'charging card' && l.traceId === started.trace_id, 'the log on the page trace');
  const route = await find('/v1/errors', (e) => e.exceptions[0].value === 'server route failed', 'the server route error');
  assert.equal(route.mechanism.type, 'framework');
  await find('/v1/replay', (r) => r.seq === 0, 'replay segment 0');
  await find('/v1/batch', (e) => e.name === '$web_vital', 'a web vital');
  console.log('tanstack-start: client events, server function and server route errors, span and log on the page trace');
} finally {
  await browser.close();
  stop(server);
}
