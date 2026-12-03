import { createServer } from 'node:http';
import { captureException, init, logger } from '@tasalio/node';

init({ key: 'tsl_sk_e2e', host: process.env.INGEST, service: 'mobile-api', flushIntervalMs: 200 });
createServer((req, res) => {
  logger.info('charging card');
  captureException(new Error('api failed'));
  res.statusCode = 500;
  res.end();
}).listen(Number(process.env.PORT), '127.0.0.1', () => console.log('listening'));
