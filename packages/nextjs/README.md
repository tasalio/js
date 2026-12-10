# @tasalio/nextjs

Tasalio for Next.js 15.3+, App and Pages Router. MIT.

```sh
npm i @tasalio/nextjs @tasalio/node
npm i -D @tasalio/cli   # debug ids and source maps
```

## App Router

```ts
// next.config.ts
import type { NextConfig } from 'next';
import { withTasalio } from '@tasalio/nextjs';
const nextConfig: NextConfig = {};
export default withTasalio(nextConfig, { tunnelRoute: '/t' });

// app/t/[...path]/route.ts: ingest from your own domain, with the key and never the visitor's cookies
import { tunnel } from '@tasalio/nextjs';
export const { GET, POST } = tunnel();

// instrumentation.ts (TASALIO_KEY = the secret key)
export { register, onRequestError } from '@tasalio/nextjs';

// instrumentation-client.ts (NEXT_PUBLIC_TASALIO_KEY = the public key)
import { init } from '@tasalio/nextjs/client';
init({ host: '/t' });
export { onRouterTransitionStart } from '@tasalio/nextjs/client';

// app/error.tsx and app/global-error.tsx
'use client';
import { useReportError } from '@tasalio/nextjs/client';
export default function Error({ error }: { error: Error & { digest?: string } }) {
  useReportError(error);
  return <p>Something went wrong.</p>;
}
```

`withTasalio` takes the config object or a function that returns it. `onRouterTransitionStart` makes each navigation one page view, sent once the new page is in the address bar. Without it, page views follow the browser's history.

## Pages Router

`next.config`, `instrumentation.ts`, `instrumentation-client.ts` and the tunnel's `app/t/[...path]/route.ts` are the same; a route handler in `app/` works beside `pages/`. Errors the browser renders `_error` for are reported from `pages/_error.tsx`; errors on the server reach `onRequestError`.

```tsx
// pages/_error.tsx
import NextError, { type ErrorProps } from 'next/error';
import type { NextPageContext } from 'next';
import { reportPagesError } from '@tasalio/nextjs/client';

const Error = ({ statusCode }: ErrorProps) => <NextError statusCode={statusCode} />;
Error.getInitialProps = (context: NextPageContext) => {
  reportPagesError(context);
  return NextError.getInitialProps(context);
};
export default Error;
```

## Server errors

Server components, route handlers, server actions, middleware and Pages Router pages and API routes report through `onRequestError`, joined to the browser's trace, device and session. Redirects, `notFound()` and Next's rendering bailouts are not errors and are skipped. Server code logs with `logger` from `@tasalio/node`.

## OpenTelemetry with `@vercel/otel`

```sh
npm i @vercel/otel
```

```ts
// instrumentation.ts
export { register, onRequestError } from '@tasalio/nextjs/otel';
```

Next's own spans then go to Tasalio with the visitor's user, device and session, and Tasalio's own tracer stays off so no span is sent twice. To configure `@vercel/otel` yourself, use `new OTLPHttpJsonTraceExporter(tasalioExporter())` from `@tasalio/nextjs`.

## Source maps and debug ids

With `@tasalio/cli` installed, `withTasalio()` turns on browser source maps and, after the build (Turbopack or webpack), stamps a debug id into every client and server chunk, uploads the maps with `TASALIO_CLI_KEY`, and deletes the client maps so they are not served. Without the CLI no browser maps are made. The maps it turned on are made for the upload and nothing else: every one is deleted once the upload was tried, whether they were stored, the key was missing or rejected, or the network failed, so none is served. A failed upload warns, and the build finishes either way. Maps you turned on yourself with `productionBrowserSourceMaps: true` are yours: a failed upload leaves them in place.

| Option | Default | |
|---|---|---|
| `tunnelRoute` | none | The path `tunnel()` is served under, so its requests get no span. Set the browser's `host` to it |
| `host` | `TASALIO_HOST`, else `https://in.tasalio.com` | Ingest address `tunnel()` forwards to |
| `sourceMaps` | `true` | `false` turns off maps, debug ids and the upload (`TASALIO_DISABLE`) |
| `release` | detected | The release the maps are filed under |
| `strict` | `false` | Fail the build when stamping or uploading fails (`TASALIO_STRICT`) |
| `deleteSourcemapsAfterUpload` | `true` | `false` leaves the client maps in the build output, where they are served |

This runs from `compiler.runAfterProductionCompile`, which Next has from 15.4. On 15.3 `withTasalio()` makes no maps; add `@tasalio/cli/webpack` to the webpack config instead.

`onRequestError` keeps the request's own scope (the user and tags set during it) and, on Vercel and other serverless hosts, sends through `waitUntil`. Requests for `/_next/static`, Next's dev endpoints and the tunnel route get no span.

## Session replay and web vitals

```ts
// instrumentation-client.ts
import { init } from '@tasalio/nextjs/client';
import { replay } from '@tasalio/nextjs/replay';
import { webVitals } from '@tasalio/nextjs/web-vitals';
init({ host: '/t', integrations: [replay({ sampleRate: 0.1 }), webVitals()] });
export { onRouterTransitionStart } from '@tasalio/nextjs/client';
```

Add both to the `integrations` of the `init` call you already have. `replay()` takes `sampleRate`, `onErrorSampleRate`, `minimumDurationMs`, `maskAllText`, `blockSelector` and `maskSelector`, as in [`@tasalio/browser`](https://www.npmjs.com/package/@tasalio/browser). The recorder is loaded only when a session is recorded. Web vitals are LCP, INP, CLS, FCP and TTFB.

Supported: Next.js 15.3 and later, App and Pages Router, Node `^22.22.0 || >=24.13.0`. Before 1.0 a minor release may change the API; see the changelog.
