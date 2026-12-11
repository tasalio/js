import type { Scope } from '@tasalio/core/scope';
import { isObj } from '@tasalio/core/util';
import { api, flushIfServerless as flushAfter, ServerClient, withEnv, wrapper, type Als, type ServerOptions } from './server';

export type { ServerOptions as EdgeOptions, ServerOptions as NodeOptions, SpanOptions, LogLevel, Handler, Wrap } from './server';
export { ServerClient };
export { isServerError } from './server';
export { VERSION } from './version';

const G = globalThis as { __tasalio_edge__?: ServerClient; AsyncLocalStorage?: new () => Als<Scope> };
let loading: Promise<unknown> | undefined;

/**
 * Starts Tasalio in an edge runtime (Workers, Vercel Edge, Deno, Bun) with no `node:` imports. Scopes
 * use `AsyncLocalStorage` where the runtime has it (Workers with `nodejs_als` or `nodejs_compat`).
 */
export function init(options?: ServerOptions): ServerClient {
  if (G.__tasalio_edge__) return G.__tasalio_edge__;
  const c = new ServerClient(options, G.AsyncLocalStorage ? new G.AsyncLocalStorage() : undefined, [], 'tasalio-node');
  if (c.d) c.d.serial = false;
  if (!c.als)
    loading = import(/* @vite-ignore */ ['node', 'async_hooks'].join(':'))
      .then((m: { AsyncLocalStorage: new () => Als<Scope> }) => Object.assign(c, { als: new m.AsyncLocalStorage() }))
      .catch(() => c.log.debug('no AsyncLocalStorage here: concurrent requests share one scope'));
  return (G.__tasalio_edge__ = c);
}

export const {
  track, identify, setTraits, unsetTraits, captureException, captureMessage, setUser, setTag, setTags, setContext, register, registerOnce, unregister,
  addBreadcrumb, reset, withScope, enterScope, scopeFromRequest, traceMeta, startSpan, logger, checkIn, withHeartbeat, startHeartbeat, flush, close,
} = api(() => G.__tasalio_edge__);
export const getClient = (): ServerClient | undefined => G.__tasalio_edge__;

/**
 * Wraps a fetch handler: `export default { fetch: withTasalio(handler) }`. The client starts on the first
 * request, from the options given (`withTasalio(options, handler)`, or a function of the runtime's `env`)
 * and the `TASALIO_*` variables of the Workers `env` binding or `process.env`.
 */
export const withTasalio = wrapper(getClient, (options, env) => {
  init(withEnv(options, (name) => (isObj(env) && typeof env[name] === 'string' ? env[name] || undefined : undefined)) as ServerOptions);
  return loading;
});

/** Sends what is queued through the platform's `waitUntil` (Workers `ctx`, Vercel, Supabase), within `shutdownTimeoutMs`. */
export function flushIfServerless(context?: { waitUntil?(p: Promise<unknown>): void }): Promise<void> {
  return flushAfter(G.__tasalio_edge__, [context]);
}
