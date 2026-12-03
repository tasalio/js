import { Component, createElement, useEffect, type ErrorInfo, type ReactNode } from 'react';
import { captureException, getClient, init, type BrowserOptions } from '@tasalio/browser';
import * as api from '@tasalio/browser';

/**
 * The component stack becomes the error's `cause`, a frame list like any other, so source maps apply to it.
 * An error that already has a cause keeps it.
 */
function withComponents(error: unknown, info?: { componentStack?: string | null }): unknown {
  const stack = info?.componentStack;
  if (stack && error instanceof Error && error.cause === undefined) {
    const components = new Error(error.message);
    components.name = `React ErrorBoundary ${error.name}`;
    components.stack = stack;
    try {
      error.cause = components;
    } catch {
      // a frozen error is sent as it is
    }
  }
  return error;
}

/**
 * For `createRoot(el, { onUncaughtError: reactErrorHandler(), onCaughtError: reactErrorHandler() })`.
 * React 19 only logs errors a boundary caught; this sends them too, then calls `fn` if given.
 */
export function reactErrorHandler(fn?: (error: unknown, info: ErrorInfo) => void) {
  return (error: unknown, info: ErrorInfo) => {
    captureException(withComponents(error, info), { handled: false, mechanism: 'framework' });
    fn?.(error, info);
  };
}

interface BoundaryProps {
  children?: ReactNode;
  fallback?: ReactNode | ((props: { error: unknown; reset: () => void }) => ReactNode);
  onError?: (error: unknown, info: ErrorInfo) => void;
}

/** Sends what it catches and renders `fallback` instead of the broken tree. */
export class ErrorBoundary extends Component<BoundaryProps, { error: unknown; failed: boolean }> {
  override state = { error: null as unknown, failed: false };
  static getDerivedStateFromError(error: unknown) {
    return { error, failed: true };
  }
  override componentDidCatch(error: unknown, info: ErrorInfo) {
    // Handled only when the app shows a fallback or deals with it itself.
    const handled = this.props.fallback !== undefined || !!this.props.onError;
    captureException(withComponents(error, info), { handled, mechanism: 'framework' });
    this.props.onError?.(error, info);
  }
  override render() {
    if (!this.state.failed) return this.props.children;
    const { fallback } = this.props;
    return typeof fallback === 'function' ? fallback({ error: this.state.error, reset: () => this.setState({ error: null, failed: false }) }) : (fallback ?? null);
  }
}

/** Starts Tasalio once, from inside the tree, and catches what the tree throws. */
export function TasalioProvider({ options, children, fallback }: { options: BrowserOptions; children?: ReactNode; fallback?: BoundaryProps['fallback'] }) {
  if (typeof window !== 'undefined' && !getClient()) init(options);
  return createElement(ErrorBoundary, { fallback }, children);
}

/** The SDK's functions, for components that prefer a hook. */
export const useTasalio = () => api;

/** Sends a page view grouped by `template` (such as `/posts/:id`) whenever the template or path changes. */
export function useRoute(template: string | undefined): void {
  const path = typeof location === 'undefined' ? '' : location.pathname;
  useEffect(() => route(template), [template, path]);
}

function route(template: string | undefined): void {
  const c = getClient();
  if (!c) return;
  c.routed = true;
  c.page.route = template || undefined;
  c.view ? c.view('route') : api.page();
}

/** React Router data routers (`createBrowserRouter`): page views by route pattern, such as `/teams/:id`. */
export function reactRouter(router: { state: RouterState; subscribe(fn: (state: RouterState) => void): () => void }): () => void {
  type Match = { route: { path?: string } };
  const send = (state: RouterState) => {
    if (state.navigation?.state && state.navigation.state !== 'idle') return;
    const path = (state.matches as Match[]).map((m) => m.route.path ?? '').filter(Boolean).join('/').replace(/\/+/g, '/');
    route(path.startsWith('/') ? path : `/${path}`);
  };
  send(router.state);
  return router.subscribe(send);
}
type RouterState = { matches: unknown[]; navigation?: { state?: string } };

/** TanStack Router: page views by route, such as `/posts/$postId`. */
export function tanstackRouter(router: { state: { matches: unknown[] }; subscribe(event: 'onResolved', fn: () => void): () => void }): () => void {
  type Match = { fullPath?: string; routeId?: string };
  const send = () => {
    const last = router.state.matches[router.state.matches.length - 1] as Match | undefined;
    const path = last?.fullPath ?? last?.routeId;
    route(path && path.length > 1 ? path.replace(/\/$/, '') : path);
  };
  if (router.state.matches.length) send();
  return router.subscribe('onResolved', send);
}
