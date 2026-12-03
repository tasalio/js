# Tasalio JavaScript SDKs

| Package | For |
| --- | --- |
| [`@tasalio/browser`](packages/browser) | Browsers: errors, product and web analytics, replay, web vitals. `/react`, `/vue`, `/replay`, `/web-vitals`, and a script tag |
| [`@tasalio/node`](packages/node) | Node, Bun, Deno and edge runtimes: errors, events, logs, traces, heartbeats. `/express`, `/fastify`, `/hono`, `/nest`, `/edge`, `/otel` |
| [`@tasalio/nextjs`](packages/nextjs) | Next.js 14+, App and Pages Router |
| [`@tasalio/tanstack-start`](packages/tanstack-start) | TanStack Start |

Every package follows the [Tasalio SDK spec](spec/SPEC.md) and shares one version.

## Development

Node 24 and pnpm 12.

```sh
pnpm install
pnpm build        # every package
pnpm test         # unit tests and the spec fixtures (browser fixtures run in headless Chromium)
pnpm size         # bundle size budgets
pnpm e2e          # example apps under e2e/apps against the spec's mock ingest (TASALIO_SPEC=path/to/spec)
```

Releases go through Changesets: `pnpm changeset` with each change.

## License

MIT
