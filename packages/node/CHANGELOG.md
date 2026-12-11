# @tasalio/node

## 0.4.1

No changes in this release.

## 0.4.0

No changes in this release.

## 0.3.1

### Patch Changes

- 62b853a: Spans exported through `@tasalio/node/otel`, `@tasalio/nextjs/otel` or `redactExporter`, and the SDK's own spans after `beforeSendSpan`, send `url.full` and `http.url` reduced as URLs and `url.path` and `http.target` reduced as paths: token-like segments become `*` and the query goes. `url.query` passes the value patterns, so credentials, card numbers and IBANs become `[Filtered]`.

## 0.3.0

### Minor Changes

- 0ffd265: Spec 1.5.0. Heartbeats by handle: `checkIn(handle, …)` and `withHeartbeat(handle, fn, { monitor })` post to `/v1/check-ins` with the secret key and create or update the heartbeat from `monitor`; `startHeartbeat` checks in on a timer. Check-ins go in order, three tries each, stop after a 404, hold at most 100, and are off in development and test environments unless `heartbeats: true`. `instrumentCron` now checks in only the jobs given a handle (`heartbeats: 'all'` or `TASALIO_HEARTBEATS=all` for every named job) and sends each job's schedule; `instrumentCronJob` and `instrumentNodeSchedule` do the same for the `cron` package and node-schedule. `pinoStream()` and `winstonTransport()` send those loggers' lines as logs, with `logLevel` and `maxLogsPerSecond`. On `SIGTERM` and `SIGINT` the queue is flushed and the signal then ends the process as it would have; `handleSignals: false` turns that and the exit flush off. Credentials, card numbers and IBANs in any string become `[Filtered]`, with `redactValues` for literals and `redactEnvValues` (on) for the values of secret environment variables, never `PWD` or `OLDPWD`. Requests record seven safe headers plus `requestHeaders`; crawlers get no span. The queue holds 10,000 records and 16 MiB (`maxQueueBytes`), logs and spans in queues of their own. A request has one deadline in all, a kept-alive connection closed under it is retried at once, and every request carries `sent_at`. A 408, or a 503 without `Retry-After`, is retried after at least 10 seconds, which an explicit `flush()` lifts; a redirect stops sending whatever its body. The release is also read from `KAMAL_VERSION`, after `SOURCE_VERSION`. `contextLines` is now `sourceContextLines`; the old name still works. `captureConsole` takes a list of methods, and `serverName` sets `host.name`. Batches are gzipped at level 3, which halves what compressing costs.

## 0.2.2

### Patch Changes

- 6656c06: With `captureConsole`, the app's own `console` method runs first and capture never throws into it. Before, a value whose `inspect.custom` threw made `console.log` throw before printing, and capture stopped for the rest of the process.
- 65d508d: Source context lines on an error are cut to 256 UTF-8 bytes on a character boundary. Before, a cut through an emoji left half of it, and ingest refused the error.
- 4164a9e: The edge build (`@tasalio/node/edge`, and `@tasalio/node` on Workers) does no I/O and starts no timer in `init()`: it reads `/v1/config` inside the first request `withTasalio` handles, through `waitUntil` where there is one. Before, `init()` at a Worker's global scope fetched and set a timer there, which Workers refuse.
- 1a34900: `checkIn(token, exitCode)` sends a failure for an exit code that is not an integer from 0 to 255: `-1`, `NaN`, `256`, `1.5`, or `null` from a process killed by a signal. Before, those were clamped to `0` and counted as a success.
- 199828d: `withHeartbeat` no longer waits on its pings: `start` and `ok` or `fail` are queued and sent in order, once each, and `flush()` and `close()` cover them. Before, a slow ingest added up to `requestTimeoutMs` at each end of every job.
- 02daa72: A stack frame counts as app code only under `http`, `https`, `file`, `blob`, `app`, `capacitor`, `ionic`, `webpack`, `webpack-internal`, `ng` or no scheme at all. Before, frames from `webkit-masked-url://`, in-app browsers (`iabjs://`), other browsers' extensions and `resource://` counted as app code and led the issue's grouping.
- 402cea7: A log body, stack or attribute cut at its limit is cut by UTF-8 bytes on a character boundary. Before, a cut through an emoji left half of it, and ingest refused the whole batch of logs.
- 7d580c8: Logs and spans fill their own queue, up to `maxQueueSize` and the byte cap, and push out only older logs and spans. Before, a logging loop pushed queued events and identifies out first.
- 4a42d3c: Properties, context and attributes are copied from stored values only: a getter becomes `[Getter]` and a proxy's `get` trap never runs. Before, normalising a value ran the app's getters and proxy traps, with whatever side effects they had.
- 0d7b74e: Spans and logs sent through the OpenTelemetry exporters that `@tasalio/node/otel` and `@tasalio/nextjs/otel` set up go through `redactedKeys` like every other surface, keeping a record's own `user.id`, `session.id` and `device.id`. `ServerClient.redactExporter(exporter)` does the same for an exporter you configure yourself. Before, their attributes were sent as given.
- 474b1fd: Traits (`identify`, `setTraits`) and the tags passed to one `captureException` go through the same `redactedKeys` list as properties, context, breadcrumbs, attributes and registered properties: a matching key's value becomes `[Filtered]`. Before, both were sent as given.
- d04f17a: A `408 Request Timeout` from ingest or a proxy is retried like a `503`. Before, the batch was dropped as refused.
- ab49c29: A span's or log's own `user.id`, `session.id` and `device.id` are kept as they are while every other attribute goes through `redactedKeys`, so a `session.id` set as an attribute is never `[Filtered]` and the record stays linked to its session.

## 0.2.1

No changes in this release.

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
