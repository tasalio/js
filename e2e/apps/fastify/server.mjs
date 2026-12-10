import { checkIn, init, logger, track } from '@tasalio/node';
import { tasalioFastify } from '@tasalio/node/fastify';
import Fastify from 'fastify';

init({ key: 'tsl_sk_e2e', host: process.env.INGEST, flushIntervalMs: 500, service: 'orders' });

const app = Fastify();
await app.register(tasalioFastify);
app.get('/orders/:id', async (req) => {
  logger.info('loading order', { order: req.params.id });
  track('order_viewed', { order: req.params.id });
  return { id: req.params.id };
});
app.post('/orders/:id/pay', async () => {
  throw new Error('payment declined');
});
app.get('/cron', async () => {
  await checkIn('fastify-sync', 'ok', { monitor: { schedule: '0 3 * * *' } });
  return { ok: true };
});
await app.listen({ port: Number(process.env.PORT) });
console.log('listening');
