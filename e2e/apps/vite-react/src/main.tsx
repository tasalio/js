import { identify, init, track } from '@tasalio/browser';
import { ErrorBoundary, reactErrorHandler } from '@tasalio/browser/react';
import { replay } from '@tasalio/browser/replay';
import { webVitals } from '@tasalio/browser/web-vitals';
import { useState } from 'react';
import { createRoot } from 'react-dom/client';

init({ key: 'tsl_pk_e2e', host: import.meta.env.VITE_INGEST, filterBots: false, flushIntervalMs: 500, integrations: [replay({ sampleRate: 1 }), webVitals()] });

function Broken(): never {
  throw new Error('render failed');
}

function App() {
  const [broken, setBroken] = useState(false);
  const [status, setStatus] = useState('');
  return (
    <main>
      <h1>Shop</h1>
      <button
        id="buy"
        onClick={async () => {
          identify('user-e2e', { plan: 'pro' });
          track('bought', { plan: 'pro' });
          const res = await fetch('/api/fail');
          setStatus(String(res.status));
        }}
      >
        Buy
      </button>
      <button id="crash" onClick={() => setBroken(true)}>
        Crash
      </button>
      <p id="status">{status}</p>
      <ErrorBoundary fallback={<p id="fallback">Something broke</p>}>{broken ? <Broken /> : null}</ErrorBoundary>
    </main>
  );
}

createRoot(document.getElementById('root')!, { onUncaughtError: reactErrorHandler() }).render(<App />);
