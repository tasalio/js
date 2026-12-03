import { captureException, getClient } from '@tasalio/node';

type ErrorHandler = (error: unknown, req: unknown, res: { statusCode?: number; headersSent?: boolean }, next: (error?: unknown) => void) => void;

/**
 * `setupExpressErrorHandler(app)` after your routes: errors that reach Express are reported, then passed
 * on to your own error handler. Requests already get their scope, trace and span from `init()`.
 */
export function setupExpressErrorHandler(app: { use(handler: ErrorHandler): unknown }): void {
  app.use(expressErrorHandler());
}

/** The error middleware itself, for apps that order their middleware by hand. */
export function expressErrorHandler(): ErrorHandler {
  return (error, _req, res, next) => {
    const status = Number((error as { status?: unknown; statusCode?: unknown })?.status ?? (error as { statusCode?: unknown })?.statusCode ?? 500);
    if (getClient() && !(status >= 400 && status < 500)) captureException(error, { handled: false, mechanism: 'framework' });
    next(error);
  };
}
