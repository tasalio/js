# @tasalio/nuxt

Tasalio for Nuxt 3 and 4, and for plain Nitro apps. MIT.

```sh
npm i @tasalio/nuxt
```

```ts
// nuxt.config.ts
export default defineNuxtConfig({ modules: ['@tasalio/nuxt'] });
```

Set `NUXT_PUBLIC_TASALIO_KEY` (the public key, for the browser) and `TASALIO_KEY` (the secret key, for the server). Any browser option goes in `runtimeConfig.public.tasalio`.

The browser gets page views with `$route` templates (`/users/:id`), component errors, events and trace headers to your own server routes. The server gets a scope and a SERVER span per request named by its route, 5xx errors, and the browser's trace, device and session, so a server error, log or span joins the page that caused it.

```ts
// in components
import { track, identify, reset } from '@tasalio/nuxt/client';
// in server routes
import { logger, startSpan, captureException } from '@tasalio/nuxt/server';
```

A plain Nitro app adds the same plugin with one file, `plugins/tasalio.ts`:

```ts
export { default } from '@tasalio/nuxt/server';
```

On Vercel, Netlify, Cloudflare and other serverless or edge presets, records are flushed through the platform's `waitUntil` before the function freezes; on a long-running Node server they are sent in the background.

## Session replay and web vitals

```ts
// nuxt.config.ts
export default defineNuxtConfig({
  modules: ['@tasalio/nuxt'],
  runtimeConfig: { public: { tasalio: { replay: { sampleRate: 0.1 }, webVitals: true } } },
});
```

`replay` is `true` or the options of `replay()`: `sampleRate`, `onErrorSampleRate`, `minimumDurationMs`, `maskAllText`, `blockSelector` and `maskSelector`, as in [`@tasalio/browser`](https://www.npmjs.com/package/@tasalio/browser). The code of each is loaded only when its option is set, and the recorder only when a session is recorded. Web vitals are LCP, INP, CLS, FCP and TTFB.

Supported: Nuxt 3.7 and 4, plain Nitro apps, Node `^22.22.0 || >=24.13.0`. Before 1.0 a minor release may change the API; see the changelog.
