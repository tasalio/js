import node from '@astrojs/node';
import react from '@astrojs/react';
import tasalio from '@tasalio/astro';
import { defineConfig } from 'astro/config';

export default defineConfig({
  output: 'server',
  adapter: node({ mode: 'standalone' }),
  integrations: [react(), tasalio({ host: process.env.INGEST, filterBots: false, flushIntervalMs: 500, replay: { sampleRate: 1 }, webVitals: true })],
});
