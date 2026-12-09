import { StartClient } from '@tanstack/react-start/client';
import { init } from '@tasalio/tanstack-start/client';
import { replay } from '@tasalio/tanstack-start/replay';
import { webVitals } from '@tasalio/tanstack-start/web-vitals';
import { StrictMode } from 'react';
import { hydrateRoot } from 'react-dom/client';

init({ key: 'tsl_pk_e2e', host: import.meta.env.VITE_INGEST, filterBots: false, flushIntervalMs: 500, integrations: [replay({ sampleRate: 1 }), webVitals()] });

hydrateRoot(
  document,
  <StrictMode>
    <StartClient />
  </StrictMode>,
);
