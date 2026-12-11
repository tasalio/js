import { AsyncLocalStorage } from 'node:async_hooks';
import dc from 'node:diagnostics_channel';
import { readFileSync, writeFileSync, mkdirSync, unlinkSync, readdirSync, renameSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import http from 'node:http';
import https from 'node:https';
import http2 from 'node:http2';
import { isMainThread, threadId } from 'node:worker_threads';
import { Writable } from 'node:stream';
import { formatWithOptions } from 'node:util';
import { gzip } from 'node:zlib';
import type { Category } from '@tasalio/core/dispatcher';
import type { Exception } from '@tasalio/core/errors';
import { capture } from '@tasalio/core/errors';
import { clean } from '@tasalio/core/normalize';
import type { Fetch } from '@tasalio/core/http';
import { MAX_AGE_MS, MAX_DEPTH, MAX_STRING } from '@tasalio/core/limits';
import type { Integration } from '@tasalio/core/options';
import type { Scope } from '@tasalio/core/scope';
import { mergeBaggage } from '@tasalio/core/trace';
import { cut, isObj, now, str, within, type Props } from '@tasalio/core/util';
import { api, drain, flushIfServerless as flushAfter, ServerClient, waitUntil, wrapper, type MonitorConfig, type ServerOptions } from './server';
export { isServerError } from './server';

export type { ServerOptions as NodeOptions, SpanOptions, LogLevel, Handler, Wrap, MonitorConfig, CheckInOptions, Heartbeat } from './server';
export type { Breadcrumb, CommonOptions, Integration, Pattern, TasalioEvents } from '@tasalio/core/options';
export type { Log } from '@tasalio/core/log';
export type { Hint } from '@tasalio/core/errors';
export type { Props };
export type { ScopeHandle as Scope } from '@tasalio/core/scope';
export { ServerClient };
export { VERSION } from './version';

const G = globalThis as { __tasalio_node__?: ServerClient };
let warned = false;
const get = () => {
  if (!G.__tasalio_node__ && !warned) {
    warned = true;
    console.warn('[tasalio] called before init(); nothing was recorded');
  }
  return G.__tasalio_node__;
};

export interface Options extends ServerOptions {
  /** Report uncaught exceptions and unhandled rejections, then exit as Node would. Default `true`. */
  processHandlers?: boolean;
  /** A file where records still unsent at exit wait for the next start. */
  spool?: string;
  /** Lines of source around each in-app frame. Default 5; 0 turns it off. */
  sourceContextLines?: number;
  /** @deprecated The earlier name of `sourceContextLines`. */
  contextLines?: number;
  /** Flush on `SIGTERM` and `SIGINT`, then let the signal end the process as it would have, and flush when the process exits by itself. Default `true`. `TASALIO_HANDLE_SIGNALS`. */
  handleSignals?: boolean;
}

const NODE = !('bun' in process.versions) && !('deno' in process.versions);

type Emitter = { emit: (...a: unknown[]) => boolean };

/** The servers whose `request` event a request arrives by: `http`, `https`, and `http2`'s compatibility API, plain and secure. */
function servers(): Emitter[] {
  const protos: Emitter[] = [http.Server.prototype, https.Server.prototype] as unknown as Emitter[];
  for (const make of [http2.createServer, http2.createSecureServer]) {
    try {
      protos.push(Object.getPrototypeOf(make()) as Emitter);
    } catch {
      // a runtime without this http2 server
    }
  }
  return protos;
}

/**
 * Incoming requests get their own scope and a SERVER span; outgoing `fetch`, `http` and `https` requests a
 * CLIENT span and, to targets, the trace. On Vercel and Netlify each response hands its flush to `waitUntil`.
 */
export const httpIntegration = (): Integration => ({
  name: 'http',
  setup: ((c: ServerClient) => {
    const patched = servers().flatMap((proto): [Emitter, Emitter['emit'], boolean][] => {
      const emit = proto.emit;
      const own = Object.hasOwn(proto, 'emit');
      try {
        proto.emit = handle(c, emit);
        return [[proto, emit, own]];
      } catch {
        // a frozen emit stays as it is
        return [];
      }
    });
    const off = NODE ? channels(c) : patchFetch(c);
    return () => {
      for (const [proto, emit, own] of patched) {
        if (own) proto.emit = emit;
        else delete (proto as Partial<Emitter>).emit;
      }
      off();
    };
  }) as Integration['setup'],
});

/** A server's `emit`, with each `request` run in a scope of its own. */
function handle(c: ServerClient, emit: Emitter['emit']): Emitter['emit'] {
  return function (this: unknown, event: unknown, req?: http.IncomingMessage, res?: http.ServerResponse): boolean {
    if (event !== 'request' || !req || !res || G.__tasalio_node__ !== c || c.closed) return emit.apply(this, arguments as never);
    return c.request({ method: req.method ?? 'GET', url: req.url ?? '/', headers: (n) => req.headers[n], all: () => Object.entries(req.headers) }, (finish) => {
      c.guard('http', () => {
        const scope = c.scope();
        // Express matches the route after this point, so the scope reads it when a record is built.
        const r = req as { route?: { path?: unknown }; baseUrl?: string };
        let own: string | undefined;
        Object.defineProperty(scope, 'route', {
          enumerable: true,
          get: () => own ?? (typeof r.route?.path === 'string' ? `${r.baseUrl ?? ''}${r.route.path}` : undefined),
          set: (v: string | undefined) => void (own = v),
        });
        // Listeners a body reader adds to req and res run in the request's scope, not the socket's.
        for (const e of [req, res] as { emit: (...a: unknown[]) => boolean }[]) {
          const original = e.emit;
          e.emit = function (this: unknown, ...a: unknown[]) {
            return c.als!.run(scope, () => original.apply(this, a));
          };
        }
        const closed = new Promise((r) => res.once('close', r));
        const later = waitUntil();
        if (later && c.d) {
          c.d.timers = false;
          later(closed.then(() => drain(c)));
        }
      });
      const done = () => finish(res.statusCode);
      res.once('finish', done);
      res.once('close', done);
      return emit.apply(this, arguments as never);
    });
  } as Emitter['emit'];
}

type Out = ReturnType<ServerClient['outgoing']>;
type Undici = { origin: string; path: string; method: string; headers: string[] | string; addHeader(k: string, v: string): void };

/** Reads header `name` of an undici request, or with `value` sets it in place, so the request never carries it twice. */
function undiciHeader(r: Undici, name: string, value?: string): string | undefined {
  const h = r.headers;
  if (Array.isArray(h)) {
    for (let i = 0; i < h.length; i += 2)
      if (String(h[i]).toLowerCase() === name) {
        if (value === undefined) return String(h[i + 1]);
        h[i + 1] = value;
        return value;
      }
  } else {
    const line = new RegExp(`(^|\\r\\n)${name}:[^\\r]*`, 'i');
    if (line.test(h)) {
      if (value === undefined) return /:\s*(.*)/.exec(line.exec(h)![0])![1];
      r.headers = h.replace(line, `$1${name}: ${value}`);
      return value;
    }
  }
  if (value !== undefined) r.addHeader(name, value);
  return undefined;
}

/**
 * Outgoing requests seen through Node's diagnostics channels, so a `fetch` or `http.request` taken before
 * `init` is seen too, and nothing is patched.
 */
function channels(c: ServerClient): () => void {
  const live = new WeakMap<object, Out>();
  const begin = (req: object, url: string, method: string, get: (n: string) => unknown, set: (k: string, v: string) => void) =>
    c.guard('http', () => {
      if (G.__tasalio_node__ !== c || c.closed || c.ingest(url)) return;
      const out = c.outgoing(url, method);
      const own = get('traceparent') !== undefined;
      for (const [k, v] of Object.entries(out.headers ?? {})) {
        if (k === 'baggage') set(k, mergeBaggage(get(k), v));
        else if (!own) set(k, v);
      }
      live.set(req, out);
    });
  const end = ({ request, response }: { request: object; response?: { statusCode?: number } }) => {
    const out = live.get(request);
    live.delete(request);
    if (out) c.guard('http', () => out.done(response?.statusCode ?? 0));
  };
  const subs: [string, (m: never) => void][] = [
    ['undici:request:create', ({ request: r }: { request: Undici }) => begin(r, `${r.origin}${r.path}`, r.method, (n) => undiciHeader(r, n), (k, v) => undiciHeader(r, k, v))],
    ['undici:request:headers', end],
    ['undici:request:error', end],
    [
      'http.client.request.created',
      ({ request: r }: { request: http.ClientRequest }) =>
        begin(r, `${r.protocol}//${r.getHeader('host') ?? r.host}${r.path}`, r.method, (n) => r.getHeader(n), (k, v) => r.setHeader(k, v)),
    ],
    ['http.client.response.finish', end],
    ['http.client.request.error', end],
  ];
  for (const [name, fn] of subs) dc.subscribe(name, fn as never);
  return () => subs.forEach(([name, fn]) => dc.unsubscribe(name, fn as never));
}

/** Bun and Deno publish no undici channels: their global `fetch` is wrapped instead. */
function patchFetch(c: ServerClient): () => void {
  const fetch = globalThis.fetch;
  if (!c.o.transport) c.fetch = fetch.bind(globalThis);
  globalThis.fetch = function (input: RequestInfo | URL, init?: RequestInit) {
    if (G.__tasalio_node__ !== c) return fetch(input, init);
    let out: Out | undefined;
    let next = init;
    try {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      out = c.ingest(url) ? undefined : c.outgoing(url, (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase());
      if (out?.headers) {
        const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
        const own = headers.has('traceparent');
        for (const [k, v] of Object.entries(out.headers)) {
          if (k === 'baggage') headers.set(k, mergeBaggage(headers.get(k), v));
          else if (!own) headers.set(k, v);
        }
        next = { ...init, headers };
      }
    } catch {
      next = init;
    }
    const p = fetch(input, next);
    if (out) p.then((r) => out.done(r.status), () => out.done(0));
    return p;
  } as typeof globalThis.fetch;
  return () => void (globalThis.fetch = fetch);
}

/** `--unhandled-rejections` as Node reads it: the flag, then `NODE_OPTIONS`. Default `throw`. */
export const rejectionMode = (argv = process.execArgv, options = process.env['NODE_OPTIONS'] ?? ''): string =>
  /--unhandled-rejections[= ]([a-z-]+)/.exec(`${argv.join(' ')} ${options}`)?.[1] ?? 'throw';

/**
 * Uncaught exceptions and unhandled rejections are reported and flushed, then the process goes on or dies
 * exactly as Node would have without us, in every `--unhandled-rejections` mode. Not in worker threads,
 * whose crash belongs to the parent's `'error'`. With `handleSignals`, a SIGTERM or SIGINT flushes within
 * `shutdownTimeoutMs` (200 ms on Vercel) and then ends the process as it would have without us.
 */
export const processIntegration = (): Integration => ({
  name: 'process',
  setup: ((c: ServerClient) => {
    if (!isMainThread) return;
    const mode = rejectionMode();
    const ours = new Set<unknown>();
    // Node's domain module puts its own first in line once another is added; it handles nothing.
    const others = (event: string) => process.listeners(event as 'exit').some((l) => !ours.has(l) && l.name !== 'domainUncaughtExceptionClear');
    let dying = false;
    let raised: unknown;
    const die = (error: unknown) => {
      if (dying) return;
      dying = true;
      console.error(error);
      void within(c.close(), c.o.shutdownTimeoutMs, false).then(() => process.exit(1));
    };
    const onException = (error: unknown, origin?: string) => {
      if (error !== raised || origin !== 'unhandledRejection') capture(c, error, { handled: false, mechanism: origin === 'unhandledRejection' ? origin : 'uncaughtException', level: 'fatal' });
      if (others('uncaughtException')) return;
      // Node would be gone before the app's own rejection listeners ran (strict mode).
      for (const l of process.listeners('unhandledRejection')) if (!ours.has(l)) process.off('unhandledRejection', l);
      die(error);
    };
    const onRejection = (reason: unknown) => {
      const fatal = mode === 'throw' || mode === 'strict';
      capture(c, reason, { handled: false, mechanism: 'unhandledRejection', level: fatal ? 'fatal' : 'error' });
      // In strict mode Node raised it already; a listener of the app's own decides.
      if (mode === 'strict' || others('unhandledRejection')) return;
      if (mode === 'warn' || mode === 'warn-with-error-code') {
        // The warning Node prints when no listener handled it.
        process.emitWarning(reason instanceof Error ? (reason.stack ?? String(reason)) : String(reason), 'UnhandledPromiseRejectionWarning');
        if (mode === 'warn-with-error-code') process.exitCode = 1;
      } else if (mode === 'throw') {
        // With no listener Node raises it as an uncaught exception; ours is one, so we raise it.
        if (!others('uncaughtException')) return die(reason);
        raised = reason;
        (process.emit as (...a: unknown[]) => boolean)('uncaughtException', reason, 'unhandledRejection');
      }
    };
    // The loop ran dry, which more work may still follow: send what is queued, and stay open.
    const onExit = () => void (c.d?.size && c.flush());
    // Registered once, so by now it is gone: with no listener of the app's the signal is raised again and does its default.
    const onSignal = (signal: NodeJS.Signals) => void within(c.flush(), process.env['VERCEL'] ? 200 : c.o.shutdownTimeoutMs, false).then(() => process.listenerCount(signal) || process.kill(process.pid, signal));
    ours.add(onException).add(onRejection);
    process.on('uncaughtException', onException);
    process.on('unhandledRejection', onRejection);
    const signals = c.o['handleSignals'] === false ? [] : (['SIGTERM', 'SIGINT'] as const);
    if (signals.length) process.on('beforeExit', onExit);
    for (const s of signals) process.once(s, onSignal);
    return () => {
      process.off('uncaughtException', onException);
      process.off('unhandledRejection', onRejection);
      process.off('beforeExit', onExit);
      for (const s of signals) process.off(s, onSignal);
    };
  }) as Integration['setup'],
});

const FORMAT = { depth: MAX_DEPTH, maxStringLength: MAX_STRING, maxArrayLength: 100, breakLength: Infinity };

const CONSOLE = { debug: 'debug', log: 'info', info: 'info', warn: 'warn', error: 'error' } as const;

/** `console.*` lines become logs. Opt in with `captureConsole: true`, or name the methods: `captureConsole: ['warn', 'error']`. */
export const consoleIntegration = (methods: readonly string[] = Object.keys(CONSOLE)): Integration => ({
  name: 'console',
  setup: ((c: ServerClient) => {
    const levels = CONSOLE;
    const originals: Partial<Record<keyof typeof levels, (...a: unknown[]) => void>> = {};
    let busy = false;
    for (const [method, level] of (Object.entries(levels) as [keyof typeof levels, (typeof levels)[keyof typeof levels]][]).filter(([m]) => methods.includes(m))) {
      const original = console[method];
      originals[method] = original;
      console[method] = (...args: unknown[]) => {
        try {
          return original.apply(console, args);
        } finally {
          if (!busy) {
            busy = true;
            try {
              const error = args.find((a) => a instanceof Error);
              // As console prints it: objects scrubbed and bounded like any record, an Error with its stack.
              const shaped = args.map((a) => (typeof a === 'object' && a !== null && !(a instanceof Error) ? clean({ a }, { redact: c.redact, depth: MAX_DEPTH + 1 })['a'] : a));
              c.log_(level, formatWithOptions(FORMAT, ...shaped), error ? { exception: error } : undefined);
            } catch {
              // a value the app's own inspect refuses is not logged
            } finally {
              busy = false;
            }
          }
        }
      };
    }
    return () => Object.assign(console, originals);
  }) as Integration['setup'],
});

const SOURCE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|mdx)$/;

/**
 * Lines of source around in-app frames: source files only (never a `.env` a forged stack names), no
 * minified files, long lines or files over 2 MB, and the last 10 files kept.
 */
function sourceContext(c: ServerClient, lines: number): void {
  const cache = new Map<string, string[] | null>();
  const read = (file: string): string[] | null => {
    let src = cache.get(file);
    cache.delete(file);
    if (src === undefined)
      for (const path of [file, decodeURI(file)])
        try {
          src = statSync(path).size <= 2_000_000 ? readFileSync(path, 'utf8').split(/\r?\n/) : null;
          break;
        } catch {
          src = null;
        }
    cache.set(file, src ?? null);
    if (cache.size > 10) cache.delete(cache.keys().next().value!);
    return src ?? null;
  };
  c.on('frames', (list) => {
    let budget = 5;
    for (const e of list as Exception[])
      for (const f of e.stack.slice().reverse()) {
        if (budget <= 0 || !f.in_app || !isAbsolute(f.file) || !SOURCE.test(f.file) || /\.min\./.test(f.file) || f.line < 1 || f.line > 10_000 || (f.col ?? 0) > 1000) continue;
        const src = read(f.file);
        if (!src || f.line > src.length) continue;
        const fit = (s: string) => cut(s, 256);
        f.pre_context = src.slice(Math.max(0, f.line - 1 - lines), f.line - 1).map(fit);
        f.context_line = fit(src[f.line - 1] ?? '');
        f.post_context = src.slice(f.line, f.line + lines).map(fit);
        budget--;
      }
  });
}

/**
 * Records unsent at exit go to `<spool>.<pid>`, and back into the queue at the next start. Each start
 * claims every such file by renaming it, so cluster and PM2 workers neither overwrite nor resend each other's.
 */
function spool(c: ServerClient, path: string): void {
  const d = c.d!;
  const dir = dirname(path);
  const base = basename(path);
  const tag = `${process.pid}${isMainThread ? '' : `-${threadId}`}`;
  let files: string[] = [];
  try {
    files = readdirSync(dir).filter((f) => f === base || new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.\\d+(-\\d+)?$`).test(f));
  } catch {
    // no spool folder yet
  }
  for (const f of files) {
    const mine = join(dir, `${f}.${tag}.claim`);
    try {
      renameSync(join(dir, f), mine);
      const saved = JSON.parse(readFileSync(mine, 'utf8')) as { key: string; q: [Category, string][] };
      if (saved.key === c.o.key.slice(-8))
        for (const [cat, s] of saved.q) {
          const t = Date.parse(/"timestamp":"([^"]+)"/.exec(s)?.[1] ?? '');
          if (['event', 'identify', 'error'].includes(cat) && !(t < now() - MAX_AGE_MS)) d.push(cat, s);
        }
    } catch {
      // claimed by another process first, or unreadable
    }
    try {
      unlinkSync(mine);
    } catch {
      // nothing claimed
    }
  }
  if (d.size) d.schedule(0);
  process.once('exit', () => {
    const q = d.routes.flatMap((r) => (r.otlp ? [] : r.q.map((e) => [e.c, e.s])));
    if (!q.length) return;
    const file = `${path}.${tag}`;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(`${file}.tmp`, JSON.stringify({ key: c.o.key.slice(-8), q }), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    } catch (e) {
      c.log.warn(`could not write the spool at ${file}: ${str(e)}`);
    }
  });
}

/**
 * Sends with `node:http(s)` through a keep-alive agent that honours `HTTPS_PROXY`, `HTTP_PROXY` and
 * `NO_PROXY`, without touching the app's global agent.
 */
function nodeFetch(): Fetch {
  const agent = (m: typeof http | typeof https, keepAlive = true) => new m.Agent({ keepAlive, proxyEnv: process.env } as http.AgentOptions);
  const agents = { 'http:': agent(http), 'https:': agent(https) };
  const send = (url: string, init: RequestInit, again: boolean): Promise<Response> =>
    new Promise((resolve, reject) => {
      const u = new URL(url);
      const m = u.protocol === 'http:' ? http : https;
      let answered = false;
      const req = m.request(u, { method: init.method ?? 'GET', headers: init.headers as http.OutgoingHttpHeaders, agent: again ? agent(m, false) : agents[u.protocol as 'http:'], signal: init.signal ?? undefined }, (res) => {
        answered = true;
        const chunks: Buffer[] = [];
        res.on('data', (b: Buffer) => chunks.push(b));
        res.on('error', reject);
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          const headers = Object.entries(res.headers).flatMap(([k, v]): [string, string][] => (v === undefined ? [] : [[k, String(v)]]));
          resolve(new Response([101, 204, 205, 304].includes(status) ? null : Buffer.concat(chunks), { status, headers }));
        });
      });
      // A send never keeps the process alive; an awaited flush or close holds it instead.
      req.on('socket', (socket) => socket.unref());
      // A kept-alive socket the other end closed while it was idle: once more, on a new connection, inside the same deadline (spec section 15.2).
      req.on('error', (e) => (!again && !answered && req.reusedSocket && e.name !== 'AbortError' ? resolve(send(url, init, true)) : reject(e)));
      req.end(init.body as Uint8Array | string | undefined);
    });
  return (url, init) => send(url, init, false);
}

// Level 3: on a batch of events half the CPU of the default 6 for 8% more bytes, and compression is half of what sending costs.
const zip = (text: string) => new Promise<Uint8Array | null>((resolve) => gzip(text, { level: 3 }, (error, out) => resolve(error ? null : out)));

/** An awaited `flush` or `close` keeps the process alive until it settles, so a script's last `await close()` is not cut short. */
class NodeClient extends ServerClient {
  override flush(timeoutMs?: unknown): Promise<boolean> {
    return held(super.flush(timeoutMs));
  }
  override close(timeoutMs?: unknown): Promise<boolean> {
    return held(super.close(timeoutMs));
  }
}
const held = <T>(p: Promise<T>): Promise<T> => {
  const t = setInterval(() => {}, 1 << 30);
  return p.finally(() => clearInterval(t));
};

function create(options: Options | undefined, defaults: Integration[]): ServerClient {
  const c = new NodeClient(options, new AsyncLocalStorage<Scope>(), defaults, 'tasalio-node', NODE ? { fetch: nodeFetch(), zip } : { zip });
  if (!c.d) return c;
  void c.configure(true);
  const lines = c.o['sourceContextLines'] ?? c.o['contextLines'];
  if (lines !== 0) sourceContext(c, typeof lines === 'number' ? lines : 5);
  if (typeof c.o['spool'] === 'string') spool(c, c.o['spool']);
  return c;
}

/** Starts Tasalio in this process. Never throws; with no key it does nothing and says so once. */
export function init(options?: Options): ServerClient {
  if (G.__tasalio_node__) {
    G.__tasalio_node__.log.warn('init was called twice; the first client is kept');
    return G.__tasalio_node__;
  }
  const o = (options ?? {}) as Options;
  const defaults = [httpIntegration(), ...(o.processHandlers === false ? [] : [processIntegration()]), ...(o.captureConsole ? [consoleIntegration(Array.isArray(o.captureConsole) ? o.captureConsole : undefined)] : [])];
  return (G.__tasalio_node__ = create(o, defaults));
}

/** A second, independent client (another project or key). It patches nothing global. */
export function createClient(options?: Options) {
  const c = create(options, []);
  return { ...api(() => c), client: c };
}

export const {
  track, identify, setTraits, unsetTraits, captureException, captureMessage, setUser, setTag, setTags, setContext, register, registerOnce, unregister,
  addBreadcrumb, reset, withScope, enterScope, scopeFromRequest, traceMeta, startSpan, logger, checkIn, withHeartbeat, startHeartbeat, flush, close,
} = api(get);
export const getClient = (): ServerClient | undefined => G.__tasalio_node__;

/**
 * Wraps a fetch-style handler (Bun, Deno, Supabase, TanStack Start, Vercel functions): `withTasalio(handler)`,
 * or `withTasalio(options, handler)` to start Tasalio on the first request.
 */
export const withTasalio = wrapper(getClient, (o) => init(o as Options));

/**
 * For serverless functions: sends what is queued within `shutdownTimeoutMs` through `waitUntil` when the
 * platform has one, or awaited on serverless platforms. On a long-running server it does nothing.
 */
export function flushIfServerless(context?: { waitUntil?(p: Promise<unknown>): void }): Promise<void> {
  return flushAfter(G.__tasalio_node__, [context]);
}

type Callback<R> = (error?: unknown, result?: R) => void;

/**
 * AWS Lambda: each invocation in its own scope, continuing the trace and identity of an HTTP event's headers
 * (API Gateway, a function URL, an ALB), its error reported, its records flushed before it returns. An async handler
 * and one that takes a callback alike.
 */
export function wrapHandler<E, C, R>(handler: (event: E, context: C) => R | Promise<R>): (event: E, context: C) => Promise<R>;
export function wrapHandler<E, C, R>(handler: (event: E, context: C, callback: Callback<R>) => void): (event: E, context: C, callback: Callback<R>) => void;
export function wrapHandler<E, C, R>(handler: (event: E, context: C, callback: Callback<R>) => unknown) {
  const run = (event: E, call: () => unknown) =>
    enterScope(async () => {
      const headers = (event as { headers?: unknown } | null)?.headers;
      if (isObj(headers)) scopeFromRequest({ headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v as string])) });
      try {
        return (await call()) as R;
      } catch (error) {
        captureException(error, { handled: false, mechanism: 'framework' });
        throw error;
      } finally {
        const c = G.__tasalio_node__;
        if (c) await drain(c);
      }
    });
  if (handler.length < 3) return (event: E, context: C) => run(event, () => (handler as (event: E, context: C) => unknown)(event, context));
  return (event: E, context: C, callback: Callback<R>) =>
    void run(event, () => new Promise((resolve, reject) => handler(event, context, (error, result) => (error ? reject(error) : resolve(result))))).then((r) => callback(null, r), callback);
}
/**
 * The job as a heartbeat (spec section 11): it checks in to the handle the app gave its name in `handles` (or a
 * heartbeat's token), with its own schedule and timezone as the monitor's. With `heartbeats: 'all'` every named job
 * checks in, under the handle made from its name. Any other job runs as it was.
 */
function scheduled<F>(name: unknown, expr: unknown, timezone: unknown, fn: F, handles: Record<string, string>): F {
  if (typeof name !== 'string' || typeof fn !== 'function') return fn;
  const all = G.__tasalio_node__?.o['heartbeats'] === 'all';
  const handle = handles[name] ?? (all ? name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 64) : undefined);
  if (!handle) return fn;
  const fields = typeof expr === 'string' ? expr.trim().split(/\s+/) : [];
  // A seconds field that is not one second of the minute runs more often than the server's floor of a minute.
  if (fields.length > 5 && !/^\d+$/.test(fields[0]!)) {
    G.__tasalio_node__?.log.warn(`cron job "${name}" runs more often than once a minute: no heartbeat for it`);
    return fn;
  }
  const monitor: MonitorConfig | undefined = fields.length < 5 ? undefined : { name, schedule: fields.slice(-5).join(' '), ...(typeof timezone === 'string' && timezone ? { timezone } : {}) };
  return function (this: unknown, ...a: unknown[]) {
    return withHeartbeat(handle, () => (fn as (...a: unknown[]) => unknown).apply(this, a), { monitor });
  } as F;
}

/** node-cron: `instrumentCron(cron, { 'nightly sync': 'nightly-sync' })`, for jobs scheduled with that `name`. */
export function instrumentCron<T extends { schedule: (...a: never[]) => unknown }>(cron: T, handles: Record<string, string> = {}): T {
  const schedule = cron.schedule as unknown as (expr: string, fn: unknown, o?: { name?: string; timezone?: string }) => unknown;
  (cron as unknown as { schedule: typeof schedule }).schedule = (expr, fn, o) => schedule.call(cron, expr, scheduled(o?.name, expr, o?.timezone, fn, handles), o);
  return cron;
}

/** The `cron` package: `instrumentCronJob(CronJob, { 'nightly sync': 'nightly-sync' })`, for jobs made with `CronJob.from({ name, … })`. */
export function instrumentCronJob<T extends { from: (params: never) => unknown }>(CronJob: T, handles: Record<string, string> = {}): T {
  const from = CronJob.from as unknown as (params: Props) => unknown;
  (CronJob as unknown as { from: typeof from }).from = (p) => from.call(CronJob, isObj(p) ? { ...p, onTick: scheduled(p['name'], p['cronTime'], p['timeZone'], p['onTick'], handles) } : p);
  return CronJob;
}

/** node-schedule: `instrumentNodeSchedule(schedule, { 'nightly sync': 'nightly-sync' })`, for `scheduleJob(name, rule, fn)`. */
export function instrumentNodeSchedule<T extends { scheduleJob: (...a: never[]) => unknown }>(schedule: T, handles: Record<string, string> = {}): T {
  const scheduleJob = schedule.scheduleJob as unknown as (...a: unknown[]) => unknown;
  (schedule as unknown as { scheduleJob: typeof scheduleJob }).scheduleJob = (...a) => {
    if (a.length < 3) return scheduleJob.apply(schedule, a);
    const [name, rule, fn, ...rest] = a;
    const spec = isObj(rule) ? rule : { rule };
    return scheduleJob.call(schedule, name, rule, scheduled(name, spec['rule'], spec['tz'], fn, handles), ...rest);
  };
  return schedule;
}

type PinoStream = { lastLevel?: number; lastObj?: unknown; lastMsg?: unknown; lastLogger?: { levels?: { labels?: Record<number, string> }; bindings?: () => Props } };

/**
 * A pino destination that runs in the app's own process, so a line keeps its request's trace and `flush` covers it:
 * `pino(options, pinoStream())`, or one stream of `pino.multistream`. A line's bindings and merged object become
 * attributes, and an `err` at error level or above is reported as an error too.
 */
export function pinoStream(): { write(line: string): void } {
  const bindings = new WeakMap<object, Props>();
  return {
    // Asks pino for the line's level, object and logger, so nothing is parsed back out of its JSON.
    [Symbol.for('pino.metadata')]: true,
    write(this: PinoStream) {
      const c = G.__tasalio_node__;
      if (!c) return;
      const { lastLevel: n = 30, lastObj: o, lastMsg: message, lastLogger: l } = this;
      let bound = l && bindings.get(l);
      if (l && !bound) bindings.set(l, (bound = c.guard('pino', () => l.bindings?.()) ?? {}));
      const { err, ...rest } = isObj(o) ? o : {};
      const text = typeof message === 'string' ? message : undefined;
      c.log_(l?.levels?.labels?.[n] ?? `level${n}`, text ?? (err instanceof Error ? err : rest), { ...bound, ...rest, exception: err }, Math.min(24, Math.max(1, Math.floor(n / 10) * 4 - 3)));
    },
  } as { write(line: string): void };
}

/**
 * A winston transport that runs in the app's own process: `winston.createLogger({ transports: [winstonTransport()] })`.
 * A line's metadata becomes attributes, and the transport ends only once its lines were flushed.
 */
export function winstonTransport(): Writable {
  const stream = new Writable({
    objectMode: true,
    write(info: Props & Record<symbol, unknown>, _encoding, done) {
      G.__tasalio_node__?.guard('winston', () => {
        const { level, message, timestamp: _at, stack, ...rest } = info;
        const error = info instanceof Error ? info : ([rest['error'], rest['err']].find((e) => e instanceof Error) ?? (typeof stack === 'string' ? Object.assign(new Error(str(message)), { stack }) : undefined));
        G.__tasalio_node__!.log_(str(info[Symbol.for('level')] ?? level), message, { ...rest, exception: error });
      });
      done();
    },
    final(done) {
      const c = G.__tasalio_node__;
      if (c) void c.flush().then(() => done(), () => done());
      else done();
    },
  });
  // What winston asks of a transport that is a stream: `log(info, next)`.
  return Object.assign(stream, { log: (info: unknown, next: () => void) => void stream.write(info, next) });
}
