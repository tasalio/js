import { captureException, flushIfServerless, getClient, init } from '@tasalio/node';

export * from '@tasalio/node';

interface Event {
  method?: string;
  path?: string;
  node: { req: { headers: Record<string, string | string[] | undefined> }; res: { statusCode: number } };
  context: { matchedRoute?: { path?: string }; waitUntil?: (p: Promise<unknown>) => void };
}
interface NitroApp {
  h3App: { handler: (event: Event) => Promise<unknown> };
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
    const path = event.context.matchedRoute?.path;
    if (path && !path.includes('*')) c.scope().route = path;
  };
  const report = (error: { statusCode?: number; unhandled?: boolean; cause?: unknown }, event?: Event) => {
    if ((error?.statusCode ?? 500) < 500) return;
    if (event) route(event);
    captureException(error?.unhandled && error.cause instanceof Error ? error.cause : error, { handled: false, mechanism: 'framework' });
  };
  const handler = nitroApp.h3App.handler;
  nitroApp.h3App.handler = (event) =>
    c.als?.getStore()
      ? handler(event)
      : c.request({ method: event.method ?? 'GET', url: event.path ?? '/', headers: (n) => event.node.req.headers[n], all: () => Object.entries(event.node.req.headers) }, async (finish) => {
          try {
            const out = await handler(event);
            finish(event.node.res.statusCode);
            return out;
          } catch (error) {
            report(error as Error, event);
            finish(Number((error as { statusCode?: unknown })?.statusCode) || 500);
            throw error;
          }
        });
  nitroApp.hooks.hook('beforeResponse', route);
  nitroApp.hooks.hook('error', (error: Error, ctx?: { event?: Event }) => report(error, ctx?.event));
  nitroApp.hooks.hook('afterResponse', (event: Event) => flushIfServerless({ waitUntil: event.context.waitUntil }));
}
