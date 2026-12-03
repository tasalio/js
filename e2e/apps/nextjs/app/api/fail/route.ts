import { logger } from '@tasalio/node';

export async function GET(): Promise<Response> {
  logger.info('charging card');
  throw new Error('route handler failed');
}
