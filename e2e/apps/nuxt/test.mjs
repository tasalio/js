// Nuxt: the module's client plugin and Nitro plugin, joined on the page's trace and visitor.
import { chromium } from 'playwright';
import { assert, find, freePort, INGEST, run, start, stop, VISITOR } from '../../lib.mjs';

await run('npx', ['nuxt', 'build'], { env: { NITRO_PRESET: 'node-server' } });
const port = await freePort();
const env = { PORT: String(port), TASALIO_KEY: 'tsl_sk_e2e', TASALIO_HOST: INGEST, NUXT_PUBLIC_TASALIO_KEY: 'tsl_pk_e2e', NUXT_PUBLIC_TASALIO_HOST: INGEST };
const server = await start('node', ['.output/server/index.mjs'], { env, ready: /Listening/ });
const browser = await chromium.launch();
try {
  const page = await browser.newPage(VISITOR);
  await page.goto(`http://localhost:${port}/users/7`);
  await page.click('#buy');
  await page.waitForSelector('#status:text("failed")');
  await page.click('#crash');
  await page.waitForTimeout(6000);
  await page.close({ runBeforeUnload: true });

  const view = await find('/v1/batch', (e) => e.name === '$pageview', 'a $pageview');
  assert.equal(view.context.$route, '/users/:id');
  await find('/v1/batch', (e) => e.name === 'bought' && e.device_id === view.device_id, 'the bought event');
  const started = await find('/v1/errors', (e) => e.exceptions[0].value === 'checkout started', 'the browser message');
  const component = await find('/v1/errors', (e) => e.exceptions[0].value === 'component failed', 'the component error');
  assert.equal(component.mechanism.type, 'framework');
  const failed = await find('/v1/errors', (e) => e.exceptions[0].value === 'server route failed', 'the server route error');
  assert.equal(failed.mechanism.type, 'framework');
  assert.equal(failed.trace_id, started.trace_id, 'the server error joins the page trace');
  assert.equal(failed.device_id, view.device_id);
  assert.equal(failed.context.$route, '/api/charge');
  const span = await find('/v1/traces', (s) => s.kind === 2 && s.traceId === started.trace_id, 'the SERVER span on the page trace');
  assert.equal(span.name, 'POST /api/charge');
  assert.equal(span.status.code, 2);
  await find('/v1/traces', (s) => s.name === 'charge card' && s.parentSpanId === span.spanId, 'the child span');
  await find('/v1/logs', (l) => l.body.stringValue === 'charging card' && l.traceId === started.trace_id, 'the log on the page trace');
  await find('/v1/replay', (r) => r.seq === 0, 'replay segment 0');
  await find('/v1/batch', (e) => e.name === '$web_vital', 'a web vital');
  console.log('nuxt: page view by route template, component and server route errors, span and log on the page trace');
} finally {
  await browser.close();
  stop(server);
}
