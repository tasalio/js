# @tasalio/sveltekit

Tasalio for SvelteKit 2 and later. MIT.

```sh
npm i @tasalio/sveltekit
```

```ts
// src/hooks.server.ts (TASALIO_KEY = the secret key)
import { tasalio } from '@tasalio/sveltekit';
export const { handle, handleError } = tasalio();

// src/hooks.client.ts
import { PUBLIC_TASALIO_KEY } from '$env/static/public';
import { tasalio } from '@tasalio/sveltekit/client';
export const { handleError } = tasalio({ key: PUBLIC_TASALIO_KEY });
```

```svelte
<!-- src/routes/+layout.svelte: page views after client navigation, grouped by route id -->
<script>
  import { routes } from '@tasalio/sveltekit/client';
  routes();
</script>
```

With a `handle` of your own, compose them: `export const handle = sequence(tasalio().handle, yours)`.

Unexpected errors from loads, endpoints, actions and rendering are reported on both sides (not `error(4xx)`, redirects or not-found) and still logged as SvelteKit would. Each server request gets its own scope with the page's trace and visitor, and a span named by its route id (`GET /users/[id]`); every page view, event and error carries the route id as `$route`. Server code imports `logger`, `startSpan`, `track` and the rest of `@tasalio/node` from `@tasalio/sveltekit`; browser code imports `track`, `identify` and the rest of `@tasalio/browser` from `@tasalio/sveltekit/client`.

On Node adapters (`adapter-node`, Vercel's and Netlify's Node functions) everything works with `init` alone, and serverless functions flush through `waitUntil`. On `adapter-cloudflare` the edge build is loaded by its export conditions, the key comes from `TASALIO_KEY` in `process.env` (`nodejs_compat`) or, when that has none, the Workers env binding, with the client starting on the first request; and each request flushes through `platform.ctx.waitUntil`.

## Session replay and web vitals

```ts
// src/hooks.client.ts
import { PUBLIC_TASALIO_KEY } from '$env/static/public';
import { tasalio } from '@tasalio/sveltekit/client';
import { replay } from '@tasalio/sveltekit/replay';
import { webVitals } from '@tasalio/sveltekit/web-vitals';
export const { handleError } = tasalio({ key: PUBLIC_TASALIO_KEY, integrations: [replay({ sampleRate: 0.1 }), webVitals()] });
```

Add both to the `integrations` of the `tasalio()` call you already have. `replay()` takes `sampleRate`, `onErrorSampleRate`, `minimumDurationMs`, `maskAllText`, `blockSelector` and `maskSelector`, as in [`@tasalio/browser`](https://www.npmjs.com/package/@tasalio/browser). The recorder is loaded only when a session is recorded. Web vitals are LCP, INP, CLS, FCP and TTFB.

Supported: SvelteKit 2 and later, Node `^22.22.0 || >=24.13.0`. Before 1.0 a minor release may change the API; see the changelog.
