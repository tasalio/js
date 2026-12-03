import type { App } from 'vue';
import { captureException, getClient, page } from '@tasalio/browser';

/**
 * `app.use(tasalio, { router })`: component errors go to Tasalio as well as to the handler already set,
 * and with a router each resolved route sends a page view grouped by its pattern.
 */
export const tasalio = {
  install(app: App, options: { router?: { afterEach(fn: (to: { matched: { path: string }[] }) => void): void; onError?(fn: (error: unknown) => void): void } } = {}) {
    const previous = app.config.errorHandler;
    app.config.errorHandler = (error, instance, info) => {
      const component = instance?.$options?.name ?? (instance?.$options as { __name?: string } | undefined)?.__name;
      captureException(error, { handled: false, mechanism: 'framework', context: { vue: { info, component } } });
      if (previous) previous(error, instance, info);
      else console.error(error);
    };
    // A guard that throws or a lazy route that fails to load never reaches the errorHandler.
    options.router?.onError?.((error) => captureException(error, { handled: false, mechanism: 'framework', context: { vue: { info: 'router' } } }));
    options.router?.afterEach((to) => {
      const c = getClient();
      if (!c) return;
      c.page.route = to.matched[to.matched.length - 1]?.path;
      page();
    });
  },
};
