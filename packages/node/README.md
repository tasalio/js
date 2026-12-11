# @tasalio/node

Errors, events, logs, traces and heartbeats for Node, Bun, Deno and edge runtimes (Cloudflare Workers, Vercel Edge, Supabase Edge Functions). MIT.

```sh
npm i @tasalio/node
```

Set `TASALIO_KEY` to the project's secret key (`tsl_sk_…`; it also sends logs and traces), then start Tasalio first thing in the server entry:

```ts
import { init, track, logger, captureException } from '@tasalio/node';

init({ service: 'api' });
```

## One file per framework

| Framework | Setup |
| --- | --- |
| Node `http`, Koa and anything on it | `init()` is all: every request gets a scope and a span |
| Express | `init()`, then `setupExpressErrorHandler(app)` from `@tasalio/node/express` after your routes |
| Fastify | `init()`, then `app.register(tasalioFastify)` from `@tasalio/node/fastify` |
| NestJS | `init()` in `main.ts`, then `app.useGlobalFilters(new TasalioExceptionFilter())` from `@tasalio/node/nest` |
| Hono | `app.use(tasalio())` from `@tasalio/node/hono`, on Node (after `init()`), Bun, Deno and Workers |
| Bun | `Bun.serve({ fetch: withTasalio(handler) })` |
| Deno, Supabase Edge Functions | `Deno.serve(withTasalio(handler))` |
| Cloudflare Workers | `export default { fetch: withTasalio(handler) }`; the key comes from the `TASALIO_KEY` binding |
| Vercel and Netlify functions | `init()`; each response hands its flush to `waitUntil` |
| AWS Lambda | `export const handler = wrapHandler(async (event, context) => …)` |
| OpenTelemetry | `await register()` from `@tasalio/node/otel` starts the OpenTelemetry Node SDK with its default instrumentations, exporting to Tasalio. It loads `@opentelemetry/sdk-node`, `sdk-trace`, `sdk-logs`, `exporter-trace-otlp-http`, `exporter-logs-otlp-http` and `auto-instrumentations-node`, which the app installs |

Next.js, Nuxt, SvelteKit, Astro, React Router and TanStack Start have their own packages: `@tasalio/nextjs`, `@tasalio/nuxt`, and so on.

`withTasalio(handler)` and `withTasalio(options, handler)` work the same everywhere. `options` may be a function of the handler's `env` (`(env) => ({ key: env.TASALIO_KEY })`). Each request runs in its own scope with a SERVER span (ended when a streamed body finishes), a thrown error is reported and thrown on, and what was queued is sent through the platform's `waitUntil` when there is one.

On Workers, Vercel Edge and other edge runtimes, bundlers pick the edge build of `@tasalio/node` by its `workerd`, `worker` and `edge-light` export conditions; `@tasalio/node/edge` names it directly.

## What it does by default

- **http**: every incoming request gets its own scope (user, tags, breadcrumbs) and a SERVER span named by its route, and continues the browser's `traceparent`, device and session (`baggage` or the `tsl_did`/`tsl_ses` cookies). Outgoing `fetch`, `http` and `https` requests get a CLIENT span, seen through Node's diagnostics channels, so a `fetch` saved before `init` is seen too. Hosts in `tracePropagationTargets` also get `traceparent` and `baggage`.
- **process**: uncaught exceptions and unhandled rejections are reported and flushed, then the process lives or dies exactly as Node would have without Tasalio, in every `--unhandled-rejections` mode and with your own listeners. Not installed in worker threads, whose crash belongs to the parent's `'error'` event.
- **context lines**: five lines of source around in-app frames, from source files only.
- Known noise is dropped, errors seen twice are sent once, and a repeated error within 5 s is counted, not sent.

- **signals**: on `SIGTERM` or `SIGINT` the queue is flushed within `shutdownTimeoutMs` (200 ms on Vercel), then the signal does what it would have done: the process ends with the same exit code as without Tasalio. With a listener of your own, yours decides when the process ends. `handleSignals: false` leaves signals and the exit flush to you: call `close()`.
- A request from a crawler gets no SERVER span.

`captureConsole: true` adds `console.*` as logs, `captureConsole: ['error', 'warn']` only those methods. `defaultIntegrations: false` turns everything above off.

## Heartbeats

```ts
await withHeartbeat('nightly-sync', () => sync(), { monitor: { schedule: '0 3 * * *', timezone: 'Europe/Amsterdam', grace: 10 } });
```

A handle (`nightly-sync`) checks in with the secret key, and `monitor` creates the heartbeat or updates it: `name`, `schedule` (a cron expression) or `interval_seconds`, `timezone` and `grace` minutes. A 32-character token from Tasalio still works without a key. `withHeartbeat` sends `start`, then `ok` with the duration or `fail` with `Type: message` of what was thrown, which is also reported as an error tagged with the handle. `checkIn(handle, 'start' | 'ok' | 'fail' | exitCode, { monitor?, runId?, durationMs?, output? })` does one by hand. `startHeartbeat(handle, { intervalMs, monitor })` checks in on a timer (30 s at least) that never keeps the process alive; `.stop()` ends it.

Check-ins go in order, each tried three times; a handle Tasalio answers 404 for is not tried again, and at most 100 wait at once (the newest is dropped). In a `development`, `dev`, `local`, `test` or `testing` environment they are not sent unless `heartbeats: true`.

Scheduler hooks send the job's own schedule and timezone as the monitor. They check in only the jobs you give a handle, by the job's name:

```ts
instrumentCron(cron, { 'nightly sync': 'nightly-sync' }); // node-cron: cron.schedule(expr, fn, { name: 'nightly sync' })
instrumentCronJob(CronJob, { digest: 'weekly-digest' }); // cron: CronJob.from({ name: 'digest', cronTime, onTick })
instrumentNodeSchedule(schedule, { backup: 'backup' }); // node-schedule: schedule.scheduleJob('backup', rule, fn)
```

`heartbeats: 'all'` (`TASALIO_HEARTBEATS=all`) checks in every named job as well, under the handle made from its name (lower case, other characters as `-`); in a development or test environment it sends nothing, as `heartbeats` does. A job that runs more often than once a minute gets no heartbeat. A Vercel cron route is a handler like any other: `export const GET = () => withHeartbeat('nightly-sync', job, { monitor: { schedule: '0 3 * * *' } })`.

## Logs from pino and winston

```ts
const log = pino({ level: 'info' }, pinoStream()); // or one stream of pino.multistream
const log = winston.createLogger({ transports: [winstonTransport()] });
```

Both run in your process, so a line carries the trace of the request it was written in and `flush()` covers it. Bindings, the merged object and metadata become attributes, level names are kept as the logger wrote them, and an `err` or `error` at error level is reported as an error once. Neither package is a dependency. `logLevel` is the lowest level sent and `maxLogsPerSecond` the most records a second; what goes over is counted and reported, not queued.

## API

`track(name, props?, { userId?, deviceId?, timestamp? })`, `identify(userId, set?, setOnce?)`, `setTraits`, `unsetTraits`, `setUser(id | null)`, `setTag`, `setTags`, `setContext`, `register`, `registerOnce`, `unregister`, `addBreadcrumb`, `captureException(error, hint?)`, `captureMessage(message, level?)`, `logger.trace|debug|info|warn|error|fatal(message, attributes?)` (an `exception` attribute at error level is also reported as an error), `startSpan(name, fn, { kind?, attributes? })`, `withScope(fn)`, `enterScope(fn)` (a fresh scope for a job), `scopeFromRequest(req)`, `traceMeta()`, `checkIn(handle, 'start' | 'ok' | 'fail' | exitCode, options?)`, `withHeartbeat(handle, fn, { monitor? })`, `startHeartbeat(handle, { intervalMs, monitor? })`, `pinoStream()`, `winstonTransport()`, `instrumentCron(cron, { [jobName]: handle })` for node-cron jobs scheduled with that `name`, `flush(ms?)`, `close(ms?)`, `createClient(options)` for a second project.

**Server-rendered pages:** put `traceMeta()` in the page's `<head>`. It returns `<meta name="traceparent">` and `<meta name="baggage">` for the current request, HTML-escaped, so the browser SDK continues the request's trace, device and session. Outside a request it returns `''`.

**Logout:** `reset()` clears the scope's user, device, session and registered properties; tags and context stay.

**Serverless:** `wrapHandler`, `withTasalio` and the Vercel integration flush for you. Elsewhere call `await flushIfServerless()` at the end of the function: it sends within `shutdownTimeoutMs` through `waitUntil` (the handler's context, Vercel's or Netlify's request context, or Supabase's `EdgeRuntime`), waits on serverless platforms (`AWS_LAMBDA_FUNCTION_NAME`, `VERCEL`, `NETLIFY`, `K_SERVICE`, `FUNCTIONS_WORKER_RUNTIME`, `CF_PAGES`), and does nothing on a long-running server. `flush()` and `close()` resolve `true` when everything queued was accepted; an awaited one keeps the process alive until it settles.

**Consent:** a server SDK keeps no consent state. Don't call `track` for people who refused analytics; errors, logs and traces are the app's own operational data.

## Options

Every option also reads from the environment where shown. Unknown options and wrong types are logged and ignored.

| Option | Default | |
| --- | --- | --- |
| `key` | `TASALIO_KEY` | The secret key `tsl_sk_…` (a public key sends events and errors only) |
| `host` | `TASALIO_HOST`, `https://in.tasalio.com` | Ingest address |
| `enabled` | `TASALIO_ENABLED`, `true` | `false` makes the SDK inert |
| `debug` | `TASALIO_DEBUG`, `false` | Logs every drop, hold, retry and response |
| `release` | `TASALIO_RELEASE`, then the platform's commit | |
| `environment` | `TASALIO_ENVIRONMENT`, `VERCEL_ENV`, `production` | |
| `service` | `TASALIO_SERVICE` | `service.name` on logs and spans |
| `errors`, `events`, `logs`, `traces` | `true` | Turn a product off |
| `errorSampleRate`, `eventSampleRate` | `1` | |
| `tracesSampleRate` | `TASALIO_TRACES_SAMPLE_RATE`, `1` | Follows an incoming trace's decision |
| `tracePropagationTargets` | `[]` | Strings or patterns of hosts that receive `traceparent` and `baggage` |
| `ignoreErrors` | `[]` | Strings or patterns matched against an error's type and message |
| `redactedKeys` | `[]` | Words or patterns added to the built-in keys whose values become `[Filtered]` |
| `redactValues` | `[]` | Literal values, of 8 bytes or more, that become `[Filtered]` wherever they appear. Credentials, card numbers and IBANs in any string are filtered without it, after the `before*` hooks and before a string is cut |
| `redactEnvValues` | `true` | The values of environment variables with a sensitive name (`DATABASE_PASSWORD`, `STRIPE_SECRET_KEY`) are filtered the same way |
| `requestHeaders` | `[]` | Request headers recorded besides the safe seven (`host`, `user-agent`, `referer`, `accept`, `accept-language`, `content-type`, `content-length`). A credential header is `[Filtered]` whatever this says |
| `sendDefaultPii` | `false` | `true` records every request header (credentials still filtered) and the client's address |
| `serverName` | | `host.name` on logs and spans; not sent unless set |
| `logLevel` | `TASALIO_LOG_LEVEL`, `info` | The lowest level sent as a log; `off` sends none |
| `maxLogsPerSecond` | `TASALIO_MAX_LOGS_PER_SECOND`, `1000` | In bursts of ten times as many; logs over it are counted and reported, not queued. `0` turns it off |
| `heartbeats` | `TASALIO_HEARTBEATS`, `true`; `false` in a development or test environment | Whether check-ins are sent; `'all'` also checks in every named scheduled job |
| `handleSignals` | `TASALIO_HANDLE_SIGNALS`, `true` | Flush on `SIGTERM`, `SIGINT` and exit; `false` leaves them to you |
| `maxErrorsPerMinute` | `100` | Occurrences of one error shape sent a minute; the rest are counted |
| `beforeSend`, `beforeTrack`, `beforeSendLog`, `beforeSendSpan`, `beforeBreadcrumb` | | Return the record, a changed one, or `null` to drop it |
| `initialScope` | | `{ userId?, deviceId?, tags? }` every record starts with |
| `captureConsole` | `false` | `console.*` lines become logs: `true`, or the methods, `['error', 'warn']` |
| `processHandlers` | `true` | The process integration above |
| `sourceContextLines` | `5` | `0` turns source context off (`contextLines` is its old name) |
| `spool` | | A file path: records unsent at exit wait in `<spool>.<pid>` for the next start |
| `flushAt` | `100` | Records that trigger a send |
| `flushIntervalMs` | `5000` | |
| `maxQueueSize` | `10000` | Records held; logs and spans have a queue of the same size of their own. The oldest events go first, errors last |
| `maxQueueBytes` | 16 MiB | Bytes held across every queue |
| `maxBatchSize` | `1000` | Records in one request; halved after a timeout, back after an accepted one |
| `requestTimeoutMs` | `10000` | One deadline for the whole request: connect, send and the answer. A kept-alive connection that was closed under the request is retried at once on a new one |
| `shutdownTimeoutMs` | `2000` | The whole budget of `close()` and of serverless flushes |
| `integrations`, `defaultIntegrations` | `[]`, `true` | |
| `logger` | the console | Where the SDK's own messages go |
| `transport` | | A `fetch`-compatible function for every request to ingest |

## Proxies

On Node the SDK sends with `node:https` through its own keep-alive agent, which honours `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` without touching your global agent. Corporate CAs: start Node with `--use-system-ca` or `NODE_EXTRA_CA_CERTS`. Bun and Deno honour the proxy variables in their own `fetch`. For anything else, pass `transport`.

## Overhead

`node --expose-gc scripts/bench-node.mjs` in the repository, Node 24 on an Apple M-series laptop:

| | Measured | Budget |
| --- | --- | --- |
| `track()` | 3 to 5 µs, about 500 B kept a call | 10 µs, 4 KiB |
| `captureException()`, the first of its kind | 15 to 28 µs | 100 µs |
| `captureException()`, deduplicated | 0.1 µs | 5 µs |
| Per request, plain `node:http` server | +5 to 16 µs at p50, +40 to 105 µs at p99 | 20 µs, 100 µs |
| Send path | 4 to 5 µs of CPU a record (serialise, gzip at level 3, send) | 5 µs |
| Queue at 1,000 records of 1 KiB | 1.0 MB | 2 MiB |
| Requests for 1,000 events | 2 | |

The budgets are the SDK specification's, and the numbers are published as measured; on a busy machine the p99 and the send cost reach theirs. On every pull request CI runs the same script on the base branch and on the change: a counter fails at 10% over the base or past its budget, a timing at twice the base.

A failing ingest (down, 10 s slow, 500, 429, 413, connection resets, garbage) changes neither the app's responses nor its latency; the tests prove each case.

## Support

- Node `^22.22.0 || >=24.13.0` (the releases with the AsyncLocalStorage fix), tested on 22.22, 24.13, 26 and Windows. Bun's latest release and Deno 2.
- Frameworks: the last two majors of each (Express 4 and 5, Fastify 5, Hono 4, NestJS).
- Before 1.0, a minor release may change the public API; each change is listed in the changelog. From 1.0, semver.

## For coding agents (AGENTS.md)

```md
Tasalio is installed with @tasalio/node. init() runs first thing in the server entry, with TASALIO_KEY in the environment.
Use logger.info/warn/error for logs, track(name, props) for server-side events, and captureException(error) in catch blocks
that swallow errors. Wrap cron jobs in withHeartbeat(token, fn). In serverless functions, await flushIfServerless() at the end.
```
