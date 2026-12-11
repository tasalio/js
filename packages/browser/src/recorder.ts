import { record as rrweb } from '@rrweb/record';
import { gzip, isHtml } from '@tasalio/core/http';
import { deep, redactText } from '@tasalio/core/redact';
import { attempt, bytes as size, fnv, isObj, str, timer as later, uuid, type Props } from '@tasalio/core/util';
import type { BrowserClient } from './client';
import type { ReplaySettings } from './replay';
import { VERSION } from './version';

type Mode = 'buffer' | 'session';
type Event = { type: number; timestamp: number; data?: Props };

const STATE = 'tsl_replay';
const PARKED = 'tsl_replay_buffer';
/** The session the server refused recordings for, so no later page of it tries again. */
const REFUSED = 'tsl_replay_refused';
const strip = (href: string) => href.split(/[?#]/)[0]!.slice(0, 2048);
const at = (line: string) => Number(/"timestamp":(\d+)/.exec(line)?.[1] ?? Date.now());
// Every input type rrweb can mask, `hidden` (often a CSRF token) and `file` (a local path) included.
const INPUTS = Object.fromEntries(
  'color date datetime-local email month number range search tel text time url week textarea select password hidden file'.split(' ').map((t) => [t, true]),
);
// Attributes that carry what a page says: masked wherever its text is. A link keeps its origin, never its path.
const WORDS = /^(?:aria-label|aria-description|title|alt|placeholder|value|data-.+)$/;
const LINKS = /^(?:href|src|srcset|action)$/;
/** A URL in an attribute without its query and fragment; in `srcset`, each candidate's. */
const bare = (name: string, value: string) => (name === 'srcset' ? value.replace(/[?#][^\s,]*/g, '') : value.split(/[?#]/)[0]!);
/** What is always masked like an input, whatever unmasks its surroundings (spec section 12). */
const INPUT_LIKE = 'select,textarea,[contenteditable]:not([contenteditable=false])';
/** `closest` through what holds the node: an open shadow root's host, a same-origin iframe's element. */
const inside = (el: Element | null | undefined, selector: string): boolean => {
  for (let n = el; n && selector; ) {
    if (n.closest(selector)) return true;
    const root = n.getRootNode() as { host?: Element; defaultView?: Window | null };
    n = root.host ?? attempt(() => root.defaultView?.frameElement ?? null, null);
  }
  return false;
};
const veil = (tag: string, name: string, value: string) => {
  if (!LINKS.test(name)) return value.replace(/\S/g, '*');
  if (tag === 'link') return value;
  try {
    const u = new URL(value, location.href);
    return /^https?:$/.test(u.protocol) ? `${u.origin}/*` : '*';
  } catch {
    return '*';
  }
};
const ss = {
  get: (k: string) => {
    try {
      return JSON.parse(sessionStorage.getItem(k) ?? 'null') as Props | null;
    } catch {
      return null;
    }
  },
  set: (k: string, v: unknown) => {
    try {
      if (v === undefined) sessionStorage.removeItem(k);
      else sessionStorage.setItem(k, JSON.stringify(v));
    } catch {
      // a full or missing sessionStorage costs the buffer across loads, nothing else
    }
  },
};

// rrweb runs the page's calls to these inside its error handler, with its own code. Wrapped first, what the
// natives throw is known to be the page's and goes back to it. The wrappers stay for the page's life.
const thrown = new WeakSet<object>();
let marked = false;
const markNatives = () => {
  if (marked) return;
  marked = true;
  const W = window as unknown as Record<string, { prototype: Record<string, unknown> } | undefined>;
  for (const [type, names] of [['CSSStyleSheet', 'insertRule deleteRule replace replaceSync'], ['CSSGroupingRule', 'insertRule deleteRule'], ['CSSStyleDeclaration', 'setProperty removeProperty']] as const) {
    const proto = W[type]?.prototype;
    for (const name of names.split(' ')) {
      const native = proto?.[name];
      if (typeof native !== 'function') continue;
      try {
        proto![name] = function (this: unknown) {
          try {
            // eslint-disable-next-line prefer-rest-params
            return native.apply(this, arguments);
          } catch (error) {
            if (typeof error === 'object' && error) thrown.add(error);
            throw error;
          }
        };
      } catch {
        // a frozen prototype: rrweb cannot patch it either
      }
    }
  }
};

/** Records with rrweb and sends a segment every 5 seconds or at 1 MiB (api.md section 19). Returns the stop. */
export function record(c: BrowserClient, o: ReplaySettings, sampled: boolean, present: boolean, ended: () => void): (() => void) | undefined {
  let who = c.actor();
  const session = who.session_id!;
  if (ss.get(REFUSED)?.['s'] === session) return undefined;
  const saved = ss.get(STATE);
  // A duplicated tab copies sessionStorage; only the tab that wrote the state resumes it.
  const resumed = saved?.['s'] === session && saved['tab'] === c.tab;
  let mode: Mode | null = resumed ? (saved['m'] as Mode) : sampled ? 'session' : 'buffer';
  let id = resumed ? String(saved['id']) : uuid();
  let seq = resumed ? Number(saved['seq']) : 0;
  let started = resumed ? Number(saved['t']) : Date.now();
  let slow = resumed && saved['slow'] === true;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const errorAllowed = sampled || fnv(`${session}:replay-error`) < o.errorRate;
  let lines: string[] = [];
  let bytes = 0;
  let unsent = 0;
  let n = { clicks: 0, keypresses: 0, errors: 0, rage_clicks: 0, dead_clicks: 0, active_ms: 0 };
  let urls: string[] = [];
  let lastInput = 0;
  let lastActive = 0;
  /** Input the session has been told about, so only a person's activity keeps it alive. */
  let touched = 0;
  let seen = Date.now();
  let interacted = present || (resumed && (seq > 0 || saved['i'] === true));
  let consoleLines = 0;
  let floods: number[] = [];
  let lastFull = 0;
  let paused = false;
  let excluded = false;
  let stopRecording: (() => void) | undefined;
  let sending = Promise.resolve();
  let timer: ReturnType<typeof setInterval> | undefined;
  const offs: Array<() => void> = [];
  /** Segments handed to `send` and still compressing, by seq: a page hide parks them with what is buffered. */
  const pending = new Map<number, [lines: string[], counts: typeof n, urls: string[], bytes: number]>();

  const save = () => ss.set(STATE, mode && { s: session, tab: c.tab, id, seq, t: started, m: mode, slow, i: interacted });
  const url = (href: string) => {
    const u = strip(href);
    if (urls[urls.length - 1] !== u && urls.length < 25) urls.push(u);
  };
  const clear = () => {
    lines = [];
    bytes = 0;
    urls = [];
    n = { clicks: 0, keypresses: 0, errors: 0, rage_clicks: 0, dead_clicks: 0, active_ms: 0 };
  };
  const custom = (tag: string, payload: Props) => {
    if (stopRecording && !paused && !excluded) c.guard('replay', () => rrweb.addCustomEvent(tag, deep(c, payload, 1024) as Props));
  };
  const blocked = () => {
    const p = location.pathname.toLowerCase();
    return o.excluded.some((g) => g.test(p)) || (o.included.length > 0 && !o.included.some((g) => g.test(p)));
  };

  const emit = (e: Event, checkout?: boolean) => {
    try {
      take(e, checkout);
    } catch (error) {
      c.log.debug(`replay: an event was skipped: ${str(error)}`);
    }
  };
  const masked = (el: Element | null | undefined) => !el || inside(el, INPUT_LIKE) || ((o.maskAllText || inside(el, o.mask)) && !inside(el, o.unmask));
  /** Whether the node sits in a blocked element, which is recorded as an empty box and nothing more. */
  const blockedNode = (id: unknown) => {
    const node = rrweb.mirror.getNode(id as number) as Node | null;
    return !!node && inside(node.nodeType === 1 ? (node as Element) : node.parentElement, o.block);
  };
  const scrub = (id: unknown, attributes: unknown) => {
    const el = rrweb.mirror.getNode(id as number) as Element | null;
    if (!isObj(attributes)) return;
    const hide = masked(el);
    const tag = el?.tagName?.toLowerCase() ?? '';
    for (const [name, value] of Object.entries(attributes)) {
      if (typeof value !== 'string' || !value) continue;
      // A frame's document is recorded as nodes, masked like the rest; its source text would bypass that.
      if (name === 'srcdoc' || (value.length > 262_144 && value.startsWith('data:'))) attributes[name] = '';
      else if (hide && (WORDS.test(name) || LINKS.test(name))) attributes[name] = veil(tag, name, value);
      else if (LINKS.test(name)) attributes[name] = tag === 'link' ? value : bare(name, value);
      else if (name !== 'class' && name !== 'id' && name !== 'style') attributes[name] = redactText(value, c.secrets);
    }
  };
  const walk = (node: Props) => {
    if (node['type'] === 2) scrub(node['id'], node['attributes']);
    for (const child of (node['childNodes'] as Props[] | undefined) ?? []) walk(child);
  };

  const take = (e: Event, checkout?: boolean) => {
    // A checkout that never delivers its full snapshot leaves rrweb stuck: start it again.
    if (e.type === 4) watchdog ??= later(() => ((watchdog = undefined), mode && (c.log.debug('replay: no full snapshot, restarting'), start())), 5000);
    if (e.type === 2) watchdog = void clearTimeout(watchdog);
    if (!mode || excluded) return;
    if (mode === 'buffer' && checkout && e.type === 4) clear();
    const source = e.type === 3 ? e.data?.['source'] : undefined;
    if (source === 2 || source === 3 || source === 5 || source === 6) {
      if (paused) {
        paused = false;
        lastInput = e.timestamp;
        rrweb.takeFullSnapshot(true);
        return;
      }
      if (blockedNode(e.data?.['id'])) return;
      // Back after a long quiet: the session may have ended meanwhile, and a new one is a new replay.
      const quiet = Date.now() - seen;
      seen += quiet;
      if (quiet > 300_000 && c.who(true).session_id !== session) return void end('the session ended');
      n.active_ms += Math.min(5000, Math.max(0, e.timestamp - Math.max(lastActive, e.timestamp - 5000)));
      lastActive = e.timestamp;
      lastInput = e.timestamp;
      if (source === 2 && e.data?.['type'] === 2) n.clicks++;
      if (source === 5) n.keypresses++;
    } else if (mode === 'session' && lastInput && e.timestamp - lastInput > 300_000) paused = true;
    if (paused) return;
    if (source === 0) {
      const d = e.data!;
      const count = ['adds', 'removes', 'texts', 'attributes'].reduce((s, k) => s + ((d[k] as unknown[] | undefined)?.length ?? 0), 0);
      if (count > 10_000) {
        // The batch is dropped and a full snapshot stands in for it, once a minute at most (spec section 12).
        c.d?.count('event_processor', 'replay');
        floods = floods.filter((t) => e.timestamp - t < 300_000);
        if (floods.push(e.timestamp) >= 3) return stop('more than 10,000 DOM changes at once, three times in five minutes');
        if (e.timestamp - lastFull >= 60_000) {
          lastFull = e.timestamp;
          rrweb.takeFullSnapshot(true);
        }
        return;
      }
      for (const k of ['texts', 'attributes'] as const) if (Array.isArray(d[k])) d[k] = (d[k] as Props[]).filter((m) => !blockedNode(m['id']));
      if (Array.isArray(d['adds'])) d['adds'] = (d['adds'] as Props[]).filter((m) => !blockedNode(m['parentId']));
    }
    if ((source === 1 || source === 6) && Array.isArray(e.data?.['positions'])) e.data['positions'] = (e.data['positions'] as Props[]).filter((p) => !blockedNode(p['id']));
    // Sources 1 to 6 are the person's: pointer, scroll, resize, input, touch.
    // Kept with the recording: whoever touched its first page is still there on the next.
    if (typeof source === 'number' && source >= 1 && source <= 6 && !interacted) (interacted = true), save();
    if (e.type === 4 && typeof e.data?.['href'] === 'string') url((e.data['href'] = strip(e.data['href'])));
    lastInput ||= e.timestamp;
    if (e.type === 2) walk(e.data!['node'] as Props);
    if (source === 0) {
      for (const a of (e.data!['adds'] as Props[] | undefined) ?? []) walk(a['node'] as Props);
      for (const a of (e.data!['attributes'] as Props[] | undefined) ?? []) scrub(a['id'], a['attributes']);
    }
    const line = JSON.stringify(e);
    const weight = size(line);
    lines.push(line);
    bytes += weight;
    unsent += weight;
    if (mode === 'buffer' && bytes > 20 << 20) clear();
    if (unsent > 20 << 20) return stop('more than 20 MiB not yet sent');
    if (mode === 'session' && bytes >= 1 << 20) void flush();
  };

  const flush = (force = false): Promise<void> => {
    if (mode !== 'session' || !lines.length) return sending;
    const ids = c.who(lastInput > touched);
    touched = lastInput;
    if (!c.identified || !ids.session_id) {
      drop();
      return sending;
    }
    if (ids.session_id !== session) return end('the session ended');
    who = ids;
    return send(force);
  };

  /** A segment of what is buffered, under the ids last seen in this session. */
  const send = (force: boolean): Promise<void> => {
    const first = at(lines[0]!);
    const last = at(lines[lines.length - 1]!);
    // A tab nobody has touched costs nothing: no first segment before the first interaction (spec section 12).
    if (seq === 0 && !force && (!interacted || Date.now() - started < o.minimumMs)) return sending;
    const meta = {
      replay_id: id,
      seq,
      session_id: session,
      device_id: who.device_id,
      user_id: who.user_id,
      replay_started_at: started,
      started_at: first,
      ended_at: Math.max(first, last),
      release: c.o.release || undefined,
      environment: c.o.environment,
      urls,
      ...n,
      lib: 'tasalio-browser',
      lib_version: VERSION,
    };
    const text = lines.join('\n');
    const size = bytes;
    const k = seq;
    pending.set(k, [lines, n, urls, bytes]);
    clear();
    seq++;
    save();
    sending = sending.then(async () => {
      const zipped = await gzip(text);
      // Parked at page hide meanwhile: the next page sends it.
      if (!pending.delete(k)) return;
      if (!zipped) return void c.log.debug('replay: a segment could not be compressed and was dropped');
      await deliver(new Blob([JSON.stringify(meta), '\n', zipped], { type: 'text/plain' }), size);
    }).catch(() => undefined);
    return sending;
  };

  const deliver = async (body: Blob, weight: number): Promise<void> => {
    if (!c.identified) return;
    for (let tries = 0; tries < 3; tries++) {
      if (document.visibilityState === 'hidden' && c.beacon('/v1/replay', body)) break;
      const status = await c.fetch(c.keyed(`${c.o.host}/v1/replay`), { method: 'POST', body, credentials: 'omit', redirect: 'manual', referrerPolicy: 'strict-origin' }).then((r) => (isHtml(r.headers.get('content-type')) || (r.status >= 300 && r.status < 400) ? 0 : r.status), () => 0);
      if (status === 403 || status === 409 || status === 429) {
        c.d?.count(status === 429 ? 'ratelimit' : 'send_error', 'replay');
        ss.set(REFUSED, { s: session });
        return stop(`the server answered ${status}`);
      }
      if (status === 413) {
        // Too large as it was: the next segment starts from a full snapshot, without inlined stylesheets.
        c.d?.count('invalid', 'replay');
        slow = true;
        if (mode) start();
        break;
      }
      // Offline, a segment waits for the network; its bytes still count towards the 20 MiB that stops recording.
      if (status === 0 && !c.online()) {
        if (held.push([body, weight]) === 1) addEventListener('online', () => held.splice(0).forEach(([b, w]) => (sending = sending.then(() => deliver(b, w)).catch(() => undefined))), { once: true });
        return;
      }
      if (status !== 503 && status !== 0) break;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** tries));
    }
    unsent = Math.max(0, unsent - weight);
  };
  const held: Array<[Blob, number]> = [];

  /** The session is over (rotated, or reset): its tail goes under its own ids, and the next session may record. */
  const end = (why: string): Promise<void> => {
    const tail = mode === 'session' && lines.length ? send(false) : sending;
    ss.set(PARKED, undefined);
    stop(why);
    ss.set(STATE, undefined);
    ended();
    return tail;
  };

  const start = () => {
    halt();
    markNatives();
    const t0 = performance.now();
    stopRecording = c.guard('replay', () =>
      rrweb<Event>({
        emit,
        checkoutEveryNms: mode === 'buffer' ? 60_000 : 300_000,
        recordAfter: 'DOMContentLoaded',
        blockSelector: o.block || undefined,
        // Every text node goes through maskTextFn: the mask classes reach into shadow roots and frames, and what stays readable passes the value patterns.
        maskTextSelector: '*',
        maskInputOptions: INPUTS,
        maskTextFn: (t, el) => (masked(el) ? t.replace(/\S/g, '*') : redactText(t, c.secrets)),
        maskInputFn: (t, el) => (el?.getAttribute('type')?.toLowerCase() === 'password' ? '********' : '*'.repeat(t.length)),
        slimDOMOptions: 'all',
        inlineStylesheet: !slow,
        sampling: { mousemove: 50, scroll: 150, input: 'last' },
        // rrweb's own failures stay inside it; the page's own (a CSS rule its insertRule refuses) reach the page.
        errorHandler: (error) => !(typeof error === 'object' && error && thrown.has(error)),
      }),
    ) as (() => void) | undefined;
    if (!stopRecording) return stop('rrweb did not start');
    if (!slow && performance.now() - t0 > 500) {
      slow = true;
      save();
      c.log.debug('replay: the first snapshot took over 500 ms; stylesheets are no longer inlined for this session');
    }
    if (mode === 'session' && !timer) timer = setInterval(() => void flush(), 5000);
  };
  const halt = () => {
    c.guard('replay', () => stopRecording?.());
    stopRecording = undefined;
    clearInterval(timer);
    clearTimeout(watchdog);
    timer = watchdog = undefined;
  };
  const stop = (why: string) => {
    c.log.debug(`replay stopped: ${why}`);
    mode = null;
    if (c.replayId === id) c.replayId = undefined;
    halt();
    clear();
    offs.splice(0).forEach((f) => f());
  };
  const drop = () => {
    stop('no consent');
    ss.set(STATE, undefined);
    ss.set(PARKED, undefined);
  };
  const convert = () => {
    mode = 'session';
    c.replayId = id;
    started = lines.length ? at(lines[0]!) : Date.now();
    save();
    void flush(true);
    start();
  };

  const unpark = () => {
    const parked = ss.get(PARKED);
    ss.set(PARKED, undefined);
    if (parked?.['s'] === session && parked['tab'] === c.tab && parked['id'] === id && Array.isArray(parked['lines'])) {
      lines = (parked['lines'] as string[]).concat(lines);
      bytes = lines.reduce((s, l) => s + size(l), 0);
      if (isObj(parked['n'])) n = parked['n'] as typeof n;
      urls = Array.isArray(parked['u']) ? (parked['u'] as string[]) : [];
    }
  };
  unpark();
  // A buffer that may never be sent names no replay to a backend, nor to getReplayId().
  if (mode === 'session') c.replayId = id;
  excluded = blocked();
  save();
  start();
  if (!mode) return () => undefined;
  // A session buffering since an unsampled page records once a page samples it, keeping the buffered minute.
  if (mode === 'buffer' && sampled) convert();

  /** What has not gone out moves to the session's storage, synchronously: a request started now may not outlive the page. */
  const onPark = () => {
    const parts = [...pending.values(), [lines, n, urls, bytes] as const];
    const kept = parts.flatMap((p) => p[0]);
    if (!mode || !kept.length || parts.reduce((s, p) => s + p[3], 0) > 512 << 10) return;
    for (const [, counts] of pending.values()) for (const key in counts) n[key as keyof typeof n] += counts[key as keyof typeof n];
    ss.set(PARKED, { s: session, tab: c.tab, id, lines: kept, n, u: [...new Set(parts.flatMap((p) => p[2]))].slice(0, 25) });
    // The parked segments go again under the first one's seq.
    if (pending.size) seq = pending.keys().next().value!;
    pending.clear();
    clear();
    save();
  };
  // Back from the back/forward cache, the page goes on with what it parked.
  const onShow = (e: PageTransitionEvent) => e.persisted && unpark();
  addEventListener('pagehide', onPark);
  addEventListener('pageshow', onShow);
  offs.push(
    () => removeEventListener('pagehide', onPark),
    () => removeEventListener('pageshow', onShow),
    c.on('hide', () => void flush()),
    c.on('flush', (also) => (also as Promise<void>[] | undefined)?.push(flush())),
    c.on('capture', (r) => {
      const rec = r as Props;
      if (rec['session_id'] && rec['session_id'] !== session) return void end('the session ended');
      if (!mode || ((rec['mechanism'] as Props)?.['synthetic'] && mode === 'buffer') || !errorAllowed) return;
      rec['replay_id'] = id;
      n.errors++;
      const ex = (rec['exceptions'] as Props[])[0];
      custom('tsl.error', { event_id: rec['event_id'], type: ex?.['type'], message: ex?.['value'] });
      if (mode === 'buffer') convert();
    }),
    c.on('event', (r) => {
      if ((r as Props)['session_id'] && (r as Props)['session_id'] !== session) return void end('the session ended');
      const name = String((r as Props)['name']);
      if (name === '$rageclick' || name === '$deadclick') {
        n[name === '$rageclick' ? 'rage_clicks' : 'dead_clicks']++;
        custom(name === '$rageclick' ? 'tsl.rage_click' : 'tsl.dead_click', { selector: ((r as Props)['payload'] as Props)?.['$selector'] });
      }
      if (name === '$pageview') {
        consoleLines = 0;
        const was = excluded;
        excluded = blocked();
        if (!excluded) url(location.href);
        if (was && !excluded && stopRecording) rrweb.takeFullSnapshot(true);
      }
      if (mode === 'buffer' && o.triggers.includes(name)) {
        custom('tsl.trigger', { event: name });
        convert();
      }
    }),
    c.on('breadcrumb', (b) => {
      const cat = String((b as Props)['category']);
      if ((cat === 'console' && (!o.console || ++consoleLines > 1000)) || (cat === 'fetch' && !o.network)) return;
      custom('tsl.crumb', b as Props);
    }),
    c.on('reset', () => void end('reset')),
  );
  return () => {
    void flush();
    stop('closed');
  };
}
