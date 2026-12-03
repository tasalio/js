import { captureException, init as browserInit, type BrowserOptions } from '@tasalio/browser';
import { useEffect } from 'react';

export * from '@tasalio/browser';

/**
 * In instrumentation-client.ts: `init()` reads `NEXT_PUBLIC_TASALIO_KEY` when no key is given.
 * App Router navigations are page views on their own.
 */
export function init(options: BrowserOptions = {}) {
  return browserInit({ key: process.env['NEXT_PUBLIC_TASALIO_KEY'], ...options });
}

/** In error.tsx and global-error.tsx: `useReportError(error)`. */
export function useReportError(error: Error & { digest?: string }): void {
  useEffect(() => {
    captureException(error, { handled: false, mechanism: 'nextjs.error_boundary', tags: error.digest ? { digest: error.digest } : undefined });
  }, [error]);
}
