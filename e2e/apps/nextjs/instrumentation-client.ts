import { init } from '@tasalio/nextjs/client';
import { replay } from '@tasalio/nextjs/replay';
import { webVitals } from '@tasalio/nextjs/web-vitals';

init({ host: '/t', filterBots: false, flushIntervalMs: 500, integrations: [replay({ sampleRate: 1 }), webVitals()] });
