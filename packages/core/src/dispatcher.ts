import { decide, held, type Decision } from './decide';
import { MAX_BATCH_ITEMS, MAX_BODY_BYTES, MAX_ERROR_ITEMS } from './limits';
import type { Log } from './log';
import { bytes, iso, isObj, mono, sleep, timer } from './util';

export type Category = 'event' | 'identify' | 'error' | 'log' | 'span';
export type Reason = 'queue_overflow' | 'sample_rate' | 'event_processor' | 'before_send' | 'send_error' | 'ratelimit' | 'invalid' | 'deduplicated' | 'consent';

export interface Entry {
  readonly c: Category;
  readonly s: string;
  readonly n: number;
  tries: number;
  /** The persisted segment that holds it, in a client (spec section 16.1). */
  seg?: number;
}

export interface Reply {
  status: number;
  body: unknown;
  retryAfter: number;
  categories: string;
  /** The answer is an HTML page, so not ingest's (spec section 15, rule 7). */
  html?: boolean;
}

/** Sends one request body; never throws. `status: 0` is no answer. */
export type Send = (path: string, body: string, gzip: boolean) => Promise<Reply>;

export interface Route {
  readonly path: string;
  readonly cats: readonly Category[];
  readonly max: number;
  q: Entry[];
  /** OTLP routes wrap records in their envelope and follow OTLP's own answers (spec section 15.3). */
  readonly otlp?: {
    wrap(parts: string[]): string;
    decide(reply: Reply): Decision;
    rejected(body: unknown): number;
  };
}

/** The part of the client report a request carried, taken off the books once ingest accepted it. */
export interface Taken {
  counts: Map<string, number>;
  overhead: boolean;
}

export interface DispatcherOptions {
  send: Send;
  log: Log;
  maxQueueSize: number;
  /** Body-level `context` for /v1/batch and /v1/errors, as JSON. */
  context: string;
  online?: () => boolean;
  /** The queue changed; with an entry, that entry left it. */
  changed?: (gone?: Entry) => void;
  /** A client runtime: a redirect is a captive portal, not a misconfigured endpoint. */
  client?: boolean;
  /** Records in one request (spec section 15.2). */
  maxBatchSize?: number;
  /** Bytes the whole queue may hold (spec section 16.1). */
  maxQueueBytes?: number;
  stopped?: (code: string) => void;
}

/** What goes first when the queue is over its bytes; a log or span only ever makes room among logs and spans. */
const EVICT: readonly Category[] = ['span', 'log', 'event', 'identify', 'error'];
const TELEMETRY: readonly Category[] = ['log', 'span'];
const PORTAL_MS = 300_000;

export class Dispatcher {
  readonly routes: Route[] = [
    { path: '/v1/errors', cats: ['error'], max: MAX_ERROR_ITEMS, q: [] },
    { path: '/v1/batch', cats: ['event', 'identify'], max: MAX_BATCH_ITEMS, q: [] },
  ];
  private counts = new Map<string, number>();
  private until = new Map<string, number>();
  private strikes = new Map<string, number>();
  /** Holds the server asked for (429), which coming back online does not lift. */
  private firm = new Map<string, number>();
  /** Whether ingest has answered at all: until it has, a blocked endpoint backs off ever longer. */
  private answered = false;
  private chain: Promise<boolean> | null = null;
  private wake: ReturnType<typeof setTimeout> | undefined;
  private wakeAt = 0;
  private reportTimer: ReturnType<typeof setTimeout> | undefined;
  private gzip = true;
  /** One drain at a time. Workers turn this off: a drain chained onto another request's never runs. */
  serial = true;
  /** Background sends. Off where each request flushes through `waitUntil`: workerd refuses I/O from a timer outside its request. */
  timers = true;
  /** Until when a captive portal or a proxy's page stands between the SDK and ingest. */
  private portal = 0;
  /** Records in the next request: halved after a timeout or a reset, whole again after an acceptance. */
  private batch: number;
  private held = new Map<Category, number>();
  bytes = 0;
  /** The most records queued at once since the last report. */
  high = 0;
  /** What the SDK cost its host since the last report (api.md section 5): how long it took to start, requests made and bytes built. */
  initMs?: number;
  private requests = 0;
  private raw = 0;
  private reported = -Infinity;
  private billingSaid = false;
  stopped = false;
  inflight = new Set<Entry>();

  constructor(private o: DispatcherOptions) {
    this.batch = o.maxBatchSize || Infinity;
  }

  route(c: Category): Route | undefined {
    return this.routes.find((r) => r.cats.includes(c));
  }

  get size(): number {
    return this.routes.reduce((n, r) => n + r.q.length, 0);
  }

  private tally(e: Entry, by: 1 | -1): void {
    this.held.set(e.c, (this.held.get(e.c) ?? 0) + by);
    this.bytes += by * e.n;
    if (by < 0) this.o.changed?.(e);
  }

  /** Queues a serialised record. `false` when it could not be accepted. */
  push(c: Category, s: string, seg = 0): boolean {
    const r = this.route(c);
    if (this.stopped || !r) return false;
    const entry: Entry = { c, s, n: bytes(s), tries: 0 };
    if (seg) entry.seg = seg;
    r.q.push(entry);
    this.tally(entry, 1);
    // Logs and spans fill their own room, so a logging loop never pushes out events, identifies or errors.
    const telemetry = TELEMETRY.includes(c);
    const pool = EVICT.filter((x) => TELEMETRY.includes(x) === telemetry);
    const count = () => pool.reduce((n, x) => n + (this.held.get(x) ?? 0), 0);
    const max = this.o.maxQueueBytes ?? Infinity;
    let kept = true;
    while (count() > this.o.maxQueueSize || this.bytes > max) {
      const victim = this.oldest(count() > this.o.maxQueueSize || telemetry ? pool : EVICT, entry) ?? entry;
      if (victim === entry) kept = false;
      this.evict(victim);
      if (!kept) break;
    }
    this.high = Math.max(this.high, this.size);
    this.o.changed?.();
    return kept;
  }

  // ponytail: a linear scan and a splice per eviction; a ring buffer per category if a full queue ever shows in a profile.
  private oldest(cats: readonly Category[], not: Entry): Entry | undefined {
    for (const c of cats) {
      if (!this.held.get(c)) continue;
      const e = this.route(c)?.q.find((x) => x.c === c && x !== not && !this.inflight.has(x));
      if (e) return e;
    }
    return undefined;
  }

  private evict(e: Entry): void {
    const q = this.route(e.c)!.q;
    q.splice(q.indexOf(e), 1);
    this.tally(e, -1);
    this.count('queue_overflow', e.c);
  }

  count(reason: Reason, c: Category | 'replay', n = 1): void {
    const key = `${reason}|${c}`;
    this.counts.set(key, (this.counts.get(key) ?? 0) + n);
    if (!this.timers) return;
    this.reportTimer ??= timer(() => {
      this.reportTimer = undefined;
      void this.flush();
    }, 60_000);
  }

  remove(entries: readonly Entry[]): void {
    const gone = new Set(entries);
    for (const r of this.routes)
      r.q = r.q.filter((e) => {
        if (!gone.has(e)) return true;
        this.tally(e, -1);
        return false;
      });
    for (const e of entries) this.inflight.delete(e);
    this.o.changed?.();
  }

  /** `firm` asks only about holds an explicit flush does not lift: the server's own, and a captive portal. */
  isHeld(cats: readonly string[], firm = false): boolean {
    const t = mono();
    return this.portal > t || cats.some((c) => ((firm ? this.firm : this.until).get(c) ?? 0) > t);
  }

  /** Milliseconds until the first route with work is free to send. */
  nextIn(): number {
    const t = mono();
    const waits = this.routes.filter((r) => r.q.length).map((r) => Math.max(0, this.portal - t, ...r.cats.map((c) => (this.until.get(c) ?? 0) - t)));
    return waits.length ? Math.min(...waits) : -1;
  }

  /** `firm`: the server set the wait, so neither an explicit flush nor coming online lifts it. */
  private hold(cats: readonly string[], seconds: number, floor: boolean, firm: boolean): void {
    for (const c of cats) {
      const n = (this.strikes.get(c) ?? 0) + 1;
      this.strikes.set(c, n);
      const raw = Math.min(1_800_000, 3000 * 2 ** (n - 1));
      const local = Math.max(1500, Math.ceil(raw + (Math.random() - 0.5) * raw));
      const server = Math.min(seconds * 1000, 21_600_000);
      const wait = floor ? Math.max(server, local) : server || local;
      this.until.set(c, Math.max(this.until.get(c) ?? 0, mono() + wait));
      if (firm) this.firm.set(c, this.until.get(c)!);
    }
  }

  private clear(cats: readonly string[]): void {
    for (const c of cats) {
      this.until.delete(c);
      this.strikes.delete(c);
      this.firm.delete(c);
    }
  }

  /** Back online, back in the foreground or a new page: retry now, except where the server asked to wait (spec section 15.1). */
  online(): void {
    const t = mono();
    this.portal = 0;
    for (const c of [...this.until.keys()]) if (!((this.firm.get(c) ?? 0) > t)) this.until.delete(c);
    this.strikes.clear();
    this.schedule(0);
  }

  schedule(ms: number): void {
    if (this.stopped || !this.timers || ms < 0 || (this.wake && this.wakeAt <= mono() + ms)) return;
    clearTimeout(this.wake);
    this.wakeAt = mono() + ms;
    this.wake = timer(() => {
      this.wake = undefined;
      void this.flush().then(() => {
        const next = this.nextIn();
        if (next >= 0) this.schedule(Math.max(next, 1000));
      });
    }, ms);
  }

  /**
   * Every record queued when this is called was accepted. Serialised: one drain at a time.
   * `explicit` is the app asking: it tries past the local backoff, never past a wait the server asked for.
   */
  /** Settles once the remote config is read, which may turn records away before any is sent (spec section 22). */
  gate?: Promise<unknown>;

  flush(explicit = false): Promise<boolean> {
    const run = (): Promise<boolean> => this.drain(explicit).catch(() => false);
    const p = this.chain && this.serial ? this.chain.then(run, run) : run();
    this.chain = p;
    void p.finally(() => {
      if (this.chain === p) this.chain = null;
    });
    return p;
  }

  private async drain(explicit: boolean): Promise<boolean> {
    if (this.gate) await this.gate;
    if (this.stopped) return false;
    const owed = new Set(this.routes.flatMap((r) => r.q));
    let ok = true;
    let sentBatch = false;
    for (const r of this.routes) {
      if (!r.q.some((e) => owed.has(e))) continue;
      if (r.path === '/v1/batch') sentBatch = true;
      if (!(await this.drainRoute(r, owed, explicit))) ok = false;
    }
    if (!sentBatch && this.counts.size && !this.stopped && !this.isHeld(['event'])) await this.request(this.route('event')!, []);
    return ok && !this.stopped;
  }

  private async drainRoute(r: Route, owed: Set<Entry>, explicit: boolean): Promise<boolean> {
    let limit = Math.min(r.max, this.batch);
    let ok = true;
    while (!this.stopped && !this.isHeld(r.cats, explicit)) {
      const pending = r.q.filter((e) => owed.has(e) && !this.inflight.has(e));
      if (!pending.length) break;
      const chunk: Entry[] = [];
      let size = 0;
      for (const e of pending.slice(0, limit)) {
        if (chunk.length && size + e.n > MAX_BODY_BYTES) break;
        chunk.push(e);
        size += e.n;
      }
      const result = await this.request(r, chunk);
      if (result === 'split') {
        if (chunk.length === 1) {
          this.drop(chunk, 'invalid', `${r.path} record, too large`);
          ok = false;
        } else limit = Math.max(1, chunk.length >> 1);
        continue;
      }
      limit = Math.min(r.max, this.batch);
      if (result === 'failed') ok = false;
      if (result === 'stop' || result === 'retry') return false;
      for (const e of chunk) owed.delete(e);
    }
    return ok && !r.q.some((e) => owed.has(e));
  }

  private drop(entries: Entry[], reason: Reason, what: string): void {
    this.remove(entries);
    for (const e of entries) this.count(reason, e.c);
    this.o.log.warn(`dropped ${entries.length} ${what}`, what);
  }

  /** Builds the request body for a route; a batch carries the pending client report. */
  body(r: Route, entries: readonly Entry[]): { body: string; taken?: Taken } {
    const parts = entries.map((e) => e.s);
    if (r.otlp) return { body: r.otlp.wrap(parts) };
    let body =
      r.path === '/v1/errors'
        ? `{"errors":[${parts}]`
        : `{"batch":[${entries.filter((e) => e.c === 'event').map((e) => e.s)}],"identify":[${entries.filter((e) => e.c === 'identify').map((e) => e.s)}]`;
    // `sent_at` lets ingest correct a clock that is off, a server's as much as a phone's (spec section 15.2).
    body += `,"context":${this.o.context},"sent_at":"${iso()}"`;
    // A client says what it cost its host with its first batch and then once a minute.
    const overhead = !!this.o.client && mono() - this.reported >= 60_000;
    if (r.path !== '/v1/batch' || !(this.counts.size || overhead)) return { body: body + '}' };
    const counts = new Map(this.counts);
    const report: { discarded?: object[]; overhead?: object } = {};
    if (counts.size)
      report.discarded = [...counts].map(([k, quantity]) => {
        const [reason, category] = k.split('|');
        return { reason, category, quantity };
      });
    if (overhead) report.overhead = { init_ms: this.initMs, queue_high_water: this.high, requests: this.requests, bytes_raw: this.raw };
    return { body: `${body},"client_report":${JSON.stringify(report)}}`, taken: { counts, overhead } };
  }

  commit(taken?: Taken): void {
    if (!taken) return;
    if (taken.overhead) {
      this.reported = mono();
      this.initMs = undefined;
      this.high = this.size;
      this.requests = this.raw = 0;
    }
    for (const [k, n] of taken.counts) {
      const left = (this.counts.get(k) ?? 0) - n;
      if (left > 0) this.counts.set(k, left);
      else this.counts.delete(k);
    }
  }

  private async request(r: Route, entries: Entry[]): Promise<'ok' | 'failed' | 'split' | 'retry' | 'stop'> {
    for (const e of entries) this.inflight.add(e);
    try {
      const built = this.body(r, entries);
      for (;;) {
        this.requests++;
        this.raw += built.body.length;
        const reply = await this.o.send(r.path, built.body, this.gzip);
        if (reply.status) this.answered = true;
        const d = r.otlp ? r.otlp.decide(reply) : decide(reply.status, reply.body, reply.retryAfter, reply.categories, { client: this.o.client, html: reply.html });
        this.o.log.debug(`${r.path} answered ${reply.status} (${d.code})`);
        if (d.action === 'degrade' && this.gzip) {
          this.gzip = false;
          this.o.log.warn('the server refused gzip; sending uncompressed');
          continue;
        }
        if (d.network) {
          this.portal = mono() + PORTAL_MS;
          this.o.log.warn(`${r.path} was answered by something other than ingest (a captive portal or a proxy); the queue is kept`, 'portal');
          this.schedule(PORTAL_MS);
          return 'retry';
        }
        if (d.action === 'drop' || d.action === 'degrade') {
          this.clear(r.cats);
          if (d.code === 'ok') this.batch = this.o.maxBatchSize || Infinity;
          if (d.code === 'ok') this.commit(built.taken);
          const refused = d.code === 'ok' ? rejected(r, entries, reply.body, this.o.log) : entries;
          this.remove(entries);
          for (const e of refused) this.count('invalid', e.c);
          if (d.code !== 'ok' && entries.length) this.o.log.warn(`${r.path} refused ${entries.length} record(s) (${d.code})`, d.code);
          return refused.length ? 'failed' : 'ok';
        }
        if (d.action === 'split') return 'split';
        if (d.action === 'shutdown') {
          if (r.otlp) {
            this.drop(entries, 'invalid', `${r.path} record(s) (${d.code}): needs the secret key`);
            return 'failed';
          }
          this.stopped = true;
          if (d.code === 'redirect') this.o.log.error('ingest answered a redirect; sending stopped. Point `host` at the ingest address');
          else {
            this.o.log.error(`key refused (${d.code}); sending stopped`);
            for (const q of this.routes) this.drop(q.q.slice(), 'send_error', 'queued record(s)');
          }
          this.o.stopped?.(d.code);
          return 'stop';
        }
        if (d.action === 'hold') {
          const cats = held(r.cats, d.categories);
          this.hold(cats, d.wait, false, true);
          if (d.billing && !this.billingSaid) {
            this.billingSaid = true;
            this.o.log.error(`monthly cap reached (${d.code}); retrying every six hours at most`);
          } else this.o.log.debug(`${r.path} held: ${cats.join(', ')} (${d.code})`);
          this.schedule(this.nextIn());
          return 'retry';
        }
        const network = reply.status === 0;
        if (network) this.batch = Math.max(1, Math.min(this.batch, entries.length || 1) >> 1);
        const counts = !network || this.o.online?.() !== false;
        let tries = 0;
        for (const e of entries) tries = Math.max(tries, counts ? ++e.tries : e.tries);
        if (tries >= (network ? 3 : 10)) {
          if (!network || this.answered) this.clear(r.cats);
          this.drop(entries, 'send_error', `${r.path} record(s) after ${tries} tries (${d.code})`);
          return 'failed';
        }
        if (r.otlp && tries < 3) {
          await sleep(Math.max(d.wait * 1000, 200 * 2 ** tries));
          continue;
        }
        this.hold(r.cats, d.wait, true, d.wait > 0 && !d.local);
        this.schedule(this.nextIn());
        return 'retry';
      }
    } finally {
      for (const e of entries) this.inflight.delete(e);
    }
  }
}

function rejected(r: Route, entries: readonly Entry[], body: unknown, log: Log): Entry[] {
  if (!isObj(body)) return [];
  if (r.otlp) {
    const n = r.otlp.rejected(body);
    if (n > 0) log.warn(`${r.path} refused ${n} record(s)`, r.path);
    return entries.slice(0, n);
  }
  for (const key of ['traits_dropped', 'identify_ignored', 'errors']) {
    const list = body[key];
    if (Array.isArray(list) && list.length) log.warn(`${r.path} ${key}: ${JSON.stringify(list).slice(0, 500)}`, key);
  }
  if (Number(body['suppressed']) > 0) log.debug(`${body['suppressed']} error(s) filtered by the server`);
  const list = body['errors'];
  if (!Array.isArray(list)) return [];
  const positional = entries.filter((e) => e.c !== 'identify');
  return list.map((x) => positional[Number(isObj(x) ? x['index'] : -1)]).filter((e): e is Entry => e !== undefined);
}
