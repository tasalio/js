import { VERSION, type NodeOptions } from '@tasalio/node';

type Compile = (metadata: { distDir: string; projectDir: string }) => Promise<void>;
type NextConfig = Record<string, unknown> & { rewrites?: () => Promise<unknown> | unknown; compiler?: Record<string, unknown> & { runAfterProductionCompile?: Compile } };

export interface TasalioNextOptions {
  /** Serve ingest from your own domain under this path (`/t`), past ad blockers. Set the browser's `host` to it. */
  tunnelRoute?: string;
  /** Ingest address the tunnel forwards to. Default `https://in.tasalio.com`. */
  host?: string;
  /** Browser source maps and debug ids in client and server chunks, uploaded and then deleted by `@tasalio/cli` after the build. Default `true`; without the CLI installed no maps are made. */
  sourceMaps?: boolean;
  /** The release the maps are filed under. Detected from the platform when unset. */
  release?: string;
  /** Fail the build when stamping or uploading fails. Default `false`, or `TASALIO_STRICT`. */
  strict?: boolean;
  /** Delete client source maps once they are uploaded, so they are not served. Default `true`. */
  deleteSourcemapsAfterUpload?: boolean;
}

const appRequire = (dir: string) => globalThis.process.getBuiltinModule('module').createRequire(`${dir}/package.json`);
const attempt = <T>(run: () => T): T | undefined => {
  try {
    return run();
  } catch {
    return undefined;
  }
};
const hasCompileHook = (next: string): boolean => {
  const [major = 0, minor = 0] = next.split('.').map(Number);
  return major > 15 || (major === 15 && minor >= 4);
};

function afterCompile(previous: Compile | undefined, { release, strict, deleteSourcemapsAfterUpload }: TasalioNextOptions, cli: string | undefined, ownMaps: boolean): Compile {
  return async (metadata) => {
    await previous?.(metadata);
    if (cli === undefined) {
      const message = '[tasalio] @tasalio/cli is not installed in this app, so withTasalio() turned no browser source maps on, and no debug ids were stamped or maps uploaded. Install it with `npm i -D @tasalio/cli`';
      if (strict) throw new Error(message);
      return console.warn(message);
    }
    const { tasalioNext } = appRequire(metadata.projectDir)(cli) as { tasalioNext(options: object): Compile };
    await tasalioNext({ release, strict, deleteSourcemapsAfterUpload, ownMaps })(metadata);
  };
}

/** `export default withTasalio(nextConfig)` in next.config, where `nextConfig` is the object or a function that returns it. */
export function withTasalio<T>(config: T = {} as T, options: TasalioNextOptions = {}): T {
  if (typeof config === 'function') return (async (...args: unknown[]) => withTasalio(await config(...args), options)) as T;
  const out = { ...config } as NextConfig;
  const app = appRequire(globalThis.process.cwd());
  const off = options.sourceMaps === false || /^(1|true|yes|on)$/i.test((process.env['TASALIO_DISABLE'] ?? '').trim());
  // Next has the hook the upload runs from since 15.4. Browser maps left in `.next/static` are served to anyone,
  // so they are made only when @tasalio/cli is there to delete them, and it is told they are its to delete.
  if (!off && attempt(() => hasCompileHook(app('next/package.json').version))) {
    const cli = attempt(() => app.resolve('@tasalio/cli/next'));
    const made = cli !== undefined && out['productionBrowserSourceMaps'] === undefined;
    if (made) out['productionBrowserSourceMaps'] = true;
    out.compiler = { ...out.compiler, runAfterProductionCompile: afterCompile(out.compiler?.runAfterProductionCompile, options, cli, made && options.deleteSourcemapsAfterUpload !== false) };
  }
  const tunnel = options.tunnelRoute?.replace(/\/+$/, '');
  if (tunnel) {
    const host = (options.host ?? process.env['TASALIO_HOST'] ?? 'https://in.tasalio.com').replace(/\/+$/, '');
    out['env'] = { ...(out['env'] as object | undefined), TASALIO_TUNNEL_ROUTE: tunnel };
    const previous = out.rewrites;
    out.rewrites = async () => {
      const ours = { source: `${tunnel}/:path*`, destination: `${host}/:path*` };
      const theirs = previous ? await previous() : [];
      return Array.isArray(theirs) ? [ours, ...theirs] : { ...(theirs as object), beforeFiles: [ours, ...(((theirs as { beforeFiles?: unknown[] }).beforeFiles) ?? [])] };
    };
  }
  return out as T;
}

const sdk = async () => (process.env['NEXT_RUNTIME'] === 'edge' ? await import('@tasalio/node/edge') : await import('@tasalio/node'));

/**
 * `export { register, onRequestError } from '@tasalio/nextjs'` in instrumentation.ts. Starts the Node
 * or edge client for the runtime Next is in, with `TASALIO_KEY` from the environment.
 */
export async function register(options: NodeOptions = {}): Promise<void> {
  if (process.env['NEXT_RUNTIME'] !== 'nodejs' && process.env['NEXT_RUNTIME'] !== 'edge') return;
  const tunnel = process.env['TASALIO_TUNNEL_ROUTE'];
  (await sdk()).init(options).ignorePath = (path) => /^\/(_next\/static|_next\/webpack-hmr|__nextjs)/.test(path) || (!!tunnel && path.startsWith(`${tunnel}/`));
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

const CONTROL_FLOW = /^(NEXT_REDIRECT|NEXT_NOT_FOUND|NEXT_HTTP_ERROR_FALLBACK|DYNAMIC_SERVER_USAGE|BAILOUT_TO_CLIENT_SIDE_RENDERING|NEXT_PRERENDER_INTERRUPTED|HANGING_PROMISE_REJECTION|NEXT_STATIC_GEN_BAILOUT)/;
const POSTPONE = Symbol.for('react.postpone');

/** Next's own hook for errors in server components, route handlers, server actions, middleware and the Pages Router. Skips redirects, `notFound()` and rendering bailouts. */
export async function onRequestError(error: unknown, request: RequestInfo, context: ErrorContext): Promise<void> {
  const digest = String((error as { digest?: unknown })?.digest ?? '');
  if (CONTROL_FLOW.test(digest) || (error as { $$typeof?: unknown })?.$$typeof === POSTPONE) return;
  const s = await sdk();
  const c = s.getClient();
  if (!c) return;
  // Inside the request's own scope the user and tags it set stay on the error; elsewhere it starts from the request.
  const own = c.als?.getStore();
  c.withScope((scope) => {
    if (!own) c.adopt(scope, (n) => request.headers[n], { method: request.method, url: request.path.split('?')[0] });
    scope.route = context.routePath;
    s.captureException(error, { handled: false, mechanism: 'framework', tags: { 'next.router': context.routerKind, 'next.route_type': context.routeType } });
  }, own ? undefined : c.fresh());
  await s.flushIfServerless();
}

/** For `@vercel/otel`: `new OTLPHttpJsonTraceExporter(tasalioExporter())` sends Next's own spans to Tasalio. */
export function tasalioExporter(options: { key?: string; host?: string } = {}) {
  const host = (options.host ?? process.env['TASALIO_HOST'] ?? 'https://in.tasalio.com').replace(/\/+$/, '');
  return { url: `${host}/v1/traces`, headers: { 'X-Tasalio-Key': options.key ?? process.env['TASALIO_KEY'] ?? '', 'User-Agent': `tasalio-nextjs/${VERSION}` } };
}
