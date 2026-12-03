import { logger, startSpan } from '@tasalio/astro';

export const GET = () =>
  startSpan('charge card', () => {
    logger.info('charging card');
    throw new Error('server endpoint failed');
  });
