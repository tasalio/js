import { AsyncLocalStorage } from 'node:async_hooks';
import dc from 'node:diagnostics_channel';
import { readFileSync, writeFileSync, mkdirSync, unlinkSync, readdirSync, renameSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { isMainThread, threadId } from 'node:worker_threads';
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
import { cut, now, str, within } from '@tasalio/core/util';
import { api, drain, flushIfServerless as flushAfter, ServerClient, waitUntil, wrapper, type ServerOptions } from './server';

export type { ServerOptions as NodeOptions, SpanOptions, LogLevel, Handler, Wrap } from './server';
export type { Breadcrumb, CommonOptions, Integration, Pattern, TasalioEvents } from '@tasalio/core/options';
export type { Log } from '@tasalio/core/log';
export type { Props } from '@tasalio/core/util';
export type { Hint } from '@tasalio/core/errors';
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
  contextLines?: number;
}

const NODE = !('bun' in process.versions) && !('deno' in process.versions);

/**
 * Incoming requests get their own scope and a SERVER span; outgoing `fetch`, `http` and `https` requests a
 * CLIENT span and, to targets, the trace. On Vercel each response hands its flush to `waitUntil`.
 */
export const httpIntegration = (): Integration => ({
  name: 'http',
  setup: ((c: ServerClient) => {
    const proto = http.Server.prototype as unknown as { emit: (...a: unknown[]) => boolean };
    const emit = proto.emit;
    proto.emit = function (this: unknown, event: unknown, req?: http.IncomingMessage, res?: http.ServerResponse) {
      if (event !== 'request' || !req || !res || G.__tasalio_node__ !== c || c.closed) return emit.apply(this, arguments as never);
      return c.request({ method: req.method ?? 'GET', url: req.url ?? '/', headers: (n) => req.headers[n] }, (finish) => {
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
    } as typeof proto.emit;
    const off = NODE ? channels(c) : patchFetch(c);
    return () => {
      proto.emit = emit;
      off();
    };
  }) as Integration['setup'],
});

type Out = ReturnType<ServerClient['outgoing']>;
type Undici = { origin: string; path: string; method: string; headers: unknown; addHeader(k: string, v: string): void };

/**
 * Outgoing requests seen through Node's diagnostics channels, so a `fetch` or `http.request` taken before
 * `init` is seen too, and nothing is patched.
 */
function channels(c: ServerClient): () => void {
  const live = new WeakMap<object, Out>();
  const begin = (req: object, url: string, method: string, has: (n: string) => boolean, set: (k: string, v: string) => void) =>
    c.guard('http', () => {
      if (G.__tasalio_node__ !== c || c.closed || c.ingest(url)) return;
      const out = c.outgoing(url, method);
      for (const [k, v] of Object.entries(out.headers ?? {})) if (k === 'baggage' || !has(k)) set(k, v);
      live.set(req, out);
    });
  const end = ({ request, response }: { request: object; response?: { statusCode?: number } }) => {
    const out = live.get(request);
    live.delete(request);
    if (out) c.guard('http', () => out.done(response?.statusCode ?? 0));
  };
  const named = (h: unknown, n: string) => (Array.isArray(h) ? h.some((x, i) => i % 2 === 0 && String(x).toLowerCase() === n) : typeof h === 'string' && h.toLowerCase().includes(`${n}:`));
  const subs: [string, (m: never) => void][] = [
    ['undici:request:create', ({ request: r }: { request: Undici }) => begin(r, `${r.origin}${r.path}`, r.method, (n) => named(r.headers, n), (k, v) => r.addHeader(k, v))],
    ['undici:request:headers', end],
    ['undici:request:error', end],
    [
      'http.client.request.created',
      ({ request: r }: { request: http.ClientRequest }) =>
        begin(r, `${r.protocol}//${r.getHeader('host') ?? r.host}${r.path}`, r.method, (n) => r.hasHeader(n), (k, v) => r.setHeader(k, k === 'baggage' && r.getHeader(k) ? `${r.getHeader(k)},${v}` : v)),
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
        for (const [k, v] of Object.entries(out.headers)) headers.set(k, k === 'baggage' && headers.get(k) ? `${headers.get(k)},${v}` : v);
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
 * whose crash belongs to the parent's `'error'`. On Vercel a SIGTERM flushes for 200 ms first.
 */
export const processIntegration = (): Integration => ({
  name: 'process',
  setup: ((c: ServerClient) => {
    if (!isMainThread) return;
    const mode = rejectionMode();
    const ours = new Set<unknown>();
    const others = (event: string) => process.listeners(event as 'exit').some((l) => !ours.has(l));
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
      if (mode === 'warn-with-error-code') {
        console.error(reason);
        process.exitCode = 1;
      } else if (mode === 'throw') {
        // With no listener Node raises it as an uncaught exception; ours is one, so we raise it.
        if (!others('uncaughtException')) return die(reason);
        raised = reason;
        (process.emit as (...a: unknown[]) => boolean)('uncaughtException', reason, 'unhandledRejection');
      }
    };
    const onExit = () => void c.close();
    const onTerm = () => void within(c.flush(), 200, false).then(() => process.listenerCount('SIGTERM') || process.kill(process.pid, 'SIGTERM'));
    ours.add(onException).add(onRejection);
    process.on('uncaughtException', onException);
    process.on('unhandledRejection', onRejection);
    process.once('beforeExit', onExit);
    if (process.env['VERCEL']) process.once('SIGTERM', onTerm);
    return () => {
      process.off('uncaughtException', onException);
      process.off('unhandledRejection', onRejection);
      process.off('beforeExit', onExit);
      process.off('SIGTERM', onTerm);
    };
  }) as Integration['setup'],
});

const FORMAT = { depth: MAX_DEPTH, maxStringLength: MAX_STRING, maxArrayLength: 100, breakLength: Infinity };

/** `console.*` lines become logs. Opt in with `captureConsole: true`. */
export const consoleIntegration = (): Integration => ({
  name: 'console',
  setup: ((c: ServerClient) => {
    const levels = { debug: 'debug', log: 'info', info: 'info', warn: 'warn', error: 'error' } as const;
    const originals: Partial<Record<keyof typeof levels, (...a: unknown[]) => void>> = {};
    let busy = false;
    for (const [method, level] of Object.entries(levels) as [keyof typeof levels, (typeof levels)[keyof typeof levels]][]) {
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
  const agent = (m: typeof http | typeof https) => new m.Agent({ keepAlive: true, proxyEnv: process.env } as http.AgentOptions);
  const agents = { 'http:': agent(http), 'https:': agent(https) };
  return (url, init) =>
    new Promise((resolve, reject) => {
      const u = new URL(url);
      const req = (u.protocol === 'http:' ? http : https).request(u, { method: init.method ?? 'GET', headers: init.headers as http.OutgoingHttpHeaders, agent: agents[u.protocol as 'http:'], signal: init.signal ?? undefined }, (res) => {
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
      req.on('error', reject);
      req.end(init.body as Uint8Array | string | undefined);
    });
}

const zip = (text: string) => new Promise<Uint8Array | null>((resolve) => gzip(text, (error, out) => resolve(error ? null : out)));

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
  void c.configure();
  const lines = c.o['contextLines'];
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
  const defaults = [httpIntegration(), ...(o.processHandlers === false ? [] : [processIntegration()]), ...(o.captureConsole ? [consoleIntegration()] : [])];
  return (G.__tasalio_node__ = create(o, defaults));
}

/** A second, independent client (another project or key). It patches nothing global. */
export function createClient(options?: Options) {
  const c = create(options, []);
  return { ...api(() => c), client: c };
}

export const {
  track, identify, setTraits, unsetTraits, captureException, captureMessage, setUser, setTag, setTags, setContext, register, registerOnce, unregister,
  addBreadcrumb, reset, withScope, enterScope, scopeFromRequest, startSpan, logger, checkIn, withHeartbeat, flush, close,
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

/** AWS Lambda: each invocation in its own scope, its error reported, its records flushed before it returns. */
export function wrapHandler<E, C, R>(handler: (event: E, context: C) => R | Promise<R>): (event: E, context: C) => Promise<R> {
  return (event, context) =>
    enterScope(async () => {
      try {
        return await handler(event, context);
      } catch (error) {
        captureException(error, { handled: false, mechanism: 'framework' });
        throw error;
      } finally {
        const c = G.__tasalio_node__;
        if (c) await drain(c);
      }
    });
}
/** node-cron: jobs scheduled with a `name` that has a token in `tokens` report to their heartbeat. */
export function instrumentCron<T extends { schedule: (...a: never[]) => unknown }>(cron: T, tokens: Record<string, string>): T {
  const schedule = cron.schedule as unknown as (expr: string, fn: (...a: unknown[]) => unknown, o?: { name?: string }) => unknown;
  (cron as unknown as { schedule: typeof schedule }).schedule = (expr, fn, o) => {
    const token = o?.name ? tokens[o.name] : undefined;
    return schedule.call(cron, expr, token ? (...a: unknown[]) => withHeartbeat(token, () => fn(...a)) : fn, o);
  };
  return cron;
}
