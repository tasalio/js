import { tasalio } from '@tasalio/sveltekit/client';

export const { handleError } = tasalio({ key: 'tsl_pk_e2e', host: import.meta.env.VITE_INGEST, filterBots: false, flushIntervalMs: 500 });
