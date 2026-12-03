import { captureException, getClient, withTasalio } from '@tasalio/node';

interface Context {
  req: { raw: Request; routePath?: string };
  error?: unknown;
  res: Response;
}

/**
 * `app.use(tasalio())`: requests are named by their route and errors are reported. On Node the request
 * already has its scope from `init()`; elsewhere (Bun, Deno, Workers) this middleware opens one.
 */
export function tasalio() {
  return async (c: Context, next: () => Promise<void>) => {
    const client = getClient();
    const inRequest = client?.als?.getStore();
    const run = async () => {
      await next();
      const scope = getClient()?.scope();
      if (scope && c.req.routePath) scope.route = c.req.routePath;
      if (c.error) captureException(c.error, { handled: false, mechanism: 'framework' });
      return c.res;
    };
    if (inRequest || !client) return void (await run());
    await withTasalio((_req: Request) => run())(c.req.raw);
  };
}
