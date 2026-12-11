import { track } from '@tasalio/core/client';
import type { Integration } from '@tasalio/core/options';
import { uuid, type Props } from '@tasalio/core/util';
import type { BrowserClient } from './client';

// The measurement follows Google's web-vitals library (thresholds, session windows, the p98 interaction,
// prerender and back/forward cache), cut to the attribution Tasalio sends.
type E = PerformanceEntry & Record<string, any>;
type Name = 'LCP' | 'INP' | 'CLS' | 'FCP' | 'TTFB';

const LIMITS: Record<Name, [number, number]> = { LCP: [2500, 4000], INP: [200, 500], CLS: [0.1, 0.25], FCP: [1800, 3000], TTFB: [800, 1800] };
const round = (n: number | undefined) => (typeof n === 'number' ? Math.round(n * 1000) / 1000 : undefined);
const bare = (url: unknown) => String(url ?? '').split(/[?#]/)[0];
const last = <T>(list: T[], ok: (x: T) => boolean): T | undefined => {
  for (let i = list.length - 1; i >= 0; i--) if (ok(list[i]!)) return list[i];
  return undefined;
};

/** `html>body>main>button.buy`, at most 100 characters, stopping at an id. */
export function selector(node: any): string {
  let sel = '';
  try {
    while (node?.nodeType !== 9) {
      const part = node.id ? `#${node.id}` : [node.nodeType === 1 ? node.nodeName.toLowerCase() : node.nodeName.toUpperCase().replace(/^#/, ''), ...Array.from<string>(node.classList ?? []).sort()].join('.');
      if (sel.length + part.length > 99) return sel || part;
      sel = sel ? `${part}>${sel}` : part;
      if (node.id) break;
      node = node.parentNode;
    }
  } catch {
    // a detached or foreign node keeps what was read
  }
  return sel;
}

function observe(type: string, fn: (list: E[]) => void, options: Props = {}): PerformanceObserver | undefined {
  try {
    if (!PerformanceObserver.supportedEntryTypes.includes(type)) return undefined;
    const po = new PerformanceObserver((list) => queueMicrotask(() => fn(list.getEntries() as E[])));
    po.observe({ type, buffered: true, ...options });
    return po;
  } catch {
    return undefined;
  }
}

/** `$web_vital` for LCP, INP, CLS, FCP and TTFB, with what caused each (api.md section 5.6). */
export const webVitals = (): Integration => ({
  name: 'webVitals',
  setup: ((c: BrowserClient) => {
    if (typeof PerformanceObserver !== 'function') return;
    const nav = (): E | undefined => {
      const n = performance.getEntriesByType('navigation')[0] as E | undefined;
      return n && n['responseStart'] > 0 && n['responseStart'] < performance.now() ? n : undefined;
    };
    const activation = () => nav()?.['activationStart'] ?? 0;
    const doc = document as Document & { prerendering?: boolean; wasDiscarded?: boolean };
    let restored = false;
    const hiddenOnLoad = () => (document.visibilityState === 'hidden' && !doc.prerendering ? 0 : Infinity);
    let hiddenAt = (doc.prerendering ? undefined : (performance.getEntriesByType('visibility-state') as E[]).find((e) => e.name === 'hidden' && e.startTime >= activation())?.startTime) ?? hiddenOnLoad();
    const onHidden: (() => void)[] = [];
    const onRestore: ((e: PageTransitionEvent) => void)[] = [restore];
    const visibility = (e: Event) => {
      if (document.visibilityState !== 'hidden') return;
      if (e.type === 'visibilitychange') onHidden.forEach((f) => f());
      if (!Number.isFinite(hiddenAt)) hiddenAt = e.type === 'visibilitychange' ? e.timeStamp : 0;
    };
    addEventListener('visibilitychange', visibility, true);
    addEventListener('prerenderingchange', visibility, true);
    addEventListener('pageshow', (e) => e.persisted && onRestore.forEach((f) => f(e)), true);
    function restore() {
      restored = true;
      setTimeout(() => (hiddenAt = hiddenOnLoad()));
    }
    const navigationType = () => {
      const n = nav();
      return restored ? 'back-forward-cache' : !n ? 'navigate' : doc.prerendering || activation() > 0 ? 'prerender' : doc.wasDiscarded ? 'restore' : String(n['type'] ?? 'navigate').replace(/_/g, '-');
    };
    const later = (fn: () => void) => requestAnimationFrame(() => requestAnimationFrame(fn));
    const active = (fn: () => void) => (doc.prerendering ? addEventListener('prerenderingchange', fn, { capture: true, once: true }) : fn());

    /** One metric: reported when its value changed since the last report, under one id per navigation. */
    const metric = (name: Name) => {
      let id = '';
      let type = '';
      let last: number | undefined;
      const m = {
        value: -1,
        reset(value = -1) {
          id = uuid();
          type = navigationType();
          last = undefined;
          m.value = value;
        },
        send(props: Props = {}) {
          if (m.value < 0 || m.value === last) return;
          last = m.value;
          const [good, poor] = LIMITS[name];
          const $rating = m.value > poor ? 'poor' : m.value > good ? 'needs-improvement' : 'good';
          // A tab asleep for a quarter of an hour, or a shift no layout makes, is a broken reading.
          if (m.value >= 900_000 || (name === 'CLS' && m.value > 100)) return void c.d?.count('invalid', 'event');
          // The vital belongs to the page that loaded, whatever route is on screen when it is sent.
          track(c, '$web_vital', { $metric: name, $value: round(m.value), $rating, $metric_id: id, $navigation_type: type, ...props }, undefined, 'web', c.first);
        },
      };
      m.reset();
      return m;
    };

    const ttfb = metric('TTFB');
    const ready = (): unknown => (doc.prerendering ? active(ready) : document.readyState !== 'complete' ? addEventListener('load', ready, true) : setTimeout(() => {
      const n = nav();
      if (!n) return;
      ttfb.value = Math.max(n['responseStart'] - activation(), 0);
      ttfb.send();
      onRestore.push(() => (ttfb.reset(0), ttfb.send()));
    }));
    ready();

    const lcp = metric('LCP');
    const fcp = metric('FCP');
    const resources: E[] = [];
    observe('resource', (list) => {
      resources.push(...list);
      if (resources.length > 50) resources.splice(0, resources.length - 50);
    });
    active(() => {
      let lcpEntry: E | undefined;
      let target: string | undefined;
      const sendLcp = () => {
        const e = lcpEntry;
        const n = nav();
        let first = 0;
        let request = 0;
        let response = 0;
        if (e && n) {
          const start = n['activationStart'] ?? 0;
          const own = (r: E) => r.name === e['url'] && (r['requestStart'] || r.startTime) <= e.startTime;
          const res = e['url'] ? (last(resources, own) ?? last(performance.getEntriesByType('resource') as E[], own)) : undefined;
          first = Math.max(0, n['responseStart'] - start);
          request = Math.max(first, res ? (res['requestStart'] || res.startTime) - start : 0);
          response = Math.min(lcp.value, Math.max(request, res ? res['responseEnd'] - start : 0));
        }
        lcp.send({ $element: e && target, $url: bare(e?.['url']), $ttfb: round(first), $load_delay: round(request - first), $load_duration: round(response - request), $render_delay: round(lcp.value - response) });
      };
      let final = false;
      const po = observe('largest-contentful-paint', (list) => {
        const e = list[list.length - 1];
        if (!e || e.startTime >= hiddenAt) return;
        lcpEntry = e;
        target = e['element'] ? selector(e['element']) : e['id'] ? `#${e['id']}` : undefined;
        lcp.value = Math.max(e.startTime - activation(), 0);
      });
      const finish = (e: Event) => {
        if (!e.isTrusted || final || !po) return;
        final = true;
        po.disconnect();
        for (const t of ['keydown', 'click', 'visibilitychange']) removeEventListener(t, finish, true);
        if (document.visibilityState === 'hidden') sendLcp();
        else setTimeout(sendLcp);
      };
      if (po) for (const t of ['keydown', 'click', 'visibilitychange']) addEventListener(t, finish, true);

      let fcpDone = false;
      const paint = observe('paint', (list) => {
        for (const e of list) {
          if (e.name !== 'first-contentful-paint') continue;
          paint?.disconnect();
          if (e.startTime >= hiddenAt) continue;
          fcp.value = Math.max(e.startTime - activation(), 0);
          fcp.send();
          if (!fcpDone) (fcpDone = true), cls();
        }
      });
      onRestore.push((ev) => {
        for (const [m, after] of [[lcp, () => ((final = true), (lcpEntry = undefined), sendLcp())], [fcp, () => fcp.send()]] as const) {
          m.reset();
          later(() => ((m.value = performance.now() - ev.timeStamp), after()));
        }
      });
      inp();
    });

    function cls() {
      const m = metric('CLS');
      m.value = 0;
      let session: E[] = [];
      let value = 0;
      let worst: E[] = [];
      const targets = new WeakMap<object, string>();
      const source = (e: E) => (e['sources'] as E[] | undefined)?.find((s) => s['node']?.nodeType === 1) ?? e['sources']?.[0];
      const add = (list: E[]) => {
        for (const e of list) {
          if (e['hadRecentInput']) continue;
          const first = session[0];
          const prev = session[session.length - 1];
          if (value && first && prev && e.startTime - prev.startTime < 1000 && e.startTime - first.startTime < 5000) value += e['value'], session.push(e);
          else (value = e['value']), (session = [e]);
          const s = source(e);
          if (s?.['node']) targets.set(s, selector(s['node']));
          if (value > m.value) (m.value = value), (worst = session.slice());
        }
      };
      const report = () => {
        const largest = worst.length ? worst.reduce((a, b) => (a['value'] > b['value'] ? a : b)) : undefined;
        const s = largest && source(largest);
        m.send({ $element: s ? targets.get(s) : undefined });
      };
      const po = observe('layout-shift', add);
      if (!po) return;
      onHidden.push(() => (add(po.takeRecords() as E[]), report()));
      onRestore.push(() => {
        m.reset(0);
        value = 0;
        worst = [];
      });
    }

    function inp() {
      if (!('PerformanceEventTiming' in globalThis && 'interactionId' in PerformanceEventTiming.prototype)) return;
      const m = metric('INP');
      type Group = { startTime: number; processingStart: number; processingEnd: number; render: number };
      type Interaction = { id: number; entries: E[]; latency: number; target?: string };
      let longest: Interaction[] = [];
      const byId = new Map<number, Interaction>();
      let groups: Group[] = [];
      let frames: E[] = [];
      const groupOf = new WeakMap<E, Group>();
      let latestEnd = 0;
      let lo = Infinity;
      let hi = 0;
      let base = 0;
      const counted = 'interactionCount' in performance;
      const count = () => (counted ? (performance as { interactionCount?: number }).interactionCount ?? 0 : hi ? (hi - lo) / 7 + 1 : 0);
      if (!counted) observe('event', (list) => list.forEach((e) => e['interactionId'] && ((lo = Math.min(lo, e['interactionId'])), (hi = Math.max(hi, e['interactionId'])))), { durationThreshold: 0 });
      const group = (e: E) => {
        const render = e.startTime + e.duration;
        latestEnd = Math.max(latestEnd, e['processingEnd']);
        let g = last(groups, (x) => Math.abs(render - x.render) <= 8);
        if (g) Object.assign(g, { startTime: Math.min(e.startTime, g.startTime), processingStart: Math.min(e['processingStart'], g.processingStart), processingEnd: Math.max(e['processingEnd'], g.processingEnd) });
        else groups.push((g = { startTime: e.startTime, processingStart: e['processingStart'], processingEnd: e['processingEnd'], render }));
        if (e['interactionId']) groupOf.set(e, g);
      };
      const intersecting = (start: number, end: number) => frames.filter((f) => f.startTime + f.duration >= start && f.startTime <= end);
      const prune = () => {
        const keep = new Set(longest.map((i) => groupOf.get(i.entries[0]!)));
        groups = groups.filter((g, i) => i >= groups.length - 10 || keep.has(g));
        const used = new Set(groups.flatMap((g) => intersecting(g.startTime, g.processingEnd)));
        frames = frames.filter((f, i) => used.has(f) || (i >= frames.length - 10 && f.startTime > latestEnd));
      };
      const add = (list: E[]) => {
        for (const e of list) {
          group(e);
          const id = e['interactionId'];
          if (!id && e.entryType !== 'first-input') continue;
          let it = byId.get(id);
          if (!it && longest.length >= 10 && e.duration <= longest[longest.length - 1]!.latency) continue;
          if (!it) byId.set(id, (it = { id, entries: [e], latency: e.duration })), longest.push(it);
          else if (e.duration > it.latency) (it.entries = [e]), (it.latency = e.duration);
          else if (e.duration === it.latency && e.startTime === it.entries[0]!.startTime) it.entries.push(e);
          longest.sort((a, b) => b.latency - a.latency);
          for (const gone of longest.splice(10)) byId.delete(gone.id);
          const node = it.entries.find((x) => x['target'])?.['target'];
          it.target ??= node ? selector(node) : undefined;
        }
        const top = longest[Math.min(longest.length - 1, Math.floor((count() - base) / 50))];
        if (top) m.value = top.latency;
        prune();
      };
      const report = () => {
        const top = longest[Math.min(longest.length - 1, Math.floor((count() - base) / 50))];
        const first = top?.entries[0];
        const g = first && groupOf.get(first);
        if (!first || !g) return m.send({ $input_delay: 0, $processing: 0, $presentation_delay: round(m.value) });
        const start = Math.max(g.processingStart, first.startTime);
        const paint = Math.max(first.startTime + first.duration, start);
        const end = Math.min(g.processingEnd, paint);
        let script: E | undefined;
        let longestMs = 0;
        for (const f of intersecting(first.startTime, end))
          for (const s of (f['scripts'] ?? []) as E[]) {
            const ms = s.startTime + s.duration - Math.max(first.startTime, s.startTime);
            if (s.startTime + s.duration >= first.startTime && ms > longestMs) (longestMs = ms), (script = s);
          }
        m.send({
          $element: top.target,
          $interaction_type: first.name.startsWith('key') ? 'keyboard' : 'pointer',
          $input_delay: round(start - first.startTime),
          $processing: round(end - start),
          $presentation_delay: round(paint - end),
          $script: script ? `${script['invoker'] ?? ''} ${bare(script['sourceURL'])}`.trim() : undefined,
        });
      };
      observe('long-animation-frame', (list) => (frames.push(...list), prune()));
      const po = observe('event', add, { durationThreshold: 40 });
      observe('first-input', add);
      if (!po) return;
      onHidden.push(() => (add(po.takeRecords() as E[]), report()));
      onRestore.push(() => {
        base = count();
        longest = [];
        byId.clear();
        m.reset();
      });
    }
  }) as Integration['setup'],
});
