import { track } from '@tasalio/core/client';
import { capture, installNoise } from '@tasalio/core/errors';
import { reducePath, reduceUrl } from '@tasalio/core/normalize';
import type { Integration } from '@tasalio/core/options';
import { addBreadcrumb, newTrace } from '@tasalio/core/scope';
import { baggage, propagates, sample, traceparent } from '@tasalio/core/trace';
import { consoleCrumbs } from '@tasalio/core/scope';
import { onNavigate, onRequest, unzoned } from '@tasalio/core/patch';
import { cut, hex, isObj, now, timer, uuid, type Props } from '@tasalio/core/util';
import { here, type BrowserClient } from './client';

const integration = (name: string, setup: (c: BrowserClient) => void | (() => void)): Integration => ({ name, setup: setup as Integration['setup'] });

export function selector(el: Element | null): string {
  if (!el) return '';
  let s = el.tagName.toLowerCase();
  if (el.id) s += `#${el.id}`;
  const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2) : [];
  if (cls.length) s += `.${cls.join('.')}`;
  return cut(s, 255);
}

const visible = () => document.visibilityState !== 'hidden';
const masked = (el: Element) => !!el.closest('.tsl-mask,.tsl-block,input,textarea,select,[contenteditable]');
const text = (el: Element) => (masked(el) ? '' : cut(((el as HTMLElement).innerText ?? '').trim().replace(/\s+/g, ' '), 100));

/** `$pageview` per page and route change, `$engagement` on hide and leave (api.md section 5.6). */
export const pageviews = (): Integration =>
  integration('pageviews', (c) => {
    let path = '';
    let engaged = 0;
    let since = 0;
    let depth = 0;
    const tick = () => {
      if (since) engaged += now() - since;
      since = visible() ? now() : 0;
    };
    const report = () => {
      tick();
      if (c.pv && engaged > 0) track(c, '$engagement', { $pageview_id: c.pv, $engaged_ms: Math.round(engaged), $scroll_depth: depth }, undefined, true);
      engaged = 0;
    };
    const view = (type: string) => {
      if (here() === path && type !== 'back_forward_cache') return;
      report();
      if (path) c.moved();
      path = here();
      c.pv = uuid();
      depth = 0;
      c.page.trace = sample(newTrace(), c.o.tracesSampleRate);
      const props: Props = { $pageview_id: c.pv, $navigation_type: type };
      if (document.querySelector('[data-tasalio-404]')) props['$not_found'] = true;
      // With cookielessMode never nothing leaves before optIn(): the landing page view waits, as it was at load (spec section 17).
      if (c.consent !== 'granted' && c.o['cookielessMode'] === 'never') landing ??= [props, c.context(), now()];
      else track(c, '$pageview', props, undefined, true);
    };
    let landing: [props: Props, context: Props, at: number] | undefined;
    const land = (consent: unknown) => {
      if (consent !== 'granted' || !landing) return;
      const [props, context, timestamp] = landing;
      landing = undefined;
      track(c, '$pageview', props, { timestamp }, true, context);
    };
    c.view = view;
    const first = () => {
      const nav = performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined;
      view(nav?.type ?? 'navigate');
    };
    const prerendering = (document as { prerendering?: boolean }).prerendering;
    if (prerendering) document.addEventListener('prerenderingchange', first, { once: true });
    else if (visible()) queueMicrotask(() => path || first());
    const onVisible = () => {
      if (!visible()) return;
      if (!path && !prerendering) first();
      since = now();
    };
    document.addEventListener('visibilitychange', onVisible);
    const onScroll = () => {
      const h = document.documentElement.scrollHeight;
      if (h) depth = Math.max(depth, Math.min(100, Math.round(((scrollY + innerHeight) / h) * 100)));
    };
    addEventListener('scroll', onScroll, { passive: true });
    const onShow = (e: PageTransitionEvent) => e.persisted && view('back_forward_cache');
    addEventListener('pageshow', onShow);
    const off = [c.on('hide', report), c.on('consent', land), onNavigate(() => c.routed || view('route'))];
    return () => {
      off.forEach((f) => f());
      document.removeEventListener('visibilitychange', onVisible);
      removeEventListener('scroll', onScroll);
      removeEventListener('pageshow', onShow);
    };
  });

/** Noise filtering and debug ids for every capture, whether or not the global handlers are on. */
export function setupErrors(c: BrowserClient): void {
  if (!c.noise) installNoise(c);
}

/** `window` error and unhandled rejection handlers (spec section 7). */
export const errors = (): Integration =>
  integration('errors', (c) => {
    setupErrors(c);
    const E = Error as { stackTraceLimit?: number };
    if ((E.stackTraceLimit ?? 50) < 50) E.stackTraceLimit = 50;
    const onError = (e: ErrorEvent) => {
      if (!('message' in e)) return;
      const error = e.error ?? { name: 'Error', message: e.message || 'Unknown error', stack: e.filename ? `at ${e.filename}:${e.lineno}:${e.colno}` : '' };
      capture(c, error, { handled: false, mechanism: 'onerror' });
    };
    const onRejection = (e: PromiseRejectionEvent) => {
      const reason = 'reason' in e ? e.reason : isObj((e as unknown as CustomEvent).detail) ? ((e as unknown as CustomEvent).detail as Props)['reason'] : e;
      capture(c, reason, { handled: false, mechanism: 'onunhandledrejection' });
    };
    addEventListener('error', onError);
    addEventListener('unhandledrejection', onRejection);
    return () => {
      removeEventListener('error', onError);
      removeEventListener('unhandledrejection', onRejection);
    };
  });

/** Clicks, navigation, requests and console lines, kept for the next error. */
export const breadcrumbs = (): Integration =>
  integration('breadcrumbs', (c) => {
    const crumb = (b: Props) => addBreadcrumb(c, c.page, b);
    const onClick = (e: MouseEvent) => crumb({ category: 'ui.click', message: selector(e.target as Element) });
    document.addEventListener('click', onClick, true);
    let from = reducePath(location.pathname);
    const off = [
      onNavigate(() => {
        const to = reducePath(location.pathname);
        crumb({ category: 'navigation', data: { from, to } });
        from = to;
      }),
      onRequest((req) => {
        if (req.url.startsWith(c.o.host)) return;
        const url = reduceUrl(req.url);
        return { done: (status, ms) => crumb({ category: 'fetch', type: 'http', level: status === 0 || status >= 400 ? 'error' : 'info', data: { method: req.method, url, status_code: status, duration_ms: ms } }) };
      }),
    ];
    off.push(consoleCrumbs(c));
    return () => {
      off.forEach((f) => f());
      document.removeEventListener('click', onClick, true);
    };
  });

/** `traceparent` and `baggage` on requests to `tracePropagationTargets`, the page's origin by default (spec section 4.4). */
export const tracing = (): Integration =>
  integration('tracing', (c) =>
    onRequest((req) => {
      if (!propagates(req.url, c.targets, location.href)) return;
      const ids = c.actor();
      return {
        headers: {
          traceparent: traceparent(c.page.trace, hex(8)),
          baggage: baggage('', { device_id: ids.device_id, session_id: ids.session_id, replay_id: c.identified ? c.replayId : undefined }),
          ...(c.page.trace.ts ? { tracestate: c.page.trace.ts } : {}),
        },
      };
    }),
  );

/**
 * Clicks that mean something: `data-tasalio-event` markup, `$outbound_click` and `$download` when the
 * project asks for them, `$rageclick`, `$deadclick` and, opted in, `$autocapture`.
 */
export const clicks = (): Integration =>
  integration('clicks', (c) => {
    let recent: Array<[number, number, number, Element]> = [];
    let lastActivity = 0;
    const activity = () => void (lastActivity = now());
    // The page is watched for changes only in the second after a click that could be dead.
    const MO = unzoned<typeof MutationObserver | undefined>('MutationObserver');
    let observer: MutationObserver | undefined;
    let watching = 0;
    const watch = (t: number, report: () => void) => {
      if (!observer) (observer = new MO!(activity)).observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
      watching++;
      timer(() => {
        if (!--watching) observer = void observer?.disconnect();
        if (lastActivity < t) report();
      }, 1000);
    };
    addEventListener('scroll', activity, { capture: true, passive: true });
    document.addEventListener('selectionchange', activity);
    const offs = [onNavigate(activity), onRequest(() => void activity())];
    const onClick = (e: MouseEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (!target) return;
      const tagged = target.closest('[data-tasalio-event]');
      if (tagged) {
        const props: Props = {};
        for (const a of Array.from(tagged.attributes)) if (a.name.startsWith('data-tasalio-prop-')) props[a.name.slice(18)] = a.value;
        track(c, tagged.getAttribute('data-tasalio-event'), props);
      }
      const web = isObj(c.remote['web']) ? c.remote['web'] : {};
      const link = target.closest('a[href]') as HTMLAnchorElement | null;
      if (link && /^https?:/.test(link.href)) {
        const url = new URL(link.href);
        const $url = url.origin + url.pathname;
        if (web['file_downloads'] && (link.hasAttribute('download') || /\.(pdf|zip|gz|dmg|exe|msi|pkg|csv|xlsx?|docx?|pptx?|mp[34]|mov|apk|rar|7z|txt|json)$/i.test(url.pathname))) track(c, '$download', { $url }, undefined, true);
        else if (web['outbound_links'] && url.host !== location.host) track(c, '$outbound_click', { $url }, undefined, true);
      }
      const el = target.closest('a,button,input,select,textarea,label,[role=button],[onclick]') ?? target;
      const $selector = selector(el);
      const t = now();
      recent = recent.filter(([at, x, y, other]) => t - at < 1000 && other === el && Math.abs(x - e.clientX) < 30 && Math.abs(y - e.clientY) < 30);
      recent.push([t, e.clientX, e.clientY, el]);
      if (recent.length === 3) track(c, '$rageclick', { $selector, $text: text(el) }, undefined, true);
      if (c.o['autocapture'] && el !== target.ownerDocument.body) track(c, '$autocapture', { $selector, $event_type: 'click', $tag: el.tagName.toLowerCase() }, undefined, true);
      // Keyboard and scripted clicks (detail 0), new tabs and downloads change nothing on this page by design.
      const away = link && (link.target === '_blank' || link.hasAttribute('download'));
      if (typeof MO === 'function' && e.detail !== 0 && !away && el.matches('a,button,[role=button],input[type=submit],input[type=button]')) {
        watch(t, () => track(c, '$deadclick', { $selector, $text: text(el) }, undefined, true));
      }
    };
    document.addEventListener('click', onClick, true);
    return () => {
      observer?.disconnect();
      offs.forEach((f) => f());
      removeEventListener('scroll', activity, { capture: true });
      document.removeEventListener('selectionchange', activity);
      document.removeEventListener('click', onClick, true);
    };
  });
