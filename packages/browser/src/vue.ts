import type { App } from 'vue';
import { captureException, getClient } from '@tasalio/browser';

/**
 * `app.use(tasalio, { router })`: component errors go to Tasalio as well as to the handler already set,
 * and with a router each resolved route sends a page view grouped by its pattern.
 */
export const tasalio = {
  install(app: App, options: { router?: { afterEach(fn: (to: { matched: { path: string }[] }, from: unknown, failure?: unknown) => void): void; onError?(fn: (error: unknown) => void): void } } = {}) {
    const previous = app.config.errorHandler;
    app.config.errorHandler = (error, instance, info) => {
      const component = instance?.$options?.name ?? (instance?.$options as { __name?: string } | undefined)?.__name;
      captureException(error, { handled: false, mechanism: 'framework', context: { vue: { info, component } } });
      if (previous) previous(error, instance, info);
      else console.error(error);
    };
    // A guard that throws or a lazy route that fails to load never reaches the errorHandler.
    options.router?.onError?.((error) => captureException(error, { handled: false, mechanism: 'framework', context: { vue: { info: 'router' } } }));
    const c = getClient();
    // The router owns page views from its first navigation on, which reaches history before afterEach.
    if (c && options.router) c.routed = true;
    // A navigation a guard aborted or redirected left the page where it was.
    options.router?.afterEach((to, _from, failure) => failure || getClient()?.navigated(to.matched[to.matched.length - 1]?.path));
  },
};
