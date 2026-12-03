import { captureException, logger, track, withTasalio } from '@tasalio/node/edge';

export default {
  fetch: withTasalio(
    (env) => ({ key: env.TASALIO_KEY, host: env.TASALIO_HOST, service: 'worker' }),
    async (request) => {
      const url = new URL(request.url);
      if (url.pathname === '/boom') throw new Error('worker exploded');
      track('worker_hit', { path: url.pathname });
      logger.warn('worker served', { path: url.pathname });
      if (url.pathname === '/handled') captureException(new Error('handled in worker'));
      return new Response('ok');
    },
  ),
};
