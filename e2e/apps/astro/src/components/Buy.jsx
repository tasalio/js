import { captureMessage, track } from '@tasalio/astro/client';
import { useState } from 'react';

export default function Buy() {
  const [status, setStatus] = useState('');
  return (
    <main>
      <button
        id="buy"
        onClick={async () => {
          track('bought', { plan: 'pro' });
          captureMessage('checkout started');
          setStatus(String((await fetch('/api/boom')).status));
        }}
      >
        Buy
      </button>
      <button
        id="crash"
        onClick={() => {
          throw new Error('island failed');
        }}
      >
        Crash
      </button>
      <p id="status">{status}</p>
    </main>
  );
}
