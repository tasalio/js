import { StartClient } from '@tanstack/react-start/client';
import { init } from '@tasalio/tanstack-start/client';
import { StrictMode } from 'react';
import { hydrateRoot } from 'react-dom/client';

init({ key: 'tsl_pk_e2e', host: import.meta.env.VITE_INGEST, filterBots: false, flushIntervalMs: 500 });

hydrateRoot(
  document,
  <StrictMode>
    <StartClient />
  </StrictMode>,
);
