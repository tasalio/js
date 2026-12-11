# @tasalio/astro

Tasalio for Astro 5+: page views, errors and events on every page, islands included, and server errors, spans and logs for on-demand routes. MIT.

```sh
npm i @tasalio/astro
```

```js
// astro.config.mjs (PUBLIC_TASALIO_KEY = the public key; TASALIO_KEY = the secret key, for on-demand routes)
import { defineConfig } from 'astro/config';
import tasalio from '@tasalio/astro';
export default defineConfig({ integrations: [tasalio()] });
```

```ts
// in islands and client scripts
import { track, identify, reset } from '@tasalio/astro/client';
// in endpoints and server code
import { logger, startSpan, captureException } from '@tasalio/astro';
```

- Every page gets the browser SDK. Options passed to `tasalio({ ... })` must be plain JSON, since they are written into the page script.
- With an adapter, each on-demand request runs in its own scope, joined to the visitor and trace of the page that called it, its span named by the route pattern (`GET /users/[id]`), and what it throws reported (not 4xx).
- Page views of on-demand pages carry the route pattern as `$route`. A prerendered page has no server at request time, so its page view carries only its path.
- The server side runs on Node (the node adapter, or Vercel and Netlify functions, which flush through `waitUntil`) and on the Cloudflare adapter, where the edge build is loaded by its export conditions, `TASALIO_KEY` is read from `process.env` or else the Workers env binding on the first request, and each request flushes through `locals.runtime.ctx.waitUntil`.

## Session replay and web vitals

```js
// astro.config.mjs
import { defineConfig } from 'astro/config';
import tasalio from '@tasalio/astro';
export default defineConfig({ integrations: [tasalio({ replay: { sampleRate: 0.1 }, webVitals: true })] });
```

`replay` is `true` or the options of `replay()`: `sampleRate`, `onErrorSampleRate`, `minimumDurationMs`, `maskAllText`, `blockSelector` and `maskSelector`, as in [`@tasalio/browser`](https://www.npmjs.com/package/@tasalio/browser). The code of each is loaded only when its option is set, and the recorder only when a session is recorded. Web vitals are LCP, INP, CLS, FCP and TTFB.

Supported: Astro 5 and later, Node `^22.22.0 || >=24.13.0`. Before 1.0 a minor release may change the API; see the changelog.
