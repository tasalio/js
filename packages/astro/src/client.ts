import { init, type BrowserOptions } from '@tasalio/browser';
import type { ReplayOptions } from '@tasalio/browser/replay';

export * from '@tasalio/browser';

export interface Options extends BrowserOptions {
  /** Session replay: `true`, or `replay()`'s options. Its code loads only when this is set. */
  replay?: boolean | ReplayOptions;
  /** Web vitals as `$web_vital` events. Its code loads only when this is set. */
  webVitals?: boolean;
}

/** Starts the browser SDK; an on-demand page's route pattern comes from the server in `Server-Timing`. */
export function start({ replay, webVitals, ...options }: Options) {
  const c = init(options);
  if (replay) void import('@tasalio/browser/replay').then((m) => c.use(m.replay(replay === true ? {} : replay)));
  if (webVitals) void import('@tasalio/browser/web-vitals').then((m) => c.use(m.webVitals()));
  const nav = globalThis.performance?.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined;
  const route = nav?.serverTiming?.find((t) => t.name === 'tasalio')?.description;
  if (route) c.page.route = route;
  return c;
}
