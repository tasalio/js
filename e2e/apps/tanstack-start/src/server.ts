import handler from '@tanstack/react-start/server-entry';
import { init } from '@tasalio/tanstack-start';

init({ host: process.env.INGEST, flushIntervalMs: 500, service: 'start-app' });

export default { fetch: handler.fetch };
