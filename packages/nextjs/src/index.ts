import type { NodeOptions } from '@tasalio/node';

type NextConfig = Record<string, unknown> & { rewrites?: () => Promise<unknown> | unknown };

export interface TasalioNextOptions {
  /** Serve ingest from your own domain under this path (`/t`), past ad blockers. Set the browser's `host` to it. */
  tunnelRoute?: string;
  /** Ingest address the tunnel forwards to. Default `https://in.tasalio.com`. */
  host?: string;
  /** Build browser source maps for upload with `tasalio sourcemaps`. Default `true`. */
  sourceMaps?: boolean;
}

/** `export default withTasalio(nextConfig)` in next.config. */
export function withTasalio<T extends NextConfig>(config: T = {} as T, options: TasalioNextOptions = {}): T {
  const out: NextConfig = { ...config };
  if (options.sourceMaps !== false && out['productionBrowserSourceMaps'] === undefined) out['productionBrowserSourceMaps'] = true;
  const tunnel = options.tunnelRoute?.replace(/\/+$/, '');
  if (tunnel) {
    const host = (options.host ?? process.env['TASALIO_HOST'] ?? 'https://in.tasalio.com').replace(/\/+$/, '');
    const previous = config.rewrites;
    out.rewrites = async () => {
      const ours = { source: `${tunnel}/:path*`, destination: `${host}/:path*` };
      const theirs = previous ? await previous() : [];
      return Array.isArray(theirs) ? [ours, ...theirs] : { ...(theirs as object), beforeFiles: [ours, ...(((theirs as { beforeFiles?: unknown[] }).beforeFiles) ?? [])] };
    };
  }
  return out as T;
}

/**
 * `export { register, onRequestError } from '@tasalio/nextjs'` in instrumentation.ts. Starts the Node
 * or edge client for the runtime Next is in, with `TASALIO_KEY` from the environment.
 */
export async function register(options: NodeOptions = {}): Promise<void> {
  if (process.env['NEXT_RUNTIME'] === 'nodejs') (await import('@tasalio/node')).init(options);
  else if (process.env['NEXT_RUNTIME'] === 'edge') (await import('@tasalio/node/edge')).init(options);
}

interface RequestInfo {
  path: string;
  method: string;
  headers: Record<string, string | string[] | undefined>;
}
interface ErrorContext {
  routerKind: string;
  routePath: string;
  routeType: string;
}

/** Next's own hook for errors in server components, route handlers, server actions and middleware. Skips redirects and notFound(). */
export async function onRequestError(error: unknown, request: RequestInfo, context: ErrorContext): Promise<void> {
  const digest = String((error as { digest?: unknown })?.digest ?? '');
  if (/^NEXT_(REDIRECT|NOT_FOUND|HTTP_ERROR_FALLBACK)/.test(digest)) return;
  const sdk = process.env['NEXT_RUNTIME'] === 'edge' ? await import('@tasalio/node/edge') : await import('@tasalio/node');
  const c = sdk.getClient();
  if (!c) return;
  c.withScope((scope) => {
    c.adopt(scope, (n) => request.headers[n], { method: request.method, url: request.path.split('?')[0] });
    scope.route = context.routePath;
    sdk.captureException(error, { handled: false, mechanism: 'framework', tags: { 'next.router': context.routerKind, 'next.route_type': context.routeType } });
  }, c.fresh());
  await sdk.flush(2000);
}

/** For `@vercel/otel`: `new OTLPHttpJsonTraceExporter(tasalioExporter())` sends Next's own spans to Tasalio. */
export function tasalioExporter(options: { key?: string; host?: string } = {}) {
  const host = (options.host ?? process.env['TASALIO_HOST'] ?? 'https://in.tasalio.com').replace(/\/+$/, '');
  return { url: `${host}/v1/traces`, headers: { 'X-Tasalio-Key': options.key ?? process.env['TASALIO_KEY'] ?? '' } };
}
