// React Router framework mode: page views by route pattern, a loader with a span and log, an action that throws,
// all on the page's trace and device.
import { chromium } from 'playwright';
import { assert, find, freePort, INGEST, items, run, start, stop, VISITOR } from '../../lib.mjs';

const env = { INGEST, VITE_INGEST: INGEST, TASALIO_KEY: 'tsl_sk_e2e' };
await run('npx', ['react-router', 'build'], { env });
const port = await freePort();
const server = await start('npx', ['react-router-serve', 'build/server/index.js'], { env: { ...env, PORT: String(port) }, ready: /react-router-serve/ });
const browser = await chromium.launch();
try {
  const page = await browser.newPage(VISITOR);
  await page.goto(`http://localhost:${port}/`);
  await page.click('#like');
  await page.click('#user');
  await page.waitForSelector('#name:text("User 3")');
  await page.click('#save');
  await page.waitForSelector('#failed');
  await page.waitForTimeout(6000);
  await page.close({ runBeforeUnload: true });

  const home = await find('/v1/batch', (e) => e.name === '$pageview' && e.context.$route === '/', 'the first $pageview with $route /');
  const user = await find('/v1/batch', (e) => e.name === '$pageview' && e.context.$route === '/users/:id', 'the $pageview with $route /users/:id');
  assert.equal(user.device_id, home.device_id);
  await find('/v1/batch', (e) => e.name === 'liked' && e.device_id === home.device_id, 'the liked event');
  const failed = await find('/v1/errors', (e) => e.exceptions[0].value === 'action failed', 'the action error');
  assert.equal(failed.mechanism.type, 'framework');
  assert.equal(failed.device_id, home.device_id, 'the server error carries the browser device');
  assert.equal(failed.context.$route, '/users/:id');
  const log = await find('/v1/logs', (l) => l.body.stringValue === 'loading user', 'the loader log');
  const span = await find('/v1/traces', (s) => s.kind === 2 && s.name === 'GET /users/:id', 'the SERVER span named by route');
  assert.equal(log.traceId, span.traceId, 'the loader log is on the request trace');
  assert.equal(span.attrs['tasalio.device_id'], home.device_id);
  const saving = await find('/v1/errors', (e) => e.exceptions[0].value === 'saving', 'the browser message on the user page');
  assert.equal(failed.trace_id, saving.trace_id, 'the action error joins the page trace');
  await find('/v1/traces', (s) => s.kind === 2 && s.name === 'POST /users/:id' && s.traceId === saving.trace_id && s.status.code === 2, 'the failed action span on the page trace');
  await find('/v1/traces', (s) => s.name === 'load user' && s.traceId === span.traceId, 'the loader span');
  assert.equal((await items('/v1/errors')).filter((e) => e.exceptions[0].value === 'Unexpected Server Error').length, 0, 'the browser does not report the server error again');
  await find('/v1/replay', (r) => r.seq === 0, 'replay segment 0');
  await find('/v1/batch', (e) => e.name === '$web_vital', 'a web vital');
  console.log('react-router: page views by route pattern, loader span and log, action error, all on the page trace and device');
} finally {
  await browser.close();
  stop(server);
}
