import { captureException, getClient, init, withTasalio, type NodeOptions } from '@tasalio/node';
import { reportable, type ErrorInput } from './report';

export type { ErrorInput };

export * from '@tasalio/node';

type Event = { request: Request; route: { id: string | null }; platform?: { env?: unknown; ctx?: unknown; context?: unknown } };
type Resolve<E> = (event: E, opts?: { transformPageChunk?: (input: { html: string; done: boolean }) => string | undefined }) => Promise<Response>;

/** The route id rides in the page, so the first page view carries `$route` before the router starts. */
const meta = (id: string) => ({ html }: { html: string }) => html.replace('</head>', `<meta name="tasalio-route" content="${id.replace(/"/g, '&quot;')}"></head>`);

let options: NodeOptions = {};

const handle = <E extends Event>({ event, resolve }: { event: E; resolve: Resolve<E> }): Promise<Response> => {
  const id = event.route.id;
  const run = () => {
    const scope = getClient()?.scope();
    if (scope && id) scope.route = id;
    return resolve(event, id ? { transformPageChunk: meta(id) } : undefined);
  };
  const p = event.platform;
  return withTasalio(options, (_request: Request, ..._rest: unknown[]) => run())(event.request, p?.env ?? {}, p?.ctx ?? p?.context);
};

const handleError = (input: ErrorInput): void => {
  if (!reportable(input)) return;
  captureException(input.error, { handled: false, mechanism: 'framework' });
  console.error(input.error);
};

/**
 * In hooks.server.ts: `export const { handle, handleError } = tasalio();` with `TASALIO_KEY` (the secret key) in the
 * environment. Each request gets its own scope, the page's trace and visitor, and a span named by its route id.
 */
export function tasalio(given: NodeOptions = {}): { handle: typeof handle; handleError: typeof handleError } {
  options = given;
  // On Workers the key is in the env binding, which only a request brings: the client starts on the first one.
  if (given.key || (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.['TASALIO_KEY']) init(given);
  return { handle, handleError };
}
