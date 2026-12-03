# @tasalio/node

Errors, events, logs, traces and heartbeats for Node, Bun, Deno and edge runtimes. MIT.

```sh
npm i @tasalio/node
```

```ts
import { init, track, logger, captureException } from '@tasalio/node';

init({ key: process.env.TASALIO_KEY, service: 'api' }); // the secret key, tsl_sk_; TASALIO_KEY is read by default
```

`init` gives every incoming `http` request its own scope and a SERVER span named by route, continues the browser's `traceparent` and identity (cookie or `baggage`), adds trace headers to outgoing `fetch` for `tracePropagationTargets`, and reports uncaught exceptions and unhandled rejections before exiting as Node would. `captureConsole: true` sends `console.*` as logs; `logger.info(msg, attrs)` sends them directly.

| Import | What |
| --- | --- |
| `@tasalio/node/express` | `setupExpressErrorHandler(app)` after your routes |
| `@tasalio/node/fastify` | `app.register(tasalioFastify)` |
| `@tasalio/node/hono` | `app.use(tasalio())`, on Node, Bun, Deno and Workers |
| `@tasalio/node/nest` | `app.useGlobalFilters(new TasalioExceptionFilter())` |
| `@tasalio/node/edge` | `export default { fetch: withTasalio((env) => ({ key: env.TASALIO_KEY }), handler) }` for Workers, Deno, Bun, Vercel Edge, Supabase Edge Functions |
| `@tasalio/node/otel` | `await register()`: OpenTelemetry with the default instrumentations (http, fetch, pg, mysql2, mongodb, redis, Prisma, pino, GraphQL), exporting to Tasalio |

Also: `withHeartbeat(token, fn)` and `checkIn(token, 'ok' | 'fail')` for cron jobs, `instrumentCron(cron, { job: token })` for node-cron, `wrapHandler(fn)` for AWS Lambda, `flushIfServerless()`, and `spool: '/tmp/tasalio'` to keep unsent records across restarts.

## For coding agents (AGENTS.md)

```md
Tasalio is installed with @tasalio/node. init() runs first thing in the server entry, with TASALIO_KEY in the environment.
Use logger.info/warn/error for logs, track(name, props) for server-side events, and captureException(error) in catch blocks
that swallow errors. Wrap cron jobs in withHeartbeat(token, fn).
```
