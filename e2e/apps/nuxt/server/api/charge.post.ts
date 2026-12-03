import { logger, startSpan } from '@tasalio/nuxt/server';

export default defineEventHandler(() =>
  startSpan('charge card', () => {
    logger.info('charging card');
    throw new Error('server route failed');
  }),
);
