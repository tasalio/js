import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import type { Category } from '@tasalio/core/dispatcher';
import type { Exception } from '@tasalio/core/errors';
import { capture } from '@tasalio/core/errors';
import { MAX_AGE_MS } from '@tasalio/core/limits';
import type { Integration } from '@tasalio/core/options';
import type { Scope } from '@tasalio/core/scope';
import { now, str, within } from '@tasalio/core/util';
import { api, ServerClient, waitUntil, type ServerOptions } from './server';

export type { ServerOptions as NodeOptions, SpanOptions, LogLevel } from './server';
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

/** Incoming requests get their own scope and a SERVER span; outgoing `fetch`, `http` and `https` requests a CLIENT span and, to targets, the trace. */
export const httpIntegration = (): Integration => ({
  name: 'http',
  setup: ((c: ServerClient) => {
    const proto = http.Server.prototype as unknown as { emit: (...a: unknown[]) => boolean };
    const emit = proto.emit;
    proto.emit = function (this: unknown, event: unknown, req?: http.IncomingMessage, res?: http.ServerResponse) {
      if (event !== 'request' || !req || !res || G.__tasalio_node__ !== c || c.closed) return emit.apply(this, arguments as never);
      return c.request({ method: req.method ?? 'GET', url: req.url ?? '/', headers: (n) => req.headers[n] }, (finish) => {
        // Express matches the route after this point, so the scope reads it when a record is built.
        const r = req as { route?: { path?: unknown }; baseUrl?: string };
        let own: string | undefined;
        Object.defineProperty(c.scope(), 'route', {
          enumerable: true,
          get: () => own ?? (typeof r.route?.path === 'string' ? `${r.baseUrl ?? ''}${r.route.path}` : undefined),
          set: (v: string | undefined) => void (own = v),
        });
        const done = () => finish(res.statusCode);
        res.once('finish', done);
        res.once('close', done);
        return emit.apply(this, arguments as never);
      });
    } as typeof proto.emit;
    const fetch = globalThis.fetch;
    globalThis.fetch = function (input: RequestInfo | URL, init?: RequestInit) {
      if (G.__tasalio_node__ !== c) return fetch(input, init);
      let out: ReturnType<ServerClient['outgoing']> | undefined;
      let next = init;
      try {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        out = url.startsWith(c.o.host) ? undefined : c.outgoing(url, (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase());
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
    c.fetch = c.o.transport ? c.fetch : fetch.bind(globalThis);
    const off = [http, https].map((m) => outgoing(c, m));
    syncBuiltinESMExports();
    return () => {
      proto.emit = emit;
      globalThis.fetch = fetch;
      off.forEach((f) => f());
      syncBuiltinESMExports();
    };
  }) as Integration['setup'],
});

type Client = Pick<typeof http, 'request' | 'get'>;

/** A CLIENT span for each `http.request` and `http.get` (and `https`), with the trace to targets. */
function outgoing(c: ServerClient, m: Client): () => void {
  const { request, get } = m;
  m.request = function (this: unknown) {
    // eslint-disable-next-line prefer-rest-params
    const req = request.apply(this, arguments as never) as http.ClientRequest;
    if (G.__tasalio_node__ === c)
      c.guard('http', () => {
        const url = `${req.protocol}//${req.getHeader('host') ?? req.host}${req.path}`;
        if (url.startsWith(c.o.host)) return;
        const out = c.outgoing(url, req.method);
        for (const [k, v] of Object.entries(out.headers ?? {})) req.setHeader(k, k === 'baggage' && req.getHeader(k) ? `${req.getHeader(k)},${v}` : v);
        let done = (status: number) => ((done = () => {}), out.done(status));
        req.once('response', (res) => done(res.statusCode ?? 0)).once('error', () => done(0));
      });
    return req;
  } as typeof request;
  m.get = function (this: unknown) {
    // eslint-disable-next-line prefer-rest-params
    const req = m.request.apply(this, arguments as never);
    req.end();
    return req;
  } as typeof get;
  return () => Object.assign(m, { request, get });
}

/** Uncaught exceptions and unhandled rejections are reported, flushed, then handled as Node would without us. */
export const processIntegration = (): Integration => ({
  name: 'process',
  setup: ((c: ServerClient) => {
    const ours = new Set<unknown>();
    const others = (event: string) => process.listeners(event as 'exit').some((l) => !ours.has(l));
    const fatal = (error: unknown, mechanism: string) => {
      capture(c, error, { handled: false, mechanism, level: 'fatal' });
      if (others(mechanism)) return;
      console.error(error);
      void within(c.close(), c.o.shutdownTimeoutMs, false).then(() => process.exit(1));
    };
    const onException = (e: unknown) => fatal(e, 'uncaughtException');
    const onRejection = (e: unknown) => fatal(e, 'unhandledRejection');
    const onExit = () => void c.close();
    ours.add(onException).add(onRejection);
    process.on('uncaughtException', onException);
    process.on('unhandledRejection', onRejection);
    process.once('beforeExit', onExit);
    return () => {
      process.off('uncaughtException', onException);
      process.off('unhandledRejection', onRejection);
      process.off('beforeExit', onExit);
    };
  }) as Integration['setup'],
});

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
        if (!busy) {
          busy = true;
          const error = args.find((a) => a instanceof Error);
          c.log_(level, args.map((a) => (typeof a === 'string' ? a : a instanceof Error ? a.message : str(a))).join(' '), error ? { exception: error } : undefined);
          busy = false;
        }
        original.apply(console, args);
      };
    }
    return () => Object.assign(console, originals);
  }) as Integration['setup'],
});

/** Lines of source around in-app frames, read from disk once per file. */
function sourceContext(c: ServerClient, lines: number): void {
  const cache = new Map<string, string[] | null>();
  c.on('frames', (list) => {
    let budget = 5;
    for (const e of list as Exception[])
      for (const f of e.stack.slice().reverse()) {
        if (!f.in_app || !f.file.startsWith('/') || f.line > 10_000 || budget <= 0) continue;
        if (!cache.has(f.file)) {
          if (cache.size > 64) cache.delete(cache.keys().next().value!);
          try {
            cache.set(f.file, readFileSync(f.file, 'utf8').split(/\r?\n/));
          } catch {
            cache.set(f.file, null);
          }
        }
        const src = cache.get(f.file);
        if (!src || f.line > src.length) continue;
        const cut = (s: string) => s.slice(0, 256);
        f.pre_context = src.slice(Math.max(0, f.line - 1 - lines), f.line - 1).map(cut);
        f.context_line = cut(src[f.line - 1] ?? '');
        f.post_context = src.slice(f.line, f.line + lines).map(cut);
        budget--;
      }
  });
}

/** Records unsent at exit go to a file, and back into the queue at the next start. */
function spool(c: ServerClient, path: string): void {
  const d = c.d!;
  try {
    const saved = JSON.parse(readFileSync(path, 'utf8')) as { key: string; q: [Category, string][] };
    unlinkSync(path);
    if (saved.key === c.o.key.slice(-8))
      for (const [cat, s] of saved.q) {
        const t = Date.parse(/"timestamp":"([^"]+)"/.exec(s)?.[1] ?? '');
        if (['event', 'identify', 'error'].includes(cat) && !(t < now() - MAX_AGE_MS)) d.push(cat, s);
      }
    if (d.size) d.schedule(0);
  } catch {
    // no spool yet, or an unreadable one
  }
  process.once('exit', () => {
    const q = d.routes.flatMap((r) => (r.otlp ? [] : r.q.map((e) => [e.c, e.s])));
    if (!q.length) return;
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, JSON.stringify({ key: c.o.key.slice(-8), q }), { mode: 0o600 });
    } catch (e) {
      c.log.warn(`could not write the spool at ${path}: ${str(e)}`);
    }
  });
}

function create(options: Options | undefined, defaults: Integration[]): ServerClient {
  const c = new ServerClient(options, new AsyncLocalStorage<Scope>(), defaults);
  if (!c.d) return c;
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
  addBreadcrumb, reset, withTasalio, withScope, enterScope, scopeFromRequest, startSpan, logger, checkIn, withHeartbeat, flush, close,
} = api(get);
export const getClient = (): ServerClient | undefined => G.__tasalio_node__;

/**
 * For serverless functions: waits for what is queued (bounded), through `waitUntil` when the platform
 * has one, so the last records are not frozen with the function.
 */
export async function flushIfServerless(context?: { waitUntil?(p: Promise<unknown>): void }, timeoutMs = 2000): Promise<void> {
  const c = G.__tasalio_node__;
  if (!c) return;
  const p = within(c.flush(), timeoutMs, false);
  const later = waitUntil([context]);
  if (later) return later(p);
  if (['AWS_LAMBDA_FUNCTION_NAME', 'VERCEL', 'NETLIFY', 'K_SERVICE', 'FUNCTIONS_WORKER_RUNTIME'].some((k) => process.env[k])) await p;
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
        await within(flush(), 2000, false);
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
