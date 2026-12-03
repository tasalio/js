import { remoteConfig } from '@tasalio/core/config';
import { DEVICE_DEFAULTS, DeviceClient, type DeviceOptions, type Saved } from '@tasalio/core/device';
import { gzip, post, type Fetch } from '@tasalio/core/http';
import type { Integration } from '@tasalio/core/options';
import { nativeFetch } from '@tasalio/core/patch';
import { bytes, now, timer, uuid, type Props } from '@tasalio/core/util';
import { peek as stored, stores, type Persistence } from './storage';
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
}

const SCHEMA = { respectDoNotTrack: 'b', crossSubdomainCookie: 'b', autocapture: 'b' } as const;

let kept = 0;
/**
 * Keepalive requests share one 64 KiB budget across the page, counted in bytes; one over it never starts.
 * Returns the release when `n` more bytes fit, or `undefined`: that request goes without keepalive.
 */
export function keepalive(n: number): (() => void) | undefined {
  if (kept + n > 60_000) return undefined;
  kept += n;
  let done = false;
  return () => void (done || ((done = true), (kept -= n)));
}

/** The page's address as records carry it: origin and path, plus the route of a hash router (`#/users/42`). */
export const here = (): string => location.origin + location.pathname + (/^#!?\//.test(location.hash) ? location.hash.split('?')[0] : '');

const BOT = /bot|crawl|spider|slurp|headless|phantom|selenium|puppeteer|playwright|lighthouse|pingdom|prerender|facebookexternalhit|ahrefs|semrush|yandex|petalbot|bytespider/i;

/** One page's client: persisted identity, consent, the page scope and a queue that survives a reload. */
export class BrowserClient extends DeviceClient {
  /** The current `$pageview_id`. */
  pv = '';
  remote: Props = {};
  /** Set by the pageviews integration; router integrations call it once a route resolves. */
  view?: (type: string) => void;
  /** A router integration owns page views, so history changes alone do not send them. */
  routed = false;
  fetch!: Fetch;
  /** This tab's id, kept for its reloads and new for a duplicated tab. */
  tab = '';
  private dnt = false;
  private saving?: ReturnType<typeof setTimeout>;

  constructor(options: unknown, defaults: Integration[]) {
    super(options, 'tasalio-browser', VERSION, true, SCHEMA, {
      ...DEVICE_DEFAULTS, persistence: 'localStorage+cookie', filterBots: true,
    });
    if (!this.d || typeof window === 'undefined') {
      this.d = undefined;
      return;
    }
    this.fetch = (this.o.transport as Fetch | undefined) ?? nativeFetch();
    this.dnt = !!(this.o['respectDoNotTrack'] && ((navigator as { globalPrivacyControl?: boolean }).globalPrivacyControl || navigator.doNotTrack === '1'));
    this.begin(this.dnt ? '0' : stored('tsl_consent'));
    addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && this.hidden());
    addEventListener('pagehide', () => this.hide());
    addEventListener('pageshow', (e) => e.persisted && (this.mark(), this.props()));
    addEventListener('storage', (e) => (e.key === 'tsl_props' || e.key === null) && this.props());
    addEventListener('online', () => this.d?.online());
    this.ready = remoteConfig(this, (url) => this.fetch(url, { credentials: 'omit' })).then((body) => void (this.remote = body));
    this.start(defaults);
  }

  peek(key: string): string | null | undefined {
    return this.dnt ? undefined : stored(key);
  }

  stores() {
    return stores(this.o['persistence'] as Persistence, this.o['crossSubdomainCookie'] as boolean);
  }

  allowed(kind: 'event' | 'error'): boolean {
    return super.allowed(kind) && (kind === 'error' || (!stored('tsl_ignore') && !(this.o['filterBots'] && (navigator.webdriver || BOT.test(navigator.userAgent)))));
  }

  context(): Props {
    const out: Props = { $current_url: here() };
    try {
      if (document.referrer) {
        const ref = new URL(document.referrer);
        out['$referrer'] = ref.origin + ref.pathname;
        out['$referring_domain'] = ref.hostname;
      }
      new URLSearchParams(location.search).forEach((v, k) => {
        if (/^utm_(source|medium|campaign|term|content)$/.test(k)) out[k] = v.slice(0, 255);
      });
    } catch {
      // an unparseable referrer or query is left out
    }
    if (this.pv) out['$pageview_id'] = this.pv;
    out['$viewport_width'] = innerWidth;
    out['$viewport_height'] = innerHeight;
    out['$screen_width'] = screen.width;
    out['$screen_height'] = screen.height;
    out['$browser_language'] = navigator.language;
    return out;
  }

  online(): boolean {
    return navigator.onLine !== false;
  }

  /**
   * CORS-simple, so never preflighted: `text/plain`, the key and the encoding in the query (spec section 15.2).
   * `keepalive` while the page's budget allows, so a send survives the page closing. A hidden page skips
   * gzip, which is asynchronous and may not finish before the page is frozen.
   */
  async send(path: string, body: string, compress: boolean) {
    const zipped = compress && body.length >= 1024 && document.visibilityState !== 'hidden' ? await gzip(body) : null;
    const data = zipped ?? body;
    const release = keepalive(zipped ? zipped.byteLength : bytes(body));
    try {
      return await post(
        this.fetch,
        `${this.o.host}${path}?_k=${encodeURIComponent(this.o.key)}${zipped ? '&compression=gzip' : ''}`,
        { body: data, headers: { 'Content-Type': 'text/plain' }, keepalive: !!release },
        this.o.requestTimeoutMs,
      );
    } finally {
      release?.();
    }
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
   * The page is going: send everything not already on its way at once, split to fit the keepalive budget.
   * Records stay queued, and persisted, until ingest accepts them; a next page sends what this one could
   * not, and ingest drops a repeated `event_id`. Holds and a stopped client are honoured as ever.
   */
  hide(): void {
    this.guard('page hide', () => {
      this.emit('hide');
      const d = this.d;
      if (!d || this.closed || d.stopped) return;
      for (const r of d.routes) {
        if (r.otlp || d.isHeld(r.cats)) continue;
        let rest = r.q.filter((e) => !d.inflight.has(e)).slice(0, r.max);
        do {
          let n = 0;
          for (let size = 2000; n < rest.length && size + rest[n]!.n <= 60_000 - kept; ) size += rest[n++]!.n;
          const chunk = rest.slice(0, n || rest.length);
          rest = rest.slice(chunk.length);
          const { body, taken } = d.body(r, chunk);
          if (!chunk.length && !taken) break;
          for (const e of chunk) d.inflight.add(e);
          void this.send(r.path, body, false).then((reply) => {
            for (const e of chunk) d.inflight.delete(e);
            if (reply.status < 200 || reply.status > 299) return;
            d.remove(chunk);
            d.commit(taken);
          });
        } while (rest.length);
      }
      this.save();
    });
  }

  /** Marks this tab open in its sessionStorage; a duplicated tab finds the mark copied and takes its own id. */
  private mark(): void {
    try {
      sessionStorage.setItem('tsl_tab_open', '1');
    } catch {
      // no session storage
    }
  }

  queueChanged(): void {
    if (!this.saving) this.saving = timer(() => this.save(), 1000);
  }

  private save(): void {
    clearTimeout(this.saving);
    this.saving = undefined;
    if (!this.s || !this.tab) return;
    const saved = this.saved();
    if (saved) this.s.data.set(this.qkey, saved);
    else this.s.data.del(this.qkey);
  }

  /** Adopts this tab's own queue and any other tab's left for a minute (spec section 16.1). */
  restore(): void {
    const d = this.d;
    if (!d || this.o['persistence'] === 'cookie') return;
    try {
      const copied = sessionStorage.getItem('tsl_tab_open');
      this.tab = (!copied && sessionStorage.getItem('tsl_tab')) || uuid().slice(0, 8);
      sessionStorage.setItem('tsl_tab', this.tab);
      this.mark();
      addEventListener('pagehide', () => sessionStorage.removeItem('tsl_tab_open'));
      this.qkey = `tsl_q_${this.tab}`;
      const ls = localStorage;
      for (let i = ls.length - 1; i >= 0; i--) {
        const key = ls.key(i);
        if (!key?.startsWith('tsl_q_')) continue;
        const slot = JSON.parse(ls.getItem(key) ?? 'null') as Saved | null;
        if (key !== this.qkey && slot && now() - slot.t < 60_000) continue;
        this.adopt(slot);
        ls.removeItem(key);
      }
    } catch {
      // no session storage: this tab keeps its queue in memory
    }
  }
}
