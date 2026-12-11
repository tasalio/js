import { Dispatcher, type Category, type Entry, type Reply } from './dispatcher';
import { MAX_PROPS, MAX_STRING, SLACK } from './limits';
import { Log } from './log';
import { clean } from './normalize';
import { scrub, type KeyEntry } from './redact';
import { COMMON, patterns, resolve, type CommonOptions, type Integration, type Pattern } from './options';
import type { Scope, Trace } from './scope';
import { describeDrop, parseTraits, validId } from './traits';
import { bytes, iso, isObj, mono, sampled, str, uuid, within, type Props } from './util';

export interface Actor {
  user_id?: string;
  device_id?: string;
  session_id?: string;
}

export interface Resolved extends Required<Omit<CommonOptions, 'release' | 'beforeSend' | 'beforeTrack' | 'beforeBreadcrumb' | 'logger' | 'transport' | 'key'>> {
  key: string;
  release: string;
  service: string;
  logs: boolean;
  traces: boolean;
  beforeSend?: CommonOptions['beforeSend'];
  beforeTrack?: CommonOptions['beforeTrack'];
  beforeBreadcrumb?: CommonOptions['beforeBreadcrumb'];
  beforeSendLog?: CommonOptions['beforeSend'];
  beforeSendSpan?: CommonOptions['beforeSend'];
  logger?: CommonOptions['logger'];
  transport?: CommonOptions['transport'];
  $given: Props;
  [extra: string]: unknown;
}

export const SPEC = '1.6.0';

export const DEFAULTS = {
  key: '', host: 'https://in.tasalio.com', enabled: true, environment: 'production',
  errors: true, events: true, logs: true, traces: true,
  errorSampleRate: 1, eventSampleRate: 1, tracesSampleRate: 1,
  flushAt: 20, flushIntervalMs: 5000, maxQueueSize: 1000, maxQueueBytes: 0, maxBatchSize: 0, requestTimeoutMs: 10_000, shutdownTimeoutMs: 2000, maxErrorsPerMinute: 100,
  redactedKeys: [] as KeyEntry[], redactValues: [] as string[], ignoreErrors: [] as Pattern[], integrations: [] as Integration[],
  defaultIntegrations: true, tracePropagationTargets: [] as Pattern[],
};

export type Processor = (record: Props, category: Category) => Props | null | undefined;
type Listener = (payload: unknown) => void;

/**
 * The client every runtime shares: options, the record pipeline (spec section 14), the dispatcher,
 * integrations and the close/flush contract. A runtime supplies scope and identity.
 */
export abstract class Core {
  log = new Log();
  readonly o: Resolved;
  d?: Dispatcher;
  /** The dispatcher while a remote config says `enabled: false` (spec section 22). */
  paused?: Dispatcher;
  /** The options the code set that a remote config may turn down, as the code set them. */
  own?: Props;
  redact: KeyEntry[];
  /** Literals that never leave: `redactValues` and the SDK's own key (spec section 19.3). */
  secrets: string[] = [];
  ignore: Pattern[];
  targets: Pattern[];
  closed?: Promise<boolean>;
  /** A `before*` hook is running: what it captures is queued without it, and its flush is `false` (spec section 21). */
  private hooking = false;
  ready: Promise<void> = Promise.resolve();
  readonly procs: Processor[] = [];
  /** Turns a record away before hooks: known noise, ignoreErrors. */
  noise?: (record: Props) => string | undefined;
  /** One failure seen by two handlers is reported once; one shape repeated within 5 s is counted, not sent (spec section 7.4). */
  readonly seen = new WeakSet<object>();
  readonly recent = new Map<string, number>();
  /** The error valve: per shape, and in a client per type of automatic capture, what was sent and since when. */
  readonly valve = new Map<string, [sent: number, since: number]>();
  private listeners = new Map<string, Listener[]>();
  private teardowns = new Map<string, (() => void) | void>();
  private tokens = new Map<Category, [left: number, at: number]>();
  private born = mono();

  constructor(
    input: unknown,
    readonly lib: string,
    readonly version: string,
    readonly client: boolean,
    schema: Record<string, 'b' | 'n' | 'r' | 's' | 'f' | 'a' | 'o' | 'x'> = {},
    defaults: Props = {},
  ) {
    const opts = isObj(input) ? input : {};
    if (isObj(opts['logger'])) this.log = new Log(opts['debug'] === true, opts['logger'] as never);
    this.o = resolve(input, { ...COMMON, ...schema }, { ...DEFAULTS, ...defaults }, this.log) as unknown as Resolved;
    this.log.verbose = this.o.debug;
    this.redact = patterns(this.o.redactedKeys, this.log, 'redactedKeys');
    this.ignore = patterns(this.o.ignoreErrors, this.log, 'ignoreErrors');
    this.targets = patterns(this.o.tracePropagationTargets, this.log, 'tracePropagationTargets');
    if (!this.o.enabled) return;
    const key = this.o.key;
    this.secrets = [...(Array.isArray(this.o.redactValues) ? this.o.redactValues : []), key].filter((v): v is string => typeof v === 'string' && bytes(v) >= 8);
    if (!key) {
      this.log.error('no key (option `key` or TASALIO_KEY): nothing is sent');
      return;
    }
    if (client && /_sk_/.test(key)) {
      this.log.error('a secret key (tsl_sk_) in a browser: nothing is sent. Use the public key, tsl_pk_');
      return;
    }
    if (!client && /_pk_/.test(key) && (this.o.logs || this.o.traces)) {
      this.log.warn('logs and traces need the secret key (tsl_sk_); they are off');
      this.o.logs = this.o.traces = false;
    }
    if (!/^[a-z0-9:/.\-[\]]+$/i.test(this.o.host) && !this.o.host.startsWith('/')) this.log.warn(`host "${this.o.host}" is not an address`);
    this.o.host = this.o.host.replace(/\/+$/, '');
    const context = JSON.stringify({ $lib: lib, $lib_version: version, $spec: SPEC, $environment: this.o.environment, ...(this.o.release ? { $release: this.o.release } : {}) });
    this.d = new Dispatcher({
      send: (path, body, gzip) => this.send(path, body, gzip),
      log: this.log,
      maxQueueSize: this.o.maxQueueSize,
      context,
      online: () => this.online(),
      changed: (gone) => this.queueChanged(gone),
      client,
      maxBatchSize: this.o.maxBatchSize,
      maxQueueBytes: this.o.maxQueueBytes || (client ? 1 << 20 : 1 << 24),
    });
  }

  /** Installs integrations and asks for remote config. Called by the runtime once it is ready. */
  protected start(defaults: Integration[]): void {
    if (!this.d) return;
    for (const i of [...(this.o.defaultIntegrations ? defaults : []), ...this.o.integrations]) this.use(i);
    this.d.initMs = Math.round((mono() - this.born) * 10) / 10;
  }

  abstract scope(): Scope;
  /** The ids a record carries. `null` when an explicit per-call id is invalid (spec section 4.3). */
  abstract actor(scope: Scope, call?: Props): Actor | null;
  abstract setUser(scope: Scope, user: unknown): void;
  abstract send(path: string, body: string, gzip: boolean): Promise<Reply>;
  /** The trace and span a record in `scope` joins. */
  trace(scope: Scope): Trace {
    return scope.trace;
  }
  /** Per-record context, such as the page in a browser. */
  context(_scope: Scope): Props {
    return {};
  }
  /** Whether consent lets this kind of record out at all. */
  allowed(_kind: 'event' | 'error'): boolean {
    return true;
  }
  changed(_scope: Scope): void {}
  queueChanged(_gone?: Entry): void {}
  online(): boolean {
    return true;
  }

  guard<T>(name: string, fn: () => T): T | undefined {
    try {
      return fn();
    } catch (error) {
      this.log.warn(`${name} failed in the SDK: ${str(error)}`, name);
      return undefined;
    }
  }

  clean(v: unknown, keys = MAX_PROPS): Props {
    return clean(v, { redact: this.redact, keys, string: MAX_STRING + SLACK });
  }

  on(name: 'error' | 'event' | 'breadcrumb' | 'consent' | 'flush' | string, fn: Listener): () => void {
    const list = this.listeners.get(name) ?? [];
    list.push(fn);
    this.listeners.set(name, list);
    return () => list.splice(list.indexOf(fn) >>> 0, 1);
  }

  emit(name: string, payload?: unknown): void {
    for (const fn of this.listeners.get(name)?.slice() ?? []) this.guard(`${name} listener`, () => fn(payload));
  }

  /** Adds an integration; a second one with the same name is a no-op. */
  use(i: Integration): void {
    this.guard('integration', () => {
      if (!isObj(i) || typeof i.name !== 'string' || typeof i.setup !== 'function') return this.log.warn('an integration needs a name and setup');
      if (this.teardowns.has(i.name)) return this.log.debug(`${i.name} is already installed`);
      this.teardowns.set(i.name, undefined);
      this.teardowns.set(i.name, this.guard(`integration ${i.name}`, () => i.setup(this as never)));
    });
  }

  has(name: string): boolean {
    return this.teardowns.has(name);
  }

  /** The record pipeline after a record is built: processors, noise, the hook, the sample, the queue. */
  submit(category: Category, record: Props, hook?: unknown, rate = 1, unit?: string): boolean {
    const d = this.d;
    if (!d || this.closed || d.stopped) return false;
    let r: Props | null | undefined = record;
    for (const p of this.procs) {
      r = this.guard('processor', () => p(r as Props, category));
      if (!isObj(r)) return d.count('event_processor', category), false;
    }
    const why = this.noise?.(r);
    if (why) {
      this.log.debug(`dropped: ${why}`);
      return d.count('event_processor', category), false;
    }
    if (typeof hook === 'function' && !this.hooking) {
      this.hooking = true;
      try {
        r = hook(r);
      } catch (error) {
        this.log.warn(`a before-hook threw, record dropped: ${str(error)}`, 'hook');
        r = null;
      } finally {
        this.hooking = false;
      }
      if (r === null || r === undefined) return d.count('before_send', category), false;
      if (!isObj(r)) {
        this.log.warn('a before-hook returned a non-record, dropped', 'hook');
        return d.count('before_send', category), false;
      }
    }
    if (!sampled(rate, unit)) return d.count('sample_rate', category), false;
    if (!this.spend(category)) {
      this.log.warn(`more than 10 ${category}s a second: dropped. A loop in the app?`, 'ratelimit');
      return d.count('ratelimit', category), false;
    }
    let s: string;
    try {
      r = this.scrub(category, r);
      s = JSON.stringify(r);
    } catch (error) {
      this.log.warn(`a record could not be serialised, dropped: ${str(error)}`, 'json');
      return d.count('invalid', category), false;
    }
    if (!d.push(category, s)) return false;
    this.emit(category, r);
    d.schedule(category === 'error' || d.size >= this.o.flushAt ? 0 : this.o.flushIntervalMs);
    return true;
  }

  /** A client sends at most 10 events and 10 errors a second, in bursts of up to 100, so a runaway loop costs neither the page nor the project. */
  protected scrub(category: Category, r: Props): Props {
    return scrub(this, category, r);
  }

  private spend(c: Category): boolean {
    if (!this.client || (c !== 'event' && c !== 'error')) return true;
    const t = mono();
    const [left, at] = this.tokens.get(c) ?? [100, t];
    const have = Math.min(100, left + Math.max(0, t - at) / 100);
    if (have < 1) return false;
    this.tokens.set(c, [have - 1, t]);
    return true;
  }

  /** `true` when every record queued now was accepted (spec section 16.2). */
  flush(timeoutMs?: unknown): Promise<boolean> {
    if (!this.d) return Promise.resolve(true);
    if (this.closed || this.d.stopped || this.hooking) return Promise.resolve(false);
    const also: Promise<unknown>[] = [];
    this.emit('flush', also);
    const p = Promise.all([this.d.flush(true), ...also]).then(([ok]) => ok);
    return typeof timeoutMs === 'number' && timeoutMs >= 0 ? within(p, timeoutMs, false) : p;
  }

  /** Final flush within one budget, then stops for good. Every call answers the same. */
  close(timeoutMs?: unknown): Promise<boolean> {
    return (this.closed ??= (async () => {
      const d = this.d;
      for (const [name, teardown] of this.teardowns) if (typeof teardown === 'function') this.guard(`integration ${name}`, teardown);
      this.teardowns.clear();
      if (!d) return true;
      if (d.stopped) return false;
      const also: Promise<unknown>[] = [];
      this.emit('flush', also);
      const ok = await within(Promise.all([d.flush(true), ...also]).then(([sent]) => sent), typeof timeoutMs === 'number' && timeoutMs >= 0 ? timeoutMs : this.o.shutdownTimeoutMs, false);
      for (const r of d.routes) for (const e of r.q) d.count('send_error', e.c);
      if (d.size) this.log.warn(`${d.size} record(s) unsent at close`);
      d.stopped = true;
      return ok && !d.size;
    })().catch(() => false));
  }
}

export interface CallOptions {
  userId?: unknown;
  deviceId?: unknown;
  sessionId?: unknown;
  timestamp?: unknown;
  /** A UUID the caller chose, so a retried call is one record (spec section 3). */
  eventId?: unknown;
}

const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
export const eventId = (given: unknown): string => (typeof given === 'string' && UUID.test(given) ? given.toLowerCase() : uuid());
export const stamp = (t: unknown): string => (t instanceof Date && !Number.isNaN(t.getTime()) ? t.toISOString() : typeof t === 'number' && Number.isFinite(t) ? iso(t) : iso());

/**
 * `internal` lets a `$` name through; `'web'` marks an automatic page or web-analytics event, which `services.web: false`
 * turns off (api.md section 19.3). `landed` is the context of a record captured earlier than it is sent, such as the
 * landing page view held for consent.
 */
export function track(c: Core, name: unknown, properties?: unknown, options?: unknown, internal: boolean | 'web' = false, landed?: Props): void {
  c.guard('track', () => {
    const d = c.d;
    if (!d || !c.o.events || (internal === 'web' && c.o['web'] === false)) return;
    if (typeof name !== 'string' || !name || (name.startsWith('$') && !internal)) {
      c.log.warn(typeof name === 'string' && name ? `"${name}" not sent: $ names are reserved` : 'track needs an event name');
      return d.count('invalid', 'event');
    }
    if (!c.allowed('event')) return;
    const scope = c.scope();
    const call = isObj(options) ? options : {};
    const who = c.actor(scope, call);
    if (!who) {
      c.log.warn(`"${name}" not sent: invalid user or device id`);
      return d.count('invalid', 'event');
    }
    const context = landed ?? { ...c.context(scope), ...(scope.route ? { $route: scope.route } : {}) };
    const payload = c.clean({ ...scope.props, ...(isObj(properties) ? properties : {}) }, MAX_PROPS - Object.keys(context).length - 5);
    const record: Props = { name, event_id: eventId(call['eventId']), timestamp: stamp(call['timestamp']), ...who, trace_id: c.trace(scope).t, span_id: c.trace(scope).s, payload, context };
    c.submit('event', record, c.o.beforeTrack, c.o.eventSampleRate, who.user_id ?? who.device_id);
  });
}

/** Sends set, setOnce and unset exactly as given, never merged with earlier calls (spec section 5). */
export function traits(c: Core, user: string | undefined, ops: { $set?: unknown; $set_once?: unknown; $unset?: unknown }, call?: unknown): void {
  const d = c.d;
  if (!d || !c.o.events) return;
  const parsed = parseTraits(ops);
  for (const drop of parsed.drops) c.log.warn(describeDrop(drop), `trait ${drop.code}`);
  const nulls = [ops.$set, ops.$set_once].flatMap((m) => (isObj(m) ? Object.keys(m).filter((k) => m[k] === null) : []));
  if (nulls.length) c.log.warn(`null traits refused (${nulls}); use unsetTraits`);
  const scope = c.scope();
  const who = c.actor(scope, isObj(call) ? call : {});
  if (!who) return d.count('invalid', 'identify');
  const id = user ?? who.user_id;
  if (!id && !who.device_id) return c.log.warn('traits need a known user or device');
  const record: Props = { ...(who.device_id ? { device_id: who.device_id } : {}), ...(id ? { user_id: id } : {}), timestamp: iso() };
  if (Object.keys(parsed.set).length) record['$set'] = parsed.set;
  if (Object.keys(parsed.setOnce).length) record['$set_once'] = parsed.setOnce;
  if (parsed.unset.length) record['$unset'] = parsed.unset;
  if (!user && !record['$set'] && !record['$set_once'] && !record['$unset']) return;
  c.submit('identify', record);
}

export function identify(c: Core, userId: unknown, set?: unknown, setOnce?: unknown, call?: unknown): void {
  c.guard('identify', () => {
    if (!c.d || !c.o.events) return;
    const id = validId(userId);
    if (!id) {
      c.log.warn(`identify: "${str(userId).slice(0, 40)}" is not a user id`);
      return c.d.count('invalid', 'identify');
    }
    if (!c.allowed('event')) return;
    const scope = c.scope();
    c.setUser(scope, id);
    if (!c.actor(scope)?.user_id) return;
    traits(c, id, { $set: set, $set_once: setOnce }, call);
  });
}
