import { playwright } from '@vitest/browser-playwright';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    testTimeout: 20_000,
    projects: [
      { test: { name: 'node', include: ['test/**/*.test.ts', 'packages/*/test/**/*.test.ts'], exclude: ['test/**/*.browser.test.ts'] } },
      { test: { name: 'browser', include: ['test/**/*.browser.test.ts'], browser: { enabled: true, headless: true, provider: playwright(), instances: [{ browser: 'chromium' }] } } },
    ],
  },
});
