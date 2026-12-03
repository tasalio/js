import http from 'node:http';
import { gunzipSync } from 'node:zlib';
import { request as namedRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import * as sdk from '../src/index';
import { expressErrorHandler } from '../src/express';
import { waitUntil, wrapFetch } from '../src/server';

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
    const call = (fn: typeof http.get) => new Promise<void>((r) => fn(`http://127.0.0.1:${port}/x?q=1`, (res) => res.resume().on('end', r)));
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
    expect(attr(client[0]!, 'url.full')).toEqual({ stringValue: `http://127.0.0.1:${port}/x` });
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
    const error = (sent.find((s) => s.path === '/v1/errors')!.body['errors'] as { context: Record<string, unknown> }[])[0]!;
    expect([event.context['$route'], error.context['$route']]).toEqual(['/api/users/:id', '/api/users/:id']);
    expect(spans().find((s) => s['kind'] === 2)!['name']).toBe('GET /api/users/:id');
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
  });
});

it('the OpenTelemetry exporters it configures name the SDK in User-Agent', async () => {
  const { exporterConfig } = await import('../src/otel');
  const c = exporterConfig({ key: 'tsl_sk_x', host: 'https://in.example' });
  expect([c.traces.userAgent, c.logs.userAgent]).toEqual([`tasalio-node/${sdk.VERSION}`, `tasalio-node/${sdk.VERSION}`]);
});
