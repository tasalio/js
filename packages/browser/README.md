# @tasalio/browser

Errors, product analytics, web analytics, replay and web vitals for the browser. MIT.

```sh
npm i @tasalio/browser
```

```ts
import { init, track, identify } from '@tasalio/browser';

init({ key: 'tsl_pk_...' }); // the project's public key; a secret tsl_sk_ key is refused here
track('signed_up', { plan: 'pro' });
identify('user-42', { email: 'a@b.co' });
```

`init` turns on page views (with `$route`, scroll depth and engagement), uncaught errors and rejections, breadcrumbs, trace headers to your own origin, and click events (`data-tasalio-event`, `$download`, `$outbound_click`, `$rageclick`, `$deadclick`). `createClient()` starts with none of them, for the smallest bundle.

| Import | What |
| --- | --- |
| `@tasalio/browser/react` | `ErrorBoundary`, `reactErrorHandler()` for `createRoot`, `TasalioProvider`, `useTasalio`, `reactRouter(router)`, `tanstackRouter(router)` |
| `@tasalio/browser/vue` | `app.use(tasalio, { router })`: component errors and route page views |
| `@tasalio/browser/angular` | `bootstrapApplication(App, { providers: [provideTasalio({ key }), provideRouter(routes)] })`: starts Tasalio, reports what reaches Angular's `ErrorHandler`, and sends page views by route template (`/users/:id`). Angular 18+ |
| `@tasalio/browser/replay` | `init({ integrations: [replay({ sampleRate: 0.1, onErrorSampleRate: 1 })] })`; the recorder loads on demand |
| `@tasalio/browser/web-vitals` | `webVitals()`: LCP, INP (with the blocking script), CLS, FCP, TTFB |

Typed events: `declare module '@tasalio/browser' { interface TasalioEvents { signed_up: { plan: string } } }`.

## For coding agents (AGENTS.md)

```md
Tasalio is installed with @tasalio/browser. Call init({ key: import.meta.env.VITE_TASALIO_KEY }) once at startup,
before rendering. Use track(name, props) for product events and identify(userId, traits) after login; reset() on logout.
With React 19 pass reactErrorHandler() to createRoot's onUncaughtError and onCaughtError.
```

## Consent and storage

`init({ consent: 'pending' })` sends events without identity until `optIn()`; `optOut()` erases it. The SDK stores `tsl_did` and `tsl_ses` (cookies, read by your server), `tsl_uid`, `tsl_props` and `tsl_q_<tab>` (localStorage), `tsl_tab` (sessionStorage), and the decision itself as `tsl_consent`, the one key written while consent is withheld. With `cookielessMode: 'always'` nothing is stored. Call `reset()` on logout.

## Script tag

```html
<script src="https://in.tasalio.com/sdk/0.1.0/tasalio.min.js" data-key="tsl_pk_..." data-replay
  integrity="sha384-..." crossorigin="anonymous" async></script>
```

Every `data-*` attribute is an `init` option (`data-flush-interval-ms="1000"`). Each version's `integrity` hashes ship in the package as `@tasalio/browser/sri.json` (`{ "tasalio.min.js": "sha384-…" }`), and the install guide prints them; `openssl dgst -sha384 -binary tasalio.min.js | openssl base64 -A` gives the same value.

To call the SDK before it has loaded, use the stub: it queues calls in `Tasalio.q`, loads the script with its `integrity`, and the queued calls run in order once it arrives.

```html
<script>
!function(w,d,s){w.Tasalio=w.Tasalio||{q:[]};["init","track","identify","page","setUser","reset","captureException","captureMessage","optIn","optOut"].forEach(function(m){Tasalio[m]=Tasalio[m]||function(){Tasalio.q.push([m].concat([].slice.call(arguments)))}});s=d.createElement("script");s.async=!0;s.crossOrigin="anonymous";s.integrity="sha384-...";s.src="https://in.tasalio.com/sdk/0.1.0/tasalio.min.js";d.head.appendChild(s)}(window,document);
Tasalio.init({ key: "tsl_pk_..." });
</script>
```

## Content Security Policy

One directive, nothing else (no `worker-src`, no `script-src` for the npm package):

```
connect-src 'self' https://in.tasalio.com
```

With a proxy (below) it is just `'self'`.

## First-party proxy

Serve ingest from your own domain so ad blockers leave it alone, then `init({ key, host: '/t' })`.

- Next.js: `withTasalio(config, { tunnelRoute: '/t' })` from `@tasalio/nextjs`.
- Vercel (`vercel.json`): `{ "rewrites": [{ "source": "/t/:path*", "destination": "https://in.tasalio.com/:path*" }] }`
- Cloudflare Workers:
  ```js
  export default { fetch: (req) => { const u = new URL(req.url); return u.pathname.startsWith('/t/') ? fetch('https://in.tasalio.com' + u.pathname.slice(2) + u.search, req) : fetch(req); } };
  ```
- nginx:
  ```nginx
  location /t/ { proxy_pass https://in.tasalio.com/; proxy_set_header Host in.tasalio.com; proxy_ssl_server_name on; }
  ```
