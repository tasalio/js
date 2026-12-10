import { decide, held, type Decision } from './decide';
import { MAX_BATCH_ITEMS, MAX_BODY_BYTES, MAX_ERROR_ITEMS } from './limits';
import type { Log } from './log';
import { bytes, iso, isObj, now, sleep, timer } from './util';

export type Category = 'event' | 'identify' | 'error' | 'log' | 'span';
export type Reason = 'queue_overflow' | 'sample_rate' | 'event_processor' | 'before_send' | 'send_error' | 'ratelimit' | 'invalid' | 'deduplicated' | 'consent';

export interface Entry {
  readonly c: Category;
  readonly s: string;
  readonly n: number;
  tries: number;
}

export interface Reply {
  status: number;
  body: unknown;
  retryAfter: number;
  categories: string;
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

export interface DispatcherOptions {
  send: Send;
  log: Log;
  maxQueueSize: number;
  /** Body-level `context` for /v1/batch and /v1/errors, as JSON. */
  context: string;
  online?: () => boolean;
  changed?: () => void;
  /** Send `sent_at`, so ingest corrects a device clock that is off (spec section 15.2). */
  sentAt?: boolean;
  stopped?: (code: string) => void;
}

const EVICT: readonly Category[] = ['event', 'identify', 'log', 'span', 'error'];
const TELEMETRY: readonly Category[] = ['log', 'span'];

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
  /** Bytes the queue may hold, logs and spans counted apart; the oldest records go first, as with `maxQueueSize`. */
  maxBytes = Infinity;
  private billingSaid = false;
  stopped = false;
  inflight = new Set<Entry>();

  constructor(private o: DispatcherOptions) {}

  route(c: Category): Route | undefined {
    return this.routes.find((r) => r.cats.includes(c));
  }

  get size(): number {
    return this.routes.reduce((n, r) => n + r.q.length, 0);
  }

  get bytes(): number {
    return this.routes.reduce((n, r) => r.q.reduce((m, e) => m + e.n, n), 0);
  }

  /** Queues a serialised record. `false` when it could not be accepted. */
  push(c: Category, s: string): boolean {
    const r = this.route(c);
    if (this.stopped || !r) return false;
    r.q.push({ c, s, n: bytes(s), tries: 0 });
    // Logs and spans fill their own room, so a logging loop never pushes out events, identifies or errors.
    const pool = EVICT.filter((x) => TELEMETRY.includes(x) === TELEMETRY.includes(c));
    const over = () => {
      const held = this.routes.flatMap((q) => q.q).filter((e) => pool.includes(e.c));
      return held.length > this.o.maxQueueSize || (this.maxBytes < Infinity && held.reduce((n, e) => n + e.n, 0) > this.maxBytes);
    };
    while (over()) {
      const victim = pool.map((cat) => this.route(cat)?.q.find((e) => e.c === cat && !this.inflight.has(e))).find(Boolean);
      if (!victim) break;
      this.remove([victim]);
      this.count('queue_overflow', victim.c);
    }
    this.o.changed?.();
    return true;
  }

  count(reason: Reason, c: Category, n = 1): void {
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
    for (const r of this.routes) r.q = r.q.filter((e) => !gone.has(e));
    for (const e of entries) this.inflight.delete(e);
    this.o.changed?.();
  }

  isHeld(cats: readonly string[]): boolean {
    const t = now();
    return cats.some((c) => (this.until.get(c) ?? 0) > t);
  }

  /** Milliseconds until the first route with work is free to send. */
  nextIn(): number {
    const t = now();
    const waits = this.routes.filter((r) => r.q.length).map((r) => Math.max(0, ...r.cats.map((c) => (this.until.get(c) ?? 0) - t)));
    return waits.length ? Math.min(...waits) : -1;
  }

  private hold(cats: readonly string[], seconds: number, floor: boolean): void {
    for (const c of cats) {
      const n = (this.strikes.get(c) ?? 0) + 1;
      this.strikes.set(c, n);
      const raw = Math.min(1_800_000, 3000 * 2 ** (n - 1));
      const local = Math.max(1500, Math.ceil(raw + (Math.random() - 0.5) * raw));
      const server = Math.min(seconds * 1000, 21_600_000);
      const wait = floor ? Math.max(server, local) : server || local;
      this.until.set(c, Math.max(this.until.get(c) ?? 0, now() + wait));
    }
  }

  private clear(cats: readonly string[]): void {
    for (const c of cats) {
      this.until.delete(c);
      this.strikes.delete(c);
      this.firm.delete(c);
    }
  }

  /** Back online: retry now, except where the server asked to wait (spec section 15.1). */
  online(): void {
    const t = now();
    for (const c of [...this.until.keys()]) if (!((this.firm.get(c) ?? 0) > t)) this.until.delete(c);
    this.strikes.clear();
    this.schedule(0);
  }

  schedule(ms: number): void {
    if (this.stopped || !this.timers || ms < 0 || (this.wake && this.wakeAt <= now() + ms)) return;
    clearTimeout(this.wake);
    this.wakeAt = now() + ms;
    this.wake = timer(() => {
      this.wake = undefined;
      void this.flush().then(() => {
        const next = this.nextIn();
        if (next >= 0) this.schedule(Math.max(next, 1000));
      });
    }, ms);
  }

  /** Every record queued when this is called was accepted. Serialised: one drain at a time. */
  flush(): Promise<boolean> {
    const run = (): Promise<boolean> => this.drain().catch(() => false);
    const p = this.chain && this.serial ? this.chain.then(run, run) : run();
    this.chain = p;
    void p.finally(() => {
      if (this.chain === p) this.chain = null;
    });
    return p;
  }

  private async drain(): Promise<boolean> {
    if (this.stopped) return false;
    const owed = new Set(this.routes.flatMap((r) => r.q));
    let ok = true;
    let sentBatch = false;
    for (const r of this.routes) {
      if (!r.q.some((e) => owed.has(e))) continue;
      if (r.path === '/v1/batch') sentBatch = true;
      if (!(await this.drainRoute(r, owed))) ok = false;
    }
    if (!sentBatch && this.counts.size && !this.stopped && !this.isHeld(['event'])) await this.request(this.routes[1]!, []);
    return ok && !this.stopped;
  }

  private async drainRoute(r: Route, owed: Set<Entry>): Promise<boolean> {
    let limit = r.max;
    let ok = true;
    while (!this.stopped && !this.isHeld(r.cats)) {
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
      limit = r.max;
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
  body(r: Route, entries: readonly Entry[]): { body: string; taken?: Map<string, number> } {
    const parts = entries.map((e) => e.s);
    if (r.otlp) return { body: r.otlp.wrap(parts) };
    let body =
      r.path === '/v1/errors'
        ? `{"errors":[${parts}]`
        : `{"batch":[${entries.filter((e) => e.c === 'event').map((e) => e.s)}],"identify":[${entries.filter((e) => e.c === 'identify').map((e) => e.s)}]`;
    body += `,"context":${this.o.context}${this.o.sentAt ? `,"sent_at":"${iso()}"` : ''}`;
    if (r.path !== '/v1/batch' || !this.counts.size) return { body: body + '}' };
    const taken = new Map(this.counts);
    const discarded = [...taken].map(([k, quantity]) => {
      const [reason, category] = k.split('|');
      return { reason, category, quantity };
    });
    return { body: `${body},"client_report":${JSON.stringify({ discarded })}}`, taken };
  }

  commit(taken?: Map<string, number>): void {
    if (!taken) return;
    for (const [k, n] of taken) {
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
        const reply = await this.o.send(r.path, built.body, this.gzip);
        if (reply.status) this.answered = true;
        const d = r.otlp ? r.otlp.decide(reply) : decide(reply.status, reply.body, reply.retryAfter, reply.categories);
        this.o.log.debug(`${r.path} answered ${reply.status} (${d.code})`);
        if (d.action === 'degrade' && this.gzip) {
          this.gzip = false;
          this.o.log.warn('the server refused gzip; sending uncompressed');
          continue;
        }
        if (d.action === 'drop' || d.action === 'degrade') {
          this.clear(r.cats);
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
          this.hold(cats, d.wait, false);
          for (const c of cats) this.firm.set(c, this.until.get(c)!);
          if (d.billing && !this.billingSaid) {
            this.billingSaid = true;
            this.o.log.error(`monthly cap reached (${d.code}); retrying every six hours at most`);
          } else this.o.log.debug(`${r.path} held: ${cats.join(', ')} (${d.code})`);
          this.schedule(this.nextIn());
          return 'retry';
        }
        const network = reply.status === 0;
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
        this.hold(r.cats, d.wait, true);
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
