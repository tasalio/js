// Next.js App Router: the client through the tunnel route, the server through instrumentation.ts,
// and the browser's trace, device and session on the route handler's error.
import { spawnSync } from 'node:child_process';
import { globSync } from 'node:fs';
import { chromium } from 'playwright';
import { assert, find, freePort, INGEST, start, stop, VISITOR } from '../../lib.mjs';

const env = { TASALIO_KEY: 'tsl_sk_e2e', NEXT_PUBLIC_TASALIO_KEY: 'tsl_pk_e2e', TASALIO_HOST: INGEST, NEXT_TELEMETRY_DISABLED: '1' };
const build = spawnSync('npx', ['next', 'build'], { env: { ...process.env, ...env }, encoding: 'utf8' });
console.log(build.stdout + build.stderr);
assert.equal(build.status, 0, 'next build');
assert.doesNotMatch(build.stdout + build.stderr, /encountered \d+ warning|Compiled with warnings/, 'the build compiles without a warning');
assert.deepEqual(globSync('.next/static/**/*.map'), [], 'no source maps are served: @tasalio/cli is not here to upload and delete them');
const port = await freePort();
const server = await start('npx', ['next', 'start', '-p', String(port)], { env, ready: /Ready in/ });
const browser = await chromium.launch();
try {
  const page = await browser.newPage(VISITOR);
  await page.goto(`http://localhost:${port}/`);
  await page.click('#buy');
  await page.waitForSelector('#status:text("500")');
  assert.equal((await fetch(`http://localhost:${port}/boom`)).status, 500);
  await page.waitForTimeout(6000);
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
  await find('/v1/replay', (r) => r.seq === 0, 'replay segment 0');
  await find('/v1/batch', (e) => e.name === '$web_vital', 'a web vital');
  console.log('nextjs: client through the tunnel, route handler and server component errors, span and log on the page trace');
} finally {
  await browser.close();
  stop(server);
}
