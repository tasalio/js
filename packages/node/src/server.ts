import { Core, track as coreTrack, identify as coreIdentify, traits, type Actor } from '@tasalio/core/client';
import { remoteConfig } from '@tasalio/core/config';
import type { Category, Reply, Route } from '@tasalio/core/dispatcher';
import { capture, captureMessage as coreMessage, installNoise, type Hint } from '@tasalio/core/errors';
import { gzip, post, type Fetch } from '@tasalio/core/http';
import { BOTS, OTLP_BODY, OTLP_LONG_VALUE, SLACK } from '@tasalio/core/limits';
import { clean, reducePath, reduceUrl } from '@tasalio/core/normalize';
import { FILTERED, OWN_IDS, redactText, scrubTelemetry, sensitive, SPAN_URLS } from '@tasalio/core/redact';
import type { CommonOptions, Integration } from '@tasalio/core/options';
import { addBreadcrumb, fork, handle, newScope, newTrace, register, setContext, setTag, setTags, setUser, unregister, type Scope, type ScopeHandle, type Trace } from '@tasalio/core/scope';
import { baggage, fromHeaders, propagates, sample, traceparent } from '@tasalio/core/trace';
import { validId } from '@tasalio/core/traits';
import { attempt, bytes, cut, hex, isObj, mono, now, sleep, str, tail, timer, uuid, within, type Props } from '@tasalio/core/util';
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
  /** Send `console.*` lines as logs too: `true` for all of them, or the methods to take, such as `['warn', 'error']`. Default `false`. */
  captureConsole?: boolean | ('debug' | 'log' | 'info' | 'warn' | 'error')[];
  /** The lowest level sent as a log, by the built-in logger and every hook; `off` sends none. Default `info`. `TASALIO_LOG_LEVEL`. */
  logLevel?: LogLevel | 'off';
  /** Log lines a second, in bursts of ten times as many; the rest are dropped and counted. Default 1000; 0 turns it off. `TASALIO_MAX_LOGS_PER_SECOND`. */
  maxLogsPerSecond?: number;
  /**
   * Heartbeat check-ins. Default `true`, and `false` when `environment` is development, dev, local, test or testing.
   * `'all'` also checks in every scheduled job by its name, and sends nothing in those environments either. `TASALIO_HEARTBEATS`.
   */
  heartbeats?: boolean | 'all';
  /** The values of environment variables with a secret's name become `[Filtered]` wherever they appear. Default `true`. */
  redactEnvValues?: boolean;
  /** Request headers an error carries besides the seven safe ones. A secret's or an address's is still left out. */
  requestHeaders?: string[];
  /** Sent as `host.name`. The machine's own name is never read. */
  serverName?: string;
}

/** What creates or updates a heartbeat from code (api.md section 18.2). */
export interface MonitorConfig {
  name?: string;
  /** A cron expression. */
  schedule?: string;
  interval_seconds?: number;
  /** An IANA name. */
  timezone?: string;
  /** Minutes. */
  grace?: number;
}
export interface CheckInOptions {
  /** Pairs a start with its finish. */
  runId?: string;
  durationMs?: number;
  /** The run's log: its last 10,000 bytes are kept. */
  output?: string;
  monitor?: MonitorConfig;
  eventId?: string;
}
export interface Heartbeat {
  /** The worker's loop is alive. Once called, a timer ping goes only after a tick. */
  tick(): void;
  stop(): void;
}

/** What `AsyncLocalStorage` offers; the runtime decides where it comes from. */
export interface Als<T> {
  getStore(): T | undefined;
  run<R>(store: T, fn: () => R): R;
  enterWith?(store: T): void;
}

const SCHEMA = {
  initialScope: 'o', captureConsole: 'x', processHandlers: 'b', spool: 's', contextLines: 'n', sourceContextLines: 'n', logLevel: 's', maxLogsPerSecond: 'n',
  heartbeats: 'x', handleSignals: 'b', redactEnvValues: 'b', requestHeaders: 'a', serverName: 's',
} as const;
type Env = (name: string) => string | undefined;
const env: Env = (name) => (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name] || undefined;
/** Spec section 23, in its order. The pull request head needs the event file, which edge cannot read, so GITHUB_SHA stands for it. */
const RELEASE_VARS = [
  'TASALIO_RELEASE', 'VERCEL_GIT_COMMIT_SHA', 'CF_PAGES_COMMIT_SHA', 'RENDER_GIT_COMMIT', 'RAILWAY_GIT_COMMIT_SHA', 'HEROKU_SLUG_COMMIT', 'HEROKU_BUILD_COMMIT', 'SOURCE_VERSION', 'KAMAL_VERSION',
  'GITHUB_SHA', 'CI_MERGE_REQUEST_SOURCE_BRANCH_SHA', 'CI_COMMIT_SHA', 'BITBUCKET_COMMIT', 'CIRCLE_SHA1', 'BUILD_SOURCEVERSION', 'CODEBUILD_RESOLVED_SOURCE_VERSION', 'AWS_COMMIT_ID',
  'BUILDKITE_COMMIT', 'DRONE_COMMIT_SHA', 'SEMAPHORE_GIT_SHA', 'CIRRUS_CHANGE_IN_REPO', 'CM_COMMIT', 'GIT_CLONE_COMMIT_HASH', 'TRAVIS_PULL_REQUEST_SHA', 'COMMIT_REF', 'GIT_COMMIT', 'BUILD_VCS_NUMBER',
];
/** The first set value that is not an unexpanded template: its own variable's name, `$NAME` or `${NAME}`. */
const releaseFrom = (env: Env): string | undefined => RELEASE_VARS.map((name) => env(name)?.trim()).find((v, i) => v && v !== RELEASE_VARS[i] && !/^\$\{?\w+\}?$/.test(v));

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
  fill('heartbeats', env('TASALIO_HEARTBEATS')?.toLowerCase() === 'all' ? 'all' : flag(env('TASALIO_HEARTBEATS')));
  fill('handleSignals', flag(env('TASALIO_HANDLE_SIGNALS')));
  fill('logLevel', env('TASALIO_LOG_LEVEL')?.toLowerCase());
  const logs = Number(env('TASALIO_MAX_LOGS_PER_SECOND'));
  fill('maxLogsPerSecond', env('TASALIO_MAX_LOGS_PER_SECOND') && logs >= 0 ? logs : undefined);
  const rate = Number(env('TASALIO_TRACES_SAMPLE_RATE'));
  fill('tracesSampleRate', env('TASALIO_TRACES_SAMPLE_RATE') && rate >= 0 && rate <= 1 ? rate : undefined);
  return o;
}

const SEVERITY = { trace: 1, debug: 5, info: 9, warn: 13, error: 17, fatal: 21 } as const;
export type LogLevel = keyof typeof SEVERITY;
/** OpenTelemetry's numbers for the level names other loggers use (spec section 9). */
const NAMED: Record<string, number> = { ...SEVERITY, silly: 1, verbose: 5, http: 9, notice: 10, warning: 13, crit: 18, critical: 18, alert: 19, emerg: 21, emergency: 21 };
const DEV = ['development', 'dev', 'local', 'test', 'testing'];
const TOKEN = /^[\da-f]{32}$/;
const SAFE_HEADERS = ['accept', 'accept-language', 'content-length', 'content-type', 'host', 'referer', 'user-agent'];
const SECRET_HEADER = /auth|token|secret|password|passwd|pwd|key|jwt|bearer|sso|saml|csrf|xsrf|credential|session|sid|identity|signature|cookie/;
const IP_HEADER = /forwarded|(^|-)ip$/;
/** Crawlers, headless browsers and Tasalio's own uptime probe: their requests get no span (spec section 10). */
const BOT = new RegExp(BOTS.join('|'), 'i');
type Value = { stringValue: string } | { intValue: string } | { doubleValue: number } | { boolValue: boolean };
const value = (v: unknown): Value =>
  typeof v === 'boolean' ? { boolValue: v } : typeof v === 'number' ? (Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v }) : { stringValue: cut(typeof v === 'string' ? v : JSON.stringify(v) ?? '', OTLP_LONG_VALUE + SLACK) };
const attrs = (m: Props) => Object.entries(m).filter(([, v]) => v !== undefined && v !== null).slice(0, 128).map(([key, v]) => ({ key, value: value(v) }));
const nanos = (ms: number) => `${Math.round(ms * 1000)}000`;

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
  /** OpenTelemetry's active span, set by `register()`: records join it, and OpenTelemetry makes the SERVER and CLIENT spans. */
  otel?: () => Trace | undefined;
  private spans = new Map<string, number>();
  private pings: Promise<unknown> = Promise.resolve();
  private waiting = 0;
  /** Handles and tokens ingest answered 404 for: a deleted heartbeat does not come back by itself. */
  private gone = new Set<string>();
  private refused = new Set<string>();
  private beats = new Map<string, Heartbeat>();
  private beating = false;
  private configured = false;
  /** The scope the SDK's own requests run in, so what an HTTP client logs about them never becomes a record. */
  private readonly sending: Scope = newScope();
  private floor: number;
  private logTokens: [left: number, at: number] = [0, 0];

  constructor(
    options: unknown,
    public als: Als<Scope> | undefined,
    defaults: Integration[] = [],
    lib = 'tasalio-node',
    /** How this runtime sends and compresses: Node passes `node:https` and `node:zlib`. */
    io: { fetch?: Fetch; zip?: (text: string) => Promise<Uint8Array | null> } = {},
  ) {
    super(withEnv(options, env), lib, VERSION, false, SCHEMA, { flushAt: 100, maxQueueSize: 10_000, logLevel: 'info', maxLogsPerSecond: 1000, redactEnvValues: true, requestHeaders: [] });
    this.floor = this.o['logLevel'] === 'off' ? Infinity : (SEVERITY[this.o['logLevel'] as LogLevel] ?? SEVERITY.info);
    this.logTokens = [Number(this.o['maxLogsPerSecond']) * 10, mono()];
    const beats = this.o.$given['heartbeats'];
    this.beating = this.o.enabled && (beats === true || (beats !== false && !DEV.includes(this.o.environment)));
    if (this.o['redactEnvValues'])
      for (const [name, v] of Object.entries((globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {}))
        // The working directory matches `pwd`, and as a secret it would filter every path in every stack.
        if (v && name !== 'PWD' && name !== 'OLDPWD' && !/^\d+$/.test(v) && bytes(v) >= 12 && sensitive(name, this.redact)) this.secrets.push(v);
    this.fetch = (this.o.transport as Fetch | undefined) ?? io.fetch ?? (globalThis.fetch.bind(globalThis) as Fetch);
    this.zip = io.zip ?? gzip;
    const seed = isObj(this.o['initialScope']) ? this.o['initialScope'] : {};
    this.global.user = validId(seed['userId']);
    this.global.device = validId(seed['deviceId']);
    if (isObj(seed['tags'])) setTags(this, this.global, seed['tags']);
    const d = this.d;
    if (!d) return;
    installNoise(this);
    const resource = JSON.stringify({
      attributes: attrs({
        'service.name': this.o.service || 'unknown_service',
        'service.version': this.o.release || undefined,
        'deployment.environment.name': this.o.environment,
        'telemetry.sdk.name': lib,
        'telemetry.sdk.language': 'nodejs',
        'telemetry.sdk.version': VERSION,
        'process.pid': (globalThis as { process?: { pid?: number } }).process?.pid,
        'host.name': this.o['serverName'] || undefined,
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
          // A monthly cap, a full disk or a key without the otlp scope: each ends or costs nothing to ask again (spec section 15.3).
          if (s === 403) return { action: 'hold', wait: 3600, code: 'http_403' };
          return { action: s === 401 ? 'shutdown' : 'drop', wait: 0, code: `http_${s}` };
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

  /** Reads `/v1/config` in the background, and with `again` once more each `max-age`. A Worker may do I/O only inside a request, so the edge build calls this from one. */
  configure(again = false): Promise<void> | undefined {
    if (this.configured || !(this.d ?? this.paused)) return undefined;
    this.configured = true;
    let age = 0;
    const get = async (url: string) => {
      const r = await this.quietly(() => this.fetch(url, { headers: { Authorization: `Bearer ${this.o.key}`, 'User-Agent': `${this.lib}/${this.version}` } }));
      age = Number(/max-age=(\d+)/.exec(r.headers?.get('cache-control') ?? '')?.[1] ?? 0);
      return r;
    };
    return (this.ready = remoteConfig(this, get).then(() => {
      // A long-lived process reads it again once its max-age, a minute at least, has passed: a lifted restriction ends without a restart.
      if (again && !this.closed && (this.d ?? this.paused)) timer(() => ((this.configured = false), void this.configure(true)), Math.max(60, age) * 1000);
    }));
  }

  scope(): Scope {
    return this.als?.getStore() ?? this.global;
  }

  override trace(scope: Scope): Trace {
    return this.otel?.() ?? scope.trace;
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
    return this.quietly(() =>
      post(
        this.fetch,
        (async (): Promise<[string, RequestInit]> => {
          const zipped = compress && body.length >= 1024 ? await this.zip(body) : null;
          const headers: Record<string, string> = { 'Content-Type': 'application/json', Authorization: `Bearer ${this.o.key}`, 'User-Agent': `${this.lib}/${this.version}` };
          if (zipped) headers['Content-Encoding'] = 'gzip';
          return [this.o.host + path, { body: (zipped ?? body) as BodyInit, headers }];
        })(),
        this.o.requestTimeoutMs,
      ),
    );
  }

  private quietly<T>(fn: () => T): T {
    return this.als ? this.als.run(this.sending, fn) : fn();
  }

  override close(timeoutMs?: unknown): Promise<boolean> {
    for (const beat of [...this.beats.values()]) beat.stop();
    return super.close(timeoutMs);
  }

  /**
   * The headers an error's request carries (spec section 19.4): the seven safe ones and `requestHeaders`, or all of them
   * with `sendDefaultPii`. A secret's name gives `[Filtered]`, an address needs `sendDefaultPii`, and `referer` is reduced.
   */
  headers(all: Iterable<[string, unknown]>): Props {
    const out: Props = {};
    const pii = this.o.sendDefaultPii === true;
    const named = (this.o['requestHeaders'] as unknown[]).map((h) => str(h).toLowerCase());
    for (const [name, v] of all) {
      const n = name.toLowerCase();
      if (v === undefined || v === null || !(pii || SAFE_HEADERS.includes(n) || (named.includes(n) && !IP_HEADER.test(n)))) continue;
      const s = Array.isArray(v) ? v.join(', ') : str(v);
      out[name] = SECRET_HEADER.test(n) || sensitive(name, this.redact) ? FILTERED : n === 'referer' ? reduceUrl(s) : s;
    }
    return out;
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

  /** One log record. `level` is the source's own name for it, and `severity` its OpenTelemetry number when the name does not say. */
  log_(level: string, message: unknown, attributes?: unknown, severity = NAMED[level] ?? SEVERITY.info): void {
    this.guard('logger', () => {
      const d = this.d;
      const scope = this.scope();
      if (!d || !this.o.logs || severity < this.floor || this.log.busy || scope === this.sending) return;
      const rate = Number(this.o['maxLogsPerSecond']);
      if (rate > 0) {
        const t = mono();
        const left = Math.min(rate * 10, this.logTokens[0] + ((t - this.logTokens[1]) * rate) / 1000);
        this.logTokens = [Math.max(0, left - 1), t];
        if (left < 1) {
          this.log.warn(`more than ${rate} log lines a second: the newest are dropped (maxLogsPerSecond)`, 'log valve');
          return d.count('ratelimit', 'log');
        }
      }
      const map = isObj(message) && !(message instanceof Error);
      const a: Props = { ...(map ? (message as Props) : {}), ...(isObj(attributes) ? attributes : {}) };
      const exception = message instanceof Error ? message : a['exception'];
      delete a['exception'];
      if (exception instanceof Error && severity >= SEVERITY.error) capture(this, exception, { mechanism: 'logger', handled: true, level: severity >= SEVERITY.fatal ? 'fatal' : 'error' });
      const shaped = this.attributes(a, scope);
      if (exception instanceof Error) Object.assign(shaped, { 'exception.type': exception.name, 'exception.message': exception.message, 'exception.stacktrace': exception.stack });
      const body = message instanceof Error ? `${message.name}: ${message.message}` : map ? (JSON.stringify(this.clean(message, 120)) ?? '') : str(message);
      const t = now();
      const record: Props = {
        timeUnixNano: nanos(t),
        observedTimeUnixNano: nanos(t),
        severityNumber: severity,
        severityText: level.toLowerCase(),
        body: { stringValue: cut(body, OTLP_BODY + SLACK) },
        attributes: attrs(shaped),
        traceId: this.trace(scope).t,
        spanId: this.trace(scope).s,
      };
      this.submit('log', record, this.o['beforeSendLog']);
    });
  }

  /**
   * An OpenTelemetry span or log exporter whose records pass redaction first: attributes under `redactedKeys`
   * (their own user, device and session ids kept), URL and path attributes reduced, and every string value, name
   * and body through the value patterns. Records are copied, never changed.
   */
  redactExporter<E extends Exporter>(exporter: E): Pick<E, keyof Exporter> {
    const own = [...OWN_IDS, 'tasalio.device_id'];
    const redact = <R extends { attributes?: Props; name?: unknown; body?: unknown }>(r: R): R => {
      const over: PropertyDescriptorMap = {};
      for (const k of ['name', 'body'] as const) {
        const v = r[k];
        if (typeof v === 'string' && redactText(v, this.secrets) !== v) over[k] = { value: redactText(v, this.secrets), enumerable: true };
      }
      const a = r.attributes;
      if (a) {
        const attributes: Props = {};
        let changed = false;
        for (const [k, v] of Object.entries(a)) {
          attributes[k] = own.includes(k) ? v : sensitive(k, this.redact) ? FILTERED : typeof v === 'string' ? redactText(SPAN_URLS.get(k)?.(v) ?? v, this.secrets) : v;
          changed ||= attributes[k] !== v;
        }
        if (changed) over['attributes'] = { value: attributes, enumerable: true };
      }
      // The record's own methods and getters still answer, through the original.
      return Object.keys(over).length ? (Object.create(r, over) as R) : r;
    };
    const wrapped: Exporter = { export: (records, done) => exporter.export(records.map(redact), done), shutdown: () => exporter.shutdown(), forceFlush: async () => exporter.forceFlush?.() };
    return wrapped as Pick<E, keyof Exporter>;
  }

  /** Attributes bounded for OTLP, with the ids that link the record to its user, device and session as they are. */
  protected scrub(category: Category, r: Props): Props {
    return category === 'log' || category === 'span' ? scrubTelemetry(this, r, category === 'span') : super.scrub(category, r);
  }

  private attributes(a: Props, scope: Scope): Props {
    const own: Props = { 'user.id': scope.user, 'device.id': scope.device, 'tasalio.device_id': scope.device, 'session.id': scope.session };
    for (const k of Object.keys(own)) own[k] ??= typeof a[k] === 'string' ? a[k] : undefined;
    return { ...clean(a, { redact: this.redact, keys: 120, string: OTLP_LONG_VALUE + SLACK }), ...own };
  }

  /** Runs `fn` inside a span that is a child of the current one; returns what `fn` returns. */
  startSpan<T>(name: string, fn: () => T, options: SpanOptions = {}): T {
    const parent = this.scope();
    const child = fork(parent);
    const up = sample(this.trace(parent), this.o.tracesSampleRate);
    child.trace = { ...up, s: hex(8), p: up.s };
    const live: Live = { trace: child.trace, name: str(name), kind: options.kind ?? 1, start: now(), attributes: isObj(options.attributes) ? options.attributes : {} };
    const end = (error?: unknown) => {
      live.error = error !== undefined;
      this.endSpan(live, child);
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

  endSpan(span: Live, scope = this.scope()): void {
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
        attributes: attrs(this.attributes(span.attributes, scope)),
        status: { code: span.error ? 2 : 0 },
      };
      this.submit('span', record, this.o['beforeSendSpan']);
    });
  }

  /**
   * Runs one incoming request in its own scope, with a SERVER span named by its route. `finish`
   * reports the status once the response is done; a 5xx marks the span as an error.
   */
  request<T>(req: { method: string; url: string; headers: (name: string) => unknown; all?: () => Iterable<[string, unknown]> }, fn: (finish: (status: number, route?: string) => void) => T): T {
    const path = (() => {
      try {
        return new URL(req.url, 'http://x').pathname;
      } catch {
        return '/';
      }
    })();
    const request: Props = { method: req.method, url: path };
    const all = req.all;
    // Read when an error copies the request, so a request that fails nowhere pays nothing for its headers.
    if (all) Object.defineProperty(request, 'headers', { enumerable: true, get: () => this.guard('headers', () => this.headers(all())) });
    const scope = this.adopt(this.fresh(), req.headers, request);
    const live: Live = { trace: scope.trace, name: '', kind: 2, start: now(), attributes: {} };
    let done = !!this.otel || this.guard('ignorePath', () => this.ignorePath?.(path)) === true || BOT.test(str(req.headers('user-agent') ?? ''));
    const finish = (status: number, route?: string) => {
      if (done) return;
      done = true;
      const r = scope.route ?? route;
      const at = r ?? reducePath(path);
      live.name = `${req.method} ${at}`;
      live.error = status >= 500;
      live.attributes = { 'http.request.method': req.method, 'url.path': at, 'http.route': r, 'http.response.status_code': status };
      this.endSpan(live, scope);
    };
    return this.withScope(() => fn(finish), scope);
  }

  /** The SDK's own requests, which get no span. */
  ingest(url: string): boolean {
    return url.startsWith(`${this.o.host}/v1/`);
  }

  /** `<meta>` tags that carry this request's trace and identity into the page it renders (spec section 4.4); `''` outside a request. */
  traceMeta(): string {
    const scope = this.als?.getStore();
    if (!scope) return '';
    const esc = (v: string) => v.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
    const bag = baggage({ device_id: scope.device, session_id: scope.session });
    return `<meta name="traceparent" content="${esc(traceparent(this.trace(scope)))}">${bag ? `\n<meta name="baggage" content="${esc(bag)}">` : ''}`;
  }

  /** `traceparent` and `baggage` for an outgoing request, or nothing when `url` is not a target. */
  outgoing(url: string, method = 'GET'): { headers?: Record<string, string>; done: (status: number) => void } {
    const scope = this.scope();
    const targeted = propagates(url, this.targets);
    const bag = baggage({ device_id: scope.device, session_id: scope.session });
    const span: Live = { trace: { ...scope.trace, s: hex(8), p: scope.trace.s }, name: '', kind: 3, start: now(), attributes: {} };
    let host = '';
    try {
      host = new URL(url).host;
    } catch {
      // a relative or unreadable url gets no span attribute
    }
    return {
      headers: targeted ? { ...(this.otel ? {} : { traceparent: traceparent(span.trace), ...(span.trace.ts ? { tracestate: span.trace.ts } : {}) }), ...(bag ? { baggage: bag } : {}) } : undefined,
      done: (status) => {
        if (this.ingest(url) || this.otel) return;
        span.name = method;
        span.error = status === 0 || status >= 500;
        span.attributes = { 'http.request.method': method, 'server.address': host, 'url.full': reduceUrl(url), 'http.response.status_code': status || undefined };
        this.endSpan(span, scope);
      },
    };
  }

  /**
   * One check-in by the heartbeat's handle, or a ping when `handle` is a 32-hex token (api.md section 18.2). Sent in
   * the background, in order after those before it; `flush` and `close` cover it. Never throws; settles `true` once
   * ingest took it.
   */
  checkIn(handle: string, status: 'start' | 'ok' | 'fail' | number = 'ok', options: CheckInOptions = {}): Promise<boolean> {
    const job = this.guard('checkIn', () => this.ping(handle, status, isObj(options) ? options : {}));
    if (!job) return Promise.resolve(false);
    if (this.waiting >= 100) {
      this.log.warn('more than 100 check-ins waiting: the newest was dropped', 'checkIn full');
      return Promise.resolve(false);
    }
    this.waiting++;
    const p = this.pings.then(job).catch(() => false).finally(() => this.waiting--);
    this.pings = p;
    return p;
  }

  /** Builds the request now, with the scope's trace, and returns what sends it. */
  private ping(handle: string, status: 'start' | 'ok' | 'fail' | number, o: CheckInOptions & { body?: string }): (() => Promise<boolean>) | undefined {
    if (!this.d || this.closed || !this.beating) return undefined;
    if (typeof handle !== 'string' || !handle) return void this.log.warn('checkIn needs a handle');
    const token = TOKEN.test(handle);
    if (!token && !/_sk_/.test(this.o.key)) return void this.log.warn('a check-in by handle needs the secret key (tsl_sk_): not sent', 'checkIn key');
    // An exit code that is no exit code (-1, 256, 1.5, a signal's null) is a failure, never a success.
    const code = typeof status === 'number' && Number.isInteger(status) && status > 0 && status <= 255 ? status : undefined;
    const state = status === 'start' ? 'start' : status === 'ok' || status === 0 ? 'ok' : 'fail';
    const said = o.output ?? o.body;
    const output = typeof said === 'string' ? tail(redactText(tail(said, 10_000 + SLACK), this.secrets), 10_000) : undefined;
    const agent = { 'User-Agent': `${this.lib}/${this.version}` };
    if (token) {
      const signal = state === 'ok' ? '' : `/${code ?? state}`;
      const url = `${this.o.host}/v1/check-ins/${handle}${signal}${o.runId ? `?rid=${encodeURIComponent(o.runId)}` : ''}`;
      return () => this.deliver(handle, `${handle.slice(0, 6)}…`, url, { body: output ?? '', headers: { 'Content-Type': 'text/plain', ...agent } });
    }
    const scope = this.scope();
    const body = JSON.stringify({
      handle,
      status: state,
      runId: o.runId,
      durationMs: typeof o.durationMs === 'number' && o.durationMs >= 0 ? Math.round(o.durationMs) : undefined,
      exitCode: code,
      output,
      environment: this.o.environment,
      release: this.o.release || undefined,
      traceId: this.trace(scope).t,
      spanId: this.trace(scope).s,
      eventId: o.eventId || undefined,
      monitor: isObj(o.monitor) ? o.monitor : undefined,
    });
    return () => this.deliver(handle, handle, `${this.o.host}/v1/check-ins`, { body, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.o.key}`, ...agent } });
  }

  /** Up to 3 attempts, 1 s then 2 s apart, before the next ping goes: a start never lands after its finish. */
  private async deliver(handle: string, name: string, url: string, init: { body: string; headers: Record<string, string> }): Promise<boolean> {
    for (let attempt = 0; !this.gone.has(handle); attempt++) {
      const reply = await this.quietly(() => post(this.fetch, [url, init], this.o.requestTimeoutMs));
      const status = reply.status;
      if (status >= 200 && status < 300) {
        const why = isObj(reply.body) ? reply.body['config_refused'] : undefined;
        if (why && !this.refused.has(handle)) {
          this.refused.add(handle);
          this.log.warn(`heartbeat ${name}: its monitor config was refused (${str(why)}); the check-in counted`);
        }
        return true;
      }
      const said = isObj(reply.body) ? str(reply.body['message'] ?? reply.body['error'] ?? '') : '';
      if (status === 404) {
        this.gone.add(handle);
        this.log.error(`no heartbeat ${name}: nothing more is sent for it from this process. Create it, or pass a monitor config`);
      } else if (status === 0 || status === 408 || status >= 500) {
        if (attempt < 2) {
          await sleep(1000 << attempt);
          continue;
        }
        this.log.warn(`check-in for ${name} not sent after 3 attempts (${status || 'no answer'})`, 'checkIn');
      } else if (status === 429) this.log.warn(`check-in for ${name} refused: more than 60 a minute`, 'checkIn 429');
      else this.log.error(`check-in for ${name} refused (${status}${said ? ` ${said}` : ''})`, `checkIn ${status}`);
      return false;
    }
    return false;
  }

  /**
   * `start`, then `ok`, or `fail` with the error's type and message; `fn` runs as its own unit of work. Returns what
   * `fn` returns and throws what it throws, reported once with the heartbeat's handle and run.
   */
  withHeartbeat<T>(handle: string, fn: () => T | Promise<T>, options: { monitor?: MonitorConfig } = {}): Promise<T> {
    const runId = uuid();
    const started = mono();
    return this.withScope(async () => {
      void this.checkIn(handle, 'start', { runId, monitor: options?.monitor });
      try {
        const out = await fn();
        void this.checkIn(handle, 'ok', { runId, durationMs: mono() - started });
        return out;
      } catch (error) {
        const tags = { ...(TOKEN.test(str(handle)) ? {} : { 'heartbeat.handle': handle }), 'heartbeat.run_id': runId };
        const eventId = capture(this, error, { handled: false, mechanism: 'job', tags });
        void this.checkIn(handle, 'fail', { runId, durationMs: mono() - started, eventId, output: error instanceof Error ? `${error.name}: ${error.message}` : str(error) });
        throw error;
      }
    }, this.fresh());
  }

  /**
   * For a worker that runs for good: `ok` now and every `intervalMs` (60 s, at least 30 s), on a timer that never keeps
   * the process alive. A second call with the same handle returns the same heartbeat.
   */
  startHeartbeat(handle: string, options: { intervalMs?: number; monitor?: MonitorConfig } = {}): Heartbeat {
    const had = this.beats.get(handle);
    if (had) return had;
    let ticked: boolean | undefined;
    void this.checkIn(handle, 'ok', { monitor: options?.monitor });
    const every = Math.max(30_000, Number(options?.intervalMs) || 60_000);
    const t = setInterval(() => {
      if (ticked === false) return;
      if (ticked) ticked = false;
      void this.checkIn(handle, 'ok');
    }, every);
    (t as { unref?: () => void }).unref?.();
    const beat: Heartbeat = {
      tick: () => void (ticked = true),
      stop: () => {
        clearInterval(t);
        this.beats.delete(handle);
      },
    };
    this.beats.set(handle, beat);
    return beat;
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
    /** `<meta name="traceparent">` and `<meta name="baggage">` for a page rendered in this request, for the browser SDK to continue; `''` outside one. */
    traceMeta: (): string => call((c) => c.traceMeta(), ''),
    startSpan: <T>(name: string, fn: () => T, options?: SpanOptions): T => {
      if (!callable(fn, 'startSpan')) return undefined as T;
      const c = get();
      return c ? c.startSpan(name, fn, options) : fn();
    },
    /** A message, a map of attributes, or an error; then attributes. */
    logger: Object.fromEntries((Object.keys(SEVERITY) as LogLevel[]).map((l) => [l, (message: unknown, attributes?: Record<string, unknown>) => call((c) => c.log_(l, message, attributes), undefined)])) as Record<LogLevel, (message: string | Record<string, unknown> | Error, attributes?: Record<string, unknown>) => void>,
    /** One check-in by a heartbeat's handle (or its 32-hex token): `start`, `ok`, `fail` or an exit code. */
    checkIn: (handle: string, status?: 'start' | 'ok' | 'fail' | number, options?: CheckInOptions) => call((c) => c.checkIn(handle, status, options), Promise.resolve(false)),
    withHeartbeat: <T>(handle: string, fn: () => T | Promise<T>, options?: { monitor?: MonitorConfig }): Promise<T> => {
      if (!callable(fn, 'withHeartbeat')) return Promise.resolve(undefined as T);
      const c = get();
      return c ? c.withHeartbeat(handle, fn, options) : Promise.resolve(fn());
    },
    startHeartbeat: (handle: string, options?: { intervalMs?: number; monitor?: MonitorConfig }): Heartbeat => call((c) => c.startHeartbeat(handle, options), { tick() {}, stop() {} }),
    flush: (timeoutMs?: number) => call((c) => c.flush(timeoutMs), Promise.resolve(true)),
    close: (timeoutMs?: number) => call((c) => c.close(timeoutMs), Promise.resolve(true)),
    getClient: get,
  };
}

export type Handler = (request: Request, ...rest: any[]) => Response | Promise<Response>;
type WaitUntil = { waitUntil?(p: Promise<unknown>): void };
type Later = (p: Promise<unknown>) => void;

/** The platform's `waitUntil`: a handler argument's (Workers, Vercel Edge, Netlify), Supabase's `EdgeRuntime`, Vercel's request context, or Netlify's. */
export function waitUntil(rest: unknown[] = []): Later | undefined {
  const g = globalThis as { EdgeRuntime?: WaitUntil; Netlify?: { context?: WaitUntil | null } } & Record<symbol, { get?(): WaitUntil | undefined } | undefined>;
  const at = [...rest, g.EdgeRuntime, g[Symbol.for('@vercel/request-context')]?.get?.(), g.Netlify?.context].find((r): r is WaitUntil => isObj(r) && attempt(() => typeof r['waitUntil'] === 'function', false));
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
    return c.request({ method: request.method, url: request.url, headers: (n) => request.headers.get(n), all: () => request.headers as unknown as Iterable<[string, unknown]> }, async (finish) => {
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

/**
 * Whether an error a framework hands over is the server's fault, so it is reported: its status (`getStatus()`,
 * `status` or `statusCode`, else `fallback`) is 5xx or missing, never a redirect or a 4xx.
 */
export function isServerError(error: unknown, fallback = 500): boolean {
  const e = (isObj(error) ? error : {}) as { getStatus?: unknown; status?: unknown; statusCode?: unknown };
  const s = Number((typeof e.getStatus === 'function' ? (e.getStatus as () => unknown)() : undefined) ?? e.status ?? e.statusCode ?? fallback);
  return !(s >= 300 && s < 500);
}
