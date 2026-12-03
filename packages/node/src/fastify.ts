import { captureException, getClient } from '@tasalio/node';

interface Fastify {
  addHook(name: 'onRequest', fn: (req: { routeOptions?: { url?: string } }, reply: unknown, done: () => void) => void): unknown;
  addHook(name: 'onError', fn: (req: { routeOptions?: { url?: string } }, reply: { statusCode: number }, error: unknown, done: () => void) => void): unknown;
}

/**
 * `app.register(tasalioFastify)`: requests are named by their route and errors are reported. Requests
 * already get their scope, trace and span from `init()`.
 */
export const tasalioFastify = Object.assign(
  (app: Fastify, _options: unknown, done: () => void) => {
    app.addHook('onRequest', (req, _reply, next) => {
      const scope = getClient()?.scope();
      if (scope && req.routeOptions?.url) scope.route = req.routeOptions.url;
      next();
    });
    app.addHook('onError', (req, reply, error, next) => {
      const scope = getClient()?.scope();
      if (scope && req.routeOptions?.url) scope.route ??= req.routeOptions.url;
      const status = Number((error as { statusCode?: unknown })?.statusCode ?? reply.statusCode);
      if (!(status >= 400 && status < 500)) captureException(error, { handled: false, mechanism: 'framework' });
      next();
    });
    done();
  },
  { [Symbol.for('skip-override')]: true, [Symbol.for('fastify.display-name')]: 'tasalio' },
);
