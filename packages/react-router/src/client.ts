import { captureException, init as browserInit, type BrowserOptions } from '@tasalio/browser';
import { reactRouter } from '@tasalio/browser/react';
import { isRouteErrorResponse, matchRoutes, type ClientOnErrorFunction } from 'react-router';

export * from '@tasalio/browser';
export { ErrorBoundary, reactErrorHandler } from '@tasalio/browser/react';

type Manifest = { routes: Record<string, { id: string; parentId?: string; path?: string; index?: boolean }> };
const w = (typeof window === 'undefined' ? {} : window) as { __reactRouterManifest?: Manifest; __reactRouterDataRouter?: Parameters<typeof reactRouter>[0] };

/**
 * In entry.client, before `hydrateRoot`: starts the browser SDK, and page views are named by route
 * pattern (`/users/:id`) from the first load on.
 */
export function init(options?: BrowserOptions) {
  const c = browserInit(options);
  const routes = Object.values(w.__reactRouterManifest?.routes ?? {});
  const tree = (parent?: string): object[] => routes.filter((r) => r.parentId === parent).map((r) => ({ ...r, children: tree(r.id) }));
  const path = (matchRoutes(tree() as never, location) ?? []).map((m) => m.route.path ?? '').filter(Boolean).join('/');
  c.page.route = `/${path}`.replace(/\/+/g, '/');
  const attach = (): unknown => (w.__reactRouterDataRouter ? reactRouter(w.__reactRouterDataRouter) : setTimeout(attach, 20));
  attach();
  return c;
}

/** `<HydratedRouter onError={onError} />`: errors React Router catches in the browser. A server error arrives here as a placeholder and is reported by the server. */
export const onError: ClientOnErrorFunction = (error) => {
  if (!isRouteErrorResponse(error) && (error as Error)?.message !== 'Unexpected Server Error') captureException(error, { handled: false, mechanism: 'framework' });
};
