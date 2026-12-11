import { Core, type Actor } from './client';
import type { Category, Entry } from './dispatcher';
import { MAX_AGE_MS } from './limits';
import type { CommonOptions } from './options';
import { newScope, newTrace, type Scope, type Trace } from './scope';
import { sample } from './trace';
import { validId } from './traits';
import { attempt, isObj, mono, now, timer, uuid, type Props } from './util';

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
  private synced = -Infinity;
  private due?: ReturnType<typeof setTimeout>;
  /** Identity as last read from storage: the capture path reads memory only (spec section 27). */
  private did?: string;
  private ses = '';
  /** The session the page's trace belongs to. */
  private sid?: string;
  /** What a server-rendered page handed over in its meta tags: the trace to continue, and the device and session when none is stored (spec section 4.4). */
  seed?: { trace?: Trace; device?: string; session?: string };
  /** Persisted queue segments: number to how many of its records are still queued. */
  private segs = new Map<number, number>();
  private dead: number[] = [];
  private seg = 0;

  abstract stores(): { ids: Store; data: Store };
  /** A stored value read without opening storage, where other tabs can change it; `undefined` where none can. */
  peek(_key: string): string | null | undefined {
    return undefined;
  }
  /** Adopts a queue persisted by an earlier run. */
  restore(): void {}
  /** Stores the consent decision, and nothing else: no other key, no cookie-domain probe (spec section 17). */
  decided(value: '0' | '1'): void {
    (this.s ?? this.stores()).ids.set('tsl_consent', value);
  }

  queueChanged(gone?: Entry): void {
    if (!gone?.seg) return;
    const left = (this.segs.get(gone.seg) ?? 1) - 1;
    if (left) this.segs.set(gone.seg, left);
    else {
      this.segs.delete(gone.seg);
      this.dead.push(gone.seg);
    }
  }

  /**
   * Writes the records queued since the last call as new segments of at most 64 KiB, and removes each
   * segment whose records are all gone: the queue is never rewritten whole (spec sections 16.1 and 27).
   * Returns the numbers of the segments now stored.
   */
  persist(set: (key: string, text: string) => void, del: (key: string) => void): number[] {
    const fresh = this.d ? this.d.routes.flatMap((r) => (r.otlp ? [] : r.q.filter((e) => !e.seg))) : [];
    for (let i = 0; i < fresh.length; ) {
      const n = ++this.seg;
      const q: [Category, string][] = [];
      let size = 0;
      do {
        const e = fresh[i++]!;
        e.seg = n;
        size += e.n;
        q.push([e.c, e.s]);
      } while (i < fresh.length && size + fresh[i]!.n <= 65_536);
      this.segs.set(n, q.length);
      set(`${this.qkey}.${n}`, JSON.stringify({ t: now(), q }));
    }
    for (const n of this.dead.splice(0)) del(`${this.qkey}.${n}`);
    return [...this.segs.keys()];
  }

  /** Removes every stored segment; what is still queued stays in memory. */
  unpersist(del: (key: string) => void): void {
    for (const n of [...this.segs.keys(), ...this.dead.splice(0)]) del(`${this.qkey}.${n}`);
    this.segs.clear();
    for (const r of this.d?.routes ?? []) for (const e of r.q) delete e.seg;
  }

  /**
   * Queues what an earlier run left, within the server's 7-day window, with its own ids and timestamps.
   * `seg` is the stored segment the records stay in; without one they are written again with the next save.
   */
  adopt(slot: Saved | null, seg = 0): void {
    const d = this.d;
    if (!d) return;
    let kept = 0;
    for (const x of Array.isArray(slot?.q) ? slot.q : []) {
      if (!Array.isArray(x) || typeof x[1] !== 'string') continue;
      const t = Date.parse(/"timestamp":"([^"]+)"/.exec(x[1])?.[1] ?? '');
      if (!(t < now() - MAX_AGE_MS) && d.push(x[0], x[1], seg)) kept++;
    }
    if (seg) {
      this.seg = Math.max(this.seg, seg);
      if (kept) this.segs.set(seg, (this.segs.get(seg) ?? 0) + kept);
      else this.dead.push(seg);
    }
    if (d.size) d.schedule(0);
  }

  /** Takes the stored consent decision (`'1'`, `'0'` or none) and opens storage when identity is allowed. */
  begin(stored: string | null): void {
    const given = this.o['consent'];
    this.consent = stored === '0' ? 'denied' : stored !== '1' && (given === 'pending' || given === 'denied') ? given : 'granted';
    this.was.consent = stored;
    this.retrace(this.seed?.trace);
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
    this.did = validId(this.s.ids.get('tsl_did'));
    this.ses = this.s.ids.get('tsl_ses') ?? '';
    const seed = this.seed;
    if (!this.did && seed?.device) this.s.ids.set('tsl_did', (this.did = seed.device));
    if (!this.ses && seed?.session) this.s.ids.set('tsl_ses', (this.ses = `${seed.session}.${now()}.${now()}`));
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

  /** Another tab's opt-in, opt-out or logout applies here (spec sections 6.3 and 17): identity is read from storage again. */
  sync(): void {
    this.synced = mono();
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
    const s = this.s;
    if (!s) return;
    const user = s.data.get('tsl_uid');
    if (user !== this.was.user) this.user = validId((this.was.user = user));
    this.did = validId(s.ids.get('tsl_did')) ?? this.did;
    this.ses = s.ids.get('tsl_ses') ?? this.ses;
  }

  /**
   * Storage changed or may have: read it now, or a second after the last read. A capture call never reads
   * storage; identity lives in memory (spec section 27).
   */
  stale(): void {
    const wait = 1000 - (mono() - this.synced);
    if (wait <= 0) this.sync();
    else this.due ??= timer(() => ((this.due = undefined), this.sync()), wait);
  }

  scope(): Scope {
    return this.current;
  }

  device(): string | undefined {
    const s = this.s;
    if (!s) return undefined;
    if (!this.did) s.ids.set('tsl_did', (this.did = uuid()));
    return this.did;
  }

  /** `tsl_ses` is `<id>.<start>.<last activity>`, shared by every tab; a clock that goes back ends it. */
  session(touch = true): string | undefined {
    const s = this.s;
    if (!s) return undefined;
    const t = now();
    const [id, start = 0, last = 0] = this.ses.split('.').map((v, i) => (i ? Number(v) : v)) as [string, number, number];
    const alive = id && t - last < (this.o['sessionTimeoutMs'] as number) && t - start < (this.o['sessionMaxMs'] as number) && t >= last - 1000;
    const sid = alive ? id : uuid();
    if (!alive || (touch && t - last >= 5000)) s.ids.set('tsl_ses', (this.ses = `${sid}.${alive ? start : t}.${t}`));
    // A new session, here, by reset() or in another tab, starts a new trace (spec section 4.4).
    if (this.sid && sid !== this.sid) this.retrace();
    return (this.sid = sid);
  }

  /** A new trace for a page view, screen or session, or the one a server-rendered page continues. */
  retrace(trace = newTrace()): void {
    this.page.trace = sample(trace, this.o.tracesSampleRate);
  }

  actor(): Actor {
    return this.who(this.active());
  }

  /** Whether the person is here, so what is captured now counts as activity: a hidden page or a backgrounded app extends no session (spec section 4.5). */
  active(): boolean {
    return true;
  }

  /** `touch: false` reads the ids without counting as activity, for what polls rather than acts. */
  who(touch: boolean): Actor {
    if (!this.identified) return {};
    const out: Actor = {};
    const device = this.device();
    const session = this.session(touch);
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
      this.ses = '';
      this.s.ids.set('tsl_did', (this.did = uuid()));
      this.was.user = this.s.data.get('tsl_uid');
    }
    this.emit('reset');
  }

  /**
   * An opt-out reaches what is already queued, retries included: events and identifies that carry identity are dropped,
   * and errors lose their identity, or are dropped where errors are not sent (spec section 17).
   */
  forget(): void {
    const d = this.d;
    if (!d) return;
    const ids = ['user_id', 'device_id', 'session_id'];
    for (const e of d.routes.flatMap((r) => r.q)) {
      const r = attempt(() => JSON.parse(e.s) as Props, null);
      if (r && !ids.some((k) => k in r)) continue;
      d.remove([e]);
      if (r && e.c === 'error' && this.allowed('error')) {
        for (const k of ids) delete r[k];
        d.push('error', JSON.stringify(r));
      } else d.count('consent', e.c);
    }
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
    if (s) for (const k of ['tsl_did', 'tsl_ses', 'tsl_uid', 'tsl_props', 'tsl_app', c.qkey]) s.ids.del(k), s.data.del(k);
    c.forget();
    if (s) c.unpersist((k) => s.data.del(k));
    c.s = c.user = undefined;
  }
  if (c.o['cookielessMode'] !== 'always') c.decided(consent === 'granted' ? '1' : '0');
  c.was.consent = c.peek('tsl_consent');
  c.emit('consent', consent);
}
