import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const node = vi.hoisted(() => {
  const scope = { user: 'u1', device: 'd1', session: 's1', route: undefined as string | undefined };
  const client = { d: {}, o: { key: 'tsl_sk_x', host: 'https://in.example', service: 'shop' }, als: { getStore: vi.fn(() => undefined as unknown) }, ignorePath: undefined as undefined | ((p: string) => boolean), scope: () => scope, fresh: () => scope, adopt: vi.fn(), withScope: vi.fn((fn: (s: typeof scope) => void, s = scope) => fn(s)), redactExporter: vi.fn((e: unknown) => ({ redacted: e })) };
  return { VERSION: '1.2.3', scope, client, init: vi.fn(() => client), getClient: vi.fn(() => client), captureException: vi.fn(), flushIfServerless: vi.fn(async () => {}) };
});
vi.mock('@tasalio/node', () => node);
vi.mock('@tasalio/node/edge', () => node);

const otel = vi.hoisted(() => ({ registerOTel: vi.fn(), OTLPHttpJsonTraceExporter: vi.fn(function (this: { config: unknown }, config: unknown) { this.config = config; }) }));
vi.mock('@vercel/otel', () => otel);

const navigated = vi.hoisted(() => vi.fn());
const browser = vi.hoisted(() => ({ getClient: vi.fn(() => ({ navigated })), page: vi.fn(), captureException: vi.fn(), init: vi.fn() }));
vi.mock('react', () => ({ useEffect: (fn: () => void) => fn() }));
vi.mock('@tasalio/browser', () => browser);

import { onRequestError, register, tunnel, withTasalio } from '../src/index';
import { register as registerOtel } from '../src/otel';
import { onRouterTransitionStart, reportPagesError, useReportError } from '../src/client';

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

type Config = { productionBrowserSourceMaps?: boolean; basePath?: string; env?: Record<string, string>; compiler?: { runAfterProductionCompile?(metadata: { distDir: string; projectDir: string }): Promise<void> } };

/** An app directory with this Next installed, and `@tasalio/cli` when its `next` entry is given; builds run from it. */
function app(next: string, cli?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'tsl-next-'));
  const add = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  add('package.json', '{"name":"app"}');
  add('node_modules/next/package.json', JSON.stringify({ name: 'next', version: next }));
  if (cli) {
    add('node_modules/@tasalio/cli/package.json', '{"name":"@tasalio/cli","exports":{"./next":"./next.cjs"}}');
    add('node_modules/@tasalio/cli/next.cjs', cli);
  }
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
  return dir;
}
const CLI = 'exports.tasalioNext = (o) => async (m) => { __order.push("cli:" + JSON.stringify(o) + m.distDir) }';

describe('withTasalio', () => {
  it('runs the app hook, then the CLI with the options it takes', async () => {
    const order: string[] = [];
    (globalThis as Record<string, unknown>)['__order'] = order;
    const dir = app('16.5.0', CLI);
    const config = withTasalio<Config>({ compiler: { runAfterProductionCompile: async () => void order.push('app') } }, { release: 'r1', strict: true, host: 'h' });
    expect(config.productionBrowserSourceMaps).toBe(true);
    await config.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: dir });
    expect(order).toEqual(['app', 'cli:{"release":"r1","strict":true,"ownMaps":true}.next']);
  });

  it.each([
    ['turned them on itself', { productionBrowserSourceMaps: true }, {}, '{"ownMaps":false}'],
    ['asked to keep them', {}, { deleteSourcemapsAfterUpload: false }, '{"deleteSourcemapsAfterUpload":false,"ownMaps":false}'],
  ])('does not tell the CLI the maps are its to delete when the app %s', async (_, own, options, told) => {
    const order: string[] = [];
    (globalThis as Record<string, unknown>)['__order'] = order;
    const dir = app('16.5.0', CLI);
    const config = withTasalio<Config>(own, options);
    expect(config.productionBrowserSourceMaps).toBe(true);
    await config.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: dir });
    expect(order).toEqual([`cli:${told}.next`]);
  });

  it('makes no browser maps without the CLI to delete them: it warns and the build finishes, strict fails it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dir = app('15.4.0');
    const config = withTasalio<Config>({});
    expect(config.productionBrowserSourceMaps).toBeUndefined();
    await config.compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: dir });
    expect(warn).toHaveBeenCalledOnce();
    await expect(withTasalio<Config>({}, { strict: true }).compiler!.runAfterProductionCompile!({ distDir: '.next', projectDir: dir })).rejects.toThrow('@tasalio/cli');
  });

  it.each(['15.3.9', '14.2.35'])('makes no browser maps on Next %s, which has no hook to upload and delete them from', (next) => {
    app(next, CLI);
    const config = withTasalio<Config>({});
    expect(config.productionBrowserSourceMaps).toBeUndefined();
    expect(config.compiler).toBeUndefined();
  });

  it.each([{ sourceMaps: false }, { env: 'TASALIO_DISABLE' }])('leaves maps and the hook off with %o', ({ sourceMaps, env }) => {
    app('16.5.0', CLI);
    if (env) vi.stubEnv(env, '1');
    const config = withTasalio<Config>({}, { sourceMaps });
    expect(config.productionBrowserSourceMaps).toBeUndefined();
    expect(config.compiler).toBeUndefined();
  });

  it('keeps the maps setting the app made itself', () => {
    app('16.5.0', CLI);
    expect(withTasalio<Config>({ productionBrowserSourceMaps: false }).productionBrowserSourceMaps).toBe(false);
  });

  it.each([
    ['a function', (phase: string) => ({ basePath: `/${phase}` })],
    ['an async function', async (phase: string) => ({ basePath: `/${phase}` })],
  ])('wraps what %s config returns', async (_, fn) => {
    app('16.5.0', CLI);
    const config = await (withTasalio(fn, { tunnelRoute: '/t' }) as (phase: string) => Promise<Config>)('build');
    expect(config).toMatchObject({ basePath: '/build', productionBrowserSourceMaps: true, env: { TASALIO_TUNNEL_ROUTE: '/t' } });
  });
});

describe('onRequestError', () => {
  const ctx = { routerKind: 'Pages Router', routePath: '/posts/[id]', routeType: 'render' };
  const req = { path: '/posts/1?x=1', method: 'GET', headers: {} };

  it.each(['NEXT_REDIRECT;replace;/login;307;', 'NEXT_HTTP_ERROR_FALLBACK;404', 'NEXT_NOT_FOUND', 'DYNAMIC_SERVER_USAGE', 'BAILOUT_TO_CLIENT_SIDE_RENDERING', 'NEXT_PRERENDER_INTERRUPTED', 'HANGING_PROMISE_REJECTION'])('skips %s', async (digest) => {
    await onRequestError(Object.assign(new Error('x'), { digest }), req, ctx);
    expect(node.captureException).not.toHaveBeenCalled();
  });

  it('skips a postpone', async () => {
    await onRequestError({ $$typeof: Symbol.for('react.postpone') }, req, ctx);
    expect(node.captureException).not.toHaveBeenCalled();
  });

  it('reports a real error with its route, then flushes', async () => {
    await onRequestError(new Error('boom'), req, ctx);
    expect(node.scope.route).toBe('/posts/[id]');
    expect(node.client.adopt).toHaveBeenCalledWith(node.scope, expect.any(Function), { method: 'GET', url: '/posts/1?x=1' });
    expect(node.captureException).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ handled: false, tags: { 'next.router': 'Pages Router', 'next.route_type': 'render' } }));
    expect(node.flushIfServerless).toHaveBeenCalled();
  });

  it('inside the request keeps the scope the request built', async () => {
    const own = { user: 'u9', route: undefined as string | undefined };
    node.client.als.getStore.mockReturnValueOnce(own);
    await onRequestError(new Error('boom'), req, ctx);
    expect(node.client.adopt).not.toHaveBeenCalled();
    expect(node.client.withScope).toHaveBeenCalledWith(expect.any(Function), undefined);
  });
});

describe('register', () => {
  it('starts the client only inside Next', async () => {
    await register();
    expect(node.init).not.toHaveBeenCalled();
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    await register({ release: 'r' });
    expect(node.init).toHaveBeenCalledWith({ release: 'r' });
    expect(['/_next/static/chunks/a.js', '/__nextjs_original-stack-frame', '/t/v1/batch', '/posts/1'].map((p) => node.client.ignorePath!(p))).toEqual([true, true, false, false]);
  });

  it('sends no span for the tunnel route withTasalio set up', async () => {
    const config = withTasalio<Config>({}, { tunnelRoute: '/t/', sourceMaps: false });
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    vi.stubEnv('TASALIO_TUNNEL_ROUTE', config.env!['TASALIO_TUNNEL_ROUTE']!);
    await register();
    expect([node.client.ignorePath!('/t/v1/batch'), node.client.ignorePath!('/top')]).toEqual([true, false]);
  });

  it('on @vercel/otel, exports Next spans to Tasalio through redactedKeys, with our own tracer off', async () => {
    vi.stubEnv('NEXT_RUNTIME', 'edge');
    await registerOtel({ release: 'r' });
    expect(node.init).toHaveBeenCalledWith({ release: 'r', traces: false });
    const config = otel.registerOTel.mock.calls[0]![0] as { serviceName: string; traceExporter: { redacted: { config: unknown } }; spanProcessors: [string, { onStart(s: unknown): void }] };
    expect(config.serviceName).toBe('shop');
    expect(config.traceExporter.redacted.config).toEqual({ url: 'https://in.example/v1/traces', headers: { Authorization: 'Bearer tsl_sk_x', 'User-Agent': 'tasalio-nextjs/1.2.3' } });
    const span = { setAttributes: vi.fn() };
    config.spanProcessors[1].onStart(span);
    expect(span.setAttributes).toHaveBeenCalledWith({ 'user.id': 'u1', 'device.id': 'd1', 'tasalio.device_id': 'd1', 'session.id': 's1' });
  });
});

describe('client', () => {
  it('sends one page view once the address bar shows the new page', () => {
    const frames: Array<() => void> = [];
    const location = { href: 'https://shop.example/', pathname: '/' };
    vi.stubGlobal('location', location);
    vi.stubGlobal('requestAnimationFrame', (fn: () => void) => frames.push(fn));
    onRouterTransitionStart('/a');
    onRouterTransitionStart('/b');
    expect(navigated).not.toHaveBeenCalled();
    location.pathname = '/b';
    frames.splice(0).forEach((f) => f());
    expect(navigated).toHaveBeenCalledOnce();
  });

  it('useReportError leaves an error with a digest to the server, which reported it', () => {
    useReportError(Object.assign(new Error('server'), { digest: '123' }));
    expect(browser.captureException).not.toHaveBeenCalled();
    useReportError(new Error('client'));
    expect(browser.captureException).toHaveBeenCalledOnce();
  });

  it('reports what the browser rendered _error for, not 404s or the server', () => {
    vi.stubGlobal('window', {});
    reportPagesError({ err: null });
    reportPagesError({ err: Object.assign(new Error('gone'), { statusCode: 404 }) });
    reportPagesError({ err: new Error('server'), res: {} });
    expect(browser.captureException).not.toHaveBeenCalled();
    const err = new Error('client');
    reportPagesError({ err });
    expect(browser.captureException).toHaveBeenCalledWith(err, { handled: false, mechanism: 'framework' });
  });
});

describe('tunnel', () => {
  const request = () =>
    new Request('https://shop.example/t/v1/batch?other=1&compression=gzip&_k=tsl_pk_x', {
      method: 'POST',
      body: 'gz',
      headers: { cookie: 'session=secret', authorization: 'Bearer tsl_pk_x', 'content-type': 'text/plain', 'content-encoding': 'gzip', 'x-forwarded-for': '1.2.3.4, 10.0.0.1', 'user-agent': 'Mozilla/5.0', referer: 'https://shop.example/account' },
    });

  it('withTasalio adds no rewrite: a rewrite would forward the visitor cookies', () => {
    app('16.5.0');
    const config = withTasalio<Config & { rewrites?: unknown }>({}, { tunnelRoute: '/t', host: 'https://in.example' });
    expect(config.rewrites).toBeUndefined();
    expect(config.env).toEqual({ TASALIO_TUNNEL_ROUTE: '/t', TASALIO_TUNNEL_HOST: 'https://in.example' });
  });

  it('forwards the body, its type and encoding, the key and the visitor\'s address and user agent, never cookies, other headers or other parameters', async () => {
    const upstream = vi.fn(async (_url: string, _init: RequestInit) => new Response('{"ok":1}', { status: 202, headers: { 'content-type': 'application/json', 'set-cookie': 'a=b', 'retry-after': '5' } }));
    vi.stubGlobal('fetch', upstream);
    const res = await tunnel({ host: 'https://in.example/' }).POST(request());
    const [url, init] = upstream.mock.calls[0]!;
    expect(url).toBe('https://in.example/v1/batch?_k=tsl_pk_x&compression=gzip');
    expect(Object.fromEntries(new Headers(init.headers))).toEqual({ authorization: 'Bearer tsl_pk_x', 'content-type': 'text/plain', 'content-encoding': 'gzip', 'user-agent': 'Mozilla/5.0', 'x-tasalio-client-ip': '1.2.3.4' });
    expect(new TextDecoder().decode(init.body as ArrayBuffer)).toBe('gz');
    expect([res.status, await res.text(), res.headers.get('retry-after'), res.headers.get('set-cookie')]).toEqual([202, '{"ok":1}', '5', null]);
  });

  it('answers 503 when ingest cannot be reached', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('fetch failed'))));
    expect((await tunnel({ host: 'https://in.example' }).POST(request())).status).toBe(503);
  });
});
