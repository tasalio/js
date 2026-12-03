import { logger, track } from '@tasalio/nuxt/server';

export default defineEventHandler((event) => {
  if (getRouterParam(event, 'id') === 'boom') throw new Error('nitro route failed');
  track('user_viewed');
  logger.warn('user served');
  return { ok: true };
});
