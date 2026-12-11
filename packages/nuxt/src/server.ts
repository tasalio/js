import { captureException, flushIfServerless, getClient, init, isServerError } from '@tasalio/node';

export * from '@tasalio/node';

type WaitUntil = { waitUntil?: (p: Promise<unknown>) => void };
/** An h3 event: v1 (Nitro 2) has `node`, v2 (Nitro 3) a web `Request` as `req` and its status in `res`. */
interface Event {
  method?: string;
  path?: string;
  node?: { req: { headers: Record<string, string | string[] | undefined> }; res: { statusCode: number } };
  req?: Request & { runtime?: { cloudflare?: { context?: WaitUntil } } };
  res?: { status?: number };
  context: { matchedRoute?: { path?: string; route?: string } } & WaitUntil;
}
type Next = () => Promise<unknown>;
/** Nitro 2 has `h3App`, whose handler is replaced; Nitro 3 has `h3`, which takes middleware. */
interface NitroApp {
  h3App?: { handler: (event: Event) => Promise<unknown> };
  h3?: { use(fn: (event: Event, next: Next) => unknown): unknown };
  hooks: { hook(name: string, fn: (...args: any[]) => unknown): unknown };
}

/**
 * The Nitro plugin: the Nuxt module adds it, and a plain Nitro app lists it in nitro.config
 * (`plugins: ['@tasalio/nuxt/server']`). Each request gets its own scope and SERVER span named by
 * its route, 5xx errors are reported, and serverless and edge runtimes flush before they freeze.
 */
export default function plugin(nitroApp: NitroApp): void {
  const c = getClient() ?? init();
  if (!c.d) return;
  const route = (event: Event) => {
    const path = event.context.matchedRoute?.path ?? event.context.matchedRoute?.route;
    if (path && !path.includes('*')) c.scope().route = path;
  };
  const report = (error: { unhandled?: boolean; cause?: unknown }, event?: Event) => {
    if (!isServerError(error)) return;
    if (event) route(event);
    captureException(error?.unhandled && error.cause instanceof Error ? error.cause : error, { handled: false, mechanism: 'framework' });
  };
  const header = (event: Event, n: string) => event.req?.headers.get(n) ?? event.node?.req.headers[n];
  const all = (event: Event): Iterable<[string, unknown]> => (event.req?.headers as unknown as Iterable<[string, string]>) ?? Object.entries(event.node?.req.headers ?? {});
  const named = (event: Event, next: Next) => next().then((out) => (route(event), out));
  const scoped = (event: Event, next: Next): unknown =>
    c.als?.getStore()
      ? named(event, next)
      : c.request({ method: event.req?.method ?? event.method ?? 'GET', url: event.req?.url ?? event.path ?? '/', headers: (n) => header(event, n), all: () => all(event) }, async (finish) => {
          try {
            const out = await named(event, next);
            finish(out instanceof Response ? out.status : (event.res?.status ?? event.node?.res.statusCode ?? 200));
            return out;
          } catch (error) {
            report(error as Error, event);
            const e = error as { status?: unknown; statusCode?: unknown } | undefined;
            finish(Number(e?.status ?? e?.statusCode) || 500);
            throw error;
          }
        });
  if (nitroApp.h3) nitroApp.h3.use(scoped);
  else if (nitroApp.h3App) {
    const handler = nitroApp.h3App.handler;
    nitroApp.h3App.handler = (event) => scoped(event, () => handler(event)) as Promise<unknown>;
    // h3 v1 sends the response inside its handler, before the wrapper above sees it return.
    nitroApp.hooks.hook('beforeResponse', route);
  }
  nitroApp.hooks.hook('error', (error: Error, ctx?: { event?: Event }) => report(error, ctx?.event));
  // Nitro's own `event.waitUntil` exists on long-running servers too; only the platform's means the process may freeze.
  const flush = (event?: Event) => event && flushIfServerless(event.context.waitUntil ? event.context : event.req?.runtime?.cloudflare?.context);
  nitroApp.hooks.hook('afterResponse', (event: Event) => flush(event));
  nitroApp.hooks.hook('response', (_res: Response, event?: Event) => flush(event));
}
