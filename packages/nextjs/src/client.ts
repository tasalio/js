import { captureException, getClient, init as browserInit, type BrowserOptions } from '@tasalio/browser';
import { useEffect } from 'react';

export * from '@tasalio/browser';

/** In instrumentation-client.ts: `init()` reads `NEXT_PUBLIC_TASALIO_KEY` when no key is given. */
export function init(options: BrowserOptions = {}) {
  return browserInit({ key: process.env.NEXT_PUBLIC_TASALIO_KEY, ...options });
}

let transition = 0;

/**
 * `export { onRouterTransitionStart } from '@tasalio/nextjs/client'` in instrumentation-client.ts (Next 15.3+):
 * each App Router navigation is one page view, sent once the address bar shows the new page.
 */
export function onRouterTransitionStart(url: string): void {
  if (!getClient() || typeof location === 'undefined') return;
  const id = ++transition;
  const to = new URL(url, location.href).pathname;
  const until = Date.now() + 10_000;
  const wait = () => {
    if (id !== transition || Date.now() > until) return;
    if (location.pathname === to) getClient()?.navigated(undefined);
    else requestAnimationFrame(wait);
  };
  wait();
}

const report = (error: unknown) => captureException(error, { handled: false, mechanism: 'framework' });

/** In error.tsx and global-error.tsx: `useReportError(error)`. An error with a `digest` was thrown on the server, which reported it through `onRequestError`. */
export function useReportError(error: Error & { digest?: string }): void {
  useEffect(() => void (error?.digest || report(error)), [error]);
}

/**
 * Pages Router, in pages/_error.tsx: `Error.getInitialProps = (ctx) => (reportPagesError(ctx), NextError.getInitialProps(ctx))`.
 * Reports errors the browser rendered `_error` for; the server's own reach `onRequestError`.
 */
export function reportPagesError(context: { err?: (Error & { statusCode?: number }) | null; res?: unknown }): void {
  const err = context?.err;
  if (typeof window === 'undefined' || context?.res || !err || (err.statusCode ?? 500) < 500) return;
  report(err);
}
