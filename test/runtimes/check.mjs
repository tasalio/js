// withTasalio(handler) on Bun and Deno, against the built packages. `pnpm build && pnpm runtimes` runs it in
// the oven/bun and denoland/deno images; it exits non-zero on the first failed check.
import * as node from '../../packages/node/dist/index.js';
import * as edge from '../../packages/node/dist/edge.js';
import { gunzipSync } from 'node:zlib';

const runtime = globalThis.Bun ? `bun ${Bun.version}` : `deno ${Deno.version.deno}`;
const sent = [];
const transport = async (url, init) => {
  const body = init.body instanceof Uint8Array ? gunzipSync(init.body).toString() : String(init.body);
  sent.push({ path: new URL(url).pathname, body: JSON.parse(body) });
  return new Response('{}', { status: 202 });
};
const options = { key: 'tsl_sk_test', host: 'https://ingest.test', transport, processHandlers: false, contextLines: 0 };
const check = (ok, what) => {
  if (!ok) {
    console.error(`FAIL ${runtime}: ${what}`);
    process.exit(1);
  }
  console.log(`ok   ${runtime}: ${what}`);
};
const errors = () => sent.filter((s) => s.path === '/v1/errors').flatMap((s) => s.body.errors);
const spans = () => sent.filter((s) => s.path === '/v1/traces').flatMap((s) => s.body.resourceSpans[0].scopeSpans[0].spans);

async function serve(handler) {
  if (globalThis.Bun) {
    const server = Bun.serve({ port: 0, fetch: handler });
    return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
  }
  const server = Deno.serve({ port: 0, hostname: '127.0.0.1', onListen() {} }, handler);
  return { url: `http://127.0.0.1:${server.addr.port}`, stop: () => server.shutdown() };
}

const handler = async (request) => {
  const device = new URL(request.url).searchParams.get('d');
  await new Promise((r) => setTimeout(r, device === 'a' ? 30 : 0));
  if (new URL(request.url).pathname === '/boom') throw new Error(`boom ${device}`);
  return new Response('ok');
};
const get = (url, device) => fetch(`${url}?d=${device}`, { headers: { baggage: `tasalio.device_id=device-${device}`, traceparent: `00-${'ab'.repeat(16)}-${'cd'.repeat(8)}-01` } });

node.init(options);
let app = await serve(node.withTasalio(handler));
const [a, b] = await Promise.all([get(`${app.url}/boom`, 'a'), get(`${app.url}/boom`, 'b'), get(`${app.url}/fine`, 'c')]);
await node.flush();
await app.stop();
check(a.status === 500 && b.status === 500, '@tasalio/node withTasalio lets the handler error through');
check(errors().length === 2 && errors().every((e) => e.exceptions[0].value === `boom ${e.device_id.slice(7)}`), 'concurrent requests keep their own scope and device');
check(spans().some((s) => s.name === 'GET /fine' && s.kind === 2 && s.traceId === 'ab'.repeat(16)), 'a SERVER span continues the incoming traceparent');
check(spans().some((s) => s.name === 'GET /boom' && s.status.code === 2), 'a thrown handler is an error span');
await node.close(0);

sent.length = 0;
const later = [];
globalThis.EdgeRuntime = { waitUntil: (p) => later.push(p) };
app = await serve(edge.withTasalio(options, handler));
await get(`${app.url}/boom`, 'e');
await Promise.all(later);
await app.stop();
check(later.length === 2, '@tasalio/node/edge reads config and flushes through Supabase EdgeRuntime.waitUntil');
check(errors().length === 1 && errors()[0].device_id === 'device-e', 'the edge error reached ingest before the platform froze');
process.exit(0);
