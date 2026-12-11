import { captureException, getClient, isServerError, withTasalio } from '@tasalio/node';

interface Context {
  req: { raw: Request; routePath?: string; matchedRoutes?: { path: string; method: string }[] };
  env?: unknown;
  executionCtx?: unknown;
  error?: unknown;
  res: Response;
}

/**
 * `app.use(tasalio())`: requests are named by their route and errors are reported. On Node the request
 * already has its scope from `init()`; elsewhere (Bun, Deno, Workers) this middleware opens one, and on
 * Workers it starts Tasalio from the `TASALIO_*` bindings and flushes through `waitUntil`.
 */
export function tasalio() {
  return async (c: Context, next: () => Promise<void>) => {
    const run = async () => {
      // Hono has matched the handler already: records made inside it carry its route.
      const handler = c.req.matchedRoutes?.filter((r) => r.method !== 'ALL').pop();
      const before = getClient()?.scope();
      if (before && handler) before.route = handler.path;
      await next();
      const scope = getClient()?.scope();
      if (scope && c.req.routePath) scope.route = c.req.routePath;
      if (c.error && isServerError(c.error)) captureException(c.error, { handled: false, mechanism: 'framework' });
      return c.res;
    };
    if (getClient()?.als?.getStore()) return void (await run());
    let ctx: unknown;
    try {
      ctx = c.executionCtx;
    } catch {
      // Hono throws when the runtime has no execution context
    }
    // A streamed body comes back wrapped, so the span ends when it is done.
    const res = await withTasalio((_req: Request, ..._rest: unknown[]) => run())(c.req.raw, c.env ?? {}, ctx);
    if (res !== c.res) c.res = res;
  };
}
