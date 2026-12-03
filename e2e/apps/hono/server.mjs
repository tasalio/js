import { serve } from '@hono/node-server';
import { init, startSpan, track } from '@tasalio/node';
import { tasalio } from '@tasalio/node/hono';
import { Hono } from 'hono';

init({ key: 'tsl_sk_e2e', host: process.env.INGEST, flushIntervalMs: 500, service: 'hono-api', tracePropagationTargets: ['127.0.0.1'] });

const app = new Hono();
app.use(tasalio());
app.get('/users/:id', async (c) => {
  await startSpan('load user', () => new Promise((r) => setTimeout(r, 5)));
  await fetch(`http://127.0.0.1:${process.env.PORT}/health`);
  track('user_viewed');
  return c.json({ id: c.req.param('id') });
});
app.get('/health', (c) => c.text('ok'));
app.get('/boom', () => {
  throw new Error('hono exploded');
});
serve({ fetch: app.fetch, port: Number(process.env.PORT) }, () => console.log('listening'));
