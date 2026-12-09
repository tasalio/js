# @tasalio/tanstack-start

Tasalio for TanStack Start 1.132+. MIT.

```sh
npm i @tasalio/tanstack-start
```

```ts
// src/server.ts (TASALIO_KEY = the secret key)
import handler from '@tanstack/react-start/server-entry';
import { init, withTasalio } from '@tasalio/tanstack-start';
init();
export default { fetch: withTasalio(handler.fetch) };

// src/start.ts
import { createStart } from '@tanstack/react-start';
import { tasalioFunctionMiddleware, tasalioRequestMiddleware } from '@tasalio/tanstack-start';
export const startInstance = createStart(() => ({ requestMiddleware: [tasalioRequestMiddleware], functionMiddleware: [tasalioFunctionMiddleware] }));

// src/client.tsx, before hydrateRoot
import { init } from '@tasalio/tanstack-start/client';
init({ key: import.meta.env.VITE_TASALIO_KEY });

// src/routes/__root.tsx: route templates as $route
import { useEffect } from 'react';
import { useRouter } from '@tanstack/react-router';
import { tanstackRouter } from '@tasalio/tanstack-start/client';
// the first lines of the root component
const router = useRouter();
useEffect(() => tanstackRouter(router), [router]);
```

Errors from routes, loaders, server routes and server functions are reported (not redirects or not-found), joined to the page's trace and visitor. `withTasalio` gives each request its scope and span where no Node server does (Workers, Vercel and Netlify functions, Bun), and sends what was queued through the platform's `waitUntil` before the function freezes; on a long-running Node server it leaves sending to the background.

Server code imports `logger`, `startSpan` and the rest of `@tasalio/node` from `@tasalio/tanstack-start`; browser code imports `track`, `identify` and the rest of `@tasalio/browser` from `@tasalio/tanstack-start/client`.

```ts
import { logger, startSpan } from '@tasalio/tanstack-start';

logger.info('order placed', { plan: 'pro' });
await startSpan('charge card', async () => {
  // the work the span times
});
```

## Session replay and web vitals

```ts
// src/client.tsx, before hydrateRoot
import { init } from '@tasalio/tanstack-start/client';
import { replay } from '@tasalio/tanstack-start/replay';
import { webVitals } from '@tasalio/tanstack-start/web-vitals';
init({ key: import.meta.env.VITE_TASALIO_KEY, integrations: [replay({ sampleRate: 0.1 }), webVitals()] });
```

Add both to the `integrations` of the `init` call you already have. `replay()` takes `sampleRate`, `onErrorSampleRate`, `minimumDurationMs`, `maskAllText`, `blockSelector` and `maskSelector`, as in [`@tasalio/browser`](https://www.npmjs.com/package/@tasalio/browser). The recorder is loaded only when a session is recorded. Web vitals are LCP, INP, CLS, FCP and TTFB.

Supported: TanStack Start 1.132 and later, Node `^22.22.0 || >=24.13.0`. Before 1.0 a minor release may change the API; see the changelog.
