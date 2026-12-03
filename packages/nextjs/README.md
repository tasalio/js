# @tasalio/nextjs

Tasalio for Next.js 14+, App and Pages Router. MIT.

```sh
npm i @tasalio/nextjs @tasalio/node
```

```ts
// next.config.ts
import { withTasalio } from '@tasalio/nextjs';
export default withTasalio(nextConfig, { tunnelRoute: '/t' });

// instrumentation.ts (TASALIO_KEY = the secret key)
export { register, onRequestError } from '@tasalio/nextjs';

// instrumentation-client.ts (NEXT_PUBLIC_TASALIO_KEY = the public key)
import { init } from '@tasalio/nextjs/client';
init({ host: '/t' });

// app/error.tsx and app/global-error.tsx
'use client';
import { useReportError } from '@tasalio/nextjs/client';
export default function Error({ error }: { error: Error & { digest?: string } }) {
  useReportError(error);
  return <p>Something went wrong.</p>;
}
```

Server components, route handlers, server actions and middleware report through `onRequestError` (redirects and `notFound()` are skipped), joined to the browser's trace, device and session. Server code logs with `logger` from `@tasalio/node`. With `@vercel/otel`, export Next's spans to Tasalio with `new OTLPHttpJsonTraceExporter(tasalioExporter())`.
