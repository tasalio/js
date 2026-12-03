import { remoteConfig } from '@tasalio/core/config';
import { DEVICE_DEFAULTS, DEVICE_SCHEMA, DeviceClient, type DeviceOptions, type Saved } from '@tasalio/core/device';
import { gzip, post, type Fetch } from '@tasalio/core/http';
import type { Integration } from '@tasalio/core/options';
import { now, timer, uuid, type Props } from '@tasalio/core/util';
import { peek, stores, type Persistence } from './storage';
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

const SCHEMA = { ...DEVICE_SCHEMA, respectDoNotTrack: 'b', crossSubdomainCookie: 'b', autocapture: 'b', filterBots: 'b' } as const;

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
  private tab = '';
  private saving?: ReturnType<typeof setTimeout>;

  constructor(options: unknown, defaults: Integration[]) {
    super(options, 'tasalio-browser', VERSION, true, SCHEMA, {
      ...DEVICE_DEFAULTS, persistence: 'localStorage+cookie', filterBots: true,
    });
    if (!this.d || typeof window === 'undefined') {
      this.d = undefined;
      return;
    }
    this.fetch = (this.o.transport as Fetch | undefined) ?? window.fetch.bind(window);
    const dnt = this.o['respectDoNotTrack'] && ((navigator as { globalPrivacyControl?: boolean }).globalPrivacyControl || navigator.doNotTrack === '1');
    this.begin(dnt ? '0' : peek('tsl_consent'));
    const hide = () => document.visibilityState === 'hidden' && this.hide();
    addEventListener('visibilitychange', hide);
    addEventListener('pagehide', () => this.hide());
    addEventListener('online', () => this.d?.online());
    this.ready = remoteConfig(this, (url) => this.fetch(url, { credentials: 'omit' })).then((body) => void (this.remote = body));
    this.start(defaults);
  }

  stores() {
    return stores(this.o['persistence'] as Persistence, this.o['crossSubdomainCookie'] as boolean);
  }

  allowed(kind: 'event' | 'error'): boolean {
    return super.allowed(kind) && (kind === 'error' || (!peek('tsl_ignore') && !(this.o['filterBots'] && (navigator.webdriver || BOT.test(navigator.userAgent)))));
  }

  context(): Props {
    const out: Props = { $current_url: location.origin + location.pathname };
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

  async send(path: string, body: string, compress: boolean) {
    const key = this.o.key;
    const url = this.o.host + path;
    const zipped = compress && body.length >= 1024 ? await gzip(body) : null;
    return post(
      this.fetch,
      zipped ? url : `${url}?_k=${encodeURIComponent(key)}`,
      zipped
        ? { body: zipped, headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'X-Tasalio-Key': key }, keepalive: zipped.length < 60_000 }
        : { body, headers: { 'Content-Type': 'text/plain' }, keepalive: body.length < 60_000 },
      this.o.requestTimeoutMs,
    );
  }

  /** Page hide: report engagement, then send what is queued with `fetch` `keepalive` (spec section 15.2). */
  hide(): void {
    this.guard('page hide', () => {
      this.emit('hide');
      const d = this.d;
      if (!d || this.closed) return;
      for (const r of d.routes) {
        if (r.otlp) continue;
        const entries = r.q.filter((e) => !d.inflight.has(e)).slice(0, r.max);
        const { body, taken } = d.body(r, entries);
        if (!entries.length && !taken) continue;
        const url = `${this.o.host}${r.path}?_k=${encodeURIComponent(this.o.key)}`;
        if (body.length >= 60_000) continue;
        void this.fetch(url, { method: 'POST', body, keepalive: true, credentials: 'omit', headers: { 'Content-Type': 'text/plain' } }).catch(() => undefined);
        d.remove(entries);
        d.commit(taken);
      }
      this.save();
    });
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
      this.tab = sessionStorage.getItem('tsl_tab') || uuid().slice(0, 8);
      sessionStorage.setItem('tsl_tab', this.tab);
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
