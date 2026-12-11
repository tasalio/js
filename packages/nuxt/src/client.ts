import { init } from '@tasalio/browser';
import { tasalio } from '@tasalio/browser/vue';
import type { App } from 'vue';

export * from '@tasalio/browser';

interface Route {
  matched: { path: string }[];
}
interface NuxtApp {
  vueApp: App;
  $config: { public: { tasalio?: Record<string, unknown> } };
  $router: { currentRoute: { value: Route }; afterEach(fn: (to: Route, from: Route, failure?: unknown) => void): void };
}

const template = (r: Route) => r.matched[r.matched.length - 1]?.path.replace(/\(\)/g, '');

// Nuxt's own defineNuxtPlugin returns a function plugin as it is; its build only looks for a call by this name.
const defineNuxtPlugin = <T>(plugin: T): T => plugin;

/** The Nuxt client plugin the module adds: component errors, and page views by route template such as `/users/:id`. */
export default defineNuxtPlugin((nuxtApp: NuxtApp): void => {
  const { replay, webVitals, ...options } = Object.fromEntries(Object.entries(nuxtApp.$config.public.tasalio ?? {}).filter(([, v]) => v !== ''));
  const c = init(options);
  if (replay) void import('@tasalio/browser/replay').then((m) => c.use(m.replay(replay === true ? {} : replay)));
  if (webVitals) void import('@tasalio/browser/web-vitals').then((m) => c.use(m.webVitals()));
  nuxtApp.vueApp.use(tasalio);
  const router = nuxtApp.$router;
  c.routed = true;
  c.page.route = template(router.currentRoute.value);
  router.afterEach((to, _from, failure) => failure || c.navigated(template(to)));
});
