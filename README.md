<!-- tasalio:header -->
<p align="center">
  <a href="https://tasalio.com" target="_blank">
    <picture>
      <source srcset=".github/readme/logo-white.svg" media="(prefers-color-scheme: dark)" />
      <img src=".github/readme/logo.svg" alt="Tasalio" width="260" />
    </picture>
  </a>
</p>
<p align="center">Your whole product, run from your coding agent.</p>
<p align="center">
  <a href="https://github.com/tasalio/js/actions/workflows/ci.yml"><img src="https://github.com/tasalio/js/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-0E9F5B" alt="MIT licence" /></a>
</p>

# What's Tasalio?

Tasalio is error tracking, session replay, logs, traces, product and web analytics, and uptime checks in one place, built for your coding agent to read and act on. Claude Code, Cursor or Codex connects to the [Tasalio MCP server](https://tasalio.com/docs/mcp), reads the errors, sessions, logs, traces and events of the same users, and writes the fix. After the release, Tasalio checks whether the error came back. Hosted in Helsinki, Finland.

<p align="center">
  <img src=".github/readme/errors.png" width="270" alt="An error with the line that broke" />
  <img src=".github/readme/logs.png" width="270" alt="Logs" />
  <img src=".github/readme/traces.png" width="270" alt="Traces" />
  <img src=".github/readme/web-analytics.png" width="270" alt="Web analytics" />
  <img src=".github/readme/overview.png" width="270" alt="A project at a glance" />
</p>

## Official Tasalio SDKs

<p align="center">
  <a href="https://github.com/tasalio/js"><img src=".github/readme/sdk-pills/javascript.svg" height="40" alt="JavaScript" /></a>
  <a href="https://github.com/tasalio/js"><img src=".github/readme/sdk-pills/next-js.svg" height="40" alt="Next.js" /></a>
  <a href="https://github.com/tasalio/js"><img src=".github/readme/sdk-pills/node-js.svg" height="40" alt="Node.js" /></a>
  <a href="https://github.com/tasalio/js"><img src=".github/readme/sdk-pills/tanstack-start.svg" height="40" alt="TanStack Start" /></a>
  <a href="https://github.com/tasalio/js"><img src=".github/readme/sdk-pills/react-native.svg" height="40" alt="React Native" /></a>
  <a href="https://github.com/tasalio/js"><img src=".github/readme/sdk-pills/nuxt.svg" height="40" alt="Nuxt" /></a>
  <a href="https://github.com/tasalio/js"><img src=".github/readme/sdk-pills/sveltekit.svg" height="40" alt="SvelteKit" /></a>
  <a href="https://github.com/tasalio/js"><img src=".github/readme/sdk-pills/astro.svg" height="40" alt="Astro" /></a>
  <a href="https://github.com/tasalio/js"><img src=".github/readme/sdk-pills/angular.svg" height="40" alt="Angular" /></a>
  <a href="https://github.com/tasalio/js"><img src=".github/readme/sdk-pills/react-router.svg" height="40" alt="React Router" /></a>
  <a href="https://github.com/tasalio/php"><img src=".github/readme/sdk-pills/php.svg" height="40" alt="PHP" /></a>
  <a href="https://github.com/tasalio/php"><img src=".github/readme/sdk-pills/laravel.svg" height="40" alt="Laravel" /></a>
  <a href="https://github.com/tasalio/php"><img src=".github/readme/sdk-pills/symfony.svg" height="40" alt="Symfony" /></a>
  <a href="https://github.com/tasalio/python"><img src=".github/readme/sdk-pills/python.svg" height="40" alt="Python" /></a>
  <a href="https://github.com/tasalio/python"><img src=".github/readme/sdk-pills/django.svg" height="40" alt="Django" /></a>
  <a href="https://github.com/tasalio/python"><img src=".github/readme/sdk-pills/fastapi.svg" height="40" alt="FastAPI" /></a>
  <a href="https://github.com/tasalio/ruby"><img src=".github/readme/sdk-pills/ruby.svg" height="40" alt="Ruby" /></a>
  <a href="https://github.com/tasalio/ruby"><img src=".github/readme/sdk-pills/rails.svg" height="40" alt="Rails" /></a>
  <a href="https://github.com/tasalio/go"><img src=".github/readme/sdk-pills/go.svg" height="40" alt="Go" /></a>
  <a href="https://github.com/tasalio/rust"><img src=".github/readme/sdk-pills/rust.svg" height="40" alt="Rust" /></a>
  <a href="https://github.com/tasalio/flutter"><img src=".github/readme/sdk-pills/flutter.svg" height="40" alt="Flutter" /></a>
  <a href="https://github.com/tasalio/cli"><img src=".github/readme/sdk-pills/cli.svg" height="40" alt="CLI" /></a>
  <a href="https://github.com/tasalio/agent"><img src=".github/readme/sdk-pills/coding-agents.svg" height="40" alt="Coding agents" /></a>
</p>

# Official Tasalio SDKs for JavaScript
<!-- /tasalio:header -->

| Package | For |
| --- | --- |
| [`@tasalio/browser`](packages/browser) | Browsers: errors, product and web analytics, replay, web vitals. `/react`, `/vue`, `/angular`, `/replay`, `/web-vitals`, and a script tag |
| [`@tasalio/node`](packages/node) | Node, Bun, Deno and edge runtimes: errors, events, logs, traces, heartbeats. `/express`, `/fastify`, `/hono`, `/nest`, `/edge`, `/otel` |
| [`@tasalio/nextjs`](packages/nextjs) | Next.js 14+, App and Pages Router |
| [`@tasalio/tanstack-start`](packages/tanstack-start) | TanStack Start |
| [`@tasalio/react-router`](packages/react-router) | React Router 7 framework mode, and Remix |
| [`@tasalio/nuxt`](packages/nuxt) | Nuxt 3 and 4, and plain Nitro apps (`/server`) |
| [`@tasalio/sveltekit`](packages/sveltekit) | SvelteKit |
| [`@tasalio/astro`](packages/astro) | Astro: static pages, on-demand routes and islands |
| [`@tasalio/react-native`](packages/react-native) | React Native and Expo, including Expo Go. `/expo-router` |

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

<!-- tasalio:footer -->
# Resources

- [Documentation](https://tasalio.com/docs)
- [Connect your coding agent](https://tasalio.com/docs/mcp)
- [The wire format](https://tasalio.com/api.md)
- [How every Tasalio SDK behaves](https://github.com/tasalio/spec)
- [Bug tracker](https://github.com/tasalio/js/issues)
<!-- /tasalio:footer -->
