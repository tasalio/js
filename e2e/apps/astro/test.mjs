// Astro with the node adapter: the integration's page script on an on-demand page with a React island and
// on a prerendered page, and the middleware's scope, span and error for an endpoint the island calls.
import { chromium } from 'playwright';
import { assert, find, freePort, INGEST, run, start, stop, VISITOR } from '../../lib.mjs';

const env = { INGEST, PUBLIC_TASALIO_KEY: 'tsl_pk_e2e', TASALIO_KEY: 'tsl_sk_e2e', TASALIO_HOST: INGEST };
await run('npx', ['astro', 'build', '--silent'], { env });
const port = await freePort();
const server = await start('node', ['serve.mjs'], { env: { ...env, PORT: String(port), HOST: '127.0.0.1' } });
const browser = await chromium.launch();
try {
  const page = await browser.newPage(VISITOR);
  await page.goto(`http://127.0.0.1:${port}/users/42`);
  await page.click('#buy');
  await page.waitForSelector('#status:text("500")');
  await page.click('#crash');
  await page.goto(`http://127.0.0.1:${port}/about`);
  await page.waitForTimeout(6000);
  await page.close({ runBeforeUnload: true });

  const view = await find('/v1/batch', (e) => e.name === '$pageview' && e.context.$route === '/users/[id]', 'a $pageview with the route pattern');
  await find('/v1/batch', (e) => e.name === '$pageview' && e.context.$current_url.endsWith('/about'), 'the prerendered page view');
  await find('/v1/batch', (e) => e.name === 'bought' && e.device_id === view.device_id, 'the bought event');
  await find('/v1/errors', (e) => e.exceptions[0].value === 'island failed' && e.mechanism.type === 'onerror', 'the island error');
  const started = await find('/v1/errors', (e) => e.exceptions[0].value === 'checkout started', 'the browser message');
  const failed = await find('/v1/errors', (e) => e.exceptions[0].value === 'server endpoint failed', 'the endpoint error');
  assert.equal(failed.mechanism.type, 'framework');
  assert.equal(failed.trace_id, started.trace_id, 'the endpoint error joins the page trace');
  assert.equal(failed.device_id, view.device_id);
  const span = await find('/v1/traces', (s) => s.name === 'GET /api/boom' && s.kind === 2, 'the SERVER span named by route');
  assert.equal(span.traceId, started.trace_id);
  await find('/v1/traces', (s) => s.name === 'charge card' && s.parentSpanId === span.spanId, 'the child span');
  await find('/v1/logs', (l) => l.body.stringValue === 'charging card' && l.traceId === started.trace_id, 'the log on the page trace');
  await find('/v1/replay', (r) => r.seq === 0, 'replay segment 0');
  await find('/v1/batch', (e) => e.name === '$web_vital', 'a web vital');
  console.log('astro: page script on on-demand and prerendered pages, island event and error, endpoint error, span and log on the page trace');
} finally {
  await browser.close();
  stop(server);
}
