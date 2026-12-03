import { identify as coreIdentify, track as coreTrack, traits } from '@tasalio/core/client';
import { remoteConfig } from '@tasalio/core/config';
import { DEVICE_DEFAULTS, DeviceClient, setConsent, type DeviceOptions, type Saved, type Store } from '@tasalio/core/device';
import { capture, captureMessage as coreMessage, installNoise, type Exception, type Hint } from '@tasalio/core/errors';
import { gzip, post, type Fetch } from '@tasalio/core/http';
import type { Breadcrumb, EventName, EventProps, Integration } from '@tasalio/core/options';
import { onRequest } from '@tasalio/core/patch';
import { addBreadcrumb as crumb, fork, handle, newTrace, register as reg, setContext as ctx, setTag as tag, setTags as tags, setUser as user, unregister as unreg, type ScopeHandle } from '@tasalio/core/scope';
import { baggage, propagates, sample, traceparent } from '@tasalio/core/trace';
import { hex, isObj, timer, within, type Props } from '@tasalio/core/util';
import { VERSION } from './version';

/** Where identity and the unsent queue live: AsyncStorage, an MMKV wrapper, expo-secure-store or your own. */
export interface Storage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<unknown>;
  removeItem(key: string): Promise<unknown>;
}

export interface MobileOptions extends DeviceOptions {
  /** `storage` keeps identity and the unsent queue between launches; `memory` keeps nothing. */
  persistence?: 'storage' | 'memory';
  /** Defaults to AsyncStorage when the app has it installed, else memory. */
  storage?: Storage;
}

const KEYS = ['tsl_did', 'tsl_ses', 'tsl_uid', 'tsl_props', 'tsl_consent', 'tsl_q'];

const integration = (name: string, setup: (c: MobileClient) => void | (() => void)): Integration => ({ name, setup: setup as Integration['setup'] });

/**
 * One app's client: identity, consent and the unsent queue kept in `storage` (spec section 16.1),
 * read once at start; calls made before that run as soon as it is read.
 */
export class MobileClient extends DeviceClient {
  fetch!: Fetch;
  /** Calls made before storage was read. */
  waiting?: Array<() => void> = [];
  /** The current screen, on every record's context. */
  screen?: string;
  private mem = new Map<string, string>();
  private disk?: Storage;
  private saving?: ReturnType<typeof setTimeout>;

  constructor(options: unknown, storage: Storage | Promise<Storage | undefined> | undefined, private info: Props, defaults: Integration[]) {
    super(options, 'tasalio-react-native', VERSION, true, {}, { ...DEVICE_DEFAULTS, persistence: 'storage' });
    if (!this.d) {
      this.waiting = undefined;
      return;
    }
    this.fetch = (this.o.transport as Fetch | undefined) ?? ((url, init) => fetch(url, init));
    const read = (k: string) => {
      try {
        return this.disk ? this.disk.getItem(k).catch(() => null) : null;
      } catch {
        return null;
      }
    };
    const memory = this.o['persistence'] === 'memory';
    this.ready = Promise.resolve(memory ? undefined : storage).then((disk) => {
      if (!disk && !memory) this.log.warn('no storage, so identity and unsent records last until the app closes: pass `storage` or install @react-native-async-storage/async-storage');
      this.disk = disk;
      return Promise.all(KEYS.map(read));
    }).then((values) => {
      KEYS.forEach((k, i) => typeof values[i] === 'string' && this.mem.set(k, values[i]!));
      this.begin(this.mem.get('tsl_consent') ?? null);
      installNoise(this);
      this.on('frames', (list) => {
        for (const e of list as Exception[])
          for (const f of e.stack) {
            f.file = /^https?:/.test(f.file) ? f.file.replace(/[?#].*/, '') : `app:///${f.file.split(/[\\/]/).pop()}`;
            if (/InternalBytecode/.test(f.file)) f.in_app = false;
          }
      });
      this.start(defaults);
      for (const fn of this.waiting!.splice(0)) this.guard('a call made before start', fn);
      this.waiting = undefined;
      return remoteConfig(this, (url) => this.fetch(url, { headers: { 'X-Tasalio-Key': this.o.key, 'User-Agent': `${this.lib}/${this.version}` } }));
    }).then(() => undefined, () => undefined);
  }

  stores(): { ids: Store; data: Store } {
    const write = (fn: () => Promise<unknown> | undefined) => {
      try {
        void fn()?.catch(() => undefined);
      } catch {
        // storage gone: this launch keeps it in memory
      }
    };
    const store: Store = {
      get: (k) => this.mem.get(k) ?? null,
      set: (k, v) => (this.mem.set(k, v), write(() => this.disk?.setItem(k, v))),
      del: (k) => (this.mem.delete(k), write(() => this.disk?.removeItem(k))),
    };
    return { ids: store, data: store };
  }

  restore(): void {
    try {
      this.adopt(JSON.parse(this.mem.get('tsl_q') ?? 'null') as Saved | null);
    } catch {
      // an unreadable queue is dropped
    }
  }

  context(): Props {
    return { ...this.info, ...(this.screen ? { $screen_name: this.screen } : {}) };
  }

  /** A phone is offline often and says so rarely: a failed connection never uses up the retry budget (spec section 15.2). */
  online(): boolean {
    return false;
  }

  async send(path: string, body: string, compress: boolean) {
    const zipped = compress && body.length >= 1024 ? await gzip(body) : null;
    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'X-Tasalio-Key': this.o.key, 'User-Agent': `${this.lib}/${this.version}` };
    if (zipped) headers['Content-Encoding'] = 'gzip';
    return post(this.fetch, this.o.host + path, { body: zipped ?? body, headers }, this.o.requestTimeoutMs);
  }

  queueChanged(): void {
    if (!this.saving) this.saving = timer(() => this.save(), 1000);
  }

  save(): void {
    clearTimeout(this.saving);
    this.saving = undefined;
    const saved = this.saved();
    if (saved) this.s?.data.set('tsl_q', saved);
    else this.s?.data.del('tsl_q');
  }
}

/** `ErrorUtils` for uncaught errors and Hermes' rejection tracker for unhandled rejections (spec section 7). */
export const errors = (): Integration =>
  integration('errors', (c) => {
    const g = globalThis as { ErrorUtils?: { getGlobalHandler(): (e: unknown, fatal?: boolean) => void; setGlobalHandler(fn: (e: unknown, fatal?: boolean) => void): void }; HermesInternal?: { enablePromiseRejectionTracker?(o: object): void }; __DEV__?: boolean };
    const eu = g.ErrorUtils;
    const previous = eu?.getGlobalHandler();
    eu?.setGlobalHandler((error, fatal) => {
      capture(c, error, { handled: false, mechanism: 'onerror', level: fatal ? 'fatal' : 'error' });
      if (!fatal) return previous?.(error, fatal);
      c.save();
      void within(c.flush(), 2000, false).then(() => previous?.(error, fatal));
    });
    g.HermesInternal?.enablePromiseRejectionTracker?.({
      allRejections: true,
      onUnhandled: (_id: number, reason: unknown) => {
        capture(c, reason, { handled: false, mechanism: 'onunhandledrejection' });
        if (g.__DEV__) console.warn('Possible unhandled promise rejection:', reason);
      },
      onHandled: () => undefined,
    });
    return () => previous && eu?.setGlobalHandler(previous);
  });

/** Request breadcrumbs, and `traceparent` and `baggage` to `tracePropagationTargets` (none by default), so API traces join. */
export const network = (): Integration =>
  integration('network', (c) =>
    onRequest((req) => {
      if (req.url.startsWith(c.o.host)) return;
      const url = req.url.split(/[?#]/)[0];
      const ids = c.actor();
      return {
        headers: propagates(req.url, c.targets) ? { traceparent: traceparent(c.page.trace, hex(8)), baggage: baggage('', { device_id: ids.device_id, session_id: ids.session_id }), ...(c.page.trace.ts ? { tracestate: c.page.trace.ts } : {}) } : undefined,
        done: (status, ms) => crumb(c, c.page, { category: 'fetch', type: 'http', level: status === 0 || status >= 400 ? 'error' : 'info', data: { method: req.method, url, status_code: status, duration_ms: ms } }),
      };
    }),
  );

const G = globalThis as { __tasalio_rn__?: MobileClient };
let warned = false;

function get(): MobileClient | undefined {
  const c = G.__tasalio_rn__;
  if (!c && !warned) {
    warned = true;
    console.warn('[tasalio] called before init(); nothing was recorded');
  }
  return c;
}

/** Runs `fn` now, or once storage has been read. */
function when(fn: (c: MobileClient) => void): void {
  const c = get();
  if (c) c.waiting ? c.waiting.push(() => fn(c)) : c.guard('call', () => fn(c));
}

export function start(options: unknown, storage: Storage | Promise<Storage | undefined> | undefined, info: Props, defaults: Integration[]): MobileClient {
  if (G.__tasalio_rn__) {
    G.__tasalio_rn__.log.warn('init was called twice; the first client is kept');
    return G.__tasalio_rn__;
  }
  return (G.__tasalio_rn__ = new MobileClient(options, storage, info, defaults));
}

export const getClient = (): MobileClient | undefined => G.__tasalio_rn__;

export function track<N extends EventName>(name: N, properties?: EventProps<N>): void {
  when((c) => coreTrack(c, name, properties));
}

/** A screen view: `$screen` with the screen's name, which also becomes `$route` on what follows, and a new trace for the screen. */
export function screen(name: string, properties?: Record<string, unknown>): void {
  when((c) => {
    if (typeof name !== 'string' || !name) return c.log.warn('screen needs a name; nothing was sent');
    if (name === c.screen) return;
    crumb(c, c.page, { category: 'navigation', data: { from: c.screen, to: name } });
    c.screen = c.page.route = name;
    c.page.trace = sample(newTrace(), c.o.tracesSampleRate);
    coreTrack(c, '$screen', { ...(isObj(properties) ? properties : {}), $screen_name: name }, undefined, true);
  });
}

export const identify = (userId: string | number, set?: Record<string, unknown> | null, setOnce?: Record<string, unknown> | null): void => when((c) => coreIdentify(c, userId, set, setOnce));
export const setTraits = (set?: Record<string, unknown> | null, setOnce?: Record<string, unknown> | null): void => when((c) => traits(c, undefined, { $set: set, $set_once: setOnce }));
export const unsetTraits = (keys: string[]): void => when((c) => traits(c, undefined, { $unset: keys }));
/** `setUser(null)` is `reset()`: logout. */
export const setUser = (u: string | number | { id: string | number } | null): void => when((c) => user(c, c.page, u));
/** Logout: a new device id, no user, session or registered properties. Call it when someone signs out. */
export const reset = (): void => when((c) => c.reset());
export const register = (properties: Record<string, unknown>): void => when((c) => reg(c, c.page, properties));
export const registerOnce = (properties: Record<string, unknown>): void => when((c) => reg(c, c.page, properties, true));
export const unregister = (key: string): void => when((c) => unreg(c, c.page, key));
export const setTag = (key: string, value: string | number | boolean): void => when((c) => tag(c, c.current, key, value));
export const setTags = (map: Record<string, string | number | boolean>): void => when((c) => tags(c, c.current, map));
export const setContext = (name: string, context: Record<string, unknown> | null): void => when((c) => ctx(c, c.current, name, context));
export const addBreadcrumb = (b: Breadcrumb): void => when((c) => crumb(c, c.current, b));
export const optIn = (): void => when((c) => setConsent(c, 'granted'));
export const optOut = (): void => when((c) => setConsent(c, 'denied'));
export const addIntegration = (integration: Integration): void => when((c) => c.use(integration));

/** Runs `fn` with tags and context that last until it returns. Returns what `fn` returns; its exception goes through. */
export function withScope<T>(fn: (scope: ScopeHandle) => T): T | undefined {
  const c = get();
  if (typeof fn !== 'function') return void c?.log.warn('withScope: needs a function');
  if (!c) return fn(handle(c));
  const previous = c.current;
  c.current = fork(previous);
  try {
    return fn(handle(c, c.current));
  } finally {
    c.current = previous;
  }
}

/** Returns the error's `event_id`, or '' when it was dropped or reported before storage was read. */
export function captureException(error: unknown, hint?: Hint): string {
  let id = '';
  when((c) => void (id = capture(c, error, hint)));
  return id;
}

export function captureMessage(message: string, level?: 'fatal' | 'error' | 'warning' | 'info' | Hint, hint?: Hint): string {
  let id = '';
  when((c) => void (id = coreMessage(c, message, level, hint)));
  return id;
}

const later = (fn: (c: MobileClient) => Promise<boolean>): Promise<boolean> => {
  const c = get();
  return !c ? Promise.resolve(true) : c.waiting ? c.ready.then(() => fn(c)) : fn(c);
};
export const flush = (timeoutMs?: number): Promise<boolean> => later((c) => c.flush(timeoutMs));
export const close = (timeoutMs?: number): Promise<boolean> => later((c) => c.close(timeoutMs));
export const getDeviceId = (): string | undefined => get()?.actor().device_id;
export const getSessionId = (): string | undefined => get()?.actor().session_id;
export const getReplayId = (): undefined => undefined;

/** Screens from a React Navigation container ref: `trackNavigation(navigationRef)` once it is ready. */
export function trackNavigation(ref: { getCurrentRoute(): { name: string } | undefined; addListener(event: 'state', fn: () => void): () => void }): () => void {
  const send = () => {
    const name = ref.getCurrentRoute()?.name;
    if (name) screen(name);
  };
  send();
  return ref.addListener('state', send);
}
