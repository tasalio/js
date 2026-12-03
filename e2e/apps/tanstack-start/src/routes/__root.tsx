import { createRootRoute, HeadContent, Outlet, Scripts, useRouter } from '@tanstack/react-router';
import { tanstackRouter } from '@tasalio/tanstack-start/client';
import { useEffect } from 'react';

export const Route = createRootRoute({ component: Root });

function Root() {
  const router = useRouter();
  useEffect(() => tanstackRouter(router), [router]);
  return (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        <Outlet />
        <Scripts />
      </body>
    </html>
  );
}
