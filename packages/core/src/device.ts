import { Core, type Actor } from './client';
import type { Category } from './dispatcher';
import { MAX_AGE_MS } from './limits';
import type { CommonOptions } from './options';
import { newScope, newTrace, type Scope } from './scope';
import { sample } from './trace';
import { validId } from './traits';
import { attempt, isObj, now, uuid, type Props } from './util';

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
}

/** A persisted queue: when it was saved and its records. */
export type Saved = { t: number; q: [Category, string][] };

export const DEVICE_DEFAULTS = { consent: 'granted', cookielessMode: 'on_reject', sessionTimeoutMs: 1_800_000, sessionMaxMs: 86_400_000 };

/**
 * A client that is one person on one device (the `browser` and `mobile` runtimes): persisted device,
 * sessions shared by every tab, consent and logout (spec sections 4, 6.3 and 17). A runtime supplies storage.
 */
export abstract class DeviceClient extends Core {
  readonly page = newScope();
  current = this.page;
  consent: Consent = 'granted';
  s?: { ids: Store; data: Store };
  user?: string;
  replayId?: string;
  /** Where this client's unsent queue is persisted. */
  qkey = 'tsl_q';
  /** The stored consent and user as last read, so a change made by another tab shows. */
  was: { consent?: string | null; user?: string | null } = {};
  private synced = 0;

  abstract stores(): { ids: Store; data: Store };
  /** A stored value read without opening storage, where other tabs can change it; `undefined` where none can. */
  peek(_key: string): string | null | undefined {
    return undefined;
  }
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
    for (const x of Array.isArray(slot?.q) ? slot.q : []) {
      if (!Array.isArray(x) || typeof x[1] !== 'string') continue;
      const t = Date.parse(/"timestamp":"([^"]+)"/.exec(x[1])?.[1] ?? '');
      if (!(t < now() - MAX_AGE_MS)) d.push(x[0], x[1]);
    }
    if (d.size) d.schedule(0);
  }

  /** Takes the stored consent decision (`'1'`, `'0'` or none) and opens storage when identity is allowed. */
  begin(stored: string | null): void {
    const given = this.o['consent'];
    this.consent = stored === '0' ? 'denied' : stored !== '1' && (given === 'pending' || given === 'denied') ? given : 'granted';
    this.was.consent = stored;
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
    this.user = validId((this.was.user = this.s.data.get('tsl_uid')));
    this.props(this.page.props);
    this.restore();
  }

  /** Registered properties as stored, for a page shown again or changed by another tab. */
  props(base: Props = {}): void {
    try {
      if (this.s) this.page.props = { ...base, ...JSON.parse(this.s.data.get('tsl_props') ?? '{}') };
    } catch {
      // unreadable registered properties start empty
    }
  }

  /** Another tab's opt-in, opt-out or logout applies here before anything is sent (spec sections 6.3 and 17). */
  sync(): void {
    // allowed() and actor() both ask for one record: read once.
    const t = now();
    if (t === this.synced) return;
    this.synced = t;
    const consent = this.peek('tsl_consent');
    if (consent !== undefined && consent !== this.was.consent) {
      this.was.consent = consent;
      const next = consent === '0' ? 'denied' : consent === '1' ? 'granted' : undefined;
      if (next && next !== this.consent) {
        this.consent = next;
        if (next === 'granted') this.open();
        else {
          this.s = this.user = undefined;
          this.forget();
        }
        this.emit('consent', next);
      }
    }
    if (!this.s) return;
    const user = this.s.data.get('tsl_uid');
    if (user !== this.was.user) this.user = validId((this.was.user = user));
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
    if (alive && (!touch || t - last < 5000)) return id;
    const sid = alive ? id : uuid();
    s.ids.set('tsl_ses', `${sid}.${alive ? start : t}.${t}`);
    return sid;
  }

  actor(): Actor {
    this.sync();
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
    this.sync();
    const never = this.o['cookielessMode'] === 'never' && this.consent !== 'granted';
    return kind === 'error' ? !(never && this.consent === 'denied') : !never;
  }

  setUser(_scope: Scope, user: unknown): void {
    if (user === null || user === undefined) return this.reset();
    const id = validId(isObj(user) ? user['id'] : user);
    if (!id) return this.log.warn('setUser: needs a user id');
    if (!this.identified) return;
    if (this.user && this.user !== id) this.log.warn(`"${id}" after "${this.user}" on one device: the first wins. Call reset() on logout`);
    this.user = id;
    this.s?.data.set('tsl_uid', id);
    this.was.user = this.s?.data.get('tsl_uid');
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
      this.was.user = this.s.data.get('tsl_uid');
    }
    this.emit('reset');
  }

  /** An opt-out reaches what is already queued: no record carrying identity leaves, retries included. */
  forget(): void {
    const d = this.d;
    if (!d) return;
    const gone = d.routes.flatMap((r) => r.q).filter((e) => attempt(() => ['user_id', 'device_id', 'session_id'].some((k) => k in JSON.parse(e.s)), true));
    d.remove(gone);
    for (const e of gone) d.count('consent', e.c);
  }

  changed(scope: Scope): void {
    if (scope === this.page) this.s?.data.set('tsl_props', JSON.stringify(this.page.props));
  }
}

/** The decision itself is the one thing stored while consent is withheld. */
export function setConsent(c: DeviceClient, consent: Consent): void {
  c.consent = consent;
  if (consent === 'granted') c.open();
  else {
    const s = c.s;
    if (s) for (const k of ['tsl_did', 'tsl_ses', 'tsl_uid', 'tsl_props', c.qkey]) s.ids.del(k), s.data.del(k);
    c.s = c.user = undefined;
    c.forget();
  }
  if (c.o['cookielessMode'] !== 'always') (c.s ?? c.stores()).ids.set('tsl_consent', consent === 'granted' ? '1' : '0');
  c.was.consent = c.peek('tsl_consent');
  c.emit('consent', consent);
}
