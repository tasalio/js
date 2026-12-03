// A Cloudflare Worker under wrangler (workerd), with the edge entry and withTasalio.
import { assert, find, freePort, INGEST, start, stop } from '../../lib.mjs';

const port = await freePort();
const worker = await start('npx', ['wrangler', 'dev', '--ip', '127.0.0.1', '--port', String(port), '--var', `TASALIO_KEY:tsl_sk_e2e`, '--var', `TASALIO_HOST:${INGEST}`, '--log-level', 'info'], { ready: /Ready on/, timeout: 120_000 });
const headers = { traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01', baggage: 'tasalio.device_id=dev-w,tasalio.session_id=ses-w' };
try {
  const hello = await fetch(`http://127.0.0.1:${port}/hello`, { headers });
  assert.equal(hello.status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${port}/handled`, { headers })).status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${port}/boom`, { headers })).status, 500);

  const event = await find('/v1/batch', (e) => e.name === 'worker_hit', 'the event');
  assert.equal(event.device_id, 'dev-w');
  const handled = await find('/v1/errors', (e) => e.exceptions[0].value === 'handled in worker', 'the handled error');
  assert.equal(handled.trace_id, '0af7651916cd43dd8448eb211c80319c');
  assert.equal(handled.session_id, 'ses-w');
  await find('/v1/errors', (e) => e.exceptions[0].value === 'worker exploded' && e.mechanism.handled === false, 'the thrown error');
  const span = await find('/v1/traces', (s) => s.name === 'GET /hello', 'the SERVER span');
  assert.equal(span.traceId, '0af7651916cd43dd8448eb211c80319c');
  await find('/v1/traces', (s) => s.name === 'GET /boom' && s.status.code === 2, 'the failed span');
  await find('/v1/logs', (l) => l.body.stringValue === 'worker served' && l.severityNumber === 13, 'the log');
  console.log('worker: withTasalio in workerd, scope per request, error, event, log and spans flushed through waitUntil');
} catch (e) {
  console.log(worker.output().slice(-2500));
  throw e;
} finally {
  stop(worker);
}
