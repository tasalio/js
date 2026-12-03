import { ENVIRONMENT_INITIALIZER, ErrorHandler, inject, makeEnvironmentProviders, type EnvironmentProviders } from '@angular/core';
import { NavigationEnd, Router, type ActivatedRouteSnapshot } from '@angular/router';
import { captureException, init, type BrowserOptions } from '@tasalio/browser';

type Zoned = { Zone?: { root?: { run<T>(fn: () => T): T } } };
/** Outside Angular's zone, so the SDK's listeners, timers and sends never trigger change detection or delay stability. */
const outside = <T>(fn: () => T): T => {
  const root = (globalThis as Zoned).Zone?.root;
  return root ? root.run(fn) : fn();
};

/** What Angular wraps: the original error, and for an `HttpErrorResponse` the error inside or a message without the URL's query. */
function unwrap(error: unknown): unknown {
  const e = (error as { ngOriginalError?: unknown })?.ngOriginalError ?? error;
  const http = e as { name?: unknown; status?: unknown; message?: unknown; error?: unknown };
  if (http?.name !== 'HttpErrorResponse' || typeof http.status !== 'number') return e;
  if (http.error instanceof Error) return http.error;
  return { name: 'HttpErrorResponse', message: String(http.message ?? `HTTP ${http.status}`).replace(/\?[^\s:]*/g, '') };
}

class TasalioErrorHandler extends ErrorHandler {
  override handleError(error: unknown): void {
    outside(() => captureException(unwrap(error), { handled: false, mechanism: 'framework' }));
    super.handleError(error);
  }
}

const template = (s: ActivatedRouteSnapshot | null): string => {
  const parts: string[] = [];
  for (; s; s = s.firstChild) if (s.routeConfig?.path) parts.push(s.routeConfig.path);
  return `/${parts.join('/')}`;
};

/**
 * `bootstrapApplication(App, { providers: [provideTasalio({ key }), provideRouter(routes)] })`: starts Tasalio,
 * reports what reaches Angular's ErrorHandler, and sends a page view per navigation grouped by route (`/users/:id`).
 */
export function provideTasalio(options?: BrowserOptions): EnvironmentProviders {
  return makeEnvironmentProviders([
    { provide: ErrorHandler, useClass: TasalioErrorHandler },
    {
      provide: ENVIRONMENT_INITIALIZER,
      multi: true,
      useValue: () => {
        const c = outside(() => init(options));
        const router = inject(Router, { optional: true });
        router?.events.subscribe((e) => {
          if (!(e instanceof NavigationEnd)) return;
          c.routed = true;
          c.page.route = template(router.routerState.snapshot.root);
          c.view?.('route');
        });
      },
    },
  ]);
}
