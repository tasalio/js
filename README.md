<!-- tasalio:header -->
<p align="center">
  <a href="https://tasalio.com" target="_blank">
    <picture>
      <source srcset="https://raw.githubusercontent.com/tasalio/spec/main/readme/assets/logo-white.svg" media="(prefers-color-scheme: dark)" />
      <img src="https://raw.githubusercontent.com/tasalio/spec/main/readme/assets/logo.svg" alt="Tasalio" width="260" />
    </picture>
  </a>
</p>
<p align="center">Your whole product, run from your coding agent.</p>
<p align="center">
  <a href="https://github.com/tasalio/js/actions/workflows/ci.yml"><img src="https://github.com/tasalio/js/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/tasalio/js/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-0E9F5B" alt="MIT licence" /></a>
</p>

# What's Tasalio?

Tasalio is error tracking, session replay, logs, traces, product and web analytics, and uptime checks in one place, built for your coding agent to read and act on. Claude Code, Cursor or Codex connects to the [Tasalio MCP server](https://tasalio.com/docs/mcp), reads the errors, sessions, logs, traces and events of the same users, and writes the fix. After the release, Tasalio checks whether the error came back. Hosted in Gravelines, France.

<p align="center">
  <img src="https://raw.githubusercontent.com/tasalio/spec/main/readme/assets/errors.png" width="270" alt="An error with the line that broke" />
  <img src="https://raw.githubusercontent.com/tasalio/spec/main/readme/assets/logs.png" width="270" alt="Logs" />
  <img src="https://raw.githubusercontent.com/tasalio/spec/main/readme/assets/traces.png" width="270" alt="Traces" />
  <img src="https://raw.githubusercontent.com/tasalio/spec/main/readme/assets/web-analytics.png" width="270" alt="Web analytics" />
  <img src="https://raw.githubusercontent.com/tasalio/spec/main/readme/assets/overview.png" width="270" alt="A project at a glance" />
</p>

## Official Tasalio SDKs

- [JavaScript](https://github.com/tasalio/js): browser, React, Vue, Angular, Node.js, Next.js, Nuxt, SvelteKit, Astro, TanStack Start, React Router, Bun, Deno, Cloudflare Workers
- [React Native and Expo](https://github.com/tasalio/js/tree/main/packages/react-native): iOS, Android and the web
- [PHP](https://github.com/tasalio/php): Laravel, Symfony, plain PHP
- [Python](https://github.com/tasalio/python): Django, FastAPI, Flask, Celery
- [Ruby](https://github.com/tasalio/ruby): Rails, Sidekiq, Sinatra
- [Go](https://github.com/tasalio/go): net/http, Chi, Gin, Echo, Fiber
- [Rust](https://github.com/tasalio/rust): Axum, Actix, tower, tracing
- [Flutter](https://github.com/tasalio/flutter): iOS, Android, web and desktop
- [CLI and bundler plugins](https://github.com/tasalio/cli): Vite, webpack, Rollup, esbuild, Rspack, Turbopack, Metro
- [Coding agents](https://github.com/tasalio/agent): Claude Code, Cursor, Codex

# Official Tasalio SDKs for JavaScript
<!-- /tasalio:header -->

| Package | For |
| --- | --- |
| [`@tasalio/browser`](packages/browser) | Browsers: errors, product and web analytics, replay, web vitals. `/react`, `/vue`, `/angular`, `/replay`, `/web-vitals`, and a script tag |
| [`@tasalio/node`](packages/node) | Node, Bun, Deno and edge runtimes: errors, events, logs, traces, heartbeats. `/express`, `/fastify`, `/hono`, `/nest`, `/edge`, `/otel` |
| [`@tasalio/nextjs`](packages/nextjs) | Next.js 15.3+, App and Pages Router |
| [`@tasalio/tanstack-start`](packages/tanstack-start) | TanStack Start 1.132+ |
| [`@tasalio/react-router`](packages/react-router) | React Router 7.15+ in framework mode, and Remix |
| [`@tasalio/nuxt`](packages/nuxt) | Nuxt 3 and 4, and plain Nitro apps (`/server`) |
| [`@tasalio/sveltekit`](packages/sveltekit) | SvelteKit |
| [`@tasalio/astro`](packages/astro) | Astro: static pages, on-demand routes and islands |
| [`@tasalio/react-native`](packages/react-native) | React Native and Expo, including Expo Go. `/expo-router` |

Every package follows the [Tasalio SDK spec](https://github.com/tasalio/spec/blob/main/SPEC.md) and shares one version.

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

<!-- tasalio:footer -->
# Resources

- [Documentation](https://tasalio.com/docs)
- [Connect your coding agent](https://tasalio.com/docs/mcp)
- [The wire format](https://tasalio.com/api.md)
- [How every Tasalio SDK behaves](https://github.com/tasalio/spec)
- [Bug tracker](https://github.com/tasalio/js/issues)
<!-- /tasalio:footer -->
