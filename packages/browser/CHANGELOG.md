# @tasalio/browser

## 0.4.1

### Patch Changes

- dc7c2dc: With `register()`, errors, events and logs carry OpenTelemetry's trace and span ids, and OpenTelemetry alone makes the SERVER and CLIENT spans. Session replay parks what is still compressing at page hide and sends it on the next page. Compression counts against the request deadline. Callback-style Lambda handlers are wrapped. `data-tasalio-404` is read after the page paints.

## 0.4.0

### Minor Changes

- 4fe4fca: Spec 1.6.0: events carry the trace; propagation keeps the app's traceparent and merges baggage; the page span is the parent; server-rendered meta tags and `traceMeta()`; a new trace with each session; HTTPS and http2 server scopes; the review fixes.

## 0.3.1

No changes in this release.

## 0.3.0

### Minor Changes

- 0ffd265: Spec 1.5.0. Credentials, card numbers and IBANs in any string become `[Filtered]`, after the `before*` hooks and before a string is cut; `redactValues` adds literals and `redactedKeys` takes patterns. Page URLs lose token-like path segments, and `pageUrl` rewrites what is sent. The key travels as `?_k=` so a request needs no preflight. Requests carry at most `maxBatchSize` (100) records and `sent_at`; the queue is capped by `maxQueueBytes` (1 MiB) and saved in segments, so a save writes only what is new. A 408, or a 503 without `Retry-After`, is retried after at least 10 seconds, which an explicit `flush()` lifts; `Retry-After` is clamped, a redirect or an HTML answer (a captive portal) keeps the queue, and page exit sends within 48 KiB, errors first. `track` takes `eventId`. One error shape sends at most `maxErrorsPerMinute` (100) a minute. A dead click now waits 2.5 seconds and is none for a modifier click, a link that leaves or a form submit; a rage click skips keyboard clicks, steppers and selected text; click text is masked like replay. Click records and scroll depth are read after the paint. Web vitals carry the first page view's URL and drop broken values. Replay stands down when another recorder is already running. `botUserAgents` adds crawlers. Each batch reports what the SDK cost the page. A capture call reads no cookie and no storage: identity is kept in memory and read again when another tab changes it or the page is shown. The `tsl_probe` cookie is written only to find the domain for `crossSubdomainCookie`.

### Patch Changes

- 20f5794: Replay counts a click or key press made before the recorder loaded, on this page or on an earlier page of the session that was left before it loaded. Someone who clicked early and then only read lost the whole recording: no first segment was ever sent.

## 0.2.2

### Patch Changes

- cd46c69: A request that already carries the app's own `traceparent` keeps it: the SDK adds only its `baggage`. Before, fetch replaced the app's `traceparent` with the SDK's, and XMLHttpRequest merged the two into one invalid header.
- 7e7880a: The page context an event carries (`$current_url`, `$referrer`, UTM parameters and the rest) is cut to 255 UTF-8 bytes, never inside a character or a `%XX` escape. Before, a page address over 255 bytes made ingest refuse the whole event.
- 02daa72: A stack frame counts as app code only under `http`, `https`, `file`, `blob`, `app`, `capacitor`, `ionic`, `webpack`, `webpack-internal`, `ng` or no scheme at all. Before, frames from `webkit-masked-url://`, in-app browsers (`iabjs://`), other browsers' extensions and `resource://` counted as app code and led the issue's grouping.
- 4a42d3c: Properties, context and attributes are copied from stored values only: a getter becomes `[Getter]` and a proxy's `get` trap never runs. Before, normalising a value ran the app's getters and proxy traps, with whatever side effects they had.
- c0af1cd: `optOut()`, here or in another tab, drops every queued record that carries a user, device or session id, a pending retry included, and counts them in the client report with the reason `consent`. Before, it deleted only the stored queue, and the records in memory were still sent with the old ids.
- ab2ef0c: The unsent queue a page persists is keyed by project key and host (`tsl_q_<project>_<tab>`), and a page adopts only its own project's. Before, a page adopted every `tsl_q_*` slot on the origin and sent another project's records under its own key.
- a8bdf85: The client rate limit refills on a monotonic clock, and a clock that goes back never blocks it. Before, a device clock moved back stopped events and errors for as long as it had moved.
- 474b1fd: Traits (`identify`, `setTraits`) and the tags passed to one `captureException` go through the same `redactedKeys` list as properties, context, breadcrumbs, attributes and registered properties: a matching key's value becomes `[Filtered]`. Before, both were sent as given.
- 5819f5d: While replay records, what the page's own calls to `insertRule`, `deleteRule`, `replaceSync`, `setProperty` and the other stylesheet methods the recorder watches throw reaches the page as it would without replay. Before, every error but a `DOMException` was swallowed, so a call that should have thrown a `TypeError` returned nothing.
- 45f1394: Replay goes on across a session rotation and `reset()`: the last segment goes under the ids it was recorded with, then the new session records under a new `replay_id` from a full snapshot when it is sampled or buffered. Before, recording stopped for the rest of the page. Segments that fail while the browser is offline wait for it to come back online, within the 20 MiB unsent cap, instead of being dropped after three tries.
- d04f17a: A `408 Request Timeout` from ingest or a proxy is retried like a `503`. Before, the batch was dropped as refused.

## 0.2.1

### Patch Changes

- d60c7de: Replay records a session that was only buffering once a later page samples it, keeping the buffered minute. Before, a session that started on an unsampled page, or before the project's sample rate went up, never recorded for the rest of the session.

## 0.2.0

### Minor Changes

- 9d29b77: Breaking: the key is sent as `Authorization: Bearer <key>` instead of `X-Tasalio-Key`.
  
  Behaviour (spec 1.4.0):
  
  - Browser requests pay one preflight that ingest lets the browser cache, and a gzipped body says so with `Content-Encoding: gzip`. On page exit the browser sends by `sendBeacon` with the publishable key as `?_k=`, the only place the key still rides in a query; a custom `transport` takes those sends too. The OpenTelemetry exporters `@tasalio/node/otel` and `@tasalio/nextjs` configure carry `Authorization` as well.
  - A request's `url.path`, its span name and the error's request path carry the route template, or the path with ids, emails and tokens as `*` when no route is known. Outgoing span URLs and fetch breadcrumb URLs lose their userinfo, query and fragment and have their path reduced the same way; navigation breadcrumbs reduce their paths. Request headers are still never sent.

## 0.1.1

### Patch Changes

- 2b8fa68: Replay masks the words in attributes wherever it masks text (`aria-label`, `aria-description`, `title`, `alt`, `placeholder`, `value`, `data-*`), and a link inside masked text keeps only its origin. `tsl-unmask` is documented, and `getUserId()` reads the identified user. Console capture on Node prints like `console`: placeholders, objects scrubbed and bounded like any record, an Error with its stack.

## 0.1.0

### Minor Changes

- 44eda32: First release of the Tasalio JavaScript SDKs: browser (React, Vue, Angular, replay, web vitals, script tag), Node (Express, Fastify, Hono, Nest, edge runtimes, OpenTelemetry), Next.js, TanStack Start, React Router, Nuxt and Nitro, SvelteKit, Astro, and React Native with Expo.
