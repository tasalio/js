import { init, onError } from '@tasalio/react-router/client';
import { replay } from '@tasalio/react-router/replay';
import { webVitals } from '@tasalio/react-router/web-vitals';
import { startTransition } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { HydratedRouter } from 'react-router/dom';

init({ key: 'tsl_pk_e2e', host: import.meta.env.VITE_INGEST, filterBots: false, flushIntervalMs: 500, integrations: [replay({ sampleRate: 1 }), webVitals()] });

startTransition(() => hydrateRoot(document, <HydratedRouter onError={onError} />));
