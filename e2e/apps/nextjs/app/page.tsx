'use client';
import { captureMessage, track } from '@tasalio/nextjs/client';
import { useState } from 'react';

export default function Page() {
  const [status, setStatus] = useState('');
  return (
    <main>
      <button
        id="buy"
        onClick={async () => {
          track('bought', { plan: 'pro' });
          captureMessage('checkout started');
          setStatus(String((await fetch('/api/fail')).status));
        }}
      >
        Buy
      </button>
      <p id="status">{status}</p>
    </main>
  );
}
