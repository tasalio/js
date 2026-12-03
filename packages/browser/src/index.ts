import { identify as coreIdentify, track as coreTrack, traits } from '@tasalio/core/client';
import { capture, captureMessage as coreMessage, type Hint } from '@tasalio/core/errors';
import type { Breadcrumb, EventName, EventProps, Integration } from '@tasalio/core/options';
import type { Scope } from '@tasalio/core/scope';
import { BrowserClient, type BrowserOptions } from './client';
import { breadcrumbs, clicks, errors, pageviews, setupErrors, tracing } from './integrations';

export type { BrowserOptions, Consent } from './client';
export type { Breadcrumb, CommonOptions, EventName, EventProps, Integration, Pattern, TasalioEvents } from '@tasalio/core/options';
export type { Log } from '@tasalio/core/log';
export type { Props } from '@tasalio/core/util';
export type { Hint } from '@tasalio/core/errors';
export type { Scope } from '@tasalio/core/scope';
export { BrowserClient, breadcrumbs, clicks, errors, pageviews, tracing };
export { VERSION } from './version';

const G = globalThis as { __tasalio__?: BrowserClient };
let warned = false;

function get(): BrowserClient | undefined {
  const c = G.__tasalio__;
  if (!c && !warned) {
    warned = true;
    console.warn('[tasalio] called before init(); nothing was recorded');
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
    G.__tasalio__.log.warn('init was called twice; the first client is kept');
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

export function track<N extends EventName>(name: N, properties?: EventProps<N>): void {
  const c = get();
  if (c) coreTrack(c, name, properties);
}

/** A page view sent by hand, for routers the SDK cannot see. */
export function page(): void {
  const c = get();
  c?.guard('page', () => (c.view ? (c.routed = true, c.view('manual')) : coreTrack(c, '$pageview', {}, undefined, true)));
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
export function setUser(user: string | number | { id: string | number } | null): void {
  get()?.page.setUser(user);
}

/** Logout: a new device id, no user, session or registered properties. Call it when someone signs out. */
export function reset(): void {
  const c = get();
  c?.guard('reset', () => c.reset());
}

export const register = (properties: Record<string, unknown>): void => get()?.page.register(properties);
export const registerOnce = (properties: Record<string, unknown>): void => get()?.page.registerOnce(properties);
export const unregister = (key: string): void => get()?.page.unregister(key);
export const setTag = (key: string, value: string | number | boolean): void => get()?.current.setTag(key, value);
export const setTags = (tags: Record<string, string | number | boolean>): void => get()?.current.setTags(tags);
export const setContext = (name: string, context: Record<string, unknown> | null): void => get()?.current.setContext(name, context);
export const addBreadcrumb = (crumb: Breadcrumb): void => get()?.current.addBreadcrumb(crumb);

/** Runs `fn` with tags and context that last until it returns. Returns what `fn` returns; its exception goes through. */
export function withScope<T>(fn: (scope: Scope) => T): T | undefined {
  const c = get();
  if (typeof fn !== 'function') return void c?.log.warn('withScope takes a function; ignored');
  if (!c) return fn(undefined as never);
  const previous = c.current;
  c.current = previous.clone();
  try {
    return fn(c.current);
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
export const optIn = (): void => get()?.setConsent('granted');
/** Consent refused: identity is erased; what is sent depends on `cookielessMode`. */
export const optOut = (): void => get()?.setConsent('denied');
export const getDeviceId = (): string | undefined => get()?.actor().device_id;
export const getSessionId = (): string | undefined => get()?.actor().session_id;
export const getReplayId = (): string | undefined => get()?.replayId;
export const addIntegration = (integration: Integration): void => get()?.use(integration);
