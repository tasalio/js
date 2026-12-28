import { track } from '@tasalio/core/client';
import { remoteConfig, UNREAD } from '@tasalio/core/config';
import { DEVICE_DEFAULTS, DeviceClient, type DeviceOptions, type Saved } from '@tasalio/core/device';
import type { Entry } from '@tasalio/core/dispatcher';
import { BOTS } from '@tasalio/core/limits';
import { reducePage, reduceUrl } from '@tasalio/core/normalize';
import { gzip, post, type Fetch } from '@tasalio/core/http';
import type { Integration } from '@tasalio/core/options';
import { nativeFetch } from '@tasalio/core/patch';
import { parseTraceparent } from '@tasalio/core/trace';
import { validId } from '@tasalio/core/traits';
import { attempt, cut, fnv, hex, now, str, timer, uuid, type Props } from '@tasalio/core/util';
import { batch, decide, peek as stored, stores, type Persistence } from './storage';
import { VERSION } from './version';

export type { Consent } from '@tasalio/core/device';

export interface BrowserOptions extends DeviceOptions {
  /** Where identity lives. Default `localStorage+cookie`. */
  persistence?: Persistence;
  /** Treat Global Privacy Control and Do Not Track as `denied`. */
  respectDoNotTrack?: boolean;
  /** Share the identity cookies with every subdomain of the site. */
  crossSubdomainCookie?: boolean;
  /** Send `$autocapture` for clicks on links, buttons and form controls. Default `false`. */
  autocapture?: boolean;
  /** Drop events from crawlers and automated browsers (errors are kept). Default `true`. */
  filterBots?: boolean;
  /** User-Agent substrings added to the built-in crawler list. */
  botUserAgents?: string[];
  /** Rewrites the page URL every record carries, after the SDK reduced it; return it unchanged to keep it. */
  pageUrl?: (url: string) => string;
  /** `false` never sends console lines as logs, even once the project keeps them. */
  logs?: boolean;
}

const SCHEMA = { respectDoNotTrack: 'b', crossSubdomainCookie: 'b', autocapture: 'b', pageUrl: 'f' } as const;

/** The page's address, reduced (spec section 19.4): origin and path without tokens and emails, plus the route of a hash router (`#/users/42`). */
export const here = (): string => reduceUrl(location.origin + location.pathname, reducePage) + (/^#!?\//.test(location.hash) ? `#${reducePage(location.hash.slice(1))}` : '');

/** At most 255 UTF-8 bytes, ingest's limit for a context string, never ending inside a character or a %XX escape. */
const fit = (s: string): string => {
  const out = cut(s, 255);
  return out === s ? s : out.replace(/%[\da-f]?$/i, '');
};

/** One page's client: persisted identity, consent, the page scope and a queue that survives a reload. */
export class BrowserClient extends DeviceClient {
  /** The current `$pageview_id`. */
  pv = '';
  /** The context of the document's first page view, which its web vitals carry. */
  first?: Props;
  remote: Props = UNREAD;
  /** Set by the pageviews integration; router integrations call it once a route resolves. */
  view?: (type: string) => void;
  /** A router integration owns page views, so history changes alone do not send them. */
  routed = false;
  fetch!: Fetch;
  /** This tab's id, kept for its reloads and new for a duplicated tab. */
  tab = '';
  private dnt = false;
  /** What a page exit may still send (spec section 15.2). */
  private room = 49_152;
  private saving?: ReturnType<typeof setTimeout>;
  private ignored = false;
  private zone?: string;
  private bot = false;
  /** The page context as last built, and the address it was built for. */
  private ctx: [href: string, context: Props] = ['', {}];
  /** The page before this one, for `$referrer` after a route change. */
  previous = '';

  constructor(options: unknown, defaults: Integration[]) {
    super(options, 'tasalio-browser', VERSION, true, SCHEMA, {
      ...DEVICE_DEFAULTS, persistence: 'localStorage+cookie', filterBots: true, botUserAgents: [] as string[], maxBatchSize: 100,
    });
    if (!this.d || typeof window === 'undefined') {
      this.d = undefined;
      return;
    }
    this.fetch = (this.o.transport as Fetch | undefined) ?? nativeFetch();
    this.dnt = !!(this.o['respectDoNotTrack'] && ((navigator as { globalPrivacyControl?: boolean }).globalPrivacyControl || navigator.doNotTrack === '1'));
    const ua = attempt(() => navigator.userAgent.toLowerCase(), '');
    const bots = [...BOTS, ...(Array.isArray(this.o['botUserAgents']) ? (this.o['botUserAgents'] as unknown[]) : [])];
    this.bot = !!this.o['filterBots'] && (!!navigator.webdriver || bots.some((b) => typeof b === 'string' && b && ua.includes(b.toLowerCase())));
    if (this.bot) this.log.warn('a crawler or an automated browser: no events are sent, errors still are');
    const meta = (name: string) => document.querySelector(`meta[name=${name}]`)?.getAttribute('content') ?? '';
    const parent = parseTraceparent(meta('traceparent'));
    const id = (k: string) => validId(attempt(() => decodeURIComponent(new RegExp(`tasalio\\.${k}=([^,;]*)`).exec(meta('baggage'))?.[1] ?? ''), ''));
    this.seed = { trace: parent && { ...parent, s: hex(8), p: parent.s }, device: id('device_id'), session: id('session_id') };
    batch(() => {
      this.begin(this.dnt ? '0' : stored('tsl_consent'));
      this.ignored = !!stored('tsl_ignore');
    });
    // Cookies change without an event: coming back to the page is when another tab may have changed them.
    addEventListener('visibilitychange', () => (document.visibilityState === 'hidden' ? this.hidden() : (this.stale(), this.d?.online())));
    addEventListener('focus', () => this.stale());
    addEventListener('pagehide', () => (this.hide(), attempt(() => sessionStorage.removeItem('tsl_tab_open'), undefined)));
    addEventListener('pageshow', (e) => e.persisted && (this.mark(), this.stale(), this.props(), this.d?.online()));
    addEventListener('storage', (e) => {
      this.stale();
      if (e.key === 'tsl_props' || e.key === null) this.props();
    });
    addEventListener('online', () => this.d?.online());
    this.ready = remoteConfig(this, (url) => this.fetch(this.keyed(url), { credentials: 'omit', referrerPolicy: 'strict-origin' })).then((body) => void (this.remote = body));
    this.d.gate = this.ready;
    this.start(defaults);
  }

  active(): boolean {
    return document.visibilityState !== 'hidden';
  }

  peek(key: string): string | null | undefined {
    return this.dnt ? undefined : stored(key);
  }

  stores() {
    return stores(this.o['persistence'] as Persistence, this.o['crossSubdomainCookie'] as boolean);
  }

  sync(): void {
    batch(() => {
      super.sync();
      this.ignored = !!stored('tsl_ignore');
    });
  }

  allowed(kind: 'event' | 'error'): boolean {
    if (!super.allowed(kind)) return false;
    if (kind === 'error' || !(this.ignored || this.bot)) return true;
    this.d?.count('event_processor', 'event');
    return false;
  }

  decided(value: '0' | '1'): void {
    if (this.s) this.s.ids.set('tsl_consent', value);
    else decide(this.o['persistence'] as Persistence, value);
  }

  /** The page URL records carry: reduced, then through the app's `pageUrl`, whose failure costs only its change. */
  url(): string {
    const url = here();
    const hook = this.o['pageUrl'];
    if (typeof hook !== 'function') return url;
    try {
      const out = (hook as (u: string) => unknown)(url);
      return typeof out === 'string' ? out : url;
    } catch (error) {
      this.log.warn(`pageUrl threw; the SDK's own URL is used: ${str(error)}`, 'pageUrl');
      return url;
    }
  }

  /** A router resolved a route: a page view of type `route`, grouped by `template` (such as `/users/:id`). */
  navigated(template: string | undefined): void {
    this.routed = true;
    this.page.route = template || undefined;
    if (this.view) this.view('route');
    else track(this, '$pageview', {}, undefined, 'web');
  }

  /** A route change: the page left becomes the next one's `$referrer` (spec section 8). */
  moved(from: string): void {
    this.previous = from;
    this.ctx = ['', {}];
  }

  /** Built once per address, not per record: the referrer, the campaign and the time zone do not change under a page. */
  context(): Props {
    if (this.ctx[0] !== location.href) {
      const out: Props = { $current_url: this.url() };
      try {
        const referrer = this.previous || document.referrer;
        if (referrer) {
          const ref = new URL(referrer);
          out['$referrer'] = this.previous || reduceUrl(ref.origin + ref.pathname, reducePage);
          out['$referring_domain'] = ref.hostname;
        }
        new URLSearchParams(location.search).forEach((v, k) => {
          if (/^utm_(source|medium|campaign|term|content)$/.test(k)) out[k] = v;
        });
        // Temporal names the zone without building a date formatter, whose first use costs a cold page several milliseconds.
        out['$timezone'] = this.zone ??= (globalThis as { Temporal?: { Now: { timeZoneId(): string } } }).Temporal?.Now.timeZoneId() ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
      } catch {
        // an unparseable referrer or query, or no Intl, is left out
      }
      out['$screen_width'] = screen.width;
      out['$screen_height'] = screen.height;
      out['$browser_language'] = navigator.language;
      for (const [k, v] of Object.entries(out)) if (typeof v === 'string') out[k] = fit(v);
      this.ctx = [location.href, out];
    }
    const out: Props = { ...this.ctx[1], $viewport_width: innerWidth, $viewport_height: innerHeight };
    if (this.pv) out['$pageview_id'] = this.pv;
    return out;
  }

  online(): boolean {
    return navigator.onLine !== false;
  }

  /** A URL on ingest with the publishable key as `?_k=`, the one way a browser request stays a simple request (spec section 15.2). */
  keyed(url: string, gzipped = false): string {
    return `${url}${url.includes('?') ? '&' : '?'}_k=${encodeURIComponent(this.o.key)}${gzipped ? '&compression=gzip' : ''}`;
  }

  /**
   * A simple request: `text/plain`, the key and the compression in the query and no other header, so the
   * browser sends no preflight. A page on its way out skips gzip, which is asynchronous and may not finish in time.
   */
  send(path: string, body: string, compress: boolean, keepalive = false) {
    const request = (zipped: Uint8Array<ArrayBuffer> | null): [string, RequestInit] => [this.keyed(this.o.host + path, !!zipped), { body: zipped ?? body, headers: { 'Content-Type': 'text/plain' }, referrerPolicy: 'strict-origin', keepalive }];
    return post(this.fetch, compress && body.length >= 1024 && !keepalive && document.visibilityState !== 'hidden' ? gzip(body).then(request) : request(null), this.o.requestTimeoutMs);
  }

  /** `sendBeacon` outlives the page, within what the page exit left of its budget. Never past a custom transport. */
  beacon(path: string, body: Blob): boolean {
    if (this.o.transport || body.size > this.room) return false;
    // A beacon the browser refuses means its quota is spent: nothing after it would fit either.
    this.room -= body.size;
    return attempt(() => navigator.sendBeacon(this.keyed(this.o.host + path), body), false);
  }

  /** Hidden is often not the end (another tab, another app): report engagement, then the usual flush, which retries. */
  hidden(): void {
    this.guard('page hidden', () => {
      this.emit('hide');
      void this.d?.flush();
      this.save();
    });
  }

  /**
   * The page is going: what fits in 48 KiB goes at once as `keepalive` requests, errors first, without waiting for a
   * request in flight; the browser's quota for those is 64 KiB, shared with the page. A beacon gets what is left. The
   * rest stays persisted for the next page, and ingest drops a repeated `event_id`. Holds and a stopped client are
   * honoured as ever.
   */
  hide(): void {
    this.guard('page hide', () => {
      this.room = 49_152;
      this.emit('hide');
      const d = this.d;
      if (!d || this.closed || d.stopped) return;
      for (const r of d.routes) {
        if (r.otlp || d.isHeld(r.cats)) continue;
        const chunk: Entry[] = [];
        let size = 2000;
        for (const e of r.q) {
          if (d.inflight.has(e)) continue;
          if (chunk.length >= r.max || size + e.n > this.room) break;
          chunk.push(e);
          size += e.n;
        }
        const { body, taken } = d.body(r, chunk);
        if (!chunk.length && !taken) continue;
        this.room -= size;
        for (const e of chunk) d.inflight.add(e);
        void this.send(r.path, body, false, true).then((reply) => {
          for (const e of chunk) d.inflight.delete(e);
          if (reply.status < 200 || reply.status > 299 || reply.html) return;
          d.remove(chunk);
          d.commit(taken);
        });
      }
      this.save();
    });
  }

  /** Marks this tab open in its sessionStorage; a duplicated tab finds the mark copied and takes its own id. */
  private mark(): void {
    attempt(() => sessionStorage.setItem('tsl_tab_open', '1'), undefined);
  }

  queueChanged(gone?: Entry): void {
    super.queueChanged(gone);
    if (!this.saving) this.saving = timer(() => this.save(), 1000);
  }

  private save(): void {
    clearTimeout(this.saving);
    this.saving = undefined;
    const s = this.s;
    if (s && this.tab) this.persist((k, v) => s.data.set(k, v), (k) => s.data.del(k));
  }

  /** The prefix of this project's persisted queues, one per tab. */
  private project(): string {
    return `tsl_q_${fnv(`${this.o.key}|${this.o.host}`).toString(36).slice(2, 10)}_`;
  }

  /** An opt-out removes every tab's persisted queue of this project, not only this tab's, so no other page sends what was queued with identity. */
  unpersist(del: (key: string) => void): void {
    super.unpersist(del);
    attempt(() => {
      const project = this.project();
      for (let i = localStorage.length - 1; i >= 0; i--) if (localStorage.key(i)?.startsWith(project)) localStorage.removeItem(localStorage.key(i)!);
    }, undefined);
  }

  /** Adopts this tab's own queue and any other tab's left for a minute (spec section 16.1), of this project and host only. */
  restore(): void {
    const d = this.d;
    if (!d || this.o['persistence'] === 'cookie' || this.o['persistence'] === 'memory') return;
    try {
      const copied = sessionStorage.getItem('tsl_tab_open');
      this.tab = (!copied && sessionStorage.getItem('tsl_tab')) || uuid().slice(0, 8);
      sessionStorage.setItem('tsl_tab', this.tab);
      this.mark();
      const project = this.project();
      this.qkey = project + this.tab;
      const ls = localStorage;
      for (let i = ls.length - 1; i >= 0; i--) {
        const key = ls.key(i);
        if (!key?.startsWith(project)) continue;
        const slot = attempt(() => JSON.parse(ls.getItem(key) ?? 'null') as Saved | null, null);
        // A queue no run can read is dropped, and the others are still adopted.
        if (!slot) {
          ls.removeItem(key);
          continue;
        }
        const [tab, seg] = key.slice(project.length).split('.');
        if (tab !== this.tab && slot && now() - slot.t < 60_000) continue;
        // This tab's own segments stay where they are; another tab's leftovers are written again as this tab's.
        if (tab === this.tab && Number(seg) > 0) this.adopt(slot, Number(seg));
        else {
          this.adopt(slot);
          ls.removeItem(key);
        }
      }
    } catch {
      // no session storage: this tab keeps its queue in memory
    }
  }
}
