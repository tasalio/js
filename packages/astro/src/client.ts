import { init, type BrowserOptions } from '@tasalio/browser';

export * from '@tasalio/browser';

/** Starts the browser SDK; an on-demand page's route pattern comes from the server in `Server-Timing`. */
export function start(options: BrowserOptions) {
  const c = init(options);
  const nav = globalThis.performance?.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined;
  const route = nav?.serverTiming?.find((t) => t.name === 'tasalio')?.description;
  if (route) c.page.route = route;
  return c;
}
