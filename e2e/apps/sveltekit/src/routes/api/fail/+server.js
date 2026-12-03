import { logger, startSpan } from '@tasalio/sveltekit';

export async function POST() {
  await startSpan('charge card', async () => logger.info('charging card'));
  throw new Error('endpoint failed');
}
