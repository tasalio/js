import { playwright } from '@vitest/browser-playwright';
import { defineConfig } from 'vitest/config';

// The spec fixtures run on fake timers, which only Chromium keeps deterministic; web vitals are Chromium's APIs.
// Everything that differs between engines (transport, page exit, natives, replay, the script tag) runs on all three.
const everyEngine = ['test/hardening.browser.test.ts', 'test/script-tag.browser.test.ts'];

export default defineConfig({
  test: {
    testTimeout: 20_000,
    projects: [
      { test: { name: 'node', include: ['test/**/*.test.ts', 'packages/*/test/**/*.test.ts'], exclude: ['test/**/*.browser.test.ts'] } },
      { test: { name: 'browser', include: ['test/**/*.browser.test.ts'], browser: { enabled: true, headless: true, provider: playwright(), instances: [{ browser: 'chromium' }] } } },
      { test: { name: 'engines', include: everyEngine, browser: { enabled: true, headless: true, provider: playwright(), instances: [{ browser: 'firefox' }, { browser: 'webkit' }] } } },
    ],
  },
});
