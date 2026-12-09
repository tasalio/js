# @tasalio/react-router

Tasalio for React Router 7.15+ in framework mode: errors from loaders, actions and rendering, page views and server spans named by route pattern, joined to the browser's trace and visitor. MIT.

```sh
npm i @tasalio/react-router
```

```tsx
// app/entry.server.tsx (TASALIO_KEY = the secret key)
import { init } from '@tasalio/react-router';
export { handleError, instrumentations } from '@tasalio/react-router';
init();

// app/entry.client.tsx
import { hydrateRoot } from 'react-dom/client';
import { HydratedRouter } from 'react-router/dom';
import { init, onError } from '@tasalio/react-router/client';
init({ key: import.meta.env.VITE_TASALIO_KEY }); // the public key
hydrateRoot(document, <HydratedRouter onError={onError} />);
```

Run `npx react-router reveal` first if your app has no entry files. Errors are reported once, on the side that threw: not redirects, 4xx responses or aborted requests. Server code imports `logger`, `startSpan` and the rest of `@tasalio/node` from `@tasalio/react-router`; browser code imports `track`, `identify` and the rest of `@tasalio/browser` from `@tasalio/react-router/client`. Requests are scoped per request on Node servers (`react-router-serve`, Express) and on Vercel's and Netlify's Node functions, which flush through `waitUntil`. On Cloudflare Workers, wrap the request handler in `workers/app.ts`: `export default { fetch: withTasalio((request, env, ctx) => requestHandler(request, { cloudflare: { env, ctx } })) }`.

Supported: React Router 7.15 and later, Node `^22.22.0 || >=24.13.0`. Before 1.0 a minor release may change the API; see the changelog.

**Remix.** Remix 2 apps move to React Router 7 (the official upgrade path) and then use this package.
