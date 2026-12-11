import { track } from '@tasalio/core/client';
import { capture, errorLike, installNoise } from '@tasalio/core/errors';
import { reducePath, reduceUrl } from '@tasalio/core/normalize';
import type { Integration } from '@tasalio/core/options';
import { luhn } from '@tasalio/core/redact';
import { addBreadcrumb } from '@tasalio/core/scope';
import { baggage, propagates, traceparent } from '@tasalio/core/trace';
import { consoleCrumbs } from '@tasalio/core/scope';
import { onNavigate, onRequest, unzoned } from '@tasalio/core/patch';
import { attempt, cut, isObj, now, str, timer, uuid, type Props } from '@tasalio/core/util';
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

const waiting = new Set<() => void>();
/**
 * Runs `fn` after the next paint, so an input handler costs the interaction nothing (spec section 27), or at once
 * when the page is hidden and paints no more. `painted` runs what still waits now, as a page on its way out must.
 */
function afterPaint(fn: () => void): () => void {
  const go = () => void (waiting.delete(go) && fn());
  waiting.add(go);
  if (visible() && typeof requestAnimationFrame === 'function') requestAnimationFrame(() => timer(go, 0));
  else timer(go, 0);
  return go;
}
const painted = () => waiting.forEach((go) => go());

/** What replay masks, a click's text leaves out too: `tsl-mask`, form fields, and `mask_all_text` and `mask_selectors` from the project. */
function masked(c: BrowserClient, el: Element): boolean {
  if (el.closest('.tsl-mask,.tsl-block,input,textarea,select,[contenteditable]')) return true;
  const r = isObj(c.remote['replay']) ? c.remote['replay'] : {};
  if (r['mask_all_text'] === true) return !el.closest('.tsl-unmask');
  const list = Array.isArray(r['mask_selectors']) ? r['mask_selectors'].join(',') : '';
  // A selector the browser cannot read hides the text.
  return list !== '' && attempt(() => !!el.closest(list), true);
}
function text(c: BrowserClient, el: Element): string {
  if (masked(c, el)) return '';
  const s = cut(((el as HTMLElement).innerText ?? '').trim().replace(/\s+/g, ' '), 100);
  return /^[\d\s-]+$/.test(s) && luhn(s) ? '' : s;
}
/** Steppers, pagers and number fields are made to be pressed again and again. */
const repeats = (el: Element): boolean => {
  const label = `${el.getAttribute('aria-label') ?? ''} ${(el.textContent ?? '').trim().slice(0, 20)}`;
  return el.matches('input[type=number],input[type=range],[role=spinbutton],[role=slider],[rel=next],[rel=prev]') || /^ [+\-−‹›<>«»▲▼]$|next|prev|increase|decrease|increment|decrement/i.test(label);
};

/** `$pageview` per page and route change, `$engagement` on hide and leave (api.md section 5.6). */
export const pageviews = (): Integration =>
  integration('pageviews', (c) => {
    let path = '';
    /** The context of the page in view. */
    let shown: Props | undefined;
    let engaged = 0;
    let since = 0;
    let depth = 0;
    const tick = () => {
      if (since) engaged += now() - since;
      since = visible() ? now() : 0;
    };
    const report = () => {
      painted();
      tick();
      // The page being left: by now a route change has put the next one's address in `location`.
      if (c.pv && engaged > 0) track(c, '$engagement', { $pageview_id: c.pv, $engaged_ms: Math.round(engaged), $scroll_depth: depth }, undefined, 'web', shown);
      engaged = 0;
    };
    const view = (type: string) => {
      if (here() === path && type !== 'back_forward_cache') return;
      report();
      const firstView = !path;
      if (!firstView) c.moved(str(shown?.['$current_url'] ?? ''));
      path = here();
      c.pv = uuid();
      if (type !== 'route') c.first = undefined;
      c.first ??= c.context();
      depth = 0;
      // The first view continues the trace the page started with, a server-rendered one included.
      if (!firstView) c.retrace();
      shown = { ...c.context(), $route: c.page.route };
      const seen: Seen = [{ $pageview_id: c.pv, $navigation_type: type }, shown, now()];
      // A router renders the page after the route changes: its 404 mark is there once the page has painted.
      afterPaint(() => {
        if (document.querySelector('[data-tasalio-404]')) seen[0]['$not_found'] = true;
        // With cookielessMode never nothing leaves before optIn(): the landing page view waits, as it was at load (spec section 17).
        if (c.consent !== 'granted' && c.o['cookielessMode'] === 'never') landing ??= seen;
        else send(seen);
      });
    };
    type Seen = [props: Props, context: Props, at: number];
    const send = ([props, context, timestamp]: Seen) => track(c, '$pageview', props, { timestamp }, 'web', context);
    let landing: Seen | undefined;
    const land = (consent: unknown) => {
      if (consent !== 'granted' || !landing) return;
      send(landing);
      landing = undefined;
    };
    c.view = view;
    const first = () => {
      const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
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
    // A scroll event only asks for one reading after the next paint: layout is never read in the handler.
    let measure: (() => void) | undefined;
    const onScroll = () => {
      measure ??= afterPaint(() => {
        measure = undefined;
        const h = document.documentElement.scrollHeight;
        if (h) depth = Math.max(depth, Math.min(100, Math.round(((scrollY + innerHeight) / h) * 100)));
      });
    };
    addEventListener('scroll', onScroll, { passive: true });
    const onShow = (e: PageTransitionEvent) => e.persisted && view('back_forward_cache');
    addEventListener('pageshow', onShow);
    const off = [c.on('hide', report), c.on('flush', painted), c.on('consent', land), onNavigate(() => c.routed || view('route'))];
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
      // A thrown string or object has no stack of its own: where the browser says it was thrown is its frame.
      const error = errorLike(e.error) ? e.error : { name: 'Error', message: e.message || 'Unknown error', stack: e.filename ? `at ${e.filename}:${e.lineno}:${e.colno}` : '' };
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
        // The trace the request carried, which a route change before it ends does not change.
        const trace = c.has('tracing') && propagates(req.url, c.targets, location.href) ? { trace_id: c.page.trace.t } : {};
        return { done: (status, ms) => crumb({ category: 'fetch', type: 'http', level: status === 0 || status >= 400 ? 'error' : 'info', data: { method: req.method, url, status_code: status, duration_ms: ms, ...trace } }) };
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
      const ids = c.who(false);
      const bag = baggage({ device_id: ids.device_id, session_id: ids.session_id, replay_id: c.identified ? c.replayId : undefined });
      return { headers: { traceparent: traceparent(c.page.trace), ...(bag ? { baggage: bag } : {}), ...(c.page.trace.ts ? { tracestate: c.page.trace.ts } : {}) } };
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
    const MO = unzoned<typeof MutationObserver | undefined>('MutationObserver');
    const CHANGES = { childList: true, subtree: true, attributes: true, characterData: true };
    const watchers = new Set<MutationObserver>();
    /** The page, and the open shadow roots around `el`, are watched for 2.5 seconds or until the first change. */
    const watch = (el: Element, t: number, report: () => void) => {
      const o = new MO!(() => (activity(), o.disconnect(), watchers.delete(o)));
      watchers.add(o);
      o.observe(document.documentElement, CHANGES);
      for (let root = el.getRootNode(); root instanceof ShadowRoot; root = root.host.getRootNode()) o.observe(root, CHANGES);
      timer(() => {
        o.disconnect();
        if (watchers.delete(o) && lastActivity < t) report();
      }, 2500);
    };
    addEventListener('scroll', activity, { capture: true, passive: true });
    const quiet: [EventTarget, string][] = [[document, 'selectionchange'], [document, 'visibilitychange'], [globalThis, 'blur'], [globalThis, 'pagehide']];
    for (const [on, type] of quiet) on.addEventListener(type, activity);
    const offs = [onNavigate(activity), onRequest(() => void activity()), c.on('hide', painted)];
    const onClick = (e: MouseEvent) => {
      const first = e.composedPath()[0] ?? e.target;
      const target = first instanceof Element ? first : null;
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
        if (web['file_downloads'] && (link.hasAttribute('download') || /\.(pdf|zip|gz|dmg|exe|msi|pkg|csv|xlsx?|docx?|pptx?|mp[34]|mov|apk|rar|7z|txt|json)$/i.test(url.pathname))) track(c, '$download', { $url }, undefined, 'web');
        else if (web['outbound_links'] && url.host !== location.host) track(c, '$outbound_click', { $url }, undefined, 'web');
      }
      if (target.closest('.tsl-no-capture,.tsl-block')) return;
      const el = target.closest('a,button,input,select,textarea,label,[role=button],[onclick]') ?? target;
      const t = now();
      // A held Enter key or a scripted click (detail 0) is nobody's frustration, nor is a triple click that selects text.
      const real = e.detail !== 0;
      recent = real ? recent.filter(([at, x, y, other]) => t - at < 1000 && other === el && Math.abs(x - e.clientX) < 30 && Math.abs(y - e.clientY) < 30) : [];
      if (real) recent.push([t, e.clientX, e.clientY, el]);
      const rage = recent.length === 3;
      const auto = c.o['autocapture'] && el !== target.ownerDocument.body;
      // The selector and the text are read after the paint this click is waiting for.
      if (rage || auto)
        afterPaint(() => {
          if (rage && !repeats(el) && !String(getSelection() ?? '')) track(c, '$rageclick', { $selector: selector(el), $text: text(c, el) }, { timestamp: t }, true);
          if (auto) track(c, '$autocapture', { $selector: selector(el), $event_type: 'click', $tag: el.tagName.toLowerCase() }, { timestamp: t }, true);
        });
      // By design nothing changes on this page for a keyboard or modifier click, a link that leaves the document or a native form submit.
      const leaves = link && (link.origin !== location.origin || (link.target !== '' && link.target !== '_self') || link.hasAttribute('download') || !/^https?:/.test(link.href));
      const submits = !!(el as HTMLButtonElement).form && /^(submit|image)$/.test((el as HTMLButtonElement).type);
      if (typeof MO === 'function' && real && !leaves && !submits && !(e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) && el.matches('a,button,[role=button],input[type=submit],input[type=button]')) {
        watch(el, t, () => track(c, '$deadclick', { $selector: selector(el), $text: text(c, el) }, { timestamp: t }, true));
      }
    };
    document.addEventListener('click', onClick, true);
    return () => {
      watchers.forEach((o) => o.disconnect());
      offs.forEach((f) => f());
      removeEventListener('scroll', activity, { capture: true });
      for (const [on, type] of quiet) on.removeEventListener(type, activity);
      document.removeEventListener('click', onClick, true);
    };
  });
