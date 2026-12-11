import { identify as coreIdentify, track as coreTrack, traits, type CallOptions } from '@tasalio/core/client';
import { remoteConfig } from '@tasalio/core/config';
import { DEVICE_DEFAULTS, DeviceClient, setConsent, type DeviceOptions, type Saved, type Store } from '@tasalio/core/device';
import type { Entry } from '@tasalio/core/dispatcher';
import { capture, captureMessage as coreMessage, debugIds, installNoise, type Exception, type Hint } from '@tasalio/core/errors';
import { gzip, post, type Fetch } from '@tasalio/core/http';
import { reducePage, reduceUrl } from '@tasalio/core/normalize';
import type { Breadcrumb, EventName, EventProps, Integration } from '@tasalio/core/options';
import { onRequest } from '@tasalio/core/patch';
import { consoleCrumbs, addBreadcrumb as crumb, fork, handle, register as reg, setContext as ctx, setTag as tag, setTags as tags, setUser as user, unregister as unreg, type ScopeHandle } from '@tasalio/core/scope';
import { baggage, propagates, traceparent } from '@tasalio/core/trace';
import { attempt, isObj, timer, within, type Props } from '@tasalio/core/util';
import { VERSION } from './version';

/** Where identity and the unsent queue live: AsyncStorage, an MMKV wrapper or your own. */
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

// No `tsl_ses`: each cold start begins a new session (spec section 4.5), so it lives in memory only.
// `tsl_q` lists the stored segments of the unsent queue, `tsl_q.<n>` each: a save writes only what is new.
// `tsl_app` is the version and build of the last launch.
const KEYS = ['tsl_did', 'tsl_uid', 'tsl_props', 'tsl_consent', 'tsl_q', 'tsl_app'];
const kept = (k: string) => KEYS.includes(k) || k.startsWith('tsl_q.');
const segments = (index: string | undefined): number[] => {
  try {
    const list: unknown = JSON.parse(index ?? '[]');
    return Array.isArray(list) ? list.filter((n): n is number => Number.isInteger(n) && n > 0) : [];
  } catch {
    return [];
  }
};

const integration = (name: string, setup: (c: MobileClient) => void | (() => void)): Integration => ({ name, setup: setup as Integration['setup'] });

/**
 * One app's client: identity, consent and the unsent queue kept in `storage` (spec section 16.1),
 * read once at start; calls made before that run as soon as it is read.
 */
export class MobileClient extends DeviceClient {
  fetch!: Fetch;
  /** Calls made before storage was read. */
  waiting?: Array<() => void> = [];
  /** Settles once storage is read and the waiting calls have run. */
  loaded: Promise<void> = Promise.resolve();
  /** The current screen, on every record's context. */
  screen?: string;
  private mem = new Map<string, string>();
  private disk?: Storage;
  private saving?: ReturnType<typeof setTimeout>;
  private writing: Promise<unknown> = Promise.resolve();
  /** Storage held a device id when it was read. */
  private known = false;
  /** The app is in the background, where what it captures extends no session (spec section 4.5). */
  away = false;

  /**
   * `info` is the device's context, read again when it may have changed. `front` settles when the app next comes
   * to the front, and is nothing when it is there now.
   */
  constructor(options: unknown, storage: Storage | Promise<Storage | undefined> | undefined, public info: Props, defaults: Integration[], front?: () => Promise<void> | undefined) {
    super(options, 'tasalio-react-native', VERSION, true, {}, { ...DEVICE_DEFAULTS, persistence: 'storage', maxBatchSize: 50 });
    if (!this.d) {
      this.waiting = undefined;
      return;
    }
    this.fetch = (this.o.transport as Fetch | undefined) ?? ((url, init) => fetch(url, init));
    const read = async (keys: string[]) => {
      const values = await Promise.all(keys.map((k) => this.disk?.getItem(k)));
      values.forEach((v, i) => typeof v === 'string' && this.mem.set(keys[i]!, v));
    };
    const load = async () => {
      await read(KEYS);
      await read(segments(this.mem.get('tsl_q')).map((n) => `tsl_q.${n}`));
    };
    const memory = this.o['persistence'] === 'memory';
    // Crash handlers first, before storage is read: a crash at startup is the one most worth having.
    if (this.o.defaultIntegrations) for (const i of defaults) if (i.name === 'errors') this.use(i);
    this.loaded = Promise.resolve(memory ? undefined : storage).then(async (disk) => {
      if (!disk && !memory) this.log.warn('no storage, so identity and unsent records last until the app closes: pass `storage` or install @react-native-async-storage/async-storage');
      this.disk = disk;
      // Storage that cannot be read is not empty storage: a phone woken before its first unlock (a push, a prewarm)
      // would otherwise be a new device and write over the real one. It is read again once the app is in front.
      await load().catch(async () => {
        this.mem.clear();
        await front?.();
        return load();
      }).catch(() => {
        this.mem.clear();
        this.disk = undefined;
        this.log.warn('storage could not be read: identity and unsent records last until the app closes, and what is stored is left as it is');
      });
      this.known = this.mem.has('tsl_did');
      this.begin(this.mem.get('tsl_consent') ?? null);
      installNoise(this);
      this.on('frames', (list) => this.frames(list as Exception[]));
      this.start(defaults);
      for (const fn of this.waiting!.splice(0)) this.guard('a call made before start', fn);
      this.waiting = undefined;
    });
    this.ready = this.loaded
      .then(() => remoteConfig(this, (url) => this.fetch(url, { headers: { Authorization: `Bearer ${this.o.key}`, 'User-Agent': `${this.lib}/${this.version}` } })))
      .then(() => undefined, () => undefined);
  }

  active(): boolean {
    return !this.away;
  }

  /**
   * `$app_install` on the first launch ever, `$app_update` on the first on another version or build (spec section 8).
   * Only from storage that was read: unread storage cannot tell a new install from an old one. A device the SDK knew
   * before it kept versions sends neither.
   */
  launched(): void {
    if (!this.disk || !this.s) return;
    const now = JSON.stringify([this.info['$app_version'] ?? null, this.info['$app_build'] ?? null]);
    const last = this.mem.get('tsl_app');
    if (last === now) return;
    const [version, build] = attempt(() => JSON.parse(last ?? '[]') as unknown[], []);
    if (last === undefined && !this.known) coreTrack(this, '$app_install', {}, undefined, true);
    else if (version != null && this.info['$app_version'] != null) coreTrack(this, '$app_update', { $previous_version: version, $previous_build: build }, undefined, true);
    this.s.data.set('tsl_app', now);
  }

  /**
   * One name per bundle whatever path it ran from (an EAS Update's is hashed), so maps match by release and
   * path: `app:///main.jsbundle` or `app:///index.android.bundle`; Hermes' own code is not the app's. A
   * frame matched to a registered id by its file keeps it; otherwise a single registered id is the bundle's.
   */
  frames(list: Exception[]): void {
    const bundle = `app:///${this.info['$os'] === 'iOS' ? 'main.jsbundle' : 'index.android.bundle'}`;
    const ids = new Set(Object.values(debugIds()).filter((v) => typeof v === 'string'));
    const only = ids.size === 1 ? String([...ids][0]).slice(0, 64) : undefined;
    for (const e of list)
      for (const f of e.stack) {
        if (/^https?:/.test(f.file)) f.file = f.file.replace(/[?#].*/, '');
        else if (/InternalBytecode/.test(f.file)) (f.file = 'app:///node_modules/hermes/InternalBytecode.js'), (f.in_app = false);
        else (f.file = bundle), only && !f.debug_id && (f.debug_id = only);
      }
  }

  stores(): { ids: Store; data: Store } {
    const write = (fn: () => Promise<unknown> | undefined) => {
      try {
        this.writing = fn()?.catch(() => undefined) ?? this.writing;
      } catch {
        // storage gone: this launch keeps it in memory
      }
    };
    const store: Store = {
      get: (k) => this.mem.get(k) ?? null,
      set: (k, v) => (this.mem.set(k, v), kept(k) && write(() => this.disk?.setItem(k, v))),
      del: (k) => (this.mem.delete(k), kept(k) && write(() => this.disk?.removeItem(k))),
    };
    return { ids: store, data: store };
  }

  restore(): void {
    const slot = (k: string): Saved | null => {
      try {
        return JSON.parse(this.mem.get(k) ?? 'null') as Saved | null;
      } catch {
        return null;
      }
    };
    // Before segments, `tsl_q` held the whole queue.
    this.adopt(slot('tsl_q'));
    for (const n of segments(this.mem.get('tsl_q'))) this.adopt(slot(`tsl_q.${n}`), n);
  }

  context(): Props {
    return { ...this.info, ...(this.screen ? { $screen_name: this.screen } : {}) };
  }

  /** A phone is offline often and says so rarely: a failed connection never uses up the retry budget (spec section 15.2). */
  online(): boolean {
    return false;
  }

  send(path: string, body: string, compress: boolean) {
    return post(
      this.fetch,
      (async (): Promise<[string, RequestInit]> => {
        const zipped = compress && body.length >= 1024 ? await gzip(body) : null;
        const headers: Record<string, string> = { 'Content-Type': 'application/json', Authorization: `Bearer ${this.o.key}`, 'User-Agent': `${this.lib}/${this.version}` };
        if (zipped) headers['Content-Encoding'] = 'gzip';
        return [this.o.host + path, { body: zipped ?? body, headers }];
      })(),
      this.o.requestTimeoutMs,
    );
  }

  queueChanged(gone?: Entry): void {
    super.queueChanged(gone);
    if (!this.saving) this.saving = timer(() => this.save(), 1000);
  }

  /** Writes the unsent queue; settles when storage has it. */
  save(): Promise<unknown> {
    clearTimeout(this.saving);
    this.saving = undefined;
    const s = this.s?.data;
    if (s) {
      const index = JSON.stringify(this.persist((k, v) => s.set(k, v), (k) => s.del(k)));
      if (index !== (s.get('tsl_q') ?? '[]')) index === '[]' ? s.del('tsl_q') : s.set('tsl_q', index);
    }
    return this.writing;
  }
}

type Handler = (error: unknown, fatal?: boolean) => void;
/** React Native's `ExceptionsManager`, where React 19 sends render errors no boundary caught, skipping `ErrorUtils`. */
export type ExceptionsManager = { handleException?: (error: unknown, fatal: boolean) => void };

/**
 * `ErrorUtils` for uncaught errors, `ExceptionsManager` for React 19's uncaught render errors, and Hermes'
 * rejection tracker (spec section 7). Installed when `init` runs, before storage is read; what is caught
 * that early is sent once it is. A crash waits up to 2 s for the queue to be written and sent, then goes
 * on to React Native's own handler (at once in development, so the red box is not held).
 */
export const errors = (manager?: ExceptionsManager | Promise<ExceptionsManager | undefined>): Integration =>
  integration('errors', (c) => {
    const g = globalThis as { ErrorUtils?: { getGlobalHandler(): Handler; setGlobalHandler(fn: Handler): void }; HermesInternal?: { hasPromise?(): boolean; enablePromiseRejectionTracker?(o: object): void }; __DEV__?: boolean };
    const report = (error: unknown, hint: Hint) => {
      const go = () => void capture(c, error, hint);
      c.waiting ? c.waiting.push(go) : go();
    };
    let crashed = false;
    const crash = (error: unknown, forward: () => void) => {
      report(error, { handled: false, mechanism: 'onerror', level: 'fatal' });
      if (crashed || g.__DEV__) return forward();
      crashed = true;
      void within(c.loaded.then(() => Promise.all([c.save(), c.flush()])), 2000, false).then(forward);
    };
    const eu = g.ErrorUtils;
    const previous = eu?.getGlobalHandler();
    const handler: Handler = (error, fatal) => {
      if (fatal) return crash(error, () => previous?.(error, fatal));
      report(error, { handled: false, mechanism: 'onerror' });
      previous?.(error, fatal);
    };
    eu?.setGlobalHandler(handler);
    let em: ExceptionsManager | undefined;
    let original: ExceptionsManager['handleException'];
    let ended = false;
    const wrapped = (error: unknown, fatal: boolean) => (fatal ? crash(error, () => original!.call(em, error, fatal)) : original!.call(em, error, fatal));
    void Promise.resolve(manager).then((m) => {
      if (ended || typeof m?.handleException !== 'function') return;
      em = m;
      original = m.handleException;
      m.handleException = wrapped;
    }, () => undefined);
    if (g.HermesInternal?.hasPromise?.()) {
      g.HermesInternal.enablePromiseRejectionTracker?.({
        allRejections: true,
        onUnhandled: (_id: number, reason: unknown) => {
          report(reason, { handled: false, mechanism: 'onunhandledrejection' });
          if (g.__DEV__) console.warn('Possible unhandled promise rejection:', reason);
        },
        onHandled: () => undefined,
      });
    }
    // Put back only what is still ours: another tool may have wrapped it since.
    return () => {
      ended = true;
      if (previous && eu?.getGlobalHandler() === handler) eu.setGlobalHandler(previous);
      if (em?.handleException === wrapped) em.handleException = original;
    };
  });

/**
 * Request breadcrumbs, and `traceparent` and `baggage` to `tracePropagationTargets` (none by default), so API
 * traces join. React Native's fetch runs over XMLHttpRequest, so each request is seen once; Metro's own
 * development requests are left out.
 */
export const network = (): Integration =>
  integration('network', (c) =>
    onRequest((req) => {
      if (req.url.startsWith(c.o.host) || /:8081\//.test(req.url)) return;
      const url = reduceUrl(req.url);
      const ids = c.who(false);
      const bag = baggage({ device_id: ids.device_id, session_id: ids.session_id });
      return {
        headers: propagates(req.url, c.targets) ? { traceparent: traceparent(c.page.trace), ...(bag ? { baggage: bag } : {}), ...(c.page.trace.ts ? { tracestate: c.page.trace.ts } : {}) } : undefined,
        done: (status, ms) => crumb(c, c.page, { category: 'fetch', type: 'http', level: status === 0 || status >= 400 ? 'error' : 'info', data: { method: req.method, url, status_code: status, duration_ms: ms } }),
      };
    }),
  );

/** `$app_install` and `$app_update`, once storage is read. */
export const launches = (): Integration => integration('launches', (c) => c.launched());

/** Console lines as breadcrumbs, bounded, for the next error. */
export const breadcrumbs = (): Integration => integration('breadcrumbs', (c) => consoleCrumbs(c));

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

export function start(options: unknown, storage: Storage | Promise<Storage | undefined> | undefined, info: Props, defaults: Integration[], front?: () => Promise<void> | undefined): MobileClient {
  if (G.__tasalio_rn__) {
    G.__tasalio_rn__.log.warn('init was called twice; the first client is kept');
    return G.__tasalio_rn__;
  }
  return (G.__tasalio_rn__ = new MobileClient(options, storage, info, defaults, front));
}

export const getClient = (): MobileClient | undefined => G.__tasalio_rn__;

/** What one `track` call may set: `eventId` (a UUID) and `timestamp`, sent as given so a retried call is one event. */
export type TrackOptions = Pick<CallOptions, 'eventId' | 'timestamp'>;

export function track<N extends EventName>(name: N, properties?: EventProps<N>, options?: TrackOptions): void {
  when((c) => coreTrack(c, name, properties, options));
}

/**
 * A screen view: `$screen` with the screen's name, which also becomes `$route` on what follows, and a new trace for
 * the screen. A name that is a path or a deep link is reduced like a page URL once its campaign is read (spec
 * section 19.4), so a magic link's token is never sent.
 */
/** The campaign parameters of a link's query (contracts/campaign-params.json); the rest of it is never read. */
function campaign(url: string): Props {
  const out: Props = {};
  for (const pair of (url.split('#')[0]!.split('?')[1] ?? '').split('&')) {
    const [k, v = ''] = pair.split('=');
    if (/^utm_(source|medium|campaign|term|content)$/.test(k!)) out[k!] = attempt(() => decodeURIComponent(v.replace(/\+/g, ' ')), v);
  }
  return out;
}

export function screen(name: string, properties?: Record<string, unknown>): void {
  when((c) => {
    if (typeof name !== 'string' || !name) return c.log.warn('screen needs a name; nothing was sent');
    const link = /^\/|^[a-z][a-z\d+.-]*:\/\//i.test(name);
    const shown = link ? reduceUrl(name, reducePage) : name;
    crumb(c, c.page, { category: 'navigation', data: { from: c.screen, to: shown } });
    c.screen = c.page.route = shown;
    c.retrace();
    coreTrack(c, '$screen', { ...(link ? campaign(name) : {}), ...(isObj(properties) ? properties : {}), $screen_name: shown }, undefined, true);
  });
}

/**
 * `$deep_link`: the app was opened by `url`. It is sent reduced like a page URL, with its campaign in the context
 * (spec section 8). The lifecycle integration calls it for every link the app is opened by.
 */
export function deepLink(url: string): void {
  when((c) => {
    if (typeof url !== 'string' || !url) return;
    const route = c.scope().route;
    coreTrack(c, '$deep_link', { $url: reduceUrl(url, reducePage) }, undefined, true, { ...c.context(), ...(route ? { $route: route } : {}), ...campaign(url) });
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
export const getDeviceId = (): string | undefined => get()?.who(false).device_id;
export const getSessionId = (): string | undefined => get()?.who(false).session_id;
export const getReplayId = (): undefined => undefined;

/**
 * Screens from a React Navigation container ref: `trackNavigation(navigationRef)`. A screen per route, so
 * the same screen with other params counts again; nothing is read before the container is ready.
 */
export function trackNavigation(ref: { isReady?(): boolean; getCurrentRoute(): { name: string; key?: string } | undefined; addListener(event: 'state', fn: () => void): () => void }): () => void {
  let last: string | undefined;
  const send = () => {
    try {
      if (ref.isReady?.() === false) return;
      const route = ref.getCurrentRoute();
      if (!route?.name || (route.key ?? route.name) === last) return;
      last = route.key ?? route.name;
      screen(route.name);
    } catch {
      // a container that is not ready yet sends its first screen on its first state change
    }
  };
  send();
  return ref.addListener('state', send);
}
