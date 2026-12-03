import { init, onError } from '@tasalio/react-router/client';
import { startTransition } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { HydratedRouter } from 'react-router/dom';

init({ key: 'tsl_pk_e2e', host: import.meta.env.VITE_INGEST, filterBots: false, flushIntervalMs: 500 });

startTransition(() => hydrateRoot(document, <HydratedRouter onError={onError} />));
