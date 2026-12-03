import { tasalio } from '@tasalio/sveltekit';

export const { handle, handleError } = tasalio({ host: process.env.INGEST, flushIntervalMs: 500, service: 'kit-app' });
