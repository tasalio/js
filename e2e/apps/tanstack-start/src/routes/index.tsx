import { createFileRoute } from '@tanstack/react-router';
import { createServerFn, useServerFn } from '@tanstack/react-start';
import { logger } from '@tasalio/tanstack-start';
import { captureMessage, track } from '@tasalio/tanstack-start/client';
import { useState } from 'react';

const charge = createServerFn({ method: 'POST' }).handler(async () => {
  logger.info('charging card');
  throw new Error('server function failed');
});

export const Route = createFileRoute('/')({ component: Home });

function Home() {
  const run = useServerFn(charge);
  const [status, setStatus] = useState('');
  return (
    <main>
      <button
        id="buy"
        onClick={async () => {
          track('bought', { plan: 'pro' });
          captureMessage('checkout started');
          await run().catch(() => setStatus('failed'));
        }}
      >
        Buy
      </button>
      <p id="status">{status}</p>
    </main>
  );
}
