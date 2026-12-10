import http from 'node:http';
import { gunzipSync } from 'node:zlib';
import { request as namedRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { format, inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as sdk from '../src/index';
import { expressErrorHandler } from '../src/express';
import { waitUntil, withEnv, wrapFetch } from '../src/server';

const sent: { path: string; body: Record<string, unknown> }[] = [];
const transport = async (url: string, init: RequestInit) => {
  const body = init.body instanceof Uint8Array ? gunzipSync(init.body).toString() : String(init.body);
  sent.push({ path: new URL(url).pathname, body: JSON.parse(body) });
  return new Response('{}', { status: 202 });
};
const spans = () => sent.filter((s) => s.path === '/v1/traces').flatMap((s) => (s.body as { resourceSpans: { scopeSpans: { spans: Record<string, unknown>[] }[] }[] }).resourceSpans[0]!.scopeSpans[0]!.spans);
const attr = (span: Record<string, unknown>, key: string) => (span['attributes'] as { key: string; value: Record<string, unknown> }[]).find((a) => a.key === key)?.value;
const start = () => sdk.init({ key: 'tsl_sk_test', host: 'https://ingest.test', transport, processHandlers: false, contextLines: 0, tracePropagationTargets: ['127.0.0.1'] });

afterEach(async () => {
  await sdk.getClient()?.close(0);
  delete (globalThis as { __tasalio_node__?: unknown }).__tasalio_node__;
  sent.length = 0;
});

describe('outgoing node:http', () => {
  it('sends a CLIENT span and the trace to targets, through request, get and the named export', async () => {
    const seen: (string | undefined)[] = [];
    const server = http.createServer((req, res) => (seen.push(req.headers.traceparent as string | undefined), res.end('ok')));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    start();
    const call = (fn: typeof http.get) => new Promise<void>((r) => fn(`http://127.0.0.1:${port}/x/48213?q=1`, (res) => res.resume().on('end', r)));
    await sdk.enterScope(async () => {
      await call(http.get);
      await call(((url: string, cb: (res: http.IncomingMessage) => void) => namedRequest(url, cb).end()) as typeof http.get);
    });
    await sdk.flush();
    server.close();
    expect(seen.every((t) => /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/.test(t ?? ''))).toBe(true);
    const client = spans().filter((s) => s['kind'] === 3);
    expect(client).toHaveLength(2);
    expect(client[0]!['name']).toBe('GET');
    expect(attr(client[0]!, 'url.full')).toEqual({ stringValue: `http://127.0.0.1:${port}/x/*` });
    expect(attr(client[0]!, 'http.response.status_code')).toEqual({ intValue: '200' });
  });
});

describe('express errors', () => {
  it('carry the route template', async () => {
    start();
    await sdk.enterScope(async () => {
      expressErrorHandler()(new Error('boom'), { route: { path: '/users/:id' }, baseUrl: '/api' }, {}, () => {});
    });
    await sdk.flush();
    const error = sent.find((s) => s.path === '/v1/errors')!.body['errors'] as { context: Record<string, unknown> }[];
    expect(error[0]!.context['$route']).toBe('/api/users/:id');
  });
});

describe('incoming node:http', () => {
  it('events and errors in an Express-style handler carry the route matched after the request began', async () => {
    start();
    const server = http.createServer((req, res) => {
      Object.assign(req, { baseUrl: '/api', route: { path: '/users/:id' } });
      sdk.track('viewed');
      sdk.captureException(new Error('in handler'));
      res.end('ok');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((r) => http.get(`http://127.0.0.1:${port}/api/users/7`, (res) => res.resume().on('end', r)));
    server.close();
    await sdk.flush();
    const event = (sent.find((s) => s.path === '/v1/batch')!.body['batch'] as { context: Record<string, unknown> }[])[0]!;
    const error = (sent.find((s) => s.path === '/v1/errors')!.body['errors'] as { context: Record<string, unknown>; request: unknown }[])[0]!;
    expect([event.context['$route'], error.context['$route']]).toEqual(['/api/users/:id', '/api/users/:id']);
    expect(error.request).toEqual({ method: 'GET', url: '/api/users/:id' });
    const span = spans().find((s) => s['kind'] === 2)!;
    expect(span['name']).toBe('GET /api/users/:id');
    expect(attr(span, 'url.path')).toEqual({ stringValue: '/api/users/:id' });
  });

  it('with no route, the span and the error carry the path with ids and tokens as *, and no request headers', async () => {
    start();
    const server = http.createServer((_req, res) => (sdk.captureException(new Error('no route')), res.end('ok')));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    const headers = { 'X-Api-Key': 'k_live_1', 'CF-Connecting-IP': '203.0.113.7', Cookie: 'sessionid=s1' };
    await new Promise<void>((r) => http.get(`http://127.0.0.1:${port}/reset/tsl_sk_8f3a9c2e1b7d4f60/u/dana%40example.com?token=abc`, { headers }, (res) => res.resume().on('end', r)));
    server.close();
    await sdk.flush();
    const error = (sent.find((s) => s.path === '/v1/errors')!.body['errors'] as { request: unknown }[])[0]!;
    expect(error.request).toEqual({ method: 'GET', url: '/reset/*/u/*' });
    const span = spans().find((s) => s['kind'] === 2)!;
    expect(span['name']).toBe('GET /reset/*/u/*');
    expect(attr(span, 'url.path')).toEqual({ stringValue: '/reset/*/u/*' });
    expect(JSON.stringify(sent)).not.toMatch(/k_live_1|203\.0\.113\.7|sessionid|tsl_sk_8f|dana|token=/);
  });
});

describe('waitUntil', () => {
  it('comes from the handler context, Supabase EdgeRuntime or the Vercel request context', () => {
    const calls: string[] = [];
    const g = globalThis as Record<string | symbol, unknown>;
    expect(waitUntil([{}])).toBeUndefined();
    waitUntil([{ waitUntil: () => calls.push('ctx') }])!(Promise.resolve());
    g['EdgeRuntime'] = { waitUntil: () => calls.push('supabase') };
    waitUntil([])!(Promise.resolve());
    delete g['EdgeRuntime'];
    g[Symbol.for('@vercel/request-context')] = { get: () => ({ waitUntil: () => calls.push('vercel') }) };
    waitUntil([])!(Promise.resolve());
    delete g[Symbol.for('@vercel/request-context')];
    expect(calls).toEqual(['ctx', 'supabase', 'vercel']);
  });

  it('withTasalio flushes a fetch handler through it', async () => {
    start();
    const later: Promise<unknown>[] = [];
    const handler = wrapFetch(() => sdk.getClient(), async () => {
      throw new Error('handler failed');
    });
    await expect(handler(new Request('https://app.test/a'), { waitUntil: (p: Promise<unknown>) => later.push(p) })).rejects.toThrow('handler failed');
    await Promise.all(later);
    expect(later).toHaveLength(1);
    expect(sent.map((s) => s.path)).toEqual(expect.arrayContaining(['/v1/errors', '/v1/traces']));
    expect((sent.find((s) => s.path === '/v1/errors')!.body['errors'] as { request: unknown }[])[0]!.request).toEqual({ method: 'GET', url: '/a' });
  });
});

it('the OpenTelemetry exporters it configures carry the key in Authorization and name the SDK in User-Agent', async () => {
  const { exporterConfig } = await import('../src/otel');
  const c = exporterConfig({ key: 'tsl_sk_x', host: 'https://in.example' });
  expect([c.traces.userAgent, c.logs.userAgent]).toEqual([`tasalio-node/${sdk.VERSION}`, `tasalio-node/${sdk.VERSION}`]);
  expect([c.traces.headers, c.logs.headers]).toEqual([{ Authorization: 'Bearer tsl_sk_x' }, { Authorization: 'Bearer tsl_sk_x' }]);
});

const listen = async (handler: http.RequestListener) => {
  const server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
};
const events = () => sent.filter((s) => s.path === '/v1/batch').flatMap((s) => s.body['batch'] as Record<string, unknown>[]);

describe('incoming node:http scope', () => {
  it('a raw body reader keeps the request scope, and the client scope stays clean', async () => {
    const c = start();
    const { server, url } = await listen((req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        sdk.setUser('u1');
        sdk.track('posted');
        res.end('ok');
      });
    });
    await fetch(url, { method: 'POST', body: 'x'.repeat(100_000), headers: { baggage: 'tasalio.device_id=d-raw' } }).then((r) => r.text());
    server.close();
    await sdk.flush();
    expect(events()[0]).toMatchObject({ name: 'posted', user_id: 'u1', device_id: 'd-raw' });
    expect(c.global.user).toBeUndefined();
  });

  it('on Vercel each response hands a flush to waitUntil', async () => {
    const later: Promise<unknown>[] = [];
    const g = globalThis as Record<symbol, unknown>;
    g[Symbol.for('@vercel/request-context')] = { get: () => ({ waitUntil: (p: Promise<unknown>) => later.push(p) }) };
    try {
      start();
      const { server, url } = await listen((_req, res) => {
        sdk.track('served');
        res.end('ok');
      });
      await fetch(url).then((r) => r.text());
      await Promise.all(later);
      server.close();
      expect(later).toHaveLength(1);
      expect(events().map((e) => e['name'])).toEqual(['served']);
    } finally {
      delete g[Symbol.for('@vercel/request-context')];
    }
  });

  it('paths the framework marks get a scope but no span', async () => {
    const c = start();
    c.ignorePath = (p) => p.startsWith('/_next/static/');
    const { server, url } = await listen((_req, res) => res.end('ok'));
    await fetch(`${url}/_next/static/a.js`).then((r) => r.text());
    await fetch(`${url}/page`).then((r) => r.text());
    server.close();
    await sdk.flush();
    expect(spans().filter((s) => s['kind'] === 2).map((s) => s['name'])).toEqual(['GET /page']);
  });
});

describe('scopeFromRequest', () => {
  it('takes the device from the request and hands back nothing of the scope', () => {
    const c = start();
    sdk.enterScope(() => {
      expect(sdk.scopeFromRequest({ headers: { baggage: 'tasalio.device_id=d-1' } })).toBeUndefined();
      expect(c.scope().device).toBe('d-1');
    });
  });
});

describe('outgoing fetch', () => {
  it('a fetch taken before init still sends a CLIENT span and the trace', async () => {
    const early = globalThis.fetch;
    const seen: (string | undefined)[] = [];
    const { server, url } = await listen((req, res) => (seen.push(req.headers.traceparent as string | undefined), res.end('ok')));
    start();
    await sdk.enterScope(() => early(`${url}/down`).then((r) => r.text()));
    await sdk.flush();
    server.close();
    expect(seen[0]).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(spans().find((s) => s['kind'] === 3)!['name']).toBe('GET');
  });
});

describe('the Node transport', () => {
  it('goes through HTTP_PROXY, and straight past it for NO_PROXY hosts', async () => {
    const proxied: string[] = [];
    const proxy = await listen((req, res) => (proxied.push(req.url ?? ''), req.resume().on('end', () => res.writeHead(202).end('{}'))));
    process.env['HTTP_PROXY'] = proxy.url;
    try {
      const c = sdk.init({ key: 'tsl_sk_test', host: 'http://ingest.invalid', processHandlers: false, contextLines: 0, traces: false });
      sdk.track('via proxy', {}, { userId: 'u1' });
      expect(await c.flush()).toBe(true);
      expect(proxied).toContain('http://ingest.invalid/v1/batch');
      await c.close(0);
      delete (globalThis as { __tasalio_node__?: unknown }).__tasalio_node__;
      process.env['NO_PROXY'] = 'ingest.invalid';
      const direct = sdk.init({ key: 'tsl_sk_test', host: 'http://ingest.invalid', processHandlers: false, contextLines: 0, traces: false, requestTimeoutMs: 2000 });
      proxied.length = 0;
      sdk.track('direct', {}, { userId: 'u1' });
      expect(await direct.flush()).toBe(false);
      expect(proxied).toEqual([]);
    } finally {
      delete process.env['HTTP_PROXY'];
      delete process.env['NO_PROXY'];
      proxy.server.close();
    }
  });

  it('gzips with node:zlib', async () => {
    const c = start();
    expect(gunzipSync((await c.zip('a'.repeat(2000)))!).toString()).toBe('a'.repeat(2000));
  });

  it('holds at most 16 MiB, dropping the oldest events first', () => {
    const c = sdk.init({ key: 'tsl_sk_test', host: 'https://ingest.test', transport: () => new Promise(() => {}), processHandlers: false, contextLines: 0, flushAt: 1e9 });
    for (let i = 0; i < 40; i++) sdk.track('big', { blob: 'x'.repeat(1_000_000) }, { userId: 'u1' });
    expect(c.d!.bytes).toBeLessThanOrEqual(16 * 1024 * 1024);
    expect(c.d!.size).toBeGreaterThan(10);
  });
});

describe('serverless flush', () => {
  it('does nothing on a long-running server, waits on serverless platforms, and goes through waitUntil when there is one', async () => {
    start();
    sdk.track('a', {}, { userId: 'u1' });
    await sdk.flushIfServerless();
    expect(events()).toEqual([]);
    process.env['AWS_LAMBDA_FUNCTION_NAME'] = 'fn';
    try {
      await sdk.flushIfServerless();
    } finally {
      delete process.env['AWS_LAMBDA_FUNCTION_NAME'];
    }
    expect(events()).toHaveLength(1);
    const later: Promise<unknown>[] = [];
    sdk.track('b', {}, { userId: 'u1' });
    await sdk.flushIfServerless({ waitUntil: (p) => later.push(p) });
    await Promise.all(later);
    expect(events()).toHaveLength(2);
  });

  it('a streamed body ends the span when it is done, then flushes', async () => {
    start();
    const later: Promise<unknown>[] = [];
    let push!: (s: string | null) => void;
    const body = new ReadableStream<Uint8Array>({ start: (ctl) => void (push = (s) => (s === null ? ctl.close() : ctl.enqueue(new TextEncoder().encode(s)))) });
    const handler = sdk.withTasalio(async () => new Response(body));
    const res = await handler(new Request('https://app.test/stream'), { waitUntil: (p: Promise<unknown>) => later.push(p) });
    push('a');
    await new Promise((r) => setTimeout(r, 20));
    expect(sdk.getClient()!.d!.routes.find((r) => r.path === '/v1/traces')!.q).toHaveLength(0);
    push(null);
    expect(await res.text()).toBe('a');
    await Promise.all(later);
    expect(spans().map((s) => s['name'])).toEqual(['GET /stream']);
  });
});

it('context lines come from source files only, never a .env or minified file a stack names', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'tsl-ctx-'));
  for (const f of ['.env', 'a.min.js', 'ok.js']) writeFileSync(join(dir, f), 'line one\nline two\n');
  sdk.init({ key: 'tsl_sk_test', host: 'https://ingest.test', transport, processHandlers: false });
  const error = new Error('forged');
  error.stack = `Error: forged\n    at a (${join(dir, '.env')}:1:1)\n    at b (${join(dir, 'a.min.js')}:2:1)\n    at c (${join(dir, 'ok.js')}:2:1)`;
  sdk.captureException(error);
  await sdk.flush();
  const frames = (sent.find((s) => s.path === '/v1/errors')!.body['errors'] as { exceptions: { stack: { file: string; context_line?: string }[] }[] }[])[0]!.exceptions[0]!.stack;
  expect(frames.map((f) => [f.file.split(/[\\/]/).pop(), f.context_line])).toEqual([
    ['ok.js', 'line two'],
    ['a.min.js', undefined],
    ['.env', undefined],
  ]);
});

describe('a failing ingest never reaches the app', () => {
  const faults: Record<string, (req: http.IncomingMessage, res: http.ServerResponse) => void> = {
    slow: () => {},
    '500': (_q, res) => res.writeHead(500).end('{}'),
    '429': (_q, res) => res.writeHead(429, { 'Retry-After': '60' }).end('{}'),
    '413': (_q, res) => res.writeHead(413).end(),
    reset: (req) => req.socket.destroy(),
    garbage: (req) => req.socket.end('HTTP/1.1 ???\r\n\r\n\u0000ÿ'),
  };
  const app = () =>
    listen((req, res) => {
      sdk.track('hit', {}, { userId: 'u1' });
      sdk.logger.info('hit');
      if (req.url === '/error') {
        sdk.captureException(new Error('app error'));
        return void res.writeHead(500).end('no');
      }
      res.end('ok');
    });
  const drive = async (url: string) => {
    const statuses: number[] = [];
    const times: number[] = [];
    for (let i = 0; i < 40; i++) {
      const t = performance.now();
      statuses.push((await fetch(`${url}/${i % 4 ? 'ok' : 'error'}`).then(async (r) => (await r.text(), r.status))));
      times.push(performance.now() - t);
    }
    return { statuses, median: times.sort((a, b) => a - b)[20]! };
  };

  it.each([['down'], ...Object.keys(faults).map((k) => [k])])('ingest %s: same statuses, latency within 5 ms', async (fault) => {
    const bare = await app();
    const before = await drive(bare.url);
    bare.server.close();
    const ingest = await listen((req, res) => faults[fault]?.(req, res));
    const host = fault === 'down' ? 'http://127.0.0.1:9' : ingest.url;
    const c = sdk.init({ key: 'tsl_sk_test', host, processHandlers: false, contextLines: 0, flushAt: 1, requestTimeoutMs: 10_000 });
    const withSdk = await app();
    const after = await drive(withSdk.url);
    withSdk.server.close();
    expect(after.statuses).toEqual(before.statuses);
    expect(after.median).toBeLessThan(before.median + 5);
    await c.close(300);
    ingest.server.closeAllConnections();
    ingest.server.close();
  });
});

it('withTasalio inside a request the http integration opened adds no second scope or span', async () => {
  start();
  const handler = sdk.withTasalio(async () => new Response('inner'));
  const { server, url } = await listen(async (_req, res) => res.end(await (await handler(new Request('https://app.test/inner'))).text()));
  expect(await (await fetch(`${url}/outer`)).text()).toBe('inner');
  server.close();
  await sdk.flush();
  expect(spans().filter((s) => s['kind'] === 2).map((s) => s['name'])).toEqual(['GET /outer']);
});

describe('the release from the environment', () => {
  const release = (vars: Record<string, string>) => withEnv({}, (name) => vars[name] || undefined).release;

  it('reads spec section 23 in its order, skipping empty values and unexpanded names', () => {
    expect(release({ GITHUB_SHA: 'gh', HEROKU_BUILD_COMMIT: 'heroku' })).toBe('heroku');
    expect(release({ CI_COMMIT_SHA: 'main', CI_MERGE_REQUEST_SOURCE_BRANCH_SHA: 'mr' })).toBe('mr');
    expect(release({ GIT_COMMIT: 'generic', BUILDKITE_COMMIT: 'bk' })).toBe('bk');
    expect(release({ SOURCE_VERSION: ' ', GIT_COMMIT: 'GIT_COMMIT', BUILD_VCS_NUMBER: 'tc' })).toBe('tc');
    expect(release({ FLY_IMAGE_REF: 'registry.fly.io/app:x' })).toBeUndefined();
    expect(withEnv({ release: 'code' }, () => 'env').release).toBe('code');
  });
});

it('console capture prints like console: placeholders, objects scrubbed and bounded, an Error with its stack', async () => {
  sdk.init({ key: 'tsl_sk_test', host: 'https://ingest.test', transport, processHandlers: false, contextLines: 0, captureConsole: true });
  console.warn('signed in %s', 'u1', { password: 'hunter2', deep: { a: { b: { c: 'gone' } } } }, new Error('boom'));
  await sdk.flush();
  const logs = sent.filter((s) => s.path === '/v1/logs').flatMap((s) => (s.body as { resourceLogs: { scopeLogs: { logRecords: { body: { stringValue: string } }[] }[] }[] }).resourceLogs[0]!.scopeLogs[0]!.logRecords);
  const line = logs[0]!.body.stringValue;
  expect(line).toMatch(/^signed in u1 \{ password: '\[Filtered\]', deep: \{ a: \{ b: '\[Object\]' \} \} \} Error: boom\n    at /);
});


it('a log body or object attribute cut at its limit never splits a character', async () => {
  start();
  const obj = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${String(i).padStart(2, '0')}`, '😀'.repeat(63)]));
  sdk.logger.info('a'.repeat(32_767) + '😀', { obj });
  await sdk.flush();
  const record = sent.filter((s) => s.path === '/v1/logs').flatMap((s) => (s.body as { resourceLogs: { scopeLogs: { logRecords: Record<string, unknown>[] }[] }[] }).resourceLogs[0]!.scopeLogs[0]!.logRecords)[0]!;
  const body = (record['body'] as { stringValue: string }).stringValue;
  const attribute = (attr(record, 'obj') as { stringValue: string }).stringValue;
  expect([body.isWellFormed(), attribute.isWellFormed()]).toEqual([true, true]);
  expect(Buffer.byteLength(body)).toBe(32_767);
});

it("span and log attributes go through redactedKeys, except the record's own user.id, session.id and device.id", async () => {
  start();
  const given = { 'user.id': 'u1', 'session.id': 's1', 'device.id': 'd1', api_token: 'secret', note: 'ok' };
  sdk.startSpan('explicit', () => sdk.logger.info('explicit', given), { attributes: given });
  await sdk.enterScope(async () => {
    sdk.scopeFromRequest({ headers: { baggage: 'tasalio.session_id=s9,tasalio.device_id=d9' } });
    sdk.setUser('u9');
    sdk.startSpan('scoped', () => sdk.logger.info('scoped', { session: 'x' }), { attributes: { session: 'x' } });
  });
  await sdk.flush();
  const logs = sent.filter((s) => s.path === '/v1/logs').flatMap((s) => (s.body as { resourceLogs: { scopeLogs: { logRecords: Record<string, unknown>[] }[] }[] }).resourceLogs[0]!.scopeLogs[0]!.logRecords);
  const pick = (r: Record<string, unknown>, keys: string[]) => keys.map((k) => (attr(r, k) as { stringValue?: string } | undefined)?.stringValue);
  for (const r of [spans().find((s) => s['name'] === 'explicit')!, logs.find((l) => (l['body'] as { stringValue: string }).stringValue === 'explicit')!])
    expect(pick(r, ['user.id', 'session.id', 'device.id', 'api_token', 'note'])).toEqual(['u1', 's1', 'd1', '[Filtered]', 'ok']);
  for (const r of [spans().find((s) => s['name'] === 'scoped')!, logs.find((l) => (l['body'] as { stringValue: string }).stringValue === 'scoped')!])
    expect(pick(r, ['user.id', 'session.id', 'device.id', 'session'])).toEqual(['u9', 's9', 'd9', '[Filtered]']);
});

it('a heartbeat exit code outside 0-255, not an integer, or missing (killed by a signal) is a failure', async () => {
  const paths: string[] = [];
  sdk.init({ key: 'tsl_sk_test', host: 'https://ingest.test', processHandlers: false, contextLines: 0, transport: async (url: string) => (paths.push(new URL(url).pathname), new Response(null, { status: 202 })) });
  for (const code of [0, 3, 255, -1, 256, 1.5, NaN, null]) await sdk.checkIn('tok', code as number);
  expect(paths.filter((p) => p.startsWith('/v1/check-ins/')).map((p) => p.slice('/v1/check-ins/tok'.length))).toEqual(['/0', '/3', '/255', '/fail', '/fail', '/fail', '/fail', '/fail']);
});

it('withHeartbeat never waits on its pings; flush sends them in order', async () => {
  const pings: string[] = [];
  sdk.init({
    key: 'tsl_sk_test', host: 'https://ingest.test', processHandlers: false, contextLines: 0,
    transport: async (url: string) => {
      const path = new URL(url).pathname;
      if (path.startsWith('/v1/check-ins/')) await new Promise((r) => setTimeout(r, 1000));
      pings.push(path);
      return new Response(null, { status: 202 });
    },
  });
  const t = performance.now();
  expect(await sdk.withHeartbeat('tok', () => 7)).toBe(7);
  expect(performance.now() - t).toBeLessThan(200);
  await sdk.flush();
  expect(pings.filter((p) => p.startsWith('/v1/check-ins/'))).toEqual(['/v1/check-ins/tok/start', '/v1/check-ins/tok']);
});

it("console capture runs the app's console first, and a throwing inspect.custom never stops capture", async () => {
  const real = console.log;
  const printed: unknown[][] = [];
  console.log = (...a: unknown[]) => {
    printed.push(a);
    format(...a);
  };
  try {
    sdk.init({ key: 'tsl_sk_test', host: 'https://ingest.test', transport, processHandlers: false, contextLines: 0, captureConsole: true });
    const bad = Object.assign(new Error('x'), { [inspect.custom]: () => { throw new Error('inspect'); } });
    expect(() => console.log(bad)).toThrow('inspect');
    expect(printed).toHaveLength(1);
    console.log('after');
    await sdk.flush();
    const logs = sent.filter((s) => s.path === '/v1/logs').flatMap((s) => (s.body as { resourceLogs: { scopeLogs: { logRecords: { body: { stringValue: string } }[] }[] }[] }).resourceLogs[0]!.scopeLogs[0]!.logRecords);
    expect(logs.map((l) => l.body.stringValue)).toContain('after');
  } finally {
    await sdk.getClient()?.close(0);
    console.log = real;
  }
});

it('the edge build does no I/O and starts no timer at init; it reads its config inside the first request', async () => {
  const edge = await import('../src/edge');
  const paths: string[] = [];
  const timers = vi.spyOn(globalThis, 'setTimeout');
  try {
    const c = edge.init({ key: 'tsl_sk_test', host: 'https://ingest.test', transport: async (url: string) => (paths.push(new URL(url).pathname), new Response('{}')) });
    expect([paths, timers.mock.calls.length]).toEqual([[], 0]);
    timers.mockRestore();
    await edge.withTasalio(async () => new Response('ok'))(new Request('https://w.test/'));
    await c.ready;
    expect(paths).toContain('/v1/config');
  } finally {
    timers.mockRestore();
    await edge.close(0);
    delete (globalThis as { __tasalio_edge__?: unknown }).__tasalio_edge__;
  }
});

it('a context line cut at its limit never splits a character', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const file = join(mkdtempSync(join(tmpdir(), 'tsl-ctx-')), 'app.js');
  const long = 'a'.repeat(255) + '😀'.repeat(10);
  writeFileSync(file, `${long}\n${long}\n${long}`);
  sdk.init({ key: 'tsl_sk_test', host: 'https://ingest.test', transport, processHandlers: false });
  sdk.captureException(Object.assign(new Error('x'), { stack: `Error: x\n    at f (${file}:2:1)` }));
  await sdk.flush();
  const frame = (sent.find((s) => s.path === '/v1/errors')!.body['errors'] as { exceptions: { stack: { pre_context: string[]; context_line: string; post_context: string[] }[] }[] }[])[0]!.exceptions[0]!.stack[0]!;
  const lines = [...frame.pre_context, frame.context_line, ...frame.post_context];
  expect(lines.map((l) => l.isWellFormed())).toEqual([true, true, true]);
  expect(lines.map((l) => Buffer.byteLength(l))).toEqual([255, 255, 255]);
});

it("spans through the OpenTelemetry exporter go through redactedKeys, keeping the span's own user.id, session.id and device.id", async () => {
  const bodies: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (b: Buffer) => chunks.push(b)).on('end', () => {
      const raw = Buffer.concat(chunks);
      if (req.url === '/v1/traces') bodies.push((req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw).toString());
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { createRequire } = await import('node:module');
  const api = createRequire(createRequire(import.meta.url).resolve('@opentelemetry/sdk-node'))('@opentelemetry/api') as typeof import('@opentelemetry/api');
  sdk.init({ key: 'tsl_sk_test', host: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, transport, processHandlers: false, contextLines: 0, traces: false, redactedKeys: ['internal_code'] });
  const { register } = await import('../src/otel');
  const otel = await register({ instrumentations: [] });
  try {
    api.trace.getTracer('t').startSpan('job', { attributes: { 'user.id': 'u1', 'session.id': 's1', 'device.id': 'd1', api_token: 't', internal_code: 'c', route: '/a' } }).end();
  } finally {
    await otel.shutdown();
    server.close();
  }
  const span = JSON.parse(bodies[0]!).resourceSpans[0].scopeSpans[0].spans[0] as { attributes: { key: string; value: { stringValue: string } }[] };
  expect(Object.fromEntries(span.attributes.map((a) => [a.key, a.value.stringValue]))).toEqual({ 'user.id': 'u1', 'session.id': 's1', 'device.id': 'd1', api_token: '[Filtered]', internal_code: '[Filtered]', route: '/a' });
});

it("logs through the OpenTelemetry exporter go through redactedKeys, keeping the record's own user.id, session.id and device.id", async () => {
  const bodies: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (b: Buffer) => chunks.push(b)).on('end', () => {
      const raw = Buffer.concat(chunks);
      if (req.url === '/v1/logs') bodies.push((req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw).toString());
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { createRequire } = await import('node:module');
  const { logs } = createRequire(createRequire(import.meta.url).resolve('@opentelemetry/sdk-node'))('@opentelemetry/api') as typeof import('@opentelemetry/api');
  sdk.init({ key: 'tsl_sk_test', host: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, transport, processHandlers: false, contextLines: 0, traces: false, redactedKeys: ['internal_code'] });
  const { register } = await import('../src/otel');
  // The OpenTelemetry API keeps the first global provider, and an earlier register() set one.
  logs.disable();
  const otel = await register({ instrumentations: [] });
  try {
    logs.getLogger('t').emit({ body: 'charged', attributes: { 'user.id': 'u1', 'session.id': 's1', 'device.id': 'd1', api_token: 't', internal_code: 'c', route: '/a' } });
  } finally {
    await otel.shutdown();
    server.close();
  }
  const record = JSON.parse(bodies[0]!).resourceLogs[0].scopeLogs[0].logRecords[0] as { attributes: { key: string; value: { stringValue: string } }[] };
  expect(Object.fromEntries(record.attributes.map((a) => [a.key, a.value.stringValue]))).toEqual({ 'user.id': 'u1', 'session.id': 's1', 'device.id': 'd1', api_token: '[Filtered]', internal_code: '[Filtered]', route: '/a' });
});
