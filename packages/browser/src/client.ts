import { Core, type Actor } from '@tasalio/core/client';
import { remoteConfig } from '@tasalio/core/config';
import type { Entry } from '@tasalio/core/dispatcher';
import { gzip, post, type Fetch } from '@tasalio/core/http';
import { MAX_AGE_MS } from '@tasalio/core/limits';
import type { CommonOptions, Integration } from '@tasalio/core/options';
import { newTrace, Scope } from '@tasalio/core/scope';
import { sample } from '@tasalio/core/trace';
import { validId } from '@tasalio/core/traits';
import { isObj, now, timer, uuid, type Props } from '@tasalio/core/util';
import { peek, stores, type Persistence, type Store } from './storage';
import { VERSION } from './version';

export type Consent = 'granted' | 'pending' | 'denied';

export interface BrowserOptions extends CommonOptions {
  /** Where identity lives. Default `localStorage+cookie`. */
  persistence?: Persistence;
  /** `pending` sends cookieless until `optIn()`. Default `granted`. */
  consent?: Consent;
  /** `always`, `on_reject` (default) or `never`: when events go out without device and session. */
  cookielessMode?: 'always' | 'on_reject' | 'never';
  sessionTimeoutMs?: number;
  sessionMaxMs?: number;
  /** Treat Global Privacy Control and Do Not Track as `denied`. */
  respectDoNotTrack?: boolean;
  /** Share the identity cookies with every subdomain of the site. */
  crossSubdomainCookie?: boolean;
  /** Ids rendered by the server, adopted when this browser has none yet. */
  bootstrap?: { deviceId?: string; sessionId?: string; userId?: string };
  /** Send `$autocapture` for clicks on links, buttons and form controls. Default `false`. */
  autocapture?: boolean;
  /** Drop events from crawlers and automated browsers (errors are kept). Default `true`. */
  filterBots?: boolean;
}

const SCHEMA = {
  persistence: 's', consent: 's', cookielessMode: 's', sessionTimeoutMs: 'n', sessionMaxMs: 'n',
  respectDoNotTrack: 'b', crossSubdomainCookie: 'b', bootstrap: 'o', autocapture: 'b', filterBots: 'b',
} as const;

const BOT = /bot|crawl|spider|slurp|headless|phantom|selenium|puppeteer|playwright|lighthouse|pingdom|prerender|facebookexternalhit|ahrefs|semrush|yandex|petalbot|bytespider/i;

/** One page's client: persisted identity, consent, the page scope and a queue that survives a reload. */
export class BrowserClient extends Core {
  readonly page = new Scope(this);
  current = this.page;
  consent: Consent = 'granted';
  s?: { ids: Store; data: Store };
  user?: string;
  /** The current `$pageview_id`. */
  pv = '';
  remote: Props = {};
  /** Set by the pageviews integration; router integrations call it once a route resolves. */
  view?: (type: string) => void;
  /** A router integration owns page views, so history changes alone do not send them. */
  routed = false;
  replayId?: string;
  fetch!: Fetch;
  private tab = '';
  private saving?: ReturnType<typeof setTimeout>;

  constructor(options: unknown, defaults: Integration[]) {
    super(options, 'tasalio-browser', VERSION, true, SCHEMA, {
      persistence: 'localStorage+cookie', consent: 'granted', cookielessMode: 'on_reject', sessionTimeoutMs: 1_800_000, sessionMaxMs: 86_400_000,
      respectDoNotTrack: false, crossSubdomainCookie: false, autocapture: false, filterBots: true,
    });
    if (!this.d || typeof window === 'undefined') {
      this.d = undefined;
      return;
    }
    this.fetch = (this.o.transport as Fetch | undefined) ?? window.fetch.bind(window);
    const dnt = this.o['respectDoNotTrack'] && ((navigator as { globalPrivacyControl?: boolean }).globalPrivacyControl || navigator.doNotTrack === '1');
    const stored = peek('tsl_consent');
    this.consent = dnt || stored === '0' ? 'denied' : stored === '1' ? 'granted' : (this.o['consent'] as Consent);
    if (!['granted', 'pending', 'denied'].includes(this.consent)) this.consent = 'granted';
    this.page.trace = sample(newTrace(), this.o.tracesSampleRate);
    this.open();
    const hide = () => document.visibilityState === 'hidden' && this.hide();
    addEventListener('visibilitychange', hide);
    addEventListener('pagehide', () => this.hide());
    addEventListener('online', () => this.d?.online());
    this.ready = remoteConfig(this, (url) => this.fetch(url, { credentials: 'omit' })).then((body) => void (this.remote = body));
    this.start(defaults);
  }

  /** Whether identity may be stored and sent (spec section 17). */
  get identified(): boolean {
    return this.consent === 'granted' && this.o['cookielessMode'] !== 'always';
  }

  /** Opens storage once identity is allowed, and adopts what earlier pages stored. */
  open(): void {
    if (!this.identified || this.s) return;
    this.s = stores(this.o['persistence'] as Persistence, this.o['crossSubdomainCookie'] as boolean);
    const boot = isObj(this.o['bootstrap']) ? this.o['bootstrap'] : {};
    const bootDevice = validId(boot['deviceId']);
    if (bootDevice && !this.s.ids.get('tsl_did')) this.s.ids.set('tsl_did', bootDevice);
    this.user = validId(this.s.data.get('tsl_uid') ?? boot['userId']);
    try {
      Object.assign(this.page.props, JSON.parse(this.s.data.get('tsl_props') ?? '{}'));
    } catch {
      // unreadable registered properties start empty
    }
    this.restore();
  }

  scope(): Scope {
    return this.current;
  }

  device(): string | undefined {
    const s = this.s;
    if (!s || this.o['persistence'] === 'memory') return undefined;
    let id = validId(s.ids.get('tsl_did'));
    if (!id) s.ids.set('tsl_did', (id = uuid()));
    return id;
  }

  /** `tsl_ses` is `<id>.<start>.<last activity>`, shared by every tab; a clock that goes back ends it. */
  session(touch = true): string | undefined {
    const s = this.s;
    if (!s || this.o['persistence'] === 'memory') return undefined;
    const t = now();
    const [id, start = 0, last = 0] = (s.ids.get('tsl_ses') ?? '').split('.').map((v, i) => (i ? Number(v) : v)) as [string, number, number];
    const alive = id && t - last < (this.o['sessionTimeoutMs'] as number) && t - start < (this.o['sessionMaxMs'] as number) && t >= last - 1000;
    if (alive && (!touch || t - last < 1000)) return id;
    const sid = alive ? id : uuid();
    s.ids.set('tsl_ses', `${sid}.${alive ? start : t}.${t}`);
    return sid;
  }

  actor(): Actor {
    if (!this.identified) return {};
    const out: Actor = {};
    const device = this.device();
    const session = this.session();
    if (this.user) out.user_id = this.user;
    if (device) out.device_id = device;
    if (session) out.session_id = session;
    return out;
  }

  allowed(kind: 'event' | 'error'): boolean {
    const never = this.o['cookielessMode'] === 'never' && this.consent !== 'granted';
    if (kind === 'error') return !(never && this.consent === 'denied');
    if (never) return false;
    return !peek('tsl_ignore') && !(this.o['filterBots'] && (navigator.webdriver || BOT.test(navigator.userAgent)));
  }

  setUser(_scope: Scope, user: unknown): void {
    if (user === null || user === undefined) return this.reset();
    const id = validId(isObj(user) ? user['id'] : user);
    if (!id) return this.log.warn('setUser takes a user id; ignored');
    if (!this.identified) return;
    if (this.user && this.user !== id) this.log.warn(`identify("${id}") after "${this.user}" on the same device: the first link wins, so this device stays with "${this.user}". Call reset() on logout`);
    this.user = id;
    this.s?.data.set('tsl_uid', id);
  }

  /** Logout (spec section 6.3): a new device, no user, session, properties, tags or breadcrumbs. Consent stays. */
  reset(): void {
    this.user = undefined;
    Object.assign(this.page, { tags: {}, ctx: {}, props: {}, crumbs: [] });
    if (this.s) {
      this.s.data.del('tsl_uid');
      this.s.data.del('tsl_props');
      this.s.ids.del('tsl_ses');
      this.s.ids.set('tsl_did', uuid());
    }
    this.emit('reset');
  }

  changed(scope: Scope): void {
    if (scope === this.page) this.s?.data.set('tsl_props', JSON.stringify(this.page.props));
  }

  /** The decision itself is the one thing stored while consent is withheld (spec section 17). */
  setConsent(consent: Consent): void {
    this.consent = consent;
    if (consent === 'granted') this.open();
    else {
      const s = this.s;
      if (s) for (const k of ['tsl_did', 'tsl_ses', 'tsl_uid', 'tsl_props', `tsl_q_${this.tab}`]) s.ids.del(k), s.data.del(k);
      this.s = this.user = undefined;
    }
    if (this.o['cookielessMode'] !== 'always') (this.s ?? stores(this.o['persistence'] as Persistence, this.o['crossSubdomainCookie'] as boolean)).ids.set('tsl_consent', consent === 'granted' ? '1' : '0');
    this.emit('consent', consent);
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

  /** Page hide: report engagement, then hand what is queued to `sendBeacon` (spec section 15.2). */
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
        let sent = false;
        try {
          sent = !this.o.transport && navigator.sendBeacon(url, new Blob([body], { type: 'text/plain' }));
        } catch {
          // fall through to keepalive
        }
        if (!sent && body.length < 60_000) {
          void this.fetch(url, { method: 'POST', body, keepalive: true, credentials: 'omit', headers: { 'Content-Type': 'text/plain' } }).catch(() => undefined);
          sent = true;
        }
        if (sent) {
          d.remove(entries);
          d.commit(taken);
        }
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
    const d = this.d;
    if (!this.s || !this.tab) return;
    const items = d ? d.routes.flatMap((r) => (r.otlp ? [] : r.q.map((e) => [e.c, e.s]))) : [];
    if (items.length) this.s.data.set(`tsl_q_${this.tab}`, JSON.stringify({ t: now(), q: items }));
    else this.s.data.del(`tsl_q_${this.tab}`);
  }

  /** Adopts this tab's own queue and any other tab's left for a minute (spec section 16.1). */
  private restore(): void {
    const d = this.d;
    if (!d || this.o['persistence'] === 'cookie') return;
    try {
      this.tab = sessionStorage.getItem('tsl_tab') || uuid().slice(0, 8);
      sessionStorage.setItem('tsl_tab', this.tab);
      const ls = localStorage;
      for (let i = ls.length - 1; i >= 0; i--) {
        const key = ls.key(i);
        if (!key?.startsWith('tsl_q_')) continue;
        const slot = JSON.parse(ls.getItem(key) ?? 'null') as { t: number; q: [Entry['c'], string][] } | null;
        if (key !== `tsl_q_${this.tab}` && slot && now() - slot.t < 60_000) continue;
        for (const [c, s] of slot?.q ?? []) {
          const t = Date.parse(/"timestamp":"([^"]+)"/.exec(s)?.[1] ?? '');
          if (['event', 'identify', 'error'].includes(c) && !(t < now() - MAX_AGE_MS)) d.push(c, s);
        }
        ls.removeItem(key);
      }
      if (d.size) d.schedule(0);
    } catch {
      // no session storage: this tab keeps its queue in memory
    }
  }
}
