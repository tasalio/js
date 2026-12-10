// The browser SDK with replay on a Vite React page, and Express behind it on the same origin:
// the server error must carry the page's trace, device and session.
import { chromium } from 'playwright';
import { assert, find, freePort, INGEST, items, run, start, stop, until, VISITOR } from '../../lib.mjs';

const port = await freePort();
await run('npx', ['vite', 'build', '--logLevel', 'warn'], { env: { VITE_INGEST: INGEST } });
const server = await start('node', ['server.mjs'], { env: { INGEST, PORT: String(port) } });
const browser = await chromium.launch();
try {
  const page = await browser.newPage(VISITOR);
  await page.goto(`http://localhost:${port}/`);
  await page.click('#buy');
  await page.waitForSelector('#status:text("500")');
  await page.mouse.move(10, 10);
  await page.click('#crash');
  await page.waitForSelector('#fallback');
  await page.waitForTimeout(6000);
  await page.close({ runBeforeUnload: true });

  const view = await find('/v1/batch', (e) => e.name === '$pageview', 'a $pageview');
  const bought = await find('/v1/batch', (e) => e.name === 'bought', 'the bought event');
  assert.equal(bought.payload.plan, 'pro');
  assert.equal(bought.user_id, 'user-e2e');
  await find('/v1/batch', (e) => e.$set?.plan === 'pro' && e.user_id === 'user-e2e', 'the identify entry');
  const crash = await find('/v1/errors', (e) => e.exceptions?.[0]?.value === 'render failed', 'the React error');
  assert.ok(crash.replay_id, 'the browser error links its replay');
  const segment = await find('/v1/replay', (r) => r.seq === 0, 'replay segment 0');
  assert.equal(segment.replay_id, crash.replay_id);
  assert.equal(segment.device_id, view.device_id);

  const server_ = await find('/v1/errors', (e) => e.exceptions?.[0]?.value === 'api failed', 'the Express error');
  assert.equal(server_.device_id, view.device_id, 'server error carries the browser device');
  assert.equal(server_.session_id, view.session_id, 'server error carries the browser session');
  assert.equal(server_.trace_id, crash.trace_id, 'server error joins the page trace');
  assert.equal(server_.mechanism.type, 'framework');
  const span = await find('/v1/traces', (s) => s.name === 'GET /api/fail', 'the SERVER span named by route');
  assert.equal(span.traceId, crash.trace_id);
  assert.equal(span.status.code, 2);
  assert.equal(span.attrs['tasalio.device_id'], view.device_id);
  const log = await find('/v1/logs', (l) => l.body?.stringValue === 'charging card', 'the log line');
  assert.equal(log.traceId, crash.trace_id);
  assert.equal(log.resource['service.name'], 'shop-api');
  const keys = (await until(async () => (await items('/v1/batch')).length, 'events')) && true;
  assert.ok(keys);
  console.log('vite-react + express: browser events, replay, React error, and the server error, span and log on the page trace');
} finally {
  await browser.close();
  stop(server);
}
