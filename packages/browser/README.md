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
| `@tasalio/browser/web-vitals` | `init({ integrations: [webVitals()] })`: LCP, INP (with the blocking script), CLS, FCP, TTFB |

`replay()` and `webVitals()` go in `init`'s `integrations`, or into a client that is already running with `addIntegration(webVitals())`.

Typed events: `declare module '@tasalio/browser' { interface TasalioEvents { signed_up: { plan: string } } }`.

## API

| | |
| --- | --- |
| `track(name, props)`, `page()` | An event; a page view by hand (single-page routers are followed already) |
| `identify(userId, traits)`, `setTraits`, `unsetTraits` | Who is using the app; earlier anonymous events join them |
| `reset()` | On logout: a new device and session, no user, no registered properties, in every tab |
| `register(props)`, `registerOnce`, `unregister` | Properties on every later event, kept across reloads and shared by tabs |
| `captureException(error)`, `captureMessage(text, level)` | Errors and messages by hand |
| `setUser`, `setTag(s)`, `setContext`, `addBreadcrumb`, `withScope(fn)` | Context for the errors that follow |
| `optIn()`, `optOut()` | Consent (below) |
| `flush()`, `close(timeoutMs)` | Send what is queued now; stop. Page exit sends by itself |
| `getUserId()` | The identified user: `undefined` before `identify()`, after `reset()` and while consent is withheld |
| `getDeviceId()`, `getSessionId()`, `getReplayId()` | To join your own data |
| `addIntegration(integration)` | Adds `replay()` or `webVitals()` after `init` |

## Options

Unknown options and wrong types are logged and ignored; nothing throws.

| Option | Default | |
| --- | --- | --- |
| `key` | | The project's public key `tsl_pk_…` |
| `host` | `https://in.tasalio.com` | Ingest, or a first-party proxy path such as `/t` |
| `enabled` | `true` | `false` makes the SDK inert |
| `debug` | `false` | Logs every drop, hold, retry and response to the console |
| `release`, `environment` | none, `production` | Match source maps by release |
| `errors`, `events` | `true` | Turn either kind off |
| `errorSampleRate`, `eventSampleRate`, `tracesSampleRate` | `1` | Errors per occurrence, events per person |
| `consent` | `granted` | `pending` sends without identity until `optIn()` |
| `cookielessMode` | `on_reject` | `always` stores nothing; `never` sends no events until consent is granted (errors go unless it is denied) |
| `respectDoNotTrack` | `false` | Global Privacy Control and Do Not Track count as a refusal |
| `persistence` | `localStorage+cookie` | Or `cookie`, `localStorage`, `memory` |
| `crossSubdomainCookie` | `false` | One identity across `app.` and `www.` |
| `sessionTimeoutMs`, `sessionMaxMs` | 30 min, 24 h | |
| `autocapture` | `false` | `$autocapture` for clicks on links, buttons and form controls |
| `filterBots` | `true` | Drop events from crawlers and automated browsers (errors stay) |
| `sendDefaultPii` | `false` | For servers; the browser sends no cookies, bodies or headers either way |
| `redactedKeys` | | Added to the built-in list of keys whose values become `[Filtered]` |
| `ignoreErrors` | | Strings or patterns matched against type and message |
| `beforeSend`, `beforeTrack`, `beforeBreadcrumb` | | Change a record, or return `null` to drop it |
| `tracePropagationTargets` | your own origin | Where `traceparent` and `baggage` go |
| `integrations`, `defaultIntegrations` | | Add integrations; `false` drops the defaults |
| `flushAt`, `flushIntervalMs` | `20`, `5000` | When a send starts |
| `maxQueueSize`, `requestTimeoutMs`, `shutdownTimeoutMs` | `1000`, `10000`, `2000` | |
| `logger`, `transport` | the console, `fetch` | A `transport` takes every request, page exit included, which otherwise goes by `sendBeacon` |

Replay (`replay({...})`): `sampleRate`, `onErrorSampleRate` (default 1: the last minute before an error), `minimumDurationMs` (5000), `maskAllText`, `blockSelector` (with `.tsl-block`), `maskSelector` (with `.tsl-mask`). Every input value is masked, always. Where text is masked, so are the words in its attributes (`aria-label`, `aria-description`, `title`, `alt`, `placeholder`, `value`, `data-*`), and a link (`href`, `src`, `srcset`, `action`) keeps only its origin. Inside an element with the class `tsl-unmask` text and attributes are recorded as they are, even with `maskAllText`: `maskAllText: true` with `tsl-unmask` on public pages records their words and masks the rest. A selector the browser cannot parse turns replay off with a warning, so masking never silently loses a rule.

A page never notices a failing ingest: down, slow, 500, 429, 413, reset or garbage, calls return at once and nothing throws. Each client also stops at 10 events and 10 errors a second after a burst of 100, so a render loop cannot flood a project; `debug: true` says when it happens.

## For coding agents (AGENTS.md)

```md
Tasalio is installed with @tasalio/browser. Call init({ key: import.meta.env.VITE_TASALIO_KEY }) once at startup,
before rendering. Use track(name, props) for product events and identify(userId, traits) after login; reset() on logout.
With React 19 pass reactErrorHandler() to createRoot's onUncaughtError and onCaughtError.
```

## Consent and storage

`init({ consent: 'pending' })` sends events without identity until `optIn()`; `optOut()` erases it. The SDK stores `tsl_did` and `tsl_ses` (cookies, read by your server), `tsl_uid`, `tsl_props` and `tsl_q_<project>_<tab>` (localStorage), `tsl_tab` (sessionStorage), and the decision itself as `tsl_consent`, the one key written while consent is withheld. With `cookielessMode: 'always'` nothing is stored. Call `reset()` on logout.

## Script tag

Each release is served at `https://in.tasalio.com/sdk/<version>/tasalio.min.js` and never changes there. Its `integrity` hashes are in `sri.json` beside it, the same file the package ships as `@tasalio/browser/sri.json` (`{ "tasalio.min.js": "sha384-…" }`). The tag with the current version and its hash is at [tasalio.com/docs/install/script](https://tasalio.com/docs/install/script):

```html
<script src="https://in.tasalio.com/sdk/<version>/tasalio.min.js" data-key="tsl_pk_..." data-replay
  integrity="<hash from sri.json>" crossorigin="anonymous" async></script>
```

Every `data-*` attribute is an `init` option (`data-flush-interval-ms="1000"`); `data-replay` adds replay.

To call the SDK before it has loaded, use the stub, with the same version and hash: it queues calls in `Tasalio.q`, loads the script with its `integrity`, and the queued calls run in order once it arrives.

```html
<script>
!function(w,d,s){w.Tasalio=w.Tasalio||{q:[]};["init","track","identify","page","setUser","reset","captureException","captureMessage","optIn","optOut"].forEach(function(m){Tasalio[m]=Tasalio[m]||function(){Tasalio.q.length<500&&Tasalio.q.push([m].concat([].slice.call(arguments)))}});s=d.createElement("script");s.async=!0;s.crossOrigin="anonymous";s.integrity="<hash from sri.json>";s.src="https://in.tasalio.com/sdk/<version>/tasalio.min.js";d.head.appendChild(s)}(window,document);
Tasalio.init({ key: "tsl_pk_..." });
</script>
```

## Content Security Policy

The npm package needs one directive (no `worker-src`, no `unsafe-eval`, no inline styles):

```
connect-src 'self' https://in.tasalio.com
```

With a proxy (below) it is just `'self'`. The script tag also needs `script-src https://in.tasalio.com`; with a nonce policy, put the nonce on the tag (and on the stub's inline script) and the replay recorder it loads carries the same nonce.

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

## Overhead

`node scripts/bench-browser.mjs` in the repository, headless Chromium on an Apple M-series laptop, the script-tag build:

| | |
| --- | --- |
| `track()` | 34 µs a call |
| `captureException()` | 24 µs a call |
| `console.log` with a 2,000-item object, breadcrumbs on | +213 µs a call (the object is read 3 levels deep and 200 characters a string) |
| Send path | 10 µs of CPU a record (serialise, gzip, send) |
| Queue at its cap | about 1 MB for 1,000 records of 1 KB |

The bundle sizes are checked in CI: 18 KB gzipped for `init` with errors, 19 KB for the script tag, 25 KB more for replay, loaded only when a session is recorded.

## Support

- Browsers with ES2020: Chrome and Edge 80, Firefox 78, Safari 14, and newer. CI parses every build as ES2020 and runs the tests in Chromium, Firefox and WebKit. Replay also needs `CompressionStream` (Chrome 80, Firefox 113, Safari 16.4); without it, replay stays off and the rest works.
- React 18 and 19, Vue 3.3+, Angular 18+.
- Before 1.0 a minor release may change the public API, and the changelog lists each change. From 1.0, semver: a breaking change only in a major release.

