import { init, logger } from '@tasalio/node';
import { setupExpressErrorHandler } from '@tasalio/node/express';
import express from 'express';

init({ key: 'tsl_sk_e2e', host: process.env.INGEST, flushIntervalMs: 500, service: 'shop-api' });

const app = express();
app.get('/api/fail', () => {
  logger.info('charging card', { amount: 42 });
  throw new Error('api failed');
});
app.use(express.static(new URL('./dist', import.meta.url).pathname));
setupExpressErrorHandler(app);
app.use((err, req, res, next) => res.status(500).json({ error: err.message }));
app.listen(Number(process.env.PORT), () => console.log('listening'));
