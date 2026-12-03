import { afterNavigate } from '$app/navigation';
import { captureException, getClient, init, page, type BrowserOptions } from '@tasalio/browser';
import { reportable, type ErrorInput } from './report';

export type { ErrorInput };

export * from '@tasalio/browser';

const handleError = (input: ErrorInput): void => {
  if (!reportable(input)) return;
  captureException(input.error, { handled: false, mechanism: 'framework' });
  console.error(input.error);
};

/** In hooks.client.ts: `export const { handleError } = tasalio({ key: PUBLIC_TASALIO_KEY });` */
export function tasalio(options?: BrowserOptions): { handleError: typeof handleError } {
  const c = init(options);
  const route = typeof document === 'undefined' ? null : document.querySelector('meta[name="tasalio-route"]')?.getAttribute('content');
  if (route) c.page.route = route;
  return { handleError };
}

/** In the root +layout.svelte: page views grouped by route id, such as `/users/[id]`. */
export function routes(): void {
  afterNavigate((nav) => {
    const c = getClient();
    if (!c) return;
    c.routed = true;
    c.page.route = nav.to?.route.id ?? undefined;
    c.view ? c.view('route') : page();
  });
}
