import type { HandleErrorFunction, ServerInstrumentation } from 'react-router';
import { captureException, getClient } from '@tasalio/node';

export * from '@tasalio/node';

/** `export { handleError } from '@tasalio/react-router'` in entry.server: loader, action and render errors, not redirects, 4xx or aborted requests. */
export const handleError: HandleErrorFunction = (error, { request }) => {
  const e = error as { status?: unknown; statusCode?: unknown; init?: { status?: unknown } } | null;
  const status = Number(e?.status ?? e?.statusCode ?? e?.init?.status ?? 500);
  if (!request.signal.aborted && status >= 500) captureException(error, { handled: false, mechanism: 'framework' });
};

const named = async (run: () => Promise<unknown>, info: { pattern: string }) => {
  const scope = getClient()?.als?.getStore();
  if (scope) scope.route = `/${info.pattern}`.replace(/\/+/g, '/');
  await run();
};

/** `export { instrumentations } from '@tasalio/react-router'` in entry.server: requests, errors and logs carry the route pattern, such as `/users/:id`. */
export const instrumentations: ServerInstrumentation[] = [{ route: (route) => route.instrument({ middleware: named, loader: named, action: named }) }];
