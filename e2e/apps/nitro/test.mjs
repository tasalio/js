// A plain Nitro app with the same plugin, re-exported from plugins/tasalio.ts. NITRO_PRESET=bun runs it under Bun,
// where no node:http server exists and the plugin opens each request's scope itself.
import { assert, find, freePort, INGEST, items, run, start, stop } from '../../lib.mjs';

const preset = process.env.NITRO_PRESET ?? 'node-server';
await run('npx', ['nitropack', 'build'], { env: { NITRO_PRESET: preset } });
const port = await freePort();
const env = { PORT: String(port), TASALIO_KEY: 'tsl_sk_e2e', TASALIO_HOST: INGEST };
const server = await start(preset === 'bun' ? 'bun' : 'node', ['.output/server/index.mjs'], { env, ready: /Listening/i });
const headers = { traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01', cookie: 'tsl_did=dev-n; tsl_ses=ses-n.1764720000000.1764720300000' };
try {
  assert.equal((await fetch(`http://localhost:${port}/users/3`, { headers })).status, 200);
  assert.equal((await fetch(`http://localhost:${port}/users/boom`, { headers })).status, 500);

  const event = await find('/v1/batch', (e) => e.name === 'user_viewed', 'the event');
  assert.equal(event.device_id, 'dev-n');
  assert.equal(event.session_id, 'ses-n');
  const error = await find('/v1/errors', (e) => e.exceptions[0].value === 'nitro route failed', 'the error');
  assert.equal(error.mechanism.type, 'framework');
  assert.equal(error.trace_id, '0af7651916cd43dd8448eb211c80319c');
  assert.equal(error.context.$route, '/users/:id');
  assert.equal((await items('/v1/errors')).filter((e) => e.exceptions[0].value === 'nitro route failed').length, 1, 'reported once');
  const span = await find('/v1/traces', (s) => s.name === 'GET /users/:id' && s.status.code === 0, 'the SERVER span named by route');
  assert.equal(span.parentSpanId, 'b7ad6b7169203331');
  await find('/v1/traces', (s) => s.name === 'GET /users/:id' && s.status.code === 2, 'the failed span');
  await find('/v1/logs', (l) => l.body.stringValue === 'user served' && l.traceId === span.traceId, 'the log');
  console.log(`nitro (${preset}): plugin from plugins/tasalio.ts, scope per request from traceparent and cookies, route-named spans, error, event, log`);
} finally {
  stop(server);
}
