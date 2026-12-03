// React Native without a device: the SDK runs inside an Expo Router app under jest-expo, sending to the
// mock ingest and calling an API on @tasalio/node, so the API's error joins the app's device and trace.
import { assert, find, freePort, INGEST, run, start, stop } from '../../lib.mjs';

const port = await freePort();
const api = await start('node', ['api.mjs'], { env: { INGEST, PORT: String(port) } });
try {
  await run('npx', ['jest', '--ci'], { env: { INGEST, API: `http://127.0.0.1:${port}` } });
  const open = await find('/v1/batch', (e) => e.name === '$app_open', '$app_open');
  assert.equal(open.payload.$from_background, false);
  assert.equal(open.context.$os, 'iOS');
  await find('/v1/batch', (e) => e.name === '$screen' && e.payload.$screen_name === '/', 'the / screen');
  const user = await find('/v1/batch', (e) => e.name === '$screen' && e.payload.$screen_name === '/users/[id]', 'the /users/[id] screen');
  const bought = await find('/v1/batch', (e) => e.name === 'bought', 'the bought event');
  assert.equal(bought.device_id, open.device_id);
  assert.equal(bought.context.$route, '/');
  await find('/v1/batch', (e) => e.name === '$app_background' && e.device_id === open.device_id, '$app_background');
  const crash = await find('/v1/errors', (e) => e.exceptions[0].value === 'render crashed', 'the error from ErrorUtils');
  assert.equal(crash.mechanism.type, 'onerror');
  assert.equal(crash.mechanism.handled, false);
  assert.equal(crash.context.$route, '/users/[id]');
  assert.equal(crash.device_id, user.device_id);
  const rejected = await find('/v1/errors', (e) => e.exceptions[0].value === 'promise rejected', 'the rejection');
  assert.equal(rejected.mechanism.type, 'onunhandledrejection');
  const server = await find('/v1/errors', (e) => e.exceptions[0].value === 'api failed', 'the API error');
  assert.equal(server.device_id, open.device_id, 'the API error carries the app device');
  assert.equal(server.session_id, open.session_id, 'and its session');
  assert.equal(server.trace_id, crash.trace_id, 'and the screen trace');
  await find('/v1/logs', (l) => l.body.stringValue === 'charging card' && l.traceId === crash.trace_id, 'the API log on the screen trace');
  const ctx = (await find('/v1/batch', (e) => e.name === 'bought', 'context')).context;
  assert.equal(ctx.$device, 'mobile');
  console.log('expo: app open and background, screens by route, event, ErrorUtils error, rejection, and the API error and log on the app trace');
} finally {
  stop(api);
}
