import { track } from '@tasalio/core/client';
import { capture, installNoise, parseStack, type Exception } from '@tasalio/core/errors';
import type { Integration } from '@tasalio/core/options';
import { newTrace } from '@tasalio/core/scope';
import { baggage, propagates, sample, traceparent } from '@tasalio/core/trace';
import { cut, hex, isObj, now, str, uuid, type Props } from '@tasalio/core/util';
import type { BrowserClient } from './client';
import { onNavigate, onRequest } from '@tasalio/core/patch';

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
      if (location.pathname === path && type !== 'back_forward_cache') return;
      report();
      path = location.pathname;
      c.pv = uuid();
      depth = 0;
      c.page.trace = sample(newTrace(), c.o.tracesSampleRate);
      const props: Props = { $pageview_id: c.pv, $navigation_type: type };
      if (document.querySelector('[data-tasalio-404]')) props['$not_found'] = true;
      track(c, '$pageview', props, undefined, true);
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
    const off = [c.on('hide', report), onNavigate(() => c.routed || view('route'))];
    return () => {
      off.forEach((f) => f());
      document.removeEventListener('visibilitychange', onVisible);
      removeEventListener('scroll', onScroll);
      removeEventListener('pageshow', onShow);
    };
  });

/** Noise filtering and debug ids for every capture, whether or not the global handlers are on. */
export function setupErrors(c: BrowserClient): void {
  if (c.noise) return;
  installNoise(c);
  let cache: Map<string, string> | undefined;
  let size = -1;
  c.on('frames', (list) => {
    const registry = { ...(globalThis as Props)['_sentryDebugIds'] as Props, ...(globalThis as Props)['_tasalioDebugIds'] as Props };
    const keys = Object.keys(registry);
    if (!keys.length) return;
    if (!cache || keys.length !== size) {
      cache = new Map();
      size = keys.length;
      for (const k of keys) {
        const file = parseStack(k).pop()?.file;
        if (file && typeof registry[k] === 'string') cache.set(file, registry[k] as string);
      }
    }
    for (const e of list as Exception[]) for (const f of e.stack) if (cache.has(f.file)) f.debug_id = cache.get(f.file)!.slice(0, 64);
  });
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
    const crumb = (b: Props) => c.page.addBreadcrumb(b);
    const onClick = (e: MouseEvent) => crumb({ category: 'ui.click', message: selector(e.target as Element) });
    document.addEventListener('click', onClick, true);
    let from = location.pathname;
    const off = [
      onNavigate(() => {
        crumb({ category: 'navigation', data: { from, to: location.pathname } });
        from = location.pathname;
      }),
      onRequest((req) => {
        if (req.url.startsWith(c.o.host)) return;
        const url = req.url.split(/[?#]/)[0];
        return { done: (status, ms) => crumb({ category: 'fetch', type: 'http', level: status === 0 || status >= 400 ? 'error' : 'info', data: { method: req.method, url, status_code: status, duration_ms: ms } }) };
      }),
    ];
    const levels = ['debug', 'info', 'log', 'warn', 'error'] as const;
    const originals: Partial<Record<(typeof levels)[number], (...a: unknown[]) => void>> = {};
    for (const level of levels) {
      const original = console[level];
      if (typeof original !== 'function') continue;
      try {
        console[level] = function (this: unknown, ...args: unknown[]) {
          try {
            crumb({ category: 'console', level: level === 'warn' ? 'warning' : level === 'log' ? 'info' : level, message: args.map((a) => (typeof a === 'string' ? a : (() => { try { return JSON.stringify(a); } catch { return str(a); } })())).join(' ') });
          } catch {
            // a line we cannot read is not worth breaking the console for
          }
          return original.apply(this, args);
        };
        originals[level] = original;
      } catch {
        // a frozen console stays as it is
      }
    }
    return () => {
      off.forEach((f) => f());
      document.removeEventListener('click', onClick, true);
      for (const [level, fn] of Object.entries(originals)) console[level as 'log'] = fn;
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
    const observer = typeof MutationObserver === 'function' ? new MutationObserver(activity) : undefined;
    observer?.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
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
      if (observer && el.matches('a,button,[role=button],input[type=submit],input[type=button]')) {
        setTimeout(() => lastActivity < t && track(c, '$deadclick', { $selector, $text: text(el) }, undefined, true), 1000);
      }
    };
    document.addEventListener('click', onClick, true);
    return () => {
      observer?.disconnect();
      offs.forEach((f) => f());
      document.removeEventListener('click', onClick, true);
    };
  });
