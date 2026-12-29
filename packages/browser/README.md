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
| `@tasalio/browser/console-logs` | `init({ integrations: [consoleLogs()] })`: console lines become logs of the session once the project turns on Keep browser console lines; at most 1,000 a page view, redacted as breadcrumbs are |

`replay()`, `webVitals()` and `consoleLogs()` go in `init`'s `integrations`, or into a client that is already running with `addIntegration(webVitals())`.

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
| `addIntegration(integration)` | Adds `replay()`, `webVitals()` or `consoleLogs()` after `init` |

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
| `botUserAgents` | `[]` | More user-agent substrings that count as a crawler |
| `pageUrl` | | `(url) => url`: rewrites the page URL every record carries, after the SDK reduced it (query and fragment gone, token-like path segments as `*`) |
| `sendDefaultPii` | `false` | For servers; the browser sends no cookies, bodies or headers either way |
| `redactedKeys` | | Words or patterns added to the built-in list of keys whose values become `[Filtered]` |
| `redactValues` | | Literal values, of 8 bytes or more, that become `[Filtered]` wherever they appear. Credentials, card numbers and IBANs in any string are filtered without it, after the `before*` hooks and before a string is cut |
| `ignoreErrors` | | Strings or patterns matched against type and message |
| `beforeSend`, `beforeTrack`, `beforeBreadcrumb` | | Change a record, or return `null` to drop it |
| `tracePropagationTargets` | your own origin | Where `traceparent` and `baggage` go |
| `integrations`, `defaultIntegrations` | | Add integrations; `false` drops the defaults |
| `flushAt`, `flushIntervalMs` | `20`, `5000` | When a send starts |
| `maxQueueSize`, `maxQueueBytes` | `1000`, 1 MiB | Records and bytes held, kept across reloads; the oldest events go first, errors last |
| `maxBatchSize` | `100` | Records in one request; halved after a timeout, back after an accepted one |
| `maxErrorsPerMinute` | `100` | Occurrences of one error shape sent a minute; the rest are counted |
| `requestTimeoutMs`, `shutdownTimeoutMs` | `10000`, `2000` | |
| `logger`, `transport` | the console, `fetch` | A `transport` takes every request, page exit included; without one, what replay sends on page exit may go by `sendBeacon` |

Replay (`replay({...})`): `sampleRate`, `onErrorSampleRate` (default 1: the last minute before an error), `minimumDurationMs` (5000), `maskAllText`, `blockSelector` (with `.tsl-block`), `maskSelector` (with `.tsl-mask`). A page view whose project settings (`/v1/config`) could not be read is not recorded. Every input value is masked, always. Where text is masked, so are the words in its attributes (`aria-label`, `aria-description`, `title`, `alt`, `placeholder`, `value`, `data-*`), and a link (`href`, `src`, `srcset`, `action`) keeps only its origin. Inside an element with the class `tsl-unmask` text and attributes are recorded as they are, even with `maskAllText`: `maskAllText: true` with `tsl-unmask` on public pages records their words and masks the rest. A selector the browser cannot parse turns replay off with a warning, so masking never silently loses a rule.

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

| | Measured | Budget |
| --- | --- | --- |
| `init`, at 4x CPU throttling, the median of five fresh pages | 8 to 10 ms | 10 ms |
| `track()`, at 4x CPU throttling | 0.01 ms median, 0.45 to 0.6 ms at p95, 50 to 90 µs mean | 0.2 ms median, 0.6 ms at p95 |
| `captureException()`, at 4x CPU throttling | 165 to 230 µs | |
| Added to an interaction by the default integrations (click, key, input, scroll), at 4x | 0.2 to 0.4 ms at p95 | 2 ms |
| `console.log` with a 2,000-item object, breadcrumbs on | +40 µs a call at 4x (the object is read 3 levels deep and 200 characters a string) | |
| Queue at 1,000 records of 1 KiB | 1.0 MB | 2 MiB |
| Requests for 1,000 events | 10 | |
| `init` with errors, in an app, gzipped | 23.1 KiB | 24 KiB |
| Script tag, gzipped | 24.7 KiB | 26 KiB |

Replay is 26.6 KiB more, loaded only when a session is recorded, and web vitals 1.8 KiB. The budgets are the SDK specification's. Start-up is one cookie read, the first use of `localStorage` and `sessionStorage`, the first random bytes and the listeners, each run once and cold; a `track()` is under 0.1 ms at the median, and its p95 is the first calls and the garbage collector. A capture call reads no cookie and no storage: identity is kept in memory and read again when another tab changes it or the page is shown. On every pull request CI runs the same script on the base branch and on the change: a bundle that grows by more than 500 B fails unless the pull request carries the `bundle-growth` label, a counter fails at 10% over the base or past its budget, a timing at twice the base. Input handlers read the time and the target only: a click's selector and text, and the scroll depth, are read after the next paint. Every batch also tells Tasalio what the SDK cost that page (`client_report.overhead`: start-up time, the queue's high-water mark, requests and bytes).

## Support

- Browsers with ES2020: Chrome and Edge 80, Firefox 78, Safari 14, and newer. CI parses every build as ES2020 and runs the tests in Chromium, Firefox and WebKit. Replay also needs `CompressionStream` (Chrome 80, Firefox 113, Safari 16.4); without it, replay stays off and the rest works.
- React 18 and 19, Vue 3.3+, Angular 18+.
- Before 1.0 a minor release may change the public API, and the changelog lists each change. From 1.0, semver: a breaking change only in a major release.

