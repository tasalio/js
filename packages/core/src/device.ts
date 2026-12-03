import { Core, type Actor } from './client';
import type { Category } from './dispatcher';
import { MAX_AGE_MS } from './limits';
import type { CommonOptions } from './options';
import { newTrace, Scope } from './scope';
import { sample } from './trace';
import { validId } from './traits';
import { isObj, now, uuid } from './util';

export type Consent = 'granted' | 'pending' | 'denied';

export interface Store {
  get(key: string): string | null;
  set(key: string, value: string): void;
  del(key: string): void;
}

export interface DeviceOptions extends CommonOptions {
  /** `pending` sends without identity until `optIn()`. Default `granted`. */
  consent?: Consent;
  /** `always`, `on_reject` (default) or `never`: when events go out without device and session. */
  cookielessMode?: 'always' | 'on_reject' | 'never';
  sessionTimeoutMs?: number;
  sessionMaxMs?: number;
  /** Ids rendered by the server, adopted when this device has none yet. */
  bootstrap?: { deviceId?: string; sessionId?: string; userId?: string };
}

/** A persisted queue: when it was saved and its records. */
export type Saved = { t: number; q: [Category, string][] };

export const DEVICE_SCHEMA = { persistence: 's', consent: 's', cookielessMode: 's', sessionTimeoutMs: 'n', sessionMaxMs: 'n', bootstrap: 'o' } as const;
export const DEVICE_DEFAULTS = { consent: 'granted', cookielessMode: 'on_reject', sessionTimeoutMs: 1_800_000, sessionMaxMs: 86_400_000 };

/**
 * A client that is one person on one device (the `browser` and `mobile` runtimes): persisted device,
 * sessions shared by every tab, consent and logout (spec sections 4, 6.3 and 17). A runtime supplies storage.
 */
export abstract class DeviceClient extends Core {
  readonly page = new Scope(this);
  current = this.page;
  consent: Consent = 'granted';
  s?: { ids: Store; data: Store };
  user?: string;
  replayId?: string;
  /** Where this client's unsent queue is persisted. */
  qkey = 'tsl_q';

  abstract stores(): { ids: Store; data: Store };
  /** Adopts a queue persisted by an earlier run. */
  restore(): void {}

  /** The unsent queue as stored text, or '' when there is none (spec section 16.1). */
  saved(): string {
    const q = this.d ? this.d.routes.flatMap((r) => (r.otlp ? [] : r.q.map((e) => [e.c, e.s]))) : [];
    return q.length ? JSON.stringify({ t: now(), q }) : '';
  }

  /** Queues what an earlier run left, within the server's 7-day window, with its own ids and timestamps. */
  adopt(slot: Saved | null): void {
    const d = this.d;
    if (!d) return;
    for (const [c, s] of slot?.q ?? []) {
      const t = Date.parse(/"timestamp":"([^"]+)"/.exec(s)?.[1] ?? '');
      if (!(t < now() - MAX_AGE_MS)) d.push(c, s);
    }
    if (d.size) d.schedule(0);
  }

  /** Takes the stored consent decision (`'1'`, `'0'` or none) and opens storage when identity is allowed. */
  begin(stored: string | null): void {
    const given = this.o['consent'];
    this.consent = stored === '0' ? 'denied' : stored !== '1' && (given === 'pending' || given === 'denied') ? given : 'granted';
    this.page.trace = sample(newTrace(), this.o.tracesSampleRate);
    this.open();
  }

  /** Whether identity may be stored and sent (spec section 17). */
  get identified(): boolean {
    return this.consent === 'granted' && this.o['cookielessMode'] !== 'always';
  }

  open(): void {
    if (!this.identified || this.s) return;
    this.s = this.stores();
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
    return kind === 'error' ? !(never && this.consent === 'denied') : !never;
  }

  setUser(_scope: Scope, user: unknown): void {
    if (user === null || user === undefined) return this.reset();
    const id = validId(isObj(user) ? user['id'] : user);
    if (!id) return this.log.warn('setUser takes a user id; ignored');
    if (!this.identified) return;
    if (this.user && this.user !== id) this.log.warn(`identify("${id}") after "${this.user}" on one device: the first link wins. Call reset() on logout`);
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

  /** The decision itself is the one thing stored while consent is withheld. */
  setConsent(consent: Consent): void {
    this.consent = consent;
    if (consent === 'granted') this.open();
    else {
      const s = this.s;
      if (s) for (const k of ['tsl_did', 'tsl_ses', 'tsl_uid', 'tsl_props', this.qkey]) s.ids.del(k), s.data.del(k);
      this.s = this.user = undefined;
    }
    if (this.o['cookielessMode'] !== 'always') (this.s ?? this.stores()).ids.set('tsl_consent', consent === 'granted' ? '1' : '0');
    this.emit('consent', consent);
  }
}
