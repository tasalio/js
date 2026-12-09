import { tasalio } from '@tasalio/sveltekit/client';
import { replay } from '@tasalio/sveltekit/replay';
import { webVitals } from '@tasalio/sveltekit/web-vitals';

export const { handleError } = tasalio({ key: 'tsl_pk_e2e', host: import.meta.env.VITE_INGEST, filterBots: false, flushIntervalMs: 500, integrations: [replay({ sampleRate: 1 }), webVitals()] });
