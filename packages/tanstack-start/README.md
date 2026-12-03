# @tasalio/tanstack-start

Tasalio for TanStack Start. MIT.

```sh
npm i @tasalio/tanstack-start
```

```ts
// src/server.ts (TASALIO_KEY = the secret key)
import handler from '@tanstack/react-start/server-entry';
import { init } from '@tasalio/tanstack-start';
init();
export default { fetch: handler.fetch };

// src/start.ts
import { createStart } from '@tanstack/react-start';
import { tasalioFunctionMiddleware, tasalioRequestMiddleware } from '@tasalio/tanstack-start';
export const startInstance = createStart(() => ({ requestMiddleware: [tasalioRequestMiddleware], functionMiddleware: [tasalioFunctionMiddleware] }));

// src/client.tsx, before hydrateRoot
import { init } from '@tasalio/tanstack-start/client';
init({ key: import.meta.env.VITE_TASALIO_KEY });

// src/routes/__root.tsx: route templates as $route
const router = useRouter();
useEffect(() => tanstackRouter(router), [router]);
```

Errors from routes, loaders, server routes and server functions are reported (not redirects or not-found), joined to the page's trace and visitor.
