import { Core, track as coreTrack, identify as coreIdentify, traits, type Actor } from '@tasalio/core/client';
import { remoteConfig } from '@tasalio/core/config';
import type { Category, Reply, Route } from '@tasalio/core/dispatcher';
import { capture, captureMessage as coreMessage, installNoise, type Hint } from '@tasalio/core/errors';
import { gzip, post, type Fetch } from '@tasalio/core/http';
import { FILTERED, reducePath, reduceUrl, sensitive } from '@tasalio/core/normalize';
import type { CommonOptions, Integration } from '@tasalio/core/options';
import { addBreadcrumb, fork, handle, newScope, newTrace, register, setContext, setTag, setTags, setUser, unregister, type Scope, type ScopeHandle, type Trace } from '@tasalio/core/scope';
import { baggage, fromHeaders, propagates, sample, traceparent } from '@tasalio/core/trace';
import { validId } from '@tasalio/core/traits';
import { attempt, cut, hex, isObj, now, str, within, type Props } from '@tasalio/core/util';
import { VERSION } from './version';

export interface ServerOptions extends CommonOptions {
  /** `service.name` on logs and spans. `TASALIO_SERVICE`. */
  service?: string;
  /** Send logs (secret key only). Default `true`. */
  logs?: boolean;
  /** Send spans (secret key only). Default `true`. */
  traces?: boolean;
  beforeSendLog?: CommonOptions['beforeSend'];
  beforeSendSpan?: CommonOptions['beforeSend'];
  /** Ids and tags every record starts with. */
  initialScope?: { userId?: string; deviceId?: string; tags?: Record<string, string> };
  /** Send `console.*` lines as logs too. Default `false`. */
  captureConsole?: boolean;
}

/** What `AsyncLocalStorage` offers; the runtime decides where it comes from. */
export interface Als<T> {
  getStore(): T | undefined;
  run<R>(store: T, fn: () => R): R;
  enterWith?(store: T): void;
}

const SCHEMA = { initialScope: 'o', captureConsole: 'b', processHandlers: 'b', spool: 's', contextLines: 'n' } as const;
type Env = (name: string) => string | undefined;
const env: Env = (name) => (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name] || undefined;
/** Spec section 23, in its order. The pull request head needs the event file, which edge cannot read, so GITHUB_SHA stands for it. */
const RELEASE_VARS = [
  'TASALIO_RELEASE', 'VERCEL_GIT_COMMIT_SHA', 'CF_PAGES_COMMIT_SHA', 'RENDER_GIT_COMMIT', 'RAILWAY_GIT_COMMIT_SHA', 'HEROKU_SLUG_COMMIT', 'HEROKU_BUILD_COMMIT', 'SOURCE_VERSION',
  'GITHUB_SHA', 'CI_MERGE_REQUEST_SOURCE_BRANCH_SHA', 'CI_COMMIT_SHA', 'BITBUCKET_COMMIT', 'CIRCLE_SHA1', 'BUILD_SOURCEVERSION', 'CODEBUILD_RESOLVED_SOURCE_VERSION', 'AWS_COMMIT_ID',
  'BUILDKITE_COMMIT', 'DRONE_COMMIT_SHA', 'SEMAPHORE_GIT_SHA', 'CIRRUS_CHANGE_IN_REPO', 'CM_COMMIT', 'GIT_CLONE_COMMIT_HASH', 'TRAVIS_PULL_REQUEST_SHA', 'COMMIT_REF', 'GIT_COMMIT', 'BUILD_VCS_NUMBER',
];
/** The first set value that is not its own variable's name (an unexpanded template). */
const releaseFrom = (env: Env): string | undefined => RELEASE_VARS.map((name) => (env(name)?.trim() === name ? undefined : env(name)?.trim())).find(Boolean);

/** Options from the code, with `TASALIO_*` variables filling what it left unset (spec section 1). */
export function withEnv(input: unknown, env: Env): Props {
  const o: Props = isObj(input) ? { ...input } : {};
  const fill = (k: string, v: unknown) => o[k] === undefined && v !== undefined && (o[k] = v);
  fill('key', env('TASALIO_KEY'));
  fill('host', env('TASALIO_HOST'));
  fill('release', releaseFrom(env));
  fill('environment', env('TASALIO_ENVIRONMENT') ?? env('VERCEL_ENV'));
  fill('service', env('TASALIO_SERVICE'));
  const flag = (v: string | undefined) => (v === undefined ? undefined : !/^(0|false|off|no)$/i.test(v));
  fill('enabled', flag(env('TASALIO_ENABLED')));
  fill('debug', flag(env('TASALIO_DEBUG')));
  const rate = Number(env('TASALIO_TRACES_SAMPLE_RATE'));
  fill('tracesSampleRate', env('TASALIO_TRACES_SAMPLE_RATE') && rate >= 0 && rate <= 1 ? rate : undefined);
  return o;
}

const SEVERITY = { trace: 1, debug: 5, info: 9, warn: 13, error: 17, fatal: 21 } as const;
export type LogLevel = keyof typeof SEVERITY;
type Value = { stringValue: string } | { intValue: string } | { doubleValue: number } | { boolValue: boolean };
const value = (v: unknown): Value =>
  typeof v === 'boolean' ? { boolValue: v } : typeof v === 'number' ? (Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v }) : { stringValue: cut(typeof v === 'string' ? v : JSON.stringify(v) ?? '', 2048) };
const attrs = (m: Props) => Object.entries(m).filter(([, v]) => v !== undefined && v !== null).slice(0, 128).map(([key, v]) => ({ key, value: value(v) }));
const nanos = (ms: number) => `${Math.round(ms * 1000)}000`;

const OWN_IDS = ['user.id', 'device.id', 'tasalio.device_id', 'session.id'];

/** What OpenTelemetry's span and log exporters have in common. */
export interface Exporter {
  export(records: Array<{ attributes?: Props }>, done: (result: unknown) => void): void;
  shutdown(): Promise<void>;
  forceFlush?(): Promise<void>;
}

export interface SpanOptions {
  kind?: 1 | 2 | 3 | 4 | 5;
  attributes?: Props;
}
interface Live {
  trace: Trace;
  name: string;
  kind: number;
  start: number;
  attributes: Props;
  error?: boolean;
}

/**
 * A backend client: scopes per request or job on `AsyncLocalStorage`, identity from the browser's
 * baggage and cookies, logs and spans over OTLP/JSON, and heartbeats.
 */
export class ServerClient extends Core {
  readonly global: Scope = newScope();
  fetch: Fetch;
  zip: (text: string) => Promise<Uint8Array | null>;
  /** Paths that get a scope but no SERVER span, such as a framework's static files. */
  ignorePath?: (path: string) => boolean;
  private spans = new Map<string, number>();
  private pings: Promise<unknown> = Promise.resolve();
  private configured = false;

  constructor(
    options: unknown,
    public als: Als<Scope> | undefined,
    defaults: Integration[] = [],
    lib = 'tasalio-node',
    /** How this runtime sends and compresses: Node passes `node:https` and `node:zlib`. */
    io: { fetch?: Fetch; zip?: (text: string) => Promise<Uint8Array | null> } = {},
  ) {
    super(withEnv(options, env), lib, VERSION, false, SCHEMA, { flushAt: 100 });
    this.fetch = (this.o.transport as Fetch | undefined) ?? io.fetch ?? (globalThis.fetch.bind(globalThis) as Fetch);
    this.zip = io.zip ?? gzip;
    const seed = isObj(this.o['initialScope']) ? this.o['initialScope'] : {};
    this.global.user = validId(seed['userId']);
    this.global.device = validId(seed['deviceId']);
    if (isObj(seed['tags'])) setTags(this, this.global, seed['tags']);
    const d = this.d;
    if (!d) return;
    d.maxBytes = 16 * 1024 * 1024;
    installNoise(this);
    const resource = JSON.stringify({
      attributes: attrs({
        'service.name': this.o.service || 'unknown_service',
        'service.version': this.o.release || undefined,
        'deployment.environment.name': this.o.environment,
        'telemetry.sdk.name': lib,
        'telemetry.sdk.language': 'nodejs',
        'telemetry.sdk.version': VERSION,
      }),
    });
    const scope = JSON.stringify({ name: lib, version: VERSION });
    const otlp = (path: string, outer: string, inner: string, field: string, rejectedKey: string): Route => ({
      path,
      cats: [path === '/v1/logs' ? 'log' : 'span'],
      max: 1000,
      q: [],
      otlp: {
        wrap: (parts) => `{"${outer}":[{"resource":${resource},"${inner}":[{"scope":${scope},"${field}":[${parts}]}]}]}`,
        decide: (r) => {
          const s = r.status;
          if (s >= 200 && s < 300) return { action: 'drop', wait: 0, code: 'ok' };
          if (s === 0 || s === 429 || s === 502 || s === 503 || s === 504) return { action: 'retry', wait: 0, code: s ? `http_${s}` : 'network' };
          if (s === 413) return { action: 'split', wait: 0, code: 'http_413' };
          return { action: s === 401 || s === 403 ? 'shutdown' : 'drop', wait: 0, code: `http_${s}` };
        },
        rejected: (body) => {
          const p = isObj(body) ? (body['partialSuccess'] ?? body['partial_success']) : undefined;
          return isObj(p) ? Number(p[rejectedKey] ?? 0) || 0 : 0;
        },
      },
    });
    if (this.o.logs) d.routes.push(otlp('/v1/logs', 'resourceLogs', 'scopeLogs', 'logRecords', 'rejectedLogRecords'));
    if (this.o.traces) d.routes.push(otlp('/v1/traces', 'resourceSpans', 'scopeSpans', 'spans', 'rejectedSpans'));
    this.on('flush', (also) => (also as Promise<unknown>[] | undefined)?.push(this.pings));
    this.start(defaults);
  }

  /** Reads `/v1/config` once, in the background. A Worker may do I/O only inside a request, so the edge build calls this from one. */
  configure(): Promise<void> | undefined {
    if (this.configured || !this.d) return undefined;
    this.configured = true;
    return (this.ready = remoteConfig(this, async (url) => this.fetch(url, { headers: { Authorization: `Bearer ${this.o.key}`, 'User-Agent': `${this.lib}/${this.version}` } })).then(() => undefined));
  }

  scope(): Scope {
    return this.als?.getStore() ?? this.global;
  }

  actor(scope: Scope, call: Props = {}): Actor | null {
    const out: Actor = {};
    for (const [opt, key, own] of [['userId', 'user_id', scope.user], ['deviceId', 'device_id', scope.device], ['sessionId', 'session_id', scope.session]] as const) {
      if (call[opt] === undefined || call[opt] === null) {
        if (own) out[key] = own;
        continue;
      }
      const id = validId(call[opt]);
      if (!id) return null;
      out[key] = id;
    }
    return out;
  }

  setUser(scope: Scope, user: unknown): void {
    if (user === null || user === undefined) return void (scope.user = undefined);
    const id = validId(isObj(user) ? user['id'] : user);
    if (!id) return this.log.warn('setUser: needs a user id');
    scope.user = id;
  }

  send(path: string, body: string, compress: boolean): Promise<Reply> {
    return (async () => {
      const zipped = compress && body.length >= 1024 ? await this.zip(body) : null;
      const headers: Record<string, string> = { 'Content-Type': 'application/json', Authorization: `Bearer ${this.o.key}`, 'User-Agent': `${this.lib}/${this.version}` };
      if (zipped) headers['Content-Encoding'] = 'gzip';
      return post(this.fetch, this.o.host + path, { body: (zipped ?? body) as BodyInit, headers }, this.o.requestTimeoutMs);
    })();
  }

  /** Runs `fn` in `scope` (a copy of the current one by default): what it sets stays inside. */
  withScope<T>(fn: (scope: Scope) => T, scope = fork(this.scope())): T {
    return this.als ? this.als.run(scope, () => fn(scope)) : fn(scope);
  }

  /** A fresh scope for a request or job: the client's tags and context, nobody's identity. */
  fresh(): Scope {
    const s = fork(this.global);
    s.user = s.device = s.session = undefined;
    s.props = {};
    s.crumbs = [];
    s.trace = newTrace();
    return s;
  }

  /** Identity and trace of an incoming request, applied to `scope`. */
  adopt(scope: Scope, headers: (name: string) => unknown, request?: Props): Scope {
    const r = fromHeaders(headers, (m) => this.log.warn(m, 'incoming id'));
    scope.trace = r.trace;
    sample(scope.trace, this.o.tracesSampleRate);
    if (r.device) scope.device = r.device;
    if (r.session) scope.session = r.session;
    if (request) scope.request = request;
    return scope;
  }

  /** Server logout: no user, device, session or properties; tags and context stay. */
  reset(): void {
    const s = this.scope();
    s.user = s.device = s.session = undefined;
    s.props = {};
  }

  log_(level: LogLevel, message: unknown, attributes?: unknown): void {
    this.guard('logger', () => {
      const d = this.d;
      if (!d || !this.o.logs) return;
      const scope = this.scope();
      const a: Props = isObj(attributes) ? { ...attributes } : {};
      const exception = a['exception'];
      delete a['exception'];
      if (exception instanceof Error && SEVERITY[level] >= 17) capture(this, exception, { mechanism: 'logger', handled: true, level: level === 'fatal' ? 'fatal' : 'error' });
      if (exception instanceof Error) Object.assign(a, { 'exception.type': exception.name, 'exception.message': exception.message, 'exception.stacktrace': exception.stack && cut(exception.stack, 16_384) });
      const t = now();
      const record: Props = {
        timeUnixNano: nanos(t),
        observedTimeUnixNano: nanos(t),
        severityNumber: SEVERITY[level],
        severityText: level,
        body: { stringValue: cut(str(message), 32_768) },
        attributes: attrs(this.attributes(a, scope)),
        traceId: scope.trace.t,
        spanId: scope.trace.s,
      };
      this.submit('log', record, this.o['beforeSendLog']);
    });
  }

  /**
   * An OpenTelemetry span or log exporter whose records' attributes go through `redactedKeys`, their own
   * user, device and session ids kept. Records are copied, never changed.
   */
  redactExporter<E extends Exporter>(exporter: E): Pick<E, keyof Exporter> {
    const redact = <R extends { attributes?: Props }>(r: R): R => {
      const a = r.attributes;
      if (!a || !Object.keys(a).some((k) => !OWN_IDS.includes(k) && sensitive(k, this.redact))) return r;
      const attributes = Object.fromEntries(Object.entries(a).map(([k, v]) => [k, !OWN_IDS.includes(k) && sensitive(k, this.redact) ? FILTERED : v]));
      // The record's own methods and getters still answer, through the original.
      return Object.create(r, { attributes: { value: attributes, enumerable: true } }) as R;
    };
    const wrapped: Exporter = { export: (records, done) => exporter.export(records.map(redact), done), shutdown: () => exporter.shutdown(), forceFlush: async () => exporter.forceFlush?.() };
    return wrapped as Pick<E, keyof Exporter>;
  }

  /** Attributes through `redactedKeys`, except the ids that link the record to its user, device and session. */
  private attributes(a: Props, scope: Scope): Props {
    const own: Props = { 'user.id': scope.user, 'device.id': scope.device, 'tasalio.device_id': scope.device, 'session.id': scope.session };
    for (const k of Object.keys(own)) own[k] ??= typeof a[k] === 'string' ? a[k] : undefined;
    return { ...this.clean(a, 120), ...own };
  }

  /** Runs `fn` inside a span that is a child of the current one; returns what `fn` returns. */
  startSpan<T>(name: string, fn: () => T, options: SpanOptions = {}): T {
    const parent = this.scope();
    const child = fork(parent);
    child.trace = { ...sample(parent.trace, this.o.tracesSampleRate), s: hex(8), p: parent.trace.s };
    const live: Live = { trace: child.trace, name: str(name), kind: options.kind ?? 1, start: now(), attributes: isObj(options.attributes) ? options.attributes : {} };
    const end = (error?: unknown) => {
      live.error = error !== undefined;
      this.endSpan(live);
    };
    let out: T;
    try {
      out = this.withScope(fn as (s: Scope) => T, child);
    } catch (e) {
      end(e);
      throw e;
    }
    if (out instanceof Promise) return out.then((v) => (end(), v), (e) => (end(e), Promise.reject(e))) as T;
    end();
    return out;
  }

  endSpan(span: Live): void {
    this.guard('span', () => {
      const d = this.d;
      if (!d || !this.o.traces || span.trace.sampled === false) return;
      const n = (this.spans.get(span.trace.t) ?? 0) + 1;
      this.spans.set(span.trace.t, n);
      if (this.spans.size > 10_000) this.spans.delete(this.spans.keys().next().value!);
      if (n > 1000) return d.count('queue_overflow', 'span');
      const record: Props = {
        traceId: span.trace.t,
        spanId: span.trace.s,
        ...(span.trace.p ? { parentSpanId: span.trace.p } : {}),
        ...(span.trace.ts ? { traceState: span.trace.ts } : {}),
        name: span.name,
        kind: span.kind,
        startTimeUnixNano: nanos(span.start),
        endTimeUnixNano: nanos(Math.max(span.start, now())),
        attributes: attrs(this.attributes(span.attributes, this.scope())),
        status: { code: span.error ? 2 : 0 },
      };
      this.submit('span', record, this.o['beforeSendSpan']);
    });
  }

  /**
   * Runs one incoming request in its own scope, with a SERVER span named by its route. `finish`
   * reports the status once the response is done; a 5xx marks the span as an error.
   */
  request<T>(req: { method: string; url: string; headers: (name: string) => unknown }, fn: (finish: (status: number, route?: string) => void) => T): T {
    const path = (() => {
      try {
        return new URL(req.url, 'http://x').pathname;
      } catch {
        return '/';
      }
    })();
    const scope = this.adopt(this.fresh(), req.headers, { method: req.method, url: path });
    const live: Live = { trace: scope.trace, name: '', kind: 2, start: now(), attributes: {} };
    let done = this.guard('ignorePath', () => this.ignorePath?.(path)) === true;
    const finish = (status: number, route?: string) => {
      if (done) return;
      done = true;
      const r = scope.route ?? route;
      const at = r ?? reducePath(path);
      live.name = `${req.method} ${at}`;
      live.error = status >= 500;
      live.attributes = { 'http.request.method': req.method, 'url.path': at, 'http.route': r, 'http.response.status_code': status };
      this.als ? this.als.run(scope, () => this.endSpan(live)) : this.endSpan(live);
    };
    return this.withScope(() => fn(finish), scope);
  }

  /** The SDK's own requests, which get no span. */
  ingest(url: string): boolean {
    return url.startsWith(`${this.o.host}/v1/`);
  }

  /** `traceparent` and `baggage` for an outgoing request, or nothing when `url` is not a target. */
  outgoing(url: string, method = 'GET'): { headers?: Record<string, string>; done: (status: number) => void } {
    const scope = this.scope();
    const targeted = propagates(url, this.targets);
    const span: Live = { trace: { ...scope.trace, s: hex(8), p: scope.trace.s }, name: '', kind: 3, start: now(), attributes: {} };
    let host = '';
    try {
      host = new URL(url).host;
    } catch {
      // a relative or unreadable url gets no span attribute
    }
    return {
      headers: targeted ? { traceparent: traceparent(span.trace), baggage: baggage('', { device_id: scope.device, session_id: scope.session }), ...(span.trace.ts ? { tracestate: span.trace.ts } : {}) } : undefined,
      done: (status) => {
        if (this.ingest(url)) return;
        span.name = method;
        span.error = status === 0 || status >= 500;
        span.attributes = { 'http.request.method': method, 'server.address': host, 'url.full': reduceUrl(url), 'http.response.status_code': status || undefined };
        this.endSpan(span);
      },
    };
  }

  /**
   * Queues a heartbeat ping (api.md section 18.2), sent once and in order after those before it; `flush` and
   * `close` cover it. Never throws; settles `true` once ingest took it.
   */
  checkIn(token: string, status: 'start' | 'ok' | 'fail' | number = 'ok', options: { runId?: string; body?: string } = {}): Promise<boolean> {
    const p = this.pings.then(() => this.ping(token, status, options)).catch(() => false);
    this.pings = p;
    return p;
  }

  private ping(token: string, status: 'start' | 'ok' | 'fail' | number, options: { runId?: string; body?: string }): Promise<boolean> {
    return this.guard('checkIn', async () => {
      if (!this.o.enabled || typeof token !== 'string' || !token) return false;
      const code = typeof status === 'number' && Number.isInteger(status) && status >= 0 && status <= 255;
      // An exit code that is no exit code (-1, NaN, a signal's null) is a failure, never a success.
      const signal = status === 'ok' ? '' : `/${code || status === 'start' ? status : 'fail'}`;
      const url = `${this.o.host}/v1/check-ins/${encodeURIComponent(token)}${signal}${options.runId ? `?rid=${encodeURIComponent(options.runId)}` : ''}`;
      const reply = await post(this.fetch, url, { body: options.body?.slice(0, 10_000) ?? '', headers: { 'Content-Type': 'text/plain', 'User-Agent': `${this.lib}/${this.version}` } }, this.o.requestTimeoutMs);
      if (reply.status >= 200 && reply.status < 300) return true;
      this.log.warn(`heartbeat ping for ${token.slice(0, 6)}… answered ${reply.status || 'nothing'}`, 'checkIn');
      return false;
    }) ?? Promise.resolve(false);
  }

  /** `start`, then `ok` or `fail` with the error's message; returns what `fn` returns and throws what it throws. */
  async withHeartbeat<T>(token: string, fn: () => T | Promise<T>): Promise<T> {
    const runId = hex(8);
    void this.checkIn(token, 'start', { runId });
    try {
      const out = await fn();
      void this.checkIn(token, 'ok', { runId });
      return out;
    } catch (error) {
      void this.checkIn(token, 'fail', { runId, body: error instanceof Error ? `${error.name}: ${error.message}\n${error.stack ?? ''}` : str(error) });
      throw error;
    }
  }
}

/** The SDK's functions over the current client, the same in every server runtime. */
export function api(get: () => ServerClient | undefined) {
  const call = <T>(fn: (c: ServerClient) => T, fallback: T): T => {
    const c = get();
    return c ? (c.guard('call', () => fn(c)) ?? fallback) : fallback;
  };
  const on =
    <A extends unknown[]>(fn: (c: ServerClient, s: Scope, ...a: A) => void) =>
    (...a: A) => {
      const c = get();
      c?.guard('call', () => fn(c, c.scope(), ...a));
    };
  /** A callback that is not one is a logged no-op (spec section 21); what the callback throws goes through. */
  const callable = (fn: unknown, name: string): fn is (...a: never[]) => unknown => typeof fn === 'function' || (get()?.log.warn(`${name} needs a function`), false);
  return {
    track: (name: string, properties?: Record<string, unknown>, options?: { userId?: string; deviceId?: string; sessionId?: string; timestamp?: Date | number }) => call((c) => coreTrack(c, name, properties, options), undefined),
    identify: (userId: string | number, set?: Record<string, unknown> | null, setOnce?: Record<string, unknown> | null, options?: { deviceId?: string }) => call((c) => coreIdentify(c, userId, set, setOnce, options), undefined),
    setTraits: (userId: string, set?: Record<string, unknown> | null, setOnce?: Record<string, unknown> | null) => call((c) => c.guard('setTraits', () => traits(c, validId(userId), { $set: set, $set_once: setOnce })), undefined),
    unsetTraits: (userId: string, keys: string[]) => call((c) => c.guard('unsetTraits', () => traits(c, validId(userId), { $unset: keys })), undefined),
    captureException: (error: unknown, hint?: Hint) => call((c) => capture(c, error, hint), ''),
    captureMessage: (message: string, level?: 'fatal' | 'error' | 'warning' | 'info' | Hint, hint?: Hint) => call((c) => coreMessage(c, message, level, hint), ''),
    setUser: on(setUser) as (user: string | number | { id: string | number } | null) => void,
    setTag: on(setTag) as (key: string, value: string | number | boolean) => void,
    setTags: on(setTags) as (tags: Record<string, string | number | boolean>) => void,
    setContext: on(setContext) as (name: string | Record<string, unknown>, context?: Record<string, unknown> | null) => void,
    register: on(register) as (properties: Record<string, unknown>) => void,
    registerOnce: on((c, s, p: unknown) => register(c, s, p, true)) as (properties: Record<string, unknown>) => void,
    unregister: on(unregister) as (key: string) => void,
    addBreadcrumb: on(addBreadcrumb) as (crumb: { category?: string; message?: string; level?: string; data?: Record<string, unknown> }) => void,
    reset: () => call((c) => c.reset(), undefined),
    /** Wraps a fetch-style handler: see the README for Workers, Deno, Bun and Vercel Edge. */
    withTasalio: <H extends Handler>(handler: H): H => wrapFetch(() => get(), handler),
    /** Runs `fn` with a copy of the current scope; returns what `fn` returns, its exception goes through. */
    withScope: <T>(fn: (scope: ScopeHandle) => T): T => {
      if (!callable(fn, 'withScope')) return undefined as T;
      const c = get();
      return c ? c.withScope((s) => fn(handle(c, s))) : fn(handle(c));
    },
    /** Runs `fn` in a fresh scope for a new request or job. */
    enterScope: <T>(fn: (scope: ScopeHandle) => T): T => {
      if (!callable(fn, 'enterScope')) return undefined as T;
      const c = get();
      return c ? c.withScope((s) => fn(handle(c, s)), c.fresh()) : fn(handle(c));
    },
    /** Applies an incoming request's trace, device and session to the current scope. */
    scopeFromRequest: (req: { headers?: Record<string, string | string[] | undefined> | Headers }): void =>
      call((c) => {
        const h = req?.headers;
        const get = (n: string) => (h instanceof Headers ? h.get(n) : isObj(h) ? (h[n] ?? h[n.toLowerCase()]) : undefined);
        c.adopt(c.scope(), get);
      }, undefined),
    startSpan: <T>(name: string, fn: () => T, options?: SpanOptions): T => {
      if (!callable(fn, 'startSpan')) return undefined as T;
      const c = get();
      return c ? c.startSpan(name, fn, options) : fn();
    },
    logger: Object.fromEntries((Object.keys(SEVERITY) as LogLevel[]).map((l) => [l, (message: string, attributes?: Record<string, unknown>) => call((c) => c.log_(l, message, attributes), undefined)])) as Record<LogLevel, (message: string, attributes?: Record<string, unknown>) => void>,
    checkIn: (token: string, status?: 'start' | 'ok' | 'fail' | number, options?: { runId?: string }) => call((c) => c.checkIn(token, status, options), Promise.resolve(false)),
    withHeartbeat: <T>(token: string, fn: () => T | Promise<T>): Promise<T> => {
      if (!callable(fn, 'withHeartbeat')) return Promise.resolve(undefined as T);
      const c = get();
      return c ? c.withHeartbeat(token, fn) : Promise.resolve(fn());
    },
    flush: (timeoutMs?: number) => call((c) => c.flush(timeoutMs), Promise.resolve(true)),
    close: (timeoutMs?: number) => call((c) => c.close(timeoutMs), Promise.resolve(true)),
    getClient: get,
  };
}

export type Handler = (request: Request, ...rest: any[]) => Response | Promise<Response>;
type WaitUntil = { waitUntil?(p: Promise<unknown>): void };
type Later = (p: Promise<unknown>) => void;

/** The platform's `waitUntil`: a handler argument's (Workers, Vercel Edge, Netlify), Supabase's `EdgeRuntime`, or Vercel's request context. */
export function waitUntil(rest: unknown[] = []): Later | undefined {
  const g = globalThis as { EdgeRuntime?: WaitUntil } & Record<symbol, { get?(): WaitUntil | undefined } | undefined>;
  const at = [...rest, g.EdgeRuntime, g[Symbol.for('@vercel/request-context')]?.get?.()].find((r): r is WaitUntil => isObj(r) && attempt(() => typeof r['waitUntil'] === 'function', false));
  return at && ((p) => at.waitUntil!(p));
}

const SERVERLESS = ['AWS_LAMBDA_FUNCTION_NAME', 'LAMBDA_TASK_ROOT', 'VERCEL', 'NETLIFY', 'K_SERVICE', 'FUNCTIONS_WORKER_RUNTIME', 'CF_PAGES'];

/**
 * Sends what is queued within `shutdownTimeoutMs`, and what was queued while that ran, so a request's
 * last records leave before the platform freezes.
 */
export async function drain(c: ServerClient, ms = c.o.shutdownTimeoutMs): Promise<void> {
  const end = now() + ms;
  for (let i = 0; i < 3 && c.d?.size && now() < end; i++) if (!(await within(c.flush(), end - now(), false))) return;
}

/**
 * Flushes at the end of a request only where the process may freeze after it: through `waitUntil` when the
 * platform has one, awaited on serverless platforms without one, and not at all on a long-running server.
 */
export function flushIfServerless(c: ServerClient | undefined, rest: unknown[] = [], ms?: number): Promise<void> {
  if (!c?.d) return Promise.resolve();
  const later = waitUntil(rest);
  if (later) {
    c.d.timers = false;
    later(drain(c, ms));
    return Promise.resolve();
  }
  return SERVERLESS.some((k) => env(k)) ? drain(c, ms) : Promise.resolve();
}

/**
 * Wraps a fetch-style handler (Workers, Deno, Bun, Vercel Edge, Supabase Edge Functions, TanStack Start):
 * each request runs in its own scope with a SERVER span, its error is reported, and what it queued is
 * flushed where the runtime may freeze. A streamed body ends the span when it finishes.
 */
export function wrapFetch<H extends Handler>(client: (rest: unknown[]) => ServerClient | undefined, handler: H): H {
  return (async (request: Request, ...rest: unknown[]) => {
    const c = client(rest);
    // Already inside a request the http integration opened: one scope and one span per request.
    if (!c?.d || c.als?.getStore()) return handler(request, ...rest);
    const config = c.configure();
    if (config) waitUntil(rest)?.(config);
    return c.request({ method: request.method, url: request.url, headers: (n) => request.headers.get(n) }, async (finish) => {
      let res: Response;
      try {
        res = await handler(request, ...rest);
      } catch (error) {
        capture(c, error, { handled: false, mechanism: 'framework' });
        finish(500);
        await flushIfServerless(c, rest);
        throw error;
      }
      const streamed = c.guard('stream', () => stream(res, () => finish(res.status)));
      if (!streamed) {
        finish(res?.status);
        await flushIfServerless(c, rest);
        return res;
      }
      const later = waitUntil(rest);
      if (later) {
        c.d!.timers = false;
        later(within(streamed.ended, 30_000, undefined).then(() => drain(c)));
      }
      else void streamed.ended.then(() => flushIfServerless(c, rest));
      return streamed.res;
    });
  }) as H;
}

/** A body still being written (no `Content-Length`) is passed through, and `end` runs once it is done or cancelled. */
function stream(res: Response, end: () => void): { res: Response; ended: Promise<void> } | undefined {
  if (!(res instanceof Response) || !res.body || res.status === 101 || res.headers.has('content-length') || (res as { webSocket?: unknown }).webSocket) return;
  let done!: () => void;
  const ended = new Promise<void>((r) => (done = r)).then(end);
  const body = res.body.pipeThrough(new TransformStream({ flush: done, cancel: done } as Transformer));
  return { res: new Response(body, res), ended };
}

export type Wrap = <H extends Handler>(...a: [handler: H] | [options: ServerOptions | ((env: any) => ServerOptions), handler: H]) => H;

/**
 * `withTasalio(handler)`, or `withTasalio(options, handler)`: `start` makes the client on the first request
 * when there is none, from `options` (or a function of the handler's `env`, as on Workers).
 */
export const wrapper =
  (get: () => ServerClient | undefined, start: (options: unknown, env: unknown) => unknown): Wrap =>
  (...a) => {
    const [options, handler] = a.length > 1 ? a : [undefined, a[0]];
    const wrapped = wrapFetch(get, handler as Handler);
    return (async (request: Request, ...rest: unknown[]) => {
      if (!get()) await start(typeof options === 'function' ? (options as (env: unknown) => unknown)(rest[0] ?? {}) : options, rest[0]);
      return wrapped(request, ...rest);
    }) as never;
  };
export type { Scope, Category };
