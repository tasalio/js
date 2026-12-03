import type { Scope } from '@tasalio/core/scope';
import { api, ServerClient, wrapFetch, type Als, type ServerOptions } from './server';

export type { ServerOptions as EdgeOptions } from './server';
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
  addBreadcrumb, reset, withScope, enterScope, scopeFromRequest, startSpan, logger, checkIn, withHeartbeat, flush, close,
} = api(() => G.__tasalio_edge__);
export const getClient = (): ServerClient | undefined => G.__tasalio_edge__;

/**
 * Wraps a fetch handler, starting the client on the first request with options built from the
 * runtime's `env` (the Workers binding, or `process.env` elsewhere):
 * `export default { fetch: withTasalio((env) => ({ key: env.TASALIO_KEY }), handler) }`.
 */
export function withTasalio<H extends (request: Request, ...rest: any[]) => Response | Promise<Response>>(options: ServerOptions | ((env: any) => ServerOptions), handler: H): H {
  const wrapped = wrapFetch(() => G.__tasalio_edge__, handler);
  return (async (request: Request, ...rest: unknown[]) => {
    if (!G.__tasalio_edge__) init(typeof options === 'function' ? options(rest[0] ?? {}) : options);
    await loading;
    return wrapped(request, ...rest);
  }) as H;
}
