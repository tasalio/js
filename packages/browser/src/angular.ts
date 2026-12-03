import { ENVIRONMENT_INITIALIZER, ErrorHandler, inject, makeEnvironmentProviders, type EnvironmentProviders } from '@angular/core';
import { NavigationEnd, Router, type ActivatedRouteSnapshot } from '@angular/router';
import { captureException, init, type BrowserOptions } from '@tasalio/browser';

class TasalioErrorHandler extends ErrorHandler {
  override handleError(error: unknown): void {
    captureException(error, { handled: false, mechanism: 'framework' });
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
        const c = init(options);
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
