import type { MiddlewareHandler } from 'astro';
import { captureException, getClient, withTasalio } from '@tasalio/node';

/**
 * Added by the integration for on-demand routes: each request in its own scope (trace and visitor from
 * the browser), named by its route pattern, with what it throws reported.
 */
export const onRequest: MiddlewareHandler = (context, next) => {
  if (context.isPrerendered) return next();
  const run = async () => {
    const scope = getClient()?.scope();
    if (scope) scope.route = context.routePattern;
    try {
      const res = await next();
      try {
        res.headers.append('Server-Timing', `tasalio;desc="${context.routePattern}"`);
      } catch {
        // immutable headers: the page view keeps its path
      }
      return res;
    } catch (error) {
      const status = Number((error as { status?: unknown })?.status ?? 500);
      if (!(status >= 400 && status < 500)) captureException(error, { handled: false, mechanism: 'framework' });
      throw error;
    }
  };
  const cf = (context.locals as { runtime?: { env?: unknown; ctx?: unknown } } | undefined)?.runtime;
  // The client starts on the first request, from `process.env` or, on Workers, the env binding.
  return withTasalio((_req: Request, ..._rest: unknown[]) => run())(context.request, cf?.env ?? {}, cf?.ctx);
};
