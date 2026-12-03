import { assert, find, freePort, INGEST, start, stop } from '../../lib.mjs';

const port = await freePort();
const server = await start('node', ['server.mjs'], { env: { INGEST, PORT: String(port) } });
const headers = { cookie: 'tsl_did=dev-2; tsl_ses=ses-2.1764720000000.1764720300000' };
try {
  assert.equal((await fetch(`http://localhost:${port}/users/3`, { headers })).status, 200);
  assert.equal((await fetch(`http://localhost:${port}/boom`, { headers })).status, 500);

  const root = await find('/v1/traces', (s) => s.name === 'GET /users/:id', 'the span named by route');
  const child = await find('/v1/traces', (s) => s.name === 'load user', 'the child span');
  assert.equal(child.parentSpanId, root.spanId);
  const client = await find('/v1/traces', (s) => s.kind === 3, 'the outgoing fetch span');
  assert.equal(client.traceId, root.traceId);
  assert.equal(client.attrs['server.address'], `127.0.0.1:${port}`);
  const health = await find('/v1/traces', (s) => s.name === 'GET /health', 'the span of the called service');
  assert.equal(health.traceId, root.traceId, 'the called service continues the trace');
  assert.equal(health.parentSpanId, client.spanId);
  assert.equal(health.attrs['tasalio.device_id'], 'dev-2', 'and the visitor, through baggage');
  const event = await find('/v1/batch', (e) => e.name === 'user_viewed', 'the event');
  assert.equal(event.device_id, 'dev-2');
  assert.equal(event.session_id, 'ses-2');
  const error = await find('/v1/errors', (e) => e.exceptions[0].value === 'hono exploded', 'the Hono error');
  assert.equal(error.mechanism.type, 'framework');
  assert.equal(error.device_id, 'dev-2');
  console.log('hono: route-named spans, child and outgoing spans, propagation, identity from cookies, errors');
} finally {
  stop(server);
}
