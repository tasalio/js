import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import net from 'node:net';
import { gunzipSync } from 'node:zlib';
import { request as namedRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { format, inspect } from 'node:util';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import winston from 'winston';
import * as sdk from '../src/index';
import { expressErrorHandler } from '../src/express';
import { tasalio as honoMiddleware } from '../src/hono';
import { TasalioExceptionFilter } from '../src/nest';
import { identityProcessor } from '../src/otel';
import release from '../../../spec/fixtures/release.json';
import responses from '../../../spec/fixtures/responses.json';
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
    expect(error.request).toMatchObject({ method: 'GET', url: '/api/users/:id' });
    const span = spans().find((s) => s['kind'] === 2)!;
    expect(span['name']).toBe('GET /api/users/:id');
    expect(attr(span, 'url.path')).toEqual({ stringValue: '/api/users/:id' });
  });

  it('with no route, the span and the error carry the path with ids and tokens as *, and only the safe request headers', async () => {
    start();
    const server = http.createServer((_req, res) => (sdk.captureException(new Error('no route')), res.end('ok')));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    const headers = { 'X-Api-Key': 'k_live_1', 'CF-Connecting-IP': '203.0.113.7', Cookie: 'sessionid=s1' };
    await new Promise<void>((r) => http.get(`http://127.0.0.1:${port}/reset/tsl_sk_8f3a9c2e1b7d4f60/u/dana%40example.com?token=abc`, { headers }, (res) => res.resume().on('end', r)));
    server.close();
    await sdk.flush();
    const error = (sent.find((s) => s.path === '/v1/errors')!.body['errors'] as { request: unknown }[])[0]!;
    expect(error.request).toEqual({ method: 'GET', url: '/reset/*/u/*', headers: { host: `127.0.0.1:${port}` } });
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
    g['Netlify'] = { context: { waitUntil: () => calls.push('netlify') } };
    waitUntil([])!(Promise.resolve());
    delete g['Netlify'];
    expect(calls).toEqual(['ctx', 'supabase', 'vercel', 'netlify']);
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
    expect((sent.find((s) => s.path === '/v1/errors')!.body['errors'] as { request: unknown }[])[0]!.request).toMatchObject({ method: 'GET', url: '/a' });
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

describe('traceMeta', () => {
  it('prints the request trace and identity, escaped, and nothing outside a request', () => {
    start();
    expect(sdk.traceMeta()).toBe('');
    sdk.enterScope(() => {
      sdk.scopeFromRequest({ headers: { traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01', baggage: "tasalio.device_id=d'1,tasalio.session_id=s1" } });
      const s = sdk.getClient()!.scope().trace.s;
      expect(sdk.traceMeta()).toBe(`<meta name="traceparent" content="00-4bf92f3577b34da6a3ce929d0e0e4736-${s}-01">\n<meta name="baggage" content="tasalio.device_id=d&#39;1,tasalio.session_id=s1">`);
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

describe('release.json', () => {
  for (const c of release.cases as { name: string; env: Record<string, string>; options?: object; release: string | null }[])
    it(c.name, () => expect(withEnv(c.options ?? {}, (name) => c.env[name] || undefined)['release'] ?? null).toBe(c.release));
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

const TOKEN = '0123456789abcdef0123456789abcdef';

it('a token ping carries its exit code; one outside 1-255, not an integer, or missing (killed by a signal) is a failure, and 0 a finish', async () => {
  const paths: string[] = [];
  sdk.init({ key: 'tsl_sk_test', host: 'https://ingest.test', processHandlers: false, sourceContextLines: 0, transport: async (url: string) => (paths.push(new URL(url).pathname), new Response(null, { status: 202 })) });
  for (const code of [0, 3, 255, -1, 256, 1.5, NaN, null]) await sdk.checkIn(TOKEN, code as number);
  expect(paths.filter((p) => p.startsWith('/v1/check-ins/')).map((p) => p.slice(`/v1/check-ins/${TOKEN}`.length))).toEqual(['', '/3', '/255', '/fail', '/fail', '/fail', '/fail', '/fail']);
});

it('withHeartbeat never waits on its pings; flush sends them in order', async () => {
  const pings: string[] = [];
  sdk.init({
    key: 'tsl_sk_test', host: 'https://ingest.test', processHandlers: false, sourceContextLines: 0,
    transport: async (url: string) => {
      const path = new URL(url).pathname;
      if (path.startsWith('/v1/check-ins/')) await new Promise((r) => setTimeout(r, 1000));
      pings.push(path);
      return new Response(null, { status: 202 });
    },
  });
  const t = performance.now();
  expect(await sdk.withHeartbeat(TOKEN, () => 7)).toBe(7);
  expect(performance.now() - t).toBeLessThan(200);
  await sdk.flush();
  expect(pings.filter((p) => p.startsWith('/v1/check-ins/'))).toEqual([`/v1/check-ins/${TOKEN}/start`, `/v1/check-ins/${TOKEN}`]);
});

it('past 100 check-ins waiting the newest is dropped, so a start already queued keeps its finish', async () => {
  const handles: string[] = [];
  const warned: string[] = [];
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  sdk.init({
    key: 'tsl_sk_test', host: 'https://ingest.test', processHandlers: false, sourceContextLines: 0, logger: { warn: (m: string) => warned.push(m) },
    transport: async (url: string, init: RequestInit) => {
      if (!url.endsWith('/v1/check-ins')) return new Response('{}');
      await gate;
      handles.push(JSON.parse(String(init.body)).handle);
      return new Response('{"ok":true}');
    },
  });
  const results = Array.from({ length: 103 }, (_, i) => sdk.checkIn(`job-${i}`));
  open();
  expect((await Promise.all(results)).filter(Boolean)).toHaveLength(100);
  expect(handles).toEqual(Array.from({ length: 100 }, (_, i) => `job-${i}`));
  expect(warned.join()).toMatch(/100 check-ins waiting/);
});

it('scheduler hooks check in only the jobs the app gave a handle, with the job\'s schedule', async () => {
  const sentIns: Record<string, unknown>[] = [];
  const warned: string[] = [];
  sdk.init({
    key: 'tsl_sk_test', host: 'https://ingest.test', processHandlers: false, sourceContextLines: 0, logger: { warn: (m: string) => warned.push(m) },
    transport: async (url: string, init: RequestInit) => (url.endsWith('/v1/check-ins') && sentIns.push(JSON.parse(String(init.body))), new Response('{"ok":true}')),
  });
  const jobs: (() => unknown)[] = [];
  const handles = { 'Nightly Sync!': 'nightly-sync', poller: 'poller', digest: 'weekly-digest', backup: 'backup' };
  const cron = sdk.instrumentCron({ schedule: (_expr: string, fn: () => unknown) => void jobs.push(fn) }, handles);
  cron.schedule('0 3 * * *', () => 'synced', { name: 'Nightly Sync!', timezone: 'Europe/Amsterdam' } as never);
  cron.schedule('*/10 * * * * *', () => 'polled', { name: 'poller' } as never);
  cron.schedule('* * * * *', () => 'unnamed');
  cron.schedule('5 * * * *', () => 'no handle', { name: 'cache warmer' } as never);
  const CronJob = sdk.instrumentCronJob({ from: (p: { onTick: () => unknown }) => void jobs.push(p.onTick) }, handles);
  CronJob.from({ name: 'digest', cronTime: '0 0 9 * * 1', timeZone: 'UTC', onTick: () => 'digested' } as never);
  const schedule = sdk.instrumentNodeSchedule({ scheduleJob: (...a: unknown[]) => void jobs.push(a[a.length - 1] as () => unknown) }, handles);
  schedule.scheduleJob('backup', { rule: '30 2 * * *', tz: 'Europe/Amsterdam' }, () => 'backed up');
  schedule.scheduleJob('15 * * * *', () => 'no name');
  const results: unknown[] = [];
  for (const j of jobs) results.push(await j());
  expect(results).toEqual(['synced', 'polled', 'unnamed', 'no handle', 'digested', 'backed up', 'no name']);
  await sdk.flush();
  expect(sentIns.map((c) => [c['handle'], c['status']])).toEqual([
    ['nightly-sync', 'start'], ['nightly-sync', 'ok'], ['weekly-digest', 'start'], ['weekly-digest', 'ok'], ['backup', 'start'], ['backup', 'ok'],
  ]);
  expect(sentIns.filter((c) => c['status'] === 'start').map((c) => c['monitor'])).toEqual([
    { name: 'Nightly Sync!', schedule: '0 3 * * *', timezone: 'Europe/Amsterdam' },
    { name: 'digest', schedule: '0 9 * * 1', timezone: 'UTC' },
    { name: 'backup', schedule: '30 2 * * *', timezone: 'Europe/Amsterdam' },
  ]);
  expect(typeof sentIns[1]!['durationMs']).toBe('number');
  expect(warned.join()).toMatch(/poller.*more often than once a minute/);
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

it('with register() and no incoming traceparent, an error joins the OpenTelemetry SERVER span, the only SERVER span sent', async () => {
  const bodies: string[] = [];
  const ingest = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (b: Buffer) => chunks.push(b)).on('end', () => {
      const raw = Buffer.concat(chunks);
      if (req.url === '/v1/traces') bodies.push((req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw).toString());
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
  });
  await new Promise<void>((r) => ingest.listen(0, '127.0.0.1', r));
  const { createRequire } = await import('node:module');
  const { HttpInstrumentation } = createRequire(createRequire(import.meta.url).resolve('@opentelemetry/auto-instrumentations-node'))('@opentelemetry/instrumentation-http');
  const api = await import('@opentelemetry/api');
  sdk.init({ key: 'tsl_sk_test', host: `http://127.0.0.1:${(ingest.address() as AddressInfo).port}`, transport, processHandlers: false, contextLines: 0 });
  const { register } = await import('../src/otel');
  // The OpenTelemetry API keeps the first global provider and context manager, and an earlier register() set them.
  api.trace.disable();
  api.context.disable();
  const instrumentation = new HttpInstrumentation();
  const otel = await register({ instrumentations: [instrumentation] });
  // OpenTelemetry patches a module as it is required, as an app's own http is after register().
  createRequire(import.meta.url)('node:http');
  const app = http.createServer((_req, res) => (sdk.captureException(new Error('boom')), res.end('ok')));
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
  try {
    await (await fetch(`http://127.0.0.1:${(app.address() as AddressInfo).port}/x`)).text();
    await sdk.flush();
  } finally {
    instrumentation.disable();
    await otel.shutdown();
    app.close();
    ingest.close();
  }
  const server = bodies.flatMap((b) => JSON.parse(b).resourceSpans.flatMap((r: { scopeSpans: { spans: { kind: number; traceId: string }[] }[] }) => r.scopeSpans.flatMap((s) => s.spans))).filter((s: { kind: number }) => s.kind === 2);
  const error = (sent.find((s) => s.path === '/v1/errors')!.body['errors'] as { trace_id: string }[])[0]!;
  expect(server).toHaveLength(1);
  expect(error.trace_id).toBe(server[0].traceId);
  expect(spans().filter((s) => s['kind'] === 2)).toEqual([]);
});

describe('logger hooks (spec section 9)', () => {
  type Record_ = { body: { stringValue: string }; severityText: string; severityNumber: number; traceId: string; attributes: { key: string; value: Record<string, unknown> }[] };
  const logs = () => sent.filter((s) => s.path === '/v1/logs').flatMap((s) => (s.body as { resourceLogs: { scopeLogs: { logRecords: Record_[] }[] }[] }).resourceLogs[0]!.scopeLogs[0]!.logRecords);
  const line = (body: string) => logs().find((l) => l.body.stringValue === body)!;

  it('pino, in the app\'s process: bindings and the merged object as attributes, its own level names, the trace of the unit of work, an err reported once', async () => {
    start();
    const logger = pino({ level: 'trace', customLevels: { audit: 35 } }, sdk.pinoStream());
    logger.debug('below logLevel');
    logger.child({ module: 'billing' }).info({ orderId: 7, password: 'hunter2' }, 'paid');
    logger.audit('exported');
    logger.error(new Error('db down'));
    const trace = sdk.startSpan('work', () => (logger.warn('in a span'), sdk.getClient()!.scope().trace.t));
    await sdk.flush();
    expect(logs().map((l) => [l.body.stringValue, l.severityText, l.severityNumber])).toEqual([['paid', 'info', 9], ['exported', 'audit', 9], ['db down', 'error', 17], ['in a span', 'warn', 13]]);
    expect(Object.fromEntries(line('paid').attributes.map((a) => [a.key, Object.values(a.value)[0]]))).toEqual({ module: 'billing', orderId: '7', password: '[Filtered]' });
    expect(attr(line('db down') as never, 'exception.type')).toEqual({ stringValue: 'Error' });
    expect(line('in a span').traceId).toBe(trace);
    const errors = sent.filter((s) => s.path === '/v1/errors').flatMap((s) => s.body['errors'] as { mechanism: { type: string }; exceptions: { value: string }[] }[]);
    expect(errors.map((e) => [e.exceptions[0]!.value, e.mechanism.type])).toEqual([['db down', 'logger']]);
  });

  it('pino as one of multistream\'s streams', async () => {
    start();
    pino({}, pino.multistream([{ stream: { write() {} } }, { stream: sdk.pinoStream() }])).info({ a: 1 }, 'both');
    await sdk.flush();
    expect(attr(line('both') as never, 'a')).toEqual({ intValue: '1' });
  });

  it('winston: metadata as attributes, its level names, and an end that waits for the flush', async () => {
    start();
    const transport = sdk.winstonTransport();
    const logger = winston.createLogger({ level: 'silly', levels: winston.config.syslog.levels, transports: [transport] });
    logger.notice('rotated', { files: 3, api_key: 'k-123456' });
    logger.crit('disk full', { error: new Error('ENOSPC') });
    logger.debug('below logLevel');
    await new Promise((done) => (transport.on('finish', done), logger.end()));
    expect(logs().map((l) => [l.body.stringValue, l.severityText, l.severityNumber])).toEqual([['rotated', 'notice', 10], ['disk full', 'crit', 18]]);
    expect(attr(line('rotated') as never, 'api_key')).toEqual({ stringValue: '[Filtered]' });
    expect(attr(line('disk full') as never, 'exception.message')).toEqual({ stringValue: 'ENOSPC' });
    expect(sent.filter((s) => s.path === '/v1/errors')).toHaveLength(1);
  });

  it('captureConsole takes the methods it is given', async () => {
    const real = { log: console.log, error: console.error };
    console.log = console.error = () => {};
    try {
      sdk.init({ key: 'tsl_sk_test', host: 'https://ingest.test', transport, processHandlers: false, sourceContextLines: 0, captureConsole: ['error'] });
      console.log('chatter');
      console.error('failed');
      await sdk.flush();
      await sdk.close();
    } finally {
      Object.assign(console, real);
    }
    expect(logs().map((l) => l.body.stringValue)).toEqual(['failed']);
  });
});

describe('the node transport on a real socket (spec section 15.2)', () => {
  type Row = { name: string; fault?: string; ms?: number; action: string; wait: unknown };
  /** The spec's mock ingest fault modes, played by a server of our own. */
  const faulty = async () => {
    const script: { fault: string; ms?: number }[] = [];
    const sockets = new Set<net.Socket>();
    let batches = 0;
    const server = http.createServer((req, res) => {
      req.resume().on('end', () => {
        // The config answer closes its connection, so the first batch opens one of its own.
        if (req.url !== '/v1/batch') return void res.writeHead(200, { 'content-type': 'application/json', connection: 'close' }).end('{}');
        batches++;
        const { fault, ms } = script.shift() ?? { fault: '' };
        const socket = req.socket;
        if (fault === 'hang') return;
        if (fault === 'reset') return socket.resetAndDestroy();
        if (fault === 'garbage') return void socket.end('\0\x7fnot http at all\r\n\r\n');
        if (fault === 'drip') {
          const bytes = [...'HTTP/1.1 202 Accepted\r\ncontent-length: 2\r\n\r\n{}'];
          const t = setInterval(() => (bytes.length && !socket.destroyed ? socket.write(bytes.shift()!) : clearInterval(t)), ms ?? 1000);
          return;
        }
        if (fault === 'headers-then-stall') return void res.writeHead(202, { 'content-type': 'application/json', 'content-length': '1024' }).flushHeaders();
        if (fault === 'close-idle-sockets') res.on('finish', () => setTimeout(() => socket.destroy(), ms ?? 100));
        res.writeHead(202, { 'content-type': 'application/json' }).end('{"received":1,"rejected":0,"errors":[]}');
      });
    });
    const front = net.createServer({ pauseOnConnect: true }, (socket) => {
      sockets.add(socket);
      const i = script.findIndex((r) => r.fault === 'slow-accept');
      setTimeout(() => (server.emit('connection', socket), socket.resume()), i < 0 ? 0 : (script.splice(i, 1)[0]!.ms ?? 5000)).unref();
    });
    await new Promise<void>((r) => front.listen(0, '127.0.0.1', r));
    const stop = () => (sockets.forEach((s) => s.destroy()), front.close());
    return { script, host: `http://127.0.0.1:${(front.address() as AddressInfo).port}`, batches: () => batches, sockets, stop };
  };

  for (const row of (responses.cases as Row[]).filter((r) => r.fault))
    it(`${row.name} (${row.fault})`, async () => {
      const ingest = await faulty();
      const { client, track, flush } = sdk.createClient({ key: 'tsl_sk_test', host: ingest.host, requestTimeoutMs: 400, logger: {} });
      await client.ready;
      try {
        if (row.fault === 'close-idle-sockets') {
          // The first answer arrives; the server then closes the idle socket, and the next send still lands.
          ingest.script.push({ fault: row.fault, ms: 20 });
          track('first');
          expect(await flush()).toBe(true);
          await new Promise((r) => setTimeout(r, 60));
          track('second');
          expect(await flush()).toBe(true);
          return;
        }
        ingest.script.push({ fault: row.fault!, ms: row.ms });
        track('kept');
        const started = performance.now();
        expect(await flush()).toBe(false);
        expect(performance.now() - started).toBeLessThan(400 + 250);
        expect([row.action, row.wait, client.d!.size]).toEqual(['retry', 'escalating', 1]);
      } finally {
        await client.close(0);
        ingest.stop();
      }
    });

  it('a reused connection that resets before any response byte is sent again at once, on a new connection, outside the retry budget', async () => {
    const ingest = await faulty();
    const { client, track, flush } = sdk.createClient({ key: 'tsl_sk_test', host: ingest.host, requestTimeoutMs: 2000, logger: {} });
    await client.ready;
    track('first');
    expect(await flush()).toBe(true);
    ingest.script.push({ fault: 'reset' });
    track('second');
    expect(await flush()).toBe(true);
    expect([ingest.batches(), ingest.sockets.size]).toEqual([3, 3]);
    await client.close(0);
    ingest.stop();
  });
});

describe('framework traps (spec section 13.1)', () => {
  const errors = () => sent.filter((s) => s.path === '/v1/errors').flatMap((s) => s.body['errors'] as Record<string, unknown>[]);

  it('2,000 requests through a wrapped handler and a middleware run at a constant stack depth, with the request body unread', async () => {
    start();
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = Infinity;
    const depths: number[] = [];
    let read = false;
    const seen = (request: Request) => void (depths.push(new Error().stack!.split('\n').length), (read ||= request.bodyUsed));
    const handler = sdk.withTasalio(async (request: Request) => (seen(request), new Response('ok')));
    const middleware = honoMiddleware();
    for (let i = 0; i < 2000; i++) {
      await handler(new Request('https://app.test/items', { method: 'POST', body: 'x' }));
      const raw = new Request('https://app.test/items', { method: 'POST', body: 'x' });
      await middleware({ req: { raw, routePath: '/items' }, res: new Response('ok') }, async () => seen(raw));
    }
    Error.stackTraceLimit = limit;
    // The first request also starts the client; from then on a handler and a middleware each have their one depth.
    expect(new Set(depths.slice(2)).size).toBe(2);
    expect(depths.slice(-2)).toEqual(depths.slice(2, 4));
    expect(read).toBe(false);
  });

  it('what a handler throws is captured once, though the framework reports it too', async () => {
    start();
    const thrown = new Error('thrown through the adapter');
    await expect(sdk.withTasalio(async () => Promise.reject(thrown))(new Request('https://app.test/x'))).rejects.toBe(thrown);
    expressErrorHandler()(thrown, {}, {}, () => {});
    sdk.captureException(thrown);
    await sdk.flush();
    expect(errors()).toHaveLength(1);
  });

  it('the span carries the status the response ended with, not the first one set', async () => {
    start();
    const server = http.createServer((_req, res) => {
      res.statusCode = 200;
      res.statusCode = 503;
      res.end('down');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((r) => http.get(`http://127.0.0.1:${port}/x`, (res) => res.resume().on('end', r)));
    server.close();
    await sdk.flush();
    expect(attr(spans().find((s) => s['kind'] === 2)!, 'http.response.status_code')).toEqual({ intValue: '503' });
  });
});

it('a track, capture or flush from a hook is queued without re-entering the hook, and that flush is false at once (spec section 21)', async () => {
  sent.length = 0;
  const flushes: Promise<boolean>[] = [];
  let calls = 0;
  const hook = (r: Record<string, unknown>) => {
    calls++;
    client.track('from a hook');
    client.captureMessage('from a hook');
    flushes.push(client.flush());
    return r;
  };
  const client = sdk.createClient({ key: 'tsl_sk_test', host: 'https://ingest.test', transport, logger: {}, beforeTrack: hook, beforeSend: hook });
  client.track('a');
  client.captureException(new Error('boom'));
  expect(calls).toBe(2);
  expect(await Promise.race([Promise.all(flushes), new Promise((r) => setImmediate(() => r('waited')))])).toEqual([false, false]);
  await client.flush();
  expect(events().map((e) => e['name']).sort()).toEqual(['a', 'from a hook', 'from a hook']);
  await client.client.close(0);
});

it('the OpenTelemetry exporter reduces URL attributes and filters the query (spec section 19.5)', async () => {
  const url = 'https://x.test/reset/abcdef0123456789abcdef?token=secret123&card=4111111111111111';
  const out: { attributes?: Record<string, unknown> }[] = [];
  const exporter = start().redactExporter({ export: (records, done) => (out.push(...records), done({ code: 0 })), shutdown: async () => {} });
  exporter.export([{ attributes: { 'url.full': url, 'http.url': url, 'url.path': '/reset/abcdef0123456789abcdef', 'http.target': '/reset/abcdef0123456789abcdef?token=secret123', 'url.query': 'token=secret123&card=4111111111111111' } }], () => {});
  expect(out[0]!.attributes).toEqual({
    'url.full': 'https://x.test/reset/*',
    'http.url': 'https://x.test/reset/*',
    'url.path': '/reset/*',
    'http.target': '/reset/*',
    'url.query': 'token=[Filtered]&card=[Filtered]',
  });
});

describe('spec 1.6.0 and server fixes', () => {
  it('https and http2 servers give each request its own scope, as http does', async () => {
    start();
    const tracked = (n: string) => () => sdk.track(n);
    const secure = https.createServer();
    const fake = new http.IncomingMessage(new net.Socket());
    fake.headers = { traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01', baggage: 'tasalio.device_id=d-https' };
    secure.on('request', tracked('over https'));
    secure.emit('request', fake, new http.ServerResponse(fake));
    const h2 = http2.createServer((_req, res) => (sdk.track('over http2'), res.end('ok')));
    await new Promise<void>((r) => h2.listen(0, '127.0.0.1', r));
    const session = http2.connect(`http://127.0.0.1:${(h2.address() as AddressInfo).port}`);
    await new Promise((r) => session.request({ ':path': '/', baggage: 'tasalio.device_id=d-h2' }).on('end', r).resume());
    session.close();
    h2.close();
    await sdk.flush();
    expect(events().find((e) => e['name'] === 'over https')).toMatchObject({ device_id: 'd-https', trace_id: '4bf92f3577b34da6a3ce929d0e0e4736' });
    expect(events().find((e) => e['name'] === 'over http2')).toMatchObject({ device_id: 'd-h2' });
  });

  it('a CLIENT span takes its identity from the request that made it, wherever the response ends', async () => {
    start();
    const { server, url } = await listen((_req, res) => res.end('ok'));
    await sdk.withScope(async () => {
      sdk.setUser('u-client');
      await fetch(url).then((r) => r.text());
    });
    await sdk.flush();
    server.close();
    expect(attr(spans().find((s) => s['kind'] === 3)!, 'user.id')).toEqual({ stringValue: 'u-client' });
  });

  it('OTLP answering 403 holds logs for an hour, never events, then tries again', async () => {
    vi.useFakeTimers();
    try {
      let refuse = true;
      const calls: string[] = [];
      sdk.init({ key: 'tsl_sk_test', host: 'https://ingest.test', processHandlers: false, contextLines: 0, transport: async (u: string) => (calls.push(new URL(u).pathname), new Response('', { status: refuse && u.endsWith('/v1/logs') ? 403 : 202 })) });
      sdk.logger.info('held');
      await sdk.flush();
      sdk.track('still sent');
      await sdk.flush();
      expect(calls.filter((p) => p === '/v1/logs')).toHaveLength(1);
      expect(calls).toContain('/v1/batch');
      refuse = false;
      await vi.advanceTimersByTimeAsync(3_600_000);
      await sdk.flush();
      expect(calls.filter((p) => p === '/v1/logs')).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a framework\'s 3xx and 4xx errors are not reported, its 5xx and unknown ones are', () => {
    expect([{ status: 404 }, { statusCode: 401 }, { getStatus: () => 400 }, { status: 302 }].map((e) => sdk.isServerError(e))).toEqual([false, false, false, false]);
    expect([new Error('x'), { status: 503 }, { getStatus: () => 500 }].map((e) => sdk.isServerError(e))).toEqual([true, true, true]);
    expect(sdk.isServerError(new Error('x'), 404)).toBe(false);
  });
});

it('Nest: a body parser\'s 400 is answered as Nest answers it and not reported; Hono: an HTTPException 401 is not reported', async () => {
  start();
  let answer: [number, unknown] = [0, null];
  const res = { status: (s: number) => ({ json: (b: unknown) => void (answer = [s, b]) }) };
  new TasalioExceptionFilter().catch(Object.assign(new Error('Unexpected token'), { statusCode: 400, type: 'entity.parse.failed' }), { switchToHttp: () => ({ getResponse: () => res }) });
  const hono = { req: { raw: new Request('http://x/'), matchedRoutes: [] }, res: new Response(null, { status: 401 }), error: Object.assign(new Error('Unauthorized'), { status: 401 }) };
  await sdk.enterScope(() => honoMiddleware()(hono as never, async () => {}));
  await sdk.flush();
  expect(answer).toEqual([400, { statusCode: 400, message: 'Unexpected token' }]);
  expect(sent.filter((s) => s.path === '/v1/errors')).toHaveLength(0);
});

it('the OpenTelemetry identity processor names the user as every other span does, user.id', () => {
  start();
  const span = { setAttributes: vi.fn() };
  sdk.withScope(() => {
    sdk.setUser('u1');
    identityProcessor.onStart(span);
  });
  expect(span.setAttributes).toHaveBeenCalledWith({ 'user.id': 'u1' });
});

it('a Lambda invocation continues the trace and identity of its HTTP event\'s headers', async () => {
  start();
  const handler = sdk.wrapHandler(async () => sdk.track('lambda'));
  await handler({ headers: { Traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01', baggage: 'tasalio.device_id=d-lambda' } }, {});
  await sdk.flush();
  expect(events().find((e) => e['name'] === 'lambda')).toMatchObject({ trace_id: '4bf92f3577b34da6a3ce929d0e0e4736', device_id: 'd-lambda' });
});

it('a callback-style Lambda handler is wrapped too: its result reaches the callback, in the trace of its event\'s headers', async () => {
  start();
  const handler = sdk.wrapHandler((_event: unknown, _context: unknown, callback: (error?: unknown, result?: string) => void) => (sdk.track('lambda callback'), callback(null, 'done')));
  const result = await new Promise((r) => handler({ headers: { Traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' } }, {}, (error, value) => r([error, value])));
  await sdk.flush();
  expect(result).toEqual([null, 'done']);
  expect(events().find((e) => e['name'] === 'lambda callback')).toMatchObject({ trace_id: '4bf92f3577b34da6a3ce929d0e0e4736' });
});

it('a long-lived process reads the config again after its max-age, so a lifted pause ends without a restart', async () => {
  vi.useFakeTimers();
  try {
    let paused = true;
    const paths: string[] = [];
    sdk.init({
      key: 'tsl_sk_test', host: 'https://ingest.test', processHandlers: false, contextLines: 0,
      transport: async (u: string) => {
        const path = new URL(u).pathname;
        paths.push(path);
        return path === '/v1/config' ? Response.json(paused ? { enabled: false } : {}, { headers: { 'cache-control': 'max-age=60' } }) : new Response('{}', { status: 202 });
      },
    });
    await sdk.getClient()!.ready;
    sdk.track('while paused');
    paused = false;
    await vi.advanceTimersByTimeAsync(60_000);
    await sdk.getClient()!.ready;
    sdk.track('after');
    await sdk.flush();
    expect(paths).toEqual(['/v1/config', '/v1/config', '/v1/batch']);
  } finally {
    vi.useRealTimers();
  }
});
