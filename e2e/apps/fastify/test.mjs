import { assert, find, freePort, INGEST, start, stop } from '../../lib.mjs';

const port = await freePort();
const server = await start('node', ['server.mjs'], { env: { INGEST, PORT: String(port) } });
const trace = '4bf92f3577b34da6a3ce929d0e0e4736';
const headers = { traceparent: `00-${trace}-00f067aa0ba902b7-01`, baggage: 'tasalio.device_id=dev-1,tasalio.session_id=ses-1' };
try {
  assert.equal((await fetch(`http://localhost:${port}/orders/7`, { headers })).status, 200);
  assert.equal((await fetch(`http://localhost:${port}/orders/7/pay`, { method: 'POST', headers })).status, 500);
  await fetch(`http://localhost:${port}/cron`);

  const ok = await find('/v1/traces', (s) => s.name === 'GET /orders/:id', 'the span named by route');
  assert.equal(ok.traceId, trace);
  assert.equal(ok.parentSpanId, '00f067aa0ba902b7');
  assert.equal(ok.kind, 2);
  const failed = await find('/v1/traces', (s) => s.name === 'POST /orders/:id/pay', 'the failed span');
  assert.equal(failed.status.code, 2);
  const error = await find('/v1/errors', (e) => e.exceptions[0].value === 'payment declined', 'the Fastify error');
  assert.equal(error.trace_id, trace);
  assert.equal(error.device_id, 'dev-1');
  assert.equal(error.mechanism.type, 'framework');
  assert.ok(error.exceptions[0].stack.some((f) => f.context_line?.includes('payment declined')), 'source context on the frame');
  const event = await find('/v1/batch', (e) => e.name === 'order_viewed', 'the event');
  assert.equal(event.device_id, 'dev-1');
  assert.equal(event.session_id, 'ses-1');
  const log = await find('/v1/logs', (l) => l.body.stringValue === 'loading order', 'the log');
  assert.equal(log.traceId, trace);
  assert.equal(log.attrs['tasalio.device_id'], 'dev-1');
  await find('/v1/check-ins', (r) => r.body.handle === 'fastify-sync' && r.body.monitor.schedule === '0 3 * * *', 'the heartbeat by its handle');
  console.log('fastify: route-named spans, error, event, log and heartbeat on the incoming trace');
} finally {
  stop(server);
}
