import { createMiddleware } from '@tanstack/react-start';
import { captureException } from '@tasalio/node';

export * from '@tasalio/node';

const report = async <T>(next: () => T | Promise<T>, mechanism: string): Promise<T> => {
  try {
    return await next();
  } catch (error) {
    const status = Number((error as { status?: unknown; statusCode?: unknown })?.status ?? (error as { statusCode?: unknown })?.statusCode ?? 500);
    const redirect = error instanceof Response || (error as { isRedirect?: unknown; isNotFound?: unknown })?.isRedirect || (error as { isNotFound?: unknown })?.isNotFound;
    if (!redirect && status >= 500) captureException(error, { handled: false, mechanism });
    throw error;
  }
};

/** Reports errors from routes, loaders and server routes: `requestMiddleware: [tasalioRequestMiddleware]` in start.ts. */
export const tasalioRequestMiddleware = createMiddleware({ type: 'request' }).server(({ next }) => report(() => next(), 'tanstack_start.request'));

/** Reports errors thrown by server functions: `functionMiddleware: [tasalioFunctionMiddleware]` in start.ts. */
export const tasalioFunctionMiddleware = createMiddleware({ type: 'function' }).server(({ next }) => report(() => next(), 'tanstack_start.server_fn'));
