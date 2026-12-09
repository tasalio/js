# @tasalio/browser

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
