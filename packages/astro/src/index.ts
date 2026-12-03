import type { AstroIntegration } from 'astro';
import type { BrowserOptions } from '@tasalio/browser';

export * from '@tasalio/node';

/**
 * `integrations: [tasalio()]` in astro.config: the browser SDK on every page (key from `PUBLIC_TASALIO_KEY`),
 * and with an adapter, server errors, spans and logs for on-demand routes (key from `TASALIO_KEY`).
 * Options must be plain JSON: they are written into the page script.
 */
export default function tasalio(options: BrowserOptions = {}): AstroIntegration {
  return {
    name: '@tasalio/astro',
    hooks: {
      'astro:config:setup': ({ config, injectScript, addMiddleware }) => {
        injectScript('page', `import { start } from '@tasalio/astro/client'; start({ key: import.meta.env.PUBLIC_TASALIO_KEY, ...${JSON.stringify(options)} });`);
        if (config.adapter) addMiddleware({ entrypoint: '@tasalio/astro/middleware', order: 'pre' });
      },
    },
  };
}
