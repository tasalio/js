// Next.js App Router: the client through the tunnel route, the server through instrumentation.ts,
// and the browser's trace, device and session on the route handler's error.
import { chromium } from 'playwright';
import { assert, find, freePort, INGEST, run, start, stop } from '../../lib.mjs';

const env = { TASALIO_KEY: 'tsl_sk_e2e', NEXT_PUBLIC_TASALIO_KEY: 'tsl_pk_e2e', TASALIO_HOST: INGEST, NEXT_TELEMETRY_DISABLED: '1' };
await run('npx', ['next', 'build'], { env });
const port = await freePort();
const server = await start('npx', ['next', 'start', '-p', String(port)], { env, ready: /Ready in/ });
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.goto(`http://localhost:${port}/`);
  await page.click('#buy');
  await page.waitForSelector('#status:text("500")');
  assert.equal((await fetch(`http://localhost:${port}/boom`)).status, 500);
  await page.close({ runBeforeUnload: true });

  const view = await find('/v1/batch', (e) => e.name === '$pageview', 'a $pageview through the tunnel');
  await find('/v1/batch', (e) => e.name === 'bought' && e.device_id === view.device_id, 'the bought event');
  const started = await find('/v1/errors', (e) => e.exceptions?.[0]?.value === 'checkout started', 'the browser message');
  const failed = await find('/v1/errors', (e) => e.exceptions?.[0]?.value === 'route handler failed', 'the route handler error');
  assert.equal(failed.trace_id, started.trace_id, 'the server error joins the page trace');
  assert.equal(failed.device_id, view.device_id);
  assert.equal(failed.session_id, view.session_id);
  assert.equal(failed.mechanism.type, 'framework');
  assert.equal(failed.tags['next.route_type'], 'route');
  await find('/v1/errors', (e) => e.exceptions?.[0]?.value === 'server component failed' && e.tags['next.route_type'] === 'render', 'the server component error');
  await find('/v1/traces', (s) => s.traceId === started.trace_id && s.kind === 2, 'the SERVER span on the page trace');
  await find('/v1/logs', (l) => l.body.stringValue === 'charging card' && l.traceId === started.trace_id, 'the log on the page trace');
  console.log('nextjs: client through the tunnel, route handler and server component errors, span and log on the page trace');
} finally {
  await browser.close();
  stop(server);
}
