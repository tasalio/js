import { identify as coreIdentify, track as coreTrack, traits, type CallOptions } from '@tasalio/core/client';
import { setConsent } from '@tasalio/core/device';
import { capture, captureMessage as coreMessage, type Hint } from '@tasalio/core/errors';
import type { Breadcrumb, EventName, EventProps, Integration } from '@tasalio/core/options';
import { addBreadcrumb as crumb, fork, handle, register as reg, setContext as ctx, setTag as tag, setTags as tags, setUser as user, unregister as unreg, type ScopeHandle } from '@tasalio/core/scope';
import { BrowserClient, type BrowserOptions } from './client';
import { breadcrumbs, clicks, errors, pageviews, setupErrors, tracing } from './integrations';

export type { BrowserOptions, Consent } from './client';
export type { Breadcrumb, CommonOptions, EventName, EventProps, Integration, Pattern, TasalioEvents } from '@tasalio/core/options';
export type { Log } from '@tasalio/core/log';
export type { Props } from '@tasalio/core/util';
export type { Hint } from '@tasalio/core/errors';
export type { ScopeHandle as Scope } from '@tasalio/core/scope';
export { BrowserClient, breadcrumbs, clicks, errors, pageviews, tracing };
export { VERSION } from './version';

const G = globalThis as { __tasalio__?: BrowserClient };
let warned = false;

function get(): BrowserClient | undefined {
  const c = G.__tasalio__;
  if (!c && !warned) {
    warned = true;
    console.warn('[tasalio] called before init(); nothing recorded');
  }
  return c;
}

/**
 * A client with only the integrations you pass, so the bundle carries only their code.
 * `init` is this plus the defaults: pageviews, errors, breadcrumbs, tracing and clicks.
 */
export function createClient(options?: BrowserOptions): BrowserClient {
  return boot(options, []);
}

function boot(options: BrowserOptions | undefined, defaults: Integration[]): BrowserClient {
  if (G.__tasalio__) {
    G.__tasalio__.log.warn('init called twice; the first client is kept');
    return G.__tasalio__;
  }
  return (G.__tasalio__ = new BrowserClient(options, defaults));
}

/** Starts Tasalio on this page. Never throws; with no key it does nothing and says so once. */
export function init(options?: BrowserOptions): BrowserClient {
  return boot(options, [pageviews(), errors(), breadcrumbs(), tracing(), clicks()]);
}

export function getClient(): BrowserClient | undefined {
  return G.__tasalio__;
}

/** What one `track` call may set: `eventId` (a UUID) and `timestamp`, sent as given so a retried call is one event. */
export type TrackOptions = Pick<CallOptions, 'eventId' | 'timestamp'>;

export function track<N extends EventName>(name: N, properties?: EventProps<N>, options?: TrackOptions): void {
  const c = get();
  if (c) coreTrack(c, name, properties, options);
}

/** A page view sent by hand, for routers the SDK cannot see. */
export function page(): void {
  const c = get();
  c?.guard('page', () => (c.view ? (c.routed = true, c.view('manual')) : coreTrack(c, '$pageview', {}, undefined, 'web')));
}

export function identify(userId: string | number, set?: Record<string, unknown> | null, setOnce?: Record<string, unknown> | null): void {
  const c = get();
  if (c) coreIdentify(c, userId, set, setOnce);
}

export function setTraits(set?: Record<string, unknown> | null, setOnce?: Record<string, unknown> | null): void {
  const c = get();
  c?.guard('setTraits', () => traits(c, undefined, { $set: set, $set_once: setOnce }));
}

export function unsetTraits(keys: string[]): void {
  const c = get();
  c?.guard('unsetTraits', () => traits(c, undefined, { $unset: keys }));
}

/** `setUser(null)` is `reset()`: logout. */
export function setUser(u: string | number | { id: string | number } | null): void {
  const c = get();
  if (c) user(c, c.page, u);
}

/** Logout: a new device id, no user, session or registered properties. Call it when someone signs out. */
export function reset(): void {
  const c = get();
  c?.guard('reset', () => c.reset());
}

export function register(properties: Record<string, unknown>): void {
  const c = get();
  if (c) reg(c, c.page, properties);
}
export function registerOnce(properties: Record<string, unknown>): void {
  const c = get();
  if (c) reg(c, c.page, properties, true);
}
export function unregister(key: string): void {
  const c = get();
  if (c) unreg(c, c.page, key);
}
export function setTag(key: string, value: string | number | boolean): void {
  const c = get();
  if (c) tag(c, c.current, key, value);
}
export function setTags(map: Record<string, string | number | boolean>): void {
  const c = get();
  if (c) tags(c, c.current, map);
}
export function setContext(name: string, context: Record<string, unknown> | null): void {
  const c = get();
  if (c) ctx(c, c.current, name, context);
}
export function addBreadcrumb(b: Breadcrumb): void {
  const c = get();
  if (c) crumb(c, c.current, b);
}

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

export function captureException(error: unknown, hint?: Hint): string {
  const c = get();
  if (!c) return '';
  setupErrors(c);
  return capture(c, error, hint);
}

export function captureMessage(message: string, level?: 'fatal' | 'error' | 'warning' | 'info' | Hint, hint?: Hint): string {
  const c = get();
  if (!c) return '';
  setupErrors(c);
  return coreMessage(c, message, level, hint);
}

export const flush = (timeoutMs?: number): Promise<boolean> => get()?.flush(timeoutMs) ?? Promise.resolve(true);
export const close = (timeoutMs?: number): Promise<boolean> => get()?.close(timeoutMs) ?? Promise.resolve(true);

/** Consent given: identity is stored and sent from now on. */
export function optIn(): void {
  const c = get();
  if (c) setConsent(c, 'granted');
}
/** Consent refused: identity is erased; what is sent depends on `cookielessMode`. */
export function optOut(): void {
  const c = get();
  if (c) setConsent(c, 'denied');
}
/** The identified user, or `undefined` before `identify()`, after `reset()` and while consent is withheld. */
export const getUserId = (): string | undefined => get()?.who(false).user_id;
export const getDeviceId = (): string | undefined => get()?.who(false).device_id;
export const getSessionId = (): string | undefined => get()?.who(false).session_id;
export const getReplayId = (): string | undefined => get()?.replayId;
export const addIntegration = (integration: Integration): void => get()?.use(integration);
