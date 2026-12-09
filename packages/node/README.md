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

`captureConsole: true` adds `console.*` as logs. `defaultIntegrations: false` turns everything above off.

## API

`track(name, props?, { userId?, deviceId?, timestamp? })`, `identify(userId, set?, setOnce?)`, `setTraits`, `unsetTraits`, `setUser(id | null)`, `setTag`, `setTags`, `setContext`, `register`, `registerOnce`, `unregister`, `addBreadcrumb`, `captureException(error, hint?)`, `captureMessage(message, level?)`, `logger.trace|debug|info|warn|error|fatal(message, attributes?)` (an `exception` attribute at error level is also reported as an error), `startSpan(name, fn, { kind?, attributes? })`, `withScope(fn)`, `enterScope(fn)` (a fresh scope for a job), `scopeFromRequest(req)`, `checkIn(token, 'start' | 'ok' | 'fail' | exitCode)`, `withHeartbeat(token, fn)`, `instrumentCron(cron, { [jobName]: token })` for node-cron jobs scheduled with that `name`, `flush(ms?)`, `close(ms?)`, `createClient(options)` for a second project.

**Logout:** `reset()` clears the scope's user, device, session and registered properties; tags and context stay.

**Serverless:** `wrapHandler`, `withTasalio` and the Vercel integration flush for you. Elsewhere call `await flushIfServerless()` at the end of the function: it sends within `shutdownTimeoutMs` through `waitUntil`, waits on serverless platforms (`AWS_LAMBDA_FUNCTION_NAME`, `VERCEL`, `NETLIFY`, `K_SERVICE`, `FUNCTIONS_WORKER_RUNTIME`, `CF_PAGES`), and does nothing on a long-running server. `flush()` and `close()` resolve `true` when everything queued was accepted; an awaited one keeps the process alive until it settles.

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
| `redactedKeys` | `[]` | Added to the built-in keys whose values become `[Filtered]` |
| `sendDefaultPii` | `false` | |
| `beforeSend`, `beforeTrack`, `beforeSendLog`, `beforeSendSpan`, `beforeBreadcrumb` | | Return the record, a changed one, or `null` to drop it |
| `initialScope` | | `{ userId?, deviceId?, tags? }` every record starts with |
| `captureConsole` | `false` | `console.*` lines become logs |
| `processHandlers` | `true` | The process integration above |
| `contextLines` | `5` | `0` turns source context off |
| `spool` | | A file path: records unsent at exit wait in `<spool>.<pid>` for the next start |
| `flushAt` | `100` | Records that trigger a send |
| `flushIntervalMs` | `5000` | |
| `maxQueueSize` | `1000` | Records held; the queue also holds at most 16 MiB. The oldest events go first, errors last |
| `requestTimeoutMs` | `10000` | |
| `shutdownTimeoutMs` | `2000` | The whole budget of `close()` and of serverless flushes |
| `integrations`, `defaultIntegrations` | `[]`, `true` | |
| `logger` | the console | Where the SDK's own messages go |
| `transport` | | A `fetch`-compatible function for every request to ingest |

## Proxies

On Node the SDK sends with `node:https` through its own keep-alive agent, which honours `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` without touching your global agent. Corporate CAs: start Node with `--use-system-ca` or `NODE_EXTRA_CA_CERTS`. Bun and Deno honour the proxy variables in their own `fetch`. For anything else, pass `transport`.

## Overhead

`node --expose-gc scripts/bench-node.mjs` in the repository, Node 24 on an Apple M-series laptop:

| | |
| --- | --- |
| Per request, plain `node:http` server | +29 µs at p50, +97 µs at p99 |
| Queue at its cap | 0.9 MB for 1,000 events of 1 KB |
| Send path | 20 µs of CPU per record (serialise, gzip, send) |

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
