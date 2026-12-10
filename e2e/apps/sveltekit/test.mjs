// SvelteKit on adapter-node: hooks.server and hooks.client, page views by route id, and the page's trace on the server error.
import { chromium } from 'playwright';
import { assert, find, freePort, INGEST, run, start, stop, VISITOR } from '../../lib.mjs';

const env = { INGEST, VITE_INGEST: INGEST, TASALIO_KEY: 'tsl_sk_e2e' };
await run('npx', ['vite', 'build', '--logLevel', 'warn'], { env });
const port = await freePort();
const server = await start('node', ['build'], { env: { ...env, PORT: String(port), ORIGIN: `http://localhost:${port}` }, ready: /Listening/ });
const browser = await chromium.launch();
try {
  const page = await browser.newPage(VISITOR);
  await page.goto(`http://localhost:${port}/`);
  await page.click('#buy');
  await page.waitForSelector('#status:text("500")');
  await page.click('#user');
  await page.click('#crash');
  await page.click('#broken');
  await page.waitForTimeout(6000);
  await page.close({ runBeforeUnload: true });

  const home = await find('/v1/batch', (e) => e.name === '$pageview' && e.context?.$route === '/', 'the $pageview of /');
  await find('/v1/batch', (e) => e.name === '$pageview' && e.context?.$route === '/users/[id]', 'the $pageview with the route id');
  await find('/v1/batch', (e) => e.name === 'bought' && e.device_id === home.device_id, 'the bought event');
  const started = await find('/v1/errors', (e) => e.exceptions[0].value === 'checkout started', 'the browser message');
  const failed = await find('/v1/errors', (e) => e.exceptions[0].value === 'endpoint failed', 'the endpoint error');
  assert.equal(failed.mechanism.type, 'framework');
  assert.equal(failed.trace_id, started.trace_id, 'the endpoint error joins the page trace');
  assert.equal(failed.device_id, home.device_id);
  assert.equal(failed.context.$route, '/api/fail');
  const span = await find('/v1/traces', (s) => s.name === 'POST /api/fail', 'the SERVER span named by route id');
  assert.equal(span.traceId, started.trace_id);
  assert.equal(span.status.code, 2);
  await find('/v1/traces', (s) => s.name === 'charge card' && s.parentSpanId === span.spanId, 'the child span');
  await find('/v1/logs', (l) => l.body.stringValue === 'charging card' && l.traceId === started.trace_id, 'the log on the page trace');
  const crash = await find('/v1/errors', (e) => e.exceptions[0].value === 'client exploded', 'the client error');
  assert.equal(crash.context.$route, '/users/[id]');
  const load = await find('/v1/errors', (e) => e.exceptions[0].value === 'load failed', 'the client load error from handleError');
  assert.equal(load.mechanism.type, 'framework');
  await find('/v1/replay', (r) => r.seq === 0, 'replay segment 0');
  await find('/v1/batch', (e) => e.name === '$web_vital', 'a web vital');
  console.log('sveltekit: page views by route id, client event and error, endpoint error, span and log on the page trace');
} finally {
  await browser.close();
  stop(server);
}
